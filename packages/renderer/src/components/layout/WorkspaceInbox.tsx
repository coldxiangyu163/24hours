import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  CheckCircle2, ChevronRight, CircleAlert, GitMerge, Inbox, MessageSquareText, RefreshCw,
  ClipboardCheck, ListChecks, Search, Send, ShieldAlert, Terminal, X,
} from 'lucide-react';
import { compareWorkspaceAttention, type WorkspaceAttentionItem, type WsServerEvent } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useLiveReport } from '../common/useLiveReport';
import { orderNext, planBlocker } from '../../utils/delivery';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { formatRelativeTime, getHandoffDeliveryLabel, getPaneStatusLabel } from '../../utils/format';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { ModalShell } from '../common/ModalShell';
import type { InboxPosition } from '../common/BackToInbox';

const icons = {
  blocked: CircleAlert, waiting_input: Terminal, merge_recovery: CircleAlert, requirement: MessageSquareText,
  order: ClipboardCheck, plan: ListChecks, delivery: Send, merge_ready: GitMerge, escalated: ShieldAlert,
};

const loadInbox = (signal: AbortSignal) => apiClient.workspacesAttention(signal);

function targetId(item: WorkspaceAttentionItem) {
  if (item.kind === 'plan') return 'plan/' + item.externalId;
  return 'taskId' in item ? item.taskId : item.paneId;
}

function Reference({ value }: { value: string }) {
  return <code className="flex min-w-0 max-w-full text-[0.6875rem] text-[var(--text-secondary)]" title={value}>
    {value.length <= 16 ? value : <>
      <span className="truncate">{value.slice(0, -8)}</span><span className="shrink-0">{value.slice(-8)}</span>
    </>}
  </code>;
}

