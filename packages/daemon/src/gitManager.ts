import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_VERIFY_TIMEOUT_MS,
  analyzeTaskTitleForMergeCommit,
  buildRecommendedMergeCommitMessage,
  normalizeCustomMergeCommitMessage,
  type Alert,
  type InspectRepoResponse,
  type MergePreview,
  type MergeResult,
  type MergeStrategy,
  type MergeTaskRequest,
  type Task,
  type TaskDiffResponse,
  type VerifyRunResult,
  type VerifyStepResult,
  type WorkspaceConfig,
  type WorkspaceGitChangesResponse,
  type WorkspaceGitCommitDetailResponse,
  type WorkspaceGitCommitsResponse,
} from '@24hours/shared';
import { DaemonHttpError, taskTransferConflict } from './errors.js';
import { execFileCapture, newId, runShellCommand, slugify } from './execUtil.js';
import { resolveRealGitPath } from './gitShim.js';
import type { PtyManager } from './ptyManager.js';
import type { ShortTmpDirManager } from './shortTmpDir.js';
import { inspectRepoWorkspaceConfig, type DaemonStore } from './store.js';
import { TASK_COMPLETION_ALERT_KINDS } from './taskAlerts.js';
import { FULL_GIT_OID } from './git/parsers.js';
import {
  assertEmptyGitlinks,
  cloneWorktreePathZeroCopy,
  detectRecommendedVerifyCommands,
  isInsideDirectory,
  pathDependsOnDirectory,
  prepareNewWorktree,
  realpathOrResolve,
  taskWorktreeDirectoryName,
  taskWorktreeRoot,
  type WorktreeCleanupCheckResult,
} from './git/worktreePrep.js';
import {
  READ_ONLY_GIT_ENV,
  collectDiffFiles,
  getTaskDiff,
  getWorkingTreeChanges,
  getWorkspaceCommitDetail,
  getWorkspaceCommits,
  readBranchCommitSubjects,
  type GitCommandRunner,
  type GitQueryContext,
  type MergeBranches,
  type TaskDiffOptions,
  type WorkingTreeChangesOptions,
  type WorkspaceGitCommitDetailOptions,
  type WorkspaceGitCommitsOptions,
} from './git/diffAndCommits.js';

export {
  parseCatFileCommitParentsBatch,
  parseGitLogWithNumstatZ,
  parseGitNameStatusZ,
  parseGitNumstatZ,
  parseGitPorcelainZ,
  parseRawCommitHeaderParents,
  parseUnifiedDiff,
  validateCommitSha,
  type ParsedGitNameStatusEntry,
  type ParsedGitNumstatEntry,
  type ParsedPorcelainEntry,
} from './git/parsers.js';

export {
  cloneWorktreePathZeroCopy,
  detectRecommendedVerifyCommands,
  recursiveHardLinkOrCopy,
  type WorktreeCleanupCheckResult,
} from './git/worktreePrep.js';

export type {
  GitCommandRunner,
  TaskDiffOptions,
  WorkingTreeChangesOptions,
  WorkspaceGitCommitDetailOptions,
  WorkspaceGitCommitsOptions,
} from './git/diffAndCommits.js';

export interface ConflictCheckResult {
  conflicts: string[];
  indeterminate: boolean;
  error: string | null;
}

export interface MergeActorContext {
  actor: 'human' | 'advisor';
  actorPaneId?: string;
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

export class GitManager {
  private readonly store: DaemonStore;
  private readonly callbacks: GitManagerCallbacks;
  private readonly pendingMergeFinalizations = new Map<string, CompletedGitMerge>();
  private readonly repoMergeLocks = new Map<string, Promise<unknown>>();
  private readonly gitExecutable: string;
  private readonly queryContext: GitQueryContext;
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
    this.queryContext = {
      gitExecutable: this.gitExecutable,
      isUsingCustomGitRunner: () => this.usingCustomGitRunner,
      git: (cwd, args, timeoutMs) => this.git(cwd, args, timeoutMs),
      gitRead: (cwd, args, timeoutMs) => this.gitRead(cwd, args, timeoutMs),
      isGitRepo: (dir) => this.isGitRepo(dir),
      getHeadSha: (dir, ref) => this.getHeadSha(dir, ref),
      getCurrentBranch: (dir) => this.getCurrentBranch(dir),
      hasWorkingTreeChanges: (dir) => this.hasWorkingTreeChanges(dir),
      resolveMergeBranches: (workspace, task) => this.resolveMergeBranches(workspace, task),
      readMergeHeads: (branches) => this.readMergeHeads(branches),
    };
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

  private async cloneWorktreePathZeroCopy(
    srcPath: string,
    destPath: string,
    wtRoot: string,
  ): Promise<void> {
    await cloneWorktreePathZeroCopy(srcPath, destPath, wtRoot);
  }

  private async prepareNewWorktree(
    workspace: WorkspaceConfig,
    task: Task,
    worktreePath: string,
  ): Promise<void> {
    await prepareNewWorktree(
      {
        store: this.store,
        callbacks: this.callbacks,
        clonePath: (srcPath, destPath, wtRoot) =>
          this.cloneWorktreePathZeroCopy(srcPath, destPath, wtRoot),
      },
      workspace,
      task,
      worktreePath,
    );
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

  /**
   * Computes a bounded, structured unified diff (`baseBranch...sourceBranch`) for a task without OOM.
   * Supports optional single-file filtering (`opts.file`) and byte/line caps.
   */
  async getTaskDiff(
    workspace: WorkspaceConfig,
    task: Task,
    opts: TaskDiffOptions = {},
  ): Promise<TaskDiffResponse> {
    return getTaskDiff(this.queryContext, workspace, task, opts);
  }

  /**
   * Computes live uncommitted working-tree changes (`git status --porcelain=v1 -z` +
   * bounded `git diff HEAD`) for a workspace repo or a specific pane worktree.
   */
  async getWorkingTreeChanges(
    workspace: WorkspaceConfig,
    opts: WorkingTreeChangesOptions = {},
  ): Promise<WorkspaceGitChangesResponse> {
    return getWorkingTreeChanges(this.queryContext, workspace, opts);
  }

  /**
   * Read-only paginated Git commit history for a workspace repo or focused pane worktree.
   * Gracefully handles unborn HEAD (0 commits) and supports `head` vs `default` branch scope.
   */
  async getWorkspaceCommits(
    workspace: WorkspaceConfig,
    opts: WorkspaceGitCommitsOptions = {},
  ): Promise<WorkspaceGitCommitsResponse> {
    return getWorkspaceCommits(this.queryContext, workspace, opts);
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
    return getWorkspaceCommitDetail(this.queryContext, workspace, rawSha, opts);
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
        : collectDiffFiles(this.queryContext, repoPath, targetSha, headSha),
      sourceBranch === targetBranch
        ? Promise.resolve<string[]>([])
        : readBranchCommitSubjects(this.queryContext, repoPath, targetSha, headSha),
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
            branchCommitSubjects: await readBranchCommitSubjects(
              this.queryContext,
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
