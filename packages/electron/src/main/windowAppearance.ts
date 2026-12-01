import { IPC_CHANNELS, type WindowThemeMode } from '../shared/ipc.js';

export const MACOS_TRAFFIC_LIGHT_POSITION = { x: 14, y: 13 } as const;

export const DEFAULT_WINDOW_BACKGROUND_COLORS: Readonly<Record<WindowThemeMode, string>> = {
  dark: '#09090b',
  light: '#f5f5f7',
};

export type WindowTitleBarOptions =
  | {
      titleBarStyle: 'hiddenInset';
      trafficLightPosition: { x: number; y: number };
    }
  | Record<string, never>;

/**
 * Returns macOS integrated hidden-inset titlebar options vertically centered
 * in the 40px top bar. Returns an empty object on Linux, Windows, and other platforms.
 */
export function getWindowTitleBarOptions(
  platform: NodeJS.Platform = process.platform,
): WindowTitleBarOptions {
  if (platform === 'darwin') {
    return {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: {
        x: MACOS_TRAFFIC_LIGHT_POSITION.x,
        y: MACOS_TRAFFIC_LIGHT_POSITION.y,
      },
    };
  }
  return {};
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function normalizeWindowBackgroundColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  if (lower.length === 4) {
    return `#${lower[1]}${lower[1]}${lower[2]}${lower[2]}${lower[3]}${lower[3]}`;
  }
  return lower;
}

export interface NormalizedWindowTheme {
  theme: WindowThemeMode;
  backgroundColor: string;
}

/**
 * Validates and normalizes renderer IPC theme sync payloads.
 * Rejects invalid theme modes with `null`; falls back to safe default dark/light
 * hex colors if `backgroundColor` is omitted or malformed.
 */
export function parseWindowThemePayload(raw: unknown): NormalizedWindowTheme | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as { theme?: unknown; backgroundColor?: unknown };
  if (candidate.theme !== 'dark' && candidate.theme !== 'light') {
    return null;
  }
  const normalizedBg = normalizeWindowBackgroundColor(candidate.backgroundColor);
  return {
    theme: candidate.theme,
    backgroundColor: normalizedBg ?? DEFAULT_WINDOW_BACKGROUND_COLORS[candidate.theme],
  };
}

export interface NativeThemeLike {
  themeSource: 'system' | 'light' | 'dark';
}

export interface BackgroundColorWindowLike {
  isDestroyed(): boolean;
  setBackgroundColor?(color: string): void;
}

export function applyWindowTheme(
  payload: unknown,
  deps: {
    nativeTheme: NativeThemeLike;
    windows: Iterable<BackgroundColorWindowLike | null | undefined>;
    platform?: NodeJS.Platform;
  },
): NormalizedWindowTheme | null {
  const parsed = parseWindowThemePayload(payload);
  if (!parsed) return null;

  const platform = deps.platform ?? process.platform;
  if (platform === 'darwin') {
    deps.nativeTheme.themeSource = parsed.theme;
  }
  for (const win of deps.windows) {
    if (!win || win.isDestroyed() || typeof win.setBackgroundColor !== 'function') {
      continue;
    }
    try {
      win.setBackgroundColor(parsed.backgroundColor);
    } catch {
      // Ignore platform/headless window background color errors
    }
  }
  return parsed;
}

export interface FullScreenNotifyWindowLike {
  isDestroyed(): boolean;
  webContents: {
    send(channel: string, ...args: unknown[]): void;
  };
}

export function notifyWindowFullScreenChange(
  win: FullScreenNotifyWindowLike | null | undefined,
  isFullScreen: boolean,
): boolean {
  if (!win || win.isDestroyed()) return false;
  win.webContents.send(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE_EVENT, Boolean(isFullScreen));
  return true;
}
