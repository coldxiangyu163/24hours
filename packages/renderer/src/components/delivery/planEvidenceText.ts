import { orderProgress, type summarizePlanEvidence, type OrderReceipt, type PlanEvidence, type PlanReceipt } from '@24hours/shared';
import type { useI18n } from '../../i18n';
import { orderNext, planBlocker } from '../../utils/delivery';

export type Summary = NonNullable<ReturnType<typeof summarizePlanEvidence>>;
export type Step = PlanReceipt['steps'][number];
type Translate = ReturnType<typeof useI18n>['t'];

export function statusText(t: Translate, step: Step, order?: OrderReceipt) {
  if (order?.merged && !order.accepted) return t('plan.evidence.unverified');
  if (step.status === 'pending') return t('plan.evidence.pending');
  if (step.status === 'eligible') return t('order.home.planReady');
  return t(`order.status.${step.status}`);
}

export function coverage(t: Translate, order: OrderReceipt) {
  const { checks, passed, reviews, approved, covered, requirements } = orderProgress(order);
  return [
    t('order.home.passed', { passed, total: checks }),
    t('order.home.reviewed', { passed: approved, total: reviews }),
    ...(requirements ? [t('plan.evidence.requirements', { covered, total: requirements })] : []),
  ].join(' · ');
}

export function targetLabel(t: Translate, summary: Summary, data: PlanEvidence) {
  if (summary.target !== 'aligned' || summary.complete) return t(`plan.evidence.${summary.target}`);
  const { plan, orders } = data;
  if (plan.blockers.includes('PLAN_POLICY_CHANGED') || plan.blockers.includes('PLAN_HISTORY_CONFLICT')) {
    return t(planBlocker(plan.blockers));
  }
  const active = orders.find(o => o.externalId === plan.activeStepId);
  if (!active && plan.nextStepId) return t('plan.evidence.confirmStep', { step: plan.nextStepId });
  if (!active) return t(plan.paused ? 'order.home.paused' : 'plan.evidence.partial');
  const paused = plan.paused && !active.blockers.includes('PLAN_PAUSED') ? t('order.home.paused') + ' · ' : '';
  if (active.candidateSha && active.currentHeadSha && active.currentHeadSha !== active.candidateSha) {
    return paused + t('plan.evidence.changedInput');
  }
  if (active.waitingFor) return paused + orderNext(t, active);
  const reviewers = active.next === 'await_advisor' && active.synthesis ? [active.synthesis] :
    active.next === 'await_independent_review' ? active.reviewers.filter(v => !v.decision) : [];
  if (reviewers.length) return paused + t('plan.evidence.needsReview', { names: reviewers.map(v => v.member.name).join(', ') });
  const owner = ['dispatched', 'received', 'rework'].includes(active.status) ? active.owner.name + ' · ' : '';
  return paused + owner + orderNext(t, active);
}

export function brief(t: Translate, data: PlanEvidence, summary: Summary) {
  const { plan, target, orders } = data;
  return [
    plan.goal + ' · ' + plan.externalId, t('plan.evidence.at', { time: data.observedAt }),
    t('plan.evidence.progress', { merged: summary.merged, total: summary.total }),
    ...(summary.resultSha ? [t('plan.evidence.result') + ' · ' + summary.resultSha] : []),
    t('plan.evidence.current') + ' · ' + plan.targetBranch + ' · ' + (target.sha ?? t('order.unknown')),
    targetLabel(t, summary, data), '',
    ...plan.steps.flatMap((step, i) => {
      const order = orders[i];
      const label = (i + 1) + '. ' + step.goal + ' · ' + step.externalId + ' · ' + statusText(t, step, order);
      if (!order) return [label];
      return [label, order.owner.name + ' · ' + coverage(t, order),
        t('plan.evidence.input') + ' · ' + order.baseSha,
        ...(step.candidateSha ? [t('plan.evidence.candidate') + ' · ' + step.candidateSha] : []),
        ...(order.currentHeadSha && step.candidateSha && order.currentHeadSha !== step.candidateSha
          ? [t('order.actual') + ' · ' + order.currentHeadSha] : []),
        ...(step.mergedSha ? [t('plan.evidence.merge') + ' · ' + step.mergedSha] : []),
        ...order.risks.map(r => t('order.risks') + ' · ' + r)];
    }),
  ].join('\n');
}
