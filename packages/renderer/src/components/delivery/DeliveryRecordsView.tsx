import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, RefreshCw, Search, X } from 'lucide-react';
import { DELIVERY_RECORD_PAGE_SIZE, validOrderId, type DeliveryRecords, type WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { OrderRow } from './OrderRow';
import { PlanPanel } from './PlanPanel';
import { amber, button, field, outline, panel, small, soft } from './styles';
import { useLiveDelivery } from './useDelivery';

interface Props {
  workspace: WorkspaceConfig;
  initial: DeliveryRecords['kind'];
  inactive: boolean;
  opening: boolean;
  missing: boolean;
  openTask: (id: string) => void;
  cancelOpening: () => void;
  onBack: () => void;
}

export function DeliveryRecordsView({ workspace, initial, inactive, opening, missing, openTask, cancelOpening, onBack }: Props) {
  const { t } = useI18n();
  const root = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState(initial);
  const [term, setTerm] = useState('');
  const [query, setQuery] = useState('');
  const [composing, setComposing] = useState(false);
  const [pages, setPages] = useState<string[]>([]);
  const before = pages.at(-1);
  const id = workspace.id;
  const pending = composing || term.trim() !== query;
  useEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    if (composing || term.trim() === query) return;
    const timer = setTimeout(() => { setPages([]); setQuery(term.trim()); }, term.trim() ? 180 : 0);
    return () => clearTimeout(timer);
  }, [term, query, composing]);

  const read = useCallback(async (signal: AbortSignal) => {
    const page = await apiClient.getDeliveryRecords(id, kind, query, before, signal);
    if (page?.workspaceId !== id || page.kind !== kind || page.query !== query || page.before !== before ||
        !Array.isArray(page.items) || page.items.some(item => !validOrderId(item?.externalId) || typeof item.goal !== 'string' ||
          !Array.isArray(item.blockers)) || page.items.length > DELIVERY_RECORD_PAGE_SIZE ||
        (page.kind === 'orders' && page.items.some(o => !o.owner?.paneId || !o.taskId || typeof o.removed !== 'boolean')) ||
        (page.kind === 'plans' && page.items.some(p => !Number.isInteger(p.total) || p.total < 1 || p.total > 30)) ||
        (page.next !== undefined && (!validOrderId(page.next) || page.next !== page.items.at(-1)?.externalId || page.next === before))) {
      throw new Error('RECORDS_UNAVAILABLE');
    }
    return page;
  }, [id, kind, query, before]);
  const { data, busy, error, refresh } = useLiveDelivery(id, read, !pending && !inactive);
  const changePage = (cursors: string[]) => {
    cancelOpening();
    setPages(cursors);
    if (root.current) root.current.scrollTop = 0;
  };
  const clear = () => {
    cancelOpening();
    setTerm('');
    input.current?.focus();
  };
  const current = pending ? undefined : data;
  const placeholder = t(kind === 'orders' ? 'order.records.findOrder' : 'order.records.findPlan');
  return <section ref={root} className="@container min-w-0 flex-1 overflow-y-auto overscroll-contain bg-[var(--bg-app)] [overflow-wrap:anywhere]"
    aria-labelledby="delivery-records-heading" data-testid="delivery-records" inert={inactive}
    onKeyDown={e => {
      if (inactive || e.defaultPrevented || composing || isImeComposingEvent(e.nativeEvent) || e.key !== 'Escape') return;
      e.preventDefault();
      if (term && e.target === input.current) clear();
      else onBack();
    }}>
    <div className="mx-auto max-w-[62rem] space-y-2 px-3 py-2 @[26rem]:space-y-4 @[26rem]:py-4 @[36rem]:p-6 @[62rem]:p-9">
      <header className="flex min-w-0 items-center gap-2 @[26rem]:block @[26rem]:space-y-2">
        <button type="button" className={soft + ' -ml-2 shrink-0'} onClick={onBack} data-testid="records-back"
          title={t('order.home.title')} aria-label={t('order.home.title')}>
          <ArrowLeft aria-hidden className="size-4" /><span className="hidden @[26rem]:inline">{t('order.home.title')}</span>
        </button>
        <div className="min-w-0 @[26rem]:contents">
          <span className={small + ' block truncate @[26rem]:ml-3 @[26rem]:inline'}>{workspace.name}</span>
          <h2 className="text-base font-semibold tracking-tight text-[var(--text-primary)] @[26rem]:text-xl" id="delivery-records-heading">
            {t('order.records.title')}
          </h2>
        </div>
      </header>
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label={t('order.records.title')} className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
          {(['orders', 'plans'] as const).map(key => <button type="button" key={key} aria-pressed={kind === key}
            data-testid={'records-' + key} onClick={() => { if (kind !== key) { changePage([]); setKind(key); } }}
            className={button + ' text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--bg-elevated)] aria-pressed:text-[var(--text-primary)] aria-pressed:shadow-2xs'}>
            {t(key === 'orders' ? 'order.records.orders' : 'order.records.plans')}
          </button>)}
        </div>
        <div className="relative order-last w-full min-w-0 @[32rem]:order-none @[32rem]:flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[var(--text-muted)]" aria-hidden />
          <input ref={input} data-testid="records-search" className={field + ' w-full pl-8 text-[0.8125rem]' + (term ? ' pr-9' : '')}
            value={term} maxLength={160} autoComplete="off" spellCheck={false} aria-label={placeholder} title={placeholder}
            placeholder={t(kind === 'orders' ? 'order.records.hintOrder' : 'order.records.hintPlan')}
            onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
            onChange={e => { cancelOpening(); setTerm(e.target.value); }} />
          {term && <button type="button" className={soft + ' absolute right-0 top-1/2 -translate-y-1/2'} onClick={clear}
            aria-label={t('order.records.clear')}><X aria-hidden className="size-3.5" /></button>}
        </div>
        <button type="button" className={outline + ' ml-auto min-h-9'} onClick={refresh} disabled={busy || pending}
          data-testid="records-refresh" aria-label={t('common.refresh')} title={t('common.refresh')}>
          <RefreshCw aria-hidden className="size-3.5" />
        </button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={small} role="status">
          {pending || opening || busy && !current ? t('common.loading') : current &&
            t('order.records.page', { page: pages.length + 1, n: current.items.length })}
        </span>
        <div className="flex gap-1.5">
          <button type="button" className={outline + ' disabled:cursor-default'} data-testid="records-prev"
            aria-label={t('order.records.newer')} title={t('order.records.newer')} disabled={!pages.length || pending}
            onClick={() => changePage(pages.slice(0, -1))}><ChevronLeft aria-hidden className="size-3.5" />
            <span className="hidden @[24rem]:inline">{t('order.records.newer')}</span>
          </button>
          <button type="button" className={outline + ' disabled:cursor-default'} data-testid="records-next"
            aria-label={t('order.records.older')} title={t('order.records.older')} disabled={!current?.next || busy}
            onClick={() => current?.next && changePage([...pages, current.next])}>
            <span className="hidden @[24rem]:inline">{t('order.records.older')}</span>
            <ChevronRight aria-hidden className="size-3.5" />
          </button>
        </div>
      </div>
      {missing && <p role="alert" className={'text-sm ' + amber}>{t('order.home.taskFailed')}</p>}
      {!pending && error && <div role="alert" className={panel + ' flex flex-wrap items-center gap-2 p-4 text-sm'}>
        {t('order.records.error')}<button type="button" className={outline} onClick={refresh}>{t('order.home.retry')}</button>
      </div>}
      {current && (!current.items.length ? <p className={panel + ' p-6 text-sm text-[var(--text-secondary)]'}>
        {t(query ? 'order.records.notFound' : 'order.records.empty')}
      </p> : current.kind === 'plans'
        ? <PlanPanel plans={current.items} workspaceId={id} openTask={openTask} refresh={refresh} records />
        : <div className={panel + ' divide-y divide-[var(--border-subtle)]'}>
          {current.items.map(order => <OrderRow key={order.externalId} order={order} open={() => openTask(order.taskId)} record />)}
        </div>)}
    </div>
  </section>;
}
