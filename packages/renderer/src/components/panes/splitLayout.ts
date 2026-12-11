import { MIN_PTY_DIMENSION } from '@24hours/shared';
import type { PaneLayoutMode } from '../../store/appStore';
import { UI_DESIGN_FONT_SIZE } from '../../utils/uiFontSize';

export const DEFAULT_PANE_TAB = 'Default' as const;
export const COMPANION_OVERLAY_QUERY = '(width < 80rem)';
export const MIN_SPLIT_RATIO = 0.2;
export const MAX_SPLIT_RATIO = 0.8;
export const MIN_TRIPLE_COL_GAP = 0.2;
export const DIVIDER_KEYBOARD_STEP = 0.05;
export const DIVIDER_KEYBOARD_LARGE_STEP = 0.1;
export const SPLIT_RATIOS_STORAGE_KEY = '24hours:splitRatios';
export const WORKSPACE_TAB_ORDER_STORAGE_KEY = '24hours:workspaceTabOrder';
export const PANE_HEADER_HEIGHT_REM = 1.875;
export const PANE_STATUS_DETAIL_HEIGHT_REM = 1.5;

export type SplitDividerId =
  | 'autopilot-col'
  | 'autopilot-right-row'
  | 'split2-col'
  | 'split3-col-1'
  | 'split3-col-2'
  | 'grid-col'
  | 'grid-row';

export interface LayoutSplitRatios {
  /** Left primary column fraction in `autopilot` layout (0.2..0.8). */
  autopilotCol: number;
  /** Top-right pane height fraction in 3-pane `autopilot` layout (0.2..0.8). */
  autopilotRightRow: number;
  /** Left column fraction in `split2` layout (0.2..0.8). */
  split2Col: number;
  /** Cumulative column divider fractions `[col1End, col2End]` in `split3` (each segment >= 0.2). */
  split3Cols: [number, number];
  /** Left column fraction in 2-column `grid` layout (0.2..0.8). */
  gridCol: number;
  /** Top row height fraction in 2-row `grid` / multi-row layouts (0.2..0.8). */
  gridRow: number;
}

export const DEFAULT_SPLIT_RATIOS: Readonly<LayoutSplitRatios> = Object.freeze({
  autopilotCol: 0.58,
  autopilotRightRow: 0.5,
  split2Col: 0.5,
  split3Cols: [1 / 3, 2 / 3] as [number, number],
  gridCol: 0.5,
  gridRow: 0.5,
});

export interface PaneRect {
  /** Percentage from left edge (0..100). */
  left: number;
  /** Percentage from top edge (0..100). */
  top: number;
  /** Percentage width (0..100). */
  width: number;
  /** Percentage height (0..100). */
  height: number;
}

export interface SplitDividerSpec {
  id: SplitDividerId;
  orientation: 'vertical' | 'horizontal';
  /** Percentage X anchor (vertical: divider x-position; horizontal: segment start x). */
  left: number;
  /** Percentage Y anchor (horizontal: divider y-position; vertical: segment start y). */
  top: number;
  /** Percentage width (defined for horizontal dividers). */
  width?: number;
  /** Percentage height (defined for vertical dividers). */
  height?: number;
  /** Current normalized ratio (0..1). */
  ratio: number;
}

export interface VerticalSplitMetrics {
  stageHeight: number;
  minimumPaneHeight: number;
}

export interface ComputePaneLayoutParams {
  paneIds: readonly string[];
  layout: PaneLayoutMode;
  ratios: LayoutSplitRatios;
  maximizedPaneId?: string | null;
  verticalMetrics?: VerticalSplitMetrics;
}

export interface ComputedPaneLayout {
  rects: Record<string, PaneRect>;
  dividers: SplitDividerSpec[];
}

export interface PaneTabGroup<T extends { id: string; tab?: string } = { id: string; tab?: string }> {
  name: string;
  panes: T[];
  paneIds: string[];
}

export interface WorkspaceTabSpec {
  /** Stable identifier: `pane:<paneId>` for single-pane focus tabs, `group:<name>` for grouped split tabs. */
  id: string;
  label: string;
  kind: 'pane' | 'group';
  groupName?: string;
  paneIds: string[];
}

