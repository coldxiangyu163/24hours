import { useEffect, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { wsClient } from './api/ws';
import { useAppStore } from './store/appStore';
import { SidebarRail } from './components/layout/SidebarRail';
import { TopBar } from './components/layout/TopBar';
import {
  InsecureNetworkBanner,
  UntrustedRepoConfigBanner,
} from './components/layout/SecurityBanners';
import { NewWorkspaceModal } from './components/layout/NewWorkspaceModal';
import { OnboardingEmptyState } from './components/layout/OnboardingEmptyState';
import { AlertsPopover } from './components/layout/AlertsPopover';
import { ToastContainer } from './components/layout/ToastContainer';
import { PanesView } from './components/panes/PanesView';
import { BoardView } from './components/board/BoardView';
import { NewTaskModal } from './components/board/NewTaskModal';
import { PatrolsView } from './components/patrols/PatrolsView';
import { SettingsView } from './components/settings/SettingsView';
import type { NavViewId } from './vite-env';

export const XTERM_PLUGINS_READY = Boolean(Terminal && FitAddon && WebLinksAddon);

const VALID_VIEWS: ReadonlySet<string> = new Set(['panes', 'board', 'patrols', 'settings']);

export function App() {
  const activeView = useAppStore((s) => s.activeView);
  const setActiveView = useAppStore((s) => s.setActiveView);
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

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [newTaskModalOpen, setNewTaskModalOpen] = useState(false);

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

    const unsubNav = bridge.onNavigate?.((view) => {
      if (VALID_VIEWS.has(view)) {
        setActiveView(view as NavViewId);
      }
    });

    return () => {
      unsubNav?.();
    };
  }, [setActiveView, setDaemonTarget]);

  // Global Cmd/Ctrl+1..4 navigation shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      if (e.key === '1') {
        e.preventDefault();
        setActiveView('panes');
      } else if (e.key === '2') {
        e.preventDefault();
        setActiveView('board');
      } else if (e.key === '3') {
        e.preventDefault();
        setActiveView('patrols');
      } else if (e.key === '4') {
        e.preventDefault();
        setActiveView('settings');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setActiveView]);

  // Initial data bootstrap & WebSocket connection
  useEffect(() => {
    const unsubStatus = wsClient.onStatus(setWsStatus);
    const unsubEvents = wsClient.onEvent(handleWsEvent);

    wsClient.connect(daemonUrl, authToken);
    void Promise.all([fetchHealth(), fetchAdapters(), fetchWorkspaces()]);

    const healthInterval = window.setInterval(() => {
      void fetchHealth();
    }, 15_000);

    return () => {
      window.clearInterval(healthInterval);
      unsubStatus();
      unsubEvents();
    };
  }, [daemonUrl, authToken, fetchHealth, fetchAdapters, fetchWorkspaces, setWsStatus, handleWsEvent]);

  // 1-second lightweight tick for live Human-Typing Shield countdown badges
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const showOnboarding =
    !loadingWorkspaces && workspaces.length === 0 && activeView !== 'settings';

  return (
    <div
      data-testid="app-shell"
      className="flex h-full w-full overflow-hidden bg-[var(--bg-app)] text-[var(--text-primary)]"
    >
      <SidebarRail />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <InsecureNetworkBanner />
        <TopBar
          nowMs={nowMs}
          onQuickNewTask={() => {
            setNewTaskModalOpen(true);
          }}
        />
        <UntrustedRepoConfigBanner />

        <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {showOnboarding ? (
            <OnboardingEmptyState />
          ) : activeView === 'panes' ? (
            <PanesView nowMs={nowMs} />
          ) : activeView === 'board' ? (
            <BoardView
              newTaskModalOpen={newTaskModalOpen}
              setNewTaskModalOpen={setNewTaskModalOpen}
            />
          ) : activeView === 'patrols' ? (
            <PatrolsView />
          ) : (
            <SettingsView />
          )}
        </main>
      </div>

      {/* Global Modals & Overlays */}
      <NewWorkspaceModal />
      {activeView !== 'board' && activeWorkspace && (
        <NewTaskModal
          open={newTaskModalOpen}
          onClose={() => setNewTaskModalOpen(false)}
        />
      )}
      <AlertsPopover />
      <ToastContainer />
    </div>
  );
}
