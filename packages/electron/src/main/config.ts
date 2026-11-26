import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app, screen, type Rectangle } from 'electron';
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from '@24hours/shared';
import type { DaemonTargetConfig, DesktopLocale } from '../shared/ipc.js';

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
};

export function getDesktopConfigPath(): string {
  return join(app.getPath('userData'), 'desktop-config.json');
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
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

    const locale: DesktopLocale | undefined =
      parsed.locale === 'en' || parsed.locale === 'zh-CN' ? parsed.locale : undefined;

    return {
      daemon,
      window,
      minimizeToTrayOnClose,
      suspendWindowInTray,
      ...(locale !== undefined ? { locale } : {}),
    };
  } catch {
    return structuredClone(DEFAULT_DESKTOP_CONFIG);
  }
}

export function saveDesktopConfig(
  config: DesktopConfig,
  configPath: string = getDesktopConfigPath(),
): void {
  try {
    mkdirSync(dirname(configPath), { recursive: true });
    const serialized = `${JSON.stringify(config, null, 2)}\n`;
    const tmpPath = `${configPath}.tmp`;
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
      chmodSync(configPath, 0o600);
    }
  } catch {
    // Non-fatal: do not crash app if userData is read-only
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
