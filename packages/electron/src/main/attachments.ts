import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clipboard, nativeImage, shell } from 'electron';
import {
  MAX_ATTACHMENT_UPLOAD_BYTES,
  type TaskAttachment,
  type TaskAttachmentKind,
  type TaskAttachmentSource,
} from '@24hours/shared';
import type { AttachmentThumbnailResult, ReadAttachmentBytesResult } from '../shared/ipc.js';

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

const FILE_MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.py': 'text/x-python',
  '.rs': 'text/x-rust',
  '.go': 'text/x-go',
  '.sh': 'text/x-shellscript',
  '.sql': 'application/sql',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
};

const MAX_SVG_THUMBNAIL_BYTES = 512 * 1024;
const DEFAULT_THUMBNAIL_WIDTH = 240;

function newAttachmentId(): string {
  return `att_${randomBytes(6).toString('hex')}`;
}

export function classifyAttachmentFile(filePath: string): {
  kind: TaskAttachmentKind;
  mimeType?: string;
} {
  const ext = extname(filePath).toLowerCase();
  if (ext in IMAGE_MIME_BY_EXT) {
    return { kind: 'image', mimeType: IMAGE_MIME_BY_EXT[ext] };
  }
  return { kind: 'file', mimeType: FILE_MIME_BY_EXT[ext] };
}

/**
 * Inspects candidate local paths on disk and builds zero-copy `TaskAttachment` references.
 * Non-existent paths, directories, and duplicates are safely filtered out.
 */
export function inspectLocalPaths(
  paths: readonly string[],
  source: TaskAttachmentSource = 'local',
): TaskAttachment[] {
  const seen = new Set<string>();
  const results: TaskAttachment[] = [];

  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    const absPath = resolve(trimmed);
    if (seen.has(absPath)) continue;

    try {
      if (!existsSync(absPath)) continue;
      const stats = statSync(absPath);
      if (!stats.isFile()) continue;

      seen.add(absPath);
      const { kind, mimeType } = classifyAttachmentFile(absPath);
      results.push({
        id: newAttachmentId(),
        path: absPath,
        name: basename(absPath) || absPath,
        kind,
        ...(mimeType ? { mimeType } : {}),
        sizeBytes: stats.size,
        source,
      });
    } catch {
      // Skip unreadable or invalid local paths safely
    }
  }

  return results;
}

/**
 * Parses `file://` URI lists (Linux `text/uri-list` / `x-special/gnome-copied-files`,
 * macOS `public.file-url`) and macOS plist `<string>` paths into local filesystem paths.
 */
export function parseClipboardFilePaths(raw: string): string[] {
  if (!raw || typeof raw !== 'string') return [];
  const results: string[] = [];
  const seen = new Set<string>();

  const pushPath = (candidate: string) => {
    const cleaned = candidate.trim();
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    results.push(cleaned);
  };

  // macOS NSFilenamesPboardType XML plist
  if (raw.includes('<plist') && raw.includes('<string>')) {
    const matches = raw.matchAll(/<string>([^<]+)<\/string>/g);
    for (const m of matches) {
      const val = m[1]?.trim();
      if (val) pushPath(val);
    }
    return results;
  }

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line === 'copy' || line === 'cut') continue;
    if (line.startsWith('file://')) {
      try {
        pushPath(fileURLToPath(line));
      } catch {
        // Ignore malformed file URI
      }
    }
  }

  return results;
}

const CLIPBOARD_IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
};

const FILE_URI_FORMAT_HINTS = [
  'text/uri-list',
  'x-special/gnome-copied-files',
  'nsfilenamespboardtype',
  'public.file-url',
];

function isFileUriClipboardType(mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  return FILE_URI_FORMAT_HINTS.some((hint) => lower.includes(hint));
}

function isWindowsFileNameType(mimeType: string): boolean {
  return mimeType.toLowerCase().includes('filenamew');
}

/**
 * Reads copied local file paths from Electron 45's async `clipboard.read()` items
 * when the user copied files from a native file manager (zero-copy).
 */
