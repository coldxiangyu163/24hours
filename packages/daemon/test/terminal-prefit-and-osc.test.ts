import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  API_ROUTES,
  type WsClientMessage,
  type WsPtyDataEvent,
  type WsServerEvent,
} from '@24hours/shared';
import { PaneResizeArbitrator } from '../src/paneResizeArbitrator.js';
import { startDaemonServer, type DaemonServerHandle } from '../src/server.js';
import { TerminalMirror } from '../src/terminalMirror.js';
import { ScrollbackBuffer } from '../src/pty/scrollback.js';
import {
  DEFAULT_TERMINAL_DISPLAY_FACTS,
  TerminalQueryParser,
  buildTerminalQueryReply,
  formatHexColorAsOscRgb,
} from '../src/terminalQueryResponder.js';

const daemons: DaemonServerHandle[] = [];
const sockets: WebSocket[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const ws of sockets.splice(0)) {
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function connectWs(daemon: DaemonServerHandle) {
  const ws = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}${API_ROUTES.WS}`);
  sockets.push(ws);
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

function dataEvents(events: WsServerEvent[]): WsPtyDataEvent[] {
  return events.filter((e): e is WsPtyDataEvent => e.type === 'pty:data');
}

describe('Task #102: Offscreen pre-fit arbitration, TerminalMirror cache & server OSC/CSI auto-responder', () => {
  it('enforces multi-client non-preemption for active:false prefit:true resizes in PaneResizeArbitrator', () => {
    const arb = new PaneResizeArbitrator();

    // 1. Single client owning a hidden pane (sticky owner) can pre-fit without becoming active
    expect(arb.handleResize('p1', 'c1', 100, 30, true, false)).toEqual({ cols: 100, rows: 30 });
    expect(arb.getActiveOwner('p1')).toBe('c1');
    expect(arb.handleVisibility('p1', 'c1', false)).toBeNull();
    expect(arb.getActiveOwner('p1')).toBe('c1');
    expect(arb.getActiveClients('p1')).toEqual([]);

    expect(arb.handleResize('p1', 'c1', 132, 42, false, false, true)).toEqual({
      cols: 132,
      rows: 42,
    });
    expect(arb.getActiveOwner('p1')).toBe('c1');
    expect(arb.getActiveClients('p1')).toEqual([]);

    // 2. Second client B actively views p1 -> background c1 pre-fit MUST NOT disturb active B
    expect(arb.handleVisibility('p1', 'c2', true, 90, 28, false)).toBeNull();
    expect(arb.getActiveClients('p1')).toEqual(['c2']);
    expect(arb.handleResize('p1', 'c1', 150, 50, false, false, true)).toBeNull();

    // 3. Client B claims ownership -> Client A background pre-fit MUST NOT preempt B (active OR sticky)
    expect(arb.handleResize('p1', 'c2', 90, 28, true, true)).toEqual({ cols: 90, rows: 28 });
    expect(arb.getActiveOwner('p1')).toBe('c2');
    expect(arb.handleResize('p1', 'c1', 140, 44, false, false, true)).toBeNull();
    expect(arb.getActiveOwner('p1')).toBe('c2');

    // Even after Client B hides (sticky owner), Client A pre-fit still MUST NOT preempt B
    expect(arb.handleVisibility('p1', 'c2', false)).toBeNull();
    expect(arb.handleResize('p1', 'c1', 140, 44, false, false, true)).toBeNull();
    expect(arb.getActiveOwner('p1')).toBe('c2');

    // 4. Unowned pane with no active clients allows pre-fit WITHOUT taking activeOwnerId
    expect(arb.handleResize('p2', 'c1', 110, 32, false, false, true)).toEqual({
      cols: 110,
      rows: 32,
    });
    expect(arb.getActiveOwner('p2')).toBeUndefined();
    expect(arb.getActiveClients('p2')).toEqual([]);

    // Later active client C immediately takes ownership cleanly
    expect(arb.handleResize('p2', 'c3', 88, 26, true, false)).toEqual({ cols: 88, rows: 26 });
    expect(arb.getActiveOwner('p2')).toBe('c3');
  });

  it('parses chunk-split OSC 10/11/12 (BEL/ST + chained) & CSI 14t/16t while ignoring OSC 7501/9/777 and color sets', () => {
    expect(formatHexColorAsOscRgb('#17191d')).toBe('rgb:1717/1919/1d1d');
    expect(formatHexColorAsOscRgb('#D2D4D9')).toBe('rgb:d2d2/d4d4/d9d9');

    const parser = new TerminalQueryParser();
    const stream =
      'hello' +
      '\x1b]7501;{"status":"working"}\x07' +
      '\x1b]11;#000000\x07' +
      '\x1b]10;?\x07' +
      '\x1b]11;?\x1b\\' +
      '\x1b]12;?\x07' +
      '\x1b]10;?;?\x1b\\' +
      '\x1b[18t' +
      '\x1b[16t' +
      '\x1b[14t' +
      '\x1b]9;done\x07';

    // Feed 1 byte at a time to stress every possible chunk split (including ESC + '\')
    const parsed = [];
    for (const ch of stream) {
      parsed.push(...parser.feed(ch));
    }

    expect(parsed).toEqual([
      { kind: 'osc_color', codes: [10], terminator: '\x07' },
      { kind: 'osc_color', codes: [11], terminator: '\x1b\\' },
      { kind: 'osc_color', codes: [12], terminator: '\x07' },
      { kind: 'osc_color', codes: [10, 11], terminator: '\x1b\\' },
      { kind: 'csi_size', code: 16 },
      { kind: 'csi_size', code: 14 },
    ]);

    const reply = buildTerminalQueryReply(
      parsed,
      { fg: '#d2d4d9', bg: '#17191d', cursor: '#8fa9cc', cellWidth: 9, cellHeight: 19 },
      { cols: 100, rows: 30 },
    );
    expect(reply).toBe(
      '\x1b]10;rgb:d2d2/d4d4/d9d9\x07' +
        '\x1b]11;rgb:1717/1919/1d1d\x1b\\' +
        '\x1b]12;rgb:8f8f/a9a9/cccc\x07' +
        '\x1b]10;rgb:d2d2/d4d4/d9d9\x1b\\' +
        '\x1b]11;rgb:1717/1919/1d1d\x1b\\' +
        '\x1b[6;19;9t' +
        '\x1b[4;570;900t',
    );
  });

  it('bounds retained UTF-8 bytes without splitting the final characters', () => {
    const log = new ScrollbackBuffer(100, 11);
    for (let i = 0; i < 300; i++) log.append('中文\u{1f30d}');
    expect(log.getRaw()).toBe('中文\u{1f30d}');
    log.append('\nOK');
    expect(log.getRaw()).toBe('OK');
  });

  it('keeps the exact tail across repeated progress updates, readbacks and a final newline', () => {
    const log = new ScrollbackBuffer(10, 4096);
    log.append('中文'.repeat(2000));
    for (let i = 1; i <= 600; i++) {
      log.append('x\r');
      if (i % 50 === 0) {
        const expected = '中文'.repeat(2000).slice(-Math.floor((4096 - 2 * i) / 3)) + 'x\r'.repeat(i);
        expect(log.getRaw()).toBe(expected);
        expect(log.byteLength).toBe(Buffer.byteLength(expected));
      }
    }
    log.append('\n');
    expect(log.getRaw().endsWith('x\r\n')).toBe(true);
  });

  it.each([1006, 1016])('restores mouse encoding %i through hibernation and respects reset', async (encoding) => {
    const mirror = new TerminalMirror('mouse', 80, 24, 0);
    const mode = '\x1b[?' + encoding;
    try {
      mirror.write('\x1b[?1003h' + mode + 'h', 1);
      expect((await mirror.snapshot(1))?.data).toContain(mode + 'h');
      mirror.hibernate();
      mirror.write(mode + 'l', 2);
      expect((await mirror.snapshot(2))?.data).not.toContain(mode + 'h');
    } finally { mirror.dispose(); }
  });

  it('caches TerminalMirror snapshots across repeated/concurrent requests and invalidates on write/resize', async () => {
    const mirror = new TerminalMirror('cache-pane', 80, 24, 0);
    try {
      mirror.write('cached line\r\n', 1);
      const first = await mirror.snapshot(1);
      const second = await mirror.snapshot(1);
      expect(first).not.toBeNull();
      expect(second).toBe(first);
      expect(first?.cols).toBe(80);
      expect(first?.rows).toBe(24);

      mirror.resize(100, 30);
      const afterResize = await mirror.snapshot(1);
      expect(afterResize).not.toBeNull();
      expect(afterResize).not.toBe(first);
      expect(afterResize?.cols).toBe(100);
      expect(afterResize?.rows).toBe(30);
    } finally {
      mirror.dispose();
    }
  });

  it('auto-answers OSC 10/11/12 & CSI 14t/16t in a real PTY by active owner facts without triggering Draft Shield or breaking OSC 7501 / automated sends', async () => {
    const root = mkdtempSync(join(tmpdir(), '24h-osc-responder-'));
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

    // PTY script: reads stdin replies and echoes JSON-escaped lines on demand when triggered via "Q:<seq>\n"
    const ptyScript = String.raw`
      process.stdin.setRawMode?.(true);
      process.stdin.setEncoding('utf8');
      let captured = '';
      process.stdin.on('data', (chunk) => {
        captured += chunk;
        // Echo every reply or command line safely in JSON for deterministic assertions
        if (captured.includes('FLUSH_REPLIES')) {
          const out = captured.replaceAll('FLUSH_REPLIES', '');
          captured = '';
          process.stdout.write('CAPTURED=' + JSON.stringify(out) + '\n');
          return;
        }
        if (captured.includes('QUERY_SPLIT')) {
          captured = captured.replaceAll('QUERY_SPLIT', '');
          // Emit OSC 7501 status + chunk-split OSC 10 (BEL), OSC 11 (ST), OSC 12 (BEL), CSI 16t, CSI 14t
          process.stdout.write('\x1b]7501;{"status":"working","detail":"querying"}\x07\x1b]10;');
          setTimeout(() => process.stdout.write('?\x07\x1b]11;?\x1b'), 15);
          setTimeout(() => process.stdout.write('\\\x1b]12;?\x07\x1b[16'), 30);
          setTimeout(() => process.stdout.write('t\x1b[14t'), 45);
          return;
        }
        if (captured.includes('QUERY_BG')) {
          captured = captured.replaceAll('QUERY_BG', '');
          process.stdout.write('\x1b]11;?\x07');
          return;
        }
      });
      process.stdout.write('BOOT_READY\n');
    `;

    const workspace = daemon.store.createWorkspace({
      name: 'OSC Auto-Responder Test',
      repoPath: root,
      draftWaitMs: 15_000,
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', ptyScript],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const paneId = workspace.panes[0]!.id;

    const clientA = await connectWs(daemon);
    const clientB = await connectWs(daemon);

    // Sync graphite facts for owner client A & light facts for non-owner client B (zero pty:resize)
    clientA.send({
      type: 'client:display',
      fg: '#d2d4d9',
      bg: '#17191d',
      cursor: '#d2d4d9',
      cellWidth: 9,
      cellHeight: 19,
    });
    clientA.send({ type: 'pty:resize', paneId, cols: 100, rows: 30, active: true });
    clientA.send({ type: 'pty:subscribe', paneId, includeBuffer: false });
    await clientA.flush();

    clientB.send({
      type: 'client:display',
      fg: '#18181b',
      bg: '#fafafa',
      cursor: '#059669',
      cellWidth: 8,
      cellHeight: 16,
    });
    clientB.send({ type: 'pty:subscribe', paneId, includeBuffer: false, active: false });
    await clientB.flush();

    daemon.ptyManager.startPane(workspace.id, paneId);
    await vi.waitFor(
      () =>
        expect(dataEvents(clientA.events).map((e) => e.data).join('')).toContain('BOOT_READY'),
      { interval: 10, timeout: 5_000 },
    );

    // 1. Trigger chunk-split OSC 10/11/12 + CSI 16t/14t + OSC 7501 in the same flow
    daemon.ptyManager.writeInput(paneId, 'QUERY_SPLIT', false);
    await new Promise((r) => setTimeout(r, 150));
    daemon.ptyManager.writeInput(paneId, 'FLUSH_REPLIES', false);

    const expectedA =
      '\x1b]10;rgb:d2d2/d4d4/d9d9\x07' +
      '\x1b]11;rgb:1717/1919/1d1d\x1b\\' +
      '\x1b]12;rgb:d2d2/d4d4/d9d9\x07' +
      '\x1b[6;19;9t' +
      '\x1b[4;570;900t';

    await vi.waitFor(
      () => {
        const joined = dataEvents(clientA.events).map((e) => e.data).join('');
        expect(joined).toContain(`CAPTURED=${JSON.stringify(expectedA)}`);
      },
      { interval: 15, timeout: 5_000 },
    );

    // Verify OSC 7501 still updated status & server replies NEVER triggered Draft Shield / fromHuman
    const paneState = daemon.ptyManager.getPaneState(workspace.panes[0]!);
    expect(paneState.status).toBe('working');
    expect(paneState.statusSource).toBe('osc');
    expect(paneState.statusDetail).toBe('querying');
    expect(paneState.lastHumanInputAt).toBeUndefined();
    expect(paneState.draftProtectedUntil).toBeUndefined();

    // 2. Client A hides and runs background pre-fit (124x34) -> applies because A is sticky owner & B is inactive
    clientA.send({ type: 'pty:visibility', paneId, active: false });
    clientA.send({ type: 'pty:resize', paneId, cols: 124, rows: 34, active: false, prefit: true });
    await clientA.flush();
    expect(daemon.ptyManager.getPaneState(workspace.panes[0]!).cols).toBe(124);
    expect(daemon.ptyManager.getPaneState(workspace.panes[0]!).rows).toBe(34);

    // 3. Client B claims ownership -> OSC 11 now answers with Client B's light theme (#fafafa)
    clientB.send({ type: 'pty:resize', paneId, cols: 88, rows: 24, active: true, claim: true });
    await clientB.flush();
    expect(daemon.ptyManager.getPaneState(workspace.panes[0]!).cols).toBe(88);

    // Client A's background pre-fit MUST NOT preempt Client B
    clientA.send({ type: 'pty:resize', paneId, cols: 140, rows: 40, active: false, prefit: true });
    await clientA.flush();
    expect(daemon.ptyManager.getPaneState(workspace.panes[0]!).cols).toBe(88);

    daemon.ptyManager.writeInput(paneId, 'QUERY_BG', false);
    await new Promise((r) => setTimeout(r, 80));
    daemon.ptyManager.writeInput(paneId, 'FLUSH_REPLIES', false);
    const expectedB = '\x1b]11;rgb:fafa/fafa/fafa\x07';
    await vi.waitFor(
      () => {
        const joined = dataEvents(clientB.events).map((e) => e.data).join('');
        expect(joined).toContain(`CAPTURED=${JSON.stringify(expectedB)}`);
      },
      { interval: 15, timeout: 5_000 },
    );

    // 4. All clients disconnect -> fallback still answers OSC 11 cleanly (last known facts, zero crash/hang)
    const closeA = once(clientA.ws, 'close');
    const closeB = once(clientB.ws, 'close');
    clientA.ws.close();
    clientB.ws.close();
    await Promise.all([closeA, closeB]);
    await new Promise((r) => setTimeout(r, 50));

    // Re-verify default fallback helper directly as well
    expect(
      buildTerminalQueryReply(
        [{ kind: 'osc_color', codes: [11], terminator: '\x07' }],
        DEFAULT_TERMINAL_DISPLAY_FACTS,
        { cols: 80, rows: 24 },
      ),
    ).toBe('\x1b]11;rgb:1414/1616/1a1a\x07');

    // 5. Automated send (24h send / handoff path) succeeds cleanly with Draft Shield completely untouched
    const sendResult = await new Promise<string>((resolveStatus) => {
      daemon.ptyManager.sendAutomatedMessage({
        workspaceId: workspace.id,
        paneId,
        handoffId: 'hof_osc_compat',
        text: 'echo AUTOMATED_OK',
        submit: true,
        respectDraftShield: true,
        allowWhenBlocked: true,
        waitForIdle: false,
        queueIfStopped: false,
        onUpdate: (upd) => {
          if (upd.deliveryStatus === 'delivered' || upd.deliveryStatus === 'failed' || upd.deliveryStatus === 'cancelled') {
            resolveStatus(upd.deliveryStatus);
          }
        },
      });
    });
    expect(sendResult).toBe('delivered');
    expect(daemon.ptyManager.getPaneState(workspace.panes[0]!).draftProtectedUntil).toBeUndefined();
  });

  interface DeferredOscSession {
    ptyProcess?: { write: (data: string) => void };
    pendingProtocolReplies: string[];
    activeWrite?: unknown;
    submitTimer?: NodeJS.Timeout;
    activeInputCleanup?: unknown;
  }

  async function startDeferredOscPane(options: {
    prefix: string;
    useBash?: boolean;
    forceChunked?: boolean;
  }) {
    const repoDir = mkdtempSync(join(tmpdir(), `24h-${options.prefix}-repo-`));
    const dataDir = mkdtempSync(join(tmpdir(), `24h-${options.prefix}-data-`));
    tempDirs.push(repoDir, dataDir);

    const isWindows = process.platform === 'win32';
    const hasBash = Boolean(options.useBash && !isWindows && existsSync('/bin/bash'));
    const launcher = join(dataDir, isWindows ? 'osc-probe.cmd' : 'osc-probe');
    const probeFile = join(dataDir, 'osc-probe.mjs');
    if (hasBash) {
      writeFileSync(launcher, '#!/bin/sh\nexec /bin/bash --norc --noprofile -i\n', { mode: 0o755 });
    } else {
      writeFileSync(
        probeFile,
        `
        process.stdin.setRawMode?.(true);
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', () => {});
        process.stdout.write('PROBE_READY\\n');
        `,
        'utf8',
      );
      writeFileSync(
        launcher,
        isWindows
          ? '@echo off\r\n:args\r\nif not "%~3"=="" (\r\n  shift\r\n  goto args\r\n)\r\n"%~1" "%~2"\r\n'
          : '#!/bin/sh\nwhile [ "$#" -gt 2 ]; do shift; done\nexec "$1" "$2"\n',
        { mode: 0o755 },
      );
    }

    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir,
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
      ...(options.forceChunked ? { inlineAutomatedMaxBytes: 0, inlineAutomatedMaxLines: 0 } : {}),
    });
    daemons.push(daemon);

    const workspace = daemon.store.createWorkspace({
      name: `OscFixture-${options.prefix}`,
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
      autoStartPanes: false,
      draftWaitMs: 5_000,
      panes: [
        {
          name: 'Dev',
          role: 'custom',
          adapterId: 'omp',
          command: launcher,
          args: hasBash ? [] : [process.execPath, probeFile],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const paneId = workspace.panes[0]!.id;

    const client = await connectWs(daemon);
    client.send({
      type: 'client:display',
      fg: '#d2d4d9',
      bg: '#17191d',
      cursor: '#d2d4d9',
      cellWidth: 9,
      cellHeight: 18,
    });
    client.send({ type: 'pty:resize', paneId, cols: 100, rows: 30, active: true });
    client.send({ type: 'pty:subscribe', paneId, includeBuffer: false });
    await client.flush();

    daemon.ptyManager.startPane(workspace.id, paneId);
    if (hasBash) {
      await vi.waitFor(
        () => expect(dataEvents(client.events).map((e) => e.data).join('').length).toBeGreaterThan(0),
        { interval: 10, timeout: 5_000 },
      );
      await new Promise((r) => setTimeout(r, 150));
    } else {
      await vi.waitFor(
        () => expect(dataEvents(client.events).map((e) => e.data).join('')).toContain('PROBE_READY'),
        { interval: 10, timeout: 5_000 },
      );
    }

    const internal = daemon.ptyManager as unknown as {
      sessions: Map<string, DeferredOscSession>;
      respondToTerminalQueries: (s: unknown, chunk: string) => void;
    };
    const session = internal.sessions.get(paneId)!;
    const writeSpy = vi.spyOn(session.ptyProcess!, 'write');
    const expectedReply = '\x1b]11;rgb:1717/1919/1d1d\x07';

    return {
      daemon,
      workspace,
      paneId,
      dataDir,
      hasBash,
      session,
      writeSpy,
      expectedReply,
      writtenChunks: () => writeSpy.mock.calls.map(([c]) => String(c)),
      triggerOscQuery: () => internal.respondToTerminalQueries(session, '\x1b]11;?\x07'),
      sendAutomated: (overrides: {
        handoffId: string;
        text: string;
        taskId?: string;
        respectDraftShield?: boolean;
        allowWhenBlocked?: boolean;
      }) =>
        daemon.ptyManager.sendAutomatedMessage({
          workspaceId: workspace.id,
          paneId,
          submit: true,
          respectDraftShield: false,
          allowWhenBlocked: true,
          waitForIdle: false,
          queueIfStopped: false,
          onUpdate: () => {},
          ...overrides,
        }),
    };
  }

  it.each([
    {
      label: 'single-chunk submitTimer',
      handoffId: 'hof_single_submit',
      text: 'concurrent',
      multiChunk: false,
    },
    {
      label: 'multi-chunk activeWrite and submitTimer',
      handoffId: 'hof_multi_submit',
      text: `line-1\n${'x'.repeat(1100)}\nline-end`,
      multiChunk: true,
    },
  ] as const)(
    'defers server OSC/CSI replies across $label and flushes strictly after submit',
    async ({ handoffId, text, multiChunk }) => {
      const f = await startDeferredOscPane({ prefix: 'osc-submit', forceChunked: true });
      const result = f.sendAutomated({ handoffId, text });
      expect(result.deliveryStatus).toBe('delivered');
      expect(multiChunk ? f.session.activeWrite : f.session.submitTimer).toBeDefined();

      f.triggerOscQuery();
      expect(f.session.pendingProtocolReplies).toEqual([f.expectedReply]);

      if (multiChunk) {
        await vi.waitFor(() => expect(f.session.activeWrite).toBeUndefined(), {
          interval: 5,
          timeout: 2_000,
        });
        // Must stay buffered while submitTimer is still pending after activeWrite finishes.
        expect(f.session.submitTimer).toBeDefined();
        expect(f.session.pendingProtocolReplies).toEqual([f.expectedReply]);
        expect(f.writtenChunks()).not.toContain(f.expectedReply);
      } else {
        expect(f.writtenChunks()).toEqual([text]);
      }

      await vi.waitFor(
        () => {
          const calls = f.writtenChunks();
          if (multiChunk) {
            const crIdx = calls.lastIndexOf('\r');
            const replyIdx = calls.lastIndexOf(f.expectedReply);
            expect(crIdx).toBeGreaterThan(0);
            expect(replyIdx).toBeGreaterThan(crIdx);
          } else {
            expect(calls).toEqual([text, '\r', f.expectedReply]);
          }
        },
        { interval: 10, timeout: 2_000 },
      );
      expect(f.session.pendingProtocolReplies).toEqual([]);
    },
  );

  it.each([
    {
      label: 'Draft Shield human keystroke',
      abort: 'human_key' as const,
      key: 'h',
      useBash: false,
      handoffId: 'hof_draft_abort',
      text: 'draft-aborted',
      respectDraftShield: true,
      allowWhenBlocked: true,
    },
    {
      label: 'Draft Shield human Enter in real bash',
      abort: 'human_enter' as const,
      key: '\r',
      useBash: true,
      handoffId: 'hof_human_enter_order',
      text: 'result',
      respectDraftShield: true,
      allowWhenBlocked: true,
    },
    {
      label: 'blocked waiting_input status',
      abort: 'blocked' as const,
      key: undefined,
      useBash: false,
      handoffId: 'hof_blocked_abort',
      text: 'blocked-aborted',
      respectDraftShield: false,
      allowWhenBlocked: false,
    },
  ])(
    'flushes deferred OSC replies synchronously when $label aborts a pending submitTimer',
    async ({ abort, key, useBash, handoffId, text, respectDraftShield, allowWhenBlocked }) => {
      const f = await startDeferredOscPane({ prefix: `osc-${abort}`, useBash });
      const outFile = join(f.dataDir, 'human-enter-result.txt');
      const cmdText =
        abort === 'human_enter' && f.hasBash
          ? `printf '%s' HUMAN_ENTER_CLEAN > ${JSON.stringify(outFile)}`
          : text;

      if (abort === 'blocked') {
        f.daemon.ptyManager.reportStatus(f.workspace.id, f.paneId, 'idle', 'manual');
      }
      f.sendAutomated({ handoffId, text: cmdText, respectDraftShield, allowWhenBlocked });
      expect(f.session.submitTimer).toBeDefined();

      f.triggerOscQuery();
      expect(f.session.pendingProtocolReplies).toEqual([f.expectedReply]);

      if (abort === 'blocked') {
        f.daemon.ptyManager.reportStatus(
          f.workspace.id,
          f.paneId,
          'waiting_input',
          'manual',
          'Needs approval',
        );
      } else {
        f.daemon.ptyManager.writeInput(f.paneId, key!, true);
      }

      expect(f.session.submitTimer).toBeUndefined();
      expect(f.session.pendingProtocolReplies).toEqual([]);
      expect(f.writtenChunks()).toEqual(
        key !== undefined ? [cmdText, key, f.expectedReply] : [cmdText, f.expectedReply],
      );

      if (abort === 'human_enter' && f.hasBash) {
        await vi.waitFor(
          () => {
            expect(existsSync(outFile)).toBe(true);
            expect(readFileSync(outFile, 'utf8')).toBe('HUMAN_ENTER_CLEAN');
          },
          { interval: 15, timeout: 3_000 },
        );
      }
    },
  );

  it.each([
    {
      label: 'Ctrl+C cleanup completes',
      trigger: 'cleanup_complete' as const,
      taskId: 'task_cancel_osc',
      handoffId: 'hof_task_cancel',
      text: 'cancelled-task-cmd',
      reason: 'Task cancelled',
    },
    {
      label: 'reporting working clears the cleanup timer',
      trigger: 'report_working' as const,
      taskId: 'task_abort_to_working',
      handoffId: 'hof_abort_to_working',
      text: 'cancelled-before-working',
      reason: 'Deleted task',
    },
  ])(
    'keeps OSC replies buffered across activeInputCleanup and flushes once $label',
    async ({ trigger, taskId, handoffId, text, reason }) => {
      const f = await startDeferredOscPane({ prefix: `osc-${trigger}` });
      f.daemon.ptyManager.reportStatus(f.workspace.id, f.paneId, 'idle', 'manual');
      f.sendAutomated({ taskId, handoffId, text });
      expect(f.session.submitTimer).toBeDefined();

      if (trigger === 'cleanup_complete') {
        f.triggerOscQuery();
        expect(f.session.pendingProtocolReplies).toEqual([f.expectedReply]);
      }

      f.daemon.ptyManager.cancelDeliveriesForTask(f.workspace.id, taskId, reason);
      expect(f.session.submitTimer).toBeUndefined();
      expect(f.session.activeInputCleanup).toBeDefined();

      if (trigger === 'report_working') {
        f.triggerOscQuery();
      }
      expect(f.session.pendingProtocolReplies).toEqual([f.expectedReply]);

      if (trigger === 'report_working') {
        f.daemon.ptyManager.reportStatus(f.workspace.id, f.paneId, 'working', 'osc', 'active');
        expect(f.session.activeInputCleanup).toBeUndefined();
        expect(f.session.pendingProtocolReplies).toEqual([]);
        expect(f.writtenChunks()).toEqual([text, f.expectedReply]);
      } else {
        await vi.waitFor(
          () => {
            expect(f.session.activeInputCleanup).toBeUndefined();
            expect(f.session.pendingProtocolReplies).toEqual([]);
            const calls = f.writtenChunks();
            const ctrlCIdx = calls.lastIndexOf('\x03');
            const replyIdx = calls.lastIndexOf(f.expectedReply);
            expect(ctrlCIdx).toBeGreaterThan(0);
            expect(replyIdx).toBeGreaterThan(ctrlCIdx);
          },
          { interval: 10, timeout: 2_000 },
        );
      }
    },
  );
});
