import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Check, ChevronRight, CircleAlert, GitMerge, RefreshCw, X } from 'lucide-react';
import { currentOrderApproval, summarizePlanEvidence, type OrderReceipt, type PlanEvidence } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { wsClient } from '../../api/ws';
import { useI18n } from '../../i18n';
import { CopyButton } from '../common/CopyButton';
import { ModalShell } from '../common/ModalShell';
import { brief, coverage, statusText, targetLabel, type Step, type Summary } from './planEvidenceText';
import { amber, green, outline, small, soft } from './styles';

function EvidenceStep({ step, order, index, openTask }: {
  step: Step; order?: OrderReceipt; index: number; openTask: (taskId: string) => void;
}) {
  const { t } = useI18n();
  const verified = order?.merged && order.accepted;
  const changedHead = order?.currentHeadSha && step.candidateSha && order.currentHeadSha !== step.candidateSha;
  const requirements = order?.requirements.filter(r => r.kind === 'requirement') ?? [];
  const warn = order && (order.merged && !order.accepted || ['unknown', 'rework', 'blocked'].includes(order.status));
  const state = statusText(t, step, order);
  const votes = order && (order.synthesis ? [...order.reviewers, order.synthesis] : order.reviewers);
  return <li>
    <details className="group/step">
      <summary className="focus-ring-inset flex cursor-pointer list-none items-start gap-2.5 rounded-sm px-2 py-3 @[24rem]:px-3">
        <span className={'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--bg-elevated)] text-[0.6875rem] font-medium ' +
          (verified ? green : warn ? amber : '')}>{verified ? <Check aria-hidden className="size-3.5" /> : index + 1}</span>
        <span className="min-w-0 flex-1 space-y-1">
          <span className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
            <span className="text-[0.8125rem] font-medium text-[var(--text-primary)]">{step.goal}</span>
            <span className={verified ? green : warn ? amber : small}>{state}</span>
          </span>
          {order && <span className={'block ' + small}>{order.owner.name} · {coverage(t, order)}</span>}
          {step.candidateSha && <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.6875rem]">
            <span>{t(changedHead ? 'order.priorVersion' : 'plan.evidence.candidate')} <code>{step.candidateSha.slice(0, 8)}</code></span>
            {changedHead && <span className={amber}>{t('order.actual')} <code>{order.currentHeadSha!.slice(0, 8)}</code></span>}
            {step.mergedSha && <><GitMerge className="size-3" aria-hidden /><span>{t('plan.evidence.merge')} <code>{step.mergedSha.slice(0, 8)}</code></span></>}
          </span>}
          {!!order?.risks.length && <span className={'block ' + amber}>{t('order.home.risks', { n: order.risks.length })} · {order.risks[0]}</span>}
        </span>
        <ChevronRight aria-hidden className="mt-1 size-3.5 shrink-0 group-open/step:rotate-90" />
      </summary>
      <div className="space-y-2 rounded-lg bg-[var(--bg-app)]/60 p-3">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <code>{step.externalId}</code>
          {order && step.status !== 'retired' && <button type="button" className={soft} onClick={() => openTask(order.taskId)}>
            {t('plan.evidence.task')} #{order.taskNumber}<ArrowUpRight aria-hidden className="size-3" />
          </button>}
        </div>
        {!!step.dependsOn.length && <p className={small}>{t('order.predecessors')} · {step.dependsOn.join(', ')}</p>}
        {order && <>
          {order.execution && <p className="whitespace-pre-wrap text-[var(--text-primary)]">{order.execution.summary}</p>}
          <dl className="grid gap-x-2 gap-y-1 @[23rem]:grid-cols-[auto_minmax(0,1fr)]">
            <dt className={small}>{t('plan.evidence.input')}</dt><dd><code>{order.baseSha}</code></dd>
            {step.candidateSha && <><dt className={small}>{t('plan.evidence.candidate')}</dt><dd><code>{step.candidateSha}</code></dd></>}
            {changedHead && <><dt className={small}>{t('order.actual')}</dt><dd className={amber}><code>{order.currentHeadSha}</code></dd></>}
            {step.mergedSha && <><dt className={small}>{t('plan.evidence.merge')}</dt><dd><code>{step.mergedSha}</code></dd></>}
          </dl>
          <div className="space-y-2 border-t border-[var(--border-subtle)] pt-2">
            <h4 className={small}>{t('order.criteria')}</h4>
            {order.acceptance.map(c => {
              const measure = order.measurements?.find(m => m.criterionId === c.id);
              return <div key={c.id}>
                <p><span className={c.outcome === 'passed' ? green : amber}>{t(c.outcome === 'passed'
                  ? 'order.passed' : c.outcome === 'failed' ? 'order.failed' : 'order.unknown')}</span> · {c.description}</p>
                <p className={small}><code>{c.checkId}</code>{measure &&
                  <> · {measure.metric.key} · <span className="font-medium tabular-nums text-[var(--text-primary)]">
                    {measure.baseline ?? '—'} → {measure.candidate ?? '—'} {measure.metric.unit}
                  </span> · {measure.metric.comparison === 'at_most' ? '≤' : '≥'} {measure.metric.target}</>}</p>
              </div>;
            })}
          </div>
          {!!requirements.length && <div data-testid="evidence-requirements" className="space-y-2 border-t border-[var(--border-subtle)] pt-2">
            <h4 className={small}>{t('order.requirements')}</h4>
            {requirements.map(r => <div key={r.id} className="space-y-0.5">
              <p className="whitespace-pre-wrap text-[var(--text-primary)]">{r.text}</p>
              <p className={r.covered ? green : amber}>{t(r.covered ? 'plan.evidence.covered' : 'plan.evidence.missing')}
                {r.headSha && <> · {!r.covered && t('order.priorVersion') + ' '}<code title={r.headSha}>{r.headSha.slice(0, 8)}</code></>}
              </p>
              {r.covered && r.conclusion && <p className="whitespace-pre-wrap">{r.conclusion}</p>}
              {r.covered && r.evidence && <p className="whitespace-pre-wrap">{r.evidence}</p>}
            </div>)}
          </div>}
          <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
            <h4 className={small}>{t('order.review')}</h4>
            {votes?.map(v => <p key={v.member.paneId}>{v.member.name} · {currentOrderApproval(order, v)
              ? t('order.verdictApproved') : v.decision === 'approved' && changedHead ? t('plan.evidence.history')
              : v.decision === 'changes_requested' ? t('order.changesRequested') : v.decision === 'escalated'
              ? t('order.escalated') : t('order.unknown')}
              {v.headSha && <> · <code title={v.headSha}>{v.headSha.slice(0, 8)}</code></>}
              {v.summary && <> · {v.summary}</>}</p>)}
          </div>
          {!!order.artifacts.length && <div className="border-t border-[var(--border-subtle)] pt-2">
            <h4 className={small}>{t('order.artifacts')}</h4>
            {order.artifacts.map(file => <code key={file.path} className="block">{file.path}</code>)}
          </div>}
          {order.risks.slice(1).map((risk, i) => <p key={i} className={amber}>{risk}</p>)}
        </>}
      </div>
    </details>
  </li>;
}

