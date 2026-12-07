import { spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  DEFAULT_DIFF_MAX_BYTES,
  DEFAULT_DIFF_MAX_LINES,
  DEFAULT_GIT_COMMITS_LIMIT,
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_VERIFY_TIMEOUT_MS,
  DEFAULT_WORKTREE_SETUP_TIMEOUT_MS,
  MAX_GIT_COMMITS_LIMIT,
  MAX_WORKTREE_SETUP_COMMAND_LENGTH,
  analyzeTaskTitleForMergeCommit,
  buildRecommendedMergeCommitMessage,
  normalizeCustomMergeCommitMessage,
  validateWorktreeLinkPath,
  type Alert,
  type DiffHunk,
  type DiffLine,
  type GitChangeFileStatus,
  type InspectRepoResponse,
  type MergeDiffFile,
  type MergePreview,
  type MergeResult,
  type MergeStrategy,
  type MergeTaskRequest,
  type Task,
  type TaskDiffFile,
  type TaskDiffResponse,
  type VerifyRunResult,
  type VerifyStepResult,
  type WorkspaceConfig,
  type WorkspaceGitChangeFile,
  type WorkspaceGitChangesResponse,
  type WorkspaceGitCommitDetailResponse,
  type WorkspaceGitCommitsResponse,
  type WorkspaceGitCommitsScope,
  type WorkspaceGitCommitSummary,
} from '@24hours/shared';
import { DaemonHttpError, taskTransferConflict } from './errors.js';
import {
  execFileCapture,
  newId,
  runShellCommand,
  slugify,
  type ExecFileCaptureResult,
} from './execUtil.js';
import { resolveRealGitPath } from './gitShim.js';
import type { PtyManager } from './ptyManager.js';
import type { ShortTmpDirManager } from './shortTmpDir.js';
import { inspectRepoWorkspaceConfig, type DaemonStore } from './store.js';
import { TASK_COMPLETION_ALERT_KINDS } from './taskAlerts.js';

export type GitCommandRunner = (
  cwd: string,
  args: string[],
  timeoutMs?: number,
  extraEnv?: NodeJS.ProcessEnv,
) => Promise<ExecFileCaptureResult>;

const READ_ONLY_GIT_ENV: NodeJS.ProcessEnv = {
  GIT_NO_LAZY_FETCH: '1',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
  LANG: 'C',
  LC_MESSAGES: 'C',
  LANGUAGE: 'C',
};

const MISSING_GIT_OBJECT_PATTERN =
  /could not fetch|promisor|lazy fetch|bad object|unable to read|could not read|missing (?:blob|tree|object)|invalid object|did not send all necessary objects/i;

function isMissingGitObjectError(stderr: string): boolean {
  return MISSING_GIT_OBJECT_PATTERN.test(stderr);
}

export interface ConflictCheckResult {
  conflicts: string[];
  indeterminate: boolean;
  error: string | null;
}

export interface MergeActorContext {
  actor: 'human' | 'advisor';
  actorPaneId?: string;
}

interface MergeBranches {
  repoPath: string;
  worktreePath: string;
  sourceBranch: string;
  targetBranch: string;
}

interface CompletedGitMerge {
  repoPath: string;
  worktreePath: string;
  sourceBranch: string;
  taskBranchName: Task['branchName'];
  taskWorktreePath: Task['worktreePath'];
  result: MergeResult & { ok: true; mergedSha: string; mergedBy: MergeActorContext['actor'] };
  cleanupAlert?: Pick<Alert, 'title' | 'message'>;
}

export interface TaskDiffOptions {
  file?: string;
  maxBytes?: number;
  maxLines?: number;
}

export interface WorkingTreeChangesOptions extends TaskDiffOptions {
  cwd?: string;
  paneId?: string;
}

export interface WorkspaceGitCommitsOptions {
  cwd?: string;
  paneId?: string;
  limit?: number;
  skip?: number;
  scope?: WorkspaceGitCommitsScope;
}

export interface WorkspaceGitCommitDetailOptions extends TaskDiffOptions {
  cwd?: string;
  paneId?: string;
}

export interface ParsedGitNumstatEntry {
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export interface ParsedGitNameStatusEntry {
  rawStatus: string;
  indexStatus: string;
  status: GitChangeFileStatus;
  path: string;
  oldPath?: string;
}

const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

export function validateCommitSha(rawSha: string): string {
  if (!COMMIT_SHA_PATTERN.test(rawSha)) {
    throw new DaemonHttpError(
      400,
      'INVALID_COMMIT_SHA',
      'Commit SHA must be a 7 to 64 character hexadecimal string.',
    );
  }
  return rawSha.toLowerCase();
}

export function parseRawCommitHeaderParents(rawCommitObject: string): string[] {
  const parents: string[] = [];
  const normalized = rawCommitObject.replace(/\r\n/g, '\n');
  for (const line of normalized.split('\n')) {
    if (line === '') break;
    if (line.startsWith('parent ')) {
      const oid = line.slice('parent '.length).trim().toLowerCase();
      if (FULL_GIT_OID.test(oid)) {
        parents.push(oid);
      }
    }
  }
  return parents;
}

export function parseCatFileCommitParentsBatch(buf: Buffer): Map<string, string[]> {
  const parentsBySha = new Map<string, string[]>();
  let offset = 0;

  while (offset < buf.length) {
    const nlIdx = buf.indexOf(0x0a, offset);
    if (nlIdx === -1) break;
    const headerLine = buf.subarray(offset, nlIdx).toString('utf8').replace(/\r$/, '');
    offset = nlIdx + 1;

    const match = headerLine.match(/^([0-9a-f]{40}|[0-9a-f]{64}) commit (\d+)$/i);
    if (!match) {
      // Missing or non-commit entry (`<oid> missing`) has no payload body.
      continue;
    }

    const oid = match[1]!.toLowerCase();
    const byteSize = Number.parseInt(match[2]!, 10);
    if (!Number.isSafeInteger(byteSize) || byteSize < 0 || offset + byteSize > buf.length) {
      break;
    }

    const payload = buf.subarray(offset, offset + byteSize).toString('utf8');
    parentsBySha.set(oid, parseRawCommitHeaderParents(payload));
    offset += byteSize;
    // Skip trailing newline after object payload
    if (offset < buf.length && buf[offset] === 0x0a) {
      offset += 1;
    }
  }

  return parentsBySha;
}

/**
 * Parses NUL-delimited `git ... --numstat -z` output cleanly, preserving spaces,
 * UTF-8 characters, binary markers (`-`), and renames (`add\tdel\t\0old\0new\0`).
 */
export function parseGitNumstatZ(rawStdout: string): ParsedGitNumstatEntry[] {
  if (!rawStdout) return [];
  const cleaned = rawStdout.replace(/^\r?\n/, '');
  if (!cleaned) return [];

  const tokens = cleaned.split('\0');
  const entries: ParsedGitNumstatEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const match = token.match(/^(\d+|-)\t(\d+|-)\t([\s\S]*)$/);
    if (!match) continue;

    const addStr = match[1]!;
    const delStr = match[2]!;
    const pathPart = match[3] ?? '';
    const isBinary = addStr === '-' || delStr === '-';
    const additions = isBinary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = isBinary ? 0 : Number.parseInt(delStr, 10) || 0;

    if (pathPart === '') {
      const oldPath = tokens[i + 1] ?? '';
      const newPath = tokens[i + 2] ?? '';
      i += 2;
      if (!newPath) continue;
      entries.push({
        path: newPath,
        ...(oldPath && oldPath !== newPath ? { oldPath } : {}),
        additions,
        deletions,
        isBinary,
      });
    } else {
      entries.push({
        path: pathPart,
        additions,
        deletions,
        isBinary,
      });
    }
  }

  return entries;
}

/**
 * Parses NUL-delimited `git diff-tree ... --name-status -z` output cleanly.
 */
export function parseGitNameStatusZ(rawStdout: string): ParsedGitNameStatusEntry[] {
  if (!rawStdout) return [];
  const tokens = rawStdout.split('\0');
  const entries: ParsedGitNameStatusEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const rawStatus = tokens[i];
    if (!rawStatus) continue;
    const code = rawStatus[0] ?? 'M';
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 2;
      if (!newPath) continue;
      entries.push({
        rawStatus,
        indexStatus: code,
        status: 'renamed',
        path: newPath,
        ...(oldPath && oldPath !== newPath ? { oldPath } : {}),
      });
    } else {
      const filePath = tokens[i + 1];
      i += 1;
      if (!filePath) continue;
      let status: GitChangeFileStatus = 'modified';
      if (code === 'A') status = 'added';
      else if (code === 'D') status = 'deleted';
      else if (code === 'U') status = 'conflicted';
      entries.push({
        rawStatus,
        indexStatus: code,
        status,
        path: filePath,
      });
    }
  }

  return entries;
}

function splitFirstN(input: string, delimiter: string, count: number): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < count; i += 1) {
    const idx = input.indexOf(delimiter, start);
    if (idx === -1) {
      parts.push(input.slice(start));
      return parts;
    }
    parts.push(input.slice(start, idx));
    start = idx + delimiter.length;
  }
  parts.push(input.slice(start));
  return parts;
}

function parseCommitMetadataFields(rawMeta: string): WorkspaceGitCommitSummary | null {
  const trimmedMeta = rawMeta.endsWith('\x1f') ? rawMeta.slice(0, -1) : rawMeta;
  const fields = splitFirstN(trimmedMeta, '\x1f', 7);
  if (fields.length < 7) return null;

  const sha = (fields[0] ?? '').trim().toLowerCase();
  if (!FULL_GIT_OID.test(sha)) return null;

  const shortShaVal = (fields[1] ?? '').trim() || sha.slice(0, 7);
  const authorName = fields[2] ?? '';
  const authorEmail = fields[3] ?? '';
  const authoredAt = (fields[4] ?? '').trim();
  const parentsRaw = (fields[5] ?? '').trim();
  const parents = parentsRaw
    ? parentsRaw.split(/\s+/).map((p) => p.toLowerCase()).filter(Boolean)
    : [];
  const subject = fields[6] ?? '';
  const body = (fields[7] ?? '').replace(/\r\n/g, '\n').trimEnd();

  return {
    sha,
    shortSha: shortShaVal,
    subject,
    body,
    authorName,
    authorEmail,
    authoredAt,
    parents,
    isMerge: parents.length > 1,
  };
}

/**
 * Parses `git log --diff-merges=first-parent --numstat -z --format='%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s%x1f%b%x1f'`
 * without breaking on newlines, quotes, tabs, or special characters in commit messages or filenames.
 */
export function parseGitLogWithNumstatZ(
  rawStdout: string,
  options: { includeStats?: boolean } = {},
): WorkspaceGitCommitSummary[] {
  const includeStats = options.includeStats !== false;
  if (!rawStdout) return [];
  const records = rawStdout.split(/(?:^|\0)\x1e(?=(?:[0-9a-f]{40}|[0-9a-f]{64})\x1f)/i);
  const commits: WorkspaceGitCommitSummary[] = [];

  for (const record of records) {
    if (!record) continue;
    const nulIdx = record.indexOf('\0');
    const metaPart = nulIdx >= 0 ? record.slice(0, nulIdx) : record;
    const numstatPart = nulIdx >= 0 ? record.slice(nulIdx + 1) : '';

    const summary = parseCommitMetadataFields(metaPart);
    if (!summary) continue;

    if (!includeStats) {
      commits.push(summary);
      continue;
    }

    const stats = parseGitNumstatZ(numstatPart);
    let additions = 0;
    let deletions = 0;
    for (const stat of stats) {
      additions += stat.additions;
      deletions += stat.deletions;
    }

    commits.push({
      ...summary,
      filesChanged: stats.length,
      additions,
      deletions,
    });
  }

  return commits;
}

export interface ParsedPorcelainEntry {
  path: string;
  oldPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  status: GitChangeFileStatus;
  staged: boolean;
  unstaged: boolean;
}

/**
 * Parses NUL-delimited `git status --porcelain=v1 -z` output cleanly,
 * preserving spaces, quotes, and non-ASCII filenames without escaping ambiguity.
 */
export function parseGitPorcelainZ(rawStdout: string): ParsedPorcelainEntry[] {
  if (!rawStdout) return [];
  const tokens = rawStdout.split('\0');
  const entries: ParsedPorcelainEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const indexStatus = token[0] ?? ' ';
    const worktreeStatus = token[1] ?? ' ';
    const filePath = token.slice(3);
    if (!filePath) continue;

    let oldPath: string | undefined;
    if (
      indexStatus === 'R' ||
      indexStatus === 'C' ||
      worktreeStatus === 'R' ||
      worktreeStatus === 'C'
    ) {
      const nextToken = tokens[i + 1];
      if (nextToken !== undefined) {
        oldPath = nextToken;
        i += 1;
      }
    }

    const pair = `${indexStatus}${worktreeStatus}`;
    let status: GitChangeFileStatus = 'modified';
    if (
      indexStatus === 'U' ||
      worktreeStatus === 'U' ||
      pair === 'AA' ||
      pair === 'DD'
    ) {
      status = 'conflicted';
    } else if (pair === '??') {
      status = 'untracked';
    } else if (
      indexStatus === 'R' ||
      worktreeStatus === 'R' ||
      indexStatus === 'C' ||
      worktreeStatus === 'C'
    ) {
      status = 'renamed';
    } else if (indexStatus === 'A' || worktreeStatus === 'A') {
      status = 'added';
    } else if (indexStatus === 'D' || worktreeStatus === 'D') {
      status = 'deleted';
    }

    const staged = indexStatus !== ' ' && indexStatus !== '?';
    const unstaged = worktreeStatus !== ' ';

    entries.push({
      path: filePath,
      ...(oldPath ? { oldPath } : {}),
      indexStatus,
      worktreeStatus,
      status,
      staged,
      unstaged,
    });
  }

  return entries;
}

export interface WorktreeCleanupCheckResult {
  safeToRemove: boolean;
  relocatedPaneIds?: string[];
  warning?: string;
}

const FULL_GIT_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

interface RegisteredWorktree {
  path: string;
  branchRef?: string;
  headSha?: string;
}

interface TaskTransferGitCheck {
  worktreePaths: string[];
  checkedHeadSha?: string;
  defaultSha?: string;
  cleanupPath?: string;
  cleanupGitDir?: string;
  cleanupGitlinkPaths?: string[];
  cleanupIdentity?: string;
}

function taskWorktreeRoot(workspace: WorkspaceConfig): string {
  return workspace.worktreeBaseDir
    ? resolve(workspace.repoPath, workspace.worktreeBaseDir)
    : resolve(workspace.repoPath, '.24hours', 'worktrees');
}

function taskWorktreeDirectoryName(taskId: string, branchName: string): string {
  return slugify(`${taskId}-${branchName.replace(/^24h\//, '')}`, 48);
}

