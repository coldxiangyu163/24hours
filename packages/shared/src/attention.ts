import { isExternalPrTask, isLocalTaskReadyForMerge } from './externalPr.js';
import type { PaneConfig, PaneRole, PaneRuntimeState, Task } from './types/domain.js';
import type { WorkspaceAttentionItem, WorkspaceRecoveryResponse } from './types/api.js';
import { getUnresolvedUserRequirementFeedback, type UserFeedbackEntry } from './userFeedback.js';
import { shouldEscalateReview } from './validation.js';

const attentionPriority = {
  blocked: 0, waiting_input: 1, merge_recovery: 2, requirement: 3, delivery: 4, order: 4, plan: 4,
  merge_ready: 5, escalated: 6,
} satisfies Record<WorkspaceAttentionItem['kind'], number>;

function priority(item: WorkspaceAttentionItem) {
  if (item.kind === 'order') {
    if (item.status === 'unknown') return attentionPriority.merge_recovery;
    if (item.status === 'accepted') return attentionPriority.merge_ready;
  }
  return attentionPriority[item.kind];
}

export function compareWorkspaceAttention(a: WorkspaceAttentionItem, b: WorkspaceAttentionItem) {
  const waitingForStart = (item: WorkspaceAttentionItem) => Number(item.kind === 'delivery' && item.status === 'queued' ||
    item.kind === 'order' && item.status === 'waiting' || item.kind === 'plan' && item.status === 'ready');
  return priority(a) - priority(b) || waitingForStart(a) - waitingForStart(b) ||
    ('updatedAt' in b ? b.updatedAt : '').localeCompare('updatedAt' in a ? a.updatedAt : '');
}

/** Only local, open tasks have a local merge decision to make. */
export function pendingRequirements(task: Task): UserFeedbackEntry[] {
  if (task.archived || task.mergedSha || task.status === 'done' || !task.metadata?.userFeedback || isExternalPrTask(task)) {
    return [];
  }
  return getUnresolvedUserRequirementFeedback(task, task.currentHeadSha);
}

export type Delivery = WorkspaceRecoveryResponse['deliveries'][number];

// An idle Shell pane may be waiting for a command. Roles alone do not
// establish that a process understands generated task instructions.
export function canReceiveTaskPrompt(pane: Pick<PaneConfig, 'adapterId'>) {
  return pane.adapterId !== 'shell';
}

/** Prefer an agent for a role. Keep the manual terminal as a navigation and
 * verdict target when there is no agent configured for that role. */
export function preferredPaneForRole(panes: readonly PaneConfig[], role: PaneRole) {
  return panes.find(p => p.role === role && canReceiveTaskPrompt(p)) ?? panes.find(p => p.role === role);
}

export const SHELL_PROMPT_REJECTED = 'This terminal accepts shell commands. Select an agent to receive generated instructions.';
export const INTERRUPTED_HANDOFF = 'Delivery interrupted. Check pane history before resending.';
export const STOPPED_HANDOFF = 'Stopped before delivery on daemon restart.';

/** Retain the existing cancelled receipt format for older clients. */
export const HANDOFF_WITHDRAWN_REASON = 'Withdrawn by the user before delivery.';

export function isWithdrawn(item: Pick<Delivery, 'deliveryStatus' | 'deliveryError'>) {
  return item.deliveryStatus === 'cancelled' && item.deliveryError === HANDOFF_WITHDRAWN_REASON;
}

/** A withdrawn assignment still needs a dispatch decision. A withdrawn note is complete. */
export function isOutstandingDelivery(item: Delivery) {
  if (item.deliveryStatus === 'unconfirmed' && item.deliveryCheckedAt) return false;
  return (item.writePending || item.deliveryStatus !== 'delivered') &&
    (!isWithdrawn(item) || item.kind === 'assign' || item.kind === 'review_request');
}

// A later dispatch to the same recipient supersedes an older failure. For
// updates of a single receipt the version wins, even when timestamps tie.
export function latestDeliveries(live: readonly Delivery[], history: readonly Delivery[] = []) {
  const byId = new Map<string, Delivery>();
  for (const list of [live, history]) {
    for (const item of list) {
      if (!item.taskId) continue;
      const prior = byId.get(item.id);
      if (!prior || (prior.deliveryVersion ?? 0) < (item.deliveryVersion ?? 0)) byId.set(item.id, item);
    }
  }
  const latest = new Map<string, Delivery>();
  const assignment = new Map<string, Delivery>();
  for (const item of byId.values()) {
    if (item.kind === 'assign' && item.taskId) {
      const prior = assignment.get(item.taskId);
      if (!prior || prior.createdAt < item.createdAt) assignment.set(item.taskId, item);
    }
    const key = [item.taskId, item.toPaneId, item.kind].join('/');
    const prior = latest.get(key);
    if (!prior || prior.createdAt < item.createdAt) latest.set(key, item);
  }
  // A second note to the same recipient cannot supersede an actual queued write.
  const visible = new Set(latest.values());
  return [...byId.values()].filter(item => {
    if (isPendingDelivery(item)) return true;
    if (!visible.has(item)) return false;
    // One task owner, but independent review recipients. Reassigning retires
    // a failed or cancelled dispatch, never a possible write to another pane.
    if (item.kind === 'assign' && (item.deliveryStatus === 'failed' || item.deliveryStatus === 'cancelled')) {
      return assignment.get(item.taskId!) === item;
    }
    return true;
  });
}

