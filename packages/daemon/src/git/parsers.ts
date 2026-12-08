import type {
  DiffHunk,
  DiffLine,
  GitChangeFileStatus,
  TaskDiffFile,
  WorkspaceGitCommitSummary,
} from '@24hours/shared';
import { DaemonHttpError } from '../errors.js';

export const FULL_GIT_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

const MISSING_GIT_OBJECT_PATTERN =
  /could not fetch|promisor|lazy fetch|bad object|unable to read|could not read|missing (?:blob|tree|object)|invalid object|did not send all necessary objects/i;

export function isMissingGitObjectError(stderr: string): boolean {
  return MISSING_GIT_OBJECT_PATTERN.test(stderr);
}

export interface ParsedGitNumstatEntry {
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export interface ParsedGitNameStatusEntry {
  rawStatus: string;
  indexStatus: string;
  status: GitChangeFileStatus;
  path: string;
  oldPath?: string;
}

const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

export function validateCommitSha(rawSha: string): string {
  if (!COMMIT_SHA_PATTERN.test(rawSha)) {
    throw new DaemonHttpError(
      400,
      'INVALID_COMMIT_SHA',
      'Commit SHA must be a 7 to 64 character hexadecimal string.',
    );
  }
  return rawSha.toLowerCase();
}

export function parseRawCommitHeaderParents(rawCommitObject: string): string[] {
  const parents: string[] = [];
  const normalized = rawCommitObject.replace(/\r\n/g, '\n');
  for (const line of normalized.split('\n')) {
    if (line === '') break;
    if (line.startsWith('parent ')) {
      const oid = line.slice('parent '.length).trim().toLowerCase();
      if (FULL_GIT_OID.test(oid)) {
        parents.push(oid);
      }
    }
  }
  return parents;
}

export function parseCatFileCommitParentsBatch(buf: Buffer): Map<string, string[]> {
  const parentsBySha = new Map<string, string[]>();
  let offset = 0;

  while (offset < buf.length) {
    const nlIdx = buf.indexOf(0x0a, offset);
    if (nlIdx === -1) break;
    const headerLine = buf.subarray(offset, nlIdx).toString('utf8').replace(/\r$/, '');
    offset = nlIdx + 1;

    const match = headerLine.match(/^([0-9a-f]{40}|[0-9a-f]{64}) commit (\d+)$/i);
    if (!match) {
      // Missing or non-commit entry (`<oid> missing`) has no payload body.
      continue;
    }

    const oid = match[1]!.toLowerCase();
    const byteSize = Number.parseInt(match[2]!, 10);
    if (!Number.isSafeInteger(byteSize) || byteSize < 0 || offset + byteSize > buf.length) {
      break;
    }

    const payload = buf.subarray(offset, offset + byteSize).toString('utf8');
    parentsBySha.set(oid, parseRawCommitHeaderParents(payload));
    offset += byteSize;
    // Skip trailing newline after object payload
    if (offset < buf.length && buf[offset] === 0x0a) {
      offset += 1;
    }
  }

  return parentsBySha;
}

/**
 * Parses NUL-delimited `git ... --numstat -z` output cleanly, preserving spaces,
 * UTF-8 characters, binary markers (`-`), and renames (`add\tdel\t\0old\0new\0`).
 */
export function parseGitNumstatZ(rawStdout: string): ParsedGitNumstatEntry[] {
  if (!rawStdout) return [];
  const cleaned = rawStdout.replace(/^\r?\n/, '');
  if (!cleaned) return [];

  const tokens = cleaned.split('\0');
  const entries: ParsedGitNumstatEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const match = token.match(/^(\d+|-)\t(\d+|-)\t([\s\S]*)$/);
    if (!match) continue;

    const addStr = match[1]!;
    const delStr = match[2]!;
    const pathPart = match[3] ?? '';
    const isBinary = addStr === '-' || delStr === '-';
    const additions = isBinary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = isBinary ? 0 : Number.parseInt(delStr, 10) || 0;

    if (pathPart === '') {
      const oldPath = tokens[i + 1] ?? '';
      const newPath = tokens[i + 2] ?? '';
      i += 2;
      if (!newPath) continue;
      entries.push({
        path: newPath,
        ...(oldPath && oldPath !== newPath ? { oldPath } : {}),
        additions,
        deletions,
        isBinary,
      });
    } else {
      entries.push({
        path: pathPart,
        additions,
        deletions,
        isBinary,
      });
    }
  }

