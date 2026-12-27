import { isExternalPrTask, isLocalTaskReadyForMerge } from './externalPr.js';
import type { PaneRuntimeState, Task } from './types/domain.js';
import type { WorkspaceRecoveryResponse } from './types/api.js';
import { getUnresolvedUserRequirementFeedback, type UserFeedbackEntry } from './userFeedback.js';
import { shouldEscalateReview } from './validation.js';

/** Only local, open tasks have a local merge decision to make. */
export function pendingRequirements(task: Task): UserFeedbackEntry[] {
  if (task.archived || task.mergedSha || task.status === 'done' || !task.metadata?.userFeedback || isExternalPrTask(task)) {
    return [];
  }
  return getUnresolvedUserRequirementFeedback(task, task.currentHeadSha);
}

export type Delivery = WorkspaceRecoveryResponse['deliveries'][number];

// A later dispatch to the same recipient supersedes an older failure. For
// updates of a single receipt the version wins, even when timestamps tie.
export function latestDeliveries(live: readonly Delivery[], history: readonly Delivery[] = []) {
  const latest = new Map<string, Delivery>();
  for (const list of [live, history]) {
    for (const item of list) {
      if (!item.taskId) continue;
      const key = [item.taskId, item.toPaneId, item.kind].join('/');
      const previous = latest.get(key);
      if (!previous || previous.createdAt < item.createdAt ||
          (previous.id === item.id && (previous.deliveryVersion ?? 0) < (item.deliveryVersion ?? 0))) {
        latest.set(key, item);
      }
    }
  }
  return [...latest.values()];
}

export function isPendingDelivery(item: Delivery) {
  return item.deliveryStatus === 'queued' || item.deliveryStatus === 'waiting_idle' ||
    item.deliveryStatus === 'waiting_draft_shield';
}

export function isPendingAssignment(item: Delivery) {
  return isPendingDelivery(item) && (item.kind === 'assign' || item.kind === 'review_request');
}

export function deliveryNeedsAttention(item: Delivery, status?: PaneRuntimeState['status']) {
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
    if (!delivery.taskId || delivery.deliveryStatus === 'delivered') continue;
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
