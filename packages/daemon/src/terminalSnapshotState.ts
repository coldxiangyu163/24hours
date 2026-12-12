import type { IBuffer, Terminal } from '@xterm/headless';
import { DEFAULT_CHARSET, TerminalCharsets } from './terminalCharsets.js';
import type { TerminalBufferSerializer } from './terminalFastSerialize.js';
import { TerminalRendition, serializeSavedRendition, type SavedRendition } from './terminalRendition.js';

interface Margins {
  top: number;
  bottom: number;
}

interface SavedCursor {
  x: number;
  // Absolute buffer row. Null means that column reflow made it indeterminate.
  line: number | null;
  rendition: SavedRendition;
  charset: string;
}

interface BufferState {
  margins?: Margins;
  saved?: SavedCursor;
}

interface InternalBufferWithTabs {
  tabs?: Record<number, boolean>;
}

interface InternalBufferTabsCarrier {
  _core?: {
    _bufferService?: {
      buffers?: {
        normal?: InternalBufferWithTabs;
        alt?: InternalBufferWithTabs;
        alternate?: InternalBufferWithTabs;
      };
    };
  };
}

function getInternalBuffer(
  terminal: Terminal,
  type: IBuffer['type'],
): InternalBufferWithTabs | undefined {
  const buffers = (terminal as unknown as InternalBufferTabsCarrier)._core?._bufferService?.buffers;
  if (!buffers) return undefined;
  return type === 'alternate' ? (buffers.alt ?? buffers.alternate) : buffers.normal;
}

export interface OverflowTabStops {
  normal?: number[];
  alternate?: number[];
}

/**
 * Captures tab stops stored at columns `>= terminal.cols` (retained by xterm after a narrow
 * resize so expanding back restores them). Returns `undefined` when none exist.
 */
export function captureOverflowTabStops(terminal: Terminal): OverflowTabStops | undefined {
  const minCol = terminal.cols;
  const collect = (tabs?: Record<number, boolean>): number[] | undefined => {
    if (!tabs) return undefined;
    const cols: number[] = [];
    for (const key of Object.keys(tabs)) {
      if (!tabs[Number(key)]) continue;
      const col = Number(key);
      if (Number.isInteger(col) && col >= minCol) {
        cols.push(col);
      }
    }
    if (cols.length === 0) return undefined;
    cols.sort((a, b) => a - b);
    return cols;
  };
  const normal = collect(getInternalBuffer(terminal, 'normal')?.tabs);
  const alternate = collect(getInternalBuffer(terminal, 'alternate')?.tabs);
  if (!normal && !alternate) return undefined;
  return {
    ...(normal ? { normal } : {}),
    ...(alternate ? { alternate } : {}),
  };
}

/**
 * Re-applies out-of-viewport tab stops (`col >= cols`) onto a freshly hydrated headless terminal
 * immediately after checkpoint replay and before any queued resize expands the grid back out.
 */
export function restoreOverflowTabStops(
  terminal: Terminal,
  overflow: OverflowTabStops | undefined,
): void {
  if (!overflow) return;
  const normalTabs = getInternalBuffer(terminal, 'normal')?.tabs;
  if (overflow.normal && normalTabs) {
    for (const col of overflow.normal) {
      normalTabs[col] = true;
    }
  }
  const alternateTabs = getInternalBuffer(terminal, 'alternate')?.tabs;
  if (overflow.alternate && alternateTabs) {
    for (const col of overflow.alternate) {
      alternateTabs[col] = true;
    }
  }
}

const SERIALIZED_ALT_START = '\x1b[?1049h\x1b[H';
const ENTER_ALT = '\x1b[?1047h';
const LEAVE_ALT = '\x1b[?1047l';
const SAVE_CURSOR = '\x1b7';
const RESTORE_CURSOR = '\x1b8';
const RESET_RENDITION = '\x1b[0m';
const CLEAR_BUFFER = '\x1b[3J\x1b[2J\x1b[H';

function position(x: number, y: number): string {
  return `\x1b[${y + 1};${x + 1}H`;
}

function hasWrappedRows(buffer: IBuffer): boolean {
  for (let i = 0; i < buffer.length; i++) {
    if (buffer.getLine(i)?.isWrapped) return true;
  }
  return false;
}

