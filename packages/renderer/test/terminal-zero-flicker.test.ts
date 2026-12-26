// @vitest-environment jsdom
import {
  DEFAULT_GIT_COMMITS_LIMIT,
  type PaneConfig,
  type PaneRuntimeState,
  type WorkspaceConfig,
  type WorkspaceGitCommitSummary,
  type WorkspaceSnapshotResponse,
} from '@24hours/shared';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { PanesView } from '../src/components/panes/PanesView';
import { WorkspaceCommitsPanel } from '../src/components/panes/WorkspaceCommitsPanel';
import {
  TerminalView,
  clearPersistedTerminalScrollCache,
  shouldRetainWebgl,
} from '../src/components/panes/TerminalView';
import {
  MAX_ACTIVE_WEBGL_CONTEXTS,
  WebglContextPool,
  webglContextPool,
} from '../src/components/panes/webglPool';
import {
  MAX_WARM_WORKSPACES,
  resetWorkspaceSync,
  selectPaneRuntimeFromState,
  useAppStore,
} from '../src/store/appStore';
import type { TwentyFourHoursBridge } from '../src/vite-env';

const webgl = vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  return {
    activate: vi.fn(),
    dispose: vi.fn(),
    onContextLoss: vi.fn<(listener: () => void) => void>(),
  };
});

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    activate = webgl.activate;
    dispose = webgl.dispose;
    onContextLoss = webgl.onContextLoss;
  },
}));

