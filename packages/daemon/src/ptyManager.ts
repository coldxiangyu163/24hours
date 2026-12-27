import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type * as NodePty from 'node-pty';
import type { EnsureCliShimResult } from '@24hours/cli/install';
import {
  BRACKETED_PASTE,
  orderId,
  DEFAULT_PTY_COLS,
  DEFAULT_PTY_ROWS,
  SHELL_PROMPT_REJECTED,
  HOOK_ENV_VARS,
  assessSpawnCarrier,
  formatBlockedPaneDeliveryError,
  getAdapterPreset,
  getDraftShieldRemainingMs,
  isDraftShieldActive,
  isPaneBlockedForAutomatedDelivery,
  isValidPtySize,
  resolvePanePromptPreview,
  resolvePlatformShell,
  stripAnsi,
  type HookEventPayload,
  type PaneBufferReadMode,
  type PaneBufferResponse,
  type PaneConfig,
  type PanePromptCarrierStatus,
  type PaneRuntimeState,
  type PaneStatus,
  type QueuedHandoff,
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
import { randomToken } from './execUtil.js';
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
import {
  BracketedPasteTracker,
  OscStreamParser,
  isTerminalProtocolResponse,
  normalizeStatusWord,
} from './pty/oscParser.js';
import {
  AUTH_LOGIN_PROMPT_DETAIL,
  CONTROL_CHARS_RE,
  HAS_CSI_CURSOR_RE,
  appendRecentPromptText,
  classifyPtyWaitingRecovery,
  detectInteractivePromptWaiting,
  endsWithIdleInputBar,
  extractCleanPromptChunk,
  isIdleInputBarLine,
  isInteractivePromptOptionLine,
} from './pty/promptDetector.js';
import {
  AGY_DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES,
  CANCEL_INPUT_CLEANUP_PRE_DELAY_MS,
  CANCEL_INPUT_CLEANUP_SETTLE_MS,
  CONTINUATION_PATH_OR_ID_CHAR_RE,
  DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES,
  DEFAULT_AUTOMATED_WRITE_CHUNK_DELAY_MS,
  DEFAULT_DELIVERY_VERIFY_MS,
  DEFAULT_INLINE_AUTOMATED_MAX_BYTES,
  DEFAULT_INLINE_AUTOMATED_MAX_LINES,
  MAX_DEGRADED_POINTER_BYTES,
  MAX_OMP_ECHOED_ENTER_RETRIES,
  MAX_OMP_UNSEEN_ENTER_RETRIES,
  MAX_VERIFICATION_COALESCE_BYTES,
  analyzeVerificationOutput,
  buildDegradedHandoffPointerPrompt,
  buildProactiveHandoffPointerPrompt,
  computePromptSubmitDelayMs,
  extractVisibleTextForVerification,
  formatAutomatedPtyPayload,
  ShellDraft,
  isOmpOrPiAdapter,
  isPotentialTuiStatusFragment,
  persistHandoffFallbackFile,
  resolveHandoffFallbackFilePath,
  shouldOffloadAutomatedDeliveryToFile,
  splitAutomatedPtyPayload,
  type AutomatedSendOptions,
  type AutomatedSendUpdate,
  type DeliveryFallbackRetryInfo,
  type DeliveryUnacknowledgedInfo,
} from './pty/automatedDelivery.js';
import { EraseSavedLinesFilter, ScrollbackBuffer } from './pty/scrollback.js';
import {
  computePaneStartupConfigSignature,
  ensureClaudeScopedHookSettings,
  ensureCliShim,
  ensureDarwinSpawnHelperExecutableOnce,
  ensureGitPrePushHook,
  ensurePanePromptRuleDir,
  escapePosixSingleQuotes,
  interactiveShell,
  shellAlignmentCommand,
  type InteractiveShell,
  extractAgyConversationIdFromLog,
  extractCapturedSessionIdFromOutput,
  hasExplicitUuidSessionOnDisk,
  hasSavedSessionFiles,
  isCanonicalPathInsideOrEqual,
  isCapturedSessionResumable,
  isEphemeralTaskWorktreePath,
  isPathInsideOrEqual,
  mergeEnvWithPrependedPath,
  readDescendantProcessCwds,
  readLogFileTail,
  readProcessChildren,
  readProcessCwd,
  readProcessTreeCwds,
  realpathOrResolve,
  resolvePaneLogFilePath,
  resolvePanePromptRuleDir,
  resolvePaneSessionDir,
  resolvePtySpawnCommand,
  sanitizePathSegment,
  supportsLiveProcessTreeProbe,
  usesWorktreeProcessCwd,
  type ProcessTreeCwds,
  type SessionStoreLookup,
} from './pty/platformHelpers.js';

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

export {
  BracketedPasteTracker,
  OscStreamParser,
  isTerminalProtocolResponse,
  type OscStatusSignal,
} from './pty/oscParser.js';

export {
  classifyPtyWaitingRecovery,
  collapseCarriageReturns,
  detectInteractivePromptWaiting,
  isTuiIdleStatusChromeLine,
} from './pty/promptDetector.js';

export {
  AGY_DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES,
  DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES,
  DEFAULT_AUTOMATED_WRITE_CHUNK_DELAY_MS,
  DEFAULT_DELIVERY_VERIFY_MS,
  DEFAULT_INLINE_AUTOMATED_MAX_BYTES,
  DEFAULT_INLINE_AUTOMATED_MAX_LINES,
  MAX_DEGRADED_POINTER_BYTES,
  buildDegradedHandoffPointerPrompt,
  buildProactiveHandoffPointerPrompt,
  computePromptSubmitDelayMs,
  formatAutomatedPtyPayload,
  isSubstantiveNonEchoOutput,
  persistHandoffFallbackFile,
  resolveHandoffFallbackFilePath,
  shouldBracketAutomatedPtyPayload,
  shouldOffloadAutomatedDeliveryToFile,
  splitAutomatedPtyPayload,
  type AutomatedSendOptions,
  type AutomatedSendUpdate,
  type DeliveryFallbackRetryInfo,
  type DeliveryUnacknowledgedInfo,
  type ShouldOffloadAutomatedDeliveryOptions,
} from './pty/automatedDelivery.js';

export { EraseSavedLinesFilter, ScrollbackBuffer } from './pty/scrollback.js';

export {
  claudeSessionFileExists,
  codexSessionFileExists,
  computePaneStartupConfigSignature,
  ensureClaudeScopedHookSettings,
  ensureCliShim,
  ensureDarwinSpawnHelperExecutable,
  ensureGitPrePushHook,
  ensurePanePromptRuleDir,
  extractAgyConversationIdFromLog,
  extractCapturedSessionIdFromOutput,
  geminiSessionFileExists,
  hasExplicitUuidSessionOnDisk,
  hasSavedSessionFiles,
  injectGitHooksPathEnv,
  isCapturedSessionResumable,
  mergeEnvWithPrependedPath,
  resolveDarwinLsofExecutable,
  resolveDefaultCliEntryPath,
  resolvePaneLogFilePath,
  resolvePanePromptRuleDir,
  resolvePaneSessionDir,
  resolvePtySpawnCommand,
  type EnsureDarwinSpawnHelperOptions,
  type ResolveDarwinLsofOptions,
} from './pty/platformHelpers.js';

const require = createRequire(import.meta.url);
const pty = require('node-pty') as typeof NodePty;

const PANE_SIZE_SAVE_DELAY_MS = 1_000;
const DEFAULT_SILENCE_IDLE_MS = 3_000;
const DEFAULT_STALL_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_RESTART_BACKOFF_BASE_MS = 1_000;
// An exit this soon after launch counts as a quick exit. A launch that fails the same way every time
// (bad arguments, a session that can't be resumed) would otherwise auto-restart forever.
const AUTO_RESTART_QUICK_EXIT_MS = 15_000;
// Windows 的 ConPTY 连上数据管道才给出 PID；node-pty 没有公开的就绪事件，spawn 后按这个间隔读 proc.pid，最多读这么多次
const LATE_PID_POLL_MS = 100;
const LATE_PID_POLL_MAX_ATTEMPTS = 100;
const AUTO_RESTART_MAX_QUICK_EXITS = 5;
const AUTO_RESTART_MAX_DELAY_MS = 30_000;

/**
 * Delay before an automatic restart. It doubles with each quick exit in a row and drops back to `baseMs`
 * once the pane has run longer than AUTO_RESTART_QUICK_EXIT_MS, so a pane that rarely crashes restarts promptly.
 */
export function autoRestartDelayMs(baseMs: number, quickExitStreak: number): number {
  return Math.min(AUTO_RESTART_MAX_DELAY_MS, baseMs * 2 ** Math.max(0, quickExitStreak - 1));
}

const EXPLICIT_STATUS_GRACE_MS = 400;
const DRAFT_STATUS_THROTTLE_MS = 1_000;
const SESSION_LOG_CAPTURE_INTERVAL_MS = 1_500;
export const RESIZE_REDRAW_GRACE_MS = 600;

interface PendingDelivery {
  explicitReceipt?: boolean;
  generatedPrompt?: boolean;
  handoffId: string;
  paneId: string;
  workspaceId: string;
  recipient: Pick<PaneConfig, 'adapterId' | 'role'>;
  taskId?: string;
  taskContext?: AutomatedSendOptions['taskContext'];
  onWriteStart?: (deferred: boolean) => void;
  onWriteFinished?: () => void;
  text: string;
  submit: boolean;
  respectDraftShield: boolean;
  allowWhenBlocked: boolean;
  waitForIdle: boolean;
  idleTimeoutMs: number;
  draftTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  update?: AutomatedSendUpdate;
  publishingUpdate?: boolean;
  deferredUpdates?: AutomatedSendUpdate[];
  isDegradedFallback?: boolean;
  fallbackPath?: string;
  originalPending?: PendingDelivery;
  unacknowledgedReported?: boolean;
  echoText?: string;
  sawPromptEcho?: boolean;
  echoContinuationTail?: string;
  echoContinuationMidToken?: boolean;
  lastWrappedEchoTail?: string;
  lastWrappedEchoMidToken?: boolean;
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
  adapterId: string;
  attempt: 'primary' | 'fallback';
  startExplicitActivitySeq: number;
  enterRetryCount: number;
  sawPromptEcho: boolean;
  echoContinuationTail: string;
  echoContinuationMidToken: boolean;
  lastWrappedEchoTail: string;
  lastWrappedEchoMidToken: boolean;
  fallbackPath?: string;
  echoReference: string;
  timer: NodeJS.Timeout;
  pendingChunkBuf: string;
  coalesceTimer?: NodeJS.Timeout;
}

type PaneDimensions = Pick<PaneRuntimeState, 'cols' | 'rows'>;

const OSC_IDLE_PROMPT_COALESCE_MS = 60;
const AUTH_WAITING_LINE_BUF_LIMIT = 2_048;
const AUTH_TYPED_LINE_LIMIT = 512;
const AUTH_INPUT_ECHO_GRACE_MS = 2_500;

interface PendingOscIdleCoalesce {
  status: 'idle' | 'done';
  detail?: string;
  timer: NodeJS.Timeout;
}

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
  lastAdapter?: string;
  interactiveShell?: InteractiveShell;
  commandPrompt?: boolean;
  aligned?: PendingDelivery;
  shellDraft: ShellDraft;
  alignment?: { pending: PendingDelivery; marker: string; tail: string; timer: NodeJS.Timeout };
  captureTail: string;
  workingSinceMs: number;
  stoppedQueueDue?: number;
  /** Consecutive exits within AUTO_RESTART_QUICK_EXIT_MS of launch; reset by any longer run. */
  quickExitStreak: number;
  /**
   * 丢掉过没保存的会话号（captured_id）：抓到新会话号之前，每次启动（自动重启也算）都全新开始，
   * 不按 resume 退回 `resume --last`，那样可能接上同目录里一个无关的会话
   */
  startFreshUntilCaptured: boolean;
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
  pendingOscIdle?: PendingOscIdleCoalesce;
  authWaitingLineBuf: string;
  authTypedLine: string;
  lastSubmittedAuthInput?: { text: string; atMs: number };
  logFilePath?: string;
  silenceTimer?: NodeJS.Timeout;
  draftShieldTimer?: NodeJS.Timeout;
  restartTimer?: NodeJS.Timeout;
  latePidTimer?: NodeJS.Timeout;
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
    /** True when this exit schedules an automatic restart. */
    autoRestart: boolean;
    /** True when the pane has auto-restart on but it was stopped after too many quick exits in a row. */
    autoRestartSuspended: boolean;
    quickExitCount: number;
    restartCount: number;
  }) => void;
  /**
   * 进程在终端就绪前就退出了：Windows 的 ConPTY 连不上数据管道时，node-pty 一直没给出 PID 就上报退出。
   * 报成启动失败，代替 onUnexpectedExit；一律计入连续快速退出，退避重试和熔断照常，字段同 onUnexpectedExit。
   */
  onExitedBeforeReady?: (info: {
    workspaceId: string;
    paneId: string;
    paneName: string;
    exitCode: number;
    autoRestart: boolean;
    autoRestartSuspended: boolean;
    quickExitCount: number;
    restartCount: number;
  }) => void;
  /** An automatic restart scheduled by `onUnexpectedExit` could not launch the pane. */
  onAutoRestartFailed?: (info: {
    workspaceId: string;
    paneId: string;
    paneName: string;
    error: string;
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

export interface ResolvedPaneSpawnSpec {
  command: string;
  args: string[];
  settingsPath?: string;
  promptRuleDir?: string;
  sessionDir?: string;
  logFilePath?: string;
  sessionId?: string;
  promptCarrier?: PanePromptCarrierStatus;
}

export interface ResolveSpawnSpecOptions {
  resume?: boolean;
  hasSiblingInSameCwd?: boolean;
  sessionDirHasFiles?: boolean;
  persistedSessionExists?: boolean;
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
    if (!opts.taskId) delete merged[HOOK_ENV_VARS.TASK_ID];
    delete merged[HOOK_ENV_VARS.BRANCH_NAME];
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

  /**
   * Preflights the exact launch command line for a newly-created pane without
   * spawning a PTY, so create-with-start routes can fail (and roll back) before
   * broadcasting a successful workspace update or emitting PTY status events.
   */
  preflightPaneStart(pane: PaneConfig): void {
    const session = this.getOrCreateSession(pane);
    const launch = this.resolvePaneLaunchInputs(pane, session, {
      resume: false,
      persistSessionMutations: false,
    });
    const { env: baseEnv } = this.buildPaneEnvWithMeta(launch.pane, session, launch.cwd);
    const shellWired = applyManagedShellInit(
      launch.spawnSpec.command,
      launch.spawnSpec.args,
      baseEnv,
      this.managedShellInit,
      this.cliBinDir,
      this.platform,
    );
    const spawnTarget = resolvePtySpawnCommand(
      shellWired.command,
      shellWired.args,
      this.platform,
      shellWired.env,
    );
    this.assertLaunchCarrier(spawnTarget.file, spawnTarget.args, pane.id);
  }

  private resolvePaneLaunchInputs(
    pane: PaneConfig,
    session: PaneSession,
    options: { resume?: boolean; persistSessionMutations: boolean },
  ): { pane: PaneConfig; cwd: string; spawnSpec: ResolvedPaneSpawnSpec } {
    const preset = getAdapterPreset(pane.adapterId);
    let launchPane = pane;
    if (preset?.sessionIsolationMode === 'explicit_uuid' && launchPane.persistent && !launchPane.sessionId) {
      const generatedId = randomUUID();
      launchPane = options.persistSessionMutations
        ? (this.store.setPaneSessionId(launchPane.id, generatedId) ?? {
            ...launchPane,
            sessionId: generatedId,
          })
        : { ...launchPane, sessionId: generatedId };
    }
    const cwd = this.resolveEffectiveStartCwd(launchPane, session, 'start');
    let sessionOnDisk = this.paneSessionOnDisk(launchPane, cwd);
    let startFreshUntilCaptured = session.startFreshUntilCaptured;
    if (preset?.sessionIsolationMode === 'captured_id' && launchPane.sessionId && !sessionOnDisk) {
      launchPane = options.persistSessionMutations
        ? (this.store.setPaneSessionId(launchPane.id, null) ?? {
            ...launchPane,
            sessionId: undefined,
          })
        : { ...launchPane, sessionId: undefined };
      sessionOnDisk = undefined;
      startFreshUntilCaptured = true;
      if (options.persistSessionMutations) session.startFreshUntilCaptured = true;
    } else if (launchPane.sessionId) {
      startFreshUntilCaptured = false;
      if (options.persistSessionMutations) session.startFreshUntilCaptured = false;
    }
    const hasSiblingInSameCwd = this.hasSiblingPaneInSameCwd(launchPane, cwd);
    const hasPersisted = this.hasPersistedPaneSession(launchPane, sessionOnDisk);
    const shouldResume = startFreshUntilCaptured
      ? false
      : (options.resume ??
        ((session.lastAdapter === launchPane.adapterId && session.lastLaunch?.cwd === cwd) ||
          hasPersisted));
    const spawnSpec = this.resolveSpawnSpecForPane(launchPane, {
      resume: shouldResume,
      ...(hasSiblingInSameCwd ? { hasSiblingInSameCwd: true } : {}),
      ...(sessionOnDisk !== undefined ? { persistedSessionExists: sessionOnDisk } : {}),
    });
    return { pane: launchPane, cwd, spawnSpec };
  }

  private assertLaunchCarrier(
    spawnFile: string,
    spawnArgs: string[] | string,
    paneId: string,
  ): void {
    const carrierAssessment = assessSpawnCarrier({
      platform: this.platform,
      spawnFile,
      spawnArgs,
    });
    if (carrierAssessment.ok) return;
    throw new DaemonHttpError(
      400,
      'PROMPT_CARRIER_LIMIT_EXCEEDED',
      `Prompt launch arguments exceed the ${carrierAssessment.carrier} limit on ${carrierAssessment.platform}: ${carrierAssessment.used} ${carrierAssessment.unit} > ${carrierAssessment.limit} ${carrierAssessment.unit}. The prompt configuration is preserved; shorten the composed guidance before starting this pane.`,
      {
        paneId,
        carrier: carrierAssessment,
        message:
          'The full prompt configuration was preserved; no truncation was applied and the pane was not started.',
      },
    );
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
        shellDraft: new ShellDraft(),
        captureTail: '',
        workingSinceMs: 0,
        quickExitStreak: 0,
        startFreshUntilCaptured: false,
        worktreePath: null,
        lastExplicitStatusAtMs: 0,
        explicitActivitySeq: 0,
        lastPromptSubmitAtMs: 0,
        lastResizeAtMs: 0,
        lastResizeAfterSubmit: false,
        lastDraftStatusBroadcastAt: 0,
        recentCleanText: '',
        trustPromptAlerted: false,
        authWaitingLineBuf: '',
        authTypedLine: '',
        pendingDeliveries: new Set(),
        submitQueue: new Set(),
        stoppedQueue: [],
      };
      this.sessions.set(pane.id, session);
    } else {
      session.state.name = pane.name;
      session.state.role = pane.role;
      if (!session.ptyProcess) {
        session.state.adapterId = pane.adapterId;
        session.state.sessionId = pane.sessionId;
      }
      session.state.needsRestart = this.computeSessionNeedsRestart(session, pane);
    }
    if (!session.ptyProcess && (!session.worktreePath || !usesWorktreeProcessCwd(pane))) {
      session.state.cwd = this.resolveStablePaneBaseCwd(pane);
    }
    return session;
  }

  private computeSessionNeedsRestart(session: PaneSession, pane: PaneConfig): boolean {
    if (!session.ptyProcess || !session.launchedConfigSignature) {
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
    if (!session.ptyProcess) {
      session.state.adapterId = pane.adapterId;
      session.state.sessionId = pane.sessionId;
    }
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

  workspaceScrollbackBytes(workspaceId: string): number {
    let bytes = 0;
    for (const session of this.sessions.values()) {
      if (session.workspaceId === workspaceId) bytes += session.scrollback.byteLength;
    }
    return bytes;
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
        if (!existing.ptyProcess) {
          existing.state.adapterId = pane.adapterId;
          existing.state.sessionId = pane.sessionId;
        }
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
    return Boolean(session && session.ptyProcess);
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

  private pendingEntries(session: PaneSession) {
    return [...session.stoppedQueue, ...session.pendingDeliveries, ...session.submitQueue];
  }

  private canWithdraw(session: PaneSession, pending: PendingDelivery): boolean {
    // Alignment may already have sent a shell command. A degraded retry is
    // part of a previous write, even if it happens to be waiting again.
    return !pending.originalPending && !pending.isDegradedFallback && !pending.publishingUpdate &&
      session.alignment?.pending !== pending && session.aligned !== pending &&
      session.activeWrite?.pending !== pending && session.activeSubmitPending !== pending &&
      session.deliveryVerification?.pending !== pending;
  }

  private syncPendingCount(session: PaneSession): void {
    const count = session.pendingDeliveries.size + session.submitQueue.size + session.stoppedQueue.length;
    if ((session.state.pendingHandoffCount ?? 0) === count) return;
    session.state.pendingHandoffCount = count;
    this.emitStatus(session);
  }

  listQueuedHandoffs(workspaceId: string, paneId: string): QueuedHandoff[] {
    const session = this.sessions.get(paneId);
    if (!session || session.workspaceId !== workspaceId) return [];
    const waiting = new Map(this.pendingEntries(session).map(pending => [pending.handoffId, pending]));
    if (!waiting.size) return [];
    return this.store.queuedHandoffs(workspaceId, paneId).flatMap(item => {
      const pending = waiting.get(item.id);
      if (!pending) return [];
      const text = pending.taskContext?.shellText ?? pending.text;
      const preview = text.length > 320 ? text.slice(0, 320).replace(/[\uD800-\uDBFF]$/, '') + '…' : text;
      return [{ ...item, preview, previewTruncated: text.length > 320, canWithdraw: this.canWithdraw(session, pending) }];
    });
  }

  /** A single, not-yet-written message. Never interrupt or clean up terminal input. */
  withdrawQueuedHandoff(workspaceId: string, paneId: string, handoffId: string) {
    const session = this.sessions.get(paneId);
    if (!session || session.workspaceId !== workspaceId) return;
    const pending = this.pendingEntries(session).find(item => item.handoffId === handoffId);
    if (!pending || !this.canWithdraw(session, pending)) return;
    // No yield or callback between the guarded SQLite update and detachment.
    // A failed write leaves the original queue and its timers intact.
    const receipt = this.store.withdrawHandoff(workspaceId, paneId, handoffId);
    if (!receipt) return;
    this.clearPendingDeliveryTimers(pending);
    session.pendingDeliveries.delete(pending);
    session.submitQueue.delete(pending);
    const index = session.stoppedQueue.indexOf(pending);
    if (index !== -1) session.stoppedQueue.splice(index, 1);
    if (!session.stoppedQueue.length && session.stoppedQueueFlushTimer) {
      clearTimeout(session.stoppedQueueFlushTimer);
      session.stoppedQueueFlushTimer = undefined;
      session.stoppedQueueDue = undefined;
    }
    this.syncPendingCount(session);
    this.drainPendingDeliveries(session);
    return receipt;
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

  private clearPendingOscIdle(session: PaneSession): void {
    if (session.pendingOscIdle) {
      clearTimeout(session.pendingOscIdle.timer);
      session.pendingOscIdle = undefined;
    }
  }

  private clearAuthWaitingBuffers(session: PaneSession): void {
    session.authWaitingLineBuf = '';
    session.authTypedLine = '';
    session.lastSubmittedAuthInput = undefined;
  }

  private recordHumanAuthInput(session: PaneSession, rawData: string): void {
    if (!rawData) return;
    // Strip ANSI escape sequences (e.g. arrow keys, bracketed paste framing) before inspecting typed chars
    const stripped = stripAnsi(rawData);
    const beforeNewline = stripped.split(/[\r\n]/, 1)[0] ?? '';
    for (const ch of beforeNewline) {
      const code = ch.charCodeAt(0);
      if (code === 0x7f || code === 0x08) {
        // Backspace / DEL
        session.authTypedLine = session.authTypedLine.slice(0, -1);
      } else if (code === 0x15 || code === 0x03) {
        // Ctrl+U / Ctrl+C clears current line
        session.authTypedLine = '';
      } else if (code >= 0x20 && code !== 0x7f) {
        if (session.authTypedLine.length < AUTH_TYPED_LINE_LIMIT) {
          session.authTypedLine += ch;
        }
      }
    }
  }

  private updateStatus(
    session: PaneSession,
    status: PaneStatus,
    source: StatusSignalSource,
    detail?: string,
  ): void {
    this.clearPendingOscIdle(session);
    const prevStatus = session.state.status;
    const clearStaleWaitingDetail =
      prevStatus === 'waiting_input' && status !== 'waiting_input' && detail === undefined;
    const nextDetail =
      detail !== undefined
        ? detail
        : clearStaleWaitingDetail
          ? undefined
          : session.state.statusDetail;
    const changed =
      prevStatus !== status ||
      session.state.statusSource !== source ||
      session.state.statusDetail !== nextDetail ||
      session.state.stalled;

    session.state.status = status;
    if (status === 'working' && prevStatus !== status) session.workingSinceMs = Date.now();
    session.state.statusSource = source;
    session.state.statusDetail = nextDetail;
    if (status !== 'waiting_input' || nextDetail !== AUTH_LOGIN_PROMPT_DETAIL) {
      this.clearAuthWaitingBuffers(session);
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
    if (status !== 'waiting_input') {
      session.trustPromptAlerted = false;
    }
    if (source === 'hook' || source === 'osc' || source === 'manual') {
      session.lastExplicitStatusAtMs = Date.now();
      if (status !== 'waiting_input') {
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
      const shellSpec = resolvePlatformShell(this.platform, process.env);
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
          const existsOnDisk = options.persistedSessionExists ?? this.paneSessionOnDisk(pane) === true;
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
            // A captured ID whose session was never saved can't be resumed. Launch fresh rather than falling
            // back to the shared `resume --last` / `-c`, which would attach to an unrelated session in this cwd.
            const resumable = options.persistedSessionExists ?? this.paneSessionOnDisk(pane) === true;
            if (resumable) {
              sessionId = pane.sessionId;
              if (preset.resumePlacement === 'subcommand') {
                subcommandResumeArgs.push('resume', pane.sessionId);
              } else if (preset.resumeByIdFlag) {
                flagResumeArgs.push(preset.resumeByIdFlag, pane.sessionId);
              }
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

    // 7. System prompt (`flag`, `codex_config`, or `rule_dir`) — global/workspace/role guidance + language
    let promptRuleDir: string | undefined;
    let promptCarrier: PanePromptCarrierStatus | undefined;
    if (pane.adapterId !== 'shell') {
      const workspace = this.store.getWorkspace(pane.workspaceId);
      const globalPreferences = this.store.getCollaborationPreferences();
      const promptPreview = resolvePanePromptPreview({
        customSystemPrompt: pane.systemPrompt,
        promptMode: pane.promptMode,
        role: pane.role,
        paneId: pane.id,
        paneName: pane.name,
        peerPanes: workspace?.panes,
        agentLanguage: workspace?.agentLanguage,
        globalGuidance: globalPreferences.collaborationGuidance,
        projectGuidance: workspace?.projectGuidance,
        inheritGlobalGuidance: workspace?.inheritGlobalGuidance,
        adapterId: pane.adapterId,
        platform: this.platform,
        command: resolvedCmd,
      });
      promptCarrier = promptPreview.promptCarrier;
      const promptText = promptPreview.effectivePrompt.trim();
      const injectionMode = promptPreview.adapterSupport.injectionMode;
      if (promptText.length > 0 && injectionMode) {
        if (injectionMode === 'codex_config') {
          const configKey = preset.systemPromptConfigKey || 'developer_instructions';
          args.push('-c', `${configKey}=${JSON.stringify(promptText)}`);
        } else if (injectionMode === 'rule_dir' && preset.systemPromptFlag) {
          promptRuleDir = ensurePanePromptRuleDir(this.dataDir, pane.id, promptText);
          args.push(preset.systemPromptFlag, promptRuleDir);
        } else if (injectionMode === 'flag' && preset.systemPromptFlag) {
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
      ...(promptCarrier ? { promptCarrier } : {}),
    };
  }

  private resolveEffectiveStartCwd(
    pane: PaneConfig,
    session: PaneSession,
    purpose: 'start' | 'restartCheck' | 'environment' = 'environment',
  ): string {
    const first = session.stoppedQueue[0];
    if (first?.taskContext && !this.checkPendingTarget(session, first)) {
      const context = first.taskContext;
      if (context.align && context.worktreePath && usesWorktreeProcessCwd(pane)) {
        this.assertStartCwdAvailable(context.worktreePath);
        return context.worktreePath;
      }
      return this.resolveStablePaneBaseCwd(pane);
    }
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
              t.status !== 'done' && !t.archived && t.assignedPaneId === pane.id &&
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
      task = tasks.find((t) => t.status !== 'done' && !t.archived && t.assignedPaneId === pane.id && t.worktreePath && existsSync(t.worktreePath)) ??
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
    const workspace = this.store.getWorkspace(pane.workspaceId);
    const blockGitPush = workspace?.blockGitPush !== false;
    const activeId = session.state.activeTaskId;
    const branch = session.activeBranchName;
    this.assertGitPushGuardReady(blockGitPush);
    const shortTmpDirEnabled = workspace?.shortTmpDirEnabled !== false;
    const shortTmpDir = shortTmpDirEnabled
      ? activeId
        ? this.shortTmpDirManager.ensureTaskTmpDir(pane.workspaceId, activeId)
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
      ...(activeId ? { [HOOK_ENV_VARS.TASK_ID]: activeId } : {}),
      ...(branch ? { [HOOK_ENV_VARS.BRANCH_NAME]: branch } : {}),
      ...(this.authToken ? { [HOOK_ENV_VARS.AUTH_TOKEN]: this.authToken } : {}),
      ...(shortTmpDir
        ? {
            TMPDIR: shortTmpDir,
            ...(this.platform === 'win32' ? { TEMP: shortTmpDir, TMP: shortTmpDir } : {}),
          }
        : {}),
    };

    const merged = this.mergePaneEnvLayers(pane, scopedEnv);
    if (!activeId) delete merged[HOOK_ENV_VARS.TASK_ID];
    if (!branch) delete merged[HOOK_ENV_VARS.BRANCH_NAME];
    if (!this.authToken) delete merged[HOOK_ENV_VARS.AUTH_TOKEN];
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

  /**
   * 窗格进程环境的分层合并：daemon 自身环境、适配器预设、窗格「环境变量」（不能覆盖 24hours 注入的运行时变量），
   * 最后是 scopedEnv。判断会话是否已保存也按这份环境找会话目录，窗格单独配置的 CODEX_HOME、
   * CLAUDE_CONFIG_DIR 才和 CLI 实际读写的位置一致。
   */
  private mergePaneEnvLayers(
    pane: PaneConfig,
    scopedEnv?: Record<string, string | undefined>,
  ): Record<string, string> {
    const preset = getAdapterPreset(pane.adapterId);
    const sanitizedPaneEnv = pane.env
      ? Object.fromEntries(
          Object.entries(pane.env).filter(([k]) => {
            const normalized = this.platform === 'win32' ? k.toUpperCase() : k;
            return !PROTECTED_RUNTIME_ENV_KEYS.has(normalized);
          }),
        )
      : undefined;
    return mergeEnvWithPrependedPath(
      process.env,
      [preset?.env, sanitizedPaneEnv, scopedEnv],
      this.cliBinDir,
      this.platform,
    );
  }

  /**
   * 窗格存的会话号在磁盘上有没有对应的会话（只对按会话号恢复的适配器有结果）。按窗格子进程实际拿到的环境、
   * 平台和启动目录去找；cwd 不传时用代理 CLI 的启动目录，和 resolveEffectiveStartCwd 对这类窗格的结果一致。
   */
  private paneSessionOnDisk(pane: PaneConfig, cwd?: string): boolean | undefined {
    if (!pane.sessionId) return undefined;
    const lookup: SessionStoreLookup = {
      env: this.mergePaneEnvLayers(pane),
      platform: this.platform,
      cwd: cwd ?? this.resolveStablePaneBaseCwd(pane, { requireExists: true }),
    };
    switch (getAdapterPreset(pane.adapterId)?.sessionIsolationMode) {
      case 'explicit_uuid':
        return hasExplicitUuidSessionOnDisk(pane.adapterId, pane.sessionId, lookup);
      case 'captured_id':
        return isCapturedSessionResumable(pane.adapterId, pane.sessionId, lookup);
      default:
        return undefined;
    }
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

  /** sessionOnDisk：startPane 按启动目录探测的结果，见 paneSessionOnDisk */
  private hasPersistedPaneSession(pane: PaneConfig, sessionOnDisk: boolean | undefined): boolean {
    if (!pane.persistent) return false;
    const preset = getAdapterPreset(pane.adapterId);
    if (!preset) return false;

    switch (preset.sessionIsolationMode) {
      case 'session_dir':
        return hasSavedSessionFiles(resolvePaneSessionDir(this.dataDir, pane.id));
      case 'explicit_uuid':
      case 'captured_id':
        return Boolean(pane.sessionId && sessionOnDisk);
      case 'log_capture':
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
    if (this.store.getPane(session.paneId)?.adapterId !== session.state.adapterId) return;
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
    options: {
      resume?: boolean;
      /** 人从界面、CLI 或 API 直接启动、重启；自动重启和投递时自动拉起都不算 */
      manual?: boolean;
    } = {},
  ): PaneRuntimeState {
    if (this.stopped) throw new Error('PTY manager stopped');
    let pane = this.store.getPaneInWorkspace(workspaceId, paneId);
    if (!pane || this.sessions.get(paneId)?.removing) {
      throw new Error(`Pane ${paneId} not found in workspace ${workspaceId}`);
    }

    const session = this.getOrCreateSession(pane);
    if (session.ptyProcess) return { ...session.state };

    // 熔断后由人启动、重启：原因已经处理，重新给满一轮自动重试。
    // 没熔断时手动启动不清零，免得反复手动重启绕过熔断；投递消息时自动拉起也不清零，免得自动化一直把崩溃循环重新点着
    if (options.manual && session.quickExitStreak >= AUTO_RESTART_MAX_QUICK_EXITS) {
      session.quickExitStreak = 0;
    }

    if (session.restartTimer) {
      clearTimeout(session.restartTimer);
      session.restartTimer = undefined;
    }
    this.clearSessionCaptureTimer(session);

    const launch = this.resolvePaneLaunchInputs(pane, session, {
      resume: options.resume,
      persistSessionMutations: true,
    });
    pane = launch.pane;
    const cwd = launch.cwd;
    const spawnSpec = launch.spawnSpec;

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
      this.platform,
      env,
    );
    this.assertLaunchCarrier(spawnTarget.file, spawnTarget.args, pane.id);

    session.manualStop = false;
    this.clearActiveInputCleanup(session);
    this.clearPendingOscIdle(session);
    this.clearAuthWaitingBuffers(session);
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

    session.lastAdapter = pane.adapterId;
    const shell = interactiveShell(spawnSpec.command, spawnSpec.args);
    session.interactiveShell = pane.adapterId === 'shell' ? shell : undefined;
    session.commandPrompt = Boolean(shell) || (pane.adapterId === 'shell' && !pane.command?.trim());
    session.aligned = undefined;
    session.shellDraft = new ShellDraft();
    session.captureTail = '';
    session.workingSinceMs = Date.now();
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
      // Windows 的 ConPTY 连上数据管道后才给出 PID，在那之前 proc.pid 是 0，先记作未知
      pid: proc.pid > 0 ? proc.pid : undefined,
      cwd,
      worktreePath: session.worktreePath ?? null,
      sessionId: pane.sessionId,
      startedAt: now,
      lastOutputAt: undefined,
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

    if (proc.pid <= 0) this.pollLatePid(session, proc);
    proc.onData((chunk) => {
      if (session.ptyProcess !== proc) return;
      this.recordLatePid(session, proc);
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
      // Unix 上 spawn 返回时就有 PID；Windows 的 ConPTY 连上数据管道后才有，退出时还是 0 说明终端从没就绪
      this.handlePtyExit(session, exitCode, { ready: proc.pid > 0 });
    });

    // If messages were queued while the pane was stopped, flush once ready (fallback 250ms)
    if (session.stoppedQueue.length > 0) {
      this.scheduleStoppedQueueFlush(session, 250);
    }

    return { ...session.state };
  }

  private scheduleStoppedQueueFlush(session: PaneSession, delayMs: number): void {
    if (session.stoppedQueue.length === 0) return;
    const due = Date.now() + delayMs;
    if (session.stoppedQueueFlushTimer && session.stoppedQueueDue !== undefined && session.stoppedQueueDue <= due) return;
    session.stoppedQueueDue = due;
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
    this.observeAlignment(session, chunk);
    const adapter = session.state.adapterId;
    if (!session.state.sessionId && (adapter === 'codex' || adapter === 'opencode')) {
      const text = session.captureTail + stripAnsi(chunk);
      const complete = adapter === 'opencode' ? text.replace(/[a-zA-Z0-9_-]+$/, '') : text;
      const id = extractCapturedSessionIdFromOutput(adapter, complete);
      session.captureTail = text.slice(-512);
      if (id) this.persistCapturedSessionId(session, id);
    }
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

    const oscFeed = session.oscParser.feedWithTrailing(chunk);
    const oscSignals = oscFeed.signals;
    if (oscSignals.length > 0) {
      this.clearPendingOscIdle(session);
      const hasExplicitActivity = oscSignals.some(
        (sig) => sig.status === 'working' || sig.status === 'done',
      );
      if (hasExplicitActivity) {
        session.explicitActivitySeq += 1;
      }
      const latest = oscSignals[oscSignals.length - 1]!;
      const canProbePostOscPrompt =
        latest.status === 'idle' || latest.status === 'working' || latest.status === 'done';
      const postOscCleanChunk = canProbePostOscPrompt
        ? extractCleanPromptChunk(oscFeed.trailingRawAfterLastSignal)
        : '';
      const postOscPromptDetail =
        canProbePostOscPrompt && postOscCleanChunk
          ? detectInteractivePromptWaiting(postOscCleanChunk)
          : undefined;

      if (session.deliveryVerification) {
        const clearsViaSignal =
          Boolean(postOscPromptDetail) ||
          oscSignals.some(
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

      if (postOscPromptDetail) {
        // An interactive prompt arrived strictly AFTER the last valid OSC signal in this chunk.
        // Land/stay directly in waiting_input WITHOUT pulsing idle/done first (which would
        // prematurely drain waiting_idle queues or churn/re-create human_input_needed alerts).
        session.recentCleanText = appendRecentPromptText('', postOscCleanChunk);
        this.applyPostOscDetectedPromptWaiting(session, postOscPromptDetail);
        return;
      }

      if (
        (latest.status === 'idle' || latest.status === 'done') &&
        !endsWithIdleInputBar(postOscCleanChunk)
      ) {
        const hasWaitingIdleDelivery =
          [...session.pendingDeliveries].some((p) => p.waitForIdle) ||
          [...session.submitQueue].some((p) => p.waitForIdle);
        const shouldCoalesce =
          hasWaitingIdleDelivery ||
          session.state.status === 'waiting_input' ||
          postOscCleanChunk.trim().length > 0;
        if (shouldCoalesce) {
          // Real PTY / n_tty often splits `OSC idle/done` and the immediately following login
          // screen (or header + options) across adjacent `onData` chunks. Hold commitment for
          // a short bounded window so a trailing interactive prompt lands directly in
          // waiting_input with zero leaked waiting_idle bytes and zero alert ID churn.
          session.recentCleanText = postOscCleanChunk
            ? appendRecentPromptText('', postOscCleanChunk)
            : '';
          const oscStatus = latest.status;
          const oscDetail = latest.detail;
          const timer = setTimeout(() => {
            if (session.pendingOscIdle?.timer !== timer) return;
            session.pendingOscIdle = undefined;
            if (
              this.stopped ||
              session.removing ||
              !session.ptyProcess ||
              session.state.status === 'exited'
            ) {
              return;
            }
            const latePromptDetail = detectInteractivePromptWaiting(session.recentCleanText);
            if (latePromptDetail) {
              this.applyPostOscDetectedPromptWaiting(session, latePromptDetail);
              return;
            }
            this.updateStatus(session, oscStatus, 'osc', oscDetail);
          }, OSC_IDLE_PROMPT_COALESCE_MS);
          timer.unref();
          session.pendingOscIdle = { status: oscStatus, detail: oscDetail, timer };
          return;
        }
      }

      this.updateStatus(session, latest.status, 'osc', latest.detail);
      if (canProbePostOscPrompt && postOscCleanChunk) {
        // Keep only visible text strictly AFTER the OSC signal so a split multi-chunk
        // prompt starting right after OSC idle/done can complete on the next chunk, while
        // any prompt text BEFORE the OSC signal is discarded as superseded.
        session.recentCleanText = appendRecentPromptText('', postOscCleanChunk);
      }
      return;
    }

    // Activity/silence heuristic with strict Hook/OSC precedence:
    // 1. Strip full ANSI/OSC/DCS sequences and ignore blank/control-only redraws.
    const visible = stripAnsi(chunk).replace(CONTROL_CHARS_RE, '').trim();
    if (visible.length === 0) {
      const layout = extractCleanPromptChunk(chunk);
      if (layout) session.recentCleanText = appendRecentPromptText(session.recentCleanText, layout);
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
      // Track prompt echo & cross-chunk wrapped tail while waiting to submit so post-Enter
      // verification knows whether the prompt is already buffered inside the TUI input box.
      const inFlightPending = session.activeWrite?.pending ?? session.activeSubmitPending;
      if (inFlightPending?.echoText && !withinResizeGrace) {
        const extracted = extractVisibleTextForVerification(chunk);
        if (extracted) {
          const cont = this.resolveVerificationContinuation(inFlightPending);
          const analysis = analyzeVerificationOutput(
            extracted,
            inFlightPending.echoText,
            cont.tail,
            {
              continuationMidToken: cont.midToken,
              rawChunk: chunk,
            },
          );
          if (analysis.matchedEcho) {
            this.recordMatchedPromptEcho(inFlightPending, analysis);
          }
        }
      }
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

    const isExplicitSignal =
      session.state.statusSource === 'hook' || session.state.statusSource === 'osc';
    const isProtectedWaitingSource =
      session.state.status === 'waiting_input' && session.state.statusSource !== 'pty_activity';

    // Maintain bounded line-preserving clean text for cross-chunk interactive prompt detection
    const cleanPromptChunk = extractCleanPromptChunk(chunk);
    if (cleanPromptChunk) {
      session.recentCleanText = appendRecentPromptText(session.recentCleanText, cleanPromptChunk);
    }

    if (session.pendingOscIdle) {
      const coalescedPromptDetail = detectInteractivePromptWaiting(session.recentCleanText);
      if (coalescedPromptDetail) {
        this.clearPendingOscIdle(session);
        this.applyPostOscDetectedPromptWaiting(session, coalescedPromptDetail);
        return;
      }
      if (endsWithIdleInputBar(cleanPromptChunk)) {
        const pending = session.pendingOscIdle;
        this.clearPendingOscIdle(session);
        this.updateStatus(session, pending.status, 'osc', pending.detail);
        return;
      }
      // Keep waiting inside the bounded OSC coalesce window for any trailing login/auth option lines.
      return;
    }

    if (!isProtectedWaitingSource) {
      if (this.applyDetectedInteractivePromptWaiting(session)) {
        return;
      }

      if (
        !isExplicitSignal &&
        session.state.status === 'waiting_input' &&
        session.state.statusSource === 'pty_activity'
      ) {
        const isAuthWaiting = session.state.statusDetail === AUTH_LOGIN_PROMPT_DETAIL;
        let recoveryInput = cleanPromptChunk;
        if (isAuthWaiting) {
          // Buffer incomplete line fragments (e.g. split `Opening your ` + `browser to sign in...\r\n`,
          // or uncommitted human-typed echo like `example-project` without newline) until either a
          // newline completes the line or an idle input bar / modal option appears on the tail.
          const combinedBuf = `${session.authWaitingLineBuf}${cleanPromptChunk}`;
          const lastNewlineIdx = combinedBuf.lastIndexOf('\n');
          if (lastNewlineIdx === -1) {
            const boundedTail =
              combinedBuf.length > AUTH_WAITING_LINE_BUF_LIMIT
                ? combinedBuf.slice(-AUTH_WAITING_LINE_BUF_LIMIT)
                : combinedBuf;
            session.authWaitingLineBuf = boundedTail;
            if (!isIdleInputBarLine(boundedTail)) {
              return;
            }
            recoveryInput = boundedTail;
            session.authWaitingLineBuf = '';
          } else {
            const completePart = combinedBuf.slice(0, lastNewlineIdx);
            const incompleteTail = combinedBuf.slice(lastNewlineIdx + 1);
            const boundedTail =
              incompleteTail.length > AUTH_WAITING_LINE_BUF_LIMIT
                ? incompleteTail.slice(-AUTH_WAITING_LINE_BUF_LIMIT)
                : incompleteTail;
            if (isIdleInputBarLine(boundedTail) || isInteractivePromptOptionLine(boundedTail, true)) {
              recoveryInput = `${completePart}\n${boundedTail}`;
              session.authWaitingLineBuf = '';
            } else {
              recoveryInput = completePart;
              session.authWaitingLineBuf = boundedTail;
            }
          }
        }

        const freshSubmittedAuth =
          isAuthWaiting &&
          session.lastSubmittedAuthInput &&
          nowMs - session.lastSubmittedAuthInput.atMs <= AUTH_INPUT_ECHO_GRACE_MS
            ? session.lastSubmittedAuthInput.text
            : undefined;
        // Hold steady across benign TUI footer/border/modal redraws, resizes, split auth
        // continuations, and human-typed auth input echo, while self-healing cleanly when an
        // idle input bar or substantive complete post-login line arrives.
        const recovery = classifyPtyWaitingRecovery(recoveryInput, session.state.statusDetail, {
          typedAuthInput: isAuthWaiting ? session.authTypedLine : undefined,
          submittedAuthInput: freshSubmittedAuth,
        });
        if (recovery === 'idle') {
          session.trustPromptAlerted = false;
          session.state.statusDetail = undefined;
          session.recentCleanText = '';
          this.clearAuthWaitingBuffers(session);
          this.updateStatus(session, 'idle', 'pty_activity');
          return;
        }
        if (recovery === 'working' && !suppressedPasteEcho && !withinResizeGrace) {
          session.trustPromptAlerted = false;
          session.state.statusDetail = undefined;
          session.recentCleanText = cleanPromptChunk;
          this.clearAuthWaitingBuffers(session);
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

  private applyPostOscDetectedPromptWaiting(session: PaneSession, promptDetail: string): void {
    const prevStatus = session.state.status;
    const prevSource = session.state.statusSource;
    const prevDetail = session.state.statusDetail;
    const prevAlerted = session.trustPromptAlerted;
    const alreadyWaitingSame =
      prevStatus === 'waiting_input' &&
      prevSource === 'pty_activity' &&
      prevDetail === promptDetail;
    if (alreadyWaitingSame) {
      return;
    }
    this.updateStatus(session, 'waiting_input', 'pty_activity', promptDetail);
    if (!prevAlerted || prevDetail !== promptDetail) {
      session.trustPromptAlerted = true;
      const pane = this.store.getPane(session.paneId);
      this.callbacks.onPermissionRequest?.({
        workspaceId: session.workspaceId,
        paneId: session.paneId,
        paneName: pane?.name ?? session.state.name,
        detail: promptDetail,
      });
    }
  }

  private applyDetectedInteractivePromptWaiting(session: PaneSession): boolean {
    if (
      session.state.status === 'waiting_input' &&
      session.state.statusSource !== 'pty_activity'
    ) {
      return false;
    }
    const promptDetail = detectInteractivePromptWaiting(session.recentCleanText);
    if (!promptDetail) {
      return false;
    }
    if (
      session.state.status === 'idle' ||
      session.state.status === 'working' ||
      session.state.status === 'done'
    ) {
      this.updateStatus(session, 'waiting_input', 'pty_activity', promptDetail);
      if (!session.trustPromptAlerted) {
        session.trustPromptAlerted = true;
        const pane = this.store.getPane(session.paneId);
        this.callbacks.onPermissionRequest?.({
          workspaceId: session.workspaceId,
          paneId: session.paneId,
          paneName: pane?.name ?? session.state.name,
          detail: promptDetail,
        });
      }
    } else if (
      session.state.status === 'waiting_input' &&
      session.state.statusSource === 'pty_activity' &&
      session.state.statusDetail !== promptDetail
    ) {
      this.updateStatus(session, 'waiting_input', 'pty_activity', promptDetail);
      const pane = this.store.getPane(session.paneId);
      this.callbacks.onPermissionRequest?.({
        workspaceId: session.workspaceId,
        paneId: session.paneId,
        paneName: pane?.name ?? session.state.name,
        detail: promptDetail,
      });
    }
    return true;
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

  private handlePtyExit(session: PaneSession, exitCode: number, { ready = true }: { ready?: boolean } = {}): void {
    this.clearLatePidTimer(session);
    const trailingOutput = session.eraseSavedLinesFilter.flush();
    if (trailingOutput.length > 0) {
      this.processFilteredPtyOutput(session, trailingOutput);
    }
    this.capturePaneSessionFromLog(session);
    this.clearSessionCaptureTimer(session);
    this.clearPendingOscIdle(session);
    this.clearAuthWaitingBuffers(session);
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

    // 熔断只管自动重启：关着自动重启时的退出不计数，免得之后打开自动重启，第一次退出就熔断。
    // 终端从没就绪的退出一律算快速退出：退出回调可能因为调度延迟在 15 秒后才处理，按运行时长算会清零计数、绕过熔断
    session.quickExitStreak =
      pane.autoRestart && (!ready || this.endedQuickly(session)) ? session.quickExitStreak + 1 : 0;
    const autoRestartSuspended = pane.autoRestart && session.quickExitStreak >= AUTO_RESTART_MAX_QUICK_EXITS;
    const autoRestart = pane.autoRestart && !autoRestartSuspended;
    const exitInfo = {
      workspaceId: session.workspaceId,
      paneId: session.paneId,
      paneName: pane.name,
      exitCode,
      autoRestart,
      autoRestartSuspended,
      quickExitCount: session.quickExitStreak,
      restartCount: session.state.restartCount,
    };
    if (ready) this.callbacks.onUnexpectedExit?.(exitInfo);
    else this.callbacks.onExitedBeforeReady?.(exitInfo);

    if (autoRestart) {
      const backoffMs = autoRestartDelayMs(this.restartBackoffBaseMs, session.quickExitStreak);
      session.state.restartCount += 1;
      session.restartTimer = setTimeout(() => {
        session.restartTimer = undefined;
        if (this.stopped || session.manualStop) return;
        const freshPane = this.store.getPaneInWorkspace(session.workspaceId, session.paneId);
        // 等待重启期间关掉了自动重启，就不再启动
        if (!freshPane?.autoRestart) return;
        try {
          // 是否恢复会话和手动重启一样由 startPane 决定；不持久化的窗格总是全新启动
          this.startPane(session.workspaceId, session.paneId, freshPane.persistent === false ? { resume: false } : {});
        } catch (err) {
          // The pane stays exited with no further restart, so say why instead of stopping silently.
          this.callbacks.onAutoRestartFailed?.({
            workspaceId: session.workspaceId,
            paneId: session.paneId,
            paneName: freshPane.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }, backoffMs);
      session.restartTimer.unref();
    }
  }

  /** 终端给出 PID 后写进状态并广播；返回状态里是否已经有 PID */
  private recordLatePid(session: PaneSession, proc: NodePty.IPty): boolean {
    if (session.state.pid !== undefined) return true;
    if (proc.pid <= 0) return false;
    session.state.pid = proc.pid;
    this.emitStatus(session);
    return true;
  }

  /** spawn 时还没有 PID（ConPTY 管道未就绪）：有上限地轮询，拿到、进程换了或超出次数就停，不依赖终端输出 */
  private pollLatePid(session: PaneSession, proc: NodePty.IPty): void {
    this.clearLatePidTimer(session);
    let attempts = 0;
    session.latePidTimer = setInterval(() => {
      attempts += 1;
      if (session.ptyProcess !== proc || this.recordLatePid(session, proc) || attempts >= LATE_PID_POLL_MAX_ATTEMPTS) {
        this.clearLatePidTimer(session);
      }
    }, LATE_PID_POLL_MS);
    session.latePidTimer.unref();
  }

  private clearLatePidTimer(session: PaneSession): void {
    if (session.latePidTimer) {
      clearInterval(session.latePidTimer);
      session.latePidTimer = undefined;
    }
  }

  /** 这一轮运行是否在启动后 AUTO_RESTART_QUICK_EXIT_MS 内就结束了 */
  private endedQuickly(session: PaneSession): boolean {
    const startedAtMs = session.state.startedAt ? Date.parse(session.state.startedAt) : Number.NaN;
    return Number.isFinite(startedAtMs) && Date.now() - startedAtMs < AUTO_RESTART_QUICK_EXIT_MS;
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
    this.clearPendingOscIdle(session);
    this.clearAuthWaitingBuffers(session);

    if (session.restartTimer) {
      clearTimeout(session.restartTimer);
      session.restartTimer = undefined;
    }
    this.clearLatePidTimer(session);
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
    // 稳定运行过一段再手动停止，也结束这一轮快速退出计数；启动后很快就停掉的不算。手动启动只在熔断后清零（见 startPane）
    if (proc && !this.endedQuickly(session)) session.quickExitStreak = 0;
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
    this.stopPane(workspaceId, paneId);
    const refreshedPane = this.store.getPaneInWorkspace(workspaceId, paneId) ?? pane;
    const session = this.sessions.get(paneId);
    if (session) {
      session.state.restartCount += 1;
    }
    // 是否恢复会话由 startPane 按启动目录探测后决定（启动过或磁盘上有会话就恢复）；不持久化的窗格总是全新启动
    return this.startPane(workspaceId, paneId, {
      manual: true,
      ...(refreshedPane?.persistent === false ? { resume: false } : {}),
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
      this.clearPendingOscIdle(session);
      this.clearAuthWaitingBuffers(session);
      if (session.restartTimer) clearTimeout(session.restartTimer);
      this.clearLatePidTimer(session);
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
    this.writeInput(paneId, '\x03');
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

  writeInput(paneId: string, data: string, fromHuman = true, binary = false): boolean {
    const session = this.sessions.get(paneId);
    if (!session || !session.ptyProcess) return false;

    const isProtocolReply = isTerminalProtocolResponse(data);
    let needsPostWriteFlushAndDrain = false;
    if (!isProtocolReply) {
      this.clearPendingOscIdle(session);
      const isAuthWaiting =
        session.state.status === 'waiting_input' &&
        session.state.statusSource === 'pty_activity' &&
        session.state.statusDetail === AUTH_LOGIN_PROMPT_DETAIL;
      if (isAuthWaiting && fromHuman) {
        this.recordHumanAuthInput(session, data);
      }
      if (data.includes('\r') || data.includes('\n')) {
        session.lastPromptSubmitAtMs = Date.now();
        session.lastResizeAfterSubmit = false;
        session.recentCleanText = '';
        if (isAuthWaiting) {
          const submitted = session.authTypedLine.trim();
          session.lastSubmittedAuthInput = submitted
            ? { text: submitted, atMs: Date.now() }
            : undefined;
          session.authTypedLine = '';
          session.authWaitingLineBuf = '';
        } else if (
          session.state.status === 'waiting_input' &&
          session.state.statusSource === 'pty_activity'
        ) {
          // Trust-folder & single-step permission prompts resolve immediately on Enter;
          // multi-step CLI authentication (e.g. pressing Enter on Google OAuth to open a browser)
          // keeps waiting_input steady until subsequent PTY output (idle bar / substantive post-login
          // output / explicit OSC or hook) confirms recovery.
          session.trustPromptAlerted = false;
          session.state.statusDetail = undefined;
          this.updateStatus(session, 'working', 'pty_activity');
          this.scheduleSilenceIdle(session);
        }
      }

      if (fromHuman) {
        if (session.interactiveShell) {
          session.shellDraft.feed(data);
          session.aligned = undefined;
        }
        if (data.includes('\x03')) {
          needsPostWriteFlushAndDrain = this.abortInFlightDeliveryForDraftShield(session, true);
        }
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
          needsPostWriteFlushAndDrain = this.abortInFlightDeliveryForDraftShield(session) || needsPostWriteFlushAndDrain;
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
          needsPostWriteFlushAndDrain = this.clearActiveInputCleanup(session) || needsPostWriteFlushAndDrain;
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
      session.ptyProcess.write(binary ? Buffer.from(data, 'latin1') : data);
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
      generatedPrompt: opts.generatedPrompt,
      explicitReceipt: opts.explicitReceipt,
      handoffId: opts.handoffId,
      paneId: opts.paneId,
      workspaceId: opts.workspaceId,
      recipient: { adapterId: pane.adapterId, role: pane.role },
      taskId: opts.taskId,
      taskContext: opts.taskContext,
      onWriteStart: opts.onWriteStart,
      onWriteFinished: opts.onWriteFinished,
      text: opts.text,
      submit: opts.submit ?? true,
      respectDraftShield: opts.respectDraftShield ?? true,
      allowWhenBlocked: opts.allowWhenBlocked === true,
      waitForIdle: opts.waitForIdle ?? false,
      idleTimeoutMs: opts.idleTimeoutMs ?? 30_000,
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

  cancelDeliveriesForTask(workspaceId: string, taskId: string, reason: string, workOnly = false): void {
    const cancelled: PendingDelivery[] = [];
    const matches = (pending?: PendingDelivery) => pending?.taskId === taskId && (!workOnly || !!pending.taskContext);
    const affectedSessions: PaneSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.workspaceId !== workspaceId) continue;
      const previousCount = cancelled.length;
      let retained = 0;
      for (const pending of session.stoppedQueue) {
        if (matches(pending)) cancelled.push(pending);
        else session.stoppedQueue[retained++] = pending;
      }
      session.stoppedQueue.length = retained;
      if (matches(session.alignment?.pending)) this.clearAlignment(session);

      if (matches(session.deliveryVerification?.pending)) {
        this.clearDeliveryVerification(session);
      }
      let abortedInFlightProc: NodePty.IPty | undefined;
      if (session.activeWrite && matches(session.activeWrite.pending)) {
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
      if (session.submitTimer && session.activeSubmitPending && matches(session.activeSubmitPending)) {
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
          if (!matches(pending)) continue;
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
    if (session.alignment && !session.alignment.pending.allowWhenBlocked) this.clearAlignment(session);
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

  private checkPendingTarget(session: PaneSession, pending: PendingDelivery): string | undefined {
    // A stopped pane can be reconfigured while a message is queued. In
    // particular, never send an agent prompt to a replacement shell.
    if (pending.recipient.adapterId !== session.state.adapterId || pending.recipient.role !== session.state.role) {
      return 'The receiving client or role changed before delivery. Check the recipient and resend.';
    }
    if (pending.generatedPrompt && session.commandPrompt) {
      return SHELL_PROMPT_REJECTED;
    }
    const context = pending.taskContext;
    if (!context || !pending.taskId) return;
    const task = this.store.getTaskInWorkspace(session.workspaceId, pending.taskId);
    if (!task || task.archived || task.status === 'done' || task.mergedSha || task.worktreePath !== context.worktreePath ||
        task.branchName !== context.branchName) return 'The task or its checkout changed before delivery.';
    if (pending.explicitReceipt) {
      const id = orderId(task);
      const record = id && this.store.getOrder(id);
      const pane = this.store.getPaneInWorkspace(session.workspaceId, session.paneId);
      const signature = pane && computePaneStartupConfigSignature(pane);
      if (!record || record.taskId !== task.id || !signature || record.memberSignatures?.[session.paneId] !== signature ||
          session.launchedConfigSignature !== signature) {
        return 'The approved work order client changed before delivery. Check its configuration.';
      }
    }
    const path = context.worktreePath;
    if (!path || !context.align) return;
    if (this.findReservedWorktree(path) !== undefined) return 'Worktree is being removed.';
    try {
      const file = join(path, '.git');
      const dir = lstatSync(file).isDirectory() ? file : resolve(path, readFileSync(file, 'utf8').trim().replace(/^gitdir: /, ''));
      if (context.branchName && readFileSync(join(dir, 'HEAD'), 'utf8').trim() !== 'ref: refs/heads/' + context.branchName) {
        return 'Worktree branch changed before delivery.';
      }
    } catch {
      return 'Worktree missing or inaccessible: ' + path;
    }
  }

  private beginShellAlignment(session: PaneSession, pending: PendingDelivery, proc: NodePty.IPty, shell: InteractiveShell, path: string): void {
    const marker = randomUUID();
    const fields: [string, string][] = [
      [HOOK_ENV_VARS.TASK_ID, pending.taskId!], [HOOK_ENV_VARS.BRANCH_NAME, pending.taskContext!.branchName ?? ''],
      [HOOK_ENV_VARS.WORKTREE_PATH, path],
    ];
    const command = shellAlignmentCommand(shell, path, fields, marker);
    const timer = setTimeout(() => {
      if (session.alignment?.pending !== pending) return;
      session.alignment = undefined;
      session.pendingDeliveries.delete(pending);
      session.submitQueue.delete(pending);
      this.publishDeliveryUpdate(pending, { deliveryStatus: 'failed', deliveryError: 'Shell did not confirm its worktree. Check the terminal before retrying.' });
      this.drainPendingDeliveries(session);
    }, 3000);
    timer.unref();
    session.alignment = { pending, marker, tail: '', timer };
    try { proc.write(command + '\r'); }
    catch (err) { this.clearAlignment(session); throw err; }
  }

  private clearAlignment(session: PaneSession): void {
    if (!session.alignment) return;
    clearTimeout(session.alignment.timer);
    session.alignment = undefined;
  }

  private observeAlignment(session: PaneSession, chunk: string): void {
    const alignment = session.alignment;
    if (!alignment) return;
    const text = alignment.tail + chunk;
    if (!text.includes(alignment.marker)) {
      alignment.tail = text.slice(-alignment.marker.length);
      return;
    }
    this.clearAlignment(session);
    session.aligned = alignment.pending;
    session.state.cwd = alignment.pending.taskContext!.worktreePath!;
    queueMicrotask(() => this.drainPendingDeliveries(session));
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
        // The idle deadline starts once, when this delivery is eligible to
        // wait on the running pane. Time stopped or behind another submission
        // must not exhaust its budget before the recipient can accept work.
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
        }, Math.max(50, pending.idleTimeoutMs));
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
    const context = pending.taskContext;
    const target = context?.align ? context.worktreePath : undefined;
    const isShell = session.state.adapterId === 'shell';
    const interactive = session.interactiveShell;
    let failure = this.checkPendingTarget(session, pending);
    if (!failure && context && interactive && session.shellDraft.active) failure = 'Submit or cancel the unfinished shell input before dispatching work.';
    if (!failure && target && isShell && session.aligned !== pending) {
      if (interactive && !/[\r\n]/.test(target)) {
        try {
          this.beginShellAlignment(session, pending, proc, interactive, target);
          return { deliveryStatus: 'queued' };
        } catch (err) { failure = String(err); }
      } else if (realpathOrResolve(session.state.cwd) !== realpathOrResolve(target)) {
        failure = 'Start the shell in the selected worktree before sending this task.';
      }
    }
    if (session.aligned === pending) session.aligned = undefined;
    deliveries.delete(pending);
    this.clearPendingDeliveryTimers(pending);
    if (failure) return { deliveryStatus: 'failed', error: failure, deliveryError: failure };

    const preDeliveryStatus = session.state.status;
    const startExplicitActivitySeq = session.explicitActivitySeq;
    const adapterId = session.state.adapterId ?? '';
    const bracketedPasteEnabled = session.bracketedPaste.isEnabled();

    let deliveryText = interactive && target && context ? context.shellText : pending.text;
    if (
      shouldOffloadAutomatedDeliveryToFile({
        adapterId,
        submit: pending.submit,
        text: deliveryText,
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

    pending.echoText = deliveryText;
    pending.sawPromptEcho = false;
    pending.echoContinuationTail = '';
    pending.echoContinuationMidToken = false;
    pending.lastWrappedEchoTail = '';
    pending.lastWrappedEchoMidToken = false;

    const payload = formatAutomatedPtyPayload(deliveryText, bracketedPasteEnabled, adapterId);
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
      pending.onWriteStart?.(chunks.length > 1 || (submitDelayMs ?? 0) > 0);
      proc.write(firstChunk);
      if (pending.taskId && context) this.setActiveTask(session.paneId, pending.taskId, context);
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
    return Boolean(session.alignment || session.activeWrite || session.submitTimer || session.activeInputCleanup);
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
        if ((active.submitDelayMs ?? 0) <= 0) active.pending.onWriteFinished?.();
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
        pending.onWriteFinished?.();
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

  private abortInFlightDeliveryForDraftShield(session: PaneSession, force = false): boolean {
    const clearedCleanup = this.clearActiveInputCleanup(session);
    const aborted: PendingDelivery[] = [];
    if (session.alignment && (force || session.alignment.pending.respectDraftShield)) {
      const { pending } = session.alignment;
      this.clearAlignment(session);
      session.pendingDeliveries.delete(pending);
      session.submitQueue.delete(pending);
      this.clearPendingDeliveryTimers(pending);
      aborted.push(pending);
    }
    if (session.activeWrite && (force || session.activeWrite.pending.respectDraftShield)) {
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
      (force || session.activeSubmitPending.respectDraftShield)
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

  private resolveVerificationContinuation(target: {
    echoContinuationTail?: string;
    echoContinuationMidToken?: boolean;
    lastWrappedEchoTail?: string;
    lastWrappedEchoMidToken?: boolean;
  }): { tail: string; midToken: boolean } {
    if (target.echoContinuationTail) {
      return {
        tail: target.echoContinuationTail,
        midToken: Boolean(target.echoContinuationMidToken),
      };
    }
    return {
      tail: target.lastWrappedEchoTail ?? '',
      midToken: Boolean(target.lastWrappedEchoMidToken),
    };
  }

  private recordMatchedPromptEcho(
    target: {
      sawPromptEcho?: boolean;
      echoContinuationTail?: string;
      echoContinuationMidToken?: boolean;
      lastWrappedEchoTail?: string;
      lastWrappedEchoMidToken?: boolean;
    },
    analysis: {
      nextContinuationTail: string;
      nextContinuationMidToken: boolean;
    },
  ): void {
    target.sawPromptEcho = true;
    target.echoContinuationTail = analysis.nextContinuationTail;
    target.echoContinuationMidToken = analysis.nextContinuationMidToken;
    if (
      analysis.nextContinuationTail &&
      (analysis.nextContinuationMidToken ||
        CONTINUATION_PATH_OR_ID_CHAR_RE.test(analysis.nextContinuationTail))
    ) {
      target.lastWrappedEchoTail = analysis.nextContinuationTail;
      target.lastWrappedEchoMidToken = analysis.nextContinuationMidToken;
    }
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

    const cont = this.resolveVerificationContinuation(verification);
    const analysis = analyzeVerificationOutput(
      extracted,
      verification.echoReference,
      cont.tail,
      {
        continuationMidToken: cont.midToken,
        rawChunk: combinedRaw,
      },
    );
    if (!analysis.substantive) {
      if (analysis.matchedEcho) {
        this.recordMatchedPromptEcho(verification, analysis);
        if (verification.coalesceTimer) {
          clearTimeout(verification.coalesceTimer);
          verification.coalesceTimer = undefined;
        }
        verification.pendingChunkBuf = '';
        return false;
      }
      // Non-substantive idle status chrome. Keep buffering briefly ONLY if this is an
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
    if (!extracted) {
      return;
    }
    const cont = this.resolveVerificationContinuation(verification);
    const analysis = analyzeVerificationOutput(
      extracted,
      verification.echoReference,
      cont.tail,
      {
        continuationMidToken: cont.midToken,
        rawChunk: buffered,
      },
    );
    if (!analysis.substantive) {
      if (analysis.matchedEcho) {
        this.recordMatchedPromptEcho(verification, analysis);
      }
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
    if (pending.explicitReceipt || this.deliveryVerifyMs <= 0) return;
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

    const adapterId = session.state.adapterId ?? '';
    if (!adapterId || adapterId === 'shell') return;

    this.clearDeliveryVerification(session);
    const attempt: 'primary' | 'fallback' = pending.isDegradedFallback ? 'fallback' : 'primary';
    const initialCont = this.resolveVerificationContinuation(pending);
    const verification: DeliveryVerificationState = {
      pending,
      proc,
      adapterId,
      attempt,
      startExplicitActivitySeq,
      enterRetryCount: 0,
      sawPromptEcho: Boolean(pending.sawPromptEcho),
      echoContinuationTail: initialCont.tail,
      echoContinuationMidToken: initialCont.midToken,
      lastWrappedEchoTail: pending.lastWrappedEchoTail ?? '',
      lastWrappedEchoMidToken: Boolean(pending.lastWrappedEchoMidToken),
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
      if (extracted) {
        const cont = this.resolveVerificationContinuation(verification);
        const analysis = analyzeVerificationOutput(
          extracted,
          verification.echoReference,
          cont.tail,
          {
            continuationMidToken: cont.midToken,
            rawChunk: buffered,
          },
        );
        if (analysis.substantive) {
          this.clearDeliveryVerification(session);
          this.promotePtyActivityWorkingIfEligible(session, Date.now());
          return;
        }
        if (analysis.matchedEcho) {
          this.recordMatchedPromptEcho(verification, analysis);
        }
      }
    }
    session.deliveryVerification = undefined;

    if (session.explicitActivitySeq !== verification.startExplicitActivitySeq) {
      return;
    }
    const status = session.state.status;
    if (status === 'exited' || status === 'working') {
      return;
    }
    if (!verification.pending.allowWhenBlocked && isPaneBlockedForAutomatedDelivery(status)) {
      return;
    }
    if (verification.pending.respectDraftShield) {
      const draftWaitMs = this.store.getWorkspaceScalars(session.workspaceId)?.draftWaitMs ?? 15_000;
      const nowMs = Date.now();
      if (
        getDraftShieldRemainingMs(session.state.lastHumanInputAt, draftWaitMs, nowMs) > 0 ||
        (typeof session.state.draftProtectedUntil === 'string' &&
          Date.parse(session.state.draftProtectedUntil) > nowMs)
      ) {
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

    if (isOmpOrPiAdapter(verification.adapterId)) {
      if (verification.attempt === 'primary') {
        const maxEnterRetries = verification.sawPromptEcho
          ? MAX_OMP_ECHOED_ENTER_RETRIES
          : MAX_OMP_UNSEEN_ENTER_RETRIES;
        if (verification.enterRetryCount < maxEnterRetries) {
          this.dispatchEnterRetry(session, verification);
          return;
        }
        if (verification.sawPromptEcho) {
          const original = verification.pending.originalPending ?? verification.pending;
          const paneName = this.store.getPane(session.paneId)?.name ?? session.state.name;
          this.reportDeliveryUnacknowledged(
            session,
            original,
            verification.fallbackPath,
            `Automated delivery ${original.handoffId} was not acknowledged by pane "${paneName}" (${session.paneId}) after ${verification.enterRetryCount} bounded Enter retry attempts${
              verification.fallbackPath ? ` (${verification.fallbackPath})` : ''
            }.`,
          );
          return;
        }
        this.dispatchDegradedFallback(session, verification);
        return;
      }

      if (verification.sawPromptEcho && verification.enterRetryCount < MAX_OMP_UNSEEN_ENTER_RETRIES) {
        this.dispatchEnterRetry(session, verification);
        return;
      }

      const original = verification.pending.originalPending ?? verification.pending;
      this.reportDeliveryUnacknowledged(session, original, verification.fallbackPath);
      return;
    }

    if (verification.attempt === 'primary') {
      this.dispatchDegradedFallback(session, verification);
      return;
    }

    const original = verification.pending.originalPending ?? verification.pending;
    this.reportDeliveryUnacknowledged(session, original, verification.fallbackPath);
  }

  /**
   * Sends a single bounded `\r` submit nudge for `omp`/`pi` panes whose prompt remained
   * unacknowledged (e.g. swallowed Enter after autocomplete dismissal or composer render lag),
   * avoiding duplicate prompt concatenation while re-arming post-submit verification.
   */
  private dispatchEnterRetry(
    session: PaneSession,
    verification: DeliveryVerificationState,
  ): void {
    const original = verification.pending.originalPending ?? verification.pending;
    try {
      verification.proc.write('\r');
    } catch (err) {
      const msg = `Failed to send bounded Enter retry for ${original.handoffId} to pane ${session.paneId}: ${String(err)}`;
      this.reportDeliveryUnacknowledged(session, original, verification.fallbackPath, msg);
      return;
    }
    session.lastPromptSubmitAtMs = Date.now();
    session.lastResizeAfterSubmit = false;

    if (
      this.stopped ||
      session.removing ||
      session.ptyProcess !== verification.proc ||
      session.explicitActivitySeq !== verification.startExplicitActivitySeq ||
      session.state.status === 'exited' ||
      session.state.status === 'working' ||
      (!verification.pending.allowWhenBlocked &&
        isPaneBlockedForAutomatedDelivery(session.state.status))
    ) {
      return;
    }

    // Preserve the active wrapped-echo continuation context across Enter retries for the same
    // payload so late or repeated diff-redraws of a short wrapped tail still filter as echo.
    const nextCont = this.resolveVerificationContinuation(verification);

    const nextVerification: DeliveryVerificationState = {
      pending: verification.pending,
      proc: verification.proc,
      adapterId: verification.adapterId,
      attempt: verification.attempt,
      startExplicitActivitySeq: verification.startExplicitActivitySeq,
      enterRetryCount: verification.enterRetryCount + 1,
      sawPromptEcho: verification.sawPromptEcho,
      echoContinuationTail: nextCont.tail,
      echoContinuationMidToken: nextCont.midToken,
      lastWrappedEchoTail: verification.lastWrappedEchoTail,
      lastWrappedEchoMidToken: verification.lastWrappedEchoMidToken,
      fallbackPath: verification.fallbackPath,
      echoReference: verification.echoReference,
      timer: undefined as unknown as NodeJS.Timeout,
      pendingChunkBuf: '',
    };
    const timer = setTimeout(() => {
      this.handleDeliveryVerificationTimeout(session, nextVerification);
    }, this.deliveryVerifyMs);
    timer.unref();
    nextVerification.timer = timer;
    session.deliveryVerification = nextVerification;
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
      generatedPrompt: true,
      handoffId: original.handoffId,
      paneId: original.paneId,
      workspaceId: original.workspaceId,
      recipient: original.recipient,
      taskId: original.taskId,
      text: pointerPrompt,
      submit: true,
      respectDraftShield: original.respectDraftShield,
      allowWhenBlocked: original.allowWhenBlocked,
      waitForIdle: false,
      idleTimeoutMs: original.idleTimeoutMs,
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
      const session = this.sessions.get(pending.paneId);
      if (session && session.workspaceId === pending.workspaceId) this.syncPendingCount(session);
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
    this.clearAlignment(session);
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
      const refMs = Math.max(session.workingSinceMs, Date.parse(refIso));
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