  return entries;
}

/**
 * Parses NUL-delimited `git diff-tree ... --name-status -z` output cleanly.
 */
export function parseGitNameStatusZ(rawStdout: string): ParsedGitNameStatusEntry[] {
  if (!rawStdout) return [];
  const tokens = rawStdout.split('\0');
  const entries: ParsedGitNameStatusEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const rawStatus = tokens[i];
    if (!rawStatus) continue;
    const code = rawStatus[0] ?? 'M';
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 2;
      if (!newPath) continue;
      entries.push({
        rawStatus,
        indexStatus: code,
        status: 'renamed',
        path: newPath,
        ...(oldPath && oldPath !== newPath ? { oldPath } : {}),
      });
    } else {
      const filePath = tokens[i + 1];
      i += 1;
      if (!filePath) continue;
      let status: GitChangeFileStatus = 'modified';
      if (code === 'A') status = 'added';
      else if (code === 'D') status = 'deleted';
      else if (code === 'U') status = 'conflicted';
      entries.push({
        rawStatus,
        indexStatus: code,
        status,
        path: filePath,
      });
    }
  }

  return entries;
}

function splitFirstN(input: string, delimiter: string, count: number): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < count; i += 1) {
    const idx = input.indexOf(delimiter, start);
    if (idx === -1) {
      parts.push(input.slice(start));
      return parts;
    }
    parts.push(input.slice(start, idx));
    start = idx + delimiter.length;
  }
  parts.push(input.slice(start));
  return parts;
}

export function parseCommitMetadataFields(rawMeta: string): WorkspaceGitCommitSummary | null {
  const trimmedMeta = rawMeta.endsWith('\x1f') ? rawMeta.slice(0, -1) : rawMeta;
  const fields = splitFirstN(trimmedMeta, '\x1f', 7);
  if (fields.length < 7) return null;

  const sha = (fields[0] ?? '').trim().toLowerCase();
  if (!FULL_GIT_OID.test(sha)) return null;

  const shortShaVal = (fields[1] ?? '').trim() || sha.slice(0, 7);
  const authorName = fields[2] ?? '';
  const authorEmail = fields[3] ?? '';
  const authoredAt = (fields[4] ?? '').trim();
  const parentsRaw = (fields[5] ?? '').trim();
  const parents = parentsRaw
    ? parentsRaw.split(/\s+/).map((p) => p.toLowerCase()).filter(Boolean)
    : [];
  const subject = fields[6] ?? '';
  const body = (fields[7] ?? '').replace(/\r\n/g, '\n').trimEnd();

  return {
    sha,
    shortSha: shortShaVal,
    subject,
    body,
    authorName,
    authorEmail,
    authoredAt,
    parents,
    isMerge: parents.length > 1,
  };
}

/**
 * Parses `git log --diff-merges=first-parent --numstat -z --format='%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%P%x1f%s%x1f%b%x1f'`
 * without breaking on newlines, quotes, tabs, or special characters in commit messages or filenames.
 */
