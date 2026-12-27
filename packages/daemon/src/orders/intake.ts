import {
  isRecord, onlyKeys, ORDER_SCHEMA, PLAN_SCHEMA, parseWorkOrder, parseWorkPlan,
  type IntakeResult, type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from '../errors.js';
import { matchOrder, matchPlan } from '../store/domains/orders.js';
import { inspectInput } from './preview.js';
import { WorkPlanService } from './plans.js';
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
  // A matching import can finish while another caller is inspecting Git
  // objects. Reconcile by immutable contract before rejecting a stale preview.
  const existing = async (): Promise<IntakeResult | undefined> => {
    if (document.schema === ORDER_SCHEMA) {
      const order = ctx.store.getOrder(id);
      if (!order) return;
      matchOrder(order, ws.id, document);
      return { ...base, stage: 'existing', taskId: order.taskId, targetBranch: order.targetBranch, waiting: order.current.phase === 'waiting' };
    }
    const found = ctx.store.getPlan(id);
    if (!found) return;
    matchPlan(found, ws.id, document);
    const state = await plans.show(ws, id);
    const active = state.steps.find(step => step.externalId === state.activeStepId);
    return { ...base, stage: 'existing', targetBranch: found.targetBranch,
      taskId: active?.taskId ?? state.steps.at(-1)?.taskId, waiting: active?.status === 'waiting' || state.status === 'ready' };
  };
  const prior = await existing();
  if (prior) return prior;
  if (document.schema === ORDER_SCHEMA) {
    if (ctx.store.planReservation(id)) throw new DaemonHttpError(409, 'ORDER_RESERVED', 'This business ID belongs to a plan.');
    orders.assignment(ws, document);
    await orders.assertBase(ws, document.baseSha);
  } else {
    await plans.intake(ws, document, true);
  }
  const preview = await inspectInput(ctx, ws, document);
  const concurrent = await existing();
  if (concurrent) return concurrent;
  if (input.stage === 'preview') return preview;
  if (input.stamp !== preview.stamp) throw new DaemonHttpError(409, 'INTAKE_CHANGED', 'Preview the current team and order before confirming.');
  if (document.schema === ORDER_SCHEMA) {
    const { created, receipt } = await orders.import(ws, document, { deferStart: preview.waiting });
    return { ...base, stage: created ? 'imported' : 'existing', taskId: receipt.taskId, waiting: receipt.status === 'waiting' };
  }
  const { created, receipt } = await plans.intake(ws, document, false, preview.waiting);
  return { ...base, stage: created ? 'imported' : 'existing', taskId: receipt.steps[0]?.taskId,
    waiting: receipt.steps[0]?.status === 'waiting' };
}
