import { useState, useRef, useEffect } from 'react';
import {
  Bell,
  ChevronDown,
  FolderGit2,
  Kanban,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Radar,
  Settings,
  Sun,
  Terminal,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { APP_NAME, APP_VERSION } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import type { NavViewId } from '../../vite-env';

interface SidebarRailProps {
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}

const NAV_ITEMS: Array<{
  id: NavViewId;
  label: string;
  shortcut: string;
  icon: typeof Terminal;
}> = [
  { id: 'panes', label: 'Live Panes', shortcut: '1', icon: Terminal },
  { id: 'board', label: 'Kanban', shortcut: '2', icon: Kanban },
  { id: 'patrols', label: '24h Patrols', shortcut: '3', icon: Radar },
  { id: 'settings', label: 'Runtimes & Config', shortcut: '4', icon: Settings },
];

export function SidebarRail({ mobileOpen = false, onCloseMobile }: SidebarRailProps) {
  const activeView = useAppStore((s) => s.activeView);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const railCollapsed = useAppStore((s) => s.railCollapsed);
  const toggleRailCollapsed = useAppStore((s) => s.toggleRailCollapsed);
  const theme = useAppStore((s) => s.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);

  const workspaces = useAppStore((s) => s.workspaces);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const setNewWorkspaceModalOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);

  const tasks = useAppStore((s) => s.tasks);
  const patrols = useAppStore((s) => s.patrols);
  const alerts = useAppStore((s) => s.alerts);
  const alertsPopoverOpen = useAppStore((s) => s.alertsPopoverOpen);
  const setAlertsPopoverOpen = useAppStore((s) => s.setAlertsPopoverOpen);

  const health = useAppStore((s) => s.health);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const daemonUrl = useAppStore((s) => s.daemonUrl);

  const [wsDropdownOpen, setWsDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setWsDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const unackedAlertCount = alerts.filter((a) => !a.acknowledged).length;
  const openBoardCount = tasks.filter((t) => !t.archived && t.status !== 'done').length;
  const readyCount = tasks.filter((t) => !t.archived && t.status === 'ready').length;
  const enabledPatrolCount = patrols.filter((p) => p.enabled).length;

  const isOnline = Boolean(health?.ok);
  const isWsLive = wsStatus === 'connected';

  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
  const modKey = isMac ? '⌘' : 'Ctrl+';

  // Always show expanded labels when opened inside the mobile slide-over drawer
  const effectiveCollapsed = railCollapsed && !mobileOpen;

  const closeDrawer = () => {
    setWsDropdownOpen(false);
    onCloseMobile?.();
  };

  return (
    <>
      {mobileOpen && (
        <div
          data-testid="mobile-nav-backdrop"
          className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-[1px] md:hidden"
          onClick={closeDrawer}
        />
      )}

      <aside
        data-testid="sidebar-rail"
        className={`${
          mobileOpen
            ? 'fixed inset-y-0 left-0 z-[70] flex w-64 max-w-[85vw] shadow-2xl'
            : 'hidden'
        } shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-rail)] transition-all duration-150 md:static md:z-auto md:flex md:shadow-none ${
          railCollapsed ? 'md:w-14' : 'md:w-56'
        }`}
      >
        {/* Brand header */}
        <div className="flex h-12 items-center justify-between border-b border-[var(--border-subtle)] px-3">
          <button
            type="button"
            onClick={() => {
              setActiveView('panes');
              closeDrawer();
            }}
            className="flex items-center gap-2.5 overflow-hidden text-left"
            title={`${APP_NAME} v${APP_VERSION}`}
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-emerald-500/15 text-emerald-600 ring-1 ring-emerald-500/35 dark:text-emerald-400">
              <span className="font-mono-code text-[11px] font-bold tracking-tighter">24h</span>
            </span>
            {!effectiveCollapsed && (
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-sm font-semibold tracking-tight text-[var(--text-primary)]">
                    {APP_NAME}
                  </span>
                  <span className="font-mono-code rounded bg-[var(--bg-elevated)] px-1 py-0.5 text-[10px] text-[var(--text-muted)]">
                    v{APP_VERSION}
                  </span>
                </div>
              </div>
            )}
          </button>

          {/* Desktop collapse toggle */}
          <button
            type="button"
            onClick={toggleRailCollapsed}
            className="hidden rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] md:inline-flex"
            title={railCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {railCollapsed ? (
              <PanelLeftOpen className="h-3.5 w-3.5" />
            ) : (
              <PanelLeftClose className="h-3.5 w-3.5" />
            )}
          </button>

          {/* Mobile drawer close button */}
          {mobileOpen && (
            <button
              type="button"
              data-testid="mobile-nav-close"
              onClick={closeDrawer}
              aria-label="Close navigation menu"
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] md:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Workspace switcher */}
        <div ref={dropdownRef} className="relative border-b border-[var(--border-subtle)] p-2">
          <button
            type="button"
            data-testid="workspace-switcher"
            onClick={() => setWsDropdownOpen((v) => !v)}
            className={`flex w-full items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-left text-xs transition hover:border-[var(--border-strong)] ${
              effectiveCollapsed ? 'justify-center px-0' : 'justify-between'
            }`}
            title={
              activeWorkspace
                ? `${activeWorkspace.name} (${activeWorkspace.repoPath})`
                : 'Select Workspace'
            }
          >
            <div className="flex min-w-0 items-center gap-2">
              <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
              {!effectiveCollapsed && (
                <span className="truncate font-medium text-[var(--text-primary)]">
                  {activeWorkspace ? activeWorkspace.name : 'No Workspace'}
                </span>
              )}
            </div>
            {!effectiveCollapsed && (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            )}
          </button>

          {wsDropdownOpen && (
            <div
              data-testid="workspace-switcher-menu"
              className="absolute left-2 top-full z-40 mt-1 w-60 max-w-[calc(100vw-2rem)] rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 shadow-xl sm:w-64"
            >
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Workspaces ({workspaces.length})
              </div>
              <div className="max-h-56 space-y-0.5 overflow-y-auto">
                {workspaces.map((ws) => {
                  const isSelected = ws.id === activeWorkspace?.id;
                  return (
                    <button
                      key={ws.id}
                      type="button"
                      data-testid={`workspace-option-${ws.id}`}
                      onClick={() => {
                        closeDrawer();
                        void selectWorkspace(ws.id);
                      }}
                      className={`flex w-full flex-col rounded-md px-2 py-1.5 text-left transition ${
                        isSelected
                          ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                          : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-medium">{ws.name}</span>
                        <span className="font-mono-code text-[10px] text-[var(--text-muted)]">
                          {ws.panes.length}p
                        </span>
                      </div>
                      <span className="font-mono-code truncate text-[10px] text-[var(--text-muted)]">
                        {ws.repoPath}
                      </span>
                    </button>
                  );
                })}
                {workspaces.length === 0 && (
                  <div className="px-2 py-3 text-center text-xs text-[var(--text-muted)]">
                    No workspaces configured yet.
                  </div>
                )}
              </div>
              <div className="mt-1 border-t border-[var(--border-subtle)] pt-1">
                <button
                  type="button"
                  data-testid="new-workspace-button"
                  onClick={() => {
                    closeDrawer();
                    setNewWorkspaceModalOpen(true);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-xs font-medium text-emerald-600 hover:bg-emerald-500/10 dark:text-emerald-400"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>New Workspace...</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Primary navigation */}
        <nav className="flex-1 space-y-1 p-2" aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            let badge: string | null = null;
            let badgeTone = 'bg-[var(--bg-elevated)] text-[var(--text-muted)]';

            if (item.id === 'board' && openBoardCount > 0) {
              badge = readyCount > 0 ? `${readyCount} ready` : String(openBoardCount);
              if (readyCount > 0) {
                badgeTone =
                  'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 ring-1 ring-emerald-500/30';
              }
            } else if (item.id === 'patrols' && enabledPatrolCount > 0) {
              badge = String(enabledPatrolCount);
            }

            return (
              <button
                key={item.id}
                type="button"
                data-testid={`nav-${item.id}`}
                onClick={() => {
                  setActiveView(item.id);
                  closeDrawer();
                }}
                title={`${item.label} (${modKey}${item.shortcut})`}
                className={`group flex w-full items-center rounded-md py-2 text-xs font-medium transition ${
                  effectiveCollapsed ? 'justify-center px-0' : 'justify-between gap-1.5 px-2'
                } ${
                  active
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs ring-1 ring-[var(--border-strong)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Icon
                    className={`h-4 w-4 shrink-0 ${
                      active
                        ? 'text-emerald-500'
                        : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                    }`}
                  />
                  {!effectiveCollapsed && (
                    <span className="truncate whitespace-nowrap">{item.label}</span>
                  )}
                </div>

                {!effectiveCollapsed && (
                  <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
                    {badge && (
                      <span
                        className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-medium ${badgeTone}`}
                      >
                        {badge}
                      </span>
                    )}
                    {!(item.id === 'board' && readyCount > 0) && (
                      <span className="font-mono-code shrink-0 whitespace-nowrap text-[10px] text-[var(--text-muted)] opacity-60">
                        {modKey}
                        {item.shortcut}
                      </span>
                    )}
                  </div>
                )}
              </button>
            );
          })}
        </nav>

        {/* Bottom utilities */}
        <div className="space-y-1 border-t border-[var(--border-subtle)] p-2">
          {/* Alerts trigger */}
          <button
            type="button"
            data-testid="alerts-button"
            onClick={() => {
              setAlertsPopoverOpen(!alertsPopoverOpen);
              closeDrawer();
            }}
            className={`flex w-full items-center rounded-md px-2.5 py-1.5 text-xs font-medium transition ${
              effectiveCollapsed ? 'justify-center px-0' : 'justify-between'
            } ${
              unackedAlertCount > 0
                ? 'bg-amber-500/12 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
            }`}
            title="Alerts & Escalations"
          >
            <div className="flex items-center gap-2.5">
              <Bell className="h-3.5 w-3.5 shrink-0" />
              {!effectiveCollapsed && <span>Alerts</span>}
            </div>
            {unackedAlertCount > 0 && (
              <span
                data-testid="alerts-count"
                className="rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-bold leading-none text-zinc-950"
              >
                {unackedAlertCount}
              </span>
            )}
          </button>

          {/* Theme Toggle */}
          <button
            type="button"
            data-testid="theme-toggle"
            onClick={toggleTheme}
            className={`flex w-full items-center rounded-md px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] ${
              effectiveCollapsed ? 'justify-center px-0' : 'justify-between'
            }`}
            title={theme === 'dark' ? 'Switch to Light theme' : 'Switch to Dark theme'}
          >
            <div className="flex items-center gap-2.5">
              {theme === 'dark' ? (
                <Sun className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              ) : (
                <Moon className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
              )}
              {!effectiveCollapsed && <span>{theme === 'dark' ? 'Light Mode' : 'Dark Mode'}</span>}
            </div>
          </button>

          {/* Daemon status */}
          <button
            type="button"
            data-testid="daemon-status"
            onClick={() => {
              setActiveView('settings');
              closeDrawer();
            }}
            className={`flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[11px] transition hover:bg-[var(--bg-elevated)] ${
              effectiveCollapsed ? 'justify-center px-0' : 'justify-between'
            }`}
            title={`Daemon: ${daemonUrl} (HTTP: ${isOnline ? 'online' : 'offline'}, WS: ${wsStatus})`}
          >
            <div className="flex min-w-0 items-center gap-2">
              {isOnline && isWsLive ? (
                <Wifi className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
              ) : isOnline ? (
                <Wifi className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              ) : (
                <WifiOff className="h-3.5 w-3.5 shrink-0 text-rose-500" />
              )}
              {!effectiveCollapsed && (
                <span className="truncate text-[var(--text-secondary)]">
                  {isOnline ? (isWsLive ? 'Daemon Live' : 'WS Reconnecting') : 'Daemon Offline'}
                </span>
              )}
            </div>
            {!effectiveCollapsed && (
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  isOnline && isWsLive
                    ? 'bg-emerald-400'
                    : isOnline
                      ? 'bg-amber-400 animate-pulse'
                      : 'bg-rose-500'
                }`}
              />
            )}
          </button>
        </div>
      </aside>
    </>
  );
}
