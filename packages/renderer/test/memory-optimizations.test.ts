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

  it('passes snapshot geometry and drops live sequences already captured by the replay', () => {
    const client = new DaemonWsClient();
    const paneId = 'pane-dev';
    const receive = vi.fn();
    client.connect('http://daemon.test');
    const sock = MockWebSocket.instances[0]!;
    sock.emitOpen();
    client.subscribePane(paneId, receive);
    const emitData = (data: string, seq: number, snapshot?: Partial<{ snapshotSeq: number; cols: number; rows: number }>) => {
      sock.emitMessage({
        type: 'pty:data', workspaceId: 'ws-1', paneId, data, seq, ts: '2026-11-26T00:00:00.000Z', ...snapshot,
      });
    };

    emitData('superseded live output', 12);
    emitData('snapshot', 0, { snapshotSeq: 20, cols: 43, rows: 27 });
    emitData('covered by snapshot', 19);
    emitData('snapshot boundary', 20);
    const receiveCachedSnapshot = vi.fn();
    client.subscribePane(paneId, receiveCachedSnapshot);
    expect(receiveCachedSnapshot).toHaveBeenCalledExactlyOnceWith('snapshot', 20, true, { cols: 43, rows: 27 });

    emitData('live tail', 21);
    emitData('duplicate', 21);
    expect(receive.mock.calls).toEqual([
      ['superseded live output', 12, false],
      ['snapshot', 0, true, { cols: 43, rows: 27 }],
      ['live tail', 21, false],
    ]);
    const receiveJoinedCache = vi.fn();
    client.subscribePane(paneId, receiveJoinedCache);
    expect(receiveJoinedCache).toHaveBeenCalledExactlyOnceWith('snapshotlive tail', 21, true);

    emitData('cutoff only', 0, { snapshotSeq: 25 });
    emitData('covered by cutoff', 25);
    emitData('next chunk', 26);
    expect(receive.mock.calls.slice(-2)).toEqual([['cutoff only', 0, true], ['next chunk', 26, false]]);

    emitData('width only', 0, { cols: 78 });
    expect(receive).toHaveBeenLastCalledWith('width only', 0, true, { cols: 78, rows: undefined });

    emitData('legacy raw replay', 0);
    emitData('next session', 1);
    emitData('duplicate', 1);
    expect(receive.mock.calls.slice(-2)).toEqual([['legacy raw replay', 0, true], ['next session', 1, false]]);
    expect(client.getCachedPaneChars(paneId)).toBe('legacy raw replaynext session'.length);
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
      { type: 'pty:resize', paneId: 'pane-dev', cols: 92, rows: 30 },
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

  it('flushes only the latest valid grid before subscribing when the WebSocket opens', () => {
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
      { type: 'pty:resize', paneId, cols: 114, rows: 38 },
      { type: 'pty:subscribe', paneId, includeBuffer: true },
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
      { type: 'pty:resize', paneId, cols: 131, rows: 44 },
      { type: 'pty:subscribe', paneId, includeBuffer: true },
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
      { type: 'pty:resize', paneId, cols: 140, rows: 45 },
      { type: 'pty:subscribe', paneId, includeBuffer: true },
    ]);
    client.disconnect();
  });

  it('keeps the other client streaming while a hidden client reconnects without touching the pane', () => {
    const paneId = 'pane-dev';
    const subscribe = { type: 'pty:subscribe', paneId, includeBuffer: true };
    const hiddenClient = new DaemonWsClient();
    const visibleClient = new DaemonWsClient();
    hiddenClient.connect('http://daemon.test');
    visibleClient.connect('http://daemon.test');
    const firstHidden = MockWebSocket.instances[0]!;
    const visible = MockWebSocket.instances[1]!;
    firstHidden.emitOpen();
    visible.emitOpen();
    hiddenClient.subscribeWorkspace('ws-1');

    expect(hiddenClient.sendResize(paneId, 119, 28)).toBe(true);
    const hide = hiddenClient.subscribePane(paneId, vi.fn());
    expect(firstHidden.ptyMessages()).toEqual([{ type: 'pty:resize', paneId, cols: 119, rows: 28 }, subscribe]);
    expect(visibleClient.sendResize(paneId, 149, 35)).toBe(true);
    const receive = vi.fn();
    visibleClient.subscribePane(paneId, receive);
    const visibleMessages = [{ type: 'pty:resize', paneId, cols: 149, rows: 35 }, subscribe];
    expect(visible.ptyMessages()).toEqual(visibleMessages);

    const output = {
      type: 'pty:data', workspaceId: 'ws-1', paneId, data: 'live output', seq: 1, ts: '2026-11-26T00:00:00.000Z',
    };
    firstHidden.emitMessage(output);
    expect(hiddenClient.getCachedPaneCount()).toBe(1);
    hide();
    expect(hiddenClient.getCachedPaneCount()).toBe(0);
    expect(firstHidden.ptyMessages().at(-1)).toEqual({ type: 'pty:unsubscribe', paneId });

    firstHidden.close();
    vi.advanceTimersByTime(600);
    const secondHidden = MockWebSocket.instances[2]!;
    secondHidden.emitOpen();
    hiddenClient.setPtyStreamingPaused(true);
    hiddenClient.setPtyStreamingPaused(false);
    expect(secondHidden.ptyMessages()).toEqual([]);
    expect(secondHidden.sent.map((raw) => JSON.parse(raw))).toEqual([
      { type: 'workspace:subscribe', workspaceId: '*' },
      { type: 'workspace:subscribe', workspaceId: 'ws-1' },
    ]);
    visible.emitMessage(output);
    expect(receive).toHaveBeenCalledExactlyOnceWith('live output', 1, false);
    expect(visible.ptyMessages()).toEqual(visibleMessages);

    expect(hiddenClient.sendResize(paneId, 124, 30)).toBe(true);
    hiddenClient.subscribePane(paneId, vi.fn());
    expect(secondHidden.ptyMessages()).toEqual([{ type: 'pty:resize', paneId, cols: 124, rows: 30 }, subscribe]);
    hiddenClient.disconnect();
    visibleClient.disconnect();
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
    expect(first.ptyMessages()).toEqual([resizeMessage, subscribeMessage]);

    unsubscribeA();
    client.disconnect();
    client.connect('http://daemon.test');
    const second = MockWebSocket.instances[1]!;
    second.emitOpen();
    expect(second.ptyMessages()).toEqual([resizeMessage, subscribeMessage]);

    unsubscribeB();
    const unsubscribeC = client.subscribePane(paneId, vi.fn());
    expect(second.ptyMessages().slice(2)).toEqual([{ type: 'pty:unsubscribe', paneId }, subscribeMessage]);
    unsubscribeC();
    client.disconnect();
  });

  it('blocks pty:resize for hidden panes, reports pty:visibility, and reconnects hidden panes with active: false', () => {
    const client = new DaemonWsClient();
    const paneId = 'pane-hidden';
    client.connect('http://daemon.test');
    const first = MockWebSocket.instances[0]!;
    first.emitOpen();

    expect(client.sendResize(paneId, 110, 32)).toBe(true);
    const unsub = client.subscribePane(paneId, vi.fn());
    expect(client.setPaneVisibility(paneId, false)).toBe(true);
    // While hidden, resize attempts must be suppressed without sending pty:resize
    expect(client.sendResize(paneId, 80, 24)).toBe(false);
    expect(first.ptyMessages()).toEqual([
      { type: 'pty:resize', paneId, cols: 110, rows: 32 },
      { type: 'pty:subscribe', paneId, includeBuffer: true },
      { type: 'pty:visibility', paneId, active: false },
    ]);

    // Reconnect while pane is still hidden must NOT push pty:resize and must subscribe with active: false
    client.disconnect();
    client.connect('http://daemon.test');
    const second = MockWebSocket.instances[1]!;
    second.emitOpen();
    expect(second.ptyMessages()).toEqual([
      { type: 'pty:subscribe', paneId, includeBuffer: true, active: false },
    ]);

    // Returning visible re-enables pty:visibility / pty:resize
    expect(client.setPaneVisibility(paneId, true, { size: { cols: 110, rows: 32 } })).toBe(true);
    expect(second.ptyMessages().slice(-1)).toEqual([
      { type: 'pty:visibility', paneId, active: true, cols: 110, rows: 32 },
    ]);

    unsub();
    client.disconnect();
  });

  it('requests a fresh snapshot on sequence gap (seq > lastSeq + 1) and ignores discontinuous chunks until replay arrives', () => {
    const client = new DaemonWsClient();
    const paneId = 'pane-gap';
    const received: Array<{ data: string; seq: number; isReplay: boolean }> = [];
    client.connect('http://daemon.test');
    const sock = MockWebSocket.instances[0]!;
    sock.emitOpen();

    const unsub = client.subscribePane(paneId, (data, seq, isReplay) => {
      received.push({ data, seq, isReplay });
    });
    const emitData = (data: string, seq: number, snapshotSeq?: number) => {
      sock.emitMessage({
        type: 'pty:data',
        workspaceId: 'ws-1',
        paneId,
        data,
        seq,
        ...(snapshotSeq !== undefined ? { snapshotSeq } : {}),
        ts: '2026-11-26T00:00:00.000Z',
      });
    };

    emitData('snap-1', 0, 10);
    emitData('live-11', 11);
    // Gap: seq 12 was lost; seq 13 and seq 14 must NOT be forwarded before resync snapshot
    emitData('gapped-13', 13);
    emitData('gapped-14', 14);
    expect(sock.ptyMessages()).toEqual([
      { type: 'pty:subscribe', paneId, includeBuffer: true },
      { type: 'pty:subscribe', paneId, includeBuffer: true },
    ]);
    expect(received).toEqual([
      { data: 'snap-1', seq: 0, isReplay: true },
      { data: 'live-11', seq: 11, isReplay: false },
    ]);

    // Fresh snapshot closes the gap and resumes live streaming from snapshotSeq + 1
    emitData('snap-recovered', 0, 14);
    emitData('live-15', 15);
    expect(received).toEqual([
      { data: 'snap-1', seq: 0, isReplay: true },
      { data: 'live-11', seq: 11, isReplay: false },
      { data: 'snap-recovered', seq: 0, isReplay: true },
      { data: 'live-15', seq: 15, isReplay: false },
    ]);

    unsub();
    client.disconnect();
  });
});

describe('TerminalView visibility-bound WebGL & scrollback defaults', () => {
  it('aligns default scrollback to 5000 and attaches WebGL ONLY when both pane and document are visible', () => {
    expect(DEFAULT_TERMINAL_SCROLLBACK).toBe(5000);

    expect(
      shouldAttachWebgl({
        isPaneVisible: true,
        isDocumentVisible: true,
        webglUnsupported: false,
        platform: 'linux',
      }),
    ).toBe(true);

    expect(
      shouldAttachWebgl({
        isPaneVisible: false,
        isDocumentVisible: true,
        webglUnsupported: false,
        platform: 'linux',
      }),
    ).toBe(false);

    expect(
      shouldAttachWebgl({
        isPaneVisible: true,
        isDocumentVisible: false,
        webglUnsupported: false,
        platform: 'linux',
      }),
    ).toBe(false);

    expect(
      shouldAttachWebgl({
        isPaneVisible: true,
        isDocumentVisible: true,
        webglUnsupported: true,
        platform: 'linux',
      }),
    ).toBe(false);
  });
});
