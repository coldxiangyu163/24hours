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

const ALPHA_NUM_RE = /[\p{L}\p{N}]/u;
const PASTE_COLLAPSE_BADGE_RE = /^\[(?:pasted\b[^\]]*|\d+\s+lines?\s+pasted[^\]]*)\]$/i;
const MIN_SUBSTRING_ECHO_CHARS = 10;
const PARTIAL_TELEMETRY_PREFIX_RE =
  /^(?:(?:context(?:\s+left)?|ctx|tokens?|quota|usage|limit|resets?(?:\s+in)?|cost|spend)\s*:?|(?:resets?|renews?|refreshes?)\s+in|tip:|(?:press\s+)?(?:\?|(?:(?:ctrl|alt|cmd|meta|opt|shift)\s*\+\s*)[a-z0-9+]*|esc(?:ape)?|tab|enter)(?:\s+(?:to|for))?)$/i;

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
  workspaceId: string;
  paneId: string;
  handoffId: string;
  taskId?: string;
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
 * Formats an automated PTY payload, wrapping multiline text in Bracketed Paste markers
 * (`\x1b[200~...\x1b[201~`) whenever the target TUI has enabled DEC mode 2004.
 */
export function formatAutomatedPtyPayload(text: string, bracketedPasteEnabled: boolean): string {
  const isMultiline = text.includes('\n') || text.includes('\r');
  if (!bracketedPasteEnabled || !isMultiline) {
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
    .replace(/^[>❯$#%│┃|\s]+/, '')
    .replace(/[│┃|\s]+$/, '')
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
      .replace(/^[>❯$#%│┃|\s]+/, '')
      .replace(/[│┃|\s]+$/, '')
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
      } else if (kind === 'branch' && !hasCsiPositioning && !/[\/~*(]/.test(seg)) {
        // Never defer bare single-word responses like `OK` or `Done`.
        return false;
      }
    }
  }
  return true;
}

/**
 * Determines whether visible PTY output (already stripped of ANSI escapes) represents
 * substantive non-echo agent output rather than TUI border/clock/paste-badge/status-bar redraws
 * or terminal echo of the submitted prompt itself.
 */
export function isSubstantiveNonEchoOutput(visibleChunk: string, submittedText: string): boolean {
  if (!visibleChunk) return false;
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

  const cleanedLines: string[] = [];
  for (const rawLine of visibleChunk.split(/\r?\n/)) {
    const cleaned = normalizePromptLineForEcho(rawLine);
    if (!cleaned) continue;
    if (PASTE_COLLAPSE_BADGE_RE.test(cleaned)) continue;
    if (!ALPHA_NUM_RE.test(cleaned)) continue;
    if (PURE_CLOCK_RE.test(cleaned)) continue;
    if (isTuiIdleStatusChromeLine(rawLine) || isTuiIdleStatusChromeLine(cleaned)) continue;
    cleanedLines.push(cleaned);
  }

  if (cleanedLines.length === 0) return false;
  if (!normSubmitted) return true;

  const isLineEcho = (line: string): boolean => {
    if (line === normSubmitted || submittedLines.has(line)) return true;
    const compactLine = line.replace(/\s+/g, '');
    if (
      compactLine.length >= MIN_SUBSTRING_ECHO_CHARS &&
      (normSubmitted.includes(line) || compactSubmitted.includes(compactLine))
    ) {
      return true;
    }
    if (line.endsWith('...') || line.endsWith('…')) {
      const core = line.replace(/(?:\.\.\.|…)+$/, '').trim();
      const compactCore = core.replace(/\s+/g, '');
      if (
        core.length > 0 &&
        (core === normSubmitted ||
          submittedLines.has(core) ||
          (compactCore.length >= MIN_SUBSTRING_ECHO_CHARS &&
            (normSubmitted.includes(core) || compactSubmitted.includes(compactCore))))
      ) {
        return true;
      }
    }
    return false;
  };

  // Soft-wrapped or ANSI-cursor-glued echo across consecutive rows
  const joined = cleanedLines.join(' ');
  const compactJoined = joined.replace(/\s+/g, '');
  if (
    joined === normSubmitted ||
    (compactJoined.length >= MIN_SUBSTRING_ECHO_CHARS &&
      (normSubmitted.includes(joined) || compactSubmitted.includes(compactJoined)))
  ) {
    return false;
  }

  // Check pairwise wrapped echoes (e.g. a long line split by terminal column width across two rows)
  let i = 0;
  while (i < cleanedLines.length) {
    const line = cleanedLines[i]!;
    if (isLineEcho(line)) {
      i += 1;
      continue;
    }
    if (i + 1 < cleanedLines.length) {
      const pairSpaced = `${line} ${cleanedLines[i + 1]!}`;
      const pairGlued = `${line}${cleanedLines[i + 1]!}`;
      const pairCompact = pairGlued.replace(/\s+/g, '');
      if (
        pairSpaced === normSubmitted ||
        submittedLines.has(pairSpaced) ||
        submittedLines.has(pairGlued) ||
        (pairCompact.length >= MIN_SUBSTRING_ECHO_CHARS &&
          (normSubmitted.includes(pairSpaced) || compactSubmitted.includes(pairCompact)))
      ) {
        i += 2;
        continue;
      }
    }
    return true;
  }

  return false;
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
  if (baseDelayMs <= 0 && !bracketedMultiline) return 0;

  const byteThreshold = bracketedPasteEnabled ? 256 : 1_024;
  const extraBytes = Math.max(0, Buffer.byteLength(text, 'utf8') - byteThreshold);
  if (!bracketedMultiline && extraBytes === 0) return baseDelayMs;

  const maxDelayMs =
    adapterId === 'agy' ? AGY_MAX_PROMPT_SUBMIT_DELAY_MS : MAX_PROMPT_SUBMIT_DELAY_MS;

  let minimumDelayMs = baseDelayMs;
  if (bracketedPasteEnabled) {
    const pasteMinimumMs =
      adapterId === 'agy'
        ? 220
        : adapterId === 'omp' || adapterId === 'pi'
          ? 150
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
