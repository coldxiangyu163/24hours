import { fullOrderSha, matchesOrder, validOrderId, type OrderReceipt } from './orders.js';
import { MAX_PLAN_STEPS, PLAN_RECEIPT_SCHEMA, type PlanReceipt } from './workPlans.js';

export const PLAN_EVIDENCE_SCHEMA = '24hours.plan-evidence.v1' as const;

/** One explicit local read. The current target is distinct from the recorded merge chain. */
export interface PlanEvidence {
  schema: typeof PLAN_EVIDENCE_SCHEMA;
  observedAt: string;
  plan: PlanReceipt;
  orders: OrderReceipt[];
  target: { sha?: string; checkedOutBranch?: string; dirty?: boolean };
}

export type PlanTargetState = 'aligned' | 'moved' | 'other_branch' | 'dirty' | 'unknown';

function sameIds(a: string[], b: string[]) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
    new Set(a).size === a.length && new Set(b).size === b.length && a.every(value => b.includes(value));
}

function matchesStep(order: OrderReceipt, step: PlanReceipt['steps'][number]) {
  return !!order.plan && sameIds(order.plan.dependsOn, step.dependsOn) && sameIds(order.allowedPaths, step.allowedPaths) &&
    (order.history[0]?.owner ?? order.owner.paneId) === step.developerPaneId &&
    sameIds(order.reviewers.map(r => r.member?.paneId), step.reviewerPaneIds) &&
    order.synthesis?.member?.paneId === step.advisorPaneId &&
    Array.isArray(step.acceptance) && step.acceptance.length === order.acceptance.length &&
    step.acceptance.every((c, i) => {
      const actual = order.acceptance[i];
      return c.id === actual?.id && c.description === actual.description && c.checkId === actual.checkId &&
        (c.metric ? !!actual.metric && c.metric.key === actual.metric.key && c.metric.unit === actual.metric.unit &&
          c.metric.comparison === actual.metric.comparison && c.metric.target === actual.metric.target &&
          sameIds(c.metric.testFiles, actual.metric.testFiles) : !actual.metric);
    });
}

function confirmedEvidence(order: OrderReceipt) {
  const votes = order.synthesis ? [...order.reviewers, order.synthesis] : order.reviewers;
  const checks = order.verification?.steps;
  return order.delivery.status === 'delivered' && !!order.receivedAt &&
    votes.every(v => v.delivery?.status === 'delivered' && !!v.recordedAt) &&
    Array.isArray(checks) && order.acceptance.length > 0 &&
    order.acceptance.every(item => item.outcome === 'passed' && checks.some(s =>
      s.id === item.checkId && s.passed && s.exitCode === 0 && !s.timedOut) &&
      (!item.metric || order.measurements?.some(m => m.criterionId === item.id && m.baseSha === order.baseSha &&
        m.candidateSha === order.candidateSha && m.outcome === 'passed'))) &&
    !!order.artifacts.length && !order.scopeViolations?.length && order.artifacts.every(f => order.allowedPaths.includes(f.path)) &&
    order.requirements.every(item => item.kind === 'suggestion' || item.kind === 'requirement' &&
      item.covered && item.headSha === order.candidateSha && !!item.evidence?.trim());
}

/** Validate the ID, order and commit links before displaying a multi-step result.
 * A separate offline consumer checks the evidence against the caller's original plan. */
export function summarizePlanEvidence(value: PlanEvidence, workspaceId: string, id: string) {
  const plan = value?.plan;
  if (value?.schema !== PLAN_EVIDENCE_SCHEMA || plan?.schema !== PLAN_RECEIPT_SCHEMA ||
      plan.workspaceId !== workspaceId || plan.externalId !== id || !Array.isArray(plan.steps) ||
      !plan.steps.length || plan.steps.length > MAX_PLAN_STEPS || !Array.isArray(value.orders) ||
      !fullOrderSha(plan.baseSha) || !Array.isArray(plan.blockers) || !value.target ||
      !Number.isFinite(Date.parse(value.observedAt))) return;
  let base = plan.baseSha;
  let merged = 0;
  let started = 0;
  let risks = 0;
  const tasks = new Set<string>();
  const seen = new Set<string>();
  const integrated = new Set([plan.baseSha]);
  for (const [index, step] of plan.steps.entries()) {
    if (!validOrderId(step?.externalId) || seen.has(step.externalId) || !Array.isArray(step.dependsOn) ||
        !step.dependsOn.every(dep => seen.has(dep))) return;
    seen.add(step.externalId);
    if (!step.taskId) {
      if (step.status !== 'eligible' && step.status !== 'pending' && step.status !== 'unknown') return;
      continue;
    }
    const order = value.orders[index];
    if (!matchesOrder(order, workspaceId, step.taskId, step.externalId) || order.plan?.externalId !== id ||
        order.goal !== step.goal || order.plan.goal !== plan.goal || order.baseChanges?.length ||
        !matchesStep(order, step) || order.accepted && !confirmedEvidence(order) ||
        tasks.has(step.taskId) || order.status !== step.status || order.targetBranch !== plan.targetBranch ||
        order.baseSha !== base || step.baseSha !== base || order.candidateSha !== step.candidateSha ||
        step.mergedSha !== order.mergeReceipt?.mergedSha || order.owner?.paneId !== step.ownerPaneId ||
        !Number.isFinite(Date.parse(order.observedAt)) || order.observedAt > value.observedAt || index !== merged) return;
    tasks.add(step.taskId);
    started++;
    risks += order.risks.length;
    const receipt = order.mergeReceipt;
    if (order.status !== 'merged' || !order.accepted) continue;
    if (!order.merged || order.blockers.length || !receipt || !fullOrderSha(receipt.mergedSha) ||
        !fullOrderSha(order.candidateSha) || receipt.headSha !== order.candidateSha ||
        receipt.taskId !== step.taskId || receipt.targetBranch !== plan.targetBranch ||
        receipt.targetBefore !== base || receipt.pushed !== false || integrated.has(receipt.mergedSha) ||
        receipt.checks?.review !== 'approved' || receipt.checks.verification !== 'passed' ||
        receipt.checks.requirements !== order.requirements.filter(item => item.kind === 'requirement').length) return;
    base = receipt.mergedSha;
    integrated.add(base);
    merged++;
  }
  const complete = merged === plan.steps.length;
  if (started !== value.orders.length || base !== plan.expectedBaseSha || complete !== (plan.status === 'completed') ||
      complete && (plan.blockers.length || plan.nextStepId || plan.activeStepId)) return;
  const { sha, checkedOutBranch, dirty } = value.target;
  const target: PlanTargetState = !fullOrderSha(sha) ? 'unknown' : sha !== base ? 'moved'
    : !checkedOutBranch ? 'unknown' : checkedOutBranch !== plan.targetBranch ? 'other_branch'
    : dirty === true ? 'dirty' : dirty === false ? 'aligned' : 'unknown';
  return { merged, total: plan.steps.length, complete, risks, target, resultSha: complete ? base : undefined };
}
