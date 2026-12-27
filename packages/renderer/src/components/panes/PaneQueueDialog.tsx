import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ListOrdered, RefreshCw, Search, X } from 'lucide-react';
import { isPendingDelivery, isWithdrawn, type PaneConfig, type WsServerEvent } from '@24hours/shared';
import { ApiClientError, apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { syncState } from '../../store/syncRuntime';
import { formatExactTimestamp, formatRelativeTime, getHandoffDeliveryLabel, getHandoffKindLabel, getRoleLabel } from '../../utils/format';
import { ModalShell } from '../common/ModalShell';
import { useLiveReport } from '../common/useLiveReport';

type Outcome = 'done' | 'gone' | 'unknown';

function FullMessage({ workspaceId, id }: { workspaceId: string; id: string }) {
  const { t } = useI18n();
  const [message, setMessage] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    apiClient.getHandoff(workspaceId, id, controller.signal).then(({ handoff }) => {
      if (!controller.signal.aborted) setMessage(handoff.message);
    }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [workspaceId, id]);
  return <div className="max-h-44 overflow-auto whitespace-pre-wrap rounded-md bg-[var(--bg-app)] p-2 leading-relaxed">
    {message ?? t(failed ? 'queue.messageUnavailable' : 'common.loading')}
  </div>;
}

export default function PaneQueueDialog({ pane, handoffId, onClose }: {
  pane: PaneConfig;
  handoffId?: string;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const { workspaceId, id: paneId } = pane;
  const tasks = useAppStore(s => s.tasks);
  const byTask = useMemo(() => new Map(tasks.map(task => [task.id, task])), [tasks]);
  const stopped = useAppStore(s => s.panes.find(p => p.paneId === paneId)?.status === 'exited');
  const load = useCallback((signal: AbortSignal) => apiClient.paneQueue(workspaceId, paneId, signal), [workspaceId, paneId]);
  const relevant = useCallback((event: WsServerEvent) =>
    event.type === 'handoff:created' && event.workspaceId === workspaceId && event.handoff.toPaneId === paneId,
  [workspaceId, paneId]);
  const { report, busy, failed, refresh } = useLiveReport(load, relevant);
  const [expanded, setExpanded] = useState<string>();
  const [query, setQuery] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>();
  const [removed, setRemoved] = useState(() => new Set<string>());
  const target = useRef<HTMLLIElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const alive = useRef(true);
  const firstRead = useRef(true);
  const items = useMemo(() => report?.items.filter(item => !removed.has(item.id)) ?? [], [report, removed]);

  const filtered = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/);
    return items.filter(item => {
      const task = item.taskId ? byTask.get(item.taskId) : undefined;
      const text = [item.preview, task?.seq ? '#' + task.seq : '', task?.title,
        getHandoffKindLabel(item.kind, locale), getHandoffDeliveryLabel(item.deliveryStatus, locale)].join(' ').toLowerCase();
      return terms.every(term => text.includes(term));
    });
  }, [items, query, byTask, locale]);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!report || !firstRead.current) return;
    firstRead.current = false;
    if (handoffId && !target.current) setOutcome('gone');
    target.current?.scrollIntoView?.({ block: 'nearest' });
  }, [report, handoffId]);
  useEffect(() => {
    if (!confirm || sending) return;
    if (items.some(item => item.id === confirm && item.canWithdraw)) return;
    setConfirm(null);
    if (!failed) setOutcome('gone');
    close.current?.focus({ preventScroll: true });
  }, [confirm, sending, items, failed]);
  useEffect(() => {
    if (confirm) {
      keep.current?.focus({ preventScroll: true });
      keep.current?.parentElement?.parentElement?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [confirm]);

  const cancelConfirmation = () => {
    setConfirm(null);
    requestAnimationFrame(() => {
      const button = Array.from(list.current?.querySelectorAll('button') ?? [])
        .find(node => node.dataset.testid === 'queue-withdraw-' + confirm);
      (button ?? close.current)?.focus();
    });
  };
  const withdraw = async (id: string) => {
    if (sending || id !== confirm) return;
    const daemon = syncState.workspaceTargetSeq;
    setSending(true);
    setOutcome(undefined);
    try {
      const { handoff } = await apiClient.withdrawHandoff(workspaceId, paneId, id).catch(error => {
        if (!alive.current || daemon !== syncState.workspaceTargetSeq ||
            (error instanceof ApiClientError && error.status < 500)) throw error;
        // The reply may be lost after persistence. Read once, never repeat the mutation.
        return apiClient.getHandoff(workspaceId, id);
      });
      if (!alive.current || daemon !== syncState.workspaceTargetSeq) return;
      if (handoff?.workspaceId !== workspaceId || handoff.toPaneId !== paneId || handoff.id !== id) {
        throw new Error('Unexpected withdrawal receipt');
      }
      if (!isWithdrawn(handoff)) {
        setOutcome(isPendingDelivery(handoff) ? 'unknown' : 'gone');
        return;
      }
      setRemoved(previous => new Set(previous).add(id));
      setOutcome('done');
      const state = useAppStore.getState();
      state.handleWsEvent({ type: 'handoff:created', workspaceId, handoff, ts: new Date().toISOString() });
      if (state.wsStatus !== 'connected') void state.refreshActiveWorkspace();
    } catch (error) {
      if (!alive.current || daemon !== syncState.workspaceTargetSeq) return;
      setOutcome(error instanceof ApiClientError && error.code === 'HANDOFF_NO_LONGER_QUEUED' ? 'gone' : 'unknown');
    } finally {
      if (alive.current && daemon === syncState.workspaceTargetSeq) {
        setSending(false);
        setConfirm(null);
        close.current?.focus({ preventScroll: true });
        refresh();
      }
    }
  };

  const dismiss = () => {
    if (sending) return;
    onClose();
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      const recovery = handoffId && document.getElementById('recovery-queue-' + handoffId);
      const trigger = recovery || document.querySelector<HTMLElement>('[data-testid="close-task-drawer"]') ||
        document.getElementById('pane-queue-open-' + paneId) ||
        document.querySelector<HTMLElement>('[data-testid="command-palette-trigger"]');
      trigger?.focus({ preventScroll: true });
    });
  };

  const icon = 'focus-ring inline-flex size-8 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] pointer-coarse:size-[44px]';
  const action = 'focus-ring min-h-7 rounded-md border border-[var(--border-default)] px-2.5 text-xs font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50 pointer-coarse:min-h-[44px]';
  return (
    <ModalShell open onClose={dismiss} closeDisabled={sending} testId="pane-queue"
      ariaLabelledBy="pane-queue-title" initialFocusRef={close} stopKeyPropagation
      onBeforeClose={() => {
        if (confirm) { cancelConfirmation(); return false; }
      }}
      backdropClassName="z-[90] flex items-start justify-center bg-black/50 p-2 pt-[clamp(0.5rem,calc(50dvh-16rem),15dvh)] backdrop-blur-xs"
      panelClassName="flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
        <ListOrdered className="size-4 shrink-0 text-[var(--accent-fg)]" />
        <div className="min-w-0 flex-1">
          <h2 id="pane-queue-title" className="truncate text-sm font-semibold">{t('queue.title')}</h2>
          <p title={pane.name} className="truncate text-xs text-[var(--text-muted)]">{pane.name}{report ? ' · ' + items.length : ''}</p>
        </div>
        <button type="button" title={t('common.refresh')} aria-label={t('common.refresh')} disabled={sending} className={icon}
          onClick={() => { setOutcome(undefined); refresh(); }}>
          <RefreshCw className={`size-3.5 ${busy ? 'motion-safe:animate-spin' : ''}`} />
        </button>
        <button type="button" ref={close} title={t('common.close')} aria-label={t('common.close')}
          aria-disabled={sending} className={icon} onClick={dismiss}>
          <X className="size-4" />
        </button>
      </div>
      {report && (items.length > 6 || query) && (
        <label className="mx-3 my-2 flex min-h-8 shrink-0 items-center gap-2 rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2 focus-within:border-[var(--accent-fg)]">
          <Search className="size-3.5 text-[var(--text-muted)]" />
          <input type="search" aria-label={t('queue.search')} placeholder={t('queue.search')} value={query}
            disabled={sending} onChange={event => { setConfirm(null); setQuery(event.target.value); }}
            className="min-w-0 flex-1 bg-transparent text-xs outline-none" />
          <span role="status" className="text-[0.6875rem] tabular-nums text-[var(--text-muted)]">{filtered.length}/{items.length}</span>
        </label>
      )}
      {outcome && (
        <p role="status" className={`flex items-center gap-1.5 px-4 py-2 text-xs ${outcome === 'done' ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-800 dark:text-amber-300'}`}>
          {outcome === 'done' && <Check className="size-3.5 shrink-0" />}{t(`queue.${outcome}`)}
        </p>
      )}
      <div className="max-h-[min(65dvh,32rem)] min-h-0 overflow-y-auto overscroll-contain text-xs">
        {!report ? (
          <div role="status" className="space-y-2 px-4 py-6 text-center text-[var(--text-secondary)]">
            <p>{t(failed ? 'queue.failed' : 'common.loading')}</p>
            {failed && <button type="button" className={action} onClick={refresh}>{t('workspaceLoad.retry')}</button>}
          </div>
        ) : items.length > 0 && filtered.length === 0 ? (
          <p role="status" className="px-4 py-5 text-center text-[var(--text-muted)]">{t('inbox.noResults')}</p>
        ) : items.length === 0 ? (
          <p role="status" className="px-4 py-8 text-center text-[var(--text-muted)]">{t('queue.empty')}</p>
        ) : (
          <>
            {stopped && <p className="bg-[var(--bg-app)]/60 px-4 py-2 text-[var(--text-secondary)]">{t('queue.beforeStart')}</p>}
            <ol ref={list} className="divide-y divide-[var(--border-subtle)]">
              {filtered.map(item => {
                const task = item.taskId ? byTask.get(item.taskId) : undefined;
                const selected = item.id === handoffId;
                const confirming = item.id === confirm;
                const kind = getHandoffKindLabel(item.kind, locale);
                const sender = !item.fromRole || item.fromRole === 'human' ? '' :
                  item.fromRole === 'daemon' || item.fromRole === 'patrol' ? t(`board.actor.${item.fromRole}`) : getRoleLabel(item.fromRole, locale);
                return (
                  <li key={item.id} ref={selected ? target : undefined} data-testid={`queue-item-${item.id}`}
                    className={`space-y-2 px-4 py-3 [overflow-wrap:anywhere] ${selected ? 'bg-[var(--accent-soft)]' : ''}`}>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="line-clamp-2 font-medium">{task ? (task.seq ? '#' + task.seq + ' ' : '') + task.title : kind}</span>
                      <time dateTime={item.createdAt} title={formatExactTimestamp(item.createdAt, locale)}
                        className="shrink-0 text-[0.6875rem] text-[var(--text-muted)]">{formatRelativeTime(item.createdAt, locale)}</time>
                    </div>
                    <p className={`whitespace-pre-wrap leading-relaxed text-[var(--text-secondary)] ${confirming ? '' : 'line-clamp-3'}`}>{item.preview}</p>
                    {item.previewTruncated && (
                      <>
                        <button type="button" aria-expanded={expanded === item.id}
                          className="focus-ring min-h-6 rounded-sm text-[var(--accent-fg)] hover:underline"
                          onClick={() => setExpanded(expanded === item.id ? undefined : item.id)}>
                          {t(expanded === item.id ? 'panes.handoff.collapseMessage' : 'queue.full')}
                        </button>
                        {expanded === item.id && <FullMessage workspaceId={workspaceId} id={item.id} />}
                      </>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="mr-auto text-[0.6875rem] text-[var(--text-muted)]">
                        {sender && sender + ' · '}{task && kind + ' · '}{item.canWithdraw ? getHandoffDeliveryLabel(item.deliveryStatus, locale) : t('queue.inProgress')}
                      </span>
                      {item.canWithdraw && !confirming && (
                        <button type="button" data-testid={`queue-withdraw-${item.id}`} className={action} disabled={sending}
                          onClick={() => { setOutcome(undefined); setConfirm(item.id); }}>
                          {t('queue.withdraw')}
                        </button>
                      )}
                    </div>
                    {confirming && (
                      <div className="space-y-2 rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] p-2.5">
                        <p>{t('queue.explain')}</p>
                        <div className="flex flex-wrap justify-end gap-2">
                          <button type="button" ref={keep} disabled={sending} className={action} onClick={cancelConfirmation}>{t('queue.keep')}</button>
                          <button type="button" disabled={sending} className={`${action} text-rose-700 dark:text-rose-300`}
                            data-testid="queue-withdraw-confirm" onClick={() => void withdraw(item.id)}>
                            {t('queue.confirm')}
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </div>
    </ModalShell>
  );
}
