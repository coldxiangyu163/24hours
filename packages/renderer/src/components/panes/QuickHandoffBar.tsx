import { useEffect, useId, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  GitBranch,
  Loader2,
  Terminal,
  X,
} from 'lucide-react';
import { isPendingDelivery, isWithdrawn } from '@24hours/shared';
import { TaskAttentionButton } from '../common/TaskAttentionButton';
import { useI18n } from '../../i18n';
import {
  selectWorkspaceConfig,
  selectWorkspaceHandoffs,
  selectWorkspaceDeliveries,
  selectWorkspaceHandoffsTotal,
  selectWorkspacePanes,
  selectWorkspaceTasks,
  selectWorkspaceUnseenCompletedPaneIds,
  selectWorkspaceViewField,
  useAppStore,
} from '../../store/appStore';
import { orderPanesByWorkspace, pickNextCyclingPaneId } from '../../utils/attention';
import { deliveryLabel } from '../../utils/deliveries';
import { computeMorningBriefingStats } from '../../utils/briefing';
import { syncState } from '../../store/syncRuntime';
import {
  formatRelativeTime,
  getHandoffKindLabel,
  getPaneStatusLabel,
  getRoleLabel,
  HANDOFF_DELIVERY_META,
} from '../../utils/format';
import { isImeComposingEvent } from '../../utils/shortcuts';

const HANDOFF_PAGE_SIZE = 20;

export interface QuickHandoffBarProps {
  workspaceId?: string;
  isViewVisible?: boolean;
}

