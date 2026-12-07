import { createReadStream, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { createHash, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  InstallConflictError,
  InstallSourceUnavailableError,
  executeCliAndSkillsInstall,
  inspectCliAndSkillsStatus,
  type InspectCliAndSkillsOptions,
} from '@24hours/cli/install';
import {
  API_ROUTES,
  APP_VERSION,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_REVIEW_MODE,
  INSTALL_CONFLICT_ERROR_CODE,
  INSTALL_SOURCE_UNAVAILABLE_ERROR_CODE,
  MAX_ATTACHMENT_UPLOAD_BYTES,
  MAX_GIT_COMMITS_LIMIT,
  PANE_BUFFER_READ_MODES,
  PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE,
  SQUAD_TEMPLATES,
  WEB_UI_AUTH_REQUIRED_ERROR_CODE,
  WEB_UI_DISABLED_ERROR_CODE,
  WS_TICKET_SUBPROTOCOL_PREFIX,
  isPaneBufferReadMode,
  isPaneStatus,
  isTaskStatus,
  parseWsClientMessage,
  resolveDefaultDataDir,
  validateCreateHandoffRequest,
  validateCreatePaneRequest,
  validateCreatePatrolRequest,
  validateCreateTaskRequest,
  validateCreateWebhookRequest,
  validateCreateWorkspaceRequest,
  validateDigestSinceHours,
  validateExportPrRequest,
  validateInspectRepoRequest,
  validateInstallCliAndSkillsRequest,
  validateMergeRequest,
  validateRecordReviewRequest,
  validateSendPaneMessageRequest,
  validateSendWorkspaceDigestRequest,
  validateTransferTaskRequest,
  validateTrustRepoConfigRequest,
  validateUpdatePaneRequest,
  validateUpdatePatrolRequest,
  validateUpdateTaskRequest,
  validateUpdateWebhookRequest,
  validateUpdateWorkspaceRequest,
  type Alert,
  type ApiErrorResponse,
  type AuthLogoutResponse,
  type AuthSessionResponse,
  type BoardUpdateReason,
  type DaemonHealth,
  type GetAdaptersResponse,
  type HandoffEvent,
  type HookEventPayload,
  type InstallCliAndSkillsResponse,
  type ListWorkspacesResponse,
  type PatrolConfig,
  type PatrolRun,
  type PatrolUpdateAction,
  type ReportPaneStatusRequest,
  type Task,
  type TaskAttachmentSource,
  type TerminalDisplayFacts,
  type UploadAttachmentResponse,
  type WorkspaceConfig,
  type WorkspaceGitCommitsScope,
  type WorkspaceRuntimeSummary,
  type WorkspaceSnapshotResponse,
  type WorkspaceTaskSummary,
  type WorkspaceUpdateAction,
  type WsPtyDataEvent,
  type WsServerEvent,
} from '@24hours/shared';
import { openDaemonDatabase, type DaemonDatabase } from './db.js';
import { AdvisorWatchdog } from './advisorWatchdog.js';
import {
  buildAttachmentContentDisposition,
  resolveAllowedAttachmentFile,
  saveUploadedAttachment,
} from './attachments.js';
import { buildWorkspaceDigest } from './digest.js';
import { DaemonHttpError } from './errors.js';
import { GitManager } from './gitManager.js';
import { Orchestrator } from './orchestrator.js';
import { PaneResizeArbitrator } from './paneResizeArbitrator.js';
import { resolveEffectiveDisplayFacts } from './terminalQueryResponder.js';
import { PatrolEngine } from './patrolEngine.js';
import { PtyManager, isTerminalProtocolResponse } from './ptyManager.js';
import { CliScanner } from './scanner.js';
import { ShortTmpDirManager } from './shortTmpDir.js';
import { DaemonStore, getPanePermissionAlertFingerprint } from './store.js';
import { updateTaskWithAlerts } from './taskAlerts.js';
import type { PaneSnapshot } from './terminalMirror.js';
import { listWorkspaceFiles, readWorkspaceFileContent, searchWorkspaceFiles } from './workspaceFiles.js';
import { PrExporter, type PrCommandRunner } from './prExporter.js';
import {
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
} from './webUi.js';
import { WebhookNotifier, type WebhookDnsLookup } from './webhookNotifier.js';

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

interface PendingPtyReplay {
  events: WsPtyDataEvent[];
  chars: number;
  timer: NodeJS.Timeout;
  fallback(): void;
}

interface WsClientState {
  id: string;
  ws: WebSocket;
  authSessionId?: string;
  workspaceSubs: Set<string>;
  paneSubs: Map<string, PendingPtyReplay | null>; // null marks a live subscription
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const PTY_SNAPSHOT_TIMEOUT_MS = 1_500;
const MAX_PENDING_PTY_CHARS = 1024 * 1024;
const MAX_PENDING_PTY_CHUNKS = 4_096;

/**
 * Returns true if `host` refers to a local loopback interface (`127.x.x.x`, `localhost`, `::1`).
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized) return false;
  if (normalized === 'localhost' || normalized === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  return false;
}

/**
 * Normalizes wildcard bind hosts (`0.0.0.0`, `::`, `[::]`, `''`) into reachable local loopback
 * URLs (`127.0.0.1` / `[::1]`) for internal daemon/CLI/PTY env vars (`TWENTYFOUR_DAEMON_URL`,
 * `TWENTYFOUR_API_URL`).
 */
export function normalizeInternalDaemonUrl(host: string, port: number): string {
  const trimmed = host.trim();
  if (!trimmed || trimmed === '0.0.0.0') {
    return `http://127.0.0.1:${port}`;
  }
  if (trimmed === '::' || trimmed === '[::]' || trimmed === '0:0:0:0:0:0:0:0') {
    return `http://[::1]:${port}`;
  }
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `http://[${trimmed}]:${port}`;
  }
  return `http://${trimmed}:${port}`;
}

export function parseAllowedOrigins(
  explicit?: readonly string[],
  envValue: string | undefined = process.env.TWENTYFOUR_ALLOWED_ORIGINS,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw.trim().replace(/\/+$/, '');
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(cleaned);
    }
  };
  if (explicit) {
    for (const item of explicit) add(item);
  }
  if (envValue) {
    for (const part of envValue.split(',')) add(part);
  }
  return result;
}

export interface OriginCheckOptions {
  trustProxy?: boolean;
  authEnabled?: boolean;
  effectiveProtocol?: 'http:' | 'https:';
  effectiveHost?: string;
}

/**
 * Strict Origin validator used on BOTH HTTP `/api/*` requests and WebSocket `upgrade` handshakes
 * to block Cross-Site WebSocket Hijacking (CSWSH) RCE, DNS rebinding, and cross-origin abuse.
 *
 * Allowed:
 * - Absent `Origin` header (non-browser CLI/curl/Node)
 * - Loopback origins (`http(s)://localhost(:port)?`, `http(s)://127.0.0.1(:port)?`, `http(s)://[::1](:port)?`)
 * - Desktop shell schemes (`file://...`, `app://...`)
 * - Explicit `allowedOrigins` / `TWENTYFOUR_ALLOWED_ORIGINS` allowlist entries
 * - Exact same-origin (matching normalized effective host & protocol) when `bindHost` is non-loopback
 *   (e.g. `0.0.0.0`, `::`, LAN IP) OR when `trustProxy && authEnabled` is explicitly enabled for a
 *   reverse-proxied loopback daemon; when bound to loopback without `trustProxy && authEnabled`,
 *   non-loopback `Host` + `Origin` pairs are rejected to prevent DNS rebinding attacks.
 *
 * Explicitly rejected:
 * - `Origin: null` (sandboxed cross-site iframes)
 * - Any external web origin (e.g. `https://evil.com`, `http://localhost.evil.com`)
 * - Protocol-downgrade origins (e.g. `http://24h.example.com` against `X-Forwarded-Proto: https`)
 * - DNS rebinding (`Host: evil.com:<port>` + `Origin: http://evil.com:<port>`) on loopback daemons
 */
export function isOriginAllowed(
  origin: string | undefined,
  requestHost: string | undefined,
  extraAllowedOrigins: readonly string[] = [],
  bindHost: string = DEFAULT_DAEMON_HOST,
  options: OriginCheckOptions = {},
): boolean {
  if (origin === undefined || origin.trim().length === 0) {
    return true;
  }

  const trimmed = origin.trim();
  const normalized = trimmed.replace(/\/+$/, '');

  // Never allow opaque `null` origin (sandboxed iframes / hostile cross-site contexts)
  if (normalized.toLowerCase() === 'null') {
    return false;
  }

  // Desktop Electron / custom shell schemes (check raw trimmed value before stripping trailing slashes)
  if (/^(file|app):\/\//i.test(trimmed)) {
    return true;
  }

  // Explicit allowlist match
  const lowerNormalized = normalized.toLowerCase();
  for (const allowed of extraAllowedOrigins) {
    if (allowed.trim().replace(/\/+$/, '').toLowerCase() === lowerNormalized) {
      return true;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  // Strict loopback hostname match (blocks localhost.evil.com)
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]'
  ) {
    return true;
  }

  // Exact same-origin check:
  // - Non-loopback bind (`0.0.0.0`, `::`, LAN IP)
  // - Loopback bind ONLY when explicitly opted into trusted reverse proxy + auth (`trustProxy && authEnabled`)
  // When bound to loopback without `trustProxy && authEnabled`, disallow arbitrary Host==Origin to defeat DNS rebinding.
  const trustedProxySameOrigin = Boolean(options.trustProxy && options.authEnabled);
  if (!isLoopbackHost(bindHost) || trustedProxySameOrigin) {
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return false;
    }
    const effectiveProtocol =
      options.effectiveProtocol ??
      (trustedProxySameOrigin ? 'http:' : (parsed.protocol as 'http:' | 'https:'));
    const effectiveHostRaw =
      options.effectiveHost !== undefined ? options.effectiveHost : requestHost;
    const normalizedEffectiveHost = normalizeHostWithDefaultPort(
      effectiveHostRaw,
      effectiveProtocol,
    );
    if (
      normalizedEffectiveHost &&
      parsed.protocol === effectiveProtocol &&
      parsed.host.toLowerCase() === normalizedEffectiveHost
    ) {
      return true;
    }
  }

  return false;
}

function formatUrlHost(rawHost: string): string {
  const trimmed = rawHost.trim();
  if (!trimmed) return '127.0.0.1';
  if (!trimmed.startsWith('[') && (trimmed.match(/:/g)?.length ?? 0) >= 2) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

export function parseRequestUrl(
  reqUrl: string | undefined,
  reqHost: string | undefined,
  fallbackHost: string,
): URL {
  const primary = formatUrlHost(reqHost && reqHost.trim().length > 0 ? reqHost : fallbackHost);
  try {
    return new URL(reqUrl ?? '/', `http://${primary}`);
  } catch {
    return new URL(reqUrl ?? '/', `http://${formatUrlHost(fallbackHost)}`);
  }
}

function buildCorsHeaders(
  origin: string | undefined,
  originAllowed: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, X-Hook-Token, X-Pane-Id, Idempotency-Key, X-Attachment-Name, X-Attachment-Mime, X-Attachment-Source',
    'Access-Control-Expose-Headers': 'Content-Disposition, Content-Type',
  };
  if (origin && origin.trim().length > 0 && originAllowed) {
    headers['Access-Control-Allow-Origin'] = origin.trim();
    headers.Vary = 'Origin';
  }
  return headers;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  corsHeaders: Record<string, string> = {},
): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...corsHeaders,
  });
  res.end(JSON.stringify(body));
}

function sendError(
  res: ServerResponse,
  statusCode: number,
  code: string,
  message: string,
  details?: unknown,
  corsHeaders: Record<string, string> = {},
): void {
  const payload: ApiErrorResponse = {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
  };
  sendJson(res, statusCode, payload, corsHeaders);
}

const WS_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const WS_BACKPRESSURE_CLOSE_BYTES = 16 * 1024 * 1024;
const WS_PTY_BATCH_WINDOW_MS = 4;
const WS_PTY_BATCH_MAX_CHARS = 32 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;

interface PendingPtyDataBatch {
  workspaceId: string;
  paneId: string;
  chunks: string[];
  chars: number;
  firstSeq: number;
  lastSeq: number;
  lastTs: string;
  timer?: NodeJS.Timeout;
}

function sendRawWs(ws: WebSocket, payload: string): void {
  if (ws.readyState !== ws.OPEN) return;
  if (ws.bufferedAmount > WS_BACKPRESSURE_CLOSE_BYTES) {
    try {
      ws.close(1008, 'Slow consumer backpressure limit exceeded');
    } catch {
      // ignore close errors
    }
    return;
  }
  try {
    ws.send(payload);
  } catch {
    // ignore closed/errored socket write races
  }
}

function sendWs(ws: WebSocket, event: WsServerEvent): void {
  if (ws.readyState === ws.OPEN) {
    sendRawWs(ws, JSON.stringify(event));
  }
}

function discardPtySubscription(client: WsClientState, paneId: string): void {
  const pending = client.paneSubs.get(paneId);
  if (pending) {
    clearTimeout(pending.timer);
    pending.events.length = 0;
  }
  client.paneSubs.delete(paneId);
}

function safeTokenEquals(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  // Hash to fixed 32-byte digests before timingSafeEqual so token length cannot leak via timing.
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    return token.length > 0 ? token : undefined;
  }
  return undefined;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      req.resume();
      throw new DaemonHttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 2MB limit.');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};

  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new DaemonHttpError(
      400,
      'INVALID_JSON',
      `Invalid JSON request body: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const rawLength = req.headers['content-length'];
  if (typeof rawLength === 'string') {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      throw new DaemonHttpError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Attachment exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB upload limit.`,
      );
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      req.resume();
      throw new DaemonHttpError(
        413,
        'PAYLOAD_TOO_LARGE',
        `Attachment exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB upload limit.`,
      );
    }
    chunks.push(buf);
  }

  if (total === 0) {
    throw new DaemonHttpError(400, 'EMPTY_ATTACHMENT', 'Attachment upload body is empty.');
  }

  return Buffer.concat(chunks, total);
}

