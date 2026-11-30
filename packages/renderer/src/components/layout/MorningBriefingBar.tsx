import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type { PaneStatus } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { computeMorningBriefingStats } from '../../utils/briefing';

const BRIEFING_COLLAPSED_STORAGE_KEY = '24hours:briefingCollapsed';

const PANE_STATUS_KEYS: Record<PaneStatus, TranslationKey> = {
  working: 'shell.paneStatus.working',
  idle: 'shell.paneStatus.idle',
  waiting_input: 'shell.paneStatus.waiting_input',
  blocked: 'shell.paneStatus.blocked',
  done: 'shell.paneStatus.done',
  exited: 'shell.paneStatus.exited',
};

function readCollapsedInitial(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      window.localStorage.getItem(BRIEFING_COLLAPSED_STORAGE_KEY) === '1'
    );
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(BRIEFING_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
    }
  } catch {
    // ignore storage errors
  }
}

export function MorningBriefingBar() {
  const { t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const tasks = useAppStore((s) => s.tasks);
  const panes = useAppStore((s) => s.panes);
  const recentPatrolRuns = useAppStore((s) => s.recentPatrolRuns);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const setSelectedTaskId = useAppStore((s) => s.setSelectedTaskId);
  const jumpToPane = useAppStore((s) => s.jumpToPane);

  const [collapsed, setCollapsed] = useState<boolean>(readCollapsedInitial);

  const stats = useMemo(
    () => computeMorningBriefingStats(tasks, panes, recentPatrolRuns),
    [tasks, panes, recentPatrolRuns],
  );

  const attentionCount =
    stats.readyTasks.length + stats.needsAttentionPanes.length + stats.escalatedTasks.length;

  // Zero-height when quiet — never dedicate a banner to announce "All quiet"
  if (!activeWorkspace || attentionCount === 0) return null;

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    writeCollapsed(next);
  };

  const openBoardTask = (taskId: string) => {
    setActiveView('board');
    setSelectedTaskId(taskId);
  };

  const patrolReadout =
    stats.patrolTotalRuns > 0
      ? stats.patrolQuietRuns === stats.patrolTotalRuns
        ? t('briefing.patrolAllQuiet', {
            quiet: stats.patrolQuietRuns,
            total: stats.patrolTotalRuns,
          })
        : t('briefing.patrolRate', {
            quiet: stats.patrolQuietRuns,
            total: stats.patrolTotalRuns,
            pct: stats.patrolQuietRatePct.toFixed(0),
          })
      : t('briefing.noPatrols');

  const patrolTooltip =
    stats.patrolTotalRuns > 0
      ? t('briefing.patrolTooltip', {
          quiet: stats.patrolQuietRuns,
          total: stats.patrolTotalRuns,
          pct: stats.patrolQuietRatePct.toFixed(1),
        })
      : t('briefing.patrolTooltipEmpty');

  if (collapsed) {
    return (
      <div
        data-testid="morning-briefing"
        data-collapsed="true"
        className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-rail)] px-3 text-[0.6875rem] text-[var(--text-muted)]"
      >
        <div className="flex min-w-0 items-center gap-2 truncate">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
          <span className="tabular-nums truncate text-[var(--text-secondary)]">
            {attentionCount === 1
              ? t('briefing.attentionSummaryOne')
              : t('briefing.attentionSummaryMany', { count: attentionCount })}
          </span>
        </div>
        <button
          type="button"
          data-testid="briefing-collapse-toggle"
          onClick={toggleCollapsed}
          title={t('briefing.expandTitle')}
          aria-label={t('briefing.expandAria')}
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <span>{t('briefing.show')}</span>
          <ChevronDown className="h-3 w-3" />
        </button>
      </div>
    );
  }

  const allBlockedOnly =
    stats.needsAttentionPanes.length > 0 &&
    stats.needsAttentionPanes.every((p) => p.status === 'blocked');

  const actionLinks: Array<{ key: string; node: ReactNode }> = [];

  if (stats.readyTasks.length > 0) {
    actionLinks.push({
      key: 'ready',
      node: (
        <button
          type="button"
          data-testid="briefing-ready-chip"
          onClick={() => openBoardTask(stats.readyTasks[0].id)}
          title={t('briefing.inspectReadyTitle', { title: stats.readyTasks[0].title })}
          className="inline-flex shrink-0 items-center gap-1.5 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
          <span className="tabular-nums">
            {t('briefing.readyToMerge', { count: stats.readyTasks.length })}
          </span>
        </button>
      ),
    });
  }

  if (stats.needsAttentionPanes.length > 0) {
    const firstAttentionPane = stats.needsAttentionPanes[0];
    const firstAttentionStatus = t(
      PANE_STATUS_KEYS[firstAttentionPane.status] ?? 'shell.paneStatus.waiting_input',
    );
    actionLinks.push({
      key: 'attention',
      node: (
        <button
          type="button"
          data-testid="briefing-attention-chip"
          onClick={() => jumpToPane(firstAttentionPane.paneId)}
          title={t('briefing.jumpPaneTitle', {
            name: firstAttentionPane.name,
            status: firstAttentionStatus,
          })}
          className="inline-flex shrink-0 items-center gap-1.5 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
          <span className="tabular-nums">
            {allBlockedOnly
              ? t('briefing.blockedCount', { count: stats.needsAttentionPanes.length })
              : t('briefing.waitingInputCount', { count: stats.needsAttentionPanes.length })}
          </span>
        </button>
      ),
    });
  }

  if (stats.escalatedTasks.length > 0) {
    actionLinks.push({
      key: 'escalated',
      node: (
        <button
          type="button"
          data-testid="briefing-escalated-chip"
          onClick={() => openBoardTask(stats.escalatedTasks[0].id)}
          title={t('briefing.inspectEscalatedTitle', { title: stats.escalatedTasks[0].title })}
          className="inline-flex shrink-0 items-center gap-1.5 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500" />
          <span className="tabular-nums">
            {t('briefing.escalatedCount', { count: stats.escalatedTasks.length })}
          </span>
        </button>
      ),
    });
  }

  return (
    <div
      data-testid="morning-briefing"
      data-collapsed="false"
      className="flex h-7 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-rail)] px-3"
    >
      <div className="flex min-w-0 items-center gap-2 overflow-x-auto">
        {actionLinks.map((entry, idx) => (
          <Fragment key={entry.key}>
            {idx > 0 && (
              <span aria-hidden="true" className="text-[var(--text-faint)]">
                ·
              </span>
            )}
            {entry.node}
          </Fragment>
        ))}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          data-testid="briefing-patrol-chip"
          onClick={() => setActiveView('patrols')}
          title={patrolTooltip}
          className="font-mono-code tabular-nums hidden text-[0.65625rem] text-[var(--text-muted)] transition hover:text-[var(--text-primary)] sm:inline"
        >
          {patrolReadout}
        </button>
        <button
          type="button"
          data-testid="briefing-collapse-toggle"
          onClick={toggleCollapsed}
          title={t('briefing.collapseAria')}
          aria-label={t('briefing.collapseAria')}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <ChevronUp className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}
