import { execFile } from 'node:child_process';
import { constants, type BigIntStats, type Dirent } from 'node:fs';
import { lstat, open, readdir, readlink, realpath, stat, type FileHandle } from 'node:fs/promises';
import { platform } from 'node:os';
import { posix, sep } from 'node:path';
import type {
  WorkspaceFileContentResponse,
  WorkspaceFileEntry,
  WorkspaceFileSearchMatch,
  WorkspaceFileSearchResponse,
  WorkspaceFileSearchSource,
  WorkspaceFilesResponse,
  WorkspaceReadScope,
} from '@24hours/shared';
import { DaemonHttpError } from './errors.js';

const DEFAULT_MAX_ENTRIES = 500;
const HARD_MAX_ENTRIES = 2_000;
const DEFAULT_MAX_BYTES = 256 * 1024;
const HARD_MAX_BYTES = 1024 * 1024;
const DEFAULT_SEARCH_LIMIT = 100;
const HARD_SEARCH_LIMIT = 500;
const MAX_SEARCH_QUERY_LENGTH = 256;
const GIT_LS_FILES_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_LS_FILES_TIMEOUT_MS = 10_000;
const WALK_MAX_SCANNED_ENTRIES = 15_000;
const WALK_MAX_DEPTH = 16;
const WALK_SKIP_DIR_NAMES = new Set(['.git', 'node_modules']);
const SEARCH_VERIFY_BATCH_SIZE = 16;
const BINARY_SAMPLE_BYTES = 8_192;
const METADATA_BATCH_SIZE = 32;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const DOT_GIT = Buffer.from('.git');
const compareNames = new Intl.Collator('en', { sensitivity: 'accent' }).compare;
const pathDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface WorkspaceFilesRuntime {
  platform?: NodeJS.Platform;
  sep?: string;
  open?: typeof open;
  readdir?: typeof readdir;
  readlink?: typeof readlink;
  realpath?: typeof realpath;
  stat?: typeof stat;
  lstat?: typeof lstat;
}

interface ResolvedWorkspaceFilesRuntime {
  platform: NodeJS.Platform;
  sep: string;
  sepByte: number;
  sepBuffer: Buffer;
  open: typeof open;
  readdir: typeof readdir;
  readlink: typeof readlink;
  realpath: typeof realpath;
  stat: typeof stat;
  lstat: typeof lstat;
}

function resolveRuntime(overrides?: WorkspaceFilesRuntime): ResolvedWorkspaceFilesRuntime {
  const resolvedPlatform = overrides?.platform ?? platform();
  const resolvedSep = overrides?.sep ?? sep;
  return {
    platform: resolvedPlatform,
    sep: resolvedSep,
    sepByte: resolvedSep.charCodeAt(0),
    sepBuffer: Buffer.from(resolvedSep),
    open: overrides?.open ?? open,
    readdir: overrides?.readdir ?? readdir,
    readlink: overrides?.readlink ?? readlink,
    realpath: overrides?.realpath ?? realpath,
    stat: overrides?.stat ?? stat,
    lstat: overrides?.lstat ?? lstat,
  };
}

interface WorkspaceFileScope extends WorkspaceReadScope {
  workspaceId: string;
  rootPath: string;
}

interface WorkspaceTarget {
  rootBytes: Buffer;
  targetBytes: Buffer;
  stats: BigIntStats;
}

type DirectoryListing = Pick<WorkspaceFilesResponse, 'entries' | 'truncated'>;

function isCaseInsensitivePlatform(targetPlatform: NodeJS.Platform): boolean {
  return targetPlatform === 'darwin' || targetPlatform === 'win32';
}

function isDotGitSegment(segment: string, targetPlatform: NodeJS.Platform): boolean {
  return isCaseInsensitivePlatform(targetPlatform)
    ? segment.toLowerCase() === '.git'
    : segment === '.git';
}

function isDotGitBuffer(rawName: Buffer, targetPlatform: NodeJS.Platform): boolean {
  if (rawName.length !== DOT_GIT.length) return false;
  if (!isCaseInsensitivePlatform(targetPlatform)) {
    return rawName.equals(DOT_GIT);
  }
  return (
    rawName[0] === 0x2e &&
    (rawName[1]! | 0x20) === 0x67 &&
    (rawName[2]! | 0x20) === 0x69 &&
    (rawName[3]! | 0x20) === 0x74
  );
}

