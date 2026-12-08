import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS } from '@24hours/shared';
import xtermHeadless, { type Terminal } from '@xterm/headless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LATEST_SCHEMA_VERSION, listSchemaMigrations, openDaemonDatabase } from '../src/db.js';
import { PtyManager } from '../src/ptyManager.js';
import { CliScanner } from '../src/scanner.js';
import { DaemonStore } from '../src/store.js';
import { TerminalEscapeTail } from '../src/terminalEscapeTail.js';
import { MIRROR_SCROLLBACK_LINES, TerminalMirror } from '../src/terminalMirror.js';

let root: string;
let close: (() => void) | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), '24h-snapshot-'));
  mkdirSync(join(root, 'repo'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  close?.();
  close = undefined;
  rmSync(root, { recursive: true, force: true });
});

function openFixture(dbPath = ':memory:') {
  close?.();
  const database = openDaemonDatabase(dbPath);
  const store = new DaemonStore(database);
  const manager = new PtyManager({ store, scanner: new CliScanner(), dataDir: root, daemonUrl: 'http://127.0.0.1:0' });
  close = () => {
    manager.stopAll();
    database.close();
  };
  return { database, store, manager };
}

function createPane(store: DaemonStore, program: string) {
  const workspace = store.createWorkspace({ name: 'Terminal fixture', repoPath: join(root, 'repo'), worktreeEnabled: false, panes: [] });
  const pane = store.createPane(workspace.id, {
    name: 'Shell', role: 'dev', adapterId: 'shell', command: process.execPath, args: ['-e', program], autoRestart: false,
  })!;
  return { workspace, pane };
}

function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

function screen(terminal: Terminal) {
  const buffer = terminal.buffer.active;
  return Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index)!.translateToString(true));
}

const startupGrid = String.raw`
  process.stdout.write('START_GRID:' + process.stdout.columns + 'x' + process.stdout.rows + '\r\n');
  process.stdin.resume();
`;

