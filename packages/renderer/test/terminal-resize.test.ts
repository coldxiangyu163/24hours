// @vitest-environment jsdom
import type { PaneRuntimeState, WorkspaceConfig } from '@24hours/shared';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { DaemonWsClient, wsClient } from '../src/api/ws';
import { PaneCard } from '../src/components/panes/PaneCard';
import { PanesView } from '../src/components/panes/PanesView';
import {
  TerminalView,
  getFitMismatchSize,
  type TerminalViewProps,
} from '../src/components/panes/TerminalView';
import { useAppStore } from '../src/store/appStore';

const webgl = vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  return { activate: vi.fn(), dispose: vi.fn(), onContextLoss: vi.fn<(listener: () => void) => void>() };
});

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    activate = webgl.activate;
    dispose = webgl.dispose;
    onContextLoss = webgl.onContextLoss;
  },
}));

const paneId = 'dev-shell';
const runtime: PaneRuntimeState = {
  paneId, workspaceId: 'test', name: 'Dev', role: 'dev', adapterId: 'shell',
  status: 'idle', statusSource: 'manual', pid: 101, cwd: '/test', cols: 80, rows: 24,
  restartCount: 0, stalled: false,
};

let disposeFixture: (() => void) | undefined;

afterEach(() => {
  disposeFixture?.();
  disposeFixture = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  webgl.activate.mockClear();
  webgl.dispose.mockClear();
  webgl.onContextLoss.mockClear();
});

function mountTerminal(props: Partial<TerminalViewProps> = {}, initialDocumentHidden = false) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // Pin a non-Windows platform so WebGL auto-mode tests remain deterministic on Windows hosts (jsdom dpr=1).
  const prevBridge = window.twentyFourHours;
  window.twentyFourHours = { ...prevBridge, isElectron: true, platform: 'linux' };
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const initialPanes = useAppStore.getState().panes;
  useAppStore.setState({ panes: [] });

  let frameId = 0;
  let frameTime = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { frames.delete(id); });
  const frame = (elapsed = 16) => act(() => {
    frameTime += elapsed;
    for (const [id, callback] of [...frames]) {
      if (frames.delete(id)) callback(frameTime);
    }
  });
  const settle = () => {
    frame();
    frame();
    frame(150);
  };

  let triggerObserver!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(notify: () => void) { triggerObserver = notify; }
    observe() {}
    disconnect() {}
  });

  const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
  const { promise: fontsReady, resolve: resolveFonts } = Promise.withResolvers<void>();
  const fonts = Object.assign(new EventTarget(), { ready: fontsReady });
  Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(initialDocumentHidden);
  vi.stubGlobal('devicePixelRatio', 1);
  const queries: Array<EventTarget & { media: string }> = [];
  vi.stubGlobal('matchMedia', (media: string) => {
    const query = Object.assign(new EventTarget(), { media });
    queries.push(query);
    return query;
  });

  let terminal!: Terminal;
  let grid: { cols: number; rows: number } | undefined = { cols: 100, rows: 30 };
  let box = { width: 800, height: 600 };
  vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: Terminal, container) {
    terminal = this;
    Object.defineProperties(container, {
      offsetWidth: { get: () => box.width },
      offsetHeight: { get: () => box.height },
    });
  });
  const fit = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockImplementation(() => grid);
  const clearAtlas = vi.spyOn(Terminal.prototype, 'clearTextureAtlas').mockImplementation(() => {});
  const refresh = vi.spyOn(Terminal.prototype, 'refresh').mockImplementation(() => {});
  const sendResize = vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
  const setPaneVisibility = vi.spyOn(wsClient, 'setPaneVisibility').mockReturnValue(true);
  const resyncPane = vi.spyOn(wsClient, 'resyncPane').mockReturnValue(true);
  let receive!: Parameters<typeof wsClient.subscribePane>[1];
  const unsubscribe = vi.fn();
  const subscribe = vi.spyOn(wsClient, 'subscribePane').mockImplementation((_paneId, listener) => {
    receive = listener;
    return unsubscribe;
  });

  let currentProps: TerminalViewProps = { paneId, isFocused: false, onFocus: vi.fn(), ...props };
  const render = (next: Partial<TerminalViewProps> = {}) => {
    currentProps = { ...currentProps, ...next };
    act(() => root.render(createElement(TerminalView, currentProps)));
  };
  let mounted = true;
  const unmount = () => {
    if (!mounted) return;
    act(() => root.unmount());
    mounted = false;
  };
  disposeFixture = () => {
    unmount();
    host.remove();
    if (prevBridge === undefined) delete window.twentyFourHours;
    else window.twentyFourHours = prevBridge;
    if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
    else Reflect.deleteProperty(document, 'fonts');
    useAppStore.setState({ panes: initialPanes });
  };
  render();

  return {
    terminal, fit, clearAtlas, refresh, sendResize, setPaneVisibility, resyncPane, frame, frames, settle, render, unmount, fonts, resolveFonts, queries,
    subscribe, unsubscribe,
    setGrid: (cols: number, rows: number) => { grid = { cols, rows }; },
    clearGrid: () => { grid = undefined; },
    setBox: (width: number, height: number) => { box = { width, height }; },
    resizeWindow: () => window.dispatchEvent(new Event('resize')),
    resizeContainer: () => triggerObserver(),
    setDocumentHidden: (value: boolean) => {
      hidden.mockReturnValue(value);
      act(() => document.dispatchEvent(new Event('visibilitychange')));
    },
    get receive() { return receive; },
    setPane: (state: PaneRuntimeState | null) => act(() => useAppStore.setState({ panes: state ? [state] : [] })),
  };
}

it('focuses the search input on mount and on a repeated header request', () => {
  const view = mountTerminal({ isFocused: true });
  view.render({ searchRequestSeq: 1 });
  const input = document.querySelector<HTMLInputElement>('[data-testid="terminal-search-input"]')!;
  expect(document.activeElement).toBe(input);

  input.blur();
  view.render({ searchRequestSeq: 2 });
  expect(document.activeElement).toBe(input);
});

it('waits for a stable grid before resizing or subscribing through a transient first layout', () => {
  const view = mountTerminal();
  view.setGrid(43, 30);
  view.frame();
  expect(view.fit).not.toHaveBeenCalled();
  view.frame();
  view.frame(120);
  expect(view.terminal.cols).toBe(43);
  expect(view.subscribe).not.toHaveBeenCalled();
  expect(view.sendResize).not.toHaveBeenCalled();

  view.setGrid(106, 30);
  view.frame(30);
  view.frame(149);
  expect(view.subscribe).not.toHaveBeenCalled();
  expect(view.sendResize).not.toHaveBeenCalled();

  view.frame(1);
  expect(view.sendResize).toHaveBeenCalledExactlyOnceWith(paneId, 106, 30);
  expect(view.subscribe).toHaveBeenCalledExactlyOnceWith(paneId, expect.any(Function));
  expect(view.sendResize.mock.invocationCallOrder[0]).toBeLessThan(view.subscribe.mock.invocationCallOrder[0]!);
});

it('uses the same bounded grid for xterm and the PTY resize request', () => {
  const view = mountTerminal();
  view.setGrid(640, 260);
  view.settle();
  expect(view.terminal).toMatchObject({ cols: 500, rows: 200 });
  expect(view.sendResize).toHaveBeenCalledExactlyOnceWith(paneId, 500, 200);

  view.setGrid(2, 1);
  view.render({ layoutKey: 'narrow split' });
  view.frame();
  view.frame();
  expect(view.terminal).toMatchObject({ cols: 500, rows: 200 });
  expect(view.sendResize).toHaveBeenCalledTimes(1);

  view.setGrid(2, 2);
  view.render({ layoutKey: 'two visible rows' });
  view.frame();
  view.frame();
  expect(view.terminal).toMatchObject({ cols: 2, rows: 2 });
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 2, 2);
});

