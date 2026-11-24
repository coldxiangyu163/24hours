import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useAppStore } from '../../store/appStore';
import { computeMorningBriefingStats } from '../../utils/briefing';

const BRIEFING_COLLAPSED_STORAGE_KEY = '24hours:briefingCollapsed';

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
        ? `${stats.patrolQuietRuns}/${stats.patrolTotalRuns} quiet · 0 tok`
        : `${stats.patrolQuietRuns}/${stats.patrolTotalRuns} quiet · ${stats.patrolQuietRatePct.toFixed(0)}% 0-tok`
      : '0 patrols';

  const patrolTooltip =
    stats.patrolTotalRuns > 0
      ? `Open 24h Patrols (${stats.patrolQuietRuns}/${stats.patrolTotalRuns} quiet · ${stats.patrolQuietRatePct.toFixed(1)}% 0-token saved)`
      : 'Open 24h Patrols & Triggers';

  if (collapsed) {
    return (
      <div
        data-testid="morning-briefing"
        data-collapsed="true"
        className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-rail)] px-3 text-[11px] text-[var(--text-muted)]"
      >
        <div className="flex min-w-0 items-center gap-2 truncate">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
          <span className="tabular-nums truncate text-[var(--text-secondary)]">
            {attentionCount} item{attentionCount === 1 ? '' : 's'} need attention
          </span>
        </div>
        <button
          type="button"
          data-testid="briefing-collapse-toggle"
          onClick={toggleCollapsed}
          title="Expand briefing"
          aria-label="Expand 24h briefing"
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <span>Show</span>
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
          title={`Inspect first ready task: ${stats.readyTasks[0].title}`}
          className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
          <span className="tabular-nums">{stats.readyTasks.length} Ready to Merge</span>
        </button>
      ),
    });
  }

  if (stats.needsAttentionPanes.length > 0) {
    actionLinks.push({
      key: 'attention',
      node: (
        <button
          type="button"
          data-testid="briefing-attention-chip"
          onClick={() => jumpToPane(stats.needsAttentionPanes[0].paneId)}
          title={`Jump to pane: ${stats.needsAttentionPanes[0].name} (${stats.needsAttentionPanes[0].status})`}
          className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
          <span className="tabular-nums">
            {stats.needsAttentionPanes.length} {allBlockedOnly ? 'Blocked' : 'Waiting Input'}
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
          title={`Inspect escalated task: ${stats.escalatedTasks[0].title}`}
          className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500" />
          <span className="tabular-nums">{stats.escalatedTasks.length} Escalated</span>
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
          className="font-mono-code tabular-nums hidden text-[10.5px] text-[var(--text-muted)] transition hover:text-[var(--text-primary)] sm:inline"
        >
          {patrolReadout}
        </button>
        <button
          type="button"
          data-testid="briefing-collapse-toggle"
          onClick={toggleCollapsed}
          title="Collapse 24h briefing"
          aria-label="Collapse 24h briefing"
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <ChevronUp className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}
