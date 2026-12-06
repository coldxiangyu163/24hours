import type { ISearchOptions } from '@xterm/addon-search';
import type { ITheme } from '@xterm/xterm';

export type ThemeAppearance = 'dark' | 'light';

type AnsiPalette = readonly [
  black: string, red: string, green: string, yellow: string,
  blue: string, magenta: string, cyan: string, white: string,
];

interface TerminalColors {
  background: string;
  foreground: string;
  cursor: string;
  selection: string;
  scrollbar: { background: string; hover: string; active: string };
  ansi: AnsiPalette;
  bright: AnsiPalette;
  search: { match?: string; active: string; border: string };
}

function definePreset<Id extends string>(
  id: Id,
  appearance: ThemeAppearance,
  appBackground: string,
  colors: TerminalColors,
) {
  const [black, red, green, yellow, blue, magenta, cyan, white] = colors.ansi;
  const [brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite] = colors.bright;
  const xtermTheme = {
    background: colors.background, foreground: colors.foreground,
    cursor: colors.cursor, cursorAccent: colors.background,
    selectionBackground: colors.selection, selectionForeground: colors.foreground,
    scrollbarSliderBackground: colors.scrollbar.background,
    scrollbarSliderHoverBackground: colors.scrollbar.hover,
    scrollbarSliderActiveBackground: colors.scrollbar.active,
    black, red, green, yellow, blue, magenta, cyan, white,
    brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite,
  } satisfies ITheme;
  const searchDecorations = {
    matchBackground: colors.search.match ?? colors.selection,
    matchBorder: brightBlack,
    matchOverviewRuler: brightBlack,
    activeMatchBackground: colors.search.active,
    activeMatchBorder: colors.search.border,
    activeMatchColorOverviewRuler: colors.search.border,
  } satisfies NonNullable<ISearchOptions['decorations']>;
  return { id, appearance, appBackground, xtermTheme, searchDecorations };
}

