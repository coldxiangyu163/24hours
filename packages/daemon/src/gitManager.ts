import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  DEFAULT_VERIFY_TIMEOUT_MS,
  type Alert,
  type MergeDiffFile,
  type MergePreview,
  type MergeResult,
  type MergeStrategy,
  type MergeTaskRequest,
  type Task,
  type VerifyRunResult,
  type VerifyStepResult,
  type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from './errors.js';
import { execFileCapture, newId, runShellCommand, slugify } from './execUtil.js';
import type { DaemonStore } from './store.js';

export interface GitManagerCallbacks {
  onBoardUpdated?: (workspaceId: string, reason: 'task_updated' | 'task_merged', task: Task) => void;
  onAlertCreated?: (workspaceId: string, alert: Alert) => void;
}

export class GitManager {
  private readonly store: DaemonStore;
  private readonly callbacks: GitManagerCallbacks;

  constructor(store: DaemonStore, callbacks: GitManagerCallbacks = {}) {
    this.store = store;
    this.callbacks = callbacks;
  }

  private async git(cwd: string, args: string[], timeoutMs = 30_000) {
    return execFileCapture('git', args, { cwd, timeoutMs });
  }

  async isGitRepo(dir: string): Promise<boolean> {
    if (!existsSync(dir)) return false;
    const res = await this.git(dir, ['rev-parse', '--is-inside-work-tree']);
    return res.exitCode === 0 && res.stdout.trim() === 'true';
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
   * Ensures `.24hours/` is excluded in `.git/info/exclude` (local-only, never modifies `.gitignore`)
   * so worktrees placed under `<repoPath>/.24hours/worktrees/...` never dirty `git status`.
   */
  private async ensureLocalExclude(repoPath: string): Promise<void> {
    const commonDirRes = await this.git(repoPath, ['rev-parse', '--git-common-dir']);
    if (commonDirRes.exitCode !== 0) return;
    const rawCommon = commonDirRes.stdout.trim();
    const commonDir = isAbsolute(rawCommon) ? rawCommon : resolve(repoPath, rawCommon);
    const infoDir = join(commonDir, 'info');
    const excludeFile = join(infoDir, 'exclude');
    try {
      mkdirSync(infoDir, { recursive: true });
      const existing = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : '';
      const lines = existing.split(/\r?\n/).map((l) => l.trim());
      if (!lines.includes('.24hours/') && !lines.includes('.24hours')) {
        const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
        appendFileSync(excludeFile, `${prefix}.24hours/\n`, 'utf8');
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

    if (task.worktreePath && existsSync(task.worktreePath) && (await this.isGitRepo(task.worktreePath))) {
      const branchName = task.branchName || (await this.getCurrentBranch(task.worktreePath));
      return { task, worktreePath: task.worktreePath, branchName };
    }

    const baseBranch = await this.resolveBaseBranch(workspace);
    const branchName = task.branchName || `24h/${slugify(task.title)}-${task.id.slice(-6)}`;

    const worktreeRoot = workspace.worktreeBaseDir
      ? isAbsolute(workspace.worktreeBaseDir)
        ? workspace.worktreeBaseDir
        : resolve(repoPath, workspace.worktreeBaseDir)
      : join(repoPath, '.24hours', 'worktrees');

    if (worktreeRoot.startsWith(join(repoPath, '.24hours'))) {
      await this.ensureLocalExclude(repoPath);
    }
    mkdirSync(worktreeRoot, { recursive: true });

    const dirName = slugify(`${task.id}-${branchName.replace(/^24h\//, '')}`, 48);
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

    this.callbacks.onBoardUpdated?.(workspace.id, 'task_updated', updated);
    return { task: updated, worktreePath, branchName };
  }

  /**
   * Executes optional workspace `verifyCommands` inside the task's worktree with
   * cross-platform process-tree timeout termination and binds the result to `headSha`.
   */
  async verifyTask(
    workspace: WorkspaceConfig,
    task: Task,
  ): Promise<{ result: VerifyRunResult; task: Task }> {
    const cwd =
      task.worktreePath && existsSync(task.worktreePath)
        ? task.worktreePath
        : resolve(workspace.repoPath);

    if (!(await this.isGitRepo(cwd))) {
      throw new DaemonHttpError(400, 'NOT_A_GIT_REPO', `Directory is not a Git repository: ${cwd}`);
    }

    const headSha = await this.getHeadSha(cwd);
    const startedAt = new Date().toISOString();
    const steps: VerifyStepResult[] = [];

    for (const cmd of workspace.verifyCommands) {
      const timeoutMs = cmd.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
      const run = await runShellCommand(cmd.command, { cwd, timeoutMs });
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
  ): Promise<{
    repoPath: string;
    worktreePath: string;
    sourceBranch: string;
    targetBranch: string;
  }> {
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

  private async detectConflicts(
    repoPath: string,
    targetBranch: string,
    sourceBranch: string,
  ): Promise<string[]> {
    // Git >= 2.38 supports `merge-tree --write-tree` without touching the working tree
    const res = await this.git(repoPath, ['merge-tree', '--write-tree', targetBranch, sourceBranch]);
    if (res.exitCode === 0) return [];

    const conflicts = new Set<string>();
    const combined = `${res.stdout}\n${res.stderr}`;
    for (const line of combined.split(/\r?\n/)) {
      const match = line.match(/^CONFLICT \([^)]+\): .* in (.+)$/);
      if (match && match[1]) {
        conflicts.add(match[1].trim());
      }
    }
    return [...conflicts];
  }

  private async collectDiffFiles(
    repoPath: string,
    targetBranch: string,
    sourceBranch: string,
  ): Promise<{ diffStat: string; filesChanged: MergeDiffFile[] }> {
    const range = `${targetBranch}...${sourceBranch}`;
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

  async getMergePreview(workspace: WorkspaceConfig, task: Task): Promise<MergePreview> {
    const { repoPath, worktreePath, sourceBranch, targetBranch } = await this.resolveMergeBranches(
      workspace,
      task,
    );

    const headSha = await this.getHeadSha(worktreePath, sourceBranch);
    const targetSha = await this.getHeadSha(repoPath, targetBranch);

    const [hasWorktreeChanges, hasMainRepoChanges, revListRes, ffRes, conflictFiles, diffInfo] =
      await Promise.all([
        this.hasWorkingTreeChanges(worktreePath),
        this.hasWorkingTreeChanges(repoPath),
        this.git(repoPath, ['rev-list', '--left-right', '--count', `${targetBranch}...${sourceBranch}`]),
        this.git(repoPath, ['merge-base', '--is-ancestor', targetSha, headSha]),
        sourceBranch === targetBranch
          ? Promise.resolve([])
          : this.detectConflicts(repoPath, targetBranch, sourceBranch),
        sourceBranch === targetBranch
          ? Promise.resolve({ diffStat: '', filesChanged: [] })
          : this.collectDiffFiles(repoPath, targetBranch, sourceBranch),
      ]);

    let behindCount = 0;
    let aheadCount = 0;
    if (revListRes.exitCode === 0) {
      const parts = revListRes.stdout.trim().split(/\s+/);
      behindCount = Number.parseInt(parts[0] ?? '0', 10) || 0;
      aheadCount = Number.parseInt(parts[1] ?? '0', 10) || 0;
    }

    const canFastForward = ffRes.exitCode === 0;
    const shaMatchesVerification = Boolean(task.verifiedSha && task.verifiedSha === headSha);
    const shaMatchesReview = Boolean(task.reviewedSha && task.reviewedSha === headSha);

    const warnings: string[] = [];
    if (sourceBranch === targetBranch) {
      warnings.push(`Source branch (${sourceBranch}) is identical to target branch (${targetBranch}).`);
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
    if (workspace.verifyCommands.length > 0 && !shaMatchesVerification) {
      warnings.push('Current HEAD SHA has not passed workspace verification.');
    }
    if (!shaMatchesReview) {
      warnings.push('Current HEAD SHA does not have a matching review approval.');
    }
    if (conflictFiles.length > 0) {
      warnings.push(`Potential merge conflicts in: ${conflictFiles.join(', ')}`);
    }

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
      hasWorktreeChanges,
      hasMainRepoChanges,
      aheadCount,
      behindCount,
      canFastForward,
      conflictFiles,
      diffStat: diffInfo.diffStat,
      filesChanged: diffInfo.filesChanged,
      warnings,
    };
  }

  /**
   * SHA-bound, fail-closed local merge.
   * Requires `confirmHumanApproval === true`, exact HEAD SHA match, and clean working trees.
   * NEVER pushes to any remote (`pushed: false`).
   */
  async mergeTask(
    workspace: WorkspaceConfig,
    task: Task,
    req: MergeTaskRequest,
  ): Promise<{ result: MergeResult; task: Task }> {
    if (req.confirmHumanApproval !== true) {
      throw new DaemonHttpError(
        400,
        'HUMAN_APPROVAL_REQUIRED',
        'Merge requires explicit confirmHumanApproval: true.',
      );
    }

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

    const expectedNormalized = req.expectedHeadSha.trim().toLowerCase();
    const actualNormalized = actualHeadSha.toLowerCase();
    const shaMatches =
      expectedNormalized.length === 40
        ? actualNormalized === expectedNormalized
        : actualNormalized.startsWith(expectedNormalized);

    if (!shaMatches) {
      throw new DaemonHttpError(
        409,
        'SHA_MISMATCH',
        `HEAD SHA mismatch: expected ${req.expectedHeadSha}, actual ${actualHeadSha}. Re-inspect merge preview before merging.`,
        { expectedHeadSha: req.expectedHeadSha, actualHeadSha },
      );
    }

    if (
      workspace.verifyCommands.length > 0 &&
      !req.allowUnverified &&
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

    const strategy: MergeStrategy = req.strategy ?? 'merge';
    const commitMessage =
      req.commitMessage?.trim() || `Merge ${sourceBranch}: ${task.title} (${task.id})`;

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
      const mergeRes = await this.git(repoPath, ['merge', '--no-ff', '-m', commitMessage, sourceBranch]);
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

    if (req.cleanupWorktree && worktreePath !== repoPath) {
      const rmRes = await this.git(repoPath, ['worktree', 'remove', worktreePath]);
      if (rmRes.exitCode === 0) {
        worktreeCleaned = true;
        await this.git(repoPath, ['worktree', 'prune']);
        await this.git(repoPath, ['branch', '-d', sourceBranch]);
      }
    }

    const updatedTask =
      this.store.updateTask(
        workspace.id,
        task.id,
        {
          status: 'done',
          mergedSha,
          worktreePath: worktreeCleaned ? null : task.worktreePath,
        },
        'human',
      ) ?? task;

    this.store.addTaskEvent({
      taskId: task.id,
      workspaceId: workspace.id,
      type: 'merged',
      actor: 'human',
      summary: `Merged ${sourceBranch} (${actualHeadSha.slice(0, 8)}) into ${targetBranch} -> ${mergedSha.slice(0, 8)} (local only, not pushed)`,
      payload: {
        sourceBranch,
        targetBranch,
        headSha: actualHeadSha,
        mergedSha,
        strategy,
        pushed: false,
      },
    });

    const result: MergeResult = {
      ok: true,
      taskId: task.id,
      mergedSha,
      headSha: actualHeadSha,
      targetBranch,
      strategy,
      pushed: false,
      worktreeCleaned,
      mergedAt: new Date().toISOString(),
    };

    this.callbacks.onBoardUpdated?.(workspace.id, 'task_merged', updatedTask);
    return { result, task: updatedTask };
  }
}
