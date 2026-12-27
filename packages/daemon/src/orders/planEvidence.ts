import {
  fullOrderSha, PLAN_EVIDENCE_SCHEMA, summarizePlanEvidence, type OrderReceipt, type PlanEvidence, type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from '../errors.js';
import { WorkPlanService } from './plans.js';
import { WorkOrderService, type Services } from './service.js';

async function readTarget(ctx: Services, ws: WorkspaceConfig, branch: string): Promise<PlanEvidence['target']> {
  if (!ws.repoPath || ws.defaultBranch !== branch || ws.repoConfigTrusted === false) return {};
  const git = ctx.gitManager;
  const read = () => Promise.all([git.getHeadSha(ws.repoPath, 'refs/heads/' + branch), git.getCurrentBranch(ws.repoPath)]);
  try {
    const [sha, checkedOutBranch] = await read();
    if (!fullOrderSha(sha)) return {};
    const dirty = await git.hasWorkingTreeChanges(ws.repoPath);
    const [after, current] = await read();
    if (sha !== after || checkedOutBranch !== current) return {};
    return { sha, checkedOutBranch, dirty };
  } catch { return {}; }
}

/** Collect each step through the same read as the plan. Never mix workspaces,
 * a later attempt or a different target into a result captured before a change. */
export async function readPlanEvidence(ctx: Services, ws: WorkspaceConfig, id: string, retry = true): Promise<PlanEvidence> {
  const service = new WorkOrderService(ctx);
  const orders: OrderReceipt[] = [];
  const updated = new Map<string, string | undefined>();
  const plan = await new WorkPlanService(ctx).show(ws, id, {
    head: branch => ctx.gitManager.getHeadSha(ws.repoPath, 'refs/heads/' + branch),
    order: async externalId => {
      const receipt = await service.receipt(ws, externalId);
      orders.push(receipt);
      updated.set(receipt.taskId, ctx.store.getTask(receipt.taskId)?.updatedAt);
      return receipt;
    },
  });
  const sameRepo = orders.every(order => ctx.store.getOrder(order.externalId)?.repoPath === ws.repoPath);
  const target = sameRepo ? await readTarget(ctx, ws, plan.targetBranch) : {};
  const latest = ctx.store.getWorkspace(ws.id);
  const record = ctx.store.getPlan(id);
  const fresh = latest && latest.updatedAt === ws.updatedAt && record?.workspaceId === ws.id &&
    (record.controlVersion ?? 0) === plan.controlVersion && plan.steps.every((step, i) => {
      const order = ctx.store.getOrder(step.externalId);
      if (!step.taskId) return !order || step.status === 'unknown';
      return order?.workspaceId === ws.id && order.revision === orders[i]?.revision &&
        updated.get(step.taskId) === ctx.store.getTask(step.taskId)?.updatedAt;
    });
  const evidence: PlanEvidence = { schema: PLAN_EVIDENCE_SCHEMA, observedAt: new Date().toISOString(), plan, orders, target };
  if (fresh && summarizePlanEvidence(evidence, ws.id, id)) return evidence;
  if (retry && latest) return readPlanEvidence(ctx, latest, id, false);
  throw new DaemonHttpError(409, 'PLAN_CHANGED', 'The plan changed during export. Read its evidence again.');
}
