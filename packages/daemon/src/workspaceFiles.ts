import { constants, type BigIntStats, type Dirent } from 'node:fs';
import { lstat, open, readdir, readlink, realpath, stat, type FileHandle } from 'node:fs/promises';
import { join, posix, sep } from 'node:path';
import type { WorkspaceFileContentResponse, WorkspaceFileEntry, WorkspaceFilesResponse } from '@24hours/shared';
import { DaemonHttpError } from './errors.js';

const DEFAULT_MAX_ENTRIES = 500;
const HARD_MAX_ENTRIES = 2_000;
const DEFAULT_MAX_BYTES = 256 * 1024;
const HARD_MAX_BYTES = 1024 * 1024;
const BINARY_SAMPLE_BYTES = 8_192;
const METADATA_BATCH_SIZE = 32;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const PROC_FD_DIRECTORY = process.platform === 'linux' ? '/proc/self/fd' : undefined;
const compareNames = new Intl.Collator('en', { sensitivity: 'accent' }).compare;
const pathDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface WorkspaceFileScope {
  workspaceId: string;
  paneId?: string;
  rootPath: string;
}

interface WorkspaceTarget {
  rootPath: string;
  targetPath: string;
  stats: BigIntStats;
}

type DirectoryListing = Pick<WorkspaceFilesResponse, 'entries' | 'truncated'>;

function relativePath(input: string = '', required = false): string {
  const segments = input.split('/');
  if (
    (required && input === '') ||
    input.startsWith('/') ||
    input.includes('\\') ||
    /\p{Cc}/u.test(input) ||
    (process.platform === 'win32' && input.includes(':')) ||
    segments.some((segment) => segment === '..' || /^[a-z]:/i.test(segment))
  ) {
    throw new DaemonHttpError(400, 'INVALID_PATH', 'Expected a relative workspace path.');
  }
  return segments.filter((segment) => segment !== '' && segment !== '.').join('/');
}

function boundedLimit(value: number | undefined, fallback: number, cap: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(cap, Math.max(1, Math.floor(value)));
}

function missingPath(root = false): DaemonHttpError {
  return root
    ? new DaemonHttpError(404, 'WORKSPACE_ROOT_NOT_FOUND', 'The workspace root directory is unavailable.')
    : new DaemonHttpError(404, 'FILE_NOT_FOUND', 'The workspace path is unavailable.');
}

function filesystemError(error: unknown, root = false): DaemonHttpError {
  if (error instanceof DaemonHttpError) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'ENAMETOOLONG') {
    return missingPath(root);
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new DaemonHttpError(403, 'PERMISSION_DENIED', 'The workspace path cannot be accessed.');
  }
  return new DaemonHttpError(500, 'INTERNAL_ERROR', 'The workspace path could not be read.');
}

