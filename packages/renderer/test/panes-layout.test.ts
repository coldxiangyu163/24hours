import { describe, expect, it, afterEach } from 'vitest';
import {
  DEFAULT_PANE_TAB,
  DEFAULT_SPLIT_RATIOS,
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  SPLIT_RATIOS_STORAGE_KEY,
  WORKSPACE_TAB_ORDER_STORAGE_KEY,
  buildWorkspaceTabs,
  clampRatio,
  cloneDefaultSplitRatios,
  computePaneLayout,
  computeVisibleTabPaneIds,
  findWorkspaceTabForPane,
  getMinimumPaneHeight,
  getMinimumStageHeight,
  groupPanesByTab,
  loadWorkspaceSplitRatios,
  loadWorkspaceTabOrder,
  normalizePaneTab,
  resetDividerRatio,
  resolveActivePaneTab,
  resolveActiveWorkspaceTab,
  resolveEffectiveTabLayout,
  sanitizeSplitRatios,
  saveWorkspaceSplitRatios,
  saveWorkspaceTabOrder,
  shouldShowTabBar,
  updateDividerRatio,
} from '../src/components/panes/splitLayout';

describe('splitLayout geometry & clamping', () => {
  it('computes 3-pane autopilot geometry and both vertical + right-horizontal dividers', () => {
    const ratios = cloneDefaultSplitRatios();
    const result = computePaneLayout({
      paneIds: ['dev', 'review', 'advisor'],
      layout: 'autopilot',
      ratios,
    });

    expect(result.rects.dev).toEqual({ left: 0, top: 0, width: 58, height: 100 });
    expect(result.rects.review).toEqual({ left: 58, top: 0, width: 42, height: 50 });
    expect(result.rects.advisor).toEqual({ left: 58, top: 50, width: 42, height: 50 });

    expect(result.dividers).toHaveLength(2);
    expect(result.dividers[0]).toMatchObject({
      id: 'autopilot-col',
      orientation: 'vertical',
      left: 58,
      top: 0,
      height: 100,
    });
    expect(result.dividers[1]).toMatchObject({
      id: 'autopilot-right-row',
      orientation: 'horizontal',
      left: 58,
      top: 50,
      width: 42,
    });
  });

  it('computes 2-pane and 4-pane autopilot gracefully', () => {
    const ratios = cloneDefaultSplitRatios();
    const two = computePaneLayout({
      paneIds: ['dev', 'review'],
      layout: 'autopilot',
      ratios,
    });
    expect(two.rects.dev).toEqual({ left: 0, top: 0, width: 58, height: 100 });
    expect(two.rects.review).toEqual({ left: 58, top: 0, width: 42, height: 100 });
    expect(two.dividers.map((d) => d.id)).toEqual(['autopilot-col']);

    const four = computePaneLayout({
      paneIds: ['p1', 'p2', 'p3', 'p4'],
      layout: 'autopilot',
      ratios,
    });
    expect(four.rects.p1).toEqual({ left: 0, top: 0, width: 58, height: 100 });
    expect(four.rects.p2.height + four.rects.p3.height + four.rects.p4.height).toBeCloseTo(100, 2);
    expect(four.dividers.map((d) => d.id)).toEqual(['autopilot-col']);
  });

  it('computes split3 geometry with two vertical dividers summing to 100%', () => {
    const ratios = updateDividerRatio(
      updateDividerRatio(cloneDefaultSplitRatios(), 'split3-col-1', 0.25),
      'split3-col-2',
      0.7,
    );
    const result = computePaneLayout({
      paneIds: ['p1', 'p2', 'p3'],
      layout: 'split3',
      ratios,
    });

    expect(result.rects.p1).toEqual({ left: 0, top: 0, width: 25, height: 100 });
    expect(result.rects.p2).toEqual({ left: 25, top: 0, width: 45, height: 100 });
    expect(result.rects.p3).toEqual({ left: 70, top: 0, width: 30, height: 100 });
    expect(result.dividers.map((d) => d.id)).toEqual(['split3-col-1', 'split3-col-2']);
    expect(result.dividers[0].left).toBe(25);
    expect(result.dividers[1].left).toBe(70);
  });

  it('computes split2 geometry for 2 panes and multi-pane fallback', () => {
    const ratios = updateDividerRatio(cloneDefaultSplitRatios(), 'split2-col', 0.65);
    const two = computePaneLayout({
      paneIds: ['a', 'b'],
      layout: 'split2',
      ratios,
    });

    expect(two.rects.a).toEqual({ left: 0, top: 0, width: 65, height: 100 });
    expect(two.rects.b).toEqual({ left: 65, top: 0, width: 35, height: 100 });
    expect(two.dividers.map((d) => d.id)).toEqual(['split2-col']);

    const three = computePaneLayout({
      paneIds: ['a', 'b', 'c'],
      layout: 'split2',
      ratios,
    });
    expect(three.rects.a).toEqual({ left: 0, top: 0, width: 65, height: 50 });
    expect(three.rects.b).toEqual({ left: 65, top: 0, width: 35, height: 50 });
    expect(three.rects.c).toEqual({ left: 0, top: 50, width: 100, height: 50 });
    expect(three.dividers.map((d) => d.id)).toEqual(['split2-col', 'grid-row']);
  });

  it('computes grid geometry for 3, 4, and 5 panes with vertical + horizontal dividers', () => {
    const ratios = updateDividerRatio(
      updateDividerRatio(cloneDefaultSplitRatios(), 'grid-col', 0.4),
      'grid-row',
      0.6,
    );

    const four = computePaneLayout({
      paneIds: ['p1', 'p2', 'p3', 'p4'],
      layout: 'grid',
      ratios,
    });
    expect(four.rects.p1).toEqual({ left: 0, top: 0, width: 40, height: 60 });
    expect(four.rects.p2).toEqual({ left: 40, top: 0, width: 60, height: 60 });
    expect(four.rects.p3).toEqual({ left: 0, top: 60, width: 40, height: 40 });
    expect(four.rects.p4).toEqual({ left: 40, top: 60, width: 60, height: 40 });
    expect(four.dividers.map((d) => d.id)).toEqual(['grid-col', 'grid-row']);

    const three = computePaneLayout({
      paneIds: ['p1', 'p2', 'p3'],
      layout: 'grid',
      ratios,
    });
    expect(three.rects.p3).toEqual({ left: 0, top: 60, width: 100, height: 40 });
    expect(three.dividers[0]).toMatchObject({ id: 'grid-col', left: 40, height: 60 });
    expect(three.dividers[1]).toMatchObject({ id: 'grid-row', top: 60, width: 100 });

    const five = computePaneLayout({
      paneIds: ['p1', 'p2', 'p3', 'p4', 'p5'],
      layout: 'grid',
      ratios,
    });
    expect(Object.keys(five.rects)).toHaveLength(5);
    expect(five.dividers.map((d) => d.id)).toEqual(['split3-col-1', 'split3-col-2', 'grid-row']);
  });

  it('handles maximized pane, single pane, and empty pane list', () => {
    const ratios = cloneDefaultSplitRatios();

    const maximized = computePaneLayout({
      paneIds: ['dev', 'review', 'advisor'],
      layout: 'autopilot',
      ratios,
      maximizedPaneId: 'review',
    });
    expect(maximized.rects).toEqual({
      review: { left: 0, top: 0, width: 100, height: 100 },
    });
    expect(maximized.dividers).toEqual([]);

    const staleMax = computePaneLayout({
      paneIds: ['dev', 'review'],
      layout: 'split2',
      ratios,
      maximizedPaneId: 'missing-pane',
    });
    expect(Object.keys(staleMax.rects)).toEqual(['dev', 'review']);
    expect(staleMax.dividers).toHaveLength(1);

    const single = computePaneLayout({
      paneIds: ['only'],
      layout: 'grid',
      ratios,
    });
    expect(single.rects).toEqual({
      only: { left: 0, top: 0, width: 100, height: 100 },
    });
    expect(single.dividers).toEqual([]);

    const empty = computePaneLayout({
      paneIds: [],
      layout: 'autopilot',
      ratios,
    });
    expect(empty.rects).toEqual({});
    expect(empty.dividers).toEqual([]);
  });

  it('clamps divider ratios strictly within 20%..80% and preserves 3-column minimum gap', () => {
    expect(clampRatio(0.05)).toBe(MIN_SPLIT_RATIO);
    expect(clampRatio(0.95)).toBe(MAX_SPLIT_RATIO);
    expect(clampRatio(Number.NaN)).toBe(0.5);

    const base = cloneDefaultSplitRatios();
    expect(updateDividerRatio(base, 'autopilot-col', 0.02).autopilotCol).toBe(0.2);
    expect(updateDividerRatio(base, 'autopilot-col', 0.99).autopilotCol).toBe(0.8);
    expect(updateDividerRatio(base, 'autopilot-right-row', 0.1).autopilotRightRow).toBe(0.2);
    expect(updateDividerRatio(base, 'split2-col', 0.91).split2Col).toBe(0.8);
    expect(updateDividerRatio(base, 'grid-col', -1).gridCol).toBe(0.2);
    expect(updateDividerRatio(base, 'grid-row', 2).gridRow).toBe(0.8);

    // split3-col-1 cannot cross within 20% of split3-col-2
    const squeezed1 = updateDividerRatio(base, 'split3-col-1', 0.75);
    expect(squeezed1.split3Cols[0]).toBeCloseTo(base.split3Cols[1] - 0.2, 6);

    // split3-col-2 cannot cross within 20% of split3-col-1 or exceed 0.8
    const squeezed2 = updateDividerRatio(base, 'split3-col-2', 0.1);
    expect(squeezed2.split3Cols[1]).toBeCloseTo(base.split3Cols[0] + 0.2, 6);
    expect(updateDividerRatio(base, 'split3-col-2', 0.95).split3Cols[1]).toBe(0.8);
  });

  it('reserves zoomed pane chrome and two full xterm cells', () => {
    // 界面按 13 档设计；终端每行 ≈ 字号 × 1.32（JetBrains Mono 行框）× 行高，再留 1px 取整
    expect(getMinimumPaneHeight(13, 13, 1, false)).toBe(87);
    expect(getMinimumPaneHeight(13, 13, 1, true)).toBe(111);
    expect(getMinimumPaneHeight(18, 13, 1, false)).toBe(99);
    expect(getMinimumPaneHeight(18, 13, 1, true)).toBe(132);
    expect(getMinimumPaneHeight(18, 22, 1, false)).toBeGreaterThan(99);
    expect(getMinimumPaneHeight(13, 14, 1.4, false)).toBe(103);
  });

  it.each([
    { layout: 'autopilot', dividerId: 'autopilot-right-row', top: 'b', bottom: 'c' },
    { layout: 'grid', dividerId: 'grid-row', top: 'a', bottom: 'c' },
  ] as const)('applies the same $layout row limits on render and drag', ({ layout, dividerId, top, bottom }) => {
    const minimumPaneHeight = getMinimumPaneHeight(18, 13, 1, true);
    const stageHeight = 440;
    const verticalMetrics = { stageHeight, minimumPaneHeight };
    const params = { paneIds: ['a', 'b', 'c'], layout, verticalMetrics };
    const ratios = cloneDefaultSplitRatios();

    for (const edge of [0, 1]) {
      const previous = updateDividerRatio(ratios, dividerId, edge);
      const rendered = computePaneLayout({ ...params, ratios: previous });
      const dragged = updateDividerRatio(ratios, dividerId, edge, verticalMetrics);
      expect(computePaneLayout({ ...params, ratios: dragged })).toEqual(rendered);

      const clampedPane = rendered.rects[edge === 0 ? top : bottom];
      expect(clampedPane.height * stageHeight / 100).toBeCloseTo(minimumPaneHeight, 2);
      expect(rendered.rects[top].height).toBe(rendered.rects[bottom].top);
      expect(rendered.rects[top].height + rendered.rects[bottom].height).toBeCloseTo(100);
    }
  });

  it('keeps a saved 22% split whenever there is room and clamps it when pane chrome grows', () => {
    const ratios = { ...cloneDefaultSplitRatios(), autopilotRightRow: 0.22 };
    const params = { paneIds: ['dev', 'review', 'advisor'], layout: 'autopilot', ratios } as const;
    const atHeight = (stageHeight: number, hasStatusDetail: boolean) => computePaneLayout({
      ...params,
      verticalMetrics: { stageHeight, minimumPaneHeight: getMinimumPaneHeight(18, 13, 1, hasStatusDetail) },
    });

    expect(atHeight(525, false).rects.review.height).toBe(22);
    expect(atHeight(525, true).rects.review.height).toBeGreaterThan(22);
    expect(atHeight(700, true).rects.review.height).toBe(22);
    expect(ratios.autopilotRightRow).toBe(0.22);
  });

  it('grows the stage to fit all rows when the viewport is too short', () => {
    const minimumPaneHeight = getMinimumPaneHeight(18, 22, 1, true);
    const verticalMetrics = { stageHeight: 100, minimumPaneHeight };
    const ratios = { ...cloneDefaultSplitRatios(), gridRow: 0.8 };
    const grid = computePaneLayout({ paneIds: ['a', 'b', 'c'], layout: 'grid', ratios, verticalMetrics });
    expect(getMinimumStageHeight(grid, minimumPaneHeight)).toBe(2 * minimumPaneHeight);
    expect(grid.rects.a.height).toBe(50);
    expect(grid.rects.c).toMatchObject({ top: 50, height: 50 });

    const largerGrid = computePaneLayout({
      paneIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], layout: 'grid', ratios, verticalMetrics,
    });
    expect(getMinimumStageHeight(largerGrid, minimumPaneHeight)).toBe(3 * minimumPaneHeight);
  });

  it('resets individual dividers back to defaults without clobbering other dividers', () => {
    let ratios = cloneDefaultSplitRatios();
    ratios = updateDividerRatio(ratios, 'autopilot-col', 0.72);
    ratios = updateDividerRatio(ratios, 'autopilot-right-row', 0.3);
    ratios = updateDividerRatio(ratios, 'split2-col', 0.68);
    ratios = updateDividerRatio(ratios, 'split3-col-1', 0.24);

    const resetCol = resetDividerRatio(ratios, 'autopilot-col');
    expect(resetCol.autopilotCol).toBe(DEFAULT_SPLIT_RATIOS.autopilotCol);
    expect(resetCol.autopilotRightRow).toBe(0.3);
    expect(resetCol.split2Col).toBe(0.68);

    const resetSplit3 = resetDividerRatio(resetCol, 'split3-col-1');
    expect(resetSplit3.split3Cols[0]).toBeCloseTo(1 / 3, 6);
    expect(resetSplit3.split3Cols[1]).toBeCloseTo(2 / 3, 6);
    expect(resetSplit3.split2Col).toBe(0.68);
  });
});

