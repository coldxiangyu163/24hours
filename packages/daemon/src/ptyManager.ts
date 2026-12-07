import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type * as NodePty from 'node-pty';
import {
  ensureCliShim as ensureSharedCliShim,
  type EnsureCliShimOptions,
  type EnsureCliShimResult,
} from '@24hours/cli/install';
import {
  BRACKETED_PASTE,
  DEFAULT_PTY_COLS,
  DEFAULT_PTY_ROWS,
  DEFAULT_SCROLLBACK_LINES,
  HOOK_ENV_VARS,
  OSC_STATUS_CODE,
  composePaneSystemPrompt,
  formatBlockedPaneDeliveryError,
  getAdapterPreset,
  getDraftShieldRemainingMs,
  isDraftShieldActive,
  isPaneBlockedForAutomatedDelivery,
  isPaneStatus,
  isValidPtySize,
  resolvePlatformShell,
  stripAnsi,
  type HandoffDeliveryStatus,
  type HookEventPayload,
  type PaneBufferReadMode,
  type PaneBufferResponse,
  type PaneConfig,
  type PaneDeliveryMode,
  type PaneRuntimeState,
  type PaneStatus,
  type StatusSignalSource,
  type Task,
  type TerminalDisplayFacts,
  type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from './errors.js';
import {
  TerminalQueryParser,
  buildTerminalQueryReply,
  resolveEffectiveDisplayFacts,
} from './terminalQueryResponder.js';
import { execFileCapture, randomToken } from './execUtil.js';
import type { WorktreeCleanupCheckResult } from './gitManager.js';
import {
  applyManagedShellInit,
  ensureGitShim,
  ensureManagedShellInit,
  injectGitPushBlockedConfigEnv,
  injectManagedShellEnv,
  queryRepoRemotePushUrlKeys,
  stripManaged24hoursGitConfigEnv,
  type EnsureGitShimOptions,
  type EnsureManagedShellInitResult,
} from './gitShim.js';
import type { CliScanner } from './scanner.js';
import { ShortTmpDirManager } from './shortTmpDir.js';
import type { DaemonStore } from './store.js';
import {
  TerminalMirror,
  type MirrorBufferReadMode,
  type PaneSnapshot,
} from './terminalMirror.js';

export {
  applyManagedShellInit,
  ensureGitShim,
  ensureManagedShellInit,
  ensureWindowsNativeGitExe,
  GIT_PUSH_BLOCKED_URL_KEY,
  GIT_SHIM_BINARY_MARKER,
  GIT_SHIM_BLOCK_EXIT_CODE,
  GIT_SHIM_BLOCK_MESSAGE,
  GIT_SHIM_POSIX_MARKER,
  GIT_SHIM_WINDOWS_MARKER,
  injectGitPushBlockedConfigEnv,
  injectManagedShellEnv,
  is24hoursGitShimFile,
  isGitPushBlockingEnabled,
  LEGACY_GIT_PRE_PUSH_HOOK_MARKER,
  MAX_ALIAS_DEPTH,
  parseGitSubcommand,
  queryRepoRemotePushUrlKeys,
  resolveRealGitPath,
  SAFE_GIT_BUILTINS,
  splitGitAliasArgs,
  stripManaged24hoursGitConfigEnv,
  type EnsureGitShimOptions,
  type EnsureGitShimResult,
  type EnsureManagedShellInitResult,
  type EnsureWindowsNativeGitExeOptions,
  type EnsureWindowsNativeGitExeResult,
  type ParsedGitInvocation,
  type ParseGitSubcommandOptions,
  type WindowsNativeExeCompileRunner,
} from './gitShim.js';

const require = createRequire(import.meta.url);
const pty = require('node-pty') as typeof NodePty;

export interface EnsureDarwinSpawnHelperOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  /** Override `node-pty` package directory (defaults to resolving `node-pty/package.json`). */
  nodePtyPkgDir?: string;
  /** Override Electron `process.resourcesPath` for packaged `app.asar.unpacked` resolution. */
  resourcesPath?: string;
}

/**
 * Ensures `node-pty`'s macOS `spawn-helper` binary has owner-execute permission (`0o100`).
 * Some tarballs / unpackers on macOS drop the executable bit on prebuilt `spawn-helper`,
 * causing `posix_spawnp failed`. Checks both dev `node_modules` and packaged
 * `app.asar.unpacked` locations; failures degrade silently and never block pane startup.
 */
export function ensureDarwinSpawnHelperExecutable(
  options: EnsureDarwinSpawnHelperOptions = {},
): string[] {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return [];

  const arch = options.arch ?? process.arch;
  const pkgDirs = new Set<string>();

  const addPkgDir = (dir: string | undefined) => {
    if (!dir) return;
    pkgDirs.add(dir);
    // When running from an Electron ASAR archive, native helpers live in `app.asar.unpacked`.
    const asarToken = `.asar${sep}`;
    const unpackedToken = `.asar.unpacked${sep}`;
    if (dir.includes(asarToken) && !dir.includes(unpackedToken)) {
      pkgDirs.add(dir.replace(asarToken, unpackedToken));
    }
  };

  if (options.nodePtyPkgDir) {
    addPkgDir(options.nodePtyPkgDir);
  } else {
    try {
      addPkgDir(dirname(require.resolve('node-pty/package.json')));
    } catch {
      // ignore if node-pty package.json cannot be resolved
    }
  }

  const resourcesPath =
    options.resourcesPath !== undefined
      ? options.resourcesPath
      : options.nodePtyPkgDir
        ? undefined
        : (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    pkgDirs.add(join(resourcesPath, 'app.asar.unpacked', 'node_modules', 'node-pty'));
  }

  const candidates = new Set<string>();
  for (const pkgDir of pkgDirs) {
    candidates.add(join(pkgDir, 'prebuilds', `darwin-${arch}`, 'spawn-helper'));
    candidates.add(join(pkgDir, 'build', 'Release', 'spawn-helper'));
  }

  const repaired: string[] = [];
  for (const candidate of candidates) {
    try {
      const st = statSync(candidate);
      if (!st.isFile()) continue;
      if ((st.mode & 0o100) === 0) {
        chmodSync(candidate, (st.mode & 0o777) | 0o755);
        repaired.push(candidate);
      }
    } catch {
      // Silent fallback on missing file, ASAR virtual path, or read-only filesystem
    }
  }

  return repaired;
}

let darwinSpawnHelperChecked = false;

function ensureDarwinSpawnHelperExecutableOnce(): void {
  if (darwinSpawnHelperChecked) return;
  darwinSpawnHelperChecked = true;
  ensureDarwinSpawnHelperExecutable();
}

export interface ResolveDarwinLsofOptions {
  env?: NodeJS.ProcessEnv;
  isExecutable?: (filePath: string) => boolean;
}

function defaultIsExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves `lsof` on macOS from `PATH`, falling back to `/usr/sbin/lsof` when `PATH`
 * omits `/usr/sbin` (common under GUI-launched Electron apps and minimal launchd envs).
 */
export function resolveDarwinLsofExecutable(options: ResolveDarwinLsofOptions = {}): string {
  const env = options.env ?? process.env;
  const isExecutable = options.isExecutable ?? defaultIsExecutableFile;

  let pathValue = '';
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === 'path' && typeof v === 'string') {
      pathValue = v;
      break;
    }
  }

  if (pathValue) {
    for (const rawDir of pathValue.split(':')) {
      const dir = rawDir.trim();
      if (!dir) continue;
      const candidate = join(dir, 'lsof');
      if (isExecutable(candidate)) {
        return candidate;
      }
    }
  }

  if (isExecutable('/usr/sbin/lsof')) {
    return '/usr/sbin/lsof';
  }

  return 'lsof';
}

const DEFAULT_MAX_SCROLLBACK_BYTES = 512 * 1024;
const PANE_SIZE_SAVE_DELAY_MS = 1_000;
const DEFAULT_SILENCE_IDLE_MS = 3_000;
const DEFAULT_STALL_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_RESTART_BACKOFF_BASE_MS = 1_000;
const EXPLICIT_STATUS_GRACE_MS = 400;
const DRAFT_STATUS_THROTTLE_MS = 1_000;
const SESSION_LOG_CAPTURE_INTERVAL_MS = 1_500;
const SESSION_LOG_TAIL_MAX_BYTES = 128 * 1024;
export const RESIZE_REDRAW_GRACE_MS = 600;
const RECENT_PROMPT_TEXT_LIMIT = 2_400;
const RECENT_PROMPT_MAX_LINES = 40;
const MAX_ACTIVE_PROMPT_TRAILING_CONTENT_LINES = 12;

export interface OscStatusSignal {
  status: PaneStatus;
  detail?: string;
}

const OSC_PATTERN = /\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const DEC_PRIVATE_MODE_PATTERN = /\x1b\[\?([0-9;]+)([hl])/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
// eslint-disable-next-line no-control-regex
const NON_NEWLINE_CONTROL_CHARS_RE = /[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g;
// Matches literal newlines OR CSI cursor positioning/movement (CUP/HVP, CHA, CUU/CUD/CNL/CPL, CUF/CUB).
// eslint-disable-next-line no-control-regex
const CSI_CURSOR_OR_NEWLINE_RE = /\r\n|\r|\n|\x1b\[(\d*)(?:;(\d*))?([HfABCDEFG])/g;
// eslint-disable-next-line no-control-regex
const HAS_CSI_CURSOR_RE = /\x1b\[\d*(?:;\d*)?[HfABCDEFG]/;
// eslint-disable-next-line no-control-regex
const CSI_ERASE_LINE_RE = /\x1b\[(?:0?K|2K)/;

// Matches one or more concatenated terminal protocol auto-responses emitted by xterm.js
// (focus reports, DA1/DA2/DA3, CPR/DSR, OSC 4/10/11/12 palette/color replies, DECRPM,
// Kitty keyboard query replies, XTVERSION, and window-size reports).
// eslint-disable-next-line no-control-regex
const TERMINAL_PROTOCOL_RESPONSE_RE = new RegExp(
  '^(?:' +
    [
      '\\x1b\\[[IO]', // Focus In / Focus Out
      '\\x1b\\[\\?[0-9;]*c', // DA1
      '\\x1b\\[>[0-9;]*c', // DA2
      '\\x1bP!\\|[0-9a-fA-F]*\\x1b\\\\', // DA3
      '\\x1bP[01]\\$r[^\\x1b]*\\x1b\\\\', // DECRPSS (reply to DECRQSS, e.g. Neovim)
      '\\x1b\\[\\??[0-9;]+R', // CPR / DECXCPR
      '\\x1b\\[[0-9;]+n', // DSR
      '\\x1b\\](?:4|10|11|12);[^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)', // OSC palette/color replies
      '\\x1b\\[\\??[0-9;]+\\$y', // DECRPM mode replies
      '\\x1b\\[\\?[0-9]+u', // Kitty keyboard protocol query reply
      '\\x1bP>\\|[^\\x1b]*\\x1b\\\\', // XTVERSION reply
      '\\x1b\\[[468];[0-9;]+t', // Window-size / cell-size / text-area reports
    ].join('|') +
    ')+$',
);

const TRUST_PROMPT_DETAIL = 'Trust folder prompt awaiting confirmation';
const TOOL_PERMISSION_PROMPT_DETAIL = 'Tool permission prompt awaiting confirmation';

const CLOSED_BOX_LINE_RE = /^([│┃║|])(.*)\1$/;
const SINGLE_SIDED_QUOTE_PREFIX_RE = /^[│┃║┆┇┊┋▏▎▍▌|]/;
const MARKDOWN_QUOTE_PREFIX_RE = /^>\s*/;
const NON_PROMPT_LIST_OR_CODE_PREFIX_RE =
  /^(?:[-*•●◦▪▸▹→]\s+|\+\s+|@@\s|\d+\s*[:|]\s|\/\/|\/\*|(?:const|let|var|return|expect|it|test|describe|import|export|function)\b)/i;
const REGEX_LITERAL_RE = /\/[^/\s][^/]{2,}\/[gimsuy]*/;
const PURE_BOX_OR_DIVIDER_RE = /^[\s╭╮╰╯┌┐└┘├┤┬┴┼─━═│┃║=·\-*_]+$/;

const TRUST_PROMPT_LINE_RE =
  /^(?:[?？]\s+)?do you trust the (?:contents of this project|files in this folder)\?(?:\s*(?:\[[^\]]{1,24}\]|\([^)]{1,24}\)))?$/i;
const PERMISSION_REQUESTING_LINE_RE =
  /^(?:[?？]\s+)?requesting permission for:\s*\S.{0,240}$/i;
const PERMISSION_RUN_CMD_LINE_RE =
  /^(?:[?？]\s+)?run this command\?(?:\s*(?:\[[^\]]{1,24}\]|\([^)]{1,24}\)))?$/i;
const PERMISSION_WANT_PROCEED_LINE_RE =
  /^(?:[?？]\s+)?do you want to (?:proceed|run this command|allow(?:\s+[^`'/]{1,120})?)\??(?:\s*(?:\[[^\]]{1,24}\]|\([^)]{1,24}\)))?$/i;
const PERMISSION_ALLOW_ONCE_ALWAYS_LINE_RE =
  /^(?:(?:[❯>›●○◉•]\s*)?(?:\d+[.)]\s*)?)?allow once\b.{0,40}\ballow always\b.{0,40}$/i;
const PERMISSION_ALLOW_ONCE_OPTION_RE =
  /^(?:(?:[❯>›●○◉•]\s*)?(?:\d+[.)]\s*)?)?allow once\b.{0,30}$/i;
const PERMISSION_ALLOW_ALWAYS_OPTION_RE =
  /^(?:(?:[❯>›●○◉•]\s*)?(?:\d+[.)]\s*)?)?allow always\b.{0,30}$/i;

const IDLE_INPUT_PROMPT_ONLY_RE = /^[>❯›»]$/;
const IDLE_INPUT_PLACEHOLDER_RE =
  /^(?:(?:[>❯›»]\s+)?(?:type (?:a |your )?(?:message|prompt|command)|ask (?:anything|a question|claude|codex|gemini|antigravity|opencode|kimi)|send a message|enter (?:a )?(?:message|prompt)|press enter to send|\/help\s+for\s+commands|请输入|输入消息|输入提示|输入指令)|[>❯›»]\s+(?:try\s+["'“]|message\s+(?:claude|codex|gemini|antigravity|opencode|kimi|\.\.\.|…)|what would you like))/i;

const MODAL_CHOICE_KEYWORD_PREFIX_RE =
  /^(?:yes|no|allow|always|deny|reject|cancel|trust|don't|do not|exit|quit|approve|skip|proceed|run|once|confirm|abort|continue|enable|disable|accept|decline|是|否|允许|拒绝|信任|取消)\b/i;
const MODAL_SELECTED_NUMBERED_OPTION_RE = /^[❯>›●○◉]\s*\d+[.)]\s+\S/;
const MODAL_PLAIN_NUMBERED_OPTION_RE =
  /^\d+[.)]\s+(?:yes|no|allow|always|deny|reject|cancel|trust|don't|do not|exit|quit|approve|skip|proceed|run|once|confirm|abort|continue|enable|disable|accept|decline|是|否|允许|拒绝|信任|取消)\b/i;
const MODAL_SELECTOR_OPTION_RE =
  /^[❯>›●○◉]\s*(?:yes|no|allow|always|deny|reject|cancel|trust|don't|do not|exit|quit|approve|skip|proceed|run|once|confirm|abort|continue|enable|disable|accept|decline|是|否|允许|拒绝|信任|取消)\b/i;
const MODAL_PLAIN_OPTION_RE =
  /^(?:yes(?:,?\s+(?:i trust this folder|i trust this project|trust (?:this|parent) folder|proceed|run(?: this)? command|allow(?:\s+once|\s+always)?|trust))?|no(?:,?\s+(?:exit|cancel|don't trust|do not trust))?|allow\s+(?:once|always)|deny|reject|cancel|exit|trust(?:\s+this\s+(?:folder|project))?|don't\s+trust|\[[yYnN]\/[yYnN]\]|\([yYnN]\/[yYnN]\)|\(yes\/no\))$/i;
const MODAL_HINT_LINE_RE =
  /^(?:(?:press\s+)?enter\s+to\s+(?:confirm|select|continue|submit)|esc(?:ape)?\s+to\s+(?:cancel|exit|dismiss)|(?:use\s+)?(?:↑\/↓|up\/down|arrow\s+keys?)\s+to\s+(?:navigate|select|move)|tab\s+to\s+(?:switch|cycle)|space\s+to\s+toggle|ctrl\+c\s+to\s+(?:cancel|exit))(?:\s*[·•|,-]\s*(?:(?:press\s+)?enter\s+to\s+\S+(?:\s+\S+)?|esc(?:ape)?\s+to\s+\S+(?:\s+\S+)?|(?:↑\/↓|up\/down|arrow\s+keys?)\s+to\s+\S+(?:\s+\S+)?|tab\s+to\s+\S+(?:\s+\S+)?|ctrl\+c\s+to\s+\S+(?:\s+\S+)?))*$/i;
const MODAL_PATH_LINE_RE = /^(?:~\/|\/|[A-Za-z]:\\|\.\.?\/)\S+$/;
const MODAL_META_FIELD_RE =
  /^(?:folder|directory|workspace|project|path|command|tool|action|target|cwd|working directory)\s*:\s*\S/i;
const MODAL_TRUST_DISCLAIMER_RE =
  /^(?:(?:claude(?:\s+code)?|codex|gemini(?:\s+cli)?|opencode|antigravity|trusting\s+this\s+(?:folder|project|directory))\s+(?:may|can|will|allows?)\s+|accessing\s+(?:workspace|folder|directory|project)\s*:)/i;

/**
 * Returns `true` ONLY when `data` is non-empty and consists entirely of one or more
 * concatenated terminal emulator protocol auto-replies (never real human keystrokes).
 */
export function isTerminalProtocolResponse(data: string): boolean {
  if (!data) return false;
  return TERMINAL_PROTOCOL_RESPONSE_RE.test(data);
}

function unwrapClosedBoxLine(rawLine: string): { text: string; isBoxed: boolean } | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  const closedMatch = CLOSED_BOX_LINE_RE.exec(trimmed);
  if (closedMatch) {
    const border = closedMatch[1]!;
    const inner = closedMatch[2]!;
    // Reject Markdown tables (`| col1 | col2 |`) with interior ASCII pipes
    if (border === '|' && inner.includes('|')) {
      return null;
    }
    const unwrapped = inner.trim();
    return unwrapped ? { text: unwrapped, isBoxed: true } : null;
  }
  // Reject single-sided vertical bar quotes / log gutters (`│ ...`, `┃ ...`, `| ...`)
  if (SINGLE_SIDED_QUOTE_PREFIX_RE.test(trimmed)) {
    return null;
  }
  return { text: trimmed, isBoxed: false };
}

function matchPromptHeaderLine(rawLine: string): { detail: string; isOptionPairFirst?: boolean } | null {
  const unwrapped = unwrapClosedBoxLine(rawLine);
  if (!unwrapped) return null;
  const collapsed = unwrapped.text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  if (REGEX_LITERAL_RE.test(collapsed)) return null;
  if (collapsed.startsWith('`') || collapsed.startsWith('"') || collapsed.startsWith("'")) {
    return null;
  }
  if (NON_PROMPT_LIST_OR_CODE_PREFIX_RE.test(collapsed)) return null;

  // Option-picker lines may carry a leading selector (`>` / `❯`) on the option row itself,
  // while question lines must never start with a Markdown blockquote `>`.
  if (PERMISSION_ALLOW_ONCE_ALWAYS_LINE_RE.test(collapsed) && !collapsed.includes('`')) {
    return { detail: TOOL_PERMISSION_PROMPT_DETAIL };
  }
  if (PERMISSION_ALLOW_ONCE_OPTION_RE.test(collapsed) && !collapsed.includes('`')) {
    return { detail: TOOL_PERMISSION_PROMPT_DETAIL, isOptionPairFirst: true };
  }

  if (MARKDOWN_QUOTE_PREFIX_RE.test(collapsed)) return null;

  if (TRUST_PROMPT_LINE_RE.test(collapsed)) {
    return { detail: TRUST_PROMPT_DETAIL };
  }
  if (
    PERMISSION_REQUESTING_LINE_RE.test(collapsed) ||
    PERMISSION_RUN_CMD_LINE_RE.test(collapsed) ||
    PERMISSION_WANT_PROCEED_LINE_RE.test(collapsed)
  ) {
    return { detail: TOOL_PERMISSION_PROMPT_DETAIL };
  }
  return null;
}

function isIdleInputBarLine(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return false;
  const stripped = trimmed
    .replace(/^[│┃║|]\s*/, '')
    .replace(/\s*[│┃║|]$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return false;
  if (IDLE_INPUT_PROMPT_ONLY_RE.test(stripped)) return true;
  if (IDLE_INPUT_PLACEHOLDER_RE.test(stripped)) return true;
  return false;
}

function isInteractivePromptOptionLine(rawLine: string): boolean {
  const unwrapped = unwrapClosedBoxLine(rawLine);
  if (!unwrapped) return false;
  const collapsed = unwrapped.text.replace(/\s+/g, ' ').trim();
  if (!collapsed || collapsed.length > 100) return false;
  if (MODAL_SELECTED_NUMBERED_OPTION_RE.test(collapsed)) return true;
  if (MODAL_PLAIN_NUMBERED_OPTION_RE.test(collapsed)) return true;
  if (MODAL_SELECTOR_OPTION_RE.test(collapsed)) return true;
  if (MODAL_PLAIN_OPTION_RE.test(collapsed)) return true;
  if (PERMISSION_ALLOW_ONCE_ALWAYS_LINE_RE.test(collapsed)) return true;
  if (PERMISSION_ALLOW_ONCE_OPTION_RE.test(collapsed)) return true;
  if (PERMISSION_ALLOW_ALWAYS_OPTION_RE.test(collapsed)) return true;
  // Bracketed radio/checkbox choice inside modal, e.g. `[x] Yes` / `( ) No`
  const radioMatch = /^(?:\[[ xX*]\]|\([ *•●]\))\s+(\S.*)$/.exec(collapsed);
  if (radioMatch && MODAL_CHOICE_KEYWORD_PREFIX_RE.test(radioMatch[1]!)) {
    return true;
  }
  return false;
}

function isInteractivePromptContinuationLine(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return true;
  if (PURE_BOX_OR_DIVIDER_RE.test(trimmed)) return true;
  if (isIdleInputBarLine(trimmed)) return false;
  if (isTuiIdleStatusChromeLine(trimmed)) return true;

  const unwrapped = unwrapClosedBoxLine(trimmed);
  if (!unwrapped) {
    // Allow closed-empty or pure box-border lines; single-sided prose/quotes are not modal continuation
    return false;
  }
  const collapsed = unwrapped.text.replace(/\s+/g, ' ').trim();
  if (!collapsed || PURE_BOX_OR_DIVIDER_RE.test(collapsed)) return true;
  if (isTuiIdleStatusChromeLine(collapsed)) return true;
  if (isInteractivePromptOptionLine(trimmed)) return true;
  if (MODAL_HINT_LINE_RE.test(collapsed)) return true;
  if (MODAL_PATH_LINE_RE.test(collapsed)) return true;
  if (MODAL_META_FIELD_RE.test(collapsed)) return true;
  if (MODAL_TRUST_DISCLAIMER_RE.test(collapsed)) return true;
  const nestedHeader = matchPromptHeaderLine(trimmed);
  if (nestedHeader && !nestedHeader.isOptionPairFirst) return true;
  return false;
}

function findLastPromptMatchInLines(
  lines: readonly string[],
): { index: number; detail: string } | null {
  let matched: { index: number; detail: string } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const hit = matchPromptHeaderLine(line);
    if (!hit) continue;
    if (hit.isOptionPairFirst) {
      // Require an adjacent `Allow always` option line within the next 2 non-empty lines
      let foundAlways = false;
      let checked = 0;
      for (let j = i + 1; j < lines.length && checked < 2; j += 1) {
        const nextLine = lines[j]!.trim();
        if (!nextLine || PURE_BOX_OR_DIVIDER_RE.test(nextLine)) continue;
        checked += 1;
        const unwrapped = unwrapClosedBoxLine(nextLine);
        const collapsed = unwrapped?.text.replace(/\s+/g, ' ').trim() ?? '';
        if (collapsed && PERMISSION_ALLOW_ALWAYS_OPTION_RE.test(collapsed)) {
          foundAlways = true;
          break;
        }
      }
      if (!foundAlways) continue;
    }
    matched = { index: i, detail: hit.detail };
  }
  return matched;
}

function appendRecentPromptText(prev: string, chunkText: string): string {
  if (!chunkText) return prev;
  let combined = prev ? `${prev}${chunkText}` : chunkText;
  const lines = combined.split('\n');
  if (lines.length > RECENT_PROMPT_MAX_LINES) {
    combined = lines.slice(-RECENT_PROMPT_MAX_LINES).join('\n');
  }
  if (combined.length > RECENT_PROMPT_TEXT_LIMIT) {
    const cut = combined.slice(-RECENT_PROMPT_TEXT_LIMIT);
    const firstNewline = cut.indexOf('\n');
    combined =
      firstNewline >= 0 && firstNewline < cut.length - 1 ? cut.slice(firstNewline + 1) : cut;
  }
  return combined;
}

function classifyPtyWaitingRecovery(cleanPromptChunk: string): 'idle' | 'working' | 'hold' {
  if (!cleanPromptChunk) return 'hold';
  const lines = cleanPromptChunk.split(/\r\n|\r|\n/);
  const lastPrompt = findLastPromptMatchInLines(lines);
  const relevantLines = lastPrompt ? lines.slice(lastPrompt.index + 1) : lines;

  let seenIdleInputBar = false;
  let seenSubstantive = false;
  let seenSubstantiveAfterIdle = false;

  for (const rawLine of relevantLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || PURE_BOX_OR_DIVIDER_RE.test(trimmed)) continue;
    if (isIdleInputBarLine(trimmed)) {
      seenIdleInputBar = true;
      seenSubstantiveAfterIdle = false;
      continue;
    }
    if (isInteractivePromptContinuationLine(trimmed)) {
      continue;
    }
    seenSubstantive = true;
    if (seenIdleInputBar) {
      seenSubstantiveAfterIdle = true;
    }
  }

  if (seenIdleInputBar && !seenSubstantiveAfterIdle) {
    return 'idle';
  }
  if (seenSubstantive) {
    return 'working';
  }
  return 'hold';
}

function extractModalOptionNumber(rawLine: string): number | null {
  const unwrapped = unwrapClosedBoxLine(rawLine);
  if (!unwrapped) return null;
  const collapsed = unwrapped.text.replace(/\s+/g, ' ').trim();
  if (!collapsed || collapsed.length > 100) return null;
  const match = /^(?:[❯>›●○◉]\s*)?(\d+)[.)]\s+\S/.exec(collapsed);
  if (!match) return null;
  return Number.parseInt(match[1]!, 10);
}

/**
 * Line-aware, high-precision detector for interactive CLI trust-folder and tool-permission prompts
 * that block on human confirmation (Enter / option pick) before continuing.
 *
 * Preserves line boundaries to distinguish real standalone or closed-border modals from
 * single-sided quotes (`│ ...`), prose/lists, code/diffs/regex literals, and historical prompt
 * lines already superseded by an idle input bar or substantive continuation output.
 */
export function detectInteractivePromptWaiting(cleanText: string): string | undefined {
  if (!cleanText) return undefined;
  const lines = cleanText.split(/\r\n|\r|\n/);
  const lastMatch = findLastPromptMatchInLines(lines);
  if (!lastMatch) return undefined;

  const trailingLines = lines.slice(lastMatch.index + 1);
  let trailingContentCount = 0;
  let lastMatchedOptionNumber: number | null = null;

  for (let i = 0; i < trailingLines.length; i += 1) {
    const rawLine = trailingLines[i]!;
    const trimmed = rawLine.trim();
    if (!trimmed || PURE_BOX_OR_DIVIDER_RE.test(trimmed)) continue;
    if (isIdleInputBarLine(trimmed)) {
      return undefined;
    }
    if (isTuiIdleStatusChromeLine(trimmed)) {
      continue;
    }
    const unwrapped = unwrapClosedBoxLine(trimmed);
    if (unwrapped && isTuiIdleStatusChromeLine(unwrapped.text)) {
      continue;
    }
    if (isInteractivePromptContinuationLine(trimmed)) {
      const optNum = extractModalOptionNumber(trimmed);
      if (optNum !== null) {
        lastMatchedOptionNumber = optNum;
      }
      trailingContentCount += 1;
      if (trailingContentCount > MAX_ACTIVE_PROMPT_TRAILING_CONTENT_LINES) {
        return undefined;
      }
      continue;
    }
    // Accept a short sequential numbered modal choice (e.g., Claude Code option `3. Type here...`)
    // directly following an already-matched modal option item.
    const seqOptNum = extractModalOptionNumber(trimmed);
    if (
      lastMatchedOptionNumber !== null &&
      seqOptNum !== null &&
      seqOptNum === lastMatchedOptionNumber + 1
    ) {
      lastMatchedOptionNumber = seqOptNum;
      trailingContentCount += 1;
      if (trailingContentCount > MAX_ACTIVE_PROMPT_TRAILING_CONTENT_LINES) {
        return undefined;
      }
      continue;
    }
    // Allow up to 2 short command/context preview lines immediately under a permission header
    // ONLY when an explicit modal option/hint line follows them.
    const remainingHasModalOption = trailingLines
      .slice(i + 1)
      .some((later) => isInteractivePromptOptionLine(later) || MODAL_HINT_LINE_RE.test(unwrapClosedBoxLine(later)?.text ?? ''));
    if (
      remainingHasModalOption &&
      trailingContentCount < 2 &&
      unwrapped &&
      !LEADING_ASSISTANT_BULLET_RE.test(unwrapped.text) &&
      unwrapped.text.length <= 160
    ) {
      trailingContentCount += 1;
      continue;
    }
    return undefined;
  }

  return lastMatch.detail;
}

/**
 * Normalizes terminal carriage-return (`\r`) spinner/progress overwrites and clear-line
 * sequences (`\x1b[2K`, `\x1b[K`) into the final visible line while keeping raw scrollback
 * lossless for xterm.js replay.
 */
export function collapseCarriageReturns(rawLine: string): string {
  if (!rawLine) return '';
  if (!rawLine.includes('\r')) {
    return stripAnsi(rawLine);
  }
  const segments = rawLine.split('\r');
  let result = '';
  for (const seg of segments) {
    const hasEraseLine = CSI_ERASE_LINE_RE.test(seg);
    const cleaned = stripAnsi(seg);
    if (cleaned.length > 0) {
      result = cleaned;
    } else if (hasEraseLine) {
      result = '';
    }
  }
  return result;
}

function normalizeStatusWord(word: string): PaneStatus | undefined {
  const lower = word.trim().toLowerCase();
  if (isPaneStatus(lower)) return lower;
  switch (lower) {
    case 'busy':
    case 'running':
    case 'thinking':
    case 'active':
    case 'streaming':
      return 'working';
    case 'ready':
    case 'waiting':
      return 'idle';
    case 'input':
    case 'needs_input':
    case 'waiting_for_input':
    case 'approval':
    case 'permission':
    case 'question':
      return 'waiting_input';
    case 'error':
    case 'stuck':
    case 'failed':
      return 'blocked';
    case 'finished':
    case 'complete':
    case 'completed':
      return 'done';
    case 'stopped':
    case 'exit':
      return 'exited';
    default:
      return undefined;
  }
}

