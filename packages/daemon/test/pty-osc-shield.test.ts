import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  API_ROUTES,
  HOOK_ENV_VARS,
  PANE_WAITING_INPUT_ERROR_CODE,
  type Alert,
  type HandoffEvent,
  type PaneBufferResponse,
  type PaneRuntimeState,
  type WsServerEvent,
} from '@24hours/shared';
import {
  OscStreamParser,
  ScrollbackBuffer,
  classifyPtyWaitingRecovery,
  collapseCarriageReturns,
  detectInteractivePromptWaiting,
  isTerminalProtocolResponse,
  startDaemonServer,
  type DaemonServerHandle,
} from '../src/index.js';
import { appendRecentPromptText } from '../src/pty/promptDetector.js';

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

    const idleResult = await waitFor(
      () => daemon.store.getHandoff(idleHandoff.id),
      (h) => h?.deliveryStatus === 'delivered' && !h.writePending && Boolean(h.deliveredAt),
    );
    expect(idleResult?.deliveryStatus).toBe('delivered');
    expect(idleResult?.writePending).not.toBe(true);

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

    // SQLite is updated synchronously. Wait for the client to receive the
    // same final version, including completion of a deferred Enter.
    const delivered = await waitFor(
      () => {
        const receipt = daemon.store.getHandoff(shieldedHandoff.id);
        const received = events.some(e =>
          e.type === 'handoff:created' && e.handoff.id === shieldedHandoff.id &&
          e.handoff.deliveryStatus === 'delivered' && !e.handoff.writePending &&
          e.handoff.deliveryVersion === receipt?.deliveryVersion);
        return { receipt, received };
      },
      ({ receipt, received }) => received && !receipt?.writePending && Boolean(receipt?.deliveredAt),
      4_000,
    );
    expect(delivered.receipt?.deliveryStatus).toBe('delivered');
    expect(delivered.receipt?.writePending).not.toBe(true);
    expect(delivered.receipt?.deliveredAt).toBeTruthy();
    expect(delivered.received).toBe(true);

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
        [
          '╭────────────────────────────────────────────────╮',
          '│ Do you trust the contents of this project?     │',
          '│                                                │',
          '│ /home/dev/repo                                 │',
          '│                                                │',
          '│ ❯ 1. Yes, I trust this folder                  │',
          '│   2. No, exit                                  │',
          '│                                                │',
          '│ Enter to confirm · Esc to cancel               │',
          '╰────────────────────────────────────────────────╯',
          '15:32:08 · claude-opus-4-6 · 92% context left',
        ].join('\n'),
      ),
    ).toBe('Trust folder prompt awaiting confirmation');
    expect(
      detectInteractivePromptWaiting(
        'Requesting permission for: git -C /repo show --stat\nRun this command?\n> 1. Yes, run command',
      ),
    ).toBe('Tool permission prompt awaiting confirmation');
    expect(
      detectInteractivePromptWaiting(
        [
          'Do you want to proceed?',
          '❯ 1. Yes',
          '  2. Yes, allow all edits during this session (shift+tab)',
          '  3. Type here to tell Claude what to do differently',
        ].join('\n'),
      ),
    ).toBe('Tool permission prompt awaiting confirmation');
    expect(
      detectInteractivePromptWaiting('❯ 1. Allow once\n  2. Allow always\n  3. Cancel'),
    ).toBe('Tool permission prompt awaiting confirmation');
    expect(detectInteractivePromptWaiting('Run this command? [y/N]')).toBe(
      'Tool permission prompt awaiting confirmation',
    );
    expect(detectInteractivePromptWaiting('Working on src/app.ts...')).toBeUndefined();
    expect(detectInteractivePromptWaiting('')).toBeUndefined();

    // Reject single-sided quotes, Markdown blockquotes, bulleted/numbered prose, diffs, code, and regex literals
    const falsePositives = [
      '│ Do you trust the contents of this project? > Yes, I trust this folder',
      '┃ Do you trust the files in this folder?',
      '| Do you trust the contents of this project?',
      '| Pattern | Do you trust the contents of this project? |',
      '> Do you trust the contents of this project?',
      '- Advisor cited Do you trust the contents of this project? in its report',
      '• Checking why "Run this command?" locked the pane',
      '1. 修复 Do you trust the contents of this project? 误报',
      '+  /do you trust the contents of this project\\?/i,',
      '-  /\\brun this command\\?/i,',
      '315:   /do you trust the contents of this project\\?/i,',
      "expect(detectInteractivePromptWaiting('Do you trust the contents of this project?')).toBe('Trust folder prompt awaiting confirmation');",
      'const label = "Do you want to proceed?";',
      'The regex checks /\\ballow once\\b.*\\ballow always\\b/i in ptyManager.ts',
      // Historical raw prompt line superseded by bottom idle input bar or substantive agent continuation
      'Do you trust the contents of this project?\n❯ 1. Yes, I trust this folder\n❯\nclaude-opus-4-6 · 90% context left',
      'Do you trust the contents of this project?\n│ > Type a message... │\nShift+Tab to cycle',
      'Do you trust the contents of this project?\n● Reading packages/daemon/src/ptyManager.ts',
      'Do you trust the contents of this project?\n1. 已完成代码排查并准备运行测试',
    ];
    for (const sample of falsePositives) {
      expect(
        detectInteractivePromptWaiting(sample),
        `expected false positive to be ignored: ${sample}`,
      ).toBeUndefined();
    }
  });

  const AGY_PERMISSION_PREVIEW = [
    'Requesting permission for:',
    `   24h status && echo "=== Task #138 ===" && 24h tasks show '#138' && echo "=== Review A ===" &&`,
    '24h read "Review A" --lines 25',
  ].join('\n');
  const AGY_PERMISSION_HEADER = `${AGY_PERMISSION_PREVIEW}\n\nRun this command?\n`;
  const AGY_PERMISSION_OPTIONS = [
    '1. Yes, run command',
    "2. Yes, and always allow in this conversation for commands that start with '24h'",
    "3. Yes, and always allow for commands that start with '24h' (Persist to settings.json)",
    '4. No, cancel',
  ];
  const AGY_PERMISSION_HINTS = [
    '  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command',
    'esc to cancel                                                     accept-edits · Gemini 4 Neon · xhigh',
  ];
  const AGY_PERMISSION_DETAIL = 'Tool permission prompt awaiting confirmation';

  function renderAgyPermissionBody(selected: number): string {
    return [
      ...AGY_PERMISSION_OPTIONS.map((option, index) => `${index + 1 === selected ? '> ' : '  '}${option}`),
      '',
      ...AGY_PERMISSION_HINTS,
    ].join('\n');
  }

  it('recognizes the agy command permission screen and holds waiting across option and footer redraws', () => {
    for (const selected of [1, 2, 3, 4]) {
      const body = renderAgyPermissionBody(selected);
      expect(detectInteractivePromptWaiting(AGY_PERMISSION_HEADER + body)).toBe(AGY_PERMISSION_DETAIL);
      expect(classifyPtyWaitingRecovery(body, AGY_PERMISSION_DETAIL)).toBe('hold');
    }
    for (const hint of [...AGY_PERMISSION_HINTS, '↑/↓ Navigate', 'tab Amend', 'ctrl+g edit/expand command']) {
      expect(classifyPtyWaitingRecovery(hint, AGY_PERMISSION_DETAIL)).toBe('hold');
    }

    const screen = AGY_PERMISSION_HEADER + renderAgyPermissionBody(1);
    const splitAt = screen.indexOf(' && 24h tasks show');
    const partial = appendRecentPromptText('', screen.slice(0, splitAt));
    expect(detectInteractivePromptWaiting(partial)).toBeUndefined();
    expect(detectInteractivePromptWaiting(appendRecentPromptText(partial, screen.slice(splitAt)))).toBe(
      AGY_PERMISSION_DETAIL,
    );

    for (const [output, recovery] of [
      ['● Running command...', 'working'],
      ['Command cancelled\n>\naccept-edits · Gemini 4 Neon · xhigh', 'idle'],
    ] as const) {
      expect(detectInteractivePromptWaiting(`${screen}\n${output}`)).toBeUndefined();
      expect(classifyPtyWaitingRecovery(output, AGY_PERMISSION_DETAIL)).toBe(recovery);
    }
  });

  it('ignores agy permission text in quotes, fences, ordinary replies, and logs', () => {
    const screen = AGY_PERMISSION_HEADER + renderAgyPermissionBody(1);
    const unclosedFence = appendRecentPromptText(`\`\`\`text\n${'log line\n'.repeat(42)}`, screen);
    for (const sample of [
      'Requesting permission for:',
      AGY_PERMISSION_PREVIEW,
      `The CLI displays "Run this command?" and "Requesting permission for:".\n${AGY_PERMISSION_HINTS[0]}`,
      `[debug] Requesting permission for: git status\n[debug] Run this command?\n${AGY_PERMISSION_HINTS[0]}`,
      `Run this command?\nSee the documentation for keyboard shortcuts.\n${AGY_PERMISSION_HINTS[0]}`,
      `Run this command?\n1. Yes, run command\n2. No, cancel\n${AGY_PERMISSION_HINTS[0]}`,
      screen.split('\n').map((line) => `> ${line}`).join('\n'),
      screen.split('\n').map((line) => `│ ${line}`).join('\n'),
      `\`\`\`text\n${screen}\n\`\`\``,
      `~~~text\n${screen}`,
      unclosedFence,
      `Run this command?\n\`\`\`text\n${renderAgyPermissionBody(1)}`,
    ]) {
      expect(detectInteractivePromptWaiting(sample), sample).toBeUndefined();
    }
  });

  it('raises and clears one permission alert for the split agy screen across arrow navigation, cancellation, and approval', async () => {
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-agy-permission-'),
      dbPath: ':memory:',
      silenceIdleMs: 250,
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
    });
    handles.push(daemon);

    const screen = AGY_PERMISSION_HEADER + renderAgyPermissionBody(1);
    const splitAt = screen.indexOf(' && 24h tasks show');
    const harnessScript = `
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      const write = (s) => process.stdout.write(s.replace(/\\n/g, '\\r\\n'));
      const bodies = ${JSON.stringify([1, 2, 3, 4].map(renderAgyPermissionBody))};
      let selected = 0;
      write(${JSON.stringify(screen.slice(0, splitAt))});
      process.stdin.on('data', (chunk) => {
        const key = chunk.toString();
        if (key === 'S') {
          write(${JSON.stringify(screen.slice(splitAt) + '\n')});
        } else if (key === '\\x1b[B') {
          selected = (selected + 1) % bodies.length;
          write('\\x1b[6;1H' + bodies[selected] + '\\n');
        } else if (key === '\\x1b') {
          write('\\nCommand cancelled\\n>\\naccept-edits · Gemini 4 Neon · xhigh\\n');
        } else if (key === 'P') {
          selected = 0;
          write(${JSON.stringify('\n' + screen + '\n')});
        } else if (key === '\\r') {
          write('\\n● Running command...\\n');
        }
      });
    `;
    const ws = daemon.store.createWorkspace({
      name: 'Agy Permission Lifecycle',
      repoPath: initTempGitRepo('24h-agy-permission-repo-'),
      draftWaitMs: 0,
      panes: [
        {
          name: 'Agy Dev',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', harnessScript],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    const pane = ws.panes[0]!;
    const state = () => daemon.ptyManager.getPaneState(pane);
    const buffer = () => daemon.ptyManager.getPaneBuffer(pane.id, 40).cleanLines.join('\n');
    const alerts = (unacknowledgedOnly = true) =>
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly })
        .filter((alert) => alert.kind === 'human_input_needed' && alert.paneId === pane.id);

    daemon.ptyManager.startPane(ws.id, pane.id);
    expect(await waitFor(buffer, (text) => text.includes('echo "=== Task #138 ==="'))).toContain(
      'echo "=== Task #138 ==="',
    );
    expect(state().status).not.toBe('waiting_input');
    expect(alerts()).toHaveLength(0);

    daemon.ptyManager.writeInput(pane.id, 'S', false);
    expect(await waitFor(buffer, (text) => text.includes('Gemini 4 Neon · xhigh'))).toContain(
      'Gemini 4 Neon · xhigh',
    );
    expect(state()).toMatchObject({
      status: 'waiting_input',
      statusSource: 'pty_activity',
      statusDetail: AGY_PERMISSION_DETAIL,
    });
    const initialAlerts = alerts();
    expect(initialAlerts).toEqual([expect.objectContaining({ message: AGY_PERMISSION_DETAIL })]);

    // Repeated arrow-key redraws outgrow the initial prompt's trailing content limit.
    for (const selected of [2, 3]) {
      daemon.ptyManager.writeInput(pane.id, '\x1b[B', true);
      const marker = `> ${AGY_PERMISSION_OPTIONS[selected - 1]}`;
      const redrawn = await waitFor(buffer, (text) =>
        text.includes(marker) && text.lastIndexOf('Gemini 4 Neon · xhigh') > text.lastIndexOf(marker),
      );
      expect(redrawn).toContain(marker);
      expect(redrawn.lastIndexOf('Gemini 4 Neon · xhigh')).toBeGreaterThan(redrawn.lastIndexOf(marker));
      expect(state().status).toBe('waiting_input');
      expect(alerts()).toEqual([expect.objectContaining({ id: initialAlerts[0]!.id })]);
      expect(alerts(false)).toHaveLength(1);
    }

    daemon.ptyManager.writeInput(pane.id, '\x1b', true);
    const cancelled = await waitFor(state, (current) => current.status === 'idle');
    expect(cancelled.status).toBe('idle');
    expect(cancelled.statusDetail).toBeUndefined();
    expect(alerts()).toHaveLength(0);

    daemon.ptyManager.writeInput(pane.id, 'P', false);
    expect(await waitFor(state, (current) => current.status === 'waiting_input')).toMatchObject({
      status: 'waiting_input',
      statusDetail: AGY_PERMISSION_DETAIL,
    });
    const reopenedAlerts = alerts();
    expect(reopenedAlerts).toHaveLength(1);
    expect(reopenedAlerts[0]!.id).not.toBe(initialAlerts[0]!.id);
    daemon.ptyManager.writeInput(pane.id, '\r', true);
    expect(state().status).toBe('working');
    expect(await waitFor(buffer, (text) => text.includes('● Running command...'))).toContain(
      '● Running command...',
    );
    const approved = await waitFor(state, (current) => current.status === 'idle');
    expect(approved.status).toBe('idle');
    expect(approved.statusDetail).toBeUndefined();
    expect(alerts()).toHaveLength(0);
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

  it('prevents false waiting_input on quoted/redraw TUI output, holds real prompts across footer refreshes, self-heals transient prompts, and protects hook/osc/manual waiting_input', async () => {
    const dataDir = makeTempDir('24h-prompt-heal-');
    const repoDir = initTempGitRepo('24h-prompt-heal-repo-');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      silenceIdleMs: 250,
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    // Interactive test harness pane driven by single-line commands over stdin
    const harnessScript = `
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      let buf = '';
      process.on('SIGWINCH', () => {
        process.stdout.write('15:32:08 · claude-opus-4-6 · 90% context left\\r\\n');
      });
      process.stdout.write('HARNESS_BOOT\\r\\n');
      process.stdin.on('data', (chunk) => {
        buf += chunk.toString();
        const parts = buf.split(/[\\r\\n]+/);
        buf = parts.pop() || '';
        for (const cmd of parts) {
          if (cmd === 'QUOTE_REPORT') {
            process.stdout.write(
              '│ Do you trust the contents of this project? > Yes, I trust this folder\\r\\n' +
              '- Fixed /do you trust the contents of this project\\\\?/i false trigger\\r\\n' +
              '❯\\r\\n' +
              'claude-opus-4-6 · 91% context left · Shift+Tab to cycle\\r\\n' +
              'QUOTE_DONE\\r\\n',
            );
          } else if (cmd === 'TUI_REDRAW_HISTORY') {
            process.stdout.write(
              '\\x1b[2J\\x1b[1;1HDo you trust the contents of this project?' +
              '\\x1b[2;1H❯ 1. Yes, I trust this folder' +
              '\\x1b[4;1H● Checking git status' +
              '\\x1b[6;1H❯' +
              '\\x1b[7;1Hclaude-opus-4-6 · 90% context left · Shift+Tab to cycle' +
              '\\x1b[8;1HREDRAW_DONE\\r\\n',
            );
          } else if (cmd === 'REAL_MODAL') {
            process.stdout.write(
              '╭────────────────────────────────────────────────╮\\r\\n' +
              '│ Do you trust the contents of this project?     │\\r\\n' +
              '│ ❯ 1. Yes, I trust this folder                  │\\r\\n' +
              '│   2. No, exit                                  │\\r\\n' +
              '│ Enter to confirm · Esc to cancel               │\\r\\n' +
              '╰────────────────────────────────────────────────╯\\r\\n',
            );
          } else if (cmd === 'FOOTER_TICK') {
            process.stdout.write('15:32:09 · claude-opus-4-6 · 90% context left · Shift+Tab to cycle\\r\\n');
          } else if (cmd === 'CONTINUE_WORK') {
            process.stdout.write('● Reading packages/daemon/src/ptyManager.ts\\r\\nWORK_CONTINUED\\r\\n');
          } else if (cmd === 'IDLE_BAR') {
            process.stdout.write('❯\\r\\nclaude-opus-4-6 · 89% context left\\r\\n');
          }
        }
      });
      setInterval(() => {}, 1000);
    `;

    const ws = daemon.store.createWorkspace({
      name: 'Prompt Precision & Self-Heal WS',
      repoPath: repoDir,
      draftWaitMs: 0,
      panes: [
        {
          name: 'Advisor TUI',
          role: 'advisor',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', harnessScript],
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });

    const pane = ws.panes[0]!;
    daemon.ptyManager.startPane(ws.id, pane.id);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 20).cleanLines.join('\n'),
      (text) => text.includes('HARNESS_BOOT'),
    );
    await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle',
      3_000,
    );

    // 1. Single-sided quote + regex literal in Advisor report MUST NOT trigger waiting_input or alert
    daemon.ptyManager.writeInput(pane.id, 'QUOTE_REPORT\r', false);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('QUOTE_DONE'),
    );
    const afterQuote = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle',
      3_000,
    );
    expect(afterQuote.status).toBe('idle');
    expect(afterQuote.statusDetail).toBeUndefined();
    expect(
      daemon.store.listAlerts(ws.id).filter((a) => a.kind === 'human_input_needed'),
    ).toHaveLength(0);

    // 2. Full-screen TUI redraw containing an unquoted historical prompt + bottom idle input bar MUST NOT trigger waiting_input
    daemon.ptyManager.writeInput(pane.id, 'TUI_REDRAW_HISTORY\r', false);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('REDRAW_DONE'),
    );
    const afterRedraw = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle',
      3_000,
    );
    expect(afterRedraw.status).toBe('idle');
    expect(
      daemon.store.listAlerts(ws.id).filter((a) => a.kind === 'human_input_needed'),
    ).toHaveLength(0);

    // 3. Real closed-border modal enters waiting_input + creates unacked alert and STAYS locked across footer ticks
    daemon.ptyManager.writeInput(pane.id, 'REAL_MODAL\r', false);
    const lockedState = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'waiting_input' && s.statusSource === 'pty_activity',
      3_000,
    );
    expect(lockedState.statusDetail).toBe('Trust folder prompt awaiting confirmation');
    await waitFor(
      () => daemon.store.listAlerts(ws.id, { unacknowledgedOnly: true }),
      (alerts) => alerts.some((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
      2_000,
    );

    // SIGWINCH resize redraw during an open real modal keeps waiting_input locked
    daemon.ptyManager.resize(pane.id, 100, 32);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('15:32:08'),
      2_000,
    );
    expect(daemon.ptyManager.getPaneState(pane).status).toBe('waiting_input');

    // Submitting Enter followed by a full-screen TUI redraw (old prompt in history + bottom idle bar)
    // clears waiting_input, acknowledges the alert, and does NOT re-trigger waiting_input
    daemon.ptyManager.writeInput(pane.id, 'TUI_REDRAW_HISTORY\r', true);
    const settledAfterEnterRedraw = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle',
      3_000,
    );
    expect(settledAfterEnterRedraw.status).toBe('idle');
    expect(settledAfterEnterRedraw.statusDetail).toBeUndefined();
    expect(
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
    ).toHaveLength(0);

    // 4. Separate real PTY that autonomously emits: REAL_MODAL -> FOOTER_TICK -> CONTINUE_WORK (zero human Enter!)
    const autoScript = `
      const write = (s) => process.stdout.write(s);
      write('╭────────────────────────────────────────────────╮\\r\\n');
      write('│ Do you trust the contents of this project?     │\\r\\n');
      write('│ ❯ 1. Yes, I trust this folder                  │\\r\\n');
      write('│   2. No, exit                                  │\\r\\n');
      write('╰────────────────────────────────────────────────╯\\r\\n');
      setTimeout(() => {
        write('15:32:10 · claude-opus-4-6 · 90% context left · Shift+Tab to cycle\\r\\n');
      }, 120);
      setTimeout(() => {
        write('● Reading packages/daemon/src/ptyManager.ts\\r\\nAUTO_CONTINUED_OK\\r\\n');
      }, 420);
      setInterval(() => {}, 1000);
    `;
    const ws2 = daemon.store.createWorkspace({
      name: 'Self-Heal Autonomy WS',
      repoPath: repoDir,
      draftWaitMs: 0,
      panes: [
        {
          name: 'Auto Heal Pane',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', autoScript],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
        {
          name: 'Idle Heal Pane',
          role: 'review',
          adapterId: 'shell',
          command: process.execPath,
          args: [
            '-e',
            `
              process.stdout.write('Do you trust the contents of this project?\\r\\n');
              setTimeout(() => {
                process.stdout.write('❯\\r\\nclaude-opus-4-6 · 89% context left\\r\\n');
              }, 260);
              setInterval(() => {}, 1000);
            `,
          ],
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 1,
        },
        {
          name: 'Explicit Protected Pane',
          role: 'advisor',
          adapterId: 'shell',
          command: process.execPath,
          args: [
            '-e',
            `
              process.stdout.write('EXPLICIT_BOOT\\r\\n');
              setInterval(() => {
                process.stdout.write('● Continuing output line\\r\\n❯\\r\\n');
              }, 120);
            `,
          ],
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 2,
        },
      ],
    });

    const autoPane = ws2.panes[0]!;
    daemon.ptyManager.startPane(ws2.id, autoPane.id);
    await waitFor(
      () => daemon.ptyManager.getPaneState(autoPane),
      (s) => s.status === 'waiting_input' && s.statusSource === 'pty_activity',
      3_000,
    );
    await waitFor(
      () => daemon.store.listAlerts(ws2.id, { unacknowledgedOnly: true }),
      (alerts) => alerts.some((a) => a.kind === 'human_input_needed' && a.paneId === autoPane.id),
      2_000,
    );

    // Wait past the 120ms footer tick and confirm the real modal STAYS locked in waiting_input
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(autoPane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('15:32:10'),
      2_000,
    );
    expect(daemon.ptyManager.getPaneState(autoPane).status).toBe('waiting_input');

    // After 420ms substantive continuation arrives -> auto-heals out of waiting_input, clears statusDetail & acks alert!
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(autoPane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('AUTO_CONTINUED_OK'),
      3_000,
    );
    const healedWorkingOrIdle = await waitFor(
      () => daemon.ptyManager.getPaneState(autoPane),
      (s) => s.status === 'idle',
      3_000,
    );
    expect(healedWorkingOrIdle.status).toBe('idle');
    expect(healedWorkingOrIdle.statusDetail).toBeUndefined();
    const remainingUnackedAuto = daemon.store
      .listAlerts(ws2.id, { unacknowledgedOnly: true })
      .filter((a) => a.kind === 'human_input_needed' && a.paneId === autoPane.id);
    expect(remainingUnackedAuto).toHaveLength(0);

    // 5. Transient prompt followed by bottom idle input bar (`❯`) self-heals directly to idle and clears alert
    const idleHealPane = ws2.panes[1]!;
    daemon.ptyManager.startPane(ws2.id, idleHealPane.id);
    await waitFor(
      () => daemon.ptyManager.getPaneState(idleHealPane),
      (s) => s.status === 'waiting_input' && s.statusSource === 'pty_activity',
      3_000,
    );
    const healedIdle = await waitFor(
      () => daemon.ptyManager.getPaneState(idleHealPane),
      (s) => s.status === 'idle',
      3_000,
    );
    expect(healedIdle.status).toBe('idle');
    expect(healedIdle.statusDetail).toBeUndefined();
    expect(
      daemon.store
        .listAlerts(ws2.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === idleHealPane.id),
    ).toHaveLength(0);

    // 6. Explicit hook, osc, and manual waiting_input MUST NEVER be auto-cleared by pty_activity continuation/idle bar
    const explicitPane = ws2.panes[2]!;
    daemon.ptyManager.startPane(ws2.id, explicitPane.id);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(explicitPane.id, 10).cleanLines.join('\n'),
      (text) => text.includes('EXPLICIT_BOOT'),
    );

    for (const source of ['hook', 'osc', 'manual'] as const) {
      daemon.ptyManager.reportStatus(
        ws2.id,
        explicitPane.id,
        'waiting_input',
        source,
        `Explicit ${source} approval required`,
      );
      await new Promise((r) => setTimeout(r, 280));
      const state = daemon.ptyManager.getPaneState(explicitPane);
      expect(state.status, `${source} waiting_input must stay locked`).toBe('waiting_input');
      expect(state.statusSource).toBe(source);
      expect(state.statusDetail).toBe(`Explicit ${source} approval required`);
    }
  });

  it('detects CLI login/authentication prompts across major adapters with strict anti-false-positive guards', () => {
    const AUTH_DETAIL = 'CLI sign-in / authentication prompt awaiting input';

    // Exact Antigravity CLI (agy) not-signed-in repro — option 1 and option 2 selected
    const agyLoginOption1 = [
      'Welcome to the Antigravity CLI. You are currently not signed in.',
      'Select login method:',
      '> 1. Google OAuth',
      '  2. Use a Google Cloud project',
    ].join('\n');
    const agyLoginOption2 = [
      'Welcome to the Antigravity CLI. You are currently not signed in.',
      'Select login method:',
      '  1. Google OAuth',
      '> 2. Use a Google Cloud project',
    ].join('\n');
    expect(detectInteractivePromptWaiting(agyLoginOption1)).toBe(AUTH_DETAIL);
    expect(detectInteractivePromptWaiting(agyLoginOption2)).toBe(AUTH_DETAIL);
    // Standalone auth option pair (e.g. header scrolled off during differential redraws)
    expect(
      detectInteractivePromptWaiting('  1. Google OAuth\n> 2. Use a Google Cloud project'),
    ).toBe(AUTH_DETAIL);
    // Custom vendor options under Select login method with option 2 selected
    expect(
      detectInteractivePromptWaiting(
        'Select login method:\n  1. Corporate SSO\n> 2. Hardware Security Key',
      ),
    ).toBe(AUTH_DETAIL);

    // Claude Code login selector + OAuth paste-code screen
    expect(
      detectInteractivePromptWaiting(
        [
          'Claude Code can be used with your Claude subscription or billed based on API usage through your Console account.',
          '',
          'Select login method:',
          '',
          '❯ 1. Claude account with subscription',
          '     Pro, Max, Team, or Enterprise',
          '  2. Anthropic Console account',
          '     API usage billing',
        ].join('\n'),
      ),
    ).toBe(AUTH_DETAIL);
    expect(
      detectInteractivePromptWaiting(
        [
          "Browser didn't open? Use the url below to sign in (c to copy)",
          'https://claude.ai/oauth/authorize?code=true&client_id=abc123',
          'Paste code here if prompted >',
        ].join('\n'),
      ),
    ).toBe(AUTH_DETAIL);

    // Codex CLI login selector + device-code flow
    expect(
      detectInteractivePromptWaiting(
        [
          'Sign in with ChatGPT to use Codex as part of your paid plan',
          'or connect an API key for usage-based billing',
          '',
          '› 1. Sign in with ChatGPT',
          '  2. Sign in with Device Code',
          '  3. Provide your own API key',
          '',
          'Press Enter to continue',
        ].join('\n'),
      ),
    ).toBe(AUTH_DETAIL);
    expect(
      detectInteractivePromptWaiting(
        [
          'Follow these steps to sign in with ChatGPT using device code authorization:',
          '1. Open this link in your browser and sign in to your account',
          '   https://auth.openai.com/codex/device',
          '2. Enter this one-time code (expires in 15 minutes)',
          '   ABCD-EFGH',
          'Press Esc to cancel',
        ].join('\n'),
      ),
    ).toBe(AUTH_DETAIL);

    // Gemini CLI boxed authentication dialog + waiting screen
    expect(
      detectInteractivePromptWaiting(
        [
          '╭────────────────────────────────────────────────────────────────────╮',
          '│ Get started                                                        │',
          '│                                                                    │',
          '│ How would you like to authenticate for this project?               │',
          '│                                                                    │',
          '│ ● 1. Login with Google                                             │',
          '│   2. Use Gemini API Key                                            │',
          '│   3. Vertex AI                                                     │',
          '│                                                                    │',
          '│ (Use Enter to select)                                              │',
          '│                                                                    │',
          '│ Terms of Services and Privacy Notice for Gemini CLI                │',
          '│ https://github.com/google-gemini/gemini-cli/blob/main/docs/tos.md  │',
          '╰────────────────────────────────────────────────────────────────────╯',
        ].join('\n'),
      ),
    ).toBe(AUTH_DETAIL);
    expect(
      detectInteractivePromptWaiting('Waiting for auth... (Press ESC or CTRL+C to cancel)'),
    ).toBe(AUTH_DETAIL);

    // OpenCode / generic auth method selector, unnumbered selector, boxed modal, wrapped OAuth URL, and API key entry
    expect(
      detectInteractivePromptWaiting(
        'Select authentication method:\n❯ 1. OAuth\n  2. API key\nEnter to confirm · Esc to cancel',
      ),
    ).toBe(AUTH_DETAIL);
    expect(
      detectInteractivePromptWaiting('Select login method:\n❯ Login with Google\n  Use API key'),
    ).toBe(AUTH_DETAIL);
    expect(
      detectInteractivePromptWaiting(
        [
          '╭────────────────────────────────────────╮',
          '│ Select login method:                   │',
          '│ 1. Google OAuth                        │',
          '│ 2. Use a Google Cloud project          │',
          '╰────────────────────────────────────────╯',
        ].join('\n'),
      ),
    ).toBe(AUTH_DETAIL);
    expect(
      detectInteractivePromptWaiting('Enter your API key:\nPress Esc to cancel'),
    ).toBe(AUTH_DETAIL);
    expect(
      detectInteractivePromptWaiting(
        [
          'Please visit this URL to authorize this application:',
          'https://accounts.google.com/o/oauth2/v2/auth?client_id=1234567890&response_type=code',
          '&scope=openid%20email&redirect_uri=http%3A%2F%2Flocalhost%3A12345%2Fcallback',
          'Enter the authorization code:',
        ].join('\n'),
      ),
    ).toBe(AUTH_DETAIL);

    // Strict anti-false-positive matrix: prose, quotes, lists, code, diffs, regexes, and superseded history
    const authFalsePositives = [
      // Bare status/header without accompanying interactive auth options or input prompt
      'You are currently not signed in.',
      'Welcome to the Antigravity CLI. You are currently not signed in.',
      'Select login method:',
      // Normal replies discussing auth / login / OAuth / API keys
      'The user is currently not signed in and should choose Google OAuth after Select login method.',
      'Configure your API key or login via Google OAuth before running the CLI.',
      '● Google OAuth is configured in src/auth.ts\nAPI key fallback is disabled in production.',
      // Single-sided vertical bar quotes & Markdown tables
      '│ Welcome to the Antigravity CLI. You are currently not signed in.\n│ Select login method:\n│ > 1. Google OAuth\n│   2. Use a Google Cloud project',
      '┃ Select login method:\n┃ > 1. Google OAuth\n┃   2. Use a Google Cloud project',
      '| Select login method:\n| > 1. Google OAuth\n|   2. Use a Google Cloud project',
      '| Pattern | Select login method: |',
      // Markdown blockquotes
      '> Welcome to the Antigravity CLI. You are currently not signed in.\n> Select login method:\n> > 1. Google OAuth\n>   2. Use a Google Cloud project',
      '> Select login method:\n> 1. Google OAuth\n> 2. Use a Google Cloud project',
      '> 1. Google OAuth\n> 2. Use a Google Cloud project',
      '> Select login method:\n> 1. Google OAuth\n  2. Use a Google Cloud project',
      'Select login method:\n> 1. Google OAuth\n> 2. Use a Google Cloud project',
      '> Enter your API key:',
      '> Waiting for authentication...',
      // Plain lists, diffs, code snippets, regex literals, config lines, non-auth URLs
      '1. Google OAuth\n2. Use a Google Cloud project',
      'Select login method:\n1. Google OAuth\n2. Use a Google Cloud project',
      'Select login method:\nAvailable options:\n1. Google OAuth\n2. Use a Google Cloud project',
      'Select login method:\n○ 1. Google OAuth\n○ 2. Use a Google Cloud project',
      '- Select login method:\n- 1. Google OAuth\n- 2. Use a Google Cloud project',
      '+ Select login method:\n+ > 1. Google OAuth\n+   2. Use a Google Cloud project',
      'const header = "Select login method:";\nconst option = "> 1. Google OAuth";',
      "expect(detectInteractivePromptWaiting('Select login method:\\n> 1. Google OAuth')).toBeDefined();",
      'The detector checks /^select login method:$/i and /google oauth/i in promptDetector.ts',
      '315: Select login method:',
      'API key: sk-proj-example-redacted',
      'Open this URL in your browser:\nhttp://localhost:3000',
      'Select login method:\n1. 已完成代码排查并准备运行测试',
      // Unclosed streaming fenced code blocks (backticks and tildes) containing login/trust prompts
      `Here is the repro output:\n\`\`\`text\n${agyLoginOption1}`,
      `\`\`\`\n${agyLoginOption1}`,
      `~~~\n${agyLoginOption1}`,
      '```text\nDo you trust the contents of this project?\n❯ 1. Yes, I trust this folder',
      // Header outside fence immediately followed by a fenced code block containing options
      'Select login method:\n```text\n> 1. Google OAuth\n  2. Use a Google Cloud project',
      'Select login method:\n~~~\n> 1. Google OAuth\n  2. Use a Google Cloud project',
      'Select login method:\nFor example:\n```text\n> 1. Google OAuth\n  2. Use a Google Cloud project',
      'Do you trust the contents of this project?\n```text\n❯ 1. Yes, I trust this folder\n  2. No, exit',
      'Do you want to proceed?\nExample:\n```\n❯ 1. Yes\n  2. No',
      // Historical login screen superseded by idle input bar, post-login output, or fenced code block end
      `${agyLoginOption1}\n❯\nclaude-opus-4-6 · 90% context left`,
      `${agyLoginOption1}\n│ > Type a message... │`,
      `${agyLoginOption1}\nSuccessfully signed in as dev@example.com`,
      `${agyLoginOption1}\n● Reading packages/daemon/src/pty/promptDetector.ts`,
      `\`\`\`\n${agyLoginOption1}\n\`\`\``,
    ];
    for (const sample of authFalsePositives) {
      expect(
        detectInteractivePromptWaiting(sample),
        `expected auth false positive to be ignored: ${sample}`,
      ).toBeUndefined();
    }

    // Rolling 40-line buffer preserves fence parity across truncation for both unclosed & closed long code blocks
    const longFiller = Array.from({ length: 42 }, (_, idx) => `log line ${idx + 1}`).join('\n');
    const longUnclosedCode = appendRecentPromptText(
      `\`\`\`text\n${longFiller}\n`,
      `${agyLoginOption1}\n`,
    );
    expect(detectInteractivePromptWaiting(longUnclosedCode)).toBeUndefined();
    const afterLongClosedCode = appendRecentPromptText(
      appendRecentPromptText(`\`\`\`text\n${longFiller}\n`, '```\n'),
      `${agyLoginOption1}\n`,
    );
    expect(detectInteractivePromptWaiting(afterLongClosedCode)).toBe(AUTH_DETAIL);

    // Recovery classification: option toggling & browser-waiting lines hold steady; idle bar / output recover
    expect(
      classifyPtyWaitingRecovery(
        '  1. Google OAuth\n> 2. Use a Google Cloud project',
        AUTH_DETAIL,
      ),
    ).toBe('hold');
    expect(
      classifyPtyWaitingRecovery(
        '  1. Corporate SSO\n> 2. Hardware Security Key',
        AUTH_DETAIL,
      ),
    ).toBe('hold');
    expect(
      classifyPtyWaitingRecovery('Opening your browser to sign in...\n', AUTH_DETAIL),
    ).toBe('hold');
    expect(
      classifyPtyWaitingRecovery(
        "If your browser didn't open, visit:\nhttps://accounts.google.com/o/oauth2/v2/auth?client_id=123\n",
        AUTH_DETAIL,
      ),
    ).toBe('hold');
    expect(
      classifyPtyWaitingRecovery('Waiting for authentication...', AUTH_DETAIL),
    ).toBe('hold');
    expect(
      classifyPtyWaitingRecovery(
        'Successfully signed in as dev@example.com\n❯\n',
        AUTH_DETAIL,
      ),
    ).toBe('idle');
    expect(
      classifyPtyWaitingRecovery(
        'Successfully signed in as dev@example.com\nLoading workspace...\n',
        AUTH_DETAIL,
      ),
    ).toBe('working');
  });

  it('transitions CLI login screens to waiting_input with deduplicated alerts across startup/done/OSC paths, holds across arrow navigation, blocks sends, and self-heals cleanly', async () => {
    const dataDir = makeTempDir('24h-auth-wait-');
    const repoDir = initTempGitRepo('24h-auth-wait-repo-');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      silenceIdleMs: 250,
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    const authHarnessScript = `
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      const write = (s) => process.stdout.write(s);
      const renderLogin = (selected) => {
        const line1 = selected === 1 ? '> 1. Google OAuth' : '  1. Google OAuth';
        const line2 = selected === 2 ? '> 2. Use a Google Cloud project' : '  2. Use a Google Cloud project';
        write(
          'Welcome to the Antigravity CLI. You are currently not signed in.\\r\\n' +
          'Select login method:\\r\\n' +
          line1 + '\\r\\n' +
          line2 + '\\r\\n',
        );
      };
      // Boot directly into Antigravity CLI sign-in screen
      renderLogin(1);

      let lineBuf = '';
      process.stdin.on('data', (chunk) => {
        const str = chunk.toString();
        // Arrow Down / Arrow Up differential option redraws (no Enter!)
        if (str === '\\x1b[B') {
          write('\\x1b[3;1H  1. Google OAuth\\x1b[4;1H> 2. Use a Google Cloud project');
          return;
        }
        if (str === '\\x1b[A') {
          write('\\x1b[3;1H> 1. Google OAuth\\x1b[4;1H  2. Use a Google Cloud project');
          return;
        }
        // Single-byte non-Enter triggers so writeInput(\\r) never masks recovery / OSC transitions
        if (str === 'C') {
          write('Successfully signed in as dev@example.com\\r\\n❯\\r\\n');
          return;
        }
        if (str === 'O') {
          write('\\x1b]7501;idle\\x07');
          return;
        }
        if (str === 'L') {
          renderLogin(1);
          return;
        }
        lineBuf += str;
        const parts = lineBuf.split(/[\\r\\n]+/);
        lineBuf = parts.pop() || '';
        for (const cmd of parts) {
          if (cmd === 'OSC_DONE_THEN_LOGIN') {
            write('\\x1b]7501;done\\x07Turn completed\\r\\n');
            setTimeout(() => renderLogin(1), 60);
          } else if (cmd === 'OSC_IDLE_SAME_CHUNK_LOGIN') {
            write(
              '\\x1b]7501;idle\\x07Welcome to the Antigravity CLI. You are currently not signed in.\\r\\n' +
              'Select login method:\\r\\n' +
              '> 1. Google OAuth\\r\\n' +
              '  2. Use a Google Cloud project\\r\\n',
            );
          } else if (cmd === 'PROSE_AUTH_DISCUSSION') {
            write(
              'We investigated why agy printed "not signed in" with Select login method and Google OAuth.\\r\\n' +
              '│ Select login method:\\r\\n' +
              '│ > 1. Google OAuth\\r\\n' +
              '> 1. Google OAuth\\r\\n' +
              '> 2. Use a Google Cloud project\\r\\n' +
              '❯\\r\\n' +
              'PROSE_AUTH_OK\\r\\n',
            );
          }
        }
      });
      setInterval(() => {}, 1000);
    `;

    const ws = daemon.store.createWorkspace({
      name: 'Auth Prompt Lifecycle WS',
      repoPath: repoDir,
      draftWaitMs: 0,
      panes: [
        {
          name: 'Agy Dev',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', authHarnessScript],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });

    const pane = ws.panes[0]!;
    daemon.ptyManager.startPane(ws.id, pane.id);

    // 1. Startup directly into Antigravity sign-in screen -> waiting_input + 1 deduplicated human_input_needed alert
    const bootWaiting = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'waiting_input' && s.statusSource === 'pty_activity',
      3_000,
    );
    expect(bootWaiting.status).toBe('waiting_input');
    expect(bootWaiting.statusDetail).toBe('CLI sign-in / authentication prompt awaiting input');

    const initialAlerts = await waitFor(
      () =>
        daemon.store
          .listAlerts(ws.id, { unacknowledgedOnly: true })
          .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
      (alerts) => alerts.length === 1,
      2_000,
    );
    expect(initialAlerts).toHaveLength(1);
    expect(initialAlerts[0]!.message).toContain('sign-in');

    // 2. Automated send MUST be rejected with PANE_WAITING_INPUT while awaiting sign-in
    const blockedSendRes = await fetch(`${daemon.url}${API_ROUTES.paneSend(ws.id, pane.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'echo should-not-run', respectDraftShield: false }),
    });
    expect(blockedSendRes.status).toBe(200);
    const blockedBody = (await blockedSendRes.json()) as { handoff: HandoffEvent };
    expect(blockedBody.handoff.deliveryStatus).toBe('failed');
    expect(blockedBody.handoff.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    expect(blockedBody.handoff.deliveryError).toContain(
      'CLI sign-in / authentication prompt awaiting input',
    );

    // 3. Arrow-key option toggling (differential redraws) keeps waiting_input steady with NO duplicate alerts
    daemon.ptyManager.writeInput(pane.id, '\x1b[B', true);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 20).cleanLines.join('\n'),
      (text) => text.includes('> 2. Use a Google Cloud project'),
      2_000,
    );
    daemon.ptyManager.writeInput(pane.id, '\x1b[A', true);
    await new Promise((r) => setTimeout(r, 120));
    expect(daemon.ptyManager.getPaneState(pane).status).toBe('waiting_input');
    expect(
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
    ).toHaveLength(1);

    // 4. Completing login WITHOUT Enter (e.g. browser OAuth callback -> idle bar) cleanly self-heals to idle, clears statusDetail & acks alert
    daemon.ptyManager.writeInput(pane.id, 'C', false);
    const afterLogin = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle',
      3_000,
    );
    expect(afterLogin.status).toBe('idle');
    expect(afterLogin.statusDetail).toBeUndefined();
    expect(
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
    ).toHaveLength(0);

    // 5. Normal discussion/quotes mentioning auth/login/OAuth MUST NOT trigger waiting_input or alerts
    daemon.ptyManager.writeInput(pane.id, 'PROSE_AUTH_DISCUSSION\r', false);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('PROSE_AUTH_OK'),
      2_000,
    );
    const afterProse = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle',
      3_000,
    );
    expect(afterProse.status).toBe('idle');
    expect(
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
    ).toHaveLength(0);

    // 6. Dropping to login screen AFTER explicit OSC `done` transitions cleanly to waiting_input + fresh alert
    daemon.ptyManager.writeInput(pane.id, 'OSC_DONE_THEN_LOGIN\r', false);
    const afterDoneLogin = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'waiting_input' && s.statusSource === 'pty_activity',
      3_000,
    );
    expect(afterDoneLogin.statusDetail).toBe('CLI sign-in / authentication prompt awaiting input');
    const secondAlerts = await waitFor(
      () =>
        daemon.store
          .listAlerts(ws.id, { unacknowledgedOnly: true })
          .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
      (alerts) => alerts.length === 1,
      2_000,
    );
    expect(secondAlerts).toHaveLength(1);

    // Explicit OSC `idle` without Enter or detail recovers cleanly, clears stale statusDetail, and acks alert
    daemon.ptyManager.writeInput(pane.id, 'O', false);
    const afterOscIdle = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle' && s.statusSource === 'osc',
      3_000,
    );
    expect(afterOscIdle.statusDetail).toBeUndefined();
    expect(
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
    ).toHaveLength(0);

    // 7. Dropping to login screen AFTER explicit `Stop` hook (`idle`/`hook`) transitions to waiting_input + alert
    const hookToken = daemon.ptyManager.getPaneHookToken(pane.id)!;
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: pane.id,
      hookToken,
      event: 'Stop',
    });
    expect(daemon.ptyManager.getPaneState(pane).statusSource).toBe('hook');
    daemon.ptyManager.writeInput(pane.id, 'L', false);
    const afterHookLogin = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'waiting_input' && s.statusSource === 'pty_activity',
      3_000,
    );
    expect(afterHookLogin.statusDetail).toBe('CLI sign-in / authentication prompt awaiting input');
    expect(
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
    ).toHaveLength(1);
    daemon.ptyManager.writeInput(pane.id, 'C', false);
    await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle',
      3_000,
    );

    // 8. Same-chunk OSC `idle` + login screen ALSO transitions immediately to waiting_input + alert
    daemon.ptyManager.writeInput(pane.id, 'OSC_IDLE_SAME_CHUNK_LOGIN\r', false);
    const sameChunkWaiting = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'waiting_input' && s.statusSource === 'pty_activity',
      3_000,
    );
    expect(sameChunkWaiting.statusDetail).toBe('CLI sign-in / authentication prompt awaiting input');
    expect(
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
    ).toHaveLength(1);
  });

  it('guards streaming fenced code blocks, enforces same-chunk OSC ordering with zero-byte waiting_idle protection, and preserves auth waiting across multi-step Enter browser sign-in', async () => {
    const dataDir = makeTempDir('24h-auth-r1-');
    const repoDir = initTempGitRepo('24h-auth-r1-repo-');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      silenceIdleMs: 220,
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    const r1HarnessScript = `
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      const write = (s) => process.stdout.write(s);
      const loginBlock =
        'Welcome to the Antigravity CLI. You are currently not signed in.\\r\\n' +
        'Select login method:\\r\\n' +
        '> 1. Google OAuth\\r\\n' +
        '  2. Use a Google Cloud project\\r\\n';
      let receivedRaw = '';
      let waitingBrowserEnter = false;
      write('R1_HARNESS_BOOT\\r\\n');

      process.stdin.on('data', (chunk) => {
        const str = chunk.toString();
        receivedRaw += str;
        if (waitingBrowserEnter && (str === '\\r' || str === '\\n')) {
          waitingBrowserEnter = false;
          write('Opening your browser to sign in...\\r\\n');
          return;
        }
        if (str === 'F') {
          // Stream unclosed fenced code block containing exact login screen
          write('Repro output:\\r\\n\`\`\`text\\r\\n' + loginBlock);
          return;
        }
        if (str === 'E') {
          // Close the streamed fenced code block
          write('\`\`\`\\r\\nFENCE_CLOSED_OK\\r\\n');
          return;
        }
        if (str === 'A') {
          // Login screen strictly BEFORE OSC idle in the same chunk -> superseded by OSC idle
          waitingBrowserEnter = false;
          write(loginBlock + '\\x1b]7501;idle\\x07');
          return;
        }
        if (str === 'B') {
          // OSC idle strictly BEFORE new login screen in the same chunk -> direct waiting_input (0 leaked bytes)
          write('\\x1b]7501;idle\\x07' + loginBlock);
          return;
        }
        if (str === 'M') {
          // Multi-step OAuth flow: show login picker and await Enter -> browser open silence
          waitingBrowserEnter = true;
          write(loginBlock);
          return;
        }
        if (str === 'C') {
          // Browser OAuth callback completes -> idle input bar
          write('Successfully signed in as dev@example.com\\r\\n❯\\r\\n');
          return;
        }
        if (str === 'D') {
          write('RECEIVED_CHECK:' + JSON.stringify(receivedRaw) + '\\r\\n');
          return;
        }
        if (str.includes('QUEUED_AFTER_FENCE_OK')) {
          write('DELIVERED_AFTER_FENCE_OK\\r\\n');
        }
      });
      setInterval(() => {}, 1000);
    `;

    const ws = daemon.store.createWorkspace({
      name: 'Auth R1 Guardrails WS',
      repoPath: repoDir,
      draftWaitMs: 0,
      panes: [
        {
          name: 'Auth Guard Pane',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', r1HarnessScript],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });

    const pane = ws.panes[0]!;
    daemon.ptyManager.startPane(ws.id, pane.id);
    const hookToken = daemon.ptyManager.getPaneHookToken(pane.id)!;

    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 20).cleanLines.join('\n'),
      (text) => text.includes('R1_HARNESS_BOOT'),
    );
    await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle',
      3_000,
    );

    // 1. Streaming unclosed fenced code block under `hook working` MUST NOT trigger waiting_input
    //    or interrupt a queued `waiting_idle` handoff.
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: pane.id,
      hookToken,
      event: 'PreToolUse',
    });
    expect(daemon.ptyManager.getPaneState(pane).status).toBe('working');

    const fenceWaitSendRes = await fetch(`${daemon.url}${API_ROUTES.paneSend(ws.id, pane.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'QUEUED_AFTER_FENCE_OK',
        respectDraftShield: false,
        waitForIdle: true,
      }),
    });
    expect(fenceWaitSendRes.status).toBe(200);
    const { handoff: fenceQueuedHandoff } = (await fenceWaitSendRes.json()) as {
      handoff: HandoffEvent;
    };
    expect(fenceQueuedHandoff.deliveryStatus).toBe('waiting_idle');

    // Stream unclosed fenced login block
    daemon.ptyManager.writeInput(pane.id, 'F', false);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('2. Use a Google Cloud project'),
      2_000,
    );
    expect(daemon.ptyManager.getPaneState(pane).status).toBe('working');
    expect(
      daemon.store.listAlerts(ws.id).filter((a) => a.kind === 'human_input_needed'),
    ).toHaveLength(0);
    expect(daemon.store.getHandoff(fenceQueuedHandoff.id)?.deliveryStatus).toBe('waiting_idle');

    // Close fence, then Stop hook releases waiting_idle handoff cleanly
    daemon.ptyManager.writeInput(pane.id, 'E', false);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('FENCE_CLOSED_OK'),
      2_000,
    );
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: pane.id,
      hookToken,
      event: 'Stop',
    });
    const deliveredAfterFence = await waitFor(
      () => daemon.store.getHandoff(fenceQueuedHandoff.id),
      (h) => h?.deliveryStatus === 'delivered',
      3_000,
    );
    expect(deliveredAfterFence?.deliveryStatus).toBe('delivered');
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('DELIVERED_AFTER_FENCE_OK'),
      2_000,
    );

    // 2. Same-chunk OSC ordering — Direction A: while actively waiting on a login screen,
    //    receiving old login screen strictly BEFORE OSC idle in the same chunk MUST treat
    //    the login screen as superseded, clear statusDetail, and acknowledge the alert.
    daemon.ptyManager.writeInput(pane.id, 'M', false);
    await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'waiting_input' && s.statusSource === 'pty_activity',
      3_000,
    );
    await waitFor(
      () =>
        daemon.store
          .listAlerts(ws.id, { unacknowledgedOnly: true })
          .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
      (alerts) => alerts.length === 1,
      2_000,
    );
    daemon.ptyManager.writeInput(pane.id, 'A', false);
    const afterLoginThenOsc = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle' && s.statusSource === 'osc',
      3_000,
    );
    expect(afterLoginThenOsc.status).toBe('idle');
    expect(afterLoginThenOsc.statusDetail).toBeUndefined();
    expect(
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
    ).toHaveLength(0);

    // 3. Same-chunk OSC ordering — Direction B: OSC idle BEFORE login screen while a `waiting_idle`
    //    handoff is queued -> transitions directly to waiting_input with ZERO leaked PTY bytes and
    //    deduplicates alerts across repeated same-chunk redraws without ack/re-create churn.
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: pane.id,
      hookToken,
      event: 'PreToolUse',
    });
    const zeroByteRes = await fetch(`${daemon.url}${API_ROUTES.paneSend(ws.id, pane.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'ZERO_BYTE_LEAK_GUARD_SENTINEL',
        respectDraftShield: false,
        waitForIdle: true,
      }),
    });
    expect(zeroByteRes.status).toBe(200);
    const { handoff: zeroByteHandoff } = (await zeroByteRes.json()) as {
      handoff: HandoffEvent;
    };
    expect(zeroByteHandoff.deliveryStatus).toBe('waiting_idle');

    daemon.ptyManager.writeInput(pane.id, 'B', false);
    const failedZeroByte = await waitFor(
      () => daemon.store.getHandoff(zeroByteHandoff.id),
      (h) => h?.deliveryStatus === 'failed',
      3_000,
    );
    expect(failedZeroByte?.deliveryStatus).toBe('failed');
    expect(failedZeroByte?.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    expect(daemon.ptyManager.getPaneState(pane).status).toBe('waiting_input');

    const firstOscLoginAlerts = await waitFor(
      () =>
        daemon.store
          .listAlerts(ws.id, { unacknowledgedOnly: true })
          .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
      (alerts) => alerts.length === 1,
      2_000,
    );
    const firstAlertId = firstOscLoginAlerts[0]!.id;
    const totalAlertsBeforeRedraw = daemon.store
      .listAlerts(ws.id)
      .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id).length;

    // Repeated same-chunk OSC idle + login screen redraws MUST keep the exact same alert ID (0 churn)
    daemon.ptyManager.writeInput(pane.id, 'B', false);
    daemon.ptyManager.writeInput(pane.id, 'B', false);
    await new Promise((r) => setTimeout(r, 150));
    const alertsAfterRedraw = daemon.store
      .listAlerts(ws.id, { unacknowledgedOnly: true })
      .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id);
    expect(alertsAfterRedraw).toHaveLength(1);
    expect(alertsAfterRedraw[0]!.id).toBe(firstAlertId);
    expect(
      daemon.store
        .listAlerts(ws.id)
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
    ).toHaveLength(totalAlertsBeforeRedraw);

    // Verify 0 bytes of ZERO_BYTE_LEAK_GUARD_SENTINEL ever reached PTY stdin
    daemon.ptyManager.writeInput(pane.id, 'D', false);
    const stdinDump = await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 40).cleanLines.join('\n'),
      (text) => text.includes('RECEIVED_CHECK:'),
      2_000,
    );
    expect(stdinDump).not.toContain('ZERO_BYTE_LEAK_GUARD_SENTINEL');

    // Recover cleanly via login completion before testing multi-step Enter flow
    daemon.ptyManager.writeInput(pane.id, 'C', false);
    await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle',
      3_000,
    );

    // 4. Multi-step auth Enter flow: press Enter on Google OAuth -> CLI prints
    //    `Opening your browser to sign in...` and stays silent well past `silenceIdleMs` (220ms).
    //    Pane MUST stay waiting_input with the active alert and keep blocking automated handoffs
    //    until login actually completes.
    daemon.ptyManager.writeInput(pane.id, 'M', false);
    await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'waiting_input' && s.statusSource === 'pty_activity',
      3_000,
    );
    const multiStepAlerts = await waitFor(
      () =>
        daemon.store
          .listAlerts(ws.id, { unacknowledgedOnly: true })
          .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
      (alerts) => alerts.length === 1,
      2_000,
    );
    const multiStepAlertId = multiStepAlerts[0]!.id;

    // Human presses Enter to select Google OAuth
    daemon.ptyManager.writeInput(pane.id, '\r', true);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('Opening your browser to sign in...'),
      2_000,
    );

    // Wait > 2.5x silenceIdleMs (600ms > 220ms) while browser OAuth is still in progress
    await new Promise((r) => setTimeout(r, 600));
    const duringBrowserWait = daemon.ptyManager.getPaneState(pane);
    expect(duringBrowserWait.status).toBe('waiting_input');
    expect(duringBrowserWait.statusDetail).toBe(
      'CLI sign-in / authentication prompt awaiting input',
    );
    const stillActiveAlerts = daemon.store
      .listAlerts(ws.id, { unacknowledgedOnly: true })
      .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id);
    expect(stillActiveAlerts).toHaveLength(1);
    expect(stillActiveAlerts[0]!.id).toBe(multiStepAlertId);

    // Automated send while browser OAuth is still open MUST remain blocked
    const blockedDuringBrowser = await fetch(`${daemon.url}${API_ROUTES.paneSend(ws.id, pane.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'SHOULD_STAY_BLOCKED_DURING_BROWSER_OAUTH',
        respectDraftShield: false,
      }),
    });
    const blockedDuringBody = (await blockedDuringBrowser.json()) as { handoff: HandoffEvent };
    expect(blockedDuringBody.handoff.deliveryStatus).toBe('failed');
    expect(blockedDuringBody.handoff.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);

    // Once browser OAuth completes and idle prompt appears, pane cleanly self-heals & acks alert
    daemon.ptyManager.writeInput(pane.id, 'C', false);
    const healedAfterBrowser = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle',
      3_000,
    );
    expect(healedAfterBrowser.status).toBe('idle');
    expect(healedAfterBrowser.statusDetail).toBeUndefined();
    expect(
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
    ).toHaveLength(0);
  });

  it('coalesces split cross-chunk OSC idle/done + login prompts without leaking bytes or churning alerts, and buffers split auth continuations and GCP project ID human echo', async () => {
    const dataDir = makeTempDir('24h-auth-r2-');
    const repoDir = initTempGitRepo('24h-auth-r2-repo-');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      silenceIdleMs: 220,
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    const r2HarnessScript = `
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      const write = (s) => process.stdout.write(s);
      let gcpInputMode = false;
      let gcpBuf = '';
      let receivedRaw = '';
      write('R2_HARNESS_BOOT\\r\\n');

      process.stdin.on('data', (chunk) => {
        const str = chunk.toString();
        receivedRaw += str;
        if (gcpInputMode) {
          if (str.includes('\\r') || str.includes('\\n')) {
            const pre = str.split(/[\\r\\n]/, 1)[0] || '';
            if (pre) {
              gcpBuf += pre;
              write(pre);
            }
            gcpInputMode = false;
            // Echo submitted input line cleanly without completing auth yet
            write('\\r\\n' + gcpBuf + '\\r\\n');
            return;
          }
          gcpBuf += str;
          write(str);
          return;
        }
        if (str === '1') {
          // Deterministic 3-chunk split: OSC idle -> header -> options (12ms apart)
          write('\\x1b]7501;idle\\x07');
          setTimeout(() => {
            write('Welcome to the Antigravity CLI. You are currently not signed in.\\r\\nSelect login method:\\r\\n');
          }, 12);
          setTimeout(() => {
            write('> 1. Google OAuth\\r\\n  2. Use a Google Cloud project\\r\\n');
          }, 24);
          return;
        }
        if (str === '2') {
          // Deterministic 2-chunk split while already waiting: OSC idle + header -> options (12ms apart)
          write('\\x1b]7501;idle\\x07Welcome to the Antigravity CLI. You are currently not signed in.\\r\\nSelect login method:\\r\\n');
          setTimeout(() => {
            write('> 1. Google OAuth\\r\\n  2. Use a Google Cloud project\\r\\n');
          }, 12);
          return;
        }
        if (str === '3') {
          // Split browser-waiting continuation: 'Opening your ' -> 20ms -> 'browser to sign in...\\r\\n'
          write('Opening your ');
          setTimeout(() => {
            write('browser to sign in...\\r\\n');
          }, 20);
          return;
        }
        if (str === '4') {
          // GCP project ID input prompt with interactive echo
          gcpInputMode = true;
          gcpBuf = '';
          write('Enter your Google Cloud project ID: ');
          return;
        }
        if (str === '5') {
          // Auth succeeds and displays bare idle prompt WITHOUT trailing newline
          write('Authenticated with Google Cloud project ' + gcpBuf + '\\r\\n❯ ');
          return;
        }
        if (str === '6') {
          // Genuine OSC done with NO login prompt following -> coalesces cleanly and delivers queued handoff
          write('\\x1b]7501;done\\x07Turn completed cleanly\\r\\n');
          return;
        }
        if (str === 'D') {
          write('R2_STDIN_DUMP:' + JSON.stringify(receivedRaw) + '\\r\\n');
          return;
        }
        if (str.includes('DELIVER_AFTER_OSC_DONE_OK')) {
          write('OSC_DONE_HANDOFF_RECEIVED\\r\\n');
        }
      });
      setInterval(() => {}, 1000);
    `;

    const ws = daemon.store.createWorkspace({
      name: 'Auth R2 Split-Chunk & Echo WS',
      repoPath: repoDir,
      draftWaitMs: 0,
      panes: [
        {
          name: 'Auth R2 Pane',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', r2HarnessScript],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });

    const pane = ws.panes[0]!;
    daemon.ptyManager.startPane(ws.id, pane.id);
    const hookToken = daemon.ptyManager.getPaneHookToken(pane.id)!;

    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 20).cleanLines.join('\n'),
      (text) => text.includes('R2_HARNESS_BOOT'),
    );
    await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle',
      3_000,
    );

    // 1. Deterministic 3-chunk split (Chunk 1: OSC idle alone, Chunk 2: header, Chunk 3: options)
    //    while a `waiting_idle` handoff is queued -> lands directly in waiting_input with 0 leaked bytes!
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: pane.id,
      hookToken,
      event: 'PreToolUse',
    });
    const splitQueueRes = await fetch(`${daemon.url}${API_ROUTES.paneSend(ws.id, pane.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'SPLIT_OSC_ZERO_BYTE_SENTINEL',
        respectDraftShield: false,
        waitForIdle: true,
      }),
    });
    const { handoff: splitQueuedHandoff } = (await splitQueueRes.json()) as {
      handoff: HandoffEvent;
    };
    expect(splitQueuedHandoff.deliveryStatus).toBe('waiting_idle');

    daemon.ptyManager.writeInput(pane.id, '1', false);
    const failedSplit = await waitFor(
      () => daemon.store.getHandoff(splitQueuedHandoff.id),
      (h) => h?.deliveryStatus === 'failed',
      3_000,
    );
    expect(failedSplit?.deliveryStatus).toBe('failed');
    expect(failedSplit?.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    expect(daemon.ptyManager.getPaneState(pane).status).toBe('waiting_input');

    const splitAlerts = await waitFor(
      () =>
        daemon.store
          .listAlerts(ws.id, { unacknowledgedOnly: true })
          .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
      (alerts) => alerts.length === 1,
      2_000,
    );
    const stableAlertId = splitAlerts[0]!.id;

    // 2. Deterministic 2-chunk split redraw (Chunk 1: OSC idle + header, Chunk 2: options)
    //    while already waiting_input -> keeps exact same alert.id with 0 churn!
    daemon.ptyManager.writeInput(pane.id, '2', false);
    await new Promise((r) => setTimeout(r, 140));
    expect(daemon.ptyManager.getPaneState(pane).status).toBe('waiting_input');
    const alertsAfterSplitRedraw = daemon.store
      .listAlerts(ws.id, { unacknowledgedOnly: true })
      .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id);
    expect(alertsAfterSplitRedraw).toHaveLength(1);
    expect(alertsAfterSplitRedraw[0]!.id).toBe(stableAlertId);

    // 3. Split browser-waiting continuation (`Opening your ` + `browser to sign in...\r\n`)
    //    MUST NOT unlock to working/idle even past silenceIdleMs!
    daemon.ptyManager.writeInput(pane.id, '3', false);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('browser to sign in...'),
      2_000,
    );
    await new Promise((r) => setTimeout(r, 450));
    expect(daemon.ptyManager.getPaneState(pane).status).toBe('waiting_input');
    expect(
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id)[0]?.id,
    ).toBe(stableAlertId);

    // 4. GCP project ID input prompt + human typing echo (`example-project`) + Enter echo
    //    MUST stay waiting_input and continue blocking automated sends until auth completes!
    daemon.ptyManager.writeInput(pane.id, '4', false);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('Enter your Google Cloud project ID:'),
      2_000,
    );
    daemon.ptyManager.writeInput(pane.id, 'example-', true);
    await new Promise((r) => setTimeout(r, 50));
    daemon.ptyManager.writeInput(pane.id, 'project', true);
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 30).cleanLines.join('\n'),
      (text) => text.includes('example-project'),
      2_000,
    );
    expect(daemon.ptyManager.getPaneState(pane).status).toBe('waiting_input');

    // Pressing Enter to submit project ID echoes the submitted line; MUST stay waiting_input
    daemon.ptyManager.writeInput(pane.id, '\r', true);
    await new Promise((r) => setTimeout(r, 350));
    expect(daemon.ptyManager.getPaneState(pane).status).toBe('waiting_input');

    // Automated send while waiting for GCP auth result MUST remain blocked with PANE_WAITING_INPUT
    const blockedGcpSend = await fetch(`${daemon.url}${API_ROUTES.paneSend(ws.id, pane.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'BLOCKED_DURING_GCP_PROJECT_AUTH',
        respectDraftShield: false,
      }),
    });
    const blockedGcpBody = (await blockedGcpSend.json()) as { handoff: HandoffEvent };
    expect(blockedGcpBody.handoff.deliveryStatus).toBe('failed');
    expect(blockedGcpBody.handoff.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);

    // 5. Completing GCP auth with bare `❯ ` (no trailing newline) cleanly self-heals to idle & acks alert
    daemon.ptyManager.writeInput(pane.id, '5', false);
    const healedGcp = await waitFor(
      () => daemon.ptyManager.getPaneState(pane),
      (s) => s.status === 'idle',
      3_000,
    );
    expect(healedGcp.status).toBe('idle');
    expect(healedGcp.statusDetail).toBeUndefined();
    expect(
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed' && a.paneId === pane.id),
    ).toHaveLength(0);

    // Verify 0 bytes of SPLIT_OSC_ZERO_BYTE_SENTINEL or BLOCKED_DURING_GCP_PROJECT_AUTH ever reached PTY stdin
    daemon.ptyManager.writeInput(pane.id, 'D', false);
    const r2Dump = await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 40).cleanLines.join('\n'),
      (text) => text.includes('R2_STDIN_DUMP:'),
      2_000,
    );
    expect(r2Dump).not.toContain('SPLIT_OSC_ZERO_BYTE_SENTINEL');
    expect(r2Dump).not.toContain('BLOCKED_DURING_GCP_PROJECT_AUTH');

    // 6. Genuine OSC `done` with queued `waiting_idle` (and no trailing login prompt) commits after
    //    the short coalesce window and delivers the queued handoff cleanly!
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: pane.id,
      hookToken,
      event: 'PreToolUse',
    });
    const genuineDoneRes = await fetch(`${daemon.url}${API_ROUTES.paneSend(ws.id, pane.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'DELIVER_AFTER_OSC_DONE_OK',
        respectDraftShield: false,
        waitForIdle: true,
      }),
    });
    const { handoff: genuineDoneHandoff } = (await genuineDoneRes.json()) as {
      handoff: HandoffEvent;
    };
    expect(genuineDoneHandoff.deliveryStatus).toBe('waiting_idle');

    daemon.ptyManager.writeInput(pane.id, '6', false);
    const deliveredAfterOscDone = await waitFor(
      () => daemon.store.getHandoff(genuineDoneHandoff.id),
      (h) => h?.deliveryStatus === 'delivered',
      3_000,
    );
    expect(deliveredAfterOscDone?.deliveryStatus).toBe('delivered');
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 40).cleanLines.join('\n'),
      (text) => text.includes('OSC_DONE_HANDOFF_RECEIVED'),
      2_000,
    );
  });
});