describe('pane tab grouping helpers', () => {
  it('hides tab bar for <= 1 group and shows tab bar for > 1 groups preserving order', () => {
    expect(normalizePaneTab(undefined)).toBe(DEFAULT_PANE_TAB);
    expect(normalizePaneTab('   ')).toBe(DEFAULT_PANE_TAB);
    expect(normalizePaneTab('  Backend  ')).toBe('Backend');

    const emptyGroups = groupPanesByTab([]);
    expect(emptyGroups).toEqual([]);
    expect(shouldShowTabBar(emptyGroups)).toBe(false);
    expect(resolveActivePaneTab(emptyGroups, null)).toBeNull();

    const singleDefault = groupPanesByTab([
      { id: 'dev' },
      { id: 'review', tab: '' },
      { id: 'advisor', tab: 'Default' },
    ]);
    expect(singleDefault).toHaveLength(1);
    expect(singleDefault[0].name).toBe('Default');
    expect(singleDefault[0].paneIds).toEqual(['dev', 'review', 'advisor']);
    expect(shouldShowTabBar(singleDefault)).toBe(false);

    const multiGroups = groupPanesByTab([
      { id: 'p1', tab: 'Core' },
      { id: 'p2' },
      { id: 'p3', tab: ' Core ' },
      { id: 'p4', tab: 'Ops' },
    ]);
    expect(multiGroups.map((g) => g.name)).toEqual(['Core', 'Default', 'Ops']);
    expect(multiGroups[0].paneIds).toEqual(['p1', 'p3']);
    expect(multiGroups[1].paneIds).toEqual(['p2']);
    expect(multiGroups[2].paneIds).toEqual(['p4']);
    expect(shouldShowTabBar(multiGroups)).toBe(true);

    expect(resolveActivePaneTab(multiGroups, null)).toBe('Core');
    expect(resolveActivePaneTab(multiGroups, 'Ops')).toBe('Ops');
    expect(resolveActivePaneTab(multiGroups, 'DeletedTab')).toBe('Core');
  });
});

