import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { DEFAULT_SCROLLBACK_LINES, type PaneBufferReadMode } from '@24hours/shared';
import xtermHeadless, {
  type IBuffer,
  type IBufferCell,
  type IBufferLine,
  type Terminal,
} from '@xterm/headless';
import { TerminalEscapeTail } from './terminalEscapeTail.js';
import { FastTerminalSerializer } from './terminalFastSerialize.js';
import {
  TerminalSnapshotState,
  captureOverflowTabStops,
  restoreOverflowTabStops,
  type OverflowTabStops,
} from './terminalSnapshotState.js';

export const MIRROR_SCROLLBACK_LINES = DEFAULT_SCROLLBACK_LINES;
export const MIRROR_SNAPSHOT_WAIT_MS = 1_500;
const SNAPSHOT_WAIT_MS = MIRROR_SNAPSHOT_WAIT_MS;
const MAX_DEFERRED_OUTPUT_CHARS = 50_000_000;
/**
 * Maximum number of live `@xterm/headless` instances kept hot simultaneously across the
 * daemon process. Cold panes hibernate into compact deflated checkpoints (~25-60 KB vs
 * ~10-20 MB for a live 5000-line xterm cell matrix) while retaining 100% lossless
 * `DEFAULT_SCROLLBACK_LINES = 5000` fidelity on demand.
 */
const MAX_HOT_MIRRORS = 2;
/** Compact dormant UTF-8 journal into a deflated checkpoint once it exceeds 2 MiB. */
const MAX_DORMANT_JOURNAL_BYTES = 2 * 1024 * 1024;
const MAX_DORMANT_ENTRIES = 4096;
const CHARSET_SHIFTS = /[\x0e\x0f]+/g;

export type MirrorBufferReadMode = Exclude<PaneBufferReadMode, 'raw'>;

export interface MirrorReadOptions {
  mode: MirrorBufferReadMode;
  lines?: number;
}

export interface PaneSnapshot {
  data: string;
  seq: number;
  cols: number;
  rows: number;
}

type MirrorOperation =
  | { type: 'write'; data: string; seq: number }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'restoreOverflowTabs'; overflowTabs: OverflowTabStops }
  | { type: 'snapshot'; targetSeq: number; finish: (snapshot: PaneSnapshot | null) => void }
  | {
      type: 'read';
      targetSeq: number;
      mode: MirrorBufferReadMode;
      lines?: number;
      finish: (lines: string[] | null) => void;
    };

type DormantJournalEntry =
  | { type: 'write'; data: Buffer; used: number; seq: number }
  | { type: 'resize'; cols: number; rows: number };

interface HibernatedCheckpoint {
  deflated: Buffer;
  seq: number;
  cols: number;
  rows: number;
  overflowTabs?: OverflowTabStops;
}

/** Process-wide LRU pool of materialized `@xterm/headless` mirrors. */
const HOT_MIRROR_POOL = new Set<TerminalMirror>();

function touchHotMirror(mirror: TerminalMirror): void {
  HOT_MIRROR_POOL.delete(mirror);
  HOT_MIRROR_POOL.add(mirror);
}

function evictColdHotMirrors(keep: TerminalMirror): void {
  if (HOT_MIRROR_POOL.size <= MAX_HOT_MIRRORS) return;
  for (const candidate of HOT_MIRROR_POOL) {
    if (HOT_MIRROR_POOL.size <= MAX_HOT_MIRRORS) break;
    if (candidate === keep) continue;
    candidate.hibernate();
  }
}

function normalizeLineLimit(lines?: number): number | undefined {
  if (lines === undefined || !Number.isFinite(lines) || lines <= 0) {
    return undefined;
  }
  return Math.floor(lines);
}

function findLastOccupiedRow(buffer: IBuffer): number {
  for (let y = buffer.length - 1; y >= 0; y -= 1) {
    const line = buffer.getLine(y);
    if (line && line.translateToString(true).trimEnd().length > 0) {
      return y;
    }
  }
  return -1;
}

