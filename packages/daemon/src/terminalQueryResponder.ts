import type { TerminalDisplayFacts } from '@24hours/shared';

export const DEFAULT_TERMINAL_DISPLAY_FACTS: Required<TerminalDisplayFacts> = {
  fg: '#e2e5ec',
  bg: '#14161a',
  cursor: '#93c5fd',
  cellWidth: 8,
  cellHeight: 17,
};

export type OscColorQueryCode = 10 | 11 | 12;

export type TerminalQuery =
  | {
      kind: 'osc_color';
      codes: OscColorQueryCode[];
      terminator: '\x07' | '\x1b\\';
    }
  | {
      kind: 'csi_size';
      code: 14 | 16;
    };

const HEX_6_RE = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/;

/**
 * Converts a `#rrggbb` hex string to XTerm 16-bit-per-channel `rgb:RRRR/GGGG/BBBB` format
 * by duplicating each 8-bit channel (matching xterm.js / Ghostty / kitty standard replies).
 */
export function formatHexColorAsOscRgb(hex: string): string {
  const match = HEX_6_RE.exec(hex.trim());
  if (!match) {
    return 'rgb:0000/0000/0000';
  }
  const r = match[1]!.toLowerCase();
  const g = match[2]!.toLowerCase();
  const b = match[3]!.toLowerCase();
  return `rgb:${r}${r}/${g}${g}/${b}${b}`;
}

export function resolveEffectiveDisplayFacts(
  primary?: TerminalDisplayFacts | null,
  fallback?: TerminalDisplayFacts | null,
): Required<TerminalDisplayFacts> {
  return {
    fg: primary?.fg ?? fallback?.fg ?? DEFAULT_TERMINAL_DISPLAY_FACTS.fg,
    bg: primary?.bg ?? fallback?.bg ?? DEFAULT_TERMINAL_DISPLAY_FACTS.bg,
    cursor: primary?.cursor ?? fallback?.cursor ?? DEFAULT_TERMINAL_DISPLAY_FACTS.cursor,
    cellWidth: primary?.cellWidth ?? fallback?.cellWidth ?? DEFAULT_TERMINAL_DISPLAY_FACTS.cellWidth,
    cellHeight:
      primary?.cellHeight ?? fallback?.cellHeight ?? DEFAULT_TERMINAL_DISPLAY_FACTS.cellHeight,
  };
}

/**
 * Formats standard terminal emulator replies for parsed OSC 10/11/12 color queries
 * and CSI 14t/16t pixel-geometry queries using the provided display facts & PTY grid.
 */
export function buildTerminalQueryReply(
  queries: readonly TerminalQuery[],
  facts: Required<TerminalDisplayFacts>,
  grid: { cols: number; rows: number },
): string {
  if (queries.length === 0) return '';
  let out = '';
  const cellW = Math.max(1, Math.round(facts.cellWidth));
  const cellH = Math.max(1, Math.round(facts.cellHeight));

  for (const query of queries) {
    if (query.kind === 'osc_color') {
      for (const code of query.codes) {
        const hex = code === 10 ? facts.fg : code === 11 ? facts.bg : facts.cursor;
        out += `\x1b]${code};${formatHexColorAsOscRgb(hex)}${query.terminator}`;
      }
      continue;
    }
    if (query.code === 16) {
      // XTerm XTWINOPS CSI 16t -> CSI 6 ; height ; width t (device pixels per cell)
      out += `\x1b[6;${cellH};${cellW}t`;
    } else if (query.code === 14) {
      // XTerm XTWINOPS CSI 14t -> CSI 4 ; height ; width t (text area in device pixels)
      const areaH = Math.max(1, Math.round(grid.rows * cellH));
      const areaW = Math.max(1, Math.round(grid.cols * cellW));
      out += `\x1b[4;${areaH};${areaW}t`;
    }
  }
  return out;
}

const enum ParserState {
  Ground,
  Esc,
  OscCode,
  OscPayload,
  OscPayloadEsc,
  OscSkip,
  OscSkipEsc,
  CsiParam,
}

