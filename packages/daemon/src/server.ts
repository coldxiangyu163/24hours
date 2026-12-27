import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import type { WebSocketServer } from 'ws';
import type { InspectCliAndSkillsOptions } from '@24hours/cli/install';
import {
  API_ROUTES,
  orderId,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  MAX_ATTACHMENT_UPLOAD_BYTES,
  WEB_UI_AUTH_REQUIRED_ERROR_CODE,
  resolveDefaultDataDir,
} from '@24hours/shared';
import { openDaemonDatabase, type DaemonDatabase } from './db.js';
import { AdvisorWatchdog } from './advisorWatchdog.js';
import { DaemonHttpError } from './errors.js';
import { WorkPlanService } from './orders/plans.js';
import { GitManager } from './gitManager.js';
import { Orchestrator } from './orchestrator.js';
import { PatrolEngine } from './patrolEngine.js';
import { PrExporter, type PrCommandRunner } from './prExporter.js';
import { PtyManager } from './ptyManager.js';
import { CliScanner } from './scanner.js';
import { ShortTmpDirManager } from './shortTmpDir.js';
import { DaemonStore, getPanePermissionAlertFingerprint } from './store.js';
import {
  WebAuthSessionManager,
  isCookieWriteCsrfSafe,
  resolveDefaultWebUiDir,
  resolveEffectiveRequestHost,
  resolveEffectiveRequestProtocol,
} from './webUi.js';
import { WebhookNotifier, type WebhookDnsLookup } from './webhookNotifier.js';
import {
  createTeamDraftCache,
  type ApiRequestContext,
  type DaemonRouteContext,
  type WorkspaceRouteContext,
} from './server/context.js';
import {
  authenticateHttpRequest,
  buildCorsHeaders,
  decodeSegment,
  handleWebUiRequest,
  isLoopbackHost,
  isOriginAllowed,
  normalizeInternalDaemonUrl,
  parseAllowedOrigins,
  parseRequestUrl,
  sendError,
  type OriginCheckOptions,
} from './server/webUiAuth.js';
import { createDaemonWsHub } from './server/wsHub.js';
import { handleWorkspacePanesRoutes } from './server/routes/panes.js';
import {
  handleWebhookRoutes,
  handleWorkspacePatrolsAlertsRoutes,
} from './server/routes/patrolsWebhooks.js';
import {
  handleAttachmentRoutes,
  handleSystemPostAuthRoutes,
  handleSystemPreAuthRoutes,
} from './server/routes/system.js';
import { handleWorkspaceOrderRoutes } from './server/routes/orders.js';
import { handleWorkspaceTasksRoutes } from './server/routes/tasks.js';
import {
  handleWorkspaceCollectionRoutes,
  handleWorkspaceScopedRoutes,
} from './server/routes/workspaces.js';

