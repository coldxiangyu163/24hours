import { useEffect, useId, useMemo, useState } from 'react';
import { ArrowRight, Check, ChevronRight, Circle, CircleAlert, FileCode2, GitBranch, RefreshCw, RotateCcw, ShieldCheck } from 'lucide-react';
import { canReceiveTaskPrompt, fullOrderSha, isRecord, type OrderMeasurement, type OrderReceipt, type PaneConfig, type Task } from '@24hours/shared';
import { EN_MESSAGES, useI18n, type TranslationKey } from '../../i18n';
import { draftKey, readWindowDraft, useWindowDraft } from '../../store/windowDrafts';
import { useAppStore } from '../../store/appStore';
import { CopyButton } from '../common/CopyButton';
import { OrderInputReview, OrderBaseHistory } from './OrderInputReview';
import { OrderDecisionForm } from './OrderDecisionForm';
import { useOrderReceipt } from './useOrderReceipt';

const button = 'focus-ring inline-flex min-h-8 max-w-full items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors disabled:cursor-wait disabled:opacity-55 pointer-coarse:min-h-10';
const primary = button + ' bg-[var(--accent)] text-white shadow-[var(--shadow-accent-btn)] hover:brightness-110';
const secondary = button + ' border border-[var(--border-default)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]';
const link = button + ' text-[var(--accent-fg)] hover:bg-[var(--accent-soft)]';
const green = 'text-emerald-700 dark:text-emerald-300';
const amber = 'text-amber-800 dark:text-amber-300';
const quiet = 'text-[var(--text-muted)]';
const caption = 'text-[0.6875rem] font-medium text-[var(--text-muted)]';
const row = 'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1';
const field = 'focus-ring block w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2.5 py-2 text-[0.8125rem] text-[var(--text-primary)]';
type Props = { task: Task; externalId: string; panes: readonly PaneConfig[]; onChanges: () => void; onFeedback: () => void; onPane?: (id: string) => void; visiblePaneLinks: readonly string[] };
type ReceiptState = ReturnType<typeof useOrderReceipt>;
type Translate = ReturnType<typeof useI18n>['t'];

export function orderNext(t: Translate, receipt: Pick<OrderReceipt, 'next' | 'blockers' | 'waitingFor'>) {
  if (receipt.waitingFor) return t(`order.wait.${receipt.waitingFor.reason}`, { name: receipt.waitingFor.name });
  if (receipt.next === 'start_when_available' && !receipt.blockers.length) return t('order.next.readyToStart');
  const blocker = receipt.blockers.map(b => 'order.blocker.' + b).find(key => Object.hasOwn(EN_MESSAGES, key));
  const key = blocker ?? 'order.next.' + receipt.next;
  return t(Object.hasOwn(EN_MESSAGES, key) ? key as TranslationKey : 'order.next.resolve_blocker');
}

function Progress({ value }: { value: OrderReceipt }) {
  const { t } = useI18n();
  const compact = ['order.step.ack', 'order.step.code', 'order.step.accept', 'order.step.merge'] as const;
  const stages = [
    [!!value.receivedAt, 'order.received', 'order.receive'],
    [!!value.execution, 'order.completed', 'order.complete'],
    [value.accepted, 'order.approved', 'order.approve'],
    [value.merged, 'order.integrated', 'order.integrate'],
  ] as const;
  return (
    <ol className="grid grid-cols-2 gap-x-1.5 gap-y-2 @[17rem]:grid-cols-4" aria-label={t('order.steps')} data-testid="order-progress">
      {stages.map(([done, label, pending], index) => (
        <li key={label} data-complete={done} className={done ? 'text-[var(--text-primary)]' : quiet}>
          <div className={'mb-2 h-1 rounded-full ' + (done ? 'bg-emerald-600 dark:bg-emerald-400' : 'bg-[var(--border-default)]')} />
          <div className="flex items-center gap-1 text-[0.6875rem] font-medium @[25rem]:text-xs">
            {done ? <Check aria-hidden className={'size-3 shrink-0 ' + green} /> : <Circle aria-hidden className="size-2.5 shrink-0" />}
            <span className="sr-only @[26rem]:not-sr-only">{t(done ? label : pending)}</span>
            <span aria-hidden className="@[26rem]:hidden">{t(compact[index]!)}</span>
          </div>
        </li>
      ))}
    </ol>
  );
}