const MAX_OSC_PAYLOAD_CHARS = 32;
const MAX_CSI_PARAM_CHARS = 16;

function parseOscColorQueryCodes(codeStr: string, payload: string): OscColorQueryCode[] {
  const baseCode = codeStr === '10' ? 10 : codeStr === '11' ? 11 : codeStr === '12' ? 12 : 0;
  if (baseCode === 0) return [];
  const parts = payload.split(';');
  const queried: OscColorQueryCode[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const targetCode = baseCode + i;
    if (targetCode > 12) break;
    if (parts[i] === '?') {
      queried.push(targetCode as OscColorQueryCode);
    }
  }
  return queried;
}

/**
 * Deterministic O(n)-time, O(1)-memory streaming parser extracting OSC 10/11/12
 * color queries (BEL or ST terminated, including chained `?;?;?`) and CSI 14t/16t
 * pixel-size queries across arbitrary PTY chunk boundaries.
 *
 * Non-query OSCs (e.g. OSC 7501/9/777/0/52) and non-14t/16t CSIs are ignored cleanly
 * without buffering or mutating the stream.
 */
export class TerminalQueryParser {
  private state: ParserState = ParserState.Ground;
  private oscCode = '';
  private oscPayload = '';
  private csiParam = '';

  feed(chunk: string): TerminalQuery[] {
    if (!chunk) return [];
    // O(1) native C++ scan fast-path when in Ground state and chunk contains no ESC / 8-bit CSI / 8-bit OSC
    if (
      this.state === ParserState.Ground &&
      chunk.indexOf('\x1b') === -1 &&
      chunk.indexOf('\x9b') === -1 &&
      chunk.indexOf('\x9d') === -1
    ) {
      return [];
    }
    const queries: TerminalQuery[] = [];
    const len = chunk.length;

    for (let i = 0; i < len; i += 1) {
      if (this.state === ParserState.Ground) {
        const nextEsc = chunk.indexOf('\x1b', i);
        const nextCsi = chunk.indexOf('\x9b', i);
        const nextOsc = chunk.indexOf('\x9d', i);
        let next = nextEsc;
        if (nextCsi !== -1 && (next === -1 || nextCsi < next)) next = nextCsi;
        if (nextOsc !== -1 && (next === -1 || nextOsc < next)) next = nextOsc;
        if (next === -1) break;
        i = next;
      }
      const ch = chunk.charCodeAt(i);

      switch (this.state) {
        case ParserState.Ground: {
          if (ch === 0x1b) {
            this.state = ParserState.Esc;
          } else if (ch === 0x9d) {
            this.oscCode = '';
            this.state = ParserState.OscCode;
          } else if (ch === 0x9b) {
            this.csiParam = '';
            this.state = ParserState.CsiParam;
          }
          break;
        }

        case ParserState.Esc: {
          if (ch === 0x5d) {
            // ']' -> OSC
            this.oscCode = '';
            this.state = ParserState.OscCode;
          } else if (ch === 0x5b) {
            // '[' -> CSI
            this.csiParam = '';
            this.state = ParserState.CsiParam;
          } else if (ch === 0x1b) {
            this.state = ParserState.Esc;
          } else {
            this.state = ParserState.Ground;
          }
          break;
        }

        case ParserState.OscCode: {
          if (ch >= 0x30 && ch <= 0x39) {
            if (this.oscCode.length < 4) {
              this.oscCode += chunk[i]!;
            } else {
              this.oscCode = '';
              this.state = ParserState.OscSkip;
            }
          } else if (ch === 0x3b) {
            // ';'
            if (this.oscCode === '10' || this.oscCode === '11' || this.oscCode === '12') {
              this.oscPayload = '';
              this.state = ParserState.OscPayload;
            } else {
              this.oscCode = '';
              this.state = ParserState.OscSkip;
            }
          } else if (ch === 0x07 || ch === 0x18 || ch === 0x1a) {
            this.oscCode = '';
            this.state = ParserState.Ground;
          } else if (ch === 0x1b) {
            this.oscCode = '';
            this.state = ParserState.OscSkipEsc;
          } else {
            this.oscCode = '';
            this.state = ParserState.OscSkip;
          }
          break;
        }

        case ParserState.OscPayload: {
          if (ch === 0x07) {
            const codes = parseOscColorQueryCodes(this.oscCode, this.oscPayload);
            if (codes.length > 0) {
              queries.push({ kind: 'osc_color', codes, terminator: '\x07' });
            }
            this.oscCode = '';
            this.oscPayload = '';
            this.state = ParserState.Ground;
          } else if (ch === 0x1b) {
            this.state = ParserState.OscPayloadEsc;
          } else if (ch === 0x18 || ch === 0x1a) {
            this.oscCode = '';
            this.oscPayload = '';
            this.state = ParserState.Ground;
          } else if (this.oscPayload.length < MAX_OSC_PAYLOAD_CHARS) {
            this.oscPayload += chunk[i]!;
          } else {
            this.oscCode = '';
            this.oscPayload = '';
            this.state = ParserState.OscSkip;
          }
          break;
        }

        case ParserState.OscPayloadEsc: {
          if (ch === 0x5c) {
            // '\' -> ST
            const codes = parseOscColorQueryCodes(this.oscCode, this.oscPayload);
            if (codes.length > 0) {
              queries.push({ kind: 'osc_color', codes, terminator: '\x1b\\' });
            }
            this.oscCode = '';
            this.oscPayload = '';
            this.state = ParserState.Ground;
          } else if (ch === 0x5d) {
            this.oscCode = '';
            this.oscPayload = '';
            this.state = ParserState.OscCode;
          } else if (ch === 0x5b) {
            this.oscCode = '';
            this.oscPayload = '';
            this.csiParam = '';
            this.state = ParserState.CsiParam;
          } else if (ch === 0x1b) {
            this.oscCode = '';
            this.oscPayload = '';
            this.state = ParserState.Esc;
          } else {
            this.oscCode = '';
            this.oscPayload = '';
            this.state = ParserState.Ground;
          }
          break;
        }

        case ParserState.OscSkip: {
          if (ch === 0x07 || ch === 0x18 || ch === 0x1a) {
            this.state = ParserState.Ground;
          } else if (ch === 0x1b) {
            this.state = ParserState.OscSkipEsc;
          }
          break;
        }

        case ParserState.OscSkipEsc: {
          if (ch === 0x5c) {
            this.state = ParserState.Ground;
          } else if (ch === 0x5d) {
            this.oscCode = '';
            this.state = ParserState.OscCode;
          } else if (ch === 0x5b) {
            this.csiParam = '';
            this.state = ParserState.CsiParam;
          } else if (ch === 0x1b) {
            this.state = ParserState.Esc;
          } else {
            this.state = ParserState.Ground;
          }
          break;
        }

        case ParserState.CsiParam: {
          if ((ch >= 0x30 && ch <= 0x39) || ch === 0x3b) {
            if (this.csiParam.length < MAX_CSI_PARAM_CHARS) {
              this.csiParam += chunk[i]!;
            } else {
              this.csiParam = '';
              this.state = ParserState.Ground;
            }
          } else if (ch === 0x74) {
            // 't' -> XTWINOPS
            if (this.csiParam === '14') {
              queries.push({ kind: 'csi_size', code: 14 });
            } else if (this.csiParam === '16') {
              queries.push({ kind: 'csi_size', code: 16 });
            }
            this.csiParam = '';
            this.state = ParserState.Ground;
          } else if (ch === 0x1b) {
            this.csiParam = '';
            this.state = ParserState.Esc;
          } else {
            this.csiParam = '';
            this.state = ParserState.Ground;
          }
          break;
        }
      }
    }

    return queries;
  }

  reset(): void {
    this.state = ParserState.Ground;
    this.oscCode = '';
    this.oscPayload = '';
    this.csiParam = '';
  }
}
