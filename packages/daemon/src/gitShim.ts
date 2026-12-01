import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { HOOK_ENV_VARS } from '@24hours/shared';

export const GIT_SHIM_POSIX_MARKER = '# 24hours git push guardrail shim';
export const GIT_SHIM_WINDOWS_MARKER = '@rem 24hours git push guardrail shim';
export const GIT_SHIM_BINARY_MARKER = '24hours git push guardrail shim';
export const LEGACY_GIT_PRE_PUSH_HOOK_MARKER = '# 24hours environment-gated git pre-push guard.';
export const GIT_PUSH_BLOCKED_URL_KEY = 'url.24hours-push-blocked://.pushInsteadOf';
export const GIT_SHIM_BLOCK_EXIT_CODE = 126;
export const GIT_SHIM_BLOCK_MESSAGE =
  '[24hours guardrail] git push is blocked inside 24hours-managed panes. Commit locally and merge via Merge Gate; push manually from an external terminal.';

export const MAX_ALIAS_DEPTH = 64;
const MAX_SHELL_DEPTH = 12;

const BLOCKED_SUBCOMMANDS = new Set(['push', 'send-pack']);

/**
 * Exact lowercase Git built-in commands that Git (`git.c`) always dispatches ahead of
 * `alias.*` configuration and that never execute a remote push.
 */
export const SAFE_GIT_BUILTINS: ReadonlySet<string> = new Set([
  'add',
  'am',
  'apply',
  'archive',
  'bisect',
  'blame',
  'branch',
  'bundle',
  'cat-file',
  'check-attr',
  'check-ignore',
  'cherry',
  'cherry-pick',
  'clean',
  'clone',
  'commit',
  'commit-tree',
  'config',
  'count-objects',
  'credential',
  'describe',
  'diff',
  'diff-tree',
  'fast-export',
  'fast-import',
  'fetch',
  'fmt-merge-msg',
  'for-each-ref',
  'format-patch',
  'fsck',
  'gc',
  'grep',
  'hash-object',
  'help',
  'init',
  'interpret-trailers',
  'log',
  'ls-files',
  'ls-remote',
  'ls-tree',
  'maintenance',
  'merge',
  'merge-base',
  'merge-tree',
  'mv',
  'name-rev',
  'notes',
  'pack-objects',
  'prune',
  'pull',
  'range-diff',
  'rebase',
  'reflog',
  'remote',
  'rerere',
  'reset',
  'restore',
  'rev-list',
  'rev-parse',
  'revert',
  'rm',
  'shortlog',
  'show',
  'show-ref',
  'sparse-checkout',
  'stash',
  'status',
  'stripspace',
  'submodule',
  'switch',
  'symbolic-ref',
  'tag',
  'unpack-objects',
  'update-index',
  'var',
  'verify-commit',
  'verify-tag',
  'version',
  'worktree',
  'write-tree',
]);

const INFO_GLOBAL_FLAGS = new Set([
  '-v',
  '--version',
  '-h',
  '--help',
  '--html-path',
  '--man-path',
  '--info-path',
  '--exec-path',
]);

const VALUE_GLOBAL_FLAGS = new Set([
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--attr-source',
]);

const CONFIG_CONTEXT_VALUE_FLAGS = new Set(['-C', '--git-dir', '--work-tree', '--namespace']);

const ATTACHED_GLOBAL_FLAG_PREFIXES = [
  '--git-dir=',
  '--work-tree=',
  '--namespace=',
  '--super-prefix=',
  '--attr-source=',
  '--exec-path=',
];

const BOOLEAN_GLOBAL_FLAGS = new Set([
  '-p',
  '--paginate',
  '-P',
  '--no-pager',
  '--no-replace-objects',
  '--no-lazy-fetch',
  '--bare',
  '--literal-pathspecs',
  '--no-literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--no-advice',
]);

const POSIX_GIT_FALLBACKS = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
const WINDOWS_GIT_CANDIDATES = ['git.exe', 'git.cmd', 'git.bat', 'git.com'];
const WINDOWS_GIT_FALLBACKS = [
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'C:\\Program Files\\Git\\bin\\git.exe',
  'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
];

const SHELL_PREFIX_KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'do',
  'while',
  'until',
  '!',
  '{',
  'time',
  'coproc',
]);

const SHELL_WRAPPER_COMMANDS = new Set(['env', 'command', 'exec', 'nohup', 'nice', 'builtin']);
const SHELL_INTERPRETER_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh']);

export interface ParsedGitInvocation {
  subcommand: string | null;
  blocked: boolean;
  matchedAlias?: string;
  diagnostic?: string;
}

export interface ParseGitSubcommandOptions {
  realGitPath?: string;
  cwd?: string;
}

export type WindowsNativeExeCompileRunner = (
  cscPath: string,
  args: string[],
) => { status: number | null; stderr?: string; error?: Error };

export interface EnsureWindowsNativeGitExeOptions {
  nodeShimPath: string;
  execPath: string;
  isElectron?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  cscPath?: string;
  compileRunner?: WindowsNativeExeCompileRunner;
}

export interface EnsureWindowsNativeGitExeResult {
  ok: boolean;
  exePath: string;
  cached?: boolean;
  skipped?: boolean;
  reason?: string;
  cscPath?: string;
}

export interface EnsureGitShimOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  isElectron?: boolean;
  realGitPath?: string;
  cscPath?: string;
  compileRunner?: WindowsNativeExeCompileRunner;
}

export interface EnsureGitShimResult {
  binDir: string;
  posixShimPath: string;
  windowsShimPath: string;
  windowsExePath?: string;
  windowsExeError?: string;
  windowsNativeExePath?: string;
  windowsNativeExeResult?: EnsureWindowsNativeGitExeResult;
  nodeShimPath: string;
  remoteHelperPosixPath: string;
  remoteHelperWindowsPath: string;
  realGitPath?: string;
}

export interface EnsureManagedShellInitResult {
  shellInitDir: string;
  zshDir: string;
  bashEnvPath: string;
  bashRcPath: string;
  bashLoginPromptHookPath: string;
  bashInitPath: string;
}

function normalizeForPlatform(targetPath: string, platform: NodeJS.Platform): string {
  const resolved = resolve(targetPath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function realpathOrResolve(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function readHeadBytes(filePath: string, maxBytes: number): Buffer | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Checks whether a candidate file is a 24hours-generated `git` shim (POSIX script,
 * Windows `.cmd`, Node `.mjs`, or compiled Win32 `.exe` launcher) so resolution can
 * never recurse into itself or a host 24hours shim during self-hosting.
 */
export function is24hoursGitShimFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;

    const headBuf = readHeadBytes(filePath, 512);
    if (!headBuf) return false;
    const headLatin1 = headBuf.toString('latin1');
    if (
      headLatin1.includes(GIT_SHIM_POSIX_MARKER) ||
      headLatin1.includes(GIT_SHIM_WINDOWS_MARKER) ||
      headLatin1.includes(GIT_SHIM_BINARY_MARKER)
    ) {
      return true;
    }

    // Small compiled Windows C# launchers (~4-16 KB) embed the ASCII marker inside PE metadata.
    if (st.size <= 64 * 1024 && filePath.toLowerCase().endsWith('.exe')) {
      const fullBuf = readHeadBytes(filePath, st.size);
      if (fullBuf && fullBuf.includes(GIT_SHIM_BINARY_MARKER)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isInsideOrEqualDir(
  candidatePath: string,
  excludedDir: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (!excludedDir) return false;
  const canonicalExcluded = normalizeForPlatform(realpathOrResolve(excludedDir), platform);
  const canonicalCandidateDir = normalizeForPlatform(
    dirname(realpathOrResolve(candidatePath)),
    platform,
  );
  if (canonicalCandidateDir === canonicalExcluded) return true;
  const prefix = canonicalExcluded.endsWith(sep) ? canonicalExcluded : `${canonicalExcluded}${sep}`;
  if (canonicalCandidateDir.startsWith(prefix)) return true;

  const rawCandidateDir = normalizeForPlatform(dirname(resolve(candidatePath)), platform);
  const rawExcluded = normalizeForPlatform(resolve(excludedDir), platform);
  return rawCandidateDir === rawExcluded;
}

function isValidRealGitCandidate(
  candidate: string,
  excludeBinDir: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (!candidate || !isAbsolute(candidate)) return false;
  if (!existsSync(candidate)) return false;
  if (!isExecutableFile(candidate, platform)) return false;
  if (isInsideOrEqualDir(candidate, excludeBinDir, platform)) return false;
  if (is24hoursGitShimFile(candidate)) return false;
  return true;
}

function getEnvPathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return env.PATH ?? '';
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  return key ? (env[key] ?? '') : '';
}

/**
 * Resolves the real `git` executable path while excluding `excludeBinDir` (including symlinked
 * equivalents via `realpathSync`) and any 24hours shim file (preventing self-hosting loops).
 */
export function resolveRealGitPath(
  pathEnv?: string,
  excludeBinDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const envRealGit = env[HOOK_ENV_VARS.REAL_GIT]?.trim();
  if (envRealGit && isValidRealGitCandidate(envRealGit, excludeBinDir, platform)) {
    return envRealGit;
  }

  const effectivePath = pathEnv ?? getEnvPathValue(env, platform);
  const pathDelim = platform === 'win32' ? ';' : ':';
  const rawDirs = effectivePath.split(pathDelim);
  const canonicalExcluded = excludeBinDir
    ? normalizeForPlatform(realpathOrResolve(excludeBinDir), platform)
    : undefined;

  for (const rawDir of rawDirs) {
    const cleanedDir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!cleanedDir) continue;
    if (canonicalExcluded) {
      const canonicalEntry = normalizeForPlatform(realpathOrResolve(cleanedDir), platform);
      if (canonicalEntry === canonicalExcluded) continue;
    }

    const names = platform === 'win32' ? WINDOWS_GIT_CANDIDATES : ['git'];
    for (const name of names) {
      const candidate = join(cleanedDir, name);
      if (isValidRealGitCandidate(candidate, excludeBinDir, platform)) {
        return candidate;
      }
    }
  }

  const fallbacks = platform === 'win32' ? WINDOWS_GIT_FALLBACKS : POSIX_GIT_FALLBACKS;
  for (const candidate of fallbacks) {
    if (isValidRealGitCandidate(candidate, excludeBinDir, platform)) {
      return candidate;
    }
  }

  return undefined;
}

/**
 * Determines whether the `git push` guardrail is enabled for a process environment.
 * Truth table (identical across TypeScript, POSIX shim, and Windows/Node shim):
 * - `TWENTYFOUR_BLOCK_GIT_PUSH === '0'` -> false (allow)
 * - `TWENTYFOUR_BLOCK_GIT_PUSH === '1'` -> true (block)
 * - unset/empty -> true iff `TWENTYFOUR_PANE_ID` is non-empty and `TWENTYFOUR_BLOCK_PUSH !== '0'`
 */
export function isGitPushBlockingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = env[HOOK_ENV_VARS.BLOCK_GIT_PUSH];
  if (explicit === '0') return false;
  if (explicit === '1') return true;
  const paneId = env[HOOK_ENV_VARS.PANE_ID];
  if (typeof paneId === 'string' && paneId.length > 0) {
    return env[HOOK_ENV_VARS.BLOCK_PUSH] !== '0';
  }
  return false;
}

/**
 * Splits a non-`!` Git alias value following Git's `split_cmdline` semantics
 * (handles single quotes, double quotes, backslash escapes, spaces, tabs, and newlines).
 */
export function splitGitAliasArgs(rawValue: string): string[] | null {
  const args: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < rawValue.length; i += 1) {
    const ch = rawValue[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < rawValue.length) {
        const next = rawValue[i + 1]!;
        if (next === '"' || next === '\\') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '\\' && i + 1 < rawValue.length) {
      current += rawValue[i + 1]!;
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (inToken) {
        args.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) return null;
  if (inToken) args.push(current);
  return args;
}

interface ShellLexResult {
  commands: string[][];
  substitutions: string[];
}

function readDollarCommandSubstitution(input: string, openParenIdx: number): { body: string; endIdx: number } {
  let depth = 1;
  let quote: '"' | "'" | null = null;
  let i = openParenIdx + 1;
  while (i < input.length && depth > 0) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < input.length) {
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    i += 1;
  }
  const endIdx = depth === 0 ? i - 1 : input.length - 1;
  const body = input.slice(openParenIdx + 1, depth === 0 ? endIdx : input.length);
  return { body, endIdx };
}

function readBacktickSubstitution(input: string, openIdx: number): { body: string; endIdx: number } {
  let body = '';
  let i = openIdx + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1]!;
      if (next === '`' || next === '$' || next === '\\') {
        body += next;
        i += 2;
        continue;
      }
    }
    if (ch === '`') {
      return { body, endIdx: i };
    }
    body += ch;
    i += 1;
  }
  return { body, endIdx: input.length - 1 };
}

interface PendingHeredoc {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
}

function extractSubstitutionsFromHeredocBody(body: string, substitutions: string[]): void {
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === '\\' && i + 1 < body.length) {
      const next = body[i + 1]!;
      if (next === '$' || next === '`' || next === '\\' || next === '\n') {
        i += 1;
        continue;
      }
    }
    if (ch === '$' && body[i + 1] === '(') {
      if (body[i + 2] === '(') {
        i += 1;
      } else {
        const { body: subBody, endIdx } = readDollarCommandSubstitution(body, i + 1);
        substitutions.push(subBody);
        i = endIdx;
      }
      continue;
    }
    if (ch === '`') {
      const { body: subBody, endIdx } = readBacktickSubstitution(body, i);
      substitutions.push(subBody);
      i = endIdx;
    }
  }
}

