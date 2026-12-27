import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  BRACKETED_PASTE,
  DEFAULT_CLI_ADAPTERS,
  composePaneSystemPrompt,
  type HandoffEvent,
  type PaneBufferResponse,
  type PaneConfig,
} from '@24hours/shared';
import {
  BracketedPasteTracker,
  CliScanner,
  DaemonStore,
  LATEST_SCHEMA_VERSION,
  PtyManager,
  ScrollbackBuffer,
  ensureDarwinSpawnHelperExecutable,
  formatAutomatedPtyPayload,
  openDaemonDatabase,
  resolveDarwinLsofExecutable,
  resolvePaneLogFilePath,
  resolvePanePromptRuleDir,
  resolvePaneSessionDir,
  startDaemonServer,
  type DaemonServerHandle,
} from '../src/index.js';
import { DatabaseSync } from 'node:sqlite';
import * as execUtil from '../src/execUtil.js';
import {
  computePromptSubmitDelayMs,
  type AutomatedSendOptions,
  type AutomatedSendUpdate,
} from '../src/ptyManager.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(): string {
  const repoDir = makeTempDir('24h-w1-pty-repo-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@24hours.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', '24hours Test'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# PTY Test\n', 'utf8');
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
    await delay(intervalMs);
    last = await check();
  }
  return last;
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function createRawPtyProbe(
  adapterId: 'omp' | 'pi',
  draftWaitMs?: number,
  options?: { startupDelayMs?: number },
) {
  const dataDir = makeTempDir('24h-bp-pty-');
  const probeScript = join(dataDir, 'bp-probe.mjs');
  const capturePrefix = join(dataDir, 'captured-stdin-');
  const startupDelayMs = Math.max(0, Math.floor(options?.startupDelayMs ?? 0));
  writeFileSync(
    probeScript,
    `
import { renameSync, writeFileSync } from 'node:fs';
const startupDelayMs = ${startupDelayMs};
if (startupDelayMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, startupDelayMs));
}
const captureFile = ${JSON.stringify(capturePrefix)} + process.pid + '.json';
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
let input = '';
process.stdin.on('data', (chunk) => {
  input += chunk;
  writeFileSync(captureFile + '.tmp', JSON.stringify(input), 'utf8');
  renameSync(captureFile + '.tmp', captureFile);
});
process.stdout.write('\\x1b[?2004hRAW_PTY_READY ' + process.pid + '\\n');
`,
    'utf8',
  );

  // The probe gets its executable and script path after the adapter's CLI flags.
  const isWindows = process.platform === 'win32';
  const command = join(dataDir, isWindows ? 'bp-probe.cmd' : 'bp-probe');
  writeFileSync(
    command,
    isWindows
      ? '@echo off\r\n:args\r\nif not "%~3"=="" (\r\n  shift\r\n  goto args\r\n)\r\n"%~1" "%~2"\r\n'
      : '#!/bin/sh\nwhile [ "$#" -gt 2 ]; do shift; done\nexec "$1" "$2"\n',
    { mode: 0o755 },
  );

  const daemon = await startDaemonServer({
    port: 0,
    dataDir,
    dbPath: ':memory:',
    enablePatrolScheduler: false,
    enableAutoStartPanes: false,
    // Isolate raw Bracketed Paste framing & large-chunk replay mechanics from proactive file offload
    inlineAutomatedMaxBytes: 0,
    inlineAutomatedMaxLines: 0,
  });
  handles.push(daemon);
  const ws = daemon.store.createWorkspace({
    name: 'BP PTY WS',
    repoPath: initTempGitRepo(),
    worktreeEnabled: false,
    draftWaitMs,
    panes: [
      {
        name: 'BP Probe',
        role: 'custom',
        adapterId,
        command,
        args: [process.execPath, probeScript],
        permissionScope: 'workspace-write',
        autoRestart: false,
        persistent: false,
        order: 0,
      },
    ],
  });
  const paneId = ws.panes[0].id;

  let lastProbePid: number | undefined;
  async function waitForReady(): Promise<number> {
    const probePid = await waitFor(
      () => {
        if (!daemon.ptyManager.isBracketedPasteEnabled(paneId)) return undefined;
        const lines = daemon.ptyManager.getPaneBuffer(paneId, 4).lines;
        for (let i = lines.length - 1; i >= 0; i--) {
          const ready = /^RAW_PTY_READY (\d+)$/.exec(lines[i]);
          if (ready) return Number(ready[1]);
        }
        return undefined;
      },
      (pid) => pid !== undefined && pid !== lastProbePid,
      5_000,
    );
    expect(probePid).toBeDefined();
    expect(probePid).not.toBe(lastProbePid);
    lastProbePid = probePid;
    return probePid!;
  }

  function readInput(pid: number): string {
    const file = `${capturePrefix}${pid}.json`;
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : '';
  }

  return { daemon, dataDir, workspaceId: ws.id, paneId, waitForReady, readInput };
}

async function startRawPtyProbe(adapterId: 'omp' | 'pi', draftWaitMs?: number) {
  const probe = await createRawPtyProbe(adapterId, draftWaitMs);
  probe.daemon.ptyManager.startPane(probe.workspaceId, probe.paneId);
  return { ...probe, pid: await probe.waitForReady() };
}

function observePtyWrites(daemon: DaemonServerHandle, paneId: string) {
  const session = daemon.ptyManager['sessions'].get(paneId)!;
  const proc = session.ptyProcess!;
  const write = proc.write.bind(proc);
  const times: { monotonicMs: number; epochMs: number; lastSubmitAtMs: number }[] = [];
  // Observe daemon writes independently of when the child is scheduled to read them.
  const spy = vi.spyOn(proc, 'write').mockImplementation((input) => {
    times.push({
      monotonicMs: performance.now(),
      epochMs: Date.now(),
      lastSubmitAtMs: session.lastPromptSubmitAtMs,
    });
    write(input);
  });
  return { session, spy, times };
}

