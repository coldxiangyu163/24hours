import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WsClientMessage } from '@24hours/shared';
import { BoundedChunkBuffer, DaemonWsClient } from '../src/api/ws';
import {
  DEFAULT_TERMINAL_SCROLLBACK,
  shouldAttachWebgl,
} from '../src/components/panes/TerminalView';

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState: number = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({});
  }

  emitOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.({});
  }

  emitMessage(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  ptyMessages(): WsClientMessage[] {
    return this.sent.map((raw) => JSON.parse(raw) as WsClientMessage).filter((msg) => msg.type.startsWith('pty:'));
  }
}

describe('BoundedChunkBuffer', () => {
  it('stores chunks in order, enforces sliding maxChars ceiling, and compacts cleanly', () => {
    const buf = new BoundedChunkBuffer(10);
    expect(buf.length).toBe(0);
    expect(buf.toString()).toBe('');

    buf.push('hello');
    buf.push(' ');
    buf.push('world');
    expect(buf.length).toBe(10);
    expect(buf.toString()).toBe('ello world');

    // Pushing an oversized chunk retains only the tail maxChars
    buf.push('0123456789abcdef');
    expect(buf.length).toBe(10);
    expect(buf.toString()).toBe('6789abcdef');

    // Many small pushes trigger head-index compaction without losing accuracy
    const smallBuf = new BoundedChunkBuffer(8);
    for (let i = 0; i < 150; i += 1) {
      smallBuf.push(String(i % 10));
    }
    expect(smallBuf.length).toBe(8);
    expect(smallBuf.toString()).toBe('23456789');

    smallBuf.reset('abc');
    expect(smallBuf.toString()).toBe('abc');
    smallBuf.clear();
    expect(smallBuf.length).toBe(0);
    expect(smallBuf.toString()).toBe('');
  });
});

