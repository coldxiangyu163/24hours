import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  MAX_ATTACHMENT_UPLOAD_BYTES,
  type TaskAttachment,
  type TaskAttachmentKind,
  type TaskAttachmentSource,
} from '@24hours/shared';
import { DaemonHttpError } from './errors.js';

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

const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/avif': '.avif',
  'image/x-icon': '.ico',
  'image/tiff': '.tiff',
  'application/pdf': '.pdf',
  'application/json': '.json',
  'text/markdown': '.md',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'text/html': '.html',
  'application/xml': '.xml',
  'application/zip': '.zip',
};

/**
 * Strictly safe raster bitmap MIME types allowed to render inline without
 * triggering active-content XSS (SVG, HTML, XML, JS, and arbitrary files MUST
 * always be served with `Content-Disposition: attachment`).
 */
const SAFE_INLINE_BITMAP_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/avif',
  'image/x-icon',
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g;
const UNSAFE_FILENAME_CHARS_RE = /[<>:"/\\|?*]+/g;
const SAFE_EXT_RE = /^\.[a-z0-9]{1,12}$/;
const SAFE_MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;

export function normalizeAttachmentMime(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const primary = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!primary || primary === 'application/octet-stream') return undefined;
  return SAFE_MIME_RE.test(primary) ? primary : undefined;
}

export function classifyAttachmentByPathAndMime(
  filePath: string,
  headerMime?: string,
): { kind: TaskAttachmentKind; mimeType?: string } {
  const ext = extname(filePath).toLowerCase();
  if (ext in IMAGE_MIME_BY_EXT) {
    return { kind: 'image', mimeType: IMAGE_MIME_BY_EXT[ext] };
  }
  if (ext in FILE_MIME_BY_EXT) {
    return { kind: 'file', mimeType: FILE_MIME_BY_EXT[ext] };
  }
  const normalizedHeader = normalizeAttachmentMime(headerMime);
  if (normalizedHeader) {
    return {
      kind: normalizedHeader.startsWith('image/') ? 'image' : 'file',
      mimeType: normalizedHeader,
    };
  }
  return { kind: 'file' };
}

export function isSafeInlineAttachmentMime(mimeType: string): boolean {
  return SAFE_INLINE_BITMAP_MIMES.has(mimeType.trim().toLowerCase());
}

