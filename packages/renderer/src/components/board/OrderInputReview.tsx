import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, GitCompareArrows } from 'lucide-react';
import { isOrderBasePreview, isRecord, type OrderBasePreview, type OrderReceipt } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { draftKey, readWindowDraft, useWindowDraft } from '../../store/windowDrafts';
import { nextClientRequestId } from '../../utils/clientRequestId';
import { amber, field, green, outline, primary, small, soft } from '../delivery/styles';
import type { useOrderReceipt } from './useOrderReceipt';

function Versions({ from, to }: { from: string; to: string }) {
  return <span className="inline-flex flex-wrap items-center gap-1.5 font-mono text-[var(--text-primary)] @max-[22rem]:gap-1 @max-[22rem]:text-[0.625rem]">
    <code title={from}>{from.slice(0, 8)}</code>
    <ArrowRight className="size-3.5" aria-hidden />
    <code title={to}>{to.slice(0, 8)}</code>
  </span>;
}

export function OrderBaseHistory({ receipt }: { receipt: OrderReceipt }) {
  const { t, locale } = useI18n();
  if (!receipt.baseChanges?.length) return null;
  return <section className="space-y-1.5" data-testid="input-history">
    <h5 className={small}>{t('order.input.history')}</h5>
    {receipt.baseChanges.map(change => <div key={change.requestId}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <Versions from={change.fromSha} to={change.toSha} />
        <time className={small} dateTime={change.at}>{new Date(change.at).toLocaleString(locale)}</time>
      </div>
      <p className="whitespace-pre-wrap">{change.reason}</p>
    </div>)}
  </section>;
}

export function OrderInputReview({ receipt, state }: {
  receipt: OrderReceipt;
  state: ReturnType<typeof useOrderReceipt>;
}) {
  const { t } = useI18n();
  const { workspaceId, externalId, taskId, attemptId, baseSha, pendingBaseSha } = receipt;
  const [choice, setChoice] = useState<{ target: string; requestId: string }>();
  const [preview, setPreview] = useState<OrderBasePreview>();
  const [failed, setFailed] = useState(false);
  const [checked, setChecked] = useState(false);
  const key = useAppStore(s => draftKey(s, 'order-input/' + taskId, workspaceId));
  const [reason, setReason] = useState(() => {
    const saved = readWindowDraft(key);
    return isRecord(saved) && saved.attemptId === attemptId && typeof saved.reason === 'string' && saved.reason.length <= 1000
      ? saved.reason : '';
  });
  const draft = useWindowDraft(key, useMemo(() => reason.trim() && !receipt.receivedAt && receipt.status !== 'retired'
    ? { attemptId, reason } : null, [attemptId, reason, receipt.receivedAt, receipt.status]));
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const { refresh, rejectedInput, saving, loading } = state;
  const stale = !!choice && (choice.target !== pendingBaseSha || choice.requestId === rejectedInput);
  useEffect(() => {
    setChecked(false);
    setPreview(undefined);
    setFailed(false);
    if (!choice || stale) return;
    const controller = new AbortController();
    void apiClient.getOrderInput(workspaceId, externalId, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (!isOrderBasePreview(result) || result.workspaceId !== workspaceId || result.externalId !== externalId ||
          result.taskId !== taskId || result.attemptId !== attemptId || result.targetBranch !== receipt.targetBranch ||
          result.fromSha !== baseSha || result.toSha !== choice.target) throw new Error('INPUT_CHANGED');
      setPreview(result);
    }).catch(() => {
      if (!controller.signal.aborted) { setFailed(true); refresh(); }
    });
    return () => controller.abort();
  }, [choice, stale, workspaceId, externalId, taskId, attemptId, baseSha, receipt.targetBranch, refresh]);

  useEffect(() => { if (choice) panel.current?.focus({ preventScroll: true }); }, [choice]);

  if (!pendingBaseSha) return null;
  const begin = () => {
    setChecked(false);
    setPreview(undefined);
    setChoice({ target: pendingBaseSha, requestId: nextClientRequestId('order') });
  };
  if (!choice) return <button type="button" className={outline} ref={trigger} data-testid="input-review"
    disabled={saving} onClick={begin}>
    <GitCompareArrows className="size-3.5" aria-hidden />{t('order.input.compare')}
  </button>;
  const eligible = preview?.result === 'compatible' && !stale && checked && reason.trim() && !saving && !loading;
  return <div ref={panel} tabIndex={-1} data-testid="input-panel" className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 @max-[22rem]:p-2 focus:outline-none">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h4 className="font-medium text-[var(--text-primary)]">{t('order.input.compare')}</h4>
      <Versions from={baseSha} to={pendingBaseSha} />
    </div>
    {stale || failed ? <p role="alert" className={amber}>{t(stale ? 'order.input.stale' : 'order.input.failed')}</p>
      : !preview ? <p role="status">{t('order.input.reading')}</p> : <>
        <p role="status" className={preview.result === 'compatible' ? green : amber}>{t(`order.input.${preview.result}`)}</p>
        {preview.result !== 'diverged' && <div className="space-y-1">
          <p className={small}>{t('order.input.count', { n: preview.changedFiles })}</p>
          <ul className="focus-ring-inset max-h-24 space-y-0.5 overflow-y-auto rounded-sm [overflow-wrap:anywhere]"
            data-testid="input-paths" tabIndex={0} aria-label={t('order.input.count', { n: preview.changedFiles })}>
            {preview.paths.map(path => <li key={path}><code>{path}</code></li>)}
          </ul>
          {preview.result === 'compatible' && preview.paths.length < preview.changedFiles &&
            <p className={small}>{t('order.input.limit', { n: preview.paths.length })}</p>}
        </div>}
        {preview.result === 'compatible' && <>
          <p>{t('order.input.scope')} <code className="[overflow-wrap:anywhere]">{receipt.allowedPaths.join(', ')}</code></p>
          <label className="block space-y-1">
            <span>{t('order.input.reason')}</span>
            <textarea className={field + ' resize-y'} data-testid="input-reason" rows={2} maxLength={1000}
              value={reason} onChange={e => setReason(e.target.value)} disabled={saving} />
          </label>
          {draft.volatileOnly && <p role="status" className={amber}>{t('board.draft.volatile')}</p>}
          <label className="flex cursor-pointer items-start gap-2">
            <input className="mt-1 size-3.5 shrink-0 accent-[var(--accent)]" type="checkbox" data-testid="input-ack"
              checked={checked} onChange={e => setChecked(e.target.checked)} disabled={saving || loading} />
            <span>{t('order.input.ack', { sha: pendingBaseSha.slice(0, 8) })}</span>
          </label>
        </>}
      </>}
    <div className="flex flex-wrap items-center justify-end gap-2">
      <button type="button" className={soft} disabled={saving} onClick={() => {
        setChoice(undefined);
        requestAnimationFrame(() => trigger.current?.focus());
      }}>{t('common.cancel')}</button>
      {stale || failed ? <button type="button" className={outline} disabled={saving}
        onClick={begin} data-testid="input-recheck">{t('order.input.recheck')}</button> :
        preview?.result === 'compatible' && <button type="button" className={primary} disabled={!eligible} data-testid="input-confirm"
          onClick={() => {
            if (!eligible) return;
            setChecked(false);
            void state.manage({ action: 'confirm-base', attemptId, requestId: choice.requestId, confirmHumanApproval: true,
              fromSha: baseSha, toSha: choice.target, reason: reason.trim() });
          }}>{t('order.input.confirm')}</button>}
    </div>
  </div>;
}
