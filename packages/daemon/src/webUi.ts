import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_WEB_SESSION_TTL_MS,
  DEFAULT_WS_TICKET_TTL_MS,
  SESSION_COOKIE_NAME,
  WS_TICKET_SUBPROTOCOL_PREFIX,
  type AuthWsTicketResponse,
} from '@24hours/shared';

const MAX_SESSIONS = 256;
const MAX_WS_TICKETS = 256;
const MAX_RATE_LIMIT_IPS = 1024;
const DEFAULT_LOGIN_RATE_LIMIT_MAX_FAILURES = 5;
const DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS = 60_000;

const WS_TICKET_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const RAW_URL_FORBIDDEN_RE = /(?:%00|%2e|%2f|%5c|\\|\x00|(?:^|\/)\.\.?(?:\/|$))/i;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

export interface WebAuthSessionManagerOptions {
  sessionTtlMs?: number;
  wsTicketTtlMs?: number;
  maxSessions?: number;
  maxWsTickets?: number;
  loginRateLimitMaxFailures?: number;
  loginRateLimitWindowMs?: number;
  now?: () => number;
}

interface SessionEntry {
  createdAt: number;
  expiresAt: number;
}

interface TicketEntry {
  expiresAt: number;
  sessionId?: string;
}

interface LoginAttemptBucket {
  failures: number[];
}

export class WebAuthSessionManager {
  private readonly sessionTtlMs: number;
  private readonly wsTicketTtlMs: number;
  private readonly maxSessions: number;
  private readonly maxWsTickets: number;
  private readonly loginMaxFailures: number;
  private readonly loginWindowMs: number;
  private readonly now: () => number;

  private readonly sessions = new Map<string, SessionEntry>();
  private readonly wsTickets = new Map<string, TicketEntry>();
  private readonly loginFailuresByIp = new Map<string, LoginAttemptBucket>();

  constructor(options: WebAuthSessionManagerOptions = {}) {
    this.sessionTtlMs =
      typeof options.sessionTtlMs === 'number' && options.sessionTtlMs > 0
        ? options.sessionTtlMs
        : DEFAULT_WEB_SESSION_TTL_MS;
    this.wsTicketTtlMs =
      typeof options.wsTicketTtlMs === 'number' && options.wsTicketTtlMs > 0
        ? options.wsTicketTtlMs
        : DEFAULT_WS_TICKET_TTL_MS;
    this.maxSessions = options.maxSessions ?? MAX_SESSIONS;
    this.maxWsTickets = options.maxWsTickets ?? MAX_WS_TICKETS;
    this.loginMaxFailures =
      options.loginRateLimitMaxFailures ?? DEFAULT_LOGIN_RATE_LIMIT_MAX_FAILURES;
    this.loginWindowMs =
      options.loginRateLimitWindowMs ?? DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS;
    this.now = options.now ?? (() => Date.now());
  }

  get sessionMaxAgeSeconds(): number {
    return Math.max(1, Math.floor(this.sessionTtlMs / 1000));
  }