function OrderActions({ state, receipt, panes, onChanges, onFeedback, onPane }: Pick<Props, 'panes' | 'onChanges' | 'onFeedback' | 'onPane'> & {
  state: ReceiptState; receipt: OrderReceipt;
}) {
  const { t } = useI18n();
  const { attemptId, owner, actions } = receipt;
  const key = useAppStore(s => draftKey(s, 'order-repair/' + receipt.taskId, receipt.workspaceId));
  const [saved] = useState(() => {
    const value = readWindowDraft(key);
    if (isRecord(value) && value.attemptId === attemptId && typeof value.reason === 'string' &&
        value.reason.length <= 1000 && typeof value.id === 'string' && typeof value.adapterId === 'string') {
      return { reason: value.reason, id: value.id, adapterId: value.adapterId,
        head: fullOrderSha(value.head) ? value.head : undefined };
    }
  });
  const [form, setForm] = useState<'retry' | 'start' | { handoffId: string; name: string } | undefined>(saved ? 'retry' : undefined);
  const [head, setHead] = useState(saved?.head ?? receipt.currentHeadSha);
  const changed = form === 'retry' && head !== receipt.currentHeadSha;
  const [reason, setReason] = useState(saved?.reason ?? '');
  const [selected, setSelected] = useState<Pick<PaneConfig, 'id' | 'adapterId'> | undefined>(saved);
  const snapshot = useMemo(() => form === 'retry' && reason.trim() && !receipt.merged
    ? { reason, attemptId, head, id: selected?.id ?? owner.paneId, adapterId: selected?.adapterId ?? owner.adapterId } : null,
  [form, reason, attemptId, head, owner, selected, receipt.merged]);
  const draft = useWindowDraft(key, snapshot);
  const devs = panes.filter(p => p.role === 'dev' && p.permissionScope !== 'read-only' && canReceiveTaskPrompt(p));
  const current = devs.find(p => p.id === (selected?.id ?? owner.paneId) && p.adapterId === (selected?.adapterId ?? owner.adapterId));
  const missing = (receipt.synthesis ? [...receipt.reviewers, receipt.synthesis] : receipt.reviewers).filter(v => v.canRedeliver && v.delivery.id);
  const disabled = state.loading || state.saving || changed;
  const maySend = typeof form === 'object' ? missing.some(v => v.delivery.id === form.handoffId) : form && actions.includes(form);
  useEffect(() => {
    if (form === 'start' && !maySend) setForm(undefined);
  }, [form, maySend]);
  if (form && maySend) return (
    <form data-testid="order-action-form" className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)]/40 p-3"
      onSubmit={event => {
        event.preventDefault();
        if (disabled || (form === 'retry' && (!reason.trim() || !current))) return;
        void state.manage(typeof form === 'object' ? { action: 'retry-review', attemptId, handoffId: form.handoffId } :
          form === 'retry' ? { action: form, attemptId, developerPaneId: current!.id, reason: reason.trim(),
            ...(head ? { expectedHeadSha: head } : {}) } : { action: form, attemptId });
      }}>
      {form === 'retry' ? <>
        {head && <p className={caption}>{t('order.checkout')} · <code title={head}>{head.slice(0, 8)}</code></p>}
        {changed && <div role="alert" className={amber}>
          {t('order.reviewCheckout')}
          <button type="button" onClick={onChanges} className={link}>{t('order.changes')}</button>
          {receipt.currentHeadSha && <button type="button" data-testid="order-use-head" className={secondary}
            onClick={() => setHead(receipt.currentHeadSha)}>
            {t('order.useHead', { sha: receipt.currentHeadSha.slice(0, 8) })}
          </button>}
        </div>}
        <label className="block space-y-1">
          <span className={caption}>{t('order.choose')}</span>
          <select data-testid="order-owner" className={field} value={current?.id ?? ''} disabled={state.saving}
            onChange={e => setSelected(devs.find(p => p.id === e.currentTarget.value))}>
            {!current && <option value="" disabled>{t('order.choose')}</option>}
            {devs.map(dev => <option key={dev.id} value={dev.id}>
              {dev.name} · {dev.adapterId}{devs.some(p => p.id !== dev.id && p.name === dev.name) ? ' · ' + dev.id : ''}
            </option>)}
          </select>
        </label>
        <label className="block space-y-1">
          <span className={caption}>{t('order.reason')}</span>
          <textarea className={field} autoFocus required rows={2} maxLength={1000} disabled={state.saving}
            data-testid="order-reason" value={reason} onChange={e => setReason(e.target.value)} />
        </label>
      </> : <p>{typeof form === 'object' ? t('order.confirmReview', { name: form.name }) : t('order.start') + ' · ' + owner.name}</p>}
      {draft.volatileOnly && <p role="status" className={amber}>{t('board.draft.volatile')}</p>}
      <div className={row + ' justify-end'}>
        <button type="button" className={secondary} disabled={state.saving} onClick={() => { setForm(undefined); setSelected(undefined); setReason(''); draft.clear(); }}>{t('common.cancel')}</button>
        <button className={primary} type="submit" data-testid="order-confirm" disabled={disabled || (form === 'retry' && (!current || !reason.trim()))}>
          {t(state.saving ? 'common.loading' : 'order.send')}
        </button>
      </div>
    </form>
  );
  if (!(receipt.waitingFor && onPane) && !actions.length && !missing.length && (receipt.merged || !receipt.candidateSha)) return null;
  return (
    <div className={row}>
      {receipt.waitingFor && onPane && <button type="button" className={secondary} data-testid="order-open-terminal"
        onClick={() => onPane(receipt.waitingFor!.paneId)}>
        {t('board.drawer.openTerminal', { name: receipt.waitingFor.name })}
      </button>}
      {actions.map(action => <button key={action} type="button" data-testid={'order-' + action} className={primary}
        disabled={disabled} onClick={() => { setHead(receipt.currentHeadSha); setForm(action); }}>
        {action === 'retry' && <RotateCcw aria-hidden className="size-3.5" />}
        {t(action === 'retry' ? 'order.repair' : 'order.start')}
      </button>)}
      {missing.map(v => <button type="button" className={secondary} disabled={disabled} key={v.member.paneId}
        data-testid={'order-retry-' + v.member.paneId} onClick={() => setForm({ handoffId: v.delivery.id!, name: v.member.name })}>
        {t('order.redeliver', { name: v.member.name })}
      </button>)}
      {receipt.next === 'resolve_requirements' && <button type="button" className={secondary} onClick={onFeedback}>{t('order.requirements')}</button>}
      {receipt.candidateSha && !receipt.merged && <button type="button" data-testid="order-changes"
        className={receipt.accepted && !disabled ? primary : link} onClick={onChanges}>
        {t(receipt.accepted && !disabled ? 'order.gate' : 'order.changes')}<ArrowRight aria-hidden className="size-3.5" />
      </button>}
    </div>
  );
}

