import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  BellRing,
  BookOpen,
  ChevronRight,
  Cpu,
  FolderGit2,
  Globe,
  Keyboard,
  Radar,
  Shield,
  SlidersHorizontal,
  Users,
  Wrench,
} from 'lucide-react';
import { countCustomizedShortcuts } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore, type SettingsTabId } from '../../store/appStore';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { AdaptersSection } from './AdaptersSection';
import { DaemonConnectionSection } from './DaemonConnectionSection';
import { GeneralSection } from './GeneralSection';
import { GuardrailsSection } from './GuardrailsSection';
import { PromptsSection } from './PromptsSection';
import { ShortcutsSection } from './ShortcutsSection';
import { SquadSection } from './SquadSection';
import { WebhooksSection } from './WebhooksSection';
import { WorkspacesSection } from './WorkspacesSection';

export interface SettingsViewProps {
  activeTabOverride?: SettingsTabId;
  suppressNavigationGuardDialog?: boolean;
}

interface NavItem {
  id: SettingsTabId;
  label: string;
  group: 'app' | 'workspace';
  icon: typeof SlidersHorizontal;
}

const HASH_TO_TAB: Record<string, SettingsTabId> = {
  'settings-general': 'general',
  'settings-prompts': 'prompts',
  'settings-shortcuts': 'shortcuts',
  'settings-workspaces': 'workspaces',
  'settings-adapters': 'adapters',
  'settings-daemon': 'daemon',
  'settings-webhooks': 'webhooks',
  'settings-squad': 'squad',
  'settings-guardrails': 'policy',
  'settings-verify': 'policy',
};

