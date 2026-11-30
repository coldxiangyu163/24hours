import { constants, type BigIntStats, type Dirent } from 'node:fs';
import { lstat, open, readdir, readlink, realpath, stat, type FileHandle } from 'node:fs/promises';
import { platform } from 'node:os';
import { join, posix, sep, toNamespacedPath } from 'node:path';
import type { WorkspaceFileContentResponse, WorkspaceFileEntry, WorkspaceFilesResponse } from '@24hours/shared';
import { DaemonHttpError } from './errors.js';

const DEFAULT_MAX_ENTRIES = 500;
const HARD_MAX_ENTRIES = 2_000;
const DEFAULT_MAX_BYTES = 256 * 1024;
const HARD_MAX_BYTES = 1024 * 1024;
const BINARY_SAMPLE_BYTES = 8_192;
const METADATA_BATCH_SIZE = 32;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const SEPARATOR_BYTE = sep.charCodeAt(0);
const DOT_GIT = Buffer.from('.git');
const compareNames = new Intl.Collator('en', { sensitivity: 'accent' }).compare;
const pathDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface WorkspaceFileScope {
  workspaceId: string;
  paneId?: string;
  rootPath: string;
}

interface WorkspaceTarget {
  rootPath: string;
  rootBytes: Buffer;
  targetPath: string;
  stats: BigIntStats;
}

type DirectoryListing = Pick<WorkspaceFilesResponse, 'entries' | 'truncated'>;

function validPathSegment(segment: string): boolean {
  return segment !== '..' && !/[\/\\\p{Cc}]/u.test(segment) &&
    (process.platform !== 'win32' || !segment.includes(':'));
}

function relativePath(input: string = '', required = false): string {
  const segments = input.split('/');
  if ((required && input === '') || input.startsWith('/') || segments.some((segment) => !validPathSegment(segment))) {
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

function assertContained(root: Buffer, path: Buffer): void {
  if (path.equals(root)) return;
  if (!path.subarray(0, root.length).equals(root) ||
    (root[root.length - 1] !== SEPARATOR_BYTE && path[root.length] !== SEPARATOR_BYTE)) {
    throw new DaemonHttpError(403, 'PATH_OUTSIDE_WORKSPACE', 'The path points outside the workspace.');
  }
}

function canonicalPath(path: string | Buffer): Promise<Buffer> {
  return realpath(path, { encoding: 'buffer' });
}

async function resolveTarget(root: string, path: string): Promise<WorkspaceTarget> {
  let rootPath: string;
  let rootBytes: Buffer;
  let rootStats: BigIntStats;
  try {
    rootBytes = await canonicalPath(root);
    rootPath = pathDecoder.decode(rootBytes);
    rootStats = await stat(rootPath, { bigint: true });
    if (!rootStats.isDirectory()) throw missingPath(true);
  } catch (error) {
    throw filesystemError(error, true);
  }

  const targetBytes = path ? await canonicalPath(join(rootPath, path)) : rootBytes;
  assertContained(rootBytes, targetBytes);
  const targetPath = pathDecoder.decode(targetBytes);
  const stats = targetPath === rootPath ? rootStats : await stat(targetPath, { bigint: true });
  return { rootPath, rootBytes, targetPath, stats };
}

function requireDirectory(stats: BigIntStats): void {
  if (!stats.isDirectory()) throw new DaemonHttpError(400, 'NOT_A_DIRECTORY', 'The path is not a directory.');
}

function requireRegularFile(stats: BigIntStats): void {
  if (stats.isDirectory()) throw new DaemonHttpError(400, 'PATH_IS_DIRECTORY', 'The path is a directory.');
  if (!stats.isFile()) throw new DaemonHttpError(400, 'NOT_A_REGULAR_FILE', 'The path is not a regular file.');
}

function unverifiedPath(): DaemonHttpError {
  return new DaemonHttpError(403, 'PATH_UNVERIFIED', 'The workspace path could not be verified.');
}

function assertSameFile(expected: BigIntStats, actual: BigIntStats): void {
  if (expected.ino === 0n || actual.ino === 0n) throw unverifiedPath();
  if (expected.dev !== actual.dev || expected.ino !== actual.ino) throw missingPath();
}

async function verifyNamedTarget(root: Buffer, path: string | Buffer, expected: BigIntStats): Promise<void> {
  assertContained(root, await canonicalPath(path));
  assertSameFile(expected, await lstat(path, { bigint: true }));
}

function procFdPath(handle: FileHandle): string | undefined {
  return platform() === 'linux' ? `/proc/self/fd/${handle.fd}` : undefined;
}

async function verifyProcTarget(root: Buffer, fdPath: string): Promise<void> {
  // A Linux descriptor must be verified through procfs, even if procfs is unavailable.
  const openedPath = await readlink(fdPath, { encoding: 'buffer' }).catch(() => { throw unverifiedPath(); });
  assertContained(root, openedPath);
}

type EntryKind = WorkspaceFileEntry['kind'];

interface DirectoryCandidate {
  rawName: Buffer;
  name: string;
  kind: EntryKind;
}

function entryKind(info: Dirent<Buffer> | BigIntStats): EntryKind | undefined {
  if (info.isDirectory()) return 'directory';
  if (info.isFile()) return 'file';
  if (info.isSymbolicLink()) return 'symlink';
}

function queryName(rawName: Buffer): string | undefined {
  try {
    const decoded = pathDecoder.decode(rawName);
    if (decoded && decoded !== '.' && validPathSegment(decoded) && Buffer.from(decoded, 'utf8').equals(rawName)) return decoded;
  } catch {
    // Lossy display names must never become query paths.
  }
}

async function directoryEntry(
  prefix: Buffer,
  path: string,
  { rawName, name, kind }: DirectoryCandidate,
  namedDirectory?: WorkspaceTarget,
): Promise<WorkspaceFileEntry> {
  const entryPath = Buffer.concat([prefix, rawName]);
  if (namedDirectory) await verifyNamedTarget(namedDirectory.rootBytes, namedDirectory.targetPath, namedDirectory.stats);
  const info = await lstat(entryPath, { bigint: true });
  if (entryKind(info) !== kind) throw missingPath();

  if (namedDirectory) {
    const { rootBytes, targetPath, stats } = namedDirectory;
    if (kind === 'file') {
      const handle = await open(entryPath, READ_FLAGS);
      try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile()) throw missingPath();
        assertSameFile(info, opened);
        await verifyNamedTarget(rootBytes, entryPath, opened);
        await verifyNamedTarget(rootBytes, targetPath, stats);
      } finally {
        await handle.close();
      }
    } else {
      // lstat checks the leaf itself, including dangling symlinks, under the verified parent.
      assertSameFile(info, await lstat(entryPath, { bigint: true }));
      await verifyNamedTarget(rootBytes, targetPath, stats);
    }
  }

  const nameForQuery = queryName(rawName);
  return {
    name,
    kind,
    ...(nameForQuery === undefined
      ? { nameBytes: rawName.toString('hex') }
      : { path: path ? `${path}/${nameForQuery}` : nameForQuery }),
    ...(kind === 'symlink' ? { isSymlink: true } : { modifiedAt: info.mtime.toISOString() }),
    ...(kind === 'file' ? { sizeBytes: Number(info.size) } : {}),
  };
}

