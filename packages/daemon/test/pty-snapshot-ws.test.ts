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
const tempDirs: string[] = [];
const exactFixtureReady = '\x1b[0m';
const replaySize = { cols: 24, rows: 6 };

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setupPane(announceBoot = true, outputMode: 'lines' | 'exact' = 'lines') {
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
      if (process.platform !== 'win32') {
        require('node:child_process').execFileSync('stty', ['-opost'], {
          stdio: ['inherit', 'ignore', 'inherit'],
        });
      }
      let pending = '';
      process.stdin.on('data', (text) => {
        pending += text;
        let end = pending.indexOf('\n');
        while (end !== -1) {
          process.stdout.write(JSON.parse(pending.slice(0, end)));
          pending = pending.slice(end + 1);
          end = pending.indexOf('\n');
        }
      });
    `);
  } else {
    script.push('process.stdin.on("data", (text) => process.stdout.write(text + "\\n"));');
  }
  if (announceBoot) {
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

async function setupExactOutputPane() {
  const fixture = await setupPane(true, 'exact');
  const { daemon, workspaceId, paneId } = fixture;
  const observer = await connectWs(daemon);
  observer.send({ type: 'pty:resize', paneId, ...replaySize });
  observer.send({ type: 'pty:subscribe', paneId, includeBuffer: false });
  await observer.flush();

  const waitForOutput = (expected: string, start: number) => vi.waitFor(() => {
    const output = dataEvents(observer.events).slice(start).map(({ data }) => data).join('');
    expect(output).toBe(expected);
  }, { interval: 5 });
  expect(daemon.ptyManager.startPane(workspaceId, paneId)).toMatchObject(replaySize);
  await waitForOutput(exactFixtureReady, 0);

  const emit = async (data: string) => {
    const start = dataEvents(observer.events).length;
    expect(daemon.ptyManager.writeInput(paneId, `${JSON.stringify(data)}\n`, false)).toBe(true);
    await waitForOutput(data, start);
    return dataEvents(observer.events).slice(start);
  };
  return { ...fixture, observer, emit };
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
    await client.flush();
    const replay = {
      type: 'pty:data', workspaceId, paneId, data: snapshot.data, seq: 0,
      snapshotSeq: snapshot.seq, cols: snapshot.cols, rows: snapshot.rows, ts: expect.any(String),
    };
    const pending = dataEvents(observer.events).filter((event) => event.seq > snapshot.seq);
    expect(dataEvents(client.events)).toEqual([replay, ...pending]);

    await emit('AFTER_REPLAY');
    await client.flush();
    expect(dataEvents(client.events)).toEqual([
      replay,
      ...dataEvents(observer.events).filter((event) => event.seq > snapshot.seq),
    ]);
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
      const { daemon, paneId, observer, emit } = await setupExactOutputPane();
      if (buffer === 'alternate') {
        // Mode 47 leaves the normal buffer's saved cursor distinct from its current cursor.
        await emit('\x1b[2;3Hnormal\x1b7\x1b[5;12H\x1b[?47h');
      }
      await emit(before);
      const history = dataEvents(observer.events);
      const client = await connectWs(daemon);
      client.send({ type: 'pty:subscribe', paneId, includeBuffer: true });
      await vi.waitFor(() => expect(dataEvents(client.events)).toHaveLength(1), { interval: 5 });
      const [snapshot] = dataEvents(client.events);
      expect(snapshot).toMatchObject({ paneId, seq: 0, snapshotSeq: history.at(-1)!.seq, ...replaySize });

      const reference = new xtermHeadless.Terminal({ ...replaySize, allowProposedApi: true });
      const restored = new xtermHeadless.Terminal({ ...replaySize, allowProposedApi: true });
      try {
        await Promise.all([writeData(reference, history), writeData(restored, [snapshot])]);
        expect(viewport(reference).type).toBe(buffer);
        expect(viewport(restored)).toEqual(viewport(reference));

        const applyLive = async (data: string) => {
          const start = dataEvents(client.events).length;
          const live = await emit(data);
          await vi.waitFor(() => expect(dataEvents(client.events).slice(start)).toEqual(live), { interval: 5 });
          await Promise.all([
            writeData(reference, live),
            writeData(restored, dataEvents(client.events).slice(start)),
          ]);
          expect(viewport(restored)).toEqual(viewport(reference));
        };

        await applyLive(after);
        expect(viewport(reference)).toEqual({ type: buffer, ...expected });

        if (buffer === 'alternate') {
          await applyLive('\x1b[?47l\x1b8-return');
          expect(viewport(reference)).toEqual({
            type: 'normal', rows: ['', '  normal-return', '', '', '', ''], cursorX: 15, cursorY: 1,
          });
        }
      } finally {
        reference.dispose();
        restored.dispose();
      }
    });
  });
});
