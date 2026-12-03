import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Plus } from 'lucide-react';
import { DEFAULT_DRAFT_WAIT_MS } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { DEFAULT_TERMINAL_FONT_SIZE, useAppStore } from '../../store/appStore';
import { ChangesCompanionDrawer } from './ChangesCompanionDrawer';
import { hasPaneStatusDetail, PaneCard } from './PaneCard';
import { QuickHandoffBar } from './QuickHandoffBar';
import {
  COMPANION_OVERLAY_QUERY,
  buildWorkspaceTabs,
  cloneDefaultSplitRatios,
  computePaneLayout,
  computeVisibleTabPaneIds,
  getMinimumPaneHeight,
  getMinimumStageHeight,
  loadWorkspaceSplitRatios,
  loadWorkspaceTabOrder,
  resetDividerRatio,
  resolveActiveWorkspaceTab,
  resolveEffectiveTabLayout,
  saveWorkspaceSplitRatios,
  updateDividerRatio,
  type LayoutSplitRatios,
  type SplitDividerSpec,
} from './splitLayout';

export interface PanesViewProps {
  isVisible?: boolean;
}

function useViewportMatch(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== 'undefined' && (window.matchMedia?.(query).matches ?? false),
  );

  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return;
    const onChange = () => setMatches(media.matches);
    onChange();
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);

  return matches;
}