function lineHasNonDefaultStyle(
  line: IBufferLine | undefined,
  reusableCell: IBufferCell,
): boolean {
  if (!line) return false;
  for (let x = 0; x < line.length; x += 1) {
    const cell = line.getCell(x, reusableCell);
    if (cell && !cell.isAttributeDefault()) {
      return true;
    }
  }
  return false;
}

function readNonFinalWrappedSegment(
  line: IBufferLine,
  nextLine: IBufferLine | undefined,
): string {
  const endCol = line.length;
  if (endCol > 0 && nextLine) {
    const lastCell = line.getCell(endCol - 1);
    const nextFirstCell = nextLine.getCell(0);
    // When a double-width character (CJK/emoji) cannot fit in the final column, xterm leaves
    // column `cols - 1` empty (code 0, chars '', width 1) and wraps the wide character onto
    // column 0 of the continuation row. Skip that padding cell so `translateToString(false)`
    // preserves real boundary spaces without injecting a phantom space into wrapped CJK text.
    if (
      lastCell !== undefined &&
      lastCell.getCode() === 0 &&
      lastCell.getChars() === '' &&
      lastCell.getWidth() === 1 &&
      nextFirstCell !== undefined &&
      nextFirstCell.getWidth() === 2
    ) {
      return line.translateToString(false, 0, endCol - 1);
    }
  }
  return line.translateToString(false);
}

function joinWrappedLogicalLine(buffer: IBuffer, startY: number, endY: number): string {
  if (startY === endY) {
    return (buffer.getLine(startY)?.translateToString(true) ?? '').trimEnd();
  }
  const parts: string[] = [];
  for (let y = startY; y <= endY; y += 1) {
    const line = buffer.getLine(y);
    if (!line) continue;
    if (y < endY) {
      parts.push(readNonFinalWrappedSegment(line, buffer.getLine(y + 1)));
    } else {
      parts.push(line.translateToString(true));
    }
  }
  return parts.join('').trimEnd();
}

export class TerminalMirror {
  private terminal: {
    instance: Terminal;
    serializer: FastTerminalSerializer;
    state: TerminalSnapshotState;
    escapeTail: TerminalEscapeTail;
  } | undefined;
  private disposed = false;
  private readonly baseSeq: number;
  private initialCols: number;
  private initialRows: number;
  private cols: number;
  private rows: number;
  private parsedSeq: number;
  private writtenSeq: number;
  private lastSnapshot: PaneSnapshot | null = null;
  private checkpoint: HibernatedCheckpoint | null = null;
  private readonly journal: DormantJournalEntry[] = [];
  private journalBytes = 0;
  private compactAfterDrain = false;
  private readonly queue: MirrorOperation[] = [];
  private queueHead = 0;
  private deferredChars = 0;

  constructor(private readonly paneId: string, cols: number, rows: number, previousSeq: number) {
    // Start dormant (zero `@xterm/headless` allocation until snapshot/readLines or journal compaction).
    this.initialCols = cols;
    this.initialRows = rows;
    this.cols = cols;
    this.rows = rows;
    this.baseSeq = previousSeq;
    this.parsedSeq = this.writtenSeq = previousSeq;
  }

  /** Exposed for diagnostics and regression tests. */
  get isMaterialized(): boolean {
    return this.terminal !== undefined;
  }

  write(data: string, seq: number): void {
    if (this.disposed || !data.length) return;
    if (!this.terminal) {
      if (data.length > MAX_DEFERRED_OUTPUT_CHARS) {
        console.warn(
          `[24hours-daemon] Terminal snapshots disabled for pane ${this.paneId}: deferred output exceeded ${MAX_DEFERRED_OUTPUT_CHARS} characters`,
        );
        this.dispose();
        return;
      }
      this.lastSnapshot = null;
      this.writtenSeq = seq;
      const bytes = Buffer.byteLength(data);
      const previous = this.journal.at(-1);
      if (previous?.type === 'write' && previous.used + bytes <= previous.data.length) {
        previous.used += previous.data.write(data, previous.used, 'utf8');
        previous.seq = seq;
      } else {
        const buf = Buffer.allocUnsafe(Math.max(bytes, 4096));
        const used = buf.write(data, 'utf8');
        this.journal.push({ type: 'write', data: buf, used, seq });
        this.journalBytes += buf.length;
      }
      this.limitJournal();
      return;
    }

    if (this.queueHead === this.queue.length) {
      this.writeChunk(data, seq);
      return;
    }
    this.deferredChars += data.length;
    if (this.deferredChars > MAX_DEFERRED_OUTPUT_CHARS) {
      console.warn(
        `[24hours-daemon] Terminal snapshots disabled for pane ${this.paneId}: deferred output exceeded ${MAX_DEFERRED_OUTPUT_CHARS} characters`,
      );
      this.dispose();
      return;
    }
    this.queue.push({ type: 'write', data, seq });
  }

