import { IPC_CHANNELS, type WindowThemeMode } from '../shared/ipc.js';

export const MACOS_TRAFFIC_LIGHT_POSITION = { x: 12, y: 14 } as const;

export const WINDOWS_TITLE_BAR_OVERLAY_HEIGHT = 40;

/**
 * Transparent overlay color so the native Windows caption buttons inherit the exact
 * `--bg-rail` top-bar surface across all 8 light/dark themes with zero seam.
 */
export const WINDOWS_TITLE_BAR_OVERLAY_COLOR = '#00000000';

export const DEFAULT_WINDOW_BACKGROUND_COLORS: Readonly<Record<WindowThemeMode, string>> = {
  dark: '#121316',
  light: '#f5f5f7',
};

export const WINDOWS_TITLE_BAR_OVERLAY_SYMBOL_COLORS: Readonly<Record<WindowThemeMode, string>> = {
  dark: '#ececef',
  light: '#09090b',
};

export interface WindowsTitleBarOverlayOptions {
  color: string;
  symbolColor: string;
  height: number;
}

export type WindowTitleBarOptions =
  | {
      titleBarStyle: 'hiddenInset';
      trafficLightPosition: { x: number; y: number };
    }
  | {
      titleBarStyle: 'hidden';
      titleBarOverlay: WindowsTitleBarOverlayOptions;
    }
  | Record<string, never>;

export function getWindowsTitleBarOverlay(
  theme: WindowThemeMode = 'dark',
  color: string = WINDOWS_TITLE_BAR_OVERLAY_COLOR,
): WindowsTitleBarOverlayOptions {
  const normalizedColor =
    normalizeWindowBackgroundColor(color) ?? WINDOWS_TITLE_BAR_OVERLAY_COLOR;
  return {
    color: normalizedColor,
    symbolColor: WINDOWS_TITLE_BAR_OVERLAY_SYMBOL_COLORS[theme],
    height: WINDOWS_TITLE_BAR_OVERLAY_HEIGHT,
  };
}

/**
 * Returns platform-specific integrated titlebar options aligned with the unified 40px top bar
 * (40px macOS hiddenInset / 40px Windows titleBarOverlay):
 * - macOS (`darwin`): `hiddenInset` with vertically centered traffic lights (`{ x: 12, y: 14 }`).
 * - Windows (`win32`): `hidden` with 40px transparent native `titleBarOverlay` caption controls.
 * - Linux & other platforms: `{}` (preserves native window manager decorations).
 */
export function getWindowTitleBarOptions(
  platform: NodeJS.Platform = process.platform,
  initialTheme?: { theme?: WindowThemeMode; backgroundColor?: string },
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
  if (platform === 'win32') {
    const theme: WindowThemeMode = initialTheme?.theme === 'light' ? 'light' : 'dark';
    return {
      titleBarStyle: 'hidden',
      titleBarOverlay: getWindowsTitleBarOverlay(theme),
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
  setTitleBarOverlay?(options: WindowsTitleBarOverlayOptions): void;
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
  if (platform === 'darwin' || platform === 'win32') {
    deps.nativeTheme.themeSource = parsed.theme;
  }
  const overlay = platform === 'win32' ? getWindowsTitleBarOverlay(parsed.theme) : null;

  for (const win of deps.windows) {
    if (!win || win.isDestroyed()) {
      continue;
    }
    if (typeof win.setBackgroundColor === 'function') {
      try {
        win.setBackgroundColor(parsed.backgroundColor);
      } catch {
        // Ignore platform/headless window background color errors
      }
    }
    if (overlay && typeof win.setTitleBarOverlay === 'function') {
      try {
        win.setTitleBarOverlay(overlay);
      } catch {
        // Ignore platforms/windows that do not support titleBarOverlay
      }
    }
  }
  return parsed;
}

export interface FullScreenNotifyWindowLike {
  isDestroyed(): boolean;
  webContents: {
    isDestroyed?: () => boolean;
    send(channel: string, ...args: unknown[]): void;
  };
}

export function notifyWindowFullScreenChange(
  win: FullScreenNotifyWindowLike | null | undefined,
  isFullScreen: boolean,
): boolean {
  if (!win || win.isDestroyed() || win.webContents?.isDestroyed?.()) return false;
  try {
    win.webContents.send(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE_EVENT, Boolean(isFullScreen));
    return true;
  } catch {
    return false;
  }
}
