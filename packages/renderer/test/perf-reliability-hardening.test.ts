// @vitest-environment jsdom
import type { HandoffRecord, PaneConfig, PaneRuntimeState, WorkspaceConfig } from '@24hours/shared';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../src/api/client';
import { DaemonWsClient, wsClient } from '../src/api/ws';
import { AlertsPopover } from '../src/components/layout/AlertsPopover';
import { CommandPalette } from '../src/components/layout/CommandPalette';
import {
  TerminalView,
  clearPersistedTerminalScrollCache,
} from '../src/components/panes/TerminalView';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const paneConfig: PaneConfig = {
  id: 'pane-dev-1',
  workspaceId: 'ws-perf-1',
  name: 'Dev',
  role: 'dev',
  adapterId: 'shell',
  permissionScope: 'workspace-write',
  autoRestart: false,
  persistent: true,
  order: 0,
};

const workspaceConfig: WorkspaceConfig = {
  id: 'ws-perf-1',
  name: 'Perf WS',
  repoPath: '/tmp/perf-ws',
  defaultBranch: 'main',
  worktreeEnabled: false,
  autoStartPanes: false,
  maxReviewRounds: 2,
  reviewMode: 'single',
  panes: [paneConfig],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const runningRuntime: PaneRuntimeState = {
  paneId: paneConfig.id,
  workspaceId: workspaceConfig.id,
  name: paneConfig.name,
  role: paneConfig.role,
  adapterId: paneConfig.adapterId,
  status: 'idle',
  running: true,
  pid: 4321,
  cols: 120,
  rows: 36,
  statusDetail: 'ready',
  lastActivityAt: '2026-01-01T00:00:00.000Z',
  restartCount: 0,
};

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  if (typeof globalThis.ResizeObserver === 'undefined') {
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(globalThis, 'ResizeObserver', {
      value: MockResizeObserver,
      configurable: true,
      writable: true,
    });
  }
  if (!Element.prototype.scrollIntoView) {
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      value: vi.fn(),
      configurable: true,
      writable: true,
    });
  }
  clearPersistedTerminalScrollCache();
  resetWorkspaceSync();
  useAppStore.setState({
    workspaces: [workspaceConfig],
    activeWorkspaceId: workspaceConfig.id,
    activeWorkspace: workspaceConfig,
    panes: [runningRuntime],
    tasks: [],
    handoffs: [],
    handoffsHasMore: true,
    alerts: [],
    workspaceSummaries: {},
    workspaceTabOrder: { [workspaceConfig.id]: ['pane:pane-dev-1'] },
    alertsPopoverOpen: false,
    toasts: [],
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Task #104 Renderer performance & lifecycle hardening', () => {
  it('TerminalView ignores unrelated store mutations without triggering redundant xterm resize/reflow, and still resizes on real cols/rows changes', async () => {
    const termResizeSpy = vi.fn();
    vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: Terminal) {
      Object.defineProperty(this, 'cols', { value: 120, writable: true, configurable: true });
      Object.defineProperty(this, 'rows', { value: 36, writable: true, configurable: true });
    });
    vi.spyOn(Terminal.prototype, 'resize').mockImplementation(function (
      this: Terminal,
      cols: number,
      rows: number,
    ) {
      termResizeSpy(cols, rows);
      Object.defineProperty(this, 'cols', { value: cols, writable: true, configurable: true });
      Object.defineProperty(this, 'rows', { value: rows, writable: true, configurable: true });
    });
    vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 120, rows: 36 });
    vi.spyOn(Terminal.prototype, 'write').mockImplementation(function (
      this: Terminal,
      _data: string | Uint8Array,
      cb?: () => void,
    ) {
      cb?.();
    });
    vi.spyOn(wsClient, 'subscribePane').mockReturnValue(vi.fn());
    vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
    vi.spyOn(wsClient, 'onEvent').mockImplementation(() => () => {});

    // Track `getBoundingClientRect` calls on the terminal container as a direct forced-reflow proxy.
    let containerEl: HTMLElement | null = null;
    await act(async () => {
      root!.render(
        createElement(TerminalView, {
          paneId: paneConfig.id,
          workspaceId: workspaceConfig.id,
          isFocused: true,
          isPaneVisible: true,
          onFocus: vi.fn(),
        }),
      );
    });
    containerEl = host!.querySelector<HTMLElement>('[data-testid="terminal-container"]') ?? host;
    const rectSpy = vi.spyOn(containerEl!, 'getBoundingClientRect');

    termResizeSpy.mockClear();
    rectSpy.mockClear();

    // Storm 25 unrelated store mutations (status detail ticks, toasts, paneStatusSince) with identical cols/rows/running/pid.
    await act(async () => {
      for (let i = 0; i < 25; i += 1) {
        useAppStore.setState({
          panes: [{ ...runningRuntime, status: i % 2 === 0 ? 'working' : 'idle', statusDetail: `tick-${i}` }],
          paneStatusSince: { [paneConfig.id]: Date.now() + i },
        });
      }
    });
    expect(termResizeSpy).toHaveBeenCalledTimes(0);
    expect(rectSpy).toHaveBeenCalledTimes(0);

    // Real authoritative size change MUST still resize immediately.
    await act(async () => {
      useAppStore.setState({
        panes: [{ ...runningRuntime, cols: 140, rows: 42 }],
      });
    });
    expect(termResizeSpy).toHaveBeenCalledWith(140, 42);
  });

  it('CommandPalette and AlertsPopover stay completely unmounted while closed and render cleanly when opened', async () => {
    await act(async () => {
      root!.render(
        createElement(
          'div',
          null,
          createElement(CommandPalette, {
            open: false,
            onClose: () => {},
            onNewTask: () => {},
            onNewPatrol: () => {},
          }),
          // 告警弹层贴着侧栏的铃铛摆放，没有铃铛就没有锚点
          createElement('button', { type: 'button', 'data-testid': 'alerts-button' }),
          createElement(AlertsPopover),
        ),
      );
    });
    expect(host!.querySelector('[data-testid="command-palette"]')).toBeNull();
    // 弹层挂在 body 上
    expect(document.querySelector('[data-testid="alerts-popover"]')).toBeNull();

    await act(async () => {
      useAppStore.setState({ alertsPopoverOpen: true });
      root!.render(
        createElement(
          'div',
          null,
          createElement(CommandPalette, {
            open: true,
            onClose: () => {},
            onNewTask: () => {},
            onNewPatrol: () => {},
          }),
          // 告警弹层贴着侧栏的铃铛摆放，没有铃铛就没有锚点
          createElement('button', { type: 'button', 'data-testid': 'alerts-button' }),
          createElement(AlertsPopover),
        ),
      );
    });
    expect(host!.querySelector('[data-testid="command-palette"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="alerts-popover"]')).not.toBeNull();
  });

  it('appStore cleans workspaceTabOrder on removeWorkspace, deduplicates concurrent loadMoreHandoffs, and clears toast timers on dismissToast', async () => {
    // 1. loadMoreHandoffs deduplicates concurrent invocations and ignores stale workspace switch.
    let resolveList!: (res: { handoffs: HandoffRecord[] }) => void;
    const listHandoffsSpy = vi.spyOn(apiClient, 'listHandoffs').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        }),
    );

    const p1 = useAppStore.getState().loadMoreHandoffs();
    const p2 = useAppStore.getState().loadMoreHandoffs();
    expect(listHandoffsSpy).toHaveBeenCalledTimes(1);

    // Switch target workspace mid-flight so stale response must be ignored.
    resetWorkspaceSync();
    resolveList({
      handoffs: [
        {
          id: 'hof-stale',
          workspaceId: workspaceConfig.id,
          toPaneId: paneConfig.id,
          toRole: 'dev',
          kind: 'note',
          message: 'stale',
          deliveryStatus: 'delivered',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    await Promise.all([p1, p2]);
    expect(useAppStore.getState().handoffs).toEqual([]);

    // 2. dismissToast cancels scheduled auto-dismiss timer cleanly.
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    useAppStore.getState().pushToast({ title: 'Test Toast', tone: 'info', dedupKey: 'k1' });
    const toastId = useAppStore.getState().toasts[0]?.id;
    expect(toastId).toBeTruthy();
    useAppStore.getState().dismissToast(toastId!);
    expect(useAppStore.getState().toasts).toEqual([]);
    expect(clearTimeoutSpy).toHaveBeenCalled();

    // 3. resetWorkspaceSync clears active toasts alongside timers so old-target toasts never stick.
    useAppStore.getState().pushToast({ title: 'Stale target toast', tone: 'info', dedupKey: 'k2' });
    expect(useAppStore.getState().toasts.length).toBe(1);
    resetWorkspaceSync();
    expect(useAppStore.getState().toasts).toEqual([]);

    // 4. deleteWorkspace cleans up workspaceTabOrder entry so deleted workspaces do not leak.
    vi.spyOn(apiClient, 'deleteWorkspace').mockResolvedValue({ deleted: true });
    vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({ workspaces: [], summaries: {} });
    await useAppStore.getState().deleteWorkspace(workspaceConfig.id);
    expect(useAppStore.getState().workspaceTabOrder[workspaceConfig.id]).toBeUndefined();
  });

  it('DaemonWsClient accepts coalesced pty:data frames via firstSeq without false resyncPane, and still resyncs on genuine seq gaps', () => {
    const sentMessages: Array<Record<string, unknown>> = [];
    class FakeWebSocket {
      static readonly OPEN = 1;
      readyState = FakeWebSocket.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      send(raw: string) {
        sentMessages.push(JSON.parse(raw) as Record<string, unknown>);
      }
      close() {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);

    const client = new DaemonWsClient();
    const delivered: Array<{ chunk: string; seq: number; isReplay: boolean }> = [];
    client.connect('http://127.0.0.1:24099');
    const socket = (client as unknown as { ws: FakeWebSocket }).ws;
    socket.onopen?.();
    client.subscribePane('pane-batch-1', (chunk, seq, isReplay) => {
      delivered.push({ chunk, seq, isReplay });
    });

    // Clear initial subscribe frame so we count ONLY resyncPane calls.
    sentMessages.length = 0;

    const emit = (payload: Record<string, unknown>) => {
      socket.onmessage?.({ data: JSON.stringify(payload) });
    };

    // Initial replay snapshot ends at seq 10.
    emit({
      type: 'pty:data',
      workspaceId: 'ws-1',
      paneId: 'pane-batch-1',
      data: 'snap',
      seq: 0,
      snapshotSeq: 10,
      cols: 120,
      rows: 36,
      ts: '2026-01-01T00:00:00.000Z',
    });

    // Receive coalesced batches 11..15 and 16..20 -> contiguous with lastSeq, ZERO resyncPane!
    emit({
      type: 'pty:data',
      workspaceId: 'ws-1',
      paneId: 'pane-batch-1',
      data: 'abcde',
      firstSeq: 11,
      seq: 15,
      ts: '2026-01-01T00:00:00.001Z',
    });
    emit({
      type: 'pty:data',
      workspaceId: 'ws-1',
      paneId: 'pane-batch-1',
      data: 'fghij',
      firstSeq: 16,
      seq: 20,
      ts: '2026-01-01T00:00:00.005Z',
    });

    const resyncCallsBeforeGap = sentMessages.filter((m) => m.type === 'pty:subscribe');
    expect(resyncCallsBeforeGap.length).toBe(0);
    expect(delivered.map((d) => d.chunk)).toEqual(['snap', 'abcde', 'fghij']);

    // Genuine gap (22..25 missing seq 21) MUST trigger exactly 1 resyncPane!
    emit({
      type: 'pty:data',
      workspaceId: 'ws-1',
      paneId: 'pane-batch-1',
      data: 'gap',
      firstSeq: 22,
      seq: 25,
      ts: '2026-01-01T00:00:00.010Z',
    });
    const resyncCallsAfterGap = sentMessages.filter((m) => m.type === 'pty:subscribe');
    expect(resyncCallsAfterGap.length).toBe(1);
    expect(delivered.map((d) => d.chunk)).toEqual(['snap', 'abcde', 'fghij']);

    client.disconnect();
    vi.unstubAllGlobals();
  });
});
