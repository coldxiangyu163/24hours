import { advisorTaskGuidance } from './taskGuidance.js';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  DEFAULT_DRAFT_WAIT_MS,
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_REVIEW_MODE,
  buildHandoffLanguageReminder,
  EXTERNAL_PR_ADVISOR_GUIDANCE,
  EXTERNAL_PR_READ_ONLY_GUIDANCE,
  getTaskExternalPr,
  orderId,
  getTaskReviewDecision,
  getTaskUserFeedback,
  latestReviewerVerdict,
  verdictRevision,
  feedbackIdForRequest,
  resolvePanePromptAdapterSupport,
  evaluateUserFeedbackGate,
  USER_FEEDBACK_METADATA_KEY,
  getTaskWorkflowRequirements,
  hasNewExternalPrHead,
  isDraftShieldActive,
  isPaneBlockedForAutomatedDelivery,
  isExternalPrTask,
  normalizeExternalPrHeadSha,
  normalizeFullGitSha,
  preferredPaneForRole,
  resolveEffectiveReviewMode,
  shouldEscalateReview,
  type AddUserFeedbackRequest,
  type AddUserFeedbackResponse,
  type AgentLanguage,
  type Alert,
  type CreateHandoffRequest,
  type CreateHandoffResponse,
  type HandoffEvent,
  type ExternalPrRef,
  type ExternalPrActionRequest,
  type ExternalPrRemoteCompletion,
  type HandoffKind,
  type MergeAuthority,
  type PaneConfig,
  type RecordDecisionRequest,
  type RecordDecisionResponse,
  type RecordReviewRequest,
  type RecordReviewResponse,
  type ResolveUserFeedbackRequest,
  type ResolveUserFeedbackResponse,
  type UserFeedbackEntry,
  type UserFeedbackResolution,
  type ReviewVerdict,
  type ReviewMode,
  type ScheduleExternalPrReviewResponse,
  type SendPaneMessageRequest,
  type SyncExternalPrStatusResponse,
  type Task,
  type TaskEvent,
  type TaskReviewDecision,
  type TaskAttachment,
  type TaskStatus,
  type TransferTaskRequest,
  type TransferTaskResponse,
  type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError, taskTransferConflict } from './errors.js';
import { readExternalPrStatus, runExternalPrGh } from './externalPrGitHub.js';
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

export interface WorkspaceWorkflowChange {
  reason:
    | 'workspace_policy_updated'
    | 'pane_created'
    | 'pane_updated'
    | 'pane_deleted'
    | 'manual';
  previousReviewMode?: ReviewMode;
  previousMergeAuthority?: MergeAuthority;
  previousMaxReviewRounds?: number;
  changedPane?: {
    id: string;
    name: string;
    previousRole?: PaneConfig['role'];
    role?: PaneConfig['role'];
  };
}

export interface WorkspaceReconciliationResult {
  workspaceId: string;
  promotedTaskIds: string[];
  synthesizedTaskIds: string[];
  mergeRemindedTaskIds: string[];
  acknowledgedAlertIds: string[];
  topologyNotified: boolean;
}

interface ReviewHead {
  git: boolean;
  sha?: string;
}

interface SendToPaneContext {
  /** Only direct terminal requests may target a command interpreter. All
   * daemon-generated notices, review summaries and patrols are prompts. */
  directInput?: boolean;
  fromRole?: HandoffEvent['fromRole'];
  taskEventActor?: string;
  round?: number;
  synthesisKey?: string;
  maxRounds?: number;
  escalatedToAdvisor?: boolean;
  skipTaskContextPrefix?: boolean;
  worktreeReady?: boolean;
  shellText?: string;
}

const EXTERNAL_PR_HEAD_HISTORY_LIMIT = 32;

function bindExternalPrObservation(
  pr: ExternalPrRef, remote: { headSha: string; checkedAt: string }, reopeningClosed = false,
): ExternalPrRef {
  const { observedAt, ...ref } = pr;
  const matches = ref.headSha && remote.headSha.startsWith(ref.headSha);
  return {
    ...ref,
    headSha: ref.headSha || reopeningClosed ? remote.headSha : undefined,
    headObservedAt: (matches ? observedAt : undefined) ?? remote.checkedAt,
  };
}

function rejectTerminalExternalPr(pr: ExternalPrRef, remote: ExternalPrRemoteCompletion, task?: Task): never {
  const merged = remote.state === 'MERGED';
  throw new DaemonHttpError(409, merged ? 'EXTERNAL_PR_REMOTE_MERGED' : 'EXTERNAL_PR_REMOTE_CLOSED',
    `PR #${pr.number} was ${merged ? 'merged' : 'closed'} on GitHub.`, task ? { task } : undefined);
}

function matchesReviewHead(head: ReviewHead, sha: string | undefined): boolean {
  return !head.git || Boolean(head.sha && head.sha === sha);
}

function hasBoundReviewHead(task: Task): boolean {
  return Boolean(task.branchName?.trim() || task.worktreePath);
}

function isClosedTask(task: Task): boolean {
  return task.archived || task.status === 'done' || Boolean(task.mergedSha);
}

function assertDispatchOpen(task: Task, kind: HandoffKind | undefined): void {
  if (isClosedTask(task) &&
      kind !== 'review_approved' && kind !== 'advisor_escalation' && kind !== 'human_note') {
    throw new DaemonHttpError(409, 'TASK_CLOSED', 'This task is complete or archived. Reopen it before dispatching work.');
  }
}

