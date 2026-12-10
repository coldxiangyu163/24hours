import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Plus } from 'lucide-react';
import { DEFAULT_DRAFT_WAIT_MS } from '@24hours/shared';
import { useI18n } from '../../i18n';
import {
  DEFAULT_TERMINAL_LINE_HEIGHT,
  selectWorkspaceConfig,
  selectWorkspacePanes,
  selectWorkspaceViewField,
  useAppStore,
} from '../../store/appStore';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { DEFAULT_UI_FONT_SIZE } from '../../utils/uiFontSize';
import { ChangesCompanionDrawer } from './ChangesCompanionDrawer';
import { hasPaneStatusDetail, PaneCard } from './PaneCard';
import { QuickHandoffBar } from './QuickHandoffBar';
import {
  COMPANION_OVERLAY_QUERY,
  DIVIDER_KEYBOARD_LARGE_STEP,
  DIVIDER_KEYBOARD_STEP,
  buildWorkspaceTabs,
  cloneDefaultSplitRatios,
  computePaneLayout,
  computeVisibleTabPaneIds,
  getDividerRatioBounds,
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
  type PaneRect,
  type SplitDividerSpec,
} from './splitLayout';

export interface PanesViewProps {
  workspaceId?: string;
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

export function PanesView({ workspaceId: propWorkspaceId, isVisible = true }: PanesViewProps) {
  const { t } = useI18n();
  const activeWorkspace = useAppStore((s) => selectWorkspaceConfig(s, propWorkspaceId));
  const panes = useAppStore((s) => selectWorkspacePanes(s, propWorkspaceId));
  const paneLayout = useAppStore((s) => s.paneLayout);
  const focusedPaneId = useAppStore((s) =>
    selectWorkspaceViewField(s, 'focusedPaneId', propWorkspaceId),
  );
  const maximizedPaneId = useAppStore((s) =>
    selectWorkspaceViewField(s, 'maximizedPaneId', propWorkspaceId),
  );
  const activeWorkspaceTabId = useAppStore((s) =>
    selectWorkspaceViewField(s, 'activeWorkspaceTabId', propWorkspaceId),
  );
  const splitComparePaneId = useAppStore((s) =>
    selectWorkspaceViewField(s, 'splitComparePaneId', propWorkspaceId),
  );
  const changesDrawerOpen = useAppStore((s) =>
    selectWorkspaceViewField(s, 'changesDrawerOpen', propWorkspaceId),
  );
  const sidebarResizing = useAppStore((s) => s.sidebarResizing);
  const companionDrawerResizing = useAppStore((s) => s.companionDrawerResizing);
  const workspaceTabOrder = useAppStore((s) => s.workspaceTabOrder);
  const focusPane = useAppStore((s) => s.focusPane);
  const setSplitComparePaneId = useAppStore((s) => s.setSplitComparePaneId);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const uiFontSize = useAppStore((s) => s.uiFontSize);
  const terminalFontSize = useAppStore((s) => s.terminalFontSize ?? DEFAULT_UI_FONT_SIZE);
  const terminalLineHeight = useAppStore((s) => s.terminalLineHeight ?? DEFAULT_TERMINAL_LINE_HEIGHT);

  const isCompactViewport = useViewportMatch('(max-width: 639px)');
  const isDrawerOverlay = useViewportMatch(COMPANION_OVERLAY_QUERY);
  const stageViewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageHeight, setStageHeight] = useState(0);

  const workspaceId = propWorkspaceId ?? activeWorkspace?.id ?? '';
  const lastRectsRef = useRef<Record<string, PaneRect>>({});
  const lastCompactMultiRef = useRef<Record<string, boolean>>({});
  const lastRectsWorkspaceRef = useRef<string>(workspaceId);
  if (lastRectsWorkspaceRef.current !== workspaceId) {
    lastRectsWorkspaceRef.current = workspaceId;
    lastRectsRef.current = {};
    lastCompactMultiRef.current = {};
  }
  const [ratios, setRatios] = useState<LayoutSplitRatios>(() =>
    workspaceId ? loadWorkspaceSplitRatios(workspaceId) : cloneDefaultSplitRatios(),
  );
  const ratiosRef = useRef(ratios);
  ratiosRef.current = ratios;