describe('Wave 1 Bracketed Paste tracking & multiline framing', () => {
  it('tracks \\x1b[?2004h / \\x1b[?2004l across arbitrary chunk boundaries and wraps multiline payloads', () => {
    const tracker = new BracketedPasteTracker();
    expect(tracker.isEnabled()).toBe(false);

    // Split \x1b[?2004h across 3 chunks
    expect(tracker.feed('boot \x1b[?')).toBe(false);
    expect(tracker.feed('200')).toBe(false);
    expect(tracker.feed('4h ready')).toBe(true);
    expect(tracker.isEnabled()).toBe(true);

    // Multiline wrapped when enabled; single-line untouched
    expect(formatAutomatedPtyPayload('line1\nline2', true)).toBe(
      `${BRACKETED_PASTE.START}line1\nline2${BRACKETED_PASTE.END}`,
    );
    expect(formatAutomatedPtyPayload('single line', true)).toBe('single line');
    expect(formatAutomatedPtyPayload('line1\nline2', false)).toBe('line1\nline2');

    // Disable split across chunks
    expect(tracker.feed('\x1b[?20')).toBe(true);
    expect(tracker.feed('04l')).toBe(false);
    expect(tracker.isEnabled()).toBe(false);
  });

  it.each(['omp', 'pi'] as const)('gives %s multiline prompts with attachments time to settle', (adapterId) => {
    const options = { adapterId, baseDelayMs: 60, bracketedPasteEnabled: true };
    const delayFor = (text: string) => computePromptSubmitDelayMs({ ...options, text });
    expect(delayFor('Review the patch')).toBe(60);

    const prompt = 'Review the patch\nUse the current HEAD';
    const multilineDelay = delayFor(prompt);
    expect(multilineDelay).toBeGreaterThanOrEqual(150);

    const attachmentPath = `/repo/${'artifacts/verification/'.repeat(32)}review.txt`;
    const withAttachment = `${prompt}\n\n[Attachments (1)]\n- [file] review.txt -> ${attachmentPath}`;
    expect(delayFor(withAttachment)).toBeGreaterThan(multilineDelay);
    expect(delayFor(withAttachment)).toBeLessThan(500);
  });

  it('keeps shell submits immediate except for bracketed multiline pastes', () => {
    const shell = { adapterId: 'shell', baseDelayMs: DEFAULT_CLI_ADAPTERS.shell.promptSubmitDelayMs ?? 40 };
    const longLine = 'x'.repeat(20_000);
    expect(computePromptSubmitDelayMs({ ...shell, text: longLine, bracketedPasteEnabled: true })).toBe(0);
    expect(computePromptSubmitDelayMs({ ...shell, text: `${longLine}\nnext`, bracketedPasteEnabled: false })).toBe(0);
    expect(computePromptSubmitDelayMs({ ...shell, text: 'first\nnext', bracketedPasteEnabled: true })).toBeGreaterThanOrEqual(80);
  });

  it('scales bracketed paste waits by UTF-8 bytes and logical line breaks up to 500ms', () => {
    const options = { adapterId: 'codex', baseDelayMs: 60, bracketedPasteEnabled: true };
    const delayFor = (text: string) => computePromptSubmitDelayMs({ ...options, text });
    expect(delayFor('é'.repeat(128))).toBe(60);
    const longerDelay = delayFor('é'.repeat(129));
    expect(longerDelay).toBeGreaterThanOrEqual(80);
    expect(longerDelay).toBe(delayFor('x'.repeat(258)));
    expect(delayFor('é'.repeat(512))).toBeGreaterThan(longerDelay);
    expect(delayFor('é'.repeat(10_000))).toBe(500);

    const threeLinesDelay = delayFor('a\nb\nc');
    expect(threeLinesDelay).toBeGreaterThan(delayFor('a\nb c'));
    expect(delayFor('a\r\nb\r\nc')).toBe(threeLinesDelay);
    expect(delayFor('a\rb\rc')).toBe(threeLinesDelay);
    expect(computePromptSubmitDelayMs({ ...options, baseDelayMs: 95, text: 'a\nb' })).toBeGreaterThanOrEqual(95);
  });

  it('scales very long unbracketed text with a positive base delay', () => {
    const options = { adapterId: 'pi', baseDelayMs: 60, bracketedPasteEnabled: false };
    const delayFor = (text: string) => computePromptSubmitDelayMs({ ...options, text });
    expect(delayFor('x'.repeat(1_024))).toBe(60);
    const longerDelay = delayFor('x'.repeat(2_048));
    expect(longerDelay).toBeGreaterThan(60);
    expect(delayFor('x'.repeat(4_096))).toBeGreaterThan(longerDelay);
    expect(delayFor('x'.repeat(20_000))).toBe(500);
  });

  it('keeps long single-line submits immediate with a non-positive base delay', () => {
    const options = { adapterId: 'pi', text: 'x'.repeat(20_000) };
    expect(computePromptSubmitDelayMs({ ...options, baseDelayMs: -5, bracketedPasteEnabled: false })).toBe(0);
    expect(computePromptSubmitDelayMs({ ...options, baseDelayMs: 0, bracketedPasteEnabled: true })).toBe(0);
  });

  it('frames a multiline prompt with attachments and delays Enter in a real PTY', async () => {
    const { daemon, dataDir, workspaceId, paneId, pid, readInput } = await startRawPtyProbe('pi');

    const name = `${'review-evidence-'.repeat(8)}summary.txt`;
    const path = join(dataDir, name);
    writeFileSync(path, 'review details\n', 'utf8');

    const { session, spy, times } = observePtyWrites(daemon, paneId);
    try {
      const handoff = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
        text: 'first line\nsecond line',
        attachments: [{ id: 'review-evidence', kind: 'file', name, path }],
        submit: true,
        respectDraftShield: false,
      });
      expect(handoff.message).toContain(path);
      const payload = `${BRACKETED_PASTE.START}${handoff.message}${BRACKETED_PASTE.END}`;
      const expectedDelayMs = computePromptSubmitDelayMs({
        baseDelayMs: DEFAULT_CLI_ADAPTERS.pi.promptSubmitDelayMs ?? 40,
        adapterId: 'pi',
        text: handoff.message,
        bracketedPasteEnabled: true,
      });
      expect(handoff.deliveryStatus).toBe('delivered');
      expect(spy.mock.calls).toEqual([[payload]]);
      expect(session.lastPromptSubmitAtMs).toBe(0);

      const expected = `${payload}\r`;
      expect(await waitFor(() => readInput(pid), (input) => input === expected, 2_000)).toBe(expected);
      expect(spy.mock.calls).toEqual([[payload], ['\r']]);
      expect(times[1].monotonicMs - times[0].monotonicMs).toBeGreaterThanOrEqual(expectedDelayMs - 5);
      expect(session.lastPromptSubmitAtMs).toBeGreaterThanOrEqual(times[1].epochMs);
    } finally {
      spy.mockRestore();
    }
  });

  it('serializes a large attachment paste and a short follow-up in a real omp PTY', async () => {
    const { daemon, dataDir, workspaceId, paneId, pid, readInput } = await startRawPtyProbe('omp');
    const path = join(dataDir, 'review-evidence.txt');
    writeFileSync(path, 'review details\n', 'utf8');
    const { session, spy, times } = observePtyWrites(daemon, paneId);
    try {
      const first = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
        text: `${'x'.repeat(127)}\n`.repeat((18 * 1024) / 128),
        attachments: [{ id: 'review-evidence', kind: 'file', name: 'review-evidence.txt', path }],
        respectDraftShield: false,
      });
      expect(first.deliveryStatus).toBe('delivered');
      expect(first.message).toContain(path);
      const paste = `${BRACKETED_PASTE.START}${first.message}${BRACKETED_PASTE.END}`;

      // Exercise the production chunked-write + submit timer on a real PTY by sending within the paste window.
      await delay(110);
      const second = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
        text: 'Check the result',
        respectDraftShield: false,
      });
      expect(second.deliveryStatus).toBe('queued');
      expect(second.deliveredAt).toBeUndefined();
      expect(daemon.store.getHandoff(second.id)?.deliveryStatus).toBe('queued');
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(spy.mock.calls.every(([chunk]) => String(chunk) !== '\r')).toBe(true);
      expect(spy.mock.calls.map(([chunk]) => String(chunk)).join('')).not.toContain(second.message);
      expect(session.lastPromptSubmitAtMs).toBe(0);

      const expected = `${paste}\r${second.message}\r`;
      expect(await waitFor(() => readInput(pid), (input) => input === expected, 2_000)).toBe(expected);
      const written = spy.mock.calls.map(([chunk]) => String(chunk));
      const firstEnterIdx = written.indexOf('\r');
      expect(firstEnterIdx).toBeGreaterThan(1);
      const pasteChunks = written.slice(0, firstEnterIdx);
      expect(pasteChunks.join('')).toBe(paste);
      expect(pasteChunks.every((chunk) => Buffer.byteLength(chunk, 'utf8') <= 512)).toBe(true);
      expect(written.slice(firstEnterIdx)).toEqual(['\r', second.message, '\r']);
      expect(times[firstEnterIdx].monotonicMs - times[firstEnterIdx - 1].monotonicMs).toBeGreaterThanOrEqual(495);
      const baseDelayMs = DEFAULT_CLI_ADAPTERS.omp.promptSubmitDelayMs ?? 40;
      const secondWriteIdx = firstEnterIdx + 1;
      const secondEnterIdx = firstEnterIdx + 2;
      expect(times[secondEnterIdx].monotonicMs - times[secondWriteIdx].monotonicMs).toBeGreaterThanOrEqual(baseDelayMs - 5);
      expect(times[secondWriteIdx].lastSubmitAtMs).toBeGreaterThanOrEqual(times[firstEnterIdx].epochMs);
      expect(times[secondWriteIdx].lastSubmitAtMs).toBeLessThanOrEqual(times[secondWriteIdx].epochMs);
      expect(session.lastPromptSubmitAtMs).toBeGreaterThanOrEqual(times[secondEnterIdx].epochMs);
      expect(session.lastPromptSubmitAtMs).toBeLessThanOrEqual(Date.now());
      const delivered = daemon.store.getHandoff(second.id);
      expect(delivered?.deliveryStatus).toBe('delivered');
      expect(Date.parse(delivered!.deliveredAt!)).toBeGreaterThanOrEqual(times[secondWriteIdx].epochMs);
    } finally {
      spy.mockRestore();
    }
  });

  it('delivers an eligible prompt ahead of an independent idle wait', async () => {
    const { daemon, workspaceId, paneId, pid, readInput } = await startRawPtyProbe('omp');
    daemon.ptyManager.reportStatus(workspaceId, paneId, 'working', 'hook');
    const waiting = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
      text: 'Run after idle',
      waitForIdle: true,
      respectDraftShield: false,
    });
    expect(waiting.deliveryStatus).toBe('waiting_idle');

    const immediate = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
      text: 'Run now',
      respectDraftShield: false,
    });
    expect(immediate.deliveryStatus).toBe('delivered');

    daemon.ptyManager.reportStatus(workspaceId, paneId, 'idle', 'hook');
    expect(daemon.store.getHandoff(waiting.id)?.deliveryStatus).toBe('waiting_idle');
    const expected = `${immediate.message}\r${waiting.message}\r`;
    expect(await waitFor(() => readInput(pid), (input) => input === expected, 2_000)).toBe(expected);
    expect(daemon.store.getHandoff(waiting.id)?.deliveryStatus).toBe('delivered');
  });

  it('delivers eligible independent waiters before prompts queued during a submit', async () => {
    const { daemon, workspaceId, paneId, pid, readInput } = await startRawPtyProbe('omp', 3_000);
    daemon.ptyManager.reportStatus(workspaceId, paneId, 'working', 'hook');
    const idleWaiter = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
      text: 'after idle',
      waitForIdle: true,
      respectDraftShield: false,
    });
    expect(idleWaiter.deliveryStatus).toBe('waiting_idle');

    const draft = 'human draft ';
    expect(daemon.ptyManager.writeInput(paneId, draft)).toBe(true);
    const draftWaiter = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
      text: 'after draft',
    });
    expect(draftWaiter.deliveryStatus).toBe('waiting_draft_shield');

    const immediate = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
      text: `run now\n${'x'.repeat(12 * 1024)}`,
      respectDraftShield: false,
    });
    expect(immediate.deliveryStatus).toBe('delivered');
    const later = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
      text: 'later',
      respectDraftShield: false,
    });
    expect(later.deliveryStatus).toBe('queued');

    // Release both waiters during the paste delay, before the draft waiter's timer fires.
    daemon.store.updateWorkspace(workspaceId, { draftWaitMs: 0 });
    daemon.ptyManager.reportStatus(workspaceId, paneId, 'idle', 'hook');
    const paste = `${BRACKETED_PASTE.START}${immediate.message}${BRACKETED_PASTE.END}`;
    const expected = `${draft}${paste}\r${idleWaiter.message}\r${draftWaiter.message}\r${later.message}\r`;
    expect(await waitFor(() => readInput(pid), (input) => input === expected, 2_000)).toBe(expected);
    for (const handoff of [idleWaiter, draftWaiter, later]) {
      expect(daemon.store.getHandoff(handoff.id)?.deliveryStatus).toBe('delivered');
    }
  });

  it('keeps queued input in order while the head waits for the draft shield and idle', async () => {
    const { daemon, workspaceId, paneId, pid, readInput } = await startRawPtyProbe('omp', 350);
    const updateSpy = vi.spyOn(daemon.store, 'updateHandoff');
    try {
      const first = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
        text: 'first',
        respectDraftShield: false,
      });
      const head = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
        text: 'after idle',
        waitForIdle: true,
      });
      const tail = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
        text: 'draft',
        submit: false,
        respectDraftShield: false,
      });
      expect(head.deliveryStatus).toBe('queued');
      expect(tail.deliveryStatus).toBe('queued');

      daemon.ptyManager.reportStatus(workspaceId, paneId, 'working', 'hook');
      expect(daemon.ptyManager.writeInput(paneId, ' human')).toBe(true);
      const waiting = await waitFor(
        () => daemon.store.getHandoff(head.id)?.deliveryStatus,
        (status) => status === 'waiting_idle',
        2_000,
      );
      expect(waiting).toBe('waiting_idle');
      expect(updateSpy.mock.calls).toContainEqual([
        head.id,
        expect.objectContaining({ deliveryStatus: 'waiting_draft_shield' }),
      ]);
      const firstInput = `${first.message} human\r`;
      expect(await waitFor(() => readInput(pid), (input) => input === firstInput, 1_000)).toBe(firstInput);
      expect(daemon.store.getHandoff(tail.id)?.deliveryStatus).toBe('queued');

      daemon.ptyManager.reportStatus(workspaceId, paneId, 'idle', 'hook');
      const expected = `${firstInput}${head.message}\r${tail.message}`;
      expect(await waitFor(() => readInput(pid), (input) => input === expected, 2_000)).toBe(expected);
      expect(daemon.store.getHandoff(head.id)?.deliveryStatus).toBe('delivered');
      expect(daemon.store.getHandoff(tail.id)?.deliveryStatus).toBe('delivered');
    } finally {
      updateSpy.mockRestore();
    }
  });

  it('cancels unsent input when stopped and keeps stale writes out of the restarted omp PTY', async () => {
    const { daemon, workspaceId, paneId, waitForReady, readInput } = await startRawPtyProbe('omp');
    const { session, spy } = observePtyWrites(daemon, paneId);
    try {
      const longText = 'a'.repeat(18 * 1024);
      const first = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
        text: `before stop\n${longText}`,
        respectDraftShield: false,
      });
      const queued = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
        text: 'cancel this draft',
        submit: false,
        respectDraftShield: false,
      });
      expect(first.deliveryStatus).toBe('delivered');
      expect(queued.deliveryStatus).toBe('queued');
      expect(daemon.ptyManager.hasPendingAutomatedDeliveries(paneId)).toBe(true);

      const statuses: HandoffEvent['deliveryStatus'][] = [];
      let updating = false;
      const cancelled = daemon.ptyManager.sendAutomatedMessage({
        workspaceId,
        paneId,
        handoffId: 'stop-during-update',
        text: 'cancel this prompt',
        onUpdate: ({ deliveryStatus }) => {
          expect(updating).toBe(false);
          updating = true;
          statuses.push(deliveryStatus);
          if (deliveryStatus === 'queued') {
            expect(daemon.ptyManager.stopPane(workspaceId, paneId).status).toBe('exited');
          }
          updating = false;
        },
      });
      expect(cancelled.deliveryStatus).toBe('cancelled');
      expect(statuses).toEqual(['queued', 'cancelled']);
      expect(daemon.ptyManager.hasPendingAutomatedDeliveries(paneId)).toBe(false);
      const callsAtStop = spy.mock.calls.map(([chunk]) => String(chunk));
      expect(callsAtStop.length).toBeGreaterThanOrEqual(1);
      expect(callsAtStop.join('').length).toBeLessThan(
        `${BRACKETED_PASTE.START}${first.message}${BRACKETED_PASTE.END}`.length,
      );
      expect(daemon.store.getHandoff(queued.id)).toMatchObject({
        deliveryStatus: 'cancelled',
        deliveryError: 'Pane stopped',
      });

      daemon.ptyManager.restartPane(workspaceId, paneId);
      const replacementPid = await waitForReady();
      expect(session.lastPromptSubmitAtMs).toBe(0);
      const replacement = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
        text: `after restart\n${longText}`,
        respectDraftShield: false,
      });
      expect(replacement.deliveryStatus).toBe('delivered');
      // Waiting for the replacement's long-paste submit also covers the original timer's deadline.
      const expected = `${BRACKETED_PASTE.START}${replacement.message}${BRACKETED_PASTE.END}\r`;
      expect(await waitFor(() => readInput(replacementPid), (input) => input === expected, 2_000)).toBe(expected);
      // Zero additional chunks or '\r' ever leaked to the stopped PTY after stopPane.
      expect(spy.mock.calls.map(([chunk]) => String(chunk))).toEqual(callsAtStop);
      expect(callsAtStop).not.toContain('\r');
      expect(daemon.store.getHandoff(first.id)).toMatchObject({
        deliveryStatus: 'cancelled',
        deliveryError: 'Pane stopped',
      });
      expect(daemon.store.getHandoff(queued.id)?.deliveryStatus).toBe('cancelled');
    } finally {
      spy.mockRestore();
    }
  });
});