it('uses the latest measurable grid at the first-fit deadline even when the grid keeps changing', () => {
  const view = mountTerminal();
  view.frame();
  view.frame();
  for (let cols = 101; cols <= 105; cols++) {
    view.setGrid(cols, 30);
    view.frame(100);
  }
  view.setGrid(106, 30);
  view.frame(99);
  expect(view.subscribe).not.toHaveBeenCalled();
  expect(view.sendResize).not.toHaveBeenCalled();

  view.setGrid(107, 30);
  view.frame(1);
  expect(view.sendResize).toHaveBeenCalledExactlyOnceWith(paneId, 107, 30);
  expect(view.subscribe).toHaveBeenCalledTimes(1);
});

it.each(['pane', 'document'] as const)('opens no initial PTY subscription while the %s is hidden', (source) => {
  const view = mountTerminal({ isPaneVisible: source !== 'pane' }, source === 'document');
  view.resizeWindow();
  view.resizeContainer();
  view.settle();
  view.frame(600);
  expect(view.fit).not.toHaveBeenCalled();
  expect(view.sendResize).not.toHaveBeenCalled();
  expect(view.subscribe).not.toHaveBeenCalled();
});

it('cancels settling when hidden and starts a fresh settling window on return', () => {
  const view = mountTerminal();
  view.frame();
  view.frame();
  view.frame(140);
  view.render({ isPaneVisible: false });
  expect(view.frames.size).toBe(0);
  view.frame(600);
  expect(view.subscribe).not.toHaveBeenCalled();

  view.render({ isPaneVisible: true });
  view.frame();
  view.frame();
  view.frame(149);
  expect(view.subscribe).not.toHaveBeenCalled();
  view.frame(1);
  expect(view.subscribe).toHaveBeenCalledTimes(1);
});

it('trusts the queued first grid to be flushed on subscribe and avoids a duplicate replay resize', () => {
  const view = mountTerminal();
  view.sendResize.mockReturnValueOnce(false);
  view.settle();
  vi.spyOn(view.terminal, 'write').mockImplementation((_text, done) => done?.());
  view.receive('', 0, true, { cols: 43 });
  view.frame();
  expect(view.sendResize).toHaveBeenCalledExactlyOnceWith(paneId, 100, 30);
  expect(view.subscribe).toHaveBeenCalledTimes(1);
});

it('retries the same grid once the socket can send and de-duplicates subsequent fits', () => {
  const view = mountTerminal();
  view.settle();
  view.setGrid(106, 30);
  view.sendResize.mockReturnValueOnce(false);
  view.resizeWindow();
  view.frame();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30], [paneId, 106, 30]]);
  view.frame();
  view.resizeWindow();
  view.frame();
  view.resizeWindow();
  view.frame();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30], [paneId, 106, 30], [paneId, 106, 30]]);
});

it('replaces the queued resize if layout returns to the last sent grid while disconnected', () => {
  const view = mountTerminal();
  view.settle();
  view.sendResize.mockReturnValue(false);
  view.setGrid(80, 24);
  view.resizeWindow();
  view.frame();
  view.setGrid(100, 30);
  view.resizeWindow();
  view.frame();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30], [paneId, 80, 24], [paneId, 100, 30]]);
});

it('re-fits and redraws with fresh metrics after fonts become ready or load later', async () => {
  const view = mountTerminal();
  view.settle();
  expect(view.clearAtlas).not.toHaveBeenCalled();

  view.setGrid(92, 27);
  view.resolveFonts();
  await view.fonts.ready;
  view.frame();
  expect(view.clearAtlas).toHaveBeenCalledTimes(1);
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 92, 27);
  expect(view.refresh).toHaveBeenLastCalledWith(0, 26);

  view.setGrid(96, 28);
  view.fonts.dispatchEvent(new Event('loadingdone'));
  view.frame();
  expect(view.clearAtlas).toHaveBeenCalledTimes(2);
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 96, 28);
  expect(view.refresh).toHaveBeenLastCalledWith(0, 27);
});

it('fits with WebGL after attachment and again with the fallback after context loss', () => {
  const view = mountTerminal();
  webgl.activate.mockImplementationOnce(() => view.setGrid(104, 33));
  view.settle();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 104, 33]]);

  view.setGrid(101, 31);
  const loseContext = webgl.onContextLoss.mock.calls[0]![0];
  loseContext();
  view.frame();
  expect(webgl.dispose).toHaveBeenCalledTimes(1);
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 101, 31);
});

it('ignores zero-size boxes and waits for a second frame after visibility or layout changes', () => {
  const view = mountTerminal({ isPaneVisible: false });
  view.setBox(0, 600);
  view.frame();
  expect(view.fit).not.toHaveBeenCalled();
  view.setDocumentHidden(true);
  view.render({ isPaneVisible: true });
  view.frame();
  expect(view.sendResize).not.toHaveBeenCalled();
  expect(view.subscribe).not.toHaveBeenCalled();

  view.setDocumentHidden(false);
  view.frame();
  expect(view.fit).not.toHaveBeenCalled();
  view.frame();
  view.frame(600);
  expect(view.fit).not.toHaveBeenCalled();
  expect(view.subscribe).not.toHaveBeenCalled();

  view.setBox(800, 600);
  view.clearGrid();
  view.resizeWindow();
  view.frame();
  expect(view.terminal.cols).toBe(80);
  expect(view.sendResize).not.toHaveBeenCalled();
  expect(view.subscribe).not.toHaveBeenCalled();
  view.setGrid(100, 30);
  view.frame();
  view.frame(149);
  expect(view.subscribe).not.toHaveBeenCalled();
  view.frame(1);
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30]]);

  view.render({ layoutKey: 'changed split' });
  view.setGrid(74, 29);
  view.frame();
  expect(view.sendResize).toHaveBeenCalledTimes(1);
  view.setGrid(81, 29);
  view.frame();
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 81, 29);
});

