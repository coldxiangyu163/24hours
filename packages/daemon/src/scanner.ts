import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix as pathPosix, win32 as pathWin32 } from 'node:path';
import {
  ADAPTER_MODELS_FALLBACK_TTL_MS,
  ADAPTER_MODELS_TTL_MS,
  CLI_ADAPTER_LIST,
  resolvePlatformShell,
  type AdapterId,
  type CliAdapterPreset,
  type GetAdapterModelsResponse,
} from '@24hours/shared';
import { execFileCapture } from './execUtil.js';
import { discoverAdapterModels, getModelCatalog } from './modelDiscovery.js';
import { mergeEnvWithPrependedPath } from './pty/platformHelpers.js';

export interface DetectedCliAdapter extends CliAdapterPreset {
  available: boolean;
  detected: boolean;
  resolvedPath?: string;
  binaryPath?: string;
  version?: string;
  checkedAt: string;
}

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

function getPathEnvValue(env: NodeJS.ProcessEnv): string {
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === 'path' && typeof v === 'string') {
      return v;
    }
  }
  return '';
}

/**
 * Builds cross-platform search directories combining `PATH` plus common install locations
 * on Linux, macOS, and Windows without assuming `which` or bash.
 */
export function buildSearchDirectories(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();

  const add = (dir: string | undefined) => {
    if (!dir) return;
    const trimmed = dir.trim();
    if (!trimmed) return;
    const key = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(trimmed);
    }
  };

  const pathMod = platform === 'win32' ? pathWin32 : pathPosix;
  const pathDelim = platform === 'win32' ? ';' : ':';

  const pathVal = getPathEnvValue(env);
  if (pathVal) {
    for (const part of pathVal.split(pathDelim)) {
      add(part);
    }
  }

  if (platform === 'win32') {
    const appData = env.APPDATA || pathMod.join(home, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || pathMod.join(home, 'AppData', 'Local');
    const sysRoot = env.SystemRoot || 'C:\\Windows';
    add(pathMod.join(appData, 'npm'));
    add(pathMod.join(localAppData, 'Programs'));
    add(pathMod.join(localAppData, 'Volta', 'bin'));
    add(pathMod.join(localAppData, 'pnpm'));
    add(pathMod.join(home, '.local', 'bin'));
    add(pathMod.join(home, '.bun', 'bin'));
    add(pathMod.join(home, '.cargo', 'bin'));
    add('C:\\Program Files\\nodejs');
    add(pathMod.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0'));
    add(pathMod.join(sysRoot, 'System32'));
  } else {
    add(pathMod.join(home, '.local', 'bin'));
    add(pathMod.join(home, '.local', 'share', 'mise', 'shims'));
    add(pathMod.join(home, '.asdf', 'shims'));
    add(pathMod.join(home, '.volta', 'bin'));
    add(pathMod.join(home, '.npm-global', 'bin'));
    add(pathMod.join(home, '.pnpm'));
    add(pathMod.join(home, '.bun', 'bin'));
    add(pathMod.join(home, '.cargo', 'bin'));
    if (platform === 'darwin') {
      add('/opt/homebrew/bin');
      add('/opt/homebrew/sbin');
    }
    add('/usr/local/bin');
    add('/usr/bin');
    add('/bin');
  }

  return dirs;
}

export function buildModelDiscoveryEnv(
  executable: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): NodeJS.ProcessEnv {
  const pathMod = platform === 'win32' ? pathWin32 : pathPosix;
  const binDir = pathMod.dirname(executable);
  const normalize = (path: string) => platform === 'win32' ? path.toLowerCase() : path;
  const dirs = buildSearchDirectories(platform, env, home).filter((dir) => normalize(dir) !== normalize(binDir));
  return mergeEnvWithPrependedPath(env, [{ PATH: dirs.join(pathMod.delimiter) }], binDir, platform);
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure Node `fs` cross-platform executable resolver (no `which` or shell dependency).
 */
export function resolveExecutablePath(
  command: string,
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    searchDirs?: string[];
  } = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  const winExts =
    platform === 'win32'
      ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];

  const checkWithExtensions = (basePath: string): string | undefined => {
    if (isExecutableFile(basePath, platform)) return basePath;
    if (platform === 'win32') {
      const lower = basePath.toLowerCase();
      for (const ext of winExts) {
        const suffix = ext.startsWith('.') ? ext : `.${ext}`;
        if (!lower.endsWith(suffix.toLowerCase())) {
          const candidate = `${basePath}${suffix}`;
          if (isExecutableFile(candidate, platform)) return candidate;
        }
      }
    }
    return undefined;
  };

  const pathMod = platform === 'win32' ? pathWin32 : pathPosix;

  if (pathMod.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return checkWithExtensions(trimmed);
  }

  const dirs = options.searchDirs ?? buildSearchDirectories(platform, env);
  for (const dir of dirs) {
    const found = checkWithExtensions(pathMod.join(dir, trimmed));
    if (found) return found;
  }
  return undefined;
}

function extractVersionLine(raw: string): string | undefined {
  const lines = stripAnsi(raw)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return undefined;
  const preferred = lines.find((line) => /\d+\.\d+/.test(line)) ?? lines[0];
  return preferred.slice(0, 100);
}