function trimmedOnShrink(buffer: IBuffer, rows: number, scrollback: number): number {
  const { baseY, cursorY, length } = buffer;
  return Math.max(0, Math.min(length, baseY + Math.max(rows, cursorY + 1)) - rows - scrollback);
}

/** Observes the xterm controls whose state is absent from SerializeAddon output. */
export class TerminalSnapshotState {
  private readonly buffers: Record<IBuffer['type'], BufferState> = { normal: {}, alternate: {} };
  private readonly rendition = new TerminalRendition();
  private readonly charsets: TerminalCharsets;
  private mouseEncoding = 0;

  constructor(private readonly terminal: Terminal) {
    this.charsets = new TerminalCharsets(terminal.parser);
    terminal.parser.registerCsiHandler({ final: 'm' }, (params) => {
      this.rendition.apply(params);
      return false;
    });
    const save = () => {
      const buffer = terminal.buffer.active;
      this.saveCursor(buffer.type, buffer.cursorX, buffer.baseY + buffer.cursorY);
      return false;
    };
    terminal.parser.registerEscHandler({ final: '7' }, save);
    terminal.parser.registerCsiHandler({ final: 's' }, save);
    const restore = () => {
      this.restoreSavedState(terminal.buffer.active.type);
      return false;
    };
    terminal.parser.registerEscHandler({ final: '8' }, restore);
    terminal.parser.registerCsiHandler({ final: 'u' }, restore);
    terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      this.recordPrivateSaves(params);
      for (const param of params) if (param === 1006 || param === 1016) this.mouseEncoding = param;
      return false;
    });
    terminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      let type = terminal.buffer.active.type;
      for (const param of params) {
        if (param === 1006 || param === 1016) this.mouseEncoding = 0;
        if (param === 47 || param === 1047 || param === 1049) type = 'normal';
        if (param === 1048 || param === 1049) this.restoreSavedState(type);
      }
      return false;
    });
    terminal.parser.registerCsiHandler({ final: 'r' }, (params) => {
      let top = 0;
      let bottom = 0;
      for (const param of params) {
        if (typeof param !== 'number') continue;
        if (top) {
          bottom = param;
          break;
        }
        top = param || 1;
      }
      const rows = terminal.rows;
      bottom = !bottom || bottom > rows ? rows : bottom;
      if (bottom > top) {
        this.buffers[terminal.buffer.active.type].margins = top === 1 && bottom === rows
          ? undefined
          : { top: top - 1, bottom: bottom - 1 };
      }
      return false;
    });
    terminal.parser.registerEscHandler({ final: 'c' }, () => {
      this.mouseEncoding = 0;
      this.buffers.normal = {};
      this.buffers.alternate = {};
      this.rendition.reset();
      this.charsets.reset();
      return false;
    });
    terminal.parser.registerCsiHandler({ intermediates: '!', final: 'p' }, () => {
      const buffer = terminal.buffer.active;
      this.rendition.reset();
      this.charsets.reset();
      this.buffers[buffer.type] = {};
      if (buffer.baseY) this.saveCursor(buffer.type, 0, buffer.baseY);
      return false;
    });
    terminal.buffer.onBufferChange((active) => {
      // Leaving the alternate buffer clears its scroll region. xterm retains its saved cursor.
      if (active.type === 'normal') this.buffers.alternate.margins = undefined;
    });
  }

  selectCharset(level: 0 | 1): void {
    this.charsets.select(level);
  }

  resize(cols: number, rows: number): void {
    const { terminal, buffers } = this;
    const oldCols = terminal.cols;
    if (cols === oldCols && rows === terminal.rows) return;
    const normal = terminal.buffer.normal;
    const { baseY, cursorY } = normal;
    const alternate = terminal.buffer.alternate;
    const saved = buffers.normal.saved;
    const savedAlternate = buffers.alternate.saved;
    const scrollback = terminal.options.scrollback ?? 0;
    const shrinks = rows < terminal.rows;
    const trimmed = shrinks && saved ? trimmedOnShrink(normal, rows, scrollback) : 0;
    const alternateTrimmed = shrinks && savedAlternate ? trimmedOnShrink(alternate, rows, 0) : 0;
    const resizeAlternateCursor = alternate.length > 0;
    const mayMergeBelowCursor = saved?.line != null && cols > oldCols
      && saved.line > baseY + cursorY && hasWrappedRows(normal);

    terminal.resize(cols, rows);
    buffers.normal.margins = buffers.alternate.margins = undefined;
    if (resizeAlternateCursor && savedAlternate) {
      savedAlternate.x = Math.min(savedAlternate.x, terminal.cols - 1);
      if (savedAlternate.line !== null) savedAlternate.line = Math.max(0, savedAlternate.line - alternateTrimmed);
    }

    if (!saved) return;
    saved.x = Math.min(saved.x, terminal.cols - 1);
    if (saved.line === null) return;
    const previousLine = baseY + cursorY - trimmed;
    const currentLine = normal.baseY + normal.cursorY;
    // xterm shifts the saved row by the same reflow delta as the cursor until
    // the cursor hits the top of the buffer or the scrollback limit.
    if ((mayMergeBelowCursor && currentLine === 0) || (cols < oldCols && normal.baseY === scrollback)) {
      saved.line = null;
      return;
    }
    const reflowDelta = cols === oldCols ? 0 : currentLine - previousLine;
    saved.line = Math.max(0, saved.line - trimmed + reflowDelta);
    if (reflowDelta > 0) saved.line = Math.min(saved.line, normal.baseY + terminal.rows - 1);
  }

  serialize(serializer: TerminalBufferSerializer): string | null {
    const { terminal, buffers } = this;
    const origin = terminal.modes.originMode;
    const active = terminal.buffer.active;
    const inAlternate = active.type === 'alternate';
    const prepareNormal = this.prepareSave(buffers.normal.saved, false);
    const prepareAlternate = this.prepareSave(buffers.alternate.saved, true);
    if (prepareNormal === null || prepareAlternate === null) return null;

    const normalState = this.restoreMargins(terminal.buffer.normal, buffers.normal.margins, !inAlternate && origin);
    const textState = this.restoreTextState(active, origin);
    if (normalState === null || textState === null) return null;
    const normalTabs = this.serializeCustomTabStops('normal');
    const alternateTabs = this.serializeCustomTabStops('alternate');
    const preamble =
      (!inAlternate && alternateTabs ? ENTER_ALT + alternateTabs + LEAVE_ALT : '') +
      prepareAlternate +
      prepareNormal +
      normalTabs;
    const data = serializer.serialize() + (this.mouseEncoding ? `\x1b[?${this.mouseEncoding}h` : '');
    if (!inAlternate) return preamble + data + normalState + textState;

    const alternateState = this.restoreMargins(active, buffers.alternate.margins, origin);
    const split = data.indexOf(SERIALIZED_ALT_START);
    if (split === -1 || alternateState === null) return null;
    // Restore normal margins before switching. 1047 preserves the normal
    // saved cursor, and each serialized buffer starts with default rendition.
    return preamble + data.slice(0, split) + normalState + RESET_RENDITION + ENTER_ALT + '\x1b[H'
      + alternateTabs + data.slice(split + SERIALIZED_ALT_START.length) + alternateState + textState;
  }

  private serializeCustomTabStops(type: IBuffer['type']): string {
    const tabs = getInternalBuffer(this.terminal, type)?.tabs;
    if (!tabs) return '';

    const cols = this.terminal.cols;
    const tabWidth = Math.max(1, this.terminal.options.tabStopWidth ?? 8);
    const actualCols: number[] = [];
    let matchesDefault = true;
    for (let col = 0; col < cols; col += 1) {
      const hasStop = Boolean(tabs[col]);
      const isDefaultStop = col % tabWidth === 0;
      if (hasStop) actualCols.push(col);
      if (hasStop !== isDefaultStop) matchesDefault = false;
    }
    if (matchesDefault) return '';

    const parts: string[] = ['\x1b[3g'];
    for (const col of actualCols) {
      parts.push(`\x1b[${col + 1}G\x1bH`);
    }
    parts.push('\x1b[1G');
    return parts.join('');
  }

  private recordPrivateSaves(params: (number | number[])[]): void {
    const active = this.terminal.buffer.active;
    let { type, baseY, cursorX: x, cursorY: y } = active;
    for (const param of params) {
      if (param === 2) this.charsets.resetDesignations();
      if (param === 6) {
        x = 0;
        y = this.buffers[type].margins?.top ?? 0;
      }
      if (param === 1048 || param === 1049) this.saveCursor(type, x, baseY + y);
      if (param === 47 || param === 1047 || param === 1049) {
        type = 'alternate';
        baseY = 0;
      }
    }
  }

  private saveCursor(type: IBuffer['type'], x: number, line: number): void {
    this.buffers[type].saved = { x, line, rendition: this.rendition.save(), charset: this.charsets.active };
  }

  private restoreSavedState(type: IBuffer['type']): void {
    const saved = this.buffers[type].saved;
    // xterm's DECRC restores the saved rendition and active character map.
    // The invoked bank, its designation, origin and wrap modes stay as they were.
    this.rendition.restore(saved?.rendition);
    this.charsets.active = saved?.charset ?? DEFAULT_CHARSET;
  }

  private prepareSave(saved: SavedCursor | undefined, alternate: boolean): string | null {
    if (!saved) return '';
    const { cols, rows, options } = this.terminal;
    const capacity = rows + (alternate ? 0 : options.scrollback ?? 0);
    const { x, line } = saved;
    if (line === null || line < 0 || line >= capacity || x > cols) return null;
    const sgr = serializeSavedRendition(saved.rendition);
    if (sgr === null) return null;

    // Advance from a fresh buffer to the absolute saved row, even if that
    // row is outside the viewport. ED clears the temporary lines but keeps DECSC.
    const column = `\x1b[${Math.min(x + 1, cols)}G`;
    const wrap = x === cols ? ' ' : '';
    const charset = saved.charset === DEFAULT_CHARSET ? '' : `\x1b(${saved.charset}`;
    const prepare = '\n'.repeat(line) + column + wrap + sgr + charset + SAVE_CURSOR
      + (charset ? '\x1b(B' : '') + (sgr ? RESET_RENDITION : '') + CLEAR_BUFFER;
    return alternate ? ENTER_ALT + prepare + LEAVE_ALT : prepare;
  }

  private restoreTextState(active: IBuffer, origin: boolean): string | null {
    const sgr = this.rendition.serialize();
    if (sgr === null) return null;
    const { active: charset, invoked } = this.charsets;
    const banks = this.charsets.serialize();
    if (charset === invoked) return (sgr ? RESET_RENDITION + sgr : '') + banks;

    // DECRC can leave the active map detached from the invoked bank. Restore
    // the map from the saved slot, then put the cursor and rendition back.
    const savedCharset = this.buffers[active.type].saved?.charset ?? DEFAULT_CHARSET;
    const savedAlternate = this.buffers.alternate.saved?.charset ?? DEFAULT_CHARSET;
    const restore = charset === savedCharset ? RESTORE_CURSOR
      : active.type === 'normal' && charset === savedAlternate ? ENTER_ALT + RESTORE_CURSOR + LEAVE_ALT
        : null;
    const cursor = this.cursorPosition(active, this.buffers[active.type].margins, origin);
    return restore === null || cursor === null ? null : banks + restore + RESET_RENDITION + sgr + cursor;
  }

  private restoreMargins(buffer: IBuffer, margins: Margins | undefined, origin: boolean): string | null {
    if (!margins && !origin) return '';
    const cursor = this.cursorPosition(buffer, margins, origin);
    if (cursor === null) return null;
    return (margins ? `\x1b[${margins.top + 1};${margins.bottom + 1}r` : '') + cursor;
  }

  private cursorPosition(buffer: IBuffer, margins: Margins | undefined, origin: boolean): string | null {
    const top = origin ? margins?.top ?? 0 : 0;
    const bottom = origin ? margins?.bottom ?? this.terminal.rows - 1 : this.terminal.rows - 1;
    const { cursorX: x, cursorY: y } = buffer;
    // CUP cannot express a pending wrap or a cursor outside the origin-relative region.
    return x >= this.terminal.cols || y < top || y > bottom ? null : position(x, y - top);
  }
}