export function cloneDefaultSplitRatios(): LayoutSplitRatios {
  return {
    autopilotCol: DEFAULT_SPLIT_RATIOS.autopilotCol,
    autopilotRightRow: DEFAULT_SPLIT_RATIOS.autopilotRightRow,
    split2Col: DEFAULT_SPLIT_RATIOS.split2Col,
    split3Cols: [DEFAULT_SPLIT_RATIOS.split3Cols[0], DEFAULT_SPLIT_RATIOS.split3Cols[1]],
    gridCol: DEFAULT_SPLIT_RATIOS.gridCol,
    gridRow: DEFAULT_SPLIT_RATIOS.gridRow,
  };
}

export function clampRatio(
  value: number,
  min: number = MIN_SPLIT_RATIO,
  max: number = MAX_SPLIT_RATIO,
): number {
  if (!Number.isFinite(value)) return (min + max) / 2;
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.min(hi, Math.max(lo, value));
}

// 默认终端字体 JetBrains Mono 的行框是 1.32em（ascender − descender）。xterm 每行高约为
// 字号 × 行框 × 行高倍数（14px、行高 1.0 实测 18px）；换了别的字体只是估算，偏大更安全。
export const TERMINAL_CELL_HEIGHT_EM = 1.32;

export function getMinimumPaneHeight(
  uiFontSize: number,
  terminalFontSize: number,
  terminalLineHeight: number,
  hasStatusDetail: boolean,
): number {
  const rootFontSizePx = (uiFontSize / UI_DESIGN_FONT_SIZE) * 16;
  const chromeRem = PANE_HEADER_HEIGHT_REM + (hasStatusDetail ? PANE_STATUS_DETAIL_HEIGHT_REM : 0);
  // 多留 1px 给设备像素取整
  const cellHeight = Math.ceil(terminalFontSize * TERMINAL_CELL_HEIGHT_EM * terminalLineHeight) + 1;
  // Account for slot padding, card borders and xterm padding. FitAddon floors the host height.
  return Math.ceil(chromeRem * rootFontSizePx) + 4 + 2 + 12 + MIN_PTY_DIMENSION * cellHeight + 1;
}

function clampRowRatio(value: number, metrics?: VerticalSplitMetrics): number {
  if (!metrics) return clampRatio(value);
  const { stageHeight, minimumPaneHeight } = metrics;
  // The stage can scroll when both rows require more height than the viewport has.
  const rowFraction = minimumPaneHeight / Math.max(stageHeight, 2 * minimumPaneHeight);
  return clampRatio(
    value,
    Math.max(MIN_SPLIT_RATIO, rowFraction),
    Math.min(MAX_SPLIT_RATIO, 1 - rowFraction),
  );
}

function sanitizeTripleCols(raw: unknown): [number, number] {
  if (!Array.isArray(raw) || raw.length < 2) {
    return [DEFAULT_SPLIT_RATIOS.split3Cols[0], DEFAULT_SPLIT_RATIOS.split3Cols[1]];
  }
  const firstRaw = Number(raw[0]);
  const secondRaw = Number(raw[1]);
  if (!Number.isFinite(firstRaw) || !Number.isFinite(secondRaw)) {
    return [DEFAULT_SPLIT_RATIOS.split3Cols[0], DEFAULT_SPLIT_RATIOS.split3Cols[1]];
  }
  const first = clampRatio(firstRaw, MIN_SPLIT_RATIO, MAX_SPLIT_RATIO - MIN_TRIPLE_COL_GAP);
  const second = clampRatio(secondRaw, first + MIN_TRIPLE_COL_GAP, MAX_SPLIT_RATIO);
  return [first, second];
}

export function sanitizeSplitRatios(
  input?: Partial<LayoutSplitRatios> | null,
): LayoutSplitRatios {
  const defaults = cloneDefaultSplitRatios();
  if (!input || typeof input !== 'object') return defaults;

  return {
    autopilotCol:
      typeof input.autopilotCol === 'number' && Number.isFinite(input.autopilotCol)
        ? clampRatio(input.autopilotCol)
        : defaults.autopilotCol,
    autopilotRightRow:
      typeof input.autopilotRightRow === 'number' && Number.isFinite(input.autopilotRightRow)
        ? clampRatio(input.autopilotRightRow)
        : defaults.autopilotRightRow,
    split2Col:
      typeof input.split2Col === 'number' && Number.isFinite(input.split2Col)
        ? clampRatio(input.split2Col)
        : defaults.split2Col,
    split3Cols: sanitizeTripleCols(input.split3Cols),
    gridCol:
      typeof input.gridCol === 'number' && Number.isFinite(input.gridCol)
        ? clampRatio(input.gridCol)
        : defaults.gridCol,
    gridRow:
      typeof input.gridRow === 'number' && Number.isFinite(input.gridRow)
        ? clampRatio(input.gridRow)
        : defaults.gridRow,
  };
}

