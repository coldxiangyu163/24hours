import { DEFAULT_SCROLLBACK_LINES, type PaneBufferReadMode } from '@24hours/shared';
import { SerializeAddon } from '@xterm/addon-serialize';
import xtermHeadless, {
  type IBuffer,
  type IBufferCell,
  type IBufferLine,
  type Terminal,
} from '@xterm/headless';
import { TerminalEscapeTail } from './terminalEscapeTail.js';
import { TerminalSnapshotState } from './terminalSnapshotState.js';

export const MIRROR_SCROLLBACK_LINES = DEFAULT_SCROLLBACK_LINES;
export const MIRROR_SNAPSHOT_WAIT_MS = 1_500;
const SNAPSHOT_WAIT_MS = MIRROR_SNAPSHOT_WAIT_MS;
const MAX_DEFERRED_OUTPUT_CHARS = 50_000_000;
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
  | { type: 'snapshot'; targetSeq: number; finish: (snapshot: PaneSnapshot | null) => void }
  | {
      type: 'read';
      targetSeq: number;
      mode: MirrorBufferReadMode;
      lines?: number;
      finish: (lines: string[] | null) => void;
    };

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
  let joined = '';
  for (let y = startY; y <= endY; y += 1) {
    const line = buffer.getLine(y);
    if (!line) continue;
    if (y < endY) {
      joined += readNonFinalWrappedSegment(line, buffer.getLine(y + 1));
    } else {
      joined += line.translateToString(true);
    }
  }
  return joined.trimEnd();
}

export class TerminalMirror {
  private terminal: {
    instance: Terminal;
    serializer: SerializeAddon;
    state: TerminalSnapshotState;
    escapeTail: TerminalEscapeTail;
  } | undefined;
  private parsedSeq: number;
  private writtenSeq: number;
  private lastSnapshot: PaneSnapshot | null = null;
  private readonly queue: MirrorOperation[] = [];
  private queueHead = 0;
  private deferredChars = 0;

  constructor(private readonly paneId: string, cols: number, rows: number, previousSeq: number) {
    const instance = new xtermHeadless.Terminal({ cols, rows, allowProposedApi: true, scrollback: MIRROR_SCROLLBACK_LINES });
    const serializer = new SerializeAddon();
    try {
      instance.loadAddon(serializer);
      this.terminal = { instance, serializer, state: new TerminalSnapshotState(instance), escapeTail: new TerminalEscapeTail() };
    } catch (error) {
      instance.dispose();
      throw error;
    }
    // The new screen starts empty, with all output from the previous process behind it.
    this.parsedSeq = this.writtenSeq = previousSeq;
  }

  write(data: string, seq: number): void {
    if (!this.terminal || !data.length) return;
    if (this.queueHead === this.queue.length) {
      this.writeChunk(data, seq);
      return;
    }
    this.deferredChars += data.length;
    if (this.deferredChars > MAX_DEFERRED_OUTPUT_CHARS) {
      console.warn(`[24hours-daemon] Terminal snapshots disabled for pane ${this.paneId}: deferred output exceeded ${MAX_DEFERRED_OUTPUT_CHARS} characters`);
      this.dispose();
      return;
    }
    this.queue.push({ type: 'write', data, seq });
  }

  resize(cols: number, rows: number): void {
    if (!this.terminal) return;
    if (this.queueHead === this.queue.length && this.parsedSeq === this.writtenSeq) {
      this.resizeTerminal(cols, rows);
    } else {
      this.queue.push({ type: 'resize', cols, rows });
    }
  }

  private hasPendingMutationAhead(): boolean {
    for (let i = this.queueHead; i < this.queue.length; i += 1) {
      const op = this.queue[i]!;
      if (op.type === 'write' || op.type === 'resize') return true;
    }
    return false;
  }

  snapshot(targetSeq: number): Promise<PaneSnapshot | null> {
    if (!this.terminal) return Promise.resolve(null);
    if (
      this.parsedSeq >= targetSeq &&
      this.parsedSeq >= this.writtenSeq &&
      !this.hasPendingMutationAhead()
    ) {
      return Promise.resolve(this.capture());
    }

    return new Promise((resolve) => {
      const operation: MirrorOperation = {
        type: 'snapshot', targetSeq,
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
    if (!this.terminal) return Promise.resolve(null);
    if (this.queueHead === this.queue.length && this.parsedSeq >= targetSeq) {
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

  dispose(): void {
    const terminal = this.terminal;
    this.terminal = undefined;
    this.lastSnapshot = null;
    for (let i = this.queueHead; i < this.queue.length; i++) {
      const operation = this.queue[i]!;
      if (operation.type === 'snapshot' || operation.type === 'read') operation.finish(null);
    }
    this.queue.length = 0;
    this.queueHead = 0;
    this.deferredChars = 0;
    terminal?.instance.dispose();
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
        this.writePart(this.terminal.instance, data.slice(start, end), end === data.length ? seq : undefined, level);
        start = end;
      }
      if (start < data.length) {
        this.writePart(this.terminal.instance, start ? data.slice(start) : data, seq);
      }
    } catch (error) {
      // Keep the raw PTY stream usable if the mirror cannot accept more writes.
      console.warn(`[24hours-daemon] Terminal snapshots disabled for pane ${this.paneId}: xterm write failed`, error);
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
      if (seq === this.writtenSeq && this.queueHead < this.queue.length) {
        // Run resize and serialization after xterm finishes its parser callback.
        queueMicrotask(() => this.drain());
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
        case 'write':
          this.deferredChars -= operation.data.length;
          this.writeChunk(operation.data, operation.seq);
          break;
        case 'resize':
          this.resizeTerminal(operation.cols, operation.rows);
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
        data: data + tail,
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
