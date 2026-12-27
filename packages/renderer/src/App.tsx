import {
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
import { draftKey } from './store/windowDrafts';
import { syncNativeWindowTheme, useAppStore, type SettingsTabId } from './store/appStore';
import { BrandIcon } from './components/common/BrandIcon';
import { ConfirmDialog } from './components/layout/ConfirmDialog';
import { getThemePreset } from './theme/presets';
import { hasOpenOverlay } from './components/common/overlayStack';
import { InboxReturnContext, type InboxPosition } from './components/common/BackToInbox';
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
import {
  buildWorkspaceTabs,
  loadWorkspaceTabOrder,
  resolveActiveWorkspaceTab,
} from './components/panes/splitLayout';
import { deferredView } from './components/common/deferredView';
import type { SettingsViewProps } from './components/settings/SettingsView';
import { applyRendererPlatformAttribute } from './utils/platform';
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

// Keep xterm and the workbench out of setup and connection recovery. The
// mounted workspace stages below still own their terminals across view changes.
const PanesView = deferredView(async () => (await import('./components/panes/PanesView')).PanesView);
const TeamDraftModal = deferredView(async () => (await import('./components/layout/TeamDraftModal')).TeamDraftModal);
const AddMachineModal = deferredView(async () => (await import('./components/layout/AddMachineModal')).AddMachineModal);
const SettingsView = deferredView<SettingsViewProps>(async () => (await import('./components/settings/SettingsView')).SettingsView);
const DeliveryHome = deferredView(async () => (await import('./components/delivery/DeliveryHome')).DeliveryHome);
const BoardView = deferredView(async () => (await import('./components/board/BoardView')).BoardView);
const NewTaskModal = deferredView(async () => (await import('./components/board/NewTaskModal')).NewTaskModal);
const PatrolModal = deferredView(async () => (await import('./components/patrols/PatrolModal')).PatrolModal);
const PaneQueueDialog = deferredView(async () => (await import('./components/panes/PaneQueueDialog')).default);
const WorkspaceInbox = deferredView(async () => (await import('./components/layout/WorkspaceInbox')).default);
const MorningDigestModal = deferredView(async () => (await import('./components/patrols/MorningDigestModal')).MorningDigestModal);
const PatrolsView = deferredView(async () => (await import('./components/patrols/PatrolsView')).PatrolsView);

export const XTERM_PLUGINS_READY = true;

const VALID_VIEWS: ReadonlySet<string> = new Set(['panes', 'board', 'delivery', 'patrols', 'settings']);

const SETTINGS_TAB_LABEL_KEYS: Record<SettingsTabId, TranslationKey> = {
  general: 'settings.tab.general',
  prompts: 'settings.tab.prompts',
  shortcuts: 'settings.tab.shortcuts',
  workspaces: 'settings.tab.workspaces',
  adapters: 'settings.tab.adapters',
  daemon: 'settings.tab.daemon',
  webhooks: 'settings.tab.webhooks',
  squad: 'settings.tab.squad',
  policy: 'settings.tab.policy',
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
  const teamDraftModalMode = useAppStore(s => s.teamDraftModalMode);
  const addMachineModalOpen = useAppStore((s) => s.addMachineModalOpen);
  return (
    <>
      {addMachineModalOpen && <AddMachineModal dismissLoading={() => useAppStore.getState().closeAddMachineModal()} />}
      {teamDraftModalMode && <TeamDraftModal dismissLoading={() => useAppStore.getState().closeTeamDraftModal()} />}
      <ShortcutsAboutModal />
    </>
  );
}

function isElementVisible(el: HTMLElement): boolean {
  return el.checkVisibility?.({ visibilityProperty: true }) !== false;
}

function hasVisibleBlockingModal(excludedContainer?: HTMLElement | null): boolean {
  for (const dialog of document.querySelectorAll<HTMLElement>(
    '[role="dialog"][aria-modal="true"]',
  )) {
    if (!excludedContainer?.contains(dialog) && isElementVisible(dialog)) {
      return true;
    }
  }
  return false;
}

function hasVisibleDrawer(onlyDirty = false): boolean {
  const selector = onlyDirty
    ? '[data-testid="task-detail-drawer"][data-dirty="true"], [data-overlay-role="drawer"][data-dirty="true"]'
    : '[data-testid="task-detail-drawer"], [data-overlay-role="drawer"]';
  for (const drawer of document.querySelectorAll<HTMLElement>(selector)) {
    if (isElementVisible(drawer)) {
      return true;
    }
  }
  return false;
}

function hasVisibleModal(excludedContainer?: HTMLElement | null): boolean {
  return hasVisibleBlockingModal(excludedContainer) || hasVisibleDrawer(false);
}

export function App() {
  const { t } = useI18n();
  const exit = useAppStore(s => s.webSessionExit);
  const logout = useAppStore(s => s.logoutWebSession);
  if (!exit) return <Workbench />;

  // Unmount the workbench, including overlays and refresh subscriptions,
  // before waiting for a remote sign-out response.
  return (
    <main className="grid h-full place-items-center overflow-auto bg-[var(--bg-app)] p-4 text-center text-[var(--text-primary)]">
      <section data-testid="web-session-exit" className="max-w-sm space-y-3">
        <BrandIcon className="mx-auto size-8" />
        <h1 aria-live="polite" className="text-base font-semibold">{t(`sessionExit.${exit}`)}</h1>
        {exit === 'unconfirmed' && (
          <p className="text-sm text-[var(--text-secondary)]">{t('sessionExit.description')}</p>
        )}
        {exit !== 'pending' && (
          <button type="button" autoFocus data-testid="session-exit-action"
            className="focus-ring min-h-[44px] rounded-md bg-[var(--accent)] px-4 text-sm font-medium text-white"
            onClick={() => exit === 'unconfirmed' ? void logout() : window.location.reload()}>
            {t(exit === 'unconfirmed' ? 'sessionExit.retry' : 'sessionExit.login')}
          </button>
        )}
      </section>
    </main>
  );
}

function Workbench() {
  const { t } = useI18n();
  const activeView = useAppStore((s) => s.activeView);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const themePreset = useAppStore((s) => s.themePreset);
  const railCollapsed = useAppStore((s) => s.railCollapsed);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const warmWorkspaceIds = useAppStore((s) => s.warmWorkspaceIds);
  const warmWorkspaceSnapshots = useAppStore((s) => s.warmWorkspaceSnapshots);

  // Electron loads chunks from disk. Warm hosted views after the terminal paints, while still online.
  const hasWorkspace = Boolean(activeWorkspace);
  useEffect(() => {
    if (!hasWorkspace) return;
    // Creating a task is available immediately after selecting a workspace.
    void NewTaskModal.preload();
    if (window.twentyFourHours) return;
    const timer = window.setTimeout(() => {
      void Promise.allSettled([
        BoardView.preload(),
        PatrolsView.preload(),
        import('./components/panes/WorkspaceFilesPanel'),
      ]);
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [hasWorkspace]);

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

  const [newTaskTarget, setNewTaskTarget] = useState<string | null>(null);
  const composerScope = useAppStore(state => draftKey(state));
  const newTaskModalOpen = Boolean(newTaskTarget && newTaskTarget === composerScope);
  const setNewTaskModalOpen = useCallback((open: boolean) => {
    setNewTaskTarget(open ? draftKey(useAppStore.getState()) : null);
  }, []);
  const openNewTask = () => {
    if (!hasVisibleModal()) setNewTaskModalOpen(true);
  };
  const [digestWorkspaceId, setDigestWorkspaceId] = useState<string | null>(null);
  const openDigest = () => {
    if (activeWorkspace?.id === activeWorkspaceId) setDigestWorkspaceId(activeWorkspaceId);
  };
  const [newPatrolModalOpen, setNewPatrolModalOpen] = useState(false);
  useEffect(() => {
    // An import can finish after switching machines or deleting a workspace.
    // Never open a requested form under a replacement workspace.
    setDigestWorkspaceId(null);
    setNewPatrolModalOpen(false);
  }, [activeWorkspaceId]);
  useEffect(() => {
    // An intentional resume can finish in the same render as workspace selection.
    const state = useAppStore.getState();
    const visible = state.activeWorkspaceId === state.activeWorkspace?.id ? draftKey(state) : null;
    setNewTaskTarget(scope => scope === visible ? scope : null);
  }, [activeWorkspaceId, composerScope]);
  const [navigationDialog, setNavigationDialog] = useState<'drawer' | 'palette' | 'inbox' | null>(null);
  const [viewportWidth, setViewportWidth] = useState<number>(readSidebarViewportWidth);
  const [sidebarWidth, setSidebarWidth] = useState<number>(loadPreferredSidebarWidth);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const commandPaletteRef = useRef<HTMLDivElement>(null);
  const mobileNavOpen = navigationDialog === 'drawer';
  const commandPaletteOpen = navigationDialog === 'palette';
  const inboxOpen = navigationDialog === 'inbox';
  const [inboxPosition, setInboxPosition] = useState<InboxPosition | null>(null);
  const openInbox = useCallback(() => {
    setInboxPosition(null);
    setNavigationDialog('inbox');
  }, []);
  const inboxReturn = useMemo(() => inboxPosition && ({
    position: inboxPosition,
    open: () => {
      // Keep the search position, never the confirmation on the plan it opened.
      if (inboxPosition.planId) setInboxPosition({ ...inboxPosition, planId: undefined });
      setNavigationDialog('inbox');
    },
    dismiss: () => setInboxPosition(null),
  }), [inboxPosition]);
  const closeNavigationDialog = useCallback(() => setNavigationDialog(null), []);
  const closeInbox = (position?: InboxPosition) => {
    setInboxPosition(position ?? null);
    closeNavigationDialog();
    if (position) return;
    // The opener may have become inert before the modal mounted. On a phone
    // its navigation drawer is already gone by the time loading is cancelled.
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      const trigger = window.matchMedia('(min-width: 48rem)').matches
        ? document.querySelector<HTMLElement>('[data-testid="workspace-inbox-trigger"]') ??
          document.querySelector<HTMLElement>('[data-testid="command-palette-trigger"]')
        : document.querySelector<HTMLElement>('[data-testid="mobile-nav-toggle"]');
      trigger?.focus({ preventScroll: true });
    });
  };
  const canOpenCommandPalette = useCallback(() => !hasVisibleModal(sidebarRef.current), []);
  const hasTaskWorkspace = activeWorkspace !== null && activeWorkspace.id === activeWorkspaceId;
  const taskDialogVisible = newTaskModalOpen && hasTaskWorkspace;
  const digestOpen = Boolean(hasTaskWorkspace && digestWorkspaceId === activeWorkspaceId);
  const queueTarget = useAppStore(s => s.paneQueueTarget);
  const setPaneQueueTarget = useAppStore(s => s.setPaneQueueTarget);
  const queuePane = hasTaskWorkspace && queueTarget?.workspaceId === activeWorkspace.id
    ? activeWorkspace.panes.find(p => p.id === queueTarget.paneId) : undefined;
  useEffect(() => {
    if (queueTarget && !queuePane) setPaneQueueTarget(null);
  }, [queueTarget, queuePane, setPaneQueueTarget]);
  const workspaceInert = taskDialogVisible || commandPaletteOpen || digestOpen || inboxOpen || Boolean(queuePane);
  const machine = useAppStore(s => s.activeMachineId);
  const daemonUrl = useAppStore(s => s.daemonUrl);
  useEffect(() => {
    setInboxPosition(null);
    setNavigationDialog(open => open === 'inbox' ? null : open);
  }, [machine, daemonUrl]);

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
      if (hasVisibleModal()) return;
      if (VALID_VIEWS.has(view)) {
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
      if (action === 'jump-next-attention') {
        if (
          hasVisibleBlockingModal() ||
          hasVisibleDrawer(true) ||
          isEditableInputTarget(e.target)
        ) {
          return;
        }
        e.preventDefault();
        const st = useAppStore.getState();
        if (st.activeWorkspace) st.jumpToNextAttentionItem();
        return;
      }
      if (hasVisibleModal()) return;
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
      if (action === 'toggle-board') {
        setActiveView(useAppStore.getState().activeView === 'board' ? 'panes' : 'board');
        return;
      }
      if (action === 'panes' || action === 'patrols') {
        if (useAppStore.getState().activeWorkspace) {
          setActiveView(action);
        }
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
          const nextView = st.activeView === 'delivery' && targetWs.id !== st.activeWorkspaceId ? 'delivery' : 'panes';
          void st.navigateToWorkspace(targetWs.id, () => st.setActiveView(nextView));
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
            const fallbackViews: NavViewId[] = ['panes', 'board', 'patrols', 'settings'];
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
          onOpenInbox={openInbox}
          sidebarWidth={effectiveSidebarWidth}
          maxSidebarWidth={maxSidebarWidth}
          onSidebarWidthChange={handleSidebarWidthChange}
        />
      </div>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden" inert={workspaceInert || mobileNavOpen}>
        <TopBar
          onQuickNewTask={openNewTask}
          onOpenCommandPalette={() => {
            if (canOpenCommandPalette()) setNavigationDialog('palette');
          }}
          onOpenMobileNav={() => setNavigationDialog('drawer')}
        />
        <InsecureNetworkBanner />
        <UntrustedRepoConfigBanner />
        <DesktopUpdateNotice />

        <InboxReturnContext.Provider value={inboxReturn}>
          <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <h1 className="sr-only" data-testid="workbench-heading">
              {activeWorkspace ? activeWorkspace.name + ' · ' + t(`nav.${activeView}`)
                : activeView === 'settings' ? t('nav.settings') : t('topbar.welcome')}
            </h1>
            {mountedWorkspaceIds.map((wsId) => {
              const isStageVisible = activeView === 'panes' && displayedWorkspaceId === wsId;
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

            {!activeWorkspace && activeView !== 'settings' ? (
              <WorkspaceLanding />
            ) : (
              <>
                {activeView === 'delivery' && activeWorkspace && (
                  <DeliveryHome key={JSON.stringify([machine, daemonUrl, activeWorkspace.id])}
                    workspace={activeWorkspace} onOpenDigest={openDigest} onOpenInbox={openInbox} />
                )}
                {activeView === 'board' && (
                  <BoardView newTaskModalOpen={newTaskModalOpen} onNewTask={openNewTask} onOpenDigest={openDigest} />
                )}

                {activeView === 'patrols' && (
                  <PatrolsView
                    newPatrolModalOpen={newPatrolModalOpen}
                    setNewPatrolModalOpen={setNewPatrolModalOpen}
                  />
                )}

                {activeView === 'settings' && <SettingsView suppressNavigationGuardDialog />}
              </>
            )}
          </main>
        </InboxReturnContext.Provider>
      </div>

      {/* Global Modals & Overlays */}
      <div ref={commandPaletteRef} className="contents">
        <CommandPalette
          open={commandPaletteOpen}
          onClose={closeNavigationDialog}
          onNewTask={() => {
            if (!hasVisibleModal(commandPaletteRef.current)) setNewTaskModalOpen(true);
          }}
          onNewPatrol={() => setNewPatrolModalOpen(true)}
          onOpenDigest={openDigest}
          onOpenInbox={openInbox}
        />
      </div>
      {queuePane && queueTarget && (
        <PaneQueueDialog key={queuePane.id} pane={queuePane} handoffId={queueTarget.handoffId}
          dismissLoading={() => setPaneQueueTarget(null)} onClose={() => setPaneQueueTarget(null)} />
      )}
      {inboxOpen && (
        <WorkspaceInbox position={inboxPosition} dismissLoading={closeInbox} onClose={closeInbox} />
      )}
      {digestOpen && activeWorkspace && (
        <MorningDigestModal key={activeWorkspace.id} open workspace={activeWorkspace}
          dismissLoading={() => setDigestWorkspaceId(null)} onClose={() => setDigestWorkspaceId(null)}
          onOpenTask={taskId => void handleNotificationTarget({ workspaceId: activeWorkspace.id, taskId, view: 'board' })} />
      )}
      <NewWorkspaceModal />
      <LazyDesktopModals />
      <SettingsNavigationGuardDialog />
      {taskDialogVisible && (
        <NewTaskModal key={activeWorkspace.id} open
          dismissLoading={() => setNewTaskModalOpen(false)} onClose={() => setNewTaskModalOpen(false)} />
      )}
      {activeView !== 'patrols' && activeWorkspace && newPatrolModalOpen && (
        <PatrolModal open dismissLoading={() => setNewPatrolModalOpen(false)} onClose={() => setNewPatrolModalOpen(false)} />
      )}
      <AlertsPopover />
      {!taskDialogVisible && <ToastContainer />}
    </div>
  );
}
