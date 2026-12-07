// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { SidebarRail, WORKSPACE_DRAG_MIME } from '../src/components/layout/SidebarRail';
import {
  applyWorkspaceOrder,
  getWorkspaceOrderStorageKey,
  loadWorkspaceOrder,
  reorderWorkspaceList,
  resetWorkspaceSync,
  resolveWorkspaceOrderTargetKey,
  saveWorkspaceOrder,
  useAppStore,
} from '../src/store/appStore';
import { resolveGlobalAppShortcut } from '../src/utils/shortcuts';

function makeWorkspace(id: string, name: string): WorkspaceConfig {
  return {
    id,
    name,
    repoPath: `/tmp/${id}`,
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    panes: [
      {
        id: `${id}-dev`,
        workspaceId: id,
        name: 'Dev',
        role: 'dev',
        adapterId: 'shell',
        permissionScope: 'workspace-write',
        autoRestart: false,
        persistent: false,
        order: 0,
      },
    ],
    patrols: [],
    autoStartPanes: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

interface MockDataTransfer {
  effectAllowed: string;
  dropEffect: string;
  types: string[];
  files: File[];
  setData: (type: string, value: string) => void;
  getData: (type: string) => string;
}

function createMockDataTransfer(initial: Record<string, string> = {}, extraTypes: string[] = []): MockDataTransfer {
  const store = new Map<string, string>(Object.entries(initial));
  const dt: MockDataTransfer = {
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    get types() {
      return Array.from(new Set([...store.keys(), ...extraTypes]));
    },
    files: [],
    setData(type: string, value: string) {
      store.set(type, value);
    },
    getData(type: string) {
      return store.get(type) ?? '';
    },
  };
  return dt;
}

function dispatchDragEvent(
  target: HTMLElement,
  type: 'dragstart' | 'dragover' | 'dragleave' | 'drop' | 'dragend',
  options: {
    dataTransfer?: MockDataTransfer;
    clientY?: number;
    relatedTarget?: EventTarget | null;
  } = {},
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: options.dataTransfer ?? createMockDataTransfer(),
    configurable: true,
  });
  Object.defineProperty(event, 'clientY', {
    value: options.clientY ?? 0,
    configurable: true,
  });
  if ('relatedTarget' in options) {
    Object.defineProperty(event, 'relatedTarget', {
      value: options.relatedTarget ?? null,
      configurable: true,
    });
  }
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function mockRowRect(el: HTMLElement, top: number, height = 32) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    top,
    bottom: top + height,
    left: 0,
    right: 220,
    width: 220,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect);
}

const alpha = makeWorkspace('alpha', 'Alpha');
const beta = makeWorkspace('beta', 'Beta');
const gamma = makeWorkspace('gamma', 'Gamma');
const delta = makeWorkspace('delta', 'Delta');

