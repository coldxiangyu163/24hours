import { useEffect, useState } from 'react';
import { GitBranch, Menu, Plus, RefreshCw, Search, Shield } from 'lucide-react';
import { DEFAULT_DRAFT_WAIT_MS, type PaneRole, type PaneStatus } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { PANE_STATUS_META } from '../../utils/format';

interface TopBarProps {
  onQuickNewTask: () => void;
  onOpenCommandPalette: () => void;
  onOpenMobileNav: () => void;
}

const PANE_STATUS_KEYS: Record<PaneStatus, TranslationKey> = {
  working: 'shell.paneStatus.working',
  idle: 'shell.paneStatus.idle',
  waiting_input: 'shell.paneStatus.waiting_input',
  blocked: 'shell.paneStatus.blocked',
  done: 'shell.paneStatus.done',
  exited: 'shell.paneStatus.exited',
};

const PANE_ROLE_KEYS: Record<PaneRole, TranslationKey> = {
  dev: 'shell.role.dev',
  review: 'shell.role.review',
  advisor: 'shell.role.advisor',
  custom: 'shell.role.custom',
};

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
  const { t } = useI18n();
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
      title={t('topbar.draftShieldTitle', { seconds: remainingSec })}
      aria-label={t('topbar.draftShieldAria')}
    >
      <Shield className="h-3 w-3 text-amber-500" />
      <span className="font-mono-code tabular-nums hidden sm:inline">{remainingSec}s</span>
    </span>
  );
}

export function TopBar({
  onQuickNewTask,
  onOpenCommandPalette,
  onOpenMobileNav,
}: TopBarProps) {
  const { t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const workspaces = useAppStore((s) => s.workspaces);
  const railCollapsed = useAppStore((s) => s.railCollapsed);
  const panes = useAppStore((s) => s.panes);
  const activeView = useAppStore((s) => s.activeView);
  const focusedPaneId = useAppStore((s) => s.focusedPaneId);
  const jumpToPane = useAppStore((s) => s.jumpToPane);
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
      className="flex h-11 w-full max-w-full shrink-0 items-center justify-between gap-2 overflow-hidden border-b border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 sm:gap-3 sm:px-3.5"
    >
      {/* Left: Mobile drawer trigger + quiet workspace/branch breadcrumb */}
      <div className="flex min-w-0 shrink-0 items-center gap-2">
        <button
          type="button"
          data-testid="mobile-nav-toggle"
          onClick={onOpenMobileNav}
          aria-label={t('topbar.openNavMenu')}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-default)] hover:text-[var(--text-primary)] md:hidden"
        >
          <Menu className="h-3.5 w-3.5" />
        </button>

        {activeWorkspace ? (
          <div className="flex min-w-0 items-center gap-1.5">
            {/* Show workspace name ONLY when desktop rail is collapsed or on mobile (< md) */}
            <h1
              className={`max-w-[110px] truncate text-[13px] font-semibold tracking-[-0.015em] text-[var(--text-primary)] sm:max-w-[180px] ${
                railCollapsed ? '' : 'md:hidden'
              }`}
            >
              {activeWorkspace.name}
            </h1>
            <span
              aria-hidden="true"
              className={`hidden text-[var(--text-faint)] sm:inline ${
                railCollapsed ? '' : 'md:hidden'
              }`}
            >
              /
            </span>
            <div
              className="hidden min-w-0 items-center gap-1.5 text-xs text-[var(--text-muted)] sm:flex"
              title={
                activeWorkspace.worktreeEnabled
                  ? t('topbar.branchWorktreeTooltip', { branch: activeWorkspace.defaultBranch })
                  : t('topbar.branchTooltip', { branch: activeWorkspace.defaultBranch })
              }
            >
              <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" />
              <span className="font-mono-code max-w-[140px] truncate text-[12px] text-[var(--text-secondary)]">
                {activeWorkspace.defaultBranch}
              </span>
              {activeWorkspace.worktreeEnabled && (
                <span className="hidden items-center gap-1 text-[11px] text-[var(--text-muted)] lg:inline-flex">
                  <span aria-hidden="true" className="text-[var(--text-faint)]">
                    ·
                  </span>
                  <span>{t('topbar.worktreeTag')}</span>
                </span>
              )}
            </div>
          </div>
        ) : (
          <span className="truncate text-xs font-medium text-[var(--text-muted)]">
            {t('topbar.welcome')}
          </span>
        )}
      </div>

      {/* Center: Clickable Live Pane Status Chips */}
      <div
        data-testid="top-pane-pills"
        className="flex min-w-0 flex-1 items-center justify-start gap-1 overflow-x-auto py-1 sm:justify-center"
      >
        {orderedPanes.map(({ config, runtime }) => {
          const status = runtime?.status ?? 'exited';
          const statusMeta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
          const statusLabel = t(PANE_STATUS_KEYS[status] ?? 'shell.paneStatus.exited');
          const roleLabel = t(PANE_ROLE_KEYS[config.role] ?? 'shell.role.custom');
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
              title={t('topbar.jumpToPaneTitle', {
                name: config.name,
                role: roleLabel,
                adapter: config.adapterId,
                status: statusLabel,
              })}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium transition ${
                isCurrentFocus
                  ? 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)]'
                  : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusMeta.dotClass}`} />
              <span className="max-w-20 truncate sm:max-w-28">{config.name}</span>
              <DraftShieldTimer draftShieldUntil={draftShieldUntil} />
            </button>
          );
        })}
      </div>

      {/* Right: Sync indicator (loading only), Command Palette & Quick contextual actions */}
      <div className="flex shrink-0 items-center gap-1.5">
        {loadingSnapshot && (
          <RefreshCw
            className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--text-muted)]"
            aria-label={t('topbar.refreshingWorkspace')}
          />
        )}

        <button
          type="button"
          data-testid="command-palette-trigger"
          onClick={onOpenCommandPalette}
          title={t('topbar.commandPaletteTitle', { shortcut: modKey })}
          aria-label={t('topbar.openCommandPalette')}
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <span className="hidden lg:inline">{t('topbar.commands')}</span>
          <kbd className="font-mono-code hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[10px] leading-none text-[var(--text-muted)] md:inline-block">
            {modKey}
          </kbd>
        </button>

        {activeWorkspace ? (
          <button
            type="button"
            data-testid="topbar-new-task"
            onClick={onQuickNewTask}
            title={t('topbar.newTaskTitle')}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] sm:px-2.5"
          >
            <Plus className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span className="hidden sm:inline">{t('topbar.task')}</span>
          </button>
        ) : (
          workspaces.length > 0 && (
            <button
              type="button"
              onClick={() => setNewWorkspaceModalOpen(true)}
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)]"
            >
              <Plus className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <span className="hidden sm:inline">{t('topbar.newWorkspace')}</span>
            </button>
          )
        )}
      </div>
    </header>
  );
}