async function probeBinaryVersion(
  binaryPath: string,
  adapterId: string,
  timeoutMs: number,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const lower = binaryPath.toLowerCase();
  // Avoid spawning interactive cmd.exe without args or hanging legacy shells
  if (
    adapterId === 'shell' &&
    (lower.endsWith('cmd.exe') || lower.endsWith('/sh') || lower.endsWith('\\sh'))
  ) {
    return undefined;
  }

  if (platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat'))) {
    const comspec = process.env.COMSPEC || 'cmd.exe';
    const res = await execFileCapture(
      comspec,
      ['/d', '/s', '/c', `""${binaryPath}" --version"`],
      {
        timeoutMs,
        windowsVerbatimArguments: true,
      },
    );
    return extractVersionLine(res.stdout || res.stderr);
  }

  if (adapterId === 'shell' && lower.includes('powershell')) {
    const res = await execFileCapture(
      binaryPath,
      ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'],
      { timeoutMs },
    );
    return extractVersionLine(res.stdout);
  }

  const res = await execFileCapture(binaryPath, ['--version'], { timeoutMs });
  if (res.exitCode !== 0 && !res.stdout.trim()) {
    return undefined;
  }
  return extractVersionLine(res.stdout || res.stderr);
}

export class CliScanner {
  private readonly cacheTtlMs: number;
  private readonly probeTimeoutMs: number;
  private cached: DetectedCliAdapter[] | null = null;
  private cachedAtMs = 0;
  private readonly modelCache = new Map<AdapterId, { result: GetAdapterModelsResponse; expiresAt: number }>();
  private readonly modelRequests = new Map<AdapterId, { promise: Promise<GetAdapterModelsResponse>; refresh: boolean }>();

  constructor(options: { cacheTtlMs?: number; probeTimeoutMs?: number } = {}) {
    this.cacheTtlMs = options.cacheTtlMs ?? 60_000;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 2_000;
  }

  clearCache(): void {
    this.cached = null;
    this.cachedAtMs = 0;
    this.modelCache.clear();
    this.modelRequests.clear();
  }

  async scan(options: { refresh?: boolean } = {}): Promise<DetectedCliAdapter[]> {
    const now = Date.now();
    if (!options.refresh && this.cached && now - this.cachedAtMs < this.cacheTtlMs) {
      return this.cached;
    }

    const platform = process.platform;
    const searchDirs = buildSearchDirectories(platform, process.env);
    const checkedAt = new Date().toISOString();

    const results = await Promise.all(
      CLI_ADAPTER_LIST.map(async (preset): Promise<DetectedCliAdapter> => {
        const commandToLookup =
          preset.command === 'auto'
            ? resolvePlatformShell(platform, process.env).command
            : preset.command;

        const resolvedPath = resolveExecutablePath(commandToLookup, {
          platform,
          env: process.env,
          searchDirs,
        });

        if (!resolvedPath) {
          return {
            ...preset,
            available: false,
            detected: false,
            checkedAt,
          };
        }

        const version = await probeBinaryVersion(
          resolvedPath,
          preset.id,
          this.probeTimeoutMs,
          platform,
        ).catch(() => undefined);

        return {
          ...preset,
          available: true,
          detected: true,
          resolvedPath,
          binaryPath: resolvedPath,
          version,
          checkedAt,
        };
      }),
    );

    this.cached = results;
    this.cachedAtMs = Date.now();
    return results;
  }

  listModels(adapterId: AdapterId, options: { refresh?: boolean } = {}): Promise<GetAdapterModelsResponse> {
    const catalog = getModelCatalog(adapterId);
    if (!catalog) {
      return Promise.resolve({
        adapterId,
        models: [],
        source: 'none',
        checkedAt: new Date().toISOString(),
        cached: false,
        warning: 'This adapter has no built-in model catalog.',
      });
    }

    const pending = this.modelRequests.get(adapterId);
    if (pending && (!options.refresh || pending.refresh)) return pending.promise;
    const cached = this.modelCache.get(adapterId);
    if (!options.refresh && cached && Date.now() < cached.expiresAt) {
      return Promise.resolve({ ...cached.result, cached: true });
    }

    const request = discoverAdapterModels(catalog, (command) => this.resolveCommand(command), buildModelDiscoveryEnv)
      .then((list) => {
        const completedAt = Date.now();
        const result = { ...list, adapterId, checkedAt: new Date(completedAt).toISOString(), cached: false };
        if (this.modelRequests.get(adapterId)?.promise === request) {
          const ttl = result.source === 'fallback' ? ADAPTER_MODELS_FALLBACK_TTL_MS : ADAPTER_MODELS_TTL_MS;
          this.modelCache.set(adapterId, { result, expiresAt: completedAt + ttl });
        }
        return result;
      })
      .finally(() => {
        if (this.modelRequests.get(adapterId)?.promise === request) this.modelRequests.delete(adapterId);
      });
    this.modelRequests.set(adapterId, { promise: request, refresh: Boolean(options.refresh) });
    return request;
  }

  resolveCommand(command: string): string | undefined {
    return resolveExecutablePath(command);
  }
}
