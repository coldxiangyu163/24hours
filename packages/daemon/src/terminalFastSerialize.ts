import type { IBuffer, IBufferCell, Terminal } from '@xterm/headless';

export interface TerminalBufferSerializer {
  serialize(options?: { scrollback?: number; excludeAltBuffer?: boolean; excludeModes?: boolean }): string;
}

interface InternalCoreAttrCarrier {
  _core?: {
    _inputHandler?: {
      _curAttrData?: IBufferCell;
    };
  };
}

function equalFg(a: IBufferCell, b: IBufferCell): boolean {
  return a.getFgColorMode() === b.getFgColorMode() && a.getFgColor() === b.getFgColor();
}

function equalBg(a: IBufferCell, b: IBufferCell): boolean {
  return a.getBgColorMode() === b.getBgColorMode() && a.getBgColor() === b.getBgColor();
}

function equalFlags(a: IBufferCell, b: IBufferCell): boolean {
  return (
    a.isInverse() === b.isInverse() &&
    a.isBold() === b.isBold() &&
    a.isUnderline() === b.isUnderline() &&
    a.isOverline() === b.isOverline() &&
    a.isBlink() === b.isBlink() &&
    a.isInvisible() === b.isInvisible() &&
    a.isItalic() === b.isItalic() &&
    a.isDim() === b.isDim() &&
    a.isStrikethrough() === b.isStrikethrough()
  );
}

function diffStyle(cell: IBufferCell, oldCell: IBufferCell, out: number[]): number {
  out.length = 0;
  const fgChanged = !equalFg(cell, oldCell);
  const bgChanged = !equalBg(cell, oldCell);
  const flagsChanged = !equalFlags(cell, oldCell);
  if (!fgChanged && !bgChanged && !flagsChanged) return 0;

  if (cell.isAttributeDefault()) {
    if (!oldCell.isAttributeDefault()) out.push(0);
    return out.length;
  }

  if (fgChanged) {
    const color = cell.getFgColor();
    if (cell.isFgRGB()) {
      out.push(38, 2, (color >>> 16) & 255, (color >>> 8) & 255, color & 255);
    } else if (cell.isFgPalette()) {
      if (color >= 16) {
        out.push(38, 5, color);
      } else {
        out.push(color & 8 ? 90 + (color & 7) : 30 + (color & 7));
      }
    } else {
      out.push(39);
    }
  }

  if (bgChanged) {
    const color = cell.getBgColor();
    if (cell.isBgRGB()) {
      out.push(48, 2, (color >>> 16) & 255, (color >>> 8) & 255, color & 255);
    } else if (cell.isBgPalette()) {
      if (color >= 16) {
        out.push(48, 5, color);
      } else {
        out.push(color & 8 ? 100 + (color & 7) : 40 + (color & 7));
      }
    } else {
      out.push(49);
    }
  }

  if (flagsChanged) {
    if (cell.isInverse() !== oldCell.isInverse()) out.push(cell.isInverse() ? 7 : 27);
    if (cell.isBold() !== oldCell.isBold()) out.push(cell.isBold() ? 1 : 22);
    if (cell.isUnderline() !== oldCell.isUnderline()) out.push(cell.isUnderline() ? 4 : 24);
    if (cell.isOverline() !== oldCell.isOverline()) out.push(cell.isOverline() ? 53 : 55);
    if (cell.isBlink() !== oldCell.isBlink()) out.push(cell.isBlink() ? 5 : 25);
    if (cell.isInvisible() !== oldCell.isInvisible()) out.push(cell.isInvisible() ? 8 : 28);
    if (cell.isItalic() !== oldCell.isItalic()) out.push(cell.isItalic() ? 3 : 23);
    if (cell.isDim() !== oldCell.isDim()) out.push(cell.isDim() ? 2 : 22);
    if (cell.isStrikethrough() !== oldCell.isStrikethrough()) {
      out.push(cell.isStrikethrough() ? 9 : 29);
    }
  }

  return out.length;
}

