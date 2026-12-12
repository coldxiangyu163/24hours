import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { API_ROUTES, type WsClientMessage, type WsPtyDataEvent, type WsServerEvent } from '@24hours/shared';
import xtermHeadless, { type Terminal } from '@xterm/headless';
import { startDaemonServer, type DaemonServerHandle } from '../src/server.js';
import type { PaneSnapshot } from '../src/terminalMirror.js';

const daemons: DaemonServerHandle[] = [];
const terminals: Terminal[] = [];
const tempDirs: string[] = [];
const exactFixtureReady = '\x1b[0m';
const replaySize = { cols: 24, rows: 6 };

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const terminal of terminals.splice(0)) terminal.dispose();
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setupPane(announceBoot = true, outputMode: 'lines' | 'exact' | 'boot-grid' = 'lines') {
  const root = mkdtempSync(join(tmpdir(), '24h-pty-snapshot-'));
  tempDirs.push(root);
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    authToken: '',
    dbPath: ':memory:',
    dataDir: join(root, 'data'),
    enableAutoStartPanes: false,
    enablePatrolScheduler: false,
  });
  daemons.push(daemon);
  const script = [
    'process.stdin.setRawMode?.(true);',
    'process.stdin.setEncoding("utf8");',
  ];
  if (outputMode === 'exact') {
    script.push(String.raw`
      const { execFileSync } = require('node:child_process');
      if (process.platform !== 'win32') {
        execFileSync('stty', ['-opost'], {
          stdio: ['inherit', 'ignore', 'inherit'],
        });
      }
      let pending = '';
      process.stdin.on('data', (text) => {
        pending += text;
        let end = pending.indexOf('\n');
        while (end !== -1) {
          const input = JSON.parse(pending.slice(0, end));
          process.stdout.write(input === null
            ? execFileSync('stty', ['size'], { stdio: ['inherit', 'pipe', 'inherit'] })
            : input);
          pending = pending.slice(end + 1);
          end = pending.indexOf('\n');
        }
      });
    `);
  } else {
    script.push('process.stdin.on("data", (text) => process.stdout.write(text + "\\n"));');
  }
  if (announceBoot && outputMode === 'boot-grid') {
    script.push(String.raw`
      const { execFileSync } = require('node:child_process');
      const size = execFileSync('stty', ['size'], { stdio: ['inherit', 'pipe', 'inherit'] }).toString().trim();
      const cols = Number(size.split(/\s+/)[1]);
      const text = 'ABCDEFGHIJ';
      const column = 1 + Math.max(0, text.length - cols);
      process.stdout.write(size + '\x1b[3J\x1b[2J\x1b[H' + text + '\x1b[2;' + column + 'HROW2\x1b[0m');
    `);
  } else if (announceBoot) {
    const ready = outputMode === 'exact' ? exactFixtureReady : 'READY\n';
    script.push(`process.stdout.write(${JSON.stringify(ready)});`);
  }
  const workspace = daemon.store.createWorkspace({
    name: 'PTY snapshot WebSocket test',
    repoPath: root,
    panes: [{
      name: 'PTY fixture',
      role: 'dev',
      adapterId: 'shell',
      command: process.execPath,
      args: ['-e', script.join(' ')],
      permissionScope: 'workspace-write',
      autoRestart: false,
      persistent: false,
      order: 0,
    }],
  });
  return { daemon, workspaceId: workspace.id, paneId: workspace.panes[0].id };
}

