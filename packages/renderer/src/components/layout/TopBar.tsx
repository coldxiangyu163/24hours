import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  Columns2,
  FileDiff,
  FolderOpen,
  Kanban,
  Layers,
  LogOut,
  Menu,
  MoreHorizontal,
  Play,
  Plus,
  SquarePen,
  RefreshCw,
  Search,
  Settings2,
  Shield,
  Square,
  Ungroup,
  X,
} from 'lucide-react';
import {
  DEFAULT_DRAFT_WAIT_MS,
  getEffectiveShortcutLabel,
  isExternalPrTask,
  type CustomizableShortcutId,
  type PaneRole,
  type PaneStatus,
} from '@24hours/shared';
import { draftKey, useTaskDraftKeys } from '../../store/windowDrafts';
import { isCandidateReady } from '../../utils/taskFeedback';
import { useI18n, type TranslationKey } from '../../i18n';
import {
  getGlobalUnackedAlertCount,
  useAppStore,
} from '../../store/appStore';
import { PANE_STATUS_META } from '../../utils/format';
import { detectRendererPlatform } from '../../utils/platform';
import { CliBrandIcon } from '../common/CliBrandIcon';
import { resolveWindowTitleBarLayout } from '../../utils/windowChrome';
import { ConfirmDialog } from './ConfirmDialog';
import {
  buildWorkspaceTabs,
  loadWorkspaceTabOrder,
  resolveActiveWorkspaceTab,
  type WorkspaceTabSpec,
} from '../panes/splitLayout';

const MOBILE_ACTION_CLASS = 'max-md:min-h-[44px] max-md:min-w-[44px] max-md:justify-center';
const MENU_PANEL_CLASS =
  'absolute right-[calc(var(--win-titlebar-overlay-right,0px)+0.5rem)] top-full z-50 mt-1.5 max-w-[calc(100vw-var(--win-titlebar-overlay-right,0px)-1rem)] overflow-y-auto overscroll-y-contain rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 shadow-xl';
const COMPANION_TOGGLES: ReadonlyArray<{
  tab: 'changes' | 'files';
  label: TranslationKey;
  title: TranslationKey;
  icon: typeof FileDiff;
  shortcutId: CustomizableShortcutId;
}> = [
  { tab: 'changes', label: 'topbar.changes', title: 'topbar.changesTitle', icon: FileDiff, shortcutId: 'toggle_changes_drawer' },
  { tab: 'files', label: 'topbar.files', title: 'topbar.filesTitle', icon: FolderOpen, shortcutId: 'toggle_files_drawer' },
];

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
  tabId: string;
  deferred: boolean;
  draftShieldUntil: number | null;
}

/**
 * Self-contained leaf countdown badge shown only when an automated handoff
 * is actively deferred (`waiting_draft_shield`) while human typing is active.
 */
