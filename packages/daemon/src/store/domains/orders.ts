import { DELIVERY_RECORD_PAGE_SIZE } from '@24hours/shared';
import type {
  OrderCompletion, OrderFile, OrderMeasurement, OrderMember, OrderReceipt, OrderTransport, OrderVerification, ReviewMode, WorkOrder, WorkPlan,
} from '@24hours/shared';
import { newId } from '../../execUtil.js';
import { DaemonHttpError } from '../../errors.js';
import type { StoreContext } from '../context.js';
import { recordFact } from './deliveryFacts.js';
import { createTaskOnce } from './tasksHandoffs.js';

export interface OrderAttempt {
  id: string;
  owner: OrderMember;
  createdAt: string;
  phase: 'waiting' | 'baseline' | 'dispatching' | 'assigned' | 'checking' | 'review' | 'rework' | 'blocked';
  assignment?: string;
  receivedAt?: string;
  treeSha?: string;
  repeatedCandidate?: OrderReceipt['repeatedCandidate'];
  submission?: OrderCompletion & { completedAt: string };
  files?: OrderFile[];
  verification?: OrderVerification;
  measurements?: OrderMeasurement[];
  appliedRules?: OrderReceipt['appliedRules'];
  requests: Record<string, string>;
  sendingReviewTo?: string;
  previousDeliveries?: Record<string, OrderTransport[]>;
  reason?: string;
  scopeViolations?: string[];
}

export interface OrderRecord {
  revision: number;
  workspaceId: string;
  taskId: string;
  taskNumber: number;
  contract: WorkOrder;
  plan?: OrderReceipt['plan'];
  reviewers: OrderMember[];
  advisor?: OrderMember;
  /** Server-only fingerprints of the actual clients authorized for this order. */
  memberSignatures: Record<string, string>;
  targetBranch: string;
  policy: string;
  baseline?: OrderMeasurement[];
  repoPath: string;
  reviewMode: ReviewMode;
  maxAttempts: number;
  current: OrderAttempt;
  history: OrderReceipt['history'];
  decisions?: OrderReceipt['decisions'];
  baseChanges?: OrderReceipt['baseChanges'];
}

/** Keep the normalized intake untouched for conflict detection and repeated imports. */
export function executionContract(record: OrderRecord): WorkOrder {
  const latest = record.baseChanges?.at(-1);
  return latest ? { ...record.contract, baseSha: latest.toSha } : record.contract;
}

export type OrderSeed = Omit<OrderRecord, 'revision' | 'taskId' | 'taskNumber' | 'history'>;

function decode(row: unknown): OrderRecord | undefined {
  if (!row) return;
  return JSON.parse((row as { record_json: string }).record_json) as OrderRecord;
}

export function findOrder(ctx: StoreContext, externalId: string) {
  return decode(ctx.stmt('SELECT record_json FROM work_orders WHERE external_id = ?').get(externalId));
}

export function listOrders(ctx: StoreContext, workspaceId: string, limit = -1) {
  return ctx.stmt('SELECT record_json FROM work_orders WHERE workspace_id = ? ORDER BY rowid DESC LIMIT ?')
    .all(workspaceId, limit).map(row => decode(row)!);
}

/** IDs survive task deletion. Page using immutable intake order so a new import cannot shift a later page. */
export function deliveryIds(ctx: StoreContext, workspaceId: string, kind: 'orders' | 'plans', query: string, before?: string) {
  const table = kind === 'orders' ? 'work_orders' : 'work_plans';
  const args: (string | number)[] = [workspaceId];
  let filter = '';
  if (before) {
    const cursor = ctx.stmt(`SELECT rowid FROM ${table} WHERE workspace_id = ? AND external_id = ?`).get(workspaceId, before);
    if (!cursor) throw new DaemonHttpError(400, 'INVALID_CURSOR', 'Read the first page of this workspace again.');
    filter += ' AND rowid < ?';
    args.push(Number(cursor.rowid));
  }
  if (query) {
    const reference = kind === 'plans'
      ? 'external_id = (SELECT plan_id FROM work_plan_ids WHERE reserved_id = ?)'
      : "'#' || json_extract(record_json, '$.taskNumber') = ?";
    filter += ` AND (instr(lower(external_id), lower(?)) OR ${reference} OR
      instr(lower(json_extract(record_json, '$.contract.goal')), lower(?)))`;
    args.push(query, query, query);
  }
  return ctx.stmt(`SELECT external_id FROM ${table} WHERE workspace_id = ? ${filter} ORDER BY rowid DESC LIMIT ?`)
    .all(...args, DELIVERY_RECORD_PAGE_SIZE + 1).map(row => String(row.external_id));
}

export function matchOrder(order: OrderRecord, workspaceId: string, request: WorkOrder) {
  if (order.workspaceId !== workspaceId || JSON.stringify(order.contract) !== JSON.stringify(request)) {
    throw new DaemonHttpError(409, 'ORDER_CONFLICT', 'The business ID is already reserved for a different order.');
  }
  return order;
}