export function buildAttachmentContentDisposition(fileName: string): string {
  const clean = fileName
    .replace(CONTROL_CHARS_RE, '')
    .replace(/["\\/]/g, '_')
    .trim() || 'attachment';
  const asciiFallback = clean.replace(/[^\x20-\x7e]/g, '_') || 'attachment';
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function formatTimestamp(date: Date): string {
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
 * Sanitizes an untrusted client filename into a safe single path segment (no traversal,
 * no separators, no control characters, bounded length) while preserving a clean extension.
 */
export function sanitizeAttachmentFileName(
  rawName: string | undefined,
  mimeType: string | undefined,
  source: TaskAttachmentSource,
  stamp: string,
  shortId: string,
): { displayName: string; diskName: string } {
  const normalizedMime = normalizeAttachmentMime(mimeType);
  const rawLeaf =
    typeof rawName === 'string'
      ? rawName
          .replace(CONTROL_CHARS_RE, '')
          .split(/[/\\]+/)
          .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
          .at(-1) ?? ''
      : '';

  const cleanedLeaf = rawLeaf
    .replace(UNSAFE_FILENAME_CHARS_RE, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');

  const rawExt = cleanedLeaf ? extname(cleanedLeaf).toLowerCase() : '';
  const safeExt = SAFE_EXT_RE.test(rawExt)
    ? rawExt
    : normalizedMime && normalizedMime in EXT_BY_MIME
      ? EXT_BY_MIME[normalizedMime]!
      : source === 'clipboard'
        ? '.png'
        : '';

  const rawStem = safeExt && rawExt === safeExt
    ? cleanedLeaf.slice(0, cleanedLeaf.length - rawExt.length)
    : cleanedLeaf;
  const cleanStem = rawStem
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .trim()
    .slice(0, 64);

  if (source === 'clipboard' && (!cleanStem || /^image$/i.test(cleanStem))) {
    const generated = `clip-${stamp}-${shortId}${safeExt || '.png'}`;
    return { displayName: generated, diskName: generated };
  }

  const stemForDisplay = cleanStem || `file-${shortId}`;
  const displayName = `${stemForDisplay}${safeExt}`;
  // Disk name adds timestamp + random hex prefix so concurrent uploads never collide or overwrite.
  const diskStem = stemForDisplay.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'file';
  const prefix = source === 'clipboard' ? `clip-${stamp}-${shortId}` : `att-${stamp}-${shortId}`;
  const diskName =
    source === 'clipboard'
      ? `${prefix}-${diskStem.slice(0, 40)}${safeExt}`
      : `${prefix}-${diskStem.slice(0, 48)}${safeExt}`;

  return { displayName, diskName };
}

function isPathInsideDirectory(candidatePath: string, rootDir: string): boolean {
  const rel = relative(rootDir, candidatePath);
  if (!rel || rel === '.') return false;
  return !rel.startsWith('..') && !isAbsolute(rel);
}

export interface SaveUploadedAttachmentOptions {
  name?: string;
  mimeType?: string;
  source?: TaskAttachmentSource;
  now?: Date;
  maxBytes?: number;
}

/**
 * Persists an uploaded attachment binary into `<dataDir>/clipboard/` or `<dataDir>/attachments/`
 * with strict 0o600 permissions and returns a `TaskAttachment` pointing to the daemon host's
 * real absolute path on disk.
 */
export function saveUploadedAttachment(
  dataDir: string,
  buffer: Buffer,
  options: SaveUploadedAttachmentOptions = {},
): TaskAttachment {
  const maxBytes = options.maxBytes ?? MAX_ATTACHMENT_UPLOAD_BYTES;
  if (buffer.length === 0) {
    throw new DaemonHttpError(400, 'EMPTY_ATTACHMENT', 'Attachment upload body is empty.');
  }
  if (buffer.length > maxBytes) {
    throw new DaemonHttpError(
      413,
      'PAYLOAD_TOO_LARGE',
      `Attachment exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB upload limit.`,
    );
  }

  const source: TaskAttachmentSource = options.source === 'clipboard' ? 'clipboard' : 'local';
  const subDir = source === 'clipboard' ? 'clipboard' : 'attachments';
  const targetDir = join(resolve(dataDir), subDir);
  mkdirSync(targetDir, { recursive: true });

  const stamp = formatTimestamp(options.now ?? new Date());
  const shortId = randomBytes(4).toString('hex');
  const { displayName, diskName } = sanitizeAttachmentFileName(
    options.name,
    options.mimeType,
    source,
    stamp,
    shortId,
  );

  const targetPath = resolve(targetDir, diskName);
  if (!isPathInsideDirectory(targetPath, targetDir)) {
    throw new DaemonHttpError(400, 'INVALID_ATTACHMENT_NAME', 'Invalid attachment filename.');
  }

  writeFileSync(targetPath, buffer, { mode: 0o600 });

  const classified = classifyAttachmentByPathAndMime(targetPath, options.mimeType);
  return {
    id: `att_${randomBytes(6).toString('hex')}`,
    path: targetPath,
    name: displayName,
    kind: classified.kind,
    ...(classified.mimeType ? { mimeType: classified.mimeType } : {}),
    sizeBytes: buffer.length,
    source,
  };
}

export interface ResolvedAllowedAttachmentFile {
  realPath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  safeInline: boolean;
}

/**
 * Resolves a requested attachment path strictly within `<dataDir>/attachments/` or
 * `<dataDir>/clipboard/`, verifying BOTH lexical containment and `realpathSync` containment
 * to block `..` traversal and symlink escape.
 */
export function resolveAllowedAttachmentFile(
  dataDir: string,
  rawPath: string | null | undefined,
): ResolvedAllowedAttachmentFile {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new DaemonHttpError(400, 'VALIDATION_ERROR', 'Query parameter "path" is required.');
  }
  if (rawPath.includes('\0')) {
    throw new DaemonHttpError(403, 'FORBIDDEN_ATTACHMENT_PATH', 'Attachment path is not allowed.');
  }

  const trimmed = rawPath.trim();
  if (!isAbsolute(trimmed)) {
    throw new DaemonHttpError(403, 'FORBIDDEN_ATTACHMENT_PATH', 'Attachment path must be absolute.');
  }

  const baseDataDir = resolve(dataDir);
  const lexicalRoots = [join(baseDataDir, 'attachments'), join(baseDataDir, 'clipboard')];
  const realRoots: string[] = [];
  for (const root of lexicalRoots) {
    try {
      if (existsSync(root)) {
        realRoots.push(realpathSync(root));
      }
    } catch {
      // Ignore missing or unreadable optional attachment subdirectory
    }
  }

  const normalizedCandidate = resolve(trimmed);
  const lexicallyAllowed =
    lexicalRoots.some((root) => isPathInsideDirectory(normalizedCandidate, root)) ||
    realRoots.some((root) => isPathInsideDirectory(normalizedCandidate, root));

  if (!lexicallyAllowed) {
    throw new DaemonHttpError(
      403,
      'FORBIDDEN_ATTACHMENT_PATH',
      'Attachment path is outside allowed attachment directories.',
    );
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(normalizedCandidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new DaemonHttpError(404, 'ATTACHMENT_NOT_FOUND', 'Attachment file not found.');
    }
    throw new DaemonHttpError(403, 'FORBIDDEN_ATTACHMENT_PATH', 'Attachment path is not accessible.');
  }

  const realAllowed = realRoots.some((root) => isPathInsideDirectory(realTarget, root));
  if (!realAllowed) {
    throw new DaemonHttpError(
      403,
      'FORBIDDEN_ATTACHMENT_PATH',
      'Attachment symlink escapes allowed attachment directories.',
    );
  }

  let stats;
  try {
    stats = statSync(realTarget);
  } catch {
    throw new DaemonHttpError(404, 'ATTACHMENT_NOT_FOUND', 'Attachment file not found.');
  }
  if (!stats.isFile()) {
    throw new DaemonHttpError(403, 'FORBIDDEN_ATTACHMENT_PATH', 'Attachment path is not a regular file.');
  }

  const classified = classifyAttachmentByPathAndMime(realTarget);
  const mimeType = classified.mimeType ?? 'application/octet-stream';
  const fileName = normalizedCandidate.split(/[/\\]+/).at(-1) || 'attachment';

  return {
    realPath: realTarget,
    fileName,
    mimeType,
    sizeBytes: stats.size,
    safeInline: isSafeInlineAttachmentMime(mimeType),
  };
}