export function getDividerRatioBounds(
  ratios: LayoutSplitRatios,
  dividerId: SplitDividerId,
  verticalMetrics?: VerticalSplitMetrics,
): { min: number; max: number } {
  const safe = sanitizeSplitRatios(ratios);

  switch (dividerId) {
    case 'autopilot-col':
    case 'split2-col':
    case 'grid-col':
      return { min: MIN_SPLIT_RATIO, max: MAX_SPLIT_RATIO };
    case 'autopilot-right-row':
    case 'grid-row': {
      if (!verticalMetrics) {
        return { min: MIN_SPLIT_RATIO, max: MAX_SPLIT_RATIO };
      }
      const rowFraction =
        verticalMetrics.minimumPaneHeight /
        Math.max(verticalMetrics.stageHeight, 2 * verticalMetrics.minimumPaneHeight);
      const min = Math.max(MIN_SPLIT_RATIO, rowFraction);
      const max = Math.min(MAX_SPLIT_RATIO, 1 - rowFraction);
      return { min: Math.min(min, max), max: Math.max(min, max) };
    }
    case 'split3-col-1': {
      const [, col2] = safe.split3Cols;
      const max = Math.min(MAX_SPLIT_RATIO, col2 - MIN_TRIPLE_COL_GAP);
      return { min: Math.min(MIN_SPLIT_RATIO, max), max: Math.max(MIN_SPLIT_RATIO, max) };
    }
    case 'split3-col-2': {
      const [col1] = safe.split3Cols;
      const min = Math.max(MIN_SPLIT_RATIO, col1 + MIN_TRIPLE_COL_GAP);
      return { min: Math.min(min, MAX_SPLIT_RATIO), max: Math.max(min, MAX_SPLIT_RATIO) };
    }
  }
}

export function updateDividerRatio(
  ratios: LayoutSplitRatios,
  dividerId: SplitDividerId,
  nextFraction: number,
  verticalMetrics?: VerticalSplitMetrics,
): LayoutSplitRatios {
  const safe = sanitizeSplitRatios(ratios);

  switch (dividerId) {
    case 'autopilot-col':
      return { ...safe, autopilotCol: clampRatio(nextFraction) };
    case 'autopilot-right-row':
      return { ...safe, autopilotRightRow: clampRowRatio(nextFraction, verticalMetrics) };
    case 'split2-col':
      return { ...safe, split2Col: clampRatio(nextFraction) };
    case 'split3-col-1': {
      const [, col2] = safe.split3Cols;
      const nextCol1 = clampRatio(
        nextFraction,
        MIN_SPLIT_RATIO,
        Math.min(MAX_SPLIT_RATIO, col2 - MIN_TRIPLE_COL_GAP),
      );
      return { ...safe, split3Cols: [nextCol1, col2] };
    }
    case 'split3-col-2': {
      const [col1] = safe.split3Cols;
      const nextCol2 = clampRatio(
        nextFraction,
        Math.max(MIN_SPLIT_RATIO, col1 + MIN_TRIPLE_COL_GAP),
        MAX_SPLIT_RATIO,
      );
      return { ...safe, split3Cols: [col1, nextCol2] };
    }
    case 'grid-col':
      return { ...safe, gridCol: clampRatio(nextFraction) };
    case 'grid-row':
      return { ...safe, gridRow: clampRowRatio(nextFraction, verticalMetrics) };
  }
}