it.each(['pane', 'document'] as const)('keeps local buffer and live stream while %s is hidden, sends zero resize while hidden, and avoids redundant resize or reset on return', async (source) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const view = mountTerminal();
  const setVisible = (visible: boolean) => {
    if (source === 'pane') view.render({ isPaneVisible: visible });
    else view.setDocumentHidden(!visible);
  };
  view.setGrid(119, 28);
  view.settle();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 119, 28]]);
  const receive = view.receive;
  const measureCount = view.fit.mock.calls.length;
  const reset = vi.spyOn(view.terminal, 'reset');
  const write = vi.spyOn(view.terminal, 'write');

  view.resizeWindow();
  view.resizeContainer();
  setVisible(false);
  expect(view.frames.size).toBe(0);
  // Tab switch MUST keep WS subscription and local xterm buffer intact (no unsubscribe, no reset).
  expect(view.unsubscribe).not.toHaveBeenCalled();
  expect(reset).not.toHaveBeenCalled();
  expect(view.setPaneVisibility).toHaveBeenLastCalledWith(paneId, false);

  // While hidden, layout/window/font/DPR events must NEVER measure or send pty:resize,
  // while incremental PTY chunks continue appending directly to local xterm.
  view.setGrid(149, 35);
  view.resolveFonts();
  await view.fonts.ready;
  view.fonts.dispatchEvent(new Event('loadingdone'));
  view.queries[0]!.dispatchEvent(new Event('change'));
  receive('in-flight background output', 1, false);
  view.resizeWindow();
  view.resizeContainer();
  vi.advanceTimersByTime(45);
  view.frame();
  view.frame();
  expect(view.fit).toHaveBeenCalledTimes(measureCount);
  expect(view.subscribe).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]?.[0]).toBe('in-flight background output');
  expect(view.sendResize).toHaveBeenCalledTimes(1);
  expect(reset).not.toHaveBeenCalled();

  setVisible(true);
  view.frame();
  expect(view.sendResize).toHaveBeenCalledTimes(1);
  // Returning to the same grid sends zero extra pty:resize (only pty:visibility);
  // returning to a changed grid sends a single pty:resize without re-subscribing or resetting xterm.
  const grid = source === 'pane' ? [124, 30] as const : [119, 28] as const;
  view.setGrid(...grid);
  view.frame();
  if (source === 'pane') {
    expect(view.sendResize.mock.calls).toEqual([[paneId, 119, 28], [paneId, 124, 30]]);
  } else {
    expect(view.sendResize.mock.calls).toEqual([[paneId, 119, 28]]);
    expect(view.setPaneVisibility).toHaveBeenLastCalledWith(paneId, true, {
      size: { cols: 119, rows: 28 },
    });
  }
  expect(view.clearAtlas).toHaveBeenCalledTimes(1);
  expect(view.subscribe).toHaveBeenCalledTimes(1);
  expect(view.unsubscribe).not.toHaveBeenCalled();
  expect(reset).not.toHaveBeenCalled();
});

it('fits on window resize and rebinds the DPR listener after each change', () => {
  const view = mountTerminal();
  view.settle();
  view.setGrid(117, 26);
  view.resizeWindow();
  view.frame();
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 117, 26);
  expect(view.clearAtlas).not.toHaveBeenCalled();

  const originalQuery = view.queries[0]!;
  vi.stubGlobal('devicePixelRatio', 1.5);
  view.setGrid(116, 27);
  originalQuery.dispatchEvent(new Event('change'));
  view.frame();
  expect(view.queries.map((query) => query.media)).toEqual(['(resolution: 1dppx)', '(resolution: 1.5dppx)']);
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 116, 27);
  expect(view.clearAtlas).toHaveBeenCalledTimes(1);
  expect(view.refresh).toHaveBeenLastCalledWith(0, 26);

  vi.stubGlobal('devicePixelRatio', 2);
  originalQuery.dispatchEvent(new Event('change'));
  view.queries[1]!.dispatchEvent(new Event('change'));
  view.frame();
  expect(view.queries.map((query) => query.media)).toEqual([
    '(resolution: 1dppx)', '(resolution: 1.5dppx)', '(resolution: 2dppx)',
  ]);
  expect(view.clearAtlas).toHaveBeenCalledTimes(2);
});

it('retains the observer debounce and fits only the latest box', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const view = mountTerminal();
  view.settle();
  view.setGrid(96, 32);
  view.resizeContainer();
  vi.advanceTimersByTime(30);
  view.setGrid(90, 32);
  view.resizeContainer();
  vi.advanceTimersByTime(44);
  view.frame();
  expect(view.sendResize).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  view.frame();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30], [paneId, 90, 32]]);
});

it('waits for queued writes before resetting, then parses a snapshot at its own size before refitting', () => {
  const view = mountTerminal();
  view.settle();
  const { terminal } = view;
  const reset = vi.spyOn(terminal, 'reset');
  const writes: Array<{ text: string | Uint8Array; cols: number; rows: number; done?: () => void }> = [];
  vi.spyOn(terminal, 'write').mockImplementation((text, done) => {
    writes.push({ text, done, cols: terminal.cols, rows: terminal.rows });
  });

  view.receive('queued live output', 10, false);
  view.receive('snapshot', 0, true, { cols: 43, rows: 20 });
  view.receive('live tail', 12, false);
  expect(writes.map(({ text }) => text)).toEqual(['queued live output', '\x18']);
  expect(reset).not.toHaveBeenCalled();

  act(() => writes[1]!.done?.());
  expect(reset).toHaveBeenCalledTimes(1);
  expect(writes[2]).toMatchObject({ text: 'snapshot', cols: 43, rows: 20 });
  view.setGrid(106, 28);
  view.resizeWindow();
  view.frame();
  expect(terminal.cols).toBe(43);
  expect(writes).toHaveLength(3);
  expect(view.sendResize).toHaveBeenCalledTimes(1);

  act(() => writes[2]!.done?.());
  view.frame();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30], [paneId, 106, 28]]);
  expect(writes[3]).toMatchObject({ text: 'live tail', cols: 106, rows: 28 });

  view.setGrid(90, 26);
  view.receive('', 0, true);
  act(() => writes[4]!.done?.());
  view.frame();
  expect(reset).toHaveBeenCalledTimes(2);
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 90, 26);
});

it('replaces live buffer contents and cancels a partial escape before parsing a snapshot', async () => {
  const view = mountTerminal();
  view.settle();
  const { terminal } = view;
  const parsed = Promise.withResolvers<void>();
  const write = terminal.write.bind(terminal);
  vi.spyOn(terminal, 'write').mockImplementation((text, done) => write(text, () => {
    done?.();
    if (text === 'fresh snapshot') parsed.resolve();
  }));

  await act(async () => {
    view.receive('old prompt\r\n\x1b[', 10, false);
    view.receive('fresh snapshot', 0, true, { cols: 43, rows: 20 });
    await parsed.promise;
  });
  expect(terminal.buffer.active.getLine(0)?.translateToString(true)).toBe('fresh snapshot');
  expect(terminal.buffer.active.getLine(1)?.translateToString(true)).toBe('');
});

it('discards a pending replay tail after unmounting', () => {
  const view = mountTerminal();
  view.settle();
  let finishReplay: (() => void) | undefined;
  const write = vi.spyOn(view.terminal, 'write').mockImplementation((text, done) => {
    if (text === '\x18') done?.();
    else finishReplay = done;
  });
  view.receive('snapshot', 0, true, { cols: 43, rows: 20 });
  view.receive('queued live output', 11, false);
  expect(write).toHaveBeenCalledTimes(2);

  view.unmount();
  expect(view.unsubscribe).toHaveBeenCalledTimes(1);
  act(() => finishReplay?.());
  expect(view.frames.size).toBe(0);
  expect(write).toHaveBeenCalledTimes(2);
});

it('flushes a pending replay tail without resizing when hidden mid-replay', () => {
  const view = mountTerminal();
  view.settle();
  let finishReplay: (() => void) | undefined;
  const write = vi.spyOn(view.terminal, 'write').mockImplementation((text, done) => {
    if (text === '\x18') done?.();
    else if (text === 'snapshot') finishReplay = done;
  });
  view.receive('snapshot', 0, true, { cols: 43, rows: 20 });
  view.receive('queued live output', 11, false);
  expect(write).toHaveBeenCalledTimes(2);

  view.render({ isPaneVisible: false });
  expect(view.unsubscribe).not.toHaveBeenCalled();
  act(() => finishReplay?.());
  expect(view.frames.size).toBe(0);
  expect(view.sendResize).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(3);
  expect(write.mock.calls[2]?.[0]).toBe('queued live output');
});

