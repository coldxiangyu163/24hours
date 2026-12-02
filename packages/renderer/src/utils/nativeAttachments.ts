import type { TaskAttachment } from '@24hours/shared';
import type { AttachmentThumbnailResult } from '../vite-env';
import { detectRendererPlatform, type RendererPlatform } from './platform';

export const MAX_CLIENT_ATTACHMENTS = 32;

const SAFE_POSIX_BARE_PATH_RE = /^[A-Za-z0-9_./:@%+=,-]+$/;
const SAFE_WINDOWS_BARE_PATH_RE = /^[A-Za-z0-9_.:\\/+-]+$/;
const WINDOWS_DOUBLE_QUOTE_UNSAFE_RE = /["$`%!]|\\$/;
const ASCII_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g;

/**
 * Escapes a single local filesystem path for safe injection into an interactive
 * terminal PTY without executing shell metacharacters or submitting control bytes.
 *
 * - Strips all ASCII control characters (`\x00-\x1f`, `\x7f`) so dropped/pasted paths can
 *   never write `\x03`, `\x1b`, `\r`, `\n`, or NUL bytes directly to the PTY.
 * - POSIX (`linux`/`darwin`): leaves strictly safe bare paths unquoted; wraps all other
 *   paths in POSIX single quotes (`'...'` with `'` -> `'\''`), neutralizing spaces, quotes,
 *   `$()`, backticks, globs, pipes, semicolons, and variable expansion.
 * - Windows (`win32`): leaves strictly safe bare paths (excluding `,` and `@`) unquoted;
 *   uses double quotes (`"..."`) for ordinary paths with spaces/punctuation so both `cmd.exe`
 *   and PowerShell treat them as a single argument; falls back to PowerShell literal single
 *   quotes (`'...'` with `'` -> `''`) whenever the path contains `"`, `$`, `` ` ``, `%`, `!`,
 *   or ends with `\`.
 */
export function escapePathForTerminalShell(
  rawPath: string,
  platform?: RendererPlatform,
): string {
  const sanitized = rawPath.replace(ASCII_CONTROL_CHARS_RE, '');
  if (!sanitized) return '';

  const targetPlatform = platform ?? detectRendererPlatform();
  if (targetPlatform === 'win32') {
    if (!sanitized.startsWith('-') && SAFE_WINDOWS_BARE_PATH_RE.test(sanitized)) {
      return sanitized;
    }
    if (!WINDOWS_DOUBLE_QUOTE_UNSAFE_RE.test(sanitized)) {
      return `"${sanitized}"`;
    }
    return `'${sanitized.replace(/'/g, "''")}'`;
  }

  if (!sanitized.startsWith('-') && SAFE_POSIX_BARE_PATH_RE.test(sanitized)) {
    return sanitized;
  }
  return `'${sanitized.replace(/'/g, "'\\''")}'`;
}

/**
 * Formats one or more local paths into a single space-separated terminal input payload.
 * Strictly preserves local paths only and NEVER appends `\r` or `\n`.
 */
export function formatTerminalPathPayload(
  paths: readonly string[],
  platform?: RendererPlatform,
): string {
  return paths
    .map((p) => escapePathForTerminalShell(p, platform))
    .filter((p) => p.length > 0)
    .join(' ');
}

/**
 * Checks whether a paste event carries file or image items (as opposed to plain text).
 */
export function hasClipboardFileOrImage(data: ClipboardEventLike['clipboardData']): boolean {
  if (!data) return false;
  const items = data.items ? Array.from(data.items) : [];
  const files = data.files ? Array.from(data.files) : [];
  return (
    files.length > 0 ||
    items.some((item) => item.kind === 'file' || item.type.startsWith('image/'))
  );
}

/**
 * Reads clipboard image/file attachments directly via Electron native IPC
 * (used by non-macOS `Ctrl+Shift+V` terminal paste when clipboard holds screenshots or files).
 * Returns `[]` for plain text or when Electron bridge is unavailable.
 */
export async function readNativeClipboardAttachmentsDirect(): Promise<TaskAttachment[]> {
  const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
  if (!bridge?.readClipboardAttachments) return [];
  try {
    return await bridge.readClipboardAttachments();
  } catch {
    return [];
  }
}

const THUMBNAIL_CACHE_LIMIT = 200;
const thumbnailCache = new Map<string, AttachmentThumbnailResult>();

export function mergeAttachments(
  current: readonly TaskAttachment[],
  incoming: readonly TaskAttachment[],
): TaskAttachment[] {
  if (incoming.length === 0) return [...current];
  const seen = new Set(current.map((item) => item.path));
  const merged = [...current];
  for (const item of incoming) {
    if (!item.path || seen.has(item.path)) continue;
    if (merged.length >= MAX_CLIENT_ATTACHMENTS) break;
    seen.add(item.path);
    merged.push(item);
  }
  return merged;
}

export function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

export async function pickNativeAttachments(defaultPath?: string): Promise<TaskAttachment[]> {
  const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
  if (!bridge?.pickAttachments) return [];
  try {
    return await bridge.pickAttachments(defaultPath ? { defaultPath } : undefined);
  } catch {
    return [];
  }
}

export interface ClipboardEventLike {
  clipboardData?: {
    items?: ArrayLike<{ kind: string; type: string }> | null;
    files?: ArrayLike<File> | null;
    getData?: (format: string) => string;
  } | null;
  preventDefault: () => void;
}

/**
 * Handles paste events in text inputs/textareas natively:
 * - Plain text pastes pass through untouched with zero delay.
 * - Images or copied files in the OS clipboard are captured via Electron native IPC
 *   (clipboard bitmaps are written to `<dataDir>/clipboard/`; copied local files are zero-copy).
 */
export async function readNativeAttachmentsOnPaste(
  e: ClipboardEventLike,
): Promise<TaskAttachment[]> {
  const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
  if (!bridge?.readClipboardAttachments) return [];

  const data = e.clipboardData;
  const items = data?.items ? Array.from(data.items) : [];
  const files = data?.files ? Array.from(data.files) : [];

  const hasFileOrImage =
    files.length > 0 ||
    items.some((item) => item.kind === 'file' || item.type.startsWith('image/'));
  const plainText = data?.getData ? data.getData('text/plain') : '';
  const hasPlainText = Boolean(plainText && plainText.length > 0);

  // Regular text paste: never touch or delay
  if (!hasFileOrImage && hasPlainText) {
    return [];
  }

  // Synchronously prevent default before awaiting IPC when clipboard holds file/image payload
  if (hasFileOrImage) {
    e.preventDefault();
  }

  try {
    return await bridge.readClipboardAttachments();
  } catch {
    return [];
  }
}

export interface FileDropDataTransferLike {
  files?: ArrayLike<File> | null;
  types?: ArrayLike<string> | null;
}

export function isFileDragEvent(dataTransfer: FileDropDataTransferLike | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.files && dataTransfer.files.length > 0) return true;
  if (dataTransfer.types) {
    return Array.from(dataTransfer.types).includes('Files');
  }
  return false;
}

