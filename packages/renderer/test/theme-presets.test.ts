// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getThemePreset, isThemePresetId, THEME_PRESETS, type ThemePreset } from '../src/theme/presets';

const ansiSlots = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
] as const;

function shellColors(preset: ThemePreset) {
  const root = document.documentElement;
  root.classList.toggle('dark', preset.appearance === 'dark');
  root.dataset.theme = preset.id;
  const style = getComputedStyle(root);
  return (name: string) => style.getPropertyValue(name).trim();
}

// WCAG 2 relative luminance, using linearized sRGB channels.
function luminance(hex: string, transformChannel = (value: number) => value): number {
  const channels = /^#([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  if (!channels) throw new Error(`Expected an opaque sRGB color, received ${hex}`);
  const [r, g, b] = channels.slice(1).map((channel) => {
    const value = Math.min(1, transformChannel(parseInt(channel, 16) / 255));
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(foreground: string, background: string, transformBackground?: (value: number) => number): number {
  const a = luminance(foreground);
  const b = luminance(background, transformBackground);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

// 提交图泳道色用 oklch 写，按 CSS Color 4 换成 sRGB，再按浏览器的做法混色、叠底
type Rgb = [number, number, number];
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const fromLinear = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const hexRgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as Rgb;
function oklabToRgb([L, a, b]: Rgb): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((c) => Math.min(1, Math.max(0, fromLinear(c)))) as Rgb;
}
function rgbToOklab(rgb: Rgb): Rgb {
  const [r, g, b] = rgb.map(toLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
function oklchToOklab(value: string): Rgb {
  const match = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(value);
  if (!match) throw new Error(`Expected oklch(L C H), received ${value}`);
  const [L, C, H] = match.slice(1).map(Number) as Rgb;
  return [L, C * Math.cos((H * Math.PI) / 180), C * Math.sin((H * Math.PI) / 180)];
}
const rgbLuminance = (rgb: Rgb) => {
  const [r, g, b] = rgb.map(toLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const rgbContrast = (a: Rgb, b: Rgb) => {
  const [x, y] = [rgbLuminance(a), rgbLuminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};

describe('shell and terminal presets', () => {
  const style = document.createElement('style');
  beforeAll(() => {
    style.textContent = readFileSync(join(import.meta.dirname, '../src/index.css'), 'utf8');
    document.head.append(style);
  });
  afterAll(() => {
    style.remove();
    document.documentElement.classList.remove('dark');
    delete document.documentElement.dataset.theme;
  });

  it('offers nine dark and two light presets, with stable persisted IDs', () => {
    const idsFor = (appearance: 'dark' | 'light') => THEME_PRESETS.filter((p) => p.appearance === appearance).map((p) => p.id);
    expect(idsFor('dark')).toEqual([
      'everforest-dark', 'tokyo-night', 'catppuccin-mocha', 'nord', 'gruvbox-dark', 'graphite', 'moss', 'dark', 'obsidian',
    ]);
    expect(idsFor('light')).toEqual(['light', 'everforest-light']);
    for (const preset of THEME_PRESETS) {
      expect(isThemePresetId(preset.id)).toBe(true);
      expect(getThemePreset(preset.id)).toBe(preset);
    }
    for (const invalid of [null, '', 'solarized', '__proto__']) expect(isThemePresetId(invalid)).toBe(false);
  });

  it.each(THEME_PRESETS)('$id supplies all ANSI slots and matches its terminal surround byte for byte', (preset) => {
    const { xtermTheme } = preset;
    for (const slot of ansiSlots) expect(xtermTheme[slot], slot).toMatch(/^#[a-f\d]{6}$/i);
    expect(xtermTheme.scrollbarSliderBackground).toMatch(/^rgba?\(/);
    expect(xtermTheme.scrollbarSliderHoverBackground).toMatch(/^rgba?\(/);
    expect(xtermTheme.scrollbarSliderActiveBackground).toMatch(/^rgba?\(/);
    const color = shellColors(preset);
    expect(color('--bg-app')).toBe(preset.appBackground);
    expect(color('--bg-terminal')).toBe(xtermTheme.background);
    expect(contrast(xtermTheme.foreground, xtermTheme.background)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps xterm v6 virtual scrollbar CSS free of legacy viewport overflow and screen width overrides and hides scrollbar arrows', () => {
    const css = readFileSync(join(import.meta.dirname, '../src/index.css'), 'utf8');
    expect(css).not.toMatch(/\.xterm\s+\.xterm-viewport\s*\{[^}]*overflow-y\s*:/s);
    expect(css).not.toMatch(/\.xterm-screen\s*\{[^}]*width\s*:\s*100%/s);
    expect(css).toMatch(/\*::-webkit-scrollbar-button\s*\{\s*display\s*:\s*none\s*;/s);
  });

  it.each(THEME_PRESETS.filter((p) => p.appearance === 'dark'))(
    '$id keeps brightBlack at >= 4.5:1 AA contrast and differentiates all 8 normal vs bright ANSI slots',
    (preset) => {
      const { xtermTheme } = preset;
      expect(contrast(xtermTheme.brightBlack, xtermTheme.background)).toBeGreaterThanOrEqual(4.5);
      const normalSlots = ansiSlots.slice(0, 8);
      const brightSlots = ansiSlots.slice(8, 16);
      for (let i = 0; i < 8; i += 1) {
        const normalHex = xtermTheme[normalSlots[i]!];
        const brightHex = xtermTheme[brightSlots[i]!];
        expect(brightHex.toLowerCase(), `${preset.id} ${brightSlots[i]}`).not.toBe(normalHex.toLowerCase());
        expect(luminance(brightHex), `${preset.id} ${brightSlots[i]} brighter than ${normalSlots[i]}`).toBeGreaterThan(
          luminance(normalHex),
        );
      }
    },
  );

  it.each(THEME_PRESETS)('$id keeps action labels and body text readable in every state', (preset) => {
    const color = shellColors(preset);
    const accent = color('--accent');
    expect(contrast('#ffffff', accent), 'ready and pending accent button').toBeGreaterThanOrEqual(5.48);
    expect(contrast('#ffffff', accent, (channel) => channel * 1.1), 'hovered accent button and shortcut').toBeGreaterThanOrEqual(4.5);
    expect(contrast('#ffffff', accent, (channel) => channel * 0.92 + 0.08), 'shortcut on 8% white').toBeGreaterThanOrEqual(4.5);
    expect(contrast(color('--text-secondary'), color('--bg-elevated')), 'unavailable action').toBeGreaterThanOrEqual(4.5);
    for (const surface of ['--bg-app', '--bg-surface', '--bg-terminal']) {
      expect(contrast(color('--text-primary'), color(surface)), surface).toBeGreaterThanOrEqual(4.5);
    }
  });

  // 徽标的配比与 components/ui/badge.tsx 的 LANE 一致：淡底 10%，文字朝主文字色混一半
  it.each(THEME_PRESETS)('$id keeps commit-graph lanes legible: lane strokes >= 3:1 and lane badge text >= 4.5:1 on app, surface, and elevated (D38)', (preset) => {
    const color = shellColors(preset);
    const textLab = rgbToOklab(hexRgb(color('--text-primary')));
    for (let lane = 0; lane < 6; lane++) {
      const laneLab = oklchToOklab(color(`--git-lane-${lane}`));
      const stroke = oklabToRgb(laneLab);
      const badgeText = oklabToRgb(laneLab.map((v, i) => v * 0.5 + textLab[i]! * 0.5) as Rgb);
      for (const surface of ['--bg-app', '--bg-surface', '--bg-elevated']) {
        const bg = hexRgb(color(surface));
        const badgeBg = stroke.map((v, i) => v * 0.1 + bg[i]! * 0.9) as Rgb;
        expect(rgbContrast(stroke, bg), `--git-lane-${lane} on ${surface}`).toBeGreaterThanOrEqual(3);
        expect(rgbContrast(badgeText, badgeBg), `lane ${lane} badge text on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it.each(THEME_PRESETS)('$id keeps small sidebar, card, and terminal-header labels (--text-muted / --text-faint / --text-secondary) at AA contrast on rail, surface, and terminal', (preset) => {
    const color = shellColors(preset);
    for (const surface of ['--bg-rail', '--bg-surface', '--bg-terminal']) {
      for (const text of ['--text-secondary', '--text-muted', '--text-faint']) {
        expect(contrast(color(text), color(surface)), `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it.each(THEME_PRESETS.filter((p) => p.appearance === 'dark'))(
    '$id enforces dark deep-well luminance hierarchy (luminance(--bg-terminal) < luminance(--bg-rail)) and byte-identical bootstrap',
    (preset) => {
      const color = shellColors(preset);
      const terminalBg = color('--bg-terminal');
      const railBg = color('--bg-rail');
      expect(terminalBg).toBe(preset.xtermTheme.background);
      expect(color('--bg-app')).toBe(preset.appBackground);
      expect(luminance(terminalBg), `${preset.id} terminal darker than rail`).toBeLessThan(
        luminance(railBg),
      );
      expect(contrast(preset.xtermTheme.foreground, terminalBg)).toBeGreaterThanOrEqual(11);
      expect(contrast(preset.xtermTheme.brightBlack, terminalBg)).toBeGreaterThanOrEqual(4.5);

      const html = readFileSync(join(import.meta.dirname, '../index.html'), 'utf8');
      expect(html).toContain(`'${preset.id}': ['dark', '${preset.appBackground}']`);
    },
  );

  it('sets deep-well terminal backgrounds on the named dark presets while keeping light presets unchanged', () => {
    expect(getThemePreset('everforest-dark').xtermTheme.background).toBe('#1e2426');
    expect(getThemePreset('tokyo-night').xtermTheme.background).toBe('#13141c');
    expect(getThemePreset('catppuccin-mocha').xtermTheme.background).toBe('#14141f');
    expect(getThemePreset('nord').xtermTheme.background).toBe('#222731');
    expect(getThemePreset('gruvbox-dark').xtermTheme.background).toBe('#1d2021');
    expect(getThemePreset('gruvbox-dark').xtermTheme.black).toBe('#1d2021');
    expect(getThemePreset('graphite').xtermTheme.background).toBe('#17191d');
    expect(getThemePreset('graphite').xtermTheme.foreground).toBe('#d2d4d9');
    expect(getThemePreset('moss').xtermTheme.background).toBe('#151c19');
    expect(getThemePreset('moss').xtermTheme.foreground).toBe('#cdd7ce');
    expect(getThemePreset('dark').xtermTheme.background).toBe('#14161a');
    expect(getThemePreset('obsidian').xtermTheme.background).toBe('#0d0e11');
    expect(getThemePreset('light').xtermTheme.background).toBe('#fafafa');
    expect(getThemePreset('everforest-light').xtermTheme.background).toBe('#fdf6e3');
  });

  it('paints a saved light preset before React updates the default dark class', () => {
    const root = document.documentElement;
    root.classList.add('dark');
    root.dataset.theme = 'light';
    expect(getComputedStyle(root).getPropertyValue('--bg-terminal').trim()).toBe('#fafafa');
    root.dataset.theme = 'unknown';
    expect(getComputedStyle(root).getPropertyValue('--bg-terminal').trim()).toBe('#14161a');
  });

  it('preserves Everforest Dark Hard deep-well palette with high-contrast foreground and luminous bright tier', () => {
    const preset = getThemePreset('everforest-dark');
    expect(preset.xtermTheme).toMatchObject({
      background: '#1e2426', foreground: '#d9ded8', cursor: '#d9ded8',
      selectionBackground: '#3d484d', selectionForeground: '#d9ded8',
    });
    expect(contrast(preset.xtermTheme.foreground, preset.xtermTheme.background)).toBeGreaterThanOrEqual(11.5);
    expect(contrast(preset.xtermTheme.brightWhite, preset.xtermTheme.background)).toBeGreaterThanOrEqual(11.5);
    expect(contrast(preset.xtermTheme.brightBlack, preset.xtermTheme.background)).toBeGreaterThanOrEqual(4.8);
    expect(ansiSlots.slice(0, 8).map((slot) => preset.xtermTheme[slot])).toEqual([
      '#1e2426', '#e67e80', '#a7c080', '#dbbc7f', '#7fbbb3', '#d699b6', '#83c092', '#d3c6aa',
    ]);
    expect(ansiSlots.slice(8, 16).map((slot) => preset.xtermTheme[slot])).toEqual([
      '#869095', '#f29b9d', '#bfd997', '#ecd29c', '#9dd4cc', '#e6b4cc', '#9fd9ad', '#eceee9',
    ]);
    const color = shellColors(preset);
    expect(color('--border-default')).toBe('#475258');
    expect(['--bg-app', '--bg-rail', '--bg-surface', '--bg-elevated', '--bg-hover', '--bg-terminal', '--accent-fg'].map(color)).toEqual([
      '#21282c', '#262e33', '#2b3339', '#343f44', '#3d484d', '#1e2426', '#a7c080',
    ]);
  });

  it('registers the pure-neutral Obsidian preset end to end across presets, CSS tokens, and index.html bootstrap', () => {
    const obsidian = getThemePreset('obsidian');
    expect(obsidian.appearance).toBe('dark');
    expect(obsidian.appBackground).toBe('#0b0c0f');
    expect(obsidian.xtermTheme.background).toBe('#0d0e11');
    expect(obsidian.xtermTheme.foreground).toBe('#e6e8ee');
    expect(contrast(obsidian.xtermTheme.foreground, obsidian.xtermTheme.background)).toBeGreaterThan(14);
    expect(contrast(obsidian.xtermTheme.brightBlack, obsidian.xtermTheme.background)).toBeGreaterThanOrEqual(4.5);

    const color = shellColors(obsidian);
    expect(color('--bg-app')).toBe('#0b0c0f');
    expect(color('--bg-rail')).toBe('#111317');
    expect(color('--bg-surface')).toBe('#16181d');
    expect(color('--bg-elevated')).toBe('#1e2128');
    expect(color('--bg-hover')).toBe('#262a33');
    expect(color('--bg-terminal')).toBe('#0d0e11');
    expect(color('--text-primary')).toBe('#e6e8ee');
    expect(color('--text-secondary')).toBe('#a6adb9');
    expect(color('--text-muted')).toBe('#8f97a6');
    expect(color('--text-faint')).toBe('#808899');
    expect(contrast(color('--text-faint'), color('--bg-surface'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(color('--text-faint'), color('--bg-elevated'))).toBeGreaterThanOrEqual(4.5);
    expect(color('--accent-fg')).toBe('#60a5fa');

    const html = readFileSync(join(import.meta.dirname, '../index.html'), 'utf8');
    for (const preset of THEME_PRESETS) {
      expect(html).toContain(`'${preset.id}': ['${preset.appearance}', '${preset.appBackground}']`);
    }
  });

  it('registers low-saturation Graphite and Moss dark presets with deep-well hierarchy and WCAG AA contrast', () => {
    for (const [id, expectedBg, expectedFg, expectedApp] of [
      ['graphite', '#17191d', '#d2d4d9', '#1b1d22'],
      ['moss', '#151c19', '#cdd7ce', '#18201d'],
    ] as const) {
      const preset = getThemePreset(id);
      expect(preset.appearance).toBe('dark');
      expect(preset.appBackground).toBe(expectedApp);
      expect(preset.xtermTheme.background).toBe(expectedBg);
      expect(preset.xtermTheme.foreground).toBe(expectedFg);
      expect(contrast(preset.xtermTheme.foreground, preset.xtermTheme.background)).toBeGreaterThanOrEqual(11.5);
      expect(contrast(preset.xtermTheme.brightBlack, preset.xtermTheme.background)).toBeGreaterThanOrEqual(4.5);

      const color = shellColors(preset);
      expect(color('--bg-app')).toBe(expectedApp);
      expect(color('--bg-terminal')).toBe(expectedBg);
      expect(luminance(color('--bg-terminal'))).toBeLessThan(luminance(color('--bg-rail')));
      expect(contrast(color('--text-faint'), color('--bg-surface'))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(color('--text-muted'), color('--bg-rail'))).toBeGreaterThanOrEqual(4.5);
      expect(contrast(color('--accent-fg'), color('--bg-elevated'))).toBeGreaterThanOrEqual(4.5);
    }
  });

  // 状态色先不随主题取值（D18），只分亮暗：暗色主题都要在 index.css 的暗色选择器组里，文字才会换成 300。
  // jsdom 会展开 var()，这里把 Tailwind 的色板变量换成色名，读出来就是用到的色阶
  it.each(THEME_PRESETS)('$id resolves the fixed status tokens for its appearance', (preset) => {
    const tones = [['ok', 'emerald'], ['warn', 'amber'], ['danger', 'rose'], ['info', 'sky']] as const;
    const palette = document.createElement('style');
    palette.textContent = `:root { ${tones
      .flatMap(([, hue]) => [300, 500, 700].map((step) => `--color-${hue}-${step}: ${hue}-${step};`))
      .join(' ')} }`;
    document.head.append(palette);
    try {
      const color = shellColors(preset);
      const fg = preset.appearance === 'dark' ? 300 : 700;
      for (const [tone, hue] of tones) {
        expect(color(`--${tone}-fg`), tone).toBe(`${hue}-${fg}`);
        expect(color(`--${tone}-bg`), tone).toBe(`color-mix(in oklab, ${hue}-500 10%, transparent)`);
        expect(color(`--${tone}-border`), tone).toBe(`color-mix(in oklab, ${hue}-500 30%, transparent)`);
        expect(color(`--${tone}-dot`), tone).toBe(`${hue}-500`);
      }
    } finally {
      palette.remove();
    }
  });

  it.each(THEME_PRESETS)('$id keeps focus foreground (--accent-fg / --focus-ring-color) at >= 3:1 contrast against app, surface, and elevated inputs', (preset) => {
    const color = shellColors(preset);
    const focusFg = color('--accent-fg');
    expect(['var(--accent-fg)', focusFg]).toContain(color('--focus-ring-color'));
    for (const surface of ['--bg-app', '--bg-surface', '--bg-elevated']) {
      expect(contrast(focusFg, color(surface)), surface).toBeGreaterThanOrEqual(3);
    }
  });

  it('decouples default light/dark --accent and pulse-ring working glow from emerald status tones while meeting AA contrast', () => {
    const light = shellColors(getThemePreset('light'));
    expect(light('--accent')).toBe('#1d4ed8');
    expect(light('--accent-fg')).toBe('#1d4ed8');
    expect(contrast(light('--accent-fg'), light('--bg-surface'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(light('--accent-fg'), light('--bg-app'))).toBeGreaterThanOrEqual(4.5);

    const dark = shellColors(getThemePreset('dark'));
    expect(dark('--bg-app')).toBe('#121316');
    expect(dark('--bg-rail')).toBe('#16171b');
    expect(dark('--bg-surface')).toBe('#1b1d22');
    expect(dark('--bg-elevated')).toBe('#22252b');
    expect(dark('--bg-hover')).toBe('#2a2e36');
    expect(dark('--bg-terminal')).toBe('#14161a');
    expect(dark('--text-primary')).toBe('#e2e5ec');
    expect(dark('--accent')).toBe('#1d4ed8');
    expect(dark('--accent-fg')).toBe('#60a5fa');
    expect(contrast(dark('--accent-fg'), dark('--bg-surface'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark('--accent-fg'), dark('--bg-app'))).toBeGreaterThanOrEqual(4.5);

    const html = readFileSync(join(import.meta.dirname, '../index.html'), 'utf8');
    expect(html).toContain("'dark': ['dark', '#121316']");

    const css = readFileSync(join(import.meta.dirname, '../src/index.css'), 'utf8');
    expect(css).not.toContain('--status-working');
    expect(css).not.toContain('rgba(16, 185, 129');
  });
});
