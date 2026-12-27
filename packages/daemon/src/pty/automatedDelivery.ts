import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import {
  BRACKETED_PASTE,
  stripAnsi,
  type HandoffDeliveryStatus,
  type PaneDeliveryMode,
} from '@24hours/shared';
import { sanitizePathSegment } from './platformHelpers.js';
import {
  BOX_DRAWING_NO_PIPE_RE,
  CSI_ERASE_LINE_RE,
  HAS_CSI_CURSOR_RE,
  LEADING_ASSISTANT_BULLET_RE,
  PUA_ICON_RE,
  PURE_CLOCK_RE,
  classifyTuiStatusSegment,
  extractCleanPromptChunk,
  isTuiIdleStatusChromeLine,
} from './promptDetector.js';

const MAX_PROMPT_SUBMIT_DELAY_MS = 500;
const AGY_MAX_PROMPT_SUBMIT_DELAY_MS = 900;

export const DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES = 512;
export const AGY_DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES = 384;
export const DEFAULT_AUTOMATED_WRITE_CHUNK_DELAY_MS = 4;
export const DEFAULT_DELIVERY_VERIFY_MS = 2_500;
export const MAX_DEGRADED_POINTER_BYTES = 300;
export const DEFAULT_INLINE_AUTOMATED_MAX_BYTES = 1536;
export const DEFAULT_INLINE_AUTOMATED_MAX_LINES = 12;
export const CANCEL_INPUT_CLEANUP_PRE_DELAY_MS = 40;
export const CANCEL_INPUT_CLEANUP_SETTLE_MS = 60;
export const MAX_VERIFICATION_COALESCE_BYTES = 2048;
export const MAX_OMP_ECHOED_ENTER_RETRIES = 2;
export const MAX_OMP_UNSEEN_ENTER_RETRIES = 1;

const ALPHA_NUM_RE = /[\p{L}\p{N}]/u;
const PASTE_COLLAPSE_BADGE_RE = /^\[(?:pasted\b[^\]]*|\d+\s+lines?\s+pasted[^\]]*)\]$/i;
const MIN_SUBSTRING_ECHO_CHARS = 10;
const TUI_INPUT_LINE_FRAME_RE =
  /^(?:[╭╮╰╯┌┐└┘─━═│┃║▏▎▍▌┆┇┊┋|>❯›»]|.*[╭╮╰╯┌┐└┘─━═│┃║▏▎▍▌┆┇┊┋|])$/;