export function parseGitLogWithNumstatZ(
  rawStdout: string,
  options: { includeStats?: boolean } = {},
): WorkspaceGitCommitSummary[] {
  const includeStats = options.includeStats !== false;
  if (!rawStdout) return [];
  const records = rawStdout.split(/(?:^|\0)\x1e(?=(?:[0-9a-f]{40}|[0-9a-f]{64})\x1f)/i);
  const commits: WorkspaceGitCommitSummary[] = [];

  for (const record of records) {
    if (!record) continue;
    const nulIdx = record.indexOf('\0');
    const metaPart = nulIdx >= 0 ? record.slice(0, nulIdx) : record;
    const numstatPart = nulIdx >= 0 ? record.slice(nulIdx + 1) : '';

    const summary = parseCommitMetadataFields(metaPart);
    if (!summary) continue;

    if (!includeStats) {
      commits.push(summary);
      continue;
    }

    const stats = parseGitNumstatZ(numstatPart);
    let additions = 0;
    let deletions = 0;
    for (const stat of stats) {
      additions += stat.additions;
      deletions += stat.deletions;
    }

    commits.push({
      ...summary,
      filesChanged: stats.length,
      additions,
      deletions,
    });
  }

  return commits;
}

export interface ParsedPorcelainEntry {
  path: string;
  oldPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  status: GitChangeFileStatus;
  staged: boolean;
  unstaged: boolean;
}

/**
 * Parses NUL-delimited `git status --porcelain=v1 -z` output cleanly,
 * preserving spaces, quotes, and non-ASCII filenames without escaping ambiguity.
 */
export function parseGitPorcelainZ(rawStdout: string): ParsedPorcelainEntry[] {
  if (!rawStdout) return [];
  const tokens = rawStdout.split('\0');
  const entries: ParsedPorcelainEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const indexStatus = token[0] ?? ' ';
    const worktreeStatus = token[1] ?? ' ';
    const filePath = token.slice(3);
    if (!filePath) continue;

    let oldPath: string | undefined;
    if (
      indexStatus === 'R' ||
      indexStatus === 'C' ||
      worktreeStatus === 'R' ||
      worktreeStatus === 'C'
    ) {
      const nextToken = tokens[i + 1];
      if (nextToken !== undefined) {
        oldPath = nextToken;
        i += 1;
      }
    }

    const pair = `${indexStatus}${worktreeStatus}`;
    let status: GitChangeFileStatus = 'modified';
    if (
      indexStatus === 'U' ||
      worktreeStatus === 'U' ||
      pair === 'AA' ||
      pair === 'DD'
    ) {
      status = 'conflicted';
    } else if (pair === '??') {
      status = 'untracked';
    } else if (
      indexStatus === 'R' ||
      worktreeStatus === 'R' ||
      indexStatus === 'C' ||
      worktreeStatus === 'C'
    ) {
      status = 'renamed';
    } else if (indexStatus === 'A' || worktreeStatus === 'A') {
      status = 'added';
    } else if (indexStatus === 'D' || worktreeStatus === 'D') {
      status = 'deleted';
    }

    const staged = indexStatus !== ' ' && indexStatus !== '?';
    const unstaged = worktreeStatus !== ' ';

    entries.push({
      path: filePath,
      ...(oldPath ? { oldPath } : {}),
      indexStatus,
      worktreeStatus,
      status,
      staged,
      unstaged,
    });
  }

  return entries;
}