it('re-sends an unchanged grid for a starting or restarted PTY and triggers snapshot resync only on genuine restart', () => {
  const view = mountTerminal();
  view.settle();
  // Initial hydration into store is NOT a restart -> no resyncPane
  view.setPane(runtime);
  view.frame();
  expect(view.resyncPane).not.toHaveBeenCalled();

  // PID change -> genuine process restart -> resyncPane + resize
  view.setPane({ ...runtime, pid: 102 });
  view.frame();
  expect(view.resyncPane).toHaveBeenCalledTimes(1);
  expect(view.sendResize.mock.calls).toEqual(Array.from({ length: 3 }, () => [paneId, 100, 30]));

  view.setPane({ ...runtime, pid: undefined, status: 'exited' });
  view.frame();
  expect(view.sendResize).toHaveBeenCalledTimes(3);
  expect(view.resyncPane).toHaveBeenCalledTimes(1);

  // Transition exited -> idle -> genuine restart -> resyncPane + resize
  view.setPane({ ...runtime, pid: undefined });
  view.frame();
  expect(view.resyncPane).toHaveBeenCalledTimes(2);
  expect(view.sendResize).toHaveBeenCalledTimes(4);

  view.setPane({ ...runtime, pid: undefined, status: 'working' });
  view.frame();
  expect(view.resyncPane).toHaveBeenCalledTimes(2);
  expect(view.sendResize).toHaveBeenCalledTimes(4);
});

it('cancels scheduled fits and ignores late font, DPR, and window events after unmount', async () => {
  const view = mountTerminal();
  expect(view.frames.size).toBeGreaterThan(0);
  view.unmount();
  expect(view.frames.size).toBe(0);
  view.resolveFonts();
  await view.fonts.ready;
  view.fonts.dispatchEvent(new Event('loadingdone'));
  view.queries[0]!.dispatchEvent(new Event('change'));
  view.resizeWindow();
  expect(view.frames.size).toBe(0);
  expect(view.fit).not.toHaveBeenCalled();
  expect(view.subscribe).not.toHaveBeenCalled();
  expect(view.unsubscribe).not.toHaveBeenCalled();
});

it('keeps a narrow observer terminal on the authoritative PTY grid without status-bar ghosting and syncs on ownership change', async () => {
  const view = mountTerminal();
  view.setPane({ ...runtime, cols: 161, rows: 35 });
  view.setGrid(89, 27);
  view.settle();

  // Reports the narrow container grid to daemon for handoff, while keeping local xterm at authoritative 161x35
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 89, 27);
  expect([view.terminal.cols, view.terminal.rows]).toEqual([161, 35]);

  const parsed = Promise.withResolvers<void>();
  const rawWrite = view.terminal.write.bind(view.terminal);
  vi.spyOn(view.terminal, 'write').mockImplementation((text, done) =>
    rawWrite(text, () => {
      done?.();
      if (typeof text === 'string' && text.includes('DONE_MARKER')) parsed.resolve();
    }),
  );

  await act(async () => {
    for (let tick = 1; tick <= 5; tick += 1) {
      const line = `STATUS-TICK-0${tick} ${'='.repeat(96)} [OK]`;
      view.receive(`\r\x1b[2K${line}`, tick, false);
    }
    view.receive('\r\nDONE_MARKER\r\n', 6, false);
    await parsed.promise;
  });

  const buf = view.terminal.buffer.active;
  const nonEmptyLines: string[] = [];
  for (let i = 0; i < buf.length; i += 1) {
    const text = buf.getLine(i)?.translateToString(true) ?? '';
    if (text) nonEmptyLines.push(text);
  }
  const statusLines = nonEmptyLines.filter((line) => line.includes('STATUS-TICK-'));
  expect(statusLines).toHaveLength(1);
  expect(statusLines[0]).toContain('STATUS-TICK-05');
  for (const ghost of ['STATUS-TICK-01', 'STATUS-TICK-02', 'STATUS-TICK-03', 'STATUS-TICK-04']) {
    expect(nonEmptyLines.join('\n')).not.toContain(ghost);
  }

  // Authoritative PTY ownership switch to narrow 89x27 resizes local xterm synchronously via store update
  view.setPane({ ...runtime, cols: 89, rows: 27 });
  expect([view.terminal.cols, view.terminal.rows]).toEqual([89, 27]);
});

it('preserves scrolled-up viewportY and live incremental chunks when returning from document.hidden after >5s', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const view = mountTerminal();
  view.setGrid(100, 20);
  view.settle();
  const reset = vi.spyOn(view.terminal, 'reset');

  const writeSync = async (chunk: string, seq: number) => {
    const done = Promise.withResolvers<void>();
    const originalWrite = view.terminal.write.bind(view.terminal);
    const spy = vi.spyOn(view.terminal, 'write').mockImplementationOnce((data, cb) =>
      originalWrite(data, () => {
        cb?.();
        done.resolve();
      }),
    );
    await act(async () => {
      view.receive(chunk, seq, false);
      await vi.advanceTimersByTimeAsync(0);
      await done.promise;
    });
    spy.mockRestore();
  };

  const initialHistory = Array.from({ length: 80 }, (_, idx) => `HIST-${String(idx + 1).padStart(3, '0')}`).join('\r\n') + '\r\n';
  await writeSync(initialHistory, 1);
  expect(view.terminal.buffer.active.baseY).toBeGreaterThan(20);

  act(() => {
    view.terminal.scrollToLine(15);
  });
  expect(view.terminal.buffer.active.viewportY).toBe(15);

  // Document hidden for 10 seconds (> 5s): live chunks still append, no unsubscribe, no reset
  view.setDocumentHidden(true);
  vi.advanceTimersByTime(10_000);
  await writeSync('BG-LINE-81\r\nBG-LINE-82\r\n', 2);

  view.setDocumentHidden(false);
  view.frame();
  view.frame();

  expect(view.unsubscribe).not.toHaveBeenCalled();
  expect(view.subscribe).toHaveBeenCalledTimes(1);
  expect(reset).not.toHaveBeenCalled();
  expect(view.sendResize).toHaveBeenCalledTimes(1);
  expect(view.terminal.buffer.active.viewportY).toBe(15);

  const allLines: string[] = [];
  for (let i = 0; i < view.terminal.buffer.active.length; i += 1) {
    const text = view.terminal.buffer.active.getLine(i)?.translateToString(true) ?? '';
    if (text) allLines.push(text);
  }
  expect(allLines).toContain('HIST-001');
  expect(allLines).toContain('BG-LINE-81');
  expect(allLines).toContain('BG-LINE-82');
});

