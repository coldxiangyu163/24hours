import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app, screen, type Rectangle } from 'electron';
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from '@24hours/shared';
import type { DaemonTargetConfig, DesktopLocale, DesktopPreferences } from '../shared/ipc.js';

export interface WindowBoundsState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

export interface DesktopConfig {
  daemon: DaemonTargetConfig;
  window: WindowBoundsState;
  minimizeToTrayOnClose: boolean;
  suspendWindowInTray: boolean;
  launchAtLogin: boolean;
  locale?: DesktopLocale;
}

export const DEFAULT_WINDOW_STATE: WindowBoundsState = {
  width: 1440,
  height: 900,
  isMaximized: false,
};

export const DEFAULT_DESKTOP_CONFIG: DesktopConfig = {
  daemon: {
    mode: 'local',
    host: DEFAULT_DAEMON_HOST,
    port: DEFAULT_DAEMON_PORT,
  },
  window: { ...DEFAULT_WINDOW_STATE },
  minimizeToTrayOnClose: true,
  suspendWindowInTray: true,
  launchAtLogin: false,
};

export function getDesktopConfigPath(): string {
  return join(app.getPath('userData'), 'desktop-config.json');
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseValidPort(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 1 || raw > 65535) return undefined;
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const parsed = Number.parseInt(trimmed, 10);
    if (parsed >= 1 && parsed <= 65535) return parsed;
  }
  return undefined;
}

/**
 * Normalizes and validates an incoming `DAEMON_SET_TARGET` IPC payload before persisting
 * to `desktop-config.json` and switching `DaemonBridge`.
 *
 * - `mode: 'remote'` requires a valid `http://` or `https://` URL and preserves its full URL/port.
 * - `mode: 'local'` parses `target.url` (when supplied) for `hostname` and `port` (1..65535)
 *   so custom local ports are never silently dropped back to 24042.
 */
export function normalizeDaemonTargetConfig(
  target: DaemonTargetConfig | undefined,
  current: DaemonTargetConfig = DEFAULT_DESKTOP_CONFIG.daemon,
): DaemonTargetConfig {
  const mode = target?.mode === 'remote' ? 'remote' : 'local';
  const authToken = target?.authToken?.trim() || undefined;
  const fallbackHost = current.host?.trim() || DEFAULT_DAEMON_HOST;
  const fallbackPort = parseValidPort(current.port) ?? DEFAULT_DAEMON_PORT;

  if (target?.port !== undefined && parseValidPort(target.port) === undefined) {
    throw new Error('Daemon port must be an integer between 1 and 65535.');
  }
  const explicitPort = parseValidPort(target?.port);
  const explicitHost = target?.host?.trim() || undefined;

  if (mode === 'remote') {
    const rawUrl = target?.url?.trim() ?? '';
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('Remote daemon URL must be a valid http:// or https:// URL.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Remote daemon URL must use http:// or https://.');
    }
    if (parsed.port && parseValidPort(parsed.port) === undefined) {
      throw new Error('Remote daemon port must be an integer between 1 and 65535.');
    }
    return {
      mode: 'remote',
      url: rawUrl.replace(/\/+$/, ''),
      authToken,
      host: explicitHost || fallbackHost,
      port: explicitPort ?? fallbackPort,
    };
  }

  let urlHost: string | undefined;
  let urlPort: number | undefined;
  const rawUrl = target?.url?.trim() ?? '';
  if (rawUrl) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('Local daemon URL must be a valid http:// or https:// URL.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Local daemon URL must use http:// or https://.');
    }
    if (parsed.hostname) {
      urlHost = parsed.hostname;
    }
    if (parsed.port) {
      const parsedUrlPort = parseValidPort(parsed.port);
      if (parsedUrlPort === undefined) {
        throw new Error('Local daemon port must be an integer between 1 and 65535.');
      }
      urlPort = parsedUrlPort;
    } else if (parsed.protocol === 'http:') {
      urlPort = 80;
    } else if (parsed.protocol === 'https:') {
      urlPort = 443;
    }
  }

  return {
    mode: 'local',
    url: undefined,
    authToken,
    host: explicitHost || urlHost || fallbackHost,
    port: explicitPort ?? urlPort ?? fallbackPort,
  };
}

export interface ApplyDesktopPreferencesResult {
  config: DesktopConfig;
  changed: boolean;
  nextLocale?: DesktopLocale;
}

