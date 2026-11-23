import { useEffect, useState } from 'react';
import { GitBranch, Layers, Menu, Plus, RefreshCw, Search, Shield } from 'lucide-react';
import { DEFAULT_DRAFT_WAIT_MS } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { PANE_STATUS_META, ROLE_META } from '../../utils/format';

interface TopBarProps {
  onQuickNewTask: () => void;
  onOpenCommandPalette: () => void;
  onOpenMobileNav: () => void;
}

function resolveDraftShieldUntilMs(
  draftProtectedUntil: string | undefined,
  lastHumanInputAt: string | undefined,
  draftWaitMs: number,
): number | null {
  if (draftProtectedUntil) {
    const parsed = Date.parse(draftProtectedUntil);
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (lastHumanInputAt && draftWaitMs > 0) {
    const lastMs = Date.parse(lastHumanInputAt);
    if (!Number.isNaN(lastMs)) return lastMs + draftWaitMs;
  }
  return null;
}

interface DraftShieldTimerProps {
  draftShieldUntil: number | null;
}

/**
 * Self-contained leaf countdown badge for the Human-Typing Shield.
 * Runs a local 1000ms interval ONLY while `draftShieldUntil` is in the future,
 * keeping TopBar and App completely free of idle 1Hz re-renders.
 */
function DraftShieldTimer({ draftShieldUntil }: DraftShieldTimerProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (draftShieldUntil === null) return;
    const current = Date.now();
    setNowMs(current);
    if (draftShieldUntil <= current) return;

    const timer = window.setInterval(() => {
      const next = Date.now();
      setNowMs(next);
      if (next >= draftShieldUntil) {
        window.clearInterval(timer);
      }
    }, 1000);

    return () => window.clearInterval(timer);
  }, [draftShieldUntil]);

  if (draftShieldUntil === null) return null;
  const remainingMs = draftShieldUntil - nowMs;
  if (remainingMs <= 0) return null;

  const remainingSec = Math.ceil(remainingMs / 1000);

  return (
    <span
      className="inline-flex items-center gap-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
      title={`Human-Typing Shield active (${remainingSec}s remaining)`}
      aria-label="Human-Typing Shield active"
    >
      <Shield className="h-3 w-3 text-amber-500" />
      <span className="font-mono-code hidden sm:inline">{remainingSec}s</span>
    </span>
  );
}