describe('workspace order persistence helpers & store actions', () => {
  const originalState = useAppStore.getInitialState();

  beforeEach(() => {
    localStorage.clear();
    resetWorkspaceSync();
    useAppStore.setState({
      ...originalState,
      activeMachineId: 'local',
      daemonUrl: 'http://127.0.0.1:24042',
      workspaces: [alpha, beta, gamma],
      activeWorkspaceId: alpha.id,
      activeWorkspace: alpha,
    });
  });

  afterEach(() => {
    resetWorkspaceSync();
    useAppStore.setState(originalState, true);
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('applies saved order, appends new workspaces, drops deleted IDs, and ignores duplicates', () => {
    const ordered = applyWorkspaceOrder(
      [alpha, beta, gamma, delta],
      ['gamma', 'deleted-ws', 'alpha', 'gamma'],
    );
    expect(ordered.map((w) => w.id)).toEqual(['gamma', 'alpha', 'beta', 'delta']);
    expect(applyWorkspaceOrder([alpha], ['beta', 'alpha']).map((w) => w.id)).toEqual(['alpha']);
    expect(applyWorkspaceOrder([alpha, beta], []).map((w) => w.id)).toEqual(['alpha', 'beta']);
  });

  it('computes before/after reorder accurately including boundaries and adjacent no-ops', () => {
    const list = [alpha, beta, gamma, delta];
    // Move last before first
    expect(reorderWorkspaceList(list, 'delta', 'alpha', 'before').map((w) => w.id)).toEqual([
      'delta',
      'alpha',
      'beta',
      'gamma',
    ]);
    // Move first after last
    expect(reorderWorkspaceList(list, 'alpha', 'delta', 'after').map((w) => w.id)).toEqual([
      'beta',
      'gamma',
      'delta',
      'alpha',
    ]);
    // Move first after second
    expect(reorderWorkspaceList(list, 'alpha', 'beta', 'after').map((w) => w.id)).toEqual([
      'beta',
      'alpha',
      'gamma',
      'delta',
    ]);
    // Move third before second
    expect(reorderWorkspaceList(list, 'gamma', 'beta', 'before').map((w) => w.id)).toEqual([
      'alpha',
      'gamma',
      'beta',
      'delta',
    ]);
    // Adjacent no-ops return the original reference unchanged
    expect(reorderWorkspaceList(list, 'alpha', 'beta', 'before')).toBe(list);
    expect(reorderWorkspaceList(list, 'beta', 'alpha', 'after')).toBe(list);
    expect(reorderWorkspaceList(list, 'alpha', 'alpha', 'before')).toBe(list);
    expect(reorderWorkspaceList(list, 'missing', 'alpha', 'before')).toBe(list);
  });

  it('isolates saved order per daemon target URL and per remote machine ID without overwriting', async () => {
    const localKeyA = resolveWorkspaceOrderTargetKey({
      activeMachineId: 'local',
      daemonUrl: 'http://localhost:24042/',
    });
    const localKeyANormalized = resolveWorkspaceOrderTargetKey({
      activeMachineId: 'local',
      daemonUrl: 'http://127.0.0.1:24042',
    });
    const localKeyB = resolveWorkspaceOrderTargetKey({
      activeMachineId: 'local',
      daemonUrl: 'http://127.0.0.1:25050',
    });
    const remoteMachineKey = resolveWorkspaceOrderTargetKey({
      activeMachineId: 'machine_ssh_1',
      daemonUrl: 'http://127.0.0.1:54321',
    });
    const remoteMachineReconnectedKey = resolveWorkspaceOrderTargetKey({
      activeMachineId: 'machine_ssh_1',
      daemonUrl: 'http://127.0.0.1:59999',
    });

    expect(localKeyA).toBe(localKeyANormalized);
    expect(localKeyA).not.toBe(localKeyB);
    expect(remoteMachineKey).toBe('machine:machine_ssh_1');
    expect(remoteMachineKey).toBe(remoteMachineReconnectedKey);
    expect(remoteMachineKey).not.toBe(localKeyA);

    // Reorder on local daemon A
    useAppStore.getState().reorderWorkspaces('gamma', 'alpha', 'before');
    expect(useAppStore.getState().workspaces.map((w) => w.id)).toEqual(['gamma', 'alpha', 'beta']);
    expect(loadWorkspaceOrder(localKeyA)).toEqual(['gamma', 'alpha', 'beta']);

    // Switch to remote machine with a different workspace set and reorder there
    useAppStore.setState({
      activeMachineId: 'machine_ssh_1',
      daemonUrl: 'http://127.0.0.1:54321',
      workspaces: [alpha, delta],
    });
    useAppStore.getState().reorderWorkspaces('delta', 'alpha', 'before');
    expect(loadWorkspaceOrder(remoteMachineKey)).toEqual(['delta', 'alpha']);

    // Local daemon A order remains intact and untouched
    expect(loadWorkspaceOrder(localKeyA)).toEqual(['gamma', 'alpha', 'beta']);

    // Switch back to local daemon A and refresh workspace list from daemon in server default order
    useAppStore.setState({
      activeMachineId: 'local',
      daemonUrl: 'http://127.0.0.1:24042',
      workspaces: [],
    });
    vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValueOnce({
      workspaces: [alpha, beta, gamma],
      summaries: {},
    });
    await useAppStore.getState().refreshWorkspaceSummaries();
    expect(useAppStore.getState().workspaces.map((w) => w.id)).toEqual(['gamma', 'alpha', 'beta']);
  });

  it('preserves order across workspace:updated, createWorkspace, refreshWorkspaceSummaries, and prunes deleted IDs', async () => {
    const targetKey = resolveWorkspaceOrderTargetKey({
      activeMachineId: 'local',
      daemonUrl: 'http://127.0.0.1:24042',
    });
    useAppStore.getState().reorderWorkspaces('gamma', 'alpha', 'before');
    expect(useAppStore.getState().workspaces.map((w) => w.id)).toEqual(['gamma', 'alpha', 'beta']);

    // WS updated event preserves exact position
    const renamedAlpha = { ...alpha, name: 'Alpha Prime', updatedAt: '2026-01-02T00:00:00.000Z' };
    useAppStore.getState().handleWsEvent({
      type: 'workspace:updated',
      workspaceId: alpha.id,
      action: 'updated',
      workspace: renamedAlpha,
      ts: renamedAlpha.updatedAt,
    });
    expect(useAppStore.getState().workspaces.map((w) => w.id)).toEqual(['gamma', 'alpha', 'beta']);
    expect(useAppStore.getState().workspaces[1]?.name).toBe('Alpha Prime');

    // New workspace via createWorkspace appends to the end AND persists into existing custom order
    vi.spyOn(apiClient, 'createWorkspace').mockResolvedValueOnce(delta);
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockResolvedValueOnce({
      workspace: delta,
      panes: [],
      tasks: [],
      handoffs: [],
      patrols: [],
      recentPatrolRuns: [],
      alerts: [],
    });
    await useAppStore.getState().createWorkspace({
      name: delta.name,
      repoPath: delta.repoPath,
      defaultBranch: 'main',
    });
    expect(useAppStore.getState().workspaces.map((w) => w.id)).toEqual([
      'gamma',
      'alpha',
      'beta',
      'delta',
    ]);
    expect(loadWorkspaceOrder(targetKey)).toEqual(['gamma', 'alpha', 'beta', 'delta']);

    // WS delete removes beta and prunes it from persisted localStorage
    useAppStore.getState().handleWsEvent({
      type: 'workspace:updated',
      workspaceId: beta.id,
      action: 'deleted',
      ts: '2026-01-03T00:00:00.000Z',
    });
    expect(useAppStore.getState().workspaces.map((w) => w.id)).toEqual(['gamma', 'alpha', 'delta']);
    expect(loadWorkspaceOrder(targetKey)).toEqual(['gamma', 'alpha', 'delta']);

    // Refresh from daemon preserves saved order, prunes any ghost IDs, and keeps newly discovered workspaces persisted
    saveWorkspaceOrder(targetKey, ['ghost-id', 'gamma', 'alpha']);
    vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValueOnce({
      workspaces: [renamedAlpha, delta, gamma],
      summaries: {},
    });
    await useAppStore.getState().refreshWorkspaceSummaries();
    expect(useAppStore.getState().workspaces.map((w) => w.id)).toEqual(['gamma', 'alpha', 'delta']);
    expect(loadWorkspaceOrder(targetKey)).toEqual(['gamma', 'alpha', 'delta']);
    expect(localStorage.getItem(getWorkspaceOrderStorageKey(targetKey))).toBe(
      JSON.stringify(['gamma', 'alpha', 'delta']),
    );
  });

  it('persists multiple newly added workspaces after custom reorder so refresh keeps exact order and Alt+4/Alt+5', async () => {
    const epsilon = makeWorkspace('epsilon', 'Epsilon');
    const targetKey = resolveWorkspaceOrderTargetKey({
      activeMachineId: 'local',
      daemonUrl: 'http://127.0.0.1:24042',
    });

    // Establish custom order: [gamma, alpha, beta]
    useAppStore.getState().reorderWorkspaces('gamma', 'alpha', 'before');
    expect(useAppStore.getState().workspaces.map((w) => w.id)).toEqual(['gamma', 'alpha', 'beta']);

    // Sequentially add Delta then Epsilon via createWorkspace / WS created
    vi.spyOn(apiClient, 'createWorkspace').mockResolvedValueOnce(delta);
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockResolvedValueOnce({
      workspace: delta,
      panes: [],
      tasks: [],
      handoffs: [],
      patrols: [],
      recentPatrolRuns: [],
      alerts: [],
    });
    await useAppStore.getState().createWorkspace({
      name: delta.name,
      repoPath: delta.repoPath,
      defaultBranch: 'main',
    });

    useAppStore.getState().handleWsEvent({
      type: 'workspace:updated',
      workspaceId: epsilon.id,
      action: 'created',
      workspace: epsilon,
      ts: '2026-01-04T00:00:00.000Z',
    });

    const beforeReloadIds = useAppStore.getState().workspaces.map((w) => w.id);
    expect(beforeReloadIds).toEqual(['gamma', 'alpha', 'beta', 'delta', 'epsilon']);
    expect(loadWorkspaceOrder(targetKey)).toEqual(['gamma', 'alpha', 'beta', 'delta', 'epsilon']);

    // Simulate full page reload where server returns workspaces in updated_at DESC order (Epsilon before Delta)
    resetWorkspaceSync();
    useAppStore.setState({ workspaces: [] });
    vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValueOnce({
      workspaces: [epsilon, delta, gamma, beta, alpha],
      summaries: {},
    });
    await useAppStore.getState().refreshWorkspaceSummaries();

    const afterReloadIds = useAppStore.getState().workspaces.map((w) => w.id);
    expect(afterReloadIds).toEqual(beforeReloadIds);
    expect(afterReloadIds).toEqual(['gamma', 'alpha', 'beta', 'delta', 'epsilon']);

    // Alt+4 -> delta, Alt+5 -> epsilon remain strictly aligned after reload
    const alt4 = resolveGlobalAppShortcut(
      { key: '4', code: 'Digit4', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      false,
    );
    const alt5 = resolveGlobalAppShortcut(
      { key: '5', code: 'Digit5', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      false,
    );
    expect(alt4).toEqual({ type: 'select-workspace', index: 3 });
    expect(alt5).toEqual({ type: 'select-workspace', index: 4 });
    expect(useAppStore.getState().workspaces[3]?.id).toBe('delta');
    expect(useAppStore.getState().workspaces[4]?.id).toBe('epsilon');
  });
});

describe('SidebarRail workspace drag-and-drop, keyboard, menu, and shortcut sync', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalState = useAppStore.getInitialState();
  const selectWorkspace = vi.fn().mockResolvedValue(undefined);
  const navigateToWorkspace = vi.fn().mockResolvedValue(undefined);

  function render(mobileOpen = false) {
    act(() => root.render(createElement(SidebarRail, { mobileOpen })));
  }

  function el(testId: string): HTMLElement {
    const found = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    if (!found) throw new Error(`Missing element [data-testid="${testId}"]`);
    return found;
  }

  function renderedWorkspaceOrder(): string[] {
    return Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="workspace-row-"]')).map(
      (node) => node.getAttribute('data-testid')!.replace('workspace-row-', ''),
    );
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    resetWorkspaceSync();
    useAppStore.setState({
      ...originalState,
      locale: 'en',
      railCollapsed: false,
      activeView: 'panes',
      activeMachineId: 'local',
      daemonUrl: 'http://127.0.0.1:24042',
      activeWorkspaceId: alpha.id,
      activeWorkspace: alpha,
      workspaces: [alpha, beta, gamma],
      selectWorkspace,
      navigateToWorkspace,
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    resetWorkspaceSync();
    useAppStore.setState(originalState, true);
    localStorage.clear();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as unknown as { twentyFourHours?: unknown }).twentyFourHours;
  });

  it('supports drag-and-drop reordering in expanded mode with before/after indicators, closes open menu, and avoids accidental click', () => {
    render();
    const alphaRow = el('workspace-row-alpha');
    const gammaRow = el('workspace-row-gamma');
    expect(alphaRow.getAttribute('draggable')).toBe('true');
    expect(alphaRow.className).toContain('mac-titlebar-no-drag');
    expect(alphaRow.className).toContain('win-titlebar-no-drag');
    mockRowRect(alphaRow, 100, 32);
    mockRowRect(gammaRow, 164, 32);

    // Open menu on alpha first; starting drag must close it automatically
    act(() => el('sidebar-workspace-menu-trigger-alpha').click());
    expect(document.querySelector('[data-testid="sidebar-workspace-menu-alpha"]')).not.toBeNull();

    const dt = createMockDataTransfer();
    dispatchDragEvent(gammaRow, 'dragstart', { dataTransfer: dt });
    expect(document.querySelector('[data-testid="sidebar-workspace-menu-alpha"]')).toBeNull();
    expect(dt.getData(WORKSPACE_DRAG_MIME)).toBe('gamma');
    expect(dt.effectAllowed).toBe('move');
    expect(el('workspace-row-gamma').getAttribute('data-dragging')).toBe('true');
    expect(el('workspace-row-gamma').className).toContain('opacity-50');

    // Drag over upper half of alpha -> before indicator
    const overBefore = dispatchDragEvent(alphaRow, 'dragover', { dataTransfer: dt, clientY: 108 });
    expect(overBefore.defaultPrevented).toBe(true);
    const indicatorBefore = el('workspace-drop-indicator-alpha');
    expect(indicatorBefore.getAttribute('data-drop-edge')).toBe('before');
    expect(indicatorBefore.className).toContain('bg-[var(--accent-fg)]');
    expect(indicatorBefore.className).toContain('forced-colors:bg-[Highlight]');

    // Drop on upper half of alpha -> gamma moves before alpha
    dispatchDragEvent(alphaRow, 'drop', { dataTransfer: dt, clientY: 108 });
    expect(renderedWorkspaceOrder()).toEqual(['gamma', 'alpha', 'beta']);
    expect(document.querySelector('[data-testid^="workspace-drop-indicator-"]')).toBeNull();
    expect(el('workspace-row-gamma').getAttribute('data-dragging')).toBeNull();

    // Dragging must not accidentally select or switch workspace
    expect(navigateToWorkspace).not.toHaveBeenCalled();
    expect(selectWorkspace).not.toHaveBeenCalled();

    // Now drag gamma to bottom half of beta -> after indicator moves gamma to end
    const betaRow = el('workspace-row-beta');
    mockRowRect(betaRow, 164, 32);
    const dt2 = createMockDataTransfer();
    dispatchDragEvent(el('workspace-row-gamma'), 'dragstart', { dataTransfer: dt2 });
    dispatchDragEvent(betaRow, 'dragover', { dataTransfer: dt2, clientY: 188 });
    expect(el('workspace-drop-indicator-beta').getAttribute('data-drop-edge')).toBe('after');
    dispatchDragEvent(betaRow, 'drop', { dataTransfer: dt2, clientY: 188 });
    expect(renderedWorkspaceOrder()).toEqual(['alpha', 'beta', 'gamma']);
    expect(document.querySelector('[data-testid^="workspace-drop-indicator-"]')).toBeNull();
  });

  it('supports drag-and-drop reordering in collapsed icon rail mode and cleans up indicator on dragend cancel', () => {
    useAppStore.setState({ railCollapsed: true });
    render();
    const alphaRow = el('workspace-row-alpha');
    const betaRow = el('workspace-row-beta');
    const gammaRow = el('workspace-row-gamma');
    expect(alphaRow.getAttribute('draggable')).toBe('true');
    mockRowRect(alphaRow, 60, 32);
    mockRowRect(betaRow, 94, 32);
    mockRowRect(gammaRow, 128, 32);

    // Cancelled drag clears indicator and opacity on dragend
    const cancelDt = createMockDataTransfer();
    dispatchDragEvent(alphaRow, 'dragstart', { dataTransfer: cancelDt });
    dispatchDragEvent(gammaRow, 'dragover', { dataTransfer: cancelDt, clientY: 150 });
    expect(el('workspace-drop-indicator-gamma').getAttribute('data-drop-edge')).toBe('after');
    dispatchDragEvent(alphaRow, 'dragend', { dataTransfer: cancelDt });
    expect(document.querySelector('[data-testid^="workspace-drop-indicator-"]')).toBeNull();
    expect(el('workspace-row-alpha').getAttribute('data-dragging')).toBeNull();
    expect(renderedWorkspaceOrder()).toEqual(['alpha', 'beta', 'gamma']);

    // Completed drag moves alpha after gamma
    const dt = createMockDataTransfer();
    dispatchDragEvent(alphaRow, 'dragstart', { dataTransfer: dt });
    dispatchDragEvent(gammaRow, 'dragover', { dataTransfer: dt, clientY: 150 });
    dispatchDragEvent(gammaRow, 'drop', { dataTransfer: dt, clientY: 150 });
    expect(renderedWorkspaceOrder()).toEqual(['beta', 'gamma', 'alpha']);
  });

  it('ignores external text/file and Kanban task-card drags without custom workspace MIME', () => {
    render();
    const alphaRow = el('workspace-row-alpha');
    mockRowRect(alphaRow, 100, 32);

    // External Kanban card uses text/plain
    const kanbanDt = createMockDataTransfer({ 'text/plain': 'task_123' });
    const overKanban = dispatchDragEvent(alphaRow, 'dragover', { dataTransfer: kanbanDt, clientY: 108 });
    expect(overKanban.defaultPrevented).toBe(false);
    expect(document.querySelector('[data-testid^="workspace-drop-indicator-"]')).toBeNull();
    const dropKanban = dispatchDragEvent(alphaRow, 'drop', { dataTransfer: kanbanDt, clientY: 108 });
    expect(dropKanban.defaultPrevented).toBe(false);
    expect(renderedWorkspaceOrder()).toEqual(['alpha', 'beta', 'gamma']);

    // External file drag uses Files
    const fileDt = createMockDataTransfer({}, ['Files']);
    const overFile = dispatchDragEvent(alphaRow, 'dragover', { dataTransfer: fileDt, clientY: 108 });
    expect(overFile.defaultPrevented).toBe(false);
    expect(document.querySelector('[data-testid^="workspace-drop-indicator-"]')).toBeNull();
  });

  it('disables draggable when only one workspace exists or when the row is renaming', () => {
    render();
    // Open rename on alpha -> alpha row must disable draggable while beta stays draggable
    act(() => el('sidebar-workspace-menu-trigger-alpha').click());
    act(() => el('sidebar-workspace-menu-rename-alpha').click());
    expect(el('workspace-row-alpha').getAttribute('draggable')).toBe('false');
    expect(el('workspace-row-beta').getAttribute('draggable')).toBe('true');

    // Cancel rename -> alpha draggable again
    act(() => el('sidebar-workspace-rename-cancel-alpha').click());
    expect(el('workspace-row-alpha').getAttribute('draggable')).toBe('true');

    // Single workspace -> draggable disabled and menu hides Move up / Move down
    act(() => {
      useAppStore.setState({ workspaces: [alpha], activeWorkspaceId: alpha.id, activeWorkspace: alpha });
    });
    expect(el('workspace-row-alpha').getAttribute('draggable')).toBe('false');
    act(() => el('sidebar-workspace-menu-trigger-alpha').click());
    expect(document.querySelector('[data-testid="sidebar-workspace-menu-move-up-alpha"]')).toBeNull();
    expect(document.querySelector('[data-testid="sidebar-workspace-menu-move-down-alpha"]')).toBeNull();
  });

  it('supports Alt+ArrowUp/Down keyboard reorder with focus retention while preserving ArrowLeft/ArrowRight', () => {
    render();
    const betaOption = el('workspace-option-beta');
    act(() => betaOption.focus());
    expect(document.activeElement).toBe(betaOption);

    // ArrowRight still expands beta without reordering
    act(() => {
      betaOption.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
      );
    });
    expect(el('workspace-option-beta').getAttribute('aria-expanded')).toBe('true');
    expect(renderedWorkspaceOrder()).toEqual(['alpha', 'beta', 'gamma']);

    // Alt+ArrowUp moves beta to first and keeps focus on beta
    act(() => {
      el('workspace-option-beta').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(renderedWorkspaceOrder()).toEqual(['beta', 'alpha', 'gamma']);
    expect(document.activeElement).toBe(el('workspace-option-beta'));

    // Alt+ArrowDown moves beta back down and keeps focus on beta
    act(() => {
      el('workspace-option-beta').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(renderedWorkspaceOrder()).toEqual(['alpha', 'beta', 'gamma']);
    expect(document.activeElement).toBe(el('workspace-option-beta'));

    // Also works in collapsed icon rail mode
    act(() => useAppStore.setState({ railCollapsed: true }));
    act(() => el('workspace-option-gamma').focus());
    act(() => {
      el('workspace-option-gamma').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(renderedWorkspaceOrder()).toEqual(['alpha', 'gamma', 'beta']);
    expect(document.activeElement).toBe(el('workspace-option-gamma'));
  });

  it('provides localized Move up / Move down in workspace menu with boundary disabled states and updates Alt+1..9 sync', () => {
    // Check macOS shortcut glyph parity too
    (window as unknown as { twentyFourHours?: { platform: string } }).twentyFourHours = {
      platform: 'darwin',
    };
    render();

    // First item (alpha): Move up disabled, Move down enabled
    act(() => el('sidebar-workspace-menu-trigger-alpha').click());
    const alphaUp = el('sidebar-workspace-menu-move-up-alpha') as HTMLButtonElement;
    const alphaDown = el('sidebar-workspace-menu-move-down-alpha') as HTMLButtonElement;
    expect(alphaUp.disabled).toBe(true);
    expect(alphaDown.disabled).toBe(false);
    expect(alphaUp.textContent).toContain('Move up');
    expect(alphaUp.textContent).toContain('⌥↑');
    expect(alphaDown.textContent).toContain('Move down');
    expect(alphaDown.textContent).toContain('⌥↓');

    // Switch to zh-CN to verify symmetric bilingual copy
    act(() => useAppStore.setState({ locale: 'zh-CN' }));
    expect(el('sidebar-workspace-menu-move-up-alpha').textContent).toContain('上移');
    expect(el('sidebar-workspace-menu-move-down-alpha').textContent).toContain('下移');

    // Click Move down on alpha -> [beta, alpha, gamma] and focus follows alpha
    act(() => el('sidebar-workspace-menu-move-down-alpha').click());
    expect(renderedWorkspaceOrder()).toEqual(['beta', 'alpha', 'gamma']);
    expect(document.activeElement).toBe(el('workspace-option-alpha'));

    // Last item (gamma): Move up enabled, Move down disabled
    act(() => el('sidebar-workspace-menu-trigger-gamma').click());
    const gammaUp = el('sidebar-workspace-menu-move-up-gamma') as HTMLButtonElement;
    const gammaDown = el('sidebar-workspace-menu-move-down-gamma') as HTMLButtonElement;
    expect(gammaUp.disabled).toBe(false);
    expect(gammaDown.disabled).toBe(true);

    // Move gamma up -> [beta, gamma, alpha]
    act(() => gammaUp.click());
    expect(renderedWorkspaceOrder()).toEqual(['beta', 'gamma', 'alpha']);

    // Verify Alt+1..3 hints and global shortcut resolution align with the new single-source-of-truth order
    expect(el('workspace-option-beta').getAttribute('aria-label')).toContain('(Alt+1)');
    expect(el('workspace-option-gamma').getAttribute('aria-label')).toContain('(Alt+2)');
    expect(el('workspace-option-alpha').getAttribute('aria-label')).toContain('(Alt+3)');

    const alt1 = resolveGlobalAppShortcut(
      { key: '1', code: 'Digit1', altKey: true, ctrlKey: false, metaKey: false, shiftKey: false },
      false,
    );
    expect(alt1).toEqual({ type: 'select-workspace', index: 0 });
    const targetWorkspace =
      alt1 && typeof alt1 === 'object' && alt1.type === 'select-workspace'
        ? useAppStore.getState().workspaces[alt1.index]
        : undefined;
    expect(targetWorkspace?.id).toBe('beta');
  });

  it.each([
    { platform: 'linux', expectedUp: 'Alt+↑', expectedDown: 'Alt+↓' },
    { platform: 'win32', expectedUp: 'Alt+↑', expectedDown: 'Alt+↓' },
    { platform: 'darwin', expectedUp: '⌥↑', expectedDown: '⌥↓' },
  ] as const)(
    'maintains three-platform drag & menu shortcut parity on $platform',
    ({ platform, expectedUp, expectedDown }) => {
      (window as unknown as { twentyFourHours?: { platform: string } }).twentyFourHours = {
        platform,
      };
      render();
      const row = el('workspace-row-beta');
      expect(row.getAttribute('draggable')).toBe('true');
      expect(row.className).toContain('mac-titlebar-no-drag');
      expect(row.className).toContain('win-titlebar-no-drag');

      act(() => el('sidebar-workspace-menu-trigger-beta').click());
      expect(el('sidebar-workspace-menu-move-up-beta').textContent).toContain(expectedUp);
      expect(el('sidebar-workspace-menu-move-down-beta').textContent).toContain(expectedDown);
    },
  );

  it('drops onto an expanded workspace child-pane area with no dead zone and renders after-indicator at the outer group bottom', () => {
    render();
    // Alpha is active and expanded by default, showing live-agent-alpha-dev below workspace-row-alpha
    const alphaGroup = el('workspace-group-alpha');
    const alphaRow = el('workspace-row-alpha');
    const alphaChildPane = el('live-agent-alpha-dev');
    const gammaRow = el('workspace-row-gamma');
    expect(alphaChildPane.getAttribute('draggable')).not.toBe('true');
    mockRowRect(alphaRow, 100, 32); // midpoint = 116
    mockRowRect(gammaRow, 240, 32);

    const dt = createMockDataTransfer();
    dispatchDragEvent(gammaRow, 'dragstart', { dataTransfer: dt });

    // Hover lower half of alpha header row -> indicator renders inside outer workspace-group-alpha, not inside workspace-row-alpha
    dispatchDragEvent(alphaRow, 'dragover', { dataTransfer: dt, clientY: 124 });
    const indicatorOnHeader = el('workspace-drop-indicator-alpha');
    expect(indicatorOnHeader.getAttribute('data-drop-edge')).toBe('after');
    expect(indicatorOnHeader.parentElement).toBe(alphaGroup);
    expect(alphaRow.contains(indicatorOnHeader)).toBe(false);

    // Moving from header row into expanded child pane does not clear the indicator (no dead zone)
    dispatchDragEvent(alphaRow, 'dragleave', {
      dataTransfer: dt,
      clientY: 160,
      relatedTarget: alphaChildPane,
    });
    expect(document.querySelector('[data-testid="workspace-drop-indicator-alpha"]')).not.toBeNull();

    // Dragging directly over the expanded child pane area keeps edge='after' and drop succeeds
    const overChild = dispatchDragEvent(alphaChildPane, 'dragover', {
      dataTransfer: dt,
      clientY: 176,
    });
    expect(overChild.defaultPrevented).toBe(true);
    expect(el('workspace-drop-indicator-alpha').getAttribute('data-drop-edge')).toBe('after');
    expect(el('workspace-drop-indicator-alpha').parentElement).toBe(alphaGroup);

    dispatchDragEvent(alphaChildPane, 'drop', { dataTransfer: dt, clientY: 176 });
    expect(renderedWorkspaceOrder()).toEqual(['alpha', 'gamma', 'beta']);
    expect(document.querySelector('[data-testid^="workspace-drop-indicator-"]')).toBeNull();
  });

  it('suppresses synthetic click immediately after drop until the macrotask timer clears', () => {
    vi.useFakeTimers();
    try {
      render();
      const alphaRow = el('workspace-row-alpha');
      const gammaRow = el('workspace-row-gamma');
      mockRowRect(alphaRow, 100, 32);
      mockRowRect(gammaRow, 164, 32);

      const dt = createMockDataTransfer();
      dispatchDragEvent(gammaRow, 'dragstart', { dataTransfer: dt });
      dispatchDragEvent(alphaRow, 'drop', { dataTransfer: dt, clientY: 108 });
      expect(renderedWorkspaceOrder()).toEqual(['gamma', 'alpha', 'beta']);

      // Immediate synthetic click in the same turn is ignored
      act(() => el('workspace-option-gamma').click());
      expect(navigateToWorkspace).not.toHaveBeenCalled();

      // After setTimeout(..., 0) runs, normal clicks resume immediately
      act(() => {
        vi.advanceTimersByTime(0);
      });
      act(() => el('workspace-option-gamma').click());
      expect(navigateToWorkspace).toHaveBeenCalledWith('gamma', expect.any(Function));
    } finally {
      vi.useRealTimers();
    }
  });

  it('measures real workspace menu height in a short viewport (640px) and flips/clamps so bottom <= viewportH - 8', () => {
    const prevInnerHeight = window.innerHeight;
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerHeight', { value: 640, configurable: true });
    Object.defineProperty(window, 'innerWidth', { value: 960, configurable: true });
    try {
      render();
      const trigger = el('sidebar-workspace-menu-trigger-gamma') as HTMLButtonElement;
      // Position trigger near the lower area where an initial 196px estimate fits below (426 + 4 + 196 = 626 <= 632)
      // while a real 18px-font menu height of 244px would overflow (426 + 4 + 244 = 674 > 632).
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        top: 400,
        bottom: 426,
        left: 180,
        right: 204,
        width: 24,
        height: 26,
        x: 180,
        y: 400,
        toJSON: () => ({}),
      } as DOMRect);

      const measuredHeight = 244;
      const protoSpy = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockImplementation(function (this: HTMLElement) {
          if (this.getAttribute('data-testid') === 'sidebar-workspace-menu-gamma') {
            return {
              top: 0,
              bottom: measuredHeight,
              left: 0,
              right: 192,
              width: 192,
              height: measuredHeight,
              x: 0,
              y: 0,
              toJSON: () => ({}),
            } as DOMRect;
          }
          if (this === trigger) {
            return {
              top: 400,
              bottom: 426,
              left: 180,
              right: 204,
              width: 24,
              height: 26,
              x: 180,
              y: 400,
              toJSON: () => ({}),
            } as DOMRect;
          }
          return {
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
            width: 0,
            height: 0,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect;
        });

      act(() => trigger.click());
      protoSpy.mockRestore();

      const menu = el('sidebar-workspace-menu-gamma');
      const top = Number.parseFloat(menu.style.top);
      expect(top).toBeGreaterThanOrEqual(8);
      expect(top + measuredHeight).toBeLessThanOrEqual(640 - 8);
      // Should flip cleanly above triggerTop (400 - 244 - 4 = 152)
      expect(top).toBe(152);
      expect(menu.className).toContain('max-h-[calc(100dvh-16px)]');
      expect(menu.className).toContain('overflow-y-auto');
    } finally {
      Object.defineProperty(window, 'innerHeight', { value: prevInnerHeight, configurable: true });
      Object.defineProperty(window, 'innerWidth', { value: prevInnerWidth, configurable: true });
    }
  });

  it('re-focuses the first menuitem when pressing ArrowDown on the trigger while its workspace menu is already open', async () => {
    const flushRaf = () =>
      act(async () => {
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      });

    render();
    const trigger = el('sidebar-workspace-menu-trigger-beta') as HTMLButtonElement;
    act(() => trigger.focus());

    // Open menu via click -> focuses first item (Rename)
    act(() => trigger.click());
    await flushRaf();
    const renameBtn = el('sidebar-workspace-menu-rename-beta');
    expect(document.activeElement).toBe(renameBtn);

    // Return focus to trigger while menu remains open, then press ArrowDown -> must re-focus first menuitem
    act(() => trigger.focus());
    expect(document.activeElement).toBe(trigger);
    act(() => {
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      );
    });
    await flushRaf();
    expect(document.querySelector('[data-testid="sidebar-workspace-menu-beta"]')).not.toBeNull();
    expect(document.activeElement).toBe(renameBtn);
  });

  it('recomputes and flips open workspace menu on window resize from 900px down to 640px so bottom <= viewportH - 8', () => {
    const prevInnerHeight = window.innerHeight;
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
    Object.defineProperty(window, 'innerWidth', { value: 960, configurable: true });
    const measuredHeight = 244;
    let triggerTop = 440;
    let triggerBottom = 466;
    const protoSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const testId = this.getAttribute('data-testid');
        if (testId === 'sidebar-workspace-menu-gamma') {
          return {
            top: 0,
            bottom: measuredHeight,
            left: 0,
            right: 192,
            width: 192,
            height: measuredHeight,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect;
        }
        if (testId === 'sidebar-workspace-menu-trigger-gamma') {
          return {
            top: triggerTop,
            bottom: triggerBottom,
            left: 180,
            right: 204,
            width: 24,
            height: triggerBottom - triggerTop,
            x: 180,
            y: triggerTop,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          top: 0,
          bottom: 0,
          left: 0,
          right: 0,
          width: 0,
          height: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      });
    try {
      render();
      const trigger = el('sidebar-workspace-menu-trigger-gamma') as HTMLButtonElement;
      act(() => trigger.click());

      // In 900px tall window, menu opens cleanly below trigger (466 + 4 = 470, bottom = 714 <= 892)
      const menu = el('sidebar-workspace-menu-gamma');
      expect(Number.parseFloat(menu.style.top)).toBe(470);

      // Shrink window height to 640px while menu stays open and fire resize
      Object.defineProperty(window, 'innerHeight', { value: 640, configurable: true });
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });

      const flippedTop = Number.parseFloat(el('sidebar-workspace-menu-gamma').style.top);
      expect(flippedTop).toBe(192); // 440 - 244 - 4
      expect(flippedTop).toBeGreaterThanOrEqual(8);
      expect(flippedTop + measuredHeight).toBeLessThanOrEqual(640 - 8);
    } finally {
      protoSpy.mockRestore();
      Object.defineProperty(window, 'innerHeight', { value: prevInnerHeight, configurable: true });
      Object.defineProperty(window, 'innerWidth', { value: prevInnerWidth, configurable: true });
    }
  });
});