  createSession(): string {
    const now = this.now();
    this.pruneExpiredSessions(now);
    while (this.sessions.size >= this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey === undefined) break;
      this.sessions.delete(oldestKey);
    }
    const sessionId = randomBytes(32).toString('base64url');
    this.sessions.set(sessionId, {
      createdAt: now,
      expiresAt: now + this.sessionTtlMs,
    });
    return sessionId;
  }

  validateSession(sessionId: string | undefined): boolean {
    if (!sessionId || !SESSION_ID_RE.test(sessionId)) return false;
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    if (entry.expiresAt <= this.now()) {
      this.sessions.delete(sessionId);
      return false;
    }
    return true;
  }

  revokeSession(sessionId: string | undefined): boolean {
    if (!sessionId) return false;
    const removed = this.sessions.delete(sessionId);
    // Invalidate any unused WS tickets bound to this revoked session
    for (const [ticket, entry] of this.wsTickets) {
      if (entry.sessionId === sessionId) {
        this.wsTickets.delete(ticket);
      }
    }
    return removed;
  }

  issueWsTicket(sessionId?: string): AuthWsTicketResponse {
    const now = this.now();
    this.pruneExpiredTickets(now);
    while (this.wsTickets.size >= this.maxWsTickets) {
      const oldestKey = this.wsTickets.keys().next().value;
      if (oldestKey === undefined) break;
      this.wsTickets.delete(oldestKey);
    }
    const ticket = randomBytes(32).toString('base64url');
    const expiresAtMs = now + this.wsTicketTtlMs;
    this.wsTickets.set(ticket, {
      expiresAt: expiresAtMs,
      ...(sessionId ? { sessionId } : {}),
    });
    return {
      ticket,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ttlMs: this.wsTicketTtlMs,
    };
  }

  consumeWsTicket(ticket: string | undefined): { valid: boolean; sessionId?: string } {
    if (!ticket || !WS_TICKET_TOKEN_RE.test(ticket)) return { valid: false };
    const entry = this.wsTickets.get(ticket);
    if (!entry) return { valid: false };
    // Strictly single-use: delete immediately regardless of expiry or session status
    this.wsTickets.delete(ticket);
    if (entry.expiresAt <= this.now()) {
      return { valid: false };
    }
    if (entry.sessionId && !this.validateSession(entry.sessionId)) {
      return { valid: false };
    }
    return {
      valid: true,
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    };
  }

  checkLoginRateLimit(ip: string): { allowed: boolean; retryAfterSeconds?: number } {
    const now = this.now();
    const bucket = this.loginFailuresByIp.get(ip);
    if (!bucket) return { allowed: true };
    const cutoff = now - this.loginWindowMs;
    const recent = bucket.failures.filter((ts) => ts > cutoff);
    if (recent.length === 0) {
      this.loginFailuresByIp.delete(ip);
      return { allowed: true };
    }
    bucket.failures = recent;
    if (recent.length >= this.loginMaxFailures) {
      const oldest = recent[0]!;
      const retryAfterMs = Math.max(1000, oldest + this.loginWindowMs - now);
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }
    return { allowed: true };
  }

  recordLoginFailure(ip: string): void {
    const now = this.now();
    const cutoff = now - this.loginWindowMs;
    let bucket = this.loginFailuresByIp.get(ip);
    if (!bucket) {
      if (this.loginFailuresByIp.size >= MAX_RATE_LIMIT_IPS) {
        const oldestKey = this.loginFailuresByIp.keys().next().value;
        if (oldestKey !== undefined) this.loginFailuresByIp.delete(oldestKey);
      }
      bucket = { failures: [] };
      this.loginFailuresByIp.set(ip, bucket);
    }
    bucket.failures = bucket.failures.filter((ts) => ts > cutoff);
    bucket.failures.push(now);
  }

  clearLoginFailures(ip: string): void {
    this.loginFailuresByIp.delete(ip);
  }

  clear(): void {
    this.sessions.clear();
    this.wsTickets.clear();
    this.loginFailuresByIp.clear();
  }

  private pruneExpiredSessions(now: number): void {
    for (const [id, entry] of this.sessions) {
      if (entry.expiresAt <= now) {
        this.sessions.delete(id);
      }
    }
  }

  private pruneExpiredTickets(now: number): void {
    for (const [ticket, entry] of this.wsTickets) {
      if (entry.expiresAt <= now) {
        this.wsTickets.delete(ticket);
      }
    }
  }
}

export function parseSessionCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const parts = cookieHeader.split(';');
  for (const rawPart of parts) {
    const eqIdx = rawPart.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = rawPart.slice(0, eqIdx).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    const value = rawPart.slice(eqIdx + 1).trim();
    if (SESSION_ID_RE.test(value)) {
      return value;
    }
    return undefined;
  }
  return undefined;
}

export function buildSessionSetCookieHeader(
  sessionId: string,
  options: { maxAgeSeconds: number; secure: boolean },
): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${sessionId}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
  ];
  if (options.secure) {
    attrs.push('Secure');
  }
  return attrs.join('; ');
}

export function buildSessionClearCookieHeader(options: { secure: boolean }): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    'Max-Age=0',
  ];
  if (options.secure) {
    attrs.push('Secure');
  }
  return attrs.join('; ');
}