describe('DaemonWsClient memory cleanup & background PTY pause/resume', () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalWindow = globalThis.window;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    Object.defineProperty(globalThis, 'WebSocket', {
      value: MockWebSocket,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'window', {
      value: {
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(globalThis, 'WebSocket', {
      value: originalWebSocket,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it('releases paneCache immediately on last unsubscribe and drops post-unsubscribe in-flight chunks', () => {
    const client = new DaemonWsClient();
    client.connect('http://127.0.0.1:24042');
    const sock = MockWebSocket.instances[0]!;
    sock.emitOpen();

    const receivedA: string[] = [];
    const unsubA = client.subscribePane('pane-1', (data) => {
      receivedA.push(data);
    });

    sock.emitMessage({
      type: 'pty:data',
      workspaceId: 'ws-1',
      paneId: 'pane-1',
      data: 'line-1\n',
      seq: 1,
      ts: '2026-11-26T00:00:00.000Z',
    });
    sock.emitMessage({
      type: 'pty:data',
      workspaceId: 'ws-1',
      paneId: 'pane-1',
      data: 'line-2\n',
      seq: 2,
      ts: '2026-11-26T00:00:01.000Z',
    });

    expect(receivedA).toEqual(['line-1\n', 'line-2\n']);
    expect(client.getCachedPaneCount()).toBe(1);
    expect(client.getCachedPaneChars('pane-1')).toBe('line-1\nline-2\n'.length);

    // Secondary listener receives joined replay from BoundedChunkBuffer
    const receivedB: Array<{ data: string; isReplay: boolean }> = [];
    const unsubB = client.subscribePane('pane-1', (data, _seq, isReplay) => {
      receivedB.push({ data, isReplay });
    });
    expect(receivedB).toEqual([{ data: 'line-1\nline-2\n', isReplay: true }]);

    // Removing first listener keeps cache alive while second listener remains
    unsubA();
    expect(client.getCachedPaneCount()).toBe(1);

    // Removing last listener immediately frees paneCache and sends pty:unsubscribe
    unsubB();
    expect(client.getCachedPaneCount()).toBe(0);
    expect(client.getCachedPaneChars('pane-1')).toBe(0);
    expect(
      sock.sent.some((raw) => {
        const msg = JSON.parse(raw) as { type: string; paneId?: string };
        return msg.type === 'pty:unsubscribe' && msg.paneId === 'pane-1';
      }),
    ).toBe(true);

    // Late in-flight pty:data after unsubscribe must NOT recreate phantom cache entries
    sock.emitMessage({
      type: 'pty:data',
      workspaceId: 'ws-1',
      paneId: 'pane-1',
      data: 'stale-tail\n',
      seq: 3,
      ts: '2026-11-26T00:00:02.000Z',
    });
    expect(client.getCachedPaneCount()).toBe(0);

    client.disconnect();
  });

  it('pauses PTY streaming while hidden, keeps workspace alert events flowing, and replays on resume', () => {
    const client = new DaemonWsClient();
    const serverEvents: string[] = [];
    client.onEvent((ev) => serverEvents.push(ev.type));

    client.connect('http://127.0.0.1:24042');
    const sock = MockWebSocket.instances[0]!;
    sock.emitOpen();

    client.subscribeWorkspace('ws-1');
    const chunks: Array<{ data: string; isReplay: boolean }> = [];
    const unsub = client.subscribePane('pane-dev', (data, _seq, isReplay) => {
      chunks.push({ data, isReplay });
    });

    sock.emitMessage({
      type: 'pty:data',
      workspaceId: 'ws-1',
      paneId: 'pane-dev',
      data: 'before-hide',
      seq: 1,
      ts: '2026-11-26T00:00:00.000Z',
    });
    expect(client.getCachedPaneCount()).toBe(1);

    sock.sent = [];
    client.setPtyStreamingPaused(true);
    expect(client.isPtyStreamingPaused()).toBe(true);
    expect(client.getCachedPaneCount()).toBe(0);
    expect(sock.sent.map((r) => JSON.parse(r))).toEqual([
      { type: 'pty:unsubscribe', paneId: 'pane-dev' },
    ]);
    expect(client.sendResize('pane-dev', 88, 28)).toBe(false);
    expect(client.sendResize('pane-dev', 92, 30)).toBe(false);
    expect(sock.ptyMessages()).toEqual([{ type: 'pty:unsubscribe', paneId: 'pane-dev' }]);

    // While paused, pty:data is ignored, but workspace alerts still arrive
    sock.emitMessage({
      type: 'pty:data',
      workspaceId: 'ws-1',
      paneId: 'pane-dev',
      data: 'dropped-while-hidden',
      seq: 2,
      ts: '2026-11-26T00:00:01.000Z',
    });
    sock.emitMessage({
      type: 'alert:created',
      workspaceId: 'ws-1',
      alert: {
        id: 'alert-1',
        workspaceId: 'ws-1',
        kind: 'merge_ready',
        severity: 'info',
        title: 'Merge ready',
        message: 'Task #1 approved',
        acknowledged: false,
        createdAt: '2026-11-26T00:00:01.000Z',
      },
    });
    expect(chunks).toEqual([{ data: 'before-hide', isReplay: false }]);
    expect(serverEvents).toEqual(['alert:created']);
    expect(client.getCachedPaneCount()).toBe(0);

    // Resuming re-subscribes with includeBuffer: true
    sock.sent = [];
    client.setPtyStreamingPaused(false);
    expect(client.isPtyStreamingPaused()).toBe(false);
    expect(sock.sent.map((r) => JSON.parse(r))).toEqual([
      { type: 'pty:subscribe', paneId: 'pane-dev', includeBuffer: true },
      { type: 'pty:resize', paneId: 'pane-dev', cols: 92, rows: 30 },
    ]);

    sock.emitMessage({
      type: 'pty:data',
      workspaceId: 'ws-1',
      paneId: 'pane-dev',
      data: 'fresh-replay-buffer',
      seq: 0,
      ts: '2026-11-26T00:00:02.000Z',
    });
    expect(chunks).toEqual([
      { data: 'before-hide', isReplay: false },
      { data: 'fresh-replay-buffer', isReplay: true },
    ]);

    // disconnect() clears cached pane buffers
    expect(client.getCachedPaneCount()).toBe(1);
    client.disconnect();
    expect(client.getCachedPaneCount()).toBe(0);
    unsub();
  });

  it('flushes only the latest valid grid after the WebSocket opens and subscribes', () => {
    const client = new DaemonWsClient();
    const paneId = 'pane-dev';
    client.subscribePane(paneId, vi.fn());
    client.connect('http://daemon.test');
    const sock = MockWebSocket.instances[0]!;
    expect(client.sendResize(paneId, 80, 24)).toBe(false);
    expect(client.sendResize(paneId, 114, 38)).toBe(false);
    for (const invalid of [NaN, Infinity, -Infinity, 2.5, 1]) {
      expect(client.sendResize(paneId, invalid, 40)).toBe(false);
      expect(client.sendResize(paneId, 120, invalid)).toBe(false);
    }
    expect(sock.ptyMessages()).toEqual([]);

    sock.emitOpen();
    expect(sock.ptyMessages()).toEqual([
      { type: 'pty:subscribe', paneId, includeBuffer: true },
      { type: 'pty:resize', paneId, cols: 114, rows: 38 },
    ]);
    expect(client.sendResize(paneId, 122, 40)).toBe(true);
    expect(sock.ptyMessages().at(-1)).toEqual({ type: 'pty:resize', paneId, cols: 122, rows: 40 });
    client.disconnect();
  });

  it('waits for streaming to resume when a reconnect opens while paused', () => {
    const client = new DaemonWsClient();
    const paneId = 'pane-dev';
    client.subscribePane(paneId, vi.fn());
    client.connect('http://daemon.test');
    const first = MockWebSocket.instances[0]!;
    first.emitOpen();
    client.sendResize(paneId, 96, 32);
    first.close();
    expect(client.sendResize(paneId, 131, 44)).toBe(false);

    vi.advanceTimersByTime(600);
    const second = MockWebSocket.instances[1]!;
    second.emitOpen();
    expect(second.ptyMessages()).toEqual([
      { type: 'pty:subscribe', paneId, includeBuffer: true },
      { type: 'pty:resize', paneId, cols: 131, rows: 44 },
    ]);

    second.close();
    client.setPtyStreamingPaused(true);
    expect(client.sendResize(paneId, 140, 45)).toBe(false);
    vi.advanceTimersByTime(600);
    const third = MockWebSocket.instances[2]!;
    third.emitOpen();
    expect(third.ptyMessages()).toEqual([]);
    client.setPtyStreamingPaused(false);
    expect(third.ptyMessages()).toEqual([
      { type: 'pty:subscribe', paneId, includeBuffer: true },
      { type: 'pty:resize', paneId, cols: 140, rows: 45 },
    ]);
    client.disconnect();
  });

  it('restores subscriptions without replaying the cleared grid of a hidden pane', () => {
    const client = new DaemonWsClient();
    const hiddenPane = 'pane-dev';
    const visiblePane = 'pane-review';
    client.subscribePane(hiddenPane, vi.fn());
    client.subscribePane(visiblePane, vi.fn());
    client.connect('http://daemon.test');
    const first = MockWebSocket.instances[0]!;
    first.emitOpen();
    expect(client.sendResize(hiddenPane, 119, 28)).toBe(true);
    expect(client.sendResize(visiblePane, 149, 35)).toBe(true);
    client.clearDesiredResize(hiddenPane);

    const restored = [
      { type: 'pty:subscribe', paneId: hiddenPane, includeBuffer: true },
      { type: 'pty:subscribe', paneId: visiblePane, includeBuffer: true },
      { type: 'pty:resize', paneId: visiblePane, cols: 149, rows: 35 },
    ];
    first.close();
    vi.advanceTimersByTime(600);
    const second = MockWebSocket.instances[1]!;
    second.emitOpen();
    expect(second.ptyMessages()).toEqual(restored);

    client.setPtyStreamingPaused(true);
    second.sent = [];
    client.setPtyStreamingPaused(false);
    expect(second.ptyMessages()).toEqual(restored);

    expect(client.sendResize(hiddenPane, 124, 30)).toBe(true);
    expect(second.ptyMessages().at(-1)).toEqual({ type: 'pty:resize', paneId: hiddenPane, cols: 124, rows: 30 });
    client.disconnect();
  });

  it('keeps the grid through disconnect while subscribed and drops it with the last listener', () => {
    const client = new DaemonWsClient();
    const paneId = 'pane-dev';
    const subscribeMessage = { type: 'pty:subscribe', paneId, includeBuffer: true };
    const resizeMessage = { type: 'pty:resize', paneId, cols: 130, rows: 38 };
    expect(client.sendResize(paneId, 130, 38)).toBe(false);
    client.connect('http://daemon.test');
    const first = MockWebSocket.instances[0]!;
    first.emitOpen();
    expect(first.ptyMessages()).toEqual([]);
    const unsubscribeA = client.subscribePane(paneId, vi.fn());
    const unsubscribeB = client.subscribePane(paneId, vi.fn());
    expect(first.ptyMessages()).toEqual([subscribeMessage, resizeMessage]);

    unsubscribeA();
    client.disconnect();
    client.connect('http://daemon.test');
    const second = MockWebSocket.instances[1]!;
    second.emitOpen();
    expect(second.ptyMessages()).toEqual([subscribeMessage, resizeMessage]);

    unsubscribeB();
    const unsubscribeC = client.subscribePane(paneId, vi.fn());
    expect(second.ptyMessages().slice(2)).toEqual([{ type: 'pty:unsubscribe', paneId }, subscribeMessage]);
    unsubscribeC();
    client.disconnect();
  });
});

describe('TerminalView visibility-bound WebGL & scrollback defaults', () => {
  it('uses tightened default scrollback (3000) and attaches WebGL ONLY when both pane and document are visible', () => {
    expect(DEFAULT_TERMINAL_SCROLLBACK).toBe(3000);

    expect(
      shouldAttachWebgl({
        isPaneVisible: true,
        isDocumentVisible: true,
        webglUnsupported: false,
      }),
    ).toBe(true);

    expect(
      shouldAttachWebgl({
        isPaneVisible: false,
        isDocumentVisible: true,
        webglUnsupported: false,
      }),
    ).toBe(false);

    expect(
      shouldAttachWebgl({
        isPaneVisible: true,
        isDocumentVisible: false,
        webglUnsupported: false,
      }),
    ).toBe(false);

    expect(
      shouldAttachWebgl({
        isPaneVisible: true,
        isDocumentVisible: true,
        webglUnsupported: true,
      }),
    ).toBe(false);
  });
});
