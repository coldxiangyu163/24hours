import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  BellRing,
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
  X,
} from 'lucide-react';
import { countCustomizedShortcuts } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore, type SettingsTabId } from '../../store/appStore';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { CountBadge, StatusDot } from '../ui/badge';
import { Button } from '../ui/button';
import { ListRow } from '../ui/list-row';
import { SectionLabel } from '../ui/page-header';
import { Tooltip } from '../ui/tooltip';
import { AdaptersSection } from './AdaptersSection';
import { DaemonConnectionSection } from './DaemonConnectionSection';
import { GeneralSection } from './GeneralSection';
import { GuardrailsSection } from './GuardrailsSection';
import { ShortcutsSection } from './ShortcutsSection';
import { SquadSection } from './SquadSection';
import { WebhooksSection } from './WebhooksSection';
import { WorkspacesSection } from './WorkspacesSection';
import { PatrolsView } from '../patrols/PatrolsView';
import { isWorkspaceSettingsTab } from '../../store/settingsTabs';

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
  const pendingSettingsNavigation = useAppStore((s) => s.pendingSettingsNavigation);
  const closeSettings = useAppStore((s) => s.closeSettings);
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
    !activeWorkspace && isWorkspaceSettingsTab(requestedTab)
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
    if (!activeWorkspace && isWorkspaceSettingsTab(storeSettingsTab)) {
      setSettingsTab('general');
    }
  }, [activeTabOverride, activeWorkspace, storeSettingsTab, setSettingsTab]);

  // Workspace links can arrive before the initial workspace snapshot.
  useEffect(() => {
    if (activeTabOverride) return;
    const mapped = HASH_TO_TAB[initialHash.current];
    if (!mapped || (isWorkspaceSettingsTab(mapped) && !activeWorkspace)) return;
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
      {
        id: 'patrols',
        label: t('nav.patrols'),
        group: 'workspace',
        icon: Radar,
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

  useEffect(() => {
    const selected = mobileNavRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (selected?.getClientRects().length) selected.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeTab]);

  // 两个数之比（已检测 / 全部）不是单个计数，用 11 号等宽数字，不套 CountBadge
  const ratio = (part: number, total: number) => (
    <span className="shrink-0 text-11 tabular-nums text-[var(--text-muted)]">
      {part}/{total}
    </span>
  );

  const renderBadge = (id: SettingsTabId) => {
    if (id === 'shortcuts' && customizedShortcutCount > 0) return <CountBadge count={customizedShortcutCount} />;
    if (id === 'workspaces') return <CountBadge count={workspaces.length} />;
    if (id === 'adapters') return ratio(detectedCount, adapters.length);
    if (id === 'daemon') {
      return (
        <StatusDot
          tone={isOnline && isWsLive ? 'ok' : isOnline ? 'warn' : 'danger'}
          label={
            isOnline
              ? isWsLive
                ? t('settings.status.daemonLive')
                : t('settings.status.daemonReconnecting')
              : t('settings.status.daemonOffline')
          }
          // 重连中闪烁：StatusDot 还没有进行中的呼吸动画，先在这里加
          className={isOnline && !isWsLive ? 'animate-pulse' : undefined}
        />
      );
    }
    if (id === 'webhooks' && webhooks.length > 0) {
      return ratio(webhooks.filter((w) => w.enabled).length, webhooks.length);
    }
    if (id === 'squad') return <CountBadge count={paneCount} />;
    if (id === 'policy' && verifyCount > 0) return <CountBadge count={verifyCount} />;
    return null;
  };

  // 侧栏导航项用 ListRow（compact 28 高）：当前项是中性的选中底、加字重，不加描边和色条，蓝色只留给键盘焦点
  const renderRailButton = (item: NavItem) => {
    const Icon = item.icon;
    const active = activeTab === item.id;
    return (
      <ListRow
        key={item.id}
        density="compact"
        selected={active}
        data-testid={`settings-tab-${item.id}`}
        onClick={() => handleSelectTab(item.id)}
        aria-current={active ? 'page' : undefined}
      >
        <Icon className="size-3.5" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {renderBadge(item.id)}
      </ListRow>
    );
  };

  // 窄屏的导航胶囊：可换行的一排，不是分段托盘，也不是列表行；当前项同分段选项的浮起款，中性
  const mobilePillClass = (active: boolean) =>
    `focus-ring inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-12 transition-colors duration-150 ease-[var(--ease)] ${
      active
        ? 'border-[var(--border-default)] bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[var(--shadow-card)]'
        : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
    }`;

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
        className={mobilePillClass(active)}
      >
        <Icon className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
        <span>{item.label}</span>
        {renderBadge(item.id)}
      </button>
    );
  };

  return (
    <div
      data-testid="settings-view"
      className="@container/settings relative grid min-h-0 min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] overflow-hidden"
    >
      {/* 设置是浮层：右上角常驻关闭，Esc 和点外侧也能关。各页面的新建按钮放在表格上方，右上角只留给关闭 */}
      <div className="absolute right-3 top-3 z-[1]">
        <Tooltip content={`${t('common.close')} (Esc)`}>
          <Button size="lg" iconOnly data-testid="settings-close" aria-label={t('common.close')} onClick={closeSettings}>
            <X aria-hidden="true" />
          </Button>
        </Tooltip>
      </div>
      {/* Grouped horizontal tab pills when the settings canvas is narrow */}
      <nav
        ref={mobileNavRef}
        data-testid="settings-mobile-nav"
        aria-label={t('settings.navAriaLabel')}
        className="col-span-2 min-w-0 space-y-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-app)]/95 px-4 py-2 backdrop-blur-xs sm:px-6 lg:@[46rem]/settings:hidden"
      >
        <div
          role="group"
          data-testid="settings-mobile-group-app"
          aria-labelledby={`${mobileGroupId}-app`}
          className="min-w-0 space-y-1"
        >
          <SectionLabel as="div" id={`${mobileGroupId}-app`}>
            {t('settings.group.app')}
          </SectionLabel>
          <div className="flex flex-wrap items-center gap-1 pb-0.5">
            {primaryAppNavItems.map(renderMobilePill)}
            <button
              type="button"
              data-testid="settings-mobile-tools-toggle"
              aria-expanded={toolsExpanded}
              aria-controls={mobileToolsPanelId}
              onClick={() => setToolsExpanded((prev) => !prev)}
              className={`${mobilePillClass(!toolsExpanded && Boolean(activeToolsItem))} max-w-full flex-wrap gap-y-0.5 text-left`}
            >
              <Wrench className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
              <span>{t('settings.group.toolsAndConnections')}</span>
              {!toolsExpanded && activeToolsItem && (
                <span
                  data-testid="settings-mobile-tools-active-label"
                  className="text-12 font-normal text-[var(--text-muted)]"
                >
                  · {activeToolsItem.label}
                </span>
              )}
              <ChevronRight
                aria-hidden="true"
                className={`size-3 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ease-[var(--ease)] ${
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
            <SectionLabel as="div" id={`${mobileGroupId}-workspace`} className="flex min-w-0 items-center gap-1.5">
              <span className="shrink-0">{t('settings.group.workspace')}</span>
              <span aria-hidden="true" className="shrink-0 opacity-60">
                ·
              </span>
              <span
                data-testid="settings-mobile-workspace-name"
                title={activeWorkspace.name}
                className="min-w-0 truncate"
              >
                {activeWorkspace.name}
              </span>
            </SectionLabel>
            <div className="flex flex-wrap items-center gap-1 pb-0.5">
              {workspaceNavItems.map(renderMobilePill)}
            </div>
          </div>
        )}
      </nav>

      {/* Secondary rail when there is room for the content beside it */}
      <aside
        aria-label={t('settings.navAriaLabel')}
        className="col-start-1 row-span-full hidden w-48 overflow-y-auto border-r border-[var(--border-subtle)] bg-[var(--bg-rail)]/35 px-2.5 py-4 sm:py-5 lg:@[46rem]/settings:block"
      >
        <div className="mb-3.5 px-2">
          <h2 className="text-14 font-semibold text-[var(--text-primary)]">
            {t('settings.title')}
          </h2>
        </div>

        <nav className="space-y-4">
          {/* Group 1: App */}
          <div className="space-y-0.5">
            <SectionLabel as="div" className="px-2 pb-1">
              {t('settings.group.app')}
            </SectionLabel>
            {primaryAppNavItems.map(renderRailButton)}
            <button
              type="button"
              data-testid="settings-tools-toggle"
              aria-expanded={toolsExpanded}
              aria-controls={desktopToolsPanelId}
              onClick={() => setToolsExpanded((prev) => !prev)}
              // 折叠且停在其中一页时多一行当前页名：ListRow 定高放不下两行，这里照它的配色另写
              className={`focus-ring-inset flex min-h-7 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-13 transition-colors duration-150 ease-[var(--ease)] pointer-coarse:min-h-11 ${
                !toolsExpanded && activeToolsItem
                  ? 'bg-[var(--bg-selected)] font-medium text-[var(--text-primary)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span className="flex min-w-0 flex-col">
                <span className="flex min-w-0 items-center gap-2">
                  <Wrench className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">{t('settings.group.toolsAndConnections')}</span>
                </span>
                {!toolsExpanded && activeToolsItem && (
                  <span
                    data-testid="settings-tools-active-label"
                    className="truncate pl-[1.375rem] text-12 font-normal text-[var(--text-muted)]"
                  >
                    {activeToolsItem.label}
                  </span>
                )}
              </span>
              <ChevronRight
                aria-hidden="true"
                className={`size-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ease-[var(--ease)] ${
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
              <SectionLabel as="div" className="truncate px-2 pb-1" title={activeWorkspace.name}>
                {activeWorkspace.name}
              </SectionLabel>
              {workspaceNavItems.map(renderRailButton)}
            </div>
          )}
        </nav>
      </aside>

      {/* Right Content Canvas: Independent scroll, full-width desktop workbench across all tabs */}
      <div
        ref={contentScrollRef}
        className="col-start-2 row-start-2 min-w-0 overflow-y-auto [scrollbar-gutter:stable] lg:@[46rem]/settings:row-span-full"
      >
        {/* 内容列在浮层里居中：通用页最宽 760，其余页签铺满内容区 */}
        <div className="w-full px-5 py-5 sm:px-6 sm:py-5 flex flex-col items-center [&>*]:w-full">
          {activeTab === 'general' && <GeneralSection />}
          {activeTab === 'shortcuts' && <ShortcutsSection />}
          {activeTab === 'workspaces' && <WorkspacesSection />}
          {activeTab === 'adapters' && <AdaptersSection />}
          {activeTab === 'daemon' && <DaemonConnectionSection />}
          {activeTab === 'webhooks' && <WebhooksSection />}
          {activeTab === 'squad' && <SquadSection />}
          {activeTab === 'policy' && <GuardrailsSection />}
          {activeTab === 'patrols' && <PatrolsView />}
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