export function resetDividerRatio(
  ratios: LayoutSplitRatios,
  dividerId: SplitDividerId,
): LayoutSplitRatios {
  const safe = sanitizeSplitRatios(ratios);

  switch (dividerId) {
    case 'autopilot-col':
      return { ...safe, autopilotCol: DEFAULT_SPLIT_RATIOS.autopilotCol };
    case 'autopilot-right-row':
      return { ...safe, autopilotRightRow: DEFAULT_SPLIT_RATIOS.autopilotRightRow };
    case 'split2-col':
      return { ...safe, split2Col: DEFAULT_SPLIT_RATIOS.split2Col };
    case 'split3-col-1':
    case 'split3-col-2':
      return {
        ...safe,
        split3Cols: [DEFAULT_SPLIT_RATIOS.split3Cols[0], DEFAULT_SPLIT_RATIOS.split3Cols[1]],
      };
    case 'grid-col':
      return { ...safe, gridCol: DEFAULT_SPLIT_RATIOS.gridCol };
    case 'grid-row':
      return { ...safe, gridRow: DEFAULT_SPLIT_RATIOS.gridRow };
  }
}

export function normalizePaneTab(tab?: string | null): string {
  const trimmed = typeof tab === 'string' ? tab.trim() : '';
  return trimmed.length > 0 ? trimmed : DEFAULT_PANE_TAB;
}

export function groupPanesByTab<T extends { id: string; tab?: string }>(
  panes: readonly T[],
): PaneTabGroup<T>[] {
  const map = new Map<string, PaneTabGroup<T>>();
  for (const pane of panes) {
    const name = normalizePaneTab(pane.tab);
    let group = map.get(name);
    if (!group) {
      group = { name, panes: [], paneIds: [] };
      map.set(name, group);
    }
    group.panes.push(pane);
    group.paneIds.push(pane.id);
  }
  return Array.from(map.values());
}

export function shouldShowTabBar(groups: readonly { name: string }[]): boolean {
  return groups.length > 1;
}

export function resolveActivePaneTab(
  groups: readonly { name: string }[],
  activeTab: string | null,
): string | null {
  if (groups.length === 0) return null;
  if (activeTab && groups.some((g) => g.name === activeTab)) {
    return activeTab;
  }
  return groups[0].name;
}

/**
 * Builds first-class Role-Native Focus Tabs for the unified top tab bar:
 * - Panes with an explicit custom `tab` name (non-empty and not `'Default'`) are grouped
 *   into a composite split tab (`group:<name>`).
 * - Panes without an explicit custom group each become their own full-width Focus Tab (`pane:<id>`),
 *   so clicking a role in the top bar genuinely switches the terminal canvas rather than merely
 *   highlighting a tiny border on a cramped split grid.
 */
export function buildWorkspaceTabs<
  T extends { id: string; name: string; tab?: string; order?: number },
>(panes: readonly T[], customOrder?: readonly string[]): WorkspaceTabSpec[] {
  const ordered = panes.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const tabs: WorkspaceTabSpec[] = [];
  const groupIndex = new Map<string, WorkspaceTabSpec>();

  for (const pane of ordered) {
    const trimmedTab = typeof pane.tab === 'string' ? pane.tab.trim() : '';
    if (trimmedTab.length > 0 && trimmedTab !== DEFAULT_PANE_TAB) {
      let existing = groupIndex.get(trimmedTab);
      if (!existing) {
        existing = {
          id: `group:${trimmedTab}`,
          label: trimmedTab,
          kind: 'group',
          groupName: trimmedTab,
          paneIds: [],
        };
        groupIndex.set(trimmedTab, existing);
        tabs.push(existing);
      }
      existing.paneIds.push(pane.id);
    } else {
      tabs.push({
        id: `pane:${pane.id}`,
        label: pane.name,
        kind: 'pane',
        paneIds: [pane.id],
      });
    }
  }

  if (!customOrder || customOrder.length === 0) {
    return tabs;
  }

  const orderMap = new Map<string, number>();
  customOrder.forEach((id, idx) => {
    if (!orderMap.has(id)) orderMap.set(id, idx);
  });

  return tabs.slice().sort((a, b) => {
    const idxA = orderMap.get(a.id);
    const idxB = orderMap.get(b.id);
    if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
    if (idxA !== undefined) return -1;
    if (idxB !== undefined) return 1;
    return 0;
  });
}

export function findWorkspaceTabForPane(
  tabs: readonly WorkspaceTabSpec[],
  paneId: string | null | undefined,
): WorkspaceTabSpec | null {
  if (!paneId) return null;
  return tabs.find((t) => t.paneIds.includes(paneId)) ?? null;
}

