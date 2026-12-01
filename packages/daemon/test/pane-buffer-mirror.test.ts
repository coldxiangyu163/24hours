import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import xtermHeadless from '@xterm/headless';
import { API_ROUTES, type PaneBufferResponse } from '@24hours/shared';
import { startDaemonServer, type DaemonServerHandle } from '../src/index.js';
import { TerminalMirror } from '../src/terminalMirror.js';

const tempDirs: string[] = [];
const handles: DaemonServerHandle[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
  stepMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return await predicate();
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (handles.length > 0) {
    await handles.pop()!.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Task #29: TerminalMirror text export (visible, recent, unwrapped)', () => {
  it('eliminates \\r and CSI cursor redraw noise, trims trailing padding spaces, and preserves screen structure', async () => {
    const mirror = new TerminalMirror('pane-redraw', 40, 8, 0);
    try {
      mirror.write(
        [
          'Spinner 10%\rSpinner 50%\rSpinner 100% done',
          'stale header line',
          'body line',
          '\x1b[2A\r\x1b[2K\x1b[32mclean header line\x1b[0m\x1b[1B\r',
          '\x1b[44mSTATUS BAR          \x1b[0m',
          '',
          'footer line',
        ].join('\r\n'),
        1,
      );

      const visible = await mirror.readLines(1, { mode: 'visible' });
      const recent = await mirror.readLines(1, { mode: 'recent', lines: 20 });
      const unwrapped = await mirror.readLines(1, { mode: 'unwrapped', lines: 20 });

      const expected = [
        'Spinner 100% done',
        'clean header line',
        'body line',
        'STATUS BAR',
        '',
        'footer line',
      ];
      expect(visible).toEqual(expected);
      expect(recent).toEqual(expected);
      expect(unwrapped).toEqual(expected);
      for (const line of unwrapped ?? []) {
        expect(line).not.toContain('Spinner 10%');
        expect(line).not.toContain('stale header');
        expect(line).not.toContain('\x1b');
      }
    } finally {
      mirror.dispose();
    }
  });

  it('rejoins soft-wrapped long paths, JSON, CJK text at odd columns, and boundary spaces in unwrapped mode while preserving physical rows in recent/visible', async () => {
    const longPath =
      'packages/daemon/src/components/very-long-directory-name/terminal-mirror-reader.ts';
    const longJson =
      '{"status":"ok","headSha":"abcdef0123456789","files":["packages/daemon/src/a.ts","packages/cli/src/b.ts"]}';
    const boundarySpaceLine = '123456789 nextword 12345678  two-spaces';

    // Narrow 10-col terminal forces exact boundary-space wraps (`123456789 ` + `nextword`)
    // and multi-row wrapping across scrollback + viewport (rows=6).
    const mirror = new TerminalMirror('pane-wrap', 10, 6, 0);
    try {
      const payload = [
        'hist-01',
        'hist-02',
        'hist-03',
        longPath,
        longJson,
        boundarySpaceLine,
        'TAIL_OK',
      ].join('\r\n') + '\r\n';
      mirror.write(payload, 1);

      const allUnwrapped = await mirror.readLines(1, { mode: 'unwrapped', lines: 20 });
      expect(allUnwrapped).toEqual([
        'hist-01',
        'hist-02',
        'hist-03',
        longPath,
        longJson,
        boundarySpaceLine,
        'TAIL_OK',
      ]);

      const lastThreeLogical = await mirror.readLines(1, { mode: 'unwrapped', lines: 3 });
      expect(lastThreeLogical).toEqual([longJson, boundarySpaceLine, 'TAIL_OK']);

      const recentPhysical = await mirror.readLines(1, { mode: 'recent', lines: 5 });
      expect(recentPhysical).not.toBeNull();
      expect(recentPhysical!.length).toBe(5);
      expect(recentPhysical!.at(-1)).toBe('TAIL_OK');
      // Physical rows are hard-wrapped at 10 cols
      expect(recentPhysical!.every((line) => line.length <= 10)).toBe(true);

      const visibleViewport = await mirror.readLines(1, { mode: 'visible' });
      expect(visibleViewport).not.toBeNull();
      expect(visibleViewport!.length).toBeLessThanOrEqual(6);
      expect(visibleViewport!.at(-1)).toBe('TAIL_OK');
      expect(visibleViewport!.join('\n')).not.toContain('hist-01');
    } finally {
      mirror.dispose();
    }

    // Odd-column (11 cols) CJK wrapping: must NOT inject phantom spaces at wide-char padding cells,
    // while preserving genuine explicit spaces immediately before a wide-char wrap.
    const cjkMirror = new TerminalMirror('pane-cjk', 11, 8, 0);
    try {
      const longChinese = '这是一段超过终端列宽的中文长段落测试';
      const asciiPlusChinese = '1234567890中文边界不加空格';
      const spacePlusChinese = '123456789 中文前保留真实空格';
      cjkMirror.write(`${longChinese}\r\n${asciiPlusChinese}\r\n${spacePlusChinese}\r\n`, 1);

      const lines = await cjkMirror.readLines(1, { mode: 'unwrapped', lines: 10 });
      expect(lines).toEqual([longChinese, asciiPlusChinese, spacePlusChinese]);
    } finally {
      cjkMirror.dispose();
    }
  });

  it('respects ordered queue boundaries around resize, supports alternate screen, and safely returns null on dispose or timeout', async () => {
    const mirror = new TerminalMirror('pane-order', 20, 6, 0);
    try {
      mirror.write('1234567890123456789012345\r\n', 1);
      const beforeResize = mirror.readLines(1, { mode: 'recent', lines: 10 });
      mirror.resize(30, 6);
      mirror.write('AFTER_RESIZE\r\n', 2);
      const afterResize = mirror.readLines(2, { mode: 'recent', lines: 10 });

      const [before, after] = await Promise.all([beforeResize, afterResize]);
      expect(before).toEqual(['12345678901234567890', '12345']);
      expect(after).toEqual(['1234567890123456789012345', 'AFTER_RESIZE']);

      // Alternate screen active buffer read
      mirror.write('\x1b[?1049h\x1b[2;1HALT_HEADER\x1b[4;1HALT_BODY', 3);
      const altVisible = await mirror.readLines(3, { mode: 'visible' });
      expect(altVisible).toEqual(['', 'ALT_HEADER', '', 'ALT_BODY']);
    } finally {
      mirror.dispose();
    }

    // Pending read resolves null on dispose
    const disposable = new TerminalMirror('pane-dispose', 40, 10, 0);
    disposable.write('pending chunk', 1);
    const pendingRead = disposable.readLines(1, { mode: 'unwrapped', lines: 10 });
    disposable.dispose();
    await expect(pendingRead).resolves.toBeNull();

    // Parser stall timeout resolves null safely without throwing
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(xtermHeadless.Terminal.prototype, 'write').mockImplementation(() => {});
    const stalled = new TerminalMirror('pane-timeout', 40, 10, 0);
    try {
      stalled.write('never acknowledged', 1);
      const timedOut = stalled.readLines(1, { mode: 'unwrapped', lines: 10 });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(timedOut).resolves.toBeNull();
    } finally {
      stalled.dispose();
    }
  });
});

