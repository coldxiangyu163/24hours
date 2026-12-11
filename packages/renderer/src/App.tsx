import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { apiClient } from './api/client';
import { wsClient } from './api/ws';
import { LOCALE_STORAGE_KEY, normalizeLocale, useI18n, type TranslationKey } from './i18n';
import { syncNativeWindowTheme, useAppStore, type SettingsTabId } from './store/appStore';
import { ConfirmDialog } from './components/layout/ConfirmDialog';
import { getThemePreset } from './theme/presets';
import { BLOCKING_MODAL_SELECTOR, hasOpenOverlay } from './components/common/overlayStack';
import { SidebarRail } from './components/layout/SidebarRail';
import {
  clampSidebarWidth,
  getMaxSidebarWidth,
  loadPreferredSidebarWidth,
  readSidebarViewportWidth,
  saveSidebarWidth,
} from './components/layout/sidebarWidth';
import { TopBar } from './components/layout/TopBar';
import { CommandPalette } from './components/layout/CommandPalette';
import {
  InsecureNetworkBanner,
  UntrustedRepoConfigBanner,
} from './components/layout/SecurityBanners';
import { DesktopUpdateNotice } from './components/layout/DesktopUpdateNotice';
import { WorkspaceLanding } from './components/layout/OnboardingEmptyState';
import { NewWorkspaceModal } from './components/layout/NewWorkspaceModal';
import { AlertsPopover } from './components/layout/AlertsPopover';
import { ShortcutsAboutModal } from './components/layout/ShortcutsAboutModal';
import { ToastContainer } from './components/layout/ToastContainer';
import { PanesView } from './components/panes/PanesView';
import {
  buildWorkspaceTabs,
  loadWorkspaceTabOrder,
  resolveActiveWorkspaceTab,
} from './components/panes/splitLayout';
import { BoardView } from './components/board/BoardView';
import { NewTaskModal } from './components/board/NewTaskModal';
import { PatrolModal } from './components/patrols/PatrolModal';
import { ModalShell } from './components/common/ModalShell';
import { resolveOverlayInlineInsetPx } from './utils/windowChrome';
import { applyRendererPlatformAttribute } from './utils/platform';

const AddMachineModal = lazy(() =>
  import('./components/layout/AddMachineModal').then((m) => ({ default: m.AddMachineModal })),
);
const SettingsView = lazy(() =>
  import('./components/settings/SettingsView').then((m) => ({ default: m.SettingsView })),
);
import { applyFontFamiliesToDocument } from './utils/fonts';
import { hasDesktopMachinesBridge } from './utils/machines';
import {
  isEditableInputTarget,
  isImeComposingEvent,
  isMacShortcutPlatform,
  isShortcutRecordingActive,
  resolveGlobalAppShortcut,
  type GlobalAppShortcutAction,
} from './utils/shortcuts';
import type { NavViewId } from './vite-env';

export { resolveGlobalAppShortcut, type GlobalAppShortcutAction };

export const XTERM_PLUGINS_READY = true;

const VALID_VIEWS: ReadonlySet<string> = new Set(['panes', 'board', 'settings']);

const SETTINGS_TAB_LABEL_KEYS: Record<SettingsTabId, TranslationKey> = {
  general: 'settings.tab.general',
  shortcuts: 'settings.tab.shortcuts',
  workspaces: 'settings.tab.workspaces',
  adapters: 'settings.tab.adapters',
  daemon: 'settings.tab.daemon',
  webhooks: 'settings.tab.webhooks',
  squad: 'settings.tab.squad',
  policy: 'settings.tab.policy',
  patrols: 'nav.patrols',
};

function SettingsNavigationGuardDialog() {
  const pendingSettingsNavigation = useAppStore((s) => s.pendingSettingsNavigation);
  const settingsTab = useAppStore((s) => s.settingsTab);
  const confirmPendingSettingsNavigation = useAppStore((s) => s.confirmPendingSettingsNavigation);
  const cancelPendingSettingsNavigation = useAppStore((s) => s.cancelPendingSettingsNavigation);
  const { t } = useI18n();

  if (pendingSettingsNavigation === null) return null;

  const sectionLabelKey = SETTINGS_TAB_LABEL_KEYS[settingsTab] ?? 'settings.title';
  return (
    <ConfirmDialog
      open
      title={t('settings.discardDialogTitle')}
      description={t('settings.discardDialogDesc', { section: t(sectionLabelKey) })}
      confirmLabel={t('settings.discardDialogConfirm')}
      cancelLabel={t('settings.discardDialogCancel')}
      destructive
      onConfirm={confirmPendingSettingsNavigation}
      onCancel={cancelPendingSettingsNavigation}
    />
  );
}

