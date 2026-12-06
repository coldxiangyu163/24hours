// @vitest-environment jsdom
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { Terminal, type IBufferRange } from '@xterm/xterm';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { wsClient } from '../src/api/ws';
import { TerminalView } from '../src/components/panes/TerminalView';
import { useAppStore } from '../src/store/appStore';
import { getSearchDecorations, getThemePreset } from '../src/theme/presets';

vi.hoisted(() => {
  // xterm probes for canvas color parsing even when using only its headless buffer.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('recolors one mounted terminal and its live search while preserving the hit, scrollback and PTY', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });

  const paneId = 'build';
  useAppStore.setState({ focusedPaneId: paneId });
  useAppStore.getState().setThemePreset('tokyo-night');
  const unsubscribe = vi.fn();
  vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
  const subscribed = Promise.withResolvers<void>();
  const subscribe = vi.spyOn(wsClient, 'subscribePane').mockImplementation(() => {
    subscribed.resolve();
    return unsubscribe;
  });
  const terminals: Terminal[] = [];
  const loadAddon = vi.spyOn(Terminal.prototype, 'loadAddon');
  const findNext = vi.spyOn(SearchAddon.prototype, 'findNext');
  vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 80, rows: 24 });

  // DOM painting and mouse selection need a browser. The buffer, PTY writes,
  // search algorithm, result counter and decoration registration use real xterm.
  vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: Terminal, container) {
    expect(this.options.theme).toEqual(getThemePreset('tokyo-night').xtermTheme);
    terminals.push(this);
    Object.defineProperties(container, { offsetWidth: { value: 800 }, offsetHeight: { value: 600 } });
  });
  let selection: IBufferRange | undefined;
  vi.spyOn(Terminal.prototype, 'getSelectionPosition').mockImplementation(() => selection);
  vi.spyOn(Terminal.prototype, 'clearSelection').mockImplementation(() => {
    selection = undefined;
  });
  vi.spyOn(Terminal.prototype, 'select').mockImplementation((x, y, length) => {
    selection = { start: { x, y }, end: { x: x + length, y } };
  });

  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(() => root.render(createElement(TerminalView, {
      paneId, isFocused: true, searchRequestSeq: 1, onFocus: vi.fn(),
    })));
    await act(() => subscribed.promise);
    expect(terminals).toHaveLength(1);
    const [term] = terminals;
    const addonCount = loadAddon.mock.calls.length;
    const register = vi.spyOn(term, 'registerDecoration');
    expect(subscribe).toHaveBeenCalledWith(paneId, expect.any(Function));
    const receive = subscribe.mock.calls[0][1];
    const output = ['retained history', 'NEEDLE', 'needle', 'NEEDLE', 'NEEDLE', ...Array(48).fill('tail')];
    await act(async () => {
      const parsed = Promise.withResolvers<void>();
      const listener = term.onWriteParsed(() => {
        listener.dispose();
        parsed.resolve();
      });
      receive(output.join('\r\n'), 1, false);
      await parsed.promise;
    });

    const input = host.querySelector<HTMLInputElement>('[data-testid="terminal-search-input"]')!;
    const click = (testId: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click();
    const count = () => host.querySelector('[data-testid="terminal-search-count"]')?.textContent;
    await act(() => click('terminal-search-case'));
    await act(() => {
      // Dispatch an actual input change past React's controlled-input value tracker.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'NEEDLE');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(count()).toBe('1/3');
    await act(() => click('terminal-search-next'));
    expect(count()).toBe('2/3');
    const currentHit = term.getSelectionPosition();
    expect(currentHit?.start).toEqual({ x: 0, y: 3 });
    await act(() => term.scrollToBottom());
    const viewport = term.buffer.active.viewportY;
    expect(viewport).toBeGreaterThan(3);

    for (const id of ['dark', 'obsidian', 'everforest-dark', 'nord', 'everforest-light'] as const) {
      await act(() => useAppStore.getState().setThemePreset(id));
      const decorations = getSearchDecorations(id);
      expect(term.options.theme).toEqual(getThemePreset(id).xtermTheme);
      expect(findNext).toHaveBeenLastCalledWith('NEEDLE', expect.objectContaining({ caseSensitive: true, decorations }));
      const liveColors = register.mock.calls.flatMap(([options], index) => {
        const decoration = register.mock.results[index].value;
        return decoration && !decoration.isDisposed ? [options.backgroundColor] : [];
      });
      expect(liveColors).toEqual([
        decorations.matchBackground, decorations.matchBackground, decorations.matchBackground,
        decorations.activeMatchBackground,
      ]);
      expect(term.getSelectionPosition()).toEqual(currentHit);
      expect(count()).toBe('2/3');
      expect(input.value).toBe('NEEDLE');
      expect(term.buffer.active.viewportY).toBe(viewport);
      expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('retained history');
      expect(useAppStore.getState().focusedPaneId).toBe(paneId);
    }

    await act(() => click('terminal-search-case'));
    expect(count()).toMatch(/^[1-4]\/4$/);
    await act(() => click('terminal-search-case'));
    expect(count()).toMatch(/^[1-3]\/3$/);

    await act(() => click('terminal-search-close'));
    const previousSearches = findNext.mock.calls.length;
    await act(() => useAppStore.getState().setThemePreset('catppuccin-mocha'));
    expect(findNext).toHaveBeenCalledTimes(previousSearches);
    await act(() => root.render(createElement(TerminalView, {
      paneId, isFocused: true, searchRequestSeq: 2, onFocus: vi.fn(),
    })));
    expect(host.querySelector<HTMLInputElement>('[data-testid="terminal-search-input"]')?.value).toBe('NEEDLE');
    expect(count()).toMatch(/^[1-3]\/3$/);
    expect(terminals).toHaveLength(1);
    expect(loadAddon).toHaveBeenCalledTimes(addonCount);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();
  } finally {
    await act(() => root.unmount());
    host.remove();
  }
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});