it('enables bounded container scrolling and aligns bottom prompt visibility when authoritative PTY grid overflows a narrow observer', () => {
  const view = mountTerminal();
  const container = document.querySelector<HTMLDivElement>(`[data-testid="terminal-pane-${paneId}"]`)!;
  let scrollHeight = 460;
  let scrollWidth = 650;
  Object.defineProperties(container, {
    clientHeight: { configurable: true, get: () => 460 },
    clientWidth: { configurable: true, get: () => 650 },
    scrollHeight: { configurable: true, get: () => scrollHeight },
    scrollWidth: { configurable: true, get: () => scrollWidth },
  });

  // Matched container/PTY grid keeps overflow-hidden with zero extra scrollbars
  view.setGrid(89, 27);
  view.settle();
  expect(container.className).toContain('overflow-hidden');
  expect(container.className).not.toContain('overflow-auto');
  expect(container.dataset.gridOverflow).toBeUndefined();

  // Authoritative wide/tall PTY (161x35) overflowing narrow container (89x27):
  // enables overflow-auto + data-grid-overflow and aligns scrollTop to bottom row
  scrollHeight = 620;
  scrollWidth = 1190;
  view.setPane({ ...runtime, cols: 161, rows: 35 });
  expect([view.terminal.cols, view.terminal.rows]).toEqual([161, 35]);
  expect(container.className).toContain('overflow-auto');
  expect(container.className).not.toContain('overflow-hidden');
  expect(container.dataset.gridOverflow).toBe('true');
  expect(container.scrollTop).toBe(160);

  // Scrolling the outer container up surfaces the Jump-to-Bottom button, and clicking it
  // realigns the outer container to the bottom prompt row
  act(() => {
    container.scrollTop = 0;
    container.dispatchEvent(new Event('scroll'));
  });
  const jumpBtn = document.querySelector<HTMLButtonElement>('[data-testid="terminal-jump-bottom"]');
  expect(jumpBtn).not.toBeNull();
  const scrollToBottomSpy = vi.spyOn(view.terminal, 'scrollToBottom');
  act(() => {
    jumpBtn!.click();
  });
  expect(scrollToBottomSpy).toHaveBeenCalledTimes(1);
  expect(container.scrollTop).toBe(160);
  expect(document.querySelector('[data-testid="terminal-jump-bottom"]')).toBeNull();

  // Horizontal scroll to the right edge remains possible until ownership transfers back to narrow grid
  container.scrollLeft = 400;
  expect(container.scrollLeft).toBe(400);

  // Ownership transfer back to narrow 89x27 restores overflow-hidden and resets scroll offsets
  scrollHeight = 460;
  scrollWidth = 650;
  view.setPane({ ...runtime, cols: 89, rows: 27 });
  expect([view.terminal.cols, view.terminal.rows]).toEqual([89, 27]);
  expect(container.className).toContain('overflow-hidden');
  expect(container.dataset.gridOverflow).toBeUndefined();
  expect(container.scrollTop).toBe(0);
  expect(container.scrollLeft).toBe(0);
});

it('serializes in-flight writes before an incoming authoritative term.resize so slow observers have zero handoff ghosting', async () => {
  const view = mountTerminal();
  view.setPane({ ...runtime, cols: 161, rows: 35 });
  view.setGrid(89, 27);
  view.settle();
  expect([view.terminal.cols, view.terminal.rows]).toEqual([161, 35]);

  const rawWrite = view.terminal.write.bind(view.terminal);
  const recorded: Array<{ cols: number; rows: number; text: string }> = [];
  const gate = Promise.withResolvers<void>();
  const postResizeDone = Promise.withResolvers<void>();

  let firstWriteHeld = true;
  let heldWriteDone: (() => void) | undefined;
  vi.spyOn(view.terminal, 'write').mockImplementation((data, cb) => {
    const text = typeof data === 'string' ? data : '';
    recorded.push({ cols: view.terminal.cols, rows: view.terminal.rows, text });
    if (firstWriteHeld) {
      firstWriteHeld = false;
      rawWrite(data, () => {
        heldWriteDone = cb;
        gate.resolve();
      });
      return;
    }
    rawWrite(data, () => {
      cb?.();
      if (text.includes('AFTER_HANDOFF')) postResizeDone.resolve();
    });
  });

  // 1. Wide 161x35 single-line progress update arrives and starts async parsing (not yet finished)
  const wideLine1 = `WIDE-OLD-01 ${'#'.repeat(100)} [1]`;
  const wideLine2 = `WIDE-OLD-02 ${'#'.repeat(100)} [2]`;
  view.receive(`\r\x1b[2K${wideLine1}\r\x1b[2K${wideLine2}`, 1, false);
  await gate.promise;

  // 2. While the wide chunk's completion callback has NOT fired yet, ownership hands off to 89x27
  //    AND a post-handoff 89x27 redraw arrives immediately behind it.
  view.setPane({ ...runtime, cols: 89, rows: 27 });
  view.receive('\r\x1b[2KNARROW-STATUS-OK\r\nAFTER_HANDOFF\r\n', 2, false);

  // term MUST stay at 161x35 and MUST NOT dispatch chunk #2 until chunk #1 completes!
  expect([view.terminal.cols, view.terminal.rows]).toEqual([161, 35]);
  expect(recorded).toHaveLength(1);

  // 3. Complete chunk #1 -> queue drains resize(89, 27) -> then dispatches chunk #2 at 89x27
  await act(async () => {
    heldWriteDone?.();
    await postResizeDone.promise;
  });

  expect([view.terminal.cols, view.terminal.rows]).toEqual([89, 27]);
  expect(recorded).toHaveLength(2);
  expect(recorded[0]).toMatchObject({ cols: 161, rows: 35 });
  expect(recorded[1]).toMatchObject({ cols: 89, rows: 27 });

  const buf = view.terminal.buffer.active;
  const visibleLines: string[] = [];
  for (let i = 0; i < buf.length; i += 1) {
    const line = buf.getLine(i)?.translateToString(true) ?? '';
    if (line) visibleLines.push(line);
  }
  expect(visibleLines).toEqual(['NARROW-STATUS-OK', 'AFTER_HANDOFF']);
});

it('suppresses intermediate SIGWINCH resizes while dragging split dividers and commits once on release', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const view = mountTerminal();
  view.setGrid(100, 30);
  view.settle();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30]]);

  // Begin split drag: layoutKey stays constant and ResizeObserver callbacks during drag emit 0 resizes
  view.render({ isLayoutDragging: true });
  for (let cols = 96; cols >= 72; cols -= 4) {
    view.setGrid(cols, 30);
    view.resizeContainer();
    vi.advanceTimersByTime(60);
    view.frame();
  }
  expect(view.sendResize).toHaveBeenCalledTimes(1);

  // Release divider (pointerup/pointercancel): commits single layoutKey update -> exactly 1 resize
  view.render({ isLayoutDragging: false, layoutKey: 'committed-split-1' });
  view.frame();
  view.frame();
  expect(view.sendResize).toHaveBeenCalledTimes(2);
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 72, 30);

  // Outside drag, 45ms ResizeObserver debounce still triggers normally without bypass
  view.setGrid(88, 30);
  view.resizeContainer();
  vi.advanceTimersByTime(40);
  view.frame();
  expect(view.sendResize).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(10);
  view.frame();
  expect(view.sendResize).toHaveBeenCalledTimes(3);
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 88, 30);
});