function realpathOrResolve(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function isInsideDirectory(path: string, directory: string): boolean {
  const rel = relative(directory, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function pathDependsOnDirectory(candidatePath: string, protectedDirs: readonly string[]): boolean {
  const separator = sep === '\\' ? /[\\/]/ : '/';
  const { root } = parse(candidatePath);
  let directory = root ? resolve(root) : process.cwd();
  const pending = candidatePath.slice(root.length).split(separator).reverse();
  let symlinkHops = 0;

  if (protectedDirs.some((protectedDir) => isInsideDirectory(directory, protectedDir))) return true;
  while (pending.length > 0) {
    const segment = pending.pop()!;
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      directory = dirname(directory);
      continue;
    }

    const entryPath = join(directory, segment);
    if (protectedDirs.some((protectedDir) => isInsideDirectory(entryPath, protectedDir))) return true;

    let target: string | undefined;
    try {
      if (lstatSync(entryPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
        target = readlinkSync(entryPath);
      }
    } catch {
      // Keep checking subsequent segments for paths that cannot currently be resolved.
    }
    if (target === undefined) {
      directory = entryPath;
      continue;
    }

    if (++symlinkHops > 64) return false;
    const targetRoot = parse(target).root;
    if (targetRoot) directory = resolve(directory, targetRoot);
    pending.push(...target.slice(targetRoot.length).split(separator).reverse());
  }
  return false;
}

function assertEmptyGitlinks(worktreePath: string, gitlinkPaths: readonly string[]): void {
  for (const gitlinkPath of gitlinkPaths) {
    const segments = gitlinkPath.split('/');
    // The Git runner decodes UTF-8, so a replacement character makes the path ambiguous.
    if (gitlinkPath.includes('\uFFFD') || segments.some((segment) => (
      !segment || segment === '.' || segment === '..' || (sep === '\\' && /[:\\]|[. ]$/.test(segment))
    ))) {
      throw new Error(`Git reported an unsafe submodule path at ${worktreePath}.`);
    }

    let path = worktreePath;
    let missing = false;
    for (const segment of segments) {
      path = join(path, segment);
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) {
        missing = true;
        break;
      }
      if (!entry.isDirectory()) {
        throw new Error(`The task checkout has an unsafe submodule entry at ${path}.`);
      }
    }
    if (missing) continue;

    const directory = opendirSync(path, { bufferSize: 1 });
    try {
      if (directory.readSync()) {
        throw taskTransferConflict('dirty', `The task worktree has a nonempty submodule directory at ${path}.`);
      }
    } finally {
      directory.closeSync();
    }
  }
}

export interface GitManagerCallbacks {
  onBoardUpdated?: (workspaceId: string, reason: 'task_updated' | 'task_merged', task: Task) => void;
  onAlertCreated?: (workspaceId: string, alert: Alert) => void;
  onAlertUpdated?: (workspaceId: string, alert: Alert) => void;
  /**
   * Invoked before `git worktree remove` so active PTY sessions inside the worktree can be
   * cleanly stopped/relocated (or cleanup deferred with a warning if busy).
   */
  onBeforeWorktreeCleanup?: (info: {
    workspaceId: string;
    taskId: string;
    worktreePath: string;
    repoPath: string;
  }) => Promise<WorktreeCleanupCheckResult> | WorktreeCleanupCheckResult;
  onTaskMerged?: (workspaceId: string, task: Task) => void;
  /** Shared short TMPDIR lifecycle manager (for task worktree setup & cleanup). */
  shortTmpDirManager?: ShortTmpDirManager;
  /** Optional timeout override for `worktreeSetupCommand` (defaults to `DEFAULT_WORKTREE_SETUP_TIMEOUT_MS`). */
  worktreeSetupTimeoutMs?: number;
  /** Optional controlled environment builder for `worktreeSetupCommand` (short TMPDIR + git push guardrails). */
  buildWorktreeSetupEnv?: (
    workspace: WorkspaceConfig,
    task: Task,
    worktreePath: string,
  ) => NodeJS.ProcessEnv;
  /** Optional injectable Git command runner for deterministic testing (e.g. Git <2.38 fallback). */
  gitRunner?: GitCommandRunner;
}

const HARDLINK_FALLBACK_ERRNO = new Set([
  'EXDEV',
  'EPERM',
  'EACCES',
  'EMLINK',
  'ENOTSUP',
  'EOPNOTSUPP',
]);

function isCanonicalPathStrictlyInside(candidate: string, canonicalRoot: string): boolean {
  const isWin = process.platform === 'win32';
  const normCandidate = isWin ? candidate.toLowerCase() : candidate;
  const normRoot = isWin ? canonicalRoot.toLowerCase() : canonicalRoot;
  if (normCandidate === normRoot) return false;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate.startsWith(prefix);
}

function isCanonicalPathEqualOrInside(candidate: string, canonicalRoot: string): boolean {
  const isWin = process.platform === 'win32';
  const normCandidate = isWin ? candidate.toLowerCase() : candidate;
  const normRoot = isWin ? canonicalRoot.toLowerCase() : canonicalRoot;
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate.startsWith(prefix);
}

/**
 * Zero-copy worktree path cloner:
 * - Linux: tries CoW `cp -a --reflink=always` first (Btrfs/XFS write isolation + zero extra blocks);
 *   if unsupported (e.g. ext4), cleans partial output and falls back to `cp -al` hard-links
 *   (never silently downgrading to full-byte copy on ext4), then Node recursive hard-link fallback.
 * - macOS: tries APFS CoW `cp -cRP`, falling back to Node recursive hard-link.
 * - Other platforms: uses Node `recursiveHardLinkOrCopy`.
 */
export async function cloneWorktreePathZeroCopy(
  srcPath: string,
  destPath: string,
  wtRoot: string,
  options: {
    platform?: NodeJS.Platform;
    execRunner?: (
      file: string,
      args: string[],
      opts: { timeoutMs?: number },
    ) => Promise<ExecFileCaptureResult>;
    fallbackFn?: (src: string, dst: string) => void;
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const runExec = options.execRunner ?? execFileCapture;
  const runFallback = options.fallbackFn ?? recursiveHardLinkOrCopy;

  const cleanupPartial = () => {
    if (!isCanonicalPathStrictlyInside(resolve(destPath), wtRoot)) return;
    try {
      lstatSync(destPath);
      rmSync(destPath, { recursive: true, force: true });
    } catch {
      // ignore if already absent
    }
  };

  if (platform === 'linux') {
    const reflinkRes = await runExec('cp', ['-a', '--reflink=always', '--', srcPath, destPath], {
      timeoutMs: 60_000,
    });
    if (reflinkRes.exitCode === 0) return;
    cleanupPartial();

    const hardlinkRes = await runExec('cp', ['-al', '--', srcPath, destPath], {
      timeoutMs: 60_000,
    });
    if (hardlinkRes.exitCode === 0) return;
    cleanupPartial();
    runFallback(srcPath, destPath);
    return;
  }

  if (platform === 'darwin') {
    const cpRes = await runExec('cp', ['-cRP', '--', srcPath, destPath], {
      timeoutMs: 60_000,
    });
    if (cpRes.exitCode === 0) return;
    cleanupPartial();
    runFallback(srcPath, destPath);
    return;
  }

  runFallback(srcPath, destPath);
}

/**
 * Recursively hard-links a file or directory tree from `src` to `dst` using `lstatSync`
 * (never dereferencing symlinks). Relative symlinks (such as pnpm `node_modules/.pnpm`
 * links) are recreated verbatim; regular files prefer `linkSync` and fall back to
 * `copyFileSync` when crossing filesystems (`EXDEV`) or hitting hard-link limits (`EMLINK`).
 */
export function recursiveHardLinkOrCopy(
  src: string,
  dst: string,
  options: {
    linkFn?: (existingPath: string, newPath: string) => void;
    copyFn?: (srcPath: string, destPath: string) => void;
  } = {},
): void {
  const linkFile = options.linkFn ?? linkSync;
  const copyFile = options.copyFn ?? copyFileSync;
  const st = lstatSync(src);

  if (st.isSymbolicLink()) {
    const target = readlinkSync(src);
    symlinkSync(target, dst);
    return;
  }

  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true });
    const dir = opendirSync(src);
    try {
      for (;;) {
        const entry = dir.readSync();
        if (!entry) break;
        recursiveHardLinkOrCopy(join(src, entry.name), join(dst, entry.name), options);
      }
    } finally {
      dir.closeSync();
    }
    return;
  }

  if (st.isFile()) {
    try {
      linkFile(src, dst);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code && HARDLINK_FALLBACK_ERRNO.has(code)) {
        copyFile(src, dst);
      } else {
        throw err;
      }
    }
  }
}

function unquoteGitPath(raw: string): string {
  const cleaned = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  if (cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"')) {
    const inner = cleaned.slice(1, -1);
    return inner.replace(/\\(["\\tnr])/g, (_m, ch: string) => {
      switch (ch) {
        case 't':
          return '\t';
        case 'n':
          return '\n';
        case 'r':
          return '\r';
        default:
          return ch;
      }
    });
  }
  return cleaned;
}

function parseDiffGitHeaderPaths(line: string): { oldPath: string; newPath: string } | null {
  const prefix = 'diff --git ';
  if (!line.startsWith(prefix)) return null;
  const rest = line.slice(prefix.length).replace(/\r$/, '');

  // Quoted paths: "a/..." "b/..."
  const quotedMatch = rest.match(/^"a\/((?:[^"\\]|\\.)+)"\s+"b\/((?:[^"\\]|\\.)+)"$/);
  if (quotedMatch) {
    return {
      oldPath: unquoteGitPath(`"${quotedMatch[1]}"`),
      newPath: unquoteGitPath(`"${quotedMatch[2]}"`),
    };
  }

  // Mixed or unquoted paths
  const bMarkerIdx = rest.lastIndexOf(' b/');
  if (rest.startsWith('a/') && bMarkerIdx > 2) {
    const candidateOld = rest.slice(2, bMarkerIdx);
    const candidateNew = rest.slice(bMarkerIdx + 3);
    // If file wasn't renamed, old and new halves match verbatim even with spaces in filename
    if (candidateOld === candidateNew) {
      return { oldPath: candidateOld, newPath: candidateNew };
    }
    return { oldPath: unquoteGitPath(candidateOld), newPath: unquoteGitPath(candidateNew) };
  }

  const genericMatch = rest.match(/^(?:"a\/(.+)"|a\/(\S+))\s+(?:"b\/(.+)"|b\/(\S+))$/);
  if (genericMatch) {
    return {
      oldPath: unquoteGitPath(genericMatch[1] ? `"${genericMatch[1]}"` : genericMatch[2] ?? ''),
      newPath: unquoteGitPath(genericMatch[3] ? `"${genericMatch[3]}"` : genericMatch[4] ?? ''),
    };
  }

  return null;
}

function stripDiffPrefixPath(raw: string, expectedPrefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(raw);
  if (unquoted.startsWith(expectedPrefix)) {
    return unquoted.slice(expectedPrefix.length);
  }
  return unquoted;
}

/**
 * Parses `git diff --no-color --unified=3` output into structured `TaskDiffFile[]` entries
 * with accurate old/new line numbers, hunk coordinates, rename/status tracking, and binary detection.
 */
export function parseUnifiedDiff(rawDiff: string): TaskDiffFile[] {
  if (!rawDiff || rawDiff.trim().length === 0) {
    return [];
  }

  const lines = rawDiff.replace(/\r\n/g, '\n').split('\n');
  // Drop a single trailing empty element caused by final newline
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const files: TaskDiffFile[] = [];
  let currentFile:
    | (TaskDiffFile & {
        _headerOldPath?: string;
      })
    | null = null;
  let currentHunk: DiffHunk | null = null;
  let curOldLine = 0;
  let curNewLine = 0;

  const finalizeCurrentFile = () => {
    if (!currentFile) return;
    if (currentFile.isBinary) {
      currentFile.hunks = [];
      currentFile.additions = 0;
      currentFile.deletions = 0;
    }
    const { _headerOldPath: _unused, ...cleanFile } = currentFile;
    if (cleanFile.oldPath && cleanFile.oldPath === cleanFile.path) {
      delete cleanFile.oldPath;
    }
    files.push(cleanFile);
    currentFile = null;
    currentHunk = null;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      finalizeCurrentFile();
      const parsedPaths = parseDiffGitHeaderPaths(line);
      currentFile = {
        path: parsedPaths?.newPath ?? '',
        _headerOldPath: parsedPaths?.oldPath,
        status: 'modified',
        additions: 0,
        deletions: 0,
        isBinary: false,
        hunks: [],
      };
      continue;
    }

    if (!currentFile) {
      continue;
    }

    // Hunk header starts a new hunk regardless of previous state
    const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (hunkMatch) {
      const oldStart = Number.parseInt(hunkMatch[1], 10);
      const oldLines = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3], 10);
      const newLines = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      currentHunk = {
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: [],
      };
      currentFile.hunks.push(currentHunk);
      curOldLine = oldStart;
      curNewLine = newStart;
      continue;
    }

    if (currentHunk) {
      let diffLine: DiffLine | null = null;
      if (line.startsWith('+')) {
        diffLine = {
          kind: 'add',
          content: line.slice(1),
          oldLineNumber: null,
          newLineNumber: curNewLine,
        };
        curNewLine += 1;
        currentFile.additions += 1;
      } else if (line.startsWith('-')) {
        diffLine = {
          kind: 'del',
          content: line.slice(1),
          oldLineNumber: curOldLine,
          newLineNumber: null,
        };
        curOldLine += 1;
        currentFile.deletions += 1;
      } else if (line.startsWith(' ')) {
        diffLine = {
          kind: 'context',
          content: line.slice(1),
          oldLineNumber: curOldLine,
          newLineNumber: curNewLine,
        };
        curOldLine += 1;
        curNewLine += 1;
      } else if (line.startsWith('\\')) {
        diffLine = {
          kind: 'meta',
          content: line,
          oldLineNumber: null,
          newLineNumber: null,
        };
      } else if (line === '') {
        // Rare fallback if trailing space on blank context line was stripped
        diffLine = {
          kind: 'context',
          content: '',
          oldLineNumber: curOldLine,
          newLineNumber: curNewLine,
        };
        curOldLine += 1;
        curNewLine += 1;
      }

      if (diffLine) {
        currentHunk.lines.push(diffLine);
      }
      continue;
    }

    // File-level metadata headers (before first hunk)
    if (line.startsWith('new file mode ')) {
      currentFile.status = 'added';
    } else if (line.startsWith('deleted file mode ')) {
      currentFile.status = 'deleted';
    } else if (line.startsWith('rename from ')) {
      currentFile.status = 'renamed';
      currentFile.oldPath = unquoteGitPath(line.slice('rename from '.length));
    } else if (line.startsWith('rename to ')) {
      currentFile.status = 'renamed';
      currentFile.path = unquoteGitPath(line.slice('rename to '.length));
    } else if (line.startsWith('copy from ')) {
      currentFile.status = 'copied';
      currentFile.oldPath = unquoteGitPath(line.slice('copy from '.length));
    } else if (line.startsWith('copy to ')) {
      currentFile.status = 'copied';
      currentFile.path = unquoteGitPath(line.slice('copy to '.length));
    } else if (
      (line.startsWith('Binary files ') && line.endsWith(' differ')) ||
      line === 'GIT binary patch'
    ) {
      currentFile.isBinary = true;
    } else if (line.startsWith('--- ')) {
      const oldSpec = line.slice(4).replace(/\t$/, '');
      if (oldSpec === '/dev/null') {
        currentFile.status = 'added';
      } else {
        const parsedOld = stripDiffPrefixPath(oldSpec, 'a/');
        if (currentFile.status === 'deleted' && parsedOld) {
          currentFile.path = parsedOld;
        }
      }
    } else if (line.startsWith('+++ ')) {
      const newSpec = line.slice(4).replace(/\t$/, '');
      if (newSpec === '/dev/null') {
        currentFile.status = 'deleted';
      } else {
        const parsedNew = stripDiffPrefixPath(newSpec, 'b/');
        if (parsedNew) {
          currentFile.path = parsedNew;
        }
      }
    }
  }

  finalizeCurrentFile();
  return files;
}

