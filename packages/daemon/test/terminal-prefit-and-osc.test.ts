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
import {
  DEFAULT_TERMINAL_DISPLAY_FACTS,
  TerminalQueryParser,
  buildTerminalQueryReply,
  formatHexColorAsOscRgb,
} from '../src/terminalQueryResponder.js';

const daemons: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

  it('defers server OSC/CSI replies across activeWrite, submitTimer, and activeInputCleanup and flushes cleanly on submit and synchronous aborts', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), '24h-osc-inflight-repo-'));
    const dataDir = mkdtempSync(join(tmpdir(), '24h-osc-inflight-data-'));
    tempDirs.push(repoDir, dataDir);

    const probeFile = join(dataDir, 'osc-inflight-probe.mjs');
    writeFileSync(
      probeFile,
      `
      process.stdin.setRawMode?.(true);
      process.stdin.setEncoding('utf8');
      let all = '';
      process.stdin.on('data', (chunk) => {
        all += chunk;
        if (chunk.includes('\\r') || chunk.includes('\\x07') || chunk.includes('\\x03')) {
          process.stdout.write('LOG=' + JSON.stringify(all) + '\\n');
        }
      });
      process.stdout.write('INFLIGHT_READY\\n');
      `,
      'utf8',
    );
    const isWindows = process.platform === 'win32';
    const launcher = join(dataDir, isWindows ? 'osc-probe.cmd' : 'osc-probe');
    writeFileSync(
      launcher,
      isWindows
        ? '@echo off\r\n:args\r\nif not "%~3"=="" (\r\n  shift\r\n  goto args\r\n)\r\n"%~1" "%~2"\r\n'
        : '#!/bin/sh\nwhile [ "$#" -gt 2 ]; do shift; done\nexec "$1" "$2"\n',
      { mode: 0o755 },
    );

    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir,
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
      inlineAutomatedMaxBytes: 0,
      inlineAutomatedMaxLines: 0,
    });
    daemons.push(daemon);

    const workspace = daemon.store.createWorkspace({
      name: 'OscInFlightWS',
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
          args: [process.execPath, probeFile],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = workspace.panes[0]!;
    const paneId = pane.id;

    const client = await connectWs(daemon);
    try {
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
    await vi.waitFor(
      () =>
        expect(dataEvents(client.events).map((e) => e.data).join('')).toContain('INFLIGHT_READY'),
      { interval: 10, timeout: 5_000 },
    );

    const internalSessions = (
      daemon.ptyManager as unknown as {
        sessions: Map<
          string,
          {
            ptyProcess?: { write: (data: string) => void };
            pendingProtocolReplies: string[];
            activeWrite?: unknown;
            submitTimer?: NodeJS.Timeout;
            activeInputCleanup?: unknown;
          }
        >;
        respondToTerminalQueries: (session: unknown, chunk: string) => void;
      }
    ).sessions;
    const session = internalSessions.get(paneId)!;
    const writeSpy = vi.spyOn(session.ptyProcess!, 'write');
    const triggerOscQuery = () => {
      (
        daemon.ptyManager as unknown as {
          respondToTerminalQueries: (s: unknown, chunk: string) => void;
        }
      ).respondToTerminalQueries(session, '\x1b]11;?\x07');
    };
    const expectedReply = '\x1b]11;rgb:1717/1919/1d1d\x07';

    const noopUpdate = () => {};

    // 1. Single-chunk automated send waiting in submitTimer: concurrent OSC 11 MUST wait until AFTER '\r'
    writeSpy.mockClear();
    const singleResult = daemon.ptyManager.sendAutomatedMessage({
      workspaceId: workspace.id,
      paneId,
      handoffId: 'hof_single_submit',
      text: 'concurrent',
      submit: true,
      respectDraftShield: false,
      allowWhenBlocked: true,
      waitForIdle: false,
      queueIfStopped: false,
      onUpdate: noopUpdate,
    });
    expect(singleResult.deliveryStatus).toBe('delivered');
    expect(session.submitTimer).toBeDefined();
    triggerOscQuery();
    expect(session.pendingProtocolReplies).toEqual([expectedReply]);
    // Still not written before '\r'
    expect(writeSpy.mock.calls.map(([c]) => String(c))).toEqual(['concurrent']);

    await vi.waitFor(
      () => {
        const calls = writeSpy.mock.calls.map(([c]) => String(c));
        expect(calls).toEqual(['concurrent', '\r', expectedReply]);
      },
      { interval: 10, timeout: 2_000 },
    );
    expect(session.pendingProtocolReplies).toEqual([]);

    // 2. Multi-chunk automated send (activeWrite -> submitTimer -> '\r'): OSC 11 during BOTH phases waits until AFTER '\r'
    writeSpy.mockClear();
    const multiText = `line-1\n${'x'.repeat(1100)}\nline-end`;
    const multiResult = daemon.ptyManager.sendAutomatedMessage({
      workspaceId: workspace.id,
      paneId,
      handoffId: 'hof_multi_submit',
      text: multiText,
      submit: true,
      respectDraftShield: false,
      allowWhenBlocked: true,
      waitForIdle: false,
      queueIfStopped: false,
      onUpdate: noopUpdate,
    });
    expect(multiResult.deliveryStatus).toBe('delivered');
    expect(session.activeWrite).toBeDefined();
    triggerOscQuery();
    expect(session.pendingProtocolReplies).toHaveLength(1);

    await vi.waitFor(() => expect(session.activeWrite).toBeUndefined(), {
      interval: 5,
      timeout: 2_000,
    });
    // Must STILL be buffered while submitTimer is pending!
    expect(session.submitTimer).toBeDefined();
    expect(session.pendingProtocolReplies).toHaveLength(1);
    expect(writeSpy.mock.calls.map(([c]) => String(c))).not.toContain(expectedReply);

    await vi.waitFor(
      () => {
        const calls = writeSpy.mock.calls.map(([c]) => String(c));
        const crIdx = calls.lastIndexOf('\r');
        const replyIdx = calls.lastIndexOf(expectedReply);
        expect(crIdx).toBeGreaterThan(0);
        expect(replyIdx).toBeGreaterThan(crIdx);
      },
      { interval: 10, timeout: 2_000 },
    );
    expect(session.pendingProtocolReplies).toEqual([]);

    // 3. Synchronous abort via Draft Shield during submitTimer flushes buffered reply immediately (never stranded)
    writeSpy.mockClear();
    daemon.ptyManager.sendAutomatedMessage({
      workspaceId: workspace.id,
      paneId,
      handoffId: 'hof_draft_abort',
      text: 'draft-aborted',
      submit: true,
      respectDraftShield: true,
      allowWhenBlocked: true,
      waitForIdle: false,
      queueIfStopped: false,
      onUpdate: noopUpdate,
    });
    expect(session.submitTimer).toBeDefined();
    triggerOscQuery();
    expect(session.pendingProtocolReplies).toEqual([expectedReply]);

    // Human keystroke activates Draft Shield -> writes human keystroke FIRST, then flushes pending reply!
    daemon.ptyManager.writeInput(paneId, 'h', true);
    expect(session.submitTimer).toBeUndefined();
    expect(session.pendingProtocolReplies).toEqual([]);
    expect(writeSpy.mock.calls.map(([c]) => String(c))).toEqual(['draft-aborted', 'h', expectedReply]);

    // 4. Synchronous abort via blocked status (failBlockedPendingDeliveries) flushes buffered reply immediately
    writeSpy.mockClear();
    daemon.ptyManager.reportStatus(workspace.id, paneId, 'idle', 'manual');
    daemon.ptyManager.sendAutomatedMessage({
      workspaceId: workspace.id,
      paneId,
      handoffId: 'hof_blocked_abort',
      text: 'blocked-aborted',
      submit: true,
      respectDraftShield: false,
      allowWhenBlocked: false,
      waitForIdle: false,
      queueIfStopped: false,
      onUpdate: noopUpdate,
    });
    expect(session.submitTimer).toBeDefined();
    triggerOscQuery();
    expect(session.pendingProtocolReplies).toEqual([expectedReply]);

    daemon.ptyManager.reportStatus(workspace.id, paneId, 'waiting_input', 'manual', 'Needs approval');
    expect(session.submitTimer).toBeUndefined();
    expect(session.pendingProtocolReplies).toEqual([]);
    expect(writeSpy.mock.calls.map(([c]) => String(c))).toEqual(['blocked-aborted', expectedReply]);

    // 5. Task cancellation (cancelPendingDeliveriesForTask): stays buffered during activeInputCleanup (Ctrl+C), flushes once cleanup ends
    writeSpy.mockClear();
    // Clear Draft Shield window so activeInputCleanup arms
    const rawState = (session as unknown as { state: { lastHumanInputAt?: string; draftProtectedUntil?: string } }).state;
    rawState.lastHumanInputAt = undefined;
    rawState.draftProtectedUntil = undefined;
    daemon.ptyManager.reportStatus(workspace.id, paneId, 'idle', 'manual');
    daemon.ptyManager.sendAutomatedMessage({
      workspaceId: workspace.id,
      paneId,
      taskId: 'task_cancel_osc',
      handoffId: 'hof_task_cancel',
      text: 'cancelled-task-cmd',
      submit: true,
      respectDraftShield: false,
      allowWhenBlocked: true,
      waitForIdle: false,
      queueIfStopped: false,
      onUpdate: noopUpdate,
    });
    expect(session.submitTimer).toBeDefined();
    triggerOscQuery();
    expect(session.pendingProtocolReplies).toEqual([expectedReply]);

    daemon.ptyManager.cancelDeliveriesForTask(workspace.id, 'task_cancel_osc', 'Task cancelled');
    expect(session.submitTimer).toBeUndefined();
    expect(session.activeInputCleanup).toBeDefined();
    // Still buffered while Ctrl+C cleanup is running!
    expect(session.pendingProtocolReplies).toEqual([expectedReply]);

    await vi.waitFor(
      () => {
        expect(session.activeInputCleanup).toBeUndefined();
        expect(session.pendingProtocolReplies).toEqual([]);
        const calls = writeSpy.mock.calls.map(([c]) => String(c));
        const ctrlCIdx = calls.lastIndexOf('\x03');
        const replyIdx = calls.lastIndexOf(expectedReply);
        expect(ctrlCIdx).toBeGreaterThan(0);
        expect(replyIdx).toBeGreaterThan(ctrlCIdx);
      },
      { interval: 10, timeout: 2_000 },
    );

    writeSpy.mockRestore();
    } finally {
      try {
        client.ws.close();
      } catch {
        // ignore
      }
    }
  });

  it('writes human Enter strictly before flushing deferred OSC replies when Draft Shield aborts a pending submit', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), '24h-osc-human-enter-repo-'));
    const dataDir = mkdtempSync(join(tmpdir(), '24h-osc-human-enter-data-'));
    tempDirs.push(repoDir, dataDir);

    const isWindows = process.platform === 'win32';
    const hasBash = !isWindows && existsSync('/bin/bash');
    const outFile = join(dataDir, 'human-enter-result.txt');
    const launcher = join(dataDir, isWindows ? 'enter-probe.cmd' : 'enter-probe');
    const probeFile = join(dataDir, 'enter-probe.mjs');
    if (hasBash) {
      writeFileSync(launcher, '#!/bin/sh\nexec /bin/bash --norc --noprofile -i\n', { mode: 0o755 });
    } else {
      writeFileSync(
        probeFile,
        `
        process.stdin.setRawMode?.(true);
        process.stdin.setEncoding('utf8');
        process.stdout.write('FALLBACK_READY\\n');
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
    });
    daemons.push(daemon);

    const workspace = daemon.store.createWorkspace({
      name: 'OscHumanEnterWS',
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
    try {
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
          () => expect(dataEvents(client.events).map((e) => e.data).join('')).toContain('FALLBACK_READY'),
          { interval: 10, timeout: 5_000 },
        );
      }

      const internalSessions = (
        daemon.ptyManager as unknown as {
          sessions: Map<
            string,
            {
              ptyProcess?: { write: (data: string) => void };
              pendingProtocolReplies: string[];
              submitTimer?: NodeJS.Timeout;
            }
          >;
        }
      ).sessions;
      const session = internalSessions.get(paneId)!;
      const writeSpy = vi.spyOn(session.ptyProcess!, 'write');
      const expectedReply = '\x1b]11;rgb:1717/1919/1d1d\x07';
      const cmdText = hasBash
        ? `printf '%s' HUMAN_ENTER_CLEAN > ${JSON.stringify(outFile)}`
        : 'result';

      daemon.ptyManager.sendAutomatedMessage({
        workspaceId: workspace.id,
        paneId,
        handoffId: 'hof_human_enter_order',
        text: cmdText,
        submit: true,
        respectDraftShield: true,
        allowWhenBlocked: true,
        waitForIdle: false,
        queueIfStopped: false,
        onUpdate: () => {},
      });
      expect(session.submitTimer).toBeDefined();

      // Queue an OSC 11 reply while waiting for submitTimer
      (
        daemon.ptyManager as unknown as {
          respondToTerminalQueries: (s: unknown, chunk: string) => void;
        }
      ).respondToTerminalQueries(session, '\x1b]11;?\x07');
      expect(session.pendingProtocolReplies).toEqual([expectedReply]);

      // Human presses Enter -> aborts automated submit via Draft Shield, MUST write '\r' BEFORE flushing expectedReply!
      daemon.ptyManager.writeInput(paneId, '\r', true);
      expect(session.submitTimer).toBeUndefined();
      expect(session.pendingProtocolReplies).toEqual([]);
      expect(writeSpy.mock.calls.map(([c]) => String(c))).toEqual([cmdText, '\r', expectedReply]);

      if (hasBash) {
        await vi.waitFor(
          () => {
            expect(existsSync(outFile)).toBe(true);
            expect(readFileSync(outFile, 'utf8')).toBe('HUMAN_ENTER_CLEAN');
          },
          { interval: 15, timeout: 3_000 },
        );
      }
      writeSpy.mockRestore();
    } finally {
      try {
        client.ws.close();
      } catch {
        // ignore
      }
    }
  });

  it('flushes deferred OSC replies immediately when reporting working clears an activeInputCleanup timer', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), '24h-osc-cleanup-working-repo-'));
    const dataDir = mkdtempSync(join(tmpdir(), '24h-osc-cleanup-working-data-'));
    tempDirs.push(repoDir, dataDir);

    const probeFile = join(dataDir, 'cleanup-working-probe.mjs');
    writeFileSync(
      probeFile,
      `
      process.stdin.setRawMode?.(true);
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', () => {});
      process.stdout.write('CLEANUP_WORKING_READY\\n');
      `,
      'utf8',
    );
    const isWindows = process.platform === 'win32';
    const launcher = join(dataDir, isWindows ? 'cw-probe.cmd' : 'cw-probe');
    writeFileSync(
      launcher,
      isWindows
        ? '@echo off\r\n:args\r\nif not "%~3"=="" (\r\n  shift\r\n  goto args\r\n)\r\n"%~1" "%~2"\r\n'
        : '#!/bin/sh\nwhile [ "$#" -gt 2 ]; do shift; done\nexec "$1" "$2"\n',
      { mode: 0o755 },
    );

    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir,
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
    });
    daemons.push(daemon);

    const workspace = daemon.store.createWorkspace({
      name: 'OscCleanupWorkingWS',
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
          args: [process.execPath, probeFile],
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
      await vi.waitFor(
        () =>
          expect(dataEvents(client.events).map((e) => e.data).join('')).toContain(
            'CLEANUP_WORKING_READY',
          ),
        { interval: 10, timeout: 5_000 },
      );

      const internalSessions = (
        daemon.ptyManager as unknown as {
          sessions: Map<
            string,
            {
              ptyProcess?: { write: (data: string) => void };
              pendingProtocolReplies: string[];
              submitTimer?: NodeJS.Timeout;
              activeInputCleanup?: unknown;
            }
          >;
        }
      ).sessions;
      const session = internalSessions.get(paneId)!;
      const writeSpy = vi.spyOn(session.ptyProcess!, 'write');
      const expectedReply = '\x1b]11;rgb:1717/1919/1d1d\x07';

      daemon.ptyManager.reportStatus(workspace.id, paneId, 'idle', 'manual');
      daemon.ptyManager.sendAutomatedMessage({
        workspaceId: workspace.id,
        paneId,
        taskId: 'task_abort_to_working',
        handoffId: 'hof_abort_to_working',
        text: 'cancelled-before-working',
        submit: true,
        respectDraftShield: false,
        allowWhenBlocked: true,
        waitForIdle: false,
        queueIfStopped: false,
        onUpdate: () => {},
      });
      expect(session.submitTimer).toBeDefined();

      // Cancel in-flight task -> enters activeInputCleanup (Ctrl+C pre-delay)
      daemon.ptyManager.cancelDeliveriesForTask(
        workspace.id,
        'task_abort_to_working',
        'Deleted task',
      );
      expect(session.submitTimer).toBeUndefined();
      expect(session.activeInputCleanup).toBeDefined();

      // OSC 11 query arrives during activeInputCleanup -> deferred
      (
        daemon.ptyManager as unknown as {
          respondToTerminalQueries: (s: unknown, chunk: string) => void;
        }
      ).respondToTerminalQueries(session, '\x1b]11;?\x07');
      expect(session.pendingProtocolReplies).toEqual([expectedReply]);

      // Pane reports `working` before cleanup timer expires -> clears cleanup AND flushes reply immediately!
      daemon.ptyManager.reportStatus(workspace.id, paneId, 'working', 'osc', 'active');
      expect(session.activeInputCleanup).toBeUndefined();
      expect(session.pendingProtocolReplies).toEqual([]);
      expect(writeSpy.mock.calls.map(([c]) => String(c))).toEqual([
        'cancelled-before-working',
        expectedReply,
      ]);

      writeSpy.mockRestore();
    } finally {
      try {
        client.ws.close();
      } catch {
        // ignore
      }
    }
  });
});