function Measurement({ data }: { data: OrderMeasurement }) {
  const { t, locale } = useI18n();
  const { metric, baseline, candidate } = data;
  const number = (value: number) => value.toLocaleString(locale, { maximumSignificantDigits: 15 });
  const scale = Math.max(Math.abs(baseline ?? 0), Math.abs(candidate ?? 0), Math.abs(metric.target));
  const bars = scale > 0 && (baseline ?? -1) >= 0 && (candidate === undefined || candidate >= 0);
  const values = [
    { label: t('order.metric.before'), value: baseline, sha: data.baseSha },
    { label: t('order.metric.after'), value: candidate, sha: data.candidateSha },
  ];
  return <div className="mt-2 space-y-1.5 rounded-md bg-[var(--bg-elevated)]/50 px-3 py-2.5 text-[0.6875rem] tabular-nums" data-testid="order-metric">
    <div className={row + ' justify-between'}>
      <code>{metric.key}</code>
      <span>{t('order.metric.goal')} {metric.comparison === 'at_most' ? '≤' : '≥'} {number(metric.target)} {metric.unit}</span>
    </div>
    {values.map(({ label, value, sha }, index) => <div className="flex items-center gap-2" key={label}>
      <span className="w-[34%] shrink-0 @[24rem]:w-40">{label} {sha && <code title={sha} className={quiet}>{sha.slice(0, 8)}</code>}</span>
      {bars && <div aria-hidden className="h-1.5 min-w-0 flex-1 overflow-hidden rounded bg-[var(--border-subtle)]">
        {value !== undefined && <div className={`h-full rounded ${index ? 'bg-[var(--accent-fg)]' : 'bg-[var(--text-muted)]'}`}
          style={{ width: (100 * (value / scale)) + '%' }} />}
      </div>}
      <span className="ml-auto max-w-[44%] text-right font-medium text-[var(--text-primary)]">{value === undefined ? t('order.unknown') : number(value) + ' ' + metric.unit}</span>
    </div>)}
  </div>;
}

