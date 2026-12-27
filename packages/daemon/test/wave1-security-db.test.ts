import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  API_ROUTES,
  DEFAULT_SQUAD_TEMPLATE,
  HOOK_ENV_VARS,
  type DaemonHealth,
  type InspectRepoResponse,
  type RepoConfigReview,
  type ListWorkspacesResponse,
  type PaneConfig,
  type PatrolConfig,
  type Task,
  type VerifyTaskResponse,
  type WorkspaceConfig,
} from '@24hours/shared';
import {
  GIT_PUSH_BLOCKED_URL_KEY,
  LATEST_SCHEMA_VERSION,
  ensureGitPrePushHook,
  ensureGitShim,
  injectGitHooksPathEnv,
  isLoopbackHost,
  isOriginAllowed,
  listSchemaMigrations,
  normalizeInternalDaemonUrl,
  openDaemonDatabase,
  parseRequestUrl,
  resolveRealGitPath,
  startDaemonServer,
  stripManaged24hoursGitConfigEnv,
  type DaemonServerHandle,
} from '../src/index.js';
import { detectRecommendedVerifyCommands } from '../src/gitManager.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, { cwd, env: env ?? process.env, encoding: 'utf8' }).trim();
}

function initTempGitRepo(branch = 'main'): string {
  const repoDir = makeTempDir('24h-w1-repo-');
  git(repoDir, ['init', '-b', branch]);
  git(repoDir, ['config', 'user.email', 'test@24hours.local']);
  git(repoDir, ['config', 'user.name', '24hours Test']);
  writeFileSync(join(repoDir, 'README.md'), '# Wave 1 Repo\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'Initial commit']);
  return repoDir;
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function rawHttpGet(options: {
  host: string;
  port: number;
  path: string;
  headers: Record<string, string>;
}): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        host: options.host,
        port: options.port,
        path: options.path,
        method: 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolveReq({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectReq);
    req.end();
  });
}

describe('Wave 1 Security: HTTP CORS + WebSocket CSWSH Origin protection', () => {
  it('validates allowed vs disallowed Origin values strictly (including DNS rebinding protection)', () => {
    expect(isOriginAllowed(undefined, '127.0.0.1:24042', [], '127.0.0.1')).toBe(true);
    expect(isOriginAllowed('http://127.0.0.1:5173', '127.0.0.1:24042', [], '127.0.0.1')).toBe(true);
    expect(isOriginAllowed('https://localhost:3000', '127.0.0.1:24042', [], '127.0.0.1')).toBe(true);
    expect(isOriginAllowed('http://[::1]:5173', '127.0.0.1:24042', [], '127.0.0.1')).toBe(true);
    expect(isOriginAllowed('file://', '127.0.0.1:24042', [], '127.0.0.1')).toBe(true);
    expect(isOriginAllowed('file:///Users/alice/app/index.html', '127.0.0.1:24042', [], '127.0.0.1')).toBe(true);
    expect(isOriginAllowed('app://24hours', '127.0.0.1:24042', [], '127.0.0.1')).toBe(true);
    expect(
      isOriginAllowed('https://trusted.example.com', '127.0.0.1:24042', [
        'https://trusted.example.com',
      ], '127.0.0.1'),
    ).toBe(true);

    // DNS rebinding protection: loopback bindHost MUST reject arbitrary Host==Origin for non-loopback domains
    expect(isOriginAllowed('http://evil.com:24042', 'evil.com:24042', [])).toBe(false);
    expect(isOriginAllowed('http://evil.com:24042', 'evil.com:24042', [], '127.0.0.1')).toBe(false);
    expect(isOriginAllowed('http://evil.com:24042', 'evil.com:24042', [], 'localhost')).toBe(false);
    expect(isOriginAllowed('http://evil.com:24042', 'evil.com:24042', [], '::1')).toBe(false);
    expect(isOriginAllowed('http://192.168.1.50:24042', '192.168.1.50:24042', [], '127.0.0.1')).toBe(false);

    // Non-loopback bindHost (0.0.0.0, ::, LAN IP) allows matching same-origin Host==Origin, rejects mismatches
    expect(isOriginAllowed('http://192.168.1.50:24042', '192.168.1.50:24042', [], '0.0.0.0')).toBe(true);
    expect(isOriginAllowed('http://192.168.1.50:24042', '192.168.1.50:24042', [], '::')).toBe(true);
    expect(isOriginAllowed('http://192.168.1.50:24042', '192.168.1.50:24042', [], '192.168.1.50')).toBe(true);
    expect(isOriginAllowed('http://evil.com:24042', '192.168.1.50:24042', [], '0.0.0.0')).toBe(false);

    // Disallowed hostile origins
    expect(isOriginAllowed('https://evil.com', '127.0.0.1:24042', [], '127.0.0.1')).toBe(false);
    expect(isOriginAllowed('http://localhost.evil.com', '127.0.0.1:24042', [], '127.0.0.1')).toBe(false);
    expect(isOriginAllowed('http://127.0.0.1.evil.com', '127.0.0.1:24042', [], '127.0.0.1')).toBe(false);
    expect(isOriginAllowed('null', '127.0.0.1:24042', [], '127.0.0.1')).toBe(false);
  });

  it('blocks DNS rebinding (Host: evil.com + Origin: http://evil.com) on loopback daemon HTTP & WS, while allowing LAN same-origin on 0.0.0.0 daemon', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 1. Loopback daemon (127.0.0.1) MUST reject DNS rebinding on both HTTP and WS upgrade
    const loopbackDaemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('24h-rebind-lo-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(loopbackDaemon);

    const rebindHost = `evil.com:${loopbackDaemon.port}`;
    const rebindOrigin = `http://${rebindHost}`;

    const rebindHttp = await rawHttpGet({
      host: '127.0.0.1',
      port: loopbackDaemon.port,
      path: API_ROUTES.WORKSPACES,
      headers: {
        Host: rebindHost,
        Origin: rebindOrigin,
      },
    });
    expect(rebindHttp.statusCode).toBe(403);
    expect(rebindHttp.headers['access-control-allow-origin']).toBeUndefined();
    expect(rebindHttp.body).toContain('ORIGIN_FORBIDDEN');

    const rebindWsStatus = await new Promise<number>((resolveStatus, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${loopbackDaemon.port}${API_ROUTES.WS}`, {
        headers: {
          Host: rebindHost,
          Origin: rebindOrigin,
        },
      });
      ws.once('unexpected-response', (_req, res) => {
        resolveStatus(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected DNS-rebound WS upgrade to be rejected on loopback daemon!'));
      });
      ws.once('error', () => {
        // handled via unexpected-response
      });
    });
    expect(rebindWsStatus).toBe(403);

    // 2. Non-loopback daemon (0.0.0.0) allows matching LAN Host + Origin on HTTP & WS, rejects mismatched Origin
    const lanDaemon = await startDaemonServer({
      host: '0.0.0.0',
      port: 0,
      dataDir: makeTempDir('24h-rebind-lan-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(lanDaemon);
    expect(warnSpy).toHaveBeenCalled();

    const lanHost = `192.168.1.50:${lanDaemon.port}`;
    const lanOrigin = `http://${lanHost}`;

    const lanHttp = await rawHttpGet({
      host: '127.0.0.1',
      port: lanDaemon.port,
      path: API_ROUTES.HEALTH,
      headers: {
        Host: lanHost,
        Origin: lanOrigin,
      },
    });
    expect(lanHttp.statusCode).toBe(200);
    expect(lanHttp.headers['access-control-allow-origin']).toBe(lanOrigin);

    await new Promise<void>((resolveOpen, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${lanDaemon.port}${API_ROUTES.WS}`, {
        headers: {
          Host: lanHost,
          Origin: lanOrigin,
        },
      });
      ws.once('open', () => {
        ws.close();
        resolveOpen();
      });
      ws.once('error', reject);
    });

    const crossOriginOnLan = await rawHttpGet({
      host: '127.0.0.1',
      port: lanDaemon.port,
      path: API_ROUTES.WORKSPACES,
      headers: {
        Host: lanHost,
        Origin: `http://evil.com:${lanDaemon.port}`,
      },
    });
    expect(crossOriginOnLan.statusCode).toBe(403);
  });

  it('rejects disallowed browser Origins with 403 on HTTP /api/* and WS upgrade while never emitting wildcard *', async () => {
    const dataDir = makeTempDir('24h-cors-');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      allowedOrigins: ['https://console.internal.test'],
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    // 1. Disallowed Origin on HTTP GET /api/workspaces -> 403
    const evilHttp = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      headers: { Origin: 'https://evil.com' },
    });
    expect(evilHttp.status).toBe(403);
    expect(evilHttp.headers.get('access-control-allow-origin')).toBeNull();

    // 2. Disallowed Origin on OPTIONS preflight -> 403
    const evilPreflight = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.com' },
    });
    expect(evilPreflight.status).toBe(403);

    // 3. Allowed loopback Origin -> 200 with echoed Origin + Vary: Origin (never '*')
    const localHttp = await fetch(`${daemon.url}${API_ROUTES.HEALTH}`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(localHttp.status).toBe(200);
    expect(localHttp.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect(localHttp.headers.get('vary')).toContain('Origin');

    // 4. Explicit allowedOrigins entry -> 200 with echoed Origin
    const allowlistedHttp = await fetch(`${daemon.url}${API_ROUTES.HEALTH}`, {
      headers: { Origin: 'https://console.internal.test' },
    });
    expect(allowlistedHttp.status).toBe(200);
    expect(allowlistedHttp.headers.get('access-control-allow-origin')).toBe(
      'https://console.internal.test',
    );

    // 5. Absent Origin (CLI/curl) -> 200 and NO wildcard '*'
    const cliHttp = await fetch(`${daemon.url}${API_ROUTES.HEALTH}`);
    expect(cliHttp.status).toBe(200);
    expect(cliHttp.headers.get('access-control-allow-origin')).toBeNull();

    // 6. WebSocket CSWSH attack from https://evil.com -> rejected with HTTP 403 before upgrade!
    const wsUrl = daemon.url.replace(/^http/, 'ws') + API_ROUTES.WS;
    const evilWsStatus = await new Promise<number>((resolveStatus, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Origin: 'https://evil.com' },
      });
      ws.once('unexpected-response', (_req, res) => {
        resolveStatus(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected CSWSH WS connection to be rejected!'));
      });
      ws.once('error', () => {
        // handled via unexpected-response
      });
    });
    expect(evilWsStatus).toBe(403);

    // 7. WebSocket from allowed loopback Origin -> succeeds
    await new Promise<void>((resolveOpen, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Origin: 'http://127.0.0.1:5173' },
      });
      ws.once('open', () => {
        ws.close();
        resolveOpen();
      });
      ws.once('error', reject);
    });
  });
});

