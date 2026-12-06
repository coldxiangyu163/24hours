import { resolve } from 'node:path';
import {
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_REVIEW_MODE,
  buildHandoffLanguageReminder,
  isPaneBlockedForAutomatedDelivery,
  shouldEscalateReview,
  type AgentLanguage,
  type Alert,
  type CreateHandoffRequest,
  type CreateHandoffResponse,
  type HandoffEvent,
  type HandoffKind,
  type PaneConfig,
  type RecordReviewRequest,
  type RecordReviewResponse,
  type ReviewVerdict,
  type ReviewMode,
  type SendPaneMessageRequest,
  type Task,
  type TaskAttachment,
  type TaskStatus,
  type TransferTaskRequest,
  type TransferTaskResponse,
  type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError, taskTransferConflict } from './errors.js';
import type { GitManager } from './gitManager.js';
import { appendMissingAttachments, computeSynthesisKey, formatCollectedReviews } from './handoffMessage.js';
import type { PtyManager } from './ptyManager.js';
import type { ShortTmpDirManager } from './shortTmpDir.js';
import type { CreateAlertRecordInput, DaemonStore, InternalTaskUpdatePatch } from './store.js';
import { resolveStaleAlertKindsForTaskTransition, updateTaskWithAlerts } from './taskAlerts.js';

export interface OrchestratorCallbacks {
  onBoardUpdated?: (
    workspaceId: string,
    reason: 'task_created' | 'task_updated' | 'task_deleted' | 'task_merged' | 'workspace_updated',
    task?: Task,
  ) => void;
  onHandoffCreated?: (workspaceId: string, handoff: HandoffEvent) => void;
  onAlertCreated?: (workspaceId: string, alert: Alert) => void;
  onAlertUpdated?: (workspaceId: string, alert: Alert) => void;
}

interface ReviewHead {
  git: boolean;
  sha?: string;
}

interface SendToPaneContext {
  fromRole?: HandoffEvent['fromRole'];
  round?: number;
  synthesisKey?: string;
  maxRounds?: number;
  escalatedToAdvisor?: boolean;
  skipTaskContextPrefix?: boolean;
}

function matchesReviewHead(head: ReviewHead, sha: string | undefined): boolean {
  return !head.git || Boolean(head.sha && head.sha === sha);
}

function hasBoundReviewHead(task: Task): boolean {
  return Boolean(task.branchName?.trim() || task.worktreePath);
}

function isCompletedApprovalNotice(task: Task, kind: HandoffKind | undefined): boolean {
  return task.status === 'done' && kind === 'review_approved';
}

function formatTaskContextHeader(
  task: Task,
  options?: { toRole?: PaneConfig['role']; repoPath?: string },
): string {
  const parts = [`Task: ${task.id}`];
  if (task.branchName) parts.push(`Branch: ${task.branchName}`);
  if (task.worktreePath) parts.push(`Worktree: ${task.worktreePath}`);
  const header = `[${parts.join(' | ')}]`;
  if (
    options?.toRole === 'dev' &&
    task.worktreePath &&
    options.repoPath &&
    resolve(task.worktreePath) !== resolve(options.repoPath)
  ) {
    return `${header}\n[IMPORTANT: Work ONLY inside ${task.worktreePath}. NEVER modify files in the main repository checkout ${options.repoPath}.]`;
  }
  return header;
}

function mergeUniqueAttachments(
  ...groups: Array<readonly TaskAttachment[] | undefined>
): TaskAttachment[] {
  const seen = new Set<string>();
  const merged: TaskAttachment[] = [];
  for (const group of groups) {
    if (!group) continue;
    for (const att of group) {
      const key = att.path.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(att);
    }
  }
  return merged;
}

function attachTaskContext(
  text: string,
  task: Task,
  options?: {
    toRole?: PaneConfig['role'];
    repoPath?: string;
    extraAttachments?: readonly TaskAttachment[];
  },
): string {
  const header = formatTaskContextHeader(task, options);
  const withHeader = text.includes(`Task: ${task.id}`)
    ? text
    : text.trim().length > 0
      ? `${header}\n${text}`
      : header;
  const mergedAttachments = mergeUniqueAttachments(task.attachments, options?.extraAttachments);
  return appendMissingAttachments(withHeader, mergedAttachments);
}

export class Orchestrator {
  private readonly store: DaemonStore;
  private readonly ptyManager: PtyManager;
  private readonly gitManager: GitManager;
  private readonly shortTmpDirManager?: ShortTmpDirManager;
  private readonly callbacks: OrchestratorCallbacks;
  private readonly taskOperations = new Map<string, number>();
  private readonly transferringTasks = new Set<string>();

  constructor(options: {
    store: DaemonStore;
    ptyManager: PtyManager;
    gitManager: GitManager;
    shortTmpDirManager?: ShortTmpDirManager;
    callbacks?: OrchestratorCallbacks;
  }) {
    this.store = options.store;
    this.ptyManager = options.ptyManager;
    this.gitManager = options.gitManager;
    this.shortTmpDirManager =
      options.shortTmpDirManager ??
      (typeof options.ptyManager.getShortTmpDirManager === 'function'
        ? options.ptyManager.getShortTmpDirManager()
        : undefined);
    this.callbacks = options.callbacks ?? {};
  }

  /**
   * Sends a message to a pane (via interactive PTY with Human-Typing Shield, optional waitForIdle,
   * and stopped-pane delivery semantics), aligns worktree + `activeTaskId` when `taskId` is set,
   * and records a tracked `HandoffEvent`.
   */
  async sendToPane(
    workspaceId: string,
    paneId: string,
    req: SendPaneMessageRequest,
    extra: SendToPaneContext = {},
  ): Promise<HandoffEvent> {
    const taskRef = req.taskId?.trim();
    if (!taskRef) return this.deliverToPane(workspaceId, paneId, req, extra);
    return this.runTaskOperation(workspaceId, taskRef, (task) =>
      this.deliverToPane(workspaceId, paneId, req, extra, task),
    );
  }