function parseHeredocSpec(
  input: string,
  startIdx: number,
): { spec: PendingHeredoc | null; nextIdx: number } {
  let idx = startIdx;
  let stripTabs = false;
  if (input[idx] === '-') {
    stripTabs = true;
    idx += 1;
  }
  while (idx < input.length && (input[idx] === ' ' || input[idx] === '\t')) {
    idx += 1;
  }
  let delimiter = '';
  let quoted = false;
  let q: '"' | "'" | null = null;
  while (idx < input.length) {
    const ch = input[idx]!;
    if (q === "'") {
      if (ch === "'") q = null;
      else delimiter += ch;
      idx += 1;
      continue;
    }
    if (q === '"') {
      if (ch === '"') {
        q = null;
      } else if (ch === '\\' && idx + 1 < input.length) {
        const next = input[idx + 1]!;
        if (next === '"' || next === '\\') {
          delimiter += next;
          idx += 2;
          continue;
        }
        delimiter += ch;
      } else {
        delimiter += ch;
      }
      idx += 1;
      continue;
    }
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\r' ||
      ch === '\n' ||
      ch === ';' ||
      ch === '&' ||
      ch === '|' ||
      ch === '(' ||
      ch === ')' ||
      ch === '<' ||
      ch === '>'
    ) {
      break;
    }
    if (ch === "'" || ch === '"') {
      quoted = true;
      q = ch;
      idx += 1;
      continue;
    }
    if (ch === '\\' && idx + 1 < input.length) {
      quoted = true;
      delimiter += input[idx + 1]!;
      idx += 2;
      continue;
    }
    delimiter += ch;
    idx += 1;
  }
  const hasToken = delimiter.length > 0 || quoted;
  return {
    spec: hasToken ? { delimiter, quoted, stripTabs } : null,
    nextIdx: idx,
  };
}

function consumePendingHeredocs(
  input: string,
  newlineIdx: number,
  pendingHeredocs: PendingHeredoc[],
  substitutions: string[],
): number {
  let pos = newlineIdx + 1;
  while (pendingHeredocs.length > 0 && pos <= input.length) {
    const hd = pendingHeredocs.shift()!;
    const bodyLines: string[] = [];
    while (pos <= input.length) {
      if (pos >= input.length) {
        pos = input.length;
        break;
      }
      const nextNl = input.indexOf('\n', pos);
      const rawLine = nextNl === -1 ? input.slice(pos) : input.slice(pos, nextNl);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const candidate = hd.stripTabs ? line.replace(/^\t+/, '') : line;
      pos = nextNl === -1 ? input.length : nextNl + 1;
      if (candidate === hd.delimiter) {
        break;
      }
      bodyLines.push(line);
    }
    if (!hd.quoted && bodyLines.length > 0) {
      extractSubstitutionsFromHeredocBody(bodyLines.join('\n'), substitutions);
    }
  }
  return pos - 1;
}

/**
 * Quote-aware POSIX shell command lexer that splits simple commands across separators
 * (`;`, `&&`, `||`, `|`, `&`, `(`, `)`, `\n`), treats here-document bodies (`<<` / `<<-`)
 * as data (still scanning unquoted heredoc bodies for `$(...)` / `` `...` ``), and extracts
 * nested command substitutions while keeping quoted string arguments verbatim.
 */
function lexShellCommands(input: string): ShellLexResult {
  const commands: string[][] = [];
  const substitutions: string[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  let currentCmd: string[] = [];
  let currentWord = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;

  const flushWord = () => {
    if (inWord) {
      currentCmd.push(currentWord);
      currentWord = '';
      inWord = false;
    }
  };

  const flushCmd = () => {
    flushWord();
    if (currentCmd.length > 0) {
      commands.push(currentCmd);
      currentCmd = [];
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        currentWord += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
          if (next !== '\n') currentWord += next;
          i += 1;
        } else {
          currentWord += ch;
        }
      } else if (ch === '$' && input[i + 1] === '(') {
        if (input[i + 2] === '(') {
          // Arithmetic expansion $((...))
          currentWord += '$(';
          i += 1;
        } else {
          const { body, endIdx } = readDollarCommandSubstitution(input, i + 1);
          substitutions.push(body);
          i = endIdx;
        }
      } else if (ch === '`') {
        const { body, endIdx } = readBacktickSubstitution(input, i);
        substitutions.push(body);
        i = endIdx;
      } else {
        currentWord += ch;
      }
      continue;
    }

    // Outside quotes
    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1]!;
      if (next !== '\n') {
        currentWord += next;
        inWord = true;
      }
      i += 1;
      continue;
    }

    if (ch === '#' && !inWord) {
      // Shell comment runs until newline (leave newline to trigger pending heredocs)
      while (i < input.length && input[i] !== '\n') i += 1;
      if (i < input.length && input[i] === '\n') {
        i -= 1;
      } else {
        flushCmd();
      }
      continue;
    }

    if (ch === '<' && input[i + 1] === '<') {
      flushWord();
      if (input[i + 2] === '<') {
        // Here-string `<<<` (not a here-document)
        i += 2;
        continue;
      }
      const { spec, nextIdx } = parseHeredocSpec(input, i + 2);
      if (spec) {
        pendingHeredocs.push(spec);
      }
      i = nextIdx - 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }

    if (ch === '$' && input[i + 1] === '(') {
      inWord = true;
      if (input[i + 2] === '(') {
        currentWord += '$(';
        i += 1;
      } else {
        const { body, endIdx } = readDollarCommandSubstitution(input, i + 1);
        substitutions.push(body);
        i = endIdx;
      }
      continue;
    }

    if (ch === '`') {
      inWord = true;
      const { body, endIdx } = readBacktickSubstitution(input, i);
      substitutions.push(body);
      i = endIdx;
      continue;
    }

    if (ch === '\n') {
      flushCmd();
      if (pendingHeredocs.length > 0) {
        i = consumePendingHeredocs(input, i, pendingHeredocs, substitutions);
      }
      continue;
    }

    if (ch === ';' || ch === '(' || ch === ')') {
      flushCmd();
      continue;
    }

    if (ch === '&' || ch === '|') {
      if ((ch === '&' && input[i + 1] === '&') || (ch === '|' && input[i + 1] === '|') || (ch === '|' && input[i + 1] === '&')) {
        i += 1;
      }
      flushCmd();
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushWord();
      continue;
    }

    currentWord += ch;
    inWord = true;
  }

  flushCmd();
  return { commands, substitutions };
}

function isEnvAssignmentWord(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

function extractBasenameLower(cmd: string): string {
  const parts = cmd.split(/[\\/]/);
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

function readEnvGitConfigAliases(env: NodeJS.ProcessEnv): Map<string, string> {
  const aliases = new Map<string, string>();
  const countKey = Object.keys(env).find((k) => k.toLowerCase() === 'git_config_count');
  const rawCount = countKey ? env[countKey] : undefined;
  const count = Number.parseInt(rawCount ?? '0', 10);
  if (!Number.isFinite(count) || count <= 0) return aliases;

  for (let i = 0; i < count; i += 1) {
    const keyName =
      env[`GIT_CONFIG_KEY_${i}`] ??
      env[Object.keys(env).find((k) => k.toLowerCase() === `git_config_key_${i}`) ?? ''];
    const value =
      env[`GIT_CONFIG_VALUE_${i}`] ??
      env[Object.keys(env).find((k) => k.toLowerCase() === `git_config_value_${i}`) ?? ''] ??
      '';
    if (typeof keyName === 'string' && keyName.toLowerCase().startsWith('alias.')) {
      const aliasName = keyName.slice('alias.'.length).toLowerCase();
      if (aliasName) aliases.set(aliasName, value);
    }
  }
  return aliases;
}

function recordInlineAliasSpec(
  spec: string,
  aliases: Map<string, string>,
  env: NodeJS.ProcessEnv,
  fromConfigEnv: boolean,
): void {
  const eqIdx = spec.indexOf('=');
  if (eqIdx <= 0) return;
  const rawKey = spec.slice(0, eqIdx);
  if (!rawKey.toLowerCase().startsWith('alias.')) return;
  const aliasName = rawKey.slice('alias.'.length).toLowerCase();
  if (!aliasName) return;

  const rawValue = spec.slice(eqIdx + 1);
  const value = fromConfigEnv ? (env[rawValue] ?? '') : rawValue;
  aliases.set(aliasName, value);
}

interface ScannedGitArgs {
  infoOnly: boolean;
  unknownGlobalOption: boolean;
  subcommand: string | null;
  subcommandArgs: string[];
  globalContextArgs: string[];
  inlineAliases: Map<string, string>;
}

function scanGitArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  inheritedAliases?: ReadonlyMap<string, string>,
): ScannedGitArgs {
  const inlineAliases = new Map<string, string>(
    inheritedAliases ? inheritedAliases : readEnvGitConfigAliases(env),
  );
  const globalContextArgs: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;

    if (INFO_GLOBAL_FLAGS.has(arg) || arg.startsWith('--list-cmds=')) {
      return {
        infoOnly: true,
        unknownGlobalOption: false,
        subcommand: null,
        subcommandArgs: [],
        globalContextArgs,
        inlineAliases,
      };
    }

    if (VALUE_GLOBAL_FLAGS.has(arg)) {
      if (i + 1 < args.length) {
        const val = args[i + 1]!;
        if (CONFIG_CONTEXT_VALUE_FLAGS.has(arg)) {
          globalContextArgs.push(arg, val);
        }
        i += 1;
      }
      continue;
    }

    if (arg === '-c') {
      if (i + 1 < args.length) {
        const spec = args[i + 1]!;
        globalContextArgs.push('-c', spec);
        recordInlineAliasSpec(spec, inlineAliases, env, false);
        i += 1;
      }
      continue;
    }

    if (arg === '--config-env') {
      if (i + 1 < args.length) {
        const spec = args[i + 1]!;
        globalContextArgs.push('--config-env', spec);
        recordInlineAliasSpec(spec, inlineAliases, env, true);
        i += 1;
      }
      continue;
    }

    if (arg.startsWith('--config-env=')) {
      const spec = arg.slice('--config-env='.length);
      globalContextArgs.push(arg);
      recordInlineAliasSpec(spec, inlineAliases, env, true);
      continue;
    }

    if (arg.startsWith('-C') && arg.length > 2) {
      globalContextArgs.push('-C', arg.slice(2));
      continue;
    }

    if (ATTACHED_GLOBAL_FLAG_PREFIXES.some((prefix) => arg.startsWith(prefix))) {
      if (
        arg.startsWith('--git-dir=') ||
        arg.startsWith('--work-tree=') ||
        arg.startsWith('--namespace=')
      ) {
        globalContextArgs.push(arg);
      }
      continue;
    }

    if (arg.startsWith('-c') && arg.length > 2) {
      const spec = arg.slice(2);
      globalContextArgs.push('-c', spec);
      recordInlineAliasSpec(spec, inlineAliases, env, false);
      continue;
    }

    if (BOOLEAN_GLOBAL_FLAGS.has(arg)) {
      continue;
    }

    if (arg.startsWith('--')) {
      return {
        infoOnly: false,
        unknownGlobalOption: true,
        subcommand: null,
        subcommandArgs: [],
        globalContextArgs,
        inlineAliases,
      };
    }

    if (arg.startsWith('-') && arg.length > 1) {
      let rest = arg.slice(1);
      while (rest.startsWith('p') || rest.startsWith('P')) {
        rest = rest.slice(1);
      }
      if (rest.length === 0) continue;
      if (rest === 'v' || rest === 'h') {
        return {
          infoOnly: true,
          unknownGlobalOption: false,
          subcommand: null,
          subcommandArgs: [],
          globalContextArgs,
          inlineAliases,
        };
      }
      if (rest === 'C') {
        if (i + 1 < args.length) {
          globalContextArgs.push('-C', args[i + 1]!);
          i += 1;
        }
        continue;
      }
      if (rest.startsWith('C')) {
        globalContextArgs.push('-C', rest.slice(1));
        continue;
      }
      if (rest === 'c') {
        if (i + 1 < args.length) {
          const spec = args[i + 1]!;
          globalContextArgs.push('-c', spec);
          recordInlineAliasSpec(spec, inlineAliases, env, false);
          i += 1;
        }
        continue;
      }
      if (rest.startsWith('c')) {
        const spec = rest.slice(1);
        globalContextArgs.push('-c', spec);
        recordInlineAliasSpec(spec, inlineAliases, env, false);
        continue;
      }
      return {
        infoOnly: false,
        unknownGlobalOption: true,
        subcommand: null,
        subcommandArgs: [],
        globalContextArgs,
        inlineAliases,
      };
    }

    return {
      infoOnly: false,
      unknownGlobalOption: false,
      subcommand: arg,
      subcommandArgs: args.slice(i + 1),
      globalContextArgs,
      inlineAliases,
    };
  }

  return {
    infoOnly: false,
    unknownGlobalOption: false,
    subcommand: null,
    subcommandArgs: [],
    globalContextArgs,
    inlineAliases,
  };
}

type EffectiveAliasesQueryResult =
  | { skipped: true }
  | { skipped?: false; ok: true; aliases: Map<string, string> }
  | { skipped?: false; ok: false; diagnostic: string };

interface ShellBlockVerdict {
  blocked: boolean;
  diagnostic?: string;
}

