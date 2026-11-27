import { useEffect, useMemo, useState } from 'react';
import {
  Bell,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Radar,
  Settings,
  SlidersHorizontal,
  Sun,
  X,
} from 'lucide-react';
import {
  APP_NAME,
  APP_VERSION,
  type AdapterId,
  type PaneRole,
  type PaneRuntimeState,
  type PaneStatus,
  type WorkspaceConfig,
  type WorkspaceRuntimeSummary,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { getPaneStatusLabel, PANE_STATUS_META } from '../../utils/format';

interface SidebarRailProps {
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}

export interface LiveAgentItem {
  workspaceId: string;
  workspaceName: string;
  isActiveWorkspace: boolean;
  paneId: string;
  name: string;
  role: PaneRole;
  adapterId: AdapterId;
  status: PaneStatus;
  statusSince?: number;
  statusDetail?: string;
}

const AGENT_URGENCY_RANK: Record<PaneStatus, number> = {
  blocked: 0,
  waiting_input: 1,
  working: 2,
  done: 3,
  idle: 4,
  exited: 5,
};

const WORKSPACE_AVATAR_TONES = [
  'bg-emerald-500/[0.12] text-emerald-700 dark:text-emerald-300 border-emerald-500/20',
  'bg-sky-500/[0.12] text-sky-700 dark:text-sky-300 border-sky-500/20',
  'bg-amber-500/[0.12] text-amber-700 dark:text-amber-300 border-amber-500/20',
  'bg-violet-500/[0.12] text-violet-700 dark:text-violet-300 border-violet-500/20',
  'bg-zinc-500/[0.14] text-zinc-700 dark:text-zinc-300 border-zinc-500/20',
] as const;

function getWorkspaceAvatarTone(workspaceId: string): string {
  let hash = 0;
  for (let i = 0; i < workspaceId.length; i += 1) {
    hash = (hash * 31 + workspaceId.charCodeAt(i)) >>> 0;
  }
  return WORKSPACE_AVATAR_TONES[hash % WORKSPACE_AVATAR_TONES.length]!;
}

function getWorkspaceInitial(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.charAt(0).toUpperCase() : 'W';
}

function formatCompactDuration(sinceMs: number | undefined, nowMs: number): string | null {
  if (!sinceMs) return null;
  const elapsedSec = Math.floor((nowMs - sinceMs) / 1000);
  if (elapsedSec < 60) return null;
  const mins = Math.floor(elapsedSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h`;
}

/**
 * Pure cross-workspace Live Agents aggregator sorted by operator urgency:
 * `blocked > waiting_input > working > done > idle > exited`, then active workspace first.
 */
export function buildSortedLiveAgents(params: {
  workspaces: readonly WorkspaceConfig[];
  activeWorkspace: WorkspaceConfig | null;
  activePanes: readonly PaneRuntimeState[];
  workspaceSummaries: Readonly<Record<string, WorkspaceRuntimeSummary>>;
  paneStatusSince?: Readonly<Record<string, number>>;
}): LiveAgentItem[] {
  const { workspaces, activeWorkspace, activePanes, workspaceSummaries, paneStatusSince = {} } =
    params;

  const effectiveWorkspaces: WorkspaceConfig[] =
    workspaces.length > 0 ? [...workspaces] : activeWorkspace ? [activeWorkspace] : [];

  const items: LiveAgentItem[] = [];
  const seenPaneIds = new Set<string>();
  const wsOrder = new Map<string, number>();

  effectiveWorkspaces.forEach((ws, wsIdx) => {
    wsOrder.set(ws.id, wsIdx);
    const isActive = ws.id === activeWorkspace?.id;
    const runtimeList = isActive
      ? activePanes
      : (workspaceSummaries[ws.id]?.panes ?? []);
    const runtimeById = new Map(runtimeList.map((r) => [r.paneId, r]));

    const sortedConfigs = ws.panes.slice().sort((a, b) => a.order - b.order);
    for (const cfg of sortedConfigs) {
      if (seenPaneIds.has(cfg.id)) continue;
      seenPaneIds.add(cfg.id);
      const rt = runtimeById.get(cfg.id);
      items.push({
        workspaceId: ws.id,
        workspaceName: ws.name,
        isActiveWorkspace: isActive,
        paneId: cfg.id,
        name: rt?.name ?? cfg.name,
        role: rt?.role ?? cfg.role,
        adapterId: rt?.adapterId ?? cfg.adapterId,
        status: rt?.status ?? 'exited',
        statusSince: paneStatusSince[cfg.id],
        statusDetail: rt?.statusDetail,
      });
    }

    // Include any runtime pane not yet mirrored in workspace.panes
    for (const rt of runtimeList) {
      if (seenPaneIds.has(rt.paneId)) continue;
      seenPaneIds.add(rt.paneId);
      items.push({
        workspaceId: ws.id,
        workspaceName: ws.name,
        isActiveWorkspace: isActive,
        paneId: rt.paneId,
        name: rt.name,
        role: rt.role,
        adapterId: rt.adapterId,
        status: rt.status,
        statusSince: paneStatusSince[rt.paneId],
        statusDetail: rt.statusDetail,
      });
    }
  });

  const paneIndex = new Map<string, number>();
  items.forEach((item, idx) => paneIndex.set(item.paneId, idx));

  return items.sort((a, b) => {
    const rankDiff = AGENT_URGENCY_RANK[a.status] - AGENT_URGENCY_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    if (a.isActiveWorkspace !== b.isActiveWorkspace) {
      return a.isActiveWorkspace ? -1 : 1;
    }
    const wsDiff = (wsOrder.get(a.workspaceId) ?? 0) - (wsOrder.get(b.workspaceId) ?? 0);
    if (wsDiff !== 0) return wsDiff;
    return (paneIndex.get(a.paneId) ?? 0) - (paneIndex.get(b.paneId) ?? 0);
  });
}

export function SidebarRail({ mobileOpen = false, onCloseMobile }: SidebarRailProps) {
  const { locale, t } = useI18n();
  const activeView = useAppStore((s) => s.activeView);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const railCollapsed = useAppStore((s) => s.railCollapsed);
  const toggleRailCollapsed = useAppStore((s) => s.toggleRailCollapsed);
  const theme = useAppStore((s) => s.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);

  const workspaces = useAppStore((s) => s.workspaces);
  const workspaceSummaries = useAppStore((s) => s.workspaceSummaries);
  const paneStatusSince = useAppStore((s) => s.paneStatusSince);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const jumpToWorkspacePane = useAppStore((s) => s.jumpToWorkspacePane);
  const focusedPaneId = useAppStore((s) => s.focusedPaneId);
  const setNewWorkspaceModalOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);

  const panes = useAppStore((s) => s.panes);
  const tasks = useAppStore((s) => s.tasks);
  const patrols = useAppStore((s) => s.patrols);
  const alerts = useAppStore((s) => s.alerts);
  const alertsPopoverOpen = useAppStore((s) => s.alertsPopoverOpen);
  const setAlertsPopoverOpen = useAppStore((s) => s.setAlertsPopoverOpen);

  const health = useAppStore((s) => s.health);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const daemonUrl = useAppStore((s) => s.daemonUrl);

  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const effectiveWorkspaces = useMemo(
    () => (workspaces.length > 0 ? workspaces : activeWorkspace ? [activeWorkspace] : []),
    [workspaces, activeWorkspace],
  );

  const liveAgents = useMemo(
    () =>
      buildSortedLiveAgents({
        workspaces: effectiveWorkspaces,
        activeWorkspace,
        activePanes: panes,
        workspaceSummaries,
        paneStatusSince,
      }),
    [effectiveWorkspaces, activeWorkspace, panes, workspaceSummaries, paneStatusSince],
  );

  const runningAgentCount = liveAgents.filter((a) => a.status !== 'exited').length;
  const hasAttentionAgent = liveAgents.some(
    (a) => a.status === 'blocked' || a.status === 'waiting_input',
  );
  const hasWorkingAgent = liveAgents.some((a) => a.status === 'working');
  const showWorkspaceTag = effectiveWorkspaces.length > 1;

  const unackedAlertCount = alerts.filter((a) => !a.acknowledged).length;
  const activeReadyCount = tasks.filter((item) => !item.archived && item.status === 'ready').length;
  const enabledPatrolCount = patrols.filter((p) => p.enabled).length;

  const isOnline = Boolean(health?.ok);
  const isWsLive = wsStatus === 'connected';

  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
  const modKey = isMac ? '⌘' : 'Ctrl+';

  // Always show expanded labels when opened inside the mobile slide-over drawer
  const effectiveCollapsed = railCollapsed && !mobileOpen;

  const closeDrawer = () => {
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
          railCollapsed ? 'md:w-12' : 'md:w-[224px]'
        }`}
      >
        {/* Brand header (h-10 = 40px aligned flush with TopBar) */}
        <div
          className={`flex h-10 shrink-0 items-center border-b border-[var(--border-subtle)] ${
            effectiveCollapsed ? 'justify-center px-1' : 'justify-between px-2.5'
          }`}
        >
          <button
            type="button"
            onClick={() => {
              setActiveView('panes');
              closeDrawer();
            }}
            className="flex min-w-0 items-center gap-2 overflow-hidden text-left"
            title={`${APP_NAME} v${APP_VERSION}`}
          >
            <img src="./favicon.svg" alt="" className="h-6 w-6 shrink-0 rounded-md" />
            {!effectiveCollapsed && (
              <span className="truncate text-[13px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                {APP_NAME}
              </span>
            )}
          </button>

          {/* Desktop collapse toggle */}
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

        {/* Zone 1: Workspaces Direct Flat List (1:1 with Alt+1..9) */}
        <section
          aria-label={t('shell.workspaces')}
          data-testid="sidebar-workspaces"
          className={`shrink-0 border-b border-[var(--border-subtle)] ${
            effectiveCollapsed ? 'p-1.5' : 'px-2 py-2'
          }`}
        >
          {!effectiveCollapsed && (
            <div className="mb-1 flex items-center justify-between px-1.5">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--text-faint)]">
                {t('shell.workspaces')}
              </span>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  data-testid="new-workspace-button"
                  onClick={() => {
                    closeDrawer();
                    setNewWorkspaceModalOpen(true);
                  }}
                  title={t('shell.newWorkspaceShort')}
                  aria-label={t('shell.newWorkspaceShort')}
                  className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                >
                  <Plus className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  data-testid="manage-workspaces-button"
                  onClick={() => {
                    closeDrawer();
                    setSettingsTab('workspaces');
                    setActiveView('settings');
                  }}
                  title={t('shell.manageWorkspacesShort')}
                  aria-label={t('shell.manageWorkspacesShort')}
                  className="inline-flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                >
                  <SlidersHorizontal className="h-3 w-3" />
                </button>
              </div>
            </div>
          )}

          <div
            className={`space-y-0.5 overflow-y-auto ${
              effectiveCollapsed ? 'max-h-44' : 'max-h-44'
            }`}
          >
            {effectiveWorkspaces.map((ws, idx) => {
              const isSelected = ws.id === activeWorkspace?.id;
              const summary = workspaceSummaries[ws.id];
              const readyCount = isSelected
                ? activeReadyCount
                : (summary?.readyTaskCount ?? 0);
              const totalPanes = ws.panes.length;
              const runningPanes = isSelected
                ? panes.filter((p) => p.status !== 'exited').length
                : (summary?.runningPaneCount ?? 0);
              const shortcutHint = idx < 9 ? ` (Alt+${idx + 1})` : '';
              const tooltip = `${ws.name}${shortcutHint}\n${ws.defaultBranch}${
                ws.worktreeEnabled ? ' · worktree' : ''
              } · ${ws.repoPath}`;

              return (
                <button
                  key={ws.id}
                  type="button"
                  data-testid={`workspace-option-${ws.id}`}
                  onClick={() => {
                    closeDrawer();
                    if (isSelected && ws.id === useAppStore.getState().activeWorkspaceId) {
                      if (activeView === 'settings' || activeView === 'patrols') {
                        setActiveView('panes');
                      }
                    } else {
                      void selectWorkspace(ws.id);
                    }
                  }}
                  title={tooltip}
                  className={`group relative flex w-full items-center rounded-md text-left transition ${
                    effectiveCollapsed
                      ? 'justify-center p-1'
                      : 'justify-between gap-2 px-2 py-1.5'
                  } ${
                    isSelected
                      ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/65 hover:text-[var(--text-primary)]'
                  }`}
                >
                  {isSelected && !effectiveCollapsed && (
                    <span
                      aria-hidden="true"
                      className="absolute bottom-1.5 left-0 top-1.5 w-[2px] rounded-r-full bg-[var(--accent)]"
                    />
                  )}

                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={`relative flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] border text-[10.5px] font-semibold leading-none ${getWorkspaceAvatarTone(
                        ws.id,
                      )} ${
                        isSelected && effectiveCollapsed
                          ? 'ring-1 ring-[var(--accent)] ring-offset-1 ring-offset-[var(--bg-rail)]'
                          : ''
                      }`}
                    >
                      {getWorkspaceInitial(ws.name)}
                      {effectiveCollapsed && readyCount > 0 && (
                        <span
                          aria-hidden="true"
                          className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-emerald-500"
                        />
                      )}
                    </span>

                    {!effectiveCollapsed && (
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12px] font-medium leading-tight">
                            {ws.name}
                          </span>
                          {ws.worktreeEnabled && (
                            <span className="font-mono-code shrink-0 text-[9.5px] text-[var(--text-faint)]">
                              {t('shell.worktreeShort')}
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {!effectiveCollapsed && (
                    <div className="flex shrink-0 items-center gap-1">
                      {readyCount > 0 ? (
                        <span
                          title={t('shell.readyToMergeCount', { count: readyCount })}
                          className="font-mono-code tabular-nums inline-flex min-w-[16px] items-center justify-center rounded bg-[var(--accent-soft)] px-1 py-0.5 text-[10px] font-semibold leading-none text-[var(--accent-fg)]"
                        >
                          {readyCount}
                        </span>
                      ) : totalPanes > 0 ? (
                        <span
                          title={t('shell.workspaceRunningRatio', {
                            running: runningPanes,
                            total: totalPanes,
                          })}
                          className={`font-mono-code tabular-nums text-[10px] ${
                            runningPanes > 0
                              ? 'text-[var(--text-muted)]'
                              : 'text-[var(--text-faint)]'
                          }`}
                        >
                          {runningPanes}/{totalPanes}
                        </span>
                      ) : null}
                    </div>
                  )}
                </button>
              );
            })}

            {effectiveWorkspaces.length === 0 && !effectiveCollapsed && (
              <button
                type="button"
                onClick={() => {
                  closeDrawer();
                  setNewWorkspaceModalOpen(true);
                }}
                className="flex w-full items-center gap-2 rounded-md border border-dashed border-[var(--border-default)] px-2.5 py-2 text-xs text-[var(--text-muted)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent-fg)]"
              >
                <Plus className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{t('shell.newWorkspaceShort')}</span>
              </button>
            )}

            {effectiveCollapsed && (
              <button
                type="button"
                data-testid="new-workspace-button"
                onClick={() => {
                  closeDrawer();
                  setNewWorkspaceModalOpen(true);
                }}
                title={t('shell.newWorkspaceShort')}
                aria-label={t('shell.newWorkspaceShort')}
                className="mt-0.5 flex w-full items-center justify-center rounded-md py-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </section>

        {/* Zone 2: Live Agents Real-Time Pulse Radar */}
        <section
          aria-label={t('shell.liveAgents')}
          data-testid="sidebar-live-agents"
          className={`flex min-h-0 flex-1 flex-col overflow-hidden ${
            effectiveCollapsed ? 'p-1.5' : 'px-2 py-2'
          }`}
        >
          {!effectiveCollapsed && (
            <div className="mb-1 flex shrink-0 items-center justify-between px-1.5">
              <div className="flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 rounded-full ${
                    hasAttentionAgent
                      ? 'bg-amber-500 animate-pulse'
                      : hasWorkingAgent
                        ? 'bg-emerald-500 status-pulse-working'
                        : runningAgentCount > 0
                          ? 'bg-emerald-500/70'
                          : 'bg-zinc-400/60 dark:bg-zinc-600'
                  }`}
                />
                <span className="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--text-faint)]">
                  {t('shell.liveAgents')}
                </span>
              </div>
              {liveAgents.length > 0 && (
                <span className="font-mono-code tabular-nums text-[10px] text-[var(--text-faint)]">
                  {runningAgentCount}/{liveAgents.length}
                </span>
              )}
            </div>
          )}

          <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
            {liveAgents.length === 0 ? (
              !effectiveCollapsed && (
                <div className="px-2 py-3 text-[11px] text-[var(--text-faint)]">
                  {t('shell.noLiveAgents')}
                </div>
              )
            ) : (
              (effectiveCollapsed ? liveAgents.slice(0, 6) : liveAgents).map((agent) => {
                const statusMeta = PANE_STATUS_META[agent.status] ?? PANE_STATUS_META.idle;
                const statusLabel = getPaneStatusLabel(agent.status, locale);
                const duration =
                  agent.status === 'working' ||
                  agent.status === 'waiting_input' ||
                  agent.status === 'blocked'
                    ? formatCompactDuration(agent.statusSince, nowMs)
                    : null;
                const isFocused =
                  activeView === 'panes' &&
                  agent.isActiveWorkspace &&
                  focusedPaneId === agent.paneId;

                const rightLabel =
                  agent.status === 'blocked' || agent.status === 'waiting_input'
                    ? statusLabel
                    : duration ?? statusLabel;

                return (
                  <button
                    key={`${agent.workspaceId}:${agent.paneId}`}
                    type="button"
                    data-testid={`live-agent-${agent.paneId}`}
                    onClick={() => {
                      closeDrawer();
                      void jumpToWorkspacePane(agent.workspaceId, agent.paneId);
                    }}
                    title={t('shell.jumpToAgentTitle', {
                      name: agent.name,
                      workspace: agent.workspaceName,
                      status: statusLabel,
                    })}
                    className={`group flex w-full items-center rounded-md text-left transition ${
                      effectiveCollapsed
                        ? 'justify-center py-1.5'
                        : 'justify-between gap-1.5 px-2 py-1.5'
                    } ${
                      isFocused
                        ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/65 hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="flex h-3 w-3 shrink-0 items-center justify-center">
                        <span
                          className={`h-[7px] w-[7px] shrink-0 rounded-full ${statusMeta.dotClass}`}
                        />
                      </span>
                      {!effectiveCollapsed && (
                        <div className="flex min-w-0 items-baseline gap-1.5">
                          <span
                            className={`truncate text-[12px] leading-tight ${
                              agent.status === 'exited'
                                ? 'text-[var(--text-muted)]'
                                : 'font-medium text-[var(--text-primary)]'
                            }`}
                          >
                            {agent.name}
                          </span>
                          {showWorkspaceTag && !agent.isActiveWorkspace && (
                            <span className="truncate text-[10px] text-[var(--text-faint)]">
                              {agent.workspaceName}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    {!effectiveCollapsed && (
                      <span
                        className={`font-mono-code tabular-nums shrink-0 text-[10px] ${
                          agent.status === 'blocked'
                            ? 'font-semibold text-rose-600 dark:text-rose-400'
                            : agent.status === 'waiting_input'
                              ? 'font-semibold text-amber-600 dark:text-amber-400'
                              : agent.status === 'working'
                                ? 'font-medium text-[var(--accent-fg)]'
                                : agent.status === 'exited'
                                  ? 'text-[var(--text-faint)]'
                                  : 'text-[var(--text-muted)]'
                        }`}
                      >
                        {rightLabel}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Zone 3: Compact Footer Utilities */}
        <div
          className={`shrink-0 space-y-0.5 border-t border-[var(--border-subtle)] ${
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

          {/* 24h Patrols */}
          <button
            type="button"
            data-testid="nav-patrols"
            onClick={() => {
              setActiveView('patrols');
              closeDrawer();
            }}
            title={t('nav.patrols')}
            className={`group relative flex w-full items-center rounded-md py-1.5 text-xs font-medium transition ${
              effectiveCollapsed ? 'justify-center px-0' : 'justify-between gap-1.5 px-2'
            } ${
              activeView === 'patrols'
                ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)]'
            }`}
          >
            {activeView === 'patrols' && !effectiveCollapsed && (
              <span
                aria-hidden="true"
                className="absolute bottom-1.5 left-0 top-1.5 w-[2px] rounded-r-full bg-[var(--accent)]"
              />
            )}
            <div className="flex min-w-0 items-center gap-2">
              <Radar
                className={`h-3.5 w-3.5 shrink-0 ${
                  activeView === 'patrols'
                    ? 'text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                }`}
              />
              {!effectiveCollapsed && <span className="truncate">{t('nav.patrols')}</span>}
            </div>
            {!effectiveCollapsed && enabledPatrolCount > 0 && (
              <span
                title={t('shell.activePatrolsCount', { count: enabledPatrolCount })}
                className="font-mono-code tabular-nums inline-flex min-w-[16px] shrink-0 items-center justify-center rounded bg-[var(--bg-hover)] px-1 py-0.5 text-[10px] font-medium leading-none text-[var(--text-muted)]"
              >
                {enabledPatrolCount}
              </span>
            )}
          </button>

          {/* Alerts trigger */}
          <button
            type="button"
            data-testid="alerts-button"
            onClick={() => {
              setAlertsPopoverOpen(!alertsPopoverOpen);
              closeDrawer();
            }}
            className={`group relative flex w-full items-center rounded-md py-1.5 text-xs font-medium transition ${
              effectiveCollapsed ? 'justify-center px-0' : 'justify-between px-2'
            } ${
              alertsPopoverOpen
                ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                : unackedAlertCount > 0
                  ? 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)]'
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

          {/* Settings */}
          <button
            type="button"
            data-testid="nav-settings"
            onClick={() => {
              setActiveView('settings');
              closeDrawer();
            }}
            title={`${t('nav.settings')} (${modKey},)`}
            className={`group relative flex w-full items-center rounded-md py-1.5 text-xs font-medium transition ${
              effectiveCollapsed ? 'justify-center px-0' : 'justify-between gap-1.5 px-2'
            } ${
              activeView === 'settings'
                ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)]'
            }`}
          >
            {activeView === 'settings' && !effectiveCollapsed && (
              <span
                aria-hidden="true"
                className="absolute bottom-1.5 left-0 top-1.5 w-[2px] rounded-r-full bg-[var(--accent)]"
              />
            )}
            <div className="flex min-w-0 items-center gap-2">
              <Settings
                className={`h-3.5 w-3.5 shrink-0 ${
                  activeView === 'settings'
                    ? 'text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                }`}
              />
              {!effectiveCollapsed && <span className="truncate">{t('nav.settings')}</span>}
            </div>
            {!effectiveCollapsed && (
              <span className="font-mono-code tabular-nums shrink-0 text-[10px] text-[var(--text-faint)]">
                {modKey},
              </span>
            )}
          </button>

          {/* Bottom Daemon Status + Compact Theme Toggle */}
          {effectiveCollapsed ? (
            <>
              <button
                type="button"
                data-testid="theme-toggle"
                onClick={toggleTheme}
                className="flex w-full items-center justify-center rounded-md py-1.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                title={theme === 'dark' ? t('shell.switchToLight') : t('shell.switchToDark')}
                aria-label={theme === 'dark' ? t('shell.switchToLight') : t('shell.switchToDark')}
              >
                {theme === 'dark' ? (
                  <Sun className="h-3.5 w-3.5" />
                ) : (
                  <Moon className="h-3.5 w-3.5" />
                )}
              </button>
              <button
                type="button"
                data-testid="daemon-status"
                onClick={() => {
                  setSettingsTab('daemon');
                  setActiveView('settings');
                  closeDrawer();
                }}
                className="flex w-full items-center justify-center rounded-md py-1.5 transition hover:bg-[var(--bg-elevated)]"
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
              </button>
            </>
          ) : (
            <div className="flex items-center justify-between gap-1 pt-0.5">
              <button
                type="button"
                data-testid="daemon-status"
                onClick={() => {
                  setSettingsTab('daemon');
                  setActiveView('settings');
                  closeDrawer();
                }}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-left text-[11px] transition hover:bg-[var(--bg-elevated)]"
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
              </button>

              <button
                type="button"
                data-testid="theme-toggle"
                onClick={toggleTheme}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                title={theme === 'dark' ? t('shell.switchToLight') : t('shell.switchToDark')}
                aria-label={theme === 'dark' ? t('shell.switchToLight') : t('shell.switchToDark')}
              >
                {theme === 'dark' ? (
                  <Sun className="h-3.5 w-3.5" />
                ) : (
                  <Moon className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