function assertContained(rootPath: string, targetPath: string): void {
  const prefix = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`;
  if (targetPath !== rootPath && !targetPath.startsWith(prefix)) {
    throw new DaemonHttpError(403, 'PATH_OUTSIDE_WORKSPACE', 'The path points outside the workspace.');
  }
}

async function canonicalPath(path: string): Promise<string> {
  return pathDecoder.decode(await realpath(path, { encoding: 'buffer' }));
}

async function resolveTarget(root: string, path: string): Promise<WorkspaceTarget> {
  let rootPath: string;
  let rootStats: BigIntStats;
  try {
    rootPath = await canonicalPath(root);
    rootStats = await stat(rootPath, { bigint: true });
    if (!rootStats.isDirectory()) throw missingPath(true);
  } catch (error) {
    throw filesystemError(error, true);
  }

  const targetPath = path ? await canonicalPath(join(rootPath, path)) : rootPath;
  assertContained(rootPath, targetPath);
  const stats = targetPath === rootPath ? rootStats : await stat(targetPath, { bigint: true });
  return { rootPath, targetPath, stats };
}

function requireDirectory(stats: BigIntStats): void {
  if (!stats.isDirectory()) throw new DaemonHttpError(400, 'NOT_A_DIRECTORY', 'The path is not a directory.');
}

function requireRegularFile(stats: BigIntStats): void {
  if (stats.isDirectory()) throw new DaemonHttpError(400, 'PATH_IS_DIRECTORY', 'The path is a directory.');
  if (!stats.isFile()) throw new DaemonHttpError(400, 'NOT_A_REGULAR_FILE', 'The path is not a regular file.');
}

function assertSameFile(expected: BigIntStats, actual: BigIntStats): void {
  if (expected.dev !== actual.dev || expected.ino !== actual.ino) throw missingPath();
}

async function verifyNamedTarget(target: WorkspaceTarget, expected = target.stats): Promise<void> {
  // Platforms without procfs revalidate the named object's containment and identity around I/O.
  const canonical = await canonicalPath(target.targetPath);
  assertContained(target.rootPath, canonical);
  assertSameFile(expected, await lstat(canonical, { bigint: true }));
}

async function verifyProcTarget(rootPath: string, fdPath: string): Promise<void> {
  // The kernel's descriptor link identifies the opened object even if a parent changed after realpath.
  const openedPath = pathDecoder.decode(await readlink(fdPath, { encoding: 'buffer' }));
  assertContained(rootPath, openedPath);
}

async function directoryEntry(directory: string, path: string, entry: Dirent): Promise<WorkspaceFileEntry> {
  const result: WorkspaceFileEntry = {
    name: entry.name,
    path: path ? `${path}/${entry.name}` : entry.name,
    kind: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'symlink',
  };
  if (result.kind === 'symlink') return { ...result, isSymlink: true };

  // A stale entry can still be listed without metadata. lstat never follows a replacement symlink.
  const info = await lstat(join(directory, entry.name)).catch(() => undefined);
  if (info && (result.kind === 'file' ? info.isFile() : info.isDirectory())) {
    if (result.kind === 'file') result.sizeBytes = info.size;
    result.modifiedAt = info.mtime.toISOString();
  }
  return result;
}

async function enumerateDirectory(directory: string, path: string, limit: number): Promise<DirectoryListing> {
  const dirents = (await readdir(directory, { withFileTypes: true })).filter(
    (entry) => entry.name !== '.git' && (entry.isDirectory() || entry.isFile() || entry.isSymbolicLink()),
  );
  dirents.sort((left, right) =>
    Number(right.isDirectory()) - Number(left.isDirectory()) ||
    compareNames(left.name, right.name) ||
    (left.name < right.name ? -1 : Number(left.name > right.name)),
  );

  const count = Math.min(limit, dirents.length);
  const entries: WorkspaceFileEntry[] = [];
  for (let offset = 0; offset < count; offset += METADATA_BATCH_SIZE) {
    const batch = dirents.slice(offset, Math.min(count, offset + METADATA_BATCH_SIZE));
    entries.push(...await Promise.all(batch.map((entry) => directoryEntry(directory, path, entry))));
  }
  return { entries, truncated: dirents.length > count };
}

export async function listWorkspaceFiles(
  scope: WorkspaceFileScope,
  input?: string,
  maxEntries?: number,
): Promise<WorkspaceFilesResponse> {
  const path = relativePath(input);
  const limit = boundedLimit(maxEntries, DEFAULT_MAX_ENTRIES, HARD_MAX_ENTRIES);
  try {
    const target = await resolveTarget(scope.rootPath, path);
    requireDirectory(target.stats);
    let listing: DirectoryListing;
    if (PROC_FD_DIRECTORY) {
      const handle = await open(target.targetPath, READ_FLAGS | constants.O_DIRECTORY);
      try {
        const fdPath = `${PROC_FD_DIRECTORY}/${handle.fd}`;
        await verifyProcTarget(target.rootPath, fdPath);
        assertSameFile(target.stats, await handle.stat({ bigint: true }));
        listing = await enumerateDirectory(fdPath, path, limit);
        await verifyProcTarget(target.rootPath, fdPath);
      } finally {
        await handle.close();
      }
    } else {
      await verifyNamedTarget(target);
      listing = await enumerateDirectory(target.targetPath, path, limit);
      await verifyNamedTarget(target);
    }
    return { ...scope, rootPath: target.rootPath, path, ...listing, generatedAt: new Date().toISOString() };
  } catch (error) {
    throw filesystemError(error);
  }
}

function decodePreview(buffer: Buffer, length: number, limit: number): string | null {
  const sampleLength = Math.min(length, BINARY_SAMPLE_BYTES);
  let controls = 0;
  for (let i = 0; i < sampleLength; i++) {
    const byte = buffer[i];
    if (byte === 0) return null;
    if (byte === 0x7f || (byte < 0x20 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13)) controls++;
  }
  if (controls > sampleLength * 0.1) return null;

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const truncated = length > limit;
  try {
    // Streaming leaves an incomplete UTF-8 tail out of the preview at its byte boundary.
    const text = decoder.decode(buffer.subarray(0, Math.min(length, limit)), { stream: truncated });
    if (truncated) decoder.decode(buffer.subarray(limit, length), { stream: true });
    return text;
  } catch {
    return null;
  }
}

function countLines(text: string): number {
  let count = text.length > 0 && !text.endsWith('\n') && !text.endsWith('\r') ? 1 : 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 13 || (code === 10 && text.charCodeAt(i - 1) !== 13)) count++;
  }
  return count;
}

export async function readWorkspaceFileContent(
  scope: WorkspaceFileScope,
  input?: string,
  maxBytes?: number,
): Promise<WorkspaceFileContentResponse> {
  const path = relativePath(input, true);
  const limit = boundedLimit(maxBytes, DEFAULT_MAX_BYTES, HARD_MAX_BYTES);
  try {
    const target = await resolveTarget(scope.rootPath, path);
    requireRegularFile(target.stats);
    const handle = await open(target.targetPath, READ_FLAGS);
    try {
      const stats = await handle.stat({ bigint: true });
      const fdPath = PROC_FD_DIRECTORY ? `${PROC_FD_DIRECTORY}/${handle.fd}` : undefined;
      if (fdPath) await verifyProcTarget(target.rootPath, fdPath);
      else await verifyNamedTarget(target, stats);
      requireRegularFile(stats);
      assertSameFile(target.stats, stats);

      const buffer = Buffer.allocUnsafe(limit + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (fdPath) await verifyProcTarget(target.rootPath, fdPath);
      else await verifyNamedTarget(target, stats);
      const content = decodePreview(buffer, length, limit);
      return {
        ...scope,
        rootPath: target.rootPath,
        path,
        name: posix.basename(path),
        sizeBytes: Number(stats.size),
        modifiedAt: stats.mtime.toISOString(),
        isBinary: content === null,
        content,
        truncated: length > limit,
        ...(content !== null ? { lineCount: countLines(content) } : {}),
        generatedAt: new Date().toISOString(),
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw filesystemError(error);
  }
}