export function SettingsView({
  activeTabOverride,
  suppressNavigationGuardDialog = false,
}: SettingsViewProps = {}) {
  const { t } = useI18n();
  const workspaces = useAppStore((s) => s.workspaces);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const adapters = useAppStore((s) => s.adapters);
  const webhooks = useAppStore((s) => s.webhooks);
  const health = useAppStore((s) => s.health);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const shortcutOverrides = useAppStore((s) => s.shortcutOverrides);
  const storeSettingsTab = useAppStore((s) => s.settingsTab);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const requestSettingsNavigation = useAppStore((s) => s.requestSettingsNavigation);
  const pendingSettingsNavigation = useAppStore((s) => s.pendingSettingsNavigation);
  const confirmPendingSettingsNavigation = useAppStore((s) => s.confirmPendingSettingsNavigation);
  const cancelPendingSettingsNavigation = useAppStore((s) => s.cancelPendingSettingsNavigation);

  const contentScrollRef = useRef<HTMLDivElement>(null);
  const mobileNavRef = useRef<HTMLElement>(null);
  const mobileGroupId = useId();
  const desktopToolsPanelId = useId();
  const mobileToolsPanelId = useId();
  const initialHash = useRef(typeof window === 'undefined' ? '' : window.location?.hash?.slice(1) ?? '');

  const requestedTab = activeTabOverride ?? storeSettingsTab;
  const activeTab: SettingsTabId =
    !activeWorkspace && (requestedTab === 'squad' || requestedTab === 'policy')
      ? 'general'
      : requestedTab;

  const isToolsSubTab = activeTab === 'adapters' || activeTab === 'daemon' || activeTab === 'webhooks';
  const [toolsExpanded, setToolsExpanded] = useState(() => isToolsSubTab);

  // Auto-expand Tools & connections whenever navigation lands directly on adapters or daemon
  useEffect(() => {
    if (isToolsSubTab) {
      setToolsExpanded(true);
    }
  }, [activeTab, isToolsSubTab]);

  // Fall back smoothly to 'general' in store if activeWorkspace becomes null while on a workspace tab
  useEffect(() => {
    if (activeTabOverride) return;
    if (!activeWorkspace && (storeSettingsTab === 'squad' || storeSettingsTab === 'policy')) {
      setSettingsTab('general');
    }
  }, [activeTabOverride, activeWorkspace, storeSettingsTab, setSettingsTab]);

  // Workspace links can arrive before the initial workspace snapshot.
  useEffect(() => {
    if (activeTabOverride) return;
    const mapped = HASH_TO_TAB[initialHash.current];
    if (!mapped || ((mapped === 'squad' || mapped === 'policy') && !activeWorkspace)) return;
    if (mapped !== activeTab) setSettingsTab(mapped);
  }, [activeTab, activeTabOverride, activeWorkspace, setSettingsTab]);

  const primaryAppNavItems = useMemo<NavItem[]>(
    () => [
      {
        id: 'general',
        label: t('settings.tab.general'),
        group: 'app',
        icon: SlidersHorizontal,
      },
      {
        id: 'shortcuts',
        label: t('settings.tab.shortcuts'),
        group: 'app',
        icon: Keyboard,
      },
      {
        id: 'workspaces',
        label: t('settings.tab.workspaces'),
        group: 'app',
        icon: FolderGit2,
      },
      {
        id: 'prompts',
        label: t('settings.tab.prompts'),
        group: 'app',
        icon: BookOpen,
      },
    ],
    [t],
  );

  const toolsNavItems = useMemo<NavItem[]>(
    () => [
      {
        id: 'adapters',
        label: t('settings.tab.adapters'),
        group: 'app',
        icon: Cpu,
      },
      {
        id: 'daemon',
        label: t('settings.tab.daemon'),
        group: 'app',
        icon: Globe,
      },
      {
        id: 'webhooks',
        label: t('settings.tab.webhooks'),
        group: 'app',
        icon: BellRing,
      },
    ],
    [t],
  );

  const workspaceNavItems = useMemo<NavItem[]>(() => {
    if (!activeWorkspace) return [];
    return [
      {
        id: 'squad',
        label: t('settings.tab.squad'),
        group: 'workspace',
        icon: Users,
      },
      {
        id: 'policy',
        label: t('settings.tab.policy'),
        group: 'workspace',
        icon: Shield,
      },
    ];
  }, [activeWorkspace, t]);

  const allNavItems = useMemo(
    () => [...primaryAppNavItems, ...toolsNavItems, ...workspaceNavItems],
    [primaryAppNavItems, toolsNavItems, workspaceNavItems],
  );
  const activeToolsItem = toolsNavItems.find((item) => item.id === activeTab) ?? null;

  const detectedCount = adapters.filter((a) => a.detected).length;
  const customizedShortcutCount = countCustomizedShortcuts(shortcutOverrides);
  const paneCount = activeWorkspace?.panes.length ?? 0;
  const verifyCount = activeWorkspace?.verifyCommands.length ?? 0;
  const isOnline = Boolean(health?.ok);
  const isWsLive = wsStatus === 'connected';

  const handleSelectTab = (tab: SettingsTabId) => {
    initialHash.current = '';
    setSettingsTab(tab);
    if (tab === activeTab) {
      contentScrollRef.current?.scrollTo?.({ top: 0 });
    }
  };

  useEffect(() => {
    const hash = initialHash.current;
    if (HASH_TO_TAB[hash] === activeTab) {
      initialHash.current = '';
      if (hash === 'settings-verify') {
        contentScrollRef.current?.querySelector('#settings-verify')?.scrollIntoView?.({ block: 'start' });
        return;
      }
    }
    contentScrollRef.current?.scrollTo?.({ top: 0 });
  }, [activeTab]);

  const activeToolVisible = isToolsSubTab && toolsExpanded;
  useEffect(() => {
    const nav = mobileNavRef.current;
    const selected = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !selected) return;
    const reveal = () => {
      if (selected.getClientRects().length) selected.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    };
    reveal();
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(reveal) : undefined;
    resize?.observe(nav);
    resize?.observe(selected);
    return () => resize?.disconnect();
  }, [activeTab, activeToolVisible]);

  const handleOpenPatrols = () => {
    requestSettingsNavigation(() => {
      setActiveView('patrols');
    });
  };

  const renderBadge = (id: SettingsTabId) => {
    if (id === 'shortcuts' && customizedShortcutCount > 0) {
      return (
        <span className="font-mono-code tabular-nums shrink-0 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[0.625rem] font-medium leading-none text-[var(--text-secondary)]">
          {customizedShortcutCount}
        </span>
      );
    }
    if (id === 'workspaces') {
      return (
        <span className="font-mono-code tabular-nums shrink-0 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[0.625rem] font-medium leading-none text-[var(--text-secondary)]">
          {workspaces.length}
        </span>
      );
    }
    if (id === 'adapters') {
      return (
        <span className="font-mono-code tabular-nums shrink-0 text-[0.625rem] text-[var(--text-muted)]">
          {detectedCount}/{adapters.length}
        </span>
      );
    }
    if (id === 'daemon') {
      return (
        <span
          aria-label={
            isOnline
              ? isWsLive
                ? t('settings.status.daemonLive')
                : t('settings.status.daemonReconnecting')
              : t('settings.status.daemonOffline')
          }
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
            isOnline && isWsLive
              ? 'bg-emerald-500'
              : isOnline
                ? 'bg-amber-500 animate-pulse'
                : 'bg-rose-500'
          }`}
        />
      );
    }
    if (id === 'webhooks' && webhooks.length > 0) {
      const enabledCount = webhooks.filter((w) => w.enabled).length;
      return (
        <span className="font-mono-code tabular-nums shrink-0 text-[0.625rem] text-[var(--text-muted)]">
          {enabledCount}/{webhooks.length}
        </span>
      );
    }
    if (id === 'squad') {
      return (
        <span className="font-mono-code tabular-nums shrink-0 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[0.625rem] font-medium leading-none text-[var(--text-secondary)]">
          {paneCount}
        </span>
      );
    }
    if (id === 'policy' && verifyCount > 0) {
      return (
        <span className="font-mono-code tabular-nums shrink-0 rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[0.625rem] font-medium leading-none text-[var(--text-secondary)]">
          {verifyCount}
        </span>
      );
    }
    return null;
  };

  const renderRailButton = (item: NavItem) => {
    const Icon = item.icon;
    const active = activeTab === item.id;
    return (
      <button
        key={item.id}
        type="button"
        data-testid={`settings-tab-${item.id}`}
        onClick={() => handleSelectTab(item.id)}
        aria-current={active ? 'page' : undefined}
        className={`focus-ring group relative flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
          active
            ? 'bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)]'
            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)]'
        }`}
      >
        {active && (
          <span
            aria-hidden="true"
            className="absolute bottom-1.5 left-0 top-1.5 w-0.5 rounded-r-full bg-[var(--accent-fg)]"
          />
        )}
        <span className="flex min-w-0 items-center gap-2">
          <Icon
            className={`h-3.5 w-3.5 shrink-0 ${
              active
                ? 'text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
            }`}
            aria-hidden="true"
          />
          <span className="truncate">{item.label}</span>
        </span>
        {renderBadge(item.id)}
      </button>
    );
  };

  const renderMobilePill = (item: NavItem) => {
    const Icon = item.icon;
    const active = activeTab === item.id;
    return (
      <button
        key={item.id}
        type="button"
        data-testid={`settings-tab-mobile-${item.id}`}
        onClick={() => handleSelectTab(item.id)}
        aria-current={active ? 'page' : undefined}
        className={`focus-ring inline-flex max-w-full shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition ${
          active
            ? 'border-[var(--border-default)] bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-2xs'
            : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
        }`}
      >
        <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        <span>{item.label}</span>
        {renderBadge(item.id)}
      </button>
    );
  };

  return (
    <div
      data-testid="settings-view"
      className="@container/settings grid min-h-0 min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] grid-rows-[fit-content(40%)_minmax(0,1fr)] overflow-hidden"
    >
      {/* Grouped horizontal tab pills when the settings canvas is narrow */}
      <nav
        ref={mobileNavRef}
        data-testid="settings-mobile-nav"
        aria-label={t('settings.navAriaLabel')}
        className="col-span-2 min-h-0 min-w-0 space-y-1.5 overflow-y-auto overscroll-contain border-b border-[var(--border-subtle)] bg-[var(--bg-app)]/95 px-4 py-2 backdrop-blur-xs sm:px-6 lg:@[46rem]/settings:hidden"
      >
        <div
          role="group"
          data-testid="settings-mobile-group-app"
          aria-labelledby={`${mobileGroupId}-app`}
          className="min-w-0 space-y-1"
        >
          <div
            id={`${mobileGroupId}-app`}
            className="text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-faint)]"
          >
            {t('settings.group.app')}
          </div>
          <div className="flex flex-wrap items-center gap-1 pb-0.5">
            {primaryAppNavItems.map(renderMobilePill)}
            <button
              type="button"
              data-testid="settings-mobile-tools-toggle"
              aria-current={!toolsExpanded && activeToolsItem ? 'page' : undefined}
              aria-expanded={toolsExpanded}
              aria-controls={toolsExpanded ? mobileToolsPanelId : undefined}
              onClick={() => setToolsExpanded((prev) => !prev)}
              className={`focus-ring inline-flex max-w-full cursor-pointer flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-lg border px-2.5 py-1 text-left text-xs transition ${
                !toolsExpanded && activeToolsItem
                  ? 'border-[var(--border-default)] bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-2xs'
                  : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
              <span>{t('settings.group.toolsAndConnections')}</span>
              {!toolsExpanded && activeToolsItem && (
                <span
                  data-testid="settings-mobile-tools-active-label"
                  className="text-[0.6875rem] font-normal text-[var(--text-muted)]"
                >
                  · {activeToolsItem.label}
                </span>
              )}
              <ChevronRight
                aria-hidden="true"
                className={`h-3 w-3 shrink-0 text-[var(--text-muted)] transition-transform ${
                  toolsExpanded ? 'rotate-90' : ''
                }`}
              />
            </button>
          </div>
          {toolsExpanded && (
            <div
              id={mobileToolsPanelId}
              data-testid="settings-mobile-tools-panel"
              className="flex flex-wrap items-center gap-1 pl-2 pb-0.5"
            >
              {toolsNavItems.map(renderMobilePill)}
            </div>
          )}
        </div>

        {activeWorkspace && workspaceNavItems.length > 0 && (
          <div
            role="group"
            data-testid="settings-mobile-group-workspace"
            aria-labelledby={`${mobileGroupId}-workspace`}
            className="min-w-0 space-y-1 border-t border-[var(--border-subtle)]/70 pt-1.5"
          >
            <div
              id={`${mobileGroupId}-workspace`}
              className="flex min-w-0 items-center gap-1.5 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-faint)]"
            >
              <span className="shrink-0">{t('settings.group.workspace')}</span>
              <span aria-hidden="true" className="shrink-0 opacity-60">
                ·
              </span>
              <span
                data-testid="settings-mobile-workspace-name"
                title={activeWorkspace.name}
                className="min-w-0 truncate normal-case tracking-normal text-[var(--text-secondary)]"
              >
                {activeWorkspace.name}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1 pb-0.5">
              {workspaceNavItems.map(renderMobilePill)}
              <button
                type="button"
                data-testid="settings-mobile-workspace-patrols"
                onClick={handleOpenPatrols}
                className="focus-ring inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-transparent bg-transparent px-2.5 py-1 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              >
                <Radar className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                <span>{t('nav.patrols')}</span>
                <ArrowUpRight className="h-3 w-3 shrink-0 text-[var(--text-faint)]" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </nav>

      {/* Secondary rail when there is room for the content beside it */}
      <aside
        aria-label={t('settings.navAriaLabel')}
        className="col-start-1 row-span-full hidden w-48 overflow-y-auto border-r border-[var(--border-subtle)] bg-[var(--bg-rail)]/35 px-2.5 py-4 sm:py-5 lg:@[46rem]/settings:block"
      >
        <div className="mb-3.5 px-2.5">
          <h2 className="text-sm font-semibold leading-6 tracking-[-0.015em] text-[var(--text-primary)]">
            {t('settings.title')}
          </h2>
        </div>

        <nav className="space-y-4">
          {/* Group 1: App */}
          <div className="space-y-0.5">
            <div className="px-2.5 pb-1 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-faint)]">
              {t('settings.group.app')}
            </div>
            {primaryAppNavItems.map(renderRailButton)}
            <button
              type="button"
              data-testid="settings-tools-toggle"
              aria-expanded={toolsExpanded}
              aria-controls={toolsExpanded ? desktopToolsPanelId : undefined}
              onClick={() => setToolsExpanded((prev) => !prev)}
              className={`focus-ring group relative flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition ${
                !toolsExpanded && activeToolsItem
                  ? 'bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)]'
              }`}
            >
              {!toolsExpanded && activeToolsItem && (
                <span
                  aria-hidden="true"
                  className="absolute bottom-1.5 left-0 top-1.5 w-0.5 rounded-r-full bg-[var(--accent-fg)]"
                />
              )}
              <span className="flex min-w-0 flex-col">
                <span className="flex min-w-0 items-center gap-2">
                  <Wrench
                    className={`h-3.5 w-3.5 shrink-0 ${
                      !toolsExpanded && activeToolsItem
                        ? 'text-[var(--text-primary)]'
                        : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                    }`}
                    aria-hidden="true"
                  />
                  <span className="truncate">{t('settings.group.toolsAndConnections')}</span>
                </span>
                {!toolsExpanded && activeToolsItem && (
                  <span
                    data-testid="settings-tools-active-label"
                    className="mt-0.5 truncate pl-[1.375rem] text-[0.65625rem] font-normal text-[var(--text-muted)]"
                  >
                    {activeToolsItem.label}
                  </span>
                )}
              </span>
              <ChevronRight
                aria-hidden="true"
                className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform ${
                  toolsExpanded ? 'rotate-90' : ''
                }`}
              />
            </button>
            {toolsExpanded && (
              <div
                id={desktopToolsPanelId}
                data-testid="settings-tools-panel"
                className="space-y-0.5 pl-2.5 pt-0.5"
              >
                {toolsNavItems.map(renderRailButton)}
              </div>
            )}
          </div>

          {/* Group 2: Active Workspace */}
          {activeWorkspace && workspaceNavItems.length > 0 && (
            <div className="space-y-0.5">
              <div
                className="truncate px-2.5 pb-1 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-faint)]"
                title={activeWorkspace.name}
              >
                {activeWorkspace.name}
              </div>
              {workspaceNavItems.map(renderRailButton)}
              <button
                type="button"
                data-testid="settings-workspace-patrols"
                onClick={handleOpenPatrols}
                className="focus-ring group relative flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)]/70 hover:text-[var(--text-primary)]"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Radar
                    className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] group-hover:text-[var(--text-primary)]"
                    aria-hidden="true"
                  />
                  <span className="truncate">{t('nav.patrols')}</span>
                </span>
                <ArrowUpRight
                  className="h-3 w-3 shrink-0 text-[var(--text-faint)] group-hover:text-[var(--text-muted)]"
                  aria-hidden="true"
                />
              </button>
            </div>
          )}
        </nav>
      </aside>

      {/* Right Content Canvas: Independent scroll, full-width desktop workbench across all tabs */}
      <div
        ref={contentScrollRef}
        className="col-start-2 row-start-2 min-h-0 min-w-0 overflow-y-auto [scrollbar-gutter:stable] lg:@[46rem]/settings:row-span-full"
      >
        <h2 className="sr-only">{t(isToolsSubTab ? 'settings.group.toolsAndConnections'
          : workspaceNavItems.some(item => item.id === activeTab) ? 'settings.group.workspace' : 'settings.group.app')}</h2>
        <div className="w-full px-5 py-5 sm:px-6 sm:py-5">
          {activeTab === 'general' && <GeneralSection />}
          {activeTab === 'prompts' && <PromptsSection />}
          {activeTab === 'shortcuts' && <ShortcutsSection />}
          {activeTab === 'workspaces' && <WorkspacesSection />}
          {activeTab === 'adapters' && <AdaptersSection />}
          {activeTab === 'daemon' && <DaemonConnectionSection />}
          {activeTab === 'webhooks' && <WebhooksSection />}
          {activeTab === 'squad' && <SquadSection />}
          {activeTab === 'policy' && <GuardrailsSection />}
        </div>
      </div>

      {!suppressNavigationGuardDialog && (
        <ConfirmDialog
          open={pendingSettingsNavigation !== null}
          title={t('settings.discardDialogTitle')}
          description={t('settings.discardDialogDesc', { section: allNavItems.find((item) => item.id === activeTab)?.label ?? t('settings.title') })}
          confirmLabel={t('settings.discardDialogConfirm')}
          cancelLabel={t('settings.discardDialogCancel')}
          destructive
          onConfirm={confirmPendingSettingsNavigation}
          onCancel={cancelPendingSettingsNavigation}
        />
      )}
    </div>
  );
}