it.each(['pointerup', 'pointercancel'] as const)(
  'updates CSS split widths smoothly in PanesView during drag and sends zero intermediate resizes until %s',
  (releaseEvent) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const prevBridge = window.twentyFourHours;
    window.twentyFourHours = { ...prevBridge, isElectron: true, platform: 'linux' };
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);

    let frameId = 0;
    let frameTime = 0;
    const frames = new Map<number, FrameRequestCallback>();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { frames.delete(id); });
    const flushFrames = (elapsed = 16) => act(() => {
      frameTime += elapsed;
      for (const [id, callback] of [...frames]) {
        if (frames.delete(id)) callback(frameTime);
      }
    });

    const resizeCallbacks: Array<(entries: ResizeObserverEntry[]) => void> = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(notify: (entries: ResizeObserverEntry[]) => void) {
        resizeCallbacks.push(notify);
      }
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal('matchMedia', (media: string) => ({
      media,
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));

    let grid = { cols: 80, rows: 24 };
    vi.spyOn(Terminal.prototype, 'open').mockImplementation((container) => {
      Object.defineProperties(container, {
        offsetWidth: { get: () => 500 },
        offsetHeight: { get: () => 500 },
      });
    });
    vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockImplementation(() => ({ ...grid }));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'panes-stage') {
        return { width: 1000, height: 600, top: 0, left: 0, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) };
      }
      return { width: 500, height: 500, top: 0, left: 0, right: 500, bottom: 500, x: 0, y: 0, toJSON: () => ({}) };
    });

    const sendResize = vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
    vi.spyOn(wsClient, 'setPaneVisibility').mockImplementation(() => {});
    vi.spyOn(wsClient, 'subscribePane').mockImplementation(() => () => {});

    const ws: WorkspaceConfig = {
      id: 'ws-drag-test',
      name: 'Drag Test',
      repoPath: '/tmp/drag-test',
      defaultBranch: 'main',
      worktreeEnabled: true,
      maxReviewRounds: 2,
      draftWaitMs: 15_000,
      stallTimeoutMs: 600_000,
      verifyCommands: [],
      panes: [
        { id: 'p-left', workspaceId: 'ws-drag-test', name: 'Dev', role: 'dev', adapterId: 'shell', tab: 'Main', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0 },
        { id: 'p-right', workspaceId: 'ws-drag-test', name: 'Advisor', role: 'advisor', adapterId: 'shell', tab: 'Main', permissionScope: 'read-only', autoRestart: true, persistent: true, order: 1 },
      ],
      patrols: [],
      autoStartPanes: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const prevState = useAppStore.getState();
    useAppStore.setState({
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      activeWorkspaceTabId: 'group:Main',
      focusedPaneId: 'p-left',
      maximizedPaneId: null,
      splitComparePaneId: null,
      changesDrawerOpen: false,
      panes: ws.panes.map((p, idx) => ({
        paneId: p.id, workspaceId: ws.id, name: p.name, role: p.role, adapterId: p.adapterId,
        status: 'idle', statusSource: 'manual', pid: 200 + idx, cwd: ws.repoPath,
        cols: 80, rows: 24, restartCount: 0, stalled: false,
      })),
    });

    disposeFixture = () => {
      act(() => root.unmount());
      host.remove();
      window.twentyFourHours = prevBridge;
      useAppStore.setState({
        activeWorkspaceId: prevState.activeWorkspaceId,
        activeWorkspace: prevState.activeWorkspace,
        workspaces: prevState.workspaces,
        activeWorkspaceTabId: prevState.activeWorkspaceTabId,
        focusedPaneId: prevState.focusedPaneId,
        panes: prevState.panes,
      });
    };

    act(() => root.render(createElement(PanesView, { isVisible: true })));
    flushFrames();
    flushFrames();
    flushFrames(160);
    const baselineCalls = sendResize.mock.calls.length;
    expect(baselineCalls).toBe(2);

    const divider = host.querySelector<HTMLElement>('[data-testid="split-divider-split2-col"]')!;
    const leftSlot = host.querySelector<HTMLElement>('[data-testid="pane-slot-p-left"]')!;
    expect(divider).toBeTruthy();

    // Start drag and fire 5 intermediate pointermove events (with simulated ResizeObserver ticks)
    act(() => {
      divider.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 500 }));
    });
    for (const x of [480, 440, 400, 360, 320]) {
      grid = { cols: Math.round(x / 8), rows: 24 };
      act(() => {
        window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: x }));
        for (const cb of resizeCallbacks) {
          cb([{ contentRect: { height: 600 } } as ResizeObserverEntry]);
        }
      });
      vi.advanceTimersByTime(60);
      flushFrames();
    }
    // CSS width updated smoothly to 32%, yet 0 intermediate SIGWINCH resizes were sent during drag!
    expect(leftSlot.style.width).toBe('32%');
    expect(sendResize).toHaveBeenCalledTimes(baselineCalls);

    // Release drag: pointerup commits WITH claim:true, while pointercancel settles passively without stealing ownership
    act(() => {
      window.dispatchEvent(new MouseEvent(releaseEvent, { bubbles: true }));
    });
    flushFrames();
    flushFrames();
    expect(sendResize).toHaveBeenCalledTimes(baselineCalls + 2);
    if (releaseEvent === 'pointerup') {
      expect(sendResize).toHaveBeenCalledWith('p-left', 40, 24, { claim: true });
      expect(sendResize).toHaveBeenCalledWith('p-right', 40, 24, { claim: true });

      // Double-click divider reset also commits with claim: true
      grid = { cols: 50, rows: 24 };
      act(() => {
        divider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      });
      flushFrames();
      flushFrames();
      expect(sendResize).toHaveBeenCalledWith('p-left', 50, 24, { claim: true });
      expect(sendResize).toHaveBeenCalledWith('p-right', 50, 24, { claim: true });

      // Switching tabs keeps committedResizeSeq untouched and emits ZERO claim: true
      const callsBeforeTabSwitch = sendResize.mock.calls.length;
      act(() => {
        useAppStore.setState({ activeWorkspaceTabId: 'group:Review' });
      });
      flushFrames();
      act(() => {
        useAppStore.setState({ activeWorkspaceTabId: 'group:Main' });
      });
      flushFrames();
      flushFrames();
      const postSwitchCalls = sendResize.mock.calls.slice(callsBeforeTabSwitch);
      expect(postSwitchCalls.some((args) => Boolean((args[3] as { claim?: boolean } | undefined)?.claim))).toBe(false);
    } else {
      expect(sendResize).toHaveBeenCalledWith('p-left', 40, 24);
      expect(sendResize).toHaveBeenCalledWith('p-right', 40, 24);
    }
  },
);

it('always sends claim=true in DaemonWsClient even when desiredSize matches the last grid', () => {
  const sent: string[] = [];
  class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    send(payload: string) {
      sent.push(payload);
    }
    close() {}
  }
  vi.stubGlobal('WebSocket', FakeSocket);

  const client = new DaemonWsClient();
  client.connect('http://127.0.0.1:24042');
  expect(client.sendResize(paneId, 100, 30)).toBe(true);
  expect(client.sendResize(paneId, 100, 30, { claim: true })).toBe(true);
  expect(client.setPaneVisibility(paneId, true, { size: { cols: 100, rows: 30 }, claim: true })).toBe(false);
  client.subscribePane(paneId, () => {});
  expect(client.setPaneVisibility(paneId, true, { size: { cols: 100, rows: 30 }, claim: true })).toBe(true);

  const parsed = sent.map((raw) => JSON.parse(raw));
  expect(parsed[0]).toEqual({ type: 'pty:resize', paneId, cols: 100, rows: 30 });
  expect(parsed[1]).toEqual({ type: 'pty:resize', paneId, cols: 100, rows: 30, claim: true });
  expect(parsed.at(-1)).toEqual({ type: 'pty:visibility', paneId, active: true, cols: 100, rows: 30, claim: true });
  client.disconnect();
});

