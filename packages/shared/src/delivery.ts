import type { ProjectMemory } from './projectMemory.js';
import { fullOrderSha, parseWorkOrder, type OrderReceipt, type WorkOrder } from './orders.js';
import type { ResourceReport } from './resources.js';
import type { DigestMergedTaskItem, WorkspaceDigest } from './types/api.js';
import type { PlanReceipt, WorkPlan } from './workPlans.js';

export type DeliveryItem = Pick<OrderReceipt,
  'taskId' | 'externalId' | 'taskNumber' | 'owner' | 'goal' | 'plan' | 'status' | 'waitingFor' | 'next' | 'blockers' |
  'candidateSha' | 'currentHeadSha' | 'accepted' | 'acceptedAt' | 'attempt' | 'maxAttempts' | 'attemptId'> & {
  risks: number;
  riskPreview?: string;
  checks: number;
  passed: number;
  reviews: number;
  approved: number;
  requirements?: number;
  covered?: number;
  summary?: string;
};

export type DeliveryPlan = Pick<PlanReceipt,
  'externalId' | 'goal' | 'status' | 'expectedBaseSha' | 'nextStepId' | 'activeStepId' | 'blockers' |
  'autoAdvanceOnMerge' | 'paused' | 'controlVersion'> & { completed: number; total: number; taskId?: string };

export function needsOrderDecision(order: Pick<DeliveryItem, 'waitingFor' | 'status' | 'blockers'>) {
  return !!order.waitingFor || ['unknown', 'rework', 'blocked'].includes(order.status) ||
    order.status === 'waiting' && !order.blockers.length;
}

export function needsPlanDecision(plan: Pick<DeliveryPlan, 'paused' | 'status'>, activeStepNeedsDecision: boolean) {
  return !plan.paused && (plan.status === 'ready' || plan.status === 'blocked' && !activeStepNeedsDecision);
}

export function summarizePlan(plan: PlanReceipt): DeliveryPlan {
  return {
    externalId: plan.externalId, goal: plan.goal, status: plan.status, expectedBaseSha: plan.expectedBaseSha,
    nextStepId: plan.nextStepId, activeStepId: plan.activeStepId, paused: plan.paused, controlVersion: plan.controlVersion,
    autoAdvanceOnMerge: plan.autoAdvanceOnMerge, blockers: plan.blockers,
    completed: plan.steps.filter(s => s.status === 'merged').length, total: plan.steps.length,
    taskId: plan.steps.find(s => s.externalId === plan.activeStepId)?.taskId,
  };
}

export const DELIVERY_RECORD_PAGE_SIZE = 8;

/** Newest first, across the workspace lifetime. A cursor is the last visible business ID. */
export type DeliveryRecords = {
  workspaceId: string;
  query: string;
  before?: string;
  next?: string;
} & (
  | { kind: 'orders'; items: (DeliveryItem & { removed: boolean; mergedSha?: string })[] }
  | { kind: 'plans'; items: DeliveryPlan[] }
);

export interface DeliveryFailure {
  externalId: string;
  taskId: string;
  goal: string;
  attemptId: string;
  headSha: string;
  reason: string;
  files: string[];
}

export interface PatrolSignal {
  patrolId: string;
  name: string;
  runId: string;
  observedAt: string;
  kind: 'finding' | 'error' | 'isolated';
  evidenceHash?: string;
  taskId?: string;
  title?: string;
}

export interface DeliveryMerge extends DigestMergedTaskItem {
  order?: {
    externalId: string;
    owner: string;
    candidateSha?: string;
    confirmed: boolean;
    summary?: string;
    risks: number;
    riskPreview?: string;
  };
}

export interface DeliveryOverview {
  workspaceId: string;
  observedAt: string;
  sinceHours: 24 | 168;
  /** Repository prefix for exact file matches returned relative to the workspace. */
  repositoryPrefix?: string;
  orders: DeliveryItem[];
  ordersTruncated: boolean;
  plans: DeliveryPlan[];
  plansTruncated: boolean;
  resources: ResourceReport;
  memory: ProjectMemory;
  recentFailures: DeliveryFailure[];
  patrolSignals: PatrolSignal[];
  digest: Pick<WorkspaceDigest, 'mergedCount' | 'externalMergedCount' | 'patrols' | 'reviews'> & { mergedTasks: DeliveryMerge[] };
}

export interface IntakeResult {
  workspaceId: string;
  targetBranch: string;
  document: WorkOrder | WorkPlan;
  stage: 'preview' | 'existing' | 'imported';
  stamp?: string;
  participants?: { id: string; name: string; role: string; adapterId: string; model?: string }[];
  checks?: { id: string; name: string; optional: boolean }[];
  rules?: { id: string; revision: number; text: string }[];
  /** No blob until the relevant predecessor has actually merged. */
  controls?: { orderId: string; criterionId: string; path: string; blob?: string }[];
  taskId?: string;
  /** An existing local task is still using the delivery lane. */
  waiting: boolean;
}

/** A single unstarted step, resolved against its actual integrated input. */
export type PlanStepPreview = IntakeResult & {
  planId: string;
  controlVersion: number;
  stage: 'preview';
  document: WorkOrder;
  stamp: string;
};

export function matchesStepPreview(value: PlanStepPreview, workspaceId: string, id: string,
  plan?: Pick<DeliveryPlan, 'controlVersion' | 'nextStepId' | 'expectedBaseSha'>) {
  if (value?.workspaceId !== workspaceId || value.planId !== id || value.stage !== 'preview' ||
      !Number.isSafeInteger(value.controlVersion) || value.controlVersion < 0 || typeof value.waiting !== 'boolean' ||
      !/^[a-f0-9]{64}$/.test(value.stamp) || !value.targetBranch || !Array.isArray(value.participants) ||
      !Array.isArray(value.checks)) return false;
  let step: WorkOrder;
  try { step = parseWorkOrder(value.document); } catch { return false; }
  const hasMember = (id: string, role: string) => value.participants!.some(p => p.id === id && p.role === role);
  return (!plan || step.externalId === plan.nextStepId && step.baseSha === plan.expectedBaseSha &&
    value.controlVersion === (plan.controlVersion ?? 0)) &&
    hasMember(step.developerPaneId, 'dev') && step.reviewerPaneIds.every(id => hasMember(id, 'review')) &&
    (!step.advisorPaneId || hasMember(step.advisorPaneId, 'advisor')) &&
    step.acceptance.every(c => value.checks!.some(q => q.id === c.checkId && !q.optional) &&
      (c.metric?.testFiles ?? []).every(path => value.controls?.some(item => item.orderId === step.externalId &&
        item.criterionId === c.id && item.path === path && fullOrderSha(item.blob))));
}
