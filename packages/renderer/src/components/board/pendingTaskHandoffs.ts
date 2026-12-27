import { shouldEscalateReview, type Task, type PaneConfig, type WorkspaceConfig } from '@24hours/shared';
import type { AppState } from '../../store/types';
import { create } from 'zustand';
import { canReceiveTaskPrompt, dispatchPolicy } from '../../utils/deliveries';

// A handoff can outlive its card, drawer, or the board view that started it.
export const usePendingTaskHandoffs = create<ReadonlySet<string>>(() => new Set());

export async function runTaskHandoff(task: Task, send: (task: Task) => Promise<unknown>): Promise<void> {
  const pending = usePendingTaskHandoffs.getState();
  if (pending.has(task.id)) return;
  usePendingTaskHandoffs.setState(new Set(pending).add(task.id), true);
  try {
    await send(task);
  } finally {
    const remaining = new Set(usePendingTaskHandoffs.getState());
    remaining.delete(task.id);
    usePendingTaskHandoffs.setState(remaining, true);
  }
}

export function dispatchTaskReview(
  task: Task, workspace: WorkspaceConfig, dev: PaneConfig | undefined,
  reviewers: PaneConfig[], send: AppState['handoffTask'],
): Promise<void> {
  const developer = workspace.panes.find(p => p.id === task.assignedPaneId && p.role === 'dev') ?? dev;
  const limit = task.maxReviewRounds || workspace.maxReviewRounds || 2;
  const agents = reviewers.filter(canReceiveTaskPrompt);
  const targets = shouldEscalateReview(task.reviewRound, limit) ? agents.slice(0, 1) : agents;
  const message = `Please review task "${task.title}" (round ${task.reviewRound + 1}/${limit}). Focus on real bugs, regressions, and test coverage.`;
  return runTaskHandoff(task, () => Promise.allSettled(targets.map((pane) => send(task.id, {
    fromPaneId: developer?.id, toPaneId: pane.id, kind: 'review_request', message, ...dispatchPolicy(pane),
  }))));
}