function parseOsc7501Payload(payload: string): OscStatusSignal | undefined {
  const trimmed = payload.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const rawStatus =
        typeof obj.status === 'string'
          ? obj.status
          : typeof obj.state === 'string'
            ? obj.state
            : '';
      const status = normalizeStatusWord(rawStatus);
      if (!status) return undefined;
      const detail =
        typeof obj.detail === 'string'
          ? obj.detail
          : typeof obj.message === 'string'
            ? obj.message
            : undefined;
      return { status, detail };
    } catch {
      return undefined;
    }
  }

  // key=value;key=value format (e.g. status=working;detail=running tests)
  if (trimmed.includes('=')) {
    const parts = trimmed.split(';');
    let rawStatus = '';
    let detail: string | undefined;
    for (const part of parts) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const k = part.slice(0, idx).trim().toLowerCase();
      const v = part.slice(idx + 1).trim();
      if (k === 'status' || k === 'state') rawStatus = v;
      if (k === 'detail' || k === 'message' || k === 'msg') detail = v;
    }
    const status = normalizeStatusWord(rawStatus);
    if (status) return { status, detail };
  }

  // status:detail or status|detail or plain status
  const sepMatch = trimmed.match(/^([a-zA-Z_-]+)(?:[:|\s]+(.+))?$/);
  if (sepMatch) {
    const status = normalizeStatusWord(sepMatch[1]);
    if (status) {
      return {
        status,
        detail: sepMatch[2]?.trim() || undefined,
      };
    }
  }

  return undefined;
}

function parseOsc9Payload(payload: string): OscStatusSignal | undefined {
  const trimmed = payload.trim();
  if (!trimmed) return undefined;

  // ConEmu / Windows Terminal progress sequences: 9;4;<state>;<progress>
  if (trimmed.startsWith('4;')) {
    const segs = trimmed.split(';');
    const state = segs[1];
    if (state === '0') return { status: 'idle' };
    if (state === '1' || state === '3') {
      return { status: 'working', detail: segs[2] ? `progress ${segs[2]}%` : undefined };
    }
    if (state === '2') return { status: 'blocked', detail: 'error' };
    return undefined;
  }

  const lower = trimmed.toLowerCase();
  if (/(waiting|permission|approval|input|confirm|question)/.test(lower)) {
    return { status: 'waiting_input', detail: trimmed.slice(0, 160) };
  }
  if (/(finished|completed|\bdone\b|ready)/.test(lower)) {
    return { status: 'done', detail: trimmed.slice(0, 160) };
  }
  return undefined;
}

function parseOsc777Payload(payload: string): OscStatusSignal | undefined {
  // Format: notify;<title>;<body>
  const parts = payload.split(';');
  if (parts[0]?.toLowerCase() !== 'notify') return undefined;
  const title = (parts[1] ?? '').trim();
  const body = parts.slice(2).join(';').trim();
  const combined = [title, body].filter(Boolean).join(': ');
  if (!combined) return undefined;

  const lower = combined.toLowerCase();
  if (/(waiting|permission|approval|input|confirm|question)/.test(lower)) {
    return { status: 'waiting_input', detail: combined.slice(0, 160) };
  }
  if (/(error|failed|blocked|crash)/.test(lower)) {
    return { status: 'blocked', detail: combined.slice(0, 160) };
  }
  if (/(finished|completed|\bdone\b|ready)/.test(lower)) {
    return { status: 'done', detail: combined.slice(0, 160) };
  }
  return undefined;
}

/**
 * Stateful streaming OSC parser capable of extracting OSC 7501, OSC 9, and OSC 777
 * signals even when escape sequences span across multiple PTY `onData` chunks.
 */
const INCOMPLETE_DEC_PRIVATE_MODE_TAIL_RE = /\x1b(?:\[(?:\?[0-9;]*)?)?$/;

function detachSlicedString(value: string): string {
  if (value.length < 13) return value;
  return Buffer.from(value, 'utf8').toString('utf8');
}

export class OscStreamParser {
  private carry = '';

  feed(chunk: string): OscStatusSignal[] {
    if (!chunk) return [];
    if (this.carry.length === 0 && chunk.indexOf('\x1b') === -1) {
      return [];
    }
    const input = this.carry ? this.carry + chunk : chunk;
    this.carry = '';

    const signals: OscStatusSignal[] = [];
    OSC_PATTERN.lastIndex = 0;
    let lastMatchEnd = 0;
    let match: RegExpExecArray | null;

    while ((match = OSC_PATTERN.exec(input)) !== null) {
      lastMatchEnd = match.index + match[0].length;
      const code = Number(match[1]);
      const payload = match[2] ?? '';

      let signal: OscStatusSignal | undefined;
      if (code === OSC_STATUS_CODE) {
        signal = parseOsc7501Payload(payload);
      } else if (code === 9) {
        signal = parseOsc9Payload(payload);
      } else if (code === 777) {
        signal = parseOsc777Payload(payload);
      }
      if (signal) signals.push(signal);
    }

    // Preserve any incomplete trailing OSC sequence for the next chunk (bounded to 512 bytes)
    const remainder = lastMatchEnd === 0 ? input : input.slice(lastMatchEnd);
    const escIdx = remainder.lastIndexOf('\x1b]');
    if (escIdx !== -1 && remainder.length - escIdx <= 512) {
      this.carry = detachSlicedString(remainder.slice(escIdx));
    } else if (remainder.endsWith('\x1b')) {
      this.carry = '\x1b';
    }

    return signals;
  }

  reset(): void {
    this.carry = '';
  }
}

/**
 * Tracks DEC private mode 2004 (Bracketed Paste: `\x1b[?2004h` / `\x1b[?2004l`) across
 * streaming PTY output chunks, including escape sequences split arbitrarily across chunk boundaries.
 */
export class BracketedPasteTracker {
  private carry = '';
  private enabled = false;

  isEnabled(): boolean {
    return this.enabled;
  }

  feed(chunk: string): boolean {
    if (!chunk) return this.enabled;
    if (this.carry.length === 0 && chunk.indexOf('\x1b') === -1) {
      return this.enabled;
    }
    const input = this.carry ? this.carry + chunk : chunk;
    this.carry = '';

    DEC_PRIVATE_MODE_PATTERN.lastIndex = 0;
    let lastMatchEnd = 0;
    let match: RegExpExecArray | null;
    while ((match = DEC_PRIVATE_MODE_PATTERN.exec(input)) !== null) {
      lastMatchEnd = match.index + match[0].length;
      const modes = match[1].split(';');
      if (modes.includes('2004')) {
        this.enabled = match[2] === 'h';
      }
    }

    // Carry incomplete trailing CSI private mode prefix (e.g. `\x1b`, `\x1b[`, `\x1b[?200`)
    const remainder = lastMatchEnd === 0 ? input : input.slice(lastMatchEnd);
    const incomplete = remainder.match(INCOMPLETE_DEC_PRIVATE_MODE_TAIL_RE);
    if (incomplete && incomplete[0].length <= 32) {
      this.carry = incomplete[0];
    }

    return this.enabled;
  }

  reset(): void {
    this.carry = '';
    this.enabled = false;
  }
}

/**
 * Formats an automated PTY payload, wrapping multiline text in Bracketed Paste markers
 * (`\x1b[200~...\x1b[201~`) whenever the target TUI has enabled DEC mode 2004.
 */
export function formatAutomatedPtyPayload(text: string, bracketedPasteEnabled: boolean): string {
  const isMultiline = text.includes('\n') || text.includes('\r');
  if (!bracketedPasteEnabled || !isMultiline) {
    return text;
  }
  const normalized = text
    .replace(/\r\n/g, '\n')
    .replaceAll(BRACKETED_PASTE.START, '')
    .replaceAll(BRACKETED_PASTE.END, '');
  return `${BRACKETED_PASTE.START}${normalized}${BRACKETED_PASTE.END}`;
}

const MAX_PROMPT_SUBMIT_DELAY_MS = 500;
const AGY_MAX_PROMPT_SUBMIT_DELAY_MS = 900;

export const DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES = 512;
export const AGY_DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES = 384;
export const DEFAULT_AUTOMATED_WRITE_CHUNK_DELAY_MS = 4;
export const DEFAULT_DELIVERY_VERIFY_MS = 2_500;
export const MAX_DEGRADED_POINTER_BYTES = 300;
export const DEFAULT_INLINE_AUTOMATED_MAX_BYTES = 1536;
export const DEFAULT_INLINE_AUTOMATED_MAX_LINES = 12;
const CANCEL_INPUT_CLEANUP_PRE_DELAY_MS = 40;
const CANCEL_INPUT_CLEANUP_SETTLE_MS = 60;

/**
 * Splits a formatted automated PTY payload into UTF-8 byte-bounded chunks without tearing
 * Bracketed Paste markers (`\x1b[200~` / `\x1b[201~`), CRLF pairs, or multibyte UTF-8 / surrogate pairs.
 */
export function splitAutomatedPtyPayload(
  payload: string,
  maxChunkBytes: number = DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES,
): string[] {
  const effectiveMax = Math.max(16, Math.floor(maxChunkBytes));
  if (Buffer.byteLength(payload, 'utf8') <= effectiveMax) {
    return [payload];
  }

  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;

  let i = 0;
  while (i < payload.length) {
    let token: string;
    if (payload.startsWith(BRACKETED_PASTE.START, i)) {
      token = BRACKETED_PASTE.START;
      i += BRACKETED_PASTE.START.length;
    } else if (payload.startsWith(BRACKETED_PASTE.END, i)) {
      token = BRACKETED_PASTE.END;
      i += BRACKETED_PASTE.END.length;
    } else if (payload[i] === '\r' && payload[i + 1] === '\n') {
      token = '\r\n';
      i += 2;
    } else {
      const cp = payload.codePointAt(i)!;
      const unitLen = cp > 0xffff ? 2 : 1;
      token = payload.slice(i, i + unitLen);
      i += unitLen;
    }

    const tokenBytes = Buffer.byteLength(token, 'utf8');
    if (current.length > 0 && currentBytes + tokenBytes > effectiveMax) {
      chunks.push(current);
      current = token;
      currentBytes = tokenBytes;
    } else {
      current += token;
      currentBytes += tokenBytes;
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks.length > 0 ? chunks : [payload];
}

/**
 * Resolves the safe fallback handoff file path under `<dataDir>/handoffs/<handoffId>.md`.
 */
export function resolveHandoffFallbackFilePath(dataDir: string, handoffId: string): string {
  const handoffsDir = join(resolve(dataDir), 'handoffs');
  const safeId = sanitizePathSegment(handoffId.trim() || 'handoff').slice(0, 128) || 'handoff';
  const targetPath = resolve(handoffsDir, `${safeId}.md`);
  const prefix = handoffsDir.endsWith(sep) ? handoffsDir : `${handoffsDir}${sep}`;
  const normalizedTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const normalizedPrefix = process.platform === 'win32' ? prefix.toLowerCase() : prefix;
  if (!normalizedTarget.startsWith(normalizedPrefix)) {
    throw new Error(`Refusing to persist handoff fallback outside ${handoffsDir}`);
  }
  return targetPath;
}

/**
 * Persists the complete original handoff message to `<dataDir>/handoffs/<handoffId>.md`
 * for single-line degraded pointer recovery.
 */
export function persistHandoffFallbackFile(
  dataDir: string,
  handoffId: string,
  content: string,
): string {
  const targetPath = resolveHandoffFallbackFilePath(dataDir, handoffId);
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(dirname(targetPath), 0o700);
    } catch {
      // ignore chmod errors on filesystems that do not support POSIX modes
    }
  }
  writeFileSync(targetPath, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      chmodSync(targetPath, 0o600);
    } catch {
      // ignore chmod errors on filesystems that do not support POSIX modes
    }
  }
  return targetPath;
}

/**
 * Builds a single-line, newline-free pointer prompt (targeting `<= 300` UTF-8 bytes)
 * referencing the persisted fallback handoff file so dropped bracketed pastes can wake the pane.
 * Never truncates `filePath` even if the shortest candidate exceeds `MAX_DEGRADED_POINTER_BYTES`.
 */
export function buildDegradedHandoffPointerPrompt(options: {
  handoffId: string;
  filePath: string;
  taskId?: string;
}): string {
  const safePath = options.filePath.replace(/[\r\n]+/g, ' ').trim();
  const safeHandoffId = options.handoffId.replace(/[\r\n]+/g, '').trim() || 'handoff';
  const safeTaskId = options.taskId?.replace(/[\r\n]+/g, '').trim();
  const taskPart = safeTaskId ? ` (${safeTaskId})` : '';

  const candidates = [
    `[24h handoff ${safeHandoffId}${taskPart}] Previous paste dropped. Read and act on full instructions in: ${safePath}`,
    `[24h ${safeHandoffId}] Read full handoff: ${safePath}`,
    `Read handoff: ${safePath}`,
  ];
  for (const candidate of candidates) {
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_DEGRADED_POINTER_BYTES) {
      return candidate;
    }
  }
  return candidates[candidates.length - 1]!;
}

export interface ShouldOffloadAutomatedDeliveryOptions {
  adapterId: string;
  submit: boolean;
  text: string;
  isDegradedFallback?: boolean;
  maxBytes?: number;
  maxLines?: number;
}

/**
 * Determines whether an automated prompt delivery to an interactive Agent CLI should be
 * proactively offloaded to a persisted markdown file + short single-line pointer prompt.
 */
export function shouldOffloadAutomatedDeliveryToFile(
  options: ShouldOffloadAutomatedDeliveryOptions,
): boolean {
  if (!options.submit) return false;
  if (options.isDegradedFallback) return false;
  const adapter = options.adapterId.trim().toLowerCase();
  if (!adapter || adapter === 'shell') return false;

  const maxBytes = options.maxBytes ?? DEFAULT_INLINE_AUTOMATED_MAX_BYTES;
  const maxLines = options.maxLines ?? DEFAULT_INLINE_AUTOMATED_MAX_LINES;

  if (maxBytes > 0 && Buffer.byteLength(options.text, 'utf8') > maxBytes) {
    return true;
  }
  if (maxLines > 0 && options.text.split(/\r?\n/).length > maxLines) {
    return true;
  }
  return false;
}

/**
 * Builds a single-line, newline-free proactive pointer prompt (targeting `<= 300` UTF-8 bytes)
 * instructing the agent pane to read and execute the full persisted handoff file.
 * Never truncates `filePath` even if the shortest candidate exceeds `MAX_DEGRADED_POINTER_BYTES`.
 */
export function buildProactiveHandoffPointerPrompt(options: {
  handoffId: string;
  filePath: string;
  taskId?: string;
}): string {
  const safePath = options.filePath.replace(/[\r\n]+/g, ' ').trim();
  const safeHandoffId = options.handoffId.replace(/[\r\n]+/g, '').trim() || 'handoff';
  const safeTaskId = options.taskId?.replace(/[\r\n]+/g, '').trim();
  const taskPart = safeTaskId ? ` (${safeTaskId})` : '';

  const candidates = [
    `[24h handoff ${safeHandoffId}${taskPart}] Read and execute full handoff instructions in: ${safePath}`,
    `[24h ${safeHandoffId}] Read and execute full handoff in: ${safePath}`,
    `Read and execute handoff: ${safePath}`,
    `Read: ${safePath}`,
  ];
  for (const candidate of candidates) {
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_DEGRADED_POINTER_BYTES) {
      return candidate;
    }
  }
  return candidates[candidates.length - 1]!;
}

const PURE_CLOCK_RE = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const ALPHA_NUM_RE = /[\p{L}\p{N}]/u;
const PASTE_COLLAPSE_BADGE_RE = /^\[(?:pasted\b[^\]]*|\d+\s+lines?\s+pasted[^\]]*)\]$/i;
const MIN_SUBSTRING_ECHO_CHARS = 10;

const PUA_ICON_RE = /[\uE000-\uF8FF]/g;
const BOX_DRAWING_NO_PIPE_RE = /[\u2500-\u2501\u2504-\u257F]/g;
const LEADING_ASSISTANT_BULLET_RE = /^[●•◆◇]\s/;
const LEADING_TUI_FOOTER_GLYPH_RE = /^[⏵▸▹▶›»⏸⏱⚡💡ⓘℹ\s]+/;
const TRAILING_TUI_FOOTER_GLYPH_RE = /[⏵▸▹▶›»⏸⏱⚡💡ⓘℹ\s]+$/;

const TUI_TIP_LINE_RE =
  /^tip:\s+.*(?:(?:^|\s)\/[a-z][a-z0-9_-]*\b|\b(?:ctrl|alt|cmd|meta|opt|shift)\s*\+|\b(?:shift\+tab|esc(?:ape)?)\b|\?\s+for\b|--[a-z][a-z0-9-]*|\b(?:shortcuts|plan mode|auto-accept|approval mode)\b)/i;

const KEY_SPEC_PATTERN =
  '(?:\\?|(?:(?:ctrl|alt|cmd|meta|opt|shift)\\s*\\+\\s*)+(?:[a-z0-9]|tab|enter|return|esc|escape|space|up|down|left|right)|(?:esc(?:ape)?|tab|enter|return)(?:\\s+(?:twice|again))?)';
const SHORTCUT_HINT_RE = new RegExp(
  `^(?:press\\s+)?${KEY_SPEC_PATTERN}\\s+(?:again\\s+)?(?:to|for)\\s+[a-z0-9/-]+(?:\\s+[a-z0-9/-]+){0,4}$`,
  'i',
);

const RESETS_IN_RE =
  /^(?:resets?|renews?|refreshes?)\s+(?:in\s+)?\d+\s*[dhms](?:\s*\d+\s*[dhms])*$/i;
const BARE_TELEMETRY_PREFIX_RE =
  /^(?:context(?:\s+left)?|ctx|tokens?|quota|usage|limit|resets?(?:\s+in)?|cost|spend)\s*:$/i;
const PARTIAL_TELEMETRY_PREFIX_RE =
  /^(?:(?:context(?:\s+left)?|ctx|tokens?|quota|usage|limit|resets?(?:\s+in)?|cost|spend)\s*:?|(?:resets?|renews?|refreshes?)\s+in|tip:|(?:press\s+)?(?:\?|(?:(?:ctrl|alt|cmd|meta|opt|shift)\s*\+\s*)[a-z0-9+]*|esc(?:ape)?|tab|enter)(?:\s+(?:to|for))?)$/i;
const MAX_VERIFICATION_COALESCE_BYTES = 2048;
const COMPOUND_DURATION_RE = /^\d+\s*[dh]\s*\d+\s*[hm](?:\s*\d+\s*[ms])?$/i;

const STRONG_MODE_SEGMENT_RE =
  /^(?:accept[- ]edits?(?:\s+on|\s+off)?|accepting\s+edits?|auto[- ]accept(?:\s+edits?)?(?:\s+on|\s+off)?|auto[- ]approve(?:\s+on|\s+off)?|auto[- ]edit(?:\s+on|\s+off)?|review[- ]edits?|ask[- ]before[- ]edits?|bypass\s+permissions(?:\s+on|\s+off)?|dangerously\s+skip\s+permissions|full[- ]auto|yolo(?:\s+mode)?|plan\s+mode(?:\s+on|\s+off)?|normal\s+mode|edit\s+mode|build\s+mode|agent\s+mode|ask\s+mode|default\s+mode|safe\s+mode|no\s+sandbox|sandbox(?:\s+on|\s+off)?|workspace-write|read-only|danger-full-access)$/i;
const SUPPORTING_MODE_SEGMENT_RE = /^(?:plan|build|edit|agent|ask|normal|insert|vim|code)$/i;

const STRONG_EFFORT_SEGMENT_RE =
  /^(?:xhigh|effort:\s*(?:xhigh|high|medium|med|low|minimal|max|auto|off)|reasoning:\s*(?:xhigh|high|medium|med|low|minimal|max|auto|off)|thinking:\s*(?:xhigh|high|medium|med|low|minimal|max|auto|on|off))$/i;
const SUPPORTING_EFFORT_SEGMENT_RE = /^(?:high|medium|med|low|minimal|max|auto)$/i;

const EXPLICIT_MODEL_LABEL_RE =
  /^(?:model:\s*[a-z0-9._:/+-]+(?:\s+[a-z0-9._:/+-]+){0,3}|(?:anthropic|openai|google|deepseek|xai|meta|mistral|qwen|moonshot|zhipu|minimax)\/[a-z0-9._:-]+)$/i;
const MODEL_NAME_SEGMENT_RE =
  /^(?:(?:gemini|claude|gpt|codex|opus|sonnet|haiku|deepseek|qwen|kimi|glm|minimax|llama|grok|mistral|o[134](?:-mini|-pro)?)(?:[-.\s/][a-z0-9._+-]+){0,4})$/i;

const METRIC_LABEL_TOKENS = new Set([
  'context',
  'ctx',
  'left',
  'remaining',
  'used',
  'free',
  'until',
  'auto-compact',
  'autocompact',
  'compact',
  'tokens',
  'token',
  'tok',
  'quota',
  'usage',
  'limit',
  'limits',
  'cost',
  'rate',
  'in',
  'out',
  'input',
  'output',
  'cached',
  'cache',
  'total',
  'session',
  'weekly',
  'daily',
  'window',
  'resets',
  'reset',
  'renews',
  'gemini',
  'claude',
  'gpt',
  'codex',
  'openai',
  'anthropic',
  'google',
  'opus',
  'sonnet',
  'haiku',
  'deepseek',
  'qwen',
  'kimi',
  'glm',
  'minimax',
  'pro',
  'flash',
]);

const NAMED_METRIC_LABEL_TOKENS = new Set([
  'context',
  'ctx',
  'tokens',
  'token',
  'tok',
  'quota',
  'usage',
  'limit',
  'limits',
  'cost',
  'cached',
  'cache',
  'auto-compact',
  'autocompact',
]);

const METRIC_PCT_TOKEN_RE = /^[~≈]?\d+(?:\.\d+)?%$/;
const METRIC_SCALED_RATIO_TOKEN_RE =
  /^[~≈]?(?:\d+(?:[.,]\d+)?[kKmMbB]\/\d+(?:[.,]\d+)?[kKmMbB]?|\d+(?:[.,]\d+)?\/\d+(?:[.,]\d+)?[kKmMbB])$/;
const METRIC_PLAIN_RATIO_TOKEN_RE = /^[~≈]?\d+(?:[.,]\d+)?\/\d+(?:[.,]\d+)?$/;
const METRIC_KM_TOKEN_RE = /^[~≈↑↓↗↘]?\d+(?:[.,]\d+)?[kKmMbB]$/;
const METRIC_DURATION_TOKEN_RE = /^\d+[dhms](?:\d+[dhms])*$/i;
const METRIC_COST_TOKEN_RE = /^\$\d+(?:\.\d+)?$/;
const METRIC_BAR_TOKEN_RE = /^[█▓▒░▆▅▄▃▂▁■□▪▫▰▱↑↓↗↘←→~≈-]+$/;
const METRIC_PLAIN_INT_RE = /^[↑↓]?\d{1,3}(?:,\d{3})*$/;
const SUPPORTING_BRANCH_OR_PATH_RE =
  /^(?:~\/[^\s]{0,80}|\/[^\s]{1,80}|[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+){0,3}\*?)(?:\s*\([a-zA-Z0-9._/@-]+\*?\))?$/;

function isMetricLabelToken(rawToken: string): { isLabel: boolean; isNamedMetric: boolean } {
  const cleaned = rawToken.replace(/:$/, '').toLowerCase();
  if (!cleaned) return { isLabel: false, isNamedMetric: false };
  const parts = cleaned.split('/');
  if (parts.every((part) => METRIC_LABEL_TOKENS.has(part))) {
    return {
      isLabel: true,
      isNamedMetric: parts.some((part) => NAMED_METRIC_LABEL_TOKENS.has(part)),
    };
  }
  return { isLabel: false, isNamedMetric: false };
}

function isQuotaOrMetricSegment(segment: string): boolean {
  if (RESETS_IN_RE.test(segment)) return true;
  if (BARE_TELEMETRY_PREFIX_RE.test(segment)) return true;
  const unwrapped = segment
    .replace(/\(([^()]*)\)/g, ' $1 ')
    .replace(/(\d(?:[.,]\d+)?[kKmMbB]?)\s*\/\s*(\d(?:[.,]\d+)?[kKmMbB]?)/g, '$1/$2')
    .replace(/\s+/g, ' ')
    .trim();
  if (!unwrapped) return false;

  const tokens = unwrapped.split(' ');
  let hasStrongMetricValue = false;
  let hasNamedMetricLabel = false;
  let hasPlainNumeric = false;
  let hasDuration = false;

  for (const token of tokens) {
    if (
      METRIC_PCT_TOKEN_RE.test(token) ||
      METRIC_SCALED_RATIO_TOKEN_RE.test(token) ||
      METRIC_COST_TOKEN_RE.test(token) ||
      COMPOUND_DURATION_RE.test(token) ||
      PURE_CLOCK_RE.test(token)
    ) {
      hasStrongMetricValue = true;
      continue;
    }
    if (METRIC_KM_TOKEN_RE.test(token)) {
      hasStrongMetricValue = true;
      continue;
    }
    if (METRIC_DURATION_TOKEN_RE.test(token)) {
      hasDuration = true;
      continue;
    }
    if (METRIC_BAR_TOKEN_RE.test(token)) {
      continue;
    }
    if (METRIC_PLAIN_RATIO_TOKEN_RE.test(token) || METRIC_PLAIN_INT_RE.test(token)) {
      hasPlainNumeric = true;
      continue;
    }
    const labelInfo = isMetricLabelToken(token);
    if (labelInfo.isLabel) {
      if (labelInfo.isNamedMetric) hasNamedMetricLabel = true;
      continue;
    }
    return false;
  }

  return hasStrongMetricValue || (hasNamedMetricLabel && (hasPlainNumeric || hasDuration));
}