describe('mirror parser sequence', () => {
  it('captures both sides of a pending resize at their exact chunk boundaries', async () => {
    const mirror = new TerminalMirror('test-pane', 120, 36, 0);
    const restored = new xtermHeadless.Terminal({ cols: 106, rows: 42, allowProposedApi: true });
    try {
      const border = '┌' + '─'.repeat(118) + '┐';
      mirror.write(`${border}\r\nFIRST_LINE\r\n`, 1);
      const beforeResize = mirror.snapshot(1);
      mirror.resize(106, 42);
      const firstAfterResize = 'FIRST_AFTER_RESIZE\r\n';
      mirror.write(firstAfterResize, 2);
      const afterResize = mirror.snapshot(2);
      const firstLiveLine = 'FIRST_LIVE_LINE\r\n';
      mirror.write(firstLiveLine, 3);

      const [before, after, latest] = await Promise.all([beforeResize, afterResize, mirror.snapshot(3)]);
      expect(before).toMatchObject({ seq: 1, cols: 120, rows: 36 });
      expect(before!.data).toContain(border);
      expect(before!.data).toContain('FIRST_LINE');
      expect(before!.data).not.toContain('FIRST_AFTER_RESIZE');
      expect(after).toMatchObject({ seq: 2, cols: 106, rows: 42 });
      expect(after!.data).not.toContain('FIRST_LIVE_LINE');
      expect(latest).toMatchObject({ seq: 3, cols: 106, rows: 42 });
      expect(latest!.data).toContain('FIRST_LIVE_LINE');

      await write(restored, after!.data + firstLiveLine);
      expect(screen(restored).filter((line) => line.startsWith('FIRST_'))).toEqual([
        'FIRST_LINE', 'FIRST_AFTER_RESIZE', 'FIRST_LIVE_LINE',
      ]);
      expect(screen(restored).join('')).toContain(border);
    } finally {
      mirror.dispose();
      restored.dispose();
    }
  });

  it('releases all pending snapshot requests when the mirror is disposed', async () => {
    const mirror = new TerminalMirror('test-pane', 120, 36, 0);
    mirror.write('old process output', 1);
    const first = mirror.snapshot(1);
    mirror.resize(106, 42);
    mirror.write('queued output', 2);
    const second = mirror.snapshot(2);
    mirror.dispose();
    await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
  });

  it('releases a snapshot with no parser acknowledgement at its deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(xtermHeadless.Terminal.prototype, 'write').mockImplementation(() => {});
    const mirror = new TerminalMirror('test-pane', 120, 36, 0);
    try {
      mirror.write('unacknowledged output', 1);
      const snapshot = mirror.snapshot(1);
      await vi.advanceTimersByTimeAsync(1_500);
      await expect(snapshot).resolves.toBeNull();
    } finally {
      mirror.dispose();
    }
  });

  it.each([
    { escape: '\x1b(', rest: '0q\x1b(B', lastLine: 'BEFORE─' },
    { escape: '\x1b]2;part', rest: 'ial\x07AFTER', lastLine: 'BEFOREAFTER' },
    { escape: '\x1bP$q', rest: 'm\x1b\\AFTER', lastLine: 'BEFOREAFTER' },
    { escape: '\x1bXignored', rest: '\x1b\\AFTER', lastLine: 'BEFOREAFTER' },
    { escape: '\x1b^ignored', rest: '\x9cAFTER', lastLine: 'BEFOREAFTER' },
    { escape: '\x1b_ignored', rest: '\x1b\\AFTER', lastLine: 'BEFOREAFTER' },
    { escape: '\x9b', rest: '2K\rAFTER', lastLine: 'AFTER' },
    { escape: '\x1b[\r', rest: 'KAFTER', lastLine: 'AFTER' },
  ])('preserves parser state at an unfinished $escape boundary', async ({ escape, rest, lastLine }) => {
    const mirror = new TerminalMirror('test-pane', 80, 24, 0);
    const restored = new xtermHeadless.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    try {
      mirror.write(`BEFORE${escape}`, 1);
      const snapshot = await mirror.snapshot(1);
      expect(snapshot?.seq).toBe(1);
      await write(restored, snapshot!.data + rest);
      expect(screen(restored).filter(Boolean)).toEqual([lastLine]);
    } finally {
      mirror.dispose();
      restored.dispose();
    }
  });

  it.each([{ lead: '\x1b]2;', end: '\x07' }, { lead: '\x1bP$q', end: '\x1b\\' }])(
    'uses raw replay while a long control string is open and resumes snapshots after its terminator',
    async ({ lead, end }) => {
      const mirror = new TerminalMirror('test-pane', 80, 24, 0);
      try {
        mirror.write(`BEFORE${lead}${'a'.repeat(2_048)}`, 1);
        expect(await mirror.snapshot(1)).toMatchObject({ seq: 1 });
        mirror.write('b'.repeat(2_048), 2);
        await expect(mirror.snapshot(2)).resolves.toBeNull();
        mirror.write(`${end}AFTER`, 3);
        expect(await mirror.snapshot(3)).toMatchObject({ seq: 3, data: expect.stringContaining('BEFOREAFTER') });
      } finally {
        mirror.dispose();
      }
    },
  );

  it('releases pending replay to the raw fallback and warns once when deferred output overflows', async () => {
    vi.spyOn(xtermHeadless.Terminal.prototype, 'write').mockImplementationOnce(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mirror = new TerminalMirror('pane-overflow', 80, 24, 0);
    try {
      mirror.write('delayed parser output', 1);
      const pending = mirror.snapshot(1);
      mirror.write('x'.repeat(50_000_001), 2);
      await expect(pending).resolves.toBeNull();
      mirror.write('later raw output', 3);
      await expect(mirror.snapshot(3)).resolves.toBeNull();
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/pane-overflow.*deferred output exceeded/));
    } finally {
      mirror.dispose();
    }
  });

  it.each([
    { name: 'origin mode', change: '', resize: false, after: '\x1b8RESTORED\x1b[3;1H\nAFTER' },
    { name: 'DECSTR', change: '\x1b[!p', resize: false, after: '\x1b8RESTORED\x1b[6;1H\nAFTER' },
    { name: 'RIS', change: '\x1bcFRESH', resize: false, after: '\x1b8RESTORED\x1b[6;1H\nAFTER' },
    { name: 'resize', change: '\x1b[?6l', resize: true, after: '\x1b8RESTORED\x1b[6;1H\nAFTER' },
  ])('keeps the saved cursor and margins consistent after $name', async ({ change, resize, after }) => {
    const mirror = new TerminalMirror('test-pane', 20, 6, 0);
    const reference = new xtermHeadless.Terminal({ cols: 20, rows: 6, allowProposedApi: true });
    const restored = new xtermHeadless.Terminal({ cols: resize ? 22 : 20, rows: 6, allowProposedApi: true });
    try {
      const before = '\x1b[1;1HHEADER\x1b[5;1HFOOTER\x1b[2;4r\x1b[?6h\x1b[2;2H\x1b7\x1b[3;4H' + change;
      mirror.write(before, 1);
      await write(reference, before);
      if (resize) {
        mirror.resize(22, 6);
        reference.resize(22, 6);
      }
      const snapshot = await mirror.snapshot(1);
      expect(snapshot?.seq).toBe(1);
      await write(restored, snapshot!.data);
      expect(restored.modes.originMode).toBe(reference.modes.originMode);
      expect([restored.buffer.active.cursorX, restored.buffer.active.cursorY])
        .toEqual([reference.buffer.active.cursorX, reference.buffer.active.cursorY]);
      await Promise.all([write(reference, after), write(restored, after)]);
      expect(screen(restored)).toEqual(screen(reference));
      expect([restored.buffer.active.cursorX, restored.buffer.active.cursorY])
        .toEqual([reference.buffer.active.cursorX, reference.buffer.active.cursorY]);
    } finally {
      mirror.dispose();
      reference.dispose();
      restored.dispose();
    }
  });

  it('keeps a saved alternate cursor through replay on the normal screen', async () => {
    const mirror = new TerminalMirror('test-pane', 24, 6, 0);
    const restored = new xtermHeadless.Terminal({ cols: 24, rows: 6, allowProposedApi: true });
    try {
      mirror.write('\x1b[?1047h\x1b[3;4H\x1b7\x1b[?1047l\x1b[1;1HNORMAL', 1);
      const snapshot = await mirror.snapshot(1);
      expect(snapshot?.seq).toBe(1);
      await write(restored, snapshot!.data);
      expect(restored.buffer.active.type).toBe('normal');
      expect(screen(restored)[0]).toBe('NORMAL');
      await write(restored, '\x1b[?1047h\x1b8ALT');
      expect(screen(restored)[2]).toBe('   ALT');
      expect([restored.buffer.active.cursorX, restored.buffer.active.cursorY]).toEqual([6, 2]);
    } finally {
      mirror.dispose();
      restored.dispose();
    }
  });

  it.each([
    { buffer: 'normal', rows: 42, smallerRows: 23, before: '\n'.repeat(MIRROR_SCROLLBACK_LINES + 41) + '\x1b7\x1b[H' },
    { buffer: 'alternate', rows: 6, smallerRows: 4, before: '\x1b[?1047h\x1b[6;1H\x1b7\x1b[?1047l' },
  ])('falls back when a saved $buffer row exceeds buffer capacity', async ({ rows, smallerRows, before }) => {
    const mirror = new TerminalMirror('test-pane', 24, rows, 0);
    try {
      mirror.write(before, 1);
      expect(await mirror.snapshot(1)).toMatchObject({ seq: 1, rows });
      mirror.resize(24, smallerRows);
      await expect(mirror.snapshot(1)).resolves.toBeNull();
      mirror.resize(24, rows);
      expect(await mirror.snapshot(1)).toMatchObject({ seq: 1, rows });
    } finally {
      mirror.dispose();
    }
  });

  it('saves the pending-wrap column so it becomes addressable after widening', async () => {
    const mirror = new TerminalMirror('test-pane', 20, 6, 0);
    const restored = new xtermHeadless.Terminal({ cols: 20, rows: 6, allowProposedApi: true });
    try {
      const row = 'x'.repeat(20);
      mirror.write(`${row}\x1b7\x1b[2;1H`, 1);
      const snapshot = await mirror.snapshot(1);
      expect(snapshot?.seq).toBe(1);
      await write(restored, snapshot!.data);
      restored.resize(22, 6);
      await write(restored, '\x1b8X');
      expect(screen(restored)[0]).toBe(`${row}X`);
      expect([restored.buffer.active.cursorX, restored.buffer.active.cursorY]).toEqual([21, 0]);
    } finally {
      mirror.dispose();
      restored.dispose();
    }
  });

  it('keeps invoked banks and a DECRC-selected map across a replay', async () => {
    const mirror = new TerminalMirror('test-pane', 24, 6, 0);
    const restored = new xtermHeadless.Terminal({ cols: 24, rows: 6, allowProposedApi: true });
    try {
      // SO selects G1 before the save. SI selects ASCII again, and the SO within OSC is ignored.
      mirror.write('\x1b)0\x1b*0\x1b+0\x0e\x1b7\x0f\x1b]2;title\x0e\x07q\x1b8\x1b[2;1H', 1);
      const snapshot = await mirror.snapshot(1);
      expect(snapshot?.seq).toBe(1);
      await write(restored, snapshot!.data);
      expect(screen(restored)[0]).toBe('q');
      await write(restored, 'q\x0fq\x1bnq\x1boq\x0eq');
      expect(screen(restored)[1]).toBe('─q───');
      expect([restored.buffer.active.cursorX, restored.buffer.active.cursorY]).toEqual([5, 1]);
    } finally {
      mirror.dispose();
      restored.dispose();
    }
  });

  it('preserves the saved charset and color through private buffer save modes', async () => {
    const mirror = new TerminalMirror('test-pane', 24, 6, 0);
    const restored = new xtermHeadless.Terminal({ cols: 24, rows: 6, allowProposedApi: true });
    try {
      mirror.write('\x1b[2;2H\x1b(0\x1b[91m\x1b[?1049h\x1b(B\x1b[32m\x1b[3;3H\x1b[?1048h\x1b[34m', 1);
      const snapshot = await mirror.snapshot(1);
      expect(snapshot?.seq).toBe(1);
      await write(restored, snapshot!.data);
      expect(restored.buffer.active.type).toBe('alternate');
      await write(restored, '\x1b[?1048lq');
      const alternateCell = restored.buffer.active.getLine(2)!.getCell(2)!;
      expect([alternateCell.getChars(), alternateCell.getFgColor()]).toEqual(['q', 2]);
      await write(restored, '\x1b[?1049lq');
      expect(restored.buffer.active.type).toBe('normal');
      const normalCell = restored.buffer.active.getLine(1)!.getCell(1)!;
      expect([normalCell.getChars(), normalCell.getFgColor()]).toEqual(['─', 9]);
    } finally {
      mirror.dispose();
      restored.dispose();
    }
  });
});

