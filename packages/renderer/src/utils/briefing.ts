import {
  isExternalPrTask,
  isLocalTaskReadyForMerge,
  shouldEscalateReview,
  type PaneRuntimeState,
  type Task,
} from '@24hours/shared';

export type TaskWithOptionalEscalation = Task & {
  escalatedToAdvisor?: boolean;
};

export interface MorningBriefingStats {
  readyTasks: Task[];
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
): MorningBriefingStats {
  const readyTasks: Task[] = [];
  const escalatedTasks: Task[] = [];

  for (const task of tasks) {
    if (task.archived) continue;
    if (isLocalTaskReadyForMerge(task)) {
      readyTasks.push(task);
    }
    if (task.status !== 'done' && isTaskEscalated(task)) {
      escalatedTasks.push(task);
    }
  }

  const needsAttentionPanes = panes.filter(
    (p) => p.status === 'waiting_input' || p.status === 'blocked',
  );

  return {
    readyTasks,
    needsAttentionPanes,
    escalatedTasks,
  };
}
