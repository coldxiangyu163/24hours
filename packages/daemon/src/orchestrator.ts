import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_REVIEW_MODE,
  shouldEscalateReview,
  type Alert,
  type CreateHandoffRequest,
  type CreateHandoffResponse,
  type HandoffEvent,
  type HandoffKind,
  type PaneConfig,
  type RecordReviewRequest,
  type RecordReviewResponse,
  type ReviewVerdict,
  type SendPaneMessageRequest,
  type Task,
  type TaskAttachment,
  type TaskStatus,
} from '@24hours/shared';
import { DaemonHttpError } from './errors.js';
import type { GitManager } from './gitManager.js';
import type { PtyManager } from './ptyManager.js';
import type { DaemonStore } from './store.js';

export interface OrchestratorCallbacks {
  onBoardUpdated?: (
    workspaceId: string,
    reason: 'task_created' | 'task_updated' | 'task_deleted' | 'task_merged' | 'workspace_updated',
    task?: Task,
  ) => void;
  onHandoffCreated?: (workspaceId: string, handoff: HandoffEvent) => void;
  onAlertCreated?: (workspaceId: string, alert: Alert) => void;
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

export function formatAttachmentsBlock(attachments: readonly TaskAttachment[]): string {
  if (!attachments || attachments.length === 0) return '';
  const lines = attachments.map((att) => `- [${att.kind}] ${att.name} -> ${att.path}`);
  return `[Attachments (${attachments.length})]\n${lines.join('\n')}`;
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

function appendMissingAttachments(
  text: string,
  attachments: readonly TaskAttachment[],
): string {
  if (!attachments || attachments.length === 0) return text;
  const missing = attachments.filter((att) => !text.includes(att.path));
  if (missing.length === 0) return text;
  const block = formatAttachmentsBlock(missing);
  return text.trim().length > 0 ? `${text}\n\n${block}` : block;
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

function formatCollectedReviews(
  reviewPanes: readonly PaneConfig[],
  votes: ReadonlyMap<string, ReviewVerdict>,
): string {
  const reported: string[] = [];
  const pending: string[] = [];
  for (const pane of reviewPanes) {
    const vote = votes.get(pane.id);
    if (vote) {
      reported.push(`${pane.name}=${vote.decision} (${vote.summary})`);
    } else {
      pending.push(pane.name);
    }
  }
  const progress = pending.length > 0
    ? `Pending reviewers: ${pending.join(', ')}.`
    : 'All reviewers reported — please synthesize findings and decide.';
  return `\nCollected verdicts (${reported.length}/${reviewPanes.length}): ${reported.join('; ')}. ${progress}`;
}

export class Orchestrator {
  private readonly store: DaemonStore;
  private readonly ptyManager: PtyManager;
  private readonly gitManager: GitManager;
  private readonly callbacks: OrchestratorCallbacks;

  constructor(options: {
    store: DaemonStore;
    ptyManager: PtyManager;
    gitManager: GitManager;
    callbacks?: OrchestratorCallbacks;
  }) {
    this.store = options.store;
    this.ptyManager = options.ptyManager;
    this.gitManager = options.gitManager;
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
    extra: {
      fromRole?: HandoffEvent['fromRole'];
      round?: number;
      synthesisHeadSha?: string;
      maxRounds?: number;
      escalatedToAdvisor?: boolean;
      skipTaskContextPrefix?: boolean;
    } = {},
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

    let effectiveText = req.text;
    let task: Task | undefined;

    if (req.taskId) {
      task = this.store.getTaskInWorkspace(workspaceId, req.taskId);
      if (task) {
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

        // Maintain activeTaskId + worktree binding on target pane and broadcast pty:status
        this.ptyManager.setActiveTask(toPane.id, task.id, {
          worktreePath: task.worktreePath,
          branchName: task.branchName,
        });

        // Align Dev's working directory with the task worktree
        if (toPane.role === 'dev' && task.worktreePath) {
          this.ptyManager.alignPaneWorktree(toPane.id, task.worktreePath, task.branchName);
        }

        if (!extra.skipTaskContextPrefix && req.kind !== 'patrol_wake') {
          effectiveText = attachTaskContext(req.text, task, {
            toRole: toPane.role,
            repoPath: workspace.repoPath,
            extraAttachments: req.attachments,
          });
        } else if (req.attachments && req.attachments.length > 0) {
          effectiveText = appendMissingAttachments(effectiveText, req.attachments);
        }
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
      taskId: task?.id ?? req.taskId,
      fromPaneId: fromPane?.id ?? req.fromPaneId,
      fromRole: extra.fromRole ?? fromPane?.role ?? 'human',
      toPaneId: toPane.id,
      toRole: toPane.role,
      kind: req.kind ?? 'human_note',
      message: effectiveText,
      attachments: effectiveAttachments,
      round: extra.round,
      synthesisHeadSha: extra.synthesisHeadSha,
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
      text: effectiveText,
      submit: req.submit ?? true,
      respectDraftShield: req.respectDraftShield ?? true,
      waitForIdle: req.waitForIdle ?? false,
      queueIfStopped: req.queueIfStopped,
      deliveryMode: req.deliveryMode,
      onUpdate: (update) => {
        emittedViaCallback = true;
        const updated = this.store.updateHandoff(handoff.id, update);
        if (updated) {
          this.callbacks.onHandoffCreated?.(workspaceId, updated);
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

    let task = this.store.getTaskInWorkspace(workspaceId, taskId);
    if (!task) {
      throw new DaemonHttpError(
        404,
        'TASK_NOT_FOUND',
        `Task ${taskId} not found in workspace ${workspaceId}.`,
      );
    }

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

    const isReviewBounce =
      req.kind === 'review_feedback' ||
      (fromPane?.role === 'review' && requestedTarget.role === 'dev');
    const isReviewSubmit =
      req.kind === 'review_request' ||
      (fromPane?.role === 'dev' && requestedTarget.role === 'review');

    let reviewRound = task.reviewRound;
    let capExceeded = false;

    if (isReviewBounce) {
      reviewRound += 1;
      if (shouldEscalateReview(reviewRound, maxRounds)) {
        capExceeded = true;
      }
    } else if (isReviewSubmit && shouldEscalateReview(reviewRound, maxRounds)) {
      capExceeded = true;
    }

    const manualEscalation = req.kind === 'advisor_escalation' && !capExceeded;
    const escalated = capExceeded || manualEscalation;

    // Lazily provision an isolated worktree when dispatching to Dev if repo is a valid Git checkout.
    // Never eagerly provision a worktree for Advisor intake or Review handoffs.
    if (
      !escalated &&
      workspace.worktreeEnabled &&
      !task.worktreePath &&
      (requestedTarget.role === 'dev' ||
        (req.kind === 'assign' &&
          requestedTarget.role !== 'advisor' &&
          requestedTarget.role !== 'review'))
    ) {
      if (await this.gitManager.isGitRepo(workspace.repoPath)) {
        try {
          const ensured = await this.gitManager.ensureTaskWorktree(workspace, task);
          task = ensured.task;
        } catch {
          // non-fatal: proceed with handoff even if worktree creation couldn't run
        }
      }
    }

    const advisorPane: PaneConfig | undefined = escalated
      ? this.store.findPaneByRole(workspaceId, 'advisor')
      : undefined;

    const displayRound = isReviewSubmit && !escalated ? reviewRound + 1 : reviewRound;

    // Handle escalation when NO Advisor pane exists: NEVER bounce/self-loop to reviewerPane!
    if (escalated && !advisorPane) {
      task =
        this.store.updateTask(
          workspaceId,
          task.id,
          {
            status: 'review',
            reviewRound,
            metadata: {
              ...(task.metadata ?? {}),
              escalatedToAdvisor: true,
              needsHumanReview: true,
            },
          },
          fromPane?.name ?? 'daemon',
        ) ?? task;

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

      const alert = this.store.createAlert({
        workspaceId,
        kind: 'review_escalated',
        severity: 'warning',
        title: manualEscalation
          ? `Manual escalation needs human review: ${task.title}`
          : `Review cap reached (no Advisor pane): ${task.title}`,
        message: manualEscalation
          ? `Manual escalation requested ("${req.message.slice(0, 180)}"), but no Advisor pane is configured — human review is needed.`
          : `Task reached ${reviewRound}/${maxRounds} review rounds, and no Advisor pane is configured — human review is needed.`,
        taskId: task.id,
      });

      this.callbacks.onHandoffCreated?.(workspaceId, handoff);
      this.callbacks.onAlertCreated?.(workspaceId, alert);
      this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', task);

      return { handoff, task, escalated: true };
    }

    const effectiveTarget = advisorPane ?? requestedTarget;
    const effectiveKind: HandoffKind = escalated ? 'advisor_escalation' : req.kind;

    let effectiveMessage: string;
    if (manualEscalation) {
      effectiveMessage = `[Advisor Escalation] Task "${task.title}" (${task.id}): ${req.message}`;
    } else if (capExceeded) {
      effectiveMessage = `[Escalation R${reviewRound}/${maxRounds}] Task "${task.title}" (${task.id}) exceeded max review rounds (${maxRounds}). Original handoff: ${req.message}`;
    } else {
      effectiveMessage = req.message;
    }
    effectiveMessage = attachTaskContext(effectiveMessage, task, {
      toRole: effectiveTarget.role,
      repoPath: workspace.repoPath,
      extraAttachments: req.attachments,
    });

    let nextStatus: TaskStatus = task.status;
    let nextAssignedPaneId: string | undefined = task.assignedPaneId;

    if (escalated) {
      nextStatus = 'review';
    } else if (req.kind === 'assign') {
      if (effectiveTarget.role === 'advisor') {
        // Advisor unified intake: keep task in inbox (or current column) until Advisor assigns Dev
        nextAssignedPaneId = effectiveTarget.id;
      } else {
        nextStatus = 'active';
        nextAssignedPaneId = effectiveTarget.id;
      }
    } else if (req.kind === 'review_request' || effectiveTarget.role === 'review') {
      nextStatus = 'review';
    } else if (req.kind === 'review_feedback') {
      nextStatus = 'active';
      if (effectiveTarget.role === 'dev') {
        nextAssignedPaneId = effectiveTarget.id;
      }
    } else if (req.kind === 'review_approved') {
      nextStatus = 'ready';
    } else if (effectiveTarget.role === 'dev' && task.status === 'inbox') {
      nextStatus = 'active';
      nextAssignedPaneId = effectiveTarget.id;
    }

    task =
      this.store.updateTask(
        workspaceId,
        task.id,
        {
          status: nextStatus,
          assignedPaneId: nextAssignedPaneId,
          reviewRound,
          ...(escalated
            ? { metadata: { ...(task.metadata ?? {}), escalatedToAdvisor: true } }
            : {}),
        },
        fromPane?.name ?? 'daemon',
      ) ?? task;

    const handoff = await this.sendToPane(
      workspaceId,
      effectiveTarget.id,
      {
        text: effectiveMessage,
        submit: true,
        respectDraftShield: req.respectDraftShield ?? true,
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

      const alert = this.store.createAlert({
        workspaceId,
        kind: 'review_escalated',
        severity: 'warning',
        title: manualEscalation
          ? `Escalated to Advisor: ${task.title}`
          : `Review cap reached: ${task.title}`,
        message: manualEscalation
          ? `Task was manually escalated to Advisor (${advisorPane!.name}): ${req.message.slice(0, 200)}`
          : `Task reached ${reviewRound}/${maxRounds} review rounds and was automatically escalated to Advisor (${advisorPane!.name}).`,
        paneId: advisorPane!.id,
        taskId: task.id,
      });
      this.callbacks.onAlertCreated?.(workspaceId, alert);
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

    this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', task);

    return {
      handoff,
      task,
      escalated,
    };
  }

  private sendAdvisorSynthesis(
    task: Task,
    reviewer: PaneConfig,
    advisor: PaneConfig,
    verdict: ReviewVerdict,
    maxRounds: number,
    collectedReviews: string,
  ): Promise<HandoffEvent> {
    const message = `[Advisor Synthesis R${verdict.round}] Task "${task.title}" (${task.id}) received ${verdict.decision} from ${reviewer.name}: ${verdict.summary}.${collectedReviews}`;
    return this.sendToPane(
      task.workspaceId,
      advisor.id,
      {
        text: message,
        fromPaneId: reviewer.id,
        kind: verdict.decision === 'approved' ? 'review_approved' : 'review_feedback',
        taskId: task.id,
      },
      { round: verdict.round, maxRounds, synthesisHeadSha: verdict.headSha ?? '' },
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

    let task = this.store.resolveTask(workspaceId, taskId);

    const providedSha = typeof req.headSha === 'string' ? req.headSha.trim() : '';
    let resolvedHeadSha: string | undefined = providedSha.length > 0 ? providedSha : undefined;
    if (task && !resolvedHeadSha) {
      const hasWorktree = Boolean(task.worktreePath && existsSync(task.worktreePath));
      const targetDir = hasWorktree ? task.worktreePath! : workspace.repoPath;
      const targetRef = task.branchName?.trim() || 'HEAD';
      if (await this.gitManager.isGitRepo(targetDir)) {
        try {
          resolvedHeadSha = await this.gitManager.getHeadSha(targetDir, targetRef);
        } catch {
          if (hasWorktree && targetRef !== 'HEAD') {
            try {
              resolvedHeadSha = await this.gitManager.getHeadSha(targetDir, 'HEAD');
            } catch {
              // ignore if repo has no commits yet
            }
          }
        }
      }
      // Another reviewer may have recorded a verdict while Git was resolving HEAD.
      task = this.store.getTask(task.id);
    }
    if (!task) {
      throw new DaemonHttpError(
        404,
        'TASK_NOT_FOUND',
        `Task ${taskId} not found in workspace ${workspaceId}.`,
      );
    }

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

    const isNonAdvisorSynthesis =
      isMultiReview && reviewMode === 'advisor_synthesizes' && reviewerPane.role !== 'advisor';
    const synthesisAdvisor = isNonAdvisorSynthesis ? advisorPane : undefined;
    const isLateApproval =
      isNonAdvisorSynthesis &&
      req.decision === 'approved' &&
      (task.status === 'ready' || task.status === 'done') &&
      resolvedHeadSha !== undefined &&
      task.reviewedSha === resolvedHeadSha;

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

    const existingVerdicts: ReviewVerdict[] = Array.isArray(task.reviewVerdicts)
      ? task.reviewVerdicts
      : [];

    const now = new Date().toISOString();
    let escalated = false;
    let manualEscalation = false;
    let handoff: HandoffEvent | undefined;
    let nextRound = task.reviewRound;
    let verdictRound = task.reviewRound + 1;
    let nextStatus: TaskStatus = task.status;
    let nextReviewedSha = task.reviewedSha;
    let consensusReached = false;
    let updatedVerdicts: ReviewVerdict[] = existingVerdicts;
    let roundVerdicts: ReviewVerdict[] = [];
    let collectedReviews = '';
    let pendingReviewerPaneIds: string[] = [];
    let shouldRouteToAdvisorSynthesis = false;
    let verdict: ReviewVerdict;

    if (!isMultiReview) {
      // Single-review mode (or < 2 review panes): 100% backward compatible
      if (req.decision === 'approved') {
        nextRound = Math.max(1, task.reviewRound + 1);
        verdictRound = nextRound;
        nextStatus = 'ready';
        nextReviewedSha = resolvedHeadSha ?? task.reviewedSha;
        consensusReached = true;
      } else if (req.decision === 'changes_requested') {
        nextRound = task.reviewRound + 1;
        verdictRound = nextRound;
        escalated = shouldEscalateReview(nextRound, maxRounds);
        nextStatus = escalated ? 'review' : 'active';
        consensusReached = false;
      } else {
        // Explicit `decision: 'escalated'`
        nextRound = task.reviewRound + 1;
        verdictRound = nextRound;
        escalated = true;
        manualEscalation = task.reviewRound < maxRounds;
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
      if (consensusReached) {
        pendingReviewerPaneIds = [];
      } else {
        const approvedIds = new Set(
          roundVerdicts.filter((v) => v.decision === 'approved').map((v) => v.reviewerPaneId),
        );
        pendingReviewerPaneIds = reviewPanes
          .map((p) => p.id)
          .filter((id) => !approvedIds.has(id));
      }
    } else {
      // Multi-review aggregation (`dual_consensus` | `advisor_synthesizes`) with >= 2 review panes
      const shaVerdicts = existingVerdicts.filter((v) => sameSha(v.headSha, resolvedHeadSha));
      const latestRound = shaVerdicts.reduce((max, v) => Math.max(max, v.round), 0);
      if (shaVerdicts.length > 0) verdictRound = latestRound;
      if (resolvedHeadSha === undefined) {
        if (shaVerdicts.some((v) => v.round === latestRound && v.reviewerPaneId === reviewerPane.id)) {
          verdictRound = task.reviewRound + 1;
        }
      } else if (reviewMode === 'advisor_synthesizes') {
        const taskRequestRound = this.store.getLatestReviewRequestRound(task.id);
        if (reviewerPane.role === 'advisor') {
          verdictRound = Math.max(verdictRound, taskRequestRound);
        } else {
          const paneRequestRound = this.store.getLatestReviewRequestRound(task.id, reviewerPane.id);
          if (taskRequestRound > paneRequestRound) {
            // A dispatch to another pane cannot advance this pane's vote or its retries.
            verdictRound = paneRequestRound || shaVerdicts.reduce((latest, v) => {
              return v.reviewerPaneId === reviewerPane.id ? Math.max(latest, v.round) : latest;
            }, 0);
          } else if (!isLateApproval) {
            const advisorDecided = shaVerdicts.some(
              (v) => v.round === latestRound && paneById.get(v.reviewerPaneId)?.role === 'advisor',
            );
            verdictRound = Math.max(
              task.reviewRound,
              paneRequestRound,
              advisorDecided ? latestRound + 1 : verdictRound,
            );
          }
        }
      }

      const votesByPane = new Map<string, ReviewVerdict>();
      for (const prior of shaVerdicts) {
        if (prior.round === verdictRound) votesByPane.set(prior.reviewerPaneId, prior);
      }
      const priorVote = votesByPane.get(reviewerPane.id);
      if (
        isNonAdvisorSynthesis &&
        req.decision === 'approved' &&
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
        if (synthesisAdvisor && reviewerPane.role === 'review' && !isLateApproval) {
          const latestVoteAt = reviewPanes.reduce((latest, p) => {
            const createdAt = votesByPane.get(p.id)!.createdAt;
            return createdAt > latest ? createdAt : latest;
          }, '');
          const hasReceipt = this.store.hasApprovalSynthesisReceipt(
            task.id, synthesisAdvisor.id, verdictRound, resolvedHeadSha, latestVoteAt,
          );
          if (!hasReceipt) {
            response.handoff = await this.sendAdvisorSynthesis(
              task, reviewerPane, synthesisAdvisor, priorVote, maxRounds,
              formatCollectedReviews(reviewPanes, votesByPane),
            );
          }
        }
        return response;
      }

      if (req.decision === 'changes_requested') {
        // Only the first change request advances the completed-round counter.
        nextRound = Math.max(task.reviewRound, verdictRound);
        escalated = shouldEscalateReview(nextRound, maxRounds);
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
        manualEscalation = task.reviewRound < maxRounds;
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
        if (req.decision === 'approved') {
          consensusReached = reviewerPane.role === 'advisor';
          if (synthesisAdvisor && reviewerPane.role === 'review' && !isLateApproval) {
            const allReviewersReported = pendingReviewerPaneIds.length === 0;
            const hasRejectionOrEscalation = roundVerdicts.some(
              (v) => v.decision !== 'approved' && paneById.get(v.reviewerPaneId)?.role === 'review',
            );
            shouldRouteToAdvisorSynthesis = allReviewersReported || hasRejectionOrEscalation;
          }
        }
        if (shouldRouteToAdvisorSynthesis || (escalated && synthesisAdvisor)) {
          collectedReviews = formatCollectedReviews(reviewPanes, votesByPane);
        }
      } else {
        pendingReviewerPaneIds = reviewPanes
          .filter((p) => votesByPane.get(p.id)?.decision !== 'approved')
          .map((p) => p.id);
        consensusReached = req.decision === 'approved' && pendingReviewerPaneIds.length === 0;
      }

      if (req.decision === 'approved' && !isLateApproval) {
        nextStatus = consensusReached ? 'ready' : 'review';
        if (consensusReached) {
          nextRound = Math.max(task.reviewRound, verdictRound);
          nextReviewedSha = resolvedHeadSha ?? task.reviewedSha;
        }
      }
    }

    const shouldClearStaleEscalation =
      !escalated &&
      req.decision === 'approved' &&
      consensusReached &&
      Boolean(task.metadata?.escalatedToAdvisor || task.metadata?.needsHumanReview);

    task =
      this.store.updateTask(
        workspaceId,
        task.id,
        {
          status: nextStatus,
          reviewRound: nextRound,
          reviewedSha: nextReviewedSha,
          lastReviewVerdict: isLateApproval ? task.lastReviewVerdict : verdict,
          reviewVerdicts: updatedVerdicts,
          ...(escalated
            ? {
                metadata: {
                  ...(task.metadata ?? {}),
                  escalatedToAdvisor: true,
                  ...(advisorPane ? {} : { needsHumanReview: true }),
                },
              }
            : shouldClearStaleEscalation
              ? {
                  metadata: {
                    ...(task.metadata ?? {}),
                    escalatedToAdvisor: false,
                    needsHumanReview: false,
                  },
                }
              : {}),
        },
        reviewerPane.name,
      ) ?? task;

    this.store.addTaskEvent({
      taskId: task.id,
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

    if (escalated) {
      if (advisorPane) {
        const escalationMsg = manualEscalation
          ? `[Advisor Escalation] Task "${task.title}" (${task.id}) escalated by ${reviewerPane.name}: ${req.summary}`
          : `[Escalation R${nextRound}/${maxRounds}] Task "${task.title}" (${task.id}) review verdict (${req.decision}): ${req.summary}`;

        handoff = await this.sendToPane(
          workspaceId,
          advisorPane.id,
          {
            text: attachTaskContext(escalationMsg + collectedReviews, task),
            submit: true,
            respectDraftShield: true,
            fromPaneId: reviewerPane.id,
            kind: 'advisor_escalation',
            taskId: task.id,
          },
          {
            fromRole: reviewerPane.role,
            round: nextRound,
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
            : `Auto-escalated to Advisor (${advisorPane.name}) after review round ${nextRound}/${maxRounds}`,
          payload: {
            round: nextRound,
            maxRounds,
            handoffId: handoff.id,
            advisorPaneId: advisorPane.id,
          },
        });

        const alert = this.store.createAlert({
          workspaceId,
          kind: 'review_escalated',
          severity: 'warning',
          title: `Review escalated to Advisor: ${task.title}`,
          message: `Round ${nextRound}/${maxRounds} (${req.decision}): ${req.summary}`,
          paneId: advisorPane.id,
          taskId: task.id,
        });
        this.callbacks.onAlertCreated?.(workspaceId, alert);
      } else {
        // No Advisor pane configured (e.g. 2-Pane Dev+Review): NEVER self-loop back to reviewerPane!
        this.store.addTaskEvent({
          taskId: task.id,
          workspaceId,
          type: 'escalated',
          actor: reviewerPane.name,
          summary: manualEscalation
            ? `Escalated by ${reviewerPane.name} (no Advisor pane configured; human review needed)`
            : `Review cap reached (${nextRound}/${maxRounds}) with no Advisor pane configured; human review needed`,
          payload: {
            round: nextRound,
            maxRounds,
            noAdvisorPane: true,
          },
        });

        const alert = this.store.createAlert({
          workspaceId,
          kind: 'review_escalated',
          severity: 'warning',
          title: `Human review needed (no Advisor pane): ${task.title}`,
          message: `No Advisor pane is present in this workspace. Round ${nextRound}/${maxRounds} (${req.decision}): ${req.summary}`,
          taskId: task.id,
        });
        this.callbacks.onAlertCreated?.(workspaceId, alert);
      }
    } else if (shouldRouteToAdvisorSynthesis && advisorPane) {
      handoff = await this.sendAdvisorSynthesis(task, reviewerPane, advisorPane, verdict, maxRounds, collectedReviews);
    } else if (req.decision === 'approved' && consensusReached) {
      const alert = this.store.createAlert({
        workspaceId,
        kind: 'merge_ready',
        severity: 'info',
        title: `Ready to merge: ${task.title}`,
        message: `Approved by ${reviewerPane.name}${resolvedHeadSha ? ` at SHA ${resolvedHeadSha.slice(0, 8)}` : ''}.`,
        paneId: reviewerPane.id,
        taskId: task.id,
      });
      this.callbacks.onAlertCreated?.(workspaceId, alert);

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
    } else if (req.notifyPaneId && !isLateApproval && (req.decision !== 'approved' || !synthesisAdvisor)) {
      const notifyPane = this.store.getPaneInWorkspace(workspaceId, req.notifyPaneId);
      handoff = await this.sendToPane(
        workspaceId,
        req.notifyPaneId,
        {
          text: attachTaskContext(
            req.decision === 'approved'
              ? `[Review R${verdictRound} Approved (awaiting remaining reviewers)] Task "${task.title}" (${task.id}): ${req.summary}`
              : `[Review R${nextRound}/${maxRounds} Changes Requested] Task "${task.title}" (${task.id}): ${req.summary}`,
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

    this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', task);

    return {
      verdict,
      task,
      escalated,
      handoff,
      roundVerdicts,
      consensusReached,
      pendingReviewerPaneIds,
    };
  }
}