function Evidence({ receipt }: { receipt: OrderReceipt }) {
  const { t } = useI18n();
  const passed = receipt.acceptance.filter(item => item.outcome === 'passed').length;
  const earlier = !receipt.merged && !!receipt.candidateSha && receipt.candidateSha !== receipt.currentHeadSha;
  const reviews = receipt.reviewers.filter(v => v.decision === 'approved' && v.headSha === receipt.candidateSha).length;
  const details = 'group flex cursor-pointer list-none items-center gap-1.5 rounded py-2.5 font-medium text-[var(--text-secondary)] focus-visible:outline-2 focus-visible:outline-[var(--accent-fg)]';
  return (
    <div className="divide-y divide-[var(--border-subtle)]">
      <section className="space-y-2 pb-3">
        <h4 className={row + ' font-medium text-[var(--text-primary)]'}>
          <ShieldCheck aria-hidden className="size-4 text-[var(--text-muted)]" />{t('order.criteria')}
          <span className={'ml-auto tabular-nums ' + quiet}>{passed}/{receipt.acceptance.length}</span>
        </h4>
        {receipt.acceptance.map(c => <div key={c.id}>
          <div className="flex items-start gap-2">
          <span className={'mt-0.5 shrink-0 text-[0.6875rem] font-medium ' + (c.outcome === 'passed' ? green : c.outcome === 'failed' ? amber : quiet)}>
            {t(`order.${c.outcome}`)}
          </span>
          <div className="min-w-0 flex-1">{c.description}</div>
          <code className={'max-w-[30%] truncate text-[0.6875rem] ' + quiet} title={c.checkId}>{c.checkId}</code>
          </div>
          {receipt.measurements?.filter(m => m.criterionId === c.id).map(m => <Measurement key={m.criterionId} data={m} />)}
        </div>)}
      </section>
      <section className="space-y-2.5 py-3">
        <h4 className={row + ' font-medium text-[var(--text-primary)]'}>
          {t('order.review')}{earlier && <span className={amber}>{t('order.priorVersion')}</span>}<span className={'ml-auto tabular-nums ' + quiet}>{reviews}/{receipt.reviewers.length}</span>
        </h4>
        {(receipt.synthesis ? [...receipt.reviewers, receipt.synthesis] : receipt.reviewers).map(v => <div key={v.member.paneId} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5">
          {receipt.synthesis === v && <h4 className="col-span-full mb-1 border-t border-[var(--border-subtle)] pt-3 font-medium text-[var(--text-primary)]">{t('order.synthesis')}</h4>}
          <div className={row}><span className="font-medium">{v.member.name}</span>
            <span className={earlier ? quiet : v.decision === 'approved' ? green : v.decision ? amber : quiet}>
              {t(v.decision === 'approved' ? 'order.verdictApproved' : v.decision === 'changes_requested' ? 'order.changesRequested' :
                v.decision === 'escalated' ? 'order.escalated' : `order.delivery.${v.delivery.status}`)}
            </span>
          </div>
          {v.headSha && <code title={v.headSha} className={'text-[0.6875rem] ' + quiet}>{v.headSha.slice(0, 8)}</code>}
          {v.summary && <p className="col-span-full whitespace-pre-wrap">{v.summary}</p>}
        </div>)}
      </section>
      <details className="group/scope">
        <summary className={details}>
          <ChevronRight aria-hidden className="size-3.5 shrink-0 group-open/scope:rotate-90" />{t('order.details')}
          <span className={'ml-auto tabular-nums ' + quiet}>{receipt.artifacts.length}</span>
        </summary>
        <div className="space-y-2 pb-3">
          {!!receipt.appliedRules?.length && <div>
            <p className={caption}>{t('order.memory.applied')}</p>
            {receipt.appliedRules.map(rule => <p key={rule.id}>
              <code title={rule.confirmedSha} className={quiet}>{rule.confirmedSha.slice(0, 8)}</code> · {rule.text}
            </p>)}
          </div>}
          <p className={caption}>{t('order.metric.version')} <code>{receipt.baseSha}</code></p>
          <OrderBaseHistory receipt={receipt} />
          {receipt.measurements?.map(m => <div key={m.criterionId}>
            <p className={caption}>{t('order.metric.controls')} · {m.metric.key}</p>
            {m.tests.map(f => <div key={f.path} className={row}><code>{f.path}</code><code className={'ml-auto ' + quiet} title={f.blob}>{f.blob.slice(0, 8)}</code></div>)}
          </div>)}
          <div><p className={caption}>{t('order.files')}</p>{receipt.allowedPaths.map(path => <code key={path} className="block">{path}</code>)}</div>
          {!!receipt.artifacts.length && <div><p className={caption}>{t('order.artifacts')}</p>
            {receipt.artifacts.map(f => <div className={row} key={f.path}>
              <FileCode2 aria-hidden className="size-3.5 shrink-0"/><code>{f.path}</code>
              {f.blob && <code title={f.blob} className={'ml-auto ' + quiet}>{f.blob.slice(0, 8)}</code>}
            </div>)}
          </div>}
        </div>
      </details>
      {!!receipt.decisions?.length && <section className="space-y-2 py-3">
        <h4 className="font-medium text-[var(--text-primary)]">{t('order.decision.title')}</h4>
        {receipt.decisions.map(d => <div key={d.requestId}>
          <p className={caption}>{t(`order.decision.${d.decision}`)} · <code title={d.expectedHeadSha}>{d.expectedHeadSha.slice(0, 8)}</code></p>
          <p>{d.reason}</p>
        </div>)}
      </section>}
      {!!receipt.history.length && <details className="group/attempts">
        <summary className={details}>
          <ChevronRight aria-hidden className="size-3.5 shrink-0 group-open/attempts:rotate-90" />{t('order.previous')}
          <span className={'ml-auto tabular-nums ' + quiet}>{receipt.history.length}</span>
        </summary>
        {receipt.history.map(h => <div className="space-y-1 pb-3" key={h.attemptId}>
          <p className={caption}>{t('order.history', { number: h.attempt, owner: h.owner })}{h.headSha && ' · ' + h.headSha.slice(0, 8)}</p>
          {h.verification?.steps.filter(s => !s.passed).map(s => <p key={s.id} className={amber}>{t('order.failedCheck', { name: s.name })}</p>)}
          {(h.synthesis ? [...h.reviewers, h.synthesis] : h.reviewers).filter(v => v.summary && v.decision !== 'approved').map(v => <p key={v.member.paneId}>{v.member.name} · {v.summary}</p>)}
          <p>{h.reason}</p>
        </div>)}
      </details>}
    </div>
  );
}