function hasDotGitBufferSegment(
  relBytes: Buffer,
  sepByte: number,
  targetPlatform: NodeJS.Platform,
): boolean {
  let start = 0;
  for (let i = 0; i <= relBytes.length; i += 1) {
    if (i === relBytes.length || relBytes[i] === sepByte) {
      if (i > start && isDotGitBuffer(relBytes.subarray(start, i), targetPlatform)) {
        return true;
      }
      start = i + 1;
    }
  }
  return false;
}

function assertNoDotGitRelativePath(relPath: string, targetPlatform: NodeJS.Platform): void {
  if (!relPath) return;
  for (const segment of relPath.split('/')) {
    if (isDotGitSegment(segment, targetPlatform)) {
      throw new DaemonHttpError(403, 'PATH_OUTSIDE_WORKSPACE', 'The path points outside the workspace.');
    }
  }
}

function validPathSegment(segment: string, targetPlatform: NodeJS.Platform = platform()): boolean {
  return segment !== '..' && !/[\/\\\p{Cc}]/u.test(segment) &&
    (targetPlatform !== 'win32' || !segment.includes(':'));
}

function relativePath(
  input: string = '',
  required = false,
  targetPlatform: NodeJS.Platform = platform(),
): string {
  const segments = input.split('/');
  if (
    (required && input === '') ||
    input.startsWith('/') ||
    segments.some((segment) => !validPathSegment(segment, targetPlatform))
  ) {
    throw new DaemonHttpError(400, 'INVALID_PATH', 'Expected a relative workspace path.');
  }
  const normalized = segments.filter((segment) => segment !== '' && segment !== '.').join('/');
  assertNoDotGitRelativePath(normalized, targetPlatform);
  return normalized;
}

function boundedLimit(value: number | undefined, fallback: number, cap: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(cap, Math.max(1, Math.floor(value)));
}

