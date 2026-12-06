import {
  DEFAULT_TERMINAL_FONT_FAMILY,
  WINDOWS_TERMINAL_FONT_FAMILY,
  detectRendererPlatform,
  type RendererPlatform,
} from './platform';

export const DEFAULT_UI_FONT_NAME = 'Geist' as const;
export const DEFAULT_TERMINAL_FONT_NAME = 'JetBrains Mono' as const;
export const SYSTEM_UI_FONT_NAME = 'System UI' as const;

export const UI_FONT_STORAGE_KEY = '24hours:uiFontFamily' as const;
export const TERMINAL_FONT_STORAGE_KEY = '24hours:terminalFontFamily' as const;

export interface FontPreset {
  readonly value: string;
  readonly bundled: boolean;
  readonly isDefault?: boolean;
}

export const UI_FONT_PRESETS: readonly FontPreset[] = [
  { value: DEFAULT_UI_FONT_NAME, bundled: true, isDefault: true },
  { value: 'Inter', bundled: true },
  { value: SYSTEM_UI_FONT_NAME, bundled: false },
];

export const TERMINAL_FONT_PRESETS: readonly FontPreset[] = [
  { value: DEFAULT_TERMINAL_FONT_NAME, bundled: true, isDefault: true },
  { value: 'Geist Mono', bundled: true },
];

export const RECOMMENDED_UI_FONTS: readonly string[] = [
  'PingFang SC',
  'Noto Sans SC',
  'Source Han Sans SC',
  'SF Pro Text',
  'Segoe UI',
  'HarmonyOS Sans SC',
  'MiSans',
  'Microsoft YaHei',
  'IBM Plex Sans',
  'Roboto',
];

export const RECOMMENDED_TERMINAL_FONTS: readonly string[] = [
  'Fira Code',
  'Cascadia Code',
  'Cascadia Mono',
  'SF Mono',
  'Menlo',
  'Monaco',
  'Consolas',
  'Iosevka',
  'IBM Plex Mono',
  'Hack',
  'Maple Mono',
  'Sarasa Mono SC',
  'MesloLGS NF',
  'Source Code Pro',
  'Ubuntu Mono',
];

export const UI_FALLBACK_STACK_DEFAULT =
  "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Hiragino Sans GB', 'Noto Sans SC', 'Source Han Sans SC', 'Microsoft YaHei', sans-serif";

export const UI_FALLBACK_STACK_WIN32 =
  "'HarmonyOS Sans SC', 'MiSans', 'Noto Sans SC', 'Source Han Sans SC', 'Source Han Sans CN', 'Microsoft YaHei', 'Segoe UI', 'Microsoft YaHei UI', sans-serif";

export const CODE_FALLBACK_STACK_DEFAULT =
  "'Symbols Nerd Font Mono', 'Symbols Nerd Font', 'PingFang SC', 'Noto Sans Mono CJK SC', 'Noto Sans CJK SC', 'Microsoft YaHei UI', 'Microsoft YaHei', ui-monospace, monospace";

export const CODE_FALLBACK_STACK_WIN32 =
  "'Cascadia Mono', 'Consolas', 'Symbols Nerd Font Mono', 'Symbols Nerd Font', 'Sarasa Mono SC', 'Noto Sans Mono CJK SC', 'Noto Sans CJK SC', 'Source Han Sans SC', 'Source Han Sans CN', 'HarmonyOS Sans SC', 'MiSans', 'Microsoft YaHei', ui-monospace, monospace";

const UNSAFE_CSS_FONT_CHARS_RE = /[\x00-\x1f\x7f;{}()'"`\\,/<>@!:[\]=?*]/g;
const MAX_FONT_NAME_LENGTH = 120;

const CANONICAL_UI_PRESET_MAP: Readonly<Record<string, string>> = {
  geist: DEFAULT_UI_FONT_NAME,
  'geist variable': DEFAULT_UI_FONT_NAME,
  inter: 'Inter',
  'inter variable': 'Inter',
  'system ui': SYSTEM_UI_FONT_NAME,
  'system-ui': SYSTEM_UI_FONT_NAME,
};

const CANONICAL_TERMINAL_PRESET_MAP: Readonly<Record<string, string>> = {
  'jetbrains mono': DEFAULT_TERMINAL_FONT_NAME,
  'jetbrains mono variable': DEFAULT_TERMINAL_FONT_NAME,
  'geist mono': 'Geist Mono',
  'geist mono variable': 'Geist Mono',
};

/**
 * Strips ASCII control characters and CSS syntax-breaking characters (`;`, `{`, `}`,
 * quotes, backslashes, parens, commas, slashes, etc.) so arbitrary user or system
 * font names can never escape a single-quoted CSS font-family token.
 */
export function sanitizeFontFamilyName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(UNSAFE_CSS_FONT_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_FONT_NAME_LENGTH);
}

