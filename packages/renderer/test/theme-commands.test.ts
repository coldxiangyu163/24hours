// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSystemPaletteItems, CommandPalette } from '../src/components/layout/CommandPalette';
import { translate } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';
import { THEME_PRESETS } from '../src/theme/presets';

it('keeps the original system actions in order when no preset handler is supplied', () => {
  const params = {
    theme: 'dark' as const,
    onRefreshWorkspace: vi.fn(),
    onToggleTheme: vi.fn(),
    onOpenShortcutsAbout: vi.fn(),
  };
  const ids = ['action-toggle-theme', 'action-switch-language', 'action-shortcuts-about'];
  expect(buildSystemPaletteItems(params).map((item) => item.id)).toEqual(ids);
  expect(buildSystemPaletteItems({ ...params, activeWorkspaceName: 'Project' }).map((item) => item.id))
    .toEqual(['action-refresh-workspace', ...ids]);
});

const needsScrollIntoView = !Element.prototype.scrollIntoView;
beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (needsScrollIntoView) Element.prototype.scrollIntoView = vi.fn();
});
afterAll(() => {
  if (needsScrollIntoView) Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  vi.unstubAllGlobals();
});

describe.each(['en', 'zh-CN'] as const)('theme commands in %s', (locale) => {
  let root: Root;
  let container: HTMLDivElement;
  let input: HTMLInputElement;
  const onClose = vi.fn();

  beforeEach(async () => {
    useAppStore.setState({ locale });
    useAppStore.getState().setThemePreset('light');
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    onClose.mockClear();
    await act(async () => {
      root.render(createElement(CommandPalette, { open: true, onClose, onNewTask: vi.fn(), onNewPatrol: vi.fn() }));
    });
    input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    const initial = useAppStore.getInitialState();
    useAppStore.getState().setThemePreset(initial.themePreset);
    useAppStore.setState({ locale: initial.locale });
    localStorage.clear();
  });

  async function search(query: string) {
    // Use the native setter to simulate user input on React's controlled field.
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, query);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function firstResult() {
    return container.querySelector<HTMLButtonElement>('button[data-palette-index="0"]');
  }

  async function selectFirst() {
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
  }

  it('lists all presets for 主题 and theme alongside the general toggle', async () => {
    const expected = THEME_PRESETS.map(({ id }) => `command-item-action-theme-${id}`).sort();
    for (const query of ['主题', 'theme']) {
      await search(query);
      const buttons = container.querySelectorAll<HTMLButtonElement>('[data-testid^="command-item-action-theme-"]');
      expect(Array.from(buttons, (button) => button.dataset.testid).sort()).toEqual(expected);
      expect(container.querySelector('[data-testid="command-item-action-toggle-theme"]')).toBeTruthy();
    }
  });

  it('finds both localized names, English brands, and Chinese aliases', async () => {
    for (const { id } of THEME_PRESETS) {
      const nameKey = `theme.preset.${id}` as const;
      for (const language of ['en', 'zh-CN'] as const) {
        await search(translate(language, nameKey));
        expect(firstResult()?.dataset.testid).toBe(`command-item-action-theme-${id}`);
        expect(firstResult()?.textContent).toContain(translate(locale, nameKey));
      }
    }
    for (const [query, id] of Object.entries({
      ghostty: 'everforest-dark', 常青森林深色: 'everforest-dark', 东京之夜: 'tokyo-night',
      摩卡: 'catppuccin-mocha', 北欧: 'nord', 复古: 'gruvbox-dark', 常绿森林浅色: 'everforest-light',
      黑曜石: 'obsidian', 纯黑: 'obsidian', oled: 'obsidian',
    })) {
      await search(query);
      expect(firstResult()?.dataset.testid).toBe(`command-item-action-theme-${id}`);
    }
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('leaves candidate keys to the IME with %j', async (ime) => {
    await search('北欧');
    expect(firstResult()?.dataset.testid).toBe('command-item-action-theme-nord');
    await act(async () => {
      for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) {
        const event = new KeyboardEvent('keydown', { key, ...ime, bubbles: true, cancelable: true });
        expect(input.dispatchEvent(event), key).toBe(true);
      }
      const escape = new KeyboardEvent('keydown', { key: 'Escape', ...ime, cancelable: true });
      expect(window.dispatchEvent(escape)).toBe(true);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(useAppStore.getState().themePreset).toBe('light');

    await selectFirst();
    expect(useAppStore.getState().themePreset).toBe('nord');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('runs every preset by canonical ID and still toggles appearance with the general command', async () => {
    for (const { id, appearance } of THEME_PRESETS) {
      await search(id);
      expect(firstResult()?.dataset.testid).toBe(`command-item-action-theme-${id}`);
      await selectFirst();
      expect(useAppStore.getState()).toMatchObject({ themePreset: id, theme: appearance });
    }
    await search('toggle theme');
    expect(firstResult()?.dataset.testid).toBe('command-item-action-toggle-theme');
    const startingTheme = useAppStore.getState().theme;
    await selectFirst();
    expect(useAppStore.getState().theme).toBe(startingTheme === 'dark' ? 'light' : 'dark');
    await selectFirst();
    expect(useAppStore.getState().theme).toBe(startingTheme);
    expect(onClose).toHaveBeenCalledTimes(THEME_PRESETS.length + 2);
  });
});