export function QuickHandoffBar({
  workspaceId: propWorkspaceId,
  isViewVisible = true,
}: QuickHandoffBarProps = {}) {
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => selectWorkspaceConfig(s, propWorkspaceId));
  const activeView = useAppStore((s) => s.activeView);
  const focusedPaneId = useAppStore((s) =>
    selectWorkspaceViewField(s, 'focusedPaneId', propWorkspaceId),
  );
  const paneRuntimes = useAppStore((s) => selectWorkspacePanes(s, propWorkspaceId));
  const unseenCompletedPaneIds = useAppStore((s) =>
    selectWorkspaceUnseenCompletedPaneIds(s, propWorkspaceId),
  );
  const handoffs = useAppStore((s) => selectWorkspaceHandoffs(s, propWorkspaceId));
  const deliveries = useAppStore(s => selectWorkspaceDeliveries(s, propWorkspaceId));
  const handoffsTotal = useAppStore((s) => selectWorkspaceHandoffsTotal(s, propWorkspaceId));
  const loadMoreHandoffs = useAppStore((s) => s.loadMoreHandoffs);
  const tasks = useAppStore((s) => selectWorkspaceTasks(s, propWorkspaceId));
  const jumpToPane = useAppStore((s) => s.jumpToPane);


  const panes = activeWorkspace?.panes ?? [];
  const [timelineExpanded, setTimelineExpanded] = useState(false);
  const [showAttention, setShowAttention] = useState(false);
  const attentionToggle = useRef<HTMLButtonElement>(null);
  const attentionId = useId();
  const [visibleCount, setVisibleCount] = useState(HANDOFF_PAGE_SIZE);
  const [expandedErrorIds, setExpandedErrorIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedItemIds, setExpandedItemIds] = useState<ReadonlySet<string>>(() => new Set());
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const historyTotal = useRef<number | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const workspaceId = activeWorkspace?.id ?? null;
  const timelineId = useId();
  const history = useAppStore((s) =>
    workspaceId && timelineExpanded ? s.workspaceSummaries[workspaceId]?.taskHistory : undefined,
  );
  const handleNotificationTarget = useAppStore((s) => s.handleNotificationTarget);

  useEffect(() => {
    setTimelineExpanded(false);
    setVisibleCount(HANDOFF_PAGE_SIZE);
    setExpandedErrorIds(new Set());
    setExpandedItemIds(new Set());
    setLoadingMore(false);
    setLoadMoreError(null);
  }, [workspaceId]);

  useEffect(() => {
    if (!workspaceId || !timelineExpanded || visibleCount <= HANDOFF_PAGE_SIZE) return;
    if (handoffs[0]) syncState.readingHistory.set(workspaceId, handoffs[0].id);
    historyTotal.current = handoffsTotal;
    return () => {
      syncState.readingHistory.delete(workspaceId);
      historyTotal.current = null;
      const state = useAppStore.getState();
      if (state.activeWorkspace?.id === workspaceId && state.handoffs.length > 120) {
        useAppStore.setState({ handoffs: state.handoffs.slice(0, 120) });
      }
    };
  }, [workspaceId, timelineExpanded, visibleCount > HANDOFF_PAGE_SIZE]);

  useEffect(() => {
    if (!isViewVisible) {
      setTimelineExpanded(false);
    }
  }, [isViewVisible]);

  // Close the timeline on outside click or Escape.
  useEffect(() => {
    if (!timelineExpanded || !isViewVisible) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(event.target as Node)) {
        setTimelineExpanded(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !isImeComposingEvent(event)) {
        const focusInside = Boolean(
          barRef.current && document.activeElement && barRef.current.contains(document.activeElement),
        );
        setTimelineExpanded(false);
        if (focusInside) {
          toggleRef.current?.focus({ preventScroll: true });
        }
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [timelineExpanded, isViewVisible]);

  useEffect(() => { setShowAttention(false); }, [workspaceId, isViewVisible, focusedPaneId]);

  if (!activeWorkspace || panes.length === 0) return null;

  // Single pure-function rollup shared with BoardView (zero state divergence)
  const orderedRuntimes = orderPanesByWorkspace(paneRuntimes, panes);
  const runningCount = orderedRuntimes.filter((p) => p.status !== 'exited').length;
  const briefingStats = computeMorningBriefingStats(tasks, orderedRuntimes, deliveries);
  const readyTasks = briefingStats.readyTasks;
  const blockedPanes = briefingStats.needsAttentionPanes.filter((p) => p.status === 'blocked');
  const waitingPanes = briefingStats.needsAttentionPanes.filter(
    (p) => p.status === 'waiting_input',
  );
  const escalatedTasks = briefingStats.escalatedTasks;
  const unseenSet = new Set(unseenCompletedPaneIds);
  const unseenDonePanes = orderedRuntimes.filter(
    (p) => unseenSet.has(p.paneId) && p.status !== 'blocked' && p.status !== 'waiting_input',
  );
  const nextBlockedPaneId = pickNextCyclingPaneId(
    blockedPanes,
    focusedPaneId,
    activeView === 'panes',
  );
  const nextWaitingPaneId = pickNextCyclingPaneId(
    waitingPanes,
    focusedPaneId,
    activeView === 'panes',
  );
  const nextUnseenPaneId = pickNextCyclingPaneId(
    unseenDonePanes,
    focusedPaneId,
    activeView === 'panes',
  );
  const nextBlockedPane = blockedPanes.find((p) => p.paneId === nextBlockedPaneId) ?? blockedPanes[0];
  const nextWaitingPane = waitingPanes.find((p) => p.paneId === nextWaitingPaneId) ?? waitingPanes[0];
  const nextUnseenPane = unseenDonePanes.find((p) => p.paneId === nextUnseenPaneId) ?? unseenDonePanes[0];
  const groups = [blockedPanes, waitingPanes, briefingStats.requirementTasks, briefingStats.deliveryTasks,
    readyTasks, escalatedTasks, unseenDonePanes].filter(group => group.length);
  const hasAttentionAlerts = groups.length > 0;
  const attentionCount = groups.reduce((total, group) => total + group.length, 0);
  const isSlimQuietBar = !timelineExpanded && !hasAttentionAlerts;

  const totalHandoffCount = Math.max(handoffs.length, handoffsTotal ?? 0);
  const anchor = workspaceId ? syncState.readingHistory.get(workspaceId) : undefined;
  const firstVisible = anchor && timelineExpanded ? Math.max(0, handoffs.findIndex(h => h.id === anchor)) : 0;
  const visibleHandoffs = handoffs.slice(firstVisible, firstVisible + visibleCount);
  const shownHandoffCount = visibleHandoffs.length;
  const hasMoreLoaded = handoffs.length > firstVisible + visibleCount;
  const available = anchor ? historyTotal.current : handoffsTotal;
  const hasMoreRemote = available !== null && handoffs.length - firstVisible < available;
  const hasMoreHandoffs = hasMoreLoaded || hasMoreRemote;
  const remainingHandoffCount = Math.max(0, (available ?? totalHandoffCount) - shownHandoffCount);

  const toggleErrorExpanded = (handoffId: string) => {
    setExpandedErrorIds((prev) => {
      const next = new Set(prev);
      if (next.has(handoffId)) next.delete(handoffId);
      else next.add(handoffId);
      return next;
    });
  };

  const toggleItemExpanded = (handoffId: string) => {
    setExpandedItemIds((prev) => {
      const next = new Set(prev);
      if (next.has(handoffId)) next.delete(handoffId);
      else next.add(handoffId);
      return next;
    });
  };

  const handleLoadEarlier = async () => {
    if (loadingMore) return;
    setLoadMoreError(null);
    const nextVisible = visibleCount + HANDOFF_PAGE_SIZE;
    if (handoffs.length >= firstVisible + nextVisible || !hasMoreRemote) {
      setVisibleCount(nextVisible);
      return;
    }
    setLoadingMore(true);
    try {
      await loadMoreHandoffs(Math.max(HANDOFF_PAGE_SIZE, firstVisible + nextVisible - handoffs.length));
      setVisibleCount(nextVisible);
    } catch {
      setLoadMoreError(t('panes.handoff.loadMoreError'));
    } finally {
      setLoadingMore(false);
    }
  };

  const formatFromRole = (fromRole?: (typeof handoffs)[number]['fromRole']): string => {
    if (!fromRole || fromRole === 'human') return t('panes.handoff.fromHuman');
    if (fromRole === 'daemon') return t('panes.handoff.fromDaemon');
    if (fromRole === 'patrol') return t('panes.handoff.fromPatrol');
    return getRoleLabel(fromRole, locale);
  };

  // Render after the toggle in tab order even though the timeline opens above it.
  const timeline = timelineExpanded && (
        <div
          id={timelineId}
          data-testid="handoff-timeline"
          className="absolute right-3 bottom-full z-50 mb-2 flex max-h-[min(22rem,70dvh)] w-[33.75rem] max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-rail)]/60 px-3 py-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[0.6875rem] font-semibold text-[var(--text-primary)]">
              <Activity className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              <span>{t('panes.handoff.activityTitle')}</span>
              <span
                data-testid="handoff-timeline-count"
                className="font-mono-code tabular-nums text-[0.65625rem] font-normal text-[var(--text-muted)]"
              >
                {totalHandoffCount > 0
                  ? t('panes.handoff.showingCount', {
                      shown: shownHandoffCount,
                      total: totalHandoffCount,
                    })
                  : '(0)'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                setTimelineExpanded(false);
                toggleRef.current?.focus({ preventScroll: true });
              }}
              className="focus-ring shrink-0 rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title={t('panes.handoff.closeActivityTitle')}
              aria-label={t('panes.handoff.closeActivityTitle')}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2">
            {handoffs.length === 0 ? (
              <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                {t('panes.handoff.activityEmpty')}
              </div>
            ) : (
              <>
                {visibleHandoffs.map((h) => {
                  const targetPane = panes.find((p) => p.id === h.toPaneId);
                  const targetName = targetPane?.name ?? getRoleLabel(h.toRole, locale);
                  const deliveryMeta = HANDOFF_DELIVERY_META[h.deliveryStatus];
                  const errorText = isWithdrawn(h) ? null : h.deliveryError || h.error;
                  const isErrorExpanded = expandedErrorIds.has(h.id);
                  const isItemExpanded = expandedItemIds.has(h.id);
                  const linkedTask = isItemExpanded && h.taskId
                    ? tasks.find(task => task.id === h.taskId) ?? history?.find(task => task.id === h.taskId)
                    : undefined;
                  const errorTextId = `handoff-error-text-${h.id}`;
                  const itemDetailId = `handoff-detail-${h.id}`;
                  return (
                    <div
                      key={h.id}
                      data-testid={`handoff-item-${h.id}`}
                      className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-[0.6875rem]"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono-code font-medium uppercase text-[var(--text-secondary)]">
                              {formatFromRole(h.fromRole)}
                            </span>
                            <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                            <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">
                              {targetName}
                            </span>
                            <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] text-[var(--text-secondary)]">
                              {getHandoffKindLabel(h.kind, locale)}
                            </span>
                            {h.round !== undefined && h.maxRounds !== undefined && (
                              <span className="font-mono-code tabular-nums rounded bg-amber-500/12 px-1.5 py-0.5 text-[0.625rem] text-amber-600 dark:text-amber-300">
                                R{h.round}/{h.maxRounds}
                              </span>
                            )}
                            {h.escalatedToAdvisor && (
                              <span className="inline-flex items-center gap-0.5 whitespace-nowrap rounded bg-rose-500/15 px-1.5 py-0.5 text-[0.625rem] font-semibold text-rose-800 dark:text-rose-300">
                                <AlertTriangle className="h-2.5 w-2.5" />
                                {t('panes.handoff.escalated')}
                              </span>
                            )}
                            <span
                              className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[0.625rem] ${deliveryMeta.className}`}
                            >
                              {deliveryLabel(h, undefined, locale)}
                            </span>
                          </div>

                          <div className="flex items-start gap-1.5">
                            <button
                              type="button"
                              data-testid={`handoff-item-toggle-${h.id}`}
                              aria-expanded={isItemExpanded}
                              aria-controls={itemDetailId}
                              onClick={() => toggleItemExpanded(h.id)}
                              className="focus-ring group flex min-h-6 min-w-0 flex-1 cursor-pointer items-start justify-between gap-1.5 rounded px-0.5 py-0.5 text-left text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                            >
                              <span
                                id={itemDetailId}
                                className={
                                  isItemExpanded
                                    ? 'min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[var(--text-primary)]'
                                    : 'min-w-0 flex-1 truncate'
                                }
                              >
                                {h.message}
                              </span>
                              <span className="inline-flex shrink-0 items-center gap-0.5 text-[0.625rem] text-[var(--text-muted)] group-hover:text-[var(--text-primary)]">
                                <span className="sr-only">
                                  {isItemExpanded
                                    ? t('panes.handoff.collapseMessage')
                                    : t('panes.handoff.expandMessage')}
                                </span>
                                {isItemExpanded ? (
                                  <ChevronUp className="h-3 w-3" aria-hidden="true" />
                                ) : (
                                  <ChevronDown className="h-3 w-3" aria-hidden="true" />
                                )}
                              </span>
                            </button>
                          </div>

                          {isItemExpanded && (linkedTask || targetPane) && (
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              {targetPane && !h.writePending && isPendingDelivery(h) && (
                                <button type="button" className="focus-ring min-h-6 rounded px-1.5 font-medium text-[var(--accent-fg)] hover:underline"
                                  onClick={() => {
                                    setTimelineExpanded(false);
                                    useAppStore.getState().setPaneQueueTarget({ workspaceId: h.workspaceId, paneId: targetPane.id, handoffId: h.id });
                                  }}>{t('queue.inspect')}</button>
                              )}
                              {linkedTask && (
                                <button
                                  type="button"
                                  data-testid={`handoff-open-task-${h.id}`}
                                  onClick={() => {
                                    setTimelineExpanded(false);
                                    void handleNotificationTarget({ workspaceId: h.workspaceId, taskId: linkedTask.id, view: 'board' });
                                  }}
                                  className="focus-ring inline-flex min-h-6 cursor-pointer items-center gap-1 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[0.625rem] font-medium text-[var(--accent-fg)] transition hover:brightness-95"
                                >
                                  <span>
                                    {typeof linkedTask.seq === 'number'
                                      ? `#${linkedTask.seq}`
                                      : t('panes.handoff.openTask')}
                                  </span>
                                  <ArrowUpRight className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                                </button>
                              )}
                              {targetPane && (
                                <button
                                  type="button"
                                  data-testid={`handoff-jump-pane-${h.id}`}
                                  onClick={() => {
                                    jumpToPane(targetPane.id);
                                    setTimelineExpanded(false);
                                  }}
                                  className="focus-ring inline-flex min-h-6 max-w-full cursor-pointer items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[0.625rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:text-[var(--text-primary)]"
                                >
                                  <Terminal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                                  <span className="truncate">{t('panes.handoff.openPane', { name: targetPane.name })}</span>
                                </button>
                              )}
                            </div>
                          )}

                          {errorText && (
                            <div
                              data-testid={`handoff-error-${h.id}`}
                              className="rounded border border-rose-500/20 bg-rose-500/[0.06] px-2 py-1 text-[0.625rem] text-rose-800 dark:text-rose-300"
                            >
                              <p
                                id={errorTextId}
                                data-testid={isErrorExpanded ? `handoff-error-full-${h.id}` : `handoff-error-preview-${h.id}`}
                                className={
                                  isErrorExpanded
                                    ? 'whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed'
                                    : 'truncate'
                                }
                              >
                                {errorText}
                              </p>
                              <button
                                type="button"
                                data-testid={`handoff-error-toggle-${h.id}`}
                                aria-expanded={isErrorExpanded}
                                aria-controls={errorTextId}
                                onClick={() => toggleErrorExpanded(h.id)}
                                className="focus-ring mt-1 inline-flex min-h-6 cursor-pointer items-center gap-1 rounded px-1 py-0.5 font-medium text-rose-800 underline-offset-2 transition hover:bg-rose-500/12 hover:underline dark:text-rose-200"
                              >
                                {isErrorExpanded ? (
                                  <>
                                    <ChevronUp className="h-3 w-3 shrink-0" aria-hidden="true" />
                                    <span>{t('panes.handoff.collapseError')}</span>
                                  </>
                                ) : (
                                  <>
                                    <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
                                    <span>{t('panes.handoff.expandError')}</span>
                                  </>
                                )}
                              </button>
                            </div>
                          )}
                        </div>
                        <span className="tabular-nums shrink-0 whitespace-nowrap text-[0.625rem] text-[var(--text-muted)]">
                          {formatRelativeTime(h.createdAt, locale)}
                        </span>
                      </div>
                    </div>
                  );
                })}

                {loadMoreError && (
                  <div
                    role="alert"
                    data-testid="handoff-load-more-error"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-rose-500/25 bg-rose-500/[0.06] px-2.5 py-1.5 text-[0.6875rem] text-rose-800 dark:text-rose-300"
                  >
                    <span>{loadMoreError}</span>
                    <button
                      type="button"
                      data-testid="handoff-load-more-retry"
                      onClick={() => void handleLoadEarlier()}
                      className="focus-ring cursor-pointer rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      {t('panes.handoff.retryLoadMore')}
                    </button>
                  </div>
                )}

                {hasMoreHandoffs && (
                  <button
                    type="button"
                    data-testid="handoff-load-more"
                    disabled={loadingMore}
                    onClick={() => void handleLoadEarlier()}
                    className="focus-ring flex min-h-7 w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    {loadingMore && (
                      <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    )}
                    <span className="tabular-nums">
                      {loadingMore
                        ? t('panes.handoff.loadingMore')
                        : t('panes.handoff.loadEarlier', {
                            remaining: remainingHandoffCount,
                          })}
                    </span>
                  </button>
                )}
              </>
            )}
          </div>
        </div>
  );

  return (
    <div
      ref={barRef}
      data-testid="quick-handoff-bar"
      className={`handoff-bar relative z-40 shrink-0 border-t transition-colors ${
        isSlimQuietBar
          ? 'border-[var(--border-subtle)]/50 bg-[var(--bg-app)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-rail)]'
      }`}
    >
      <div
        data-testid="panes-status-bar"
        data-groups={groups.length > 3 ? 'many' : groups.length > 1 ? 'multiple' : groups.length ? 'one' : 'none'}
        data-expanded={showAttention}
        onKeyDown={event => {
          if (!showAttention || event.key !== 'Escape' || event.defaultPrevented || isImeComposingEvent(event.nativeEvent)) return;
          event.preventDefault();
          event.stopPropagation();
          setShowAttention(false);
          attentionToggle.current?.focus();
        }}
        className={`handoff-status flex min-h-7 flex-wrap items-center justify-between gap-x-2 px-2.5 ${
          isSlimQuietBar
            ? 'text-[0.625rem] text-[var(--text-faint)]'
            : 'text-[0.6875rem] text-[var(--text-muted)]'
        }`}
      >
        {/* Left: Attention Exceptions first (Blocked → Waiting → Requirements → Ready → Escalated → Unseen Done), then quiet Branch + Running Ratio */}
        {groups.length > 1 && (
          <button type="button" data-testid="status-toggle-attention" ref={attentionToggle}
            aria-controls={attentionId} aria-expanded={showAttention}
            aria-label={t('briefing.attentionSummaryMany', { count: attentionCount })}
            onClick={() => { setTimelineExpanded(false); setShowAttention(open => !open); }}
            className={`handoff-summary focus-ring min-h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5 font-medium hover:bg-[var(--bg-hover)] pointer-coarse:min-h-[44px] ${blockedPanes.length
              ? 'text-rose-800 dark:text-rose-300' : waitingPanes.length || briefingStats.requirementTasks.length || briefingStats.deliveryTasks.length
              ? 'text-amber-800 dark:text-amber-300' : 'text-[var(--text-secondary)]'}`}>
            <Activity className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{t('briefing.actionCount', { count: attentionCount })}</span>
            {showAttention ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronUp className="size-3.5 shrink-0" />}
          </button>
        )}
        <div id={attentionId}
          className="handoff-status-items flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 py-0.5">
          {blockedPanes.length > 0 && nextBlockedPane && (
            <button
              type="button"
              data-testid="status-blocked-panes"
              title={t('briefing.cyclePaneTitle', {
                name: nextBlockedPane.name,
                status: getPaneStatusLabel('blocked', locale),
              })}
              onClick={() => jumpToPane(nextBlockedPane.paneId)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded bg-rose-500/12 px-1.5 py-0.5 text-[0.65625rem] font-medium text-rose-800 transition hover:bg-rose-500/20 dark:text-rose-300"
            >
              <AlertTriangle className="h-3 w-3 shrink-0" />
              <span className="tabular-nums">
                {t('briefing.blockedCount', { count: blockedPanes.length })}
              </span>
            </button>
          )}

          {waitingPanes.length > 0 && nextWaitingPane && (
            <button
              type="button"
              data-testid="status-waiting-panes"
              title={t('briefing.cyclePaneTitle', {
                name: nextWaitingPane.name,
                status: getPaneStatusLabel('waiting_input', locale),
              })}
              onClick={() => jumpToPane(nextWaitingPane.paneId)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded bg-amber-500/12 px-1.5 py-0.5 text-[0.65625rem] font-medium text-amber-800 transition hover:bg-amber-500/20 dark:text-amber-300"
            >
              <Clock className="h-3 w-3 shrink-0" />
              <span className="tabular-nums">
                {t('briefing.waitingInputCount', { count: waitingPanes.length })}
              </span>
            </button>
          )}

          <TaskAttentionButton compact kind="requirement" tasks={briefingStats.requirementTasks} testId="status-requirements" />
          <TaskAttentionButton compact kind="delivery" tasks={briefingStats.deliveryTasks} testId="status-deliveries" />
          <TaskAttentionButton compact kind="ready" tasks={readyTasks} testId="status-ready-merge" />
          <TaskAttentionButton compact kind="escalated" tasks={escalatedTasks} testId="status-escalated-tasks" />

          {unseenDonePanes.length > 0 && nextUnseenPane && (
            <button
              type="button"
              data-testid="status-unseen-done"
              title={t('briefing.unseenDoneTitle', { name: nextUnseenPane.name })}
              onClick={() => jumpToPane(nextUnseenPane.paneId)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded bg-emerald-500/12 px-1.5 py-0.5 text-[0.65625rem] font-medium text-emerald-800 transition hover:bg-emerald-500/20 dark:text-emerald-300"
            >
              <CheckCircle2 className="h-3 w-3 shrink-0" />
              <span className="tabular-nums">
                {t('briefing.unseenDoneCount', { count: unseenDonePanes.length })}
              </span>
            </button>
          )}

          {hasAttentionAlerts && (
            <span aria-hidden="true" className="hidden h-3 w-px bg-[var(--border-subtle)] sm:inline" />
          )}

          <span
            data-testid="status-branch-summary"
            className="inline-flex min-w-0 items-center gap-1"
            title={
              activeWorkspace.worktreeEnabled
                ? t('topbar.branchWorktreeTooltip', { branch: activeWorkspace.defaultBranch })
                : t('topbar.branchTooltip', { branch: activeWorkspace.defaultBranch })
            }
          >
            <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-faint)]" />
            <span className="font-mono-code max-w-[7.5rem] truncate text-[var(--text-secondary)]">
              {activeWorkspace.defaultBranch}
            </span>
            {activeWorkspace.worktreeEnabled && (
              <span className="hidden text-[0.65625rem] text-[var(--text-muted)] sm:inline">
                · {t('topbar.worktreeTag')}
              </span>
            )}
          </span>

          <span aria-hidden="true" className="hidden h-3 w-px bg-[var(--border-subtle)] sm:inline" />

          <span
            data-testid="status-running-ratio"
            className="font-mono-code tabular-nums hidden shrink-0 text-[0.65625rem] text-[var(--text-muted)] sm:inline"
          >
            {t('settings.workspaces.runningRatio', {
              running: runningCount,
              total: panes.length,
            })}
          </span>
        </div>

        {(totalHandoffCount > 0 || timelineExpanded) && (
          <button
            ref={toggleRef}
            type="button"
            data-testid="toggle-handoff-timeline"
            aria-expanded={timelineExpanded}
            aria-controls={timelineExpanded ? timelineId : undefined}
            onClick={() => { setShowAttention(false); setTimelineExpanded((expanded) => !expanded); }}
            title={t('panes.handoff.activityToggleTitle')}
            className={`focus-ring inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded px-1.5 text-[0.6875rem] font-medium transition-colors ${
              timelineExpanded
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)]'
                : isSlimQuietBar
                  ? 'text-[var(--text-faint)] hover:bg-[var(--bg-hover)]/70 hover:text-[var(--text-secondary)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Activity className="h-3 w-3 text-[var(--text-muted)]" />
            <span className="hidden sm:inline">{t('panes.handoff.activity')}</span>
            <span className="font-mono-code tabular-nums text-[0.65625rem] text-[var(--text-muted)]">
              ({totalHandoffCount})
            </span>
          </button>
        )}
      </div>
      {timeline}
    </div>
  );
}
