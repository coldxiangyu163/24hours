import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  DEFAULT_DAEMON_HOST,
  WEB_UI_DISABLED_ERROR_CODE,
  type ApiErrorResponse,
} from '@24hours/shared';
import { DaemonHttpError } from '../errors.js';
import { streamWebAsset, webAssetEncoding } from './webAssetEncoding.js';
import {
  WebAuthSessionManager,
  buildWebSecurityHeaders,
  computeInlineScriptCspHashes,
  generateLoginNonce,
  injectHostedWebMeta,
  isStaticAssetRequestPath,
  normalizeHostWithDefaultPort,
  parseSessionCookie,
  renderWebLoginHtml,
  resolveSafeWebUiFile,
} from '../webUi.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface OriginCheckOptions {
  trustProxy?: boolean;
  authEnabled?: boolean;
  effectiveProtocol?: 'http:' | 'https:';
  effectiveHost?: string;
}

export interface HttpAuthState {
  authenticated: boolean;
  method: 'none' | 'bearer' | 'cookie';
  sessionId?: string;
}

export interface WebUiHostingConfig {
  enableWebUi: boolean;
  resolvedWebUiDir: string | undefined;
  authToken: string | undefined;
  authEnabled: boolean;
  webAuth: WebAuthSessionManager;
}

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

export function buildCorsHeaders(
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

export function sendJson(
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

export function sendError(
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

export function safeTokenEquals(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  // Hash to fixed 32-byte digests before timingSafeEqual so token length cannot leak via timing.
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

export function extractBearerToken(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    return token.length > 0 ? token : undefined;
  }
  return undefined;
}

export function authenticateHttpRequest(
  req: IncomingMessage,
  authToken: string | undefined,
  webAuth: WebAuthSessionManager,
): HttpAuthState {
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
}

export async function readJsonBody(req: IncomingMessage, parse: (text: string) => unknown = JSON.parse): Promise<unknown> {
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
    return parse(raw);
  } catch (err) {
    throw new DaemonHttpError(
      400,
      'INVALID_JSON',
      `Invalid JSON request body: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function readBinaryBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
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

export function decodeHeaderSegment(value: string | string[] | undefined): string | undefined {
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

export function decodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export function handleWebUiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  url: URL,
  corsHeaders: Record<string, string>,
  config: WebUiHostingConfig,
): void {
  if (!config.enableWebUi) {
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
  const precheck = resolveSafeWebUiFile(config.resolvedWebUiDir, req.url, url.pathname);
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

  const webAuthState = authenticateHttpRequest(req, config.authToken, config.webAuth);
  if (config.authEnabled && !webAuthState.authenticated) {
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
    const draftScope = webAuthState.sessionId ? config.webAuth.draftScope(webAuthState.sessionId)
      : !config.authEnabled ? 'anonymous' : undefined;
    const servedHtml = injectHostedWebMeta(htmlText, draftScope);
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

  const negotiable = precheck.isHashedAsset &&
    /^(application\/javascript|text\/css)(;|$)/i.test(precheck.contentType);
  const encoding = negotiable ? webAssetEncoding(req.headers['accept-encoding'], precheck.size) : 'identity';
  const headers = {
    ...buildWebSecurityHeaders({ isHtml: false, isHashedAsset: precheck.isHashedAsset }),
    ...(negotiable ? { Vary: 'Accept-Encoding' } : {}),
  };
  if (!encoding) {
    res.writeHead(406, { ...headers, 'Cache-Control': 'no-store', 'Content-Length': '0' });
    res.end();
    return;
  }
  res.writeHead(200, {
    ...headers,
    'Content-Type': precheck.contentType,
    ...(encoding === 'identity' ? { 'Content-Length': String(precheck.size) } : { 'Content-Encoding': encoding }),
  });
  if (method === 'HEAD') res.end();
  else streamWebAsset(precheck.filePath, encoding, res);
}
