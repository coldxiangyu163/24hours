import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  GitMerge,
  Radar,
  Terminal,
} from 'lucide-react';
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

  if (!activeWorkspace) return null;

  const attentionCount =
    stats.readyTasks.length + stats.needsAttentionPanes.length + stats.escalatedTasks.length;

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    writeCollapsed(next);
  };

  const openBoardTask = (taskId: string) => {
    setActiveView('board');
    setSelectedTaskId(taskId);
  };

  const patrolSummaryText =
    stats.patrolTotalRuns > 0
      ? `${stats.patrolQuietRuns}/${stats.patrolTotalRuns} quiet · ${stats.patrolQuietRatePct.toFixed(1)}% 0-token saved`
      : '0 patrol runs';

  // Minimal single-line bar when collapsed or when workspace is completely quiet
  if (collapsed) {
    return (
      <div
        data-testid="morning-briefing"
        data-collapsed="true"
        className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-rail)]/80 px-3 py-1 text-[11px] text-[var(--text-muted)] sm:px-4"
      >
        <div className="flex min-w-0 items-center gap-2 truncate">
          <span className="font-semibold text-[var(--text-secondary)]">24h Briefing</span>
          <span className="truncate">
            {attentionCount > 0
              ? `${attentionCount} item${attentionCount === 1 ? '' : 's'} need attention`
              : 'All quiet'}
            {stats.patrolTotalRuns > 0 ? ` · ${patrolSummaryText}` : ''}
          </span>
        </div>
        <button
          type="button"
          data-testid="briefing-collapse-toggle"
          onClick={toggleCollapsed}
          aria-label="Expand 24h briefing"
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <span>Expand</span>
          <ChevronDown className="h-3 w-3" />
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="morning-briefing"
      data-collapsed="false"
      className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 sm:px-4 ${
        attentionCount > 0
          ? 'bg-[var(--bg-surface)]/95 py-1.5'
          : 'bg-[var(--bg-rail)]/65 py-1'
      }`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
        <span className="mr-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          24h Briefing
        </span>

        {attentionCount === 0 && (
          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
            <CheckCircle2 className="h-3 w-3 text-emerald-500/80" />
            <span>All quiet</span>
          </span>
        )}

        {stats.readyTasks.length > 0 && (
          <button
            type="button"
            data-testid="briefing-ready-chip"
            onClick={() => openBoardTask(stats.readyTasks[0].id)}
            title={`Inspect first ready task: ${stats.readyTasks[0].title}`}
            className="inline-flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-medium text-emerald-700 transition hover:bg-emerald-500/20 dark:text-emerald-300"
          >
            <GitMerge className="h-3 w-3" />
            <span>
              {stats.readyTasks.length} Ready to Merge
            </span>
          </button>
        )}

        {stats.needsAttentionPanes.length > 0 && (
          <button
            type="button"
            data-testid="briefing-attention-chip"
            onClick={() => jumpToPane(stats.needsAttentionPanes[0].paneId)}
            title={`Jump to pane: ${stats.needsAttentionPanes[0].name} (${stats.needsAttentionPanes[0].status})`}
            className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/12 px-2 py-0.5 font-medium text-amber-700 transition hover:bg-amber-500/20 dark:text-amber-300"
          >
            <Terminal className="h-3 w-3" />
            <span>
              {stats.needsAttentionPanes.length} Waiting / Blocked
            </span>
          </button>
        )}

        {stats.escalatedTasks.length > 0 && (
          <button
            type="button"
            data-testid="briefing-escalated-chip"
            onClick={() => openBoardTask(stats.escalatedTasks[0].id)}
            title={`Inspect escalated task: ${stats.escalatedTasks[0].title}`}
            className="inline-flex items-center gap-1 rounded-full border border-rose-500/35 bg-rose-500/12 px-2 py-0.5 font-medium text-rose-600 transition hover:bg-rose-500/20 dark:text-rose-300"
          >
            <AlertTriangle className="h-3 w-3" />
            <span>
              {stats.escalatedTasks.length} Escalated
            </span>
          </button>
        )}

        <button
          type="button"
          data-testid="briefing-patrol-chip"
          onClick={() => setActiveView('patrols')}
          title="Open 24h Patrols & Triggers"
          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium transition ${
            stats.patrolTotalRuns > 0
              ? 'border-cyan-500/30 bg-cyan-500/10 text-cyan-700 hover:bg-cyan-500/18 dark:text-cyan-300'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
          }`}
        >
          <Radar className="h-3 w-3" />
          <span className="font-mono-code text-[10.5px]">{patrolSummaryText}</span>
        </button>
      </div>

      <button
        type="button"
        data-testid="briefing-collapse-toggle"
        onClick={toggleCollapsed}
        title="Collapse 24h briefing"
        aria-label="Collapse 24h briefing"
        className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
      >
        <ChevronUp className="h-3 w-3" />
      </button>
    </div>
  );
}