  const [draggingDivider, setDraggingDivider] = useState<SplitDividerSpec | null>(null);
  const draggingDividerId = draggingDivider?.id ?? null;
  const isLayoutDragging = Boolean(draggingDividerId) || sidebarResizing || companionDrawerResizing;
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
    const observer = new ResizeObserver(([entry]) => {
      const nextHeight = entry.contentRect.height;
      if (nextHeight > 0) setStageHeight(nextHeight);
    });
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
  const minimumPaneHeight = getMinimumPaneHeight(uiFontSize, terminalFontSize, terminalLineHeight, hasStatusDetail);
  const verticalMetrics = useMemo(
    () => (stageHeight > 0 ? { stageHeight, minimumPaneHeight } : undefined),
    [stageHeight, minimumPaneHeight],
  );

  const computedLayout = useMemo(
    () =>
      computePaneLayout({
        paneIds: visiblePaneIds,
        layout: effectiveLayout,
        ratios,
        maximizedPaneId: validMaximizedPaneId,
        verticalMetrics,
      }),
    [visiblePaneIds, effectiveLayout, ratios, validMaximizedPaneId, verticalMetrics],
  );
  const fallbackTabGeometry = useMemo(() => {
    const rects: Record<string, PaneRect> = {};
    const compactMulti: Record<string, boolean> = {};
    for (const tab of workspaceTabs) {
      const tabLayout = resolveEffectiveTabLayout(tab.paneIds.length, paneLayout);
      const layout = computePaneLayout({
        paneIds: tab.paneIds,
        layout: tabLayout,
        ratios,
        maximizedPaneId: null,
        verticalMetrics,
      });
      const isMulti = tab.paneIds.length > 1;
      for (const id of tab.paneIds) {
        if (layout.rects[id]) {
          rects[id] = layout.rects[id];
        }
        compactMulti[id] = isMulti;
      }
    }
    return { rects, compactMulti };
  }, [workspaceTabs, paneLayout, ratios, verticalMetrics]);
  const minimumStageHeight = getMinimumStageHeight(computedLayout, minimumPaneHeight);

  const isOverlayDrawerActive = isVisible && changesDrawerOpen && isDrawerOverlay;
  const prevOverlayDrawerActiveRef = useRef(isOverlayDrawerActive);
  const overlayReturnFocusRef = useRef<{
    opener: HTMLElement | null;
    openedFromStage: boolean;
    paneId: string | null;
  } | null>(null);

  // Capture the triggering focus element before React commits `inert` on `stageViewportRef`.
  if (
    isOverlayDrawerActive &&
    !prevOverlayDrawerActiveRef.current &&
    overlayReturnFocusRef.current === null
  ) {
    const activeEl =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const stageViewport = stageViewportRef.current;
    const openedFromStage = Boolean(activeEl && stageViewport?.contains(activeEl));
    overlayReturnFocusRef.current = {
      opener: activeEl,
      openedFromStage,
      paneId: focusedPaneId ?? visiblePaneIds[0] ?? null,
    };
  }

  useEffect(() => {
    const wasActive = prevOverlayDrawerActiveRef.current;
    prevOverlayDrawerActiveRef.current = isOverlayDrawerActive;

    if (isOverlayDrawerActive) return;
    if (!wasActive) {
      overlayReturnFocusRef.current = null;
      return;
    }

    const saved = overlayReturnFocusRef.current;
    overlayReturnFocusRef.current = null;
    if (!isVisible) return;

    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const focusMovedElsewhere =
      activeEl instanceof HTMLElement &&
      activeEl !== document.body &&
      activeEl !== document.documentElement &&
      !stageViewportRef.current?.contains(activeEl);
    if (focusMovedElsewhere) return;

    const focusTerminal = (paneId: string | null): boolean => {
      const stage = stageViewportRef.current;
      if (!stage) return false;
      const preferredId = paneId ?? focusedPaneId ?? visiblePaneIds[0] ?? null;
      const targetId =
        preferredId && visiblePaneIds.includes(preferredId)
          ? preferredId
          : (visiblePaneIds[0] ?? null);
      if (targetId) {
        const slot = stage.querySelector<HTMLElement>(
          `[data-testid="pane-slot-${targetId}"][data-slot-visible="true"]`,
        );
        if (slot && !slot.hasAttribute('inert') && slot.getAttribute('aria-hidden') !== 'true') {
          const xtermInput = slot.querySelector<HTMLTextAreaElement>('textarea.xterm-helper-textarea');
          if (xtermInput) {
            xtermInput.focus({ preventScroll: true });
            return true;
          }
          const terminalHost = slot.querySelector<HTMLElement>(
            `[data-testid="terminal-pane-${targetId}"]`,
          );
          if (terminalHost && terminalHost.tabIndex >= 0) {
            terminalHost.focus({ preventScroll: true });
            return true;
          }
          const slotFallback = slot.querySelector<HTMLElement>(
            'button:not([disabled]), [tabindex]:not([tabindex="-1"])',
          );
          if (slotFallback) {
            slotFallback.focus({ preventScroll: true });
            return true;
          }
        }
      }
      const anyXterm = stage.querySelector<HTMLTextAreaElement>(
        '[data-slot-visible="true"] textarea.xterm-helper-textarea',
      );
      if (anyXterm) {
        anyXterm.focus({ preventScroll: true });
        return true;
      }
      return false;
    };

    if (!saved || saved.openedFromStage) {
      focusTerminal(focusedPaneId ?? saved?.paneId ?? null);
      return;
    }

    const opener = saved.opener;
    if (
      opener &&
      opener !== document.body &&
      opener !== document.documentElement &&
      opener.isConnected &&
      !opener.closest('[inert], [hidden], [aria-hidden="true"]') &&
      opener.checkVisibility?.({ visibilityProperty: true }) !== false &&
      !('disabled' in opener && Boolean((opener as HTMLButtonElement).disabled))
    ) {
      opener.focus({ preventScroll: true });
      return;
    }

    focusTerminal(focusedPaneId ?? saved.paneId);
  }, [isOverlayDrawerActive, isVisible, focusedPaneId, visiblePaneIds]);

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
  const activePaneIdSet = new Set(allPaneIds);
  for (const id of Object.keys(lastRectsRef.current)) {
    if (!activePaneIdSet.has(id)) {
      delete lastRectsRef.current[id];
      delete lastCompactMultiRef.current[id];
    }
  }
  for (const [id, rect] of Object.entries(computedLayout.rects)) {
    lastRectsRef.current[id] = rect;
    lastCompactMultiRef.current[id] = isMultiPaneVisible;
  }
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

