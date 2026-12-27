import { ChevronRight, CircleAlert, Clock3, GitMerge, ShieldCheck } from 'lucide-react';
import { needsOrderDecision, type DeliveryItem } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { orderNext } from '../../utils/delivery';
import { amber, green, row, small } from './styles';

export function OrderRow({ order, open, record = false }: {
  order: DeliveryItem & { removed?: boolean; mergedSha?: string }; open: () => void; record?: boolean;
}) {
  const { t } = useI18n();
  const issue = needsOrderDecision(order);
  const changed = !!order.candidateSha && !!order.currentHeadSha && order.candidateSha !== order.currentHeadSha && !order.mergedSha;
  const Icon = order.status === 'merged' ? GitMerge : order.accepted ? ShieldCheck : issue ? CircleAlert : Clock3;
  return <button type="button" className={row + ' @max-[24rem]:gap-2 @max-[24rem]:px-3'} disabled={order.removed} onClick={open}
    data-testid={record ? 'record-order-' + order.externalId : 'delivery-order-' + order.taskId}>
    <Icon aria-hidden className={'mt-0.5 size-4 shrink-0 self-start ' + (order.accepted ? green : issue ? amber : 'text-[var(--accent-fg)]')} />
    <span className="min-w-0 flex-1 space-y-1.5">
      <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="min-w-0 text-[0.8125rem] font-medium text-[var(--text-primary)]">{order.goal}</span>
        <span className={'text-[0.6875rem] font-medium ' + (order.accepted ? green : issue ? amber : 'text-[var(--accent-fg)]')}>
          {order.waitingFor ? t(order.waitingFor.reason === 'stopped' ? 'order.wait.title' : 'order.wait.inspect') : t(`order.status.${order.status}`)}
        </span>
      </span>
      <span className="line-clamp-2 text-xs leading-relaxed text-[var(--text-secondary)]">
        {order.accepted && order.summary ? order.summary : orderNext(t, order)}
      </span>
      <span className={'flex flex-wrap items-center gap-x-2.5 gap-y-0.5 ' + small}>
        {record && <code>{order.externalId}</code>}
        <span>#{order.taskNumber} · {order.owner.name}</span>
        {order.candidateSha && <span>{changed && t('order.priorVersion') + ' '}
          <code title={order.candidateSha}>{order.candidateSha.slice(0, 8)}</code>
        </span>}
        {changed && <span className={amber}>{t('order.actual')} <code title={order.currentHeadSha}>{order.currentHeadSha!.slice(0, 8)}</code></span>}
        {order.mergedSha && order.mergedSha !== order.candidateSha &&
          <code title={order.mergedSha}>→ {order.mergedSha.slice(0, 8)}</code>}
        <span>{t('order.home.passed', { passed: order.passed, total: order.checks })}</span>
        <span>{t('order.home.reviewed', { passed: order.approved, total: order.reviews })}</span>
        {!!order.requirements && <span className={order.covered === order.requirements ? undefined : amber}>
          {t('plan.evidence.requirements', { covered: order.covered ?? 0, total: order.requirements })}
        </span>}
      </span>
      {!!order.risks && <span className={'line-clamp-2 text-[0.6875rem] leading-relaxed ' + amber}>
        {t('order.home.risks', { n: order.risks })}{order.riskPreview && ' · ' + order.riskPreview}
      </span>}
    </span>
    {!order.removed && <ChevronRight aria-hidden className="size-4 shrink-0 text-[var(--text-muted)]" />}
  </button>;
}