function LazyDesktopModals() {
  const addMachineModalOpen = useAppStore((s) => s.addMachineModalOpen);
  const [mountAddMachine, setMountAddMachine] = useState(addMachineModalOpen);

  useEffect(() => {
    if (addMachineModalOpen && !mountAddMachine) setMountAddMachine(true);
  }, [addMachineModalOpen, mountAddMachine]);

  return (
    <>
      <Suspense fallback={null}>
        {(mountAddMachine || addMachineModalOpen) && <AddMachineModal />}
      </Suspense>
      <ShortcutsAboutModal />
    </>
  );
}

function isElementVisible(el: HTMLElement): boolean {
  return el.checkVisibility?.({ visibilityProperty: true }) !== false;
}

// 抽屉都由 DrawerShell 渲染，根节点带 data-overlay-role="drawer"；伴随面板另带 data-companion，未保存修改带 data-dirty="true"
const DIRTY_DRAWER_SELECTOR = '[data-overlay-role="drawer"][data-dirty="true"]';
const INSPECTION_DRAWER_SELECTOR = `[data-overlay-role="drawer"]:not([data-companion]), ${DIRTY_DRAWER_SELECTOR}`;

interface GlobalEntryGuard {
  /** 发起方所在的浮层（命令面板）：它和它里面的弹窗都不算 */
  within?: HTMLElement | null;
  /**
   * 只有它本身不算（设置浮层、手机侧栏抽屉）：在里面另开的弹窗仍然挡住，
   * 比如设置里的新建巡检、侧栏里删除工作区的确认框
   */
  self?: HTMLElement | null;
  /** 没有未保存修改的检视抽屉也放行：只给「跳到下一个待处理」，它本来就是在任务之间跳 */
  passCleanDrawers?: boolean;
}

/**
 * 全局入口（快捷键、托盘跳转、顶栏新建、命令面板）是否被挡住，所有入口共用这一条规则：
 * - 可见的阻塞弹窗（BLOCKING_MODAL_SELECTOR，含模态抽屉）挡住；
 * - 可见的检视抽屉（任务详情这类非模态抽屉）挡住，开着时不在上面再叠新建、面板，也不切走；
 * - 伴随面板（变更、文件，DrawerShell 的 companion）不挡，窄屏盖上来时和宽屏停靠时一样；
 * - 任何抽屉有未保存修改时都挡住。
 */
function isGlobalEntryBlocked({ within, self, passCleanDrawers = false }: GlobalEntryGuard = {}): boolean {
  for (const dialog of document.querySelectorAll<HTMLElement>(BLOCKING_MODAL_SELECTOR)) {
    if (dialog === self || within?.contains(dialog)) continue;
    if (isElementVisible(dialog)) return true;
  }
  const drawers = passCleanDrawers ? DIRTY_DRAWER_SELECTOR : INSPECTION_DRAWER_SELECTOR;
  for (const drawer of document.querySelectorAll<HTMLElement>(drawers)) {
    if (isElementVisible(drawer)) return true;
  }
  return false;
}

