import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Columns2,
  FileDiff,
  FolderOpen,
  Kanban,
  Layers,
  Menu,
  MoreHorizontal,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Shield,
  Square,
  Ungroup,
  X,
} from 'lucide-react';
import { DEFAULT_DRAFT_WAIT_MS, type PaneRole, type PaneStatus } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { PANE_STATUS_META } from '../../utils/format';
import { resolveWindowTitleBarLayout } from '../../utils/windowChrome';
import {
  buildWorkspaceTabs,
  loadWorkspaceTabOrder,
  resolveActiveWorkspaceTab,
  type WorkspaceTabSpec,
} from '../panes/splitLayout';

const MOBILE_ACTION_CLASS = 'max-md:min-h-[44px] max-md:min-w-[44px] max-md:justify-center';
const MENU_PANEL_CLASS =
  'absolute right-[calc(var(--win-titlebar-overlay-right,0px)+0.5rem)] top-full z-50 mt-1.5 max-w-[calc(100vw-var(--win-titlebar-overlay-right,0px)-1rem)] overflow-y-auto overscroll-y-contain rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 shadow-xl';
const COMPANION_TOGGLES = [
  { tab: 'changes', label: 'topbar.changes', title: 'topbar.changesTitle', icon: FileDiff, shortcut: 'D' },
  { tab: 'files', label: 'topbar.files', title: 'topbar.filesTitle', icon: FolderOpen, shortcut: 'E' },
] as const;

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

function resolveAggregateStatus(statuses: readonly PaneStatus[]): PaneStatus {
  if (statuses.includes('blocked')) return 'blocked';
  if (statuses.includes('waiting_input')) return 'waiting_input';
  if (statuses.includes('working')) return 'working';
  if (statuses.includes('done')) return 'done';
  if (statuses.includes('idle')) return 'idle';
  return 'exited';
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
      className="inline-flex items-center gap-0.5 text-[0.625rem] font-medium text-amber-600 dark:text-amber-400"
      title={t('topbar.draftShieldTitle', { seconds: remainingSec })}
      aria-label={t('topbar.draftShieldAria')}
    >
      <Shield className="h-3 w-3 text-amber-500" />
      <span className="font-mono-code tabular-nums hidden sm:inline">{remainingSec}s</span>
    </span>
  );
}

