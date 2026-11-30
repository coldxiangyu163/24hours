import type { Alert, AlertKind, Task } from '@24hours/shared';
import type { DaemonStore } from './store.js';

export const TASK_COMPLETION_ALERT_KINDS = ['review_escalated', 'merge_ready'] as const;

const REVIEW_ESCALATED = ['review_escalated'] as const;
const MERGE_READY = ['merge_ready'] as const;
const NO_ALERTS: readonly AlertKind[] = [];

type TaskAlertState = Pick<Task, 'status' | 'archived'>;

function resolveStaleAlertKindsForTaskTransition(
  previous: TaskAlertState,
  next: TaskAlertState,
  clearEscalation: boolean,
): readonly AlertKind[] {
  if ((previous.status !== 'done' && next.status === 'done') || (!previous.archived && next.archived)) {
    return TASK_COMPLETION_ALERT_KINDS;
  }

  const reviewResolved = clearEscalation || (previous.status !== 'ready' && next.status === 'ready');
  const leftReady = previous.status === 'ready' && next.status !== 'ready';
  if (reviewResolved && leftReady) return TASK_COMPLETION_ALERT_KINDS;
  if (reviewResolved) return REVIEW_ESCALATED;
  if (leftReady) return MERGE_READY;
  return NO_ALERTS;
}

export function acknowledgeTaskTransitionAlerts(
  store: DaemonStore,
  previous: Task,
  next: Task,
  onAlertUpdated?: (workspaceId: string, alert: Alert) => void,
  clearEscalation = false,
): void {
  const kinds = resolveStaleAlertKindsForTaskTransition(previous, next, clearEscalation);
  if (kinds.length === 0) return;
  for (const alert of store.acknowledgeAlertsByTask(next.workspaceId, next.id, kinds)) {
    onAlertUpdated?.(next.workspaceId, alert);
  }
}
