import { DELIVERY_RECORD_PAGE_SIZE } from '@24hours/shared';
import type { DeliveryItem, DeliveryMerge, DeliveryOverview, DeliveryPlan, DeliveryRecords, OrderReceipt, WorkspaceConfig } from '@24hours/shared';
import { patrolSignals } from '../patrolEngine.js';
import { buildWorkspaceDigest } from '../digest.js';
import { DaemonHttpError } from '../errors.js';
import { projectMemory } from './memory.js';
import { WorkPlanService } from './plans.js';
import { resourceReport } from './resources.js';
import { WorkOrderService, type Services } from './service.js';

function excerpt(text: string | undefined, limit: number) {
  if (!text) return undefined;
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : text;
}

/** Bound simultaneous Git reads even on projects with a large backlog. */
async function readBatches<T, R>(items: T[], read: (item: T) => Promise<R>) {
  const result: R[] = [];
  for (let i = 0; i < items.length; i += 3) result.push(...await Promise.all(items.slice(i, i + 3).map(read)));
  return result;
}

function summarizeOrder(r: OrderReceipt): DeliveryItem {
  return {
    externalId: r.externalId, taskId: r.taskId, taskNumber: r.taskNumber, owner: r.owner, goal: r.goal, plan: r.plan,
    status: r.status, waitingFor: r.waitingFor, next: r.next, blockers: r.blockers, candidateSha: r.candidateSha, accepted: r.accepted,
    acceptedAt: r.acceptedAt, attempt: r.attempt, maxAttempts: r.maxAttempts, attemptId: r.attemptId,
    checks: r.acceptance.length, passed: r.acceptance.filter(c => c.outcome === 'passed').length,
    reviews: r.reviewers.length, approved: r.reviewers.filter(v => v.decision === 'approved' && v.headSha === r.candidateSha).length,
    risks: r.risks.length, riskPreview: excerpt(r.risks[0], 160), summary: excerpt(r.execution?.summary, 320),
  };
}

function summarizePlans(ctx: Services, ws: WorkspaceConfig, ids: string[]) {
  const plans = new WorkPlanService(ctx);
  return readBatches(ids, async (id): Promise<DeliveryPlan> => {
    const plan = await plans.show(ws, id);
    return {
      externalId: plan.externalId, goal: plan.goal, status: plan.status, expectedBaseSha: plan.expectedBaseSha,
      nextStepId: plan.nextStepId, activeStepId: plan.activeStepId, paused: plan.paused,
      autoAdvanceOnMerge: plan.autoAdvanceOnMerge, blockers: plan.blockers,
      completed: plan.steps.filter(s => s.status === 'merged').length, total: plan.steps.length,
      taskId: plan.steps.find(s => s.externalId === plan.activeStepId)?.taskId,
    };
  });
}

export async function deliveryRecords(ctx: Services, ws: WorkspaceConfig, kind: DeliveryRecords['kind'],
  query: string, before?: string): Promise<DeliveryRecords> {
  const ids = ctx.store.deliveryIds(ws.id, kind, query, before);
  const page = ids.slice(0, DELIVERY_RECORD_PAGE_SIZE);
  const base = { workspaceId: ws.id, query, before, next: ids.length > page.length ? page.at(-1) : undefined };
  if (kind === 'plans') return { ...base, kind, items: await summarizePlans(ctx, ws, page) };
  const orders = new WorkOrderService(ctx);
  return { ...base, kind, items: await readBatches(page, async id => {
    const receipt = await orders.receipt(ws, id);
    return { ...summarizeOrder(receipt), removed: !ctx.store.getTask(receipt.taskId), mergedSha: receipt.mergeReceipt?.mergedSha };
  }) };
}

export async function deliveryOverview(ctx: Services, ws: WorkspaceConfig, sinceHours: 24 | 168): Promise<DeliveryOverview> {
  const orders = new WorkOrderService(ctx);
  const ids = ctx.store.openOrderIds(ws.id, 41);
  const recentPlans = ctx.store.listPlans(ws.id, 9);
  const open = await readBatches(ids.slice(0, 40), async id => summarizeOrder(await orders.receipt(ws, id)));
  const summaries = await summarizePlans(ctx, ws, recentPlans.slice(0, 8).map(record => record.contract.externalId));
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
  // Keep risk text local to this authenticated view. Never add it to the optional outbound digest.
  const recent = await readBatches(mergedTasks.slice(0, 40), async (item): Promise<DeliveryMerge> => {
    if (item.source === 'external_pr') return item;
    const id = ctx.store.orderIdForTask(ws.id, item.id);
    if (!id) return item;
    const r = await orders.receipt(ws, id);
    const confirmed = r.merged && r.accepted && r.mergeReceipt?.mergedSha === item.mergedSha;
    return { ...item, order: {
      externalId: id, owner: r.owner.name, candidateSha: r.candidateSha, confirmed,
      summary: excerpt(r.execution?.summary, 320), risks: r.risks.length, riskPreview: excerpt(r.risks[0], 160),
    } };
  });
  return {
    repositoryPrefix, patrolSignals: patrolSignals(ctx.store, ws),
    workspaceId: ws.id, observedAt: digest.generatedAt, sinceHours, memory, recentFailures, resources: resourceReport(ctx, ws),
    orders: open.filter(o => o.status !== 'merged' && o.status !== 'retired'), ordersTruncated: ids.length > 40,
    plans: summaries, plansTruncated: recentPlans.length > 8,
    digest: { mergedTasks: recent, mergedCount, externalMergedCount, patrols, reviews },
  };
}
