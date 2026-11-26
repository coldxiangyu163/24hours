import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Columns2,
  Columns3,
  LayoutGrid,
  Minimize2,
  Minus,
  PanelRight,
  Play,
  Plus,
  Square,
} from 'lucide-react';
import { DEFAULT_DRAFT_WAIT_MS } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore, type PaneLayoutMode } from '../../store/appStore';
import { PaneCard } from './PaneCard';
import { QuickHandoffBar } from './QuickHandoffBar';
import {
  DEFAULT_PANE_TAB,
  cloneDefaultSplitRatios,
  computePaneLayout,
  groupPanesByTab,
  loadWorkspaceSplitRatios,
  resetDividerRatio,
  resolveActivePaneTab,
  saveWorkspaceSplitRatios,
  shouldShowTabBar,
  updateDividerRatio,
  type LayoutSplitRatios,
  type SplitDividerSpec,
} from './splitLayout';

export interface PanesViewProps {
  isVisible?: boolean;
}

const LAYOUT_OPTIONS: Array<{
  id: PaneLayoutMode;
  labelKey: TranslationKey;
  titleKey: TranslationKey;
  icon: typeof PanelRight;
}> = [
  {
    id: 'autopilot',
    labelKey: 'panes.layout.autopilot',
    titleKey: 'panes.layout.autopilotTitle',
    icon: PanelRight,
  },
  {
    id: 'split3',
    labelKey: 'panes.layout.split3',
    titleKey: 'panes.layout.split3Title',
    icon: Columns3,
  },
  {
    id: 'split2',
    labelKey: 'panes.layout.split2',
    titleKey: 'panes.layout.split2Title',
    icon: Columns2,
  },
  {
    id: 'grid',
    labelKey: 'panes.layout.grid',
    titleKey: 'panes.layout.gridTitle',
    icon: LayoutGrid,
  },
];