function isShortcutHintSegment(segment: string): boolean {
  const parts = segment
    .split(/\s*,\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((part) => SHORTCUT_HINT_RE.test(part));
}

type StatusSegmentKind = 'strong' | 'model' | 'effort' | 'mode' | 'branch' | 'none';

function classifyTuiStatusSegment(rawSegment: string): StatusSegmentKind {
  const segment = rawSegment
    .replace(LEADING_TUI_FOOTER_GLYPH_RE, '')
    .replace(TRAILING_TUI_FOOTER_GLYPH_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!segment) return 'none';

  // Check trailing parenthesized chrome hint, e.g. `bypass permissions on (shift+tab to cycle)`
  const parenMatch = /^(.+?)\s*\(([^()]+)\)$/.exec(segment);
  if (parenMatch) {
    const base = parenMatch[1]!.trim();
    const inner = parenMatch[2]!.trim();
    const innerIsChrome =
      isShortcutHintSegment(inner) ||
      RESETS_IN_RE.test(inner) ||
      isQuotaOrMetricSegment(inner) ||
      STRONG_EFFORT_SEGMENT_RE.test(inner) ||
      SUPPORTING_EFFORT_SEGMENT_RE.test(inner) ||
      /^see\s+\/[a-z0-9_-]+$/i.test(inner);
    if (innerIsChrome) {
      const baseKind = classifyTuiStatusSegment(base);
      if (baseKind !== 'none') return 'strong';
    }
  }

  if (
    isShortcutHintSegment(segment) ||
    RESETS_IN_RE.test(segment) ||
    COMPOUND_DURATION_RE.test(segment) ||
    PURE_CLOCK_RE.test(segment) ||
    STRONG_MODE_SEGMENT_RE.test(segment) ||
    STRONG_EFFORT_SEGMENT_RE.test(segment) ||
    EXPLICIT_MODEL_LABEL_RE.test(segment) ||
    isQuotaOrMetricSegment(segment)
  ) {
    return 'strong';
  }
  if (MODEL_NAME_SEGMENT_RE.test(segment)) return 'model';
  if (SUPPORTING_EFFORT_SEGMENT_RE.test(segment)) return 'effort';
  if (SUPPORTING_MODE_SEGMENT_RE.test(segment)) return 'mode';
  if (SUPPORTING_BRANCH_OR_PATH_RE.test(segment)) return 'branch';
  return 'none';
}

/**
 * Recognizes non-substantive TUI idle bottom-bar / footer / status redraws across interactive
 * Agent CLIs (shortcut hints, Tip lines, mode/model/effort footers, quota/context/token/countdown
 * bars, and Nerd-Font/PUA status cells) while never matching genuine assistant output.
 */
export function isTuiIdleStatusChromeLine(cleanedLine: string): boolean {
  const trimmed = cleanedLine.trim();
  if (!trimmed) return false;
  if (LEADING_ASSISTANT_BULLET_RE.test(trimmed)) return false;

  const hadPuaIcon = PUA_ICON_RE.test(trimmed);
  PUA_ICON_RE.lastIndex = 0;

  const stripped = trimmed
    .replace(BOX_DRAWING_NO_PIPE_RE, ' ')
    .replace(PUA_ICON_RE, ' ')
    .replace(/^[>❯$#%│┃|\s]+/, '')
    .replace(/[│┃|\s]+$/, '')
    .trim();

  if (!stripped) return hadPuaIcon;

  const collapsed = stripped
    .replace(LEADING_TUI_FOOTER_GLYPH_RE, '')
    .replace(TRAILING_TUI_FOOTER_GLYPH_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return hadPuaIcon;

  if (TUI_TIP_LINE_RE.test(collapsed)) return true;

  // Split status bar cells across pipe/dot delimiters and wide horizontal column gaps (`  `).
  const segments = stripped
    .split(/\s*[│┃|·]\s*|\s+•\s+|\s{2,}/)
    .map((seg) => seg.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;

  const kinds = segments.map(classifyTuiStatusSegment);
  if (kinds.includes('none')) return false;

  if (kinds.length === 1) {
    const only = kinds[0]!;
    if (only === 'strong') return true;
    return hadPuaIcon && (only === 'model' || only === 'effort' || only === 'mode' || only === 'branch');
  }

  if (kinds.includes('strong')) return true;
  const hasModel = kinds.includes('model');
  const hasEffortOrMode = kinds.includes('effort') || kinds.includes('mode');
  return hasModel && hasEffortOrMode;
}

function extractCleanPromptChunk(rawChunk: string): string {
  if (!rawChunk) return '';
  let currentRow: number | null = null;
  const withLayout = rawChunk.replace(
    CSI_CURSOR_OR_NEWLINE_RE,
    (match, p1: string | undefined, p2: string | undefined, cmd: string | undefined) => {
      if (!cmd) {
        if (match.includes('\n') && currentRow !== null) {
          currentRow += 1;
        }
        return '\n';
      }
      const n1 = p1 ? Number.parseInt(p1, 10) : 0;
      const n2 = p2 ? Number.parseInt(p2, 10) : 0;
      switch (cmd) {
        case 'H':
        case 'f': {
          const row = n1 > 0 ? n1 : 1;
          const col = n2 > 0 ? n2 : 1;
          if (currentRow !== null && row === currentRow && col > 1) {
            return '  ';
          }
          currentRow = row;
          return '\n';
        }
        case 'G': {
          const col = n1 > 0 ? n1 : 1;
          return col >= 2 ? '  ' : '\n';
        }
        case 'A':
        case 'F': {
          const delta = n1 > 0 ? n1 : 1;
          if (currentRow !== null) currentRow = Math.max(1, currentRow - delta);
          return '\n';
        }
        case 'B':
        case 'E': {
          const delta = n1 > 0 ? n1 : 1;
          if (currentRow !== null) currentRow += delta;
          return '\n';
        }
        case 'C': {
          const delta = n1 > 0 ? n1 : 1;
          return delta >= 2 ? '  ' : ' ';
        }
        case 'D':
          return '';
        default:
          return match;
      }
    },
  );
  return stripAnsi(withLayout)
    .replace(/\t/g, '  ')
    .replace(NON_NEWLINE_CONTROL_CHARS_RE, '');
}

function extractVisibleTextForVerification(rawChunk: string): string {
  return extractCleanPromptChunk(rawChunk).trim();
}

/**
 * Returns `true` when an un-terminated (no trailing newline) PTY chunk could be the leading
 * fragment of a split-write TUI status bar (e.g., `'context left:'`, `'\x1b[44;1HClaude Opus 4.6'`,
 * or `'\x1b[44;1H~/workspace/24hours (main)'`) and should briefly coalesce with the next chunk
 * before deciding whether `deliveryVerification` should clear.
 */
function isPotentialTuiStatusFragment(rawChunk: string, extractedText: string): boolean {
  if (!rawChunk || !extractedText) return false;
  if (Buffer.byteLength(rawChunk, 'utf8') > MAX_VERIFICATION_COALESCE_BYTES) return false;
  if (/[\r\n]$/.test(rawChunk)) return false;

  const hasCsiPositioning = HAS_CSI_CURSOR_RE.test(rawChunk);
  const lines = extractedText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;

  for (const line of lines) {
    if (LEADING_ASSISTANT_BULLET_RE.test(line)) return false;
    const cleaned = normalizePromptLineForEcho(line);
    if (!cleaned) continue;
    if (
      PASTE_COLLAPSE_BADGE_RE.test(cleaned) ||
      !ALPHA_NUM_RE.test(cleaned) ||
      PURE_CLOCK_RE.test(cleaned) ||
      isTuiIdleStatusChromeLine(line) ||
      isTuiIdleStatusChromeLine(cleaned) ||
      PARTIAL_TELEMETRY_PREFIX_RE.test(cleaned)
    ) {
      continue;
    }

    const stripped = line
      .replace(BOX_DRAWING_NO_PIPE_RE, ' ')
      .replace(PUA_ICON_RE, ' ')
      .replace(/^[>❯$#%│┃|\s]+/, '')
      .replace(/[│┃|\s]+$/, '')
      .trim();
    if (!stripped) continue;

    const segments = stripped
      .split(/\s*[│┃|·]\s*|\s+•\s+|\s{2,}/)
      .map((seg) => seg.trim())
      .filter(Boolean);
    if (segments.length === 0) return false;

    for (const seg of segments) {
      const kind = classifyTuiStatusSegment(seg);
      if (kind === 'none') {
        if (!PARTIAL_TELEMETRY_PREFIX_RE.test(seg)) return false;
      } else if (kind === 'branch' && !hasCsiPositioning && !/[\/~*(]/.test(seg)) {
        // Never defer bare single-word responses like `OK` or `Done`.
        return false;
      }
    }
  }
  return true;
}

function normalizePromptLineForEcho(rawLine: string): string {
  // Strip only terminal input-prompt / box-border glyphs (never assistant bullets like `•` or `●`).
  return rawLine
    .replace(/^[>❯$#%│┃|\s]+/, '')
    .replace(/[│┃|\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Determines whether visible PTY output (already stripped of ANSI escapes) represents
 * substantive non-echo agent output rather than TUI border/clock/paste-badge/status-bar redraws
 * or terminal echo of the submitted prompt itself.
 */
export function isSubstantiveNonEchoOutput(visibleChunk: string, submittedText: string): boolean {
  if (!visibleChunk) return false;
  const cleanSubmitted = stripAnsi(submittedText)
    .replaceAll(BRACKETED_PASTE.START, '')
    .replaceAll(BRACKETED_PASTE.END, '');
  const normSubmitted = cleanSubmitted.replace(/\s+/g, ' ').trim();
  const compactSubmitted = normSubmitted.replace(/\s+/g, '');
  const submittedLines = new Set<string>();
  for (const rawSubLine of cleanSubmitted.split(/\r?\n/)) {
    const subLine = rawSubLine.replace(/\s+/g, ' ').trim();
    if (subLine) submittedLines.add(subLine);
  }

  const cleanedLines: string[] = [];
  for (const rawLine of visibleChunk.split(/\r?\n/)) {
    const cleaned = normalizePromptLineForEcho(rawLine);
    if (!cleaned) continue;
    if (PASTE_COLLAPSE_BADGE_RE.test(cleaned)) continue;
    if (!ALPHA_NUM_RE.test(cleaned)) continue;
    if (PURE_CLOCK_RE.test(cleaned)) continue;
    if (isTuiIdleStatusChromeLine(rawLine) || isTuiIdleStatusChromeLine(cleaned)) continue;
    cleanedLines.push(cleaned);
  }

  if (cleanedLines.length === 0) return false;
  if (!normSubmitted) return true;

  const isLineEcho = (line: string): boolean => {
    if (line === normSubmitted || submittedLines.has(line)) return true;
    const compactLine = line.replace(/\s+/g, '');
    if (
      compactLine.length >= MIN_SUBSTRING_ECHO_CHARS &&
      (normSubmitted.includes(line) || compactSubmitted.includes(compactLine))
    ) {
      return true;
    }
    if (line.endsWith('...') || line.endsWith('…')) {
      const core = line.replace(/(?:\.\.\.|…)+$/, '').trim();
      const compactCore = core.replace(/\s+/g, '');
      if (
        core.length > 0 &&
        (core === normSubmitted ||
          submittedLines.has(core) ||
          (compactCore.length >= MIN_SUBSTRING_ECHO_CHARS &&
            (normSubmitted.includes(core) || compactSubmitted.includes(compactCore))))
      ) {
        return true;
      }
    }
    return false;
  };

  // Soft-wrapped or ANSI-cursor-glued echo across consecutive rows
  const joined = cleanedLines.join(' ');
  const compactJoined = joined.replace(/\s+/g, '');
  if (
    joined === normSubmitted ||
    (compactJoined.length >= MIN_SUBSTRING_ECHO_CHARS &&
      (normSubmitted.includes(joined) || compactSubmitted.includes(compactJoined)))
  ) {
    return false;
  }

  // Check pairwise wrapped echoes (e.g. a long line split by terminal column width across two rows)
  let i = 0;
  while (i < cleanedLines.length) {
    const line = cleanedLines[i]!;
    if (isLineEcho(line)) {
      i += 1;
      continue;
    }
    if (i + 1 < cleanedLines.length) {
      const pairSpaced = `${line} ${cleanedLines[i + 1]!}`;
      const pairGlued = `${line}${cleanedLines[i + 1]!}`;
      const pairCompact = pairGlued.replace(/\s+/g, '');
      if (
        pairSpaced === normSubmitted ||
        submittedLines.has(pairSpaced) ||
        submittedLines.has(pairGlued) ||
        (pairCompact.length >= MIN_SUBSTRING_ECHO_CHARS &&
          (normSubmitted.includes(pairSpaced) || compactSubmitted.includes(pairCompact)))
      ) {
        i += 2;
        continue;
      }
    }
    return true;
  }

  return false;
}

/** Time to let a paste settle before sending the automated Enter key. */
export function computePromptSubmitDelayMs({
  baseDelayMs,
  adapterId,
  text,
  bracketedPasteEnabled,
}: {
  baseDelayMs: number;
  adapterId: string;
  text: string;
  bracketedPasteEnabled: boolean;
}): number {
  const bracketedMultiline = bracketedPasteEnabled && (text.includes('\n') || text.includes('\r'));
  if (baseDelayMs <= 0 && !bracketedMultiline) return 0;

  const byteThreshold = bracketedPasteEnabled ? 256 : 1_024;
  const extraBytes = Math.max(0, Buffer.byteLength(text, 'utf8') - byteThreshold);
  if (!bracketedMultiline && extraBytes === 0) return baseDelayMs;

  const maxDelayMs =
    adapterId === 'agy' ? AGY_MAX_PROMPT_SUBMIT_DELAY_MS : MAX_PROMPT_SUBMIT_DELAY_MS;

  let minimumDelayMs = baseDelayMs;
  if (bracketedPasteEnabled) {
    const pasteMinimumMs =
      adapterId === 'agy'
        ? 220
        : adapterId === 'omp' || adapterId === 'pi'
          ? 150
          : 80;
    minimumDelayMs = Math.max(baseDelayMs, pasteMinimumMs);
  }

  let delayMs = minimumDelayMs + Math.ceil(extraBytes / 32);
  if (bracketedMultiline && delayMs < maxDelayMs) {
    let lineBreaks = 0;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (char === '\n' || (char === '\r' && text[i + 1] !== '\n')) {
        lineBreaks++;
      }
    }
    delayMs += (lineBreaks - 1) * 4;
  }
  return Math.min(maxDelayMs, delayMs);
}

/**
 * O(chunk_length) incremental ring scrollback buffer capped by both line count and total bytes.
 * Avoids full-buffer `split('\n')` allocations on every PTY output chunk.
 */
export class ScrollbackBuffer {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private lines: string[] = [];
  private headIndex = 0;
  private partial = '';
  private totalBytes = 0;

  constructor(
    maxLines: number = DEFAULT_SCROLLBACK_LINES,
    maxBytes: number = DEFAULT_MAX_SCROLLBACK_BYTES,
  ) {
    this.maxLines = Math.max(1, Math.floor(maxLines));
    this.maxBytes = Math.max(1, Math.floor(maxBytes));
  }

  private activeLineCount(): number {
    return this.lines.length - this.headIndex;
  }

  private compactIfNeeded(): void {
    if (this.headIndex > 0 && (this.headIndex >= 256 || this.headIndex * 2 >= this.lines.length)) {
      this.lines = this.lines.slice(this.headIndex);
      this.headIndex = 0;
    }
  }

  append(chunk: string): void {
    if (!chunk) return;
    // Detach substrings extracted from large burst chunks so V8 SlicedString parent chunks
    // can be GC'd promptly once earlier lines rotate out of the bounded scrollback window.
    const shouldDetach = chunk.length >= 1024;

    let start = 0;
    let idx = chunk.indexOf('\n', start);
    while (idx !== -1) {
      const rawPiece = chunk.slice(start, idx);
      const piece = shouldDetach ? detachSlicedString(rawPiece) : rawPiece;
      const completed = this.partial.length > 0 ? this.partial + piece : piece;
      this.partial = '';
      this.lines.push(completed);
      this.totalBytes += piece.length + 1; // partial bytes were already counted
      start = idx + 1;
      idx = chunk.indexOf('\n', start);
    }

    if (start < chunk.length) {
      const rawTail = chunk.slice(start);
      const tail = shouldDetach ? detachSlicedString(rawTail) : rawTail;
      this.partial = this.partial.length > 0 ? this.partial + tail : tail;
      this.totalBytes += tail.length;
    }

    // Enforce maxLines in amortized O(1)
    const totalLinesIncludingPartial =
      this.activeLineCount() + (this.partial.length > 0 ? 1 : 0);
    if (totalLinesIncludingPartial > this.maxLines) {
      const excessLines = totalLinesIncludingPartial - this.maxLines;
      const toDrop = Math.min(this.activeLineCount(), excessLines);
      for (let i = 0; i < toDrop; i += 1) {
        const dropped = this.lines[this.headIndex]!;
        this.totalBytes -= dropped.length + 1;
        this.lines[this.headIndex] = '';
        this.headIndex += 1;
      }
    }

    // Enforce maxBytes in amortized O(1)
    while (this.totalBytes > this.maxBytes && this.headIndex < this.lines.length) {
      const dropped = this.lines[this.headIndex]!;
      this.totalBytes -= dropped.length + 1;
      this.lines[this.headIndex] = '';
      this.headIndex += 1;
    }

    if (this.totalBytes > this.maxBytes && this.partial.length > this.maxBytes) {
      this.partial = detachSlicedString(this.partial.slice(this.partial.length - this.maxBytes));
      this.totalBytes = this.partial.length;
    }

    if (this.totalBytes < 0) {
      this.totalBytes = this.partial.length;
    }

    this.compactIfNeeded();
  }

  getRaw(): string {
    const active = this.activeLineCount();
    if (active === 0) return this.partial;
    const completed = (this.headIndex === 0 ? this.lines : this.lines.slice(this.headIndex)).join('\n');
    return `${completed}\n${this.partial}`;
  }

  getTail(
    lineCount?: number,
    options: { omitEmptyTrailingPartial?: boolean; includeRaw?: boolean } = {},
  ): { lines: string[]; cleanLines: string[]; raw: string } {
    const active = this.activeLineCount();
    if (active === 0 && this.partial.length === 0) {
      return { lines: [], cleanLines: [], raw: '' };
    }

    const limit =
      lineCount !== undefined && Number.isFinite(lineCount) && lineCount > 0
        ? Math.min(Math.floor(lineCount), this.maxLines)
        : this.maxLines;

    // Total logical lines mirrors `raw.replace(/\r\n/g, '\n').split('\n')`,
    // unless `omitEmptyTrailingPartial` excludes the empty slot after a trailing `\n`.
    const includePartial = !(
      options.omitEmptyTrailingPartial === true &&
      active > 0 &&
      this.partial.length === 0
    );
    const allLinesCount = includePartial ? active + 1 : active;
    const sliceStartOffset = Math.max(0, allLinesCount - limit);

    const rawLines: string[] = new Array(allLinesCount - sliceStartOffset);
    for (let i = sliceStartOffset; i < allLinesCount; i += 1) {
      const rawLine = i < active ? this.lines[this.headIndex + i]! : this.partial;
      rawLines[i - sliceStartOffset] = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    }

    const cleanLines = rawLines.map((line) => collapseCarriageReturns(line));
    return {
      lines: rawLines,
      cleanLines,
      raw: options.includeRaw === false ? '' : rawLines.join('\n'),
    };
  }

  clear(): void {
    this.lines = [];
    this.headIndex = 0;
    this.partial = '';
    this.totalBytes = 0;
  }
}

const MAX_ERASE_SAVED_LINES_LEADING_ZEROS = 8;

/**
 * Streaming filter that strips CSI `ESC [ 3 J` (Erase Saved Lines, including
 * leading-zero forms such as `ESC [ 03 J` and sequences split across PTY chunks)
 * while preserving visible-screen clears (`ESC [ 2 J`) and all other ANSI/CSI
 * sequences intact.
 */
export class EraseSavedLinesFilter {
  private pending = '';

  filter(chunk: string): string {
    if (!chunk.length) return '';
    if (this.pending.length === 0 && chunk.indexOf('\x1b') === -1) {
      return chunk;
    }

    const parts: string[] = [];
    let i = 0;
    const len = chunk.length;

    while (i < len) {
      if (this.pending.length === 0) {
        const escIndex = chunk.indexOf('\x1b', i);
        if (escIndex === -1) {
          parts.push(i === 0 ? chunk : chunk.slice(i));
          break;
        }
        if (escIndex > i) {
          parts.push(chunk.slice(i, escIndex));
        }
        this.pending = '\x1b';
        i = escIndex + 1;
        continue;
      }

      const ch = chunk[i];
      if (this.pending === '\x1b') {
        if (ch === '[') {
          this.pending = '\x1b[';
          i += 1;
          continue;
        }
        parts.push(this.pending);
        this.pending = '';
        continue;
      }

      if (this.pending.endsWith('3')) {
        if (ch === 'J') {
          this.pending = '';
          i += 1;
          continue;
        }
        parts.push(this.pending);
        this.pending = '';
        continue;
      }

      if (ch === '3') {
        this.pending += '3';
        i += 1;
        continue;
      }
      if (ch === '0' && this.pending.length < 2 + MAX_ERASE_SAVED_LINES_LEADING_ZEROS) {
        this.pending += '0';
        i += 1;
        continue;
      }

      parts.push(this.pending);
      this.pending = '';
    }

    return parts.length === 1 ? parts[0]! : parts.join('');
  }

  flush(): string {
    if (!this.pending) return '';
    const remainder = this.pending;
    this.pending = '';
    return remainder;
  }

  reset(): void {
    this.pending = '';
  }
}

export interface AutomatedSendUpdate {
  deliveryStatus: HandoffDeliveryStatus;
  deliveredAt?: string;
  error?: string | null;
  deliveryError?: string | null;
}

export interface DeliveryFallbackRetryInfo {
  workspaceId: string;
  paneId: string;
  paneName: string;
  handoffId: string;
  taskId?: string;
  fallbackPath: string;
  pointerPrompt: string;
}

export interface DeliveryUnacknowledgedInfo {
  workspaceId: string;
  paneId: string;
  paneName: string;
  handoffId: string;
  taskId?: string;
  fallbackPath?: string;
  waitMs: number;
  reason: string;
}

interface PendingDelivery {
  handoffId: string;
  paneId: string;
  workspaceId: string;
  taskId?: string;
  text: string;
  submit: boolean;
  respectDraftShield: boolean;
  allowWhenBlocked: boolean;
  waitForIdle: boolean;
  idleTimeoutMs: number;
  createdAtMs: number;
  draftTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  update?: AutomatedSendUpdate;
  publishingUpdate?: boolean;
  deferredUpdates?: AutomatedSendUpdate[];
  isDegradedFallback?: boolean;
  fallbackPath?: string;
  originalPending?: PendingDelivery;
  unacknowledgedReported?: boolean;
  onUpdate: (update: AutomatedSendUpdate) => void;
  onFallbackRetry?: (info: DeliveryFallbackRetryInfo) => void;
  onDeliveryUnacknowledged?: (info: DeliveryUnacknowledgedInfo) => void;
}

interface ActiveAutomatedWrite {
  pending: PendingDelivery;
  proc: NodePty.IPty;
  chunks: string[];
  nextChunkIndex: number;
  submitDelayMs?: number;
  preDeliveryStatus: PaneStatus;
  startExplicitActivitySeq: number;
  echoText: string;
  bracketedPasteOpen: boolean;
  chunkTimer?: NodeJS.Timeout;
}

interface ActiveInputCleanup {
  proc: NodePty.IPty;
  phase: 'waiting_ctrl_c' | 'settling';
  timer?: NodeJS.Timeout;
}

interface DeliveryVerificationState {
  pending: PendingDelivery;
  proc: NodePty.IPty;
  attempt: 'primary' | 'fallback';
  fallbackPath?: string;
  echoReference: string;
  timer: NodeJS.Timeout;
  pendingChunkBuf: string;
  coalesceTimer?: NodeJS.Timeout;
}

type PaneDimensions = Pick<PaneRuntimeState, 'cols' | 'rows'>;

interface PaneSession {
  paneId: string;
  workspaceId: string;
  ptyProcess?: NodePty.IPty;
  state: PaneRuntimeState;
  scrollback: ScrollbackBuffer;
  mirror?: TerminalMirror;
  savedSize?: PaneDimensions;
  pendingSize?: PaneDimensions;
  sizeSaveTimer?: NodeJS.Timeout;
  oscParser: OscStreamParser;
  queryParser: TerminalQueryParser;
  pendingProtocolReplies: string[];
  bracketedPaste: BracketedPasteTracker;
  eraseSavedLinesFilter: EraseSavedLinesFilter;
  hookToken: string;
  seq: number;
  manualStop: boolean;
  removing?: boolean;
  hasLaunchedBefore: boolean;
  lastLaunch?: { seq: number; cwd: string };
  launchedConfigSignature?: string;
  worktreePath: string | null;
  activeBranchName?: string;
  activeShortTmpDir?: string;
  activeShortTmpLeaseId?: string;
  lastExplicitStatusAtMs: number;
  explicitActivitySeq: number;
  lastPromptSubmitAtMs: number;
  lastResizeAtMs: number;
  lastResizeAfterSubmit: boolean;
  lastDraftStatusBroadcastAt: number;
  idleSinceMs?: number;
  recentCleanText: string;
  trustPromptAlerted: boolean;
  logFilePath?: string;
  silenceTimer?: NodeJS.Timeout;
  draftShieldTimer?: NodeJS.Timeout;
  restartTimer?: NodeJS.Timeout;
  stoppedQueueFlushTimer?: NodeJS.Timeout;
  sessionCaptureTimer?: NodeJS.Timeout;
  activeWrite?: ActiveAutomatedWrite;
  submitTimer?: NodeJS.Timeout;
  activeSubmitPending?: PendingDelivery;
  activeInputCleanup?: ActiveInputCleanup;
  deliveryVerification?: DeliveryVerificationState;
  drainingDeliveries?: NodePty.IPty;
  pendingDeliveries: Set<PendingDelivery>;
  submitQueue: Set<PendingDelivery>;
  stoppedQueue: PendingDelivery[];
}

/**
 * Computes a deterministic SHA-256 signature of startup-level pane configuration fields
 * that affect a spawned PTY process (`adapterId`, `role`, `model`, `command`, `args`,
 * `autoApprove`, `systemPrompt`, `permissionScope`, `cwd`, `env`).
 * Non-startup metadata (`name`, `tab`, `autoRestart`, `persistent`, `order`, `sessionId`)
 * is intentionally excluded so editing those fields never flags a running pane as needing restart.
 */
export function computePaneStartupConfigSignature(
  pane: Pick<
    PaneConfig,
    | 'adapterId'
    | 'role'
    | 'model'
    | 'command'
    | 'args'
    | 'autoApprove'
    | 'systemPrompt'
    | 'permissionScope'
    | 'cwd'
    | 'env'
  >,
): string {
  const envEntries = pane.env
    ? Object.entries(pane.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
  const normalized = {
    adapterId: pane.adapterId,
    role: pane.role,
    model: pane.model?.trim() || '',
    command: pane.command?.trim() || '',
    args: Array.isArray(pane.args) ? pane.args : [],
    autoApprove: pane.permissionScope === 'read-only' ? false : pane.autoApprove === true,
    systemPrompt: pane.systemPrompt?.trim() || '',
    permissionScope: pane.permissionScope,
    cwd: pane.cwd?.trim() || '',
    env: envEntries,
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

const PROTECTED_RUNTIME_ENV_KEYS = new Set<string>([
  ...Object.values(HOOK_ENV_VARS),
  'TWENTYFOUR_API_URL',
]);

export interface PtyManagerCallbacks {
  onData?: (event: {
    workspaceId: string;
    paneId: string;
    data: string;
    seq: number;
    ts: string;
  }) => void;
  onStatus?: (event: {
    workspaceId: string;
    paneId: string;
    state: PaneRuntimeState;
    ts: string;
  }) => void;
  onUnexpectedExit?: (info: {
    workspaceId: string;
    paneId: string;
    paneName: string;
    exitCode: number | null;
    autoRestart: boolean;
    restartCount: number;
  }) => void;
  onStalled?: (info: {
    workspaceId: string;
    paneId: string;
    paneName: string;
    stalledMs: number;
  }) => void;
  onPermissionRequest?: (info: {
    workspaceId: string;
    paneId: string;
    paneName: string;
    detail?: string;
  }) => void;
  onDeliveryFallbackRetry?: (info: DeliveryFallbackRetryInfo) => void;
  onDeliveryUnacknowledged?: (info: DeliveryUnacknowledgedInfo) => void;
}

export interface PtyManagerOptions {
  store: DaemonStore;
  scanner: CliScanner;
  dataDir: string;
  daemonUrl: string;
  authToken?: string;
  cliEntryPath?: string;
  silenceIdleMs?: number;
  resizeRedrawGraceMs?: number;
  stallCheckIntervalMs?: number;
  restartBackoffBaseMs?: number;
  /** Override per-chunk byte limit for controlled automated PTY writes (defaults to 512B; 384B for agy). */
  automatedWriteChunkBytes?: number;
  /** Override inter-chunk yield delay in ms for controlled automated PTY writes (defaults to 4ms). */
  automatedWriteChunkDelayMs?: number;
  /** Override post-submit verification window in ms before 1x degraded fallback retry (defaults to 2500ms; <=0 disables). */
  deliveryVerifyMs?: number;
  /** Max UTF-8 bytes for inline automated prompt delivery before proactively offloading to a single-line file pointer (defaults to 1536B; <=0 disables byte threshold). */
  inlineAutomatedMaxBytes?: number;
  /** Max line count for inline automated prompt delivery before proactively offloading to a single-line file pointer (defaults to 12 lines; <=0 disables line threshold). */
  inlineAutomatedMaxLines?: number;
  platform?: NodeJS.Platform;
  gitShimOptions?: EnsureGitShimOptions;
  shortTmpDirManager?: ShortTmpDirManager;
  shortTmpBaseDir?: string;
  resolvePaneDisplayFacts?: (paneId: string) => TerminalDisplayFacts | undefined;
  callbacks?: PtyManagerCallbacks;
}

export interface AutomatedSendOptions {
  workspaceId: string;
  paneId: string;
  handoffId: string;
  taskId?: string;
  text: string;
  submit?: boolean;
  respectDraftShield?: boolean;
  allowWhenBlocked?: boolean;
  waitForIdle?: boolean;
  queueIfStopped?: boolean;
  deliveryMode?: PaneDeliveryMode | 'queue';
  idleTimeoutMs?: number;
  onUpdate: (update: AutomatedSendUpdate) => void;
  onFallbackRetry?: (info: DeliveryFallbackRetryInfo) => void;
  onDeliveryUnacknowledged?: (info: DeliveryUnacknowledgedInfo) => void;
}

export interface ResolvedPaneSpawnSpec {
  command: string;
  args: string[];
  settingsPath?: string;
  promptRuleDir?: string;
  sessionDir?: string;
  logFilePath?: string;
  sessionId?: string;
}

export interface ResolveSpawnSpecOptions {
  resume?: boolean;
  hasSiblingInSameCwd?: boolean;
  sessionDirHasFiles?: boolean;
  persistedSessionExists?: boolean;
}

const AGY_CONVERSATION_LOG_RE =
  /(?:(?:Created|Resuming|Streaming)|(?:Forwarding|Sending)\s+user\s+message\s+to|RerenderAll\)\s+for)\s+conversation\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const CODEX_SESSION_ID_OUTPUT_RE =
  /\bsession\s+id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const OPENCODE_SESSION_ID_OUTPUT_RE = /\bsession\s+id:\s*(ses_[a-zA-Z0-9_-]{8,})/gi;

function sanitizePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function assertSafeOwnedDirectoryPath(
  dirPath: string,
  purpose: string,
  platform: NodeJS.Platform = process.platform,
): void {
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(
        `Refusing to ${purpose} in unsafe directory (symlink or non-directory): ${dirPath}`,
      );
    }
  } else {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(
      `Refusing to ${purpose} in unsafe directory (symlink or non-directory): ${dirPath}`,
    );
  }
  if (
    platform !== 'win32' &&
    typeof process.getuid === 'function' &&
    st.uid !== process.getuid()
  ) {
    throw new Error(
      `Refusing to ${purpose} in directory not owned by current user: ${dirPath}`,
    );
  }
  if (platform !== 'win32') {
    try {
      chmodSync(dirPath, 0o700);
    } catch {
      // ignore chmod errors on filesystems that do not support POSIX modes
    }
  }
}

/**
 * Returns the ephemeral per-pane prompt rule directory under `<dataDir>/prompts/<paneId>`
 * used by adapters with `systemPromptMode === 'rule_dir'` (e.g. `agy --add-dir <dir>`).
 */
export function resolvePanePromptRuleDir(dataDir: string, paneId: string): string {
  const safePaneId = sanitizePathSegment(paneId.trim() || 'pane');
  return join(resolve(dataDir), 'prompts', safePaneId);
}

/**
 * Materializes `<dataDir>/prompts/<paneId>/AGENTS.md` atomically inside a symlink-safe,
 * user-owned (`0o700`) directory so adapters with `systemPromptMode === 'rule_dir'`
 * cumulatively load per-pane role & language instructions without polluting the repo or global config.
 */
export function ensurePanePromptRuleDir(
  dataDir: string,
  paneId: string,
  promptText: string,
): string {
  const promptsRoot = join(resolve(dataDir), 'prompts');
  const ruleDir = resolvePanePromptRuleDir(dataDir, paneId);
  assertSafeOwnedDirectoryPath(promptsRoot, 'write pane prompt rules');
  assertSafeOwnedDirectoryPath(ruleDir, 'write pane prompt rules');

  const targetPath = join(ruleDir, 'AGENTS.md');
  const tmpPath = join(ruleDir, `.AGENTS.md.${process.pid}.${randomUUID()}.tmp`);
  const content = `${promptText.trim()}\n`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // ignore chmod errors on filesystems that do not support POSIX modes
      }
    }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
  return ruleDir;
}

/**
 * Returns the per-pane isolated session storage directory under `<dataDir>/sessions/<paneId>`
 * used by adapters with `sessionIsolationMode === 'session_dir'` (`omp`, `pi`).
 */
export function resolvePaneSessionDir(dataDir: string, paneId: string): string {
  return join(resolve(dataDir), 'sessions', sanitizePathSegment(paneId));
}

/**
 * Returns the per-pane CLI log file path under `<dataDir>/sessions/<adapter>-<paneId>.log`
 * used by adapters with `sessionIsolationMode === 'log_capture'` (`agy`).
 */
export function resolvePaneLogFilePath(
  dataDir: string,
  adapterId: string,
  paneId: string,
): string {
  return join(
    resolve(dataDir),
    'sessions',
    `${sanitizePathSegment(adapterId)}-${sanitizePathSegment(paneId)}.log`,
  );
}

/**
 * Returns `true` when `dirPath` exists and contains at least one non-empty saved session file
 * (checks up to 2 directory levels deep so both flat and per-cwd subdirectory layouts match).
 */
export function hasSavedSessionFiles(dirPath: string, maxDepth = 2): boolean {
  if (!dirPath || !existsSync(dirPath)) return false;

  const scan = (currentDir: string, depth: number): boolean => {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (
        entry.name.startsWith('.') ||
        entry.name.endsWith('.lock') ||
        entry.name.endsWith('.tmp')
      ) {
        continue;
      }
      const fullPath = join(currentDir, entry.name);
      if (entry.isFile()) {
        try {
          if (statSync(fullPath).size > 0) return true;
        } catch {
          // ignore transient races
        }
      } else if (entry.isDirectory() && depth < maxDepth) {
        if (scan(fullPath, depth + 1)) return true;
      }
    }
    return false;
  };

  return scan(dirPath, 0);
}

/**
 * Extracts the latest active/created/resumed conversation UUID from an `agy` CLI `--log-file`.
 */
export function extractAgyConversationIdFromLog(logContent: string): string | undefined {
  if (!logContent) return undefined;
  let lastId: string | undefined;
  AGY_CONVERSATION_LOG_RE.lastIndex = 0;
  for (const match of logContent.matchAll(AGY_CONVERSATION_LOG_RE)) {
    if (match[1]) {
      lastId = match[1].toLowerCase();
    }
  }
  return lastId;
}

/**
 * Opportunistically extracts a session ID from clean PTY output for `captured_id` adapters.
 */
export function extractCapturedSessionIdFromOutput(
  adapterId: string,
  cleanText: string,
): string | undefined {
  if (!cleanText) return undefined;
  if (adapterId === 'codex') {
    let lastId: string | undefined;
    CODEX_SESSION_ID_OUTPUT_RE.lastIndex = 0;
    for (const match of cleanText.matchAll(CODEX_SESSION_ID_OUTPUT_RE)) {
      if (match[1]) lastId = match[1].toLowerCase();
    }
    return lastId;
  }
  if (adapterId === 'opencode') {
    let lastId: string | undefined;
    OPENCODE_SESSION_ID_OUTPUT_RE.lastIndex = 0;
    for (const match of cleanText.matchAll(OPENCODE_SESSION_ID_OUTPUT_RE)) {
      if (match[1]) lastId = match[1];
    }
    return lastId;
  }
  return undefined;
}

/**
 * Checks whether Claude Code has persisted `<sessionId>.jsonl` under `<CLAUDE_CONFIG_DIR|~/.claude>/projects/<project>/`.
 * Needed because `claude --resume <uuid>` exits with an error if no turn was ever persisted for `<uuid>`.
 */
export function claudeSessionFileExists(
  sessionId: string,
  options: { env?: NodeJS.ProcessEnv; homeDir?: string } = {},
): boolean {
  const trimmed = sessionId.trim();
  if (!trimmed) return false;
  const env = options.env ?? process.env;
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || join(options.homeDir ?? homedir(), '.claude');
  const projectsDir = join(configDir, 'projects');
  if (!existsSync(projectsDir)) return false;

  const targetFile = `${trimmed}.jsonl`;
  try {
    const entries = readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = join(projectsDir, entry.name, targetFile);
      if (existsSync(candidate)) {
        try {
          if (statSync(candidate).size > 0) return true;
        } catch {
          // ignore transient races
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Checks whether Gemini CLI has persisted a chat session file for `<sessionId>` under `~/.gemini/tmp/<project>/chats/`.
 * Needed because `gemini --resume <uuid>` fails if no session exists yet for `<uuid>`.
 */
export function geminiSessionFileExists(
  sessionId: string,
  options: { env?: NodeJS.ProcessEnv; homeDir?: string } = {},
): boolean {
  const trimmed = sessionId.trim().toLowerCase();
  if (!trimmed) return false;
  const tmpBase = join(options.homeDir ?? homedir(), '.gemini', 'tmp');
  if (!existsSync(tmpBase)) return false;

  const shortPrefix = trimmed.slice(0, 8);
  try {
    const projectDirs = readdirSync(tmpBase, { withFileTypes: true });
    for (const projectDir of projectDirs) {
      if (!projectDir.isDirectory()) continue;
      const chatsDir = join(tmpBase, projectDir.name, 'chats');
      if (!existsSync(chatsDir)) continue;
      let files: string[];
      try {
        files = readdirSync(chatsDir);
      } catch {
        continue;
      }
      for (const file of files) {
        const lower = file.toLowerCase();
        if (!lower.endsWith('.json')) continue;
        if (lower.includes(trimmed) || lower.endsWith(`-${shortPrefix}.json`)) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function hasExplicitUuidSessionOnDisk(
  adapterId: string,
  sessionId: string,
  options: { env?: NodeJS.ProcessEnv; homeDir?: string } = {},
): boolean {
  if (adapterId === 'claude') {
    return claudeSessionFileExists(sessionId, options);
  }
  if (adapterId === 'gemini') {
    return geminiSessionFileExists(sessionId, options);
  }
  return false;
}

function readLogFileTail(filePath: string, maxBytes = SESSION_LOG_TAIL_MAX_BYTES): string {
  try {
    const stats = statSync(filePath);
    if (stats.size <= 0) return '';
    if (stats.size <= maxBytes) {
      return readFileSync(filePath, 'utf8');
    }
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const bytesRead = readSync(fd, buf, 0, maxBytes, stats.size - maxBytes);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

function escapePosixSingleQuotes(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function quoteForWindowsCmd(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>^()%]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * Resolves the final executable and arguments for `node-pty` across POSIX and Windows ConPTY.
 * On Windows, `.cmd` and `.bat` wrappers (e.g. npm global CLIs like `claude.cmd`, `codex.cmd`)
 * cannot be launched directly via `CreateProcessW` and must be wrapped in `cmd.exe /d /s /c`
 * using a verbatim CommandLine string so inner quotes are preserved.
 */
export function resolvePtySpawnCommand(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[] | string } {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const comspec = env.COMSPEC || 'cmd.exe';
    const quotedCmd = `"${command}"`;
    const formattedArgs = args.map(quoteForWindowsCmd).join(' ');
    const inner = formattedArgs ? `${quotedCmd} ${formattedArgs}` : quotedCmd;
    return {
      file: comspec,
      args: `/d /s /c "${inner}"`,
    };
  }
  return { file: command, args };
}

/**
 * Merges environment dictionaries cleanly across POSIX and Windows (case-insensitive key
 * reconciliation on `win32` so `Path`/`PATH` are never duplicated) and guarantees `binDir`
 * is prepended to the canonical PATH entry.
 */
export function mergeEnvWithPrependedPath(
  baseEnv: Record<string, string | undefined>,
  layers: Array<Record<string, string | undefined> | undefined>,
  binDir: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const isWin = platform === 'win32';
  const pathDelim = isWin ? ';' : ':';
  const result: Record<string, string> = {};
  const lowerToKey = new Map<string, string>();

  const setEntry = (key: string, value: string | undefined) => {
    if (typeof value !== 'string') return;
    if (isWin) {
      const lower = key.toLowerCase();
      const existingKey = lowerToKey.get(lower);
      if (existingKey && existingKey !== key) {
        result[existingKey] = value;
        return;
      }
      lowerToKey.set(lower, key);
    }
    result[key] = value;
  };

  for (const [k, v] of Object.entries(baseEnv)) {
    setEntry(k, v);
  }
  for (const layer of layers) {
    if (!layer) continue;
    for (const [k, v] of Object.entries(layer)) {
      setEntry(k, v);
    }
  }

  const pathKey = isWin ? (lowerToKey.get('path') ?? 'Path') : 'PATH';
  const existing = result[pathKey] ?? '';
  const parts = existing.split(pathDelim).filter(Boolean);
  const normalizedTarget = isWin ? binDir.toLowerCase() : binDir;
  const alreadyFirst =
    parts.length > 0 && (isWin ? parts[0].toLowerCase() : parts[0]) === normalizedTarget;
  if (!alreadyFirst) {
    result[pathKey] = existing ? `${binDir}${pathDelim}${existing}` : binDir;
  }

  return result;
}

/**
 * Appends `core.hooksPath=<hooksDir>` using Git's environment config injection
 * (`GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_i` / `GIT_CONFIG_VALUE_i`) while preserving
 * any pre-existing `GIT_CONFIG_*` entries and never mutating `~/.gitconfig` or `.git/config`.
 */
export function injectGitHooksPathEnv(
  env: Record<string, string>,
  hooksDir: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const next: Record<string, string> = { ...env };
  const isWin = platform === 'win32';
  const countKey = isWin
    ? (Object.keys(next).find((k) => k.toLowerCase() === 'git_config_count') ?? 'GIT_CONFIG_COUNT')
    : 'GIT_CONFIG_COUNT';
  const parsedCount = Number.parseInt(next[countKey] ?? '0', 10);
  const existingCount = Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : 0;
  const normalizedHooksDir = isWin ? hooksDir.replace(/\\/g, '/') : hooksDir;

  next[`GIT_CONFIG_KEY_${existingCount}`] = 'core.hooksPath';
  next[`GIT_CONFIG_VALUE_${existingCount}`] = normalizedHooksDir;
  next[countKey] = String(existingCount + 1);
  return next;
}

/**
 * Creates a cross-platform POSIX `#!/bin/sh` `pre-push` Git hook inside `<dataDir>/git-hooks/`
 * (compatible with Linux, macOS, and Git for Windows).
 *
 * - Inside a 24hours-managed PTY (`TWENTYFOUR_PANE_ID` non-empty and `TWENTYFOUR_BLOCK_PUSH != '0'`):
 *   blocks `git push` with a clear stderr explanation and exits `1`.
 * - Outside managed panes (`TWENTYFOUR_PANE_ID` unset): chains to the repo's `.git/hooks/pre-push`
 *   if present and executable, otherwise exits `0`.
 */
export function ensureGitPrePushHook(dataDir: string): {
  hooksDir: string;
  prePushPath: string;
} {
  const hooksDir = join(resolve(dataDir), 'git-hooks');
  mkdirSync(hooksDir, { recursive: true });
  const prePushPath = join(hooksDir, 'pre-push');

  const script = [
    '#!/bin/sh',
    '# 24hours environment-gated git pre-push guard.',
    '# Blocks git push strictly inside managed PTY panes without touching ~/.gitconfig or .git/config.',
    'if [ -n "${TWENTYFOUR_PANE_ID:-}" ] && [ "${TWENTYFOUR_BLOCK_PUSH:-1}" != "0" ]; then',
    '  echo "[24hours] Blocked git push inside managed agent pane (${TWENTYFOUR_PANE_ID})." >&2',
    '  echo "[24hours] 24hours never auto-pushes. Use the local Merge Gate and push manually outside managed panes." >&2',
    '  exit 1',
    'fi',
    'GIT_COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null || true)"',
    'if [ -n "$GIT_COMMON_DIR" ] && [ -x "$GIT_COMMON_DIR/hooks/pre-push" ]; then',
    '  exec "$GIT_COMMON_DIR/hooks/pre-push" "$@"',
    'fi',
    'exit 0',
    '',
  ].join('\n');

  writeFileSync(prePushPath, script, 'utf8');
  if (process.platform !== 'win32') {
    try {
      chmodSync(prePushPath, 0o755);
    } catch {
      // ignore chmod errors on restricted filesystems
    }
  }

  return { hooksDir, prePushPath };
}

/**
 * Generates an ephemeral session-scoped Claude Code `--settings` JSON file wiring
 * verified lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`,
 * `PermissionRequest`, `PostToolUse`, `Stop`) to `24h hook <Event>` without mutating
 * `~/.claude/settings.json`.
 */
export function ensureClaudeScopedHookSettings(dataDir: string, paneId: string): string {
  const hooksDir = join(resolve(dataDir), 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const safePaneId = paneId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const settingsPath = join(hooksDir, `claude-${safePaneId}.json`);

  const payload = {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: '24h hook SessionStart' }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: '24h hook UserPromptSubmit' }] }],
      PreToolUse: [
        { matcher: '*', hooks: [{ type: 'command', command: '24h hook PreToolUse' }] },
      ],
      PermissionRequest: [
        { matcher: '*', hooks: [{ type: 'command', command: '24h hook PermissionRequest' }] },
      ],
      PostToolUse: [
        { matcher: '*', hooks: [{ type: 'command', command: '24h hook PostToolUse' }] },
      ],
      Stop: [{ hooks: [{ type: 'command', command: '24h hook Stop' }] }],
    },
  };

  writeFileSync(settingsPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return settingsPath;
}

export function resolveDefaultCliEntryPath(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(currentDir, '../../cli/dist/index.js'),
    resolve(currentDir, '../../../cli/dist/index.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

/**
 * Creates cross-platform `24h` CLI shims (`24h` POSIX + `24h.cmd` Windows) inside `<dataDir>/bin`
 * so agents running inside any managed PTY can invoke `24h` directly without touching global PATH
 * or user CLI configs. Automatically injects `ELECTRON_RUN_AS_NODE=1` when running inside Electron.
 */
export function ensureCliShim(
  dataDir: string,
  cliEntryPath?: string,
  options: EnsureCliShimOptions = {},
): EnsureCliShimResult {
  return ensureSharedCliShim(dataDir, cliEntryPath || resolveDefaultCliEntryPath(), options);
}

function supportsLiveProcessTreeProbe(platform: NodeJS.Platform): boolean {
  return platform === 'linux' || platform === 'darwin';
}

async function readProcessCwd(pid: number): Promise<string | undefined> {
  if (process.platform === 'linux') {
    try {
      return await readlink(`/proc/${pid}/cwd`);
    } catch {
      return undefined;
    }
  }
  if (process.platform === 'darwin') {
    const lsofBin = resolveDarwinLsofExecutable();
    const { exitCode, stdout } = await execFileCapture(lsofBin, ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      timeoutMs: 1000,
    });
    if (exitCode === 0) return stdout.split('\n').find((field) => field.startsWith('n/'))?.slice(1);
  }
  return undefined;
}

async function readProcessChildren(): Promise<Map<number, number[]> | undefined> {
  const result = await execFileCapture('ps', ['-ax', '-o', 'pid=', '-o', 'ppid='], {
    timeoutMs: 1000,
  });
  if (result.exitCode !== 0) return undefined;
  const children = new Map<number, number[]>();
  for (const line of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parent = Number(match[2]);
    if (pid === parent) continue;
    const siblings = children.get(parent);
    if (siblings) siblings.push(pid);
    else children.set(parent, [pid]);
  }
  return children.size > 0 ? children : undefined;
}

async function processMayHaveCwd(pid: number): Promise<boolean> {
  // A process may have exited since the process tree was listed. Zombies have released their cwd.
  const { exitCode, stdout } = await execFileCapture('ps', ['-p', String(pid), '-o', 'stat='], {
    timeoutMs: 1000,
  });
  if (exitCode === 0 && stdout.trimStart().startsWith('Z')) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

interface ProcessTreeCwds {
  cwds: string[];
  incomplete: boolean;
}

async function readProcessTreeCwds(pid: number, children: Map<number, number[]>): Promise<ProcessTreeCwds> {
  const pids = [pid];
  const visited = new Set<number>([pid]);
  for (let i = 0; i < pids.length && pids.length < 4096; i += 1) {
    const childPids = children.get(pids[i]!);
    if (childPids) {
      for (const child of childPids) {
        if (!visited.has(child)) {
          visited.add(child);
          pids.push(child);
        }
      }
    }
  }
  const probes = await Promise.all(pids.map(async (pid) => {
    const cwd = await readProcessCwd(pid);
    if (cwd !== undefined) return cwd;
    return (await processMayHaveCwd(pid)) ? null : undefined;
  }));
  return { cwds: probes.filter((cwd) => typeof cwd === 'string'), incomplete: probes.includes(null) };
}

async function readDescendantProcessCwds(
  rootPid: number,
  children: Map<number, number[]>,
): Promise<string[]> {
  const direct = children.get(rootPid);
  if (!direct || direct.length === 0) return [];
  const pids: number[] = [];
  const visited = new Set<number>([rootPid]);
  const queue: number[] = [...direct];
  for (let i = 0; i < queue.length && pids.length < 4096; i += 1) {
    const pid = queue[i]!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    pids.push(pid);
    const grandChildren = children.get(pid);
    if (grandChildren) {
      for (const gc of grandChildren) {
        if (!visited.has(gc)) queue.push(gc);
      }
    }
  }
  const cwds = await Promise.all(pids.map((pid) => readProcessCwd(pid)));
  return cwds.filter((cwd): cwd is string => typeof cwd === 'string');
}

function usesWorktreeProcessCwd(pane: Pick<PaneConfig, 'adapterId'>): boolean {
  return pane.adapterId === 'shell';
}

function isEphemeralTaskWorktreePath(
  workspace: Pick<WorkspaceConfig, 'repoPath' | 'worktreeBaseDir'> | undefined,
  candidatePath: string,
): boolean {
  if (!workspace?.repoPath || !candidatePath) return false;
  const canonicalCandidate = realpathOrResolve(candidatePath);
  const canonicalRepo = realpathOrResolve(workspace.repoPath);
  const defaultWtRoot = realpathOrResolve(join(workspace.repoPath, '.24hours', 'worktrees'));
  if (isCanonicalPathInsideOrEqual(canonicalCandidate, defaultWtRoot)) {
    return true;
  }
  const customBase = workspace.worktreeBaseDir?.trim();
  if (customBase) {
    const customRoot = realpathOrResolve(resolve(workspace.repoPath, customBase));
    if (
      customRoot !== canonicalRepo &&
      isCanonicalPathInsideOrEqual(canonicalCandidate, customRoot)
    ) {
      return true;
    }
  }
  return false;
}

function realpathOrResolve(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function isCanonicalPathInsideOrEqual(candidate: string, base: string): boolean {
  if (process.platform === 'win32') {
    candidate = candidate.toLowerCase();
    base = base.toLowerCase();
  }
  return candidate === base || candidate.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

function isPathInsideOrEqual(candidate: string, canonicalBase: string): boolean {
  return isCanonicalPathInsideOrEqual(realpathOrResolve(candidate), canonicalBase);
}

export class PtyManager {
  private readonly store: DaemonStore;
  private readonly scanner: CliScanner;
  private readonly dataDir: string;
  private daemonUrl: string;
  private readonly authToken?: string;
  private readonly platform: NodeJS.Platform;
  private readonly cliShim: EnsureCliShimResult;
  private readonly cliBinDir: string;
  private readonly realGitPath?: string;
  private readonly windowsNativeGitExePath?: string;
  private readonly windowsNativeGitExeError?: string;
  private readonly gitHooksDir: string;
  private readonly managedShellInit: EnsureManagedShellInitResult;
  private readonly shortTmpDirManager: ShortTmpDirManager;
  private readonly silenceIdleMs: number;
  private readonly resizeRedrawGraceMs: number;
  private readonly restartBackoffBaseMs: number;
  private readonly automatedWriteChunkBytes?: number;
  private readonly automatedWriteChunkDelayMs: number;
  private readonly deliveryVerifyMs: number;
  private readonly inlineAutomatedMaxBytes: number;
  private readonly inlineAutomatedMaxLines: number;
  private readonly resolvePaneDisplayFacts?: (paneId: string) => TerminalDisplayFacts | undefined;
  private readonly callbacks: PtyManagerCallbacks;
  private readonly sessions = new Map<string, PaneSession>();
  private readonly worktreeRemovalLocks = new Set<{ paths: readonly string[]; removing: boolean }>();
  private paneStartSeq = 0;
  private readonly stallWatchdogTimer: NodeJS.Timeout;
  private stopped = false;

  constructor(options: PtyManagerOptions) {
    this.store = options.store;
    this.scanner = options.scanner;
    this.dataDir = options.dataDir;
    this.daemonUrl = options.daemonUrl;
    this.authToken = options.authToken;
    this.platform = options.platform ?? process.platform;
    this.silenceIdleMs = options.silenceIdleMs ?? DEFAULT_SILENCE_IDLE_MS;
    this.resizeRedrawGraceMs = options.resizeRedrawGraceMs ?? RESIZE_REDRAW_GRACE_MS;
    this.restartBackoffBaseMs = options.restartBackoffBaseMs ?? DEFAULT_RESTART_BACKOFF_BASE_MS;
    this.automatedWriteChunkBytes =
      options.automatedWriteChunkBytes !== undefined
        ? Math.max(16, Math.floor(options.automatedWriteChunkBytes))
        : undefined;
    this.automatedWriteChunkDelayMs =
      options.automatedWriteChunkDelayMs !== undefined
        ? Math.max(0, Math.floor(options.automatedWriteChunkDelayMs))
        : DEFAULT_AUTOMATED_WRITE_CHUNK_DELAY_MS;
    this.deliveryVerifyMs =
      options.deliveryVerifyMs !== undefined
        ? Math.max(0, Math.floor(options.deliveryVerifyMs))
        : DEFAULT_DELIVERY_VERIFY_MS;
    this.inlineAutomatedMaxBytes =
      options.inlineAutomatedMaxBytes !== undefined
        ? Math.max(0, Math.floor(options.inlineAutomatedMaxBytes))
        : DEFAULT_INLINE_AUTOMATED_MAX_BYTES;
    this.inlineAutomatedMaxLines =
      options.inlineAutomatedMaxLines !== undefined
        ? Math.max(0, Math.floor(options.inlineAutomatedMaxLines))
        : DEFAULT_INLINE_AUTOMATED_MAX_LINES;
    this.resolvePaneDisplayFacts = options.resolvePaneDisplayFacts;
    this.callbacks = options.callbacks ?? {};

    const shim = ensureCliShim(this.dataDir, options.cliEntryPath);
    this.cliShim = shim;
    this.cliBinDir = shim.binDir;

    const gitShim = ensureGitShim(this.dataDir, {
      platform: this.platform,
      ...options.gitShimOptions,
    });
    this.realGitPath = gitShim.realGitPath;
    this.windowsNativeGitExePath = gitShim.windowsExePath;
    this.windowsNativeGitExeError = gitShim.windowsExeError;

    const gitHooks = ensureGitPrePushHook(this.dataDir);
    this.gitHooksDir = gitHooks.hooksDir;

    this.managedShellInit = ensureManagedShellInit(this.dataDir);
    this.shortTmpDirManager =
      options.shortTmpDirManager ??
      new ShortTmpDirManager({
        ...(options.shortTmpBaseDir ? { baseDir: options.shortTmpBaseDir } : {}),
        platform: this.platform,
      });

    const stallInterval = options.stallCheckIntervalMs ?? DEFAULT_STALL_CHECK_INTERVAL_MS;
    this.stallWatchdogTimer = setInterval(() => this.checkStalledPanes(), stallInterval);
    this.stallWatchdogTimer.unref();
  }

  setDaemonUrl(url: string): void {
    this.daemonUrl = url;
  }

  getDaemonUrl(): string {
    return this.daemonUrl;
  }

  getCliBinDir(): string {
    return this.cliBinDir;
  }

  getCliShim(): EnsureCliShimResult {
    return this.cliShim;
  }

  getRealGitPath(): string | undefined {
    return this.realGitPath;
  }

  getGitHooksDir(): string {
    return this.gitHooksDir;
  }

  getManagedShellInit(): EnsureManagedShellInitResult {
    return this.managedShellInit;
  }

  getShortTmpDirManager(): ShortTmpDirManager {
    return this.shortTmpDirManager;
  }

  /**
   * Builds a controlled subprocess environment for daemon-initiated hooks such as
   * `worktreeSetupCommand`, applying the workspace's short `TMPDIR` and `git push`
   * PATH/config guardrails consistently with managed PTY panes.
   */
  buildControlledCommandEnv(
    workspace: WorkspaceConfig,
    opts: { cwd: string; taskId?: string },
  ): Record<string, string> {
    const blockGitPush = workspace.blockGitPush !== false;
    this.assertGitPushGuardReady(blockGitPush);
    const shortTmpDirEnabled = workspace.shortTmpDirEnabled !== false;
    const shortTmpDir =
      shortTmpDirEnabled && opts.taskId
        ? this.shortTmpDirManager.ensureTaskTmpDir(workspace.id, opts.taskId)
        : undefined;

    const scopedEnv: Record<string, string | undefined> = {
      [HOOK_ENV_VARS.DAEMON_URL]: this.daemonUrl,
      TWENTYFOUR_API_URL: this.daemonUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: workspace.id,
      [HOOK_ENV_VARS.WORKTREE_PATH]: opts.cwd,
      [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: blockGitPush ? '1' : '0',
      [HOOK_ENV_VARS.BLOCK_PUSH]: blockGitPush ? '1' : '0',
      ...(this.realGitPath ? { [HOOK_ENV_VARS.REAL_GIT]: this.realGitPath } : {}),
      ...(opts.taskId ? { [HOOK_ENV_VARS.TASK_ID]: opts.taskId } : {}),
      ...(shortTmpDir
        ? {
            TMPDIR: shortTmpDir,
            ...(this.platform === 'win32' ? { TEMP: shortTmpDir, TMP: shortTmpDir } : {}),
          }
        : {}),
    };

    const merged = mergeEnvWithPrependedPath(
      process.env,
      [scopedEnv],
      this.cliBinDir,
      this.platform,
    );
    const cleaned = stripManaged24hoursGitConfigEnv(merged, this.gitHooksDir, this.platform);
    let withGitGuard = cleaned;
    if (blockGitPush) {
      const pushUrlKeys = new Set<string>(
        queryRepoRemotePushUrlKeys(this.realGitPath, opts.cwd, cleaned),
      );
      if (workspace.repoPath && resolve(workspace.repoPath) !== resolve(opts.cwd)) {
        for (const key of queryRepoRemotePushUrlKeys(
          this.realGitPath,
          workspace.repoPath,
          cleaned,
        )) {
          pushUrlKeys.add(key);
        }
      }
      withGitGuard = injectGitPushBlockedConfigEnv(
        cleaned,
        this.platform,
        Array.from(pushUrlKeys),
      );
    }
    return injectManagedShellEnv(withGitGuard, this.managedShellInit, this.cliBinDir, this.platform);
  }

  getActivePaneCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.ptyProcess && session.state.status !== 'exited') {
        count += 1;
      }
    }
    return count;
  }

  getPaneStartSeq(): number {
    return this.paneStartSeq;
  }

  getPaneHookToken(paneId: string): string | undefined {
    return this.sessions.get(paneId)?.hookToken;
  }

  isBracketedPasteEnabled(paneId: string): boolean {
    return this.sessions.get(paneId)?.bracketedPaste.isEnabled() ?? false;
  }

  verifyHookToken(paneId: string, providedToken: string | undefined): boolean;
  verifyHookToken(
    workspaceId: string,
    paneId: string,
    providedToken: string | undefined,
  ): boolean;
  verifyHookToken(
    first: string,
    second: string | undefined,
    third?: string | undefined,
  ): boolean {
    let workspaceId: string | undefined;
    let paneId: string;
    let providedToken: string | undefined;

    if (arguments.length >= 3) {
      workspaceId = first;
      paneId = second ?? '';
      providedToken = third;
    } else {
      paneId = first;
      providedToken = second;
    }

    if (!paneId || !providedToken) return false;
    const session = this.sessions.get(paneId);
    if (!session) return false;
    if (workspaceId !== undefined && session.workspaceId !== workspaceId) return false;
    const expected = session.hookToken;
    if (!expected) return false;
    const a = Buffer.from(providedToken, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  private resolveStablePaneBaseCwd(
    pane: PaneConfig,
    options?: {
      workspace?: Pick<WorkspaceConfig, 'repoPath' | 'worktreeBaseDir'>;
      fallbackRepoPath?: string;
      requireExists?: boolean;
    },
  ): string {
    const override = pane.cwd?.trim();
    const needsWorkspaceForOverride = Boolean(override && !usesWorktreeProcessCwd(pane));
    const ws =
      options?.workspace ??
      (needsWorkspaceForOverride ? this.store.getWorkspace(pane.workspaceId) : undefined);
    const repoFallback =
      options?.fallbackRepoPath ??
      ws?.repoPath ??
      this.store.getWorkspaceScalars(pane.workspaceId)?.repoPath ??
      '';
    const allowOverride =
      Boolean(override) &&
      (usesWorktreeProcessCwd(pane) || !isEphemeralTaskWorktreePath(ws, override!));

    if (options?.requireExists) {
      if (allowOverride && override && existsSync(override)) {
        return resolve(override);
      }
      const fallback = repoFallback || process.cwd();
      return resolve(existsSync(fallback) ? fallback : process.cwd());
    }

    if (allowOverride && override) {
      return override;
    }
    return repoFallback;
  }

  private getOrCreateSession(pane: PaneConfig): PaneSession {
    let session = this.sessions.get(pane.id);
    if (!session) {
      const savedSize = this.store.getPaneDimensions(pane.id);
      session = {
        paneId: pane.id,
        workspaceId: pane.workspaceId,
        state: {
          paneId: pane.id,
          workspaceId: pane.workspaceId,
          name: pane.name,
          role: pane.role,
          adapterId: pane.adapterId,
          status: 'exited',
          statusSource: 'manual',
          cwd: '',
          worktreePath: null,
          sessionId: pane.sessionId,
          cols: savedSize?.cols ?? DEFAULT_PTY_COLS,
          rows: savedSize?.rows ?? DEFAULT_PTY_ROWS,
          restartCount: 0,
          stalled: false,
          needsRestart: false,
        },
        scrollback: new ScrollbackBuffer(),
        savedSize,
        oscParser: new OscStreamParser(),
        queryParser: new TerminalQueryParser(),
        pendingProtocolReplies: [],
        bracketedPaste: new BracketedPasteTracker(),
        eraseSavedLinesFilter: new EraseSavedLinesFilter(),
        hookToken: randomToken(24),
        seq: 0,
        manualStop: false,
        hasLaunchedBefore: false,
        worktreePath: null,
        lastExplicitStatusAtMs: 0,
        explicitActivitySeq: 0,
        lastPromptSubmitAtMs: 0,
        lastResizeAtMs: 0,
        lastResizeAfterSubmit: false,
        lastDraftStatusBroadcastAt: 0,
        recentCleanText: '',
        trustPromptAlerted: false,
        pendingDeliveries: new Set(),
        submitQueue: new Set(),
        stoppedQueue: [],
      };
      this.sessions.set(pane.id, session);
    } else {
      session.state.name = pane.name;
      session.state.role = pane.role;
      session.state.adapterId = pane.adapterId;
      session.state.sessionId = pane.sessionId;
      session.state.needsRestart = this.computeSessionNeedsRestart(session, pane);
    }
    if (!session.ptyProcess && (!session.worktreePath || !usesWorktreeProcessCwd(pane))) {
      session.state.cwd = this.resolveStablePaneBaseCwd(pane);
    }
    return session;
  }

  private computeSessionNeedsRestart(session: PaneSession, pane: PaneConfig): boolean {
    if (!session.ptyProcess || session.state.status === 'exited' || !session.launchedConfigSignature) {
      return false;
    }
    return computePaneStartupConfigSignature(pane) !== session.launchedConfigSignature;
  }

  /**
   * Recomputes derived runtime state (including `needsRestart`) after `PATCH /panes/:paneId`
   * and broadcasts `pty:status` when the running pane's effective state changed.
   */
  syncPaneConfig(pane: PaneConfig): PaneRuntimeState {
    const session = this.sessions.get(pane.id);
    if (!session) {
      return this.getPaneState(pane);
    }
    const prevNeedsRestart = Boolean(session.state.needsRestart);
    const prevName = session.state.name;
    const prevRole = session.state.role;
    const prevAdapterId = session.state.adapterId;
    const prevCwd = session.state.cwd;

    session.state.name = pane.name;
    session.state.role = pane.role;
    session.state.adapterId = pane.adapterId;
    session.state.sessionId = pane.sessionId;
    if (!session.ptyProcess && (!session.worktreePath || !usesWorktreeProcessCwd(pane))) {
      session.state.cwd = this.resolveStablePaneBaseCwd(pane);
    }
    session.state.needsRestart = this.computeSessionNeedsRestart(session, pane);

    if (
      session.state.needsRestart !== prevNeedsRestart ||
      session.state.name !== prevName ||
      session.state.role !== prevRole ||
      session.state.adapterId !== prevAdapterId ||
      session.state.cwd !== prevCwd
    ) {
      this.emitStatus(session);
    }
    return { ...session.state };
  }

  getPaneState(pane: PaneConfig): PaneRuntimeState {
    const session = this.getOrCreateSession(pane);
    return { ...session.state };
  }

  listWorkspacePaneStates(
    workspaceId: string,
    preloadedPanes?: PaneConfig[],
    preloadedRepoPath?: string,
  ): PaneRuntimeState[] {
    const panes = preloadedPanes ?? this.store.listPanes(workspaceId);
    if (panes.length === 0) return [];
    const needsFullWorkspace = panes.some(
      (pane) => Boolean(pane.cwd?.trim()) && !usesWorktreeProcessCwd(pane),
    );
    const workspace = needsFullWorkspace ? this.store.getWorkspace(workspaceId) : undefined;
    const fallbackRepoPath =
      preloadedRepoPath ??
      workspace?.repoPath ??
      this.store.getWorkspaceScalars(workspaceId)?.repoPath ??
      '';
    return panes.map((pane) => {
      const stableBaseCwd = this.resolveStablePaneBaseCwd(pane, {
        workspace,
        fallbackRepoPath,
      });
      const existing = this.sessions.get(pane.id);
      if (existing) {
        existing.state.name = pane.name;
        existing.state.role = pane.role;
        existing.state.adapterId = pane.adapterId;
        existing.state.sessionId = pane.sessionId;
        existing.state.needsRestart = this.computeSessionNeedsRestart(existing, pane);
        if (!existing.ptyProcess && (!existing.worktreePath || !usesWorktreeProcessCwd(pane))) {
          existing.state.cwd = stableBaseCwd;
        }
        return { ...existing.state };
      }
      const savedSize = this.store.getPaneDimensions(pane.id);
      return {
        paneId: pane.id,
        workspaceId: pane.workspaceId,
        name: pane.name,
        role: pane.role,
        adapterId: pane.adapterId,
        status: 'exited',
        statusSource: 'manual',
        cwd: stableBaseCwd,
        worktreePath: null,
        sessionId: pane.sessionId,
        cols: savedSize?.cols ?? DEFAULT_PTY_COLS,
        rows: savedSize?.rows ?? DEFAULT_PTY_ROWS,
        restartCount: 0,
        stalled: false,
        needsRestart: false,
      };
    });
  }

  /** Returns true only when this pane currently has an attached, live PTY process. */
  isPaneRunning(paneId: string): boolean {
    const session = this.sessions.get(paneId);
    return Boolean(session && session.ptyProcess && session.state.status !== 'exited');
  }

  /** Returns true when this pane has any queued/deferred automated deliveries or an in-flight chunked write, submit timer, or aborted-input cleanup. */
  hasPendingAutomatedDeliveries(paneId: string): boolean {
    const session = this.sessions.get(paneId);
    if (!session) return false;
    return (
      session.pendingDeliveries.size > 0 ||
      session.submitQueue.size > 0 ||
      session.stoppedQueue.length > 0 ||
      this.isAutomatedDeliveryInFlight(session)
    );
  }

  /** Returns epoch ms when a live pane most recently entered `idle` or `done` status. */
  getPaneIdleSinceMs(paneId: string): number | undefined {
    const session = this.sessions.get(paneId);
    if (!session || !session.ptyProcess) return undefined;
    if (session.state.status !== 'idle' && session.state.status !== 'done') return undefined;
    return session.idleSinceMs;
  }

  /**
   * Returns pane scrollback tail. Strips ANSI control sequences by default (`lines`, `cleanLines`);
   * includes raw ANSI lines and `raw` string when `options.raw` is true.
   */
  getPaneBuffer(
    paneId: string,
    lines?: number,
    options: { raw?: boolean } = {},
  ): PaneBufferResponse {
    const session = this.sessions.get(paneId);
    if (!session) {
      return options.raw
        ? { paneId, lines: [], cleanLines: [], raw: '' }
        : { paneId, lines: [], cleanLines: [] };
    }
    const tail = session.scrollback.getTail(lines, { includeRaw: options.raw === true });
    if (options.raw) {
      return {
        paneId,
        lines: tail.lines,
        cleanLines: tail.cleanLines,
        raw: tail.raw,
      };
    }
    return {
      paneId,
      lines: tail.cleanLines,
      cleanLines: tail.cleanLines,
    };
  }

  /**
   * Reads pane output using the server-side headless terminal mirror when active (`unwrapped`,
   * `recent`, or `visible`), falling back smoothly to `ScrollbackBuffer` (`mode: 'raw'`) when
   * raw output is requested, the pane is stopped, or the mirror is unavailable/timed out.
   */
  async readPaneBuffer(
    paneId: string,
    lines?: number,
    options: { mode?: PaneBufferReadMode; raw?: boolean } = {},
  ): Promise<PaneBufferResponse> {
    if (options.raw === true || options.mode === 'raw') {
      return {
        ...this.getPaneBuffer(paneId, lines, { raw: true }),
        mode: 'raw',
      };
    }

    const requestedMode: MirrorBufferReadMode = options.mode ?? 'unwrapped';
    const session = this.sessions.get(paneId);
    const activeMirror =
      session && session.ptyProcess && session.state.status !== 'exited'
        ? session.mirror
        : undefined;

    if (activeMirror && session) {
      const mirrorLines = await activeMirror.readLines(session.seq, {
        mode: requestedMode,
        lines,
      });
      if (mirrorLines !== null) {
        return {
          paneId,
          mode: requestedMode,
          lines: mirrorLines,
          cleanLines: mirrorLines,
        };
      }
    }

    if (!session) {
      return { paneId, mode: 'raw', lines: [], cleanLines: [] };
    }
    const tail = session.scrollback.getTail(lines, { omitEmptyTrailingPartial: true, includeRaw: false });
    return {
      paneId,
      mode: 'raw',
      lines: tail.cleanLines,
      cleanLines: tail.cleanLines,
    };
  }

  /** Raw PTY stream retained for scrollback consumers and snapshot fallback. */
  getPaneRawScrollback(paneId: string): string {
    return this.sessions.get(paneId)?.scrollback.getRaw() ?? '';
  }

  getPaneSnapshot(paneId: string): Promise<PaneSnapshot | null> {
    const session = this.sessions.get(paneId);
    if (!session?.mirror) return Promise.resolve(null);
    return session.mirror.snapshot(session.seq);
  }

  private disposeMirror(session: PaneSession): void {
    const mirror = session.mirror;
    session.mirror = undefined;
    mirror?.dispose();
  }

  /**
   * Associates (or clears) the active task & worktree context for a pane and broadcasts `pty:status`.
   */
  setActiveTask(
    paneId: string,
    taskId: string | undefined,
    context?: { worktreePath?: string; branchName?: string },
  ): PaneRuntimeState | undefined {
    const pane = this.store.getPane(paneId);
    if (!pane) return undefined;
    const session = this.getOrCreateSession(pane);

    const nextWorktree =
      taskId && context?.worktreePath ? resolve(context.worktreePath) : null;
    const nextBranch = taskId ? context?.branchName : undefined;
    const changed =
      session.state.activeTaskId !== taskId ||
      session.worktreePath !== nextWorktree ||
      session.state.worktreePath !== nextWorktree ||
      session.activeBranchName !== nextBranch;

    session.state.activeTaskId = taskId;
    session.worktreePath = nextWorktree;
    session.state.worktreePath = nextWorktree;
    session.activeBranchName = nextBranch;

    if (changed) {
      this.emitStatus(session);
    }
    return { ...session.state };
  }

  /**
   * Clears `activeTaskId` and worktree bindings on every pane in `workspaceId` referencing `taskId`.
   */
  clearActiveTaskForTaskId(workspaceId: string, taskId: string): void {
    for (const session of this.sessions.values()) {
      if (session.workspaceId === workspaceId && session.state.activeTaskId === taskId) {
        session.state.activeTaskId = undefined;
        const stillRunningInWorktree =
          Boolean(session.ptyProcess && session.state.status !== 'exited') &&
          Boolean(session.worktreePath) &&
          isPathInsideOrEqual(session.state.cwd, realpathOrResolve(session.worktreePath!));
        if (!stillRunningInWorktree) {
          session.worktreePath = null;
          session.state.worktreePath = null;
        }
        session.activeBranchName = undefined;
        this.emitStatus(session);
      }
    }
  }

  /**
   * Aligns a pane's worktree context to `worktreePath`:
   * - Always tracks `session.worktreePath` & `session.state.worktreePath` & `session.activeBranchName`.
   * - For persistent Coding Agent CLI panes (`adapterId !== 'shell'`), updates metadata only and keeps
   *   process `cwd` anchored to the stable trusted repo/pane directory so ephemeral task worktrees never
   *   trigger repeated folder-trust prompts or merge-cleanup process stops.
   * - For `shell` panes: if stopped, updates `session.state.cwd` so next `startPane` launches directly
   *   inside `worktreePath`; if running interactively (and Draft Shield / blocked guard are inactive),
   *   cleanly relocates via `cd`.
   * - Returns false while the destination is reserved for removal.
   */
  alignPaneWorktree(paneId: string, worktreePath: string, branchName?: string): boolean {
    const pane = this.store.getPane(paneId);
    if (!pane) return false;
    const resolvedWt = resolve(worktreePath);
    if (this.findReservedWorktree(resolvedWt) !== undefined) return false;
    const session = this.getOrCreateSession(pane);

    const wtChanged =
      session.worktreePath !== resolvedWt || session.state.worktreePath !== resolvedWt;
    session.worktreePath = resolvedWt;
    session.state.worktreePath = resolvedWt;
    if (branchName !== undefined) {
      session.activeBranchName = branchName;
    }

    if (!existsSync(resolvedWt)) {
      if (wtChanged) this.emitStatus(session);
      return false;
    }

    if (!usesWorktreeProcessCwd(pane)) {
      let cwdChanged = false;
      if (!session.ptyProcess || session.state.status === 'exited') {
        const stableCwd = this.resolveStablePaneBaseCwd(pane);
        if (stableCwd && session.state.cwd !== stableCwd) {
          session.state.cwd = stableCwd;
          cwdChanged = true;
        }
      }
      if (wtChanged || cwdChanged) {
        this.emitStatus(session);
      }
      return true;
    }

    const currentCwd = resolve(session.state.cwd);
    if (currentCwd === resolvedWt) {
      if (wtChanged) this.emitStatus(session);
      return true;
    }

    // Stopped shell pane: update cwd immediately so startPane launches in the worktree
    if (!session.ptyProcess || session.state.status === 'exited') {
      session.state.cwd = resolvedWt;
      this.emitStatus(session);
      return true;
    }

    // Running interactive shell pane: relocate cwd cleanly if human-typing shield isn't active and pane isn't blocked
    if (pane.adapterId === 'shell' && (!pane.command || pane.command.trim().length === 0)) {
      const ws = this.store.getWorkspace(session.workspaceId);
      const draftWaitMs = ws?.draftWaitMs ?? 15_000;
      if (
        !isDraftShieldActive(session.state.lastHumanInputAt, draftWaitMs) &&
        !isPaneBlockedForAutomatedDelivery(session.state.status)
      ) {
        const cdCmd =
          process.platform === 'win32'
            ? `cd /d "${resolvedWt}"\r`
            : `cd '${escapePosixSingleQuotes(resolvedWt)}'\r`;
        try {
          session.ptyProcess.write(cdCmd);
          session.state.cwd = resolvedWt;
          this.emitStatus(session);
          return true;
        } catch {
          if (wtChanged) this.emitStatus(session);
          return false;
        }
      }
    }

    if (wtChanged) this.emitStatus(session);
    return false;
  }

  /** Finds a worktree that a live PTY or its subprocess could be occupying, across all workspaces. */
  async findOccupiedWorktree(worktreePaths: readonly string[], startedAfter?: number): Promise<string | undefined> {
    if (worktreePaths.length === 0) return undefined;
    const paths = worktreePaths.map(realpathOrResolve);
    let canProbe = supportsLiveProcessTreeProbe(process.platform);
    const sampled = new Map<NodePty.IPty, ProcessTreeCwds>();
    for (;;) {
      const pending = new Map<NodePty.IPty, number>();
      for (const { ptyProcess, state, lastLaunch } of this.sessions.values()) {
        if (!ptyProcess) continue;
        // node-pty can return before the child has changed to its launch cwd.
        if (startedAfter !== undefined && lastLaunch && lastLaunch.seq > startedAfter) {
          const launchCwd = realpathOrResolve(lastLaunch.cwd);
          const occupied = paths.find((path) => isCanonicalPathInsideOrEqual(launchCwd, path));
          if (occupied !== undefined) return occupied;
        }
        if (!canProbe) return paths[0];
        const sample = sampled.get(ptyProcess);
        if (!sample) {
          const { pid } = state;
          if (!pid || pid < 0 || !Number.isSafeInteger(pid)) return paths[0];
          pending.set(ptyProcess, pid);
          continue;
        }
        const occupied = paths.find((path) => sample.cwds.some((cwd) => isPathInsideOrEqual(cwd, path)));
        if (occupied) return occupied;
        if (sample.incomplete) return paths[0];
      }
      if (pending.size === 0) return undefined;

      // Revisit the live sessions after sampling in case a PTY started or restarted meanwhile.
      const children = await readProcessChildren();
      if (!children) {
        canProbe = false;
        continue;
      }
      await Promise.all(Array.from(pending, async ([ptyProcess, pid]) => {
        sampled.set(ptyProcess, await readProcessTreeCwds(pid, children));
      }));
    }
  }

  /** Reserves paths until cleanup ends. Call `beginRemoval` immediately before invoking the removal subprocess. */
  async withWorktreeRemovalLock(
    paths: readonly string[],
    verify: () => Promise<boolean>,
    remove: (beginRemoval: () => boolean) => Promise<void>,
  ): Promise<void> {
    if (paths.length === 0) return;
    const lock = { paths: paths.map(realpathOrResolve), removing: false };
    for (const reserved of this.worktreeRemovalLocks) {
      const overlaps = lock.paths.some((candidate) =>
        reserved.paths.some((path) =>
          isCanonicalPathInsideOrEqual(candidate, path) || isCanonicalPathInsideOrEqual(path, candidate),
        ),
      );
      if (overlaps) return;
    }

    this.worktreeRemovalLocks.add(lock);
    const startSeq = this.paneStartSeq;
    try {
      if (!(await verify()) || this.paneStartSeq !== startSeq) return;
      const occupied = await this.findOccupiedWorktree(lock.paths);
      if (occupied !== undefined || this.paneStartSeq !== startSeq) return;
      await remove(() => {
        if (this.paneStartSeq !== startSeq || !this.worktreeRemovalLocks.has(lock)) return false;
        lock.removing = true;
        return true;
      });
    } finally {
      this.worktreeRemovalLocks.delete(lock);
    }
  }

  private findReservedWorktree(cwd: string, removingOnly = false): string | undefined {
    if (this.worktreeRemovalLocks.size === 0) return undefined;
    const canonicalCwd = realpathOrResolve(cwd);
    for (const lock of this.worktreeRemovalLocks) {
      if (removingOnly && !lock.removing) continue;
      const path = lock.paths.find((path) => isCanonicalPathInsideOrEqual(canonicalCwd, path));
      if (path !== undefined) return path;
    }
    return undefined;
  }

  private assertStartCwdAvailable(cwd: string): void {
    const path = this.findReservedWorktree(cwd, true);
    if (path !== undefined) {
      throw new DaemonHttpError(
        409,
        'WORKTREE_REMOVAL_IN_PROGRESS',
        `The worktree at ${path} is being removed. Retry after cleanup completes or choose another working directory.`,
      );
    }
  }

  /**
   * Prepares sessions for `git worktree remove`. Check the PTY process cwd on Linux and
   * macOS, falling back to the cached cwd when unavailable. A busy or draft-protected
   * running occupant defers cleanup for all sessions.
   * Once safe, stop running cwd occupants and relocate them to the repository root.
   * For panes with an external cwd that reference this worktree, clear only the worktree
   * and branch bindings and broadcast their status.
   * `relocatedPaneIds` contains only panes whose cwd was inside the worktree.
   */
  async releaseWorktreeSessions(
    workspaceId: string,
    worktreePath: string,
    repoPath: string,
  ): Promise<WorktreeCleanupCheckResult> {
    const resolvedWt = realpathOrResolve(worktreePath);
    const resolvedRepo = resolve(repoPath);
    const liveCwds = new Map<NodePty.IPty, string | undefined>();
    const descendantCwds = new Map<NodePty.IPty, readonly string[]>();
    const canProbeTree = supportsLiveProcessTreeProbe(process.platform);
    // A PTY may start or restart while another cwd probe is pending. Sample each new
    // process before classification, and never reuse a previous process's cwd for it.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const pendingProbes: Array<{ proc: NodePty.IPty; pid: number }> = [];
      for (const session of this.sessions.values()) {
        if (session.workspaceId !== workspaceId) continue;
        const proc = session.ptyProcess;
        const { pid, status } = session.state;
        if (!proc || status === 'exited' || !pid || pid < 0 || !Number.isSafeInteger(pid) || liveCwds.has(proc)) continue;
        pendingProbes.push({ proc, pid });
      }
      if (pendingProbes.length === 0) break;
      const children = canProbeTree ? await readProcessChildren() : undefined;
      await Promise.all(
        pendingProbes.map(async ({ proc, pid }) => {
          const rootCwd = await readProcessCwd(pid);
          liveCwds.set(proc, rootCwd);
          if (children) {
            descendantCwds.set(proc, await readDescendantProcessCwds(pid, children));
          }
        }),
      );
    }

    const cwdOccupying: PaneSession[] = [];
    const descendantOccupying: PaneSession[] = [];
    const metadataOnly: PaneSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.workspaceId !== workspaceId) continue;
      const isRunning = Boolean(session.ptyProcess && session.state.status !== 'exited');
      const liveCwd = isRunning ? liveCwds.get(session.ptyProcess!) : undefined;
      if (isPathInsideOrEqual(liveCwd ?? session.state.cwd, resolvedWt)) {
        cwdOccupying.push(session);
      } else {
        const childCwds = isRunning ? descendantCwds.get(session.ptyProcess!) : undefined;
        if (childCwds?.some((cwd) => isPathInsideOrEqual(cwd, resolvedWt))) {
          descendantOccupying.push(session);
        } else if (
          (session.worktreePath && isPathInsideOrEqual(session.worktreePath, resolvedWt)) ||
          (session.state.worktreePath &&
            session.state.worktreePath !== session.worktreePath &&
            isPathInsideOrEqual(session.state.worktreePath, resolvedWt))
        ) {
          metadataOnly.push(session);
        }
      }
    }

    // Check all running cwd occupants and active child subprocess occupants before changing any session.
    const draftWaitMs = this.store.getWorkspace(workspaceId)?.draftWaitMs ?? 15_000;
    const nowMs = Date.now();
    const blockedReasons: string[] = [];
    for (const session of descendantOccupying) {
      blockedReasons.push(
        `pane "${session.state.name}" (${session.paneId}: child subprocess occupies worktree)`,
      );
    }
    for (const session of cwdOccupying) {
      const isRunning = Boolean(session.ptyProcess && session.state.status !== 'exited');
      if (!isRunning) continue;

      const draftProtectedMs =
        typeof session.state.draftProtectedUntil === 'string'
          ? Date.parse(session.state.draftProtectedUntil)
          : Number.NaN;
      const draftShieldActive =
        isDraftShieldActive(session.state.lastHumanInputAt, draftWaitMs, nowMs) ||
        (draftWaitMs > 0 && !Number.isNaN(draftProtectedMs) && draftProtectedMs > nowMs);
      const isSafeIdleStatus =
        session.state.status === 'idle' ||
        session.state.status === 'done' ||
        session.state.status === 'exited';

      if (!isSafeIdleStatus || draftShieldActive) {
        const reasons = [
          !isSafeIdleStatus ? `status=${session.state.status}` : null,
          draftShieldActive ? 'draft shield active' : null,
        ]
          .filter(Boolean)
          .join(', ');
        blockedReasons.push(`pane "${session.state.name}" (${session.paneId}: ${reasons})`);
      }
    }

    if (blockedReasons.length > 0) {
      return {
        safeToRemove: false,
        warning: `Worktree "${resolvedWt}" cleanup deferred because active or draft-protected session(s) occupy it: ${blockedReasons.join('; ')}.`,
      };
    }

    const relocatedPaneIds: string[] = [];
    let stoppedAnyProcess = false;

    for (const session of cwdOccupying) {
      if (session.ptyProcess && session.state.status !== 'exited') {
        stoppedAnyProcess = true;
        this.stopPane(workspaceId, session.paneId);
      }

      session.worktreePath = null;
      session.state.worktreePath = null;
      session.activeBranchName = undefined;
      session.state.cwd = resolvedRepo;
      session.state.activeTaskId = undefined;
      this.emitStatus(session);
      relocatedPaneIds.push(session.paneId);
    }

    for (const session of metadataOnly) {
      session.worktreePath = null;
      session.state.worktreePath = null;
      session.activeBranchName = undefined;
      this.emitStatus(session);
    }

    if (stoppedAnyProcess) {
      // Allow OS/ConPTY a short beat to release directory handles before `git worktree remove`
      await new Promise((r) => setTimeout(r, 60));
    }

    return {
      safeToRemove: true,
      relocatedPaneIds,
    };
  }

  private emitStatus(session: PaneSession): void {
    session.state.worktreePath = session.worktreePath ?? null;
    this.callbacks.onStatus?.({
      workspaceId: session.workspaceId,
      paneId: session.paneId,
      state: { ...session.state },
      ts: new Date().toISOString(),
    });
  }

  private updateStatus(
    session: PaneSession,
    status: PaneStatus,
    source: StatusSignalSource,
    detail?: string,
  ): void {
    const prevStatus = session.state.status;
    const changed =
      prevStatus !== status ||
      session.state.statusSource !== source ||
      (detail !== undefined && session.state.statusDetail !== detail) ||
      session.state.stalled;

    session.state.status = status;
    session.state.statusSource = source;
    if (detail !== undefined) {
      session.state.statusDetail = detail;
    }
    if (status === 'idle' || status === 'done') {
      if (prevStatus !== status || session.idleSinceMs === undefined) {
        session.idleSinceMs = Date.now();
      }
    } else {
      session.idleSinceMs = undefined;
    }
    if (status !== 'working') {
      session.state.stalled = false;
      if (session.silenceTimer) {
        clearTimeout(session.silenceTimer);
        session.silenceTimer = undefined;
      }
    }
    if (source === 'hook' || source === 'osc' || source === 'manual') {
      session.lastExplicitStatusAtMs = Date.now();
      if (status !== 'waiting_input') {
        session.trustPromptAlerted = false;
        session.recentCleanText = '';
      }
    }
    if ((source === 'hook' || source === 'osc') && (status === 'working' || status === 'done')) {
      session.explicitActivitySeq += 1;
    }

    if (
      status === 'working' ||
      status === 'waiting_input' ||
      status === 'blocked' ||
      status === 'exited' ||
      ((source === 'hook' || source === 'osc') && status === 'done')
    ) {
      this.clearDeliveryVerification(session);
    }

    const clearedCleanup = status === 'working' ? this.clearActiveInputCleanup(session) : false;

    if (status === 'exited') {
      this.cancelPendingDeliveries(session, 'Pane exited before delivery');
    }

    if (changed) {
      this.emitStatus(session);
    }

    if (isPaneBlockedForAutomatedDelivery(status)) {
      this.failBlockedPendingDeliveries(session);
    } else if (status === 'idle' || status === 'done' || clearedCleanup) {
      if (clearedCleanup) {
        this.flushPendingProtocolReplies(session);
      }
      this.drainPendingDeliveries(session);
    }
  }

  /**
   * Resolves the executable and CLI arguments for a pane across all 7 agent adapters + `shell`.
   *
   * Key invariants:
   * - Custom `pane.command` NEVER bypasses `readOnlyArgs`, `model`, `systemPrompt`, resume/isolation
   *   flags, or session-scoped hooks for non-shell adapters.
   * - Per-pane session isolation prevents duplicate CLIs in the same working directory from
   *   hijacking each other's sessions on restart (`session_dir` for `omp`/`pi`, `explicit_uuid`
   *   for `claude`/`gemini`, `log_capture` for `agy`, `captured_id` + sibling guard for `codex`/`opencode`).
   * - `codex` places `resume <id>` / `resume --last` FIRST (`resumePlacement === 'subcommand'`)
   *   before flags & `pane.args`.
   * - `claude` attaches session-scoped `--settings <dataDir>/hooks/claude-<paneId>.json`; `agy`
   *   has `supportsScopedSettingsHooks: false` so it is never broken by an unknown `hooks` key.
   */
  resolveSpawnSpecForPane(
    pane: PaneConfig,
    options: ResolveSpawnSpecOptions = {},
  ): ResolvedPaneSpawnSpec {
    const preset = getAdapterPreset(pane.adapterId);
    const hasCustomCommand = Boolean(pane.command && pane.command.trim().length > 0);
    const isShellAdapter = !preset || preset.command === 'auto' || pane.adapterId === 'shell';

    if (isShellAdapter) {
      if (hasCustomCommand) {
        const cmd = this.scanner.resolveCommand(pane.command!.trim()) ?? pane.command!.trim();
        return {
          command: cmd,
          args: pane.args ? [...pane.args] : [],
        };
      }
      const shellSpec = resolvePlatformShell(process.platform, process.env);
      const resolvedShell = this.scanner.resolveCommand(shellSpec.command) ?? shellSpec.command;
      return {
        command: resolvedShell,
        args: pane.args && pane.args.length > 0 ? [...pane.args] : [...shellSpec.args],
      };
    }

    const commandName = hasCustomCommand ? pane.command!.trim() : preset.command;
    const resolvedCmd = this.scanner.resolveCommand(commandName) ?? commandName;
    const args: string[] = [];

    const shouldResume = Boolean(options.resume) && pane.persistent;
    const hasSiblingInSameCwd = Boolean(options.hasSiblingInSameCwd);
    const subcommandResumeArgs: string[] = [];
    const flagResumeArgs: string[] = [];
    const isolationArgs: string[] = [];
    let sessionDir: string | undefined;
    let logFilePath: string | undefined;
    let sessionId: string | undefined;

    switch (preset.sessionIsolationMode) {
      case 'session_dir': {
        if (pane.persistent && preset.sessionDirFlag) {
          sessionDir = resolvePaneSessionDir(this.dataDir, pane.id);
          mkdirSync(sessionDir, { recursive: true });
          isolationArgs.push(preset.sessionDirFlag, sessionDir);
          const hasFiles = options.sessionDirHasFiles ?? hasSavedSessionFiles(sessionDir);
          if (shouldResume && hasFiles && preset.resumeArgs?.length) {
            flagResumeArgs.push(...preset.resumeArgs);
          }
        }
        break;
      }
      case 'log_capture': {
        if (pane.persistent && preset.logFileFlag) {
          logFilePath = resolvePaneLogFilePath(this.dataDir, pane.adapterId, pane.id);
          mkdirSync(dirname(logFilePath), { recursive: true });
          isolationArgs.push(preset.logFileFlag, logFilePath);
        }
        if (shouldResume) {
          if (pane.sessionId && preset.resumeByIdFlag) {
            sessionId = pane.sessionId;
            flagResumeArgs.push(preset.resumeByIdFlag, pane.sessionId);
          } else if (!hasSiblingInSameCwd && preset.resumeArgs?.length) {
            flagResumeArgs.push(...preset.resumeArgs);
          }
        }
        break;
      }
      case 'explicit_uuid': {
        if (pane.persistent && pane.sessionId) {
          sessionId = pane.sessionId;
          const existsOnDisk =
            options.persistedSessionExists ??
            hasExplicitUuidSessionOnDisk(pane.adapterId, pane.sessionId);
          if (shouldResume && existsOnDisk && preset.resumeByIdFlag) {
            flagResumeArgs.push(preset.resumeByIdFlag, pane.sessionId);
          } else if (preset.sessionIdFlag) {
            isolationArgs.push(preset.sessionIdFlag, pane.sessionId);
          }
        } else if (shouldResume && !hasSiblingInSameCwd && preset.resumeArgs?.length) {
          flagResumeArgs.push(...preset.resumeArgs);
        }
        break;
      }
      case 'captured_id': {
        if (shouldResume) {
          if (pane.sessionId) {
            sessionId = pane.sessionId;
            if (preset.resumePlacement === 'subcommand') {
              subcommandResumeArgs.push('resume', pane.sessionId);
            } else if (preset.resumeByIdFlag) {
              flagResumeArgs.push(preset.resumeByIdFlag, pane.sessionId);
            }
          } else if (!hasSiblingInSameCwd && preset.resumeArgs?.length) {
            if (preset.resumePlacement === 'subcommand') {
              subcommandResumeArgs.push(...preset.resumeArgs);
            } else {
              flagResumeArgs.push(...preset.resumeArgs);
            }
          }
        }
        break;
      }
      default: {
        if (shouldResume && preset.resumeArgs?.length) {
          if (preset.resumePlacement === 'subcommand') {
            subcommandResumeArgs.push(...preset.resumeArgs);
          } else {
            flagResumeArgs.push(...preset.resumeArgs);
          }
        }
        break;
      }
    }

    // 1. Subcommand-style resume (e.g. `codex resume <id>` or `codex resume --last`) MUST come first
    if (subcommandResumeArgs.length > 0) {
      args.push(...subcommandResumeArgs);
    }

    // 2. Adapter default args
    if (preset.defaultArgs.length > 0) {
      args.push(...preset.defaultArgs);
    }

    // 3. Regular flag-style resume (`--continue`, `--conversation <id>`, `--resume <id>`, `-s <id>`, `-c`)
    if (flagResumeArgs.length > 0) {
      args.push(...flagResumeArgs);
    }

    // 4. Per-pane session isolation args (`--session-dir`, `--log-file`, `--session-id`)
    if (isolationArgs.length > 0) {
      args.push(...isolationArgs);
    }

    // 5. Read-only / sandbox enforcement (NEVER bypassed by custom pane.command)
    //    Explicit autonomous auto-approval is strictly mutually exclusive with read-only scope.
    if (pane.permissionScope === 'read-only') {
      if (preset.readOnlyArgs?.length) {
        args.push(...preset.readOnlyArgs);
      }
    } else if (pane.autoApprove === true && preset.autoApproveArgs?.length) {
      args.push(...preset.autoApproveArgs);
    }

    // 6. Model override
    if (pane.model && pane.model.trim().length > 0 && preset.modelFlag) {
      args.push(preset.modelFlag, pane.model.trim());
    }

    // 7. System prompt (`flag`, `codex_config`, or `rule_dir`) — dynamic inheritance + language directive
    let promptRuleDir: string | undefined;
    if (pane.adapterId !== 'shell') {
      const workspace = this.store.getWorkspace(pane.workspaceId);
      const effectivePrompt = composePaneSystemPrompt({
        customSystemPrompt: pane.systemPrompt,
        role: pane.role,
        paneId: pane.id,
        paneName: pane.name,
        peerPanes: workspace?.panes,
        agentLanguage: workspace?.agentLanguage,
      });
      if (effectivePrompt && effectivePrompt.trim().length > 0) {
        const promptText = effectivePrompt.trim();
        if (preset.systemPromptMode === 'codex_config') {
          const configKey = preset.systemPromptConfigKey || 'developer_instructions';
          args.push('-c', `${configKey}=${JSON.stringify(promptText)}`);
        } else if (preset.systemPromptMode === 'rule_dir' && preset.systemPromptFlag) {
          promptRuleDir = ensurePanePromptRuleDir(this.dataDir, pane.id, promptText);
          args.push(preset.systemPromptFlag, promptRuleDir);
        } else if (
          (preset.systemPromptMode === 'flag' || preset.systemPromptMode === undefined) &&
          preset.systemPromptFlag
        ) {
          args.push(preset.systemPromptFlag, promptText);
        }
      }
    }

    // 8. Zero-pollution session-scoped auto-hooks via `--settings` (only for verified adapters)
    let settingsPath: string | undefined;
    if (
      preset.supportsScopedSettingsHooks === true &&
      preset.scopedHooksFormat === 'claude' &&
      preset.settingsFlag
    ) {
      settingsPath = ensureClaudeScopedHookSettings(this.dataDir, pane.id);
      args.push(preset.settingsFlag, settingsPath);
    }

    // 9. User-supplied extra args last
    if (pane.args && pane.args.length > 0) {
      args.push(...pane.args);
    }

    return {
      command: resolvedCmd,
      args,
      settingsPath,
      ...(promptRuleDir ? { promptRuleDir } : {}),
      ...(sessionDir ? { sessionDir } : {}),
      ...(logFilePath ? { logFilePath } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
  }

  private resolveEffectiveStartCwd(
    pane: PaneConfig,
    session: PaneSession,
    purpose: 'start' | 'restartCheck' | 'environment' = 'environment',
  ): string {
    const ws = this.store.getWorkspace(pane.workspaceId);

    // Persistent Coding Agent CLI panes (`adapterId !== 'shell'`) ALWAYS launch in the stable
    // trusted `pane.cwd || workspace.repoPath` rather than ephemeral `.24hours/worktrees/...`
    // directories, while still syncing task worktree/branch metadata & env context.
    if (!usesWorktreeProcessCwd(pane)) {
      const resolvedCwd = this.resolveStablePaneBaseCwd(pane, {
        workspace: ws,
        requireExists: true,
      });
      if (purpose !== 'environment') this.assertStartCwdAvailable(resolvedCwd);

      let task: Task | undefined;
      let resolvedWorktree =
        session.worktreePath && existsSync(session.worktreePath)
          ? resolve(session.worktreePath)
          : undefined;

      if (!resolvedWorktree && session.state.activeTaskId) {
        const activeTask = this.store.getTaskInWorkspace(pane.workspaceId, session.state.activeTaskId);
        if (
          activeTask?.worktreePath &&
          existsSync(activeTask.worktreePath) &&
          this.findReservedWorktree(activeTask.worktreePath) === undefined
        ) {
          task = activeTask;
          resolvedWorktree = resolve(activeTask.worktreePath);
        }
      }

      if (!resolvedWorktree && pane.role === 'dev' && ws?.worktreeEnabled) {
        const tasks = this.store.listTasks(pane.workspaceId);
        task =
          tasks.find(
            (t) =>
              t.assignedPaneId === pane.id &&
              t.worktreePath &&
              existsSync(t.worktreePath) &&
              this.findReservedWorktree(t.worktreePath) === undefined,
          ) ??
          tasks.find(
            (t) =>
              t.status === 'active' &&
              t.worktreePath &&
              existsSync(t.worktreePath) &&
              this.findReservedWorktree(t.worktreePath) === undefined,
          );
        if (task?.worktreePath) {
          resolvedWorktree = resolve(task.worktreePath);
        }
      }

      if (purpose !== 'restartCheck') {
        if (task && resolvedWorktree) {
          session.state.activeTaskId = task.id;
          session.worktreePath = resolvedWorktree;
          session.state.worktreePath = resolvedWorktree;
          session.activeBranchName = task.branchName;
        } else if (session.worktreePath && !existsSync(session.worktreePath)) {
          session.worktreePath = null;
          session.state.worktreePath = null;
          session.activeBranchName = undefined;
        }
      }

      return resolvedCwd;
    }

    // 1. Explicit pane cwd override (`shell` panes)
    const override = pane.cwd?.trim();
    let cwd = override && existsSync(override) ? override : undefined;
    let task: Task | undefined;

    // 2. Explicit worktree attached to session
    if (!cwd && session.worktreePath && existsSync(session.worktreePath)) {
      cwd = session.worktreePath;
    }

    // 3. Active task worktree for Dev panes (or any pane with an activeTaskId)
    if (!cwd && session.state.activeTaskId) {
      const activeTask = this.store.getTaskInWorkspace(pane.workspaceId, session.state.activeTaskId);
      if (activeTask?.worktreePath && existsSync(activeTask.worktreePath)) {
        task = activeTask;
        cwd = activeTask.worktreePath;
      }
    }

    if (!cwd && pane.role === 'dev' && ws?.worktreeEnabled) {
      const tasks = this.store.listTasks(pane.workspaceId);
      task = tasks.find((t) => t.assignedPaneId === pane.id && t.worktreePath && existsSync(t.worktreePath)) ??
        tasks.find((t) => t.status === 'active' && t.worktreePath && existsSync(t.worktreePath));
      cwd = task?.worktreePath;
    }

    // 4. Workspace repoPath fallback
    if (!cwd) {
      const fallback = ws?.repoPath || process.cwd();
      cwd = existsSync(fallback) ? fallback : process.cwd();
    }

    const resolvedCwd = resolve(cwd);
    if (purpose !== 'environment') this.assertStartCwdAvailable(resolvedCwd);
    if (task && purpose !== 'restartCheck') {
      session.state.activeTaskId = task.id;
      session.worktreePath = resolvedCwd;
      session.state.worktreePath = resolvedCwd;
      session.activeBranchName = task.branchName;
    }
    return resolvedCwd;
  }

  buildPaneEnvForTest(pane: PaneConfig, cwd?: string): Record<string, string> {
    const session = this.getOrCreateSession(pane);
    const effectiveCwd = cwd ?? this.resolveEffectiveStartCwd(pane, session);
    return this.buildPaneEnv(pane, session, effectiveCwd);
  }

  private assertGitPushGuardReady(blockGitPush: boolean): void {
    if (this.platform === 'win32' && blockGitPush && !this.windowsNativeGitExePath) {
      throw new DaemonHttpError(
        500,
        'GIT_PUSH_GUARD_UNAVAILABLE',
        `Cannot start managed pane with blockGitPush enabled on Windows because the native git.exe guardrail launcher is unavailable (${this.windowsNativeGitExeError ?? 'csc_not_found'}). Ensure .NET Framework csc.exe is available or disable blockGitPush in Workspace Policy & Merge settings.`,
      );
    }
  }

  private buildPaneEnv(
    pane: PaneConfig,
    session: PaneSession,
    cwd: string,
  ): Record<string, string> {
    return this.buildPaneEnvWithMeta(pane, session, cwd).env;
  }

  private buildPaneEnvWithMeta(
    pane: PaneConfig,
    session: PaneSession,
    cwd: string,
  ): { env: Record<string, string>; shortTmpDir?: string } {
    const preset = getAdapterPreset(pane.adapterId);
    const workspace = this.store.getWorkspace(pane.workspaceId);
    const blockGitPush = workspace?.blockGitPush !== false;
    this.assertGitPushGuardReady(blockGitPush);
    const shortTmpDirEnabled = workspace?.shortTmpDirEnabled !== false;
    const shortTmpDir = shortTmpDirEnabled
      ? session.state.activeTaskId
        ? this.shortTmpDirManager.ensureTaskTmpDir(pane.workspaceId, session.state.activeTaskId)
        : this.shortTmpDirManager.ensurePaneTmpDir(pane.workspaceId, pane.id)
      : undefined;
    const scopedEnv: Record<string, string | undefined> = {
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      [HOOK_ENV_VARS.DAEMON_URL]: this.daemonUrl,
      TWENTYFOUR_API_URL: this.daemonUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: pane.workspaceId,
      [HOOK_ENV_VARS.PANE_ID]: pane.id,
      [HOOK_ENV_VARS.PANE_ROLE]: pane.role,
      [HOOK_ENV_VARS.HOOK_TOKEN]: session.hookToken,
      [HOOK_ENV_VARS.WORKTREE_PATH]: session.worktreePath ?? cwd,
      [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: blockGitPush ? '1' : '0',
      [HOOK_ENV_VARS.BLOCK_PUSH]: blockGitPush ? '1' : '0',
      ...(this.realGitPath ? { [HOOK_ENV_VARS.REAL_GIT]: this.realGitPath } : {}),
      [HOOK_ENV_VARS.PERMISSION_SCOPE]: pane.permissionScope,
      [HOOK_ENV_VARS.ADAPTER_ID]: pane.adapterId,
      ...(session.state.activeTaskId ? { [HOOK_ENV_VARS.TASK_ID]: session.state.activeTaskId } : {}),
      ...(session.activeBranchName ? { [HOOK_ENV_VARS.BRANCH_NAME]: session.activeBranchName } : {}),
      ...(this.authToken ? { [HOOK_ENV_VARS.AUTH_TOKEN]: this.authToken } : {}),
      ...(shortTmpDir
        ? {
            TMPDIR: shortTmpDir,
            ...(this.platform === 'win32' ? { TEMP: shortTmpDir, TMP: shortTmpDir } : {}),
          }
        : {}),
    };

    const sanitizedPaneEnv = pane.env
      ? Object.fromEntries(
          Object.entries(pane.env).filter(([k]) => {
            const normalized = this.platform === 'win32' ? k.toUpperCase() : k;
            return !PROTECTED_RUNTIME_ENV_KEYS.has(normalized);
          }),
        )
      : undefined;

    const merged = mergeEnvWithPrependedPath(
      process.env,
      [preset?.env, sanitizedPaneEnv, scopedEnv],
      this.cliBinDir,
      this.platform,
    );
    const cleaned = stripManaged24hoursGitConfigEnv(merged, this.gitHooksDir, this.platform);
    let withGitGuard = cleaned;
    if (blockGitPush) {
      const pushUrlKeys = new Set<string>(
        queryRepoRemotePushUrlKeys(this.realGitPath, cwd, cleaned),
      );
      if (workspace?.repoPath && resolve(workspace.repoPath) !== resolve(cwd)) {
        for (const key of queryRepoRemotePushUrlKeys(
          this.realGitPath,
          workspace.repoPath,
          cleaned,
        )) {
          pushUrlKeys.add(key);
        }
      }
      withGitGuard = injectGitPushBlockedConfigEnv(
        cleaned,
        this.platform,
        Array.from(pushUrlKeys),
      );
    }
    return {
      env: injectManagedShellEnv(withGitGuard, this.managedShellInit, this.cliBinDir, this.platform),
      shortTmpDir,
    };
  }

  private releaseSessionShortTmpDir(session: PaneSession): void {
    if (session.activeShortTmpDir && session.activeShortTmpLeaseId) {
      const dir = session.activeShortTmpDir;
      const leaseId = session.activeShortTmpLeaseId;
      session.activeShortTmpDir = undefined;
      session.activeShortTmpLeaseId = undefined;
      this.shortTmpDirManager.releaseDir(dir, leaseId);
    }
  }

  private hasSiblingPaneInSameCwd(pane: PaneConfig, resolvedCwd: string): boolean {
    const ws = this.store.getWorkspace(pane.workspaceId);
    const defaultCwd = ws?.repoPath ? resolve(ws.repoPath) : resolve(process.cwd());
    const target = resolve(resolvedCwd);
    const peers = this.store.listPanes(pane.workspaceId);

    for (const peer of peers) {
      if (peer.id === pane.id) continue;
      if (peer.adapterId !== pane.adapterId) continue;

      const peerSession = this.sessions.get(peer.id);
      let peerCwd = defaultCwd;
      const peerOverride = peer.cwd?.trim();
      if (
        peerOverride &&
        (usesWorktreeProcessCwd(peer) || !isEphemeralTaskWorktreePath(ws, peerOverride))
      ) {
        peerCwd = resolve(peerOverride);
      } else if (usesWorktreeProcessCwd(peer) && peerSession?.worktreePath) {
        peerCwd = resolve(peerSession.worktreePath);
      } else if (
        peerSession?.state.cwd &&
        (usesWorktreeProcessCwd(peer) || !isEphemeralTaskWorktreePath(ws, peerSession.state.cwd))
      ) {
        peerCwd = resolve(peerSession.state.cwd);
      }

      if (peerCwd === target) {
        return true;
      }
    }
    return false;
  }

  private hasPersistedPaneSession(pane: PaneConfig): boolean {
    if (!pane.persistent) return false;
    const preset = getAdapterPreset(pane.adapterId);
    if (!preset) return false;

    switch (preset.sessionIsolationMode) {
      case 'session_dir':
        return hasSavedSessionFiles(resolvePaneSessionDir(this.dataDir, pane.id));
      case 'explicit_uuid':
        return Boolean(
          pane.sessionId && hasExplicitUuidSessionOnDisk(pane.adapterId, pane.sessionId),
        );
      case 'log_capture':
      case 'captured_id':
        return Boolean(pane.sessionId);
      default:
        return false;
    }
  }

  private clearSessionCaptureTimer(session: PaneSession): void {
    if (session.sessionCaptureTimer) {
      clearInterval(session.sessionCaptureTimer);
      session.sessionCaptureTimer = undefined;
    }
  }

  private persistCapturedSessionId(session: PaneSession, capturedId: string | undefined): void {
    if (!capturedId || capturedId === session.state.sessionId) return;
    const updated = this.store.setPaneSessionId(session.paneId, capturedId);
    if (updated) {
      session.state.sessionId = updated.sessionId;
      this.emitStatus(session);
    }
  }

  private capturePaneSessionFromLog(session: PaneSession): string | undefined {
    if (!session.logFilePath || !existsSync(session.logFilePath)) return undefined;
    const content = readLogFileTail(session.logFilePath);
    if (!content) return undefined;
    const capturedId = extractAgyConversationIdFromLog(content);
    if (capturedId) {
      this.persistCapturedSessionId(session, capturedId);
    }
    return capturedId;
  }

  private startSessionLogCapture(session: PaneSession): void {
    this.clearSessionCaptureTimer(session);
    if (!session.logFilePath) return;
    session.sessionCaptureTimer = setInterval(() => {
      if (this.stopped || !session.ptyProcess || session.state.status === 'exited') {
        this.clearSessionCaptureTimer(session);
        return;
      }
      const captured = this.capturePaneSessionFromLog(session);
      if (captured) {
        this.clearSessionCaptureTimer(session);
      }
    }, SESSION_LOG_CAPTURE_INTERVAL_MS);
    session.sessionCaptureTimer.unref();
  }

  /**
   * Removes on-disk per-pane session storage & capture logs (used when deleting a pane
   * or switching a pane to a different CLI adapter). Never called on normal daemon shutdown.
   */
  purgePaneSessionFiles(paneId: string): void {
    const safePaneId = sanitizePathSegment(paneId);
    const sessionsRoot = join(resolve(this.dataDir), 'sessions');
    try {
      rmSync(resolvePaneSessionDir(this.dataDir, paneId), { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
    if (existsSync(sessionsRoot)) {
      try {
        const suffix = `-${safePaneId}.log`;
        for (const entry of readdirSync(sessionsRoot)) {
          if (entry.endsWith(suffix)) {
            rmSync(join(sessionsRoot, entry), { force: true });
          }
        }
      } catch {
        // ignore cleanup errors
      }
    }
  }

  startPane(
    workspaceId: string,
    paneId: string,
    options: { resume?: boolean } = {},
  ): PaneRuntimeState {
    if (this.stopped) throw new Error('PTY manager stopped');
    let pane = this.store.getPaneInWorkspace(workspaceId, paneId);
    if (!pane || this.sessions.get(paneId)?.removing) {
      throw new Error(`Pane ${paneId} not found in workspace ${workspaceId}`);
    }

    const preset = getAdapterPreset(pane.adapterId);
    if (preset?.sessionIsolationMode === 'explicit_uuid' && pane.persistent && !pane.sessionId) {
      const generatedId = randomUUID();
      pane = this.store.setPaneSessionId(pane.id, generatedId) ?? {
        ...pane,
        sessionId: generatedId,
      };
    }

    const session = this.getOrCreateSession(pane);
    if (session.ptyProcess && session.state.status !== 'exited') {
      return { ...session.state };
    }

    const cwd = this.resolveEffectiveStartCwd(pane, session, 'start');

    if (session.restartTimer) {
      clearTimeout(session.restartTimer);
      session.restartTimer = undefined;
    }
    this.clearSessionCaptureTimer(session);

    const hasSiblingInSameCwd = this.hasSiblingPaneInSameCwd(pane, cwd);
    const hasPersisted = this.hasPersistedPaneSession(pane);
    const shouldResume = options.resume ?? (session.hasLaunchedBefore || hasPersisted);
    const spawnSpec = this.resolveSpawnSpecForPane(
      pane,
      hasSiblingInSameCwd ? { resume: shouldResume, hasSiblingInSameCwd: true } : { resume: shouldResume },
    );

    if (spawnSpec.logFilePath) {
      try {
        mkdirSync(dirname(spawnSpec.logFilePath), { recursive: true });
        writeFileSync(spawnSpec.logFilePath, '', 'utf8');
      } catch {
        // ignore pre-spawn log reset errors
      }
      session.logFilePath = spawnSpec.logFilePath;
    } else {
      session.logFilePath = undefined;
    }

    const { env: baseEnv, shortTmpDir } = this.buildPaneEnvWithMeta(pane, session, cwd);
    const shellWired = applyManagedShellInit(
      spawnSpec.command,
      spawnSpec.args,
      baseEnv,
      this.managedShellInit,
      this.cliBinDir,
      this.platform,
    );
    const env = shellWired.env;
    const spawnTarget = resolvePtySpawnCommand(
      shellWired.command,
      shellWired.args,
      process.platform,
      env,
    );

    session.manualStop = false;
    this.clearActiveInputCleanup(session);
    session.oscParser.reset();
    session.queryParser.reset();
    session.pendingProtocolReplies.length = 0;
    session.bracketedPaste.reset();
    session.eraseSavedLinesFilter.reset();
    session.recentCleanText = '';
    session.trustPromptAlerted = false;
    session.lastPromptSubmitAtMs = 0;
    session.lastResizeAtMs = 0;
    session.lastResizeAfterSubmit = false;

    const launchSeq = ++this.paneStartSeq;
    // Runtime dimensions preserve the last accepted grid, including narrow resizes.
    const { cols, rows } = session.state;
    const mirror = new TerminalMirror(session.paneId, cols, rows, session.seq);
    let proc: NodePty.IPty;
    try {
      ensureDarwinSpawnHelperExecutableOnce();
      proc = pty.spawn(spawnTarget.file, spawnTarget.args, { name: 'xterm-256color', cols, rows, cwd, env });
    } catch (error) {
      mirror.dispose();
      throw error;
    }
    this.disposeMirror(session);
    session.mirror = mirror;

    this.releaseSessionShortTmpDir(session);
    const shortTmpLeaseId = shortTmpDir ? `${pane.id}:${launchSeq}` : undefined;
    if (shortTmpDir && shortTmpLeaseId) {
      this.shortTmpDirManager.acquireDir(shortTmpDir, shortTmpLeaseId);
      session.activeShortTmpDir = shortTmpDir;
      session.activeShortTmpLeaseId = shortTmpLeaseId;
    }

    session.hasLaunchedBefore = true;
    session.lastLaunch = { seq: launchSeq, cwd };
    session.launchedConfigSignature = computePaneStartupConfigSignature(pane);

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    session.ptyProcess = proc;
    session.idleSinceMs = nowMs;
    session.state = {
      ...session.state,
      name: pane.name,
      role: pane.role,
      adapterId: pane.adapterId,
      status: 'idle',
      statusSource: 'manual',
      pid: proc.pid,
      cwd,
      worktreePath: session.worktreePath ?? null,
      sessionId: pane.sessionId,
      startedAt: now,
      exitedAt: undefined,
      exitCode: undefined,
      stalled: false,
      needsRestart: false,
      statusDetail: undefined,
    };

    this.emitStatus(session);

    if (session.logFilePath) {
      this.startSessionLogCapture(session);
    }

    proc.onData((chunk) => {
      if (session.ptyProcess !== proc) return;
      this.handlePtyOutput(session, chunk);
    });

    proc.onExit(({ exitCode }) => {
      if (shortTmpDir && shortTmpLeaseId) {
        if (session.activeShortTmpLeaseId === shortTmpLeaseId) {
          session.activeShortTmpDir = undefined;
          session.activeShortTmpLeaseId = undefined;
        }
        this.shortTmpDirManager.releaseDir(shortTmpDir, shortTmpLeaseId);
      }
      if (session.ptyProcess !== proc) return;
      this.handlePtyExit(session, exitCode);
    });

    // If messages were queued while the pane was stopped, flush once ready (fallback 250ms)
    if (session.stoppedQueue.length > 0) {
      this.scheduleStoppedQueueFlush(session, 250);
    }

    return { ...session.state };
  }

  private scheduleStoppedQueueFlush(session: PaneSession, delayMs: number): void {
    if (session.stoppedQueue.length === 0) return;
    if (session.stoppedQueueFlushTimer) {
      clearTimeout(session.stoppedQueueFlushTimer);
    }
    session.stoppedQueueFlushTimer = setTimeout(() => {
      session.stoppedQueueFlushTimer = undefined;
      this.flushStoppedQueue(session);
    }, delayMs);
    session.stoppedQueueFlushTimer.unref();
  }

  private flushStoppedQueue(session: PaneSession): void {
    if (!session.ptyProcess || session.state.status === 'exited') return;
    if (session.stoppedQueue.length === 0) return;

    this.failBlockedPendingDeliveries(session, { drainAfter: false });
    if (session.stoppedQueue.length === 0) {
      this.drainPendingDeliveries(session);
      return;
    }

    const queued = new Set(session.stoppedQueue);
    for (const pending of session.submitQueue) {
      queued.add(pending);
    }
    session.submitQueue = queued;
    session.stoppedQueue.length = 0;
    this.drainPendingDeliveries(session);
  }

  private handlePtyOutput(session: PaneSession, rawChunk: string): void {
    if (!rawChunk.length) return;
    const chunk = session.eraseSavedLinesFilter.filter(rawChunk);
    if (!chunk.length) return;
    this.processFilteredPtyOutput(session, chunk);
  }

  private processFilteredPtyOutput(session: PaneSession, chunk: string): void {
    const nowIso = new Date().toISOString();
    const seq = ++session.seq;
    session.scrollback.append(chunk);
    session.mirror?.write(chunk, seq);
    session.bracketedPaste.feed(chunk);
    this.respondToTerminalQueries(session, chunk);
    session.state.lastOutputAt = nowIso;
    if (session.state.stalled) {
      session.state.stalled = false;
      this.emitStatus(session);
    }

    // If messages were queued while stopped, flush shortly after first output shows readiness
    if (session.stoppedQueue.length > 0) {
      this.scheduleStoppedQueueFlush(session, 60);
    }

    this.callbacks.onData?.({
      workspaceId: session.workspaceId,
      paneId: session.paneId,
      data: chunk,
      seq,
      ts: nowIso,
    });

    const nowMs = Date.now();
    // Suppress transient SIGWINCH layout/font-zoom redraw flicker when no prompt was submitted after resize
    const resizedAfterLastPrompt =
      session.lastPromptSubmitAtMs < session.lastResizeAtMs ||
      (session.lastPromptSubmitAtMs === session.lastResizeAtMs && session.lastResizeAfterSubmit);
    const withinResizeGrace =
      session.lastResizeAtMs > 0 &&
      nowMs - session.lastResizeAtMs < this.resizeRedrawGraceMs &&
      resizedAfterLastPrompt;

    const oscSignals = session.oscParser.feed(chunk);
    if (oscSignals.length > 0) {
      const hasExplicitActivity = oscSignals.some(
        (sig) => sig.status === 'working' || sig.status === 'done',
      );
      if (hasExplicitActivity) {
        session.explicitActivitySeq += 1;
      }
      if (session.deliveryVerification) {
        const clearsViaSignal = oscSignals.some(
          (sig) =>
            sig.status === 'working' ||
            sig.status === 'done' ||
            sig.status === 'waiting_input' ||
            sig.status === 'blocked' ||
            sig.status === 'exited',
        );
        if (clearsViaSignal) {
          this.clearDeliveryVerification(session);
        } else if (!withinResizeGrace) {
          this.evaluateDeliveryVerificationChunk(session, session.deliveryVerification, chunk);
        }
      }
      const latest = oscSignals[oscSignals.length - 1];
      this.updateStatus(session, latest.status, 'osc', latest.detail);
      return;
    }

    // Activity/silence heuristic with strict Hook/OSC precedence:
    // 1. Strip full ANSI/OSC/DCS sequences and ignore blank/control-only redraws.
    const visible = stripAnsi(chunk).replace(CONTROL_CHARS_RE, '').trim();
    if (visible.length === 0) {
      if (
        session.deliveryVerification &&
        !withinResizeGrace &&
        HAS_CSI_CURSOR_RE.test(chunk) &&
        Buffer.byteLength(session.deliveryVerification.pendingChunkBuf + chunk, 'utf8') <=
          MAX_VERIFICATION_COALESCE_BYTES
      ) {
        session.deliveryVerification.pendingChunkBuf += chunk;
      }
      return;
    }

    let suppressedPasteEcho = false;
    if (session.activeWrite || session.activeSubmitPending || session.activeInputCleanup) {
      // Unconditionally suppress pty_activity idle->working flips while paste/settle/cleanup
      // is in flight before Enter; explicit OSC/hook and interactive trust prompt detection remain active.
      suppressedPasteEcho = true;
    } else if (session.deliveryVerification) {
      if (withinResizeGrace) {
        // Do not let SIGWINCH resize redraws clear delivery verification or flip pty_activity.
        suppressedPasteEcho = true;
      } else {
        const confirmed = this.evaluateDeliveryVerificationChunk(
          session,
          session.deliveryVerification,
          chunk,
        );
        if (!confirmed) {
          suppressedPasteEcho = true;
        }
      }
    }

    // Opportunistically capture printed session IDs for `captured_id` adapters (codex, opencode)
    if (!session.state.sessionId) {
      const adapterPreset = getAdapterPreset(session.state.adapterId);
      if (adapterPreset?.sessionIsolationMode === 'captured_id') {
        const captured = extractCapturedSessionIdFromOutput(session.state.adapterId, visible);
        if (captured) {
          this.persistCapturedSessionId(session, captured);
        }
      }
    }

    const isExplicitSignal =
      session.state.statusSource === 'hook' || session.state.statusSource === 'osc';
    const isProtectedWaitingSource =
      session.state.status === 'waiting_input' && session.state.statusSource !== 'pty_activity';

    // Maintain bounded line-preserving clean text for cross-chunk interactive prompt detection
    const cleanPromptChunk = extractCleanPromptChunk(chunk);
    if (cleanPromptChunk) {
      session.recentCleanText = appendRecentPromptText(session.recentCleanText, cleanPromptChunk);
    }

    if (!isExplicitSignal && !isProtectedWaitingSource) {
      const trustPromptDetail = detectInteractivePromptWaiting(session.recentCleanText);
      if (trustPromptDetail) {
        if (session.state.status === 'idle' || session.state.status === 'working') {
          this.updateStatus(session, 'waiting_input', 'pty_activity', trustPromptDetail);
          if (!session.trustPromptAlerted) {
            session.trustPromptAlerted = true;
            const pane = this.store.getPane(session.paneId);
            this.callbacks.onPermissionRequest?.({
              workspaceId: session.workspaceId,
              paneId: session.paneId,
              paneName: pane?.name ?? session.state.name,
              detail: trustPromptDetail,
            });
          }
        }
        return;
      }

      if (
        session.state.status === 'waiting_input' &&
        session.state.statusSource === 'pty_activity'
      ) {
        // Hold steady across benign TUI footer/border/modal redraws and resizes,
        // but self-heal when an idle input bar or substantive continuation output arrives.
        const recovery = classifyPtyWaitingRecovery(cleanPromptChunk);
        if (recovery === 'idle') {
          session.trustPromptAlerted = false;
          session.state.statusDetail = undefined;
          session.recentCleanText = '';
          this.updateStatus(session, 'idle', 'pty_activity');
          return;
        }
        if (recovery === 'working' && !suppressedPasteEcho && !withinResizeGrace) {
          session.trustPromptAlerted = false;
          session.state.statusDetail = undefined;
          session.recentCleanText = cleanPromptChunk;
          this.updateStatus(session, 'working', 'pty_activity');
          this.scheduleSilenceIdle(session);
          return;
        }
        return;
      }
    }

    if (isProtectedWaitingSource) {
      return;
    }

    if (suppressedPasteEcho || withinResizeGrace) {
      return;
    }
    this.promotePtyActivityWorkingIfEligible(session, nowMs);
  }

  private promotePtyActivityWorkingIfEligible(session: PaneSession, nowMs: number): void {
    const isExplicitSignal =
      session.state.statusSource === 'hook' || session.state.statusSource === 'osc';
    if (isExplicitSignal) {
      // Never let PTY activity clobber precise waiting_input / blocked / working hook/osc states
      if (
        session.state.status === 'waiting_input' ||
        session.state.status === 'blocked' ||
        session.state.status === 'working'
      ) {
        return;
      }

      // For hook/osc `idle` or `done`: protect against TUI clock ticks and redraws indefinitely
      // unless a prompt was explicitly submitted AFTER the explicit status signal.
      const hasPostSignalPrompt = session.lastPromptSubmitAtMs > session.lastExplicitStatusAtMs;
      const pastGrace = nowMs - session.lastExplicitStatusAtMs >= EXPLICIT_STATUS_GRACE_MS;
      if (!hasPostSignalPrompt || !pastGrace) {
        return;
      }
    } else if (nowMs - session.lastExplicitStatusAtMs < EXPLICIT_STATUS_GRACE_MS) {
      return;
    }

    const resizedAfterLastPrompt =
      session.lastResizeAtMs > session.lastPromptSubmitAtMs ||
      (session.lastPromptSubmitAtMs === session.lastResizeAtMs && session.lastResizeAfterSubmit);
    const withinResizeGrace =
      session.lastResizeAtMs > 0 &&
      nowMs - session.lastResizeAtMs < this.resizeRedrawGraceMs &&
      resizedAfterLastPrompt;
    if (withinResizeGrace) {
      return;
    }

    if (session.state.status === 'idle' || session.state.status === 'done') {
      this.updateStatus(session, 'working', 'pty_activity');
    }
    if (session.state.status === 'working' && session.state.statusSource === 'pty_activity') {
      this.scheduleSilenceIdle(session);
    }
  }

  private scheduleSilenceIdle(session: PaneSession): void {
    if (session.silenceTimer) {
      clearTimeout(session.silenceTimer);
    }
    session.silenceTimer = setTimeout(() => {
      session.silenceTimer = undefined;
      if (
        session.ptyProcess &&
        session.state.status === 'working' &&
        session.state.statusSource === 'pty_activity'
      ) {
        this.updateStatus(session, 'idle', 'pty_activity');
      }
    }, this.silenceIdleMs);
    session.silenceTimer.unref();
  }

  private handlePtyExit(session: PaneSession, exitCode: number): void {
    const trailingOutput = session.eraseSavedLinesFilter.flush();
    if (trailingOutput.length > 0) {
      this.processFilteredPtyOutput(session, trailingOutput);
    }
    this.capturePaneSessionFromLog(session);
    this.clearSessionCaptureTimer(session);
    if (session.silenceTimer) {
      clearTimeout(session.silenceTimer);
      session.silenceTimer = undefined;
    }
    if (session.draftShieldTimer) {
      clearTimeout(session.draftShieldTimer);
      session.draftShieldTimer = undefined;
    }
    if (session.stoppedQueueFlushTimer) {
      clearTimeout(session.stoppedQueueFlushTimer);
      session.stoppedQueueFlushTimer = undefined;
    }

    session.ptyProcess = undefined;
    session.launchedConfigSignature = undefined;
    session.idleSinceMs = undefined;
    this.flushPaneSize(session);
    session.mirror?.hibernate();
    session.bracketedPaste.reset();
    session.queryParser.reset();
    session.pendingProtocolReplies.length = 0;
    session.lastDraftStatusBroadcastAt = 0;
    session.recentCleanText = '';
    session.trustPromptAlerted = false;
    session.state.pid = undefined;
    session.state.draftProtectedUntil = undefined;
    session.state.exitedAt = new Date().toISOString();
    session.state.exitCode = exitCode;
    session.state.stalled = false;
    session.state.needsRestart = false;
    session.state.status = 'exited';
    session.state.statusSource = 'exit';

    this.cancelPendingDeliveries(session, 'Pane exited before delivery');
    this.emitStatus(session);

    if (session.ptyProcess || session.manualStop || this.stopped) {
      return;
    }

    const pane = this.store.getPane(session.paneId);
    if (!pane) return;

    const autoRestart = pane.autoRestart;
    this.callbacks.onUnexpectedExit?.({
      workspaceId: session.workspaceId,
      paneId: session.paneId,
      paneName: pane.name,
      exitCode,
      autoRestart,
      restartCount: session.state.restartCount,
    });

    if (autoRestart) {
      const backoffMs = Math.min(
        30_000,
        this.restartBackoffBaseMs * 2 ** Math.min(session.state.restartCount, 5),
      );
      session.state.restartCount += 1;
      session.restartTimer = setTimeout(() => {
        session.restartTimer = undefined;
        if (this.stopped || session.manualStop) return;
        const freshPane = this.store.getPaneInWorkspace(session.workspaceId, session.paneId);
        if (!freshPane) return;
        try {
          this.startPane(session.workspaceId, session.paneId, { resume: freshPane.persistent });
        } catch {
          // ignore restart errors; next exit/manual start can recover
        }
      }, backoffMs);
      session.restartTimer.unref();
    }
  }

  stopPane(workspaceId: string, paneId: string): PaneRuntimeState {
    const pane = this.store.getPaneInWorkspace(workspaceId, paneId);
    if (!pane) {
      throw new Error(`Pane ${paneId} not found in workspace ${workspaceId}`);
    }
    const session = this.getOrCreateSession(pane);
    session.manualStop = true;
    this.flushPaneSize(session);

    this.capturePaneSessionFromLog(session);
    this.clearSessionCaptureTimer(session);

    if (session.restartTimer) {
      clearTimeout(session.restartTimer);
      session.restartTimer = undefined;
    }
    if (session.silenceTimer) {
      clearTimeout(session.silenceTimer);
      session.silenceTimer = undefined;
    }
    if (session.draftShieldTimer) {
      clearTimeout(session.draftShieldTimer);
      session.draftShieldTimer = undefined;
    }
    session.lastDraftStatusBroadcastAt = 0;
    session.state.draftProtectedUntil = undefined;
    if (session.stoppedQueueFlushTimer) {
      clearTimeout(session.stoppedQueueFlushTimer);
      session.stoppedQueueFlushTimer = undefined;
    }

    const proc = session.ptyProcess;
    session.ptyProcess = undefined;
    session.launchedConfigSignature = undefined;
    session.idleSinceMs = undefined;
    session.bracketedPaste.reset();
    session.queryParser.reset();
    session.pendingProtocolReplies.length = 0;
    session.recentCleanText = '';
    session.trustPromptAlerted = false;
    if (proc) {
      try {
        proc.kill();
      } catch {
        // ignore if already exited
      }
    }

    // Final capture in case the CLI flushed session logs right as it exited
    this.capturePaneSessionFromLog(session);
    session.mirror?.hibernate();
    this.releaseSessionShortTmpDir(session);
    this.shortTmpDirManager.cleanupPaneTmpDir(workspaceId, paneId);

    session.state.pid = undefined;
    session.state.status = 'exited';
    session.state.statusSource = 'manual';
    session.state.exitedAt = new Date().toISOString();
    session.state.stalled = false;
    session.state.needsRestart = false;
    this.cancelPendingDeliveries(session, 'Pane stopped');
    this.emitStatus(session);

    return { ...session.state };
  }

  restartPane(workspaceId: string, paneId: string): PaneRuntimeState {
    const pane = this.store.getPaneInWorkspace(workspaceId, paneId);
    if (pane && this.worktreeRemovalLocks.size > 0) {
      // Keep the current process if its next launch would be blocked.
      const session = this.getOrCreateSession(pane);
      this.resolveEffectiveStartCwd(pane, session, 'restartCheck');
    }
    const hadLaunched = Boolean(this.sessions.get(paneId)?.hasLaunchedBefore);
    this.stopPane(workspaceId, paneId);
    const refreshedPane = this.store.getPaneInWorkspace(workspaceId, paneId) ?? pane;
    const hasPersisted = Boolean(refreshedPane && this.hasPersistedPaneSession(refreshedPane));
    const session = this.sessions.get(paneId);
    if (session) {
      session.state.restartCount += 1;
    }
    return this.startPane(workspaceId, paneId, {
      resume: Boolean((hadLaunched || hasPersisted) && (refreshedPane?.persistent ?? true)),
    });
  }

  removePaneSession(
    workspaceId: string,
    paneId: string,
    options: { purgeSessionData?: boolean } = {},
  ): void {
    const purgeSessionData = options.purgeSessionData ?? true;
    const session = this.sessions.get(paneId);
    if (session?.removing) return;
    if (session) {
      session.removing = true;
      session.manualStop = true;
      if (!purgeSessionData) {
        this.capturePaneSessionFromLog(session);
        this.flushPaneSize(session);
      }
      if (session.sizeSaveTimer) clearTimeout(session.sizeSaveTimer);
      this.disposeMirror(session);
      this.clearSessionCaptureTimer(session);
      if (session.restartTimer) clearTimeout(session.restartTimer);
      if (session.silenceTimer) clearTimeout(session.silenceTimer);
      if (session.draftShieldTimer) {
        clearTimeout(session.draftShieldTimer);
        session.draftShieldTimer = undefined;
      }
      if (session.stoppedQueueFlushTimer) {
        clearTimeout(session.stoppedQueueFlushTimer);
        session.stoppedQueueFlushTimer = undefined;
      }
      const proc = session.ptyProcess;
      session.ptyProcess = undefined;
      session.queryParser.reset();
      session.pendingProtocolReplies.length = 0;
      try {
        proc?.kill();
      } catch {
        // ignore
      }
      this.releaseSessionShortTmpDir(session);
      this.cancelPendingDeliveries(session, 'Pane deleted');
      this.cancelStoppedQueue(session, 'Pane deleted');
      this.sessions.delete(paneId);
    }

    // Clean up ephemeral scoped Claude hook settings if present
    const safePaneId = sanitizePathSegment(paneId);
    const settingsPath = join(resolve(this.dataDir), 'hooks', `claude-${safePaneId}.json`);
    try {
      rmSync(settingsPath, { force: true });
    } catch {
      // ignore cleanup errors
    }

    // Clean up ephemeral per-pane rule_dir prompt directory if present
    try {
      rmSync(resolvePanePromptRuleDir(this.dataDir, paneId), { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }

    if (purgeSessionData) {
      this.purgePaneSessionFiles(paneId);
    }
    this.shortTmpDirManager.cleanupPaneTmpDir(workspaceId, paneId);
  }

  stopWorkspacePanes(workspaceId: string): void {
    for (const session of [...this.sessions.values()]) {
      if (session.workspaceId === workspaceId) {
        const wasRunning = session.ptyProcess !== undefined && session.state.status !== 'exited';
        this.removePaneSession(workspaceId, session.paneId);
        if (wasRunning) {
          session.state.pid = undefined;
          session.state.status = 'exited';
          session.state.statusSource = 'manual';
          session.state.exitedAt = new Date().toISOString();
          session.state.stalled = false;
          session.state.draftProtectedUntil = undefined;
          this.emitStatus(session);
        }
      }
    }
    this.shortTmpDirManager.cleanupWorkspaceTmpDirs(workspaceId);
  }

  interruptPane(workspaceId: string, paneId: string): PaneRuntimeState {
    const pane = this.store.getPaneInWorkspace(workspaceId, paneId);
    if (!pane) {
      throw new Error(`Pane ${paneId} not found in workspace ${workspaceId}`);
    }
    const session = this.getOrCreateSession(pane);
    if (session.ptyProcess) {
      try {
        session.ptyProcess.write('\x03');
      } catch {
        // ignore closed PTY write races
      }
    }
    return { ...session.state };
  }

  resize(paneId: string, cols: number, rows: number): void {
    if (this.stopped || !isValidPtySize(cols, rows)) return;
    let session = this.sessions.get(paneId);
    if (!session) {
      // The first resize can arrive before the pane has been started or subscribed.
      const pane = this.store.getPane(paneId);
      if (!pane) return;
      session = this.getOrCreateSession(pane);
    }
    if (session.removing) return;
    const dimensionsChanged = session.state.cols !== cols || session.state.rows !== rows;
    if (dimensionsChanged) {
      try {
        session.ptyProcess?.resize(cols, rows);
      } catch {
        return;
      }
      session.state.cols = cols;
      session.state.rows = rows;
      session.lastResizeAtMs = Date.now();
      session.lastResizeAfterSubmit = true;

      session.mirror?.resize(cols, rows);
      this.emitStatus(session);
    }
    this.schedulePaneSizeSave(session, cols, rows);
  }

  private schedulePaneSizeSave(session: PaneSession, cols: number, rows: number): void {
    if (session.pendingSize?.cols === cols && session.pendingSize.rows === rows && session.sizeSaveTimer) return;
    if (session.sizeSaveTimer) clearTimeout(session.sizeSaveTimer);
    session.sizeSaveTimer = undefined;
    session.pendingSize = undefined;
    // A narrow live grid cancels an unsettled save. Only regular grids are persisted.
    if (cols < 10 || rows < 4) return;
    if (session.savedSize?.cols === cols && session.savedSize.rows === rows) return;

    session.pendingSize = { cols, rows };
    session.sizeSaveTimer = setTimeout(() => this.flushPaneSize(session), PANE_SIZE_SAVE_DELAY_MS);
    session.sizeSaveTimer.unref();
  }

  private flushPaneSize(session: PaneSession): void {
    if (session.sizeSaveTimer) clearTimeout(session.sizeSaveTimer);
    session.sizeSaveTimer = undefined;
    const size = session.pendingSize;
    if (!size) return;
    try {
      this.store.setPaneDimensions(session.paneId, size.cols, size.rows);
      session.savedSize = size;
      session.pendingSize = undefined;
    } catch (error) {
      console.warn(`[24hours-daemon] Failed to save dimensions for pane ${session.paneId}`, error);
    }
  }

  private respondToTerminalQueries(session: PaneSession, chunk: string): void {
    const queries = session.queryParser.feed(chunk);
    if (queries.length === 0) return;
    if (!session.ptyProcess || session.state.status === 'exited' || session.removing) return;
    const rawFacts = this.resolvePaneDisplayFacts?.(session.paneId);
    const facts = resolveEffectiveDisplayFacts(rawFacts);
    const reply = buildTerminalQueryReply(queries, facts, {
      cols: session.state.cols,
      rows: session.state.rows,
    });
    if (!reply) return;
    this.writeProtocolReply(session, reply);
  }

  /**
   * Writes a server-synthesized terminal protocol reply (OSC 10/11/12, CSI 14t/16t)
   * directly to the PTY without triggering `fromHuman`, Draft Shield, status flips,
   * or delivery verification interference. Defers cleanly while any phase of automated
   * delivery (`activeWrite`, `submitTimer`, `activeInputCleanup`) is in flight so replies
   * never corrupt pasted text, uncommitted command lines, or aborted-input cleanup.
   */
  private writeProtocolReply(session: PaneSession, reply: string): void {
    if (!reply || !session.ptyProcess || session.state.status === 'exited' || session.removing) {
      return;
    }
    if (this.isAutomatedDeliveryInFlight(session)) {
      if (session.pendingProtocolReplies.length < 32) {
        session.pendingProtocolReplies.push(reply);
      }
      return;
    }
    try {
      session.ptyProcess.write(reply);
    } catch {
      // ignore closed PTY write races
    }
  }

  private flushPendingProtocolReplies(session: PaneSession): void {
    if (
      this.isAutomatedDeliveryInFlight(session) ||
      session.pendingProtocolReplies.length === 0 ||
      !session.ptyProcess ||
      session.state.status === 'exited' ||
      session.removing
    ) {
      return;
    }
    const pending = session.pendingProtocolReplies.splice(0);
    const payload = pending.join('');
    if (!payload) return;
    try {
      session.ptyProcess.write(payload);
    } catch {
      // ignore closed PTY write races
    }
  }

  writeInput(paneId: string, data: string, fromHuman = true): boolean {
    const session = this.sessions.get(paneId);
    if (!session || !session.ptyProcess) return false;

    const isProtocolReply = isTerminalProtocolResponse(data);
    let needsPostWriteFlushAndDrain = false;
    if (!isProtocolReply) {
      if (data.includes('\r') || data.includes('\n')) {
        session.lastPromptSubmitAtMs = Date.now();
        session.lastResizeAfterSubmit = false;
        session.recentCleanText = '';
        if (
          session.state.status === 'waiting_input' &&
          session.state.statusSource === 'pty_activity'
        ) {
          session.trustPromptAlerted = false;
          session.state.statusDetail = undefined;
          this.updateStatus(session, 'working', 'pty_activity');
          this.scheduleSilenceIdle(session);
        }
      }

      if (fromHuman) {
        this.clearDeliveryVerification(session);
        const ws = this.store.getWorkspaceScalars(session.workspaceId);
        const draftWaitMs = ws?.draftWaitMs ?? 15_000;
        const nowMs = Date.now();
        const wasDraftActive =
          draftWaitMs > 0 &&
          (isDraftShieldActive(session.state.lastHumanInputAt, draftWaitMs, nowMs) ||
            (typeof session.state.draftProtectedUntil === 'string' &&
              Date.parse(session.state.draftProtectedUntil) > nowMs));

        session.state.lastHumanInputAt = new Date(nowMs).toISOString();

        if (draftWaitMs > 0) {
          needsPostWriteFlushAndDrain = this.abortInFlightDeliveryForDraftShield(session);
          session.state.draftProtectedUntil = new Date(nowMs + draftWaitMs).toISOString();

          const scheduleExpiry = (delayMs: number) => {
            if (session.draftShieldTimer) {
              clearTimeout(session.draftShieldTimer);
            }
            session.draftShieldTimer = setTimeout(() => {
              session.draftShieldTimer = undefined;
              if (this.stopped || !session.ptyProcess || session.state.status === 'exited') {
                return;
              }
              const currentWs = this.store.getWorkspaceScalars(session.workspaceId);
              const currentDraftWaitMs = currentWs?.draftWaitMs ?? draftWaitMs;
              const remainingMs = getDraftShieldRemainingMs(
                session.state.lastHumanInputAt,
                currentDraftWaitMs,
              );
              if (remainingMs > 0) {
                scheduleExpiry(remainingMs);
                return;
              }
              if (session.state.draftProtectedUntil !== undefined) {
                session.state.draftProtectedUntil = undefined;
                session.lastDraftStatusBroadcastAt = 0;
                this.emitStatus(session);
              }
            }, Math.max(1, delayMs));
            session.draftShieldTimer.unref();
          };

          scheduleExpiry(draftWaitMs);

          if (
            !wasDraftActive ||
            nowMs - session.lastDraftStatusBroadcastAt >= DRAFT_STATUS_THROTTLE_MS
          ) {
            session.lastDraftStatusBroadcastAt = nowMs;
            this.emitStatus(session);
          }
        } else {
          // Never send a delayed Ctrl+C over newly typed human input even if Draft Shield is disabled.
          needsPostWriteFlushAndDrain = this.clearActiveInputCleanup(session);
          if (session.draftShieldTimer) {
            clearTimeout(session.draftShieldTimer);
            session.draftShieldTimer = undefined;
          }
          if (session.state.draftProtectedUntil !== undefined) {
            session.state.draftProtectedUntil = undefined;
            session.lastDraftStatusBroadcastAt = 0;
            this.emitStatus(session);
          }
        }
      }
    }

    if (!session.ptyProcess) return false;
    try {
      session.ptyProcess.write(data);
    } catch {
      return false;
    }
    if (needsPostWriteFlushAndDrain) {
      this.flushPendingProtocolReplies(session);
      this.drainPendingDeliveries(session);
    }
    return true;
  }

  reportStatus(
    workspaceId: string,
    paneId: string,
    status: PaneStatus,
    source: StatusSignalSource = 'manual',
    detail?: string,
  ): PaneRuntimeState {
    const pane = this.store.getPaneInWorkspace(workspaceId, paneId);
    if (!pane) {
      throw new Error(`Pane ${paneId} not found in workspace ${workspaceId}`);
    }
    const session = this.getOrCreateSession(pane);
    this.updateStatus(session, status, source, detail);
    return { ...session.state };
  }

  handleHookEvent(payload: HookEventPayload): { ok: boolean; status?: PaneStatus } {
    const pane = this.store.getPaneInWorkspace(payload.workspaceId, payload.paneId);
    if (!pane) {
      return { ok: false };
    }
    const session = this.getOrCreateSession(pane);

    let mapped: PaneStatus | undefined;
    switch (payload.event) {
      case 'SessionStart':
      case 'Stop':
      case 'Interrupt':
        mapped = 'idle';
        break;
      case 'UserPromptSubmit':
      case 'PreToolUse':
      case 'PostToolUse':
        mapped = 'working';
        break;
      case 'PermissionRequest':
        mapped = 'waiting_input';
        break;
      case 'Error':
        mapped = 'blocked';
        break;
      default:
        mapped = normalizeStatusWord(payload.event);
        break;
    }

    if (payload.event === 'Stop') {
      session.explicitActivitySeq += 1;
      this.clearDeliveryVerification(session);
    }
    if (mapped) {
      this.updateStatus(session, mapped, 'hook', payload.detail ?? payload.event);
    }
    if (payload.event === 'PermissionRequest') {
      this.callbacks.onPermissionRequest?.({
        workspaceId: payload.workspaceId,
        paneId: payload.paneId,
        paneName: pane.name,
        detail: payload.detail,
      });
    }

    return { ok: true, status: mapped ?? session.state.status };
  }

  /**
   * Delivers an automated message/handoff to a PTY pane while respecting:
   * - Honest stopped-pane policy (`fail_if_stopped` default, `queue_if_stopped` real pending queue,
   *   or `auto_start`)
   * - Human-Typing Shield (`draftWaitMs`)
   * - Optional `waitForIdle`
   * - Bracketed Paste framing (`\x1b[200~...\x1b[201~`) for multiline payloads
   * - Per-pane FIFO writes while an automated submit is pending
   */
  sendAutomatedMessage(opts: AutomatedSendOptions): AutomatedSendUpdate {
    const pane = this.stopped ? undefined : this.store.getPaneInWorkspace(opts.workspaceId, opts.paneId);
    if (!pane || this.sessions.get(opts.paneId)?.removing) {
      const msg = this.stopped ? 'PTY manager stopped' : `Pane ${opts.paneId} not found`;
      const res: AutomatedSendUpdate = {
        deliveryStatus: 'failed',
        error: msg,
        deliveryError: msg,
      };
      opts.onUpdate(res);
      return res;
    }

    const session = this.getOrCreateSession(pane);
    const pending: PendingDelivery = {
      handoffId: opts.handoffId,
      paneId: opts.paneId,
      workspaceId: opts.workspaceId,
      taskId: opts.taskId,
      text: opts.text,
      submit: opts.submit ?? true,
      respectDraftShield: opts.respectDraftShield ?? true,
      allowWhenBlocked: opts.allowWhenBlocked === true,
      waitForIdle: opts.waitForIdle ?? false,
      idleTimeoutMs: opts.idleTimeoutMs ?? 30_000,
      createdAtMs: Date.now(),
      onUpdate: opts.onUpdate,
      onFallbackRetry: opts.onFallbackRetry,
      onDeliveryUnacknowledged: opts.onDeliveryUnacknowledged,
    };

    const proc = session.ptyProcess;
    if (!proc || session.state.status === 'exited') {
      const wantQueue =
        opts.queueIfStopped === true ||
        opts.deliveryMode === 'queue_if_stopped' ||
        opts.deliveryMode === 'queue';

      if (opts.deliveryMode === 'auto_start') {
        session.stoppedQueue.push(pending);
        try {
          this.startPane(opts.workspaceId, opts.paneId);
        } catch (err) {
          const idx = session.stoppedQueue.indexOf(pending);
          if (idx !== -1) session.stoppedQueue.splice(idx, 1);
          const msg = `Failed to auto-start stopped pane "${pane.name}": ${
            err instanceof Error ? err.message : String(err)
          }`;
          const res: AutomatedSendUpdate = {
            deliveryStatus: 'failed',
            error: msg,
            deliveryError: msg,
          };
          opts.onUpdate(res);
          return res;
        }
      } else if (wantQueue) {
        session.stoppedQueue.push(pending);
      } else {
        const msg = `Pane "${pane.name}" (${pane.id}) is stopped. Start the pane or enable queueIfStopped to queue delivery.`;
        const res: AutomatedSendUpdate = {
          deliveryStatus: 'failed',
          error: msg,
          deliveryError: msg,
        };
        opts.onUpdate(res);
        return res;
      }
    } else {
      if (!pending.allowWhenBlocked) {
        const blockedFailure = this.buildBlockedPaneFailure(session);
        if (blockedFailure) {
          return this.publishDeliveryUpdate(pending, blockedFailure);
        }
      }
      if (
        this.isAutomatedDeliveryInFlight(session) ||
        session.submitQueue.size > 0 ||
        session.stoppedQueue.length > 0
      ) {
        session.submitQueue.add(pending);
      } else {
        session.pendingDeliveries.add(pending);
      }
      this.drainPendingDeliveries(session);
    }

    if (pending.update) return pending.update;
    return this.publishDeliveryUpdate(pending, {
      deliveryStatus: 'queued',
      error: null,
      deliveryError: null,
    });
  }

  cancelDeliveriesForTask(workspaceId: string, taskId: string, reason: string): void {
    const cancelled: PendingDelivery[] = [];
    const affectedSessions: PaneSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.workspaceId !== workspaceId) continue;
      const previousCount = cancelled.length;
      let retained = 0;
      for (const pending of session.stoppedQueue) {
        if (pending.taskId === taskId) cancelled.push(pending);
        else session.stoppedQueue[retained++] = pending;
      }
      session.stoppedQueue.length = retained;

      if (session.deliveryVerification?.pending.taskId === taskId) {
        this.clearDeliveryVerification(session);
      }
      let abortedInFlightProc: NodePty.IPty | undefined;
      if (session.activeWrite?.pending.taskId === taskId) {
        const active = session.activeWrite;
        if (active.chunkTimer) {
          clearTimeout(active.chunkTimer);
          active.chunkTimer = undefined;
        }
        this.closeUnfinishedBracketedPaste(session, active);
        abortedInFlightProc = active.proc;
        if (active.pending.originalPending) {
          active.pending.originalPending.unacknowledgedReported = true;
          cancelled.push(active.pending.originalPending);
        } else {
          cancelled.push(active.pending);
        }
        session.activeWrite = undefined;
      }
      if (session.submitTimer && session.activeSubmitPending?.taskId === taskId) {
        clearTimeout(session.submitTimer);
        session.submitTimer = undefined;
        abortedInFlightProc = session.ptyProcess;
        if (session.activeSubmitPending.originalPending) {
          session.activeSubmitPending.originalPending.unacknowledgedReported = true;
          cancelled.push(session.activeSubmitPending.originalPending);
        } else {
          cancelled.push(session.activeSubmitPending);
        }
        session.activeSubmitPending = undefined;
      }

      for (const deliveries of [session.pendingDeliveries, session.submitQueue]) {
        for (const pending of deliveries) {
          if (pending.taskId !== taskId) continue;
          deliveries.delete(pending);
          cancelled.push(pending);
        }
      }

      if (cancelled.length === previousCount) continue;
      if (abortedInFlightProc) {
        this.scheduleAbortedInputBufferCleanup(session, abortedInFlightProc);
      }
      this.flushPendingProtocolReplies(session);
      if (session.stoppedQueue.length === 0 && session.stoppedQueueFlushTimer) {
        clearTimeout(session.stoppedQueueFlushTimer);
        session.stoppedQueueFlushTimer = undefined;
      }
      affectedSessions.push(session);
    }

    // A callback can trigger a drain on any pane. Detach every matching entry before publishing.
    this.cancelDeliveries(cancelled, reason);
    for (const session of affectedSessions) {
      this.flushPendingProtocolReplies(session);
      this.drainPendingDeliveries(session);
    }
  }

  private buildBlockedPaneFailure(session: PaneSession): AutomatedSendUpdate | undefined {
    const status = session.state.status;
    if (!isPaneBlockedForAutomatedDelivery(status)) return undefined;
    const { message } = formatBlockedPaneDeliveryError(
      session.state.name,
      session.paneId,
      status,
      session.state.statusDetail,
    );
    return {
      deliveryStatus: 'failed',
      error: message,
      deliveryError: message,
    };
  }

  private failBlockedPendingDeliveries(
    session: PaneSession,
    options: { drainAfter?: boolean } = {},
  ): void {
    if (!session.ptyProcess) return;
    const failure = this.buildBlockedPaneFailure(session);
    if (!failure) return;

    this.clearActiveInputCleanup(session);
    const blocked: PendingDelivery[] = [];
    if (session.activeWrite && !session.activeWrite.pending.allowWhenBlocked) {
      const active = session.activeWrite;
      if (active.chunkTimer) {
        clearTimeout(active.chunkTimer);
        active.chunkTimer = undefined;
      }
      this.closeUnfinishedBracketedPaste(session, active);
      blocked.push(active.pending);
      session.activeWrite = undefined;
    }
    if (
      session.submitTimer &&
      session.activeSubmitPending &&
      !session.activeSubmitPending.allowWhenBlocked
    ) {
      clearTimeout(session.submitTimer);
      session.submitTimer = undefined;
      blocked.push(session.activeSubmitPending);
      session.activeSubmitPending = undefined;
    }

    let retainedStopped = 0;
    for (const pending of session.stoppedQueue) {
      if (pending.allowWhenBlocked) {
        session.stoppedQueue[retainedStopped++] = pending;
      } else {
        blocked.push(pending);
      }
    }
    session.stoppedQueue.length = retainedStopped;
    if (session.stoppedQueue.length === 0 && session.stoppedQueueFlushTimer) {
      clearTimeout(session.stoppedQueueFlushTimer);
      session.stoppedQueueFlushTimer = undefined;
    }

    for (const deliveries of [session.pendingDeliveries, session.submitQueue]) {
      for (const pending of deliveries) {
        if (pending.allowWhenBlocked) continue;
        deliveries.delete(pending);
        blocked.push(pending);
      }
    }

    // Flush any protocol replies deferred during the failed in-flight delivery before callbacks/draining.
    this.flushPendingProtocolReplies(session);

    // Detach & disarm timers before notifying callbacks to stay re-entrancy safe.
    for (const pending of blocked) {
      this.clearPendingDeliveryTimers(pending);
    }
    for (const pending of blocked) {
      this.publishDeliveryUpdate(pending, failure);
    }

    // Resume draining any remaining eligible deliveries (e.g. allowWhenBlocked: true queued behind failed head).
    if (
      options.drainAfter !== false &&
      (session.pendingDeliveries.size > 0 || session.submitQueue.size > 0)
    ) {
      this.drainPendingDeliveries(session);
    }
  }

  private drainPendingDeliveries(session: PaneSession): void {
    const proc = session.ptyProcess;
    if (!proc || session.drainingDeliveries === proc) return;

    session.drainingDeliveries = proc;
    try {
      while (
        session.ptyProcess === proc &&
        session.state.status !== 'exited' &&
        !this.isAutomatedDeliveryInFlight(session) &&
        session.stoppedQueue.length === 0
      ) {
        const waiting = session.pendingDeliveries;
        const queued = session.submitQueue;
        if (waiting.size === 0 && queued.size === 0) break;

        const draftWaitMs = this.store.getWorkspaceScalars(session.workspaceId)?.draftWaitMs ?? 15_000;
        const remainingMs = getDraftShieldRemainingMs(session.state.lastHumanInputAt, draftWaitMs);
        const idle = session.state.status === 'idle' || session.state.status === 'done';
        const blocked = isPaneBlockedForAutomatedDelivery(session.state.status);

        // Independent waiters predate the submit queue and can run as soon as they are eligible.
        let pending: PendingDelivery | undefined;
        for (const waiter of waiting) {
          const failForBlocked = blocked && !waiter.allowWhenBlocked;
          if (
            !failForBlocked &&
            ((waiter.draftTimer && remainingMs > 0) ||
              (waiter.update?.deliveryStatus === 'waiting_idle' && !idle))
          ) {
            continue;
          }
          pending = waiter;
          break;
        }

        const deliveries = pending ? waiting : queued;
        pending ??= queued.values().next().value;
        const failForBlocked = Boolean(pending && blocked && !pending.allowWhenBlocked);
        if (!pending || (!failForBlocked && pending.draftTimer && remainingMs > 0)) break;

        const update = this.attemptDelivery(session, pending, proc, deliveries, remainingMs);
        this.publishDeliveryUpdate(pending, update);
        if (
          deliveries === queued &&
          queued.has(pending) &&
          update.deliveryStatus === 'waiting_idle' &&
          session.state.status !== 'idle' &&
          session.state.status !== 'done'
        ) {
          break;
        }
      }
    } finally {
      if (session.drainingDeliveries === proc) session.drainingDeliveries = undefined;
    }
  }

  private attemptDelivery(
    session: PaneSession,
    pending: PendingDelivery,
    proc: NodePty.IPty,
    deliveries: Set<PendingDelivery>,
    remainingMs: number,
  ): AutomatedSendUpdate {
    if (pending.draftTimer) {
      clearTimeout(pending.draftTimer);
      pending.draftTimer = undefined;
    }

    // 0. Block automated delivery into waiting_input / blocked panes unless explicitly allowed
    if (!pending.allowWhenBlocked) {
      const blockedFailure = this.buildBlockedPaneFailure(session);
      if (blockedFailure) {
        deliveries.delete(pending);
        this.clearPendingDeliveryTimers(pending);
        return blockedFailure;
      }
    }

    // 1. Check Human-Typing Shield
    if (pending.respectDraftShield && remainingMs > 0) {
      const draftTimer = setTimeout(() => {
        if (session.ptyProcess !== proc || pending.draftTimer !== draftTimer) return;
        if (deliveries !== session.pendingDeliveries && deliveries !== session.submitQueue) return;
        pending.draftTimer = undefined;
        this.drainPendingDeliveries(session);
      }, remainingMs + 25);
      pending.draftTimer = draftTimer;
      draftTimer.unref();

      return {
        deliveryStatus: 'waiting_draft_shield',
        error: null,
        deliveryError: null,
      };
    }

    // 2. Check waitForIdle
    if (
      pending.waitForIdle &&
      session.state.status !== 'idle' &&
      session.state.status !== 'done'
    ) {
      if (!pending.idleTimer) {
        const elapsed = Date.now() - pending.createdAtMs;
        const remainingTimeout = Math.max(50, pending.idleTimeoutMs - elapsed);
        const idleTimer = setTimeout(() => {
          if (session.ptyProcess !== proc || pending.idleTimer !== idleTimer) return;
          if (deliveries !== session.pendingDeliveries && deliveries !== session.submitQueue) return;
          pending.idleTimer = undefined;
          deliveries.delete(pending);
          this.clearPendingDeliveryTimers(pending);
          const msg = `Timed out waiting for pane ${session.paneId} to become idle`;
          this.publishDeliveryUpdate(pending, {
            deliveryStatus: 'failed',
            error: msg,
            deliveryError: msg,
          });
          if (deliveries === session.submitQueue) this.drainPendingDeliveries(session);
        }, remainingTimeout);
        pending.idleTimer = idleTimer;
        idleTimer.unref();
      }
      return {
        deliveryStatus: 'waiting_idle',
        error: null,
        deliveryError: null,
      };
    }

    // 3. Deliver text directly into the interactive PTY (or proactively offload large/multiline
    // prompts for Agent CLIs to a persisted file + short single-line pointer prompt)
    deliveries.delete(pending);
    this.clearPendingDeliveryTimers(pending);

    const preDeliveryStatus = session.state.status;
    const startExplicitActivitySeq = session.explicitActivitySeq;
    const adapterId = this.store.getPane(session.paneId)?.adapterId ?? session.state.adapterId ?? '';
    const bracketedPasteEnabled = session.bracketedPaste.isEnabled();

    let deliveryText = pending.text;
    if (
      shouldOffloadAutomatedDeliveryToFile({
        adapterId,
        submit: pending.submit,
        text: pending.text,
        isDegradedFallback: pending.isDegradedFallback,
        maxBytes: this.inlineAutomatedMaxBytes,
        maxLines: this.inlineAutomatedMaxLines,
      })
    ) {
      let persistedPath: string;
      try {
        persistedPath = this.persistHandoffForPointer(
          pending.handoffId,
          pending.text,
          pending.taskId,
        );
      } catch (err) {
        const msg = `Failed to persist proactive handoff file for ${pending.handoffId}: ${
          err instanceof Error ? err.message : String(err)
        }`;
        return { deliveryStatus: 'failed', error: msg, deliveryError: msg };
      }
      pending.fallbackPath = persistedPath;
      deliveryText = buildProactiveHandoffPointerPrompt({
        handoffId: pending.handoffId,
        filePath: persistedPath,
        taskId: pending.taskId,
      });
      if (Buffer.byteLength(deliveryText, 'utf8') > MAX_DEGRADED_POINTER_BYTES) {
        const msg = `Refusing to send >${MAX_DEGRADED_POINTER_BYTES}-byte proactive handoff pointer for ${pending.handoffId} (${Buffer.byteLength(deliveryText, 'utf8')} bytes)`;
        return { deliveryStatus: 'failed', error: msg, deliveryError: msg };
      }
    }

    // A new automated delivery supersedes any prior post-submit verification window.
    this.clearDeliveryVerification(session);

    const payload = formatAutomatedPtyPayload(deliveryText, bracketedPasteEnabled);
    const chunkBytes = this.resolveAutomatedWriteChunkBytes(adapterId);
    const chunks = splitAutomatedPtyPayload(payload, chunkBytes);
    let submitDelayMs: number | undefined;
    if (pending.submit) {
      submitDelayMs = computePromptSubmitDelayMs({
        baseDelayMs: getAdapterPreset(adapterId)?.promptSubmitDelayMs ?? 40,
        adapterId,
        text: deliveryText,
        bracketedPasteEnabled,
      });
    }

    try {
      const firstChunk = chunks[0]!;
      proc.write(firstChunk);
      if (chunks.length > 1) {
        const active: ActiveAutomatedWrite = {
          pending,
          proc,
          chunks,
          nextChunkIndex: 1,
          submitDelayMs,
          preDeliveryStatus,
          startExplicitActivitySeq,
          echoText: deliveryText,
          bracketedPasteOpen:
            firstChunk.includes(BRACKETED_PASTE.START) && !firstChunk.includes(BRACKETED_PASTE.END),
        };
        session.activeWrite = active;
        this.scheduleNextWriteChunk(session, active);
      } else {
        this.scheduleOrExecuteSubmit(
          session,
          pending,
          proc,
          submitDelayMs,
          preDeliveryStatus,
          startExplicitActivitySeq,
          deliveryText,
        );
      }
    } catch (err) {
      const msg = `Failed to write automated input to pane ${session.paneId}: ${String(err)}`;
      this.cancelPendingDeliveries(session, msg);
      return { deliveryStatus: 'failed', error: msg, deliveryError: msg };
    }

    return {
      deliveryStatus: 'delivered',
      deliveredAt: new Date().toISOString(),
      error: null,
      deliveryError: null,
    };
  }

  private isAutomatedDeliveryInFlight(session: PaneSession): boolean {
    return Boolean(session.activeWrite || session.submitTimer || session.activeInputCleanup);
  }

  private resolveAutomatedWriteChunkBytes(adapterId: string): number {
    if (this.automatedWriteChunkBytes !== undefined) {
      return this.automatedWriteChunkBytes;
    }
    return adapterId === 'agy'
      ? AGY_DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES
      : DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES;
  }

  private closeUnfinishedBracketedPaste(session: PaneSession, active: ActiveAutomatedWrite): void {
    if (!active.bracketedPasteOpen) return;
    active.bracketedPasteOpen = false;
    if (session.ptyProcess !== active.proc || session.state.status === 'exited') return;
    try {
      active.proc.write(BRACKETED_PASTE.END);
    } catch {
      // Best-effort close; ignore if the PTY descriptor is already closed.
    }
  }

  private canClearAbortedInputBuffer(session: PaneSession, proc: NodePty.IPty): boolean {
    if (this.stopped || session.removing) return false;
    if (session.ptyProcess !== proc) return false;
    const status = session.state.status;
    if (status !== 'idle' && status !== 'done') return false;
    const draftWaitMs = this.store.getWorkspaceScalars(session.workspaceId)?.draftWaitMs ?? 15_000;
    if (draftWaitMs > 0) {
      const nowMs = Date.now();
      if (
        getDraftShieldRemainingMs(session.state.lastHumanInputAt, draftWaitMs, nowMs) > 0 ||
        (typeof session.state.draftProtectedUntil === 'string' &&
          Date.parse(session.state.draftProtectedUntil) > nowMs)
      ) {
        return false;
      }
    }
    return true;
  }

  private clearActiveInputCleanup(session: PaneSession): boolean {
    const cleanup = session.activeInputCleanup;
    if (!cleanup) return false;
    if (cleanup.timer) {
      clearTimeout(cleanup.timer);
      cleanup.timer = undefined;
    }
    session.activeInputCleanup = undefined;
    return true;
  }

  /**
   * Serializes a single Ctrl+C (`\x03`) draft-clear + brief settle window after an in-flight
   * task delivery is aborted before Enter so residual uncommitted text cannot concatenate into
   * the next queued task delivery. Never runs when the pane is working, blocked, stopped, or
   * protected by Draft Shield.
   */
  private scheduleAbortedInputBufferCleanup(session: PaneSession, proc: NodePty.IPty): void {
    if (session.activeInputCleanup) return;
    if (!this.canClearAbortedInputBuffer(session, proc)) return;

    const cleanup: ActiveInputCleanup = {
      proc,
      phase: 'waiting_ctrl_c',
    };
    session.activeInputCleanup = cleanup;

    const preTimer = setTimeout(() => {
      if (session.activeInputCleanup !== cleanup) return;
      cleanup.timer = undefined;
      if (!this.canClearAbortedInputBuffer(session, cleanup.proc)) {
        session.activeInputCleanup = undefined;
        this.flushPendingProtocolReplies(session);
        this.drainPendingDeliveries(session);
        return;
      }
      try {
        cleanup.proc.write('\x03');
      } catch {
        session.activeInputCleanup = undefined;
        this.flushPendingProtocolReplies(session);
        this.drainPendingDeliveries(session);
        return;
      }
      cleanup.phase = 'settling';
      const settleTimer = setTimeout(() => {
        if (session.activeInputCleanup !== cleanup) return;
        cleanup.timer = undefined;
        session.activeInputCleanup = undefined;
        this.flushPendingProtocolReplies(session);
        this.drainPendingDeliveries(session);
      }, CANCEL_INPUT_CLEANUP_SETTLE_MS);
      cleanup.timer = settleTimer;
      settleTimer.unref();
    }, CANCEL_INPUT_CLEANUP_PRE_DELAY_MS);
    cleanup.timer = preTimer;
    preTimer.unref();
  }

  private scheduleNextWriteChunk(session: PaneSession, active: ActiveAutomatedWrite): void {
    const chunkTimer = setTimeout(() => {
      if (
        this.stopped ||
        session.removing ||
        session.ptyProcess !== active.proc ||
        session.activeWrite !== active ||
        session.state.status === 'exited'
      ) {
        return;
      }
      active.chunkTimer = undefined;

      if (!active.pending.allowWhenBlocked) {
        const blockedFailure = this.buildBlockedPaneFailure(session);
        if (blockedFailure) {
          session.activeWrite = undefined;
          this.closeUnfinishedBracketedPaste(session, active);
          this.flushPendingProtocolReplies(session);
          this.publishDeliveryUpdate(active.pending, blockedFailure);
          this.drainPendingDeliveries(session);
          return;
        }
      }

      if (active.pending.respectDraftShield) {
        const draftWaitMs = this.store.getWorkspaceScalars(session.workspaceId)?.draftWaitMs ?? 15_000;
        if (getDraftShieldRemainingMs(session.state.lastHumanInputAt, draftWaitMs) > 0) {
          session.activeWrite = undefined;
          this.closeUnfinishedBracketedPaste(session, active);
          this.flushPendingProtocolReplies(session);
          const reason = `Aborted in-flight automated delivery to pane ${session.paneId} because human input activated Draft Shield`;
          this.publishDeliveryUpdate(active.pending, {
            deliveryStatus: 'cancelled',
            error: reason,
            deliveryError: reason,
          });
          this.drainPendingDeliveries(session);
          return;
        }
      }

      const nextChunk = active.chunks[active.nextChunkIndex]!;
      try {
        active.proc.write(nextChunk);
      } catch (err) {
        session.activeWrite = undefined;
        this.closeUnfinishedBracketedPaste(session, active);
        const msg = `Failed to write automated chunk to pane ${session.paneId}: ${String(err)}`;
        this.publishDeliveryUpdate(active.pending, {
          deliveryStatus: 'failed',
          error: msg,
          deliveryError: msg,
        });
        this.cancelPendingDeliveries(session, msg);
        return;
      }
      if (nextChunk.includes(BRACKETED_PASTE.END)) {
        active.bracketedPasteOpen = false;
      }

      active.nextChunkIndex += 1;
      if (active.nextChunkIndex < active.chunks.length) {
        this.scheduleNextWriteChunk(session, active);
        return;
      }

      session.activeWrite = undefined;
      try {
        this.scheduleOrExecuteSubmit(
          session,
          active.pending,
          active.proc,
          active.submitDelayMs,
          active.preDeliveryStatus,
          active.startExplicitActivitySeq,
          active.echoText,
        );
      } catch (err) {
        const msg = `Failed to submit prompt to pane ${session.paneId}: ${String(err)}`;
        this.publishDeliveryUpdate(active.pending, {
          deliveryStatus: 'failed',
          error: msg,
          deliveryError: msg,
        });
        this.cancelPendingDeliveries(session, msg);
        return;
      }

      if (!this.isAutomatedDeliveryInFlight(session)) {
        this.flushPendingProtocolReplies(session);
        this.drainPendingDeliveries(session);
      }
    }, this.automatedWriteChunkDelayMs);
    active.chunkTimer = chunkTimer;
    chunkTimer.unref();
  }

  private scheduleOrExecuteSubmit(
    session: PaneSession,
    pending: PendingDelivery,
    proc: NodePty.IPty,
    submitDelayMs: number | undefined,
    preDeliveryStatus: PaneStatus,
    startExplicitActivitySeq: number,
    echoText: string,
  ): void {
    if (submitDelayMs === undefined) {
      this.flushPendingProtocolReplies(session);
      return;
    }
    if (submitDelayMs <= 0) {
      proc.write('\r');
      session.lastPromptSubmitAtMs = Date.now();
      session.lastResizeAfterSubmit = false;
      this.armDeliveryVerification(
        session,
        pending,
        proc,
        preDeliveryStatus,
        startExplicitActivitySeq,
        echoText,
      );
      this.flushPendingProtocolReplies(session);
      return;
    }

    const submitTimer = setTimeout(() => {
      if (session.ptyProcess !== proc || session.submitTimer !== submitTimer) return;
      session.submitTimer = undefined;
      session.activeSubmitPending = undefined;
      if (!pending.allowWhenBlocked) {
        const blockedFailure = this.buildBlockedPaneFailure(session);
        if (blockedFailure) {
          this.flushPendingProtocolReplies(session);
          this.publishDeliveryUpdate(pending, blockedFailure);
          this.drainPendingDeliveries(session);
          return;
        }
      }
      if (pending.respectDraftShield) {
        const draftWaitMs = this.store.getWorkspaceScalars(session.workspaceId)?.draftWaitMs ?? 15_000;
        if (getDraftShieldRemainingMs(session.state.lastHumanInputAt, draftWaitMs) > 0) {
          this.flushPendingProtocolReplies(session);
          const reason = `Aborted automated submit to pane ${session.paneId} because human input activated Draft Shield`;
          this.publishDeliveryUpdate(pending, {
            deliveryStatus: 'cancelled',
            error: reason,
            deliveryError: reason,
          });
          this.drainPendingDeliveries(session);
          return;
        }
      }
      try {
        proc.write('\r');
      } catch (err) {
        const msg = `Failed to submit prompt to pane ${session.paneId}: ${String(err)}`;
        this.publishDeliveryUpdate(pending, {
          deliveryStatus: 'failed',
          error: msg,
          deliveryError: msg,
        });
        this.cancelPendingDeliveries(session, msg);
        return;
      }
      session.lastPromptSubmitAtMs = Date.now();
      session.lastResizeAfterSubmit = false;
      this.armDeliveryVerification(
        session,
        pending,
        proc,
        preDeliveryStatus,
        startExplicitActivitySeq,
        echoText,
      );
      this.flushPendingProtocolReplies(session);
      this.drainPendingDeliveries(session);
    }, submitDelayMs);
    session.submitTimer = submitTimer;
    session.activeSubmitPending = pending;
    submitTimer.unref();
  }

  private abortInFlightDeliveryForDraftShield(session: PaneSession): boolean {
    const clearedCleanup = this.clearActiveInputCleanup(session);
    const aborted: PendingDelivery[] = [];
    if (session.activeWrite && session.activeWrite.pending.respectDraftShield) {
      const active = session.activeWrite;
      if (active.chunkTimer) {
        clearTimeout(active.chunkTimer);
        active.chunkTimer = undefined;
      }
      this.closeUnfinishedBracketedPaste(session, active);
      aborted.push(active.pending);
      session.activeWrite = undefined;
    }
    if (
      session.submitTimer &&
      session.activeSubmitPending &&
      session.activeSubmitPending.respectDraftShield
    ) {
      clearTimeout(session.submitTimer);
      session.submitTimer = undefined;
      aborted.push(session.activeSubmitPending);
      session.activeSubmitPending = undefined;
    }
    if (aborted.length === 0) {
      return clearedCleanup;
    }

    const reason = `Aborted in-flight automated delivery to pane ${session.paneId} because human input activated Draft Shield`;
    for (const pending of aborted) {
      this.publishDeliveryUpdate(pending, {
        deliveryStatus: 'cancelled',
        error: reason,
        deliveryError: reason,
      });
    }
    return true;
  }

  private resolveShortHandoffBaseDir(): string {
    const base = this.shortTmpDirManager.baseDir || resolve(tmpdir());
    const uidPart =
      this.platform !== 'win32' && typeof process.getuid === 'function'
        ? `-${process.getuid()}`
        : '';
    return join(base, `24h-hof${uidPart}`);
  }

  private assertSafeOwnedDirectory(dirPath: string): void {
    let existing: ReturnType<typeof lstatSync> | undefined;
    try {
      existing = lstatSync(dirPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new Error(
          `Refusing to persist handoff into unsafe directory (symlink or non-directory): ${dirPath}`,
        );
      }
    } else {
      mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    }
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(
        `Refusing to persist handoff into unsafe directory (symlink or non-directory): ${dirPath}`,
      );
    }
    if (
      this.platform !== 'win32' &&
      typeof process.getuid === 'function' &&
      st.uid !== process.getuid()
    ) {
      throw new Error(
        `Refusing to persist handoff into directory not owned by current user: ${dirPath}`,
      );
    }
    if (this.platform !== 'win32') {
      try {
        chmodSync(dirPath, 0o700);
      } catch {
        // ignore chmod errors on filesystems that do not support POSIX modes
      }
    }
  }

  private persistHandoffForPointer(
    handoffId: string,
    content: string,
    taskId?: string,
  ): string {
    const fitsWithinPointerLimit = (filePath: string): boolean => {
      const proactive = buildProactiveHandoffPointerPrompt({ handoffId, filePath, taskId });
      const degraded = buildDegradedHandoffPointerPrompt({ handoffId, filePath, taskId });
      return (
        Buffer.byteLength(proactive, 'utf8') <= MAX_DEGRADED_POINTER_BYTES &&
        Buffer.byteLength(degraded, 'utf8') <= MAX_DEGRADED_POINTER_BYTES
      );
    };

    const primaryPath = resolveHandoffFallbackFilePath(this.dataDir, handoffId);
    if (fitsWithinPointerLimit(primaryPath)) {
      return persistHandoffFallbackFile(this.dataDir, handoffId, content);
    }

    const shortBaseDir = this.resolveShortHandoffBaseDir();
    const shortCandidatePath = resolveHandoffFallbackFilePath(shortBaseDir, handoffId);
    if (!fitsWithinPointerLimit(shortCandidatePath)) {
      throw new Error(
        `Cannot build <=${MAX_DEGRADED_POINTER_BYTES}-byte single-line handoff pointer for ${handoffId}: both dataDir and short tmp paths exceed the ${MAX_DEGRADED_POINTER_BYTES}-byte limit`,
      );
    }

    this.assertSafeOwnedDirectory(shortBaseDir);
    this.assertSafeOwnedDirectory(dirname(shortCandidatePath));
    return persistHandoffFallbackFile(shortBaseDir, handoffId, content);
  }

  private clearDeliveryVerification(session: PaneSession): void {
    if (session.deliveryVerification) {
      clearTimeout(session.deliveryVerification.timer);
      if (session.deliveryVerification.coalesceTimer) {
        clearTimeout(session.deliveryVerification.coalesceTimer);
        session.deliveryVerification.coalesceTimer = undefined;
      }
      session.deliveryVerification.pendingChunkBuf = '';
      session.deliveryVerification = undefined;
    }
  }

  private getVerificationCoalesceMs(): number {
    return Math.min(40, Math.max(10, Math.floor(this.deliveryVerifyMs / 5)));
  }

  /**
   * Evaluates a PTY output chunk against an armed `deliveryVerification`.
   * Returns `true` when substantive non-echo output is immediately confirmed (clearing verification),
   * or `false` when the chunk is echo/idle-chrome OR deferred into the bounded coalesce buffer.
   */
  private evaluateDeliveryVerificationChunk(
    session: PaneSession,
    verification: DeliveryVerificationState,
    chunk: string,
  ): boolean {
    const combinedRaw = verification.pendingChunkBuf
      ? `${verification.pendingChunkBuf}${chunk}`
      : chunk;
    const extracted = extractVisibleTextForVerification(combinedRaw);

    if (!extracted) {
      if (Buffer.byteLength(combinedRaw, 'utf8') <= MAX_VERIFICATION_COALESCE_BYTES) {
        verification.pendingChunkBuf = combinedRaw;
      }
      return false;
    }

    const isSubstantive = isSubstantiveNonEchoOutput(extracted, verification.echoReference);
    if (!isSubstantive) {
      // Non-substantive (echo or idle status chrome). Keep buffering briefly ONLY if this is an
      // un-terminated potential status fragment (e.g. `tokens:` waiting for ` 12,345`), otherwise reset.
      if (isPotentialTuiStatusFragment(combinedRaw, extracted)) {
        verification.pendingChunkBuf = combinedRaw;
        this.scheduleVerificationCoalesceFlush(session, verification);
      } else {
        if (verification.coalesceTimer) {
          clearTimeout(verification.coalesceTimer);
          verification.coalesceTimer = undefined;
        }
        verification.pendingChunkBuf = '';
      }
      return false;
    }

    if (isPotentialTuiStatusFragment(combinedRaw, extracted)) {
      verification.pendingChunkBuf = combinedRaw;
      this.scheduleVerificationCoalesceFlush(session, verification);
      return false;
    }

    this.clearDeliveryVerification(session);
    return true;
  }

  private scheduleVerificationCoalesceFlush(
    session: PaneSession,
    verification: DeliveryVerificationState,
  ): void {
    if (verification.coalesceTimer) {
      clearTimeout(verification.coalesceTimer);
    }
    const timer = setTimeout(() => {
      if (verification.coalesceTimer !== timer) return;
      verification.coalesceTimer = undefined;
      this.flushDeliveryVerificationCoalesce(session, verification);
    }, this.getVerificationCoalesceMs());
    timer.unref();
    verification.coalesceTimer = timer;
  }

  private flushDeliveryVerificationCoalesce(
    session: PaneSession,
    verification: DeliveryVerificationState,
  ): void {
    if (verification.coalesceTimer) {
      clearTimeout(verification.coalesceTimer);
      verification.coalesceTimer = undefined;
    }
    const buffered = verification.pendingChunkBuf;
    verification.pendingChunkBuf = '';
    if (
      !buffered ||
      this.stopped ||
      session.removing ||
      session.ptyProcess !== verification.proc ||
      session.deliveryVerification !== verification
    ) {
      return;
    }

    const extracted = extractVisibleTextForVerification(buffered);
    if (!extracted || !isSubstantiveNonEchoOutput(extracted, verification.echoReference)) {
      return;
    }

    this.clearDeliveryVerification(session);
    this.promotePtyActivityWorkingIfEligible(session, Date.now());
  }

  private armDeliveryVerification(
    session: PaneSession,
    pending: PendingDelivery,
    proc: NodePty.IPty,
    preDeliveryStatus: PaneStatus,
    startExplicitActivitySeq: number,
    echoText: string,
  ): void {
    if (this.deliveryVerifyMs <= 0) return;
    if (!pending.submit) return;
    if (preDeliveryStatus !== 'idle' && preDeliveryStatus !== 'done') return;
    // Skip arming if explicit OSC/hook activity or turn completion already occurred before Enter fired,
    // or if the pane is already working / blocked / exited.
    if (session.explicitActivitySeq !== startExplicitActivitySeq) return;
    const currentStatus = session.state.status;
    if (
      currentStatus === 'working' ||
      currentStatus === 'exited' ||
      isPaneBlockedForAutomatedDelivery(currentStatus)
    ) {
      return;
    }

    const adapterId = this.store.getPane(session.paneId)?.adapterId ?? session.state.adapterId ?? '';
    if (!adapterId || adapterId === 'shell') return;

    this.clearDeliveryVerification(session);
    const attempt: 'primary' | 'fallback' = pending.isDegradedFallback ? 'fallback' : 'primary';
    const verification: DeliveryVerificationState = {
      pending,
      proc,
      attempt,
      fallbackPath: pending.fallbackPath,
      echoReference: echoText,
      timer: undefined as unknown as NodeJS.Timeout,
      pendingChunkBuf: '',
    };
    const timer = setTimeout(() => {
      this.handleDeliveryVerificationTimeout(session, verification);
    }, this.deliveryVerifyMs);
    timer.unref();
    verification.timer = timer;
    session.deliveryVerification = verification;
  }

  private handleDeliveryVerificationTimeout(
    session: PaneSession,
    verification: DeliveryVerificationState,
  ): void {
    if (
      this.stopped ||
      session.removing ||
      session.ptyProcess !== verification.proc ||
      session.deliveryVerification !== verification
    ) {
      return;
    }
    if (verification.coalesceTimer) {
      clearTimeout(verification.coalesceTimer);
      verification.coalesceTimer = undefined;
    }
    if (verification.pendingChunkBuf) {
      const buffered = verification.pendingChunkBuf;
      verification.pendingChunkBuf = '';
      const extracted = extractVisibleTextForVerification(buffered);
      if (extracted && isSubstantiveNonEchoOutput(extracted, verification.echoReference)) {
        this.clearDeliveryVerification(session);
        this.promotePtyActivityWorkingIfEligible(session, Date.now());
        return;
      }
    }
    session.deliveryVerification = undefined;

    const status = session.state.status;
    if (status === 'exited' || status === 'working') {
      return;
    }
    if (!verification.pending.allowWhenBlocked && isPaneBlockedForAutomatedDelivery(status)) {
      return;
    }
    if (verification.pending.respectDraftShield) {
      const draftWaitMs = this.store.getWorkspaceScalars(session.workspaceId)?.draftWaitMs ?? 15_000;
      if (getDraftShieldRemainingMs(session.state.lastHumanInputAt, draftWaitMs) > 0) {
        return;
      }
    }
    if (
      this.isAutomatedDeliveryInFlight(session) ||
      session.submitQueue.size > 0 ||
      session.pendingDeliveries.size > 0 ||
      session.stoppedQueue.length > 0
    ) {
      return;
    }

    if (verification.attempt === 'primary') {
      this.dispatchDegradedFallback(session, verification);
      return;
    }

    const original = verification.pending.originalPending ?? verification.pending;
    this.reportDeliveryUnacknowledged(session, original, verification.fallbackPath);
  }

  private dispatchDegradedFallback(
    session: PaneSession,
    verification: DeliveryVerificationState,
  ): void {
    const original = verification.pending;
    let fallbackPath: string;
    if (original.fallbackPath && existsSync(original.fallbackPath)) {
      fallbackPath = original.fallbackPath;
    } else {
      try {
        fallbackPath = this.persistHandoffForPointer(
          original.handoffId,
          original.text,
          original.taskId,
        );
      } catch (err) {
        this.reportDeliveryUnacknowledged(
          session,
          original,
          undefined,
          `Failed to persist handoff fallback file for ${original.handoffId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return;
      }
      original.fallbackPath = fallbackPath;
    }

    const pointerPrompt = buildDegradedHandoffPointerPrompt({
      handoffId: original.handoffId,
      filePath: fallbackPath,
      taskId: original.taskId,
    });
    if (Buffer.byteLength(pointerPrompt, 'utf8') > MAX_DEGRADED_POINTER_BYTES) {
      this.reportDeliveryUnacknowledged(
        session,
        original,
        undefined,
        `Refusing to send >${MAX_DEGRADED_POINTER_BYTES}-byte degraded handoff pointer for ${original.handoffId} (${Buffer.byteLength(pointerPrompt, 'utf8')} bytes)`,
      );
      return;
    }

    const fallbackPending: PendingDelivery = {
      handoffId: original.handoffId,
      paneId: original.paneId,
      workspaceId: original.workspaceId,
      taskId: original.taskId,
      text: pointerPrompt,
      submit: true,
      respectDraftShield: original.respectDraftShield,
      allowWhenBlocked: original.allowWhenBlocked,
      waitForIdle: false,
      idleTimeoutMs: original.idleTimeoutMs,
      createdAtMs: Date.now(),
      isDegradedFallback: true,
      fallbackPath,
      originalPending: original,
      onUpdate: (update) => {
        if (update.deliveryStatus === 'failed' || update.deliveryStatus === 'cancelled') {
          this.reportDeliveryUnacknowledged(
            session,
            original,
            fallbackPath,
            update.deliveryError ?? update.error ?? undefined,
          );
        }
      },
    };

    const result = this.attemptDelivery(session, fallbackPending, verification.proc, new Set(), 0);
    if (result.deliveryStatus !== 'delivered') {
      this.reportDeliveryUnacknowledged(
        session,
        original,
        fallbackPath,
        result.deliveryError ?? result.error ?? undefined,
      );
      return;
    }
    fallbackPending.update = result;

    const retryInfo: DeliveryFallbackRetryInfo = {
      workspaceId: session.workspaceId,
      paneId: session.paneId,
      paneName: this.store.getPane(session.paneId)?.name ?? session.state.name,
      handoffId: original.handoffId,
      taskId: original.taskId,
      fallbackPath,
      pointerPrompt,
    };
    original.onFallbackRetry?.(retryInfo);
    this.callbacks.onDeliveryFallbackRetry?.(retryInfo);
  }

  private reportDeliveryUnacknowledged(
    session: PaneSession,
    pending: PendingDelivery,
    fallbackPath?: string,
    detail?: string,
  ): void {
    if (pending.unacknowledgedReported) return;
    pending.unacknowledgedReported = true;

    const paneName = this.store.getPane(session.paneId)?.name ?? session.state.name;
    const reason =
      detail ??
      `Automated delivery ${pending.handoffId} was not acknowledged by pane "${paneName}" (${session.paneId}) after degraded single-line fallback${
        fallbackPath ? ` (${fallbackPath})` : ''
      }.`;

    this.publishDeliveryUpdate(pending, {
      deliveryStatus: 'failed',
      error: reason,
      deliveryError: reason,
    });

    const info: DeliveryUnacknowledgedInfo = {
      workspaceId: session.workspaceId,
      paneId: session.paneId,
      paneName,
      handoffId: pending.handoffId,
      taskId: pending.taskId,
      fallbackPath,
      waitMs: this.deliveryVerifyMs,
      reason,
    };
    pending.onDeliveryUnacknowledged?.(info);
    this.callbacks.onDeliveryUnacknowledged?.(info);
  }

  private publishDeliveryUpdate(
    pending: PendingDelivery,
    update: AutomatedSendUpdate,
  ): AutomatedSendUpdate {
    if (pending.update?.deliveryStatus === update.deliveryStatus) return pending.update;
    pending.update = update;

    // A delivery callback can synchronously stop the pane and cancel its own pending entry.
    if (pending.publishingUpdate) {
      (pending.deferredUpdates ??= []).push(update);
      return update;
    }

    pending.publishingUpdate = true;
    try {
      pending.onUpdate(update);
      if (pending.deferredUpdates) {
        for (const deferred of pending.deferredUpdates) pending.onUpdate(deferred);
      }
      return pending.update;
    } finally {
      pending.publishingUpdate = false;
      pending.deferredUpdates = undefined;
    }
  }

  private clearPendingDeliveryTimers(pending: PendingDelivery): void {
    if (pending.draftTimer) {
      clearTimeout(pending.draftTimer);
      pending.draftTimer = undefined;
    }
    if (pending.idleTimer) {
      clearTimeout(pending.idleTimer);
      pending.idleTimer = undefined;
    }
  }

  private cancelPendingDeliveries(session: PaneSession, reason: string): void {
    this.clearDeliveryVerification(session);
    this.clearActiveInputCleanup(session);
    session.pendingProtocolReplies.length = 0;
    const inFlight: PendingDelivery[] = [];
    if (session.activeWrite) {
      const active = session.activeWrite;
      if (active.chunkTimer) {
        clearTimeout(active.chunkTimer);
        active.chunkTimer = undefined;
      }
      this.closeUnfinishedBracketedPaste(session, active);
      inFlight.push(active.pending);
      session.activeWrite = undefined;
    }
    if (session.submitTimer) {
      clearTimeout(session.submitTimer);
      session.submitTimer = undefined;
      if (session.activeSubmitPending) {
        inFlight.push(session.activeSubmitPending);
        session.activeSubmitPending = undefined;
      }
    } else {
      session.activeSubmitPending = undefined;
    }
    const waiting = session.pendingDeliveries;
    const queued = session.submitQueue;
    if (inFlight.length === 0 && waiting.size === 0 && queued.size === 0) return;

    session.pendingDeliveries = new Set();
    session.submitQueue = new Set();
    this.cancelDeliveries(inFlight, reason);
    this.cancelDeliveries(waiting, reason);
    this.cancelDeliveries(queued, reason);
  }

  private cancelStoppedQueue(session: PaneSession, reason: string): void {
    const queued = session.stoppedQueue.splice(0, session.stoppedQueue.length);
    this.cancelDeliveries(queued, reason);
  }

  private cancelDeliveries(
    deliveries: ReadonlySet<PendingDelivery> | readonly PendingDelivery[],
    reason: string,
  ): void {
    for (const pending of deliveries) this.clearPendingDeliveryTimers(pending);
    for (const pending of deliveries) {
      this.publishDeliveryUpdate(pending, {
        deliveryStatus: 'cancelled',
        error: reason,
        deliveryError: reason,
      });
    }
  }

  private checkStalledPanes(): void {
    if (this.stopped) return;
    const nowMs = Date.now();

    for (const session of this.sessions.values()) {
      if (!session.ptyProcess || session.state.status !== 'working' || session.state.stalled) {
        continue;
      }
      const ws = this.store.getWorkspaceScalars(session.workspaceId);
      const stallTimeoutMs = ws?.stallTimeoutMs ?? 0;
      if (stallTimeoutMs <= 0) continue;

      const refIso = session.state.lastOutputAt ?? session.state.startedAt;
      if (!refIso) continue;
      const refMs = Date.parse(refIso);
      if (Number.isNaN(refMs)) continue;

      const elapsedMs = nowMs - refMs;
      if (elapsedMs >= stallTimeoutMs) {
        session.state.stalled = true;
        this.emitStatus(session);
        this.callbacks.onStalled?.({
          workspaceId: session.workspaceId,
          paneId: session.paneId,
          paneName: session.state.name,
          stalledMs: elapsedMs,
        });
      }
    }
  }

  stopAll(): void {
    this.stopped = true;
    clearInterval(this.stallWatchdogTimer);
    for (const session of [...this.sessions.values()]) {
      this.removePaneSession(session.workspaceId, session.paneId, { purgeSessionData: false });
    }
    this.shortTmpDirManager.cleanupAll();
  }
}