function serializeBuffer(terminal: Terminal, buffer: IBuffer, scrollback?: number): string {
  const maxRows = buffer.length;
  const rowsToSerialize =
    scrollback === undefined
      ? maxRows
      : Math.max(0, Math.min(scrollback + terminal.rows, maxRows));
  if (rowsToSerialize <= 0) return '';

  const startRow = maxRows - rowsToSerialize;
  const endRow = maxRows - 1;
  const cols = terminal.cols;

  const cellA = buffer.getNullCell();
  const cellB = buffer.getNullCell();
  const cursorStyle = buffer.getNullCell();
  const bgCell = buffer.getNullCell();
  const lastChar = buffer.getNullCell();
  const lastSecondChar = buffer.getNullCell();
  const nextFirstChar = buffer.getNullCell();
  const sgrBuf: number[] = [];

  let cursorStyleRow = 0;
  let cursorStyleCol = 0;
  let lastContentCursorRow = startRow;
  let lastContentCursorCol = 0;
  let lastCursorRow = startRow;
  let lastCursorCol = 0;

  const allRows = new Array<string>(rowsToSerialize);
  const allSeps = new Array<string>(rowsToSerialize);
  const rowParts: string[] = [];

  for (let row = startRow; row <= endRow; row += 1) {
    const line = buffer.getLine(row);
    rowParts.length = 0;
    let nullCellCount = 0;
    let prevCell = cellA;

    if (line) {
      const endCol = Math.min(cols, line.length);
      let runStart = -1;
      for (let col = 0; col < endCol; col += 1) {
        const cell = line.getCell(col, prevCell === cellA ? cellB : cellA);
        if (!cell) continue;
        prevCell = cell;

        const width = cell.getWidth();
        if (width === 0) continue;

        const isEmpty = cell.getChars() === '';
        const styleLen = diffStyle(cell, cursorStyle, sgrBuf);
        const needStyleChange = isEmpty ? !equalBg(cursorStyle, cell) : styleLen > 0;

        if (needStyleChange) {
          if (runStart !== -1) {
            rowParts.push(line.translateToString(false, runStart, col));
            runStart = -1;
          }
          if (nullCellCount > 0) {
            if (!equalBg(cursorStyle, bgCell)) {
              rowParts.push(`\x1b[${nullCellCount}X`);
            }
            rowParts.push(`\x1b[${nullCellCount}C`);
            nullCellCount = 0;
          }
          lastContentCursorRow = lastCursorRow = row;
          lastContentCursorCol = lastCursorCol = col;
          rowParts.push(`\x1b[${sgrBuf.join(';')}m`);
          line.getCell(col, cursorStyle);
          cursorStyleRow = row;
          cursorStyleCol = col;
        }

        if (isEmpty) {
          if (runStart !== -1) {
            rowParts.push(line.translateToString(false, runStart, col));
            runStart = -1;
          }
          nullCellCount += width;
        } else {
          if (nullCellCount > 0) {
            if (!equalBg(cursorStyle, bgCell)) {
              rowParts.push(`\x1b[${nullCellCount}X`);
            }
            rowParts.push(`\x1b[${nullCellCount}C`);
            nullCellCount = 0;
          }
          if (runStart === -1) runStart = col;
          lastContentCursorRow = lastCursorRow = row;
          lastContentCursorCol = lastCursorCol = col + width;
        }
      }

      if (runStart !== -1) {
        rowParts.push(line.translateToString(false, runStart, endCol));
      }
    }

    if (nullCellCount > 0 && !equalBg(cursorStyle, bgCell)) {
      rowParts.push(`\x1b[${nullCellCount}X`);
    }

    let sep = '';
    if (row !== endRow) {
      if (row - startRow >= terminal.rows) {
        buffer.getLine(cursorStyleRow)?.getCell(cursorStyleCol, bgCell);
      }
      const nextLine = buffer.getLine(row + 1);
      if (nextLine && nextLine.isWrapped && line) {
        const iCell = line.getCell(line.length - 1, lastChar);
        const oCell = line.getCell(line.length - 2, lastSecondChar);
        const nCell = nextLine.getCell(0, nextFirstChar);
        const isWide = Boolean(nCell && nCell.getWidth() > 1);
        let canAutoWrap = false;
        if (
          nCell &&
          iCell &&
          (nCell.getChars() && isWide ? nullCellCount <= 1 : nullCellCount <= 0)
        ) {
          if ((iCell.getChars() || iCell.getWidth() === 0) && equalBg(iCell, nCell)) {
            canAutoWrap = true;
          }
          if (
            isWide &&
            oCell &&
            (oCell.getChars() || oCell.getWidth() === 0) &&
            equalBg(iCell, nCell) &&
            equalBg(oCell, nCell)
          ) {
            canAutoWrap = true;
          }
        }
        if (!canAutoWrap) {
          sep = `${'-'.repeat(nullCellCount + 1)}\x1b[1D\x1b[1X`;
          if (nullCellCount > 0) {
            const offset = line.length - nullCellCount;
            sep += `\x1b[A\x1b[${offset}C\x1b[${nullCellCount}X\x1b[${offset}D\x1b[B`;
          }
          lastContentCursorRow = row + 1;
          lastContentCursorCol = 0;
          lastCursorRow = row + 1;
          lastCursorCol = 0;
        }
      } else {
        sep = '\r\n';
        lastCursorRow = row + 1;
        lastCursorCol = 0;
      }
    }

    const idx = row - startRow;
    allRows[idx] =
      rowParts.length === 0 ? '' : rowParts.length === 1 ? rowParts[0]! : rowParts.join('');
    allSeps[idx] = sep;
  }

  let rowCount = allRows.length;
  if (buffer.length - startRow <= terminal.rows) {
    rowCount = lastContentCursorRow + 1 - startRow;
    lastCursorCol = lastContentCursorCol;
    lastCursorRow = lastContentCursorRow;
  }

  const outParts: string[] = [];
  for (let i = 0; i < rowCount; i += 1) {
    const rowStr = allRows[i];
    if (rowStr) outParts.push(rowStr);
    if (i + 1 < rowCount) {
      const sepStr = allSeps[i];
      if (sepStr) outParts.push(sepStr);
    }
  }

  const targetRow = buffer.baseY + buffer.cursorY;
  const targetCol = buffer.cursorX;
  if (targetRow !== lastCursorRow || targetCol !== lastCursorCol) {
    const dr = targetRow - lastCursorRow;
    if (dr > 0) outParts.push(`\x1b[${dr}B`);
    else if (dr < 0) outParts.push(`\x1b[${-dr}A`);
    const dc = targetCol - lastCursorCol;
    if (dc > 0) outParts.push(`\x1b[${dc}C`);
    else if (dc < 0) outParts.push(`\x1b[${-dc}D`);
  }

  const curAttr = (terminal as unknown as InternalCoreAttrCarrier)._core?._inputHandler?._curAttrData;
  if (curAttr && diffStyle(curAttr, cursorStyle, sgrBuf) > 0) {
    outParts.push(`\x1b[${sgrBuf.join(';')}m`);
  }

  return outParts.join('');
}

