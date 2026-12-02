import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  API_ROUTES,
  BRACKETED_PASTE,
  PANE_WAITING_INPUT_ERROR_CODE,
  type PaneConfig,
  type WsServerEvent,
} from '@24hours/shared';
import {
  CliScanner,
  DaemonStore,
  MAX_DEGRADED_POINTER_BYTES,
  PtyManager,
  buildDegradedHandoffPointerPrompt,
  formatAutomatedPtyPayload,
  isSubstantiveNonEchoOutput,
  openDaemonDatabase,
  persistHandoffFallbackFile,
  resolveHandoffFallbackFilePath,
  splitAutomatedPtyPayload,
  startDaemonServer,
  type DaemonServerHandle,
} from '../src/index.js';
import {
  computePromptSubmitDelayMs,
  type AutomatedSendUpdate,
  type DeliveryFallbackRetryInfo,
  type DeliveryUnacknowledgedInfo,
} from '../src/ptyManager.js';

const handles: DaemonServerHandle[] = [];
const sockets: WebSocket[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(): string {
  const repoDir = makeTempDir('24h-rel-repo-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@24hours.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', '24hours Test'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# Reliability Test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  return repoDir;
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 3_000,
  intervalMs = 20,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T = await check();
  while (!predicate(last) && Date.now() < deadline) {
    await delay(intervalMs);
    last = await check();
  }
  return last;
}

afterEach(async () => {
  vi.useRealTimers();
  while (sockets.length > 0) {
    const ws = sockets.pop()!;
    try {
      ws.close();
    } catch {
      // ignore
    }
  }
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMockPtyFixture(options?: {
  adapterId?: PaneConfig['adapterId'];
  draftWaitMs?: number;
  automatedWriteChunkBytes?: number;
  automatedWriteChunkDelayMs?: number;
  deliveryVerifyMs?: number;
  onDeliveryFallbackRetry?: (info: DeliveryFallbackRetryInfo) => void;
  onDeliveryUnacknowledged?: (info: DeliveryUnacknowledgedInfo) => void;
}) {
  const dataDir = makeTempDir('24h-rel-pty-');
  const db = openDaemonDatabase(':memory:');
  const store = new DaemonStore(db);
  const ptyManager = new PtyManager({
    store,
    scanner: new CliScanner(),
    dataDir,
    daemonUrl: 'http://127.0.0.1:24042',
    automatedWriteChunkBytes: options?.automatedWriteChunkBytes,
    automatedWriteChunkDelayMs: options?.automatedWriteChunkDelayMs,
    deliveryVerifyMs: options?.deliveryVerifyMs,
    callbacks: {
      onDeliveryFallbackRetry: options?.onDeliveryFallbackRetry,
      onDeliveryUnacknowledged: options?.onDeliveryUnacknowledged,
    },
  });

  const workspace = store.createWorkspace({
    name: 'Reliability WS',
    repoPath: join(dataDir, 'repo'),
    draftWaitMs: options?.draftWaitMs ?? 1_000,
    worktreeEnabled: false,
    panes: [
      {
        name: 'AgyDev',
        role: 'dev',
        adapterId: options?.adapterId ?? 'agy',
        permissionScope: 'workspace-write',
        autoRestart: false,
        persistent: false,
        order: 0,
      },
    ],
  });
  const pane = workspace.panes[0]!;
  ptyManager.getPaneState(pane);
  const session = ptyManager['sessions'].get(pane.id)!;
  const writes: string[] = [];
  const write = vi.fn<(input: string) => void>((input) => {
    writes.push(input);
  });
  const proc: Pick<NonNullable<typeof session.ptyProcess>, 'pid' | 'write' | 'kill'> = {
    pid: process.pid,
    write,
    kill: vi.fn(),
  };
  session.ptyProcess = proc as NonNullable<typeof session.ptyProcess>;
  session.state.pid = proc.pid;
  // Enable DEC mode 2004 Bracketed Paste + start in OSC idle (mirroring real agy TUI)
  session.bracketedPaste.feed(BRACKETED_PASTE.ENABLE);
  ptyManager.reportStatus(workspace.id, pane.id, 'idle', 'osc');

  function emitOutput(rawChunk: string) {
    ptyManager['handlePtyOutput'](session, rawChunk);
  }

  return {
    dataDir,
    db,
    store,
    ptyManager,
    workspace,
    pane,
    session,
    writes,
    write,
    emitOutput,
    close() {
      ptyManager.stopAll();
      db.close();
    },
  };
}

describe('Task #43: PTY automated delivery chunking, FIFO serialization & silent-drop self-healing', () => {
  it('splits large/multiline payloads into byte-bounded chunks without tearing bracketed paste markers, CRLF, or UTF-8/emoji', () => {
    // Craft payload with CJK (3-byte), emoji surrogate pairs (4-byte), and CRLF right across boundaries
    const body = `${'中文测试🚀'.repeat(40)}\r\n${'line-with-utf8-é-🔥\n'.repeat(30)}`;
    const wrapped = formatAutomatedPtyPayload(body, true);
    expect(wrapped.startsWith(BRACKETED_PASTE.START)).toBe(true);
    expect(wrapped.endsWith(BRACKETED_PASTE.END)).toBe(true);

    for (const maxBytes of [256, 300, 384, 512]) {
      const chunks = splitAutomatedPtyPayload(wrapped, maxBytes);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.join('')).toBe(wrapped);

      for (const chunk of chunks) {
        expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(maxBytes);
        // Never emit a torn surrogate pair (valid UTF-8 round-trip)
        expect(Buffer.from(chunk, 'utf8').toString('utf8')).toBe(chunk);
        // Never tear ESC[200~ or ESC[201~ across chunk boundaries
        expect(chunk).not.toMatch(/\x1b(?:\[(?:2(?:0(?:0|1)?)?)?)?$/);
        expect(chunk).not.toMatch(/^(?:\[)?20[01]~/);
      }

      expect(chunks[0]!.startsWith(BRACKETED_PASTE.START)).toBe(true);
      expect(chunks[chunks.length - 1]!.endsWith(BRACKETED_PASTE.END)).toBe(true);
    }

    // CRLF atomic check on unbracketed text
    const crlfText = `${'a'.repeat(255)}\r\n${'b'.repeat(260)}`;
    const crlfChunks = splitAutomatedPtyPayload(crlfText, 256);
    expect(crlfChunks.join('')).toBe(crlfText);
    expect(crlfChunks[0]!.endsWith('\r')).toBe(false);
    expect(crlfChunks[1]!.startsWith('\n')).toBe(false);
  });

  it('relaxes agy paste settle minimum and upper cap while preserving other adapters', () => {
    const agyOpts = { adapterId: 'agy', baseDelayMs: 60, bracketedPasteEnabled: true };
    expect(computePromptSubmitDelayMs({ ...agyOpts, text: 'short single line' })).toBe(60);
    expect(computePromptSubmitDelayMs({ ...agyOpts, text: 'line1\nline2' })).toBeGreaterThanOrEqual(220);
    expect(
      computePromptSubmitDelayMs({ ...agyOpts, text: `${'x'.repeat(200)}\n`.repeat(100) }),
    ).toBe(900);

    // Other adapters retain their 500ms cap
    expect(
      computePromptSubmitDelayMs({
        adapterId: 'codex',
        baseDelayMs: 60,
        text: `${'x'.repeat(200)}\n`.repeat(60),
        bracketedPasteEnabled: true,
      }),
    ).toBe(500);
  });

  it('persists fallback handoff safely inside <dataDir>/handoffs and builds <=300B single-line pointer prompts', () => {
    const dataDir = makeTempDir('24h-fallback-path-');
    const safePath = resolveHandoffFallbackFilePath(dataDir, '../../etc/passwd?bad\nname');
    const handoffsDir = resolve(dataDir, 'handoffs');
    expect(safePath.startsWith(`${handoffsDir}${sep}`)).toBe(true);
    expect(safePath.endsWith('.md')).toBe(true);
    expect(safePath).not.toContain('..');

    const fullMsg = 'Line 1: 完整任务说明\nLine 2: 详细步骤\nLine 3: 验收标准';
    const persistedPath = persistHandoffFallbackFile(dataDir, 'hof_abc123', fullMsg);
    expect(persistedPath).toBe(join(handoffsDir, 'hof_abc123.md'));
    expect(readFileSync(persistedPath, 'utf8')).toBe(fullMsg);

    // Normal and ultra-long paths both stay single-line and <= 300 UTF-8 bytes
    for (const candidatePath of [
      persistedPath,
      join(handoffsDir, `${'very-long-segment-'.repeat(20)}hof_long.md`),
    ]) {
      const pointer = buildDegradedHandoffPointerPrompt({
        handoffId: 'hof_abc123\ninjected',
        taskId: 'task_123\r\n',
        filePath: candidatePath,
      });
      expect(pointer).not.toMatch(/[\r\n]/);
      expect(Buffer.byteLength(pointer, 'utf8')).toBeLessThanOrEqual(MAX_DEGRADED_POINTER_BYTES);
      expect(pointer.length).toBeGreaterThan(0);
    }
  });

  it('distinguishes paste echoes / border redraws / clocks from substantive non-echo agent output', () => {
    const submitted = '[Task: task_43]\nFix PTY chunked delivery reliability\nVerify with unit tests';
    expect(isSubstantiveNonEchoOutput('❯', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('╭──────────────╮\n│ > │\n╰──────────────╯', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('15:32:08', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('│ [Task: task_43] │\n│ Fix PTY chunked delivery reliability │', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('❯ [Task: task_43] Fix PTY chunked...', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('Fix PTY chunked\ndelivery reliability', submitted)).toBe(false);

    // Real agent responses cancel verification immediately
    expect(isSubstantiveNonEchoOutput('● Reading packages/daemon/src/ptyManager.ts', submitted)).toBe(true);
    expect(isSubstantiveNonEchoOutput('Thinking...', submitted)).toBe(true);
    expect(isSubstantiveNonEchoOutput('[Task: task_43]\n好的，我开始排查 ptyManager.ts', submitted)).toBe(true);
  });

  it('writes large multiline agy payloads in <=384B yielded chunks and preserves strict FIFO across concurrent sends', () => {
    vi.useFakeTimers();
    const fx = createMockPtyFixture({
      adapterId: 'agy',
      automatedWriteChunkDelayMs: 5,
      deliveryVerifyMs: 0, // isolate chunking & FIFO behavior
    });
    try {
      const msg1 = `FIRST_MSG\n${'中文A'.repeat(240)}\nFIRST_END`;
      const msg2 = `SECOND_MSG\n${'B🚀'.repeat(220)}\nSECOND_END`;
      const msg3 = 'THIRD_SHORT_MSG';

      const r1 = fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_fifo_1',
        text: msg1,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      const r2 = fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_fifo_2',
        text: msg2,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      const r3 = fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_fifo_3',
        text: msg3,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });

      expect(r1.deliveryStatus).toBe('delivered');
      expect(r2.deliveryStatus).toBe('queued');
      expect(r3.deliveryStatus).toBe('queued');
      // Only chunk 0 of msg1 written synchronously
      expect(fx.writes).toHaveLength(1);
      expect(Buffer.byteLength(fx.writes[0]!, 'utf8')).toBeLessThanOrEqual(384);
      expect(fx.ptyManager.hasPendingAutomatedDeliveries(fx.pane.id)).toBe(true);

      // Advance past all chunks + agy paste settle delays for all 3 deliveries
      vi.advanceTimersByTime(3_000);
      expect(fx.ptyManager.hasPendingAutomatedDeliveries(fx.pane.id)).toBe(false);

      // Verify zero interleaving: msg1 chunks -> \r -> msg2 chunks -> \r -> msg3 -> \r
      const enterIndices = fx.writes.reduce<number[]>((acc, w, idx) => {
        if (w === '\r') acc.push(idx);
        return acc;
      }, []);
      expect(enterIndices).toHaveLength(3);

      const seg1 = fx.writes.slice(0, enterIndices[0]!);
      const seg2 = fx.writes.slice(enterIndices[0]! + 1, enterIndices[1]!);
      const seg3 = fx.writes.slice(enterIndices[1]! + 1, enterIndices[2]!);

      expect(seg1.length).toBeGreaterThan(2);
      expect(seg2.length).toBeGreaterThan(2);
      expect(seg3).toEqual([msg3]);

      for (const chunk of [...seg1, ...seg2]) {
        expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(384);
      }

      expect(seg1.join('')).toBe(formatAutomatedPtyPayload(msg1, true));
      expect(seg2.join('')).toBe(formatAutomatedPtyPayload(msg2, true));
    } finally {
      fx.close();
    }
  });

  it('aborts remaining unwritten chunks and Enter immediately on waiting_input, Draft Shield human typing, or pane stop', () => {
    vi.useFakeTimers();

    // Case A: waiting_input mid-chunk
    const fxBlocked = createMockPtyFixture({
      adapterId: 'agy',
      automatedWriteChunkBytes: 256,
      automatedWriteChunkDelayMs: 10,
      deliveryVerifyMs: 0,
    });
    try {
      const updates: AutomatedSendUpdate[] = [];
      const longText = `BLOCK_START\n${'X'.repeat(1_600)}\nBLOCK_END`;
      fxBlocked.ptyManager.sendAutomatedMessage({
        workspaceId: fxBlocked.workspace.id,
        paneId: fxBlocked.pane.id,
        handoffId: 'hof_block_mid',
        text: longText,
        respectDraftShield: false,
        onUpdate: (u) => updates.push(u),
      });
      // Advance 1 chunk tick -> 2 chunks written out of ~7
      vi.advanceTimersByTime(10);
      expect(fxBlocked.writes).toHaveLength(2);

      fxBlocked.ptyManager.reportStatus(fxBlocked.workspace.id, fxBlocked.pane.id, 'waiting_input', 'hook', 'Approve?');
      const countAtBlock = fxBlocked.writes.length;
      vi.advanceTimersByTime(2_000);
      expect(fxBlocked.writes).toHaveLength(countAtBlock);
      expect(fxBlocked.writes).not.toContain('\r');
      expect(updates[updates.length - 1]?.deliveryStatus).toBe('failed');
      expect(updates[updates.length - 1]?.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    } finally {
      fxBlocked.close();
    }

    // Case B: human typing activates Draft Shield mid-chunk -> zero further automated writes
    const fxDraft = createMockPtyFixture({
      adapterId: 'agy',
      draftWaitMs: 5_000,
      automatedWriteChunkBytes: 256,
      automatedWriteChunkDelayMs: 10,
      deliveryVerifyMs: 0,
    });
    try {
      const updates: AutomatedSendUpdate[] = [];
      const queuedUpdates: AutomatedSendUpdate[] = [];
      fxDraft.ptyManager.sendAutomatedMessage({
        workspaceId: fxDraft.workspace.id,
        paneId: fxDraft.pane.id,
        handoffId: 'hof_draft_mid',
        text: `DRAFT_START\n${'Y'.repeat(1_400)}\nDRAFT_END`,
        respectDraftShield: true,
        onUpdate: (u) => updates.push(u),
      });
      fxDraft.ptyManager.sendAutomatedMessage({
        workspaceId: fxDraft.workspace.id,
        paneId: fxDraft.pane.id,
        handoffId: 'hof_draft_next',
        text: 'NEXT_AFTER_DRAFT',
        respectDraftShield: true,
        onUpdate: (u) => queuedUpdates.push(u),
      });

      vi.advanceTimersByTime(10);
      expect(fxDraft.writes).toHaveLength(2);

      // Human types into pane -> aborts remaining chunks & Enter immediately; queued item waits for Draft Shield
      fxDraft.ptyManager.writeInput(fxDraft.pane.id, 'h', true);
      expect(fxDraft.writes).toHaveLength(3); // 2 automated chunks + 'h'
      vi.advanceTimersByTime(1_000);
      expect(fxDraft.writes).toHaveLength(3); // zero unwritten chunks, zero '\r', zero 'NEXT_AFTER_DRAFT'
      expect(updates[updates.length - 1]?.deliveryStatus).toBe('cancelled');
      expect(queuedUpdates[queuedUpdates.length - 1]?.deliveryStatus).toBe('waiting_draft_shield');
    } finally {
      fxDraft.close();
    }
  });

  it('triggers exactly ONE <=300B single-line degraded fallback when silent drop occurs (ignoring echo/clock), and stops once woken', () => {
    vi.useFakeTimers();
    const retries: DeliveryFallbackRetryInfo[] = [];
    const unacks: DeliveryUnacknowledgedInfo[] = [];
    const fx = createMockPtyFixture({
      adapterId: 'agy',
      automatedWriteChunkBytes: 384,
      automatedWriteChunkDelayMs: 4,
      deliveryVerifyMs: 200,
      onDeliveryFallbackRetry: (info) => retries.push(info),
      onDeliveryUnacknowledged: (info) => unacks.push(info),
    });
    try {
      const updates: AutomatedSendUpdate[] = [];
      const originalMsg = `[Task: task_43]\n${'执行详细步骤说明。'.repeat(60)}\nEND_OF_HANDOFF`;
      fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_silent_drop_1',
        taskId: 'task_43',
        text: originalMsg,
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => updates.push(u),
      });

      // Advance just past all chunks + agy paste settle delay (~20ms chunks + ~265ms settle), still inside 200ms verify window
      vi.advanceTimersByTime(320);
      const writesAfterPrimary = fx.writes.length;
      expect(fx.writes[writesAfterPrimary - 1]).toBe('\r');
      expect(retries).toHaveLength(0);

      // Simulate TUI echoing pasted text + clock tick + prompt redraw without actually waking up
      fx.emitOutput('│ [Task: task_43] │\n');
      fx.emitOutput('15:31:02\n');
      fx.emitOutput('❯ \n');

      // Expire the 200ms post-submit verification window -> triggers single degraded fallback
      vi.advanceTimersByTime(220);
      expect(retries).toHaveLength(1);
      const retry = retries[0]!;
      expect(retry.handoffId).toBe('hof_silent_drop_1');
      expect(retry.fallbackPath).toBe(join(resolve(fx.dataDir), 'handoffs', 'hof_silent_drop_1.md'));
      expect(existsSync(retry.fallbackPath)).toBe(true);
      expect(readFileSync(retry.fallbackPath, 'utf8')).toBe(originalMsg);
      expect(retry.pointerPrompt).not.toMatch(/[\r\n]/);
      expect(Buffer.byteLength(retry.pointerPrompt, 'utf8')).toBeLessThanOrEqual(MAX_DEGRADED_POINTER_BYTES);
      expect(retry.pointerPrompt).toContain(retry.fallbackPath);

      // Pointer prompt was written without Bracketed Paste markers, followed by \r
      vi.advanceTimersByTime(80);
      const fallbackWrites = fx.writes.slice(writesAfterPrimary);
      expect(fallbackWrites).toEqual([retry.pointerPrompt, '\r']);
      expect(retry.pointerPrompt).not.toContain(BRACKETED_PASTE.START);

      // Now pane wakes up into working -> cancels fallback verification, zero 2nd retry, zero failure alert
      fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'working', 'osc');
      vi.advanceTimersByTime(1_000);
      expect(retries).toHaveLength(1);
      expect(unacks).toHaveLength(0);
      expect(updates[updates.length - 1]?.deliveryStatus).toBe('delivered');
    } finally {
      fx.close();
    }
  });

  it('does not let paste echoes during chunked write or post-submit window falsely flip pty_activity idle to working', () => {
    vi.useFakeTimers();
    const retries: DeliveryFallbackRetryInfo[] = [];
    const fx = createMockPtyFixture({
      adapterId: 'codex',
      automatedWriteChunkBytes: 256,
      automatedWriteChunkDelayMs: 5,
      deliveryVerifyMs: 200,
      onDeliveryFallbackRetry: (info) => retries.push(info),
    });
    try {
      // Simulate non-OSC CLI whose idle status comes purely from pty_activity (past explicit grace window)
      fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      const payloadText = `[Task: task_43]\n${'Review this chunked paste payload carefully. '.repeat(25)}\nDONE`;
      fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_echo_pty_activity',
        text: payloadText,
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });

      // Terminal echoes pasted text while chunks are still writing & before Enter fires
      vi.advanceTimersByTime(10);
      fx.emitOutput('│ [Task: task_43] │\n');
      fx.emitOutput('Review this chunked paste payload carefully.\n');
      expect(fx.session.state.status).toBe('idle');

      // Advance past chunks + submit delay so Enter fires and verification arms
      vi.advanceTimersByTime(320);
      expect(fx.writes[fx.writes.length - 1]).toBe('\r');
      expect(fx.session.state.status).toBe('idle');

      // Echo right after Enter also must not flip pty_activity to working or cancel verification
      fx.emitOutput('❯ [Task: task_43] Review this chunked...\n');
      expect(fx.session.state.status).toBe('idle');

      // After verification window expires -> 1x degraded fallback fires cleanly
      vi.advanceTimersByTime(220);
      expect(retries).toHaveLength(1);
      expect(existsSync(retries[0]!.fallbackPath)).toBe(true);
    } finally {
      fx.close();
    }
  });

  it('never duplicates delivery when pane enters working, emits substantive output, becomes blocked/stopped, gets human input, is superseded, is already working, is shell, or submit=false', () => {
    vi.useFakeTimers();

    const cases: Array<{
      name: string;
      adapterId?: PaneConfig['adapterId'];
      preStatus?: 'idle' | 'done' | 'working';
      submit?: boolean;
      duringVerify?: (fx: ReturnType<typeof createMockPtyFixture>) => void;
    }> = [
      {
        name: 'transitions to working via OSC',
        duringVerify: (fx) => fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'working', 'osc'),
      },
      {
        name: 'emits substantive non-echo output while still OSC idle',
        duringVerify: (fx) => fx.emitOutput('● Analyzing packages/daemon/src/ptyManager.ts...\n'),
      },
      {
        name: 'transitions to waiting_input',
        duringVerify: (fx) => fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'waiting_input', 'hook'),
      },
      {
        name: 'transitions to blocked',
        duringVerify: (fx) => fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'blocked', 'hook'),
      },
      {
        name: 'stops / exits',
        duringVerify: (fx) => fx.ptyManager.stopPane(fx.workspace.id, fx.pane.id),
      },
      {
        name: 'receives human input',
        duringVerify: (fx) => fx.ptyManager.writeInput(fx.pane.id, 'x', true),
      },
      {
        name: 'is superseded by another delivery',
        duringVerify: (fx) => {
          fx.ptyManager.sendAutomatedMessage({
            workspaceId: fx.workspace.id,
            paneId: fx.pane.id,
            handoffId: 'hof_superseder',
            text: 'superseding prompt',
            submit: false,
            respectDraftShield: false,
            onUpdate: vi.fn(),
          });
        },
      },
      {
        name: 'pre-delivery status was working (not idle/done)',
        preStatus: 'working',
      },
      {
        name: 'adapter is raw shell',
        adapterId: 'shell',
      },
      {
        name: 'submit is false',
        submit: false,
      },
    ];

    for (const c of cases) {
      const retries: DeliveryFallbackRetryInfo[] = [];
      const unacks: DeliveryUnacknowledgedInfo[] = [];
      const fx = createMockPtyFixture({
        adapterId: c.adapterId ?? 'agy',
        deliveryVerifyMs: 150,
        onDeliveryFallbackRetry: (info) => retries.push(info),
        onDeliveryUnacknowledged: (info) => unacks.push(info),
      });
      try {
        if (c.preStatus) {
          fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, c.preStatus, 'osc');
        }
        fx.ptyManager.sendAutomatedMessage({
          workspaceId: fx.workspace.id,
          paneId: fx.pane.id,
          handoffId: `hof_nodup_${c.name.replace(/\W+/g, '_')}`,
          text: 'Line one\nLine two',
          submit: c.submit ?? true,
          respectDraftShield: false,
          onUpdate: vi.fn(),
        });

        // Advance past submit delay so verification (if armed) starts
        vi.advanceTimersByTime(300);
        c.duringVerify?.(fx);

        // Advance well past verification window
        vi.advanceTimersByTime(1_000);
        expect(retries, `case "${c.name}" must not trigger degraded fallback`).toHaveLength(0);
        expect(unacks, `case "${c.name}" must not trigger unacknowledged failure`).toHaveLength(0);
      } finally {
        fx.close();
      }
    }
  });

  it('records an explicit alert, task event, and failed handoff (with max 1 retry) when degraded fallback also fails to wake the pane', async () => {
    const dataDir = makeTempDir('24h-rel-e2e-');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
      automatedWriteChunkBytes: 256,
      automatedWriteChunkDelayMs: 2,
      deliveryVerifyMs: 100,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Rel E2E WS',
      repoPath: initTempGitRepo(),
      worktreeEnabled: false,
      draftWaitMs: 0,
      panes: [
        {
          name: 'AgySilent',
          role: 'dev',
          adapterId: 'agy',
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = ws.panes[0]!;
    const task = daemon.store.createTask(ws.id, {
      title: 'Test silent drop alert',
      description: 'Verify degraded fallback and unacknowledged alert',
      status: 'active',
    });

    // Attach silent mock PTY (enabled bracketed paste, stays idle forever)
    daemon.ptyManager.getPaneState(pane);
    const session = daemon.ptyManager['sessions'].get(pane.id)!;
    const writes: string[] = [];
    session.ptyProcess = {
      pid: process.pid,
      write: (chunk: string) => {
        writes.push(chunk);
      },
      kill: vi.fn(),
    } as unknown as NonNullable<typeof session.ptyProcess>;
    session.state.pid = process.pid;
    session.bracketedPaste.feed(BRACKETED_PASTE.ENABLE);
    daemon.ptyManager.reportStatus(ws.id, pane.id, 'idle', 'osc');

    // Subscribe over WebSocket to verify alert broadcast
    const wsEvents: WsServerEvent[] = [];
    const client = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}${API_ROUTES.WS}`);
    sockets.push(client);
    await new Promise<void>((res, rej) => {
      client.once('open', () => res());
      client.once('error', rej);
    });
    client.on('message', (raw) => {
      wsEvents.push(JSON.parse(String(raw)) as WsServerEvent);
    });
    client.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws.id }));
    await delay(30);

    const longBody = `SILENT_DROP_HEADER\n${'请检查并修复该长消息投递问题。'.repeat(30)}\nSILENT_DROP_TAIL`;
    const handoff = await daemon.orchestrator.sendToPane(
      ws.id,
      pane.id,
      {
        taskId: task.id,
        text: longBody,
        kind: 'assign',
        submit: true,
        respectDraftShield: false,
      },
    );
    expect(handoff.deliveryStatus).toBe('delivered');

    // Wait for primary submit -> 100ms verify -> 1x degraded fallback -> 100ms verify -> unacknowledged alert
    const unackAlert = await waitFor(
      () =>
        daemon.store
          .listAlerts(ws.id)
          .find((a) => a.paneId === pane.id && a.taskId === task.id && a.kind === 'pane_stalled'),
      (a) => Boolean(a),
      3_000,
    );
    expect(unackAlert).toBeDefined();
    expect(unackAlert!.title).toContain('AgySilent');
    expect(unackAlert!.message).toContain(handoff.id);

    // Fallback markdown file exists with complete original message
    const fallbackPath = join(resolve(dataDir), 'handoffs', `${handoff.id}.md`);
    expect(existsSync(fallbackPath)).toBe(true);
    expect(readFileSync(fallbackPath, 'utf8')).toBe(handoff.message);
    expect(unackAlert!.message).toContain(fallbackPath);

    // Wait extra time to prove STRICTLY max 1 degraded retry (never loops!)
    const writesAtFailure = writes.length;
    await delay(260);
    expect(writes).toHaveLength(writesAtFailure);

    // Count how many times the fallbackPath was written into PTY: strictly 1
    const pointerWrites = writes.filter((w) => w.includes(fallbackPath));
    expect(pointerWrites).toHaveLength(1);
    expect(pointerWrites[0]!).not.toMatch(/[\r\n]/);
    expect(Buffer.byteLength(pointerWrites[0]!, 'utf8')).toBeLessThanOrEqual(MAX_DEGRADED_POINTER_BYTES);

    // Handoff updated to failed with clear diagnostic error
    const finalHandoff = daemon.store.getHandoff(handoff.id);
    expect(finalHandoff?.deliveryStatus).toBe('failed');
    expect(finalHandoff?.deliveryError).toContain(handoff.id);

    // Task events recorded both degraded fallback retry and unacknowledged failure
    const taskEvents = daemon.store.listTaskEvents(task.id);
    expect(taskEvents.some((ev) => ev.payload?.degradedFallback === true && ev.payload?.handoffId === handoff.id)).toBe(true);
    expect(taskEvents.some((ev) => ev.payload?.unacknowledged === true && ev.payload?.handoffId === handoff.id)).toBe(true);

    // Alert broadcast over WebSocket
    const wsAlert = await waitFor(
      () => wsEvents.find((ev) => ev.type === 'alert:created' && ev.alert.id === unackAlert!.id),
      (ev) => Boolean(ev),
      1_000,
    );
    expect(wsAlert).toBeDefined();
  });
});
