import {
  DEFAULT_MAX_REVIEW_ROUNDS,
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
   * Sends a message to a pane (via interactive PTY with Human-Typing Shield & optional waitForIdle)
   * and records it as a tracked `HandoffEvent`.
   */
  sendToPane(
    workspaceId: string,
    paneId: string,
    req: SendPaneMessageRequest,
    extra: {
      fromRole?: HandoffEvent['fromRole'];
      round?: number;
      maxRounds?: number;
      escalatedToAdvisor?: boolean;
    } = {},
  ): HandoffEvent {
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

    const handoff = this.store.createHandoff({
      workspaceId,
      taskId: req.taskId,
      fromPaneId: fromPane?.id ?? req.fromPaneId,
      fromRole: extra.fromRole ?? fromPane?.role ?? 'human',
      toPaneId: toPane.id,
      toRole: toPane.role,
      kind: req.kind ?? 'human_note',
      message: req.text,
      round: extra.round,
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
      text: req.text,
      submit: req.submit ?? true,
      respectDraftShield: req.respectDraftShield ?? true,
      waitForIdle: req.waitForIdle ?? false,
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
   * Task handoff between panes with automatic review-round tracking and Advisor escalation
   * once `shouldEscalateReview(reviewRound, maxReviewRounds)` is reached.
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

    const maxRounds = task.maxReviewRounds || workspace.maxReviewRounds || DEFAULT_MAX_REVIEW_ROUNDS;

    const isReviewBounce =
      req.kind === 'review_feedback' ||
      (fromPane?.role === 'review' && requestedTarget.role === 'dev');
    const isReviewSubmit =
      req.kind === 'review_request' ||
      (fromPane?.role === 'dev' && requestedTarget.role === 'review');

    let reviewRound = task.reviewRound;
    let escalated = req.kind === 'advisor_escalation';

    if (isReviewBounce) {
      reviewRound += 1;
      if (shouldEscalateReview(reviewRound, maxRounds)) {
        escalated = true;
      }
    } else if (isReviewSubmit && shouldEscalateReview(reviewRound, maxRounds)) {
      escalated = true;
    }

    // Lazily provision an isolated worktree when dispatching to Dev if repo is a valid Git checkout
    if (
      !escalated &&
      workspace.worktreeEnabled &&
      !task.worktreePath &&
      (req.kind === 'assign' || requestedTarget.role === 'dev')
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

    const effectiveTarget = advisorPane ?? requestedTarget;
    const effectiveKind: HandoffKind = escalated ? 'advisor_escalation' : req.kind;
    const displayRound = isReviewSubmit && !escalated ? reviewRound + 1 : reviewRound;

    const effectiveMessage = escalated
      ? `[Escalation R${reviewRound}/${maxRounds}] Task "${task.title}" (${task.id}) exceeded max review rounds (${maxRounds}). Original handoff: ${req.message}`
      : req.message;

    let nextStatus: TaskStatus = task.status;
    let nextAssignedPaneId: string | undefined = task.assignedPaneId;

    if (escalated) {
      nextStatus = 'review';
    } else if (req.kind === 'assign') {
      nextStatus = 'active';
      nextAssignedPaneId = effectiveTarget.id;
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
        },
        fromPane?.name ?? 'daemon',
      ) ?? task;

    const handoff = this.sendToPane(
      workspaceId,
      effectiveTarget.id,
      {
        text: effectiveMessage,
        submit: true,
        respectDraftShield: req.respectDraftShield ?? true,
        waitForIdle: req.waitForIdle ?? false,
        fromPaneId: fromPane?.id ?? req.fromPaneId,
        kind: effectiveKind,
        taskId: task.id,
      },
      {
        fromRole: fromPane?.role ?? 'human',
        round: isReviewBounce || isReviewSubmit || escalated ? displayRound : undefined,
        maxRounds: isReviewBounce || isReviewSubmit || escalated ? maxRounds : undefined,
        escalatedToAdvisor: escalated,
      },
    );

    if (escalated) {
      this.store.addTaskEvent({
        taskId: task.id,
        workspaceId,
        type: 'escalated',
        actor: fromPane?.name ?? 'daemon',
        summary: advisorPane
          ? `Escalated to Advisor (${advisorPane.name}) after ${reviewRound}/${maxRounds} review rounds`
          : `Escalated after ${reviewRound}/${maxRounds} review rounds (no Advisor pane configured)`,
        payload: {
          reviewRound,
          maxRounds,
          handoffId: handoff.id,
          advisorPaneId: advisorPane?.id,
        },
      });

      const alert = this.store.createAlert({
        workspaceId,
        kind: 'review_escalated',
        severity: 'warning',
        title: `Review cap reached: ${task.title}`,
        message: advisorPane
          ? `Task reached ${reviewRound}/${maxRounds} review rounds and was automatically escalated to Advisor (${advisorPane.name}).`
          : `Task reached ${reviewRound}/${maxRounds} review rounds and requires Advisor/human intervention.`,
        paneId: advisorPane?.id ?? effectiveTarget.id,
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

  /**
   * Records a review verdict (`approved` | `changes_requested` | `escalated`),
   * automatically escalating to the workspace's Advisor pane once `maxReviewRounds` is reached.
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

    let task = this.store.getTaskInWorkspace(workspaceId, taskId);
    if (!task) {
      throw new DaemonHttpError(
        404,
        'TASK_NOT_FOUND',
        `Task ${taskId} not found in workspace ${workspaceId}.`,
      );
    }

    const reviewerPane = this.store.getPaneInWorkspace(workspaceId, req.reviewerPaneId);
    if (!reviewerPane) {
      throw new DaemonHttpError(
        404,
        'PANE_NOT_FOUND',
        `Reviewer pane ${req.reviewerPaneId} not found in workspace ${workspaceId}.`,
      );
    }

    const maxRounds = task.maxReviewRounds || workspace.maxReviewRounds || DEFAULT_MAX_REVIEW_ROUNDS;
    let resolvedHeadSha = req.headSha;
    if (!resolvedHeadSha) {
      const targetDir = task.worktreePath || workspace.repoPath;
      if (await this.gitManager.isGitRepo(targetDir)) {
        try {
          resolvedHeadSha = await this.gitManager.getHeadSha(targetDir);
        } catch {
          // ignore if repo has no commits yet
        }
      }
    }

    const now = new Date().toISOString();
    let escalated = false;
    let handoff: HandoffEvent | undefined;
    let nextRound = task.reviewRound;
    let nextStatus: TaskStatus = task.status;

    if (req.decision === 'approved') {
      nextRound = Math.max(1, task.reviewRound + 1);
      nextStatus = 'ready';
    } else if (req.decision === 'changes_requested') {
      nextRound = task.reviewRound + 1;
      escalated = shouldEscalateReview(nextRound, maxRounds);
      nextStatus = escalated ? 'review' : 'active';
    } else {
      nextRound = task.reviewRound + 1;
      escalated = true;
      nextStatus = 'review';
    }

    const verdict: ReviewVerdict = {
      round: nextRound,
      decision: escalated && req.decision === 'changes_requested' ? 'escalated' : req.decision,
      reviewerPaneId: reviewerPane.id,
      headSha: resolvedHeadSha,
      summary: req.summary,
      createdAt: now,
    };

    task =
      this.store.updateTask(
        workspaceId,
        task.id,
        {
          status: nextStatus,
          reviewRound: nextRound,
          reviewedSha: req.decision === 'approved' ? resolvedHeadSha ?? task.reviewedSha : task.reviewedSha,
          lastReviewVerdict: verdict,
        },
        reviewerPane.name,
      ) ?? task;

    this.store.addTaskEvent({
      taskId: task.id,
      workspaceId,
      type: 'review_recorded',
      actor: reviewerPane.name,
      summary: `Review round ${nextRound}: ${req.decision} — ${req.summary}`,
      payload: {
        round: nextRound,
        decision: req.decision,
        headSha: resolvedHeadSha,
      },
    });

    if (escalated) {
      const advisorPane = this.store.findPaneByRole(workspaceId, 'advisor');
      const escalationTarget =
        advisorPane ??
        (req.notifyPaneId ? this.store.getPaneInWorkspace(workspaceId, req.notifyPaneId) : undefined) ??
        reviewerPane;

      handoff = this.sendToPane(
        workspaceId,
        escalationTarget.id,
        {
          text: `[Escalation R${nextRound}/${maxRounds}] Task "${task.title}" (${task.id}) review verdict (${req.decision}): ${req.summary}`,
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
        },
      );

      this.store.addTaskEvent({
        taskId: task.id,
        workspaceId,
        type: 'escalated',
        actor: reviewerPane.name,
        summary: advisorPane
          ? `Auto-escalated to Advisor (${advisorPane.name}) after review round ${nextRound}/${maxRounds}`
          : `Auto-escalated after review round ${nextRound}/${maxRounds} (no Advisor pane configured)`,
        payload: {
          round: nextRound,
          maxRounds,
          handoffId: handoff.id,
          advisorPaneId: advisorPane?.id,
        },
      });

      const alert = this.store.createAlert({
        workspaceId,
        kind: 'review_escalated',
        severity: 'warning',
        title: `Review escalated to Advisor: ${task.title}`,
        message: `Round ${nextRound}/${maxRounds} (${req.decision}): ${req.summary}`,
        paneId: advisorPane?.id ?? escalationTarget.id,
        taskId: task.id,
      });
      this.callbacks.onAlertCreated?.(workspaceId, alert);
    } else if (req.decision === 'approved') {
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
        handoff = this.sendToPane(
          workspaceId,
          req.notifyPaneId,
          {
            text: `[Review Approved] Task "${task.title}" (${task.id}): ${req.summary}`,
            submit: true,
            respectDraftShield: true,
            fromPaneId: reviewerPane.id,
            kind: 'review_approved',
            taskId: task.id,
          },
          {
            fromRole: reviewerPane.role,
            round: nextRound,
            maxRounds,
            escalatedToAdvisor: false,
          },
        );
      }
    } else if (req.notifyPaneId) {
      handoff = this.sendToPane(
        workspaceId,
        req.notifyPaneId,
        {
          text: `[Review R${nextRound}/${maxRounds} Changes Requested] Task "${task.title}" (${task.id}): ${req.summary}`,
          submit: true,
          respectDraftShield: true,
          fromPaneId: reviewerPane.id,
          kind: 'review_feedback',
          taskId: task.id,
        },
        {
          fromRole: reviewerPane.role,
          round: nextRound,
          maxRounds,
          escalatedToAdvisor: false,
        },
      );
    }

    this.callbacks.onBoardUpdated?.(workspaceId, 'task_updated', task);

    return {
      verdict,
      task,
      escalated,
      handoff,
    };
  }
}