it('keeps mount/blur/tab-return passive while claiming on window focus, debounced window resize, terminal pointerdown, and post-mount focus change', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const prevWidth = window.innerWidth;
  const prevHeight = window.innerHeight;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1200 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 });

  try {
    // 1. Mounting silently with isFocused=true and firing early window focus BEFORE subscribe settles must stay passive
    const view = mountTerminal({ isFocused: true, isPaneVisible: true });
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    view.frame();
    view.frame();
    view.frame(150);
    expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30]]);

    // 2. window.blur never releases or sends resize; returning from hidden tab stays passive
    act(() => {
      window.dispatchEvent(new Event('blur'));
      view.render({ isPaneVisible: false });
      view.render({ isPaneVisible: true });
    });
    view.frame();
    view.frame();
    expect(view.sendResize).toHaveBeenCalledTimes(1);

    // 3. Settled post-mount window.focus claims ONLY when visible (even with unchanged cols/rows)
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    view.frame();
    expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 100, 30, { claim: true });

    const countBeforeHiddenFocus = view.sendResize.mock.calls.length;
    view.render({ isPaneVisible: false });
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    view.frame();
    expect(view.sendResize).toHaveBeenCalledTimes(countBeforeHiddenFocus);

    // 4. Actual window.innerWidth change debounces 120ms and claims only when visible
    view.render({ isPaneVisible: true });
    view.frame();
    view.frame();
    const countBeforeResize = view.sendResize.mock.calls.length;
    window.innerWidth = 960;
    view.setGrid(88, 28);
    act(() => {
      view.resizeWindow();
    });
    vi.advanceTimersByTime(100);
    view.frame();
    expect(view.sendResize).toHaveBeenCalledWith(paneId, 88, 28);
    expect(view.sendResize).not.toHaveBeenCalledWith(paneId, 88, 28, { claim: true });
    vi.advanceTimersByTime(25);
    view.frame();
    expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 88, 28, { claim: true });

    // Hidden pane ignores window resize claim debounce
    const countBeforeHiddenResize = view.sendResize.mock.calls.length;
    view.render({ isPaneVisible: false });
    window.innerWidth = 840;
    act(() => {
      view.resizeWindow();
    });
    vi.advanceTimersByTime(150);
    view.frame();
    expect(view.sendResize).toHaveBeenCalledTimes(countBeforeHiddenResize);

    // 5. Passive isFocused false->true (without explicitPaneFocus) MUST NOT claim, while explicit focusPane/pointerdown DO claim
    const prevExplicitFocus = useAppStore.getState().explicitPaneFocus;
    view.render({ isPaneVisible: true, isFocused: false });
    view.frame();
    view.frame();
    const callsBeforePassiveFocus = view.sendResize.mock.calls.length;
    view.render({ isFocused: true });
    view.frame();
    expect(
      view.sendResize.mock.calls
        .slice(callsBeforePassiveFocus)
        .some((args) => Boolean((args[3] as { claim?: boolean } | undefined)?.claim)),
    ).toBe(false);

    // Explicit focusPane increments explicitPaneFocus -> claims ownership cleanly
    act(() => {
      useAppStore.getState().focusPane(paneId, false);
    });
    view.frame();
    expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 88, 28, { claim: true });

    const beforePointerDown = view.sendResize.mock.calls.length;
    const termEl = document.querySelector(`[data-testid="terminal-pane-${paneId}"]`)!;
    act(() => {
      termEl.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    view.frame();
    expect(view.sendResize).toHaveBeenCalledTimes(beforePointerDown + 1);
    expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 88, 28, { claim: true });
    act(() => {
      useAppStore.setState({ explicitPaneFocus: prevExplicitFocus });
    });
  } finally {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: prevWidth });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: prevHeight });
  }
});

it('renders header Fit button when container diverges from authoritative PTY size (>=4 cols or >=2 rows), claims on click, and hides on sync', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const prevBridge = window.twentyFourHours;
  window.twentyFourHours = { ...prevBridge, isElectron: true, platform: 'linux' };
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);

  let frameId = 0;
  let frameTime = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    frames.set(++frameId, cb);
    return frameId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id);
  });
  const settle = () => {
    for (const elapsed of [16, 16, 150]) {
      act(() => {
        frameTime += elapsed;
        for (const [id, cb] of [...frames]) {
          if (frames.delete(id)) cb(frameTime);
        }
      });
    }
  };
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  let localGrid = { cols: 89, rows: 27 };
  vi.spyOn(Terminal.prototype, 'open').mockImplementation((container) => {
    Object.defineProperties(container, {
      offsetWidth: { get: () => 500 },
      offsetHeight: { get: () => 300 },
    });
  });
  vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockImplementation(() => ({ ...localGrid }));
  const sendResize = vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
  vi.spyOn(wsClient, 'setPaneVisibility').mockReturnValue(true);
  vi.spyOn(wsClient, 'subscribePane').mockImplementation(() => () => {});

  const paneCfg = {
    id: paneId,
    workspaceId: 'test',
    name: 'Dev',
    role: 'dev' as const,
    adapterId: 'shell',
    permissionScope: 'workspace-write' as const,
    autoRestart: false,
    persistent: false,
    order: 0,
  };
  const onFocus = vi.fn();
  const prevState = useAppStore.getState();
  useAppStore.setState({
    locale: 'en',
    panes: [{ ...runtime, cols: 161, rows: 35, status: 'working' }],
    tasks: [],
    unseenCompletedPaneIds: [],
  });

  disposeFixture = () => {
    act(() => root.unmount());
    host.remove();
    window.twentyFourHours = prevBridge;
    useAppStore.setState({
      locale: prevState.locale,
      panes: prevState.panes,
      tasks: prevState.tasks,
      unseenCompletedPaneIds: prevState.unseenCompletedPaneIds,
    });
  };

  // Pure threshold checks
  expect(getFitMismatchSize({ cols: 89, rows: 27 }, { cols: 92, rows: 28 }, true)).toBeNull();
  expect(getFitMismatchSize({ cols: 89, rows: 27 }, { cols: 93, rows: 27 }, true)).toEqual({ cols: 89, rows: 27 });
  expect(getFitMismatchSize({ cols: 89, rows: 27 }, { cols: 89, rows: 29 }, true)).toEqual({ cols: 89, rows: 27 });
  expect(getFitMismatchSize({ cols: 89, rows: 27 }, { cols: 161, rows: 35 }, false)).toBeNull();

  act(() => {
    root.render(
      createElement(PaneCard, {
        config: paneCfg,
        runtime: { ...runtime, cols: 161, rows: 35, status: 'working' },
        workspaceRepoPath: '/test',
        draftWaitMs: 15_000,
        isFocused: false,
        isMaximized: false,
        onFocus,
      }),
    );
  });
  settle();

  // Mismatch triggers visible Fit button inside the single [direction:rtl] scroll box (left of status & actions), with constant-width action reveal (zero shift into Stop)
  expect(sendResize).toHaveBeenLastCalledWith(paneId, 89, 27);
  const fitBtn = host.querySelector<HTMLButtonElement>(`[data-testid="pane-fit-${paneId}"]`)!;
  const actionsScroll = host.querySelector<HTMLElement>(`[data-testid="pane-actions-scroll-${paneId}"]`)!;
  const headerActions = host.querySelector<HTMLElement>(`[data-testid="pane-header-actions-${paneId}"]`)!;
  const paneActionSpy = vi.spyOn(useAppStore.getState(), 'paneAction').mockResolvedValue();
  expect(fitBtn).toBeTruthy();
  expect(actionsScroll.className).toContain('max-w-[min(58%,max(3rem,45%))]');
  expect(actionsScroll.className).toContain('overflow-x-auto');
  expect(actionsScroll.className).toContain('[direction:rtl]');
  expect(actionsScroll.contains(fitBtn)).toBe(true);
  expect(headerActions.contains(fitBtn)).toBe(false);
  expect(fitBtn.compareDocumentPosition(headerActions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(headerActions.className).toContain('opacity-0');
  expect(headerActions.className).toContain('group-hover:opacity-100');
  expect(headerActions.className).not.toMatch(/\bmax-w-0\b|group-hover:max-w-|group-focus-within:max-w-|pointer-coarse:max-w-/);
  expect(fitBtn.className).toContain('tabular-nums');
  expect(fitBtn.textContent).toBe('89×27 · Fit');

  // Verify zh-CN localized text & click triggers claim=true + focus without hitting Stop
  act(() => {
    useAppStore.setState({ locale: 'zh-CN' });
  });
  expect(fitBtn.textContent).toBe('89×27 · 适配');

  act(() => {
    fitBtn.click();
  });
  settle();
  expect(paneActionSpy).not.toHaveBeenCalled();
  expect(onFocus).toHaveBeenCalledTimes(1);
  expect(sendResize).toHaveBeenLastCalledWith(paneId, 89, 27, { claim: true });

  // Once daemon broadcasts synchronized dimensions matching local grid, Fit button disappears automatically
  act(() => {
    useAppStore.setState({
      panes: [{ ...runtime, cols: 89, rows: 27, status: 'working' }],
    });
  });
  expect(host.querySelector(`[data-testid="pane-fit-${paneId}"]`)).toBeNull();

  // If authoritative drifts again (>=2 rows) then pane exits, Fit button hides when exited
  localGrid = { cols: 89, rows: 25 };
  act(() => {
    useAppStore.setState({
      panes: [{ ...runtime, cols: 89, rows: 27, status: 'working' }],
    });
    root.render(
      createElement(PaneCard, {
        config: paneCfg,
        runtime: { ...runtime, cols: 89, rows: 27, status: 'working' },
        workspaceRepoPath: '/test',
        draftWaitMs: 15_000,
        isFocused: true,
        isMaximized: false,
        onFocus,
      }),
    );
  });
  settle();
  expect(host.querySelector(`[data-testid="pane-fit-${paneId}"]`)?.textContent).toBe('89×25 · 适配');

  act(() => {
    useAppStore.setState({
      panes: [{ ...runtime, cols: 89, rows: 27, status: 'exited' }],
    });
    root.render(
      createElement(PaneCard, {
        config: paneCfg,
        runtime: { ...runtime, cols: 89, rows: 27, status: 'exited' },
        workspaceRepoPath: '/test',
        draftWaitMs: 15_000,
        isFocused: true,
        isMaximized: false,
        onFocus,
      }),
    );
  });
  expect(host.querySelector(`[data-testid="pane-fit-${paneId}"]`)).toBeNull();
});

