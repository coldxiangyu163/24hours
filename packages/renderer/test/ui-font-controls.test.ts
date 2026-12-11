// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '../src/components/layout/CommandPalette';
import { GeneralSection } from '../src/components/settings/GeneralSection';
import { useAppStore } from '../src/store/appStore';

const scenarios = [
  {
    locale: 'en',
    group: 'Interface Font Size',
    reset: 'Reset interface font size',
    follow: 'Follow interface',
    commands: [
      { id: 'increase', query: '放大界面字号', title: 'Increase Interface Font Size', size: 16 },
      { id: 'decrease', query: '缩小界面字号', title: 'Decrease Interface Font Size', size: 14 },
      { id: 'reset', query: '重置界面字号', title: 'Reset Interface Font Size (13px)', size: 13 },
    ],
  },
  {
    locale: 'zh-CN',
    group: '界面字号',
    reset: '重置界面字号',
    follow: '跟随界面',
    commands: [
      { id: 'increase', query: 'increase interface font size', title: '放大界面字号', size: 16 },
      { id: 'decrease', query: 'decrease interface font size', title: '缩小界面字号', size: 14 },
      { id: 'reset', query: 'reset interface font size', title: '重置界面字号（13px）', size: 13 },
    ],
  },
] as const;

describe.each(scenarios)('interface font controls in $locale', (copy) => {
  let host: HTMLDivElement;
  let root: Root;
  const initial = useAppStore.getInitialState();
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');

  function find<T extends HTMLElement = HTMLElement>(testId: string): T {
    const element = host.querySelector<T>(`[data-testid="${testId}"]`);
    if (!element) throw new Error(`Missing control ${testId}`);
    return element;
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    if (!originalScrollIntoView) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    }
    useAppStore.setState({ locale: copy.locale });
    useAppStore.getState().resetUiFontSize();
    useAppStore.getState().setTerminalFontSize(16);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAppStore.getState().resetUiFontSize();
    useAppStore.setState(initial, true);
    localStorage.clear();
    if (!originalScrollIntoView) Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    vi.unstubAllGlobals();
  });

  it('applies the interface levels immediately and lets a pinned terminal follow again', () => {
    act(() => root.render(createElement(GeneralSection)));
    const levels = find('ui-font-size-levels');
    const level = (size: number) =>
      levels.querySelector<HTMLButtonElement>(`[role="radio"][data-value="${size}"]`)!;
    const terminalSize = () => find('font-size').querySelector('output')!.textContent;
    const terminalStep = (step: 'increment' | 'decrement') =>
      find('font-size').querySelector<HTMLButtonElement>(`[data-step="${step}"]`)!;
    expect(levels.getAttribute('aria-label')).toBe(copy.group);
    expect([...levels.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['12', '13', '14', '16', '18']);
    expect(level(13).getAttribute('aria-checked')).toBe('true');
    expect(host.querySelector('[data-testid="ui-font-size-reset"]')).toBeNull();

    act(() => level(12).click());
    expect(level(12).getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.dataset.uiFontSize).toBe('12');
    act(() => level(18).click());
    expect(document.documentElement.dataset.uiFontSize).toBe('18');
    const reset = find<HTMLButtonElement>('ui-font-size-reset');
    expect(reset.getAttribute('aria-label')).toBe(copy.reset);
    act(() => reset.click());
    expect(level(13).getAttribute('aria-checked')).toBe('true');
    expect(host.contains(reset)).toBe(false);
    expect(document.activeElement).toBe(level(13));

    // 终端单独设置过（beforeEach 设为 16）：界面换档不影响它，点“跟随界面”后才一起变
    expect(terminalSize()).toBe('16px');
    act(() => terminalStep('increment').click());
    expect(terminalSize()).toBe('17px');
    const follow = find<HTMLButtonElement>('font-size-reset');
    expect(follow.textContent).toBe(copy.follow);
    act(() => follow.click());
    expect(terminalSize()).toBe('13px');
    expect(host.querySelector('[data-testid="font-size-reset"]')).toBeNull();
    act(() => level(16).click());
    expect(terminalSize()).toBe('16px');
  });

  it('finds and runs all commands with either language’s keywords', async () => {
    useAppStore.getState().setUiFontSize(14);
    const onClose = vi.fn();
    await act(async () => {
      root.render(createElement(CommandPalette, { open: true, onClose, onNewTask: vi.fn(), onNewPatrol: vi.fn() }));
    });
    const input = find<HTMLInputElement>('command-palette-input');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const expectedShortcuts: Record<string, string> = {
      increase: 'Ctrl+Alt+=',
      decrease: 'Ctrl+Alt+-',
      reset: 'Ctrl+Alt+0',
    };
    for (const { id, query, title, size } of copy.commands) {
      act(() => {
        setValue.call(input, query);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const command = find<HTMLButtonElement>(`command-item-layout-ui-font-${id}`);
      const kbd = command.querySelector('kbd');
      expect(kbd?.textContent).toBe(expectedShortcuts[id]);
      expect(command.textContent).toBe(`${title}${expectedShortcuts[id]}`);
      act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
      expect(useAppStore.getState()).toMatchObject({ uiFontSize: size, terminalFontSize: 16 });
      expect(document.documentElement.dataset.uiFontSize).toBe(String(size));
    }
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});