function normalizeOffsetBytes(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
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

function normalizeWindowsPathForContainment(value: Buffer): string {
  let normalized = value.toString('utf8').replaceAll('/', '\\');
  if (/^\\\\\?\\UNC\\/i.test(normalized)) {
    normalized = `\\\\${normalized.slice(8)}`;
  } else if (normalized.startsWith('\\\\?\\')) {
    normalized = normalized.slice(4);
  }
  // Normalize only the Windows drive-letter prefix (e.g. c: -> C:); keep directory/file
  // segments strictly case-sensitive so case-sensitive NTFS directories cannot collide.
  normalized = normalized.replace(/^[a-zA-Z]:/, (drive) => drive.toUpperCase());
  if (normalized.length > 3 && normalized.endsWith('\\')) {
    normalized = normalized.replace(/\\+$/, '');
  }
  return normalized;
}

export function assertContained(
  root: Buffer,
  targetPath: Buffer,
  targetPlatform: NodeJS.Platform = platform(),
  pathSep: string = sep,
): void {
  if (targetPlatform === 'win32') {
    const rootNorm = normalizeWindowsPathForContainment(root);
    const targetNorm = normalizeWindowsPathForContainment(targetPath);
    if (targetNorm === rootNorm) return;
    const rootPrefix = rootNorm.endsWith('\\') ? rootNorm : `${rootNorm}\\`;
    if (!targetNorm.startsWith(rootPrefix)) {
      throw new DaemonHttpError(403, 'PATH_OUTSIDE_WORKSPACE', 'The path points outside the workspace.');
    }
    const relTail = targetNorm.slice(rootPrefix.length);
    for (const segment of relTail.split('\\')) {
      if (isDotGitSegment(segment, targetPlatform)) {
        throw new DaemonHttpError(403, 'PATH_OUTSIDE_WORKSPACE', 'The path points outside the workspace.');
      }
    }
    return;
  }

  // Linux & macOS: realpath already returns the canonical on-disk casing, so enforce strict
  // case-sensitive prefix containment (safe on both case-insensitive and case-sensitive APFS/POSIX
  // volumes) while keeping fail-closed case-insensitive .git/.GIT segment blocking on darwin.
  const sepByte = pathSep.charCodeAt(0);
  if (targetPath.equals(root)) return;
  if (
    !targetPath.subarray(0, root.length).equals(root) ||
    (root[root.length - 1] !== sepByte && targetPath[root.length] !== sepByte)
  ) {
    throw new DaemonHttpError(403, 'PATH_OUTSIDE_WORKSPACE', 'The path points outside the workspace.');
  }
  const relOffset = root[root.length - 1] === sepByte ? root.length : root.length + 1;
  if (hasDotGitBufferSegment(targetPath.subarray(relOffset), sepByte, targetPlatform)) {
    throw new DaemonHttpError(403, 'PATH_OUTSIDE_WORKSPACE', 'The path points outside the workspace.');
  }
}

function withTrailingSeparator(directory: Buffer, rt: ResolvedWorkspaceFilesRuntime): Buffer {
  return directory[directory.length - 1] === rt.sepByte ? directory : Buffer.concat([directory, rt.sepBuffer]);
}

function canonicalPath(path: Buffer, rt: ResolvedWorkspaceFilesRuntime): Promise<Buffer> {
  return rt.realpath(path, { encoding: 'buffer' });
}

async function resolveTarget(
  root: string,
  path: string,
  rt: ResolvedWorkspaceFilesRuntime,
): Promise<WorkspaceTarget> {
  let rootBytes: Buffer;
  let rootStats: BigIntStats;
  try {
    rootBytes = await canonicalPath(Buffer.from(root), rt);
    rootStats = await rt.stat(rootBytes, { bigint: true });
    if (!rootStats.isDirectory()) throw missingPath(true);
  } catch (error) {
    throw filesystemError(error, true);
  }

  const targetBytes = path
    ? await canonicalPath(
        Buffer.concat([withTrailingSeparator(rootBytes, rt), Buffer.from(path.replaceAll('/', rt.sep))]),
        rt,
      )
    : rootBytes;
  assertContained(rootBytes, targetBytes, rt.platform, rt.sep);
  const stats = targetBytes.equals(rootBytes) ? rootStats : await rt.stat(targetBytes, { bigint: true });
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

async function verifyNamedTarget(
  root: Buffer,
  path: Buffer,
  expected: BigIntStats,
  rt: ResolvedWorkspaceFilesRuntime,
): Promise<void> {
  assertContained(root, await canonicalPath(path, rt), rt.platform, rt.sep);
  const actual = await rt.lstat(path, { bigint: true });
  if (expected.isDirectory() && !actual.isDirectory()) throw unverifiedPath();
  assertSameFile(expected, actual);
}

function procFdPath(handle: FileHandle): Buffer {
  return Buffer.from(`/proc/self/fd/${handle.fd}`);
}

async function verifyProcTarget(
  root: Buffer,
  fdPath: Buffer,
  rt: ResolvedWorkspaceFilesRuntime,
): Promise<void> {
  const openedPath = await rt.readlink(fdPath, { encoding: 'buffer' }).catch(() => { throw unverifiedPath(); });
  assertContained(root, openedPath, rt.platform, rt.sep);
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

function queryName(rawName: Buffer, targetPlatform: NodeJS.Platform): string | undefined {
  try {
    const decoded = pathDecoder.decode(rawName);
    if (
      decoded &&
      decoded !== '.' &&
      validPathSegment(decoded, targetPlatform) &&
      Buffer.from(decoded, 'utf8').equals(rawName)
    ) {
      return decoded;
    }
  } catch {
    // Lossy display names must never become query paths.
  }
}

function unavailableEntry(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'EACCES' || code === 'EPERM';
}

async function statEntry(
  prefix: Buffer,
  rawName: Buffer,
  rt: ResolvedWorkspaceFilesRuntime,
): Promise<BigIntStats | undefined> {
  try {
    return await rt.lstat(Buffer.concat([prefix, rawName]), { bigint: true });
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

async function directoryCandidates(
  dirPath: Buffer,
  prefix: Buffer,
  rt: ResolvedWorkspaceFilesRuntime,
): Promise<DirectoryCandidate[]> {
  let dirents: Dirent<Buffer>[];
  try {
    dirents = await rt.readdir(dirPath, { withFileTypes: true, encoding: 'buffer' });
  } catch (error) {
    // Node may lstat entries with unknown types itself. Read names from the same directory
    // when one of those lookups fails so each child can be checked independently.
    if ((error as NodeJS.ErrnoException)?.syscall !== 'lstat' || !unavailableEntry(error)) throw error;
    const names = (await rt.readdir(dirPath, { encoding: 'buffer' })).filter(
      (name) => !isDotGitBuffer(name, rt.platform),
    );
    return collectEntries(names, names.length, async (rawName) => {
      const stats = await statEntry(prefix, rawName, rt);
      const kind = stats && entryKind(stats);
      if (kind) return { rawName, name: rawName.toString('utf8'), kind, stats };
    });
  }

  const candidates: DirectoryCandidate[] = [];
  for (const dirent of dirents) {
    const kind = entryKind(dirent);
    if (kind && !isDotGitBuffer(dirent.name, rt.platform)) {
      candidates.push({ rawName: dirent.name, name: dirent.name.toString('utf8'), kind });
    }
  }
  return candidates;
}

async function directoryEntry(
  prefix: Buffer,
  path: string,
  { rawName, name, kind, stats }: DirectoryCandidate,
  rt: ResolvedWorkspaceFilesRuntime,
): Promise<WorkspaceFileEntry | undefined> {
  const info = stats ?? await statEntry(prefix, rawName, rt);
  if (!info || entryKind(info) !== kind) return undefined;

  const nameForQuery = queryName(rawName, rt.platform);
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
  dirPath: Buffer,
  path: string,
  limit: number,
  rt: ResolvedWorkspaceFilesRuntime,
): Promise<DirectoryListing> {
  const prefix = withTrailingSeparator(dirPath, rt);
  const candidates = await directoryCandidates(dirPath, prefix, rt);
  candidates.sort((left, right) =>
    Number(right.kind === 'directory') - Number(left.kind === 'directory') ||
    compareNames(left.name, right.name) || Buffer.compare(left.rawName, right.rawName),
  );

  const entries = await collectEntries(candidates, limit + 1, (entry) => directoryEntry(prefix, path, entry, rt));
  const truncated = entries.length > limit;
  if (truncated) entries.pop();
  return { entries, truncated };
}

export async function listWorkspaceFiles(
  scope: WorkspaceFileScope,
  input?: string,
  maxEntries?: number,
  runtime?: WorkspaceFilesRuntime,
): Promise<WorkspaceFilesResponse> {
  const rt = resolveRuntime(runtime);
  const path = relativePath(input, false, rt.platform);
  const limit = boundedLimit(maxEntries, DEFAULT_MAX_ENTRIES, HARD_MAX_ENTRIES);
  try {
    const target = await resolveTarget(scope.rootPath, path, rt);
    requireDirectory(target.stats);

    if (rt.platform === 'linux' && constants.O_DIRECTORY && constants.O_NOFOLLOW) {
      const handle = await rt.open(target.targetBytes, READ_FLAGS | constants.O_DIRECTORY);
      try {
        const fdPath = procFdPath(handle);
        await verifyProcTarget(target.rootBytes, fdPath, rt);
        assertSameFile(target.stats, await handle.stat({ bigint: true }));

        let listing: DirectoryListing;
        try {
          listing = await enumerateDirectory(fdPath, path, limit, rt);
        } finally {
          await verifyProcTarget(target.rootBytes, fdPath, rt);
        }
        return { ...scope, rootPath: target.rootBytes.toString('utf8'), path, ...listing, generatedAt: new Date().toISOString() };
      } finally {
        await handle.close();
      }
    }

    // macOS / Windows (non-Linux): avoid open(dir, O_DIRECTORY) which is unsupported on Windows,
    // and bracket directory enumeration with pre/post verifyNamedTarget (realpath containment + lstat identity).
    await verifyNamedTarget(target.rootBytes, target.targetBytes, target.stats, rt);
    let listing: DirectoryListing;
    try {
      listing = await enumerateDirectory(target.targetBytes, path, limit, rt);
    } finally {
      await verifyNamedTarget(target.rootBytes, target.targetBytes, target.stats, rt);
    }
    return { ...scope, rootPath: target.rootBytes.toString('utf8'), path, ...listing, generatedAt: new Date().toISOString() };
  } catch (error) {
    throw filesystemError(error);
  }
}

function decodePreview(
  buffer: Buffer,
  length: number,
  limit: number,
  reachedEof: boolean,
): string | null {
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
  offsetBytes?: number,
  runtime?: WorkspaceFilesRuntime,
): Promise<WorkspaceFileContentResponse> {
  const rt = resolveRuntime(runtime);
  const path = relativePath(input, true, rt.platform);
  const limit = boundedLimit(maxBytes, DEFAULT_MAX_BYTES, HARD_MAX_BYTES);
  const offset = normalizeOffsetBytes(offsetBytes);
  try {
    const target = await resolveTarget(scope.rootPath, path, rt);
    requireRegularFile(target.stats);
    const handle = await rt.open(target.targetBytes, READ_FLAGS);
    try {
      const stats = await handle.stat({ bigint: true });
      const fdPath = rt.platform === 'linux' ? procFdPath(handle) : undefined;
      if (fdPath) await verifyProcTarget(target.rootBytes, fdPath, rt);
      else await verifyNamedTarget(target.rootBytes, target.targetBytes, stats, rt);
      requireRegularFile(stats);
      assertSameFile(target.stats, stats);

      const buffer = Buffer.allocUnsafe(limit + 4);
      let length = 0;
      let reachedEof = false;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, offset + length);
        if (bytesRead === 0) {
          reachedEof = true;
          break;
        }
        length += bytesRead;
      }
      // A full lookahead buffer alone does not tell us whether the file ended there.
      if (!reachedEof) reachedEof = (await handle.read(new Uint8Array(1), 0, 1, offset + length)).bytesRead === 0;
      if (fdPath) await verifyProcTarget(target.rootBytes, fdPath, rt);
      else await verifyNamedTarget(target.rootBytes, target.targetBytes, stats, rt);
      const rawTruncated = length > limit;
      const decoded = decodePreview(buffer, length, limit, reachedEof);
      let content = decoded;
      let nextOffsetBytes = offset;
      if (content !== null) {
        let consumedBytes = Buffer.byteLength(content, 'utf8');
        if (
          rawTruncated &&
          consumedBytes > 1 &&
          content.endsWith('\r') &&
          consumedBytes < length &&
          buffer[consumedBytes] === 0x0a
        ) {
          content = content.slice(0, -1);
          consumedBytes -= 1;
        }
        nextOffsetBytes = offset + consumedBytes;
      }
      return {
        ...scope,
        rootPath: target.rootBytes.toString('utf8'),
        path,
        name: posix.basename(path),
        sizeBytes: Number(stats.size),
        modifiedAt: stats.mtime.toISOString(),
        isBinary: content === null,
        content,
        truncated: rawTruncated,
        offsetBytes: offset,
        nextOffsetBytes,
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

export interface SearchWorkspaceFilesOptions {
  path?: string;
  limit?: number;
  signal?: AbortSignal;
  runtime?: WorkspaceFilesRuntime;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error &&
      (error.name === 'AbortError' || (error as NodeJS.ErrnoException).code === 'ABORT_ERR'))
  );
}

function createAbortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function normalizeSafeSearchRelativePath(raw: string, targetPlatform: NodeJS.Platform): string | null {
  if (!raw || raw.startsWith('/') || raw.endsWith('/')) return null;
  const segments = raw.split('/');
  for (const segment of segments) {
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      isDotGitSegment(segment, targetPlatform) ||
      !validPathSegment(segment, targetPlatform)
    ) {
      return null;
    }
  }
  return segments.join('/');
}

function runGitLsFiles(
  cwd: string,
  targetPlatform: NodeJS.Platform,
  signal?: AbortSignal,
): Promise<{ paths: string[] } | { fallback: true }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(createAbortError());
      return;
    }
    execFile(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      {
        cwd,
        encoding: 'buffer',
        maxBuffer: GIT_LS_FILES_MAX_BUFFER,
        timeout: GIT_LS_FILES_TIMEOUT_MS,
        signal,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      },
      (error, stdout, stderr) => {
        if (error) {
          if (signal?.aborted || isAbortError(error)) {
            rejectPromise(error);
            return;
          }
          const code = (error as NodeJS.ErrnoException).code;
          const stderrText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '');
          const exitCode = typeof (error as { status?: unknown; code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : undefined;
          if (
            code === 'ENOENT' ||
            exitCode === 128 ||
            /not a git repository/i.test(stderrText)
          ) {
            resolvePromise({ fallback: true });
            return;
          }
          resolvePromise({ fallback: true });
          return;
        }

        const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '');
        const paths: string[] = [];
        const seen = new Set<string>();
        let start = 0;
        for (let i = 0; i <= outBuf.length; i += 1) {
          if (i === outBuf.length || outBuf[i] === 0) {
            if (i > start) {
              const slice = outBuf.subarray(start, i);
              try {
                const decoded = pathDecoder.decode(slice);
                if (Buffer.from(decoded, 'utf8').equals(slice)) {
                  const normalized = normalizeSafeSearchRelativePath(decoded, targetPlatform);
                  if (normalized && !seen.has(normalized)) {
                    seen.add(normalized);
                    paths.push(normalized);
                  }
                }
              } catch {
                // Skip non-UTF-8 paths that cannot be queried losslessly.
              }
            }
            start = i + 1;
          }
        }
        resolvePromise({ paths });
      },
    );
  });
}