export function extractWsTicketSubprotocol(
  protocolHeader: string | string[] | undefined,
): { protocol: string; ticket: string } | undefined {
  const raw = Array.isArray(protocolHeader) ? protocolHeader.join(',') : protocolHeader;
  if (!raw) return undefined;
  for (const item of raw.split(',')) {
    const proto = item.trim();
    if (!proto.startsWith(WS_TICKET_SUBPROTOCOL_PREFIX)) continue;
    const ticket = proto.slice(WS_TICKET_SUBPROTOCOL_PREFIX.length);
    if (WS_TICKET_TOKEN_RE.test(ticket)) {
      return { protocol: proto, ticket };
    }
  }
  return undefined;
}

export function isRequestSecure(req: IncomingMessage, trustProxy: boolean): boolean {
  const sock = req.socket as { encrypted?: boolean } | undefined;
  if (sock?.encrypted === true) return true;
  if (!trustProxy) return false;
  const rawProto = req.headers['x-forwarded-proto'];
  const protoStr = Array.isArray(rawProto) ? rawProto[0] : rawProto;
  if (typeof protoStr !== 'string') return false;
  const firstProto = protoStr.split(',')[0]?.trim().toLowerCase();
  return firstProto === 'https';
}

export function resolveClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const rawFwd = req.headers['x-forwarded-for'];
    const fwdStr = Array.isArray(rawFwd) ? rawFwd[0] : rawFwd;
    if (typeof fwdStr === 'string' && fwdStr.trim().length > 0) {
      const first = fwdStr.split(',')[0]?.trim();
      if (first) return first;
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

export function resolveEffectiveRequestProtocol(
  req: IncomingMessage,
  trustProxy: boolean,
): 'http:' | 'https:' {
  return isRequestSecure(req, trustProxy) ? 'https:' : 'http:';
}

export function resolveEffectiveRequestHost(
  req: IncomingMessage,
  trustProxy: boolean,
): string | undefined {
  if (trustProxy) {
    const rawFwdHost = req.headers['x-forwarded-host'];
    const fwdHostStr = Array.isArray(rawFwdHost) ? rawFwdHost[0] : rawFwdHost;
    if (typeof fwdHostStr === 'string' && fwdHostStr.trim().length > 0) {
      const first = fwdHostStr.split(',')[0]?.trim();
      if (first) return first;
    }
  }
  const rawHost = req.headers.host;
  return typeof rawHost === 'string' && rawHost.trim().length > 0 ? rawHost.trim() : undefined;
}

export function normalizeHostWithDefaultPort(
  rawHost: string | undefined,
  protocol: 'http:' | 'https:',
): string | undefined {
  if (!rawHost) return undefined;
  const trimmed = rawHost.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\x00-\x1f\x7f\s/@?#]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(`${protocol}//${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return undefined;
    }
    return parsed.host.toLowerCase();
  } catch {
    return undefined;
  }
}

export function isExactSameOrigin(
  originHeader: string,
  req: IncomingMessage,
  trustProxy: boolean,
): boolean {
  const effectiveProtocol = resolveEffectiveRequestProtocol(req, trustProxy);
  const effectiveHost = normalizeHostWithDefaultPort(
    resolveEffectiveRequestHost(req, trustProxy),
    effectiveProtocol,
  );
  if (!effectiveHost) return false;

  let parsed: URL;
  try {
    parsed = new URL(originHeader.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== effectiveProtocol) return false;
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return false;
  }
  return parsed.host.toLowerCase() === effectiveHost;
}

/**
 * Strict CSRF check for Cookie-authenticated state-changing HTTP requests
 * (`POST`, `PUT`, `PATCH`, `DELETE`).
 *
 * Requires at least one same-origin signal (`Origin` matching effective protocol+host OR
 * `Sec-Fetch-Site: same-origin`), and rejects any conflicting cross-origin,
 * protocol-downgrade, or cross-site header.
 */
export function isCookieWriteCsrfSafe(
  req: IncomingMessage,
  trustProxy: boolean,
): boolean {
  const originHeader =
    typeof req.headers.origin === 'string' ? req.headers.origin.trim() : undefined;
  const secFetchSite =
    typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : undefined;

  if (secFetchSite !== undefined && secFetchSite !== 'same-origin') {
    return false;
  }
  if (originHeader !== undefined && originHeader.length > 0) {
    return isExactSameOrigin(originHeader, req, trustProxy);
  }
  // If Origin is absent, accept only when browser explicitly asserts Sec-Fetch-Site: same-origin
  return secFetchSite === 'same-origin';
}