describe('Task #29: HTTP /buffer & PtyManager.readPaneBuffer integration', () => {
  it('serves unwrapped/recent/visible/raw modes over HTTP, validates invalid modes with 400, and falls back smoothly to ScrollbackBuffer', async () => {
    const root = createTempDir('24h-t29-buffer-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    mkdirSync(repoDir, { recursive: true });

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const longPath =
      'packages/daemon/src/very-long-module-path/with-nested-segments/server-mirror-reader.ts';
    const longJson = '{"ok":true,"task":29,"summary":"unwrapped-mirror-buffer-check"}';
    const longChinese = '这是一段超过终端列宽的中文长段落验证信息';
    const boundaryLine = '01234567890123456789012 next-token';

    const script = `
      const lines = [
        'SCROLL_OLD_01',
        'SCROLL_OLD_02',
        'SCROLL_OLD_03',
        'SCROLL_OLD_04',
        'SCROLL_OLD_05',
        'Loading 20%\\rLoading 80%\\r\\x1b[32mLoaded 100%\\x1b[0m',
        'stale-row\\r\\nkeep-row\\x1b[1A\\r\\x1b[2Krefreshed-row\\x1b[1B\\r',
        ${JSON.stringify(longPath)},
        ${JSON.stringify(longJson)},
        ${JSON.stringify(longChinese)},
        ${JSON.stringify(boundaryLine)},
        'MARKER_DONE',
      ];
      process.stdout.write(lines.join('\\r\\n') + '\\r\\n');
      process.stdin.resume();
    `;

    const ws = daemon.store.createWorkspace({
      name: 'Mirror Buffer Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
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
        {
          name: 'IdleStopped',
          role: 'review',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', 'process.stdout.write("NATURAL_EXIT_LINE\\r\\n"); process.exit(0);'],
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: false,
          order: 1,
        },
      ],
    });
    const devPane = ws.panes.find((p) => p.name === 'Dev')!;
    const stoppedPane = ws.panes.find((p) => p.name === 'IdleStopped')!;

    // Narrow 24x8 grid so all long lines soft-wrap and early history scrolls off viewport
    daemon.ptyManager.resize(devPane.id, 24, 8);
    daemon.ptyManager.startPane(ws.id, devPane.id);

    expect(
      await waitForCondition(
        () => daemon.ptyManager.getPaneRawScrollback(devPane.id).includes('MARKER_DONE'),
        3_000,
      ),
    ).toBe(true);

    // 1. Default GET /buffer -> unwrapped mode, clean output, zero redraw remnants, long lines joined
    const defaultRes = await fetch(
      `${daemon.url}${API_ROUTES.paneBuffer(ws.id, devPane.id)}?lines=50`,
    );
    expect(defaultRes.status).toBe(200);
    const defaultBuf = (await defaultRes.json()) as PaneBufferResponse;
    expect(defaultBuf.paneId).toBe(devPane.id);
    expect(defaultBuf.mode).toBe('unwrapped');
    expect(defaultBuf.raw).toBeUndefined();
    expect(defaultBuf.cleanLines).toEqual(defaultBuf.lines);
    expect(defaultBuf.lines).toContain('Loaded 100%');
    expect(defaultBuf.lines).toContain('refreshed-row');
    expect(defaultBuf.lines).toContain('keep-row');
    expect(defaultBuf.lines).toContain(longPath);
    expect(defaultBuf.lines).toContain(longJson);
    expect(defaultBuf.lines).toContain(longChinese);
    expect(defaultBuf.lines).toContain(boundaryLine);
    expect(defaultBuf.lines.join('\n')).not.toContain('Loading 20%');
    expect(defaultBuf.lines.join('\n')).not.toContain('stale-row');
    expect(defaultBuf.lines.every((l) => !l.includes('\x1b'))).toBe(true);

    // 2. ?mode=recent&lines=6 -> physical wrapped rows with history
    const recentRes = await fetch(
      `${daemon.url}${API_ROUTES.paneBuffer(ws.id, devPane.id)}?mode=recent&lines=6`,
    );
    expect(recentRes.status).toBe(200);
    const recentBuf = (await recentRes.json()) as PaneBufferResponse;
    expect(recentBuf.mode).toBe('recent');
    expect(recentBuf.lines.length).toBe(6);
    expect(recentBuf.lines.at(-1)).toBe('MARKER_DONE');
    expect(recentBuf.lines.every((l) => l.length <= 24)).toBe(true);

    // 3. ?mode=visible -> current viewport only (excludes scrolled-off SCROLL_OLD_01)
    const visibleRes = await fetch(
      `${daemon.url}${API_ROUTES.paneBuffer(ws.id, devPane.id)}?mode=visible`,
    );
    expect(visibleRes.status).toBe(200);
    const visibleBuf = (await visibleRes.json()) as PaneBufferResponse;
    expect(visibleBuf.mode).toBe('visible');
    expect(visibleBuf.lines.length).toBeLessThanOrEqual(8);
    expect(visibleBuf.lines.at(-1)).toBe('MARKER_DONE');
    expect(visibleBuf.lines.join('\n')).not.toContain('SCROLL_OLD_01');

    // 4. ?mode=raw, ?raw=1, ?ansi=1 -> compatible raw ANSI scrollback response
    for (const qs of ['lines=50&mode=raw', 'lines=50&raw=1', 'lines=50&ansi=1']) {
      const rawRes = await fetch(`${daemon.url}${API_ROUTES.paneBuffer(ws.id, devPane.id)}?${qs}`);
      expect(rawRes.status).toBe(200);
      const rawBuf = (await rawRes.json()) as PaneBufferResponse;
      expect(rawBuf.mode).toBe('raw');
      expect(rawBuf.raw).toContain('\x1b[32mLoaded 100%\x1b[0m');
      expect(rawBuf.lines.some((l) => l.includes('\x1b[32m'))).toBe(true);
      expect(rawBuf.cleanLines?.some((l) => l.includes('Loaded 100%'))).toBe(true);
      expect(rawBuf.cleanLines?.every((l) => !l.includes('\x1b'))).toBe(true);
    }

    // 5. Invalid mode -> HTTP 400 VALIDATION_ERROR
    for (const badQs of ['mode=invalid', 'mode=']) {
      const badRes = await fetch(
        `${daemon.url}${API_ROUTES.paneBuffer(ws.id, devPane.id)}?${badQs}`,
      );
      expect(badRes.status).toBe(400);
      const errBody = (await badRes.json()) as { error: { code: string; message: string } };
      expect(errBody.error.code).toBe('VALIDATION_ERROR');
    }

    // 6. Fallback when mirror read returns null (timeout / unavailable) -> ScrollbackBuffer (mode: 'raw', clean lines)
    const mirrorSpy = vi.spyOn(TerminalMirror.prototype, 'readLines').mockResolvedValueOnce(null);
    const fallbackTimeoutRes = await fetch(
      `${daemon.url}${API_ROUTES.paneBuffer(ws.id, devPane.id)}?mode=unwrapped&lines=50`,
    );
    expect(fallbackTimeoutRes.status).toBe(200);
    expect(mirrorSpy).toHaveBeenCalledTimes(1);
    const fallbackTimeoutBuf = (await fallbackTimeoutRes.json()) as PaneBufferResponse;
    expect(fallbackTimeoutBuf.mode).toBe('raw');
    expect(fallbackTimeoutBuf.raw).toBeUndefined();
    expect(fallbackTimeoutBuf.lines.length).toBeGreaterThan(0);
    expect(fallbackTimeoutBuf.lines.join('\n')).toContain('MARKER_DONE');
    expect(fallbackTimeoutBuf.lines.every((l) => !l.includes('\x1b'))).toBe(true);

    // 7. Fallback when pane is stopped/exited -> ScrollbackBuffer (mode: 'raw', non-empty clean lines)
    daemon.ptyManager.stopPane(ws.id, devPane.id);
    const stoppedRes = await fetch(
      `${daemon.url}${API_ROUTES.paneBuffer(ws.id, devPane.id)}?lines=50`,
    );
    expect(stoppedRes.status).toBe(200);
    const stoppedBuf = (await stoppedRes.json()) as PaneBufferResponse;
    expect(stoppedBuf.mode).toBe('raw');
    expect(stoppedBuf.raw).toBeUndefined();
    expect(stoppedBuf.lines.length).toBeGreaterThan(0);
    expect(stoppedBuf.lines.join('\n')).toContain('MARKER_DONE');
    expect(stoppedBuf.cleanLines).toEqual(stoppedBuf.lines);

    // 8. Never-started pane -> mode: 'raw', empty lines, no error
    const neverStartedRes = await fetch(
      `${daemon.url}${API_ROUTES.paneBuffer(ws.id, stoppedPane.id)}?lines=20`,
    );
    expect(neverStartedRes.status).toBe(200);
    const neverStartedBuf = (await neverStartedRes.json()) as PaneBufferResponse;
    expect(neverStartedBuf).toEqual({
      paneId: stoppedPane.id,
      mode: 'raw',
      lines: [],
      cleanLines: [],
    });

    // 9. Naturally exited pane -> smooth fallback to ScrollbackBuffer preserving output
    daemon.ptyManager.startPane(ws.id, stoppedPane.id);
    expect(
      await waitForCondition(
        () =>
          daemon.ptyManager.getPaneState(stoppedPane).status === 'exited' &&
          daemon.ptyManager.getPaneRawScrollback(stoppedPane.id).includes('NATURAL_EXIT_LINE'),
        3_000,
      ),
    ).toBe(true);
    const exitedRes = await fetch(
      `${daemon.url}${API_ROUTES.paneBuffer(ws.id, stoppedPane.id)}?lines=20`,
    );
    expect(exitedRes.status).toBe(200);
    const exitedBuf = (await exitedRes.json()) as PaneBufferResponse;
    expect(exitedBuf.mode).toBe('raw');
    expect(exitedBuf.raw).toBeUndefined();
    expect(exitedBuf.lines.join('\n')).toContain('NATURAL_EXIT_LINE');
    expect(exitedBuf.cleanLines).toEqual(exitedBuf.lines);
  });
});
