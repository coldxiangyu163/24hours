import type { ThemeAppearance } from '../theme/presets';
import type { TwentyFourHoursBridge } from '../vite-env';

export type RendererPlatform = 'win32' | 'darwin' | 'linux';

export type TerminalFontWeightValue = 400 | 500 | 600;
export type TerminalFontWeightPreference = 'auto' | TerminalFontWeightValue;

export interface TerminalFontWeights {
  fontWeight: TerminalFontWeightValue;
  fontWeightBold: 700;
}

export const DEFAULT_TERMINAL_FONT_FAMILY =
  "'JetBrains Mono Variable', 'JetBrains Mono', 'Symbols Nerd Font Mono', 'Symbols Nerd Font', 'PingFang SC', 'Noto Sans Mono CJK SC', 'Microsoft YaHei UI', 'Microsoft YaHei', ui-monospace, monospace";

export const WINDOWS_TERMINAL_FONT_FAMILY =
  "'JetBrains Mono Variable', 'JetBrains Mono', 'Cascadia Mono', 'Consolas', 'Symbols Nerd Font Mono', 'Symbols Nerd Font', 'Segoe UI Symbol', 'Segoe UI Emoji', 'Sarasa Mono SC', 'Noto Sans Mono CJK SC', 'Noto Sans CJK SC', 'Source Han Sans SC', 'Source Han Sans CN', 'HarmonyOS Sans SC', 'MiSans', 'Microsoft YaHei', ui-monospace, monospace";

/**
 * Resolves the active OS platform (`win32` | `darwin` | `linux`), prioritizing
 * the Electron preload bridge (`window.twentyFourHours.platform`) and falling back
 * to `navigator.platform` / `navigator.userAgent` in web mode.
 */
export function detectRendererPlatform(options?: {
  bridge?: Pick<TwentyFourHoursBridge, 'platform'> | undefined;
  navigatorPlatform?: string;
  userAgent?: string;
}): RendererPlatform {
  const bridgePlatform =
    options && 'bridge' in options
      ? options.bridge?.platform
      : typeof window !== 'undefined'
        ? window.twentyFourHours?.platform
        : undefined;

  if (bridgePlatform === 'win32' || bridgePlatform === 'darwin' || bridgePlatform === 'linux') {
    return bridgePlatform;
  }

  const navPlatform =
    options?.navigatorPlatform ?? (typeof navigator !== 'undefined' ? navigator.platform : '');
  const ua = options?.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const combined = `${navPlatform} ${ua}`;

  if (/\bWin(?:32|64|dows|CE)\b/i.test(combined)) {
    return 'win32';
  }
  if (/Mac|iPhone|iPad|iPod|Darwin/i.test(combined)) {
    return 'darwin';
  }
  return 'linux';
}

export function applyRendererPlatformAttribute(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
  platform: RendererPlatform = detectRendererPlatform(),
): RendererPlatform {
  if (doc?.documentElement) {
    doc.documentElement.dataset.platform = platform;
  }
  return platform;
}

export function resolveTerminalFontFamily(
  platform: RendererPlatform = detectRendererPlatform(),
): string {
  return platform === 'win32' ? WINDOWS_TERMINAL_FONT_FAMILY : DEFAULT_TERMINAL_FONT_FAMILY;
}

/**
 * Optical font-weight policy for xterm.js across Linux, macOS, and Windows:
 * - Explicit user preferences (`400` | `500` | `600`) are honored directly on every theme.
 * - In `'auto'` mode (default), dark themes use `500` across all three platforms so
 *   variable monospace strokes look crisp and substantial on dark canvases, while light
 *   themes stay at `400` to keep dark ink on light paper clean.
 * - Bold text stays strictly at `700` (paired with `drawBoldTextInBrightColors: false`).
 */
export function resolveTerminalFontWeights(
  _platform: RendererPlatform,
  appearance: ThemeAppearance,
  preference: TerminalFontWeightPreference = 'auto',
): TerminalFontWeights {
  if (preference === 400 || preference === 500 || preference === 600) {
    return { fontWeight: preference, fontWeightBold: 700 };
  }
  if (appearance === 'dark') {
    return { fontWeight: 500, fontWeightBold: 700 };
  }
  return { fontWeight: 400, fontWeightBold: 700 };
}