function useIsCompactViewport(): boolean {
  const [compact, setCompact] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(max-width: 639px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(max-width: 639px)');
    const onChange = () => setCompact(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return compact;
}

export function PanesView({ isVisible = true }: PanesViewProps) {
  const { t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const panes = useAppStore((s) => s.panes);
  const paneLayout = useAppStore((s) => s.paneLayout);
  const setPaneLayout = useAppStore((s) => s.setPaneLayout);
  const focusedPaneId = useAppStore((s) => s.focusedPaneId);
  const maximizedPaneId = useAppStore((s) => s.maximizedPaneId);
  const focusPane = useAppStore((s) => s.focusPane);
  const toggleMaximizePane = useAppStore((s) => s.toggleMaximizePane);
  const paneAction = useAppStore((s) => s.paneAction);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const setQuickSendTargetPaneId = useAppStore((s) => s.setQuickSendTargetPaneId);
  const activePaneTab = useAppStore((s) => s.activePaneTab ?? null);
  const setActivePaneTab = useAppStore((s) => s.setActivePaneTab);
  const terminalFontSize = useAppStore((s) => s.terminalFontSize ?? 13);
  const adjustTerminalFontSize = useAppStore((s) => s.adjustTerminalFontSize);
  const resetTerminalFontSize = useAppStore((s) => s.resetTerminalFontSize);

  const isCompactViewport = useIsCompactViewport();
  const stageRef = useRef<HTMLDivElement>(null);

  const workspaceId = activeWorkspace?.id ?? '';
  const [ratios, setRatios] = useState<LayoutSplitRatios>(() =>
    workspaceId ? loadWorkspaceSplitRatios(workspaceId) : cloneDefaultSplitRatios(),
  );
  const ratiosRef = useRef(ratios);
  ratiosRef.current = ratios;

  const [draggingDivider, setDraggingDivider] = useState<SplitDividerSpec | null>(null);
  const draggingDividerId = draggingDivider?.id ?? null;

  // Load persisted split ratios whenever switching workspace
  useEffect(() => {
    setRatios(workspaceId ? loadWorkspaceSplitRatios(workspaceId) : cloneDefaultSplitRatios());
  }, [workspaceId]);

  // Global window pointer listeners during active split drag so fast drags & synthetic events never drop
  useEffect(() => {
    if (!draggingDivider) return;

    const prevCursor = document.body.style.cursor;
    document.body.style.cursor =
      draggingDivider.orientation === 'vertical' ? 'col-resize' : 'row-resize';

    const onPointerMove = (event: PointerEvent) => {
      const stage = stageRef.current;
      if (!stage) return;
      const bounds = stage.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const rawFraction =
        draggingDivider.orientation === 'vertical'
          ? (event.clientX - bounds.left) / bounds.width
          : (event.clientY - bounds.top) / bounds.height;

      setRatios((prev) => {
        const next = updateDividerRatio(prev, draggingDivider.id, rawFraction);
        ratiosRef.current = next;
        return next;
      });
    };

    const onPointerEnd = () => {
      setDraggingDivider(null);
      if (workspaceId) {
        saveWorkspaceSplitRatios(workspaceId, ratiosRef.current);
      }
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);

    return () => {
      document.body.style.cursor = prevCursor;
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
    };
  }, [draggingDivider, workspaceId]);

  const orderedConfigs = useMemo(() => {
    if (!activeWorkspace) return [];
    return activeWorkspace.panes.slice().sort((a, b) => a.order - b.order);
  }, [activeWorkspace]);

  const tabGroups = useMemo(() => groupPanesByTab(orderedConfigs), [orderedConfigs]);
  const showTabBar = shouldShowTabBar(tabGroups);
  const resolvedTab = resolveActivePaneTab(tabGroups, activePaneTab);

  const activeTabPaneIds = useMemo(() => {
    if (!showTabBar) return orderedConfigs.map((c) => c.id);
    const activeGroup = tabGroups.find((g) => g.name === resolvedTab) ?? tabGroups[0];
    return activeGroup ? activeGroup.paneIds : [];
  }, [showTabBar, orderedConfigs, tabGroups, resolvedTab]);

  const validMaximizedPaneId = useMemo(() => {
    if (!maximizedPaneId) return null;
    return orderedConfigs.some((c) => c.id === maximizedPaneId) ? maximizedPaneId : null;
  }, [maximizedPaneId, orderedConfigs]);

  const layoutPaneIds = useMemo(() => {
    if (validMaximizedPaneId) {
      return orderedConfigs.map((c) => c.id);
    }
    return activeTabPaneIds;
  }, [validMaximizedPaneId, orderedConfigs, activeTabPaneIds]);

  const computedLayout = useMemo(
    () =>
      computePaneLayout({
        paneIds: layoutPaneIds,
        layout: paneLayout,
        ratios,
        maximizedPaneId: validMaximizedPaneId,
      }),
    [layoutPaneIds, paneLayout, ratios, validMaximizedPaneId],
  );

  const layoutSignature = useMemo(
    () =>
      [
        paneLayout,
        validMaximizedPaneId ?? '',
        resolvedTab ?? '',
        isCompactViewport ? 'm' : 'd',
        ratios.autopilotCol.toFixed(3),
        ratios.autopilotRightRow.toFixed(3),
        ratios.split2Col.toFixed(3),
        ratios.split3Cols[0].toFixed(3),
        ratios.split3Cols[1].toFixed(3),
        ratios.gridCol.toFixed(3),
        ratios.gridRow.toFixed(3),
      ].join('|'),
    [paneLayout, validMaximizedPaneId, resolvedTab, isCompactViewport, ratios],
  );

  if (!activeWorkspace) return null;

  const draftWaitMs = activeWorkspace.draftWaitMs ?? DEFAULT_DRAFT_WAIT_MS;
  const runtimeMap = new Map(panes.map((p) => [p.paneId, p]));
  const visiblePaneCount = Object.keys(computedLayout.rects).length;

  const handleStartAll = async () => {
    await Promise.all(
      orderedConfigs.map((c) => {
        const rt = runtimeMap.get(c.id);
        if (!rt || rt.status === 'exited') {
          return paneAction(c.id, 'start');
        }
        return Promise.resolve();
      }),
    );
  };

  const handleStopAll = async () => {
    await Promise.all(
      orderedConfigs.map((c) => {
        const rt = runtimeMap.get(c.id);
        if (rt && rt.status !== 'exited') {
          return paneAction(c.id, 'stop');
        }
        return Promise.resolve();
      }),
    );
  };

  const handleDividerPointerDown = (
    divider: SplitDividerSpec,
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    setDraggingDivider(divider);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // ignore synthetic events without active pointerId
    }
  };

  const handleDividerDoubleClick = (divider: SplitDividerSpec) => {
    setRatios((prev) => {
      const next = resetDividerRatio(prev, divider.id);
      ratiosRef.current = next;
      if (workspaceId) {
        saveWorkspaceSplitRatios(workspaceId, next);
      }
      return next;
    });
  };

  return (
    <div data-testid="panes-view" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Slim h-8 (32px) Sub-Toolbar */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5">
        <div className="flex min-w-0 items-center gap-2 overflow-x-auto">
          {/* Segmented Layout Track */}
          <div className="inline-flex shrink-0 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-rail)] p-0.5">
            {LAYOUT_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const active = !validMaximizedPaneId && paneLayout === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`layout-${opt.id}`}
                  onClick={() => setPaneLayout(opt.id)}
                  title={t(opt.titleKey)}
                  className={`inline-flex h-[20px] items-center gap-1 whitespace-nowrap rounded-[4px] px-2 text-[11px] font-medium transition ${
                    active
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon className="h-3 w-3 shrink-0" />
                  <span className="hidden sm:inline">{t(opt.labelKey)}</span>
                </button>
              );
            })}
          </div>

          {/* Optional Pane Tab Groups Bar (only shown when > 1 tab group) */}
          {showTabBar && (
            <div
              data-testid="pane-tab-bar"
              role="tablist"
              aria-label={t('panes.tabs.ariaLabel')}
              className="flex shrink-0 items-center gap-1 border-l border-[var(--border-subtle)] pl-2"
            >
              {tabGroups.map((group) => {
                const isActiveTab = resolvedTab === group.name && !validMaximizedPaneId;
                const statuses = group.paneIds.map(
                  (id) => runtimeMap.get(id)?.status ?? 'exited',
                );
                const hasWorking = statuses.includes('working');
                const hasBlocked = statuses.includes('blocked');
                const hasWaiting = statuses.includes('waiting_input');
                const hasRunning = statuses.some((st) => st !== 'exited');
                const dotClass = hasBlocked
                  ? 'bg-rose-500 animate-pulse'
                  : hasWaiting
                    ? 'bg-amber-500 animate-pulse'
                    : hasWorking
                      ? 'bg-emerald-500 status-pulse-working'
                      : hasRunning
                        ? 'bg-emerald-500/70'
                        : 'border border-zinc-400 dark:border-zinc-500 bg-transparent';
                const tabDisplayName =
                  group.name === DEFAULT_PANE_TAB ? t('panes.tabs.default') : group.name;

                return (
                  <button
                    key={group.name}
                    type="button"
                    role="tab"
                    aria-selected={isActiveTab}
                    data-testid={`pane-tab-${group.name}`}
                    onClick={() => {
                      setActivePaneTab?.(group.name);
                      if (
                        validMaximizedPaneId &&
                        !group.paneIds.includes(validMaximizedPaneId)
                      ) {
                        toggleMaximizePane(validMaximizedPaneId);
                      }
                    }}
                    className={`inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-[11px] font-medium transition ${
                      isActiveTab
                        ? 'border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs'
                        : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
                    <span>{tabDisplayName}</span>
                    <span className="font-mono-code tabular-nums text-[10px] text-[var(--text-muted)]">
                      {group.paneIds.length}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {validMaximizedPaneId && (
            <button
              type="button"
              data-testid="exit-pane-maximize"
              onClick={() => toggleMaximizePane(validMaximizedPaneId)}
              className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 text-[11px] font-medium text-[var(--accent-fg)] transition hover:brightness-110"
            >
              <Minimize2 className="h-3 w-3" />
              <span>{t('panes.exitFocus')}</span>
            </button>
          )}
        </div>

        {/* Right Utility Cluster: Borderless Font Stepper + Ghost Lifecycle & Squad Actions */}
        <div className="flex shrink-0 items-center gap-1">
          <div
            data-testid="terminal-font-controls"
            className="inline-flex items-center gap-0.5 text-[var(--text-muted)]"
          >
            <button
              type="button"
              data-testid="terminal-font-decrease"
              disabled={terminalFontSize <= 10}
              onClick={() => adjustTerminalFontSize?.(-1)}
              className="inline-flex h-6 w-5 items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35"
              title={t('panes.font.decreaseTitle')}
            >
              <Minus className="h-3 w-3" />
            </button>
            <button
              type="button"
              data-testid="terminal-font-reset"
              onClick={() => resetTerminalFontSize?.()}
              className="font-mono-code tabular-nums inline-flex h-6 items-center rounded px-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title={t('panes.font.resetTitle')}
            >
              {terminalFontSize}px
            </button>
            <button
              type="button"
              data-testid="terminal-font-increase"
              disabled={terminalFontSize >= 22}
              onClick={() => adjustTerminalFontSize?.(1)}
              className="inline-flex h-6 w-5 items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35"
              title={t('panes.font.increaseTitle')}
            >
              <Plus className="h-3 w-3" />
            </button>
          </div>

          <span className="mx-0.5 h-3.5 w-px bg-[var(--border-subtle)]" aria-hidden="true" />

          <button
            type="button"
            data-testid="start-all-panes"
            onClick={() => void handleStartAll()}
            title={t('panes.startAll')}
            className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded px-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--accent-soft)] hover:text-[var(--accent-fg)]"
          >
            <Play className="h-3 w-3" />
            <span className="hidden md:inline">{t('panes.startAll')}</span>
          </button>
          <button
            type="button"
            data-testid="stop-all-panes"
            onClick={() => void handleStopAll()}
            title={t('panes.stopAll')}
            className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded px-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-rose-500/10 hover:text-rose-500"
          >
            <Square className="h-3 w-3" />
            <span className="hidden md:inline">{t('panes.stopAll')}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveView('settings')}
            title={t('panes.manageSquadTitle')}
            className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded px-1.5 text-[11px] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Plus className="h-3 w-3" />
            <span className="hidden sm:inline">{t('panes.squad')}</span>
          </button>
        </div>
      </div>

      {/* Live Terminal Panes Area — SINGLE FLAT CONTAINER (Zero-Unmount Persistent React Tree) */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-1.5">
        {orderedConfigs.length === 0 ? (
          <div className="m-1 flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--border-strong)] p-8 text-center">
            <p className="text-sm font-medium text-[var(--text-primary)]">
              {t('panes.empty.title')}
            </p>
            <p className="text-xs text-[var(--text-muted)]">
              {t('panes.empty.description')}
            </p>
            <button
              type="button"
              onClick={() => setActiveView('settings')}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white transition hover:brightness-110"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t('panes.empty.configureSquad')}</span>
            </button>
          </div>
        ) : (
          <div
            ref={stageRef}
            data-testid="panes-stage"
            className={`${
              isCompactViewport
                ? 'flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto overflow-x-hidden'
                : 'relative min-h-0 flex-1 overflow-hidden'
            } ${draggingDividerId ? 'select-none' : ''}`}
          >
            {/* Flat list: EVERY workspace pane stays mounted at the exact same parent & depth */}
            {orderedConfigs.map((cfg) => {
              const rect = computedLayout.rects[cfg.id];
              const paneVisible = isVisible && Boolean(rect);
              const isSingleOrMax = Boolean(validMaximizedPaneId) || visiblePaneCount <= 1;

              return (
                <div
                  key={cfg.id}
                  data-testid={`pane-slot-${cfg.id}`}
                  className={
                    !rect
                      ? 'hidden'
                      : isCompactViewport
                        ? isSingleOrMax
                          ? 'flex min-h-0 w-full flex-1 flex-col'
                          : 'flex w-full shrink-0 flex-col'
                        : `absolute box-border flex flex-col p-[3px] ${
                            draggingDividerId ? 'pointer-events-none' : ''
                          }`
                  }
                  style={
                    !rect
                      ? undefined
                      : isCompactViewport
                        ? isSingleOrMax
                          ? undefined
                          : { height: '320px', minHeight: '280px' }
                        : {
                            left: `${rect.left}%`,
                            top: `${rect.top}%`,
                            width: `${rect.width}%`,
                            height: `${rect.height}%`,
                          }
                  }
                >
                  <PaneCard
                    config={cfg}
                    runtime={runtimeMap.get(cfg.id)}
                    workspaceRepoPath={activeWorkspace.repoPath}
                    draftWaitMs={draftWaitMs}
                    isFocused={focusedPaneId === cfg.id}
                    isMaximized={validMaximizedPaneId === cfg.id}
                    isPaneVisible={paneVisible}
                    layoutKey={layoutSignature}
                    onFocus={() => focusPane(cfg.id, false)}
                    onQuickSend={() => setQuickSendTargetPaneId(cfg.id)}
                  />
                </div>
              );
            })}

            {/* Draggable Split Dividers (desktop/tablet only, sibling slot after panes list) */}
            {!isCompactViewport &&
              computedLayout.dividers.map((divider) => {
                const isVertical = divider.orientation === 'vertical';
                const isDragging = draggingDividerId === divider.id;
                const horizontalInsetPx = !isVertical && divider.left > 0 ? 6 : 0;
                const zClass = isDragging ? 'z-30' : isVertical ? 'z-20' : 'z-10';
                return (
                  <div
                    key={divider.id}
                    data-testid={`split-divider-${divider.id}`}
                    role="separator"
                    aria-orientation={divider.orientation}
                    title={t('panes.divider.resizeTitle')}
                    onPointerDown={(e) => handleDividerPointerDown(divider, e)}
                    onDoubleClick={() => handleDividerDoubleClick(divider)}
                    className={`group/divider absolute ${zClass} flex items-center justify-center touch-none ${
                      isVertical
                        ? '-translate-x-1/2 w-2.5 cursor-col-resize py-2'
                        : '-translate-y-1/2 h-2.5 cursor-row-resize px-2'
                    }`}
                    style={
                      isVertical
                        ? {
                            left: `${divider.left}%`,
                            top: `${divider.top}%`,
                            height: `${divider.height ?? 100}%`,
                          }
                        : {
                            left:
                              horizontalInsetPx > 0
                                ? `calc(${divider.left}% + ${horizontalInsetPx}px)`
                                : `${divider.left}%`,
                            top: `${divider.top}%`,
                            width:
                              horizontalInsetPx > 0
                                ? `calc(${divider.width ?? 100}% - ${horizontalInsetPx}px)`
                                : `${divider.width ?? 100}%`,
                          }
                    }
                  >
                    <span
                      className={`rounded-full transition-colors ${
                        isVertical ? 'h-full w-0.5' : 'h-0.5 w-full'
                      } ${
                        isDragging
                          ? 'bg-[var(--accent)]'
                          : 'bg-transparent group-hover/divider:bg-[var(--border-strong)]'
                      }`}
                    />
                  </div>
                );
              })}
          </div>
        )}
      </div>

      {/* Unified Single-Row Quick Handoff Dock */}
      <QuickHandoffBar />
    </div>
  );
}
