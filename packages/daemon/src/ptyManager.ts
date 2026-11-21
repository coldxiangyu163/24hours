import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type * as NodePty from 'node-pty';
import {
  DEFAULT_PTY_COLS,
  DEFAULT_PTY_ROWS,
  DEFAULT_SCROLLBACK_LINES,
  HOOK_ENV_VARS,
  OSC_STATUS_CODE,
  getAdapterPreset,
  getDraftShieldRemainingMs,
  isDraftShieldActive,
  isPaneStatus,
  resolvePlatformShell,
  type HandoffDeliveryStatus,
  type HookEventPayload,
  type PaneConfig,
  type PaneRuntimeState,
  type PaneStatus,
  type StatusSignalSource,
} from '@24hours/shared';
import { randomToken } from './execUtil.js';
import type { CliScanner } from './scanner.js';
import type { DaemonStore } from './store.js';

const require = createRequire(import.meta.url);
const pty = require('node-pty') as typeof NodePty;

const DEFAULT_MAX_SCROLLBACK_BYTES = 512 * 1024;
const DEFAULT_SILENCE_IDLE_MS = 3_000;
const DEFAULT_STALL_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_RESTART_BACKOFF_BASE_MS = 1_000;

export interface OscStatusSignal {
  status: PaneStatus;
  detail?: string;
}

const OSC_PATTERN = /\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const STRIP_ANSI_AND_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[a-zA-Z]/g;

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
export class OscStreamParser {
  private carry = '';