/**
 * Applies a `PREFS_SET` patch to `DesktopConfig`, saving non-autostart preferences before
 * touching the OS login-item / autostart entry so an OS autostart write failure throws a
 * clear error without losing or corrupting other preferences.
 */
export function applyDesktopPreferencesPatch(
  current: DesktopConfig,
  patch: Partial<DesktopPreferences> | undefined,
  deps: {
    saveConfig: (next: DesktopConfig) => void;
    applyLaunchAtLogin: (enabled: boolean) => void;
  },
): ApplyDesktopPreferencesResult {
  let nextConfig = current;
  let changed = false;
  let nextLocale: DesktopLocale | undefined;

  if (patch && typeof patch.minimizeToTrayOnClose === 'boolean') {
    if (nextConfig.minimizeToTrayOnClose !== patch.minimizeToTrayOnClose) {
      nextConfig = {
        ...nextConfig,
        minimizeToTrayOnClose: patch.minimizeToTrayOnClose,
      };
      changed = true;
    }
  }

  if (patch && typeof patch.suspendWindowInTray === 'boolean') {
    if (nextConfig.suspendWindowInTray !== patch.suspendWindowInTray) {
      nextConfig = {
        ...nextConfig,
        suspendWindowInTray: patch.suspendWindowInTray,
      };
      changed = true;
    }
  }

  if (patch && (patch.locale === 'en' || patch.locale === 'zh-CN')) {
    nextLocale = patch.locale;
    if (nextConfig.locale !== patch.locale) {
      nextConfig = {
        ...nextConfig,
        locale: patch.locale,
      };
      changed = true;
    }
  }

  if (changed) {
    deps.saveConfig(nextConfig);
  }

  if (patch && typeof patch.launchAtLogin === 'boolean') {
    const prevLaunchAtLogin = nextConfig.launchAtLogin;
    deps.applyLaunchAtLogin(patch.launchAtLogin);
    if (prevLaunchAtLogin !== patch.launchAtLogin) {
      const updatedWithAutoLaunch: DesktopConfig = {
        ...nextConfig,
        launchAtLogin: patch.launchAtLogin,
      };
      try {
        deps.saveConfig(updatedWithAutoLaunch);
      } catch (saveErr) {
        let rollbackError: unknown;
        try {
          deps.applyLaunchAtLogin(prevLaunchAtLogin);
        } catch (err) {
          rollbackError = err;
        }
        if (rollbackError) {
          const saveDetail = saveErr instanceof Error ? saveErr.message : String(saveErr);
          const rollbackDetail =
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          throw new Error(
            `${saveDetail} (failed to roll back system login item: ${rollbackDetail})`,
          );
        }
        throw saveErr;
      }
      nextConfig = updatedWithAutoLaunch;
      changed = true;
    }
  }

  return { config: nextConfig, changed, nextLocale };
}

export function loadDesktopConfig(configPath: string = getDesktopConfigPath()): DesktopConfig {
  try {
    if (!existsSync(configPath)) {
      return structuredClone(DEFAULT_DESKTOP_CONFIG);
    }
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DesktopConfig> | null;
    if (!parsed || typeof parsed !== 'object') {
      return structuredClone(DEFAULT_DESKTOP_CONFIG);
    }

    const daemonRaw = parsed.daemon ?? DEFAULT_DESKTOP_CONFIG.daemon;
    const mode = daemonRaw.mode === 'remote' ? 'remote' : 'local';
    const daemon: DaemonTargetConfig = {
      mode,
      url: typeof daemonRaw.url === 'string' && daemonRaw.url.trim() ? daemonRaw.url.trim() : undefined,
      authToken:
        typeof daemonRaw.authToken === 'string' && daemonRaw.authToken.trim()
          ? daemonRaw.authToken.trim()
          : undefined,
      host:
        typeof daemonRaw.host === 'string' && daemonRaw.host.trim()
          ? daemonRaw.host.trim()
          : DEFAULT_DAEMON_HOST,
      port:
        isFiniteNumber(daemonRaw.port) && daemonRaw.port > 0 && daemonRaw.port < 65536
          ? Math.floor(daemonRaw.port)
          : DEFAULT_DAEMON_PORT,
    };

    const winRaw = parsed.window ?? DEFAULT_WINDOW_STATE;
    const window: WindowBoundsState = {
      x: isFiniteNumber(winRaw.x) ? Math.round(winRaw.x) : undefined,
      y: isFiniteNumber(winRaw.y) ? Math.round(winRaw.y) : undefined,
      width:
        isFiniteNumber(winRaw.width) && winRaw.width >= 960
          ? Math.round(winRaw.width)
          : DEFAULT_WINDOW_STATE.width,
      height:
        isFiniteNumber(winRaw.height) && winRaw.height >= 640
          ? Math.round(winRaw.height)
          : DEFAULT_WINDOW_STATE.height,
      isMaximized: Boolean(winRaw.isMaximized),
    };

    const minimizeToTrayOnClose =
      typeof parsed.minimizeToTrayOnClose === 'boolean'
        ? parsed.minimizeToTrayOnClose
        : DEFAULT_DESKTOP_CONFIG.minimizeToTrayOnClose;

    const suspendWindowInTray =
      typeof parsed.suspendWindowInTray === 'boolean'
        ? parsed.suspendWindowInTray
        : DEFAULT_DESKTOP_CONFIG.suspendWindowInTray;

    const launchAtLogin =
      typeof parsed.launchAtLogin === 'boolean'
        ? parsed.launchAtLogin
        : DEFAULT_DESKTOP_CONFIG.launchAtLogin;

    const locale: DesktopLocale | undefined =
      parsed.locale === 'en' || parsed.locale === 'zh-CN' ? parsed.locale : undefined;

    return {
      daemon,
      window,
      minimizeToTrayOnClose,
      suspendWindowInTray,
      launchAtLogin,
      ...(locale !== undefined ? { locale } : {}),
    };
  } catch {
    return structuredClone(DEFAULT_DESKTOP_CONFIG);
  }
}

