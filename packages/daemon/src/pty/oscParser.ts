import { OSC_STATUS_CODE, isPaneStatus, type PaneStatus } from '@24hours/shared';

export interface OscStatusSignal {
  status: PaneStatus;
  detail?: string;
}

export interface OscFeedResult {
  signals: OscStatusSignal[];
  /**
   * Raw substring strictly following the last recognized status OSC sequence in the current
   * chunk (excluding any incomplete carried trailing OSC prefix). Empty when no status OSC
   * matched or no visible bytes followed the last recognized status OSC.
   */
  trailingRawAfterLastSignal: string;
}

const OSC_PATTERN = /\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const DEC_PRIVATE_MODE_PATTERN = /\x1b\[\?([0-9;]+)([hl])/g;
const INCOMPLETE_DEC_PRIVATE_MODE_TAIL_RE = /\x1b(?:\[(?:\?[0-9;]*)?)?$/;

// Matches one or more concatenated terminal protocol auto-responses emitted by xterm.js
// (focus reports, DA1/DA2/DA3, CPR/DSR, OSC 4/10/11/12 palette/color replies, DECRPM,
// Kitty keyboard query replies, XTVERSION, and window-size reports).
// eslint-disable-next-line no-control-regex
const TERMINAL_PROTOCOL_RESPONSE_RE = new RegExp(
  '^(?:' +
    [
      '\\x1b\\[[IO]', // Focus In / Focus Out
      '\\x1b\\[\\?[0-9;]*c', // DA1
      '\\x1b\\[>[0-9;]*c', // DA2
      '\\x1bP!\\|[0-9a-fA-F]*\\x1b\\\\', // DA3
      '\\x1bP[01]\\$r[^\\x1b]*\\x1b\\\\', // DECRPSS (reply to DECRQSS, e.g. Neovim)
      '\\x1b\\[\\??[0-9;]+R', // CPR / DECXCPR
      '\\x1b\\[[0-9;]+n', // DSR
      '\\x1b\\](?:4|10|11|12);[^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)', // OSC palette/color replies
      '\\x1b\\[\\??[0-9;]+\\$y', // DECRPM mode replies
      '\\x1b\\[\\?[0-9]+u', // Kitty keyboard protocol query reply
      '\\x1bP>\\|[^\\x1b]*\\x1b\\\\', // XTVERSION reply
      '\\x1b\\[[468];[0-9;]+t', // Window-size / cell-size / text-area reports
    ].join('|') +
    ')+$',
);

/**
 * Returns `true` ONLY when `data` is non-empty and consists entirely of one or more
 * concatenated terminal emulator protocol auto-replies (never real human keystrokes).
 */
export function isTerminalProtocolResponse(data: string): boolean {
  if (!data) return false;
  return TERMINAL_PROTOCOL_RESPONSE_RE.test(data);
}

export function normalizeStatusWord(word: string): PaneStatus | undefined {
  const lower = word.trim().toLowerCase();
  if (isPaneStatus(lower)) return lower;
  switch (lower) {
    case 'busy':
    case 'running':
    case 'thinking':
    case 'active':
    case 'streaming':
      return 'working';
    case 'ready':
    case 'waiting':
      return 'idle';
    case 'input':
    case 'needs_input':
    case 'waiting_for_input':
    case 'approval':
    case 'permission':
    case 'question':
      return 'waiting_input';
    case 'error':
    case 'stuck':
    case 'failed':
      return 'blocked';
    case 'finished':
    case 'complete':
    case 'completed':
      return 'done';
    case 'stopped':
    case 'exit':
      return 'exited';
    default:
      return undefined;
  }
}

function parseOsc7501Payload(payload: string): OscStatusSignal | undefined {
  const trimmed = payload.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const rawStatus =
        typeof obj.status === 'string'
          ? obj.status
          : typeof obj.state === 'string'
            ? obj.state
            : '';
      const status = normalizeStatusWord(rawStatus);
      if (!status) return undefined;
      const detail =
        typeof obj.detail === 'string'
          ? obj.detail
          : typeof obj.message === 'string'
            ? obj.message
            : undefined;
      return { status, detail };
    } catch {
      return undefined;
    }
  }

  // key=value;key=value format (e.g. status=working;detail=running tests)
  if (trimmed.includes('=')) {
    const parts = trimmed.split(';');
    let rawStatus = '';
    let detail: string | undefined;
    for (const part of parts) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const k = part.slice(0, idx).trim().toLowerCase();
      const v = part.slice(idx + 1).trim();
      if (k === 'status' || k === 'state') rawStatus = v;
      if (k === 'detail' || k === 'message' || k === 'msg') detail = v;
    }
    const status = normalizeStatusWord(rawStatus);
    if (status) return { status, detail };
  }

  // status:detail or status|detail or plain status
  const sepMatch = trimmed.match(/^([a-zA-Z_-]+)(?:[:|\s]+(.+))?$/);
  if (sepMatch) {
    const status = normalizeStatusWord(sepMatch[1]);
    if (status) {
      return {
        status,
        detail: sepMatch[2]?.trim() || undefined,
      };
    }
  }

  return undefined;
}

function parseOsc9Payload(payload: string): OscStatusSignal | undefined {
  const trimmed = payload.trim();
  if (!trimmed) return undefined;

  // ConEmu / Windows Terminal progress sequences: 9;4;<state>;<progress>
  if (trimmed.startsWith('4;')) {
    const segs = trimmed.split(';');
    const state = segs[1];
    if (state === '0') return { status: 'idle' };
    if (state === '1' || state === '3') {
      return { status: 'working', detail: segs[2] ? `progress ${segs[2]}%` : undefined };
    }
    if (state === '2') return { status: 'blocked', detail: 'error' };
    return undefined;
  }

  const lower = trimmed.toLowerCase();
  if (/(waiting|permission|approval|input|confirm|question)/.test(lower)) {
    return { status: 'waiting_input', detail: trimmed.slice(0, 160) };
  }
  if (/(finished|completed|\bdone\b|ready)/.test(lower)) {
    return { status: 'done', detail: trimmed.slice(0, 160) };
  }
  return undefined;
}