function queryEffectiveGitAliases(
  globalContextArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  realGitPath: string | undefined,
  cwd: string | undefined,
  cache: Map<string, EffectiveAliasesQueryResult>,
): EffectiveAliasesQueryResult {
  if (!realGitPath) return { skipped: true };
  const cacheKey = JSON.stringify([cwd ?? '', globalContextArgs]);
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const res = spawnSync(
    realGitPath,
    [...globalContextArgs, 'config', '--get-regexp', '-z', '^alias\\.'],
    {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  if (res.error || (res.status !== 0 && res.status !== 1)) {
    const stderrText = typeof res.stderr === 'string' ? res.stderr.trim() : '';
    const diagnostic =
      stderrText || res.error?.message || `git config exited with status ${String(res.status)}`;
    const failed: EffectiveAliasesQueryResult = { ok: false, diagnostic };
    cache.set(cacheKey, failed);
    return failed;
  }
  const aliases = new Map<string, string>();
  if (res.status === 0 && typeof res.stdout === 'string') {
    for (const rec of res.stdout.split('\0')) {
      if (!rec) continue;
      const nl = rec.indexOf('\n');
      const rawKey = nl >= 0 ? rec.slice(0, nl) : rec;
      const value = nl >= 0 ? rec.slice(nl + 1) : '';
      if (rawKey.toLowerCase().startsWith('alias.')) {
        const aliasName = rawKey.slice('alias.'.length).toLowerCase();
        if (aliasName) aliases.set(aliasName, value);
      }
    }
  }
  const okRes: EffectiveAliasesQueryResult = { ok: true, aliases };
  cache.set(cacheKey, okRes);
  return okRes;
}

function isShellScriptBlocked(
  script: string,
  contextArgs: readonly string[],
  inlineAliases: ReadonlyMap<string, string>,
  env: NodeJS.ProcessEnv,
  options: ParseGitSubcommandOptions,
  visitedAliases: ReadonlySet<string>,
  aliasDepth: number,
  shellDepth: number,
  aliasCache: Map<string, EffectiveAliasesQueryResult>,
): ShellBlockVerdict {
  if (shellDepth >= MAX_SHELL_DEPTH) return { blocked: true };
  const { commands, substitutions } = lexShellCommands(script);

  for (const sub of substitutions) {
    const subVerdict = isShellScriptBlocked(
      sub,
      contextArgs,
      inlineAliases,
      env,
      options,
      visitedAliases,
      aliasDepth,
      shellDepth + 1,
      aliasCache,
    );
    if (subVerdict.blocked) return subVerdict;
  }

  for (const words of commands) {
    let idx = 0;
    let cmdEnv: NodeJS.ProcessEnv = env;
    const assignEnv = (pair: string) => {
      const eqIdx = pair.indexOf('=');
      if (eqIdx > 0) {
        if (cmdEnv === env) cmdEnv = { ...env };
        cmdEnv[pair.slice(0, eqIdx)] = pair.slice(eqIdx + 1);
      }
    };
    while (idx < words.length) {
      const w = words[idx]!;
      if (isEnvAssignmentWord(w)) {
        assignEnv(w);
        idx += 1;
        continue;
      }
      if (SHELL_PREFIX_KEYWORDS.has(w)) {
        idx += 1;
        continue;
      }
      const base = extractBasenameLower(w);
      if (SHELL_WRAPPER_COMMANDS.has(base)) {
        idx += 1;
        while (idx < words.length) {
          const opt = words[idx]!;
          if (opt === '--') {
            idx += 1;
            break;
          }
          if (base === 'env' && (opt === '-u' || opt === '-C' || opt === '-S')) {
            idx += 2;
            continue;
          }
          if (base === 'nice' && opt === '-n') {
            idx += 2;
            continue;
          }
          if (base === 'env' && isEnvAssignmentWord(opt)) {
            assignEnv(opt);
            idx += 1;
            continue;
          }
          if (opt.startsWith('-')) {
            idx += 1;
            continue;
          }
          break;
        }
        continue;
      }
      break;
    }

    if (idx >= words.length) continue;
    const cmdWord = words[idx]!;
    const cmdBase = extractBasenameLower(cmdWord);
    const cmdArgs = words.slice(idx + 1);

    if (
      cmdBase === 'git-push' ||
      cmdBase === 'git-push.exe' ||
      cmdBase === 'git-send-pack' ||
      cmdBase === 'git-send-pack.exe'
    ) {
      return { blocked: true };
    }

    if (cmdBase === 'git' || cmdBase === 'git.exe') {
      const innerResult = evaluateGitArgsInternal(
        cmdArgs,
        cmdEnv,
        options,
        contextArgs,
        cmdEnv === env ? inlineAliases : undefined,
        visitedAliases,
        aliasDepth + 1,
        shellDepth + 1,
        cmdEnv === env ? aliasCache : new Map(),
      );
      if (innerResult.blocked) {
        return { blocked: true, diagnostic: innerResult.diagnostic };
      }
      continue;
    }

    if (SHELL_INTERPRETER_NAMES.has(cmdBase) || cmdBase === 'sh.exe' || cmdBase === 'bash.exe') {
      for (let j = 0; j < cmdArgs.length; j += 1) {
        const flag = cmdArgs[j]!;
        if (flag === '--') break;
        if (flag === '-c' || (/^-[A-Za-z]*c[A-Za-z]*$/.test(flag) && !flag.startsWith('--'))) {
          const nestedScript = cmdArgs[j + 1];
          if (typeof nestedScript === 'string') {
            const nestedVerdict = isShellScriptBlocked(
              nestedScript,
              contextArgs,
              inlineAliases,
              cmdEnv,
              options,
              visitedAliases,
              aliasDepth,
              shellDepth + 1,
              cmdEnv === env ? aliasCache : new Map(),
            );
            if (nestedVerdict.blocked) return nestedVerdict;
          }
          break;
        }
        if (!flag.startsWith('-')) break;
      }
      continue;
    }

    if (cmdBase === 'cmd' || cmdBase === 'cmd.exe') {
      for (let j = 0; j < cmdArgs.length; j += 1) {
        const flag = cmdArgs[j]!.toLowerCase();
        if (flag === '/c' || flag === '/k') {
          const nestedScript = cmdArgs.slice(j + 1).join(' ');
          if (nestedScript) {
            const nestedVerdict = isShellScriptBlocked(
              nestedScript,
              contextArgs,
              inlineAliases,
              cmdEnv,
              options,
              visitedAliases,
              aliasDepth,
              shellDepth + 1,
              cmdEnv === env ? aliasCache : new Map(),
            );
            if (nestedVerdict.blocked) return nestedVerdict;
          }
          break;
        }
      }
    }
  }

  return { blocked: false };
}

function evaluateGitArgsInternal(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options: ParseGitSubcommandOptions,
  inheritedContextArgs: readonly string[],
  inheritedAliases: ReadonlyMap<string, string> | undefined,
  visitedAliases: ReadonlySet<string>,
  aliasDepth: number,
  shellDepth: number,
  aliasCache: Map<string, EffectiveAliasesQueryResult>,
): ParsedGitInvocation {
  const scanned = scanGitArgs(args, env, inheritedAliases);
  if (scanned.infoOnly || scanned.unknownGlobalOption || !scanned.subcommand) {
    return { subcommand: null, blocked: false };
  }

  const sub = scanned.subcommand;
  const lower = sub.toLowerCase();

  if (BLOCKED_SUBCOMMANDS.has(lower)) {
    return { subcommand: sub, blocked: true };
  }

  // Exact lowercase built-in Git commands cannot be shadowed by `alias.*`.
  if (SAFE_GIT_BUILTINS.has(sub)) {
    return { subcommand: sub, blocked: false };
  }

  // True alias cycles (a -> b -> a) cannot execute in Git (`fatal: alias loop`).
  if (visitedAliases.has(lower)) {
    return { subcommand: sub, blocked: false };
  }

  // Fail closed when alias recursion depth is exhausted before reaching a safe built-in.
  if (aliasDepth >= MAX_ALIAS_DEPTH) {
    return { subcommand: sub, blocked: true, matchedAlias: lower };
  }

  const effectiveContextArgs = [...inheritedContextArgs, ...scanned.globalContextArgs];
  const queryResult = queryEffectiveGitAliases(
    effectiveContextArgs,
    env,
    options.realGitPath,
    options.cwd,
    aliasCache,
  );
  if (!queryResult.skipped && !queryResult.ok) {
    return {
      subcommand: sub,
      blocked: true,
      diagnostic: queryResult.diagnostic,
    };
  }
  const aliasValue = queryResult.skipped
    ? scanned.inlineAliases.get(lower)
    : queryResult.aliases.get(lower);

  if (aliasValue === undefined) {
    return { subcommand: sub, blocked: false };
  }

  const nextVisited = new Set(visitedAliases);
  nextVisited.add(lower);

  const trimmedStart = aliasValue.trimStart();
  if (!trimmedStart) {
    return { subcommand: sub, blocked: false };
  }

  if (trimmedStart.startsWith('!')) {
    const verdict = isShellScriptBlocked(
      trimmedStart.slice(1),
      effectiveContextArgs,
      scanned.inlineAliases,
      env,
      options,
      nextVisited,
      aliasDepth + 1,
      shellDepth + 1,
      aliasCache,
    );
    return verdict.blocked
      ? { subcommand: sub, blocked: true, matchedAlias: lower, diagnostic: verdict.diagnostic }
      : { subcommand: sub, blocked: false };
  }

  const expandedArgs = splitGitAliasArgs(aliasValue);
  if (!expandedArgs || expandedArgs.length === 0) {
    return { subcommand: sub, blocked: false };
  }

  const expandedResult = evaluateGitArgsInternal(
    [...expandedArgs, ...scanned.subcommandArgs],
    env,
    options,
    effectiveContextArgs,
    scanned.inlineAliases,
    nextVisited,
    aliasDepth + 1,
    shellDepth,
    aliasCache,
  );
  if (expandedResult.blocked) {
    return {
      subcommand: sub,
      blocked: true,
      matchedAlias: expandedResult.matchedAlias ?? lower,
      diagnostic: expandedResult.diagnostic,
    };
  }
  return { subcommand: sub, blocked: false };
}

/**
 * Resolves Git global options, effective `alias.*` definitions (inline `-c`, `--config-env`,
 * `GIT_CONFIG_COUNT`, and when `options.realGitPath` is provided, effective `.git/config` /
 * global / `-C` target config via `git config --get-regexp -z`), chained aliases, and quote-aware
 * `!` shell aliases.
 */
export function parseGitSubcommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  options: ParseGitSubcommandOptions = {},
): ParsedGitInvocation {
  return evaluateGitArgsInternal(
    args,
    env,
    options,
    [],
    undefined,
    new Set<string>(),
    0,
    0,
    new Map(),
  );
}

function findEnvKey(
  env: Record<string, string>,
  targetKey: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== 'win32') {
    return Object.prototype.hasOwnProperty.call(env, targetKey) ? targetKey : undefined;
  }
  const lower = targetKey.toLowerCase();
  return Object.keys(env).find((k) => k.toLowerCase() === lower);
}

function isLegacy24hoursHooksDir(
  hooksDirValue: string,
  ownGitHooksDir: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  const trimmed = hooksDirValue.trim();
  if (!trimmed) return false;
  if (ownGitHooksDir) {
    const normalizedCandidate = normalizeForPlatform(realpathOrResolve(trimmed), platform);
    const normalizedOwn = normalizeForPlatform(realpathOrResolve(ownGitHooksDir), platform);
    if (normalizedCandidate === normalizedOwn) return true;
  }
  try {
    const prePushPath = join(trimmed, 'pre-push');
    const head = readHeadBytes(prePushPath, 512);
    if (head && head.toString('utf8').includes(LEGACY_GIT_PRE_PUSH_HOOK_MARKER)) {
      return true;
    }
  } catch {
    // ignore unreadable path
  }
  return false;
}

function isRemotePushUrlConfigKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  return lower.startsWith('remote.') && lower.endsWith('.pushurl') && lower.length > 'remote..pushurl'.length;
}

/**
 * Queries effective `remote.<name>.pushurl` config keys for a target directory using read-only
 * `git config --name-only --get-regexp '^remote\..*\.pushurl$'` (with `GIT_NO_LAZY_FETCH=1`
 * and bounded timeout). Returns deduplicated key names preserving remote subsection casing.
 */