export function createOrder(ctx: StoreContext, seed: OrderSeed) {
  return ctx.runInTransaction(() => {
    const { contract, workspaceId } = seed;
    const found = findOrder(ctx, contract.externalId);
    if (found) return { record: matchOrder(found, workspaceId, contract), created: false };
    const reservation = planReservation(ctx, contract.externalId);
    if (reservation !== seed.plan?.externalId || reservation && findPlan(ctx, reservation)?.paused) {
      throw new DaemonHttpError(409, 'ORDER_RESERVED', 'This business ID belongs to a plan. Inspect its current step.');
    }
    const scope = contract.allowedPaths.join(', ');
    const criteria = contract.acceptance.map(c => '- ' + c.id + ' [' + c.checkId + '] ' + c.description);
    const { task } = createTaskOnce(ctx, workspaceId, {
      title: Array.from(contract.goal.split('\n')[0]!).slice(0, 120).join(''),
      description: [contract.goal, 'Allowed files: ' + scope, ...criteria].join('\n'),
      source: 'cli', sourceRef: contract.externalId, status: 'inbox',
      requireReview: true, requireVerification: true,
      metadata: { deliveryOrderId: contract.externalId },
    }, 'external')!;
    const record: OrderRecord = { ...seed, taskId: task.id, taskNumber: task.seq!, history: [], revision: 1 };
    ctx.stmt('INSERT INTO work_orders(external_id, workspace_id, task_id, revision, record_json) VALUES(?, ?, ?, ?, ?)')
      .run(contract.externalId, workspaceId, task.id, record.revision, JSON.stringify(record));
    recordFact(ctx, record, { event: 'intake', headSha: contract.baseSha });
    return { record, created: true, task };
  });
}

/** A stale continuation cannot overwrite the next attempt, even after an async Git read. */
export function saveOrder(ctx: StoreContext, record: OrderRecord) {
  const revision = record.revision + 1;
  const result = ctx.stmt(`UPDATE work_orders SET revision = ?, record_json = ?
    WHERE external_id = ? AND workspace_id = ? AND task_id = ? AND revision = ?`)
    .run(revision, JSON.stringify({ ...record, revision }), record.contract.externalId, record.workspaceId, record.taskId, record.revision);
  if (!result.changes) throw new DaemonHttpError(409, 'ORDER_CHANGED', 'The work order changed. Read its latest receipt.');
  record.revision = revision;
}

export interface PlanRecord {
  workspaceId: string;
  contract: WorkPlan;
  targetBranch: string;
  policy: string;
  paused: boolean;
  controlVersion?: number;
}

export function planReservation(ctx: StoreContext, id: string) {
  return ctx.stmt('SELECT plan_id FROM work_plan_ids WHERE reserved_id = ?').get(id)?.plan_id as string | undefined;
}

function decodePlan(row: { record_json?: unknown; paused?: unknown } | undefined): PlanRecord | undefined {
  return row && { ...JSON.parse(String(row.record_json)), paused: Boolean(row.paused) };
}

export function findPlan(ctx: StoreContext, id: string) {
  return decodePlan(ctx.stmt('SELECT record_json, paused FROM work_plans WHERE external_id = ?').get(id));
}

export function setPlanPaused(ctx: StoreContext, record: PlanRecord, paused: boolean) {
  if (record.paused === paused) return;
  ctx.runInTransaction(() => {
    const { contract } = record;
    const updated = { ...record, paused, controlVersion: (record.controlVersion ?? 0) + 1 };
    const result = ctx.stmt(`UPDATE work_plans SET paused = ?, record_json = ? WHERE external_id = ?
      AND workspace_id = ? AND COALESCE(json_extract(record_json, '$.controlVersion'), 0) = ?`)
      .run(+paused, JSON.stringify(updated), contract.externalId, record.workspaceId, record.controlVersion ?? 0);
    if (!result.changes) throw new DaemonHttpError(409, 'PLAN_CHANGED', 'Read the current plan before continuing.');
    if (!paused) return;
    // An old start button must not revive an idle step after a pause/resume.
    // Preparation in progress owns its own task lock and rotates its token at the last pre-write check.
    for (const step of contract.steps) {
      const order = findOrder(ctx, step.externalId);
      if (order?.plan?.externalId !== contract.externalId || order.current.phase !== 'waiting' ||
          order.current.assignment || order.history.length) continue;
      order.current.id = newId('attempt');
      saveOrder(ctx, order);
    }
  });
}

export function listPlans(ctx: StoreContext, workspaceId: string, limit = -1) {
  return ctx.stmt('SELECT record_json, paused FROM work_plans WHERE workspace_id = ? ORDER BY rowid DESC LIMIT ?')
    .all(workspaceId, limit).map(row => decodePlan(row)!);
}

export function matchPlan(previous: PlanRecord, workspaceId: string, contract: WorkPlan) {
  if (workspaceId !== previous.workspaceId || JSON.stringify(previous.contract) !== JSON.stringify(contract)) {
    throw new DaemonHttpError(409, 'PLAN_CONFLICT', 'A different plan already owns this business ID.');
  }
  return previous;
}

export function reservePlan(ctx: StoreContext, record: PlanRecord) {
  return ctx.runInTransaction(() => {
    const { workspaceId, contract } = record;
    const existing = findPlan(ctx, contract.externalId);
    if (existing) return { record: matchPlan(existing, workspaceId, contract), created: false };
    ctx.stmt('INSERT INTO work_plans(external_id, workspace_id, record_json) VALUES (?, ?, ?)')
      .run(contract.externalId, workspaceId, JSON.stringify(record));
    for (const id of [contract.externalId, ...contract.steps.map(s => s.externalId)]) {
      if (findOrder(ctx, id) || planReservation(ctx, id)) {
        throw new DaemonHttpError(409, 'PLAN_ID_RESERVED', 'A plan or existing order already owns ' + id + '.');
      }
      ctx.stmt('INSERT INTO work_plan_ids(reserved_id, plan_id) VALUES (?, ?)').run(id, contract.externalId);
    }
    return { record, created: true };
  });
}