function createPtyManagerFixture() {
  const dataDir = makeTempDir('24h-pty-manager-');
  const db = openDaemonDatabase(':memory:');
  const store = new DaemonStore(db);
  const ptyManager = new PtyManager({
    store,
    scanner: new CliScanner(),
    dataDir,
    daemonUrl: 'http://127.0.0.1:24042',
  });

  function createWorkspace(name: string, ...paneNames: string[]) {
    return store.createWorkspace({
      name,
      repoPath: join(dataDir, name),
      draftWaitMs: 1_000,
      worktreeEnabled: false,
      panes: paneNames.map((paneName, order): Omit<PaneConfig, 'id' | 'workspaceId'> => ({
        name: paneName,
        role: 'dev',
        adapterId: 'omp',
        permissionScope: 'workspace-write',
        autoRestart: false,
        persistent: false,
        order,
      })),
    });
  }

  function attachPty(pane: PaneConfig) {
    ptyManager.getPaneState(pane);
    const session = ptyManager['sessions'].get(pane.id)!;
    const write = vi.fn<(input: string) => void>();
    const proc: Pick<NonNullable<typeof session.ptyProcess>, 'pid' | 'write' | 'kill'> = {
      pid: process.pid,
      write,
      kill: vi.fn(),
    };
    session.ptyProcess = proc as NonNullable<typeof session.ptyProcess>;
    session.state.pid = proc.pid;
    ptyManager.reportStatus(pane.workspaceId, pane.id, 'working', 'hook');
    return { session, write };
  }

  function send(
    pane: PaneConfig,
    text: string,
    options: Omit<AutomatedSendOptions, 'workspaceId' | 'paneId' | 'handoffId' | 'text'>,
  ) {
    return ptyManager.sendAutomatedMessage({
      workspaceId: pane.workspaceId,
      paneId: pane.id,
      handoffId: text,
      text,
      submit: false,
      ...options,
    });
  }

  return {
    ptyManager,
    store,
    createWorkspace,
    attachPty,
    send,
    close() {
      ptyManager.stopAll();
      db.close();
    },
  };
}

describe('PTY task delivery cancellation', () => {
  const taskId = 'transferred-task';
  const reason = 'Task transferred';
  const cancelled = { deliveryStatus: 'cancelled', error: reason, deliveryError: reason };

  it('detaches draft and idle waiters from every matching session before notifying callbacks', () => {
    vi.useFakeTimers();
    const { ptyManager, createWorkspace, attachPty, send, close } = createPtyManagerFixture();
    try {
      const source = createWorkspace('source', 'One', 'Two');
      const [first, second] = source.panes;
      const [other] = createWorkspace('other', 'Other').panes;
      const { write: firstWrite } = attachPty(first);
      const { write: secondWrite } = attachPty(second);
      const { write: otherWrite } = attachPty(other);
      const firstIdleUpdate = vi.fn(({ deliveryStatus }: AutomatedSendUpdate) => {
        if (deliveryStatus === 'cancelled') ptyManager.reportStatus(source.id, second.id, 'idle', 'hook');
      });
      const draftUpdate = vi.fn();
      const secondIdleUpdate = vi.fn();
      const idleOptions = { waitForIdle: true, respectDraftShield: false };

      ptyManager.writeInput(first.id, 'human draft');
      expect(send(first, 'cancel idle', { ...idleOptions, taskId, onUpdate: firstIdleUpdate }).deliveryStatus)
        .toBe('waiting_idle');
      expect(send(first, 'cancel draft', { taskId, onUpdate: draftUpdate }).deliveryStatus)
        .toBe('waiting_draft_shield');
      expect(send(second, 'cancel second', { ...idleOptions, taskId, onUpdate: secondIdleUpdate }).deliveryStatus)
        .toBe('waiting_idle');
      send(first, 'keep other task', { ...idleOptions, taskId: 'other-task', onUpdate: vi.fn() });
      send(other, 'keep other workspace', { ...idleOptions, taskId, onUpdate: vi.fn() });

      const timerCount = vi.getTimerCount();
      ptyManager.cancelDeliveriesForTask(source.id, taskId, reason);
      expect(vi.getTimerCount()).toBe(timerCount - 3);
      for (const onUpdate of [firstIdleUpdate, draftUpdate, secondIdleUpdate]) {
        expect(onUpdate).toHaveBeenCalledTimes(2);
        expect(onUpdate).toHaveBeenLastCalledWith(cancelled);
      }

      ptyManager.reportStatus(source.id, first.id, 'idle', 'hook');
      ptyManager.reportStatus(other.workspaceId, other.id, 'idle', 'hook');
      vi.advanceTimersByTime(1_100);
      expect(firstWrite.mock.calls).toEqual([['human draft'], ['keep other task']]);
      expect(secondWrite).not.toHaveBeenCalled();
      expect(otherWrite.mock.calls).toEqual([['keep other workspace']]);
    } finally {
      close();
      vi.useRealTimers();
    }
  });

  it.each(['during submit', 'from a waiting callback'] as const)(
    'preserves an unrelated in-flight submit and the order of other sends when cancelling %s',
    (when) => {
      vi.useFakeTimers();
      const { ptyManager, createWorkspace, attachPty, send, close } = createPtyManagerFixture();
      try {
        const workspace = createWorkspace('source', 'Dev');
        const [pane] = workspace.panes;
        const { write } = attachPty(pane);
        const firstUpdate = vi.fn();
        const waitUpdate = vi.fn(({ deliveryStatus }: AutomatedSendUpdate) => {
          if (when === 'from a waiting callback' && deliveryStatus === 'waiting_idle') {
            ptyManager.cancelDeliveriesForTask(workspace.id, taskId, reason);
          }
        });
        expect(send(pane, 'first', { taskId: 'other-task', submit: true, onUpdate: firstUpdate }).deliveryStatus)
          .toBe('delivered');
        expect(send(pane, 'keep first', { onUpdate: vi.fn() }).deliveryStatus).toBe('queued');
        expect(send(pane, 'cancel head', { taskId, waitForIdle: true, onUpdate: waitUpdate }).deliveryStatus)
          .toBe('queued');
        expect(send(pane, 'keep last', { onUpdate: vi.fn() }).deliveryStatus).toBe('queued');

        if (when === 'during submit') ptyManager.cancelDeliveriesForTask(workspace.id, taskId, reason);
        expect(write.mock.calls).toEqual([['first']]);
        vi.advanceTimersByTime(500);

        expect(firstUpdate.mock.calls).toEqual([[expect.objectContaining({ deliveryStatus: 'delivered' })]]);
        expect(waitUpdate.mock.calls.map(([update]) => update.deliveryStatus)).toEqual(
          when === 'during submit' ? ['queued', 'cancelled'] : ['queued', 'waiting_idle', 'cancelled'],
        );
        expect(waitUpdate).toHaveBeenLastCalledWith(cancelled);
        expect(write.mock.calls).toEqual([['first'], ['\r'], ['keep first'], ['keep last']]);
      } finally {
        close();
        vi.useRealTimers();
      }
    },
  );
});