describe('PTY screen snapshots', () => {
  it('replays the reflowed screen at its captured geometry and starts with a fresh mirror after restart', async () => {
    const { store, manager } = openFixture();
    const { workspace, pane } = createPane(store, String.raw`
      const csi = '\x1b[';
      process.stdin.setRawMode?.(true);
      process.stdin.once('data', () => process.stdout.write('OLD_ONLY'));
      process.stdin.resume();
      const top = '┌' + '─'.repeat(118) + '┐';
      process.stdout.write(top + '\r\n' + 'stale text\r\n' + 'final line\r\n' +
        csi + '2A\r' + csi + '2K' + '│ refreshed 界 │' + csi + '2B\r' + csi + '?2004h');
    `);
    expect(manager.startPane(workspace.id, pane.id)).toMatchObject({ cols: 120, rows: 36 });
    await vi.waitFor(() => expect(manager.getPaneRawScrollback(pane.id)).toContain('\x1b[?2004h'));
    const raw = manager.getPaneRawScrollback(pane.id);
    expect(raw).toContain('stale text');
    expect(raw).toContain('\x1b[2K');

    const before = manager.getPaneSnapshot(pane.id);
    manager.resize(pane.id, 106, 42);
    const [original, resized] = await Promise.all([before, manager.getPaneSnapshot(pane.id)]);
    expect(original).toMatchObject({ cols: 120, rows: 36 });
    expect(resized).toMatchObject({ cols: 106, rows: 42, seq: original!.seq });
    expect(resized!.seq).toBeGreaterThan(0);
    expect(resized!.data).not.toContain('stale text');

    const reference = new xtermHeadless.Terminal({ cols: 120, rows: 36, allowProposedApi: true });
    const restored = new xtermHeadless.Terminal({ cols: 106, rows: 42, allowProposedApi: true });
    try {
      await write(reference, raw);
      reference.resize(106, 42);
      await write(restored, resized!.data);
      expect(screen(restored)).toEqual(screen(reference));
      expect(screen(restored).join('')).toContain('┌' + '─'.repeat(118) + '┐');
      expect(screen(restored)).toContain('│ refreshed 界 │');
      expect(restored.modes.bracketedPasteMode).toBe(true);
    } finally {
      reference.dispose();
      restored.dispose();
    }

    expect(manager.writeInput(pane.id, 'x', false)).toBe(true);
    await vi.waitFor(() => expect(manager.getPaneRawScrollback(pane.id)).toContain('OLD_ONLY'));
    const beforeRestart = await manager.getPaneSnapshot(pane.id);
    expect(beforeRestart!.seq).toBeGreaterThan(resized!.seq);
    expect(beforeRestart!.data).toContain('OLD_ONLY');
    const dispose = vi.spyOn(xtermHeadless.Terminal.prototype, 'dispose');
    expect(manager.restartPane(workspace.id, pane.id)).toMatchObject({ cols: 106, rows: 42 });
    const restarted = await manager.getPaneSnapshot(pane.id);
    expect(restarted!.seq).toBeGreaterThanOrEqual(beforeRestart!.seq);
    expect(restarted!.data).not.toContain('OLD_ONLY');
    expect(manager.getPaneRawScrollback(pane.id)).toContain('OLD_ONLY');
    expect(dispose).toHaveBeenCalledTimes(1);
    manager.removePaneSession(workspace.id, pane.id);
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(await manager.getPaneSnapshot(pane.id)).toBeNull();
  });

  it('restores both buffers, the alternate cursor and application modes', async () => {
    const { store, manager } = openFixture();
    const { workspace, pane } = createPane(store, String.raw`
      process.stdout.write('normal content\x1b[?1049h\x1b[3;5Halternate content\x1b[?2004h');
      process.stdin.resume();
    `);
    manager.startPane(workspace.id, pane.id);
    await vi.waitFor(() => expect(manager.getPaneRawScrollback(pane.id)).toContain('\x1b[?2004h'));
    const snapshot = (await manager.getPaneSnapshot(pane.id))!;
    const restored = new xtermHeadless.Terminal({ cols: snapshot.cols, rows: snapshot.rows, allowProposedApi: true });
    try {
      await write(restored, snapshot.data);
      expect(restored.buffer.active.type).toBe('alternate');
      expect(restored.buffer.active.getLine(2)?.translateToString(true)).toBe('    alternate content');
      expect(restored.buffer.active.cursorY).toBe(2);
      expect(restored.buffer.active.cursorX).toBe(21);
      expect(restored.buffer.normal.getLine(0)?.translateToString(true)).toBe('normal content');
      expect(restored.modes.bracketedPasteMode).toBe(true);
    } finally {
      restored.dispose();
    }
  });
});