export function OrderPanel({ task, externalId, panes, onChanges, onFeedback, onPane, visiblePaneLinks }: Props) {
  const { t, locale } = useI18n();
  const title = useId();
  const state = useOrderReceipt(task.workspaceId, task.id, externalId);
  const { receipt, loading, error } = state;
  const waiting = state.saving || loading;
  const positive = receipt?.accepted && !waiting;
  // Keep the last non-passing result in place during background reads. Removing
  // the guidance moves the next control away from a click already in progress.
  const replaceStatus = waiting && (state.saving || receipt?.accepted);
  const issue = receipt && (receipt.waitingFor || ['blocked', 'unknown', 'rework'].includes(receipt.status));
  const when = receipt?.observedAt && new Date(receipt.observedAt);
  const time = when && Number.isFinite(when.getTime()) ? when.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) : '';
  return (
    <section aria-labelledby={title} className="@container space-y-4 text-xs leading-relaxed text-[var(--text-secondary)]" data-testid="order-panel">
      <header className="space-y-1.5">
        <div className={row}>
          <code className="w-full min-w-0 break-all text-[0.6875rem] text-[var(--text-secondary)] @[20rem]:w-auto @[20rem]:flex-1" title={externalId}>{externalId}</code>
          {receipt && <CopyButton text={JSON.stringify(receipt, null, 2)} label={t('order.copy')} size="xs"
            disabled={waiting} data-testid="order-copy" />}
          <button type="button" className={'focus-ring inline-flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-[var(--bg-hover)] pointer-coarse:size-10 ' + quiet}
            disabled={waiting} data-testid="order-refresh" title={t('order.refresh')} aria-label={t('order.refresh')} onClick={state.refresh}>
            <RefreshCw aria-hidden className={'size-3.5 ' + (waiting ? 'motion-safe:animate-spin' : '')} />
          </button>
        </div>
        <h3 id={title} className="whitespace-pre-wrap text-[1.0625rem] font-semibold leading-snug text-[var(--text-primary)]">
          {receipt?.goal ?? task.title}
        </h3>
        {receipt?.plan && <div className="space-y-1 text-xs text-[var(--text-secondary)]" data-testid="order-plan">
          <p>{t('order.planGoal')} · {receipt.plan.goal} <code className={caption}>{receipt.plan.externalId}</code></p>
          {!!receipt.plan.dependsOn.length && <p className={quiet}>{t('order.predecessors')} · {receipt.plan.dependsOn.join(', ')}</p>}
        </div>}
        {receipt && <div className={row + ' ' + quiet}>
          <span>{t('order.owner')} <strong className="font-medium text-[var(--text-secondary)]">{receipt.owner.name}</strong></span>
          <span aria-hidden>·</span><span>{t('order.attempt', { number: receipt.attempt, limit: receipt.maxAttempts })}</span>
          {time && <time className="ml-auto tabular-nums" dateTime={receipt.observedAt}>{t('order.checked', { time })}</time>}
        </div>}
      </header>
      {error && <p role="alert" className={amber}>{t(state.uncertain ? 'order.lost' : 'order.error')}</p>}
      {!error && state.uncertain && <p role="alert" className={amber}>{t('order.uncertain')}</p>}
      {!error && state.recovered && <p role="status" className={green} data-testid="order-recovered">{t('order.recovered')}</p>}
      {!receipt && loading && <p role="status">{t('order.fetch')}</p>}
      {receipt && <div className="space-y-4" data-testid="order-receipt" aria-busy={waiting}>
        <div className="space-y-3 rounded-xl border border-[var(--border-default)] bg-[var(--bg-elevated)]/40 p-3 @[24rem]:p-3.5">
          <div className={row}>
            <span role="status" data-testid="order-status" className={'text-[0.8125rem] font-semibold ' +
              (positive ? green : issue ? amber : 'text-[var(--text-primary)]')}>{replaceStatus ? t('order.fetch') :
                receipt.waitingFor ? t(receipt.waitingFor.reason === 'stopped' ? 'order.wait.title' : 'order.wait.inspect') : t(`order.status.${receipt.status}`)}</span>
            <div className={row + ' ml-auto text-[0.6875rem]'}>
              {receipt.candidateSha && <>
                <code title={receipt.candidateSha} className="font-medium text-[var(--text-primary)]">{receipt.candidateSha.slice(0, 8)}</code>
                <ArrowRight className="size-3 shrink-0" aria-hidden />
              </>}
              <span className="inline-flex min-w-0 items-center gap-1">
                <GitBranch className="size-3 shrink-0" aria-hidden /><code className="truncate" title={receipt.baseSha}>{receipt.targetBranch}</code>
              </span>
            </div>
          </div>
          <Progress value={receipt} />
          {receipt.execution && <p className="whitespace-pre-wrap text-[0.8125rem] text-[var(--text-primary)]">{receipt.execution.summary}</p>}
          {receipt.currentHeadSha && receipt.candidateSha && receipt.currentHeadSha !== receipt.candidateSha &&
            <p className={amber}>{t('order.actual')} <code title={receipt.currentHeadSha}>{receipt.currentHeadSha.slice(0, 8)}</code></p>}
          {!!receipt.scopeViolations?.length && <p className={amber}>{t('order.scope')} · {receipt.scopeViolations.join(', ')}</p>}
          <p data-testid="order-next" className={replaceStatus ? 'invisible' : undefined}>
            {receipt.baseChanges?.length && receipt.actions.includes('start')
              ? t('order.input.ready', { sha: receipt.baseSha.slice(0, 8) }) : orderNext(t, receipt)}
          </p>
          <OrderInputReview key={'input-' + receipt.attemptId} receipt={receipt} state={state} />
          <OrderDecisionForm receipt={receipt} panes={panes} state={state} key={'decision-' + receipt.attemptId} />
          <OrderActions key={receipt.attemptId} state={state} receipt={receipt} panes={panes} onChanges={onChanges} onFeedback={onFeedback}
            onPane={receipt.waitingFor && visiblePaneLinks.includes(receipt.waitingFor.paneId) ? undefined : onPane} />
        </div>
        {!!receipt.risks.length && <section className="flex items-start gap-2" data-testid="order-risks">
          <CircleAlert className={'mt-0.5 size-4 shrink-0 ' + amber} aria-hidden />
          <div className="min-w-0">
            <h4 className={'font-medium ' + amber}>{t('order.risks')}</h4>
            <ul>{receipt.risks.map((r, i) => <li className="whitespace-pre-wrap" key={i}>{r}</li>)}</ul>
          </div>
        </section>}
        <Evidence receipt={receipt} />
      </div>}
    </section>
  );
}
