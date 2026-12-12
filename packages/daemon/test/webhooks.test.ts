import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  Alert,
  ListWebhooksResponse,
  TestWebhookResponse,
  WebhookResponse,
  WebhookTarget,
  WebhookTemplate,
} from '@24hours/shared';
import { LATEST_SCHEMA_VERSION, openDaemonDatabase } from '../src/db.js';
import { startDaemonServer, type DaemonServerHandle } from '../src/server.js';
import {
  computeFeishuSignature,
  computeWebhookSignature,
  redactWebhookError,
  type ResolvedDnsAddress,
} from '../src/webhookNotifier.js';

interface CapturedWebhookRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  json: Record<string, unknown>;
}

interface MockReceiver {
  server: Server;
  baseUrl: string;
  port: number;
  requests: CapturedWebhookRequest[];
  setHandler(
    fn: (
      req: IncomingMessage,
      res: ServerResponse,
      captured: CapturedWebhookRequest,
    ) => void | Promise<void>,
  ): void;
  close(): Promise<void>;
}

async function startMockReceiver(): Promise<MockReceiver> {
  const requests: CapturedWebhookRequest[] = [];
  let customHandler:
    | ((
        req: IncomingMessage,
        res: ServerResponse,
        captured: CapturedWebhookRequest,
      ) => void | Promise<void>)
    | null = null;

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      // keep empty object
    }
    const captured: CapturedWebhookRequest = {
      method: req.method ?? 'POST',
      url: req.url ?? '/',
      headers: req.headers,
      rawBody,
      json,
    };
    requests.push(captured);

    if (customHandler) {
      await customHandler(req, res, captured);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind local mock webhook receiver');
  }

  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    requests,
    setHandler(fn) {
      customHandler = fn;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

describe('Outbound Webhook Alert Notifications (Task #108)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function createIsolatedEnv(opts: {
    webhookTimeoutMs?: number;
    webhookDedupWindowMs?: number;
    webhookNow?: () => number;
    webhookDnsLookup?: (hostname: string) => Promise<ResolvedDnsAddress[]>;
    webhookMaxConcurrentDeliveries?: number;
    webhookMaxQueuedDeliveries?: number;
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), '24h-webhooks-'));
    const repoPath = join(dir, 'repo');
    mkdirSync(repoPath, { recursive: true });

    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir: join(dir, 'data'),
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
      ...opts,
    });

    let daemonStopped = false;
    const origStop = daemon.stop.bind(daemon);
    daemon.stop = async () => {
      if (daemonStopped) return;
      daemonStopped = true;
      await origStop();
    };

    cleanups.push(async () => {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    return { dir, repoPath, daemon };
  }

  async function apiJson<T>(
    daemon: DaemonServerHandle,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`${daemon.url}${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  it('migrates SQLite v16 -> v17 cleanly with webhook_targets table and cascades workspace deletion', () => {
    const dir = mkdtempSync(join(tmpdir(), '24h-wh-migrate-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'daemon.sqlite');

    // Seed a v16 database (without webhook_targets)
    const initial = openDaemonDatabase(dbPath);
    initial.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec('DROP TABLE IF EXISTS webhook_targets;');
    raw.exec('DELETE FROM schema_migrations WHERE version >= 17;');
    raw.exec("UPDATE meta SET value = '16' WHERE key = 'schema_version';");
    raw.close();

    // Reopen -> migrates cleanly to v17
    const migrated = openDaemonDatabase(dbPath);
    expect(migrated.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(17);
    const table = migrated.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'webhook_targets'")
      .get() as { name?: string } | undefined;
    expect(table?.name).toBe('webhook_targets');
    migrated.close();
  });

  it('enforces CRUD, write-only secret redaction, secret keep/clear, validation, and workspace cascade', async () => {
    const { daemon, repoPath } = await createIsolatedEnv();
    const ws = daemon.store.createWorkspace({ name: 'Alpha', repoPath });

    // Create webhook with secret -> response exposes hasSecret: true and NEVER plaintext secret
    const createdRes = await apiJson<WebhookResponse>(daemon, 'POST', '/api/webhooks', {
      name: 'Ops Slack',
      url: 'https://hooks.slack.com/services/T000/B000/XXXX',
      template: 'slack',
      alertKinds: ['verify_failed', 'merge_ready'],
      workspaceId: ws.id,
      secret: 'top-secret-hmac-key',
    });
    expect(createdRes.status).toBe(201);
    expect(createdRes.data.webhook.hasSecret).toBe(true);
    expect('secret' in createdRes.data.webhook).toBe(false);
    expect(JSON.stringify(createdRes.data)).not.toContain('top-secret-hmac-key');

    const webhookId = createdRes.data.webhook.id;

    // GET list & detail never expose plaintext secret
    const listRes = await apiJson<ListWebhooksResponse>(daemon, 'GET', '/api/webhooks');
    expect(listRes.status).toBe(200);
    expect(listRes.data.webhooks).toHaveLength(1);
    expect(listRes.data.webhooks[0]?.hasSecret).toBe(true);
    expect(JSON.stringify(listRes.data)).not.toContain('top-secret-hmac-key');

    const detailRes = await apiJson<WebhookResponse>(daemon, 'GET', `/api/webhooks/${webhookId}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.data.webhook.hasSecret).toBe(true);
    expect(JSON.stringify(detailRes.data)).not.toContain('top-secret-hmac-key');

    // PATCH omitting secret preserves stored secret
    const patchRename = await apiJson<WebhookResponse>(daemon, 'PATCH', `/api/webhooks/${webhookId}`, {
      name: 'Ops Slack Renamed',
    });
    expect(patchRename.status).toBe(200);
    expect(patchRename.data.webhook.name).toBe('Ops Slack Renamed');
    expect(patchRename.data.webhook.hasSecret).toBe(true);
    expect(daemon.store.getWebhookTargetWithSecret(webhookId)?.secret).toBe('top-secret-hmac-key');

    // PATCH with secret: null clears secret
    const patchClear = await apiJson<WebhookResponse>(daemon, 'PATCH', `/api/webhooks/${webhookId}`, {
      secret: null,
    });
    expect(patchClear.status).toBe(200);
    expect(patchClear.data.webhook.hasSecret).toBe(false);
    expect(daemon.store.getWebhookTargetWithSecret(webhookId)?.secret).toBeUndefined();

    // PATCH switching to telegram without chatId returns 400
    const badTelegram = await apiJson<{ error: { code: string } }>(
      daemon,
      'PATCH',
      `/api/webhooks/${webhookId}`,
      { template: 'telegram' },
    );
    expect(badTelegram.status).toBe(400);

    // Deleting scoped workspace cascades deletion of workspace-scoped webhook (never silently turns global!)
    daemon.store.deleteWorkspace(ws.id);
    expect(daemon.store.getWebhookTarget(webhookId)).toBeUndefined();
  });

  it('delivers all 5 templates with valid HMAC-SHA256 & Feishu signatures to local mock server', async () => {
    const receiver = await startMockReceiver();
    cleanups.push(() => receiver.close());
    const { daemon, repoPath } = await createIsolatedEnv();
    const ws = daemon.store.createWorkspace({ name: 'SignRepo', repoPath });

    const templates: Array<{
      template: WebhookTemplate;
      secret?: string;
      chatId?: string;
      path: string;
    }> = [
      { template: 'generic', secret: 'sec-generic', path: '/generic' },
      { template: 'slack', secret: 'sec-slack', path: '/slack' },
      { template: 'discord', path: '/discord' },
      { template: 'feishu', secret: 'sec-feishu', path: '/feishu' },
      { template: 'telegram', chatId: '-10099887766', path: '/bot987654:FAKE_TOKEN_XYZ/sendMessage' },
    ];

    const createdIds: Record<WebhookTemplate, string> = {} as Record<WebhookTemplate, string>;
    for (const item of templates) {
      const res = await apiJson<WebhookResponse>(daemon, 'POST', '/api/webhooks', {
        name: `Target-${item.template}`,
        url: `${receiver.baseUrl}${item.path}`,
        template: item.template,
        workspaceId: ws.id,
        allowPrivateHost: true,
        ...(item.secret ? { secret: item.secret } : {}),
        ...(item.chatId ? { chatId: item.chatId } : {}),
      });
      expect(res.status).toBe(201);
      createdIds[item.template] = res.data.webhook.id;
    }

    // Trigger each via POST /api/webhooks/:id/test
    for (const item of templates) {
      const testRes = await apiJson<TestWebhookResponse>(
        daemon,
        'POST',
        `/api/webhooks/${createdIds[item.template]}/test`,
        {},
      );
      expect(testRes.status).toBe(200);
      expect(testRes.data.ok).toBe(true);
      expect(testRes.data.statusCode).toBe(200);
      expect(testRes.data.latencyMs).toBeGreaterThanOrEqual(0);
      expect(testRes.data.webhook?.lastStatus).toBe(200);
      expect(testRes.data.webhook?.lastDeliveredAt).toBeTruthy();
      expect(testRes.data.webhook?.lastError).toBeUndefined();
    }

    expect(receiver.requests).toHaveLength(5);

    // 1. Generic JSON + HMAC header verification
    const genericReq = receiver.requests.find((r) => r.url === '/generic')!;
    expect(genericReq.json.event).toBe('webhook.test');
    expect(genericReq.json.test).toBe(true);
    expect((genericReq.json.workspace as { name?: string }).name).toBe('SignRepo');
    const genericTs = String(genericReq.headers['x-24hours-timestamp']);
    expect(genericReq.headers['x-24hours-signature-256']).toBe(
      computeWebhookSignature('sec-generic', genericTs, genericReq.rawBody),
    );

    // 2. Slack blocks + text + HMAC header
    const slackReq = receiver.requests.find((r) => r.url === '/slack')!;
    expect(typeof slackReq.json.text).toBe('string');
    expect(Array.isArray(slackReq.json.blocks)).toBe(true);
    const slackTs = String(slackReq.headers['x-24hours-timestamp']);
    expect(slackReq.headers['x-24hours-signature-256']).toBe(
      computeWebhookSignature('sec-slack', slackTs, slackReq.rawBody),
    );

    // 3. Discord content + embeds (no secret -> no signature header)
    const discordReq = receiver.requests.find((r) => r.url === '/discord')!;
    expect(typeof discordReq.json.content).toBe('string');
    expect(Array.isArray(discordReq.json.embeds)).toBe(true);
    expect(discordReq.headers['x-24hours-signature-256']).toBeUndefined();

    // 4. Feishu payload + official timestamp/sign AND standard HMAC headers
    const feishuReq = receiver.requests.find((r) => r.url === '/feishu')!;
    expect(feishuReq.json.msg_type).toBe('text');
    expect(typeof (feishuReq.json.content as { text?: string }).text).toBe('string');
    const feishuTs = String(feishuReq.json.timestamp);
    expect(feishuReq.json.sign).toBe(computeFeishuSignature('sec-feishu', feishuTs));
    expect(feishuReq.headers['x-24hours-timestamp']).toBe(feishuTs);
    expect(feishuReq.headers['x-24hours-signature-256']).toBe(
      computeWebhookSignature('sec-feishu', feishuTs, feishuReq.rawBody),
    );

    // 5. Telegram sendMessage payload
    const telegramReq = receiver.requests.find((r) => r.url.includes('/sendMessage'))!;
    expect(telegramReq.json.chat_id).toBe('-10099887766');
    expect(typeof telegramReq.json.text).toBe('string');
  });

  it('triggers async fire-and-forget delivery from real daemon alert broadcasts with workspace/kind filters and dedup', async () => {
    const receiver = await startMockReceiver();
    cleanups.push(() => receiver.close());

    let fakeNow = 1_700_000_000_000;
    const { daemon, repoPath } = await createIsolatedEnv({
      webhookDedupWindowMs: 10_000,
      webhookNow: () => fakeNow,
    });
    const wsA = daemon.store.createWorkspace({ name: 'RepoA', repoPath });
    const wsB = daemon.store.createWorkspace({ name: 'RepoB', repoPath });

    // Target 1: scoped to wsA, only patrol_triggered
    const whPatrol = daemon.store.createWebhookTarget({
      name: 'Patrol Hook',
      url: `${receiver.baseUrl}/patrol`,
      template: 'generic',
      workspaceId: wsA.id,
      alertKinds: ['patrol_triggered'],
      allowPrivateHost: true,
    });

    // Target 2: scoped to wsB (should NOT receive wsA alerts)
    daemon.store.createWebhookTarget({
      name: 'RepoB Hook',
      url: `${receiver.baseUrl}/repob`,
      template: 'generic',
      workspaceId: wsB.id,
      alertKinds: ['patrol_triggered'],
      allowPrivateHost: true,
    });

    // Target 3: global disabled (should NOT receive alerts)
    daemon.store.createWebhookTarget({
      name: 'Disabled Hook',
      url: `${receiver.baseUrl}/disabled`,
      template: 'generic',
      enabled: false,
      allowPrivateHost: true,
    });

    // Trigger a real patrol alert in wsA via PatrolEngine -> broadcastAlert -> webhookNotifier
    const patrol = daemon.store.createPatrol(wsA.id, {
      name: 'Failing Check',
      kind: 'command',
      command: 'echo "alert-payload" && exit 1',
      intervalSeconds: 60,
      createTaskOnTrigger: false,
      wakePaneOnTrigger: false,
    });
    await daemon.patrolEngine.runPatrol(wsA.id, patrol.id);
    await daemon.webhookNotifier.flush();

    expect(receiver.requests).toHaveLength(1);
    expect(receiver.requests[0]!.url).toBe('/patrol');
    expect((receiver.requests[0]!.json.alert as Alert).kind).toBe('patrol_triggered');
    expect((receiver.requests[0]!.json.event as string)).toBe('alert.created');

    // Duplicate alert.id & burst within dedupWindowMs are suppressed
    const emittedAlert = daemon.store.listAlerts(wsA.id)[0]!;
    daemon.webhookNotifier.notifyAlert(wsA.id, emittedAlert);
    daemon.webhookNotifier.notifyAlert(wsA.id, {
      ...emittedAlert,
      id: 'alt_burst_dup_1',
    });
    await daemon.webhookNotifier.flush();
    expect(receiver.requests).toHaveLength(1);

    // Non-matching alertKind is filtered out
    daemon.webhookNotifier.notifyAlert(wsA.id, {
      ...emittedAlert,
      id: 'alt_other_kind',
      kind: 'merge_ready',
      fingerprint: 'fp_other_kind',
    });
    await daemon.webhookNotifier.flush();
    expect(receiver.requests).toHaveLength(1);

    // Advance clock past dedupWindowMs -> new alert with same fingerprint delivers cleanly
    fakeNow += 15_000;
    daemon.webhookNotifier.notifyAlert(wsA.id, {
      ...emittedAlert,
      id: 'alt_after_window',
    });
    await daemon.webhookNotifier.flush();
    expect(receiver.requests).toHaveLength(2);
    expect(daemon.store.getWebhookTarget(whPatrol.id)?.lastStatus).toBe(200);
  });

  it('isolates HTTP 500, timeouts, oversized responses, redacts secrets/Telegram tokens, prevents alert loops, and aborts on daemon.stop()', async () => {
    const receiver = await startMockReceiver();
    cleanups.push(() => receiver.close());
    const { daemon, repoPath } = await createIsolatedEnv({ webhookTimeoutMs: 120 });
    const ws = daemon.store.createWorkspace({ name: 'IsoRepo', repoPath });

    // 1. HTTP 500 failure records status/error and creates ZERO secondary alerts
    receiver.setHandler((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal server error');
    });
    const wh500 = daemon.store.createWebhookTarget({
      name: 'Failing 500',
      url: `${receiver.baseUrl}/bot555111:SUPER_SECRET_BOT_TOKEN/sendMessage`,
      template: 'telegram',
      chatId: '42',
      secret: 'my-ultra-secret-value',
      allowPrivateHost: true,
    });
    const res500 = await apiJson<TestWebhookResponse>(
      daemon,
      'POST',
      `/api/webhooks/${wh500.id}/test`,
      {},
    );
    expect(res500.status).toBe(200);
    expect(res500.data.ok).toBe(false);
    expect(res500.data.statusCode).toBe(500);
    expect(res500.data.error).toContain('500');
    expect(res500.data.error).not.toContain('SUPER_SECRET_BOT_TOKEN');
    expect(res500.data.error).not.toContain('my-ultra-secret-value');
    expect(daemon.store.listAlerts(ws.id)).toHaveLength(0);

    // Verify redaction helper strips secret + Telegram token paths explicitly
    const redacted = redactWebhookError(
      new Error(
        'POST https://api.telegram.org/bot555111:SUPER_SECRET_BOT_TOKEN/sendMessage failed with my-ultra-secret-value',
      ),
      'my-ultra-secret-value',
    );
    expect(redacted).not.toContain('SUPER_SECRET_BOT_TOKEN');
    expect(redacted).not.toContain('my-ultra-secret-value');
    expect(redacted).toContain('/bot<redacted>/sendMessage');

    // 2. Timeout isolation (server never responds)
    receiver.setHandler((_req, _res) => {
      // intentionally hang
    });
    const resTimeout = await apiJson<TestWebhookResponse>(
      daemon,
      'POST',
      `/api/webhooks/${wh500.id}/test`,
      {},
    );
    expect(resTimeout.status).toBe(200);
    expect(resTimeout.data.ok).toBe(false);
    expect(resTimeout.data.error).toMatch(/timed out/i);
    expect(daemon.store.listAlerts(ws.id)).toHaveLength(0);

    // 3. Oversized response body (> 8 KiB) completes cleanly without buffering
    receiver.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('A'.repeat(64 * 1024));
    });
    const resLarge = await apiJson<TestWebhookResponse>(
      daemon,
      'POST',
      `/api/webhooks/${wh500.id}/test`,
      {},
    );
    expect(resLarge.status).toBe(200);
    expect(resLarge.data.ok).toBe(true);
    expect(resLarge.data.statusCode).toBe(200);

    // 4. daemon.stop() cleanly aborts an in-flight hanging webhook request immediately
    receiver.setHandler((_req, _res) => {
      // hold connection open
    });
    const { daemon: stopDaemon, repoPath: stopRepo } = await createIsolatedEnv({
      webhookTimeoutMs: 10_000,
    });
    const stopWs = stopDaemon.store.createWorkspace({ name: 'StopRepo', repoPath: stopRepo });
    stopDaemon.store.createWebhookTarget({
      name: 'Hang Hook',
      url: `${receiver.baseUrl}/hang`,
      allowPrivateHost: true,
    });
    const alert = stopDaemon.store.createAlert({
      workspaceId: stopWs.id,
      kind: 'pane_exited',
      severity: 'error',
      title: 'Pane exited',
      message: 'Exit code 1',
    });
    stopDaemon.webhookNotifier.notifyAlert(stopWs.id, alert);
    const stopStart = Date.now();
    await stopDaemon.stop();
    expect(Date.now() - stopStart).toBeLessThan(2_000);
  });

  it('blocks SSRF via literal private hosts, DNS-resolved private/metadata IPs, and 3xx redirects', async () => {
    const receiver = await startMockReceiver();
    cleanups.push(() => receiver.close());

    const dnsMap: Record<string, ResolvedDnsAddress[]> = {
      'loopback.example.com': [{ address: '127.0.0.1', family: 4 }],
      'private10.example.com': [{ address: '10.1.2.3', family: 4 }],
      'imds.example.com': [{ address: '169.254.169.254', family: 4 }],
      'ipv6loop.example.com': [{ address: '::1', family: 6 }],
      'linklocal6.example.com': [{ address: 'fe80::1', family: 6 }],
      'mixed.example.com': [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
    };

    const { daemon } = await createIsolatedEnv({
      webhookDnsLookup: async (hostname) => {
        const mapped = dnsMap[hostname];
        if (!mapped) throw new Error(`Unexpected DNS lookup in offline test: ${hostname}`);
        return mapped;
      },
    });

    // 1. Literal loopback/private/credentials/protocol rejected at POST /api/webhooks when allowPrivateHost is false
    for (const badUrl of [
      `${receiver.baseUrl}/hook`,
      'http://localhost:8080/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:8080/hook',
      'http://[::ffff:127.0.0.1]:8080/hook',
      'https://user:pass@hooks.example.com/hook',
      'file:///etc/hosts',
    ]) {
      const rejected = await apiJson<{ error: { code: string } }>(daemon, 'POST', '/api/webhooks', {
        name: 'Bad Endpoint',
        url: badUrl,
      });
      expect(rejected.status, `expected ${badUrl} to be rejected`).toBe(400);
    }

    // 2. DNS-resolved private/loopback/metadata/IPv6 addresses blocked at delivery time (allowPrivateHost: false)
    for (const host of Object.keys(dnsMap)) {
      const created = await apiJson<WebhookResponse>(daemon, 'POST', '/api/webhooks', {
        name: `DNS-${host}`,
        url: `https://${host}/webhook`,
        allowPrivateHost: false,
      });
      expect(created.status).toBe(201);
      const testRes = await apiJson<TestWebhookResponse>(
        daemon,
        'POST',
        `/api/webhooks/${created.data.webhook.id}/test`,
        {},
      );
      expect(testRes.status).toBe(200);
      expect(testRes.data.ok).toBe(false);
      expect(testRes.data.error).toMatch(/blocked private/i);
    }

    // 3. 302 redirect is strictly blocked (never follows Location)
    let secretTargetHits = 0;
    receiver.setHandler((req, res) => {
      if (req.url === '/redirect-source') {
        res.writeHead(302, { Location: `${receiver.baseUrl}/secret-redirect-target` });
        res.end();
        return;
      }
      if (req.url === '/secret-redirect-target') {
        secretTargetHits += 1;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });

    const redirectHook = await apiJson<WebhookResponse>(daemon, 'POST', '/api/webhooks', {
      name: 'Redirect Hook',
      url: `${receiver.baseUrl}/redirect-source`,
      allowPrivateHost: true,
    });
    expect(redirectHook.status).toBe(201);
    const redirectTest = await apiJson<TestWebhookResponse>(
      daemon,
      'POST',
      `/api/webhooks/${redirectHook.data.webhook.id}/test`,
      {},
    );
    expect(redirectTest.status).toBe(200);
    expect(redirectTest.data.ok).toBe(false);
    expect(redirectTest.data.statusCode).toBe(302);
    expect(redirectTest.data.error).toMatch(/redirect blocked/i);
    expect(secretTargetHits).toBe(0);
  });

  it('disables HTTP keep-alive agent so every delivery invokes pinnedLookup on a fresh TCP connection', async () => {
    const seenSockets = new Set<unknown>();
    const connectionHeaders: Array<string | undefined> = [];
    const receiver = await startMockReceiver();
    cleanups.push(() => receiver.close());

    receiver.setHandler((req, res) => {
      seenSockets.add(req.socket);
      connectionHeaders.push(
        typeof req.headers.connection === 'string' ? req.headers.connection.toLowerCase() : undefined,
      );
      res.writeHead(200, {
        'Content-Type': 'application/json',
        Connection: 'keep-alive',
      });
      res.end('{"ok":true}');
    });

    let lookupCalls = 0;
    const { daemon } = await createIsolatedEnv({
      webhookDnsLookup: async (hostname) => {
        expect(hostname).toBe('repin.example.com');
        lookupCalls += 1;
        return [{ address: '127.0.0.1', family: 4 }];
      },
    });

    const created = await apiJson<WebhookResponse>(daemon, 'POST', '/api/webhooks', {
      name: 'Repin Hook',
      url: `http://repin.example.com:${receiver.port}/hook`,
      allowPrivateHost: true,
    });
    expect(created.status).toBe(201);

    const first = await apiJson<TestWebhookResponse>(
      daemon,
      'POST',
      `/api/webhooks/${created.data.webhook.id}/test`,
      {},
    );
    const second = await apiJson<TestWebhookResponse>(
      daemon,
      'POST',
      `/api/webhooks/${created.data.webhook.id}/test`,
      {},
    );
    expect(first.data.ok).toBe(true);
    expect(second.data.ok).toBe(true);
    expect(lookupCalls).toBe(2);
    expect(seenSockets.size).toBe(2);
    expect(connectionHeaders).toEqual(['close', 'close']);
  });

  it.each([{ chatId: 'new' }, { template: 'slack' as const }])('drops queued jobs after changing the destination %j', async (patch) => {
    const receiver = await startMockReceiver();
    cleanups.push(() => receiver.close());
    const { daemon, repoPath } = await createIsolatedEnv({ webhookMaxConcurrentDeliveries: 1, webhookDedupWindowMs: 0 });
    const ws = daemon.store.createWorkspace({ name: 'Queue', repoPath });
    const hook = daemon.store.createWebhookTarget({ name: 'Channel', url: receiver.baseUrl + '/hook',
      template: 'telegram', chatId: 'old', allowPrivateHost: true });
    const first = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const received = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    receiver.setHandler(async (_req, res, captured) => {
      if (captured.rawBody.includes('in-flight')) {
        first.resolve();
        await release.promise;
      } else if (captured.rawBody.includes('current')) {
        received.resolve();
        await finish.promise;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    const notify = (title: string) => daemon.webhookNotifier.notifyAlert(ws.id, {
      id: title, title, workspaceId: ws.id, kind: 'verify_failed', severity: 'error',
      message: title, acknowledged: false, createdAt: new Date().toISOString(),
    });
    notify('in-flight');
    await first.promise;
    notify('outdated');
    daemon.store.updateWebhookTarget(hook.id, patch);
    notify('current');
    release.resolve();
    await received.promise;
    const lastDelivered = daemon.store.getWebhookTarget(hook.id)?.lastDeliveredAt;
    finish.resolve();
    expect(receiver.requests).toHaveLength(2);
    expect(receiver.requests[0].json.chat_id).toBe('old');
    expect(receiver.requests[1].json.chat_id).toBe('chatId' in patch ? 'new' : undefined);
    expect(lastDelivered).toBeUndefined();
  });

  it('enforces bounded concurrency, bounded queue, stop() queue drain, and pre-HTTP re-check after DNS', async () => {
    const receiver = await startMockReceiver();
    cleanups.push(() => receiver.close());

    let inFlightNow = 0;
    let maxObservedInFlight = 0;
    const releaseWaiters: Array<() => void> = [];
    receiver.setHandler((_req, res) => {
      inFlightNow += 1;
      maxObservedInFlight = Math.max(maxObservedInFlight, inFlightNow);
      return new Promise<void>((resolveReq) => {
        releaseWaiters.push(() => {
          inFlightNow -= 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
          resolveReq();
        });
      });
    });

    // 1. Concurrency cap (2) + Queue cap (2): 6 distinct alerts -> 2 active + 2 queued, 2 dropped safely
    const { daemon, repoPath } = await createIsolatedEnv({
      webhookMaxConcurrentDeliveries: 2,
      webhookMaxQueuedDeliveries: 2,
      webhookDedupWindowMs: 0,
    });
    const ws = daemon.store.createWorkspace({ name: 'BurstRepo', repoPath });
    daemon.store.createWebhookTarget({
      name: 'Burst Hook',
      url: `${receiver.baseUrl}/burst`,
      allowPrivateHost: true,
    });

    for (let i = 0; i < 6; i += 1) {
      daemon.webhookNotifier.notifyAlert(ws.id, {
        id: `alt_burst_${i}`,
        workspaceId: ws.id,
        kind: 'verify_failed',
        severity: 'error',
        title: `Burst ${i}`,
        message: `Message ${i}`,
        acknowledged: false,
        createdAt: new Date().toISOString(),
      });
    }

    // Wait briefly until first batch of 2 reaches receiver
    await new Promise<void>((resolveWait) => {
      const check = () => {
        if (releaseWaiters.length >= 2) resolveWait();
        else setTimeout(check, 5);
      };
      check();
    });
    expect(maxObservedInFlight).toBe(2);
    expect(releaseWaiters).toHaveLength(2);

    // Release first 2 -> next 2 queued deliveries start
    releaseWaiters.splice(0, 2).forEach((fn) => fn());
    await new Promise<void>((resolveWait) => {
      const check = () => {
        if (releaseWaiters.length >= 2) resolveWait();
        else setTimeout(check, 5);
      };
      check();
    });
    expect(maxObservedInFlight).toBe(2);
    releaseWaiters.splice(0, 2).forEach((fn) => fn());
    await daemon.webhookNotifier.flush();
    expect(receiver.requests).toHaveLength(4);

    // 2. stop() clears waiting queue so queued deliveries never fire
    receiver.requests.length = 0;
    const { daemon: stopDaemon, repoPath: stopRepo } = await createIsolatedEnv({
      webhookMaxConcurrentDeliveries: 1,
      webhookMaxQueuedDeliveries: 4,
      webhookDedupWindowMs: 0,
    });
    const stopWs = stopDaemon.store.createWorkspace({ name: 'StopQueueRepo', repoPath: stopRepo });
    stopDaemon.store.createWebhookTarget({
      name: 'Stop Queue Hook',
      url: `${receiver.baseUrl}/stopq`,
      allowPrivateHost: true,
    });
    for (let i = 0; i < 3; i += 1) {
      stopDaemon.webhookNotifier.notifyAlert(stopWs.id, {
        id: `alt_stopq_${i}`,
        workspaceId: stopWs.id,
        kind: 'pane_exited',
        severity: 'error',
        title: `StopQ ${i}`,
        message: `Msg ${i}`,
        acknowledged: false,
        createdAt: new Date().toISOString(),
      });
    }
    await new Promise<void>((resolveWait) => {
      const check = () => {
        if (releaseWaiters.length >= 1) resolveWait();
        else setTimeout(check, 5);
      };
      check();
    });
    await stopDaemon.stop();
    releaseWaiters.splice(0).forEach((fn) => fn());
    // Only the 1st in-flight request ever reached the server; the 2 queued ones were dropped on stop()
    expect(receiver.requests).toHaveLength(1);

    // 3. Disabling or deleting a target while DNS lookup is pending skips HTTP delivery cleanly
    receiver.requests.length = 0;
    receiver.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });

    const dnsResolvers: Array<(addrs: ResolvedDnsAddress[]) => void> = [];
    const { daemon: dnsDaemon, repoPath: dnsRepo } = await createIsolatedEnv({
      webhookDnsLookup: () =>
        new Promise<ResolvedDnsAddress[]>((resolveDns) => {
          dnsResolvers.push(resolveDns);
        }),
    });
    const dnsWs = dnsDaemon.store.createWorkspace({ name: 'DnsGateRepo', repoPath: dnsRepo });
    const whDisabledMidDns = dnsDaemon.store.createWebhookTarget({
      name: 'Disable Mid DNS',
      url: `http://slow-dns-a.example.com:${receiver.port}/a`,
      allowPrivateHost: true,
    });
    const whDeletedMidDns = dnsDaemon.store.createWebhookTarget({
      name: 'Delete Mid DNS',
      url: `http://slow-dns-b.example.com:${receiver.port}/b`,
      allowPrivateHost: true,
    });

    dnsDaemon.webhookNotifier.notifyAlert(dnsWs.id, {
      id: 'alt_dns_race',
      workspaceId: dnsWs.id,
      kind: 'merge_ready',
      severity: 'info',
      title: 'Merge ready',
      message: 'Waiting DNS',
      acknowledged: false,
      createdAt: new Date().toISOString(),
    });
    await new Promise<void>((resolveWait) => {
      const check = () => {
        if (dnsResolvers.length >= 2) resolveWait();
        else setTimeout(check, 5);
      };
      check();
    });

    // Mutate targets BEFORE DNS resolves
    dnsDaemon.store.updateWebhookTarget(whDisabledMidDns.id, { enabled: false });
    dnsDaemon.store.deleteWebhookTarget(whDeletedMidDns.id);

    // Release DNS -> pre-HTTP check skips BOTH targets; 0 HTTP requests hit receiver
    dnsResolvers.splice(0).forEach((resolveDns) =>
      resolveDns([{ address: '127.0.0.1', family: 4 }]),
    );
    await dnsDaemon.webhookNotifier.flush();
    expect(receiver.requests).toHaveLength(0);
  });

  it('masks Slack/Discord/Feishu/Telegram token URLs in all API responses while preserving raw URL on PATCH without url', async () => {
    const receiver = await startMockReceiver();
    cleanups.push(() => receiver.close());
    const { daemon } = await createIsolatedEnv();

    const cases = [
      {
        name: 'Slack Token',
        template: 'slack' as const,
        rawUrl: `${receiver.baseUrl}/services/T111/B222/SECRET_SLACK_TOK`,
        secretToken: 'SECRET_SLACK_TOK',
        maskedFragment: '/services/<redacted>',
      },
      {
        name: 'Discord Token',
        template: 'discord' as const,
        rawUrl: `${receiver.baseUrl}/api/webhooks/999888/SECRET_DISCORD_TOK`,
        secretToken: 'SECRET_DISCORD_TOK',
        maskedFragment: '/api/webhooks/999888/<redacted>',
      },
      {
        name: 'Feishu Token',
        template: 'feishu' as const,
        rawUrl: `${receiver.baseUrl}/open-apis/bot/v2/hook/SECRET_FEISHU_TOK`,
        secretToken: 'SECRET_FEISHU_TOK',
        maskedFragment: '/open-apis/bot/v2/hook/<redacted>',
      },
      {
        name: 'Telegram Token',
        template: 'telegram' as const,
        rawUrl: `${receiver.baseUrl}/bot12345:SECRET_TG_TOK/sendMessage`,
        chatId: '-100111',
        secretToken: 'SECRET_TG_TOK',
        maskedFragment: '/bot<redacted>/sendMessage',
      },
      {
        name: 'Generic Plain',
        template: 'generic' as const,
        rawUrl: `${receiver.baseUrl}/hook`,
        secretToken: null,
        maskedFragment: '/hook',
      },
    ];

    for (const c of cases) {
      const created = await apiJson<WebhookResponse>(daemon, 'POST', '/api/webhooks', {
        name: c.name,
        url: c.rawUrl,
        template: c.template,
        ...(c.chatId ? { chatId: c.chatId } : {}),
        allowPrivateHost: true,
      });
      expect(created.status).toBe(201);
      expect(created.data.webhook.url).toContain(c.maskedFragment);
      if (c.secretToken) {
        expect(JSON.stringify(created.data)).not.toContain(c.secretToken);
      }

      // PATCH omitting `url` keeps the real raw URL in SQLite and still returns masked URL
      const patched = await apiJson<WebhookResponse>(
        daemon,
        'PATCH',
        `/api/webhooks/${created.data.webhook.id}`,
        { name: `${c.name} Updated` },
      );
      expect(patched.status).toBe(200);
      expect(patched.data.webhook.url).toContain(c.maskedFragment);
      if (c.secretToken) {
        expect(JSON.stringify(patched.data)).not.toContain(c.secretToken);
      }

      // Test delivery still hits the REAL unmasked path on the receiver!
      const beforeCount = receiver.requests.length;
      const tested = await apiJson<TestWebhookResponse>(
        daemon,
        'POST',
        `/api/webhooks/${created.data.webhook.id}/test`,
        {},
      );
      expect(tested.data.ok).toBe(true);
      expect(receiver.requests).toHaveLength(beforeCount + 1);
      const actualPath = receiver.requests[receiver.requests.length - 1]!.url;
      expect(actualPath).toBe(new URL(c.rawUrl).pathname);
      if (c.secretToken) {
        expect(JSON.stringify(tested.data)).not.toContain(c.secretToken);
      }
    }

    // List API never leaks any provider token
    const listed = await apiJson<ListWebhooksResponse>(daemon, 'GET', '/api/webhooks');
    const serializedList = JSON.stringify(listed.data);
    expect(serializedList).not.toContain('SECRET_SLACK_TOK');
    expect(serializedList).not.toContain('SECRET_DISCORD_TOK');
    expect(serializedList).not.toContain('SECRET_FEISHU_TOK');
    expect(serializedList).not.toContain('SECRET_TG_TOK');
  });

  it('detects Feishu and Telegram HTTP 200 business-level rejections and redacts secrets in errors', async () => {
    const receiver = await startMockReceiver();
    cleanups.push(() => receiver.close());
    const { daemon } = await createIsolatedEnv();

    const feishuHook = daemon.store.createWebhookTarget({
      name: 'Feishu Biz',
      url: `${receiver.baseUrl}/open-apis/bot/v2/hook/feishu-tok-123`,
      template: 'feishu',
      secret: 'feishu-hmac-secret',
      allowPrivateHost: true,
    });
    const tgHook = daemon.store.createWebhookTarget({
      name: 'Telegram Biz',
      url: `${receiver.baseUrl}/bot777:tg-secret-tok/sendMessage`,
      template: 'telegram',
      chatId: '-100222',
      allowPrivateHost: true,
    });

    // 1. Feishu HTTP 200 with non-zero `code` -> marked failed, secret redacted
    receiver.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 19021, msg: 'sign match fail feishu-hmac-secret' }));
    });
    const feishuCodeFail = await apiJson<TestWebhookResponse>(
      daemon,
      'POST',
      `/api/webhooks/${feishuHook.id}/test`,
      {},
    );
    expect(feishuCodeFail.data.ok).toBe(false);
    expect(feishuCodeFail.data.statusCode).toBe(200);
    expect(feishuCodeFail.data.error).toContain('19021');
    expect(feishuCodeFail.data.error).not.toContain('feishu-hmac-secret');
    expect(feishuCodeFail.data.webhook?.lastError).toContain('19021');

    // 2. Feishu HTTP 200 with non-zero `StatusCode` -> marked failed
    receiver.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ StatusCode: 19001, StatusMessage: 'invalid hook' }));
    });
    const feishuStatusFail = await apiJson<TestWebhookResponse>(
      daemon,
      'POST',
      `/api/webhooks/${feishuHook.id}/test`,
      {},
    );
    expect(feishuStatusFail.data.ok).toBe(false);
    expect(feishuStatusFail.data.statusCode).toBe(200);
    expect(feishuStatusFail.data.error).toContain('19001');

    // 3. Feishu HTTP 200 with `code: 0` -> marked ok
    receiver.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, msg: 'success' }));
    });
    const feishuOk = await apiJson<TestWebhookResponse>(
      daemon,
      'POST',
      `/api/webhooks/${feishuHook.id}/test`,
      {},
    );
    expect(feishuOk.data.ok).toBe(true);
    expect(feishuOk.data.webhook?.lastError).toBeUndefined();

    // 4. Telegram HTTP 200 with `ok: false` -> marked failed
    receiver.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          error_code: 400,
          description: 'Bad Request: chat not found for /bot777:tg-secret-tok/sendMessage',
        }),
      );
    });
    const tgFail = await apiJson<TestWebhookResponse>(
      daemon,
      'POST',
      `/api/webhooks/${tgHook.id}/test`,
      {},
    );
    expect(tgFail.data.ok).toBe(false);
    expect(tgFail.data.statusCode).toBe(200);
    expect(tgFail.data.error).toContain('400');
    expect(tgFail.data.error).toContain('chat not found');
    expect(tgFail.data.error).not.toContain('tg-secret-tok');

    // 5. Telegram HTTP 200 with `ok: true` -> marked ok
    receiver.setHandler((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: 99 } }));
    });
    const tgOk = await apiJson<TestWebhookResponse>(
      daemon,
      'POST',
      `/api/webhooks/${tgHook.id}/test`,
      {},
    );
    expect(tgOk.data.ok).toBe(true);
    expect(tgOk.data.webhook?.lastError).toBeUndefined();
  });
});
