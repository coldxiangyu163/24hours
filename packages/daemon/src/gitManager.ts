import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  lstatSync,
  mkdtempSync,
  rmdirSync,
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
  evaluateUserFeedbackGate,
  getPendingVerificationFailureCommandIds,
  getTaskReviewDecision,
  getTaskUserFeedback,
  getTaskWorkflowRequirements,
  fullOrderSha,
  validOrderPath,
  orderId,
  type OrderBasePreview,
  type OrderFile,
  type OrderMeasurement,
  type WorkOrder,
  getVerificationFailureState,
  isExternalPrTask,
  normalizeCustomMergeCommitMessage,
  normalizeFullGitSha,
  type Alert,
  type InspectRepoResponse,
  type MergeGateBlocker,
  type MergePreview,
  type MergeReceiptChecks,
  type MergeResult,
  type MergeStrategy,
  type MergeTaskRequest,
  type Task,
  type TaskDiffResponse,
  type TaskReviewDecision,
  type TaskReviewScope,
  type VerifyRunResult,
  type VerifyStepResult,
  type WorkspaceConfig,
  type WorkspaceGitChangesResponse,
  type WorkspaceGitCommitDetailResponse,
  type WorkspaceGitCommitsResponse,
} from '@24hours/shared';
import { DaemonHttpError, taskTransferConflict } from './errors.js';
import { baselineMeasurement } from './orders/measurements.js';
import { mergeAuditProof, orderBlockers } from './orders/evidence.js';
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
  targetBefore: string;
  checks?: MergeReceiptChecks;
  applied: boolean;
  cleanupRequested: boolean;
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
  removalLock?: Pick<PtyManager, 'withWorktreeRemovalLock'>;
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

export function verificationPolicy(workspace: WorkspaceConfig): string {
  const checks = workspace.verifyCommands.map(c => [c.id, c.command, c.cwdScope, c.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS, !!c.optional]);
  return createHash('sha256').update(JSON.stringify(checks)).digest('hex');
}

function verifiedAt(workspace: WorkspaceConfig, task: Task, sha: string): boolean {
  const result = task.lastVerifyResult;
  return task.verifiedSha === sha && result?.headSha === sha && result.passed &&
    result.policyHash === verificationPolicy(workspace);
}

export interface AdaptiveMergeGateEvaluation {
  adaptive: boolean;
  reviewMode: import('@24hours/shared').ReviewMode;
  decision?: TaskReviewDecision;
  decisionMatchesHead: boolean;
  reviewScope?: TaskReviewScope;
  requiredReviewCount: number;
  approvedReviewerCount: number;
  reviewRequired: boolean;
  reviewWaived: boolean;
  reviewSatisfied: boolean;
  verificationRequired: boolean;
  verificationWaived: boolean;
  verificationSatisfied: boolean;
  blockers: MergeGateBlocker[];
}

function reviewVerdictMatchesHead(voteHeadSha: string | undefined, headSha: string): boolean {
  if (!voteHeadSha) return false;
  const vote = voteHeadSha.trim().toLowerCase();
  const head = headSha.trim().toLowerCase();
  return vote === head || (vote.length >= 7 && head.startsWith(vote));
}

export class GitManager {
  private readonly store: DaemonStore;
  private readonly callbacks: GitManagerCallbacks;
  private readonly preparing = new Map<string, Promise<{ task: Task; worktreePath: string; branchName: string }>>();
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
    const cfgInspection = inspectRepoWorkspaceConfig(resolved);
    const cfg = cfgInspection.raw;
    const recommendedVerifyCommands = detectRecommendedVerifyCommands(resolved);