/** Keep actionable metadata independent of the paginated message bodies.
 * Include the known withdrawal marker but never copy arbitrary error text. */
export function outstandingReceipts(recent: readonly Delivery[], older: readonly Delivery[] = []): Delivery[] {
  return latestDeliveries(recent, older).filter(isOutstandingDelivery).map(item => ({
    id: item.id, taskId: item.taskId, kind: item.kind, toPaneId: item.toPaneId,
    createdAt: item.createdAt, deliveryStatus: item.deliveryStatus, deliveryVersion: item.deliveryVersion,
    ...(item.writePending ? { writePending: true } : {}),
    ...(isWithdrawn(item) ? { deliveryError: HANDOFF_WITHDRAWN_REASON } : {}),
  }));
}

export function isPendingDelivery(item: Delivery) {
  return item.writePending === true || item.deliveryStatus === 'queued' || item.deliveryStatus === 'waiting_idle' ||
    item.deliveryStatus === 'waiting_draft_shield';
}

export function isPendingAssignment(item: Delivery) {
  return isPendingDelivery(item) && (item.kind === 'assign' || item.kind === 'review_request');
}

export function deliveryNeedsAttention(item: Delivery, status?: PaneRuntimeState['status']) {
  if (!isOutstandingDelivery(item)) return false;
  return item.deliveryStatus === 'failed' || item.deliveryStatus === 'unconfirmed' ||
    item.deliveryStatus === 'cancelled' || (item.deliveryStatus === 'queued' && status === 'exited');
}

export type TaskWithOptionalEscalation = Task & {
  escalatedToAdvisor?: boolean;
};

export interface MorningBriefingStats {
  readyTasks: Task[];
  requirementTasks: Task[];
  deliveryTasks: Task[];
  deliveryByTask: Map<string, Delivery>;
  pendingAssignments: Set<string>;
  needsAttentionPanes: PaneRuntimeState[];
  escalatedTasks: Task[];
}

/**
 * Determines whether a task has been escalated to the Advisor via explicit flag,
 * persisted metadata, latest review verdict, or hitting the review round cap.
 * Approved Ready-to-Merge or Done tasks are never flagged as escalated.
 */
export function isTaskEscalated(task: TaskWithOptionalEscalation): boolean {
  if (task.status === 'ready' || task.status === 'done' || isExternalPrTask(task)) return false;
  if (task.escalatedToAdvisor === true) return true;
  if (task.metadata?.escalatedToAdvisor === true) return true;
  if (task.lastReviewVerdict?.decision === 'escalated') return true;
  if (
    task.lastReviewVerdict?.decision !== 'approved' &&
    task.reviewRound > 0 &&
    shouldEscalateReview(task.reviewRound, task.maxReviewRounds)
  ) {
    return true;
  }
  return false;
}

export function computeMorningBriefingStats(
  tasks: readonly TaskWithOptionalEscalation[],
  panes: readonly PaneRuntimeState[],
  handoffs: readonly Delivery[] = [],
): MorningBriefingStats {
  const deliveryTasks: Task[] = [];
  const deliveryByTask = new Map<string, Delivery>();
  const pendingAssignments = new Set<string>();
  const statusByPane = new Map(panes.map(pane => [pane.paneId, pane.status]));
  const needsAction = (item: Delivery) => deliveryNeedsAttention(item, statusByPane.get(item.toPaneId));
  // Never let a later stopped recipient conceal another pane's uncertain write.
  const urgency = (item: Delivery) => item.deliveryStatus === 'unconfirmed' ? 3
    : !needsAction(item) ? 0 : item.deliveryStatus === 'queued' ? 1 : 2;
  for (const delivery of latestDeliveries(handoffs)) {
    if (!delivery.taskId || !isOutstandingDelivery(delivery)) continue;
    if (isPendingAssignment(delivery)) pendingAssignments.add(delivery.taskId);
    const previous = deliveryByTask.get(delivery.taskId);
    if (!previous || urgency(delivery) > urgency(previous)) {
      deliveryByTask.set(delivery.taskId, delivery);
    }
  }

  const readyTasks: Task[] = [];
  const requirementTasks: Task[] = [];
  const escalatedTasks: Task[] = [];

  for (const task of tasks) {
    if (task.archived || task.mergedSha || task.status === 'done') continue;
    const delivery = deliveryByTask.get(task.id);
    if (pendingRequirements(task).length) {
      requirementTasks.push(task);
    } else if (delivery && needsAction(delivery)) {
      deliveryTasks.push(task);
    } else if (isLocalTaskReadyForMerge(task)) {
      readyTasks.push(task);
    } else if (isTaskEscalated(task)) {
      escalatedTasks.push(task);
    }
  }

  const needsAttentionPanes = panes.filter(
    (p) => p.status === 'waiting_input' || p.status === 'blocked',
  );

  return {
    readyTasks,
    requirementTasks,
    deliveryTasks,
    deliveryByTask,
    pendingAssignments,
    needsAttentionPanes,
    escalatedTasks,
  };
}
