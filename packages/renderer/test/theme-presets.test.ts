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

  it('offers six dark and two light presets, with stable persisted IDs', () => {
    const idsFor = (appearance: 'dark' | 'light') => THEME_PRESETS.filter((p) => p.appearance === appearance).map((p) => p.id);
    expect(idsFor('dark')).toEqual(['everforest-dark', 'tokyo-night', 'catppuccin-mocha', 'nord', 'gruvbox-dark', 'dark']);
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

  it.each(['everforest-dark', 'nord', 'tokyo-night', 'dark'] as const)(
    '%s keeps terminal brightBlack at >= 3.8:1 contrast against its terminal background',
    (id) => {
      const { xtermTheme } = getThemePreset(id);
      expect(contrast(xtermTheme.brightBlack, xtermTheme.background)).toBeGreaterThanOrEqual(3.8);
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

  it.each(THEME_PRESETS)('$id keeps small sidebar labels and shortcut hints at AA contrast', (preset) => {
    const color = shellColors(preset);
    for (const text of ['--text-muted', '--text-faint']) {
      expect(contrast(color(text), color('--bg-rail')), text).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps the classic terminal backgrounds of the named presets', () => {
    expect(getThemePreset('tokyo-night').xtermTheme.background).toBe('#1a1b26');
    expect(getThemePreset('catppuccin-mocha').xtermTheme.background).toBe('#1e1e2e');
    expect(getThemePreset('nord').xtermTheme.background).toBe('#2e3440');
    expect(getThemePreset('gruvbox-dark').xtermTheme.background).toBe('#282828');
  });

  it('paints a saved light preset before React updates the default dark class', () => {
    const root = document.documentElement;
    root.classList.add('dark');
    root.dataset.theme = 'light';
    expect(getComputedStyle(root).getPropertyValue('--bg-terminal').trim()).toBe('#fafafa');
    root.dataset.theme = 'unknown';
    expect(getComputedStyle(root).getPropertyValue('--bg-terminal').trim()).toBe('#191b1f');
  });

  it('matches the recorded Ghostty Everforest Dark palette, including all eight bright slots', () => {
    const preset = getThemePreset('everforest-dark');
    expect(preset.xtermTheme).toMatchObject({
      background: '#2d353b', foreground: '#d3c6aa', cursor: '#d3c6aa',
      selectionBackground: '#3d484d', selectionForeground: '#d3c6aa',
    });
    expect(ansiSlots.map((slot) => preset.xtermTheme[slot])).toEqual([
      '#2d353b', '#e67e80', '#a7c080', '#dbbc7f', '#7fbbb3', '#d699b6', '#83c092', '#d3c6aa',
      '#859289', '#e67e80', '#a7c080', '#dbbc7f', '#7fbbb3', '#d699b6', '#83c092', '#d3c6aa',
    ]);
    const color = shellColors(preset);
    expect(color('--border-default')).toBe('#475258');
    expect(['--bg-app', '--bg-rail', '--bg-surface', '--bg-elevated', '--bg-hover', '--accent-fg'].map(color)).toEqual([
      '#232a2e', '#272e33', '#2d353b', '#343f44', '#3d484d', '#a7c080',
    ]);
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
    expect(dark('--bg-terminal')).toBe('#191b1f');
    expect(dark('--text-primary')).toBe('#e2e5ec');
    expect(dark('--accent')).toBe('#1d4ed8');
    expect(dark('--accent-fg')).toBe('#60a5fa');
    expect(contrast(dark('--accent-fg'), dark('--bg-surface'))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark('--accent-fg'), dark('--bg-app'))).toBeGreaterThanOrEqual(4.5);

    const html = readFileSync(join(import.meta.dirname, '../index.html'), 'utf8');
    expect(html).toContain("'dark': ['dark', '#121316']");

    const css = readFileSync(join(import.meta.dirname, '../src/index.css'), 'utf8');
    expect(css).toContain('var(--status-working, #10b981)');
    expect(css).not.toContain('rgba(16, 185, 129');
  });
});
