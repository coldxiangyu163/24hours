import type { Alert, AlertKind, Task } from '@24hours/shared';
import type { DaemonStore, InternalTaskUpdatePatch } from './store.js';

export const TASK_COMPLETION_ALERT_KINDS = ['review_escalated', 'merge_ready'] as const;

const REVIEW_ESCALATED = ['review_escalated'] as const;
const MERGE_READY = ['merge_ready'] as const;
const NO_ALERTS: readonly AlertKind[] = [];

type TaskAlertState = Pick<Task, 'status'>;

export function resolveStaleAlertKindsForTaskTransition(
  previous: TaskAlertState,
  next: TaskAlertState,
  clearEscalation: boolean,
  archiveRequested: boolean,
): readonly AlertKind[] {
  if (archiveRequested || (previous.status !== 'done' && next.status === 'done')) {
    return TASK_COMPLETION_ALERT_KINDS;
  }

  const reviewResolved = clearEscalation || (previous.status !== 'ready' && next.status === 'ready');
  const leftReady = previous.status === 'ready' && next.status !== 'ready';
  if (reviewResolved && leftReady) return TASK_COMPLETION_ALERT_KINDS;
  if (reviewResolved) return REVIEW_ESCALATED;
  if (leftReady) return MERGE_READY;
  return NO_ALERTS;
}

export function updateTaskWithAlerts(
  store: DaemonStore,
  workspaceId: string,
  taskId: string,
  patch: InternalTaskUpdatePatch,
  actor = 'user',
  clearEscalation = false,
): { task: Task; acknowledgedAlerts: Alert[] } | undefined {
  return store.updateTaskWith(workspaceId, taskId, patch, actor, (previous, task) => {
    const kinds = resolveStaleAlertKindsForTaskTransition(previous, task, clearEscalation, patch.archived === true);
    return { task, acknowledgedAlerts: store.acknowledgeAlertsByTask(workspaceId, task.id, kinds) };
  });
}