  const commitDividerRatios = (updater: (prev: LayoutSplitRatios) => LayoutSplitRatios) => {
    setRatios((prev) => {
      const next = updater(prev);
      ratiosRef.current = next;
      if (workspaceId) {
        saveWorkspaceSplitRatios(workspaceId, next);
      }
      return next;
    });
    setLayoutCommitSeq((seq) => seq + 1);
    setCommittedResizeSeq((seq) => seq + 1);
  };

  const handleDividerDoubleClick = (divider: SplitDividerSpec) => {
    commitDividerRatios((prev) => resetDividerRatio(prev, divider.id));
  };

  const handleDividerKeyDown = (
    divider: SplitDividerSpec,
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    if (isImeComposingEvent(event.nativeEvent) || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }

    if (event.key === '0' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      commitDividerRatios((prev) => resetDividerRatio(prev, divider.id));
      return;
    }

    const isVertical = divider.orientation === 'vertical';
    const step = event.shiftKey ? DIVIDER_KEYBOARD_LARGE_STEP : DIVIDER_KEYBOARD_STEP;
    let delta = 0;
    if (isVertical) {
      if (event.key === 'ArrowLeft') delta = -step;
      else if (event.key === 'ArrowRight') delta = step;
    } else {
      if (event.key === 'ArrowUp') delta = -step;
      else if (event.key === 'ArrowDown') delta = step;
    }
    if (delta === 0) return;

    event.preventDefault();
    event.stopPropagation();
    const measuredStageHeight = stageRef.current?.getBoundingClientRect().height || stageHeight;
    const rowMetrics =
      !isVertical && measuredStageHeight > 0
        ? { stageHeight: measuredStageHeight, minimumPaneHeight }
        : undefined;
    commitDividerRatios((prev) =>
      updateDividerRatio(prev, divider.id, divider.ratio + delta, rowMetrics),
    );
  };