export function PanesView({ isVisible = true }: PanesViewProps) {
  const { t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const panes = useAppStore((s) => s.panes);
  const paneLayout = useAppStore((s) => s.paneLayout);
  const focusedPaneId = useAppStore((s) => s.focusedPaneId);
  const maximizedPaneId = useAppStore((s) => s.maximizedPaneId);
  const activeWorkspaceTabId = useAppStore((s) => s.activeWorkspaceTabId);
  const splitComparePaneId = useAppStore((s) => s.splitComparePaneId);
  const changesDrawerOpen = useAppStore((s) => s.changesDrawerOpen);
  const workspaceTabOrder = useAppStore((s) => s.workspaceTabOrder);
  const focusPane = useAppStore((s) => s.focusPane);
  const setSplitComparePaneId = useAppStore((s) => s.setSplitComparePaneId);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const uiFontSize = useAppStore((s) => s.uiFontSize);
  const terminalFontSize = useAppStore((s) => s.terminalFontSize ?? DEFAULT_TERMINAL_FONT_SIZE);

  const isCompactViewport = useViewportMatch('(max-width: 639px)');
  const isDrawerOverlay = useViewportMatch(COMPANION_OVERLAY_QUERY);
  const stageViewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageHeight, setStageHeight] = useState(0);

  const workspaceId = activeWorkspace?.id ?? '';
  const [ratios, setRatios] = useState<LayoutSplitRatios>(() =>
    workspaceId ? loadWorkspaceSplitRatios(workspaceId) : cloneDefaultSplitRatios(),
  );
  const ratiosRef = useRef(ratios);
  ratiosRef.current = ratios;

  const [draggingDivider, setDraggingDivider] = useState<SplitDividerSpec | null>(null);
  const draggingDividerId = draggingDivider?.id ?? null;
  const [layoutCommitSeq, setLayoutCommitSeq] = useState(0);
  const [committedResizeSeq, setCommittedResizeSeq] = useState(0);

  // Load persisted split ratios whenever switching workspace
  useEffect(() => {
    setRatios(workspaceId ? loadWorkspaceSplitRatios(workspaceId) : cloneDefaultSplitRatios());
  }, [workspaceId]);

  const orderedConfigs = useMemo(() => {
    if (!activeWorkspace) return [];
    return activeWorkspace.panes.slice().sort((a, b) => a.order - b.order);
  }, [activeWorkspace]);
  const hasStage = orderedConfigs.length > 0;

  useLayoutEffect(() => {
    const viewport = stageViewportRef.current;
    if (!hasStage || !viewport) return;

    const { paddingTop, paddingBottom } = window.getComputedStyle(viewport);
    const padding = (parseFloat(paddingTop) || 0) + (parseFloat(paddingBottom) || 0);
    setStageHeight(Math.max(0, viewport.getBoundingClientRect().height - padding));

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setStageHeight(entry.contentRect.height));
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [hasStage]);

  const allPaneIds = useMemo(() => orderedConfigs.map((c) => c.id), [orderedConfigs]);

  const tabOrder = useMemo(() => {
    if (!workspaceId) return [];
    return workspaceTabOrder[workspaceId] ?? loadWorkspaceTabOrder(workspaceId);
  }, [workspaceId, workspaceTabOrder]);

  const workspaceTabs = useMemo(
    () => buildWorkspaceTabs(orderedConfigs, tabOrder),
    [orderedConfigs, tabOrder],
  );

  const activeTab = useMemo(
    () => resolveActiveWorkspaceTab(workspaceTabs, activeWorkspaceTabId, focusedPaneId),
    [workspaceTabs, activeWorkspaceTabId, focusedPaneId],
  );

  const validMaximizedPaneId = useMemo(() => {
    if (!maximizedPaneId) return null;
    return orderedConfigs.some((c) => c.id === maximizedPaneId) ? maximizedPaneId : null;
  }, [maximizedPaneId, orderedConfigs]);

  const visiblePaneIds = useMemo(
    () =>
      computeVisibleTabPaneIds({
        activeTab,
        splitComparePaneId,
        maximizedPaneId: validMaximizedPaneId,
        allPaneIds,
      }),
    [activeTab, splitComparePaneId, validMaximizedPaneId, allPaneIds],
  );

  const effectiveLayout = useMemo(
    () => resolveEffectiveTabLayout(visiblePaneIds.length, paneLayout),
    [visiblePaneIds.length, paneLayout],
  );

  const runtimeMap = useMemo(() => new Map(panes.map((p) => [p.paneId, p])), [panes]);
  const hasStatusDetail = visiblePaneIds.some((paneId) => hasPaneStatusDetail(runtimeMap.get(paneId)));
  const minimumPaneHeight = getMinimumPaneHeight(uiFontSize, terminalFontSize, hasStatusDetail);

  const computedLayout = useMemo(
    () =>
      computePaneLayout({
        paneIds: visiblePaneIds,
        layout: effectiveLayout,
        ratios,
        maximizedPaneId: validMaximizedPaneId,
        verticalMetrics: { stageHeight, minimumPaneHeight },
      }),
    [visiblePaneIds, effectiveLayout, ratios, validMaximizedPaneId, stageHeight, minimumPaneHeight],
  );
  const minimumStageHeight = getMinimumStageHeight(computedLayout, minimumPaneHeight);

  // Global window pointer listeners during active split drag so fast drags never drop.
  useEffect(() => {
    if (!draggingDivider) return;

    const isRowDivider = draggingDivider.orientation === 'horizontal';
    const prevCursor = document.body.style.cursor;
    document.body.style.cursor = isRowDivider ? 'row-resize' : 'col-resize';

    const onPointerMove = (event: PointerEvent) => {
      const stage = stageRef.current;
      if (!stage) return;
      const bounds = stage.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const rawFraction = isRowDivider
        ? (event.clientY - bounds.top) / bounds.height
        : (event.clientX - bounds.left) / bounds.width;
      const verticalMetrics = isRowDivider
        ? { stageHeight: bounds.height, minimumPaneHeight }
        : undefined;

      setRatios((prev) => {
        const next = updateDividerRatio(prev, draggingDivider.id, rawFraction, verticalMetrics);
        ratiosRef.current = next;
        return next;
      });
    };

    const onPointerEnd = (event: PointerEvent) => {
      setDraggingDivider(null);
      if (workspaceId) {
        saveWorkspaceSplitRatios(workspaceId, ratiosRef.current);
      }
      setLayoutCommitSeq((seq) => seq + 1);
      if (event.type === 'pointerup') {
        setCommittedResizeSeq((seq) => seq + 1);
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
  }, [draggingDivider, minimumPaneHeight, workspaceId]);

  // Keep live drag `ratios` out of layoutSignature so pointermove only updates CSS geometry
  // and commits a single fit/resize after pointerup/pointercancel (no SIGWINCH storm).
  const layoutSignature = useMemo(
    () =>
      [
        activeTab?.id ?? '',
        splitComparePaneId ?? '',
        changesDrawerOpen ? 'chg' : '',
        effectiveLayout,
        validMaximizedPaneId ?? '',
        isCompactViewport ? 'm' : 'd',
        minimumPaneHeight,
        layoutCommitSeq,
        committedResizeSeq,
      ].join('|'),
    [
      activeTab,
      splitComparePaneId,
      changesDrawerOpen,
      effectiveLayout,
      validMaximizedPaneId,
      isCompactViewport,
      minimumPaneHeight,
      layoutCommitSeq,
      committedResizeSeq,
    ],
  );

  if (!activeWorkspace) return null;

  const draftWaitMs = activeWorkspace.draftWaitMs ?? DEFAULT_DRAFT_WAIT_MS;
  const visiblePaneCount = Object.keys(computedLayout.rects).length;
  const isMultiPaneVisible = visiblePaneCount > 1;
  const isFlushSinglePane = !isCompactViewport && !isMultiPaneVisible && hasStage;
  const tabHasMultiplePanes =
    Boolean(activeTab && activeTab.paneIds.length > 1) ||
    Boolean(activeTab && activeTab.paneIds.length === 1 && splitComparePaneId);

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
    setCommittedResizeSeq((seq) => seq + 1);
  };

  return (
    <div data-testid="panes-view" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="relative isolate flex min-h-0 flex-1 flex-row overflow-hidden">
      <div
        ref={stageViewportRef}
        inert={changesDrawerOpen && isDrawerOverlay}
        className={`flex min-h-0 min-w-0 flex-1 flex-col ${
          isFlushSinglePane ? 'p-0' : 'p-1'
        } ${
          isCompactViewport || !hasStage ? 'overflow-hidden' : 'overflow-y-auto overflow-x-hidden'
        }`}
      >
        {!hasStage ? (
          <div className="m-1 flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--border-strong)] p-8 text-center">
            <p className="text-sm font-medium text-[var(--text-primary)]">
              {t('panes.empty.title')}
            </p>
            <p className="text-xs text-[var(--text-muted)]">
              {t('panes.empty.description')}
            </p>
            <button
              type="button"
              onClick={() => {
                setSettingsTab('squad');
                setActiveView('settings');
              }}
              className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white transition hover:brightness-110"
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
                ? 'flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overflow-x-hidden'
                : 'relative min-h-0 flex-1 overflow-hidden'
            } ${draggingDividerId ? 'select-none' : ''}`}
            style={isCompactViewport ? undefined : { minHeight: minimumStageHeight }}
          >
            {/* Flat list: EVERY workspace pane stays mounted at the exact same parent & depth */}
            {orderedConfigs.map((cfg) => {
              const rect = computedLayout.rects[cfg.id];
              const paneVisible = isVisible && Boolean(rect);
              const isSingleOrMax = Boolean(validMaximizedPaneId) || visiblePaneCount <= 1;
              const isCompareCompanion =
                Boolean(splitComparePaneId) &&
                splitComparePaneId === cfg.id &&
                activeTab?.paneIds.length === 1;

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
                        : `absolute box-border flex flex-col ${isFlushSinglePane ? 'p-0' : 'p-0.5'} ${
                            draggingDividerId ? 'pointer-events-none' : ''
                          }`
                  }
                  style={
                    !rect
                      ? undefined
                      : isCompactViewport
                        ? isSingleOrMax
                          ? { minHeight: minimumPaneHeight }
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
                    showFocusAccent={isMultiPaneVisible}
                    flush={isFlushSinglePane}
                    canZoom={tabHasMultiplePanes}
                    isCompareCompanion={isCompareCompanion}
                    onCloseCompare={
                      isCompareCompanion ? () => setSplitComparePaneId(null) : undefined
                    }
                    isPaneVisible={paneVisible}
                    layoutKey={layoutSignature}
                    committedResizeSeq={committedResizeSeq}
                    isLayoutDragging={Boolean(draggingDividerId)}
                    onFocus={() => focusPane(cfg.id, false)}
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
                    className={`group/divider absolute ${zClass} flex touch-none items-center justify-center ${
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
      {changesDrawerOpen && <ChangesCompanionDrawer key={workspaceId} />}
      </div>

      {/* 28px Context Status Bar + Focus-Synced On-Demand Command Dock */}
      <QuickHandoffBar />
    </div>
  );
}
