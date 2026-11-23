import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { app } from 'electron';
import {
  API_ROUTES,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  HOOK_ENV_VARS,
  resolveDefaultDataDir,
  type DaemonHealth,
} from '@24hours/shared';
import type { DaemonInfo, DaemonTargetConfig } from '../shared/ipc.js';

interface EmbeddedDaemonStartOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  dataDir?: string;
  staticDir?: string;
  cliEntryPath?: string;
  authToken?: string;
}

interface EmbeddedDaemonHandle {
  url: string;
  host: string;
  port: number;
  stop(): Promise<void>;
}

export interface ResolvedDaemonPaths {
  dataDir: string;
  dbPath: string;
  staticDir?: string;
  cliEntryPath?: string;
}

function firstExisting(candidates: readonly string[]): string | undefined {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function resolveDaemonPaths(mainDir: string): ResolvedDaemonPaths {
  const dataDir = resolveDefaultDataDir(process.platform, process.env, homedir());
  const dbPath = process.env.TWENTYFOUR_DB_PATH?.trim() || join(dataDir, '24hours.db');

  const staticCandidates = [
    join(mainDir, '../renderer'),
    resolve(mainDir, '../../../renderer/dist'),
  ];
  const staticDir = staticCandidates.find((dir) => existsSync(join(dir, 'index.html')));

  const cliCandidates = app.isPackaged
    ? [
        join(process.resourcesPath, 'cli', 'dist', 'index.js'),
        join(process.resourcesPath, 'app.asar.unpacked', 'packages', 'cli', 'dist', 'index.js'),
        join(app.getAppPath(), 'packages', 'cli', 'dist', 'index.js'),
      ]
    : [
        resolve(mainDir, '../../../cli/dist/index.js'),
        resolve(app.getAppPath(), 'packages/cli/dist/index.js'),
        resolve(process.cwd(), 'packages/cli/dist/index.js'),
      ];
  const cliEntryPath = firstExisting(cliCandidates);

  return { dataDir, dbPath, staticDir, cliEntryPath };
}

export async function probeDaemonHealth(
  baseUrl: string,
  authToken?: string,
  timeoutMs: number = 1500,
): Promise<boolean> {
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }

  try {
    const res = await fetch(`${cleanUrl}${API_ROUTES.HEALTH}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as Partial<DaemonHealth>;
    return data.ok === true;
  } catch {
    return false;
  }
}

function parseEnvPort(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    return undefined;
  }
  return parsed;
}

function syncDaemonEnv(url: string, authToken?: string): void {
  process.env[HOOK_ENV_VARS.DAEMON_URL] = url;
  process.env.TWENTYFOUR_API_URL = url;
  if (authToken) {
    process.env.TWENTYFOUR_AUTH_TOKEN = authToken;
  } else {
    delete process.env.TWENTYFOUR_AUTH_TOKEN;
  }
}

export class DaemonBridge {
  private readonly paths: ResolvedDaemonPaths;
  private handle: EmbeddedDaemonHandle | null = null;
  private stoppingPromise: Promise<void> | null = null;
  private info: DaemonInfo;

  constructor(mainDir: string) {
    this.paths = resolveDaemonPaths(mainDir);
    const defaultUrl = `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}`;
    this.info = {
      url: defaultUrl,
      mode: 'embedded',
      embedded: false,
      connected: false,
      dataDir: this.paths.dataDir,
      dbPath: this.paths.dbPath,
      cliEntryPath: this.paths.cliEntryPath,
      staticDir: this.paths.staticDir,
    };
  }

  getInfo(): DaemonInfo {
    return { ...this.info };
  }

  async refreshInfo(): Promise<DaemonInfo> {
    const healthy = await probeDaemonHealth(this.info.url, this.info.authToken, 1200);
    this.info = {
      ...this.info,
      connected: healthy,
      error: healthy ? undefined : this.info.error,
    };
    return this.getInfo();
  }

  async getActivePaneCount(timeoutMs: number = 1200): Promise<number> {
    const cleanUrl = this.info.url.replace(/\/+$/, '');
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.info.authToken) {
      headers.Authorization = `Bearer ${this.info.authToken}`;
    }

    try {
      const res = await fetch(`${cleanUrl}${API_ROUTES.HEALTH}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return 0;
      const data = (await res.json()) as Partial<DaemonHealth> & { activePanes?: number };
      const rawCount = data.activePaneCount ?? data.activePanes ?? 0;
      return typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > 0
        ? Math.floor(rawCount)
        : 0;
    } catch {
      return 0;
    }
  }

  async startOrConnect(
    config: DaemonTargetConfig,
    options: { respectEnvOverrides?: boolean } = {},
  ): Promise<DaemonInfo> {
    const respectEnv = options.respectEnvOverrides !== false;
    const envRemoteUrl = respectEnv ? process.env.TWENTYFOUR_REMOTE_URL?.trim() : undefined;
    const envAuthToken = respectEnv ? process.env.TWENTYFOUR_AUTH_TOKEN?.trim() : undefined;
    const effectiveAuthToken = envAuthToken || config.authToken?.trim() || undefined;

    // 1. Remote daemon target (e.g., MacBook desktop connecting to a 24/7 Linux host)
    if (envRemoteUrl || (config.mode === 'remote' && config.url?.trim())) {
      const targetUrl = (envRemoteUrl || config.url!).trim().replace(/\/+$/, '');
      const healthy = await probeDaemonHealth(targetUrl, effectiveAuthToken, 2500);
      this.info = {
        url: targetUrl,
        mode: 'remote',
        embedded: false,
        connected: healthy,
        authToken: effectiveAuthToken,
        dataDir: this.paths.dataDir,
        dbPath: this.paths.dbPath,
        cliEntryPath: this.paths.cliEntryPath,
        staticDir: this.paths.staticDir,
        error: healthy ? undefined : `Remote daemon at ${targetUrl} is not reachable yet.`,
      };
      syncDaemonEnv(targetUrl, effectiveAuthToken);
      return this.getInfo();
    }

    // 2. Local daemon target: env vars (TWENTYFOUR_API_URL/DAEMON_URL/HOST/PORT) override default config
    const envLocalUrl = respectEnv
      ? process.env.TWENTYFOUR_API_URL?.trim() || process.env[HOOK_ENV_VARS.DAEMON_URL]?.trim()
      : undefined;
    const envHost = respectEnv ? process.env.TWENTYFOUR_HOST?.trim() : undefined;
    const envPort = respectEnv ? parseEnvPort(process.env.TWENTYFOUR_PORT) : undefined;

    let host = envHost || config.host?.trim() || DEFAULT_DAEMON_HOST;
    let port = envPort ?? config.port ?? DEFAULT_DAEMON_PORT;
    let targetUrl = `http://${host}:${port}`;

    if (envLocalUrl) {
      try {
        const parsed = new URL(envLocalUrl);
        host = parsed.hostname || host;
        if (parsed.port) {
          port = Number(parsed.port);
        }
        targetUrl = envLocalUrl.replace(/\/+$/, '');
      } catch {
        // Ignore malformed env URL and use host/port defaults
      }
    }

    // 2a. Auto-attach if an existing local daemon is already healthy on the target port
    const alreadyHealthy =
      port > 0 ? await probeDaemonHealth(targetUrl, effectiveAuthToken, 1200) : false;
    if (alreadyHealthy) {
      this.info = {
        url: targetUrl,
        mode: 'attached',
        embedded: false,
        connected: true,
        authToken: effectiveAuthToken,
        dataDir: this.paths.dataDir,
        dbPath: this.paths.dbPath,
        cliEntryPath: this.paths.cliEntryPath,
        staticDir: this.paths.staticDir,
      };
      syncDaemonEnv(targetUrl, effectiveAuthToken);
      return this.getInfo();
    }

    // 2b. Start embedded @24hours/daemon inside Electron main process
    try {
      mkdirSync(this.paths.dataDir, { recursive: true });
      const daemonMod = await import('@24hours/daemon');
      const startDaemon = daemonMod.startDaemonServer as (
        opts?: EmbeddedDaemonStartOptions,
      ) => Promise<EmbeddedDaemonHandle>;

      const startOptions: EmbeddedDaemonStartOptions = {
        host,
        port,
        dbPath: this.paths.dbPath,
        dataDir: this.paths.dataDir,
        staticDir: this.paths.staticDir,
        cliEntryPath: this.paths.cliEntryPath,
        authToken: effectiveAuthToken,
      };

      const handle = await startDaemon(startOptions);
      this.handle = handle;
      this.info = {
        url: handle.url,
        mode: 'embedded',
        embedded: true,
        connected: true,
        authToken: effectiveAuthToken,
        dataDir: this.paths.dataDir,
        dbPath: this.paths.dbPath,
        cliEntryPath: this.paths.cliEntryPath,
        staticDir: this.paths.staticDir,
      };
      syncDaemonEnv(handle.url, effectiveAuthToken);
      return this.getInfo();
    } catch (err) {
      // Handle race where another local daemon bound the port while we were starting
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'EADDRINUSE') {
        const retryHealthy = await probeDaemonHealth(targetUrl, effectiveAuthToken, 2000);
        if (retryHealthy) {
          this.info = {
            url: targetUrl,
            mode: 'attached',
            embedded: false,
            connected: true,
            authToken: effectiveAuthToken,
            dataDir: this.paths.dataDir,
            dbPath: this.paths.dbPath,
            cliEntryPath: this.paths.cliEntryPath,
            staticDir: this.paths.staticDir,
          };
          syncDaemonEnv(targetUrl, effectiveAuthToken);
          return this.getInfo();
        }
      }

      const message = err instanceof Error ? err.message : String(err);
      this.info = {
        url: targetUrl,
        mode: 'embedded',
        embedded: false,
        connected: false,
        authToken: effectiveAuthToken,
        dataDir: this.paths.dataDir,
        dbPath: this.paths.dbPath,
        cliEntryPath: this.paths.cliEntryPath,
        staticDir: this.paths.staticDir,
        error: `Failed to start embedded daemon: ${message}`,
      };
      syncDaemonEnv(targetUrl, effectiveAuthToken);
      return this.getInfo();
    }
  }

  async switchTarget(config: DaemonTargetConfig): Promise<DaemonInfo> {
    await this.stop();
    return this.startOrConnect(config, { respectEnvOverrides: false });
  }

  async stop(): Promise<void> {
    if (this.stoppingPromise) {
      return this.stoppingPromise;
    }
    const activeHandle = this.handle;
    if (!activeHandle) {
      return;
    }

    this.handle = null;
    this.stoppingPromise = (async () => {
      try {
        await Promise.race([
          activeHandle.stop(),
          new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 4000)),
        ]);
      } catch {
        // Ignore shutdown errors during app quit
      } finally {
        this.info = {
          ...this.info,
          embedded: false,
          connected: false,
        };
        this.stoppingPromise = null;
      }
    })();

    return this.stoppingPromise;
  }
}