export function normalizeUiFontFamily(raw: unknown): string {
  const cleaned = sanitizeFontFamilyName(raw);
  if (!cleaned) return DEFAULT_UI_FONT_NAME;
  return CANONICAL_UI_PRESET_MAP[cleaned.toLowerCase()] ?? cleaned;
}

export function normalizeTerminalFontFamily(raw: unknown): string {
  const cleaned = sanitizeFontFamilyName(raw);
  if (!cleaned) return DEFAULT_TERMINAL_FONT_NAME;
  return CANONICAL_TERMINAL_PRESET_MAP[cleaned.toLowerCase()] ?? cleaned;
}

export function quoteCssFontName(name: string): string {
  const cleaned = sanitizeFontFamilyName(name);
  return cleaned ? `'${cleaned}'` : '';
}

export function buildUiFontFamilyCss(
  fontName: string = DEFAULT_UI_FONT_NAME,
  platform: RendererPlatform = detectRendererPlatform(),
): string {
  const normalized = normalizeUiFontFamily(fontName);
  const fallback = platform === 'win32' ? UI_FALLBACK_STACK_WIN32 : UI_FALLBACK_STACK_DEFAULT;

  if (normalized === SYSTEM_UI_FONT_NAME) {
    return platform === 'win32'
      ? `'Segoe UI', ${UI_FALLBACK_STACK_WIN32}`
      : `system-ui, ${UI_FALLBACK_STACK_DEFAULT}`;
  }
  if (normalized === DEFAULT_UI_FONT_NAME) {
    return `'Geist Variable', 'Geist', ${fallback}`;
  }
  if (normalized === 'Inter') {
    return `'Inter Variable', 'Inter', ${fallback}`;
  }
  return `${quoteCssFontName(normalized)}, 'Geist Variable', 'Geist', ${fallback}`;
}

export function buildMonoCodeFontFamilyCss(
  fontName: string = DEFAULT_TERMINAL_FONT_NAME,
  platform: RendererPlatform = detectRendererPlatform(),
): string {
  const normalized = normalizeTerminalFontFamily(fontName);
  const fallback = platform === 'win32' ? CODE_FALLBACK_STACK_WIN32 : CODE_FALLBACK_STACK_DEFAULT;

  if (normalized === DEFAULT_TERMINAL_FONT_NAME) {
    return `'JetBrains Mono Variable', 'JetBrains Mono', ${fallback}`;
  }
  if (normalized === 'Geist Mono') {
    return `'Geist Mono Variable', 'Geist Mono', 'JetBrains Mono Variable', 'JetBrains Mono', ${fallback}`;
  }
  return `${quoteCssFontName(normalized)}, 'JetBrains Mono Variable', 'JetBrains Mono', ${fallback}`;
}

export function buildTerminalFontFamilyCss(
  fontName: string = DEFAULT_TERMINAL_FONT_NAME,
  platform: RendererPlatform = detectRendererPlatform(),
): string {
  const normalized = normalizeTerminalFontFamily(fontName);
  const baseDefault =
    platform === 'win32' ? WINDOWS_TERMINAL_FONT_FAMILY : DEFAULT_TERMINAL_FONT_FAMILY;

  if (normalized === DEFAULT_TERMINAL_FONT_NAME) {
    return baseDefault;
  }
  if (normalized === 'Geist Mono') {
    return `'Geist Mono Variable', 'Geist Mono', ${baseDefault}`;
  }
  return `${quoteCssFontName(normalized)}, ${baseDefault}`;
}

/**
 * Returns the primary font face descriptor for `document.fonts.load(...)` so
 * xterm.js can await webfont loading before re-measuring character cell metrics.
 */
export function resolveTerminalFontLoadDescriptor(
  fontName: string,
  fontSize: number,
  fontWeight: number = 400,
): string {
  const normalized = normalizeTerminalFontFamily(fontName);
  if (normalized === DEFAULT_TERMINAL_FONT_NAME) {
    return `${fontWeight} ${fontSize}px 'JetBrains Mono Variable'`;
  }
  if (normalized === 'Geist Mono') {
    return `${fontWeight} ${fontSize}px 'Geist Mono Variable'`;
  }
  return `${fontWeight} ${fontSize}px ${quoteCssFontName(normalized)}`;
}

export function applyFontFamiliesToDocument(
  uiFontFamily: string,
  terminalFontFamily: string,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
  platform: RendererPlatform = detectRendererPlatform(),
): { uiCss: string; monoCss: string } {
  const uiCss = buildUiFontFamilyCss(uiFontFamily, platform);
  const monoCss = buildMonoCodeFontFamilyCss(terminalFontFamily, platform);
  if (doc?.documentElement) {
    doc.documentElement.style.setProperty('--ui-font-family', uiCss);
    doc.documentElement.style.setProperty('--mono-font-family', monoCss);
    doc.documentElement.dataset.uiFont = normalizeUiFontFamily(uiFontFamily);
    doc.documentElement.dataset.terminalFont = normalizeTerminalFontFamily(terminalFontFamily);
  }
  return { uiCss, monoCss };
}
