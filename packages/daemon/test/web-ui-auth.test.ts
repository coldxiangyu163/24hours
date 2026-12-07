import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  API_ROUTES,
  SESSION_COOKIE_NAME,
  WEB_UI_AUTH_REQUIRED_ERROR_CODE,
  WEB_UI_DISABLED_ERROR_CODE,
  WS_TICKET_SUBPROTOCOL_PREFIX,
  type AuthSessionResponse,
  type AuthWsTicketResponse,
} from '@24hours/shared';
import { startDaemonServer, type DaemonServerHandle } from '../src/index.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeWebUiDir(): { webUiDir: string; outsideSecretFile: string } {
  const parentDir = makeTempDir('24h-webui-root-');
  const webUiDir = join(parentDir, 'dist');
  const assetsDir = join(webUiDir, 'assets');
  mkdirSync(assetsDir, { recursive: true });

  writeFileSync(
    join(webUiDir, 'index.html'),
    '<!doctype html><html><head><script src="/assets/app-1234.js"></script></head><body><div id="root">24hours-spa-bundle</div></body></html>',
    'utf8',
  );
  writeFileSync(
    join(assetsDir, 'app-1234.js'),
    'console.log("24hours-renderer-asset-loaded");\n',
    'utf8',
  );
  writeFileSync(join(webUiDir, '.env'), 'SECRET_DOTFILE=do-not-serve\n', 'utf8');
  writeFileSync(join(assetsDir, '.hidden.js'), 'console.log("hidden");\n', 'utf8');

  const outsideSecretFile = join(parentDir, 'outside-secret.txt');
  writeFileSync(outsideSecretFile, 'TOP_SECRET_OUTSIDE_ROOT\n', 'utf8');
  symlinkSync(outsideSecretFile, join(webUiDir, 'escape-link.txt'));
  symlinkSync(outsideSecretFile, join(webUiDir, 'escape-noext'));

  return { webUiDir, outsideSecretFile };
}

/**
 * Low-level HTTP GET helper that preserves raw request paths verbatim (including `/../` and `%2e%2e`),
 * because `fetch()` normalizes dot-segments client-side before sending the request line.
 */
