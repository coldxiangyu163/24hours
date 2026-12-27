import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  DEFAULT_DIFF_MAX_BYTES,
  DEFAULT_DIFF_MAX_LINES,
  DEFAULT_GIT_COMMITS_LIMIT,
  MAX_GIT_COMMITS_LIMIT,
  type DiffLine,
  type MergeDiffFile,
  type Task,
  type TaskDiffFile,
  type TaskDiffResponse,
  type WorkspaceConfig,
  type WorkspaceReadScope,
  type WorkspaceGitChangeFile,
  type WorkspaceGitChangesResponse,
  type WorkspaceGitCommitDetailResponse,
  type WorkspaceGitCommitsResponse,
  type WorkspaceGitCommitsScope,
  type WorkspaceGitCommitSummary,
} from '@24hours/shared';
import { DaemonHttpError } from '../errors.js';
import type { ExecFileCaptureResult } from '../execUtil.js';
import {
  FULL_GIT_OID,
  isMissingGitObjectError,
  parseCatFileCommitParentsBatch,
  parseCommitMetadataFields,
  parseGitLogWithNumstatZ,
  parseGitNameStatusZ,
  parseGitNumstatZ,
  parseGitPorcelainZ,
  parseRawCommitHeaderParents,
  parseUnifiedDiff,
  validateCommitSha,
  validateDiffFilePath,
  type ParsedGitNumstatEntry,
} from './parsers.js';
import { isInsideDirectory, realpathOrResolve } from './worktreePrep.js';

export type GitCommandRunner = (
  cwd: string,
  args: string[],
  timeoutMs?: number,
  extraEnv?: NodeJS.ProcessEnv,
) => Promise<ExecFileCaptureResult>;

export const READ_ONLY_GIT_ENV: NodeJS.ProcessEnv = {
  GIT_NO_LAZY_FETCH: '1',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
  LANG: 'C',
  LC_MESSAGES: 'C',
  LANGUAGE: 'C',
};

export interface MergeBranches {
  repoPath: string;
  worktreePath: string;
  sourceBranch: string;
  targetBranch: string;
}

export interface TaskDiffOptions {
  file?: string;
  maxBytes?: number;
  maxLines?: number;
}

function responseScope({ paneId, taskId }: WorkspaceReadScope): WorkspaceReadScope {
  return taskId ? { taskId } : paneId ? { paneId } : {};
}

export interface WorkingTreeChangesOptions extends TaskDiffOptions, WorkspaceReadScope {
  cwd?: string;
  files?: string[];
  previewId?: string;
}

export interface WorkspaceGitCommitsOptions extends WorkspaceReadScope {
  cwd?: string;
  limit?: number;
  skip?: number;
  scope?: WorkspaceGitCommitsScope;
}

export interface WorkspaceGitCommitDetailOptions extends TaskDiffOptions, WorkspaceReadScope {
  cwd?: string;
}

export interface GitQueryContext {
  gitExecutable: string;
  isUsingCustomGitRunner: () => boolean;
  git: (cwd: string, args: string[], timeoutMs?: number) => Promise<ExecFileCaptureResult>;
  gitRead: (cwd: string, args: string[], timeoutMs?: number) => Promise<ExecFileCaptureResult>;
  hasWorkingTreeChanges: (dir: string) => Promise<boolean>;
  resolveMergeBranches: (workspace: WorkspaceConfig, task: Task) => Promise<MergeBranches>;
  readMergeHeads: (branches: MergeBranches) => Promise<[headSha: string, targetSha: string]>;
}

function execGitBufferWithInput(
  ctx: GitQueryContext,
  cwd: string,
  args: string[],
  stdinText: string,
  timeoutMs = 30_000,
): Promise<{ stdout: Buffer; stderr: string; exitCode: number }> {
  return new Promise((resolveRun) => {
    const child = spawn(
      ctx.gitExecutable,
      ['--no-optional-locks', '-c', 'core.quotepath=false', ...args],
      {
        cwd,
        env: { ...process.env, ...READ_ONLY_GIT_ENV },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const MAX_GIT_STDOUT_BYTES = 16 * 1024 * 1024;
    let stderr = '';
    let settled = false;

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({
        stdout: Buffer.concat(stdoutChunks, stdoutBytes),
        stderr,
        exitCode,
      });
    };

    const timer = setTimeout(() => {
      stderr += '\ngit command timed out.';
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(124);
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBytes >= MAX_GIT_STDOUT_BYTES) return;
      const remaining = MAX_GIT_STDOUT_BYTES - stdoutBytes;
      const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
      stdoutChunks.push(slice);
      stdoutBytes += slice.byteLength;
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 16_384) {
        stderr += chunk.toString();
      }
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(1);
    });
    child.on('close', (code) => {
      finish(code ?? 0);
    });

    child.stdin?.on('error', () => {
      // Ignore EPIPE if git exits early
    });
    child.stdin?.end(stdinText, 'utf8');
  });
}

async function resolveGitWorktreeRoot(ctx: GitQueryContext, targetDir: string): Promise<string> {
  const topRes = await ctx.gitRead(targetDir, ['rev-parse', '--show-toplevel']);
  if (topRes.exitCode === 0 && topRes.stdout.trim()) {
    return resolve(topRes.stdout.trim());
  }
  return targetDir;
}

async function readRealCommitParentsBatch(
  ctx: GitQueryContext,
  gitRoot: string,
  shas: readonly string[],
): Promise<Map<string, string[]>> {
  if (shas.length === 0) return new Map();
  if (ctx.isUsingCustomGitRunner()) {
    const map = new Map<string, string[]>();
    for (const sha of shas) {
      const res = await ctx.gitRead(gitRoot, ['cat-file', 'commit', '--end-of-options', sha]);
      if (res.exitCode === 0) {
        map.set(sha, parseRawCommitHeaderParents(res.stdout));
      }
    }
    return map;
  }

  const res = await execGitBufferWithInput(
    ctx,
    gitRoot,
    ['cat-file', '--batch'],
    `${shas.join('\n')}\n`,
  );
  if (res.exitCode !== 0 && res.stdout.length === 0) {
    return new Map();
  }
  return parseCatFileCommitParentsBatch(res.stdout);
}