function validateDiffFilePath(rawFile: string): string {
  if (rawFile.includes('\0')) {
    throw new DaemonHttpError(400, 'INVALID_FILE_PATH', 'Diff file path must not contain null bytes.');
  }
  if (rawFile.trim().length === 0) {
    throw new DaemonHttpError(400, 'INVALID_FILE_PATH', 'Diff file path must not be empty.');
  }
  const normalized = process.platform === 'win32' ? rawFile.replace(/\\/g, '/') : rawFile;
  if (
    normalized.startsWith('/') ||
    (process.platform === 'win32' && normalized.includes(':'))
  ) {
    throw new DaemonHttpError(
      400,
      'INVALID_FILE_PATH',
      'Diff file path must be a repository-relative path.',
    );
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw new DaemonHttpError(
      400,
      'INVALID_FILE_PATH',
      'Diff file path must not contain ".." path traversal segments.',
    );
  }
  const cleaned = normalized.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!cleaned) {
    throw new DaemonHttpError(400, 'INVALID_FILE_PATH', 'Diff file path is invalid.');
  }
  return cleaned;
}

function assertExpectedMergeHead(expectedHeadSha: string, actualHeadSha: string): void {
  const expected = expectedHeadSha.trim().toLowerCase();
  const actual = actualHeadSha.toLowerCase();
  if (expected.length === 40 ? actual === expected : actual.startsWith(expected)) return;
  throw new DaemonHttpError(
    409,
    'SHA_MISMATCH',
    `HEAD SHA mismatch: expected ${expectedHeadSha}, actual ${actualHeadSha}. Re-inspect merge preview before merging.`,
    { expectedHeadSha, actualHeadSha },
  );
}

const MAX_PASSIVE_MANIFEST_BYTES = 512 * 1024;
type NodePackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm';