export interface SaveDesktopConfigOptions {
  throwOnError?: boolean;
}

export function saveDesktopConfig(
  config: DesktopConfig,
  configPath: string = getDesktopConfigPath(),
  options?: SaveDesktopConfigOptions,
): void {
  const tmpPath = `${configPath}.tmp`;
  try {
    mkdirSync(dirname(configPath), { recursive: true });
    const serialized = `${JSON.stringify(config, null, 2)}\n`;
    const isPosix = process.platform !== 'win32';
    writeFileSync(
      tmpPath,
      serialized,
      isPosix ? { encoding: 'utf8', mode: 0o600 } : 'utf8',
    );
    if (isPosix) {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Best-effort tighten before atomic rename
      }
    }
    try {
      renameSync(tmpPath, configPath);
    } catch {
      writeFileSync(
        configPath,
        serialized,
        isPosix ? { encoding: 'utf8', mode: 0o600 } : 'utf8',
      );
    }
    if (isPosix) {
      try {
        chmodSync(configPath, 0o600);
      } catch {
        // Best-effort permission tighten on filesystems supporting POSIX chmod
      }
    }
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        rmSync(tmpPath, { force: true });
      }
    } catch {
      // Ignore temp cleanup errors
    }
    if (options?.throwOnError) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to save desktop preferences (${configPath}): ${detail}`);
    }
    // Non-fatal by default: do not crash app if userData is read-only
  }
}

function intersectsWorkArea(bounds: Rectangle, workArea: Rectangle): boolean {
  const overlapX =
    Math.min(bounds.x + bounds.width, workArea.x + workArea.width) -
    Math.max(bounds.x, workArea.x);
  const overlapY =
    Math.min(bounds.y + bounds.height, workArea.y + workArea.height) -
    Math.max(bounds.y, workArea.y);
  return overlapX >= 100 && overlapY >= 80;
}

/**
 * Ensures restored window bounds remain visible on at least one active display.
 */
export function resolveVisibleWindowBounds(state: WindowBoundsState): WindowBoundsState {
  try {
    const displays = screen.getAllDisplays();
    if (displays.length === 0) {
      return { ...DEFAULT_WINDOW_STATE, isMaximized: state.isMaximized };
    }

    if (state.x !== undefined && state.y !== undefined) {
      const rect: Rectangle = {
        x: state.x,
        y: state.y,
        width: state.width,
        height: state.height,
      };
      if (displays.some((d) => intersectsWorkArea(rect, d.workArea))) {
        return state;
      }
    }

    const primary = screen.getPrimaryDisplay().workArea;
    const width = Math.min(state.width, Math.max(960, primary.width));
    const height = Math.min(state.height, Math.max(640, primary.height));
    return {
      width,
      height,
      isMaximized: state.isMaximized,
    };
  } catch {
    return { ...DEFAULT_WINDOW_STATE };
  }
}