async function findLocalCommits(
  ctx: GitQueryContext,
  gitRoot: string,
  oids: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(oids)];
  const existing = new Set<string>();
  if (unique.length === 0) return existing;

  if (ctx.isUsingCustomGitRunner()) {
    for (const oid of unique) {
      const res = await ctx.gitRead(gitRoot, [
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        `${oid}^{commit}`,
      ]);
      if (res.exitCode === 0) existing.add(oid.toLowerCase());
    }
    return existing;
  }

  const res = await execGitBufferWithInput(
    ctx,
    gitRoot,
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    `${unique.join('\n')}\n`,
  );
  for (const line of res.stdout.toString('utf8').split(/\r?\n/)) {
    const match = line.match(/^([0-9a-f]{40}|[0-9a-f]{64}) commit$/i);
    if (match) {
      existing.add(match[1]!.toLowerCase());
    }
  }
  return existing;
}

async function hasMissingCommitTree(
  ctx: GitQueryContext,
  gitRoot: string,
  shas: readonly string[],
): Promise<boolean> {
  for (const sha of shas) {
    const check = await ctx.gitRead(gitRoot, [
      'cat-file',
      '-e',
      '--end-of-options',
      `${sha}^{tree}`,
    ]);
    if (check.exitCode !== 0) {
      return true;
    }
  }
  return false;
}

