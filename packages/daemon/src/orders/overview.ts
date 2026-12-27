import type { DeliveryItem, DeliveryOverview, DeliveryPlan, WorkspaceConfig } from '@24hours/shared';
import { patrolSignals } from '../patrolEngine.js';
import { buildWorkspaceDigest } from '../digest.js';
import { DaemonHttpError } from '../errors.js';
import { projectMemory } from './memory.js';
import { WorkPlanService } from './plans.js';
import { resourceReport } from './resources.js';
import { WorkOrderService, type Services } from './service.js';

/** Bound simultaneous Git reads even on projects with a large backlog. */
async function readBatches<T, R>(items: T[], read: (item: T) => Promise<R>) {
  const result: R[] = [];
  for (let i = 0; i < items.length; i += 3) result.push(...await Promise.all(items.slice(i, i + 3).map(read)));
  return result;
}

export async function deliveryOverview(ctx: Services, ws: WorkspaceConfig, sinceHours: 24 | 168): Promise<DeliveryOverview> {
  const orders = new WorkOrderService(ctx);
  const plans = new WorkPlanService(ctx);
  const ids = ctx.store.openOrderIds(ws.id, 41);
  const recentPlans = ctx.store.listPlans(ws.id, 9);
  const open = await readBatches(ids.slice(0, 40), async (id): Promise<DeliveryItem> => {
    const r = await orders.receipt(ws, id);
    return {
      externalId: id, taskId: r.taskId, taskNumber: r.taskNumber, owner: r.owner, goal: r.goal, plan: r.plan,
      status: r.status, next: r.next, blockers: r.blockers, candidateSha: r.candidateSha, accepted: r.accepted,
      acceptedAt: r.acceptedAt, attempt: r.attempt, maxAttempts: r.maxAttempts, attemptId: r.attemptId,
      checks: r.acceptance.length, passed: r.acceptance.filter(c => c.outcome === 'passed').length,
      reviews: r.reviewers.length, approved: r.reviewers.filter(v => v.decision === 'approved' && v.headSha === r.candidateSha).length,
      risks: r.risks.length, summary: r.execution?.summary.slice(0, 320),
    };
  });
  const summaries = await readBatches(recentPlans.slice(0, 8), async (record): Promise<DeliveryPlan> => {
    const plan = await plans.show(ws, record.contract.externalId);
    return {
      externalId: plan.externalId, goal: plan.goal, status: plan.status, expectedBaseSha: plan.expectedBaseSha,
      nextStepId: plan.nextStepId, activeStepId: plan.activeStepId, paused: plan.paused,
      autoAdvanceOnMerge: plan.autoAdvanceOnMerge, blockers: plan.blockers,
      completed: plan.steps.filter(s => s.status === 'merged').length, total: plan.steps.length,
      taskId: plan.steps.find(s => s.externalId === plan.activeStepId)?.taskId,
    };
  });
  const [memory, repositoryPrefix] = await Promise.all([
    projectMemory(ctx, ws), ctx.gitManager.repositoryPrefix(ws.repoPath).catch(() => undefined),
  ]);
  const recentFailures = ctx.store.recentOrders(ws.id, 50).flatMap(order =>
    [...order.history].reverse().filter(item => item.headSha &&
      ['ORDER_CHECK_FAILED', 'ORDER_SCOPE', 'ORDER_METRIC_FAILED', 'ORDER_CHANGES_REQUESTED'].includes(item.outcome))
      .map(item => ({
        externalId: order.contract.externalId, taskId: order.taskId, goal: order.contract.goal,
        attemptId: item.attemptId, headSha: item.headSha!, reason: item.reason, files: order.contract.allowedPaths,
      }))).slice(0, 6);
  const digest = buildWorkspaceDigest(ctx.store, ws.id, { sinceHours });
  if (!digest) throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
  const { mergedTasks, mergedCount, externalMergedCount, patrols, reviews } = digest;
  return {
    repositoryPrefix, patrolSignals: patrolSignals(ctx.store, ws),
    workspaceId: ws.id, observedAt: digest.generatedAt, sinceHours, memory, recentFailures, resources: resourceReport(ctx, ws),
    orders: open.filter(o => o.status !== 'merged' && o.status !== 'retired'), ordersTruncated: ids.length > 40,
    plans: summaries, plansTruncated: recentPlans.length > 8,
    digest: { mergedTasks: mergedTasks.slice(0, 40), mergedCount, externalMergedCount, patrols, reviews },
  };
}
