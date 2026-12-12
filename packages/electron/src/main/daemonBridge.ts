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
import {
  probeDaemonHealthDetailed,
  type DaemonHealthProbeResult,
  type DaemonHealthProbeStatus,
} from './daemonHealth.js';

export { probeDaemonHealthDetailed, type DaemonHealthProbeResult, type DaemonHealthProbeStatus };

interface EmbeddedDaemonStartOptions {
  host?: string;
  port?: number;
  dbPath?: string;
  dataDir?: string;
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

  return { dataDir, dbPath, cliEntryPath };
}

export async function probeDaemonHealth(
  baseUrl: string,
  authToken?: string,
  timeoutMs: number = 1500,
): Promise<boolean> {
  const result = await probeDaemonHealthDetailed(baseUrl, authToken, timeoutMs);
  return result.status === 'ok';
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

function clearDaemonEnv(): void {
  delete process.env[HOOK_ENV_VARS.DAEMON_URL];
  delete process.env.TWENTYFOUR_API_URL;
  delete process.env.TWENTYFOUR_AUTH_TOKEN;
}

export class DaemonBridge {
  private readonly paths: ResolvedDaemonPaths;
  private handle: EmbeddedDaemonHandle | null = null;
  private localInfo?: DaemonInfo;
  private starting?: Promise<void>;
  private shutdownEpoch = 0;

  get ownsLocalDaemon(): boolean {
    return this.handle !== null;
  }
  private stoppingPromise: Promise<void> | null = null;
  private operationEpoch = 0;
  private infoVersion = 0;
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
    };
  }

  getInfo(): DaemonInfo {
    return { ...this.info };
  }

  private commitInfo(next: DaemonInfo): void {
    this.infoVersion += 1;
    this.info = next;
    if (next.mode !== 'remote' && next.connected) this.localInfo = next;
  }

  private applyRemoteState(options: {
    url?: string;
    authToken?: string;
    connected: boolean;
    error?: string;
  }): DaemonInfo {
    const cleanUrl = options.url?.trim().replace(/\/+$/, '') ?? '';
    const isolatedAuthToken = options.authToken?.trim() || undefined;
    this.commitInfo({
      url: cleanUrl,
      mode: 'remote',
      embedded: false,
      connected: options.connected,
      authToken: isolatedAuthToken,
      dataDir: this.paths.dataDir,
      dbPath: this.paths.dbPath,
      cliEntryPath: this.paths.cliEntryPath,
      ...(options.error ? { error: options.error } : {}),
    });
    if (cleanUrl) {
      syncDaemonEnv(cleanUrl, isolatedAuthToken);
    } else {
      clearDaemonEnv();
    }
    return this.getInfo();
  }

  /**
   * Synchronizes `DaemonBridge` state and process environment for an externally managed
   * remote endpoint (such as a managed SSH tunnel or validated HTTP machine profile)
   * with strict per-machine `authToken` isolation.
   */
  setRemoteState(options: {
    url?: string;
    authToken?: string;
    connected: boolean;
    error?: string;
  }): DaemonInfo {
    this.operationEpoch += 1;
    return this.applyRemoteState(options);
  }

  async refreshInfo(): Promise<DaemonInfo> {
    const epoch = this.operationEpoch;
    const version = this.infoVersion;
    const targetUrl = this.info.url;
    const targetAuthToken = this.info.authToken;
    if (!targetUrl) {
      if (
        epoch === this.operationEpoch &&
        version === this.infoVersion &&
        this.info.url === targetUrl &&
        this.info.authToken === targetAuthToken
      ) {
        this.commitInfo({
          ...this.info,
          connected: false,
        });
      }
      return this.getInfo();
    }
    const probe = await probeDaemonHealthDetailed(targetUrl, targetAuthToken, 1200);
    if (
      epoch !== this.operationEpoch ||
      version !== this.infoVersion ||
      this.info.url !== targetUrl ||
      this.info.authToken !== targetAuthToken
    ) {
      return this.getInfo();
    }
    const healthy = probe.status === 'ok';
    this.commitInfo({
      ...this.info,
      connected: healthy,
      error: healthy ? undefined : probe.errorMessage ?? this.info.error,
    });
    return this.getInfo();
  }

  async getActivePaneCount(timeoutMs: number = 1200): Promise<number | null> {
    const target = this.handle && this.localInfo ? this.localInfo : this.info;
    const cleanUrl = target.url.trim().replace(/\/+$/, '');
    if (!cleanUrl) {
      return 0;
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (target.authToken) {
      headers.Authorization = `Bearer ${target.authToken}`;
    }

    try {
      const res = await fetch(`${cleanUrl}${API_ROUTES.HEALTH}`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as Partial<DaemonHealth> & { activePanes?: number };
      const rawCount = data.activePaneCount ?? data.activePanes;
      return typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0
        ? Math.floor(rawCount)
        : null;
    } catch {
      return null;
    }
  }

  async startOrConnect(
    config: DaemonTargetConfig,
    options: { respectEnvOverrides?: boolean } = {},
  ): Promise<DaemonInfo> {
    const epoch = ++this.operationEpoch;
    const respectEnv = options.respectEnvOverrides !== false;
    const envRemoteUrl = respectEnv ? process.env.TWENTYFOUR_REMOTE_URL?.trim() : undefined;
    const envAuthToken = respectEnv ? process.env.TWENTYFOUR_AUTH_TOKEN?.trim() : undefined;

    // 1. Remote daemon target (e.g., desktop connecting to a remote Linux/macOS/Windows host).
    // Strictly isolate per-machine authToken:
    // - When `TWENTYFOUR_REMOTE_URL` env override is active, use ONLY `envAuthToken || undefined`
    //   and NEVER fall back to local `config.authToken`.
    // - Otherwise, use ONLY `config.authToken` and NEVER inherit `process.env.TWENTYFOUR_AUTH_TOKEN`.
    if (envRemoteUrl || (config.mode === 'remote' && config.url?.trim())) {
      const targetUrl = (envRemoteUrl || config.url!).trim().replace(/\/+$/, '');
      const remoteAuthToken = envRemoteUrl
        ? envAuthToken || undefined
        : config.authToken?.trim() || undefined;
      const probe = await probeDaemonHealthDetailed(targetUrl, remoteAuthToken, 2500);
      if (epoch !== this.operationEpoch) {
        return this.getInfo();
      }
      const healthy = probe.status === 'ok';
      return this.applyRemoteState({
        url: targetUrl,
        authToken: remoteAuthToken,
        connected: healthy,
        error: healthy
          ? undefined
          : probe.status === 'auth_failed'
            ? probe.errorMessage ?? `Authentication failed for ${targetUrl}.`
            : `Remote daemon at ${targetUrl} is not reachable yet.`,
      });
    }

    // Returning to the local profile must reuse the original endpoint, even for port 0.
    if (this.starting) await this.starting;
    if (epoch !== this.operationEpoch) return this.getInfo();
    if (this.localInfo && (this.handle || !respectEnv)) {
      const local = this.localInfo;
      const probe = await probeDaemonHealthDetailed(local.url, local.authToken, 1200);
      if (epoch !== this.operationEpoch) return this.getInfo();
      this.commitInfo({ ...local, connected: probe.status === 'ok', error: probe.errorMessage });
      syncDaemonEnv(local.url, local.authToken);
      return this.getInfo();
    }
    const effectiveAuthToken = envAuthToken || config.authToken?.trim() || undefined;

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
    if (epoch !== this.operationEpoch) {
      return this.getInfo();
    }
    if (alreadyHealthy) {
      this.commitInfo({
        url: targetUrl,
        mode: 'attached',
        embedded: false,
        connected: true,
        authToken: effectiveAuthToken,
        dataDir: this.paths.dataDir,
        dbPath: this.paths.dbPath,
        cliEntryPath: this.paths.cliEntryPath,
      });
      syncDaemonEnv(targetUrl, effectiveAuthToken);
      return this.getInfo();
    }

    // 2b. Start embedded @24hours/daemon inside Electron main process
    try {
      mkdirSync(this.paths.dataDir, { recursive: true });
      const daemonMod = await import('@24hours/daemon');
      if (epoch !== this.operationEpoch) {
        return this.getInfo();
      }
      const startDaemon = daemonMod.startDaemonServer as (
        opts?: EmbeddedDaemonStartOptions,
      ) => Promise<EmbeddedDaemonHandle>;

      const startOptions: EmbeddedDaemonStartOptions = {
        host,
        port,
        dbPath: this.paths.dbPath,
        dataDir: this.paths.dataDir,
        cliEntryPath: this.paths.cliEntryPath,
        authToken: effectiveAuthToken ?? '',
      };

      const shutdown = this.shutdownEpoch;
      const launch = startDaemon(startOptions);
      this.starting = launch.then(() => {}, () => { this.starting = undefined; });
      const handle = await launch;
      this.starting = undefined;
      if (shutdown !== this.shutdownEpoch) {
        // A newer switch/stop superseded this start while the embedded daemon was booting:
        // stop the newly created handle immediately so it never leaks in the background.
        let stopTimeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            handle.stop().catch(() => {}),
            new Promise<void>((resolveTimeout) => {
              stopTimeout = setTimeout(resolveTimeout, 4000);
              stopTimeout.unref?.();
            }),
          ]);
        } finally {
          if (stopTimeout !== undefined) clearTimeout(stopTimeout);
        }
        return this.getInfo();
      }
      this.handle = handle;
      this.localInfo = {
        url: handle.url,
        mode: 'embedded',
        embedded: true,
        connected: true,
        authToken: effectiveAuthToken,
        dataDir: this.paths.dataDir,
        dbPath: this.paths.dbPath,
        cliEntryPath: this.paths.cliEntryPath,
      };
      if (epoch !== this.operationEpoch) return this.getInfo();
      this.commitInfo(this.localInfo);
      syncDaemonEnv(handle.url, effectiveAuthToken);
      return this.getInfo();
    } catch (err) {
      if (epoch !== this.operationEpoch) {
        return this.getInfo();
      }
      // Handle race where another local daemon bound the port while we were starting
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'EADDRINUSE') {
        const retryHealthy = await probeDaemonHealth(targetUrl, effectiveAuthToken, 2000);
        if (epoch !== this.operationEpoch) {
          return this.getInfo();
        }
        if (retryHealthy) {
          this.commitInfo({
            url: targetUrl,
            mode: 'attached',
            embedded: false,
            connected: true,
            authToken: effectiveAuthToken,
            dataDir: this.paths.dataDir,
            dbPath: this.paths.dbPath,
            cliEntryPath: this.paths.cliEntryPath,
          });
          syncDaemonEnv(targetUrl, effectiveAuthToken);
          return this.getInfo();
        }
      }

      const message = err instanceof Error ? err.message : String(err);
      this.commitInfo({
        url: targetUrl,
        mode: 'embedded',
        embedded: false,
        connected: false,
        authToken: effectiveAuthToken,
        dataDir: this.paths.dataDir,
        dbPath: this.paths.dbPath,
        cliEntryPath: this.paths.cliEntryPath,
        error: `Failed to start embedded daemon: ${message}`,
      });
      syncDaemonEnv(targetUrl, effectiveAuthToken);
      return this.getInfo();
    }
  }

  async switchTarget(config: DaemonTargetConfig): Promise<DaemonInfo> {
    return this.startOrConnect(config, { respectEnvOverrides: false });
  }

  async stop(): Promise<void> {
    this.shutdownEpoch += 1;
    this.localInfo = undefined;
    const epoch = ++this.operationEpoch;
    if (this.stoppingPromise) {
      return this.stoppingPromise;
    }
    const activeHandle = this.handle;
    if (!activeHandle) {
      return;
    }

    this.handle = null;
    this.stoppingPromise = (async () => {
      let stopTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          activeHandle.stop(),
          new Promise<void>((resolveTimeout) => {
            stopTimeout = setTimeout(resolveTimeout, 4000);
            stopTimeout.unref?.();
          }),
        ]);
      } catch {
        // Ignore shutdown errors during app quit
      } finally {
        if (stopTimeout !== undefined) clearTimeout(stopTimeout);
        if (epoch === this.operationEpoch) {
          this.commitInfo({
            ...this.info,
            embedded: false,
            connected: false,
          });
        }
        this.stoppingPromise = null;
      }
    })();

    return this.stoppingPromise;
  }
}
