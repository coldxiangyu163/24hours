import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowUpRight, Check, ChevronRight, CircleAlert, ClipboardCheck, Clock3, FileText, GitMerge, GitPullRequest,
  ClipboardPlus, House, Inbox, Kanban, Loader2, Upload, RefreshCw, Search, ShieldCheck, TriangleAlert,
} from 'lucide-react';
import { needsOrderDecision, needsPlanDecision, orderId, validOrderId, type DeliveryItem, type Task, type WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n, type TranslationKey } from '../../i18n';
import { draftKey, useWindowDraftKeys } from '../../store/windowDrafts';
import { deliveryStartKey, readStorage, removeStorage, writeStorage } from '../../store/storagePrefs';
import { useAppStore } from '../../store/appStore';
import { buildAttentionQueue, type AttentionTargetKind } from '../../utils/attention';
import { formatRelativeTime } from '../../utils/format';
import { OrderRow } from './OrderRow';
import { DeliveryRecordsView } from './DeliveryRecordsView';
import { InboxReturnContext } from '../common/BackToInbox';
import { InboxPlan } from './InboxPlan';
import { TaskDetailDrawer } from '../board/TaskDetailDrawer';
import { TeamPanel } from './TeamPanel';
import { AuditPanel } from './AuditPanel';
import { IntakeDialog } from './IntakeDialog';
import { MemoryPanel } from './MemoryPanel';
import { PlanPanel } from './PlanPanel';
import { useDelivery } from './useDelivery';
import { amber, button, green, heading, outline, panel, primary, row, small, soft } from './styles';

const labels = {
  blocked: 'shell.paneStatus.blocked', waiting_input: 'order.home.input', requirement: 'order.home.requirement',
  delivery: 'order.home.delivery', merge_ready: 'order.home.merge', escalated: 'order.home.escalated', unseen_done: 'order.home.notifications',
} satisfies Record<AttentionTargetKind, TranslationKey>;

function Rows({ children, limit = 5 }: { children: ReactNode[]; limit?: number }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  return <>
    <div className="divide-y divide-[var(--border-subtle)]">{all ? children : children.slice(0, limit)}</div>
    {children.length > limit && <button type="button" className={soft + ' mx-2 mb-2'} aria-expanded={all} onClick={() => setAll(!all)}>
      {all ? t('order.home.collapse') : t('order.home.showMore', { n: children.length - limit })}
    </button>}
  </>;
}

interface Props { workspace: WorkspaceConfig; onOpenDigest: () => void; onOpenInbox: () => void }