function makeWorkspace(id: string, panes: PaneConfig[]): WorkspaceConfig {
  return {
    id,
    name: `Workspace ${id}`,
    repoPath: `/repo/${id}`,
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    panes,
    patrols: [],
    autoStartPanes: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makePane(
  workspaceId: string,
  id: string,
  name: string,
  role: PaneConfig['role'],
  order: number,
  tab?: string,
): PaneConfig {
  return {
    id,
    workspaceId,
    name,
    role,
    adapterId: 'shell',
    tab,
    permissionScope: role === 'dev' ? 'workspace-write' : 'read-only',
    autoRestart: true,
    persistent: true,
    order,
  };
}

function makeRuntime(
  cfg: PaneConfig,
  overrides: Partial<PaneRuntimeState> = {},
): PaneRuntimeState {
  return {
    paneId: cfg.id,
    workspaceId: cfg.workspaceId,
    name: cfg.name,
    role: cfg.role,
    adapterId: cfg.adapterId,
    status: 'idle',
    statusSource: 'manual',
    pid: 1000 + cfg.order,
    cwd: `/repo/${cfg.workspaceId}`,
    cols: 100,
    rows: 30,
    restartCount: 0,
    stalled: false,
    ...overrides,
  };
}

function makeSnapshot(
  ws: WorkspaceConfig,
  runtimes?: PaneRuntimeState[],
): WorkspaceSnapshotResponse {
  return {
    workspace: ws,
    panes: runtimes ?? ws.panes.map((p) => makeRuntime(p)),
    tasks: [],
    handoffs: [],
    handoffTotal: 0,
    patrols: [],
    recentPatrolRuns: [],
    alerts: [],
  };
}

describe('WebglContextPool bounded LRU cache', () => {
  it('defaults to capacity 8, evicts LRU invisible panes over cap, preserves MRU hidden panes, and never thrashes all-visible panes', () => {
    expect(MAX_ACTIVE_WEBGL_CONTEXTS).toBe(8);
    const pool = new WebglContextPool(3);
    const evicted: string[] = [];

    const evictFor = (id: string) => () => {
      evicted.push(id);
    };

    expect(pool.acquire('p1', { visible: true, evict: evictFor('p1') })).toBe(true);
    expect(pool.acquire('p2', { visible: true, evict: evictFor('p2') })).toBe(true);
    expect(pool.acquire('p3', { visible: true, evict: evictFor('p3') })).toBe(true);
    expect(pool.size).toBe(3);

    // All 3 slots are visible -> 4th pane stays on DOM without thrashing visible panes
    expect(pool.acquire('p4', { visible: true, evict: evictFor('p4') })).toBe(false);
    expect(evicted).toEqual([]);
    expect(pool.getActiveIds()).toEqual(['p1', 'p2', 'p3']);

    // Hide p1 first, then hide p2 -> p1 is LRU invisible, p2 is MRU invisible
    pool.touch('p1', false);
    pool.touch('p2', false);
    expect(pool.getActiveIds()).toEqual(['p3', 'p1', 'p2']);

    // Acquiring p4 evicts LRU invisible p1 while keeping visible p3 and newer hidden p2
    expect(pool.acquire('p4', { visible: true, evict: evictFor('p4') })).toBe(true);
    expect(evicted).toEqual(['p1']);
    expect(pool.has('p1')).toBe(false);
    expect(pool.getActiveIds()).toEqual(['p3', 'p2', 'p4']);

    // Release ignores mismatched stale callbacks and removes on matching callback
    const p5Evict = evictFor('p5');
    expect(pool.acquire('p5', { visible: true, evict: p5Evict })).toBe(true);
    expect(evicted).toEqual(['p1', 'p2']);
    expect(pool.release('p5', () => {})).toBe(false);
    expect(pool.has('p5')).toBe(true);
    expect(pool.release('p5', p5Evict)).toBe(true);
    expect(pool.has('p5')).toBe(false);

    // evictAll disposes every remaining slot cleanly
    pool.evictAll();
    expect(pool.size).toBe(0);
    expect(evicted).toEqual(['p1', 'p2', 'p3', 'p4']);
  });

  it('notifies sibling resident entries when notifyTextureAtlasCleared fires while preserving callbacks across touch', () => {
    const pool = new WebglContextPool(4);
    const invalidated: string[] = [];
    pool.acquire('p1', {
      visible: false,
      evict: () => {},
      onAtlasInvalidated: () => invalidated.push('p1'),
    });
    pool.acquire('p2', {
      visible: true,
      evict: () => {},
      onAtlasInvalidated: () => invalidated.push('p2'),
    });

    pool.touch('p1', true);
    pool.notifyTextureAtlasCleared('p2');
    expect(invalidated).toEqual(['p1']);
  });

  it('preserves LRU order when already-invisible entries are touched invisible again and notifies on slot availability', () => {
    const pool = new WebglContextPool(8);
    const ids = ['8', '2', '3', '4', '5', '6', '1', '7'];
    for (const id of ids) {
      pool.acquire(id, { visible: id === '7', evict: () => {} });
    }
    expect(pool.getActiveIds()).toEqual(['8', '2', '3', '4', '5', '6', '1', '7']);

    // Simulate document.hidden = true running effects in mount order 1..8
    let slotAvailableCount = 0;
    const unsub = pool.onSlotAvailable(() => {
      slotAvailableCount += 1;
    });
    for (const id of ['1', '2', '3', '4', '5', '6', '7', '8']) {
      pool.touch(id, false);
    }
    expect(slotAvailableCount).toBe(1); // Only '7' transitioned visible -> invisible
    expect(pool.getActiveIds()).toEqual(['8', '2', '3', '4', '5', '6', '1', '7']);

    // Simulate document.hidden = false restoring only '7' to visible
    for (const id of ['1', '2', '3', '4', '5', '6', '7', '8']) {
      pool.touch(id, id === '7');
    }
    expect(pool.getActiveIds()).toEqual(['8', '2', '3', '4', '5', '6', '1', '7']);

    // Acquiring 9th pane must evict '8' (true LRU), NOT '1'!
    const evicted: string[] = [];
    pool.acquire('8', { visible: false, evict: () => evicted.push('8') });
    expect(pool.getActiveIds()).toEqual(['8', '2', '3', '4', '5', '6', '1', '7']);
    expect(pool.acquire('9', { visible: true, evict: () => {} })).toBe(true);
    expect(evicted).toEqual(['8']);
    expect(pool.has('8')).toBe(false);
    expect(pool.has('1')).toBe(true);
    unsub();
  });
});

describe('Zero-flicker geometry-preserving hiding, WebGL LRU retention, silent visibility return, and multi-workspace warm stages', () => {
  let host: HTMLDivElement;
  let root: Root;
  let prevBridge: TwentyFourHoursBridge | undefined;
  let frameId = 0;
  let frameTime = 0;
  let frames = new Map<number, FrameRequestCallback>();
  let grid = { cols: 100, rows: 30 };
  let compactViewport = false;
  let overlayViewport = false;
  let docHidden = false;
  const originalState = useAppStore.getInitialState();
  const hadScrollIntoView = Boolean(Element.prototype.scrollIntoView);

  function flushFrames(elapsed = 16) {
    act(() => {
      frameTime += elapsed;
      for (const [id, cb] of [...frames]) {
        if (frames.delete(id)) cb(frameTime);
      }
    });
  }

  function settleFrames() {
    flushFrames(16);
    flushFrames(16);
    flushFrames(160);
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    prevBridge = window.twentyFourHours;
    window.twentyFourHours = { isElectron: true, platform: 'linux' };
    frameId = 0;
    frameTime = 0;
    frames = new Map();
    grid = { cols: 100, rows: 30 };
    compactViewport = false;
    overlayViewport = false;
    docHidden = false;

    if (!hadScrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.set(++frameId, cb);
      return frameId;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id);
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('matchMedia', (query: string) => ({
      media: query,
      matches:
        (query === '(max-width: 639px)' && compactViewport) ||
        (query === '(width < 80rem)' && overlayViewport),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => docHidden);
    vi.spyOn(Terminal.prototype, 'open').mockImplementation((container) => {
      Object.defineProperties(container, {
        offsetWidth: { configurable: true, get: () => 800 },
        offsetHeight: { configurable: true, get: () => 600 },
      });
    });
    vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockImplementation(() => ({ ...grid }));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          width: 1000,
          height: 600,
          top: 0,
          left: 0,
          right: 1000,
          bottom: 600,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect,
    );
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    vi.spyOn(wsClient, 'disconnect').mockImplementation(() => {});
    vi.spyOn(wsClient, 'subscribeWorkspace').mockImplementation(() => {});
    vi.spyOn(wsClient, 'setPaneVisibility').mockReturnValue(true);

    localStorage.clear();
    resetWorkspaceSync();
    clearPersistedTerminalScrollCache();
    webglContextPool.reset();
    wsClient.setPtyStreamingPaused(false);
    webgl.activate.mockClear();
    webgl.dispose.mockClear();
    webgl.onContextLoss.mockClear();

    useAppStore.setState(
      {
        ...originalState,
        locale: 'en',
        activeView: 'panes',
        activeWorkspaceId: null,
        activeWorkspace: null,
        workspaces: [],
        panes: [],
        warmWorkspaceIds: [],
        warmWorkspaceSnapshots: {},
        loadingWorkspaces: false,
        fetchHealth: vi.fn().mockResolvedValue(null),
        fetchAdapters: vi.fn().mockResolvedValue(undefined),
        fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
      },
      true,
    );

    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    resetWorkspaceSync();
    clearPersistedTerminalScrollCache();
    webglContextPool.reset();
    wsClient.setPtyStreamingPaused(false);
    useAppStore.setState(originalState, true);
    if (prevBridge === undefined) {
      delete window.twentyFourHours;
    } else {
      window.twentyFourHours = prevBridge;
    }
    if (!hadScrollIntoView) {
      Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('preserves geometry on hidden tab slots (including fallback rects for unvisited tabs) and emits 0 pty:resize, 0 WebglAddon rebuild, 0 term.refresh, and 0 scroll jiggle across tab/board/window switches', async () => {
    const dev = makePane('ws-1', 'p-dev', 'Dev', 'dev', 0, 'Main');
    const adv = makePane('ws-1', 'p-adv', 'Advisor', 'advisor', 1, 'Main');
    const revA = makePane('ws-1', 'p-rev-a', 'Review A', 'review', 2, 'Review');
    const revB = makePane('ws-1', 'p-rev-b', 'Review B', 'review', 3, 'Review');
    const ws = makeWorkspace('ws-1', [dev, adv, revA, revB]);
    const runtimes = ws.panes.map((p) => makeRuntime(p, { cols: 100, rows: 30 }));

    // Use Windows HiDPI (1.5x) to also verify rescaleOverlappingGlyphs stays steady with 0 churn
    window.twentyFourHours = { isElectron: true, platform: 'win32' };
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, get: () => 1.5 });
    expect(
      shouldRetainWebgl({
        webglUnsupported: false,
        rendererMode: 'auto',
        platform: 'win32',
        devicePixelRatio: 1.5,
      }),
    ).toBe(true);

    const sendResize = vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
    const unsubByPane = new Map<string, ReturnType<typeof vi.fn>>();
    vi.spyOn(wsClient, 'subscribePane').mockImplementation((pid) => {
      const unsub = vi.fn();
      unsubByPane.set(pid, unsub);
      return unsub;
    });
    const refreshSpy = vi.spyOn(Terminal.prototype, 'refresh').mockImplementation(() => {});
    const resizeSpy = vi.spyOn(Terminal.prototype, 'resize');
    const scrollToLineSpy = vi.spyOn(Terminal.prototype, 'scrollToLine');
    const scrollToBottomSpy = vi.spyOn(Terminal.prototype, 'scrollToBottom');

    useAppStore.setState({
      activeView: 'panes',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      panes: runtimes,
      activeWorkspaceTabId: 'group:Main',
      focusedPaneId: dev.id,
      warmWorkspaceIds: [ws.id],
      warmWorkspaceSnapshots: {
        [ws.id]: {
          ...makeSnapshot(ws, runtimes),
          unseenCompletedPaneIds: [],
          pendingPaneActions: {},
          viewState: {
            focusedPaneId: dev.id,
            activeWorkspaceTabId: 'group:Main',
            activePaneTab: 'Main',
            maximizedPaneId: null,
            splitComparePaneId: null,
            changesDrawerOpen: false,
            companionDrawerTab: 'changes',
          },
        },
      },
    });

    act(() => root.render(createElement(App)));
    await act(async () => { await vi.dynamicImportSettled(); });
    settleFrames();

    // Unvisited Review tab slots already have fallback 50%/50% slot geometry + visibility:hidden + inert + aria-hidden (NEVER display:none)
    const devSlot = host.querySelector<HTMLElement>('[data-testid="pane-slot-p-dev"]')!;
    const revASlot = host.querySelector<HTMLElement>('[data-testid="pane-slot-p-rev-a"]')!;
    const revBSlot = host.querySelector<HTMLElement>('[data-testid="pane-slot-p-rev-b"]')!;
    expect(devSlot.dataset.slotVisible).toBe('true');
    expect(devSlot.style.width).toBe('50%');
    expect(revASlot.className.split(/\s+/)).not.toContain('hidden');
    expect(revASlot.dataset.slotVisible).toBe('false');
    expect(revASlot.style.left).toBe('0%');
    expect(revASlot.style.width).toBe('50%');
    expect(revASlot.style.height).toBe('100%');
    expect(revASlot.style.visibility).toBe('hidden');
    expect(revASlot.style.pointerEvents).toBe('none');
    expect(revASlot.style.zIndex).toBe('-1');
    expect(revASlot.hasAttribute('inert')).toBe(true);
    expect(revASlot.getAttribute('aria-hidden')).toBe('true');
    expect(revBSlot.style.left).toBe('50%');
    expect(revBSlot.style.width).toBe('50%');

    // Main tab panes (dev & adv) acquired WebGL
    expect(webgl.activate).toHaveBeenCalledTimes(2);
    expect(webgl.dispose).toHaveBeenCalledTimes(0);

    // Clear counters before testing Main -> Review -> Main, Panes -> Board -> Settings -> Panes, and document.hidden
    sendResize.mockClear();
    refreshSpy.mockClear();
    resizeSpy.mockClear();
    scrollToLineSpy.mockClear();
    scrollToBottomSpy.mockClear();

    // Switch Main -> Review (Review mounts WebGL on first visit; Main retains WebGL with 0 dispose!)
    act(() => useAppStore.getState().selectWorkspaceTab('group:Review'));
    settleFrames();
    expect(devSlot.dataset.slotVisible).toBe('false');
    expect(devSlot.style.width).toBe('50%');
    expect(devSlot.style.visibility).toBe('hidden');
    expect(devSlot.hasAttribute('inert')).toBe(true);
    expect(revASlot.dataset.slotVisible).toBe('true');
    expect(revASlot.style.visibility).toBe('');
    expect(revASlot.hasAttribute('inert')).toBe(false);
    expect(webgl.dispose).toHaveBeenCalledTimes(0);
    expect(webgl.activate).toHaveBeenCalledTimes(4);

    // Now both Main & Review are warm. Clear counters and switch Review -> Main -> Review -> Main!
    sendResize.mockClear();
    refreshSpy.mockClear();
    resizeSpy.mockClear();
    scrollToLineSpy.mockClear();
    scrollToBottomSpy.mockClear();
    webgl.activate.mockClear();
    webgl.dispose.mockClear();

    act(() => useAppStore.getState().selectWorkspaceTab('group:Main'));
    flushFrames();
    flushFrames();
    act(() => useAppStore.getState().selectWorkspaceTab('group:Review'));
    flushFrames();
    flushFrames();
    act(() => useAppStore.getState().selectWorkspaceTab('group:Main'));
    flushFrames();
    flushFrames();

    expect(sendResize).not.toHaveBeenCalled();
    expect(webgl.activate).not.toHaveBeenCalled();
    expect(webgl.dispose).not.toHaveBeenCalled();
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(resizeSpy).not.toHaveBeenCalled();
    expect(scrollToLineSpy).not.toHaveBeenCalled();
    expect(scrollToBottomSpy).not.toHaveBeenCalled();

    // Switch Panes -> Board -> Settings -> Panes: stage uses geometry-preserving visibility:hidden + inert (NEVER display:none)
    const stageWrapper = host.querySelector<HTMLElement>('[data-testid="workspace-stage-ws-1"]')!;
    act(() => useAppStore.getState().setActiveView('board'));
    expect(stageWrapper.className.split(/\s+/)).not.toContain('hidden');
    expect(stageWrapper.dataset.stageVisible).toBe('false');
    expect(stageWrapper.style.visibility).toBe('hidden');
    expect(stageWrapper.style.pointerEvents).toBe('none');
    expect(stageWrapper.style.zIndex).toBe('-1');
    expect(stageWrapper.hasAttribute('inert')).toBe(true);
    expect(stageWrapper.getAttribute('aria-hidden')).toBe('true');
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(host.querySelector('[data-testid="board-view"]')).not.toBeNull();

    act(() => useAppStore.getState().setActiveView('settings'));
    expect(stageWrapper.style.visibility).toBe('hidden');
    expect(stageWrapper.hasAttribute('inert')).toBe(true);

    act(() => useAppStore.getState().setActiveView('panes'));
    flushFrames();
    flushFrames();
    expect(stageWrapper.dataset.stageVisible).toBe('true');
    expect(stageWrapper.style.visibility).toBe('');
    expect(stageWrapper.hasAttribute('inert')).toBe(false);

    // Document hidden -> visible also preserves WebGL and emits 0 resize/refresh/scroll jiggle
    docHidden = true;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    docHidden = false;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    flushFrames();
    flushFrames();

    expect(sendResize).not.toHaveBeenCalled();
    expect(webgl.activate).not.toHaveBeenCalled();
    expect(webgl.dispose).not.toHaveBeenCalled();
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(resizeSpy).not.toHaveBeenCalled();
    expect(scrollToLineSpy).not.toHaveBeenCalled();
    expect(scrollToBottomSpy).not.toHaveBeenCalled();

    // Explicit streaming pause DOES release WebGL cleanly and resumes on unpause
    act(() => wsClient.setPtyStreamingPaused(true));
    expect(webgl.dispose).toHaveBeenCalledTimes(4);
    expect(webglContextPool.size).toBe(0);

    act(() => wsClient.setPtyStreamingPaused(false));
    flushFrames();
    expect(webgl.activate).toHaveBeenCalledTimes(2); // currently visible Main tab panes re-acquire
    expect(webglContextPool.size).toBe(2);

    // Compact viewport (<640px) keeps hidden slots absolute inside <= 100% height so outer scrollbars never stretch
    compactViewport = true;
    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(createElement(PanesView, { workspaceId: ws.id, isVisible: true })));
    const compactHidden = host.querySelector<HTMLElement>('[data-testid="pane-slot-p-rev-a"]')!;
    expect(compactHidden.className).toContain('absolute');
    expect(compactHidden.style.visibility).toBe('hidden');
    expect(compactHidden.style.height).toBe('min(320px, 100%)');
    expect(compactHidden.hasAttribute('inert')).toBe(true);
  });

  it('fast-readies cold mount when store authoritative cols x rows already matches first measured grid while preserving 150ms guard when diverging', () => {
    const sendResize = vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
    const subscribe = vi.spyOn(wsClient, 'subscribePane').mockReturnValue(vi.fn());

    // 1. Authoritative size matches measured grid (100x30) -> subscribes immediately on first measured frame (0ms extra wait!)
    const cfg = makePane('ws-fast', 'p-fast', 'Dev', 'dev', 0);
    useAppStore.setState({
      panes: [makeRuntime(cfg, { cols: 100, rows: 30 })],
    });
    act(() => {
      root.render(
        createElement(TerminalView, {
          paneId: 'p-fast',
          workspaceId: 'ws-fast',
          isFocused: true,
          isPaneVisible: true,
          onFocus: vi.fn(),
        }),
      );
    });
    flushFrames(16); // clears waitForLayout + attaches WebGL
    flushFrames(16); // measures 100x30 === authoritative 100x30 -> subscribes right away!
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(sendResize).toHaveBeenCalledExactlyOnceWith('p-fast', 100, 30);

    // 2. Authoritative size differs from measured grid (160x40 vs 100x30) -> retains 150ms stability wait
    act(() => root.unmount());
    root = createRoot(host);
    sendResize.mockClear();
    subscribe.mockClear();
    useAppStore.setState({
      panes: [makeRuntime(cfg, { paneId: 'p-diverge', cols: 160, rows: 40 })],
    });
    act(() => {
      root.render(
        createElement(TerminalView, {
          paneId: 'p-diverge',
          workspaceId: 'ws-fast',
          isFocused: true,
          isPaneVisible: true,
          onFocus: vi.fn(),
        }),
      );
    });
    flushFrames(16);
    flushFrames(16);
    flushFrames(100);
    expect(subscribe).not.toHaveBeenCalled();
    flushFrames(60);
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  it('keeps up to 6 warm workspaces mounted with isolated per-workspace snapshots, WebGL LRU DOM degradation over 8 panes without replay, LRU eviction on 7th workspace, and full cleanup on delete or host switch', async () => {
    const wsA = makeWorkspace('ws-a', [
      makePane('ws-a', 'a-dev', 'Dev A', 'dev', 0, 'Main'),
      makePane('ws-a', 'a-rev', 'Review A', 'review', 1, 'Review'),
    ]);
    const wsB = makeWorkspace('ws-b', [
      makePane('ws-b', 'b-dev', 'Dev B', 'dev', 0, 'Main'),
      makePane('ws-b', 'b-rev', 'Review B', 'review', 1, 'Main'),
    ]);
    const wsC = makeWorkspace('ws-c', [
      makePane('ws-c', 'c-dev', 'Dev C', 'dev', 0, 'Main'),
      makePane('ws-c', 'c-rev', 'Review C', 'review', 1, 'Main'),
    ]);
    const wsD = makeWorkspace('ws-d', [
      makePane('ws-d', 'd-dev', 'Dev D', 'dev', 0, 'Main'),
      makePane('ws-d', 'd-rev', 'Review D', 'review', 1, 'Main'),
    ]);
    const wsE = makeWorkspace('ws-e', [
      makePane('ws-e', 'e-dev', 'Dev E', 'dev', 0, 'Main'),
      makePane('ws-e', 'e-rev', 'Review E', 'review', 1, 'Main'),
    ]);
    const wsF = makeWorkspace('ws-f', [makePane('ws-f', 'f-dev', 'Dev F', 'dev', 0, 'Main')]);
    const wsG = makeWorkspace('ws-g', [makePane('ws-g', 'g-dev', 'Dev G', 'dev', 0, 'Main')]);
    const allWorkspaces = [wsA, wsB, wsC, wsD, wsE, wsF, wsG];

    const snapsById: Record<string, WorkspaceSnapshotResponse> = {
      'ws-a': makeSnapshot(wsA, [
        makeRuntime(wsA.panes[0]!, { pid: 501, cols: 100, rows: 30, status: 'idle' }),
        makeRuntime(wsA.panes[1]!, { pid: 502, cols: 100, rows: 30, status: 'idle' }),
      ]),
      'ws-b': makeSnapshot(wsB, [
        makeRuntime(wsB.panes[0]!, { pid: 601, cols: 100, rows: 30, status: 'idle' }),
        makeRuntime(wsB.panes[1]!, { pid: 602, cols: 100, rows: 30, status: 'idle' }),
      ]),
      'ws-c': makeSnapshot(wsC, [
        makeRuntime(wsC.panes[0]!, { pid: 701, cols: 100, rows: 30, status: 'idle' }),
        makeRuntime(wsC.panes[1]!, { pid: 702, cols: 100, rows: 30, status: 'idle' }),
      ]),
      'ws-d': makeSnapshot(wsD, [
        makeRuntime(wsD.panes[0]!, { pid: 801, cols: 100, rows: 30, status: 'idle' }),
        makeRuntime(wsD.panes[1]!, { pid: 802, cols: 100, rows: 30, status: 'idle' }),
      ]),
      'ws-e': makeSnapshot(wsE, [
        makeRuntime(wsE.panes[0]!, { pid: 901, cols: 100, rows: 30, status: 'idle' }),
        makeRuntime(wsE.panes[1]!, { pid: 902, cols: 100, rows: 30, status: 'idle' }),
      ]),
      'ws-f': makeSnapshot(wsF, [
        makeRuntime(wsF.panes[0]!, { pid: 1001, cols: 100, rows: 30, status: 'idle' }),
      ]),
      'ws-g': makeSnapshot(wsG, [
        makeRuntime(wsG.panes[0]!, { pid: 1101, cols: 100, rows: 30, status: 'idle' }),
      ]),
    };

    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockImplementation(async (id) => snapsById[id]!);
    vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({ workspaces: allWorkspaces, summaries: {} });

    const sendResize = vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
    const resyncPane = vi.spyOn(wsClient, 'resyncPane').mockReturnValue(true);
    const unsubs = new Map<string, ReturnType<typeof vi.fn>>();
    const subCounts = new Map<string, number>();
    vi.spyOn(wsClient, 'subscribePane').mockImplementation((pid) => {
      subCounts.set(pid, (subCounts.get(pid) ?? 0) + 1);
      const unsub = vi.fn();
      unsubs.set(pid, unsub);
      return unsub;
    });
    const disposeTermSpy = vi.spyOn(Terminal.prototype, 'dispose');
    const resetTermSpy = vi.spyOn(Terminal.prototype, 'reset');
    const refreshTermSpy = vi.spyOn(Terminal.prototype, 'refresh').mockImplementation(() => {});

    expect(MAX_WARM_WORKSPACES).toBe(6);
    useAppStore.setState({ workspaces: allWorkspaces });
    act(() => root.render(createElement(App)));

    // 1. Select Workspace A and switch to Review tab
    await act(async () => {
      await useAppStore.getState().selectWorkspace('ws-a');
    });
    await act(async () => { await vi.dynamicImportSettled(); });
    settleFrames();
    act(() => useAppStore.getState().selectWorkspaceTab('group:Review'));
    settleFrames();

    const stageANodeBefore = host.querySelector<HTMLElement>('[data-testid="workspace-stage-ws-a"]')!;
    expect(stageANodeBefore).not.toBeNull();
    expect(stageANodeBefore.dataset.stageVisible).toBe('true');

    // 2. Switch Workspace A -> Workspace B: A stays mounted, isolated, NOT marked exited, 0 unsubscribe/dispose/reset!
    await act(async () => {
      await useAppStore.getState().selectWorkspace('ws-b');
    });
    settleFrames();

    expect(useAppStore.getState().warmWorkspaceIds).toEqual(['ws-a', 'ws-b']);
    expect(useAppStore.getState().activeWorkspace?.id).toBe('ws-b');
    // Background Workspace A pane runtime strictly resolves from ws-a snapshot (NEVER undefined/exited!)
    const isolatedA = selectPaneRuntimeFromState(useAppStore.getState(), 'a-rev', 'ws-a');
    expect(isolatedA).toMatchObject({ paneId: 'a-rev', workspaceId: 'ws-a', pid: 502, status: 'idle', cols: 100, rows: 30 });
    const cardARev = host.querySelector<HTMLElement>('[data-testid="pane-card-a-rev"]')!;
    expect(cardARev.dataset.paneStatus).toBe('idle');
    expect(unsubs.get('a-dev')).not.toHaveBeenCalled();
    expect(unsubs.get('a-rev')).not.toHaveBeenCalled();
    expect(disposeTermSpy).not.toHaveBeenCalled();
    expect(resetTermSpy).not.toHaveBeenCalled();

    // Background WS pty:status for Workspace A updates A's warm card without touching active B!
    act(() => {
      useAppStore.getState().handleWsEvent({
        type: 'pty:status',
        workspaceId: 'ws-a',
        paneId: 'a-rev',
        state: { ...snapsById['ws-a']!.panes[1]!, status: 'working' },
        ts: '2026-01-01T00:01:00.000Z',
      });
    });
    expect(cardARev.dataset.paneStatus).toBe('working');
    expect(useAppStore.getState().panes.every((p) => p.workspaceId === 'ws-b')).toBe(true);

    // 3. Switch back Workspace B -> Workspace A:
    //    ZERO term.dispose, ZERO pty:unsubscribe, ZERO term.reset, ZERO opacity-0 replay mask, ZERO pty:resize, ZERO WebGL rebuild, ZERO DOM node move!
    sendResize.mockClear();
    resyncPane.mockClear();
    refreshTermSpy.mockClear();
    webgl.activate.mockClear();
    webgl.dispose.mockClear();

    const stageBNodeBefore = host.querySelector<HTMLElement>('[data-testid="workspace-stage-ws-b"]')!;
    await act(async () => {
      await useAppStore.getState().selectWorkspace('ws-a');
    });
    flushFrames();
    flushFrames();

    expect(useAppStore.getState().warmWorkspaceIds).toEqual(['ws-b', 'ws-a']);
    // Preserved Workspace A's Review tab!
    expect(useAppStore.getState().activeWorkspaceTabId).toBe('group:Review');
    expect(useAppStore.getState().focusedPaneId).toBe('a-rev');
    // Same exact DOM nodes & stable sibling order (ws-a still precedes ws-b in DOM)
    const stageANodeAfter = host.querySelector<HTMLElement>('[data-testid="workspace-stage-ws-a"]')!;
    const stageBNodeAfter = host.querySelector<HTMLElement>('[data-testid="workspace-stage-ws-b"]')!;
    expect(stageANodeAfter).toBe(stageANodeBefore);
    expect(stageBNodeAfter).toBe(stageBNodeBefore);
    expect(
      Boolean(stageANodeAfter.compareDocumentPosition(stageBNodeAfter) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(host.querySelector<HTMLElement>('[data-testid="terminal-pane-a-rev"]')?.dataset.replaying).toBeUndefined();
    expect(subCounts.get('a-rev')).toBe(1);
    expect(unsubs.get('a-rev')).not.toHaveBeenCalled();
    expect(unsubs.get('b-dev')).not.toHaveBeenCalled();
    expect(disposeTermSpy).not.toHaveBeenCalled();
    expect(resetTermSpy).not.toHaveBeenCalled();
    expect(sendResize).not.toHaveBeenCalled();
    expect(resyncPane).not.toHaveBeenCalled();
    expect(webgl.activate).not.toHaveBeenCalled();
    expect(webgl.dispose).not.toHaveBeenCalled();
    expect(refreshTermSpy).not.toHaveBeenCalled();

    // 4. Open C, D, E, F -> all 6 workspaces stay simultaneously mounted (MAX_WARM_WORKSPACES=6),
    //    while >8 panes across them cleanly cap WebglContextPool at 8 (LRU background panes degrade to DOM without unmounting/unsubscribing!)
    for (const nextId of ['ws-c', 'ws-d', 'ws-e', 'ws-f'] as const) {
      await act(async () => {
        await useAppStore.getState().selectWorkspace(nextId);
      });
      settleFrames();
    }
    expect(useAppStore.getState().warmWorkspaceIds).toEqual(['ws-b', 'ws-a', 'ws-c', 'ws-d', 'ws-e', 'ws-f']);
    expect(webglContextPool.size).toBeLessThanOrEqual(MAX_ACTIVE_WEBGL_CONTEXTS);
    // Oldest warm workspace B had its WebGL slots evicted to DOM, yet its DOM stage & WS subscriptions stay 100% live!
    expect(host.querySelector('[data-testid="workspace-stage-ws-b"]')).not.toBeNull();
    expect(webglContextPool.has('b-dev')).toBe(false);
    expect(unsubs.get('b-dev')).not.toHaveBeenCalled();
    expect(disposeTermSpy).not.toHaveBeenCalled();

    // Returning to DOM-degraded warm workspace B triggers ZERO unsubscribe / ZERO term.reset / ZERO replay!
    await act(async () => {
      await useAppStore.getState().selectWorkspace('ws-b');
    });
    settleFrames();
    expect(subCounts.get('b-dev')).toBe(1);
    expect(unsubs.get('b-dev')).not.toHaveBeenCalled();
    expect(resetTermSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().warmWorkspaceIds).toEqual(['ws-a', 'ws-c', 'ws-d', 'ws-e', 'ws-f', 'ws-b']);

    // 5. Open 7th workspace G -> exceeds MAX_WARM_WORKSPACES (6), evicting LRU workspace A cleanly!
    await act(async () => {
      await useAppStore.getState().selectWorkspace('ws-g');
    });
    settleFrames();
    expect(useAppStore.getState().warmWorkspaceIds).toEqual(['ws-c', 'ws-d', 'ws-e', 'ws-f', 'ws-b', 'ws-g']);
    expect(useAppStore.getState().warmWorkspaceSnapshots['ws-a']).toBeUndefined();
    expect(host.querySelector('[data-testid="workspace-stage-ws-a"]')).toBeNull();
    expect(unsubs.get('a-dev')).toHaveBeenCalledTimes(1);
    expect(unsubs.get('a-rev')).toHaveBeenCalledTimes(1);
    expect(webglContextPool.has('a-dev')).toBe(false);
    expect(webglContextPool.has('a-rev')).toBe(false);

    // 6. Deleting a warm background workspace (ws-c) removes it immediately and unmounts its stage
    act(() => {
      useAppStore.getState().handleWsEvent({
        type: 'workspace:updated',
        workspaceId: 'ws-c',
        action: 'deleted',
        ts: '2026-01-01T00:02:00.000Z',
      });
    });
    expect(useAppStore.getState().warmWorkspaceIds).toEqual(['ws-d', 'ws-e', 'ws-f', 'ws-b', 'ws-g']);
    expect(host.querySelector('[data-testid="workspace-stage-ws-c"]')).toBeNull();
    expect(unsubs.get('c-dev')).toHaveBeenCalledTimes(1);
    expect(webglContextPool.has('c-dev')).toBe(false);

    // 7. Switching remote machine clears ALL warm workspaces & unmounts all old-host stages cleanly
    act(() => {
      useAppStore.getState().handleMachineStateChange({
        activeMachineId: 'remote-host-2',
        runtime: {
          machineId: 'remote-host-2',
          status: 'disconnected',
          reconnectAttempt: 0,
        },
        daemonInfo: null,
      });
    });
    expect(useAppStore.getState().warmWorkspaceIds).toEqual([]);
    expect(useAppStore.getState().warmWorkspaceSnapshots).toEqual({});
    for (const id of ['ws-d', 'ws-e', 'ws-f', 'ws-b', 'ws-g'] as const) {
      expect(host.querySelector(`[data-testid="workspace-stage-${id}"]`)).toBeNull();
    }
    expect(unsubs.get('b-dev')).toHaveBeenCalledTimes(1);
    expect(unsubs.get('g-dev')).toHaveBeenCalledTimes(1);
    expect(webglContextPool.size).toBe(0);
  });

  it('ignores hidden slots when restoring terminal focus after closing an overlay companion drawer', () => {
    overlayViewport = true;
    const dev = makePane('ws-focus', 'p-dev', 'Dev', 'dev', 0, 'Main');
    const rev = makePane('ws-focus', 'p-rev', 'Review', 'review', 1, 'Review');
    const ws = makeWorkspace('ws-focus', [dev, rev]);
    const runtimes = ws.panes.map((p) => makeRuntime(p));

    vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
    vi.spyOn(wsClient, 'subscribePane').mockReturnValue(vi.fn());

    // Active tab is Review (p-rev), while p-dev appears EARLIER in DOM as a geometry-preserving hidden slot
    useAppStore.setState({
      activeView: 'panes',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      panes: runtimes,
      activeWorkspaceTabId: 'group:Review',
      focusedPaneId: rev.id,
      changesDrawerOpen: true,
      companionDrawerTab: 'files',
    });

    act(() => root.render(createElement(PanesView, { workspaceId: ws.id, isVisible: true })));

    // Inject helper textareas into BOTH slots (hidden p-dev first in DOM, visible p-rev second)
    const devHost = host.querySelector<HTMLElement>('[data-testid="terminal-pane-p-dev"]')!;
    const revHost = host.querySelector<HTMLElement>('[data-testid="terminal-pane-p-rev"]')!;
    const hiddenTextarea = document.createElement('textarea');
    hiddenTextarea.className = 'xterm-helper-textarea';
    devHost.appendChild(hiddenTextarea);
    const visibleTextarea = document.createElement('textarea');
    visibleTextarea.className = 'xterm-helper-textarea';
    revHost.appendChild(visibleTextarea);

    // Close overlay drawer -> focus MUST land inside visible p-rev slot, NEVER hidden p-dev!
    act(() => useAppStore.getState().setChangesDrawerOpen(false));
    expect(document.activeElement).toBe(visibleTextarea);
    expect(document.activeElement).not.toBe(hiddenTextarea);
  });

  it('evicts the LRU invisible pane WebGL context when >8 panes acquire WebGL across tabs and re-attaches cleanly on return', () => {
    const panes: PaneConfig[] = [];
    for (let i = 1; i <= 9; i += 1) {
      panes.push(
        makePane('ws-cap', `p-${i}`, `Pane ${i}`, 'dev', i - 1, `Tab${i}`),
      );
    }
    const ws = makeWorkspace('ws-cap', panes);
    const runtimes = panes.map((p) => makeRuntime(p, { cols: 100, rows: 30 }));
    vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
    vi.spyOn(wsClient, 'subscribePane').mockReturnValue(vi.fn());

    useAppStore.setState({
      activeView: 'panes',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      panes: runtimes,
      activeWorkspaceTabId: 'group:Tab1',
      focusedPaneId: 'p-1',
    });

    act(() => root.render(createElement(PanesView, { workspaceId: ws.id, isVisible: true })));
    settleFrames();
    expect(webglContextPool.size).toBe(1);
    expect(webglContextPool.has('p-1')).toBe(true);

    // Visit Tabs 2..8: all 8 stay resident in the LRU pool with 0 disposals
    for (let i = 2; i <= 8; i += 1) {
      act(() => useAppStore.getState().selectWorkspaceTab(`group:Tab${i}`));
      settleFrames();
    }
    expect(webglContextPool.size).toBe(MAX_ACTIVE_WEBGL_CONTEXTS);
    expect(webgl.dispose).toHaveBeenCalledTimes(0);

    // Visit Tab 9: exceeds cap 8 -> evicts LRU invisible p-1 back to DOM while keeping pool size capped at 8
    act(() => useAppStore.getState().selectWorkspaceTab('group:Tab9'));
    settleFrames();
    expect(webglContextPool.size).toBe(MAX_ACTIVE_WEBGL_CONTEXTS);
    expect(webglContextPool.has('p-1')).toBe(false);
    expect(webglContextPool.has('p-9')).toBe(true);
    expect(webgl.dispose).toHaveBeenCalledTimes(1);

    // Return to Tab 1 -> re-acquires WebGL (evicting LRU invisible p-2) cleanly
    act(() => useAppStore.getState().selectWorkspaceTab('group:Tab1'));
    settleFrames();
    expect(webglContextPool.size).toBe(MAX_ACTIVE_WEBGL_CONTEXTS);
    expect(webglContextPool.has('p-1')).toBe(true);
    expect(webglContextPool.has('p-2')).toBe(false);
    expect(webgl.dispose).toHaveBeenCalledTimes(2);
  });

  it('skips spurious fonts.ready clearTextureAtlas when fonts are already loaded and rebuilds sibling WebGL glyph models on shared atlas clear', async () => {
    const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    const fakeFonts = Object.assign(new EventTarget(), {
      status: 'loaded' as FontFaceSetLoadStatus,
      ready: Promise.resolve(),
    });
    Object.defineProperty(document, 'fonts', { configurable: true, value: fakeFonts });

    try {
      const paneA = makePane('ws-atlas', 'p-atlas-a', 'Dev A', 'dev', 0, 'Main');
      const runtimeA = makeRuntime(paneA, { cols: 100, rows: 30 });
      const ws = makeWorkspace('ws-atlas', [paneA]);
      useAppStore.setState({
        activeView: 'panes',
        activeWorkspaceId: ws.id,
        activeWorkspace: ws,
        workspaces: [ws],
        panes: [runtimeA],
      });

      let termA!: Terminal;
      const renderServiceClearSpy = vi.fn();
      vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: Terminal, container) {
        termA = this;
        const core = (this as unknown as { _core?: { _renderService?: { clear: () => void } } })._core;
        if (core) {
          core._renderService = { clear: renderServiceClearSpy };
        }
        Object.defineProperties(container, {
          offsetWidth: { configurable: true, get: () => 800 },
          offsetHeight: { configurable: true, get: () => 600 },
        });
      });

      const clearAtlasSpy = vi.spyOn(Terminal.prototype, 'clearTextureAtlas').mockImplementation(() => {});
      const refreshSpy = vi.spyOn(Terminal.prototype, 'refresh').mockImplementation(() => {});
      const sendResize = vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
      vi.spyOn(wsClient, 'subscribePane').mockReturnValue(vi.fn());

      act(() => {
        root.render(
          createElement(TerminalView, {
            paneId: paneA.id,
            workspaceId: ws.id,
            isFocused: true,
            isPaneVisible: true,
            onFocus: vi.fn(),
          }),
        );
      });
      settleFrames();
      await Promise.resolve();
      flushFrames();

      // Fonts were already 'loaded', so mount must NOT spuriously wipe the shared TextureAtlas.
      expect(clearAtlasSpy).not.toHaveBeenCalled();
      expect(webglContextPool.has(paneA.id)).toBe(true);

      // Hide pane A, then simulate another terminal clearing the shared TextureAtlas.
      act(() => {
        root.render(
          createElement(TerminalView, {
            paneId: paneA.id,
            workspaceId: ws.id,
            isFocused: false,
            isPaneVisible: false,
            onFocus: vi.fn(),
          }),
        );
      });
      clearAtlasSpy.mockClear();
      refreshSpy.mockClear();
      renderServiceClearSpy.mockClear();
      sendResize.mockClear();
      webgl.activate.mockClear();
      webgl.dispose.mockClear();

      webglContextPool.notifyTextureAtlasCleared('p-atlas-b');
      // Hidden pane defers glyph-model rebuild until it actually returns to visibility.
      expect(renderServiceClearSpy).not.toHaveBeenCalled();
      expect(refreshSpy).not.toHaveBeenCalled();

      // Return pane A to visibility: rebuilds ONLY local WebGL glyph model (no shared clearTextureAtlas, no WebGL rebuild, no pty:resize).
      act(() => {
        root.render(
          createElement(TerminalView, {
            paneId: paneA.id,
            workspaceId: ws.id,
            isFocused: true,
            isPaneVisible: true,
            onFocus: vi.fn(),
          }),
        );
      });
      flushFrames();
      flushFrames();

      expect(termA).toBeDefined();
      expect(renderServiceClearSpy).toHaveBeenCalledTimes(1);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(clearAtlasSpy).not.toHaveBeenCalled();
      expect(webgl.activate).not.toHaveBeenCalled();
      expect(webgl.dispose).not.toHaveBeenCalled();
      expect(sendResize).not.toHaveBeenCalled();

      // Next hide -> show with NO shared atlas invalidation returns completely silently (0 refresh / 0 clear).
      refreshSpy.mockClear();
      renderServiceClearSpy.mockClear();
      act(() => {
        root.render(
          createElement(TerminalView, {
            paneId: paneA.id,
            workspaceId: ws.id,
            isFocused: false,
            isPaneVisible: false,
            onFocus: vi.fn(),
          }),
        );
      });
      act(() => {
        root.render(
          createElement(TerminalView, {
            paneId: paneA.id,
            workspaceId: ws.id,
            isFocused: true,
            isPaneVisible: true,
            onFocus: vi.fn(),
          }),
        );
      });
      flushFrames();
      flushFrames();
      expect(renderServiceClearSpy).not.toHaveBeenCalled();
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(sendResize).not.toHaveBeenCalled();
    } finally {
      if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
      else delete (document as { fonts?: unknown }).fonts;
    }
  });

  it('keeps warm workspace A mounted (0 unsubscribe & search bar preserved) when deleting active workspace B during fallback load', async () => {
    const wsA = makeWorkspace('ws-del-a', [makePane('ws-del-a', 'del-a-dev', 'Dev A', 'dev', 0, 'Main')]);
    const wsB = makeWorkspace('ws-del-b', [makePane('ws-del-b', 'del-b-dev', 'Dev B', 'dev', 0, 'Main')]);
    const snapA = makeSnapshot(wsA, [makeRuntime(wsA.panes[0]!, { pid: 901, cols: 100, rows: 30 })]);
    const snapB = makeSnapshot(wsB, [makeRuntime(wsB.panes[0]!, { pid: 902, cols: 100, rows: 30 })]);

    let holdFallbackA = false;
    let resolveFallbackA: ((snap: WorkspaceSnapshotResponse) => void) | null = null;

    vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({
      workspaces: [wsA, wsB],
      summaries: {},
    });
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockImplementation((id) => {
      if (id === 'ws-del-a' && holdFallbackA) {
        return new Promise<WorkspaceSnapshotResponse>((resolve) => {
          resolveFallbackA = resolve;
        });
      }
      return Promise.resolve(id === 'ws-del-a' ? snapA : snapB);
    });

    const unsubs = new Map<string, ReturnType<typeof vi.fn>>();
    vi.spyOn(wsClient, 'subscribePane').mockImplementation((paneId) => {
      const unsub = vi.fn();
      unsubs.set(paneId, unsub);
      return unsub;
    });
    vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);

    useAppStore.setState({ workspaces: [wsA, wsB] });
    act(() => root.render(createElement(App)));

    // 1. Select A and open terminal search with a query
    await act(async () => {
      await useAppStore.getState().selectWorkspace('ws-del-a');
    });
    await act(async () => { await vi.dynamicImportSettled(); });
    settleFrames();
    const searchBtnA = host.querySelector<HTMLButtonElement>('[data-testid="pane-search-del-a-dev"]')!;
    act(() => searchBtnA.click());
    const searchInputBefore = host.querySelector<HTMLInputElement>(
      '[data-testid="workspace-stage-ws-del-a"] [data-testid="terminal-search-input"]',
    )!;
    expect(searchInputBefore).not.toBeNull();
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      valueSetter.call(searchInputBefore, 'keep-search-query');
      searchInputBefore.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(searchInputBefore.value).toBe('keep-search-query');

    const stageANodeBefore = host.querySelector<HTMLElement>('[data-testid="workspace-stage-ws-del-a"]')!;

    // 2. Switch A -> B so A is warm in background
    await act(async () => {
      await useAppStore.getState().selectWorkspace('ws-del-b');
    });
    settleFrames();

    // 3. Delete active workspace B while fallback selectWorkspace(A) is held in flight
    holdFallbackA = true;
    act(() => {
      useAppStore.getState().handleWsEvent({
        type: 'workspace:updated',
        workspaceId: 'ws-del-b',
        action: 'deleted',
        ts: '2026-01-01T00:05:00.000Z',
      });
    });

    // Even while activeWorkspace is transiently null during fallback fetch, warm stage A MUST stay mounted!
    expect(useAppStore.getState().activeWorkspace).toBeNull();
    expect(host.querySelector('[data-testid="workspace-stage-ws-del-a"]')).toBe(stageANodeBefore);
    expect(unsubs.get('del-a-dev')).not.toHaveBeenCalled();
    expect(unsubs.get('del-b-dev')).toHaveBeenCalledTimes(1);

    // 4. Resolve fallback snapshot for A -> same DOM node, 0 unsubscribe, search bar & query intact!
    await act(async () => {
      resolveFallbackA?.(snapA);
      await Promise.resolve();
    });
    flushFrames();
    flushFrames();

    expect(host.querySelector('[data-testid="workspace-stage-ws-del-a"]')).toBe(stageANodeBefore);
    expect(stageANodeBefore.dataset.stageVisible).toBe('true');
    expect(unsubs.get('del-a-dev')).not.toHaveBeenCalled();
    const searchInputAfter = host.querySelector<HTMLInputElement>(
      '[data-testid="workspace-stage-ws-del-a"] [data-testid="terminal-search-input"]',
    );
    expect(searchInputAfter).toBe(searchInputBefore);
    expect(searchInputAfter?.value).toBe('keep-search-query');

    // 5. Deleting the last remaining workspace (A) empties warm stages and renders WorkspaceLanding cleanly
    act(() => {
      useAppStore.getState().handleWsEvent({
        type: 'workspace:updated',
        workspaceId: 'ws-del-a',
        action: 'deleted',
        ts: '2026-01-01T00:06:00.000Z',
      });
    });
    expect(host.querySelector('[data-testid="workspace-stage-ws-del-a"]')).toBeNull();
    expect(host.querySelector('[data-testid="onboarding-empty-state"]')).not.toBeNull();
    expect(unsubs.get('del-a-dev')).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite in-flight WS pane deletion on departing workspace A when switching A -> B', async () => {
    const paneKeep = makePane('ws-race-a', 'race-a-keep', 'Dev A', 'dev', 0, 'Main');
    const paneDeleted = makePane('ws-race-a', 'race-a-gone', 'Extra A', 'advisor', 1, 'Main');
    const wsAFull = makeWorkspace('ws-race-a', [paneKeep, paneDeleted]);
    const wsATrimmed = makeWorkspace('ws-race-a', [paneKeep]);
    const wsB = makeWorkspace('ws-race-b', [makePane('ws-race-b', 'race-b-dev', 'Dev B', 'dev', 0, 'Main')]);

    const snapA = makeSnapshot(wsAFull, [
      makeRuntime(paneKeep, { pid: 701, cols: 100, rows: 30 }),
      makeRuntime(paneDeleted, { pid: 702, cols: 100, rows: 30 }),
    ]);
    const snapB = makeSnapshot(wsB, [makeRuntime(wsB.panes[0]!, { pid: 703, cols: 100, rows: 30 })]);

    let resolveSnapB: ((snap: WorkspaceSnapshotResponse) => void) | null = null;
    vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({
      workspaces: [wsAFull, wsB],
      summaries: {},
    });
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockImplementation((id) => {
      if (id === 'ws-race-b') {
        return new Promise<WorkspaceSnapshotResponse>((resolve) => {
          resolveSnapB = resolve;
        });
      }
      return Promise.resolve(snapA);
    });

    const unsubs = new Map<string, ReturnType<typeof vi.fn>>();
    vi.spyOn(wsClient, 'subscribePane').mockImplementation((paneId) => {
      const unsub = vi.fn();
      unsubs.set(paneId, unsub);
      return unsub;
    });
    vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);

    useAppStore.setState({ workspaces: [wsAFull, wsB] });
    act(() => root.render(createElement(App)));
    await act(async () => { await vi.dynamicImportSettled(); });

    await act(async () => {
      await useAppStore.getState().selectWorkspace('ws-race-a');
    });
    settleFrames();
    expect(host.querySelector('[data-testid="pane-card-race-a-gone"]')).not.toBeNull();
    expect(unsubs.get('race-a-gone')).toBeDefined();

    // Start A -> B switch (held in flight)
    let switchBPromise!: Promise<void>;
    act(() => {
      switchBPromise = useAppStore.getState().selectWorkspace('ws-race-b');
    });
    expect(useAppStore.getState().activeWorkspaceId).toBe('ws-race-b');
    expect(useAppStore.getState().activeWorkspace?.id).toBe('ws-race-a');

    // While B is in flight, WS workspace:updated arrives with race-a-gone deleted from A
    await act(async () => {
      useAppStore.getState().handleWsEvent({
        type: 'workspace:updated',
        workspaceId: 'ws-race-a',
        action: 'updated',
        workspace: { ...wsATrimmed, updatedAt: '2026-01-01T00:07:00.000Z' },
        ts: '2026-01-01T00:07:00.000Z',
      });
      await Promise.resolve();
    });

    // Now B's snapshot resolves -> departing snapshot for A MUST use trimmed config, NOT stale state.activeWorkspace!
    await act(async () => {
      resolveSnapB?.(snapB);
      await switchBPromise;
    });
    settleFrames();

    const warmA = useAppStore.getState().warmWorkspaceSnapshots['ws-race-a'];
    expect(warmA?.workspace.panes.map((p) => p.id)).toEqual(['race-a-keep']);
    expect(warmA?.panes.map((p) => p.paneId)).toEqual(['race-a-keep']);
    expect(host.querySelector('[data-testid="pane-card-race-a-gone"]')).toBeNull();
    expect(unsubs.get('race-a-gone')).toHaveBeenCalledTimes(1);
    expect(unsubs.get('race-a-keep')).not.toHaveBeenCalled();
  });

  it('preserves WebGL LRU eviction order across document.hidden round-trips across 9 tabs', () => {
    const panes: PaneConfig[] = [];
    for (let i = 1; i <= 9; i += 1) {
      panes.push(makePane('ws-lru', `lru-${i}`, `Pane ${i}`, 'dev', i - 1, `T${i}`));
    }
    const ws = makeWorkspace('ws-lru', panes);
    const runtimes = panes.map((p) => makeRuntime(p, { cols: 100, rows: 30 }));
    vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
    vi.spyOn(wsClient, 'subscribePane').mockReturnValue(vi.fn());

    useAppStore.setState({
      activeView: 'panes',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      panes: runtimes,
      activeWorkspaceTabId: 'group:T8',
      focusedPaneId: 'lru-8',
    });

    act(() => root.render(createElement(PanesView, { workspaceId: ws.id, isVisible: true })));
    settleFrames();

    // Visit tabs in order 8 -> 2 -> 3 -> 4 -> 5 -> 6 -> 1 -> 7
    for (const n of [2, 3, 4, 5, 6, 1, 7]) {
      act(() => useAppStore.getState().selectWorkspaceTab(`group:T${n}`));
      settleFrames();
    }
    expect(webglContextPool.getActiveIds()).toEqual([
      'lru-8',
      'lru-2',
      'lru-3',
      'lru-4',
      'lru-5',
      'lru-6',
      'lru-1',
      'lru-7',
    ]);

    // Window goes to background and returns -> LRU order MUST NOT be scrambled to mount order!
    act(() => {
      docHidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    act(() => {
      docHidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    flushFrames();
    expect(webglContextPool.getActiveIds()).toEqual([
      'lru-8',
      'lru-2',
      'lru-3',
      'lru-4',
      'lru-5',
      'lru-6',
      'lru-1',
      'lru-7',
    ]);

    // Open 9th tab -> MUST evict 'lru-8' (NOT 'lru-1')!
    act(() => useAppStore.getState().selectWorkspaceTab('group:T9'));
    settleFrames();
    expect(webglContextPool.has('lru-8')).toBe(false);
    expect(webglContextPool.has('lru-1')).toBe(true);
    expect(webglContextPool.has('lru-9')).toBe(true);
  });

  it('auto-promotes a DOM-degraded 9th visible pane to WebGL once maximized (hiding the other 8 panes)', () => {
    const panes: PaneConfig[] = [];
    for (let i = 1; i <= 9; i += 1) {
      panes.push(makePane('ws-nine', `nine-${i}`, `Pane ${i}`, 'dev', i - 1, 'Main'));
    }
    const ws = makeWorkspace('ws-nine', panes);
    const runtimes = panes.map((p) => makeRuntime(p, { cols: 100, rows: 30 }));
    vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
    vi.spyOn(wsClient, 'subscribePane').mockReturnValue(vi.fn());

    useAppStore.setState({
      activeView: 'panes',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      panes: runtimes,
      activeWorkspaceTabId: 'group:Main',
      focusedPaneId: 'nine-1',
    });

    act(() => root.render(createElement(PanesView, { workspaceId: ws.id, isVisible: true })));
    settleFrames();

    // All 9 visible at once -> first 8 hold WebGL, 9th degrades cleanly to DOM without thrashing
    expect(webglContextPool.size).toBe(MAX_ACTIVE_WEBGL_CONTEXTS);
    expect(webglContextPool.has('nine-9')).toBe(false);
    expect(webgl.dispose).toHaveBeenCalledTimes(0);

    // Maximize 9th pane -> panes 1..8 become invisible, freeing evictable slots -> 9th auto-promotes to WebGL!
    act(() => useAppStore.getState().toggleMaximizePane('nine-9'));
    flushFrames();
    flushFrames();

    expect(webglContextPool.size).toBe(MAX_ACTIVE_WEBGL_CONTEXTS);
    expect(webglContextPool.has('nine-9')).toBe(true);
    expect(webgl.dispose).toHaveBeenCalledTimes(1);
  });

  it('avoids duplicate drawer DOM IDs across warm workspaces and gates background commits refreshes', async () => {
    const wsA = makeWorkspace('ws-drw-a', [makePane('ws-drw-a', 'drw-a-dev', 'Dev A', 'dev', 0, 'Main')]);
    const wsB = makeWorkspace('ws-drw-b', [makePane('ws-drw-b', 'drw-b-dev', 'Dev B', 'dev', 0, 'Main')]);
    const snapA = makeSnapshot(wsA, [makeRuntime(wsA.panes[0]!, { pid: 801, cols: 100, rows: 30 })]);
    const snapB = makeSnapshot(wsB, [makeRuntime(wsB.panes[0]!, { pid: 802, cols: 100, rows: 30 })]);

    vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({
      workspaces: [wsA, wsB],
      summaries: {},
    });
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockImplementation((id) =>
      Promise.resolve(id === 'ws-drw-a' ? snapA : snapB),
    );
    const commitsSpy = vi.spyOn(apiClient, 'getWorkspaceGitCommits').mockImplementation((id) =>
      Promise.resolve({
        workspaceId: id,
        branch: 'main',
        defaultBranch: 'main',
        headSha: 'abc1234',
        scope: 'head',
        hasMore: false,
        commits: [],
      }),
    );
    vi.spyOn(wsClient, 'subscribePane').mockReturnValue(vi.fn());
    vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);

    let wsEventHandler: ((event: Parameters<ReturnType<typeof useAppStore.getState>['handleWsEvent']>[0]) => void) | null = null;
    const listeners = new Set<NonNullable<typeof wsEventHandler>>();
    vi.spyOn(wsClient, 'onEvent').mockImplementation((listener) => {
      listeners.add(listener);
      wsEventHandler = listener;
      return () => {
        listeners.delete(listener);
      };
    });

    useAppStore.setState({ workspaces: [wsA, wsB] });
    act(() => root.render(createElement(App)));
    await act(async () => { await vi.dynamicImportSettled(); });

    await act(async () => {
      await useAppStore.getState().selectWorkspace('ws-drw-a');
      useAppStore.getState().openCompanionDrawer('commits');
      await Promise.resolve();
    });
    settleFrames();

    await act(async () => {
      await useAppStore.getState().selectWorkspace('ws-drw-b');
      useAppStore.getState().openCompanionDrawer('commits');
      await Promise.resolve();
    });
    settleFrames();

    // Only the visible workspace drawer mounts id="changes-companion-drawer" (no duplicate DOM ID)
    const drawersWithId = host.querySelectorAll('#changes-companion-drawer');
    expect(drawersWithId.length).toBe(1);
    expect(drawersWithId[0]?.closest('[data-testid="workspace-stage-ws-drw-b"]')).not.toBeNull();

    // Hidden warm workspace A must NOT refresh commits on background WS events
    commitsSpy.mockClear();
    expect(wsEventHandler).not.toBeNull();
    vi.useFakeTimers();
    try {
      act(() => {
        for (const l of listeners) {
          l({
            type: 'board:updated',
            workspaceId: 'ws-drw-a',
            taskId: 't-1',
            action: 'updated',
            ts: '2026-01-01T00:08:00.000Z',
          });
        }
        vi.advanceTimersByTime(5000);
      });
      expect(commitsSpy).not.toHaveBeenCalledWith('ws-drw-a', expect.anything());
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves paginated commits across isViewVisible hide/show without WS changes and silently refreshes on return when dirty while hidden', async () => {
    const makeCommit = (idx: number): WorkspaceGitCommitSummary => ({
      sha: `sha-${String(idx).padStart(4, '0')}`,
      shortSha: `s${String(idx).padStart(4, '0')}`,
      subject: `Commit #${idx}`,
      body: '',
      authorName: 'Dev',
      authorEmail: 'dev@example.com',
      authoredAt: '2026-01-01T00:00:00.000Z',
      parents: [],
      isMerge: false,
    });
    const page1 = Array.from({ length: DEFAULT_GIT_COMMITS_LIMIT }, (_, i) => makeCommit(i + 1));
    const page2 = Array.from({ length: 10 }, (_, i) =>
      makeCommit(DEFAULT_GIT_COMMITS_LIMIT + i + 1),
    );

    const commitsSpy = vi
      .spyOn(apiClient, 'getWorkspaceGitCommits')
      .mockImplementation(async (workspaceId, opts) => {
        const skip = opts?.skip ?? 0;
        if (skip === 0) {
          return {
            workspaceId,
            paneId: opts?.paneId,
            branch: 'main',
            defaultBranch: 'main',
            headSha: 'head-stable-1',
            scope: opts?.scope ?? 'head',
            hasMore: true,
            commits: page1,
          };
        }
        return {
          workspaceId,
          paneId: opts?.paneId,
          branch: 'main',
          defaultBranch: 'main',
          headSha: 'head-stable-1',
          scope: opts?.scope ?? 'head',
          hasMore: false,
          commits: page2,
        };
      });

    const listeners = new Set<
      (event: Parameters<ReturnType<typeof useAppStore.getState>['handleWsEvent']>[0]) => void
    >();
    vi.spyOn(wsClient, 'onEvent').mockImplementation((listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    });

    const renderPanel = (isViewVisible: boolean) =>
      createElement(WorkspaceCommitsPanel, {
        workspaceId: 'ws-commits',
        defaultBranch: 'main',
        paneId: 'p-dev',
        paneName: 'Dev',
        contextPath: '/repo/ws-commits',
        isViewVisible,
      });

    // 1. Initial visible mount loads page 1 (30 commits)
    await act(async () => {
      root.render(renderPanel(true));
      await Promise.resolve();
    });
    expect(commitsSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelectorAll('[data-testid^="commit-item-"]').length).toBe(
      DEFAULT_GIT_COMMITS_LIMIT,
    );

    // 2. Click "Load more" -> loads page 2 -> 40 commits rendered
    const loadMoreBtn = host.querySelector<HTMLButtonElement>('[data-testid="commits-load-more"]')!;
    expect(loadMoreBtn).not.toBeNull();
    await act(async () => {
      loadMoreBtn.click();
      await Promise.resolve();
    });
    expect(commitsSpy).toHaveBeenCalledTimes(2);
    expect(host.querySelectorAll('[data-testid^="commit-item-"]').length).toBe(
      DEFAULT_GIT_COMMITS_LIMIT + 10,
    );

    // 3. Hide -> Show with NO WS events: ZERO extra requests, all 40 paginated commits preserved!
    commitsSpy.mockClear();
    await act(async () => {
      root.render(renderPanel(false));
      await Promise.resolve();
    });
    await act(async () => {
      root.render(renderPanel(true));
      await Promise.resolve();
    });
    expect(commitsSpy).not.toHaveBeenCalled();
    expect(host.querySelectorAll('[data-testid^="commit-item-"]').length).toBe(
      DEFAULT_GIT_COMMITS_LIMIT + 10,
    );

    // 4. Hide + receive WS refresh event while hidden: ZERO requests while hidden!
    await act(async () => {
      root.render(renderPanel(false));
      await Promise.resolve();
    });
    act(() => {
      for (const listener of listeners) {
        listener({
          type: 'board:updated',
          workspaceId: 'ws-commits',
          taskId: 't-1',
          action: 'updated',
          ts: '2026-01-01T00:09:00.000Z',
        });
      }
    });
    expect(commitsSpy).not.toHaveBeenCalled();

    // 5. Return to visible: triggers ONE silent refresh (no spinner reset, keeps all 40 commits when HEAD unchanged!)
    await act(async () => {
      root.render(renderPanel(true));
      await Promise.resolve();
    });
    expect(commitsSpy).toHaveBeenCalledTimes(1);
    expect(commitsSpy).toHaveBeenLastCalledWith(
      'ws-commits',
      expect.objectContaining({ skip: 0, scope: 'head' }),
    );
    expect(host.querySelectorAll('[data-testid^="commit-item-"]').length).toBe(
      DEFAULT_GIT_COMMITS_LIMIT + 10,
    );
  });
});
