const MAX_TAIL_CHARS = 4_096;
const SEQUENCE_START = /[\x1b\x90\x98\x9b\x9d-\x9f]/g;

const enum State {
  Ground,
  Escape,
  EscapeIntermediate,
  CsiEntry,
  CsiParam,
  CsiIntermediate,
  CsiIgnore,
  Osc,
  DcsEntry,
  DcsParam,
  DcsIntermediate,
  DcsIgnore,
  DcsData,
  IgnoredString,
}

function introducer(code: number): State {
  switch (code) {
    case 0x1b: return State.Escape;
    case 0x90: return State.DcsEntry;
    case 0x9b: return State.CsiEntry;
    case 0x9d: return State.Osc;
    case 0x98:
    case 0x9e:
    case 0x9f: return State.IgnoredString;
    default: return State.Ground;
  }
}

function nextState(state: State, code: number): State {
  // CAN, SUB and C1 controls end the current sequence. ESC and C1 introducers
  // have already started a replacement sequence by this point.
  if (code === 0x18 || code === 0x1a || (code >= 0x80 && code < 0xa0)) return State.Ground;
  if (state === State.Osc) return code === 0x07 ? State.Ground : state;
  if (state === State.DcsData || state === State.DcsIgnore) return state;
  if (code < 0x20 || code === 0x7f) return state;
  if (code >= 0xa0) return state === State.CsiIgnore ? state : State.Ground;

  switch (state) {
    case State.Escape:
      switch (code) {
        case 0x50: return State.DcsEntry;
        case 0x5b: return State.CsiEntry;
        case 0x5d: return State.Osc;
        case 0x58:
        case 0x5e:
        case 0x5f: return State.IgnoredString;
        default: return code < 0x30 ? State.EscapeIntermediate : State.Ground;
      }
    case State.EscapeIntermediate:
      return code < 0x30 ? state : State.Ground;
    case State.CsiEntry:
    case State.CsiParam:
      if (code < 0x30) return State.CsiIntermediate;
      if (code < 0x3c || (code < 0x40 && state === State.CsiEntry)) return State.CsiParam;
      return code < 0x40 ? State.CsiIgnore : State.Ground;
    case State.CsiIntermediate:
      if (code < 0x30) return state;
      return code < 0x40 ? State.CsiIgnore : State.Ground;
    case State.CsiIgnore:
      return code < 0x40 ? state : State.Ground;
    case State.DcsEntry:
    case State.DcsParam:
      if (code < 0x30) return State.DcsIntermediate;
      if (code < 0x3c || (code < 0x40 && state === State.DcsEntry)) return State.DcsParam;
      return code < 0x40 ? State.DcsIgnore : State.DcsData;
    case State.DcsIntermediate:
      if (code < 0x30) return state;
      return code < 0x40 ? State.DcsIgnore : State.DcsData;
    default:
      return state;
  }
}

function append(tail: string | null, data: string, start: number, end: number): string | null {
  if (tail === null || tail.length + end - start > MAX_TAIL_CHARS) return null;
  return tail + data.slice(start, end);
}

/** Tracks the suffix needed to start a replay receiver in the same parser state. */
export class TerminalEscapeTail {
  private state = State.Ground;
  // Null means the open sequence exceeded the retention limit. Continue scanning for its end.
  private tail: string | null = '';

  get pending(): string | null {
    return this.tail;
  }

  get executesC0(): boolean {
    return this.state <= State.CsiIgnore;
  }

  accept(data: string): void {
    let state = this.state;
    let tail = this.tail;
    let start = 0;
    for (let i = 0; i < data.length; i++) {
      if (state === State.Ground) {
        SEQUENCE_START.lastIndex = i;
        if (!SEQUENCE_START.test(data)) break;
        i = SEQUENCE_START.lastIndex - 1;
      }

      const code = data.charCodeAt(i);
      const begin = introducer(code);
      if (begin !== State.Ground) {
        tail = '';
        start = i;
        state = begin;
        continue;
      }

      const next = nextState(state, code);
      if (next === State.Ground) {
        tail = '';
      } else if (code < 0x20 && state <= State.CsiIgnore) {
        // ESC and CSI execute embedded C0 controls immediately. Their effects are already in the screen.
        tail = append(tail, data, start, i);
        start = i + 1;
      }
      state = next;
    }
    this.state = state;
    this.tail = state === State.Ground ? '' : append(tail, data, start, data.length);
  }
}