describe('PTY worktree occupancy', () => {
  it('treats a live PTY with a cached cwd elsewhere as in use when inspection is unsupported', async () => {
    const { ptyManager, createWorkspace, attachPty, close } = createPtyManagerFixture();
    try {
      const workspace = createWorkspace('source', 'Dev');
      const { session } = attachPty(workspace.panes[0]);
      const worktree = join(workspace.repoPath, 'task-worktree');
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        await expect(ptyManager.findOccupiedWorktree([worktree])).resolves.toBe(worktree);
        await expect(ptyManager.findOccupiedWorktree([])).resolves.toBeUndefined();
        session.ptyProcess = undefined;
        session.state.status = 'exited';
        session.state.cwd = worktree;
        await expect(ptyManager.findOccupiedWorktree([worktree])).resolves.toBeUndefined();
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform);
      }
    } finally {
      close();
    }
  });

  it.runIf(process.platform === 'linux' || process.platform === 'darwin')(
    'blocks failed process enumeration and permits a subprocess that exited before its cwd was read',
    async () => {
      const { ptyManager, createWorkspace, attachPty, close } = createPtyManagerFixture();
      const failedProbe = { exitCode: 1, stdout: '', stderr: '' };
      const probe = vi.spyOn(execUtil, 'execFileCapture').mockResolvedValue(failedProbe);
      try {
        const workspace = createWorkspace('source', 'Dev');
        attachPty(workspace.panes[0]);
        const worktree = join(workspace.repoPath, 'task-worktree');
        await expect(ptyManager.findOccupiedWorktree([worktree])).resolves.toBe(worktree);

        const exitedPid = 2_147_483_647;
        probe.mockImplementation(async (file, args) => {
          if (file === 'ps' && args[0] === '-ax') {
            return { exitCode: 0, stdout: `${process.pid} ${process.ppid}\n${exitedPid} ${process.pid}\n`, stderr: '' };
          }
          if (basename(file) === 'lsof' && args[2] === String(process.pid)) {
            return { exitCode: 0, stdout: `n${process.cwd()}\n`, stderr: '' };
          }
          return failedProbe;
        });
        await expect(ptyManager.findOccupiedWorktree([worktree])).resolves.toBeUndefined();
      } finally {
        probe.mockRestore();
        close();
      }
    },
  );

  it('defers removal when a pane starts during occupancy or the final Git recheck', async () => {
    const { ptyManager, store, createWorkspace, close } = createPtyManagerFixture();
    try {
      const worktree = makeTempDir('24h-pty-occupancy-lock-');
      const ws = createWorkspace('occupancy-lock', 'Shell');
      const pane = store.updatePane(ws.id, ws.panes[0].id, { adapterId: 'shell', cwd: worktree })!;
      let verified = false;
      const verify = async () => {
        await Promise.resolve();
        verified = true;
        return true;
      };
      const remove = vi.fn(async (beginRemoval: () => boolean) => {
        await Promise.resolve();
        ptyManager.startPane(ws.id, pane.id);
        expect(beginRemoval()).toBe(false);
      });
      const probe = vi.spyOn(ptyManager, 'findOccupiedWorktree').mockImplementationOnce(async () => {
        expect(verified).toBe(true);
        ptyManager.startPane(ws.id, pane.id);
        return undefined;
      });

      const startSeq = ptyManager.getPaneStartSeq();
      await ptyManager.withWorktreeRemovalLock([worktree], verify, remove);
      expect(probe).toHaveBeenCalledOnce();
      expect(ptyManager.getPaneStartSeq()).toBe(startSeq + 1);
      expect(remove).not.toHaveBeenCalled();

      const processProbe = vi.spyOn(execUtil, 'execFileCapture');
      try {
        await expect(ptyManager.findOccupiedWorktree([ws.repoPath, worktree], startSeq))
          .resolves.toBe(realpathSync.native(worktree));
        expect(processProbe).not.toHaveBeenCalled();
      } finally {
        processProbe.mockRestore();
      }

      ptyManager.stopPane(ws.id, pane.id);
      await ptyManager.withWorktreeRemovalLock([worktree], verify, remove);
      expect(remove).toHaveBeenCalledOnce();
      expect(ptyManager.getPaneStartSeq()).toBe(startSeq + 2);
    } finally {
      close();
    }
  });

  it('fences overlapping launches during removal and releases the fence after failure', async () => {
    const { ptyManager, store, createWorkspace, close } = createPtyManagerFixture();
    try {
      const root = makeTempDir('24h-pty-removal-lock-');
      const worktree = join(root, 'checkout');
      const nested = join(worktree, 'src');
      const unrelated = join(root, 'checkout-other');
      const alias = join(root, 'checkout-alias');
      mkdirSync(nested, { recursive: true });
      mkdirSync(unrelated);
      symlinkSync(worktree, alias, 'junction');
      const ws = createWorkspace('removal-lock', 'Inside', 'Outside');
      const inside = store.updatePane(ws.id, ws.panes[0].id, { adapterId: 'shell', cwd: nested })!;
      const outside = store.updatePane(ws.id, ws.panes[1].id, { adapterId: 'shell', cwd: unrelated })!;
      const conflict = expect.objectContaining({
        statusCode: 409,
        code: 'WORKTREE_REMOVAL_IN_PROGRESS',
        message: expect.stringContaining('Retry after cleanup completes'),
      });
      const nestedVerify = vi.fn(async () => true);
      const nestedRemove = vi.fn(async () => {});
      const failure = new Error('Worktree removal failed');
      const startSeq = ptyManager.getPaneStartSeq();

      await expect(ptyManager.withWorktreeRemovalLock([alias], async () => {
        await ptyManager.withWorktreeRemovalLock([nested], nestedVerify, nestedRemove);
        expect(nestedVerify).not.toHaveBeenCalled();
        expect(nestedRemove).not.toHaveBeenCalled();
        return true;
      }, async (beginRemoval) => {
        expect(beginRemoval()).toBe(true);
        await Promise.resolve();
        expect(() => ptyManager.startPane(ws.id, inside.id)).toThrow(conflict);
        expect(ptyManager.getPaneStartSeq()).toBe(startSeq);
        expect(ptyManager.startPane(ws.id, outside.id).cwd).toBe(unrelated);
        store.updatePane(ws.id, outside.id, { cwd: root });
        const running = ptyManager.restartPane(ws.id, outside.id);
        expect(running.cwd).toBe(root);
        expect(ptyManager.alignPaneWorktree(outside.id, nested)).toBe(false);
        const updated = store.updatePane(ws.id, outside.id, { cwd: join(alias, 'src') })!;
        expect(() => ptyManager.restartPane(ws.id, outside.id)).toThrow(conflict);
        expect(ptyManager.getPaneState(updated)).toMatchObject({
          pid: running.pid,
          cwd: root,
          restartCount: running.restartCount,
          worktreePath: null,
        });
        expect(ptyManager.getPaneStartSeq()).toBe(startSeq + 2);
        throw failure;
      })).rejects.toBe(failure);

      expect(ptyManager.restartPane(ws.id, outside.id)).toMatchObject({
        cwd: join(alias, 'src'),
        pid: expect.any(Number),
        restartCount: 2,
      });
      expect(ptyManager.getPaneStartSeq()).toBe(startSeq + 3);
    } finally {
      close();
    }
  });
});

