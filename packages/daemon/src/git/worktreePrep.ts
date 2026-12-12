import {
  existsSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { copyFile, link, lstat, mkdir, opendir, readlink, symlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_WORKTREE_SETUP_TIMEOUT_MS,
  MAX_WORKTREE_SETUP_COMMAND_LENGTH,
  validateWorktreeLinkPath,
  type Alert,
  type Task,
  type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError, taskTransferConflict } from '../errors.js';
import {
  execFileCapture,
  runShellCommand,
  slugify,
  type ExecFileCaptureResult,
} from '../execUtil.js';
import type { ShortTmpDirManager } from '../shortTmpDir.js';
import type { DaemonStore } from '../store.js';

export interface WorktreeCleanupCheckResult {
  safeToRemove: boolean;
  relocatedPaneIds?: string[];
  warning?: string;
}

export interface WorktreePrepCallbacks {
  onAlertCreated?: (workspaceId: string, alert: Alert) => void;
  shortTmpDirManager?: ShortTmpDirManager;
  worktreeSetupTimeoutMs?: number;
  buildWorktreeSetupEnv?: (
    workspace: WorkspaceConfig,
    task: Task,
    worktreePath: string,
  ) => NodeJS.ProcessEnv;
}

export interface WorktreePrepContext {
  store: DaemonStore;
  callbacks: WorktreePrepCallbacks;
  clonePath?: (srcPath: string, destPath: string, wtRoot: string) => Promise<void>;
}

export function taskWorktreeRoot(workspace: WorkspaceConfig): string {
  return workspace.worktreeBaseDir
    ? resolve(workspace.repoPath, workspace.worktreeBaseDir)
    : resolve(workspace.repoPath, '.24hours', 'worktrees');
}

export function taskWorktreeDirectoryName(taskId: string, branchName: string): string {
  return slugify(`${taskId}-${branchName.replace(/^24h\//, '')}`, 48);
}

export function realpathOrResolve(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export function isInsideDirectory(path: string, directory: string): boolean {
  const rel = relative(directory, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function pathDependsOnDirectory(
  candidatePath: string,
  protectedDirs: readonly string[],
): boolean {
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

export function assertEmptyGitlinks(worktreePath: string, gitlinkPaths: readonly string[]): void {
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
    await runFallback(srcPath, destPath);
    return;
  }

  if (platform === 'darwin') {
    const cpRes = await runExec('cp', ['-cRP', '--', srcPath, destPath], {
      timeoutMs: 60_000,
    });
    if (cpRes.exitCode === 0) return;
    cleanupPartial();
    await runFallback(srcPath, destPath);
    return;
  }

  await runFallback(srcPath, destPath);
}

/** Never dereference package-manager links. Bound outstanding file operations across the tree. */
export async function recursiveHardLinkOrCopy(
  src: string, dst: string,
  options: {
    linkFn?: (existingPath: string, newPath: string) => void | Promise<void>;
    copyFn?: (srcPath: string, destPath: string) => void | Promise<void>;
  } = {},
): Promise<void> {
  const file = async (source: string, target: string) => {
    try {
      await (options.linkFn ?? link)(source, target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!code || !HARDLINK_FALLBACK_ERRNO.has(code)) throw err;
      await (options.copyFn ?? copyFile)(source, target);
    }
  };
  const batch: Promise<void>[] = [];
  const flush = async () => {
    const results = await Promise.allSettled(batch);
    batch.length = 0;
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  };
  const visit = async (source: string, target: string): Promise<void> => {
    const st = await lstat(source);
    if (st.isSymbolicLink()) await symlink(await readlink(source), target);
    else if (st.isFile()) await file(source, target);
    else if (st.isDirectory()) {
      await mkdir(target, { recursive: true });
      for await (const entry of await opendir(source)) {
        const from = join(source, entry.name);
        const to = join(target, entry.name);
        if (entry.isFile()) {
          const job = file(from, to);
          // Directory reads can yield before the batch fills. Observe early failures immediately.
          void job.catch(() => undefined);
          batch.push(job);
          if (batch.length >= 16) await flush();
        } else await visit(from, to);
      }
    }
  };
  try { await visit(src, dst); } finally { await flush(); }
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

function emitWorktreePrepWarning(
  ctx: WorktreePrepContext,
  workspaceId: string,
  task: Task,
  title: string,
  message: string,
  payload?: Record<string, unknown>,
): void {
  ctx.store.addTaskEvent({
    taskId: task.id,
    workspaceId,
    type: 'comment',
    actor: 'daemon',
    summary: message,
    ...(payload ? { payload } : {}),
  });
  const alert = ctx.store.createAlert({
    workspaceId,
    kind: 'human_input_needed',
    severity: 'warning',
    title,
    message,
    taskId: task.id,
  });
  ctx.callbacks.onAlertCreated?.(workspaceId, alert);
}

/**
 * Runs strictly on newly created task worktrees:
 * 1. Hard-links / clones validated `workspace.worktreeLinkPaths` from main checkout without dereferencing symlinks.
 * 2. Executes optional `workspace.worktreeSetupCommand` inside `worktreePath` with controlled short TMPDIR and git push guardrails.
 */
export async function prepareNewWorktree(
  ctx: WorktreePrepContext,
  workspace: WorkspaceConfig,
  task: Task,
  worktreePath: string,
): Promise<void> {
  const clonePath = ctx.clonePath ?? ((src, dst, wtRoot) => cloneWorktreePathZeroCopy(src, dst, wtRoot));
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
        emitWorktreePrepWarning(
          ctx,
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
        emitWorktreePrepWarning(
          ctx,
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
          emitWorktreePrepWarning(
            ctx,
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
          emitWorktreePrepWarning(
            ctx,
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
        emitWorktreePrepWarning(
          ctx,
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
        emitWorktreePrepWarning(
          ctx,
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
        await clonePath(srcPath, destPath, wtRoot);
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
        emitWorktreePrepWarning(
          ctx,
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
      ctx.store.addTaskEvent({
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
    if (ctx.callbacks.buildWorktreeSetupEnv) {
      try {
        setupEnv = ctx.callbacks.buildWorktreeSetupEnv(workspace, task, worktreePath);
      } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : String(err);
        const code = err instanceof DaemonHttpError ? err.code : undefined;
        emitWorktreePrepWarning(
          ctx,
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
      if (workspace.shortTmpDirEnabled !== false && ctx.callbacks.shortTmpDirManager) {
        const taskTmpDir = ctx.callbacks.shortTmpDirManager.ensureTaskTmpDir(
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
      ctx.callbacks.worktreeSetupTimeoutMs ?? DEFAULT_WORKTREE_SETUP_TIMEOUT_MS;
    const run = await runShellCommand(setupCommand, {
      cwd: worktreePath,
      timeoutMs,
      env: setupEnv,
    });

    if (!run.timedOut && run.exitCode === 0) {
      ctx.store.addTaskEvent({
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
      emitWorktreePrepWarning(
        ctx,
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