export {
  isLoopbackHost,
  normalizeInternalDaemonUrl,
  parseAllowedOrigins,
  isOriginAllowed,
  parseRequestUrl,
  type OriginCheckOptions,
};

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  dataDir?: string;
  authToken?: string;
  allowedOrigins?: string[];
  cliEntryPath?: string;
  silenceIdleMs?: number;
  stallCheckIntervalMs?: number;
  restartBackoffBaseMs?: number;
  automatedWriteChunkBytes?: number;
  automatedWriteChunkDelayMs?: number;
  deliveryVerifyMs?: number;
  inlineAutomatedMaxBytes?: number;
  inlineAutomatedMaxLines?: number;
  enablePatrolScheduler?: boolean;
  /** Enable automatic background scheduling for the guarded Advisor idle watchdog (default `true`). */
  enableAdvisorWatchdog?: boolean;
  /** Optional wall-clock override for AdvisorWatchdog (for deterministic tests). */
  advisorWatchdogNow?: () => number;
  /** Optional continuous silence threshold override for AdvisorWatchdog (defaults to 60_000ms). */
  advisorWatchdogSilenceMs?: number;
  /** Optional max consecutive ineffective wakes before AdvisorWatchdog pauses & alerts (defaults to 3). */
  advisorWatchdogMaxIneffectiveWakes?: number;
  /** Auto-start panes for workspaces configured with `autoStartPanes: true` on daemon startup (default `true`). */
  enableAutoStartPanes?: boolean;
  /** Optional isolated parent directory for 24hours short TMPDIR allocations. */
  shortTmpBaseDir?: string;
  /** Optional timeout override for `worktreeSetupCommand` (defaults to `DEFAULT_WORKTREE_SETUP_TIMEOUT_MS`). */
  worktreeSetupTimeoutMs?: number;
  /** Optional isolated overrides for `/api/install/*` inspection & installation (used in tests). */
  installOptions?: InspectCliAndSkillsOptions;
  /** Optional override for binary attachment upload limit (defaults to `MAX_ATTACHMENT_UPLOAD_BYTES`). */
  maxAttachmentUploadBytes?: number;
  /** Optional outbound webhook HTTP timeout override in ms (defaults to `DEFAULT_WEBHOOK_TIMEOUT_MS`). */
  webhookTimeoutMs?: number;
  /** Optional outbound webhook burst dedup window override in ms (defaults to `DEFAULT_WEBHOOK_DEDUP_WINDOW_MS`). */
  webhookDedupWindowMs?: number;
  /** Optional wall-clock override for WebhookNotifier (for deterministic tests). */
  webhookNow?: () => number;
  /** Optional DNS lookup override for WebhookNotifier (for deterministic offline SSRF tests). */
  webhookDnsLookup?: WebhookDnsLookup;
  /** Optional max concurrent outbound webhook deliveries (defaults to 8). */
  webhookMaxConcurrentDeliveries?: number;
  /** Optional max queued outbound webhook deliveries (defaults to 128). */
  webhookMaxQueuedDeliveries?: number;
  /** Optional injectable command runner for GitHub PR preview/export (`git` & `gh`) used in offline tests. */
  prCommandRunner?: PrCommandRunner;
  /** Explicit opt-in flag for serving the authenticated remote Web UI (default `false`; also `TWENTYFOUR_ENABLE_WEB_UI=1`). */
  enableWebUi?: boolean;
  /** Optional directory containing built renderer static assets (`TWENTYFOUR_WEB_UI_DIR`). */
  webUiDir?: string;
  /** Trust reverse-proxy `X-Forwarded-Proto` / `X-Forwarded-For` headers (`TWENTYFOUR_TRUST_PROXY=1`). */
  trustProxy?: boolean;
  /** Optional HttpOnly session TTL override in ms (defaults to 12 hours). */
  sessionTtlMs?: number;
  /** Optional one-time WS ticket TTL override in ms (defaults to 30 seconds). */
  wsTicketTtlMs?: number;
  /** Optional login failure rate-limit threshold per IP window (defaults to 5). */
  loginRateLimitMaxFailures?: number;
  /** Optional login failure rate-limit window in ms (defaults to 60_000). */
  loginRateLimitWindowMs?: number;
  /** Optional deterministic wall-clock override for auth sessions, tickets, and rate limits. */
  authNow?: () => number;
  /** Optional platform override for PTY launch carrier/Win32 wrapper checks (defaults to process.platform). */
  platform?: NodeJS.Platform;
}

export interface DaemonServerHandle {
  server: Server;
  wss: WebSocketServer;
  database: DaemonDatabase;
  store: DaemonStore;
  scanner: CliScanner;
  shortTmpDirManager: ShortTmpDirManager;
  ptyManager: PtyManager;
  gitManager: GitManager;
  prExporter: PrExporter;
  orchestrator: Orchestrator;
  patrolEngine: PatrolEngine;
  advisorWatchdog: AdvisorWatchdog;
  webhookNotifier: WebhookNotifier;
  dataDir: string;
  host: string;
  port: number;
  url: string;
  webUiEnabled: boolean;
  webUiDir?: string;
  stop(): Promise<void>;
}

