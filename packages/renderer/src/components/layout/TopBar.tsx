import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  FileDiff,
  FolderOpen,
  Kanban,
  Layers,
  LogOut,
  Menu as MenuIcon,
  MoreHorizontal,
  Play,
  Plus,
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
  type CustomizableShortcutId,
  type PaneRole,
  type PaneStatus,
} from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import {
  getGlobalUnackedAlertCount,
  useAppStore,
} from '../../store/appStore';
import { PANE_STATUS_META } from '../../utils/format';
import { detectRendererPlatform } from '../../utils/platform';
import { resolveWindowTitleBarLayout } from '../../utils/windowChrome';
import { ConfirmDialog } from './ConfirmDialog';
import { CountBadge, StatusDot } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Menu, MenuItem, MenuLabel, MenuRadioItem, MenuSeparator } from '../ui/menu';
import { Spinner } from '../ui/spinner';
import { ToggleButton } from '../ui/toggle-button';
import { Tooltip } from '../ui/tooltip';
import {
  buildWorkspaceTabs,
  loadWorkspaceTabOrder,
  resolveActiveWorkspaceTab,
  type WorkspaceTabSpec,
} from '../panes/splitLayout';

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
      className="inline-flex items-center gap-0.5 text-11 font-medium text-[var(--warn-fg)]"
      title={
        remainingSec > 0
          ? t('topbar.draftShieldTitle', { seconds: remainingSec })
          : t('topbar.draftShieldDeferredTitle')
      }
      aria-label={t('topbar.draftShieldAria')}
    >
      <Shield aria-hidden="true" className="size-3" />
      <span className="font-mono-code tabular-nums hidden sm:inline">
        {remainingSec > 0 ? `${remainingSec}s` : t('topbar.draftShieldDeferredBadge')}
      </span>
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

  const [stopRequest, setStopRequest] = useState<{ workspaceId: string; paneIds: string[] } | null>(null);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [renamingGroupName, setRenamingGroupName] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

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

  const shortcutOverrides = useAppStore((s) => s.shortcutOverrides);
  const platform = detectRendererPlatform();
  const paletteShortcut = getEffectiveShortcutLabel('command_palette', platform, shortcutOverrides);
  const newTaskShortcut = getEffectiveShortcutLabel('new_task', platform, shortcutOverrides);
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

  const runningPanes = panes.filter((pane) => pane.status !== 'exited');
  const changingPane = orderedConfigs.some((pane) => pendingPaneActions[pane.id]);

  const showSquadMenu = activeView === 'panes' || activeView === 'board';

  useEffect(() => {
    setStopRequest(null);
  }, [workspaceId]);

  const handleStartAll = async () => {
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

  // 菜单选中后焦点已回到「更多」键，确认弹窗关闭时回到那里
  const requestStopAll = () => {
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
    const updates = orderedConfigs
      .filter((c) => Boolean(c.tab && c.tab.trim().length > 0))
      .map((c) => ({ paneId: c.id, tab: null }));
    if (updates.length > 0) {
      await batchUpdatePaneTabs(updates, t('topbar.tabsUngroupedToast'));
    }
  };

  const handleGroupByRole = async () => {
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
      data-mac-traffic-light-inset={
        titleBarLayout.topBarCollapsedInset
          ? 'collapsed-topbar'
          : titleBarLayout.hasTrafficLightInset
            ? 'mobile-only'
            : 'none'
      }
      data-win-titlebar-overlay-inset={titleBarLayout.topBarWindowsOverlayInset ? 'right' : 'none'}
      className={`shell-titlebar-header @container relative flex min-h-10 w-full max-w-full shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--border-subtle)] bg-[var(--bg-rail)] px-2 py-1 sm:px-2.5 md:h-10 md:flex-nowrap md:py-0 ${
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
      }z-[var(--z-nav)]`}
    >
      {/* Left: Mobile drawer trigger + Workspace breadcrumb (only when rail is collapsed or mobile) */}
      <div
        className={`flex min-w-[44px] flex-1 items-center gap-1.5 md:min-w-0 md:flex-initial ${
          activeWorkspace && !railCollapsed ? 'md:hidden' : ''
        }`}
      >
        <Button
          variant="secondary"
          size="md"
          iconOnly
          data-testid="mobile-nav-toggle"
          onClick={onOpenMobileNav}
          aria-label={t('topbar.openNavMenu')}
          className="mac-titlebar-no-drag md:hidden"
        >
          <MenuIcon />
        </Button>

        {activeWorkspace ? (
          <h1
            title={activeWorkspace.name}
            className={`max-w-[116px] truncate pl-1 text-13 font-medium text-[var(--text-primary)] sm:max-w-[160px] ${
              railCollapsed ? '' : 'md:hidden'
            }`}
          >
            {activeWorkspace.name}
          </h1>
        ) : (
          <span className="truncate pl-1 text-12 font-medium text-[var(--text-muted)]">
            {t('topbar.welcome')}
          </span>
        )}
      </div>

      {/* Center / Main: Unified Role-Native Canvas Tab Strip (Terminal Tabs + Board Tab + Squad Menu) */}
      {activeWorkspace && (
        <div className="order-last flex w-full min-w-0 items-center gap-1 md:order-none md:w-auto md:flex-[1_1_8rem]">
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
                  <Input
                    key={tab.id}
                    type="text"
                    aria-label={t('topbar.renameTabAria', { name: groupName })}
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
                    className="mac-titlebar-no-drag w-28 shrink-0"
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
                  className={`mac-titlebar-no-drag focus-ring relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-12 transition-colors ${
                    isTabActive
                      ? 'bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-control)]'
                      : isPairedRight
                        ? 'bg-[var(--bg-selected)] font-medium text-[var(--text-primary)]'
                        : 'bg-transparent font-normal text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/75 hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${statusMeta.dotClass}`} />
                  <span className="max-w-24 truncate sm:max-w-32">{tab.label}</span>
                  {hasUnseenDone && (
                    <StatusDot
                      tone="ok"
                      data-testid={`tab-unseen-done-${tab.id}`}
                      label={t('panes.tab.unseenDoneTitle')}
                    />
                  )}
                  {tab.paneIds.length > 1 && <CountBadge count={tab.paneIds.length} />}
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
              className={`mac-titlebar-no-drag focus-ring relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-12 transition-colors ${
                activeView === 'board'
                  ? 'bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-control)]'
                  : 'bg-transparent font-normal text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/75 hover:text-[var(--text-primary)]'
              }`}
            >
              <Kanban
                aria-hidden="true"
                className={`size-3.5 shrink-0 ${
                  activeView === 'board' ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                }`}
              />
              <span>{t('nav.board')}</span>
              {openTaskCount > 0 && (
                // 有待合并的任务时计数取 ok 色
                <CountBadge tone={readyTaskCount > 0 ? 'ok' : 'neutral'} count={openTaskCount} />
              )}
            </button>
          </div>

          {/* Compact Squad & Tab Organization Menu (in live terminal & board views) */}
          {showSquadMenu && (
            <Menu
              // 切换视图或工作区时菜单换一份，打开着的会关上
              key={`${activeView}:${workspaceId}`}
              align="end"
              testId="topbar-squad-menu"
              aria-label={t('topbar.squadMenuTitle')}
              trigger={(props) => (
                <Tooltip content={t('topbar.squadMenuTitle')}>
                  <Button
                    {...props}
                    variant="secondary"
                    size="md"
                    iconOnly
                    data-testid="topbar-squad-menu-trigger"
                    aria-label={t('topbar.squadMenuTitle')}
                    className="mac-titlebar-no-drag"
                  >
                    <MoreHorizontal aria-hidden="true" />
                  </Button>
                </Tooltip>
              )}
            >
              <MenuItem
                icon={<Play />}
                disabled={changingPane || runningPanes.length === orderedConfigs.length}
                onSelect={() => void handleStartAll()}
              >
                {t('panes.startAll')}
              </MenuItem>
              <MenuItem
                icon={<Square />}
                tone="danger"
                disabled={changingPane || runningPanes.length === 0}
                onSelect={requestStopAll}
              >
                {t('panes.stopAll')}
              </MenuItem>

              {orderedConfigs.length >= 2 && (hasAnyGroupedTabs || orderedConfigs.length >= 3) && (
                <>
                  <MenuSeparator />
                  {hasAnyGroupedTabs ? (
                    <MenuItem icon={<Ungroup />} onSelect={() => void handleSplitAllToIndividualTabs()}>
                      {t('topbar.splitAllTabs')}
                    </MenuItem>
                  ) : (
                    <MenuItem icon={<Layers />} onSelect={() => void handleGroupByRole()}>
                      {t('topbar.groupByRole')}
                    </MenuItem>
                  )}
                </>
              )}

              <MenuSeparator />
              <MenuItem icon={<Plus />} onSelect={openAddPaneInSettings}>
                {t('settings.squad.addPane')}
              </MenuItem>
              <MenuItem icon={<Settings2 />} onSelect={() => openSettingsTab('squad')}>
                {t('panes.manageSquadTitle')}
              </MenuItem>

              {canSplitCompare && compareCandidates.length > 0 && (
                <>
                  <MenuSeparator />
                  <MenuLabel>{t('topbar.compareMenuHeading')}</MenuLabel>
                  {compareCandidates.map((candidate) => {
                    const rt = runtimeMap.get(candidate.id);
                    const st = rt?.status ?? 'exited';
                    const meta = PANE_STATUS_META[st] ?? PANE_STATUS_META.exited;
                    const selected = splitComparePaneId === candidate.id;
                    return (
                      <MenuRadioItem
                        key={candidate.id}
                        checked={selected}
                        onSelect={() => setSplitComparePaneId(selected ? null : candidate.id)}
                      >
                        {/* MenuRadioItem 只有文字位：状态点、名称和 CLI 排成一行 */}
                        <span aria-hidden="true" className={`mr-2 inline-block size-1.5 rounded-full align-middle ${meta.dotClass}`} />
                        {candidate.name}
                        <span className="ml-2 font-mono-code text-12 text-[var(--text-muted)]">{candidate.adapterId}</span>
                      </MenuRadioItem>
                    );
                  })}
                  {activeComparePane && (
                    <MenuItem icon={<X />} onSelect={() => setSplitComparePaneId(null)}>
                      {t('topbar.compareExitTitle')}
                    </MenuItem>
                  )}
                </>
              )}
            </Menu>
          )}
        </div>
      )}

      {/* Right Utility Cluster: Companion Drawers + Command Palette + Quick New Task */}
      <div className="mac-titlebar-no-drag ml-auto flex shrink-0 items-center gap-1 md:gap-1.5">
        {loadingSnapshot && <Spinner label={t('topbar.refreshingWorkspace')} />}

        {activeWorkspace && activeView === 'panes' && COMPANION_TOGGLES.map(({ tab, label, title, icon: Icon, shortcutId }) => {
          const shortcutLabel = getEffectiveShortcutLabel(shortcutId, platform, shortcutOverrides);
          return (
            <Tooltip key={tab} content={shortcutLabel ? t(title, { shortcut: shortcutLabel }) : t(label)}>
              <ToggleButton
                size="md"
                pressed={activeDrawerEntry === tab}
                data-testid={`topbar-${tab}-toggle`}
                aria-label={t(label)}
                aria-controls={activeView === 'panes' && changesDrawerOpen ? 'changes-companion-drawer' : undefined}
                onClick={() => toggleCompanionDrawer(tab)}
              >
                <Icon aria-hidden="true" />
                <span className="hidden xl:inline">{t(label)}</span>
              </ToggleButton>
            </Tooltip>
          );
        })}

        {activeWorkspace && activeView === 'panes' && (
          <span
            aria-hidden="true"
            className="mx-0.5 hidden h-3.5 w-px shrink-0 bg-[var(--border-subtle)] sm:inline-block"
          />
        )}

        <Tooltip content={t('topbar.alertsTitle')}>
          <Button
            variant="secondary"
            size="md"
            iconOnly
            data-testid="topbar-mobile-alerts"
            aria-haspopup="dialog"
            aria-expanded={alertsPopoverOpen}
            aria-controls={alertsPopoverOpen ? 'alerts-popover-dialog' : undefined}
            aria-label={t('topbar.alertsTitle')}
            onClick={() => setAlertsPopoverOpen(!alertsPopoverOpen)}
            className="relative md:hidden"
          >
            <Bell aria-hidden="true" className={unackedAlertCount > 0 ? 'text-[var(--warn-fg)]' : undefined} />
            {unackedAlertCount > 0 && (
              <CountBadge
                tone="warn"
                count={unackedAlertCount}
                data-testid="topbar-mobile-alerts-count"
                className="absolute -right-1 -top-1"
              />
            )}
          </Button>
        </Tooltip>

        {showHostedLogout && (
          <Tooltip content={t('topbar.logoutTitle')}>
            <Button
              variant="secondary"
              size="md"
              data-testid="topbar-logout"
              disabled={loggingOut}
              onClick={() => {
                setLoggingOut(true);
                void logoutWebSession().finally(() => setLoggingOut(false));
              }}
              aria-label={t('topbar.logout')}
            >
              <LogOut aria-hidden="true" />
              <span className="hidden xl:inline">{t('topbar.logout')}</span>
            </Button>
          </Tooltip>
        )}

        <Tooltip
          content={
            paletteShortcut
              ? t('topbar.commandPaletteTitle', { shortcut: paletteShortcut })
              : t('topbar.openCommandPalette')
          }
        >
          <Button
            variant="secondary"
            size="md"
            data-testid="command-palette-trigger"
            onClick={onOpenCommandPalette}
            aria-label={t('topbar.openCommandPalette')}
          >
            <Search aria-hidden="true" />
            <span className="hidden lg:@[32rem]:inline">{t('topbar.commands')}</span>
            {paletteShortcut && (
              <kbd className="font-mono-code hidden rounded-sm bg-[var(--bg-elevated)] px-1 py-0.5 text-11 text-[var(--text-muted)] md:@[26rem]:inline-block">
                {paletteShortcut}
              </kbd>
            )}
          </Button>
        </Tooltip>

        {activeWorkspace ? (
          <Tooltip content={newTaskShortcut ? `${t('topbar.newTaskTitle')} (${newTaskShortcut})` : t('topbar.newTaskTitle')}>
            <Button
              variant="tinted"
              size="md"
              data-testid="topbar-new-task"
              onClick={onQuickNewTask}
            >
              <Plus aria-hidden="true" />
              <span className="sr-only sm:@[26rem]:not-sr-only">{t('topbar.task')}</span>
            </Button>
          </Tooltip>
        ) : (
          workspaces.length > 0 && (
            <Button
              variant="tinted"
              size="md"
              data-testid="topbar-new-workspace"
              onClick={() => setNewWorkspaceModalOpen(true)}
            >
              <Plus aria-hidden="true" />
              <span className="sr-only sm:@[26rem]:not-sr-only">{t('topbar.newWorkspace')}</span>
            </Button>
          )
        )}
      </div>
    </header>
    {stopRequest && activeWorkspace?.id === stopRequest.workspaceId && (
      <ConfirmDialog
        destructive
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
