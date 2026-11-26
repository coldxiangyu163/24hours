import { useEffect, useState, type CSSProperties } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { wsClient } from './api/ws';
import { LOCALE_STORAGE_KEY, normalizeLocale } from './i18n';
import { useAppStore } from './store/appStore';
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
import { BoardView } from './components/board/BoardView';
import { NewTaskModal } from './components/board/NewTaskModal';
import { PatrolModal } from './components/patrols/PatrolModal';
import { PatrolsView } from './components/patrols/PatrolsView';
import { SettingsView } from './components/settings/SettingsView';
import type { NavViewId } from './vite-env';

export const XTERM_PLUGINS_READY = Boolean(Terminal && FitAddon && WebLinksAddon);
export const HIDDEN_PTY_PAUSE_DELAY_MS = 5_000;

const VALID_VIEWS: ReadonlySet<string> = new Set(['panes', 'board', 'patrols', 'settings']);

export type GlobalAppShortcutAction = 'toggle-palette' | NavViewId;

export function resolveGlobalAppShortcut(e: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): GlobalAppShortcutAction | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return null;
  const lower = e.key.toLowerCase();
  if (lower === 'k') return 'toggle-palette';
  if (e.key === '1') return 'panes';
  if (e.key === '2') return 'board';
  if (e.key === '3') return 'patrols';
  if (e.key === '4' || e.key === ',') return 'settings';
  return null;
}

export function App() {
  const activeView = useAppStore((s) => s.activeView);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const railCollapsed = useAppStore((s) => s.railCollapsed);
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const authToken = useAppStore((s) => s.authToken);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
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

  const [newTaskModalOpen, setNewTaskModalOpen] = useState(false);
  const [newPatrolModalOpen, setNewPatrolModalOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  // Sync Electron bridge daemon info (if running inside Electron) & native menu navigation
  useEffect(() => {
    const bridge = window.twentyFourHours;
    if (!bridge) return;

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
      unsubNav?.();
      unsubNotif?.();
    };
  }, [setActiveView, setDaemonTarget, handleNotificationTarget, setLocale]);

  // Global Cmd/Ctrl+1..4, Cmd/Ctrl+, navigation shortcuts and Cmd/Ctrl+K Command Palette
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && mobileNavOpen) {
        setMobileNavOpen(false);
        return;
      }

      const action = resolveGlobalAppShortcut(e);
      if (!action) return;

      e.preventDefault();
      if (action === 'toggle-palette') {
        setCommandPaletteOpen((open) => !open);
      } else {
        setActiveView(action);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setActiveView, mobileNavOpen]);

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
    '--rail-width': railCollapsed ? '48px' : '208px',
  } as CSSProperties;

  return (
    <div
      data-testid="app-shell"
      style={appShellStyle}
      className="flex h-full w-full max-w-full overflow-hidden bg-[var(--bg-app)] text-[var(--text-primary)]"
    >
      <SidebarRail
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <InsecureNetworkBanner />
        <TopBar
          onQuickNewTask={() => setNewTaskModalOpen(true)}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
          onOpenMobileNav={() => setMobileNavOpen(true)}
        />
        <UntrustedRepoConfigBanner />
        {!showOnboarding &&
          activeWorkspace &&
          (activeView === 'panes' || activeView === 'board') && <MorningBriefingBar />}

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
                <BoardView
                  newTaskModalOpen={newTaskModalOpen}
                  setNewTaskModalOpen={setNewTaskModalOpen}
                />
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
      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        onNewTask={() => setNewTaskModalOpen(true)}
        onNewPatrol={() => setNewPatrolModalOpen(true)}
      />
      <NewWorkspaceModal />
      <ShortcutsAboutModal />
      {activeView !== 'board' && activeWorkspace && (
        <NewTaskModal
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