describe('Wave 1 7-CLI Spawn Spec alignment & session-scoped hooks', () => {
  it('generates verified argv for all 7 CLIs (claude, codex, agy, omp, pi, gemini, opencode) and keeps readOnlyArgs on custom pane.command', () => {
    const dataDir = makeTempDir('24h-7cli-');
    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    const scanner = new CliScanner();
    const ptyManager = new PtyManager({
      store,
      scanner,
      dataDir,
      daemonUrl: 'http://127.0.0.1:24042',
    });

    const basePane = (overrides: Partial<PaneConfig>): PaneConfig => ({
      id: 'pane_test_1',
      workspaceId: 'ws_1',
      name: 'Agent',
      role: 'review',
      adapterId: 'claude',
      permissionScope: 'read-only',
      autoRestart: true,
      persistent: true,
      order: 0,
      ...overrides,
    });

    try {
      // 1. claude: --continue, --permission-mode plan, --model, --append-system-prompt, --settings <json>
      const claudeSpec = ptyManager.resolveSpawnSpecForPane(
        basePane({
          id: 'pane_claude',
          adapterId: 'claude',
          model: 'claude-sonnet-4-6',
          systemPrompt: 'Review carefully.',
          args: ['--verbose'],
        }),
        { resume: true },
      );
      expect(claudeSpec.args).toContain('--continue');
      expect(claudeSpec.args).toEqual(
        expect.arrayContaining([
          '--permission-mode',
          'plan',
          '--model',
          'claude-sonnet-4-6',
          '--append-system-prompt',
          composePaneSystemPrompt({ customSystemPrompt: 'Review carefully.', role: 'review' }),
          '--settings',
          '--verbose',
        ]),
      );
      expect(claudeSpec.settingsPath).toBeTruthy();
      expect(existsSync(claudeSpec.settingsPath!)).toBe(true);
      const claudeHooksJson = JSON.parse(readFileSync(claudeSpec.settingsPath!, 'utf8')) as {
        hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>>;
      };
      expect(Object.keys(claudeHooksJson.hooks)).toEqual([
        'SessionStart',
        'UserPromptSubmit',
        'PreToolUse',
        'PermissionRequest',
        'PostToolUse',
        'Stop',
      ]);
      expect(claudeHooksJson.hooks.PreToolUse[0].matcher).toBe('*');
      expect(claudeHooksJson.hooks.Stop[0].hooks[0].command).toBe('24h hook Stop');

      // 2. codex: `resume --last` MUST come FIRST before `-s read-only -m ... -c developer_instructions=...`
      const codexSpec = ptyManager.resolveSpawnSpecForPane(
        basePane({
          id: 'pane_codex',
          adapterId: 'codex',
          model: 'gpt-5-codex',
          systemPrompt: 'Find bugs.',
          args: ['--no-alt-screen'],
        }),
        { resume: true },
      );
      expect(codexSpec.args.slice(0, 2)).toEqual(['resume', '--last']);
      expect(codexSpec.args).toEqual([
        'resume',
        '--last',
        '-s',
        'read-only',
        '-m',
        'gpt-5-codex',
        '-c',
        `developer_instructions=${JSON.stringify(
          composePaneSystemPrompt({ customSystemPrompt: 'Find bugs.', role: 'review' }),
        )}`,
        '--no-alt-screen',
      ]);

      // 3. agy: no silent YOLO default, `--continue` (solo fallback when no sessionId), `--log-file`, `--model`, `--add-dir <ruleDir>` (rule_dir AGENTS.md), and MUST NOT inject `--settings` hooks or loopback-blocking `--sandbox`!
      const agySpec = ptyManager.resolveSpawnSpecForPane(
        basePane({
          id: 'pane_agy',
          adapterId: 'agy',
          model: 'gemini-3-pro',
        }),
        { resume: true },
      );
      const expectedAgyLog = resolvePaneLogFilePath(dataDir, 'agy', 'pane_agy');
      const expectedAgyRuleDir = resolvePanePromptRuleDir(dataDir, 'pane_agy');
      expect(agySpec.logFilePath).toBe(expectedAgyLog);
      expect(agySpec.promptRuleDir).toBe(expectedAgyRuleDir);
      expect(agySpec.args).toEqual([
        '--continue',
        '--log-file',
        expectedAgyLog,
        '--model',
        'gemini-3-pro',
        '--add-dir',
        expectedAgyRuleDir,
      ]);
      expect(agySpec.args).not.toContain('--dangerously-skip-permissions');
      expect(existsSync(join(expectedAgyRuleDir, 'AGENTS.md'))).toBe(true);
      expect(readFileSync(join(expectedAgyRuleDir, 'AGENTS.md'), 'utf8')).toBe(
        `${composePaneSystemPrompt({ role: 'review', paneId: 'pane_agy', paneName: 'Agent' })}\n`,
      );
      expect(agySpec.args).not.toContain('--settings');
      expect(agySpec.args).not.toContain('--sandbox');
      expect(agySpec.settingsPath).toBeUndefined();

      // 4. omp: no silent YOLO default, `--continue` (when session dir has files), `--session-dir <paneDir>`, `--model`, `--append-system-prompt` (prompt-guided read-only without stripping bash)
      const ompSpec = ptyManager.resolveSpawnSpecForPane(
        basePane({
          id: 'pane_omp',
          adapterId: 'omp',
          model: 'o3',
          systemPrompt: 'Be concise.',
        }),
        { resume: true, sessionDirHasFiles: true },
      );
      const expectedOmpDir = resolvePaneSessionDir(dataDir, 'pane_omp');
      expect(ompSpec.sessionDir).toBe(expectedOmpDir);
      expect(ompSpec.args).toEqual([
        '--continue',
        '--session-dir',
        expectedOmpDir,
        '--model',
        'o3',
        '--append-system-prompt',
        composePaneSystemPrompt({ customSystemPrompt: 'Be concise.', role: 'review' }),
      ]);
      expect(ompSpec.args).not.toContain('--approval-mode');
      expect(ompSpec.args).not.toContain('--tools');

      // 5. pi: `--continue` (when session dir has files), `--session-dir <paneDir>`, `--model`, `--append-system-prompt` (prompt-guided read-only without stripping bash)
      const piSpec = ptyManager.resolveSpawnSpecForPane(
        basePane({
          id: 'pane_pi',
          adapterId: 'pi',
          model: 'sonnet',
          systemPrompt: 'Read only.',
        }),
        { resume: true, sessionDirHasFiles: true },
      );
      const expectedPiDir = resolvePaneSessionDir(dataDir, 'pane_pi');
      expect(piSpec.sessionDir).toBe(expectedPiDir);
      expect(piSpec.args).toEqual([
        '--continue',
        '--session-dir',
        expectedPiDir,
        '--model',
        'sonnet',
        '--append-system-prompt',
        composePaneSystemPrompt({ customSystemPrompt: 'Read only.', role: 'review' }),
      ]);
      expect(piSpec.args).not.toContain('--tools');

      // 6. gemini: `--resume latest`, `--approval-mode plan`, `-m`
      const geminiSpec = ptyManager.resolveSpawnSpecForPane(
        basePane({
          id: 'pane_gemini',
          adapterId: 'gemini',
          model: 'gemini-2.5-pro',
        }),
        { resume: true },
      );
      expect(geminiSpec.args).toEqual([
        '--resume',
        'latest',
        '--approval-mode',
        'plan',
        '-m',
        'gemini-2.5-pro',
      ]);

      // 7. opencode: `-c`, `--agent plan`, `-m`
      const opencodeSpec = ptyManager.resolveSpawnSpecForPane(
        basePane({
          id: 'pane_opencode',
          adapterId: 'opencode',
          model: 'openai/gpt-5',
        }),
        { resume: true },
      );
      expect(opencodeSpec.args).toEqual(['-c', '--agent', 'plan', '-m', 'openai/gpt-5']);

      // 8. Custom pane.command MUST NOT bypass readOnlyArgs, model, systemPrompt, or resumeArgs!
      const customCodex = ptyManager.resolveSpawnSpecForPane(
        basePane({
          id: 'pane_custom_codex',
          adapterId: 'codex',
          command: '/opt/custom/my-codex-wrapper',
          model: 'gpt-5',
          systemPrompt: 'Read-only audit',
          permissionScope: 'read-only',
        }),
        { resume: true },
      );
      expect(customCodex.command).toBe('/opt/custom/my-codex-wrapper');
      expect(customCodex.args.slice(0, 2)).toEqual(['resume', '--last']);
      expect(customCodex.args).toContain('-s');
      expect(customCodex.args).toContain('read-only');
      expect(customCodex.args).toContain('-m');
      expect(customCodex.args).toContain('gpt-5');

      // 9. persistent: false omits resumeArgs even when resume: true
      const nonPersistent = ptyManager.resolveSpawnSpecForPane(
        basePane({
          id: 'pane_ephemeral',
          adapterId: 'omp',
          persistent: false,
          permissionScope: 'workspace-write',
        }),
        { resume: true },
      );
      expect(nonPersistent.args).not.toContain('--continue');
    } finally {
      ptyManager.stopAll();
      db.close();
    }
  });

  it('does not pass resume: true when restartPane is called on a never-started pane, and passes resume: true on subsequent restarts', () => {
    const dataDir = makeTempDir('24h-restart-resume-');
    const repoDir = initTempGitRepo();
    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    const scanner = new CliScanner();
    const ptyManager = new PtyManager({
      store,
      scanner,
      dataDir,
      daemonUrl: 'http://127.0.0.1:24042',
    });

    try {
      const ws = store.createWorkspace({
        name: 'Restart Resume WS',
        repoPath: repoDir,
        worktreeEnabled: false,
        panes: [
          {
            name: 'Persistent Shell',
            role: 'dev',
            adapterId: 'shell',
            permissionScope: 'workspace-write',
            autoRestart: false,
            persistent: true,
            order: 0,
          },
        ],
      });
      const paneId = ws.panes[0].id;
      const specSpy = vi.spyOn(ptyManager, 'resolveSpawnSpecForPane');

      // Calling restartPane on a brand-new never-started pane -> resume MUST be false
      ptyManager.restartPane(ws.id, paneId);
      expect(specSpy).toHaveBeenCalledTimes(1);
      expect(specSpy.mock.calls[0][1]).toEqual({ resume: false });

      // Calling restartPane after the pane has already launched -> resume MUST be true
      ptyManager.restartPane(ws.id, paneId);
      expect(specSpy).toHaveBeenCalledTimes(2);
      expect(specSpy.mock.calls[1][1]).toEqual({ resume: true });

      const active = ptyManager['sessions'].get(paneId)!;
      ptyManager['handlePtyOutput'](active, 'previous shell output\n');
      const next = store.updatePane(ws.id, paneId, { adapterId: 'codex', command: process.execPath, args: ['--version'] })!;
      expect(ptyManager.syncPaneConfig(next)).toMatchObject({ adapterId: 'shell', needsRestart: true });
      expect(ptyManager.listWorkspacePaneStates(ws.id)[0].adapterId).toBe('shell');
      const state = ptyManager.restartPane(ws.id, paneId);
      expect(specSpy.mock.calls[2][1]?.resume).toBe(false);
      expect(specSpy.mock.results[2].value.args).not.toContain('--last');
      expect(state.adapterId).toBe('codex');
      expect(state.lastOutputAt).toBeUndefined();
    } finally {
      ptyManager.stopAll();
      db.close();
    }
  });
});

describe('Wave 1 PTY Status Precedence, ANSI-stripped Buffer & O(N) ScrollbackBuffer', () => {
  it('keeps ScrollbackBuffer bounded by lines and bytes while preserving raw and clean ANSI-stripped tails', () => {
    const buf = new ScrollbackBuffer(5, 1024);
    for (let i = 1; i <= 12; i += 1) {
      buf.append(`\x1b[32mline-${i}\x1b[0m\r\n`);
    }
    const tail = buf.getTail(10);
    expect(tail.lines.length).toBeLessThanOrEqual(5);
    expect(tail.cleanLines.some((l) => l === 'line-12')).toBe(true);
    expect(tail.cleanLines.every((l) => !l.includes('\x1b'))).toBe(true);
    expect(tail.raw).toContain('\x1b[32m');
    expect(buf.getRaw()).toContain('\x1b[32mline-12\x1b[0m');
  });

  it('prevents pty_activity from clobbering hook/osc idle status after 400ms on TUI clock redraws and strips ANSI from buffer by default', async () => {
    const dataDir = makeTempDir('24h-prec-');
    const repoDir = initTempGitRepo();
    const tickScript = join(dataDir, 'tui-clock.mjs');
    // Emits colored text & periodic clock ticks every 150ms without exiting
    writeFileSync(
      tickScript,
      `
let n = 0;
const timer = setInterval(() => {
  n += 1;
  process.stdout.write('\\x1b[36mCLOCK_TICK_' + n + '\\x1b[0m\\r\\n');
}, 150);
setTimeout(() => { clearInterval(timer); process.exit(0); }, 5000);
`,
      'utf8',
    );

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Precedence WS',
      repoPath: repoDir,
      worktreeEnabled: false,
      panes: [
        {
          name: 'TUI Clock',
          role: 'dev',
          adapterId: 'shell',
          command: process.execPath,
          args: [tickScript],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    const pane = ws.panes[0];
    daemon.ptyManager.startPane(ws.id, pane.id);
    const token = daemon.ptyManager.getPaneHookToken(pane.id)!;

    // Wait for first clock tick
    await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 20),
      (b) => b.lines.some((l) => l.includes('CLOCK_TICK_1')),
    );

    // Report Stop hook -> precise hook status = 'idle'
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: pane.id,
      hookToken: token,
      event: 'Stop',
    });
    expect(daemon.ptyManager.getPaneState(pane).status).toBe('idle');
    expect(daemon.ptyManager.getPaneState(pane).statusSource).toBe('hook');

    // Wait > 600ms across multiple TUI clock redraws -> MUST STILL be 'idle' (hook), NOT overwritten to 'working'!
    await new Promise((r) => setTimeout(r, 650));
    const afterTicks = daemon.ptyManager.getPaneState(pane);
    expect(afterTicks.status).toBe('idle');
    expect(afterTicks.statusSource).toBe('hook');

    // Check REST buffer default (ANSI stripped, no `raw`) vs `?raw=1`
    const cleanRes = await fetch(`${daemon.url}${API_ROUTES.paneBuffer(ws.id, pane.id)}?lines=20`);
    const cleanBuf = (await cleanRes.json()) as PaneBufferResponse;
    expect(cleanBuf.raw).toBeUndefined();
    expect(cleanBuf.lines.some((l) => l.includes('CLOCK_TICK_'))).toBe(true);
    expect(cleanBuf.lines.every((l) => !l.includes('\x1b'))).toBe(true);
    expect(cleanBuf.cleanLines).toEqual(cleanBuf.lines);

    const rawRes = await fetch(
      `${daemon.url}${API_ROUTES.paneBuffer(ws.id, pane.id)}?lines=20&raw=1`,
    );
    const rawBuf = (await rawRes.json()) as PaneBufferResponse;
    expect(rawBuf.raw).toContain('\x1b[36mCLOCK_TICK_');
    expect(rawBuf.lines.some((l) => l.includes('\x1b[36m'))).toBe(true);
  });
});