it('never claims on passive selectWorkspaceTab switching even when isFocused flips false->true, while claiming on focusPane, jumpToPane, and toggleMaximizePane', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const prevBridge = window.twentyFourHours;
  window.twentyFourHours = { ...prevBridge, isElectron: true, platform: 'linux' };
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);

  let frameId = 0;
  let frameTime = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    frames.set(++frameId, cb);
    return frameId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id);
  });
  const flushFrames = (elapsed = 16) =>
    act(() => {
      frameTime += elapsed;
      for (const [id, cb] of [...frames]) {
        if (frames.delete(id)) cb(frameTime);
      }
    });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  vi.spyOn(Terminal.prototype, 'open').mockImplementation((container) => {
    Object.defineProperties(container, {
      offsetWidth: { get: () => 600 },
      offsetHeight: { get: () => 500 },
    });
  });
  vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockImplementation(() => ({ cols: 72, rows: 35 }));
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () =>
      ({ width: 1000, height: 600, top: 0, left: 0, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect,
  );
  const sendResize = vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
  const setPaneVisibility = vi.spyOn(wsClient, 'setPaneVisibility').mockReturnValue(true);
  vi.spyOn(wsClient, 'subscribePane').mockImplementation(() => () => {});

  const ws: WorkspaceConfig = {
    id: 'ws-tab-claim',
    name: 'Tab Switch Claim Test',
    repoPath: '/tmp/tab-switch-claim',
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    panes: [
      { id: 'p-main', workspaceId: 'ws-tab-claim', name: 'Main', role: 'dev', adapterId: 'shell', tab: 'Main', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0 },
      { id: 'p-rev', workspaceId: 'ws-tab-claim', name: 'Review', role: 'review', adapterId: 'shell', tab: 'Review', permissionScope: 'read-only', autoRestart: true, persistent: true, order: 1 },
    ],
    patrols: [],
    autoStartPanes: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const prevState = useAppStore.getState();
  // Seed pre-existing explicitPaneFocus to prove fresh mount never replays stale signals
  useAppStore.setState({
    activeView: 'panes',
    activeWorkspaceId: ws.id,
    activeWorkspace: ws,
    workspaces: [ws],
    activeWorkspaceTabId: 'group:Main',
    focusedPaneId: 'p-main',
    explicitPaneFocus: { paneId: 'p-main', seq: 99 },
    maximizedPaneId: null,
    splitComparePaneId: null,
    changesDrawerOpen: false,
    panes: ws.panes.map((p, idx) => ({
      paneId: p.id,
      workspaceId: ws.id,
      name: p.name,
      role: p.role,
      adapterId: p.adapterId,
      status: 'idle',
      statusSource: 'manual',
      pid: 300 + idx,
      cwd: ws.repoPath,
      cols: 45,
      rows: 29,
      restartCount: 0,
      stalled: false,
    })),
  });

  disposeFixture = () => {
    act(() => root.unmount());
    host.remove();
    window.twentyFourHours = prevBridge;
    useAppStore.setState({
      activeView: prevState.activeView,
      activeWorkspaceId: prevState.activeWorkspaceId,
      activeWorkspace: prevState.activeWorkspace,
      workspaces: prevState.workspaces,
      activeWorkspaceTabId: prevState.activeWorkspaceTabId,
      focusedPaneId: prevState.focusedPaneId,
      explicitPaneFocus: prevState.explicitPaneFocus,
      maximizedPaneId: prevState.maximizedPaneId,
      panes: prevState.panes,
    });
  };

  act(() => root.render(createElement(PanesView, { isVisible: true })));
  flushFrames();
  flushFrames();
  flushFrames(160);
  expect(sendResize.mock.calls).toEqual([['p-main', 72, 35]]);

  // Switch Review -> Main via real selectWorkspaceTab (flips focusedPaneId & isFocused false->true on p-main): ZERO claim
  act(() => {
    useAppStore.getState().selectWorkspaceTab('group:Review');
  });
  flushFrames();
  flushFrames();
  flushFrames(160);
  expect(useAppStore.getState().focusedPaneId).toBe('p-rev');

  act(() => {
    useAppStore.getState().selectWorkspaceTab('group:Main');
  });
  flushFrames();
  flushFrames();
  flushFrames(160);
  expect(useAppStore.getState().focusedPaneId).toBe('p-main');
  expect(
    sendResize.mock.calls.some((args) => Boolean((args[3] as { claim?: boolean } | undefined)?.claim)),
  ).toBe(false);
  expect(
    setPaneVisibility.mock.calls.some(
      (args) => Boolean((args[2] as { claim?: boolean } | undefined)?.claim),
    ),
  ).toBe(false);

  // Explicit focusPane, jumpToPane, and toggleMaximizePane DO emit claim: true
  sendResize.mockClear();
  act(() => {
    useAppStore.getState().focusPane('p-main', false);
  });
  flushFrames();
  expect(sendResize).toHaveBeenLastCalledWith('p-main', 72, 35, { claim: true });

  sendResize.mockClear();
  act(() => {
    useAppStore.getState().jumpToPane('p-main');
  });
  flushFrames();
  expect(sendResize).toHaveBeenLastCalledWith('p-main', 72, 35, { claim: true });

  sendResize.mockClear();
  act(() => {
    useAppStore.getState().toggleMaximizePane('p-main');
  });
  flushFrames();
  flushFrames();
  expect(sendResize).toHaveBeenLastCalledWith('p-main', 72, 35, { claim: true });
});
