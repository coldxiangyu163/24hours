// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SidebarRail } from '../src/components/layout/SidebarRail';
import { GeneralSection } from '../src/components/settings/GeneralSection';
import { translate } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';
import { THEME_PRESETS, type ThemePresetId } from '../src/theme/presets';

function button(selector: string): HTMLButtonElement {
  const node = document.querySelector<HTMLButtonElement>(selector);
  if (!node) throw new Error(`Missing button ${selector}`);
  return node;
}

const setting = (id: ThemePresetId) => button(`[data-testid="theme-switch-${id}"]`);
const option = (id: ThemePresetId) => button(`[role="menuitemradio"][data-preset="${id}"]`);
const menu = () => document.querySelector<HTMLElement>('[role="menu"]');

function click(node: HTMLButtonElement) {
  act(() => node.click());
}

function press(node: HTMLElement, key: string, shiftKey = false) {
  const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
  act(() => { node.dispatchEvent(event); });
  return event;
}

describe('theme pickers', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalState = useAppStore.getInitialState();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ locale: 'en', railCollapsed: false });
    useAppStore.getState().setThemePreset('everforest-dark');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAppStore.getState().setThemePreset(originalState.themePreset);
    useAppStore.setState(originalState, true);
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it.each(['en', 'zh-CN'] as const)('selects every settings preview in %s', (locale) => {
    useAppStore.setState({ locale });
    act(() => root.render(createElement(GeneralSection)));

    const switches = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid^="theme-switch-"]'));
    expect(switches).toHaveLength(11);
    expect(setting('everforest-dark').getAttribute('aria-pressed')).toBe('true');
    for (const preset of THEME_PRESETS) {
      const choice = setting(preset.id);
      expect(choice.textContent).toContain(translate(locale, `theme.preset.${preset.id}`));
      expect(choice.querySelector(`[data-theme="${preset.id}"][aria-hidden="true"]`)).not.toBeNull();
      click(choice);
      expect(switches.filter((item) => item.getAttribute('aria-pressed') === 'true')).toEqual([choice]);
      expect(useAppStore.getState().themePreset).toBe(preset.id);
      expect(document.documentElement.dataset.theme).toBe(preset.id);
    }
  });

  it.each([false, true])('keeps the rail and settings in sync with railCollapsed=%s', (railCollapsed) => {
    useAppStore.setState({ railCollapsed });
    act(() => root.render(createElement(Fragment, null, createElement(SidebarRail), createElement(GeneralSection))));
    click(setting('nord'));

    const trigger = button('[data-testid="theme-toggle"]');
    expect(trigger.textContent).toBe('');
    expect(document.querySelector('[data-testid="theme-toggle-swatch"]')).toBeNull();
    expect(trigger.querySelector('svg')?.getAttribute('class')).toContain('size-[15px]');
    expect(trigger.querySelector('svg')?.getAttribute('stroke-width')).toBe('1.6');
    click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger.getAttribute('aria-controls')).toBe(menu()?.id);
    expect(trigger.parentElement?.classList.contains('relative')).toBe(true);
    expect(menu()?.classList.contains('bottom-full')).toBe(true);
    expect(menu()?.classList.contains('right-0')).toBe(true);
    expect(menu()?.classList.contains('mb-1.5')).toBe(true);
    expect(menu()?.classList.contains('max-w-[calc(min(16rem,85vw)-1rem)]')).toBe(true);
    expect(menu()?.classList.contains('md:fixed')).toBe(true);
    expect(menu()?.classList.contains('md:right-auto')).toBe(true);
    expect(menu()?.classList.contains('md:mb-0')).toBe(true);
    expect(menu()?.classList.contains('md:max-w-none')).toBe(true);
    expect(menu()?.querySelectorAll('[role="menuitemradio"]')).toHaveLength(11);
    expect(menu()?.querySelector('[aria-checked="true"]')).toBe(option('nord'));
    expect(document.activeElement).toBe(option('nord'));
    for (const preset of THEME_PRESETS) {
      expect(option(preset.id).querySelector(`[data-theme="${preset.id}"]`)).not.toBeNull();
    }

    click(option('everforest-light'));
    expect(menu()).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
    expect(setting('everforest-light').getAttribute('aria-pressed')).toBe('true');
    expect(useAppStore.getState().theme).toBe('light');

    click(trigger);
    expect(menu()?.querySelectorAll('[aria-checked="true"]')).toHaveLength(1);
    expect(document.activeElement).toBe(option('everforest-light'));
    click(button('[data-testid="locale-switch-en"]'));
    expect(menu()).toBeNull();
    expect(useAppStore.getState().themePreset).toBe('everforest-light');
  });

  it('keeps Tab and Shift+Tab inside the open mobile drawer after dismissing the theme menu', () => {
    // 1. Healthy daemon (showDaemonStatus === false): theme-toggle is the last focusable button
    useAppStore.setState({
      daemonUrl: 'http://127.0.0.1:24042',
      health: { ok: true, pid: 1, port: 24042, version: '0.1.0', uptimeSec: 10 },
      wsStatus: 'connected',
    });
    act(() => root.render(createElement(SidebarRail, { mobileOpen: true })));
    const trigger = button('[data-testid="theme-toggle"]');
    const first = button('[data-testid="sidebar-rail"][role="dialog"] button');
    expect(document.querySelector('[data-testid="daemon-status"]')).toBeNull();
    click(trigger);
    expect(document.activeElement).toBe(option('everforest-dark'));

    expect(press(option('everforest-dark'), 'Tab').defaultPrevented).toBe(true);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(first);
    expect(press(first, 'Tab', true).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(trigger);

    // 2. Degraded daemon (showDaemonStatus === true): daemon-status is the last focusable button after theme-toggle
    act(() => useAppStore.setState({ wsStatus: 'reconnecting' }));
    const daemonBtn = button('[data-testid="daemon-status"]');
    click(trigger);
    expect(document.activeElement).toBe(option('everforest-dark'));

    expect(press(option('everforest-dark'), 'Tab').defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    act(() => daemonBtn.focus());
    expect(press(daemonBtn, 'Tab').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
    expect(press(first, 'Tab', true).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(daemonBtn);
  });

  it('moves keyboard focus without applying a preset and returns focus on Escape', () => {
    act(() => root.render(createElement(SidebarRail)));
    const trigger = button('[data-testid="theme-toggle"]');
    act(() => trigger.focus());
    press(trigger, 'ArrowUp');
    expect(document.activeElement).toBe(option('everforest-light'));
    press(option('everforest-light'), 'ArrowDown');
    expect(document.activeElement).toBe(option('everforest-dark'));
    press(option('everforest-dark'), 'ArrowUp');
    expect(document.activeElement).toBe(option('everforest-light'));
    press(option('everforest-light'), 'Home');
    expect(document.activeElement).toBe(option('everforest-dark'));
    press(option('everforest-dark'), 'End');
    expect(document.activeElement).toBe(option('everforest-light'));
    expect(option('everforest-dark').getAttribute('aria-checked')).toBe('true');
    expect(press(option('everforest-light'), 'Escape').defaultPrevented).toBe(true);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(useAppStore.getState().themePreset).toBe('everforest-dark');

    press(trigger, 'ArrowDown');
    expect(document.activeElement).toBe(option('everforest-dark'));
    expect(press(option('everforest-dark'), 'Tab').defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
  });

  it('keeps SidebarThemeMenu mounted, menu open, and keyboard focus intact across showDaemonStatus transitions', () => {
    useAppStore.setState({
      daemonUrl: 'http://127.0.0.1:24042',
      health: { ok: true, pid: 1, port: 24042, version: '0.1.0', uptimeSec: 10 },
      wsStatus: 'connected',
      railCollapsed: false,
    });
    act(() => root.render(createElement(SidebarRail)));

    // Healthy daemon renders frameless icon-only trigger on Row 3 (showDaemonStatus === false)
    const initialTrigger = button('[data-testid="theme-toggle"]');
    expect(document.querySelector('[data-testid="daemon-status"]')).toBeNull();
    expect(initialTrigger.textContent).toBe('');
    expect(document.querySelector('[data-testid="theme-toggle-swatch"]')).toBeNull();

    // Open theme menu and move focus to another preset via ArrowDown
    click(initialTrigger);
    const initialMenu = menu();
    expect(initialMenu).not.toBeNull();
    expect(document.activeElement).toBe(option('everforest-dark'));
    press(option('everforest-dark'), 'ArrowDown');
    const focusedOption = option('tokyo-night');
    expect(document.activeElement).toBe(focusedOption);

    // WebSocket drops -> showDaemonStatus flips false -> true
    act(() => useAppStore.setState({ wsStatus: 'reconnecting' }));
    expect(document.querySelector('[data-testid="daemon-status"]')).not.toBeNull();
    expect(button('[data-testid="theme-toggle"]')).toBe(initialTrigger);
    expect(initialTrigger.textContent).toBe('');
    expect(document.querySelector('[data-testid="theme-toggle-swatch"]')).toBeNull();
    expect(menu()).toBe(initialMenu);
    expect(document.activeElement).toBe(focusedOption);

    // WebSocket recovers -> showDaemonStatus flips true -> false
    act(() => useAppStore.setState({ wsStatus: 'connected' }));
    expect(document.querySelector('[data-testid="daemon-status"]')).toBeNull();
    expect(button('[data-testid="theme-toggle"]')).toBe(initialTrigger);
    expect(initialTrigger.textContent).toBe('');
    expect(document.querySelector('[data-testid="theme-toggle-swatch"]')).toBeNull();
    expect(menu()).toBe(initialMenu);
    expect(document.activeElement).toBe(focusedOption);
  });
});