  private limitJournal(): void {
    if (this.journalBytes >= MAX_DORMANT_JOURNAL_BYTES || this.journal.length >= MAX_DORMANT_ENTRIES) {
      this.compactAfterDrain = true;
      this.materialize();
    }
  }

  resize(cols: number, rows: number): void {
    if (this.disposed) return;
    this.cols = cols;
    this.rows = rows;
    if (!this.terminal) {
      this.lastSnapshot = null;
      if (this.journal.length === 0 && !this.checkpoint) {
        this.initialCols = cols;
        this.initialRows = rows;
      } else {
        this.journal.push({ type: 'resize', cols, rows });
        this.journalBytes += 32;
        this.limitJournal();
      }
      return;
    }
    if (this.queueHead === this.queue.length && this.parsedSeq === this.writtenSeq) {
      this.resizeTerminal(cols, rows);
    } else {
      this.queue.push({ type: 'resize', cols, rows });
    }
  }

  private hasPendingMutationAhead(): boolean {
    for (let i = this.queueHead; i < this.queue.length; i += 1) {
      const op = this.queue[i]!;
      if (op.type === 'write' || op.type === 'resize' || op.type === 'restoreOverflowTabs') return true;
    }
    return false;
  }

  snapshot(targetSeq: number): Promise<PaneSnapshot | null> {
    if (this.disposed) return Promise.resolve(null);

    // Fast-path 1: exact warm cached snapshot (preserves reference equality across repeated calls).
    if (
      this.lastSnapshot &&
      this.lastSnapshot.seq >= targetSeq &&
      this.lastSnapshot.seq === this.writtenSeq &&
      this.lastSnapshot.cols === this.cols &&
      this.lastSnapshot.rows === this.rows &&
      !this.hasPendingMutationAhead()
    ) {
      if (this.terminal) touchHotMirror(this);
      return Promise.resolve(this.lastSnapshot);
    }

    // Fast-path 2: clean hibernated checkpoint — serve directly without allocating `@xterm/headless`!
    if (
      !this.terminal &&
      this.checkpoint &&
      this.journal.length === 0 &&
      this.checkpoint.seq >= targetSeq &&
      this.checkpoint.seq === this.writtenSeq &&
      this.checkpoint.cols === this.cols &&
      this.checkpoint.rows === this.rows
    ) {
      try {
        const data = inflateRawSync(this.checkpoint.deflated).toString('utf8');
        return Promise.resolve({
          data,
          seq: this.checkpoint.seq,
          cols: this.checkpoint.cols,
          rows: this.checkpoint.rows,
        });
      } catch {
        // Fall through to normal materialization if checkpoint inflation fails.
        this.checkpoint = null;
      }
    }

    // Materialize on demand if dormant.
    if (!this.terminal) {
      this.compactAfterDrain = false;
      if (!this.materialize()) return Promise.resolve(null);
    } else {
      this.compactAfterDrain = false;
      touchHotMirror(this);
    }

    if (
      this.parsedSeq >= targetSeq &&
      this.parsedSeq >= this.writtenSeq &&
      !this.hasPendingMutationAhead()
    ) {
      return Promise.resolve(this.capture());
    }

    return new Promise((resolve) => {
      const operation: MirrorOperation = {
        type: 'snapshot',
        targetSeq,
        finish: (snapshot) => {
          clearTimeout(timer);
          resolve(snapshot);
        },
      };
      const timer = setTimeout(() => {
        const index = this.queue.indexOf(operation, this.queueHead);
        if (index !== -1) this.queue.splice(index, 1);
        resolve(null);
        if (this.terminal && this.queueHead < this.queue.length) {
          this.drain();
        }
      }, SNAPSHOT_WAIT_MS);
      timer.unref();
      this.queue.push(operation);
    });
  }