const BOX_BORDER_OR_DIVIDER_CHAR_RE = /[╭╮╰╯┌┐└┘├┤┬┴┼─━═│┃║▏▎▍▌]/;
const ASCII_TOKEN_OR_PATH_CHAR_RE = /[A-Za-z0-9._/\\-]/;
export const CONTINUATION_PATH_OR_ID_CHAR_RE = /[\/\\_:[\]@-]|\.[A-Za-z0-9]/;
// Matches unspaced trailing tokens at the cursor that trigger omp/pi live autocomplete (`W()` in
// omp autocomplete.ts / tokens.ts): unquoted paths, slash commands, `@mentions`, `#refs`, `^models`,
// `:tags`, and `scheme://` URIs.
const OMP_PI_SINGLE_LINE_AUTOCOMPLETE_TRIGGER_RE =
  /(?:^\s*\/\S*|(?:^|[\s=])(?:\/|\.\/|\.\.\/|~\/|[A-Za-z]:[\\/])[^\s"']*|(?:^|[\s"'`(<=])(?:@\S*|#\S*|\^\S*|:[a-zA-Z0-9_+-]*|[a-z][a-z0-9+.-]*:\/{1,2}\S*))$/;
const OMP_PI_ROOTED_PATH_START_RE = /(?:^|[\s=])((?:\/|\.\/|\.\.\/|~\/|[A-Za-z]:[\\/]))/g;
const OMP_PI_SPACED_PATH_SEGMENT_RE = /^[^\s/\\"']+(?: [^\s/\\"']+){0,3}$/;
const PARTIAL_TELEMETRY_PREFIX_RE =
  /^(?:(?:context(?:\s+left)?|ctx|tokens?|quota|usage|limit|resets?(?:\s+in)?|cost|spend)\s*:?|(?:resets?|renews?|refreshes?)\s+in|tip:|(?:press\s+)?(?:\?|(?:(?:ctrl|alt|cmd|meta|opt|shift)\s*\+\s*)[a-z0-9+]*|esc(?:ape)?|tab|enter)(?:\s+(?:to|for))?)$/i;

export interface VerificationOutputAnalysis {
  substantive: boolean;
  matchedEcho: boolean;
  nextContinuationTail: string;
  nextContinuationMidToken: boolean;
}

export interface AnalyzeVerificationOutputOptions {
  continuationMidToken?: boolean;
  rawChunk?: string;
}

export function isOmpOrPiAdapter(adapterId?: string): boolean {
  const normalized = adapterId?.trim().toLowerCase();
  return normalized === 'omp' || normalized === 'pi';
}

function hasTrailingSpacedRootedPath(text: string): boolean {
  if (!text || /[\s"']$/.test(text)) return false;

  let lastStart = -1;
  OMP_PI_ROOTED_PATH_START_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = OMP_PI_ROOTED_PATH_START_RE.exec(text)) !== null) {
    lastStart = match.index + match[0].length - match[1]!.length;
  }
  if (lastStart < 0) return false;

  const candidate = text.slice(lastStart);
  if (!candidate.includes(' ') || candidate.length > 300) return false;
  if (/["']| {2}/.test(candidate)) return false;

  const isHomeOrDrive = candidate.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(candidate);
  const lastSpaceIdx = candidate.lastIndexOf(' ');
  const finalToken = candidate.slice(lastSpaceIdx + 1);
  if (
    !isHomeOrDrive &&
    !finalToken.includes('/') &&
    !finalToken.includes('\\') &&
    !/\.[a-zA-Z0-9]{1,8}$/.test(finalToken)
  ) {
    return false;
  }

  let rest: string;
  if (candidate.startsWith('~/')) {
    rest = candidate.slice(2);
  } else if (/^[A-Za-z]:[\\/]/.test(candidate)) {
    rest = candidate.slice(3);
  } else if (candidate.startsWith('./')) {
    rest = candidate.slice(2);
  } else if (candidate.startsWith('../')) {
    rest = candidate.slice(3);
  } else if (candidate.startsWith('/')) {
    rest = candidate.slice(1);
  } else {
    return false;
  }

  const normalized = rest.replace(/[\\/]+$/, '');
  if (!normalized) return false;
  const parts = normalized.split(/[\\/]/);
  if (parts.length > 24) return false;
  if (!isHomeOrDrive && parts.length < 2) return false;
  return parts.every((part) => part.length > 0 && OMP_PI_SPACED_PATH_SEGMENT_RE.test(part));
}

/**
 * Determines whether an automated PTY payload should be wrapped in DEC mode 2004 Bracketed Paste
 * markers (`\x1b[200~...\x1b[201~`). Multiline payloads always use Bracketed Paste when enabled.
 * For `omp`/`pi`, single-line payloads whose trailing cursor token would trigger interactive
 * autocomplete (paths — including macOS `Application Support` / spaced Windows `dataDir` handoff
 * pointers — slash commands, `@mentions`, `#refs`, `^models`, `:tags`, `scheme://` URIs) are also
 * wrapped so the TUI composer treats them as pasted text (`paste: true`) rather than live
 * keystrokes that open an autocomplete popup and swallow the trailing Enter key.
 */
export function shouldBracketAutomatedPtyPayload(
  text: string,
  bracketedPasteEnabled: boolean,
  adapterId?: string,
): boolean {
  if (!bracketedPasteEnabled) return false;
  if (text.includes('\n') || text.includes('\r')) return true;
  if (!isOmpOrPiAdapter(adapterId)) return false;
  return (
    OMP_PI_SINGLE_LINE_AUTOCOMPLETE_TRIGGER_RE.test(text) || hasTrailingSpacedRootedPath(text)
  );
}

export interface ShouldOffloadAutomatedDeliveryOptions {
  adapterId: string;
  submit: boolean;
  text: string;
  isDegradedFallback?: boolean;
  maxBytes?: number;
  maxLines?: number;
}

export interface AutomatedSendUpdate {
  deliveryStatus: HandoffDeliveryStatus;
  deliveredAt?: string;
  error?: string | null;
  deliveryError?: string | null;
}

export interface DeliveryFallbackRetryInfo {
  workspaceId: string;
  paneId: string;
  paneName: string;
  handoffId: string;
  taskId?: string;
  fallbackPath: string;
  pointerPrompt: string;
}

export interface DeliveryUnacknowledgedInfo {
  workspaceId: string;
  paneId: string;
  paneName: string;
  handoffId: string;
  taskId?: string;
  fallbackPath?: string;
  waitMs: number;
  reason: string;
}

export interface AutomatedSendOptions {
  /** Generated instructions must not be executed by a command interpreter. */
  generatedPrompt?: boolean;
  /** The recipient acknowledges via a separate command. Never resend on a quiet terminal. */
  explicitReceipt?: boolean;
  workspaceId: string;
  paneId: string;
  handoffId: string;
  taskId?: string;
  taskContext?: { worktreePath?: string; branchName?: string; align: boolean; shellText: string };
  onWriteStart?: (deferred: boolean) => void;
  onWriteFinished?: () => void;
  text: string;
  submit?: boolean;
  respectDraftShield?: boolean;
  allowWhenBlocked?: boolean;
  waitForIdle?: boolean;
  queueIfStopped?: boolean;
  deliveryMode?: PaneDeliveryMode | 'queue';
  idleTimeoutMs?: number;
  onUpdate: (update: AutomatedSendUpdate) => void;
  onFallbackRetry?: (info: DeliveryFallbackRetryInfo) => void;
  onDeliveryUnacknowledged?: (info: DeliveryUnacknowledgedInfo) => void;
}

/**
 * Formats an automated PTY payload, wrapping multiline text — and `omp`/`pi` single-line payloads
 * that would otherwise trigger interactive autocomplete (such as file-pointer handoffs) — in
 * Bracketed Paste markers (`\x1b[200~...\x1b[201~`) whenever DEC mode 2004 is enabled.
 */
export function formatAutomatedPtyPayload(
  text: string,
  bracketedPasteEnabled: boolean,
  adapterId?: string,
): string {
  if (!shouldBracketAutomatedPtyPayload(text, bracketedPasteEnabled, adapterId)) {
    return text;
  }
  const normalized = text
    .replace(/\r\n/g, '\n')
    .replaceAll(BRACKETED_PASTE.START, '')
    .replaceAll(BRACKETED_PASTE.END, '');
  return `${BRACKETED_PASTE.START}${normalized}${BRACKETED_PASTE.END}`;
}

/**
 * Splits a formatted automated PTY payload into UTF-8 byte-bounded chunks without tearing
 * Bracketed Paste markers (`\x1b[200~` / `\x1b[201~`), CRLF pairs, or multibyte UTF-8 / surrogate pairs.
 */
export function splitAutomatedPtyPayload(
  payload: string,
  maxChunkBytes: number = DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES,
): string[] {
  const effectiveMax = Math.max(16, Math.floor(maxChunkBytes));
  if (Buffer.byteLength(payload, 'utf8') <= effectiveMax) {
    return [payload];
  }

  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;

  let i = 0;
  while (i < payload.length) {
    let token: string;
    if (payload.startsWith(BRACKETED_PASTE.START, i)) {
      token = BRACKETED_PASTE.START;
      i += BRACKETED_PASTE.START.length;
    } else if (payload.startsWith(BRACKETED_PASTE.END, i)) {
      token = BRACKETED_PASTE.END;
      i += BRACKETED_PASTE.END.length;
    } else if (payload[i] === '\r' && payload[i + 1] === '\n') {
      token = '\r\n';
      i += 2;
    } else {
      const cp = payload.codePointAt(i)!;
      const unitLen = cp > 0xffff ? 2 : 1;
      token = payload.slice(i, i + unitLen);
      i += unitLen;
    }

    const tokenBytes = Buffer.byteLength(token, 'utf8');
    if (current.length > 0 && currentBytes + tokenBytes > effectiveMax) {
      chunks.push(current);
      current = token;
      currentBytes = tokenBytes;
    } else {
      current += token;
      currentBytes += tokenBytes;
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks.length > 0 ? chunks : [payload];
}

/**
 * Resolves the safe fallback handoff file path under `<dataDir>/handoffs/<handoffId>.md`.
 */
export function resolveHandoffFallbackFilePath(dataDir: string, handoffId: string): string {
  const handoffsDir = join(resolve(dataDir), 'handoffs');
  const safeId = sanitizePathSegment(handoffId.trim() || 'handoff').slice(0, 128) || 'handoff';
  const targetPath = resolve(handoffsDir, `${safeId}.md`);
  const prefix = handoffsDir.endsWith(sep) ? handoffsDir : `${handoffsDir}${sep}`;
  const normalizedTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const normalizedPrefix = process.platform === 'win32' ? prefix.toLowerCase() : prefix;
  if (!normalizedTarget.startsWith(normalizedPrefix)) {
    throw new Error(`Refusing to persist handoff fallback outside ${handoffsDir}`);
  }
  return targetPath;
}

/**
 * Persists the complete original handoff message to `<dataDir>/handoffs/<handoffId>.md`
 * for single-line degraded pointer recovery.
 */
export function persistHandoffFallbackFile(
  dataDir: string,
  handoffId: string,
  content: string,
): string {
  const targetPath = resolveHandoffFallbackFilePath(dataDir, handoffId);
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(dirname(targetPath), 0o700);
    } catch {
      // ignore chmod errors on filesystems that do not support POSIX modes
    }
  }
  writeFileSync(targetPath, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(targetPath, 0o600);
    } catch {
      // ignore chmod errors on filesystems that do not support POSIX modes
    }
  }
  return targetPath;
}

/**
 * Builds a single-line, newline-free pointer prompt (targeting `<= 300` UTF-8 bytes)
 * referencing the persisted fallback handoff file so dropped bracketed pastes can wake the pane.
 * Never truncates `filePath` even if the shortest candidate exceeds `MAX_DEGRADED_POINTER_BYTES`.
 */
export function buildDegradedHandoffPointerPrompt(options: {
  handoffId: string;
  filePath: string;
  taskId?: string;
}): string {
  const safePath = options.filePath.replace(/[\r\n]+/g, ' ').trim();
  const safeHandoffId = options.handoffId.replace(/[\r\n]+/g, '').trim() || 'handoff';
  const safeTaskId = options.taskId?.replace(/[\r\n]+/g, '').trim();
  const taskPart = safeTaskId ? ` (${safeTaskId})` : '';

  const candidates = [
    `[24h handoff ${safeHandoffId}${taskPart}] Previous paste dropped. Read and act on full instructions in: ${safePath}`,
    `[24h ${safeHandoffId}] Read full handoff: ${safePath}`,
    `Read handoff: ${safePath}`,
  ];
  for (const candidate of candidates) {
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_DEGRADED_POINTER_BYTES) {
      return candidate;
    }
  }
  return candidates[candidates.length - 1]!;
}

/**
 * Determines whether an automated prompt delivery to an interactive Agent CLI should be
 * proactively offloaded to a persisted markdown file + short single-line pointer prompt.
 */
export function shouldOffloadAutomatedDeliveryToFile(
  options: ShouldOffloadAutomatedDeliveryOptions,
): boolean {
  if (!options.submit) return false;
  if (options.isDegradedFallback) return false;
  const adapter = options.adapterId.trim().toLowerCase();
  if (!adapter || adapter === 'shell') return false;

  const maxBytes = options.maxBytes ?? DEFAULT_INLINE_AUTOMATED_MAX_BYTES;
  const maxLines = options.maxLines ?? DEFAULT_INLINE_AUTOMATED_MAX_LINES;

  if (maxBytes > 0 && Buffer.byteLength(options.text, 'utf8') > maxBytes) {
    return true;
  }
  if (maxLines > 0 && options.text.split(/\r?\n/).length > maxLines) {
    return true;
  }
  return false;
}

/**
 * Builds a single-line, newline-free proactive pointer prompt (targeting `<= 300` UTF-8 bytes)
 * instructing the agent pane to read and execute the full persisted handoff file.
 * Never truncates `filePath` even if the shortest candidate exceeds `MAX_DEGRADED_POINTER_BYTES`.
 */
export function buildProactiveHandoffPointerPrompt(options: {
  handoffId: string;
  filePath: string;
  taskId?: string;
}): string {
  const safePath = options.filePath.replace(/[\r\n]+/g, ' ').trim();
  const safeHandoffId = options.handoffId.replace(/[\r\n]+/g, '').trim() || 'handoff';
  const safeTaskId = options.taskId?.replace(/[\r\n]+/g, '').trim();
  const taskPart = safeTaskId ? ` (${safeTaskId})` : '';

  const candidates = [
    `[24h handoff ${safeHandoffId}${taskPart}] Read and execute full handoff instructions in: ${safePath}`,
    `[24h ${safeHandoffId}] Read and execute full handoff in: ${safePath}`,
    `Read and execute handoff: ${safePath}`,
    `Read: ${safePath}`,
  ];
  for (const candidate of candidates) {
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_DEGRADED_POINTER_BYTES) {
      return candidate;
    }
  }
  return candidates[candidates.length - 1]!;
}

export function extractVisibleTextForVerification(rawChunk: string): string {
  return extractCleanPromptChunk(rawChunk).trim();
}

function normalizePromptLineForEcho(rawLine: string): string {
  // Strip only terminal input-prompt / box-border glyphs (never assistant bullets like `•` or `●`).
  return rawLine
    .replace(/^[╭╮╰╯┌┐└┘─━═│┃║▏▎▍▌┆┇┊┋|>❯›»$#%\s]+/, '')
    .replace(/[╭╮╰╯┌┐└┘─━═│┃║▏▎▍▌┆┇┊┋|\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Returns `true` when an un-terminated (no trailing newline) PTY chunk could be the leading
 * fragment of a split-write TUI status bar (e.g., `'context left:'`, `'\x1b[44;1HClaude Opus 4.6'`,
 * or `'\x1b[44;1H~/workspace/24hours (main)'`) and should briefly coalesce with the next chunk
 * before deciding whether `deliveryVerification` should clear.
 */
export function isPotentialTuiStatusFragment(rawChunk: string, extractedText: string): boolean {
  if (!rawChunk || !extractedText) return false;
  if (Buffer.byteLength(rawChunk, 'utf8') > MAX_VERIFICATION_COALESCE_BYTES) return false;
  if (/[\r\n]$/.test(rawChunk)) return false;

  const hasCsiPositioning = HAS_CSI_CURSOR_RE.test(rawChunk);
  const lines = extractedText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;

  for (const line of lines) {
    if (LEADING_ASSISTANT_BULLET_RE.test(line)) return false;
    const cleaned = normalizePromptLineForEcho(line);
    if (!cleaned) continue;
    if (
      PASTE_COLLAPSE_BADGE_RE.test(cleaned) ||
      !ALPHA_NUM_RE.test(cleaned) ||
      PURE_CLOCK_RE.test(cleaned) ||
      isTuiIdleStatusChromeLine(line) ||
      isTuiIdleStatusChromeLine(cleaned) ||
      PARTIAL_TELEMETRY_PREFIX_RE.test(cleaned)
    ) {
      continue;
    }

    const stripped = line
      .replace(BOX_DRAWING_NO_PIPE_RE, ' ')
      .replace(PUA_ICON_RE, ' ')
      .replace(/^[>❯›»$#%│┃║▏▎▍▌|\s]+/, '')
      .replace(/[│┃║▏▎▍▌|\s]+$/, '')
      .trim();
    if (!stripped) continue;

    const segments = stripped
      .split(/\s*[│┃|·]\s*|\s+•\s+|\s{2,}/)
      .map((seg) => seg.trim())
      .filter(Boolean);
    if (segments.length === 0) return false;

    for (const seg of segments) {
      const kind = classifyTuiStatusSegment(seg);
      if (kind === 'none') {
        if (!PARTIAL_TELEMETRY_PREFIX_RE.test(seg)) return false;
      } else if (kind === 'branch' && !hasCsiPositioning && !/[\/\\~*(]/.test(seg)) {
        // Never defer bare single-word responses like `OK` or `Done`.
        return false;
      }
    }
  }
  return true;
}

/**
 * Classifies visible PTY output (already stripped of ANSI escapes) against the submitted prompt
 * and optional cross-chunk soft-wrap continuation tail, distinguishing terminal echo / TUI
 * border/clock/paste-badge/status-bar redraws from genuine substantive agent output.
 */
export function analyzeVerificationOutput(
  visibleChunk: string,
  submittedText: string,
  echoContinuationTail = '',
  options?: AnalyzeVerificationOutputOptions,
): VerificationOutputAnalysis {
  const initialMidToken = options?.continuationMidToken === true;
  if (!visibleChunk) {
    return {
      substantive: false,
      matchedEcho: false,
      nextContinuationTail: echoContinuationTail,
      nextContinuationMidToken: initialMidToken,
    };
  }
  const cleanSubmitted = stripAnsi(submittedText)
    .replaceAll(BRACKETED_PASTE.START, '')
    .replaceAll(BRACKETED_PASTE.END, '');
  const normSubmitted = cleanSubmitted.replace(/\s+/g, ' ').trim();
  const compactSubmitted = normSubmitted.replace(/\s+/g, '');
  const submittedLines = new Set<string>();
  for (const rawSubLine of cleanSubmitted.split(/\r?\n/)) {
    const subLine = rawSubLine.replace(/\s+/g, ' ').trim();
    if (subLine) submittedLines.add(subLine);
  }

  let chunkHasTuiChromeOrBorder = false;
  const cleanedEntries: Array<{ raw: string; cleaned: string }> = [];
  for (const rawLine of visibleChunk.split(/\r?\n/)) {
    const trimmedRaw = rawLine.trim();
    const cleaned = normalizePromptLineForEcho(rawLine);
    if (!cleaned) {
      if (trimmedRaw && BOX_BORDER_OR_DIVIDER_CHAR_RE.test(trimmedRaw)) {
        chunkHasTuiChromeOrBorder = true;
      }
      continue;
    }
    if (PASTE_COLLAPSE_BADGE_RE.test(cleaned)) continue;
    if (!ALPHA_NUM_RE.test(cleaned)) {
      if (BOX_BORDER_OR_DIVIDER_CHAR_RE.test(trimmedRaw)) {
        chunkHasTuiChromeOrBorder = true;
      }
      continue;
    }
    if (PURE_CLOCK_RE.test(cleaned)) continue;
    if (isTuiIdleStatusChromeLine(rawLine) || isTuiIdleStatusChromeLine(cleaned)) {
      chunkHasTuiChromeOrBorder = true;
      continue;
    }
    cleanedEntries.push({ raw: rawLine, cleaned });
  }

  if (cleanedEntries.length === 0) {
    return {
      substantive: false,
      matchedEcho: false,
      nextContinuationTail: echoContinuationTail,
      nextContinuationMidToken: initialMidToken,
    };
  }
  if (!normSubmitted) {
    return {
      substantive: true,
      matchedEcho: false,
      nextContinuationTail: '',
      nextContinuationMidToken: false,
    };
  }

  const hasCsiRedraw = Boolean(
    options?.rawChunk &&
      (HAS_CSI_CURSOR_RE.test(options.rawChunk) || CSI_ERASE_LINE_RE.test(options.rawChunk)),
  );

  const isCompactOffsetMidToken = (compactOffset: number): boolean => {
    if (compactOffset <= 0 || compactOffset >= compactSubmitted.length) return false;
    let nonWsSeen = 0;
    let normPos = 0;
    let prevChar = '';
    while (normPos < normSubmitted.length && nonWsSeen < compactOffset) {
      const ch = normSubmitted[normPos]!;
      if (!/\s/.test(ch)) {
        nonWsSeen += 1;
        prevChar = ch;
      }
      normPos += 1;
    }
    if (normPos >= normSubmitted.length) return false;
    const nextChar = normSubmitted[normPos]!;
    return ASCII_TOKEN_OR_PATH_CHAR_RE.test(prevChar) && ASCII_TOKEN_OR_PATH_CHAR_RE.test(nextChar);
  };

  const computeContinuation = (compactMatch: string): { tail: string; midToken: boolean } => {
    if (compactMatch.length < MIN_SUBSTRING_ECHO_CHARS) return { tail: '', midToken: false };
    const idx = compactSubmitted.indexOf(compactMatch);
    if (idx < 0) return { tail: '', midToken: false };
    const endIdx = idx + compactMatch.length;
    if (endIdx >= compactSubmitted.length) return { tail: '', midToken: false };
    return {
      tail: compactSubmitted.slice(endIdx),
      midToken: isCompactOffsetMidToken(endIdx),
    };
  };

  // Only allow short cross-chunk continuation-tail matches when the incoming chunk carries
  // TUI input-box / cursor-redraw context (and never swallow plain standalone replies like `OK\r\n`
  // or `Done\r\n`, or assistant-bullet lines like `• OK`).
  const canMatchContinuationTail = (
    entriesSlice: ReadonlyArray<{ raw: string; cleaned: string }>,
    spanCompact: string,
    tailMidToken: boolean,
  ): boolean => {
    if (entriesSlice.some((entry) => LEADING_ASSISTANT_BULLET_RE.test(entry.raw.trim()))) {
      return false;
    }
    const lineHasFrame = entriesSlice.some((entry) =>
      TUI_INPUT_LINE_FRAME_RE.test(entry.raw.trim()),
    );
    if (lineHasFrame) return true;
    if (!hasCsiRedraw && !chunkHasTuiChromeOrBorder) return false;
    return tailMidToken || CONTINUATION_PATH_OR_ID_CHAR_RE.test(spanCompact);
  };

  const matchLineEcho = (line: string): { matched: boolean; tail: string; midToken: boolean } => {
    if (line === normSubmitted || submittedLines.has(line)) {
      return { matched: true, tail: '', midToken: false };
    }
    const compactLine = line.replace(/\s+/g, '');
    if (
      compactLine.length >= MIN_SUBSTRING_ECHO_CHARS &&
      (normSubmitted.includes(line) || compactSubmitted.includes(compactLine))
    ) {
      const cont = computeContinuation(compactLine);
      return { matched: true, tail: cont.tail, midToken: cont.midToken };
    }
    if (
      line.startsWith('...') ||
      line.startsWith('…') ||
      line.endsWith('...') ||
      line.endsWith('…')
    ) {
      const core = line
        .replace(/^(?:\.\.\.|…)+/, '')
        .replace(/(?:\.\.\.|…)+$/, '')
        .trim();
      const compactCore = core.replace(/\s+/g, '');
      if (
        core.length > 0 &&
        (core === normSubmitted ||
          submittedLines.has(core) ||
          (compactCore.length >= MIN_SUBSTRING_ECHO_CHARS &&
            (normSubmitted.includes(core) || compactSubmitted.includes(compactCore))))
      ) {
        return { matched: true, tail: '', midToken: false };
      }
    }
    return { matched: false, tail: '', midToken: false };
  };

  // Soft-wrapped or ANSI-cursor-glued echo across consecutive rows (or continuation from prior chunk)
  const cleanedLines = cleanedEntries.map((entry) => entry.cleaned);
  const joined = cleanedLines.join(' ');
  const compactJoined = joined.replace(/\s+/g, '');
  if (joined === normSubmitted) {
    return {
      substantive: false,
      matchedEcho: true,
      nextContinuationTail: '',
      nextContinuationMidToken: false,
    };
  }
  if (
    compactJoined.length >= MIN_SUBSTRING_ECHO_CHARS &&
    (normSubmitted.includes(joined) || compactSubmitted.includes(compactJoined))
  ) {
    const cont = computeContinuation(compactJoined);
    return {
      substantive: false,
      matchedEcho: true,
      nextContinuationTail: cont.tail,
      nextContinuationMidToken: cont.midToken,
    };
  }
  if (
    echoContinuationTail &&
    compactJoined.length > 0 &&
    echoContinuationTail.startsWith(compactJoined) &&
    canMatchContinuationTail(cleanedEntries, compactJoined, initialMidToken)
  ) {
    const nextTail = echoContinuationTail.slice(compactJoined.length);
    return {
      substantive: false,
      matchedEcho: true,
      nextContinuationTail: nextTail,
      nextContinuationMidToken:
        nextTail.length > 0 ? isCompactOffsetMidToken(compactSubmitted.length - nextTail.length) : false,
    };
  }

  // Greedy multi-row wrapped echo matcher (handles 2–4 soft-wrapped rows + cropped redraws + mixed tails)
  let activeTail = echoContinuationTail;
  let activeMidToken = initialMidToken;
  let lastMatchedTail = '';
  let lastMatchedMidToken = false;
  let i = 0;
  while (i < cleanedEntries.length) {
    let matchedSpan = false;
    const maxSpan = Math.min(4, cleanedEntries.length - i);

    if (activeTail) {
      for (let spanLen = maxSpan; spanLen >= 1; spanLen -= 1) {
        const entrySlice = cleanedEntries.slice(i, i + spanLen);
        const spanCompact = entrySlice
          .map((entry) => entry.cleaned)
          .join('')
          .replace(/\s+/g, '');
        if (
          spanCompact.length > 0 &&
          activeTail.startsWith(spanCompact) &&
          canMatchContinuationTail(entrySlice, spanCompact, activeMidToken)
        ) {
          activeTail = activeTail.slice(spanCompact.length);
          activeMidToken =
            activeTail.length > 0
              ? isCompactOffsetMidToken(compactSubmitted.length - activeTail.length)
              : false;
          lastMatchedTail = activeTail;
          lastMatchedMidToken = activeMidToken;
          i += spanLen;
          matchedSpan = true;
          break;
        }
      }
      if (matchedSpan) continue;
    }

    for (let spanLen = maxSpan; spanLen >= 2; spanLen -= 1) {
      const spanSlice = cleanedLines.slice(i, i + spanLen);
      const spanSpaced = spanSlice.join(' ');
      const spanGlued = spanSlice.join('');
      const spanCompact = spanGlued.replace(/\s+/g, '');
      if (
        spanSpaced === normSubmitted ||
        submittedLines.has(spanSpaced) ||
        submittedLines.has(spanGlued) ||
        (spanCompact.length >= MIN_SUBSTRING_ECHO_CHARS &&
          (normSubmitted.includes(spanSpaced) || compactSubmitted.includes(spanCompact)))
      ) {
        const cont =
          spanSpaced === normSubmitted
            ? { tail: '', midToken: false }
            : computeContinuation(spanCompact);
        lastMatchedTail = cont.tail;
        lastMatchedMidToken = cont.midToken;
        activeTail = cont.tail;
        activeMidToken = cont.midToken;
        i += spanLen;
        matchedSpan = true;
        break;
      }
    }
    if (matchedSpan) continue;

    const lineMatch = matchLineEcho(cleanedLines[i]!);
    if (lineMatch.matched) {
      lastMatchedTail = lineMatch.tail;
      lastMatchedMidToken = lineMatch.midToken;
      activeTail = lineMatch.tail;
      activeMidToken = lineMatch.midToken;
      i += 1;
      continue;
    }

    return {
      substantive: true,
      matchedEcho: false,
      nextContinuationTail: '',
      nextContinuationMidToken: false,
    };
  }

  return {
    substantive: false,
    matchedEcho: true,
    nextContinuationTail: lastMatchedTail,
    nextContinuationMidToken: lastMatchedMidToken,
  };
}

/**
 * Determines whether visible PTY output (already stripped of ANSI escapes) represents
 * substantive non-echo agent output rather than TUI border/clock/paste-badge/status-bar redraws
 * or terminal echo of the submitted prompt itself.
 */
export function isSubstantiveNonEchoOutput(visibleChunk: string, submittedText: string): boolean {
  return analyzeVerificationOutput(visibleChunk, submittedText).substantive;
}

/** Time to let a paste settle before sending the automated Enter key. */
export function computePromptSubmitDelayMs({
  baseDelayMs,
  adapterId,
  text,
  bracketedPasteEnabled,
}: {
  baseDelayMs: number;
  adapterId: string;
  text: string;
  bracketedPasteEnabled: boolean;
}): number {
  const bracketedMultiline = bracketedPasteEnabled && (text.includes('\n') || text.includes('\r'));
  const bracketedSingleLine =
    !bracketedMultiline && shouldBracketAutomatedPtyPayload(text, bracketedPasteEnabled, adapterId);
  if (baseDelayMs <= 0 && !bracketedMultiline) return 0;

  const byteThreshold = bracketedPasteEnabled ? 256 : 1_024;
  const extraBytes = Math.max(0, Buffer.byteLength(text, 'utf8') - byteThreshold);
  if (!bracketedMultiline && !bracketedSingleLine && extraBytes === 0) return baseDelayMs;

  const maxDelayMs =
    adapterId === 'agy' ? AGY_MAX_PROMPT_SUBMIT_DELAY_MS : MAX_PROMPT_SUBMIT_DELAY_MS;

  let minimumDelayMs = baseDelayMs;
  if (bracketedPasteEnabled) {
    const pasteMinimumMs =
      adapterId === 'agy'
        ? 220
        : isOmpOrPiAdapter(adapterId)
          ? bracketedMultiline || extraBytes > 0
            ? 150
            : 120
          : 80;
    minimumDelayMs = Math.max(baseDelayMs, pasteMinimumMs);
  }

  let delayMs = minimumDelayMs + Math.ceil(extraBytes / 32);
  if (bracketedMultiline && delayMs < maxDelayMs) {
    let lineBreaks = 0;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (char === '\n' || (char === '\r' && text[i + 1] !== '\n')) {
        lineBreaks++;
      }
    }
    delayMs += (lineBreaks - 1) * 4;
  }
  return Math.min(maxDelayMs, delayMs);
}

/** Tracks unfinished interactive shell input independently of the time-based draft shield. */
export class ShellDraft {
  private escape = '';
  private paste = false;
  private left = 0;
  private right = 0;

  get active(): boolean { return this.left > 0 || this.right > 0 || this.paste || Boolean(this.escape); }

  feed(data: string): void {
    for (const ch of data) {
      // Readline can split Ctrl+X Ctrl+U (undo) across writes. The second key is not a standalone clear.
      if (this.escape || ch === '\x1b' || (ch === '\x18' && !this.paste)) {
        this.escape += ch;
        if (this.escape.length === 1 || this.escape === '\x1b[' || this.escape === '\x1bO' ||
            (this.escape.startsWith('\x1b[') && this.escape.length < 48 && !/[@-~]/.test(ch))) continue;
        if (this.escape === BRACKETED_PASTE.START) this.paste = true;
        else if (this.escape === BRACKETED_PASTE.END) this.paste = false;
        else if (this.escape[0] === '\x18' || /^\x1b(?:(?:\[[\d;]*|O)[AB]|[._])$/.test(this.escape)) this.left = Infinity;
        else if (this.escape === '\x1b[D' && this.left) { this.left--; this.right++; }
        else if (this.escape === '\x1b[C' && this.right) { this.right--; this.left++; }
        this.escape = '';
      } else if (this.paste) this.left++;
      else if (ch === '\r' || ch === '\n' || ch === '\x03') this.left = this.right = 0;
      else if (ch === '\x15') this.left = 0;
      else if (ch === '\x04') this.right = Math.max(0, this.right - 1);
      else if (ch === '\x7f' || ch === '\b') this.left = Math.max(0, this.left - 1);
      else if (ch === '\x01') { this.right += this.left; this.left = 0; }
      else if (ch === '\x05') { this.left += this.right; this.right = 0; }
      // Completion, history, search, yank and undo can restore text of unknown length.
      else if ('\t\x10\x0e\x12\x13\x19\x1f'.includes(ch)) this.left = Infinity;
      else if (ch >= ' ') this.left++;
    }
  }
}
