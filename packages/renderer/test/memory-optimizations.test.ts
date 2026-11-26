import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
