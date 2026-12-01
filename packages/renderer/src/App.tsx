import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { wsClient } from './api/ws';
import { LOCALE_STORAGE_KEY, normalizeLocale } from './i18n';
import { syncNativeWindowTheme, useAppStore } from './store/appStore';
import { SidebarRail } from './components/layout/SidebarRail';
import { TopBar } from './components/layout/TopBar';
import { MorningBriefingBar } from './components/layout/MorningBriefingBar';
import { CommandPalette } from './components/layout/CommandPalette';
import {
  InsecureNetworkBanner,
  UntrustedRepoConfigBanner,
} from './components/layout/SecurityBanners';
import { NewWorkspaceModal } from './components/layout/NewWorkspaceModal';
import { OnboardingEmptyState } from './components/layout/OnboardingEmptyState';
import { ShortcutsAboutModal } from './components/layout/ShortcutsAboutModal';
import { AlertsPopover } from './components/layout/AlertsPopover';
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
import { PatrolsView } from './components/patrols/PatrolsView';
import { SettingsView } from './components/settings/SettingsView';
import type { NavViewId } from './vite-env';

export const XTERM_PLUGINS_READY = Boolean(Terminal && FitAddon && WebLinksAddon);
export const HIDDEN_PTY_PAUSE_DELAY_MS = 5_000;

const VALID_VIEWS: ReadonlySet<string> = new Set(['panes', 'board', 'patrols', 'settings']);

function hasVisibleModal(excludedContainer?: HTMLElement | null): boolean {
  for (const dialog of document.querySelectorAll<HTMLElement>(
    '[role="dialog"][aria-modal="true"], [data-testid="task-detail-drawer"]',
  )) {
    if (
      !excludedContainer?.contains(dialog) &&
      dialog.checkVisibility?.({ visibilityProperty: true }) !== false
    ) {
      return true;
    }
  }
  return false;
}

export type GlobalAppShortcutAction =
  | 'toggle-palette'
  | 'toggle-sidebar'
  | 'toggle-zoom'
  | 'toggle-changes'
  | 'toggle-files'
  | 'prev-tab'
  | 'next-tab'
  | { type: 'select-tab'; index: number }
  | { type: 'select-workspace'; index: number }
  | NavViewId;

export function resolveGlobalAppShortcut(e: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): GlobalAppShortcutAction | null {
  const mod = e.metaKey || e.ctrlKey;
  const lower = e.key.toLowerCase();

  // Alt+1..9 -> switch workspace; Alt+[ / Alt+] -> previous / next top tab
  if (e.altKey && !mod && !e.shiftKey) {
    if (e.key >= '1' && e.key <= '9') {
      return { type: 'select-workspace', index: Number(e.key) - 1 };
    }
    if (e.key === '[') return 'prev-tab';
    if (e.key === ']') return 'next-tab';
    return null;
  }

  // Cmd/Ctrl+Shift+B/Z/D/E -> sidebar, zoom or exit compare, Changes, Files
  if (mod && e.shiftKey && !e.altKey) {
    if (lower === 'b') return 'toggle-sidebar';
    if (lower === 'z') return 'toggle-zoom';
    if (lower === 'd') return 'toggle-changes';
    if (lower === 'e') return 'toggle-files';
    return null;
  }

  if (!mod || e.altKey || e.shiftKey) return null;
  if (lower === 'k') return 'toggle-palette';
  if (e.key === ',') return 'settings';
  if (e.key >= '1' && e.key <= '9') {
    return { type: 'select-tab', index: Number(e.key) - 1 };
  }
  return null;
}

