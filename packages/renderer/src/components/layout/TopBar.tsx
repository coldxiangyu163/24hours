import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AddIcon,
  BellIcon,
  BoardIcon,
  CloseIcon,
  ColumnsIcon,
  DiffIcon,
  FolderOpenIcon,
  LayersIcon,
  LogoutIcon,
  MenuIcon,
  MoreIcon,
  OptionsIcon,
  PlayIcon,
  SearchIcon,
  ShieldIcon,
  StopIcon,
  UngroupIcon,
} from '../ui/icons';
import {
  DEFAULT_DRAFT_WAIT_MS,
  getEffectiveShortcutLabel,
  isExternalPrTask,
  isLocalTaskReadyForMerge,
  type CustomizableShortcutId,
  type PaneRole,
  type PaneStatus,
} from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import {
  getGlobalUnackedAlertCount,
  useAppStore,
} from '../../store/appStore';
import { paneStatusGlyph } from '../../utils/format';
import { detectRendererPlatform } from '../../utils/platform';
import { resolveWindowTitleBarLayout } from '../../utils/windowChrome';
import { ConfirmDialog } from './ConfirmDialog';
import { CountBadge, StatusDot } from '../ui/badge';
import { StatusGlyph } from '../ui/status-glyph';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Kbd } from '../ui/kbd';
import { Menu, MenuItem, MenuLabel, MenuRadioItem, MenuSeparator } from '../ui/menu';
import { SegmentedControl, type SegmentedOption } from '../ui/segmented-control';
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
  icon: typeof DiffIcon;
  shortcutId: CustomizableShortcutId;
}> = [
  { tab: 'changes', label: 'topbar.changes', title: 'topbar.changesTitle', icon: DiffIcon, shortcutId: 'toggle_changes_drawer' },
  { tab: 'files', label: 'topbar.files', title: 'topbar.filesTitle', icon: FolderOpenIcon, shortcutId: 'toggle_files_drawer' },
];

interface TopBarProps {
  onQuickNewTask: () => void;
  onOpenCommandPalette: () => void;
  onOpenMobileNav: () => void;
}