/**
 * Extracts real local absolute paths from dropped files using Electron's `webUtils.getPathForFile`
 * (zero HTTP upload, zero file copying).
 */
export async function inspectDroppedNativeAttachments(
  dataTransfer: FileDropDataTransferLike | null | undefined,
): Promise<TaskAttachment[]> {
  const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
  if (!bridge?.inspectAttachmentPaths || !dataTransfer?.files || dataTransfer.files.length === 0) {
    return [];
  }

  const paths: string[] = [];
  for (const file of Array.from(dataTransfer.files)) {
    const resolved = bridge.getPathForFile?.(file) || '';
    if (resolved.trim().length > 0) {
      paths.push(resolved.trim());
    }
  }

  if (paths.length === 0) return [];
  try {
    return await bridge.inspectAttachmentPaths(paths);
  } catch {
    return [];
  }
}

export async function getCachedAttachmentThumbnail(
  filePath: string,
): Promise<AttachmentThumbnailResult> {
  const cached = thumbnailCache.get(filePath);
  if (cached) return cached;

  const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
  if (!bridge?.getAttachmentThumbnail) {
    return { exists: true, dataUrl: null };
  }

  try {
    const result = await bridge.getAttachmentThumbnail(filePath);
    if (thumbnailCache.size >= THUMBNAIL_CACHE_LIMIT) {
      const oldestKey = thumbnailCache.keys().next().value;
      if (oldestKey !== undefined) {
        thumbnailCache.delete(oldestKey);
      }
    }
    thumbnailCache.set(filePath, result);
    return result;
  } catch {
    return { exists: false, dataUrl: null };
  }
}

export function clearAttachmentThumbnailCache(): void {
  thumbnailCache.clear();
}

export async function openNativeAttachment(
  filePath: string,
  options?: { revealInFolder?: boolean },
): Promise<{ ok: boolean; error?: string }> {
  const bridge = typeof window !== 'undefined' ? window.twentyFourHours : undefined;
  if (!bridge?.openAttachmentPath) {
    return { ok: false, error: 'Desktop bridge unavailable.' };
  }
  try {
    return await bridge.openAttachmentPath(filePath, options);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
