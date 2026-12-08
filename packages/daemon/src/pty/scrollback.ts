import { DEFAULT_SCROLLBACK_LINES } from '@24hours/shared';
import { detachSlicedString } from './oscParser.js';
import { collapseCarriageReturns } from './promptDetector.js';

export const DEFAULT_MAX_SCROLLBACK_BYTES = 512 * 1024;

/**
 * O(chunk_length) incremental ring scrollback buffer capped by both line count and total bytes.
 * Avoids full-buffer `split('\n')` allocations on every PTY output chunk.
 */
export class ScrollbackBuffer {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private lines: string[] = [];
  private headIndex = 0;
  private partial = '';
  private totalBytes = 0;

  constructor(
    maxLines: number = DEFAULT_SCROLLBACK_LINES,
    maxBytes: number = DEFAULT_MAX_SCROLLBACK_BYTES,
  ) {
    this.maxLines = Math.max(1, Math.floor(maxLines));
    this.maxBytes = Math.max(1, Math.floor(maxBytes));
  }

  private activeLineCount(): number {
    return this.lines.length - this.headIndex;
  }

  private compactIfNeeded(): void {
    if (this.headIndex > 0 && (this.headIndex >= 256 || this.headIndex * 2 >= this.lines.length)) {
      this.lines = this.lines.slice(this.headIndex);
      this.headIndex = 0;
    }
  }

  append(chunk: string): void {
    if (!chunk) return;
    // Detach substrings extracted from large burst chunks so V8 SlicedString parent chunks
    // can be GC'd promptly once earlier lines rotate out of the bounded scrollback window.
    const shouldDetach = chunk.length >= 1024;

    let start = 0;
    let idx = chunk.indexOf('\n', start);
    while (idx !== -1) {
      const rawPiece = chunk.slice(start, idx);
      const piece = shouldDetach ? detachSlicedString(rawPiece) : rawPiece;
      const completed = this.partial.length > 0 ? this.partial + piece : piece;
      this.partial = '';
      this.lines.push(completed);
      this.totalBytes += piece.length + 1; // partial bytes were already counted
      start = idx + 1;
      idx = chunk.indexOf('\n', start);
    }

    if (start < chunk.length) {
      const rawTail = chunk.slice(start);
      const tail = shouldDetach ? detachSlicedString(rawTail) : rawTail;
      this.partial = this.partial.length > 0 ? this.partial + tail : tail;
      this.totalBytes += tail.length;
    }

    // Enforce maxLines in amortized O(1)
    const totalLinesIncludingPartial =
      this.activeLineCount() + (this.partial.length > 0 ? 1 : 0);
    if (totalLinesIncludingPartial > this.maxLines) {
      const excessLines = totalLinesIncludingPartial - this.maxLines;
      const toDrop = Math.min(this.activeLineCount(), excessLines);
      for (let i = 0; i < toDrop; i += 1) {
        const dropped = this.lines[this.headIndex]!;
        this.totalBytes -= dropped.length + 1;
        this.lines[this.headIndex] = '';
        this.headIndex += 1;
      }
    }

    // Enforce maxBytes in amortized O(1)
    while (this.totalBytes > this.maxBytes && this.headIndex < this.lines.length) {
      const dropped = this.lines[this.headIndex]!;
      this.totalBytes -= dropped.length + 1;
      this.lines[this.headIndex] = '';
      this.headIndex += 1;
    }

    if (this.totalBytes > this.maxBytes && this.partial.length > this.maxBytes) {
      this.partial = detachSlicedString(this.partial.slice(this.partial.length - this.maxBytes));
      this.totalBytes = this.partial.length;
    }

    if (this.totalBytes < 0) {
      this.totalBytes = this.partial.length;
    }

    this.compactIfNeeded();
  }

  getRaw(): string {
    const active = this.activeLineCount();
    if (active === 0) return this.partial;
    const completed = (this.headIndex === 0 ? this.lines : this.lines.slice(this.headIndex)).join('\n');
    return `${completed}\n${this.partial}`;
  }