describe('stable pane dimensions', () => {
  it('migrates an existing v8 database to nullable dimensions without changing pane configuration', () => {
    const dbPath = join(root, 'legacy.db');
    const first = openFixture(dbPath);
    const { pane } = createPane(first.store, startupGrid);
    close!();
    close = undefined;
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`ALTER TABLE panes DROP COLUMN last_cols;
        ALTER TABLE panes DROP COLUMN last_rows;
        DELETE FROM schema_migrations WHERE version >= 9;
        UPDATE meta SET value = '8' WHERE key = 'schema_version';`);
    } finally {
      legacy.close();
    }
    const migrated = openFixture(dbPath);
    expect(migrated.database.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(listSchemaMigrations(migrated.database.db).at(-1)?.version).toBe(LATEST_SCHEMA_VERSION);
    expect(migrated.store.getPane(pane.id)).toEqual(pane);
    expect(migrated.database.db.prepare('SELECT last_cols, last_rows FROM panes WHERE id = ?').get(pane.id))
      .toEqual({ last_cols: null, last_rows: null });
  });

  it('writes only stable legal grids and keeps them through configuration edits', () => {
    const { store, manager } = openFixture();
    const { workspace, pane } = createPane(store, startupGrid);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    manager.resize(pane.id, 43, 18);
    vi.advanceTimersByTime(700);
    manager.resize(pane.id, 106, 42);
    vi.advanceTimersByTime(999);
    expect(store.getPaneDimensions(pane.id)).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(store.getPaneDimensions(pane.id)).toEqual({ cols: 106, rows: 42 });

    manager.resize(pane.id, 118, 38);
    vi.advanceTimersByTime(700);
    manager.resize(pane.id, 8, 3);
    expect(manager.getPaneState(pane)).toMatchObject({ cols: 8, rows: 3 });
    vi.advanceTimersByTime(1_000);
    expect(store.getPaneDimensions(pane.id)).toEqual({ cols: 106, rows: 42 });

    manager.resize(pane.id, 501, 42);
    manager.resize(pane.id, 106, 3);
    manager.resize(pane.id, 106.5, 42);
    vi.advanceTimersByTime(1_000);
    expect(store.getPaneDimensions(pane.id)).toEqual({ cols: 106, rows: 42 });
    expect(store.updatePane(workspace.id, pane.id, { name: 'Renamed shell' })?.name).toBe('Renamed shell');
    expect(store.getPaneDimensions(pane.id)).toEqual({ cols: 106, rows: 42 });
  });

  it('spawns at defaults with no record, flushes on restart and reuses the last grid after shutdown', async () => {
    const dbPath = join(root, 'sizes.db');
    const first = openFixture(dbPath);
    const { workspace, pane } = createPane(first.store, startupGrid);
    expect(first.manager.startPane(workspace.id, pane.id)).toMatchObject({ cols: DEFAULT_PTY_COLS, rows: DEFAULT_PTY_ROWS });
    await vi.waitFor(() => expect(first.manager.getPaneRawScrollback(pane.id)).toContain(`START_GRID:${DEFAULT_PTY_COLS}x${DEFAULT_PTY_ROWS}`));

    first.manager.resize(pane.id, 106, 42);
    expect(first.store.getPaneDimensions(pane.id)).toBeUndefined();
    expect(first.manager.restartPane(workspace.id, pane.id)).toMatchObject({ cols: 106, rows: 42 });
    expect(first.store.getPaneDimensions(pane.id)).toEqual({ cols: 106, rows: 42 });
    await vi.waitFor(() => expect(first.manager.getPaneRawScrollback(pane.id)).toContain('START_GRID:106x42'));

    first.manager.resize(pane.id, 112, 39);
    const second = openFixture(dbPath);
    expect(second.store.getPaneDimensions(pane.id)).toEqual({ cols: 112, rows: 39 });
    expect(second.manager.startPane(workspace.id, pane.id)).toMatchObject({ cols: 112, rows: 39 });
    await vi.waitFor(() => expect(second.manager.getPaneRawScrollback(pane.id)).toContain('START_GRID:112x39'));
    expect(await second.manager.getPaneSnapshot(pane.id)).toMatchObject({ cols: 112, rows: 39 });
  });
});