async function walkWorkspaceFilesForSearch(
  rootBytes: Buffer,
  startDirBytes: Buffer,
  rt: ResolvedWorkspaceFilesRuntime,
  signal?: AbortSignal,
): Promise<{ paths: string[]; truncated: boolean }> {
  const paths: string[] = [];
  let scanned = 0;
  let truncated = false;

  const queue: Array<{ dirBytes: Buffer; relPrefix: string; depth: number }> = [
    { dirBytes: startDirBytes, relPrefix: '', depth: 0 },
  ];

  while (queue.length > 0) {
    if (signal?.aborted) throw createAbortError();
    const current = queue.shift()!;
    let dirents: Dirent<Buffer>[];
    try {
      dirents = await rt.readdir(current.dirBytes, { withFileTypes: true, encoding: 'buffer' });
    } catch {
      continue;
    }

    for (const dirent of dirents) {
      if (signal?.aborted) throw createAbortError();
      scanned += 1;
      if (scanned > WALK_MAX_SCANNED_ENTRIES) {
        truncated = true;
        return { paths, truncated };
      }

      const safeName = queryName(dirent.name, rt.platform);
      if (!safeName) continue;

      if (dirent.isDirectory()) {
        const normalizedDirName = isCaseInsensitivePlatform(rt.platform) ? safeName.toLowerCase() : safeName;
        if (WALK_SKIP_DIR_NAMES.has(normalizedDirName)) continue;
        if (current.depth >= WALK_MAX_DEPTH) {
          truncated = true;
          continue;
        }
        const childDirBytes = Buffer.concat([withTrailingSeparator(current.dirBytes, rt), dirent.name]);
        try {
          const canonicalChild = await canonicalPath(childDirBytes, rt);
          assertContained(rootBytes, canonicalChild, rt.platform, rt.sep);
          queue.push({
            dirBytes: canonicalChild,
            relPrefix: current.relPrefix ? `${current.relPrefix}/${safeName}` : safeName,
            depth: current.depth + 1,
          });
        } catch {
          // Skip inaccessible or escaping directories.
        }
        continue;
      }

      if (dirent.isFile() || dirent.isSymbolicLink()) {
        if (isDotGitSegment(safeName, rt.platform)) continue;
        const relPath = current.relPrefix ? `${current.relPrefix}/${safeName}` : safeName;
        paths.push(relPath);
      }
    }
  }

  return { paths, truncated };
}