  getTail(
    lineCount?: number,
    options: { omitEmptyTrailingPartial?: boolean; includeRaw?: boolean } = {},
  ): { lines: string[]; cleanLines: string[]; raw: string } {
    const active = this.activeLineCount();
    if (active === 0 && this.partial.length === 0) {
      return { lines: [], cleanLines: [], raw: '' };
    }

    const limit =
      lineCount !== undefined && Number.isFinite(lineCount) && lineCount > 0
        ? Math.min(Math.floor(lineCount), this.maxLines)
        : this.maxLines;

    // Total logical lines mirrors `raw.replace(/\r\n/g, '\n').split('\n')`,
    // unless `omitEmptyTrailingPartial` excludes the empty slot after a trailing `\n`.
    const includePartial = !(
      options.omitEmptyTrailingPartial === true &&
      active > 0 &&
      this.partial.length === 0
    );
    const allLinesCount = includePartial ? active + 1 : active;
    const sliceStartOffset = Math.max(0, allLinesCount - limit);

    const rawLines: string[] = new Array(allLinesCount - sliceStartOffset);
    for (let i = sliceStartOffset; i < allLinesCount; i += 1) {
      const rawLine = i < active ? this.lines[this.headIndex + i]! : this.partial;
      rawLines[i - sliceStartOffset] = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    }

    const cleanLines = rawLines.map((line) => collapseCarriageReturns(line));
    return {
      lines: rawLines,
      cleanLines,
      raw: options.includeRaw === false ? '' : rawLines.join('\n'),
    };
  }

  clear(): void {
    this.lines = [];
    this.headIndex = 0;
    this.partial = '';
    this.totalBytes = 0;
  }
}

const MAX_ERASE_SAVED_LINES_LEADING_ZEROS = 8;

/**
 * Streaming filter that strips CSI `ESC [ 3 J` (Erase Saved Lines, including
 * leading-zero forms such as `ESC [ 03 J` and sequences split across PTY chunks)
 * while preserving visible-screen clears (`ESC [ 2 J`) and all other ANSI/CSI
 * sequences intact.
 */
export class EraseSavedLinesFilter {
  private pending = '';

  filter(chunk: string): string {
    if (!chunk.length) return '';
    if (this.pending.length === 0 && chunk.indexOf('\x1b') === -1) {
      return chunk;
    }

    const parts: string[] = [];
    let i = 0;
    const len = chunk.length;

    while (i < len) {
      if (this.pending.length === 0) {
        const escIndex = chunk.indexOf('\x1b', i);
        if (escIndex === -1) {
          parts.push(i === 0 ? chunk : chunk.slice(i));
          break;
        }
        if (escIndex > i) {
          parts.push(chunk.slice(i, escIndex));
        }
        this.pending = '\x1b';
        i = escIndex + 1;
        continue;
      }

      const ch = chunk[i];
      if (this.pending === '\x1b') {
        if (ch === '[') {
          this.pending = '\x1b[';
          i += 1;
          continue;
        }
        parts.push(this.pending);
        this.pending = '';
        continue;
      }

      if (this.pending.endsWith('3')) {
        if (ch === 'J') {
          this.pending = '';
          i += 1;
          continue;
        }
        parts.push(this.pending);
        this.pending = '';
        continue;
      }

      if (ch === '3') {
        this.pending += '3';
        i += 1;
        continue;
      }
      if (ch === '0' && this.pending.length < 2 + MAX_ERASE_SAVED_LINES_LEADING_ZEROS) {
        this.pending += '0';
        i += 1;
        continue;
      }

      parts.push(this.pending);
      this.pending = '';
    }

    return parts.length === 1 ? parts[0]! : parts.join('');
  }

  flush(): string {
    if (!this.pending) return '';
    const remainder = this.pending;
    this.pending = '';
    return remainder;
  }

  reset(): void {
    this.pending = '';
  }
}