export function PlanEvidenceDialog({ workspaceId, id, onClose, openTask }: {
  workspaceId: string; id: string; onClose: () => void; openTask: (taskId: string) => void;
}) {
  const { t, locale } = useI18n();
  const heading = useId();
  const body = useRef<HTMLDivElement>(null);
  const [version, setVersion] = useState(0);
  const [snapshot, setSnapshot] = useState<{ data: PlanEvidence; summary: Summary }>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(true);
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const off = apiClient.onConfigChange(() => { controller.abort(); setSnapshot(undefined); setError(true); setBusy(false); });
    const unsubscribe = wsClient.onEvent(event => {
      if ('workspaceId' in event && event.workspaceId === workspaceId &&
          (event.type === 'board:updated' || event.type === 'workspace:updated' ||
            event.type === 'delivery:updated' && event.topic === 'plans')) setChanged(true);
    });
    setBusy(true);
    setError(false);
    setChanged(false);
    void apiClient.getPlanEvidence(workspaceId, id, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      const summary = summarizePlanEvidence(data, workspaceId, id);
      if (!summary) throw new Error('PLAN_CHANGED');
      setSnapshot({ data, summary });
    }).catch(() => {
      if (!controller.signal.aborted) { setSnapshot(undefined); setError(true); }
    }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => { controller.abort(); unsubscribe(); off(); };
  }, [workspaceId, id, version]);
  const { summary, data } = snapshot ?? {};
  const current = !changed && summary?.complete && summary.target === 'aligned';
  const result = summary?.merged && data ? data.plan.expectedBaseSha : undefined;
  const refresh = () => { if (!busy) setVersion(v => v + 1); };
  const copyStyle = 'justify-center @max-[21rem]:px-1.5 @max-[21rem]:text-[0.6875rem] @max-[21rem]:[&>svg]:hidden';
  return createPortal(
    <ModalShell open testId="plan-evidence-dialog" ariaLabelledBy={heading} onClose={onClose} ariaBusy={busy}
      stopKeyPropagation initialFocusRef={body}
      backdropClassName="z-[85] flex items-center justify-center bg-black/55 p-2 backdrop-blur-xs md:p-4"
      panelClassName="@container flex max-h-full w-full max-w-[44rem] flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] text-xs text-[var(--text-secondary)] shadow-2xl">
      <header className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border-subtle)] px-3 py-2 @max-[21rem]:gap-0 @max-[21rem]:px-2 @max-[21rem]:py-1 [@media(max-height:28rem)]:py-0.5 @[26rem]:px-4">
        <h2 className="mr-auto min-w-0 text-sm font-semibold text-[var(--text-primary)] @max-[21rem]:text-[0.75rem]" id={heading}>{t('plan.evidence.title')}</h2>
        <button className={soft + ' @max-[21rem]:px-1.5'} type="button" aria-label={t('common.refresh')} title={t('common.refresh')}
          data-testid="evidence-refresh" aria-disabled={busy} onClick={refresh}>
          <RefreshCw className={'size-3.5 ' + (busy ? 'motion-safe:animate-spin' : '')} aria-hidden />
        </button>
        <button type="button" className={soft + ' @max-[21rem]:px-1.5'} title={t('common.close')} aria-label={t('common.close')} onClick={onClose}>
          <X className="size-4" aria-hidden />
        </button>
      </header>
      <div ref={body} tabIndex={0} role="region" aria-label={t('plan.evidence.title')}
        className="focus-ring-inset min-h-0 space-y-3 overflow-y-auto overscroll-contain p-3 leading-relaxed [overflow-wrap:anywhere] @max-[21rem]:space-y-2 @max-[21rem]:p-2 [@media(max-height:28rem)]:space-y-1 [@media(max-height:28rem)]:py-1 @[26rem]:p-5">
        {busy && !snapshot && <p role="status" className={small}>{t('common.loading')}</p>}
        {error && <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className={amber}>{t('plan.evidence.error')}</p>
          <button type="button" className={outline} onClick={refresh}>{t('order.home.retry')}</button>
        </div>}
        {data && summary && <>
          <h3 className="whitespace-pre-wrap text-[0.9375rem] font-semibold leading-snug text-[var(--text-primary)] @max-[21rem]:line-clamp-2 @max-[21rem]:text-[0.8125rem] [@media(max-height:28rem)]:line-clamp-1 [@media(max-height:28rem)]:text-[0.75rem]"
            title={data.plan.goal}>{data.plan.goal}</h3>
          {changed && <p role="status" className={amber}>{t('plan.evidence.changed')}</p>}
          <section className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-app)]/50 p-3 @max-[21rem]:space-y-1.5 @max-[21rem]:p-2 [@media(max-height:28rem)]:space-y-1 [@media(max-height:28rem)]:p-1.5">
            <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
              {current ? <Check className={'size-4 shrink-0 ' + green} aria-hidden /> : <CircleAlert className={'size-4 shrink-0 ' + amber} aria-hidden />}
              {t('plan.evidence.progress', { merged: summary.merged, total: summary.total })}
            </div>
            <p className={current ? green : amber} data-testid="plan-target-state">
              <code>{data.plan.targetBranch}</code> · {targetLabel(t, summary, data)}
            </p>
            {result && <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1"><span className={small}>{t(summary.complete ? 'plan.evidence.result' : 'plan.evidence.latest')}</span>
                <code className="block select-text text-[0.75rem] text-[var(--text-primary)]" data-testid="plan-result-sha">{result}</code>
              </span>
              <CopyButton size="xs" iconOnly text={result} disabled={busy || changed} label={t('plan.evidence.copySha')} data-testid="copy-plan-result" />
            </div>}
            {!!data.target.sha && data.target.sha !== result && <p className={small}>
              {t('plan.evidence.current')} · <code>{data.target.sha}</code>
            </p>}
          </section>
          <div className={'flex flex-wrap items-baseline justify-between gap-1 ' + small}>
            <code>{id}</code>
            <time dateTime={data.observedAt}>{t('plan.evidence.at', { time: new Date(data.observedAt).toLocaleString(locale) })}</time>
          </div>
          <ol className="divide-y divide-[var(--border-subtle)]">
            {data.plan.steps.map((step, i) => <EvidenceStep key={step.externalId} step={step}
              order={data.orders[i]} index={i} openTask={openTask} />)}
          </ol>
          <p className={small}>{t('plan.evidence.privacy')}</p>
        </>}
      </div>
      {data && summary && <footer className="flex shrink-0 justify-end gap-2 border-t border-[var(--border-subtle)] px-3 py-2 @max-[21rem]:grid @max-[21rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] @max-[21rem]:gap-1.5 @max-[21rem]:px-1.5 @max-[21rem]:py-1.5 [@media(max-height:28rem)]:py-1">
        <CopyButton className={copyStyle} variant="secondary" size="sm" title={t('plan.evidence.privacy')} label={t('plan.evidence.json')} text={JSON.stringify(data, null, 2)}
          disabled={busy || changed} resetSignal={version} data-testid="copy-plan-json" />
        <CopyButton className={copyStyle} variant="primary" size="sm" label={t('plan.evidence.copy')} text={brief(t, data, summary)}
          disabled={busy || changed} resetSignal={version} data-testid="copy-plan-summary" />
      </footer>}
    </ModalShell>, document.body);
}