export function DeliveryHome({ workspace, onOpenDigest, onOpenInbox }: Props) {
  const { locale, t } = useI18n();
  const orderDraftKey = useAppStore(s => draftKey(s, 'order-form', workspace.id));
  const planDraftKey = useAppStore(s => draftKey(s, 'plan-form', workspace.id));
  const intakeScope = useAppStore(s => draftKey(s, 'intake-pending', workspace.id));
  const checkScope = useAppStore(s => draftKey(s, 'plan-check', workspace.id));
  const draftKeys = useWindowDraftKeys();
  const planChecks = useMemo(() => checkScope ? [...draftKeys]
    .filter(k => k.startsWith(checkScope + '/')).map(k => k.slice(checkScope.length + 1)).filter(validOrderId) : [],
  [draftKeys, checkScope]);
  const pendingIntakes = (['form', 'plan', 'json'] as const).filter(mode =>
    intakeScope && draftKeys.has(intakeScope + '/' + mode));
  const startLabel = t(orderDraftKey && draftKeys.has(orderDraftKey) ? 'order.compose.draft' : 'order.compose.new');
  const startupKey = useAppStore(s => deliveryStartKey(s, workspace.id));
  const [pinned, setPinned] = useState(() => readStorage(startupKey) === '1');
  const [prefError, setPrefError] = useState(false);
  const [intake, setIntake] = useState<'form' | 'plan' | 'json'>();
  const [revealPlan, setRevealPlan] = useState<{ id: string }>();
  const [hours, setHours] = useState<24 | 168>(24);
  const [browse, setBrowse] = useState<'orders' | 'plans'>();
  const origin = useRef<HTMLElement | null>(null);
  const inbox = useContext(InboxReturnContext);
  const [checkPlan, setCheckPlan] = useState<string>();
  const inboxPlanId = inbox?.position.workspaceId === workspace.id ? inbox.position.planId : undefined;
  const planId = inboxPlanId ?? checkPlan;
  const { data, refresh, busy, error } = useDelivery(workspace.id, hours, !browse && !planId);
  useEffect(() => {
    if (!browse && !planId && origin.current) {
      origin.current.focus({ preventScroll: true });
      origin.current = null;
    }
  }, [browse, planId]);
  const tasks = useAppStore(s => s.tasks);
  const panes = useAppStore(s => s.panes);
  const multiple = useAppStore(s => s.workspaces.length > 1);
  const handoffs = useAppStore(s => s.outstandingDeliveries ?? s.handoffs);
  const unseenCompletedPaneIds = useAppStore(s => s.unseenCompletedPaneIds);
  const setView = useAppStore(s => s.setActiveView);
  const jumpToPane = useAppStore(s => s.jumpToPane);
  const [selection, setSelection] = useState<{ task: Task; feedback?: boolean }>();
  const [opening, setOpening] = useState<string>();
  const [missing, setMissing] = useState(false);
  const request = useRef(0);
  const cancelOpening = () => {
    request.current++;
    setOpening(undefined);
    setMissing(false);
  };
  const selected = selection && (tasks.find(task => task.id === selection.task.id) ?? selection.task);
  const attention = useMemo(() => {
    const managed = new Set(tasks.filter(orderId).map(t => t.id));
    const seen = new Set<string>();
    return buildAttentionQueue({ workspacePanes: workspace.panes, tasks, panes, handoffs, unseenCompletedPaneIds })
      .filter(item => {
        if ('paneId' in item) return true;
        if (managed.has(item.taskId) || seen.has(item.taskId)) return false;
        seen.add(item.taskId);
        return true;
      });
  }, [workspace.panes, tasks, panes, handoffs, unseenCompletedPaneIds]);
  useEffect(() => () => { request.current++; }, []);
  const openTask = async (taskId: string, feedback = false) => {
    const run = ++request.current;
    const valid = () => run === request.current && workspace.id === useAppStore.getState().activeWorkspaceId;
    setMissing(false);
    setOpening(taskId);
    try {
      const task = tasks.find(task => task.id === taskId) ?? (await apiClient.getTaskDetail(workspace.id, taskId)).task;
      if (task.id !== taskId || task.workspaceId !== workspace.id) throw new Error('TASK_CHANGED');
      if (valid()) setSelection({ task, feedback });
    } catch { if (valid()) setMissing(true); }
    finally { if (valid()) setOpening(undefined); }
  };
  const issues = data?.orders.filter(needsOrderDecision) ?? [];
  const accepted = data?.orders.filter(o => o.accepted) ?? [];
  const queued = data?.orders.filter(o => o.status === 'waiting' && !needsOrderDecision(o)) ?? [];
  const active = data?.orders.filter(o => !needsOrderDecision(o) && !o.accepted && o.status !== 'waiting') ?? [];
  const planIssues = data?.plans.filter(plan =>
    needsPlanDecision(plan, issues.some(o => o.externalId === plan.activeStepId))) ?? [];
  const partial = data?.ordersTruncated || data?.plansTruncated;
  const others = tasks.filter(task => !orderId(task) && !task.archived && (task.status === 'active' || task.status === 'review') &&
    !attention.some(i => 'taskId' in i && i.taskId === task.id));
  const showOrder = (order: DeliveryItem) => <OrderRow key={order.taskId} order={order} open={() => void openTask(order.taskId)} />;
  const revisit = data?.memory?.notes.filter(note => note.state !== 'current').length ?? 0;
  const signals = data?.patrolSignals ?? [];
  const decisions = [
    ...planChecks.map(id => <button type="button" key={'recheck-' + id} className={row}
      data-testid={'delivery-check-plan-' + id} onClick={e => { origin.current = e.currentTarget; setCheckPlan(id); }}>
      <CircleAlert aria-hidden className={'size-4 shrink-0 ' + amber} />
      <span className="min-w-0 flex-1 space-y-1">
        <span className="block text-[0.8125rem] font-medium">{t('plan.step.pending')}</span>
        <code className={small}>{id}</code>
      </span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-[var(--text-muted)]" />
    </button>),
    ...pendingIntakes.map(mode => <button type="button" key={'pending-' + mode} className={row}
      data-testid={'delivery-reconcile-' + mode} onClick={() => setIntake(mode)} aria-haspopup="dialog">
      <CircleAlert aria-hidden className={'size-4 shrink-0 ' + amber} />
      <span className="min-w-0 flex-1 space-y-1">
        <span className="block text-[0.8125rem] font-medium">{t(`order.intake.pending.${mode}`)}</span>
        <span className={small + ' block'}>{t('order.intake.readOnly')}</span>
      </span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-[var(--text-muted)]" />
    </button>),
    ...issues.map(showOrder),
    ...planIssues.filter(plan => !planChecks.includes(plan.externalId)).map(plan => <button type="button" key={'plan-' + plan.externalId} className={row}
      data-testid={'delivery-decision-plan-' + plan.externalId} onClick={() => setRevealPlan({ id: plan.externalId })}>
      <CircleAlert aria-hidden className={'size-4 shrink-0 ' + amber} />
      <span className="min-w-0 flex-1 space-y-1">
        <span className="block text-[0.8125rem] font-medium">{plan.goal}</span>
        <span className={small + ' block'}>{t(plan.status === 'ready' ? 'order.home.planPending' : 'order.home.planBlocked')}
          {plan.nextStepId && <> · <code>{plan.nextStepId}</code></>}
        </span>
      </span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-[var(--text-muted)]" />
    </button>),
    ...signals.filter(signal => signal.kind === 'isolated' || signal.taskId &&
        tasks.some(task => task.id === signal.taskId && task.status === 'inbox') &&
        !attention.some(item => 'taskId' in item && item.taskId === signal.taskId))
      .map(signal => <button type="button" className={row} key={signal.patrolId} data-testid={'delivery-signal-' + signal.patrolId}
        onClick={() => signal.taskId ? void openTask(signal.taskId) : setView('patrols')}>
        <CircleAlert aria-hidden className={'size-4 shrink-0 ' + amber} />
        <span className="min-w-0 flex-1 space-y-1">
          <span className="block text-[0.8125rem] font-medium">{signal.title ?? signal.name}</span>
          <span className={small + ' block'}>{t(`patrols.signal.${signal.kind}`)} · {formatRelativeTime(signal.observedAt, locale)}
            {signal.evidenceHash && <code className="ml-2" title={signal.evidenceHash}>{signal.evidenceHash.slice(0, 8)}</code>}
          </span>
          {signal.kind === 'isolated' && <span className="block text-xs text-[var(--text-secondary)]">{t('patrols.preview.held')}</span>}
        </span>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-[var(--text-muted)]" />
      </button>),
    ...(revisit ? [<button type="button" key="review-memory" className={row} data-testid="delivery-revisit" onClick={() => {
      const section = document.getElementById('delivery-memory');
      section?.focus({ preventScroll: true }); section?.scrollIntoView({ block: 'start' });
    }}>
      <CircleAlert aria-hidden className={'size-4 shrink-0 ' + amber} />
      <span className="min-w-0 flex-1 text-[0.8125rem] font-medium">{t('order.memory.pending', { n: revisit })}</span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-[var(--text-muted)]" />
    </button>] : []),
    ...attention.filter(item => !('paneId' in item) || !issues.some(o => o.waitingFor?.paneId === item.paneId)).map(item => {
      const target = 'paneId' in item ? item.paneId : item.taskId;
      return <button type="button" className={row} key={item.kind + target} data-testid={'delivery-attention-' + target}
        onClick={() => 'paneId' in item ? jumpToPane(item.paneId) : void openTask(item.taskId, item.kind === 'requirement')}>
        <CircleAlert aria-hidden className={'size-4 shrink-0 ' + amber} />
        <span className="flex min-w-0 flex-1 flex-col gap-x-2 gap-y-1 @[26rem]:flex-row @[26rem]:items-baseline @[26rem]:justify-between">
          <span className="min-w-0 text-[0.8125rem] font-medium">{item.label}</span>
          <span className={'shrink-0 ' + small}>{t(labels[item.kind])}</span>
        </span>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-[var(--text-muted)]" />
      </button>;
    }),
  ];
  const work = [...active.map(showOrder), ...others.map(task =>
    <button type="button" key={task.id} className={row} onClick={() => void openTask(task.id)}>
      <GitPullRequest aria-hidden className="size-4 shrink-0 text-[var(--accent-fg)]" />
      <span className="flex min-w-0 flex-1 flex-col gap-x-2 gap-y-1 @[26rem]:flex-row @[26rem]:items-baseline @[26rem]:justify-between">
        <span className="min-w-0 text-[0.8125rem] font-medium">{task.title}</span>
        <span className={small}>#{task.seq} · {panes.find(p => p.paneId === task.assignedPaneId)?.name ?? workspace.name}</span>
      </span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-[var(--text-muted)]" />
    </button>)];
  const stats = [
    [t('order.home.merged'), data?.digest.mergedCount, GitMerge, 'merged', green],
    [t('order.home.accepted'), accepted.length, ShieldCheck, 'accepted', 'text-[var(--accent-fg)]'],
    [t('order.home.needs'), decisions.length, ClipboardCheck, 'decisions', decisions.length ? amber : 'text-[var(--text-muted)]'],
    [t('order.home.active'), work.length, Clock3, 'running', 'text-[var(--text-muted)]'],
  ] as const;
  return <>
    <section className="@container flex-1 overflow-y-auto overscroll-contain bg-[var(--bg-app)] [overflow-wrap:anywhere]"
      hidden={!!browse || !!planId} data-testid="delivery-home" aria-labelledby="delivery-heading" inert={!!selection || !!intake}>
      <div className="mx-auto max-w-[80rem] space-y-4 px-3 py-4 @[36rem]:px-6 @[36rem]:py-6 @[62rem]:px-9">
        <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <div className="min-w-0 flex-1">
            <div className={small + ' mb-1 flex flex-wrap items-baseline gap-x-2'}>
              <span className="max-w-[22rem] truncate">{workspace.name}</span>
              {data && <time dateTime={data.observedAt}>{t('order.checked', {
                time: new Date(data.observedAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }),
              })}</time>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="delivery-heading" className="text-xl font-semibold leading-tight tracking-tight text-[var(--text-primary)]">{t('order.home.title')}</h2>
              <button type="button" data-testid="delivery-start" aria-pressed={pinned}
                aria-label={t(pinned ? 'order.home.unpin' : 'order.home.pin')} title={t(pinned ? 'order.home.unpin' : 'order.home.pin')}
                className="focus-ring inline-flex size-7 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent-fg)] pointer-coarse:size-10"
                onClick={() => {
                  if (pinned) removeStorage(startupKey);
                  else writeStorage(startupKey, '1');
                  const current = readStorage(startupKey) === '1';
                  setPrefError(current === pinned);
                  setPinned(current);
                }}>
                <House aria-hidden className="size-3.5" />
              </button>
            </div>
            {prefError && <span role="alert" className={amber + ' text-xs'}>{t('order.home.prefFailed')}</span>}
          </div>
          <div className="inline-flex shrink-0 gap-1.5">
            <button type="button" className={primary + ' @max-[22rem]:px-1.5'} data-testid="delivery-compose"
              aria-haspopup="dialog" aria-label={startLabel} title={startLabel} onClick={() => setIntake('form')}>
              <ClipboardPlus className="size-4" aria-hidden /><span className="hidden @[22rem]:inline">{startLabel}</span>
            </button>
            <button type="button" onClick={() => setIntake('json')} data-testid="delivery-import" aria-haspopup="dialog"
              aria-label={t('order.intake.open')} title={t('order.intake.open')} className={outline + ' @max-[22rem]:px-1.5'}>
              <Upload className="size-3.5" aria-hidden /><span className="hidden @[47rem]:inline">{t('order.intake.open')}</span>
            </button>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-1 @max-[35rem]:basis-full @[21rem]:gap-2">
            <div role="group" aria-label={t('order.home.window')}
              className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
              {([24, 168] as const).map(n => <button type="button" key={n} aria-pressed={hours === n}
                data-testid={'delivery-hours-' + n} onClick={() => setHours(n)}
                className={button + ' min-h-7 @max-[20rem]:px-1.5 ' + (hours === n ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-2xs' :
                  'text-[var(--text-muted)] hover:text-[var(--text-primary)]')}>{t(n === 24 ? 'order.home.day' : 'order.home.week')}</button>)}
            </div>
            <button className={outline + ' @max-[21rem]:px-1.5'} type="button" onClick={onOpenDigest} data-testid="delivery-digest"
              title={t('patrols.header.morningDigest')} aria-label={t('patrols.header.morningDigest')}>
              <FileText aria-hidden className="size-3.5" /><span className="hidden @[21rem]:inline">{t('patrols.header.morningDigest')}</span>
            </button>
            <button className={outline + ' @max-[21rem]:px-1.5'} type="button" data-testid="delivery-browse"
              title={t('order.records.title')} aria-label={t('order.records.title')}
              onClick={e => { origin.current = e.currentTarget; setBrowse('orders'); }}>
              <Search aria-hidden className="size-3.5" />
            </button>
            <button className={outline + ' @max-[21rem]:px-1.5'} type="button" disabled={busy} onClick={refresh} data-testid="delivery-refresh"
              aria-label={t('order.home.refresh')} title={t('order.home.refresh')}>
              <RefreshCw aria-hidden className={'size-3.5 ' + (busy ? 'motion-safe:animate-spin' : '')} />
            </button>
          </div>
        </header>
        {error && <div role="alert" className={panel + ' flex flex-wrap items-center gap-2 p-4 text-sm'}>
          <TriangleAlert aria-hidden className={'size-4 ' + amber} />
          <span className="min-w-0 flex-1">{t('order.home.error')}</span>
          <button type="button" className={outline} onClick={refresh}>{t('order.home.retry')}</button>
          <button type="button" className={outline} onClick={() => setView('board')}>{t('order.home.board')}</button>
        </div>}
        {missing && <div role="alert" className={'text-sm ' + amber}>{t('order.home.taskFailed')}</div>}
        {opening && <span className="sr-only" role="status">{t('common.loading')}</span>}
        {!data && busy && <div role="status" className={'flex items-center justify-center gap-2 py-16 ' + small}>
          <Loader2 aria-hidden className="size-4 motion-safe:animate-spin" />{t('common.loading')}
        </div>}
        {data && <>
          <div className={panel + ' grid grid-cols-1 @[20rem]:grid-cols-2 @[39rem]:grid-cols-4'} data-testid="delivery-stats">
            {stats.map(([name, count, Icon, key, ink]) => <button type="button" key={key}
              data-testid={'delivery-stat-' + key}
              className="focus-ring-inset group flex min-w-0 items-center justify-between gap-2 border-[var(--border-subtle)] px-3 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)] @max-[20rem]:not-first:border-t @[20rem]:flex-col @[20rem]:items-start @[20rem]:px-4 @[20rem]:py-3 @[20rem]:even:border-l @[20rem]:@max-[39rem]:[&:nth-child(n+3)]:border-t @[39rem]:not-first:border-l @[39rem]:px-5 @[39rem]:py-4"
              onClick={() => {
                const target = document.getElementById('delivery-' + key);
                if (target) { target.focus({ preventScroll: true }); target.scrollIntoView({ block: 'nearest' }); }
              }}>
              <span className="flex max-w-full items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">
                <Icon aria-hidden className={'size-4 shrink-0 ' + ink} />{name}
              </span>
              <span className="flex shrink-0 items-baseline justify-between gap-1 text-base @[20rem]:w-full @[20rem]:text-2xl font-semibold leading-tight tabular-nums text-[var(--text-primary)]">
                {count}
                <ArrowUpRight aria-hidden className="hidden size-3.5 text-[var(--text-muted)] opacity-0 @[20rem]:block transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
              </span>
            </button>)}
          </div>
          {partial && <div className={small + ' flex flex-wrap items-center gap-x-2'}>
            <span>{t('order.records.partial')}</span>
            {data.ordersTruncated && <button type="button" className={soft} onClick={e => {
              origin.current = e.currentTarget; setBrowse('orders');
            }}>{t('order.records.allOrders')}</button>}
            {data.plansTruncated && <button type="button" className={soft} onClick={e => {
              origin.current = e.currentTarget; setBrowse('plans');
            }}>{t('order.records.allPlans')}</button>}
          </div>}
          {data.digest.mergedCount > data.digest.mergedTasks.length &&
            <p className={small}>{t('order.home.overflow')} <button type="button" className={soft} onClick={() => setView('board')}>{t('order.home.allTasks')}</button></p>}
          <div className="grid grid-cols-1 gap-4 @[52rem]:grid-cols-[minmax(0,1fr)_minmax(18rem,32%)] @[62rem]:gap-5">
            <div className="min-w-0 space-y-4">
              <section className={panel + ' focus-ring-inset'} tabIndex={-1} id="delivery-decisions">
                <h3 className={heading}>{t('order.home.needs')}
                  {multiple && <button type="button" onClick={onOpenInbox} className={soft + ' -my-1 ml-auto'}>
                    <Inbox aria-hidden className="size-3.5" />{t('inbox.title')}
                  </button>}
                </h3>
                {decisions.length ? <Rows>{decisions}</Rows> : <p className="flex items-center gap-2 px-4 pb-4 pt-1 text-xs text-[var(--text-secondary)]">
                  {partial ? t('order.home.partial') : <><Check aria-hidden className={'size-4 ' + green} />{t('order.home.healthy')}</>}
                </p>}
              </section>
              <section className={panel + ' focus-ring-inset'} tabIndex={-1} id="delivery-accepted">
                <h3 className={heading}>{t('order.home.accepted')}</h3>
                {accepted.length ? <Rows>{accepted.map(showOrder)}</Rows> :
                  <p className={small + ' px-4 pb-4'}>{t('order.home.noneAccepted')}</p>}
              </section>
              <section className={panel + ' focus-ring-inset'} tabIndex={-1} id="delivery-merged">
                <h3 className={heading}>{t('order.home.history')}<span className={small}>{t(hours === 24 ? 'order.home.day' : 'order.home.week')}</span></h3>
                {data.digest.mergedTasks.length ? <Rows>{data.digest.mergedTasks.map(item =>
                  <button type="button" className={row} key={item.id} data-testid={'delivery-merged-' + item.id} onClick={() => void openTask(item.id)}>
                    {item.order && !item.order.confirmed ? <CircleAlert aria-hidden className={'size-4 shrink-0 ' + amber} />
                      : <GitMerge aria-hidden className={'size-4 shrink-0 ' + green} />}
                    <span className="min-w-0 flex-1 space-y-1">
                      <span className="line-clamp-2 text-[0.8125rem] font-medium text-[var(--text-primary)]">{item.title}</span>
                      {(item.conclusion || item.order?.summary) && <span className="line-clamp-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                        {item.conclusion || item.order?.summary}
                      </span>}
                      {item.order && !item.order.confirmed && <span className={'block text-xs ' + amber}>{t('order.audit.unknown')}</span>}
                      {item.order?.riskPreview && <span data-testid="merged-risk" className={'line-clamp-2 text-[0.6875rem] leading-relaxed ' + amber}>
                        {t('order.home.historicalRisk', { n: item.order.risks })} · {item.order.riskPreview}
                      </span>}
                      <span className={small + ' flex flex-wrap items-center gap-x-2'}>
                        {item.order && <span>{item.order.owner}</span>}
                        {item.order?.candidateSha && item.order.candidateSha !== item.mergedSha &&
                          <code title={item.order.candidateSha}>{item.order.candidateSha.slice(0, 8)} →</code>}
                        <span>{t(item.source === 'external_pr' ? 'order.home.external' : 'order.home.local')}</span>
                        {item.mergedSha && <code title={item.mergedSha}>{item.mergedSha.slice(0, 8)}</code>}
                        <time dateTime={item.mergedAt}>{formatRelativeTime(item.mergedAt, locale)}</time>
                      </span>
                    </span>
                    <ChevronRight aria-hidden className="size-4 shrink-0 text-[var(--text-muted)]" />
                  </button>)}</Rows> : <p className={small + ' px-4 pb-4'}>{t('order.home.empty')}</p>}
              </section>
              <section className={panel + ' focus-ring-inset'} tabIndex={-1} id="delivery-running">
                <h3 className={heading}>{t('order.home.running')}
                  <button type="button" className={soft + ' -my-1 ml-auto'} onClick={() => setView('board')}>
                    <Kanban aria-hidden className="size-3.5" />{t('order.home.board')}
                  </button>
                </h3>
                {work.length ? <Rows>{work}</Rows> : <p className={small + ' px-4 pb-4'}>{t('order.home.emptyWork')}</p>}
                {queued.length > 0 && <div className="border-t border-[var(--border-subtle)]" data-testid="delivery-queue">
                  <h4 className={heading}>{t('order.home.queued', { n: queued.length })}</h4>
                  <Rows limit={3}>{queued.map(showOrder)}</Rows>
                </div>}
              </section>
              <AuditPanel workspaceId={workspace.id} hours={hours} observedAt={data.observedAt} openTask={openTask} />
              {data.memory && <MemoryPanel memory={data.memory} failures={data.recentFailures} refresh={refresh} openTask={openTask} />}
            </div>
            <div className="min-w-0 space-y-4">
              <PlanPanel workspaceId={workspace.id} plans={data.plans} refresh={refresh} create={() => setIntake('plan')}
                hasDraft={!!planDraftKey && draftKeys.has(planDraftKey)} reveal={revealPlan} openTask={openTask} />
              <TeamPanel report={data.resources} refresh={refresh} />
              <section className={panel}>
                <h3 className={heading}>{t('order.home.patrols')}</h3>
                {signals.filter(s => s.kind === 'error').map(s => <button type="button" className={row} key={s.patrolId} onClick={() => setView('patrols')}>
                  <span className={'min-w-0 flex-1 text-xs ' + amber}>{s.name} · {t('patrols.signal.error')}</span>
                  <ArrowUpRight aria-hidden className="size-3.5 shrink-0" />
                </button>)}
                <button type="button" className={row} onClick={() => setView('patrols')}>
                  <span className={'min-w-0 flex-1 text-xs text-[var(--text-secondary)]'}>
                    {t('order.home.quiet', { n: data.digest.patrols.quietRuns })} · {t('order.home.wakes', { n: data.digest.patrols.wakeCount })}
                  </span><ArrowUpRight className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden />
                </button>
              </section>
            </div>
          </div>
        </>}
      </div>
    </section>
    {planId ? <InboxPlan key={planId} workspace={workspace} planId={planId} itemId={'plan/' + planId}
      cancelOpening={cancelOpening} inactive={!!selection} opening={!!opening} missing={missing} openTask={openTask}
      onBack={() => { cancelOpening(); setBrowse(undefined); setCheckPlan(undefined); inbox?.dismiss(); }} />
    : browse && <DeliveryRecordsView workspace={workspace} initial={browse} inactive={!!selection}
      opening={!!opening} missing={missing} openTask={openTask} cancelOpening={cancelOpening}
      onBack={() => { cancelOpening(); setBrowse(undefined); }} />}
    {intake && <IntakeDialog workspace={workspace} headSha={data?.memory.headSha} initialMode={intake}
      repositoryPrefix={data?.repositoryPrefix} resources={data?.resources}
      onClose={() => setIntake(undefined)} onTask={openTask} refresh={refresh} />}
    {selected && <TaskDetailDrawer task={selected} initialAction={selection?.feedback ? 'feedback' : null}
      onClose={() => { setSelection(undefined); refresh(); }} />}
  </>;
}