function rawHttpGet(
  port: number,
  rawPath: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: rawPath,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function extractCookiePair(setCookieHeader: string | null): string {
  expect(setCookieHeader).toBeTruthy();
  return setCookieHeader!.split(';')[0]!.trim();
}

function openWs(
  url: string,
  opts?: { protocols?: string | string[]; headers?: Record<string, string> },
): Promise<{ protocol: string }> {
  return new Promise((resolve, reject) => {
    const ws = opts?.protocols
      ? new WebSocket(url, opts.protocols, { headers: opts.headers })
      : new WebSocket(url, { headers: opts?.headers });
    ws.once('open', () => {
      const protocol = ws.protocol;
      ws.close();
      resolve({ protocol });
    });
    ws.once('error', reject);
  });
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Opt-in authenticated remote Web UI hosting, opaque sessions, WS tickets & security headers', () => {
  it('keeps Web UI disabled by default (404 WEB_UI_DISABLED) and fails closed on non-loopback opt-in without authToken', async () => {
    const dataDir = makeTempDir('24h-webui-default-');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
    });
    handles.push(daemon);
    expect(daemon.webUiEnabled).toBe(false);

    const rootRes = await fetch(`${daemon.url}/`);
    expect(rootRes.status).toBe(404);
    expect((await rootRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: WEB_UI_DISABLED_ERROR_CODE },
    });

    // Non-loopback + enableWebUi: true WITHOUT authToken MUST refuse to start (fail-closed)
    await expect(
      startDaemonServer({
        host: '0.0.0.0',
        port: 0,
        dataDir: makeTempDir('24h-webui-failclosed-'),
        dbPath: ':memory:',
        enableWebUi: true,
        enablePatrolScheduler: false,
      }),
    ).rejects.toMatchObject({
      code: WEB_UI_AUTH_REQUIRED_ERROR_CODE,
    });

    // Also via env TWENTYFOUR_ENABLE_WEB_UI=1 without TWENTYFOUR_AUTH_TOKEN
    const prevEnable = process.env.TWENTYFOUR_ENABLE_WEB_UI;
    const prevToken = process.env.TWENTYFOUR_AUTH_TOKEN;
    process.env.TWENTYFOUR_ENABLE_WEB_UI = '1';
    delete process.env.TWENTYFOUR_AUTH_TOKEN;
    try {
      await expect(
        startDaemonServer({
          host: '0.0.0.0',
          port: 0,
          dataDir: makeTempDir('24h-webui-failclosed-env-'),
          dbPath: ':memory:',
          enablePatrolScheduler: false,
        }),
      ).rejects.toMatchObject({
        code: WEB_UI_AUTH_REQUIRED_ERROR_CODE,
      });
    } finally {
      if (prevEnable === undefined) delete process.env.TWENTYFOUR_ENABLE_WEB_UI;
      else process.env.TWENTYFOUR_ENABLE_WEB_UI = prevEnable;
      if (prevToken === undefined) delete process.env.TWENTYFOUR_AUTH_TOKEN;
      else process.env.TWENTYFOUR_AUTH_TOKEN = prevToken;
    }
  });

  it('enforces login page isolation, rate limiting, opaque HttpOnly SameSite=Strict cookie, Secure on trusted HTTPS proxy, logout revocation, and CSP/security headers', async () => {
    const dataDir = makeTempDir('24h-webui-auth-');
    const { webUiDir } = createFakeWebUiDir();
    let nowMs = 1_700_000_000_000;
    const secret = 'super-strong-daemon-token-9999';

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      authToken: secret,
      enableWebUi: true,
      webUiDir,
      trustProxy: true,
      loginRateLimitMaxFailures: 3,
      loginRateLimitWindowMs: 60_000,
      authNow: () => nowMs,
      enablePatrolScheduler: false,
    });
    handles.push(daemon);
    expect(daemon.webUiEnabled).toBe(true);

    // 1. Session probe unauthenticated (zero token leak, Cache-Control: no-store)
    const sessionBefore = await fetch(`${daemon.url}${API_ROUTES.AUTH_SESSION}`);
    expect(sessionBefore.status).toBe(200);
    expect(sessionBefore.headers.get('cache-control')).toBe('no-store');
    expect((await sessionBefore.json()) as AuthSessionResponse).toEqual({
      authRequired: true,
      authenticated: false,
      webUiEnabled: true,
    });

    // 2. Unauthenticated GET / serves self-contained login HTML without leaking renderer JS assets
    const loginPageRes = await fetch(`${daemon.url}/`);
    expect(loginPageRes.status).toBe(200);
    expect(loginPageRes.headers.get('content-type')).toContain('text/html');
    expect(loginPageRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(loginPageRes.headers.get('x-frame-options')).toBe('DENY');
    expect(loginPageRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(loginPageRes.headers.get('cache-control')).toBe('no-store');
    const loginCsp = loginPageRes.headers.get('content-security-policy') ?? '';
    expect(loginCsp).toContain("frame-ancestors 'none'");
    expect(loginCsp).toContain("script-src 'nonce-");
    expect(loginCsp).not.toContain("'unsafe-inline'");
    const loginHtml = await loginPageRes.text();
    expect(loginHtml).toContain('/api/auth/login');
    expect(loginHtml).not.toContain('24hours-spa-bundle');
    expect(loginHtml).not.toContain('/assets/app-1234.js');

    // 3. Unauthenticated static asset request is blocked with 401
    const unauthAssetRes = await fetch(`${daemon.url}/assets/app-1234.js`);
    expect(unauthAssetRes.status).toBe(401);
    expect(await unauthAssetRes.text()).not.toContain('24hours-renderer-asset-loaded');

    // 4. Cross-origin login attempt rejected (403)
    const evilOriginLogin = await fetch(`${daemon.url}${API_ROUTES.AUTH_LOGIN}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ token: secret }),
    });
    expect(evilOriginLogin.status).toBe(403);

    const crossSiteLogin = await fetch(`${daemon.url}${API_ROUTES.AUTH_LOGIN}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: daemon.url,
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ token: secret }),
    });
    expect(crossSiteLogin.status).toBe(403);

    // 5. Login brute-force rate limit (3 failures -> 4th attempt 429 RATE_LIMITED with Retry-After)
    for (let i = 0; i < 3; i += 1) {
      const bad = await fetch(`${daemon.url}${API_ROUTES.AUTH_LOGIN}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: daemon.url },
        body: JSON.stringify({ token: `wrong-token-${i}` }),
      });
      expect(bad.status).toBe(401);
    }
    const limited = await fetch(`${daemon.url}${API_ROUTES.AUTH_LOGIN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: daemon.url },
      body: JSON.stringify({ token: secret }),
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);

    // Advance clock past rate-limit window -> valid login succeeds & sets opaque cookie
    nowMs += 61_000;
    const loginOk = await fetch(`${daemon.url}${API_ROUTES.AUTH_LOGIN}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: daemon.url,
        'X-Forwarded-Proto': 'https',
      },
      body: JSON.stringify({ token: secret }),
    });
    expect(loginOk.status).toBe(200);
    expect(loginOk.headers.get('cache-control')).toBe('no-store');
    const setCookie = loginOk.headers.get('set-cookie');
    expect(setCookie).toBeTruthy();
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Secure');
    expect(setCookie).not.toContain(secret);

    const cookiePair = extractCookiePair(setCookie);

    // 6. Authenticated with Cookie: session, API, SPA HTML, SPA fallback, hashed asset, and 404 for missing file ext
    const sessionAfter = await fetch(`${daemon.url}${API_ROUTES.AUTH_SESSION}`, {
      headers: { Cookie: cookiePair },
    });
    expect((await sessionAfter.json()) as AuthSessionResponse).toEqual({
      authRequired: true,
      authenticated: true,
      webUiEnabled: true,
    });

    const apiOk = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      headers: { Cookie: cookiePair },
    });
    expect(apiOk.status).toBe(200);

    const spaRoot = await fetch(`${daemon.url}/`, { headers: { Cookie: cookiePair } });
    expect(spaRoot.status).toBe(200);
    expect(spaRoot.headers.get('cache-control')).toBe('no-store');
    expect(spaRoot.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(spaRoot.headers.get('x-frame-options')).toBe('DENY');
    expect(await spaRoot.text()).toContain('24hours-spa-bundle');

    const spaSubRoute = await fetch(`${daemon.url}/workspaces/ws-1/board`, {
      headers: { Cookie: cookiePair },
    });
    expect(spaSubRoute.status).toBe(200);
    expect(await spaSubRoute.text()).toContain('24hours-spa-bundle');

    const assetOk = await fetch(`${daemon.url}/assets/app-1234.js`, {
      headers: { Cookie: cookiePair },
    });
    expect(assetOk.status).toBe(200);
    expect(assetOk.headers.get('content-type')).toContain('application/javascript');
    expect(assetOk.headers.get('cache-control')).toContain('private');
    expect(await assetOk.text()).toContain('24hours-renderer-asset-loaded');

    const missingAsset = await fetch(`${daemon.url}/assets/nonexistent.js`, {
      headers: { Cookie: cookiePair },
    });
    expect(missingAsset.status).toBe(404);

    // 7. Logout revokes session server-side & clears cookie
    const logoutRes = await fetch(`${daemon.url}${API_ROUTES.AUTH_LOGOUT}`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        Origin: daemon.url,
        'X-Forwarded-Proto': 'https',
      },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');

    const afterLogoutApi = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      headers: { Cookie: cookiePair },
    });
    expect(afterLogoutApi.status).toBe(401);

    const afterLogoutRoot = await fetch(`${daemon.url}/`, {
      headers: { Cookie: cookiePair },
    });
    expect(await afterLogoutRoot.text()).toContain('/api/auth/login');
  });

  it('rejects ?token= query auth everywhere, enforces Cookie-write CSRF checks, and enforces single-use expiring WS tickets via Sec-WebSocket-Protocol', async () => {
    const dataDir = makeTempDir('24h-webui-ws-');
    const { webUiDir } = createFakeWebUiDir();
    let nowMs = 1_700_000_000_000;
    const secret = 'ws-ticket-secret-12345';

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      authToken: secret,
      enableWebUi: true,
      webUiDir,
      wsTicketTtlMs: 30_000,
      authNow: () => nowMs,
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    // 1. Legacy ?token= query auth MUST be rejected on both REST and WS
    const queryApiRes = await fetch(
      `${daemon.url}${API_ROUTES.WORKSPACES}?token=${encodeURIComponent(secret)}`,
    );
    expect(queryApiRes.status).toBe(401);

    const wsBase = daemon.url.replace(/^http/, 'ws') + API_ROUTES.WS;
    await expect(
      openWs(`${wsBase}?token=${encodeURIComponent(secret)}`),
    ).rejects.toThrow();

    // 2. Obtain opaque session cookie
    const loginRes = await fetch(`${daemon.url}${API_ROUTES.AUTH_LOGIN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: daemon.url },
      body: JSON.stringify({ token: secret }),
    });
    expect(loginRes.status).toBe(200);
    const cookiePair = extractCookiePair(loginRes.headers.get('set-cookie'));

    // 3. Cookie-authenticated write CSRF enforcement (missing Origin/Sec-Fetch-Site, cross-port loopback, cross-site)
    const noOriginWrite = await fetch(`${daemon.url}${API_ROUTES.AUTH_WS_TICKET}`, {
      method: 'POST',
      headers: { Cookie: cookiePair },
    });
    expect(noOriginWrite.status).toBe(403);
    expect((await noOriginWrite.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'CSRF_FORBIDDEN' },
    });

    const crossPortWrite = await fetch(`${daemon.url}${API_ROUTES.AUTH_WS_TICKET}`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: 'http://127.0.0.1:9999' },
    });
    expect(crossPortWrite.status).toBe(403);
    expect((await crossPortWrite.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'CSRF_FORBIDDEN' },
    });

    const crossSiteWrite = await fetch(`${daemon.url}${API_ROUTES.AUTH_WS_TICKET}`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        Origin: daemon.url,
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    expect(crossSiteWrite.status).toBe(403);

    // Same-origin Cookie write succeeds
    const cookieTicketRes = await fetch(`${daemon.url}${API_ROUTES.AUTH_WS_TICKET}`, {
      method: 'POST',
      headers: { Cookie: cookiePair, Origin: daemon.url },
    });
    expect(cookieTicketRes.status).toBe(200);
    expect(cookieTicketRes.headers.get('cache-control')).toBe('no-store');
    const cookieTicket = (await cookieTicketRes.json()) as AuthWsTicketResponse;
    expect(cookieTicket.ticket.length).toBeGreaterThanOrEqual(32);

    // 4. WS with Cookie succeeds on same-origin and rejects cross-port loopback CSWSH
    await expect(
      openWs(wsBase, { headers: { Cookie: cookiePair, Origin: daemon.url } }),
    ).resolves.toBeDefined();

    await expect(
      openWs(wsBase, { headers: { Cookie: cookiePair, Origin: 'http://127.0.0.1:9999' } }),
    ).rejects.toThrow();

    // 5. WS with Authorization: Bearer succeeds
    await expect(
      openWs(wsBase, { headers: { Authorization: `Bearer ${secret}` } }),
    ).resolves.toBeDefined();

    // 6. WS with one-time ticket via Sec-WebSocket-Protocol succeeds once, echoes protocol, and rejects replay!
    const proto = `${WS_TICKET_SUBPROTOCOL_PREFIX}${cookieTicket.ticket}`;
    const connected = await openWs(wsBase, { protocols: [proto] });
    expect(connected.protocol).toBe(proto);

    // Replay of the same ticket MUST fail (401)
    await expect(openWs(wsBase, { protocols: [proto] })).rejects.toThrow();

    // 7. Bearer-issued WS ticket expires after TTL (30s)
    const bearerTicketRes = await fetch(`${daemon.url}${API_ROUTES.AUTH_WS_TICKET}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(bearerTicketRes.status).toBe(200);
    const expiring = (await bearerTicketRes.json()) as AuthWsTicketResponse;
    nowMs += 31_000;
    await expect(
      openWs(wsBase, { protocols: [`${WS_TICKET_SUBPROTOCOL_PREFIX}${expiring.ticket}`] }),
    ).rejects.toThrow();
  });

  it('blocks path traversal (.., %2e%2e, backslashes, NUL), dotfiles, and symlink escapes outside webUiDir', async () => {
    const dataDir = makeTempDir('24h-webui-paths-');
    const { webUiDir } = createFakeWebUiDir();
    const secret = 'path-guard-token';

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      authToken: secret,
      enableWebUi: true,
      webUiDir,
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    const authHeaders = { Authorization: `Bearer ${secret}` };
    const forbiddenPaths = [
      '/../outside-secret.txt',
      '/%2e%2e/outside-secret.txt',
      '/assets/%2e%2e/%2e%2e/outside-secret.txt',
      '/assets/app%5c1234.js',
      '/assets/app%00.js',
      '/.env',
      '/assets/.hidden.js',
      '/escape-link.txt',
      '/escape-noext',
    ];

    for (const badPath of forbiddenPaths) {
      const res = await rawHttpGet(daemon.port, badPath, authHeaders);
      expect(res.statusCode, `expected 403 for ${badPath}`).toBe(403);
      expect(res.body).not.toContain('TOP_SECRET_OUTSIDE_ROOT');
      expect(res.body).not.toContain('SECRET_DOTFILE');
    }
  });
});