  readLines(targetSeq: number, options: MirrorReadOptions): Promise<string[] | null> {
    if (this.disposed) return Promise.resolve(null);
    if (!this.terminal) {
      this.compactAfterDrain = false;
      if (!this.materialize()) return Promise.resolve(null);
    } else {
      this.compactAfterDrain = false;
      touchHotMirror(this);
    }

    if (
      this.queueHead === this.queue.length &&
      this.parsedSeq >= targetSeq &&
      this.parsedSeq >= this.writtenSeq
    ) {
      return Promise.resolve(this.extractLines(options.mode, options.lines));
    }

    return new Promise((resolve) => {
      const operation: MirrorOperation = {
        type: 'read',
        targetSeq,
        mode: options.mode,
        lines: options.lines,
        finish: (lines) => {
          clearTimeout(timer);
          resolve(lines);
        },
      };
      const timer = setTimeout(() => {
        const index = this.queue.indexOf(operation, this.queueHead);
        if (index !== -1) this.queue.splice(index, 1);
        resolve(null);
        if (this.terminal && this.queueHead < this.queue.length) {
          this.drain();
        }
      }, SNAPSHOT_WAIT_MS);
      timer.unref();
      this.queue.push(operation);
    });
  }

  /**
   * Releases the heavy `@xterm/headless` cell matrix while preserving lossless state in a
   * tiny deflated checkpoint (~25-60 KB). Safe no-op if already dormant or busy parsing.
   */
  hibernate(): boolean {
    if (this.disposed || !this.terminal) return false;
    if (this.queueHead < this.queue.length || this.parsedSeq < this.writtenSeq) {
      return false;
    }

    const terminal = this.terminal;
    const { instance } = terminal;
    const hasOutput = this.parsedSeq > this.baseSeq || this.checkpoint !== null;

    if (hasOutput) {
      const snap = this.capture();
      if (!snap) {
        // Cannot serialize cleanly right now (e.g., open escape string or out-of-range saved cursor).
        // Stay materialized until a clean serialization point is reached.
        return false;
      }
      try {
        const deflated = deflateRawSync(Buffer.from(snap.data, 'utf8'), { level: 1 });
        const overflowTabs = captureOverflowTabStops(instance);
        this.checkpoint = {
          deflated,
          seq: snap.seq,
          cols: snap.cols,
          rows: snap.rows,
          ...(overflowTabs ? { overflowTabs } : {}),
        };
      } catch {
        return false;
      }
    } else {
      this.initialCols = instance.cols;
      this.initialRows = instance.rows;
    }

    this.cols = instance.cols;
    this.rows = instance.rows;
    this.lastSnapshot = null;
    this.terminal = undefined;
    HOT_MIRROR_POOL.delete(this);
    terminal.instance.dispose();
    return true;
  }

  dispose(): void {
    this.disposed = true;
    const terminal = this.terminal;
    this.terminal = undefined;
    this.lastSnapshot = null;
    this.checkpoint = null;
    this.journal.length = 0;
    this.journalBytes = 0;
    this.compactAfterDrain = false;
    HOT_MIRROR_POOL.delete(this);
    for (let i = this.queueHead; i < this.queue.length; i++) {
      const operation = this.queue[i]!;
      if (operation.type === 'snapshot' || operation.type === 'read') operation.finish(null);
    }
    this.queue.length = 0;
    this.queueHead = 0;
    this.deferredChars = 0;
    terminal?.instance.dispose();
  }

