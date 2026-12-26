import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type DragEvent } from 'react';
import { ArrowDown, ChevronDown, ChevronUp, FileUp, X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import {
  DEFAULT_SCROLLBACK_LINES,
  MAX_PTY_COLS,
  MAX_PTY_ROWS,
  MIN_PTY_DIMENSION,
  isValidPtySize,
  type ShortcutOverrides,
} from '@24hours/shared';
import { wsClient, type PtySize } from '../../api/ws';
import { useI18n } from '../../i18n';
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_TERMINAL_FONT_WEIGHT,
  DEFAULT_TERMINAL_LINE_HEIGHT,
  DEFAULT_TERMINAL_MIN_CONTRAST,
  DEFAULT_TERMINAL_RENDERER,
  selectPaneRuntimeFromState,
  useAppStore,
  type TerminalRendererMode,
} from '../../store/appStore';
import { webglContextPool } from './webglPool';
import { getSearchDecorations, getThemePreset } from '../../theme/presets';
import { copyToClipboard } from '../../utils/format';
import {
  formatTerminalPathPayload,
  hasClipboardFileOrImage,
  inspectDroppedNativeAttachments,
  isFileDragEvent,
  readNativeAttachmentsOnPaste,
  readNativeClipboardAttachmentsDirect,
  resolveTerminalShellPlatform,
} from '../../utils/nativeAttachments';
import {
  DEFAULT_TERMINAL_FONT_FAMILY,
  WINDOWS_TERMINAL_FONT_FAMILY,
  detectRendererPlatform,
  resolveTerminalFontFamily,
  resolveTerminalFontWeights,
  type RendererPlatform,
  type TerminalFontWeights,
} from '../../utils/platform';
import {
  DEFAULT_TERMINAL_FONT_NAME,
  buildTerminalFontFamilyCss,
  resolveTerminalFontLoadDescriptor,
} from '../../utils/fonts';
import {
  isImeComposingEvent,
  isMacShortcutPlatform,
  resolveGlobalAppShortcut,
  type ShortcutKeyEventLike,
} from '../../utils/shortcuts';

export const DEFAULT_TERMINAL_SCROLLBACK = DEFAULT_SCROLLBACK_LINES;

export type TerminalKeyEventDecision =
  | 'passthrough'
  | 'delegate-global'
  | 'open-search'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'
  | 'copy'
  | 'paste';

/**
 * Pure decision helper for `xterm.attachCustomKeyEventHandler`.
 * Returns `'delegate-global'` for every global application shortcut resolved by
 * `resolveGlobalAppShortcut` (so xterm.js ignores the event without writing control bytes
 * to the PTY and lets it bubble to `App.tsx`), while preserving IME composition, native
 * terminal control keys (`Ctrl+C/D/Z/L/R/A/E/U/W`, `Esc`, arrows, `Tab`, `Enter`), and
 * terminal-local search/zoom/clipboard bindings.
 */
export function decideTerminalKeyEvent(
  event: ShortcutKeyEventLike,
  isMac: boolean,
  overrides?: ShortcutOverrides,
): TerminalKeyEventDecision {
  if (isImeComposingEvent(event)) {
    return 'passthrough';
  }

  if (resolveGlobalAppShortcut(event, isMac, overrides) !== null) {
    return 'delegate-global';
  }

  const key = event.key.toLowerCase();

  // Cmd+F on macOS; Ctrl+F / Cmd+F on Linux & Windows -> open terminal search bar
  const terminalMod = isMac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey || event.metaKey;
  if (terminalMod && !event.altKey && !event.shiftKey && key === 'f') {
    return 'open-search';
  }

  // Cmd/Ctrl + (= / + / - / 0) -> terminal font size zoom / reset
  if (terminalMod && !event.altKey) {
    if (event.key === '=' || event.key === '+') return 'zoom-in';
    if (event.key === '-' || event.key === '_') return 'zoom-out';
    if (event.key === '0' && !event.shiftKey) return 'zoom-reset';
  }

  // Non-macOS clipboard shortcuts (macOS Cmd+C/V uses native browser/Electron clipboard flow)
  if (!isMac && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
    if (key === 'c') return 'copy';
    if (key === 'v') return 'paste';
  }

  return 'passthrough';
}

export {
  DEFAULT_TERMINAL_FONT_FAMILY,
  WINDOWS_TERMINAL_FONT_FAMILY,
  resolveTerminalFontFamily,
  resolveTerminalFontWeights,
  type TerminalFontWeights,
};

const FIRST_FIT_STABLE_MS = 150;
const FIRST_FIT_LIMIT_MS = 600;
const FIT_MISMATCH_COL_THRESHOLD = 4;
const FIT_MISMATCH_ROW_THRESHOLD = 2;
const WINDOW_RESIZE_CLAIM_DEBOUNCE_MS = 120;
export const OFFSCREEN_PREFIT_DEBOUNCE_MS = 400;
const REPLAY_MASK_TIMEOUT_MS = 1500;
const MAX_SCROLL_ANCHOR_LINES = 48;
const MAX_PERSISTED_PANE_SCROLL_ENTRIES = 64;