describe('split ratios storage helpers', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      Object.defineProperty(globalThis, 'window', {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it('safely returns defaults in Node without window and persists/sanitizes when localStorage exists', () => {
    expect(loadWorkspaceSplitRatios('ws-1')).toEqual(cloneDefaultSplitRatios());
    expect(() => saveWorkspaceSplitRatios('ws-1', cloneDefaultSplitRatios())).not.toThrow();

    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'window', {
      value: {
        localStorage: {
          getItem: (key: string) => store.get(key) ?? null,
          setItem: (key: string, value: string) => {
            store.set(key, value);
          },
        },
      },
      configurable: true,
      writable: true,
    });

    const custom = updateDividerRatio(cloneDefaultSplitRatios(), 'autopilot-col', 0.7);
    saveWorkspaceSplitRatios('ws-alpha', custom);
    expect(store.has(SPLIT_RATIOS_STORAGE_KEY)).toBe(true);
    expect(loadWorkspaceSplitRatios('ws-alpha').autopilotCol).toBe(0.7);
    expect(loadWorkspaceSplitRatios('ws-other').autopilotCol).toBe(
      DEFAULT_SPLIT_RATIOS.autopilotCol,
    );

    // Corrupted out-of-range storage values are sanitized cleanly
    store.set(
      SPLIT_RATIOS_STORAGE_KEY,
      JSON.stringify({
        'ws-bad': {
          autopilotCol: 99,
          split3Cols: [0.01, 0.05],
          gridRow: -5,
        },
      }),
    );
    const sanitized = loadWorkspaceSplitRatios('ws-bad');
    expect(sanitized.autopilotCol).toBe(0.8);
    expect(sanitized.split3Cols[0]).toBe(0.2);
    expect(sanitized.split3Cols[1]).toBeCloseTo(0.4, 6);
    expect(sanitized.gridRow).toBe(0.2);
    expect(sanitizeSplitRatios(null)).toEqual(cloneDefaultSplitRatios());

    // Workspace tab order persistence
    saveWorkspaceTabOrder('ws-alpha', ['pane:p2', 'pane:p1']);
    expect(store.has(WORKSPACE_TAB_ORDER_STORAGE_KEY)).toBe(true);
    expect(loadWorkspaceTabOrder('ws-alpha')).toEqual(['pane:p2', 'pane:p1']);
    expect(loadWorkspaceTabOrder('ws-missing')).toEqual([]);
  });
});

