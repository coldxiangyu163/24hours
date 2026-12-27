import { createHash } from 'node:crypto';
import {
  isRecord, onlyKeys, ORDER_SCHEMA, PLAN_SCHEMA, parseWorkOrder, parseWorkPlan,
  type IntakeResult, type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from '../errors.js';
import { matchOrder, matchPlan } from '../store/domains/orders.js';
import { rulesForOrder } from './memory.js';
import { planPolicy, WorkPlanService } from './plans.js';
import { WorkOrderService, type Services } from './service.js';

/** Preview is read-only. Confirmation is bound to the normalized document, team and workspace policies.
 * An identical, already imported document is always resolved by lookup, regardless of later Git changes. */
export async function reviewIntake(ctx: Services, ws: WorkspaceConfig, input: unknown): Promise<IntakeResult> {
  if (!isRecord(input) || !isRecord(input.document) || !onlyKeys(input, ['stage', 'document', 'stamp']) ||
      !((input.stage === 'preview' && input.stamp === undefined) || (input.stage === 'confirm' && typeof input.stamp === 'string'))) {
    throw new DaemonHttpError(400, 'INVALID_INTAKE', 'Preview an order or plan before confirming.');
  }
  let document: IntakeResult['document'];
  try {
    document = input.document.schema === PLAN_SCHEMA ? parseWorkPlan(input.document) : parseWorkOrder(input.document);
  } catch { throw new DaemonHttpError(400, 'INVALID_INTAKE', 'Invalid work order or plan.'); }
  const orders = new WorkOrderService(ctx);
  const plans = new WorkPlanService(ctx);
  const id = document.externalId;
  const base = { workspaceId: ws.id, targetBranch: ws.defaultBranch, document };
  if (document.schema === ORDER_SCHEMA) {
    const order = ctx.store.getOrder(id);
    if (order) {
      matchOrder(order, ws.id, document);
      return { ...base, stage: 'existing', taskId: order.taskId, targetBranch: order.targetBranch, waiting: order.current.phase === 'waiting' };
    }
    if (ctx.store.planReservation(id)) throw new DaemonHttpError(409, 'ORDER_RESERVED', 'This business ID belongs to a plan.');
    orders.assignment(ws, document);
    await orders.assertBase(ws, document.baseSha);
  } else {
    const found = ctx.store.getPlan(id);
    if (found) {
      matchPlan(found, ws.id, document);
      const state = await plans.show(ws, id);
      const taskId = state.steps.find(step => step.externalId === state.activeStepId)?.taskId ?? state.steps.at(-1)?.taskId;
      return { ...base, stage: 'existing', targetBranch: found.targetBranch, taskId, waiting: state.status === 'ready' };
    }
    await plans.intake(ws, document, true);
  }
  const latest = ctx.store.getWorkspace(ws.id);
  if (!latest || latest.updatedAt !== ws.updatedAt) throw new DaemonHttpError(409, 'INTAKE_CHANGED', 'Refresh the workspace.');
  const steps = document.schema === PLAN_SCHEMA ? document.steps : [{ ...document, dependsOn: [] }];
  const paths = new Set(steps.flatMap(s => s.allowedPaths));
  const people = new Set(steps.flatMap(s => [s.developerPaneId, ...s.reviewerPaneIds, s.advisorPaneId]));
  const participants = latest.panes.filter(p => people.has(p.id)).map(({ id, name, role, adapterId, model }) =>
    ({ id, name, role, adapterId, model }));
  const checks = latest.verifyCommands.map(c => ({ id: c.id, name: c.name, optional: !!c.optional }));
  const rules = await rulesForOrder(ctx, latest, [...paths], document.baseSha);
  const stamp = createHash('sha256').update(JSON.stringify([ws.id, document, planPolicy(latest, { steps }), rules, participants, checks])).digest('hex');
  if (input.stage === 'preview') {
    return { ...base, stage: 'preview', stamp, participants, checks, rules, waiting: ctx.store.orderLaneOccupied(ws.id, '') };
  }
  if (input.stamp !== stamp) throw new DaemonHttpError(409, 'INTAKE_CHANGED', 'Preview the current team and order before confirming.');
  if (document.schema === ORDER_SCHEMA) {
    const { created, receipt } = await orders.import(latest, document);
    return { ...base, stage: created ? 'imported' : 'existing', taskId: receipt.taskId, waiting: receipt.status === 'waiting' };
  }
  const { created, receipt } = await plans.intake(latest, document);
  return { ...base, stage: created ? 'imported' : 'existing', taskId: receipt.steps[0]?.taskId,
    waiting: receipt.steps[0]?.status === 'waiting' };
}