export default function WorkspaceInbox({ onClose, position }: {
  onClose: (position?: InboxPosition) => void;
  position: InboxPosition | null;
}) {
  const { t, locale } = useI18n();
  const navigate = useAppStore(s => s.handleNotificationTarget);
  const relevant = useMemo(() => {
    const states = new Map<string, string>();
    return (event: WsServerEvent) => {
      if (event.type !== 'pty:status') {
        return event.type === 'delivery:updated' || event.type === 'board:updated' || event.type === 'handoff:created' || event.type === 'workspace:updated';
      }
      const state = [event.state.status, event.state.needsRestart, event.state.stalled].join('/');
      if (states.get(event.paneId) === state) return false;
      states.set(event.paneId, state);
      return true;
    };
  }, []);
  const { report, busy, failed, refresh } = useLiveReport(loadInbox, relevant);
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState(position?.query ?? '');
  const [scope, setScope] = useState(position?.scope ?? '');
  const restored = useRef(false);
  const workspaces = useMemo(() => {
    const names = new Set<string>();
    const duplicates = new Set<string>();
    for (const { name } of report?.workspaces ?? []) {
      if (names.has(name)) duplicates.add(name);
      names.add(name);
    }
    return report?.workspaces.map(ws => ({
      ...ws, name: duplicates.has(ws.name) ? ws.name + ' · ' + ws.id.slice(-6) : ws.name,
    })) ?? [];
  }, [report]);
  const selected = workspaces.some(ws => ws.id === scope) ? scope : '';
  const dismiss = () => onClose();
  const rows = useMemo(() => {
    function reason(item: WorkspaceAttentionItem) {
      switch (item.kind) {
        case 'blocked':
        case 'waiting_input': return getPaneStatusLabel(item.kind, locale);
        case 'order': return orderNext(t, item);
        case 'plan': return item.status === 'ready'
          ? t('order.home.planPending') : t(planBlocker(item.blockers));
        case 'merge_recovery': return t('inbox.recovery');
        case 'merge_ready': return t('fmt.taskStatus.ready');
        case 'requirement': return t(`inbox.${item.reason}`);
        case 'escalated': return t('inbox.escalated');
        case 'delivery': return item.recipient + ' · ' + (item.withdrawn ? t('queue.withdrawn') : item.status === 'queued' ? t('board.delivery.awaitingStart')
          : item.status === 'unconfirmed' ? t('inbox.uncertain') : getHandoffDeliveryLabel(item.status, locale));
      }
    }
    const terms = query.toLowerCase().trim().split(/\s+/);
    return workspaces.filter(ws => !selected || selected === ws.id).flatMap(ws => ws.items.map(item => {
      const label = 'paneId' in item ? item.name : ('seq' in item && item.seq ? '#' + item.seq + ' ' : '') + item.title;
      const subtitle = reason(item);
      const time = 'updatedAt' in item ? item.updatedAt : '';
      return { ws, item, label, subtitle, time };
    })).filter(row => {
      const { item } = row;
      const text = [row.ws.name, row.label, row.subtitle, 'externalId' in item ? item.externalId : '',
        item.kind === 'plan' ? item.nextStepId : ''].join(' ').toLowerCase();
      return terms.every(term => text.includes(term));
    }).sort((a, b) => compareWorkspaceAttention(a.item, b.item));
  }, [workspaces, selected, query, locale, t]);

  // Restore only once after a fresh read. If the item is resolved, stay at
  // its former position without activating the next task automatically.
  useLayoutEffect(() => {
    if (!position || !report || restored.current) return;
    restored.current = true;
    if (query !== position.query || scope !== position.scope || !results.current) return;
    const current = rows.findIndex(row => row.ws.id === position.workspaceId && targetId(row.item) === position.itemId);
    const next = current < 0 ? Math.min(position.index, rows.length - 1) : current;
    const button = results.current.querySelectorAll('button')[next];
    if (results.current.parentElement) results.current.parentElement.scrollTop = position.scrollTop;
    button?.focus({ preventScroll: true });
    button?.scrollIntoView?.({ block: 'nearest' });
  }, [position, report, query, scope, rows]);

  const open = (workspaceId: string, item: WorkspaceAttentionItem, index: number) => {
    onClose({ workspaceId, itemId: targetId(item), query, scope: selected, index,
      ...(item.kind === 'plan' ? { planId: item.externalId } : {}),
      scrollTop: results.current?.parentElement?.scrollTop ?? 0 });
    if (item.kind === 'plan') {
      void navigate({ workspaceId, view: 'delivery' });
      return;
    }
    void navigate({ workspaceId, attentionKind: item.kind,
      ...('paneId' in item ? { paneId: item.paneId } : { taskId: item.taskId }) });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Enter') return;
    if (isImeComposingEvent(event.nativeEvent) || event.altKey || event.metaKey || event.ctrlKey) return;
    const buttons = Array.from(results.current?.querySelectorAll('button') ?? []);
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (!buttons.length || (event.target !== search.current && index === -1)) return;
    if (event.key === 'Enter' && index === -1) {
      event.preventDefault();
      buttons[0].click();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = index + (event.key === 'ArrowDown' ? 1 : -1);
      (buttons[next] ?? search.current)?.focus();
    }
  };

  const filtered = Boolean(query.trim() || selected);
  const iconButton = 'focus-ring inline-flex size-8 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] pointer-coarse:size-[44px]';
  return (
    <ModalShell open testId="workspace-inbox" ariaLabelledBy="inbox-title" onClose={dismiss}
      initialFocusRef={window.matchMedia('(pointer: coarse)').matches ? undefined : search} onKeyDown={onKeyDown} stopKeyPropagation
      backdropClassName="z-[80] flex items-start justify-center bg-black/50 p-2 pt-[clamp(0.5rem,calc(50dvh-15rem),16dvh)] backdrop-blur-xs"
      panelClassName="@container flex max-h-full w-full max-w-xl flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl">
      <div className="flex shrink-0 items-center gap-1 px-3 py-2">
        <Inbox className="mx-1 hidden size-4 shrink-0 @min-[16rem]:block text-[var(--accent-fg)]" />
        <h2 id="inbox-title" className="min-w-0 text-sm font-semibold leading-tight [overflow-wrap:anywhere]">{t('inbox.title')}</h2>
        <span role="status" className="mr-auto rounded-md bg-[var(--bg-elevated)] px-1.5 text-[0.6875rem] tabular-nums text-[var(--text-muted)]">
          {report && <><span className="sr-only">{t(rows.length === 1 ? 'briefing.attentionSummaryOne' : 'briefing.attentionSummaryMany', { count: rows.length })}</span>
            <span aria-hidden>{rows.length}</span></>}
        </span>
        <button className={iconButton} type="button" onClick={refresh} aria-disabled={busy}
          title={t('common.refresh')} aria-label={t('common.refresh')}>
          <RefreshCw className={`size-3.5 ${busy ? 'motion-safe:animate-spin' : ''}`} />
        </button>
        <button className={iconButton} type="button" onClick={dismiss} title={t('common.close')} aria-label={t('common.close')}>
          <X className="size-4" />
        </button>
      </div>
      <div className="flex shrink-0 items-stretch gap-2 border-b border-[var(--border-subtle)] px-3 pb-3 @max-[21rem]:flex-col">
        <label className="flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2 focus-within:border-[var(--accent-fg)] pointer-coarse:min-h-[44px]">
          <Search className="size-3.5 shrink-0 text-[var(--text-muted)]" />
          <input type="search" ref={search} value={query} onChange={e => setQuery(e.target.value)}
            className="min-w-0 flex-1 bg-transparent text-xs outline-none" aria-label={t('inbox.search')} placeholder={t('inbox.placeholder')} />
        </label>
        {workspaces.length > 1 && (
          <select aria-label={t('shell.selectWorkspace')} value={selected} onChange={e => setScope(e.target.value)}
            className="focus-ring min-h-8 max-w-[42%] @max-[21rem]:max-w-full truncate rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-1.5 text-xs text-[var(--text-secondary)] pointer-coarse:min-h-[44px]">
            <option value="">{t('inbox.all')}</option>
            {workspaces.map(ws => <option key={ws.id} value={ws.id}>{ws.name} ({ws.items.length})</option>)}
          </select>
        )}
      </div>
      <div className="max-h-[min(65dvh,30rem)] min-h-0 overflow-y-auto overscroll-contain text-xs">
        {rows.length ? (
          <ul ref={results} className="divide-y divide-[var(--border-subtle)] px-2">
            {rows.map(({ ws, item, label, subtitle, time }, index) => {
              const Icon = icons[item.kind];
              const tone = item.kind === 'merge_ready' || item.kind === 'order' && item.status === 'accepted' ? 'text-emerald-700 dark:text-emerald-400'
                : item.kind === 'blocked' || item.kind === 'merge_recovery' ? 'text-red-700 dark:text-red-400'
                : 'text-amber-700 dark:text-amber-400';
              return (
                <li key={ws.id + '/' + targetId(item)} className="py-1">
                  <button type="button" onClick={() => open(ws.id, item, index)} title={label}
                    className="focus-ring group flex w-full items-center gap-2.5 rounded-md px-2 py-2 text-left hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)]">
                    <Icon className={`size-4 shrink-0 ${tone}`} />
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-2 text-[0.8125rem] font-medium [overflow-wrap:anywhere]">{label}</span>
                      <span className="mt-0.5 block text-[0.6875rem] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                        <span>{ws.name}</span>{' · '}{subtitle}
                      </span>
                      {'externalId' in item && <span className="mt-0.5 flex flex-wrap items-center gap-x-1">
                        <Reference value={item.externalId} />
                        {item.kind === 'plan' && item.nextStepId && <>
                          <ChevronRight className="size-3 shrink-0 text-[var(--text-muted)]" aria-hidden />
                          <Reference value={item.nextStepId} />
                        </>}
                      </span>}
                    </span>
                    {time && <time dateTime={time} className="hidden shrink-0 text-[0.6875rem] text-[var(--text-secondary)] sm:block">{formatRelativeTime(time, locale)}</time>}
                    <ChevronRight className="hidden size-3.5 shrink-0 text-[var(--text-faint)] group-hover:text-[var(--text-primary)] @min-[21rem]:block" />
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <div role="status" className="flex flex-col items-center gap-2 px-5 py-5 text-center text-[var(--text-muted)]">
            {failed ? <CircleAlert className="size-5" /> : report && !filtered && <CheckCircle2 className="size-5" />}
            <p>{!report && busy ? t('common.loading') : failed ? t('inbox.failed') : t(filtered ? 'inbox.noResults' : 'inbox.empty')}</p>
            {failed && <button type="button" className="focus-ring p-2 text-[var(--accent-fg)]" onClick={refresh}>{t('workspaceLoad.retry')}</button>}
            {report && filtered && <button type="button" className="focus-ring p-2 text-[var(--accent-fg)]"
              onClick={() => { setQuery(''); setScope(''); search.current?.focus(); }}>{t('inbox.reset')}</button>}
          </div>
        )}
      </div>
    </ModalShell>
  );
}