function decodeHeaderSegment(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

function decodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export async function startDaemonServer(
  options: DaemonServerOptions = {},
): Promise<DaemonServerHandle> {
  const host = options.host ?? process.env.TWENTYFOUR_HOST ?? DEFAULT_DAEMON_HOST;
  const requestedPort =
    options.port ?? Number(process.env.TWENTYFOUR_PORT ?? DEFAULT_DAEMON_PORT);
  const dataDir =
    options.dataDir ??
    resolveDefaultDataDir(process.platform, process.env, homedir());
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
    const message =
      `[${WEB_UI_AUTH_REQUIRED_ERROR_CODE}] Refusing to start hosted Web UI on non-loopback host "${host}" without TWENTYFOUR_AUTH_TOKEN. Configure authToken before exposing Web UI remotely.`;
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

  const authenticateHttpRequest = (
    req: IncomingMessage,
  ): { authenticated: boolean; method: 'none' | 'bearer' | 'cookie'; sessionId?: string } => {
    if (!authToken) {
      return { authenticated: true, method: 'none' };
    }
    const bearer = extractBearerToken(req);
    if (safeTokenEquals(bearer, authToken)) {
      return { authenticated: true, method: 'bearer' };
    }
    const cookieSessionId = parseSessionCookie(req.headers.cookie);
    if (cookieSessionId && webAuth.validateSession(cookieSessionId)) {
      return { authenticated: true, method: 'cookie', sessionId: cookieSessionId };
    }
    return { authenticated: false, method: 'none' };
  };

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
  const scanner = new CliScanner();

  const clients = new Set<WsClientState>();
  const workspaceSubscribers = new Map<string, Set<WsClientState>>();
  const paneSubscribers = new Map<string, Set<WsClientState>>();
  const pendingPtyBatches = new Map<string, PendingPtyDataBatch>();
  const resizeArbitrator = new PaneResizeArbitrator();
  const clientDisplayFacts = new Map<string, TerminalDisplayFacts>();
  let lastKnownDisplayFacts: TerminalDisplayFacts | undefined;
  let nextWsClientSeq = 0;

  const addWorkspaceSubscriber = (client: WsClientState, workspaceId: string): void => {
    client.workspaceSubs.add(workspaceId);
    let set = workspaceSubscribers.get(workspaceId);
    if (!set) {
      set = new Set();
      workspaceSubscribers.set(workspaceId, set);
    }
    set.add(client);
  };

  const removeWorkspaceSubscriber = (client: WsClientState, workspaceId: string): void => {
    client.workspaceSubs.delete(workspaceId);
    const set = workspaceSubscribers.get(workspaceId);
    if (set) {
      set.delete(client);
      if (set.size === 0) workspaceSubscribers.delete(workspaceId);
    }
  };

  const addPaneSubscriber = (
    client: WsClientState,
    paneId: string,
    sub: PendingPtyReplay | null,
  ): void => {
    client.paneSubs.set(paneId, sub);
    let set = paneSubscribers.get(paneId);
    if (!set) {
      set = new Set();
      paneSubscribers.set(paneId, set);
    }
    set.add(client);
  };

  const removePaneSubscriber = (client: WsClientState, paneId: string): void => {
    discardPtySubscription(client, paneId);
    const set = paneSubscribers.get(paneId);
    if (set) {
      set.delete(client);
      if (set.size === 0) paneSubscribers.delete(paneId);
    }
  };

  const cleanupWsClient = (client: WsClientState): void => {
    if (!clients.has(client)) return;
    for (const paneId of [...client.paneSubs.keys()]) {
      removePaneSubscriber(client, paneId);
    }
    for (const wsId of [...client.workspaceSubs]) {
      removeWorkspaceSubscriber(client, wsId);
    }
    clients.delete(client);
    clientDisplayFacts.delete(client.id);
    for (const { paneId, size } of resizeArbitrator.removeClient(client.id)) {
      ptyManager.resize(paneId, size.cols, size.rows);
    }
  };

  const disconnectSessionWsClients = (sessionId: string, reason: string): void => {
    for (const client of [...clients]) {
      if (client.authSessionId !== sessionId) continue;
      cleanupWsClient(client);
      try {
        client.ws.close(4001, reason);
      } catch {
        try {
          client.ws.terminate();
        } catch {
          // ignore
        }
      }
    }
  };

  const flushPaneDataBatch = (paneId: string): void => {
    const batch = pendingPtyBatches.get(paneId);
    if (!batch) return;
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = undefined;
    }
    pendingPtyBatches.delete(paneId);

    const subs = paneSubscribers.get(paneId);
    if (!subs || subs.size === 0 || batch.chunks.length === 0) return;

    const data = batch.chunks.length === 1 ? batch.chunks[0]! : batch.chunks.join('');
    const wsEvent: WsPtyDataEvent = {
      type: 'pty:data',
      workspaceId: batch.workspaceId,
      paneId: batch.paneId,
      data,
      seq: batch.lastSeq,
      ...(batch.firstSeq < batch.lastSeq ? { firstSeq: batch.firstSeq } : {}),
      ts: batch.lastTs,
    };
    const payload = JSON.stringify(wsEvent);
    for (const client of subs) {
      if (client.paneSubs.get(paneId) === null) {
        sendRawWs(client.ws, payload);
      }
    }
  };

  const clearPaneSubscriptions = (paneId: string): void => {
    const batch = pendingPtyBatches.get(paneId);
    if (batch?.timer) clearTimeout(batch.timer);
    pendingPtyBatches.delete(paneId);
    const subs = paneSubscribers.get(paneId);
    if (!subs) return;
    for (const client of [...subs]) {
      removePaneSubscriber(client, paneId);
    }
  };

  const clearWorkspaceSubscriptions = (workspaceId: string): void => {
    const subs = workspaceSubscribers.get(workspaceId);
    if (!subs) return;
    for (const client of [...subs]) {
      removeWorkspaceSubscriber(client, workspaceId);
    }
  };

  const resolvePaneDisplayFacts = (paneId: string): TerminalDisplayFacts => {
    const ownerId = resizeArbitrator.getActiveOwner(paneId);
    if (ownerId) {
      const ownerFacts = clientDisplayFacts.get(ownerId);
      if (ownerFacts) {
        return resolveEffectiveDisplayFacts(ownerFacts, lastKnownDisplayFacts);
      }
    }
    for (const activeClientId of resizeArbitrator.getActiveClients(paneId)) {
      const activeFacts = clientDisplayFacts.get(activeClientId);
      if (activeFacts) {
        return resolveEffectiveDisplayFacts(activeFacts, lastKnownDisplayFacts);
      }
    }
    return resolveEffectiveDisplayFacts(lastKnownDisplayFacts);
  };

  // Lightweight bounded in-memory idempotency cache for POST /api/workspaces/:id/tasks
  // so client retries after a dropped response never create duplicate cards (no DB migration).
  const TASK_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
  const TASK_IDEMPOTENCY_MAX_ENTRIES = 1_000;
  const TASK_IDEMPOTENCY_KEY_MAX_LEN = 128;
  const taskCreateIdempotencyCache = new Map<string, { taskId: string; expiresAt: number }>();

  const pruneTaskIdempotencyCache = (now: number): void => {
    for (const [cacheKey, entry] of taskCreateIdempotencyCache) {
      if (entry.expiresAt <= now) {
        taskCreateIdempotencyCache.delete(cacheKey);
      }
    }
  };

  const lookupIdempotentTask = (workspaceId: string, key: string): Task | null => {
    const cacheKey = `${workspaceId}\0${key}`;
    const entry = taskCreateIdempotencyCache.get(cacheKey);
    if (!entry) return null;
    const now = Date.now();
    if (entry.expiresAt <= now) {
      taskCreateIdempotencyCache.delete(cacheKey);
      return null;
    }
    const existing = store.getTask(entry.taskId);
    if (!existing || existing.workspaceId !== workspaceId) {
      taskCreateIdempotencyCache.delete(cacheKey);
      return null;
    }
    return existing;
  };

  const recordIdempotentTask = (workspaceId: string, key: string, taskId: string): void => {
    const now = Date.now();
    pruneTaskIdempotencyCache(now);
    const cacheKey = `${workspaceId}\0${key}`;
    taskCreateIdempotencyCache.delete(cacheKey);
    while (taskCreateIdempotencyCache.size >= TASK_IDEMPOTENCY_MAX_ENTRIES) {
      const oldestKey = taskCreateIdempotencyCache.keys().next().value;
      if (oldestKey === undefined) break;
      taskCreateIdempotencyCache.delete(oldestKey);
    }
    taskCreateIdempotencyCache.set(cacheKey, {
      taskId,
      expiresAt: now + TASK_IDEMPOTENCY_TTL_MS,
    });
  };

  const hasWorkspaceSubscribers = (workspaceId: string): boolean => {
    const direct = workspaceSubscribers.get(workspaceId);
    if (direct && direct.size > 0) return true;
    const wildcard = workspaceSubscribers.get('*');
    return Boolean(wildcard && wildcard.size > 0);
  };

  const broadcastWorkspace = (workspaceId: string, event: WsServerEvent): void => {
    const direct = workspaceSubscribers.get(workspaceId);
    const wildcard = workspaceSubscribers.get('*');
    if ((!direct || direct.size === 0) && (!wildcard || wildcard.size === 0)) return;
    const payload = JSON.stringify(event);
    if (direct) {
      for (const client of direct) {
        sendRawWs(client.ws, payload);
      }
    }
    if (wildcard) {
      for (const client of wildcard) {
        if (!direct || !direct.has(client)) {
          sendRawWs(client.ws, payload);
        }
      }
    }
  };

  const broadcastWorkspaceUpdated = (
    workspaceId: string,
    action: WorkspaceUpdateAction,
    workspace?: WorkspaceConfig,
  ): void => {
    broadcastWorkspace(workspaceId, {
      type: 'workspace:updated',
      workspaceId,
      action,
      ...(workspace !== undefined ? { workspace } : {}),
      ts: new Date().toISOString(),
    });
  };

  const broadcastBoardUpdated = (
    workspaceId: string,
    reason: BoardUpdateReason,
    task?: Task,
  ): void => {
    broadcastWorkspace(workspaceId, {
      type: 'board:updated',
      workspaceId,
      reason,
      taskId: task?.id,
      task,
      ts: new Date().toISOString(),
    });
  };

  const webhookNotifier = new WebhookNotifier({
    store,
    timeoutMs: options.webhookTimeoutMs,
    dedupWindowMs: options.webhookDedupWindowMs,
    now: options.webhookNow,
    dnsLookup: options.webhookDnsLookup,
    maxConcurrentDeliveries: options.webhookMaxConcurrentDeliveries,
    maxQueuedDeliveries: options.webhookMaxQueuedDeliveries,
  });

  const broadcastAlert = (workspaceId: string, alert: Alert): void => {
    broadcastWorkspace(workspaceId, {
      type: 'alert:created',
      workspaceId,
      alert,
      ts: new Date().toISOString(),
    });
    webhookNotifier.notifyAlert(workspaceId, alert);
  };

  const broadcastAlertUpdated = (workspaceId: string, alert: Alert): void => {
    broadcastWorkspace(workspaceId, {
      type: 'alert:updated',
      workspaceId,
      alert,
      ts: new Date().toISOString(),
    });
  };

  const broadcastHandoff = (workspaceId: string, handoff: HandoffEvent): void => {
    if (!hasWorkspaceSubscribers(workspaceId)) return;
    broadcastWorkspace(workspaceId, {
      type: 'handoff:created',
      workspaceId,
      handoff,
      total: store.countHandoffs(workspaceId),
      ts: new Date().toISOString(),
    });
  };

  const broadcastPatrolRun = (workspaceId: string, run: PatrolRun): void => {
    broadcastWorkspace(workspaceId, {
      type: 'patrol:run',
      workspaceId,
      run,
      ts: new Date().toISOString(),
    });
  };

  const broadcastPatrolUpdated = (
    workspaceId: string,
    patrolId: string,
    action: PatrolUpdateAction,
    patrol?: PatrolConfig,
  ): void => {
    broadcastWorkspace(workspaceId, {
      type: 'patrol:updated',
      workspaceId,
      patrolId,
      action,
      ...(patrol !== undefined ? { patrol } : {}),
      ts: new Date().toISOString(),
    });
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
    resolvePaneDisplayFacts,
    callbacks: {
      onData: (ev) => {
        const subs = paneSubscribers.get(ev.paneId);
        if (!subs || subs.size === 0) return;

        let hasLiveSubscriber = false;
        let singleEvent: WsPtyDataEvent | undefined;
        let promotedDuringEvent: Set<WsClientState> | undefined;
        for (const client of subs) {
          const subscription = client.paneSubs.get(ev.paneId);
          if (subscription === undefined) continue;
          if (subscription === null) {
            hasLiveSubscriber = true;
            continue;
          }

          singleEvent ??= {
            type: 'pty:data',
            workspaceId: ev.workspaceId,
            paneId: ev.paneId,
            data: ev.data,
            seq: ev.seq,
            ts: ev.ts,
          };
          const chars = subscription.chars + ev.data.length;
          if (chars > MAX_PENDING_PTY_CHARS || subscription.events.length >= MAX_PENDING_PTY_CHUNKS) {
            // Raw scrollback already includes `ev.data`; exclude this client from re-receiving `ev` below.
            promotedDuringEvent ??= new Set();
            promotedDuringEvent.add(client);
            subscription.fallback();
            continue;
          }
          subscription.chars = chars;
          subscription.events.push(singleEvent);
        }

        if (!hasLiveSubscriber) return;

        // If any replay client was promoted via fallback during this chunk, flush any prior batch
        // and emit `ev` directly ONLY to pre-existing live clients so the newly promoted client
        // never receives `ev.data` twice while still receiving subsequent chunks cleanly.
        if (promotedDuringEvent) {
          flushPaneDataBatch(ev.paneId);
          const payload = JSON.stringify(
            singleEvent ?? {
              type: 'pty:data',
              workspaceId: ev.workspaceId,
              paneId: ev.paneId,
              data: ev.data,
              seq: ev.seq,
              ts: ev.ts,
            },
          );
          for (const client of subs) {
            if (client.paneSubs.get(ev.paneId) === null && !promotedDuringEvent.has(client)) {
              sendRawWs(client.ws, payload);
            }
          }
          return;
        }

        let batch = pendingPtyBatches.get(ev.paneId);
        if (!batch) {
          batch = {
            workspaceId: ev.workspaceId,
            paneId: ev.paneId,
            chunks: [ev.data],
            chars: ev.data.length,
            firstSeq: ev.seq,
            lastSeq: ev.seq,
            lastTs: ev.ts,
          };
          pendingPtyBatches.set(ev.paneId, batch);
        } else {
          batch.chunks.push(ev.data);
          batch.chars += ev.data.length;
          batch.lastSeq = ev.seq;
          batch.lastTs = ev.ts;
        }

        if (batch.chars >= WS_PTY_BATCH_MAX_CHARS) {
          flushPaneDataBatch(ev.paneId);
        } else if (!batch.timer) {
          batch.timer = setTimeout(() => flushPaneDataBatch(ev.paneId), WS_PTY_BATCH_WINDOW_MS);
          batch.timer.unref();
        }
      },
      onStatus: (ev) => {
        flushPaneDataBatch(ev.paneId);
        const paneSubs = paneSubscribers.get(ev.paneId);
        const wsSubs = workspaceSubscribers.get(ev.workspaceId);
        const wildcardSubs = workspaceSubscribers.get('*');
        if (
          (paneSubs && paneSubs.size > 0) ||
          (wsSubs && wsSubs.size > 0) ||
          (wildcardSubs && wildcardSubs.size > 0)
        ) {
          const payload = JSON.stringify({
            type: 'pty:status',
            workspaceId: ev.workspaceId,
            paneId: ev.paneId,
            state: ev.state,
            ts: ev.ts,
          } satisfies WsServerEvent);
          const sent = new Set<WsClientState>();
          for (const group of [paneSubs, wsSubs, wildcardSubs]) {
            if (!group) continue;
            for (const client of group) {
              if (!sent.has(client)) {
                sent.add(client);
                sendRawWs(client.ws, payload);
              }
            }
          }
        }
        if (ev.state.status !== 'waiting_input' && ev.state.status !== 'blocked') {
          const ackedAlerts = store.acknowledgePanePermissionAlerts(ev.workspaceId, ev.paneId);
          for (const alert of ackedAlerts) {
            broadcastAlertUpdated(ev.workspaceId, alert);
          }
        }
      },
      onUnexpectedExit: (info) => {
        const alert = store.createAlert({
          workspaceId: info.workspaceId,
          kind: 'pane_exited',
          severity: info.exitCode && info.exitCode !== 0 ? 'error' : 'warning',
          title: `Pane exited unexpectedly: ${info.paneName}`,
          message: `Pane "${info.paneName}" exited with code ${info.exitCode ?? 'unknown'}.${
            info.autoRestart ? ` Auto-restarting (attempt #${info.restartCount + 1}).` : ''
          }`,
          paneId: info.paneId,
        });
        broadcastAlert(info.workspaceId, alert);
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
        broadcastAlert(info.workspaceId, alert);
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
          broadcastAlert(info.workspaceId, alert);
        } else {
          broadcastAlertUpdated(info.workspaceId, alert);
        }
      },
    },
  });

  const startPtyReplay = (client: WsClientState, paneId: string, workspaceId: string): void => {
    flushPaneDataBatch(paneId);
    const finish = (snapshot: PaneSnapshot | null): void => {
      if (client.paneSubs.get(paneId) !== pending) return;
      clearTimeout(pending.timer);

      if (client.ws.readyState === client.ws.OPEN) {
        // Raw scrollback is updated before onData, including the chunk that can trigger fallback.
        const replay: WsPtyDataEvent = {
          type: 'pty:data',
          workspaceId,
          paneId,
          data: snapshot?.data ?? ptyManager.getPaneRawScrollback(paneId),
          seq: 0,
          ts: new Date().toISOString(),
        };
        if (snapshot) {
          replay.snapshotSeq = snapshot.seq;
          replay.cols = snapshot.cols;
          replay.rows = snapshot.rows;
        }
        sendWs(client.ws, replay);

        if (snapshot) {
          for (const event of pending.events) {
            if (event.seq > snapshot.seq) sendWs(client.ws, event);
          }
        }
      }

      pending.events.length = 0;
      // Flush any live batch accumulated while this client was replaying BEFORE promoting it
      // to live (`null`), so it cannot receive already-replayed chunks a second time.
      flushPaneDataBatch(paneId);
      addPaneSubscriber(client, paneId, null);
    };
    const fallback = () => finish(null);
    const timer = setTimeout(fallback, PTY_SNAPSHOT_TIMEOUT_MS);
    timer.unref();
    const pending: PendingPtyReplay = {
      events: [],
      chars: 0,
      timer,
      fallback,
    };
    addPaneSubscriber(client, paneId, pending);

    try {
      void ptyManager.getPaneSnapshot(paneId).then(finish, fallback);
    } catch {
      fallback();
    }
  };

  const gitManager = new GitManager(store, {
    onBoardUpdated: (workspaceId, reason, task) => broadcastBoardUpdated(workspaceId, reason, task),
    onAlertCreated: (workspaceId, alert) => broadcastAlert(workspaceId, alert),
    onAlertUpdated: broadcastAlertUpdated,
    onBeforeWorktreeCleanup: async ({ workspaceId, worktreePath, repoPath }) =>
      ptyManager.releaseWorktreeSessions(workspaceId, worktreePath, repoPath),
    onTaskMerged: (workspaceId, task) => {
      ptyManager.clearActiveTaskForTaskId(workspaceId, task.id);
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
      onBoardUpdated: (workspaceId, reason, task) => broadcastBoardUpdated(workspaceId, reason, task),
      onHandoffCreated: (workspaceId, handoff) => broadcastHandoff(workspaceId, handoff),
      onAlertCreated: (workspaceId, alert) => broadcastAlert(workspaceId, alert),
      onAlertUpdated: broadcastAlertUpdated,
    },
  });

  const prExporter = new PrExporter({
    store,
    gitManager,
    commandRunner: options.prCommandRunner,
    onBoardUpdated: (workspaceId, reason, task) => broadcastBoardUpdated(workspaceId, reason, task),
  });

  const patrolEngine = new PatrolEngine({
    store,
    orchestrator,
    schedulerEnabled: options.enablePatrolScheduler ?? true,
    callbacks: {
      onPatrolRun: (workspaceId, run) => broadcastPatrolRun(workspaceId, run),
      onBoardUpdated: (workspaceId, reason, task) => broadcastBoardUpdated(workspaceId, reason, task),
      onAlertCreated: (workspaceId, alert) => broadcastAlert(workspaceId, alert),
    },
  });

  const advisorWatchdog = new AdvisorWatchdog({
    store,
    ptyManager,
    orchestrator,
    schedulerEnabled: options.enableAdvisorWatchdog ?? true,
    now: options.advisorWatchdogNow,
    silenceThresholdMs: options.advisorWatchdogSilenceMs,
    onAlertUpdated: broadcastAlertUpdated,
  });

  const handleApiRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    corsHeaders: Record<string, string>,
  ): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = url.pathname;

    // 1. Health (unauthenticated liveness probe)
    if (method === 'GET' && pathname === API_ROUTES.HEALTH) {
      const health: DaemonHealth = {
        ok: true,
        version: APP_VERSION,
        pid: process.pid,
        uptimeSeconds: Math.floor(process.uptime()),
        platform: process.platform,
        nodeVersion: process.version,
        sqliteDriver: 'node:sqlite',
        ptyReady: true,
        workspaceCount: store.countWorkspaces(),
        activePaneCount: ptyManager.getActivePaneCount(),
        startedAt,
        host,
        authEnabled,
        insecureNonLoopback,
        securityWarnings: [...securityWarnings],
      };
      sendJson(res, 200, health, corsHeaders);
      return;
    }

    // 2. Scoped CLI hook event (authenticates via per-pane hookToken OR daemon authToken)
    if (method === 'POST' && pathname === API_ROUTES.HOOK_EVENT) {
      const rawBody = await readJsonBody(req);
      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          'Request body must be a JSON object.',
          undefined,
          corsHeaders,
        );
        return;
      }
      const body = rawBody as Partial<HookEventPayload>;
      if (
        typeof body.workspaceId !== 'string' ||
        typeof body.paneId !== 'string' ||
        typeof body.event !== 'string'
      ) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          'workspaceId, paneId, and event are required strings.',
          undefined,
          corsHeaders,
        );
        return;
      }

      const headerHookToken =
        typeof req.headers['x-hook-token'] === 'string'
          ? req.headers['x-hook-token'].trim()
          : undefined;
      const providedToken = body.hookToken ?? headerHookToken ?? extractBearerToken(req);

      const paneExists = store.getPaneInWorkspace(body.workspaceId, body.paneId);
      if (!paneExists) {
        sendError(res, 404, 'PANE_NOT_FOUND', `Pane ${body.paneId} not found.`, undefined, corsHeaders);
        return;
      }

      const validPaneHook = ptyManager.verifyHookToken(body.workspaceId, body.paneId, providedToken);
      const validDaemonAuth = authToken ? safeTokenEquals(providedToken, authToken) : false;

      if (!validPaneHook && !validDaemonAuth) {
        sendError(res, 401, 'UNAUTHORIZED', 'Invalid or missing hook token.', undefined, corsHeaders);
        return;
      }

      const result = ptyManager.handleHookEvent(body as HookEventPayload);
      sendJson(res, 200, result, corsHeaders);
      return;
    }

    // 2.5 Auth session, login & logout endpoints (zero token echo, Cache-Control: no-store)
    const noStoreHeaders: Record<string, string> = {
      ...corsHeaders,
      'Cache-Control': 'no-store',
    };

    if (method === 'GET' && pathname === API_ROUTES.AUTH_SESSION) {
      const authState = authenticateHttpRequest(req);
      const payload: AuthSessionResponse = {
        authRequired: authEnabled,
        authenticated: authState.authenticated,
        webUiEnabled: enableWebUi,
      };
      sendJson(res, 200, payload, noStoreHeaders);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.AUTH_LOGIN) {
      if (!isLoginRequestOriginSafe(req, trustProxy)) {
        sendError(
          res,
          403,
          'ORIGIN_FORBIDDEN',
          'Cross-origin login requests are not allowed.',
          undefined,
          noStoreHeaders,
        );
        return;
      }
      if (!authToken) {
        const payload: AuthSessionResponse = {
          authRequired: false,
          authenticated: true,
          webUiEnabled: enableWebUi,
        };
        sendJson(res, 200, payload, noStoreHeaders);
        return;
      }

      const clientIp = resolveClientIp(req, trustProxy);
      const rateLimit = webAuth.checkLoginRateLimit(clientIp);
      if (!rateLimit.allowed) {
        sendError(
          res,
          429,
          'RATE_LIMITED',
          'Too many failed login attempts. Please wait before trying again.',
          { retryAfterSeconds: rateLimit.retryAfterSeconds },
          {
            ...noStoreHeaders,
            'Retry-After': String(rateLimit.retryAfterSeconds ?? 60),
          },
        );
        return;
      }

      const rawBody = await readJsonBody(req);
      const submittedToken =
        rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) && typeof (rawBody as { token?: unknown }).token === 'string'
          ? (rawBody as { token: string }).token.trim()
          : '';
      if (!safeTokenEquals(submittedToken, authToken)) {
        webAuth.recordLoginFailure(clientIp);
        sendError(
          res,
          401,
          'INVALID_CREDENTIALS',
          'Invalid authentication token.',
          undefined,
          noStoreHeaders,
        );
        return;
      }

      webAuth.clearLoginFailures(clientIp);
      const sessionId = webAuth.createSession();
      const setCookie = buildSessionSetCookieHeader(sessionId, {
        maxAgeSeconds: webAuth.sessionMaxAgeSeconds,
        secure: isRequestSecure(req, trustProxy),
      });
      const payload: AuthSessionResponse = {
        authRequired: true,
        authenticated: true,
        webUiEnabled: enableWebUi,
      };
      sendJson(res, 200, payload, {
        ...noStoreHeaders,
        'Set-Cookie': setCookie,
      });
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.AUTH_LOGOUT) {
      const authState = authenticateHttpRequest(req);
      const cookieSessionId = parseSessionCookie(req.headers.cookie);
      if (cookieSessionId && authState.method !== 'bearer' && !isCookieWriteCsrfSafe(req, trustProxy)) {
        sendError(
          res,
          403,
          'CSRF_FORBIDDEN',
          'Cross-origin or missing same-origin CSRF header on logout request.',
          undefined,
          noStoreHeaders,
        );
        return;
      }
      if (cookieSessionId) {
        webAuth.revokeSession(cookieSessionId);
        disconnectSessionWsClients(cookieSessionId, 'Session revoked');
      }
      const clearCookie = buildSessionClearCookieHeader({
        secure: isRequestSecure(req, trustProxy),
      });
      const payload: AuthLogoutResponse = { ok: true };
      sendJson(res, 200, payload, {
        ...noStoreHeaders,
        'Set-Cookie': clearCookie,
      });
      return;
    }

    // 3. Optional Bearer or opaque HttpOnly session Cookie auth + CSRF gate for all remaining /api/* endpoints
    const authState = authenticateHttpRequest(req);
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

    // 3.5 One-time short-lived WebSocket handshake ticket (authenticated via Bearer or Cookie+CSRF)
    if (method === 'POST' && pathname === API_ROUTES.AUTH_WS_TICKET) {
      const ticketPayload = webAuth.issueWsTicket(authState.sessionId);
      sendJson(res, 200, ticketPayload, noStoreHeaders);
      return;
    }

    // 4. Adapters catalog & rescan
    if (
      (method === 'GET' && pathname === API_ROUTES.ADAPTERS) ||
      (method === 'POST' && pathname === `${API_ROUTES.ADAPTERS}/rescan`)
    ) {
      const refresh =
        method === 'POST' ||
        url.searchParams.get('refresh') === '1' ||
        url.searchParams.get('refresh') === 'true';
      const adapters = await scanner.scan({ refresh });
      const payload: GetAdaptersResponse = {
        adapters,
        templates: [...SQUAD_TEMPLATES],
      };
      sendJson(res, 200, payload, corsHeaders);
      return;
    }
    const parts = pathname.split('/').filter(Boolean).map(decodeSegment);
    if (method === 'GET' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'adapters' && parts[3] === 'models') {
      const refresh = url.searchParams.get('refresh');
      const result = await scanner.listModels(parts[2], { refresh: refresh === '1' || refresh === 'true' });
      sendJson(res, 200, result, corsHeaders);
      return;
    }

    // 4b. Global CLI & Agent Skill installation status (read-only) and explicit install
    if (method === 'GET' && pathname === API_ROUTES.CLI_INSTALL_STATUS) {
      const cliShim = ptyManager.getCliShim();
      const overrides = options.installOptions ?? {};
      const platform = overrides.platform ?? process.platform;
      const effectiveShimPath =
        overrides.shimPath ??
        (overrides.dataDir
          ? undefined
          : platform === 'win32'
            ? cliShim.windowsShimPath
            : cliShim.posixShimPath);
      const status = inspectCliAndSkillsStatus({
        dataDir,
        entryPath: cliShim.cliEntryPath,
        ...(effectiveShimPath ? { shimPath: effectiveShimPath } : {}),
        ...overrides,
      });
      sendJson(res, 200, status, corsHeaders);
      return;
    }

    if (method === 'POST' && pathname === API_ROUTES.CLI_INSTALL) {
      const raw = await readJsonBody(req);
      const validated = validateInstallCliAndSkillsRequest(raw);
      if (!validated.ok) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          validated.errors.join('; '),
          validated.errors,
          corsHeaders,
        );
        return;
      }

      const cliShim = ptyManager.getCliShim();
      const overrides = options.installOptions ?? {};
      const platform = overrides.platform ?? process.platform;
      const effectiveShimPath =
        overrides.shimPath ??
        (overrides.dataDir
          ? undefined
          : platform === 'win32'
            ? cliShim.windowsShimPath
            : cliShim.posixShimPath);
      const installOpts: InspectCliAndSkillsOptions = {
        dataDir,
        entryPath: cliShim.cliEntryPath,
        ...(effectiveShimPath ? { shimPath: effectiveShimPath } : {}),
        ...overrides,
      };

      try {
        const result = executeCliAndSkillsInstall(validated.data, installOpts);
        const payload: InstallCliAndSkillsResponse = {
          ok: true,
          ...(result.cli ? { cli: result.cli } : {}),
          ...(result.skill ? { skill: result.skill } : {}),
          status: result.status,
        };
        sendJson(res, 200, payload, corsHeaders);
        return;
      } catch (err) {
        if (err instanceof InstallConflictError) {
          sendError(
            res,
            409,
            INSTALL_CONFLICT_ERROR_CODE,
            err.message,
            {
              conflicts: err.conflicts,
              status: inspectCliAndSkillsStatus(installOpts),
            },
            corsHeaders,
          );
          return;
        }
        if (err instanceof InstallSourceUnavailableError) {
          sendError(
            res,
            400,
            INSTALL_SOURCE_UNAVAILABLE_ERROR_CODE,
            err.message,
            undefined,
            corsHeaders,
          );
          return;
        }
        throw err;
      }
    }

    // 4d. Outbound webhook targets (daemon-global with optional workspace scoping)
    if (pathname === API_ROUTES.WEBHOOKS) {
      if (method === 'GET') {
        sendJson(res, 200, { webhooks: store.listWebhookTargets() }, corsHeaders);
        return;
      }
      if (method === 'POST') {
        const raw = await readJsonBody(req);
        const validated = validateCreateWebhookRequest(raw);
        if (!validated.ok) {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            validated.errors.join('; '),
            validated.errors,
            corsHeaders,
          );
          return;
        }
        const webhook = store.createWebhookTarget(validated.data);
        sendJson(res, 201, { webhook }, corsHeaders);
        return;
      }
    }

    if (parts[0] === 'api' && parts[1] === 'webhooks' && parts.length >= 3) {
      const webhookId = parts[2]!;
      if (parts.length === 3 && method === 'GET') {
        const webhook = store.getWebhookTarget(webhookId);
        if (!webhook) {
          sendError(
            res,
            404,
            'WEBHOOK_NOT_FOUND',
            `Webhook ${webhookId} not found.`,
            undefined,
            corsHeaders,
          );
          return;
        }
        sendJson(res, 200, { webhook }, corsHeaders);
        return;
      }

      if (parts.length === 3 && method === 'PATCH') {
        const raw = await readJsonBody(req);
        const validated = validateUpdateWebhookRequest(raw);
        if (!validated.ok) {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            validated.errors.join('; '),
            validated.errors,
            corsHeaders,
          );
          return;
        }
        const updated = store.updateWebhookTarget(webhookId, validated.data);
        if (!updated) {
          sendError(
            res,
            404,
            'WEBHOOK_NOT_FOUND',
            `Webhook ${webhookId} not found.`,
            undefined,
            corsHeaders,
          );
          return;
        }
        sendJson(res, 200, { webhook: updated }, corsHeaders);
        return;
      }

      if (parts.length === 3 && method === 'DELETE') {
        const deleted = store.deleteWebhookTarget(webhookId);
        if (deleted) {
          webhookNotifier.clearTarget(webhookId);
        }
        sendJson(res, 200, { deleted }, corsHeaders);
        return;
      }

      if (parts.length === 4 && parts[3] === 'test' && method === 'POST') {
        const result = await webhookNotifier.testWebhook(webhookId);
        if (!result) {
          sendError(
            res,
            404,
            'WEBHOOK_NOT_FOUND',
            `Webhook ${webhookId} not found.`,
            undefined,
            corsHeaders,
          );
          return;
        }
        sendJson(res, 200, result, corsHeaders);
        return;
      }
    }

    // 4c. Authenticated attachment upload & strictly scoped content streaming
    if (method === 'POST' && pathname === API_ROUTES.ATTACHMENTS_UPLOAD) {
      const body = await readBinaryBody(req, maxAttachmentUploadBytes);
      const name = decodeHeaderSegment(req.headers['x-attachment-name']);
      const explicitMime = decodeHeaderSegment(req.headers['x-attachment-mime']);
      const contentTypeHeader =
        typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined;
      const rawSource = decodeHeaderSegment(req.headers['x-attachment-source']);
      const source: TaskAttachmentSource = rawSource === 'clipboard' ? 'clipboard' : 'local';

      const attachment = saveUploadedAttachment(dataDir, body, {
        name,
        mimeType: explicitMime || contentTypeHeader,
        source,
        maxBytes: maxAttachmentUploadBytes,
      });
      const payload: UploadAttachmentResponse = { attachment };
      sendJson(res, 201, payload, corsHeaders);
      return;
    }

    if ((method === 'GET' || method === 'HEAD') && pathname === API_ROUTES.ATTACHMENTS_CONTENT) {
      const resolved = resolveAllowedAttachmentFile(dataDir, url.searchParams.get('path'));
      const headers: Record<string, string> = {
        'Content-Type': resolved.mimeType,
        'Content-Length': String(resolved.sizeBytes),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=300',
        ...corsHeaders,
      };
      if (!resolved.safeInline) {
        headers['Content-Disposition'] = buildAttachmentContentDisposition(resolved.fileName);
      }

      res.writeHead(200, headers);
      if (method === 'HEAD') {
        res.end();
        return;
      }

      await new Promise<void>((resolveStream, rejectStream) => {
        const stream = createReadStream(resolved.realPath);
        stream.on('error', (err) => {
          if (!res.headersSent) {
            rejectStream(err);
          } else {
            res.destroy(err);
            resolveStream();
          }
        });
        res.on('close', () => {
          stream.destroy();
          resolveStream();
        });
        res.on('finish', () => resolveStream());
        stream.pipe(res);
      });
      return;
    }

    // 5a. Inspect repository before workspace creation (MUST precede /api/workspaces/:wid)
    if (method === 'POST' && pathname === API_ROUTES.WORKSPACES_INSPECT_REPO) {
      const raw = await readJsonBody(req);
      const validated = validateInspectRepoRequest(raw);
      if (!validated.ok) {
        sendError(
          res,
          400,
          'VALIDATION_ERROR',
          validated.errors.join('; '),
          validated.errors,
          corsHeaders,
        );
        return;
      }
      const inspection = await gitManager.inspectRepo(validated.data.repoPath);
      sendJson(res, 200, inspection, corsHeaders);
      return;
    }

    // 5b. Workspaces collection
    if (pathname === API_ROUTES.WORKSPACES) {
      if (method === 'GET') {
        const workspaces = store.listWorkspaces();
        const tasksByWs = store.listAllWorkspaceTaskSummaries();
        const summaries: Record<string, WorkspaceRuntimeSummary> = {};
        for (const ws of workspaces) {
          const paneStates = ptyManager.listWorkspacePaneStates(ws.id, ws.panes, ws.repoPath);
          let runningPaneCount = 0;
          const boundTaskIds = new Set<string>();
          for (const p of paneStates) {
            if (p.status !== 'exited') runningPaneCount += 1;
            if (p.activeTaskId) boundTaskIds.add(p.activeTaskId);
          }
          const wsTasks = tasksByWs.get(ws.id) ?? [];
          let openTaskCount = 0;
          let readyTaskCount = 0;
          const taskSummaries: WorkspaceTaskSummary[] = [];
          for (const t of wsTasks) {
            const isOpen = !t.archived && t.status !== 'done';
            if (isOpen) {
              openTaskCount += 1;
              if (t.status === 'ready') readyTaskCount += 1;
            }
            if (boundTaskIds.has(t.id) || isOpen) {
              taskSummaries.push({
                id: t.id,
                ...(t.seq !== undefined ? { seq: t.seq } : {}),
                title: t.title,
              });
            }
          }
          let enabledPatrolCount = 0;
          for (const p of ws.patrols) {
            if (p.enabled) enabledPatrolCount += 1;
          }
          summaries[ws.id] = {
            runningPaneCount,
            openTaskCount,
            enabledPatrolCount,
            readyTaskCount,
            panes: paneStates,
            tasks: taskSummaries,
          };
        }
        const payload: ListWorkspacesResponse = { workspaces, summaries };
        sendJson(res, 200, payload, corsHeaders);
        return;
      }
      if (method === 'POST') {
        const raw = await readJsonBody(req);
        const validated = validateCreateWorkspaceRequest(raw);
        if (!validated.ok) {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            validated.errors.join('; '),
            validated.errors,
            corsHeaders,
          );
          return;
        }

        // Validate that repoPath exists and is a valid Git repository
        const inspection = await gitManager.inspectRepo(validated.data.repoPath);
        if (!inspection.valid) {
          sendError(
            res,
            400,
            'INVALID_REPO_PATH',
            inspection.error ?? `Invalid Git repository path: ${validated.data.repoPath}`,
            inspection,
            corsHeaders,
          );
          return;
        }

        const repoCfg = store.loadRepoWorkspaceConfig(validated.data.repoPath);
        const createPayload = {
          ...validated.data,
          defaultBranch:
            validated.data.defaultBranch ?? repoCfg?.defaultBranch ?? inspection.defaultBranch,
        };

        const workspace = store.createWorkspace(createPayload);
        for (const patrol of workspace.patrols) {
          patrolEngine.syncPatrol(patrol);
        }
        advisorWatchdog.syncWorkspace(workspace);
        broadcastWorkspaceUpdated(workspace.id, 'created', workspace);
        if (workspace.autoStartPanes && enableAutoStartPanes) {
          for (const pane of workspace.panes) {
            try {
              ptyManager.startPane(workspace.id, pane.id);
            } catch {
              // keep creation non-fatal if a pane CLI isn't installed
            }
          }
        }
        sendJson(res, 201, { workspace }, corsHeaders);
        return;
      }
    }

    // 6. Workspace-scoped routes: /api/workspaces/:wid/...
    if (parts[0] === 'api' && parts[1] === 'workspaces' && parts.length >= 3) {
      const workspaceId = parts[2];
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

      // /api/workspaces/:wid
      if (parts.length === 3) {
        if (method === 'GET') {
          const snapshot: WorkspaceSnapshotResponse = {
            workspace,
            panes: ptyManager.listWorkspacePaneStates(workspaceId, workspace.panes, workspace.repoPath),
            tasks: store.listTasks(workspaceId, {
              includeArchived: url.searchParams.get('includeArchived') === 'true',
            }),
            handoffs: store.listHandoffs(workspaceId, { limit: 100 }),
            handoffTotal: store.countHandoffs(workspaceId),
            patrols: workspace.patrols,
            recentPatrolRuns: store.listPatrolRuns(workspaceId, 50),
            alerts: store.listAlerts(workspaceId, { limit: 100 }),
          };
          sendJson(res, 200, snapshot, corsHeaders);
          return;
        }
        if (method === 'PATCH') {
          const raw = await readJsonBody(req);
          const validated = validateUpdateWorkspaceRequest(raw);
          if (!validated.ok) {
            sendError(
              res,
              400,
              'VALIDATION_ERROR',
              validated.errors.join('; '),
              validated.errors,
              corsHeaders,
            );
            return;
          }
          const previousReviewMode = workspace.reviewMode ?? DEFAULT_REVIEW_MODE;
          const previousMergeAuthority = workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
          const previousMaxReviewRounds = workspace.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
          const updated = store.updateWorkspace(workspaceId, validated.data);
          if (!updated) {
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
          advisorWatchdog.syncWorkspace(updated);
          broadcastWorkspaceUpdated(workspaceId, 'updated', updated);
          broadcastBoardUpdated(workspaceId, 'workspace_updated');
          const nextReviewMode = updated.reviewMode ?? DEFAULT_REVIEW_MODE;
          const nextMergeAuthority = updated.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
          const nextMaxReviewRounds = updated.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
          if (
            previousReviewMode !== nextReviewMode ||
            previousMergeAuthority !== nextMergeAuthority ||
            previousMaxReviewRounds !== nextMaxReviewRounds
          ) {
            try {
              await orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
                reason: 'workspace_policy_updated',
                previousReviewMode,
                previousMergeAuthority,
                previousMaxReviewRounds,
              });
            } catch (err) {
              console.warn(`[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`, err);
            }
          }
          sendJson(res, 200, { workspace: updated }, corsHeaders);
          return;
        }
        if (method === 'DELETE') {
          patrolEngine.removeWorkspacePatrols(workspaceId);
          advisorWatchdog.removeWorkspace(workspaceId);
          ptyManager.stopWorkspacePanes(workspaceId);
          for (const existingPane of workspace.panes) {
            clearPaneSubscriptions(existingPane.id);
            resizeArbitrator.removePane(existingPane.id);
          }
          shortTmpDirManager.cleanupWorkspaceTmpDirs(workspaceId);
          const deleted = store.deleteWorkspace(workspaceId);
          if (deleted) {
            broadcastWorkspaceUpdated(workspaceId, 'deleted');
            clearWorkspaceSubscriptions(workspaceId);
          }
          sendJson(res, 200, { deleted }, corsHeaders);
          return;
        }
      }

      const section = parts[3];

      // --- TRUST REPO CONFIG ---
      if (section === 'trust-config' && parts.length === 4 && method === 'POST') {
        const raw = await readJsonBody(req);
        const validated = validateTrustRepoConfigRequest(raw);
        if (!validated.ok) {
          sendError(
            res,
            400,
            'VALIDATION_ERROR',
            validated.errors.join('; '),
            validated.errors,
            corsHeaders,
          );
          return;
        }
        const previousReviewMode = workspace.reviewMode ?? DEFAULT_REVIEW_MODE;
        const previousMergeAuthority = workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
        const previousMaxReviewRounds = workspace.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
        const result = store.setWorkspaceRepoConfigTrust(workspaceId, validated.data.trust);
        if (!result) {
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
        for (const patrol of result.appliedPatrols) {
          patrolEngine.syncPatrol(patrol);
          broadcastPatrolUpdated(workspaceId, patrol.id, 'created', patrol);
        }
        advisorWatchdog.syncWorkspace(result.workspace);
        broadcastWorkspaceUpdated(workspaceId, 'updated', result.workspace);
        broadcastBoardUpdated(workspaceId, 'workspace_updated');
        const nextReviewMode = result.workspace.reviewMode ?? DEFAULT_REVIEW_MODE;
        const nextMergeAuthority = result.workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
        const nextMaxReviewRounds = result.workspace.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
        if (
          previousReviewMode !== nextReviewMode ||
          previousMergeAuthority !== nextMergeAuthority ||
          previousMaxReviewRounds !== nextMaxReviewRounds
        ) {
          try {
            await orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
              reason: 'workspace_policy_updated',
              previousReviewMode,
              previousMergeAuthority,
              previousMaxReviewRounds,
            });
          } catch (err) {
            console.warn(`[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`, err);
          }
        }
        sendJson(res, 200, { workspace: result.workspace }, corsHeaders);
        return;
      }

      // --- WORKSPACE LIVE GIT CHANGES ---
      if (section === 'git' && parts[4] === 'changes' && parts.length === 5 && method === 'GET') {
        const ws = store.getWorkspace(workspaceId);
        if (!ws) {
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
        const paneIdParam = url.searchParams.get('paneId')?.trim() || undefined;
        const fileParam = url.searchParams.get('file') ?? undefined;
        const maxBytesRaw = url.searchParams.get('maxBytes');
        const maxLinesRaw = url.searchParams.get('maxLines');
        const maxBytes = maxBytesRaw !== null ? Number(maxBytesRaw) : undefined;
        const maxLines = maxLinesRaw !== null ? Number(maxLinesRaw) : undefined;

        let targetCwd: string | undefined;
        if (paneIdParam) {
          const paneCfg = ws.panes.find((p) => p.id === paneIdParam);
          if (paneCfg) {
            const paneState = ptyManager.getPaneState(paneCfg);
            targetCwd = paneState.worktreePath || paneState.cwd || paneCfg.cwd || ws.repoPath;
          }
        }

        const changes = await gitManager.getWorkingTreeChanges(ws, {
          cwd: targetCwd,
          paneId: paneIdParam,
          file: fileParam,
          maxBytes:
            maxBytes !== undefined && Number.isFinite(maxBytes) && maxBytes > 0
              ? maxBytes
              : undefined,
          maxLines:
            maxLines !== undefined && Number.isFinite(maxLines) && maxLines > 0
              ? maxLines
              : undefined,
        });
        sendJson(res, 200, changes, corsHeaders);
        return;
      }

      // --- WORKSPACE READ-ONLY GIT COMMITS & SINGLE COMMIT DIFF ---
      if (section === 'git' && parts[4] === 'commits' && method === 'GET' && (parts.length === 5 || parts.length === 6)) {
        res.setHeader('Cache-Control', 'no-store');
        const rawPaneId = url.searchParams.get('paneId');
        const paneIdParam = rawPaneId !== null && rawPaneId !== '' ? rawPaneId : undefined;
        let targetCwd: string | undefined;
        if (paneIdParam !== undefined) {
          const paneCfg = workspace.panes.find((candidate) => candidate.id === paneIdParam);
          if (!paneCfg) {
            throw new DaemonHttpError(404, 'PANE_NOT_FOUND', `Pane ${paneIdParam} not found in this workspace.`);
          }
          const paneState = ptyManager.getPaneState(paneCfg);
          targetCwd = paneState.worktreePath || paneState.cwd || paneCfg.cwd || workspace.repoPath;
        }

        const parsePositiveIntParam = (name: string, maxVal: number): number | undefined => {
          const rawVal = url.searchParams.get(name);
          if (rawVal === null || rawVal.trim() === '') return undefined;
          const trimmed = rawVal.trim();
          if (!/^\d+$/.test(trimmed)) {
            throw new DaemonHttpError(
              400,
              'VALIDATION_ERROR',
              `Query parameter "${name}" must be a positive integer.`,
            );
          }
          const parsed = Number.parseInt(trimmed, 10);
          if (!Number.isSafeInteger(parsed) || parsed <= 0) {
            throw new DaemonHttpError(
              400,
              'VALIDATION_ERROR',
              `Query parameter "${name}" must be a positive integer.`,
            );
          }
          return Math.min(parsed, maxVal);
        };

        const MAX_SAFE_GIT_SKIP = 2_147_483_647;
        const parseNonNegativeIntParam = (name: string, maxVal?: number): number | undefined => {
          const rawVal = url.searchParams.get(name);
          if (rawVal === null || rawVal.trim() === '') return undefined;
          const trimmed = rawVal.trim();
          if (!/^\d+$/.test(trimmed)) {
            throw new DaemonHttpError(
              400,
              'VALIDATION_ERROR',
              `Query parameter "${name}" must be a non-negative integer.`,
            );
          }
          const parsed = Number.parseInt(trimmed, 10);
          if (
            !Number.isSafeInteger(parsed) ||
            parsed < 0 ||
            (maxVal !== undefined && parsed > maxVal)
          ) {
            throw new DaemonHttpError(
              400,
              'VALIDATION_ERROR',
              maxVal !== undefined
                ? `Query parameter "${name}" must be a non-negative integer <= ${maxVal}.`
                : `Query parameter "${name}" must be a non-negative integer.`,
            );
          }
          return parsed;
        };

        if (parts.length === 5) {
          const limit = parsePositiveIntParam('limit', MAX_GIT_COMMITS_LIMIT);
          const skip = parseNonNegativeIntParam('skip', MAX_SAFE_GIT_SKIP);
          const rawScope = url.searchParams.get('scope');
          let scope: WorkspaceGitCommitsScope = 'head';
          if (rawScope !== null && rawScope.trim() !== '') {
            const trimmedScope = rawScope.trim();
            if (trimmedScope !== 'head' && trimmedScope !== 'default') {
              throw new DaemonHttpError(
                400,
                'INVALID_SCOPE',
                `Invalid commits scope "${trimmedScope}". Expected "head" or "default".`,
              );
            }
            scope = trimmedScope;
          }

          const commits = await gitManager.getWorkspaceCommits(workspace, {
            cwd: targetCwd,
            paneId: paneIdParam,
            limit,
            skip,
            scope,
          });
          sendJson(res, 200, commits, corsHeaders);
          return;
        }

        const rawSha = parts[5]!;
        const fileParam = url.searchParams.get('file') ?? undefined;
        const maxBytes = parsePositiveIntParam('maxBytes', 2 * 1024 * 1024);
        const maxLines = parsePositiveIntParam('maxLines', 50_000);
        const detail = await gitManager.getWorkspaceCommitDetail(workspace, rawSha, {
          cwd: targetCwd,
          paneId: paneIdParam,
          file: fileParam,
          maxBytes,
          maxLines,
        });
        sendJson(res, 200, detail, corsHeaders);
        return;
      }

      const isFileContent = parts.length === 5 && parts[4] === 'content';
      const isFileSearch = parts.length === 5 && parts[4] === 'search';
      if (section === 'files' && method === 'GET' && (parts.length === 4 || isFileContent || isFileSearch)) {
        if (isFileContent || isFileSearch) res.setHeader('Cache-Control', 'no-store');
        const paneId = url.searchParams.get('paneId') ?? undefined;
        let rootPath = workspace.repoPath;
        if (paneId !== undefined) {
          const pane = workspace.panes.find((candidate) => candidate.id === paneId);
          if (!pane) throw new DaemonHttpError(404, 'PANE_NOT_FOUND', 'Pane not found in this workspace.');
          const runtime = ptyManager.getPaneState(pane);
          rootPath = runtime.worktreePath || runtime.cwd || pane.cwd || rootPath;
        }

        const scope = { workspaceId, paneId, rootPath };
        const path = url.searchParams.get('path') ?? undefined;
        if (isFileSearch) {
          const controller = new AbortController();
          const onClose = () => {
            if (!res.writableEnded) controller.abort();
          };
          req.once('close', onClose);
          try {
            const rawLimit = url.searchParams.get('limit');
            const parsedLimit = rawLimit !== null && rawLimit !== '' ? Number(rawLimit) : undefined;
            const response = await searchWorkspaceFiles(scope, url.searchParams.get('q') ?? undefined, {
              path,
              limit: parsedLimit,
              signal: controller.signal,
            });
            if (!res.writableEnded) {
              sendJson(res, 200, response, corsHeaders);
            }
          } catch (err) {
            if (controller.signal.aborted) return;
            throw err;
          } finally {
            req.off('close', onClose);
          }
          return;
        }
        const rawOffsetBytes = url.searchParams.get('offsetBytes');
        const offsetBytes =
          rawOffsetBytes !== null && rawOffsetBytes !== '' ? Number(rawOffsetBytes) : undefined;
        const response = isFileContent
          ? await readWorkspaceFileContent(
              scope,
              path,
              Number(url.searchParams.get('maxBytes')),
              offsetBytes,
            )
          : await listWorkspaceFiles(scope, path, Number(url.searchParams.get('maxEntries')));
        sendJson(res, 200, response, corsHeaders);
        return;
      }

      // --- PANES ---
      if (section === 'panes') {
        if (parts.length === 4) {
          if (method === 'GET') {
            sendJson(res, 200, { panes: ptyManager.listWorkspacePaneStates(workspaceId) }, corsHeaders);
            return;
          }
          if (method === 'POST') {
            const raw = await readJsonBody(req);
            const validated = validateCreatePaneRequest(raw);
            if (!validated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                validated.errors.join('; '),
                validated.errors,
                corsHeaders,
              );
              return;
            }
            const pane = store.createPane(workspaceId, validated.data);
            if (!pane) {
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
            broadcastWorkspaceUpdated(workspaceId, 'updated', store.getWorkspace(workspaceId));
            const runtime = validated.data.startImmediately
              ? ptyManager.startPane(workspaceId, pane.id)
              : ptyManager.getPaneState(pane);
            broadcastBoardUpdated(workspaceId, 'workspace_updated');
            try {
              await orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
                reason: 'pane_created',
                changedPane: { id: pane.id, name: pane.name, role: pane.role },
              });
            } catch (err) {
              console.warn(`[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`, err);
            }
            sendJson(res, 201, { pane, runtime }, corsHeaders);
            return;
          }
        }

        const paneId = parts[4];
        if (!paneId) {
          sendError(res, 404, 'NOT_FOUND', 'Pane ID required.', undefined, corsHeaders);
          return;
        }

        const pane = store.getPaneInWorkspace(workspaceId, paneId);
        if (!pane) {
          sendError(res, 404, 'PANE_NOT_FOUND', `Pane ${paneId} not found.`, undefined, corsHeaders);
          return;
        }

        if (parts.length === 5) {
          if (method === 'GET') {
            sendJson(res, 200, { pane, runtime: ptyManager.getPaneState(pane) }, corsHeaders);
            return;
          }
          if (method === 'PATCH') {
            const raw = await readJsonBody(req);
            const validated = validateUpdatePaneRequest(raw);
            if (!validated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                validated.errors.join('; '),
                validated.errors,
                corsHeaders,
              );
              return;
            }
            const effectiveScope = validated.data.permissionScope ?? pane.permissionScope;
            if (validated.data.autoApprove === true && effectiveScope === 'read-only') {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                'autoApprove cannot be enabled when permissionScope is "read-only".',
                ['autoApprove cannot be enabled when permissionScope is "read-only".'],
                corsHeaders,
              );
              return;
            }
            const updated = store.updatePane(workspaceId, paneId, validated.data);
            if (!updated) {
              sendError(
                res,
                404,
                'PANE_NOT_FOUND',
                `Pane ${paneId} not found.`,
                undefined,
                corsHeaders,
              );
              return;
            }
            if (updated.adapterId !== pane.adapterId) {
              ptyManager.purgePaneSessionFiles(paneId);
            }
            const runtime = ptyManager.syncPaneConfig(updated);
            broadcastWorkspaceUpdated(workspaceId, 'updated', store.getWorkspace(workspaceId));
            broadcastBoardUpdated(workspaceId, 'workspace_updated');
            if (updated.role !== pane.role) {
              try {
                await orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
                  reason: 'pane_updated',
                  changedPane: {
                    id: updated.id,
                    name: updated.name,
                    previousRole: pane.role,
                    role: updated.role,
                  },
                });
              } catch (err) {
                console.warn(`[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`, err);
              }
            }
            sendJson(
              res,
              200,
              { pane: updated, runtime },
              corsHeaders,
            );
            return;
          }
          if (method === 'DELETE') {
            clearPaneSubscriptions(paneId);
            ptyManager.removePaneSession(workspaceId, paneId);
            resizeArbitrator.removePane(paneId);
            const deleted = store.deletePane(workspaceId, paneId);
            if (deleted) {
              for (const alert of store.acknowledgePanePermissionAlerts(workspaceId, paneId)) {
                broadcastAlertUpdated(workspaceId, alert);
              }
              broadcastWorkspaceUpdated(workspaceId, 'updated', store.getWorkspace(workspaceId));
              broadcastBoardUpdated(workspaceId, 'workspace_updated');
              try {
                await orchestrator.reconcileWorkspaceWorkflow(workspaceId, {
                  reason: 'pane_deleted',
                  changedPane: { id: pane.id, name: pane.name, previousRole: pane.role },
                });
              } catch (err) {
                console.warn(`[24hours-daemon] Live workflow reconciliation failed for ${workspaceId}:`, err);
              }
            } else {
              broadcastBoardUpdated(workspaceId, 'workspace_updated');
            }
            sendJson(res, 200, { deleted }, corsHeaders);
            return;
          }
        }

        if (parts.length === 6) {
          const action = parts[5];
          if (action === 'start' && method === 'POST') {
            const runtime = ptyManager.startPane(workspaceId, paneId);
            sendJson(res, 200, { runtime }, corsHeaders);
            return;
          }
          if (action === 'stop' && method === 'POST') {
            const runtime = ptyManager.stopPane(workspaceId, paneId);
            sendJson(res, 200, { runtime }, corsHeaders);
            return;
          }
          if (action === 'restart' && method === 'POST') {
            const runtime = ptyManager.restartPane(workspaceId, paneId);
            sendJson(res, 200, { runtime }, corsHeaders);
            return;
          }
          if (action === 'interrupt' && method === 'POST') {
            const runtime = ptyManager.interruptPane(workspaceId, paneId);
            sendJson(res, 200, { runtime }, corsHeaders);
            return;
          }
          if (action === 'buffer' && method === 'GET') {
            const linesParam = url.searchParams.get('lines');
            const lines = linesParam ? Number.parseInt(linesParam, 10) : undefined;
            const rawParam = url.searchParams.get('raw');
            const ansiParam = url.searchParams.get('ansi');
            const modeParam = url.searchParams.get('mode');
            if (modeParam !== null && !isPaneBufferReadMode(modeParam)) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                `Invalid buffer mode "${modeParam}". Valid modes: ${PANE_BUFFER_READ_MODES.join(', ')}.`,
                [`mode must be one of: ${PANE_BUFFER_READ_MODES.join(', ')}.`],
                corsHeaders,
              );
              return;
            }
            const includeRaw =
              rawParam === '1' ||
              rawParam === 'true' ||
              ansiParam === '1' ||
              ansiParam === 'true' ||
              modeParam === 'raw';
            const buffer = await ptyManager.readPaneBuffer(paneId, lines, {
              mode: modeParam ?? undefined,
              raw: includeRaw,
            });
            sendJson(res, 200, buffer, corsHeaders);
            return;
          }
          if (action === 'send' && method === 'POST') {
            const raw = await readJsonBody(req);
            const validated = validateSendPaneMessageRequest(raw);
            if (!validated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                validated.errors.join('; '),
                validated.errors,
                corsHeaders,
              );
              return;
            }
            const handoff = await orchestrator.sendToPane(workspaceId, paneId, validated.data);
            sendJson(res, 200, { handoff }, corsHeaders);
            return;
          }
          if (action === 'status' && method === 'POST') {
            const rawBody = await readJsonBody(req);
            if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
              sendError(res, 400, 'VALIDATION_ERROR', 'Request body must be a JSON object.', undefined, corsHeaders);
              return;
            }
            const body = rawBody as Partial<ReportPaneStatusRequest>;
            if (!isPaneStatus(body.status)) {
              sendError(res, 400, 'VALIDATION_ERROR', 'Invalid pane status.', undefined, corsHeaders);
              return;
            }
            const validSources = new Set(['manual', 'hook', 'osc', 'pty_activity', 'exit']);
            const source =
              typeof body.source === 'string' && validSources.has(body.source)
                ? body.source
                : 'manual';
            const detail =
              typeof body.detail === 'string' ? body.detail.slice(0, 1024) : undefined;
            const runtime = ptyManager.reportStatus(
              workspaceId,
              paneId,
              body.status,
              source,
              detail,
            );
            sendJson(res, 200, { runtime }, corsHeaders);
            return;
          }
        }
      }

      // --- TASKS ---
      if (section === 'tasks') {
        if (parts.length === 4) {
          if (method === 'GET') {
            const includeArchived = url.searchParams.get('includeArchived') === 'true';
            const statusParam = url.searchParams.get('status');
            const status = statusParam && isTaskStatus(statusParam) ? statusParam : undefined;
            sendJson(
              res,
              200,
              { tasks: store.listTasks(workspaceId, { includeArchived, status }) },
              corsHeaders,
            );
            return;
          }
          if (method === 'POST') {
            const raw = await readJsonBody(req);
            const validated = validateCreateTaskRequest(raw);
            if (!validated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                validated.errors.join('; '),
                validated.errors,
                corsHeaders,
              );
              return;
            }
            const rawHeaderKey = req.headers['idempotency-key'];
            const headerKeyStr = Array.isArray(rawHeaderKey) ? rawHeaderKey[0] : rawHeaderKey;
            const trimmedHeaderKey = typeof headerKeyStr === 'string' ? headerKeyStr.trim() : undefined;
            if (
              headerKeyStr !== undefined &&
              (!trimmedHeaderKey ||
                trimmedHeaderKey.length > TASK_IDEMPOTENCY_KEY_MAX_LEN ||
                /[\p{C}\s]/u.test(trimmedHeaderKey))
            ) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                `Idempotency-Key header must be a non-empty token of at most ${TASK_IDEMPOTENCY_KEY_MAX_LEN} characters without whitespace.`,
                undefined,
                corsHeaders,
              );
              return;
            }
            const bodyKey = validated.data.clientRequestId?.trim();
            if (trimmedHeaderKey && bodyKey && trimmedHeaderKey !== bodyKey) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                'Idempotency-Key header does not match clientRequestId.',
                undefined,
                corsHeaders,
              );
              return;
            }
            const idempotencyKey = trimmedHeaderKey || bodyKey;
            if (idempotencyKey) {
              const existingTask = lookupIdempotentTask(workspaceId, idempotencyKey);
              if (existingTask) {
                sendJson(res, 200, { task: existingTask }, corsHeaders);
                return;
              }
            }
            const task = store.createTask(workspaceId, validated.data);
            if (!task) {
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
            if (idempotencyKey) {
              recordIdempotentTask(workspaceId, idempotencyKey, task.id);
            }
            broadcastBoardUpdated(workspaceId, 'task_created', task);
            sendJson(res, 201, { task }, corsHeaders);
            return;
          }
        }

        const taskRef = parts[4];
        if (!taskRef) {
          sendError(res, 404, 'NOT_FOUND', 'Task ID required.', undefined, corsHeaders);
          return;
        }
        const task = store.resolveTask(workspaceId, taskRef);
        if (!task) {
          sendError(res, 404, 'TASK_NOT_FOUND', `Task ${taskRef} not found.`, undefined, corsHeaders);
          return;
        }
        const taskId = task.id;

        if (parts.length === 5) {
          if (method === 'GET') {
            sendJson(
              res,
              200,
              {
                task,
                events: store.listTaskEvents(taskId),
                handoffs: store.listHandoffs(workspaceId, { taskId }),
              },
              corsHeaders,
            );
            return;
          }
          if (method === 'PATCH') {
            const raw = await readJsonBody(req);
            const validated = validateUpdateTaskRequest(raw);
            if (!validated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                validated.errors.join('; '),
                validated.errors,
                corsHeaders,
              );
              return;
            }
            const result = updateTaskWithAlerts(store, workspaceId, taskId, validated.data);
            if (!result) {
              sendError(
                res,
                404,
                'TASK_NOT_FOUND',
                `Task ${taskId} not found.`,
                undefined,
                corsHeaders,
              );
              return;
            }
            const { task: updated, acknowledgedAlerts } = result;
            for (const alert of acknowledgedAlerts) broadcastAlertUpdated(workspaceId, alert);
            if (updated.status === 'done' || updated.archived) {
              ptyManager.clearActiveTaskForTaskId(workspaceId, taskId);
            }
            broadcastBoardUpdated(workspaceId, 'task_updated', updated);
            sendJson(res, 200, { task: updated }, corsHeaders);
            return;
          }
          if (method === 'DELETE') {
            if (!orchestrator.deleteTask(task)) {
              sendError(res, 404, 'TASK_NOT_FOUND', `Task ${taskRef} not found.`, undefined, corsHeaders);
              return;
            }
            sendJson(res, 200, { deleted: true }, corsHeaders);
            return;
          }
        }

        if (parts.length === 6) {
          const action = parts[5];
          if (action === 'transfer' && method === 'POST') {
            const validated = validateTransferTaskRequest(await readJsonBody(req));
            if (!validated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                validated.errors.join('; '),
                validated.errors,
                corsHeaders,
              );
              return;
            }
            const result = await orchestrator.transferTask(workspaceId, taskId, validated.data);
            sendJson(res, 200, result, corsHeaders);
            return;
          }
          if (action === 'handoff' && method === 'POST') {
            const raw = await readJsonBody(req);
            const validated = validateCreateHandoffRequest(raw);
            if (!validated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                validated.errors.join('; '),
                validated.errors,
                corsHeaders,
              );
              return;
            }
            const result = await orchestrator.handoffTask(workspaceId, taskId, validated.data);
            sendJson(res, 200, result, corsHeaders);
            return;
          }
          if (action === 'verify' && method === 'POST') {
            const result = await orchestrator.runTaskOperation(workspaceId, taskId, (currentTask) =>
              gitManager.verifyTask(workspace, currentTask),
            );
            sendJson(res, 200, result, corsHeaders);
            return;
          }
          if (action === 'review' && method === 'POST') {
            const raw = await readJsonBody(req);
            const validated = validateRecordReviewRequest(raw);
            if (!validated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                validated.errors.join('; '),
                validated.errors,
                corsHeaders,
              );
              return;
            }
            const result = await orchestrator.recordReview(workspaceId, taskId, validated.data);
            sendJson(res, 200, result, corsHeaders);
            return;
          }
          if (action === 'diff' && method === 'GET') {
            const fileParam = url.searchParams.get('file');
            const file = fileParam && fileParam.trim().length > 0 ? fileParam.trim() : undefined;

            const parsePositiveIntParam = (name: string, maxVal: number): number | undefined => {
              const rawVal = url.searchParams.get(name);
              if (rawVal === null || rawVal.trim() === '') return undefined;
              const trimmed = rawVal.trim();
              if (!/^\d+$/.test(trimmed)) {
                throw new DaemonHttpError(
                  400,
                  'VALIDATION_ERROR',
                  `Query parameter "${name}" must be a positive integer.`,
                );
              }
              const parsed = Number.parseInt(trimmed, 10);
              if (!Number.isSafeInteger(parsed) || parsed <= 0) {
                throw new DaemonHttpError(
                  400,
                  'VALIDATION_ERROR',
                  `Query parameter "${name}" must be a positive integer.`,
                );
              }
              return Math.min(parsed, maxVal);
            };

            const maxBytes = parsePositiveIntParam('maxBytes', 2 * 1024 * 1024);
            const maxLines = parsePositiveIntParam('maxLines', 50_000);

            const diff = await gitManager.getTaskDiff(workspace, task, {
              file,
              maxBytes,
              maxLines,
            });
            sendJson(res, 200, diff, corsHeaders);
            return;
          }
          if (action === 'merge-preview' && method === 'GET') {
            const preview = await gitManager.getMergePreview(workspace, task);
            sendJson(res, 200, { preview }, corsHeaders);
            return;
          }
          if (action === 'pr-preview' && method === 'GET') {
            const remoteParam = url.searchParams.get('remote')?.trim() || undefined;
            const baseParam = url.searchParams.get('base')?.trim() || undefined;
            const preview = await prExporter.getPrPreview(workspace, task, {
              ...(remoteParam ? { remote: remoteParam } : {}),
              ...(baseParam ? { baseBranch: baseParam } : {}),
            });
            sendJson(res, 200, { preview }, corsHeaders);
            return;
          }
          if (action === 'export-pr' && method === 'POST') {
            const raw = await readJsonBody(req);

            // HARD SECURITY BOUNDARY: Never allow ANY managed pane (including Dev, Review, and Advisor)
            // to trigger remote `git push` / GitHub PR export via the daemon API.
            const hasHeaderPaneId = req.headers['x-pane-id'] !== undefined;
            const hasHeaderHookToken = req.headers['x-hook-token'] !== undefined;
            const hasBodyCallerPaneId =
              typeof raw === 'object' &&
              raw !== null &&
              'callerPaneId' in raw &&
              (raw as Record<string, unknown>).callerPaneId !== undefined;
            if (hasHeaderPaneId || hasHeaderHookToken || hasBodyCallerPaneId) {
              sendError(
                res,
                403,
                PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE,
                'GitHub PR export (remote git push) is strictly forbidden from any 24hours-managed pane, including Advisor. Execute manually from an external human terminal or the desktop UI.',
                undefined,
                corsHeaders,
              );
              return;
            }

            const validated = validateExportPrRequest(raw);
            if (!validated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                validated.errors.join('; '),
                validated.errors,
                corsHeaders,
              );
              return;
            }

            const exported = await orchestrator.runTaskOperation(workspaceId, taskId, (currentTask) =>
              prExporter.exportPr(workspace, currentTask, validated.data),
            );
            sendJson(res, 200, exported, corsHeaders);
            return;
          }
          if (action === 'merge' && method === 'POST') {
            const raw = await readJsonBody(req);
            const validated = validateMergeRequest(raw);
            if (!validated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                validated.errors.join('; '),
                validated.errors,
                corsHeaders,
              );
              return;
            }

            const hasHeaderPaneId = req.headers['x-pane-id'] !== undefined;
            const hasHeaderHookToken = req.headers['x-hook-token'] !== undefined;
            const hasBodyCallerPaneId = validated.data.callerPaneId !== undefined;
            const hasPaneIdentityClaim =
              hasHeaderPaneId || hasHeaderHookToken || hasBodyCallerPaneId;

            const headerPaneId =
              typeof req.headers['x-pane-id'] === 'string'
                ? req.headers['x-pane-id'].trim()
                : '';
            const headerHookToken =
              typeof req.headers['x-hook-token'] === 'string'
                ? req.headers['x-hook-token'].trim()
                : '';
            const bodyCallerPaneId =
              typeof validated.data.callerPaneId === 'string'
                ? validated.data.callerPaneId.trim()
                : '';

            const effectiveAuthority = workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;

            if (hasPaneIdentityClaim) {
              if (headerPaneId && bodyCallerPaneId && headerPaneId !== bodyCallerPaneId) {
                sendError(
                  res,
                  403,
                  'MERGE_FORBIDDEN_ROLE',
                  'Conflicting X-Pane-Id header and callerPaneId body field.',
                  undefined,
                  corsHeaders,
                );
                return;
              }

              const callerPaneId = headerPaneId || bodyCallerPaneId;
              if (!callerPaneId || !headerHookToken) {
                sendError(
                  res,
                  403,
                  'MERGE_FORBIDDEN_ROLE',
                  'Agent merge calls require valid X-Pane-Id and X-Hook-Token credentials.',
                  undefined,
                  corsHeaders,
                );
                return;
              }

              const callerPane = store.getPaneInWorkspace(workspaceId, callerPaneId);
              if (!callerPane) {
                sendError(
                  res,
                  403,
                  'MERGE_FORBIDDEN_ROLE',
                  `Caller pane ${callerPaneId} not found in workspace ${workspaceId}.`,
                  undefined,
                  corsHeaders,
                );
                return;
              }

              if (!ptyManager.verifyHookToken(workspaceId, callerPane.id, headerHookToken)) {
                sendError(
                  res,
                  403,
                  'MERGE_FORBIDDEN_ROLE',
                  `Invalid or missing X-Hook-Token for pane ${callerPane.id}.`,
                  undefined,
                  corsHeaders,
                );
                return;
              }

              // Agents with non-advisor roles (dev, review, custom) may NEVER self-merge
              if (callerPane.role !== 'advisor') {
                sendError(
                  res,
                  403,
                  'MERGE_FORBIDDEN_ROLE',
                  `Pane "${callerPane.name}" has role "${callerPane.role}" and is forbidden from merging.`,
                  undefined,
                  corsHeaders,
                );
                return;
              }

              if (effectiveAuthority === 'human') {
                sendError(
                  res,
                  403,
                  'MERGE_FORBIDDEN_ROLE',
                  `Workspace mergeAuthority is "human"; Advisor pane "${callerPane.name}" is not authorized to merge.`,
                  undefined,
                  corsHeaders,
                );
                return;
              }

              const result = await orchestrator.runTaskOperation(workspaceId, taskId, (currentTask) =>
                gitManager.mergeTask(workspace, currentTask, validated.data, {
                  actor: 'advisor',
                  actorPaneId: callerPane.id,
                }),
              );
              sendJson(res, 200, result, corsHeaders);
              return;
            }

            // Human caller (no pane headers / callerPaneId)
            if (effectiveAuthority === 'advisor') {
              sendError(
                res,
                403,
                'MERGE_FORBIDDEN_ROLE',
                'Workspace mergeAuthority is configured as "advisor"; only a verified Advisor pane may execute merges.',
                undefined,
                corsHeaders,
              );
              return;
            }

            if (validated.data.confirmHumanApproval !== true) {
              sendError(
                res,
                400,
                'HUMAN_APPROVAL_REQUIRED',
                'Merge requires explicit confirmHumanApproval: true.',
                undefined,
                corsHeaders,
              );
              return;
            }

            const result = await orchestrator.runTaskOperation(workspaceId, taskId, (currentTask) =>
              gitManager.mergeTask(workspace, currentTask, validated.data, { actor: 'human' }),
            );
            sendJson(res, 200, result, corsHeaders);
            return;
          }
        }
      }

      // --- HANDOFFS ---
      if (section === 'handoffs' && parts.length === 4 && method === 'GET') {
        const rawTaskId = url.searchParams.get('taskId') ?? undefined;
        const taskId = rawTaskId ? (store.resolveTask(workspaceId, rawTaskId)?.id ?? rawTaskId) : undefined;
        const limitParam = url.searchParams.get('limit');
        const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : 100;
        const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : 100;
        const beforeId = url.searchParams.get('beforeId')?.trim() || undefined;
        const total = store.countHandoffs(workspaceId, { taskId });
        if (beforeId) {
          const rows = store.listHandoffs(workspaceId, { taskId, limit: limit + 1, beforeId });
          const hasMore = rows.length > limit;
          sendJson(
            res,
            200,
            { handoffs: hasMore ? rows.slice(0, limit) : rows, total, hasMore },
            corsHeaders,
          );
          return;
        }
        const offsetParam = url.searchParams.get('offset');
        const parsedOffset = offsetParam ? Number.parseInt(offsetParam, 10) : 0;
        const offset = Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
        const handoffs = store.listHandoffs(workspaceId, { taskId, limit, offset });
        sendJson(
          res,
          200,
          { handoffs, total, hasMore: offset + handoffs.length < total },
          corsHeaders,
        );
        return;
      }

      // --- PATROLS ---
      if (section === 'patrols') {
        if (parts.length === 4) {
          if (method === 'GET') {
            sendJson(
              res,
              200,
              {
                patrols: store.listPatrols(workspaceId),
                recentRuns: store.listPatrolRuns(workspaceId, 50),
              },
              corsHeaders,
            );
            return;
          }
          if (method === 'POST') {
            const raw = await readJsonBody(req);
            const validated = validateCreatePatrolRequest(raw);
            if (!validated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                validated.errors.join('; '),
                validated.errors,
                corsHeaders,
              );
              return;
            }
            const patrol = store.createPatrol(workspaceId, validated.data);
            if (!patrol) {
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
            patrolEngine.syncPatrol(patrol);
            broadcastPatrolUpdated(workspaceId, patrol.id, 'created', patrol);
            sendJson(res, 201, { patrol }, corsHeaders);
            return;
          }
        }

        const patrolId = parts[4];
        if (!patrolId) {
          sendError(res, 404, 'NOT_FOUND', 'Patrol ID required.', undefined, corsHeaders);
          return;
        }
        const existingPatrol = store.getPatrolInWorkspace(workspaceId, patrolId);
        if (!existingPatrol) {
          sendError(
            res,
            404,
            'PATROL_NOT_FOUND',
            `Patrol ${patrolId} not found.`,
            undefined,
            corsHeaders,
          );
          return;
        }

        if (parts.length === 5) {
          if (method === 'PATCH') {
            const raw = await readJsonBody(req);
            const validated = validateUpdatePatrolRequest(raw);
            if (!validated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                validated.errors.join('; '),
                validated.errors,
                corsHeaders,
              );
              return;
            }
            const patch = validated.data;
            const effectiveCommand =
              patch.command === undefined
                ? (existingPatrol.command ?? '')
                : (patch.command ?? '');
            const effectiveUrl =
              patch.url === undefined ? (existingPatrol.url ?? '') : (patch.url ?? '');
            const boundaryErrors: string[] = [];
            if (existingPatrol.kind === 'command' && effectiveCommand.trim().length === 0) {
              boundaryErrors.push('command is required and cannot be empty when kind is "command".');
            }
            if (existingPatrol.kind === 'http_poll' && effectiveUrl.trim().length === 0) {
              boundaryErrors.push('url is required and cannot be empty when kind is "http_poll".');
            }
            if (boundaryErrors.length > 0) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                boundaryErrors.join('; '),
                boundaryErrors,
                corsHeaders,
              );
              return;
            }
            const updated = store.updatePatrol(workspaceId, patrolId, patch);
            if (!updated) {
              sendError(
                res,
                404,
                'PATROL_NOT_FOUND',
                `Patrol ${patrolId} not found.`,
                undefined,
                corsHeaders,
              );
              return;
            }
            patrolEngine.syncPatrol(updated);
            broadcastPatrolUpdated(workspaceId, updated.id, 'updated', updated);
            sendJson(res, 200, { patrol: updated }, corsHeaders);
            return;
          }
          if (method === 'DELETE') {
            const deleted = store.deletePatrol(workspaceId, patrolId);
            if (deleted) {
              patrolEngine.removePatrol(patrolId);
              broadcastPatrolUpdated(workspaceId, patrolId, 'deleted');
            }
            sendJson(res, 200, { deleted }, corsHeaders);
            return;
          }
        }

        if (parts.length === 6 && parts[5] === 'run' && method === 'POST') {
          const run = await patrolEngine.runPatrol(workspaceId, patrolId);
          sendJson(res, 200, { run }, corsHeaders);
          return;
        }
      }

      // --- ALERTS ---
      if (section === 'alerts') {
        if (parts.length === 4 && method === 'GET') {
          const unacknowledgedOnly = url.searchParams.get('unacknowledged') === 'true';
          const limitParam = url.searchParams.get('limit');
          let limit = 100;
          if (limitParam !== null && limitParam.trim() !== '') {
            if (!/^\d+$/.test(limitParam.trim())) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                'limit must be a positive integer between 1 and 500.',
                undefined,
                corsHeaders,
              );
              return;
            }
            const parsedLimit = Number.parseInt(limitParam.trim(), 10);
            if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                'limit must be a positive integer between 1 and 500.',
                undefined,
                corsHeaders,
              );
              return;
            }
            limit = Math.min(parsedLimit, 500);
          }
          sendJson(
            res,
            200,
            {
              alerts: store.listAlerts(workspaceId, { unacknowledgedOnly, limit }),
            },
            corsHeaders,
          );
          return;
        }
        if (parts.length === 6 && parts[5] === 'ack' && method === 'POST') {
          const alertId = parts[4];
          const alert = store.acknowledgeAlert(workspaceId, alertId);
          if (!alert) {
            sendError(
              res,
              404,
              'ALERT_NOT_FOUND',
              `Alert ${alertId} not found.`,
              undefined,
              corsHeaders,
            );
            return;
          }
          broadcastAlertUpdated(workspaceId, alert);
          sendJson(res, 200, { alert }, corsHeaders);
          return;
        }
      }

      // --- AUTONOMOUS DELIVERY MORNING DIGEST ---
      if (section === 'digest') {
        if (parts.length === 4 && method === 'GET') {
          const sinceParam = url.searchParams.get('sinceHours');
          const sinceValidated = validateDigestSinceHours(
            sinceParam === null ? undefined : sinceParam,
          );
          if (!sinceValidated.ok) {
            sendError(
              res,
              400,
              'VALIDATION_ERROR',
              sinceValidated.errors.join('; '),
              sinceValidated.errors,
              corsHeaders,
            );
            return;
          }
          const digest = buildWorkspaceDigest(store, workspaceId, {
            sinceHours: sinceValidated.data,
          });
          if (!digest) {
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
          sendJson(res, 200, { digest }, corsHeaders);
          return;
        }

        if (parts.length === 5 && parts[4] === 'send' && method === 'POST') {
          const raw = await readJsonBody(req);
          const validated = validateSendWorkspaceDigestRequest(raw);
          if (!validated.ok) {
            sendError(
              res,
              400,
              'VALIDATION_ERROR',
              validated.errors.join('; '),
              validated.errors,
              corsHeaders,
            );
            return;
          }
          let resolvedSinceHours = validated.data.sinceHours;
          if (resolvedSinceHours === undefined) {
            const sinceParam = url.searchParams.get('sinceHours');
            const sinceValidated = validateDigestSinceHours(
              sinceParam === null ? undefined : sinceParam,
            );
            if (!sinceValidated.ok) {
              sendError(
                res,
                400,
                'VALIDATION_ERROR',
                sinceValidated.errors.join('; '),
                sinceValidated.errors,
                corsHeaders,
              );
              return;
            }
            resolvedSinceHours = sinceValidated.data;
          }

          const digest = buildWorkspaceDigest(store, workspaceId, {
            sinceHours: resolvedSinceHours,
          });
          if (!digest) {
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

          const enabledTargets = store.listEnabledWebhookTargetsForWorkspace(workspaceId);
          const idFilter =
            validated.data.webhookIds && validated.data.webhookIds.length > 0
              ? new Set(validated.data.webhookIds)
              : null;
          const matchingTargets = idFilter
            ? enabledTargets.filter((entry) => idFilter.has(entry.target.id))
            : enabledTargets;

          if (matchingTargets.length === 0) {
            sendError(
              res,
              400,
              'NO_ENABLED_WEBHOOKS',
              'No enabled webhook targets configured for this workspace.',
              undefined,
              corsHeaders,
            );
            return;
          }

          const delivery = await webhookNotifier.sendDigest(workspaceId, digest, {
            webhookIds: validated.data.webhookIds,
          });
          sendJson(res, 200, delivery, corsHeaders);
          return;
        }
      }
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
      if (!enableWebUi) {
        sendError(
          res,
          404,
          WEB_UI_DISABLED_ERROR_CODE,
          '24hours runs as a native desktop app; the web UI is disabled on the daemon API server.',
          undefined,
          corsHeaders,
        );
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        sendError(
          res,
          405,
          'METHOD_NOT_ALLOWED',
          'Only GET and HEAD requests are supported for Web UI assets.',
          undefined,
          buildWebSecurityHeaders({ isHtml: true }),
        );
        return;
      }

      // Always reject traversal / dotfile / NUL / backslash patterns before any HTML/auth branch
      const precheck = resolveSafeWebUiFile(resolvedWebUiDir, req.url, url.pathname);
      if (precheck.kind === 'forbidden') {
        sendError(
          res,
          403,
          'FORBIDDEN',
          precheck.reason,
          undefined,
          buildWebSecurityHeaders({ isHtml: true }),
        );
        return;
      }

      const webAuthState = authenticateHttpRequest(req);
      if (authEnabled && !webAuthState.authenticated) {
        if (isStaticAssetRequestPath(url.pathname)) {
          sendError(
            res,
            401,
            'UNAUTHORIZED',
            'Authentication required to access Web UI static assets.',
            undefined,
            buildWebSecurityHeaders({ isHtml: true }),
          );
          return;
        }
        const nonce = generateLoginNonce();
        const html = renderWebLoginHtml(nonce);
        const bodyBuf = Buffer.from(html, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(bodyBuf.byteLength),
          ...buildWebSecurityHeaders({ isHtml: true, loginNonce: nonce }),
        });
        res.end(method === 'HEAD' ? undefined : bodyBuf);
        return;
      }

      if (precheck.kind === 'not_built') {
        sendError(
          res,
          503,
          'WEB_UI_NOT_BUILT',
          'Web UI assets not found. Run "pnpm build" or set TWENTYFOUR_WEB_UI_DIR to the built renderer dist directory.',
          undefined,
          buildWebSecurityHeaders({ isHtml: true }),
        );
        return;
      }
      if (precheck.kind === 'not_found') {
        sendError(
          res,
          404,
          'NOT_FOUND',
          `Static asset "${url.pathname}" not found.`,
          undefined,
          buildWebSecurityHeaders({ isHtml: true }),
        );
        return;
      }

      if (precheck.isHtml) {
        let htmlText: string;
        try {
          htmlText = readFileSync(precheck.filePath, 'utf8');
        } catch {
          sendError(
            res,
            500,
            'ASSET_READ_FAILED',
            'Failed to read static Web UI asset.',
            undefined,
            buildWebSecurityHeaders({ isHtml: true }),
          );
          return;
        }
        const servedHtml = injectHostedWebMeta(htmlText);
        const inlineScriptHashes = computeInlineScriptCspHashes(servedHtml);
        const bodyBuf = Buffer.from(servedHtml, 'utf8');
        res.writeHead(200, {
          'Content-Type': precheck.contentType,
          'Content-Length': String(bodyBuf.byteLength),
          ...buildWebSecurityHeaders({
            isHtml: true,
            isHashedAsset: false,
            inlineScriptHashes,
          }),
        });
        res.end(method === 'HEAD' ? undefined : bodyBuf);
        return;
      }

      res.writeHead(200, {
        'Content-Type': precheck.contentType,
        'Content-Length': String(precheck.size),
        ...buildWebSecurityHeaders({
          isHtml: false,
          isHashedAsset: precheck.isHashedAsset,
        }),
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const stream = createReadStream(precheck.filePath);
      stream.on('error', () => {
        if (!res.headersSent) {
          sendError(
            res,
            500,
            'ASSET_READ_FAILED',
            'Failed to read static Web UI asset.',
            undefined,
            buildWebSecurityHeaders({ isHtml: true }),
          );
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
      stream.pipe(res);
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

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    handleProtocols: (protocols) => {
      for (const proto of protocols) {
        if (proto.startsWith(WS_TICKET_SUBPROTOCOL_PREFIX)) {
          return proto;
        }
      }
      return false;
    },
  });

  const wsAliveMap = new WeakMap<WebSocket, boolean>();
  const wsAuthSessionByReq = new WeakMap<IncomingMessage, string>();
  const wsHeartbeatTimer = setInterval(() => {
    for (const client of [...clients]) {
      if (client.authSessionId && !webAuth.validateSession(client.authSessionId)) {
        cleanupWsClient(client);
        try {
          client.ws.close(4001, 'Session expired');
        } catch {
          try {
            client.ws.terminate();
          } catch {
            // ignore
          }
        }
        continue;
      }
      if (wsAliveMap.get(client.ws) === false) {
        cleanupWsClient(client);
        try {
          client.ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      wsAliveMap.set(client.ws, false);
      try {
        if (client.ws.readyState === client.ws.OPEN) {
          client.ws.ping();
        }
      } catch {
        cleanupWsClient(client);
      }
    }
  }, WS_HEARTBEAT_INTERVAL_MS);
  wsHeartbeatTimer.unref();

  server.on('upgrade', (req, socket, head) => {
    const reqHost = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    const url = parseRequestUrl(req.url, reqHost, host);
    if (url.pathname !== API_ROUTES.WS) {
      socket.destroy();
      return;
    }

    // Strict Origin check BEFORE wss.handleUpgrade — blocks CSWSH RCE & DNS rebinding
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const effectiveProtocol = resolveEffectiveRequestProtocol(req, trustProxy);
    const effectiveHost = resolveEffectiveRequestHost(req, trustProxy);
    if (
      !isOriginAllowed(originHeader, reqHost, extraAllowedOrigins, host, {
        trustProxy,
        authEnabled,
        effectiveProtocol,
        effectiveHost,
      })
    ) {
      socket.write(
        'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nOrigin not allowed',
      );
      socket.destroy();
      return;
    }

    if (authToken) {
      // NEVER accept URL query `?token=`: accept Authorization Bearer, same-origin HttpOnly
      // session Cookie, or single-use Sec-WebSocket-Protocol WS ticket only.
      const providedBearer = extractBearerToken(req);
      let wsAuthenticated = safeTokenEquals(providedBearer, authToken);
      let wsAuthSessionId: string | undefined;

      if (!wsAuthenticated && isCookieWsOriginSafe(req, trustProxy)) {
        const cookieSessionId = parseSessionCookie(req.headers.cookie);
        if (cookieSessionId && webAuth.validateSession(cookieSessionId)) {
          wsAuthenticated = true;
          wsAuthSessionId = cookieSessionId;
        }
      }

      if (!wsAuthenticated) {
        const extractedTicket = extractWsTicketSubprotocol(req.headers['sec-websocket-protocol']);
        if (extractedTicket) {
          const consumed = webAuth.consumeWsTicket(extractedTicket.ticket);
          if (consumed.valid) {
            wsAuthenticated = true;
            wsAuthSessionId = consumed.sessionId;
          }
        }
      }

      if (!wsAuthenticated) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      if (wsAuthSessionId) {
        wsAuthSessionByReq.set(req, wsAuthSessionId);
      }
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws, req) => {
    const authSessionId = wsAuthSessionByReq.get(req);
    const clientState: WsClientState = {
      id: `ws_${++nextWsClientSeq}`,
      ws,
      ...(authSessionId ? { authSessionId } : {}),
      workspaceSubs: new Set(),
      paneSubs: new Map(),
    };
    clients.add(clientState);
    wsAliveMap.set(ws, true);

    ws.on('pong', () => {
      wsAliveMap.set(ws, true);
    });

    ws.on('error', () => {
      cleanupWsClient(clientState);
    });

    ws.on('close', () => {
      cleanupWsClient(clientState);
    });

    ws.on('message', (raw) => {
      wsAliveMap.set(ws, true);
      if (clientState.authSessionId && !webAuth.validateSession(clientState.authSessionId)) {
        cleanupWsClient(clientState);
        try {
          clientState.ws.close(4001, 'Session expired');
        } catch {
          try {
            clientState.ws.terminate();
          } catch {
            // ignore
          }
        }
        return;
      }
      try {
      const parsed = parseWsClientMessage(raw.toString());
      if (!parsed.ok) {
        sendWs(ws, {
          type: 'error',
          code: 'INVALID_WS_MESSAGE',
          message: parsed.errors.join('; '),
        });
        return;
      }

      const msg = parsed.data;
      switch (msg.type) {
        case 'ping':
          sendWs(ws, { type: 'pong', ts: msg.ts });
          break;

        case 'client:display': {
          const prev = clientDisplayFacts.get(clientState.id) ?? lastKnownDisplayFacts;
          const nextFacts: TerminalDisplayFacts = {
            fg: msg.fg,
            bg: msg.bg,
            cursor: msg.cursor,
            ...(msg.cellWidth !== undefined
              ? { cellWidth: msg.cellWidth }
              : prev?.cellWidth !== undefined
                ? { cellWidth: prev.cellWidth }
                : {}),
            ...(msg.cellHeight !== undefined
              ? { cellHeight: msg.cellHeight }
              : prev?.cellHeight !== undefined
                ? { cellHeight: prev.cellHeight }
                : {}),
          };
          clientDisplayFacts.set(clientState.id, nextFacts);
          lastKnownDisplayFacts = nextFacts;
          break;
        }

        case 'workspace:subscribe': {
          addWorkspaceSubscriber(clientState, msg.workspaceId);
          if (msg.workspaceId !== '*') {
            const states = ptyManager.listWorkspacePaneStates(msg.workspaceId);
            const ts = new Date().toISOString();
            for (const state of states) {
              sendWs(ws, {
                type: 'pty:status',
                workspaceId: msg.workspaceId,
                paneId: state.paneId,
                state,
                ts,
              });
            }
          }
          break;
        }

        case 'pty:subscribe': {
          removePaneSubscriber(clientState, msg.paneId);
          const pane = store.getPane(msg.paneId);
          if (!pane) {
            addPaneSubscriber(clientState, msg.paneId, null);
            break;
          }
          const nextSize = resizeArbitrator.handleSubscribe(
            msg.paneId,
            clientState.id,
            msg.active !== false,
          );
          if (nextSize) {
            ptyManager.resize(msg.paneId, nextSize.cols, nextSize.rows);
          }

          const state = ptyManager.getPaneState(pane);
          if (msg.includeBuffer === false) {
            addPaneSubscriber(clientState, pane.id, null);
          } else {
            startPtyReplay(clientState, pane.id, pane.workspaceId);
          }
          sendWs(ws, {
            type: 'pty:status',
            workspaceId: pane.workspaceId,
            paneId: pane.id,
            state,
            ts: new Date().toISOString(),
          });
          break;
        }

        case 'pty:unsubscribe': {
          removePaneSubscriber(clientState, msg.paneId);
          const nextSize = resizeArbitrator.handleUnsubscribe(msg.paneId, clientState.id);
          if (nextSize) {
            ptyManager.resize(msg.paneId, nextSize.cols, nextSize.rows);
          }
          break;
        }

        case 'pty:visibility': {
          const pane = store.getPane(msg.paneId);
          if (!pane) break;
          const nextSize = resizeArbitrator.handleVisibility(
            msg.paneId,
            clientState.id,
            msg.active,
            msg.cols,
            msg.rows,
            msg.claim === true,
          );
          if (nextSize) {
            ptyManager.resize(msg.paneId, nextSize.cols, nextSize.rows);
          } else if (msg.active) {
            const state = ptyManager.getPaneState(pane);
            if (
              (msg.cols !== undefined && state.cols !== msg.cols) ||
              (msg.rows !== undefined && state.rows !== msg.rows)
            ) {
              sendWs(ws, {
                type: 'pty:status',
                workspaceId: pane.workspaceId,
                paneId: pane.id,
                state,
                ts: new Date().toISOString(),
              });
            }
          }
          break;
        }

        case 'pty:input': {
          const fromHuman = msg.fromHuman !== false;
          if (fromHuman && msg.data.length > 0 && !isTerminalProtocolResponse(msg.data)) {
            const nextSize = resizeArbitrator.handleInput(msg.paneId, clientState.id, true);
            if (nextSize) {
              ptyManager.resize(msg.paneId, nextSize.cols, nextSize.rows);
            }
          }
          ptyManager.writeInput(msg.paneId, msg.data, fromHuman);
          break;
        }

        case 'pty:resize': {
          const pane = store.getPane(msg.paneId);
          if (!pane) break;
          const nextSize = resizeArbitrator.handleResize(
            msg.paneId,
            clientState.id,
            msg.cols,
            msg.rows,
            msg.active !== false,
            msg.claim === true,
            msg.prefit === true,
          );
          if (nextSize) {
            ptyManager.resize(msg.paneId, nextSize.cols, nextSize.rows);
          } else {
            const state = ptyManager.getPaneState(pane);
            if (state.cols !== msg.cols || state.rows !== msg.rows) {
              sendWs(ws, {
                type: 'pty:status',
                workspaceId: pane.workspaceId,
                paneId: pane.id,
                state,
                ts: new Date().toISOString(),
              });
            }
          }
          break;
        }
      }
      } catch (err) {
        sendWs(ws, {
          type: 'error',
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'Failed to handle WebSocket message.',
        });
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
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
        } catch {
          // non-fatal if CLI binary isn't available at boot
        }
      }
    }
  }

  return {
    server,
    wss,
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
    async stop() {
      webAuth.clear();
      clearInterval(wsHeartbeatTimer);
      for (const batch of pendingPtyBatches.values()) {
        if (batch.timer) clearTimeout(batch.timer);
      }
      pendingPtyBatches.clear();
      webhookNotifier.stop();
      advisorWatchdog.stop();
      patrolEngine.stop();
      ptyManager.stopAll();
      shortTmpDirManager.cleanupAll();
      for (const client of [...clients]) {
        for (const paneId of [...client.paneSubs.keys()]) {
          removePaneSubscriber(client, paneId);
        }
        try {
          client.ws.terminate();
        } catch {
          // ignore
        }
      }
      clients.clear();
      workspaceSubscribers.clear();
      paneSubscribers.clear();
      taskCreateIdempotencyCache.clear();

      await new Promise<void>((resolveClose) => {
        wss.close(() => {
          server.close(() => {
            database.close();
            resolveClose();
          });
        });
      });
    },
  };
}