async function isGitRepoReadOnly(ctx: GitQueryContext, dir: string): Promise<boolean> {
  if (!existsSync(dir)) return false;
  try {
    if (!statSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  const res = await ctx.gitRead(dir, ['rev-parse', '--is-inside-work-tree']);
  return res.exitCode === 0 && res.stdout.trim() === 'true';
}

async function resolveGitTargetDir(
  ctx: GitQueryContext,
  workspace: WorkspaceConfig,
  cwd?: string,
  strict = false,
): Promise<string> {
  const repoPath = resolve(workspace.repoPath);
  if (strict) {
    if (cwd && existsSync(cwd) && await isGitRepoReadOnly(ctx, cwd)) return resolve(cwd);
    throw new DaemonHttpError(409, 'WORKTREE_CHANGED', 'The selected task checkout is unavailable.');
  }
  let candidate = repoPath;
  if (cwd && cwd.trim().length > 0) {
    const resolvedCwd = resolve(cwd);
    try {
      if (existsSync(resolvedCwd) && statSync(resolvedCwd).isDirectory()) {
        candidate = resolvedCwd;
      }
    } catch {
      // Safely fall back to workspace.repoPath when worktree/cwd was removed
    }
  }

  if (await isGitRepoReadOnly(ctx, candidate)) {
    return candidate;
  }
  if (candidate !== repoPath && (await isGitRepoReadOnly(ctx, repoPath))) {
    return repoPath;
  }

  throw new DaemonHttpError(
    400,
    'NOT_A_GIT_REPO',
    `Directory is not a Git repository: ${candidate}`,
  );
}

async function getSymbolicBranchReadOnly(ctx: GitQueryContext, dir: string): Promise<string> {
  const res = await ctx.gitRead(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return res.exitCode === 0 ? res.stdout.trim() : '';
}

function execGitDiffBounded(
  ctx: GitQueryContext,
  cwd: string,
  args: string[],
  opts: { maxBytes: number; maxLines: number; timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<{
  diffText: string;
  truncated: boolean;
  truncatedReason?: string;
  rawDiffBytes: number;
  rawDiffLines: number;
  exitCode: number;
  stderr: string;
}> {
  const { maxBytes, maxLines, timeoutMs = 30_000, env } = opts;

  return new Promise((resolveRun) => {
    const child = spawn(ctx.gitExecutable, args, {
      cwd,
      ...(env ? { env: { ...process.env, ...env } } : {}),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const decoder = new StringDecoder('utf8');
    const capturedLines: string[] = [];
    let pendingLine = '';
    let capturedBytes = 0;
    let rawDiffBytes = 0;
    let rawDiffLines = 0;
    let truncated = false;
    let truncatedReason: string | undefined;
    let killedForLimit = false;
    let stderr = '';
    let settled = false;

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({
        diffText: capturedLines.join('\n'),
        truncated,
        truncatedReason,
        rawDiffBytes,
        rawDiffLines,
        exitCode: killedForLimit ? 0 : exitCode,
        stderr,
      });
    };

    const stopForLimit = (reason: string) => {
      if (!truncated) {
        truncated = true;
        truncatedReason = reason;
      }
      if (!killedForLimit) {
        killedForLimit = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    };

    const appendLine = (line: string): boolean => {
      const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
      rawDiffLines += 1;
      if (capturedLines.length >= maxLines) {
        stopForLimit(`Diff exceeded maximum line limit (${maxLines} lines).`);
        return false;
      }
      const lineBytes = Buffer.byteLength(clean, 'utf8') + (capturedLines.length > 0 ? 1 : 0);
      if (capturedBytes + lineBytes > maxBytes) {
        stopForLimit(`Diff exceeded maximum size limit (${maxBytes} bytes).`);
        return false;
      }
      capturedLines.push(clean);
      capturedBytes += lineBytes;
      return true;
    };

    const timer = setTimeout(() => {
      stderr += '\ngit diff timed out.';
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(124);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      rawDiffBytes += buf.length;
      if (killedForLimit) return;

      const text = pendingLine + decoder.write(buf);
      const parts = text.split('\n');
      pendingLine = parts.pop() ?? '';

      for (const line of parts) {
        if (!appendLine(line)) {
          pendingLine = '';
          return;
        }
      }

      // Guard against a single huge line without newlines causing unbounded memory growth
      if (pendingLine.length > 0 && capturedBytes + Buffer.byteLength(pendingLine, 'utf8') > maxBytes) {
        pendingLine = '';
        stopForLimit(`Diff exceeded maximum size limit (${maxBytes} bytes).`);
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 16_384) {
        stderr += chunk.toString();
      }
    });

    child.on('error', (err) => {
      stderr += err.message;
      finish(1);
    });

    child.on('close', (code) => {
      if (!killedForLimit) {
        const tail = pendingLine + decoder.end();
        if (tail.length > 0) {
          appendLine(tail);
        }
      }
      finish(code ?? 1);
    });
  });
}

/**
 * Computes a bounded, structured unified diff (`baseBranch...sourceBranch`) for a task without OOM.
 * Supports optional single-file filtering (`opts.file`) and byte/line caps.
 */
export async function getTaskDiff(
  ctx: GitQueryContext,
  workspace: WorkspaceConfig,
  task: Task,
  opts: TaskDiffOptions = {},
): Promise<TaskDiffResponse> {
  const branches = await ctx.resolveMergeBranches(workspace, task);
  const { repoPath, worktreePath, sourceBranch, targetBranch } = branches;

  const validatedFile =
    opts.file !== undefined && opts.file.trim().length > 0
      ? validateDiffFilePath(opts.file)
      : undefined;
  const maxBytes = Math.max(1, Math.floor(opts.maxBytes ?? DEFAULT_DIFF_MAX_BYTES));
  const maxLines = Math.max(1, Math.floor(opts.maxLines ?? DEFAULT_DIFF_MAX_LINES));

  const [[headSha, targetSha], hasUncommittedChanges] = await Promise.all([
    ctx.readMergeHeads(branches),
    ctx.hasWorkingTreeChanges(worktreePath),
  ]);

  const generatedAt = new Date().toISOString();

  if (sourceBranch === targetBranch) {
    return {
      taskId: task.id,
      workspaceId: workspace.id,
      baseBranch: targetBranch,
      headBranch: sourceBranch,
      baseSha: headSha,
      targetSha,
      headSha,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      totalFiles: 0,
      truncated: false,
      rawDiffBytes: 0,
      rawDiffLines: 0,
      hasUncommittedChanges,
      generatedAt,
    };
  }

  const mergeBase = await ctx.git(repoPath, ['merge-base', targetSha, headSha]);
  const baseSha = mergeBase.stdout.trim();
  if (mergeBase.exitCode !== 0 || !baseSha) {
    throw new DaemonHttpError(
      409,
      'GIT_DIFF_FAILED',
      `Cannot find a merge base for ${targetBranch} and ${headSha}: ${mergeBase.stderr.trim() || 'no common ancestor'}`,
    );
  }

  const gitRoot = await resolveGitWorktreeRoot(ctx, repoPath);
  let pathspecs: string[] = [];
  if (validatedFile) {
    const names = await ctx.gitRead(gitRoot, ['diff', '--name-status', '-z', baseSha, headSha]);
    const rename = parseGitNameStatusZ(names.stdout).find(f => f.oldPath && (f.path === validatedFile || f.oldPath === validatedFile));
    pathspecs = rename?.oldPath ? [rename.oldPath, rename.path] : [validatedFile];
  }
  const diffArgs = [
    '--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=false',
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--unified=3',
    baseSha,
    headSha,
    '--',
    ...pathspecs,
  ];

  const captured = await execGitDiffBounded(ctx, gitRoot, diffArgs, {
    maxBytes,
    maxLines,
    env: READ_ONLY_GIT_ENV,
  });

  if (captured.exitCode !== 0 && !captured.truncated) {
    throw new DaemonHttpError(
      409,
      'GIT_DIFF_FAILED',
      `Failed to compute diff for ${targetBranch}...${sourceBranch}: ${captured.stderr.trim() || `exit code ${captured.exitCode}`}`,
    );
  }

  const files = parseUnifiedDiff(captured.diffText);
  const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);

  return {
    taskId: task.id,
    workspaceId: workspace.id,
    baseBranch: targetBranch,
    headBranch: sourceBranch,
    baseSha,
    targetSha,
    headSha,
    files,
    totalAdditions,
    totalDeletions,
    totalFiles: files.length,
    truncated: captured.truncated,
    ...(captured.truncatedReason ? { truncatedReason: captured.truncatedReason } : {}),
    rawDiffBytes: captured.rawDiffBytes,
    rawDiffLines: captured.rawDiffLines,
    hasUncommittedChanges,
    generatedAt,
  };
}

// Keep just the last listing per manager. Detail requests may reuse its metadata, never its file contents.
interface ChangeListing {
  id: string;
  workspaceId: string;
  cwd: string;
  root: string;
  headSha: string;
  branch: string;
  entries: ReturnType<typeof parseGitPorcelainZ>;
}
const lastListing = new WeakMap<GitQueryContext, ChangeListing>();

async function listWorkingTree(ctx: GitQueryContext, workspaceId: string, cwd: string): Promise<ChangeListing> {
  const top = await ctx.gitRead(cwd, ['rev-parse', '--show-toplevel']);
  if (top.exitCode !== 0 || !top.stdout.trim()) {
    throw new DaemonHttpError(400, 'NOT_A_GIT_REPO', `Directory is not a Git repository: ${cwd}`);
  }
  const root = resolve(top.stdout.trimEnd());
  const [status, head, symbolic] = await Promise.all([
    ctx.gitRead(root, ['status', '--porcelain=v1', '-z', '-uall']),
    ctx.gitRead(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']),
    getSymbolicBranchReadOnly(ctx, root),
  ]);
  const headSha = head.stdout.trim();
  const unborn = head.exitCode === 1 && symbolic && !headSha &&
    (await ctx.gitRead(root, ['show-ref', '--verify', '--quiet', 'refs/heads/' + symbolic])).exitCode === 1;
  if (status.exitCode !== 0 || (!unborn && (head.exitCode !== 0 || !FULL_GIT_OID.test(headSha)))) {
    throw new DaemonHttpError(409, 'GIT_STATUS_FAILED', status.stderr.trim() || head.stderr.trim() || 'Cannot resolve HEAD');
  }
  return { id: randomUUID(), workspaceId, cwd, root, headSha, branch: symbolic || 'HEAD', entries: parseGitPorcelainZ(status.stdout) };
}

/**
 * Computes live uncommitted working-tree changes (`git status --porcelain=v1 -z` +
 * bounded `git diff HEAD`) for a workspace repo or a specific pane worktree.
 */
export async function getWorkingTreeChanges(
  ctx: GitQueryContext,
  workspace: WorkspaceConfig,
  opts: WorkingTreeChangesOptions = {},
): Promise<WorkspaceGitChangesResponse> {
  if (opts.taskId && (!opts.cwd || !existsSync(opts.cwd))) {
    throw new DaemonHttpError(409, 'WORKTREE_CHANGED', 'The selected task checkout is unavailable.');
  }
  const targetDir = opts.cwd && (opts.taskId || existsSync(opts.cwd)) ? resolve(opts.cwd) : resolve(workspace.repoPath);

  const paths = opts.files ?? (opts.file ? [opts.file] : []);
  if (paths.length > 12) throw new DaemonHttpError(400, 'INVALID_FILE_PATH', 'Too many file paths');
  const selected = new Set(paths.map(validateDiffFilePath));
  const cached = lastListing.get(ctx);
  const listing = selected.size && cached && cached.id === opts.previewId && cached.cwd === targetDir && cached.workspaceId === workspace.id
    ? cached : await listWorkingTree(ctx, workspace.id, targetDir);
  if (!selected.size) lastListing.set(ctx, listing);
  const { entries: allEntries, headSha, branch, root } = listing;
  const generatedAt = new Date().toISOString();
  const filteredEntries = selected.size
    ? allEntries.filter(e => selected.has(e.path) || (e.oldPath && selected.has(e.oldPath))) : allEntries;

  if (allEntries.length === 0) {
    return {
      workspaceId: workspace.id,
      ...responseScope(opts),
      cwd: targetDir,
      branch,
      headSha,
      clean: true,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      generatedAt,
    };
  }

  const tracked = filteredEntries.filter(e => e.status !== 'untracked');
  let base = headSha;
  if (tracked.length && !base) {
    // Git recognizes the empty tree for both SHA-1 and SHA-256 without writing an object.
    const empty = await execGitBufferWithInput(ctx, root, ['hash-object', '-t', 'tree', '--stdin'], '');
    base = empty.stdout.toString().trim();
    if (empty.exitCode || !FULL_GIT_OID.test(base)) throw new DaemonHttpError(409, 'GIT_DIFF_FAILED', 'Cannot resolve empty tree');
  }
  const captured = tracked.length ? await execGitDiffBounded(ctx, root, [
    '--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff',
    '--src-prefix=a/', '--dst-prefix=b/', '--unified=3', base, '--',
    ...(selected.size ? tracked.flatMap(e => e.oldPath ? [e.oldPath, e.path] : [e.path]) : []),
  ], {
    maxBytes: Math.max(1, Math.floor(opts.maxBytes ?? DEFAULT_DIFF_MAX_BYTES)),
    maxLines: Math.max(1, Math.floor(opts.maxLines ?? DEFAULT_DIFF_MAX_LINES)),
    env: READ_ONLY_GIT_ENV,
  }) : { exitCode: 0, diffText: '', truncated: false, truncatedReason: undefined };
  const patchFailed = captured.exitCode !== 0 && !captured.truncated;
  const parsedDiffFiles = patchFailed ? [] : parseUnifiedDiff(captured.diffText);
  const diffByPath = new Map(parsedDiffFiles.map((df) => [df.path, df]));

  const files: WorkspaceGitChangeFile[] = [];
  for (const entry of filteredEntries) {
    const matched = diffByPath.get(entry.path);
    if (matched) {
      files.push({
        ...entry,
        additions: matched.additions,
        deletions: matched.deletions,
        isBinary: matched.isBinary,
        hunks: matched.hunks,
      });
      continue;
    }

    // Synthesize bounded preview hunk for untracked files when specifically requested
    // or when total changed files count is small.
    if (entry.status === 'untracked' && (selected.size || filteredEntries.length <= 12)) {
      const UNTRACKED_PREVIEW_MAX_BYTES = 64 * 1024;
      const UNTRACKED_PREVIEW_MAX_LINES = 400;
      const BINARY_SNIFF_BYTES = 8 * 1024;
      const absFile = resolve(root, entry.path);
      const relCheck = relative(root, absFile);
      const realTargetDir = realpathOrResolve(root);
      const realAbsFile = realpathOrResolve(absFile);
      if (
        relCheck &&
        !relCheck.startsWith('..') &&
        !isAbsolute(relCheck) &&
        isInsideDirectory(realAbsFile, realTargetDir) &&
        existsSync(absFile)
      ) {
        try {
          const st = statSync(absFile);
          if (st.isFile() && st.size <= UNTRACKED_PREVIEW_MAX_BYTES) {
            const rawBuf = readFileSync(absFile);
            const isBin = rawBuf.includes(0);
            if (isBin) {
              files.push({
                ...entry,
                additions: 0,
                deletions: 0,
                isBinary: true,
                hunks: [],
                fileSizeBytes: st.size,
              });
              continue;
            }
            const text = rawBuf.toString('utf8').replace(/\r\n/g, '\n');
            const textLines = text.split('\n');
            if (textLines.length > 0 && textLines[textLines.length - 1] === '') {
              textLines.pop();
            }
            const totalLines = textLines.length;
            const cappedLines = textLines.slice(0, UNTRACKED_PREVIEW_MAX_LINES);
            const lineTruncated = totalLines > UNTRACKED_PREVIEW_MAX_LINES;
            const diffLines: DiffLine[] = cappedLines.map((content, idx) => ({
              kind: 'add',
              content,
              oldLineNumber: null,
              newLineNumber: idx + 1,
            }));
            files.push({
              ...entry,
              additions: cappedLines.length,
              deletions: 0,
              isBinary: false,
              fileSizeBytes: st.size,
              ...(lineTruncated
                ? {
                    previewTruncated: true,
                    previewTruncatedReason: 'line_limit' as const,
                    previewLines: cappedLines.length,
                    totalLines,
                  }
                : {}),
              hunks:
                diffLines.length > 0
                  ? [
                      {
                        header: `@@ -0,0 +1,${cappedLines.length} @@ (untracked)`,
                        oldStart: 0,
                        oldLines: 0,
                        newStart: 1,
                        newLines: cappedLines.length,
                        lines: diffLines,
                      },
                    ]
                  : [],
            });
            continue;
          }
          if (st.isFile() && st.size > UNTRACKED_PREVIEW_MAX_BYTES) {
            let isBin = false;
            const fd = openSync(absFile, 'r');
            try {
              const sampleBuf = Buffer.allocUnsafe(Math.min(st.size, BINARY_SNIFF_BYTES));
              const bytesRead = readSync(fd, sampleBuf, 0, sampleBuf.length, 0);
              isBin = sampleBuf.subarray(0, bytesRead).includes(0);
            } finally {
              closeSync(fd);
            }
            if (isBin) {
              files.push({
                ...entry,
                additions: 0,
                deletions: 0,
                isBinary: true,
                hunks: [],
                fileSizeBytes: st.size,
              });
              continue;
            }
            files.push({
              ...entry,
              additions: 0,
              deletions: 0,
              isBinary: false,
              hunks: [],
              previewTruncated: true,
              previewTruncatedReason: 'size_limit',
              previewByteLimit: UNTRACKED_PREVIEW_MAX_BYTES,
              fileSizeBytes: st.size,
            });
            continue;
          }
        } catch {
          // fall through to summary-only untracked entry
        }
      }
    }

    files.push({
      ...entry,
      additions: 0,
      deletions: 0,
      isBinary: false,
    });
  }

  const totalAdditions = files.reduce((sum, f) => sum + (f.totalLines ?? f.additions), 0);
  const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);

  return {
    workspaceId: workspace.id,
    ...responseScope(opts),
    cwd: targetDir,
    previewId: listing.id,
    ...(patchFailed ? { patchFailed: true } : {}),
    branch,
    headSha,
    clean: false,
    files,
    totalAdditions,
    totalDeletions,
    truncated: captured.truncated,
    ...(captured.truncatedReason ? { truncatedReason: captured.truncatedReason } : {}),
    generatedAt,
  };
}

/**
 * Read-only paginated Git commit history for a workspace repo or focused pane worktree.
 * Gracefully handles unborn HEAD (0 commits) and supports `head` vs `default` branch scope.
 */
export async function getWorkspaceCommits(
  ctx: GitQueryContext,
  workspace: WorkspaceConfig,
  opts: WorkspaceGitCommitsOptions = {},
): Promise<WorkspaceGitCommitsResponse> {
  const scope: WorkspaceGitCommitsScope = opts.scope ?? 'head';
  if (scope !== 'head' && scope !== 'default') {
    throw new DaemonHttpError(
      400,
      'INVALID_SCOPE',
      `Invalid commits scope "${String(scope)}". Expected "head" or "default".`,
    );
  }

  const rawLimit = opts.limit ?? DEFAULT_GIT_COMMITS_LIMIT;
  const limit = Math.max(1, Math.min(MAX_GIT_COMMITS_LIMIT, Math.floor(rawLimit)));
  const skip = Math.max(0, Math.floor(opts.skip ?? 0));

  const targetDir = await resolveGitTargetDir(ctx, workspace, opts.cwd, Boolean(opts.taskId));
  const generatedAt = new Date().toISOString();

  let branch = '';
  let headSha = '';

  if (scope === 'default') {
    const defaultBranch = workspace.defaultBranch.trim();
    if (defaultBranch) {
      const defaultRes = await ctx.gitRead(targetDir, [
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        `refs/heads/${defaultBranch}^{commit}`,
      ]);
      const defaultSha = defaultRes.stdout.trim().toLowerCase();
      if (defaultRes.exitCode === 0 && FULL_GIT_OID.test(defaultSha)) {
        branch = defaultBranch;
        headSha = defaultSha;
      }
    }

    if (!headSha) {
      const [headRes, symBranch] = await Promise.all([
        ctx.gitRead(targetDir, [
          'rev-parse',
          '--verify',
          '--quiet',
          '--end-of-options',
          'HEAD^{commit}',
        ]),
        getSymbolicBranchReadOnly(ctx, targetDir),
      ]);
      const fallbackSha = headRes.stdout.trim().toLowerCase();
      if (headRes.exitCode === 0 && FULL_GIT_OID.test(fallbackSha)) {
        headSha = fallbackSha;
        branch = symBranch || 'HEAD';
      } else {
        return {
          workspaceId: workspace.id,
          ...responseScope(opts),
          cwd: targetDir,
          scope,
          branch: defaultBranch || symBranch || 'HEAD',
          headSha: '',
          commits: [],
          hasMore: false,
          generatedAt,
        };
      }
    }
  } else {
    const [headRes, symBranch] = await Promise.all([
      ctx.gitRead(targetDir, [
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        'HEAD^{commit}',
      ]),
      getSymbolicBranchReadOnly(ctx, targetDir),
    ]);
    const resolvedSha = headRes.stdout.trim().toLowerCase();
    if (headRes.exitCode !== 0 || !FULL_GIT_OID.test(resolvedSha)) {
      return {
        workspaceId: workspace.id,
        ...responseScope(opts),
        cwd: targetDir,
        scope,
        branch: symBranch || workspace.defaultBranch || 'HEAD',
        headSha: '',
        commits: [],
        hasMore: false,
        generatedAt,
      };
    }
    headSha = resolvedSha;
    branch = symBranch || 'HEAD';
  }

  const gitRoot = await resolveGitWorktreeRoot(ctx, targetDir);
  const logFormat = '--format=%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s%x1f%b%x1f';

  let statsUnavailable = false;
  let logRes = await ctx.gitRead(gitRoot, [
    'log',
    '--no-color',
    '-M',
    '--diff-merges=first-parent',
    '--numstat',
    '-z',
    `--skip=${skip}`,
    `--max-count=${limit + 1}`,
    logFormat,
    '--end-of-options',
    headSha,
  ]);

  if (logRes.exitCode !== 0 && isMissingGitObjectError(logRes.stderr)) {
    statsUnavailable = true;
    logRes = await ctx.gitRead(gitRoot, [
      'log',
      '--no-patch',
      '--no-color',
      '-z',
      `--skip=${skip}`,
      `--max-count=${limit + 1}`,
      logFormat,
      '--end-of-options',
      headSha,
    ]);
  }

  if (logRes.exitCode !== 0) {
    throw new DaemonHttpError(
      409,
      'GIT_LOG_FAILED',
      `Failed to inspect Git commit history for ${targetDir}: ${logRes.stderr.trim() || `exit code ${logRes.exitCode}`}`,
    );
  }

  const parsed = parseGitLogWithNumstatZ(logRes.stdout, { includeStats: !statsUnavailable });
  const hasMore = parsed.length > limit;
  const pageCommits = hasMore ? parsed.slice(0, limit) : parsed;
  const nextSkip = hasMore ? skip + pageCommits.length : undefined;

  // Inspect raw commit headers so shallow grafts never disguise real parent commits as roots.
  const realParentsMap = await readRealCommitParentsBatch(
    ctx,
    gitRoot,
    pageCommits.map((c) => c.sha),
  );
  const firstParentsToCheck: string[] = [];
  for (const commit of pageCommits) {
    const realParents = realParentsMap.get(commit.sha) ?? commit.parents;
    if (realParents.length > 0) {
      firstParentsToCheck.push(realParents[0]!);
    }
  }
  const existingFirstParents = await findLocalCommits(ctx, gitRoot, firstParentsToCheck);

  const commits: WorkspaceGitCommitSummary[] = await Promise.all(
    pageCommits.map(async (commit) => {
      const realParents = realParentsMap.get(commit.sha) ?? commit.parents;
      const firstRealParent = realParents[0];
      const isShallowGrafted =
        realParents.length > 0 &&
        (commit.parents[0] !== firstRealParent || !existingFirstParents.has(firstRealParent!));

      if (!isShallowGrafted) {
        return {
          ...commit,
          parents: realParents,
          isMerge: realParents.length > 1,
        };
      }

      // Shallow graft boundary: NEVER trust git log's empty-tree stats.
      const {
        filesChanged: _fc,
        additions: _add,
        deletions: _del,
        ...baseCommit
      } = commit;

      if (!statsUnavailable && firstRealParent && existingFirstParents.has(firstRealParent)) {
        const recomputeRes = await ctx.gitRead(gitRoot, [
          'diff-tree',
          '-M',
          '--no-commit-id',
          '-r',
          '--numstat',
          '-z',
          firstRealParent,
          commit.sha,
        ]);
        if (recomputeRes.exitCode === 0) {
          const recomputedStats = parseGitNumstatZ(recomputeRes.stdout);
          let additions = 0;
          let deletions = 0;
          for (const stat of recomputedStats) {
            additions += stat.additions;
            deletions += stat.deletions;
          }
          return {
            ...baseCommit,
            parents: realParents,
            isMerge: realParents.length > 1,
            filesChanged: recomputedStats.length,
            additions,
            deletions,
          };
        }
        if (isMissingGitObjectError(recomputeRes.stderr)) {
          statsUnavailable = true;
        }
      }

      return {
        ...baseCommit,
        parents: realParents,
        isMerge: realParents.length > 1,
      };
    }),
  );

  return {
    workspaceId: workspace.id,
    ...responseScope(opts),
    cwd: targetDir,
    scope,
    branch,
    headSha,
    commits,
    hasMore,
    ...(nextSkip !== undefined ? { nextSkip } : {}),
    ...(statsUnavailable ? { statsUnavailable: true } : {}),
    generatedAt,
  };
}

/**
 * Read-only single-commit metadata & bounded unified diff (`--first-parent` net diff for merges,
 * `--root` for genuine root commits) with optional single-file filtering (`opts.file`).
 */
export async function getWorkspaceCommitDetail(
  ctx: GitQueryContext,
  workspace: WorkspaceConfig,
  rawSha: string,
  opts: WorkspaceGitCommitDetailOptions = {},
): Promise<WorkspaceGitCommitDetailResponse> {
  const normalizedSha = validateCommitSha(rawSha);
  const validatedFile =
    opts.file !== undefined && opts.file.length > 0
      ? validateDiffFilePath(opts.file)
      : undefined;
  const maxBytes = Math.max(1, Math.floor(opts.maxBytes ?? DEFAULT_DIFF_MAX_BYTES));
  const maxLines = Math.max(1, Math.floor(opts.maxLines ?? DEFAULT_DIFF_MAX_LINES));

  const targetDir = await resolveGitTargetDir(ctx, workspace, opts.cwd, Boolean(opts.taskId));
  const gitRoot = await resolveGitWorktreeRoot(ctx, targetDir);

  const revRes = await ctx.gitRead(gitRoot, [
    'rev-parse',
    '--verify',
    '--quiet',
    '--end-of-options',
    `${normalizedSha}^{commit}`,
  ]);

  if (revRes.exitCode !== 0) {
    if (revRes.stderr.toLowerCase().includes('ambiguous')) {
      throw new DaemonHttpError(
        400,
        'INVALID_COMMIT_SHA',
        `Commit SHA prefix "${normalizedSha}" is ambiguous.`,
      );
    }
    if (normalizedSha.length < 64) {
      const probeRes = await ctx.gitRead(gitRoot, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${normalizedSha}^{commit}`,
      ]);
      if (probeRes.stderr.toLowerCase().includes('ambiguous')) {
        throw new DaemonHttpError(
          400,
          'INVALID_COMMIT_SHA',
          `Commit SHA prefix "${normalizedSha}" is ambiguous.`,
        );
      }
    }
    throw new DaemonHttpError(
      404,
      'COMMIT_NOT_FOUND',
      `Commit ${normalizedSha} not found.`,
    );
  }

  const resolvedSha = revRes.stdout.trim().toLowerCase();
  if (!FULL_GIT_OID.test(resolvedSha)) {
    throw new DaemonHttpError(
      404,
      'COMMIT_NOT_FOUND',
      `Commit ${normalizedSha} not found.`,
    );
  }

  const [showRes, rawCommitRes] = await Promise.all([
    ctx.gitRead(gitRoot, [
      'log',
      '-1',
      '--no-patch',
      '--no-color',
      '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s%x1f%b',
      '--end-of-options',
      resolvedSha,
    ]),
    ctx.gitRead(gitRoot, ['cat-file', 'commit', '--end-of-options', resolvedSha]),
  ]);

  if (showRes.exitCode !== 0) {
    throw new DaemonHttpError(
      409,
      'GIT_SHOW_FAILED',
      `Failed to read metadata for commit ${resolvedSha}: ${showRes.stderr.trim() || `exit code ${showRes.exitCode}`}`,
    );
  }

  const parsedMeta = parseCommitMetadataFields(showRes.stdout);
  if (!parsedMeta) {
    throw new DaemonHttpError(
      409,
      'GIT_SHOW_FAILED',
      `Failed to parse metadata for commit ${resolvedSha}.`,
    );
  }

  const realParents =
    rawCommitRes.exitCode === 0
      ? parseRawCommitHeaderParents(rawCommitRes.stdout)
      : parsedMeta.parents;

  const commitMeta: WorkspaceGitCommitSummary = {
    ...parsedMeta,
    sha: resolvedSha,
    parents: realParents,
    isMerge: realParents.length > 1,
  };

  const generatedAt = new Date().toISOString();
  const isRoot = realParents.length === 0;

  // Never treat a shallow-clone boundary commit (real parent missing locally) as a root commit.
  if (!isRoot) {
    const parentCheck = await ctx.gitRead(gitRoot, [
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${realParents[0]!}^{commit}`,
    ]);
    if (parentCheck.exitCode !== 0) {
      return {
        workspaceId: workspace.id,
        ...responseScope(opts),
        cwd: targetDir,
        commit: commitMeta,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        truncated: false,
        diffUnavailable: true,
        diffUnavailableReason: 'shallow_boundary',
        generatedAt,
      };
    }
  }

  const revArgs = isRoot ? [resolvedSha] : [realParents[0]!, resolvedSha];
  const buildDiffTreeArgs = (
    extraFlags: string[],
    pathspecs?: string[],
    detectRenames = true,
  ): string[] => [
    'diff-tree',
    ...(isRoot ? ['--root'] : []),
    detectRenames ? '-M' : '--no-renames',
    '--no-commit-id',
    '-r',
    ...extraFlags,
    ...revArgs,
    ...(pathspecs && pathspecs.length > 0 ? ['--', ...pathspecs] : []),
  ];

  let [nameStatusRes, numstatRes] = await Promise.all([
    ctx.gitRead(gitRoot, buildDiffTreeArgs(['--name-status', '-z'])),
    ctx.gitRead(gitRoot, buildDiffTreeArgs(['--numstat', '-z'])),
  ]);

  let missingObjects = false;
  let detectRenames = true;
  if (nameStatusRes.exitCode !== 0) {
    const treeMissing =
      !isMissingGitObjectError(nameStatusRes.stderr) &&
      (await hasMissingCommitTree(ctx, gitRoot, revArgs));
    if (isMissingGitObjectError(nameStatusRes.stderr) || treeMissing) {
      missingObjects = true;
      detectRenames = false;
      // Retry without rename detection (tree-only) so partial blob:none clones still keep file list
      nameStatusRes = await ctx.gitRead(
        gitRoot,
        buildDiffTreeArgs(['--name-status', '-z'], undefined, false),
      );
      if (
        nameStatusRes.exitCode !== 0 &&
        (isMissingGitObjectError(nameStatusRes.stderr) ||
          treeMissing ||
          (await hasMissingCommitTree(ctx, gitRoot, revArgs)))
      ) {
        return {
          workspaceId: workspace.id,
          ...responseScope(opts),
          cwd: targetDir,
          commit: commitMeta,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
          truncated: false,
          diffUnavailable: true,
          diffUnavailableReason: 'missing_objects',
          generatedAt,
        };
      }
    }
  }

  if (nameStatusRes.exitCode !== 0) {
    throw new DaemonHttpError(
      409,
      'GIT_DIFF_FAILED',
      `Failed to inspect changed files for commit ${resolvedSha}: ${nameStatusRes.stderr.trim() || `exit code ${nameStatusRes.exitCode}`}`,
    );
  }

  const numstatMissingObjects =
    numstatRes.exitCode !== 0 &&
    (isMissingGitObjectError(numstatRes.stderr) ||
      missingObjects ||
      (await hasMissingCommitTree(ctx, gitRoot, revArgs)));
  if (numstatMissingObjects) {
    missingObjects = true;
  }

  const nameStatusEntries = parseGitNameStatusZ(nameStatusRes.stdout);
  const numstatEntries = numstatRes.exitCode === 0 ? parseGitNumstatZ(numstatRes.stdout) : [];
  const numstatByPath = new Map<string, ParsedGitNumstatEntry>(
    numstatEntries.map((entry) => [entry.path, entry]),
  );

  let commitAdditions = 0;
  let commitDeletions = 0;
  const allMetaFiles: WorkspaceGitChangeFile[] = nameStatusEntries.map((entry) => {
    const stat = numstatByPath.get(entry.path);
    const isBinary = Boolean(stat?.isBinary);
    const additions = isBinary ? 0 : (stat?.additions ?? 0);
    const deletions = isBinary ? 0 : (stat?.deletions ?? 0);
    commitAdditions += additions;
    commitDeletions += deletions;
    return {
      path: entry.path,
      ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
      indexStatus: entry.indexStatus,
      worktreeStatus: ' ',
      status: entry.status,
      staged: false,
      unstaged: false,
      additions,
      deletions,
      isBinary,
    };
  });

  const commit: WorkspaceGitCommitSummary = {
    ...commitMeta,
    filesChanged: allMetaFiles.length,
    ...(!numstatMissingObjects
      ? { additions: commitAdditions, deletions: commitDeletions }
      : {}),
  };

  const targetMeta = validatedFile
    ? allMetaFiles.filter(
        (entry) => entry.path === validatedFile || entry.oldPath === validatedFile,
      )
    : allMetaFiles;

  if (targetMeta.length === 0) {
    return {
      workspaceId: workspace.id,
      ...responseScope(opts),
      cwd: targetDir,
      commit,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      ...(missingObjects
        ? { diffUnavailable: true, diffUnavailableReason: 'missing_objects' as const }
        : {}),
      generatedAt,
    };
  }

  const pathspecs = validatedFile
    ? [...new Set(targetMeta.flatMap((entry) => (entry.oldPath ? [entry.oldPath, entry.path] : [entry.path])))]
    : undefined;

  const patchArgs = [
    '--no-optional-locks',
    '--literal-pathspecs',
    '-c',
    'core.quotepath=false',
    ...buildDiffTreeArgs(
      [
        '-p',
        '--no-color',
        '--no-ext-diff',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--unified=3',
      ],
      pathspecs,
      detectRenames,
    ),
  ];

  const [captured, scopedNumstatRes] = await Promise.all([
    execGitDiffBounded(ctx, gitRoot, patchArgs, {
      maxBytes,
      maxLines,
      env: READ_ONLY_GIT_ENV,
    }),
    numstatMissingObjects && pathspecs
      ? ctx.gitRead(
          gitRoot,
          buildDiffTreeArgs(['--numstat', '-z'], pathspecs, detectRenames),
        )
      : Promise.resolve(null),
  ]);

  if (captured.exitCode !== 0 && !captured.truncated) {
    if (
      isMissingGitObjectError(captured.stderr) ||
      missingObjects ||
      (await hasMissingCommitTree(ctx, gitRoot, revArgs))
    ) {
      return {
        workspaceId: workspace.id,
        ...responseScope(opts),
        cwd: targetDir,
        commit,
        files: targetMeta,
        totalAdditions: 0,
        totalDeletions: 0,
        truncated: false,
        diffUnavailable: true,
        diffUnavailableReason: 'missing_objects',
        generatedAt,
      };
    }
    throw new DaemonHttpError(
      409,
      'GIT_DIFF_FAILED',
      `Failed to compute diff for commit ${resolvedSha}: ${captured.stderr.trim() || `exit code ${captured.exitCode}`}`,
    );
  }

  const parsedDiffFiles = parseUnifiedDiff(captured.diffText);
  const diffByPath = new Map<string, TaskDiffFile>(
    parsedDiffFiles.map((df) => [df.path, df]),
  );

  const scopedNumstatByPath = new Map<string, ParsedGitNumstatEntry>();
  if (scopedNumstatRes && scopedNumstatRes.exitCode === 0) {
    for (const entry of parseGitNumstatZ(scopedNumstatRes.stdout)) {
      scopedNumstatByPath.set(entry.path, entry);
    }
  } else if (!validatedFile && numstatMissingObjects && captured.truncated && diffByPath.size > 0) {
    const matchedPathspecs = [
      ...new Set(
        targetMeta
          .filter((meta) => diffByPath.has(meta.path))
          .flatMap((entry) => (entry.oldPath ? [entry.oldPath, entry.path] : [entry.path])),
      ),
    ];
    if (matchedPathspecs.length > 0) {
      const wholeScopedRes = await ctx.gitRead(
        gitRoot,
        buildDiffTreeArgs(['--numstat', '-z'], matchedPathspecs, detectRenames),
      );
      if (wholeScopedRes.exitCode === 0) {
        for (const entry of parseGitNumstatZ(wholeScopedRes.stdout)) {
          scopedNumstatByPath.set(entry.path, entry);
        }
      }
    }
  }

  const files: WorkspaceGitChangeFile[] = targetMeta.map((meta) => {
    const matched = diffByPath.get(meta.path);
    const scopedStat = scopedNumstatByPath.get(meta.path);
    const isBinary = meta.isBinary || Boolean(scopedStat?.isBinary) || Boolean(matched?.isBinary);
    if (isBinary) {
      return {
        ...meta,
        isBinary: true,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
    }
    const statsPatch = scopedStat
      ? { additions: scopedStat.additions, deletions: scopedStat.deletions }
      : numstatMissingObjects && !captured.truncated && matched
        ? { additions: matched.additions, deletions: matched.deletions }
        : {};
    if (matched) {
      return {
        ...meta,
        ...statsPatch,
        hunks: matched.hunks,
      };
    }
    if (!captured.truncated && !missingObjects) {
      return {
        ...meta,
        ...statsPatch,
        hunks: [],
      };
    }
    return {
      ...meta,
      ...statsPatch,
    };
  });

  const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);

  return {
    workspaceId: workspace.id,
    ...responseScope(opts),
    cwd: targetDir,
    commit,
    files,
    totalAdditions,
    totalDeletions,
    truncated: captured.truncated,
    ...(captured.truncatedReason ? { truncatedReason: captured.truncatedReason } : {}),
    ...(missingObjects && (!validatedFile || captured.exitCode !== 0)
      ? { diffUnavailable: true, diffUnavailableReason: 'missing_objects' as const }
      : {}),
    generatedAt,
  };
}

export async function collectDiffFiles(
  ctx: GitQueryContext,
  repoPath: string,
  targetSha: string,
  headSha: string,
): Promise<{ diffStat: string; filesChanged: MergeDiffFile[] }> {
  const range = `${targetSha}...${headSha}`;
  const [statRes, numstatRes, statusRes] = await Promise.all([
    ctx.gitRead(repoPath, ['diff', '--stat', range]),
    ctx.gitRead(repoPath, ['diff', '--numstat', '-z', range]),
    ctx.gitRead(repoPath, ['diff', '--name-status', '-z', range]),
  ]);

  const statusByPath = new Map(parseGitNameStatusZ(statusRes.stdout).map(f => [f.path, f.rawStatus]));
  const filesChanged = parseGitNumstatZ(numstatRes.stdout).map(({ path, additions, deletions }) => ({
    path, insertions: additions, deletions, status: statusByPath.get(path) ?? 'M',
  }));

  return {
    diffStat: statRes.stdout.trim(),
    filesChanged,
  };
}

export async function readBranchCommitSubjects(
  ctx: GitQueryContext,
  repoPath: string,
  targetRef: string,
  headRef: string,
): Promise<string[]> {
  if (!targetRef || !headRef || targetRef === headRef) return [];
  const res = await ctx.gitRead(repoPath, [
    'log',
    '--no-merges',
    '-n',
    '5',
    '--format=%s',
    `${targetRef}..${headRef}`,
  ]);
  if (res.exitCode !== 0 || !res.stdout.trim()) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}
