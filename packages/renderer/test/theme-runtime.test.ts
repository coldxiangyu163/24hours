// @vitest-environment jsdom
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import type { useAppStore } from '../src/store/appStore';
import { getThemePreset, THEME_PRESETS, type ThemePresetId } from '../src/theme/presets';

type ThemeStore = typeof useAppStore;

async function reloadStore(): Promise<ThemeStore> {
  // Each import must evaluate the same store bootstrap that runs on a window reload.
  vi.resetModules();
  return (await import('../src/store/appStore')).useAppStore;
}

function expectTheme(store: ThemeStore, id: ThemePresetId): void {
  const { appearance } = getThemePreset(id);
  const root = document.documentElement;
  expect(store.getState()).toMatchObject({ themePreset: id, theme: appearance });
  expect(root.dataset.theme).toBe(id);
  expect(root.classList.contains('dark')).toBe(appearance === 'dark');
  expect(root.style.colorScheme).toBe(appearance);
  expect(root.classList.contains('shell')).toBe(true);
}

describe('renderer theme preferences', () => {
  beforeEach(() => {
    window.localStorage.clear();
    const root = document.documentElement;
    root.className = 'shell dark';
    root.dataset.theme = 'stale';
    root.style.colorScheme = 'dark';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sets the saved preset on the document before the React entry point runs', () => {
    const page = new JSDOM(indexHtml, {
      url: 'https://renderer.test/',
      runScripts: 'dangerously',
      beforeParse(window) {
        window.localStorage.setItem('24hours:theme', 'everforest-light');
      },
    });
    try {
      expect(page.window.document.documentElement.dataset.theme).toBe('everforest-light');
    } finally {
      page.window.close();
    }
  });

  it.each(THEME_PRESETS)('restores $id from the existing storage key', async ({ id }) => {
    window.localStorage.setItem('24hours:theme', id);
    expectTheme(await reloadStore(), id);
  });

  it.each([null, '', 'unknown-preset', '__proto__'])('falls back to Carbon for %j', async (saved) => {
    if (saved !== null) window.localStorage.setItem('24hours:theme', saved);
    expectTheme(await reloadStore(), 'dark');
  });

  it('supports both setters, including exact legacy IDs, without changing the selected pane', async () => {
    const store = await reloadStore();
    store.setState({ focusedPaneId: 'build', activePaneTab: 'Backend' });
    const { setTheme, setThemePreset } = store.getState();
    setThemePreset('everforest-dark');
    expectTheme(store, 'everforest-dark');
    setTheme('tokyo-night');
    expectTheme(store, 'tokyo-night');
    expect(window.localStorage.getItem('24hours:theme')).toBe('tokyo-night');
    setTheme('dark');
    expectTheme(store, 'dark');
    setTheme('light');
    expectTheme(store, 'light');
    setThemePreset('unrecognized' as ThemePresetId);
    expectTheme(store, 'dark');
    expect(window.localStorage.getItem('24hours:theme')).toBe('dark');
    expect(store.getState()).toMatchObject({ focusedPaneId: 'build', activePaneTab: 'Backend' });
  });

  it('toggles back to the most recent preset of each appearance across reloads', async () => {
    window.localStorage.setItem('24hours:theme', 'tokyo-night');
    let store = await reloadStore();
    store.getState().toggleTheme();
    expectTheme(store, 'light');
    store.getState().setThemePreset('everforest-light');

    store = await reloadStore();
    expectTheme(store, 'everforest-light');
    store.getState().toggleTheme();
    expectTheme(store, 'tokyo-night');
    store.getState().setThemePreset('nord');

    store = await reloadStore();
    expectTheme(store, 'nord');
    store.getState().toggleTheme();
    expectTheme(store, 'everforest-light');
    store.getState().toggleTheme();
    expectTheme(store, 'nord');
  });

  it.each(['light', 'missing'])('ignores unusable alternate preset %s', async (alternate) => {
    window.localStorage.setItem('24hours:theme', 'everforest-light');
    window.localStorage.setItem('24hours:alternateTheme', alternate);
    const store = await reloadStore();
    store.getState().toggleTheme();
    expectTheme(store, 'dark');
    store.getState().toggleTheme();
    expectTheme(store, 'everforest-light');
  });

  it('retains the latest pair in memory when writes fail', async () => {
    window.localStorage.setItem('24hours:theme', 'nord');
    const store = await reloadStore();
    vi.spyOn(window.Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    store.getState().setThemePreset('gruvbox-dark');
    store.getState().setThemePreset('everforest-light');
    store.getState().toggleTheme();
    expectTheme(store, 'gruvbox-dark');
    store.getState().toggleTheme();
    expectTheme(store, 'everforest-light');
    expect(window.localStorage.getItem('24hours:theme')).toBe('nord');
  });

  it('can start and switch themes when all storage access is denied', async () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage unavailable', 'SecurityError');
    });
    const store = await reloadStore();
    expectTheme(store, 'dark');
    store.getState().setThemePreset('catppuccin-mocha');
    store.getState().toggleTheme();
    expectTheme(store, 'light');
    store.getState().toggleTheme();
    expectTheme(store, 'catppuccin-mocha');
  });
});
