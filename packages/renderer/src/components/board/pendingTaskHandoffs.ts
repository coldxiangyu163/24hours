import type { Task } from '@24hours/shared';
import { create } from 'zustand';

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
