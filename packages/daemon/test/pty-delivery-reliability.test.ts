import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
  DEFAULT_INLINE_AUTOMATED_MAX_BYTES,
  DEFAULT_INLINE_AUTOMATED_MAX_LINES,
  DaemonStore,
  MAX_DEGRADED_POINTER_BYTES,
  PtyManager,
  buildDegradedHandoffPointerPrompt,
  buildProactiveHandoffPointerPrompt,
  formatAutomatedPtyPayload,
  isSubstantiveNonEchoOutput,
  isTuiIdleStatusChromeLine,
  openDaemonDatabase,
  persistHandoffFallbackFile,
  resolveHandoffFallbackFilePath,
  shouldBracketAutomatedPtyPayload,
  shouldOffloadAutomatedDeliveryToFile,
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
import { interactiveShell, shellAlignmentCommand } from '../src/pty/platformHelpers.js';
import { ShellDraft } from '../src/pty/automatedDelivery.js';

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
  platform?: NodeJS.Platform;
  adapterId?: PaneConfig['adapterId'];
  dataDir?: string;
  shortTmpBaseDir?: string;
  draftWaitMs?: number;
  automatedWriteChunkBytes?: number;
  automatedWriteChunkDelayMs?: number;
  deliveryVerifyMs?: number;
  inlineAutomatedMaxBytes?: number;
  inlineAutomatedMaxLines?: number;
  resizeRedrawGraceMs?: number;
  onDeliveryFallbackRetry?: (info: DeliveryFallbackRetryInfo) => void;
  onDeliveryUnacknowledged?: (info: DeliveryUnacknowledgedInfo) => void;
}) {
  const dataDir = options?.dataDir ?? makeTempDir('24h-rel-pty-');
  const db = openDaemonDatabase(':memory:');
  const store = new DaemonStore(db);
  const ptyManager = new PtyManager({
    store,
    scanner: new CliScanner(),
    dataDir,
    shortTmpBaseDir: options?.shortTmpBaseDir,
    platform: options?.platform,
    daemonUrl: 'http://127.0.0.1:0',
    automatedWriteChunkBytes: options?.automatedWriteChunkBytes,
    automatedWriteChunkDelayMs: options?.automatedWriteChunkDelayMs,
    deliveryVerifyMs: options?.deliveryVerifyMs,
    inlineAutomatedMaxBytes: options?.inlineAutomatedMaxBytes,
    inlineAutomatedMaxLines: options?.inlineAutomatedMaxLines,
    resizeRedrawGraceMs: options?.resizeRedrawGraceMs,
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
  const proc: Pick<NonNullable<typeof session.ptyProcess>, 'pid' | 'write' | 'kill' | 'resize'> = {
    pid: process.pid,
    write,
    kill: vi.fn(),
    resize: vi.fn(),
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

describe('Interactive shell dispatch', () => {
  it.each([
    ['linux', '/bin/bash'], ['darwin', '/bin/zsh'], ['win32', 'pwsh.exe'], ['win32', 'cmd.exe'],
  ] as const)('keeps generated prompts out of %s %s while allowing direct terminal input', (platform, command) => {
    const fx = createMockPtyFixture({ platform, adapterId: 'shell' });
    try {
      fx.session.interactiveShell = interactiveShell(command, []);
      fx.session.commandPrompt = Boolean(fx.session.interactiveShell);
      const input = { workspaceId: fx.workspace.id, paneId: fx.pane.id, handoffId: 'prompt',
        text: 'Please inspect the latest draft', generatedPrompt: true, onUpdate: vi.fn() };
      expect(fx.ptyManager.sendAutomatedMessage(input)).toMatchObject({
        deliveryStatus: 'failed', deliveryError: expect.stringContaining('shell commands'),
      });
      expect(fx.writes).toEqual([]);
      expect(fx.ptyManager.sendAutomatedMessage({ ...input, generatedPrompt: false, handoffId: 'manual',
        text: 'manual input', submit: false }).deliveryStatus).toBe('delivered');
      expect(fx.writes.join('')).toContain('manual input');
    } finally { fx.close(); }
  });

  it('distinguishes interactive shells from command runners and uses their directory syntax', () => {
    for (const [command, kind, syntax, check] of [
      ['C:\\Windows\\powershell.exe', 'powershell', 'Set-Location -LiteralPath', '$PWD.ProviderPath -ceq'], ['pwsh', 'powershell', '$env:TASK', '$PWD.ProviderPath -ceq'],
      ['/usr/bin/fish', 'fish', 'set -gx TASK', 'test . -ef'], ['/bin/zsh', 'posix', 'export TASK=', 'test . -ef'], ['cmd.exe', 'cmd', 'cd /d', '%~fI'],
    ] as const) {
      expect(interactiveShell(command, [])).toBe(kind);
      const cmd = shellAlignmentCommand(kind, 'path with space', [['TASK', 't']], '12345678-1234');
      expect(cmd).toContain(syntax);
      expect(cmd).toContain(check);
      expect(cmd).not.toContain('12345678-1234');
    }
    for (const flag of ['-c', '-lc', 'script.sh']) expect(interactiveShell('bash', [flag, 'pwd'])).toBeUndefined();
    expect(interactiveShell('pwsh.exe', ['-Command', 'pwd'])).toBeUndefined();
    expect(interactiveShell('cmd.exe', ['/d', '/c', 'dir'])).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('confirms a real directory change even through a symlink but rejects an echoed cd', () => {
    const cwd = makeTempDir('24h-alignment-');
    const target = join(cwd, "task 'dir");
    mkdirSync(target);
    const link = join(cwd, 'task link');
    symlinkSync(target, link);
    const marker = '12345678-1234';
    const command = shellAlignmentCommand('posix', link, [['TASK', 't']], marker);
    const run = (prefix: string) => execFileSync('/bin/sh', ['-c', prefix + command + '; :'], { cwd, encoding: 'utf8' });
    expect(run('echo DRAFT')).not.toContain(marker);
    expect(run('').trim()).toBe(marker);
  });

  it('distinguishes an erased line from a remaining manual draft', () => {
    for (const input of ['\x7f', 'ab\b\x7f', 'ab\x15', 'a\x01\x04', '\x04']) {
      const draft = new ShellDraft();
      draft.feed(input);
      expect(draft.active).toBe(false);
    }
    const draft = new ShellDraft();
    draft.feed('ab\x7f\x04');
    expect(draft.active).toBe(true);
  });

  it.each([true, false])('protects restored readline input until submitted or cancelled (split %s)', split => {
    for (const key of ['\x19', '\x12', '\x13', '\x1f', '\x1b.', '\x1b_', '\x18\x15', '\x18\x01']) {
      const draft = new ShellDraft();
      draft.feed('echo draft\x15');
      for (const chunk of split ? key : [key]) {
        draft.feed(chunk);
        expect(draft.active).toBe(true);
      }
      draft.feed('\x03');
      expect(draft.active).toBe(false);
    }
  });

  it.each([false, true])('cancels an in-flight alignment or verifies cwd again after input (confirmed %s)', async (confirmed) => {
    vi.useFakeTimers();
    const f = createMockPtyFixture({ adapterId: 'shell' });
    try {
      const worktreePath = initTempGitRepo();
      const task = f.store.createTask(f.workspace.id, { title: 'Delivery' })!;
      f.store.updateTask(f.workspace.id, task.id, { worktreePath });
      f.session.interactiveShell = 'posix';
      const statuses: string[] = [];
      f.ptyManager.sendAutomatedMessage({ workspaceId: f.workspace.id, paneId: f.pane.id,
        handoffId: 'align', taskId: task.id, text: 'payload', respectDraftShield: true,
        taskContext: { worktreePath, align: true, shellText: 'payload' }, onUpdate: u => statuses.push(u.deliveryStatus),
      });
      const marker = f.session.alignment!.marker;
      const persist = vi.spyOn(f.store, 'withdrawHandoff');
      expect(f.ptyManager.withdrawQueuedHandoff(f.workspace.id, f.pane.id, 'align')).toBeUndefined();
      expect(persist).not.toHaveBeenCalled();
      if (confirmed) f.emitOutput(marker);
      f.ptyManager.writeInput(f.pane.id, 'cd /tmp\r');
      f.emitOutput(marker);
      await vi.advanceTimersByTimeAsync(1200);
      expect(f.writes.join('')).not.toContain('payload');
      if (confirmed) expect(f.session.alignment?.marker).toBeTruthy();
      else expect(statuses.at(-1)).toBe('cancelled');
    } finally { f.close(); vi.useRealTimers(); }
  });
});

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

    // Normal path stays single-line and <= 300 UTF-8 bytes
    const normalPointer = buildDegradedHandoffPointerPrompt({
      handoffId: 'hof_abc123\ninjected',
      taskId: 'task_123\r\n',
      filePath: persistedPath,
    });
    expect(normalPointer).not.toMatch(/[\r\n]/);
    expect(Buffer.byteLength(normalPointer, 'utf8')).toBeLessThanOrEqual(MAX_DEGRADED_POINTER_BYTES);
    expect(normalPointer).toContain(persistedPath);

    // Ultra-long path shrinks to shortest template and NEVER truncates the path
    const ultraLongPath = join(handoffsDir, `${'very-long-segment-'.repeat(20)}hof_long.md`);
    const longPointer = buildDegradedHandoffPointerPrompt({
      handoffId: 'hof_abc123\ninjected',
      taskId: 'task_123\r\n',
      filePath: ultraLongPath,
    });
    expect(longPointer).not.toMatch(/[\r\n]/);
    expect(longPointer).toBe(`Read handoff: ${ultraLongPath}`);
  });

  it('distinguishes paste echoes / border redraws / clocks from substantive non-echo agent output', () => {
    const submitted = '[Task: task_43]\nFix PTY chunked delivery reliability\nVerify with unit tests';
    expect(isSubstantiveNonEchoOutput('❯', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('╭──────────────╮\n│ > │\n╰──────────────╯', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('15:32:08', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('│ [Task: task_43] │\n│ Fix PTY chunked delivery reliability │', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('❯ [Task: task_43] Fix PTY chunked...', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('Fix PTY chunked\ndelivery reliability', submitted)).toBe(false);
    // Paste collapse badges & ANSI-cursor-glued / column-wrapped echoes
    expect(isSubstantiveNonEchoOutput('[Pasted text #1 +15 lines]', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('❯ [Pasted ~12 lines]', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('│ [15 lines pasted] │', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('Fix PTY chunkeddelivery reliability', submitted)).toBe(false);
    expect(isSubstantiveNonEchoOutput('Fix PTY chunk\ned delivery reliability', submitted)).toBe(false);

    // Real agent responses cancel verification immediately (including short replies & `•` bullets)
    expect(isSubstantiveNonEchoOutput('● Reading packages/daemon/src/ptyManager.ts', submitted)).toBe(true);
    expect(isSubstantiveNonEchoOutput('Thinking...', submitted)).toBe(true);
    expect(isSubstantiveNonEchoOutput('[Task: task_43]\n好的，我开始排查 ptyManager.ts', submitted)).toBe(true);
    expect(isSubstantiveNonEchoOutput('• OK', 'Reply with OK')).toBe(true);
    expect(isSubstantiveNonEchoOutput('OK', 'Reply with OK')).toBe(true);
  });

  it('writes large multiline agy payloads in <=384B yielded chunks and preserves strict FIFO across concurrent sends', () => {
    vi.useFakeTimers();
    const fx = createMockPtyFixture({
      adapterId: 'agy',
      automatedWriteChunkDelayMs: 5,
      deliveryVerifyMs: 0, // isolate chunking & FIFO behavior
      inlineAutomatedMaxBytes: 0,
      inlineAutomatedMaxLines: 0,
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

  it.each(['paste', 'submit', 'verification'])('cancels pending writes when interrupted during %s', phase => {
    vi.useFakeTimers();
    const fx = createMockPtyFixture({ adapterId: 'omp', deliveryVerifyMs: 500, automatedWriteChunkBytes: 256,
      automatedWriteChunkDelayMs: 10, inlineAutomatedMaxBytes: 0 });
    try {
      fx.ptyManager.sendAutomatedMessage({ onUpdate: vi.fn(), workspaceId: fx.workspace.id, paneId: fx.pane.id,
        handoffId: 'interrupt', text: phase === 'paste' ? 'first\n' + 'x'.repeat(1500) : 'read file', respectDraftShield: false });
      if (phase === 'verification') vi.advanceTimersByTime(150);
      expect(phase === 'paste' ? fx.session.activeWrite : phase === 'submit' ? fx.session.submitTimer : fx.session.deliveryVerification).toBeDefined();
      fx.ptyManager.interruptPane(fx.workspace.id, fx.pane.id);
      if (phase === 'paste') expect(fx.writes.at(-2)).toBe(BRACKETED_PASTE.END);
      const sent = [...fx.writes];
      expect(sent.at(-1)).toBe('\x03');
      vi.advanceTimersByTime(4000);
      expect(fx.writes).toEqual(sent);
      expect(fx.session.deliveryVerification).toBeUndefined();
    } finally { fx.close(); }
  });

  it.each(['linux', 'darwin', 'win32'] as const)('withdraws just one stopped, idle or draft-protected delivery before any write on %s', platform => {
    vi.useFakeTimers();
    const fx = createMockPtyFixture({ platform, deliveryVerifyMs: 0 });
    const { workspace, pane, ptyManager, session, store } = fx;
    const queue = (text: string) => {
      const receipt = store.createHandoff({ workspaceId: workspace.id, toPaneId: pane.id, toRole: pane.role,
        kind: 'human_note', message: text, deliveryStatus: 'queued' });
      ptyManager.sendAutomatedMessage({
        workspaceId: workspace.id, paneId: pane.id, handoffId: receipt.id, text, submit: false,
        onUpdate: update => { store.updateHandoff(receipt.id, update); },
        queueIfStopped: true, waitForIdle: true, idleTimeoutMs: 1_000,
      });
      return receipt.id;
    };
    const withdraw = (id: string) => ptyManager.withdrawQueuedHandoff(workspace.id, pane.id, id);
    try {
      const proc = session.ptyProcess;
      session.ptyProcess = undefined;
      const keep = queue('first');
      const stopped = queue('second');
      const last = queue('third');
      expect(ptyManager.getPaneState(pane).pendingHandoffCount).toBe(3);
      expect(withdraw(stopped)?.deliveryStatus).toBe('cancelled');
      expect(ptyManager.listQueuedHandoffs(workspace.id, pane.id).map(item => item.id)).toEqual([keep, last]);
      expect(ptyManager.getPaneState(pane).pendingHandoffCount).toBe(2);
      session.ptyProcess = proc;
      ptyManager.reportStatus(workspace.id, pane.id, 'working', 'hook');
      ptyManager['flushStoppedQueue'](session);
      expect(store.getHandoff(keep)?.deliveryStatus).toBe('waiting_idle');
      expect(withdraw(keep)?.deliveryStatus).toBe('cancelled');
      expect(store.getHandoff(last)?.deliveryStatus).toBe('waiting_idle');
      ptyManager.reportStatus(workspace.id, pane.id, 'idle', 'hook');
      expect(fx.writes).toEqual(['third']);
      expect(withdraw(last)).toBeUndefined();
      session.state.lastHumanInputAt = new Date().toISOString();
      const draft = queue('fourth');
      expect(store.getHandoff(draft)?.deliveryStatus).toBe('waiting_draft_shield');
      fx.db.db.exec(`CREATE TEMP TRIGGER fail_cancel BEFORE UPDATE ON handoffs
        WHEN NEW.delivery_status='cancelled' BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`);
      expect(() => withdraw(draft)).toThrow('injected write failure');
      expect(ptyManager.listQueuedHandoffs(workspace.id, pane.id)).toMatchObject([{ id: draft, canWithdraw: true }]);
      fx.db.db.exec('DROP TRIGGER fail_cancel');
      expect(withdraw(draft)?.deliveryStatus).toBe('cancelled');
      vi.advanceTimersByTime(4000);
      expect(fx.writes).toEqual(['third']);
      expect(ptyManager.getPaneState(pane).pendingHandoffCount).toBe(0);
      for (const id of [stopped, keep, draft]) expect(store.getHandoff(id)?.deliveryStatus).toBe('cancelled');
    } finally { fx.close(); }
  });

  it('does not interrupt a paste, submit timer, or verification when withdrawing', () => {
    vi.useFakeTimers();
    const fx = createMockPtyFixture({ adapterId: 'omp', deliveryVerifyMs: 500, automatedWriteChunkBytes: 256,
      automatedWriteChunkDelayMs: 10, inlineAutomatedMaxBytes: 0 });
    const { workspace, pane, ptyManager, store } = fx;
    try {
      const text = 'large\n' + 'x'.repeat(1500);
      const receipt = store.createHandoff({ workspaceId: workspace.id, toPaneId: pane.id, toRole: pane.role,
        kind: 'human_note', message: text, deliveryStatus: 'queued' });
      ptyManager.sendAutomatedMessage({ workspaceId: workspace.id, paneId: pane.id, handoffId: receipt.id,
        text, respectDraftShield: false, onUpdate: () => {} });
      const attempt = () => expect(ptyManager.withdrawQueuedHandoff(workspace.id, pane.id, receipt.id)).toBeUndefined();
      expect(fx.session.activeWrite).toBeDefined();
      attempt();
      vi.advanceTimersByTime(70);
      expect(fx.session.submitTimer).toBeDefined();
      attempt();
      vi.advanceTimersToNextTimer();
      expect(fx.session.deliveryVerification).toBeDefined();
      attempt();
      expect(fx.writes.join('')).toContain(text);
      expect(fx.writes).not.toContain('\x03');
    } finally { fx.close(); }
  });

  it.each(['linux', 'darwin', 'win32'] as const)('starts the idle deadline when the queued delivery reaches a running pane on %s', platform => {
    vi.useFakeTimers();
    const fx = createMockPtyFixture({ platform, deliveryVerifyMs: 0 });
    try {
      const { workspace, pane, ptyManager, session } = fx;
      const proc = session.ptyProcess;
      session.ptyProcess = undefined;
      const first = vi.fn();
      const second = vi.fn();
      const queue = (text: string, onUpdate: typeof first) => ptyManager.sendAutomatedMessage({
        workspaceId: workspace.id, paneId: pane.id, handoffId: text, text, onUpdate,
        queueIfStopped: true, waitForIdle: true, idleTimeoutMs: 1_000, submit: false,
      });
      expect(queue('first', first).deliveryStatus).toBe('queued');
      expect(queue('second', second).deliveryStatus).toBe('queued');
      vi.advanceTimersByTime(60_000);
      session.ptyProcess = proc;
      ptyManager.reportStatus(workspace.id, pane.id, 'working', 'hook');
      ptyManager['flushStoppedQueue'](session);
      vi.advanceTimersByTime(999);
      expect(first).toHaveBeenLastCalledWith(expect.objectContaining({ deliveryStatus: 'waiting_idle' }));
      expect(fx.writes).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(first).toHaveBeenLastCalledWith(expect.objectContaining({ deliveryStatus: 'failed' }));
      vi.advanceTimersByTime(500);
      expect(second).toHaveBeenLastCalledWith(expect.objectContaining({ deliveryStatus: 'waiting_idle' }));
      ptyManager.reportStatus(workspace.id, pane.id, 'idle', 'hook');
      vi.advanceTimersByTime(1_500);
      expect(second).toHaveBeenLastCalledWith(expect.objectContaining({ deliveryStatus: 'delivered' }));
      expect(fx.writes).toEqual(['second']);
    } finally { fx.close(); }
  });

  it.each(['linux', 'darwin', 'win32'] as const)('does not flush an agent note into a replacement shell on %s', platform => {
    const fx = createMockPtyFixture({ platform, adapterId: 'codex', deliveryVerifyMs: 0 });
    try {
      const { workspace, pane, ptyManager, session } = fx;
      const proc = session.ptyProcess;
      session.ptyProcess = undefined;
      const onUpdate = vi.fn();
      ptyManager.sendAutomatedMessage({
        workspaceId: workspace.id, paneId: pane.id, handoffId: 'note', text: 'Read the saved feedback',
        queueIfStopped: true, waitForIdle: true, onUpdate,
      });
      const replacement = fx.store.updatePane(workspace.id, pane.id, { adapterId: 'shell' })!;
      ptyManager.syncPaneConfig(replacement);
      session.ptyProcess = proc;
      ptyManager['flushStoppedQueue'](session);
      expect(fx.writes).toEqual([]);
      expect(onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({
        deliveryStatus: 'failed', deliveryError: expect.stringContaining('recipient'),
      }));
    } finally { fx.close(); }
  });

  it('drains the stopped queue in order even while the TUI emits output every 20ms', () => {
    vi.useFakeTimers();
    const fx = createMockPtyFixture({ deliveryVerifyMs: 0 });
    try {
      const proc = fx.session.ptyProcess;
      fx.session.ptyProcess = undefined;
      for (const text of ['A', 'B', 'C']) fx.ptyManager.sendAutomatedMessage({ workspaceId: fx.workspace.id,
        paneId: fx.pane.id, handoffId: text, text, submit: false, queueIfStopped: true, onUpdate: vi.fn() });
      fx.session.ptyProcess = proc;
      for (let i = 0; i < 20; i++) {
        fx.emitOutput('refresh\r');
        vi.advanceTimersByTime(20);
      }
      expect(fx.writes.join('')).toBe('ABC');
    } finally { fx.close(); }
  });

  it('detects a confirmation across a standalone newline and clears it after Enter', () => {
    const fx = createMockPtyFixture();
    try {
      for (const chunks of [['Output\nRun this command? [y/N]'], ['Output', '\n', 'Run this command? [y/N]'],
        ['Output\nRun this ', 'command? [y/N]']]) {
        for (const chunk of chunks) fx.emitOutput(chunk);
        expect(fx.session.state.status).toBe('waiting_input');
        fx.ptyManager.writeInput(fx.pane.id, 'n\r');
        expect(fx.session.state.status).toBe('working');
      }
    } finally { fx.close(); }
  });

  it.each([['codex', '9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab'], ['opencode', 'ses_12345678abcdef']] as const)(
    'captures a complete %s ID when the label and ID cross output chunks', (adapterId, id) => {
      const fx = createMockPtyFixture({ adapterId });
      try {
        fx.emitOutput('sess');
        fx.emitOutput('ion id: ' + id.slice(0, 12));
        expect(fx.store.getPane(fx.pane.id)?.sessionId).toBeUndefined();
        fx.emitOutput(id.slice(12) + '\r\n');
        expect(fx.store.getPane(fx.pane.id)?.sessionId).toBe(id);
      } finally { fx.close(); }
    },
  );

  it('starts a fresh stall interval when an idle pane returns to work', () => {
    vi.useFakeTimers();
    const fx = createMockPtyFixture();
    try {
      fx.store.updateWorkspace(fx.workspace.id, { stallTimeoutMs: 60_000 });
      fx.emitOutput('previous turn\n');
      fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'idle');
      vi.advanceTimersByTime(120_000);
      fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'working');
      vi.advanceTimersByTime(59_999);
      fx.ptyManager['checkStalledPanes']();
      expect(fx.session.state.stalled).toBe(false);
      vi.advanceTimersByTime(1);
      fx.ptyManager['checkStalledPanes']();
      expect(fx.session.state.stalled).toBe(true);
    } finally { fx.close(); }
  });

  it('aborts remaining unwritten chunks and Enter immediately on waiting_input, Draft Shield human typing, or pane stop', () => {
    vi.useFakeTimers();

    // Case A: waiting_input mid-chunk
    const fxBlocked = createMockPtyFixture({
      adapterId: 'agy',
      automatedWriteChunkBytes: 256,
      automatedWriteChunkDelayMs: 10,
      deliveryVerifyMs: 0,
      inlineAutomatedMaxBytes: 0,
      inlineAutomatedMaxLines: 0,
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
      // Mid-chunk abort closes unclosed Bracketed Paste with ESC[201~ (never '\r') so TUI does not stay stuck in paste mode
      expect(fxBlocked.writes[countAtBlock - 1]).toBe(BRACKETED_PASTE.END);
      vi.advanceTimersByTime(2_000);
      expect(fxBlocked.writes).toHaveLength(countAtBlock);
      expect(fxBlocked.writes).not.toContain('\r');
      expect(updates[updates.length - 1]?.deliveryStatus).toBe('failed');
      expect(updates[updates.length - 1]?.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    } finally {
      fxBlocked.close();
    }

    // Case B: human typing activates Draft Shield mid-chunk -> closes Bracketed Paste before keystroke, zero further automated writes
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

      // Human types into pane -> closes Bracketed Paste (\x1b[201~) BEFORE 'h', aborts remaining chunks & Enter; queued item waits
      fxDraft.ptyManager.writeInput(fxDraft.pane.id, 'h', true);
      expect(fxDraft.writes).toHaveLength(4); // 2 automated chunks + '\x1b[201~' + 'h'
      expect(fxDraft.writes[2]).toBe(BRACKETED_PASTE.END);
      expect(fxDraft.writes[3]).toBe('h');
      vi.advanceTimersByTime(1_000);
      expect(fxDraft.writes).toHaveLength(4); // zero unwritten chunks, zero '\r', zero 'NEXT_AFTER_DRAFT'
      expect(updates[updates.length - 1]?.deliveryStatus).toBe('cancelled');
      expect(queuedUpdates[queuedUpdates.length - 1]?.deliveryStatus).toBe('waiting_draft_shield');
    } finally {
      fxDraft.close();
    }
  });

  it('suppresses pre-Enter preview/footer/badge redraws from flipping pty_activity to working and handles multi-OSC, pre-Enter explicit activity, and short replies without duplicate fallback', () => {
    vi.useFakeTimers();

    // A. Pre-Enter preview/badge redraws during activeWrite & submitTimer must not flip idle -> working
    const retriesA: DeliveryFallbackRetryInfo[] = [];
    const fxA = createMockPtyFixture({
      adapterId: 'codex',
      automatedWriteChunkBytes: 256,
      automatedWriteChunkDelayMs: 5,
      deliveryVerifyMs: 180,
      onDeliveryFallbackRetry: (info) => retriesA.push(info),
    });
    try {
      fxA.ptyManager.reportStatus(fxA.workspace.id, fxA.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);
      fxA.ptyManager.sendAutomatedMessage({
        workspaceId: fxA.workspace.id,
        paneId: fxA.pane.id,
        handoffId: 'hof_pre_enter_redraw',
        text: `HEADER\n${'Payload line content here. '.repeat(25)}\nEND`,
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      // Emit TUI paste preview footer & badge BEFORE Enter fires
      vi.advanceTimersByTime(10);
      fxA.emitOutput('Paste preview footer: 27 lines buffered\n[Pasted text #1 +27 lines]\n');
      expect(fxA.session.state.status).toBe('idle');
      // Advance past chunks + codex submit delay (~15ms + ~100ms), still inside 180ms verify window
      vi.advanceTimersByTime(140);
      expect(fxA.writes[fxA.writes.length - 1]).toBe('\r');
      expect(fxA.session.state.status).toBe('idle');
      expect(retriesA).toHaveLength(0);
      // After verify window expires -> single degraded fallback fires cleanly
      vi.advanceTimersByTime(200);
      expect(retriesA).toHaveLength(1);
    } finally {
      fxA.close();
    }

    // B. Multi-OSC chunk (working + body + done) in one chunk cancels verification immediately
    const retriesB: DeliveryFallbackRetryInfo[] = [];
    const fxB = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 150,
      onDeliveryFallbackRetry: (info) => retriesB.push(info),
    });
    try {
      fxB.ptyManager.sendAutomatedMessage({
        workspaceId: fxB.workspace.id,
        paneId: fxB.pane.id,
        handoffId: 'hof_multi_osc',
        text: 'Reply with OK',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      vi.advanceTimersByTime(80);
      expect(fxB.writes[fxB.writes.length - 1]).toBe('\r');
      // Single chunk carries working -> body -> done
      fxB.emitOutput('\x1b]7501;working\x07• OK\x1b]7501;done\x07');
      vi.advanceTimersByTime(600);
      expect(retriesB).toHaveLength(0);
    } finally {
      fxB.close();
    }

    // C. Explicit OSC/hook working or done BEFORE delayed Enter fires prevents arming verification
    const retriesC: DeliveryFallbackRetryInfo[] = [];
    const fxC = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 150,
      onDeliveryFallbackRetry: (info) => retriesC.push(info),
    });
    try {
      fxC.ptyManager.sendAutomatedMessage({
        workspaceId: fxC.workspace.id,
        paneId: fxC.pane.id,
        handoffId: 'hof_early_osc',
        text: 'Line 1\nLine 2',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      // Before 220ms agy settle delay expires, CLI already reports working -> done
      vi.advanceTimersByTime(50);
      fxC.ptyManager.reportStatus(fxC.workspace.id, fxC.pane.id, 'working', 'osc');
      fxC.ptyManager.reportStatus(fxC.workspace.id, fxC.pane.id, 'done', 'osc');
      vi.advanceTimersByTime(800);
      expect(retriesC).toHaveLength(0);
    } finally {
      fxC.close();
    }

    // D. Short assistant reply "• OK" to "Reply with OK" cancels verification (no echo false positive)
    const retriesD: DeliveryFallbackRetryInfo[] = [];
    const fxD = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 150,
      onDeliveryFallbackRetry: (info) => retriesD.push(info),
    });
    try {
      fxD.ptyManager.sendAutomatedMessage({
        workspaceId: fxD.workspace.id,
        paneId: fxD.pane.id,
        handoffId: 'hof_short_ok',
        text: 'Reply with OK',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      vi.advanceTimersByTime(80);
      fxD.emitOutput('• OK\n');
      vi.advanceTimersByTime(600);
      expect(retriesD).toHaveLength(0);
    } finally {
      fxD.close();
    }
  });

  it('surfaces async fallback/submit failures cleanly to unacknowledged alerts (idempotently) and aborts in-flight task deliveries on task deletion', () => {
    vi.useFakeTimers();

    // A. Fallback blocked during its 60ms submitTimer routes cleanly to reportDeliveryUnacknowledged (once)
    const retriesA: DeliveryFallbackRetryInfo[] = [];
    const unacksA: DeliveryUnacknowledgedInfo[] = [];
    const updatesA: AutomatedSendUpdate[] = [];
    const fxA = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 120,
      onDeliveryFallbackRetry: (info) => retriesA.push(info),
      onDeliveryUnacknowledged: (info) => unacksA.push(info),
    });
    try {
      fxA.ptyManager.sendAutomatedMessage({
        workspaceId: fxA.workspace.id,
        paneId: fxA.pane.id,
        handoffId: 'hof_fallback_blocked',
        taskId: 'task_fb_1',
        text: 'Line 1\nLine 2',
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => updatesA.push(u),
      });
      // Advance past 220ms submit + 120ms primary verify -> fallback pointer written, 60ms fallback submitTimer armed
      vi.advanceTimersByTime(360);
      expect(retriesA).toHaveLength(1);
      // Pane enters waiting_input BEFORE fallback Enter fires
      fxA.ptyManager.reportStatus(fxA.workspace.id, fxA.pane.id, 'waiting_input', 'hook', 'Need approval');
      vi.advanceTimersByTime(500);
      expect(unacksA).toHaveLength(1);
      expect(unacksA[0]!.handoffId).toBe('hof_fallback_blocked');
      expect(updatesA[updatesA.length - 1]?.deliveryStatus).toBe('failed');
    } finally {
      fxA.close();
    }

    // B. Synchronous write throw on fallback skips onFallbackRetry and reports unacknowledged
    const retriesB: DeliveryFallbackRetryInfo[] = [];
    const unacksB: DeliveryUnacknowledgedInfo[] = [];
    const fxB = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 100,
      onDeliveryFallbackRetry: (info) => retriesB.push(info),
      onDeliveryUnacknowledged: (info) => unacksB.push(info),
    });
    try {
      fxB.ptyManager.sendAutomatedMessage({
        workspaceId: fxB.workspace.id,
        paneId: fxB.pane.id,
        handoffId: 'hof_fallback_sync_err',
        text: 'Line 1\nLine 2',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      vi.advanceTimersByTime(240);
      // Make next write (fallback pointer) throw synchronously
      fxB.write.mockImplementationOnce(() => {
        throw new Error('EIO simulated write error');
      });
      vi.advanceTimersByTime(120);
      expect(retriesB).toHaveLength(0);
      expect(unacksB).toHaveLength(1);
      expect(unacksB[0]!.reason).toContain('EIO simulated write error');
    } finally {
      fxB.close();
    }

    // C. scheduleOrExecuteSubmit Enter throw marks pending failed BEFORE cancelling trailing queued items
    const fxC = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 0,
    });
    try {
      const firstUpdates: AutomatedSendUpdate[] = [];
      const secondUpdates: AutomatedSendUpdate[] = [];
      fxC.ptyManager.sendAutomatedMessage({
        workspaceId: fxC.workspace.id,
        paneId: fxC.pane.id,
        handoffId: 'hof_enter_throw',
        text: 'Short prompt',
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => firstUpdates.push(u),
      });
      fxC.ptyManager.sendAutomatedMessage({
        workspaceId: fxC.workspace.id,
        paneId: fxC.pane.id,
        handoffId: 'hof_queued_behind_throw',
        text: 'Queued behind',
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => secondUpdates.push(u),
      });
      fxC.write.mockImplementationOnce(() => {
        throw new Error('EBADF on CR');
      });
      vi.advanceTimersByTime(100);
      expect(firstUpdates[firstUpdates.length - 1]?.deliveryStatus).toBe('failed');
      expect(firstUpdates[firstUpdates.length - 1]?.deliveryError).toContain('EBADF on CR');
      expect(secondUpdates[secondUpdates.length - 1]?.deliveryStatus).toBe('cancelled');
    } finally {
      fxC.close();
    }

    // D. cancelDeliveriesForTask aborts matching in-flight activeWrite (closing ESC[201~),
    // serializes a single Ctrl+C draft-clear + settle window (suppressing ^C redraws),
    // prevents fallback file creation, and then drains unrelated queued sends cleanly without concatenation
    const retriesD: DeliveryFallbackRetryInfo[] = [];
    const fxD = createMockPtyFixture({
      adapterId: 'agy',
      automatedWriteChunkBytes: 256,
      automatedWriteChunkDelayMs: 10,
      deliveryVerifyMs: 120,
      onDeliveryFallbackRetry: (info) => retriesD.push(info),
    });
    try {
      // Put pane in pty_activity idle (past explicit grace) to prove ^C redraw does not flip status to working
      fxD.ptyManager.reportStatus(fxD.workspace.id, fxD.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      const deletedUpdates: AutomatedSendUpdate[] = [];
      const keptUpdates: AutomatedSendUpdate[] = [];
      fxD.ptyManager.sendAutomatedMessage({
        workspaceId: fxD.workspace.id,
        paneId: fxD.pane.id,
        handoffId: 'hof_deleted_task_chunk',
        taskId: 'task_to_delete',
        text: `DELETED_START\n${'D'.repeat(1_200)}\nDELETED_END`,
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => deletedUpdates.push(u),
      });
      fxD.ptyManager.sendAutomatedMessage({
        workspaceId: fxD.workspace.id,
        paneId: fxD.pane.id,
        handoffId: 'hof_unrelated_keep',
        taskId: 'task_unrelated',
        text: 'UNRELATED_PROMPT',
        submit: true,
        waitForIdle: true,
        respectDraftShield: false,
        onUpdate: (u) => keptUpdates.push(u),
      });

      vi.advanceTimersByTime(10); // 2 chunks written, paste still open
      fxD.ptyManager.cancelDeliveriesForTask(fxD.workspace.id, 'task_to_delete', 'Task deleted');

      expect(deletedUpdates[deletedUpdates.length - 1]?.deliveryStatus).toBe('cancelled');
      // Unfinished Bracketed Paste closed immediately with ESC[201~; cleanup window holds UNRELATED_PROMPT back
      const closeIdx = fxD.writes.indexOf(BRACKETED_PASTE.END);
      expect(closeIdx).toBeGreaterThan(0);
      expect(fxD.ptyManager.hasPendingAutomatedDeliveries(fxD.pane.id)).toBe(true);
      expect(fxD.writes).not.toContain('\x03');
      expect(fxD.writes).not.toContain('UNRELATED_PROMPT');

      // Pre-delay elapses -> single Ctrl+C sent; still settling before draining UNRELATED_PROMPT
      vi.advanceTimersByTime(40);
      const ctrlCIdx = fxD.writes.indexOf('\x03');
      expect(ctrlCIdx).toBe(closeIdx + 1);
      expect(fxD.writes).not.toContain('UNRELATED_PROMPT');
      expect(fxD.ptyManager.hasPendingAutomatedDeliveries(fxD.pane.id)).toBe(true);

      // ^C / prompt clear redraw during settle window must NOT flip pty_activity idle -> working
      fxD.emitOutput('^C\nPrompt cleared\n❯ \n');
      expect(fxD.session.state.status).toBe('idle');

      // Settle delay elapses -> UNRELATED_PROMPT drains cleanly right after single \x03
      vi.advanceTimersByTime(60);
      const unrelatedIdx = fxD.writes.indexOf('UNRELATED_PROMPT');
      expect(unrelatedIdx).toBe(ctrlCIdx + 1);
      expect(fxD.writes.slice(0, unrelatedIdx)).not.toContain('\r');
      expect(fxD.writes.filter((w) => w === '\x03')).toHaveLength(1);

      // UNRELATED_PROMPT submits independently with its own Enter
      vi.advanceTimersByTime(80);
      expect(fxD.writes.slice(unrelatedIdx)).toEqual(['UNRELATED_PROMPT', '\r']);
      expect(keptUpdates[keptUpdates.length - 1]?.deliveryStatus).toBe('delivered');

      // Wake pane for UNRELATED_PROMPT, then advance well past verify window to ensure deleted task never retries
      fxD.ptyManager.reportStatus(fxD.workspace.id, fxD.pane.id, 'working', 'osc');
      vi.advanceTimersByTime(1_000);
      expect(existsSync(join(resolve(fxD.dataDir), 'handoffs', 'hof_deleted_task_chunk.md'))).toBe(false);
      expect(retriesD.some((r) => r.handoffId === 'hof_deleted_task_chunk')).toBe(false);
    } finally {
      fxD.close();
    }

    // E. cancelDeliveriesForTask during submitTimer aborts Enter, clears residual draft with single Ctrl+C,
    // and delivers a queued unrelated task independently after settle
    const retriesE: DeliveryFallbackRetryInfo[] = [];
    const fxE = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 120,
      onDeliveryFallbackRetry: (info) => retriesE.push(info),
    });
    try {
      const deletedUpdates: AutomatedSendUpdate[] = [];
      const nextUpdates: AutomatedSendUpdate[] = [];
      fxE.ptyManager.sendAutomatedMessage({
        workspaceId: fxE.workspace.id,
        paneId: fxE.pane.id,
        handoffId: 'hof_deleted_task_submit',
        taskId: 'task_delete_submit',
        text: 'Short prompt waiting submit',
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => deletedUpdates.push(u),
      });
      fxE.ptyManager.sendAutomatedMessage({
        workspaceId: fxE.workspace.id,
        paneId: fxE.pane.id,
        handoffId: 'hof_next_after_submit_cancel',
        taskId: 'task_keep_submit',
        text: 'INDEPENDENT_TASK_B',
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => nextUpdates.push(u),
      });
      // Immediately cancel before 60ms submitTimer fires
      fxE.ptyManager.cancelDeliveriesForTask(fxE.workspace.id, 'task_delete_submit', 'Task deleted');
      expect(deletedUpdates[deletedUpdates.length - 1]?.deliveryStatus).toBe('cancelled');
      expect(fxE.writes).toEqual(['Short prompt waiting submit']);
      expect(fxE.ptyManager.hasPendingAutomatedDeliveries(fxE.pane.id)).toBe(true);

      // Pre-delay writes single \x03; settle delay then writes INDEPENDENT_TASK_B; submitTimer writes \r
      vi.advanceTimersByTime(40);
      expect(fxE.writes).toEqual(['Short prompt waiting submit', '\x03']);
      vi.advanceTimersByTime(60);
      expect(fxE.writes).toEqual(['Short prompt waiting submit', '\x03', 'INDEPENDENT_TASK_B']);
      vi.advanceTimersByTime(80);
      expect(fxE.writes).toEqual(['Short prompt waiting submit', '\x03', 'INDEPENDENT_TASK_B', '\r']);
      expect(nextUpdates[nextUpdates.length - 1]?.deliveryStatus).toBe('delivered');

      fxE.ptyManager.reportStatus(fxE.workspace.id, fxE.pane.id, 'working', 'osc');
      vi.advanceTimersByTime(1_000);
      expect(retriesE).toHaveLength(0);
    } finally {
      fxE.close();
    }
  });

  it('cancels aborted-input Ctrl+C cleanup without disturbing human drafts, working turns, blocked prompts, or stopped panes', () => {
    vi.useFakeTimers();

    // 1. Human typing activates Draft Shield during pre-Ctrl+C cleanup window -> zero \x03, queued B waits for Draft Shield
    const fxHuman = createMockPtyFixture({
      adapterId: 'agy',
      draftWaitMs: 5_000,
      automatedWriteChunkBytes: 256,
      automatedWriteChunkDelayMs: 10,
      deliveryVerifyMs: 0,
    });
    try {
      const queuedUpdates: AutomatedSendUpdate[] = [];
      fxHuman.ptyManager.sendAutomatedMessage({
        workspaceId: fxHuman.workspace.id,
        paneId: fxHuman.pane.id,
        handoffId: 'hof_cleanup_human_a',
        taskId: 'task_a',
        text: `ABORT_ME\n${'A'.repeat(900)}\nEND`,
        submit: true,
        respectDraftShield: true,
        onUpdate: vi.fn(),
      });
      fxHuman.ptyManager.sendAutomatedMessage({
        workspaceId: fxHuman.workspace.id,
        paneId: fxHuman.pane.id,
        handoffId: 'hof_cleanup_human_b',
        taskId: 'task_b',
        text: 'QUEUED_B',
        submit: true,
        respectDraftShield: true,
        onUpdate: (u) => queuedUpdates.push(u),
      });
      vi.advanceTimersByTime(10);
      fxHuman.ptyManager.cancelDeliveriesForTask(fxHuman.workspace.id, 'task_a', 'Task deleted');
      expect(fxHuman.writes[fxHuman.writes.length - 1]).toBe(BRACKETED_PASTE.END);

      // Human types before 40ms pre-delay elapses -> cancels cleanup before \x03
      vi.advanceTimersByTime(15);
      fxHuman.ptyManager.writeInput(fxHuman.pane.id, 'my manual draft', true);
      vi.advanceTimersByTime(500);
      expect(fxHuman.writes).not.toContain('\x03');
      expect(fxHuman.writes[fxHuman.writes.length - 1]).toBe('my manual draft');
      expect(queuedUpdates[queuedUpdates.length - 1]?.deliveryStatus).toBe('waiting_draft_shield');
    } finally {
      fxHuman.close();
    }

    // 2. Pane transitions to working during cleanup window (or was already working) -> zero \x03
    const fxWorking = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 0,
    });
    try {
      fxWorking.ptyManager.sendAutomatedMessage({
        workspaceId: fxWorking.workspace.id,
        paneId: fxWorking.pane.id,
        handoffId: 'hof_cleanup_work_a',
        taskId: 'task_work',
        text: 'Cancel while waking',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      fxWorking.ptyManager.cancelDeliveriesForTask(fxWorking.workspace.id, 'task_work', 'Task deleted');
      vi.advanceTimersByTime(15);
      fxWorking.ptyManager.reportStatus(fxWorking.workspace.id, fxWorking.pane.id, 'working', 'osc');
      vi.advanceTimersByTime(300);
      expect(fxWorking.writes).toEqual(['Cancel while waking']);
      expect(fxWorking.writes).not.toContain('\x03');
    } finally {
      fxWorking.close();
    }

    // 3. Pane enters waiting_input during cleanup window -> zero \x03, queued B fails with waiting_input error
    const fxBlocked = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 0,
    });
    try {
      const queuedUpdates: AutomatedSendUpdate[] = [];
      fxBlocked.ptyManager.sendAutomatedMessage({
        workspaceId: fxBlocked.workspace.id,
        paneId: fxBlocked.pane.id,
        handoffId: 'hof_cleanup_blk_a',
        taskId: 'task_blk',
        text: 'Cancel before prompt',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      fxBlocked.ptyManager.sendAutomatedMessage({
        workspaceId: fxBlocked.workspace.id,
        paneId: fxBlocked.pane.id,
        handoffId: 'hof_cleanup_blk_b',
        taskId: 'task_blk_next',
        text: 'BLOCKED_NEXT',
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => queuedUpdates.push(u),
      });
      fxBlocked.ptyManager.cancelDeliveriesForTask(fxBlocked.workspace.id, 'task_blk', 'Task deleted');
      vi.advanceTimersByTime(15);
      fxBlocked.ptyManager.reportStatus(fxBlocked.workspace.id, fxBlocked.pane.id, 'waiting_input', 'hook', 'Approve tool?');
      vi.advanceTimersByTime(300);
      expect(fxBlocked.writes).toEqual(['Cancel before prompt']);
      expect(fxBlocked.writes).not.toContain('\x03');
      expect(queuedUpdates[queuedUpdates.length - 1]?.deliveryStatus).toBe('failed');
      expect(queuedUpdates[queuedUpdates.length - 1]?.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    } finally {
      fxBlocked.close();
    }

    // 4. Pane stops during cleanup window -> zero \x03, queued B is cancelled cleanly
    const fxStopped = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 0,
    });
    try {
      const queuedUpdates: AutomatedSendUpdate[] = [];
      fxStopped.ptyManager.sendAutomatedMessage({
        workspaceId: fxStopped.workspace.id,
        paneId: fxStopped.pane.id,
        handoffId: 'hof_cleanup_stop_a',
        taskId: 'task_stop',
        text: 'Cancel before stop',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      fxStopped.ptyManager.sendAutomatedMessage({
        workspaceId: fxStopped.workspace.id,
        paneId: fxStopped.pane.id,
        handoffId: 'hof_cleanup_stop_b',
        taskId: 'task_stop_next',
        text: 'STOPPED_NEXT',
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => queuedUpdates.push(u),
      });
      fxStopped.ptyManager.cancelDeliveriesForTask(fxStopped.workspace.id, 'task_stop', 'Task deleted');
      vi.advanceTimersByTime(15);
      fxStopped.ptyManager.stopPane(fxStopped.workspace.id, fxStopped.pane.id);
      vi.advanceTimersByTime(300);
      expect(fxStopped.writes).toEqual(['Cancel before stop']);
      expect(fxStopped.writes).not.toContain('\x03');
      expect(queuedUpdates[queuedUpdates.length - 1]?.deliveryStatus).toBe('cancelled');
    } finally {
      fxStopped.close();
    }
  });

  it('does not let post-Enter SIGWINCH resize redraws cancel delivery verification, while explicit OSC/hook and post-grace output still cancel it', () => {
    vi.useFakeTimers();

    // A. Post-Enter resize triggers non-echo TUI footer/prompt redraw (and OSC idle + redraw) inside grace ->
    // verification stays armed and silent drop still triggers 1x degraded fallback
    const retriesA: DeliveryFallbackRetryInfo[] = [];
    const fxA = createMockPtyFixture({
      adapterId: 'codex',
      deliveryVerifyMs: 400,
      resizeRedrawGraceMs: 600,
      onDeliveryFallbackRetry: (info) => retriesA.push(info),
    });
    try {
      fxA.ptyManager.reportStatus(fxA.workspace.id, fxA.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      fxA.ptyManager.sendAutomatedMessage({
        workspaceId: fxA.workspace.id,
        paneId: fxA.pane.id,
        handoffId: 'hof_resize_silent_drop',
        text: 'Line 1: implement task\nLine 2: run tests',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      // Advance past codex paste settle (~84ms) so Enter fires and verification arms
      vi.advanceTimersByTime(100);
      expect(fxA.writes[fxA.writes.length - 1]).toBe('\r');
      expect(fxA.session.deliveryVerification).toBeDefined();

      // Resize pane shortly after Enter -> emits SIGWINCH layout/footer redraw (non-echo text)
      vi.advanceTimersByTime(20);
      fxA.ptyManager.resize(fxA.pane.id, 112, 34);
      vi.advanceTimersByTime(20);
      fxA.emitOutput('Model: gpt-5.3-codex | 112x34 | Ready for prompt\n❯ \n');
      expect(fxA.session.state.status).toBe('idle');
      expect(fxA.session.deliveryVerification).toBeDefined();

      // OSC idle + footer redraw inside resize grace also keeps verification armed
      fxA.emitOutput('\x1b]7501;idle\x07Workspace ready (112x34)\n');
      expect(fxA.session.state.status).toBe('idle');
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(retriesA).toHaveLength(0);

      // Once deliveryVerifyMs expires, 1x degraded fallback fires cleanly
      vi.advanceTimersByTime(420);
      expect(retriesA).toHaveLength(1);
      expect(retriesA[0]!.handoffId).toBe('hof_resize_silent_drop');
    } finally {
      fxA.close();
    }

    // B. Explicit OSC working or hook during post-Enter resize grace STILL clears verification immediately
    const retriesB: DeliveryFallbackRetryInfo[] = [];
    const fxB = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 400,
      resizeRedrawGraceMs: 600,
      onDeliveryFallbackRetry: (info) => retriesB.push(info),
    });
    try {
      fxB.ptyManager.sendAutomatedMessage({
        workspaceId: fxB.workspace.id,
        paneId: fxB.pane.id,
        handoffId: 'hof_resize_explicit_osc',
        text: 'Line 1\nLine 2',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      vi.advanceTimersByTime(240);
      expect(fxB.writes[fxB.writes.length - 1]).toBe('\r');
      fxB.ptyManager.resize(fxB.pane.id, 108, 32);
      vi.advanceTimersByTime(20);
      // Explicit OSC working inside resize grace cancels verification immediately
      fxB.emitOutput('\x1b]7501;working\x07Thinking...\n');
      expect(fxB.session.state.status).toBe('working');
      expect(fxB.session.deliveryVerification).toBeUndefined();
      vi.advanceTimersByTime(1_000);
      expect(retriesB).toHaveLength(0);
    } finally {
      fxB.close();
    }

    // C. Substantive non-echo output AFTER resize grace expires (still inside deliveryVerifyMs) cancels verification
    const retriesC: DeliveryFallbackRetryInfo[] = [];
    const fxC = createMockPtyFixture({
      adapterId: 'codex',
      deliveryVerifyMs: 900,
      resizeRedrawGraceMs: 300,
      onDeliveryFallbackRetry: (info) => retriesC.push(info),
    });
    try {
      fxC.ptyManager.reportStatus(fxC.workspace.id, fxC.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);
      fxC.ptyManager.sendAutomatedMessage({
        workspaceId: fxC.workspace.id,
        paneId: fxC.pane.id,
        handoffId: 'hof_resize_post_grace_output',
        text: 'Line 1\nLine 2',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      vi.advanceTimersByTime(100);
      expect(fxC.writes[fxC.writes.length - 1]).toBe('\r');
      fxC.ptyManager.resize(fxC.pane.id, 104, 30);
      // Inside 300ms resize grace: redraw ignored, verification remains armed
      vi.advanceTimersByTime(50);
      fxC.emitOutput('Status bar refreshed 104x30\n');
      expect(fxC.session.deliveryVerification).toBeDefined();
      // Past 300ms resize grace (still inside 900ms verify window): substantive agent output clears verification
      vi.advanceTimersByTime(300);
      fxC.emitOutput('● Inspecting packages/daemon/src/ptyManager.ts\n');
      expect(fxC.session.deliveryVerification).toBeUndefined();
      expect(fxC.session.state.status).toBe('working');
      vi.advanceTimersByTime(1_000);
      expect(retriesC).toHaveLength(0);
    } finally {
      fxC.close();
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
      inlineAutomatedMaxBytes: 0,
      inlineAutomatedMaxLines: 0,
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
    expect(handoff.writePending).toBe(true);
    await waitFor(() => wsEvents.filter(e => e.type === 'handoff:created' && e.handoff.id === handoff.id),
      events => events.length >= 2, 2000);
    const receipts = wsEvents.filter(e => e.type === 'handoff:created' && e.handoff.id === handoff.id);
    expect(receipts.slice(0, 2)).toMatchObject([
      { handoff: { writePending: true, deliveryVersion: handoff.deliveryVersion } },
      { handoff: { deliveryStatus: 'delivered', deliveryVersion: handoff.deliveryVersion! + 1 } },
    ]);
    expect(receipts[1]).not.toHaveProperty('handoff.writePending');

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

describe('Task #66: Proactive single-line file-pointer offload & TUI idle status-bar verification hardening', () => {
  it('evaluates proactive offload thresholds cleanly across adapters, submit flags, byte/line bounds, and pointer size limits', () => {
    expect(DEFAULT_INLINE_AUTOMATED_MAX_BYTES).toBe(1536);
    expect(DEFAULT_INLINE_AUTOMATED_MAX_LINES).toBe(12);

    const exact1536 = 'a'.repeat(1536);
    const over1536 = 'a'.repeat(1537);
    const utf8Over1536 = '中'.repeat(513); // 1539 UTF-8 bytes, 513 chars
    const exact12Lines = Array.from({ length: 12 }, (_, i) => `L${i + 1}`).join('\n');
    const thirteenLinesLf = Array.from({ length: 13 }, (_, i) => `L${i + 1}`).join('\n');
    const thirteenLinesCrlf = Array.from({ length: 13 }, (_, i) => `L${i + 1}`).join('\r\n');

    for (const adapterId of ['claude', 'codex', 'agy', 'omp', 'opencode', 'gemini', 'pi']) {
      expect(shouldOffloadAutomatedDeliveryToFile({ adapterId, submit: true, text: exact1536 })).toBe(false);
      expect(shouldOffloadAutomatedDeliveryToFile({ adapterId, submit: true, text: over1536 })).toBe(true);
      expect(shouldOffloadAutomatedDeliveryToFile({ adapterId, submit: true, text: utf8Over1536 })).toBe(true);
      expect(shouldOffloadAutomatedDeliveryToFile({ adapterId, submit: true, text: exact12Lines })).toBe(false);
      expect(shouldOffloadAutomatedDeliveryToFile({ adapterId, submit: true, text: thirteenLinesLf })).toBe(true);
      expect(shouldOffloadAutomatedDeliveryToFile({ adapterId, submit: true, text: thirteenLinesCrlf })).toBe(true);
    }

    // Never offload shell panes, empty adapters, submit=false, or degraded fallback retries
    expect(shouldOffloadAutomatedDeliveryToFile({ adapterId: 'shell', submit: true, text: over1536 })).toBe(false);
    expect(shouldOffloadAutomatedDeliveryToFile({ adapterId: 'SHELL', submit: true, text: thirteenLinesLf })).toBe(false);
    expect(shouldOffloadAutomatedDeliveryToFile({ adapterId: '', submit: true, text: over1536 })).toBe(false);
    expect(shouldOffloadAutomatedDeliveryToFile({ adapterId: 'agy', submit: false, text: over1536 })).toBe(false);
    expect(
      shouldOffloadAutomatedDeliveryToFile({
        adapterId: 'agy',
        submit: true,
        text: over1536,
        isDegradedFallback: true,
      }),
    ).toBe(false);

    // Individual thresholds can be disabled via <= 0
    expect(
      shouldOffloadAutomatedDeliveryToFile({
        adapterId: 'agy',
        submit: true,
        text: over1536,
        maxBytes: 0,
        maxLines: 12,
      }),
    ).toBe(false);
    expect(
      shouldOffloadAutomatedDeliveryToFile({
        adapterId: 'agy',
        submit: true,
        text: thirteenLinesLf,
        maxBytes: 1536,
        maxLines: 0,
      }),
    ).toBe(false);

    // Proactive pointer prompt stays strictly single-line and <= 300 UTF-8 bytes
    const normalPath = '/tmp/24h-data/handoffs/hof_proactive_1.md';
    const normalPointer = buildProactiveHandoffPointerPrompt({
      handoffId: 'hof_proactive_1\nignored',
      taskId: 'task_66\r\n',
      filePath: normalPath,
    });
    expect(normalPointer).not.toMatch(/[\r\n]/);
    expect(Buffer.byteLength(normalPointer, 'utf8')).toBeLessThanOrEqual(MAX_DEGRADED_POINTER_BYTES);
    expect(normalPointer).toContain('hof_proactive_1');
    expect(normalPointer).toContain('task_66');
    expect(normalPointer).toContain(normalPath);

    const ultraLongPath = `/tmp/${'nested-dir-'.repeat(30)}hof_long.md`;
    const compactPointer = buildProactiveHandoffPointerPrompt({
      handoffId: 'hof_long',
      taskId: 'task_66',
      filePath: ultraLongPath,
    });
    expect(compactPointer).not.toMatch(/[\r\n]/);
    // Never truncates filePath even when caller supplies a >300B path directly
    expect(compactPointer).toBe(`Read: ${ultraLongPath}`);
  });

  it('proactively offloads >1536B and >12-line submit=true handoffs across Agent CLIs while keeping short, shell, and submit=false inline', () => {
    vi.useFakeTimers();

    // 1. Oversized (>1536B) and multiline (>12 lines) prompts across multiple Agent CLI adapters
    for (const adapterId of ['agy', 'claude', 'codex', 'omp'] as const) {
      const fx = createMockPtyFixture({
        adapterId,
        deliveryVerifyMs: 0,
      });
      try {
        const longBytesMsg = `HEADER_${adapterId}\n${'详细任务说明内容。'.repeat(70)}\nFOOTER_${adapterId}`;
        const multilineMsg = Array.from({ length: 15 }, (_, i) => `Step ${i + 1}: verify ${adapterId}`).join('\n');

        const res1 = fx.ptyManager.sendAutomatedMessage({
          workspaceId: fx.workspace.id,
          paneId: fx.pane.id,
          handoffId: `hof_bytes_${adapterId}`,
          taskId: 'task_66',
          text: longBytesMsg,
          submit: true,
          respectDraftShield: false,
          onUpdate: vi.fn(),
        });
        expect(res1.deliveryStatus).toBe('delivered');
        vi.advanceTimersByTime(150);

        const bytesFile = join(resolve(fx.dataDir), 'handoffs', `hof_bytes_${adapterId}.md`);
        expect(existsSync(bytesFile)).toBe(true);
        expect(readFileSync(bytesFile, 'utf8')).toBe(longBytesMsg);
        if (process.platform !== 'win32') {
          expect(statSync(bytesFile).mode & 0o777).toBe(0o600);
        }

        // Only a single-line <=300B pointer prompt + \r was written.
        // omp wraps single-line pointers in Bracketed Paste when DEC mode 2004 is enabled
        // so its file-path autocomplete never swallows Enter; other CLIs stay unbracketed.
        expect(fx.writes).toHaveLength(2);
        const pointer1 = fx.writes[0]!;
        expect(pointer1).not.toMatch(/[\r\n]/);
        const unwrappedPointer1 =
          adapterId === 'omp'
            ? pointer1.slice(BRACKETED_PASTE.START.length, -BRACKETED_PASTE.END.length)
            : pointer1;
        if (adapterId === 'omp') {
          expect(pointer1.startsWith(BRACKETED_PASTE.START)).toBe(true);
          expect(pointer1.endsWith(BRACKETED_PASTE.END)).toBe(true);
        } else {
          expect(pointer1).not.toContain(BRACKETED_PASTE.START);
        }
        expect(unwrappedPointer1).toContain(bytesFile);
        expect(Buffer.byteLength(unwrappedPointer1, 'utf8')).toBeLessThanOrEqual(
          MAX_DEGRADED_POINTER_BYTES,
        );
        expect(fx.writes[1]).toBe('\r');

        // Also verify >12 lines (<1536B) triggers proactive offload
        const writesBeforeMulti = fx.writes.length;
        const res2 = fx.ptyManager.sendAutomatedMessage({
          workspaceId: fx.workspace.id,
          paneId: fx.pane.id,
          handoffId: `hof_lines_${adapterId}`,
          taskId: 'task_66',
          text: multilineMsg,
          submit: true,
          respectDraftShield: false,
          onUpdate: vi.fn(),
        });
        expect(res2.deliveryStatus).toBe('delivered');
        vi.advanceTimersByTime(150);

        const linesFile = join(resolve(fx.dataDir), 'handoffs', `hof_lines_${adapterId}.md`);
        expect(existsSync(linesFile)).toBe(true);
        expect(readFileSync(linesFile, 'utf8')).toBe(multilineMsg);
        const multiWrites = fx.writes.slice(writesBeforeMulti);
        expect(multiWrites).toHaveLength(2);
        const pointer2 = multiWrites[0]!;
        expect(pointer2).not.toMatch(/[\r\n]/);
        const unwrappedPointer2 =
          adapterId === 'omp'
            ? pointer2.slice(BRACKETED_PASTE.START.length, -BRACKETED_PASTE.END.length)
            : pointer2;
        if (adapterId === 'omp') {
          expect(pointer2.startsWith(BRACKETED_PASTE.START)).toBe(true);
          expect(pointer2.endsWith(BRACKETED_PASTE.END)).toBe(true);
        } else {
          expect(pointer2).not.toContain(BRACKETED_PASTE.START);
        }
        expect(unwrappedPointer2).toContain(linesFile);
        expect(Buffer.byteLength(unwrappedPointer2, 'utf8')).toBeLessThanOrEqual(
          MAX_DEGRADED_POINTER_BYTES,
        );
        expect(multiWrites[1]).toBe('\r');
      } finally {
        fx.close();
      }
    }

    // 2. Short messages stay inline without creating handoff files
    const fxShort = createMockPtyFixture({ adapterId: 'agy', deliveryVerifyMs: 0 });
    try {
      const shortMsg = 'Line 1: short check\nLine 2: ok';
      fxShort.ptyManager.sendAutomatedMessage({
        workspaceId: fxShort.workspace.id,
        paneId: fxShort.pane.id,
        handoffId: 'hof_short_inline',
        text: shortMsg,
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      vi.advanceTimersByTime(300);
      expect(existsSync(join(resolve(fxShort.dataDir), 'handoffs', 'hof_short_inline.md'))).toBe(false);
      expect(fxShort.writes.slice(0, -1).join('')).toBe(formatAutomatedPtyPayload(shortMsg, true));
      expect(fxShort.writes[fxShort.writes.length - 1]).toBe('\r');
    } finally {
      fxShort.close();
    }

    // 3. Shell panes keep large multiline commands inline
    const fxShell = createMockPtyFixture({ adapterId: 'shell', deliveryVerifyMs: 0 });
    try {
      const bigShellScript = Array.from({ length: 20 }, (_, i) => `echo "line_${i}_${'x'.repeat(100)}"`).join('\n');
      fxShell.ptyManager.sendAutomatedMessage({
        workspaceId: fxShell.workspace.id,
        paneId: fxShell.pane.id,
        handoffId: 'hof_shell_inline',
        text: bigShellScript,
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      vi.advanceTimersByTime(500);
      expect(existsSync(join(resolve(fxShell.dataDir), 'handoffs', 'hof_shell_inline.md'))).toBe(false);
      expect(fxShell.writes.slice(0, -1).join('')).toBe(formatAutomatedPtyPayload(bigShellScript, true));
    } finally {
      fxShell.close();
    }

    // 4. submit: false keeps large multiline drafts inline without persisting
    const fxNoSubmit = createMockPtyFixture({ adapterId: 'agy', deliveryVerifyMs: 0 });
    try {
      const bigDraft = Array.from({ length: 18 }, (_, i) => `Draft line ${i + 1}: ${'y'.repeat(100)}`).join('\n');
      fxNoSubmit.ptyManager.sendAutomatedMessage({
        workspaceId: fxNoSubmit.workspace.id,
        paneId: fxNoSubmit.pane.id,
        handoffId: 'hof_draft_inline',
        text: bigDraft,
        submit: false,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      vi.advanceTimersByTime(500);
      expect(existsSync(join(resolve(fxNoSubmit.dataDir), 'handoffs', 'hof_draft_inline.md'))).toBe(false);
      expect(fxNoSubmit.writes.join('')).toBe(formatAutomatedPtyPayload(bigDraft, true));
      expect(fxNoSubmit.writes).not.toContain('\r');
    } finally {
      fxNoSubmit.close();
    }

    // 5. Proactive persist failure surfaces explicit failed delivery rather than silently dropping
    const fxPersistErr = createMockPtyFixture({ adapterId: 'agy', deliveryVerifyMs: 0 });
    try {
      // Block `<dataDir>/handoffs` with a regular file so mkdirSync fails cleanly
      writeFileSync(join(resolve(fxPersistErr.dataDir), 'handoffs'), 'blocker', 'utf8');
      const updates: AutomatedSendUpdate[] = [];
      const res = fxPersistErr.ptyManager.sendAutomatedMessage({
        workspaceId: fxPersistErr.workspace.id,
        paneId: fxPersistErr.pane.id,
        handoffId: 'hof_persist_fail',
        text: Array.from({ length: 16 }, (_, i) => `Line ${i + 1}`).join('\n'),
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => updates.push(u),
      });
      expect(res.deliveryStatus).toBe('failed');
      expect(res.deliveryError).toContain('Failed to persist proactive handoff file');
      expect(fxPersistErr.writes).toHaveLength(0);
    } finally {
      fxPersistErr.close();
    }
  });

  it('reuses proactively persisted fallbackPath on unacknowledged timeout without corrupting content and reports final failure after 1x retry', () => {
    vi.useFakeTimers();
    const retries: DeliveryFallbackRetryInfo[] = [];
    const unacks: DeliveryUnacknowledgedInfo[] = [];
    const updates: AutomatedSendUpdate[] = [];
    const fx = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 150,
      onDeliveryFallbackRetry: (info) => retries.push(info),
      onDeliveryUnacknowledged: (info) => unacks.push(info),
    });
    try {
      const fullPayload = Array.from(
        { length: 20 },
        (_, i) => `## Section ${i + 1}\nDetailed instructions for step ${i + 1} (${'中文说明'.repeat(10)})`,
      ).join('\n');

      const res = fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_proactive_retry_1',
        taskId: 'task_66',
        text: fullPayload,
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => updates.push(u),
      });
      expect(res.deliveryStatus).toBe('delivered');

      const expectedFile = join(resolve(fx.dataDir), 'handoffs', 'hof_proactive_retry_1.md');
      expect(existsSync(expectedFile)).toBe(true);
      expect(readFileSync(expectedFile, 'utf8')).toBe(fullPayload);

      // Advance past base submit delay (60ms) so primary pointer submits and arms verification
      vi.advanceTimersByTime(80);
      expect(fx.writes).toHaveLength(2);
      const primaryPointer = fx.writes[0]!;
      expect(primaryPointer).toContain(expectedFile);
      expect(fx.writes[1]).toBe('\r');

      // Echoing the single-line proactive pointer back must NOT falsely clear verification
      fx.emitOutput(`❯ ${primaryPointer}\n`);
      expect(fx.session.deliveryVerification).toBeDefined();
      expect(retries).toHaveLength(0);

      // Primary verify window expires -> 1x degraded retry reuses the same file without overwriting it
      vi.advanceTimersByTime(160);
      expect(retries).toHaveLength(1);
      expect(retries[0]!.fallbackPath).toBe(expectedFile);
      expect(readFileSync(expectedFile, 'utf8')).toBe(fullPayload);
      expect(retries[0]!.pointerPrompt).not.toMatch(/[\r\n]/);
      expect(Buffer.byteLength(retries[0]!.pointerPrompt, 'utf8')).toBeLessThanOrEqual(
        MAX_DEGRADED_POINTER_BYTES,
      );
      expect(retries[0]!.pointerPrompt).toContain(expectedFile);

      // Advance past retry submit (60ms) + retry verify window (150ms) -> final failed + unacknowledged callback
      vi.advanceTimersByTime(260);
      expect(retries).toHaveLength(1);
      expect(unacks).toHaveLength(1);
      expect(unacks[0]!.handoffId).toBe('hof_proactive_retry_1');
      expect(unacks[0]!.fallbackPath).toBe(expectedFile);
      expect(updates[updates.length - 1]?.deliveryStatus).toBe('failed');
      // Persisted file still holds the verbatim full payload
      expect(readFileSync(expectedFile, 'utf8')).toBe(fullPayload);

      // Never loops after final failure
      const writesAtEnd = fx.writes.length;
      vi.advanceTimersByTime(1_000);
      expect(fx.writes).toHaveLength(writesAtEnd);
      expect(retries).toHaveLength(1);
      expect(unacks).toHaveLength(1);
    } finally {
      fx.close();
    }
  });

  it('recognizes TUI idle status-bar chrome across all CLIs without misclassifying genuine agent output', () => {
    const submitted = '[24h handoff hof_66 (task_66)] Read and execute full handoff instructions in: /tmp/hof_66.md';

    // Non-substantive idle TUI bottom-bar / footer / status lines -> MUST be ignored
    const idleChromeLines = [
      '? for shortcuts',
      'shift+tab to cycle',
      'esc to cancel',
      'esc to interrupt',
      'ctrl+c to exit',
      'ctrl+o to expand',
      '? for shortcuts · shift+tab to cycle · esc to cancel',
      'Tip: Use /model to switch models',
      '💡 Tip: Press Shift+Tab to cycle approval modes',
      'accept-edits · Gemini 4 Neon · xhigh',
      'bypass permissions on',
      '⏵⏵ bypass permissions on (shift+tab to cycle)',
      '⏵⏵ accept edits on (shift+tab to cycle)',
      'plan mode',
      'auto-accept',
      'Claude Opus 4.6 · high',
      'gpt-5.3-codex · high · 82% context left',
      '43.6% ≈457k/1.05M │ Gemini 5h 98% 4h07m · 7d 71.8% 4d21h │ Claude/GPT 7d 0% 3d6h',
      'context left: 82%',
      'Context left until auto-compact: 18%',
      'tokens 12k/200k',
      'resets in 2h 15m',
      '5h limit: 98% left (resets 4h07m)',
      '╭─ accept-edits · Gemini 4 Neon · xhigh ─╮',
      '\uF126 main │ \uE702 43.6% ≈457k/1.05M',
      '\uE0B0 \uF017 4h07m │ \uE26B 98%',
      '? for shortcuts          82% context left',
      'no sandbox (see /docs) · gemini-2.5-pro (92% context left)',
      'YOLO mode (ctrl+y to toggle)',
    ];

    for (const line of idleChromeLines) {
      expect(isTuiIdleStatusChromeLine(line), `expected idle chrome: ${line}`).toBe(true);
      expect(isSubstantiveNonEchoOutput(line, submitted), `expected non-substantive: ${line}`).toBe(false);
    }

    // Genuine agent output -> MUST NEVER be suppressed (zero false negatives)
    const substantiveLines = [
      '● Reading packages/daemon/src/ptyManager.ts',
      'Thinking...',
      '• OK',
      'OK',
      '[Task: task_43]\n好的，我开始排查 ptyManager.ts',
      'Coverage is 98% on ptyManager.ts',
      'Error: ENOENT: no such file or directory',
      'diff --git a/packages/daemon/src/ptyManager.ts b/packages/daemon/src/ptyManager.ts',
      'Test Files 82 passed (82)',
      '42',
      '3/3',
      'high',
      'main',
      'Tip: Run tests with pnpm test',
      'packages/daemon/src/ptyManager.ts',
    ];

    for (const line of substantiveLines) {
      expect(isTuiIdleStatusChromeLine(line), `must NOT classify real output as chrome: ${line}`).toBe(false);
      expect(isSubstantiveNonEchoOutput(line, submitted), `expected substantive output: ${line}`).toBe(true);
    }
  });

  it('keeps deliveryVerification armed and suppresses idle->working flips during TUI status-bar refreshes while still clearing on real output or explicit signals', () => {
    vi.useFakeTimers();

    // A. Repeated TUI idle status-bar redraws (raw multi-row, CSI cursor-positioned, and OSC idle + footer)
    // must NOT clear deliveryVerification or flip pty_activity idle -> working -> triggers fallback retry & unack alert
    const retriesA: DeliveryFallbackRetryInfo[] = [];
    const unacksA: DeliveryUnacknowledgedInfo[] = [];
    const updatesA: AutomatedSendUpdate[] = [];
    const fxA = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 250,
      onDeliveryFallbackRetry: (info) => retriesA.push(info),
      onDeliveryUnacknowledged: (info) => unacksA.push(info),
    });
    try {
      fxA.ptyManager.reportStatus(fxA.workspace.id, fxA.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      fxA.ptyManager.sendAutomatedMessage({
        workspaceId: fxA.workspace.id,
        paneId: fxA.pane.id,
        handoffId: 'hof_status_bar_refresh',
        taskId: 'task_66',
        text: 'Review the latest commit on task_66',
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => updatesA.push(u),
      });

      // Advance past 60ms submit delay so verification arms
      vi.advanceTimersByTime(80);
      expect(fxA.writes[fxA.writes.length - 1]).toBe('\r');
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');

      // Emit realistic CSI-positioned multi-row TUI idle status-bar refreshes during deliveryVerifyMs
      vi.advanceTimersByTime(50);
      fxA.emitOutput(
        '\x1b[43;1H\x1b[2K\x1b[38;5;242maccept-edits · Gemini 4 Neon · xhigh\x1b[0m' +
          '\x1b[44;1H\x1b[2K43.6% ≈457k/1.05M │ Gemini 5h 98% 4h07m · 7d 71.8% 4d21h │ Claude/GPT 7d 0% 3d6h',
      );
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');

      vi.advanceTimersByTime(50);
      fxA.emitOutput('╭──────────────────────────────────╮\r\n│ ? for shortcuts · shift+tab to cycle │\r\n│ Tip: Use /model to switch models │\r\n╰──────────────────────────────────╯\r\n');
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');

      vi.advanceTimersByTime(50);
      fxA.emitOutput('\x1b]7501;idle\x07\x1b[44;1Hcontext left: 82% · tokens 12k/200k · resets in 2h 15m');
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');
      expect(retriesA).toHaveLength(0);

      // Verification expires -> 1x fallback retry triggers cleanly
      vi.advanceTimersByTime(140);
      expect(retriesA).toHaveLength(1);
      expect(retriesA[0]!.handoffId).toBe('hof_status_bar_refresh');

      // Status-bar refreshes continue during fallback verify window -> still fails cleanly to unacknowledged
      vi.advanceTimersByTime(100);
      fxA.emitOutput('\x1b[44;1H43.6% ≈457k/1.05M │ Gemini 5h 98% 4h06m');
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');

      vi.advanceTimersByTime(260);
      expect(retriesA).toHaveLength(1);
      expect(unacksA).toHaveLength(1);
      expect(unacksA[0]!.handoffId).toBe('hof_status_bar_refresh');
      expect(updatesA[updatesA.length - 1]?.deliveryStatus).toBe('failed');
    } finally {
      fxA.close();
    }

    // B. Genuine agent output mixed with a TUI footer redraw clears verification immediately
    const retriesB: DeliveryFallbackRetryInfo[] = [];
    const fxB = createMockPtyFixture({
      adapterId: 'codex',
      deliveryVerifyMs: 250,
      onDeliveryFallbackRetry: (info) => retriesB.push(info),
    });
    try {
      fxB.ptyManager.reportStatus(fxB.workspace.id, fxB.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      fxB.ptyManager.sendAutomatedMessage({
        workspaceId: fxB.workspace.id,
        paneId: fxB.pane.id,
        handoffId: 'hof_mixed_real_output',
        text: 'Inspect ptyManager.ts',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      vi.advanceTimersByTime(80);
      expect(fxB.session.deliveryVerification).toBeDefined();

      fxB.emitOutput(
        '\x1b[10;1H● Reading packages/daemon/src/ptyManager.ts\r\n' +
          '\x1b[44;1H? for shortcuts · 82% context left\r\n',
      );
      expect(fxB.session.deliveryVerification).toBeUndefined();
      expect(fxB.session.state.status).toBe('working');

      vi.advanceTimersByTime(600);
      expect(retriesB).toHaveLength(0);
    } finally {
      fxB.close();
    }

    // C. Explicit OSC/hook lifecycle signals (working, done, waiting_input, blocked) still clear immediately
    for (const signalStatus of ['working', 'done', 'waiting_input', 'blocked'] as const) {
      const retriesC: DeliveryFallbackRetryInfo[] = [];
      const fxC = createMockPtyFixture({
        adapterId: 'claude',
        deliveryVerifyMs: 200,
        onDeliveryFallbackRetry: (info) => retriesC.push(info),
      });
      try {
        fxC.ptyManager.sendAutomatedMessage({
          workspaceId: fxC.workspace.id,
          paneId: fxC.pane.id,
          handoffId: `hof_osc_${signalStatus}`,
          text: 'Run checks',
          submit: true,
          respectDraftShield: false,
          onUpdate: vi.fn(),
        });
        vi.advanceTimersByTime(80);
        expect(fxC.session.deliveryVerification).toBeDefined();

        fxC.emitOutput(`\x1b]7501;${signalStatus}\x07`);
        expect(fxC.session.deliveryVerification).toBeUndefined();
        vi.advanceTimersByTime(500);
        expect(retriesC).toHaveLength(0);
      } finally {
        fxC.close();
      }
    }
  });

  it('automatically persists handoffs to a secure short directory under deep TWENTYFOUR_DATA_DIR (>300B) without truncating paths', () => {
    vi.useFakeTimers();
    const rootTmp = makeTempDir('24h-deep-root-');
    const shortTmpBaseDir = makeTempDir('24h-s-');
    // Build a deep dataDir (>300B) where `<dataDir>/handoffs/<id>.md` alone exceeds 300 UTF-8 bytes
    const deepDataDir = join(
      rootTmp,
      'very-deep-nested-workspace-data-directory-segment-alpha-01',
      'very-deep-nested-workspace-data-directory-segment-beta-02',
      'very-deep-nested-workspace-data-directory-segment-gamma-03',
      'very-deep-nested-workspace-data-directory-segment-delta-04',
      'very-deep-nested-workspace-data-directory-segment-epsilon-05',
    );
    mkdirSync(deepDataDir, { recursive: true });
    expect(Buffer.byteLength(resolveHandoffFallbackFilePath(deepDataDir, 'hof_deep_proactive'), 'utf8')).toBeGreaterThan(
      MAX_DEGRADED_POINTER_BYTES,
    );

    const retries: DeliveryFallbackRetryInfo[] = [];
    const fx = createMockPtyFixture({
      adapterId: 'agy',
      dataDir: deepDataDir,
      shortTmpBaseDir,
      deliveryVerifyMs: 150,
      onDeliveryFallbackRetry: (info) => retries.push(info),
    });
    try {
      // 1. Proactive offload under deep dataDir -> uses shortTmpBaseDir, pointer <=300B, exact file exists
      const largeBody = Array.from({ length: 16 }, (_, i) => `Deep-dir line ${i + 1}: 完整指令内容`).join('\n');
      const resProactive = fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_deep_proactive',
        taskId: 'task_66',
        text: largeBody,
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      expect(resProactive.deliveryStatus).toBe('delivered');
      vi.advanceTimersByTime(80);
      expect(fx.writes).toHaveLength(2);
      const proactivePointer = fx.writes[0]!;
      expect(proactivePointer).not.toMatch(/[\r\n]/);
      expect(Buffer.byteLength(proactivePointer, 'utf8')).toBeLessThanOrEqual(MAX_DEGRADED_POINTER_BYTES);
      const proactiveMatch = /:\s+(\S+\.md)$/.exec(proactivePointer);
      expect(proactiveMatch).not.toBeNull();
      const proactivePath = proactiveMatch![1]!;
      expect(proactivePath.startsWith(resolve(shortTmpBaseDir))).toBe(true);
      expect(existsSync(proactivePath)).toBe(true);
      expect(readFileSync(proactivePath, 'utf8')).toBe(largeBody);
      if (process.platform !== 'win32') {
        expect(statSync(proactivePath).mode & 0o777).toBe(0o600);
      }

      // Wake pane so proactive test completes cleanly before degraded test
      fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'working', 'osc');
      fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'idle', 'osc');

      // 2. Degraded fallback on a short inline prompt under the same deep dataDir -> uses shortTmpBaseDir, <=300B, exact file exists
      const shortBody = 'Short inline task under deep dataDir\nLine 2';
      fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_deep_degraded',
        taskId: 'task_66',
        text: shortBody,
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      // Advance past agy multiline settle (220ms) + verify (150ms) -> triggers degraded fallback
      vi.advanceTimersByTime(420);
      expect(retries).toHaveLength(1);
      const retry = retries[0]!;
      expect(retry.handoffId).toBe('hof_deep_degraded');
      expect(retry.fallbackPath.startsWith(resolve(shortTmpBaseDir))).toBe(true);
      expect(existsSync(retry.fallbackPath)).toBe(true);
      expect(readFileSync(retry.fallbackPath, 'utf8')).toBe(shortBody);
      expect(retry.pointerPrompt).not.toMatch(/[\r\n]/);
      expect(Buffer.byteLength(retry.pointerPrompt, 'utf8')).toBeLessThanOrEqual(MAX_DEGRADED_POINTER_BYTES);
      expect(retry.pointerPrompt).toContain(retry.fallbackPath);
    } finally {
      fx.close();
    }
  });

  it('preserves same-row multi-column ANSI CUP/CHA status bars, spaced ratios, and bare telemetry prefixes without clearing verification', () => {
    vi.useFakeTimers();

    // Unit checks for spaced ratios and bare trailing-colon telemetry prefixes
    for (const line of [
      '12.4k / 200k (6%)',
      'tokens 12.4k / 200k',
      'context left:',
      'tokens:',
      'quota:',
      'resets in:',
      'cost:',
    ]) {
      expect(isTuiIdleStatusChromeLine(line), `expected idle chrome: ${line}`).toBe(true);
      expect(isSubstantiveNonEchoOutput(line, 'Review task'), `expected non-substantive: ${line}`).toBe(false);
    }

    const retries: DeliveryFallbackRetryInfo[] = [];
    const unacks: DeliveryUnacknowledgedInfo[] = [];
    const fx = createMockPtyFixture({
      adapterId: 'codex',
      deliveryVerifyMs: 250,
      onDeliveryFallbackRetry: (info) => retries.push(info),
      onDeliveryUnacknowledged: (info) => unacks.push(info),
    });
    try {
      fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_same_row_cup_cha',
        taskId: 'task_66',
        text: 'Inspect ptyManager.ts',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      vi.advanceTimersByTime(80);
      expect(fx.session.deliveryVerification).toBeDefined();
      expect(fx.session.state.status).toBe('idle');

      // Same-row CHA and CUP multi-column status bars must stay joined on one row and NOT clear verification
      fx.emitOutput('\x1b[44;1H\x1b[2KClaude Opus 4.6\x1b[60G82% context left');
      expect(fx.session.deliveryVerification).toBeDefined();
      expect(fx.session.state.status).toBe('idle');

      fx.emitOutput('\x1b[44;1H\x1b[2Kgpt-5.3-codex\x1b[44;20Hhigh\x1b[44;60H82% context left');
      expect(fx.session.deliveryVerification).toBeDefined();
      expect(fx.session.state.status).toBe('idle');

      fx.emitOutput('\x1b[44;1H\x1b[2K~/workspace/24hours (main)\x1b[60G43.6% ≈457k/1.05M');
      expect(fx.session.deliveryVerification).toBeDefined();
      expect(fx.session.state.status).toBe('idle');

      fx.emitOutput('\x1b[44;1H\x1b[2KClaude Opus 4.6\x1b[60G12.4k / 200k (6%)');
      expect(fx.session.deliveryVerification).toBeDefined();
      expect(fx.session.state.status).toBe('idle');

      // Verification expires cleanly -> 1x retry -> unacknowledged alert
      vi.advanceTimersByTime(260);
      expect(retries).toHaveLength(1);
      vi.advanceTimersByTime(340);
      expect(unacks).toHaveLength(1);
      expect(unacks[0]!.handoffId).toBe('hof_same_row_cup_cha');
    } finally {
      fx.close();
    }
  });

  it('coalesces split-chunk TUI status-bar writes without false confirmation while still confirming genuine standalone replies after coalesce', () => {
    vi.useFakeTimers();

    // A. Split-chunk status-bar writes stay unconfirmed and trigger fallback retry + unacknowledged alert
    const retriesA: DeliveryFallbackRetryInfo[] = [];
    const unacksA: DeliveryUnacknowledgedInfo[] = [];
    const fxA = createMockPtyFixture({
      adapterId: 'agy',
      deliveryVerifyMs: 250,
      onDeliveryFallbackRetry: (info) => retriesA.push(info),
      onDeliveryUnacknowledged: (info) => unacksA.push(info),
    });
    try {
      fxA.ptyManager.reportStatus(fxA.workspace.id, fxA.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      fxA.ptyManager.sendAutomatedMessage({
        workspaceId: fxA.workspace.id,
        paneId: fxA.pane.id,
        handoffId: 'hof_split_status_chunks',
        taskId: 'task_66',
        text: 'Check status bar handling',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      vi.advanceTimersByTime(80);
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');

      // Split 1: `'context left:'` followed by `' 82%'`
      fxA.emitOutput('context left:');
      vi.advanceTimersByTime(15);
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');
      fxA.emitOutput(' 82%');
      vi.advanceTimersByTime(45);
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');

      // Split 2: `'\x1b[44;1H\x1b[2KClaude Opus 4.6'` followed by `'\x1b[60G82% context left'`
      fxA.emitOutput('\x1b[44;1H\x1b[2KClaude Opus 4.6');
      vi.advanceTimersByTime(15);
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');
      fxA.emitOutput('\x1b[60G82% context left');
      vi.advanceTimersByTime(45);
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');

      // Split 3: `'tokens:'` followed by `' 12,345'`
      fxA.emitOutput('tokens:');
      vi.advanceTimersByTime(10);
      fxA.emitOutput(' 12,345');
      vi.advanceTimersByTime(45);
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');

      // Split 4: empty-visible CSI row prefix followed by same-row CUP cells
      fxA.emitOutput('\x1b[44;1H\x1b[2K');
      vi.advanceTimersByTime(5);
      fxA.emitOutput('gpt-5.3-codex\x1b[44;20Hhigh\x1b[44;60H82% context left');
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');
      expect(retriesA).toHaveLength(0);

      // Primary verify timer expires -> 1x degraded fallback -> unacknowledged alert
      vi.advanceTimersByTime(120);
      expect(retriesA).toHaveLength(1);
      vi.advanceTimersByTime(360);
      expect(unacksA).toHaveLength(1);
      expect(unacksA[0]!.handoffId).toBe('hof_split_status_chunks');
    } finally {
      fxA.close();
    }

    // B. Genuine standalone model reply `'Claude Opus 4.6'` (no companion chunk) still confirms cleanly after coalesceMs
    const retriesB: DeliveryFallbackRetryInfo[] = [];
    const fxB = createMockPtyFixture({
      adapterId: 'codex',
      deliveryVerifyMs: 250,
      onDeliveryFallbackRetry: (info) => retriesB.push(info),
    });
    try {
      fxB.ptyManager.reportStatus(fxB.workspace.id, fxB.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      fxB.ptyManager.sendAutomatedMessage({
        workspaceId: fxB.workspace.id,
        paneId: fxB.pane.id,
        handoffId: 'hof_standalone_model_reply',
        text: 'Which model are you?',
        submit: true,
        respectDraftShield: false,
        onUpdate: vi.fn(),
      });
      vi.advanceTimersByTime(80);
      expect(fxB.session.deliveryVerification).toBeDefined();

      // Model name arrives without trailing newline -> deferred briefly, then confirms after coalesceMs (40ms)
      fxB.emitOutput('Claude Opus 4.6');
      expect(fxB.session.deliveryVerification).toBeDefined();
      vi.advanceTimersByTime(50);
      expect(fxB.session.deliveryVerification).toBeUndefined();
      expect(fxB.session.state.status).toBe('working');

      vi.advanceTimersByTime(500);
      expect(retriesB).toHaveLength(0);
    } finally {
      fxB.close();
    }
  });

  it('fails explicitly without writing >300B pointers when both dataDir and shortTmpBaseDir are deep, and rejects pre-existing symlinks at shortBaseDir', () => {
    vi.useFakeTimers();
    const rootTmp = makeTempDir('24h-both-deep-');
    const deepDataDir = join(
      rootTmp,
      'deep-data-dir-segment-alpha-000000000000000000000000000001',
      'deep-data-dir-segment-beta-0000000000000000000000000000002',
      'deep-data-dir-segment-gamma-000000000000000000000000000003',
      'deep-data-dir-segment-delta-000000000000000000000000000004',
      'deep-data-dir-segment-epsilon-0000000000000000000000000005',
    );
    const deepShortTmpDir = join(
      rootTmp,
      'deep-short-tmp-segment-alpha-00000000000000000000000000001',
      'deep-short-tmp-segment-beta-000000000000000000000000000002',
      'deep-short-tmp-segment-gamma-00000000000000000000000000003',
      'deep-short-tmp-segment-delta-00000000000000000000000000004',
      'deep-short-tmp-segment-epsilon-000000000000000000000000005',
    );
    mkdirSync(deepDataDir, { recursive: true });
    mkdirSync(deepShortTmpDir, { recursive: true });

    // Case 1: Both dataDir AND shortTmpBaseDir exceed the 300B pointer budget
    const retriesDeep: DeliveryFallbackRetryInfo[] = [];
    const unacksDeep: DeliveryUnacknowledgedInfo[] = [];
    const fxDeep = createMockPtyFixture({
      adapterId: 'agy',
      dataDir: deepDataDir,
      shortTmpBaseDir: deepShortTmpDir,
      deliveryVerifyMs: 120,
      onDeliveryFallbackRetry: (info) => retriesDeep.push(info),
      onDeliveryUnacknowledged: (info) => unacksDeep.push(info),
    });
    try {
      // 1a. Proactive offload refuses to write >300B pointer -> fails explicitly with 0 PTY writes
      const proactiveUpdates: AutomatedSendUpdate[] = [];
      const largeBody = Array.from({ length: 16 }, (_, i) => `Oversized line ${i + 1}`).join('\n');
      const proactiveRes = fxDeep.ptyManager.sendAutomatedMessage({
        workspaceId: fxDeep.workspace.id,
        paneId: fxDeep.pane.id,
        handoffId: 'hof_both_deep_proactive',
        taskId: 'task_66',
        text: largeBody,
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => proactiveUpdates.push(u),
      });
      expect(proactiveRes.deliveryStatus).toBe('failed');
      expect(proactiveRes.deliveryError).toContain('300-byte');
      expect(fxDeep.writes).toHaveLength(0);
      expect(existsSync(resolveHandoffFallbackFilePath(deepDataDir, 'hof_both_deep_proactive'))).toBe(false);

      // 1b. Degraded fallback on a short inline prompt also fails explicitly without writing >300B pointer
      const degradedUpdates: AutomatedSendUpdate[] = [];
      const shortBody = 'Short inline prompt\nLine 2';
      const degradedRes = fxDeep.ptyManager.sendAutomatedMessage({
        workspaceId: fxDeep.workspace.id,
        paneId: fxDeep.pane.id,
        handoffId: 'hof_both_deep_degraded',
        taskId: 'task_66',
        text: shortBody,
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => degradedUpdates.push(u),
      });
      expect(degradedRes.deliveryStatus).toBe('delivered');
      // Advance past agy 220ms settle so primary inline prompt + \r are written
      vi.advanceTimersByTime(240);
      const writesAfterPrimary = fxDeep.writes.length;
      expect(fxDeep.writes[writesAfterPrimary - 1]).toBe('\r');

      // Advance past 120ms verify window -> degraded fallback fails cleanly with 0 extra PTY writes
      vi.advanceTimersByTime(160);
      expect(fxDeep.writes).toHaveLength(writesAfterPrimary);
      expect(retriesDeep).toHaveLength(0);
      expect(unacksDeep).toHaveLength(1);
      expect(unacksDeep[0]!.handoffId).toBe('hof_both_deep_degraded');
      expect(unacksDeep[0]!.reason).toContain('300-byte');
      expect(degradedUpdates[degradedUpdates.length - 1]?.deliveryStatus).toBe('failed');
    } finally {
      fxDeep.close();
    }

    // Case 2: Pre-existing symlink at shortBaseDir is rejected cleanly without writing through symlink
    if (process.platform !== 'win32') {
      const shortTmpBaseDir = makeTempDir('24h-sym-');
      const attackerTarget = makeTempDir('24h-evil-');
      const uidPart = typeof process.getuid === 'function' ? `-${process.getuid()}` : '';
      const symlinkPath = join(shortTmpBaseDir, `24h-hof${uidPart}`);
      symlinkSync(attackerTarget, symlinkPath);

      const retriesSym: DeliveryFallbackRetryInfo[] = [];
      const unacksSym: DeliveryUnacknowledgedInfo[] = [];
      const fxSym = createMockPtyFixture({
        adapterId: 'agy',
        dataDir: deepDataDir,
        shortTmpBaseDir,
        deliveryVerifyMs: 120,
        onDeliveryFallbackRetry: (info) => retriesSym.push(info),
        onDeliveryUnacknowledged: (info) => unacksSym.push(info),
      });
      try {
        // 2a. Proactive offload rejects symlinked shortBaseDir
        const resSym = fxSym.ptyManager.sendAutomatedMessage({
          workspaceId: fxSym.workspace.id,
          paneId: fxSym.pane.id,
          handoffId: 'hof_symlink_proactive',
          taskId: 'task_66',
          text: Array.from({ length: 16 }, (_, i) => `Secret line ${i + 1}`).join('\n'),
          submit: true,
          respectDraftShield: false,
          onUpdate: vi.fn(),
        });
        expect(resSym.deliveryStatus).toBe('failed');
        expect(resSym.deliveryError).toContain('unsafe directory');
        expect(fxSym.writes).toHaveLength(0);
        expect(existsSync(join(attackerTarget, 'handoffs', 'hof_symlink_proactive.md'))).toBe(false);

        // 2b. Degraded fallback also rejects symlinked shortBaseDir and reports unacknowledged
        fxSym.ptyManager.sendAutomatedMessage({
          workspaceId: fxSym.workspace.id,
          paneId: fxSym.pane.id,
          handoffId: 'hof_symlink_degraded',
          taskId: 'task_66',
          text: 'Short secret prompt\nLine 2',
          submit: true,
          respectDraftShield: false,
          onUpdate: vi.fn(),
        });
        vi.advanceTimersByTime(400);
        expect(retriesSym).toHaveLength(0);
        expect(unacksSym).toHaveLength(1);
        expect(unacksSym[0]!.handoffId).toBe('hof_symlink_degraded');
        expect(unacksSym[0]!.reason).toContain('unsafe directory');
        expect(existsSync(join(attackerTarget, 'handoffs', 'hof_symlink_degraded.md'))).toBe(false);
      } finally {
        fxSym.close();
      }
    }
  });
});

describe('Task #135: omp bracketed single-line submit, status-bar/wrapped-echo filtering, and bounded Enter retry', () => {
  it('wraps omp/pi single-line autocomplete-triggering prompts (including offload pointers) in Bracketed Paste and relaxes settle delay without affecting plain prompts or other adapters', () => {
    const pointer =
      '[24h handoff hof_135 (task_49ed2cc5ebbd)] Read and execute full handoff instructions in: /tmp/24hours/handoffs/hof_135.md';

    for (const adapterId of ['omp', 'pi'] as const) {
      expect(shouldBracketAutomatedPtyPayload(pointer, true, adapterId)).toBe(true);
      expect(formatAutomatedPtyPayload(pointer, true, adapterId)).toBe(
        `${BRACKETED_PASTE.START}${pointer}${BRACKETED_PASTE.END}`,
      );
      expect(shouldBracketAutomatedPtyPayload(pointer, false, adapterId)).toBe(false);
      expect(formatAutomatedPtyPayload(pointer, false, adapterId)).toBe(pointer);

      // Other omp trailing autocomplete triggers (@mention, #issue, path, /slash, URI) also bracket cleanly
      for (const triggerPrompt of [
        'Review #135',
        'Inspect @ptyManager.ts',
        'Check ./packages/daemon/src/ptyManager.ts',
        'Check C:\\repo\\handoffs\\hof_135.md',
        'Run /compact',
      ]) {
        expect(shouldBracketAutomatedPtyPayload(triggerPrompt, true, adapterId)).toBe(true);
      }

      // Plain single-line prompts stay unbracketed at baseDelayMs
      expect(shouldBracketAutomatedPtyPayload('Check the result', true, adapterId)).toBe(false);
      expect(formatAutomatedPtyPayload('Check the result', true, adapterId)).toBe(
        'Check the result',
      );
      expect(
        computePromptSubmitDelayMs({
          adapterId,
          baseDelayMs: 60,
          text: 'Check the result',
          bracketedPasteEnabled: true,
        }),
      ).toBe(60);

      // Bracketed single-line pointers get >=120ms settle window (and <=150ms when <=256B)
      const pointerDelay = computePromptSubmitDelayMs({
        adapterId,
        baseDelayMs: 60,
        text: pointer,
        bracketedPasteEnabled: true,
      });
      expect(pointerDelay).toBeGreaterThanOrEqual(120);
      expect(pointerDelay).toBeLessThanOrEqual(150);
    }

    // Other adapters keep single-line pointers unbracketed at baseDelayMs
    for (const adapterId of ['agy', 'claude', 'codex', 'gemini'] as const) {
      expect(shouldBracketAutomatedPtyPayload(pointer, true, adapterId)).toBe(false);
      expect(formatAutomatedPtyPayload(pointer, true, adapterId)).toBe(pointer);
      expect(
        computePromptSubmitDelayMs({
          adapterId,
          baseDelayMs: 60,
          text: pointer,
          bracketedPasteEnabled: true,
        }),
      ).toBe(60);
    }
  });

  it('filters omp bottom status-bar chrome and soft-wrapped/cropped input echoes while preserving genuine agent output', () => {
    const pointer =
      '[24h handoff hof_7e9c12e4f421 (task_49ed2cc5ebbd)] Read and execute full handoff instructions in: /tmp/24hours/handoffs/hof_7e9c12e4f421.md';

    // Real omp 19.4.x status-bar lines (Unicode, deep worktree >80 chars, NerdFont Supplementary PUA-A, single-cell redraws)
    const ompChromeLines = [
      'π · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 📁 ~/personal/project/24hours · ⑂ main · ◫ 39.7%/500K ⟲ · $9.51',
      '─── π · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 📁 ~/personal/project/24hours · ⑂ main · ◫ 39.7%/500K ⟲ · $9.51 ───',
      'π · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 🌳 ~/personal/project/24hours/.24hours/worktrees/task-49ed2cc5ebbd-omp-delivered-c5ebbd · ⑂ 24h/omp-delivered-c5ebbd* · ◫ 41.2%/500K ⟲ · $9.52',
      '\u{F0D57} · \uEC19 GPT-6.2 Sol · ChatGPT \uF0E7 · \uF115 ~/personal/project/24hours · \uF126 main · \uE70F 39.7%/500K \u{F0068} · \uF155 $9.51',
      'π · ⬢ Claude Opus 4.6 · Anthropic · 📁 ~/repo · ⑂ main +2 -1 · ◫ 12.4%/200K · (sub)',
      '📁 ~/personal/project/24hours · ⑂ main',
      '◫ 39.7%/500K ⟲',
      '📁 ~/personal/project/24hours',
      '⑂ main',
      '◉ GPT-6.2 Sol',
      'ChatGPT ⚡',
    ];

    for (const line of ompChromeLines) {
      expect(isTuiIdleStatusChromeLine(line), `expected omp idle chrome: ${line}`).toBe(true);
      expect(isSubstantiveNonEchoOutput(line, pointer), `expected non-substantive: ${line}`).toBe(
        false,
      );
    }

    // Soft-wrapped 2-line / 3-line omp input box echoes, cropped ellipsis echoes, and autocomplete item echo
    const wrappedEchoFrames = [
      '──────────────────────────────────────────────────────────────────────────────\n' +
        '› [24h handoff hof_7e9c12e4f421 (task_49ed2cc5ebbd)] Read and execute full\n' +
        '  handoff instructions in: /tmp/24hours/handoffs/hof_7e9c12e4f421.md\n' +
        '──────────────────────────────────────────────────────────────────────────────\n' +
        'π · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 📁 ~/personal/project/24hours · ⑂ main · ◫ 39.7%/500K ⟲ · $9.51',
      '╭────────────────────────────────────────────────────────────────────────╮\n' +
        '│ › [24h handoff hof_7e9c12e4f421 (task_49ed2cc5ebbd)] Read and execute │\n' +
        '│   full handoff instructions in: /tmp/24hours/handoffs/hof_7e9c12e4f42 │\n' +
        '│   1.md                                                                │\n' +
        '╰────────────────────────────────────────────────────────────────────────╯',
      '▍ …handoff instructions in: /tmp/24hours/handoffs/hof_7e9c12e4f421.md',
      '› [24h handoff hof_7e9c12e4f421 (task_49ed2cc5ebbd)] Read and execute full\n' +
        '  handoff instructions in: /tmp/24hours/handoffs/hof_7e9c12e4f421.md\n' +
        '  hof_7e9c12e4f421.md',
    ];

    for (const frame of wrappedEchoFrames) {
      expect(isSubstantiveNonEchoOutput(frame, pointer), `expected wrapped echo: ${frame}`).toBe(
        false,
      );
    }

    // Genuine assistant output (including bare `π`, `ChatGPT`, `⚡ Done`, cost prose, and mixed echo+output) MUST stay substantive
    const genuineOutputs = [
      '● Reading /tmp/24hours/handoffs/hof_7e9c12e4f421.md',
      'OK',
      'Done',
      '⚡ Done',
      'π',
      'ChatGPT',
      'The total cost is $9.51 on branch main',
      '◉ Reading packages/daemon/src/ptyManager.ts',
      '📁 Found 3 files in ~/personal/project/24hours',
      '› [24h handoff hof_7e9c12e4f421 (task_49ed2cc5ebbd)] Read and execute full\n' +
        '  handoff instructions in: /tmp/24hours/handoffs/hof_7e9c12e4f421.md\n' +
        '● Inspecting packages/daemon/src/ptyManager.ts',
    ];

    for (const output of genuineOutputs) {
      expect(
        isSubstantiveNonEchoOutput(output, pointer),
        `must NOT suppress genuine output: ${output}`,
      ).toBe(true);
    }
  });

  it('recovers swallowed Enter on omp via bounded \\r retry without duplicating the buffered pointer, and respects Draft Shield / waiting_input / working guards', () => {
    vi.useFakeTimers();

    // Case A: omp echoes split-chunk wrapped pointer + bottom status bar without submitting;
    // verification stays armed (status remains idle), fires 1 bounded \r retry (no duplicate pointer),
    // and clears immediately when omp emits substantive output.
    const retriesA: DeliveryFallbackRetryInfo[] = [];
    const unacksA: DeliveryUnacknowledgedInfo[] = [];
    const updatesA: AutomatedSendUpdate[] = [];
    const fxA = createMockPtyFixture({
      adapterId: 'omp',
      deliveryVerifyMs: 200,
      onDeliveryFallbackRetry: (info) => retriesA.push(info),
      onDeliveryUnacknowledged: (info) => unacksA.push(info),
    });
    try {
      // Simulate unbracketed omp pane (or autocomplete-swallowed Enter) in pty_activity idle
      fxA.session.bracketedPaste.feed(BRACKETED_PASTE.DISABLE);
      fxA.ptyManager.reportStatus(fxA.workspace.id, fxA.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      const largeHandoff = Array.from(
        { length: 18 },
        (_, i) => `Step ${i + 1}: verify omp automated delivery and status bar filtering`,
      ).join('\n');

      const res = fxA.ptyManager.sendAutomatedMessage({
        workspaceId: fxA.workspace.id,
        paneId: fxA.pane.id,
        handoffId: 'hof_omp_swallow_recover',
        taskId: 'task_135',
        text: largeHandoff,
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => updatesA.push(u),
      });
      expect(res.deliveryStatus).toBe('delivered');
      expect(fxA.writes).toHaveLength(1);
      const sentPointer = fxA.writes[0]!;
      const splitPoint = sentPointer.length - 5; // split across two rows leaving short tail e.g. `er.md`
      const row1 = sentPointer.slice(0, splitPoint);
      const row2 = sentPointer.slice(splitPoint);

      // Before Enter fires, omp echoes wrapped Row 1 in its composer
      vi.advanceTimersByTime(20);
      fxA.emitOutput(`\x1b[40;1H\x1b[2K› ${row1}`);
      expect(fxA.session.state.status).toBe('idle');

      // Primary Enter fires at 60ms -> verification arms
      vi.advanceTimersByTime(60);
      expect(fxA.writes).toEqual([sentPointer, '\r']);
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');

      // omp swallows primary Enter and redraws bottom status bar + split-chunk short tail row2
      vi.advanceTimersByTime(40);
      fxA.emitOutput(
        '\x1b[43;1H\x1b[2Kπ · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 📁 ~/personal/project/24hours · ⑂ main · ◫ 39.7%/500K ⟲ · $9.51',
      );
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');

      vi.advanceTimersByTime(20);
      fxA.emitOutput(`\x1b[41;1H\x1b[2K│ ${row2} │`);
      expect(fxA.session.deliveryVerification).toBeDefined();
      expect(fxA.session.state.status).toBe('idle');

      // Verify window expires -> bounded \r retry #1 fires WITHOUT duplicating sentPointer
      vi.advanceTimersByTime(160);
      expect(fxA.writes).toEqual([sentPointer, '\r', '\r']);
      expect(retriesA).toHaveLength(0);
      expect(unacksA).toHaveLength(0);
      expect(fxA.session.deliveryVerification).toBeDefined();

      // omp now submits the buffered pointer and emits substantive output
      vi.advanceTimersByTime(30);
      fxA.emitOutput('\x1b[10;1H● Reading handoff instructions...\r\n');
      expect(fxA.session.deliveryVerification).toBeUndefined();
      expect(fxA.session.state.status).toBe('working');

      // Advance well past verify windows -> zero duplicate \r, zero fallback, zero unack alert
      vi.advanceTimersByTime(2_000);
      expect(fxA.writes).toEqual([sentPointer, '\r', '\r']);
      expect(retriesA).toHaveLength(0);
      expect(unacksA).toHaveLength(0);
      expect(updatesA[updatesA.length - 1]?.deliveryStatus).toBe('delivered');
    } finally {
      fxA.close();
    }

    // Case B: Guardrails — Draft Shield human typing, waiting_input, and immediate substantive output
    // each prevent ANY retry \r from being sent.
    for (const guardKind of ['draft_shield', 'waiting_input', 'substantive_immediate'] as const) {
      const fxG = createMockPtyFixture({
        adapterId: 'omp',
        draftWaitMs: 5_000,
        deliveryVerifyMs: 180,
      });
      try {
        fxG.ptyManager.reportStatus(fxG.workspace.id, fxG.pane.id, 'idle', 'pty_activity');
        vi.advanceTimersByTime(600);

        fxG.ptyManager.sendAutomatedMessage({
          workspaceId: fxG.workspace.id,
          paneId: fxG.pane.id,
          handoffId: `hof_omp_guard_${guardKind}`,
          taskId: 'task_135',
          text: Array.from({ length: 16 }, (_, i) => `Guard check line ${i + 1}`).join('\n'),
          submit: true,
          respectDraftShield: true,
          onUpdate: vi.fn(),
        });

        // Advance past 120ms omp bracketed single-line settle so primary \r fires
        vi.advanceTimersByTime(140);
        expect(fxG.writes).toHaveLength(2);
        expect(fxG.writes[1]).toBe('\r');
        expect(fxG.session.deliveryVerification).toBeDefined();

        if (guardKind === 'draft_shield') {
          fxG.ptyManager.writeInput(fxG.pane.id, 'u', true);
        } else if (guardKind === 'waiting_input') {
          fxG.ptyManager.reportStatus(
            fxG.workspace.id,
            fxG.pane.id,
            'waiting_input',
            'hook',
            'Approve tool?',
          );
        } else {
          fxG.emitOutput('● Starting review of task_135\r\n');
        }

        const writesAfterGuard = fxG.writes.length;
        vi.advanceTimersByTime(2_000);
        expect(fxG.writes, `guard "${guardKind}" must not send extra \\r`).toHaveLength(
          writesAfterGuard,
        );
      } finally {
        fxG.close();
      }
    }
  });

  it('transitions a persistently unacknowledged omp offload handoff to failed with alert after bounded Enter retries without duplicating the echoed pointer', async () => {
    const dataDir = makeTempDir('24h-omp-unack-e2e-');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
      deliveryVerifyMs: 100,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'OMP Unack E2E',
      repoPath: initTempGitRepo(),
      worktreeEnabled: false,
      draftWaitMs: 0,
      panes: [
        {
          name: 'Review A',
          role: 'review',
          adapterId: 'omp',
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = ws.panes[0]!;
    const task = daemon.store.createTask(ws.id, {
      title: 'Verify omp unacknowledged failure alert',
      description: 'Ensure persistent omp swallowed Enter marks handoff failed and alerts',
      status: 'review',
    });

    daemon.ptyManager.getPaneState(pane);
    const session = daemon.ptyManager['sessions'].get(pane.id)!;
    const writes: string[] = [];
    let echoedPointer = '';
    session.ptyProcess = {
      pid: process.pid,
      write: (chunk: string) => {
        writes.push(chunk);
        if (chunk !== '\r') {
          echoedPointer = chunk
            .replaceAll(BRACKETED_PASTE.START, '')
            .replaceAll(BRACKETED_PASTE.END, '');
          const mid = Math.floor(echoedPointer.length / 2);
          // Simulate async PTY echo of omp's soft-wrapped 2-line input box + bottom status bar
          queueMicrotask(() => {
            daemon.ptyManager['handlePtyOutput'](
              session,
              `\x1b[40;1H\x1b[2K› ${echoedPointer.slice(0, mid)}\r\n` +
                `  ${echoedPointer.slice(mid)}\r\n` +
                '────────────────────────────────────────────────────────────\r\n' +
                'π · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 📁 ~/personal/project/24hours · ⑂ main · ◫ 39.7%/500K ⟲ · $9.51\r\n',
            );
          });
        } else {
          // Simulate omp swallowing Enter and only redrawing its bottom status bar
          queueMicrotask(() => {
            daemon.ptyManager['handlePtyOutput'](
              session,
              '\x1b[43;1H\x1b[2Kπ · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 📁 ~/personal/project/24hours · ⑂ main · ◫ 39.7%/500K ⟲ · $9.51',
            );
          });
        }
      },
      kill: vi.fn(),
    } as unknown as NonNullable<typeof session.ptyProcess>;
    session.state.pid = process.pid;
    session.bracketedPaste.feed(BRACKETED_PASTE.ENABLE);
    daemon.ptyManager.reportStatus(ws.id, pane.id, 'idle', 'pty_activity');

    const fullHandoff = Array.from(
      { length: 18 },
      (_, i) => `Review checklist item ${i + 1}: verify omp delivery state machine`,
    ).join('\n');

    const handoff = await daemon.orchestrator.sendToPane(ws.id, pane.id, {
      taskId: task.id,
      text: fullHandoff,
      kind: 'review',
      submit: true,
      respectDraftShield: false,
    });
    expect(handoff.deliveryStatus).toBe('delivered');

    // Wait for bounded Enter retries (2x) + final unacknowledged failure & alert
    const unackAlert = await waitFor(
      () =>
        daemon.store
          .listAlerts(ws.id)
          .find((a) => a.paneId === pane.id && a.taskId === task.id && a.kind === 'pane_stalled'),
      (a) => Boolean(a),
      3_000,
    );
    expect(unackAlert).toBeDefined();
    expect(unackAlert!.title).toContain('Review A');
    expect(unackAlert!.message).toContain(handoff.id);

    // Wait past extra window to prove strictly bounded retries (never loops)
    const writesAtFailure = writes.length;
    await delay(260);
    expect(writes).toHaveLength(writesAtFailure);

    // Exactly 1 bracketed pointer write (never duplicated onto uncommitted input) + 1 primary \r + 2 bounded retry \r
    const fallbackPath = join(resolve(dataDir), 'handoffs', `${handoff.id}.md`);
    expect(existsSync(fallbackPath)).toBe(true);
    expect(readFileSync(fallbackPath, 'utf8')).toBe(handoff.message);
    const pointerWrites = writes.filter((w) => w.includes(fallbackPath));
    expect(pointerWrites).toHaveLength(1);
    expect(pointerWrites[0]!.startsWith(BRACKETED_PASTE.START)).toBe(true);
    expect(pointerWrites[0]!.endsWith(BRACKETED_PASTE.END)).toBe(true);
    expect(writes.filter((w) => w === '\r')).toHaveLength(3);

    // Handoff must NOT silently remain delivered — explicitly marked failed with alert & task event
    const finalHandoff = daemon.store.getHandoff(handoff.id);
    expect(finalHandoff?.deliveryStatus).toBe('failed');
    expect(finalHandoff?.deliveryError).toContain(handoff.id);
    expect(session.state.status).toBe('idle');

    const taskEvents = daemon.store.listTaskEvents(task.id);
    expect(
      taskEvents.some((ev) => ev.payload?.unacknowledged === true && ev.payload?.handoffId === handoff.id),
    ).toBe(true);
  });

  it('falls back to a single bracketed degraded pointer after 1 bounded Enter retry when an inline omp prompt is silently dropped with zero echo', () => {
    vi.useFakeTimers();
    const retries: DeliveryFallbackRetryInfo[] = [];
    const unacks: DeliveryUnacknowledgedInfo[] = [];
    const updates: AutomatedSendUpdate[] = [];
    const fx = createMockPtyFixture({
      adapterId: 'omp',
      deliveryVerifyMs: 150,
      onDeliveryFallbackRetry: (info) => retries.push(info),
      onDeliveryUnacknowledged: (info) => unacks.push(info),
    });
    try {
      fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_omp_silent_drop',
        taskId: 'task_135',
        text: 'Line 1: check omp silent drop\nLine 2: verify fallback closure',
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => updates.push(u),
      });

      // Advance past omp multiline settle (150ms) -> primary \r fires, zero echo emitted
      vi.advanceTimersByTime(170);
      expect(fx.writes[fx.writes.length - 1]).toBe('\r');
      const writesAfterPrimary = fx.writes.length;

      // Verify window 1 expires -> 1 bounded \r retry (no fallback yet)
      vi.advanceTimersByTime(160);
      expect(fx.writes).toHaveLength(writesAfterPrimary + 1);
      expect(fx.writes[fx.writes.length - 1]).toBe('\r');
      expect(retries).toHaveLength(0);

      // Verify window 2 expires with still zero echo -> 1x degraded single-line bracketed pointer fallback
      vi.advanceTimersByTime(160);
      expect(retries).toHaveLength(1);
      expect(retries[0]!.handoffId).toBe('hof_omp_silent_drop');
      const fallbackPayload = fx.writes[fx.writes.length - 1]!;
      expect(fallbackPayload.startsWith(BRACKETED_PASTE.START)).toBe(true);
      expect(fallbackPayload.endsWith(BRACKETED_PASTE.END)).toBe(true);

      // Advance past fallback settle (120ms) + fallback verify window (150ms) -> explicit failed + unacknowledged alert
      vi.advanceTimersByTime(320);
      expect(retries).toHaveLength(1);
      expect(unacks).toHaveLength(1);
      expect(unacks[0]!.handoffId).toBe('hof_omp_silent_drop');
      expect(updates[updates.length - 1]?.deliveryStatus).toBe('failed');

      // Strictly bounded: never retries again
      const writesAtEnd = fx.writes.length;
      vi.advanceTimersByTime(1_000);
      expect(fx.writes).toHaveLength(writesAtEnd);
    } finally {
      fx.close();
    }
  });

  it('does not swallow genuine standalone short replies (OK/Done) after partial pre-submit echo, preventing duplicate Enter or fallback', () => {
    vi.useFakeTimers();

    const cases = [
      {
        name: 'plain OK with CRLF',
        prompt: 'Please reply with OK',
        partialEcho: '› Please reply with ',
        reply: 'OK\r\n',
      },
      {
        name: 'plain Done with CRLF',
        prompt: 'Please reply with Done',
        partialEcho: '› Please reply with ',
        reply: 'Done\r\n',
      },
      {
        name: 'CSI-positioned standalone OK reply',
        prompt: 'Please reply with OK',
        partialEcho: '\x1b[40;1H\x1b[2K› Please reply with ',
        reply: '\x1b[10;1H\x1b[2KOK\r\n',
      },
      {
        name: 'CSI-positioned bullet reply',
        prompt: 'Please reply with OK',
        partialEcho: '\x1b[40;1H\x1b[2K› Please reply with ',
        reply: '\x1b[10;1H• OK\r\n',
      },
      {
        name: 'CSI-positioned Done. with trailing period',
        prompt: 'Please reply with Done.',
        partialEcho: '\x1b[40;1H\x1b[2K› Please reply with ',
        reply: '\x1b[10;1H\x1b[2KDone.\r\n',
      },
      {
        name: 'Chinese no-space prompt followed by CSI-positioned OK reply',
        prompt: '核对当前任务完成之后请只回复OK',
        partialEcho: '\x1b[40;1H\x1b[2K› 核对当前任务完成之后请只回复',
        reply: '\x1b[10;1H\x1b[2KOK\r\n',
      },
      {
        name: 'Chinese no-space prompt followed by plain OK reply',
        prompt: '核对当前任务完成之后请只回复OK',
        partialEcho: '› 核对当前任务完成之后请只回复',
        reply: 'OK\r\n',
      },
    ];

    for (const c of cases) {
      const retries: DeliveryFallbackRetryInfo[] = [];
      const unacks: DeliveryUnacknowledgedInfo[] = [];
      const fx = createMockPtyFixture({
        adapterId: 'omp',
        deliveryVerifyMs: 200,
        onDeliveryFallbackRetry: (info) => retries.push(info),
        onDeliveryUnacknowledged: (info) => unacks.push(info),
      });
      try {
        fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'idle', 'pty_activity');
        vi.advanceTimersByTime(600);

        fx.ptyManager.sendAutomatedMessage({
          workspaceId: fx.workspace.id,
          paneId: fx.pane.id,
          handoffId: `hof_short_reply_${c.name.replace(/\W+/g, '_')}`,
          taskId: 'task_135',
          text: c.prompt,
          submit: true,
          respectDraftShield: false,
          onUpdate: vi.fn(),
        });

        // Pre-submit partial echo leaves word-boundary tail ('OK' / 'Done')
        vi.advanceTimersByTime(20);
        fx.emitOutput(c.partialEcho);
        expect(fx.session.state.status).toBe('idle');

        // Primary Enter fires -> verification arms
        vi.advanceTimersByTime(60);
        expect(fx.writes).toEqual([c.prompt, '\r']);
        expect(fx.session.deliveryVerification).toBeDefined();

        // Agent genuinely replies with standalone short word -> MUST clear verification immediately
        vi.advanceTimersByTime(20);
        fx.emitOutput(c.reply);
        expect(fx.session.deliveryVerification, `case "${c.name}" must confirm reply`).toBeUndefined();
        expect(fx.session.state.status, `case "${c.name}" must transition to working`).toBe(
          'working',
        );

        // Zero duplicate \r, zero degraded fallback, zero unack alert
        vi.advanceTimersByTime(2_000);
        expect(fx.writes, `case "${c.name}" must not send duplicate \\r`).toEqual([c.prompt, '\r']);
        expect(retries).toHaveLength(0);
        expect(unacks).toHaveLength(0);
      } finally {
        fx.close();
      }
    }
  });

  it('preserves wrapped echoContinuationTail across bounded Enter retries so post-retry tail redraws still settle to failed with alert', () => {
    vi.useFakeTimers();
    const retries: DeliveryFallbackRetryInfo[] = [];
    const unacks: DeliveryUnacknowledgedInfo[] = [];
    const updates: AutomatedSendUpdate[] = [];
    const fx = createMockPtyFixture({
      adapterId: 'omp',
      deliveryVerifyMs: 180,
      onDeliveryFallbackRetry: (info) => retries.push(info),
      onDeliveryUnacknowledged: (info) => unacks.push(info),
    });
    try {
      fx.session.bracketedPaste.feed(BRACKETED_PASTE.DISABLE);
      fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_omp_retry_tail_keep',
        taskId: 'task_135',
        text: Array.from({ length: 16 }, (_, i) => `Retry tail preservation line ${i + 1}`).join(
          '\n',
        ),
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => updates.push(u),
      });

      const sentPointer = fx.writes[0]!;
      const splitPoint = sentPointer.length - 5; // leaves mid-token tail e.g. `ep.md`
      const row1 = sentPointer.slice(0, splitPoint);
      const row2 = sentPointer.slice(splitPoint);

      // Before Enter: only Row 1 echoed (Row 2 has NOT been redrawn yet)
      vi.advanceTimersByTime(20);
      fx.emitOutput(`\x1b[40;1H\x1b[2K› ${row1}`);
      expect(fx.session.state.status).toBe('idle');

      // Primary Enter fires -> verification arms
      vi.advanceTimersByTime(60);
      expect(fx.writes).toEqual([sentPointer, '\r']);
      expect(fx.session.deliveryVerification).toBeDefined();

      // Verify window 1 expires -> bounded \r retry #1 fires (must retain continuation tail!)
      vi.advanceTimersByTime(200);
      expect(fx.writes).toEqual([sentPointer, '\r', '\r']);
      expect(fx.session.deliveryVerification).toBeDefined();
      expect(fx.session.state.status).toBe('idle');

      // Short wrapped tail arrives ONLY AFTER retry #1 (both CSI non-framed mid-token & box-framed)
      vi.advanceTimersByTime(30);
      fx.emitOutput(`\x1b[41;1H\x1b[2K  ${row2}`);
      expect(fx.session.deliveryVerification).toBeDefined();
      expect(fx.session.state.status).toBe('idle');

      // Verify window 2 expires -> bounded \r retry #2 fires; repeated tail diff-redraw stays filtered
      vi.advanceTimersByTime(170);
      expect(fx.writes).toEqual([sentPointer, '\r', '\r', '\r']);
      fx.emitOutput(`\x1b[41;1H\x1b[2K│ ${row2} │`);
      expect(fx.session.deliveryVerification).toBeDefined();
      expect(fx.session.state.status).toBe('idle');

      // Verify window 3 expires -> explicitly fails with unacknowledged alert (zero duplicate pointer)
      vi.advanceTimersByTime(200);
      expect(fx.writes).toEqual([sentPointer, '\r', '\r', '\r']);
      expect(retries).toHaveLength(0);
      expect(unacks).toHaveLength(1);
      expect(unacks[0]!.handoffId).toBe('hof_omp_retry_tail_keep');
      expect(updates[updates.length - 1]?.deliveryStatus).toBe('failed');
      expect(fx.session.state.status).toBe('idle');
    } finally {
      fx.close();
    }
  });

  it('reuses lastWrappedEchoTail after pre-submit full wrap consumption across first swallowed Enter and repeated same-window tail redraws', () => {
    vi.useFakeTimers();
    const retries: DeliveryFallbackRetryInfo[] = [];
    const unacks: DeliveryUnacknowledgedInfo[] = [];
    const updates: AutomatedSendUpdate[] = [];
    const fx = createMockPtyFixture({
      adapterId: 'omp',
      deliveryVerifyMs: 180,
      onDeliveryFallbackRetry: (info) => retries.push(info),
      onDeliveryUnacknowledged: (info) => unacks.push(info),
    });
    try {
      fx.session.bracketedPaste.feed(BRACKETED_PASTE.DISABLE);
      fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_omp_r2_preconsumed_r2',
        taskId: 'task_135',
        text: Array.from({ length: 16 }, (_, i) => `Pre-consumed tail redraw line ${i + 1}`).join(
          '\n',
        ),
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => updates.push(u),
      });

      const sentPointer = fx.writes[0]!;
      const splitPoint = sentPointer.length - 5; // leaves short tail e.g. `r2.md`
      const row1 = sentPointer.slice(0, splitPoint);
      const row2 = sentPointer.slice(splitPoint);

      // Pre-submit echoes BOTH Row 1 and Row 2 (consuming active echoContinuationTail to '' before Enter)
      vi.advanceTimersByTime(15);
      fx.emitOutput(`\x1b[40;1H\x1b[2K› ${row1}`);
      vi.advanceTimersByTime(15);
      fx.emitOutput(`\x1b[41;1H\x1b[2K  ${row2}`);
      expect(fx.session.state.status).toBe('idle');

      // Primary Enter fires -> armDeliveryVerification must fall back to lastWrappedEchoTail
      vi.advanceTimersByTime(50);
      expect(fx.writes).toEqual([sentPointer, '\r']);
      expect(fx.session.deliveryVerification).toBeDefined();

      // Primary Enter swallowed -> omp diff-redraws ONLY Row 2 TWICE inside the SAME first verify window
      vi.advanceTimersByTime(30);
      fx.emitOutput(`\x1b[41;1H\x1b[2K  ${row2}`);
      expect(fx.session.deliveryVerification).toBeDefined();
      expect(fx.session.state.status).toBe('idle');

      vi.advanceTimersByTime(30);
      fx.emitOutput(`\x1b[41;1H\x1b[2K  ${row2}`);
      expect(fx.session.deliveryVerification).toBeDefined();
      expect(fx.session.state.status).toBe('idle');

      // Bounded Enter retry #1 and #2 fire, then explicitly settles to failed + unacknowledged alert
      vi.advanceTimersByTime(140);
      expect(fx.writes).toEqual([sentPointer, '\r', '\r']);
      vi.advanceTimersByTime(200);
      expect(fx.writes).toEqual([sentPointer, '\r', '\r', '\r']);
      vi.advanceTimersByTime(200);
      expect(fx.writes).toEqual([sentPointer, '\r', '\r', '\r']);
      expect(retries).toHaveLength(0);
      expect(unacks).toHaveLength(1);
      expect(unacks[0]!.handoffId).toBe('hof_omp_r2_preconsumed_r2');
      expect(updates[updates.length - 1]?.deliveryStatus).toBe('failed');
      expect(fx.session.state.status).toBe('idle');
    } finally {
      fx.close();
    }
  });

  it('handles cross-platform spaced paths in omp status-bar chrome and single-line pointer bracketing without false-matching prose', () => {
    const spacedMacPointer =
      '[24h handoff hof_mac_135 (task_135)] Read and execute full handoff instructions in: /Volumes/Work/Library/Application Support/24hours/handoffs/hof_mac_135.md';
    const spacedWinPointer =
      '[24h handoff hof_win_135 (task_135)] Read and execute full handoff instructions in: C:\\Users\\Jane Doe\\AppData\\Local\\24hours\\handoffs\\hof_win_135.md';
    const spacedTildePointer =
      '[24h handoff hof_tilde_135] Read and execute full handoff in: ~/My Projects/24hours/handoffs/hof_tilde_135.md';

    // 1. Spaced macOS Application Support / Windows / tilde handoff pointers MUST wrap in Bracketed Paste on omp/pi
    for (const adapterId of ['omp', 'pi'] as const) {
      for (const ptr of [spacedMacPointer, spacedWinPointer, spacedTildePointer]) {
        expect(shouldBracketAutomatedPtyPayload(ptr, true, adapterId), ptr).toBe(true);
        expect(formatAutomatedPtyPayload(ptr, true, adapterId)).toBe(
          `${BRACKETED_PASTE.START}${ptr}${BRACKETED_PASTE.END}`,
        );
        expect(
          computePromptSubmitDelayMs({
            adapterId,
            baseDelayMs: 60,
            text: ptr,
            bracketedPasteEnabled: true,
          }),
        ).toBeGreaterThanOrEqual(120);
      }

      // Quoted bash commands & trailing prose after a path MUST remain unbracketed
      expect(
        shouldBracketAutomatedPtyPayload(
          'printf \'%s\' HUMAN_ENTER_CLEAN > "/tmp/24h/human-enter-result.txt"',
          true,
          adapterId,
        ),
      ).toBe(false);
      expect(
        shouldBracketAutomatedPtyPayload('Review /tmp/foo and summarize', true, adapterId),
      ).toBe(false);
    }

    // 2. Spaced cross-platform working directories in omp status bars MUST be recognized as idle chrome
    const spacedChromeLines = [
      'π · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 📁 ~/My Projects/24hours · ⑂ main · ◫ 39.7%/500K ⟲ · $9.51',
      'π · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 📁 ~/Library/Application Support/24hours · ⑂ main · ◫ 39.7%/500K ⟲ · $9.51',
      'π · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 📁 C:\\Users\\Jane Doe\\Projects\\24hours · ⑂ main · ◫ 39.7%/500K ⟲ · $9.51',
      'π · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 📁 /Volumes/My Drive/Work Projects/24hours · ⑂ main · ◫ 39.7%/500K ⟲ · $9.51',
      '📁 ~/My Projects/24hours (main)',
      '📁 C:\\Users\\Jane Doe\\Projects\\24hours',
    ];
    for (const line of spacedChromeLines) {
      expect(isTuiIdleStatusChromeLine(line), `expected spaced path chrome: ${line}`).toBe(true);
      expect(isSubstantiveNonEchoOutput(line, spacedMacPointer)).toBe(false);
    }

    // 3. Prose containing icons, path-prefixed result summaries, slash words, and un-iconed paths MUST NOT be suppressed
    const nonChromeLines = [
      '📁 Found 3 files',
      '📁 Found 3 files in ~/My Projects/24hours',
      '📁 C:\\Users\\Jane Doe\\Projects\\24hours: 3 files',
      '📁 /tmp/repo — 3 files',
      '📁 ~/My Projects/24hours – 2 modified',
      '/help shows available commands here',
      '~/My Projects/24hours',
      'C:\\Users\\Jane Doe\\Projects\\24hours',
    ];
    for (const line of nonChromeLines) {
      expect(isTuiIdleStatusChromeLine(line), `must NOT classify as chrome: ${line}`).toBe(false);
      expect(isSubstantiveNonEchoOutput(line, spacedMacPointer)).toBe(true);
    }
  });

  it('never appends a duplicate degraded pointer when a short inline omp prompt was already echoed, settling cleanly to failed + alert after bounded Enter retries', () => {
    vi.useFakeTimers();
    const retries: DeliveryFallbackRetryInfo[] = [];
    const unacks: DeliveryUnacknowledgedInfo[] = [];
    const updates: AutomatedSendUpdate[] = [];
    const fx = createMockPtyFixture({
      adapterId: 'omp',
      deliveryVerifyMs: 150,
      onDeliveryFallbackRetry: (info) => retries.push(info),
      onDeliveryUnacknowledged: (info) => unacks.push(info),
    });
    try {
      fx.ptyManager.reportStatus(fx.workspace.id, fx.pane.id, 'idle', 'pty_activity');
      vi.advanceTimersByTime(600);

      const inlinePrompt = 'Review the changes in ./README.md';
      const res = fx.ptyManager.sendAutomatedMessage({
        workspaceId: fx.workspace.id,
        paneId: fx.pane.id,
        handoffId: 'hof_omp_inline_echoed',
        taskId: 'task_135',
        text: inlinePrompt,
        submit: true,
        respectDraftShield: false,
        onUpdate: (u) => updates.push(u),
      });
      expect(res.deliveryStatus).toBe('delivered');
      expect(fx.writes).toHaveLength(1);
      expect(fx.writes[0]).toBe(`${BRACKETED_PASTE.START}${inlinePrompt}${BRACKETED_PASTE.END}`);

      // omp echoes the inline prompt in its input box + status bar before Enter fires
      vi.advanceTimersByTime(30);
      fx.emitOutput(
        `\x1b[40;1H\x1b[2K› ${inlinePrompt}\r\n` +
          'π · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 📁 ~/My Projects/24hours · ⑂ main · ◫ 39.7%/500K ⟲ · $9.51\r\n',
      );
      expect(fx.session.state.status).toBe('idle');

      // Advance past 120ms bracketed single-line settle -> primary \r fires
      vi.advanceTimersByTime(110);
      expect(fx.writes).toEqual([
        `${BRACKETED_PASTE.START}${inlinePrompt}${BRACKETED_PASTE.END}`,
        '\r',
      ]);
      expect(fx.session.deliveryVerification).toBeDefined();

      // omp keeps swallowing Enter and redrawing status bar -> retry #1, retry #2, then explicit failed + alert
      vi.advanceTimersByTime(160);
      expect(fx.writes).toHaveLength(3);
      expect(fx.writes[2]).toBe('\r');
      fx.emitOutput(
        '\x1b[43;1H\x1b[2Kπ · ◉ GPT-6.2 Sol · ChatGPT ⚡ · 📁 ~/My Projects/24hours · ⑂ main · ◫ 39.7%/500K ⟲ · $9.51',
      );

      vi.advanceTimersByTime(160);
      expect(fx.writes).toHaveLength(4);
      expect(fx.writes[3]).toBe('\r');

      vi.advanceTimersByTime(180);
      // Strictly NO degraded fallback pointer written onto the echoed inline prompt, NO fallback file created
      expect(fx.writes).toEqual([
        `${BRACKETED_PASTE.START}${inlinePrompt}${BRACKETED_PASTE.END}`,
        '\r',
        '\r',
        '\r',
      ]);
      expect(retries).toHaveLength(0);
      expect(unacks).toHaveLength(1);
      expect(unacks[0]!.handoffId).toBe('hof_omp_inline_echoed');
      expect(unacks[0]!.fallbackPath).toBeUndefined();
      expect(updates[updates.length - 1]?.deliveryStatus).toBe('failed');
      expect(existsSync(join(resolve(fx.dataDir), 'handoffs', 'hof_omp_inline_echoed.md'))).toBe(
        false,
      );

      // Strictly bounded: never retries again
      vi.advanceTimersByTime(1_000);
      expect(fx.writes).toHaveLength(4);
    } finally {
      fx.close();
    }
  });
});
