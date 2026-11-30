import { constants, type BigIntStats, type Dirent } from 'node:fs';
import { lstat, open, readdir, readlink, realpath, stat, type FileHandle } from 'node:fs/promises';
import { platform } from 'node:os';
import { posix, sep } from 'node:path';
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
const PATH_SEPARATOR = Buffer.from(sep);
const DOT_GIT = Buffer.from('.git');
const compareNames = new Intl.Collator('en', { sensitivity: 'accent' }).compare;
const pathDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface WorkspaceFileScope {
  workspaceId: string;
  paneId?: string;
  rootPath: string;
}

interface WorkspaceTarget {
  rootBytes: Buffer;
  targetBytes: Buffer;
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

function withTrailingSeparator(directory: Buffer): Buffer {
  return directory[directory.length - 1] === SEPARATOR_BYTE ? directory : Buffer.concat([directory, PATH_SEPARATOR]);
}

function canonicalPath(path: Buffer): Promise<Buffer> {
  return realpath(path, { encoding: 'buffer' });
}

async function resolveTarget(root: string, path: string): Promise<WorkspaceTarget> {
  let rootBytes: Buffer;
  let rootStats: BigIntStats;
  try {
    rootBytes = await canonicalPath(Buffer.from(root));
    rootStats = await stat(rootBytes, { bigint: true });
    if (!rootStats.isDirectory()) throw missingPath(true);
  } catch (error) {
    throw filesystemError(error, true);
  }

  const targetBytes = path
    ? await canonicalPath(Buffer.concat([withTrailingSeparator(rootBytes), Buffer.from(path.replaceAll('/', sep))]))
    : rootBytes;
  assertContained(rootBytes, targetBytes);
  const stats = targetBytes.equals(rootBytes) ? rootStats : await stat(targetBytes, { bigint: true });
  return { rootBytes, targetBytes, stats };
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
  if (expected.ino === 0n || expected.dev !== actual.dev || expected.ino !== actual.ino) throw unverifiedPath();
}

async function verifyNamedTarget(root: Buffer, path: Buffer, expected: BigIntStats): Promise<void> {
  assertContained(root, await canonicalPath(path));
  assertSameFile(expected, await lstat(path, { bigint: true }));
}

function procFdPath(handle: FileHandle): Buffer {
  return Buffer.from(`/proc/self/fd/${handle.fd}`);
}

async function verifyProcTarget(root: Buffer, fdPath: Buffer): Promise<void> {
  const openedPath = await readlink(fdPath, { encoding: 'buffer' }).catch(() => { throw unverifiedPath(); });
  assertContained(root, openedPath);
}

type EntryKind = WorkspaceFileEntry['kind'];

interface DirectoryCandidate {
  rawName: Buffer;
  name: string;
  kind: EntryKind;
  stats?: BigIntStats;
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

function unavailableEntry(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'EACCES' || code === 'EPERM';
}

async function statEntry(prefix: Buffer, rawName: Buffer): Promise<BigIntStats | undefined> {
  try {
    return await lstat(Buffer.concat([prefix, rawName]), { bigint: true });
  } catch (error) {
    if (!unavailableEntry(error)) throw error;
  }
}

async function collectEntries<Input, Output>(
  candidates: Input[],
  limit: number,
  readEntry: (candidate: Input) => Promise<Output | undefined>,
): Promise<Output[]> {
  const entries: Output[] = [];
  for (let offset = 0; offset < candidates.length && entries.length < limit;) {
    const end = offset + Math.min(METADATA_BATCH_SIZE, limit - entries.length);
    // The caller keeps the descriptor open until every lookup in the batch has settled.
    const results = await Promise.allSettled(candidates.slice(offset, end).map(readEntry));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      if (result.value !== undefined) entries.push(result.value);
    }
    offset = end;
  }
  return entries;
}

async function directoryCandidates(fdPath: Buffer, prefix: Buffer): Promise<DirectoryCandidate[]> {
  let dirents: Dirent<Buffer>[];
  try {
    dirents = await readdir(fdPath, { withFileTypes: true, encoding: 'buffer' });
  } catch (error) {
    // Node may lstat entries with unknown types itself. Read names from the same FD
    // when one of those lookups fails so each child can be checked independently.
    if ((error as NodeJS.ErrnoException)?.syscall !== 'lstat' || !unavailableEntry(error)) throw error;
    const names = (await readdir(fdPath, { encoding: 'buffer' })).filter((name) => !name.equals(DOT_GIT));
    return collectEntries(names, names.length, async (rawName) => {
      const stats = await statEntry(prefix, rawName);
      const kind = stats && entryKind(stats);
      if (kind) return { rawName, name: rawName.toString('utf8'), kind, stats };
    });
  }

  const candidates: DirectoryCandidate[] = [];
  for (const dirent of dirents) {
    const kind = entryKind(dirent);
    if (kind && !dirent.name.equals(DOT_GIT)) {
      candidates.push({ rawName: dirent.name, name: dirent.name.toString('utf8'), kind });
    }
  }
  return candidates;
}

async function directoryEntry(
  prefix: Buffer,
  path: string,
  { rawName, name, kind, stats }: DirectoryCandidate,
): Promise<WorkspaceFileEntry | undefined> {
  const info = stats ?? await statEntry(prefix, rawName);
  if (!info || entryKind(info) !== kind) return undefined;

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

async function enumerateDirectory(fdPath: Buffer, path: string, limit: number): Promise<DirectoryListing> {
  const prefix = withTrailingSeparator(fdPath);
  const candidates = await directoryCandidates(fdPath, prefix);
  candidates.sort((left, right) =>
    Number(right.kind === 'directory') - Number(left.kind === 'directory') ||
    compareNames(left.name, right.name) || Buffer.compare(left.rawName, right.rawName),
  );

  const entries = await collectEntries(candidates, limit + 1, (entry) => directoryEntry(prefix, path, entry));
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
  if (platform() !== 'linux' || !constants.O_DIRECTORY || !constants.O_NOFOLLOW) throw unverifiedPath();
  const limit = boundedLimit(maxEntries, DEFAULT_MAX_ENTRIES, HARD_MAX_ENTRIES);
  try {
    const target = await resolveTarget(scope.rootPath, path);
    requireDirectory(target.stats);
    const handle = await open(target.targetBytes, READ_FLAGS | constants.O_DIRECTORY);
    try {
      const fdPath = procFdPath(handle);
      await verifyProcTarget(target.rootBytes, fdPath);
      assertSameFile(target.stats, await handle.stat({ bigint: true }));

      let listing: DirectoryListing;
      try {
        listing = await enumerateDirectory(fdPath, path, limit);
      } finally {
        await verifyProcTarget(target.rootBytes, fdPath);
      }
      return { ...scope, rootPath: target.rootBytes.toString('utf8'), path, ...listing, generatedAt: new Date().toISOString() };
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
    const handle = await open(target.targetBytes, READ_FLAGS);
    try {
      const stats = await handle.stat({ bigint: true });
      const fdPath = platform() === 'linux' ? procFdPath(handle) : undefined;
      if (fdPath) await verifyProcTarget(target.rootBytes, fdPath);
      else await verifyNamedTarget(target.rootBytes, target.targetBytes, stats);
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
      else await verifyNamedTarget(target.rootBytes, target.targetBytes, stats);
      const content = decodePreview(buffer, length, limit, reachedEof);
      return {
        ...scope,
        rootPath: target.rootBytes.toString('utf8'),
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
