import { useState, useRef, useEffect } from 'react';
import {
  Bell,
  Check,
  ChevronDown,
  FolderGit2,
  Kanban,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Radar,
  Settings,
  SlidersHorizontal,
  Sun,
  Terminal,
  X,
} from 'lucide-react';
import { APP_NAME, APP_VERSION } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import type { NavViewId } from '../../vite-env';

interface SidebarRailProps {
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}

const NAV_ITEMS: Array<{
  id: NavViewId;
  labelKey: TranslationKey;
  shortcut?: string;
  icon: typeof Terminal;
}> = [
  { id: 'panes', labelKey: 'nav.panes', icon: Terminal },
  { id: 'board', labelKey: 'nav.board', icon: Kanban },
  { id: 'patrols', labelKey: 'nav.patrols', icon: Radar },
  { id: 'settings', labelKey: 'nav.settings', shortcut: ',', icon: Settings },
];

export function SidebarRail({ mobileOpen = false, onCloseMobile }: SidebarRailProps) {
  const { t } = useI18n();
  const activeView = useAppStore((s) => s.activeView);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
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
        } shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-rail)] transition-[width] duration-150 md:static md:z-auto md:flex md:shadow-none ${
          railCollapsed ? 'md:w-12' : 'md:w-52'
        }`}
      >
        {/* Brand header (h-10 = 40px aligned flush with TopBar) */}
        <div
          className={`flex h-10 shrink-0 items-center border-b border-[var(--border-subtle)] ${
            effectiveCollapsed ? 'justify-center px-1' : 'justify-between px-2'
          }`}
        >
          <button
            type="button"
            onClick={() => {
              setActiveView('panes');
              closeDrawer();
            }}
            className={`flex min-w-0 items-center gap-2 overflow-hidden text-left ${
              effectiveCollapsed ? '' : 'pl-[5px]'
            }`}
            title={`${APP_NAME} v${APP_VERSION}`}
          >
            <img src="./favicon.svg" alt="" className="h-6 w-6 shrink-0 rounded-md" />
            {!effectiveCollapsed && (
              <span className="truncate text-[13px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                {APP_NAME}
              </span>
            )}
          </button>

          {/* Desktop collapse toggle (shown in header when expanded) */}
          {!effectiveCollapsed && (
            <button
              type="button"
              onClick={toggleRailCollapsed}
              className="hidden rounded p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] md:inline-flex"
              title={t('shell.collapseSidebar')}
              aria-label={t('shell.collapseSidebar')}
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </button>
          )}

          {/* Mobile drawer close button */}
          {mobileOpen && (
            <button
              type="button"
              data-testid="mobile-nav-close"
              onClick={closeDrawer}
              aria-label={t('shell.closeNavMenu')}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] md:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Workspace switcher */}
        <div
          ref={dropdownRef}
          className={`relative border-b border-[var(--border-subtle)] ${
            effectiveCollapsed ? 'p-1.5' : 'px-2 py-2'
          }`}
        >
          <button
            type="button"
            data-testid="workspace-switcher"
            onClick={() => setWsDropdownOpen((v) => !v)}
            className={`flex w-full items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1.5 text-left text-xs transition hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] ${
              effectiveCollapsed ? 'justify-center px-0' : 'justify-between px-[9px]'
            }`}
            title={
              activeWorkspace
                ? `${activeWorkspace.name} (${activeWorkspace.repoPath})`
                : t('shell.selectWorkspace')
            }
          >
            <div className="flex min-w-0 items-center gap-2">
              <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              {!effectiveCollapsed && (
                <span className="truncate font-medium text-[var(--text-primary)]">
                  {activeWorkspace ? activeWorkspace.name : t('shell.noWorkspace')}
                </span>
              )}
            </div>
            {!effectiveCollapsed && (
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" />
            )}
          </button>

          {wsDropdownOpen && (
            <div
              data-testid="workspace-switcher-menu"
              className="absolute left-2 top-full z-40 mt-1 w-60 max-w-[calc(100vw-2rem)] rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1.5 shadow-xl sm:w-64"
            >
              <div className="flex items-center justify-between px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                <span>{t('shell.workspaces')}</span>
                <span className="font-mono-code tabular-nums">{workspaces.length}</span>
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
                          ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {isSelected && (
                            <Check className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                          )}
                          <span className="truncate text-xs font-medium">{ws.name}</span>
                        </div>
                        <span className="font-mono-code tabular-nums shrink-0 text-[10px] text-[var(--text-muted)]">
                          {t('shell.paneCountShort', { count: ws.panes.length })}
                        </span>
                      </div>
                      <span className="font-mono-code truncate text-[10px] text-[var(--text-faint)]">
                        {ws.repoPath}
                      </span>
                    </button>
                  );
                })}
                {workspaces.length === 0 && (
                  <div className="px-2 py-3 text-center text-xs text-[var(--text-muted)]">
                    {t('shell.noWorkspacesYet')}
                  </div>
                )}
              </div>
              <div className="mt-1 space-y-0.5 border-t border-[var(--border-subtle)] pt-1">
                <button
                  type="button"
                  data-testid="new-workspace-button"
                  onClick={() => {
                    closeDrawer();
                    setNewWorkspaceModalOpen(true);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs font-medium text-[var(--accent-fg)] transition hover:bg-[var(--accent-soft)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{t('shell.newWorkspace')}</span>
                </button>
                <button
                  type="button"
                  data-testid="manage-workspaces-button"
                  onClick={() => {
                    closeDrawer();
                    setSettingsTab('workspaces');
                    setActiveView('settings');
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>{t('shell.manageWorkspaces')}</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Primary navigation */}
        <nav
          className={`flex-1 space-y-0.5 ${effectiveCollapsed ? 'p-1.5' : 'px-2 py-2'}`}
          aria-label={t('shell.primaryNav')}
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            const label = t(item.labelKey);
            let badge: string | null = null;
            let badgeTitle: string | undefined;
            let badgeTone = 'bg-[var(--bg-hover)] text-[var(--text-muted)]';

            if (item.id === 'board' && openBoardCount > 0) {
              if (readyCount > 0) {
                badge = String(readyCount);
                badgeTitle = t('shell.readyToMergeCount', { count: readyCount });
                badgeTone = 'bg-[var(--accent-soft)] text-[var(--accent-fg)]';
              } else {
                badge = String(openBoardCount);
                badgeTitle = t('shell.openTasksCount', { count: openBoardCount });
              }
            } else if (item.id === 'patrols' && enabledPatrolCount > 0) {
              badge = String(enabledPatrolCount);
              badgeTitle = t('shell.activePatrolsCount', { count: enabledPatrolCount });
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
                title={item.shortcut ? `${label} (${modKey}${item.shortcut})` : label}
                className={`group relative flex w-full items-center rounded-md py-1.5 text-xs font-medium transition ${
                  effectiveCollapsed ? 'justify-center px-0' : 'justify-between gap-1.5 px-2.5'
                } ${
                  active
                    ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)]'
                }`}
              >
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute bottom-1.5 left-0 top-1.5 w-[2px] rounded-r-full bg-[var(--accent)]"
                  />
                )}

                <div className="flex min-w-0 items-center gap-2">
                  <Icon
                    className={`h-3.5 w-3.5 shrink-0 ${
                      active
                        ? 'text-[var(--text-primary)]'
                        : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                    }`}
                  />
                  {!effectiveCollapsed && (
                    <span className="truncate whitespace-nowrap">{label}</span>
                  )}
                </div>

                {!effectiveCollapsed && (
                  <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                    {badge && (
                      <span
                        title={badgeTitle}
                        className={`tabular-nums inline-flex min-w-[16px] shrink-0 items-center justify-center rounded px-1 py-0.5 text-[10px] font-medium leading-none ${badgeTone}`}
                      >
                        {badge}
                      </span>
                    )}
                    {item.shortcut && (
                      <span className="font-mono-code tabular-nums shrink-0 text-right text-[10px] text-[var(--text-faint)]">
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
        <div
          className={`space-y-0.5 border-t border-[var(--border-subtle)] ${
            effectiveCollapsed ? 'p-1.5' : 'px-2 py-2'
          }`}
        >
          {/* Desktop expand toggle when rail is collapsed */}
          {effectiveCollapsed && (
            <button
              type="button"
              onClick={toggleRailCollapsed}
              className="hidden w-full items-center justify-center rounded-md py-1.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] md:flex"
              title={t('shell.expandSidebar')}
              aria-label={t('shell.expandSidebar')}
            >
              <PanelLeftOpen className="h-3.5 w-3.5" />
            </button>
          )}

          {/* Alerts trigger */}
          <button
            type="button"
            data-testid="alerts-button"
            onClick={() => {
              setAlertsPopoverOpen(!alertsPopoverOpen);
              closeDrawer();
            }}
            className={`group relative flex w-full items-center rounded-md py-1.5 text-xs font-medium transition ${
              effectiveCollapsed ? 'justify-center px-0' : 'justify-between px-2.5'
            } ${
              alertsPopoverOpen
                ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                : unackedAlertCount > 0
                  ? 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
            }`}
            title={t('shell.alertsAndEscalations')}
          >
            <div className="flex items-center gap-2">
              <Bell
                className={`h-3.5 w-3.5 shrink-0 ${
                  unackedAlertCount > 0
                    ? 'text-amber-500'
                    : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                }`}
              />
              {!effectiveCollapsed && <span>{t('shell.alerts')}</span>}
            </div>
            {unackedAlertCount > 0 &&
              (effectiveCollapsed ? (
                <span
                  data-testid="alerts-count"
                  className="tabular-nums absolute right-1 top-1 flex h-3.5 min-w-[14px] items-center justify-center rounded-full bg-amber-500 px-1 text-[9px] font-bold leading-none text-zinc-950"
                >
                  {unackedAlertCount}
                </span>
              ) : (
                <span
                  data-testid="alerts-count"
                  className="tabular-nums rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-bold leading-none text-zinc-950"
                >
                  {unackedAlertCount}
                </span>
              ))}
          </button>

          {/* Theme Toggle (monochrome icon) */}
          <button
            type="button"
            data-testid="theme-toggle"
            onClick={toggleTheme}
            className={`group flex w-full items-center rounded-md py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] ${
              effectiveCollapsed ? 'justify-center px-0' : 'justify-between px-2.5'
            }`}
            title={theme === 'dark' ? t('shell.switchToLight') : t('shell.switchToDark')}
          >
            <div className="flex items-center gap-2">
              {theme === 'dark' ? (
                <Sun className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] group-hover:text-[var(--text-primary)]" />
              ) : (
                <Moon className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] group-hover:text-[var(--text-primary)]" />
              )}
              {!effectiveCollapsed && (
                <span>{theme === 'dark' ? t('shell.lightMode') : t('shell.darkMode')}</span>
              )}
            </div>
          </button>

          {/* Daemon status: optical-centered 6px dot inside 14px slot + muted label */}
          <button
            type="button"
            data-testid="daemon-status"
            onClick={() => {
              setSettingsTab('daemon');
              setActiveView('settings');
              closeDrawer();
            }}
            className={`flex w-full items-center rounded-md py-1.5 text-left text-[11px] transition hover:bg-[var(--bg-elevated)] ${
              effectiveCollapsed ? 'justify-center px-0' : 'gap-2 px-2.5'
            }`}
            title={t('shell.daemonTooltip', {
              url: daemonUrl,
              httpStatus: isOnline ? t('shell.online') : t('shell.offline'),
              wsStatus:
                wsStatus === 'connected'
                  ? t('settings.daemon.wsConnected')
                  : wsStatus === 'connecting' || wsStatus === 'reconnecting'
                    ? t('settings.daemon.wsReconnecting')
                    : t('settings.daemon.wsDisconnected'),
            })}
          >
            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
              <span
                data-testid="daemon-status-dot"
                className={`h-1.5 w-1.5 rounded-full ${
                  isOnline && isWsLive
                    ? 'bg-emerald-500'
                    : isOnline
                      ? 'bg-amber-500 animate-pulse'
                      : 'bg-rose-500'
                }`}
              />
            </span>
            {!effectiveCollapsed && (
              <span
                className={`truncate ${
                  isOnline && isWsLive
                    ? 'text-[var(--text-muted)]'
                    : isOnline
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-rose-600 dark:text-rose-400'
                }`}
              >
                {isOnline
                  ? isWsLive
                    ? t('shell.daemonLive')
                    : t('shell.wsReconnecting')
                  : t('shell.daemonOffline')}
              </span>
            )}
          </button>
        </div>
      </aside>
    </>
  );
}