async function enumerateDirectory(
  directory: string,
  path: string,
  limit: number,
  namedDirectory?: WorkspaceTarget,
): Promise<DirectoryListing> {
  const candidates: DirectoryCandidate[] = [];
  for (const dirent of await readdir(directory, { withFileTypes: true, encoding: 'buffer' })) {
    const kind = entryKind(dirent);
    if (kind && !dirent.name.equals(DOT_GIT)) {
      candidates.push({ rawName: dirent.name, name: dirent.name.toString('utf8'), kind });
    }
  }
  candidates.sort((left, right) =>
    Number(right.kind === 'directory') - Number(left.kind === 'directory') ||
    compareNames(left.name, right.name) || Buffer.compare(left.rawName, right.rawName),
  );

  const nativeDirectory = toNamespacedPath(directory);
  const prefix = Buffer.from(nativeDirectory.endsWith(sep) ? nativeDirectory : `${nativeDirectory}${sep}`);
  // Verify the extra entry before using it to report truncation.
  const count = Math.min(limit + 1, candidates.length);
  const entries: WorkspaceFileEntry[] = [];
  for (let offset = 0; offset < count; offset += METADATA_BATCH_SIZE) {
    const batch = candidates.slice(offset, Math.min(count, offset + METADATA_BATCH_SIZE));
    // Keep the directory descriptor alive until every lookup in the batch has settled.
    const results = await Promise.allSettled(batch.map((entry) => directoryEntry(prefix, path, entry, namedDirectory)));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      entries.push(result.value);
    }
  }
  const truncated = entries.length > limit;
  if (truncated) entries.pop();
  return { entries, truncated };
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
    const handle = await open(target.targetPath, READ_FLAGS | (constants.O_DIRECTORY ?? 0));
    try {
      const stats = await handle.stat({ bigint: true });
      const fdPath = procFdPath(handle);
      if (fdPath) await verifyProcTarget(target.rootBytes, fdPath);
      assertSameFile(target.stats, stats);

      let listing: DirectoryListing;
      if (fdPath) {
        listing = await enumerateDirectory(fdPath, path, limit);
        await verifyProcTarget(target.rootBytes, fdPath);
      } else {
        await verifyNamedTarget(target.rootBytes, target.targetPath, stats);
        listing = await enumerateDirectory(target.targetPath, path, limit, target);
        await verifyNamedTarget(target.rootBytes, target.targetPath, stats);
        const current = await handle.stat({ bigint: true });
        if (stats.ctimeNs !== current.ctimeNs || stats.mtimeNs !== current.mtimeNs) throw missingPath();
      }
      return { ...scope, rootPath: target.rootPath, path, ...listing, generatedAt: new Date().toISOString() };
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw filesystemError(error);
  }
}

function decodePreview(buffer: Buffer, length: number, limit: number, reachedEof: boolean): string | null {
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
    if (truncated) decoder.decode(buffer.subarray(limit, length), { stream: !reachedEof });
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
      const fdPath = procFdPath(handle);
      if (fdPath) await verifyProcTarget(target.rootBytes, fdPath);
      else await verifyNamedTarget(target.rootBytes, target.targetPath, stats);
      requireRegularFile(stats);
      assertSameFile(target.stats, stats);

      const buffer = Buffer.allocUnsafe(limit + 4);
      let length = 0;
      let reachedEof = false;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) {
          reachedEof = true;
          break;
        }
        length += bytesRead;
      }
      // A full lookahead buffer alone does not tell us whether the file ended there.
      if (!reachedEof) reachedEof = (await handle.read(new Uint8Array(1), 0, 1, length)).bytesRead === 0;
      if (fdPath) await verifyProcTarget(target.rootBytes, fdPath);
      else await verifyNamedTarget(target.rootBytes, target.targetPath, stats);
      const content = decodePreview(buffer, length, limit, reachedEof);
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