export async function startDaemonServer(
  options: DaemonServerOptions = {},
): Promise<DaemonServerHandle> {
  const host = options.host ?? process.env.TWENTYFOUR_HOST ?? DEFAULT_DAEMON_HOST;
  const requestedPort =
    options.port ?? Number(process.env.TWENTYFOUR_PORT ?? DEFAULT_DAEMON_PORT);
  const dataDir =
    options.dataDir ?? resolveDefaultDataDir(process.platform, process.env, homedir());
  const dbPath = options.dbPath ?? ':memory:';
  const rawAuthToken = options.authToken ?? process.env.TWENTYFOUR_AUTH_TOKEN;
  const authToken = rawAuthToken && rawAuthToken.trim().length > 0 ? rawAuthToken.trim() : undefined;
  const authEnabled = Boolean(authToken);
  const envEnableWebUi = (process.env.TWENTYFOUR_ENABLE_WEB_UI ?? '').trim().toLowerCase();
  const enableWebUi =
    options.enableWebUi ?? (envEnableWebUi === '1' || envEnableWebUi === 'true');
  const envTrustProxy = (process.env.TWENTYFOUR_TRUST_PROXY ?? '').trim().toLowerCase();
  const trustProxy =
    options.trustProxy ?? (envTrustProxy === '1' || envTrustProxy === 'true');

  // FAIL-CLOSED GUARD: Opt-in hosted Web UI bound to a non-loopback address MUST require authToken.
  if (enableWebUi && !isLoopbackHost(host) && !authEnabled) {
    const message = `[${WEB_UI_AUTH_REQUIRED_ERROR_CODE}] Refusing to start hosted Web UI on non-loopback host "${host}" without TWENTYFOUR_AUTH_TOKEN. Configure authToken before exposing Web UI remotely.`;
    console.error(`[24hours-daemon] ERROR: ${message}`);
    throw new DaemonHttpError(500, WEB_UI_AUTH_REQUIRED_ERROR_CODE, message);
  }

  const rawWebUiDir = options.webUiDir ?? process.env.TWENTYFOUR_WEB_UI_DIR;
  const resolvedWebUiDir = enableWebUi
    ? rawWebUiDir && rawWebUiDir.trim().length > 0
      ? rawWebUiDir.trim()
      : resolveDefaultWebUiDir()
    : undefined;

  const webAuth = new WebAuthSessionManager({
    sessionTtlMs: options.sessionTtlMs,
    wsTicketTtlMs: options.wsTicketTtlMs,
    loginRateLimitMaxFailures: options.loginRateLimitMaxFailures,
    loginRateLimitWindowMs: options.loginRateLimitWindowMs,
    now: options.authNow,
  });

  const insecureNonLoopback = !isLoopbackHost(host) && !authEnabled;
  const securityWarnings: string[] = [];
  if (insecureNonLoopback) {
    const warning = `Daemon is bound to non-loopback address "${host}" without TWENTYFOUR_AUTH_TOKEN. Set authToken to protect remote access.`;
    securityWarnings.push(warning);
    console.warn(`[24hours-daemon] SECURITY WARNING: ${warning}`);
  }

  const extraAllowedOrigins = parseAllowedOrigins(options.allowedOrigins);
  const enableAutoStartPanes = options.enableAutoStartPanes ?? true;
  const maxAttachmentUploadBytes =
    typeof options.maxAttachmentUploadBytes === 'number' &&
    Number.isFinite(options.maxAttachmentUploadBytes) &&
    options.maxAttachmentUploadBytes > 0
      ? options.maxAttachmentUploadBytes
      : MAX_ATTACHMENT_UPLOAD_BYTES;

  const startedAt = new Date().toISOString();
  const database = openDaemonDatabase(dbPath);
  const store = new DaemonStore(database);
  store.recoverInterruptedHandoffs();
  const scanner = new CliScanner();

  const webhookNotifier = new WebhookNotifier({
    store,
    timeoutMs: options.webhookTimeoutMs,
    dedupWindowMs: options.webhookDedupWindowMs,
    now: options.webhookNow,
    dnsLookup: options.webhookDnsLookup,
    maxConcurrentDeliveries: options.webhookMaxConcurrentDeliveries,
    maxQueuedDeliveries: options.webhookMaxQueuedDeliveries,
  });

  const wsHub = createDaemonWsHub({
    store,
    webAuth,
    webhookNotifier,
    host,
    authToken,
    authEnabled,
    trustProxy,
    extraAllowedOrigins,
  });

  const teamDraftCache = createTeamDraftCache();

  // 退出后会不会自动重启：运行后退出和终端就绪前退出的告警共用这段说明
  const describeAutoRestart = (info: {
    autoRestart: boolean;
    autoRestartSuspended: boolean;
    quickExitCount: number;
    restartCount: number;
  }) =>
    info.autoRestart
      ? `Auto-restarting (attempt #${info.restartCount + 1}).`
      : info.autoRestartSuspended
        ? `Auto-restart stopped after ${info.quickExitCount} quick exits in a row; fix the cause, then start the pane manually.`
        : '';

  // A pane that fails to launch on its own stays exited with nothing retrying it, so always raise an alert.
  // `next` replaces the closing advice when something else (an auto-restart) still retries the pane.
  const alertPaneStartFailed = (
    workspaceId: string,
    paneId: string,
    paneName: string,
    failure: string,
    error: string,
    next = 'Fix the cause, then start the pane manually.',
  ) => {
    const alert = store.createAlert({
      workspaceId,
      kind: 'pane_exited',
      severity: 'error',
      title: `Pane failed to start: ${paneName}`,
      message: `Pane "${paneName}" ${failure}: ${error.replace(/\.+$/, '')}. ${next}`,
      paneId,
    });
    wsHub.broadcastAlert(workspaceId, alert);
  };

  const shortTmpDirManager = new ShortTmpDirManager(
    options.shortTmpBaseDir ? { baseDir: options.shortTmpBaseDir } : {},
  );

  const ptyManager = new PtyManager({
    store,
    scanner,
    dataDir,
    daemonUrl: normalizeInternalDaemonUrl(host, requestedPort),
    authToken,
    platform: options.platform,
    cliEntryPath: options.cliEntryPath,
    silenceIdleMs: options.silenceIdleMs,
    stallCheckIntervalMs: options.stallCheckIntervalMs,
    restartBackoffBaseMs: options.restartBackoffBaseMs,
    automatedWriteChunkBytes: options.automatedWriteChunkBytes,
    automatedWriteChunkDelayMs: options.automatedWriteChunkDelayMs,
    deliveryVerifyMs: options.deliveryVerifyMs,
    inlineAutomatedMaxBytes: options.inlineAutomatedMaxBytes,
    inlineAutomatedMaxLines: options.inlineAutomatedMaxLines,
    shortTmpDirManager,
    resolvePaneDisplayFacts: wsHub.resolvePaneDisplayFacts,
    callbacks: {
      onData: wsHub.handlePtyData,
      onStatus: wsHub.handlePtyStatus,
      onUnexpectedExit: (info) => {
        const restartNote = describeAutoRestart(info);
        const alert = store.createAlert({
          workspaceId: info.workspaceId,
          kind: 'pane_exited',
          severity: info.exitCode && info.exitCode !== 0 ? 'error' : 'warning',
          title: `Pane exited unexpectedly: ${info.paneName}`,
          message: `Pane "${info.paneName}" exited with code ${info.exitCode ?? 'unknown'}.${restartNote ? ` ${restartNote}` : ''}`,
          paneId: info.paneId,
        });
        wsHub.broadcastAlert(info.workspaceId, alert);
      },
      onExitedBeforeReady: (info) => {
        alertPaneStartFailed(
          info.workspaceId,
          info.paneId,
          info.paneName,
          'exited before its terminal was ready',
          `exit code ${info.exitCode}`,
          describeAutoRestart(info) || undefined,
        );
      },
      onAutoRestartFailed: (info) => {
        alertPaneStartFailed(
          info.workspaceId,
          info.paneId,
          info.paneName,
          'could not be restarted automatically',
          info.error,
        );
      },
      onStalled: (info) => {
        const alert = store.createAlert({
          workspaceId: info.workspaceId,
          kind: 'pane_stalled',
          severity: 'warning',
          title: `Pane stalled: ${info.paneName}`,
          message: `Pane "${info.paneName}" has been working with no output for ${Math.round(info.stalledMs / 1000)}s.`,
          paneId: info.paneId,
        });
        wsHub.broadcastAlert(info.workspaceId, alert);
      },
      onPermissionRequest: (info) => {
        const { alert, created } = store.upsertUnacknowledgedAlertByFingerprint({
          workspaceId: info.workspaceId,
          kind: 'human_input_needed',
          severity: 'warning',
          title: `Input requested: ${info.paneName}`,
          message: info.detail || `Pane "${info.paneName}" requested permission/input.`,
          paneId: info.paneId,
          fingerprint: getPanePermissionAlertFingerprint(info.paneId),
        });
        if (created) {
          wsHub.broadcastAlert(info.workspaceId, alert);
        } else {
          wsHub.broadcastAlertUpdated(info.workspaceId, alert);
        }
      },
    },
  });

  const nextSteps = new Set<Promise<void>>();
  let closing = false;
  const gitManager = new GitManager(store, {
    onBoardUpdated: (workspaceId, reason, task) =>
      wsHub.broadcastBoardUpdated(workspaceId, reason, task),
    onAlertCreated: (workspaceId, alert) => wsHub.broadcastAlert(workspaceId, alert),
    onAlertUpdated: wsHub.broadcastAlertUpdated,
    removalLock: ptyManager,
    onBeforeWorktreeCleanup: async ({ workspaceId, worktreePath, repoPath }) =>
      ptyManager.releaseWorktreeSessions(workspaceId, worktreePath, repoPath),
    onTaskMerged: (workspaceId, task) => {
      ptyManager.clearActiveTaskForTaskId(workspaceId, task.id);
      ptyManager.cancelDeliveriesForTask(workspaceId, task.id, 'Task merged.', true);
      const id = orderId(task);
      if (!id || closing) return;
      const follow = Promise.resolve().then(async () => {
        const workspace = store.getWorkspace(workspaceId);
        if (workspace && !closing) await new WorkPlanService(routeCtx).afterMerge(workspace, id);
      }).catch(() => {
        if (closing || !store.getWorkspace(workspaceId)) return;
        const alert = store.createAlert({ workspaceId, taskId: task.id, kind: 'human_input_needed', severity: 'warning',
          title: 'Check work plan after local merge',
          message: 'The local merge is recorded. Check the next step and input version before continuing.' });
        wsHub.broadcastAlert(workspaceId, alert);
      }).finally(() => nextSteps.delete(follow));
      nextSteps.add(follow);
    },
    shortTmpDirManager,
    worktreeSetupTimeoutMs: options.worktreeSetupTimeoutMs,
    buildWorktreeSetupEnv: (workspace, task, worktreePath) =>
      ptyManager.buildControlledCommandEnv(workspace, {
        cwd: worktreePath,
        taskId: task.id,
      }),
  });

  const orchestrator = new Orchestrator({
    store,
    ptyManager,
    gitManager,
    shortTmpDirManager,
    callbacks: {
      onBoardUpdated: (workspaceId, reason, task) =>
        wsHub.broadcastBoardUpdated(workspaceId, reason, task),
      onHandoffCreated: (workspaceId, handoff) => wsHub.broadcastHandoff(workspaceId, handoff),
      onAlertCreated: (workspaceId, alert) => wsHub.broadcastAlert(workspaceId, alert),
      onAlertUpdated: wsHub.broadcastAlertUpdated,
    },
  });

  const prExporter = new PrExporter({
    store,
    gitManager,
    commandRunner: options.prCommandRunner,
    onBoardUpdated: (workspaceId, reason, task) =>
      wsHub.broadcastBoardUpdated(workspaceId, reason, task),
  });

  const patrolEngine = new PatrolEngine({
    store,
    orchestrator,
    schedulerEnabled: options.enablePatrolScheduler ?? true,
    callbacks: {
      onPatrolRun: (workspaceId, run) => wsHub.broadcastPatrolRun(workspaceId, run),
      onAlertUpdated: wsHub.broadcastAlertUpdated,
      onBoardUpdated: (workspaceId, reason, task) =>
        wsHub.broadcastBoardUpdated(workspaceId, reason, task),
      onAlertCreated: (workspaceId, alert) => wsHub.broadcastAlert(workspaceId, alert),
    },
  });

  const advisorWatchdog = new AdvisorWatchdog({
    store,
    ptyManager,
    orchestrator,
    schedulerEnabled: options.enableAdvisorWatchdog ?? true,
    now: options.advisorWatchdogNow,
    silenceThresholdMs: options.advisorWatchdogSilenceMs,
    maxIneffectiveWakes: options.advisorWatchdogMaxIneffectiveWakes,
    onAlertCreated: wsHub.broadcastAlert,
    onAlertUpdated: wsHub.broadcastAlertUpdated,
  });

  const routeCtx: DaemonRouteContext = {
    host,
    dataDir,
    startedAt,
    authToken,
    authEnabled,
    enableWebUi,
    trustProxy,
    insecureNonLoopback,
    securityWarnings,
    enableAutoStartPanes,
    maxAttachmentUploadBytes,
    installOptions: options.installOptions,
    webAuth,
    store,
    scanner,
    shortTmpDirManager,
    ptyManager,
    gitManager,
    prExporter,
    orchestrator,
    patrolEngine,
    advisorWatchdog,
    webhookNotifier,
    wsHub,
    teamDraftCache,
  };

  const handleApiRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    corsHeaders: Record<string, string>,
  ): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = url.pathname;
    const parts = pathname.split('/').filter(Boolean).map(decodeSegment);
    const noStoreHeaders: Record<string, string> = {
      ...corsHeaders,
      'Cache-Control': 'no-store',
    };
    const reqCtx: ApiRequestContext = {
      req,
      res,
      url,
      method,
      pathname,
      parts,
      corsHeaders,
      noStoreHeaders,
    };

    // 1 - 2.5 Pre-auth routes (health, scoped hooks, auth session/login/logout)
    if (await handleSystemPreAuthRoutes(routeCtx, reqCtx)) return;

    // 3. Optional Bearer or opaque HttpOnly session Cookie auth + CSRF gate for all remaining /api/* endpoints
    const authState = authenticateHttpRequest(req, authToken, webAuth);
    if (authToken && !authState.authenticated) {
      sendError(
        res,
        401,
        'UNAUTHORIZED',
        'Missing or invalid authentication credentials.',
        undefined,
        corsHeaders,
      );
      return;
    }
    if (
      authState.method === 'cookie' &&
      method !== 'GET' &&
      method !== 'HEAD' &&
      method !== 'OPTIONS' &&
      !isCookieWriteCsrfSafe(req, trustProxy)
    ) {
      sendError(
        res,
        403,
        'CSRF_FORBIDDEN',
        'Cookie-authenticated write requests require a matching same-origin Origin or Sec-Fetch-Site header.',
        undefined,
        noStoreHeaders,
      );
      return;
    }

    // 3.5 - 4b. Post-auth system routes (ws-ticket, adapters, cli/skill install)
    if (await handleSystemPostAuthRoutes(routeCtx, reqCtx, authState)) return;

    // 4d. Outbound webhook targets
    if (await handleWebhookRoutes(routeCtx, reqCtx)) return;

    // 4c. Authenticated attachment upload & content streaming
    if (await handleAttachmentRoutes(routeCtx, reqCtx)) return;

    // 5a - 5b. Inspect repository (MUST precede /api/workspaces/:wid) & workspaces collection
    if (await handleWorkspaceCollectionRoutes(routeCtx, reqCtx)) return;

    // 6. Workspace-scoped routes: /api/workspaces/:wid/...
    if (parts[0] === 'api' && parts[1] === 'workspaces' && parts.length >= 3) {
      const workspaceId = parts[2]!;
      const workspace = store.getWorkspace(workspaceId);
      if (!workspace) {
        sendError(
          res,
          404,
          'WORKSPACE_NOT_FOUND',
          `Workspace ${workspaceId} not found.`,
          undefined,
          corsHeaders,
        );
        return;
      }

      const wsCtx: WorkspaceRouteContext = {
        ...reqCtx,
        workspaceId,
        workspace,
      };
      if (await handleWorkspaceScopedRoutes(routeCtx, wsCtx)) return;
      if (await handleWorkspacePanesRoutes(routeCtx, wsCtx)) return;
      if (await handleWorkspaceOrderRoutes(routeCtx, wsCtx)) return;
      if (await handleWorkspaceTasksRoutes(routeCtx, wsCtx)) return;
      if (await handleWorkspacePatrolsAlertsRoutes(routeCtx, wsCtx)) return;
    }

    sendError(res, 404, 'NOT_FOUND', `Route ${method} ${pathname} not found.`, undefined, corsHeaders);
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const reqHost = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    const effectiveProtocol = resolveEffectiveRequestProtocol(req, trustProxy);
    const effectiveHost = resolveEffectiveRequestHost(req, trustProxy);
    const originAllowed = isOriginAllowed(originHeader, reqHost, extraAllowedOrigins, host, {
      trustProxy,
      authEnabled,
      effectiveProtocol,
      effectiveHost,
    });
    const corsHeaders = buildCorsHeaders(originHeader, originAllowed);

    if (method === 'OPTIONS') {
      if (originHeader && !originAllowed) {
        sendError(
          res,
          403,
          'ORIGIN_FORBIDDEN',
          `Origin "${originHeader}" is not allowed.`,
          undefined,
          {},
        );
        return;
      }
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    const url = parseRequestUrl(req.url, reqHost, host);

    // Non-/api, non-/ws routes: disabled by default (404 WEB_UI_DISABLED), or authenticated static Web UI when opted in.
    if (!url.pathname.startsWith('/api') && url.pathname !== API_ROUTES.WS) {
      handleWebUiRequest(req, res, method, url, corsHeaders, {
        enableWebUi,
        resolvedWebUiDir,
        authToken,
        authEnabled,
        webAuth,
      });
      return;
    }

    // Strict browser Origin enforcement on all /api/* routes (blocks cross-origin abuse)
    if (originHeader && !originAllowed) {
      sendError(
        res,
        403,
        'ORIGIN_FORBIDDEN',
        `Origin "${originHeader}" is not allowed.`,
        undefined,
        {},
      );
      return;
    }

    handleApiRequest(req, res, url, corsHeaders).catch((err: unknown) => {
      if (res.headersSent || res.writableEnded) {
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
        return;
      }
      if (err instanceof DaemonHttpError) {
        const extraHeaders =
          err.statusCode === 413 ? { ...corsHeaders, Connection: 'close' } : corsHeaders;
        sendError(res, err.statusCode, err.code, err.message, err.details, extraHeaders);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      sendError(res, 500, 'INTERNAL_ERROR', message, undefined, corsHeaders);
    });
  });

  wsHub.attach(server, ptyManager);

  let stopping: Promise<void> | undefined;
  function stop(): Promise<void> {
    return stopping ??= (async () => {
      closing = true;
      if (nextSteps.size) await Promise.allSettled(nextSteps);
      webAuth.clear();
      wsHub.stopTimersAndBatches();
      webhookNotifier.stop();
      advisorWatchdog.stop();
      patrolEngine.stop();
      ptyManager.stopAll();
      shortTmpDirManager.cleanupAll();
      wsHub.terminateAllClients();
      teamDraftCache.clear();

      await new Promise<void>((resolveClose) => {
        wsHub.wss.close(() => {
          server.close(() => {
            database.close();
            resolveClose();
          });
        });
      });
    })();
  }

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  }).catch(async error => {
    await stop();
    throw error;
  });

  const address = server.address();
  const actualPort =
    typeof address === 'object' && address !== null ? address.port : requestedPort;
  const actualUrl = normalizeInternalDaemonUrl(host, actualPort);
  ptyManager.setDaemonUrl(actualUrl);
  patrolEngine.start();
  advisorWatchdog.start();

  // Honor `autoStartPanes: true` for persisted workspaces on daemon startup
  if (enableAutoStartPanes) {
    for (const ws of store.listWorkspaces()) {
      if (!ws.autoStartPanes) continue;
      for (const pane of ws.panes) {
        try {
          ptyManager.startPane(ws.id, pane.id);
        } catch (err) {
          // Non-fatal for the daemon; the other panes still start.
          alertPaneStartFailed(
            ws.id,
            pane.id,
            pane.name,
            'could not be started with the daemon',
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }
  }

  return {
    server,
    wss: wsHub.wss,
    database,
    store,
    scanner,
    shortTmpDirManager,
    ptyManager,
    gitManager,
    prExporter,
    orchestrator,
    patrolEngine,
    advisorWatchdog,
    webhookNotifier,
    dataDir,
    host,
    port: actualPort,
    url: actualUrl,
    webUiEnabled: enableWebUi,
    ...(resolvedWebUiDir ? { webUiDir: resolvedWebUiDir } : {}),
    stop,
  };
}
