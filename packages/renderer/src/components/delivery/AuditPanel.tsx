import { useEffect, useState } from 'react';
import { ChevronRight, History } from 'lucide-react';
import { auditIssue, matchesAuditPage, type DeliveryAudit, type DeliveryFact } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n, type TranslationKey } from '../../i18n';
import { CopyButton } from '../common/CopyButton';
import { amber, heading, outline, panel, small, soft } from './styles';

type Props = { workspaceId: string; hours: 24 | 168; observedAt: string; openTask: (taskId: string) => void };
const phases: DeliveryFact[] = ['intake', 'assignment_write', 'received', 'submission', 'merged'];

export function AuditPanel({ workspaceId, hours, observedAt, openTask }: Props) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [audit, setAudit] = useState<DeliveryAudit>();
  const [issuesOnly, setIssuesOnly] = useState(false);
  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setError(false);
    const page = { issuesOnly, cursor };
    void apiClient.getDeliveryAudit(workspaceId, hours, controller.signal, page).then(result => {
      if (controller.signal.aborted) return;
      if (!matchesAuditPage(result, workspaceId, hours, page)) throw new Error('AUDIT_MISMATCH');
      setAudit(result);
    }).catch(() => {
      if (!controller.signal.aborted) { setAudit(undefined); setError(true); }
    });
    return () => controller.abort();
  }, [open, reload, workspaceId, hours, observedAt, issuesOnly, cursor]);
  const counter = (key: TranslationKey, count: number, flag = false) => <div className="flex min-w-0 items-baseline justify-between gap-2" key={key}>
    <dt>{t(key)}</dt>
    <dd className={'font-medium tabular-nums ' + (flag && count ? amber : 'text-[var(--text-primary)]')}>{count}</dd>
  </div>;
  const current = audit?.workspaceId === workspaceId && audit.sinceHours === hours ? audit : undefined;
  const displayed = current && (current.issuesOnly ?? false) === issuesOnly && current.cursor === cursor;
  return <section className={panel} data-testid="delivery-audit">
    <button type="button" aria-expanded={open} className={heading + ' focus-ring-inset w-full !pb-3.5 text-left hover:bg-[var(--bg-hover)]'}
      onClick={() => { setOpen(!open); setAudit(undefined); setIssuesOnly(false); setPages([]); }} data-testid="audit-toggle">
      <History className="size-4 shrink-0 text-[var(--text-muted)]" aria-hidden />{t('order.audit.title')}
      <span className={small}>{t(hours === 24 ? 'order.home.day' : 'order.home.week')}</span>
      <ChevronRight className={'ml-auto size-4 shrink-0 text-[var(--text-muted)] ' + (open ? 'rotate-90' : '')} aria-hidden />
    </button>
    {open && <div className="@container space-y-3.5 px-4 pb-4 text-xs leading-relaxed text-[var(--text-secondary)]">
      {error ? <div role="alert" className="flex flex-wrap gap-2">
        {t('order.home.error')}
        {(cursor || issuesOnly) && <button className={soft} onClick={() => { setIssuesOnly(false); setPages([]); }}>
          {t('order.audit.latest')}
        </button>}
        <button className={outline} onClick={() => setReload(n => n + 1)}>{t('order.home.retry')}</button>
      </div> : !current ? <p role="status">{t('common.loading')}</p> : <>
        <div className={small}>
          {current.partialWindow && <p className={amber} data-testid="audit-partial">
            {t('order.audit.partial', { time: new Date(current.trackingSince).toLocaleString(locale) })}
          </p>}
          <p>{t('order.audit.boundary')}</p>
        </div>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-lg bg-[var(--bg-app)]/60 p-3 @[28rem]:grid-cols-5">
          {phases.map(name => <div key={name}>
            <dt className={small}>{t(`order.audit.${name}`)}</dt>
            <dd className="text-lg font-medium tabular-nums text-[var(--text-primary)]">{current.counts[name]}</dd>
          </div>)}
        </dl>
        <div className="grid grid-cols-1 gap-x-6 gap-y-3 @[28rem]:grid-cols-2">
          <section>
            <h4 className="mb-1.5 font-medium text-[var(--text-primary)]">{t('order.audit.proof')}</h4>
            <dl className="space-y-1" data-testid="audit-proof">
              {counter('order.audit.matched', current.matched)}
              {counter('order.audit.mismatched', current.mismatched, true)}
              {counter('order.audit.unknown', current.unknownProof, true)}
            </dl>
          </section>
          <section>
            <h4 className="mb-1.5 font-medium text-[var(--text-primary)]">{t('order.audit.actor')}</h4>
            <dl className="space-y-1">
              {counter('order.audit.human', current.humanMerges)}
              {counter('order.audit.advisor', current.advisorMerges)}
              {counter('order.audit.manual_repair', current.counts.manual_repair ?? 0)}
              {counter('order.audit.manual_archive', current.counts.manual_archive ?? 0)}
              {counter('order.audit.base_confirmed', current.counts.base_confirmed ?? 0)}
            </dl>
          </section>
          <section>
            <h4 className="mb-1.5 font-medium text-[var(--text-primary)]">{t('order.audit.coordination')}</h4>
            <dl className="space-y-1">
              {counter('order.audit.repair', current.counts.repair)}
              {counter('order.audit.review_replacement', current.counts.review_replacement)}
              {counter('order.audit.no_progress', current.counts.no_progress, true)}
            </dl>
            <p className={'mt-1.5 ' + small}>{t('order.audit.operator')}</p>
          </section>
          <section>
            <h4 className="mb-1.5 font-medium text-[var(--text-primary)]">{t('order.audit.transport')}</h4>
            <dl className="space-y-1">
              {counter('order.audit.duplicate', current.repeatedWrites, true)}
              {counter('order.audit.uncertain', current.uncertainWrites, true)}
            </dl>
            <p className={'mt-1.5 ' + small}>{t('order.audit.writeNote')}</p>
          </section>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-medium text-[var(--text-primary)]">{t('order.audit.history')}</h4>
          <CopyButton disabled={!displayed} text={JSON.stringify(current, null, 2)} label={t('order.audit.copy')} size="xs" />
        </div>
        {Number.isSafeInteger(current.issueCount) && <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" data-testid="audit-issues" aria-pressed={issuesOnly}
            className={outline + ' aria-pressed:border-[var(--accent-fg)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent-fg)]'}
            onClick={() => { setIssuesOnly(!issuesOnly); setPages([]); }}>
            {t('order.audit.issues', { n: current.issueCount })}
          </button>
          {(cursor || current.nextCursor) && <div className="ml-auto flex flex-wrap items-center gap-1">
            <button type="button" className={outline} data-testid="audit-prev" disabled={!cursor || !displayed}
              onClick={() => setPages(pages.slice(0, -1))}>{t('order.records.newer')}</button>
            <button type="button" className={outline} data-testid="audit-next" disabled={!current.nextCursor || !displayed}
              onClick={() => current.nextCursor && setPages([...pages, current.nextCursor])}>{t('order.records.older')}</button>
          </div>}
        </div>}
        {cursor && <div className={small + ' flex flex-wrap items-baseline gap-x-2'}>
          <span>{t('order.audit.asOf', { time: new Date(current.windowEnd).toLocaleString(locale) })}</span>
          <button type="button" className={soft} onClick={() => setPages([])}>{t('order.audit.latest')}</button>
        </div>}
        {current.truncated && !current.nextCursor && <p className={small}>{t('order.audit.limit')}</p>}
        {!displayed ? <p className={small} role="status">{t('common.loading')}</p> : <>
          <p className={small} role="status">{t('order.records.page', { page: pages.length + 1, n: current.entries.length })}</p>
          {current.entries.length ? <ol key={cursor ?? 'new'} className="max-h-64 divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-md" tabIndex={0}
            data-testid="audit-events" aria-label={t('order.audit.history')}>
            {current.entries.map((entry, i) => <li key={entry.recordedAt + entry.attemptId + i} className="space-y-0.5 py-2">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span>{t(`order.audit.${entry.event}`)}</span>
                {entry.taskRemoved ? <span className={small}>{entry.externalId} · {t('order.status.retired')}</span> :
                  <button type="button" className="focus-ring min-h-6 min-w-0 rounded text-left text-[var(--accent-fg)] hover:underline"
                    onClick={() => openTask(entry.taskId)}><code>{entry.externalId}</code></button>}
                <time dateTime={entry.recordedAt} className={'ml-auto tabular-nums ' + small}>{new Date(entry.recordedAt).toLocaleString(locale)}</time>
              </div>
              {entry.repeatedWrite && <p className={amber}>{t('order.audit.duplicate')}</p>}
              {entry.uncertainWrite && <p className={amber}>{t('order.audit.uncertain')}</p>}
              {(auditIssue(entry) || entry.headSha) && <div className={small + ' flex flex-wrap items-baseline gap-x-2'}>
                {auditIssue(entry) && <code>{entry.attemptId}</code>}
                {entry.handoffId && <code>{entry.handoffId}</code>}
                {entry.headSha && !entry.proof && <code title={entry.headSha}>{entry.headSha.slice(0, 8)}</code>}
              </div>}
              {entry.event === 'merged' && entry.proof?.result !== 'matched' && <p className={amber}>
                {t(entry.proof?.result === 'mismatched' ? 'order.audit.mismatched' : 'order.audit.unknown')}
              </p>}
              {entry.proof && <p className={small}>{t('order.audit.eventProof', {
                candidate: entry.proof.candidateSha.slice(0, 8), merged: entry.proof.mergedSha.slice(0, 8),
              })}</p>}
            </li>)}
          </ol> : <p className={small}>{t(issuesOnly ? 'order.audit.noIssues' : 'order.audit.empty')}</p>}
        </>}
      </>}
    </div>}
  </section>;
}