describe('Role-Native Focus Tabs & on-demand side-by-side compare helpers', () => {
  it('builds one full-width Focus Tab per ungrouped pane while preserving explicit group tabs & custom order', () => {
    const ungroupedPanes = [
      { id: 'p-dev', name: 'Dev', order: 0 },
      { id: 'p-rev', name: 'Review', order: 1, tab: '' },
      { id: 'p-adv', name: 'Advisor', order: 2, tab: 'Default' },
      { id: 'p-rev2', name: 'Review2', order: 3 },
    ];

    const tabs = buildWorkspaceTabs(ungroupedPanes);
    expect(tabs).toEqual([
      { id: 'pane:p-dev', label: 'Dev', kind: 'pane', paneIds: ['p-dev'] },
      { id: 'pane:p-rev', label: 'Review', kind: 'pane', paneIds: ['p-rev'] },
      { id: 'pane:p-adv', label: 'Advisor', kind: 'pane', paneIds: ['p-adv'] },
      { id: 'pane:p-rev2', label: 'Review2', kind: 'pane', paneIds: ['p-rev2'] },
    ]);

    // Custom order reorders tabs while keeping newly added tabs appended
    const reordered = buildWorkspaceTabs(ungroupedPanes, ['pane:p-rev2', 'pane:p-dev']);
    expect(reordered.map((t) => t.id)).toEqual([
      'pane:p-rev2',
      'pane:p-dev',
      'pane:p-rev',
      'pane:p-adv',
    ]);

    // Explicit non-Default group tabs stay grouped for side-by-side splits
    const grouped = buildWorkspaceTabs([
      { id: 'p-dev', name: 'Dev', tab: 'Main', order: 0 },
      { id: 'p-rev1', name: 'Review 1', tab: 'Review', order: 1 },
      { id: 'p-adv', name: 'Advisor', tab: 'Main', order: 2 },
      { id: 'p-rev2', name: 'Review 2', tab: 'Review', order: 3 },
      { id: 'p-shell', name: 'Shell', order: 4 },
    ]);
    expect(grouped).toEqual([
      { id: 'group:Main', label: 'Main', kind: 'group', groupName: 'Main', paneIds: ['p-dev', 'p-adv'] },
      { id: 'group:Review', label: 'Review', kind: 'group', groupName: 'Review', paneIds: ['p-rev1', 'p-rev2'] },
      { id: 'pane:p-shell', label: 'Shell', kind: 'pane', paneIds: ['p-shell'] },
    ]);

    expect(findWorkspaceTabForPane(grouped, 'p-rev2')?.id).toBe('group:Review');
    expect(resolveActiveWorkspaceTab(grouped, 'group:Review', null)?.id).toBe('group:Review');
    expect(resolveActiveWorkspaceTab(grouped, 'Review', null)?.id).toBe('group:Review');
    expect(resolveActiveWorkspaceTab(grouped, null, 'p-shell')?.id).toBe('pane:p-shell');
    expect(resolveActiveWorkspaceTab(grouped, 'missing', null)?.id).toBe('group:Main');
  });

  it('computes visible panes for single-pane focus, 50/50 split compare, zoom, and never squashes 4 panes vertically', () => {
    const devTab = { id: 'pane:p-dev', label: 'Dev', kind: 'pane' as const, paneIds: ['p-dev'] };
    const allPaneIds = ['p-dev', 'p-rev', 'p-adv', 'p-rev2'];

    // Default single-pane focus tab renders 1 full-width pane
    expect(
      computeVisibleTabPaneIds({
        activeTab: devTab,
        splitComparePaneId: null,
        maximizedPaneId: null,
        allPaneIds,
      }),
    ).toEqual(['p-dev']);

    // Side-by-side compare pairs second pane cleanly in 50/50 split
    expect(
      computeVisibleTabPaneIds({
        activeTab: devTab,
        splitComparePaneId: 'p-rev',
        maximizedPaneId: null,
        allPaneIds,
      }),
    ).toEqual(['p-dev', 'p-rev']);

    // Zooming a pane in a split/compare isolates just that pane
    expect(
      computeVisibleTabPaneIds({
        activeTab: devTab,
        splitComparePaneId: 'p-rev',
        maximizedPaneId: 'p-rev',
        allPaneIds,
      }),
    ).toEqual(['p-rev']);

    // Effective layout chooses 2-col for pairs, autopilot for 3, and 2x2 grid for 4+
    expect(resolveEffectiveTabLayout(1, 'autopilot')).toBe('split2');
    expect(resolveEffectiveTabLayout(2, 'autopilot')).toBe('split2');
    expect(resolveEffectiveTabLayout(3, 'autopilot')).toBe('autopilot');
    expect(resolveEffectiveTabLayout(3, 'split3')).toBe('split3');
    expect(resolveEffectiveTabLayout(4, 'autopilot')).toBe('grid');
  });
});