function readTextFileSafely(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_PASSIVE_MANIFEST_BYTES) return null;
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function detectNodePackageManager(repoRoot: string, rawPackageManager?: unknown): NodePackageManager {
  if (existsSync(join(repoRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(repoRoot, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(repoRoot, 'bun.lock')) || existsSync(join(repoRoot, 'bun.lockb'))) {
    return 'bun';
  }
  if (typeof rawPackageManager === 'string') {
    const normalized = rawPackageManager.trim().toLowerCase();
    if (normalized.startsWith('pnpm@')) return 'pnpm';
    if (normalized.startsWith('yarn@')) return 'yarn';
    if (normalized.startsWith('bun@')) return 'bun';
    if (normalized.startsWith('npm@')) return 'npm';
  }
  return 'npm';
}

function formatNodeScriptCommand(pm: NodePackageManager, scriptName: string): string {
  switch (pm) {
    case 'pnpm':
      return `pnpm ${scriptName}`;
    case 'yarn':
      return `yarn ${scriptName}`;
    case 'bun':
      return `bun run ${scriptName}`;
    case 'npm':
    default:
      return scriptName === 'test' ? 'npm test' : `npm run ${scriptName}`;
  }
}

function hasExplicitPytestConfig(targetDir: string): boolean {
  if (existsSync(join(targetDir, 'pytest.ini')) || existsSync(join(targetDir, '.pytest.ini'))) {
    return true;
  }
  for (const fileName of ['setup.cfg', 'tox.ini'] as const) {
    const content = readTextFileSafely(join(targetDir, fileName));
    if (content && /(?:^|\r?\n)\s*\[(?:tool:)?pytest\]|\bpytest\b/i.test(content)) {
      return true;
    }
  }
  return false;
}

/**
 * Purely read-only manifest scanner that suggests up to 3 verification commands
 * from the inspected directory without ever executing any repository scripts or external build tools.
 */
export function detectRecommendedVerifyCommands(targetDir: string): string[] {
  const recommendations: string[] = [];
  const pushUnique = (cmd: string) => {
    const normalized = cmd.trim();
    if (!normalized || recommendations.includes(normalized) || recommendations.length >= 3) {
      return;
    }
    recommendations.push(normalized);
  };

  // 1. Node / JS / TS via package.json + lockfile / packageManager heuristic
  const pkgRaw = readTextFileSafely(join(targetDir, 'package.json'));
  if (pkgRaw !== null) {
    try {
      const parsed: unknown = JSON.parse(pkgRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const pkg = parsed as { packageManager?: unknown; scripts?: unknown };
        const scripts =
          pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)
            ? (pkg.scripts as Record<string, unknown>)
            : null;
        if (scripts) {
          const pm = detectNodePackageManager(targetDir, pkg.packageManager);
          const hasScript = (name: string): boolean => {
            const val = scripts[name];
            if (typeof val !== 'string' || !val.trim()) return false;
            if (name === 'test' && /Error:\s*no test specified/i.test(val)) return false;
            return true;
          };

          for (const coreScript of ['typecheck', 'test', 'build'] as const) {
            if (hasScript(coreScript)) {
              pushUnique(formatNodeScriptCommand(pm, coreScript));
            }
          }
          if (recommendations.length < 3 && hasScript('lint')) {
            pushUnique(formatNodeScriptCommand(pm, 'lint'));
          }
        }
      }
    } catch {
      // Ignore malformed JSON safely and continue scanning other manifests.
    }
  }

  // 2. Rust via Cargo.toml
  if (recommendations.length < 3 && existsSync(join(targetDir, 'Cargo.toml'))) {
    pushUnique('cargo test');
    if (recommendations.length < 3) {
      pushUnique('cargo check');
    }
  }

  // 3. Python via pyproject.toml (requires explicit pytest/ruff evidence; uv only sets command prefix)
  const pyprojectRaw =
    recommendations.length < 3 ? readTextFileSafely(join(targetDir, 'pyproject.toml')) : null;
  if (pyprojectRaw !== null) {
    const usesUv =
      existsSync(join(targetDir, 'uv.lock')) || /\[tool\.uv\b/i.test(pyprojectRaw);
    const hasPytest = /\bpytest\b/i.test(pyprojectRaw) || hasExplicitPytestConfig(targetDir);
    const hasRuff =
      /\bruff\b/i.test(pyprojectRaw) ||
      existsSync(join(targetDir, 'ruff.toml')) ||
      existsSync(join(targetDir, '.ruff.toml'));

    if (hasPytest) {
      pushUnique(usesUv ? 'uv run pytest' : 'pytest');
    }
    if (hasRuff) {
      pushUnique(usesUv ? 'uv run ruff check .' : 'ruff check .');
    }
  }

  // 4. Makefile static top-level target scan (never invokes `make`)
  if (recommendations.length < 3) {
    const makefileRaw =
      readTextFileSafely(join(targetDir, 'Makefile')) ??
      readTextFileSafely(join(targetDir, 'makefile'));
    if (makefileRaw !== null) {
      const targets = new Set<string>();
      for (const line of makefileRaw.split(/\r?\n/)) {
        const match = /^([A-Za-z0-9_-]+)\s*:(?![:=])/.exec(line);
        if (match?.[1]) {
          targets.add(match[1]);
        }
      }
      for (const candidate of ['typecheck', 'test', 'check', 'build', 'lint'] as const) {
        if (targets.has(candidate)) {
          pushUnique(`make ${candidate}`);
        }
      }
    }
  }

  return recommendations;
}

export class GitManager {
  private readonly store: DaemonStore;
  private readonly callbacks: GitManagerCallbacks;
  private readonly pendingMergeFinalizations = new Map<string, CompletedGitMerge>();
  private readonly repoMergeLocks = new Map<string, Promise<unknown>>();
  private readonly gitExecutable: string;
  private gitRunner: GitCommandRunner;
  private usingCustomGitRunner: boolean;

  constructor(store: DaemonStore, callbacks: GitManagerCallbacks = {}) {
    this.store = store;
    this.callbacks = callbacks;
    this.gitExecutable = resolveRealGitPath(undefined, undefined, process.env) ?? 'git';
    this.usingCustomGitRunner = Boolean(callbacks.gitRunner);
    this.gitRunner =
      callbacks.gitRunner ??
      ((cwd, args, timeoutMs = 30_000, extraEnv) =>
        execFileCapture(this.gitExecutable, args, {
          cwd,
          timeoutMs,
          ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
        }));
  }

  /**
   * Overrides (or resets when undefined) the Git command runner — primarily used by tests
   * to simulate Git <2.38 or unexpected `git merge-tree` failures deterministically.
   */
  setGitRunner(runner?: GitCommandRunner): void {
    const active = runner ?? this.callbacks.gitRunner;
    this.usingCustomGitRunner = Boolean(active);
    this.gitRunner =
      active ??
      ((cwd, args, timeoutMs = 30_000, extraEnv) =>
        execFileCapture(this.gitExecutable, args, {
          cwd,
          timeoutMs,
          ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
        }));
  }

  private async git(cwd: string, args: string[], timeoutMs = 30_000) {
    return this.gitRunner(cwd, args, timeoutMs);
  }

  private async gitRead(cwd: string, args: string[], timeoutMs = 30_000) {
    return this.gitRunner(
      cwd,
      ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotepath=false', ...args],
      timeoutMs,
      READ_ONLY_GIT_ENV,
    );
  }

  private execGitBufferWithInput(
    cwd: string,
    args: string[],
    stdinText: string,
    timeoutMs = 30_000,
  ): Promise<{ stdout: Buffer; stderr: string; exitCode: number }> {
    return new Promise((resolveRun) => {
      const child = spawn(
        this.gitExecutable,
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

  private async resolveGitWorktreeRoot(targetDir: string): Promise<string> {
    const topRes = await this.gitRead(targetDir, ['rev-parse', '--show-toplevel']);
    if (topRes.exitCode === 0 && topRes.stdout.trim()) {
      return resolve(topRes.stdout.trim());
    }
    return targetDir;
  }

  private async readRealCommitParentsBatch(
    gitRoot: string,
    shas: readonly string[],
  ): Promise<Map<string, string[]>> {
    if (shas.length === 0) return new Map();
    if (this.usingCustomGitRunner) {
      const map = new Map<string, string[]>();
      for (const sha of shas) {
        const res = await this.gitRead(gitRoot, ['cat-file', 'commit', '--end-of-options', sha]);
        if (res.exitCode === 0) {
          map.set(sha, parseRawCommitHeaderParents(res.stdout));
        }
      }
      return map;
    }

    const res = await this.execGitBufferWithInput(
      gitRoot,
      ['cat-file', '--batch'],
      `${shas.join('\n')}\n`,
    );
    if (res.exitCode !== 0 && res.stdout.length === 0) {
      return new Map();
    }
    return parseCatFileCommitParentsBatch(res.stdout);
  }

  private async findLocalCommits(
    gitRoot: string,
    oids: readonly string[],
  ): Promise<Set<string>> {
    const unique = [...new Set(oids)];
    const existing = new Set<string>();
    if (unique.length === 0) return existing;

    if (this.usingCustomGitRunner) {
      for (const oid of unique) {
        const res = await this.gitRead(gitRoot, [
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

    const res = await this.execGitBufferWithInput(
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

  private async hasMissingCommitTree(
    gitRoot: string,
    shas: readonly string[],
  ): Promise<boolean> {
    for (const sha of shas) {
      const check = await this.gitRead(gitRoot, [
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

  private async isGitRepoReadOnly(dir: string): Promise<boolean> {
    if (!existsSync(dir)) return false;
    try {
      if (!statSync(dir).isDirectory()) return false;
    } catch {
      return false;
    }
    const res = await this.gitRead(dir, ['rev-parse', '--is-inside-work-tree']);
    return res.exitCode === 0 && res.stdout.trim() === 'true';
  }

  private async resolveGitTargetDir(workspace: WorkspaceConfig, cwd?: string): Promise<string> {
    const repoPath = resolve(workspace.repoPath);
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

    if (await this.isGitRepoReadOnly(candidate)) {
      return candidate;
    }
    if (candidate !== repoPath && (await this.isGitRepoReadOnly(repoPath))) {
      return repoPath;
    }

    throw new DaemonHttpError(
      400,
      'NOT_A_GIT_REPO',
      `Directory is not a Git repository: ${candidate}`,
    );
  }

  private async getSymbolicBranchReadOnly(dir: string): Promise<string> {
    const res = await this.gitRead(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    return res.exitCode === 0 ? res.stdout.trim() : '';
  }

  async isGitRepo(dir: string): Promise<boolean> {
    if (!existsSync(dir)) return false;
    try {
      if (!statSync(dir).isDirectory()) return false;
    } catch {
      return false;
    }
    const res = await this.git(dir, ['rev-parse', '--is-inside-work-tree']);
    return res.exitCode === 0 && res.stdout.trim() === 'true';
  }

  /**
   * Validates that `repoPath` exists, is a directory, and belongs to a Git repository,
   * detects the real default branch, and inspects `.24hours/workspace.json` for untrusted
   * executable fields.
   */
  async inspectRepo(repoPath: string): Promise<InspectRepoResponse> {
    const trimmed = repoPath.trim();
    if (!trimmed) {
      return {
        valid: false,
        exists: false,
        isGitRepo: false,
        hasRepoConfig: false,
        repoConfigHasExecFields: false,
        repoConfigSummary: null,
        error: 'repoPath must not be empty.',
      };
    }

    const resolved = resolve(trimmed);
    if (!existsSync(resolved)) {
      return {
        valid: false,
        exists: false,
        isGitRepo: false,
        hasRepoConfig: false,
        repoConfigHasExecFields: false,
        repoConfigSummary: null,
        error: `Path does not exist: ${resolved}`,
      };
    }

    let isDirectory = false;
    try {
      isDirectory = statSync(resolved).isDirectory();
    } catch {
      isDirectory = false;
    }

    if (!isDirectory) {
      return {
        valid: false,
        exists: true,
        isGitRepo: false,
        hasRepoConfig: false,
        repoConfigHasExecFields: false,
        repoConfigSummary: null,
        error: `Path is not a directory: ${resolved}`,
      };
    }

    const topRes = await this.git(resolved, ['rev-parse', '--show-toplevel']);
    if (topRes.exitCode !== 0 || !topRes.stdout.trim()) {
      return {
        valid: false,
        exists: true,
        isGitRepo: false,
        hasRepoConfig: false,
        repoConfigHasExecFields: false,
        repoConfigSummary: null,
        error: `Directory is not a Git repository: ${resolved}`,
      };
    }

    const repoRoot = resolve(topRes.stdout.trim());
    const defaultBranch = await this.detectDefaultBranch(repoRoot);
    const cfgInspection = inspectRepoWorkspaceConfig(repoRoot);
    const recommendedVerifyCommands = detectRecommendedVerifyCommands(resolved);

    return {
      valid: true,
      exists: true,
      isGitRepo: true,
      repoRoot,
      defaultBranch,
      hasRepoConfig: cfgInspection.hasRepoConfig,
      repoConfigHasExecFields: cfgInspection.hasExecFields,
      repoConfigSummary: cfgInspection.summary,
      ...(recommendedVerifyCommands.length > 0 ? { recommendedVerifyCommands } : {}),
    };
  }

  async detectDefaultBranch(repoRoot: string): Promise<string> {
    // 1. Remote origin/HEAD symbolic ref (e.g. origin/main or origin/master)
    const originHead = await this.git(repoRoot, [
      'symbolic-ref',
      '--short',
      'refs/remotes/origin/HEAD',
    ]);
    if (originHead.exitCode === 0) {
      const val = originHead.stdout.trim();
      if (val) {
        const stripped = val.replace(/^origin\//, '');
        if (stripped) return stripped;
      }
    }

    // 2. Current symbolic HEAD (works even on fresh repos before initial commit)
    const symHead = await this.git(repoRoot, ['symbolic-ref', '--short', 'HEAD']);
    if (symHead.exitCode === 0) {
      const val = symHead.stdout.trim();
      if (val && val !== 'HEAD') {
        return val;
      }
    }

    // 3. Common default branches present locally
    for (const candidate of ['main', 'master', 'develop']) {
      const check = await this.git(repoRoot, [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${candidate}`,
      ]);
      if (check.exitCode === 0) {
        return candidate;
      }
    }

    return 'main';
  }

  async getHeadSha(dir: string, ref = 'HEAD'): Promise<string> {
    const res = await this.git(dir, ['rev-parse', ref]);
    if (res.exitCode !== 0) {
      throw new DaemonHttpError(
        409,
        'GIT_REF_ERROR',
        `Failed to resolve Git SHA for ${ref}: ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    return res.stdout.trim();
  }

  async getCurrentBranch(dir: string): Promise<string> {
    const res = await this.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (res.exitCode !== 0) {
      throw new DaemonHttpError(
        409,
        'GIT_BRANCH_ERROR',
        `Failed to determine current branch: ${res.stderr.trim()}`,
      );
    }
    return res.stdout.trim();
  }

  async hasWorkingTreeChanges(dir: string): Promise<boolean> {
    const res = await this.git(dir, ['status', '--porcelain']);
    if (res.exitCode !== 0) {
      throw new DaemonHttpError(
        409,
        'GIT_STATUS_ERROR',
        `Failed to inspect git status in ${dir}: ${res.stderr.trim()}`,
      );
    }
    return res.stdout.trim().length > 0;
  }

  /**
   * Ensures local-only exclude patterns (`.24hours/` and any custom in-repo `worktreeBaseDir`)
   * exist in `.git/info/exclude` (never modifies `.gitignore`), so worktrees placed inside the
   * repository never dirty `git status` or block merges.
   */
  private async ensureLocalExclude(repoPath: string, patterns: string[]): Promise<void> {
    if (patterns.length === 0) return;
    const commonDirRes = await this.git(repoPath, ['rev-parse', '--git-common-dir']);
    if (commonDirRes.exitCode !== 0) return;
    const rawCommon = commonDirRes.stdout.trim();
    const commonDir = isAbsolute(rawCommon) ? rawCommon : resolve(repoPath, rawCommon);
    const infoDir = join(commonDir, 'info');
    const excludeFile = join(infoDir, 'exclude');
    try {
      mkdirSync(infoDir, { recursive: true });
      const existing = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : '';
      const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
      const toAdd: string[] = [];

      for (const rawPattern of patterns) {
        const trimmed = rawPattern.trim().replace(/^\/+/, '');
        if (!trimmed) continue;
        const normalized = trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
        const withoutSlash = normalized.slice(0, -1);
        if (!existingLines.has(normalized) && !existingLines.has(withoutSlash)) {
          toAdd.push(normalized);
          existingLines.add(normalized);
        }
      }

      if (toAdd.length > 0) {
        const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
        appendFileSync(excludeFile, `${prefix}${toAdd.join('\n')}\n`, 'utf8');
      }
    } catch {
      // non-fatal if filesystem is read-only
    }
  }

  private async resolveBaseBranch(workspace: WorkspaceConfig): Promise<string> {
    const check = await this.git(workspace.repoPath, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${workspace.defaultBranch}`,
    ]);
    if (check.exitCode === 0) {
      return workspace.defaultBranch;
    }
    return this.getCurrentBranch(workspace.repoPath);
  }

  /**
   * Ensures an isolated Git worktree exists for the task without touching the main checkout.
   */
  async ensureTaskWorktree(
    workspace: WorkspaceConfig,
    task: Task,
  ): Promise<{ task: Task; worktreePath: string; branchName: string }> {
    const repoPath = resolve(workspace.repoPath);
    if (!workspace.worktreeEnabled) {
      const branchName = task.branchName || (await this.getCurrentBranch(repoPath));
      return { task, worktreePath: repoPath, branchName };
    }

    if (!(await this.isGitRepo(repoPath))) {
      throw new DaemonHttpError(
        400,
        'NOT_A_GIT_REPO',
        `Workspace repoPath is not a Git repository: ${repoPath}`,
      );
    }

    if (
      task.worktreePath &&
      existsSync(task.worktreePath) &&
      (await this.isGitRepo(task.worktreePath))
    ) {
      const branchName = task.branchName || (await this.getCurrentBranch(task.worktreePath));
      return { task, worktreePath: task.worktreePath, branchName };
    }

    const baseBranch = await this.resolveBaseBranch(workspace);
    const branchName = task.branchName || `24h/${slugify(task.title)}-${task.id.slice(-6)}`;

    const worktreeRoot = taskWorktreeRoot(workspace);

    // If worktreeRoot is inside repoPath, exclude its relative POSIX path in .git/info/exclude
    const relWorktreeRoot = relative(repoPath, worktreeRoot);
    if (
      relWorktreeRoot !== '' &&
      !relWorktreeRoot.startsWith('..') &&
      !isAbsolute(relWorktreeRoot)
    ) {
      const posixRel = relWorktreeRoot.split(sep).join('/').replace(/^\/+|\/+$/g, '');
      if (posixRel === '.24hours' || posixRel.startsWith('.24hours/')) {
        await this.ensureLocalExclude(repoPath, ['.24hours/']);
      } else if (posixRel) {
        await this.ensureLocalExclude(repoPath, [`${posixRel}/`]);
      }
    }

    mkdirSync(worktreeRoot, { recursive: true });

    const dirName = taskWorktreeDirectoryName(task.id, branchName);
    const worktreePath = join(worktreeRoot, dirName);

    const branchExists = await this.git(repoPath, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${branchName}`,
    ]);

    const addArgs =
      branchExists.exitCode === 0
        ? ['worktree', 'add', worktreePath, branchName]
        : ['worktree', 'add', '-b', branchName, worktreePath, baseBranch];

    const addRes = await this.git(repoPath, addArgs);
    if (addRes.exitCode !== 0) {
      throw new DaemonHttpError(
        409,
        'WORKTREE_CREATE_FAILED',
        `Failed to create worktree at ${worktreePath}: ${addRes.stderr.trim() || addRes.stdout.trim()}`,
      );
    }

    const updated =
      this.store.updateTask(
        workspace.id,
        task.id,
        { branchName, worktreePath },
        'daemon',
      ) ?? task;

    await this.prepareNewWorktree(workspace, updated, worktreePath);

    this.callbacks.onBoardUpdated?.(workspace.id, 'task_updated', updated);
    return { task: updated, worktreePath, branchName };
  }

  private emitWorktreePrepWarning(
    workspaceId: string,
    task: Task,
    title: string,
    message: string,
    payload?: Record<string, unknown>,
  ): void {
    this.store.addTaskEvent({
      taskId: task.id,
      workspaceId,
      type: 'comment',
      actor: 'daemon',
      summary: message,
      ...(payload ? { payload } : {}),
    });
    const alert = this.store.createAlert({
      workspaceId,
      kind: 'human_input_needed',
      severity: 'warning',
      title,
      message,
      taskId: task.id,
    });
    this.callbacks.onAlertCreated?.(workspaceId, alert);
  }

  private async cloneWorktreePathZeroCopy(
    srcPath: string,
    destPath: string,
    wtRoot: string,
  ): Promise<void> {
    await cloneWorktreePathZeroCopy(srcPath, destPath, wtRoot);
  }

  /**
   * Runs strictly on newly created task worktrees:
   * 1. Hard-links / clones validated `workspace.worktreeLinkPaths` from main checkout without dereferencing symlinks.
   * 2. Executes optional `workspace.worktreeSetupCommand` inside `worktreePath` with controlled short TMPDIR and git push guardrails.
   */
  private async prepareNewWorktree(
    workspace: WorkspaceConfig,
    task: Task,
    worktreePath: string,
  ): Promise<void> {
    const rawLinkPaths = workspace.worktreeLinkPaths ?? [];
    if (rawLinkPaths.length > 0) {
      const startedMs = Date.now();
      const repoRoot = realpathSync.native(resolve(workspace.repoPath));
      const wtRoot = realpathSync.native(resolve(worktreePath));
      const linkedPaths: string[] = [];
      const skippedPaths: string[] = [];
      const failedPaths: Array<{ path: string; reason: string }> = [];

      for (const rawRel of rawLinkPaths) {
        const validated = validateWorktreeLinkPath(rawRel);
        if (!validated.ok) {
          const reason = validated.errors.join('; ');
          failedPaths.push({ path: String(rawRel), reason });
          this.emitWorktreePrepWarning(
            workspace.id,
            task,
            `Worktree link path rejected: ${task.title}`,
            `Rejected unsafe worktree link path "${String(rawRel)}": ${reason}`,
            { kind: 'worktree_link_rejected', path: String(rawRel), reason },
          );
          continue;
        }

        const relPath = validated.data;
        const segments = relPath.split('/');
        let srcStatus: 'ok' | 'missing' | 'escape' = 'ok';
        let escapeReason = '';

        for (let i = 0; i < segments.length; i += 1) {
          const cur = join(repoRoot, ...segments.slice(0, i + 1));
          let st;
          try {
            st = lstatSync(cur);
          } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
              srcStatus = 'missing';
              break;
            }
            srcStatus = 'escape';
            escapeReason = err instanceof Error ? err.message : String(err);
            break;
          }

          if (st.isSymbolicLink()) {
            try {
              const realCur = realpathSync.native(cur);
              if (!isCanonicalPathStrictlyInside(realCur, repoRoot)) {
                srcStatus = 'escape';
                escapeReason = `Symlink "${relPath}" escapes repository root.`;
                break;
              }
            } catch {
              srcStatus = 'escape';
              escapeReason = `Symlink "${relPath}" has an unresolvable or escaping target.`;
              break;
            }
          }
        }

        if (srcStatus === 'missing') {
          skippedPaths.push(relPath);
          continue;
        }
        if (srcStatus === 'escape') {
          failedPaths.push({ path: relPath, reason: escapeReason });
          this.emitWorktreePrepWarning(
            workspace.id,
            task,
            `Worktree link path rejected: ${task.title}`,
            `Rejected worktree link path "${relPath}": ${escapeReason}`,
            { kind: 'worktree_link_rejected', path: relPath, reason: escapeReason },
          );
          continue;
        }

        const srcPath = join(repoRoot, ...segments);
        try {
          const realSrc = realpathSync.native(srcPath);
          if (!isCanonicalPathStrictlyInside(realSrc, repoRoot)) {
            const reason = `Resolved source path for "${relPath}" escapes repository root.`;
            failedPaths.push({ path: relPath, reason });
            this.emitWorktreePrepWarning(
              workspace.id,
              task,
              `Worktree link path rejected: ${task.title}`,
              `Rejected worktree link path "${relPath}": ${reason}`,
              { kind: 'worktree_link_rejected', path: relPath, reason },
            );
            continue;
          }
          if (
            isCanonicalPathEqualOrInside(wtRoot, realSrc) ||
            isCanonicalPathEqualOrInside(realSrc, wtRoot)
          ) {
            const reason = `Source path "${relPath}" equals or contains the target worktree directory and cannot be linked into itself.`;
            failedPaths.push({ path: relPath, reason });
            this.emitWorktreePrepWarning(
              workspace.id,
              task,
              `Worktree link path rejected: ${task.title}`,
              `Rejected worktree link path "${relPath}": ${reason}`,
              { kind: 'worktree_link_rejected', path: relPath, reason },
            );
            continue;
          }
        } catch (err: unknown) {
          const reason = err instanceof Error ? err.message : String(err);
          failedPaths.push({ path: relPath, reason });
          this.emitWorktreePrepWarning(
            workspace.id,
            task,
            `Worktree link path rejected: ${task.title}`,
            `Rejected worktree link path "${relPath}": ${reason}`,
            { kind: 'worktree_link_rejected', path: relPath, reason },
          );
          continue;
        }

        let destParentUnsafe: string | null = null;
        for (let i = 0; i < segments.length - 1; i += 1) {
          const curDestParent = join(wtRoot, ...segments.slice(0, i + 1));
          try {
            const st = lstatSync(curDestParent);
            if (st.isSymbolicLink()) {
              try {
                const realDestParent = realpathSync.native(curDestParent);
                if (!isCanonicalPathStrictlyInside(realDestParent, wtRoot)) {
                  destParentUnsafe = `Destination parent for "${relPath}" escapes worktree root via symlink.`;
                  break;
                }
              } catch {
                destParentUnsafe = `Destination parent symlink for "${relPath}" is unresolvable.`;
                break;
              }
            } else if (!st.isDirectory()) {
              destParentUnsafe = `Destination parent for "${relPath}" is not a directory.`;
              break;
            }
          } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
              break;
            }
            destParentUnsafe = err instanceof Error ? err.message : String(err);
            break;
          }
        }

        if (destParentUnsafe) {
          failedPaths.push({ path: relPath, reason: destParentUnsafe });
          this.emitWorktreePrepWarning(
            workspace.id,
            task,
            `Worktree link path rejected: ${task.title}`,
            `Rejected worktree link path "${relPath}": ${destParentUnsafe}`,
            { kind: 'worktree_link_rejected', path: relPath, reason: destParentUnsafe },
          );
          continue;
        }

        const destPath = join(wtRoot, ...segments);
        let destExists = false;
        try {
          lstatSync(destPath);
          destExists = true;
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            destExists = true;
          }
        }

        if (destExists) {
          skippedPaths.push(relPath);
          continue;
        }

        try {
          mkdirSync(dirname(destPath), { recursive: true });
          await this.cloneWorktreePathZeroCopy(srcPath, destPath, wtRoot);
          linkedPaths.push(relPath);
        } catch (err: unknown) {
          // Safely remove any half-written artifact strictly inside wtRoot (never touch repoRoot)
          if (isCanonicalPathStrictlyInside(resolve(destPath), wtRoot)) {
            try {
              lstatSync(destPath);
              rmSync(destPath, { recursive: true, force: true });
            } catch {
              // ignore cleanup errors
            }
          }
          const reason = err instanceof Error ? err.message : String(err);
          failedPaths.push({ path: relPath, reason });
          this.emitWorktreePrepWarning(
            workspace.id,
            task,
            `Worktree link pre-warm failed: ${task.title}`,
            `Failed to pre-warm worktree path "${relPath}": ${reason}`,
            { kind: 'worktree_link_failed', path: relPath, reason },
          );
        }
      }

      if (linkedPaths.length > 0) {
        const durationMs = Date.now() - startedMs;
        this.store.addTaskEvent({
          taskId: task.id,
          workspaceId: workspace.id,
          type: 'comment',
          actor: 'daemon',
          summary: `Pre-warmed worktree paths (${linkedPaths.join(', ')}) in ${durationMs}ms`,
          payload: {
            kind: 'worktree_link_paths',
            linkedPaths,
            skippedPaths,
            failedPaths,
            durationMs,
          },
        });
      }
    }

    const setupCommand = workspace.worktreeSetupCommand?.trim();
    if (
      setupCommand &&
      setupCommand.length <= MAX_WORKTREE_SETUP_COMMAND_LENGTH &&
      !setupCommand.includes('\0')
    ) {
      let setupEnv: NodeJS.ProcessEnv;
      if (this.callbacks.buildWorktreeSetupEnv) {
        try {
          setupEnv = this.callbacks.buildWorktreeSetupEnv(workspace, task, worktreePath);
        } catch (err: unknown) {
          const reason = err instanceof Error ? err.message : String(err);
          const code = err instanceof DaemonHttpError ? err.code : undefined;
          this.emitWorktreePrepWarning(
            workspace.id,
            task,
            `Worktree setup skipped: ${task.title}`,
            `Skipped worktree setup command "${setupCommand.slice(0, 120)}": ${reason}`,
            {
              kind: 'worktree_setup_skipped',
              command: setupCommand,
              ...(code ? { code } : {}),
              reason,
            },
          );
          return;
        }
      } else {
        setupEnv = { ...process.env };
        if (workspace.shortTmpDirEnabled !== false && this.callbacks.shortTmpDirManager) {
          const taskTmpDir = this.callbacks.shortTmpDirManager.ensureTaskTmpDir(
            workspace.id,
            task.id,
          );
          setupEnv.TMPDIR = taskTmpDir;
          if (process.platform === 'win32') {
            setupEnv.TEMP = taskTmpDir;
            setupEnv.TMP = taskTmpDir;
          }
        }
      }

      const timeoutMs =
        this.callbacks.worktreeSetupTimeoutMs ?? DEFAULT_WORKTREE_SETUP_TIMEOUT_MS;
      const run = await runShellCommand(setupCommand, {
        cwd: worktreePath,
        timeoutMs,
        env: setupEnv,
      });

      if (!run.timedOut && run.exitCode === 0) {
        this.store.addTaskEvent({
          taskId: task.id,
          workspaceId: workspace.id,
          type: 'comment',
          actor: 'daemon',
          summary: `Worktree setup command succeeded (${run.durationMs}ms): ${setupCommand.slice(0, 120)}`,
          payload: {
            kind: 'worktree_setup_succeeded',
            command: setupCommand,
            durationMs: run.durationMs,
            outputTail: run.combinedTail,
          },
        });
      } else {
        const reason = run.timedOut
          ? `timed out after ${run.durationMs}ms`
          : `exited with code ${run.exitCode ?? 'unknown'}`;
        const tail = run.combinedTail.trim().slice(-500);
        const detail = tail ? `\n${tail}` : '';
        this.emitWorktreePrepWarning(
          workspace.id,
          task,
          `Worktree setup failed: ${task.title}`,
          `Worktree setup command "${setupCommand.slice(0, 120)}" ${reason}.${detail}`,
          {
            kind: 'worktree_setup_failed',
            command: setupCommand,
            exitCode: run.exitCode,
            timedOut: run.timedOut,
            durationMs: run.durationMs,
            outputTail: run.combinedTail,
          },
        );
      }
    }
  }

  private async listRegisteredWorktrees(repoPath: string): Promise<RegisteredWorktree[]> {
    const list = await this.git(repoPath, ['worktree', 'list', '--porcelain', '-z']);
    if (list.exitCode !== 0 || !list.stdout.endsWith('\0\0')) {
      throw new Error('Git could not list the repository worktrees.');
    }
    return list.stdout.slice(0, -2).split('\0\0').map((record) => {
      const [pathField, ...fields] = record.split('\0');
      const path = pathField.slice('worktree '.length);
      if (!pathField.startsWith('worktree ') || !isAbsolute(path)) {
        throw new Error('Git reported an invalid worktree path.');
      }
      return {
        path: realpathOrResolve(path),
        branchRef: fields.find((field) => field.startsWith('branch '))?.slice('branch '.length),
        headSha: fields.find((field) => field.startsWith('HEAD '))?.slice('HEAD '.length),
      };
    });
  }

  private async absoluteGitPath(
    cwd: string,
    option: '--show-toplevel' | '--git-common-dir' | '--git-dir',
  ): Promise<string> {
    const result = await this.git(cwd, ['rev-parse', '--path-format=absolute', option]);
    const lineEndingLength = sep === '\\' && result.stdout.endsWith('\r\n') ? 2 : 1;
    const path = result.stdout.slice(0, -lineEndingLength);
    if (result.exitCode !== 0 || !result.stdout.endsWith('\n') || !isAbsolute(path)) {
      throw new Error(`Git could not verify the checkout at ${cwd}.`);
    }
    return realpathSync.native(path);
  }

  private async resolveLocalBranchSha(repoPath: string, branchRef: string): Promise<string> {
    const result = await this.git(repoPath, ['show-ref', '--verify', '--hash', branchRef]);
    const sha = result.stdout.trim();
    if (result.exitCode !== 0 || !FULL_GIT_OID.test(sha)) {
      throw new Error(`Git could not resolve local branch ${branchRef.slice('refs/heads/'.length)}.`);
    }
    return sha;
  }

  private async inspectTaskTransferIndex(path: string): Promise<string[]> {
    const index = await this.git(path, ['ls-files', '-v', '--stage', '-z']);
    const gitlinkPaths: string[] = [];
    if (index.exitCode !== 0 || (index.stdout.length > 0 && !index.stdout.endsWith('\0'))) {
      throw new Error(`Git could not inspect index entries at ${path}.`);
    }
    if (index.stdout.length === 0) return gitlinkPaths;

    for (const record of index.stdout.slice(0, -1).split('\0')) {
      const entry = /^([A-Za-z]) ([0-7]{6}) [a-f0-9]+ [0-3]\t/.exec(record);
      if (!entry || entry[0].length === record.length) {
        throw new Error(`Git reported an invalid index entry at ${path}.`);
      }
      if (/[a-zS]/.test(entry[1])) {
        throw new Error(`The task worktree at ${path} has assume-unchanged or skip-worktree index entries.`);
      }
      if (entry[2] === '160000') gitlinkPaths.push(record.slice(entry[0].length));
    }
    return gitlinkPaths;
  }

  async checkTaskTransfer(workspace: WorkspaceConfig, task: Task): Promise<TaskTransferGitCheck> {
    if (!task.branchName && !task.worktreePath) return { worktreePaths: [] };

    try {
      const repoPath = realpathSync.native(workspace.repoPath);
      const defaultRef = `refs/heads/${workspace.defaultBranch}`;
      const [worktrees, repoRoot, commonDir, defaultSha] = await Promise.all([
        this.listRegisteredWorktrees(repoPath),
        this.absoluteGitPath(repoPath, '--show-toplevel'),
        this.absoluteGitPath(repoPath, '--git-common-dir'),
        this.resolveLocalBranchSha(repoPath, defaultRef),
      ]);
      if (!isInsideDirectory(repoPath, repoRoot)) {
        throw new Error(`The workspace path at ${repoPath} is outside its Git checkout.`);
      }

      const taskBranchRef = task.branchName ? `refs/heads/${task.branchName}` : undefined;
      if (task.worktreePath && !isAbsolute(task.worktreePath)) {
        throw new Error('The task worktree path must be absolute.');
      }
      const explicitPath = task.worktreePath ? realpathSync.native(task.worktreePath) : undefined;
      const explicitWorktree = worktrees.find((worktree) => worktree.path === explicitPath);
      if (explicitPath && (
        !explicitWorktree || (taskBranchRef && taskBranchRef !== explicitWorktree.branchRef)
      )) {
        throw new Error('The task worktree does not match a registered checkout of its branch.');
      }

      const branchRef = taskBranchRef ?? explicitWorktree?.branchRef;
      const checkouts = branchRef
        ? worktrees.filter((worktree) => worktree.branchRef === branchRef)
        : explicitWorktree ? [explicitWorktree] : [];
      const checkedHeadSha = branchRef
        ? await this.resolveLocalBranchSha(repoPath, branchRef)
        : explicitWorktree?.headSha;
      if (!checkedHeadSha || !FULL_GIT_OID.test(checkedHeadSha)) {
        throw new Error('Git could not resolve the task checkout HEAD.');
      }

      const unmerged = await this.git(repoPath, ['rev-list', '--max-count=1', `${defaultSha}..${checkedHeadSha}`]);
      if (unmerged.exitCode !== 0) {
        throw new Error(`Git could not compare the task to the default branch ${workspace.defaultBranch}.`);
      }

      // Only delete a linked checkout with the daemon's task-specific path and matching branch.
      const cleanupPath = explicitPath && explicitWorktree && explicitWorktree !== worktrees[0] &&
        explicitPath !== repoRoot && task.branchName && explicitPath === join(
          realpathOrResolve(taskWorktreeRoot(workspace)),
          taskWorktreeDirectoryName(task.id, task.branchName),
        ) ? explicitPath : undefined;
      let cleanupGitDir: string | undefined;
      let cleanupGitlinkPaths: string[] | undefined;
      let cleanupIdentity: string | undefined;
      if (cleanupPath) {
        cleanupGitDir = await this.absoluteGitPath(cleanupPath, '--git-dir');
        if (cleanupGitDir === commonDir) throw new Error(`The checkout at ${cleanupPath} is not a linked worktree.`);
        const { dev, ino } = statSync(cleanupGitDir, { bigint: true });
        cleanupIdentity = `${dev}:${ino}`;
      }

      const worktreePaths = checkouts.map((worktree) => worktree.path);
      for (const { path, headSha, branchRef: checkoutBranch } of checkouts) {
        const [root, checkoutCommonDir, head, branch] = await Promise.all([
          this.absoluteGitPath(path, '--show-toplevel'),
          this.absoluteGitPath(path, '--git-common-dir'),
          this.git(path, ['rev-parse', '--verify', 'HEAD']),
          this.git(path, ['symbolic-ref', '--quiet', 'HEAD']),
        ]);
        if (root !== path || checkoutCommonDir !== commonDir) {
          throw new Error(`The task checkout at ${path} does not match its registered root and repository.`);
        }
        if (
          headSha !== checkedHeadSha || head.exitCode !== 0 || head.stdout.trim() !== checkedHeadSha ||
          branch.stdout.trim() !== (checkoutBranch ?? '') || branch.exitCode !== (checkoutBranch ? 0 : 1)
        ) {
          throw new Error(`The task checkout HEAD at ${path} does not match its registered Git state.`);
        }

        const gitlinkPaths = await this.inspectTaskTransferIndex(path);
        assertEmptyGitlinks(path, gitlinkPaths);
        if (path === cleanupPath) cleanupGitlinkPaths = gitlinkPaths;
        const status = await this.git(path, [
          'status',
          '--porcelain=v1',
          '-z',
          '--untracked-files=normal',
          '--ignore-submodules=none',
        ]);
        if (status.exitCode !== 0) throw new Error(`Git could not inspect changes at ${path}.`);
        if (status.stdout.length > 0) {
          throw taskTransferConflict('dirty', `The task worktree at ${path} has uncommitted or untracked changes.`);
        }
      }

      if (unmerged.stdout.length > 0) {
        throw taskTransferConflict('ahead', `The task has commits outside the default branch ${workspace.defaultBranch}.`);
      }

      const [latestHead, latestDefault] = await Promise.all([
        branchRef ? this.resolveLocalBranchSha(repoPath, branchRef) : this.getHeadSha(explicitPath!),
        this.resolveLocalBranchSha(repoPath, defaultRef),
      ]);
      if (latestHead !== checkedHeadSha || latestDefault !== defaultSha) {
        throw new Error('The task branch or default branch changed during Git inspection.');
      }

      return { worktreePaths, checkedHeadSha, defaultSha, cleanupPath, cleanupGitDir, cleanupGitlinkPaths, cleanupIdentity };
    } catch (err) {
      if (err instanceof DaemonHttpError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw taskTransferConflict('unverifiable', `Could not verify the task's Git state. ${message}`);
    }
  }

  async removeTransferredWorktree(
    workspace: WorkspaceConfig,
    source: Task,
    check: TaskTransferGitCheck,
    ptyManager: Pick<PtyManager, 'withWorktreeRemovalLock'>,
  ): Promise<void> {
    const { cleanupPath: path, cleanupGitDir: gitDir } = check;
    if (!path || !gitDir) return;

    const recheck = async (): Promise<string[] | undefined> => {
      const current = await this.checkTaskTransfer(workspace, source);
      if (
        current.cleanupPath !== path || current.cleanupGitDir !== gitDir ||
        current.checkedHeadSha !== check.checkedHeadSha || current.defaultSha !== check.defaultSha ||
        current.cleanupIdentity !== check.cleanupIdentity || !current.cleanupGitlinkPaths
      ) {
        throw new Error(`The registered worktree at ${path} changed before cleanup.`);
      }

      // Git's non-force removal can still delete ignored files such as local notes and configuration.
      const ignored = await this.git(path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
      if (ignored.exitCode !== 0 || ignored.stdout.length > 0) return;
      return current.cleanupGitlinkPaths;
    };

    const verify = async () => (await recheck()) !== undefined;
    await ptyManager.withWorktreeRemovalLock([path, gitDir], verify, async (beginRemoval) => {
      // The final process scan can yield to changes in the checkout.
      const gitlinkPaths = await recheck();
      if (!gitlinkPaths) return;

      const protectedDirs = [path, gitDir, resolve(source.worktreePath ?? path)];
      const dependsOnWorktree = (candidate: string) => pathDependsOnDirectory(candidate, protectedDirs);
      if (source.attachments?.some(({ path }) => dependsOnWorktree(path)) ||
        this.store.listWorkspaces().some((other) => dependsOnWorktree(other.repoPath))) {
        return;
      }
      for (const attachmentPath of this.store.attachmentPaths()) {
        if (dependsOnWorktree(attachmentPath)) return;
      }

      const repoPath = realpathSync.native(workspace.repoPath);
      assertEmptyGitlinks(path, gitlinkPaths);
      if (!beginRemoval()) return;
      const result = await this.git(repoPath, ['worktree', 'remove', '--', path]);
      if (result.exitCode !== 0) {
        throw new Error(`Git could not remove the worktree at ${path}. ${result.stderr.trim()}`);
      }
      this.callbacks.shortTmpDirManager?.cleanupTaskTmpDir(workspace.id, source.id);
    });
  }

  private async resolveVerifyWorkingDirectory(
    workspace: WorkspaceConfig,
    task: Task,
  ): Promise<{ ok: true; cwd: string } | { ok: false; error: string }> {
    const workspaceDir = resolve(workspace.repoPath);
    if (!task.worktreePath || !existsSync(task.worktreePath)) {
      if (!existsSync(workspaceDir)) {
        return { ok: false, error: `Scoped verification directory is unavailable: ${workspaceDir}` };
      }
      return { ok: true, cwd: workspaceDir };
    }

    const worktreeDir = resolve(task.worktreePath);
    const realWorktreeRoot = realpathOrResolve(worktreeDir);
    const realWorkspaceDir = realpathOrResolve(workspaceDir);

    if (!existsSync(realWorkspaceDir)) {
      return { ok: false, error: `Scoped verification directory is unavailable: ${workspaceDir}` };
    }

    const topRes = await this.git(realWorkspaceDir, ['rev-parse', '--show-toplevel']);
    if (topRes.exitCode !== 0 || !topRes.stdout.trim()) {
      return {
        ok: false,
        error: `Unable to resolve repository root for scoped verification directory: ${workspaceDir}`,
      };
    }

    const realRepoRoot = realpathOrResolve(topRes.stdout.trim());
    if (realWorkspaceDir === realRepoRoot) {
      return { ok: true, cwd: worktreeDir };
    }

    if (!isInsideDirectory(realWorkspaceDir, realRepoRoot)) {
      return {
        ok: false,
        error: `Scoped verification directory is outside repository root: ${workspaceDir}`,
      };
    }

    const rel = relative(realRepoRoot, realWorkspaceDir);
    const candidate = resolve(worktreeDir, rel);
    if (existsSync(candidate)) {
      try {
        const realCandidate = realpathSync.native(candidate);
        if (
          realCandidate !== realWorktreeRoot &&
          isInsideDirectory(realCandidate, realWorktreeRoot) &&
          statSync(realCandidate).isDirectory()
        ) {
          return { ok: true, cwd: realCandidate };
        }
      } catch {
        // Fail closed below rather than falling back to worktree root.
      }
    }

    return {
      ok: false,
      error: `Scoped verification directory "${rel}" is unavailable in task worktree: ${candidate}`,
    };
  }

  private async resolveRepoRootWorkingDirectory(fallbackDir: string): Promise<string> {
    const realFallback = realpathOrResolve(fallbackDir);
    if (existsSync(realFallback)) {
      const topRes = await this.git(realFallback, ['rev-parse', '--show-toplevel']);
      if (topRes.exitCode === 0 && topRes.stdout.trim()) {
        const candidate = realpathOrResolve(topRes.stdout.trim());
        try {
          if (existsSync(candidate) && statSync(candidate).isDirectory()) {
            return candidate;
          }
        } catch {
          // Fall back cleanly if top-level stat fails.
        }
      }
    }
    return fallbackDir;
  }

  /**
   * Executes optional workspace `verifyCommands` inside the task's checkout (or matching
   * monorepo subdirectory when `cmd.cwdScope === 'workspace'`) with
   * cross-platform process-tree timeout termination and binds the result to `headSha`.
   */
  async verifyTask(
    workspace: WorkspaceConfig,
    task: Task,
  ): Promise<{ result: VerifyRunResult; task: Task }> {
    const defaultCwd =
      task.worktreePath && existsSync(task.worktreePath)
        ? task.worktreePath
        : resolve(workspace.repoPath);

    if (!(await this.isGitRepo(defaultCwd))) {
      throw new DaemonHttpError(
        400,
        'NOT_A_GIT_REPO',
        `Directory is not a Git repository: ${defaultCwd}`,
      );
    }

    const headSha = await this.getHeadSha(defaultCwd);
    const startedAt = new Date().toISOString();
    const steps: VerifyStepResult[] = [];
    let workspaceCwdResult: { ok: true; cwd: string } | { ok: false; error: string } | undefined;
    let repoRootCwd: string | undefined;

    for (const cmd of workspace.verifyCommands) {
      let stepCwd = defaultCwd;
      if (cmd.cwdScope === 'workspace') {
        workspaceCwdResult ??= await this.resolveVerifyWorkingDirectory(workspace, task);
        if (!workspaceCwdResult.ok) {
          steps.push({
            commandId: cmd.id,
            name: cmd.name,
            command: cmd.command,
            exitCode: null,
            passed: false,
            durationMs: 0,
            outputTail: workspaceCwdResult.error,
          });
          continue;
        }
        stepCwd = workspaceCwdResult.cwd;
      } else if (cmd.cwdScope === 'repoRoot') {
        if (task.worktreePath && existsSync(task.worktreePath)) {
          stepCwd = defaultCwd;
        } else {
          repoRootCwd ??= await this.resolveRepoRootWorkingDirectory(defaultCwd);
          stepCwd = repoRootCwd;
        }
      }

      const timeoutMs = cmd.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
      const run = await runShellCommand(cmd.command, { cwd: stepCwd, timeoutMs });
      const passed = !run.timedOut && run.exitCode === 0;
      steps.push({
        commandId: cmd.id,
        name: cmd.name,
        command: cmd.command,
        exitCode: run.exitCode,
        passed,
        durationMs: run.durationMs,
        outputTail: run.combinedTail,
        timedOut: run.timedOut || undefined,
      });
    }

    const finishedAt = new Date().toISOString();
    const overallPassed = steps.every(
      (step, index) => step.passed || workspace.verifyCommands[index]?.optional === true,
    );

    const result: VerifyRunResult = {
      id: newId('ver'),
      taskId: task.id,
      headSha,
      passed: overallPassed,
      steps,
      startedAt,
      finishedAt,
    };

    const updatedTask =
      this.store.updateTask(
        workspace.id,
        task.id,
        {
          verifiedSha: overallPassed ? headSha : null,
          lastVerifyResult: result,
        },
        'daemon',
      ) ?? task;

    this.store.addTaskEvent({
      taskId: task.id,
      workspaceId: workspace.id,
      type: overallPassed ? 'verify_passed' : 'verify_failed',
      actor: 'daemon',
      summary: overallPassed
        ? steps.length === 0
          ? `Verification passed (no verify commands configured) at ${headSha.slice(0, 8)}`
          : `Verification passed (${steps.length}/${steps.length} checks) at ${headSha.slice(0, 8)}`
        : `Verification failed at ${headSha.slice(0, 8)}`,
      payload: { headSha, passed: overallPassed, stepCount: steps.length },
    });

    if (!overallPassed) {
      const failedNames = steps
        .filter((s, i) => !s.passed && !workspace.verifyCommands[i]?.optional)
        .map((s) => s.name)
        .join(', ');
      const alert = this.store.createAlert({
        workspaceId: workspace.id,
        kind: 'verify_failed',
        severity: 'warning',
        title: `Verification failed: ${task.title}`,
        message: `Failed steps (${failedNames || 'unknown'}) at SHA ${headSha.slice(0, 8)}.`,
        taskId: task.id,
      });
      this.callbacks.onAlertCreated?.(workspace.id, alert);
    }

    this.callbacks.onBoardUpdated?.(workspace.id, 'task_updated', updatedTask);
    return { result, task: updatedTask };
  }

  private async resolveMergeBranches(
    workspace: WorkspaceConfig,
    task: Task,
  ): Promise<MergeBranches> {
    const repoPath = resolve(workspace.repoPath);
    if (!(await this.isGitRepo(repoPath))) {
      throw new DaemonHttpError(400, 'NOT_A_GIT_REPO', `Not a Git repository: ${repoPath}`);
    }

    const worktreePath =
      task.worktreePath && existsSync(task.worktreePath) ? resolve(task.worktreePath) : repoPath;
    const targetBranch = await this.resolveBaseBranch(workspace);
    const sourceBranch = task.branchName || (await this.getCurrentBranch(worktreePath));

    return { repoPath, worktreePath, sourceBranch, targetBranch };
  }

  private readMergeHeads(
    { repoPath, worktreePath, sourceBranch, targetBranch }: MergeBranches,
  ): Promise<[headSha: string, targetSha: string]> {
    const sourceHead = this.getHeadSha(worktreePath, sourceBranch);
    const targetHead = sourceBranch === targetBranch ? sourceHead : this.getHeadSha(repoPath, targetBranch);
    return Promise.all([sourceHead, targetHead]);
  }

  private async detectConflicts(
    repoPath: string,
    targetSha: string,
    headSha: string,
  ): Promise<ConflictCheckResult> {
    // Git >= 2.38 supports `merge-tree --write-tree` without touching the working tree
    const res = await this.git(repoPath, ['merge-tree', '--write-tree', targetSha, headSha]);
    if (res.exitCode === 0) {
      return { conflicts: [], indeterminate: false, error: null };
    }

    const conflicts = new Set<string>();
    let hasConflictMarker = false;
    const combined = `${res.stdout}\n${res.stderr}`;
    for (const line of combined.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^CONFLICT \([^)]+\):/.test(trimmed)) {
        hasConflictMarker = true;
        const inMatch = trimmed.match(/^CONFLICT \([^)]+\): .* in (.+)$/);
        if (inMatch && inMatch[1]) {
          conflicts.add(inMatch[1].trim());
        } else {
          const modDelMatch = trimmed.match(
            /^CONFLICT \([^)]+\):\s+(.+?)\s+(?:deleted|modified|renamed|added)\s+in\b/,
          );
          if (modDelMatch && modDelMatch[1]) {
            conflicts.add(modDelMatch[1].trim());
          }
        }
      }
    }

    if (conflicts.size > 0) {
      return { conflicts: [...conflicts], indeterminate: false, error: null };
    }
    if (hasConflictMarker) {
      return {
        conflicts: ['(merge conflict detected)'],
        indeterminate: false,
        error: null,
      };
    }

    // Non-zero exit with zero CONFLICT (...) markers (e.g. Git <2.38 `unknown option 'write-tree'`
    // or unexpected git error): NEVER silently report zero conflicts!
    const detail =
      res.stderr.trim() ||
      res.stdout.trim() ||
      `git merge-tree --write-tree exited with code ${res.exitCode}`;
    return {
      conflicts: [],
      indeterminate: true,
      error: detail,
    };
  }

  private execGitDiffBounded(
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
      const child = spawn(this.gitExecutable, args, {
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
        finish(code ?? 0);
      });
    });
  }

  /**
   * Computes a bounded, structured unified diff (`baseBranch...sourceBranch`) for a task without OOM.
   * Supports optional single-file filtering (`opts.file`) and byte/line caps.
   */
  async getTaskDiff(
    workspace: WorkspaceConfig,
    task: Task,
    opts: TaskDiffOptions = {},
  ): Promise<TaskDiffResponse> {
    const branches = await this.resolveMergeBranches(workspace, task);
    const { repoPath, worktreePath, sourceBranch, targetBranch } = branches;

    const validatedFile =
      opts.file !== undefined && opts.file.trim().length > 0
        ? validateDiffFilePath(opts.file)
        : undefined;
    const maxBytes = Math.max(1, Math.floor(opts.maxBytes ?? DEFAULT_DIFF_MAX_BYTES));
    const maxLines = Math.max(1, Math.floor(opts.maxLines ?? DEFAULT_DIFF_MAX_LINES));

    const [[headSha, targetSha], hasUncommittedChanges] = await Promise.all([
      this.readMergeHeads(branches),
      this.hasWorkingTreeChanges(worktreePath),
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

    const mergeBase = await this.git(repoPath, ['merge-base', targetSha, headSha]);
    const baseSha = mergeBase.stdout.trim();
    if (mergeBase.exitCode !== 0 || !baseSha) {
      throw new DaemonHttpError(
        409,
        'GIT_DIFF_FAILED',
        `Cannot find a merge base for ${targetBranch} and ${headSha}: ${mergeBase.stderr.trim() || 'no common ancestor'}`,
      );
    }

    const diffArgs = [
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--unified=3',
      baseSha,
      headSha,
      '--',
      ...(validatedFile ? [validatedFile] : []),
    ];

    const captured = await this.execGitDiffBounded(repoPath, diffArgs, {
      maxBytes,
      maxLines,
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

  /**
   * Computes live uncommitted working-tree changes (`git status --porcelain=v1 -z` +
   * bounded `git diff HEAD`) for a workspace repo or a specific pane worktree.
   */
  async getWorkingTreeChanges(
    workspace: WorkspaceConfig,
    opts: WorkingTreeChangesOptions = {},
  ): Promise<WorkspaceGitChangesResponse> {
    const targetDir =
      opts.cwd && existsSync(opts.cwd) ? resolve(opts.cwd) : resolve(workspace.repoPath);

    if (!(await this.isGitRepo(targetDir))) {
      throw new DaemonHttpError(
        400,
        'NOT_A_GIT_REPO',
        `Directory is not a Git repository: ${targetDir}`,
      );
    }

    const validatedFile =
      opts.file !== undefined && opts.file.trim().length > 0
        ? validateDiffFilePath(opts.file)
        : undefined;
    const maxBytes = Math.max(1, Math.floor(opts.maxBytes ?? DEFAULT_DIFF_MAX_BYTES));
    const maxLines = Math.max(1, Math.floor(opts.maxLines ?? DEFAULT_DIFF_MAX_LINES));

    const [statusRes, branch, headSha] = await Promise.all([
      this.git(targetDir, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall']),
      this.getCurrentBranch(targetDir),
      this.getHeadSha(targetDir).catch(() => ''),
    ]);

    if (statusRes.exitCode !== 0) {
      throw new DaemonHttpError(
        409,
        'GIT_STATUS_FAILED',
        `Failed to inspect Git status for ${targetDir}: ${statusRes.stderr.trim() || `exit code ${statusRes.exitCode}`}`,
      );
    }

    const generatedAt = new Date().toISOString();
    const allEntries = parseGitPorcelainZ(statusRes.stdout);
    const filteredEntries = validatedFile
      ? allEntries.filter(
          (entry) => entry.path === validatedFile || entry.oldPath === validatedFile,
        )
      : allEntries;

    if (allEntries.length === 0) {
      return {
        workspaceId: workspace.id,
        ...(opts.paneId ? { paneId: opts.paneId } : {}),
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

    const diffArgs = [
      '--no-optional-locks',
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--unified=3',
      ...(headSha ? ['HEAD'] : []),
      ...(validatedFile ? ['--', validatedFile] : []),
    ];

    const captured = await this.execGitDiffBounded(targetDir, diffArgs, {
      maxBytes,
      maxLines,
    });

    const parsedDiffFiles =
      captured.exitCode === 0 || captured.truncated
        ? parseUnifiedDiff(captured.diffText)
        : [];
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
      if (entry.status === 'untracked' && (validatedFile || filteredEntries.length <= 12)) {
        const UNTRACKED_PREVIEW_MAX_BYTES = 64 * 1024;
        const UNTRACKED_PREVIEW_MAX_LINES = 400;
        const BINARY_SNIFF_BYTES = 8 * 1024;
        const absFile = resolve(targetDir, entry.path);
        const relCheck = relative(targetDir, absFile);
        const realTargetDir = realpathOrResolve(targetDir);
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

    const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
    const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);

    return {
      workspaceId: workspace.id,
      ...(opts.paneId ? { paneId: opts.paneId } : {}),
      cwd: targetDir,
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
  async getWorkspaceCommits(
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

    const targetDir = await this.resolveGitTargetDir(workspace, opts.cwd);
    const generatedAt = new Date().toISOString();

    let branch = '';
    let headSha = '';

    if (scope === 'default') {
      const defaultBranch = workspace.defaultBranch.trim();
      if (defaultBranch) {
        const defaultRes = await this.gitRead(targetDir, [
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
          this.gitRead(targetDir, [
            'rev-parse',
            '--verify',
            '--quiet',
            '--end-of-options',
            'HEAD^{commit}',
          ]),
          this.getSymbolicBranchReadOnly(targetDir),
        ]);
        const fallbackSha = headRes.stdout.trim().toLowerCase();
        if (headRes.exitCode === 0 && FULL_GIT_OID.test(fallbackSha)) {
          headSha = fallbackSha;
          branch = symBranch || 'HEAD';
        } else {
          return {
            workspaceId: workspace.id,
            ...(opts.paneId ? { paneId: opts.paneId } : {}),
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
        this.gitRead(targetDir, [
          'rev-parse',
          '--verify',
          '--quiet',
          '--end-of-options',
          'HEAD^{commit}',
        ]),
        this.getSymbolicBranchReadOnly(targetDir),
      ]);
      const resolvedSha = headRes.stdout.trim().toLowerCase();
      if (headRes.exitCode !== 0 || !FULL_GIT_OID.test(resolvedSha)) {
        return {
          workspaceId: workspace.id,
          ...(opts.paneId ? { paneId: opts.paneId } : {}),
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

    const gitRoot = await this.resolveGitWorktreeRoot(targetDir);
    const logFormat = '--format=%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s%x1f%b%x1f';

    let statsUnavailable = false;
    let logRes = await this.gitRead(gitRoot, [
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
      logRes = await this.gitRead(gitRoot, [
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
    const realParentsMap = await this.readRealCommitParentsBatch(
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
    const existingFirstParents = await this.findLocalCommits(gitRoot, firstParentsToCheck);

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
          const recomputeRes = await this.gitRead(gitRoot, [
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
      ...(opts.paneId ? { paneId: opts.paneId } : {}),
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
  async getWorkspaceCommitDetail(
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

    const targetDir = await this.resolveGitTargetDir(workspace, opts.cwd);
    const gitRoot = await this.resolveGitWorktreeRoot(targetDir);

    const revRes = await this.gitRead(gitRoot, [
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
        const probeRes = await this.gitRead(gitRoot, [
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
      this.gitRead(gitRoot, [
        'log',
        '-1',
        '--no-patch',
        '--no-color',
        '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s%x1f%b',
        '--end-of-options',
        resolvedSha,
      ]),
      this.gitRead(gitRoot, ['cat-file', 'commit', '--end-of-options', resolvedSha]),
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
      const parentCheck = await this.gitRead(gitRoot, [
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        `${realParents[0]!}^{commit}`,
      ]);
      if (parentCheck.exitCode !== 0) {
        return {
          workspaceId: workspace.id,
          ...(opts.paneId ? { paneId: opts.paneId } : {}),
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
      this.gitRead(gitRoot, buildDiffTreeArgs(['--name-status', '-z'])),
      this.gitRead(gitRoot, buildDiffTreeArgs(['--numstat', '-z'])),
    ]);

    let missingObjects = false;
    let detectRenames = true;
    if (nameStatusRes.exitCode !== 0) {
      const treeMissing =
        !isMissingGitObjectError(nameStatusRes.stderr) &&
        (await this.hasMissingCommitTree(gitRoot, revArgs));
      if (isMissingGitObjectError(nameStatusRes.stderr) || treeMissing) {
        missingObjects = true;
        detectRenames = false;
        // Retry without rename detection (tree-only) so partial blob:none clones still keep file list
        nameStatusRes = await this.gitRead(
          gitRoot,
          buildDiffTreeArgs(['--name-status', '-z'], undefined, false),
        );
        if (
          nameStatusRes.exitCode !== 0 &&
          (isMissingGitObjectError(nameStatusRes.stderr) ||
            treeMissing ||
            (await this.hasMissingCommitTree(gitRoot, revArgs)))
        ) {
          return {
            workspaceId: workspace.id,
            ...(opts.paneId ? { paneId: opts.paneId } : {}),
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
        (await this.hasMissingCommitTree(gitRoot, revArgs)));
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
        ...(opts.paneId ? { paneId: opts.paneId } : {}),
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
      this.execGitDiffBounded(gitRoot, patchArgs, {
        maxBytes,
        maxLines,
        env: READ_ONLY_GIT_ENV,
      }),
      numstatMissingObjects && pathspecs
        ? this.gitRead(
            gitRoot,
            buildDiffTreeArgs(['--numstat', '-z'], pathspecs, detectRenames),
          )
        : Promise.resolve(null),
    ]);

    if (captured.exitCode !== 0 && !captured.truncated) {
      if (
        isMissingGitObjectError(captured.stderr) ||
        missingObjects ||
        (await this.hasMissingCommitTree(gitRoot, revArgs))
      ) {
        return {
          workspaceId: workspace.id,
          ...(opts.paneId ? { paneId: opts.paneId } : {}),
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
        const wholeScopedRes = await this.gitRead(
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
      ...(opts.paneId ? { paneId: opts.paneId } : {}),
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

  private async collectDiffFiles(
    repoPath: string,
    targetSha: string,
    headSha: string,
  ): Promise<{ diffStat: string; filesChanged: MergeDiffFile[] }> {
    const range = `${targetSha}...${headSha}`;
    const [statRes, numstatRes, statusRes] = await Promise.all([
      this.git(repoPath, ['diff', '--stat', range]),
      this.git(repoPath, ['diff', '--numstat', range]),
      this.git(repoPath, ['diff', '--name-status', range]),
    ]);

    const statusByPath = new Map<string, string>();
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length >= 2) {
        const status = parts[0].trim();
        const filePath = parts[parts.length - 1].trim();
        statusByPath.set(filePath, status);
      }
    }

    const filesChanged: MergeDiffFile[] = [];
    for (const line of numstatRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const insertions = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
      const deletions = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
      const filePath = parts.slice(2).join('\t').trim();
      filesChanged.push({
        path: filePath,
        insertions,
        deletions,
        status: statusByPath.get(filePath) ?? 'M',
      });
    }

    return {
      diffStat: statRes.stdout.trim(),
      filesChanged,
    };
  }

  private async readBranchCommitSubjects(
    repoPath: string,
    targetRef: string,
    headRef: string,
  ): Promise<string[]> {
    if (!targetRef || !headRef || targetRef === headRef) return [];
    const res = await this.gitRead(repoPath, [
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

  async getMergePreview(workspace: WorkspaceConfig, task: Task): Promise<MergePreview> {
    const pending = this.pendingMergeFinalizations.get(task.id);
    if (pending) {
      const { repoPath, worktreePath, sourceBranch, result } = pending;
      const mainChanges = this.hasWorkingTreeChanges(repoPath);
      const [verified, hasMainRepoChanges, hasWorktreeChanges] = await Promise.all([
        this.verifyPendingMergeFinalization(workspace, task, pending),
        mainChanges,
        worktreePath === repoPath ? mainChanges : !result.worktreeCleaned && this.hasWorkingTreeChanges(worktreePath),
      ]);
      if (!verified || this.pendingMergeFinalizations.get(task.id) !== pending) {
        throw new DaemonHttpError(409, 'MERGE_FINALIZATION_PENDING', 'The completed merge is no longer available to finalize.');
      }
      const { headSha, targetBranch, strategy } = result;
      const { verifiedSha, reviewedSha } = verified.task;
      const commitMessageHint = analyzeTaskTitleForMergeCommit(task.title);
      const recommendedCommitMessage = buildRecommendedMergeCommitMessage({
        sourceBranch,
        taskTitle: task.title,
        taskSeq: task.seq,
        taskId: task.id,
      });
      return {
        taskId: task.id,
        workspaceId: workspace.id,
        sourceBranch,
        targetBranch,
        worktreePath,
        headSha,
        targetSha: verified.targetSha,
        verifiedSha,
        reviewedSha,
        shaMatchesVerification: verifiedSha === headSha,
        shaMatchesReview: reviewedSha === headSha,
        verificationOptional: workspace.verifyCommands.length === 0,
        canMerge: true,
        pendingFinalizationStrategy: strategy,
        hasWorktreeChanges,
        hasMainRepoChanges,
        aheadCount: 0,
        behindCount: 0,
        canFastForward: false,
        conflictFiles: [],
        mergeAuthority: workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY,
        recommendedCommitMessage,
        commitMessageHint,
        diffStat: '',
        filesChanged: [],
        warnings: ['Git merge already completed locally. Retry to save the task status and alert acknowledgements.'],
      };
    }

    const branches = await this.resolveMergeBranches(workspace, task);
    const { repoPath, worktreePath, sourceBranch, targetBranch } = branches;

    const [headSha, targetSha] = await this.readMergeHeads(branches);
    const mainChanges = this.hasWorkingTreeChanges(repoPath);

    const [
      hasWorktreeChanges,
      hasMainRepoChanges,
      revListRes,
      ffRes,
      conflictCheck,
      diffInfo,
      branchCommitSubjects,
    ] = await Promise.all([
      worktreePath === repoPath ? mainChanges : this.hasWorkingTreeChanges(worktreePath),
      mainChanges,
      this.git(repoPath, [
        'rev-list',
        '--left-right',
        '--count',
        `${targetSha}...${headSha}`,
      ]),
      this.git(repoPath, ['merge-base', '--is-ancestor', targetSha, headSha]),
      sourceBranch === targetBranch
        ? Promise.resolve<ConflictCheckResult>({
            conflicts: [],
            indeterminate: false,
            error: null,
          })
        : this.detectConflicts(repoPath, targetSha, headSha),
      sourceBranch === targetBranch
        ? Promise.resolve({ diffStat: '', filesChanged: [] })
        : this.collectDiffFiles(repoPath, targetSha, headSha),
      sourceBranch === targetBranch
        ? Promise.resolve<string[]>([])
        : this.readBranchCommitSubjects(repoPath, targetSha, headSha),
    ]);

    const conflictFiles = conflictCheck.conflicts;
    const conflictCheckIndeterminate = conflictCheck.indeterminate;
    const conflictCheckError = conflictCheck.error;

    let behindCount = 0;
    let aheadCount = 0;
    if (revListRes.exitCode === 0) {
      const parts = revListRes.stdout.trim().split(/\s+/);
      behindCount = Number.parseInt(parts[0] ?? '0', 10) || 0;
      aheadCount = Number.parseInt(parts[1] ?? '0', 10) || 0;
    }

    const canFastForward = ffRes.exitCode === 0;
    const verificationOptional = workspace.verifyCommands.length === 0;
    const shaMatchesVerification = Boolean(task.verifiedSha && task.verifiedSha === headSha);
    const shaMatchesReview = Boolean(task.reviewedSha && task.reviewedSha === headSha);
    const verificationSatisfied = verificationOptional || shaMatchesVerification;

    const warnings: string[] = [];
    if (sourceBranch === targetBranch) {
      warnings.push(
        `Source branch (${sourceBranch}) is identical to target branch (${targetBranch}).`,
      );
    }
    if (aheadCount === 0) {
      warnings.push('No new commits to merge onto target branch.');
    }
    if (hasWorktreeChanges) {
      warnings.push('Task worktree has uncommitted changes.');
    }
    if (hasMainRepoChanges) {
      warnings.push('Main repository checkout has uncommitted changes.');
    }
    if (!verificationOptional && !shaMatchesVerification) {
      warnings.push('Current HEAD SHA has not passed workspace verification.');
    }
    if (!shaMatchesReview) {
      warnings.push('Current HEAD SHA does not have a matching review approval.');
    }
    if (conflictFiles.length > 0) {
      warnings.push(`Potential merge conflicts in: ${conflictFiles.join(', ')}`);
    }
    if (conflictCheckIndeterminate) {
      warnings.push(
        `Merge conflict pre-check is indeterminate (Git >= 2.38 required for merge-tree --write-tree): ${conflictCheckError ?? 'unknown error'}. Review diff carefully before merging.`,
      );
    }

    const canMerge =
      sourceBranch !== targetBranch &&
      aheadCount > 0 &&
      !hasWorktreeChanges &&
      !hasMainRepoChanges &&
      conflictFiles.length === 0 &&
      verificationSatisfied;

    const commitMessageHint = analyzeTaskTitleForMergeCommit(task.title);
    const recommendedCommitMessage = buildRecommendedMergeCommitMessage({
      sourceBranch,
      taskTitle: task.title,
      taskSeq: task.seq,
      taskId: task.id,
      branchCommitSubjects,
    });

    return {
      taskId: task.id,
      workspaceId: workspace.id,
      sourceBranch,
      targetBranch,
      worktreePath,
      headSha,
      targetSha,
      verifiedSha: task.verifiedSha,
      reviewedSha: task.reviewedSha,
      shaMatchesVerification,
      shaMatchesReview,
      verificationOptional,
      canMerge,
      hasWorktreeChanges,
      hasMainRepoChanges,
      aheadCount,
      behindCount,
      canFastForward,
      conflictFiles,
      conflictCheckIndeterminate,
      conflictCheckError,
      mergeAuthority: workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY,
      recommendedCommitMessage,
      commitMessageHint,
      diffStat: diffInfo.diffStat,
      filesChanged: diffInfo.filesChanged,
      warnings,
    };
  }

  /**
   * SHA-bound, fail-closed local merge.
   * Enforces workspace `mergeAuthority` (`human` | `advisor` | `either`), exact HEAD SHA match,
   * clean working trees, and explicit human approval when invoked by a human.
   * NEVER pushes to any remote (`pushed: false`).
   */
  private async resolveRepoLockKey(repoPath: string): Promise<string> {
    const normalizePath = (candidate: string): string => {
      let resolved = resolve(candidate);
      try {
        resolved = typeof realpathSync.native === 'function'
          ? realpathSync.native(resolved)
          : realpathSync(resolved);
      } catch {
        // Keep lexically resolved path when target does not exist or cannot be stat'd.
      }
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };

    const resolvedInput = resolve(repoPath);
    try {
      let res = await this.git(resolvedInput, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (res.exitCode !== 0 || !res.stdout.trim()) {
        res = await this.git(resolvedInput, ['rev-parse', '--git-common-dir']);
      }
      const raw = res.exitCode === 0 ? res.stdout.trim() : '';
      if (raw) {
        return normalizePath(isAbsolute(raw) ? raw : resolve(resolvedInput, raw));
      }
    } catch {
      // Fall back to normalized repoPath below.
    }
    return normalizePath(resolvedInput);
  }

  private async withRepoMergeLock<T>(repoPath: string, run: () => Promise<T>): Promise<T> {
    const key = await this.resolveRepoLockKey(repoPath);
    const prev = this.repoMergeLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const tail = prev.then(
      () => gate,
      () => gate,
    );
    this.repoMergeLocks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await run();
    } finally {
      release();
      if (this.repoMergeLocks.get(key) === tail) {
        this.repoMergeLocks.delete(key);
      }
    }
  }

  async mergeTask(
    workspace: WorkspaceConfig,
    task: Task,
    req: MergeTaskRequest,
    actorCtx: MergeActorContext = { actor: 'human' },
  ): Promise<{ result: MergeResult; task: Task }> {
    return this.withRepoMergeLock(workspace.repoPath, () =>
      this.executeMergeTask(workspace, task, req, actorCtx),
    );
  }

  private async executeMergeTask(
    workspace: WorkspaceConfig,
    task: Task,
    req: MergeTaskRequest,
    actorCtx: MergeActorContext = { actor: 'human' },
  ): Promise<{ result: MergeResult; task: Task }> {
    const actor = actorCtx.actor;
    const actorPaneId = actor === 'advisor' ? actorCtx.actorPaneId : undefined;
    const effectiveAuthority = workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;

    if (actor === 'human') {
      if (effectiveAuthority === 'advisor') {
        throw new DaemonHttpError(
          403,
          'MERGE_FORBIDDEN_ROLE',
          'Workspace mergeAuthority is configured as "advisor"; only a verified Advisor pane may execute merges.',
        );
      }
      if (req.confirmHumanApproval !== true) {
        throw new DaemonHttpError(
          400,
          'HUMAN_APPROVAL_REQUIRED',
          'Merge requires explicit confirmHumanApproval: true.',
        );
      }
    } else {
      if (effectiveAuthority === 'human') {
        throw new DaemonHttpError(
          403,
          'MERGE_FORBIDDEN_ROLE',
          'Workspace mergeAuthority is configured as "human"; agent panes are forbidden from merging.',
        );
      }
      if (!actorPaneId) {
        throw new DaemonHttpError(
          403,
          'MERGE_FORBIDDEN_ROLE',
          'Advisor merge requires a verified Advisor pane identity.',
        );
      }
    }

    const strategy: MergeStrategy = req.strategy ?? 'merge';
    const currentTask = this.store.getTask(task.id);
    if (!currentTask || currentTask.workspaceId !== workspace.id) {
      throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${task.id} not found.`);
    }

    const pending = this.pendingMergeFinalizations.get(currentTask.id);
    if (pending) {
      assertExpectedMergeHead(req.expectedHeadSha, pending.result.headSha);
      return this.resumeMergeFinalization(workspace, currentTask, pending, strategy);
    }

    // Idempotent concurrent retry after an earlier queued merge/finalization already completed
    // and cleaned up the source branch. Verify expectedHeadSha against the recorded merge event.
    if (currentTask.status === 'done' && currentTask.mergedSha) {
      const mergedEvent = this.store.getLatestTaskEvent(currentTask.id, 'merged');
      const payload = mergedEvent?.payload as Record<string, unknown> | undefined;
      const recordedHeadSha = typeof payload?.headSha === 'string' ? payload.headSha : undefined;
      const recordedMergedSha =
        typeof payload?.mergedSha === 'string' ? payload.mergedSha : currentTask.mergedSha;
      if (recordedHeadSha && recordedMergedSha === currentTask.mergedSha) {
        assertExpectedMergeHead(req.expectedHeadSha, recordedHeadSha);
        const recordedStrategy =
          payload?.strategy === 'ff-only' ||
          payload?.strategy === 'squash' ||
          payload?.strategy === 'merge'
            ? (payload.strategy as MergeStrategy)
            : strategy;
        if (recordedStrategy !== strategy) {
          throw new DaemonHttpError(
            409,
            'MERGE_FINALIZATION_PENDING',
            'Task was already merged with a different merge strategy.',
          );
        }
        const recordedTargetBranch =
          typeof payload?.targetBranch === 'string'
            ? payload.targetBranch
            : workspace.defaultBranch;
        const recordedMergedBy = payload?.mergedBy === 'advisor' ? 'advisor' : 'human';
        const recordedMergedByPaneId =
          typeof payload?.mergedByPaneId === 'string' ? payload.mergedByPaneId : undefined;
        return {
          result: {
            ok: true,
            taskId: currentTask.id,
            mergedSha: currentTask.mergedSha,
            headSha: recordedHeadSha,
            targetBranch: recordedTargetBranch,
            strategy: recordedStrategy,
            pushed: false,
            worktreeCleaned: Boolean(payload?.worktreeCleaned),
            mergedBy: recordedMergedBy,
            ...(recordedMergedByPaneId ? { mergedByPaneId: recordedMergedByPaneId } : {}),
            mergedAt: mergedEvent?.createdAt ?? currentTask.updatedAt,
          },
          task: currentTask,
        };
      }
    }

    task = currentTask;

    const { repoPath, worktreePath, sourceBranch, targetBranch } = await this.resolveMergeBranches(
      workspace,
      task,
    );

    if (sourceBranch === targetBranch) {
      throw new DaemonHttpError(
        409,
        'SAME_BRANCH',
        `Cannot merge branch "${sourceBranch}" into itself.`,
      );
    }

    const actualHeadSha = await this.getHeadSha(worktreePath, sourceBranch);
    if (worktreePath !== repoPath) {
      const worktreeHead = await this.getHeadSha(worktreePath, 'HEAD');
      if (worktreeHead !== actualHeadSha) {
        throw new DaemonHttpError(
          409,
          'SHA_MISMATCH',
          `Worktree HEAD (${worktreeHead}) does not match branch ${sourceBranch} (${actualHeadSha}).`,
        );
      }
    }

    assertExpectedMergeHead(req.expectedHeadSha, actualHeadSha);

    const allowUnverified = req.allowUnverified === true || req.allowUnverifiedSha === true;
    if (
      workspace.verifyCommands.length > 0 &&
      !allowUnverified &&
      task.verifiedSha !== actualHeadSha
    ) {
      throw new DaemonHttpError(
        409,
        'VERIFICATION_REQUIRED',
        `Task HEAD ${actualHeadSha.slice(0, 8)} has not passed verification. Run verify or pass allowUnverified: true.`,
        { headSha: actualHeadSha, verifiedSha: task.verifiedSha },
      );
    }

    if (await this.hasWorkingTreeChanges(repoPath)) {
      throw new DaemonHttpError(
        409,
        'MAIN_REPO_DIRTY',
        'Main repository checkout has uncommitted changes. Commit or stash them before merging.',
      );
    }

    if (worktreePath !== repoPath && (await this.hasWorkingTreeChanges(worktreePath))) {
      throw new DaemonHttpError(
        409,
        'WORKTREE_DIRTY',
        'Task worktree has uncommitted changes. Commit or discard them before merging.',
      );
    }

    let customCommitMessage: string | undefined;
    if (req.commitMessage !== undefined) {
      const checked = normalizeCustomMergeCommitMessage(req.commitMessage);
      if (!checked.ok) {
        throw new DaemonHttpError(400, 'VALIDATION_ERROR', `${checked.error}.`);
      }
      customCommitMessage = checked.message;
    }

    // Ensure main repo is on targetBranch
    const currentMainBranch = await this.getCurrentBranch(repoPath);
    if (currentMainBranch !== targetBranch) {
      const checkoutRes = await this.git(repoPath, ['checkout', targetBranch]);
      if (checkoutRes.exitCode !== 0) {
        throw new DaemonHttpError(
          409,
          'CHECKOUT_FAILED',
          `Failed to checkout target branch ${targetBranch}: ${checkoutRes.stderr.trim()}`,
        );
      }
    }

    const commitMessage =
      strategy === 'ff-only'
        ? ''
        : customCommitMessage ??
          buildRecommendedMergeCommitMessage({
            sourceBranch,
            taskTitle: task.title,
            taskSeq: task.seq,
            taskId: task.id,
            branchCommitSubjects: await this.readBranchCommitSubjects(
              repoPath,
              targetBranch,
              actualHeadSha,
            ),
          });

    if (strategy === 'ff-only') {
      const mergeRes = await this.git(repoPath, ['merge', '--ff-only', sourceBranch]);
      if (mergeRes.exitCode !== 0) {
        throw new DaemonHttpError(
          409,
          'MERGE_FAILED',
          `Fast-forward merge failed: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`,
        );
      }
    } else if (strategy === 'squash') {
      const mergeRes = await this.git(repoPath, ['merge', '--squash', sourceBranch]);
      if (mergeRes.exitCode !== 0) {
        await this.git(repoPath, ['reset', '--hard', 'HEAD']);
        throw new DaemonHttpError(
          409,
          'MERGE_CONFLICT',
          `Squash merge failed: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`,
        );
      }
      const commitRes = await this.git(repoPath, ['commit', '-m', commitMessage]);
      if (commitRes.exitCode !== 0) {
        await this.git(repoPath, ['reset', '--hard', 'HEAD']);
        throw new DaemonHttpError(
          409,
          'COMMIT_FAILED',
          `Squash commit failed: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`,
        );
      }
    } else {
      const mergeRes = await this.git(repoPath, [
        'merge',
        '--no-ff',
        '-m',
        commitMessage,
        sourceBranch,
      ]);
      if (mergeRes.exitCode !== 0) {
        await this.git(repoPath, ['merge', '--abort']);
        throw new DaemonHttpError(
          409,
          'MERGE_CONFLICT',
          `Merge failed and was aborted cleanly: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`,
        );
      }
    }

    const mergedSha = await this.getHeadSha(repoPath, 'HEAD');
    let worktreeCleaned = false;
    let cleanupAlert: CompletedGitMerge['cleanupAlert'];

    if (req.cleanupWorktree && worktreePath !== repoPath) {
      let safeToRemove = true;
      let cleanupWarning: string | undefined;

      if (this.callbacks.onBeforeWorktreeCleanup) {
        const check = await this.callbacks.onBeforeWorktreeCleanup({
          workspaceId: workspace.id,
          taskId: task.id,
          worktreePath,
          repoPath,
        });
        safeToRemove = check.safeToRemove;
        cleanupWarning = check.warning;
      }

      if (!safeToRemove) {
        cleanupAlert = {
          title: `Worktree cleanup deferred: ${task.title}`,
          message:
            cleanupWarning ??
            `Worktree "${worktreePath}" is still occupied by an active session and was not removed.`,
        };
      } else {
        const rmRes = await this.git(repoPath, ['worktree', 'remove', worktreePath]);
        if (rmRes.exitCode === 0) {
          worktreeCleaned = true;
          this.callbacks.shortTmpDirManager?.cleanupTaskTmpDir(workspace.id, task.id);
          await this.git(repoPath, ['worktree', 'prune']);
          // Squash merges are not tracked as merged ancestors by Git, so use `-D` for squash
          const deleteFlag = strategy === 'squash' ? '-D' : '-d';
          await this.git(repoPath, ['branch', deleteFlag, sourceBranch]);
        } else {
          cleanupAlert = {
            title: `Worktree cleanup skipped: ${task.title}`,
            message: `Merged successfully, but failed to remove worktree "${worktreePath}": ${
              rmRes.stderr.trim() || rmRes.stdout.trim() || 'unknown error'
            }`,
          };
        }
      }
    }

    const result: CompletedGitMerge['result'] = {
      ok: true,
      taskId: task.id,
      mergedSha,
      headSha: actualHeadSha,
      targetBranch,
      strategy,
      pushed: false,
      worktreeCleaned,
      mergedBy: actor,
      ...(actorPaneId ? { mergedByPaneId: actorPaneId } : {}),
      mergedAt: new Date().toISOString(),
    };

    const completed: CompletedGitMerge = {
      repoPath, worktreePath, sourceBranch, result, cleanupAlert,
      taskBranchName: task.branchName, taskWorktreePath: task.worktreePath,
    };
    // Git and worktree cleanup may already have succeeded when SQLite needs a retry.
    this.pendingMergeFinalizations.set(task.id, completed);
    return this.persistCompletedMerge(workspace.id, completed);
  }

  private async resumeMergeFinalization(
    workspace: WorkspaceConfig,
    task: Task,
    completed: CompletedGitMerge,
    strategy: MergeStrategy,
  ): Promise<{ result: MergeResult; task: Task }> {
    const { result } = completed;
    if (strategy !== result.strategy) {
      throw new DaemonHttpError(409, 'MERGE_FINALIZATION_PENDING', 'Retry the completed Git merge with its original strategy.');
    }
    const verified = await this.verifyPendingMergeFinalization(workspace, task, completed);
    if (!verified || this.pendingMergeFinalizations.get(task.id) !== completed) {
      // Another retry may have committed while the Git checks were in flight.
      const saved = this.store.getTask(task.id);
      if (saved?.status === 'done' && saved.mergedSha === result.mergedSha) return { result, task: saved };
      throw new DaemonHttpError(409, 'MERGE_FINALIZATION_PENDING', 'The completed merge is no longer available to finalize.');
    }
    return this.persistCompletedMerge(workspace.id, completed);
  }

  private async verifyPendingMergeFinalization(
    workspace: WorkspaceConfig,
    task: Task,
    completed: CompletedGitMerge,
  ): Promise<{ targetSha: string; task: Task } | undefined> {
    const { repoPath, worktreePath, result, sourceBranch } = completed;
    if (resolve(workspace.repoPath) !== repoPath) {
      throw new DaemonHttpError(409, 'MERGE_FINALIZATION_PENDING', 'Retry the completed Git merge in its original repository.');
    }
    const [targetBranch, target, source] = await Promise.all([
      this.resolveBaseBranch(workspace),
      this.git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${result.targetBranch}`]),
      this.git(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', sourceBranch]),
    ]);
    const targetSha = target.stdout.trim();
    const sourceMatches = source.exitCode === 0
      ? source.stdout.trim() === result.headSha
      : source.exitCode === 1 && result.worktreeCleaned;
    if (targetBranch !== result.targetBranch || target.exitCode !== 0 || !targetSha || !sourceMatches) {
      throw new DaemonHttpError(409, 'MERGE_FINALIZATION_PENDING', 'Git branches changed before the completed merge could be saved.');
    }
    const [ancestor, worktreeHead] = await Promise.all([
      this.git(repoPath, ['merge-base', '--is-ancestor', result.mergedSha, targetSha]),
      worktreePath === repoPath || result.worktreeCleaned ? result.headSha : this.getHeadSha(worktreePath),
    ]);
    if (ancestor.exitCode !== 0 || worktreeHead !== result.headSha || (result.worktreeCleaned && existsSync(worktreePath))) {
      throw new DaemonHttpError(409, 'MERGE_FINALIZATION_PENDING', 'Git state changed before the completed merge could be saved.');
    }
    if (this.pendingMergeFinalizations.get(task.id) !== completed) return undefined;
    const current = this.store.resolveTask(workspace.id, task.id);
    if (!current) throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${task.id} not found.`);
    this.assertPendingMergeCheckout(current, completed);
    return { targetSha, task: current };
  }

  private assertPendingMergeCheckout(task: Task, completed: CompletedGitMerge): void {
    if (task.branchName !== completed.taskBranchName || task.worktreePath !== completed.taskWorktreePath) {
      throw new DaemonHttpError(409, 'MERGE_FINALIZATION_PENDING', 'The task checkout changed before the completed merge could be saved.');
    }
  }

  private persistCompletedMerge(
    workspaceId: string,
    completed: CompletedGitMerge,
  ): { result: MergeResult; task: Task } {
    const { result, sourceBranch, cleanupAlert } = completed;
    const { taskId, headSha, mergedSha, targetBranch, strategy, worktreeCleaned, mergedBy, mergedByPaneId } = result;
    const saved = this.store.updateTaskWith(
      workspaceId, taskId,
      { status: 'done', mergedSha, worktreePath: worktreeCleaned ? null : undefined },
      mergedBy,
      (previous, task) => {
        this.assertPendingMergeCheckout(previous, completed);
        this.store.addTaskEvent({
          workspaceId,
          taskId,
          type: 'merged',
          actor: mergedBy,
          summary: `Merged ${sourceBranch} (${headSha.slice(0, 8)}) into ${targetBranch} -> ${mergedSha.slice(0, 8)} by ${mergedBy}${mergedByPaneId ? ` (${mergedByPaneId})` : ''} (local only, not pushed)`,
          payload: {
            sourceBranch, targetBranch, headSha, mergedSha, strategy, pushed: result.pushed,
            worktreeCleaned, mergedBy, ...(mergedByPaneId ? { mergedByPaneId } : {}),
          },
        });
        const acknowledgedAlerts = this.store.acknowledgeAlertsByTask(workspaceId, taskId, TASK_COMPLETION_ALERT_KINDS);
        const warning = cleanupAlert && this.store.createAlert({
          workspaceId, taskId, kind: 'human_input_needed', severity: 'warning', ...cleanupAlert,
        });
        return { task, acknowledgedAlerts, warning };
      },
    );
    this.pendingMergeFinalizations.delete(taskId);
    if (!saved) throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${taskId} not found.`);
    if (saved.warning) this.callbacks.onAlertCreated?.(workspaceId, saved.warning);
    for (const alert of saved.acknowledgedAlerts) this.callbacks.onAlertUpdated?.(workspaceId, alert);
    this.callbacks.onTaskMerged?.(workspaceId, saved.task);
    this.callbacks.onBoardUpdated?.(workspaceId, 'task_merged', saved.task);
    return { result, task: saved.task };
  }
}
