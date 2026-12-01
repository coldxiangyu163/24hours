import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { HOOK_ENV_VARS } from '@24hours/shared';

export const GIT_SHIM_POSIX_MARKER = '# 24hours git push guardrail shim';
export const GIT_SHIM_WINDOWS_MARKER = '@rem 24hours git push guardrail shim';
export const GIT_SHIM_BLOCK_EXIT_CODE = 126;
export const GIT_SHIM_BLOCK_MESSAGE =
  '[24hours guardrail] git push is blocked inside 24hours-managed panes. Commit locally and merge via Merge Gate; push manually from an external terminal.';

const BLOCKED_SUBCOMMANDS = new Set(['push', 'send-pack']);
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
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--no-advice',
]);

const POSIX_GIT_FALLBACKS = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
const WINDOWS_GIT_FALLBACKS = [
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'C:\\Program Files\\Git\\bin\\git.exe',
  'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
  'C:\\Program Files (x86)\\Git\\bin\\git.exe',
];
const WINDOWS_GIT_CANDIDATES = ['git.exe', 'git.cmd', 'git.bat', 'git.com'];

export interface ParsedGitInvocation {
  subcommand: string | null;
  blocked: boolean;
  matchedAlias?: string;
}

export interface EnsureGitShimOptions {
  isElectron?: boolean;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  realGitPath?: string;
}

export interface EnsureGitShimResult {
  binDir: string;
  posixShimPath: string;
  windowsShimPath: string;
  nodeShimPath: string;
  realGitPath?: string;
}