describe('TerminalEscapeTail 8-bit C1 controls, cancellation, and truncation', () => {
  it('tracks 8-bit CSI (0x9b), DCS (0x90), OSC (0x9d), and SOS/PM/APC (0x98/0x9e/0x9f) state transitions', () => {
    // 1. 0x9b (CSI): entry -> param -> intermediate -> final, CsiIgnore, and embedded C0 execution
    const csi = new TerminalEscapeTail();
    csi.accept('plain\x9b38;5;');
    expect(csi.pending).toBe('\x9b38;5;');
    expect(csi.executesC0).toBe(true);
    csi.accept('1 '); // intermediate (0x20) keeps CSI open
    expect(csi.pending).toBe('\x9b38;5;1 ');
    csi.accept('\r'); // embedded C0 executes immediately and is stripped from pending tail
    expect(csi.pending).toBe('\x9b38;5;1 ');
    csi.accept('q'); // final byte returns to Ground
    expect(csi.pending).toBe('');

    // Malformed CSI (private marker after param) enters CsiIgnore where >= 0xa0 stays ignored until final byte
    csi.accept('\x9b1?');
    expect(csi.pending).toBe('\x9b1?');
    expect(csi.executesC0).toBe(true);
    csi.accept('\u00a0');
    expect(csi.pending).toBe('\x9b1?\u00a0');
    csi.accept('m');
    expect(csi.pending).toBe('');

    // High byte >= 0xa0 in normal CsiParam returns to Ground (unlike CsiIgnore)
    csi.accept('\x9b1\u00a0');
    expect(csi.pending).toBe('');

    // 2. 0x90 (DCS): entry -> param -> intermediate -> data -> terminated by 8-bit ST (0x9c)
    const dcs = new TerminalEscapeTail();
    dcs.accept('\x901$qpayload\u00a0');
    expect(dcs.pending).toBe('\x901$qpayload\u00a0');
    expect(dcs.executesC0).toBe(false);
    dcs.accept('\x9c');
    expect(dcs.pending).toBe('');

    // Malformed DCS enters DcsIgnore and stays open until ST
    dcs.accept('\x901?ignored');
    expect(dcs.pending).toBe('\x901?ignored');
    dcs.accept('\x9c');
    expect(dcs.pending).toBe('');

    // 3. 0x9d (OSC): open across high bytes, terminated by BEL (0x07) or 8-bit ST (0x9c)
    const osc = new TerminalEscapeTail();
    osc.accept('\x9d2;title\u00a0part');
    expect(osc.pending).toBe('\x9d2;title\u00a0part');
    expect(osc.executesC0).toBe(false);
    osc.accept('\x07');
    expect(osc.pending).toBe('');

    osc.accept('\x9d0;st-title');
    expect(osc.pending).toBe('\x9d0;st-title');
    osc.accept('\x9c');
    expect(osc.pending).toBe('');

    // 4. Other 8-bit C1 ignored strings: SOS (0x98), PM (0x9e), APC (0x9f)
    for (const lead of ['\x98', '\x9e', '\x9f']) {
      const ignored = new TerminalEscapeTail();
      ignored.accept(`${lead}body`);
      expect(ignored.pending).toBe(`${lead}body`);
      expect(ignored.executesC0).toBe(false);
      ignored.accept('\x9c');
      expect(ignored.pending).toBe('');
    }
  });

  it('aborts open sequences on CAN (0x18), SUB (0x1a), and C1 controls (0x80-0x9f), replaces on new introducer, and enforces the 4096-char cap', () => {
    const sequences = ['\x9b31;', '\x90$qdata', '\x9d2;title', '\x1b('];
    // CAN (0x18), SUB (0x1a), and non-introducer C1 controls across 0x80..0x9f reset state to Ground
    for (const opener of sequences) {
      for (const terminator of ['\x18', '\x1a', '\x80', '\x85', '\x9a', '\x9c']) {
        const tail = new TerminalEscapeTail();
        tail.accept(opener);
        expect(tail.pending).toBe(opener);
        tail.accept(terminator);
        expect(tail.pending, `opener=${JSON.stringify(opener)} terminator=${JSON.stringify(terminator)}`).toBe('');
      }
    }

    // A new C1 introducer starts a replacement sequence and discards the previous partial tail
    const replaced = new TerminalEscapeTail();
    replaced.accept('\x9d2;abandoned\x9b32');
    expect(replaced.pending).toBe('\x9b32');
    replaced.accept('m');
    expect(replaced.pending).toBe('');

    // Retention limit: exactly 4096 chars retained; 4097 chars returns null until terminated
    const exactLimit = new TerminalEscapeTail();
    const maxPayload = `\x9d${'a'.repeat(4_095)}`;
    exactLimit.accept(maxPayload);
    expect(exactLimit.pending).toBe(maxPayload);
    exactLimit.accept('b'); // crosses 4096 -> null
    expect(exactLimit.pending).toBeNull();
    exactLimit.accept('more'); // stays null while open
    expect(exactLimit.pending).toBeNull();
    exactLimit.accept('\x9c'); // C1 ST resets cleanly back to Ground
    expect(exactLimit.pending).toBe('');
  });
});