export function TopBar({
  onQuickNewTask,
  onOpenCommandPalette,
  onOpenMobileNav,
}: TopBarProps) {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const panes = useAppStore((s) => s.panes);
  const activeView = useAppStore((s) => s.activeView);
  const focusedPaneId = useAppStore((s) => s.focusedPaneId);
  const jumpToPane = useAppStore((s) => s.jumpToPane);
  const refreshActiveWorkspace = useAppStore((s) => s.refreshActiveWorkspace);
  const loadingSnapshot = useAppStore((s) => s.loadingSnapshot);
  const setNewWorkspaceModalOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);

  const draftWaitMs = activeWorkspace?.draftWaitMs ?? DEFAULT_DRAFT_WAIT_MS;

  // Merge declarative pane configs with live runtime states so pills always render in configured order
  const orderedPanes = (activeWorkspace?.panes ?? [])
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((cfg) => ({
      config: cfg,
      runtime: panes.find((p) => p.paneId === cfg.id),
    }));

  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
  const modKey = isMac ? '⌘K' : 'Ctrl+K';

  return (
    <header
      data-testid="top-bar"
      className="flex h-12 w-full max-w-full shrink-0 items-center justify-between gap-1.5 overflow-hidden border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 sm:gap-3 sm:px-4"
    >
      {/* Left: Mobile drawer trigger + Workspace & Git metadata */}
      <div className="flex min-w-0 shrink-0 items-center gap-1.5 sm:gap-2.5">
        <button
          type="button"
          data-testid="mobile-nav-toggle"
          onClick={onOpenMobileNav}
          aria-label="Open navigation menu"
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] md:hidden"
        >
          <Menu className="h-4 w-4" />
        </button>

        {activeWorkspace ? (
          <>
            <h1 className="max-w-[92px] truncate text-xs font-semibold tracking-tight text-[var(--text-primary)] sm:max-w-[180px] sm:text-sm">
              {activeWorkspace.name}
            </h1>
            <span className="hidden items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] sm:inline-flex">
              <GitBranch className="h-3 w-3 text-emerald-500" />
              <span className="font-mono-code max-w-[100px] truncate">
                {activeWorkspace.defaultBranch}
              </span>
            </span>
            {activeWorkspace.worktreeEnabled && (
              <span
                className="hidden items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300 lg:inline-flex"
                title="Isolated git worktree enabled — main checkout stays clean"
              >
                <Layers className="h-3 w-3" />
                <span>worktree</span>
              </span>
            )}
          </>
        ) : (
          <span className="truncate text-xs font-medium text-[var(--text-secondary)] sm:text-sm">
            Welcome to 24hours
          </span>
        )}
      </div>

      {/* Center: Clickable Live Pane Status Pills (jump straight to terminal from ANY view) */}
      <div
        data-testid="top-pane-pills"
        className="flex min-w-0 flex-1 items-center justify-start gap-1 overflow-x-auto py-1 sm:justify-center sm:gap-1.5"
      >
        {orderedPanes.map(({ config, runtime }) => {
          const status = runtime?.status ?? 'exited';
          const roleMeta = ROLE_META[config.role] ?? ROLE_META.custom;
          const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
          const isCurrentFocus = activeView === 'panes' && focusedPaneId === config.id;
          const draftShieldUntil = resolveDraftShieldUntilMs(
            runtime?.draftProtectedUntil,
            runtime?.lastHumanInputAt,
            draftWaitMs,
          );

          return (
            <button
              key={config.id}
              type="button"
              data-testid={`pane-pill-${config.id}`}
              data-pane-role={config.role}
              data-pane-status={status}
              onClick={() => jumpToPane(config.id)}
              title={`Jump to ${config.name} (${config.role} · ${config.adapterId}) — ${statusMeta.label}`}
              className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition sm:gap-1.5 sm:px-2.5 sm:py-1 sm:text-xs ${
                isCurrentFocus
                  ? roleMeta.pillActiveClass
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span className={`h-2 w-2 rounded-full ${statusMeta.dotClass}`} />
              <span className="font-mono-code hidden text-[10px] font-semibold uppercase tracking-wide opacity-75 sm:inline">
                {roleMeta.shortLabel}
              </span>
              <span className="max-w-16 truncate sm:max-w-24">{config.name}</span>
              <DraftShieldTimer draftShieldUntil={draftShieldUntil} />
            </button>
          );
        })}
      </div>

      {/* Right: Command Palette & Quick contextual actions */}
      <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
        <button
          type="button"
          data-testid="command-palette-trigger"
          onClick={onOpenCommandPalette}
          title={`Command Palette (${modKey})`}
          aria-label="Open Command Palette"
          className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-xs text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <span className="hidden lg:inline">Commands</span>
          <kbd className="font-mono-code hidden rounded bg-[var(--bg-surface)] px-1 py-0.5 text-[10px] text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)] md:inline-block">
            {modKey}
          </kbd>
        </button>

        {activeWorkspace ? (
          <>
            <button
              type="button"
              data-testid="topbar-new-task"
              onClick={onQuickNewTask}
              title="New Task"
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-app)] sm:px-2.5"
            >
              <Plus className="h-3.5 w-3.5 text-emerald-500" />
              <span className="hidden sm:inline">Task</span>
            </button>
            <button
              type="button"
              onClick={() => void refreshActiveWorkspace()}
              className="rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              title="Refresh workspace state"
              aria-label="Refresh workspace state"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingSnapshot ? 'animate-spin' : ''}`} />
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => setNewWorkspaceModalOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-500 sm:px-3"
          >
            <Plus className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">New Workspace</span>
          </button>
        )}
      </div>
    </header>
  );
}