function realpathOrResolve(targetPath: string): string {
  try {
    return realpathSync.native(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function normalizeForPlatform(targetPath: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? targetPath.toLowerCase() : targetPath;
}

function isInsideOrEqualDir(
  candidatePath: string,
  excludedDir: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (!excludedDir) return false;
  const canonicalCandidate = normalizeForPlatform(realpathOrResolve(candidatePath), platform);
  const canonicalDir = normalizeForPlatform(realpathOrResolve(excludedDir), platform);
  const candidateParent = normalizeForPlatform(
    realpathOrResolve(dirname(candidatePath)),
    platform,
  );
  const prefix = canonicalDir.endsWith(sep) ? canonicalDir : `${canonicalDir}${sep}`;
  return (
    canonicalCandidate === canonicalDir ||
    canonicalCandidate.startsWith(prefix) ||
    candidateParent === canonicalDir ||
    candidateParent.startsWith(prefix)
  );
}

/**
 * Reads the first 512 bytes of `filePath` and returns true if it contains a 24hours git shim marker.
 * Prevents recursive chaining across symlinks or nested self-hosted daemons.
 */
export function is24hoursGitShimFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(512);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return false;
    const header = buf.subarray(0, bytesRead).toString('utf8');
    return (
      header.includes(GIT_SHIM_POSIX_MARKER) || header.includes(GIT_SHIM_WINDOWS_MARKER)
    );
  } catch {
    return false;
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

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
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

function splitShellWords(input: string): string[] {
  const words: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && i + 1 < input.length) {
        i += 1;
        current += input[i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\\') {
      escape = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        words.push(current);
        current = '';
      }
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '|') {
      if (current.length > 0) {
        words.push(current);
        current = '';
      }
      words.push(ch);
      continue;
    }
    current += ch;
  }

  if (current.length > 0) words.push(current);
  return words;
}

function isAliasValueBlocked(rawValue: string, env: NodeJS.ProcessEnv): boolean {
  const trimmed = rawValue.trimStart();
  if (!trimmed) return false;

  if (trimmed.startsWith('!')) {
    const tokens = splitShellWords(trimmed.slice(1));
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      const base = tok.split(/[\\/]/).pop()?.toLowerCase() ?? '';
      if (base === 'git-push' || base === 'git-push.exe' || base === 'git-send-pack' || base === 'git-send-pack.exe') {
        return true;
      }
      if (base === 'git' || base === 'git.exe') {
        const segment: string[] = [];
        for (let j = i + 1; j < tokens.length; j += 1) {
          const next = tokens[j]!;
          if (next === ';' || next === '&' || next === '|') break;
          segment.push(next);
        }
        if (parseGitSubcommand(segment, env).blocked) {
          return true;
        }
      }
    }
    return false;
  }

  const firstRaw = trimmed.split(/\s+/, 1)[0] ?? '';
  const first = firstRaw.replace(/^(["'])(.*)\1$/, '$2').toLowerCase();
  return BLOCKED_SUBCOMMANDS.has(first);
}

function recordInlineAlias(
  spec: string,
  aliases: Map<string, boolean>,
  env: NodeJS.ProcessEnv,
  fromConfigEnv = false,
): void {
  const eqIdx = spec.indexOf('=');
  if (eqIdx <= 0) return;
  const rawKey = spec.slice(0, eqIdx);
  if (!rawKey.toLowerCase().startsWith('alias.')) return;
  const aliasName = rawKey.slice('alias.'.length).toLowerCase();
  if (!aliasName) return;

  let value = spec.slice(eqIdx + 1);
  if (fromConfigEnv) {
    value = env[value] ?? '';
  }
  aliases.set(aliasName, isAliasValueBlocked(value, env));
}

/**
 * Pure parser for Git global options and subcommand resolution.
 * Handles `-C`, `-c` (including inline `alias.*`), `--git-dir`, `--work-tree`, `--namespace`,
 * `--super-prefix`, `--config-env`, `--attr-source`, `--exec-path`, boolean flags, and bundled
 * short flags (`-PC`, `-pC<dir>`, `-Pc`).
 */
export function parseGitSubcommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedGitInvocation {
  const inlineAliases = new Map<string, boolean>();

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;

    if (INFO_GLOBAL_FLAGS.has(arg) || arg.startsWith('--list-cmds=')) {
      return { subcommand: null, blocked: false };
    }

    if (VALUE_GLOBAL_FLAGS.has(arg)) {
      i += 1;
      continue;
    }

    if (arg === '-c') {
      if (i + 1 < args.length) {
        recordInlineAlias(args[i + 1]!, inlineAliases, env, false);
        i += 1;
      }
      continue;
    }

    if (arg === '--config-env') {
      if (i + 1 < args.length) {
        recordInlineAlias(args[i + 1]!, inlineAliases, env, true);
        i += 1;
      }
      continue;
    }

    if (arg.startsWith('--config-env=')) {
      recordInlineAlias(arg.slice('--config-env='.length), inlineAliases, env, true);
      continue;
    }

    if (
      (arg.startsWith('-C') && arg.length > 2) ||
      ATTACHED_GLOBAL_FLAG_PREFIXES.some((prefix) => arg.startsWith(prefix))
    ) {
      continue;
    }

    if (arg.startsWith('-c') && arg.length > 2) {
      recordInlineAlias(arg.slice(2), inlineAliases, env, false);
      continue;
    }

    if (BOOLEAN_GLOBAL_FLAGS.has(arg)) {
      continue;
    }

    if (arg.startsWith('--')) {
      return { subcommand: null, blocked: false };
    }

    if (arg.startsWith('-') && arg.length > 1) {
      let rest = arg.slice(1);
      while (rest.startsWith('p') || rest.startsWith('P')) {
        rest = rest.slice(1);
      }
      if (rest.length === 0) continue;
      if (rest === 'v' || rest === 'h') {
        return { subcommand: null, blocked: false };
      }
      if (rest === 'C') {
        i += 1;
        continue;
      }
      if (rest.startsWith('C')) {
        continue;
      }
      if (rest === 'c') {
        if (i + 1 < args.length) {
          recordInlineAlias(args[i + 1]!, inlineAliases, env, false);
          i += 1;
        }
        continue;
      }
      if (rest.startsWith('c')) {
        recordInlineAlias(rest.slice(1), inlineAliases, env, false);
        continue;
      }
      return { subcommand: null, blocked: false };
    }

    const lower = arg.toLowerCase();
    if (BLOCKED_SUBCOMMANDS.has(lower)) {
      return { subcommand: arg, blocked: true };
    }
    if (inlineAliases.get(lower) === true) {
      return { subcommand: arg, blocked: true, matchedAlias: lower };
    }
    return { subcommand: arg, blocked: false };
  }

  return { subcommand: null, blocked: false };
}

function escapePosixSingleQuotes(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function escapeWindowsBatchPercent(value: string): string {
  return value.replace(/%/g, '%%');
}

function buildPosixGitShimScript(bakedRealGit: string | undefined): string {
  const escapedBaked = escapePosixSingleQuotes(bakedRealGit ?? '');
  const escapedBlockMsg = escapePosixSingleQuotes(GIT_SHIM_BLOCK_MESSAGE);

  return `#!/bin/sh
${GIT_SHIM_POSIX_MARKER}
# Blocks git push / send-pack inside 24hours-managed panes without mutating .git/hooks or core.hooksPath.

_24h_baked_git='${escapedBaked}'

_24h_block=0
if [ "\${TWENTYFOUR_BLOCK_GIT_PUSH:-}" = "0" ]; then
  _24h_block=0
elif [ "\${TWENTYFOUR_BLOCK_GIT_PUSH:-}" = "1" ]; then
  _24h_block=1
elif [ -n "\${TWENTYFOUR_PANE_ID:-}" ] && [ "\${TWENTYFOUR_BLOCK_PUSH:-1}" != "0" ]; then
  _24h_block=1
fi

_24h_to_lower() {
  printf '%s' "$1" | LC_ALL=C tr 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' 'abcdefghijklmnopqrstuvwxyz'
}

_24h_alias_val_is_blocked() {
  _av="$1"
  while :; do
    case "$_av" in
      ' '*|'	'*) _av="\${_av#?}" ;;
      *) break ;;
    esac
  done
  case "$_av" in
    '')
      return 1
      ;;
    !*)
      _shell_body="\${_av#!}"
      _24h_had_noglob=0
      case "$-" in *f*) _24h_had_noglob=1 ;; esac
      set -f
      _in_git=0
      _skip_next=0
      _found_blocked=0
      _clean_body="$(printf '%s' "$_shell_body" | LC_ALL=C tr ';|&"\\047' '     ')"
      for _tok in $_clean_body; do
        if [ "$_skip_next" = "1" ]; then
          _skip_next=0
          continue
        fi
        _base="\${_tok##*/}"
        case "$_base" in
          [Gg][Ii][Tt]-[Pp][Uu][Ss][Hh]|[Gg][Ii][Tt]-[Pp][Uu][Ss][Hh].[Ee][Xx][Ee]|[Gg][Ii][Tt]-[Ss][Ee][Nn][Dd]-[Pp][Aa][Cc][Kk]|[Gg][Ii][Tt]-[Ss][Ee][Nn][Dd]-[Pp][Aa][Cc][Kk].[Ee][Xx][Ee])
            _found_blocked=1
            break
            ;;
          [Gg][Ii][Tt]|[Gg][Ii][Tt].[Ee][Xx][Ee])
            _in_git=1
            continue
            ;;
        esac
        if [ "$_in_git" = "1" ]; then
          case "$_tok" in
            -C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env|--attr-source)
              _skip_next=1
              continue
              ;;
            -*)
              continue
              ;;
            [Pp][Uu][Ss][Hh]|[Ss][Ee][Nn][Dd]-[Pp][Aa][Cc][Kk])
              _found_blocked=1
              break
              ;;
            *)
              _in_git=0
              ;;
          esac
        fi
      done
      if [ "$_24h_had_noglob" = "0" ]; then set +f; fi
      [ "$_found_blocked" = "1" ]
      return $?
      ;;
    *)
      _first="\${_av%%[ 	]*}"
      case "$_first" in
        \\"*\\") _first="\${_first#\\"}"; _first="\${_first%\\"}" ;;
        \\'*\\') _first="\${_first#\\'}"; _first="\${_first%\\'}" ;;
      esac
      case "$_first" in
        [Pp][Uu][Ss][Hh]|[Ss][Ee][Nn][Dd]-[Pp][Aa][Cc][Kk]) return 0 ;;
        *) return 1 ;;
      esac
      ;;
  esac
}

_24h_record_config() {
  case "$1" in
    [Aa][Ll][Ii][Aa][Ss].*=*)
      _k="\${1%%=*}"
      _v="\${1#*=}"
      _aname="\${_k#*.}"
      [ -n "$_aname" ] || return 0
      _alower="$(_24h_to_lower "$_aname")"
      if _24h_alias_val_is_blocked "$_v"; then
        _24h_aliases="\${_24h_aliases}
\${_alower}=1"
      else
        _24h_aliases="\${_24h_aliases}
\${_alower}=0"
      fi
      ;;
  esac
}

_24h_record_config_env() {
  case "$1" in
    [Aa][Ll][Ii][Aa][Ss].*=*)
      _k="\${1%%=*}"
      _envname="\${1#*=}"
      case "$_envname" in
        ''|*[!A-Za-z0-9_]*|[0-9]*) ;;
        *)
          eval "_envval=\\"\\\${\${_envname}:-}\\""
          _24h_record_config "\${_k}=\${_envval}"
          ;;
      esac
      ;;
  esac
}

_24h_should_block() {
  _24h_aliases=""
  while [ $# -gt 0 ]; do
    _arg="$1"
    case "$_arg" in
      -v|--version|-h|--help|--html-path|--man-path|--info-path|--exec-path|--list-cmds=*)
        return 1
        ;;
      -C|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source)
        shift
        [ $# -gt 0 ] && shift
        ;;
      -c)
        shift
        if [ $# -gt 0 ]; then
          _24h_record_config "$1"
          shift
        fi
        ;;
      --config-env)
        shift
        if [ $# -gt 0 ]; then
          _24h_record_config_env "$1"
          shift
        fi
        ;;
      --config-env=*)
        _24h_record_config_env "\${_arg#--config-env=}"
        shift
        ;;
      -C?*|--git-dir=*|--work-tree=*|--namespace=*|--super-prefix=*|--attr-source=*|--exec-path=*)
        shift
        ;;
      -c?*)
        _24h_record_config "\${_arg#-c}"
        shift
        ;;
      -p|--paginate|-P|--no-pager|--no-replace-objects|--no-lazy-fetch|--bare|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks|--no-advice)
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
          C)
            shift
            [ $# -gt 0 ] && shift
            ;;
          C?*)
            shift
            ;;
          c)
            shift
            if [ $# -gt 0 ]; then
              _24h_record_config "$1"
              shift
            fi
            ;;
          c?*)
            _24h_record_config "\${_rest#c}"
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
        esac
        if [ -n "$_24h_aliases" ]; then
          _sub_lower="$(_24h_to_lower "$_arg")"
          _matched_blocked=""
          _24h_had_noglob=0
          case "$-" in *f*) _24h_had_noglob=1 ;; esac
          set -f
          _old_ifs="$IFS"
          IFS='
'
          for _entry in $_24h_aliases; do
            case "$_entry" in
              "\${_sub_lower}=1") _matched_blocked=1 ;;
              "\${_sub_lower}=0") _matched_blocked=0 ;;
            esac
          done
          IFS="$_old_ifs"
          if [ "$_24h_had_noglob" = "0" ]; then set +f; fi
          if [ "$_matched_blocked" = "1" ]; then
            return 0
          fi
        fi
        return 1
        ;;
    esac
  done
  return 1
}

if [ "$_24h_block" = "1" ] && _24h_should_block "$@"; then
  printf '%s\\n' '${escapedBlockMsg}' >&2
  exit ${GIT_SHIM_BLOCK_EXIT_CODE}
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
const BLOCK_EXIT_CODE = ${GIT_SHIM_BLOCK_EXIT_CODE};
const BLOCK_MESSAGE = ${JSON.stringify(GIT_SHIM_BLOCK_MESSAGE)};
const BAKED_REAL_GIT = ${JSON.stringify(bakedRealGit ?? '')};

const BLOCKED_SUBCOMMANDS = new Set(['push', 'send-pack']);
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
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--no-advice',
]);

const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';

function realpathOrResolve(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

function norm(p) {
  return IS_WIN ? p.toLowerCase() : p;
}

const CANONICAL_SELF_DIR = norm(realpathOrResolve(SELF_DIR));
const SELF_PREFIX = CANONICAL_SELF_DIR.endsWith(sep)
  ? CANONICAL_SELF_DIR
  : CANONICAL_SELF_DIR + sep;

function isInsideSelf(candidate) {
  const c = norm(realpathOrResolve(candidate));
  const parent = norm(realpathOrResolve(dirname(candidate)));
  return c === CANONICAL_SELF_DIR || c.startsWith(SELF_PREFIX) || parent === CANONICAL_SELF_DIR || parent.startsWith(SELF_PREFIX);
}

function isShimFile(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(512);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return false;
    const header = buf.subarray(0, bytesRead).toString('utf8');
    return header.includes(POSIX_MARKER) || header.includes(WINDOWS_MARKER);
  } catch {
    return false;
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

function isValidRealGit(candidate) {
  if (!candidate || !isAbsolute(candidate) || !existsSync(candidate)) return false;
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (!IS_WIN) accessSync(candidate, fsConstants.X_OK);
  } catch {
    return false;
  }
  if (isInsideSelf(candidate)) return false;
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

function splitShellWords(input) {
  const words = [];
  let current = '';
  let quote = null;
  let escape = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\\\' && i + 1 < input.length) {
        i += 1;
        current += input[i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\\\\') {
      escape = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\\s/.test(ch)) {
      if (current.length > 0) {
        words.push(current);
        current = '';
      }
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '|') {
      if (current.length > 0) {
        words.push(current);
        current = '';
      }
      words.push(ch);
      continue;
    }
    current += ch;
  }
  if (current.length > 0) words.push(current);
  return words;
}

function isAliasValueBlocked(rawValue, env) {
  const trimmed = rawValue.trimStart();
  if (!trimmed) return false;
  if (trimmed.startsWith('!')) {
    const tokens = splitShellWords(trimmed.slice(1));
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      const base = (tok.split(/[\\\\/]/).pop() || '').toLowerCase();
      if (base === 'git-push' || base === 'git-push.exe' || base === 'git-send-pack' || base === 'git-send-pack.exe') {
        return true;
      }
      if (base === 'git' || base === 'git.exe') {
        const segment = [];
        for (let j = i + 1; j < tokens.length; j += 1) {
          const next = tokens[j];
          if (next === ';' || next === '&' || next === '|') break;
          segment.push(next);
        }
        if (shouldBlockArgs(segment, env)) return true;
      }
    }
    return false;
  }
  const firstRaw = trimmed.split(/\\s+/, 1)[0] || '';
  const first = firstRaw.replace(/^(["'])(.*)\\1$/, '$2').toLowerCase();
  return BLOCKED_SUBCOMMANDS.has(first);
}

function recordAlias(spec, aliases, env, fromConfigEnv) {
  const eqIdx = spec.indexOf('=');
  if (eqIdx <= 0) return;
  const rawKey = spec.slice(0, eqIdx);
  if (!rawKey.toLowerCase().startsWith('alias.')) return;
  const name = rawKey.slice('alias.'.length).toLowerCase();
  if (!name) return;
  let val = spec.slice(eqIdx + 1);
  if (fromConfigEnv) val = env[val] ?? '';
  aliases.set(name, isAliasValueBlocked(val, env));
}

function shouldBlockArgs(args, env) {
  const aliases = new Map();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (INFO_GLOBAL_FLAGS.has(arg) || arg.startsWith('--list-cmds=')) return false;
    if (VALUE_GLOBAL_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg === '-c') {
      if (i + 1 < args.length) {
        recordAlias(args[i + 1], aliases, env, false);
        i += 1;
      }
      continue;
    }
    if (arg === '--config-env') {
      if (i + 1 < args.length) {
        recordAlias(args[i + 1], aliases, env, true);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--config-env=')) {
      recordAlias(arg.slice('--config-env='.length), aliases, env, true);
      continue;
    }
    if ((arg.startsWith('-C') && arg.length > 2) || ATTACHED_GLOBAL_FLAG_PREFIXES.some((p) => arg.startsWith(p))) {
      continue;
    }
    if (arg.startsWith('-c') && arg.length > 2) {
      recordAlias(arg.slice(2), aliases, env, false);
      continue;
    }
    if (BOOLEAN_GLOBAL_FLAGS.has(arg)) continue;
    if (arg.startsWith('--')) return false;
    if (arg.startsWith('-') && arg.length > 1) {
      let rest = arg.slice(1);
      while (rest.startsWith('p') || rest.startsWith('P')) rest = rest.slice(1);
      if (rest.length === 0) continue;
      if (rest === 'v' || rest === 'h') return false;
      if (rest === 'C') {
        i += 1;
        continue;
      }
      if (rest.startsWith('C')) continue;
      if (rest === 'c') {
        if (i + 1 < args.length) {
          recordAlias(args[i + 1], aliases, env, false);
          i += 1;
        }
        continue;
      }
      if (rest.startsWith('c')) {
        recordAlias(rest.slice(1), aliases, env, false);
        continue;
      }
      return false;
    }
    const lower = arg.toLowerCase();
    return BLOCKED_SUBCOMMANDS.has(lower) || aliases.get(lower) === true;
  }
  return false;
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
if (isBlockingEnabled(process.env) && shouldBlockArgs(argv, process.env)) {
  process.stderr.write(BLOCK_MESSAGE + '\\n');
  process.exit(BLOCK_EXIT_CODE);
}

const realGit = findRealGit(process.env);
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

/**
 * Generates cross-platform `git` guardrail shims (`git` POSIX, `git.cmd` Windows, `git-shim.mjs` Node)
 * inside `<dataDir>/bin` so 24hours-managed PTY panes hard-block `git push` / `git send-pack`
 * without overriding `core.hooksPath` or disturbing repository `.git/hooks` / `.husky/`.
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

  const posixShimPath = join(binDir, 'git');
  writeFileSync(posixShimPath, buildPosixGitShimScript(realGitPath), 'utf8');
  if (platform !== 'win32') {
    try {
      chmodSync(posixShimPath, 0o755);
    } catch {
      // ignore chmod errors on restricted filesystems
    }
  }

  const nodeShimPath = join(binDir, 'git-shim.mjs');
  writeFileSync(nodeShimPath, buildNodeGitShimScript(realGitPath), 'utf8');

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

  return {
    binDir,
    posixShimPath,
    windowsShimPath,
    nodeShimPath,
    realGitPath,
  };
}
