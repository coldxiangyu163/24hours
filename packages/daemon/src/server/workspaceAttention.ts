import {
  computeMorningBriefingStats,
  pendingRequirements,
  isWithdrawn,
  type Task,
  type WorkspaceAttentionItem,
  type WorkspaceConfig,
  type WorkspacesAttentionResponse,
} from '@24hours/shared';
import type { DaemonRouteContext } from './context.js';

async function summarizeWorkspace(ctx: DaemonRouteContext, workspace: WorkspaceConfig) {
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
    items.push({ ...summary(task), kind: 'delivery', updatedAt: receipt.createdAt,
      status: receipt.deliveryStatus, ...(isWithdrawn(receipt) ? { withdrawn: true } : {}),
      recipient: panes.find(p => p.paneId === receipt.toPaneId)?.name ?? receipt.toPaneId });
  }
  for (const task of stats.readyTasks) {
    items.push({ ...summary(task), kind: 'merge_ready' });
  }
  for (const task of stats.escalatedTasks) {
    items.push({ ...summary(task), kind: 'escalated' });
  }
  return { id, name, items };
}

export async function buildWorkspacesAttention(
  ctx: DaemonRouteContext,
  cancelled: () => boolean,
): Promise<WorkspacesAttentionResponse> {
  const workspaces = ctx.store.listWorkspaces();
  const result: WorkspacesAttentionResponse = { workspaces: [] };
  // Keep the number of simultaneous Git subprocesses bounded across many workspaces.
  for (let i = 0; i < workspaces.length && !cancelled(); i += 4) {
    result.workspaces.push(...await Promise.all(workspaces.slice(i, i + 4).map(ws => summarizeWorkspace(ctx, ws))));
  }
  return result;
}
