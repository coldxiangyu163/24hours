import { GitBranch, Layers, Plus, RefreshCw, Shield } from 'lucide-react';
import { isDraftShieldActive } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { PANE_STATUS_META, ROLE_META } from '../../utils/format';

interface TopBarProps {
  nowMs: number;
  onQuickNewTask: () => void;
}

export function TopBar({ nowMs, onQuickNewTask }: TopBarProps) {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const panes = useAppStore((s) => s.panes);
  const activeView = useAppStore((s) => s.activeView);
  const focusedPaneId = useAppStore((s) => s.focusedPaneId);
  const focusPane = useAppStore((s) => s.focusPane);
  const refreshActiveWorkspace = useAppStore((s) => s.refreshActiveWorkspace);
  const loadingSnapshot = useAppStore((s) => s.loadingSnapshot);
  const setNewWorkspaceModalOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);

  // Merge declarative pane configs with live runtime states so pills always render in configured order
  const orderedPanes = (activeWorkspace?.panes ?? [])
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((cfg) => ({
      config: cfg,
      runtime: panes.find((p) => p.paneId === cfg.id),
    }));

  return (
    <header
      data-testid="top-bar"
      className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4"
    >
      {/* Left: Workspace & Git branch / worktree metadata */}
      <div className="flex min-w-0 items-center gap-2.5">
        {activeWorkspace ? (
          <>
            <h1 className="truncate text-sm font-semibold tracking-tight text-[var(--text-primary)]">
              {activeWorkspace.name}
            </h1>
            <span className="hidden items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] sm:inline-flex">
              <GitBranch className="h-3 w-3 text-emerald-500" />
              <span className="font-mono-code">{activeWorkspace.defaultBranch}</span>
            </span>
            {activeWorkspace.worktreeEnabled && (
              <span
                className="hidden items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300 md:inline-flex"
                title="Isolated git worktree enabled — main checkout stays clean"
              >
                <Layers className="h-3 w-3" />
                <span>worktree</span>
              </span>
            )}
          </>
        ) : (
          <span className="text-sm font-medium text-[var(--text-secondary)]">
            Welcome to 24hours
          </span>
        )}
      </div>

      {/* Center: Clickable Live Pane Status Pills (jump straight to terminal from ANY view) */}
      <div
        data-testid="top-pane-pills"
        className="flex min-w-0 flex-1 items-center justify-center gap-1.5 overflow-x-auto py-1"
      >
        {orderedPanes.map(({ config, runtime }) => {
          const status = runtime?.status ?? 'exited';
          const roleMeta = ROLE_META[config.role] ?? ROLE_META.custom;
          const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
          const isCurrentFocus = activeView === 'panes' && focusedPaneId === config.id;
          const shieldActive = isDraftShieldActive(
            runtime?.lastHumanInputAt,
            activeWorkspace?.draftWaitMs,
            nowMs,
          );

          return (
            <button
              key={config.id}
              type="button"
              data-testid={`pane-pill-${config.id}`}
              data-pane-role={config.role}
              data-pane-status={status}
              onClick={() => focusPane(config.id, true)}
              title={`Jump to ${config.name} (${config.role} · ${config.adapterId}) — ${statusMeta.label}`}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                isCurrentFocus
                  ? roleMeta.pillActiveClass
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span className={`h-2 w-2 rounded-full ${statusMeta.dotClass}`} />
              <span className="font-mono-code text-[10px] font-semibold uppercase tracking-wide opacity-75">
                {roleMeta.shortLabel}
              </span>
              <span className="max-w-24 truncate">{config.name}</span>
              {shieldActive && (
                <Shield
                  className="h-3 w-3 text-amber-500"
                  aria-label="Human-Typing Shield active"
                />
              )}
            </button>
          );
        })}
      </div>

      {/* Right: Quick contextual actions */}
      <div className="flex shrink-0 items-center gap-1.5">
        {activeWorkspace ? (
          <>
            <button
              type="button"
              data-testid="topbar-new-task"
              onClick={onQuickNewTask}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-app)]"
            >
              <Plus className="h-3.5 w-3.5 text-emerald-500" />
              <span className="hidden sm:inline">Task</span>
            </button>
            <button
              type="button"
              onClick={() => void refreshActiveWorkspace()}
              className="rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              title="Refresh workspace state"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingSnapshot ? 'animate-spin' : ''}`} />
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => setNewWorkspaceModalOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-500"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New Workspace</span>
          </button>
        )}
      </div>
    </header>
  );
}