function formatTaskContextHeader(
  task: Task,
  options?: { toRole?: PaneConfig['role']; repoPath?: string },
): string {
  const parts = [`Task: ${task.id}`];
  const managed = orderId(task);
  if (managed) parts.push('Work order: ' + managed);
  if (task.branchName) parts.push(`Branch: ${task.branchName}`);
  if (task.worktreePath) parts.push(`Worktree: ${task.worktreePath}`);
  const header = `[${parts.join(' | ')}]`;
  if (
    options?.toRole === 'dev' &&
    task.worktreePath &&
    options.repoPath &&
    resolve(task.worktreePath) !== resolve(options.repoPath)
  ) {
    return [
      header,
      `[IMPORTANT: Work ONLY inside ${task.worktreePath}. NEVER modify files in the main repository checkout ${options.repoPath}.]`,
      `[Commit repo: always bind commit.draft({ repo: ${JSON.stringify(task.worktreePath)} }); never omit repo or rely on process.chdir. d.only, pre-commit hooks, HEAD reads, and Review handoff (full SHA) must all use that task worktree repo.]`,
    ].join('\n');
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

const USER_FEEDBACK_CONTEXT_MARKER = '[User feedback]';

function formatTaskFeedbackContext(task: Task): string {
  const entries = getTaskUserFeedback(task);
  if (entries.length === 0) return '';
  const lines = [USER_FEEDBACK_CONTEXT_MARKER];
  for (const entry of entries) {
    lines.push(
      `- [${entry.kind}/${entry.status}] ${entry.id} @ ${entry.createdAt}: ${JSON.stringify(entry.text)}`,
    );
    if (entry.resolution) {
      lines.push(
        `  Resolved @ ${entry.resolution.headSha.slice(0, 8)} by ${entry.resolution.resolvedBy.type}${entry.resolution.resolvedBy.paneName ? ` (${entry.resolution.resolvedBy.paneName})` : ''}: ${entry.resolution.conclusion} | evidence: ${entry.resolution.evidence}`,
      );
    }
  }
  return lines.join('\n');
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
  const feedbackBlock = formatTaskFeedbackContext(task);
  const withFeedback = feedbackBlock && !withHeader.includes(USER_FEEDBACK_CONTEXT_MARKER)
    ? `${withHeader}\n${feedbackBlock}`
    : withHeader;
  const mergedAttachments = mergeUniqueAttachments(task.attachments, options?.extraAttachments);
  return appendMissingAttachments(withFeedback, mergedAttachments);
}

function assertRecipient(
  pane: PaneConfig | undefined,
  expected: Pick<PaneConfig, 'role' | 'adapterId'> | undefined,
): void {
  if (expected && (!pane || pane.role !== expected.role || pane.adapterId !== expected.adapterId)) {
    throw new DaemonHttpError(409, 'PANE_TARGET_CHANGED', 'The recipient changed. Select a recipient again.');
  }
}

function assertReviewRevision(task: Task, req: RecordReviewRequest) {
  if (req.expectedVerdictRevision === undefined) return;
  const latest = latestReviewerVerdict(task, req.reviewerPaneId);
  if (verdictRevision(latest) !== req.expectedVerdictRevision) {
    throw new DaemonHttpError(409, 'REVIEW_UPDATED', 'Check the newer verdict from this reviewer first.');
  }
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
    extra: SendToPaneContext = { directInput: true },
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

    assertRecipient(toPane, req.expectedRecipient);
    const fromPane = req.fromPaneId
      ? this.store.getPaneInWorkspace(workspaceId, req.fromPaneId)
      : undefined;

    const willFailBlocked = this.isPaneBlockedForDelivery(toPane, req.allowWhenBlocked);

    let effectiveText = req.text;
    const externalPr = task && getTaskExternalPr(task);
    if (externalPr && toPane.role !== 'review' && toPane.role !== 'advisor') {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_READ_ONLY', 'An external PR can only be sent to a Review or Advisor pane.');
    }
    let preparationError: string | undefined;
    if (task) {
      assertDispatchOpen(task, req.kind);
      if (!extra.worktreeReady && !externalPr && !willFailBlocked && !isClosedTask(task) &&
        workspace.worktreeEnabled && (toPane.role === 'dev' || (req.kind === 'assign' && toPane.role !== 'advisor' && toPane.role !== 'review')) &&
        (task.worktreePath || await this.gitManager.isGitRepo(workspace.repoPath))) {
        try {
          task = this.requireTask(workspaceId, task.id);
          if (!isClosedTask(task)) await this.gitManager.ensureTaskWorktree(workspace, task);
        } catch (err) {
          preparationError = err instanceof Error ? err.message : String(err);
        }
        task = this.requireTask(workspaceId, task.id);
        assertDispatchOpen(task, req.kind);
      }
      if (!extra.skipTaskContextPrefix && req.kind !== 'patrol_wake') {
        effectiveText = attachTaskContext(req.text, task, {
          toRole: isClosedTask(task) ? undefined : toPane.role,
          repoPath: workspace.repoPath,
          extraAttachments: req.attachments,
        });
      } else if (req.attachments && req.attachments.length > 0) {
        effectiveText = appendMissingAttachments(effectiveText, req.attachments);
      }
    } else if (req.attachments && req.attachments.length > 0) {
      effectiveText = appendMissingAttachments(effectiveText, req.attachments);
    }

    if (task && !externalPr && !orderId(task) && toPane.adapterId !== 'shell' && req.kind !== 'patrol_wake') {
      if (toPane.role === 'advisor') {
        effectiveText = [effectiveText, ...advisorTaskGuidance(workspace, [task])].join('\n');
      } else if (toPane.role === 'review' && req.kind === 'review_request' &&
          resolvePanePromptAdapterSupport(toPane.adapterId).level === 'unsupported') {
        effectiveText += `\nInspect the task diff read-only. Record a verdict with 24h tasks review ${task.id} <decision> "..." --sha <full-head>.`;
      }
    }

    if (task && externalPr && req.kind === 'review_request' && toPane.role === 'review') {
      const binding = externalPr.headSha
        ? `Verify the current PR HEAD matches ${externalPr.headSha}. Pass the full PR HEAD from gh pr view to --sha.`
        : 'Use --sha with the full PR HEAD from gh pr view.';
      effectiveText = [
        `[External PR read-only review] ${externalPr.url}`,
        EXTERNAL_PR_READ_ONLY_GUIDANCE,
        `Record the verdict with 24h tasks review ${task.id}. ${binding}`,
        buildHandoffLanguageReminder(workspace.agentLanguage),
        effectiveText,
      ].join('\n');
    }

    const effectiveAttachments = mergeUniqueAttachments(
      req.kind !== 'patrol_wake' ? task?.attachments : undefined,
      req.attachments,
    );

    // Directory preparation can yield to a live team edit.
    assertRecipient(this.store.getPaneInWorkspace(workspaceId, paneId), toPane);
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
      deliveryStatus: preparationError ? 'failed' : 'queued',
      deliveryError: preparationError,
      respectDraftShield: req.respectDraftShield ?? true,
      waitForIdle: req.waitForIdle ?? false,
    });

    if (preparationError) {
      this.callbacks.onHandoffCreated?.(workspaceId, handoff);
      return handoff;
    }
    let latest: HandoffEvent | undefined;
    const deliveryEventActor = extra.taskEventActor ?? 'daemon';
    const initialResult = this.ptyManager.sendAutomatedMessage({
      explicitReceipt: !!task && !!orderId(task),
      generatedPrompt: !extra.directInput || Boolean(req.expectedRecipient),
      workspaceId,
      paneId: toPane.id,
      handoffId: handoff.id,
      taskId: handoff.taskId,
      taskContext: task && !isClosedTask(task) ? {
        worktreePath: task.worktreePath, branchName: task.branchName, align: toPane.role === 'dev' && req.kind !== 'review_approved',
        shellText: extra.shellText ?? req.text,
      } : undefined,
      onWriteStart: (deferred) => this.store.markHandoffWriting(handoff.id, deferred, !!task && !!orderId(task)),
      onWriteFinished: () => {
        const finished = this.store.finishHandoffWrite(handoff.id);
        // Publish a newer receipt after the actual last chunk or Enter, even
        // if the original HTTP response has already returned.
        if (finished) {
          latest = finished;
          this.callbacks.onHandoffCreated?.(workspaceId, finished);
        }
      },
      text: effectiveText,
      submit: req.submit ?? true,
      respectDraftShield: req.respectDraftShield ?? true,
      allowWhenBlocked: req.allowWhenBlocked === true,
      waitForIdle: req.waitForIdle ?? false,
      queueIfStopped: req.queueIfStopped,
      deliveryMode: req.deliveryMode,
      onUpdate: (update) => {
        try {
          const updated = this.store.updateHandoff(handoff.id, update);
          if (updated) {
            latest = updated;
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
              actor: deliveryEventActor,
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
              actor: deliveryEventActor,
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

    if (latest) return latest;
    const saved = this.store.updateHandoff(handoff.id, initialResult) ?? handoff;
    this.callbacks.onHandoffCreated?.(workspaceId, saved);
    return saved;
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
  private readonly workspaceReconcileLocks = new Map<string, Promise<unknown>>();

  private async withWorkspaceReconcileLock<T>(
    workspaceId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const prev = this.workspaceReconcileLocks.get(workspaceId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    const tail = prev.then(
      () => gate,
      () => gate,
    );
    this.workspaceReconcileLocks.set(workspaceId, tail);
    await prev.catch(() => {});
    try {
      return await run();
    } finally {
      release();
      if (this.workspaceReconcileLocks.get(workspaceId) === tail) {
        this.workspaceReconcileLocks.delete(workspaceId);
      }
    }
  }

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

  async runTaskExclusive<T>(workspaceId: string, taskRef: string, run: (task: Task) => Promise<T>): Promise<T> {
    const { id } = this.requireTask(workspaceId, taskRef);
    return this.withTaskReviewLock(id, () => this.runTaskOperation(workspaceId, id, run));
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
    const externalPr = getTaskExternalPr(task);
    if (externalPr) return { git: true, sha: externalPr.headSha };
    const worktree = task.worktreePath && await this.gitManager.isGitRepo(task.worktreePath)
      ? task.worktreePath : undefined;
    if (!worktree && !(await this.gitManager.isGitRepo(repoPath))) return { git: false };
    const dir = worktree ?? repoPath;
    const ref = task.branchName ? 'refs/heads/' + task.branchName : 'HEAD';
    const sha = await this.gitManager.getHeadSha(dir, ref).catch(() => undefined);
    return { git: true, sha };
  }

  async scheduleExternalPrReview(
    workspaceId: string,
    pr: ExternalPrRef,
  ): Promise<ScheduleExternalPrReviewResponse> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found.`);

    let existing = this.store.findExternalPrTask(workspaceId, pr.repo, pr.number);
    if (!existing) {
      const remote = await readExternalPrStatus(pr);
      // The remote read yields to other requests. Recheck before inserting the first card.
      existing = this.store.findExternalPrTask(workspaceId, pr.repo, pr.number);
      if (!existing) {
        if (remote.state !== 'OPEN') rejectTerminalExternalPr(pr, remote);
        const advisor = this.requireExternalPrReviewTeam(workspace);
        const ref = bindExternalPrObservation(pr, remote);
        const externalPr = { ...ref, ...(ref.headSha ? { seenHeadShas: [ref.headSha] } : {}) };
        const task = this.store.createTask(workspaceId, {
          title: pr.title ?? `${pr.repo}#${pr.number}`,
          status: 'review',
          assignedPaneId: advisor.id,
          metadata: { externalPr },
        })!;
        this.callbacks.onBoardUpdated?.(workspaceId, 'task_created', task);
        const handoff = await this.notifyAdvisorOfExternalPr(workspace, advisor, task, externalPr);
        return { task, action: 'created', handoff };
      }
    }

    const { id } = existing;
    const scheduled = await this.withTaskReviewLock<ScheduleExternalPrReviewResponse | undefined>(id, async () => {
      const before = this.store.getTask(id);
      if (!before || before.archived) return;
      if (before.status === 'done' && getTaskExternalPr(before)?.remoteCompletion?.state !== 'CLOSED') {
        return { task: before, action: 'existing' };
      }

      const remote = await readExternalPrStatus(pr);
      const task = this.store.getTask(id);
      if (!task || task.archived) return;
      const prior = getTaskExternalPr(task)!;
      if (remote.state !== 'OPEN') {
        const completed = task.status === 'done' ? task : this.completeExternalPrFromGitHub(task, prior, remote);
        rejectTerminalExternalPr(pr, remote, completed);
      }
      const reopeningClosed = task.status === 'done' && prior.remoteCompletion?.state === 'CLOSED';
      if (task.status === 'done' && !reopeningClosed) return { task, action: 'existing' };
      const ref = bindExternalPrObservation(pr, remote, reopeningClosed);
      if (!reopeningClosed && !hasNewExternalPrHead(prior, { headSha: ref.headSha, observedAt: pr.observedAt })) {
        const canRetry = task.status === 'review' && (!prior.headSha || remote.headSha.startsWith(prior.headSha));
        const advisor = canRetry ? preferredPaneForRole(workspace.panes, 'advisor') : undefined;
        const handoff = advisor ? await this.notifyAdvisorOfExternalPr(workspace, advisor, task, prior) : undefined;
        return { task, action: 'existing', handoff };
      }

      const advisor = this.requireExternalPrReviewTeam(workspace);
      const seenHeads = new Set(prior.seenHeadShas);
      if (prior.headSha) seenHeads.add(prior.headSha);
      if (ref.headSha) seenHeads.add(ref.headSha);
      const externalPr = {
        ...prior, ...ref,
        seenHeadShas: [...seenHeads].slice(-EXTERNAL_PR_HEAD_HISTORY_LIMIT),
        draftReviewComment: undefined,
        changesRequest: undefined,
        remoteCompletion: undefined,
      };
      const updated = this.store.updateTaskWith(workspaceId, task.id, {
        status: 'review',
        title: pr.title ?? task.title,
        assignedPaneId: advisor.id,
        conclusion: null,
        reviewedSha: null,
        lastReviewVerdict: null,
        reviewVerdicts: null,
        reviewRound: Math.max(1, task.reviewRound) + 1,
        metadata: { ...task.metadata, externalPr },
      }, 'user', (_previous, next) => {
        this.store.addTaskEvent({
          workspaceId, taskId: next.id, type: 'comment', actor: 'user',
          summary: reopeningClosed ? 'External PR reopened on GitHub. Review resumed.' : `External PR updated to ${ref.headSha}. Review reopened.`,
          payload: { previousHeadSha: prior.headSha, headSha: ref.headSha },
        });
        return next;
      })!;
      this.ptyManager.cancelDeliveriesForTask(workspaceId, task.id, 'The external PR HEAD changed.');
      this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', updated);
      const handoff = await this.notifyAdvisorOfExternalPr(workspace, advisor, updated, externalPr);
      return { task: updated, action: 'reopened', handoff };
    });
    return scheduled ?? this.scheduleExternalPrReview(workspaceId, pr);
  }

  async syncExternalPrStatus(workspaceId: string, taskId: string, signal?: AbortSignal): Promise<SyncExternalPrStatusResponse> {
    return this.withTaskReviewLock(taskId, () => {
      signal?.throwIfAborted();
      return this.runTaskOperation(workspaceId, taskId, async (task) => {
        const pr = getTaskExternalPr(task);
        if (!pr || task.archived) {
          throw new DaemonHttpError(409, 'EXTERNAL_PR_ACTION_UNAVAILABLE', 'This task cannot sync PR status.');
        }
        if (task.status === 'done') {
          const state = pr.remoteCompletion?.state ?? (pr.merge ? 'MERGED' : undefined);
          if (state) return { state, task };
          throw new DaemonHttpError(409, 'EXTERNAL_PR_ACTION_UNAVAILABLE', 'This task is already complete.');
        }

        const remote = await readExternalPrStatus(pr);
        signal?.throwIfAborted();
        const current = this.requireTask(workspaceId, taskId);
        if (current.archived || current.status === 'done' || remote.state === 'OPEN') {
          return { state: remote.state, task: current };
        }
        return { state: remote.state, task: this.completeExternalPrFromGitHub(current, pr, remote) };
      });
    });
  }

  private completeExternalPrFromGitHub(task: Task, pr: ExternalPrRef, remoteCompletion: ExternalPrRemoteCompletion): Task {
    const merged = remoteCompletion.state === 'MERGED';
    return this.saveExternalPrAction(task, { ...pr, remoteCompletion }, 'done', {
      type: merged ? 'merged' : 'comment',
      summary: merged ? 'External PR merged on GitHub.' : 'External PR closed on GitHub without merging.',
      payload: { action: 'sync_status', url: pr.url, ...remoteCompletion },
    });
  }

  async runExternalPrAction(workspaceId: string, taskId: string, req: ExternalPrActionRequest): Promise<Task> {
    // External writes, scheduled HEAD updates, and verdicts share the same task lock.
    return this.withTaskReviewLock(taskId, () =>
      this.runTaskOperation(workspaceId, taskId, (task) => this.applyExternalPrAction(task, req)),
    );
  }

  private async applyExternalPrAction(task: Task, req: ExternalPrActionRequest): Promise<Task> {
    const pr = getTaskExternalPr(task);
    if (!pr || task.archived || (task.status === 'done' && req.action !== 'mark_done')) {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_ACTION_UNAVAILABLE', 'This task is unavailable for external PR actions.');
    }
    if (req.action === 'mark_done') {
      if (task.status === 'done') return task;
      return this.saveExternalPrAction(task, pr, 'done', {
        type: 'comment', summary: 'External PR marked complete by hand.', payload: { action: req.action, url: pr.url },
      });
    }

    const headSha = normalizeExternalPrHeadSha(req.headSha);
    if (!headSha || (normalizeExternalPrHeadSha(pr.headSha) !== headSha && !(req.action === 'request_changes' && pr.headSha?.startsWith(headSha)))) {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_HEAD_CHANGED', 'The submitted SHA does not match the current PR review.');
    }
    if (req.action === 'request_changes') {
      if (pr.changesRequest) {
        throw new DaemonHttpError(409, 'EXTERNAL_PR_CHANGES_ALREADY_REQUESTED', 'Changes were already requested for this PR HEAD.');
      }
      const remoteHead = normalizeExternalPrHeadSha(await runExternalPrGh(pr, 'view', ['--json', 'headRefOid', '--jq', '.headRefOid']));
      if (remoteHead?.length !== 40 || !remoteHead.startsWith(headSha)) {
        throw new DaemonHttpError(409, 'EXTERNAL_PR_HEAD_CHANGED', 'The PR HEAD on GitHub has changed. Review the new commit first.');
      }
      const current = this.requireTask(task.workspaceId, task.id);
      if (current.archived || current.status === 'done') {
        throw new DaemonHttpError(409, 'EXTERNAL_PR_ACTION_UNAVAILABLE', 'This task is unavailable for external PR actions.');
      }
      const key = 'request-changes:' + task.id;
      const pending = this.store.loadOperation<{ head: string; comment: string; startedAt: string; submittedAt?: string }>(key);
      const operation = pending?.head === remoteHead ? pending : {
        head: remoteHead, comment: req.comment, startedAt: new Date().toISOString(),
      };
      if (operation === pending) {
        if (operation.comment !== req.comment) throw new DaemonHttpError(409, 'EXTERNAL_PR_REVIEW_PENDING', 'Check the previous change request on GitHub before editing it.');
        if (!operation.submittedAt) {
          const raw = await runExternalPrGh(pr, 'view', ['--json', 'reviews']);
          const { reviews } = JSON.parse(raw) as { reviews: { state: string; commit?: { oid: string }; body: string; submittedAt: string }[] };
          operation.submittedAt = reviews.find((review) => review.state === 'CHANGES_REQUESTED' && review.commit?.oid === remoteHead &&
            review.body === operation.comment && Date.parse(review.submittedAt) >= Date.parse(operation.startedAt) - 1000)?.submittedAt;
          if (!operation.submittedAt) throw new DaemonHttpError(409, 'EXTERNAL_PR_REVIEW_PENDING', 'Delivery is unconfirmed. Check GitHub before taking further action.');
        }
      } else {
        this.store.saveOperation(key, operation);
        await runExternalPrGh(pr, 'review', ['--request-changes', '--body', req.comment]);
        operation.submittedAt = new Date().toISOString();
      }
      this.store.saveOperation(key, operation);
      const changesRequest = { headSha: remoteHead, submittedAt: operation.submittedAt };
      return this.saveExternalPrAction(task, { ...pr, headSha: remoteHead, headObservedAt: operation.startedAt, draftReviewComment: req.comment, changesRequest }, 'active', {
        type: 'comment', summary: 'Requested changes on GitHub. Waiting for a new commit.',
        payload: { action: req.action, url: pr.url, ...changesRequest, comment: req.comment },
      });
    }

    if (headSha.length !== 40) {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_FULL_HEAD_REQUIRED', 'A full 40-character PR HEAD is required to merge.');
    }
    await runExternalPrGh(pr, 'merge', [`--${req.strategy}`, '--match-head-commit', headSha]);
    // GitHub can accept the merge request into a queue without having merged the PR yet.
    const remote = await readExternalPrStatus(pr);
    if (remote.state !== 'MERGED') {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_MERGE_PENDING', 'GitHub has not merged this PR yet. Check its status on GitHub.');
    }
    if (remote.headSha !== headSha) {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_HEAD_CHANGED', 'The PR merged on GitHub with a different HEAD.');
    }
    const merge = {
      headSha, strategy: req.strategy, mergedAt: remote.mergedAt ?? remote.checkedAt, mergedSha: remote.mergedSha,
    };
    return this.saveExternalPrAction(task, { ...pr, merge }, 'done', {
      type: 'merged', summary: 'Merged external PR on GitHub.', payload: { action: req.action, url: pr.url, ...merge },
    });
  }

  private saveExternalPrAction(
    task: Task,
    externalPr: ExternalPrRef,
    status: 'active' | 'done',
    event: Pick<TaskEvent, 'type' | 'summary' | 'payload'>,
  ): Task {
    const { workspaceId, id } = task;
    const current = this.requireTask(workspaceId, id);
    const syncedFromGitHub = Boolean(externalPr.remoteCompletion);
    const actor = syncedFromGitHub ? 'github' : 'user';
    const saved = this.store.updateTaskWith(workspaceId, id, {
      status: current.status === 'done' ? 'done' : status,
      ...(syncedFromGitHub ? { assignedPaneId: null } : {}),
      metadata: { ...current.metadata, externalPr },
    }, actor, (previous, updated) => {
      this.store.addTaskEvent({ ...event, workspaceId, taskId: id, actor });
      if (externalPr.changesRequest || status === 'done') this.store.saveOperation('request-changes:' + id, null);
      const kinds = syncedFromGitHub ? undefined : resolveStaleAlertKindsForTaskTransition(previous, updated, false, false);
      return { task: updated, acknowledgedAlerts: this.store.acknowledgeAlertsByTask(workspaceId, id, kinds) };
    })!;
    if (saved.task.status === 'done' || externalPr.changesRequest) {
      this.ptyManager.clearActiveTaskForTaskId(workspaceId, id);
      this.ptyManager.cancelDeliveriesForTask(workspaceId, id, 'The external PR review is complete.');
    }
    for (const alert of saved.acknowledgedAlerts) this.callbacks.onAlertUpdated?.(workspaceId, alert);
    this.callbacks.onBoardUpdated?.(workspaceId, event.type === 'merged' ? 'task_merged' : 'task_updated', saved.task);
    return saved.task;
  }

  private requireExternalPrReviewTeam(workspace: WorkspaceConfig): PaneConfig {
    const advisor = preferredPaneForRole(workspace.panes, 'advisor');
    if (!advisor || !workspace.panes.some((pane) => pane.role === 'review')) {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_REVIEW_TEAM_REQUIRED', 'Arrange PR reviews in a workspace with an Advisor and a Review pane.');
    }
    return advisor;
  }

  private async notifyAdvisorOfExternalPr(
    workspace: WorkspaceConfig, advisor: PaneConfig, task: Task, pr: ExternalPrRef,
  ): Promise<HandoffEvent | undefined> {
    const round = Math.max(1, task.reviewRound);
    const synthesisKey = `external_pr_intake:${round}`;
    if (this.store.getSynthesisDeliveryState(task.id, advisor.id, synthesisKey) === 'active_or_delivered') return;
    return this.sendToPane(workspace.id, advisor.id, {
      taskId: task.id,
      kind: 'assign',
      waitForIdle: true,
      queueIfStopped: true,
      text: [
        `[External PR review] ${pr.url}${pr.headSha ? ` @${pr.headSha}` : ''}`,
        EXTERNAL_PR_ADVISOR_GUIDANCE,
        buildHandoffLanguageReminder(workspace.agentLanguage),
      ].join('\n'),
    }, { round, synthesisKey });
  }

  private async applyApprovalHandoff(
    workspace: WorkspaceConfig, taskId: string, fromPane?: PaneConfig,
  ): Promise<Task> {
    let task = this.requireTask(workspace.id, taskId);
    if (isClosedTask(task)) return task;
    if ((workspace.reviewMode ?? DEFAULT_REVIEW_MODE) === 'adaptive') {
      const promotion = await this.evaluateAdaptiveTaskPromotionGate(workspace, task);
      task = this.requireTask(workspace.id, taskId);
      if (isClosedTask(task)) return task;
      const currentWs = this.store.getWorkspace(workspace.id) ?? workspace;
      const escalationFlagsPresent = Boolean(
        task.metadata?.escalatedToAdvisor ||
        task.metadata?.needsHumanReview ||
        task.metadata?.reviewCapExceeded,
      );
      const eligible = Boolean(
        (currentWs.reviewMode ?? DEFAULT_REVIEW_MODE) === 'adaptive' &&
        !escalationFlagsPresent &&
        promotion.headSha &&
        promotion.targetBranch &&
        promotion.targetSha &&
        this.gitManager.evaluateAdaptiveMergeGate(
          currentWs,
          task,
          promotion.headSha,
          promotion.targetBranch,
          promotion.targetSha,
        ).blockers.length === 0,
      );
      const status: TaskStatus = eligible ? 'ready' : 'review';
      const decision = getTaskReviewDecision(task);
      const approvalBinding: Pick<Task, 'reviewedSha'> | undefined =
        eligible && decision && decision.scope !== 'direct' && promotion.headSha && task.reviewedSha !== promotion.headSha
          ? { reviewedSha: promotion.headSha }
          : undefined;
      if (task.status === status && !approvalBinding) return task;
      const previousStatus = task.status;
      const updated = this.updateTaskAndAlerts(
        task,
        { status, ...(approvalBinding ?? {}) },
        fromPane?.name ?? 'daemon',
        false,
      );
      this.callbacks.onBoardUpdated?.(workspace.id, 'task_updated', updated);
      if (eligible && previousStatus !== 'ready' && !updated.archived && updated.status !== 'done') {
        this.publishTaskReviewAlert(updated, {
          kind: 'merge_ready',
          severity: 'info',
          title: `Ready to merge: ${updated.title}`,
          message: `Adaptive merge gate satisfied via approval handoff${promotion.headSha ? ` at SHA ${promotion.headSha.slice(0, 8)}` : ''}.`,
        });
      }
      return updated;
    }
    const mode = resolveEffectiveReviewMode(workspace.reviewMode, task);
    const reviewers = workspace.panes.filter((p) => p.role === 'review');
    const head = await this.resolveReviewHead(task, workspace.repoPath);
    // Votes, round or merge status may have changed during the Git lookup.
    task = this.requireTask(workspace.id, taskId);
    if (isClosedTask(task)) return task;
    let approved = mode === 'single' || reviewers.length < 2;
    let approvalBinding: Partial<Pick<Task, 'reviewRound' | 'reviewedSha'>> | undefined;
    if (!approved) {
      const requestRound = this.store.getLatestReviewRequestRound(taskId);
      const verdicts = this.reviewVerdicts(task);
      const round = verdicts.reduce(
        (latest, vote) => matchesReviewHead(head, vote.headSha) ? Math.max(latest, vote.round) : latest,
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
    if (approved && evaluateUserFeedbackGate(task, head.sha).length > 0) {
      const reviewedSha = head.sha ?? task.reviewedSha;
      approved = false;
      if (reviewedSha && task.reviewedSha !== reviewedSha) {
        approvalBinding = { ...(approvalBinding ?? {}), reviewedSha };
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
    if (isExternalPrTask(source)) {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_READ_ONLY', 'Arrange the external PR from the destination workspace.');
    }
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
    const destination = this.store.getWorkspace(targetWorkspaceId);
    if (!destination) {
      throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace ${targetWorkspaceId} not found.`);
    }

    // A transfer can spend time checking Git and cleaning up. Keep the original
    // recipient, including its client and role, through that entire operation.
    const advisors = destination.panes.filter(p => p.role === 'advisor');
    const advisor = advisors.find(p => p.adapterId !== 'shell') ?? advisors.find(p => p.command?.trim());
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
        if (advisor) {
          const { task, handoff } = await this.handoffTask(targetWorkspaceId, moved.task.id, {
            kind: 'assign',
            toPaneId: advisor.id,
            expectedRecipient: { role: advisor.role, adapterId: advisor.adapterId },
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
    validateCheckout?: (prepared: Task) => Promise<void>,
  ): Promise<CreateHandoffResponse> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) {
      throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found.`);
    }

    const dispatch = (task: Task) => this.performHandoff(workspace, task, req, validateCheckout);
    return req.creationRequestId
      ? this.runTaskExclusive(workspaceId, taskId, dispatch)
      : this.runTaskOperation(workspaceId, taskId, dispatch);
  }

  private async performHandoff(
    workspace: WorkspaceConfig,
    task: Task,
    req: CreateHandoffRequest,
    validateCheckout?: (prepared: Task) => Promise<void>,
  ): Promise<CreateHandoffResponse> {
    const workspaceId = workspace.id;
    assertDispatchOpen(task, req.kind);
    const original = task;
    const checkInitialAssignment = () => {
      if (!req.creationRequestId) return;
      // Preparing a checkout can change timestamps, but must not redirect or
      // submit a request another client edited or already dispatched.
      if (this.store.getTaskByCreationRequest(workspaceId, req.creationRequestId)?.id !== task.id ||
          original.updatedAt !== original.createdAt || task.status !== 'inbox' || task.assignedPaneId ||
          task.title !== original.title || task.description !== original.description ||
          this.store.countHandoffs(workspaceId, { taskId: task.id }) > 0) {
        throw new DaemonHttpError(409, 'TASK_ALREADY_ROUTED', 'Check the existing task before assigning it again.');
      }
    };
    checkInitialAssignment();

    const requestedTarget = this.store.getPaneInWorkspace(workspaceId, req.toPaneId);
    if (!requestedTarget) {
      throw new DaemonHttpError(
        404,
        'PANE_NOT_FOUND',
        `Target pane ${req.toPaneId} not found in workspace ${workspaceId}.`,
      );
    }

    assertRecipient(requestedTarget, req.expectedRecipient);
    const externalPr = isExternalPrTask(task);
    if (externalPr && requestedTarget.role !== 'review' && requestedTarget.role !== 'advisor') {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_READ_ONLY', 'An external PR can only be sent to a Review or Advisor pane.');
    }

    const fromPane = req.fromPaneId
      ? this.store.getPaneInWorkspace(workspaceId, req.fromPaneId)
      : undefined;

    const maxRounds =
      task.maxReviewRounds || workspace.maxReviewRounds || DEFAULT_MAX_REVIEW_ROUNDS;

    const isApproval = req.kind === 'review_approved';
    const noticeOnly = isClosedTask(task);
    const isReviewBounce = !noticeOnly && !externalPr && !isApproval && (req.kind === 'review_feedback' ||
      (fromPane?.role === 'review' && requestedTarget.role === 'dev'));
    const isReviewSubmit = !noticeOnly && !isApproval && (req.kind === 'review_request' ||
      (fromPane?.role === 'dev' && requestedTarget.role === 'review'));
    const advisorRework = fromPane?.role === 'advisor' && requestedTarget.role === 'dev' &&
      (req.kind === 'review_feedback' || req.kind === 'assign');

    const countedRound = isReviewBounce ? this.countedFeedbackRound(task, fromPane) : undefined;
    let reviewRound = countedRound ?? task.reviewRound;
    if (isReviewBounce && countedRound === undefined && !(advisorRework && shouldEscalateReview(reviewRound, maxRounds))) {
      reviewRound += 1;
    }
    const capExceeded = !externalPr && countedRound === undefined && !advisorRework && (isReviewBounce || isReviewSubmit) &&
      shouldEscalateReview(reviewRound, maxRounds);

    const manualEscalation = req.kind === 'advisor_escalation' && !capExceeded;
    const escalated = capExceeded || manualEscalation;

    const advisorPane = !escalated ? undefined
      : manualEscalation && requestedTarget.role === 'advisor' ? requestedTarget
      : req.expectedRecipient ? workspace.panes.find(p => p.role === 'advisor' && p.adapterId !== 'shell')
      : this.store.findPaneByRole(workspaceId, 'advisor');

    const displayRound = externalPr ? Math.max(1, reviewRound)
      : isReviewSubmit && !escalated ? reviewRound + 1 : reviewRound;
    // A late handoff reports its own round while the task keeps its highest completed round.
    const completedRounds = Math.max(task.reviewRound, reviewRound);

    // Handle escalation when NO Advisor pane exists: NEVER bounce/self-loop to reviewerPane!
    if (escalated && !advisorPane) {
      if (!noticeOnly) {
        task = this.updateTaskAndAlerts(task, {
          status: 'review',
          reviewedSha: null,
          reviewRound: completedRounds,
          metadata: {
            ...task.metadata,
            escalatedToAdvisor: true,
            needsHumanReview: true,
            ...(capExceeded ? { reviewCapExceeded: true } : {}),
          },
        }, fromPane?.name ?? 'daemon');
      }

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
    } else if (effectiveKind === 'advisor_report') {
      effectiveMessage = req.message.includes(languageReminder)
        ? req.message
        : `${req.message}\n${languageReminder}`;
    } else {
      effectiveMessage = req.message;
    }

    const failBlockedHandoff = async (currentTask: Task): Promise<CreateHandoffResponse> => {
      const blockedMessage = attachTaskContext(effectiveMessage, currentTask, {
        toRole: isClosedTask(currentTask) ? undefined : effectiveTarget.role,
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
      !externalPr &&
      !escalated &&
      !noticeOnly &&
      workspace.worktreeEnabled &&
      (requestedTarget.role === 'dev' ||
        (req.kind === 'assign' &&
          requestedTarget.role !== 'advisor' &&
          requestedTarget.role !== 'review'))
    ) {
      if (task.worktreePath || await this.gitManager.isGitRepo(workspace.repoPath)) {
        // A parallel dispatch may have finished preparing the checkout during the Git probe.
        task = this.requireTask(workspaceId, task.id);
        if (!isClosedTask(task)) await this.gitManager.ensureTaskWorktree(workspace, task);
      }
      task = this.requireTask(workspaceId, task.id);
      assertDispatchOpen(task, req.kind);
      checkInitialAssignment();
    }

    if (validateCheckout) {
      await validateCheckout(task);
      task = this.requireTask(workspaceId, task.id);
      assertDispatchOpen(task, req.kind);
    }
    assertRecipient(this.store.getPaneInWorkspace(workspaceId, effectiveTarget.id), effectiveTarget);
    // Recheck after async worktree provisioning before mutating task status, rounds, or alerts.
    if (this.isPaneBlockedForDelivery(effectiveTarget, req.allowWhenBlocked)) {
      return failBlockedHandoff(task);
    }

    effectiveMessage = attachTaskContext(effectiveMessage, task, {
      toRole: isClosedTask(task) ? undefined : effectiveTarget.role,
      repoPath: workspace.repoPath,
      extraAttachments: req.attachments,
    });

    if (!externalPr && isApproval) {
      task = await this.applyApprovalHandoff(workspace, task.id, fromPane);
    } else if (!externalPr && !isClosedTask(task)) {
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

      const advisorReviewDispatch =
        fromPane?.role === 'advisor' &&
        requestedTarget.role === 'review' &&
        !escalated &&
        task.metadata?.needsHumanReview !== true &&
        task.metadata?.reviewCapExceeded !== true &&
        !shouldEscalateReview(task.reviewRound, maxRounds);
      const clearEscalation = !escalated && (advisorRework || advisorReviewDispatch);
      task = this.updateTaskAndAlerts(task, {
        status: nextStatus,
        assignedPaneId,
        reviewRound: completedRounds,
        ...(escalated || isReviewBounce || isReviewSubmit ? { reviewedSha: null } : {}),
        ...(escalated
          ? {
              metadata: {
                ...task.metadata,
                escalatedToAdvisor: true,
                ...(capExceeded ? { reviewCapExceeded: true } : {}),
              },
            }
          : clearEscalation
            ? {
                metadata: {
                  ...task.metadata,
                  escalatedToAdvisor: false,
                  needsHumanReview: false,
                  ...(task.metadata?.reviewCapExceeded ? { reviewCapExceeded: false } : {}),
                },
              }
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
        worktreeReady: true,
        // Preserve explicit CLI input, including task-bound directory alignment.
        directInput: !req.expectedRecipient && !escalated,
        shellText: req.message,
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
   * Advisor per-task scope/verification decision bound to the current candidate SHA.
   * Fixed review modes remain unchanged; this records metadata consumed by the adaptive merge gate.
   */
  private async evaluateAdaptiveTaskPromotionGate(
    workspace: WorkspaceConfig,
    task: Task,
    fallbackHeadSha?: string,
  ): Promise<{ eligible: boolean; headSha?: string; targetBranch?: string; targetSha?: string }> {
    if ((workspace.reviewMode ?? DEFAULT_REVIEW_MODE) !== 'adaptive') return { eligible: false };
    const heads = await this.gitManager.resolveTaskDecisionHeads(workspace, task);
    const targetBranch = heads.targetBranch?.trim();
    const targetSha = normalizeFullGitSha(heads.targetSha);
    const headSha = normalizeFullGitSha(heads.headSha) ?? normalizeFullGitSha(fallbackHeadSha);
    if (!headSha || !targetBranch || !targetSha) return { eligible: false };
    const gate = this.gitManager.evaluateAdaptiveMergeGate(workspace, task, headSha, targetBranch, targetSha);
    return { eligible: gate.blockers.length === 0, headSha, targetBranch, targetSha };
  }

  private async withCurrentHeadSha(workspace: WorkspaceConfig, task: Task): Promise<Task> {
    const copy = { ...task };
    if (isExternalPrTask(copy)) return copy;
    try {
      const heads = await this.gitManager.resolveTaskDecisionHeads(workspace, copy);
      let headSha = normalizeFullGitSha(heads.headSha);
      if (!headSha) {
        const resolved = await this.resolveReviewHead(copy, workspace.repoPath);
        headSha = normalizeFullGitSha(resolved.sha);
      }
      if (headSha) copy.currentHeadSha = headSha;
    } catch {
      // Preserve the task even if the worktree temporarily cannot be read.
    }
    return copy;
  }

  private async restoreReadyAfterFeedbackResolution(
    workspaceId: string,
    task: Task,
    currentHead: string,
    actor: string,
  ): Promise<Task> {
    let latest = this.store.getTask(task.id) ?? task;
    if (isClosedTask(latest)) return latest;
    const currentWs = this.store.getWorkspace(workspaceId);
    if (!currentWs) return latest;
    if (evaluateUserFeedbackGate(latest, currentHead).length > 0) return latest;
    const escalationFlagsPresent = Boolean(
      latest.metadata?.escalatedToAdvisor ||
      latest.metadata?.needsHumanReview ||
      latest.metadata?.reviewCapExceeded,
    );
    if (escalationFlagsPresent) return latest;
    if ((currentWs.reviewMode ?? DEFAULT_REVIEW_MODE) === 'adaptive') {
      if (latest.status === 'ready') return latest;
      const promotion = await this.evaluateAdaptiveTaskPromotionGate(currentWs, latest, currentHead);
      latest = this.store.getTask(latest.id) ?? latest;
      if (isClosedTask(latest) || latest.status === 'ready') return latest;
      if (
        !promotion.eligible ||
        !promotion.headSha ||
        promotion.headSha !== currentHead ||
        !promotion.targetBranch ||
        !promotion.targetSha
      ) {
        return latest;
      }
      if (evaluateUserFeedbackGate(latest, currentHead).length > 0) return latest;
      const gate = this.gitManager.evaluateAdaptiveMergeGate(
        currentWs,
        latest,
        currentHead,
        promotion.targetBranch,
        promotion.targetSha,
      );
      if (gate.blockers.length > 0) return latest;
      const decision = getTaskReviewDecision(latest);
      const nextReviewedSha = decision?.scope === 'direct' ? latest.reviewedSha : currentHead;
      const updated = this.updateTaskAndAlerts(
        latest,
        {
          status: 'ready',
          ...(nextReviewedSha ? { reviewedSha: nextReviewedSha } : {}),
        },
        actor,
        false,
      );
      if (updated !== latest) {
        this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', updated);
        if (!updated.archived && updated.status !== 'done') {
          this.publishTaskReviewAlert(updated, {
            kind: 'merge_ready',
            severity: 'info',
            title: `Ready to merge: ${updated.title}`,
            message: `Feedback requirement resolved; adaptive merge gate satisfied at SHA ${currentHead.slice(0, 8)}.`,
          });
        }
      }
      return updated;
    }
    if (
      latest.status === 'review' &&
      normalizeFullGitSha(latest.reviewedSha) === currentHead
    ) {
      const updated = this.updateTaskAndAlerts(latest, { status: 'ready' }, actor, false);
      if (updated !== latest) {
        this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', updated);
        if (!updated.archived && updated.status !== 'done') {
          this.publishTaskReviewAlert(updated, {
            kind: 'merge_ready',
            severity: 'info',
            title: `Ready to merge: ${updated.title}`,
            message: `Feedback requirement resolved at reviewed SHA ${currentHead.slice(0, 8)}.`,
          });
        }
      }
      return updated;
    }
    return latest;
  }

  /** Promote an adaptive task to ready only when the complete adaptive merge gate has zero blockers. */
  async promoteAdaptiveTaskIfReady(
    workspaceId: string,
    taskId: string,
    fallbackHeadSha?: string,
    actor = 'daemon',
  ): Promise<Task> {
    let task = this.requireTask(workspaceId, taskId);
    if (isClosedTask(task)) return task;
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace || (workspace.reviewMode ?? DEFAULT_REVIEW_MODE) !== 'adaptive') return task;
    const heads = await this.gitManager.resolveTaskDecisionHeads(workspace, task);
    task = this.store.getTask(taskId) ?? task;
    if (isClosedTask(task)) return task;
    const latestWorkspace = this.store.getWorkspace(workspaceId) ?? workspace;
    if ((latestWorkspace.reviewMode ?? DEFAULT_REVIEW_MODE) !== 'adaptive') return task;
    const targetBranch = heads.targetBranch?.trim();
    const targetSha = normalizeFullGitSha(heads.targetSha);
    const headSha = normalizeFullGitSha(heads.headSha) ?? normalizeFullGitSha(fallbackHeadSha);
    if (!headSha || !targetBranch || !targetSha) return task;
    const gate = this.gitManager.evaluateAdaptiveMergeGate(latestWorkspace, task, headSha, targetBranch, targetSha);
    if (gate.blockers.length > 0) return task;
    const decision = getTaskReviewDecision(task);
    const nextReviewedSha =
      decision?.scope === 'direct' ? task.reviewedSha : headSha;
    if (task.status === 'ready' && (task.reviewedSha ?? null) === (nextReviewedSha ?? null)) return task;
    const previousStatus = task.status;
    const updated = this.updateTaskAndAlerts(
      task,
      {
        status: 'ready',
        ...(nextReviewedSha ? { reviewedSha: nextReviewedSha } : {}),
      },
      actor,
      false,
    );
    if (updated === task) return task;
    this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', updated);
    if (previousStatus !== 'ready' && !updated.archived && updated.status !== 'done') {
      this.publishTaskReviewAlert(updated, {
        kind: 'merge_ready',
        severity: 'info',
        title: `Ready to merge: ${updated.title}`,
        message: `Adaptive merge gate satisfied at SHA ${headSha.slice(0, 8)}.`,
      });
    }
    return updated;
  }

  /**
   * Appends human-authored user feedback to an open task without creating a new task or version.
   * Human-only authentication is enforced at the route boundary.
   */
  async addUserFeedback(
    workspaceId: string,
    taskId: string,
    req: AddUserFeedbackRequest,
  ): Promise<AddUserFeedbackResponse> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) {
      throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found.`);
    }
    return this.runTaskExclusive(workspaceId, taskId, async (task) => {
      const entries = getTaskUserFeedback(task);
      const id = req.clientRequestId ? feedbackIdForRequest(req.clientRequestId) : `fb_${randomUUID()}`;
      const existing = entries.find(entry => entry.id === id);
      if (existing) {
        if (existing.kind !== req.kind || existing.text !== req.text) {
          throw new DaemonHttpError(409, 'FEEDBACK_REQUEST_CONFLICT', 'This request already saved different feedback.');
        }
        return { feedback: existing, task: await this.withCurrentHeadSha(workspace, task) };
      }
      if (isClosedTask(task)) {
        throw new DaemonHttpError(409, 'TASK_CLOSED', 'Cannot add feedback to a completed or archived task.');
      }
      const entry: UserFeedbackEntry = {
        id,
        text: req.text,
        kind: req.kind,
        status: 'open',
        createdAt: new Date().toISOString(),
        source: 'human',
      };
      const metadata = {
        ...(task.metadata ?? {}),
        [USER_FEEDBACK_METADATA_KEY]: [...entries, entry],
      };
      const demoteReady = entry.kind === 'requirement' && task.status === 'ready';
      const patch: InternalTaskUpdatePatch = {
        metadata,
        ...(demoteReady ? { status: 'review' as const } : {}),
      };
      const saved = updateTaskWithAlerts(this.store, workspaceId, task.id, patch, 'human', false);
      if (!saved) throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${task.id} not found.`);
      const updated = saved.task;
      this.store.addTaskEvent({
        taskId: updated.id,
        workspaceId,
        type: 'feedback_added',
        actor: 'human',
        summary: `User ${entry.kind} feedback added: ${entry.text.trim().slice(0, 200)}`,
        payload: { feedback: entry },
      });
      for (const alert of saved.acknowledgedAlerts) this.callbacks.onAlertUpdated?.(workspaceId, alert);
      if (demoteReady) {
        for (const alert of this.store.acknowledgeAlertsByTask(workspaceId, updated.id, ['merge_ready'])) {
          this.callbacks.onAlertUpdated?.(workspaceId, alert);
        }
      }
      const broadcastTask = await this.withCurrentHeadSha(workspace, updated);
      this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', broadcastTask);
      return { feedback: entry, task: broadcastTask };
    });
  }

  /**
   * Records a human or verified-Advisor resolution receipt for one user feedback entry,
   * bound to the current full candidate HEAD SHA. Routes enforce actor authentication.
   */
  async resolveUserFeedback(
    workspaceId: string,
    taskId: string,
    feedbackId: string,
    req: ResolveUserFeedbackRequest,
    actor: { type: 'human' | 'advisor'; paneId?: string; paneName?: string },
  ): Promise<ResolveUserFeedbackResponse> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) {
      throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found.`);
    }
    return this.runTaskExclusive(workspaceId, taskId, async (task) => {
      if (isClosedTask(task)) {
        throw new DaemonHttpError(409, 'TASK_CLOSED', 'Cannot resolve feedback on a completed or archived task.');
      }
      if (!getTaskUserFeedback(task).some((entry) => entry.id === feedbackId)) {
        throw new DaemonHttpError(404, 'FEEDBACK_NOT_FOUND', `Feedback ${feedbackId} not found on task ${task.id}.`);
      }
      const heads = await this.gitManager.resolveTaskDecisionHeads(workspace, task);
      let currentHead = normalizeFullGitSha(heads.headSha);
      if (!currentHead) {
        const head = await this.resolveReviewHead(task, workspace.repoPath);
        currentHead = normalizeFullGitSha(head.sha);
      }
      if (!currentHead) {
        throw new DaemonHttpError(
          409,
          'FEEDBACK_HEAD_UNAVAILABLE',
          'Cannot resolve feedback because the task has no current candidate HEAD SHA.',
        );
      }
      if (req.headSha) {
        let requested = normalizeFullGitSha(req.headSha);
        if (!requested) {
          requested =
            normalizeFullGitSha(
              await this.gitManager.expandReviewSha(workspace.repoPath, req.headSha).catch(() => undefined),
            ) ?? normalizeFullGitSha(req.headSha);
        }
        if (requested !== currentHead) {
          throw new DaemonHttpError(
            409,
            'SHA_MISMATCH',
            `Feedback resolution HEAD ${req.headSha} does not match current candidate HEAD ${currentHead}.`,
            { headSha: currentHead },
          );
        }
      }
      const latestTask = this.store.getTask(task.id);
      if (!latestTask) throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${task.id} not found.`);
      if (isClosedTask(latestTask)) {
        throw new DaemonHttpError(409, 'TASK_CLOSED', 'Cannot resolve feedback on a completed or archived task.');
      }
      const entries = getTaskUserFeedback(latestTask);
      const targetIndex = entries.findIndex((entry) => entry.id === feedbackId);
      if (targetIndex < 0) {
        throw new DaemonHttpError(404, 'FEEDBACK_NOT_FOUND', `Feedback ${feedbackId} not found on task ${latestTask.id}.`);
      }
      const current = entries[targetIndex]!;
      const previous = current.resolution;
      if (req.expectedResolvedAt !== undefined && req.expectedResolvedAt !== (previous?.resolvedAt ?? null)) {
        // An exact retry of a saved answer is read-only. A different
        // answer must first be compared with the new receipt, even at
        // the same Git HEAD.
        if (previous && previous.headSha === currentHead &&
            previous.conclusion === req.conclusion.trim() && previous.evidence === req.evidence.trim() &&
            previous.resolvedBy.type === actor.type && previous.resolvedBy.paneId === actor.paneId) {
          return { feedback: current, task: await this.withCurrentHeadSha(workspace, latestTask) };
        }
        throw new DaemonHttpError(409, 'FEEDBACK_UPDATED', 'Review the newer feedback resolution before updating it.');
      }
      // Two writes in the same millisecond still need distinct revisions.
      const priorTime = Date.parse(previous?.resolvedAt ?? '');
      const resolution: UserFeedbackResolution = {
        conclusion: req.conclusion.trim(),
        evidence: req.evidence.trim(),
        headSha: currentHead,
        resolvedAt: new Date(Math.max(Date.now(), Number.isFinite(priorTime) ? priorTime + 1 : 0)).toISOString(),
        resolvedBy:
          actor.type === 'advisor'
            ? {
                type: 'advisor',
                ...(actor.paneId ? { paneId: actor.paneId } : {}),
                ...(actor.paneName ? { paneName: actor.paneName } : {}),
              }
            : { type: 'human' },
      };
      const updatedEntry: UserFeedbackEntry = {
        ...current,
        status: 'resolved',
        resolution,
      };
      const nextEntries = entries.map((entry, index) => (index === targetIndex ? updatedEntry : entry));
      const metadata = {
        ...(latestTask.metadata ?? {}),
        [USER_FEEDBACK_METADATA_KEY]: nextEntries,
      };
      const saved = updateTaskWithAlerts(
        this.store,
        workspaceId,
        latestTask.id,
        { metadata },
        actor.type === 'advisor' ? (actor.paneName ?? 'advisor') : 'human',
        false,
      );
      if (!saved) throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${latestTask.id} not found.`);
      const updated = saved.task;
      this.store.addTaskEvent({
        taskId: updated.id,
        workspaceId,
        type: 'feedback_resolved',
        actor: actor.type === 'advisor' ? (actor.paneName ?? actor.paneId ?? 'advisor') : 'human',
        summary: `User ${updatedEntry.kind} ${feedbackId} resolved @ ${currentHead.slice(0, 8)}: ${resolution.conclusion.slice(0, 200)}`,
        payload: { feedback: updatedEntry, resolution },
      });
      for (const alert of saved.acknowledgedAlerts) this.callbacks.onAlertUpdated?.(workspaceId, alert);
      const actorLabel = actor.type === 'advisor' ? (actor.paneName ?? actor.paneId ?? 'advisor') : 'human';
      const restoredTask = await this.restoreReadyAfterFeedbackResolution(
        workspaceId,
        updated,
        currentHead,
        actorLabel,
      );
      const latestWorkspace = this.store.getWorkspace(workspaceId) ?? workspace;
      const broadcastTask = await this.withCurrentHeadSha(latestWorkspace, restoredTask);
      this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', broadcastTask);
      return { feedback: updatedEntry, task: broadcastTask };
    });
  }

  async recordDecision(
    workspaceId: string,
    taskId: string,
    req: RecordDecisionRequest,
    actorPaneId?: string,
  ): Promise<RecordDecisionResponse> {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace) {
      throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found.`);
    }
    const initialTask = this.requireTask(workspaceId, taskId);
    if (isExternalPrTask(initialTask)) {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_READ_ONLY', 'External PR tasks are not governed by local merge decisions.');
    }
    return this.withTaskReviewLock(initialTask.id, () =>
      this.runTaskOperation(workspaceId, initialTask.id, async (task) => {
        const currentWorkspace = this.store.getWorkspace(workspaceId) ?? workspace;
        if ((currentWorkspace.reviewMode ?? DEFAULT_REVIEW_MODE) !== 'adaptive') {
          throw new DaemonHttpError(
            409,
            'REVIEW_MODE_NOT_ADAPTIVE',
            'Advisor per-task decisions are only supported when workspace reviewMode is "adaptive".',
          );
        }
        if (isClosedTask(task)) {
          throw new DaemonHttpError(409, 'TASK_CLOSED', 'This task is complete or archived. Reopen it before recording a decision.');
        }
        const verifiedActorId = (actorPaneId ?? '').trim();
        if (!verifiedActorId) {
          throw new DaemonHttpError(
            403,
            'DECISION_FORBIDDEN_ROLE',
            'Advisor decision calls require verified X-Pane-Id and X-Hook-Token credentials.',
          );
        }
        if (req.callerPaneId && req.callerPaneId.trim() !== verifiedActorId) {
          throw new DaemonHttpError(
            403,
            'DECISION_FORBIDDEN_ROLE',
            'Conflicting X-Pane-Id header and callerPaneId body field.',
          );
        }
        const actorPane = currentWorkspace.panes.find((pane) => pane.id === verifiedActorId);
        if (!actorPane) {
          throw new DaemonHttpError(403, 'DECISION_FORBIDDEN_ROLE', `Caller pane ${verifiedActorId} not found in workspace ${workspaceId}.`);
        }
        if (actorPane.role !== 'advisor') {
          throw new DaemonHttpError(403, 'DECISION_FORBIDDEN_ROLE', 'Only an Advisor pane may record a per-task review/verification decision.');
        }

        const heads = await this.gitManager.resolveTaskDecisionHeads(currentWorkspace, task);
        let headSha = normalizeFullGitSha(heads.headSha);
        if (!headSha) {
          const reviewHead = await this.resolveReviewHead(task, currentWorkspace.repoPath);
          headSha = normalizeFullGitSha(reviewHead.sha);
        }
        if (!headSha) {
          throw new DaemonHttpError(409, 'DECISION_HEAD_UNAVAILABLE', 'The task branch has no commit SHA to bind a decision to.');
        }
        const targetBranch = heads.targetBranch?.trim();
        const targetSha = normalizeFullGitSha(heads.targetSha);
        if (!targetBranch || !targetSha) {
          throw new DaemonHttpError(
            409,
            'DECISION_TARGET_UNAVAILABLE',
            'The current merge target branch and full SHA could not be resolved; record a decision after the target is available.',
          );
        }
        if (req.headSha) {
          let supplied = req.headSha.trim().toLowerCase();
          if (supplied.length < 40) {
            supplied = (await this.gitManager.expandReviewSha(currentWorkspace.repoPath, supplied).catch(() => undefined)) ?? supplied;
          }
          if (supplied !== headSha) {
            throw new DaemonHttpError(
              409,
              'SHA_MISMATCH',
              `Decision headSha ${req.headSha} does not match current task HEAD ${headSha}. Refresh the candidate before deciding.`,
              { expectedHeadSha: req.headSha, actualHeadSha: headSha },
            );
          }
        }

        // Re-read after asynchronous Git lookups so concurrent close/requirement/metadata changes win.
        const latestTask = this.store.getTask(task.id) ?? task;
        if (isClosedTask(latestTask)) {
          throw new DaemonHttpError(409, 'TASK_CLOSED', 'This task is complete or archived. Reopen it before recording a decision.');
        }
        const latestWorkspace = this.store.getWorkspace(workspaceId) ?? currentWorkspace;
        if ((latestWorkspace.reviewMode ?? DEFAULT_REVIEW_MODE) !== 'adaptive') {
          throw new DaemonHttpError(
            409,
            'REVIEW_MODE_NOT_ADAPTIVE',
            'Advisor per-task decisions are only supported when workspace reviewMode is "adaptive".',
          );
        }
        const latestActorPane = latestWorkspace.panes.find((pane) => pane.id === actorPane.id) ?? actorPane;
        if (latestActorPane.role !== 'advisor') {
          throw new DaemonHttpError(403, 'DECISION_FORBIDDEN_ROLE', 'Only an Advisor pane may record a per-task review/verification decision.');
        }

        const requirements = getTaskWorkflowRequirements(latestTask);
        if (req.scope === 'direct' && requirements.requireReview) {
          throw new DaemonHttpError(
            409,
            'REVIEW_CONSTRAINT_VIOLATION',
            'This task explicitly requires review; a direct acceptance decision cannot waive it.',
          );
        }
        if (req.verification === 'not_required') {
          if (requirements.requireVerification) {
            throw new DaemonHttpError(
              409,
              'VERIFICATION_CONSTRAINT_VIOLATION',
              'This task explicitly requires verification; a not-required decision cannot waive it.',
            );
          }
          if (latestWorkspace.verifyCommands.length > 0) {
            throw new DaemonHttpError(
              409,
              'VERIFICATION_CONSTRAINT_VIOLATION',
              'Workspace verifyCommands are configured; a not-required decision cannot waive configured checks.',
            );
          }
        }

        const decision: TaskReviewDecision = {
          headSha,
          scope: req.scope,
          verification: req.verification,
          rationale: req.rationale.trim(),
          byPaneId: latestActorPane.id,
          byPaneName: latestActorPane.name,
          recordedAt: new Date().toISOString(),
          targetBranch,
          targetSha,
          ...(req.adjudication !== undefined && req.adjudication.trim()
            ? { adjudication: req.adjudication.trim() }
            : {}),
          ...(req.reusedEvidence && req.reusedEvidence.length > 0
            ? { reusedEvidence: req.reusedEvidence.map((item) => item.trim()).filter(Boolean) }
            : {}),
        };
        const metadata = {
          ...latestTask.metadata,
          reviewDecision: decision,
          escalatedToAdvisor: false,
          reviewCapExceeded: false,
        };
        const prospectiveTask: Task = { ...latestTask, metadata };
        const gate = this.gitManager.evaluateAdaptiveMergeGate(
          latestWorkspace,
          prospectiveTask,
          headSha,
          targetBranch,
          targetSha,
        );
        const gateReady = gate.blockers.length === 0;
        const patch: InternalTaskUpdatePatch = { metadata };
        if (gateReady) {
          patch.status = 'ready';
          if (req.scope !== 'direct') patch.reviewedSha = headSha;
        } else if (latestTask.status === 'ready') {
          patch.status = req.scope === 'direct' ? 'active' : 'review';
          if (req.scope === 'direct' || !gate.reviewSatisfied) patch.reviewedSha = null;
        }
        const saved = updateTaskWithAlerts(
          this.store,
          workspaceId,
          latestTask.id,
          patch,
          latestActorPane.name,
          gateReady,
        );
        if (!saved) throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${latestTask.id} not found.`);
        let updated = saved.task;
        this.store.addTaskEvent({
          taskId: updated.id,
          workspaceId,
          type: 'decision_recorded',
          actor: latestActorPane.name,
          summary: `Decision @ ${headSha.slice(0, 8)}: scope=${decision.scope}, verification=${decision.verification} — ${decision.rationale}`,
          payload: { decision },
        });
        if (gateReady && !updated.archived && updated.status !== 'done') {
          const alert = this.store.createAlert({
            workspaceId,
            taskId: updated.id,
            kind: 'merge_ready',
            severity: 'info',
            title: `Ready to merge: ${updated.title}`,
            message: `${req.scope === 'direct' ? 'Direct acceptance' : 'Advisor review/verification gate satisfied'} by ${latestActorPane.name} at SHA ${headSha.slice(0, 8)}.`,
            paneId: latestActorPane.id,
          });
          this.callbacks.onAlertCreated?.(workspaceId, alert);
        }
        for (const alert of saved.acknowledgedAlerts) this.callbacks.onAlertUpdated?.(workspaceId, alert);
        updated = this.store.getTask(updated.id) ?? updated;
        this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', updated);
        return { decision, task: updated };
      }),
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

    return this.runTaskExclusive(workspaceId, taskId, task => this.recordLockedReview(workspace, task, req));
  }

  /** Caller holds the task review lock, including the attempt check for orders. */
  async recordLockedReview(workspace: WorkspaceConfig, task: Task, req: RecordReviewRequest): Promise<RecordReviewResponse> {
    const workspaceId = workspace.id;
    const id = req.clientRequestId;
    if (!id) return this.applyReview(workspace, task, req);
    const saved = this.store.getReviewReceipt(task, id, req);
    if (saved) return saved;
    if (isClosedTask(task)) throw new DaemonHttpError(409, 'TASK_CLOSED', 'This task is closed.');
    const current = this.store.getWorkspace(workspaceId) ?? workspace;
    try {
      const result = await this.applyReview(current, task, req);
      this.store.saveReviewReceipt(task.id, req, result, 'finished');
      return { ...result, clientRequestId: id };
    } catch (error) {
      // A notification or a later write may fail after the verdict
      // transaction commits. Do not turn that into a second review.
      const latest = this.store.getTask(task.id);
      const receipt = latest && this.store.getReviewReceipt(latest, id, req);
      if (!receipt) throw error;
      this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', latest);
      return receipt;
    }
  }

  private async applyExternalPrReview(
    workspace: WorkspaceConfig,
    task: Task,
    pr: ExternalPrRef,
    req: RecordReviewRequest,
  ): Promise<RecordReviewResponse> {
    const { id: workspaceId } = workspace;
    const boundSha = pr.headSha;
    const supplied = normalizeExternalPrHeadSha(req.headSha);
    const headSha = supplied && boundSha?.length === 40 && boundSha.startsWith(supplied) ? boundSha : supplied;
    if (!headSha || (!boundSha && headSha.length !== 40)) {
      throw new DaemonHttpError(400, 'EXTERNAL_PR_SHA_REQUIRED', 'Provide the verified external PR HEAD with --sha.');
    }
    const expandsHead = Boolean(boundSha && boundSha.length < 40 && headSha.length === 40 && headSha.startsWith(boundSha));
    if (boundSha && headSha !== boundSha && !expandsHead) {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_HEAD_CHANGED', `This external PR review is bound to ${boundSha}.`);
    }
    const reviewer = workspace.panes.find((pane) => pane.id === req.reviewerPaneId);
    assertRecipient(reviewer, req.expectedReviewer);
    if (!reviewer || (reviewer.role !== 'review' && reviewer.role !== 'advisor')) {
      throw new DaemonHttpError(400, 'EXTERNAL_PR_REVIEWER_REQUIRED', 'Select a Review or Advisor pane for an external PR.');
    }
    if (task.archived || task.status === 'done' || pr.changesRequest || (task.status === 'ready' && reviewer.role === 'review')) {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_REVIEW_CLOSED', 'This external PR review is closed.');
    }

    const reviewPanes = workspace.panes.filter((pane) => pane.role === 'review');
    const round = Math.max(1, task.reviewRound);
    const votes = new Map(this.reviewVerdicts(task)
      .filter((vote) => vote.round === round && (vote.headSha === headSha || (expandsHead && vote.headSha === boundSha)))
      .map((vote) => [vote.reviewerPaneId, vote.headSha === headSha ? vote : { ...vote, headSha }]));
    const verdict: ReviewVerdict = {
      round, headSha, reviewerPaneId: reviewer.id, decision: req.decision,
      summary: req.summary, createdAt: new Date().toISOString(), revisionId: randomUUID(),
    };
    votes.set(reviewer.id, verdict);
    const pendingReviewerPaneIds = reviewPanes.filter((pane) => !votes.has(pane.id)).map((pane) => pane.id);
    const finalize = reviewer.role === 'advisor' && req.decision !== 'escalated';
    if (finalize && (reviewPanes.length === 0 || pendingReviewerPaneIds.length > 0)) {
      throw new DaemonHttpError(409, 'EXTERNAL_PR_REVIEWS_PENDING', 'Wait for the Review panes to report on this PR HEAD.');
    }

    const roundVerdicts = [...votes.values()];
    const saved = this.store.updateTaskWith(workspaceId, task.id, {
      status: finalize ? 'ready' : 'review',
      reviewRound: round,
      lastReviewVerdict: verdict,
      reviewVerdicts: roundVerdicts,
      ...(finalize || (expandsHead && task.reviewedSha === boundSha) ? { reviewedSha: headSha } : {}),
      metadata: {
        ...task.metadata,
        ...(finalize ? { escalatedToAdvisor: false, needsHumanReview: false, reviewCapExceeded: false } : {}),
        externalPr: {
          ...pr, headSha,
          headObservedAt: pr.headSha ? pr.headObservedAt : verdict.createdAt,
          seenHeadShas: pr.seenHeadShas ?? [headSha],
          ...(finalize ? { draftReviewComment: req.summary } : {}),
        },
      },
    }, reviewer.name, (previous, updated) => {
      assertReviewRevision(previous, req);
      if (req.clientRequestId) this.store.saveReviewReceipt(updated.id, req, {
        verdict, escalated: false, consensusReached: finalize, pendingReviewerPaneIds,
      }, 'recorded');
      this.store.addTaskEvent({
        workspaceId, taskId: updated.id, type: 'review_recorded', actor: reviewer.name,
        summary: `External PR review round ${round}: ${req.decision} — ${req.summary}`,
        payload: { round, headSha, decision: req.decision, consensusReached: finalize },
      });
      const kinds = resolveStaleAlertKindsForTaskTransition(previous, updated, finalize, false);
      return { task: updated, alerts: this.store.acknowledgeAlertsByTask(workspaceId, updated.id, kinds) };
    })!;
    task = saved.task;
    for (const alert of saved.alerts) this.callbacks.onAlertUpdated?.(workspaceId, alert);
    this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', task);

    const advisor = preferredPaneForRole(workspace.panes, 'advisor');
    let handoff: HandoffEvent | undefined;
    if (reviewer.role === 'review' && advisor && pendingReviewerPaneIds.length === 0) {
      const key = computeSynthesisKey(round, headSha, reviewPanes, votes);
      if (this.store.getSynthesisDeliveryState(task.id, advisor.id, key) !== 'active_or_delivered') {
        handoff = await this.sendToPane(workspaceId, advisor.id, {
          taskId: task.id,
          fromPaneId: reviewer.id,
          kind: 'advisor_report',
          waitForIdle: true,
          queueIfStopped: true,
          text: [
            `[External PR review complete] ${pr.url} @${headSha}`,
            'Summarize the findings into a draft for the contributor. Save it with 24h tasks review on this SHA. Keep the card at ready for a human to publish the draft.',
            EXTERNAL_PR_READ_ONLY_GUIDANCE,
            buildHandoffLanguageReminder(workspace.agentLanguage),
            formatCollectedReviews(reviewPanes, votes),
          ].join('\n'),
        }, { round, synthesisKey: key });
      }
    }

    return { task, verdict, roundVerdicts, pendingReviewerPaneIds, consensusReached: finalize, escalated: false, handoff };
  }

  private async applyReview(
    workspace: WorkspaceConfig,
    task: Task,
    req: RecordReviewRequest,
  ): Promise<RecordReviewResponse> {
    assertReviewRevision(task, req);
    const externalPr = getTaskExternalPr(task);
    if (externalPr) return this.applyExternalPrReview(workspace, task, externalPr, req);
    const workspaceId = workspace.id;
    const isApproval = req.decision === 'approved';
    let resolvedHeadSha = req.headSha?.trim().toLowerCase() || undefined;
    let staleApproval = false;
    let currentHeadSha: string | undefined;
    if (!resolvedHeadSha || hasBoundReviewHead(task)) {
      const bound = hasBoundReviewHead(task);
      if (bound && resolvedHeadSha && resolvedHeadSha.length < 40) {
        resolvedHeadSha = await this.gitManager.expandReviewSha(workspace.repoPath, resolvedHeadSha);
      }
      const head = await this.resolveReviewHead(task, workspace.repoPath);
      currentHeadSha = head.sha;
      task = this.requireTask(workspaceId, task.id);
      task.currentHeadSha = currentHeadSha;
      resolvedHeadSha ??= head.sha;
      if (bound && (!head.sha || head.sha !== resolvedHeadSha)) {
        if (!isApproval || req.requireCurrentHead || !head.sha || !resolvedHeadSha ||
          !(await this.gitManager.isCommit(workspace.repoPath, resolvedHeadSha))) {
          throw new DaemonHttpError(409, 'REVIEW_HEAD_CHANGED', 'The reviewed commit is unavailable or no longer current. Refresh the diff and review the new HEAD.');
        }
        staleApproval = true;
      }
    }
    const canApprove = isApproval && !staleApproval && task.status !== 'done';

    const allPanes = this.store.listPanes(workspaceId);
    const paneById = new Map(allPanes.map((p) => [p.id, p]));
    const reviewerPane = paneById.get(req.reviewerPaneId);
    assertRecipient(reviewerPane, req.expectedReviewer);
    if (req.notifyPaneId) assertRecipient(paneById.get(req.notifyPaneId), req.expectedRecipient);
    if (req.notifyPaneId && req.expectedAssigneeId !== undefined && (task.assignedPaneId ?? null) !== req.expectedAssigneeId) {
      throw new DaemonHttpError(409, 'PANE_TARGET_CHANGED', 'The task owner changed. Review the notification recipient.');
    }
    if (req.clientRequestId && isClosedTask(task)) {
      throw new DaemonHttpError(409, 'TASK_CLOSED', 'This task is closed.');
    }
    if (!reviewerPane) {
      throw new DaemonHttpError(
        404,
        'PANE_NOT_FOUND',
        `Reviewer pane ${req.reviewerPaneId} not found in workspace ${workspaceId}.`,
      );
    }

    const maxRounds =
      task.maxReviewRounds || workspace.maxReviewRounds || DEFAULT_MAX_REVIEW_ROUNDS;
    const configuredReviewMode = workspace.reviewMode ?? DEFAULT_REVIEW_MODE;
    const adaptiveConfigured = configuredReviewMode === 'adaptive';
    const normalizedReviewHead = normalizeFullGitSha(resolvedHeadSha);
    const adaptiveDecision = adaptiveConfigured ? getTaskReviewDecision(task) : undefined;
    const adaptiveDecisionValid = Boolean(
      adaptiveDecision && normalizedReviewHead && adaptiveDecision.headSha === normalizedReviewHead,
    );
    const adaptiveNoDecision = adaptiveConfigured && !adaptiveDecisionValid;
    const adaptiveDual = adaptiveConfigured && adaptiveDecisionValid && adaptiveDecision?.scope === 'dual';
    const adaptiveDualInsufficient = adaptiveDual && allPanes.filter((p) => p.role === 'review').length < 2;
    let reviewMode = adaptiveConfigured
      ? (adaptiveDual ? 'dual_consensus' : 'single')
      : resolveEffectiveReviewMode(configuredReviewMode, task, resolvedHeadSha);
    const reviewPanes = allPanes.filter((p) => p.role === 'review');
    const isMultiReview = reviewMode !== 'single' && reviewPanes.length >= 2;
    // A work order owns its synthesis request and escalation policy. Never send a second prompt through generic routing.
    const managedOrder = orderId(task);
    const advisorPane = managedOrder ? undefined : preferredPaneForRole(allPanes, 'advisor');
    const advisorRework = reviewerPane.role === 'advisor' && req.decision === 'changes_requested';
    const advisorRulingAtCap = advisorRework && shouldEscalateReview(task.reviewRound, maxRounds);

    const requestRound = this.store.getLatestReviewRequestRound(task.id);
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
    const last = task.lastReviewVerdict;
    // A new dispatch to this reviewer starts a fresh vote, even for the same text and SHA.
    const mayRetry = isMultiReview
      ? isApproval && task.status === 'active' && reviewerPane.role === 'review'
      : req.decision === 'changes_requested';
    const previous = mayRetry ? existingVerdicts.reduce<ReviewVerdict | undefined>((latest, vote) =>
      vote.reviewerPaneId === reviewerPane.id && sameSha(vote.headSha, resolvedHeadSha) &&
      (!latest || vote.round >= latest.round) ? vote : latest, undefined) : undefined;
    const retry = previous && previous.summary === req.summary &&
      (previous.submittedDecision ?? previous.decision) === req.decision &&
      previous.round >= (reviewerPane.role === 'review'
        ? this.store.getLatestReviewRequestRound(task.id, reviewerPane.id) : requestRound)
      ? previous : undefined;
    const stillCurrent = retry && last?.reviewerPaneId === reviewerPane.id && last.round === retry.round &&
      sameSha(last.headSha, resolvedHeadSha) && retry.round >= requestRound;
    const newlyCapped = stillCurrent && !advisorRework && retry.decision === 'changes_requested' &&
      shouldEscalateReview(retry.round, maxRounds);
    const receiptKey = (vote: ReviewVerdict) => 'feedback:' + createHash('sha256').update(JSON.stringify(vote)).digest('hex');
    if (retry && !newlyCapped) {
      const votes = existingVerdicts.filter((v) => v.round === retry.round && sameSha(v.headSha, resolvedHeadSha));
      const response: RecordReviewResponse = {
        task, verdict: retry, roundVerdicts: votes, escalated: retry.decision === 'escalated', consensusReached: false,
        pendingReviewerPaneIds: reviewPanes.filter((p) => !votes.some((v) => v.reviewerPaneId === p.id &&
          (isNonAdvisorSynthesis || v.decision === 'approved'))).map((p) => p.id),
      };
      if (req.clientRequestId) this.store.saveReviewReceipt(task.id, req, response, 'recorded');
      if (stillCurrent && retry.decision === 'changes_requested' && req.notifyPaneId && task.status === 'active' &&
        this.store.getSynthesisDeliveryState(task.id, req.notifyPaneId, receiptKey(retry)) !== 'active_or_delivered') {
        response.handoff = await this.notifyReviewFeedback(workspace, task, reviewerPane, req.notifyPaneId, retry, maxRounds, receiptKey(retry), req);
      }
      return response;
    }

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
        nextRound = newlyCapped ? retry.round : advisorRework && (advisorRulingAtCap || this.countedFeedbackRound(task, reviewerPane) !== undefined)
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
        revisionId: randomUUID(),
        round: verdictRound,
        decision: escalated && req.decision === 'changes_requested' ? 'escalated' : req.decision,
        ...(escalated && req.decision === 'changes_requested' ? { submittedDecision: req.decision } : {}),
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
      if (adaptiveNoDecision || adaptiveDualInsufficient) {
        consensusReached = false;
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
        if (req.clientRequestId) this.store.saveReviewReceipt(task.id, req, response, 'recorded');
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
        revisionId: randomUUID(),
        round: verdictRound,
        decision: escalated && req.decision === 'changes_requested' ? 'escalated' : req.decision,
        ...(escalated && req.decision === 'changes_requested' ? { submittedDecision: req.decision } : {}),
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
      } else if (adaptiveDual) {
        pendingReviewerPaneIds = reviewPanes
          .filter((p) => votesByPane.get(p.id)?.decision !== 'approved')
          .map((p) => p.id);
        const approvedReviewPaneCount = reviewPanes.filter(
          (p) => votesByPane.get(p.id)?.decision === 'approved',
        ).length;
        consensusReached =
          canApprove &&
          verdictRound >= requestRound &&
          approvedReviewPaneCount >= 2 &&
          !adaptiveNoDecision;
      } else {
        pendingReviewerPaneIds = reviewPanes
          .filter((p) => votesByPane.get(p.id)?.decision !== 'approved')
          .map((p) => p.id);
        consensusReached = canApprove && verdictRound >= requestRound && pendingReviewerPaneIds.length === 0;
      }
    }

    if (!isApproval && task.status !== 'done' && verdictRound >= requestRound) nextReviewedSha = undefined;
    if (appliesApproval) {
      if (managedOrder && consensusReached) {
        const record = this.store.getOrder(managedOrder);
        consensusReached = !!record && record.taskId === task.id &&
          record.reviewers.every(r => votesByPane.get(r.paneId)?.decision === 'approved') &&
          (!record.advisor || record.advisor.paneId === reviewerPane.id);
      }
      let adaptivePromotionBlocked = false;
      if (consensusReached && adaptiveConfigured) {
        const escalationFlagsPresent = Boolean(
          task.metadata?.escalatedToAdvisor ||
          task.metadata?.needsHumanReview ||
          task.metadata?.reviewCapExceeded,
        );
        if (escalationFlagsPresent) {
          adaptivePromotionBlocked = true;
        } else {
          const prospectiveTask: Task = {
            ...task,
            reviewRound: Math.max(task.reviewRound, verdictRound),
            reviewedSha: resolvedHeadSha ?? task.reviewedSha,
            lastReviewVerdict: verdict,
            reviewVerdicts: updatedVerdicts,
          };
          const promotion = await this.evaluateAdaptiveTaskPromotionGate(
            workspace,
            prospectiveTask,
            resolvedHeadSha,
          );
          adaptivePromotionBlocked = !promotion.eligible;
        }
      }
      if (adaptivePromotionBlocked) consensusReached = false;
      let fixedFeedbackBlockedConsensus = false;
      if (
        consensusReached &&
        !adaptiveConfigured &&
        evaluateUserFeedbackGate(task, resolvedHeadSha).length > 0
      ) {
        consensusReached = false;
        fixedFeedbackBlockedConsensus = true;
      }
      nextStatus = consensusReached ? 'ready' : 'review';
      if (consensusReached || fixedFeedbackBlockedConsensus) {
        nextRound = Math.max(task.reviewRound, verdictRound);
        nextReviewedSha = resolvedHeadSha ?? task.reviewedSha;
      }
    }

    // Adaptive ordinary review approvals never clear escalation metadata; needsHumanReview is
    // preserved, and active escalation flags also prevented promotion above.
    const shouldClearStaleEscalation = !adaptiveConfigured && !escalated && (advisorRework || (
      appliesApproval && consensusReached &&
      Boolean(
        task.metadata?.escalatedToAdvisor ||
        task.metadata?.needsHumanReview ||
        task.metadata?.reviewCapExceeded,
      )
    ));

    const approvalReached = req.decision === 'approved' && consensusReached;
    const saved = this.store.updateTaskWith(
      workspaceId,
      task.id,
      {
        status: task.status === 'done' ? task.status : nextStatus,
        reviewRound: nextRound,
        reviewedSha: nextReviewedSha ?? null,
        lastReviewVerdict: isApproval && !appliesApproval ? task.lastReviewVerdict : verdict,
        reviewVerdicts: updatedVerdicts,
        ...(escalated
          ? {
              metadata: {
                ...task.metadata,
                escalatedToAdvisor: true,
                ...(advisorPane ? {} : { needsHumanReview: true }),
                ...(!manualEscalation ? { reviewCapExceeded: true } : {}),
              },
            }
          : shouldClearStaleEscalation
            ? {
                metadata: {
                  ...task.metadata,
                  escalatedToAdvisor: false,
                  needsHumanReview: false,
                  ...(task.metadata?.reviewCapExceeded ? { reviewCapExceeded: false } : {}),
                },
              }
            : {}),
      },
      reviewerPane.name,
      (previous, updated) => {
        assertReviewRevision(previous, req);
        if (req.clientRequestId && isClosedTask(previous)) throw new DaemonHttpError(409, 'TASK_CLOSED', 'This task is closed.');
        if (req.expectedReviewer) assertRecipient(this.store.getPaneInWorkspace(workspaceId, req.reviewerPaneId), req.expectedReviewer);
        if (req.clientRequestId) this.store.saveReviewReceipt(updated.id, req, {
          verdict, escalated, consensusReached, pendingReviewerPaneIds,
        }, 'recorded');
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
            reviewMode: configuredReviewMode,
            ...(configuredReviewMode === 'adaptive' ? { effectiveReviewMode: reviewMode } : {}),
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
    task.currentHeadSha = currentHeadSha;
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
            expectedRecipient: req.expectedRecipient,
            waitForIdle: req.waitForIdle,
            queueIfStopped: req.queueIfStopped,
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
      handoff = await this.notifyReviewFeedback(workspace, task, reviewerPane, req.notifyPaneId, verdict, maxRounds, receiptKey(verdict), req);
    }

    const currentTask = this.store.getTask(task.id);
    if (currentTask) currentTask.currentHeadSha = currentHeadSha;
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

  private notifyReviewFeedback(
    workspace: WorkspaceConfig, task: Task, reviewer: PaneConfig, toPaneId: string,
    vote: ReviewVerdict, maxRounds: number, synthesisKey: string,
    delivery: Pick<RecordReviewRequest, 'expectedRecipient' | 'waitForIdle' | 'queueIfStopped'>,
  ): Promise<HandoffEvent> {
    const toRole = this.store.getPaneInWorkspace(workspace.id, toPaneId)?.role;
    const approved = vote.decision === 'approved';
    const text = approved
      ? `[Review R${vote.round} Approved (awaiting remaining reviewers)] Task "${task.title}" (${task.id}): ${vote.summary}`
      : `[Review R${vote.round}/${maxRounds} Changes Requested] Task "${task.title}": ${vote.summary}`;
    return this.sendToPane(workspace.id, toPaneId, {
      text: attachTaskContext(text, task, { toRole, repoPath: workspace.repoPath }),
      expectedRecipient: delivery.expectedRecipient,
      waitForIdle: delivery.waitForIdle,
      queueIfStopped: delivery.queueIfStopped,
      submit: true, respectDraftShield: true, fromPaneId: reviewer.id,
      kind: approved ? 'review_approved' : 'review_feedback', taskId: task.id,
    }, { fromRole: reviewer.role, round: vote.round, maxRounds, synthesisKey, escalatedToAdvisor: false, skipTaskContextPrefix: true });
  }

  private isAdvisorReadyForGentleNotify(
    workspace: WorkspaceConfig,
    advisor: PaneConfig,
    options: { requireIdle: boolean },
  ): boolean {
    if (!this.ptyManager.isPaneRunning(advisor.id)) return false;
    const state = this.ptyManager.getPaneState(advisor);
    if (state.status === 'exited') return false;
    if (isPaneBlockedForAutomatedDelivery(state.status)) return false;
    const draftWaitMs = workspace.draftWaitMs ?? DEFAULT_DRAFT_WAIT_MS;
    const nowMs = Date.now();
    const protectedUntilMs = state.draftProtectedUntil ? Date.parse(state.draftProtectedUntil) : NaN;
    if (
      isDraftShieldActive(state.lastHumanInputAt, draftWaitMs, nowMs) ||
      (Number.isFinite(protectedUntilMs) && protectedUntilMs > nowMs)
    ) {
      return false;
    }
    if (options.requireIdle && state.status !== 'idle' && state.status !== 'done') {
      return false;
    }
    return true;
  }

  private describeWorkflowChange(
    workspace: WorkspaceConfig,
    change: WorkspaceWorkflowChange,
  ): { headline: string; summary: string } {
    const reviewMode = workspace.reviewMode ?? DEFAULT_REVIEW_MODE;
    const mergeAuthority = workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
    const maxReviewRounds = workspace.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
    const reviewNames = workspace.panes
      .filter((p) => p.role === 'review')
      .map((p) => p.name);

    let headline: string;
    if (change.reason === 'pane_deleted' && change.changedPane) {
      headline = `Pane removed: ${change.changedPane.name} (${change.changedPane.previousRole ?? 'pane'})`;
    } else if (change.reason === 'pane_created' && change.changedPane) {
      headline = `Pane added: ${change.changedPane.name} (${change.changedPane.role ?? 'pane'})`;
    } else if (change.reason === 'pane_updated' && change.changedPane) {
      headline = `Pane role changed: ${change.changedPane.name} (${change.changedPane.previousRole ?? 'unknown'} -> ${change.changedPane.role ?? 'unknown'})`;
    } else if (change.reason === 'workspace_policy_updated') {
      const diffs: string[] = [];
      if (change.previousReviewMode !== undefined && change.previousReviewMode !== reviewMode) {
        diffs.push(`reviewMode: ${change.previousReviewMode} -> ${reviewMode}`);
      }
      if (
        change.previousMergeAuthority !== undefined &&
        change.previousMergeAuthority !== mergeAuthority
      ) {
        diffs.push(`mergeAuthority: ${change.previousMergeAuthority} -> ${mergeAuthority}`);
      }
      if (
        change.previousMaxReviewRounds !== undefined &&
        change.previousMaxReviewRounds !== maxReviewRounds
      ) {
        diffs.push(`maxReviewRounds: ${change.previousMaxReviewRounds} -> ${maxReviewRounds}`);
      }
      headline = diffs.length > 0 ? `Policy updated (${diffs.join(', ')})` : 'Workspace policy updated';
    } else {
      headline = 'Workspace workflow reconciled';
    }

    const reviewersLabel = reviewNames.length > 0 ? reviewNames.join(', ') : 'none';
    const summary = `${headline}. Active squad: reviewMode=${reviewMode}, reviewers=[${reviewersLabel}], mergeAuthority=${mergeAuthority}.`;
    return { headline, summary };
  }

  /**
   * Live-reconciles in-flight `review` and `ready` tasks after workspace policy or squad topology
   * mutations (`PATCH /workspaces/:id`, `POST`/`PATCH`/`DELETE /panes`), auto-acknowledging stale
   * `review_escalated` alerts and gently notifying a running, unblocked Advisor outside Draft Shield
   * without ever interrupting a working Dev pane.
   */
  async reconcileWorkspaceWorkflow(
    workspaceId: string,
    change: WorkspaceWorkflowChange = { reason: 'manual' },
  ): Promise<WorkspaceReconciliationResult> {
    return this.withWorkspaceReconcileLock(workspaceId, () =>
      this.performWorkspaceReconciliation(workspaceId, change),
    );
  }

  private async performWorkspaceReconciliation(
    workspaceId: string,
    change: WorkspaceWorkflowChange,
  ): Promise<WorkspaceReconciliationResult> {
    const result: WorkspaceReconciliationResult = {
      workspaceId,
      promotedTaskIds: [],
      synthesizedTaskIds: [],
      mergeRemindedTaskIds: [],
      acknowledgedAlertIds: [],
      topologyNotified: false,
    };

    const initialWorkspace = this.store.getWorkspace(workspaceId);
    if (!initialWorkspace) return result;

    const { headline: changeHeadline, summary: changeSummary } = this.describeWorkflowChange(
      initialWorkspace,
      change,
    );
    const languageReminder = buildHandoffLanguageReminder(initialWorkspace.agentLanguage);
    const mergeReminderCandidates = new Map<string, Task>();
    let advisorAlreadyNotified = false;

    const unarchivedTasks = this.store.listTasks(workspaceId, { includeArchived: false }).filter(task => !orderId(task));
    const initialMaxRounds = initialWorkspace.maxReviewRounds || DEFAULT_MAX_REVIEW_ROUNDS;
    if (
      change.previousMaxReviewRounds !== undefined &&
      initialMaxRounds !== change.previousMaxReviewRounds
    ) {
      for (const openTask of unarchivedTasks) {
        if (
          !openTask.archived &&
          openTask.status !== 'done' &&
          openTask.status !== 'review' &&
          openTask.maxReviewRounds === change.previousMaxReviewRounds
        ) {
          const synced = this.store.updateTask(
            workspaceId,
            openTask.id,
            { maxReviewRounds: initialMaxRounds },
            'daemon',
          );
          if (synced) this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', synced);
        }
      }
    }

    const reviewTasks = unarchivedTasks.filter((t) => !t.archived && t.status === 'review' && !isExternalPrTask(t));

    for (const candidate of reviewTasks) {
      try {
        await this.withTaskReviewLock(candidate.id, () =>
          this.runTaskOperation(workspaceId, candidate.id, async (lockedTask) => {
            let task = lockedTask;
            if (task.archived || task.status !== 'review') return;

            const currentWs = this.store.getWorkspace(workspaceId);
            if (!currentWs) return;

            const configuredReviewMode = currentWs.reviewMode ?? DEFAULT_REVIEW_MODE;
            let reviewMode = configuredReviewMode;
            const mergeAuthority = currentWs.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
            const advisorCanMerge = mergeAuthority === 'advisor' || mergeAuthority === 'either';
            const workspaceMaxRounds = currentWs.maxReviewRounds || DEFAULT_MAX_REVIEW_ROUNDS;
            const inheritedWorkspaceCap =
              change.previousMaxReviewRounds !== undefined &&
              workspaceMaxRounds !== change.previousMaxReviewRounds &&
              task.maxReviewRounds === change.previousMaxReviewRounds;
            const effectiveMaxRounds = inheritedWorkspaceCap
              ? workspaceMaxRounds
              : task.maxReviewRounds || workspaceMaxRounds;

            // Sync inherited task maxReviewRounds when workspace policy changes, and clear stale
            // reviewCapExceeded escalations if raising the cap unblocks this task.
            if (
              change.previousMaxReviewRounds !== undefined &&
              workspaceMaxRounds !== change.previousMaxReviewRounds
            ) {
              const capUnblocked =
                effectiveMaxRounds > change.previousMaxReviewRounds &&
                task.metadata?.reviewCapExceeded === true &&
                !shouldEscalateReview(task.reviewRound, effectiveMaxRounds);

              if (inheritedWorkspaceCap || capUnblocked) {
                const clearAllEscalation = capUnblocked && task.metadata?.needsHumanReview !== true;
                const updatedCap = updateTaskWithAlerts(
                  this.store,
                  workspaceId,
                  task.id,
                  {
                    ...(inheritedWorkspaceCap ? { maxReviewRounds: effectiveMaxRounds } : {}),
                    ...(capUnblocked
                      ? {
                          metadata: {
                            ...task.metadata,
                            reviewCapExceeded: false,
                            ...(clearAllEscalation ? { escalatedToAdvisor: false } : {}),
                          },
                        }
                      : {}),
                  },
                  'daemon',
                  clearAllEscalation,
                );
                if (updatedCap) {
                  task = updatedCap.task;
                  for (const alert of updatedCap.acknowledgedAlerts) {
                    result.acknowledgedAlertIds.push(alert.id);
                    this.callbacks.onAlertUpdated?.(workspaceId, alert);
                  }
                  this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', task);
                }
              }
            }

            const head = await this.resolveReviewHead(task, currentWs.repoPath);
            task = this.store.getTask(task.id) ?? task;
            if (task.archived || task.status !== 'review') return;
            if (head.git && hasBoundReviewHead(task) && !head.sha) return;
            reviewMode = resolveEffectiveReviewMode(configuredReviewMode, task, head.sha);

            if (configuredReviewMode === 'adaptive') {
              const goal = await this.evaluateAdaptiveTaskPromotionGate(currentWs, task, head.sha);
              task = this.store.getTask(task.id) ?? task;
              if (task.archived || task.status !== 'review') return;
              if (!goal.eligible || !goal.headSha || !goal.targetBranch || !goal.targetSha) return;
              const gate = this.gitManager.evaluateAdaptiveMergeGate(
                currentWs,
                task,
                goal.headSha,
                goal.targetBranch,
                goal.targetSha,
              );
              if (gate.blockers.length > 0) return;
              const decision = getTaskReviewDecision(task);
              const verdicts = this.reviewVerdicts(task);
              const matchingVerdicts = verdicts.filter(
                (vote) => typeof vote.headSha === 'string' && vote.headSha === goal.headSha,
              );
              const latestShaRound = matchingVerdicts.reduce((max, vote) => Math.max(max, vote.round), 0);
              const requestRound = this.store.getLatestReviewRequestRound(task.id);
              const activeRound = Math.max(latestShaRound, task.reviewRound, requestRound);
              const latestVotes = new Map<string, ReviewVerdict>();
              for (const vote of matchingVerdicts) {
                const prior = latestVotes.get(vote.reviewerPaneId);
                if (!prior || prior.createdAt <= vote.createdAt) latestVotes.set(vote.reviewerPaneId, vote);
              }
              const approverNames = currentWs.panes
                .filter((pane) => pane.role === 'review' && latestVotes.get(pane.id)?.decision === 'approved')
                .map((pane) => pane.name)
                .join(', ');
              const nextReviewedSha =
                decision?.scope === 'direct'
                  ? task.reviewedSha
                  : (task.reviewedSha === goal.headSha ? task.reviewedSha : goal.headSha);
              const saved = this.store.updateTaskWith(
                workspaceId,
                task.id,
                {
                  status: 'ready',
                  reviewRound: Math.max(task.reviewRound, activeRound),
                  ...(nextReviewedSha ? { reviewedSha: nextReviewedSha } : {}),
                },
                'daemon',
                (previous, updated) => {
                  const kinds = resolveStaleAlertKindsForTaskTransition(previous, updated, false, false);
                  const acknowledgedAlerts = this.store.acknowledgeAlertsByTask(
                    workspaceId,
                    updated.id,
                    kinds,
                  );
                  this.store.addTaskEvent({
                    taskId: updated.id,
                    workspaceId,
                    type: 'review_recorded',
                    actor: 'daemon',
                    summary: `Live reconciliation promoted adaptive task to ready (${changeHeadline})${approverNames ? `; approved by ${approverNames}` : ''} @ ${goal.headSha!.slice(0, 8)}`,
                    payload: {
                      liveReconciliation: true,
                      reason: change.reason,
                      round: activeRound,
                      headSha: goal.headSha,
                      reviewMode: configuredReviewMode,
                      approvers: [...latestVotes.entries()]
                        .filter(([, vote]) => vote.decision === 'approved')
                        .map(([paneId]) => paneId),
                    },
                  });
                  const mergeReadyAlert = !updated.archived
                    ? this.store.createAlert({
                        workspaceId,
                        taskId: updated.id,
                        kind: 'merge_ready',
                        severity: 'info',
                        title: `Ready to merge: ${updated.title}`,
                        message: `Adaptive merge gate satisfied${approverNames ? `; approved by ${approverNames}` : ''} at SHA ${goal.headSha!.slice(0, 8)} (${changeHeadline}).`,
                      })
                    : undefined;
                  return { task: updated, acknowledgedAlerts, mergeReadyAlert };
                },
              );
              if (!saved) return;
              for (const alert of saved.acknowledgedAlerts) {
                result.acknowledgedAlertIds.push(alert.id);
                this.callbacks.onAlertUpdated?.(workspaceId, alert);
              }
              if (saved.mergeReadyAlert) this.callbacks.onAlertCreated?.(workspaceId, saved.mergeReadyAlert);
              this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', saved.task);
              result.promotedTaskIds.push(saved.task.id);
              const adaptiveAdvisorPane = currentWs.panes.find((pane) => pane.role === 'advisor');
              if (advisorCanMerge && adaptiveAdvisorPane) {
                mergeReminderCandidates.set(saved.task.id, saved.task);
              }
              return;
            }

            const verdicts = this.reviewVerdicts(task);
            const matchingVerdicts = verdicts.filter((v) => matchesReviewHead(head, v.headSha));
            if (matchingVerdicts.length === 0) return;

            const requestRound = this.store.getLatestReviewRequestRound(task.id);
            const latestShaRound = matchingVerdicts.reduce((max, v) => Math.max(max, v.round), 0);
            const activeRound = Math.max(latestShaRound, task.reviewRound, requestRound);
            if (latestShaRound < activeRound) return;

            const votesByPane = new Map<string, ReviewVerdict>();
            for (const vote of matchingVerdicts) {
              if (vote.round !== activeRound) continue;
              const prior = votesByPane.get(vote.reviewerPaneId);
              if (!prior || prior.createdAt <= vote.createdAt) {
                votesByPane.set(vote.reviewerPaneId, vote);
              }
            }

            const survivingReviewPanes = currentWs.panes.filter((p) => p.role === 'review');
            if (survivingReviewPanes.length === 0) return;
            const currentAdvisorPane = currentWs.panes.find((p) => p.role === 'advisor');

            const survivingEntries = survivingReviewPanes.map((pane) => ({
              pane,
              vote: votesByPane.get(pane.id),
            }));
            const allSurvivingApproved = survivingEntries.every(
              (entry) => entry.vote?.decision === 'approved',
            );
            const anySurvivingApproved = survivingEntries.some(
              (entry) => entry.vote?.decision === 'approved',
            );
            const anySurvivingRejection = survivingEntries.some(
              (entry) => entry.vote !== undefined && entry.vote.decision !== 'approved',
            );

            const shouldSynthesizeWithAdvisor =
              reviewMode === 'advisor_synthesizes' && Boolean(currentAdvisorPane);

            if (shouldSynthesizeWithAdvisor) {
              if (!allSurvivingApproved || !currentAdvisorPane) return;

              const synthesisKey = computeSynthesisKey(
                activeRound,
                head.sha,
                survivingReviewPanes,
                votesByPane,
              );
              const deliveryState = this.store.getSynthesisDeliveryState(
                task.id,
                currentAdvisorPane.id,
                synthesisKey,
              );
              if (deliveryState === 'active_or_delivered') {
                advisorAlreadyNotified = true;
              } else if (
                this.isAdvisorReadyForGentleNotify(currentWs, currentAdvisorPane, {
                  requireIdle: false,
                })
              ) {
                const shaTag = head.sha ? ` @ ${head.sha.slice(0, 8)}` : '';
                const synthesisText = [
                  `[Advisor Synthesis R${activeRound}] [Squad Updated] ${changeSummary}`,
                  `Task "${task.title}" (${task.id}) now has unanimous approval from all surviving reviewers for current HEAD${shaTag}.`,
                  formatCollectedReviews(survivingReviewPanes, votesByPane),
                  languageReminder,
                ].join('\n');

                const handoff = await this.sendToPane(
                  workspaceId,
                  currentAdvisorPane.id,
                  {
                    text: attachTaskContext(synthesisText, task),
                    submit: true,
                    respectDraftShield: true,
                    allowWhenBlocked: false,
                    waitForIdle: true,
                    queueIfStopped: false,
                    deliveryMode: 'fail_if_stopped',
                    kind: 'review_approved',
                    taskId: task.id,
                  },
                  {
                    fromRole: 'daemon',
                    round: activeRound,
                    maxRounds: effectiveMaxRounds,
                    synthesisKey,
                    skipTaskContextPrefix: true,
                  },
                );

                if (
                  handoff.deliveryStatus !== 'failed' &&
                  handoff.deliveryStatus !== 'cancelled'
                ) {
                  result.synthesizedTaskIds.push(task.id);
                  advisorAlreadyNotified = true;
                }
              }

              // If the task was previously marked needsHumanReview solely due to missing Advisor,
              // clear the stale human-review alert now that an Advisor pane exists and reviews passed.
              if (
                task.metadata?.needsHumanReview === true &&
                !shouldEscalateReview(task.reviewRound, effectiveMaxRounds)
              ) {
                const cleared = updateTaskWithAlerts(
                  this.store,
                  workspaceId,
                  task.id,
                  {
                    metadata: {
                      ...task.metadata,
                      needsHumanReview: false,
                      ...(task.metadata?.reviewCapExceeded ? { reviewCapExceeded: false } : {}),
                    },
                  },
                  'daemon',
                  true,
                );
                if (cleared) {
                  for (const alert of cleared.acknowledgedAlerts) {
                    result.acknowledgedAlertIds.push(alert.id);
                    this.callbacks.onAlertUpdated?.(workspaceId, alert);
                  }
                  this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', cleared.task);
                }
              }
              return;
            }

            if (evaluateUserFeedbackGate(task, head.sha).length > 0) return;
            const satisfiedForReady =
              reviewMode === 'single'
                ? anySurvivingApproved && !anySurvivingRejection
                : allSurvivingApproved;
            if (!satisfiedForReady) return;

            const approverNames = survivingEntries
              .filter((entry) => entry.vote?.decision === 'approved')
              .map((entry) => entry.pane.name)
              .join(', ');
            const nextReviewedSha = head.sha ?? task.reviewedSha;
            const nextRound = Math.max(task.reviewRound, activeRound);

            const saved = this.store.updateTaskWith(
              workspaceId,
              task.id,
              {
                status: 'ready',
                reviewRound: nextRound,
                reviewedSha: nextReviewedSha,
                metadata: {
                  ...task.metadata,
                  escalatedToAdvisor: false,
                  needsHumanReview: false,
                  ...(task.metadata?.reviewCapExceeded ? { reviewCapExceeded: false } : {}),
                },
              },
              'daemon',
              (previous, updated) => {
                const kinds = resolveStaleAlertKindsForTaskTransition(previous, updated, true, false);
                const acknowledgedAlerts = this.store.acknowledgeAlertsByTask(
                  workspaceId,
                  updated.id,
                  kinds,
                );
                this.store.addTaskEvent({
                  taskId: updated.id,
                  workspaceId,
                  type: 'review_recorded',
                  actor: 'daemon',
                  summary: `Live reconciliation promoted task to ready (${changeHeadline}); approved by ${approverNames}${nextReviewedSha ? ` @ ${nextReviewedSha.slice(0, 8)}` : ''}`,
                  payload: {
                    liveReconciliation: true,
                    reason: change.reason,
                    round: activeRound,
                    headSha: nextReviewedSha,
                    reviewMode,
                    approvers: survivingEntries
                      .filter((entry) => entry.vote?.decision === 'approved')
                      .map((entry) => entry.pane.id),
                  },
                });
                const mergeReadyAlert = !updated.archived
                  ? this.store.createAlert({
                      workspaceId,
                      taskId: updated.id,
                      kind: 'merge_ready',
                      severity: 'info',
                      title: `Ready to merge: ${updated.title}`,
                      message: `Approved by ${approverNames}${nextReviewedSha ? ` at SHA ${nextReviewedSha.slice(0, 8)}` : ''} (${changeHeadline}).`,
                    })
                  : undefined;
                return { task: updated, acknowledgedAlerts, mergeReadyAlert };
              },
            );

            if (!saved) return;
            for (const alert of saved.acknowledgedAlerts) {
              result.acknowledgedAlertIds.push(alert.id);
              this.callbacks.onAlertUpdated?.(workspaceId, alert);
            }
            if (saved.mergeReadyAlert) {
              this.callbacks.onAlertCreated?.(workspaceId, saved.mergeReadyAlert);
            }
            this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', saved.task);
            result.promotedTaskIds.push(saved.task.id);

            if (advisorCanMerge && currentAdvisorPane) {
              mergeReminderCandidates.set(saved.task.id, saved.task);
            }
          }),
        );
      } catch (err) {
        const details = err instanceof DaemonHttpError ? err.details : undefined;
        if (
          err instanceof DaemonHttpError &&
          (err.code === 'TASK_NOT_FOUND' || (err.code === 'TASK_TRANSFER_HAS_CODE_CHANGES' && details && typeof details === 'object' && 'reason' in details && details.reason === 'in_use'))
        ) {
          continue;
        }
        throw err;
      }
    }

    // Re-read latest workspace after async review reconciliations
    const latestWorkspace = this.store.getWorkspace(workspaceId);
    if (!latestWorkspace) return result;

    const latestReviewMode = latestWorkspace.reviewMode ?? DEFAULT_REVIEW_MODE;
    const latestMergeAuthority = latestWorkspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
    const latestAdvisorCanMerge =
      latestMergeAuthority === 'advisor' || latestMergeAuthority === 'either';
    const advisorPane = preferredPaneForRole(latestWorkspace.panes, 'advisor');

    const mergeAuthorityOpenedForAdvisor =
      latestAdvisorCanMerge && change.previousMergeAuthority === 'human';
    if (mergeAuthorityOpenedForAdvisor) {
      for (const task of this.store.listTasks(workspaceId, { includeArchived: false })) {
        if (!task.archived && task.status === 'ready' && !isExternalPrTask(task) && !orderId(task)) {
          mergeReminderCandidates.set(task.id, task);
        }
      }
    }

    // Gentle merge reminder for ready tasks when Advisor is running, idle, unblocked, outside Draft Shield
    if (
      mergeReminderCandidates.size > 0 &&
      advisorPane &&
      latestAdvisorCanMerge &&
      this.isAdvisorReadyForGentleNotify(latestWorkspace, advisorPane, { requireIdle: true })
    ) {
      const readyList = [...mergeReminderCandidates.values()].sort(
        (a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER),
      );
      const primaryTask = readyList[0]!;
      const mergeKey = `reconcile_merge:${createHash('sha256')
        .update(
          JSON.stringify([
            workspaceId,
            latestMergeAuthority,
            readyList.map((t) => [t.id, t.reviewedSha ?? t.verifiedSha ?? '']),
          ]),
        )
        .digest('hex')}`;

      const lastMergeKey = this.store.getLatestDeliveredSynthesisKeyByPrefix(
        workspaceId,
        advisorPane.id,
        'reconcile_merge:',
      );
      const taskMergeDelivery = this.store.getSynthesisDeliveryState(
        primaryTask.id,
        advisorPane.id,
        mergeKey,
      );

      if (lastMergeKey === mergeKey || taskMergeDelivery === 'active_or_delivered') {
        advisorAlreadyNotified = true;
      } else {
        const taskLines = readyList.map((t) => {
          const sha = t.reviewedSha ?? t.verifiedSha;
          return `- #${t.seq} (${t.id}) ${t.title}${sha ? ` @ ${sha.slice(0, 8)}` : ''}`;
        });
        const reminderText = [
          `[Squad Updated] ${changeSummary}`,
          `Ready task(s) can now be merged locally by Advisor (mergeAuthority=${latestMergeAuthority}):`,
          ...taskLines,
          'Run `24h tasks merge-preview \'#N\' --json` and `24h tasks merge \'#N\' --sha <headSha> --cleanup` (local-only; never `git push`).',
          languageReminder,
        ].join('\n');

        const handoff = await this.sendToPane(
          workspaceId,
          advisorPane.id,
          {
            text: reminderText,
            submit: true,
            respectDraftShield: true,
            allowWhenBlocked: false,
            waitForIdle: true,
            queueIfStopped: false,
            deliveryMode: 'fail_if_stopped',
            kind: 'patrol_wake',
            taskId: primaryTask.id,
          },
          {
            fromRole: 'daemon',
            synthesisKey: mergeKey,
            skipTaskContextPrefix: true,
          },
        );

        if (handoff.deliveryStatus !== 'failed' && handoff.deliveryStatus !== 'cancelled') {
          result.mergeRemindedTaskIds.push(...readyList.map((t) => t.id));
          advisorAlreadyNotified = true;
        }
      }
    }

    // Concise, deduplicated [Squad Updated] topology notification to running Advisor
    const hasTopologyOrReviewModeChange =
      change.reason === 'pane_created' ||
      change.reason === 'pane_deleted' ||
      (change.reason === 'pane_updated' &&
        change.changedPane?.previousRole !== change.changedPane?.role) ||
      (change.reason === 'workspace_policy_updated' &&
        change.previousReviewMode !== undefined &&
        change.previousReviewMode !== latestReviewMode);

    if (
      hasTopologyOrReviewModeChange &&
      !advisorAlreadyNotified &&
      advisorPane &&
      this.isAdvisorReadyForGentleNotify(latestWorkspace, advisorPane, { requireIdle: false })
    ) {
      const paneTopology = latestWorkspace.panes
        .map((p) => [p.id, p.name, p.role] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const topologyKey = `squad_topology:${createHash('sha256')
        .update(
          JSON.stringify([workspaceId, latestReviewMode, latestMergeAuthority, paneTopology]),
        )
        .digest('hex')}`;

      const lastTopologyKey = this.store.getLatestDeliveredSynthesisKeyByPrefix(
        workspaceId,
        advisorPane.id,
        'squad_topology:',
      );

      if (lastTopologyKey !== topologyKey) {
        const topologyText = `[Squad Updated] ${changeSummary}\n${languageReminder}`;
        const handoff = await this.sendToPane(
          workspaceId,
          advisorPane.id,
          {
            text: topologyText,
            submit: true,
            respectDraftShield: true,
            allowWhenBlocked: false,
            waitForIdle: true,
            queueIfStopped: false,
            deliveryMode: 'fail_if_stopped',
            kind: 'human_note',
          },
          {
            fromRole: 'daemon',
            synthesisKey: topologyKey,
            skipTaskContextPrefix: true,
          },
        );

        if (handoff.deliveryStatus !== 'failed' && handoff.deliveryStatus !== 'cancelled') {
          result.topologyNotified = true;
        }
      }
    }

    return result;
  }
}
