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

function decodePreview(
  buffer: Buffer,
  length: number,
  limit: number,
  reachedEof: boolean,
  isContinuation = false,
): string | null {
  const sampleLength = Math.min(length, BINARY_SAMPLE_BYTES);
  let controls = 0;
  for (let i = 0; i < sampleLength; i++) {
    const byte = buffer[i];
    if (byte === 0) return null;
    if (byte === 0x7f || (byte < 0x20 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13)) controls++;
  }
  if (controls > sampleLength * 0.1) return null;

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: !isContinuation });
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
): Promise<WorkspaceFileContentResponse> {
  const path = relativePath(input, true);
  const limit = boundedLimit(maxBytes, DEFAULT_MAX_BYTES, HARD_MAX_BYTES);
  const offset = normalizeOffsetBytes(offsetBytes);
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
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, offset + length);
        if (bytesRead === 0) {
          reachedEof = true;
          break;
        }
        length += bytesRead;
      }
      // A full lookahead buffer alone does not tell us whether the file ended there.
      if (!reachedEof) reachedEof = (await handle.read(new Uint8Array(1), 0, 1, offset + length)).bytesRead === 0;
      if (fdPath) await verifyProcTarget(target.rootBytes, fdPath);
      else await verifyNamedTarget(target.rootBytes, target.targetBytes, stats);
      const rawTruncated = length > limit;
      const decoded = decodePreview(buffer, length, limit, reachedEof, offset > 0);
      let content = decoded;
      let nextOffsetBytes = offset;
      if (content !== null) {
        const bomBytes =
          offset === 0 && length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
            ? 3
            : 0;
        let consumedBytes = bomBytes + Buffer.byteLength(content, 'utf8');
        if (rawTruncated && content.endsWith('\r') && consumedBytes < length && buffer[consumedBytes] === 0x0a) {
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

function normalizeSafeSearchRelativePath(raw: string): string | null {
  if (!raw || raw.startsWith('/') || raw.endsWith('/')) return null;
  const segments = raw.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment === '.git' || !validPathSegment(segment)) {
      return null;
    }
  }
  return segments.join('/');
}

function runGitLsFiles(
  cwd: string,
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
                  const normalized = normalizeSafeSearchRelativePath(decoded);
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
      dirents = await readdir(current.dirBytes, { withFileTypes: true, encoding: 'buffer' });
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

      const safeName = queryName(dirent.name);
      if (!safeName) continue;

      if (dirent.isDirectory()) {
        if (WALK_SKIP_DIR_NAMES.has(safeName)) continue;
        if (current.depth >= WALK_MAX_DEPTH) {
          truncated = true;
          continue;
        }
        const childDirBytes = Buffer.concat([withTrailingSeparator(current.dirBytes), dirent.name]);
        try {
          const canonicalChild = await canonicalPath(childDirBytes);
          assertContained(rootBytes, canonicalChild);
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

async function isSafeSearchFileMatch(rootBytes: Buffer, relPath: string): Promise<boolean> {
  try {
    const candidateBytes = Buffer.concat([
      withTrailingSeparator(rootBytes),
      Buffer.from(relPath.replaceAll('/', sep)),
    ]);
    const resolved = await canonicalPath(candidateBytes);
    assertContained(rootBytes, resolved);
    const stats = await stat(resolved, { bigint: true });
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
  const baseSubpath = relativePath(options.path ?? '');
  const limit = boundedLimit(options.limit, DEFAULT_SEARCH_LIMIT, HARD_SEARCH_LIMIT);

  if (typeof rawQuery === 'string' && (rawQuery.length > MAX_SEARCH_QUERY_LENGTH || /\p{Cc}/u.test(rawQuery))) {
    throw new DaemonHttpError(400, 'INVALID_QUERY', 'Invalid file search query.');
  }

  try {
    const target = await resolveTarget(scope.rootPath, baseSubpath);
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

    const gitResult = await runGitLsFiles(targetDirPath, options.signal);
    if ('fallback' in gitResult) {
      source = 'walk';
      const walked = await walkWorkspaceFilesForSearch(target.rootBytes, target.targetBytes, options.signal);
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
        batch.map((candidate) => isSafeSearchFileMatch(target.rootBytes, candidate.path)),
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
