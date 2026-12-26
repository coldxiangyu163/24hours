import type { HandoffEvent, PaneConfig, PaneRuntimeState, Task } from '@24hours/shared';
import { computeMorningBriefingStats } from './briefing';

export type AttentionTargetKind =
  | 'blocked'
  | 'waiting_input'
  | 'requirement'
  | 'delivery'
  | 'merge_ready'
  | 'escalated'
  | 'unseen_done';

export type AttentionTarget =
  | {
      kind: 'blocked' | 'waiting_input' | 'unseen_done';
      paneId: string;
      label: string;
    }
  | {
      kind: 'requirement' | 'delivery' | 'merge_ready' | 'escalated';
      taskId: string;
      label: string;
    };

/**
 * Orders runtime panes deterministically according to workspace pane `order`,
 * appending any runtime-only panes after configured ones.
 */
export function orderPanesByWorkspace(
  panes: readonly PaneRuntimeState[],
  workspacePanes: readonly PaneConfig[] = [],
): PaneRuntimeState[] {
  if (panes.length <= 1 || workspacePanes.length === 0) return panes.slice();
  const orderById = new Map(workspacePanes.map((p, idx) => [p.id, p.order ?? idx]));
  return panes.slice().sort((a, b) => {
    const oa = orderById.get(a.paneId) ?? Number.MAX_SAFE_INTEGER;
    const ob = orderById.get(b.paneId) ?? Number.MAX_SAFE_INTEGER;
    if (oa !== ob) return oa - ob;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Cycles across a non-empty list of attention panes (e.g. multiple blocked or
 * waiting_input panes). If the user is already focused on one of the candidates
 * in the Panes view, advances to the next candidate; otherwise jumps to the first.
 */
export function pickNextCyclingPaneId(
  candidates: readonly Pick<PaneRuntimeState, 'paneId'>[],
  currentFocusedPaneId: string | null,
  isOnPanesView: boolean,
): string | null {
  if (candidates.length === 0) return null;
  if (!isOnPanesView || !currentFocusedPaneId) return candidates[0]!.paneId;
  const currentIdx = candidates.findIndex((p) => p.paneId === currentFocusedPaneId);
  if (currentIdx === -1) return candidates[0]!.paneId;
  return candidates[(currentIdx + 1) % candidates.length]!.paneId;
}

function formatTaskAttentionLabel(task: Task): string {
  return typeof task.seq === 'number' ? `#${task.seq} ${task.title}` : task.title;
}

/**
 * Builds the strictly prioritized queue of actionable attention targets:
 * `blocked > waiting_input > requirement > delivery > merge_ready > escalated > unseen_done`.
 */
export function buildAttentionQueue(params: {
  workspacePanes?: readonly PaneConfig[];
  panes: readonly PaneRuntimeState[];
  tasks: readonly Task[];
  handoffs?: readonly HandoffEvent[];
  unseenCompletedPaneIds: readonly string[];
}): AttentionTarget[] {
  const orderedPanes = orderPanesByWorkspace(params.panes, params.workspacePanes);
  const paneById = new Map(orderedPanes.map((p) => [p.paneId, p]));
  const configNameById = new Map((params.workspacePanes ?? []).map((p) => [p.id, p.name]));

  const blocked: AttentionTarget[] = [];
  const waiting: AttentionTarget[] = [];
  const urgentPaneIds = new Set<string>();

  for (const pane of orderedPanes) {
    if (pane.status === 'blocked') {
      urgentPaneIds.add(pane.paneId);
      blocked.push({
        kind: 'blocked',
        paneId: pane.paneId,
        label: pane.name || configNameById.get(pane.paneId) || pane.paneId,
      });
    } else if (pane.status === 'waiting_input') {
      urgentPaneIds.add(pane.paneId);
      waiting.push({
        kind: 'waiting_input',
        paneId: pane.paneId,
        label: pane.name || configNameById.get(pane.paneId) || pane.paneId,
      });
    }
  }

  const openTasks = params.tasks
    .filter((t) => !t.archived && t.status !== 'done')
    .slice()
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const { requirementTasks, readyTasks, escalatedTasks, deliveryTasks } =
    computeMorningBriefingStats(openTasks, orderedPanes, params.handoffs);
  const taskTargets = (tasks: Task[], kind: 'requirement' | 'delivery' | 'merge_ready' | 'escalated') =>
    tasks.map(task => ({ kind, taskId: task.id, label: formatTaskAttentionLabel(task) }));

  const unseenSet = new Set(params.unseenCompletedPaneIds);
  const unseenDone: AttentionTarget[] = [];
  for (const pane of orderedPanes) {
    if (unseenSet.has(pane.paneId) && !urgentPaneIds.has(pane.paneId)) {
      unseenDone.push({
        kind: 'unseen_done',
        paneId: pane.paneId,
        label: pane.name || configNameById.get(pane.paneId) || pane.paneId,
      });
    }
  }

  // Include unseen panes that may exist in workspace config even if runtime list is stale
  for (const paneId of params.unseenCompletedPaneIds) {
    if (
      !urgentPaneIds.has(paneId) &&
      !paneById.has(paneId) &&
      configNameById.has(paneId) &&
      !unseenDone.some((item) => item.kind === 'unseen_done' && item.paneId === paneId)
    ) {
      unseenDone.push({
        kind: 'unseen_done',
        paneId,
        label: configNameById.get(paneId)!,
      });
    }
  }

  return [
    ...blocked, ...waiting,
    ...taskTargets(requirementTasks, 'requirement'),
    ...taskTargets(deliveryTasks, 'delivery'),
    ...taskTargets(readyTasks, 'merge_ready'),
    ...taskTargets(escalatedTasks, 'escalated'),
    ...unseenDone,
  ];
}

function isTargetActive(
  target: AttentionTarget,
  activeView: string,
  focusedPaneId: string | null,
  selectedTaskId: string | null,
): boolean {
  if ('taskId' in target) {
    return activeView === 'board' && selectedTaskId === target.taskId;
  }
  return activeView === 'panes' && focusedPaneId === target.paneId;
}

/**
 * Picks the next attention target from a prioritized queue.
 * - Jumps directly to `queue[0]` (strictly highest priority) when the user is not
 *   currently viewing an item in the queue.
 * - If the user is already viewing an item in the queue, advances to the next entry
 *   so repeated invocations cycle cleanly through all pending items.
 */
export function pickNextAttentionTarget(params: {
  queue: readonly AttentionTarget[];
  activeView: string;
  focusedPaneId: string | null;
  selectedTaskId: string | null;
}): AttentionTarget | null {
  const { queue, activeView, focusedPaneId, selectedTaskId } = params;
  if (queue.length === 0) return null;
  const currentIdx = queue.findIndex((item) =>
    isTargetActive(item, activeView, focusedPaneId, selectedTaskId),
  );
  if (currentIdx === -1) return queue[0]!;
  return queue[(currentIdx + 1) % queue.length]!;
}