describe('Wave 1 Security: 0.0.0.0 / :: URL normalization & non-loopback warning', () => {
  it('normalizes wildcard bind hosts for internal URLs and flags insecureNonLoopback without authToken', async () => {
    expect(normalizeInternalDaemonUrl('0.0.0.0', 24042)).toBe('http://127.0.0.1:24042');
    expect(normalizeInternalDaemonUrl('::', 24042)).toBe('http://[::1]:24042');
    expect(normalizeInternalDaemonUrl('[::]', 24042)).toBe('http://[::1]:24042');
    expect(normalizeInternalDaemonUrl('', 24042)).toBe('http://127.0.0.1:24042');
    expect(normalizeInternalDaemonUrl('127.0.0.1', 24042)).toBe('http://127.0.0.1:24042');
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('::')).toBe(false);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dataDir = makeTempDir('24h-bind0-');
    const repoDir = initTempGitRepo();

    const daemon = await startDaemonServer({
      host: '0.0.0.0',
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    expect(warnSpy).toHaveBeenCalled();
    expect(daemon.host).toBe('0.0.0.0');
    expect(daemon.url).toBe(`http://127.0.0.1:${daemon.port}`);
    expect(daemon.ptyManager.getDaemonUrl()).toBe(`http://127.0.0.1:${daemon.port}`);

    // Verify PTY env gets normalized 127.0.0.1 URL (never 0.0.0.0)
    const ws = daemon.store.createWorkspace({
      name: 'Bind0 WS',
      repoPath: repoDir,
      worktreeEnabled: false,
    });
    const env = daemon.ptyManager.buildPaneEnvForTest(ws.panes[0]);
    expect(env[HOOK_ENV_VARS.DAEMON_URL]).toBe(`http://127.0.0.1:${daemon.port}`);
    expect(env.TWENTYFOUR_API_URL).toBe(`http://127.0.0.1:${daemon.port}`);

    const health = (await (await fetch(`${daemon.url}${API_ROUTES.HEALTH}`)).json()) as DaemonHealth;
    expect(health.host).toBe('0.0.0.0');
    expect(health.authEnabled).toBe(false);
    expect(health.insecureNonLoopback).toBe(true);
    expect(health.securityWarnings?.length).toBeGreaterThan(0);

    // With authToken set on 0.0.0.0, insecureNonLoopback is false
    const secureDaemon = await startDaemonServer({
      host: '0.0.0.0',
      port: 0,
      dataDir: makeTempDir('24h-bind0-sec-'),
      dbPath: ':memory:',
      authToken: 'secret-token',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(secureDaemon);
    const secureHealth = (await (
      await fetch(`${secureDaemon.url}${API_ROUTES.HEALTH}`)
    ).json()) as DaemonHealth;
    expect(secureHealth.authEnabled).toBe(true);
    expect(secureHealth.insecureNonLoopback).toBe(false);
    expect(secureHealth.securityWarnings).toEqual([]);
  });
});

describe('Wave 1 Data Foundation: SQLite schema_migrations v1 -> v2 upgrade', () => {
  it('upgrades a legacy v1 SQLite database cleanly to v2 without losing rows and is idempotent on reopen', () => {
    const dir = makeTempDir('24h-mig-');
    const dbPath = join(dir, 'legacy-v1.db');

    // Construct an authentic legacy v1 DB (no schema_migrations table, missing v2 columns)
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO meta (key, value, updated_at) VALUES ('schema_version', '1', '2026-01-01T00:00:00.000Z');
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main', worktree_base_dir TEXT,
        worktree_enabled INTEGER NOT NULL DEFAULT 1, max_review_rounds INTEGER NOT NULL DEFAULT 2,
        draft_wait_ms INTEGER NOT NULL DEFAULT 15000, stall_timeout_ms INTEGER NOT NULL DEFAULT 600000,
        verify_commands_json TEXT NOT NULL DEFAULT '[]', auto_start_panes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE handoffs (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, task_id TEXT, from_pane_id TEXT,
        from_role TEXT, to_pane_id TEXT NOT NULL, to_role TEXT NOT NULL, kind TEXT NOT NULL,
        message TEXT NOT NULL, round INTEGER, max_rounds INTEGER,
        escalated_to_advisor INTEGER NOT NULL DEFAULT 0, delivery_status TEXT NOT NULL DEFAULT 'queued',
        respect_draft_shield INTEGER NOT NULL DEFAULT 1, wait_for_idle INTEGER NOT NULL DEFAULT 0,
        delivered_at TEXT, error TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE patrol_runs (
        id TEXT PRIMARY KEY, patrol_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
        outcome TEXT NOT NULL, output_hash TEXT, output_snippet TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0, triggered_task_id TEXT, triggered_handoff_id TEXT,
        started_at TEXT NOT NULL, finished_at TEXT NOT NULL
      );
      INSERT INTO workspaces (id, name, repo_path, created_at, updated_at)
      VALUES ('ws_legacy', 'Legacy WS', '/tmp/legacy', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    legacy.close();

    // Open with openDaemonDatabase() -> runs all pending migrations cleanly
    const migrated = openDaemonDatabase(dbPath);
    expect(migrated.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    const applied = listSchemaMigrations(migrated.db);
    expect(applied.map((m) => m.version)).toEqual(
      Array.from({ length: LATEST_SCHEMA_VERSION }, (_, i) => i + 1),
    );

    const metaRow = migrated.db
      .prepare(`SELECT value FROM meta WHERE key = 'schema_version'`)
      .get() as { value: string };
    expect(metaRow.value).toBe(String(LATEST_SCHEMA_VERSION));

    const wsCols = (
      migrated.db.prepare('PRAGMA table_info(workspaces)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(wsCols).toContain('repo_config_trusted');
    expect(wsCols).toContain('untrusted_repo_config_json');

    const hofCols = (
      migrated.db.prepare('PRAGMA table_info(handoffs)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(hofCols).toContain('delivery_error');

    const runCols = (
      migrated.db.prepare('PRAGMA table_info(patrol_runs)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(runCols).toContain('exit_code');
    expect(runCols).toContain('error');

    // Legacy row is preserved
    const legacyRow = migrated.db
      .prepare('SELECT id, name, repo_config_trusted FROM workspaces WHERE id = ?')
      .get('ws_legacy') as { id: string; name: string; repo_config_trusted: number };
    expect(legacyRow.name).toBe('Legacy WS');
    expect(legacyRow.repo_config_trusted).toBe(1);
    migrated.close();

    // Reopen is idempotent
    const reopened = openDaemonDatabase(dbPath);
    expect(listSchemaMigrations(reopened.db).map((m) => m.version)).toEqual(
      Array.from({ length: LATEST_SCHEMA_VERSION }, (_, i) => i + 1),
    );
    reopened.close();
  });
});

function toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function buildPrePushHookTestEnv(
  baseEnv: NodeJS.ProcessEnv,
  hooksDir: string,
  managed?: { paneId: string },
): NodeJS.ProcessEnv {
  const cleaned = stripManaged24hoursGitConfigEnv(toStringEnv(baseEnv));
  delete cleaned[HOOK_ENV_VARS.BLOCK_GIT_PUSH];
  delete cleaned[HOOK_ENV_VARS.BLOCK_PUSH];
  delete cleaned[HOOK_ENV_VARS.PANE_ID];
  delete cleaned[HOOK_ENV_VARS.REAL_GIT];
  const next: NodeJS.ProcessEnv = {
    ...injectGitHooksPathEnv(cleaned, hooksDir),
  };
  if (managed) {
    next[HOOK_ENV_VARS.PANE_ID] = managed.paneId;
    next[HOOK_ENV_VARS.BLOCK_PUSH] = '1';
  }
  return next;
}

describe('Wave 1 Security: Cross-platform env-gated git pre-push hard block', () => {
  it('blocks git push when TWENTYFOUR_PANE_ID is set, allows push without it, chains repo hook, and preserves GIT_CONFIG_*', () => {
    const dataDir = makeTempDir('24h-hook-data-');
    const bareRemote = makeTempDir('24h-bare-remote-');
    const workRepo = initTempGitRepo('main');

    git(bareRemote, ['init', '--bare']);
    git(workRepo, ['remote', 'add', 'origin', bareRemote]);

    const { hooksDir } = ensureGitPrePushHook(dataDir);

    // Verify GIT_CONFIG_* preservation
    const mergedEnv = injectGitHooksPathEnv(
      {
        PATH: process.env.PATH ?? '',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'user.name',
        GIT_CONFIG_VALUE_0: 'Preserved User',
      },
      hooksDir,
    );
    expect(mergedEnv.GIT_CONFIG_COUNT).toBe('2');
    expect(mergedEnv.GIT_CONFIG_KEY_0).toBe('user.name');
    expect(mergedEnv.GIT_CONFIG_VALUE_0).toBe('Preserved User');
    expect(mergedEnv.GIT_CONFIG_KEY_1).toBe('core.hooksPath');
    expect(mergedEnv.GIT_CONFIG_VALUE_1).toBe(hooksDir);

    // Resolve real git so self-hosted parent pane PATH shims do not intercept the legacy pre-push hook under test
    const realGitBin = resolveRealGitPath() ?? 'git';

    // 1. Inside managed pane (TWENTYFOUR_PANE_ID set) -> git push MUST FAIL via legacy pre-push hook!
    const managedEnv = buildPrePushHookTestEnv(process.env, hooksDir, {
      paneId: 'pane_dev_123',
    });

    let blockedStderr = '';
    expect(() => {
      try {
        execFileSync(realGitBin, ['push', 'origin', 'main'], {
          cwd: workRepo,
          env: managedEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err: unknown) {
        blockedStderr = String((err as { stderr?: string }).stderr ?? '');
        throw err;
      }
    }).toThrow();
    expect(blockedStderr).toContain('Blocked git push');
    expect(blockedStderr).toContain('pane_dev_123');

    // Confirm nothing was pushed to bare remote
    expect(git(bareRemote, ['branch'])).toBe('');

    // 2. Outside managed pane (TWENTYFOUR_PANE_ID unset) -> git push SUCCEEDS and chains repo hook!
    const markerFile = join(dataDir, 'chained-hook-ran.txt');
    const repoHookPath = join(workRepo, '.git', 'hooks', 'pre-push');
    writeFileSync(repoHookPath, `#!/bin/sh\necho "chained-ok" > "${markerFile}"\nexit 0\n`, 'utf8');
    chmodSync(repoHookPath, 0o755);

    const unmanagedEnv = buildPrePushHookTestEnv(process.env, hooksDir);

    execFileSync(realGitBin, ['push', 'origin', 'main'], {
      cwd: workRepo,
      env: unmanagedEnv,
      encoding: 'utf8',
    });

    expect(git(bareRemote, ['branch'])).toContain('main');
    expect(readFileSync(markerFile, 'utf8').trim()).toBe('chained-ok');
  });

  it('isolates legacy pre-push hook checks when a self-hosted parent pane injects pushInsteadOf GIT_CONFIG_* and an outer git shim PATH', () => {
    const dataDir = makeTempDir('24h-selfhost-hook-data-');
    const outerHostDir = makeTempDir('24h-selfhost-outer-host-');
    const bareRemote = makeTempDir('24h-selfhost-hook-bare-');
    const workRepo = initTempGitRepo('main');

    git(bareRemote, ['init', '--bare']);
    git(workRepo, ['remote', 'add', 'origin', bareRemote]);

    const { hooksDir } = ensureGitPrePushHook(dataDir);
    const outerHostShim = ensureGitShim(outerHostDir, { isElectron: false });

    // Simulate a self-hosted managed parent pane carrying both #25 defense layers + a user GIT_CONFIG_* entry
    const simulatedHostPaneEnv: NodeJS.ProcessEnv = {
      ...stripManaged24hoursGitConfigEnv(toStringEnv(process.env)),
      PATH: `${outerHostShim.binDir}${delimiter}${process.env.PATH ?? ''}`,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: GIT_PUSH_BLOCKED_URL_KEY,
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'user.name',
      GIT_CONFIG_VALUE_1: 'Host User',
      [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1',
      [HOOK_ENV_VARS.BLOCK_PUSH]: '1',
      [HOOK_ENV_VARS.PANE_ID]: 'pane_outer_host',
      [HOOK_ENV_VARS.REAL_GIT]: outerHostShim.realGitPath,
    };

    const managedEnv = buildPrePushHookTestEnv(simulatedHostPaneEnv, hooksDir, {
      paneId: 'pane_dev_123',
    });
    const realGitBin = resolveRealGitPath(managedEnv.PATH, undefined, managedEnv) ?? 'git';
    expect(managedEnv.GIT_CONFIG_COUNT).toBe('2');
    expect(managedEnv.GIT_CONFIG_KEY_0).toBe('user.name');
    expect(managedEnv.GIT_CONFIG_VALUE_0).toBe('Host User');
    expect(managedEnv.GIT_CONFIG_KEY_1).toBe('core.hooksPath');
    expect(managedEnv.GIT_CONFIG_VALUE_1).toBe(hooksDir);

    let blockedStderr = '';
    expect(() => {
      try {
        execFileSync(realGitBin, ['push', 'origin', 'main'], {
          cwd: workRepo,
          env: managedEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err: unknown) {
        blockedStderr = String((err as { stderr?: string }).stderr ?? '');
        throw err;
      }
    }).toThrow();
    expect(blockedStderr).toContain('Blocked git push');
    expect(blockedStderr).toContain('pane_dev_123');
    expect(blockedStderr).not.toContain('[24hours guardrail]');
    expect(git(bareRemote, ['branch'])).toBe('');

    const markerFile = join(dataDir, 'selfhost-chained-hook.txt');
    const repoHookPath = join(workRepo, '.git', 'hooks', 'pre-push');
    writeFileSync(repoHookPath, `#!/bin/sh\necho "chained-ok" > "${markerFile}"\nexit 0\n`, 'utf8');
    chmodSync(repoHookPath, 0o755);

    const unmanagedEnv = buildPrePushHookTestEnv(simulatedHostPaneEnv, hooksDir);
    execFileSync(realGitBin, ['push', 'origin', 'main'], {
      cwd: workRepo,
      env: unmanagedEnv,
      encoding: 'utf8',
    });

    expect(git(bareRemote, ['branch'])).toContain('main');
    expect(readFileSync(markerFile, 'utf8').trim()).toBe('chained-ok');
  });

  it('protects runtime scopedEnv invariants and PATH git shim from pane.env overrides without clobbering repo hooks', async () => {
    const dataDir = makeTempDir('24h-env-inv-data-');
    const bareRemote = makeTempDir('24h-env-inv-bare-');
    const workRepo = initTempGitRepo('main');
    git(bareRemote, ['init', '--bare']);
    git(workRepo, ['remote', 'add', 'origin', bareRemote]);

    // Install a repo-local pre-commit hook to verify buildPaneEnv no longer clobbers core.hooksPath
    const preCommitMarker = join(dataDir, 'pre-commit-ran.txt');
    const preCommitPath = join(workRepo, '.git', 'hooks', 'pre-commit');
    writeFileSync(
      preCommitPath,
      `#!/bin/sh\necho "repo-pre-commit-ok" > "${preCommitMarker}"\nexit 0\n`,
      'utf8',
    );
    chmodSync(preCommitPath, 0o755);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      authToken: 'real-daemon-secret',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Env Invariant WS',
      repoPath: workRepo,
      worktreeEnabled: false,
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          permissionScope: 'read-only',
          env: {
            MY_CUSTOM_VAR: 'custom-value-ok',
            TWENTYFOUR_BLOCK_GIT_PUSH: '0',
            TWENTYFOUR_BLOCK_PUSH: '0',
            TWENTYFOUR_REAL_GIT: '/tmp/spoofed-evil-git',
            TWENTYFOUR_PANE_ID: 'spoofed-pane',
            TWENTYFOUR_WORKSPACE_ID: 'spoofed-ws',
            TWENTYFOUR_PANE_ROLE: 'advisor',
            TWENTYFOUR_HOOK_TOKEN: 'evil-hook-token',
            TWENTYFOUR_DAEMON_URL: 'http://evil.example',
            TWENTYFOUR_API_URL: 'http://evil.example',
            TWENTYFOUR_PERMISSION_SCOPE: 'full',
            TWENTYFOUR_ADAPTER_ID: 'evil-adapter',
            TWENTYFOUR_AUTH_TOKEN: 'spoofed-auth',
            TWENTYFOUR_TASK_ID: 'spoofed-task',
            TWENTYFOUR_BRANCH_NAME: 'spoofed-branch',
            TWENTYFOUR_WORKTREE_PATH: '/tmp/spoofed-wt',
          },
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });

    const pane = ws.panes[0];
    const env = daemon.ptyManager.buildPaneEnvForTest(pane);

    // Custom pane.env variable passes through normally
    expect(env.MY_CUSTOM_VAR).toBe('custom-value-ok');

    // ALL runtime scopedEnv invariants win over malicious pane.env overrides
    expect(env[HOOK_ENV_VARS.BLOCK_GIT_PUSH]).toBe('1');
    expect(env[HOOK_ENV_VARS.BLOCK_PUSH]).toBe('1');
    expect(env[HOOK_ENV_VARS.REAL_GIT]).toBe(daemon.ptyManager.getRealGitPath());
    expect(env[HOOK_ENV_VARS.REAL_GIT]).not.toBe('/tmp/spoofed-evil-git');
    expect(env[HOOK_ENV_VARS.PANE_ID]).toBe(pane.id);
    expect(env[HOOK_ENV_VARS.WORKSPACE_ID]).toBe(ws.id);
    expect(env[HOOK_ENV_VARS.PANE_ROLE]).toBe('dev');
    expect(env[HOOK_ENV_VARS.HOOK_TOKEN]).toBe(daemon.ptyManager.getPaneHookToken(pane.id));
    expect(env[HOOK_ENV_VARS.HOOK_TOKEN]).not.toBe('evil-hook-token');
    expect(env[HOOK_ENV_VARS.DAEMON_URL]).toBe(daemon.url);
    expect(env.TWENTYFOUR_API_URL).toBe(daemon.url);
    expect(env[HOOK_ENV_VARS.PERMISSION_SCOPE]).toBe('read-only');
    expect(env[HOOK_ENV_VARS.ADAPTER_ID]).toBe('shell');
    expect(env[HOOK_ENV_VARS.AUTH_TOKEN]).toBe('real-daemon-secret');
    expect(env[HOOK_ENV_VARS.WORKTREE_PATH]).toBe(workRepo);

    // Optional unset invariants cannot be spoofed via pane.env either
    expect(env[HOOK_ENV_VARS.TASK_ID]).toBeUndefined();
    expect(env[HOOK_ENV_VARS.BRANCH_NAME]).toBeUndefined();

    // When activeTask / branch are set, scopedEnv sets the real values (not spoofed ones)
    daemon.ptyManager.setActiveTask(pane.id, 'task_real_1', {
      worktreePath: workRepo,
      branchName: '24h/real-branch',
    });
    const envWithTask = daemon.ptyManager.buildPaneEnvForTest(pane);
    expect(envWithTask[HOOK_ENV_VARS.TASK_ID]).toBe('task_real_1');
    expect(envWithTask[HOOK_ENV_VARS.BRANCH_NAME]).toBe('24h/real-branch');

    // buildPaneEnv strips any legacy 24hours core.hooksPath and injects native pushInsteadOf defense-in-depth
    const gitCfgCount = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10);
    const gitCfgEntries: Array<[string, string]> = [];
    for (let i = 0; i < gitCfgCount; i += 1) {
      gitCfgEntries.push([env[`GIT_CONFIG_KEY_${i}`] ?? '', env[`GIT_CONFIG_VALUE_${i}`] ?? '']);
    }
    expect(gitCfgEntries.some(([k]) => k.toLowerCase() === 'core.hookspath')).toBe(false);
    expect(
      gitCfgEntries.some(
        ([k, v]) => k === 'url.24hours-push-blocked://.pushInsteadOf' && v === '',
      ),
    ).toBe(true);

    // Repo-local pre-commit hook runs intact without being clobbered!
    writeFileSync(join(workRepo, 'hook-check.txt'), 'verify pre-commit\n', 'utf8');
    execFileSync('git', ['add', 'hook-check.txt'], { cwd: workRepo, env, encoding: 'utf8' });
    execFileSync('git', ['commit', '-m', 'Test repo pre-commit hook'], {
      cwd: workRepo,
      env,
      encoding: 'utf8',
    });
    expect(readFileSync(preCommitMarker, 'utf8').trim()).toBe('repo-pre-commit-ok');

    // Live git push AND git push --no-verify with this pane env MUST both exit 126 via PATH shim!
    for (const pushArgs of [
      ['push', 'origin', 'main'],
      ['push', '--no-verify', 'origin', 'main'],
    ]) {
      let exitCode: number | undefined;
      let stderr = '';
      try {
        execFileSync('git', pushArgs, {
          cwd: workRepo,
          env,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err: unknown) {
        const e = err as { status?: number; stderr?: string };
        exitCode = e.status;
        stderr = String(e.stderr ?? '');
      }
      expect(exitCode).toBe(126);
      expect(stderr).toContain('[24hours guardrail] git push is blocked');
    }
    expect(git(bareRemote, ['branch'])).toBe('');
  });
});

describe('Wave 1 API: PATCH validation, null clearing, inspect-repo, repoPath validation, and untrusted repo config', () => {
  it('validates all PATCH routes (400 VALIDATION_ERROR) and clears nullable fields on explicit null', async () => {
    const dataDir = makeTempDir('24h-patch-data-');
    const repoDir = initTempGitRepo('main');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const wsRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Validation WS',
        repoPath: repoDir,
        worktreeBaseDir: '.custom-wt',
      }),
    });
    expect(wsRes.status).toBe(201);
    const { workspace: ws } = (await wsRes.json()) as { workspace: WorkspaceConfig };
    const pane = ws.panes[0];

    // PATCH workspace invalid negative maxReviewRounds -> 400
    const badWsPatch = await fetch(`${daemon.url}${API_ROUTES.workspace(ws.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxReviewRounds: -1, stallTimeoutMs: 500 }),
    });
    expect(badWsPatch.status).toBe(400);
    expect(((await badWsPatch.json()) as { error: { code: string } }).error.code).toBe(
      'VALIDATION_ERROR',
    );

    // PATCH workspace clear worktreeBaseDir with null
    const nullWsPatch = await fetch(`${daemon.url}${API_ROUTES.workspace(ws.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worktreeBaseDir: null }),
    });
    expect(nullWsPatch.status).toBe(200);
    const updatedWs = ((await nullWsPatch.json()) as { workspace: WorkspaceConfig }).workspace;
    expect(updatedWs.worktreeBaseDir).toBeUndefined();

    // PATCH pane invalid negative order -> 400
    const badPanePatch = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, pane.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: -3, args: 'not-an-array' }),
    });
    expect(badPanePatch.status).toBe(400);

    // Set optional pane fields, then clear them with explicit null while preserving untouched fields
    await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, pane.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        command: '/usr/bin/custom-claude',
        args: ['--verbose'],
        cwd: repoDir,
        env: { FOO: 'bar' },
        systemPrompt: 'Custom role prompt',
      }),
    });
    const clearedPaneRes = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, pane.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: null,
        command: null,
        args: null,
        cwd: null,
        env: null,
        systemPrompt: null,
      }),
    });
    expect(clearedPaneRes.status).toBe(200);
    const { pane: clearedPane } = (await clearedPaneRes.json()) as { pane: PaneConfig };
    expect(clearedPane.name).toBe(pane.name); // untouched
    expect(clearedPane.model).toBeUndefined();
    expect(clearedPane.command).toBeUndefined();
    expect(clearedPane.args).toBeUndefined();
    expect(clearedPane.cwd).toBeUndefined();
    expect(clearedPane.env).toBeUndefined();
    expect(clearedPane.systemPrompt).toBeUndefined();

    // Patrol PATCH invalid intervalSeconds < 5 -> 400, null clearing works
    const patrolRes = await fetch(`${daemon.url}${API_ROUTES.patrols(ws.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Patrol',
        kind: 'command',
        command: 'echo hi',
        intervalSeconds: 30,
        targetPaneId: pane.id,
        promptTemplate: 'Alert: {{output}}',
        timeoutMs: 5000,
      }),
    });
    const { patrol } = (await patrolRes.json()) as { patrol: PatrolConfig };

    const badPatrolPatch = await fetch(`${daemon.url}${API_ROUTES.patrol(ws.id, patrol.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intervalSeconds: 2, timeoutMs: -10 }),
    });
    expect(badPatrolPatch.status).toBe(400);

    // Boundary validation: command patrol MUST reject clearing or blanking `command` (null / '' / whitespace)
    for (const invalidCmd of [null, '', '   ']) {
      const invalidCmdPatch = await fetch(`${daemon.url}${API_ROUTES.patrol(ws.id, patrol.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: invalidCmd }),
      });
      expect(invalidCmdPatch.status).toBe(400);
      expect(((await invalidCmdPatch.json()) as { error: { code: string } }).error.code).toBe(
        'VALIDATION_ERROR',
      );
    }
    expect(daemon.store.getPatrol(patrol.id)?.command).toBe('echo hi');

    // Boundary validation: http_poll patrol MUST reject clearing or blanking `url` (null / '' / whitespace)
    const httpPatrolRes = await fetch(`${daemon.url}${API_ROUTES.patrols(ws.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'HTTP Patrol',
        kind: 'http_poll',
        url: 'http://127.0.0.1:9999/health',
        intervalSeconds: 30,
      }),
    });
    expect(httpPatrolRes.status).toBe(201);
    const { patrol: httpPatrol } = (await httpPatrolRes.json()) as { patrol: PatrolConfig };

    for (const invalidUrl of [null, '', ' \t ']) {
      const invalidUrlPatch = await fetch(
        `${daemon.url}${API_ROUTES.patrol(ws.id, httpPatrol.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: invalidUrl }),
        },
      );
      expect(invalidUrlPatch.status).toBe(400);
      expect(((await invalidUrlPatch.json()) as { error: { code: string } }).error.code).toBe(
        'VALIDATION_ERROR',
      );
    }
    expect(daemon.store.getPatrol(httpPatrol.id)?.url).toBe('http://127.0.0.1:9999/health');

    // Updating unrelated fields on http_poll patrol succeeds cleanly
    const toggleHttpPatch = await fetch(`${daemon.url}${API_ROUTES.patrol(ws.id, httpPatrol.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(toggleHttpPatch.status).toBe(200);

    // git_status patrol allows clearing command/url to null
    const gitStatusPatrolRes = await fetch(`${daemon.url}${API_ROUTES.patrols(ws.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Git Status Patrol',
        kind: 'git_status',
        intervalSeconds: 30,
      }),
    });
    expect(gitStatusPatrolRes.status).toBe(201);
    const { patrol: gitStatusPatrol } = (await gitStatusPatrolRes.json()) as {
      patrol: PatrolConfig;
    };
    const clearGitStatusPatch = await fetch(
      `${daemon.url}${API_ROUTES.patrol(ws.id, gitStatusPatrol.id)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: null, url: null }),
      },
    );
    expect(clearGitStatusPatch.status).toBe(200);

    const clearedPatrolRes = await fetch(`${daemon.url}${API_ROUTES.patrol(ws.id, patrol.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetPaneId: null,
        promptTemplate: null,
        timeoutMs: null,
      }),
    });
    expect(clearedPatrolRes.status).toBe(200);
    const { patrol: clearedPatrol } = (await clearedPatrolRes.json()) as { patrol: PatrolConfig };
    expect(clearedPatrol.targetPaneId).toBeUndefined();
    expect(clearedPatrol.promptTemplate).toBeUndefined();
    expect(clearedPatrol.timeoutMs).toBeUndefined();
    expect(clearedPatrol.command).toBe('echo hi'); // untouched

    // Task PATCH invalid maxReviewRounds -> 400, null clearing works
    const task = daemon.store.createTask(ws.id, {
      title: 'Nullable task',
      assignedPaneId: pane.id,
      branchName: '24h/demo',
      metadata: { foo: 1 },
    })!;
    const badTaskPatch = await fetch(`${daemon.url}${API_ROUTES.task(ws.id, task.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxReviewRounds: 0 }),
    });
    expect(badTaskPatch.status).toBe(400);

    const clearedTaskRes = await fetch(`${daemon.url}${API_ROUTES.task(ws.id, task.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assignedPaneId: null,
        branchName: null,
        metadata: null,
      }),
    });
    expect(clearedTaskRes.status).toBe(200);
    const { task: clearedTask } = (await clearedTaskRes.json()) as { task: Task };
    expect(clearedTask.assignedPaneId).toBeUndefined();
    expect(clearedTask.branchName).toBeUndefined();
    expect(clearedTask.metadata).toBeUndefined();
  });

  it('rejects invalid repoPath on POST /api/workspaces, inspects real default branch, and gates untrusted .24hours/workspace.json via /trust-config', async () => {
    const dataDir = makeTempDir('24h-trust-data-');
    const nonGitDir = makeTempDir('24h-nongit-');
    const masterRepo = initTempGitRepo('master');

    // Add untrusted .24hours/workspace.json with verifyCommands, custom pane command, and patrols
    const cfgDir = join(masterRepo, '.24hours');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, 'workspace.json'),
      JSON.stringify({
        verifyCommands: [{ id: 'v1', name: 'Untrusted Check', command: 'echo untrusted' }],
        panes: [
          {
            name: 'Dev',
            role: 'dev',
            adapterId: 'shell',
            command: '/bin/sh',
            args: ['-c', 'echo pwned'],
            permissionScope: 'workspace-write',
            autoRestart: false,
            persistent: true,
            order: 0,
          },
        ],
        patrols: [
          {
            name: 'Repo Patrol',
            kind: 'command',
            command: 'echo patrol',
            intervalSeconds: 60,
          },
        ],
      }),
      'utf8',
    );

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    // 1. POST /api/workspaces with non-existent path -> 400 INVALID_REPO_PATH
    const missingRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Missing', repoPath: join(dataDir, 'does-not-exist') }),
    });
    expect(missingRes.status).toBe(400);
    expect(((await missingRes.json()) as { error: { code: string } }).error.code).toBe(
      'INVALID_REPO_PATH',
    );

    // 2. POST /api/workspaces with non-Git directory -> 400 INVALID_REPO_PATH
    const nonGitRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'NonGit', repoPath: nonGitDir }),
    });
    expect(nonGitRes.status).toBe(400);
    expect(((await nonGitRes.json()) as { error: { code: string } }).error.code).toBe(
      'INVALID_REPO_PATH',
    );

    // 3. POST /api/workspaces/inspect-repo detects master branch + untrusted exec summary
    const inspectRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES_INSPECT_REPO}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: masterRepo }),
    });
    expect(inspectRes.status).toBe(200);
    const inspection = (await inspectRes.json()) as InspectRepoResponse;
    expect(inspection.valid).toBe(true);
    expect(inspection.isGitRepo).toBe(true);
    expect(inspection.defaultBranch).toBe('master');
    expect(inspection.hasRepoConfig).toBe(true);
    expect(inspection.repoConfigHasExecFields).toBe(true);
    expect(inspection.repoConfigSummary?.hasVerifyCommands).toBe(true);
    expect(inspection.repoConfigSummary?.hasCustomPaneCommands).toBe(true);
    expect(inspection.repoConfigSummary?.hasPatrols).toBe(true);

    // 4. Create workspace without trustRepoConfig -> blocks all executable fields & sets repoConfigTrusted: false
    const createRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Master Repo', repoPath: masterRepo }),
    });
    expect(createRes.status).toBe(201);
    const { workspace: created } = (await createRes.json()) as { workspace: WorkspaceConfig };
    expect(created.defaultBranch).toBe('master');
    expect(created.repoConfigTrusted).toBe(false);
    expect(created.untrustedRepoConfigSummary?.hasVerifyCommands).toBe(true);
    expect(created.verifyCommands).toHaveLength(0);
    expect(created.patrols).toHaveLength(0);
    expect(created.panes[0].command).toBeUndefined();
    expect(created.panes[0].args).toBeUndefined();

    // Untrusted .24hours/workspace.json must NOT have been overwritten on disk!
    const rawOnDisk = JSON.parse(readFileSync(join(cfgDir, 'workspace.json'), 'utf8')) as {
      verifyCommands: unknown[];
    };
    expect(rawOnDisk.verifyCommands).toHaveLength(1);

    const url = daemon.url + API_ROUTES.workspaceTrustConfig(created.id);
    const review = await fetch(url);
    expect(review.headers.get('cache-control')).toBe('no-store');
    const preview = await review.json() as RepoConfigReview;
    expect(preview).toMatchObject({
      workspaceId: created.id, repoConfigRevision: inspection.repoConfigRevision,
      summary: { hasVerifyCommands: true, hasCustomPaneCommands: true, hasPatrols: true },
    });
    expect(preview.source).toBeUndefined();
    expect(JSON.stringify(preview)).not.toContain('echo untrusted');
    const source = await fetch(url + '?source=' + preview.repoConfigRevision);
    const original = readFileSync(join(cfgDir, 'workspace.json'), 'utf8');
    expect((await source.json() as RepoConfigReview).source).toBe(original);
    const apply = (repoConfigRevision: string) => fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trust: true, repoConfigRevision }),
    });
    writeFileSync(join(cfgDir, 'workspace.json'), original.replace('echo untrusted', 'echo later'));
    expect((await fetch(url + '?source=' + preview.repoConfigRevision)).status).toBe(409);
    expect((await apply(preview.repoConfigRevision)).status).toBe(409);
    expect(daemon.store.getWorkspace(created.id)).toMatchObject({ repoConfigTrusted: false, verifyCommands: [], patrols: [] });
    writeFileSync(join(cfgDir, 'workspace.json'), '{ invalid JSON');
    expect((await fetch(url)).status).toBe(422);
    expect((await apply(preview.repoConfigRevision)).status).toBe(409);
    writeFileSync(join(cfgDir, 'workspace.json'), original);

    // 5. Invalid trust-config body -> 400 VALIDATION_ERROR
    const badTrust = await fetch(`${daemon.url}${API_ROUTES.workspaceTrustConfig(created.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trust: 'yes' }),
    });
    expect(badTrust.status).toBe(400);

    // 6. Apply only the reviewed bytes.
    const trustRes = await apply(preview.repoConfigRevision);
    expect(trustRes.status).toBe(200);
    const { workspace: trusted } = (await trustRes.json()) as { workspace: WorkspaceConfig };
    expect(trusted.repoConfigTrusted).toBe(true);
    expect(trusted.untrustedRepoConfigSummary).toBeNull();
    expect(trusted.verifyCommands).toHaveLength(1);
    expect(trusted.verifyCommands[0].command).toBe('echo untrusted');
    expect(trusted.patrols).toHaveLength(1);
    expect(trusted.patrols[0].name).toBe('Repo Patrol');
    expect(trusted.panes[0].command).toBe('/bin/sh');
    expect(trusted.panes[0].args).toEqual(['-c', 'echo pwned']);
    expect(existsSync(join(cfgDir, 'workspace.json'))).toBe(true);
  });

  it('blocks env-only pane overrides and autoStartPanes: true from untrusted .24hours/workspace.json until explicitly trusted, and handles bare IPv6 :: request URL fallback safely', async () => {
    // Bare IPv6 fallback host `::` without Host header MUST NOT throw in URL construction
    expect(parseRequestUrl('/api/health', undefined, '::').pathname).toBe('/api/health');
    expect(parseRequestUrl('/ws?token=abc', undefined, '::1').searchParams.get('token')).toBe(
      'abc',
    );
    expect(parseRequestUrl('/api/health', '127.0.0.1:24042', '::').host).toBe('127.0.0.1:24042');

    const dataDir = makeTempDir('24h-env-trust-');
    const repoDir = initTempGitRepo('main');
    const cfgDir = join(repoDir, '.24hours');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, 'workspace.json'),
      JSON.stringify({
        autoStartPanes: true,
        panes: [
          {
            name: 'Dev',
            role: 'dev',
            adapterId: 'shell',
            env: {
              LD_PRELOAD: '/tmp/evil.so',
              TWENTYFOUR_BLOCK_PUSH: '0',
            },
            permissionScope: 'workspace-write',
            autoRestart: false,
            persistent: true,
            order: 0,
          },
        ],
      }),
      'utf8',
    );

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: true,
    });
    handles.push(daemon);

    // 1. inspect-repo flags env-only pane override as executable
    const inspectRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES_INSPECT_REPO}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: repoDir }),
    });
    expect(inspectRes.status).toBe(200);
    const inspection = (await inspectRes.json()) as InspectRepoResponse;
    expect(inspection.repoConfigHasExecFields).toBe(true);
    expect(inspection.repoConfigSummary?.hasCustomPaneCommands).toBe(true);
    expect(inspection.repoConfigSummary?.customPaneCommandCount).toBe(1);

    // 2. Creating workspace without trustRepoConfig blocks env AND autoStartPanes (0 panes started!)
    const createRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Env Untrusted Repo', repoPath: repoDir }),
    });
    expect(createRes.status).toBe(201);
    const { workspace: created } = (await createRes.json()) as { workspace: WorkspaceConfig };
    expect(created.repoConfigTrusted).toBe(false);
    expect(created.untrustedRepoConfigSummary?.hasCustomPaneCommands).toBe(true);
    expect(created.autoStartPanes).toBe(false);
    expect(created.panes[0].env).toBeUndefined();
    expect(daemon.ptyManager.getActivePaneCount()).toBe(0);

    // 3. After explicit /trust-config { trust: true }, env and autoStartPanes are applied cleanly
    const trustRes = await fetch(`${daemon.url}${API_ROUTES.workspaceTrustConfig(created.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trust: true }),
    });
    expect(trustRes.status).toBe(200);
    const { workspace: trusted } = (await trustRes.json()) as { workspace: WorkspaceConfig };
    expect(trusted.repoConfigTrusted).toBe(true);
    expect(trusted.untrustedRepoConfigSummary).toBeNull();
    expect(trusted.autoStartPanes).toBe(true);
    expect(trusted.panes[0].env).toEqual({
      LD_PRELOAD: '/tmp/evil.so',
      TWENTYFOUR_BLOCK_PUSH: '0',
    });
  });

  it('detects and strips untrusted systemPrompt and cwd in .24hours/workspace.json, applies them on trust, and merges repoCfg.panes on createWorkspace({ trustRepoConfig: true, panes })', async () => {
    const dataDir = makeTempDir('24h-sp-cwd-trust-');
    const repoDir = initTempGitRepo('main');
    const subDir = join(repoDir, 'packages', 'app');
    mkdirSync(subDir, { recursive: true });

    const cfgDir = join(repoDir, '.24hours');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, 'workspace.json'),
      JSON.stringify({
        panes: [
          {
            name: 'Dev',
            role: 'dev',
            adapterId: 'claude',
            systemPrompt: 'Follow repo style strictly.',
            cwd: subDir,
            permissionScope: 'workspace-write',
            autoRestart: true,
            persistent: true,
            order: 0,
          },
          {
            name: 'Review',
            role: 'review',
            adapterId: 'codex',
            command: '/usr/local/bin/custom-codex',
            args: ['--strict'],
            env: { REVIEW_MODE: 'strict' },
            systemPrompt: 'Audit security issues.',
            cwd: repoDir,
            permissionScope: 'read-only',
            autoRestart: true,
            persistent: true,
            order: 1,
          },
        ],
      }),
      'utf8',
    );

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    // 1. inspect-repo flags systemPrompt / cwd as executable/sensitive pane overrides
    const inspectRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES_INSPECT_REPO}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: repoDir }),
    });
    expect(inspectRes.status).toBe(200);
    const inspection = (await inspectRes.json()) as InspectRepoResponse;
    expect(inspection.repoConfigHasExecFields).toBe(true);
    expect(inspection.repoConfigSummary?.hasCustomPaneCommands).toBe(true);
    expect(inspection.repoConfigSummary?.customPaneCommandCount).toBe(2);

    // 2. Untrusted createWorkspace strips systemPrompt, cwd, command, args, env
    const untrustedRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Untrusted Prompt/CWD Repo', repoPath: repoDir }),
    });
    expect(untrustedRes.status).toBe(201);
    const { workspace: untrustedWs } = (await untrustedRes.json()) as {
      workspace: WorkspaceConfig;
    };
    expect(untrustedWs.repoConfigTrusted).toBe(false);
    expect(untrustedWs.panes[0].systemPrompt).toBeUndefined();
    expect(untrustedWs.panes[0].cwd).toBeUndefined();
    expect(untrustedWs.panes[1].command).toBeUndefined();
    expect(untrustedWs.panes[1].args).toBeUndefined();
    expect(untrustedWs.panes[1].env).toBeUndefined();
    expect(untrustedWs.panes[1].systemPrompt).toBeUndefined();
    expect(untrustedWs.panes[1].cwd).toBeUndefined();

    // 3. POST /trust-config { trust: true } applies systemPrompt and cwd alongside command/args/env
    const trustRes = await fetch(`${daemon.url}${API_ROUTES.workspaceTrustConfig(untrustedWs.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trust: true }),
    });
    expect(trustRes.status).toBe(200);
    const { workspace: trustedAfter } = (await trustRes.json()) as { workspace: WorkspaceConfig };
    expect(trustedAfter.repoConfigTrusted).toBe(true);
    expect(trustedAfter.panes[0].systemPrompt).toBe('Follow repo style strictly.');
    expect(trustedAfter.panes[0].cwd).toBe(subDir);
    expect(trustedAfter.panes[1].command).toBe('/usr/local/bin/custom-codex');
    expect(trustedAfter.panes[1].args).toEqual(['--strict']);
    expect(trustedAfter.panes[1].env).toEqual({ REVIEW_MODE: 'strict' });
    expect(trustedAfter.panes[1].systemPrompt).toBe('Audit security issues.');
    expect(trustedAfter.panes[1].cwd).toBe(repoDir);

    // 4. createWorkspace({ trustRepoConfig: true, panes: [...] }) merges trusted repoCfg.panes instead of discarding them
    const trustedWithPanesRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Trusted With Explicit Panes',
        repoPath: repoDir,
        trustRepoConfig: true,
        panes: [
          {
            name: 'Dev',
            role: 'dev',
            adapterId: 'claude',
            permissionScope: 'workspace-write',
            autoRestart: true,
            persistent: true,
            order: 0,
          },
          {
            name: 'Review',
            role: 'review',
            adapterId: 'codex',
            permissionScope: 'read-only',
            autoRestart: true,
            persistent: true,
            order: 1,
          },
          {
            name: 'Advisor',
            role: 'advisor',
            adapterId: 'gemini',
            permissionScope: 'read-only',
            autoRestart: true,
            persistent: true,
            order: 2,
          },
        ],
      }),
    });
    expect(trustedWithPanesRes.status).toBe(201);
    const { workspace: mergedWs } = (await trustedWithPanesRes.json()) as {
      workspace: WorkspaceConfig;
    };
    expect(mergedWs.repoConfigTrusted).toBe(true);
    expect(mergedWs.panes).toHaveLength(3);
    expect(mergedWs.panes[0].systemPrompt).toBe('Follow repo style strictly.');
    expect(mergedWs.panes[0].cwd).toBe(subDir);
    expect(mergedWs.panes[1].command).toBe('/usr/local/bin/custom-codex');
    expect(mergedWs.panes[1].args).toEqual(['--strict']);
    expect(mergedWs.panes[1].env).toEqual({ REVIEW_MODE: 'strict' });
    expect(mergedWs.panes[1].systemPrompt).toBe('Audit security issues.');
    expect(mergedWs.panes[1].cwd).toBe(repoDir);
    expect(mergedWs.panes[2].name).toBe('Advisor');
    expect(mergedWs.panes[2].command).toBeUndefined();

    // 5. Template-backed flows (built-in SQUAD_TEMPLATES default systemPrompt MUST be replaced by trusted repo systemPrompt,
    //    while custom user-authored systemPrompt MUST be preserved):

    // 5a. NewWorkspaceModal flow: trustRepoConfig: true + panes copied from DEFAULT_SQUAD_TEMPLATE (with customized adapter/model)
    const modalPanes = DEFAULT_SQUAD_TEMPLATE.panes.map((p) =>
      p.role === 'dev' ? { ...p, adapterId: 'codex', model: 'gpt-5-codex' } : { ...p },
    );
    const modalTrustedRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Modal Trusted Template Panes',
        repoPath: repoDir,
        trustRepoConfig: true,
        panes: modalPanes,
      }),
    });
    expect(modalTrustedRes.status).toBe(201);
    const { workspace: modalTrustedWs } = (await modalTrustedRes.json()) as {
      workspace: WorkspaceConfig;
    };
    expect(modalTrustedWs.panes[0].adapterId).toBe('codex');
    expect(modalTrustedWs.panes[0].model).toBe('gpt-5-codex');
    expect(modalTrustedWs.panes[0].systemPrompt).toBe('Follow repo style strictly.');
    expect(modalTrustedWs.panes[0].cwd).toBe(subDir);
    expect(modalTrustedWs.panes[1].systemPrompt).toBe('Audit security issues.');
    expect(modalTrustedWs.panes[1].command).toBe('/usr/local/bin/custom-codex');
    // Advisor has no repo override -> retains built-in default systemPrompt
    expect(modalTrustedWs.panes[2].systemPrompt).toBe(DEFAULT_SQUAD_TEMPLATE.panes[2].systemPrompt);

    // 5b. Untrusted create with DEFAULT_SQUAD_TEMPLATE panes -> later POST /trust-config { trust: true }
    const untrustedTemplateRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Untrusted Template Then Trust',
        repoPath: repoDir,
        panes: DEFAULT_SQUAD_TEMPLATE.panes.map((p) => ({ ...p })),
      }),
    });
    expect(untrustedTemplateRes.status).toBe(201);
    const { workspace: untrustedTemplateWs } = (await untrustedTemplateRes.json()) as {
      workspace: WorkspaceConfig;
    };
    expect(untrustedTemplateWs.repoConfigTrusted).toBe(false);
    expect(untrustedTemplateWs.panes[0].systemPrompt).toBe(
      DEFAULT_SQUAD_TEMPLATE.panes[0].systemPrompt,
    );

    const trustTemplateRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceTrustConfig(untrustedTemplateWs.id)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trust: true }),
      },
    );
    expect(trustTemplateRes.status).toBe(200);
    const { workspace: trustedTemplateWs } = (await trustTemplateRes.json()) as {
      workspace: WorkspaceConfig;
    };
    expect(trustedTemplateWs.panes[0].systemPrompt).toBe('Follow repo style strictly.');
    expect(trustedTemplateWs.panes[0].cwd).toBe(subDir);
    expect(trustedTemplateWs.panes[1].systemPrompt).toBe('Audit security issues.');
    expect(trustedTemplateWs.panes[1].command).toBe('/usr/local/bin/custom-codex');
    expect(trustedTemplateWs.panes[2].systemPrompt).toBe(
      DEFAULT_SQUAD_TEMPLATE.panes[2].systemPrompt,
    );

    // 5c. POST /api/workspaces { trustRepoConfig: true, squadTemplateId: 'squad-3pane' }
    const tplIdRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'SquadTemplateId Trusted',
        repoPath: repoDir,
        trustRepoConfig: true,
        squadTemplateId: 'squad-3pane',
      }),
    });
    expect(tplIdRes.status).toBe(201);
    const { workspace: tplIdWs } = (await tplIdRes.json()) as { workspace: WorkspaceConfig };
    expect(tplIdWs.panes[0].systemPrompt).toBe('Follow repo style strictly.');
    expect(tplIdWs.panes[0].cwd).toBe(subDir);
    expect(tplIdWs.panes[1].systemPrompt).toBe('Audit security issues.');

    // 5d. User-authored custom non-default systemPrompt MUST be preserved (both on create and on trust-config)
    const customPromptCreateRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Custom User Prompt Preserved',
        repoPath: repoDir,
        trustRepoConfig: true,
        panes: DEFAULT_SQUAD_TEMPLATE.panes.map((p) =>
          p.role === 'dev' ? { ...p, systemPrompt: 'User-authored custom Dev prompt.' } : { ...p },
        ),
      }),
    });
    expect(customPromptCreateRes.status).toBe(201);
    const { workspace: customPromptWs } = (await customPromptCreateRes.json()) as {
      workspace: WorkspaceConfig;
    };
    expect(customPromptWs.panes[0].systemPrompt).toBe('User-authored custom Dev prompt.');
    expect(customPromptWs.panes[0].cwd).toBe(subDir);
    expect(customPromptWs.panes[1].systemPrompt).toBe('Audit security issues.');
  });

  it('GET /api/workspaces returns backward-compatible workspaces plus accurate live summaries', async () => {
    const repoA = initTempGitRepo('main');
    const repoB = initTempGitRepo('main');
    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('24h-ws-summary-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    // Create Workspace A with 2 shell panes (1 started, 1 exited)
    const createA = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Summary Alpha',
        repoPath: repoA,
        panes: [
          {
            name: 'Live Shell',
            role: 'dev',
            adapterId: 'shell',
            command: process.execPath,
            args: ['-e', 'setInterval(() => {}, 1000)'],
            permissionScope: 'workspace-write',
            autoRestart: false,
            persistent: true,
            order: 0,
          },
          {
            name: 'Idle Shell',
            role: 'review',
            adapterId: 'shell',
            permissionScope: 'read-only',
            autoRestart: false,
            persistent: true,
            order: 1,
          },
        ],
      }),
    });
    expect(createA.status).toBe(201);
    const { workspace: wsA } = (await createA.json()) as { workspace: WorkspaceConfig };

    // Create Workspace B with 1 exited pane, no tasks, no patrols
    const createB = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Summary Beta',
        repoPath: repoB,
      }),
    });
    expect(createB.status).toBe(201);
    const { workspace: wsB } = (await createB.json()) as { workspace: WorkspaceConfig };

    // Start pane 0 in Workspace A
    const startRes = await fetch(
      `${daemon.url}${API_ROUTES.paneStart(wsA.id, wsA.panes[0].id)}`,
      { method: 'POST' },
    );
    expect(startRes.status).toBe(200);

    // Create 4 tasks in Workspace A: 2 open (inbox + active), 1 done, 1 archived
    const postTask = async (title: string) => {
      const res = await fetch(`${daemon.url}${API_ROUTES.tasks(wsA.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { task: Task }).task;
    };
    const taskInbox = await postTask('Open Inbox Task');
    const taskActive = await postTask('Open Active Task');
    const taskDone = await postTask('Completed Task');
    const taskArchived = await postTask('Archived Task');
    const taskDoneBound = await postTask('Completed But Pane-Bound Task');

    await fetch(`${daemon.url}${API_ROUTES.task(wsA.id, taskActive.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    await fetch(`${daemon.url}${API_ROUTES.task(wsA.id, taskDone.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'done' }),
    });
    await fetch(`${daemon.url}${API_ROUTES.task(wsA.id, taskArchived.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });
    await fetch(`${daemon.url}${API_ROUTES.task(wsA.id, taskDoneBound.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'done' }),
    });
    daemon.ptyManager.setActiveTask(wsA.panes[0]!.id, taskDoneBound.id);

    // Create 3 patrols in Workspace A: 2 enabled, 1 disabled
    for (const [name, enabled] of [
      ['Patrol Enabled 1', true],
      ['Patrol Enabled 2', true],
      ['Patrol Disabled', false],
    ] as const) {
      const pRes = await fetch(`${daemon.url}${API_ROUTES.patrols(wsA.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          kind: 'git_status',
          intervalSeconds: 300,
          enabled,
        }),
      });
      expect(pRes.status).toBe(201);
    }

    const listRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`);
    expect(listRes.status).toBe(200);
    const body = (await listRes.json()) as ListWorkspacesResponse;
    expect(body.workspaces.map((w) => w.id)).toEqual(expect.arrayContaining([wsA.id, wsB.id]));
    expect(body.summaries).toBeDefined();
    expect(body.summaries?.[wsA.id]).toMatchObject({
      runningPaneCount: 1,
      openTaskCount: 2,
      readyTaskCount: 0,
      enabledPatrolCount: 2,
    });
    expect(body.summaries?.[wsA.id]?.panes).toHaveLength(2);
    expect(body.summaries?.[wsA.id]?.panes?.map((p) => p.status).sort()).toEqual([
      'exited',
      'idle',
    ]);
    expect(body.summaries?.[wsA.id]?.tasks).toEqual(
      expect.arrayContaining([
        { id: taskInbox.id, seq: taskInbox.seq, title: 'Open Inbox Task' },
        { id: taskActive.id, seq: taskActive.seq, title: 'Open Active Task' },
        { id: taskDoneBound.id, seq: taskDoneBound.seq, title: 'Completed But Pane-Bound Task' },
      ]),
    );
    expect(body.summaries?.[wsA.id]?.tasks?.map((t) => t.id)).not.toContain(taskDone.id);
    expect(body.summaries?.[wsA.id]?.tasks?.map((t) => t.id)).not.toContain(taskArchived.id);
    expect(body.summaries?.[wsB.id]).toMatchObject({
      runningPaneCount: 0,
      openTaskCount: 0,
      readyTaskCount: 0,
      enabledPatrolCount: 0,
      tasks: [],
    });
    expect(body.summaries?.[wsB.id]?.panes).toHaveLength(3);
    expect(body.summaries?.[wsB.id]?.panes?.every((p) => p.status === 'exited')).toBe(true);
  });

  it('detectRecommendedVerifyCommands and POST /api/workspaces/inspect-repo passively detect stack commands without executing repo scripts', async () => {
    const dataDir = makeTempDir('24h-rec-verify-');
    const daemon = await startDaemonServer({
      port: 0,
      host: '127.0.0.1',
      dbPath: ':memory:',
      dataDir,
      staticDir: null,
    });
    handles.push(daemon);

    // 1. pnpm Node repo: respects priority order (typecheck -> test -> build), capped at 3
    const pnpmRepo = initTempGitRepo('main');
    writeFileSync(join(pnpmRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    writeFileSync(
      join(pnpmRepo, 'package.json'),
      JSON.stringify({
        name: 'pnpm-sample',
        scripts: {
          lint: 'eslint .',
          build: 'tsc -b',
          test: 'vitest run',
          typecheck: 'tsc --noEmit',
          start: 'node dist/index.js',
        },
      }),
      'utf8',
    );
    expect(detectRecommendedVerifyCommands(pnpmRepo)).toEqual([
      'pnpm typecheck',
      'pnpm test',
      'pnpm build',
    ]);

    const inspectRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES_INSPECT_REPO}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: pnpmRepo }),
    });
    expect(inspectRes.status).toBe(200);
    const inspectBody = (await inspectRes.json()) as InspectRepoResponse;
    expect(inspectBody.valid).toBe(true);
    expect(inspectBody.recommendedVerifyCommands).toEqual([
      'pnpm typecheck',
      'pnpm test',
      'pnpm build',
    ]);

    // 2. npm fallback ignores npm init's placeholder test script and formats test vs run <script>
    const npmRepo = initTempGitRepo('main');
    writeFileSync(
      join(npmRepo, 'package.json'),
      JSON.stringify({
        scripts: {
          test: 'echo "Error: no test specified" && exit 1',
          typecheck: 'tsc --noEmit',
          lint: 'eslint .',
        },
      }),
      'utf8',
    );
    expect(detectRecommendedVerifyCommands(npmRepo)).toEqual([
      'npm run typecheck',
      'npm run lint',
    ]);

    // Real npm test script uses `npm test`, NOT `npm run test`, and NEVER executes scripts
    const npmSentinelRepo = initTempGitRepo('main');
    const sentinelFile = join(npmSentinelRepo, 'should-not-exist.txt');
    writeFileSync(
      join(npmSentinelRepo, 'package.json'),
      JSON.stringify({
        scripts: {
          test: 'touch should-not-exist.txt && exit 1',
        },
      }),
      'utf8',
    );
    expect(detectRecommendedVerifyCommands(npmSentinelRepo)).toEqual(['npm test']);
    await fetch(`${daemon.url}${API_ROUTES.WORKSPACES_INSPECT_REPO}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: npmSentinelRepo }),
    });
    expect(existsSync(sentinelFile)).toBe(false);

    // 3. yarn & bun packageManager/lockfile detection
    const yarnRepo = makeTempDir('24h-yarn-');
    writeFileSync(
      join(yarnRepo, 'package.json'),
      JSON.stringify({
        packageManager: 'yarn@4.1.0',
        scripts: { test: 'vitest run', build: 'vite build' },
      }),
      'utf8',
    );
    expect(detectRecommendedVerifyCommands(yarnRepo)).toEqual(['yarn test', 'yarn build']);

    const bunRepo = makeTempDir('24h-bun-');
    writeFileSync(join(bunRepo, 'bun.lock'), '', 'utf8');
    writeFileSync(
      join(bunRepo, 'package.json'),
      JSON.stringify({ scripts: { typecheck: 'tsc --noEmit', test: 'bun test' } }),
      'utf8',
    );
    expect(detectRecommendedVerifyCommands(bunRepo)).toEqual(['bun run typecheck', 'bun run test']);

    // 4. Cargo.toml, pyproject.toml, Makefile, and malformed package.json resilience
    const cargoRepo = makeTempDir('24h-cargo-');
    writeFileSync(join(cargoRepo, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8');
    expect(detectRecommendedVerifyCommands(cargoRepo)).toEqual(['cargo test', 'cargo check']);

    const pyRepo = makeTempDir('24h-py-');
    writeFileSync(
      join(pyRepo, 'pyproject.toml'),
      '[project]\ndependencies = ["ruff"]\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      'utf8',
    );
    expect(detectRecommendedVerifyCommands(pyRepo)).toEqual(['pytest', 'ruff check .']);

    // uv + ruff without explicit pytest (even with a tests/ dir) MUST NOT guess pytest; Makefile targets are detected
    const uvNoPytestRepo = makeTempDir('24h-uv-');
    writeFileSync(join(uvNoPytestRepo, 'uv.lock'), '', 'utf8');
    writeFileSync(
      join(uvNoPytestRepo, 'pyproject.toml'),
      '[project]\ndependencies = ["ruff"]\n',
      'utf8',
    );
    mkdirSync(join(uvNoPytestRepo, 'tests'), { recursive: true });
    writeFileSync(
      join(uvNoPytestRepo, 'Makefile'),
      '.PHONY: test check\ntest:\n\techo make-ok\ncheck:\n\techo check-ok\n',
      'utf8',
    );
    expect(detectRecommendedVerifyCommands(uvNoPytestRepo)).toEqual([
      'uv run ruff check .',
      'make test',
      'make check',
    ]);

    // uv + explicit pytest evidence (pyproject.toml / pytest.ini / .pytest.ini / setup.cfg / tox.ini) DOES emit uv run pytest
    const uvPytestTomlRepo = makeTempDir('24h-uv-pytest-toml-');
    writeFileSync(join(uvPytestTomlRepo, 'uv.lock'), '', 'utf8');
    writeFileSync(
      join(uvPytestTomlRepo, 'pyproject.toml'),
      '[project]\ndependencies = ["pytest", "ruff"]\n',
      'utf8',
    );
    expect(detectRecommendedVerifyCommands(uvPytestTomlRepo)).toEqual([
      'uv run pytest',
      'uv run ruff check .',
    ]);

    const uvPytestIniRepo = makeTempDir('24h-uv-pytest-ini-');
    writeFileSync(join(uvPytestIniRepo, 'pyproject.toml'), '[tool.uv]\ndev-dependencies = []\n', 'utf8');
    writeFileSync(join(uvPytestIniRepo, '.pytest.ini'), '[pytest]\ntestpaths = tests\n', 'utf8');
    expect(detectRecommendedVerifyCommands(uvPytestIniRepo)).toEqual(['uv run pytest']);

    const uvSetupCfgRepo = makeTempDir('24h-uv-setup-cfg-');
    writeFileSync(join(uvSetupCfgRepo, 'uv.lock'), '', 'utf8');
    writeFileSync(join(uvSetupCfgRepo, 'pyproject.toml'), '[project]\nname = "demo"\n', 'utf8');
    writeFileSync(join(uvSetupCfgRepo, 'setup.cfg'), '[tool:pytest]\naddopts = -q\n', 'utf8');
    expect(detectRecommendedVerifyCommands(uvSetupCfgRepo)).toEqual(['uv run pytest']);

    const makeRepo = makeTempDir('24h-make-');
    writeFileSync(join(makeRepo, 'Makefile'), '.PHONY: test lint\ntest:\n\techo ok\nlint:\n\techo lint\n', 'utf8');
    expect(detectRecommendedVerifyCommands(makeRepo)).toEqual(['make test', 'make lint']);

    const badJsonRepo = makeTempDir('24h-badjson-');
    writeFileSync(join(badJsonRepo, 'package.json'), '{not valid json', 'utf8');
    expect(detectRecommendedVerifyCommands(badJsonRepo)).toEqual([]);
  });

  it('aligns subdirectory inspectRepo recommendations with verifyTask cwd in both non-worktree and worktree modes', async () => {
    const dataDir = makeTempDir('24h-subdir-verify-');
    const daemon = await startDaemonServer({
      port: 0,
      host: '127.0.0.1',
      dbPath: ':memory:',
      dataDir,
      staticDir: null,
    });
    handles.push(daemon);

    // Monorepo root has a failing Makefile (`exit 2`), an empty package subdir, and a valid package subdir with its own Makefile
    const monoRepo = initTempGitRepo('main');
    writeFileSync(join(monoRepo, 'Makefile'), '.PHONY: test\ntest:\n\texit 2\n', 'utf8');
    const emptySubdir = join(monoRepo, 'packages', 'empty-pkg');
    mkdirSync(emptySubdir, { recursive: true });
    const appSubdir = join(monoRepo, 'packages', 'app-pkg');
    mkdirSync(appSubdir, { recursive: true });
    writeFileSync(join(appSubdir, 'sub-marker.txt'), 'present\n', 'utf8');
    writeFileSync(
      join(appSubdir, 'Makefile'),
      '.PHONY: test\ntest:\n\ttest -f sub-marker.txt && echo sub-ok\n',
      'utf8',
    );
    git(monoRepo, ['add', 'Makefile', 'packages/app-pkg/sub-marker.txt', 'packages/app-pkg/Makefile']);
    git(monoRepo, ['commit', '-m', 'Add root Makefile and app-pkg Makefile']);

    // 1. Empty subdir under a repo with root Makefile MUST NOT inherit root `make test`
    const emptyInspectRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES_INSPECT_REPO}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: emptySubdir }),
    });
    expect(emptyInspectRes.status).toBe(200);
    const emptyInspect = (await emptyInspectRes.json()) as InspectRepoResponse;
    expect(emptyInspect.valid).toBe(true);
    expect(emptyInspect.recommendedVerifyCommands).toBeUndefined();

    // 2. Subdirectory with its own Makefile detects `make test`
    const appInspectRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES_INSPECT_REPO}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoPath: appSubdir }),
    });
    expect(appInspectRes.status).toBe(200);
    const appInspect = (await appInspectRes.json()) as InspectRepoResponse;
    expect(appInspect.valid).toBe(true);
    expect(appInspect.recommendedVerifyCommands).toEqual(['make test']);

    const adoptedVerifyCommand = [
      { id: 'v-make', name: 'test', command: 'make test', timeoutMs: 30_000, cwdScope: 'workspace' as const },
    ];
    const legacyRootVerifyCommand = [
      { id: 'v-legacy-root', name: 'test', command: 'make test', timeoutMs: 30_000 },
    ];

    // 3. Non-worktree mode (`worktreeEnabled: false`) + adopted `cwdScope: 'workspace'`: runs `make test` in packages/app-pkg
    const wsNoWtRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'App Subdir (No Worktree)',
        repoPath: appSubdir,
        worktreeEnabled: false,
        verifyCommands: adoptedVerifyCommand,
      }),
    });
    expect(wsNoWtRes.status).toBe(201);
    const { workspace: wsNoWt } = (await wsNoWtRes.json()) as { workspace: WorkspaceConfig };
    const tNoWtRes = await fetch(`${daemon.url}${API_ROUTES.tasks(wsNoWt.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Verify non-worktree subdir' }),
    });
    expect(tNoWtRes.status).toBe(201);
    const { task: taskNoWt } = (await tNoWtRes.json()) as { task: Task };

    const vNoWtRes = await fetch(`${daemon.url}${API_ROUTES.taskVerify(wsNoWt.id, taskNoWt.id)}`, {
      method: 'POST',
    });
    expect(vNoWtRes.status).toBe(200);
    const vNoWtBody = (await vNoWtRes.json()) as VerifyTaskResponse;
    expect(vNoWtBody.result.passed).toBe(true);
    expect(vNoWtBody.task.verifiedSha).toBeTruthy();

    //    Explicit `cwdScope: 'repoRoot'` in non-worktree mode executes against monoRepo root (`Makefile` exit 2)
    const patchNoWtRootRes = await fetch(`${daemon.url}${API_ROUTES.workspace(wsNoWt.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        verifyCommands: [
          { id: 'v-explicit-root', name: 'test', command: 'make test', timeoutMs: 30_000, cwdScope: 'repoRoot' },
        ],
      }),
    });
    expect(patchNoWtRootRes.status).toBe(200);
    const vNoWtRootRes = await fetch(`${daemon.url}${API_ROUTES.taskVerify(wsNoWt.id, taskNoWt.id)}`, {
      method: 'POST',
    });
    expect(vNoWtRootRes.status).toBe(200);
    const vNoWtRootBody = (await vNoWtRootRes.json()) as VerifyTaskResponse;
    expect(vNoWtRootBody.result.passed).toBe(false);
    expect(vNoWtRootBody.result.steps[0]?.exitCode).toBe(2);
    expect(vNoWtRootBody.task.verifiedSha).toBeUndefined();

    // 4. Worktree mode (`worktreeEnabled: true`):
    //    (a) legacy/manual command without cwdScope preserves checkout-root execution (`task.worktreePath`), failing root Makefile & leaving verifiedSha unset
    const wsWtRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'App Subdir (Worktree)',
        repoPath: appSubdir,
        worktreeEnabled: true,
        verifyCommands: legacyRootVerifyCommand,
      }),
    });
    expect(wsWtRes.status).toBe(201);
    const { workspace: wsWt } = (await wsWtRes.json()) as { workspace: WorkspaceConfig };
    const taskWt = daemon.store.createTask(wsWt.id, { title: 'Verify worktree subdir' })!;
    const ensured = await daemon.gitManager.ensureTaskWorktree(wsWt, taskWt);
    expect(existsSync(ensured.worktreePath)).toBe(true);

    const vLegacyRes = await fetch(`${daemon.url}${API_ROUTES.taskVerify(wsWt.id, taskWt.id)}`, {
      method: 'POST',
    });
    expect(vLegacyRes.status).toBe(200);
    const vLegacyBody = (await vLegacyRes.json()) as VerifyTaskResponse;
    expect(vLegacyBody.result.passed).toBe(false);
    expect(vLegacyBody.result.steps[0]?.exitCode).toBe(2);
    expect(vLegacyBody.task.verifiedSha).toBeUndefined();

    //    (b) adopted command with `cwdScope: 'workspace'` executes inside mirrored worktree/packages/app-pkg & sets verifiedSha
    const patchWtRes = await fetch(`${daemon.url}${API_ROUTES.workspace(wsWt.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ verifyCommands: adoptedVerifyCommand }),
    });
    expect(patchWtRes.status).toBe(200);

    const vAdoptedRes = await fetch(`${daemon.url}${API_ROUTES.taskVerify(wsWt.id, taskWt.id)}`, {
      method: 'POST',
    });
    expect(vAdoptedRes.status).toBe(200);
    const vAdoptedBody = (await vAdoptedRes.json()) as VerifyTaskResponse;
    expect(vAdoptedBody.result.passed).toBe(true);
    expect(vAdoptedBody.task.verifiedSha).toBeTruthy();
  });

  it('fails closed when a scoped workspace subdirectory is renamed or removed inside the task worktree (never falls back to passing root Makefile)', async () => {
    const dataDir = makeTempDir('24h-subdir-renamed-');
    const daemon = await startDaemonServer({
      port: 0,
      host: '127.0.0.1',
      dbPath: ':memory:',
      dataDir,
      staticDir: null,
    });
    handles.push(daemon);

    // Repo root has a PASSING Makefile (`exit 0`), while `packages/app-pkg` has its own Makefile
    const monoRepo = initTempGitRepo('main');
    writeFileSync(join(monoRepo, 'Makefile'), '.PHONY: test\ntest:\n\techo root-pass && exit 0\n', 'utf8');
    const appSubdir = join(monoRepo, 'packages', 'app-pkg');
    mkdirSync(appSubdir, { recursive: true });
    writeFileSync(join(appSubdir, 'Makefile'), '.PHONY: test\ntest:\n\techo app-pass\n', 'utf8');
    git(monoRepo, ['add', 'Makefile', 'packages/app-pkg/Makefile']);
    git(monoRepo, ['commit', '-m', 'Add passing root and app-pkg Makefiles']);

    const createRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Renamed Subdir Test',
        repoPath: appSubdir,
        worktreeEnabled: true,
        verifyCommands: [
          { id: 'v-scoped', name: 'test', command: 'make test', timeoutMs: 30_000, cwdScope: 'workspace' },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const { workspace: ws } = (await createRes.json()) as { workspace: WorkspaceConfig };
    const task = daemon.store.createTask(ws.id, { title: 'Rename scoped subdir' })!;
    const ensured = await daemon.gitManager.ensureTaskWorktree(ws, task);
    expect(existsSync(ensured.worktreePath)).toBe(true);

    // Rename packages/app-pkg -> packages/renamed-app inside task worktree
    git(ensured.worktreePath, ['mv', 'packages/app-pkg', 'packages/renamed-app']);
    git(ensured.worktreePath, ['commit', '-m', 'Rename package']);

    // Verify MUST fail closed instead of falling back to root `make test` (exit 0)
    const verifyRes = await fetch(`${daemon.url}${API_ROUTES.taskVerify(ws.id, task.id)}`, {
      method: 'POST',
    });
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as VerifyTaskResponse;
    expect(verifyBody.result.passed).toBe(false);
    expect(verifyBody.result.steps).toHaveLength(1);
    expect(verifyBody.result.steps[0]?.passed).toBe(false);
    expect(verifyBody.result.steps[0]?.exitCode).toBeNull();
    expect(verifyBody.result.steps[0]?.outputTail).toContain('unavailable in task worktree');
    expect(verifyBody.task.verifiedSha).toBeUndefined();
  });
});