function parseOsc777Payload(payload: string): OscStatusSignal | undefined {
  // Format: notify;<title>;<body>
  const parts = payload.split(';');
  if (parts[0]?.toLowerCase() !== 'notify') return undefined;
  const title = (parts[1] ?? '').trim();
  const body = parts.slice(2).join(';').trim();
  const combined = [title, body].filter(Boolean).join(': ');
  if (!combined) return undefined;

  const lower = combined.toLowerCase();
  if (/(waiting|permission|approval|input|confirm|question)/.test(lower)) {
    return { status: 'waiting_input', detail: combined.slice(0, 160) };
  }
  if (/(error|failed|blocked|crash)/.test(lower)) {
    return { status: 'blocked', detail: combined.slice(0, 160) };
  }
  if (/(finished|completed|\bdone\b|ready)/.test(lower)) {
    return { status: 'done', detail: combined.slice(0, 160) };
  }
  return undefined;
}

export function detachSlicedString(value: string): string {
  if (value.length < 13) return value;
  return Buffer.from(value, 'utf8').toString('utf8');
}

/**
 * Stateful streaming OSC parser capable of extracting OSC 7501, OSC 9, and OSC 777
 * signals even when escape sequences span across multiple PTY `onData` chunks.
 */
export class OscStreamParser {
  private carry = '';

  feed(chunk: string): OscStatusSignal[] {
    return this.feedWithTrailing(chunk).signals;
  }

  feedWithTrailing(chunk: string): OscFeedResult {
    if (!chunk) return { signals: [], trailingRawAfterLastSignal: '' };
    if (this.carry.length === 0 && chunk.indexOf('\x1b') === -1) {
      return { signals: [], trailingRawAfterLastSignal: '' };
    }
    const input = this.carry ? this.carry + chunk : chunk;
    this.carry = '';

    const signals: OscStatusSignal[] = [];
    OSC_PATTERN.lastIndex = 0;
    let lastMatchEnd = 0;
    let lastSignalEndInInput = -1;
    let match: RegExpExecArray | null;

    while ((match = OSC_PATTERN.exec(input)) !== null) {
      lastMatchEnd = match.index + match[0].length;
      const code = Number(match[1]);
      const payload = match[2] ?? '';

      let signal: OscStatusSignal | undefined;
      if (code === OSC_STATUS_CODE) {
        signal = parseOsc7501Payload(payload);
      } else if (code === 9) {
        signal = parseOsc9Payload(payload);
      } else if (code === 777) {
        signal = parseOsc777Payload(payload);
      }
      if (signal) {
        signals.push(signal);
        lastSignalEndInInput = lastMatchEnd;
      }
    }

    // Preserve any incomplete trailing OSC sequence for the next chunk (bounded to 512 bytes)
    const remainderStart = lastMatchEnd;
    const remainder = lastMatchEnd === 0 ? input : input.slice(lastMatchEnd);
    let carryStartInInput = input.length;
    const escIdx = remainder.lastIndexOf('\x1b]');
    if (escIdx !== -1 && remainder.length - escIdx <= 512) {
      this.carry = detachSlicedString(remainder.slice(escIdx));
      carryStartInInput = remainderStart + escIdx;
    } else if (remainder.endsWith('\x1b')) {
      this.carry = '\x1b';
      carryStartInInput = input.length - 1;
    }

    const trailingRawAfterLastSignal =
      lastSignalEndInInput >= 0 && lastSignalEndInInput < carryStartInInput
        ? input.slice(lastSignalEndInInput, carryStartInInput)
        : '';

    return { signals, trailingRawAfterLastSignal };
  }

  reset(): void {
    this.carry = '';
  }
}

/**
 * Tracks DEC private mode 2004 (Bracketed Paste: `\x1b[?2004h` / `\x1b[?2004l`) across
 * streaming PTY output chunks, including escape sequences split arbitrarily across chunk boundaries.
 */
export class BracketedPasteTracker {
  private carry = '';
  private enabled = false;

  isEnabled(): boolean {
    return this.enabled;
  }

  feed(chunk: string): boolean {
    if (!chunk) return this.enabled;
    if (this.carry.length === 0 && chunk.indexOf('\x1b') === -1) {
      return this.enabled;
    }
    const input = this.carry ? this.carry + chunk : chunk;
    this.carry = '';

    DEC_PRIVATE_MODE_PATTERN.lastIndex = 0;
    let lastMatchEnd = 0;
    let match: RegExpExecArray | null;
    while ((match = DEC_PRIVATE_MODE_PATTERN.exec(input)) !== null) {
      lastMatchEnd = match.index + match[0].length;
      const modes = match[1].split(';');
      if (modes.includes('2004')) {
        this.enabled = match[2] === 'h';
      }
    }

    // Carry incomplete trailing CSI private mode prefix (e.g. `\x1b`, `\x1b[`, `\x1b[?200`)
    const remainder = lastMatchEnd === 0 ? input : input.slice(lastMatchEnd);
    const incomplete = remainder.match(INCOMPLETE_DEC_PRIVATE_MODE_TAIL_RE);
    if (incomplete && incomplete[0].length <= 32) {
      this.carry = incomplete[0];
    }

    return this.enabled;
  }

  reset(): void {
    this.carry = '';
    this.enabled = false;
  }
}