function serializeModes(terminal: Terminal): string {
  const m = terminal.modes;
  const parts: string[] = [];
  if (m.applicationCursorKeysMode) parts.push('\x1b[?1h');
  if (m.applicationKeypadMode) parts.push('\x1b[?66h');
  if (m.bracketedPasteMode) parts.push('\x1b[?2004h');
  if (m.insertMode) parts.push('\x1b[4h');
  if (m.originMode) parts.push('\x1b[?6h');
  if (m.reverseWraparoundMode) parts.push('\x1b[?45h');
  if (m.sendFocusMode) parts.push('\x1b[?1004h');
  if (m.wraparoundMode === false) parts.push('\x1b[?7l');
  if (m.mouseTrackingMode !== 'none') {
    switch (m.mouseTrackingMode) {
      case 'x10':
        parts.push('\x1b[?9h');
        break;
      case 'vt200':
        parts.push('\x1b[?1000h');
        break;
      case 'drag':
        parts.push('\x1b[?1002h');
        break;
      case 'any':
        parts.push('\x1b[?1003h');
        break;
    }
  }
  return parts.join('');
}

/**
 * Drop-in flat-array terminal serializer byte-equivalent to `@xterm/addon-serialize`.
 * Eliminates the ~600k per-character V8 `ConsString` allocations that bloat V8 HeapTotal
 * and process RSS during 5000-line scrollback snapshots.
 */
export class FastTerminalSerializer implements TerminalBufferSerializer {
  constructor(private readonly terminal: Terminal) {}

  serialize(options?: {
    scrollback?: number;
    excludeAltBuffer?: boolean;
    excludeModes?: boolean;
  }): string {
    const parts: string[] = [
      serializeBuffer(this.terminal, this.terminal.buffer.normal, options?.scrollback),
    ];
    if (!options?.excludeAltBuffer && this.terminal.buffer.active.type === 'alternate') {
      parts.push('\x1b[?1049h\x1b[H');
      parts.push(serializeBuffer(this.terminal, this.terminal.buffer.alternate, undefined));
    }
    if (!options?.excludeModes) {
      const modes = serializeModes(this.terminal);
      if (modes) parts.push(modes);
    }
    return parts.length === 1 ? parts[0]! : parts.join('');
  }
}