export function App() {
  const { t } = useI18n();
  const activeView = useAppStore((s) => s.activeView);
  const settingsReturnView = useAppStore((s) => s.settingsReturnView);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const settingsOpen = activeView === 'settings';
  // 设置是盖在工作台上的浮层（照 T3 Code）：主区继续显示打开设置前的视图，关闭后回到原处
  const stageView = settingsOpen ? settingsReturnView : activeView;
  const settingsOverlayRef = useRef<HTMLElement | null>(null);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const themePreset = useAppStore((s) => s.themePreset);
  const railCollapsed = useAppStore((s) => s.railCollapsed);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const warmWorkspaceIds = useAppStore((s) => s.warmWorkspaceIds);
  const warmWorkspaceSnapshots = useAppStore((s) => s.warmWorkspaceSnapshots);

  const fetchHealth = useAppStore((s) => s.fetchHealth);
  const fetchAuthSession = useAppStore((s) => s.fetchAuthSession);
  const fetchAdapters = useAppStore((s) => s.fetchAdapters);
  const fetchWorkspaces = useAppStore((s) => s.fetchWorkspaces);
  const setWsStatus = useAppStore((s) => s.setWsStatus);
  const handleWsEvent = useAppStore((s) => s.handleWsEvent);
  const setDaemonTarget = useAppStore((s) => s.setDaemonTarget);
  const syncMachines = useAppStore((s) => s.syncMachines);
  const handleMachineStateChange = useAppStore((s) => s.handleMachineStateChange);
  const handleNotificationTarget = useAppStore((s) => s.handleNotificationTarget);
  const setLocale = useAppStore((s) => s.setLocale);
  const setWindowFullScreen = useAppStore((s) => s.setWindowFullScreen);

  const [newTaskModalOpen, setNewTaskModalOpen] = useState(false);
  const [newPatrolModalOpen, setNewPatrolModalOpen] = useState(false);
  const [navigationDialog, setNavigationDialog] = useState<'drawer' | 'palette' | null>(null);
  const [viewportWidth, setViewportWidth] = useState<number>(readSidebarViewportWidth);
  const [sidebarWidth, setSidebarWidth] = useState<number>(loadPreferredSidebarWidth);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const commandPaletteRef = useRef<HTMLDivElement>(null);
  const mobileNavOpen = navigationDialog === 'drawer';
  const commandPaletteOpen = navigationDialog === 'palette';
  const closeNavigationDialog = useCallback(() => setNavigationDialog(null), []);
  // 手机侧栏抽屉开着时它本身是模态弹窗，从它按 Ctrl+K 换成命令面板；侧栏里另开的确认框照样挡住
  const canOpenCommandPalette = useCallback(
    () => !isGlobalEntryBlocked({ self: sidebarRef.current?.querySelector<HTMLElement>('aside[aria-modal="true"]') }),
    [],
  );
  const hasTaskWorkspace = activeWorkspace !== null && activeWorkspace.id === activeWorkspaceId;
  const taskDialogVisible = newTaskModalOpen && hasTaskWorkspace;
  const workspaceInert = taskDialogVisible || commandPaletteOpen;

  useEffect(() => {
    if (!mobileNavOpen) return;
    const desktop = window.matchMedia('(min-width: 48rem)');
    const closeOnDesktop = (event: MediaQueryListEvent) => {
      if (event.matches) setNavigationDialog((open) => open === 'drawer' ? null : open);
    };
    desktop.addEventListener('change', closeOnDesktop);
    return () => desktop.removeEventListener('change', closeOnDesktop);
  }, [mobileNavOpen]);

  useEffect(() => {
    const preset = getThemePreset(themePreset);
    wsClient.syncDisplayFacts({
      fg: preset.xtermTheme.foreground,
      bg: preset.xtermTheme.background,
      cursor: preset.xtermTheme.cursor,
    });
  }, [themePreset]);

  // Sync Electron bridge daemon info (if running inside Electron) & native menu navigation
  useEffect(() => {
    const platform = applyRendererPlatformAttribute();
    const { uiFontFamily, terminalFontFamily } = useAppStore.getState();
    applyFontFamiliesToDocument(uiFontFamily, terminalFontFamily, document, platform);
    const bridge = window.twentyFourHours;
    if (!bridge) return;

    syncNativeWindowTheme(useAppStore.getState().themePreset);

    let disposed = false;
    let fullScreenEventReceived = false;
    const unsubFullScreen = bridge.onFullScreenChange?.((isFullScreen) => {
      fullScreenEventReceived = true;
      setWindowFullScreen(Boolean(isFullScreen));
    });
    if (bridge.getWindowFullScreen) {
      void Promise.resolve(bridge.getWindowFullScreen())
        .then((isFullScreen) => {
          if (!disposed && !fullScreenEventReceived) {
            setWindowFullScreen(Boolean(isFullScreen));
          }
        })
        .catch(() => {
          // ignore IPC errors
        });
    }

    const unsubMachines = bridge.onMachineStateChange?.((event) => {
      if (!disposed) {
        handleMachineStateChange(event);
      }
    });

    if (hasDesktopMachinesBridge(bridge)) {
      void syncMachines();
    } else if (bridge.getDaemonInfo) {
      void bridge
        .getDaemonInfo()
        .then((info) => {
          if (disposed) return;
          useAppStore.getState().setDaemonInfo(info ?? null);
          const url = (info?.daemonUrl || info?.url)?.trim().replace(/\/+$/, '');
          const token = (info?.authToken ?? '').trim();
          const current = useAppStore.getState();
          if (url && (url !== current.daemonUrl || token !== current.authToken)) {
            void setDaemonTarget(url, token, { persistToDesktop: false, silent: true });
          }
        })
        .catch(() => {
          // ignore IPC errors
        });
    }

    if (bridge.getDesktopPreferences) {
      void bridge
        .getDesktopPreferences()
        .then((prefs) => {
          let storedRaw: string | null = null;
          try {
            storedRaw = window.localStorage?.getItem(LOCALE_STORAGE_KEY) ?? null;
          } catch {
            storedRaw = null;
          }
          const hasStoredLocale = normalizeLocale(storedRaw) !== null;
          const desktopLocale = normalizeLocale(prefs?.locale);

          if (!hasStoredLocale && desktopLocale) {
            setLocale(desktopLocale);
          } else {
            const currentLocale = useAppStore.getState().locale;
            if (desktopLocale !== currentLocale && bridge.setDesktopPreferences) {
              void Promise.resolve(
                bridge.setDesktopPreferences({ locale: currentLocale }),
              ).catch(() => {
                // ignore IPC errors
              });
            }
          }
        })
        .catch(() => {
          // ignore IPC errors
        });
    } else if (bridge.setDesktopPreferences) {
      const currentLocale = useAppStore.getState().locale;
      void Promise.resolve(bridge.setDesktopPreferences({ locale: currentLocale })).catch(() => {
        // ignore IPC errors
      });
    }

    const unsubNav = bridge.onNavigate?.((view) => {
      if (isGlobalEntryBlocked()) return;
      // 托盘菜单的“巡检”是跳转目标：打开设置里的巡检页签
      if (view === 'patrols') {
        useAppStore.getState().openPatrols();
      } else if (VALID_VIEWS.has(view)) {
        setActiveView(view as NavViewId);
      }
    });

    const unsubNotif = bridge.onNotificationClick?.((target) => {
      handleNotificationTarget(target);
    });

    return () => {
      disposed = true;
      unsubMachines?.();
      unsubFullScreen?.();
      unsubNav?.();
      unsubNotif?.();
    };
  }, [
    setActiveView,
    setDaemonTarget,
    syncMachines,
    handleMachineStateChange,
    handleNotificationTarget,
    setLocale,
    setWindowFullScreen,
  ]);

  // Global Cmd/Ctrl+1..4, Cmd/Ctrl+, navigation shortcuts and Cmd/Ctrl+K Command Palette
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposingEvent(e) || isShortcutRecordingActive()) return;

      if (e.key === 'Escape' && mobileNavOpen && !e.defaultPrevented && !hasOpenOverlay()) {
        closeNavigationDialog();
        return;
      }

      const action = resolveGlobalAppShortcut(
        e,
        isMacShortcutPlatform(),
        useAppStore.getState().shortcutOverrides,
      );
      if (!action) return;

      if (action === 'toggle-palette') {
        if (!commandPaletteOpen && !canOpenCommandPalette()) return;
        e.preventDefault();
        setNavigationDialog((open) => open === 'palette' ? null : 'palette');
        return;
      }
      // 设置是浮层：它开着时快捷键照常生效，先关设置（有未保存修改时先确认）再执行；
      // 在设置里另开的弹窗（新建巡检、添加机器等）仍然挡住快捷键
      const settingsOverlay = settingsOverlayRef.current;
      const runAfterClosingSettings = (run: () => void) => {
        const st = useAppStore.getState();
        if (st.activeView !== 'settings') {
          run();
          return;
        }
        st.requestSettingsNavigation(() => {
          useAppStore.getState().closeSettings();
          run();
        });
      };
      if (action === 'jump-next-attention') {
        if (
          isGlobalEntryBlocked({ self: settingsOverlay, passCleanDrawers: true }) ||
          isEditableInputTarget(e.target)
        ) {
          return;
        }
        e.preventDefault();
        runAfterClosingSettings(() => {
          const st = useAppStore.getState();
          if (st.activeWorkspace) st.jumpToNextAttentionItem();
        });
        return;
      }
      if (isGlobalEntryBlocked({ self: settingsOverlay })) return;
      if (
        isEditableInputTarget(e.target) &&
        (action === 'toggle-zoom' ||
          action === 'toggle-board' ||
          action === 'panes' ||
          action === 'patrols' ||
          action === 'new-task' ||
          action === 'new-patrol' ||
          action === 'new-workspace' ||
          action === 'open-commits' ||
          action === 'prev-tab' ||
          action === 'next-tab' ||
          (typeof action === 'object' && action.type === 'select-workspace'))
      ) {
        return;
      }
      e.preventDefault();
      // 再按一次设置快捷键时设置已经开着，不用先关
      if (action === 'settings') {
        setActiveView('settings');
        return;
      }
      const runAction = () => {
        if (action === 'toggle-board') {
          setActiveView(useAppStore.getState().activeView === 'board' ? 'panes' : 'board');
          return;
        }
        if (action === 'panes') {
          if (useAppStore.getState().activeWorkspace) setActiveView('panes');
          return;
        }
        if (action === 'patrols') {
          if (useAppStore.getState().activeWorkspace) useAppStore.getState().openPatrols();
          return;
        }
        if (action === 'new-task') {
          const st = useAppStore.getState();
          if (st.activeWorkspace && st.activeWorkspace.id === st.activeWorkspaceId) {
            setNewTaskModalOpen(true);
          }
          return;
        }
        if (action === 'new-patrol') {
          if (useAppStore.getState().activeWorkspace) {
            setNewPatrolModalOpen(true);
          }
          return;
        }
        if (action === 'new-workspace') {
          useAppStore.getState().setNewWorkspaceModalOpen(true);
          return;
        }
        if (action === 'ui-font-increase') {
          useAppStore.getState().adjustUiFontSize(1);
          return;
        }
        if (action === 'ui-font-decrease') {
          useAppStore.getState().adjustUiFontSize(-1);
          return;
        }
        if (action === 'ui-font-reset') {
          useAppStore.getState().resetUiFontSize();
          return;
        }
        if (action === 'toggle-sidebar') {
          useAppStore.getState().toggleRailCollapsed();
          return;
        }
        if (action === 'open-commits') {
          const st = useAppStore.getState();
          if (st.activeWorkspace) st.openCompanionDrawer('commits');
          return;
        }
        if (action === 'toggle-changes' || action === 'toggle-files') {
          const st = useAppStore.getState();
          if (st.activeWorkspace) st.toggleCompanionDrawer(action === 'toggle-files' ? 'files' : 'changes');
          return;
        }
        if (action === 'toggle-zoom') {
          const st = useAppStore.getState();
          if (st.splitComparePaneId) {
            st.setSplitComparePaneId(null);
          } else if (st.maximizedPaneId) {
            st.toggleMaximizePane(st.maximizedPaneId);
          } else if (st.focusedPaneId) {
            st.toggleMaximizePane(st.focusedPaneId);
          }
          return;
        }
        if (typeof action === 'object' && action.type === 'select-workspace') {
          const st = useAppStore.getState();
          const targetWs = st.workspaces[action.index];
          if (targetWs && (targetWs.id !== st.activeWorkspaceId || st.activeView !== 'panes')) {
            void st.navigateToWorkspace(targetWs.id, () => st.setActiveView('panes'));
          }
          return;
        }
        if (
          action === 'prev-tab' ||
          action === 'next-tab' ||
          (typeof action === 'object' && action.type === 'select-tab')
        ) {
          const st = useAppStore.getState();
          const ws = st.activeWorkspace;
          if (!ws) {
            if (typeof action === 'object') {
              // 第 3 位原来是巡检视图；巡检需要工作区，没有工作区时这一位不响应
              const fallbackViews: (NavViewId | undefined)[] = ['panes', 'board', undefined, 'settings'];
              const v = fallbackViews[action.index];
              if (v) setActiveView(v);
            }
            return;
          }
          const tabOrder = st.workspaceTabOrder[ws.id] ?? loadWorkspaceTabOrder(ws.id);
          const paneTabs = buildWorkspaceTabs(ws.panes, tabOrder);
          // Unified top strip sequence: [...terminalTabs, 'board']
          const totalTabs = paneTabs.length + 1;
          if (typeof action === 'object') {
            if (action.index < paneTabs.length) {
              st.selectWorkspaceTab(paneTabs[action.index]!.id);
            } else if (action.index === paneTabs.length) {
              setActiveView('board');
            }
            return;
          }
          const activePaneTab = resolveActiveWorkspaceTab(
            paneTabs,
            st.activeWorkspaceTabId,
            st.focusedPaneId,
          );
          const currentIdx =
            st.activeView === 'board'
              ? paneTabs.length
              : Math.max(
                  0,
                  paneTabs.findIndex((item) => item.id === activePaneTab?.id),
                );
          const delta = action === 'next-tab' ? 1 : -1;
          const nextIdx = (currentIdx + delta + totalTabs) % totalTabs;
          if (nextIdx < paneTabs.length) {
            st.selectWorkspaceTab(paneTabs[nextIdx]!.id);
          } else {
            setActiveView('board');
          }
          return;
        }
        setActiveView(action);
      };
      runAfterClosingSettings(runAction);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setActiveView, closeNavigationDialog, mobileNavOpen, commandPaletteOpen, canOpenCommandPalette]);

  // Initial data bootstrap & WebSocket connection
  useEffect(() => {
    const unsubStatus = wsClient.onStatus(setWsStatus);
    const unsubEvents = wsClient.onEvent(handleWsEvent);
    const unsubUnauthorized = apiClient.onUnauthorized(() => {
      useAppStore.getState().handleSessionExpired();
    });
    const unsubWsAuthFailure = wsClient.onAuthFailure(() => {
      useAppStore.getState().handleSessionExpired();
    });

    const { daemonUrl, authToken } = useAppStore.getState();
    if (!hasDesktopMachinesBridge() && daemonUrl.trim()) {
      wsClient.connect(daemonUrl, authToken);
      void Promise.all([fetchHealth(), fetchAuthSession(), fetchAdapters(), fetchWorkspaces()]);
    }

    const healthInterval = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchHealth();
      const sess = useAppStore.getState().webAuthSession;
      if (sess?.webUiEnabled && sess.authRequired && sess.authenticated) {
        void fetchAuthSession();
      }
    }, 15_000);

    const handleVisibilityChange = () => {
      if (typeof document === 'undefined' || document.hidden) return;
      if (wsClient.isPtyStreamingPaused()) {
        wsClient.setPtyStreamingPaused(false);
      }
      void fetchHealth();
      const sess = useAppStore.getState().webAuthSession;
      if (sess?.webUiEnabled && sess.authRequired && sess.authenticated) {
        void fetchAuthSession();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      window.clearInterval(healthInterval);
      unsubStatus();
      unsubEvents();
      unsubUnauthorized();
      unsubWsAuthFailure();
    };
  }, [
    fetchHealth,
    fetchAuthSession,
    fetchAdapters,
    fetchWorkspaces,
    setWsStatus,
    handleWsEvent,
  ]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setViewportWidth(readSidebarViewportWidth());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const maxSidebarWidth = getMaxSidebarWidth(viewportWidth);
  const effectiveSidebarWidth = clampSidebarWidth(sidebarWidth, viewportWidth);
  const handleSidebarWidthChange = useCallback((nextWidth: number, commit: boolean) => {
    const currentViewport = readSidebarViewportWidth();
    const resolved = commit
      ? saveSidebarWidth(nextWidth, currentViewport)
      : clampSidebarWidth(nextWidth, currentViewport);
    setSidebarWidth(resolved);
  }, []);

  const displayedWorkspaceId = activeWorkspace?.id ?? null;
  // Keep mounted warm workspace stages in a deterministic sorted DOM order so LRU promotions
  // never reorder existing sibling DOM nodes (which resets .xterm-viewport scrollTop in Chromium).
  const mountedWorkspaceIds = useMemo(() => {
    const idSet = new Set<string>();
    for (const id of warmWorkspaceIds) {
      if (
        warmWorkspaceSnapshots[id] &&
        (workspaces.some((w) => w.id === id) || activeWorkspace?.id === id)
      ) {
        idSet.add(id);
      }
    }
    if (activeWorkspace) {
      idSet.add(activeWorkspace.id);
    }
    return Array.from(idSet).sort();
  }, [warmWorkspaceIds, warmWorkspaceSnapshots, workspaces, activeWorkspace]);

  const appShellStyle = {
    '--rail-width': railCollapsed ? '3rem' : `${effectiveSidebarWidth}px`,
  } as CSSProperties;

  return (
    <div
      data-testid="app-shell"
      style={appShellStyle}
      className="flex h-full w-full max-w-full overflow-hidden bg-[var(--bg-app)] text-[var(--text-primary)]"
    >
      <div ref={sidebarRef} className="contents" inert={workspaceInert}>
        <SidebarRail
          mobileOpen={mobileNavOpen}
          onCloseMobile={closeNavigationDialog}
          sidebarWidth={effectiveSidebarWidth}
          maxSidebarWidth={maxSidebarWidth}
          onSidebarWidthChange={handleSidebarWidthChange}
        />
      </div>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden" inert={workspaceInert}>
        <TopBar
          onQuickNewTask={() => {
            if (!isGlobalEntryBlocked()) setNewTaskModalOpen(true);
          }}
          onOpenCommandPalette={() => {
            if (canOpenCommandPalette()) setNavigationDialog('palette');
          }}
          onOpenMobileNav={() => setNavigationDialog('drawer')}
        />
        <InsecureNetworkBanner />
        <UntrustedRepoConfigBanner />
        <DesktopUpdateNotice />

        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {mountedWorkspaceIds.map((wsId) => {
            const isStageVisible = stageView === 'panes' && displayedWorkspaceId === wsId;
            return (
              <div
                key={wsId}
                data-testid={`workspace-stage-${wsId}`}
                data-stage-visible={isStageVisible ? 'true' : 'false'}
                inert={!isStageVisible}
                aria-hidden={!isStageVisible ? true : undefined}
                className="absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden"
                style={
                  isStageVisible
                    ? { zIndex: 0 }
                    : { visibility: 'hidden', pointerEvents: 'none', zIndex: -1 }
                }
              >
                <PanesView workspaceId={wsId} isVisible={isStageVisible} />
              </div>
            );
          })}

          {!activeWorkspace ? (
            <WorkspaceLanding />
          ) : (
            <Suspense fallback={null}>
              {stageView === 'board' && (
                <BoardView newTaskModalOpen={newTaskModalOpen} />
              )}
            </Suspense>
          )}
        </main>
      </div>

      {/* Global Modals & Overlays */}
      {settingsOpen && (
        <ModalShell
          open
          onClose={closeSettings}
          testId="settings-overlay"
          dialogRef={settingsOverlayRef}
          ariaLabel={t('settings.title')}
          bare
          backdropClassName="z-[var(--z-overlay)] flex items-center justify-center bg-[var(--scrim)]"
        >
          {/* 高最多 1152（窗口矮时上下各留 24），宽最多 1280，左右留白按平台（macOS 避开红绿灯）；窄屏铺满 */}
          <div
            style={{
              width: `min(80rem, calc(100% - ${2 * resolveOverlayInlineInsetPx()}px))`,
              height: 'min(72rem, calc(100% - 3rem))',
            }}
            className="flex flex-col overflow-hidden rounded-2xl bg-[var(--bg-app)] shadow-[var(--shadow-pop)] forced-colors:border forced-colors:border-[CanvasText] max-sm:!h-full max-sm:!w-full max-sm:rounded-none"
          >
            <Suspense fallback={null}>
              <SettingsView suppressNavigationGuardDialog />
            </Suspense>
          </div>
        </ModalShell>
      )}
      <div ref={commandPaletteRef} className="contents">
        <CommandPalette
          open={commandPaletteOpen}
          onClose={closeNavigationDialog}
          onNewTask={() => {
            if (!isGlobalEntryBlocked({ within: commandPaletteRef.current })) setNewTaskModalOpen(true);
          }}
          onNewPatrol={() => setNewPatrolModalOpen(true)}
        />
      </div>
      <NewWorkspaceModal />
      <LazyDesktopModals />
      <SettingsNavigationGuardDialog />
      {hasTaskWorkspace && (
        <NewTaskModal
          key={activeWorkspace.id}
          open={newTaskModalOpen}
          onClose={() => setNewTaskModalOpen(false)}
        />
      )}
      {activeWorkspace && (
        <PatrolModal
          open={newPatrolModalOpen}
          onClose={() => setNewPatrolModalOpen(false)}
        />
      )}
      <AlertsPopover />
      <ToastContainer />
    </div>
  );
}
