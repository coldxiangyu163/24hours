import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  BRACKETED_PASTE,
  DEFAULT_CLI_ADAPTERS,
  type HandoffEvent,
  type PaneBufferResponse,
  type PaneConfig,
} from '@24hours/shared';
import {
  BracketedPasteTracker,
  CliScanner,
  DaemonStore,
  PtyManager,
  ScrollbackBuffer,
  formatAutomatedPtyPayload,
  openDaemonDatabase,
  resolvePaneLogFilePath,
  resolvePaneSessionDir,
  startDaemonServer,
  type DaemonServerHandle,
} from '../src/index.js';
import { computePromptSubmitDelayMs } from '../src/ptyManager.js';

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
    await new Promise((r) => setTimeout(r, intervalMs));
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
    const dataDir = makeTempDir('24h-bp-pty-');
    const repoDir = initTempGitRepo();
    const captureFile = join(dataDir, 'captured-stdin.json');

    // Tiny Node TUI probe that enables bracketed paste, captures raw stdin bytes, and exits
    const probeScript = join(dataDir, 'bp-probe.mjs');
    writeFileSync(
      probeScript,
      `
import { renameSync, writeFileSync } from 'node:fs';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdout.write('\\x1b[?2004hREADY\\n');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  if (buf.endsWith(${JSON.stringify(BRACKETED_PASTE.END + '\r')})) {
    const captureFile = ${JSON.stringify(captureFile)};
    writeFileSync(captureFile + '.tmp', JSON.stringify(buf), 'utf8');
    renameSync(captureFile + '.tmp', captureFile);
    process.exit(0);
  }
});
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
      name: 'BP PTY WS',
      repoPath: repoDir,
      worktreeEnabled: false,
      panes: [
        {
          name: 'BP Probe',
          role: 'custom',
          adapterId: 'pi',
          command: process.execPath,
          args: [probeScript],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const paneId = ws.panes[0].id;

    daemon.ptyManager.startPane(ws.id, paneId);
    const ready = await waitFor(
      () => daemon.ptyManager.isBracketedPasteEnabled(paneId),
      (enabled) => enabled === true,
    );
    expect(ready).toBe(true);

    const name = `${'review-evidence-'.repeat(8)}summary.txt`;
    const path = join(dataDir, name);
    writeFileSync(path, 'review details\n', 'utf8');

    // Time the actual PTY writes independently of when the child process is scheduled to read them.
    const session = daemon.ptyManager['sessions'].get(paneId)!;
    const proc = session.ptyProcess!;
    const write = proc.write.bind(proc);
    const writeTimes: number[] = [];
    const writeSpy = vi.spyOn(proc, 'write').mockImplementation((input) => {
      writeTimes.push(performance.now());
      write(input);
    });
    try {
      const handoff = await daemon.orchestrator.sendToPane(ws.id, paneId, {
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
      expect(writeSpy.mock.calls).toEqual([[payload]]);
      expect(session.lastPromptSubmitAtMs).toBe(0);

      expect(await waitFor(() => existsSync(captureFile), (ok) => ok, 4_000)).toBe(true);
      expect(JSON.parse(readFileSync(captureFile, 'utf8'))).toBe(`${payload}\r`);
      expect(writeSpy.mock.calls).toEqual([[payload], ['\r']]);
      expect(writeTimes[1] - writeTimes[0]).toBeGreaterThanOrEqual(expectedDelayMs - 5);
      expect(session.lastPromptSubmitAtMs).toBeGreaterThan(0);
    } finally {
      writeSpy.mockRestore();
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
          'Review carefully.',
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
        `developer_instructions=${JSON.stringify('Find bugs.')}`,
        '--no-alt-screen',
      ]);

      // 3. agy: `--dangerously-skip-permissions`, `--continue` (solo fallback when no sessionId), `--log-file`, `--model`, and MUST NOT inject `--settings` hooks or loopback-blocking `--sandbox`!
      const agySpec = ptyManager.resolveSpawnSpecForPane(
        basePane({
          id: 'pane_agy',
          adapterId: 'agy',
          model: 'gemini-3-pro',
        }),
        { resume: true },
      );
      const expectedAgyLog = resolvePaneLogFilePath(dataDir, 'agy', 'pane_agy');
      expect(agySpec.logFilePath).toBe(expectedAgyLog);
      expect(agySpec.args).toEqual([
        '--dangerously-skip-permissions',
        '--continue',
        '--log-file',
        expectedAgyLog,
        '--model',
        'gemini-3-pro',
      ]);
      expect(agySpec.args).not.toContain('--settings');
      expect(agySpec.args).not.toContain('--sandbox');
      expect(agySpec.settingsPath).toBeUndefined();

      // 4. omp: `--approval-mode yolo`, `--continue` (when session dir has files), `--session-dir <paneDir>`, `--model`, `--append-system-prompt` (prompt-guided read-only without stripping bash)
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
        '--approval-mode',
        'yolo',
        '--continue',
        '--session-dir',
        expectedOmpDir,
        '--model',
        'o3',
        '--append-system-prompt',
        'Be concise.',
      ]);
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
        'Read only.',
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

describe('Wave 1 Stopped-pane delivery & autoStartPanes daemon startup', () => {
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