export function queryRepoRemotePushUrlKeys(
  realGitPath: string | undefined,
  cwd: string | undefined,
  env: Record<string, string> | NodeJS.ProcessEnv = process.env,
): string[] {
  if (!realGitPath || !cwd || !existsSync(cwd)) return [];
  try {
    const res = spawnSync(
      realGitPath,
      ['--no-optional-locks', 'config', '--name-only', '--get-regexp', '^remote\\..*\\.pushurl$'],
      {
        cwd,
        env: {
          ...env,
          GIT_NO_LAZY_FETCH: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
        encoding: 'utf8',
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      },
    );
    if (res.status !== 0 || typeof res.stdout !== 'string') return [];
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const key = rawLine.trim();
      if (!key || !isRemotePushUrlConfigKey(key) || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    return keys;
  } catch {
    return [];
  }
}

/**
 * Strips ONLY 24hours-managed `GIT_CONFIG_*` entries inherited from a parent process:
 * 1. Legacy `core.hooksPath` pointing at a 24hours pre-push hooks dir (`ownGitHooksDir` or
 *    containing `LEGACY_GIT_PRE_PUSH_HOOK_MARKER`);
 * 2. Previous 24hours native `url.24hours-push-blocked://.pushInsteadOf` entries;
 * 3. Accompanying empty `remote.<name>.pushurl = ""` reset entries injected alongside
 *    `url.24hours-push-blocked://.pushInsteadOf` (while preserving non-empty user `pushurl`s).
 * Preserves all user `GIT_CONFIG_*` entries (e.g., `user.name`, custom `core.hooksPath`) intact
 * and compacts indices/count cleanly.
 */
export function stripManaged24hoursGitConfigEnv(
  env: Record<string, string>,
  ownGitHooksDir?: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const next: Record<string, string> = { ...env };
  const countKey = findEnvKey(next, 'GIT_CONFIG_COUNT', platform);
  if (!countKey) return next;

  const parsedCount = Number.parseInt(next[countKey] ?? '0', 10);
  if (!Number.isFinite(parsedCount) || parsedCount <= 0) {
    return next;
  }

  const rawEntries: Array<{ key: string; value: string; present: boolean }> = [];
  let hadManagedPushInsteadOf = false;
  for (let i = 0; i < parsedCount; i += 1) {
    const kKey = findEnvKey(next, `GIT_CONFIG_KEY_${i}`, platform);
    const vKey = findEnvKey(next, `GIT_CONFIG_VALUE_${i}`, platform);
    const keyVal = kKey ? (next[kKey] ?? '') : '';
    const valVal = vKey ? (next[vKey] ?? '') : '';
    if (kKey) delete next[kKey];
    if (vKey) delete next[vKey];

    if (keyVal.trim().toLowerCase() === GIT_PUSH_BLOCKED_URL_KEY.toLowerCase()) {
      hadManagedPushInsteadOf = true;
    }
    rawEntries.push({ key: keyVal, value: valVal, present: kKey !== undefined });
  }

  const kept: Array<{ key: string; value: string }> = [];
  for (const entry of rawEntries) {
    if (!entry.present) continue;
    const keyLower = entry.key.trim().toLowerCase();
    if (
      keyLower === 'core.hookspath' &&
      isLegacy24hoursHooksDir(entry.value, ownGitHooksDir, platform)
    ) {
      continue;
    }
    if (keyLower === GIT_PUSH_BLOCKED_URL_KEY.toLowerCase()) {
      continue;
    }
    if (hadManagedPushInsteadOf && isRemotePushUrlConfigKey(entry.key) && entry.value === '') {
      continue;
    }
    kept.push({ key: entry.key, value: entry.value });
  }

  delete next[countKey];
  if (kept.length > 0) {
    next[countKey] = String(kept.length);
    for (let i = 0; i < kept.length; i += 1) {
      next[`GIT_CONFIG_KEY_${i}`] = kept[i]!.key;
      next[`GIT_CONFIG_VALUE_${i}`] = kept[i]!.value;
    }
  }
  return next;
}

/**
 * Appends Git's native defense-in-depth config entries via `GIT_CONFIG_*` without modifying
 * `.git/config`, `~/.gitconfig`, or `core.hooksPath`:
 * - Optional empty resets `remote.<name>.pushurl = ""` for every configured `pushurl` in the repo
 *   so Git falls back to `remote.<name>.url` (which `pushInsteadOf` rewrites);
 * - `url.24hours-push-blocked://.pushInsteadOf = ""` to rewrite all push URLs to the blocked helper.
 */
export function injectGitPushBlockedConfigEnv(
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
  remotePushUrlKeys: readonly string[] = [],
): Record<string, string> {
  const next: Record<string, string> = { ...env };
  const countKey = findEnvKey(next, 'GIT_CONFIG_COUNT', platform) ?? 'GIT_CONFIG_COUNT';
  const parsedCount = Number.parseInt(next[countKey] ?? '0', 10);
  let idx = Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : 0;

  const seenPushUrlKeys = new Set<string>();
  for (const rawKey of remotePushUrlKeys) {
    const key = rawKey.trim();
    if (!key || !isRemotePushUrlConfigKey(key) || seenPushUrlKeys.has(key)) continue;
    seenPushUrlKeys.add(key);
    next[`GIT_CONFIG_KEY_${idx}`] = key;
    next[`GIT_CONFIG_VALUE_${idx}`] = '';
    idx += 1;
  }

  next[`GIT_CONFIG_KEY_${idx}`] = GIT_PUSH_BLOCKED_URL_KEY;
  next[`GIT_CONFIG_VALUE_${idx}`] = '';
  idx += 1;
  next[countKey] = String(idx);
  return next;
}

function escapePosixSingleQuotes(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function escapeWindowsBatchPercent(value: string): string {
  return value.replace(/%/g, '%%');
}

function escapeCSharpStringLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildWindowsGitExeLauncherSource(
  execPath: string,
  nodeShimPath: string,
  isElectron: boolean,
): string {
  const csExec = escapeCSharpStringLiteral(execPath);
  const csShim = escapeCSharpStringLiteral(nodeShimPath);
  const csMarker = escapeCSharpStringLiteral(GIT_SHIM_BINARY_MARKER);

  return `using System;
using System.Diagnostics;
using System.Reflection;
using System.Text;

[assembly: AssemblyTitle("24hours Git Guardrail Launcher")]
[assembly: AssemblyDescription("${csMarker}")]
[assembly: AssemblyProduct("${csMarker}")]

internal static class Program
{
    private const string Marker = "${csMarker}";
    private const string NodeExecPath = "${csExec}";
    private const string NodeShimPath = "${csShim}";
    private const bool IsElectron = ${isElectron ? 'true' : 'false'};

    private static string QuoteWinArg(string arg)
    {
        if (arg == null) return "\\"\\"";
        if (arg.Length == 0) return "\\"\\"";
        bool needsQuotes = false;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == ' ' || c == '\\t' || c == '"')
            {
                needsQuotes = true;
                break;
            }
        }
        if (!needsQuotes) return arg;

        var sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == '\\\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    sb.Append('\\\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
        }
        if (backslashes > 0)
        {
            sb.Append('\\\\', backslashes * 2);
        }
        sb.Append('"');
        return sb.ToString();
    }

    private static int Main(string[] args)
    {
        if (Marker.Length == 0) return 126;
        var argBuilder = new StringBuilder();
        argBuilder.Append(QuoteWinArg(NodeShimPath));
        for (int i = 0; i < args.Length; i++)
        {
            argBuilder.Append(' ');
            argBuilder.Append(QuoteWinArg(args[i]));
        }

        var psi = new ProcessStartInfo();
        psi.FileName = NodeExecPath;
        psi.Arguments = argBuilder.ToString();
        psi.UseShellExecute = false;
        psi.CreateNoWindow = false;
        if (IsElectron)
        {
            psi.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
        }

        try
        {
            using (var proc = Process.Start(psi))
            {
                if (proc == null) return 127;
                proc.WaitForExit();
                return proc.ExitCode;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("[24hours guardrail] failed to start git shim: " + ex.Message);
            return 127;
        }
    }
}
`;
}

function findWindowsCscPath(env: NodeJS.ProcessEnv, explicitCscPath?: string): string | undefined {
  if (explicitCscPath) {
    return explicitCscPath;
  }
  const sysRootKey = Object.keys(env).find(
    (k) => k.toLowerCase() === 'systemroot' || k.toLowerCase() === 'windir',
  );
  const sysRoot = (sysRootKey ? env[sysRootKey] : undefined) || 'C:\\Windows';
  const candidates = [
    join(sysRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(sysRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
    join(sysRoot, 'Microsoft.NET', 'Framework64', 'v3.5', 'csc.exe'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const pathVal = getEnvPathValue(env, 'win32');
  for (const rawDir of pathVal.split(';')) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const candidate = join(dir, 'csc.exe');
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Compiles a minimal, auditable native Win32 `<binDir>/git.exe` launcher via built-in
 * `.NET Framework` `csc.exe` so direct Windows `CreateProcess`/`uv_spawn('git', ...)` calls
 * hit the 24hours shim before `git.cmd`. Idempotently cached by source+compiler hash and
 * gracefully degrades if `csc.exe` is unavailable on minimal Windows images.
 */
export function ensureWindowsNativeGitExe(
  binDir: string,
  options: EnsureWindowsNativeGitExeOptions,
): EnsureWindowsNativeGitExeResult {
  const platform = options.platform ?? process.platform;
  const exePath = join(resolve(binDir), 'git.exe');
  if (platform !== 'win32') {
    return { ok: false, exePath, skipped: true, reason: 'non-windows' };
  }

  const env = options.env ?? process.env;
  const cscPath = findWindowsCscPath(env, options.cscPath);
  if (!cscPath || (!options.compileRunner && !existsSync(cscPath))) {
    return { ok: false, exePath, reason: 'csc_not_found' };
  }

  const source = buildWindowsGitExeLauncherSource(
    options.execPath,
    options.nodeShimPath,
    Boolean(options.isElectron),
  );
  const hashPath = join(resolve(binDir), 'git.exe.sha256');
  const expectedHash = createHash('sha256')
    .update(source)
    .update('\0')
    .update(cscPath)
    .digest('hex');

  if (existsSync(exePath) && existsSync(hashPath)) {
    try {
      const existingHash = readFileSync(hashPath, 'utf8').trim();
      if (existingHash === expectedHash) {
        return { ok: true, exePath, cached: true, cscPath };
      }
    } catch {
      // fall through to recompile
    }
  }

  const srcPath = join(resolve(binDir), 'git-launcher.cs');
  writeFileSync(srcPath, source, 'utf8');
  const cscArgs = ['/nologo', '/target:exe', '/optimize+', `/out:${exePath}`, srcPath];

  try {
    const result = options.compileRunner
      ? options.compileRunner(cscPath, cscArgs)
      : spawnSync(cscPath, cscArgs, {
          encoding: 'utf8',
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        });

    if (result.error || result.status !== 0 || !existsSync(exePath)) {
      return {
        ok: false,
        exePath,
        cscPath,
        reason: result.error?.message || result.stderr?.trim() || `csc_exit_${result.status}`,
      };
    }

    writeFileSync(hashPath, `${expectedHash}\n`, 'utf8');
    return { ok: true, exePath, cached: false, cscPath };
  } finally {
    try {
      rmSync(srcPath, { force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

function buildPosixGitShimScript(
  bakedRealGit: string | undefined,
  nodeExecPath: string,
  nodeShimPath: string,
  isElectron: boolean,
): string {
  const escapedBakedGit = escapePosixSingleQuotes(bakedRealGit ?? '');
  const escapedBlockMsg = escapePosixSingleQuotes(GIT_SHIM_BLOCK_MESSAGE);
  const escapedNodeExec = escapePosixSingleQuotes(nodeExecPath);
  const escapedNodeShim = escapePosixSingleQuotes(nodeShimPath);
  const safeBuiltinsCase = Array.from(SAFE_GIT_BUILTINS).sort().join('|');

  return `#!/bin/sh
${GIT_SHIM_POSIX_MARKER}
# Fast-path POSIX git guardrail: blocks push/send-pack in ~1ms, passes safe builtins directly,
# and delegates non-builtin/potential-alias invocations to git-shim.mjs (single source of truth).

_24h_baked_git='${escapedBakedGit}'
_24h_node_exec='${escapedNodeExec}'
_24h_baked_node_shim='${escapedNodeShim}'
_24h_is_electron='${isElectron ? '1' : '0'}'

_24h_block=0
if [ "\${TWENTYFOUR_BLOCK_GIT_PUSH:-}" = "0" ]; then
  _24h_block=0
elif [ "\${TWENTYFOUR_BLOCK_GIT_PUSH:-}" = "1" ]; then
  _24h_block=1
elif [ -n "\${TWENTYFOUR_PANE_ID:-}" ] && [ "\${TWENTYFOUR_BLOCK_PUSH:-1}" != "0" ]; then
  _24h_block=1
fi

# Returns: 0 = definitely blocked, 1 = definitely safe (fast pass-through), 2 = delegate to git-shim.mjs
_24h_classify_args() {
  while [ $# -gt 0 ]; do
    _arg="$1"
    case "$_arg" in
      -v|--version|-h|--help|--html-path|--man-path|--info-path|--exec-path|--list-cmds=*)
        return 1
        ;;
      -C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env|--attr-source)
        shift
        [ $# -gt 0 ] && shift
        ;;
      -C?*|-c?*|--git-dir=*|--work-tree=*|--namespace=*|--super-prefix=*|--config-env=*|--attr-source=*|--exec-path=*)
        shift
        ;;
      -p|--paginate|-P|--no-pager|--no-replace-objects|--no-lazy-fetch|--bare|--literal-pathspecs|--no-literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks|--no-advice)
        shift
        ;;
      --*)
        return 1
        ;;
      -?*)
        _rest="\${_arg#-}"
        while :; do
          case "$_rest" in
            p*|P*) _rest="\${_rest#?}" ;;
            *) break ;;
          esac
        done
        case "$_rest" in
          '')
            shift
            ;;
          v|h)
            return 1
            ;;
          C|c)
            shift
            [ $# -gt 0 ] && shift
            ;;
          C?*|c?*)
            shift
            ;;
          *)
            return 1
            ;;
        esac
        ;;
      *)
        case "$_arg" in
          [Pp][Uu][Ss][Hh]|[Ss][Ee][Nn][Dd]-[Pp][Aa][Cc][Kk])
            return 0
            ;;
          ${safeBuiltinsCase})
            return 1
            ;;
          *)
            return 2
            ;;
        esac
        ;;
    esac
  done
  return 1
}

if [ "$_24h_block" = "1" ]; then
  _24h_classify_args "$@"
  _24h_cls=$?
  if [ "$_24h_cls" = "0" ]; then
    printf '%s\\n' '${escapedBlockMsg}' >&2
    exit ${GIT_SHIM_BLOCK_EXIT_CODE}
  elif [ "$_24h_cls" = "2" ]; then
    _24h_shim_js="$_24h_baked_node_shim"
    if [ ! -f "$_24h_shim_js" ]; then
      _24h_sdir="$(dirname "$0")"
      _24h_sreal="$(cd "$_24h_sdir" 2>/dev/null && pwd -P || printf '%s' "$_24h_sdir")"
      _24h_shim_js="\${_24h_sreal}/git-shim.mjs"
    fi
    if [ -n "$_24h_node_exec" ] && [ -x "$_24h_node_exec" ] && [ -f "$_24h_shim_js" ]; then
      if [ "$_24h_is_electron" = "1" ]; then
        export ELECTRON_RUN_AS_NODE=1
      fi
      exec "$_24h_node_exec" "$_24h_shim_js" "$@"
    elif command -v node >/dev/null 2>&1 && [ -f "$_24h_shim_js" ]; then
      exec node "$_24h_shim_js" "$@"
    else
      printf '%s\\n' '[24hours guardrail] unable to run git alias verifier (node runtime unavailable).' >&2
      exit ${GIT_SHIM_BLOCK_EXIT_CODE}
    fi
  fi
fi

# Fast path: pre-validated real git matching TWENTYFOUR_REAL_GIT (zero extra forks)
if [ -n "$_24h_baked_git" ] && [ "\${TWENTYFOUR_REAL_GIT:-}" = "$_24h_baked_git" ] && [ -f "$_24h_baked_git" ] && [ -x "$_24h_baked_git" ]; then
  exec "$_24h_baked_git" "$@"
fi

_24h_self_dir="$(dirname "$0")"
_24h_self_real="$(cd "$_24h_self_dir" 2>/dev/null && pwd -P || printf '%s' "$_24h_self_dir")"

_24h_is_valid_real_git() {
  _cand="$1"
  [ -n "$_cand" ] || return 1
  case "$_cand" in
    /*) ;;
    *) return 1 ;;
  esac
  [ -f "$_cand" ] && [ -x "$_cand" ] || return 1
  _cdir="$(dirname "$_cand")"
  _cdir_real="$(cd "$_cdir" 2>/dev/null && pwd -P || printf '%s' "$_cdir")"
  if [ "$_cdir_real" = "$_24h_self_real" ]; then
    return 1
  fi
  if LC_ALL=C dd bs=512 count=1 < "$_cand" 2>/dev/null | LC_ALL=C grep -Fq '${GIT_SHIM_POSIX_MARKER}'; then
    return 1
  fi
  return 0
}

_24h_real_git=""
if [ -n "\${TWENTYFOUR_REAL_GIT:-}" ] && _24h_is_valid_real_git "$TWENTYFOUR_REAL_GIT"; then
  _24h_real_git="$TWENTYFOUR_REAL_GIT"
fi

if [ -z "$_24h_real_git" ]; then
  _24h_had_noglob=0
  case "$-" in *f*) _24h_had_noglob=1 ;; esac
  set -f
  _old_ifs="$IFS"
  IFS=':'
  for _dir in \${PATH:-}; do
    [ -n "$_dir" ] || continue
    _dir_real="$(cd "$_dir" 2>/dev/null && pwd -P || printf '%s' "$_dir")"
    if [ "$_dir_real" = "$_24h_self_real" ]; then
      continue
    fi
    _cand="\${_dir%/}/git"
    if _24h_is_valid_real_git "$_cand"; then
      _24h_real_git="$_cand"
      break
    fi
  done
  IFS="$_old_ifs"
  if [ "$_24h_had_noglob" = "0" ]; then set +f; fi
fi

if [ -z "$_24h_real_git" ] && [ -n "$_24h_baked_git" ] && _24h_is_valid_real_git "$_24h_baked_git"; then
  _24h_real_git="$_24h_baked_git"
fi

if [ -z "$_24h_real_git" ]; then
  for _fb in /usr/bin/git /usr/local/bin/git /opt/homebrew/bin/git; do
    if _24h_is_valid_real_git "$_fb"; then
      _24h_real_git="$_fb"
      break
    fi
  done
fi

if [ -z "$_24h_real_git" ]; then
  printf '%s\\n' '[24hours guardrail] real git executable not found in PATH.' >&2
  exit 127
fi

exec "$_24h_real_git" "$@"
`;
}

function buildNodeGitShimScript(bakedRealGit: string | undefined): string {
  return `// ${GIT_SHIM_POSIX_MARKER}
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const POSIX_MARKER = ${JSON.stringify(GIT_SHIM_POSIX_MARKER)};
const WINDOWS_MARKER = ${JSON.stringify(GIT_SHIM_WINDOWS_MARKER)};
const BINARY_MARKER = ${JSON.stringify(GIT_SHIM_BINARY_MARKER)};
const BLOCK_EXIT_CODE = ${GIT_SHIM_BLOCK_EXIT_CODE};
const BLOCK_MESSAGE = ${JSON.stringify(GIT_SHIM_BLOCK_MESSAGE)};
const BAKED_REAL_GIT = ${JSON.stringify(bakedRealGit ?? '')};
const MAX_ALIAS_DEPTH = ${MAX_ALIAS_DEPTH};
const MAX_SHELL_DEPTH = ${MAX_SHELL_DEPTH};

const BLOCKED_SUBCOMMANDS = new Set(${JSON.stringify(Array.from(BLOCKED_SUBCOMMANDS))});
const SAFE_GIT_BUILTINS = new Set(${JSON.stringify(Array.from(SAFE_GIT_BUILTINS))});
const INFO_GLOBAL_FLAGS = new Set(${JSON.stringify(Array.from(INFO_GLOBAL_FLAGS))});
const VALUE_GLOBAL_FLAGS = new Set(${JSON.stringify(Array.from(VALUE_GLOBAL_FLAGS))});
const CONFIG_CONTEXT_VALUE_FLAGS = new Set(${JSON.stringify(Array.from(CONFIG_CONTEXT_VALUE_FLAGS))});
const ATTACHED_GLOBAL_FLAG_PREFIXES = ${JSON.stringify(ATTACHED_GLOBAL_FLAG_PREFIXES)};
const BOOLEAN_GLOBAL_FLAGS = new Set(${JSON.stringify(Array.from(BOOLEAN_GLOBAL_FLAGS))});
const SHELL_PREFIX_KEYWORDS = new Set(${JSON.stringify(Array.from(SHELL_PREFIX_KEYWORDS))});
const SHELL_WRAPPER_COMMANDS = new Set(${JSON.stringify(Array.from(SHELL_WRAPPER_COMMANDS))});
const SHELL_INTERPRETER_NAMES = new Set(${JSON.stringify(Array.from(SHELL_INTERPRETER_NAMES))});

const IS_WIN = process.platform === 'win32';
const SELF_FILE = fileURLToPath(import.meta.url);
const SELF_DIR = dirname(SELF_FILE);

function realpathOrResolve(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function norm(p) {
  const r = resolve(p);
  return IS_WIN ? r.toLowerCase() : r;
}

const CANONICAL_SELF_DIR = norm(realpathOrResolve(SELF_DIR));

function readHeadBytes(filePath, maxBytes) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function isShimFile(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    const headBuf = readHeadBytes(filePath, 512);
    if (!headBuf) return false;
    const head = headBuf.toString('latin1');
    if (head.includes(POSIX_MARKER) || head.includes(WINDOWS_MARKER) || head.includes(BINARY_MARKER)) {
      return true;
    }
    if (st.size <= 64 * 1024 && filePath.toLowerCase().endsWith('.exe')) {
      const fullBuf = readHeadBytes(filePath, st.size);
      if (fullBuf && fullBuf.includes(BINARY_MARKER)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isValidRealGit(candidate) {
  if (!candidate || !isAbsolute(candidate) || !existsSync(candidate)) return false;
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (!IS_WIN) accessSync(candidate, fsConstants.X_OK);
  } catch {
    return false;
  }
  const candDir = norm(dirname(realpathOrResolve(candidate)));
  const prefix = CANONICAL_SELF_DIR.endsWith(sep) ? CANONICAL_SELF_DIR : CANONICAL_SELF_DIR + sep;
  if (candDir === CANONICAL_SELF_DIR || candDir.startsWith(prefix)) return false;
  if (isShimFile(candidate)) return false;
  return true;
}

function isBlockingEnabled(env) {
  const explicit = env.TWENTYFOUR_BLOCK_GIT_PUSH;
  if (explicit === '0') return false;
  if (explicit === '1') return true;
  if (typeof env.TWENTYFOUR_PANE_ID === 'string' && env.TWENTYFOUR_PANE_ID.length > 0) {
    return env.TWENTYFOUR_BLOCK_PUSH !== '0';
  }
  return false;
}

function splitGitAliasArgs(rawValue) {
  const args = [];
  let current = '';
  let inToken = false;
  let quote = null;

  for (let i = 0; i < rawValue.length; i += 1) {
    const ch = rawValue[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\\\' && i + 1 < rawValue.length) {
        const next = rawValue[i + 1];
        if (next === '"' || next === '\\\\') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\\\\' && i + 1 < rawValue.length) {
      current += rawValue[i + 1];
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\\t' || ch === '\\n' || ch === '\\r') {
      if (inToken) {
        args.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) return null;
  if (inToken) args.push(current);
  return args;
}

function readDollarCommandSubstitution(input, openParenIdx) {
  let depth = 1;
  let quote = null;
  let i = openParenIdx + 1;
  while (i < input.length && depth > 0) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\\\' && i + 1 < input.length) {
        i += 2;
        continue;
      }
      if (ch === '"') quote = null;
      i += 1;
      continue;
    }
    if (ch === '\\\\' && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    i += 1;
  }
  const endIdx = depth === 0 ? i - 1 : input.length - 1;
  const body = input.slice(openParenIdx + 1, depth === 0 ? endIdx : input.length);
  return { body, endIdx };
}

function readBacktickSubstitution(input, openIdx) {
  let body = '';
  let i = openIdx + 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '\\\\' && i + 1 < input.length) {
      const next = input[i + 1];
      if (next === '\`' || next === '$' || next === '\\\\') {
        body += next;
        i += 2;
        continue;
      }
    }
    if (ch === '\`') return { body, endIdx: i };
    body += ch;
    i += 1;
  }
  return { body, endIdx: input.length - 1 };
}

function extractSubstitutionsFromHeredocBody(body, substitutions) {
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\\\' && i + 1 < body.length) {
      const next = body[i + 1];
      if (next === '$' || next === '\`' || next === '\\\\' || next === '\\n') {
        i += 1;
        continue;
      }
    }
    if (ch === '$' && body[i + 1] === '(') {
      if (body[i + 2] === '(') {
        i += 1;
      } else {
        const { body: subBody, endIdx } = readDollarCommandSubstitution(body, i + 1);
        substitutions.push(subBody);
        i = endIdx;
      }
      continue;
    }
    if (ch === '\`') {
      const { body: subBody, endIdx } = readBacktickSubstitution(body, i);
      substitutions.push(subBody);
      i = endIdx;
    }
  }
}

function parseHeredocSpec(input, startIdx) {
  let idx = startIdx;
  let stripTabs = false;
  if (input[idx] === '-') {
    stripTabs = true;
    idx += 1;
  }
  while (idx < input.length && (input[idx] === ' ' || input[idx] === '\\t')) idx += 1;
  let delimiter = '';
  let quoted = false;
  let q = null;
  while (idx < input.length) {
    const ch = input[idx];
    if (q === "'") {
      if (ch === "'") q = null;
      else delimiter += ch;
      idx += 1;
      continue;
    }
    if (q === '"') {
      if (ch === '"') q = null;
      else if (ch === '\\\\' && idx + 1 < input.length) {
        const next = input[idx + 1];
        if (next === '"' || next === '\\\\') {
          delimiter += next;
          idx += 2;
          continue;
        }
        delimiter += ch;
      } else {
        delimiter += ch;
      }
      idx += 1;
      continue;
    }
    if (
      ch === ' ' || ch === '\\t' || ch === '\\r' || ch === '\\n' ||
      ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')' ||
      ch === '<' || ch === '>'
    ) {
      break;
    }
    if (ch === "'" || ch === '"') {
      quoted = true;
      q = ch;
      idx += 1;
      continue;
    }
    if (ch === '\\\\' && idx + 1 < input.length) {
      quoted = true;
      delimiter += input[idx + 1];
      idx += 2;
      continue;
    }
    delimiter += ch;
    idx += 1;
  }
  const hasToken = delimiter.length > 0 || quoted;
  return {
    spec: hasToken ? { delimiter, quoted, stripTabs } : null,
    nextIdx: idx,
  };
}

function consumePendingHeredocs(input, newlineIdx, pendingHeredocs, substitutions) {
  let pos = newlineIdx + 1;
  while (pendingHeredocs.length > 0 && pos <= input.length) {
    const hd = pendingHeredocs.shift();
    const bodyLines = [];
    while (pos <= input.length) {
      if (pos >= input.length) {
        pos = input.length;
        break;
      }
      const nextNl = input.indexOf('\\n', pos);
      const rawLine = nextNl === -1 ? input.slice(pos) : input.slice(pos, nextNl);
      const line = rawLine.endsWith('\\r') ? rawLine.slice(0, -1) : rawLine;
      const candidate = hd.stripTabs ? line.replace(/^\\t+/, '') : line;
      pos = nextNl === -1 ? input.length : nextNl + 1;
      if (candidate === hd.delimiter) break;
      bodyLines.push(line);
    }
    if (!hd.quoted && bodyLines.length > 0) {
      extractSubstitutionsFromHeredocBody(bodyLines.join('\\n'), substitutions);
    }
  }
  return pos - 1;
}

function lexShellCommands(input) {
  const commands = [];
  const substitutions = [];
  const pendingHeredocs = [];
  let currentCmd = [];
  let currentWord = '';
  let inWord = false;
  let quote = null;

  const flushWord = () => {
    if (inWord) {
      currentCmd.push(currentWord);
      currentWord = '';
      inWord = false;
    }
  };

  const flushCmd = () => {
    flushWord();
    if (currentCmd.length > 0) {
      commands.push(currentCmd);
      currentCmd = [];
    }
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else currentWord += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\\\' && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === '\\\\' || next === '$' || next === '\`' || next === '\\n') {
          if (next !== '\\n') currentWord += next;
          i += 1;
        } else {
          currentWord += ch;
        }
      } else if (ch === '$' && input[i + 1] === '(') {
        if (input[i + 2] === '(') {
          currentWord += '$(';
          i += 1;
        } else {
          const { body, endIdx } = readDollarCommandSubstitution(input, i + 1);
          substitutions.push(body);
          i = endIdx;
        }
      } else if (ch === '\`') {
        const { body, endIdx } = readBacktickSubstitution(input, i);
        substitutions.push(body);
        i = endIdx;
      } else {
        currentWord += ch;
      }
      continue;
    }

    if (ch === '\\\\' && i + 1 < input.length) {
      const next = input[i + 1];
      if (next !== '\\n') {
        currentWord += next;
        inWord = true;
      }
      i += 1;
      continue;
    }
    if (ch === '#' && !inWord) {
      while (i < input.length && input[i] !== '\\n') i += 1;
      if (i < input.length && input[i] === '\\n') i -= 1;
      else flushCmd();
      continue;
    }
    if (ch === '<' && input[i + 1] === '<') {
      flushWord();
      if (input[i + 2] === '<') {
        i += 2;
        continue;
      }
      const { spec, nextIdx } = parseHeredocSpec(input, i + 2);
      if (spec) pendingHeredocs.push(spec);
      i = nextIdx - 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(') {
      inWord = true;
      if (input[i + 2] === '(') {
        currentWord += '$(';
        i += 1;
      } else {
        const { body, endIdx } = readDollarCommandSubstitution(input, i + 1);
        substitutions.push(body);
        i = endIdx;
      }
      continue;
    }
    if (ch === '\`') {
      inWord = true;
      const { body, endIdx } = readBacktickSubstitution(input, i);
      substitutions.push(body);
      i = endIdx;
      continue;
    }
    if (ch === '\\n') {
      flushCmd();
      if (pendingHeredocs.length > 0) {
        i = consumePendingHeredocs(input, i, pendingHeredocs, substitutions);
      }
      continue;
    }
    if (ch === ';' || ch === '(' || ch === ')') {
      flushCmd();
      continue;
    }
    if (ch === '&' || ch === '|') {
      if ((ch === '&' && input[i + 1] === '&') || (ch === '|' && input[i + 1] === '|') || (ch === '|' && input[i + 1] === '&')) {
        i += 1;
      }
      flushCmd();
      continue;
    }
    if (ch === ' ' || ch === '\\t' || ch === '\\r') {
      flushWord();
      continue;
    }
    currentWord += ch;
    inWord = true;
  }

  flushCmd();
  return { commands, substitutions };
}

function isEnvAssignmentWord(word) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

function extractBasenameLower(cmd) {
  const parts = cmd.split(/[\\\\/]/);
  return (parts[parts.length - 1] || '').toLowerCase();
}

function readEnvGitConfigAliases(env) {
  const aliases = new Map();
  const countKey = Object.keys(env).find((k) => k.toLowerCase() === 'git_config_count');
  const count = Number.parseInt((countKey ? env[countKey] : undefined) || '0', 10);
  if (!Number.isFinite(count) || count <= 0) return aliases;
  for (let i = 0; i < count; i += 1) {
    const keyName =
      env['GIT_CONFIG_KEY_' + i] ??
      env[Object.keys(env).find((k) => k.toLowerCase() === 'git_config_key_' + i) || ''];
    const value =
      env['GIT_CONFIG_VALUE_' + i] ??
      env[Object.keys(env).find((k) => k.toLowerCase() === 'git_config_value_' + i) || ''] ??
      '';
    if (typeof keyName === 'string' && keyName.toLowerCase().startsWith('alias.')) {
      const aliasName = keyName.slice('alias.'.length).toLowerCase();
      if (aliasName) aliases.set(aliasName, value);
    }
  }
  return aliases;
}

function recordInlineAliasSpec(spec, aliases, env, fromConfigEnv) {
  const eqIdx = spec.indexOf('=');
  if (eqIdx <= 0) return;
  const rawKey = spec.slice(0, eqIdx);
  if (!rawKey.toLowerCase().startsWith('alias.')) return;
  const aliasName = rawKey.slice('alias.'.length).toLowerCase();
  if (!aliasName) return;
  const rawVal = spec.slice(eqIdx + 1);
  aliases.set(aliasName, fromConfigEnv ? (env[rawVal] || '') : rawVal);
}

function scanGitArgs(args, env, inheritedAliases) {
  const inlineAliases = new Map(inheritedAliases || readEnvGitConfigAliases(env));
  const globalContextArgs = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (INFO_GLOBAL_FLAGS.has(arg) || arg.startsWith('--list-cmds=')) {
      return { infoOnly: true, unknownGlobalOption: false, subcommand: null, subcommandArgs: [], globalContextArgs, inlineAliases };
    }
    if (VALUE_GLOBAL_FLAGS.has(arg)) {
      if (i + 1 < args.length) {
        if (CONFIG_CONTEXT_VALUE_FLAGS.has(arg)) globalContextArgs.push(arg, args[i + 1]);
        i += 1;
      }
      continue;
    }
    if (arg === '-c') {
      if (i + 1 < args.length) {
        globalContextArgs.push('-c', args[i + 1]);
        recordInlineAliasSpec(args[i + 1], inlineAliases, env, false);
        i += 1;
      }
      continue;
    }
    if (arg === '--config-env') {
      if (i + 1 < args.length) {
        globalContextArgs.push('--config-env', args[i + 1]);
        recordInlineAliasSpec(args[i + 1], inlineAliases, env, true);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--config-env=')) {
      globalContextArgs.push(arg);
      recordInlineAliasSpec(arg.slice('--config-env='.length), inlineAliases, env, true);
      continue;
    }
    if (arg.startsWith('-C') && arg.length > 2) {
      globalContextArgs.push('-C', arg.slice(2));
      continue;
    }
    if (ATTACHED_GLOBAL_FLAG_PREFIXES.some((p) => arg.startsWith(p))) {
      if (arg.startsWith('--git-dir=') || arg.startsWith('--work-tree=') || arg.startsWith('--namespace=')) {
        globalContextArgs.push(arg);
      }
      continue;
    }
    if (arg.startsWith('-c') && arg.length > 2) {
      globalContextArgs.push('-c', arg.slice(2));
      recordInlineAliasSpec(arg.slice(2), inlineAliases, env, false);
      continue;
    }
    if (BOOLEAN_GLOBAL_FLAGS.has(arg)) continue;
    if (arg.startsWith('--')) {
      return { infoOnly: false, unknownGlobalOption: true, subcommand: null, subcommandArgs: [], globalContextArgs, inlineAliases };
    }
    if (arg.startsWith('-') && arg.length > 1) {
      let rest = arg.slice(1);
      while (rest.startsWith('p') || rest.startsWith('P')) rest = rest.slice(1);
      if (rest.length === 0) continue;
      if (rest === 'v' || rest === 'h') {
        return { infoOnly: true, unknownGlobalOption: false, subcommand: null, subcommandArgs: [], globalContextArgs, inlineAliases };
      }
      if (rest === 'C') {
        if (i + 1 < args.length) {
          globalContextArgs.push('-C', args[i + 1]);
          i += 1;
        }
        continue;
      }
      if (rest.startsWith('C')) {
        globalContextArgs.push('-C', rest.slice(1));
        continue;
      }
      if (rest === 'c') {
        if (i + 1 < args.length) {
          globalContextArgs.push('-c', args[i + 1]);
          recordInlineAliasSpec(args[i + 1], inlineAliases, env, false);
          i += 1;
        }
        continue;
      }
      if (rest.startsWith('c')) {
        globalContextArgs.push('-c', rest.slice(1));
        recordInlineAliasSpec(rest.slice(1), inlineAliases, env, false);
        continue;
      }
      return { infoOnly: false, unknownGlobalOption: true, subcommand: null, subcommandArgs: [], globalContextArgs, inlineAliases };
    }
    return {
      infoOnly: false,
      unknownGlobalOption: false,
      subcommand: arg,
      subcommandArgs: args.slice(i + 1),
      globalContextArgs,
      inlineAliases,
    };
  }
  return { infoOnly: false, unknownGlobalOption: false, subcommand: null, subcommandArgs: [], globalContextArgs, inlineAliases };
}

function queryEffectiveGitAliases(globalContextArgs, env, realGit, cache) {
  if (!realGit) return { skipped: true };
  const cacheKey = JSON.stringify(globalContextArgs);
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  const res = spawnSync(realGit, [...globalContextArgs, 'config', '--get-regexp', '-z', '^alias\\\\.'], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (res.error || (res.status !== 0 && res.status !== 1)) {
    const stderrText = typeof res.stderr === 'string' ? res.stderr.trim() : '';
    const diagnostic =
      stderrText || (res.error ? res.error.message : 'git config exited with status ' + String(res.status));
    const failed = { ok: false, diagnostic };
    cache.set(cacheKey, failed);
    return failed;
  }
  const aliases = new Map();
  if (res.status === 0 && typeof res.stdout === 'string') {
    for (const rec of res.stdout.split('\\u0000')) {
      if (!rec) continue;
      const nl = rec.indexOf('\\n');
      const rawKey = nl >= 0 ? rec.slice(0, nl) : rec;
      const value = nl >= 0 ? rec.slice(nl + 1) : '';
      if (rawKey.toLowerCase().startsWith('alias.')) {
        const aliasName = rawKey.slice('alias.'.length).toLowerCase();
        if (aliasName) aliases.set(aliasName, value);
      }
    }
  }
  const okRes = { ok: true, aliases };
  cache.set(cacheKey, okRes);
  return okRes;
}

function isShellScriptBlocked(script, contextArgs, inlineAliases, env, realGit, visitedAliases, aliasDepth, shellDepth, aliasCache) {
  if (shellDepth >= MAX_SHELL_DEPTH) return { blocked: true };
  const { commands, substitutions } = lexShellCommands(script);

  for (const sub of substitutions) {
    const subVerdict = isShellScriptBlocked(sub, contextArgs, inlineAliases, env, realGit, visitedAliases, aliasDepth, shellDepth + 1, aliasCache);
    if (subVerdict.blocked) return subVerdict;
  }

  for (const words of commands) {
    let idx = 0;
    let cmdEnv = env;
    const assignEnv = (pair) => {
      const eqIdx = pair.indexOf('=');
      if (eqIdx > 0) {
        if (cmdEnv === env) cmdEnv = { ...env };
        cmdEnv[pair.slice(0, eqIdx)] = pair.slice(eqIdx + 1);
      }
    };
    while (idx < words.length) {
      const w = words[idx];
      if (isEnvAssignmentWord(w)) {
        assignEnv(w);
        idx += 1;
        continue;
      }
      if (SHELL_PREFIX_KEYWORDS.has(w)) {
        idx += 1;
        continue;
      }
      const base = extractBasenameLower(w);
      if (SHELL_WRAPPER_COMMANDS.has(base)) {
        idx += 1;
        while (idx < words.length) {
          const opt = words[idx];
          if (opt === '--') {
            idx += 1;
            break;
          }
          if (base === 'env' && (opt === '-u' || opt === '-C' || opt === '-S')) {
            idx += 2;
            continue;
          }
          if (base === 'nice' && opt === '-n') {
            idx += 2;
            continue;
          }
          if (base === 'env' && isEnvAssignmentWord(opt)) {
            assignEnv(opt);
            idx += 1;
            continue;
          }
          if (opt.startsWith('-')) {
            idx += 1;
            continue;
          }
          break;
        }
        continue;
      }
      break;
    }
    if (idx >= words.length) continue;
    const cmdBase = extractBasenameLower(words[idx]);
    const cmdArgs = words.slice(idx + 1);

    if (
      cmdBase === 'git-push' ||
      cmdBase === 'git-push.exe' ||
      cmdBase === 'git-send-pack' ||
      cmdBase === 'git-send-pack.exe'
    ) {
      return { blocked: true };
    }
    if (cmdBase === 'git' || cmdBase === 'git.exe') {
      const innerVerdict = shouldBlockArgs(
        cmdArgs,
        cmdEnv,
        realGit,
        contextArgs,
        cmdEnv === env ? inlineAliases : undefined,
        visitedAliases,
        aliasDepth + 1,
        shellDepth + 1,
        cmdEnv === env ? aliasCache : new Map(),
      );
      if (innerVerdict.blocked) return innerVerdict;
      continue;
    }
    if (SHELL_INTERPRETER_NAMES.has(cmdBase) || cmdBase === 'sh.exe' || cmdBase === 'bash.exe') {
      for (let j = 0; j < cmdArgs.length; j += 1) {
        const flag = cmdArgs[j];
        if (flag === '--') break;
        if (flag === '-c' || (/^-[A-Za-z]*c[A-Za-z]*$/.test(flag) && !flag.startsWith('--'))) {
          const nested = cmdArgs[j + 1];
          if (typeof nested === 'string') {
            const nestedVerdict = isShellScriptBlocked(
              nested,
              contextArgs,
              inlineAliases,
              cmdEnv,
              realGit,
              visitedAliases,
              aliasDepth,
              shellDepth + 1,
              cmdEnv === env ? aliasCache : new Map(),
            );
            if (nestedVerdict.blocked) return nestedVerdict;
          }
          break;
        }
        if (!flag.startsWith('-')) break;
      }
      continue;
    }
    if (cmdBase === 'cmd' || cmdBase === 'cmd.exe') {
      for (let j = 0; j < cmdArgs.length; j += 1) {
        const flag = cmdArgs[j].toLowerCase();
        if (flag === '/c' || flag === '/k') {
          const nested = cmdArgs.slice(j + 1).join(' ');
          if (nested) {
            const nestedVerdict = isShellScriptBlocked(
              nested,
              contextArgs,
              inlineAliases,
              cmdEnv,
              realGit,
              visitedAliases,
              aliasDepth,
              shellDepth + 1,
              cmdEnv === env ? aliasCache : new Map(),
            );
            if (nestedVerdict.blocked) return nestedVerdict;
          }
          break;
        }
      }
    }
  }
  return { blocked: false };
}

function shouldBlockArgs(
  args,
  env,
  realGit,
  inheritedContextArgs = [],
  inheritedAliases = undefined,
  visitedAliases = new Set(),
  aliasDepth = 0,
  shellDepth = 0,
  aliasCache = new Map(),
) {
  const scanned = scanGitArgs(args, env, inheritedAliases);
  if (scanned.infoOnly || scanned.unknownGlobalOption || !scanned.subcommand) return { blocked: false };

  const sub = scanned.subcommand;
  const lower = sub.toLowerCase();
  if (BLOCKED_SUBCOMMANDS.has(lower)) return { blocked: true };
  if (SAFE_GIT_BUILTINS.has(sub)) return { blocked: false };
  if (visitedAliases.has(lower)) return { blocked: false };
  if (aliasDepth >= MAX_ALIAS_DEPTH) return { blocked: true };

  const effectiveContextArgs = [...inheritedContextArgs, ...scanned.globalContextArgs];
  const queryResult = queryEffectiveGitAliases(effectiveContextArgs, env, realGit, aliasCache);
  if (!queryResult.skipped && !queryResult.ok) {
    return { blocked: true, diagnostic: queryResult.diagnostic };
  }
  const aliasValue = queryResult.skipped
    ? scanned.inlineAliases.get(lower)
    : queryResult.aliases.get(lower);
  if (aliasValue === undefined) return { blocked: false };

  const nextVisited = new Set(visitedAliases);
  nextVisited.add(lower);

  const trimmedStart = aliasValue.trimStart();
  if (!trimmedStart) return { blocked: false };
  if (trimmedStart.startsWith('!')) {
    return isShellScriptBlocked(
      trimmedStart.slice(1),
      effectiveContextArgs,
      scanned.inlineAliases,
      env,
      realGit,
      nextVisited,
      aliasDepth + 1,
      shellDepth + 1,
      aliasCache,
    );
  }

  const expandedArgs = splitGitAliasArgs(aliasValue);
  if (!expandedArgs || expandedArgs.length === 0) return { blocked: false };

  return shouldBlockArgs(
    [...expandedArgs, ...scanned.subcommandArgs],
    env,
    realGit,
    effectiveContextArgs,
    scanned.inlineAliases,
    nextVisited,
    aliasDepth + 1,
    shellDepth,
    aliasCache,
  );
}

function findRealGit(env) {
  const fromEnv = (env.TWENTYFOUR_REAL_GIT || '').trim();
  if (fromEnv && isValidRealGit(fromEnv)) return fromEnv;

  const pathKey = IS_WIN ? Object.keys(env).find((k) => k.toLowerCase() === 'path') : 'PATH';
  const rawPath = pathKey ? (env[pathKey] || '') : '';
  const delim = IS_WIN ? ';' : ':';
  const names = IS_WIN ? ['git.exe', 'git.cmd', 'git.bat', 'git.com'] : ['git'];

  for (const rawDir of rawPath.split(delim)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    if (norm(realpathOrResolve(dir)) === CANONICAL_SELF_DIR) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isValidRealGit(candidate)) return candidate;
    }
  }

  if (BAKED_REAL_GIT && isValidRealGit(BAKED_REAL_GIT)) return BAKED_REAL_GIT;

  const fallbacks = IS_WIN
    ? ${JSON.stringify(WINDOWS_GIT_FALLBACKS)}
    : ${JSON.stringify(POSIX_GIT_FALLBACKS)};
  for (const fb of fallbacks) {
    if (isValidRealGit(fb)) return fb;
  }
  return undefined;
}

const argv = process.argv.slice(2);
const realGit = findRealGit(process.env);
if (isBlockingEnabled(process.env)) {
  const verdict = shouldBlockArgs(argv, process.env, realGit);
  if (verdict.blocked) {
    if (verdict.diagnostic) {
      process.stderr.write('[24hours guardrail] alias verification failed: ' + verdict.diagnostic + '\\n');
    }
    process.stderr.write(BLOCK_MESSAGE + '\\n');
    process.exit(BLOCK_EXIT_CODE);
  }
}

if (!realGit) {
  process.stderr.write('[24hours guardrail] real git executable not found in PATH.\\n');
  process.exit(127);
}

const result = spawnSync(realGit, argv, { stdio: 'inherit', windowsHide: false });
if (result.error) {
  process.stderr.write('[24hours guardrail] failed to invoke git: ' + result.error.message + '\\n');
  process.exit(127);
}
if (result.signal) {
  try {
    process.kill(process.pid, result.signal);
  } catch {
    process.exit(128);
  }
}
process.exit(result.status ?? 0);
`;
}

function buildRemoteHelperPosixScript(): string {
  const escapedBlockMsg = escapePosixSingleQuotes(GIT_SHIM_BLOCK_MESSAGE);
  return `#!/bin/sh
${GIT_SHIM_POSIX_MARKER} (git-remote-24hours-push-blocked)
printf '%s\\n' '${escapedBlockMsg}' >&2
exit ${GIT_SHIM_BLOCK_EXIT_CODE}
`;
}

function buildRemoteHelperWindowsScript(): string {
  const msg = escapeWindowsBatchPercent(GIT_SHIM_BLOCK_MESSAGE);
  return [
    '@echo off',
    `${GIT_SHIM_WINDOWS_MARKER} (git-remote-24hours-push-blocked)`,
    `echo ${msg} 1>&2`,
    `exit /b ${GIT_SHIM_BLOCK_EXIT_CODE}`,
    '',
  ].join('\r\n');
}

const BASH_LOGIN_PROMPT_HOOK_EXPR =
  'if [ -r "${TWENTYFOUR_BASH_PROMPT_HOOK:-}" ]; then . "$TWENTYFOUR_BASH_PROMPT_HOOK"; fi';

const BASH_PREPEND_PATH_BLOCK = [
  'if [ -n "${TWENTYFOUR_BIN_DIR:-}" ]; then',
  '  _24h_had_noglob=0',
  '  case "$-" in *f*) _24h_had_noglob=1 ;; esac',
  '  set -f',
  '  _24h_new_path="$TWENTYFOUR_BIN_DIR"',
  '  _24h_old_ifs="$IFS"',
  "  IFS=':'",
  '  for _24h_entry in ${PATH:-}; do',
  '    [ -n "$_24h_entry" ] || continue',
  '    if [ "$_24h_entry" != "$TWENTYFOUR_BIN_DIR" ]; then',
  '      _24h_new_path="${_24h_new_path}:${_24h_entry}"',
  '    fi',
  '  done',
  '  IFS="$_24h_old_ifs"',
  '  if [ "$_24h_had_noglob" = "0" ]; then set +f; fi',
  '  export PATH="$_24h_new_path"',
  '  unset _24h_had_noglob _24h_new_path _24h_old_ifs _24h_entry',
  'fi',
].join('\n');

/**
 * Generates managed `zsh` (`ZDOTDIR`) and `bash` (`BASH_ENV`, `--rcfile`, and one-shot login
 * `PROMPT_COMMAND` hook) initialization scripts inside `<dataDir>/shell-init/` so `/etc/zprofile`
 * (`path_helper`) or user rc files cannot demote `<dataDir>/bin` below system `/usr/bin` in `PATH`,
 * while preserving native `shopt -q login_shell`, single `.bashrc` execution, and original `ZDOTDIR`.
 */
export function ensureManagedShellInit(dataDir: string): EnsureManagedShellInitResult {
  const shellInitDir = join(resolve(dataDir), 'shell-init');
  const zshDir = join(shellInitDir, 'zsh');
  const bashDir = join(shellInitDir, 'bash');
  mkdirSync(zshDir, { recursive: true });
  mkdirSync(bashDir, { recursive: true });

  const zshRestoreBlock = [
    '_24h_user_zdotdir="$HOME"',
    'if [ "${TWENTYFOUR_HAS_ORIG_ZDOTDIR:-0}" = "1" ]; then',
    '  _24h_user_zdotdir="${TWENTYFOUR_ORIG_ZDOTDIR:-}"',
    '  export ZDOTDIR="$_24h_user_zdotdir"',
    'else',
    '  unset ZDOTDIR',
    'fi',
  ].join('\n');

  const zshPrependBlock = [
    'if [ -n "${TWENTYFOUR_BIN_DIR:-}" ]; then',
    '  path=("$TWENTYFOUR_BIN_DIR" ${path:#"$TWENTYFOUR_BIN_DIR"})',
    '  export PATH',
    'fi',
  ].join('\n');

  const zshTrackUserZdotChange = [
    'if [ "${TWENTYFOUR_HAS_ORIG_ZDOTDIR:-0}" = "1" ]; then',
    '  if [ "${ZDOTDIR:-}" != "${TWENTYFOUR_ORIG_ZDOTDIR:-}" ]; then',
    '    if [ -n "${ZDOTDIR+x}" ]; then',
    '      export TWENTYFOUR_ORIG_ZDOTDIR="$ZDOTDIR"',
    '      export TWENTYFOUR_HAS_ORIG_ZDOTDIR="1"',
    '    else',
    '      export TWENTYFOUR_ORIG_ZDOTDIR=""',
    '      export TWENTYFOUR_HAS_ORIG_ZDOTDIR="0"',
    '    fi',
    '  fi',
    'elif [ -n "${ZDOTDIR+x}" ] && [ "${ZDOTDIR:-}" != "${TWENTYFOUR_MANAGED_ZDOTDIR:-}" ]; then',
    '  export TWENTYFOUR_ORIG_ZDOTDIR="$ZDOTDIR"',
    '  export TWENTYFOUR_HAS_ORIG_ZDOTDIR="1"',
    'fi',
  ].join('\n');

  const zshEnvScript = `# 24hours managed zsh .zshenv
${zshRestoreBlock}
if [ -n "$_24h_user_zdotdir" ] && [ "$_24h_user_zdotdir" != "\${TWENTYFOUR_MANAGED_ZDOTDIR:-}" ] && [ -r "$_24h_user_zdotdir/.zshenv" ]; then
  . "$_24h_user_zdotdir/.zshenv"
fi
${zshTrackUserZdotChange}
${zshPrependBlock}
if [[ -o login || -o interactive ]] && [ -n "\${TWENTYFOUR_MANAGED_ZDOTDIR:-}" ]; then
  export ZDOTDIR="$TWENTYFOUR_MANAGED_ZDOTDIR"
else
  unset TWENTYFOUR_MANAGED_ZDOTDIR TWENTYFOUR_ORIG_ZDOTDIR TWENTYFOUR_HAS_ORIG_ZDOTDIR
fi
unset _24h_user_zdotdir
`;

  const zshProfileScript = `# 24hours managed zsh .zprofile (runs after /etc/zprofile and macOS path_helper)
${zshRestoreBlock}
if [ -n "$_24h_user_zdotdir" ] && [ "$_24h_user_zdotdir" != "\${TWENTYFOUR_MANAGED_ZDOTDIR:-}" ] && [ -r "$_24h_user_zdotdir/.zprofile" ]; then
  . "$_24h_user_zdotdir/.zprofile"
fi
${zshTrackUserZdotChange}
${zshPrependBlock}
if [ -n "\${TWENTYFOUR_MANAGED_ZDOTDIR:-}" ]; then
  export ZDOTDIR="$TWENTYFOUR_MANAGED_ZDOTDIR"
fi
unset _24h_user_zdotdir
`;

  const zshRcScript = `# 24hours managed zsh .zshrc
${zshRestoreBlock}
if [ -n "$_24h_user_zdotdir" ] && [ "$_24h_user_zdotdir" != "\${TWENTYFOUR_MANAGED_ZDOTDIR:-}" ] && [ -r "$_24h_user_zdotdir/.zshrc" ]; then
  . "$_24h_user_zdotdir/.zshrc"
fi
${zshTrackUserZdotChange}
${zshPrependBlock}
if [[ -o login ]] && [ -n "\${TWENTYFOUR_MANAGED_ZDOTDIR:-}" ]; then
  export ZDOTDIR="$TWENTYFOUR_MANAGED_ZDOTDIR"
else
  unset TWENTYFOUR_MANAGED_ZDOTDIR TWENTYFOUR_ORIG_ZDOTDIR TWENTYFOUR_HAS_ORIG_ZDOTDIR
fi
unset _24h_user_zdotdir
`;

  const zshLoginScript = `# 24hours managed zsh .zlogin (final login init; restores original ZDOTDIR)
${zshRestoreBlock}
if [ -n "$_24h_user_zdotdir" ] && [ "$_24h_user_zdotdir" != "\${TWENTYFOUR_MANAGED_ZDOTDIR:-}" ] && [ -r "$_24h_user_zdotdir/.zlogin" ]; then
  . "$_24h_user_zdotdir/.zlogin"
fi
${zshPrependBlock}
unset _24h_user_zdotdir TWENTYFOUR_MANAGED_ZDOTDIR TWENTYFOUR_ORIG_ZDOTDIR TWENTYFOUR_HAS_ORIG_ZDOTDIR
`;

  writeFileSync(join(zshDir, '.zshenv'), zshEnvScript, 'utf8');
  writeFileSync(join(zshDir, '.zprofile'), zshProfileScript, 'utf8');
  writeFileSync(join(zshDir, '.zshrc'), zshRcScript, 'utf8');
  writeFileSync(join(zshDir, '.zlogin'), zshLoginScript, 'utf8');

  const bashEnvPath = join(bashDir, 'env.sh');
  const bashEnvScript = `# 24hours managed BASH_ENV hook (runs for bash -c and bash -l -c after profile/rc; persists across nested subshells)
if [ -z "\${_24H_BASH_ENV_SOURCING_ORIG:-}" ]; then
  _24h_orig_bash_env="\${TWENTYFOUR_ORIG_BASH_ENV:-}"
  _24h_has_orig_bash_env="\${TWENTYFOUR_HAS_ORIG_BASH_ENV:-0}"
  _24h_managed_bash_env="\${TWENTYFOUR_MANAGED_BASH_ENV:-}"
  if [ "$_24h_has_orig_bash_env" = "1" ] && [ -n "$_24h_orig_bash_env" ] && [ "$_24h_orig_bash_env" != "$_24h_managed_bash_env" ] && [ -r "$_24h_orig_bash_env" ]; then
    export _24H_BASH_ENV_SOURCING_ORIG=1
    . "$_24h_orig_bash_env"
    unset _24H_BASH_ENV_SOURCING_ORIG
  fi
  if [ -n "$_24h_managed_bash_env" ]; then
    export BASH_ENV="$_24h_managed_bash_env"
  fi
  unset _24h_orig_bash_env _24h_has_orig_bash_env _24h_managed_bash_env
fi
${BASH_PREPEND_PATH_BLOCK}
`;
  writeFileSync(bashEnvPath, bashEnvScript, 'utf8');

  const bashRcPath = join(bashDir, 'bashrc.sh');
  const bashRcScript = `# 24hours managed non-login interactive bash --rcfile (sources user .bashrc once, then prepends PATH)
if [ -r /etc/bash.bashrc ]; then
  . /etc/bash.bashrc
elif [ -r /etc/bashrc ]; then
  . /etc/bashrc
fi
if [ -n "\${HOME:-}" ] && [ -r "$HOME/.bashrc" ]; then
  . "$HOME/.bashrc"
fi
${BASH_PREPEND_PATH_BLOCK}
`;
  writeFileSync(bashRcPath, bashRcScript, 'utf8');

  const bashLoginPromptHookPath = join(bashDir, 'login-prompt-hook.sh');
  const bashLoginPromptHookScript = `# 24hours managed one-shot login bash PROMPT_COMMAND hook
${BASH_PREPEND_PATH_BLOCK}
_24h_expected_pc='${escapePosixSingleQuotes(BASH_LOGIN_PROMPT_HOOK_EXPR)}'
if [ "\${PROMPT_COMMAND:-}" = "$_24h_expected_pc" ]; then
  if [ "\${TWENTYFOUR_HAS_ORIG_PROMPT_COMMAND:-0}" = "1" ]; then
    PROMPT_COMMAND="\${TWENTYFOUR_ORIG_PROMPT_COMMAND:-}"
  else
    unset PROMPT_COMMAND
  fi
fi
unset _24h_expected_pc TWENTYFOUR_ORIG_PROMPT_COMMAND TWENTYFOUR_HAS_ORIG_PROMPT_COMMAND TWENTYFOUR_BASH_PROMPT_HOOK
`;
  writeFileSync(bashLoginPromptHookPath, bashLoginPromptHookScript, 'utf8');

  return {
    shellInitDir,
    zshDir,
    bashEnvPath,
    bashRcPath,
    bashLoginPromptHookPath,
    bashInitPath: bashRcPath,
  };
}

function isManagedZdotdirPath(candidate: string | undefined, managedZshDir: string): boolean {
  if (!candidate) return false;
  if (candidate === managedZshDir) return true;
  try {
    const head = readHeadBytes(join(candidate, '.zshenv'), 64);
    return Boolean(head && head.toString('utf8').includes('# 24hours managed zsh .zshenv'));
  } catch {
    return false;
  }
}

function isManagedBashEnvPath(candidate: string | undefined, managedBashEnvPath: string): boolean {
  if (!candidate) return false;
  if (candidate === managedBashEnvPath) return true;
  try {
    const head = readHeadBytes(candidate, 64);
    return Boolean(head && head.toString('utf8').includes('# 24hours managed BASH_ENV hook'));
  } catch {
    return false;
  }
}

/**
 * Injects universal POSIX managed shell environment hooks (`TWENTYFOUR_BIN_DIR`, managed
 * `ZDOTDIR`, and managed `BASH_ENV`) into EVERY managed pane environment so even non-shell
 * top-level panes (e.g. `node`, `claude`, `omp`, `agy`) keep `<dataDir>/bin` first in `PATH`
 * whenever they spawn child `zsh -l` / `zsh -l -c` / `bash -l -c` / `bash -c` processes.
 */
export function injectManagedShellEnv(
  env: Record<string, string>,
  shellInit: EnsureManagedShellInitResult,
  cliBinDir: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const nextEnv: Record<string, string> = { ...env };
  if (platform === 'win32') return nextEnv;

  nextEnv.TWENTYFOUR_BIN_DIR = cliBinDir;

  // Managed ZDOTDIR (preserve true user original ZDOTDIR across nested launches)
  if (!isManagedZdotdirPath(nextEnv.ZDOTDIR, shellInit.zshDir)) {
    const hasOrigZdot = Object.prototype.hasOwnProperty.call(nextEnv, 'ZDOTDIR');
    nextEnv.TWENTYFOUR_ORIG_ZDOTDIR = hasOrigZdot ? (nextEnv.ZDOTDIR ?? '') : '';
    nextEnv.TWENTYFOUR_HAS_ORIG_ZDOTDIR = hasOrigZdot ? '1' : '0';
  }
  nextEnv.TWENTYFOUR_MANAGED_ZDOTDIR = shellInit.zshDir;
  nextEnv.ZDOTDIR = shellInit.zshDir;

  // Managed BASH_ENV (preserve true user original BASH_ENV across nested launches)
  if (!isManagedBashEnvPath(nextEnv.BASH_ENV, shellInit.bashEnvPath)) {
    const hasOrigBashEnv = Object.prototype.hasOwnProperty.call(nextEnv, 'BASH_ENV');
    nextEnv.TWENTYFOUR_ORIG_BASH_ENV = hasOrigBashEnv ? (nextEnv.BASH_ENV ?? '') : '';
    nextEnv.TWENTYFOUR_HAS_ORIG_BASH_ENV = hasOrigBashEnv ? '1' : '0';
  }
  nextEnv.TWENTYFOUR_MANAGED_BASH_ENV = shellInit.bashEnvPath;
  nextEnv.BASH_ENV = shellInit.bashEnvPath;

  return nextEnv;
}

/**
 * Applies managed launch wiring for top-level POSIX shell panes while preserving native
 * `login_shell` semantics and single `.bashrc` execution:
 * - `zsh`: ensures managed `ZDOTDIR` unless `-f` / `--no-rcs` / `--no-globalrcs` was requested
 *   (in which case original `ZDOTDIR` is restored);
 * - non-login interactive `bash` (e.g. Linux default `args: []`): launches with `--rcfile bashrc.sh`;
 * - login `bash -l` / `bash --login`: preserves `-l` / `--login` intact (`shopt -q login_shell`
 *   stays true, `.bashrc` executes once via `.bash_profile`), ensures `BASH_ENV` (for `-l -c`),
 *   and attaches a self-cleaning one-shot `PROMPT_COMMAND` hook for interactive login sessions.
 */
export function applyManagedShellInit(
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  shellInit: EnsureManagedShellInitResult,
  cliBinDir: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; env: Record<string, string> } {
  const nextArgs = [...args];
  if (platform === 'win32') {
    return { command, args: nextArgs, env: { ...env } };
  }

  const nextEnv = injectManagedShellEnv(env, shellInit, cliBinDir, platform);
  const base = basename(command).toLowerCase();

  if (base === 'zsh') {
    const skipsRcs = nextArgs.some((a) => a === '-f' || a === '--no-rcs' || a === '--no-globalrcs');
    if (skipsRcs) {
      if (nextEnv.TWENTYFOUR_HAS_ORIG_ZDOTDIR === '1') {
        nextEnv.ZDOTDIR = nextEnv.TWENTYFOUR_ORIG_ZDOTDIR ?? '';
      } else {
        delete nextEnv.ZDOTDIR;
      }
      delete nextEnv.TWENTYFOUR_MANAGED_ZDOTDIR;
      delete nextEnv.TWENTYFOUR_ORIG_ZDOTDIR;
      delete nextEnv.TWENTYFOUR_HAS_ORIG_ZDOTDIR;
    }
    return { command, args: nextArgs, env: nextEnv };
  }

  if (base === 'bash') {
    const isLogin = nextArgs.some((a) => a === '-l' || a === '--login');
    const hasCommandFlag = nextArgs.some((a) => a === '-c' || /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    const hasCustomRc = nextArgs.some(
      (a) => a === '--init-file' || a === '--rcfile' || a === '--norc',
    );

    if (isLogin) {
      // Preserve -l / --login so `shopt -q login_shell` remains true and `.bashrc` runs once.
      if (!hasCommandFlag) {
        const hasOrigPc = Object.prototype.hasOwnProperty.call(nextEnv, 'PROMPT_COMMAND');
        nextEnv.TWENTYFOUR_ORIG_PROMPT_COMMAND = hasOrigPc ? (nextEnv.PROMPT_COMMAND ?? '') : '';
        nextEnv.TWENTYFOUR_HAS_ORIG_PROMPT_COMMAND = hasOrigPc ? '1' : '0';
        nextEnv.TWENTYFOUR_BASH_PROMPT_HOOK = shellInit.bashLoginPromptHookPath;
        nextEnv.PROMPT_COMMAND = BASH_LOGIN_PROMPT_HOOK_EXPR;
      }
      return { command, args: nextArgs, env: nextEnv };
    }

    if (!hasCommandFlag && !hasCustomRc) {
      return {
        command,
        args: ['--rcfile', shellInit.bashRcPath, ...nextArgs],
        env: nextEnv,
      };
    }
  }

  return { command, args: nextArgs, env: nextEnv };
}

/**
 * Generates cross-platform `git` guardrail shims (`git` POSIX fast-path delegating aliases to
 * `git-shim.mjs`, Windows `git.cmd` + native `git.exe`, and `git-remote-24hours-push-blocked`
 * native defense-in-depth remote helper) inside `<dataDir>/bin`.
 */
export function ensureGitShim(
  dataDir: string,
  options: EnsureGitShimOptions = {},
): EnsureGitShimResult {
  const binDir = join(resolve(dataDir), 'bin');
  mkdirSync(binDir, { recursive: true });

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const isElectron = options.isElectron ?? Boolean(process.versions.electron);

  const realGitPath =
    options.realGitPath && isValidRealGitCandidate(options.realGitPath, binDir, platform)
      ? options.realGitPath
      : resolveRealGitPath(undefined, binDir, env, platform);

  const nodeShimPath = join(binDir, 'git-shim.mjs');
  writeFileSync(nodeShimPath, buildNodeGitShimScript(realGitPath), 'utf8');

  const posixShimPath = join(binDir, 'git');
  writeFileSync(
    posixShimPath,
    buildPosixGitShimScript(realGitPath, execPath, nodeShimPath, isElectron),
    'utf8',
  );

  const remoteHelperPosixPath = join(binDir, 'git-remote-24hours-push-blocked');
  writeFileSync(remoteHelperPosixPath, buildRemoteHelperPosixScript(), 'utf8');

  const remoteHelperWindowsPath = join(binDir, 'git-remote-24hours-push-blocked.cmd');
  writeFileSync(remoteHelperWindowsPath, buildRemoteHelperWindowsScript(), 'utf8');

  if (platform !== 'win32') {
    for (const file of [posixShimPath, remoteHelperPosixPath]) {
      try {
        chmodSync(file, 0o755);
      } catch {
        // ignore chmod errors on restricted filesystems
      }
    }
  }

  const windowsShimPath = join(binDir, 'git.cmd');
  const winExec = escapeWindowsBatchPercent(execPath);
  const winShim = escapeWindowsBatchPercent(nodeShimPath);
  const winLines = [
    '@echo off',
    GIT_SHIM_WINDOWS_MARKER,
    'setlocal',
    ...(isElectron ? ['set "ELECTRON_RUN_AS_NODE=1"'] : []),
    `"${winExec}" "${winShim}" %*`,
    'exit /b %ERRORLEVEL%',
    '',
  ];
  writeFileSync(windowsShimPath, winLines.join('\r\n'), 'utf8');

  const windowsNativeExeResult = ensureWindowsNativeGitExe(binDir, {
    nodeShimPath,
    execPath,
    isElectron,
    platform,
    env,
    cscPath: options.cscPath,
    compileRunner: options.compileRunner,
  });

  const windowsExePath = windowsNativeExeResult.ok ? windowsNativeExeResult.exePath : undefined;
  const windowsExeError =
    platform === 'win32' && !windowsNativeExeResult.ok
      ? (windowsNativeExeResult.reason ?? 'windows_git_exe_build_failed')
      : undefined;

  return {
    binDir,
    posixShimPath,
    windowsShimPath,
    windowsExePath,
    windowsExeError,
    windowsNativeExePath: windowsExePath,
    windowsNativeExeResult,
    nodeShimPath,
    remoteHelperPosixPath,
    remoteHelperWindowsPath,
    realGitPath,
  };
}