/**
 * Origin / Sec-Fetch-Site check for `POST /api/auth/login` to defeat login-CSRF
 * and HTTP-to-HTTPS origin downgrade attacks.
 */
export function isLoginRequestOriginSafe(
  req: IncomingMessage,
  trustProxy: boolean,
): boolean {
  const originHeader =
    typeof req.headers.origin === 'string' ? req.headers.origin.trim() : undefined;
  const secFetchSite =
    typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : undefined;

  if (secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }
  if (originHeader !== undefined && originHeader.length > 0) {
    return isExactSameOrigin(originHeader, req, trustProxy);
  }
  return true;
}

/**
 * Strict Origin & Sec-Fetch-Site check for Cookie-authenticated WebSocket handshakes
 * to block cross-port loopback, protocol-downgrade, and cross-site WebSocket hijacking.
 */
export function isCookieWsOriginSafe(
  req: IncomingMessage,
  trustProxy: boolean,
): boolean {
  const secFetchSite =
    typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : undefined;
  if (secFetchSite !== undefined && secFetchSite !== 'same-origin') {
    return false;
  }
  const originHeader =
    typeof req.headers.origin === 'string' ? req.headers.origin.trim() : undefined;
  if (!originHeader) return true;
  return isExactSameOrigin(originHeader, req, trustProxy);
}

export function resolveDefaultWebUiDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../renderer/dist'),
    resolve(here, '../../electron/out/renderer'),
    resolve(here, '../renderer/dist'),
    resolve(process.cwd(), 'packages/renderer/dist'),
    resolve(process.cwd(), 'packages/electron/out/renderer'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) {
      return dir;
    }
  }
  return undefined;
}

export type ResolvedWebUiFile =
  | {
      kind: 'file';
      filePath: string;
      contentType: string;
      isHtml: boolean;
      isHashedAsset: boolean;
      size: number;
    }
  | { kind: 'forbidden'; reason: string }
  | { kind: 'not_found' }
  | { kind: 'not_built' };

export function isStaticAssetRequestPath(pathname: string): boolean {
  if (pathname.startsWith('/assets/')) return true;
  const lastSeg = pathname.split('/').filter(Boolean).pop() ?? '';
  return extname(lastSeg).length > 0;
}