function unquoteGitPath(raw: string): string {
  const cleaned = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  if (cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"')) {
    const inner = cleaned.slice(1, -1);
    return inner.replace(/\\(["\\tnr])/g, (_m, ch: string) => {
      switch (ch) {
        case 't':
          return '\t';
        case 'n':
          return '\n';
        case 'r':
          return '\r';
        default:
          return ch;
      }
    });
  }
  return cleaned;
}

function parseDiffGitHeaderPaths(line: string): { oldPath: string; newPath: string } | null {
  const prefix = 'diff --git ';
  if (!line.startsWith(prefix)) return null;
  const rest = line.slice(prefix.length).replace(/\r$/, '');

  // Quoted paths: "a/..." "b/..."
  const quotedMatch = rest.match(/^"a\/((?:[^"\\]|\\.)+)"\s+"b\/((?:[^"\\]|\\.)+)"$/);
  if (quotedMatch) {
    return {
      oldPath: unquoteGitPath(`"${quotedMatch[1]}"`),
      newPath: unquoteGitPath(`"${quotedMatch[2]}"`),
    };
  }

  // Mixed or unquoted paths
  const bMarkerIdx = rest.lastIndexOf(' b/');
  if (rest.startsWith('a/') && bMarkerIdx > 2) {
    const candidateOld = rest.slice(2, bMarkerIdx);
    const candidateNew = rest.slice(bMarkerIdx + 3);
    // If file wasn't renamed, old and new halves match verbatim even with spaces in filename
    if (candidateOld === candidateNew) {
      return { oldPath: candidateOld, newPath: candidateNew };
    }
    return { oldPath: unquoteGitPath(candidateOld), newPath: unquoteGitPath(candidateNew) };
  }

  const genericMatch = rest.match(/^(?:"a\/(.+)"|a\/(\S+))\s+(?:"b\/(.+)"|b\/(\S+))$/);
  if (genericMatch) {
    return {
      oldPath: unquoteGitPath(genericMatch[1] ? `"${genericMatch[1]}"` : genericMatch[2] ?? ''),
      newPath: unquoteGitPath(genericMatch[3] ? `"${genericMatch[3]}"` : genericMatch[4] ?? ''),
    };
  }

  return null;
}

function stripDiffPrefixPath(raw: string, expectedPrefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(raw);
  if (unquoted.startsWith(expectedPrefix)) {
    return unquoted.slice(expectedPrefix.length);
  }
  return unquoted;
}

/**
 * Parses `git diff --no-color --unified=3` output into structured `TaskDiffFile[]` entries
 * with accurate old/new line numbers, hunk coordinates, rename/status tracking, and binary detection.
 */
export function parseUnifiedDiff(rawDiff: string): TaskDiffFile[] {
  if (!rawDiff || rawDiff.trim().length === 0) {
    return [];
  }

  const lines = rawDiff.replace(/\r\n/g, '\n').split('\n');
  // Drop a single trailing empty element caused by final newline
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const files: TaskDiffFile[] = [];
  let currentFile:
    | (TaskDiffFile & {
        _headerOldPath?: string;
      })
    | null = null;
  let currentHunk: DiffHunk | null = null;
  let curOldLine = 0;
  let curNewLine = 0;

  const finalizeCurrentFile = () => {
    if (!currentFile) return;
    if (currentFile.isBinary) {
      currentFile.hunks = [];
      currentFile.additions = 0;
      currentFile.deletions = 0;
    }
    const { _headerOldPath: _unused, ...cleanFile } = currentFile;
    if (cleanFile.oldPath && cleanFile.oldPath === cleanFile.path) {
      delete cleanFile.oldPath;
    }
    files.push(cleanFile);
    currentFile = null;
    currentHunk = null;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      finalizeCurrentFile();
      const parsedPaths = parseDiffGitHeaderPaths(line);
      currentFile = {
        path: parsedPaths?.newPath ?? '',
        _headerOldPath: parsedPaths?.oldPath,
        status: 'modified',
        additions: 0,
        deletions: 0,
        isBinary: false,
        hunks: [],
      };
      continue;
    }

    if (!currentFile) {
      continue;
    }

    // Hunk header starts a new hunk regardless of previous state
    const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
    if (hunkMatch) {
      const oldStart = Number.parseInt(hunkMatch[1], 10);
      const oldLines = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3], 10);
      const newLines = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      currentHunk = {
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: [],
      };
      currentFile.hunks.push(currentHunk);
      curOldLine = oldStart;
      curNewLine = newStart;
      continue;
    }

    if (currentHunk) {
      let diffLine: DiffLine | null = null;
      if (line.startsWith('+')) {
        diffLine = {
          kind: 'add',
          content: line.slice(1),
          oldLineNumber: null,
          newLineNumber: curNewLine,
        };
        curNewLine += 1;
        currentFile.additions += 1;
      } else if (line.startsWith('-')) {
        diffLine = {
          kind: 'del',
          content: line.slice(1),
          oldLineNumber: curOldLine,
          newLineNumber: null,
        };
        curOldLine += 1;
        currentFile.deletions += 1;
      } else if (line.startsWith(' ')) {
        diffLine = {
          kind: 'context',
          content: line.slice(1),
          oldLineNumber: curOldLine,
          newLineNumber: curNewLine,
        };
        curOldLine += 1;
        curNewLine += 1;
      } else if (line.startsWith('\\')) {
        diffLine = {
          kind: 'meta',
          content: line,
          oldLineNumber: null,
          newLineNumber: null,
        };
      } else if (line === '') {
        // Rare fallback if trailing space on blank context line was stripped
        diffLine = {
          kind: 'context',
          content: '',
          oldLineNumber: curOldLine,
          newLineNumber: curNewLine,
        };
        curOldLine += 1;
        curNewLine += 1;
      }

      if (diffLine) {
        currentHunk.lines.push(diffLine);
      }
      continue;
    }

    // File-level metadata headers (before first hunk)
    if (line.startsWith('new file mode ')) {
      currentFile.status = 'added';
    } else if (line.startsWith('deleted file mode ')) {
      currentFile.status = 'deleted';
    } else if (line.startsWith('rename from ')) {
      currentFile.status = 'renamed';
      currentFile.oldPath = unquoteGitPath(line.slice('rename from '.length));
    } else if (line.startsWith('rename to ')) {
      currentFile.status = 'renamed';
      currentFile.path = unquoteGitPath(line.slice('rename to '.length));
    } else if (line.startsWith('copy from ')) {
      currentFile.status = 'copied';
      currentFile.oldPath = unquoteGitPath(line.slice('copy from '.length));
    } else if (line.startsWith('copy to ')) {
      currentFile.status = 'copied';
      currentFile.path = unquoteGitPath(line.slice('copy to '.length));
    } else if (
      (line.startsWith('Binary files ') && line.endsWith(' differ')) ||
      line === 'GIT binary patch'
    ) {
      currentFile.isBinary = true;
    } else if (line.startsWith('--- ')) {
      const oldSpec = line.slice(4).replace(/\t$/, '');
      if (oldSpec === '/dev/null') {
        currentFile.status = 'added';
      } else {
        const parsedOld = stripDiffPrefixPath(oldSpec, 'a/');
        if (currentFile.status === 'deleted' && parsedOld) {
          currentFile.path = parsedOld;
        }
      }
    } else if (line.startsWith('+++ ')) {
      const newSpec = line.slice(4).replace(/\t$/, '');
      if (newSpec === '/dev/null') {
        currentFile.status = 'deleted';
      } else {
        const parsedNew = stripDiffPrefixPath(newSpec, 'b/');
        if (parsedNew) {
          currentFile.path = parsedNew;
        }
      }
    }
  }

  finalizeCurrentFile();
  return files;
}

export function validateDiffFilePath(rawFile: string): string {
  if (rawFile.includes('\0')) {
    throw new DaemonHttpError(400, 'INVALID_FILE_PATH', 'Diff file path must not contain null bytes.');
  }
  if (rawFile.trim().length === 0) {
    throw new DaemonHttpError(400, 'INVALID_FILE_PATH', 'Diff file path must not be empty.');
  }
  const normalized = process.platform === 'win32' ? rawFile.replace(/\\/g, '/') : rawFile;
  if (
    normalized.startsWith('/') ||
    (process.platform === 'win32' && normalized.includes(':'))
  ) {
    throw new DaemonHttpError(
      400,
      'INVALID_FILE_PATH',
      'Diff file path must be a repository-relative path.',
    );
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw new DaemonHttpError(
      400,
      'INVALID_FILE_PATH',
      'Diff file path must not contain ".." path traversal segments.',
    );
  }
  const cleaned = normalized.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!cleaned) {
    throw new DaemonHttpError(400, 'INVALID_FILE_PATH', 'Diff file path is invalid.');
  }
  return cleaned;
}
