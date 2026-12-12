import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket as NodeWebSocket } from 'ws';
import { resolveDefaultDataDir } from '@24hours/shared';
import { startDaemonServer } from './server.js';

export { NodeWebSocket };
export {
  HOSTED_WEB_META_NAME,
  WebAuthSessionManager,
  buildSessionClearCookieHeader,
  buildSessionSetCookieHeader,
  buildWebSecurityHeaders,
  computeInlineScriptCspHashes,
  extractWsTicketSubprotocol,
  generateLoginNonce,
  injectHostedWebMeta,
  isCookieWriteCsrfSafe,
  isCookieWsOriginSafe,
  isExactSameOrigin,
  isLoginRequestOriginSafe,
  isRequestSecure,
  isStaticAssetRequestPath,
  normalizeHostWithDefaultPort,
  parseSessionCookie,
  renderWebLoginHtml,
  resolveClientIp,
  resolveDefaultWebUiDir,
  resolveEffectiveRequestHost,
  resolveEffectiveRequestProtocol,
  resolveSafeWebUiFile,
  type ResolvedWebUiFile,
  type WebAuthSessionManagerOptions,
} from './webUi.js';

export {
  LATEST_SCHEMA_VERSION,
  listSchemaMigrations,
  openDaemonDatabase,
  type DaemonDatabase,
  type SchemaMigrationRecord,
} from './db.js';
export {
  buildAttachmentContentDisposition,
  classifyAttachmentByPathAndMime,
  isSafeInlineAttachmentMime,
  normalizeAttachmentMime,
  resolveAllowedAttachmentFile,
  sanitizeAttachmentFileName,
  saveUploadedAttachment,
  type ResolvedAllowedAttachmentFile,
  type SaveUploadedAttachmentOptions,
} from './attachments.js';
export { DaemonHttpError } from './errors.js';
export {
  buildWorkspaceDigest,
  formatWorkspaceDigestMarkdown,
  type BuildWorkspaceDigestOptions,
} from './digest.js';
export {
  DaemonStore,
  ADVISOR_WATCHDOG_ESCALATION_ALERT_FINGERPRINT_PREFIX,
  PANE_PERMISSION_ALERT_FINGERPRINT_PREFIX,
  getAdvisorWatchdogEscalationAlertFingerprint,
  getPanePermissionAlertFingerprint,
  inspectRepoWorkspaceConfig,
  type RepoWorkspaceFile,
  type RepoWorkspaceInspection,
  type WebhookTargetWithSecret,
} from './store.js';
export {
  PrExporter,
  buildSuggestedPrContent,
  parseGitHubRepoSlug,
  parseGitRemotesOutput,
  sanitizePrCliOutput,
  type PrCommandRunner,
  type PrExporterOptions,
} from './prExporter.js';
export {
  WebhookNotifier,
  buildWebhookPayload,
  computeFeishuSignature,
  computeWebhookSignature,
  redactWebhookError,
  type BuildWebhookPayloadOptions,
  type ResolvedDnsAddress,
  type WebhookDnsLookup,
  type WebhookNotifierOptions,
} from './webhookNotifier.js';
export {
  CliScanner,
  buildSearchDirectories,
  resolveExecutablePath,
  type DetectedCliAdapter,
} from './scanner.js';
export { buildShellSpawnSpec } from './execUtil.js';
export {
  PtyManager,
  computePaneStartupConfigSignature,
  OscStreamParser,
  BracketedPasteTracker,
  EraseSavedLinesFilter,
  ScrollbackBuffer,
  RESIZE_REDRAW_GRACE_MS,
  isTerminalProtocolResponse,
  classifyPtyWaitingRecovery,
  detectInteractivePromptWaiting,
  collapseCarriageReturns,
  ensureCliShim,
  ensureDarwinSpawnHelperExecutable,
  ensureGitShim,
  ensureManagedShellInit,
  applyManagedShellInit,
  ensureWindowsNativeGitExe,
  ensureGitPrePushHook,
  ensureClaudeScopedHookSettings,
  resolvePanePromptRuleDir,
  ensurePanePromptRuleDir,
  resolveDarwinLsofExecutable,
  GIT_PUSH_BLOCKED_URL_KEY,
  GIT_SHIM_BINARY_MARKER,
  GIT_SHIM_BLOCK_EXIT_CODE,
  GIT_SHIM_BLOCK_MESSAGE,
  GIT_SHIM_POSIX_MARKER,
  GIT_SHIM_WINDOWS_MARKER,
  LEGACY_GIT_PRE_PUSH_HOOK_MARKER,
  MAX_ALIAS_DEPTH,
  SAFE_GIT_BUILTINS,
  injectGitPushBlockedConfigEnv,
  injectManagedShellEnv,
  is24hoursGitShimFile,
  isGitPushBlockingEnabled,
  parseGitSubcommand,
  queryRepoRemotePushUrlKeys,
  resolveRealGitPath,
  splitGitAliasArgs,
  stripManaged24hoursGitConfigEnv,
  resolvePaneSessionDir,
  resolvePaneLogFilePath,
  hasSavedSessionFiles,
  extractAgyConversationIdFromLog,
  extractCapturedSessionIdFromOutput,
  claudeSessionFileExists,
  codexSessionFileExists,
  geminiSessionFileExists,
  hasExplicitUuidSessionOnDisk,
  isCapturedSessionResumable,
  injectGitHooksPathEnv,
  formatAutomatedPtyPayload,
  shouldBracketAutomatedPtyPayload,
  splitAutomatedPtyPayload,
  isSubstantiveNonEchoOutput,
  isTuiIdleStatusChromeLine,
  shouldOffloadAutomatedDeliveryToFile,
  buildProactiveHandoffPointerPrompt,
  resolveHandoffFallbackFilePath,
  persistHandoffFallbackFile,
  buildDegradedHandoffPointerPrompt,
  DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES,
  AGY_DEFAULT_AUTOMATED_WRITE_CHUNK_BYTES,
  DEFAULT_AUTOMATED_WRITE_CHUNK_DELAY_MS,
  DEFAULT_DELIVERY_VERIFY_MS,
  MAX_DEGRADED_POINTER_BYTES,
  DEFAULT_INLINE_AUTOMATED_MAX_BYTES,
  DEFAULT_INLINE_AUTOMATED_MAX_LINES,
  type ShouldOffloadAutomatedDeliveryOptions,
  resolvePtySpawnCommand,
  mergeEnvWithPrependedPath,
  type PtyManagerOptions,
  type PtyManagerCallbacks,
  type DeliveryFallbackRetryInfo,
  type DeliveryUnacknowledgedInfo,
  type OscStatusSignal,
  type ResolvedPaneSpawnSpec,
  type ResolveSpawnSpecOptions,
  type EnsureDarwinSpawnHelperOptions,
  type EnsureGitShimOptions,
  type EnsureGitShimResult,
  type EnsureManagedShellInitResult,
  type EnsureWindowsNativeGitExeOptions,
  type EnsureWindowsNativeGitExeResult,
  type ParsedGitInvocation,
  type ParseGitSubcommandOptions,
  type ResolveDarwinLsofOptions,
  type WindowsNativeExeCompileRunner,
} from './ptyManager.js';
export { MIRROR_SCROLLBACK_LINES, type PaneSnapshot } from './terminalMirror.js';
export { PaneResizeArbitrator, type ArbitratedPtySize } from './paneResizeArbitrator.js';
export {
  DEFAULT_TERMINAL_DISPLAY_FACTS,
  TerminalQueryParser,
  buildTerminalQueryReply,
  formatHexColorAsOscRgb,
  resolveEffectiveDisplayFacts,
  type OscColorQueryCode,
  type TerminalQuery,
} from './terminalQueryResponder.js';
export {
  GitManager,
  cloneWorktreePathZeroCopy,
  parseGitPorcelainZ,
  parseUnifiedDiff,
  recursiveHardLinkOrCopy,
  type ConflictCheckResult,
  type GitCommandRunner,
  type GitManagerCallbacks,
  type MergeActorContext,
  type ParsedPorcelainEntry,
  type TaskDiffOptions,
  type WorkingTreeChangesOptions,
  type WorktreeCleanupCheckResult,
} from './gitManager.js';
export {
  MAX_SHORT_TMP_DIR_BYTES,
  ShortTmpDirManager,
  SHORT_TMP_DIR_NAME_PATTERN,
  resolveShortTmpBaseDir,
  type ShortTmpDirManagerOptions,
} from './shortTmpDir.js';
export {
  Orchestrator,
  type WorkspaceReconciliationResult,
  type WorkspaceWorkflowChange,
} from './orchestrator.js';
export { formatAttachmentsBlock } from './handoffMessage.js';
export { PatrolEngine } from './patrolEngine.js';
export {
  ADVISOR_WATCHDOG_BLOCKING_ALERT_KINDS,
  ADVISOR_WATCHDOG_MESSAGE_PREFIX,
  AdvisorWatchdog,
  buildWakeMessage,
  isTaskActionableForAdvisor,
  type AdvisorWatchdogOptions,
  type AdvisorWatchdogSkipReason,
  type AdvisorWatchdogTickResult,
} from './advisorWatchdog.js';
export {
  startDaemonServer,
  isLoopbackHost,
  normalizeInternalDaemonUrl,
  isOriginAllowed,
  parseAllowedOrigins,
  parseRequestUrl,
  type DaemonServerHandle,
  type DaemonServerOptions,
  type OriginCheckOptions,
} from './server.js';

async function main(): Promise<void> {
  const dataDir = resolveDefaultDataDir(process.platform, process.env, homedir());
  const dbPath = process.env.TWENTYFOUR_DB_PATH ?? join(dataDir, '24hours.db');
  const handle = await startDaemonServer({ dataDir, dbPath, enableAutoStartPanes: true });
  console.log(`[24hours-daemon] listening on ${handle.url} (db: ${dbPath})`);
  process.send?.({ url: handle.url });

  const shutdown = async () => {
    await handle.stop();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error('[24hours-daemon] fatal startup error:', err);
    process.exit(1);
  });
}