  private materialize(): boolean {
    if (this.disposed) return false;
    if (this.terminal) return true;

    const startCols = this.checkpoint ? this.checkpoint.cols : this.initialCols;
    const startRows = this.checkpoint ? this.checkpoint.rows : this.initialRows;
    const instance = new xtermHeadless.Terminal({
      cols: startCols,
      rows: startRows,
      allowProposedApi: true,
      scrollback: MIRROR_SCROLLBACK_LINES,
    });
    const serializer = new FastTerminalSerializer(instance);
    try {
      this.terminal = {
        instance,
        serializer,
        state: new TerminalSnapshotState(instance),
        escapeTail: new TerminalEscapeTail(),
      };
    } catch (error) {
      instance.dispose();
      throw error;
    }

    touchHotMirror(this);
    evictColdHotMirrors(this);

    const savedCheckpoint = this.checkpoint;
    const pendingEntries = this.journal.splice(0, this.journal.length);
    this.journalBytes = 0;

    let startedAsyncWrite = false;
    if (savedCheckpoint) {
      let inflated: string;
      try {
        inflated = inflateRawSync(savedCheckpoint.deflated).toString('utf8');
      } catch {
        this.checkpoint = null;
        inflated = '';
      }
      if (inflated.length > 0) {
        this.parsedSeq = savedCheckpoint.seq - 1;
        this.writeChunk(inflated, savedCheckpoint.seq);
        startedAsyncWrite = true;
        if (savedCheckpoint.overflowTabs) {
          // Restore columns >= cols strictly AFTER checkpoint replay (which may emit CSI 3g)
          // and strictly BEFORE any queued resize expands the grid back out.
          this.queue.push({
            type: 'restoreOverflowTabs',
            overflowTabs: savedCheckpoint.overflowTabs,
          });
        }
      } else {
        this.parsedSeq = savedCheckpoint.seq;
        restoreOverflowTabStops(instance, savedCheckpoint.overflowTabs);
      }
    } else {
      this.parsedSeq = this.baseSeq;
    }

    if (pendingEntries.length > 0) {
      // Coalesce contiguous write chunks into single merged UTF-8 strings (splitting only on
      // resize boundaries) so waking a dormant mirror with thousands of small PTY chunks runs
      // 1 xterm.write() instead of thousands of individual parser callbacks and microtasks.
      let writeBuffers: Buffer[] = [];
      let writeSeq = this.parsedSeq;
      const flushWriteRun = () => {
        if (writeBuffers.length === 0) return;
        const text =
          writeBuffers.length === 1
            ? writeBuffers[0]!.toString('utf8')
            : Buffer.concat(writeBuffers).toString('utf8');
        writeBuffers = [];
        this.deferredChars += text.length;
        this.queue.push({ type: 'write', data: text, seq: writeSeq });
      };
      for (const entry of pendingEntries) {
        if (entry.type === 'write') {
          writeBuffers.push(entry.data.subarray(0, entry.used));
          writeSeq = entry.seq;
        } else {
          flushWriteRun();
          this.queue.push({ type: 'resize', cols: entry.cols, rows: entry.rows });
        }
      }
      flushWriteRun();
      if (!startedAsyncWrite) {
        this.drain();
      }
    } else if (!startedAsyncWrite) {
      this.writtenSeq = this.parsedSeq;
    }

    return this.terminal !== undefined;
  }

  private writeChunk(data: string, seq: number): void {
    if (!this.terminal) return;
    this.lastSnapshot = null;
    this.writtenSeq = seq;
    try {
      // The public parser has no SI/SO hook. Split after each run of shifts so
      // their completion callback precedes any later saved-cursor handler.
      let start = 0;
      CHARSET_SHIFTS.lastIndex = 0;
      while (CHARSET_SHIFTS.test(data)) {
        const end = CHARSET_SHIFTS.lastIndex;
        const level = data.charCodeAt(end - 1) === 0x0e ? 1 : 0;
        this.writePart(
          this.terminal.instance,
          data.slice(start, end),
          end === data.length ? seq : undefined,
          level,
        );
        start = end;
      }
      if (start < data.length) {
        this.writePart(this.terminal.instance, start ? data.slice(start) : data, seq);
      }
    } catch (error) {
      // Keep the raw PTY stream usable if the mirror cannot accept more writes.
      console.warn(
        `[24hours-daemon] Terminal snapshots disabled for pane ${this.paneId}: xterm write failed`,
        error,
      );
      this.dispose();
    }
  }

