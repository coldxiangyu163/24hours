import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  API_ROUTES,
  HOOK_ENV_VARS,
  type Alert,
  type HandoffEvent,
  type PaneBufferResponse,
  type PaneRuntimeState,
  type WsServerEvent,
} from '@24hours/shared';
import {
  OscStreamParser,
  ScrollbackBuffer,
  collapseCarriageReturns,
  detectInteractivePromptWaiting,
  isTerminalProtocolResponse,
  startDaemonServer,
  type DaemonServerHandle,
} from '../src/index.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(prefix = '24h-repo-'): string {
  const repoDir = makeTempDir(prefix);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@24hours.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', '24hours Test'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# Test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  return repoDir;
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 5_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T = await check();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    last = await check();
  }
  return last;
}

function connectWs(url: string): Promise<{ ws: WebSocket; events: WsServerEvent[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const events: WsServerEvent[] = [];
    ws.on('message', (raw) => {
      try {
        events.push(JSON.parse(raw.toString()) as WsServerEvent);
      } catch {
        // ignore
      }
    });
    ws.once('open', () => resolve({ ws, events }));
    ws.once('error', reject);
  });
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('OscStreamParser', () => {
  it('parses OSC 7501, OSC 9, and OSC 777 including sequences split across chunks', () => {
    const parser = new OscStreamParser();
    expect(parser.feed('\x1b]7501;working\x07')).toEqual([{ status: 'working', detail: undefined }]);
    expect(parser.feed('\x1b]7501;status=waiting_input;detail=need approval\x1b\\')).toEqual([
      { status: 'waiting_input', detail: 'need approval' },
    ]);
    expect(parser.feed('\x1b]7501;{"status":"done","detail":"tests green"}\x07')).toEqual([
      { status: 'done', detail: 'tests green' },
    ]);

    // Split across two chunks
    expect(parser.feed('hello \x1b]7501;blo')).toEqual([]);
    expect(parser.feed('cked:missing key\x07 world')).toEqual([
      { status: 'blocked', detail: 'missing key' },
    ]);

    // OSC 9 & OSC 777
    expect(parser.feed('\x1b]9;Waiting for approval\x07')).toEqual([
      { status: 'waiting_input', detail: 'Waiting for approval' },
    ]);
    expect(parser.feed('\x1b]777;notify;Agent;Task finished\x07')).toEqual([
      { status: 'done', detail: 'Agent: Task finished' },
    ]);
  });
});