export function resolveActiveWorkspaceTab(
  tabs: readonly WorkspaceTabSpec[],
  activeTabId: string | null,
  focusedPaneId?: string | null,
): WorkspaceTabSpec | null {
  if (tabs.length === 0) return null;
  if (activeTabId) {
    const exact = tabs.find(
      (t) => t.id === activeTabId || (t.kind === 'group' && t.groupName === activeTabId),
    );
    if (exact) return exact;
  }
  const byFocused = findWorkspaceTabForPane(tabs, focusedPaneId);
  if (byFocused) return byFocused;
  return tabs[0];
}

export function computeVisibleTabPaneIds(params: {
  activeTab: WorkspaceTabSpec | null;
  splitComparePaneId?: string | null;
  maximizedPaneId?: string | null;
  allPaneIds: readonly string[];
}): string[] {
  const { activeTab, splitComparePaneId, maximizedPaneId, allPaneIds } = params;
  if (!activeTab || activeTab.paneIds.length === 0) return [];

  const base = activeTab.paneIds.slice();
  if (
    base.length === 1 &&
    splitComparePaneId &&
    splitComparePaneId !== base[0] &&
    allPaneIds.includes(splitComparePaneId)
  ) {
    base.push(splitComparePaneId);
  }

  if (maximizedPaneId && base.includes(maximizedPaneId)) {
    return [maximizedPaneId];
  }
  return base;
}

/**
 * Selects optimal split geometry for the number of panes visible in the active tab.
 * Prevents squashing 4+ panes into unreadable 10-line vertical slits.
 */
export function resolveEffectiveTabLayout(
  visiblePaneCount: number,
  preferredLayout: PaneLayoutMode,
): PaneLayoutMode {
  if (visiblePaneCount <= 2) return 'split2';
  if (visiblePaneCount === 3) {
    return preferredLayout === 'split3' || preferredLayout === 'grid'
      ? preferredLayout
      : 'autopilot';
  }
  return 'grid';
}

function pct(fraction: number): number {
  return Number((fraction * 100).toFixed(4));
}

function computeTwoColLayout(
  paneIds: readonly string[],
  colRatio: number,
  rowRatio: number,
  colDividerId: 'split2-col' | 'grid-col',
): ComputedPaneLayout {
  const rects: Record<string, PaneRect> = {};
  const dividers: SplitDividerSpec[] = [];
  const colPct = pct(colRatio);
  const rightPct = pct(1 - colRatio);
  const count = paneIds.length;

  if (count === 2) {
    rects[paneIds[0]] = { left: 0, top: 0, width: colPct, height: 100 };
    rects[paneIds[1]] = { left: colPct, top: 0, width: rightPct, height: 100 };
    dividers.push({
      id: colDividerId,
      orientation: 'vertical',
      left: colPct,
      top: 0,
      height: 100,
      ratio: colRatio,
    });
    return { rects, dividers };
  }

  if (count === 3) {
    const rowPct = pct(rowRatio);
    const bottomPct = pct(1 - rowRatio);
    rects[paneIds[0]] = { left: 0, top: 0, width: colPct, height: rowPct };
    rects[paneIds[1]] = { left: colPct, top: 0, width: rightPct, height: rowPct };
    rects[paneIds[2]] = { left: 0, top: rowPct, width: 100, height: bottomPct };
    dividers.push(
      {
        id: colDividerId,
        orientation: 'vertical',
        left: colPct,
        top: 0,
        height: rowPct,
        ratio: colRatio,
      },
      {
        id: 'grid-row',
        orientation: 'horizontal',
        left: 0,
        top: rowPct,
        width: 100,
        ratio: rowRatio,
      },
    );
    return { rects, dividers };
  }

  if (count === 4) {
    const rowPct = pct(rowRatio);
    const bottomPct = pct(1 - rowRatio);
    rects[paneIds[0]] = { left: 0, top: 0, width: colPct, height: rowPct };
    rects[paneIds[1]] = { left: colPct, top: 0, width: rightPct, height: rowPct };
    rects[paneIds[2]] = { left: 0, top: rowPct, width: colPct, height: bottomPct };
    rects[paneIds[3]] = { left: colPct, top: rowPct, width: rightPct, height: bottomPct };
    dividers.push(
      {
        id: colDividerId,
        orientation: 'vertical',
        left: colPct,
        top: 0,
        height: 100,
        ratio: colRatio,
      },
      {
        id: 'grid-row',
        orientation: 'horizontal',
        left: 0,
        top: rowPct,
        width: 100,
        ratio: rowRatio,
      },
    );
    return { rects, dividers };
  }

  // 5+ panes in 2-column mode: equal rows with vertical column divider
  const rowCount = Math.ceil(count / 2);
  const rowH = pct(1 / rowCount);
  paneIds.forEach((id, idx) => {
    const r = Math.floor(idx / 2);
    const c = idx % 2;
    const isLastOdd = idx === count - 1 && count % 2 === 1;
    const top = pct(r / rowCount);
    const height = r === rowCount - 1 ? pct(1 - r / rowCount) : rowH;
    rects[id] = {
      left: isLastOdd ? 0 : c === 0 ? 0 : colPct,
      top,
      width: isLastOdd ? 100 : c === 0 ? colPct : rightPct,
      height,
    };
  });
  dividers.push({
    id: colDividerId,
    orientation: 'vertical',
    left: colPct,
    top: 0,
    height: count % 2 === 1 ? pct((rowCount - 1) / rowCount) : 100,
    ratio: colRatio,
  });
  return { rects, dividers };
}