  private async deliverToPane(
    workspaceId: string,
    paneId: string,
    req: SendPaneMessageRequest,
    extra: SendToPaneContext,
    task?: Task,
  ): Promise<HandoffEvent> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) {
      throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found.`);
    }

    const toPane = this.store.getPaneInWorkspace(workspaceId, paneId);
    if (!toPane) {
      throw new DaemonHttpError(
        404,
        'PANE_NOT_FOUND',
        `Pane ${paneId} not found in workspace ${workspaceId}.`,
      );
    }

    const fromPane = req.fromPaneId
      ? this.store.getPaneInWorkspace(workspaceId, req.fromPaneId)
      : undefined;

    const willFailBlocked = this.isPaneBlockedForDelivery(toPane, req.allowWhenBlocked);

    let effectiveText = req.text;
    if (task) {
      if (!isCompletedApprovalNotice(task, req.kind) && !willFailBlocked) {
        // Ensure task worktree exists when dispatching to Dev in a worktree-enabled workspace.
        // Never eagerly create a worktree when handing off to Advisor (unified intake) or Review.
        if (
          workspace.worktreeEnabled &&
          !task.worktreePath &&
          (toPane.role === 'dev' ||
            (req.kind === 'assign' && toPane.role !== 'advisor' && toPane.role !== 'review')) &&
          (await this.gitManager.isGitRepo(workspace.repoPath))
        ) {
          try {
            const ensured = await this.gitManager.ensureTaskWorktree(workspace, task);
            task = ensured.task;
          } catch {
            // non-fatal: proceed with delivery even if worktree creation couldn't run
          }
        }

        // Recheck after async worktree provisioning so we never bind activeTaskId/worktree if the pane became blocked.
        if (!this.isPaneBlockedForDelivery(toPane, req.allowWhenBlocked)) {
          // Maintain activeTaskId + worktree binding on target pane and broadcast pty:status
          this.ptyManager.setActiveTask(toPane.id, task.id, {
            worktreePath: task.worktreePath,
            branchName: task.branchName,
          });

          // Align Dev's working directory with the task worktree
          if (toPane.role === 'dev' && task.worktreePath) {
            this.ptyManager.alignPaneWorktree(toPane.id, task.worktreePath, task.branchName);
          }
        }
      }
      if (!extra.skipTaskContextPrefix && req.kind !== 'patrol_wake') {
        effectiveText = attachTaskContext(req.text, task, {
          toRole: isCompletedApprovalNotice(task, req.kind) ? undefined : toPane.role,
          repoPath: workspace.repoPath,
          extraAttachments: req.attachments,
        });
      } else if (req.attachments && req.attachments.length > 0) {
        effectiveText = appendMissingAttachments(effectiveText, req.attachments);
      }
    } else if (req.attachments && req.attachments.length > 0) {
      effectiveText = appendMissingAttachments(effectiveText, req.attachments);
    }

    const effectiveAttachments = mergeUniqueAttachments(
      req.kind !== 'patrol_wake' ? task?.attachments : undefined,
      req.attachments,
    );

    const handoff = this.store.createHandoff({
      workspaceId,
      taskId: task?.id,
      fromPaneId: fromPane?.id ?? req.fromPaneId,
      fromRole: extra.fromRole ?? fromPane?.role ?? 'human',
      toPaneId: toPane.id,
      toRole: toPane.role,
      kind: req.kind ?? 'human_note',
      message: effectiveText,
      attachments: effectiveAttachments,
      round: extra.round,
      synthesisKey: extra.synthesisKey,
      maxRounds: extra.maxRounds,
      escalatedToAdvisor: extra.escalatedToAdvisor ?? false,
      deliveryStatus: 'queued',
      respectDraftShield: req.respectDraftShield ?? true,
      waitForIdle: req.waitForIdle ?? false,
    });

    let emittedViaCallback = false;
    const initialResult = this.ptyManager.sendAutomatedMessage({
      workspaceId,
      paneId: toPane.id,
      handoffId: handoff.id,
      taskId: handoff.taskId,
      text: effectiveText,
      submit: req.submit ?? true,
      respectDraftShield: req.respectDraftShield ?? true,
      allowWhenBlocked: req.allowWhenBlocked === true,
      waitForIdle: req.waitForIdle ?? false,
      queueIfStopped: req.queueIfStopped,
      deliveryMode: req.deliveryMode,
      onUpdate: (update) => {
        emittedViaCallback = true;
        try {
          const updated = this.store.updateHandoff(handoff.id, update);
          if (updated) {
            this.callbacks.onHandoffCreated?.(workspaceId, updated);
          }
        } catch {
          // Ignore post-delete or post-shutdown DB errors in async delivery callbacks.
        }
      },
      onFallbackRetry: (info) => {
        try {
          if (info.taskId && this.store.getTask(info.taskId)) {
            this.store.addTaskEvent({
              taskId: info.taskId,
              workspaceId,
              type: 'handoff',
              actor: 'daemon',
              summary: `Degraded single-line fallback sent to ${info.paneName} (${info.handoffId}) -> ${info.fallbackPath}`,
              payload: {
                handoffId: info.handoffId,
                paneId: info.paneId,
                degradedFallback: true,
                fallbackPath: info.fallbackPath,
              },
            });
          }
        } catch {
          // Ignore post-delete or post-shutdown DB errors in async timer callbacks.
        }
      },
      onDeliveryUnacknowledged: (info) => {
        try {
          if (!this.store.getWorkspaceScalars(workspaceId)) return;
          const existingTask = info.taskId ? this.store.getTask(info.taskId) : undefined;
          const alert = this.store.createAlert({
            workspaceId,
            taskId: existingTask?.id,
            paneId: info.paneId,
            kind: 'pane_stalled',
            severity: 'warning',
            title: `Automated delivery unacknowledged: ${info.paneName}`,
            message: info.reason,
          });
          this.callbacks.onAlertCreated?.(workspaceId, alert);
          if (existingTask) {
            this.store.addTaskEvent({
              taskId: existingTask.id,
              workspaceId,
              type: 'handoff',
              actor: 'daemon',
              summary: `Delivery unacknowledged by ${info.paneName} after degraded fallback (${info.handoffId})`,
              payload: {
                handoffId: info.handoffId,
                paneId: info.paneId,
                unacknowledged: true,
                ...(info.fallbackPath ? { fallbackPath: info.fallbackPath } : {}),
                alertId: alert.id,
              },
            });
          }
        } catch {
          // Never throw uncaught FK/closed-DB exceptions out of async delivery verification timers.
        }
      },
    });

    const latest =
      this.store.updateHandoff(handoff.id, initialResult) ??
      this.store.getHandoff(handoff.id) ??
      handoff;

    if (!emittedViaCallback) {
      this.callbacks.onHandoffCreated?.(workspaceId, latest);
    }

    return latest;
  }

  private isPaneBlockedForDelivery(pane: PaneConfig, allowWhenBlocked?: boolean): boolean {
    if (allowWhenBlocked === true) return false;
    if (!this.ptyManager.isPaneRunning(pane.id)) return false;
    return isPaneBlockedForAutomatedDelivery(this.ptyManager.getPaneState(pane).status);
  }

  private reviewVerdicts(task: Task): ReviewVerdict[] {
    if (Array.isArray(task.reviewVerdicts)) return task.reviewVerdicts;
    return task.lastReviewVerdict ? [task.lastReviewVerdict] : [];
  }

  private requireTask(workspaceId: string, taskId: string): Task {
    const task = this.store.resolveTask(workspaceId, taskId);
    if (!task) throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${taskId} not found in workspace ${workspaceId}.`);
    return task;
  }

  private updateTaskAndAlerts(
    task: Task,
    patch: InternalTaskUpdatePatch,
    actor: string,
    clearEscalation = false,
  ): Task {
    const { workspaceId, id } = task;
    const nextPatch = task.status === 'done' ? { ...patch, status: task.status } : patch;
    const result = updateTaskWithAlerts(this.store, workspaceId, id, nextPatch, actor, clearEscalation);
    if (!result) return task;
    for (const alert of result.acknowledgedAlerts) this.callbacks.onAlertUpdated?.(workspaceId, alert);
    return result.task;
  }

  private publishTaskReviewAlert(
    task: Task,
    input: Pick<CreateAlertRecordInput, 'kind' | 'severity' | 'title' | 'message' | 'paneId'>,
  ): void {
    const current = this.store.getTask(task.id);
    if (!current || current.archived || current.status === 'done') return;
    const alert = this.store.createAlert({ ...input, workspaceId: current.workspaceId, taskId: current.id });
    this.callbacks.onAlertCreated?.(current.workspaceId, alert);
  }

  private readonly taskReviewLocks = new Map<string, Promise<unknown>>();

  private async withTaskReviewLock<T>(taskId: string, run: () => Promise<T>): Promise<T> {
    const prev = this.taskReviewLocks.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const tail = prev.then(
      () => gate,
      () => gate,
    );
    this.taskReviewLocks.set(taskId, tail);
    await prev.catch(() => {});
    try {
      return await run();
    } finally {
      release();
      if (this.taskReviewLocks.get(taskId) === tail) {
        this.taskReviewLocks.delete(taskId);
      }
    }
  }

  private async withTaskOperation<T>(taskId: string, run: () => Promise<T>): Promise<T> {
    if (this.transferringTasks.has(taskId)) {
      throw taskTransferConflict('in_use', 'This task is currently being transferred.');
    }
    this.taskOperations.set(taskId, (this.taskOperations.get(taskId) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const remaining = this.taskOperations.get(taskId)! - 1;
      if (remaining) this.taskOperations.set(taskId, remaining);
      else this.taskOperations.delete(taskId);
    }
  }

  async runTaskOperation<T>(workspaceId: string, taskRef: string, run: (task: Task) => Promise<T>): Promise<T> {
    const { id } = this.requireTask(workspaceId, taskRef);
    return this.withTaskOperation(id, () => run(this.requireTask(workspaceId, id)));
  }

  private assertTaskIdle(taskId: string): void {
    if (this.taskOperations.has(taskId) || this.transferringTasks.has(taskId)) {
      throw taskTransferConflict('in_use', 'An operation is in progress for this task. Try again when it finishes.');
    }
  }

  private publishTaskDeletion(task: Task, reason: string, acknowledgedAlerts: readonly Alert[]): void {
    this.ptyManager.clearActiveTaskForTaskId(task.workspaceId, task.id);
    this.ptyManager.cancelDeliveriesForTask(task.workspaceId, task.id, reason);
    this.shortTmpDirManager?.cleanupTaskTmpDir(task.workspaceId, task.id);
    for (const alert of acknowledgedAlerts) {
      this.callbacks.onAlertUpdated?.(task.workspaceId, alert);
    }
    this.callbacks.onBoardUpdated?.(task.workspaceId, 'task_deleted', task);
  }

  deleteTask(task: Task): boolean {
    this.assertTaskIdle(task.id);
    const { deleted, acknowledgedAlerts } = this.store.deleteTaskWithAlerts(task.workspaceId, task.id);
    if (!deleted) return false;
    this.publishTaskDeletion(task, 'The task was deleted.', acknowledgedAlerts);
    return true;
  }

  private countedFeedbackRound(task: Task, fromPane?: PaneConfig): number | undefined {
    if (task.reviewRound === 0) return undefined;
    if (fromPane?.role === 'review') {
      const paneRound = this.store.getLatestReviewRequestRound(task.id, fromPane.id);
      if (paneRound > 0) return paneRound <= task.reviewRound ? paneRound : undefined;
    }
    if (this.store.getLatestReviewRequestRound(task.id) > task.reviewRound) return undefined;
    const counted = this.reviewVerdicts(task).some((vote) =>
      vote.round === task.reviewRound && vote.decision !== 'approved');
    return counted ? task.reviewRound : undefined;
  }

  private async resolveReviewHead(task: Task, repoPath: string): Promise<ReviewHead> {
    const worktree = task.worktreePath && await this.gitManager.isGitRepo(task.worktreePath)
      ? task.worktreePath : undefined;
    if (!worktree && !(await this.gitManager.isGitRepo(repoPath))) return { git: false };
    const dir = worktree ?? repoPath;
    const ref = task.branchName?.trim() || 'HEAD';
    let sha = await this.gitManager.getHeadSha(dir, ref).catch(() => undefined);
    if (!sha && worktree && ref !== 'HEAD') {
      sha = await this.gitManager.getHeadSha(dir, 'HEAD').catch(() => undefined);
    }
    return { git: true, sha };
  }

  private async applyApprovalHandoff(
    workspace: WorkspaceConfig, taskId: string, fromPane?: PaneConfig,
  ): Promise<Task> {
    let task = this.requireTask(workspace.id, taskId);
    if (task.status === 'done') return task;
    const mode = workspace.reviewMode ?? DEFAULT_REVIEW_MODE;
    const reviewers = workspace.panes.filter((p) => p.role === 'review');
    let approved = mode === 'single' || reviewers.length < 2;
    let approvalBinding: Pick<Task, 'reviewRound' | 'reviewedSha'> | undefined;
    if (!approved) {
      const head = await this.resolveReviewHead(task, workspace.repoPath);
      // Votes, round or merge status may have changed during the Git lookup.
      task = this.requireTask(workspace.id, taskId);
      if (task.status === 'done') return task;
      const requestRound = this.store.getLatestReviewRequestRound(taskId);
      const verdicts = this.reviewVerdicts(task);
      const round = verdicts.reduce(
        (latest, vote) => Math.max(latest, vote.round),
        Math.max(1, task.reviewRound, requestRound),
      );
      const votes = new Map<string, ReviewVerdict>();
      for (const vote of verdicts) {
        if (vote.round !== round || !matchesReviewHead(head, vote.headSha)) continue;
        const prior = votes.get(vote.reviewerPaneId);
        if (!prior || prior.createdAt <= vote.createdAt) votes.set(vote.reviewerPaneId, vote);
      }
      const hasApproved = (pane: PaneConfig) => votes.get(pane.id)?.decision === 'approved';
      if (mode === 'advisor_synthesizes') {
        const reviewedHeadMatches = !task.reviewedSha || matchesReviewHead(head, task.reviewedSha);
        const stillReady = task.status === 'ready' && requestRound <= task.reviewRound && reviewedHeadMatches;
        approved = stillReady || workspace.panes.some((p) => p.role === 'advisor' && hasApproved(p));
        if (!approved && fromPane?.role === 'advisor') {
          const boundGitTask = head.git && hasBoundReviewHead(task);
          const hasStaleVote = boundGitTask && verdicts.some((vote) =>
            vote.round === round && vote.reviewerPaneId === fromPane.id && vote.decision === 'approved' &&
            !matchesReviewHead(head, vote.headSha));
          approved = !boundGitTask || (Boolean(head.sha) && reviewedHeadMatches && !hasStaleVote);
        }
        if (approved && fromPane?.role === 'advisor') {
          const reviewedSha = head.sha ?? task.reviewedSha;
          if (task.reviewRound !== round || task.reviewedSha !== reviewedSha) {
            approvalBinding = { reviewRound: round, reviewedSha };
          }
        }
      } else {
        approved = reviewers.every(hasApproved);
      }
    }
    const status = approved ? 'ready' : 'review';
    if (task.status === status && !approvalBinding) return task;
    return this.updateTaskAndAlerts(task, { status, ...approvalBinding }, fromPane?.name ?? 'daemon');
  }

  async transferTask(
    workspaceId: string,
    taskId: string,
    request: TransferTaskRequest,
  ): Promise<TransferTaskResponse> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) {
      throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found.`);
    }
    const source = this.requireTask(workspaceId, taskId);
    this.assertTaskIdle(source.id);
    this.transferringTasks.add(source.id);
    try {
      return await this.performTaskTransfer(workspace, source, request);
    } finally {
      this.transferringTasks.delete(source.id);
    }
  }

  private async performTaskTransfer(
    workspace: WorkspaceConfig,
    source: Task,
    request: TransferTaskRequest,
  ): Promise<TransferTaskResponse> {
    const { id: taskId, workspaceId } = source;
    const { targetWorkspaceId, dispatchToAdvisor } = request;
    if (targetWorkspaceId === workspaceId) {
      throw new DaemonHttpError(400, 'VALIDATION_ERROR', 'Choose a different destination workspace.');
    }
    if (!this.store.getWorkspace(targetWorkspaceId)) {
      throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace ${targetWorkspaceId} not found.`);
    }

    const transferStartSeq = this.ptyManager.getPaneStartSeq();
    const gitCheck = await this.gitManager.checkTaskTransfer(workspace, source).catch((err: unknown) => {
      if (!this.store.getTask(taskId)) {
        throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${taskId} not found.`);
      }
      throw err;
    });
    let rechecked = gitCheck;
    if (gitCheck.checkedHeadSha) {
      const paths = gitCheck.cleanupGitDir
        ? [...gitCheck.worktreePaths, gitCheck.cleanupGitDir]
        : gitCheck.worktreePaths;
      for (;;) {
        const startSeqBefore = this.ptyManager.getPaneStartSeq();
        const occupied = await this.ptyManager.findOccupiedWorktree(paths, transferStartSeq);
        if (occupied) {
          throw taskTransferConflict(
            'in_use',
            `A running terminal session may still be using the task worktree at ${occupied}.`,
          );
        }

        // Refresh Git after sampling PTYs, and repeat if a pane launched during either check.
        rechecked = await this.gitManager.checkTaskTransfer(workspace, source);
        if (
          rechecked.checkedHeadSha !== gitCheck.checkedHeadSha ||
          rechecked.defaultSha !== gitCheck.defaultSha ||
          rechecked.cleanupPath !== gitCheck.cleanupPath ||
          rechecked.cleanupGitDir !== gitCheck.cleanupGitDir ||
          rechecked.cleanupIdentity !== gitCheck.cleanupIdentity ||
          rechecked.worktreePaths.length !== gitCheck.worktreePaths.length ||
          rechecked.worktreePaths.some((path, index) => path !== gitCheck.worktreePaths[index])
        ) {
          throw taskTransferConflict('unverifiable', 'The task’s Git state changed during transfer. Try again.');
        }
        if (paths.length === 0 || this.ptyManager.getPaneStartSeq() === startSeqBefore) break;
      }
    }

    const moved = this.store.transferTask(workspace, source, targetWorkspaceId);
    if (moved === 'source_missing') {
      throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${taskId} not found.`);
    }
    if (moved === 'target_missing') {
      throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace ${targetWorkspaceId} not found.`);
    }
    if (moved === 'source_changed') {
      throw taskTransferConflict(
        'unverifiable',
        'The task checkout or workspace Git settings changed during transfer. Try again.',
      );
    }

    this.publishTaskDeletion(moved.source, 'The task was transferred to another workspace.', moved.acknowledgedAlerts);
    this.callbacks.onBoardUpdated?.(targetWorkspaceId, 'task_created', moved.task);
    const result: TransferTaskResponse = { task: moved.task, deletedSourceTaskId: taskId };

    if (rechecked.cleanupPath) {
      try {
        await this.gitManager.removeTransferredWorktree(
          workspace,
          moved.source,
          rechecked,
          this.ptyManager,
        );
      } catch (err) {
        console.warn(`[24hours-daemon] Worktree cleanup after transferring ${taskId} failed:`, err);
      }
    }

    if (dispatchToAdvisor) {
      try {
        const advisor = this.store.findPaneByRole(targetWorkspaceId, 'advisor');
        if (advisor) {
          const { task, handoff } = await this.handoffTask(targetWorkspaceId, moved.task.id, {
            kind: 'assign',
            toPaneId: advisor.id,
            message: `Transferred task from ${workspace.name}: ${moved.task.title}\n\n${moved.task.description}`,
            attachments: moved.task.attachments,
          });
          return { ...result, task, handoff };
        }
      } catch (err) {
        console.warn(`[24hours-daemon] Advisor dispatch after transferring ${taskId} failed:`, err);
      }
    }
    return result;
  }

  /**
   * Task handoff between panes with:
   * - Lazy worktree provisioning + Dev cwd & `activeTaskId` alignment
   * - Explicit `Task: <id> | Branch: <branch> | Worktree: <path>` context
   * - Bounded review loop & honest distinction between manual Advisor escalation vs review-cap escalation
   * - No self-loop when a squad has no Advisor pane configured
   */
  async handoffTask(
    workspaceId: string,
    taskId: string,
    req: CreateHandoffRequest,
  ): Promise<CreateHandoffResponse> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) {
      throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found.`);
    }

    return this.runTaskOperation(workspaceId, taskId, (task) => this.performHandoff(workspace, task, req));
  }

  private async performHandoff(
    workspace: WorkspaceConfig,
    task: Task,
    req: CreateHandoffRequest,
  ): Promise<CreateHandoffResponse> {
    const workspaceId = workspace.id;

    const requestedTarget = this.store.getPaneInWorkspace(workspaceId, req.toPaneId);
    if (!requestedTarget) {
      throw new DaemonHttpError(
        404,
        'PANE_NOT_FOUND',
        `Target pane ${req.toPaneId} not found in workspace ${workspaceId}.`,
      );
    }

    const fromPane = req.fromPaneId
      ? this.store.getPaneInWorkspace(workspaceId, req.fromPaneId)
      : undefined;

    const maxRounds =
      task.maxReviewRounds || workspace.maxReviewRounds || DEFAULT_MAX_REVIEW_ROUNDS;

    const isApproval = req.kind === 'review_approved';
    const isReviewBounce = !isApproval && (req.kind === 'review_feedback' ||
      (fromPane?.role === 'review' && requestedTarget.role === 'dev'));
    const isReviewSubmit = !isApproval && (req.kind === 'review_request' ||
      (fromPane?.role === 'dev' && requestedTarget.role === 'review'));
    const advisorRework = fromPane?.role === 'advisor' && requestedTarget.role === 'dev' &&
      (req.kind === 'review_feedback' || req.kind === 'assign');

    const countedRound = isReviewBounce ? this.countedFeedbackRound(task, fromPane) : undefined;
    let reviewRound = countedRound ?? task.reviewRound;
    if (isReviewBounce && countedRound === undefined && !(advisorRework && shouldEscalateReview(reviewRound, maxRounds))) {
      reviewRound += 1;
    }
    const capExceeded = countedRound === undefined && !advisorRework && (isReviewBounce || isReviewSubmit) &&
      shouldEscalateReview(reviewRound, maxRounds);

    const manualEscalation = req.kind === 'advisor_escalation' && !capExceeded;
    const escalated = capExceeded || manualEscalation;

    const advisorPane: PaneConfig | undefined = escalated
      ? this.store.findPaneByRole(workspaceId, 'advisor')
      : undefined;

    const displayRound = isReviewSubmit && !escalated ? reviewRound + 1 : reviewRound;
    // A late handoff reports its own round while the task keeps its highest completed round.
    const completedRounds = Math.max(task.reviewRound, reviewRound);

    // Handle escalation when NO Advisor pane exists: NEVER bounce/self-loop to reviewerPane!
    if (escalated && !advisorPane) {
      task = this.updateTaskAndAlerts(task, {
        status: 'review',
        reviewRound: completedRounds,
        metadata: {
          ...task.metadata,
          escalatedToAdvisor: true,
          needsHumanReview: true,
        },
      }, fromPane?.name ?? 'daemon');

      const noAdvisorError =
        'No Advisor pane is configured in this workspace; human review is required.';
      const handoff = this.store.createHandoff({
        workspaceId,
        taskId: task.id,
        fromPaneId: fromPane?.id ?? req.fromPaneId,
        fromRole: fromPane?.role ?? 'human',
        toPaneId: requestedTarget.id,
        toRole: requestedTarget.role,
        kind: 'advisor_escalation',
        message: manualEscalation
          ? `[Manual Escalation] Task "${task.title}" (${task.id}): ${req.message}`
          : `[Escalation R${reviewRound}/${maxRounds}] Task "${task.title}" (${task.id}) exceeded max review rounds (${maxRounds}). Original handoff: ${req.message}`,
        attachments: mergeUniqueAttachments(task.attachments, req.attachments),
        round: capExceeded ? displayRound : undefined,
        maxRounds: capExceeded ? maxRounds : undefined,
        escalatedToAdvisor: true,
        deliveryStatus: 'failed',
        respectDraftShield: req.respectDraftShield ?? true,
        waitForIdle: req.waitForIdle ?? false,
        error: noAdvisorError,
        deliveryError: noAdvisorError,
      });

      this.store.addTaskEvent({
        taskId: task.id,
        workspaceId,
        type: 'escalated',
        actor: fromPane?.name ?? 'daemon',
        summary: manualEscalation
          ? `Manual escalation requested (no Advisor pane configured; human review needed): ${req.message.slice(0, 120)}`
          : `Review cap reached (${reviewRound}/${maxRounds}) with no Advisor pane configured; human review needed`,
        payload: {
          manual: manualEscalation,
          reviewRound,
          maxRounds,
          handoffId: handoff.id,
          noAdvisorPane: true,
        },
      });

      this.callbacks.onHandoffCreated?.(workspaceId, handoff);
      this.publishTaskReviewAlert(task, {
        kind: 'review_escalated',
        severity: 'warning',
        title: manualEscalation
          ? `Manual escalation needs human review: ${task.title}`
          : `Review cap reached (no Advisor pane): ${task.title}`,
        message: manualEscalation
          ? `Manual escalation requested ("${req.message.slice(0, 180)}"), but no Advisor pane is configured — human review is needed.`
          : `Task reached ${reviewRound}/${maxRounds} review rounds, and no Advisor pane is configured — human review is needed.`,
      });
      this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', task);

      return { handoff, task, escalated: true };
    }

    const effectiveTarget = advisorPane ?? requestedTarget;
    const effectiveKind: HandoffKind = escalated ? 'advisor_escalation' : req.kind;

    let effectiveMessage: string;
    const languageReminder = buildHandoffLanguageReminder(workspace.agentLanguage);
    if (manualEscalation) {
      effectiveMessage = `[Advisor Escalation] Task "${task.title}" (${task.id}): ${req.message}\n${languageReminder}`;
    } else if (capExceeded) {
      effectiveMessage = `[Escalation R${reviewRound}/${maxRounds}] Task "${task.title}" (${task.id}) exceeded max review rounds (${maxRounds}). Original handoff: ${req.message}\n${languageReminder}`;
    } else {
      effectiveMessage = req.message;
    }

    const failBlockedHandoff = async (currentTask: Task): Promise<CreateHandoffResponse> => {
      const blockedMessage = attachTaskContext(effectiveMessage, currentTask, {
        toRole: isCompletedApprovalNotice(currentTask, req.kind) ? undefined : effectiveTarget.role,
        repoPath: workspace.repoPath,
        extraAttachments: req.attachments,
      });
      const handoff = await this.sendToPane(
        workspaceId,
        effectiveTarget.id,
        {
          text: blockedMessage,
          submit: true,
          respectDraftShield: req.respectDraftShield ?? true,
          allowWhenBlocked: false,
          waitForIdle: req.waitForIdle ?? false,
          queueIfStopped: req.queueIfStopped,
          deliveryMode: req.deliveryMode,
          fromPaneId: fromPane?.id ?? req.fromPaneId,
          kind: effectiveKind,
          taskId: currentTask.id,
          attachments: req.attachments,
        },
        {
          fromRole: fromPane?.role ?? 'human',
          round: isReviewBounce || isReviewSubmit || capExceeded ? displayRound : undefined,
          maxRounds: isReviewBounce || isReviewSubmit || capExceeded ? maxRounds : undefined,
          escalatedToAdvisor: false,
          skipTaskContextPrefix: true,
        },
      );
      return {
        handoff,
        task: currentTask,
        escalated: false,
      };
    };

    // If the live target pane is in waiting_input/blocked and allowWhenBlocked !== true,
    // fail delivery cleanly without eagerly creating worktrees or advancing task state.
    if (this.isPaneBlockedForDelivery(effectiveTarget, req.allowWhenBlocked)) {
      return failBlockedHandoff(task);
    }

    // Lazily provision an isolated worktree when dispatching to Dev if repo is a valid Git checkout.
    // Never eagerly provision a worktree for Advisor intake or Review handoffs.
    if (
      !escalated &&
      !isCompletedApprovalNotice(task, req.kind) &&
      workspace.worktreeEnabled &&
      !task.worktreePath &&
      (requestedTarget.role === 'dev' ||
        (req.kind === 'assign' &&
          requestedTarget.role !== 'advisor' &&
          requestedTarget.role !== 'review'))
    ) {
      if (await this.gitManager.isGitRepo(workspace.repoPath)) {
        try {
          await this.gitManager.ensureTaskWorktree(workspace, task);
        } catch {
          // non-fatal: proceed with handoff even if worktree creation couldn't run
        }
      }
      task = this.requireTask(workspaceId, task.id);
    }

    // Recheck after async worktree provisioning before mutating task status, rounds, or alerts.
    if (this.isPaneBlockedForDelivery(effectiveTarget, req.allowWhenBlocked)) {
      return failBlockedHandoff(task);
    }

    effectiveMessage = attachTaskContext(effectiveMessage, task, {
      toRole: isCompletedApprovalNotice(task, req.kind) ? undefined : effectiveTarget.role,
      repoPath: workspace.repoPath,
      extraAttachments: req.attachments,
    });

    if (isApproval) {
      task = await this.applyApprovalHandoff(workspace, task.id, fromPane);
    } else {
      let nextStatus = task.status;
      let assignedPaneId = task.assignedPaneId;
      if (escalated) {
        nextStatus = 'review';
      } else if (req.kind === 'assign') {
        // Advisor intake keeps the current column until the task is assigned to Dev.
        assignedPaneId = effectiveTarget.id;
        if (effectiveTarget.role !== 'advisor') nextStatus = 'active';
      } else if (req.kind === 'review_request' || effectiveTarget.role === 'review') {
        nextStatus = 'review';
      } else if (req.kind === 'review_feedback') {
        nextStatus = 'active';
        if (effectiveTarget.role === 'dev') assignedPaneId = effectiveTarget.id;
      } else if (effectiveTarget.role === 'dev' && task.status === 'inbox') {
        nextStatus = 'active';
        assignedPaneId = effectiveTarget.id;
      }

      const clearEscalation = !escalated && advisorRework;
      task = this.updateTaskAndAlerts(task, {
        status: nextStatus,
        assignedPaneId,
        reviewRound: completedRounds,
        ...(escalated
          ? { metadata: { ...task.metadata, escalatedToAdvisor: true } }
          : clearEscalation
            ? { metadata: { ...task.metadata, escalatedToAdvisor: false, needsHumanReview: false } }
            : {}),
      }, fromPane?.name ?? 'daemon', clearEscalation);
    }

    const handoff = await this.sendToPane(
      workspaceId,
      effectiveTarget.id,
      {
        text: effectiveMessage,
        submit: true,
        respectDraftShield: req.respectDraftShield ?? true,
        allowWhenBlocked: req.allowWhenBlocked,
        waitForIdle: req.waitForIdle ?? false,
        queueIfStopped: req.queueIfStopped,
        deliveryMode: req.deliveryMode,
        fromPaneId: fromPane?.id ?? req.fromPaneId,
        kind: effectiveKind,
        taskId: task.id,
        attachments: req.attachments,
      },
      {
        fromRole: fromPane?.role ?? 'human',
        round: isReviewBounce || isReviewSubmit || capExceeded ? displayRound : undefined,
        maxRounds: isReviewBounce || isReviewSubmit || capExceeded ? maxRounds : undefined,
        escalatedToAdvisor: escalated,
        skipTaskContextPrefix: true,
      },
    );

    if (escalated) {
      this.store.addTaskEvent({
        taskId: task.id,
        workspaceId,
        type: 'escalated',
        actor: fromPane?.name ?? 'human',
        summary: manualEscalation
          ? `Manually escalated to Advisor (${advisorPane!.name}): ${req.message.slice(0, 120)}`
          : `Escalated to Advisor (${advisorPane!.name}) after ${reviewRound}/${maxRounds} review rounds`,
        payload: {
          manual: manualEscalation,
          reviewRound,
          maxRounds,
          handoffId: handoff.id,
          advisorPaneId: advisorPane!.id,
        },
      });

      this.publishTaskReviewAlert(task, {
        kind: 'review_escalated',
        severity: 'warning',
        title: manualEscalation
          ? `Escalated to Advisor: ${task.title}`
          : `Review cap reached: ${task.title}`,
        message: manualEscalation
          ? `Task was manually escalated to Advisor (${advisorPane!.name}): ${req.message.slice(0, 200)}`
          : `Task reached ${reviewRound}/${maxRounds} review rounds and was automatically escalated to Advisor (${advisorPane!.name}).`,
        paneId: advisorPane!.id,
      });
    } else {
      this.store.addTaskEvent({
        taskId: task.id,
        workspaceId,
        type: 'handoff',
        actor: fromPane?.name ?? 'human',
        summary: `Handoff (${effectiveKind}) -> ${effectiveTarget.name} (${effectiveTarget.role})`,
        payload: {
          handoffId: handoff.id,
          toPaneId: effectiveTarget.id,
          toRole: effectiveTarget.role,
          kind: effectiveKind,
        },
      });
    }

    const currentTask = this.store.getTask(task.id);
    if (currentTask) this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', currentTask);

    return {
      handoff,
      task: currentTask ?? task,
      escalated,
    };
  }

  private resolveReviewRound(
    task: Task,
    reviewer: PaneConfig,
    shaVerdicts: readonly ReviewVerdict[],
    panes: ReadonlyMap<string, PaneConfig>,
    mode: ReviewMode,
    taskRequestRound: number,
    confirmsApprovedRound: boolean,
  ): number {
    const latestRound = shaVerdicts.reduce((latest, vote) => Math.max(latest, vote.round), 0);
    // A direct Advisor handoff can complete a round before any formal vote exists for its SHA.
    const currentRound = confirmsApprovedRound
      ? Math.max(1, task.reviewRound)
      : Math.max(1, shaVerdicts.length ? latestRound : task.reviewRound + 1);
    if (reviewer.role === 'advisor') return Math.max(currentRound, taskRequestRound);

    // Without evidence tying this SHA to an older dispatch, collect the vote in its active round.
    let minimumRound = task.reviewRound;
    if (reviewer.role === 'review') {
      const paneRequestRound = this.store.getLatestReviewRequestRound(task.id, reviewer.id);
      if (taskRequestRound > paneRequestRound) {
        const priorPaneRound = shaVerdicts.reduce(
          (latest, vote) => vote.reviewerPaneId === reviewer.id ? Math.max(latest, vote.round) : latest,
          0,
        );
        if (priorPaneRound > 0) return Math.max(paneRequestRound, priorPaneRound);
        if (paneRequestRound > 0 && shaVerdicts.some((vote) => vote.round === paneRequestRound)) {
          return paneRequestRound;
        }
        minimumRound = currentRound;
      }
    }
    if (confirmsApprovedRound) return currentRound;
    const advisorDecided = mode === 'advisor_synthesizes' && shaVerdicts.some(
      (vote) => vote.round === latestRound && panes.get(vote.reviewerPaneId)?.role === 'advisor',
    );
    return Math.max(1, minimumRound, taskRequestRound, advisorDecided ? latestRound + 1 : currentRound);
  }

  private sendAdvisorSynthesis(
    task: Task,
    reviewer: PaneConfig,
    advisor: PaneConfig,
    verdict: ReviewVerdict,
    maxRounds: number,
    synthesisKey: string,
    collectedReviews: string,
    agentLanguage?: AgentLanguage,
  ): Promise<HandoffEvent> {
    const languageReminder = buildHandoffLanguageReminder(
      agentLanguage ?? this.store.getWorkspace(task.workspaceId)?.agentLanguage,
    );
    const message = `[Advisor Synthesis R${verdict.round}] Task "${task.title}" (${task.id}) received ${verdict.decision} from ${reviewer.name}: ${verdict.summary}.\n${collectedReviews}\n${languageReminder}`;
    return this.sendToPane(
      task.workspaceId,
      advisor.id,
      {
        text: message,
        fromPaneId: reviewer.id,
        kind: verdict.decision === 'approved' ? 'review_approved' : 'review_feedback',
        taskId: task.id,
      },
      { round: verdict.round, maxRounds, synthesisKey },
    );
  }

  /**
   * Records a review verdict (`approved` | `changes_requested` | `escalated`),
   * resolving live HEAD SHA when omitted/empty, persisting multi-reviewer verdicts in
   * `task.reviewVerdicts`, supporting `single`, `dual_consensus`, and `advisor_synthesizes`
   * modes with no double round-counting on the same HEAD SHA, automatically escalating to
   * Advisor once `maxReviewRounds` is reached, and never self-looping when no Advisor pane exists.
   */
  async recordReview(
    workspaceId: string,
    taskId: string,
    req: RecordReviewRequest,
  ): Promise<RecordReviewResponse> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) {
      throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found.`);
    }

    const initialTask = this.requireTask(workspaceId, taskId);
    return this.withTaskReviewLock(initialTask.id, () =>
      this.runTaskOperation(workspaceId, initialTask.id, (task) => this.applyReview(workspace, task, req)),
    );
  }

  private async applyReview(
    workspace: WorkspaceConfig,
    task: Task,
    req: RecordReviewRequest,
  ): Promise<RecordReviewResponse> {
    const workspaceId = workspace.id;
    const isApproval = req.decision === 'approved';
    let resolvedHeadSha = req.headSha?.trim() || undefined;
    let staleApproval = false;
    if (!resolvedHeadSha || (isApproval && hasBoundReviewHead(task))) {
      const head = await this.resolveReviewHead(task, workspace.repoPath);
      // Read all concurrent verdicts and the latest task status before deciding readiness.
      task = this.requireTask(workspaceId, task.id);
      resolvedHeadSha ??= head.sha;
      staleApproval = isApproval && hasBoundReviewHead(task) && !matchesReviewHead(head, resolvedHeadSha);
    }
    const canApprove = isApproval && !staleApproval && task.status !== 'done';

    const allPanes = this.store.listPanes(workspaceId);
    const paneById = new Map(allPanes.map((p) => [p.id, p]));
    const reviewerPane = paneById.get(req.reviewerPaneId);
    if (!reviewerPane) {
      throw new DaemonHttpError(
        404,
        'PANE_NOT_FOUND',
        `Reviewer pane ${req.reviewerPaneId} not found in workspace ${workspaceId}.`,
      );
    }

    const maxRounds =
      task.maxReviewRounds || workspace.maxReviewRounds || DEFAULT_MAX_REVIEW_ROUNDS;
    const reviewMode = workspace.reviewMode ?? DEFAULT_REVIEW_MODE;
    const reviewPanes = allPanes.filter((p) => p.role === 'review');
    const isMultiReview = reviewMode !== 'single' && reviewPanes.length >= 2;
    const advisorPane = allPanes.find((p) => p.role === 'advisor');
    const advisorRework = reviewerPane.role === 'advisor' && req.decision === 'changes_requested';
    const advisorRulingAtCap = advisorRework && shouldEscalateReview(task.reviewRound, maxRounds);

    const requestRound = isMultiReview ? this.store.getLatestReviewRequestRound(task.id) : 0;
    const isNonAdvisorSynthesis =
      isMultiReview && reviewMode === 'advisor_synthesizes' && reviewerPane.role !== 'advisor';
    const synthesisAdvisor = isNonAdvisorSynthesis ? advisorPane : undefined;
    const confirmsApprovedRound =
      isMultiReview && reviewMode === 'advisor_synthesizes' &&
      isApproval && !staleApproval && requestRound <= task.reviewRound &&
      (task.status === 'ready' || task.status === 'done') &&
      resolvedHeadSha !== undefined &&
      task.reviewedSha === resolvedHeadSha;
    const isLateApproval = confirmsApprovedRound && reviewerPane.role !== 'advisor';
    const appliesApproval = canApprove && !isLateApproval;

    const sameSha = (a?: string, b?: string): boolean => (a ?? '') === (b ?? '');
    const upsertVerdict = (
      existing: readonly ReviewVerdict[],
      next: ReviewVerdict,
    ): ReviewVerdict[] => {
      const copy = [...existing];
      const idx = copy.findIndex(
        (v) =>
          v.round === next.round &&
          sameSha(v.headSha, next.headSha) &&
          v.reviewerPaneId === next.reviewerPaneId,
      );
      if (idx !== -1) {
        copy[idx] = next;
      } else {
        copy.push(next);
      }
      return copy;
    };

    const existingVerdicts = this.reviewVerdicts(task);

    const now = new Date().toISOString();
    let escalated = false;
    const manualEscalation = req.decision === 'escalated';
    let handoff: HandoffEvent | undefined;
    let nextRound = task.reviewRound;
    let verdictRound = task.reviewRound + 1;
    let nextStatus: TaskStatus = task.status;
    let nextReviewedSha = task.reviewedSha;
    let consensusReached = false;
    let updatedVerdicts: ReviewVerdict[] = existingVerdicts;
    let roundVerdicts: ReviewVerdict[] = [];
    const votesByPane = new Map<string, ReviewVerdict>();
    let pendingReviewerPaneIds: string[] = [];
    let shouldRouteToAdvisorSynthesis = false;
    let verdict: ReviewVerdict;

    if (!isMultiReview) {
      if (isApproval) {
        verdictRound = Math.max(1, task.reviewRound + 1);
        consensusReached = canApprove;
      } else if (req.decision === 'changes_requested') {
        nextRound = advisorRework && (advisorRulingAtCap || this.countedFeedbackRound(task, reviewerPane) !== undefined)
          ? task.reviewRound : task.reviewRound + 1;
        verdictRound = nextRound;
        escalated = !advisorRework && shouldEscalateReview(nextRound, maxRounds);
        nextStatus = escalated ? 'review' : 'active';
        consensusReached = false;
      } else {
        // Explicit `decision: 'escalated'`
        nextRound = task.reviewRound + 1;
        verdictRound = nextRound;
        escalated = true;
        nextStatus = 'review';
        consensusReached = false;
      }

      verdict = {
        round: verdictRound,
        decision: escalated && req.decision === 'changes_requested' ? 'escalated' : req.decision,
        reviewerPaneId: reviewerPane.id,
        headSha: resolvedHeadSha,
        summary: req.summary,
        createdAt: now,
      };
      updatedVerdicts = upsertVerdict(existingVerdicts, verdict);
      roundVerdicts = updatedVerdicts.filter(
        (v) => v.round === verdictRound && sameSha(v.headSha, resolvedHeadSha),
      );
      for (const vote of roundVerdicts) votesByPane.set(vote.reviewerPaneId, vote);
      if (consensusReached) {
        pendingReviewerPaneIds = [];
      } else {
        pendingReviewerPaneIds = reviewPanes
          .filter((p) => votesByPane.get(p.id)?.decision !== 'approved')
          .map((p) => p.id);
      }
    } else {
      // Multi-review aggregation (`dual_consensus` | `advisor_synthesizes`) with >= 2 review panes
      const shaVerdicts = existingVerdicts.filter((v) => sameSha(v.headSha, resolvedHeadSha));
      if (advisorRulingAtCap) {
        verdictRound = task.reviewRound;
      } else if (requestRound > 0 || (reviewMode === 'advisor_synthesizes' && resolvedHeadSha !== undefined)) {
        verdictRound = this.resolveReviewRound(task, reviewerPane, shaVerdicts, paneById, reviewMode, requestRound, confirmsApprovedRound);
      } else if (shaVerdicts.length > 0) {
        const latestRound = shaVerdicts.reduce((latest, vote) => Math.max(latest, vote.round), 0);
        const resubmittedWithoutSha = resolvedHeadSha === undefined && shaVerdicts.some(
          (vote) => vote.round === latestRound && vote.reviewerPaneId === reviewerPane.id,
        );
        verdictRound = resubmittedWithoutSha ? task.reviewRound + 1 : latestRound;
      }

      for (const prior of shaVerdicts) {
        if (prior.round === verdictRound) votesByPane.set(prior.reviewerPaneId, prior);
      }
      const priorVote = votesByPane.get(reviewerPane.id);
      if (
        isNonAdvisorSynthesis &&
        isApproval && !staleApproval &&
        priorVote?.decision === 'approved' &&
        priorVote.summary === req.summary &&
        reviewPanes.every((p) => votesByPane.has(p.id))
      ) {
        const response: RecordReviewResponse = {
          verdict: priorVote,
          task,
          escalated: false,
          roundVerdicts: [...votesByPane.values()],
          consensusReached: false,
          pendingReviewerPaneIds: [],
        };
        if (synthesisAdvisor && reviewerPane.role === 'review' && !isLateApproval && task.status === 'review') {
          const key = computeSynthesisKey(verdictRound, resolvedHeadSha, reviewPanes, votesByPane);
          const delivery = this.store.getSynthesisDeliveryState(task.id, synthesisAdvisor.id, key);
          const unboundApproval = delivery === 'none' &&
            reviewPanes.every((p) => votesByPane.get(p.id)?.decision === 'approved');
          if (delivery === 'failed_only' || unboundApproval) {
            response.handoff = await this.sendAdvisorSynthesis(
              task, reviewerPane, synthesisAdvisor, priorVote, maxRounds, key,
              formatCollectedReviews(reviewPanes, votesByPane),
            );
          }
        }
        return response;
      }

      if (req.decision === 'changes_requested') {
        // Only the first change request advances the completed-round counter.
        nextRound = Math.max(task.reviewRound, verdictRound);
        escalated = !advisorRework && shouldEscalateReview(verdictRound, maxRounds);
        consensusReached = false;
        if (escalated) {
          nextStatus = 'review';
        } else if (synthesisAdvisor && !req.notifyPaneId) {
          nextStatus = 'review';
          shouldRouteToAdvisorSynthesis = true;
        } else {
          nextStatus = 'active';
        }
      } else if (req.decision === 'escalated') {
        nextRound = Math.max(task.reviewRound, verdictRound);
        escalated = true;
        nextStatus = 'review';
        consensusReached = false;
      }

      verdict = {
        round: verdictRound,
        decision: escalated && req.decision === 'changes_requested' ? 'escalated' : req.decision,
        reviewerPaneId: reviewerPane.id,
        headSha: resolvedHeadSha,
        summary: req.summary,
        createdAt: now,
      };
      updatedVerdicts = upsertVerdict(existingVerdicts, verdict);
      votesByPane.set(reviewerPane.id, verdict);
      roundVerdicts = [...votesByPane.values()];
      if (reviewMode === 'advisor_synthesizes') {
        pendingReviewerPaneIds = reviewPanes
          .filter((p) => !votesByPane.has(p.id))
          .map((p) => p.id);
        if (canApprove) {
          consensusReached = reviewerPane.role === 'advisor';
          if (synthesisAdvisor && reviewerPane.role === 'review' && !isLateApproval) {
            const allReviewersReported = pendingReviewerPaneIds.length === 0;
            const hasRejectionOrEscalation = roundVerdicts.some(
              (v) => v.decision !== 'approved' && paneById.get(v.reviewerPaneId)?.role === 'review',
            );
            shouldRouteToAdvisorSynthesis = allReviewersReported || hasRejectionOrEscalation;
          }
        }
      } else {
        pendingReviewerPaneIds = reviewPanes
          .filter((p) => votesByPane.get(p.id)?.decision !== 'approved')
          .map((p) => p.id);
        consensusReached = canApprove && verdictRound >= requestRound && pendingReviewerPaneIds.length === 0;
      }
    }

    if (appliesApproval) {
      nextStatus = consensusReached ? 'ready' : 'review';
      if (consensusReached) {
        nextRound = Math.max(task.reviewRound, verdictRound);
        nextReviewedSha = resolvedHeadSha ?? task.reviewedSha;
      }
    }

    const shouldClearStaleEscalation = !escalated && (advisorRework || (
      appliesApproval && consensusReached &&
      Boolean(task.metadata?.escalatedToAdvisor || task.metadata?.needsHumanReview)
    ));

    const approvalReached = req.decision === 'approved' && consensusReached;
    const saved = this.store.updateTaskWith(
      workspaceId,
      task.id,
      {
        status: task.status === 'done' ? task.status : nextStatus,
        reviewRound: nextRound,
        reviewedSha: nextReviewedSha,
        lastReviewVerdict: isApproval && !appliesApproval ? task.lastReviewVerdict : verdict,
        reviewVerdicts: updatedVerdicts,
        ...(escalated
          ? {
              metadata: {
                ...task.metadata,
                escalatedToAdvisor: true,
                ...(advisorPane ? {} : { needsHumanReview: true }),
              },
            }
          : shouldClearStaleEscalation
            ? {
                metadata: {
                  ...task.metadata,
                  escalatedToAdvisor: false,
                  needsHumanReview: false,
                },
              }
            : {}),
      },
      reviewerPane.name,
      (previous, updated) => {
        const kinds = resolveStaleAlertKindsForTaskTransition(previous, updated, shouldClearStaleEscalation, false);
        const acknowledgedAlerts = this.store.acknowledgeAlertsByTask(workspaceId, updated.id, kinds);
        this.store.addTaskEvent({
          taskId: updated.id,
          workspaceId,
          type: 'review_recorded',
          actor: reviewerPane.name,
          summary: `Review round ${verdictRound}: ${req.decision} — ${req.summary}`,
          payload: {
            round: verdictRound,
            decision: req.decision,
            headSha: resolvedHeadSha,
            reviewMode,
            consensusReached,
            pendingReviewerPaneIds,
          },
        });

        let mergeReadyAlert: Alert | undefined;
        if (!escalated && !(shouldRouteToAdvisorSynthesis && advisorPane) &&
          approvalReached && !updated.archived && updated.status !== 'done') {
          mergeReadyAlert = this.store.createAlert({
            workspaceId,
            taskId: updated.id,
            kind: 'merge_ready',
            severity: 'info',
            title: `Ready to merge: ${updated.title}`,
            message: `Approved by ${reviewerPane.name}${resolvedHeadSha ? ` at SHA ${resolvedHeadSha.slice(0, 8)}` : ''}.`,
            paneId: reviewerPane.id,
          });
        }
        return { task: updated, acknowledgedAlerts, mergeReadyAlert };
      },
    );

    if (!saved) throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${task.id} not found.`);
    task = saved.task;
    for (const alert of saved.acknowledgedAlerts) this.callbacks.onAlertUpdated?.(workspaceId, alert);
    if (saved.mergeReadyAlert) this.callbacks.onAlertCreated?.(workspaceId, saved.mergeReadyAlert);

    if (escalated) {
      if (advisorPane) {
        const languageReminder = buildHandoffLanguageReminder(workspace.agentLanguage);
        const escalationMsg = manualEscalation
          ? `[Advisor Escalation] Task "${task.title}" (${task.id}) escalated by ${reviewerPane.name}: ${req.summary}`
          : `[Escalation R${verdictRound}/${maxRounds}] Task "${task.title}" (${task.id}) review verdict (${req.decision}): ${req.summary}`;
        const escalationBody = synthesisAdvisor
          ? `${escalationMsg}\n${formatCollectedReviews(reviewPanes, votesByPane)}\n${languageReminder}`
          : `${escalationMsg}\n${languageReminder}`;

        handoff = await this.sendToPane(
          workspaceId,
          advisorPane.id,
          {
            text: attachTaskContext(escalationBody, task),
            submit: true,
            respectDraftShield: true,
            fromPaneId: reviewerPane.id,
            kind: 'advisor_escalation',
            taskId: task.id,
          },
          {
            fromRole: reviewerPane.role,
            round: verdictRound,
            synthesisKey: computeSynthesisKey(verdictRound, resolvedHeadSha, reviewPanes, votesByPane),
            maxRounds,
            escalatedToAdvisor: true,
            skipTaskContextPrefix: true,
          },
        );

        this.store.addTaskEvent({
          taskId: task.id,
          workspaceId,
          type: 'escalated',
          actor: reviewerPane.name,
          summary: manualEscalation
            ? `Escalated to Advisor (${advisorPane.name}): ${req.summary.slice(0, 120)}`
            : `Auto-escalated to Advisor (${advisorPane.name}) after review round ${verdictRound}/${maxRounds}`,
          payload: {
            round: verdictRound,
            maxRounds,
            handoffId: handoff.id,
            advisorPaneId: advisorPane.id,
          },
        });

        this.publishTaskReviewAlert(task, {
          kind: 'review_escalated',
          severity: 'warning',
          title: `Review escalated to Advisor: ${task.title}`,
          message: `Round ${verdictRound}/${maxRounds} (${req.decision}): ${req.summary}`,
          paneId: advisorPane.id,
        });
      } else {
        // No Advisor pane configured (e.g. 2-Pane Dev+Review): NEVER self-loop back to reviewerPane!
        this.store.addTaskEvent({
          taskId: task.id,
          workspaceId,
          type: 'escalated',
          actor: reviewerPane.name,
          summary: manualEscalation
            ? `Escalated by ${reviewerPane.name} (no Advisor pane configured; human review needed)`
            : `Review cap reached (${verdictRound}/${maxRounds}) with no Advisor pane configured; human review needed`,
          payload: {
            round: verdictRound,
            maxRounds,
            noAdvisorPane: true,
          },
        });

        this.publishTaskReviewAlert(task, {
          kind: 'review_escalated',
          severity: 'warning',
          title: `Human review needed (no Advisor pane): ${task.title}`,
          message: `No Advisor pane is present in this workspace. Round ${verdictRound}/${maxRounds} (${req.decision}): ${req.summary}`,
        });
      }
    } else if (shouldRouteToAdvisorSynthesis && advisorPane) {
      handoff = await this.sendAdvisorSynthesis(
        task, reviewerPane, advisorPane, verdict, maxRounds,
        computeSynthesisKey(verdictRound, resolvedHeadSha, reviewPanes, votesByPane),
        formatCollectedReviews(reviewPanes, votesByPane),
        workspace.agentLanguage,
      );
    } else if (approvalReached) {
      if (req.notifyPaneId) {
        handoff = await this.sendToPane(
          workspaceId,
          req.notifyPaneId,
          {
            text: attachTaskContext(
              `[Review Approved] Task "${task.title}" (${task.id}): ${req.summary}`,
              task,
            ),
            submit: true,
            respectDraftShield: true,
            fromPaneId: reviewerPane.id,
            kind: 'review_approved',
            taskId: task.id,
          },
          {
            fromRole: reviewerPane.role,
            round: verdictRound,
            maxRounds,
            escalatedToAdvisor: false,
            skipTaskContextPrefix: true,
          },
        );
      }
    } else if (req.notifyPaneId && !isLateApproval && (!isApproval || (canApprove && !synthesisAdvisor))) {
      const notifyPane = this.store.getPaneInWorkspace(workspaceId, req.notifyPaneId);
      handoff = await this.sendToPane(
        workspaceId,
        req.notifyPaneId,
        {
          text: attachTaskContext(
            req.decision === 'approved'
              ? `[Review R${verdictRound} Approved (awaiting remaining reviewers)] Task "${task.title}" (${task.id}): ${req.summary}`
              : `[Review R${verdictRound}/${maxRounds} Changes Requested] Task "${task.title}": ${req.summary}`,
            task,
            { toRole: notifyPane?.role, repoPath: workspace.repoPath },
          ),
          submit: true,
          respectDraftShield: true,
          fromPaneId: reviewerPane.id,
          kind: req.decision === 'approved' ? 'review_approved' : 'review_feedback',
          taskId: task.id,
        },
        {
          fromRole: reviewerPane.role,
          round: verdictRound,
          maxRounds,
          escalatedToAdvisor: false,
          skipTaskContextPrefix: true,
        },
      );
    }

    const currentTask = this.store.getTask(task.id);
    if (currentTask) this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', currentTask);

    return {
      verdict,
      task: currentTask ?? task,
      escalated,
      handoff,
      roundVerdicts,
      consensusReached,
      pendingReviewerPaneIds,
    };
  }
}