async function extractCopiedFilesFromItems(
  items: readonly Electron.ClipboardItem[],
): Promise<TaskAttachment[]> {
  const candidatePaths: string[] = [];

  for (const item of items) {
    for (const type of item.types ?? []) {
      try {
        if (isFileUriClipboardType(type)) {
          const blob = await item.getType(type);
          if (blob && typeof (blob as Blob).text === 'function') {
            const text = await (blob as Blob).text();
            candidatePaths.push(...parseClipboardFilePaths(text));
          }
        } else if (process.platform === 'win32' && isWindowsFileNameType(type)) {
          const blob = await item.getType(type);
          if (blob && typeof (blob as Blob).arrayBuffer === 'function') {
            const buf = Buffer.from(await (blob as Blob).arrayBuffer());
            const rawWin = buf.toString('utf16le').replace(/\0+$/, '').trim();
            if (rawWin) candidatePaths.push(rawWin);
          }
        }
      } catch {
        // Ignore unsupported/unreadable clipboard flavor
      }
    }
  }

  if (candidatePaths.length === 0) return [];
  return inspectLocalPaths(candidatePaths, 'local');
}

function formatClipboardTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

/**
 * Persists an image buffer from the system clipboard into `<dataDir>/clipboard/`
 * and returns a local `TaskAttachment` pointing to the saved file.
 */
export function saveClipboardImageBuffer(
  imageBuffer: Buffer,
  dataDir: string,
  mimeType: string = 'image/png',
  now: Date = new Date(),
): TaskAttachment {
  const clipboardDir = join(resolve(dataDir), 'clipboard');
  mkdirSync(clipboardDir, { recursive: true });

  const normalizedMime = mimeType.toLowerCase();
  const ext = CLIPBOARD_IMAGE_EXT_BY_MIME[normalizedMime] ?? '.png';
  const stamp = formatClipboardTimestamp(now);
  const shortId = randomBytes(3).toString('hex');
  const filename = `clip-${stamp}-${shortId}${ext}`;
  const targetPath = join(clipboardDir, filename);

  writeFileSync(targetPath, imageBuffer, { mode: 0o600 });

  return {
    id: newAttachmentId(),
    path: targetPath,
    name: filename,
    kind: 'image',
    mimeType: ext === '.png' ? 'image/png' : normalizedMime,
    sizeBytes: imageBuffer.length,
    source: 'clipboard',
  };
}

/**
 * Reads attachments from the native OS clipboard via Electron 45's async `clipboard.read()`:
 * 1) Copied local files from file manager -> zero-copy local path references
 * 2) In-memory bitmap/screenshot -> saved directly to `<dataDir>/clipboard/clip-*`
 * 3) Plain text only -> returns `[]` so normal text paste proceeds untouched
 */
export async function readClipboardAttachments(dataDir: string): Promise<TaskAttachment[]> {
  try {
    const items = await clipboard.read();
    if (!Array.isArray(items) || items.length === 0) {
      return [];
    }

    const copiedFiles = await extractCopiedFilesFromItems(items);
    if (copiedFiles.length > 0) {
      return copiedFiles;
    }

    const savedImages: TaskAttachment[] = [];
    for (const item of items) {
      const types = item.types ?? [];
      const preferredMime =
        types.find((t) => t.toLowerCase() === 'image/png') ??
        types.find((t) => t.toLowerCase() in CLIPBOARD_IMAGE_EXT_BY_MIME);
      if (!preferredMime) continue;

      try {
        const blob = await item.getType(preferredMime);
        if (!blob || typeof (blob as Blob).arrayBuffer !== 'function') continue;
        const buf = Buffer.from(await (blob as Blob).arrayBuffer());
        if (buf.length === 0) continue;
        savedImages.push(saveClipboardImageBuffer(buf, dataDir, preferredMime));
      } catch {
        // Ignore unreadable image flavor
      }
    }

    return savedImages;
  } catch {
    return [];
  }
}

