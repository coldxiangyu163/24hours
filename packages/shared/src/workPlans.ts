import {
  ORDER_SCHEMA, fullOrderSha, onlyKeys, parseWorkOrder, validOrderId, validOrderText,
  type OrderStatus, type WorkOrder,
} from './orders.js';
import { isRecord } from './validation.js';

export const MAX_PLAN_STEPS = 30;
export const PLAN_SCHEMA = '24hours.plan.v1' as const;
export const PLAN_RECEIPT_SCHEMA = '24hours.plan-receipt.v1' as const;
export type PlanStep = Omit<WorkOrder, 'schema' | 'baseSha' | 'executor'> & { dependsOn: string[] };

export interface WorkPlan {
  schema: typeof PLAN_SCHEMA;
  executor: '24hours';
  externalId: string;
  goal: string;
  baseSha: string;
  autoAdvanceOnMerge: boolean;
  steps: PlanStep[];
}

export interface PlanReceipt {
  schema: typeof PLAN_RECEIPT_SCHEMA;
  workspaceId: string;
  externalId: string;
  goal: string;
  targetBranch: string;
  baseSha: string;
  /** Only local merge events in this plan can advance this value. */
  expectedBaseSha: string;
  autoAdvanceOnMerge: boolean;
  paused: boolean;
  /** Increments on each actual pause or resume. Older snapshots omit zero. */
  controlVersion?: number;
  status: 'preview' | 'ready' | 'working' | 'blocked' | 'completed';
  blockers: string[];
  nextStepId?: string;
  activeStepId?: string;
  steps: (PlanStep & {
    taskId?: string;
    status: 'pending' | 'eligible' | OrderStatus;
    baseSha?: string;
    candidateSha?: string;
    mergedSha?: string;
    ownerPaneId?: string;
  })[];
}

export function stepOrder(step: PlanStep, baseSha: string): WorkOrder {
  const { dependsOn: _, ...item } = step;
  return parseWorkOrder({ schema: ORDER_SCHEMA, executor: '24hours', baseSha, ...item });
}

/** Input must already be in dependency order. Used by the editor and the wire parser. */
export function missingPlanDependency(steps: Pick<PlanStep, 'externalId' | 'allowedPaths' | 'dependsOn'>[]) {
  const predecessors = new Map<string, Set<string>>();
  const writers = new Map<string, string>();
  for (const step of steps) {
    const ancestors = new Set(step.dependsOn);
    for (const id of step.dependsOn) for (const parent of predecessors.get(id)!) ancestors.add(parent);
    for (const path of step.allowedPaths) {
      const prior = writers.get(path);
      if (prior && !ancestors.has(prior)) return { prior, step: step.externalId, path };
      writers.set(path, step.externalId);
    }
    predecessors.set(step.externalId, ancestors);
  }
}

/** Stable topological order. Parallelizable steps stay serial on a single local target. */
export function parseWorkPlan(raw: unknown): WorkPlan {
  if (!isRecord(raw) || !onlyKeys(raw, ['schema', 'executor', 'externalId', 'goal', 'baseSha', 'autoAdvanceOnMerge', 'steps']) ||
      raw.schema !== PLAN_SCHEMA || raw.executor !== '24hours' || !validOrderId(raw.externalId) ||
      !validOrderText(raw.goal, 1500) || !fullOrderSha(raw.baseSha) || !Array.isArray(raw.steps) ||
      !raw.steps.length || raw.steps.length > MAX_PLAN_STEPS || (raw.autoAdvanceOnMerge !== undefined && typeof raw.autoAdvanceOnMerge !== 'boolean')) {
    throw new Error('Provide a work plan with a goal, full base commit and 1–30 bounded steps.');
  }
  const baseSha = raw.baseSha;
  const byId = new Map<string, PlanStep>();
  for (const item of raw.steps) {
    if (!isRecord(item) || !onlyKeys(item, ['externalId', 'goal', 'allowedPaths', 'acceptance', 'dependsOn',
      'developerPaneId', 'reviewerPaneIds', 'advisorPaneId']) || !Array.isArray(item.dependsOn) ||
        !item.dependsOn.every(validOrderId) || new Set(item.dependsOn).size !== item.dependsOn.length) {
      throw new Error('Each step needs a distinct list of predecessor IDs. Use [] for an initial step.');
    }
    const { dependsOn, ...fields } = item;
    const { externalId, goal, developerPaneId, reviewerPaneIds, advisorPaneId, allowedPaths, acceptance } =
      parseWorkOrder({ ...fields, schema: ORDER_SCHEMA, baseSha, executor: '24hours' });
    if (raw.externalId === externalId || byId.has(externalId)) throw new Error('Duplicate plan or step ID: ' + externalId);
    byId.set(externalId, { externalId, goal, developerPaneId, reviewerPaneIds, ...(advisorPaneId ? { advisorPaneId } : {}),
      allowedPaths, acceptance, dependsOn: [...dependsOn].sort() });
  }
  const steps: PlanStep[] = [];
  const placed = new Set<string>();
  while (steps.length < byId.size) {
    const step = [...byId.values()].find(s => !placed.has(s.externalId) && s.dependsOn.every(id => placed.has(id)));
    if (!step) throw new Error('Plan dependencies contain a cycle or a missing step.');
    placed.add(step.externalId);
    steps.push(step);
  }
  const conflict = missingPlanDependency(steps);
  if (conflict) throw new Error('Declare an explicit dependency between ' + conflict.prior + ' and ' + conflict.step + ' for ' + conflict.path);
  return {
    schema: PLAN_SCHEMA, executor: '24hours', externalId: raw.externalId, goal: raw.goal.trim(), baseSha,
    autoAdvanceOnMerge: raw.autoAdvanceOnMerge === true, steps,
  };
}