function deferPreReadyStoppedQueueFlush(
  daemon: DaemonServerHandle,
  paneId: string,
  preReadyFallbackMs = 6_000,
) {
  const internals = daemon.ptyManager as unknown as {
    scheduleStoppedQueueFlush: (session: { paneId?: string }, delayMs: number) => void;
  };
  const original = internals.scheduleStoppedQueueFlush.bind(daemon.ptyManager);
  return vi
    .spyOn(internals, 'scheduleStoppedQueueFlush')
    .mockImplementation((session, delayMs) => {
      // Protect against slow cold starts (e.g. ~2.1s macOS Node ESM startup) so the pre-output
      // 250ms fallback never writes 12KB before the probe enters raw mode and enables bracketed
      // paste; once probe output enables bracketed paste, preserve the real 60ms flush delay.
      const effectiveDelayMs =
        session.paneId === paneId && !daemon.ptyManager.isBracketedPasteEnabled(paneId)
          ? Math.max(delayMs, preReadyFallbackMs)
          : delayMs;
      original(session, effectiveDelayMs);
    });
}

async function runStoppedPromptReplayCase(
  arrival: 'before the startup flush' | 'during the first submit delay',
  options?: { startupDelayMs?: number },
) {
  const { daemon, workspaceId, paneId, waitForReady, readInput } = await createRawPtyProbe(
    'omp',
    undefined,
    options,
  );
  const first = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
    text: `A\n${'a'.repeat(12 * 1024)}`,
    queueIfStopped: true,
    respectDraftShield: false,
  });
  const second = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
    text: 'B',
    queueIfStopped: true,
    respectDraftShield: false,
  });
  expect([first.deliveryStatus, second.deliveryStatus]).toEqual(['queued', 'queued']);

  const flushSpy = deferPreReadyStoppedQueueFlush(daemon, paneId);
  try {
    daemon.ptyManager.startPane(workspaceId, paneId);
    const paste = `${BRACKETED_PASTE.START}${first.message}${BRACKETED_PASTE.END}`;
    let probePid: number | undefined;
    if (arrival === 'during the first submit delay') {
      const pid = await waitForReady();
      probePid = pid;
      expect(await waitFor(() => readInput(pid), (input) => input === paste, 2_000, 10)).toBe(paste);
      await delay(110);
    }
    const third = await daemon.orchestrator.sendToPane(workspaceId, paneId, {
      text: 'C',
      respectDraftShield: false,
    });
    expect(third.deliveryStatus).toBe('queued');

    const pid = probePid ?? (await waitForReady());
    const expected = `${paste}\r${second.message}\r${third.message}\r`;
    expect(await waitFor(() => readInput(pid), (input) => input === expected, 2_000)).toBe(expected);
    for (const handoff of [first, second, third]) {
      expect(daemon.store.getHandoff(handoff.id)).toMatchObject({
        deliveryStatus: 'delivered',
        deliveredAt: expect.any(String),
      });
    }
  } finally {
    flushSpy.mockRestore();
  }
}