// 看板页签在视图页签里的值；面板页签的 id 都带 pane: 或 group: 前缀，不会撞上
const BOARD_TAB_VALUE = 'view:board';
/** 改名输入框最窄 112，短名字的页签也放得下 */
const RENAME_INPUT_MIN_WIDTH = 112;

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
      <ShieldIcon aria-hidden="true" className="size-3" />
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
  // 改名输入框盖在被改名的页签上：位置相对页签条的外层量出来，页签条横向滚动时跟着走
  const [renameBox, setRenameBox] = useState<{ left: number; width: number } | null>(null);
  // 小队菜单记下是在哪个视图、哪个工作区打开的
  const [squadMenuScope, setSquadMenuScope] = useState<string | null>(null);

  const tabStripWrapRef = useRef<HTMLDivElement>(null);
  const tabButtonsRef = useRef(new Map<string, HTMLButtonElement>());
  const renameEndedRef = useRef(false);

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
    () => tasks.filter((item) => !item.archived && item.status !== 'done' && !isExternalPrTask(item)).length,
    [tasks],
  );
  const readyTaskCount = useMemo(
    () => tasks.filter(isLocalTaskReadyForMerge).length,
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

  const renamingTabId = renamingGroupName === null ? null : `group:${renamingGroupName}`;

  useLayoutEffect(() => {
    const wrap = tabStripWrapRef.current;
    const tab = renamingTabId ? tabButtonsRef.current.get(renamingTabId) : undefined;
    if (!wrap || !tab) {
      setRenameBox(null);
      return;
    }
    const measure = () => {
      const wrapRect = wrap.getBoundingClientRect();
      const tabRect = tab.getBoundingClientRect();
      setRenameBox({ left: tabRect.left - wrapRect.left, width: tabRect.width });
    };
    measure();
    const strip = tab.parentElement;
    strip?.addEventListener('scroll', measure);
    return () => strip?.removeEventListener('scroll', measure);
  }, [renamingTabId]);

  const startGroupRename = (groupName: string) => {
    renameEndedRef.current = false;
    setRenamingGroupName(groupName);
    setRenameDraft(groupName);
  };

  /**
   * 结束改名，只结束一次：按 Enter、Esc 时把焦点还给页签，焦点一离开输入框又会触发 blur 再来一次。
   * 失焦（点到别处）结束时焦点留在用户点的地方。
   */
  const endGroupRename = (groupName: string, returnFocus: boolean): boolean => {
    if (renameEndedRef.current) return false;
    renameEndedRef.current = true;
    setRenamingGroupName(null);
    if (returnFocus) tabButtonsRef.current.get(`group:${groupName}`)?.focus({ preventScroll: true });
    return true;
  };

  const handleCommitGroupRename = async (oldGroupName: string, returnFocus: boolean) => {
    const nextName = renameDraft.trim();
    if (!endGroupRename(oldGroupName, returnFocus)) return;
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

  const menuScope = `${activeView}:${workspaceId}`;
  // 切换视图或工作区时关上打开着的小队菜单，回来时也不会自己再打开
  if (squadMenuScope !== null && squadMenuScope !== menuScope) setSquadMenuScope(null);
  const viewTabValue =
    activeView === 'board' ? BOARD_TAB_VALUE : activeView === 'panes' ? (resolvedTab?.id ?? '') : '';

  const paneTabOptions = workspaceTabs.map((tab): SegmentedOption => {
    const statuses = tab.paneIds.map((id) => runtimeMap.get(id)?.status ?? 'exited');
    const aggStatus = resolveAggregateStatus(statuses);
    const hasUnseenDone = tab.paneIds.some((id) => unseenCompletedSet.has(id));
    const isPairedRight =
      activeView === 'panes' &&
      tab.kind === 'pane' &&
      Boolean(splitComparePaneId && tab.paneIds[0] === splitComparePaneId);

    // 只有发往这个页签里窗格的交接被草稿保护推迟时，才显示倒计时
    const tabPaneIdSet = new Set(tab.paneIds);
    const hasDeferredHandoff = handoffs.some(
      (h) => h.deliveryStatus === 'waiting_draft_shield' && tabPaneIdSet.has(h.toPaneId),
    );
    let shieldUntil: number | null = null;
    if (hasDeferredHandoff) {
      for (const pid of tab.paneIds) {
        const rt = runtimeMap.get(pid);
        const ts = resolveDraftShieldUntilMs(rt?.draftProtectedUntil, rt?.lastHumanInputAt, draftWaitMs);
        if (ts !== null && (shieldUntil === null || ts > shieldUntil)) {
          shieldUntil = ts;
        }
      }
    }

    const singleConfig = tab.kind === 'pane' ? configMap.get(tab.paneIds[0]!) : undefined;
    const groupName = tab.kind === 'group' ? tab.groupName : undefined;
    return {
      value: tab.id,
      'data-testid': singleConfig ? `pane-pill-${singleConfig.id}` : `workspace-tab-${tab.id}`,
      'data-tab-id': tab.id,
      'data-pane-role': singleConfig?.role ?? 'group',
      'data-pane-status': aggStatus,
      'data-unseen-done': hasUnseenDone ? 'true' : undefined,
      title: renderTabTooltip(tab, aggStatus),
      ref: (node: HTMLButtonElement | null) => {
        if (node) tabButtonsRef.current.set(tab.id, node);
        else tabButtonsRef.current.delete(tab.id);
      },
      draggable: true,
      onDragStart: () => setDraggingTabId(tab.id),
      onDragOver: (e) => {
        if (draggingTabId && draggingTabId !== tab.id) e.preventDefault();
      },
      onDrop: (e) => {
        e.preventDefault();
        if (draggingTabId && draggingTabId !== tab.id) reorderWorkspaceTabs(draggingTabId, tab.id);
        setDraggingTabId(null);
      },
      onDragEnd: () => setDraggingTabId(null),
      onDoubleClick: groupName ? () => startGroupRename(groupName) : undefined,
      label: (
        <>
          <StatusGlyph {...paneStatusGlyph(aggStatus)} size="sm" />
          <span className="max-w-24 truncate sm:max-w-32">{tab.label}</span>
          {/* 并排对照时在右侧的那个窗格：页签只能有一个选中，这里用图标标出来 */}
          {isPairedRight && <ColumnsIcon role="img" aria-label={t('topbar.compare')} />}
          {hasUnseenDone && (
            <StatusDot tone="ok" data-testid={`tab-unseen-done-${tab.id}`} label={t('panes.tab.unseenDoneTitle')} />
          )}
          {tab.paneIds.length > 1 && <CountBadge count={tab.paneIds.length} />}
          <DraftShieldTimer tabId={tab.id} deferred={hasDeferredHandoff} draftShieldUntil={shieldUntil} />
        </>
      ),
    };
  });

  const viewTabOptions: SegmentedOption[] = [
    ...paneTabOptions,
    {
      value: BOARD_TAB_VALUE,
      'data-testid': 'topbar-tab-board',
      title: t('palette.viewBoardSubtitle'),
      icon: <BoardIcon aria-hidden="true" />,
      label: (
        <>
          <span>{t('nav.board')}</span>
          {/* 有待合并的任务时计数取 ok 色 */}
          {openTaskCount > 0 && <CountBadge tone={readyTaskCount > 0 ? 'ok' : 'neutral'} count={openTaskCount} />}
        </>
      ),
    },
  ];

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
      className={`shell-titlebar-header @container relative flex min-h-10 w-full max-w-full shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--border-subtle)] bg-[var(--bg-rail)] px-2 py-1 sm:px-3 md:pointer-fine:h-10 md:flex-nowrap md:py-0 ${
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

      {/* 视图页签：面板页签（拖动排序、双击分组页签改名）加看板页签；右边是小队菜单 */}
      {activeWorkspace && (
        <div className="order-last flex w-full min-w-0 items-center gap-1 md:order-none md:w-auto md:flex-[1_1_8rem]">
          <div ref={tabStripWrapRef} className="relative flex min-w-0 flex-1 items-center md:flex-initial">
            <SegmentedControl
              kind="tabs"
              data-testid="top-pane-pills"
              aria-label={t('panes.tabs.ariaLabel')}
              value={viewTabValue}
              onChange={(value) => (value === BOARD_TAB_VALUE ? setActiveView('board') : selectWorkspaceTab(value))}
              options={viewTabOptions}
              className="mac-titlebar-no-drag"
            />
            {renamingGroupName !== null && renameBox && (
              <Input
                type="text"
                aria-label={t('topbar.renameTabAria', { name: renamingGroupName })}
                autoFocus
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onBlur={() => void handleCommitGroupRename(renamingGroupName, false)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleCommitGroupRename(renamingGroupName, true);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    endGroupRename(renamingGroupName, true);
                  }
                }}
                style={{ left: renameBox.left, width: Math.max(renameBox.width, RENAME_INPUT_MIN_WIDTH) }}
                className="mac-titlebar-no-drag absolute top-1/2 -translate-y-1/2"
              />
            )}
          </div>

          {/* 小队菜单：在终端和看板视图里显示 */}
          {showSquadMenu && (
            <Menu
              open={squadMenuScope === menuScope}
              onOpenChange={(next) => setSquadMenuScope(next ? menuScope : null)}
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
                    <MoreIcon aria-hidden="true" />
                  </Button>
                </Tooltip>
              )}
            >
              <MenuItem
                icon={<PlayIcon />}
                disabled={changingPane || runningPanes.length === orderedConfigs.length}
                onSelect={() => void handleStartAll()}
              >
                {t('panes.startAll')}
              </MenuItem>
              <MenuItem
                icon={<StopIcon />}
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
                    <MenuItem icon={<UngroupIcon />} onSelect={() => void handleSplitAllToIndividualTabs()}>
                      {t('topbar.splitAllTabs')}
                    </MenuItem>
                  ) : (
                    <MenuItem icon={<LayersIcon />} onSelect={() => void handleGroupByRole()}>
                      {t('topbar.groupByRole')}
                    </MenuItem>
                  )}
                </>
              )}

              <MenuSeparator />
              <MenuItem icon={<AddIcon />} onSelect={openAddPaneInSettings}>
                {t('settings.squad.addPane')}
              </MenuItem>
              <MenuItem icon={<OptionsIcon />} onSelect={() => openSettingsTab('squad')}>
                {t('panes.manageSquadTitle')}
              </MenuItem>

              {canSplitCompare && compareCandidates.length > 0 && (
                <>
                  <MenuSeparator />
                  <MenuLabel>{t('topbar.compareMenuHeading')}</MenuLabel>
                  {compareCandidates.map((candidate) => {
                    const selected = splitComparePaneId === candidate.id;
                    return (
                      <MenuRadioItem
                        key={candidate.id}
                        checked={selected}
                        // 状态图形放进 14 宽的图标位，名称和其他菜单项对齐
                        icon={
                          <span className="flex size-3.5 items-center justify-center">
                            <StatusGlyph {...paneStatusGlyph(runtimeMap.get(candidate.id)?.status ?? 'exited')} size="sm" />
                          </span>
                        }
                        onSelect={() => setSplitComparePaneId(selected ? null : candidate.id)}
                      >
                        {candidate.name}
                        <span className="ml-2 font-mono-code text-12 text-[var(--text-muted)]">{candidate.adapterId}</span>
                      </MenuRadioItem>
                    );
                  })}
                  {activeComparePane && (
                    <MenuItem icon={<CloseIcon />} onSelect={() => setSplitComparePaneId(null)}>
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
            aria-label={t('topbar.alertsTitle')}
            onClick={() => setAlertsPopoverOpen(!alertsPopoverOpen)}
            className="relative md:hidden"
          >
            <BellIcon aria-hidden="true" className={unackedAlertCount > 0 ? 'text-[var(--warn-fg)]' : undefined} />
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
              <LogoutIcon aria-hidden="true" />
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
            <SearchIcon aria-hidden="true" />
            <span className="hidden lg:@[32rem]:inline">{t('topbar.commands')}</span>
            {paletteShortcut && (
              <Kbd aria-hidden="true" className="hidden md:@[26rem]:inline-flex">
                {paletteShortcut}
              </Kbd>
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
              <AddIcon aria-hidden="true" />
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
              <AddIcon aria-hidden="true" />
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