export function resolveSafeWebUiFile(
  webUiDir: string | undefined,
  rawReqUrl: string | undefined,
  pathname: string,
): ResolvedWebUiFile {
  const rawPath = (rawReqUrl ?? '/').split('?')[0] ?? '/';
  if (RAW_URL_FORBIDDEN_RE.test(rawPath) || pathname.includes('\0') || pathname.includes('\\')) {
    return { kind: 'forbidden', reason: 'Illegal path sequence in URL.' };
  }

  const rawSegments = pathname.split('/').filter((s) => s.length > 0);
  const decodedSegments: string[] = [];
  for (const seg of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return { kind: 'forbidden', reason: 'Malformed URL percent-encoding.' };
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.startsWith('.') ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return { kind: 'forbidden', reason: 'Forbidden path segment or dotfile.' };
    }
    decodedSegments.push(decoded);
  }

  if (!webUiDir) {
    return { kind: 'not_built' };
  }

  let rootReal: string;
  try {
    rootReal = realpathSync(webUiDir);
    if (!statSync(rootReal).isDirectory()) {
      return { kind: 'not_built' };
    }
  } catch {
    return { kind: 'not_built' };
  }

  const rootPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;

  const resolveRegularInsideRoot = (candidate: string): string | undefined => {
    const normalized = resolve(candidate);
    if (normalized !== rootReal && !normalized.startsWith(rootPrefix)) {
      return undefined;
    }
    try {
      const lstat = lstatSync(normalized);
      const real = realpathSync(normalized);
      if (!real.startsWith(rootPrefix)) {
        return undefined;
      }
      const stat = lstat.isSymbolicLink() ? statSync(real) : lstat;
      if (!stat.isFile()) return undefined;
      return real;
    } catch {
      return undefined;
    }
  };

  // Serve index.html on root `/`
  if (decodedSegments.length === 0) {
    const indexPath = resolveRegularInsideRoot(join(rootReal, 'index.html'));
    if (!indexPath) return { kind: 'not_built' };
    const size = statSync(indexPath).size;
    return {
      kind: 'file',
      filePath: indexPath,
      contentType: MIME_BY_EXT['.html']!,
      isHtml: true,
      isHashedAsset: false,
      size,
    };
  }

  const targetCandidate = resolve(rootReal, ...decodedSegments);
  if (!targetCandidate.startsWith(rootPrefix)) {
    return { kind: 'forbidden', reason: 'Path escapes Web UI root.' };
  }

  // Never serve source map files remotely to avoid leaking internal source code paths/contents
  if (extname(decodedSegments[decodedSegments.length - 1]!).toLowerCase() === '.map') {
    return { kind: 'not_found' };
  }

  // Explicitly detect symlink escapes so they return 403 rather than falling back to SPA index.html
  try {
    const lstat = lstatSync(targetCandidate);
    const real = realpathSync(targetCandidate);
    if (!real.startsWith(rootPrefix)) {
      return { kind: 'forbidden', reason: 'Symlink target escapes Web UI root.' };
    }
    const stat = lstat.isSymbolicLink() ? statSync(real) : lstat;
    if (stat.isFile()) {
      const ext = extname(real).toLowerCase();
      const isHtml = ext === '.html';
      const isHashedAsset = decodedSegments[0] === 'assets';
      return {
        kind: 'file',
        filePath: real,
        contentType: MIME_BY_EXT[ext] ?? 'application/octet-stream',
        isHtml,
        isHashedAsset,
        size: stat.size,
      };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code && code !== 'ENOENT' && code !== 'ENOTDIR') {
      return { kind: 'forbidden', reason: 'Unreadable static asset path.' };
    }
  }

  // SPA fallback ONLY for extensionless non-/assets navigation paths
  const lastSeg = decodedSegments[decodedSegments.length - 1]!;
  if (decodedSegments[0] !== 'assets' && extname(lastSeg) === '') {
    const indexPath = resolveRegularInsideRoot(join(rootReal, 'index.html'));
    if (!indexPath) return { kind: 'not_built' };
    const size = statSync(indexPath).size;
    return {
      kind: 'file',
      filePath: indexPath,
      contentType: MIME_BY_EXT['.html']!,
      isHtml: true,
      isHashedAsset: false,
      size,
    };
  }

  return { kind: 'not_found' };
}

export const HOSTED_WEB_META_NAME = '24hours-hosted';
const HOSTED_WEB_META_TAG = `<meta name="${HOSTED_WEB_META_NAME}" content="1" />`;

/**
 * Injects a script-free `<meta name="24hours-hosted" content="1" />` marker into
 * daemon-served HTML `<head>` so the renderer reliably detects daemon-hosted mode
 * even behind standard-port loopback reverse proxies (`https://localhost`, `http://localhost`)
 * without adding any inline script or relaxing CSP.
 */
export function injectHostedWebMeta(html: string): string {
  if (/<meta\b[^>]*\bname\s*=\s*["']24hours-hosted["']/i.test(html)) {
    return html;
  }
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (match) => `${match}\n    ${HOSTED_WEB_META_TAG}`);
  }
  return `${HOSTED_WEB_META_TAG}\n${html}`;
}

/**
 * Computes exact `'sha256-...'` CSP hash tokens for every inline `<script>` tag
 * (without a `src=` attribute) inside a trusted built HTML document, allowing
 * pre-paint theme/font boot scripts to execute cleanly without degrading to `'unsafe-inline'`.
 */
export function computeInlineScriptCspHashes(html: string): string[] {
  const hashes: string[] = [];
  const seen = new Set<string>();
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptRe.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    if (body.length === 0) continue;
    const normalizedBody = body.replace(/\r\n?/g, '\n');
    const digest = createHash('sha256').update(normalizedBody, 'utf8').digest('base64');
    const token = `'sha256-${digest}'`;
    if (!seen.has(token)) {
      seen.add(token);
      hashes.push(token);
    }
  }
  return hashes;
}