  private writePart(instance: Terminal, data: string, seq: number | undefined, shift?: 0 | 1): void {
    instance.write(data, () => {
      const terminal = this.terminal;
      if (!terminal) return;
      terminal.escapeTail.accept(data);
      if (shift !== undefined && terminal.escapeTail.executesC0) terminal.state.selectCharset(shift);
      if (seq === undefined) return;
      this.parsedSeq = seq;
      if (seq === this.writtenSeq) {
        if (this.queueHead < this.queue.length) {
          // Run resize and serialization after xterm finishes its parser callback.
          queueMicrotask(() => {
            try {
              this.drain();
            } catch (err) {
              console.warn(`[24hours-daemon] TerminalMirror drain failed for pane ${this.paneId}:`, err);
            }
          });
        } else if (this.compactAfterDrain) {
          this.compactAfterDrain = false;
          queueMicrotask(() => {
            try {
              this.hibernate();
            } catch {}
          });
        } else if (HOT_MIRROR_POOL.size > MAX_HOT_MIRRORS) {
          queueMicrotask(() => {
            try {
              if (this.terminal) {
                touchHotMirror(this);
                evictColdHotMirrors(this);
              }
            } catch {}
          });
        }
      }
    });
  }

  private drain(): void {
    while (this.terminal && this.queueHead < this.queue.length) {
      const operation = this.queue[this.queueHead]!;
      if (operation.type !== 'write' && this.parsedSeq < this.writtenSeq) break;
      if (
        (operation.type === 'snapshot' || operation.type === 'read') &&
        this.parsedSeq < operation.targetSeq
      ) {
        break;
      }
      this.queueHead++;
      switch (operation.type) {
        case 'write': {
          let mergedData = operation.data;
          let mergedSeq = operation.seq;
          let removedChars = operation.data.length;
          if (
            this.queueHead < this.queue.length &&
            this.queue[this.queueHead]!.type === 'write'
          ) {
            const parts: string[] = [mergedData];
            while (
              this.queueHead < this.queue.length &&
              this.queue[this.queueHead]!.type === 'write'
            ) {
              const nextOp = this.queue[this.queueHead] as Extract<
                MirrorOperation,
                { type: 'write' }
              >;
              this.queueHead++;
              parts.push(nextOp.data);
              mergedSeq = nextOp.seq;
              removedChars += nextOp.data.length;
            }
            mergedData = parts.join('');
          }
          this.deferredChars = Math.max(0, this.deferredChars - removedChars);
          this.writeChunk(mergedData, mergedSeq);
          break;
        }
        case 'resize':
          this.resizeTerminal(operation.cols, operation.rows);
          break;
        case 'restoreOverflowTabs':
          restoreOverflowTabStops(this.terminal.instance, operation.overflowTabs);
          break;
        case 'snapshot':
          operation.finish(this.capture());
          break;
        case 'read':
          operation.finish(this.extractLines(operation.mode, operation.lines));
          break;
      }
    }
    if (this.queueHead === this.queue.length) {
      this.queue.length = 0;
      this.queueHead = 0;
      if (this.compactAfterDrain && this.parsedSeq >= this.writtenSeq) {
        this.compactAfterDrain = false;
        this.hibernate();
      } else if (
        this.terminal &&
        this.parsedSeq >= this.writtenSeq &&
        HOT_MIRROR_POOL.size > MAX_HOT_MIRRORS
      ) {
        touchHotMirror(this);
        evictColdHotMirrors(this);
      }
    } else if (this.queueHead >= 256) {
      this.queue.splice(0, this.queueHead);
      this.queueHead = 0;
    }
  }

  private resizeTerminal(cols: number, rows: number): void {
    this.lastSnapshot = null;
    try {
      this.terminal?.state.resize(cols, rows);
    } catch {
      this.dispose();
    }
  }