function computeThreeColLayout(
  paneIds: readonly string[],
  split3Cols: [number, number],
  rowRatio: number,
): ComputedPaneLayout {
  const rects: Record<string, PaneRect> = {};
  const dividers: SplitDividerSpec[] = [];
  const [c1, c2] = split3Cols;
  const col1Pct = pct(c1);
  const col2Pct = pct(c2 - c1);
  const col3Pct = pct(1 - c2);
  const colLefts = [0, col1Pct, pct(c2)];
  const colWidths = [col1Pct, col2Pct, col3Pct];
  const count = paneIds.length;

  if (count <= 3) {
    paneIds.forEach((id, idx) => {
      rects[id] = {
        left: colLefts[idx],
        top: 0,
        width: colWidths[idx],
        height: 100,
      };
    });
    dividers.push(
      {
        id: 'split3-col-1',
        orientation: 'vertical',
        left: col1Pct,
        top: 0,
        height: 100,
        ratio: c1,
      },
      {
        id: 'split3-col-2',
        orientation: 'vertical',
        left: pct(c2),
        top: 0,
        height: 100,
        ratio: c2,
      },
    );
    return { rects, dividers };
  }

  const rowCount = Math.ceil(count / 3);
  const useTwoRows = rowCount === 2;
  const rowPct = pct(rowRatio);

  paneIds.forEach((id, idx) => {
    const r = Math.floor(idx / 3);
    const c = idx % 3;
    const top = useTwoRows ? (r === 0 ? 0 : rowPct) : pct(r / rowCount);
    const height = useTwoRows
      ? r === 0
        ? rowPct
        : pct(1 - rowRatio)
      : r === rowCount - 1
        ? pct(1 - r / rowCount)
        : pct(1 / rowCount);
    rects[id] = {
      left: colLefts[c],
      top,
      width: colWidths[c],
      height,
    };
  });

  dividers.push(
    {
      id: 'split3-col-1',
      orientation: 'vertical',
      left: col1Pct,
      top: 0,
      height: 100,
      ratio: c1,
    },
    {
      id: 'split3-col-2',
      orientation: 'vertical',
      left: pct(c2),
      top: 0,
      height: 100,
      ratio: c2,
    },
  );
  if (useTwoRows) {
    dividers.push({
      id: 'grid-row',
      orientation: 'horizontal',
      left: 0,
      top: rowPct,
      width: 100,
      ratio: rowRatio,
    });
  }
  return { rects, dividers };
}