export function buildWebSecurityHeaders(options: {
  isHtml: boolean;
  isHashedAsset?: boolean;
  loginNonce?: string;
  inlineScriptHashes?: readonly string[];
}): Record<string, string> {
  const scriptSrc =
    options.inlineScriptHashes && options.inlineScriptHashes.length > 0
      ? `script-src 'self' ${options.inlineScriptHashes.join(' ')}`
      : "script-src 'self'";
  const csp = options.loginNonce
    ? [
        "default-src 'none'",
        `script-src 'nonce-${options.loginNonce}'`,
        `style-src 'nonce-${options.loginNonce}'`,
        "connect-src 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
      ].join('; ')
    : [
        "default-src 'self'",
        scriptSrc,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self' ws: wss:",
        "object-src 'none'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'self'",
      ].join('; ');

  const cacheControl = options.isHtml
    ? 'no-store'
    : options.isHashedAsset
      ? 'private, max-age=31536000, immutable'
      : 'private, no-cache';

  return {
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': cacheControl,
  };
}

export function generateLoginNonce(): string {
  return randomBytes(16).toString('base64');
}

export function renderWebLoginHtml(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>24hours — Sign In</title>
  <style nonce="${nonce}">
    :root {
      color-scheme: dark light;
      --bg: #0b0d10;
      --card: #13161b;
      --border: #262b35;
      --text: #f3f5f8;
      --muted: #98a2b3;
      --accent: #3b82f6;
      --accent-hover: #2563eb;
      --danger: #f87171;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f7f9;
        --card: #ffffff;
        --border: #e4e7ec;
        --text: #101828;
        --muted: #667085;
      }
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    body {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    main {
      width: 100%;
      max-width: 380px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 24px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
    }
    h1 {
      margin: 0 0 6px;
      font-size: 18px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }
    p {
      margin: 0 0 18px;
      font-size: 13px;
      line-height: 1.5;
      color: var(--muted);
    }
    label {
      display: block;
      margin-bottom: 6px;
      font-size: 12px;
      font-weight: 500;
      color: var(--muted);
    }
    input {
      width: 100%;
      min-height: 44px;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-size: 14px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      outline: none;
    }
    input:focus {
      border-color: var(--accent);
    }
    button {
      margin-top: 14px;
      width: 100%;
      min-height: 44px;
      border: 0;
      border-radius: 8px;
      background: var(--accent);
      color: #ffffff;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { background: var(--accent-hover); }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .error {
      margin-top: 12px;
      min-height: 18px;
      font-size: 12px;
      color: var(--danger);
    }
  </style>
</head>
<body>
  <main>
    <h1>24hours</h1>
    <p id="subtitle">Sign in with your daemon auth token / 请使用 Daemon 鉴权令牌登录</p>
    <form id="login-form" autocomplete="off">
      <label for="token-input">Auth Token / 鉴权令牌</label>
      <input id="token-input" name="token" type="password" autocomplete="current-password" required autofocus placeholder="TWENTYFOUR_AUTH_TOKEN" />
      <button id="submit-btn" type="submit">Sign In / 登录</button>
      <div id="error-box" class="error" role="alert" aria-live="polite"></div>
    </form>
  </main>
  <script nonce="${nonce}">
    (function () {
      var form = document.getElementById('login-form');
      var input = document.getElementById('token-input');
      var btn = document.getElementById('submit-btn');
      var errBox = document.getElementById('error-box');
      if (!form || !input || !btn || !errBox) return;
      form.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var token = (input.value || '').trim();
        if (!token) return;
        btn.disabled = true;
        errBox.textContent = '';
        fetch('/api/auth/login', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: token })
        })
          .then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (data) {
              if (res.ok) {
                window.location.reload();
                return;
              }
              var msg = (data && data.error && data.error.message) || ('Sign in failed (' + res.status + ')');
              errBox.textContent = msg;
              btn.disabled = false;
              input.select();
            });
          })
          .catch(function () {
            errBox.textContent = 'Network error / 网络连接失败';
            btn.disabled = false;
          });
      });
    })();
  </script>
</body>
</html>`;
}