  feed(chunk: string): OscStatusSignal[] {
    const input = this.carry + chunk;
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
    const remainder = input.slice(lastMatchEnd);
    const escIdx = remainder.lastIndexOf('\x1b]');
    if (escIdx !== -1 && remainder.length - escIdx <= 512) {
      this.carry = remainder.slice(escIdx);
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
 * Bounded scrollback buffer capped by both line count and total byte length.
 */
export class ScrollbackBuffer {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private raw = '';

  constructor(
    maxLines: number = DEFAULT_SCROLLBACK_LINES,
    maxBytes: number = DEFAULT_MAX_SCROLLBACK_BYTES,
  ) {
    this.maxLines = maxLines;
    this.maxBytes = maxBytes;
  }

  append(chunk: string): void {
    if (!chunk) return;
    this.raw += chunk;

    if (this.raw.length > this.maxBytes) {
      this.raw = this.raw.slice(this.raw.length - this.maxBytes);
    }

    // Periodically trim lines if newline count exceeds maxLines
    const lines = this.raw.split('\n');
    if (lines.length > this.maxLines + 100) {
      this.raw = lines.slice(lines.length - this.maxLines).join('\n');
    }
  }

  getRaw(): string {
    return this.raw;
  }

  getTail(lineCount?: number): { lines: string[]; raw: string } {
    if (!this.raw) {
      return { lines: [], raw: '' };
    }
    const normalized = this.raw.replace(/\r\n/g, '\n');
    const allLines = normalized.split('\n');
    const limit =
      lineCount !== undefined && Number.isFinite(lineCount) && lineCount > 0
        ? Math.min(Math.floor(lineCount), this.maxLines)
        : this.maxLines;
    const sliced = allLines.length > limit ? allLines.slice(allLines.length - limit) : allLines;
    return {
      lines: sliced,
      raw: sliced.join('\n'),
    };
  }

  clear(): void {
    this.raw = '';
  }
}

interface PendingDelivery {
  handoffId: string;
  paneId: string;
  workspaceId: string;
  text: string;
  submit: boolean;
  respectDraftShield: boolean;
  waitForIdle: boolean;
  idleTimeoutMs: number;
  createdAtMs: number;
  timer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  onUpdate: (update: {
    deliveryStatus: HandoffDeliveryStatus;
    deliveredAt?: string;
    error?: string;
  }) => void;
}

interface PaneSession {
  paneId: string;
  workspaceId: string;
  ptyProcess?: NodePty.IPty;
  state: PaneRuntimeState;
  scrollback: ScrollbackBuffer;
  oscParser: OscStreamParser;
  hookToken: string;
  seq: number;
  manualStop: boolean;
  lastExplicitStatusAtMs: number;
  silenceTimer?: NodeJS.Timeout;
  draftExpiryTimer?: NodeJS.Timeout;
  restartTimer?: NodeJS.Timeout;
  pendingDeliveries: Set<PendingDelivery>;
}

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
}

export interface PtyManagerOptions {
  store: DaemonStore;
  scanner: CliScanner;
  dataDir: string;
  daemonUrl: string;
  authToken?: string;
  cliEntryPath?: string;
  silenceIdleMs?: number;
  stallCheckIntervalMs?: number;
  restartBackoffBaseMs?: number;
  callbacks?: PtyManagerCallbacks;
}

export interface AutomatedSendOptions {
  workspaceId: string;
  paneId: string;
  handoffId: string;
  text: string;
  submit?: boolean;
  respectDraftShield?: boolean;
  waitForIdle?: boolean;
  idleTimeoutMs?: number;
  onUpdate: (update: {
    deliveryStatus: HandoffDeliveryStatus;
    deliveredAt?: string;
    error?: string;
  }) => void;
}

function escapePosixSingleQuotes(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function escapeWindowsBatchPercent(value: string): string {
  return value.replace(/%/g, '%%');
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

  const pathKey = isWin ? lowerToKey.get('path') ?? 'Path' : 'PATH';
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
  options: { isElectron?: boolean; execPath?: string } = {},
): {
  binDir: string;
  posixShimPath: string;
  windowsShimPath: string;
  cliEntryPath: string;
} {
  const binDir = join(resolve(dataDir), 'bin');
  mkdirSync(binDir, { recursive: true });

  const resolvedCliEntry = resolve(cliEntryPath || resolveDefaultCliEntryPath());
  const execPath = options.execPath ?? process.execPath;
  const isElectron = options.isElectron ?? Boolean(process.versions.electron);

  const posixShimPath = join(binDir, '24h');
  const posixLines = [
    '#!/bin/sh',
    ...(isElectron ? ['export ELECTRON_RUN_AS_NODE=1'] : []),
    `exec '${escapePosixSingleQuotes(execPath)}' '${escapePosixSingleQuotes(resolvedCliEntry)}' "$@"`,
    '',
  ];
  writeFileSync(posixShimPath, posixLines.join('\n'), 'utf8');
  if (process.platform !== 'win32') {
    try {
      chmodSync(posixShimPath, 0o755);
    } catch {
      // ignore chmod errors on restricted filesystems
    }
  }

  const windowsShimPath = join(binDir, '24h.cmd');
  const winExec = escapeWindowsBatchPercent(execPath);
  const winEntry = escapeWindowsBatchPercent(resolvedCliEntry);
  const winLines = [
    '@echo off',
    'setlocal',
    ...(isElectron ? ['set "ELECTRON_RUN_AS_NODE=1"'] : []),
    `"${winExec}" "${winEntry}" %*`,
    '',
  ];
  writeFileSync(windowsShimPath, winLines.join('\r\n'), 'utf8');

  return {
    binDir,
    posixShimPath,
    windowsShimPath,
    cliEntryPath: resolvedCliEntry,
  };
}

export class PtyManager {
  private readonly store: DaemonStore;
  private readonly scanner: CliScanner;
  private readonly dataDir: string;
  private daemonUrl: string;
  private readonly authToken?: string;
  private readonly cliBinDir: string;
  private readonly silenceIdleMs: number;
  private readonly restartBackoffBaseMs: number;
  private readonly callbacks: PtyManagerCallbacks;
  private readonly sessions = new Map<string, PaneSession>();
  private readonly stallWatchdogTimer: NodeJS.Timeout;
  private stopped = false;

  constructor(options: PtyManagerOptions) {
    this.store = options.store;
    this.scanner = options.scanner;
    this.dataDir = options.dataDir;
    this.daemonUrl = options.daemonUrl;
    this.authToken = options.authToken;
    this.silenceIdleMs = options.silenceIdleMs ?? DEFAULT_SILENCE_IDLE_MS;
    this.restartBackoffBaseMs = options.restartBackoffBaseMs ?? DEFAULT_RESTART_BACKOFF_BASE_MS;
    this.callbacks = options.callbacks ?? {};

    const shim = ensureCliShim(this.dataDir, options.cliEntryPath);
    this.cliBinDir = shim.binDir;

    const stallInterval = options.stallCheckIntervalMs ?? DEFAULT_STALL_CHECK_INTERVAL_MS;
    this.stallWatchdogTimer = setInterval(() => this.checkStalledPanes(), stallInterval);
    this.stallWatchdogTimer.unref();
  }

  setDaemonUrl(url: string): void {
    this.daemonUrl = url;
  }

  getCliBinDir(): string {
    return this.cliBinDir;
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

  getPaneHookToken(paneId: string): string | undefined {
    return this.sessions.get(paneId)?.hookToken;
  }

  verifyHookToken(paneId: string, providedToken: string | undefined): boolean {
    if (!providedToken) return false;
    const expected = this.sessions.get(paneId)?.hookToken;
    if (!expected) return false;
    const a = Buffer.from(providedToken, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  private getOrCreateSession(pane: PaneConfig): PaneSession {
    let session = this.sessions.get(pane.id);
    if (!session) {
      const ws = this.store.getWorkspace(pane.workspaceId);
      const cwd = pane.cwd || ws?.repoPath || process.cwd();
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
          cwd,
          cols: DEFAULT_PTY_COLS,
          rows: DEFAULT_PTY_ROWS,
          restartCount: 0,
          stalled: false,
        },
        scrollback: new ScrollbackBuffer(),
        oscParser: new OscStreamParser(),
        hookToken: randomToken(24),
        seq: 0,
        manualStop: false,
        lastExplicitStatusAtMs: 0,
        pendingDeliveries: new Set(),
      };
      this.sessions.set(pane.id, session);
    } else {
      session.state.name = pane.name;
      session.state.role = pane.role;
      session.state.adapterId = pane.adapterId;
    }
    return session;
  }

  getPaneState(pane: PaneConfig): PaneRuntimeState {
    const session = this.getOrCreateSession(pane);
    return { ...session.state };
  }

  listWorkspacePaneStates(workspaceId: string): PaneRuntimeState[] {
    const panes = this.store.listPanes(workspaceId);
    return panes.map((pane) => this.getPaneState(pane));
  }

  getPaneBuffer(paneId: string, lines?: number): { paneId: string; lines: string[]; raw: string } {
    const session = this.sessions.get(paneId);
    if (!session) {
      return { paneId, lines: [], raw: '' };
    }
    const tail = session.scrollback.getTail(lines);
    return {
      paneId,
      lines: tail.lines,
      raw: tail.raw,
    };
  }

  private emitStatus(session: PaneSession): void {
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
    const changed =
      session.state.status !== status ||
      session.state.statusSource !== source ||
      (detail !== undefined && session.state.statusDetail !== detail) ||
      session.state.stalled;

    session.state.status = status;
    session.state.statusSource = source;
    if (detail !== undefined) {
      session.state.statusDetail = detail;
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
    }

    if (changed) {
      this.emitStatus(session);
    }

    if (status === 'idle' || status === 'done') {
      this.flushIdleDeliveries(session);
    }
  }

  private resolveSpawnSpec(pane: PaneConfig): { command: string; args: string[] } {
    const preset = getAdapterPreset(pane.adapterId);
    const args: string[] = [];

    if (pane.command && pane.command.trim().length > 0) {
      const cmd = this.scanner.resolveCommand(pane.command) ?? pane.command;
      return {
        command: cmd,
        args: pane.args ? [...pane.args] : [],
      };
    }

    if (!preset || preset.command === 'auto' || pane.adapterId === 'shell') {
      const shellSpec = resolvePlatformShell(process.platform, process.env);
      const resolvedShell = this.scanner.resolveCommand(shellSpec.command) ?? shellSpec.command;
      return {
        command: resolvedShell,
        args: pane.args && pane.args.length > 0 ? [...pane.args] : [...shellSpec.args],
      };
    }

    args.push(...preset.defaultArgs);
    if (pane.permissionScope === 'read-only' && preset.readOnlyArgs) {
      args.push(...preset.readOnlyArgs);
    }
    if (pane.model && preset.modelFlag) {
      args.push(preset.modelFlag, pane.model);
    }
    if (pane.systemPrompt && preset.systemPromptFlag) {
      args.push(preset.systemPromptFlag, pane.systemPrompt);
    }
    if (pane.args && pane.args.length > 0) {
      args.push(...pane.args);
    }

    const resolvedCmd = this.scanner.resolveCommand(preset.command) ?? preset.command;
    return { command: resolvedCmd, args };
  }

  private buildPaneEnv(pane: PaneConfig, session: PaneSession, cwd: string): Record<string, string> {
    const preset = getAdapterPreset(pane.adapterId);
    const scopedEnv: Record<string, string | undefined> = {
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      [HOOK_ENV_VARS.DAEMON_URL]: this.daemonUrl,
      TWENTYFOUR_API_URL: this.daemonUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: pane.workspaceId,
      [HOOK_ENV_VARS.PANE_ID]: pane.id,
      [HOOK_ENV_VARS.PANE_ROLE]: pane.role,
      [HOOK_ENV_VARS.HOOK_TOKEN]: session.hookToken,
      [HOOK_ENV_VARS.WORKTREE_PATH]: cwd,
      ...(this.authToken ? { TWENTYFOUR_AUTH_TOKEN: this.authToken } : {}),
    };

    return mergeEnvWithPrependedPath(
      process.env,
      [preset?.env, scopedEnv, pane.env],
      this.cliBinDir,
      process.platform,
    );
  }

  startPane(workspaceId: string, paneId: string): PaneRuntimeState {
    const pane = this.store.getPaneInWorkspace(workspaceId, paneId);
    if (!pane) {
      throw new Error(`Pane ${paneId} not found in workspace ${workspaceId}`);
    }

    const session = this.getOrCreateSession(pane);
    if (session.ptyProcess && session.state.status !== 'exited') {
      return { ...session.state };
    }

    if (session.restartTimer) {
      clearTimeout(session.restartTimer);
      session.restartTimer = undefined;
    }

    const ws = this.store.getWorkspace(workspaceId);
    const requestedCwd = pane.cwd || ws?.repoPath || process.cwd();
    const cwd = existsSync(requestedCwd) ? requestedCwd : process.cwd();
    const { command, args } = this.resolveSpawnSpec(pane);
    const env = this.buildPaneEnv(pane, session, cwd);
    const spawnTarget = resolvePtySpawnCommand(command, args, process.platform, env);

    session.manualStop = false;
    session.oscParser.reset();

    const proc = pty.spawn(spawnTarget.file, spawnTarget.args, {
      name: 'xterm-256color',
      cols: session.state.cols || DEFAULT_PTY_COLS,
      rows: session.state.rows || DEFAULT_PTY_ROWS,
      cwd,
      env,
    });

    const now = new Date().toISOString();
    session.ptyProcess = proc;
    session.state = {
      ...session.state,
      name: pane.name,
      role: pane.role,
      adapterId: pane.adapterId,
      status: 'idle',
      statusSource: 'manual',
      pid: proc.pid,
      cwd,
      startedAt: now,
      exitedAt: undefined,
      exitCode: undefined,
      stalled: false,
      statusDetail: undefined,
    };

    this.emitStatus(session);

    proc.onData((chunk) => {
      if (session.ptyProcess !== proc) return;
      this.handlePtyOutput(session, chunk);
    });

    proc.onExit(({ exitCode }) => {
      if (session.ptyProcess !== proc) return;
      this.handlePtyExit(session, exitCode);
    });

    return { ...session.state };
  }

  private handlePtyOutput(session: PaneSession, chunk: string): void {
    const nowIso = new Date().toISOString();
    session.seq += 1;
    session.scrollback.append(chunk);
    session.state.lastOutputAt = nowIso;
    if (session.state.stalled) {
      session.state.stalled = false;
      this.emitStatus(session);
    }

    this.callbacks.onData?.({
      workspaceId: session.workspaceId,
      paneId: session.paneId,
      data: chunk,
      seq: session.seq,
      ts: nowIso,
    });

    const oscSignals = session.oscParser.feed(chunk);
    if (oscSignals.length > 0) {
      const latest = oscSignals[oscSignals.length - 1];
      this.updateStatus(session, latest.status, 'osc', latest.detail);
      return;
    }

    // Activity/silence heuristic: ignore pure whitespace/control bursts or immediate post-hook redraw
    const visible = chunk.replace(STRIP_ANSI_AND_OSC, '').trim();
    const withinExplicitGrace = Date.now() - session.lastExplicitStatusAtMs < 400;

    if (visible.length > 0 && !withinExplicitGrace) {
      if (session.state.status === 'idle' || session.state.status === 'done') {
        this.updateStatus(session, 'working', 'pty_activity');
      }
      if (session.state.status === 'working' && session.state.statusSource === 'pty_activity') {
        this.scheduleSilenceIdle(session);
      }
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
    if (session.silenceTimer) {
      clearTimeout(session.silenceTimer);
      session.silenceTimer = undefined;
    }

    session.ptyProcess = undefined;
    session.state.pid = undefined;
    session.state.exitedAt = new Date().toISOString();
    session.state.exitCode = exitCode;
    session.state.stalled = false;
    session.state.status = 'exited';
    session.state.statusSource = 'exit';

    this.cancelPendingDeliveries(session, 'Pane exited before delivery');
    this.emitStatus(session);

    if (session.manualStop || this.stopped) {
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
          this.startPane(session.workspaceId, session.paneId);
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

    if (session.restartTimer) {
      clearTimeout(session.restartTimer);
      session.restartTimer = undefined;
    }
    if (session.silenceTimer) {
      clearTimeout(session.silenceTimer);
      session.silenceTimer = undefined;
    }
    if (session.draftExpiryTimer) {
      clearTimeout(session.draftExpiryTimer);
      session.draftExpiryTimer = undefined;
    }

    this.cancelPendingDeliveries(session, 'Pane stopped');

    const proc = session.ptyProcess;
    session.ptyProcess = undefined;
    if (proc) {
      try {
        proc.kill();
      } catch {
        // ignore if already exited
      }
    }

    session.state.pid = undefined;
    session.state.status = 'exited';
    session.state.statusSource = 'manual';
    session.state.exitedAt = new Date().toISOString();
    session.state.stalled = false;
    this.emitStatus(session);

    return { ...session.state };
  }

  restartPane(workspaceId: string, paneId: string): PaneRuntimeState {
    this.stopPane(workspaceId, paneId);
    const session = this.sessions.get(paneId);
    if (session) {
      session.state.restartCount += 1;
    }
    return this.startPane(workspaceId, paneId);
  }

  removePaneSession(workspaceId: string, paneId: string): void {
    const session = this.sessions.get(paneId);
    if (!session) return;
    session.manualStop = true;
    if (session.restartTimer) clearTimeout(session.restartTimer);
    if (session.silenceTimer) clearTimeout(session.silenceTimer);
    if (session.draftExpiryTimer) clearTimeout(session.draftExpiryTimer);
    this.cancelPendingDeliveries(session, 'Pane deleted');
    try {
      session.ptyProcess?.kill();
    } catch {
      // ignore
    }
    this.sessions.delete(paneId);
  }

  stopWorkspacePanes(workspaceId: string): void {
    for (const session of [...this.sessions.values()]) {
      if (session.workspaceId === workspaceId) {
        this.removePaneSession(workspaceId, session.paneId);
      }
    }
  }

  interruptPane(workspaceId: string, paneId: string): PaneRuntimeState {
    const pane = this.store.getPaneInWorkspace(workspaceId, paneId);
    if (!pane) {
      throw new Error(`Pane ${paneId} not found in workspace ${workspaceId}`);
    }
    const session = this.getOrCreateSession(pane);
    if (session.ptyProcess) {
      session.ptyProcess.write('\x03');
    }
    return { ...session.state };
  }

  resize(paneId: string, cols: number, rows: number): void {
    const session = this.sessions.get(paneId);
    if (!session) return;
    const safeCols = Math.max(10, Math.min(500, Math.floor(cols)));
    const safeRows = Math.max(4, Math.min(200, Math.floor(rows)));
    session.state.cols = safeCols;
    session.state.rows = safeRows;
    if (session.ptyProcess) {
      try {
        session.ptyProcess.resize(safeCols, safeRows);
      } catch {
        // ignore transient resize errors
      }
    }
  }

  writeInput(paneId: string, data: string, fromHuman = true): boolean {
    const session = this.sessions.get(paneId);
    if (!session || !session.ptyProcess) return false;

    if (fromHuman) {
      const ws = this.store.getWorkspace(session.workspaceId);
      const draftWaitMs = ws?.draftWaitMs ?? 15_000;
      const nowMs = Date.now();
      session.state.lastHumanInputAt = new Date(nowMs).toISOString();
      if (draftWaitMs > 0) {
        session.state.draftProtectedUntil = new Date(nowMs + draftWaitMs).toISOString();
        if (session.draftExpiryTimer) {
          clearTimeout(session.draftExpiryTimer);
        }
        session.draftExpiryTimer = setTimeout(() => {
          session.draftExpiryTimer = undefined;
          if (!isDraftShieldActive(session.state.lastHumanInputAt, draftWaitMs)) {
            session.state.draftProtectedUntil = undefined;
            this.emitStatus(session);
          }
        }, draftWaitMs + 25);
        session.draftExpiryTimer.unref();
      }
      this.emitStatus(session);
    }

    session.ptyProcess.write(data);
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
   * Delivers an automated message/handoff to a PTY pane while respecting both
   * the Human-Typing Shield (`draftWaitMs`) and optional `waitForIdle`.
   */
  sendAutomatedMessage(opts: AutomatedSendOptions): {
    deliveryStatus: HandoffDeliveryStatus;
    deliveredAt?: string;
    error?: string;
  } {
    const pane = this.store.getPaneInWorkspace(opts.workspaceId, opts.paneId);
    if (!pane) {
      const res = {
        deliveryStatus: 'failed' as const,
        error: `Pane ${opts.paneId} not found`,
      };
      opts.onUpdate(res);
      return res;
    }

    const session = this.getOrCreateSession(pane);
    if (!session.ptyProcess || session.state.status === 'exited') {
      const res = {
        deliveryStatus: 'queued' as const,
        error: 'Pane is not currently running',
      };
      opts.onUpdate(res);
      return res;
    }

    const pending: PendingDelivery = {
      handoffId: opts.handoffId,
      paneId: opts.paneId,
      workspaceId: opts.workspaceId,
      text: opts.text,
      submit: opts.submit ?? true,
      respectDraftShield: opts.respectDraftShield ?? true,
      waitForIdle: opts.waitForIdle ?? false,
      idleTimeoutMs: opts.idleTimeoutMs ?? 30_000,
      createdAtMs: Date.now(),
      onUpdate: opts.onUpdate,
    };

    return this.attemptDelivery(session, pending, true);
  }

  private attemptDelivery(
    session: PaneSession,
    pending: PendingDelivery,
    isInitialCall: boolean,
  ): { deliveryStatus: HandoffDeliveryStatus; deliveredAt?: string; error?: string } {
    if (!session.ptyProcess || session.state.status === 'exited') {
      this.cleanupPending(session, pending);
      const res = { deliveryStatus: 'failed' as const, error: 'Pane exited before delivery' };
      pending.onUpdate(res);
      return res;
    }

    const ws = this.store.getWorkspace(session.workspaceId);
    const draftWaitMs = ws?.draftWaitMs ?? 15_000;

    // 1. Check Human-Typing Shield
    if (
      pending.respectDraftShield &&
      isDraftShieldActive(session.state.lastHumanInputAt, draftWaitMs)
    ) {
      const remainingMs = getDraftShieldRemainingMs(session.state.lastHumanInputAt, draftWaitMs);
      session.pendingDeliveries.add(pending);
      if (pending.timer) clearTimeout(pending.timer);
      pending.timer = setTimeout(() => {
        pending.timer = undefined;
        this.attemptDelivery(session, pending, false);
      }, remainingMs + 25);
      pending.timer.unref();

      const res = { deliveryStatus: 'waiting_draft_shield' as const };
      if (!isInitialCall) pending.onUpdate(res);
      return res;
    }

    // 2. Check waitForIdle
    if (
      pending.waitForIdle &&
      session.state.status !== 'idle' &&
      session.state.status !== 'done'
    ) {
      session.pendingDeliveries.add(pending);
      if (!pending.idleTimer) {
        const elapsed = Date.now() - pending.createdAtMs;
        const remainingTimeout = Math.max(50, pending.idleTimeoutMs - elapsed);
        pending.idleTimer = setTimeout(() => {
          pending.idleTimer = undefined;
          if (session.pendingDeliveries.has(pending)) {
            this.cleanupPending(session, pending);
            pending.onUpdate({
              deliveryStatus: 'failed',
              error: `Timed out waiting for pane ${session.paneId} to become idle`,
            });
          }
        }, remainingTimeout);
        pending.idleTimer.unref();
      }
      const res = { deliveryStatus: 'waiting_idle' as const };
      if (!isInitialCall) pending.onUpdate(res);
      return res;
    }

    // 3. Deliver text directly into the interactive PTY
    this.cleanupPending(session, pending);
    const pane = this.store.getPane(session.paneId);
    const preset = pane ? getAdapterPreset(pane.adapterId) : undefined;
    const submitDelayMs = preset?.promptSubmitDelayMs ?? 40;

    session.ptyProcess.write(pending.text);
    if (pending.submit) {
      if (submitDelayMs <= 0) {
        session.ptyProcess.write('\r');
      } else {
        const proc = session.ptyProcess;
        const submitTimer = setTimeout(() => {
          if (session.ptyProcess === proc) {
            try {
              proc.write('\r');
            } catch {
              // ignore if exited right after write
            }
          }
        }, submitDelayMs);
        submitTimer.unref();
      }
    }

    const deliveredAt = new Date().toISOString();
    const res = { deliveryStatus: 'delivered' as const, deliveredAt };
    pending.onUpdate(res);
    return res;
  }

  private flushIdleDeliveries(session: PaneSession): void {
    for (const pending of [...session.pendingDeliveries]) {
      if (!pending.timer) {
        this.attemptDelivery(session, pending, false);
      }
    }
  }

  private cleanupPending(session: PaneSession, pending: PendingDelivery): void {
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }
    if (pending.idleTimer) {
      clearTimeout(pending.idleTimer);
      pending.idleTimer = undefined;
    }
    session.pendingDeliveries.delete(pending);
  }

  private cancelPendingDeliveries(session: PaneSession, reason: string): void {
    for (const pending of [...session.pendingDeliveries]) {
      this.cleanupPending(session, pending);
      pending.onUpdate({
        deliveryStatus: 'cancelled',
        error: reason,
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
      const ws = this.store.getWorkspace(session.workspaceId);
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
      this.removePaneSession(session.workspaceId, session.paneId);
    }
  }
}
