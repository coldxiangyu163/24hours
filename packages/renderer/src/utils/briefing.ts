import {
  isExternalPrTask,
  isLocalTaskReadyForMerge,
  shouldEscalateReview,
  type PaneRuntimeState,
  type Task,
} from '@24hours/shared';
import { deliveryNeedsAttention, isPendingAssignment, latestDeliveries, type Delivery } from './deliveries';
import { pendingRequirements } from './taskFeedback';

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
  for (const delivery of latestDeliveries(handoffs)) {
    if (!delivery.taskId || delivery.deliveryStatus === 'delivered') continue;
    if (isPendingAssignment(delivery)) pendingAssignments.add(delivery.taskId);
    const previous = deliveryByTask.get(delivery.taskId);
    if (!previous || (needsAction(delivery) && !needsAction(previous))) {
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