async function connectWs(daemon: DaemonServerHandle) {
  const ws = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}${API_ROUTES.WS}`);
  const events: WsServerEvent[] = [];
  ws.on('message', (raw) => {
    events.push(JSON.parse(raw.toString()) as WsServerEvent);
  });
  await once(ws, 'open');

  const send = (message: WsClientMessage) => {
    ws.send(JSON.stringify(message));
  };
  let ping = 0;
  const flush = async () => {
    const ts = ++ping;
    send({ type: 'ping', ts });
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'pong', ts }), { interval: 5 });
  };
  return { ws, events, send, flush };
}

function dataEvents(events: WsServerEvent[]) {
  return events.filter((event) => event.type === 'pty:data');
}

async function setupRunningPane() {
  const fixture = await setupPane();
  const { daemon, workspaceId, paneId } = fixture;
  const observer = await connectWs(daemon);
  observer.send({ type: 'pty:subscribe', paneId, includeBuffer: false });
  await observer.flush();

  const waitForOutput = (line: string) => vi.waitFor(() => {
    const output = dataEvents(observer.events).map((event) => event.data).join('').replaceAll('\r', '');
    expect(output).toContain(`${line}\n`);
  }, { interval: 5 });
  daemon.ptyManager.startPane(workspaceId, paneId);
  await waitForOutput('READY');

  const emit = async (line: string) => {
    expect(daemon.ptyManager.writeInput(paneId, line, false)).toBe(true);
    await waitForOutput(line);
  };
  return { ...fixture, observer, emit };
}

async function setupExactOutputPane(size = replaySize) {
  const fixture = await setupPane(true, 'exact');
  const { daemon, workspaceId, paneId } = fixture;
  const observer = await connectWs(daemon);
  observer.send({ type: 'pty:resize', paneId, ...size });
  observer.send({ type: 'pty:subscribe', paneId, includeBuffer: false });
  await observer.flush();

  const waitForOutput = (expected: string, start: number) => vi.waitFor(() => {
    const output = dataEvents(observer.events).slice(start).map(({ data }) => data).join('');
    expect(output).toBe(expected);
  }, { interval: 5 });
  expect(daemon.ptyManager.startPane(workspaceId, paneId)).toMatchObject(size);
  await waitForOutput(exactFixtureReady, 0);

  const emit = async (data: string) => {
    const start = dataEvents(observer.events).length;
    expect(daemon.ptyManager.writeInput(paneId, `${JSON.stringify(data)}\n`, false)).toBe(true);
    await waitForOutput(data, start);
    return dataEvents(observer.events).slice(start);
  };
  const resize = async ({ cols, rows }: typeof replaySize, ...localTerminals: Terminal[]) => {
    observer.send({ type: 'pty:resize', paneId, cols, rows });
    await observer.flush();
    for (const terminal of localTerminals) terminal.resize(cols, rows);
  };
  const subscribeSnapshot = async (reference: Terminal, restored: Terminal) => {
    const snapshotSeq = dataEvents(observer.events).at(-1)!.seq;
    const client = await connectWs(daemon);
    client.send({ type: 'pty:subscribe', paneId, includeBuffer: true });
    await vi.waitFor(() => expect(dataEvents(client.events)).toHaveLength(1), { interval: 5 });
    const [snapshot] = dataEvents(client.events);
    expect(snapshot).toMatchObject({
      workspaceId, paneId, seq: 0, snapshotSeq, cols: reference.cols, rows: reference.rows,
    });
    expect(snapshot.data).toBeTruthy();
    await writeData(restored, [snapshot]);
    expect(viewport(restored)).toEqual(viewport(reference));

    return async (data: string) => {
      const start = dataEvents(client.events).length;
      const live = await emit(data);
      await client.flush();
      const received = dataEvents(client.events).slice(start);
      expect(received).toEqual(live);
      await Promise.all([writeData(reference, live), writeData(restored, received)]);
      expect(viewport(restored)).toEqual(viewport(reference));
    };
  };
  return { ...fixture, observer, emit, resize, subscribeSnapshot };
}

async function writeData(terminal: Terminal, events: readonly WsPtyDataEvent[]) {
  for (const { data } of events) {
    if (!data) continue;
    const { promise, resolve } = Promise.withResolvers<void>();
    terminal.write(data, resolve);
    await promise;
  }
}

function viewport(terminal: Terminal) {
  const buffer = terminal.buffer.active;
  return {
    type: buffer.type,
    rows: Array.from({ length: terminal.rows }, (_, row) =>
      buffer.getLine(buffer.viewportY + row)!.translateToString(true)),
    cursorX: buffer.cursorX,
    cursorY: buffer.cursorY,
  };
}

function createTerminal(size = replaySize) {
  const terminal = new xtermHeadless.Terminal({ ...size, allowProposedApi: true });
  terminals.push(terminal);
  return terminal;
}

function cellRendition(terminal: Terminal, row: number, column: number) {
  const buffer = terminal.buffer.active;
  const cell = buffer.getLine(buffer.viewportY + row)!.getCell(column)!;
  return {
    chars: cell.getChars(),
    fgColor: cell.getFgColor(),
    fgColorMode: cell.getFgColorMode(),
    bgColor: cell.getBgColor(),
    bgColorMode: cell.getBgColorMode(),
    fgDefault: cell.isFgDefault(),
    bgDefault: cell.isBgDefault(),
    bold: Boolean(cell.isBold()),
    dim: Boolean(cell.isDim()),
    italic: Boolean(cell.isItalic()),
    underline: Boolean(cell.isUnderline()),
    blink: Boolean(cell.isBlink()),
    inverse: Boolean(cell.isInverse()),
    invisible: Boolean(cell.isInvisible()),
    overline: Boolean(cell.isOverline()),
    strikethrough: Boolean(cell.isStrikethrough()),
  };
}

describe('PTY snapshot subscriptions', () => {
  it('replays through the snapshot boundary and flushes only later PTY chunks in order', async () => {
    const { daemon, workspaceId, paneId, observer, emit } = await setupRunningPane();
    const client = await connectWs(daemon);
    const capture = Promise.withResolvers<void>();
    const captured = Promise.withResolvers<PaneSnapshot | null>();
    const release = Promise.withResolvers<void>();
    const getSnapshot = daemon.ptyManager.getPaneSnapshot.bind(daemon.ptyManager);
    const snapshotRequest = vi.spyOn(daemon.ptyManager, 'getPaneSnapshot').mockImplementationOnce(async (id) => {
      await capture.promise;
      const snapshot = await getSnapshot(id);
      captured.resolve(snapshot);
      await release.promise;
      return snapshot;
    });

    client.send({ type: 'pty:subscribe', paneId, includeBuffer: true });
    await client.flush();
    expect(snapshotRequest).toHaveBeenCalledExactlyOnceWith(paneId);
    expect(client.events).toContainEqual(expect.objectContaining({ type: 'pty:status', paneId }));
    await emit('IN_SNAPSHOT');
    capture.resolve();
    const snapshot = await captured.promise;
    if (!snapshot) throw new Error('Expected a headless snapshot from the running pane');
    expect(snapshot.data).toContain('IN_SNAPSHOT');
    expect(snapshot.seq).toBe(dataEvents(observer.events).at(-1)?.seq);

    await emit('AFTER_BOUNDARY_FIRST');
    await emit('AFTER_BOUNDARY_SECOND');
    await client.flush();
    expect(dataEvents(client.events)).toEqual([]);

    release.resolve();
    await Promise.all([client.flush(), observer.flush()]);
    const replay = {
      type: 'pty:data', workspaceId, paneId, data: snapshot.data, seq: 0,
      snapshotSeq: snapshot.seq, cols: snapshot.cols, rows: snapshot.rows, ts: expect.any(String),
    };
    // Live subscribers (observer) micro-batch rapid PTY chunks within WS_PTY_BATCH_WINDOW_MS while
    // pending replay subscribers (client) flush exact per-chunk events after snapshot.seq. Compare
    // contiguous sequence coverage and byte-exact stream parity rather than accidental batch framing.
    const expectContiguousAfterBoundary = (
      received: readonly WsPtyDataEvent[],
      expected: readonly WsPtyDataEvent[],
    ) => {
      expect(expected.length).toBeGreaterThan(0);
      expect(received.length).toBeGreaterThan(0);
      let prevSeq = snapshot.seq;
      for (const event of received) {
        expect(event).toMatchObject({
          type: 'pty:data', workspaceId, paneId, ts: expect.any(String),
        });
        const firstSeq = event.firstSeq ?? event.seq;
        expect(firstSeq).toBe(prevSeq + 1);
        expect(event.seq).toBeGreaterThanOrEqual(firstSeq);
        prevSeq = event.seq;
      }
      expect(prevSeq).toBe(expected.at(-1)!.seq);
      expect(received.map((event) => event.data).join('')).toBe(
        expected.map((event) => event.data).join(''),
      );
    };

    const pending = dataEvents(observer.events).filter((event) => event.seq > snapshot.seq);
    const clientAfterRelease = dataEvents(client.events);
    expect(clientAfterRelease[0]).toEqual(replay);
    expectContiguousAfterBoundary(clientAfterRelease.slice(1), pending);

    const clientLiveStart = clientAfterRelease.length;
    const observerLiveStart = dataEvents(observer.events).length;
    await emit('AFTER_REPLAY');
    await Promise.all([client.flush(), observer.flush()]);
    // Once promoted to live, client receives the exact same live frames as observer.
    expect(dataEvents(client.events).slice(clientLiveStart)).toEqual(
      dataEvents(observer.events).slice(observerLiveStart),
    );
    expectContiguousAfterBoundary(
      dataEvents(client.events).slice(1),
      dataEvents(observer.events).filter((event) => event.seq > snapshot.seq),
    );
  });

  it('keeps the live sequence increasing when the pane restarts on the same subscription', async () => {
    const { daemon, workspaceId, paneId, observer, emit } = await setupRunningPane();
    await emit('BEFORE_RESTART');
    const boundary = dataEvents(observer.events).at(-1)!.seq;
    const client = await connectWs(daemon);
    client.send({ type: 'pty:subscribe', paneId });
    await vi.waitFor(() => expect(dataEvents(client.events)).toContainEqual(expect.objectContaining({
      paneId, seq: 0, snapshotSeq: boundary, data: expect.stringContaining('BEFORE_RESTART'),
    })), { interval: 5 });

    daemon.ptyManager.restartPane(workspaceId, paneId);
    await vi.waitFor(() => expect(dataEvents(observer.events)
      .filter(({ seq }) => seq > boundary).map(({ data }) => data).join('')).toContain('READY'), { interval: 5 });
    await emit('FIRST_LIVE_AFTER_RESTART');
    await client.flush();
    const live = dataEvents(client.events).slice(1);
    expect(live.map(({ seq }) => seq)).toEqual(dataEvents(observer.events)
      .slice(-live.length).map(({ seq }) => seq));
    expect(live.map(({ data }) => data).join('').match(/FIRST_LIVE_AFTER_RESTART/g)).toHaveLength(1);
    expect(live.every(({ seq }) => seq > boundary)).toBe(true);
  });

  it('handles resize before subscribe and sends a snapshot for an empty terminal', async () => {
    const { daemon, workspaceId, paneId } = await setupPane(false);
    const client = await connectWs(daemon);
    client.send({ type: 'pty:resize', paneId, cols: 79, rows: 23 });
    await client.flush();
    expect(daemon.ptyManager.startPane(workspaceId, paneId)).toMatchObject({ cols: 79, rows: 23 });

    client.send({ type: 'pty:resize', paneId, cols: 83, rows: 21 });
    client.send({ type: 'pty:subscribe', paneId, includeBuffer: true });
    await vi.waitFor(() => expect(dataEvents(client.events)).toEqual([{
      type: 'pty:data', workspaceId, paneId, data: '', seq: 0,
      snapshotSeq: 0, cols: 83, rows: 21, ts: expect.any(String),
    }]), { interval: 5 });
  });

  it.skipIf(process.platform === 'win32')('keeps a narrow PTY grid and its right-edge redraw consistent on replay', async () => {
    const { paneId, observer, resize, emit, subscribeSnapshot } = await setupExactOutputPane({ cols: 10, rows: 21 });
    const size = { cols: 8, rows: 21 };
    const reference = createTerminal({ cols: 10, rows: 21 });
    await resize(size, reference);

    const start = dataEvents(observer.events).length;
    observer.send({ type: 'pty:input', paneId, data: 'null\n', fromHuman: false });
    const sttySize = await vi.waitFor(() => {
      const output = dataEvents(observer.events).slice(start).map(({ data }) => data).join('');
      expect(output).toMatch(/^\d+\s+\d+\s*\n$/);
      const [rows, cols] = output.trim().split(/\s+/).map(Number);
      return { cols, rows };
    }, { interval: 5 });
    expect(sttySize).toEqual(size);

    const text = 'ABCDEFGHIJ';
    // Start the second-row redraw after whichever characters the real PTY wrapped.
    const redrawColumn = 1 + Math.max(0, text.length - size.cols);
    await writeData(reference, await emit(`\x1b[2J\x1b[H${text}\x1b[2;${redrawColumn}HROW2`));
    const restored = createTerminal(size);
    await subscribeSnapshot(reference, restored);
    expect(viewport(restored).rows.slice(0, 2)).toEqual(['ABCDEFGH', 'IJROW2']);
  });

  it.skipIf(process.platform === 'win32').each(['restart', 'stop and start', 'first start'] as const)(
    'draws the first frame at the last subscribed narrow grid on %s',
    async (action) => {
      const { daemon, workspaceId, paneId } = await setupPane(true, 'boot-grid');
      const size = { cols: 8, rows: action === 'first start' ? 21 : 23 };
      const saved = action === 'first start' ? undefined : { cols: 46, rows: 25 };
      if (saved) daemon.store.setPaneDimensions(paneId, saved.cols, saved.rows);
      const observer = await connectWs(daemon);
      observer.send({ type: 'pty:subscribe', paneId, includeBuffer: false });
      await observer.flush();

      const startPane = () => daemon.ptyManager.startPane(workspaceId, paneId);
      const stopPane = () => daemon.ptyManager.stopPane(workspaceId, paneId);
      const live = createTerminal(saved ?? size);
      const readFirstFrame = async (start: number) => {
        const events = await vi.waitFor(() => {
          const events = dataEvents(observer.events).slice(start);
          const output = events.map(({ data }) => data).join('');
          expect(output).toMatch(/ROW2\x1b\[0m$/);
          const stty = output.slice(0, output.indexOf('\x1b')).split(/\s+/).map(Number);
          expect(stty).toEqual([live.rows, live.cols]);
          return events;
        }, { interval: 5 });
        await writeData(live, events);
      };

      if (saved) {
        expect(startPane()).toMatchObject(saved);
        await readFirstFrame(0);
        live.resize(size.cols, size.rows);
      }
      observer.send({ type: 'pty:resize', paneId, ...size });
      await observer.flush();
      if (action === 'stop and start') expect(stopPane().status).toBe('exited');
      const start = dataEvents(observer.events).length;
      expect(action === 'restart' ? daemon.ptyManager.restartPane(workspaceId, paneId) : startPane())
        .toMatchObject(size);
      await readFirstFrame(start);
      expect(viewport(live).rows.slice(0, 2)).toEqual(['ABCDEFGH', 'IJROW2']);

      const reader = await connectWs(daemon);
      reader.send({ type: 'pty:subscribe', paneId, includeBuffer: true });
      const snapshot = await vi.waitFor(() => {
        const events = dataEvents(reader.events);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ seq: 0, ...size });
        return events;
      }, { interval: 5 });
      const restored = createTerminal(size);
      await writeData(restored, snapshot);
      expect(viewport(restored)).toEqual(viewport(live));
      stopPane();
      expect(daemon.store.getPaneDimensions(paneId)).toEqual(saved);
    },
  );

  it('drops pending data and late snapshots on replacement and unsubscribe', async () => {
    const { daemon, paneId, observer, emit } = await setupRunningPane();
    const client = await connectWs(daemon);
    const first = Promise.withResolvers<PaneSnapshot | null>();
    const second = Promise.withResolvers<PaneSnapshot | null>();
    const snapshotRequest = vi.spyOn(daemon.ptyManager, 'getPaneSnapshot')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    client.send({ type: 'pty:subscribe', paneId, includeBuffer: true });
    await client.flush();
    await emit('FIRST_PENDING');
    client.send({ type: 'pty:subscribe', paneId, includeBuffer: true });
    await client.flush();
    expect(snapshotRequest).toHaveBeenCalledTimes(2);
    await emit('SECOND_PENDING');

    first.resolve({ data: 'stale first snapshot', seq: 0, cols: 120, rows: 36 });
    await client.flush();
    expect(dataEvents(client.events)).toEqual([]);

    client.send({ type: 'pty:unsubscribe', paneId });
    await client.flush();
    second.resolve({ data: 'stale second snapshot', seq: 0, cols: 120, rows: 36 });
    await emit('AFTER_UNSUBSCRIBE');
    await client.flush();
    expect(dataEvents(client.events)).toEqual([]);

    const boundary = dataEvents(observer.events).at(-1)!.seq;
    client.send({ type: 'pty:subscribe', paneId, includeBuffer: false });
    await client.flush();
    await emit('AFTER_RESUBSCRIBE');
    await client.flush();
    expect(dataEvents(client.events)).toEqual(dataEvents(observer.events).filter((event) => event.seq > boundary));
  });

  it('clears the pending replay deadline when the socket disconnects', async () => {
    const { daemon, paneId } = await setupPane();
    const accepted = once(daemon.wss, 'connection');
    const client = await connectWs(daemon);
    const [serverSocket] = await accepted as [WebSocket];
    const entered = Promise.withResolvers<void>();
    const snapshot = Promise.withResolvers<PaneSnapshot | null>();
    vi.spyOn(daemon.ptyManager, 'getPaneSnapshot').mockImplementationOnce(() => {
      entered.resolve();
      return snapshot.promise;
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const baseline = vi.getTimerCount();
    client.send({ type: 'pty:subscribe', paneId, includeBuffer: true });
    await entered.promise;
    expect(vi.getTimerCount()).toBe(baseline + 1);

    const closed = once(serverSocket, 'close');
    client.ws.terminate();
    await closed;
    expect(vi.getTimerCount()).toBe(baseline);
    snapshot.resolve({ data: 'late snapshot', seq: 0, cols: 120, rows: 36 });
    await snapshot.promise;
    expect(dataEvents(client.events)).toEqual([]);
  });

  it.each(['null', 'synchronous throw', 'rejection', 'timeout'] as const)(
    'falls back to one raw replay and streams later chunks after %s',
    async (failure) => {
      const { daemon, workspaceId, paneId, observer, emit } = await setupRunningPane();
      const client = await connectWs(daemon);
      const pending = Promise.withResolvers<PaneSnapshot | null>();
      const snapshotRequest = vi.spyOn(daemon.ptyManager, 'getPaneSnapshot').mockImplementationOnce(() => {
        if (failure === 'synchronous throw') throw new Error('snapshot failed synchronously');
        return pending.promise;
      });

      if (failure === 'synchronous throw') await emit('IN_RAW_REPLAY');
      client.send({ type: 'pty:subscribe', paneId, includeBuffer: true });
      await client.flush();
      expect(snapshotRequest).toHaveBeenCalledExactlyOnceWith(paneId);
      if (failure !== 'synchronous throw') {
        await emit('IN_RAW_REPLAY');
        await client.flush();
        expect(dataEvents(client.events)).toEqual([]);
      }

      const boundary = dataEvents(observer.events).at(-1)!.seq;
      const raw = daemon.ptyManager.getPaneRawScrollback(paneId);
      if (failure === 'null') pending.resolve(null);
      if (failure === 'rejection') pending.reject(new Error('snapshot rejected'));
      const replay = { type: 'pty:data', workspaceId, paneId, data: raw, seq: 0, ts: expect.any(String) };
      await vi.waitFor(() => expect(dataEvents(client.events)).toEqual([replay]), { interval: 10, timeout: 2_500 });

      if (failure === 'timeout') pending.resolve({ data: 'late snapshot', seq: 0, cols: 120, rows: 36 });
      await emit('AFTER_RAW_REPLAY');
      await client.flush();
      expect(dataEvents(client.events)).toEqual([
        replay,
        ...dataEvents(observer.events).filter((event) => event.seq > boundary),
      ]);
    },
  );

  it('excludes the current batch from a late live-only subscription', async () => {
    const { daemon, paneId, observer } = await setupRunningPane();
    const client = await connectWs(daemon);
    const session = daemon.ptyManager['sessions'].get(paneId)!;
    daemon.ptyManager['handlePtyOutput'](session, 'before-subscribe');
    client.send({ type: 'pty:subscribe', paneId, includeBuffer: false });
    await client.flush();
    daemon.ptyManager['handlePtyOutput'](session, 'after-subscribe');
    const read = (peer: typeof client) => dataEvents(peer.events).map(e => e.data).join('');
    await vi.waitFor(() => expect(read(client)).toContain('after-subscribe'));
    expect(read(observer)).toContain('before-subscribeafter-subscribe');
    expect(read(client)).not.toContain('before-subscribe');
  });

  it('delivers pane status to workspace subscribers without sending PTY output', async () => {
    const { daemon, workspaceId, paneId, emit } = await setupRunningPane();
    const client = await connectWs(daemon);
    client.send({ type: 'workspace:subscribe', workspaceId });
    await client.flush();
    expect(client.events).toContainEqual(expect.objectContaining({ type: 'pty:status', workspaceId, paneId }));

    await emit('WORKSPACE_ONLY_HIDDEN_OUTPUT');
    daemon.ptyManager.reportStatus(workspaceId, paneId, 'done');
    await client.flush();
    expect(client.events).toContainEqual(expect.objectContaining({
      type: 'pty:status', workspaceId, paneId, state: expect.objectContaining({ status: 'done' }),
    }));
    expect(dataEvents(client.events)).toEqual([]);
  });

  describe.each(['normal', 'alternate'] as const)('%s buffer', (buffer) => {
    it.each([
      {
        name: 'an unfinished CSI',
        before: '\x1b[2;3Hanchor\x1b[4;',
        after: '7Hresume',
        expected: { rows: ['', '  anchor', '', '      resume', '', ''], cursorX: 12, cursorY: 3 },
      },
      {
        name: 'DECSTBM margins across a line feed',
        before: [
          '\x1b[1;1Hheader', '\x1b[2;1Hfirst', '\x1b[3;1Hsecond', '\x1b[4;1Hthird', '\x1b[5;1Hfooter',
          '\x1b[2;4r', '\x1b[4;3H',
        ].join(''),
        after: '\nreplacement',
        expected: { rows: ['header', 'second', 'third', '  replacement', 'footer', ''], cursorX: 13, cursorY: 3 },
      },
      ...[
        { name: 'DECSC/DECRC', save: '\x1b7', restore: '\x1b8' },
        { name: 'CSI s/u', save: '\x1b[s', restore: '\x1b[u' },
      ].map(({ name, save, restore }) => ({
        name,
        before: `\x1b[2;4Hsave${save}\x1b[4;6Hredraw`,
        after: `${restore}restored`,
        expected: { rows: ['', '   saverestored', '', '     redraw', '', ''], cursorX: 15, cursorY: 1 },
      })),
    ])('preserves $name across snapshot replay', async ({ before, after, expected }) => {
      const { observer, emit, subscribeSnapshot } = await setupExactOutputPane();
      if (buffer === 'alternate') {
        // Mode 47 leaves the normal buffer's saved cursor distinct from its current cursor.
        await emit('\x1b[2;3Hnormal\x1b7\x1b[5;12H\x1b[?47h');
      }
      await emit(before);
      const reference = createTerminal();
      const restored = createTerminal();
      await writeData(reference, dataEvents(observer.events));
      expect(viewport(reference).type).toBe(buffer);
      const applyLive = await subscribeSnapshot(reference, restored);
      await applyLive(after);
      expect(viewport(reference)).toEqual({ type: buffer, ...expected });

      if (buffer === 'alternate') {
        await applyLive('\x1b[?47l\x1b8-return');
        expect(viewport(reference)).toEqual({
          type: 'normal', rows: ['', '  normal-return', '', '', '', ''], cursorX: 15, cursorY: 1,
        });
      }
    });
  });

  describe('saved cursor rows across resizes', () => {
    const expandedSize = { cols: 106, rows: 42 };
    const compactSize = { cols: 106, rows: 23 };

    it('restores row 35 after replay at 23 rows and expansion back to 42 rows', async () => {
      const { observer, emit, resize, subscribeSnapshot } = await setupExactOutputPane(expandedSize);
      const reference = createTerminal(expandedSize);
      const restored = createTerminal(expandedSize);

      await emit('\x1b[35;4H\x1b7\x1b[4;6Hanchor');
      await writeData(reference, dataEvents(observer.events));
      await resize(compactSize, reference, restored);
      const applyLive = await subscribeSnapshot(reference, restored);

      await resize(expandedSize, reference, restored);
      expect(viewport(restored)).toEqual(viewport(reference));
      await applyLive('\x1b8PATCH');
      const frame = viewport(reference);
      expect(frame).toMatchObject({ cursorX: 8, cursorY: 34 });
      expect(frame.rows[34]).toBe('   PATCH');
    });

    it.each([
      { when: 'immediately', expand: false, cursorY: 0, patchedRow: 'row-06PATCH' },
      { when: 'after expansion', expand: true, cursorY: 2, patchedRow: 'row-02PATCH' },
    ])('restores a saved scrollback row $when', async ({ expand, cursorY, patchedRow }) => {
      const { observer, emit, resize, subscribeSnapshot } = await setupExactOutputPane(compactSize);
      const reference = createTerminal(compactSize);
      const restored = createTerminal(compactSize);
      const savedRow = 2;
      const scrollbackRows = 6;
      const history = Array.from({ length: compactSize.rows + scrollbackRows }, (_, row) => {
        const text = `row-${String(row).padStart(2, '0')}`;
        return row === savedRow ? `${text}\x1b7` : text;
      });

      await emit(history.join('\r\n'));
      await writeData(reference, dataEvents(observer.events));
      expect(reference.buffer.active.baseY).toBe(scrollbackRows);
      const applyLive = await subscribeSnapshot(reference, restored);
      expect(restored.buffer.active.baseY).toBe(scrollbackRows);

      if (expand) {
        await resize(expandedSize, reference, restored);
        expect(reference.buffer.active.baseY).toBe(0);
        expect(restored.buffer.active.baseY).toBe(0);
        expect(viewport(restored)).toEqual(viewport(reference));
      }

      await applyLive('\x1b8PATCH');
      const frame = viewport(reference);
      expect(frame).toMatchObject({ cursorX: patchedRow.length, cursorY });
      expect(frame.rows[cursorY]).toBe(patchedRow);
    });
  });

  it.each([
    {
      name: 'DEC line charset and red foreground',
      beforeSave: '\x1b(0\x1b[31m',
      afterSave: '\x1b(B\x1b[32m',
      expectedSaved: { chars: '\u2500', fgColor: 1 },
      expectedCurrent: { fgColor: 2 },
    },
    {
      name: '256-color palette',
      beforeSave: '\x1b[38;5;9;48;5;153m',
      afterSave: '\x1b[91;46m',
      expectedSaved: { chars: 'q', fgColor: 9, bgColor: 153 },
      expectedCurrent: { fgColor: 9, bgColor: 6 },
    },
    {
      name: 'RGB foreground and background',
      beforeSave: '\x1b[38;2;17;34;51;48;2;68;85;102m',
      afterSave: '\x1b[33;45m',
      expectedSaved: { chars: 'q', fgColor: 0x112233, bgColor: 0x445566 },
      expectedCurrent: { fgColor: 3, bgColor: 5 },
    },
    {
      name: 'colon colors and saved modifiers',
      beforeSave: '\x1b[1;2;3;4;5;7;8;9;53;38:2::11:22:33;48:5:142m',
      afterSave: '\x1b[22;23;24;25;27;28;29;55;39;49m',
      expectedSaved: {
        chars: 'q', fgColor: 0x0b1621, bgColor: 142, bold: true, dim: true, italic: true,
        underline: true, blink: true, inverse: true, invisible: true, overline: true, strikethrough: true,
      },
      expectedCurrent: {
        fgDefault: true, bgDefault: true, bold: false, dim: false, italic: false,
        underline: false, blink: false, inverse: false, invisible: false, overline: false, strikethrough: false,
      },
    },
    {
      name: 'SGR reset and selective attribute resets',
      beforeSave: '\x1b[1;2;4;31;44m\x1b[0;1;2;3;9m\x1b[22m',
      afterSave: '\x1b[0;1;2;32;45m',
      expectedSaved: {
        chars: 'q', fgDefault: true, bgDefault: true, bold: false, dim: false,
        underline: false, italic: true, strikethrough: true,
      },
      expectedCurrent: { fgColor: 2, bgColor: 5, bold: true, dim: true, italic: false, strikethrough: false },
    },
  ])('restores saved $name after snapshot replay', async ({ beforeSave, afterSave, expectedSaved, expectedCurrent }) => {
    const { observer, emit, subscribeSnapshot } = await setupExactOutputPane();
    const reference = createTerminal();
    const restored = createTerminal();

    await emit(`\x1b[2;4H${beforeSave}\x1b7${afterSave}\x1b[4;6Hanchor`);
    await writeData(reference, dataEvents(observer.events));
    const applyLive = await subscribeSnapshot(reference, restored);
    await applyLive('q\x1b8q');

    const current = cellRendition(reference, 3, 11);
    const saved = cellRendition(reference, 1, 3);
    expect(current).toMatchObject({ chars: 'q', ...expectedCurrent });
    expect(saved).toMatchObject(expectedSaved);
    expect(cellRendition(restored, 3, 11)).toEqual(current);
    expect(cellRendition(restored, 1, 3)).toEqual(saved);
    expect(viewport(reference)).toMatchObject({ cursorX: 4, cursorY: 1 });
  });
});