function DraftShieldTimer({ tabId, deferred, draftShieldUntil }: DraftShieldTimerProps) {
  const { t } = useI18n();
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!deferred || draftShieldUntil === null) return;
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
  }, [deferred, draftShieldUntil]);

  if (!deferred) return null;
  const remainingMs = draftShieldUntil !== null ? draftShieldUntil - nowMs : 0;
  const remainingSec = remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;

  return (
    <span
      data-testid={`tab-shield-${tabId}`}
      className="inline-flex items-center gap-0.5 text-[0.625rem] font-medium text-amber-600 dark:text-amber-400"
      title={
        remainingSec > 0
          ? t('topbar.draftShieldTitle', { seconds: remainingSec })
          : t('topbar.draftShieldDeferredTitle')
      }
      aria-label={t('topbar.draftShieldAria')}
    >
      <Shield className="h-3 w-3 text-amber-500" />
      <span className="font-mono-code tabular-nums hidden sm:inline">
        {remainingSec > 0 ? `${remainingSec}s` : t('topbar.draftShieldDeferredBadge')}
      </span>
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
  const newTaskKey = useAppStore(s => draftKey(s));
  const draftCount = useTaskDraftKeys(newTaskKey).length;
  const hasDraft = draftCount > 0;
  const TaskIcon = hasDraft ? SquarePen : Plus;
  const workspaces = useAppStore((s) => s.workspaces);
  const railCollapsed = useAppStore((s) => s.railCollapsed);
  const windowFullScreen = useAppStore((s) => s.windowFullScreen);
  const panes = useAppStore((s) => s.panes);
  const handoffs = useAppStore((s) => s.handoffs);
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
  const pendingPaneActions = useAppStore((s) => s.pendingPaneActions);
  const batchUpdatePaneTabs = useAppStore((s) => s.batchUpdatePaneTabs);
  const loadingSnapshot = useAppStore((s) => s.loadingSnapshot);
  const setNewWorkspaceModalOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);
  const alerts = useAppStore((s) => s.alerts);
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const workspaceSummaries = useAppStore((s) => s.workspaceSummaries);
  const alertsPopoverOpen = useAppStore((s) => s.alertsPopoverOpen);
  const setAlertsPopoverOpen = useAppStore((s) => s.setAlertsPopoverOpen);
  const webAuthSession = useAppStore((s) => s.webAuthSession);
  const logoutWebSession = useAppStore((s) => s.logoutWebSession);
  const [loggingOut, setLoggingOut] = useState(false);

  const unackedAlertCount = getGlobalUnackedAlertCount(
    alerts,
    activeWorkspace?.id ?? activeWorkspaceId,
    workspaceSummaries,
  );
  const showHostedLogout = Boolean(
    webAuthSession?.webUiEnabled && webAuthSession.authRequired && webAuthSession.authenticated,
  );

  const [squadMenuOpen, setSquadMenuOpen] = useState(false);
  const [stopRequest, setStopRequest] = useState<{ workspaceId: string; paneIds: string[] } | null>(null);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [renamingGroupName, setRenamingGroupName] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const squadMenuRef = useRef<HTMLDivElement>(null);
  const tabStripRef = useRef<HTMLDivElement>(null);
  const hasActiveWorkspace = Boolean(activeWorkspace);

  useEffect(() => {
    const el = tabStripRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      if (el.scrollWidth <= el.clientWidth) return;
      if (event.deltaY === 0 || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const deltaPx =
        event.deltaMode === 1
          ? event.deltaY * 16
          : event.deltaMode === 2
            ? event.deltaY * (el.clientWidth || 100)
            : event.deltaY;
      event.preventDefault();
      el.scrollLeft += deltaPx;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
    };
  }, [hasActiveWorkspace]);

  useEffect(() => {
    if (!squadMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (squadMenuRef.current && !squadMenuRef.current.contains(e.target as Node)) {
        setSquadMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSquadMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [squadMenuOpen]);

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

  // Scroll only this strip on selection or size changes. Leave focus and manual scrolling alone.
  useLayoutEffect(() => {
    const strip = tabStripRef.current;
    const tab = strip?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!strip || !tab || renamingGroupName) return;
    const reveal = () => {
      if (strip.scrollWidth <= strip.clientWidth) return;
      const bounds = strip.getBoundingClientRect();
      const item = tab.getBoundingClientRect();
      if (item.left < bounds.left || item.width > bounds.width) {
        strip.scrollLeft += Math.floor(item.left - bounds.left);
      } else if (item.right > bounds.right) {
        strip.scrollLeft += Math.ceil(item.right - bounds.right);
      }
    };
    reveal();
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(reveal) : undefined;
    resize?.observe(strip);
    resize?.observe(tab);
    return () => resize?.disconnect();
  }, [workspaceId, activeView, resolvedTab?.id, workspaceTabs.length, renamingGroupName]);

  const runtimeMap = useMemo(() => new Map(panes.map((p) => [p.paneId, p])), [panes]);
  const unseenCompletedSet = useMemo(() => new Set(unseenCompletedPaneIds), [unseenCompletedPaneIds]);
  const configMap = useMemo(() => new Map(orderedConfigs.map((c) => [c.id, c])), [orderedConfigs]);

  const openTaskCount = useMemo(
    () => tasks.filter((item) => !item.archived && item.status !== 'done' && !isExternalPrTask(item)).length,
    [tasks],
  );
  const readyTaskCount = useMemo(
    () => tasks.filter(isCandidateReady).length,
    [tasks],
  );

  const shortcutOverrides = useAppStore((s) => s.shortcutOverrides);
  const platform = detectRendererPlatform();
  const paletteShortcut = getEffectiveShortcutLabel('command_palette', platform, shortcutOverrides);
  const newTaskShortcut = getEffectiveShortcutLabel('new_task', platform, shortcutOverrides);
  const taskAction = draftCount > 1 ? t('board.draft.list', { count: draftCount })
    : t(hasDraft ? 'board.draft.resume' : 'topbar.newTaskTitle');
  const activeDrawerEntry =
    activeView === 'panes' && changesDrawerOpen
      ? companionDrawerTab === 'files'
        ? 'files'
        : 'changes'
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

  const runningPanes = squadMenuOpen ? panes.filter((pane) => pane.status !== 'exited') : [];
  const changingPane = squadMenuOpen && orderedConfigs.some((pane) => pendingPaneActions[pane.id]);

  const isPrimaryNewTaskView = activeView === 'panes' || activeView === 'board' || activeView === 'delivery';
  const showSquadMenu = activeView === 'panes' || activeView === 'board';

  useEffect(() => {
    setSquadMenuOpen(false);
  }, [activeView]);

  useEffect(() => {
    setStopRequest(null);
    setSquadMenuOpen(false);
  }, [workspaceId]);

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

  const requestStopAll = () => {
    squadMenuRef.current?.querySelector('button')?.focus();
    setSquadMenuOpen(false);
    setStopRequest({ workspaceId, paneIds: runningPanes.map((pane) => pane.paneId) });
  };

  const stopConfirmedPanes = async () => {
    if (!stopRequest || stopRequest.workspaceId !== workspaceId) return;
    setStopRequest(null);
    await Promise.all(stopRequest.paneIds.map((id) => {
      const pane = runtimeMap.get(id);
      if (pane && pane.status !== 'exited') return paneAction(id, 'stop');
    }));
  };

  const handleSplitAllToIndividualTabs = async () => {
    setSquadMenuOpen(false);
    const updates = orderedConfigs
      .filter((c) => Boolean(c.tab && c.tab.trim().length > 0))
      .map((c) => ({ paneId: c.id, tab: null }));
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

  return (<>
    <header
      data-testid="top-bar"
      data-hosted-panes={showHostedLogout && activeWorkspace && activeView === 'panes' ? 'true' : undefined}
      data-mac-traffic-light-inset={
        titleBarLayout.topBarCollapsedInset
          ? 'collapsed-topbar'
          : titleBarLayout.hasTrafficLightInset
            ? 'mobile-only'
            : 'none'
      }
      data-win-titlebar-overlay-inset={titleBarLayout.topBarWindowsOverlayInset ? 'right' : 'none'}
      className={`shell-titlebar-header @container relative flex min-h-10 w-full max-w-full shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--border-subtle)] bg-[var(--bg-rail)] px-2 py-1 max-md:[anchor-name:--top-bar] sm:px-2.5 md:h-10 md:flex-nowrap md:py-0 ${
        titleBarLayout.enableWindowDrag ? 'mac-titlebar-drag ' : ''
      }${
        titleBarLayout.hasTrafficLightInset ? 'mac-titlebar-header ' : ''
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
        squadMenuOpen ? 'z-[var(--z-sheet-docked)]' : 'z-[var(--z-nav)]'
      }`}
    >
      {/* Left: Mobile drawer trigger + Workspace breadcrumb (only when rail is collapsed or mobile) */}
      <div
        className={`${activeWorkspace ? 'shell-workspace-lead' : 'shell-welcome-lead'} flex min-w-[68px] flex-1 items-center gap-1.5 md:min-w-0 md:flex-initial ${
          activeWorkspace && !railCollapsed ? 'md:hidden' : ''
        }`}
      >
        <button
          type="button"
          data-testid="mobile-nav-toggle"
          onClick={onOpenMobileNav}
          aria-label={activeWorkspace ? t('topbar.openNavMenu') + ' · ' + activeWorkspace.name : t('topbar.openNavMenu')}
          title={activeWorkspace?.name ?? t('topbar.openNavMenu')}
          className="shell-workspace-switch focus-ring mac-titlebar-no-drag inline-flex h-[44px] min-w-[44px] max-w-full items-center justify-center gap-1.5 px-1.5 rounded-md text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:hidden"
        >
          {loadingSnapshot ? <RefreshCw aria-label={t('topbar.refreshingWorkspace')} className="size-4 shrink-0 motion-safe:animate-spin" />
            : <Menu className="size-4 shrink-0" />}
          {activeWorkspace && <span data-testid="mobile-workspace-name" className="max-w-[160px] truncate text-[0.8125rem] font-medium text-[var(--text-primary)]">{activeWorkspace.name}</span>}
        </button>

        {activeWorkspace ? (
          <span
            title={activeWorkspace.name}
            className={`hidden max-w-[160px] truncate pl-1 text-[0.8125rem] font-medium text-[var(--text-primary)] ${railCollapsed ? 'md:block' : ''}`}
          >
            {activeWorkspace.name}
          </span>
        ) : (
          <span className="truncate pl-1 text-xs font-medium text-[var(--text-muted)]">
            <span className="@max-[26rem]:hidden">{t('topbar.welcome')}</span>
            <span className="@min-[26rem]:hidden">24hours</span>
          </span>
        )}
      </div>

      {/* Center / Main: Unified Role-Native Canvas Tab Strip (Terminal Tabs + Board Tab + Squad Menu) */}
      {activeWorkspace && (
        <div className={`shell-workspace-tabs order-last flex w-full min-w-0 items-center gap-1 md:order-none md:w-auto md:flex-[1_1_8rem] ${activeDrawerEntry ? 'companion-pane-tabs' : ''}`}>
          <div
            ref={tabStripRef}
            data-testid="top-pane-pills"
            role="tablist"
            aria-label={t('panes.tabs.ariaLabel')}
            className="mac-titlebar-no-drag flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5 md:flex-initial md:py-0"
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

              // Show Draft Shield countdown only when a handoff targeting a pane in this tab is deferred.
              const tabPaneIdSet = new Set(tab.paneIds);
              const hasDeferredHandoff = handoffs.some(
                (h) => h.deliveryStatus === 'waiting_draft_shield' && tabPaneIdSet.has(h.toPaneId),
              );
              let shieldUntil: number | null = null;
              if (hasDeferredHandoff) {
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
                    className="mac-titlebar-no-drag h-7 w-28 shrink-0 rounded-md border border-[var(--accent-fg)] bg-[var(--bg-surface)] px-2 text-xs font-medium text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/45"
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
                  className={`mac-titlebar-no-drag focus-ring relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors ${
                    isTabActive
                      ? 'bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-control)]'
                      : isPairedRight
                        ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent-fg)] ring-1 ring-inset ring-[var(--accent-border)]'
                        : 'bg-transparent font-normal text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/75 hover:text-[var(--text-primary)]'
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
                  <DraftShieldTimer
                    tabId={tab.id}
                    deferred={hasDeferredHandoff}
                    draftShieldUntil={shieldUntil}
                  />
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
              className={`mac-titlebar-no-drag focus-ring relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors ${
                activeView === 'board'
                  ? 'bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-control)]'
                  : 'bg-transparent font-normal text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/75 hover:text-[var(--text-primary)]'
              }`}
            >
              <Kanban
                className={`h-3.5 w-3.5 shrink-0 ${
                  activeView === 'board' ? 'text-[var(--accent-fg)]' : 'text-[var(--text-muted)]'
                }`}
              />
              <span>{t('nav.board')}</span>
              {openTaskCount > 0 && (
                <span
                  className={`font-mono-code tabular-nums rounded px-1 text-[0.625rem] leading-4 ${
                    readyTaskCount > 0
                      ? 'bg-emerald-500/15 font-medium text-emerald-800 dark:text-emerald-300'
                      : 'bg-[var(--bg-elevated)] text-[var(--text-muted)]'
                  }`}
                >
                  {openTaskCount}
                </span>
              )}
            </button>
          </div>

          {/* Compact Squad & Tab Organization Menu (in live terminal & board views) */}
          {showSquadMenu && (
          <div ref={squadMenuRef} className="mac-titlebar-no-drag shrink-0 md:@[32rem]:relative">
            <button
              type="button"
              data-testid="topbar-squad-menu-trigger"
              aria-expanded={squadMenuOpen}
              aria-label={t('topbar.squadMenuTitle')}
              onClick={() => setSquadMenuOpen((v) => !v)}
              title={t('topbar.squadMenuTitle')}
              className={`focus-ring inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md transition-colors ${
                squadMenuOpen
                  ? 'bg-[var(--bg-surface)]/90 text-[var(--text-primary)]'
                  : activeView === 'panes' && activeComparePane
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-fg)]'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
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
                  disabled={changingPane || runningPanes.length === orderedConfigs.length}
                  onClick={() => void handleStartAll()}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5 text-[var(--accent-fg)]" />
                  <span>{t('panes.startAll')}</span>
                </button>
                <button
                  type="button"
                  data-testid="stop-all-panes"
                  onClick={requestStopAll}
                  disabled={changingPane || runningPanes.length === 0}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] transition-colors hover:bg-rose-500/10 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:text-rose-400"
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

                {canSplitCompare && compareCandidates.length > 0 && (
                  <>
                    <div className="my-1 h-px bg-[var(--border-subtle)]" />
                    <div className="px-2.5 py-1 text-[0.6875rem] font-medium text-[var(--text-muted)]">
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
                            setSplitComparePaneId(selected ? null : candidate.id);
                            setSquadMenuOpen(false);
                          }}
                          className={`focus-ring flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                            selected
                              ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent-fg)]'
                              : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Columns2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${meta.dotClass}`} />
                            <span className="truncate">{candidate.name}</span>
                          </span>
                          <span className="font-mono-code inline-flex shrink-0 items-center gap-1 text-[0.625rem] text-[var(--text-muted)]">
                            <CliBrandIcon id={candidate.adapterId} size="xs" />
                            <span>{candidate.adapterId}</span>
                          </span>
                        </button>
                      );
                    })}
                    {activeComparePane && (
                      <button
                        type="button"
                        data-testid="topbar-split-compare-clear"
                        onClick={() => {
                          setSplitComparePaneId(null);
                          setSquadMenuOpen(false);
                        }}
                        className="focus-ring flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        <span>{t('topbar.compareExitTitle')}</span>
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
          )}
        </div>
      )}

      {/* Right Utility Cluster: Companion Drawers + Command Palette + Quick New Task */}
      <div className="shell-tools mac-titlebar-no-drag ml-auto flex shrink-0 items-center gap-1 md:gap-1.5">
        {loadingSnapshot && (
          <RefreshCw
            className="hidden h-3.5 w-3.5 shrink-0 motion-safe:animate-spin text-[var(--text-muted)] md:block"
            aria-label={t('topbar.refreshingWorkspace')}
          />
        )}

        {activeWorkspace && activeView === 'panes' && COMPANION_TOGGLES.map(({ tab, label, title, icon: Icon, shortcutId }) => {
          const shortcutLabel = getEffectiveShortcutLabel(shortcutId, platform, shortcutOverrides);
          return (
          <button
            key={tab}
            type="button"
            data-testid={`topbar-${tab}-toggle`}
            aria-label={t(label)}
            aria-pressed={activeDrawerEntry === tab}
            aria-controls={activeView === 'panes' && changesDrawerOpen ? 'changes-companion-drawer' : undefined}
            onClick={() => toggleCompanionDrawer(tab)}
            title={shortcutLabel ? t(title, { shortcut: shortcutLabel }) : t(label)}
            className={`focus-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs transition-colors ${MOBILE_ACTION_CLASS} ${
              activeDrawerEntry === tab
                ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent-fg)] ring-1 ring-inset ring-[var(--accent-border)]'
                : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden xl:inline">{t(label)}</span>
          </button>
          );
        })}

        {activeWorkspace && activeView === 'panes' && (
          <span
            aria-hidden="true"
            className="mx-0.5 hidden h-3.5 w-px shrink-0 bg-[var(--border-subtle)] sm:inline-block"
          />
        )}

        <button
          type="button"
          data-testid="topbar-mobile-alerts"
          aria-haspopup="dialog"
          aria-expanded={alertsPopoverOpen}
          aria-controls={alertsPopoverOpen ? 'alerts-popover-dialog' : undefined}
          aria-label={t('topbar.alertsTitle')}
          title={t('topbar.alertsTitle')}
          onClick={() => setAlertsPopoverOpen(!alertsPopoverOpen)}
          className={`focus-ring relative inline-flex h-7 cursor-pointer items-center justify-center rounded-md px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:hidden ${MOBILE_ACTION_CLASS}`}
        >
          <Bell
            aria-hidden="true"
            className={`h-3.5 w-3.5 shrink-0 ${
              unackedAlertCount > 0 ? 'text-amber-500' : 'text-[var(--text-muted)]'
            }`}
          />
          {unackedAlertCount > 0 && (
            <span
              data-testid="topbar-mobile-alerts-count"
              className="font-mono-code tabular-nums absolute right-1 top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-amber-500/20 px-1 text-[0.5625rem] font-semibold leading-none text-amber-800 dark:text-amber-300"
            >
              {unackedAlertCount}
            </span>
          )}
        </button>

        {showHostedLogout && (
          <button
            type="button"
            data-testid="topbar-logout"
            disabled={loggingOut}
            onClick={() => useAppStore.getState().requestSettingsNavigation(() => {
              setLoggingOut(true);
              void logoutWebSession().finally(() => setLoggingOut(false));
            })}
            title={t('topbar.logoutTitle')}
            aria-label={t('topbar.logout')}
            className={`shell-logout focus-ring inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50 ${MOBILE_ACTION_CLASS}`}
          >
            <LogOut aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            <span className="hidden xl:inline">{t('topbar.logout')}</span>
          </button>
        )}

        <button
          type="button"
          data-testid="command-palette-trigger"
          onClick={onOpenCommandPalette}
          title={
            paletteShortcut
              ? t('topbar.commandPaletteTitle', { shortcut: paletteShortcut })
              : t('topbar.openCommandPalette')
          }
          aria-label={t('topbar.openCommandPalette')}
          className={`focus-ring inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:bg-[var(--bg-app)]/70 md:ring-1 md:ring-inset md:ring-[var(--border-subtle)] md:hover:bg-[var(--bg-surface)] md:hover:ring-[var(--border-default)] ${MOBILE_ACTION_CLASS}`}
        >
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <span className="hidden lg:@[32rem]:inline">{t('topbar.commands')}</span>
          {paletteShortcut && (
            <kbd className="font-mono-code hidden rounded bg-[var(--bg-elevated)] px-1 py-0.5 text-[0.625rem] leading-none text-[var(--text-muted)] md:@[26rem]:inline-block">
              {paletteShortcut}
            </kbd>
          )}
        </button>

        {activeWorkspace ? (
          <button
            type="button"
            data-testid="topbar-new-task"
            data-emphasis={isPrimaryNewTaskView ? 'primary' : 'secondary'}
            onClick={onQuickNewTask}
            title={newTaskShortcut ? `${taskAction} (${newTaskShortcut})` : taskAction}
            data-has-draft={hasDraft || undefined}
            data-draft-count={draftCount || undefined}
            aria-label={hasDraft ? taskAction : undefined}
            className={`focus-ring inline-flex h-7 cursor-pointer items-center justify-center gap-1 rounded-md px-2 text-xs font-medium transition ${MOBILE_ACTION_CLASS} sm:pl-2 sm:pr-2.5 ${
              isPrimaryNewTaskView
                ? 'bg-[var(--accent)] text-white shadow-[var(--shadow-accent-btn)] hover:brightness-110'
                : 'bg-[var(--bg-app)]/70 text-[var(--text-secondary)] ring-1 ring-inset ring-[var(--border-subtle)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] hover:ring-[var(--border-default)]'
            }`}
          >
            <TaskIcon
              aria-hidden="true"
              className={`h-3.5 w-3.5 ${
                isPrimaryNewTaskView ? 'text-white/95' : 'text-[var(--text-muted)]'
              }`}
            />
            <span className="sr-only sm:@[26rem]:not-sr-only">{draftCount > 1 ? t('board.draft.count', { count: draftCount }) : t(hasDraft ? 'board.draft.short' : 'topbar.task')}</span>
          </button>
        ) : (
          workspaces.length > 0 && (
            <button
              type="button"
              data-testid="topbar-new-workspace"
              onClick={() => setNewWorkspaceModalOpen(true)}
              className={`focus-ring inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md bg-[var(--accent)] px-2.5 text-xs font-medium text-white shadow-[var(--shadow-accent-btn)] transition hover:brightness-110 ${MOBILE_ACTION_CLASS}`}
            >
              <Plus className="h-3.5 w-3.5 text-white/95" />
              <span className="sr-only sm:@[26rem]:not-sr-only">{t('topbar.newWorkspace')}</span>
            </button>
          )
        )}
      </div>
    </header>
    {stopRequest && activeWorkspace?.id === stopRequest.workspaceId && (
      <ConfirmDialog
        open
        title={t('topbar.stopAllTitle', { name: activeWorkspace.name })}
        description={t('topbar.stopAllDescription', { count: stopRequest.paneIds.length })}
        confirmLabel={t('panes.stopAll')}
        onConfirm={stopConfirmedPanes}
        onCancel={() => setStopRequest(null)}
      />
    )}
  </>);
}