function fitMenuToViewport(menu: HTMLDivElement | null) {
  if (!menu) return;

  const viewport = window.visualViewport;
  const updateHeight = () => {
    const bottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
    // Measure from the menu's actual top to account for wrapped headers and trigger offsets.
    menu.style.maxHeight = `${Math.max(0, bottom - menu.getBoundingClientRect().top - 8)}px`;
  };
  updateHeight();

  const header = menu.closest('header');
  const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateHeight) : undefined;
  if (header) resize?.observe(header);
  window.addEventListener('resize', updateHeight);
  viewport?.addEventListener('resize', updateHeight);
  viewport?.addEventListener('scroll', updateHeight);
  return () => {
    resize?.disconnect();
    window.removeEventListener('resize', updateHeight);
    viewport?.removeEventListener('resize', updateHeight);
    viewport?.removeEventListener('scroll', updateHeight);
  };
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
  const windowFullScreen = useAppStore((s) => s.windowFullScreen);
  const panes = useAppStore((s) => s.panes);
  const unseenCompletedPaneIds = useAppStore((s) => s.unseenCompletedPaneIds);
  const tasks = useAppStore((s) => s.tasks);
  const activeView = useAppStore((s) => s.activeView);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);
  const openAddPaneInSettings = useAppStore((s) => s.openAddPaneInSettings);
  const focusedPaneId = useAppStore((s) => s.focusedPaneId);
  const activeWorkspaceTabId = useAppStore((s) => s.activeWorkspaceTabId);
  const splitComparePaneId = useAppStore((s) => s.splitComparePaneId);
  const changesDrawerOpen = useAppStore((s) => s.changesDrawerOpen);
  const companionDrawerTab = useAppStore((s) => s.companionDrawerTab);
  const workspaceTabOrder = useAppStore((s) => s.workspaceTabOrder);
  const selectWorkspaceTab = useAppStore((s) => s.selectWorkspaceTab);
  const setSplitComparePaneId = useAppStore((s) => s.setSplitComparePaneId);
  const toggleCompanionDrawer = useAppStore((s) => s.toggleCompanionDrawer);
  const reorderWorkspaceTabs = useAppStore((s) => s.reorderWorkspaceTabs);
  const paneAction = useAppStore((s) => s.paneAction);
  const batchUpdatePaneTabs = useAppStore((s) => s.batchUpdatePaneTabs);
  const loadingSnapshot = useAppStore((s) => s.loadingSnapshot);
  const setNewWorkspaceModalOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);

  const [squadMenuOpen, setSquadMenuOpen] = useState(false);
  const [compareMenuOpen, setCompareMenuOpen] = useState(false);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [renamingGroupName, setRenamingGroupName] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const squadMenuRef = useRef<HTMLDivElement>(null);
  const compareMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!squadMenuOpen && !compareMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (squadMenuRef.current && !squadMenuRef.current.contains(e.target as Node)) {
        setSquadMenuOpen(false);
      }
      if (compareMenuRef.current && !compareMenuRef.current.contains(e.target as Node)) {
        setCompareMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSquadMenuOpen(false);
        setCompareMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [squadMenuOpen, compareMenuOpen]);

  const draftWaitMs = activeWorkspace?.draftWaitMs ?? DEFAULT_DRAFT_WAIT_MS;
  const workspaceId = activeWorkspace?.id ?? '';

  const orderedConfigs = useMemo(() => {
    if (!activeWorkspace) return [];
    return activeWorkspace.panes.slice().sort((a, b) => a.order - b.order);
  }, [activeWorkspace]);

  const tabOrder = useMemo(() => {
    if (!workspaceId) return [];
    return workspaceTabOrder[workspaceId] ?? loadWorkspaceTabOrder(workspaceId);
  }, [workspaceId, workspaceTabOrder]);

  const workspaceTabs = useMemo(
    () => buildWorkspaceTabs(orderedConfigs, tabOrder),
    [orderedConfigs, tabOrder],
  );

  const resolvedTab = useMemo(
    () => resolveActiveWorkspaceTab(workspaceTabs, activeWorkspaceTabId, focusedPaneId),
    [workspaceTabs, activeWorkspaceTabId, focusedPaneId],
  );

  const runtimeMap = useMemo(() => new Map(panes.map((p) => [p.paneId, p])), [panes]);
  const unseenCompletedSet = useMemo(() => new Set(unseenCompletedPaneIds), [unseenCompletedPaneIds]);
  const configMap = useMemo(() => new Map(orderedConfigs.map((c) => [c.id, c])), [orderedConfigs]);

  const openTaskCount = useMemo(
    () => tasks.filter((item) => !item.archived && item.status !== 'done').length,
    [tasks],
  );
  const readyTaskCount = useMemo(
    () => tasks.filter((item) => !item.archived && item.status === 'ready').length,
    [tasks],
  );

  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
  const modKey = isMac ? '⌘K' : 'Ctrl+K';
  const shiftModKey = isMac ? '⇧⌘' : 'Ctrl+Shift+';
  const activeDrawerEntry =
    activeView === 'panes' &&
    changesDrawerOpen &&
    (companionDrawerTab === 'changes' || companionDrawerTab === 'files')
      ? companionDrawerTab
      : null;

  const canSplitCompare =
    activeView === 'panes' &&
    Boolean(resolvedTab && resolvedTab.paneIds.length === 1) &&
    orderedConfigs.length >= 2;

  const activeSinglePaneId =
    resolvedTab && resolvedTab.paneIds.length === 1 ? resolvedTab.paneIds[0] : null;
  const compareCandidates = useMemo(
    () => orderedConfigs.filter((c) => c.id !== activeSinglePaneId),
    [orderedConfigs, activeSinglePaneId],
  );
  const activeComparePane = splitComparePaneId ? configMap.get(splitComparePaneId) : undefined;
  const hasAnyGroupedTabs = workspaceTabs.some((tab) => tab.kind === 'group');

  const handleStartAll = async () => {
    setSquadMenuOpen(false);
    await Promise.all(
      orderedConfigs.map((c) => {
        const rt = runtimeMap.get(c.id);
        if (!rt || rt.status === 'exited') {
          return paneAction(c.id, 'start');
        }
        return Promise.resolve();
      }),
    );
  };

  const handleStopAll = async () => {
    setSquadMenuOpen(false);
    await Promise.all(
      orderedConfigs.map((c) => {
        const rt = runtimeMap.get(c.id);
        if (rt && rt.status !== 'exited') {
          return paneAction(c.id, 'stop');
        }
        return Promise.resolve();
      }),
    );
  };

  const handleSplitAllToIndividualTabs = async () => {
    setSquadMenuOpen(false);
    const updates = orderedConfigs
      .filter((c) => Boolean(c.tab && c.tab.trim().length > 0))
      .map((c) => ({ paneId: c.id, tab: '' }));
    if (updates.length > 0) {
      await batchUpdatePaneTabs(updates, t('topbar.tabsUngroupedToast'));
    }
  };

  const handleGroupByRole = async () => {
    setSquadMenuOpen(false);
    const updates = orderedConfigs.map((c) => ({
      paneId: c.id,
      tab: c.role === 'review' ? 'Review' : 'Main',
    }));
    await batchUpdatePaneTabs(updates, t('topbar.tabsGroupedToast'));
  };

  const handleCommitGroupRename = async (oldGroupName: string) => {
    const nextName = renameDraft.trim();
    setRenamingGroupName(null);
    if (!nextName || nextName === oldGroupName) return;
    const members = orderedConfigs.filter((c) => (c.tab ?? '').trim() === oldGroupName);
    if (members.length === 0) return;
    await batchUpdatePaneTabs(
      members.map((c) => ({ paneId: c.id, tab: nextName })),
      t('topbar.tabRenamedToast', { name: nextName }),
    );
  };

  const renderTabTooltip = (tab: WorkspaceTabSpec, status: PaneStatus): string => {
    const statusLabel = t(PANE_STATUS_KEYS[status] ?? 'shell.paneStatus.exited');
    if (tab.kind === 'pane') {
      const cfg = configMap.get(tab.paneIds[0]!);
      if (cfg) {
        const roleLabel = t(PANE_ROLE_KEYS[cfg.role] ?? 'shell.role.custom');
        return t('topbar.jumpToPaneTitle', {
          name: cfg.name,
          role: roleLabel,
          adapter: cfg.adapterId,
          status: statusLabel,
        });
      }
    }
    const memberNames = tab.paneIds
      .map((id) => configMap.get(id)?.name)
      .filter(Boolean)
      .join(' + ');
    return `${tab.label} (${memberNames}) — ${statusLabel}`;
  };

  const titleBarLayout = resolveWindowTitleBarLayout({
    bridge: typeof window !== 'undefined' ? window.twentyFourHours : undefined,
    isFullScreen: windowFullScreen,
    railCollapsed,
  });

  return (
    <header
      data-testid="top-bar"
      data-mac-traffic-light-inset={
        titleBarLayout.topBarCollapsedInset
          ? 'collapsed-topbar'
          : titleBarLayout.hasTrafficLightInset
            ? 'mobile-only'
            : 'none'
      }
      data-win-titlebar-overlay-inset={titleBarLayout.topBarWindowsOverlayInset ? 'right' : 'none'}
      className={`@container relative flex min-h-10 w-full max-w-full shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--border-subtle)] bg-[var(--bg-rail)] px-2 py-1 sm:px-2.5 md:h-10 md:flex-nowrap md:py-0 ${
        titleBarLayout.enableWindowDrag ? 'mac-titlebar-drag ' : ''
      }${
        titleBarLayout.topBarWindowsOverlayInset
          ? 'win-titlebar-drag win-titlebar-header win-topbar-overlay-inset '
          : ''
      }${
        titleBarLayout.topBarCollapsedInset
          ? 'mac-topbar-collapsed-inset '
          : titleBarLayout.hasTrafficLightInset
            ? 'mac-topbar-mobile-inset '
            : ''
      }${
        squadMenuOpen || compareMenuOpen ? 'z-[var(--z-sheet-docked)]' : 'z-[var(--z-nav)]'
      }`}
    >
      {/* Left: Mobile drawer trigger + Workspace breadcrumb (only when rail is collapsed or mobile) */}
      <div className="flex min-w-[44px] flex-1 items-center gap-1.5 md:min-w-0 md:flex-initial">
        <button
          type="button"
          data-testid="mobile-nav-toggle"
          onClick={onOpenMobileNav}
          aria-label={t('topbar.openNavMenu')}
          className="mac-titlebar-no-drag inline-flex size-[44px] shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-default)] hover:text-[var(--text-primary)] md:hidden"
        >
          <Menu className="h-3.5 w-3.5" />
        </button>

        {activeWorkspace ? (
          <h1
            title={activeWorkspace.name}
            className={`max-w-[116px] truncate pl-1 text-[0.8125rem] font-medium text-[var(--text-primary)] sm:max-w-[160px] ${
              railCollapsed ? '' : 'md:hidden'
            }`}
          >
            {activeWorkspace.name}
          </h1>
        ) : (
          <span className="truncate pl-1 text-xs font-medium text-[var(--text-muted)]">
            {t('topbar.welcome')}
          </span>
        )}
      </div>

      {/* Center / Main: Unified Role-Native Canvas Tab Strip (Terminal Tabs + Board Tab + Squad Menu) */}
      {activeWorkspace && (
        <div className="order-last flex w-full min-w-0 items-center gap-1 md:order-none md:w-auto md:flex-[1_1_8rem]">
          <div
            data-testid="top-pane-pills"
            role="tablist"
            aria-label={t('panes.tabs.ariaLabel')}
            className="mac-titlebar-no-drag flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1 md:flex-initial"
          >
            {workspaceTabs.map((tab) => {
              const statuses = tab.paneIds.map((id) => runtimeMap.get(id)?.status ?? 'exited');
              const aggStatus = resolveAggregateStatus(statuses);
              const hasUnseenDone = tab.paneIds.some((id) => unseenCompletedSet.has(id));
              const statusMeta = PANE_STATUS_META[aggStatus] ?? PANE_STATUS_META.exited;
              const isTabActive = activeView === 'panes' && resolvedTab?.id === tab.id;
              const isPairedRight =
                activeView === 'panes' &&
                tab.kind === 'pane' &&
                Boolean(splitComparePaneId && tab.paneIds[0] === splitComparePaneId);

              // Earliest active Draft Shield across panes in this tab
              let shieldUntil: number | null = null;
              for (const pid of tab.paneIds) {
                const rt = runtimeMap.get(pid);
                const ts = resolveDraftShieldUntilMs(
                  rt?.draftProtectedUntil,
                  rt?.lastHumanInputAt,
                  draftWaitMs,
                );
                if (ts !== null && (shieldUntil === null || ts > shieldUntil)) {
                  shieldUntil = ts;
                }
              }

              const singleConfig = tab.kind === 'pane' ? configMap.get(tab.paneIds[0]!) : undefined;
              const isRenamingThis =
                tab.kind === 'group' &&
                tab.groupName !== undefined &&
                renamingGroupName === tab.groupName;

              if (isRenamingThis && tab.groupName) {
                const groupName = tab.groupName;
                return (
                  <input
                    key={tab.id}
                    type="text"
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onBlur={() => void handleCommitGroupRename(groupName)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleCommitGroupRename(groupName);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setRenamingGroupName(null);
                      }
                    }}
                    className="mac-titlebar-no-drag h-7 w-28 shrink-0 rounded-md border border-[var(--accent)] bg-[var(--bg-surface)] px-2 text-xs font-medium text-[var(--text-primary)] focus:outline-none"
                  />
                );
              }

              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isTabActive}
                  draggable
                  onDragStart={() => setDraggingTabId(tab.id)}
                  onDragOver={(e) => {
                    if (draggingTabId && draggingTabId !== tab.id) {
                      e.preventDefault();
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (draggingTabId && draggingTabId !== tab.id) {
                      reorderWorkspaceTabs(draggingTabId, tab.id);
                    }
                    setDraggingTabId(null);
                  }}
                  onDragEnd={() => setDraggingTabId(null)}
                  data-testid={
                    singleConfig ? `pane-pill-${singleConfig.id}` : `workspace-tab-${tab.id}`
                  }
                  data-tab-id={tab.id}
                  data-pane-role={singleConfig?.role ?? 'group'}
                  data-pane-status={aggStatus}
                  data-unseen-done={hasUnseenDone ? 'true' : undefined}
                  onClick={() => selectWorkspaceTab(tab.id)}
                  onDoubleClick={() => {
                    if (tab.kind === 'group' && tab.groupName) {
                      setRenamingGroupName(tab.groupName);
                      setRenameDraft(tab.groupName);
                    }
                  }}
                  title={renderTabTooltip(tab, aggStatus)}
                  className={`mac-titlebar-no-drag relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors ${
                    isTabActive
                      ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-2xs'
                      : isPairedRight
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent-fg)]'
                        : 'border-transparent bg-transparent font-normal text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusMeta.dotClass}`} />
                  <span className="max-w-24 truncate sm:max-w-32">{tab.label}</span>
                  {hasUnseenDone && (
                    <span
                      data-testid={`tab-unseen-done-${tab.id}`}
                      title={t('panes.tab.unseenDoneTitle')}
                      aria-label={t('panes.tab.unseenDoneTitle')}
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 ring-2 ring-emerald-500/30"
                    />
                  )}
                  {tab.paneIds.length > 1 && (
                    <span className="font-mono-code tabular-nums rounded bg-[var(--bg-elevated)] px-1 text-[0.625rem] leading-4 text-[var(--text-muted)]">
                      {tab.paneIds.length}
                    </span>
                  )}
                  <DraftShieldTimer draftShieldUntil={shieldUntil} />
                  {isTabActive && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-x-2 -bottom-px h-[2px] rounded-full bg-[var(--accent)]"
                    />
                  )}
                </button>
              );
            })}

            {/* Separator between Terminal Tabs and First-Class Kanban Board Tab */}
            {workspaceTabs.length > 0 && (
              <span
                aria-hidden="true"
                className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--border-default)]"
              />
            )}

            {/* First-Class Board Tab */}
            <button
              type="button"
              role="tab"
              aria-selected={activeView === 'board'}
              data-testid="topbar-tab-board"
              onClick={() => setActiveView('board')}
              title={t('palette.viewBoardSubtitle')}
              className={`mac-titlebar-no-drag relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors ${
                activeView === 'board'
                  ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-2xs'
                  : 'border-transparent bg-transparent font-normal text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Kanban className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              <span>{t('nav.board')}</span>
              {openTaskCount > 0 && (
                <span
                  className={`font-mono-code tabular-nums rounded px-1 text-[0.625rem] leading-4 ${
                    readyTaskCount > 0
                      ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent-fg)]'
                      : 'bg-[var(--bg-elevated)] text-[var(--text-muted)]'
                  }`}
                >
                  {openTaskCount}
                </span>
              )}
              {activeView === 'board' && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-2 -bottom-px h-[2px] rounded-full bg-[var(--accent)]"
                />
              )}
            </button>
          </div>

          {/* Compact Squad & Tab Organization Menu */}
          <div ref={squadMenuRef} className="mac-titlebar-no-drag shrink-0 md:@[32rem]:relative">
            <button
              type="button"
              data-testid="topbar-squad-menu-trigger"
              aria-expanded={squadMenuOpen}
              aria-label={t('topbar.squadMenuTitle')}
              onClick={() => {
                setCompareMenuOpen(false);
                setSquadMenuOpen((v) => !v);
              }}
              title={t('topbar.squadMenuTitle')}
              className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border transition-colors ${
                squadMenuOpen
                  ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)]'
                  : 'border-transparent text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>

            {squadMenuOpen && (
              <div
                ref={fitMenuToViewport}
                data-testid="topbar-squad-menu"
                className={`${MENU_PANEL_CLASS} w-56 md:@[32rem]:left-0 md:@[32rem]:right-auto`}
              >
                <button
                  type="button"
                  data-testid="start-all-panes"
                  onClick={() => void handleStartAll()}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <Play className="h-3.5 w-3.5 text-[var(--accent-fg)]" />
                  <span>{t('panes.startAll')}</span>
                </button>
                <button
                  type="button"
                  data-testid="stop-all-panes"
                  onClick={() => void handleStopAll()}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
                >
                  <Square className="h-3.5 w-3.5 text-rose-500" />
                  <span>{t('panes.stopAll')}</span>
                </button>

                {orderedConfigs.length >= 2 && (
                  <>
                    <div className="my-1 h-px bg-[var(--border-subtle)]" />
                    {hasAnyGroupedTabs ? (
                      <button
                        type="button"
                        data-testid="topbar-ungroup-tabs"
                        onClick={() => void handleSplitAllToIndividualTabs()}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Ungroup className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        <span>{t('topbar.splitAllTabs')}</span>
                      </button>
                    ) : (
                      orderedConfigs.length >= 3 && (
                        <button
                          type="button"
                          data-testid="topbar-group-by-role"
                          onClick={() => void handleGroupByRole()}
                          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <Layers className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                          <span>{t('topbar.groupByRole')}</span>
                        </button>
                      )
                    )}
                  </>
                )}

                <div className="my-1 h-px bg-[var(--border-subtle)]" />
                <button
                  type="button"
                  data-testid="topbar-add-pane"
                  onClick={() => {
                    setSquadMenuOpen(false);
                    openAddPaneInSettings();
                  }}
                  className="focus-ring flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <Plus className="h-3.5 w-3.5 text-[var(--accent-fg)]" />
                  <span>{t('settings.squad.addPane')}</span>
                </button>
                <button
                  type="button"
                  data-testid="topbar-manage-squad"
                  onClick={() => {
                    setSquadMenuOpen(false);
                    openSettingsTab('squad');
                  }}
                  className="focus-ring flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Settings2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>{t('panes.manageSquadTitle')}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Right Utility Cluster: Split Compare (on panes) + Command Palette + Quick New Task */}
      <div className="mac-titlebar-no-drag ml-auto flex shrink-0 items-center gap-1 md:gap-1.5">
        {loadingSnapshot && (
          <RefreshCw
            className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--text-muted)]"
            aria-label={t('topbar.refreshingWorkspace')}
          />
        )}

        {/* On-Demand 50/50 Side-by-Side Split Compare Picker */}
        {canSplitCompare && (
          <div ref={compareMenuRef} className="md:@[32rem]:relative">
            {activeComparePane ? (
              <div className="inline-flex h-7 items-center overflow-hidden rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] text-xs font-medium text-[var(--accent-fg)] max-md:h-auto">
                <button
                  type="button"
                  data-testid="topbar-split-compare-trigger"
                  aria-expanded={compareMenuOpen}
                  onClick={() => {
                    setSquadMenuOpen(false);
                    setCompareMenuOpen((v) => !v);
                  }}
                  title={t('topbar.compareChangeTitle')}
                  className={`inline-flex h-full cursor-pointer items-center gap-1 px-2 transition-colors hover:brightness-95 ${MOBILE_ACTION_CLASS}`}
                >
                  <Columns2 className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden max-w-20 truncate sm:@[26rem]:inline">
                    {activeComparePane.name}
                  </span>
                </button>
                <button
                  type="button"
                  data-testid="topbar-split-compare-clear"
                  onClick={() => setSplitComparePaneId(null)}
                  title={t('topbar.compareExitTitle')}
                  aria-label={t('topbar.compareExitTitle')}
                  className={`inline-flex h-full cursor-pointer items-center border-l border-[var(--accent-border)] px-1.5 transition-colors hover:bg-[var(--accent)]/15 ${MOBILE_ACTION_CLASS}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="topbar-split-compare-trigger"
                aria-expanded={compareMenuOpen}
                onClick={() => {
                  setSquadMenuOpen(false);
                  setCompareMenuOpen((v) => !v);
                }}
                title={t('topbar.compareTitle')}
                className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs transition-colors ${MOBILE_ACTION_CLASS} ${
                  compareMenuOpen
                    ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Columns2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <span className="hidden lg:@[32rem]:inline">{t('topbar.compare')}</span>
              </button>
            )}

            {compareMenuOpen && (
              <div
                ref={fitMenuToViewport}
                data-testid="topbar-split-compare-menu"
                className={`${MENU_PANEL_CLASS} w-52 md:@[32rem]:right-0`}
              >
                <div className="px-2 py-1 text-[0.6875rem] font-medium text-[var(--text-muted)]">
                  {t('topbar.compareMenuHeading')}
                </div>
                {compareCandidates.map((candidate) => {
                  const rt = runtimeMap.get(candidate.id);
                  const st = rt?.status ?? 'exited';
                  const meta = PANE_STATUS_META[st] ?? PANE_STATUS_META.exited;
                  const selected = splitComparePaneId === candidate.id;
                  return (
                    <button
                      key={candidate.id}
                      type="button"
                      data-testid={`compare-option-${candidate.id}`}
                      onClick={() => {
                        setSplitComparePaneId(candidate.id);
                        setCompareMenuOpen(false);
                      }}
                      className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
                        selected
                          ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent-fg)]'
                          : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${meta.dotClass}`} />
                        <span className="truncate">{candidate.name}</span>
                      </span>
                      <span className="font-mono-code shrink-0 text-[0.625rem] text-[var(--text-muted)]">
                        {candidate.adapterId}
                      </span>
                    </button>
                  );
                })}
                {activeComparePane && (
                  <>
                    <div className="my-1 h-px bg-[var(--border-subtle)]" />
                    <button
                      type="button"
                      onClick={() => {
                        setSplitComparePaneId(null);
                        setCompareMenuOpen(false);
                      }}
                      className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                      <span>{t('topbar.compareExitTitle')}</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {activeWorkspace && COMPANION_TOGGLES.map(({ tab, label, title, icon: Icon, shortcut }) => (
          <button
            key={tab}
            type="button"
            data-testid={`topbar-${tab}-toggle`}
            aria-label={t(label)}
            aria-pressed={activeDrawerEntry === tab}
            aria-controls={activeView === 'panes' && changesDrawerOpen ? 'changes-companion-drawer' : undefined}
            onClick={() => toggleCompanionDrawer(tab)}
            title={t(title, { shortcut: `${shiftModKey}${shortcut}` })}
            className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs transition-colors ${MOBILE_ACTION_CLASS} ${
              activeDrawerEntry === tab
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent-fg)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden xl:inline">{t(label)}</span>
          </button>
        ))}

        <button
          type="button"
          data-testid="command-palette-trigger"
          onClick={onOpenCommandPalette}
          title={t('topbar.commandPaletteTitle', { shortcut: modKey })}
          aria-label={t('topbar.openCommandPalette')}
          className={`inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] ${MOBILE_ACTION_CLASS}`}
        >
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <span className="hidden lg:@[32rem]:inline">{t('topbar.commands')}</span>
          <kbd className="font-mono-code hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[0.625rem] leading-none text-[var(--text-muted)] md:@[26rem]:inline-block">
            {modKey}
          </kbd>
        </button>

        {activeWorkspace ? (
          <button
            type="button"
            data-testid="topbar-new-task"
            onClick={onQuickNewTask}
            title={t('topbar.newTaskTitle')}
            className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] sm:px-2.5 ${MOBILE_ACTION_CLASS}`}
          >
            <Plus className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span className="sr-only sm:@[26rem]:not-sr-only">{t('topbar.task')}</span>
          </button>
        ) : (
          workspaces.length > 0 && (
            <button
              type="button"
              data-testid="topbar-new-workspace"
              onClick={() => setNewWorkspaceModalOpen(true)}
              className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] ${MOBILE_ACTION_CLASS}`}
            >
              <Plus className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <span className="sr-only sm:@[26rem]:not-sr-only">{t('topbar.newWorkspace')}</span>
            </button>
          )
        )}
      </div>
    </header>
  );
}
