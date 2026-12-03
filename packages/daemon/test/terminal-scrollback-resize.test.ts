import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import xtermHeadless, { type Terminal } from '@xterm/headless';
import {
  API_ROUTES,
  DEFAULT_SCROLLBACK_LINES,
  isWsClientMessage,
  type WsClientMessage,
  type WsPtyDataEvent,
  type WsPtyStatusEvent,
  type WsServerEvent,
} from '@24hours/shared';
import { EraseSavedLinesFilter } from '../src/ptyManager.js';
import { PaneResizeArbitrator } from '../src/paneResizeArbitrator.js';
import { startDaemonServer, type DaemonServerHandle } from '../src/server.js';
import { MIRROR_SCROLLBACK_LINES, TerminalMirror } from '../src/terminalMirror.js';

const daemons: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) {
    await daemon.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function connectWs(daemon: DaemonServerHandle): Promise<{
  ws: WebSocket;
  events: WsServerEvent[];
  send: (msg: WsClientMessage) => void;
  close: () => Promise<void>;
}> {
  const ws = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}${API_ROUTES.WS}`);
  const events: WsServerEvent[] = [];
  ws.on('message', (raw) => {
    events.push(JSON.parse(raw.toString()) as WsServerEvent);
  });
  await once(ws, 'open');
  return {
    ws,
    events,
    send: (msg) => ws.send(JSON.stringify(msg)),
    close: async () => {
      if (ws.readyState === WebSocket.CLOSED) return;
      const closed = once(ws, 'close');
      ws.close();
      await closed;
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('EraseSavedLinesFilter (\\x1b[3J streaming filter)', () => {
  it('strips \\x1b[3J and leading-zero variants while keeping \\x1b[2J and other CSI sequences intact', () => {
    const filter = new EraseSavedLinesFilter();
    expect(filter.filter('plain text without escape')).toBe('plain text without escape');
    expect(filter.filter('before\x1b[3J\x1b[2J\x1b[Hafter')).toBe('before\x1b[2J\x1b[Hafter');
    expect(filter.filter('\x1b[03J\x1b[003Jkeep')).toBe('keep');
    expect(filter.filter('\x1b[2J\x1b[J\x1b[0J\x1b[1J\x1b[31mred\x1b[0m\x1b[3;1H\x1b[3K\x1b[?3J\x1b[2;3J')).toBe(
      '\x1b[2J\x1b[J\x1b[0J\x1b[1J\x1b[31mred\x1b[0m\x1b[3;1H\x1b[3K\x1b[?3J\x1b[2;3J',
    );
    expect(filter.filter('\x1b\x1b[3J\x1b[3\x1b[3J')).toBe('\x1b\x1b[3');
    expect(filter.flush()).toBe('');
  });

  it('handles \\x1b[3J and non-matching CSI prefixes split across arbitrary chunk boundaries', () => {
    const filter = new EraseSavedLinesFilter();
    const parts = ['hello\x1b', '[', '3', 'J\x1b', '[', '2', 'J\x1b[', '3', '1mworld\x1b[0', '3', 'J!'];
    const output = parts.map((part) => filter.filter(part)).join('') + filter.flush();
    expect(output).toBe('hello\x1b[2J\x1b[31mworld!');

    // Unterminated partial escape at EOF is flushed verbatim
    expect(filter.filter('tail\x1b[3')).toBe('tail');
    expect(filter.flush()).toBe('\x1b[3');
    expect(filter.flush()).toBe('');
  });
});

describe('5000-line scrollback alignment & mirror retention', () => {
  it('aligns MIRROR_SCROLLBACK_LINES with DEFAULT_SCROLLBACK_LINES (5000) and retains >1000 lines', async () => {
    expect(MIRROR_SCROLLBACK_LINES).toBe(5_000);
    expect(MIRROR_SCROLLBACK_LINES).toBe(DEFAULT_SCROLLBACK_LINES);

    const mirror = new TerminalMirror('pane-5k', 80, 24, 0);
    try {
      const totalLines = 3_500;
      const lines = Array.from({ length: totalLines }, (_, i) => `ROW-${String(i + 1).padStart(4, '0')}`);
      mirror.write(`${lines.join('\r\n')}\r\n`, 1);

      const read = await mirror.readLines(1, { mode: 'unwrapped', lines: totalLines });
      expect(read).not.toBeNull();
      expect(read?.[0]).toBe('ROW-0001');
      expect(read?.[read.length - 1]).toBe(`ROW-${totalLines}`);
    } finally {
      mirror.dispose();
    }
  });

  it('strips \\x1b[3J on the live PTY stream so scrollback survives clear-screen redraws', async () => {
    const root = mkdtempSync(join(tmpdir(), '24h-esc3j-'));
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
      'for (let i = 1; i <= 1200; i += 1) {',
      '  process.stdout.write(`HIST-${String(i).padStart(4, "0")}\\r\\n`);',
      '}',
      'process.stdout.write("\\x1b");',
      'setTimeout(() => {',
      '  process.stdout.write("[3J\\x1b[2J\\x1b[HAFTER_CLEAR\\r\\n");',
      '}, 40);',
      'setInterval(() => {}, 10_000);',
    ].join('\n');

    const workspace = daemon.store.createWorkspace({
      name: 'ESC[3J Scrollback Preservation',
      repoPath: root,
      panes: [
        {
          name: 'Shell',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', script],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const paneId = workspace.panes[0]!.id;

    const client = await connectWs(daemon);
    try {
      client.send({ type: 'pty:subscribe', paneId, includeBuffer: true });
      daemon.ptyManager.startPane(workspace.id, paneId);

      await waitFor(() =>
        client.events.some(
          (ev): ev is WsPtyDataEvent => ev.type === 'pty:data' && ev.data.includes('AFTER_CLEAR'),
        ),
      );

      const liveOutput = client.events
        .filter((ev): ev is WsPtyDataEvent => ev.type === 'pty:data' && ev.seq > 0)
        .map((ev) => ev.data)
        .join('');

      expect(liveOutput).not.toContain('\x1b[3J');
      expect(liveOutput).toContain('\x1b[2J\x1b[H');

      const buffer = await daemon.ptyManager.readPaneBuffer(paneId, 1_500, { mode: 'unwrapped' });
      // Historical lines pushed into scrollback survive because \x1b[3J was stripped,
      // while the visible viewport lines (e.g. HIST-1200) were cleanly cleared by preserved \x1b[2J.
      expect(buffer.cleanLines).toContain('HIST-0001');
      expect(buffer.cleanLines).toContain('HIST-1100');
      expect(buffer.cleanLines).not.toContain('HIST-1200');
      expect(buffer.cleanLines).toContain('AFTER_CLEAR');
    } finally {
      await client.close();
    }
  });
});

describe('PaneResizeArbitrator & multi-client daemon resize arbitration', () => {
  it('enforces sticky single owner across tab hides, ignores background clients, and hands off only on claim/input/unsubscribe/close', () => {
    const arbitrator = new PaneResizeArbitrator();
    const pane = 'pane-1';

    // Client A becomes owner
    expect(arbitrator.handleResize(pane, 'cA', 120, 40)).toEqual({ cols: 120, rows: 40 });
    expect(arbitrator.getActiveOwner(pane)).toBe('cA');

    // Background Client B never resizes PTY
    expect(arbitrator.handleResize(pane, 'cB', 80, 24, false)).toBeNull();
    expect(arbitrator.getActiveOwner(pane)).toBe('cA');

    // Visible Client C with a different viewport does NOT fight active owner cA
    expect(arbitrator.handleResize(pane, 'cC', 96, 30, true)).toBeNull();
    expect(arbitrator.getActiveOwner(pane)).toBe('cA');

    // Automated (non-human) input from cC does not hijack ownership
    expect(arbitrator.handleInput(pane, 'cC', false)).toBeNull();
    expect(arbitrator.getActiveOwner(pane)).toBe('cA');

    // Human typing in cC cleanly transfers ownership and applies cC's size
    expect(arbitrator.handleInput(pane, 'cC', true)).toEqual({ cols: 96, rows: 30 });
    expect(arbitrator.getActiveOwner(pane)).toBe('cC');
    // Subsequent keystrokes by current owner do not re-trigger resize
    expect(arbitrator.handleInput(pane, 'cC', true)).toBeNull();

    // When cC goes hidden (tab switch / blur), ownership stays STICKY on cC (zero spurious SIGWINCH to idle cA)
    expect(arbitrator.handleVisibility(pane, 'cC', false)).toBeNull();
    expect(arbitrator.getActiveOwner(pane)).toBe('cC');
    // Idle visible cA sending a passive resize/visibility still does NOT hijack sticky hidden owner cC
    expect(arbitrator.handleResize(pane, 'cA', 120, 40, true, false)).toBeNull();
    expect(arbitrator.handleVisibility(pane, 'cA', true, 120, 40, false)).toBeNull();
    expect(arbitrator.getActiveOwner(pane)).toBe('cC');

    // Explicit claim=true from cA DOES transfer ownership cleanly
    expect(arbitrator.handleVisibility(pane, 'cA', true, 120, 40, true)).toEqual({ cols: 120, rows: 40 });
    expect(arbitrator.getActiveOwner(pane)).toBe('cA');

    // When cA hides and cB becomes visible passively, ownership remains sticky on cA until cA unsubscribes/closes
    expect(arbitrator.handleVisibility(pane, 'cA', false)).toBeNull();
    expect(arbitrator.getActiveOwner(pane)).toBe('cA');
    expect(arbitrator.handleVisibility(pane, 'cB', true)).toBeNull();
    expect(arbitrator.getActiveOwner(pane)).toBe('cA');

    // Unsubscribing owner cA hands off to remaining active client cB
    expect(arbitrator.handleUnsubscribe(pane, 'cA')).toEqual({ cols: 80, rows: 24 });
    expect(arbitrator.getActiveOwner(pane)).toBe('cB');

    // Closing cB with only inactive cC left clears owner cleanly without resizing
    expect(arbitrator.removeClient('cB')).toEqual([]);
    expect(arbitrator.getActiveOwner(pane)).toBeUndefined();
  });

  it('prevents background or secondary WS clients from fighting active PTY dimensions on a live daemon', async () => {
    const root = mkdtempSync(join(tmpdir(), '24h-resize-arb-'));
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

    const workspace = daemon.store.createWorkspace({
      name: 'Multi-client Resize Arbitration',
      repoPath: root,
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', 'process.stdin.resume(); setInterval(() => {}, 10_000);'],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = workspace.panes[0]!;
    daemon.ptyManager.startPane(workspace.id, pane.id);

    const clientA = await connectWs(daemon);
    const clientB = await connectWs(daemon);
    const getSize = () => {
      const state = daemon.ptyManager.getPaneState(pane);
      return { cols: state.cols, rows: state.rows };
    };

    try {
      // Client A claims pane at 120x36
      clientA.send({ type: 'pty:resize', paneId: pane.id, cols: 120, rows: 36 });
      clientA.send({ type: 'pty:subscribe', paneId: pane.id, includeBuffer: false });
      await waitFor(() => getSize().cols === 120 && getSize().rows === 36);

      // Client B attaches in background (active: false) and sends a smaller viewport -> MUST NOT override 120x36
      clientB.send({ type: 'pty:subscribe', paneId: pane.id, includeBuffer: false, active: false });
      clientB.send({ type: 'pty:resize', paneId: pane.id, cols: 80, rows: 24, active: false });
      // Even a passive visible resize from Client B while Client A owns the pane must NOT hijack 120x36
      clientB.send({ type: 'pty:resize', paneId: pane.id, cols: 84, rows: 26, active: true });
      clientB.send({ type: 'ping', ts: 1 });
      await waitFor(() => clientB.events.some((ev) => ev.type === 'pong' && ev.ts === 1));
      expect(getSize()).toEqual({ cols: 120, rows: 36 });

      // Client A hides (tab switch to Board / other app) -> ownership stays sticky at 120x36 (zero SIGWINCH!)
      clientA.send({ type: 'pty:visibility', paneId: pane.id, active: false });
      clientA.send({ type: 'ping', ts: 2 });
      await waitFor(() => clientA.events.some((ev) => ev.type === 'pong' && ev.ts === 2));
      expect(getSize()).toEqual({ cols: 120, rows: 36 });

      // Client A returns visible -> still owns 120x36 with zero size thrash
      clientA.send({ type: 'pty:visibility', paneId: pane.id, active: true, cols: 120, rows: 36 });
      clientA.send({ type: 'ping', ts: 3 });
      await waitFor(() => clientA.events.some((ev) => ev.type === 'pong' && ev.ts === 3));
      expect(getSize()).toEqual({ cols: 120, rows: 36 });

      // Human keystroke in Client B cleanly transfers ownership to Client B (84x26)
      clientB.send({ type: 'pty:input', paneId: pane.id, data: ' ', fromHuman: true });
      await waitFor(() => getSize().cols === 84 && getSize().rows === 26);

      // Human keystroke in Client A transfers ownership back to Client A (120x36)
      clientA.send({ type: 'pty:input', paneId: pane.id, data: ' ', fromHuman: true });
      await waitFor(() => getSize().cols === 120 && getSize().rows === 36);

      // Client A disconnects -> hands off cleanly to remaining active Client B (84x26)
      await clientA.close();
      await waitFor(() => getSize().cols === 84 && getSize().rows === 26);
    } finally {
      await clientA.close();
      await clientB.close();
    }
  });

  it('ignores automatic terminal protocol responses (e.g. tput u7 DSR) so dual clients never fight or trigger SIGWINCH', async () => {
    const root = mkdtempSync(join(tmpdir(), '24h-proto-reply-'));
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
      'let sigwinchCount = 0;',
      'process.stdout.on("resize", () => {',
      '  sigwinchCount += 1;',
      '  process.stdout.write(`RESIZE#${sigwinchCount}:${process.stdout.columns}x${process.stdout.rows}\\r\\n`);',
      '});',
      'process.stdin.setRawMode?.(true);',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => {',
      '  if (chunk.includes("?")) {',
      '    process.stdout.write(`COUNT=${sigwinchCount}:${process.stdout.columns}x${process.stdout.rows}\\r\\n`);',
      '  }',
      '});',
      'process.stdout.write("READY\\r\\n");',
      'setInterval(() => {}, 10_000);',
    ].join('\n');

    const workspace = daemon.store.createWorkspace({
      name: 'Protocol Reply Guard',
      repoPath: root,
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', script],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = workspace.panes[0]!;
    daemon.ptyManager.startPane(workspace.id, pane.id);

    const clientA = await connectWs(daemon);
    const clientB = await connectWs(daemon);
    const getSize = () => {
      const state = daemon.ptyManager.getPaneState(pane);
      return { cols: state.cols, rows: state.rows };
    };
    const liveDataFor = (events: WsServerEvent[]) =>
      events
        .filter((ev): ev is WsPtyDataEvent => ev.type === 'pty:data' && ev.seq > 0)
        .map((ev) => ev.data)
        .join('');

    try {
      clientA.send({ type: 'pty:subscribe', paneId: pane.id, includeBuffer: true });
      await waitFor(() =>
        clientA.events.some((ev): ev is WsPtyDataEvent => ev.type === 'pty:data' && ev.data.includes('READY')),
      );

      // Client A owns 161x35; triggers initial SIGWINCH #1
      clientA.send({ type: 'pty:resize', paneId: pane.id, cols: 161, rows: 35 });
      await waitFor(() => liveDataFor(clientA.events).includes('RESIZE#1:161x35'));

      // Client B attaches at 89x27 as observer (rejected resize -> authoritative pty:status 161x35)
      clientB.send({ type: 'pty:subscribe', paneId: pane.id, includeBuffer: false });
      clientB.send({ type: 'pty:resize', paneId: pane.id, cols: 89, rows: 27 });
      clientB.send({ type: 'ping', ts: 10 });
      await waitFor(() => clientB.events.some((ev) => ev.type === 'pong' && ev.ts === 10));
      expect(getSize()).toEqual({ cols: 161, rows: 35 });

      // Both clients emit automatic xterm protocol replies with fromHuman: true
      // (tput u7 DSR, DA1/DA2, Neovim DECRPSS, OSC 11, focus)
      for (const reply of [
        '\x1b[12;34R',
        '\x1b[?62;22c',
        '\x1b[>0;276;0c',
        '\x1bP1$r2 q\x1b\\',
        '\x1bP0$r\x1b\\',
        '\x1bP1$r0m\x1b\\',
        '\x1b]11;rgb:1a1a/1b1b/2626\x07',
        '\x1b[I',
        '\x1b[O',
      ]) {
        clientB.send({ type: 'pty:input', paneId: pane.id, data: reply, fromHuman: true });
        clientA.send({ type: 'pty:input', paneId: pane.id, data: reply, fromHuman: true });
      }
      // Query SIGWINCH count from Client A (owner) -> must still be 1 at 161x35
      clientA.send({ type: 'pty:input', paneId: pane.id, data: '?', fromHuman: true });
      await waitFor(() => liveDataFor(clientA.events).includes('COUNT=1:161x35'));
      expect(getSize()).toEqual({ cols: 161, rows: 35 });
      expect(liveDataFor(clientA.events)).not.toContain('RESIZE#2:');

      // Genuine human keystroke from Client B DOES transfer ownership cleanly to 89x27 (SIGWINCH #2)
      clientB.send({ type: 'pty:input', paneId: pane.id, data: 'x', fromHuman: true });
      await waitFor(() => liveDataFor(clientA.events).includes('RESIZE#2:89x27'));
      expect(getSize()).toEqual({ cols: 89, rows: 27 });
      await waitFor(() =>
        clientA.events.some(
          (ev): ev is WsPtyStatusEvent =>
            ev.type === 'pty:status' && ev.paneId === pane.id && ev.state.cols === 89 && ev.state.rows === 27,
        ),
      );
      await waitFor(() =>
        clientB.events.some(
          (ev): ev is WsPtyStatusEvent =>
            ev.type === 'pty:status' && ev.paneId === pane.id && ev.state.cols === 89 && ev.state.rows === 27,
        ),
      );
    } finally {
      await clientA.close();
      await clientB.close();
    }
  });

  it('syncs authoritative PTY dimensions via pty:status on rejected resize and keeps both wide and narrow client screens free of progress status ghosting', async () => {
    const root = mkdtempSync(join(tmpdir(), '24h-auth-grid-'));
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
      'process.stdout.write("READY\\r\\n");',
      'process.stdin.on("data", (chunk) => {',
      '  if (chunk.includes("R")) {',
      '    for (let tick = 1; tick <= 5; tick += 1) {',
      '      const label = `PROGRESS-TICK-0${tick} ` + "#".repeat(98) + " [DONE]";',
      '      process.stdout.write(`\\r\\x1b[2K${label}`);',
      '    }',
      '    process.stdout.write("\\r\\nFINISHED\\r\\n");',
      '  }',
      '});',
      'setInterval(() => {}, 10_000);',
    ].join('\n');

    const workspace = daemon.store.createWorkspace({
      name: 'Authoritative Grid Sync',
      repoPath: root,
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', script],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = workspace.panes[0]!;
    daemon.ptyManager.startPane(workspace.id, pane.id);

    const clientA = await connectWs(daemon);
    const clientB = await connectWs(daemon);
    const termA: Terminal = new xtermHeadless.Terminal({ cols: 161, rows: 35, allowProposedApi: true });
    const termB: Terminal = new xtermHeadless.Terminal({ cols: 89, rows: 27, allowProposedApi: true });
    const writeAsync = (term: Terminal, data: string) =>
      new Promise<void>((resolve) => term.write(data, resolve));

    const wireClient = (ws: WebSocket, term: Terminal) => {
      let chain = Promise.resolve();
      ws.on('message', (raw) => {
        const ev = JSON.parse(raw.toString()) as WsServerEvent;
        if (ev.type === 'pty:status' && ev.paneId === pane.id) {
          const { cols, rows } = ev.state;
          chain = chain.then(() => {
            if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
          });
        } else if (ev.type === 'pty:data' && ev.paneId === pane.id && ev.seq > 0) {
          chain = chain.then(() => writeAsync(term, ev.data));
        }
      });
      return () => chain;
    };
    const flushA = wireClient(clientA.ws, termA);
    const flushB = wireClient(clientB.ws, termB);

    const visibleNonEmptyLines = (term: Terminal) => {
      const buf = term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i += 1) {
        const text = buf.getLine(i)?.translateToString(true) ?? '';
        if (text) lines.push(text);
      }
      return lines;
    };

    try {
      clientA.send({ type: 'pty:resize', paneId: pane.id, cols: 161, rows: 35 });
      clientA.send({ type: 'pty:subscribe', paneId: pane.id, includeBuffer: false });
      await waitFor(() =>
        clientA.events.some(
          (ev): ev is WsPtyStatusEvent =>
            ev.type === 'pty:status' && ev.paneId === pane.id && ev.state.cols === 161 && ev.state.rows === 35,
        ),
      );

      // Narrow client B connects and sends its own 89x27 viewport -> daemon rejects and syncs authoritative 161x35 via pty:status
      clientB.send({ type: 'pty:subscribe', paneId: pane.id, includeBuffer: false });
      clientB.send({ type: 'pty:resize', paneId: pane.id, cols: 89, rows: 27 });
      await waitFor(() =>
        clientB.events.filter(
          (ev): ev is WsPtyStatusEvent =>
            ev.type === 'pty:status' && ev.paneId === pane.id && ev.state.cols === 161 && ev.state.rows === 35,
        ).length >= 2,
      );
      await flushB();
      expect([termB.cols, termB.rows]).toEqual([161, 35]);

      // Trigger 5 single-line ~120-column progress overwrites from the PTY
      clientA.send({ type: 'pty:input', paneId: pane.id, data: 'R', fromHuman: true });
      await waitFor(() =>
        clientA.events.some((ev): ev is WsPtyDataEvent => ev.type === 'pty:data' && ev.data.includes('FINISHED')) &&
        clientB.events.some((ev): ev is WsPtyDataEvent => ev.type === 'pty:data' && ev.data.includes('FINISHED')),
      );
      await Promise.all([flushA(), flushB()]);

      for (const lines of [visibleNonEmptyLines(termA), visibleNonEmptyLines(termB)]) {
        const progressLines = lines.filter((line) => line.includes('PROGRESS-TICK-'));
        expect(progressLines).toHaveLength(1);
        expect(progressLines[0]).toContain('PROGRESS-TICK-05');
        for (const ghost of ['PROGRESS-TICK-01', 'PROGRESS-TICK-02', 'PROGRESS-TICK-03', 'PROGRESS-TICK-04']) {
          expect(lines.join('\n')).not.toContain(ghost);
        }
      }

      // Hiding wide owner A keeps authoritative 161x35 sticky; unsubscribing owner A transfers to narrow client B and broadcasts 89x27 to BOTH
      clientA.send({ type: 'pty:visibility', paneId: pane.id, active: false });
      clientA.send({ type: 'ping', ts: 1 });
      await waitFor(() => clientA.events.some((ev) => ev.type === 'pong' && ev.ts === 1));
      expect([termA.cols, termA.rows]).toEqual([161, 35]);
      expect([termB.cols, termB.rows]).toEqual([161, 35]);

      clientA.send({ type: 'pty:unsubscribe', paneId: pane.id });
      await waitFor(() =>
        clientB.events.some(
          (ev): ev is WsPtyStatusEvent =>
            ev.type === 'pty:status' && ev.paneId === pane.id && ev.state.cols === 89 && ev.state.rows === 27,
        ),
      );
      await Promise.all([flushA(), flushB()]);
      expect([termB.cols, termB.rows]).toEqual([89, 27]);
    } finally {
      termA.dispose();
      termB.dispose();
      await clientA.close();
      await clientB.close();
    }
  });

  it('transfers PTY ownership ONLY on explicit claim=true (never ping-ponging across two idle clients)', async () => {
    expect(isWsClientMessage({ type: 'pty:resize', paneId: 'p1', cols: 100, rows: 30, claim: true })).toBe(true);
    expect(isWsClientMessage({ type: 'pty:resize', paneId: 'p1', cols: 100, rows: 30, claim: false })).toBe(true);
    expect(isWsClientMessage({ type: 'pty:resize', paneId: 'p1', cols: 100, rows: 30, claim: 'yes' })).toBe(false);
    expect(isWsClientMessage({ type: 'pty:visibility', paneId: 'p1', active: true, cols: 100, rows: 30, claim: true })).toBe(true);
    expect(isWsClientMessage({ type: 'pty:visibility', paneId: 'p1', active: true, claim: 1 })).toBe(false);

    const arbitrator = new PaneResizeArbitrator();
    const p = 'pane-claim';
    expect(arbitrator.handleResize(p, 'cA', 161, 35, true, false)).toEqual({ cols: 161, rows: 35 });
    // Passive resize/visibility from secondary visible client never fights active owner
    expect(arbitrator.handleResize(p, 'cB', 89, 27, true, false)).toBeNull();
    expect(arbitrator.handleVisibility(p, 'cB', true, 89, 27, false)).toBeNull();
    expect(arbitrator.getActiveOwner(p)).toBe('cA');
    // Inactive client cannot claim even with claim=true
    expect(arbitrator.handleResize(p, 'cB', 89, 27, false, true)).toBeNull();
    expect(arbitrator.getActiveOwner(p)).toBe('cA');
    // Active explicit claim=true takes ownership cleanly
    expect(arbitrator.handleResize(p, 'cB', 89, 27, true, true)).toEqual({ cols: 89, rows: 27 });
    expect(arbitrator.getActiveOwner(p)).toBe('cB');
    // Passive resize from previous owner cA now loses without ping-pong
    expect(arbitrator.handleResize(p, 'cA', 161, 35, true, false)).toBeNull();
    expect(arbitrator.getActiveOwner(p)).toBe('cB');
    // Active pty:visibility with claim=true reclaims ownership back to cA
    expect(arbitrator.handleVisibility(p, 'cA', true, 161, 35, true)).toEqual({ cols: 161, rows: 35 });
    expect(arbitrator.getActiveOwner(p)).toBe('cA');

    // End-to-end WS test with two silent visible clients on a live daemon
    const root = mkdtempSync(join(tmpdir(), '24h-resize-claim-'));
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

    const workspace = daemon.store.createWorkspace({
      name: 'Claim Ownership Test',
      repoPath: root,
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', 'setInterval(() => {}, 10_000);'],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = workspace.panes[0]!;
    daemon.ptyManager.startPane(workspace.id, pane.id);

    const clientA = await connectWs(daemon);
    const clientB = await connectWs(daemon);
    try {
      clientA.send({ type: 'pty:subscribe', paneId: pane.id, includeBuffer: false });
      clientA.send({ type: 'pty:resize', paneId: pane.id, cols: 161, rows: 35 });
      await waitFor(() =>
        clientA.events.some(
          (ev): ev is WsPtyStatusEvent =>
            ev.type === 'pty:status' && ev.paneId === pane.id && ev.state.cols === 161 && ev.state.rows === 35,
        ),
      );

      // Client B attaches and sends passive resizes/visibility (claim: false) -> zero ping-pong, stays 161x35
      clientB.send({ type: 'pty:subscribe', paneId: pane.id, includeBuffer: false });
      clientB.send({ type: 'pty:resize', paneId: pane.id, cols: 89, rows: 27, claim: false });
      clientB.send({ type: 'pty:visibility', paneId: pane.id, active: true, cols: 89, rows: 27, claim: false });
      await waitFor(() =>
        clientB.events.filter(
          (ev): ev is WsPtyStatusEvent =>
            ev.type === 'pty:status' && ev.paneId === pane.id && ev.state.cols === 161 && ev.state.rows === 35,
        ).length >= 2,
      );
      expect(clientA.events.filter((ev) => ev.type === 'pty:status' && ev.state.cols === 89)).toHaveLength(0);

      // Client B claims explicitly with claim=true -> PTY resizes to 89x27 and broadcasts to both clients
      clientB.send({ type: 'pty:resize', paneId: pane.id, cols: 89, rows: 27, claim: true });
      await waitFor(() =>
        clientA.events.some(
          (ev): ev is WsPtyStatusEvent =>
            ev.type === 'pty:status' && ev.paneId === pane.id && ev.state.cols === 89 && ev.state.rows === 27,
        ) &&
        clientB.events.some(
          (ev): ev is WsPtyStatusEvent =>
            ev.type === 'pty:status' && ev.paneId === pane.id && ev.state.cols === 89 && ev.state.rows === 27,
        ),
      );

      // Passive resize from client A stays ignored until client A explicitly sends claim=true
      const prevA161Count = clientB.events.filter(
        (ev): ev is WsPtyStatusEvent =>
          ev.type === 'pty:status' && ev.paneId === pane.id && ev.state.cols === 161,
      ).length;
      clientA.send({ type: 'pty:resize', paneId: pane.id, cols: 161, rows: 35, claim: false });
      await new Promise((r) => setTimeout(r, 80));
      expect(
        clientB.events.filter(
          (ev): ev is WsPtyStatusEvent =>
            ev.type === 'pty:status' && ev.paneId === pane.id && ev.state.cols === 161,
        ).length,
      ).toBe(prevA161Count);

      clientA.send({ type: 'pty:visibility', paneId: pane.id, active: true, cols: 161, rows: 35, claim: true });
      await waitFor(() =>
        clientB.events.filter(
          (ev): ev is WsPtyStatusEvent =>
            ev.type === 'pty:status' && ev.paneId === pane.id && ev.state.cols === 161 && ev.state.rows === 35,
        ).length > prevA161Count,
      );
    } finally {
      await clientA.close();
      await clientB.close();
    }
  });

  it('fires zero SIGWINCH when owner hides and returns repeatedly even with another idle visible client attached', async () => {
    const root = mkdtempSync(join(tmpdir(), '24h-sticky-sigwinch-'));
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
      'let sigwinchCount = 0;',
      'process.stdout.on("resize", () => {',
      '  sigwinchCount += 1;',
      '  process.stdout.write(`RESIZE#${sigwinchCount}:${process.stdout.columns}x${process.stdout.rows}\\r\\n`);',
      '});',
      'process.stdin.setRawMode?.(true);',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => {',
      '  if (chunk.includes("?")) {',
      '    process.stdout.write(`SIGWINCH_TOTAL=${sigwinchCount}:${process.stdout.columns}x${process.stdout.rows}\\r\\n`);',
      '  }',
      '});',
      'process.stdout.write("READY\\r\\n");',
      'setInterval(() => {}, 10_000);',
    ].join('\n');

    const workspace = daemon.store.createWorkspace({
      name: 'Sticky Hide Zero SIGWINCH',
      repoPath: root,
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', script],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = workspace.panes[0]!;
    daemon.ptyManager.startPane(workspace.id, pane.id);

    const clientA = await connectWs(daemon);
    const clientB = await connectWs(daemon);
    const liveDataFor = (events: WsServerEvent[]) =>
      events
        .filter((ev): ev is WsPtyDataEvent => ev.type === 'pty:data' && ev.seq > 0)
        .map((ev) => ev.data)
        .join('');

    try {
      clientA.send({ type: 'pty:subscribe', paneId: pane.id, includeBuffer: true });
      await waitFor(() => liveDataFor(clientA.events).includes('READY'));

      // Initial ownership at 161x35 -> SIGWINCH #1
      clientA.send({ type: 'pty:resize', paneId: pane.id, cols: 161, rows: 35 });
      await waitFor(() => liveDataFor(clientA.events).includes('RESIZE#1:161x35'));

      // Idle narrow Client B attaches visibly at 89x27
      clientB.send({ type: 'pty:subscribe', paneId: pane.id, includeBuffer: false });
      clientB.send({ type: 'pty:resize', paneId: pane.id, cols: 89, rows: 27 });

      // Client A hides (Board/other app) and returns 3 times -> MUST trigger ZERO additional SIGWINCH!
      for (let i = 1; i <= 3; i += 1) {
        clientA.send({ type: 'pty:visibility', paneId: pane.id, active: false });
        clientB.send({ type: 'pty:resize', paneId: pane.id, cols: 89, rows: 27, active: true, claim: false });
        clientA.send({ type: 'pty:visibility', paneId: pane.id, active: true, cols: 161, rows: 35 });
      }
      clientA.send({ type: 'pty:input', paneId: pane.id, data: '?', fromHuman: true });
      await waitFor(() => liveDataFor(clientA.events).includes('SIGWINCH_TOTAL=1:161x35'));
      expect(liveDataFor(clientA.events)).not.toContain('RESIZE#2:');

      // Explicit claim=true from Client B transfers cleanly -> SIGWINCH #2
      clientB.send({ type: 'pty:resize', paneId: pane.id, cols: 89, rows: 27, claim: true });
      await waitFor(() => liveDataFor(clientA.events).includes('RESIZE#2:89x27'));
    } finally {
      await clientA.close();
      await clientB.close();
    }
  });
});
