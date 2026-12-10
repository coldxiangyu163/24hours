import { useEffect, useState } from 'react';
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
import { useI18n } from '../../i18n';
import {
  selectWorkspaceConfig,
  selectWorkspaceHandoffs,
  selectWorkspaceHandoffsTotal,
  selectWorkspacePanes,
  selectWorkspaceRecentPatrolRuns,
  selectWorkspaceTasks,
  selectWorkspaceUnseenCompletedPaneIds,
  selectWorkspaceViewField,
  useAppStore,
} from '../../store/appStore';
import { orderPanesByWorkspace, pickNextCyclingPaneId } from '../../utils/attention';
import { computeMorningBriefingStats } from '../../utils/briefing';
import {
  formatRelativeTime,
  getHandoffDeliveryLabel,
  getHandoffKindLabel,
  getPaneStatusLabel,
  getRoleLabel,
  HANDOFF_DELIVERY_META,
} from '../../utils/format';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Notice } from '../ui/notice';
import { Popover } from '../ui/popover';
import { Tooltip } from '../ui/tooltip';

const HANDOFF_PAGE_SIZE = 20;

// 状态栏里可点的状态胶囊：外观全由 Badge 给，按钮只负责点击、焦点和悬停变淡（Badge 没有可点款）
const STATUS_PILL_BUTTON =
  'focus-ring inline-flex shrink-0 cursor-pointer rounded-sm transition-opacity duration-150 ease-[var(--ease)] hover:opacity-80';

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
  const handoffsTotal = useAppStore((s) => selectWorkspaceHandoffsTotal(s, propWorkspaceId));
  const loadMoreHandoffs = useAppStore((s) => s.loadMoreHandoffs);
  const tasks = useAppStore((s) => selectWorkspaceTasks(s, propWorkspaceId));
  const recentPatrolRuns = useAppStore((s) => selectWorkspaceRecentPatrolRuns(s, propWorkspaceId));
  const jumpToPane = useAppStore((s) => s.jumpToPane);
  const setSelectedTaskId = useAppStore((s) => s.setSelectedTaskId);
  const setActiveView = useAppStore((s) => s.setActiveView);

  const panes = activeWorkspace?.panes ?? [];
  const [visibleCount, setVisibleCount] = useState(HANDOFF_PAGE_SIZE);
  const [expandedErrorIds, setExpandedErrorIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedItemIds, setExpandedItemIds] = useState<ReadonlySet<string>>(() => new Set());
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const workspaceId = activeWorkspace?.id ?? null;

  useEffect(() => {
    setVisibleCount(HANDOFF_PAGE_SIZE);
    setExpandedErrorIds(new Set());
    setExpandedItemIds(new Set());
    setLoadingMore(false);
    setLoadMoreError(null);
  }, [workspaceId]);

  if (!activeWorkspace || panes.length === 0) return null;

  // Single pure-function rollup shared with BoardView (zero state divergence)
  const orderedRuntimes = orderPanesByWorkspace(paneRuntimes, panes);
  const runningCount = orderedRuntimes.filter((p) => p.status !== 'exited').length;
  const briefingStats = computeMorningBriefingStats(tasks, orderedRuntimes, recentPatrolRuns);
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
  const hasAttentionAlerts =
    readyTasks.length > 0 ||
    blockedPanes.length > 0 ||
    waitingPanes.length > 0 ||
    escalatedTasks.length > 0 ||
    unseenDonePanes.length > 0;
  const isSlimQuietBar = !hasAttentionAlerts;

  const totalHandoffCount = Math.max(handoffs.length, handoffsTotal ?? 0);
  const visibleHandoffs = handoffs.slice(0, visibleCount);
  const shownHandoffCount = visibleHandoffs.length;
  const hasMoreLoaded = handoffs.length > visibleCount;
  const hasMoreRemote = handoffsTotal !== null && handoffs.length < handoffsTotal;
  const hasMoreHandoffs = hasMoreLoaded || hasMoreRemote;
  const remainingHandoffCount = Math.max(0, totalHandoffCount - shownHandoffCount);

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
    if (handoffs.length >= nextVisible || !hasMoreRemote) {
      setVisibleCount(nextVisible);
      return;
    }
    setLoadingMore(true);
    try {
      await loadMoreHandoffs(Math.max(HANDOFF_PAGE_SIZE, nextVisible - handoffs.length));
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

  // 时间线：带标题、计数与关闭键的列表，放在气泡弹层里；动作按钮先关上弹层再跳转
  const renderTimeline = (close: () => void) => (
    <>
      <div className="sticky top-0 z-10 -mx-3 -mt-3 mb-2 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-12 font-semibold text-[var(--text-primary)]">
          <Activity className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          <span>{t('panes.handoff.activityTitle')}</span>
          <span
            data-testid="handoff-timeline-count"
            className="font-mono-code tabular-nums font-normal text-[var(--text-muted)]"
          >
            {totalHandoffCount > 0
              ? t('panes.handoff.showingCount', {
                  shown: shownHandoffCount,
                  total: totalHandoffCount,
                })
              : '(0)'}
          </span>
        </div>
        <Tooltip content={t('panes.handoff.closeActivityTitle')}>
          <Button
            variant="secondary"
            size="sm"
            iconOnly
            onClick={close}
            aria-label={t('panes.handoff.closeActivityTitle')}
          >
            <X />
          </Button>
        </Tooltip>
      </div>

      <div className="space-y-1.5">
        {handoffs.length === 0 ? (
          <EmptyState icon={<Activity />} title={t('panes.handoff.activityEmpty')} />
        ) : (
          <>
            {visibleHandoffs.map((h) => {
              const targetPane = panes.find((p) => p.id === h.toPaneId);
              const targetName = targetPane?.name ?? getRoleLabel(h.toRole, locale);
              const linkedTask = h.taskId ? tasks.find((item) => item.id === h.taskId) : undefined;
              const deliveryMeta = HANDOFF_DELIVERY_META[h.deliveryStatus];
              const errorText = h.deliveryError || h.error;
              const isErrorExpanded = expandedErrorIds.has(h.id);
              const isItemExpanded = expandedItemIds.has(h.id);
              const errorTextId = `handoff-error-text-${h.id}`;
              const itemDetailId = `handoff-detail-${h.id}`;
              return (
                <div
                  key={h.id}
                  data-testid={`handoff-item-${h.id}`}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-12"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono-code font-medium uppercase text-[var(--text-secondary)]">
                          {formatFromRole(h.fromRole)}
                        </span>
                        <ArrowRight className="size-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                        <span className="font-medium text-[var(--text-primary)]">{targetName}</span>
                        <Badge>{getHandoffKindLabel(h.kind, locale)}</Badge>
                        {h.round !== undefined && h.maxRounds !== undefined && (
                          <Badge className="font-mono-code tabular-nums">
                            R{h.round}/{h.maxRounds}
                          </Badge>
                        )}
                        {h.escalatedToAdvisor && (
                          <Badge tone="danger">
                            <AlertTriangle aria-hidden="true" />
                            {t('panes.handoff.escalated')}
                          </Badge>
                        )}
                        {/* 投递状态的配色还在 utils/format.ts 的 HANDOFF_DELIVERY_META 里，等它改成 tone 后换 Badge */}
                        <span
                          className={`whitespace-nowrap rounded-sm px-1.5 py-0.5 text-12 ${deliveryMeta.className}`}
                        >
                          {getHandoffDeliveryLabel(h.deliveryStatus, locale)}
                        </span>
                      </div>

                      <div className="flex items-start gap-1.5">
                        <button
                          type="button"
                          data-testid={`handoff-item-toggle-${h.id}`}
                          aria-expanded={isItemExpanded}
                          aria-controls={itemDetailId}
                          onClick={() => toggleItemExpanded(h.id)}
                          className="focus-ring group flex min-h-6 min-w-0 flex-1 cursor-pointer items-start justify-between gap-1.5 rounded-sm px-0.5 py-0.5 text-left text-[var(--text-secondary)] transition-colors duration-150 ease-[var(--ease)] hover:text-[var(--text-primary)]"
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
                          <span className="inline-flex shrink-0 items-center gap-0.5 text-[var(--text-muted)] group-hover:text-[var(--text-primary)]">
                            <span className="sr-only">
                              {isItemExpanded
                                ? t('panes.handoff.collapseMessage')
                                : t('panes.handoff.expandMessage')}
                            </span>
                            {isItemExpanded ? (
                              <ChevronUp className="size-3" aria-hidden="true" />
                            ) : (
                              <ChevronDown className="size-3" aria-hidden="true" />
                            )}
                          </span>
                        </button>
                      </div>

                      {isItemExpanded && (linkedTask || targetPane) && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                          {linkedTask && (
                            <Button
                              variant="tinted"
                              size="sm"
                              data-testid={`handoff-open-task-${h.id}`}
                              onClick={() => {
                                close();
                                setSelectedTaskId(linkedTask.id);
                                setActiveView('board');
                              }}
                            >
                              <span>
                                {typeof linkedTask.seq === 'number'
                                  ? `#${linkedTask.seq}`
                                  : t('panes.handoff.openTask')}
                              </span>
                              <ArrowUpRight aria-hidden="true" />
                            </Button>
                          )}
                          {targetPane && (
                            <Button
                              variant="secondary"
                              size="sm"
                              data-testid={`handoff-jump-pane-${h.id}`}
                              onClick={() => {
                                close();
                                jumpToPane(targetPane.id);
                              }}
                            >
                              <Terminal aria-hidden="true" />
                              <span>{t('panes.handoff.openPane', { name: targetPane.name })}</span>
                            </Button>
                          )}
                        </div>
                      )}

                      {errorText && (
                        // 历史记录里的投递错误不是新发生的，不用 alert 播报
                        <Notice tone="danger" role={undefined} data-testid={`handoff-error-${h.id}`}>
                          <p
                            id={errorTextId}
                            data-testid={isErrorExpanded ? `handoff-error-full-${h.id}` : `handoff-error-preview-${h.id}`}
                            className={
                              isErrorExpanded
                                ? 'whitespace-pre-wrap break-words [overflow-wrap:anywhere]'
                                : 'truncate'
                            }
                          >
                            {errorText}
                          </p>
                          <Button
                            variant="secondary"
                            size="sm"
                            data-testid={`handoff-error-toggle-${h.id}`}
                            aria-expanded={isErrorExpanded}
                            aria-controls={errorTextId}
                            onClick={() => toggleErrorExpanded(h.id)}
                            className="mt-1"
                          >
                            {isErrorExpanded ? (
                              <>
                                <ChevronUp aria-hidden="true" />
                                <span>{t('panes.handoff.collapseError')}</span>
                              </>
                            ) : (
                              <>
                                <ChevronDown aria-hidden="true" />
                                <span>{t('panes.handoff.expandError')}</span>
                              </>
                            )}
                          </Button>
                        </Notice>
                      )}
                    </div>
                    <span className="tabular-nums shrink-0 whitespace-nowrap text-[var(--text-muted)]">
                      {formatRelativeTime(h.createdAt, locale)}
                    </span>
                  </div>
                </div>
              );
            })}

            {loadMoreError && (
              <Notice
                tone="danger"
                data-testid="handoff-load-more-error"
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="handoff-load-more-retry"
                    onClick={() => void handleLoadEarlier()}
                  >
                    {t('panes.handoff.retryLoadMore')}
                  </Button>
                }
              >
                {loadMoreError}
              </Notice>
            )}

            {hasMoreHandoffs && (
              <Button
                variant="secondary"
                size="md"
                data-testid="handoff-load-more"
                disabled={loadingMore}
                onClick={() => void handleLoadEarlier()}
                className="w-full"
              >
                {loadingMore && <Loader2 className="animate-spin" aria-hidden="true" />}
                <span className="tabular-nums">
                  {loadingMore
                    ? t('panes.handoff.loadingMore')
                    : t('panes.handoff.loadEarlier', {
                        remaining: remainingHandoffCount,
                      })}
                </span>
              </Button>
            )}
          </>
        )}
      </div>
    </>
  );

  return (
    <div
      data-testid="quick-handoff-bar"
      className={`shrink-0 border-t transition-colors duration-150 ease-[var(--ease)] ${
        isSlimQuietBar
          ? 'border-[var(--border-subtle)]/50 bg-[var(--bg-app)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-rail)]'
      }`}
    >
      <div
        data-testid="panes-status-bar"
        data-quiet={isSlimQuietBar ? 'true' : 'false'}
        className={`flex min-h-7 items-center justify-between gap-2 px-2.5 text-12 ${
          isSlimQuietBar ? 'text-[var(--text-faint)]' : 'text-[var(--text-muted)]'
        }`}
      >
        {/* Left: Attention Exceptions first (Blocked → Waiting → Ready → Escalated → Unseen Done), then quiet Branch + Running Ratio */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 py-0.5">
          {blockedPanes.length > 0 && nextBlockedPane && (
            <Tooltip
              content={t('briefing.cyclePaneTitle', {
                name: nextBlockedPane.name,
                status: getPaneStatusLabel('blocked', locale),
              })}
            >
              <button
                type="button"
                data-testid="status-blocked-panes"
                onClick={() => jumpToPane(nextBlockedPane.paneId)}
                className={STATUS_PILL_BUTTON}
              >
                <Badge tone="danger">
                  <AlertTriangle aria-hidden="true" />
                  <span className="tabular-nums">
                    {t('briefing.blockedCount', { count: blockedPanes.length })}
                  </span>
                </Badge>
              </button>
            </Tooltip>
          )}

          {waitingPanes.length > 0 && nextWaitingPane && (
            <Tooltip
              content={t('briefing.cyclePaneTitle', {
                name: nextWaitingPane.name,
                status: getPaneStatusLabel('waiting_input', locale),
              })}
            >
              <button
                type="button"
                data-testid="status-waiting-panes"
                onClick={() => jumpToPane(nextWaitingPane.paneId)}
                className={STATUS_PILL_BUTTON}
              >
                <Badge tone="warn">
                  <Clock aria-hidden="true" />
                  <span className="tabular-nums">
                    {t('briefing.waitingInputCount', { count: waitingPanes.length })}
                  </span>
                </Badge>
              </button>
            </Tooltip>
          )}

          {readyTasks.length > 0 && (
            <button
              type="button"
              data-testid="status-ready-merge"
              onClick={() => {
                setSelectedTaskId(readyTasks[0]!.id);
                setActiveView('board');
              }}
              className={STATUS_PILL_BUTTON}
            >
              <Badge tone="ok">
                <CheckCircle2 aria-hidden="true" />
                <span className="tabular-nums">
                  {t('briefing.readyToMerge', { count: readyTasks.length })}
                </span>
              </Badge>
            </button>
          )}

          {escalatedTasks.length > 0 && (
            <button
              type="button"
              data-testid="status-escalated-tasks"
              onClick={() => {
                setSelectedTaskId(escalatedTasks[0]!.id);
                setActiveView('board');
              }}
              className={STATUS_PILL_BUTTON}
            >
              <Badge tone="danger">
                <AlertTriangle aria-hidden="true" />
                <span className="tabular-nums">
                  {t('briefing.escalatedCount', { count: escalatedTasks.length })}
                </span>
              </Badge>
            </button>
          )}

          {unseenDonePanes.length > 0 && nextUnseenPane && (
            <Tooltip content={t('briefing.unseenDoneTitle', { name: nextUnseenPane.name })}>
              <button
                type="button"
                data-testid="status-unseen-done"
                onClick={() => jumpToPane(nextUnseenPane.paneId)}
                className={STATUS_PILL_BUTTON}
              >
                <Badge tone="ok">
                  <CheckCircle2 aria-hidden="true" />
                  <span className="tabular-nums">
                    {t('briefing.unseenDoneCount', { count: unseenDonePanes.length })}
                  </span>
                </Badge>
              </button>
            </Tooltip>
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
            <GitBranch className="size-3 shrink-0 text-[var(--text-faint)]" aria-hidden="true" />
            <span className="font-mono-code max-w-[7.5rem] truncate text-[var(--text-secondary)]">
              {activeWorkspace.defaultBranch}
            </span>
            {activeWorkspace.worktreeEnabled && (
              <span className="hidden text-[var(--text-muted)] sm:inline">
                · {t('topbar.worktreeTag')}
              </span>
            )}
          </span>

          <span aria-hidden="true" className="hidden h-3 w-px bg-[var(--border-subtle)] sm:inline" />

          <span
            data-testid="status-running-ratio"
            className="font-mono-code tabular-nums hidden shrink-0 text-[var(--text-muted)] sm:inline"
          >
            {t('settings.workspaces.runningRatio', {
              running: runningCount,
              total: panes.length,
            })}
          </span>
        </div>

        {totalHandoffCount > 0 && (
          // 换工作区或视图隐藏时重新挂载，弹层随之关闭
          <Popover
            key={`${workspaceId}:${isViewVisible ? 'visible' : 'hidden'}`}
            aria-label={t('panes.handoff.activityTitle')}
            testId="handoff-timeline"
            align="end"
            minWidth={540}
            maxWidth={540}
            trigger={(props) => (
              <Button
                {...props}
                variant="secondary"
                size="sm"
                data-testid="toggle-handoff-timeline"
                title={t('panes.handoff.activityToggleTitle')}
              >
                <Activity aria-hidden="true" />
                <span className="hidden sm:inline">{t('panes.handoff.activity')}</span>
                <span className="font-mono-code tabular-nums text-[var(--text-muted)]">
                  ({totalHandoffCount})
                </span>
              </Button>
            )}
          >
            {(close) => renderTimeline(close)}
          </Popover>
        )}
      </div>
    </div>
  );
}
