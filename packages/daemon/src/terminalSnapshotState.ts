import type { SerializeAddon } from '@xterm/addon-serialize';
import type { IBuffer, Terminal } from '@xterm/headless';

interface Margins {
  top: number;
  bottom: number;
}

interface Cursor {
  x: number;
  line: number;
}

interface BufferState {
  margins?: Margins;
  // The saved row is absolute in xterm's buffer, so scrolling changes its viewport position.
  // Null means a resize made that absolute row indeterminate from the public buffer geometry.
  saved?: Cursor | null;
}

const SERIALIZED_ALT_START = '\x1b[?1049h\x1b[H';
const ENTER_ALT = '\x1b[?1047h';
const LEAVE_ALT = '\x1b[?1047l';
const SAVE_CURSOR = '\x1b7';
const ORIGIN_ON = '\x1b[?6h';
const ORIGIN_OFF = '\x1b[?6l';

function position(x: number, y: number): string {
  return `\x1b[${y + 1};${x + 1}H`;
}

function hasWrappedRows(buffer: IBuffer): boolean {
  for (let i = 0; i < buffer.length; i++) {
    if (buffer.getLine(i)?.isWrapped) return true;
  }
  return false;
}

/** Observes the xterm controls whose state is absent from SerializeAddon output. */
export class TerminalSnapshotState {
  private readonly buffers: Record<IBuffer['type'], BufferState> = { normal: {}, alternate: {} };

  constructor(private readonly terminal: Terminal) {
    const save = () => {
      const buffer = terminal.buffer.active;
      this.buffers[buffer.type].saved = { x: buffer.cursorX, line: buffer.baseY + buffer.cursorY };
      return false;
    };
    terminal.parser.registerEscHandler({ final: '7' }, save);
    terminal.parser.registerCsiHandler({ final: 's' }, save);
    terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      this.recordPrivateSaves(params);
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
      this.buffers.normal = {};
      this.buffers.alternate = {};
      return false;
    });
    terminal.parser.registerCsiHandler({ intermediates: '!', final: 'p' }, () => {
      const buffer = terminal.buffer.active;
      this.buffers[buffer.type] = buffer.baseY ? { saved: { x: 0, line: buffer.baseY } } : {};
      return false;
    });
    terminal.buffer.onBufferChange((active) => {
      // Leaving the alternate buffer clears its scroll region. xterm retains its saved cursor.
      if (active.type === 'normal') this.buffers.alternate.margins = undefined;
    });
  }

  resize(cols: number, rows: number): void {
    const { terminal, buffers } = this;
    const oldCols = terminal.cols;
    if (cols === oldCols && rows === terminal.rows) return;
    const normal = terminal.buffer.normal;
    const { baseY, cursorY, length } = normal;
    const saved = buffers.normal.saved;
    const mayMergeBelowCursor = saved && cols > oldCols && saved.line > baseY + cursorY && hasWrappedRows(normal);
    const resizeAlternateCursor = terminal.buffer.alternate.length > 0;
    const scrollback = terminal.options.scrollback ?? 0;
    const trimmed = rows < terminal.rows
      ? Math.max(0, Math.min(length, baseY + Math.max(rows, cursorY + 1)) - rows - scrollback)
      : 0;

    terminal.resize(cols, rows);
    buffers.normal.margins = buffers.alternate.margins = undefined;
    if (resizeAlternateCursor && buffers.alternate.saved) {
      buffers.alternate.saved.x = Math.min(buffers.alternate.saved.x, terminal.cols - 1);
    }

    if (!saved) return;
    const previousLine = baseY + cursorY - trimmed;
    const currentLine = normal.baseY + normal.cursorY;
    // xterm shifts the saved row by the same reflow delta as the cursor until
    // the cursor hits the top of the buffer or the scrollback limit.
    if ((mayMergeBelowCursor && currentLine === 0) || (cols < oldCols && normal.baseY === scrollback)) {
      buffers.normal.saved = null;
      return;
    }
    const reflowDelta = cols === oldCols ? 0 : currentLine - previousLine;
    saved.x = Math.min(saved.x, terminal.cols - 1);
    saved.line = Math.max(0, saved.line - trimmed + reflowDelta);
    if (reflowDelta > 0) saved.line = Math.min(saved.line, normal.baseY + terminal.rows - 1);
  }

  serialize(serializer: SerializeAddon): string | null {
    const { terminal, buffers } = this;
    const origin = terminal.modes.originMode;
    const normal = terminal.buffer.normal;
    const alternate = terminal.buffer.alternate;
    const inAlternate = terminal.buffer.active.type === 'alternate';
    const normalState = this.restoreBuffer(normal, buffers.normal, !inAlternate && origin);
    if (normalState === null) return null;
    if (!inAlternate) {
      const savedAlternate = buffers.alternate.saved;
      const prepareAlternate = savedAlternate
        ? `${ENTER_ALT}${this.saveAt(alternate, savedAlternate)}\x1b[H${LEAVE_ALT}`
        : '';
      return prepareAlternate + serializer.serialize() + normalState;
    }

    const alternateState = this.restoreBuffer(alternate, buffers.alternate, origin);
    if (alternateState === null) return null;
    const data = serializer.serialize();
    const split = data.indexOf(SERIALIZED_ALT_START);
    if (split === -1) return null;
    // Insert the normal state before the serializer switches buffers. 1047
    // enters the alternate buffer without overwriting the normal saved cursor.
    return `${data.slice(0, split)}${normalState}${ENTER_ALT}\x1b[H${data.slice(split + SERIALIZED_ALT_START.length)}${alternateState}`;
  }

  private recordPrivateSaves(params: (number | number[])[]): void {
    const active = this.terminal.buffer.active;
    let { type, baseY, cursorX: x, cursorY: y } = active;
    for (const param of params) {
      if (param === 6) {
        x = 0;
        y = this.buffers[type].margins?.top ?? 0;
      }
      if (param === 1048 || param === 1049) this.buffers[type].saved = { x, line: baseY + y };
      if (param === 47 || param === 1047 || param === 1049) {
        type = 'alternate';
        baseY = 0;
      }
    }
  }

  private saveAt(buffer: IBuffer, cursor: Cursor): string {
    const { cols, rows } = this.terminal;
    const y = Math.max(0, Math.min(rows - 1, cursor.line - buffer.baseY));
    return position(Math.min(cols - 1, cursor.x), y) + SAVE_CURSOR;
  }

  private restoreBuffer(buffer: IBuffer, state: BufferState, origin: boolean): string | null {
    const { saved, margins } = state;
    if (saved === null) return null;
    if (!saved && !margins && !origin) return '';

    const top = origin ? margins?.top ?? 0 : 0;
    const bottom = origin ? margins?.bottom ?? this.terminal.rows - 1 : this.terminal.rows - 1;
    const y = buffer.cursorY;
    // CUP cannot express a pending wrap or a cursor outside the origin-relative region.
    if (buffer.cursorX >= this.terminal.cols || y < top || y > bottom) return null;
    let restore = saved ? (origin ? ORIGIN_OFF : '') + this.saveAt(buffer, saved) : '';
    if (margins) restore += `\x1b[${margins.top + 1};${margins.bottom + 1}r`;
    if (saved && origin) restore += ORIGIN_ON;
    return restore + position(buffer.cursorX, y - top);
  }
}