    return {
      valid: !cfgInspection.error,
      error: cfgInspection.error,
      repoConfigPath: cfgInspection.path,
      repoConfigRevision: cfgInspection.revision,
      ...(cfg ? { repoDefaults: {
        panes: Array.isArray(cfg.panes) ? cfg.panes.map(({ name, role, adapterId }) => ({ name, role, adapterId })) : undefined,
        reviewMode: cfg.reviewMode, autoStartPanes: cfg.autoStartPanes, maxReviewRounds: cfg.maxReviewRounds,
        draftWaitMs: cfg.draftWaitMs, worktreeEnabled: cfg.worktreeEnabled,
      } } : {}),
      exists: true,
      isGitRepo: true,
      repoRoot,
      defaultBranch: cfg?.defaultBranch || defaultBranch,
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

  async expandReviewSha(dir: string, short: string): Promise<string> {
    const result = await this.git(dir, ['rev-parse', '--disambiguate=' + short]);
    const sha = result.stdout.trim();
    if (result.exitCode !== 0 || !/^[a-f0-9]{40}$/.test(sha)) {
      throw new DaemonHttpError(409, 'REVIEW_SHA_AMBIGUOUS', 'Unknown or ambiguous commit. Copy the full HEAD SHA from the task diff.');
    }
    return sha;
  }

  async isCommit(dir: string, sha: string): Promise<boolean> {
    const result = await this.git(dir, ['cat-file', '-t', sha]);
    return result.exitCode === 0 && result.stdout.trim() === 'commit';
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
    const res = await this.git(dir, ['symbolic-ref', '--quiet', 'HEAD']);
    if (res.exitCode === 1) return 'HEAD';
    if (res.exitCode !== 0) throw new DaemonHttpError(409, 'GIT_BRANCH_ERROR', res.stderr.trim());
    return res.stdout.trim().replace(/^refs\/heads\//, '');
  }

  async hasWorkingTreeChanges(dir: string): Promise<boolean> {
    // Personal display settings can hide an entire class of local edits. The
    // merge gate and its evidence must answer the same question on every host.
    const res = await this.git(dir, ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none']);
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
    const preparing = this.preparing.get(task.id);
    if (preparing) return preparing;
    const ready = this.prepareTask(workspace, task).finally(() => this.preparing.delete(task.id));
    this.preparing.set(task.id, ready);
    return ready;
  }

  private async prepareTask(workspace: WorkspaceConfig, task: Task) {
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

    if (task.worktreePath) {
      const branchName = task.branchName || (await this.getCurrentBranch(task.worktreePath));
      await this.assertCheckout(repoPath, task.worktreePath, branchName);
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
        : ['worktree', 'add', '-b', branchName, worktreePath, baseBranch === 'HEAD' ? 'HEAD' : 'refs/heads/' + baseBranch];

    const addRes = await this.git(repoPath, addArgs);
    if (addRes.exitCode !== 0) {
      throw new DaemonHttpError(
        409,
        'WORKTREE_CREATE_FAILED',
        `Failed to create worktree at ${worktreePath}: ${addRes.stderr.trim() || addRes.stdout.trim()}`,
      );
    }

    await this.prepareNewWorktree(workspace, { ...task, branchName, worktreePath }, worktreePath);

    const updated =
      this.store.updateTask(
        workspace.id,
        task.id,
        { branchName, worktreePath },
        'daemon',
      ) ?? task;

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

  async populateTaskHeads(repoPath: string, tasks: Task[]): Promise<void> {
    // Feedback can be resolved before the first verification or review. The
    // board still needs the current ref to tell whether that evidence applies.
    const relevant = tasks.filter((task) => !task.archived && task.status !== 'done' &&
      (task.branchName || task.worktreePath) && (task.verifiedSha || task.lastVerifyResult ||
        task.reviewedSha || task.lastReviewVerdict || task.reviewVerdicts?.length ||
        getTaskUserFeedback(task).some(entry => entry.kind === 'requirement')));
    if (!relevant.length) return;
    const refs = new Map<string, string>();
    const paths = new Map<string, string>();
    if (relevant.some((task) => task.branchName)) {
      const result = await this.git(repoPath, ['for-each-ref', '--format=%(objectname) %(refname:strip=2)', 'refs/heads']);
      if (!result.exitCode) for (const row of result.stdout.trim().split('\n')) {
        const [sha, branch] = row.split(' ');
        if (branch) refs.set(branch, sha);
      }
    }
    if (relevant.some((task) => !task.branchName)) {
      for (const wt of await this.listRegisteredWorktrees(repoPath)) if (wt.headSha) paths.set(wt.path, wt.headSha);
    }
    for (const task of relevant) task.currentHeadSha = task.branchName ? refs.get(task.branchName) : paths.get(realpathOrResolve(task.worktreePath!));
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
    const gitlinkPaths: string[] = [];
    const consume = (record: string) => {
      const entry = /^([A-Za-z]) ([0-7]{6}) [a-f0-9]+ [0-3]\t/.exec(record);
      if (!entry || entry[0].length === record.length) {
        throw new Error(`Git reported an invalid index entry at ${path}.`);
      }
      if (/[a-zS]/.test(entry[1])) {
        throw new Error(`The task worktree at ${path} has assume-unchanged or skip-worktree index entries.`);
      }
      if (entry[2] === '160000') gitlinkPaths.push(record.slice(entry[0].length));
    };
    const child = spawn(this.gitExecutable, ['ls-files', '-v', '--stage', '-z'], {
      cwd: path, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000,
    });
    const closed = new Promise<number | null>(resolve => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    let partial = '';
    try {
      for await (const chunk of child.stdout.setEncoding('utf8')) {
        const data = partial + chunk;
        let start = 0;
        for (let end = data.indexOf('\0'); end !== -1; end = data.indexOf('\0', start)) {
          consume(data.slice(start, end));
          start = end + 1;
        }
        partial = data.slice(start);
      }
      if (partial || (await closed) !== 0) throw new Error('Git could not inspect index entries at ' + path);
      return gitlinkPaths;
    } finally {
      if (child.exitCode === null) child.kill();
      await closed;
    }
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

  async assertCheckout(repo: string, path: string, branch: string): Promise<void> {
    const expected = realpathOrResolve(path);
    const registered = (await this.listRegisteredWorktrees(repo)).find(w => w.path === expected);
    if (!existsSync(path) || !registered || registered.branchRef !== 'refs/heads/' + branch ||
        (await this.absoluteGitPath(path, '--show-toplevel')) !== expected ||
        (await this.getCurrentBranch(path)) !== branch) {
      throw new DaemonHttpError(409, 'WORKTREE_CHANGED', 'Restore the registered checkout of ' + branch + ' at ' + path);
    }
  }

  async repositoryPrefix(repo: string): Promise<string | undefined> {
    const result = await this.gitRead(repo, ['rev-parse', '--show-prefix']);
    if (result.exitCode !== 0) return;
    const prefix = result.stdout.replace(/\r?\n$/, '');
    return !prefix || prefix.endsWith('/') && validOrderPath(prefix.slice(0, -1)) ? prefix : undefined;
  }

  async noteFilesExist(repo: string, head: string, paths: string[]) {
    if (!fullOrderSha(head) || !paths.length || !paths.every(validOrderPath)) return false;
    const tree = await this.gitRead(repo, ['ls-tree', '--full-tree', '-z', head, '--', ...paths]);
    const entries = tree.stdout.split('\0').filter(Boolean);
    return tree.exitCode === 0 && paths.every(p => entries.some(e => /^100(?:644|755) blob /.test(e) && e.endsWith('\t' + p)));
  }

  /** Compare only the declared files. An unrelated change does not invalidate a project rule. */
  async changedNoteFiles(repo: string, base: string, head: string, paths: string[]) {
    if (!fullOrderSha(base) || !fullOrderSha(head) || !paths.length || !paths.every(validOrderPath)) return;
    if (base === head) return [];
    const top = await this.gitRead(repo, ['rev-parse', '--show-toplevel']);
    if (top.exitCode !== 0 || !isAbsolute(top.stdout.trim())) return;
    const root = top.stdout.trim();
    const [history, delta] = await Promise.all([
      this.gitRead(root, ['merge-base', '--is-ancestor', base, head]),
      this.gitRead(root, ['diff', '--name-only', '--no-renames', '--no-textconv', '--no-ext-diff', '-z', base, head, '--', ...paths]),
    ]);
    if (history.exitCode !== 0 || delta.exitCode !== 0 || delta.stdout && !delta.stdout.endsWith('\0')) return;
    const changed = delta.stdout.split('\0').filter(Boolean);
    return changed.every(p => paths.includes(p)) ? changed : undefined;
  }

  /** Compare immutable commits without checking out a file or running a repository command. */
  async compareOrderInput(dir: string, contract: WorkOrder, toSha: string):
    Promise<Pick<OrderBasePreview, 'result' | 'changedFiles' | 'paths'>> {
    const from = contract.baseSha;
    const unavailable = () => new DaemonHttpError(409, 'ORDER_INPUT_UNKNOWN', 'Cannot verify both input versions.');
    if (!fullOrderSha(from) || !fullOrderSha(toSha) || from === toSha) throw unavailable();
    const ancestor = await this.gitRead(dir, ['merge-base', '--is-ancestor', from, toSha]);
    if (ancestor.exitCode === 1) return { result: 'diverged', changedFiles: 0, paths: [] };
    if (ancestor.exitCode !== 0) throw unavailable();
    const diff = await this.gitRead(dir, ['diff', '--name-only', '-z', '--no-renames', '--no-relative', '--no-ext-diff',
      '--no-textconv', '--ignore-submodules=none', from, toSha, '--']);
    if (diff.exitCode !== 0 || diff.stdout.includes('\ufffd') || (diff.stdout && !diff.stdout.endsWith('\0'))) throw unavailable();
    const paths = diff.stdout.split('\0').filter(Boolean);
    if (paths.some(name => !validOrderPath(name))) throw unavailable();
    const changedFiles = paths.length;
    const touches = (name: string) => paths.some(p => p === name || name.startsWith(p + '/') || p.startsWith(name + '/'));
    const protectedFiles = new Set(contract.acceptance.flatMap(item => item.metric?.testFiles ?? []));
    const tests = [...protectedFiles].filter(touches);
    if (tests.length) return { result: 'tests_changed', changedFiles, paths: tests };
    const scope = contract.allowedPaths.filter(touches);
    if (scope.length) return { result: 'scope_changed', changedFiles, paths: scope };
    return { result: 'compatible', changedFiles, paths: paths.slice(0, 12) };
  }

  /** Inspect only committed regular files. Batch path arguments to fit Windows command lines. */
  async orderTestBlobs(dir: string, head: string, files: readonly string[]) {
    if (!fullOrderSha(head) || !files.every(validOrderPath)) {
      throw new DaemonHttpError(409, 'ORDER_INPUT_UNKNOWN', 'Check the input commit and protected paths.');
    }
    const paths = [...new Set(files)];
    const blobs = new Map<string, string>();
    for (let start = 0; start < paths.length;) {
      let end = start, size = 0;
      while (end < paths.length && size < 20_000) size += paths[end++]!.length + 3;
      const listing = await this.gitRead(dir, ['ls-tree', '--full-tree', '-z', head, '--', ...paths.slice(start, end)]);
      if (listing.exitCode !== 0 || listing.stdout && !listing.stdout.endsWith('\0')) {
        throw new DaemonHttpError(409, 'ORDER_INPUT_UNKNOWN', 'Could not read the protected files from Git.');
      }
      for (const row of listing.stdout.split('\0')) {
        const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(row);
        if (match) blobs.set(match[2]!, match[1]!);
      }
      start = end;
    }
    return blobs;
  }

  /** Run opt-in controls on the real, pristine task checkout before any developer receives it. */
  async measureOrderBaseline(workspace: WorkspaceConfig, task: Task, contract: WorkOrder): Promise<OrderMeasurement[]> {
    const { worktreePath, branchName } = task;
    const verifyBase = async () => {
      if (!worktreePath || !branchName) throw new DaemonHttpError(409, 'ORDER_CHECKOUT_MISSING', 'Check the registered worktree.');
      await this.assertCheckout(workspace.repoPath, worktreePath, branchName);
      const [head, target, dirty] = await Promise.all([this.getHeadSha(worktreePath),
        this.getHeadSha(workspace.repoPath, 'refs/heads/' + workspace.defaultBranch), this.hasWorkingTreeChanges(worktreePath)]);
      if (head !== contract.baseSha || target !== contract.baseSha) {
        throw new DaemonHttpError(409, 'ORDER_BASE_CHANGED', 'The control checkout must match the input commit exactly.');
      }
      if (dirty) throw new DaemonHttpError(409, 'WORKTREE_DIRTY', 'The control must leave the worktree clean.');
    };
    await verifyBase();
    const cwd = worktreePath!;
    const measurements: OrderMeasurement[] = [];
    const protectedFiles = contract.acceptance.flatMap(item => item.metric?.testFiles ?? []);
    const blobs = await this.orderTestBlobs(cwd, contract.baseSha, protectedFiles);
    if (protectedFiles.some(path => !blobs.has(path))) {
      throw new DaemonHttpError(409, 'ORDER_TEST_MISSING', 'Each protected test must be a regular file in the input commit.');
    }
    for (const command of workspace.verifyCommands) {
      const criteria = contract.acceptance.filter(c => c.checkId === command.id && c.metric);
      if (!criteria.length) continue;
      const scope = command.cwdScope === 'workspace' ? await this.resolveVerifyWorkingDirectory(workspace, task) : { ok: true as const, cwd };
      if (!scope.ok) throw new DaemonHttpError(409, 'ORDER_CHECKOUT_MISSING', 'Cannot resolve the verification directory.');
      const run = await runShellCommand(command.command, {
        cwd: scope.cwd, timeoutMs: command.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS, detectStdoutTruncation: true,
      });
      await verifyBase();
      for (const c of criteria) {
        measurements.push(baselineMeasurement(c.id, c.metric!, contract.baseSha,
          c.metric!.testFiles.map(path => ({ path, blob: blobs.get(path)! })),
          run.exitCode, run.timedOut || run.stdoutTruncated ? undefined : run.stdout));
      }
    }
    return measurements;
  }

  /** Inspect committed Git objects, never filenames or check output reported by an agent. */
  async orderFiles(workspace: WorkspaceConfig, task: Task, base: string, expected: string): Promise<OrderFile[]> {
    const dir = task.worktreePath;
    if (!dir || !task.branchName || !fullOrderSha(base) || !fullOrderSha(expected)) {
      throw new DaemonHttpError(409, 'ORDER_CHECKOUT_MISSING', 'A registered task worktree and full commit IDs are required.');
    }
    await this.assertCheckout(workspace.repoPath, dir, task.branchName);
    const [head, target, dirty, ancestry] = await Promise.all([
      this.getHeadSha(dir), this.getHeadSha(workspace.repoPath, 'refs/heads/' + workspace.defaultBranch),
      this.hasWorkingTreeChanges(dir), this.gitRead(dir, ['merge-base', '--is-ancestor', base, expected]),
    ]);
    if (head !== expected) throw new DaemonHttpError(409, 'ORDER_HEAD_CHANGED', 'The candidate commit changed.');
    if (target !== base || ancestry.exitCode !== 0) throw new DaemonHttpError(409, 'ORDER_BASE_CHANGED', 'Check the input revision.');
    if (dirty) throw new DaemonHttpError(409, 'WORKTREE_DIRTY', 'Commit the task changes before submission.');
    const diff = await this.gitRead(dir, ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff',
      '--no-textconv', '--ignore-submodules=none', base, head, '--']);
    if (diff.exitCode || !diff.stdout || diff.stdout.includes('\ufffd') || !diff.stdout.endsWith('\0')) {
      throw new DaemonHttpError(409, 'ORDER_DIFF_UNAVAILABLE', 'A complete non-empty file diff is required.');
    }
    const tokens = diff.stdout.split('\0');
    const files: OrderFile[] = [];
    for (let i = 0; i < tokens.length - 1; i += 2) {
      const entry = /^:(100644|100755|000000) (100644|100755|000000) [a-f0-9]{40} ([a-f0-9]{40}) ([AMD])$/.exec(tokens[i]!);
      const path = tokens[i + 1];
      if (!entry || !validOrderPath(path) || files.length >= 100) {
        throw new DaemonHttpError(409, 'ORDER_SCOPE_UNVERIFIABLE', 'The diff contains unsupported paths or file types.');
      }
      files.push({ path, change: entry[4] === 'A' ? 'add' : entry[4] === 'D' ? 'delete' : 'modify',
        ...(entry[4] === 'D' ? {} : { blob: entry[3] }) });
    }
    return files;
  }

  /** A file added and then reverted is still published in a fast-forward or merge.
   * Include every parent diff, including merge resolutions, in the scope check. */
  async orderScopeViolations(dir: string, base: string, head: string, allowed: string[]) {
    if (!fullOrderSha(base) || !fullOrderSha(head)) throw new DaemonHttpError(409, 'ORDER_HEAD_CHANGED', 'Use full commit IDs.');
    const log = await this.gitRead(dir, ['log', '-m', '--format=', '--name-only', '-z', '--no-renames',
      '--no-ext-diff', '--no-textconv', '--full-history', base + '..' + head, '--']);
    const names = log.stdout.split('\0').filter(Boolean);
    if (log.exitCode || !log.stdout.endsWith('\0') || log.stdout.includes('\ufffd') || !names.length ||
        names.some(path => !validOrderPath(path))) {
      throw new DaemonHttpError(409, 'ORDER_SCOPE_UNVERIFIABLE', 'Cannot verify the candidate history.');
    }
    const scope = new Set(allowed);
    return [...new Set(names.filter(path => !scope.has(path)))].slice(0, 100);
  }

  /** Resolve a read-only selection without creating, checking out or repairing a branch. */
  async taskReadDirectory(workspace: WorkspaceConfig, taskId: string): Promise<string> {
    const task = this.store.getTask(taskId);
    if (!task || task.workspaceId !== workspace.id) {
      throw new DaemonHttpError(404, 'TASK_NOT_FOUND', 'Task not found in this workspace.');
    }
    const { worktreePath, branchName } = task;
    const unavailable = new DaemonHttpError(409, 'WORKTREE_CHANGED', 'The selected task checkout is unavailable.');
    if (!worktreePath || !isAbsolute(worktreePath) || !branchName ||
        task.archived || task.status === 'done' || task.mergedSha || isExternalPrTask(task)) throw unavailable;
    try {
      const root = realpathSync.native(worktreePath);
      const [repoGit, checkoutGit] = await Promise.all([
        this.absoluteGitPath(workspace.repoPath, '--git-common-dir'),
        this.absoluteGitPath(root, '--git-common-dir'),
        this.assertCheckout(workspace.repoPath, root, branchName),
      ]);
      const current = this.store.getTask(taskId);
      if (repoGit !== checkoutGit || current?.workspaceId !== workspace.id || current.archived ||
          current.status === 'done' || current.mergedSha || current.worktreePath !== worktreePath ||
          current.branchName !== branchName || isExternalPrTask(current)) throw unavailable;
      return root;
    } catch {
      throw unavailable;
    }
  }

  /**
   * Executes optional workspace `verifyCommands` inside the task's checkout (or matching
   * monorepo subdirectory when `cmd.cwdScope === 'workspace'`) with
   * cross-platform process-tree timeout termination and binds the result to `headSha`.
   */
  async verifyTask(
    workspace: WorkspaceConfig,
    task: Task,
    order?: { headSha: string; output: Map<string, string>; checkIds: Set<string> },
  ): Promise<{ result: VerifyRunResult; task: Task }> {
    const defaultCwd = task.worktreePath || resolve(workspace.repoPath);
    if (task.worktreePath && task.branchName) await this.assertCheckout(workspace.repoPath, defaultCwd, task.branchName);

    if (!(await this.isGitRepo(defaultCwd))) {
      throw new DaemonHttpError(
        400,
        'NOT_A_GIT_REPO',
        `Directory is not a Git repository: ${defaultCwd}`,
      );
    }

    const adaptiveMode = (workspace.reviewMode ?? 'single') === 'adaptive';
    const headSha = await this.getHeadSha(defaultCwd);
    if (order && headSha !== order.headSha) throw new DaemonHttpError(409, 'ORDER_HEAD_CHANGED', 'The order candidate changed before verification.');
    const branch = await this.getCurrentBranch(defaultCwd);
    const policyHash = verificationPolicy(workspace);
    const checkCheckout = async () => {
      if ((task.branchName && branch !== task.branchName) || (await this.getCurrentBranch(defaultCwd)) !== branch ||
          (await this.getHeadSha(defaultCwd)) !== headSha) {
        throw new DaemonHttpError(409, 'WORKTREE_CHANGED', 'Restore the task checkout of ' + (task.branchName ?? branch) + ' and verify again.');
      }
      if (await this.hasWorkingTreeChanges(defaultCwd)) {
        throw new DaemonHttpError(409, 'WORKTREE_DIRTY', 'Commit or stash changes before verifying the task.');
      }
    };
    await checkCheckout();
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
      const capture = order?.checkIds.has(cmd.id);
      if (order) await checkCheckout();
      const run = await runShellCommand(cmd.command, { cwd: stepCwd, timeoutMs,
        ...(capture ? { detectStdoutTruncation: true } : {}) });
      if (order && capture && !run.timedOut && !run.stdoutTruncated) order.output.set(cmd.id, run.stdout);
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

    await checkCheckout();
    const latest = this.store.getWorkspace(workspace.id);
    const current = this.store.getTask(task.id);
    if (!latest || !current || current.branchName !== task.branchName || current.worktreePath !== task.worktreePath ||
        verificationPolicy(latest) !== policyHash) {
      throw new DaemonHttpError(409, 'VERIFICATION_CHANGED', 'Task checkout or checks changed. Verify again.');
    }
    if (
      steps.length === 0 &&
      task.lastVerifyResult &&
      reviewVerdictMatchesHead(task.lastVerifyResult.headSha, headSha) &&
      task.lastVerifyResult.passed === false &&
      (task.lastVerifyResult.steps?.length ?? 0) > 0
    ) {
      // A 0-step empty verification must not launder a same-SHA failure record.
      const preservedTask = this.store.getTask(task.id) ?? task;
      preservedTask.currentHeadSha = headSha;
      return { result: task.lastVerifyResult, task: preservedTask };
    }
    const finishedAt = new Date().toISOString();
    const stepsPassed = steps.every(
      (step, index) => step.passed || workspace.verifyCommands[index]?.optional === true,
    );
    let pendingFailureIds: string[] = [];
    let nextMetadata: Record<string, unknown> | undefined;
    const priorState = getVerificationFailureState(current.metadata);
    let priorIds: string[] = [];
    if (priorState && priorState.headSha === headSha) {
      priorIds = priorState.commandIds;
    } else {
      // Compatibility fallback for pre-tracking same-SHA failure receipts.
      const lastFailure = current.lastVerifyResult;
      if (
        lastFailure &&
        lastFailure.passed === false &&
        reviewVerdictMatchesHead(lastFailure.headSha, headSha)
      ) {
        for (const step of lastFailure.steps ?? []) {
          if (step.passed) continue;
          const currentCommand = workspace.verifyCommands.find((command) => command.id === step.commandId);
          if (currentCommand?.optional !== true) priorIds.push(step.commandId);
        }
      }
    }
    const pendingIds = new Set(priorIds);
    const currentCommandIds = new Set(workspace.verifyCommands.map((command) => command.id));
    for (const step of steps) {
      if (step.passed && currentCommandIds.has(step.commandId)) {
        pendingIds.delete(step.commandId);
      }
    }
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      const command = workspace.verifyCommands[index];
      if (step && !step.passed && command && command.optional !== true) {
        pendingIds.add(command.id);
      }
    }
    pendingFailureIds = [...pendingIds];
    // Fixed-mode verification keeps its original overallPassed contract, but still records
    // mandatory failure ids so a later switch to adaptive cannot launder the same-SHA failure.
    if (adaptiveMode || pendingFailureIds.length > 0 || priorState !== undefined) {
      nextMetadata = {
        ...(current.metadata ?? {}),
        verificationFailures: { headSha, commandIds: pendingFailureIds },
      };
    }
    const overallPassed = adaptiveMode
      ? steps.length > 0 && stepsPassed && pendingFailureIds.length === 0
      : stepsPassed;

    const result: VerifyRunResult = {
      id: newId('ver'),
      taskId: task.id,
      headSha,
      policyHash,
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
          verifiedSha: overallPassed && steps.length > 0 ? headSha : null,
          lastVerifyResult: result,
          ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
        },
        'daemon',
      ) ?? task;
    updatedTask.currentHeadSha = headSha;

    this.store.addTaskEvent({
      taskId: task.id,
      workspaceId: workspace.id,
      type: overallPassed ? 'verify_passed' : 'verify_failed',
      actor: 'daemon',
      summary: overallPassed
        ? steps.length === 0
          ? `Verification passed (no verify commands configured) at ${headSha.slice(0, 8)}`
          : `Verification passed (${steps.length}/${steps.length} checks) at ${headSha.slice(0, 8)}`
        : steps.length === 0
          ? `Verification not configured (no verify commands) at ${headSha.slice(0, 8)}`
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
        title: steps.length === 0
          ? `Verification not configured: ${task.title}`
          : pendingFailureIds.length > 0 && !failedNames
            ? `Verification pending re-check: ${task.title}`
            : `Verification failed: ${task.title}`,
        message: steps.length === 0
          ? `No verify commands are configured at SHA ${headSha.slice(0, 8)}; this run is not passing evidence.`
          : pendingFailureIds.length > 0 && !failedNames
            ? `Previously failed command(s) ${pendingFailureIds.join(', ')} have not passed again at SHA ${headSha.slice(0, 8)}.`
            : `Failed steps (${failedNames || 'unknown'}) at SHA ${headSha.slice(0, 8)}.`,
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
    const targetBranch = workspace.defaultBranch;
    const sourceBranch = task.branchName || (await this.getCurrentBranch(worktreePath));

    return { repoPath, worktreePath, sourceBranch, targetBranch };
  }

  private readMergeHeads(
    { repoPath, worktreePath, sourceBranch, targetBranch }: MergeBranches,
  ): Promise<[headSha: string, targetSha: string]> {
    const sourceHead = sourceBranch === 'HEAD' ? this.getHeadSha(worktreePath) : this.getHeadSha(repoPath, 'refs/heads/' + sourceBranch);
    const targetHead = sourceBranch === targetBranch ? sourceHead : this.getHeadSha(repoPath, 'refs/heads/' + targetBranch);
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

  /** Resolve the current candidate HEAD and target branch tip for an Advisor decision snapshot. */
  async resolveTaskDecisionHeads(
    workspace: WorkspaceConfig,
    task: Task,
  ): Promise<{ headSha?: string; targetBranch?: string; targetSha?: string }> {
    try {
      const branches = await this.resolveMergeBranches(workspace, task);
      const [headSha, targetSha] = await this.readMergeHeads(branches);
      return {
        ...(normalizeFullGitSha(headSha) ? { headSha: normalizeFullGitSha(headSha) } : {}),
        targetBranch: branches.targetBranch,
        ...(normalizeFullGitSha(targetSha) ? { targetSha: normalizeFullGitSha(targetSha) } : {}),
      };
    } catch {
      return {};
    }
  }

  /**
   * Shared adaptive merge gate used by preview and real merge paths.
   * Fixed review modes keep their legacy behavior unchanged.
   */
  evaluateAdaptiveMergeGate(
    workspace: WorkspaceConfig,
    task: Task,
    headSha: string,
    targetBranch?: string,
    targetSha?: string,
  ): AdaptiveMergeGateEvaluation {
    const mode = workspace.reviewMode ?? 'single';
    const base: AdaptiveMergeGateEvaluation = {
      adaptive: mode === 'adaptive',
      reviewMode: mode,
      decisionMatchesHead: false,
      requiredReviewCount: 0,
      approvedReviewerCount: 0,
      reviewRequired: false,
      reviewWaived: false,
      reviewSatisfied: false,
      verificationRequired: false,
      verificationWaived: false,
      verificationSatisfied: false,
      blockers: [],
    };
    const feedbackBlockers = evaluateUserFeedbackGate(task, headSha);
    base.blockers = [...feedbackBlockers];
    if (mode !== 'adaptive') return base;

    const normalizedHead = normalizeFullGitSha(headSha);
    const blockers = base.blockers;
    const add = (code: string, message: string) => blockers.push({ code, message });
    const requirements = getTaskWorkflowRequirements(task);

    if (!task.reviewedSha || normalizedHead !== task.reviewedSha) {
      // Informational only; adaptive gate relies on decision + current verdicts.
    }

    const decision = getTaskReviewDecision(task);
    if (!decision) {
      base.reviewRequired = requirements.requireReview;
      base.verificationRequired = requirements.requireVerification || workspace.verifyCommands.length > 0;
      add('REVIEW_DECISION_MISSING', 'No Advisor review/verification decision is recorded for this task.');
      if (requirements.requireVerification) {
        add('VERIFICATION_REQUIRED', 'Task requires verification but no verification evidence is recorded.');
      }
      return base;
    }

    base.decision = decision;
    base.decisionMatchesHead = Boolean(normalizedHead && decision.headSha === normalizedHead);
    base.reviewScope = decision.scope;
    if (!base.decisionMatchesHead) {
      add(
        'REVIEW_DECISION_STALE',
        `Advisor decision is bound to ${decision.headSha.slice(0, 8)} but current HEAD is ${headSha.slice(0, 8)}. Record a new decision for the current candidate.`,
      );
    }
    let decisionBindingValid = base.decisionMatchesHead;
    if (!decision.targetBranch || !decision.targetSha) {
      decisionBindingValid = false;
      add(
        'TARGET_SNAPSHOT_MISSING',
        'Advisor decision is missing its target branch/SHA snapshot. Re-record the decision for the current candidate and target.',
      );
    } else if (
      !targetBranch ||
      !targetSha ||
      decision.targetBranch !== targetBranch ||
      decision.targetSha !== targetSha
    ) {
      decisionBindingValid = false;
      add('TARGET_CHANGED', 'Merge target moved after the Advisor decision. Refresh the preview and record a decision for the new target state.');
    }

    const reviewPanes = workspace.panes.filter((pane) => pane.role === 'review');
    const activePaneIds = new Set(workspace.panes.map((pane) => pane.id));
    const latestByReviewer = new Map<string, NonNullable<Task['reviewVerdicts']>[number]>();
    for (const vote of task.reviewVerdicts ?? []) {
      if (!reviewVerdictMatchesHead(vote.headSha, headSha)) continue;
      if (!activePaneIds.has(vote.reviewerPaneId)) continue;
      const prior = latestByReviewer.get(vote.reviewerPaneId);
      if (!prior || prior.createdAt <= vote.createdAt) latestByReviewer.set(vote.reviewerPaneId, vote);
    }
    const approvedReviewers = new Set<string>();
    let blockingEntries = [...latestByReviewer.entries()].filter(([, vote]) => vote.decision !== 'approved');
    for (const [reviewerPaneId, vote] of latestByReviewer) {
      if (vote.decision === 'approved') approvedReviewers.add(reviewerPaneId);
    }
    base.approvedReviewerCount = reviewPanes.filter((pane) => approvedReviewers.has(pane.id)).length;
    const adjudicatedThreshold =
      decision.scope === 'dual' ? 2 : decision.scope === 'single' ? 1 : 0;
    if (
      base.decisionMatchesHead &&
      decision.adjudication?.trim() &&
      base.approvedReviewerCount >= adjudicatedThreshold
    ) {
      const decisionTime = Date.parse(decision.recordedAt);
      blockingEntries = blockingEntries.filter(([, vote]) => {
        const voteTime = Date.parse(vote.createdAt);
        // Conservative: unparseable timestamps remain blocking.
        if (Number.isNaN(decisionTime) || Number.isNaN(voteTime)) return true;
        return voteTime > decisionTime;
      });
    }
    const blockingPanels = new Set(blockingEntries.map(([reviewerPaneId]) => reviewerPaneId));

    if (decision.scope === 'direct') {
      base.reviewRequired = requirements.requireReview;
      if (requirements.requireReview) {
        add('REVIEW_CONSTRAINT_VIOLATION', 'Task requires review; a direct acceptance decision cannot waive required review.');
      } else {
        base.reviewWaived = true;
        base.reviewSatisfied = true;
      }
      base.requiredReviewCount = 0;
    } else {
      base.reviewRequired = true;
      base.requiredReviewCount = decision.scope === 'dual' ? 2 : 1;
      if (decision.scope === 'dual' && reviewPanes.length < 2) {
        add('REVIEW_PANES_UNAVAILABLE', 'Dual review requires at least two Review panes in the workspace.');
      } else if (reviewPanes.length === 0) {
        add('REVIEW_PANES_UNAVAILABLE', 'The selected review scope requires a Review pane.');
      } else if (base.approvedReviewerCount < base.requiredReviewCount) {
        add(
          'REVIEW_REQUIRED',
          `Review scope "${decision.scope}" requires ${base.requiredReviewCount} current-HEAD approval(s); received ${base.approvedReviewerCount}.`,
        );
      }
      base.reviewSatisfied =
        !blockers.some((b) => b.code.startsWith('REVIEW_')) &&
        base.approvedReviewerCount >= base.requiredReviewCount;
    }
    if (blockingPanels.size > 0) {
      add(
        'BLOCKING_REVIEW_VERDICT',
        `Unresolved blocking review verdict(s) exist for current HEAD: ${[...blockingPanels].join(', ')}.`,
      );
      base.reviewSatisfied = false;
    }
    if (
      task.metadata?.escalatedToAdvisor === true ||
      task.metadata?.needsHumanReview === true ||
      task.metadata?.reviewCapExceeded === true
    ) {
      add(
        'ESCALATION_UNRESOLVED',
        'Task has an unresolved escalation or review-round cap requiring explicit resolution.',
      );
    }

    const verificationCommandsConfigured = workspace.verifyCommands.length > 0;
    const result = task.lastVerifyResult;
    const currentVerificationResult = Boolean(result && reviewVerdictMatchesHead(result.headSha, headSha));
    const currentVerificationFailed = Boolean(
      currentVerificationResult &&
      result &&
      result.passed === false &&
      (result.steps?.length ?? 0) > 0,
    );
    const pendingFailedCommandIds = getPendingVerificationFailureCommandIds(task.metadata, headSha);
    const verificationFailurePending = currentVerificationFailed || pendingFailedCommandIds.length > 0;
    const addCurrentFailureBlocker = () => add(
      'VERIFICATION_FAILED',
      pendingFailedCommandIds.length > 0
        ? `Required verification command(s) failed on this HEAD and have not passed again: ${pendingFailedCommandIds.join(', ')}. Re-run the same command id(s) successfully on this SHA or move to a new commit.`
        : 'A verification run on this HEAD failed; 0-step checks or a not-required decision cannot clear it. Re-verify with non-empty checks on this SHA or move to a new commit.',
    );
    if (decision.verification === 'not_required') {
      if (requirements.requireVerification) {
        base.verificationRequired = true;
        add('VERIFICATION_CONSTRAINT_VIOLATION', 'Task requires verification; a not-required decision cannot waive it.');
      } else if (verificationCommandsConfigured) {
        base.verificationRequired = true;
        add('VERIFICATION_CONSTRAINT_VIOLATION', 'Workspace verification commands are configured; a not-required decision cannot waive them.');
      }
      if (verificationFailurePending) {
        base.verificationRequired = true;
        addCurrentFailureBlocker();
      } else if (!requirements.requireVerification && !verificationCommandsConfigured) {
        base.verificationRequired = false;
        base.verificationWaived = true;
        base.verificationSatisfied = true;
      }
    } else {
      base.verificationRequired = true;
      if (verificationFailurePending) {
        addCurrentFailureBlocker();
      } else if (!verificationCommandsConfigured) {
        add('VERIFICATION_CONFIG_MISSING', 'Verification is required but the workspace has no verifyCommands; empty checks are not passing evidence.');
      } else if (!result) {
        add('VERIFICATION_REQUIRED', 'Verification is required for the current candidate HEAD.');
      } else if (!currentVerificationResult) {
        add('VERIFICATION_STALE', 'Verification evidence is bound to an older SHA; re-verify the current candidate.');
      } else if (task.verifiedSha !== normalizedHead) {
        add('VERIFICATION_REQUIRED', 'Verification is required for the current candidate HEAD.');
      } else if (!result.steps || result.steps.length === 0) {
        add('VERIFICATION_CONFIG_MISSING', 'Verification produced no executable steps; empty checks are not passing evidence.');
      } else if (result.policyHash !== verificationPolicy(workspace)) {
        add('VERIFICATION_POLICY_CHANGED', 'Workspace verification policy changed after the last verification run.');
      } else {
        base.verificationSatisfied = true;
      }
    }

    if (!decisionBindingValid) {
      base.reviewWaived = false;
      base.reviewSatisfied = false;
      base.verificationWaived = false;
      base.verificationSatisfied = false;
    }
    return base;
  }

  async getMergePreview(workspace: WorkspaceConfig, task: Task): Promise<MergePreview> {
    const pending = await this.pendingMerge(task.id);
    if (pending) {
      const { repoPath, worktreePath, sourceBranch, result } = pending;
      const mainChanges = this.hasWorkingTreeChanges(repoPath);
      const [verified, hasMainRepoChanges, hasWorktreeChanges] = await Promise.all([
        this.verifyPendingMergeFinalization(workspace, task, pending),
        mainChanges,
        worktreePath === repoPath ? mainChanges : !result.worktreeCleaned && this.hasWorkingTreeChanges(worktreePath),
      ]);
      if (!verified) {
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
        shaMatchesVerification: verifiedAt(workspace, verified.task, headSha),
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
    const latestWorkspace = this.store.getWorkspace(workspace.id) ?? workspace;
    const shaMatchesVerification = verifiedAt(latestWorkspace, task, headSha);
    const shaMatchesReview = Boolean(task.reviewedSha && task.reviewedSha === headSha);
    const adaptiveGate = this.evaluateAdaptiveMergeGate(latestWorkspace, task, headSha, targetBranch, targetSha);
    const feedbackBlockers = evaluateUserFeedbackGate(task, headSha);
    // Adaptive gate already embeds feedback blockers; fixed mode carries them in adaptiveGate.blockers too.
    const externalChecks = orderBlockers(this.store, latestWorkspace, task, headSha, targetSha, verificationPolicy(latestWorkspace));
    const combinedBlockers = [...adaptiveGate.blockers, ...externalChecks.map(code => ({
      code, message: 'The work order requires current acceptance evidence (' + code + ').',
    }))];
    const verificationSatisfied = adaptiveGate.adaptive
      ? adaptiveGate.verificationSatisfied
      : verificationOptional || shaMatchesVerification;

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
    for (const blocker of combinedBlockers) {
      warnings.push(blocker.message);
    }
    if (!adaptiveGate.adaptive) {
      if (!verificationOptional && !shaMatchesVerification) {
        warnings.push('Current HEAD SHA has not passed workspace verification.');
      }
      if (!shaMatchesReview) {
        warnings.push('Current HEAD SHA does not have a matching review approval.');
      }
    }
    if (conflictFiles.length > 0) {
      warnings.push(`Potential merge conflicts in: ${conflictFiles.join(', ')}`);
    }
    if (conflictCheckIndeterminate) {
      warnings.push(
        `Merge conflict pre-check is indeterminate (Git >= 2.38 required for merge-tree --write-tree): ${conflictCheckError ?? 'unknown error'}. Review diff carefully before merging.`,
      );
    }

    const baseMergeable =
      sourceBranch !== targetBranch &&
      aheadCount > 0 &&
      !hasWorktreeChanges &&
      !hasMainRepoChanges &&
      conflictFiles.length === 0;
    const canMerge = baseMergeable && externalChecks.length === 0 && (
      adaptiveGate.adaptive
        ? combinedBlockers.length === 0
        : verificationSatisfied && feedbackBlockers.length === 0
    );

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
      reviewMode: adaptiveGate.reviewMode,
      reviewDecision: adaptiveGate.decision ?? null,
      decisionMatchesHead: adaptiveGate.decisionMatchesHead,
      reviewScope: adaptiveGate.reviewScope,
      requiredReviewCount: adaptiveGate.requiredReviewCount,
      approvedReviewerCount: adaptiveGate.approvedReviewerCount,
      reviewRequired: adaptiveGate.reviewRequired,
      reviewWaived: adaptiveGate.reviewWaived,
      reviewSatisfied: adaptiveGate.reviewSatisfied,
      verificationRequired: adaptiveGate.verificationRequired,
      verificationWaived: adaptiveGate.verificationWaived,
      verificationSatisfied: adaptiveGate.verificationSatisfied,
      mergeBlockers: combinedBlockers,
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
      this.executeMergeTask(this.store.getWorkspace(workspace.id) ?? workspace, task, req, actorCtx),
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

    const pending = await this.pendingMerge(currentTask.id);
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

    const [[actualHeadSha, targetBefore], originalBranch] = await Promise.all([
      this.readMergeHeads({ repoPath, worktreePath, sourceBranch, targetBranch }),
      this.getCurrentBranch(repoPath),
    ]);
    if ((req.expectedTargetBranch !== undefined && req.expectedTargetBranch !== targetBranch) ||
        (req.expectedTargetSha !== undefined && req.expectedTargetSha.toLowerCase() !== targetBefore)) {
      throw new DaemonHttpError(409, 'TARGET_CHANGED', 'Merge target changed. Refresh the preview.');
    }
    if (worktreePath !== repoPath) {
      await this.assertCheckout(repoPath, worktreePath, sourceBranch);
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
    const checkOrder = (ws: WorkspaceConfig, current: Task) => {
      if (!orderId(current)) return;
      const blockers = orderBlockers(this.store, ws, current, actualHeadSha, targetBefore, verificationPolicy(ws));
      if (blockers.length) throw new DaemonHttpError(409, 'ORDER_NOT_ACCEPTED',
        'Verify this work order on the current candidate before merging.', { blockers });
    };
    checkOrder(workspace, task);

    const initialFeedbackBlockers = evaluateUserFeedbackGate(task, actualHeadSha);
    if (initialFeedbackBlockers.length > 0) {
      const first = initialFeedbackBlockers[0]!;
      throw new DaemonHttpError(409, first.code, first.message, {
        headSha: actualHeadSha,
        targetSha: targetBefore,
        blockers: initialFeedbackBlockers,
      });
    }
    const initialAdaptiveGate = this.evaluateAdaptiveMergeGate(workspace, task, actualHeadSha, targetBranch, targetBefore);
    if (initialAdaptiveGate.adaptive && initialAdaptiveGate.blockers.length > 0) {
      const first = initialAdaptiveGate.blockers[0]!;
      throw new DaemonHttpError(409, first.code, first.message, {
        headSha: actualHeadSha,
        targetSha: targetBefore,
        blockers: initialAdaptiveGate.blockers,
        decision: initialAdaptiveGate.decision ?? null,
        reviewScope: initialAdaptiveGate.reviewScope,
        requiredReviewCount: initialAdaptiveGate.requiredReviewCount,
        approvedReviewerCount: initialAdaptiveGate.approvedReviewerCount,
        verificationRequired: initialAdaptiveGate.verificationRequired,
        verificationWaived: initialAdaptiveGate.verificationWaived,
      });
    }

    const allowUnverified = req.allowUnverified === true || req.allowUnverifiedSha === true;
    if (
      !initialAdaptiveGate.adaptive &&
      workspace.verifyCommands.length > 0 &&
      !allowUnverified &&
      !verifiedAt(workspace, task, actualHeadSha)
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

    const gitDir = await this.absoluteGitPath(repoPath, '--git-dir');
    this.assertNoMergeInProgress(gitDir);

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
              targetBefore,
              actualHeadSha,
            ),
          });

    const managedId = orderId(task);
    const reviewedTree = managedId ? this.store.getOrder(managedId)?.current.treeSha : undefined;
    if (managedId && (!fullOrderSha(reviewedTree) ||
        reviewedTree !== await this.getHeadSha(repoPath, actualHeadSha + '^{tree}'))) {
      throw new DaemonHttpError(409, 'MERGE_TREE_CHANGED', 'The reviewed tree could not be confirmed. Target left unchanged.');
    }
    const mergedSha = await this.buildMerge(repoPath, strategy, targetBefore, actualHeadSha, commitMessage, reviewedTree);
    const completed: CompletedGitMerge = {
      repoPath, worktreePath, sourceBranch, targetBefore, applied: false,
      cleanupRequested: Boolean(req.cleanupWorktree && worktreePath !== repoPath),
      taskBranchName: task.branchName, taskWorktreePath: task.worktreePath,
      result: {
        ok: true, taskId: task.id, mergedSha, headSha: actualHeadSha, targetBranch, strategy,
        pushed: false, worktreeCleaned: false, mergedBy: actor,
        ...(actorPaneId ? { mergedByPaneId: actorPaneId } : {}), mergedAt: new Date().toISOString(),
      },
    };
    const targetRef = 'refs/heads/' + targetBranch;
    const checkPolicy = () => {
      const latest = this.store.getWorkspace(workspace.id);
      const current = this.store.getTask(task.id);
      const latestReviewMode = latest?.reviewMode ?? 'single';
      const initialReviewMode = workspace.reviewMode ?? 'single';
      const reviewModeChanged = latestReviewMode !== initialReviewMode;
      const latestAdaptiveBlocked = Boolean(
        latest &&
        current &&
        latestReviewMode === 'adaptive' &&
        this.evaluateAdaptiveMergeGate(latest, current, actualHeadSha, targetBranch, targetBefore).blockers.length > 0,
      );
      const adaptiveDecisionChanged = Boolean(
        latest &&
        current &&
        latestReviewMode === 'adaptive' &&
        initialAdaptiveGate.adaptive &&
        getTaskReviewDecision(current)?.recordedAt !== getTaskReviewDecision(task)?.recordedAt,
      );
      const feedbackBlocked = Boolean(current && evaluateUserFeedbackGate(current, actualHeadSha).length > 0);
      if (!latest || !current || latest.defaultBranch !== targetBranch || latest.repoPath !== workspace.repoPath ||
          latest.mergeAuthority !== workspace.mergeAuthority || current.workspaceId !== workspace.id ||
          current.branchName !== task.branchName || current.worktreePath !== task.worktreePath ||
          reviewModeChanged || latestAdaptiveBlocked || adaptiveDecisionChanged || feedbackBlocked ||
          (!initialAdaptiveGate.adaptive && !allowUnverified && latest.verifyCommands.length && !verifiedAt(latest, current, actualHeadSha))) {
        throw new DaemonHttpError(409, 'MERGE_POLICY_CHANGED', 'Task, merge authority or required checks changed. Refresh the preview.');
      }
      // Capture what was true at publication. A later policy edit, a new
      // target commit or a removed source branch cannot reconstruct it.
      checkOrder(latest, current);
      completed.checks = {
        verification: verifiedAt(latest, current, actualHeadSha) ? 'passed'
          : initialAdaptiveGate.verificationWaived ? 'waived'
          : !latest.verifyCommands.length ? 'not_configured'
          : allowUnverified ? 'skipped' : 'unrecorded',
        review: initialAdaptiveGate.reviewWaived ? 'waived'
          : (initialAdaptiveGate.adaptive ? initialAdaptiveGate.reviewSatisfied : current.reviewedSha === actualHeadSha)
            ? 'approved' : 'unrecorded',
        requirements: getTaskUserFeedback(current).filter(entry => entry.kind === 'requirement').length,
        ...(reviewedTree ? { treeSha: reviewedTree } : {}),
      };
      this.assertNoMergeInProgress(gitDir);
    };
    const currentBranch = await this.getCurrentBranch(repoPath);
    if (currentBranch !== originalBranch) {
      throw new DaemonHttpError(409, 'TARGET_CHANGED', 'The repository switched branches during merge. Refresh the preview.');
    }
    checkPolicy();
    if (sourceBranch === 'HEAD') {
      const detachedSource = await this.getHeadSha(worktreePath);
      if (!detachedSource || detachedSource !== actualHeadSha) {
        throw new DaemonHttpError(
          409,
          'SOURCE_BRANCH_CHANGED',
          `Detached source HEAD moved from ${actualHeadSha} to ${detachedSource || 'missing'} before publication. Refresh the preview.`,
          { expectedHeadSha: actualHeadSha, actualHeadSha: detachedSource || null },
        );
      }
    }
    if (currentBranch !== targetBranch) {
      const checkout = await this.git(repoPath, ['checkout', '--no-overwrite-ignore', targetBranch, '--']);
      if (checkout.exitCode !== 0) throw new DaemonHttpError(409, 'CHECKOUT_FAILED', checkout.stderr.trim());
    }
    if (worktreePath !== repoPath) await this.assertCheckout(repoPath, worktreePath, sourceBranch);
    const [branch, target, dirty] = await Promise.all([
      this.getCurrentBranch(repoPath), this.getHeadSha(repoPath, targetRef), this.hasWorkingTreeChanges(repoPath),
    ]);
    if (branch !== targetBranch || target !== targetBefore || dirty) {
      throw new DaemonHttpError(409, 'TARGET_CHANGED', 'Target checkout changed. Local changes were preserved. Refresh the preview.');
    }
    checkPolicy();
    const sourceRef = 'refs/heads/' + sourceBranch;
    const assertSourceHeadUnchanged = async () => {
      // A detached HEAD has no branch ref and is intentionally replaced when switching to target.
      if (sourceBranch === 'HEAD') return;
      const liveSource = await this.getHeadSha(repoPath, sourceRef);
      if (!liveSource || liveSource !== actualHeadSha) {
        throw new DaemonHttpError(
          409,
          'SOURCE_BRANCH_CHANGED',
          `Source branch ${sourceBranch} HEAD moved from ${actualHeadSha} to ${liveSource || 'missing'} before publication. Refresh the preview.`,
          { expectedHeadSha: actualHeadSha, actualHeadSha: liveSource || null },
        );
      }
    };
    await assertSourceHeadUnchanged();
    // read-tree can silently overwrite ignored files. Check additions against the disk, not status.
    // Publish only to the pinned ref, using Git's expected-old-value lock.
    let stagedMerge = false;
    try {
      const [root, additions] = await Promise.all([
        this.absoluteGitPath(repoPath, '--show-toplevel'),
        this.git(repoPath, ['diff', '--no-renames', '--name-only', '--diff-filter=A', '-z', targetBefore, mergedSha, '--']),
      ]);
      if (additions.exitCode !== 0) throw new Error('Cannot check for ignored file collisions.');
      for (const added of additions.stdout.split('\0')) {
        if (added && lstatSync(join(root, added), { throwIfNoEntry: false })) throw new Error('Local file exists: ' + added);
      }
      const [liveBranch, liveTarget] = await Promise.all([this.getCurrentBranch(repoPath), this.getHeadSha(repoPath, targetRef)]);
      if (liveBranch !== targetBranch || liveTarget !== targetBefore) throw new Error('Target checkout changed. Refresh the preview.');
      checkPolicy();
      await assertSourceHeadUnchanged();
      // Journal the checked-out path while symlink parents are still available for recovery.
      if (completed.cleanupRequested) completed.worktreePath = realpathOrResolve(worktreePath);
      this.store.saveOperation('merge:' + task.id, completed);
      const update = await this.git(repoPath, ['read-tree', '-m', '-u', targetBefore, mergedSha]);
      if (update.exitCode !== 0) throw new Error(update.stderr.trim() || update.stdout.trim());
      stagedMerge = true;
      if (await this.getCurrentBranch(repoPath) !== targetBranch) throw new Error('Checked-out branch changed.');
      checkPolicy();
      await assertSourceHeadUnchanged();
      checkPolicy();
      const publish = await this.git(repoPath, ['update-ref', '-m', '24hours ' + strategy, targetRef, mergedSha, targetBefore]);
      if (publish.exitCode !== 0) throw new Error(publish.stderr.trim());
      const [head, ref, index] = await Promise.all([
        this.getHeadSha(repoPath), this.getHeadSha(repoPath, targetRef), this.git(repoPath, ['diff', '--cached', '--quiet', mergedSha, '--']),
      ]);
      if (ref !== mergedSha || head !== mergedSha || index.exitCode !== 0) throw new Error('Target or index changed during publication.');
      this.assertNoMergeInProgress(gitDir);
    } catch (error) {
      if (
        error instanceof DaemonHttpError &&
        (error.code === 'SOURCE_BRANCH_CHANGED' || error.code === 'MERGE_POLICY_CHANGED')
      ) {
        if (stagedMerge) {
          const restore = await this.git(repoPath, ['read-tree', '-m', '-u', mergedSha, targetBefore]);
          this.store.saveOperation('merge:' + task.id, null);
          if (restore.exitCode !== 0) {
            throw new DaemonHttpError(
              409,
              'MERGE_FAILED',
              `Late merge rollback failed: ${restore.stderr.trim() || restore.stdout.trim()}`,
            );
          }
        }
        throw error;
      }
      const [head, status] = await Promise.all([this.git(repoPath, ['rev-parse', 'HEAD']), this.git(repoPath, ['status', '--porcelain'])]);
      throw new DaemonHttpError(409, 'MERGE_FAILED', String(error) + ' HEAD ' + head.stdout.trim() +
        '. Index and checkout preserved. ' + (status.stdout || status.stderr || 'Clean.'));
    }
    completed.applied = true;
    this.store.saveOperation('merge:' + task.id, completed);
    return this.finishMerge(workspace, task, completed);
  }

  private assertNoMergeInProgress(gitDir: string): void {
    for (const marker of ['MERGE_HEAD', 'SQUASH_MSG', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
      if (existsSync(join(gitDir, marker))) {
        throw new DaemonHttpError(409, 'MERGE_IN_PROGRESS', 'Resolve the existing Git operation first. Preserved ' + marker);
      }
    }
  }

  private async buildMerge(repo: string, strategy: MergeStrategy, base: string, head: string, message: string, reviewedTree?: string): Promise<string> {
    if (base === head || (await this.git(repo, ['merge-base', '--is-ancestor', head, base])).exitCode === 0) {
      throw new DaemonHttpError(409, 'MERGE_FAILED', 'No new commits to merge.');
    }
    if (strategy === 'ff-only') {
      const ancestor = await this.git(repo, ['merge-base', '--is-ancestor', base, head]);
      if (ancestor.exitCode !== 0) throw new DaemonHttpError(409, 'MERGE_FAILED', 'Fast-forward unavailable. Target HEAD, index and working tree unchanged.');
      return head;
    }
    const path = mkdtempSync(join(tmpdir(), '24h-merge-'));
    const add = await this.git(repo, ['worktree', 'add', '--detach', path, base]);
    if (add.exitCode !== 0) {
      if (existsSync(path)) rmdirSync(path);
      throw new DaemonHttpError(409, 'CHECKOUT_FAILED', add.stderr.trim());
    }
    try {
      // A post-checkout hook may have added unrelated files to this new index.
      // Never allow them into a merge, even when Git could apply it cleanly.
      const staged = await this.gitRead(path, ['diff-index', '--cached', '--quiet', '--ignore-submodules=none', base, '--']);
      if (staged.exitCode !== 0) {
        throw new DaemonHttpError(409, 'MERGE_TREE_CHANGED', 'Checkout preparation changed the index. Target left unchanged.');
      }
      const mode = strategy === 'squash' ? '--squash' : '--no-ff';
      const merge = await this.git(path, ['merge', mode, '--no-commit', head]);
      if (merge.exitCode !== 0) throw new DaemonHttpError(409, 'MERGE_CONFLICT', merge.stderr.trim() || merge.stdout.trim());
      const tree = await this.git(path, ['write-tree']);
      if (tree.exitCode !== 0) throw new DaemonHttpError(409, 'MERGE_FAILED', tree.stderr.trim());
      // A scoped order was verified on this exact base. Its integrated files
      // must match the candidate, including paths, modes and deletions.
      if (reviewedTree && tree.stdout.trim() !== reviewedTree) {
        throw new DaemonHttpError(409, 'MERGE_TREE_CHANGED', 'The merge differs from the reviewed files. Target left unchanged.');
      }
      const commit = await this.git(path, ['commit', '-m', message]);
      if (commit.exitCode !== 0) throw new DaemonHttpError(409, 'COMMIT_FAILED', commit.stderr.trim() || commit.stdout.trim());
      const result = await this.git(path, ['show', '-s', '--format=%H %T %P', 'HEAD']);
      const [sha, actualTree, ...parents] = result.stdout.trim().split(' ');
      if (!FULL_GIT_OID.test(sha) || actualTree !== tree.stdout.trim() ||
          parents.join(' ') !== (strategy === 'merge' ? base + ' ' + head : base)) {
        throw new DaemonHttpError(409, 'MERGE_FAILED', 'Unexpected merge tree or parents. Target left unchanged.');
      }
      return sha;
    } finally {
      const removed = await this.git(repo, ['worktree', 'remove', '--force', '--', path]);
      if (removed.exitCode !== 0) throw new DaemonHttpError(409, 'MERGE_FAILED', 'Target unchanged. Temporary worktree retained at ' + path + '. ' + removed.stderr);
    }
  }

  private async pendingMerge(taskId: string): Promise<CompletedGitMerge | undefined> {
    const saved = this.store.loadOperation<CompletedGitMerge>('merge:' + taskId);
    if (!saved) return;
    const { repoPath, targetBefore, worktreePath, result } = saved;
    this.assertNoMergeInProgress(await this.absoluteGitPath(repoPath, '--git-dir'));
    if (!saved.applied && await this.getHeadSha(repoPath, 'refs/heads/' + result.targetBranch) === targetBefore) {
      if (await this.hasWorkingTreeChanges(repoPath)) {
        throw new DaemonHttpError(409, 'MERGE_FINALIZATION_PENDING', 'Target did not advance. Inspect the preserved index and checkout before retrying.');
      }
      this.store.saveOperation('merge:' + taskId, null);
      return;
    }
    if (saved.cleanupRequested && !result.worktreeCleaned && !existsSync(worktreePath)) {
      const registered = await this.listRegisteredWorktrees(repoPath);
      const expected = realpathOrResolve(worktreePath);
      if (registered.some(w => w.path === expected)) {
        throw new DaemonHttpError(409, 'MERGE_FINALIZATION_PENDING', 'Registered worktree unavailable. Restore ' + worktreePath);
      }
      result.worktreeCleaned = true;
    }
    return saved;
  }

  private async finishMerge(workspace: WorkspaceConfig, task: Task, completed: CompletedGitMerge) {
    const { worktreePath, repoPath, sourceBranch, result } = completed;
    if (completed.cleanupRequested && !result.worktreeCleaned) {
      try {
        const path = realpathSync.native(worktreePath);
        if (!task.worktreePath || path !== join(realpathOrResolve(taskWorktreeRoot(workspace)), taskWorktreeDirectoryName(task.id, sourceBranch))) {
          throw new Error('Not a task-owned checkout.');
        }
        const gitDir = await this.absoluteGitPath(path, '--git-dir');
        const check = await this.callbacks.onBeforeWorktreeCleanup?.({ workspaceId: workspace.id, taskId: task.id, worktreePath, repoPath });
        if (check && !check.safeToRemove) throw new Error(check.warning ?? 'Active session.');
        const verify = async () => {
          await this.assertCheckout(repoPath, path, sourceBranch);
          return await this.getHeadSha(path) === result.headSha && !(await this.hasWorkingTreeChanges(path)) &&
            await this.absoluteGitPath(path, '--git-dir') === gitDir;
        };
        const remove = async (begin: () => boolean) => {
          if (!(await verify())) throw new Error('Source checkout changed.');
          const dirs = [path, gitDir, worktreePath];
          const referenced = (candidate: string) => pathDependsOnDirectory(candidate, dirs);
          if (this.store.listWorkspaces().some(w => referenced(w.repoPath)) ||
              Array.from(this.store.attachmentPaths()).some(referenced) || !begin()) throw new Error('Directory still in use.');
          const removed = await this.git(repoPath, ['worktree', 'remove', '--', path]);
          if (removed.exitCode !== 0) throw new Error(removed.stderr.trim() || removed.stdout.trim());
          result.worktreeCleaned = true;
          this.callbacks.shortTmpDirManager?.cleanupTaskTmpDir(workspace.id, task.id);
          const branchRef = 'refs/heads/' + sourceBranch;
          if ((await this.listRegisteredWorktrees(repoPath)).some(w => w.branchRef === branchRef)) throw new Error('Branch checked out elsewhere.');
          const deleted = await this.git(repoPath, ['update-ref', '-d', branchRef, result.headSha]);
          if (deleted.exitCode !== 0) throw new Error(deleted.stderr.trim());
        };
        if (this.callbacks.removalLock) await this.callbacks.removalLock.withWorktreeRemovalLock([path, gitDir], verify, remove);
        else await remove(() => true);
        if (!result.worktreeCleaned) throw new Error('Checkout changed or is still in use.');
      } catch (err) {
        completed.cleanupAlert = {
          title: 'Worktree cleanup deferred: ' + task.title,
          message: (result.worktreeCleaned ? 'Removed worktree. Retained branch ' + sourceBranch : 'Retained ' + worktreePath) + '. ' + String(err),
        };
      }
      this.store.saveOperation('merge:' + task.id, completed);
    }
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
    if (!verified) {
      // Another retry may have committed while the Git checks were in flight.
      const saved = this.store.getTask(task.id);
      if (saved?.status === 'done' && saved.mergedSha === result.mergedSha) return { result, task: saved };
      throw new DaemonHttpError(409, 'MERGE_FINALIZATION_PENDING', 'The completed merge is no longer available to finalize.');
    }
    return this.finishMerge(workspace, verified.task, completed);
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
      workspace.defaultBranch,
      this.git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${result.targetBranch}`]),
      this.git(repoPath, ['rev-parse', '--verify', '--quiet', '--end-of-options', sourceBranch === 'HEAD' ? result.headSha : 'refs/heads/' + sourceBranch]),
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
    if (this.store.loadOperation<CompletedGitMerge>('merge:' + task.id)?.result.mergedSha !== result.mergedSha) return undefined;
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
        this.store.saveOperation('merge:' + taskId, null);
        this.store.addTaskEvent({
          workspaceId,
          taskId,
          type: 'merged',
          actor: mergedBy,
          summary: `Merged ${sourceBranch} (${headSha.slice(0, 8)}) into ${targetBranch} -> ${mergedSha.slice(0, 8)} by ${mergedBy}${mergedByPaneId ? ` (${mergedByPaneId})` : ''} (local only, not pushed)`,
          payload: {
            sourceBranch, targetBranch, headSha, mergedSha, strategy, pushed: result.pushed,
            targetBefore: completed.targetBefore, checks: completed.checks,
            worktreeCleaned, mergedBy, ...(mergedByPaneId ? { mergedByPaneId } : {}),
          },
        });
        const externalId = orderId(previous);
        const order = externalId && this.store.getOrder(externalId);
        if (order && order.workspaceId === workspaceId && order.taskId === taskId) {
          this.store.recordDeliveryFact(order, {
            event: 'merged', headSha,
            proof: mergeAuditProof(this.store, order, previous, headSha, mergedSha, mergedBy),
          });
        }
        const acknowledgedAlerts = this.store.acknowledgeAlertsByTask(workspaceId, taskId, TASK_COMPLETION_ALERT_KINDS);
        const warning = cleanupAlert && this.store.createAlert({
          workspaceId, taskId, kind: 'human_input_needed', severity: 'warning', ...cleanupAlert,
        });
        return { task, acknowledgedAlerts, warning };
      },
    );
    if (!saved) throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${taskId} not found.`);
    if (saved.warning) this.callbacks.onAlertCreated?.(workspaceId, saved.warning);
    for (const alert of saved.acknowledgedAlerts) this.callbacks.onAlertUpdated?.(workspaceId, alert);
    this.callbacks.onTaskMerged?.(workspaceId, saved.task);
    this.callbacks.onBoardUpdated?.(workspaceId, 'task_merged', saved.task);
    return { result, task: saved.task };
  }
}
