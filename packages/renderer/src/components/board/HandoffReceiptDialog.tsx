import { useEffect, useId, useRef, useState } from 'react';
import { ClipboardCheck, X } from 'lucide-react';
import type { HandoffEvent } from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { applyReceiptUpdate, isDisplayedWorkspace, newerHandoff, syncState } from '../../store/syncRuntime';
import { formatExactTimestamp, getHandoffKindLabel } from '../../utils/format';
import { ModalShell } from '../common/ModalShell';

export function HandoffReceiptDialog({ workspaceId, taskId, id, onClose }: {
  workspaceId: string;
  taskId: string;
  id: string;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const [receipt, setReceipt] = useState<HandoffEvent>();
  const [error, setError] = useState<'receiptUnknown' | 'receiptChanged' | 'receiptUnavailable'>();
  const [request, reload] = useState(0);
  const [saving, setSaving] = useState(false);
  const close = useRef<HTMLButtonElement>(null);
  const title = useId();
  const session = useRef<AbortController | null>(null);
  const live = useAppStore(s => s.handoffs.find(h => h.id === id && h.workspaceId === workspaceId));
  const updates = useAppStore(s => s.receiptUpdates);
  const item = receipt && applyReceiptUpdate(live ? newerHandoff(receipt, live) : receipt, updates);
  const panes = useAppStore(s => s.activeWorkspace?.panes);
  const recipient = panes?.find(p => p.id === item?.toPaneId);

  useEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    const target = syncState.workspaceTargetSeq;
    setReceipt(undefined);
    setError(undefined);
    apiClient.getHandoff(workspaceId, id, controller.signal).then(({ handoff }) => {
      if (controller.signal.aborted || target !== syncState.workspaceTargetSeq) return;
      if (handoff.taskId !== taskId || handoff.deliveryStatus !== 'unconfirmed' ||
          handoff.deliveryVersion === undefined) setError('receiptChanged');
      else setReceipt(handoff);
    }, () => {
      if (!controller.signal.aborted) setError('receiptUnavailable');
    });
    return () => controller.abort();
  }, [workspaceId, taskId, id, request]);

  const toggle = async () => {
    if (!item || item.deliveryVersion === undefined || item.deliveryStatus !== 'unconfirmed' || saving || error) return;
    const signal = session.current?.signal;
    const target = syncState.workspaceTargetSeq;
    const active = () => !signal?.aborted && target === syncState.workspaceTargetSeq &&
      isDisplayedWorkspace(useAppStore.getState(), workspaceId) && useAppStore.getState().activeWorkspaceId === workspaceId;
    if (!active()) return;
    const checked = !item.deliveryCheckedAt;
    const expectedVersion = item.deliveryVersion;
    setSaving(true);
    try {
      const { handoff } = await apiClient.checkHandoff(workspaceId, id, {
        taskId, expectedVersion, checked,
      }).catch(reason => {
        if (!active() || (reason instanceof ApiClientError && reason.status < 500)) throw reason;
        // A lost response must not issue a second write, especially after an undo.
        return apiClient.getHandoff(workspaceId, id, signal);
      });
      if (!active()) return;
      if (handoff.taskId !== taskId || handoff.deliveryStatus !== 'unconfirmed' ||
          handoff.deliveryVersion !== expectedVersion + 1 || Boolean(handoff.deliveryCheckedAt) !== checked) {
        setError('receiptChanged');
        return;
      }
      setReceipt(handoff);
      useAppStore.getState().handleWsEvent({ type: 'handoff:created', workspaceId, handoff, ts: new Date().toISOString() });
      close.current?.focus({ preventScroll: true });
    } catch (reason) {
      if (active()) setError(reason instanceof ApiClientError && reason.status === 409 ? 'receiptChanged' : 'receiptUnknown');
    } finally {
      if (!signal?.aborted) setSaving(false);
    }
  };

  const problem = error ?? (item && item.deliveryStatus !== 'unconfirmed' ? 'receiptChanged' : undefined);
  const checkedAt = item?.deliveryCheckedAt;
  const button = 'focus-ring shrink-0 min-h-8 rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-60 pointer-coarse:min-h-[44px]';
  return (
    <ModalShell open testId="handoff-receipt" onClose={onClose} closeDisabled={saving}
      initialFocusRef={close} ariaLabelledBy={title} stopKeyPropagation
      backdropClassName="z-[90] flex items-center justify-center bg-black/50 p-2 backdrop-blur-xs"
      panelClassName="flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl">
      <header className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-4 py-1.5">
        <ClipboardCheck className="size-4 text-[var(--accent-fg)]" aria-hidden />
        <h2 id={title} className="flex-1 text-sm font-semibold">{t('recovery.receiptTitle')}</h2>
        <button type="button" ref={close} onClick={() => { if (!saving) onClose(); }} aria-disabled={saving} data-testid="receipt-close"
          aria-label={t('common.close')} className="focus-ring inline-flex size-8 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] pointer-coarse:size-[44px]">
          <X className="size-4" />
        </button>
      </header>
      <div className="min-h-0 space-y-3 overflow-auto overscroll-contain px-4 py-3 text-xs leading-relaxed [overflow-wrap:anywhere]">
        {problem ? <p role="alert">{t(`recovery.${problem}`)}</p> : item ? <>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <p className="font-medium">
              {recipient?.name ?? item.toPaneId}
              {recipient && panes?.some(p => p !== recipient && p.name === recipient.name) && ' · ' + recipient.id.slice(-6)}
              {' · '}{getHandoffKindLabel(item.kind, locale)}
            </p>
            <time className="text-[var(--text-muted)]" dateTime={item.createdAt}>{formatExactTimestamp(item.createdAt, locale)}</time>
          </div>
          <div className="whitespace-pre-wrap rounded-md bg-[var(--bg-app)] px-3 py-2 text-[var(--text-secondary)]">{item.message}</div>
          <details className="text-[var(--text-muted)]">
            <summary className="focus-ring cursor-pointer rounded-sm">{t('recovery.receiptDetails')}</summary>
            <p className="mt-1 font-mono-code">{id} · {item.toPaneId}</p>
            <p>{item.deliveryError ?? item.error}</p>
          </details>
          <div className="text-[var(--text-secondary)]">
            {checkedAt && <p className="font-medium text-[var(--text-primary)]">{t('recovery.receiptCheckedAt', { time: formatExactTimestamp(checkedAt, locale) })}</p>}
            {t(checkedAt ? 'recovery.receiptUndoHint' : 'recovery.receiptHint')}
          </div>
        </> : <p role="status">{t('common.loading')}</p>}
      </div>
      {(item || problem) && <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-4 py-2 text-xs">
        {problem ? <button type="button" className={button + ' bg-[var(--accent)] text-white'} onClick={() => reload(n => n + 1)}>
          {t('recovery.receiptReload')}
        </button> : <>
          <p role="status" className="mr-auto min-w-0 text-[0.6875rem] font-medium leading-snug text-amber-800 dark:text-amber-300">
            {t(checkedAt ? 'recovery.checked' : 'inbox.uncertain')}
          </p>
          <button type="button" data-testid="receipt-check" disabled={saving} onClick={event => {
            if (event.detail <= 1) void toggle();
          }} className={button + (checkedAt ? ' border border-[var(--border-default)] hover:bg-[var(--bg-hover)]' : ' bg-[var(--accent)] text-white hover:brightness-110')}>
            {t(saving ? 'common.loading' : checkedAt ? 'recovery.receiptUndo' : 'recovery.receiptCheck')}
          </button>
        </>}
      </footer>}
    </ModalShell>
  );
}