  private extractLines(mode: MirrorBufferReadMode, lines?: number): string[] | null {
    if (!this.terminal) return null;
    try {
      const instance = this.terminal.instance;
      const buffer = instance.buffer.active;

      if (mode === 'visible') {
        const startY = buffer.baseY;
        const endY = Math.min(buffer.length, buffer.baseY + instance.rows);
        const viewport: string[] = [];
        const reusableCell = buffer.getNullCell();
        let lastActiveRow = -1;
        for (let y = startY; y < endY; y += 1) {
          const line = buffer.getLine(y);
          const text = (line?.translateToString(true) ?? '').trimEnd();
          const rowIndex = viewport.length;
          viewport.push(text);
          if (text.length > 0 || lineHasNonDefaultStyle(line, reusableCell)) {
            lastActiveRow = rowIndex;
          }
        }
        const hasActivity =
          lastActiveRow >= 0 || buffer.baseY > 0 || buffer.cursorY > 0 || buffer.cursorX > 0;
        if (!hasActivity || viewport.length === 0) {
          return [];
        }
        const cursorRow = Math.max(0, Math.min(viewport.length - 1, buffer.cursorY));
        const retainedEnd = Math.max(lastActiveRow, cursorRow);
        viewport.length = retainedEnd + 1;
        return viewport;
      }

      const lastContentY = findLastOccupiedRow(buffer);
      if (lastContentY < 0) return [];
      const limit = normalizeLineLimit(lines);

      if (mode === 'recent') {
        const startY = limit !== undefined ? Math.max(0, lastContentY + 1 - limit) : 0;
        const recent: string[] = [];
        for (let y = startY; y <= lastContentY; y += 1) {
          recent.push((buffer.getLine(y)?.translateToString(true) ?? '').trimEnd());
        }
        return recent;
      }

      // `unwrapped`: join soft-wrapped segments (`isWrapped`) into complete logical lines,
      // walking backwards from the bottommost occupied row so we only materialize `limit` lines.
      const logicalLines: string[] = [];
      let endY = lastContentY;
      while (endY >= 0 && (limit === undefined || logicalLines.length < limit)) {
        let startY = endY;
        while (startY > 0 && buffer.getLine(startY)?.isWrapped) {
          startY -= 1;
        }
        // If row 0 is itself a wrapped continuation, this logical line's head was evicted from
        // xterm's finite scrollback. Return null so callers fall back to ScrollbackBuffer
        // (`mode: 'raw'`) rather than returning a silently head-truncated logical line.
        if (startY === 0 && buffer.getLine(0)?.isWrapped) {
          return null;
        }
        logicalLines.push(joinWrappedLogicalLine(buffer, startY, endY));
        endY = startY - 1;
      }
      // Also detect exact-multiple eviction where scrollback hit its row cap and fewer logical
      // lines remain in the mirror than requested.
      if (
        limit !== undefined &&
        logicalLines.length < limit &&
        buffer.baseY >= MIRROR_SCROLLBACK_LINES
      ) {
        return null;
      }
      logicalLines.reverse();
      return logicalLines;
    } catch {
      return null;
    }
  }

  private capture(): PaneSnapshot | null {
    if (!this.terminal) return null;
    const { instance, serializer, state, escapeTail } = this.terminal;
    if (
      this.lastSnapshot &&
      this.lastSnapshot.seq === this.parsedSeq &&
      this.lastSnapshot.cols === instance.cols &&
      this.lastSnapshot.rows === instance.rows
    ) {
      return this.lastSnapshot;
    }
    const tail = escapeTail.pending;
    if (tail === null) return null;
    try {
      const data = state.serialize(serializer);
      if (data === null) return null;
      const snapshot: PaneSnapshot = {
        data: tail ? `${data}${tail}` : data,
        seq: this.parsedSeq,
        cols: instance.cols,
        rows: instance.rows,
      };
      this.lastSnapshot = snapshot;
      return snapshot;
    } catch {
      return null;
    }
  }
}