/**
 * Generates a lightweight data URL thumbnail for a local image path via Electron `nativeImage`.
 * Never uses HTTP streaming or browser file:// fetches.
 */
export function getLocalAttachmentThumbnail(
  filePath: string,
  maxWidth: number = DEFAULT_THUMBNAIL_WIDTH,
): AttachmentThumbnailResult {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { exists: false, dataUrl: null };
  }

  const absPath = resolve(filePath.trim());
  try {
    if (!existsSync(absPath)) {
      return { exists: false, dataUrl: null };
    }
    const stats = statSync(absPath);
    if (!stats.isFile()) {
      return { exists: false, dataUrl: null };
    }

    const { kind, mimeType } = classifyAttachmentFile(absPath);
    if (kind !== 'image') {
      return { exists: true, dataUrl: null };
    }

    if (mimeType === 'image/svg+xml') {
      if (stats.size > MAX_SVG_THUMBNAIL_BYTES) {
        return { exists: true, dataUrl: null };
      }
      const raw = readFileSync(absPath);
      return {
        exists: true,
        dataUrl: `data:image/svg+xml;base64,${raw.toString('base64')}`,
      };
    }

    const img = nativeImage.createFromPath(absPath);
    if (!img || img.isEmpty()) {
      return { exists: true, dataUrl: null };
    }

    const size = typeof img.getSize === 'function' ? img.getSize() : { width: 0, height: 0 };
    const resized =
      size.width > maxWidth && typeof img.resize === 'function'
        ? img.resize({ width: maxWidth })
        : img;
    const dataUrl = typeof resized.toDataURL === 'function' ? resized.toDataURL() : '';
    return { exists: true, dataUrl: dataUrl || null };
  } catch {
    return { exists: false, dataUrl: null };
  }
}

/**
 * Opens a local attachment using the OS native viewer/editor, or reveals it in the file manager.
 */
export async function openLocalAttachmentPath(
  filePath: string,
  options?: { revealInFolder?: boolean },
): Promise<{ ok: boolean; error?: string }> {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, error: 'Attachment path is empty.' };
  }

  const absPath = resolve(filePath.trim());
  if (!existsSync(absPath)) {
    return { ok: false, error: 'File no longer exists on disk.' };
  }

  if (options?.revealInFolder) {
    shell.showItemInFolder(absPath);
    return { ok: true };
  }

  const errMsg = await shell.openPath(absPath);
  return errMsg ? { ok: false, error: errMsg } : { ok: true };
}

/**
 * Reads raw bytes of a user-selected/pasted/dropped local file with an explicit upper size bound
 * (default 25 MiB) so Electron can upload it to a remote daemon without base64 inflation.
 */
export function readLocalAttachmentBytes(
  filePath: string,
  maxBytes: number = MAX_ATTACHMENT_UPLOAD_BYTES,
): ReadAttachmentBytesResult {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, code: 'EMPTY_PATH', error: 'Attachment path is empty.' };
  }

  const absPath = resolve(filePath.trim());
  try {
    if (!existsSync(absPath)) {
      return { ok: false, code: 'NOT_FOUND', error: 'File no longer exists on disk.' };
    }
    const stats = statSync(absPath);
    if (!stats.isFile()) {
      return { ok: false, code: 'NOT_FILE', error: 'Attachment path is not a regular file.' };
    }
    if (stats.size > maxBytes) {
      return {
        ok: false,
        code: 'TOO_LARGE',
        sizeBytes: stats.size,
        error: `Attachment exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB upload limit.`,
      };
    }

    const buf = readFileSync(absPath);
    if (buf.length > maxBytes) {
      return {
        ok: false,
        code: 'TOO_LARGE',
        sizeBytes: buf.length,
        error: `Attachment exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB upload limit.`,
      };
    }

    const { mimeType } = classifyAttachmentFile(absPath);
    return {
      ok: true,
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      name: basename(absPath) || absPath,
      ...(mimeType ? { mimeType } : {}),
      sizeBytes: buf.length,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'READ_ERROR',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
