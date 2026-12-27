import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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

function openPersistentWs(
  url: string,
  opts?: { protocols?: string | string[]; headers?: Record<string, string> },
): Promise<{
  ws: WebSocket;
  closed: Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolveOpen, rejectOpen) => {
    const ws = opts?.protocols
      ? new WebSocket(url, opts.protocols, { headers: opts.headers })
      : new WebSocket(url, { headers: opts?.headers });
    const closed = new Promise<{ code: number; reason: string }>((resolveClose) => {
      ws.once('close', (code, reasonBuf) => {
        resolveClose({ code, reason: reasonBuf.toString('utf8') });
      });
    });
    const onError = (err: Error) => {
      rejectOpen(err);
    };
    ws.once('error', onError);
    ws.once('open', () => {
      ws.off('error', onError);
      ws.on('error', () => {
        // ignore teardown errors
      });
      resolveOpen({ ws, closed });
    });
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
  it('negotiates compression only for authorized static bundles and keeps HEAD and identity representations consistent', async () => {
    const { webUiDir } = createFakeWebUiDir();
    const source = '/* Test 登录 and review assets */\n'.repeat(250);
    for (const file of ['app-1234.js', 'app-1234.css', 'font.woff2']) {
      writeFileSync(join(webUiDir, 'assets', file), source);
    }
    const daemon = await startDaemonServer({
      host: '127.0.0.1', port: 0, dbPath: ':memory:', dataDir: makeTempDir('24h-compression-'),
      webUiDir, enableWebUi: true, authToken: 'test-static', enablePatrolScheduler: false,
      enableAutoStartPanes: false, enableAdvisorWatchdog: false,
    });
    handles.push(daemon);
    const url = daemon.url + '/assets/app-1234.js';
    const headers = { Authorization: 'Bearer test-static', 'Accept-Encoding': 'gzip, br' };
    const denied = await fetch(url, { headers: { 'Accept-Encoding': 'br' } });
    expect(denied.status).toBe(401);
    expect(denied.headers.has('content-encoding')).toBe(false);
    await denied.text();

    for (const [accepted, encoding] of [
      ['gzip, br', 'br'], ['BR;q=0.3, GZip;q=1', 'gzip'], ['gzip;q=0, *;q=0.7', 'br'],
      ['br; q=0, gzip', 'gzip'], ['br;q=0.5, identity;q=1', null], ['identity', null],
      ['br;q=0, gzip;q=0', null], ['deflate', null], ['br;q=invalid, gzip;q=0.8', 'gzip'],
    ] as const) {
      const res = await fetch(url, { headers: { ...headers, 'Accept-Encoding': accepted } });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-encoding'), accepted).toBe(encoding);
      expect(res.headers.get('vary')).toBe('Accept-Encoding');
      expect(res.headers.get('cache-control')).toContain('private');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-length')).toBe(encoding ? null : String(Buffer.byteLength(source)));
      expect(await res.text()).toBe(source);
    }
    const head = await fetch(daemon.url + '/assets/app-1234.css', { method: 'HEAD', headers });
    expect(head.headers.get('content-encoding')).toBe('br');
    expect(head.headers.has('content-length')).toBe(false);
    expect(await head.text()).toBe('');
    const unsupported = await fetch(url, { headers: { ...headers, 'Accept-Encoding': '*;q=0' } });
    expect(unsupported.status).toBe(406);
    expect(unsupported.headers.get('cache-control')).toBe('no-store');
    for (const path of ['/', '/assets/font.woff2', API_ROUTES.AUTH_SESSION]) {
      const result = await fetch(daemon.url + path, { headers });
      expect(result.status).toBe(200);
      expect(result.headers.has('content-encoding')).toBe(false);
      if (path !== '/assets/font.woff2') expect(result.headers.get('cache-control')).toBe('no-store');
      await result.arrayBuffer();
    }
  });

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
    expect(loginHtml).toContain('method="post" action="/api/auth/login"');
    expect(loginHtml).toContain('type="password"');
    expect(loginHtml).toContain('aria-describedby="error-box"');
    expect(loginHtml).not.toContain(secret);
    const nonce = /script-src 'nonce-([^']+)'/.exec(loginCsp)?.[1];
    expect(loginHtml).toContain(`<script nonce="${nonce}">`);
    expect(loginHtml).toContain(`<style nonce="${nonce}">`);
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
        Origin: daemon.url.replace(/^http:/, 'https:'),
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
    const session = (await sessionAfter.json()) as AuthSessionResponse;
    expect(session).toEqual({
      authRequired: true,
      authenticated: true,
      webUiEnabled: true,
      draftScope: expect.stringMatching(/^[a-f0-9]{24}$/),
    });
    expect(cookiePair).not.toContain(session.draftScope);
    const again = await fetch(daemon.url + API_ROUTES.AUTH_SESSION, { headers: { Cookie: cookiePair } });
    expect(await again.json()).toEqual(session);
    const notACredential = await fetch(daemon.url + API_ROUTES.WORKSPACES, {
      headers: { Authorization: 'Bearer ' + session.draftScope },
    });
    expect(notACredential.status).toBe(401);

    const apiOk = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      headers: { Cookie: cookiePair },
    });
    expect(apiOk.status).toBe(200);

    const spaRoot = await fetch(`${daemon.url}/`, { headers: { Cookie: cookiePair } });
    expect(spaRoot.status).toBe(200);
    expect(spaRoot.headers.get('cache-control')).toBe('no-store');
    expect(spaRoot.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(spaRoot.headers.get('x-frame-options')).toBe('DENY');
    const html = await spaRoot.text();
    expect(html).toContain('24hours-spa-bundle');
    expect(html).toContain(`<meta name="24hours-draft-scope" content="${session.draftScope}" />`);
    expect(html).not.toContain(cookiePair.split('=')[1]);
    expect(html).not.toContain(secret);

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
        Origin: daemon.url.replace(/^http:/, 'https:'),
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

  it('disconnects active session-bound WS connections with 4001 and invalidates unused tickets on logout and session expiry', async () => {
    const dataDir = makeTempDir('24h-webui-revoke-');
    const { webUiDir } = createFakeWebUiDir();
    let nowMs = 1_700_000_000_000;
    const secret = 'revoke-session-secret-123';

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      authToken: secret,
      enableWebUi: true,
      webUiDir,
      sessionTtlMs: 60_000,
      wsTicketTtlMs: 30_000,
      authNow: () => nowMs,
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    const wsBase = daemon.url.replace(/^http/, 'ws') + API_ROUTES.WS;

    // Create two independent Cookie sessions (A and B)
    const loginA = await fetch(`${daemon.url}${API_ROUTES.AUTH_LOGIN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: daemon.url },
      body: JSON.stringify({ token: secret }),
    });
    expect(loginA.status).toBe(200);
    const cookieA = extractCookiePair(loginA.headers.get('set-cookie'));

    const loginB = await fetch(`${daemon.url}${API_ROUTES.AUTH_LOGIN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: daemon.url },
      body: JSON.stringify({ token: secret }),
    });
    expect(loginB.status).toBe(200);
    const cookieB = extractCookiePair(loginB.headers.get('set-cookie'));

    // Issue two WS tickets from Session A (one active, one unused) and one unused ticket from Session B
    const ticketA1 = (await (
      await fetch(`${daemon.url}${API_ROUTES.AUTH_WS_TICKET}`, {
        method: 'POST',
        headers: { Cookie: cookieA, Origin: daemon.url },
      })
    ).json()) as AuthWsTicketResponse;
    const ticketA2 = (await (
      await fetch(`${daemon.url}${API_ROUTES.AUTH_WS_TICKET}`, {
        method: 'POST',
        headers: { Cookie: cookieA, Origin: daemon.url },
      })
    ).json()) as AuthWsTicketResponse;
    const ticketB1 = (await (
      await fetch(`${daemon.url}${API_ROUTES.AUTH_WS_TICKET}`, {
        method: 'POST',
        headers: { Cookie: cookieB, Origin: daemon.url },
      })
    ).json()) as AuthWsTicketResponse;

    const wsCookieA = await openPersistentWs(wsBase, {
      headers: { Cookie: cookieA, Origin: daemon.url },
    });
    const wsTicketA = await openPersistentWs(wsBase, {
      protocols: [`${WS_TICKET_SUBPROTOCOL_PREFIX}${ticketA1.ticket}`],
    });
    const wsCookieB = await openPersistentWs(wsBase, {
      headers: { Cookie: cookieB, Origin: daemon.url },
    });
    const wsBearer = await openPersistentWs(wsBase, {
      headers: { Authorization: `Bearer ${secret}` },
    });

    try {
      // Logout Session A -> immediately closes BOTH Session A Cookie WS & Session A Ticket WS with 4001
      const logoutA = await fetch(`${daemon.url}${API_ROUTES.AUTH_LOGOUT}`, {
        method: 'POST',
        headers: { Cookie: cookieA, Origin: daemon.url },
      });
      expect(logoutA.status).toBe(200);

      const [closedCookieA, closedTicketA] = await Promise.all([
        wsCookieA.closed,
        wsTicketA.closed,
      ]);
      expect(closedCookieA.code).toBe(4001);
      expect(closedTicketA.code).toBe(4001);

      // Unused ticket bound to revoked Session A is also invalidated immediately
      await expect(
        openWs(wsBase, { protocols: [`${WS_TICKET_SUBPROTOCOL_PREFIX}${ticketA2.ticket}`] }),
      ).rejects.toThrow();

      // Session B and Bearer connections remain unaffected and live
      expect(wsCookieB.ws.readyState).toBe(WebSocket.OPEN);
      expect(wsBearer.ws.readyState).toBe(WebSocket.OPEN);

      // Advance time past Session B TTL -> unused ticketB1 is rejected AND active wsCookieB closes with 4001 on next message
      nowMs += 61_000;
      await expect(
        openWs(wsBase, { protocols: [`${WS_TICKET_SUBPROTOCOL_PREFIX}${ticketB1.ticket}`] }),
      ).rejects.toThrow();

      wsCookieB.ws.send(JSON.stringify({ type: 'ping', ts: 42 }));
      const closedCookieB = await wsCookieB.closed;
      expect(closedCookieB.code).toBe(4001);

      // Bearer-authenticated WS still responds to ping normally
      const bearerPong = new Promise<string>((resolveMsg) => {
        wsBearer.ws.once('message', (data) => resolveMsg(data.toString()));
      });
      wsBearer.ws.send(JSON.stringify({ type: 'ping', ts: 99 }));
      expect(JSON.parse(await bearerPong)).toEqual({ type: 'pong', ts: 99 });
    } finally {
      wsCookieA.ws.terminate();
      wsTicketA.ws.terminate();
      wsCookieB.ws.terminate();
      wsBearer.ws.terminate();
    }
  });

  it('supports reverse proxy to loopback with trustProxy=true (HTTPS Secure Cookie, :443 normalization, HTTP downgrade 403, Sec-Fetch-Site WS check) while keeping non-trustProxy DNS rebinding blocked', async () => {
    const dataDir = makeTempDir('24h-webui-proxy-');
    const { webUiDir } = createFakeWebUiDir();
    const secret = 'proxy-loopback-secret-456';

    const proxiedDaemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: ':memory:',
      authToken: secret,
      enableWebUi: true,
      trustProxy: true,
      webUiDir,
      enablePatrolScheduler: false,
    });
    handles.push(proxiedDaemon);

    const wsBase = proxiedDaemon.url.replace(/^http/, 'ws') + API_ROUTES.WS;

    // 1. HTTPS reverse proxy with X-Forwarded-Host: 24h.example.com:443 -> Origin: https://24h.example.com succeeds & sets Secure Cookie
    const proxyLogin = await fetch(`${proxiedDaemon.url}${API_ROUTES.AUTH_LOGIN}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://24h.example.com',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': '24h.example.com:443',
      },
      body: JSON.stringify({ token: secret }),
    });
    expect(proxyLogin.status).toBe(200);
    const setCookie = proxyLogin.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Secure');
    const cookiePair = extractCookiePair(setCookie);

    // 2. Explicit :443 Origin against host without :443 also normalizes & succeeds
    const explicitPortLogin = await fetch(`${proxiedDaemon.url}${API_ROUTES.AUTH_LOGIN}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://24h.example.com:443',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': '24h.example.com',
      },
      body: JSON.stringify({ token: secret }),
    });
    expect(explicitPortLogin.status).toBe(200);

    // 3. HTTP downgrade origin on HTTPS site MUST be rejected with 403
    const downgradeLogin = await fetch(`${proxiedDaemon.url}${API_ROUTES.AUTH_LOGIN}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://24h.example.com',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': '24h.example.com',
      },
      body: JSON.stringify({ token: secret }),
    });
    expect(downgradeLogin.status).toBe(403);

    // 4. Cookie-authenticated write succeeds with matching HTTPS proxy Origin and rejects HTTP downgrade
    const proxyWrite = await fetch(`${proxiedDaemon.url}${API_ROUTES.AUTH_WS_TICKET}`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        Origin: 'https://24h.example.com',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': '24h.example.com:443',
      },
    });
    expect(proxyWrite.status).toBe(200);

    const downgradeWrite = await fetch(`${proxiedDaemon.url}${API_ROUTES.AUTH_WS_TICKET}`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        Origin: 'http://24h.example.com',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': '24h.example.com',
      },
    });
    expect(downgradeWrite.status).toBe(403);

    // 5. Cookie-authenticated WS succeeds under matching HTTPS proxy headers + Sec-Fetch-Site: same-origin
    await expect(
      openWs(wsBase, {
        headers: {
          Cookie: cookiePair,
          Origin: 'https://24h.example.com',
          'Sec-Fetch-Site': 'same-origin',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': '24h.example.com:443',
        },
      }),
    ).resolves.toBeDefined();

    // 6. Cookie WS rejects HTTP downgrade origin and cross-site / cross-origin Sec-Fetch-Site
    await expect(
      openWs(wsBase, {
        headers: {
          Cookie: cookiePair,
          Origin: 'http://24h.example.com',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': '24h.example.com',
        },
      }),
    ).rejects.toThrow();

    await expect(
      openWs(wsBase, {
        headers: {
          Cookie: cookiePair,
          Origin: 'https://24h.example.com',
          'Sec-Fetch-Site': 'cross-site',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': '24h.example.com',
        },
      }),
    ).rejects.toThrow();

    await expect(
      openWs(wsBase, {
        headers: {
          Cookie: cookiePair,
          Origin: 'https://24h.example.com',
          'Sec-Fetch-Site': 'cross-origin',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': '24h.example.com',
        },
      }),
    ).rejects.toThrow();

    // 7. Standard-port loopback HTTPS reverse proxy (https://localhost) login, hosted HTML meta, and WS succeed
    const stdPortLoopbackLogin = await fetch(`${proxiedDaemon.url}${API_ROUTES.AUTH_LOGIN}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://localhost',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'localhost',
      },
      body: JSON.stringify({ token: secret }),
    });
    expect(stdPortLoopbackLogin.status).toBe(200);
    const loopbackCookie = extractCookiePair(stdPortLoopbackLogin.headers.get('set-cookie'));
    const stdPortHtmlRes = await fetch(`${proxiedDaemon.url}/`, {
      headers: {
        Cookie: loopbackCookie,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'localhost',
      },
    });
    expect(stdPortHtmlRes.status).toBe(200);
    expect(await stdPortHtmlRes.text()).toContain('<meta name="24hours-hosted" content="1" />');
    await expect(
      openWs(wsBase, {
        headers: {
          Cookie: loopbackCookie,
          Origin: 'https://localhost',
          'Sec-Fetch-Site': 'same-origin',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'localhost',
        },
      }),
    ).resolves.toBeDefined();

    // 8. Non-trustProxy loopback daemon MUST still block DNS rebinding (Host == Origin for non-loopback domain)
    const directDaemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('24h-webui-direct-'),
      dbPath: ':memory:',
      authToken: secret,
      enableWebUi: true,
      trustProxy: false,
      webUiDir,
      enablePatrolScheduler: false,
    });
    handles.push(directDaemon);

    const dnsRebindRes = await rawHttpGet(directDaemon.port, API_ROUTES.HEALTH, {
      Host: `evil.example.com:${directDaemon.port}`,
      Origin: `http://evil.example.com:${directDaemon.port}`,
    });
    expect(dnsRebindRes.statusCode).toBe(403);
  });

  it('emits exact sha256 CSP hash for real packages/renderer/index.html inline boot script without unsafe-inline and blocks .map source maps', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const realIndexHtmlPath = resolve(here, '../../renderer/index.html');
    const realHtml = readFileSync(realIndexHtmlPath, 'utf8');

    const webUiDir = makeTempDir('24h-webui-real-csp-');
    const assetsDir = join(webUiDir, 'assets');
    mkdirSync(assetsDir, { recursive: true });
    copyFileSync(realIndexHtmlPath, join(webUiDir, 'index.html'));
    writeFileSync(join(assetsDir, 'app-1234.js'), 'console.log("ok");\n', 'utf8');
    writeFileSync(
      join(assetsDir, 'app-1234.js.map'),
      JSON.stringify({ version: 3, sources: ['secret/internal.ts'], mappings: 'AAAA' }),
      'utf8',
    );

    const secret = 'real-csp-secret-789';
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-webui-real-csp-data-'),
      dbPath: ':memory:',
      authToken: secret,
      enableWebUi: true,
      webUiDir,
      enablePatrolScheduler: false,
    });
    handles.push(daemon);

    const authHeaders = { Authorization: `Bearer ${secret}` };
    const rootRes = await fetch(`${daemon.url}/`, { headers: authHeaders });
    expect(rootRes.status).toBe(200);
    const body = await rootRes.text();
    expect(body).toContain('24hours:theme');
    expect(body).toContain('<meta name="24hours-hosted" content="1" />');
    expect(Number(rootRes.headers.get('content-length'))).toBe(Buffer.byteLength(body, 'utf8'));

    const csp = rootRes.headers.get('content-security-policy') ?? '';
    const scriptSrcDirective = csp
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('script-src '));
    expect(scriptSrcDirective).toBeTruthy();
    expect(scriptSrcDirective).toContain("'self'");
    expect(scriptSrcDirective).not.toContain("'unsafe-inline'");

    // Compute exact W3C CSP SHA-256 hash of the real inline boot script in packages/renderer/index.html
    const inlineMatch = realHtml.match(/<script>([\s\S]*?)<\/script>/);
    expect(inlineMatch).toBeTruthy();
    const expectedHash = createHash('sha256')
      .update(inlineMatch![1]!.replace(/\r\n?/g, '\n'), 'utf8')
      .digest('base64');
    expect(scriptSrcDirective).toContain(`'sha256-${expectedHash}'`);

    // Regular JS asset serves 200, while .map source map MUST be blocked (404)
    const jsRes = await fetch(`${daemon.url}/assets/app-1234.js`, { headers: authHeaders });
    expect(jsRes.status).toBe(200);

    const mapRes = await fetch(`${daemon.url}/assets/app-1234.js.map`, { headers: authHeaders });
    expect(mapRes.status).toBe(404);
    expect(await mapRes.text()).not.toContain('secret/internal.ts');
  });
});
