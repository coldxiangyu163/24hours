import type { ThemeAppearance } from '../theme/presets';
import type { TwentyFourHoursBridge } from '../vite-env';

export type RendererPlatform = 'win32' | 'darwin' | 'linux';

export interface TerminalFontWeights {
  fontWeight: 400 | 500;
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
 * Optical font-weight compensation for xterm.js on Windows DirectWrite/Canvas:
 * macOS CoreText applies subtle stroke dilation on dark backgrounds, whereas
 * Windows renders 400-weight variable/CJK strokes noticeably thinner. Using
 * `500` on dark Windows themes fills JetBrains Mono Variable and modern CJK
 * Medium cuts while staying cleanly at Regular on stock `Microsoft YaHei`.
 */
export function resolveTerminalFontWeights(
  platform: RendererPlatform,
  appearance: ThemeAppearance,
): TerminalFontWeights {
  if (platform === 'win32' && appearance === 'dark') {
    return { fontWeight: 500, fontWeightBold: 700 };
  }
  return { fontWeight: 400, fontWeightBold: 700 };
}
