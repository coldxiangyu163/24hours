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
    decrease: 'Decrease interface font size',
    increase: 'Increase interface font size',
    reset: 'Reset interface font size',
    commands: [
      { id: 'increase', query: '放大界面字号', title: 'Increase Interface Font Size', size: 16 },
      { id: 'decrease', query: '缩小界面字号', title: 'Decrease Interface Font Size', size: 15 },
      { id: 'reset', query: '重置界面字号', title: 'Reset Interface Font Size (12px)', size: 12 },
    ],
  },
  {
    locale: 'zh-CN',
    group: '界面字号',
    decrease: '减小界面字号',
    increase: '增大界面字号',
    reset: '重置界面字号',
    commands: [
      { id: 'increase', query: 'increase interface font size', title: '放大界面字号', size: 16 },
      { id: 'decrease', query: 'decrease interface font size', title: '缩小界面字号', size: 15 },
      { id: 'reset', query: 'reset interface font size', title: '重置界面字号（12px）', size: 12 },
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

  it('applies the settings stepper immediately with named controls and disabled limits', () => {
    act(() => root.render(createElement(GeneralSection)));
    const value = find<HTMLOutputElement>('ui-font-size-value');
    const minus = find<HTMLButtonElement>('ui-font-size-decrease');
    const plus = find<HTMLButtonElement>('ui-font-size-increase');
    expect(value.getAttribute('aria-label')).toBe(copy.group);
    expect(value.value).toBe('12px');
    expect(minus.getAttribute('aria-label')).toBe(copy.decrease);
    expect(plus.getAttribute('aria-label')).toBe(copy.increase);
    expect(host.querySelector('[data-testid="ui-font-size-reset"]')).toBeNull();

    act(() => minus.click());
    expect(value.value).toBe('11px');
    expect(minus.disabled).toBe(true);
    expect(plus.disabled).toBe(false);
    expect(document.documentElement.dataset.uiFontSize).toBe('11');

    for (let size = 11; size < 18; size++) act(() => plus.click());
    expect(value.value).toBe('18px');
    expect(plus.disabled).toBe(true);
    expect(minus.disabled).toBe(false);
    const reset = find<HTMLButtonElement>('ui-font-size-reset');
    expect(reset.getAttribute('aria-label')).toBe(copy.reset);
    act(() => reset.click());
    expect(value.value).toBe('12px');
    expect(host.contains(reset)).toBe(false);
    expect(document.activeElement).toBe(minus);
    expect(find<HTMLOutputElement>('font-size-value').value).toBe('16px');

    act(() => find<HTMLButtonElement>('font-size-increase').click());
    expect(find<HTMLOutputElement>('font-size-value').value).toBe('17px');
    expect(document.documentElement.dataset.uiFontSize).toBe('12');
  });

  it('finds and runs all commands with either language’s keywords', async () => {
    useAppStore.getState().setUiFontSize(15);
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