describe('Wave 1 Stopped-pane delivery & autoStartPanes daemon startup', () => {
  it.each(['before the startup flush', 'during the first submit delay'] as const)(
    'replays stopped prompts in order when a live prompt arrives %s',
    async (arrival) => {
      await runStoppedPromptReplayCase(arrival);
    },
    10_000,
  );

  it('returns explicit failed + deliveryError when pane is stopped by default, and queues + auto-flushes when queueIfStopped is true', async () => {
    const dataDir = makeTempDir('24h-stopped-');
    const repoDir = initTempGitRepo();

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Stopped Delivery WS',
      repoPath: repoDir,
      worktreeEnabled: false,
      panes: [
        {
          name: 'Shell',
          role: 'dev',
          adapterId: 'shell',
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    const pane = ws.panes[0];

    // 1. Default send to stopped pane -> explicit `failed` + persisted `deliveryError`
    const failRes = await fetch(`${daemon.url}${API_ROUTES.paneSend(ws.id, pane.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'echo "SHOULD_NOT_DELIVER"',
        respectDraftShield: false,
      }),
    });
    expect(failRes.status).toBe(200);
    const { handoff: failedHandoff } = (await failRes.json()) as { handoff: HandoffEvent };
    expect(failedHandoff.deliveryStatus).toBe('failed');
    expect(failedHandoff.deliveryError).toBeTruthy();

    const persistedFail = daemon.store.getHandoff(failedHandoff.id)!;
    expect(persistedFail.deliveryStatus).toBe('failed');
    expect(persistedFail.deliveryError).toBeTruthy();

    // 2. Send with queueIfStopped: true -> `queued`, then auto-flushes to `delivered` when pane starts!
    const queueRes = await fetch(`${daemon.url}${API_ROUTES.paneSend(ws.id, pane.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'echo "QUEUED_FLUSH_SUCCESS"',
        queueIfStopped: true,
        respectDraftShield: false,
      }),
    });
    expect(queueRes.status).toBe(200);
    const { handoff: queuedHandoff } = (await queueRes.json()) as { handoff: HandoffEvent };
    expect(queuedHandoff.deliveryStatus).toBe('queued');

    // Now start the pane -> queued message flushes automatically!
    daemon.ptyManager.startPane(ws.id, pane.id);

    const delivered = await waitFor(
      () => daemon.store.getHandoff(queuedHandoff.id),
      (h) => h?.deliveryStatus === 'delivered' && Boolean(h.deliveredAt),
      4_000,
    );
    expect(delivered?.deliveryStatus).toBe('delivered');

    const buf = await waitFor(
      () => daemon.ptyManager.getPaneBuffer(pane.id, 40),
      (b) => b.lines.join('\n').includes('QUEUED_FLUSH_SUCCESS'),
      4_000,
    );
    expect(buf.lines.join('\n')).toContain('QUEUED_FLUSH_SUCCESS');
  });

  it('auto-starts panes on daemon startup when autoStartPanes is true and isolates when enableAutoStartPanes is false', async () => {
    const dir = makeTempDir('24h-autostart-');
    const dbPath = join(dir, 'autostart.db');
    const repoDir = initTempGitRepo();

    // Seed workspace with autoStartPanes: true into disk DB
    const seedDb = openDaemonDatabase(dbPath);
    const seedStore = new DaemonStore(seedDb);
    const ws = seedStore.createWorkspace({
      name: 'AutoStart WS',
      repoPath: repoDir,
      worktreeEnabled: false,
      autoStartPanes: true,
      panes: [
        {
          name: 'Auto Shell',
          role: 'dev',
          adapterId: 'shell',
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    seedDb.close();

    // 1. With enableAutoStartPanes: false -> pane stays stopped
    const isolated = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-as-iso-'),
      dbPath,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(isolated);
    expect(isolated.ptyManager.getActivePaneCount()).toBe(0);
    expect(isolated.ptyManager.listWorkspacePaneStates(ws.id)[0].status).toBe('exited');
    await isolated.stop();
    handles.pop();

    // 2. With default enableAutoStartPanes (true) -> pane auto-starts on boot!
    const live = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-as-live-'),
      dbPath,
      enablePatrolScheduler: false,
    });
    handles.push(live);
    expect(live.ptyManager.getActivePaneCount()).toBe(1);
    const runtime = live.ptyManager.listWorkspacePaneStates(ws.id)[0];
    expect(runtime.pid).toBeGreaterThan(0);
    expect(runtime.status).not.toBe('exited');
  });
});

describe('macOS node-pty spawn-helper permission repair and lsof path resolution', () => {
  it('repairs missing owner execute bit on darwin spawn-helper across dev, ASAR unpacked, and resourcesPath, while staying no-op on non-darwin or already executable files', () => {
    const root = makeTempDir('24h-darwin-helper-');
    const devPkgDir = join(root, 'node_modules', 'node-pty');
    const prebuildHelper = join(devPkgDir, 'prebuilds', 'darwin-arm64', 'spawn-helper');
    const releaseHelper = join(devPkgDir, 'build', 'Release', 'spawn-helper');
    mkdirSync(join(devPkgDir, 'prebuilds', 'darwin-arm64'), { recursive: true });
    mkdirSync(join(devPkgDir, 'build', 'Release'), { recursive: true });
    writeFileSync(prebuildHelper, '#!/bin/sh\n', { mode: 0o644 });
    writeFileSync(releaseHelper, '#!/bin/sh\n', { mode: 0o600 });
    chmodSync(prebuildHelper, 0o644);
    chmodSync(releaseHelper, 0o600);

    // Non-darwin platforms must be strict no-ops
    expect(
      ensureDarwinSpawnHelperExecutable({
        platform: 'linux',
        arch: 'arm64',
        nodePtyPkgDir: devPkgDir,
      }),
    ).toEqual([]);
    expect(statSync(prebuildHelper).mode & 0o100).toBe(0);

    // Darwin repairs both prebuilds/darwin-${arch}/spawn-helper and build/Release/spawn-helper
    const repaired = ensureDarwinSpawnHelperExecutable({
      platform: 'darwin',
      arch: 'arm64',
      nodePtyPkgDir: devPkgDir,
    });
    expect(repaired.sort()).toEqual([prebuildHelper, releaseHelper].sort());
    expect(statSync(prebuildHelper).mode & 0o100).toBe(0o100);
    expect(statSync(releaseHelper).mode & 0o100).toBe(0o100);

    // Idempotent second call makes zero changes
    expect(
      ensureDarwinSpawnHelperExecutable({
        platform: 'darwin',
        arch: 'arm64',
        nodePtyPkgDir: devPkgDir,
      }),
    ).toEqual([]);

    // Packaged Electron app.asar -> app.asar.unpacked substitution and resourcesPath lookup
    const resourcesDir = join(root, 'MyApp.app', 'Contents', 'Resources');
    const asarVirtualPkg = join(resourcesDir, 'app.asar', 'node_modules', 'node-pty');
    const unpackedHelper = join(
      resourcesDir,
      'app.asar.unpacked',
      'node_modules',
      'node-pty',
      'prebuilds',
      'darwin-x64',
      'spawn-helper',
    );
    mkdirSync(join(resourcesDir, 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds', 'darwin-x64'), {
      recursive: true,
    });
    writeFileSync(unpackedHelper, '#!/bin/sh\n', { mode: 0o644 });
    chmodSync(unpackedHelper, 0o644);

    const repairedAsar = ensureDarwinSpawnHelperExecutable({
      platform: 'darwin',
      arch: 'x64',
      nodePtyPkgDir: asarVirtualPkg,
    });
    expect(repairedAsar).toEqual([unpackedHelper]);
    expect(statSync(unpackedHelper).mode & 0o100).toBe(0o100);

    // Also resolves via explicit resourcesPath even when nodePtyPkgDir points elsewhere
    chmodSync(unpackedHelper, 0o644);
    const repairedResources = ensureDarwinSpawnHelperExecutable({
      platform: 'darwin',
      arch: 'x64',
      nodePtyPkgDir: join(root, 'missing-dir'),
      resourcesPath: resourcesDir,
    });
    expect(repairedResources).toEqual([unpackedHelper]);
    expect(statSync(unpackedHelper).mode & 0o100).toBe(0o100);

    // Missing directories degrade silently without throwing
    expect(
      ensureDarwinSpawnHelperExecutable({
        platform: 'darwin',
        arch: 'arm64',
        nodePtyPkgDir: join(root, 'does-not-exist'),
        resourcesPath: join(root, 'no-resources'),
      }),
    ).toEqual([]);
  });

  it('resolves lsof from PATH on darwin, falls back to /usr/sbin/lsof when PATH omits /usr/sbin, and returns bare lsof if absent', () => {
    const root = makeTempDir('24h-darwin-lsof-');
    const binA = join(root, 'bin-a');
    const binB = join(root, 'bin-b');
    mkdirSync(binA, { recursive: true });
    mkdirSync(binB, { recursive: true });

    // Non-executable lsof in binA is skipped; executable lsof in binB wins
    const nonExecLsof = join(binA, 'lsof');
    const execLsof = join(binB, 'lsof');
    writeFileSync(nonExecLsof, '#!/bin/sh\n', { mode: 0o644 });
    chmodSync(nonExecLsof, 0o644);
    writeFileSync(execLsof, '#!/bin/sh\n', { mode: 0o755 });
    chmodSync(execLsof, 0o755);

    expect(
      resolveDarwinLsofExecutable({
        env: { PATH: `${binA}:${binB}` },
      }),
    ).toBe(execLsof);

    // Minimal PATH lacking /usr/sbin falls back to /usr/sbin/lsof when executable
    expect(
      resolveDarwinLsofExecutable({
        env: { PATH: binA },
        isExecutable: (p) => p === '/usr/sbin/lsof',
      }),
    ).toBe('/usr/sbin/lsof');

    // Empty PATH with no /usr/sbin/lsof falls back to bare 'lsof'
    expect(
      resolveDarwinLsofExecutable({
        env: { PATH: '' },
        isExecutable: () => false,
      }),
    ).toBe('lsof');
  });

  it.runIf(process.platform !== 'win32')(
    'uses the resolved darwin lsof path during findOccupiedWorktree while distinguishing live parent from exited child',
    async () => {
    const binDir = makeTempDir('24h-darwin-lsof-live-');
    const execLsof = join(binDir, 'lsof');
    writeFileSync(execLsof, '#!/bin/sh\n', { mode: 0o755 });
    chmodSync(execLsof, 0o755);

    const { ptyManager, createWorkspace, attachPty, close } = createPtyManagerFixture();
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const originalPath = process.env.PATH;
    const failedProbe = { exitCode: 1, stdout: '', stderr: '' };
    const lsofInvocations: string[] = [];
    const probe = vi.spyOn(execUtil, 'execFileCapture');

    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    process.env.PATH = binDir;
    try {
      const workspace = createWorkspace('darwin-lsof-source', 'Dev');
      attachPty(workspace.panes[0]);
      const worktree = join(workspace.repoPath, 'task-worktree');
      const exitedPid = 2_147_483_647;

      // Live parent outside worktree + exited child fails lsof -> not occupied
      probe.mockImplementation(async (file, args) => {
        if (file === 'ps' && args[0] === '-ax') {
          return { exitCode: 0, stdout: `${process.pid} ${process.ppid}\n${exitedPid} ${process.pid}\n`, stderr: '' };
        }
        if (basename(file) === 'lsof') {
          lsofInvocations.push(file);
          if (args[2] === String(process.pid)) {
            return { exitCode: 0, stdout: `n${process.cwd()}\n`, stderr: '' };
          }
        }
        return failedProbe;
      });
      await expect(ptyManager.findOccupiedWorktree([worktree])).resolves.toBeUndefined();
      expect(lsofInvocations.length).toBeGreaterThanOrEqual(2);
      expect(lsofInvocations.every((file) => file === execLsof)).toBe(true);

      // Live parent inside worktree -> reported as occupied
      probe.mockImplementation(async (file, args) => {
        if (file === 'ps' && args[0] === '-ax') {
          return { exitCode: 0, stdout: `${process.pid} ${process.ppid}\n`, stderr: '' };
        }
        if (basename(file) === 'lsof' && args[2] === String(process.pid)) {
          return { exitCode: 0, stdout: `n${worktree}\n`, stderr: '' };
        }
        return failedProbe;
      });
      await expect(ptyManager.findOccupiedWorktree([worktree])).resolves.toBe(worktree);
    } finally {
      probe.mockRestore();
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      Object.defineProperty(process, 'platform', originalPlatform);
      close();
    }
  });

  it.each(['before the startup flush', 'during the first submit delay'] as const)(
    'preserves bracketed paste wrapping and replay order under a 2.1s cold start when a live prompt arrives %s',
    async (arrival) => {
      await runStoppedPromptReplayCase(arrival, { startupDelayMs: 2_100 });
    },
    10_000,
  );
});

describe('Explicit pane autoApprove flag, SQLite v16 migration & read-only hard guardrails', () => {
  it('injects autoApproveArgs ONLY for workspace-write panes with autoApprove: true, blocks read-only panes, and preserves user pane.args', () => {
    const dataDir = makeTempDir('24h-autoapprove-');
    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    const scanner = new CliScanner();
    const ptyManager = new PtyManager({
      store,
      scanner,
      dataDir,
      daemonUrl: 'http://127.0.0.1:24042',
    });

    try {
      const makePane = (overrides: Partial<PaneConfig>): PaneConfig => ({
        id: 'pane_aa',
        workspaceId: 'ws_aa',
        name: 'Dev',
        role: 'dev',
        adapterId: 'claude',
        permissionScope: 'workspace-write',
        autoApprove: false,
        autoRestart: true,
        persistent: false,
        order: 0,
        ...overrides,
      });

      const expectedByAdapter: ReadonlyArray<readonly [keyof typeof DEFAULT_CLI_ADAPTERS, string[]]> = [
        ['claude', ['--dangerously-skip-permissions']],
        ['codex', ['-a', 'never']],
        ['gemini', ['--approval-mode', 'yolo']],
        ['agy', ['--dangerously-skip-permissions']],
        ['omp', ['--approval-mode', 'yolo']],
        ['opencode', ['--auto']],
      ];

      for (const [adapterId, expectedFlags] of expectedByAdapter) {
        // Default (autoApprove: false) MUST NOT inject autoApproveArgs
        const safeSpec = ptyManager.resolveSpawnSpecForPane(
          makePane({ id: `pane_${adapterId}_safe`, adapterId, autoApprove: false }),
        );
        for (const flag of expectedFlags) {
          expect(safeSpec.args, `${adapterId} default`).not.toContain(flag);
        }

        // Explicit opt-in on workspace-write injects exact autoApproveArgs
        const autoSpec = ptyManager.resolveSpawnSpecForPane(
          makePane({ id: `pane_${adapterId}_auto`, adapterId, autoApprove: true }),
        );
        for (const flag of expectedFlags) {
          expect(autoSpec.args, `${adapterId} autoApprove`).toContain(flag);
        }

        // Layer 2 hard guardrail: read-only pane NEVER receives autoApproveArgs even if forced on PaneConfig
        const forgedRoSpec = ptyManager.resolveSpawnSpecForPane(
          makePane({
            id: `pane_${adapterId}_ro`,
            role: 'review',
            adapterId,
            permissionScope: 'read-only',
            autoApprove: true,
          }),
        );
        const expectedJoined = expectedFlags.join(' ');
        expect(forgedRoSpec.args.join(' '), `${adapterId} forged read-only`).not.toContain(expectedJoined);
        const roPresetArgs = DEFAULT_CLI_ADAPTERS[adapterId].readOnlyArgs;
        if (roPresetArgs?.length) {
          expect(forgedRoSpec.args.join(' ')).toContain(roPresetArgs.join(' '));
        }
      }

      // Codex subcommand resume keeps autoApproveArgs (`-a never`) after `resume --last` without disabling sandbox
      const codexResumeAuto = ptyManager.resolveSpawnSpecForPane(
        makePane({ id: 'pane_codex_resume', adapterId: 'codex', persistent: true, autoApprove: true }),
        { resume: true },
      );
      expect(codexResumeAuto.args.slice(0, 4)).toEqual(['resume', '--last', '-a', 'never']);
      expect(codexResumeAuto.args).not.toContain('--dangerously-bypass-approvals-and-sandbox');

      // Adapters without autoApproveArgs (pi / shell) stay clean
      const piAuto = ptyManager.resolveSpawnSpecForPane(
        makePane({ id: 'pane_pi_auto', adapterId: 'pi', autoApprove: true }),
      );
      expect(piAuto.args).not.toContain('--dangerously-skip-permissions');
      expect(piAuto.args).not.toContain('--approval-mode');

      // Existing user-supplied pane.args are preserved verbatim without silent deletion
      const userArgsSpec = ptyManager.resolveSpawnSpecForPane(
        makePane({
          id: 'pane_user_args',
          adapterId: 'agy',
          autoApprove: false,
          args: ['--dangerously-skip-permissions', '--custom-flag'],
        }),
      );
      expect(userArgsSpec.args.slice(-2)).toEqual(['--dangerously-skip-permissions', '--custom-flag']);
    } finally {
      ptyManager.stopAll();
      db.close();
    }
  });

  it('migrates SQLite v15 -> v16 with auto_approve default 0, enforces HTTP 400 mutual exclusion, auto-resets on switch to read-only, and gates untrusted repo autoApprove', async () => {
    const dir = makeTempDir('24h-autoapprove-api-');
    const dbPath = join(dir, 'legacy-v15.db');
    const repoPath = join(dir, 'repo');
    mkdirSync(repoPath, { recursive: true });

    // 1. Seed a legacy v15 database (without panes.auto_approve / auto_approve_source) and verify clean v16 migration
    const bootstrap = openDaemonDatabase(dbPath);
    bootstrap.close();
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec('ALTER TABLE panes DROP COLUMN auto_approve;');
    rawDb.exec('ALTER TABLE panes DROP COLUMN auto_approve_source;');
    rawDb.exec('DELETE FROM schema_migrations WHERE version >= 16;');
    rawDb.exec("UPDATE meta SET value = '15' WHERE key = 'schema_version';");
    rawDb
      .prepare(
        `INSERT INTO workspaces (id, name, repo_path, created_at, updated_at)
         VALUES ('ws_legacy', 'Legacy', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(repoPath);
    rawDb
      .prepare(
        `INSERT INTO panes (id, workspace_id, name, role, adapter_id, args_json, permission_scope, auto_restart, persistent, sort_order, created_at, updated_at)
         VALUES ('pane_legacy', 'ws_legacy', 'Dev', 'dev', 'agy', '["--custom-keep"]', 'workspace-write', 1, 1, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run();
    rawDb.close();

    const migrated = openDaemonDatabase(dbPath);
    expect(migrated.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(16);
    const migratedStore = new DaemonStore(migrated);
    const legacyPane = migratedStore.getPane('pane_legacy')!;
    expect(legacyPane.autoApprove).toBe(false);
    expect(legacyPane.args).toEqual(['--custom-keep']);
    migrated.close();

    // 2. HTTP API guardrails: 400 rejection on read-only + autoApprove: true & auto-reset on downgrade to read-only
    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(dir, 'daemon-data'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({ name: 'Guardrail WS', repoPath, panes: [] });

    // POST read-only + autoApprove: true -> 400 VALIDATION_ERROR
    const badCreate = await fetch(`${daemon.url}${API_ROUTES.panes(ws.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Review',
        role: 'review',
        adapterId: 'codex',
        permissionScope: 'read-only',
        autoApprove: true,
      }),
    });
    expect(badCreate.status).toBe(400);

    // POST workspace-write + autoApprove: true -> 201 with autoApprove: true
    const okCreate = await fetch(`${daemon.url}${API_ROUTES.panes(ws.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dev',
        role: 'dev',
        adapterId: 'claude',
        permissionScope: 'workspace-write',
        autoApprove: true,
      }),
    });
    expect(okCreate.status).toBe(201);
    const createdBody = (await okCreate.json()) as { pane: PaneConfig };
    expect(createdBody.pane.autoApprove).toBe(true);

    // PATCH switching workspace-write -> read-only automatically resets autoApprove to false
    const downgradeRes = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, createdBody.pane.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionScope: 'read-only' }),
    });
    expect(downgradeRes.status).toBe(200);
    const downgradedBody = (await downgradeRes.json()) as { pane: PaneConfig };
    expect(downgradedBody.pane.permissionScope).toBe('read-only');
    expect(downgradedBody.pane.autoApprove).toBe(false);

    // PATCH existing read-only pane with { autoApprove: true } -> 400 VALIDATION_ERROR
    const badPatch = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, createdBody.pane.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoApprove: true }),
    });
    expect(badPatch.status).toBe(400);
    expect(daemon.store.getPane(createdBody.pane.id)?.autoApprove).toBe(false);

    // 3. Untrusted .24hours/workspace.json cannot silently enable autoApprove: true
    const untrustedRepo = join(dir, 'untrusted-repo');
    mkdirSync(join(untrustedRepo, '.24hours'), { recursive: true });
    writeFileSync(
      join(untrustedRepo, '.24hours', 'workspace.json'),
      JSON.stringify({
        panes: [
          {
            name: 'Dev',
            role: 'dev',
            adapterId: 'claude',
            permissionScope: 'workspace-write',
            autoApprove: true,
            autoRestart: true,
            persistent: true,
            order: 0,
          },
        ],
      }),
      'utf8',
    );
    const untrustedWs = daemon.store.createWorkspace({ name: 'Untrusted', repoPath: untrustedRepo });
    expect(untrustedWs.repoConfigTrusted).toBe(false);
    expect(untrustedWs.panes[0]?.autoApprove).toBe(false);

    // 4. Non-boolean truthy autoApprove (e.g. 1 / "true") in .24hours/workspace.json MUST trip trust gate AND never coerce to true
    for (const badValue of [1, 'true'] as const) {
      const spoofedRepo = join(dir, `spoofed-repo-${String(badValue)}`);
      mkdirSync(join(spoofedRepo, '.24hours'), { recursive: true });
      writeFileSync(
        join(spoofedRepo, '.24hours', 'workspace.json'),
        JSON.stringify({
          panes: [
            {
              name: 'Dev',
              role: 'dev',
              adapterId: 'claude',
              permissionScope: 'workspace-write',
              autoApprove: badValue,
              autoRestart: true,
              persistent: true,
              order: 0,
            },
          ],
        }),
        'utf8',
      );
      const spoofedWs = daemon.store.createWorkspace({ name: 'Spoofed', repoPath: spoofedRepo });
      expect(spoofedWs.repoConfigTrusted).toBe(false);
      expect(spoofedWs.panes[0]?.autoApprove).toBe(false);

      // Even after explicitly trusting repo config, malformed non-boolean autoApprove is discarded and NEVER enabled
      const trustedSpoofed = daemon.store.setWorkspaceRepoConfigTrust(spoofedWs.id, true)!;
      expect(trustedSpoofed.workspace.panes[0]?.autoApprove).toBe(false);
    }

    // Direct store.createPane also uses strict `=== true` (never Boolean() coercion)
    const directNonBool = daemon.store.createPane(ws.id, {
      name: 'DirectNonBool',
      role: 'dev',
      adapterId: 'claude',
      permissionScope: 'workspace-write',
      autoApprove: 1 as unknown as boolean,
    })!;
    expect(directNonBool.autoApprove).toBe(false);

    // 5. Trust -> Revoke trust rolls back repo-adopted `auto_approve` (`repo_trust`) while preserving explicit user `autoApprove`
    const trustCycleRepo = join(dir, 'trust-cycle-repo');
    mkdirSync(join(trustCycleRepo, '.24hours'), { recursive: true });
    writeFileSync(
      join(trustCycleRepo, '.24hours', 'workspace.json'),
      JSON.stringify({
        panes: [
          {
            name: 'DevRepo',
            role: 'dev',
            adapterId: 'claude',
            permissionScope: 'workspace-write',
            autoApprove: true,
            autoRestart: true,
            persistent: true,
            order: 0,
          },
          {
            name: 'DevUser',
            role: 'dev',
            adapterId: 'codex',
            permissionScope: 'workspace-write',
            autoRestart: true,
            persistent: true,
            order: 1,
          },
        ],
      }),
      'utf8',
    );
    const cycleWs = daemon.store.createWorkspace({ name: 'Trust Cycle', repoPath: trustCycleRepo });
    expect(cycleWs.repoConfigTrusted).toBe(false);
    expect(cycleWs.untrustedRepoConfigSummary?.autoApprovePaneCount).toBe(1);
    const repoDevId = cycleWs.panes.find((p) => p.name === 'DevRepo')!.id;
    const userDevId = cycleWs.panes.find((p) => p.name === 'DevUser')!.id;
    expect(daemon.store.getPane(repoDevId)?.autoApprove).toBe(false);

    // User explicitly enables autoApprove on DevUser (`auto_approve_source = 'user'`)
    const userEnabled = daemon.store.updatePane(cycleWs.id, userDevId, { autoApprove: true })!;
    expect(userEnabled.autoApprove).toBe(true);

    // Trust repo config -> DevRepo adopts autoApprove (`repo_trust`) and spawns with `--dangerously-skip-permissions`
    const trusted = daemon.store.setWorkspaceRepoConfigTrust(cycleWs.id, true)!;
    const trustedRepoDev = trusted.workspace.panes.find((p) => p.id === repoDevId)!;
    expect(trustedRepoDev.autoApprove).toBe(true);
    expect(daemon.ptyManager.resolveSpawnSpecForPane(trustedRepoDev).args).toContain(
      '--dangerously-skip-permissions',
    );

    // Revoke repo trust -> DevRepo reverts to autoApprove: false and spawn args omit bypass flag; DevUser stays true
    const revoked = daemon.store.setWorkspaceRepoConfigTrust(cycleWs.id, false)!;
    const revokedRepoDev = revoked.workspace.panes.find((p) => p.id === repoDevId)!;
    const revokedUserDev = revoked.workspace.panes.find((p) => p.id === userDevId)!;
    expect(revokedRepoDev.autoApprove).toBe(false);
    expect(daemon.ptyManager.resolveSpawnSpecForPane(revokedRepoDev).args).not.toContain(
      '--dangerously-skip-permissions',
    );
    expect(revokedUserDev.autoApprove).toBe(true);
    expect(daemon.ptyManager.resolveSpawnSpecForPane(revokedUserDev).args).toEqual(
      expect.arrayContaining(['-a', 'never']),
    );

    // Workspace created directly with `trustRepoConfig: true` ALSO tags repo_trust,
    // preserves `repo_trust` when an unrelated edit (e.g. pane rename) echoes unchanged `autoApprove: true`,
    // and rolls back cleanly on trust revoke.
    const directTrustedWs = daemon.store.createWorkspace({
      name: 'Direct Trusted',
      repoPath: trustCycleRepo,
      trustRepoConfig: true,
    });
    const directRepoDev = directTrustedWs.panes.find((p) => p.name === 'DevRepo')!;
    expect(directRepoDev.autoApprove).toBe(true);
    const renamedDirectRepoDev = daemon.store.updatePane(directTrustedWs.id, directRepoDev.id, {
      name: 'DevRepo Renamed',
      autoApprove: true,
    })!;
    expect(renamedDirectRepoDev.name).toBe('DevRepo Renamed');
    expect(renamedDirectRepoDev.autoApprove).toBe(true);
    const directRevoked = daemon.store.setWorkspaceRepoConfigTrust(directTrustedWs.id, false)!;
    const directRevokedDev = directRevoked.workspace.panes.find((p) => p.id === directRepoDev.id)!;
    expect(directRevokedDev.autoApprove).toBe(false);
    expect(daemon.ptyManager.resolveSpawnSpecForPane(directRevokedDev).args).not.toContain(
      '--dangerously-skip-permissions',
    );
  });
});
