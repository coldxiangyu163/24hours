import {
  computeMorningBriefingStats,
  pendingRequirements,
  isWithdrawn,
  needsOrderDecision,
  needsPlanDecision,
  orderId,
  type Task,
  type WorkspaceAttentionItem,
  type WorkspaceConfig,
  type WorkspacesAttentionResponse,
} from '@24hours/shared';
import { deliveryReportReader } from '../orders/reportReader.js';
import type { DaemonRouteContext } from './context.js';

async function summarizeWorkspace(ctx: DaemonRouteContext, workspace: WorkspaceConfig, cancelled: () => boolean) {
  const { id, name, repoPath } = workspace;
  const tasks = ctx.store.listAttentionTasks(id);
  // Open requirements are actionable regardless of HEAD. Only read Git if
  // some previous evidence might still apply. A missing ref stays unchecked.
  const candidates = tasks.filter(task => {
    const requirements = pendingRequirements(task);
    return requirements.length > 0 && requirements.every(entry => entry.status === 'resolved');
  });
  if (candidates.length) {
    await ctx.gitManager.populateTaskHeads(repoPath, candidates).catch(() => undefined);
  }
  const panes = ctx.ptyManager.listWorkspacePaneStates(id, workspace.panes, repoPath);
  const receipts = ctx.store.recoveryDeliveries(id, { includePending: true });
  const pendingMerges = new Set(ctx.store.pendingMerges(id).map(m => m.taskId));
  const stats = computeMorningBriefingStats(tasks.filter(task => !pendingMerges.has(task.id)), panes, receipts);
  const items: WorkspaceAttentionItem[] = [];
  for (const { status, name, paneId } of panes) {
    if (status === 'blocked' || status === 'waiting_input') items.push({ kind: status, paneId, name });
  }
  const summary = ({ id: taskId, title, seq, updatedAt }: Task) => ({ taskId, title, seq, updatedAt });
  for (const task of tasks) {
    if (pendingMerges.has(task.id)) items.push({ ...summary(task), kind: 'merge_recovery' });
  }
  for (const task of stats.requirementTasks) {
    const open = pendingRequirements(task).some(entry => entry.status === 'open');
    items.push({ ...summary(task), kind: 'requirement',
      reason: open ? 'open' : task.currentHeadSha ? 'outdated' : 'unchecked' });
  }
  for (const task of stats.deliveryTasks) {
    const receipt = stats.deliveryByTask.get(task.id)!;
    if (orderId(task) && receipt.kind !== 'human_note') continue;
    items.push({ ...summary(task), kind: 'delivery', updatedAt: receipt.createdAt,
      status: receipt.deliveryStatus, ...(isWithdrawn(receipt) ? { withdrawn: true } : {}),
      recipient: panes.find(p => p.paneId === receipt.toPaneId)?.name ?? receipt.toPaneId });
  }
  for (const task of stats.readyTasks) {
    if (!orderId(task)) items.push({ ...summary(task), kind: 'merge_ready' });
  }
  for (const task of stats.escalatedTasks) {
    if (!orderId(task)) items.push({ ...summary(task), kind: 'escalated' });
  }

  // The board status alone cannot establish whether a managed candidate is still
  // accepted. Read all open orders, even those outside the overview's first page.
  const read = deliveryReportReader(ctx, workspace);
  const reported = new Set(items.flatMap(item => 'taskId' in item ? [item.taskId] : []));
  const decisions = new Set<string>();
  const waitingPanes = new Set<string>();
  for (const task of tasks) {
    const externalId = orderId(task);
    if (!externalId) continue;
    if (cancelled()) break;
    if (reported.has(task.id)) { decisions.add(externalId); continue; }
    const receipt = await read.order(externalId);
    if (receipt.merged || receipt.status === 'retired' || receipt.taskId !== task.id) continue;
    if (needsOrderDecision(receipt)) decisions.add(externalId);
    else if (!receipt.accepted) continue;
    const { status, next, blockers, waitingFor } = receipt;
    if (waitingFor) waitingPanes.add(waitingFor.paneId);
    items.push({ ...summary(task), kind: 'order', externalId, status, next, blockers,
      waitingFor: waitingFor && { name: waitingFor.name, reason: waitingFor.reason } });
  }
  for (const externalId of ctx.store.unpausedPlanIds(id)) {
    if (cancelled()) break;
    const plan = await read.plan(externalId);
    const { activeStepId, status, blockers, nextStepId } = plan;
    if ((status === 'ready' || status === 'blocked') && needsPlanDecision(plan, !!activeStepId && decisions.has(activeStepId))) {
      items.push({ kind: 'plan', externalId, status, blockers, nextStepId,
        title: Array.from(plan.goal.split('\n')[0]!).slice(0, 120).join('') });
    }
  }
  return { id, name, items: items.filter(item => !('paneId' in item) || !waitingPanes.has(item.paneId)) };
}

export async function buildWorkspacesAttention(
  ctx: DaemonRouteContext,
  cancelled: () => boolean,
): Promise<WorkspacesAttentionResponse> {
  const workspaces = ctx.store.listWorkspaces();
  const result: WorkspacesAttentionResponse = { workspaces: [] };
  // Keep the number of simultaneous Git subprocesses bounded across many workspaces.
  for (let i = 0; i < workspaces.length && !cancelled(); i += 4) {
    result.workspaces.push(...await Promise.all(workspaces.slice(i, i + 4).map(ws => summarizeWorkspace(ctx, ws, cancelled))));
  }
  return result;
}