// Keep appBackground byte-identical to --bg-app and xtermTheme.background to --bg-terminal in index.css.
export const THEME_PRESETS = [
  definePreset('everforest-dark', 'dark', '#21282c', {
    background: '#1e2426', foreground: '#d9ded8', cursor: '#d9ded8', selection: '#3d484d',
    scrollbar: { background: 'rgba(217, 222, 216, 0.30)', hover: 'rgba(217, 222, 216, 0.48)', active: 'rgba(217, 222, 216, 0.66)' },
    ansi:   ['#1e2426', '#e67e80', '#a7c080', '#dbbc7f', '#7fbbb3', '#d699b6', '#83c092', '#d3c6aa'],
    bright: ['#869095', '#f29b9d', '#bfd997', '#ecd29c', '#9dd4cc', '#e6b4cc', '#9fd9ad', '#eceee9'],
    search: { active: '#47563e', border: '#a7c080' },
  }),
  definePreset('tokyo-night', 'dark', '#16161e', {
    background: '#13141c', foreground: '#c0caf5', cursor: '#c0caf5', selection: '#283457',
    scrollbar: { background: 'rgba(192, 202, 245, 0.30)', hover: 'rgba(192, 202, 245, 0.48)', active: 'rgba(192, 202, 245, 0.66)' },
    ansi:   ['#15161e', '#f7768e', '#9ece6a', '#e0af68', '#7aa2f7', '#bb9af7', '#7dcfff', '#a9b1d6'],
    bright: ['#7f8ab8', '#ff899d', '#9fe044', '#faba4a', '#8db0ff', '#c7a9ff', '#a4daff', '#c0caf5'],
    search: { active: '#394b70', border: '#7aa2f7' },
  }),
  definePreset('catppuccin-mocha', 'dark', '#11111b', {
    background: '#14141f', foreground: '#cdd6f4', cursor: '#f5e0dc', selection: '#45475a',
    scrollbar: { background: 'rgba(205, 214, 244, 0.30)', hover: 'rgba(205, 214, 244, 0.48)', active: 'rgba(205, 214, 244, 0.66)' },
    ansi:   ['#45475a', '#f38ba8', '#a6e3a1', '#f9e2af', '#89b4fa', '#f5c2e7', '#94e2d5', '#bac2de'],
    bright: ['#868ca6', '#f8a9bf', '#c1f0bd', '#fcf0cf', '#a8c9fc', '#fad9f1', '#b3eee4', '#e2e8fa'],
    search: { active: '#554462', border: '#cba6f7' },
  }),
  definePreset('nord', 'dark', '#242933', {
    background: '#222731', foreground: '#d8dee9', cursor: '#d8dee9', selection: '#434c5e',
    scrollbar: { background: 'rgba(216, 222, 233, 0.30)', hover: 'rgba(216, 222, 233, 0.48)', active: 'rgba(216, 222, 233, 0.66)' },
    ansi:   ['#3b4252', '#bf616a', '#a3be8c', '#ebcb8b', '#81a1c1', '#b48ead', '#88c0d0', '#e5e9f0'],
    bright: ['#94a3bd', '#d88088', '#bdd4a9', '#f4dca8', '#9ebbd8', '#cdaac6', '#a2d4e2', '#eceff4'],
    search: { active: '#435766', border: '#88c0d0' },
  }),
  definePreset('gruvbox-dark', 'dark', '#1d2021', {
    background: '#1d2021', foreground: '#ebdbb2', cursor: '#ebdbb2', selection: '#504945',
    scrollbar: { background: 'rgba(235, 219, 178, 0.30)', hover: 'rgba(235, 219, 178, 0.48)', active: 'rgba(235, 219, 178, 0.66)' },
    ansi:   ['#1d2021', '#cc241d', '#98971a', '#d79921', '#458588', '#b16286', '#689d6a', '#a89984'],
    bright: ['#9d8e7e', '#fb4934', '#b8bb26', '#fabd2f', '#83a598', '#d3869b', '#8ec07c', '#ebdbb2'],
    search: { active: '#624c31', border: '#fabd2f' },
  }),
  definePreset('graphite', 'dark', '#1b1d22', {
    background: '#17191d', foreground: '#d2d4d9', cursor: '#d2d4d9', selection: '#373c48',
    scrollbar: { background: 'rgba(210, 212, 217, 0.28)', hover: 'rgba(210, 212, 217, 0.46)', active: 'rgba(210, 212, 217, 0.64)' },
    ansi:   ['#23262d', '#cf8286', '#8fb497', '#cbb082', '#849fc0', '#b395b8', '#7faeb0', '#c6c9d1'],
    bright: ['#808694', '#e29da1', '#a8ccaf', '#dec79e', '#a0bad9', '#c9aed0', '#9ac7c9', '#e4e6ec'],
    search: { active: '#344154', border: '#8fa9cc' },
  }),
  definePreset('moss', 'dark', '#18201d', {
    background: '#151c19', foreground: '#cdd7ce', cursor: '#cdd7ce', selection: '#34433c',
    scrollbar: { background: 'rgba(205, 215, 206, 0.28)', hover: 'rgba(205, 215, 206, 0.46)', active: 'rgba(205, 215, 206, 0.64)' },
    ansi:   ['#1f2924', '#cc827e', '#8cb592', '#c9b382', '#7da4b0', '#b494ad', '#7ab0a3', '#c1ccc2'],
    bright: ['#7b8e83', '#e09e9a', '#a6ceac', '#dec99c', '#99bfcb', '#caaec4', '#96cabd', '#e1eae2'],
    search: { active: '#2f4539', border: '#8cb89b' },
  }),
  definePreset('dark', 'dark', '#121316', {
    background: '#14161a', foreground: '#e2e5ec', cursor: '#93c5fd', selection: 'rgba(96, 165, 250, 0.24)',
    scrollbar: { background: 'rgba(226, 229, 236, 0.24)', hover: 'rgba(226, 229, 236, 0.42)', active: 'rgba(226, 229, 236, 0.58)' },
    ansi:   ['#22252b', '#e57373', '#6bc497', '#e5c07b', '#6ea8fe', '#c099ff', '#5ccfe6', '#c8ceda'],
    bright: ['#7d8594', '#f29b9b', '#8cd6b0', '#f0d399', '#94bfff', '#d4b8ff', '#85ddf0', '#eef1f6'],
    search: { match: '#2a2e36', active: '#294066', border: '#60a5fa' },
  }),
  definePreset('obsidian', 'dark', '#0b0c0f', {
    background: '#0d0e11', foreground: '#e6e8ee', cursor: '#93c5fd', selection: 'rgba(96, 165, 250, 0.24)',
    scrollbar: { background: 'rgba(230, 232, 238, 0.22)', hover: 'rgba(230, 232, 238, 0.38)', active: 'rgba(230, 232, 238, 0.54)' },
    ansi:   ['#1e2128', '#e06c75', '#5ec28b', '#e2b86b', '#5c9dff', '#b88cff', '#4cc6df', '#c7cdd9'],
    bright: ['#7c8496', '#f58e96', '#84dfb0', '#f3d18d', '#89baff', '#d2b3ff', '#7de0f4', '#f0f2f7'],
    search: { match: '#262a33', active: '#294066', border: '#60a5fa' },
  }),
  definePreset('light', 'light', '#f5f5f7', {
    background: '#fafafa', foreground: '#18181b', cursor: '#059669', selection: 'rgba(5, 150, 105, 0.20)',
    scrollbar: { background: 'rgba(24, 24, 27, 0.28)', hover: 'rgba(24, 24, 27, 0.46)', active: 'rgba(24, 24, 27, 0.62)' },
    ansi:   ['#18181b', '#b91c1c', '#047857', '#b45309', '#1d4ed8', '#7e22ce', '#0e7490', '#52525b'],
    bright: ['#52525b', '#dc2626', '#057a55', '#a16207', '#2563eb', '#9333ea', '#0c7792', '#09090b'],
    search: { match: '#e4e4e7', active: '#b5ddcc', border: '#047857' },
  }),
  definePreset('everforest-light', 'light', '#f1edd8', {
    background: '#fdf6e3', foreground: '#5c6a72', cursor: '#526451', selection: '#e0e6ce',
    scrollbar: { background: 'rgba(92, 106, 114, 0.30)', hover: 'rgba(92, 106, 114, 0.48)', active: 'rgba(92, 106, 114, 0.64)' },
    ansi:   ['#5c6a72', '#ae382c', '#526a16', '#906218', '#286c88', '#a34882', '#30745e', '#687260'],
    bright: ['#737c6c', '#b93e32', '#536f14', '#91620d', '#256c8a', '#a84082', '#29765d', '#43524d'],
    search: { active: '#cbd7aa', border: '#526a30' },
  }),
] as const;

export type ThemePreset = (typeof THEME_PRESETS)[number];
export type ThemePresetId = ThemePreset['id'];

const presetsById = new Map<string, ThemePreset>(THEME_PRESETS.map((preset) => [preset.id, preset]));

export function isThemePresetId(value: unknown): value is ThemePresetId {
  return typeof value === 'string' && presetsById.has(value);
}

export function getThemePreset(id: ThemePresetId): ThemePreset {
  return presetsById.get(id)!;
}

export function getSearchDecorations(id: ThemePresetId): NonNullable<ISearchOptions['decorations']> {
  return getThemePreset(id).searchDecorations;
}