export function computePaneLayout(params: ComputePaneLayoutParams): ComputedPaneLayout {
  const { paneIds, layout, maximizedPaneId, verticalMetrics } = params;
  const ratios = sanitizeSplitRatios(params.ratios);

  if (maximizedPaneId && paneIds.includes(maximizedPaneId)) {
    return {
      rects: {
        [maximizedPaneId]: { left: 0, top: 0, width: 100, height: 100 },
      },
      dividers: [],
    };
  }

  const count = paneIds.length;
  if (count === 0) {
    return { rects: {}, dividers: [] };
  }

  if (count === 1) {
    return {
      rects: {
        [paneIds[0]]: { left: 0, top: 0, width: 100, height: 100 },
      },
      dividers: [],
    };
  }

  if (layout === 'autopilot') {
    const colPct = pct(ratios.autopilotCol);
    const rightPct = pct(1 - ratios.autopilotCol);
    const rects: Record<string, PaneRect> = {
      [paneIds[0]]: { left: 0, top: 0, width: colPct, height: 100 },
    };
    const dividers: SplitDividerSpec[] = [
      {
        id: 'autopilot-col',
        orientation: 'vertical',
        left: colPct,
        top: 0,
        height: 100,
        ratio: ratios.autopilotCol,
      },
    ];

    if (count === 2) {
      rects[paneIds[1]] = { left: colPct, top: 0, width: rightPct, height: 100 };
      return { rects, dividers };
    }

    if (count === 3) {
      const rightRow = clampRowRatio(ratios.autopilotRightRow, verticalMetrics);
      const rightRowPct = pct(rightRow);
      rects[paneIds[1]] = { left: colPct, top: 0, width: rightPct, height: rightRowPct };
      rects[paneIds[2]] = {
        left: colPct,
        top: rightRowPct,
        width: rightPct,
        height: pct(1 - rightRow),
      };
      dividers.push({
        id: 'autopilot-right-row',
        orientation: 'horizontal',
        left: colPct,
        top: rightRowPct,
        width: rightPct,
        ratio: rightRow,
      });
      return { rects, dividers };
    }

    // 4+ panes in autopilot: primary left + evenly stacked secondary column on right
    const secondary = paneIds.slice(1);
    const stackCount = secondary.length;
    secondary.forEach((id, idx) => {
      const top = pct(idx / stackCount);
      const height =
        idx === stackCount - 1 ? pct(1 - idx / stackCount) : pct(1 / stackCount);
      rects[id] = { left: colPct, top, width: rightPct, height };
    });
    return { rects, dividers };
  }

  const gridRow = clampRowRatio(ratios.gridRow, verticalMetrics);

  if (layout === 'split2') {
    return computeTwoColLayout(paneIds, ratios.split2Col, gridRow, 'split2-col');
  }

  if (layout === 'split3') {
    if (count === 2) {
      return computeTwoColLayout(paneIds, ratios.split2Col, gridRow, 'split2-col');
    }
    return computeThreeColLayout(paneIds, ratios.split3Cols, gridRow);
  }

  // `grid` layout
  if (count <= 4) {
    return computeTwoColLayout(paneIds, ratios.gridCol, gridRow, 'grid-col');
  }
  return computeThreeColLayout(paneIds, ratios.split3Cols, gridRow);
}

export function getMinimumStageHeight(layout: ComputedPaneLayout, minimumPaneHeight: number): number {
  const rowStarts = new Set<number>();
  for (const rect of Object.values(layout.rects)) rowStarts.add(rect.top);
  return rowStarts.size * minimumPaneHeight;
}

function readAllStoredSplitRatios(): Record<string, Partial<LayoutSplitRatios>> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(SPLIT_RATIOS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, Partial<LayoutSplitRatios>>;
  } catch {
    return {};
  }
}

export function loadWorkspaceSplitRatios(workspaceId: string): LayoutSplitRatios {
  if (!workspaceId) return cloneDefaultSplitRatios();
  const all = readAllStoredSplitRatios();
  return sanitizeSplitRatios(all[workspaceId]);
}

export function saveWorkspaceSplitRatios(
  workspaceId: string,
  ratios: LayoutSplitRatios,
): void {
  if (!workspaceId) return;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const all = readAllStoredSplitRatios();
    all[workspaceId] = sanitizeSplitRatios(ratios);
    window.localStorage.setItem(SPLIT_RATIOS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // ignore storage quota / private mode errors
  }
}

function readAllStoredTabOrders(): Record<string, string[]> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(WORKSPACE_TAB_ORDER_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, string[]>;
  } catch {
    return {};
  }
}

export function loadWorkspaceTabOrder(workspaceId: string): string[] {
  if (!workspaceId) return [];
  const all = readAllStoredTabOrders();
  const list = all[workspaceId];
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
}

export function saveWorkspaceTabOrder(workspaceId: string, order: readonly string[]): void {
  if (!workspaceId) return;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const all = readAllStoredTabOrders();
    all[workspaceId] = [...order];
    window.localStorage.setItem(WORKSPACE_TAB_ORDER_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // ignore storage errors
  }
}