describe('Real node-pty manager, scrollback, OSC/hooks, draft shield, auto-restart & stall watchdog', () => {
  it('spawns real PTY with scoped env & 24h PATH, streams WS data, replays scrollback, and parses OSC 7501 + hooks', async () => {
    const dataDir = makeTempDir('24h-pty-');
    const repoDir = initTempGitRepo('24h-repo-');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      silenceIdleMs: 400,
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    // Create workspace with a single shell pane
    const createWsRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'PTY Test',
        repoPath: repoDir,
        draftWaitMs: 350,
        panes: [
          {
            name: 'Shell Dev',
            role: 'dev',
            adapterId: 'shell',
            permissionScope: 'workspace-write',
            autoRestart: false,
            persistent: true,
            order: 0,
          },
        ],
      }),
    });
    expect(createWsRes.status).toBe(201);
    const { workspace } = (await createWsRes.json()) as {
      workspace: { id: string; panes: Array<{ id: string }> };
    };
    const paneId = workspace.panes[0].id;

    // Start pane
    const startRes = await fetch(`${daemon.url}${API_ROUTES.paneStart(workspace.id, paneId)}`, {
      method: 'POST',
    });
    expect(startRes.status).toBe(200);
    const { runtime } = (await startRes.json()) as { runtime: PaneRuntimeState };
    expect(runtime.pid).toBeGreaterThan(0);

    // Connect WS and verify ping/pong + pty:subscribe
    const wsUrl = daemon.url.replace(/^http/, 'ws') + API_ROUTES.WS;
    const { ws, events } = await connectWs(wsUrl);
    ws.send(JSON.stringify({ type: 'ping', ts: 42 }));
    ws.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: workspace.id }));
    ws.send(JSON.stringify({ type: 'pty:subscribe', paneId }));

    await waitFor(
      () => events,
      (evs) => evs.some((e) => e.type === 'pong' && e.ts === 42),
    );

    // Send shell command via REST send (bypassing draft shield) to verify env injection & PATH shim
    const sendRes = await fetch(`${daemon.url}${API_ROUTES.paneSend(workspace.id, paneId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `echo "ENV_CHECK:$${HOOK_ENV_VARS.PANE_ID}:$${HOOK_ENV_VARS.PANE_ROLE}:$PATH"`,
        respectDraftShield: false,
      }),
    });
    expect(sendRes.status).toBe(200);
    const { handoff } = (await sendRes.json()) as { handoff: HandoffEvent };
    expect(handoff.deliveryStatus).toBe('delivered');
    expect(handoff.deliveredAt).toBeTruthy();

    const buf = await waitFor(
      async () => {
        const r = await fetch(
          `${daemon.url}${API_ROUTES.paneBuffer(workspace.id, paneId)}?lines=50`,
        );
        return (await r.json()) as PaneBufferResponse;
      },
      (b) => b.lines.join('\n').includes(`ENV_CHECK:${paneId}:dev:`),
    );
    expect(buf.lines.join('\n')).toContain(`ENV_CHECK:${paneId}:dev:`);
    expect(buf.lines.join('\n')).toContain(daemon.ptyManager.getCliBinDir());
    expect(buf.raw).toBeUndefined();

    const rawBufRes = await fetch(
      `${daemon.url}${API_ROUTES.paneBuffer(workspace.id, paneId)}?lines=50&raw=1`,
    );
    const rawBuf = (await rawBufRes.json()) as PaneBufferResponse;
    expect(rawBuf.raw).toContain(`ENV_CHECK:${paneId}:dev:`);

    // New WS subscriber receives scrollback replay on pty:subscribe
    const { ws: ws2, events: events2 } = await connectWs(wsUrl);
    ws2.send(JSON.stringify({ type: 'pty:subscribe', paneId, includeBuffer: true }));
    await waitFor(
      () => events2,
      (evs) =>
        evs.some((e) => e.type === 'pty:data' && e.paneId === paneId && e.data.includes('ENV_CHECK')),
    );
    ws2.close();

    // Emit OSC 7501 inside PTY -> updates status via 'osc' and broadcasts pty:status
    await fetch(`${daemon.url}${API_ROUTES.paneSend(workspace.id, paneId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `printf '\\033]7501;status=waiting_input;detail=osc-check\\007'`,
        respectDraftShield: false,
      }),
    });

    await waitFor(
      () => events,
      (evs) =>
        evs.some(
          (e) =>
            e.type === 'pty:status' &&
            e.paneId === paneId &&
            e.state.status === 'waiting_input' &&
            e.state.statusSource === 'osc',
        ),
    );

    // Authenticated hook event: reject wrong token (401), accept valid hookToken
    const badHook = await fetch(`${daemon.url}${API_ROUTES.HOOK_EVENT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: workspace.id,
        paneId,
        hookToken: 'wrong-token',
        event: 'PreToolUse',
      }),
    });
    expect(badHook.status).toBe(401);

    const hookToken = daemon.ptyManager.getPaneHookToken(paneId)!;
    const goodHook = await fetch(`${daemon.url}${API_ROUTES.HOOK_EVENT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: workspace.id,
        paneId,
        hookToken,
        event: 'PreToolUse',
        detail: 'Running tool',
      }),
    });
    expect(goodHook.status).toBe(200);
    const hookBody = (await goodHook.json()) as { ok: boolean; status: string };
    expect(hookBody.ok).toBe(true);
    expect(hookBody.status).toBe('working');

    // Wait-for-idle automated send stays waiting_idle until Stop hook arrives
    const idleSendRes = await fetch(`${daemon.url}${API_ROUTES.paneSend(workspace.id, paneId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'echo "AFTER_IDLE_OK"',
        respectDraftShield: false,
        waitForIdle: true,
      }),
    });
    const { handoff: idleHandoff } = (await idleSendRes.json()) as { handoff: HandoffEvent };
    expect(idleHandoff.deliveryStatus).toBe('waiting_idle');

    // Send Stop hook -> pane transitions to idle -> queued waitForIdle handoff delivers!
    await fetch(`${daemon.url}${API_ROUTES.HOOK_EVENT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: workspace.id,
        paneId,
        hookToken,
        event: 'Stop',
      }),
    });

    await waitFor(
      () => daemon.store.getHandoff(idleHandoff.id),
      (h) => h?.deliveryStatus === 'delivered' && Boolean(h.deliveredAt),
    );

    // Human-Typing Shield: simulate UI human keystroke via WS pty:input
    ws.send(JSON.stringify({ type: 'pty:input', paneId, data: '# human typing\r', fromHuman: true }));
    await waitFor(
      () => daemon.ptyManager.listWorkspacePaneStates(workspace.id)[0],
      (s) => Boolean(s?.lastHumanInputAt && s?.draftProtectedUntil),
    );

    // Automated send with respectDraftShield: true defers while shield is active, then delivers after 350ms
    const shieldedRes = await fetch(`${daemon.url}${API_ROUTES.paneSend(workspace.id, paneId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'echo "SHIELD_RELEASED_OK"',
        respectDraftShield: true,
      }),
    });
    const { handoff: shieldedHandoff } = (await shieldedRes.json()) as { handoff: HandoffEvent };
    expect(shieldedHandoff.deliveryStatus).toBe('waiting_draft_shield');
    expect(shieldedHandoff.deliveredAt).toBeUndefined();

    const delivered = await waitFor(
      () => daemon.store.getHandoff(shieldedHandoff.id),
      (h) => h?.deliveryStatus === 'delivered' && Boolean(h.deliveredAt),
      4_000,
    );
    expect(delivered?.deliveryStatus).toBe('delivered');
    expect(
      events.some(
        (e) =>
          e.type === 'handoff:created' &&
          e.handoff.id === shieldedHandoff.id &&
          e.handoff.deliveryStatus === 'delivered',
      ),
    ).toBe(true);

    ws.close();
  });

  it('auto-restarts unexpectedly exited panes with alert and detects stalled working panes', async () => {
    const dataDir = makeTempDir('24h-watchdog-');
    const repoDir = makeTempDir('24h-repo2-');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      stallCheckIntervalMs: 100,
      restartBackoffBaseMs: 120,
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Watchdog Test',
      repoPath: repoDir,
      stallTimeoutMs: 250,
      panes: [
        {
          name: 'Crasher',
          role: 'dev',
          adapterId: 'shell',
          command: '/bin/sh',
          args: ['-c', 'echo crash-boot; exit 1'],
          permissionScope: 'workspace-write',
          autoRestart: true,
          persistent: true,
          order: 0,
        },
        {
          name: 'Staller',
          role: 'review',
          adapterId: 'shell',
          command: '/bin/sh',
          args: ['-c', 'sleep 30'],
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 1,
        },
      ],
    });

    const crasherId = ws.panes[0].id;
    const stallerId = ws.panes[1].id;

    // 1. Unexpected exit -> pane_exited Alert + autoRestart increments restartCount
    daemon.ptyManager.startPane(ws.id, crasherId);

    const exitAlerts = await waitFor(
      () => daemon.store.listAlerts(ws.id),
      (alerts: Alert[]) => alerts.some((a) => a.kind === 'pane_exited' && a.paneId === crasherId),
      4_000,
    );
    expect(exitAlerts.some((a) => a.kind === 'pane_exited')).toBe(true);

    const restartedState = await waitFor(
      () => daemon.ptyManager.getPaneState(ws.panes[0]),
      (s) => s.restartCount >= 1,
      4_000,
    );
    expect(restartedState.restartCount).toBeGreaterThanOrEqual(1);
    daemon.ptyManager.stopPane(ws.id, crasherId);

    // 2. Stall watchdog -> pane marked working via hook with no output exceeds stallTimeoutMs (250ms)
    daemon.ptyManager.startPane(ws.id, stallerId);
    const token = daemon.ptyManager.getPaneHookToken(stallerId)!;
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: stallerId,
      hookToken: token,
      event: 'PreToolUse',
    });

    const stallAlerts = await waitFor(
      () => daemon.store.listAlerts(ws.id),
      (alerts: Alert[]) => alerts.some((a) => a.kind === 'pane_stalled' && a.paneId === stallerId),
      3_000,
    );
    expect(stallAlerts.some((a) => a.kind === 'pane_stalled')).toBe(true);
    expect(daemon.ptyManager.getPaneState(ws.panes[1]).stalled).toBe(true);
  });
});

describe('PTY Signal Hygiene: protocol reply filter, resize redraw suppression, trust-folder prompt, and CR spinner normalization', () => {
  it('identifies pure terminal protocol auto-responses without misclassifying real keystrokes', () => {
    // True positives: Focus In/Out, DA1/DA2/DA3, CPR/DSR, OSC 4/10/11/12, DECRPM, Kitty query, XTVERSION, window-size
    expect(isTerminalProtocolResponse('\x1b[I')).toBe(true);
    expect(isTerminalProtocolResponse('\x1b[O')).toBe(true);
    expect(isTerminalProtocolResponse('\x1b[?62;22c')).toBe(true);
    expect(isTerminalProtocolResponse('\x1b[>0;276;0c')).toBe(true);
    expect(isTerminalProtocolResponse('\x1bP!|00000000\x1b\\')).toBe(true);
    expect(isTerminalProtocolResponse('\x1bP1$r2 q\x1b\\')).toBe(true);
    expect(isTerminalProtocolResponse('\x1bP1$r0m\x1b\\')).toBe(true);
    expect(isTerminalProtocolResponse('\x1bP0$r\x1b\\')).toBe(true);
    expect(isTerminalProtocolResponse('\x1b[12;34R')).toBe(true);
    expect(isTerminalProtocolResponse('\x1b[?12;34R')).toBe(true);
    expect(isTerminalProtocolResponse('\x1b[0n')).toBe(true);
    expect(isTerminalProtocolResponse('\x1b]11;rgb:0909/0909/0b0b\x07')).toBe(true);
    expect(isTerminalProtocolResponse('\x1b]10;rgb:f4f4/f4f4/f6f6\x1b\\')).toBe(true);
    expect(isTerminalProtocolResponse('\x1b]4;1;rgb:ef/44/44\x07')).toBe(true);
    expect(isTerminalProtocolResponse('\x1b[?2004;1$y')).toBe(true);
    expect(isTerminalProtocolResponse('\x1b[?1u')).toBe(true);
    expect(isTerminalProtocolResponse('\x1bP>|xterm.js(6.0.0)\x1b\\')).toBe(true);
    expect(isTerminalProtocolResponse('\x1b[8;36;120t')).toBe(true);
    // Concatenated replies in a single chunk
    expect(
      isTerminalProtocolResponse('\x1b[I\x1b]11;rgb:0909/0909/0b0b\x1b\\\x1b[?62;22c'),
    ).toBe(true);

    // True negatives: empty, normal chars, Enter, Ctrl+C, arrow keys, Escape, mixed protocol + keystroke
    expect(isTerminalProtocolResponse('')).toBe(false);
    expect(isTerminalProtocolResponse('a')).toBe(false);
    expect(isTerminalProtocolResponse('\r')).toBe(false);
    expect(isTerminalProtocolResponse('\n')).toBe(false);
    expect(isTerminalProtocolResponse('\x03')).toBe(false);
    expect(isTerminalProtocolResponse('\x1b')).toBe(false);
    expect(isTerminalProtocolResponse('\x1b[A')).toBe(false);
    expect(isTerminalProtocolResponse('\x1b[B')).toBe(false);
    expect(isTerminalProtocolResponse('\x1b[13;2u')).toBe(false); // Kitty real key press (no `?`)
    expect(isTerminalProtocolResponse('\x1b[Ia')).toBe(false);
    expect(isTerminalProtocolResponse('\x1b[O\r')).toBe(false);
    expect(isTerminalProtocolResponse('\x1bP1$r2 q\x1b\\i')).toBe(false);
  });

  it('normalizes CR spinner overwrites & clear-line sequences cleanly while keeping raw scrollback lossless', () => {
    expect(
      collapseCarriageReturns('⠋ 38s... Working…\r⠙ 38s... Working…\r⠹ 39s... Working…'),
    ).toBe('⠹ 39s... Working…');
    expect(collapseCarriageReturns('\x1b[2K\rDone')).toBe('Done');
    expect(collapseCarriageReturns('Old long line\r\x1b[2KShort')).toBe('Short');
    expect(collapseCarriageReturns('Old text\r\x1b[2K')).toBe('');
    expect(collapseCarriageReturns('hello\r')).toBe('hello');
    expect(collapseCarriageReturns('\x1b[32m⠋\x1b[0m Working\r\x1b[32m⠙\x1b[0m Done\r')).toBe(
      '⠙ Done',
    );

    const buf = new ScrollbackBuffer(50, 64 * 1024);
    buf.append('⠋ 1s Working…\r⠙ 2s Working…\r⠹ 3s Done\r\n');
    buf.append('\x1b[2K\rFinal summary line\r\n');
    buf.append('trailing-cr-line\r');

    const tail = buf.getTail(10);
    expect(tail.cleanLines).toEqual(['⠹ 3s Done', 'Final summary line', 'trailing-cr-line']);
    // Raw lines and getRaw() remain lossless for xterm.js replay
    expect(tail.lines[0]).toContain('⠋ 1s Working…\r⠙ 2s Working…\r⠹ 3s Done');
    expect(tail.raw).toContain('\x1b[2K\rFinal summary line');
    expect(buf.getRaw()).toContain('⠋ 1s Working…\r⠙ 2s Working…\r⠹ 3s Done\r\n');
  });

  it('detects interactive trust-folder and tool-permission prompts with high precision', () => {
    expect(detectInteractivePromptWaiting('Do you trust the contents of this project?')).toBe(
      'Trust folder prompt awaiting confirmation',
    );
    expect(
      detectInteractivePromptWaiting('  Do you trust the files in this folder?  [Enter]'),
    ).toBe('Trust folder prompt awaiting confirmation');
    expect(
      detectInteractivePromptWaiting(
        'Requesting permission for: git -C /repo show --stat\nRun this command?\n> 1. Yes, run command',
      ),
    ).toBe('Tool permission prompt awaiting confirmation');
    expect(detectInteractivePromptWaiting('Run this command? [y/N]')).toBe(
      'Tool permission prompt awaiting confirmation',
    );
    expect(detectInteractivePromptWaiting('Working on src/app.ts...')).toBeUndefined();
    expect(detectInteractivePromptWaiting('')).toBeUndefined();
  });

  it('filters terminal protocol replies from Draft Shield, suppresses SIGWINCH resize flicker, and detects + clears trust prompt waiting_input on real PTY', async () => {
    const dataDir = makeTempDir('24h-hygiene-');
    const repoDir = initTempGitRepo('24h-hygiene-repo-');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      silenceIdleMs: 350,
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Signal Hygiene WS',
      repoPath: repoDir,
      draftWaitMs: 5_000,
      panes: [
        {
          name: 'Hygiene Shell',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: [
            '-e',
            'process.stdin.resume(); process.on("SIGWINCH", () => console.log("SIGWINCH_REDRAW_FRAME")); process.stdin.on("data", (d) => { if (d.toString().includes("PING")) console.log("PONG_OK"); }); console.log("READY_BOOT"); setInterval(() => {}, 1000);',
          ],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
        {
          name: 'Trust Prompt Pane',
          role: 'advisor',
          adapterId: 'shell',
          command: process.execPath,
          args: [
            '-e',
            'process.stdin.setRawMode?.(true); process.stdin.resume(); process.stdout.write("Do you trust the contents of this project?\\r\\n"); process.stdin.on("data", (d) => { if (d.toString().includes("\\r") || d.toString().includes("\\n")) { console.log("TRUST_ACCEPTED"); } }); setInterval(() => {}, 1000);',
          ],
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 1,
        },
      ],
    });

    const hygienePane = ws.panes[0];
    const trustPane = ws.panes[1];

    // 1. Start hygiene pane and wait for it to settle to idle after boot output
    daemon.ptyManager.startPane(ws.id, hygienePane.id);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(hygienePane.id, 20).cleanLines.join('\n'),
      (text) => text.includes('READY_BOOT'),
    );
    await waitFor(
      () => daemon.ptyManager.getPaneState(hygienePane),
      (s) => s.status === 'idle',
      3_000,
    );

    // 2. Protocol auto-replies MUST NOT activate Draft Shield or set lastHumanInputAt
    daemon.ptyManager.writeInput(hygienePane.id, '\x1b[I', true);
    daemon.ptyManager.writeInput(hygienePane.id, '\x1b]11;rgb:0909/0909/0b0b\x1b\\', true);
    daemon.ptyManager.writeInput(hygienePane.id, '\x1b[?62;22c', true);
    const afterProto = daemon.ptyManager.getPaneState(hygienePane);
    expect(afterProto.lastHumanInputAt).toBeUndefined();
    expect(afterProto.draftProtectedUntil).toBeUndefined();

    // 3. Resize triggers SIGWINCH -> prints SIGWINCH_REDRAW_FRAME -> status stays idle (no flicker!)
    daemon.ptyManager.resize(hygienePane.id, 95, 30);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(hygienePane.id, 20).cleanLines.join('\n'),
      (text) => text.includes('SIGWINCH_REDRAW_FRAME'),
    );
    expect(daemon.ptyManager.getPaneState(hygienePane).status).toBe('idle');

    // Submitting a real prompt after resize still transitions to working immediately
    daemon.ptyManager.writeInput(hygienePane.id, 'PING\r', true);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(hygienePane.id, 20).cleanLines.join('\n'),
      (text) => text.includes('PONG_OK'),
    );
    expect(daemon.ptyManager.getPaneState(hygienePane).status).toBe('working');
    expect(daemon.ptyManager.getPaneState(hygienePane).draftProtectedUntil).toBeTruthy();

    // 4. Trust-folder prompt transitions pane to waiting_input + creates permission alert; Enter clears it
    daemon.ptyManager.startPane(ws.id, trustPane.id);
    const waitingState = await waitFor(
      () => daemon.ptyManager.getPaneState(trustPane),
      (s) => s.status === 'waiting_input' && s.statusSource === 'pty_activity',
      3_000,
    );
    expect(waitingState.status).toBe('waiting_input');
    expect(waitingState.statusDetail).toBe('Trust folder prompt awaiting confirmation');

    const permAlerts = await waitFor(
      () => daemon.store.listAlerts(ws.id),
      (alerts) => alerts.some((a) => a.kind === 'human_input_needed' && a.paneId === trustPane.id),
      2_000,
    );
    expect(
      permAlerts.filter((a) => a.kind === 'human_input_needed' && a.paneId === trustPane.id),
    ).toHaveLength(1);

    // Pressing Enter clears waiting_input and lets the pane confirm trust and settle to idle
    daemon.ptyManager.writeInput(trustPane.id, '\r', true);
    expect(daemon.ptyManager.getPaneState(trustPane).status).toBe('working');

    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(trustPane.id, 20).cleanLines.join('\n'),
      (text) => text.includes('TRUST_ACCEPTED'),
    );
    const settledState = await waitFor(
      () => daemon.ptyManager.getPaneState(trustPane),
      (s) => s.status === 'idle',
      3_000,
    );
    expect(settledState.status).toBe('idle');
  });
});