function rankSearchPath(relPath: string, queryLower: string, tokens: readonly string[]): number | null {
  const lowerPath = relPath.toLocaleLowerCase('en');
  for (const token of tokens) {
    if (!lowerPath.includes(token)) return null;
  }
  const baseLower = posix.basename(relPath).toLocaleLowerCase('en');
  if (baseLower === queryLower) return 0;
  if (baseLower.startsWith(queryLower)) return 1;
  if (baseLower.includes(queryLower) || tokens.every((token) => baseLower.includes(token))) return 2;
  if (lowerPath.includes(queryLower)) return 3;
  return 4;
}

async function isSafeSearchFileMatch(
  rootBytes: Buffer,
  relPath: string,
  rt: ResolvedWorkspaceFilesRuntime,
): Promise<boolean> {
  try {
    const candidateBytes = Buffer.concat([
      withTrailingSeparator(rootBytes, rt),
      Buffer.from(relPath.replaceAll('/', rt.sep)),
    ]);
    const resolved = await canonicalPath(candidateBytes, rt);
    assertContained(rootBytes, resolved, rt.platform, rt.sep);
    const stats = await rt.stat(resolved, { bigint: true });
    return stats.isFile();
  } catch {
    return false;
  }
}

export async function searchWorkspaceFiles(
  scope: WorkspaceFileScope,
  rawQuery?: string,
  options: SearchWorkspaceFilesOptions = {},
): Promise<WorkspaceFileSearchResponse> {
  const rt = resolveRuntime(options.runtime);
  const baseSubpath = relativePath(options.path ?? '', false, rt.platform);
  const limit = boundedLimit(options.limit, DEFAULT_SEARCH_LIMIT, HARD_SEARCH_LIMIT);

  if (typeof rawQuery === 'string' && (rawQuery.length > MAX_SEARCH_QUERY_LENGTH || /\p{Cc}/u.test(rawQuery))) {
    throw new DaemonHttpError(400, 'INVALID_QUERY', 'Invalid file search query.');
  }

  try {
    const target = await resolveTarget(scope.rootPath, baseSubpath, rt);
    requireDirectory(target.stats);
    const rootPath = target.rootBytes.toString('utf8');
    const query = (rawQuery ?? '').trim();
    if (!query) {
      return {
        ...scope,
        rootPath,
        query: '',
        matches: [],
        truncated: false,
        source: 'git',
        generatedAt: new Date().toISOString(),
      };
    }

    const targetDirPath = target.targetBytes.toString('utf8');
    let source: WorkspaceFileSearchSource = 'git';
    let rawPaths: string[];
    let sourceTruncated = false;

    const gitResult = await runGitLsFiles(targetDirPath, rt.platform, options.signal);
    if ('fallback' in gitResult) {
      source = 'walk';
      const walked = await walkWorkspaceFilesForSearch(target.rootBytes, target.targetBytes, rt, options.signal);
      rawPaths = walked.paths;
      sourceTruncated = walked.truncated;
    } else {
      rawPaths = gitResult.paths;
    }

    if (options.signal?.aborted) throw createAbortError();

    const queryLower = query.toLocaleLowerCase('en');
    const tokens = queryLower.split(/\s+/).filter(Boolean);
    const ranked: Array<{ path: string; rank: number }> = [];
    const seenPaths = new Set<string>();

    for (const rel of rawPaths) {
      const fullRel = baseSubpath ? `${baseSubpath}/${rel}` : rel;
      if (seenPaths.has(fullRel)) continue;
      seenPaths.add(fullRel);
      const rank = rankSearchPath(fullRel, queryLower, tokens);
      if (rank !== null) {
        ranked.push({ path: fullRel, rank });
      }
    }

    ranked.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || compareNames(a.path, b.path));

    const matches: WorkspaceFileSearchMatch[] = [];
    let hasMore = false;

    for (let offset = 0; offset < ranked.length && !hasMore; offset += SEARCH_VERIFY_BATCH_SIZE) {
      if (options.signal?.aborted) throw createAbortError();
      const batch = ranked.slice(offset, offset + SEARCH_VERIFY_BATCH_SIZE);
      const checks = await Promise.all(
        batch.map((candidate) => isSafeSearchFileMatch(target.rootBytes, candidate.path, rt)),
      );
      for (let i = 0; i < batch.length; i += 1) {
        if (!checks[i]) continue;
        if (matches.length >= limit) {
          hasMore = true;
          break;
        }
        const matchPath = batch[i]!.path;
        const dir = posix.dirname(matchPath);
        matches.push({
          path: matchPath,
          name: posix.basename(matchPath),
          dir: dir === '.' ? '' : dir,
        });
      }
    }

    return {
      ...scope,
      rootPath,
      query,
      matches,
      truncated: hasMore || sourceTruncated,
      source,
      generatedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw filesystemError(error);
  }
}
