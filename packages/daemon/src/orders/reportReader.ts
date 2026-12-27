import type { OrderReceipt, WorkspaceConfig } from '@24hours/shared';
import { WorkPlanService } from './plans.js';
import { WorkOrderService, type Services } from './service.js';

/** Scoped to one read of one workspace. Only share target reads for unstarted
 * orders and plans. Candidate checks and every mutation still read Git live. */
export function deliveryReportReader(ctx: Services, workspace: WorkspaceConfig) {
  const orders = new WorkOrderService(ctx);
  const plans = new WorkPlanService(ctx);
  const heads = new Map<string, Promise<string>>();
  const steps = new Map<string, OrderReceipt>();
  function head(branch: string) {
    let pending = heads.get(branch);
    if (!pending) {
      pending = ctx.gitManager.getHeadSha(workspace.repoPath, 'refs/heads/' + branch);
      heads.set(branch, pending);
    }
    return pending;
  }
  let busy: boolean | undefined;
  const waiting = {
    head,
    laneOccupied: () => busy ??= ctx.store.orderLaneOccupied(workspace.id),
  };
  async function order(id: string) {
    const receipt = await orders.receipt(workspace, id, waiting);
    if (receipt.plan && !receipt.merged) steps.set(id, receipt);
    return receipt;
  }
  async function step(id: string, revision: number) {
    const previous = steps.get(id);
    return previous?.revision === revision ? previous : order(id);
  }
  return { order, plan: (id: string) => plans.show(workspace, id, { order: step, head }) };
}