  return (
    <div
      data-testid="panes-view"
      data-workspace-id={workspaceId}
      data-stage-visible={isVisible ? 'true' : 'false'}
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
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
                ? 'relative isolate flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overflow-x-hidden'
                : 'relative isolate min-h-0 flex-1 overflow-hidden'
            } ${isLayoutDragging ? 'select-none' : ''}`}
            style={isCompactViewport ? undefined : { minHeight: minimumStageHeight }}
          >
            {/* Flat list: EVERY workspace pane stays mounted at the exact same parent & depth */}
            {orderedConfigs.map((cfg) => {
              const visibleRect = computedLayout.rects[cfg.id];
              const isSlotVisible = Boolean(visibleRect);
              const paneVisible = isVisible && isSlotVisible;
              const isSingleOrMax = Boolean(validMaximizedPaneId) || visiblePaneCount <= 1;
              const isCompareCompanion =
                Boolean(splitComparePaneId) &&
                splitComparePaneId === cfg.id &&
                activeTab?.paneIds.length === 1;
              const preservedRect =
                visibleRect ??
                lastRectsRef.current[cfg.id] ??
                fallbackTabGeometry.rects[cfg.id] ?? { left: 0, top: 0, width: 100, height: 100 };
              const preservedCompactMulti =
                lastCompactMultiRef.current[cfg.id] ??
                fallbackTabGeometry.compactMulti[cfg.id] ??
                false;

              return (
                <div
                  key={cfg.id}
                  data-testid={`pane-slot-${cfg.id}`}
                  data-slot-visible={isSlotVisible ? 'true' : 'false'}
                  inert={!isSlotVisible}
                  aria-hidden={!isSlotVisible ? true : undefined}
                  className={
                    isCompactViewport
                      ? isSlotVisible
                        ? isSingleOrMax
                          ? 'relative z-0 flex min-h-0 w-full flex-1 flex-col'
                          : 'relative z-0 flex w-full shrink-0 flex-col'
                        : 'absolute box-border flex flex-col'
                      : `absolute box-border flex flex-col ${isSlotVisible ? 'z-0' : ''} ${
                          isFlushSinglePane ? 'p-0' : 'p-0.5'
                        } ${isSlotVisible && isLayoutDragging ? 'pointer-events-none' : ''}`.trim()
                  }
                  style={
                    isCompactViewport
                      ? isSlotVisible
                        ? isSingleOrMax
                          ? { minHeight: minimumPaneHeight }
                          : { height: '320px', minHeight: '280px' }
                        : {
                            left: 0,
                            top: 0,
                            width: '100%',
                            height: preservedCompactMulti ? 'min(320px, 100%)' : '100%',
                            visibility: 'hidden',
                            pointerEvents: 'none',
                            zIndex: -1,
                          }
                      : {
                          left: `${preservedRect.left}%`,
                          top: `${preservedRect.top}%`,
                          width: `${preservedRect.width}%`,
                          height: `${preservedRect.height}%`,
                          ...(!isSlotVisible
                            ? {
                                visibility: 'hidden' as const,
                                pointerEvents: 'none' as const,
                                zIndex: -1,
                              }
                            : {}),
                        }
                  }
                >
                  <PaneCard
                    config={cfg}
                    workspaceId={workspaceId}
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
                    isLayoutDragging={isLayoutDragging}
                    onFocus={() => {
                      if (isVisible) focusPane(cfg.id, false);
                    }}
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
                const bounds = getDividerRatioBounds(
                  ratios,
                  divider.id,
                  isVertical ? undefined : verticalMetrics,
                );
                const firstPct = Math.round(divider.ratio * 100);
                const secondPct = Math.max(0, 100 - firstPct);
                const minPct = Math.round(bounds.min * 100);
                const maxPct = Math.round(bounds.max * 100);
                const dividerLabel = isVertical
                  ? t('panes.divider.verticalAriaLabel')
                  : t('panes.divider.horizontalAriaLabel');
                const dividerValueText = isVertical
                  ? t('panes.divider.verticalValueText', { first: firstPct, second: secondPct })
                  : t('panes.divider.horizontalValueText', { first: firstPct, second: secondPct });
                return (
                  <div
                    key={divider.id}
                    data-testid={`split-divider-${divider.id}`}
                    role="separator"
                    tabIndex={0}
                    aria-orientation={divider.orientation}
                    aria-label={dividerLabel}
                    aria-valuemin={minPct}
                    aria-valuemax={maxPct}
                    aria-valuenow={firstPct}
                    aria-valuetext={dividerValueText}
                    title={t('panes.divider.resizeTitle')}
                    onPointerDown={(e) => handleDividerPointerDown(divider, e)}
                    onDoubleClick={() => handleDividerDoubleClick(divider)}
                    onKeyDown={(e) => handleDividerKeyDown(divider, e)}
                    className={`group/divider absolute ${zClass} flex touch-none items-center justify-center focus-visible:outline-none ${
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
                          : 'bg-transparent group-hover/divider:bg-[var(--border-strong)] group-focus-visible/divider:bg-[var(--accent)] group-focus-visible/divider:ring-2 group-focus-visible/divider:ring-[var(--accent)]/35'
                      }`}
                    />
                  </div>
                );
              })}
          </div>
        )}
      </div>
      {changesDrawerOpen && (
        <ChangesCompanionDrawer
          key={workspaceId}
          workspaceId={workspaceId}
          isViewVisible={isVisible}
        />
      )}
      </div>

      {/* 28px Context Status Bar + Focus-Synced On-Demand Command Dock */}
      <QuickHandoffBar workspaceId={workspaceId} isViewVisible={isVisible} />
    </div>
  );
}