// Defense-in-depth filter for terminal replies exclusively answered by the daemon
// (OSC 10/11/12 color replies & CSI 4/6 pixel-size replies) so client/server double-reply
// is impossible even if an xterm build emits one before parser interception.
// eslint-disable-next-line no-control-regex
const SERVER_HANDLED_PROTOCOL_REPLY_RE =
  /\x1b\](?:10|11|12);[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[46];[0-9;]+t/g;

export function stripServerHandledProtocolReplies(data: string): string {
  if (!data || !data.includes('\x1b')) return data;
  return data.replace(SERVER_HANDLED_PROTOCOL_REPLY_RE, '');
}

// eslint-disable-next-line no-control-regex
const REPLAY_ESCAPE_INTRODUCER_RE = /[\x1b\x90\x98\x9b\x9d-\x9f]/g;
const DEC_SYNC_OUTPUT_BEGIN = '\x1b[?2026h';
const DEC_SYNC_OUTPUT_END = '\x1b[?2026l';

const enum ReplayEscapeState {
  Ground,
  Escape,
  EscapeIntermediate,
  CsiEntry,
  CsiParam,
  CsiIntermediate,
  CsiIgnore,
  Osc,
  OscEsc,
  DcsEntry,
  DcsParam,
  DcsIntermediate,
  DcsIgnore,
  DcsData,
  DcsEsc,
  IgnoredString,
  IgnoredStringEsc,
}

function replayIntroducerState(code: number): ReplayEscapeState {
  switch (code) {
    case 0x1b:
      return ReplayEscapeState.Escape;
    case 0x90:
      return ReplayEscapeState.DcsEntry;
    case 0x9b:
      return ReplayEscapeState.CsiEntry;
    case 0x9d:
      return ReplayEscapeState.Osc;
    case 0x98:
    case 0x9e:
    case 0x9f:
      return ReplayEscapeState.IgnoredString;
    default:
      return ReplayEscapeState.Ground;
  }
}

/**
 * Wraps a same-size snapshot payload with an in-stream RIS (`\x1bc`) and DEC Synchronized
 * Output (`\x1b[?2026h` ... `\x1b[?2026l`) so xterm.js resets and repopulates the screen
 * atomically in one stream without exposing an intermediate blank frame. If the snapshot
 * ends with an incomplete escape sequence (captured mid-sequence by TerminalMirror), the
 * closing `\x1b[?2026l` is inserted cleanly before that trailing incomplete sequence.
 */
export function buildAtomicSnapshotPayload(chunk: string): string {
  let state = ReplayEscapeState.Ground;
  let openStart = -1;

  for (let i = 0; i < chunk.length; i += 1) {
    if (state === ReplayEscapeState.Ground) {
      REPLAY_ESCAPE_INTRODUCER_RE.lastIndex = i;
      if (!REPLAY_ESCAPE_INTRODUCER_RE.test(chunk)) break;
      i = REPLAY_ESCAPE_INTRODUCER_RE.lastIndex - 1;
      state = replayIntroducerState(chunk.charCodeAt(i));
      openStart = i;
      continue;
    }

    const code = chunk.charCodeAt(i);

    if (
      state === ReplayEscapeState.OscEsc ||
      state === ReplayEscapeState.DcsEsc ||
      state === ReplayEscapeState.IgnoredStringEsc
    ) {
      if (code === 0x5c) {
        // ST (`ESC \`) cleanly finishes the string sequence.
        state = ReplayEscapeState.Ground;
        openStart = -1;
        continue;
      }
      // ESC followed by anything other than `\` replaced the interrupted string sequence.
      openStart = i - 1;
      state = ReplayEscapeState.Escape;
      // Fall through to handle `code` from Escape state.
    }

    if (code === 0x18 || code === 0x1a) {
      state = ReplayEscapeState.Ground;
      openStart = -1;
      continue;
    }

    if (code === 0x1b) {
      if (state === ReplayEscapeState.Osc) {
        state = ReplayEscapeState.OscEsc;
      } else if (state === ReplayEscapeState.DcsData || state === ReplayEscapeState.DcsIgnore) {
        state = ReplayEscapeState.DcsEsc;
      } else if (state === ReplayEscapeState.IgnoredString) {
        state = ReplayEscapeState.IgnoredStringEsc;
      } else {
        state = ReplayEscapeState.Escape;
        openStart = i;
      }
      continue;
    }

    if (code >= 0x80 && code < 0xa0) {
      const nextIntro = replayIntroducerState(code);
      state = nextIntro;
      openStart = nextIntro === ReplayEscapeState.Ground ? -1 : i;
      continue;
    }

    if (state === ReplayEscapeState.Osc) {
      if (code === 0x07) {
        state = ReplayEscapeState.Ground;
        openStart = -1;
      }
      continue;
    }
    if (
      state === ReplayEscapeState.DcsData ||
      state === ReplayEscapeState.DcsIgnore ||
      state === ReplayEscapeState.IgnoredString
    ) {
      continue;
    }
    if (code < 0x20 || code === 0x7f) continue;
    if (code >= 0xa0) {
      if (state !== ReplayEscapeState.CsiIgnore) {
        state = ReplayEscapeState.Ground;
        openStart = -1;
      }
      continue;
    }

    switch (state) {
      case ReplayEscapeState.Escape:
        switch (code) {
          case 0x50:
            state = ReplayEscapeState.DcsEntry;
            break;
          case 0x5b:
            state = ReplayEscapeState.CsiEntry;
            break;
          case 0x5d:
            state = ReplayEscapeState.Osc;
            break;
          case 0x58:
          case 0x5e:
          case 0x5f:
            state = ReplayEscapeState.IgnoredString;
            break;
          default:
            if (code < 0x30) {
              state = ReplayEscapeState.EscapeIntermediate;
            } else {
              state = ReplayEscapeState.Ground;
              openStart = -1;
            }
            break;
        }
        break;
      case ReplayEscapeState.EscapeIntermediate:
        if (code >= 0x30) {
          state = ReplayEscapeState.Ground;
          openStart = -1;
        }
        break;
      case ReplayEscapeState.CsiEntry:
      case ReplayEscapeState.CsiParam:
        if (code < 0x30) {
          state = ReplayEscapeState.CsiIntermediate;
        } else if (code < 0x3c || (code < 0x40 && state === ReplayEscapeState.CsiEntry)) {
          state = ReplayEscapeState.CsiParam;
        } else if (code < 0x40) {
          state = ReplayEscapeState.CsiIgnore;
        } else {
          state = ReplayEscapeState.Ground;
          openStart = -1;
        }
        break;
      case ReplayEscapeState.CsiIntermediate:
        if (code >= 0x30) {
          if (code < 0x40) {
            state = ReplayEscapeState.CsiIgnore;
          } else {
            state = ReplayEscapeState.Ground;
            openStart = -1;
          }
        }
        break;
      case ReplayEscapeState.CsiIgnore:
        if (code >= 0x40) {
          state = ReplayEscapeState.Ground;
          openStart = -1;
        }
        break;
      case ReplayEscapeState.DcsEntry:
      case ReplayEscapeState.DcsParam:
        if (code < 0x30) {
          state = ReplayEscapeState.DcsIntermediate;
        } else if (code < 0x3c || (code < 0x40 && state === ReplayEscapeState.DcsEntry)) {
          state = ReplayEscapeState.DcsParam;
        } else if (code < 0x40) {
          state = ReplayEscapeState.DcsIgnore;
        } else {
          state = ReplayEscapeState.DcsData;
        }
        break;
      case ReplayEscapeState.DcsIntermediate:
        if (code >= 0x30) {
          state = code < 0x40 ? ReplayEscapeState.DcsIgnore : ReplayEscapeState.DcsData;
        }
        break;
      default:
        break;
    }
  }

  if (state === ReplayEscapeState.Ground || openStart < 0) {
    return `\x1bc${DEC_SYNC_OUTPUT_BEGIN}${chunk}${DEC_SYNC_OUTPUT_END}`;
  }
  const safePrefix = chunk.slice(0, openStart);
  const incompleteTail = chunk.slice(openStart);
  return `\x1bc${DEC_SYNC_OUTPUT_BEGIN}${safePrefix}${DEC_SYNC_OUTPUT_END}${incompleteTail}`;
}

function readTerminalDeviceCellSize(term: Terminal): { cellWidth?: number; cellHeight?: number } {
  try {
    const core = (
      term as Terminal & {
        _core?: {
          _renderService?: {
            dimensions?: {
              device?: { cell?: { width?: number; height?: number } };
              css?: { cell?: { width?: number; height?: number } };
            };
          };
        };
      }
    )._core;
    const dims = core?._renderService?.dimensions;
    const devW = dims?.device?.cell?.width;
    const devH = dims?.device?.cell?.height;
    if (
      typeof devW === 'number' &&
      Number.isFinite(devW) &&
      devW >= 1 &&
      typeof devH === 'number' &&
      Number.isFinite(devH) &&
      devH >= 1
    ) {
      return {
        cellWidth: Math.max(1, Math.min(256, Math.round(devW))),
        cellHeight: Math.max(1, Math.min(256, Math.round(devH))),
      };
    }
    const cssW = dims?.css?.cell?.width;
    const cssH = dims?.css?.cell?.height;
    const dpr = readDevicePixelRatio();
    if (
      typeof cssW === 'number' &&
      Number.isFinite(cssW) &&
      cssW > 0 &&
      typeof cssH === 'number' &&
      Number.isFinite(cssH) &&
      cssH > 0
    ) {
      return {
        cellWidth: Math.max(1, Math.min(256, Math.round(cssW * dpr))),
        cellHeight: Math.max(1, Math.min(256, Math.round(cssH * dpr))),
      };
    }
  } catch {
    // ignore private xterm metric inspection errors
  }
  return {};
}

function syncTerminalDisplayFacts(term: Terminal, presetId: ReturnType<typeof useAppStore.getState>['themePreset']): void {
  const preset = getThemePreset(presetId);
  const { cellWidth, cellHeight } = readTerminalDeviceCellSize(term);
  wsClient.syncDisplayFacts({
    fg: preset.xtermTheme.foreground,
    bg: preset.xtermTheme.background,
    cursor: preset.xtermTheme.cursor,
    ...(cellWidth !== undefined ? { cellWidth } : {}),
    ...(cellHeight !== undefined ? { cellHeight } : {}),
  });
}

interface SavedTerminalScrollState {
  pid: number | null;
  cols: number;
  atBottom: boolean;
  viewportY: number;
  baseY: number;
  anchorOffset: number;
  anchorLines: string[];
  outerScrollTop: number;
  outerScrollLeft: number;
  outerAtBottom: boolean;
}

const persistedPaneScrollCache = new Map<string, SavedTerminalScrollState>();

export function clearPersistedTerminalScrollCache(paneId?: string): void {
  if (paneId === undefined) {
    persistedPaneScrollCache.clear();
  } else {
    persistedPaneScrollCache.delete(paneId);
  }
}

function getPersistedPaneScroll(
  paneId: string,
  currentPid: number | null,
  currentStatus: string | null = null,
): SavedTerminalScrollState | null {
  const entry = persistedPaneScrollCache.get(paneId);
  if (!entry) return null;
  if (
    currentStatus === 'exited' ||
    (entry.pid !== null && currentPid !== null && entry.pid !== currentPid)
  ) {
    persistedPaneScrollCache.delete(paneId);
    return null;
  }
  persistedPaneScrollCache.delete(paneId);
  persistedPaneScrollCache.set(paneId, entry);
  return entry;
}

function setPersistedPaneScroll(paneId: string, state: SavedTerminalScrollState): void {
  if (persistedPaneScrollCache.has(paneId)) {
    persistedPaneScrollCache.delete(paneId);
  }
  persistedPaneScrollCache.set(paneId, state);
  while (persistedPaneScrollCache.size > MAX_PERSISTED_PANE_SCROLL_ENTRIES) {
    const oldestKey = persistedPaneScrollCache.keys().next().value;
    if (oldestKey === undefined) break;
    persistedPaneScrollCache.delete(oldestKey);
  }
}

function readTrimmedBufferLine(buf: Terminal['buffer']['active'], index: number): string {
  return buf.getLine(index)?.translateToString(true) ?? '';
}

function captureScrollAnchor(
  buf: Terminal['buffer']['active'],
  viewportY: number,
  rows: number,
): { anchorOffset: number; anchorLines: string[] } {
  const safeRows = Math.max(rows, 1);
  const maxScan = Math.min(safeRows, 8);
  let anchorOffset = 0;
  let foundNonEmpty = false;
  for (let offset = 0; offset < maxScan && viewportY + offset < buf.length; offset += 1) {
    if (readTrimmedBufferLine(buf, viewportY + offset).length > 0) {
      anchorOffset = offset;
      foundNonEmpty = true;
      break;
    }
  }
  if (!foundNonEmpty) {
    return { anchorOffset: 0, anchorLines: [] };
  }
  const sampleCount = Math.min(Math.max(safeRows - anchorOffset, 1), MAX_SCROLL_ANCHOR_LINES);
  const anchorLines: string[] = [];
  for (
    let i = 0;
    i < sampleCount && viewportY + anchorOffset + i < buf.length;
    i += 1
  ) {
    anchorLines.push(readTrimmedBufferLine(buf, viewportY + anchorOffset + i));
  }
  return { anchorOffset, anchorLines };
}

function matchesAnchorAt(
  buf: Terminal['buffer']['active'],
  candidateViewportY: number,
  anchorOffset: number,
  anchorLines: readonly string[],
  matchCount: number = anchorLines.length,
): boolean {
  if (candidateViewportY < 0 || candidateViewportY > buf.baseY) return false;
  const start = candidateViewportY + anchorOffset;
  if (start + matchCount > buf.length) return false;
  for (let i = 0; i < matchCount; i += 1) {
    if (readTrimmedBufferLine(buf, start + i) !== anchorLines[i]) {
      return false;
    }
  }
  return true;
}

function countAnchorPrefixMatches(
  buf: Terminal['buffer']['active'],
  candidateViewportY: number,
  anchorOffset: number,
  anchorLines: readonly string[],
): number {
  const start = candidateViewportY + anchorOffset;
  const limit = Math.min(anchorLines.length, buf.length - start);
  let matched = 0;
  for (let i = 0; i < limit; i += 1) {
    if (readTrimmedBufferLine(buf, start + i) !== anchorLines[i]) {
      break;
    }
    matched += 1;
  }
  return matched;
}

function findBestAnchorViewportY(
  buf: Terminal['buffer']['active'],
  saved: SavedTerminalScrollState,
): number | null {
  const expected = Math.max(0, Math.min(saved.viewportY, buf.baseY));
  const totalAnchorLines = saved.anchorLines.length;
  const firstLine = saved.anchorLines[0]!;
  const maxY = Math.min(buf.baseY, buf.length - saved.anchorOffset - 1);
  if (maxY < 0) return null;

  let bestFullY: number | null = null;
  let bestFullScore = Number.POSITIVE_INFINITY;
  let bestPartialY: number | null = null;
  let bestPartialMatched = 0;
  let bestPartialScore = Number.POSITIVE_INFINITY;

  for (let y = 0; y <= maxY; y += 1) {
    if (readTrimmedBufferLine(buf, y + saved.anchorOffset) !== firstLine) continue;
    const matched = countAnchorPrefixMatches(buf, y, saved.anchorOffset, saved.anchorLines);
    const dist = Math.abs(y - expected);
    // Scrollback eviction shifts lines toward smaller indices (y <= expected); break ties toward <= expected.
    const score = dist * 2 + (y > expected ? 1 : 0);

    if (matched === totalAnchorLines) {
      if (score < bestFullScore) {
        bestFullScore = score;
        bestFullY = y;
      }
      continue;
    }

    if (
      matched > bestPartialMatched ||
      (matched === bestPartialMatched && score < bestPartialScore)
    ) {
      bestPartialMatched = matched;
      bestPartialScore = score;
      bestPartialY = y;
    }
  }

  if (bestFullY !== null) {
    return bestFullY;
  }
  const minPartialRequired = totalAnchorLines > 1 ? 2 : 1;
  return bestPartialMatched >= minPartialRequired ? bestPartialY : null;
}

function resolveRestoredViewportY(
  buf: Terminal['buffer']['active'],
  saved: SavedTerminalScrollState,
  currentCols: number,
  isReplay: boolean,
): number {
  if (saved.atBottom) {
    return buf.baseY;
  }
  const clampedSavedY = Math.max(0, Math.min(saved.viewportY, buf.baseY));
  if (saved.anchorLines.length > 0) {
    // 1. Live visibility restore: if xterm's current viewportY already tracks the full visible
    //    viewport anchor (including after full-buffer scrollback eviction), keep xterm's evicted index.
    if (
      !isReplay &&
      matchesAnchorAt(buf, buf.viewportY, saved.anchorOffset, saved.anchorLines)
    ) {
      return buf.viewportY;
    }
    // 2. Locate best matching visible-viewport anchor (full viewport match preferred over partial
    //    prefix match, then closest to saved viewportY with eviction bias <= expected).
    const matchedY = findBestAnchorViewportY(buf, saved);
    if (matchedY !== null) {
      return matchedY;
    }
    // 3. Anchor is absent: if width did not change, those lines were evicted from finite scrollback
    //    so stay at xterm's evicted position / oldest surviving line (0); if width changed, soft-wrap
    //    may have altered line strings, so fall back to clamped saved viewportY.
    if (saved.cols === currentCols) {
      return !isReplay ? Math.max(0, Math.min(buf.viewportY, buf.baseY)) : 0;
    }
    return !isReplay && buf.viewportY > 0 && buf.viewportY < buf.baseY
      ? buf.viewportY
      : clampedSavedY;
  }
  if (!isReplay && buf.viewportY > 0 && buf.viewportY < buf.baseY) {
    return buf.viewportY;
  }
  return clampedSavedY;
}

export function getFitMismatchSize(
  localSize: PtySize | null,
  authoritativeSize: PtySize | null,
  paneRunning: boolean,
): PtySize | null {
  if (!paneRunning || !localSize || !authoritativeSize) return null;
  if (
    Math.abs(localSize.cols - authoritativeSize.cols) >= FIT_MISMATCH_COL_THRESHOLD ||
    Math.abs(localSize.rows - authoritativeSize.rows) >= FIT_MISMATCH_ROW_THRESHOLD
  ) {
    return { cols: localSize.cols, rows: localSize.rows };
  }
  return null;
}

function sendPaneResize(paneId: string, cols: number, rows: number, claim: boolean): boolean {
  return claim
    ? wsClient.sendResize(paneId, cols, rows, { claim: true })
    : wsClient.sendResize(paneId, cols, rows);
}

export interface ShouldAttachWebglContext {
  isPaneVisible: boolean;
  isDocumentVisible: boolean;
  webglUnsupported: boolean;
  streamingPaused?: boolean;
  rendererMode?: TerminalRendererMode;
  platform?: RendererPlatform;
  devicePixelRatio?: number;
}

function readDevicePixelRatio(): number {
  if (typeof window === 'undefined') return 1;
  const dpr = window.devicePixelRatio;
  return typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
}

export function shouldRetainWebgl(
  ctx: Pick<
    ShouldAttachWebglContext,
    'webglUnsupported' | 'streamingPaused' | 'rendererMode' | 'platform' | 'devicePixelRatio'
  >,
): boolean {
  if (ctx.webglUnsupported || ctx.streamingPaused) {
    return false;
  }

  const mode = ctx.rendererMode ?? DEFAULT_TERMINAL_RENDERER;
  if (mode === 'dom') {
    return false;
  }
  if (mode === 'webgl') {
    return true;
  }

  // 'auto': keep WebGL on macOS/Linux; on Windows enable WebGL on HiDPI displays
  // (dpr >= 1.25, covering 125%/150%/175%/200%+) for crisp customGlyphs vector lines
  // and fringe-free text, while keeping DOM ClearType sharpness at low-DPI 100% (< 1.25).
  const platform = ctx.platform ?? detectRendererPlatform();
  if (platform === 'win32') {
    const rawDpr = ctx.devicePixelRatio ?? readDevicePixelRatio();
    const dpr = typeof rawDpr === 'number' && Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1;
    return dpr >= 1.25;
  }
  return true;
}

export function shouldAttachWebgl(ctx: ShouldAttachWebglContext): boolean {
  if (!ctx.isPaneVisible || !ctx.isDocumentVisible) {
    return false;
  }
  return shouldRetainWebgl(ctx);
}

function isMacPlatform(): boolean {
  return isMacShortcutPlatform();
}

function readDocumentVisible(): boolean {
  if (typeof document === 'undefined') return true;
  return !document.hidden;
}

/**
 * Rebuilds only this terminal's WebGL glyph vertex model without wiping the
 * process-global shared `TextureAtlas` cached across terminals by `@xterm/addon-webgl`.
 */
function rebuildLocalWebglGlyphModel(term: Terminal): void {
  try {
    const core = (
      term as unknown as { _core?: { _renderService?: { clear?: () => void } } }
    )._core;
    core?._renderService?.clear?.();
    if (term.rows > 0) {
      term.refresh(0, term.rows - 1);
    }
  } catch {
    // ignore dispose races
  }
}

function clearTerminalTextureAtlas(term: Terminal, sourcePaneId: string): void {
  term.clearTextureAtlas?.();
  webglContextPool.notifyTextureAtlasCleared(sourcePaneId);
}

export interface TerminalViewProps {
  paneId: string;
  workspaceId?: string;
  isFocused: boolean;
  isPaneVisible?: boolean;
  layoutKey?: string;
  committedResizeSeq?: number;
  fitClaimRequestSeq?: number;
  isLayoutDragging?: boolean;
  searchRequestSeq?: number;
  onFocus: () => void;
  onOutputPresenceChange?: (hasOutput: boolean) => void;
  onFitMismatchChange?: (fitSize: PtySize | null) => void;
}

export function TerminalView({
  paneId,
  workspaceId,
  isFocused,
  isPaneVisible = true,
  layoutKey,
  committedResizeSeq = 0,
  fitClaimRequestSeq = 0,
  isLayoutDragging = false,
  searchRequestSeq = 0,
  onFocus,
  onOutputPresenceChange,
  onFitMismatchChange,
}: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const webglAddonRef = useRef<WebglAddon | null>(null);
  const webglEvictRef = useRef<(() => void) | null>(null);
  const webglUnsupportedRef = useRef<boolean>(false);
  const webglAttachPendingRef = useRef<boolean>(false);
  const webglChangedSinceHideRef = useRef<boolean>(false);
  const sharedAtlasInvalidatedRef = useRef<boolean>(false);
  const workspaceIdRef = useRef<string | undefined>(workspaceId);
  workspaceIdRef.current = workspaceId;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scheduleFitRef = useRef<((settleLayout?: boolean) => void) | null>(null);
  const fitWithFreshMetricsRef = useRef<(() => void) | null>(null);
  const scheduleOffscreenPrefitRef = useRef<((refresh?: boolean) => void) | null>(null);
  const cancelOffscreenPrefitRef = useRef<(() => void) | null>(null);
  const offscreenPrefitDirtyRef = useRef<boolean>(false);
  const resolvedTerminalFontCssRef = useRef<string>(DEFAULT_TERMINAL_FONT_FAMILY);
  const cancelPendingResizeRef = useRef<(() => void) | null>(null);
  const pauseForHideRef = useRef<(() => void) | null>(null);
  const restoreSavedScrollRef = useRef<((finalize?: boolean, forceViewportSync?: boolean) => void) | null>(null);
  const stopStreamingRef = useRef<(() => void) | null>(null);
  const isLayoutDraggingRef = useRef<boolean>(isLayoutDragging);
  const lastSizeRef = useRef<PtySize | null>(null);
  const lastContainerSizeRef = useRef<PtySize | null>(null);
  const authoritativeSizeRef = useRef<PtySize | null>(null);
  const hasSubscribedRef = useRef<boolean>(false);
  const pendingClaimRef = useRef<boolean>(false);
  const pendingWindowResizeClaimRef = useRef<boolean>(false);
  const windowResizeStartSizeRef = useRef<PtySize | null>(null);
  const savedScrollRef = useRef<SavedTerminalScrollState | null>(null);
  const lastReportedMismatchKeyRef = useRef<string>('');
  const prevCommittedResizeRef = useRef<{ paneId: string; seq: number }>({
    paneId,
    seq: committedResizeSeq,
  });
  const prevFitClaimRef = useRef<{ paneId: string; seq: number }>({
    paneId,
    seq: fitClaimRequestSeq,
  });
  const gridOverflowsRef = useRef<boolean>(false);
  const outerPinnedToBottomRef = useRef<boolean>(true);
  const dragDepthRef = useRef<number>(0);
  const mountedPaneIdRef = useRef<string | null>(paneId);
  const hasOutputRef = useRef<boolean>(wsClient.getCachedPaneChars(paneId) > 0);
  const notifyOutputPresence = useEffectEvent((hasOutput: boolean) => {
    onOutputPresenceChange?.(hasOutput);
  });
  const notifyFitMismatch = useEffectEvent((fitSize: PtySize | null) => {
    onFitMismatchChange?.(fitSize);
  });

  const [isFileDragOver, setIsFileDragOver] = useState<boolean>(false);
  const [isReplaying, setIsReplaying] = useState<boolean>(false);
  const [webglRetryNonce, setWebglRetryNonce] = useState<number>(0);

  const { t } = useI18n();
  const themePreset = useAppStore((s) => s.themePreset);
  const terminalFontSize = useAppStore((s) => s.terminalFontSize ?? DEFAULT_TERMINAL_FONT_SIZE);
  const terminalFontFamily = useAppStore((s) => s.terminalFontFamily ?? DEFAULT_TERMINAL_FONT_NAME);
  const terminalLineHeight = useAppStore(
    (s) => s.terminalLineHeight ?? DEFAULT_TERMINAL_LINE_HEIGHT,
  );
  const terminalFontWeight = useAppStore(
    (s) => s.terminalFontWeight ?? DEFAULT_TERMINAL_FONT_WEIGHT,
  );
  const terminalMinContrast = useAppStore(
    (s) => s.terminalMinContrast ?? DEFAULT_TERMINAL_MIN_CONTRAST,
  );
  const terminalRenderer = useAppStore((s) => s.terminalRenderer ?? DEFAULT_TERMINAL_RENDERER);
  const explicitPaneFocus = useAppStore((s) => s.explicitPaneFocus);
  const prevExplicitFocusSeqRef = useRef<{ paneId: string; seq: number }>({
    paneId,
    seq: explicitPaneFocus?.seq ?? 0,
  });
  const panePid = useAppStore(
    (s) => selectPaneRuntimeFromState(s, paneId, workspaceId)?.pid ?? null,
  );
  const panePidRef = useRef<{ paneId: string; pid: number | null }>({ paneId, pid: panePid });
  if (panePidRef.current.paneId !== paneId) {
    panePidRef.current = { paneId, pid: panePid };
  } else if (panePid !== null) {
    panePidRef.current.pid = panePid;
  }
  const paneStatus = useAppStore(
    (s) => selectPaneRuntimeFromState(s, paneId, workspaceId)?.status ?? null,
  );
  const paneRunning = paneStatus !== null && paneStatus !== 'exited';
  const paneRunningRef = useRef<boolean>(paneRunning);
  paneRunningRef.current = paneRunning;
  const previousPaneRef = useRef<{ pid: number | null; status: string | null; running: boolean } | null>(null);

  const [isDocumentVisible, setIsDocumentVisible] = useState<boolean>(readDocumentVisible);
  const [isStreamingPaused, setIsStreamingPaused] = useState<boolean>(() => wsClient.isPtyStreamingPaused());
  const [devicePixelRatio, setDevicePixelRatio] = useState<number>(readDevicePixelRatio);
  const effectivelyVisible = isPaneVisible && isDocumentVisible;
  const effectivelyVisibleRef = useRef<boolean>(effectivelyVisible);
  const isPaneVisibleRef = useRef<boolean>(isPaneVisible);
  const isDocumentVisibleRef = useRef<boolean>(isDocumentVisible);

  useEffect(() => {
    setIsStreamingPaused(wsClient.isPtyStreamingPaused());
    return wsClient.onPtyStreamingPaused(setIsStreamingPaused);
  }, []);

  useEffect(() => {
    mountedPaneIdRef.current = paneId;
    dragDepthRef.current = 0;
    setIsFileDragOver(false);
    return () => {
      if (mountedPaneIdRef.current === paneId) {
        mountedPaneIdRef.current = null;
      }
      dragDepthRef.current = 0;
    };
  }, [paneId]);

  const safeFocusTerminal = useCallback(() => {
    const term = termRef.current;
    const container = containerRef.current;
    if (!term) return;
    if (container?.closest('[inert], [hidden], [aria-hidden="true"]')) return;
    // An asynchronously mounted terminal must not steal a dialog’s input.
    if (document.activeElement?.closest('[role="dialog"][aria-modal="true"]')) return;

    let prevViewportY: number | null = null;
    let prevBaseY = 0;
    try {
      const buf = term.buffer.active;
      prevViewportY = buf.viewportY;
      prevBaseY = buf.baseY;
    } catch {
      prevViewportY = null;
    }
    const prevOuterScrollTop = container?.scrollTop ?? 0;
    const prevOuterScrollLeft = container?.scrollLeft ?? 0;
    const viewportEl = container?.querySelector<HTMLElement>('.xterm-viewport') ?? null;
    const prevViewportScrollTop = viewportEl?.scrollTop ?? 0;

    const textarea =
      term.textarea ??
      container?.querySelector<HTMLTextAreaElement>('textarea.xterm-helper-textarea') ??
      null;
    if (textarea && typeof textarea.focus === 'function') {
      if (document.activeElement !== textarea) {
        textarea.focus({ preventScroll: true });
      }
    } else {
      term.focus();
    }

    if (prevViewportY !== null) {
      try {
        const buf = term.buffer.active;
        const clampedTarget = Math.max(0, Math.min(prevViewportY, buf.baseY));
        if (prevViewportY < prevBaseY && buf.viewportY !== clampedTarget) {
          term.scrollToLine(clampedTarget);
        } else if (prevViewportY >= prevBaseY && buf.baseY > 0 && buf.viewportY !== buf.baseY) {
          term.scrollToBottom();
        }
      } catch {
        // ignore buffer errors during dispose
      }
    }
    if (viewportEl && viewportEl.scrollTop !== prevViewportScrollTop) {
      viewportEl.scrollTop = prevViewportScrollTop;
    }
    if (container) {
      if (container.scrollTop !== prevOuterScrollTop) {
        container.scrollTop = prevOuterScrollTop;
      }
      if (container.scrollLeft !== prevOuterScrollLeft) {
        container.scrollLeft = prevOuterScrollLeft;
      }
    }
  }, []);

  const injectAttachmentPaths = useCallback(
    (paths: readonly string[], targetPaneId: string = paneId) => {
      if (mountedPaneIdRef.current !== targetPaneId) return;
      const targetPlatform = resolveTerminalShellPlatform(useAppStore.getState().health?.platform);
      const payload = formatTerminalPathPayload(paths, targetPlatform);
      if (!payload) return;
      if (!isFocused) onFocus();
      wsClient.sendInput(targetPaneId, payload, true);
      safeFocusTerminal();
    },
    [isFocused, onFocus, paneId, safeFocusTerminal],
  );
  const injectAttachmentPathsEvent = useEffectEvent(injectAttachmentPaths);

  useLayoutEffect(() => {
    // Update at commit and on the visibility event itself so hidden panes never send pty:resize,
    // while keeping the local xterm buffer and live WS stream alive across tab switches.
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      const documentVisible = readDocumentVisible();
      const visible = isPaneVisible && documentVisible;
      isPaneVisibleRef.current = isPaneVisible;
      isDocumentVisibleRef.current = documentVisible;
      if (!documentVisible || visible) {
        cancelOffscreenPrefitRef.current?.();
      }
      if (effectivelyVisibleRef.current !== visible) {
        effectivelyVisibleRef.current = visible;
        if (visible) {
          offscreenPrefitDirtyRef.current = false;
          wsClient.setPaneVisibility(paneId, true, { send: false });
          restoreSavedScrollRef.current?.(false);
          scheduleFitRef.current?.(true);
        } else {
          pauseForHideRef.current?.();
          wsClient.setPaneVisibility(paneId, false);
        }
      } else {
        wsClient.setPaneVisibility(paneId, visible, { send: false });
      }
      setIsDocumentVisible(documentVisible);
    };
    onVisibilityChange();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [isPaneVisible, paneId]);

  useLayoutEffect(() => {
    isLayoutDraggingRef.current = isLayoutDragging;
    if (isLayoutDragging) {
      cancelPendingResizeRef.current?.();
      cancelOffscreenPrefitRef.current?.();
    }
  }, [isLayoutDragging]);

  useLayoutEffect(() => () => stopStreamingRef.current?.(), [paneId]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [searchMatch, setSearchMatch] = useState<{ index: number; count: number }>({
    index: -1,
    count: 0,
  });
  const [scrolledUp, setScrolledUp] = useState(false);
  const [gridOverflows, setGridOverflows] = useState(false);

  const focusSearchInput = useCallback(() => {
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, []);

  const openSearch = useCallback(() => {
    if (searchInputRef.current) focusSearchInput();
    else setSearchOpen(true);
  }, [focusSearchInput]);

  useLayoutEffect(() => {
    if (searchOpen) focusSearchInput();
  }, [searchOpen, focusSearchInput]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchMatch({ index: -1, count: 0 });
    try {
      searchAddonRef.current?.clearDecorations();
    } catch {
      // ignore
    }
    safeFocusTerminal();
  }, [safeFocusTerminal]);

  const runSearch = useCallback(
    (
      direction: 'next' | 'prev',
      queryOverride?: string,
      caseOverride?: boolean,
      incremental = false,
    ) => {
      const addon = searchAddonRef.current;
      if (!addon) return;
      const q = queryOverride ?? searchQuery;
      const cs = caseOverride ?? caseSensitive;
      if (!q) {
        addon.clearDecorations();
        setSearchMatch({ index: -1, count: 0 });
        return;
      }
      const options: ISearchOptions = {
        caseSensitive: cs,
        incremental,
        decorations: getSearchDecorations(useAppStore.getState().themePreset),
      };
      const found =
        direction === 'prev' ? addon.findPrevious(q, options) : addon.findNext(q, options);
      if (!found) {
        setSearchMatch({ index: -1, count: 0 });
      }
    },
    [caseSensitive, searchQuery],
  );

  // Open search overlay when requested from PaneCard header Search button
  useEffect(() => {
    if (searchRequestSeq > 0) {
      openSearch();
    }
  }, [searchRequestSeq, openSearch]);

  // Initialize xterm instance, addons, shortcuts, ResizeObserver, and WS PTY subscription
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const initialState = useAppStore.getState();
    const rendererPlatform = detectRendererPlatform();
    const initialTerminalFontCss = buildTerminalFontFamilyCss(
      initialState.terminalFontFamily ?? DEFAULT_TERMINAL_FONT_NAME,
      rendererPlatform,
    );
    resolvedTerminalFontCssRef.current = initialTerminalFontCss;
    const initialThemePreset = getThemePreset(initialState.themePreset);
    const initialFontWeights = resolveTerminalFontWeights(
      rendererPlatform,
      initialThemePreset.appearance,
      initialState.terminalFontWeight ?? DEFAULT_TERMINAL_FONT_WEIGHT,
    );
    const term = new Terminal({
      fontFamily: initialTerminalFontCss,
      fontSize: initialState.terminalFontSize ?? DEFAULT_TERMINAL_FONT_SIZE,
      fontWeight: initialFontWeights.fontWeight,
      fontWeightBold: initialFontWeights.fontWeightBold,
      drawBoldTextInBrightColors: false,
      lineHeight: initialState.terminalLineHeight ?? DEFAULT_TERMINAL_LINE_HEIGHT,
      minimumContrastRatio: initialState.terminalMinContrast ?? DEFAULT_TERMINAL_MIN_CONTRAST,
      customGlyphs: true,
      cursorBlink: effectivelyVisibleRef.current,
      cursorStyle: 'bar',
      scrollback: DEFAULT_TERMINAL_SCROLLBACK,
      allowProposedApi: true,
      theme: initialThemePreset.xtermTheme,
    });

    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      if (window.twentyFourHours?.openExternal) {
        void Promise.resolve(window.twentyFourHours.openExternal(uri)).catch(() => {});
      } else {
        window.open(uri, '_blank', 'noopener,noreferrer');
      }
    });

    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.loadAddon(webLinksAddon);
    // Daemon is the single authoritative responder for OSC 10/11/12 & CSI 14t/16t queries;
    // consume matching queries locally so xterm.js never emits duplicate responses.
    const parserDisposables: Array<{ dispose(): void }> = [];
    if (typeof term.parser?.registerOscHandler === 'function') {
      for (const oscCode of [10, 11, 12] as const) {
        parserDisposables.push(
          term.parser.registerOscHandler(oscCode, (data) => {
            const parts = data.split(';');
            return parts.length > 0 && parts.every((part) => part === '?');
          }),
        );
      }
    }
    if (typeof term.parser?.registerCsiHandler === 'function') {
      parserDisposables.push(
        term.parser.registerCsiHandler({ final: 't' }, (params) => {
          const op = params[0];
          return op === 14 || op === 16;
        }),
      );
    }
    term.open(container);
    syncTerminalDisplayFacts(term, initialState.themePreset);

    termRef.current = term;
    searchAddonRef.current = searchAddon;

    const isContainerAtBottom = (el: HTMLElement): boolean => {
      if (el.scrollHeight <= el.clientHeight + 1) return true;
      return el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
    };
    const alignContainerToBottom = (el: HTMLElement): void => {
      const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (el.scrollTop !== maxScrollTop) {
        el.scrollTop = maxScrollTop;
      }
    };
    const isXtermAtBottom = (): boolean => {
      try {
        const buf = term.buffer.active;
        return buf.baseY === 0 || buf.viewportY >= buf.baseY;
      } catch {
        return true;
      }
    };
    const initialPane = selectPaneRuntimeFromState(initialState, paneId, workspaceIdRef.current);
    const initialPid = initialPane?.pid ?? null;
    const initialStatus = initialPane?.status ?? null;
    panePidRef.current = { paneId, pid: initialPid };
    const restoredFromCache = getPersistedPaneScroll(paneId, initialPid, initialStatus);
    savedScrollRef.current = restoredFromCache;

    const cancelledRef = { current: false };
    let cancelled = false;
    let refreshMetrics = false;
    let resizePending = false;
    let replayParsing = false;
    let pendingReplayScrollRestore = false;
    let awaitingInitialReplayRestore = Boolean(
      restoredFromCache && (!restoredFromCache.atBottom || !restoredFromCache.outerAtBottom),
    );
    let needsScrollRestore = false;
    let restoringVisibilityScroll = false;
    let replayMaskActive = false;
    let replayMaskTimer: number | null = null;
    const clearReplayMaskTimer = () => {
      if (replayMaskTimer !== null) {
        window.clearTimeout(replayMaskTimer);
        replayMaskTimer = null;
      }
    };
    const beginReplayMask = () => {
      if (cancelled) return;
      clearReplayMaskTimer();
      if (!replayMaskActive) {
        replayMaskActive = true;
        setIsReplaying(true);
      }
      replayMaskTimer = window.setTimeout(() => {
        replayMaskTimer = null;
        if (!cancelled && replayMaskActive) {
          replayMaskActive = false;
          setIsReplaying(false);
        }
      }, REPLAY_MASK_TIMEOUT_MS);
    };
    const endReplayMask = () => {
      clearReplayMaskTimer();
      if (replayMaskActive) {
        replayMaskActive = false;
        if (!cancelled) {
          setIsReplaying(false);
        }
      }
    };
    const captureVisibleScrollState = (allowDuringHide = false) => {
      if (
        cancelled ||
        (!allowDuringHide && !effectivelyVisibleRef.current) ||
        replayParsing ||
        replayMaskActive ||
        pendingReplayScrollRestore ||
        awaitingInitialReplayRestore ||
        restoringVisibilityScroll ||
        needsScrollRestore ||
        !container.offsetWidth ||
        !container.offsetHeight
      ) {
        return;
      }
      try {
        const buf = term.buffer.active;
        const atBottom = buf.baseY === 0 || buf.viewportY >= buf.baseY;
        const { anchorOffset, anchorLines } = atBottom
          ? { anchorOffset: 0, anchorLines: [] }
          : captureScrollAnchor(buf, buf.viewportY, term.rows);
        const knownPid =
          (panePidRef.current.paneId === paneId ? panePidRef.current.pid : null) ??
          savedScrollRef.current?.pid ??
          persistedPaneScrollCache.get(paneId)?.pid ??
          null;
        const nextSaved: SavedTerminalScrollState = {
          pid: knownPid,
          cols: term.cols,
          atBottom,
          viewportY: buf.viewportY,
          baseY: buf.baseY,
          anchorOffset,
          anchorLines,
          outerScrollTop: container.scrollTop,
          outerScrollLeft: container.scrollLeft,
          outerAtBottom: !gridOverflowsRef.current || isContainerAtBottom(container),
        };
        savedScrollRef.current = nextSaved;
        setPersistedPaneScroll(paneId, nextSaved);
      } catch {
        // ignore buffer inspection errors during dispose
      }
    };
    const syncScrollState = () => {
      if (restoringVisibilityScroll) return;
      try {
        const buf = term.buffer.active;
        const xtermAway = buf.baseY > 0 && buf.viewportY < buf.baseY;
        const outerAway = gridOverflowsRef.current && !isContainerAtBottom(container);
        const awayFromBottom = xtermAway || outerAway;
        setScrolledUp((prev) => (prev === awayFromBottom ? prev : awayFromBottom));
      } catch {
        // ignore buffer inspection errors during dispose
      }
      captureVisibleScrollState();
    };
    const applySavedScrollPosition = (forceViewportSync: boolean, isReplay: boolean) => {
      const saved = savedScrollRef.current;
      if (!saved) {
        try {
          if (term.buffer.active.baseY > 0) {
            term.scrollToBottom();
          }
        } catch {
          // ignore
        }
        if (gridOverflowsRef.current && outerPinnedToBottomRef.current) {
          alignContainerToBottom(container);
        }
        return;
      }
      try {
        const buf = term.buffer.active;
        const viewportEl = container.querySelector<HTMLElement>('.xterm-viewport');
        const targetLine = resolveRestoredViewportY(buf, saved, term.cols, isReplay);
        if (saved.atBottom) {
          if (buf.baseY > 0 && buf.viewportY !== buf.baseY) {
            term.scrollToBottom();
          } else if (forceViewportSync && buf.baseY > 0 && targetLine > 0) {
            // Re-synchronize xterm v6's virtual scrollbar after display:none without shifting lines.
            term.scrollToLine(targetLine - 1);
            term.scrollToBottom();
          }
          if (viewportEl && viewportEl.scrollHeight > viewportEl.clientHeight) {
            const maxViewportTop = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight);
            if (viewportEl.scrollTop !== maxViewportTop) {
              viewportEl.scrollTop = maxViewportTop;
            }
          }
        } else {
          if (buf.viewportY !== targetLine) {
            term.scrollToLine(targetLine);
          } else if (forceViewportSync && buf.baseY > 0 && targetLine > 0) {
            term.scrollToLine(targetLine - 1);
            term.scrollToLine(targetLine);
          }
          if (viewportEl && viewportEl.scrollHeight > viewportEl.clientHeight && buf.baseY > 0) {
            const maxViewportTop = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight);
            const expectedTop = Math.round((maxViewportTop * targetLine) / buf.baseY);
            if (Math.abs(viewportEl.scrollTop - expectedTop) > 1) {
              viewportEl.scrollTop = expectedTop;
            }
          }
        }
        if (gridOverflowsRef.current) {
          outerPinnedToBottomRef.current = saved.outerAtBottom;
          const maxOuterTop = Math.max(0, container.scrollHeight - container.clientHeight);
          const maxOuterLeft = Math.max(0, container.scrollWidth - container.clientWidth);
          const nextOuterTop = saved.outerAtBottom
            ? maxOuterTop
            : Math.max(0, Math.min(saved.outerScrollTop, maxOuterTop));
          const nextOuterLeft = Math.max(0, Math.min(saved.outerScrollLeft, maxOuterLeft));
          if (container.scrollTop !== nextOuterTop) {
            container.scrollTop = nextOuterTop;
          }
          if (container.scrollLeft !== nextOuterLeft) {
            container.scrollLeft = nextOuterLeft;
          }
        }
      } catch {
        // ignore buffer inspection errors during dispose
      }
    };
    const restoreSavedScroll = (finalize = false, forceViewportSync = finalize) => {
      if (cancelled || !effectivelyVisibleRef.current || replayParsing || pendingReplayScrollRestore) {
        return;
      }
      if (!needsScrollRestore) return;
      restoringVisibilityScroll = true;
      try {
        applySavedScrollPosition(forceViewportSync, false);
      } finally {
        restoringVisibilityScroll = false;
        if (finalize) {
          needsScrollRestore = false;
        }
        syncScrollState();
      }
    };
    const finalizeReplayScroll = () => {
      if (cancelled) return;
      restoringVisibilityScroll = true;
      try {
        applySavedScrollPosition(false, true);
      } finally {
        restoringVisibilityScroll = false;
        needsScrollRestore = false;
        pendingReplayScrollRestore = false;
        awaitingInitialReplayRestore = false;
        endReplayMask();
        syncScrollState();
      }
    };
    const reportOutputPresence = (hasOutput: boolean) => {
      if (cancelled || cancelledRef.current) return;
      if (hasOutputRef.current === hasOutput) return;
      hasOutputRef.current = hasOutput;
      notifyOutputPresence(hasOutput);
    };
    const initialHasOutput = wsClient.getCachedPaneChars(paneId) > 0;
    hasOutputRef.current = initialHasOutput;
    notifyOutputPresence(initialHasOutput);

    const syncGridOverflow = () => {
      if (cancelled) return;
      const containerSize = lastContainerSizeRef.current;
      const overflows = Boolean(
        containerSize && (term.cols > containerSize.cols || term.rows > containerSize.rows),
      );
      const prev = gridOverflowsRef.current;
      gridOverflowsRef.current = overflows;
      if (prev !== overflows) {
        setGridOverflows(overflows);
      }
      if (!overflows) {
        outerPinnedToBottomRef.current = true;
        if (container.scrollTop !== 0) container.scrollTop = 0;
        if (container.scrollLeft !== 0) container.scrollLeft = 0;
      } else if (outerPinnedToBottomRef.current && isXtermAtBottom()) {
        alignContainerToBottom(container);
      }
      syncScrollState();
    };

    // Lightweight arrival-ordered serial queue ensuring in-flight xterm writes finish
    // parsing at their original dimensions before an incoming authoritative resize executes.
    type TerminalOp =
      | { type: 'write'; chunk: string }
      | { type: 'resize'; cols: number; rows: number };
    let pendingOps: TerminalOp[] = [];
    let pendingOpsHead = 0;
    let writtenOpSeq = 0;
    let parsedOpSeq = 0;
    let queueEpoch = 0;
    let drainingOps = false;

    const resetOpQueue = () => {
      queueEpoch += 1;
      pendingOps.length = 0;
      pendingOpsHead = 0;
      parsedOpSeq = writtenOpSeq;
    };

    const applyTermResize = (cols: number, rows: number) => {
      if (cancelled) return;
      if (term.cols !== cols || term.rows !== rows) {
        term.resize(cols, rows);
      }
      syncGridOverflow();
    };

    const dispatchWrite = (chunk: string) => {
      if (cancelled || !chunk) return;
      const opSeq = ++writtenOpSeq;
      const epoch = queueEpoch;
      term.write(chunk, () => {
        if (cancelled || epoch !== queueEpoch) return;
        if (opSeq > parsedOpSeq) parsedOpSeq = opSeq;
        if (!replayParsing && parsedOpSeq === writtenOpSeq && pendingOpsHead < pendingOps.length) {
          drainPendingOps();
        }
      });
    };

    const drainPendingOps = () => {
      if (drainingOps) return;
      drainingOps = true;
      try {
        while (!cancelled && !replayParsing && pendingOpsHead < pendingOps.length) {
          const op = pendingOps[pendingOpsHead]!;
          if (op.type === 'resize' && parsedOpSeq < writtenOpSeq) {
            break;
          }
          pendingOpsHead += 1;
          if (op.type === 'write') {
            dispatchWrite(op.chunk);
          } else {
            applyTermResize(op.cols, op.rows);
          }
        }
        if (pendingOpsHead === pendingOps.length) {
          pendingOps.length = 0;
          pendingOpsHead = 0;
        } else if (pendingOpsHead > 64 && pendingOpsHead * 2 >= pendingOps.length) {
          pendingOps = pendingOps.slice(pendingOpsHead);
          pendingOpsHead = 0;
        }
      } finally {
        drainingOps = false;
      }
    };

    const enqueueWrite = (chunk: string) => {
      if (cancelled || !chunk) return;
      reportOutputPresence(true);
      if (pendingOpsHead === pendingOps.length) {
        dispatchWrite(chunk);
        return;
      }
      pendingOps.push({ type: 'write', chunk });
    };

    const enqueueResize = (cols: number, rows: number) => {
      if (cancelled || replayParsing) return;
      if (pendingOpsHead === pendingOps.length && parsedOpSeq === writtenOpSeq) {
        applyTermResize(cols, rows);
        return;
      }
      if (pendingOps.length > pendingOpsHead && pendingOps[pendingOps.length - 1]!.type === 'resize') {
        pendingOps[pendingOps.length - 1] = { type: 'resize', cols, rows };
      } else {
        pendingOps.push({ type: 'resize', cols, rows });
      }
    };

    const syncFitMismatch = () => {
      const next = getFitMismatchSize(
        lastContainerSizeRef.current,
        authoritativeSizeRef.current,
        paneRunningRef.current,
      );
      const nextKey = next ? `${next.cols}x${next.rows}` : '';
      if (nextKey !== lastReportedMismatchKeyRef.current) {
        lastReportedMismatchKeyRef.current = nextKey;
        notifyFitMismatch(next);
      }
    };
    const syncAuthoritativeGrid = () => {
      if (cancelled || replayParsing) return;
      const target = authoritativeSizeRef.current;
      if (!target) return;
      enqueueResize(target.cols, target.rows);
    };
    let lastAuthCols: number | null = null;
    let lastAuthRows: number | null = null;
    let lastAuthRunning: boolean | null = null;
    let lastAuthPid: number | null = null;
    const applyAuthoritativeFromStore = (state: ReturnType<typeof useAppStore.getState>) => {
      const pane = selectPaneRuntimeFromState(state, paneId, workspaceIdRef.current);
      const nextRunning = Boolean(pane && pane.status !== 'exited');
      const nextPid = pane?.pid ?? null;
      const nextCols = pane && isValidPtySize(pane.cols, pane.rows) ? pane.cols : null;
      const nextRows = pane && isValidPtySize(pane.cols, pane.rows) ? pane.rows : null;

      // Skip all work on unrelated store mutations (status detail ticks, board updates, toasts)
      // so mounted warm terminals never trigger forced layouts or stall PTY write queues.
      if (
        nextRunning === lastAuthRunning &&
        nextPid === lastAuthPid &&
        nextCols === lastAuthCols &&
        nextRows === lastAuthRows
      ) {
        return;
      }

      const sizeChanged = nextCols !== lastAuthCols || nextRows !== lastAuthRows;
      const runningChanged = nextRunning !== lastAuthRunning;
      lastAuthRunning = nextRunning;
      lastAuthPid = nextPid;
      lastAuthCols = nextCols;
      lastAuthRows = nextRows;

      if (pane) {
        const isExited = pane.status === 'exited';
        const cachedPid =
          savedScrollRef.current?.pid ?? persistedPaneScrollCache.get(paneId)?.pid ?? null;
        const pidChanged = cachedPid !== null && nextPid !== null && cachedPid !== nextPid;
        if (isExited || pidChanged) {
          savedScrollRef.current = null;
          awaitingInitialReplayRestore = false;
          needsScrollRestore = false;
          clearPersistedTerminalScrollCache(paneId);
          if (pidChanged && !cancelled) {
            try {
              if (term.buffer.active.baseY > 0 && term.buffer.active.viewportY !== term.buffer.active.baseY) {
                term.scrollToBottom();
              }
            } catch {
              // ignore buffer inspection errors during dispose
            }
          }
        }
        if (nextPid !== null) {
          panePidRef.current = { paneId, pid: nextPid };
        }
      }
      paneRunningRef.current = nextRunning;
      authoritativeSizeRef.current =
        nextCols !== null && nextRows !== null ? { cols: nextCols, rows: nextRows } : null;
      if (sizeChanged) {
        syncAuthoritativeGrid();
      }
      if (sizeChanged || runningChanged) {
        syncFitMismatch();
      }
    };
    applyAuthoritativeFromStore(initialState);
    const unsubscribeStore = useAppStore.subscribe(applyAuthoritativeFromStore);

    const doFit = (): PtySize | undefined => {
      if (!container.offsetWidth || !container.offsetHeight) return;
      try {
        if (refreshMetrics) {
          // An equivalent font value triggers xterm's public font-option remeasurement
          // while preserving the active resolved platform font stack.
          const currentFontCss = resolvedTerminalFontCssRef.current;
          term.options.fontFamily = term.options.fontFamily === currentFontCss
            ? `${currentFontCss} `
            : currentFontCss;
          sharedAtlasInvalidatedRef.current = false;
          clearTerminalTextureAtlas(term, paneId);
        }
        const size = fitAddon.proposeDimensions();
        if (!size || !Number.isInteger(size.cols) || !Number.isInteger(size.rows)) return;
        // FitAddon can propose one visible row, below the PTY protocol minimum.
        if (size.rows < MIN_PTY_DIMENSION) return;
        size.cols = Math.min(MAX_PTY_COLS, Math.max(MIN_PTY_DIMENSION, size.cols));
        size.rows = Math.min(MAX_PTY_ROWS, size.rows);
        lastContainerSizeRef.current = { cols: size.cols, rows: size.rows };
        const targetSize = authoritativeSizeRef.current ?? size;
        enqueueResize(targetSize.cols, targetSize.rows);
        if (refreshMetrics) {
          refreshMetrics = false;
          term.refresh(0, term.rows - 1);
        }
        syncGridOverflow();
        syncFitMismatch();
        syncTerminalDisplayFacts(term, useAppStore.getState().themePreset);
        return size;
      } catch {
        // ignore layout race
      }
    };

    let offscreenPrefitTimer: number | null = null;
    const cancelOffscreenPrefit = () => {
      if (offscreenPrefitTimer !== null) {
        window.clearTimeout(offscreenPrefitTimer);
        offscreenPrefitTimer = null;
      }
    };
    const runOffscreenPrefit = () => {
      offscreenPrefitTimer = null;
      if (
        cancelled ||
        isPaneVisibleRef.current ||
        !isDocumentVisibleRef.current ||
        isLayoutDraggingRef.current ||
        wsClient.isPtyStreamingPaused() ||
        !container.offsetWidth ||
        !container.offsetHeight
      ) {
        return;
      }
      offscreenPrefitDirtyRef.current = false;
      try {
        if (refreshMetrics) {
          const currentFontCss = resolvedTerminalFontCssRef.current;
          term.options.fontFamily =
            term.options.fontFamily === currentFontCss ? `${currentFontCss} ` : currentFontCss;
          sharedAtlasInvalidatedRef.current = false;
          clearTerminalTextureAtlas(term, paneId);
          refreshMetrics = false;
        }
        const proposed = fitAddon.proposeDimensions();
        if (!proposed || !Number.isInteger(proposed.cols) || !Number.isInteger(proposed.rows)) {
          return;
        }
        if (proposed.rows < MIN_PTY_DIMENSION) return;
        const size: PtySize = {
          cols: Math.min(MAX_PTY_COLS, Math.max(MIN_PTY_DIMENSION, proposed.cols)),
          rows: Math.min(MAX_PTY_ROWS, proposed.rows),
        };
        lastContainerSizeRef.current = size;
        syncTerminalDisplayFacts(term, useAppStore.getState().themePreset);
        const lastSize = lastSizeRef.current;
        const authSize = authoritativeSizeRef.current;
        const matchesLast = Boolean(lastSize && lastSize.cols === size.cols && lastSize.rows === size.rows);
        const matchesAuth = !authSize || (authSize.cols === size.cols && authSize.rows === size.rows);
        if (matchesLast && matchesAuth) {
          return;
        }
        if (wsClient.sendPrefitResize(paneId, size.cols, size.rows) && hasSubscribedRef.current) {
          lastSizeRef.current = size;
          boxCollapsedWhileHidden = false;
        }
      } catch {
        // ignore offscreen measurement race
      }
    };
    const scheduleOffscreenPrefit = (markRefresh = false) => {
      if (markRefresh) refreshMetrics = true;
      if (
        cancelled ||
        isPaneVisibleRef.current ||
        !isDocumentVisibleRef.current ||
        wsClient.isPtyStreamingPaused()
      ) {
        return;
      }
      offscreenPrefitDirtyRef.current = true;
      cancelOffscreenPrefit();
      if (isLayoutDraggingRef.current) return;
      offscreenPrefitTimer = window.setTimeout(runOffscreenPrefit, OFFSCREEN_PREFIT_DEBOUNCE_MS);
    };
    scheduleOffscreenPrefitRef.current = scheduleOffscreenPrefit;
    cancelOffscreenPrefitRef.current = cancelOffscreenPrefit;

    let unsubscribePty: (() => void) | null = null;
    let subscriptionGeneration = 0;
    let replay: { chunk: string; size?: Partial<PtySize>; tail: string[] } | null = null;
    const writeReplay = () => {
      if (replayParsing) return;
      replayParsing = true;
      pendingReplayScrollRestore = true;
      const matchesCurrentGrid = Boolean(
        replay?.size &&
        replay.size.cols === term.cols &&
        replay.size.rows === term.rows,
      );
      const needsScrollJumpMask =
        awaitingInitialReplayRestore ||
        needsScrollRestore ||
        Boolean(savedScrollRef.current && !savedScrollRef.current.atBottom);
      const shouldMaskReplay = Boolean(
        replay?.chunk && (!matchesCurrentGrid || needsScrollJumpMask),
      );
      if (shouldMaskReplay) {
        beginReplayMask();
      }
      resetOpQueue();
      // CAN cancels a partial escape sequence and its callback runs behind queued output.
      term.write('\x18', () => {
        if (cancelled) return;
        const current = replay;
        if (!current) {
          replayParsing = false;
          pendingReplayScrollRestore = false;
          awaitingInitialReplayRestore = false;
          endReplayMask();
          if (effectivelyVisibleRef.current) scheduleFit();
          else syncAuthoritativeGrid();
          return;
        }

        const canAtomicInStreamReset = Boolean(
          current.chunk &&
            !replayMaskActive &&
            current.size &&
            current.size.cols === term.cols &&
            current.size.rows === term.rows,
        );
        if (!canAtomicInStreamReset) {
          if (current.chunk && !replayMaskActive) {
            beginReplayMask();
          }
          term.reset();
          if (current.size) {
            const targetCols = current.size.cols ?? term.cols;
            const targetRows = current.size.rows ?? term.rows;
            if (term.cols !== targetCols || term.rows !== targetRows) {
              term.resize(targetCols, targetRows);
            }
          }
        }

        const finishReplay = () => {
          replayParsing = false;
          if (cancelled) return;
          if (replay && replay !== current) {
            writeReplay();
            return;
          }
          if (!effectivelyVisibleRef.current || isLayoutDraggingRef.current) {
            syncAuthoritativeGrid();
            const completedReplay = replay;
            replay = null;
            if (effectivelyVisibleRef.current) {
              finalizeReplayScroll();
            } else {
              if (savedScrollRef.current) {
                needsScrollRestore = true;
              }
              pendingReplayScrollRestore = false;
              awaitingInitialReplayRestore = false;
              endReplayMask();
            }
            if (completedReplay) {
              for (const chunk of completedReplay.tail) enqueueWrite(chunk);
            }
            return;
          }
          const currentMatchesGrid = Boolean(
            current.size &&
            current.size.cols === term.cols &&
            current.size.rows === term.rows &&
            (!lastSizeRef.current ||
              (lastSizeRef.current.cols === term.cols && lastSizeRef.current.rows === term.rows)) &&
            (!authoritativeSizeRef.current ||
              (authoritativeSizeRef.current.cols === term.cols &&
                authoritativeSizeRef.current.rows === term.rows)),
          );
          if (
            currentMatchesGrid &&
            !replayMaskActive &&
            !needsVisibilityRestore &&
            !refreshMetrics &&
            !pendingClaimRef.current &&
            !pendingWindowResizeClaimRef.current &&
            !needsScrollJumpMask
          ) {
            const completedReplay = replay;
            replay = null;
            finalizeReplayScroll();
            if (completedReplay) {
              for (const chunk of completedReplay.tail) enqueueWrite(chunk);
            }
            return;
          }
          scheduleFit();
        };
        if (current.chunk) {
          reportOutputPresence(true);
          term.write(
            canAtomicInStreamReset ? buildAtomicSnapshotPayload(current.chunk) : current.chunk,
            finishReplay,
          );
        } else {
          if (!current.tail.some((c) => c.length > 0)) {
            reportOutputPresence(false);
          }
          finishReplay();
        }
      });
    };

    let pendingRaf: number | null = null;
    let resizeTimer: number | null = null;
    let windowClaimTimer: number | null = null;
    const clearWindowClaimTimer = () => {
      if (windowClaimTimer !== null) {
        window.clearTimeout(windowClaimTimer);
        windowClaimTimer = null;
      }
    };
    let waitForLayout = false;
    let needsVisibilityRestore = false;
    let boxCollapsedWhileHidden = false;
    let firstFitDeadline: number | null = null;
    let firstFitSample: { size: PtySize; since: number } | null = null;
    const fitFrame = (now: number) => {
      pendingRaf = null;
      if (cancelled || !effectivelyVisibleRef.current) return;
      if (waitForLayout) {
        waitForLayout = false;
        pendingRaf = window.requestAnimationFrame(fitFrame);
        return;
      }
      if (webglAttachPendingRef.current) return;
      if (replayParsing) return;

      const didRefreshMetrics = refreshMetrics;
      const size = doFit();
      if (unsubscribePty) {
        const lastSize = lastSizeRef.current;
        if (size) {
          const authSize = authoritativeSizeRef.current;
          const baselineSize = authSize ?? windowResizeStartSizeRef.current;
          const windowResizeDiffers =
            pendingWindowResizeClaimRef.current &&
            (!baselineSize || size.cols !== baselineSize.cols || size.rows !== baselineSize.rows);
          const shouldClaim = pendingClaimRef.current || windowResizeDiffers;
          pendingWindowResizeClaimRef.current = false;
          windowResizeStartSizeRef.current = null;
          const sizeChanged =
            shouldClaim ||
            resizePending ||
            !lastSize ||
            size.cols !== lastSize.cols ||
            size.rows !== lastSize.rows;
          const sameAsTerm = term.cols === size.cols && term.rows === size.rows;
          const sameAsAuth = !authSize || (authSize.cols === size.cols && authSize.rows === size.rows);
          const sharedAtlasInvalidated = sharedAtlasInvalidatedRef.current;
          const isSilentVisibilityReturn =
            needsVisibilityRestore &&
            !sizeChanged &&
            !didRefreshMetrics &&
            sameAsTerm &&
            sameAsAuth &&
            !boxCollapsedWhileHidden &&
            !webglChangedSinceHideRef.current &&
            !sharedAtlasInvalidated;
          if (sizeChanged) {
            pendingClaimRef.current = false;
            // A failed send still updates the WS cache, even if the next fit returns to the last sent size.
            resizePending = !sendPaneResize(paneId, size.cols, size.rows, shouldClaim);
            if (!resizePending) {
              lastSizeRef.current = size;
            } else if (shouldClaim) {
              pendingClaimRef.current = true;
            }
            if (needsVisibilityRestore) {
              needsVisibilityRestore = false;
              if (sharedAtlasInvalidated) {
                sharedAtlasInvalidatedRef.current = false;
                rebuildLocalWebglGlyphModel(term);
              } else if (!didRefreshMetrics) {
                term.refresh(0, term.rows - 1);
              }
            }
          } else if (needsVisibilityRestore) {
            needsVisibilityRestore = false;
            wsClient.setPaneVisibility(paneId, true, { size });
            if (sharedAtlasInvalidated) {
              sharedAtlasInvalidatedRef.current = false;
              rebuildLocalWebglGlyphModel(term);
            } else if (!isSilentVisibilityReturn && !didRefreshMetrics) {
              term.refresh(0, term.rows - 1);
            }
          } else if (sharedAtlasInvalidated) {
            sharedAtlasInvalidatedRef.current = false;
            rebuildLocalWebglGlyphModel(term);
          }
          if (needsScrollRestore && !pendingReplayScrollRestore) {
            restoreSavedScroll(true, boxCollapsedWhileHidden);
          }
          if (!needsVisibilityRestore) {
            boxCollapsedWhileHidden = false;
            webglChangedSinceHideRef.current = false;
          }
        }
        const completedReplay = replay;
        replay = null;
        if (pendingReplayScrollRestore || replayMaskActive) {
          finalizeReplayScroll();
        }
        if (completedReplay) {
          for (const chunk of completedReplay.tail) enqueueWrite(chunk);
        }
        return;
      }

      firstFitDeadline ??= now + FIRST_FIT_LIMIT_MS;
      if (!size) {
        firstFitSample = null;
        if (now < firstFitDeadline) scheduleFit();
        else firstFitDeadline = null;
        return;
      }
      if (!firstFitSample || size.cols !== firstFitSample.size.cols || size.rows !== firstFitSample.size.rows) {
        firstFitSample = { size, since: now };
      }
      const authForColdReady = authoritativeSizeRef.current;
      const matchesAuthoritative = Boolean(
        authForColdReady &&
        size.cols === authForColdReady.cols &&
        size.rows === authForColdReady.rows,
      );
      if (
        !matchesAuthoritative &&
        now < firstFitDeadline &&
        now - firstFitSample.since < FIRST_FIT_STABLE_MS
      ) {
        scheduleFit();
        return;
      }

      // Initial mount/subscribe remains passive unless user explicitly requested a fit claim beforehand.
      const claimBeforeSubscribe = pendingClaimRef.current;
      pendingClaimRef.current = false;
      sendPaneResize(paneId, size.cols, size.rows, claimBeforeSubscribe);
      lastSizeRef.current = size;
      const generation = ++subscriptionGeneration;
      hasSubscribedRef.current = true;
      unsubscribePty = wsClient.subscribePane(paneId, (chunk, _seq, isReplay, replaySize) => {
        if (generation !== subscriptionGeneration || cancelled) return;
        if (isReplay) {
          replay = { chunk, size: replaySize, tail: [] };
          writeReplay();
        } else if (chunk) {
          reportOutputPresence(true);
          if (replay) {
            replay.tail.push(chunk);
          } else {
            awaitingInitialReplayRestore = false;
            enqueueWrite(chunk);
          }
        }
      });
    };
    const scheduleFit = (settleLayout = false) => {
      if (cancelled || !effectivelyVisibleRef.current || isLayoutDraggingRef.current) return;
      waitForLayout ||= settleLayout;
      pendingRaf ??= window.requestAnimationFrame(fitFrame);
    };
    const cancelPendingResize = () => {
      if (pendingRaf !== null) window.cancelAnimationFrame(pendingRaf);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      clearWindowClaimTimer();
      pendingRaf = null;
      resizeTimer = null;
      waitForLayout = false;
    };
    const pauseForHide = () => {
      captureVisibleScrollState(true);
      boxCollapsedWhileHidden = !container.offsetWidth || !container.offsetHeight;
      webglChangedSinceHideRef.current = false;
      if (pendingRaf !== null) window.cancelAnimationFrame(pendingRaf);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      clearWindowClaimTimer();
      pendingClaimRef.current = false;
      pendingWindowResizeClaimRef.current = false;
      windowResizeStartSizeRef.current = null;
      pendingRaf = null;
      resizeTimer = null;
      waitForLayout = false;
      if (replay && !replayParsing) {
        const { tail } = replay;
        replay = null;
        pendingReplayScrollRestore = awaitingInitialReplayRestore = false;
        endReplayMask();
        for (const chunk of tail) enqueueWrite(chunk);
      }
      if (!unsubscribePty) {
        firstFitDeadline = null;
        firstFitSample = null;
      } else {
        needsVisibilityRestore = true;
        if (savedScrollRef.current !== null) {
          needsScrollRestore = true;
        }
      }
    };
    const stopStreaming = () => {
      captureVisibleScrollState(true);
      if (pendingRaf !== null) window.cancelAnimationFrame(pendingRaf);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      clearWindowClaimTimer();
      endReplayMask();
      hasSubscribedRef.current = false;
      pendingClaimRef.current = false;
      pendingWindowResizeClaimRef.current = false;
      windowResizeStartSizeRef.current = null;
      savedScrollRef.current = null;
      pendingReplayScrollRestore = false;
      awaitingInitialReplayRestore = false;
      needsScrollRestore = false;
      pendingRaf = null;
      resizeTimer = null;
      waitForLayout = false;
      needsVisibilityRestore = false;
      resizePending = false;
      firstFitDeadline = null;
      firstFitSample = null;
      lastSizeRef.current = null;
      replay = null;
      resetOpQueue();
      ++subscriptionGeneration;
      unsubscribePty?.();
      unsubscribePty = null;
    };
    scheduleFitRef.current = scheduleFit;
    cancelPendingResizeRef.current = cancelPendingResize;
    pauseForHideRef.current = pauseForHide;
    restoreSavedScrollRef.current = restoreSavedScroll;
    stopStreamingRef.current = stopStreaming;
    scheduleFit(true);

    const fitWithFreshMetrics = () => {
      if (cancelled) return;
      refreshMetrics = true;
      if (effectivelyVisibleRef.current) {
        scheduleFit();
      } else {
        scheduleOffscreenPrefit(true);
      }
    };
    fitWithFreshMetricsRef.current = fitWithFreshMetrics;
    const fonts = document.fonts;
    // Skip redundant fonts.ready metric/atlas churn when fonts are already loaded so
    // newly mounted terminals do not wipe @xterm/addon-webgl's shared TextureAtlas.
    if (fonts && fonts.status !== 'loaded') {
      void fonts.ready.then(fitWithFreshMetrics);
    }
    fonts?.addEventListener?.('loadingdone', fitWithFreshMetrics);

    let dprQuery: MediaQueryList | undefined;
    const bindDpr = () => {
      dprQuery?.removeEventListener?.('change', onDprChange);
      dprQuery = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprQuery?.addEventListener?.('change', onDprChange);
    };
    const onDprChange = () => {
      if (cancelled) return;
      bindDpr();
      if (detectRendererPlatform() === 'win32') {
        const nextDpr = readDevicePixelRatio();
        setDevicePixelRatio((prev) => (prev === nextDpr ? prev : nextDpr));
      }
      fitWithFreshMetrics();
    };
    bindDpr();
    const lastWindowSize = {
      width: typeof window !== 'undefined' ? window.innerWidth : 0,
      height: typeof window !== 'undefined' ? window.innerHeight : 0,
    };
    const onWindowResize = () => {
      scheduleFit();
      const nextWidth = typeof window !== 'undefined' ? window.innerWidth : 0;
      const nextHeight = typeof window !== 'undefined' ? window.innerHeight : 0;
      if (nextWidth === lastWindowSize.width && nextHeight === lastWindowSize.height) {
        return;
      }
      lastWindowSize.width = nextWidth;
      lastWindowSize.height = nextHeight;
      if (cancelled || !effectivelyVisibleRef.current || !hasSubscribedRef.current) {
        clearWindowClaimTimer();
        pendingWindowResizeClaimRef.current = false;
        windowResizeStartSizeRef.current = null;
        if (!cancelled && !effectivelyVisibleRef.current) {
          scheduleOffscreenPrefit();
        }
        return;
      }
      if (!windowResizeStartSizeRef.current) {
        const baseline = lastContainerSizeRef.current ?? lastSizeRef.current;
        windowResizeStartSizeRef.current = baseline ? { ...baseline } : null;
      }
      clearWindowClaimTimer();
      windowClaimTimer = window.setTimeout(() => {
        windowClaimTimer = null;
        if (
          cancelled ||
          !effectivelyVisibleRef.current ||
          !hasSubscribedRef.current ||
          isLayoutDraggingRef.current
        ) {
          return;
        }
        pendingWindowResizeClaimRef.current = true;
        scheduleFit();
      }, WINDOW_RESIZE_CLAIM_DEBOUNCE_MS);
    };
    window.addEventListener?.('resize', onWindowResize);

    // Cross-platform terminal keyboard shortcuts
    const isMac = isMacPlatform();
    term.attachCustomKeyEventHandler((event) => {
      const decision = decideTerminalKeyEvent(
        event,
        isMac,
        useAppStore.getState().shortcutOverrides,
      );
      if (decision === 'passthrough') {
        return true;
      }
      if (decision === 'delegate-global') {
        return false;
      }

      const isKeyDown = event.type === 'keydown';
      switch (decision) {
        case 'open-search':
          if (isKeyDown) {
            event.preventDefault();
            event.stopPropagation();
            openSearch();
          }
          return false;
        case 'zoom-in':
          if (isKeyDown) {
            event.preventDefault();
            event.stopPropagation();
            useAppStore.getState().adjustTerminalFontSize?.(1);
          }
          return false;
        case 'zoom-out':
          if (isKeyDown) {
            event.preventDefault();
            event.stopPropagation();
            useAppStore.getState().adjustTerminalFontSize?.(-1);
          }
          return false;
        case 'zoom-reset':
          if (isKeyDown) {
            event.preventDefault();
            event.stopPropagation();
            useAppStore.getState().resetTerminalFontSize?.();
          }
          return false;
        case 'copy':
          if (isKeyDown) {
            event.preventDefault();
            const selection = term.getSelection();
            if (selection) {
              void copyToClipboard(selection);
            }
          }
          return false;
        case 'paste':
          if (isKeyDown) {
            event.preventDefault();
            void (async () => {
              try {
                const attachments = await readNativeClipboardAttachmentsDirect();
                if (cancelled) return;
                if (attachments.length > 0) {
                  injectAttachmentPathsEvent(attachments.map((item) => item.path));
                  return;
                }
                if (navigator.clipboard?.readText) {
                  const text = await navigator.clipboard.readText();
                  if (!cancelled && text) {
                    term.paste(text);
                  }
                }
              } catch {
                // ignore clipboard read permission errors
              }
            })();
          }
          return false;
      }
    });

    const searchResultsDisposable = searchAddon.onDidChangeResults((ev) => {
      setSearchMatch({ index: ev.resultIndex, count: ev.resultCount });
    });

    const scrollDisposable = term.onScroll(() => {
      syncScrollState();
    });

    let writeParsedScrollRafId: number | null = null;
    const writeParsedDisposable = term.onWriteParsed(() => {
      if (!effectivelyVisibleRef.current) return;
      if (writeParsedScrollRafId !== null) return;
      writeParsedScrollRafId = window.requestAnimationFrame(() => {
        writeParsedScrollRafId = null;
        if (cancelled || !effectivelyVisibleRef.current) return;
        if (gridOverflowsRef.current && outerPinnedToBottomRef.current && isXtermAtBottom()) {
          alignContainerToBottom(container);
        }
        syncScrollState();
      });
    });

    const onContainerScroll = () => {
      if (
        cancelled ||
        !gridOverflowsRef.current ||
        replayParsing ||
        replayMaskActive ||
        pendingReplayScrollRestore ||
        awaitingInitialReplayRestore ||
        restoringVisibilityScroll ||
        needsScrollRestore
      ) {
        return;
      }
      outerPinnedToBottomRef.current = isContainerAtBottom(container);
      syncScrollState();
    };
    container.addEventListener('scroll', onContainerScroll, { passive: true });

    const observer = new ResizeObserver(() => {
      if (cancelled) return;
      if (!effectivelyVisibleRef.current) {
        if (!container.offsetWidth || !container.offsetHeight) {
          boxCollapsedWhileHidden = true;
          cancelOffscreenPrefit();
          return;
        }
        scheduleOffscreenPrefit();
        return;
      }
      if (isLayoutDraggingRef.current) return;
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        if (isLayoutDraggingRef.current) return;
        scheduleFit();
      }, 45);
    });
    observer.observe(container);

    const dataDisposable = term.onData((data) => {
      if (!effectivelyVisibleRef.current) return;
      const sanitized = stripServerHandledProtocolReplies(data);
      if (!sanitized) return;
      wsClient.sendInput(paneId, sanitized, true);
    });
    const binaryDisposable = term.onBinary((data) => {
      if (effectivelyVisibleRef.current) wsClient.sendInput(paneId, data, true, true);
    });

    return () => {
      cancelled = true;
      cancelledRef.current = true;
      cancelOffscreenPrefit();
      offscreenPrefitDirtyRef.current = false;
      unsubscribeStore();
      stopStreaming();
      lastContainerSizeRef.current = null;
      gridOverflowsRef.current = false;
      outerPinnedToBottomRef.current = true;
      fonts?.removeEventListener?.('loadingdone', fitWithFreshMetrics);
      dprQuery?.removeEventListener?.('change', onDprChange);
      window.removeEventListener?.('resize', onWindowResize);
      clearWindowClaimTimer();
      clearReplayMaskTimer();
      if (writeParsedScrollRafId !== null) {
        window.cancelAnimationFrame(writeParsedScrollRafId);
        writeParsedScrollRafId = null;
      }
      container.removeEventListener('scroll', onContainerScroll);
      if (lastReportedMismatchKeyRef.current !== '') {
        lastReportedMismatchKeyRef.current = '';
        notifyFitMismatch(null);
      }
      scheduleFitRef.current = null;
      fitWithFreshMetricsRef.current = null;
      scheduleOffscreenPrefitRef.current = null;
      cancelOffscreenPrefitRef.current = null;
      cancelPendingResizeRef.current = null;
      pauseForHideRef.current = null;
      restoreSavedScrollRef.current = null;
      stopStreamingRef.current = null;
      observer.disconnect();
      for (const disposable of parserDisposables) {
        try {
          disposable.dispose();
        } catch {
          // ignore
        }
      }
      searchResultsDisposable.dispose();
      scrollDisposable.dispose();
      writeParsedDisposable.dispose();
      dataDisposable.dispose();
      binaryDisposable.dispose();
      try {
        searchAddon.clearDecorations();
        searchAddon.dispose();
      } catch {
        // ignore
      }
      webglContextPool.release(paneId, webglEvictRef.current ?? undefined);
      webglEvictRef.current = null;
      try {
        webglAddonRef.current?.dispose();
      } catch {
        // ignore
      }
      webglAddonRef.current = null;
      term.dispose();
      termRef.current = null;
      searchAddonRef.current = null;
    };
  }, [paneId, openSearch]);

  // Manage WebGL renderer via a bounded LRU pool (MAX_ACTIVE_WEBGL_CONTEXTS = 8):
  // Brief tab/view/workspace/window switches keep resident GPU contexts alive for 0ms flicker-free
  // return (and zero Windows HiDPI glyph rescaling churn); WebGL is only disposed on LRU eviction
  // over capacity, explicit DOM mode switch, low-DPI Windows auto fallback, context loss, streaming
  // pause, or component unmount.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;

    term.options.cursorBlink = effectivelyVisible;

    const syncWin32WebglGlyphRescaling = (webglActive: boolean) => {
      const next = webglActive && detectRendererPlatform() === 'win32';
      if (term.options.rescaleOverlappingGlyphs !== next) {
        term.options.rescaleOverlappingGlyphs = next;
      }
    };

    const detachWebgl = (triggerFit: boolean) => {
      webglContextPool.release(paneId, webglEvictRef.current ?? undefined);
      webglEvictRef.current = null;
      const active = webglAddonRef.current;
      syncWin32WebglGlyphRescaling(false);
      if (!active) return;
      webglAddonRef.current = null;
      webglChangedSinceHideRef.current = true;
      sharedAtlasInvalidatedRef.current = false;
      try {
        active.dispose();
      } catch {
        // ignore dispose races
      }
      if (triggerFit && effectivelyVisibleRef.current) {
        try {
          term.refresh(0, Math.max(0, term.rows - 1));
        } catch {
          // ignore
        }
        scheduleFitRef.current?.();
      }
    };

    const canRetain = shouldRetainWebgl({
      webglUnsupported: webglUnsupportedRef.current,
      streamingPaused: isStreamingPaused,
      rendererMode: terminalRenderer,
      devicePixelRatio,
    });

    if (!canRetain) {
      webglAttachPendingRef.current = false;
      detachWebgl(true);
      return;
    }

    if (webglAddonRef.current) {
      webglAttachPendingRef.current = false;
      webglContextPool.touch(paneId, effectivelyVisible);
      syncWin32WebglGlyphRescaling(true);
      return;
    }

    if (
      !shouldAttachWebgl({
        isPaneVisible,
        isDocumentVisible,
        webglUnsupported: webglUnsupportedRef.current,
        streamingPaused: isStreamingPaused,
        rendererMode: terminalRenderer,
        devicePixelRatio,
      })
    ) {
      webglAttachPendingRef.current = false;
      return;
    }

    let cancelled = false;
    let unsubscribeSlotAvailable: (() => void) | null = null;
    webglAttachPendingRef.current = true;
    const rafId = window.requestAnimationFrame(() => {
      if (
        cancelled ||
        termRef.current !== term ||
        webglAddonRef.current ||
        !effectivelyVisibleRef.current ||
        wsClient.isPtyStreamingPaused()
      ) {
        webglAttachPendingRef.current = false;
        return;
      }
      if (webglUnsupportedRef.current) {
        webglAttachPendingRef.current = false;
        scheduleFitRef.current?.();
        return;
      }

      let attachedAddon: WebglAddon | null = null;
      const evictFromPool = () => {
        if (!attachedAddon || webglAddonRef.current !== attachedAddon) return;
        const target = attachedAddon;
        attachedAddon = null;
        webglAddonRef.current = null;
        if (webglEvictRef.current === evictFromPool) {
          webglEvictRef.current = null;
        }
        webglChangedSinceHideRef.current = true;
        sharedAtlasInvalidatedRef.current = false;
        if (termRef.current === term) {
          syncWin32WebglGlyphRescaling(false);
        }
        try {
          target.dispose();
        } catch {
          // ignore dispose races
        }
      };

      const acquired = webglContextPool.acquire(paneId, {
        visible: effectivelyVisibleRef.current,
        evict: evictFromPool,
        onAtlasInvalidated: () => {
          if (termRef.current !== term || !webglAddonRef.current) return;
          if (effectivelyVisibleRef.current) {
            sharedAtlasInvalidatedRef.current = false;
            rebuildLocalWebglGlyphModel(term);
          } else {
            sharedAtlasInvalidatedRef.current = true;
          }
        },
      });
      if (!acquired) {
        // All pool slots are currently occupied by visible panes: stay on DOM cleanly without
        // thrashing, and subscribe for automatic WebGL promotion once a slot frees or hides.
        webglAttachPendingRef.current = false;
        syncWin32WebglGlyphRescaling(false);
        scheduleFitRef.current?.();
        if (!cancelled) {
          unsubscribeSlotAvailable = webglContextPool.onSlotAvailable(() => {
            if (
              cancelled ||
              termRef.current !== term ||
              webglAddonRef.current ||
              !effectivelyVisibleRef.current ||
              wsClient.isPtyStreamingPaused() ||
              !webglContextPool.hasEvictableOrFreeSlot()
            ) {
              return;
            }
            unsubscribeSlotAvailable?.();
            unsubscribeSlotAvailable = null;
            setWebglRetryNonce((prev) => prev + 1);
          });
        }
        return;
      }

      try {
        const addon = new WebglAddon();
        attachedAddon = addon;
        addon.onRemoveTextureAtlasCanvas?.(() => {
          if (webglAddonRef.current !== addon || termRef.current !== term) return;
          if (!effectivelyVisibleRef.current) {
            sharedAtlasInvalidatedRef.current = true;
          }
        });
        addon.onContextLoss(() => {
          if (webglAddonRef.current !== addon) return;
          webglContextPool.release(paneId, evictFromPool);
          if (webglEvictRef.current === evictFromPool) {
            webglEvictRef.current = null;
          }
          webglAddonRef.current = null;
          webglAttachPendingRef.current = false;
          webglChangedSinceHideRef.current = true;
          sharedAtlasInvalidatedRef.current = false;
          syncWin32WebglGlyphRescaling(false);
          try {
            addon.dispose();
          } catch {
            // ignore
          }
          scheduleFitRef.current?.();
        });
        term.loadAddon(addon);
        webglAddonRef.current = addon;
        webglEvictRef.current = evictFromPool;
        webglAttachPendingRef.current = false;
        webglChangedSinceHideRef.current = true;
        sharedAtlasInvalidatedRef.current = false;
        syncWin32WebglGlyphRescaling(true);
        scheduleFitRef.current?.();
      } catch {
        // Silent DOM/Canvas fallback (critical for headless Chromium or GPU-less environments)
        webglContextPool.release(paneId, evictFromPool);
        if (webglEvictRef.current === evictFromPool) {
          webglEvictRef.current = null;
        }
        webglUnsupportedRef.current = true;
        webglAddonRef.current = null;
        webglAttachPendingRef.current = false;
        syncWin32WebglGlyphRescaling(false);
        scheduleFitRef.current?.();
      }
    });

    return () => {
      cancelled = true;
      webglAttachPendingRef.current = false;
      window.cancelAnimationFrame(rafId);
      unsubscribeSlotAvailable?.();
      unsubscribeSlotAvailable = null;
    };
  }, [
    paneId,
    isPaneVisible,
    isDocumentVisible,
    effectivelyVisible,
    isStreamingPaused,
    terminalRenderer,
    devicePixelRatio,
    webglRetryNonce,
  ]);

  const refreshSearchDecorations = useEffectEvent((term: Terminal) => {
    const addon = searchAddonRef.current;
    if (!searchOpen || !searchQuery || !addon) return;
    const viewportY = term.buffer.active.viewportY;
    // The addon caches highlights by query. Clearing them makes the next search
    // repaint every match and start at the current selection instead of advancing.
    addon.clearDecorations();
    runSearch('next', searchQuery, caseSensitive, true);
    if (term.buffer.active.viewportY !== viewportY) term.scrollToLine(viewportY);
  });

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const preset = getThemePreset(themePreset);
    if (term.options.theme !== preset.xtermTheme) {
      term.options.theme = preset.xtermTheme;
    }
    const { fontWeight, fontWeightBold } = resolveTerminalFontWeights(
      detectRendererPlatform(),
      preset.appearance,
      terminalFontWeight,
    );
    if (term.options.fontWeight !== fontWeight || term.options.fontWeightBold !== fontWeightBold) {
      term.options.fontWeight = fontWeight;
      term.options.fontWeightBold = fontWeightBold;
      sharedAtlasInvalidatedRef.current = false;
      clearTerminalTextureAtlas(term, paneId);
      if (term.rows > 0) {
        term.refresh(0, term.rows - 1);
      }
    }
    syncTerminalDisplayFacts(term, themePreset);
  }, [paneId, themePreset, terminalFontWeight]);

  useEffect(() => {
    const term = termRef.current;
    if (term && searchOpen) refreshSearchDecorations(term);
  }, [searchOpen, themePreset]);

  // Reactively apply terminalFontSize zoom without recreating PTY terminal
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (term.options.fontSize !== terminalFontSize) {
      term.options.fontSize = terminalFontSize;
      sharedAtlasInvalidatedRef.current = false;
      clearTerminalTextureAtlas(term, paneId);
      syncTerminalDisplayFacts(term, useAppStore.getState().themePreset);
      if (effectivelyVisibleRef.current) {
        scheduleFitRef.current?.();
      } else {
        scheduleOffscreenPrefitRef.current?.();
      }
    }
  }, [paneId, terminalFontSize]);

  // Reactively apply terminalLineHeight without recreating PTY terminal
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (term.options.lineHeight !== terminalLineHeight) {
      term.options.lineHeight = terminalLineHeight;
      sharedAtlasInvalidatedRef.current = false;
      clearTerminalTextureAtlas(term, paneId);
      syncTerminalDisplayFacts(term, useAppStore.getState().themePreset);
      if (effectivelyVisibleRef.current) {
        scheduleFitRef.current?.();
        if (term.rows > 0) {
          term.refresh(0, term.rows - 1);
        }
      } else {
        scheduleOffscreenPrefitRef.current?.();
      }
    }
  }, [paneId, terminalLineHeight]);

  // Reactively apply terminal minimumContrastRatio without recreating PTY terminal
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (term.options.minimumContrastRatio !== terminalMinContrast) {
      term.options.minimumContrastRatio = terminalMinContrast;
      sharedAtlasInvalidatedRef.current = false;
      clearTerminalTextureAtlas(term, paneId);
      if (term.rows > 0) {
        term.refresh(0, term.rows - 1);
      }
    }
  }, [paneId, terminalMinContrast]);

  // Reactively apply terminalFontFamily changes without recreating PTY terminal
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const platform = detectRendererPlatform();
    const nextFontCss = buildTerminalFontFamilyCss(terminalFontFamily, platform);
    resolvedTerminalFontCssRef.current = nextFontCss;
    if (term.options.fontFamily?.trim() === nextFontCss) return;

    term.options.fontFamily = nextFontCss;
    sharedAtlasInvalidatedRef.current = false;
    clearTerminalTextureAtlas(term, paneId);
    fitWithFreshMetricsRef.current?.();
    if (term.rows > 0) {
      term.refresh(0, term.rows - 1);
    }

    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    if (typeof fonts?.load !== 'function') return;

    let cancelled = false;
    const state = useAppStore.getState();
    const appearance = getThemePreset(state.themePreset).appearance;
    const { fontWeight } = resolveTerminalFontWeights(
      platform,
      appearance,
      state.terminalFontWeight ?? DEFAULT_TERMINAL_FONT_WEIGHT,
    );
    const descriptor = resolveTerminalFontLoadDescriptor(
      terminalFontFamily,
      state.terminalFontSize ?? DEFAULT_TERMINAL_FONT_SIZE,
      fontWeight,
    );
    void Promise.resolve(fonts.load(descriptor))
      .then(() => {
        if (cancelled) return;
        const activeTerm = termRef.current;
        if (!activeTerm || resolvedTerminalFontCssRef.current !== nextFontCss) return;
        sharedAtlasInvalidatedRef.current = false;
        clearTerminalTextureAtlas(activeTerm, paneId);
        fitWithFreshMetricsRef.current?.();
        if (activeTerm.rows > 0) {
          activeTerm.refresh(0, activeTerm.rows - 1);
        }
      })
      .catch(() => {
        // ignore font loading errors for missing/custom faces; fallback stack renders smoothly
      });

    return () => {
      cancelled = true;
    };
  }, [terminalFontFamily]);

  // Let visibility changes and committed split layouts reach the DOM before measuring.
  useEffect(() => {
    if (effectivelyVisible && !isLayoutDragging) {
      scheduleFitRef.current?.(true);
    } else if (!effectivelyVisible && !isLayoutDragging && offscreenPrefitDirtyRef.current) {
      scheduleOffscreenPrefitRef.current?.();
    }
  }, [effectivelyVisible, layoutKey, isLayoutDragging]);

  useEffect(() => {
    const previous = previousPaneRef.current;
    previousPaneRef.current = { pid: panePid, status: paneStatus, running: paneRunning };
    if (!previous) return;
    const isProcessRestart =
      (previous.pid !== null && panePid !== null && panePid !== previous.pid) ||
      (previous.status === 'exited' && paneRunning);
    if (isProcessRestart) {
      lastSizeRef.current = null;
      savedScrollRef.current = null;
      clearPersistedTerminalScrollCache(paneId);
      wsClient.resyncPane(paneId);
      scheduleFitRef.current?.();
      return;
    }
    if ((panePid !== null && panePid !== previous.pid) || (paneRunning && !previous.running)) {
      lastSizeRef.current = null;
      scheduleFitRef.current?.();
    }
  }, [paneId, panePid, paneStatus, paneRunning]);

  // Align the overflow scroll container to the bottom row right after React toggles overflow-auto.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    if (gridOverflows) {
      const term = termRef.current;
      const xtermAtBottom =
        !term || term.buffer.active.baseY === 0 || term.buffer.active.viewportY >= term.buffer.active.baseY;
      if (outerPinnedToBottomRef.current && xtermAtBottom) {
        const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
        if (container.scrollTop !== maxScrollTop) {
          container.scrollTop = maxScrollTop;
        }
      }
    } else {
      outerPinnedToBottomRef.current = true;
      if (container.scrollTop !== 0) container.scrollTop = 0;
      if (container.scrollLeft !== 0) container.scrollLeft = 0;
    }
  }, [gridOverflows]);

  // Claim ownership when a user commits a split divider resize (pointerup or double-click reset).
  useEffect(() => {
    const prev = prevCommittedResizeRef.current;
    const committed = prev.paneId === paneId && committedResizeSeq > prev.seq;
    prevCommittedResizeRef.current = { paneId, seq: committedResizeSeq };
    if (
      committed &&
      effectivelyVisibleRef.current &&
      hasSubscribedRef.current &&
      !isLayoutDraggingRef.current
    ) {
      pendingClaimRef.current = true;
      scheduleFitRef.current?.(true);
    }
  }, [paneId, committedResizeSeq]);

  // Claim ownership when the user explicitly clicks the Fit control in the pane header.
  useEffect(() => {
    const prev = prevFitClaimRef.current;
    const requested = prev.paneId === paneId && fitClaimRequestSeq > prev.seq;
    prevFitClaimRef.current = { paneId, seq: fitClaimRequestSeq };
    if (requested && effectivelyVisibleRef.current) {
      pendingClaimRef.current = true;
      safeFocusTerminal();
      scheduleFitRef.current?.();
    }
  }, [paneId, fitClaimRequestSeq, safeFocusTerminal]);

  // Focus on explicit pane focus actions (focusPane / jumpToPane / toggleMaximizePane),
  // and ONLY claim PTY resize ownership when the action genuinely alters pane layout geometry.
  useEffect(() => {
    const currentSeq = explicitPaneFocus?.seq ?? 0;
    const prev = prevExplicitFocusSeqRef.current;
    const triggered =
      prev.paneId === paneId &&
      explicitPaneFocus !== null &&
      explicitPaneFocus.paneId === paneId &&
      currentSeq > prev.seq;
    prevExplicitFocusSeqRef.current = { paneId, seq: currentSeq };
    if (triggered && isPaneVisible && !searchOpen) {
      safeFocusTerminal();
    }
    if (
      triggered &&
      Boolean(explicitPaneFocus?.claimResize) &&
      hasSubscribedRef.current &&
      effectivelyVisibleRef.current &&
      !isLayoutDraggingRef.current
    ) {
      pendingClaimRef.current = true;
      scheduleFitRef.current?.(true);
    }
  }, [paneId, explicitPaneFocus, isPaneVisible, searchOpen, safeFocusTerminal]);

  // Passive focus when terminal receives focus without triggering extra layout/resize measurements.
  useEffect(() => {
    if (isFocused && isPaneVisible && termRef.current && !searchOpen) {
      safeFocusTerminal();
    }
  }, [isFocused, isPaneVisible, searchOpen, safeFocusTerminal]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const handleNativePasteCapture = (e: ClipboardEvent) => {
      if (typeof window === 'undefined') {
        return;
      }
      const hasFileOrImage = hasClipboardFileOrImage(e.clipboardData);
      const plainText = e.clipboardData?.getData ? e.clipboardData.getData('text/plain') : '';
      if (!hasFileOrImage && plainText.length > 0) {
        // Plain-text paste: pass straight through to xterm untouched.
        return;
      }
      if (!hasFileOrImage && !window.twentyFourHours?.readClipboardAttachments) {
        // Web mode with no file/image clipboard payload: let xterm handle paste natively.
        return;
      }
      if (hasFileOrImage) {
        // Prevent xterm's native helper-textarea paste listener from running before IPC/upload completes.
        e.preventDefault();
        e.stopPropagation();
      }
      const targetPaneId = paneId;
      void readNativeAttachmentsOnPaste(e).then((attachments) => {
        if (attachments.length > 0) {
          injectAttachmentPathsEvent(
            attachments.map((item) => item.path),
            targetPaneId,
          );
        }
      });
    };

    container.addEventListener('paste', handleNativePasteCapture, { capture: true });
    return () => {
      container.removeEventListener('paste', handleNativePasteCapture, { capture: true });
    };
  }, [paneId]);

  const handleTerminalDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!isFileDragEvent(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsFileDragOver(true);
  }, []);

  const handleTerminalDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!isFileDragEvent(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
    setIsFileDragOver(true);
  }, []);

  const handleTerminalDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!isFileDragEvent(e.dataTransfer)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsFileDragOver(false);
    }
  }, []);

  const handleTerminalDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (!isFileDragEvent(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = 0;
      setIsFileDragOver(false);
      const targetPaneId = paneId;
      void inspectDroppedNativeAttachments(e.dataTransfer).then((attachments) => {
        if (attachments.length > 0) {
          injectAttachmentPaths(
            attachments.map((item) => item.path),
            targetPaneId,
          );
        }
      });
    },
    [injectAttachmentPaths, paneId],
  );

  const matchLabel = !searchQuery
    ? ''
    : searchMatch.count > 0 && searchMatch.index >= 0
      ? `${searchMatch.index + 1}/${searchMatch.count}`
      : '0/0';

  return (
    <div
      className="@container/terminal relative h-full w-full overflow-hidden bg-[var(--bg-terminal)]"
      onDragEnter={handleTerminalDragEnter}
      onDragOver={handleTerminalDragOver}
      onDragLeave={handleTerminalDragLeave}
      onDrop={handleTerminalDrop}
    >
      <div
        ref={containerRef}
        data-testid={`terminal-pane-${paneId}`}
        data-grid-overflow={gridOverflows ? 'true' : undefined}
        data-replaying={isReplaying ? 'true' : undefined}
        onMouseDown={() => {
          if (isPaneVisible && !isFocused) onFocus();
        }}
        onFocus={() => {
          if (isPaneVisible && !isFocused) onFocus();
        }}
        style={{ fontSize: terminalFontSize }}
        className={`h-full w-full bg-[var(--bg-terminal)] ${
          gridOverflows ? 'overflow-auto' : 'overflow-hidden'
        } ${isReplaying ? 'opacity-0' : ''}`.trim()}
      />

      {/* Lightweight file drag-and-drop overlay */}
      {isFileDragOver && (
        <div
          data-testid="terminal-drop-overlay"
          aria-live="polite"
          className="pointer-events-none absolute inset-1.5 z-20 flex items-center justify-center rounded-md border border-dashed border-[var(--accent)] bg-[var(--bg-app)]/80 backdrop-blur-[1px]"
        >
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--accent-border)] bg-[var(--bg-surface)]/95 px-3 py-1 text-xs font-medium text-[var(--accent-fg)] shadow-sm">
            <FileUp className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{t('panes.terminal.dropHint')}</span>
          </span>
        </div>
      )}

      {/* Floating Search Overlay (Cmd/Ctrl+F) */}
      {searchOpen && (
        <div
          data-testid="terminal-search-bar"
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || isImeComposingEvent(event.nativeEvent)) return;
            event.preventDefault();
            event.stopPropagation();
            closeSearch();
          }}
          className="absolute top-2 right-2 z-20 flex max-h-[calc(100%-1rem)] w-max max-w-[calc(100%-1rem)] flex-wrap items-center gap-1 overflow-y-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-2 py-1 shadow-lg backdrop-blur-xs @max-[9rem]/terminal:inset-x-0.5 @max-[9rem]/terminal:w-auto @max-[9rem]/terminal:max-w-none @max-[9rem]/terminal:px-0.5"
        >
          <div className="flex min-w-[min(5rem,100%)] flex-1 basis-28 items-center sm:basis-36 @max-[9rem]/terminal:basis-full">
            <input
              ref={searchInputRef}
              type="text"
              data-testid="terminal-search-input"
              value={searchQuery}
              onChange={(e) => {
                const next = e.target.value;
                setSearchQuery(next);
                runSearch('next', next, caseSensitive, true);
              }}
              onKeyDown={(e) => {
                if (isImeComposingEvent(e.nativeEvent)) return;
                const searchMod = isMacPlatform() ? e.metaKey && !e.ctrlKey : e.ctrlKey || e.metaKey;
                if (searchMod && !e.altKey && e.key.toLowerCase() === 'f') {
                  e.preventDefault();
                  searchInputRef.current?.select();
                  return;
                }
                if (e.key === 'Enter') {
                  e.preventDefault();
                  runSearch(e.shiftKey ? 'prev' : 'next');
                }
              }}
              placeholder={t('panes.terminal.searchPlaceholder')}
              aria-label={t('panes.terminal.searchPlaceholder')}
              className="min-w-0 flex-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-fg)] focus:outline-none @max-[9rem]/terminal:px-1"
            />
          </div>

          <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-0.5">
            {matchLabel && (
              <span
                data-testid="terminal-search-count"
                title={t('panes.terminal.matchCountTitle', { label: matchLabel })}
                className="font-mono-code tabular-nums max-w-full shrink-0 truncate px-1 text-[0.625rem] text-[var(--text-muted)] @max-[9rem]/terminal:px-0.5"
              >
                {matchLabel}
              </span>
            )}
            <button
              type="button"
              data-testid="terminal-search-case"
              aria-pressed={caseSensitive}
              onClick={() => {
                const nextCase = !caseSensitive;
                setCaseSensitive(nextCase);
                if (searchQuery) {
                  // The addon caches decorated matches by query text.
                  searchAddonRef.current?.clearDecorations();
                  runSearch('next', searchQuery, nextCase, false);
                }
              }}
              className={`font-mono-code shrink-0 rounded px-1.5 py-0.5 text-[0.625rem] font-semibold transition ${
                caseSensitive
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-fg)] ring-1 ring-[var(--accent-border)]'
                  : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              }`}
              title={t('panes.terminal.caseSensitiveTitle')}
            >
              Aa
            </button>

            <button
              type="button"
              data-testid="terminal-search-prev"
              disabled={!searchQuery}
              onClick={() => runSearch('prev')}
              className="shrink-0 rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
              title={t('panes.terminal.prevMatchTitle')}
            >
              <ChevronUp className="size-3.5 shrink-0" />
            </button>

            <button
              type="button"
              data-testid="terminal-search-next"
              disabled={!searchQuery}
              onClick={() => runSearch('next')}
              className="shrink-0 rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
              title={t('panes.terminal.nextMatchTitle')}
            >
              <ChevronDown className="size-3.5 shrink-0" />
            </button>

            <button
              type="button"
              data-testid="terminal-search-close"
              onClick={closeSearch}
              className="shrink-0 rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title={t('panes.terminal.closeSearchTitle')}
            >
              <X className="size-3.5 shrink-0" />
            </button>
          </div>
        </div>
      )}

      {/* Jump to Bottom Floating Pill */}
      {scrolledUp && (
        <button
          type="button"
          data-testid="terminal-jump-bottom"
          onClick={(e) => {
            e.stopPropagation();
            termRef.current?.scrollToBottom();
            outerPinnedToBottomRef.current = true;
            const container = containerRef.current;
            if (container && gridOverflowsRef.current) {
              const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
              if (container.scrollTop !== maxScrollTop) {
                container.scrollTop = maxScrollTop;
              }
            }
            const term = termRef.current;
            const knownPid =
              (panePidRef.current.paneId === paneId ? panePidRef.current.pid : null) ??
              savedScrollRef.current?.pid ??
              persistedPaneScrollCache.get(paneId)?.pid ??
              null;
            const bottomSaved: SavedTerminalScrollState = {
              pid: knownPid,
              cols: term?.cols ?? 80,
              atBottom: true,
              viewportY: term?.buffer.active.baseY ?? 0,
              baseY: term?.buffer.active.baseY ?? 0,
              anchorOffset: 0,
              anchorLines: [],
              outerScrollTop: container?.scrollTop ?? 0,
              outerScrollLeft: container?.scrollLeft ?? 0,
              outerAtBottom: true,
            };
            savedScrollRef.current = bottomSaved;
            setPersistedPaneScroll(paneId, bottomSaved);
            setScrolledUp(false);
            safeFocusTerminal();
          }}
          className="absolute bottom-3 right-3 z-10 inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-2.5 py-1 text-[0.6875rem] font-medium text-[var(--text-primary)] shadow-md backdrop-blur-xs transition hover:border-[var(--accent-border)] hover:bg-[var(--bg-elevated)] hover:text-[var(--accent-fg)]"
          title={t('panes.terminal.jumpBottomTitle')}
        >
          <ArrowDown className="h-3 w-3 text-[var(--accent-fg)]" />
          <span>{t('panes.terminal.jumpBottom')}</span>
        </button>
      )}
    </div>
  );
}