export function App() {
  const activeView = useAppStore((s) => s.activeView);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const railCollapsed = useAppStore((s) => s.railCollapsed);
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const authToken = useAppStore((s) => s.authToken);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const loadingWorkspaces = useAppStore((s) => s.loadingWorkspaces);

  const fetchHealth = useAppStore((s) => s.fetchHealth);
  const fetchAdapters = useAppStore((s) => s.fetchAdapters);
  const fetchWorkspaces = useAppStore((s) => s.fetchWorkspaces);
  const setWsStatus = useAppStore((s) => s.setWsStatus);
  const handleWsEvent = useAppStore((s) => s.handleWsEvent);
  const setDaemonTarget = useAppStore((s) => s.setDaemonTarget);
  const handleNotificationTarget = useAppStore((s) => s.handleNotificationTarget);
  const setLocale = useAppStore((s) => s.setLocale);
  const setWindowFullScreen = useAppStore((s) => s.setWindowFullScreen);

  const [newTaskModalOpen, setNewTaskModalOpen] = useState(false);
  const [newPatrolModalOpen, setNewPatrolModalOpen] = useState(false);
  const [navigationDialog, setNavigationDialog] = useState<'drawer' | 'palette' | null>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const commandPaletteRef = useRef<HTMLDivElement>(null);
  const mobileNavOpen = navigationDialog === 'drawer';
  const commandPaletteOpen = navigationDialog === 'palette';
  const closeNavigationDialog = useCallback(() => setNavigationDialog(null), []);
  const canOpenCommandPalette = useCallback(() => !hasVisibleModal(sidebarRef.current), []);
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

  // Sync Electron bridge daemon info (if running inside Electron) & native menu navigation
  useEffect(() => {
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

    if (bridge.getDaemonInfo) {
      void bridge
        .getDaemonInfo()
        .then((info) => {
          const url = info?.daemonUrl || info?.url;
          if (url && url !== useAppStore.getState().daemonUrl) {
            void setDaemonTarget(url, info.authToken ?? '');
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
      if (VALID_VIEWS.has(view)) {
        setActiveView(view as NavViewId);
      }
    });

    const unsubNotif = bridge.onNotificationClick?.((target) => {
      handleNotificationTarget(target);
    });

    return () => {
      disposed = true;
      unsubFullScreen?.();
      unsubNav?.();
      unsubNotif?.();
    };
  }, [
    setActiveView,
    setDaemonTarget,
    handleNotificationTarget,
    setLocale,
    setWindowFullScreen,
  ]);

  // Global Cmd/Ctrl+1..4, Cmd/Ctrl+, navigation shortcuts and Cmd/Ctrl+K Command Palette
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && mobileNavOpen) {
        closeNavigationDialog();
        return;
      }

      const action = resolveGlobalAppShortcut(e);
      if (!action) return;

      e.preventDefault();
      if (action === 'toggle-palette') {
        if (!commandPaletteOpen && !canOpenCommandPalette()) return;
        setNavigationDialog((open) => open === 'palette' ? null : 'palette');
        return;
      }
      if (action === 'toggle-sidebar') {
        useAppStore.getState().toggleRailCollapsed();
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
        if (targetWs && targetWs.id !== st.activeWorkspaceId) {
          void st.selectWorkspace(targetWs.id);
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

    wsClient.connect(daemonUrl, authToken);
    void Promise.all([fetchHealth(), fetchAdapters(), fetchWorkspaces()]);

    const healthInterval = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void fetchHealth();
    }, 15_000);

    let hiddenPauseTimer: number | null = null;
    const clearHiddenPauseTimer = () => {
      if (hiddenPauseTimer !== null) {
        window.clearTimeout(hiddenPauseTimer);
        hiddenPauseTimer = null;
      }
    };

    const handleVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.hidden) {
        clearHiddenPauseTimer();
        hiddenPauseTimer = window.setTimeout(() => {
          hiddenPauseTimer = null;
          if (document.hidden) {
            wsClient.setPtyStreamingPaused(true);
          }
        }, HIDDEN_PTY_PAUSE_DELAY_MS);
      } else {
        clearHiddenPauseTimer();
        const wasPaused = wsClient.isPtyStreamingPaused();
        if (wasPaused) {
          wsClient.setPtyStreamingPaused(false);
        }
        void fetchHealth();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
      if (document.hidden) {
        handleVisibilityChange();
      }
    }

    return () => {
      clearHiddenPauseTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      window.clearInterval(healthInterval);
      unsubStatus();
      unsubEvents();
    };
  }, [
    daemonUrl,
    authToken,
    fetchHealth,
    fetchAdapters,
    fetchWorkspaces,
    setWsStatus,
    handleWsEvent,
  ]);

  const showOnboarding =
    !loadingWorkspaces && workspaces.length === 0 && activeView !== 'settings';

  const appShellStyle = {
    '--rail-width': railCollapsed ? '3rem' : 'clamp(224px, 14rem, 276px)',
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
        />
      </div>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden" inert={workspaceInert}>
        <InsecureNetworkBanner />
        <TopBar
          onQuickNewTask={() => {
            if (!hasVisibleModal()) setNewTaskModalOpen(true);
          }}
          onOpenCommandPalette={() => {
            if (canOpenCommandPalette()) setNavigationDialog('palette');
          }}
          onOpenMobileNav={() => setNavigationDialog('drawer')}
        />
        <UntrustedRepoConfigBanner />
        {!showOnboarding && activeWorkspace && activeView === 'board' && <MorningBriefingBar />}

        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {showOnboarding ? (
            <OnboardingEmptyState />
          ) : (
            <>
              {activeWorkspace && (
                <div
                  className={
                    activeView === 'panes' ? 'flex-1 min-h-0 flex flex-col' : 'hidden'
                  }
                >
                  <PanesView isVisible={activeView === 'panes'} />
                </div>
              )}

              {activeView === 'board' && (
                <BoardView newTaskModalOpen={newTaskModalOpen} />
              )}

              {activeView === 'patrols' && (
                <PatrolsView
                  newPatrolModalOpen={newPatrolModalOpen}
                  setNewPatrolModalOpen={setNewPatrolModalOpen}
                />
              )}

              {activeView === 'settings' && <SettingsView />}
            </>
          )}
        </main>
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
        />
      </div>
      <NewWorkspaceModal />
      <ShortcutsAboutModal />
      {hasTaskWorkspace && (
        <NewTaskModal
          key={activeWorkspace.id}
          open={newTaskModalOpen}
          onClose={() => setNewTaskModalOpen(false)}
        />
      )}
      {activeView !== 'patrols' && activeWorkspace && (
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
