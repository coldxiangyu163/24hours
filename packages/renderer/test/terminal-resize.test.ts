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
  OFFSCREEN_PREFIT_DEBOUNCE_MS,
  TerminalView,
  buildAtomicSnapshotPayload,
  clearPersistedTerminalScrollCache,
  getFitMismatchSize,
  stripServerHandledProtocolReplies,
  type TerminalViewProps,
} from '../src/components/panes/TerminalView';
import { webglContextPool } from '../src/components/panes/webglPool';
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
  clearPersistedTerminalScrollCache();
  webglContextPool.reset();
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

it.each(['before', 'after'] as const)('flushes the replay tail when hidden %s the parser finishes, before the next frame', (when) => {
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

  if (when === 'after') act(() => finishReplay?.());
  view.render({ isPaneVisible: false });
  expect(view.unsubscribe).not.toHaveBeenCalled();
  if (when === 'before') act(() => finishReplay?.());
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

it('keeps mount/blur/tab-return/window-focus/pointerdown/focusPane passive while claiming ONLY on debounced window resize that diverges from authoritative size', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const prevWidth = window.innerWidth;
  const prevHeight = window.innerHeight;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1200 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 });

  try {
    // 1. Mounting silently with isFocused=true and firing early window focus BEFORE subscribe settles stays passive
    const onFocus = vi.fn();
    const view = mountTerminal({ isFocused: true, isPaneVisible: true, onFocus });
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    view.frame();
    view.frame();
    view.frame(150);
    expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30]]);

    // 2. window.blur, tab hide/return, window.focus, pointerdown, and mousedown on an already-focused terminal send ZERO resizes and ZERO claims
    const fitCallsBeforeFocus = view.fit.mock.calls.length;
    const termEl = document.querySelector(`[data-testid="terminal-pane-${paneId}"]`)!;
    act(() => {
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new Event('focus'));
      termEl.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      termEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    view.frame();
    expect(view.sendResize).toHaveBeenCalledTimes(1);
    expect(view.fit).toHaveBeenCalledTimes(fitCallsBeforeFocus);
    expect(onFocus).not.toHaveBeenCalled();

    act(() => {
      view.render({ isPaneVisible: false });
      view.render({ isPaneVisible: true });
    });
    view.frame();
    view.frame();
    expect(view.sendResize).toHaveBeenCalledTimes(1);
    expect(view.sendResize.mock.calls.some((args) => Boolean((args[3] as { claim?: boolean } | undefined)?.claim))).toBe(false);

    // 3. Window resize where proposed grid ALREADY matches authoritative PTY size emits ZERO claim / ZERO resize
    view.setPane({ ...runtime, cols: 100, rows: 30 });
    view.frame();
    const callsBeforeSameGridResize = view.sendResize.mock.calls.length;
    window.innerWidth = 1196;
    act(() => {
      view.resizeWindow();
    });
    vi.advanceTimersByTime(150);
    view.frame();
    expect(view.sendResize).toHaveBeenCalledTimes(callsBeforeSameGridResize);

    // 4. Actual window.innerWidth change whose grid diverges from authoritative size debounces 120ms and claims only when visible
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

    // 5. Passive isFocused flip AND explicit focusPane / jumpToPane / pointerdown NEVER emit claim: true
    const prevExplicitFocus = useAppStore.getState().explicitPaneFocus;
    view.render({ isPaneVisible: true, isFocused: false });
    view.frame();
    view.frame();
    const callsBeforeFocusSignals = view.sendResize.mock.calls.length;
    view.render({ isFocused: true });
    act(() => {
      useAppStore.getState().focusPane(paneId, false);
      useAppStore.getState().jumpToPane(paneId);
      termEl.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    view.frame();
    expect(view.sendResize).toHaveBeenCalledTimes(callsBeforeFocusSignals);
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
        layoutKey: 'drifted-size',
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

it('never claims on selectWorkspaceTab, focusPane, jumpToPane, or single-pane maximize, while claiming on real multi-pane toggleMaximizePane', () => {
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
      { id: 'p-rev-b', workspaceId: 'ws-tab-claim', name: 'Review B', role: 'review', adapterId: 'shell', tab: 'Review', permissionScope: 'read-only', autoRestart: true, persistent: true, order: 2 },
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
    explicitPaneFocus: { paneId: 'p-main', seq: 99, claimResize: true },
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

  // Switch Review -> Main via selectWorkspaceTab: ZERO claim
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

  // focusPane, jumpToPane, and single-pane toggleMaximizePane emit ZERO claim: true
  sendResize.mockClear();
  act(() => {
    useAppStore.getState().focusPane('p-main', false);
    useAppStore.getState().jumpToPane('p-main');
    useAppStore.getState().toggleMaximizePane('p-main');
  });
  flushFrames();
  flushFrames();
  expect(sendResize).not.toHaveBeenCalled();

  // Clear single-pane maximize, switch to 2-pane Review tab, and maximize p-rev -> genuinely alters layout -> emits claim: true!
  act(() => {
    useAppStore.getState().toggleMaximizePane('p-main');
    useAppStore.getState().selectWorkspaceTab('group:Review');
  });
  flushFrames();
  flushFrames();
  sendResize.mockClear();
  act(() => {
    useAppStore.getState().toggleMaximizePane('p-rev');
  });
  flushFrames();
  flushFrames();
  expect(sendResize).toHaveBeenLastCalledWith('p-rev', 72, 35, { claim: true });
});

it('retains WebGL across brief hides and defers fit until WebGL re-attaches after LRU eviction to prevent DOM-vs-WebGL double SIGWINCH', () => {
  const view = mountTerminal();
  view.setGrid(100, 30);
  view.settle();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30]]);
  expect(webgl.activate).toHaveBeenCalledTimes(1);

  // Brief hide -> WebGL stays resident in LRU pool (zero dispose, zero rebuild, zero refresh on return)
  view.refresh.mockClear();
  view.render({ isPaneVisible: false });
  expect(webgl.dispose).toHaveBeenCalledTimes(0);
  view.render({ isPaneVisible: true });
  view.frame();
  view.frame();
  expect(webgl.activate).toHaveBeenCalledTimes(1);
  expect(webgl.dispose).toHaveBeenCalledTimes(0);
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30]]);
  expect(view.refresh).not.toHaveBeenCalled();

  // Hide pane and simulate LRU pool eviction (e.g. >8 WebGL contexts) -> WebGL detaches;
  // simulate DOM renderer proposing 99x30 before WebGL re-attaches back to 100x30
  view.render({ isPaneVisible: false });
  webglContextPool.evictAll();
  expect(webgl.dispose).toHaveBeenCalledTimes(1);
  view.setGrid(99, 30);
  webgl.activate.mockImplementationOnce(() => {
    view.setGrid(100, 30);
  });

  // Show pane -> manually run fitFrame BEFORE WebGL rAF finishes (simulating eager observer/window resize race)
  view.render({ isPaneVisible: true });
  const initialFrames = [...view.frames.entries()];
  expect(initialFrames.length).toBeGreaterThanOrEqual(2);
  // First frame clears waitForLayout on fitFrame AND would race if fitFrame ran before WebGL
  const [fitId1, fitCb1] = initialFrames[0]!;
  const [webglId, webglCb] = initialFrames[1]!;
  view.frames.delete(fitId1);
  act(() => fitCb1(200));
  // Trigger another fitFrame pass BEFORE webglCb runs -> MUST be deferred while WebGL attach is pending!
  const deferredFitEntry = [...view.frames.entries()].find(([id]) => id !== webglId)!;
  view.frames.delete(deferredFitEntry[0]);
  act(() => deferredFitEntry[1](216));
  expect(view.sendResize).toHaveBeenCalledTimes(1);

  // Now WebGL finishes attaching (restoring 100x30) and schedules fit -> ZERO DOM 99x30 resize ever sent!
  view.frames.delete(webglId);
  act(() => webglCb(232));
  view.frame();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30]]);
  expect(view.setPaneVisibility).toHaveBeenLastCalledWith(paneId, true, {
    size: { cols: 100, rows: 30 },
  });

  // If WebGL throws on a later visibility restore after eviction (GPU-less fallback), fitFrame wakes up cleanly without deadlocking
  view.render({ isPaneVisible: false });
  webglContextPool.evictAll();
  webgl.activate.mockImplementationOnce(() => {
    throw new Error('WebGL unavailable');
  });
  view.setGrid(102, 30);
  view.render({ isPaneVisible: true });
  view.frame();
  view.frame();
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 102, 30);
});

it('restores scrolled-up and bottom scroll positions atomically after display:none zeroes box and viewport scrollTop', async () => {
  const view = mountTerminal();
  const container = document.querySelector<HTMLDivElement>(`[data-testid="terminal-pane-${paneId}"]`)!;
  const fakeViewport = document.createElement('div');
  fakeViewport.className = 'xterm-viewport';
  Object.defineProperties(fakeViewport, {
    clientHeight: { configurable: true, get: () => 300 },
    scrollHeight: { configurable: true, get: () => 1500 },
  });
  fakeViewport.scrollTop = 400;
  container.appendChild(fakeViewport);

  view.setGrid(100, 20);
  view.settle();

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
      await done.promise;
    });
    spy.mockRestore();
  };

  const lines = Array.from({ length: 80 }, (_, idx) => `LINE-${String(idx + 1).padStart(3, '0')}`).join('\r\n') + '\r\n';
  await writeSync(lines, 1);
  expect(view.terminal.buffer.active.baseY).toBeGreaterThan(20);

  // Case A: User scrolled up to line 18, then pane gets display:none (box becomes 0x0 and browser resets scroll to line 0)
  act(() => {
    view.terminal.scrollToLine(18);
  });
  expect(view.terminal.buffer.active.viewportY).toBe(18);

  view.setBox(0, 0);
  view.render({ isPaneVisible: false });
  // Simulate Chromium display:none resetting viewport scrollTop and xterm ydisp to 0 while hidden
  act(() => {
    fakeViewport.scrollTop = 0;
    view.terminal.scrollToTop();
  });
  await writeSync('BG-WHILE-HIDDEN\r\n', 2);
  expect(view.terminal.buffer.active.viewportY).toBe(0);

  // Return visible -> scroll position MUST restore atomically to line 18 (not stuck at 0, not jumped to bottom)
  view.setBox(800, 600);
  view.render({ isPaneVisible: true });
  expect(view.terminal.buffer.active.viewportY).toBe(18);
  view.frame();
  view.frame();
  expect(view.terminal.buffer.active.viewportY).toBe(18);
  expect(fakeViewport.scrollTop).toBeGreaterThan(0);
  expect(view.sendResize).toHaveBeenCalledTimes(1);

  // Case B: User jumps to bottom, hides with display:none zeroing scroll to top, gets more output, returns -> pinned to bottom
  const jumpBtn = document.querySelector<HTMLButtonElement>('[data-testid="terminal-jump-bottom"]')!;
  act(() => jumpBtn.click());
  expect(view.terminal.buffer.active.viewportY).toBe(view.terminal.buffer.active.baseY);

  view.setBox(0, 0);
  view.render({ isPaneVisible: false });
  act(() => {
    fakeViewport.scrollTop = 0;
    view.terminal.scrollToTop();
  });
  await writeSync('TAIL-1\r\nTAIL-2\r\nTAIL-3\r\n', 3);

  view.setBox(800, 600);
  view.render({ isPaneVisible: true });
  view.frame();
  view.frame();
  expect(view.terminal.buffer.active.viewportY).toBe(view.terminal.buffer.active.baseY);
  expect(fakeViewport.scrollTop).toBe(1200);
});

it('uses preventScroll safe focus and guards scrolled-up viewportY against scroll jumps on focus', async () => {
  const view = mountTerminal({ isFocused: false, isPaneVisible: true });
  const container = document.querySelector<HTMLDivElement>(`[data-testid="terminal-pane-${paneId}"]`)!;
  const textarea = document.createElement('textarea');
  textarea.className = 'xterm-helper-textarea';
  container.appendChild(textarea);

  view.setGrid(100, 20);
  view.settle();

  const done = Promise.withResolvers<void>();
  const originalWrite = view.terminal.write.bind(view.terminal);
  vi.spyOn(view.terminal, 'write').mockImplementationOnce((data, cb) =>
    originalWrite(data, () => {
      cb?.();
      done.resolve();
    }),
  );
  await act(async () => {
    const history = Array.from({ length: 70 }, (_, idx) => `ROW-${idx + 1}`).join('\r\n') + '\r\n';
    view.receive(history, 1, false);
    await done.promise;
  });

  act(() => {
    view.terminal.scrollToLine(14);
  });
  expect(view.terminal.buffer.active.viewportY).toBe(14);

  // Simulate a focus side-effect attempting to jump viewportY to line 0 (top)
  const focusSpy = vi.spyOn(textarea, 'focus').mockImplementation(() => {
    view.terminal.scrollToTop();
  });

  view.render({ isFocused: true });
  expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  expect(view.terminal.buffer.active.viewportY).toBe(14);
  expect(view.sendResize).toHaveBeenCalledTimes(1);
});

it('skips isReplaying mask & redundant resize on exact-dimension server snapshots while masking mismatched/raw replays with safety timer', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const view = mountTerminal();
  view.settle();
  const container = document.querySelector<HTMLDivElement>(`[data-testid="terminal-pane-${paneId}"]`)!;
  expect(container.dataset.replaying).toBeUndefined();
  expect(container.className).not.toContain('opacity-0');

  let finishChunk: (() => void) | undefined;
  let lastSnapshotWriteText: string | Uint8Array | undefined;
  vi.spyOn(view.terminal, 'write').mockImplementation((text, cb) => {
    if (text === '\x18') cb?.();
    else {
      lastSnapshotWriteText = text;
      finishChunk = cb;
    }
  });
  const termResetSpy = vi.spyOn(view.terminal, 'reset');
  const termResizeSpy = vi.spyOn(view.terminal, 'resize');
  const fitCountBefore = view.fit.mock.calls.length;

  // 1. Exact-dimension server snapshot (100x30 matching live 100x30 terminal at bottom):
  //    NO opacity-0 mask flash, NO standalone term.reset() (uses atomic RIS + DEC 2026 in-stream write),
  //    NO redundant term.resize, and NO extra fitFrame redraw!
  act(() => {
    view.receive('line1\r\nline2\r\nline3\r\n', 0, true, { cols: 100, rows: 30 });
  });
  expect(container.dataset.replaying).toBeUndefined();
  expect(container.className).not.toContain('opacity-0');
  expect(termResetSpy).not.toHaveBeenCalled();
  expect(termResizeSpy).not.toHaveBeenCalled();
  expect(lastSnapshotWriteText).toBe('\x1bc\x1b[?2026hline1\r\nline2\r\nline3\r\n\x1b[?2026l');
  act(() => finishChunk?.());
  expect(view.frames.size).toBe(0);
  expect(view.fit).toHaveBeenCalledTimes(fitCountBefore);

  // Verify buildAtomicSnapshotPayload preserves incomplete trailing escape sequences cleanly
  expect(buildAtomicSnapshotPayload('plain text\r\n')).toBe('\x1bc\x1b[?2026hplain text\r\n\x1b[?2026l');
  expect(buildAtomicSnapshotPayload('hello\x1b[38;2;')).toBe('\x1bc\x1b[?2026hhello\x1b[?2026l\x1b[38;2;');
  expect(buildAtomicSnapshotPayload('hi\x1b]0;title\x1b')).toBe('\x1bc\x1b[?2026hhi\x1b[?2026l\x1b]0;title\x1b');
  expect(buildAtomicSnapshotPayload('ok\x1b]0;title\x1b\\done')).toBe(
    '\x1bc\x1b[?2026hok\x1b]0;title\x1b\\done\x1b[?2026l',
  );

  // 2. Dimension-mismatched snapshot (80x24 onto 100x30) masks container with opacity-0 until parse + fit finish
  finishChunk = undefined;
  act(() => {
    view.receive('mismatched snapshot\r\n', 0, true, { cols: 80, rows: 24 });
  });
  expect(container.dataset.replaying).toBe('true');
  const maskTokens = container.className.split(/\s+/);
  expect(maskTokens).toContain('opacity-0');
  expect(maskTokens).not.toContain('hidden');
  expect(maskTokens).not.toContain('invisible');

  act(() => finishChunk?.());
  view.frame();
  expect(container.dataset.replaying).toBeUndefined();
  expect(container.className).not.toContain('opacity-0');

  // 3. Raw fallback replay (no cols/rows) stalling without callback clears via 1500ms safety timer
  finishChunk = undefined;
  act(() => {
    view.receive('stalled raw fallback', 0, true);
  });
  expect(container.dataset.replaying).toBe('true');
  act(() => {
    vi.advanceTimersByTime(1500);
  });
  expect(container.dataset.replaying).toBeUndefined();
  expect(container.className).not.toContain('opacity-0');
});

it('keeps exact scrolled-up history line across full-buffer (5000-line) scrollback eviction while hidden', async () => {
  const view = mountTerminal();
  const container = document.querySelector<HTMLDivElement>(`[data-testid="terminal-pane-${paneId}"]`)!;
  const fakeViewport = document.createElement('div');
  fakeViewport.className = 'xterm-viewport';
  Object.defineProperties(fakeViewport, {
    clientHeight: { configurable: true, get: () => 400 },
    scrollHeight: { configurable: true, get: () => 100_000 },
  });
  container.appendChild(fakeViewport);

  view.setGrid(100, 20);
  view.settle();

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
      await done.promise;
    });
    spy.mockRestore();
  };

  // Fill past the 5000-line scrollback cap (5200 lines total -> baseY = 5000)
  const initialLines =
    Array.from({ length: 5200 }, (_, i) => `TRACE-${String(i + 1).padStart(5, '0')}`).join('\r\n') + '\r\n';
  await writeSync(initialLines, 1);
  expect(view.terminal.buffer.active.baseY).toBe(5000);

  // Scroll up to read a specific line in the upper-middle of the full scrollback buffer
  const targetIndexBefore = 4881;
  act(() => {
    view.terminal.scrollToLine(targetIndexBefore);
  });
  const topLineText = () =>
    view.terminal.buffer.active
      .getLine(view.terminal.buffer.active.viewportY)
      ?.translateToString(true);
  const expectedLine = topLineText()!;
  expect(expectedLine).toMatch(/^TRACE-\d{5}$/);
  expect(view.terminal.buffer.active.viewportY).toBe(targetIndexBefore);

  // Case A: Hide pane (Board switch), emit 210 new lines causing 210 oldest lines to be evicted while hidden
  view.setBox(0, 0);
  view.render({ isPaneVisible: false });
  const hiddenLines1 =
    Array.from({ length: 210 }, (_, i) => `TRACE-${String(5201 + i).padStart(5, '0')}`).join('\r\n') + '\r\n';
  await writeSync(hiddenLines1, 2);
  // xterm automatically shifted viewportY down by 210 lines to keep the same line visible
  expect(view.terminal.buffer.active.viewportY).toBe(targetIndexBefore - 210);

  // Return visible -> MUST stay on the exact same TRACE line (NOT jump forward 210 lines to old viewportY!)
  view.setBox(800, 600);
  view.render({ isPaneVisible: true });
  view.frame();
  view.frame();
  expect(topLineText()).toBe(expectedLine);
  expect(view.terminal.buffer.active.viewportY).toBe(targetIndexBefore - 210);
  expect(view.sendResize).toHaveBeenCalledTimes(1);

  // Case B: Hide again, emit another 150 lines AND simulate Chromium display:none resetting viewportY & scrollTop to 0
  view.setBox(0, 0);
  view.render({ isPaneVisible: false });
  const hiddenLines2 =
    Array.from({ length: 150 }, (_, i) => `TRACE-${String(5411 + i).padStart(5, '0')}`).join('\r\n') + '\r\n';
  await writeSync(hiddenLines2, 3);
  act(() => {
    fakeViewport.scrollTop = 0;
    view.terminal.scrollToTop();
  });
  expect(view.terminal.buffer.active.viewportY).toBe(0);

  // Return visible -> anchor lookup MUST recover the exact shifted index (targetIndexBefore - 360) and sync viewport scrollTop
  view.setBox(800, 600);
  view.render({ isPaneVisible: true });
  view.frame();
  view.frame();
  expect(topLineText()).toBe(expectedLine);
  expect(view.terminal.buffer.active.viewportY).toBe(targetIndexBefore - 360);
  expect(fakeViewport.scrollTop).toBeGreaterThan(0);
  expect(view.sendResize).toHaveBeenCalledTimes(1);
});

it('preserves scrolled-up reading position across WS reconnect writeReplay even when onWriteParsed fires before fitFrame', async () => {
  const view = mountTerminal();
  view.setGrid(100, 20);
  view.settle();

  const writeLive = async (chunk: string, seq: number) => {
    const done = Promise.withResolvers<void>();
    const rawWrite = view.terminal.write.bind(view.terminal);
    const spy = vi.spyOn(view.terminal, 'write').mockImplementationOnce((data, cb) =>
      rawWrite(data, () => {
        cb?.();
        done.resolve();
      }),
    );
    await act(async () => {
      view.receive(chunk, seq, false);
      await done.promise;
    });
    spy.mockRestore();
  };

  const snapshotLines =
    Array.from({ length: 800 }, (_, i) => `TRACE-${String(i + 1).padStart(5, '0')}`).join('\r\n') + '\r\n';
  await writeLive(snapshotLines, 1);

  act(() => {
    view.terminal.scrollToLine(595);
  });
  const topLineText = () =>
    view.terminal.buffer.active
      .getLine(view.terminal.buffer.active.viewportY)
      ?.translateToString(true);
  expect(topLineText()).toBe('TRACE-00596');

  // Trigger WS reconnect replay: term.write parses snapshot and triggers onWriteParsed BEFORE fitFrame runs!
  const replayParsed = Promise.withResolvers<void>();
  const rawWrite = view.terminal.write.bind(view.terminal);
  const writeSpy = vi.spyOn(view.terminal, 'write').mockImplementation((data, cb) =>
    rawWrite(data, () => {
      cb?.();
      if (typeof data === 'string' && data.includes('TRACE-00800')) {
        replayParsed.resolve();
      }
    }),
  );

  await act(async () => {
    view.receive(snapshotLines, 0, true, { cols: 100, rows: 20 });
    await replayParsed.promise;
  });
  writeSpy.mockRestore();

  const container = document.querySelector<HTMLDivElement>(`[data-testid="terminal-pane-${paneId}"]`)!;
  // Mask stays up until fitFrame restores the scrolled-up line atomically
  expect(container.dataset.replaying).toBe('true');

  view.frame();
  expect(container.dataset.replaying).toBeUndefined();
  expect(topLineText()).toBe('TRACE-00596');
  expect(view.terminal.buffer.active.viewportY).toBe(595);
  expect(document.querySelector('[data-testid="terminal-jump-bottom"]')).not.toBeNull();
});

it('preserves scrolled-up position across workspace unmount/remount replay (with or without eviction) and clears cache on process restart', async () => {
  // 1. Mount in Workspace A, populate 800 lines, scroll up to TRACE-00596
  const viewA = mountTerminal();
  viewA.setPane({ ...runtime, pid: 501, cols: 100, rows: 20 });
  viewA.setGrid(100, 20);
  viewA.settle();

  const initialPayload =
    Array.from({ length: 800 }, (_, i) => `TRACE-${String(i + 1).padStart(5, '0')}`).join('\r\n') + '\r\n';
  await (async () => {
    const done = Promise.withResolvers<void>();
    const rawWrite = viewA.terminal.write.bind(viewA.terminal);
    const spy = vi.spyOn(viewA.terminal, 'write').mockImplementationOnce((data, cb) =>
      rawWrite(data, () => {
        cb?.();
        done.resolve();
      }),
    );
    await act(async () => {
      viewA.receive(initialPayload, 1, false);
      await done.promise;
    });
    spy.mockRestore();
  })();

  act(() => {
    viewA.terminal.scrollToLine(595);
  });
  expect(
    viewA.terminal.buffer.active
      .getLine(viewA.terminal.buffer.active.viewportY)
      ?.translateToString(true),
  ).toBe('TRACE-00596');

  // 2. Switch to Workspace B -> unmounts TerminalView (persisting scroll state & anchor outside component)
  viewA.unmount();

  // 3. Switch back to Workspace A -> fresh TerminalView mounts with same PID (501), settles empty first-fit, then receives replay
  const viewReturn = mountTerminal();
  viewReturn.setPane({ ...runtime, pid: 501, cols: 100, rows: 20 });
  viewReturn.setGrid(100, 20);
  viewReturn.settle();

  // Simulate snapshot where oldest 100 lines were trimmed while away (so TRACE-00596 now lives at index 495!)
  const evictedReplay =
    Array.from({ length: 800 }, (_, i) => `TRACE-${String(i + 101).padStart(5, '0')}`).join('\r\n') + '\r\n';
  await (async () => {
    const done = Promise.withResolvers<void>();
    const rawWrite = viewReturn.terminal.write.bind(viewReturn.terminal);
    const spy = vi.spyOn(viewReturn.terminal, 'write').mockImplementation((data, cb) =>
      rawWrite(data, () => {
        cb?.();
        if (typeof data === 'string' && data.includes('TRACE-00900')) {
          done.resolve();
        }
      }),
    );
    await act(async () => {
      viewReturn.receive(evictedReplay, 0, true, { cols: 100, rows: 20 });
      await done.promise;
    });
    spy.mockRestore();
  })();
  viewReturn.frame();

  expect(
    viewReturn.terminal.buffer.active
      .getLine(viewReturn.terminal.buffer.active.viewportY)
      ?.translateToString(true),
  ).toBe('TRACE-00596');
  expect(viewReturn.terminal.buffer.active.viewportY).toBe(495);
  expect(document.querySelector('[data-testid="terminal-jump-bottom"]')).not.toBeNull();

  // 4. Unmount and remount with a NEW PID (502 -> genuine process restart) -> cache invalidates, lands cleanly at bottom
  viewReturn.unmount();
  const viewRestarted = mountTerminal();
  viewRestarted.setPane({ ...runtime, pid: 502, cols: 100, rows: 20 });
  viewRestarted.setGrid(100, 20);
  viewRestarted.settle();

  await (async () => {
    const done = Promise.withResolvers<void>();
    const rawWrite = viewRestarted.terminal.write.bind(viewRestarted.terminal);
    const spy = vi.spyOn(viewRestarted.terminal, 'write').mockImplementation((data, cb) =>
      rawWrite(data, () => {
        cb?.();
        if (typeof data === 'string' && data.includes('TRACE-00900')) {
          done.resolve();
        }
      }),
    );
    await act(async () => {
      viewRestarted.receive(evictedReplay, 0, true, { cols: 100, rows: 20 });
      await done.promise;
    });
    spy.mockRestore();
  })();
  viewRestarted.frame();

  expect(viewRestarted.terminal.buffer.active.viewportY).toBe(viewRestarted.terminal.buffer.active.baseY);
  expect(document.querySelector('[data-testid="terminal-jump-bottom"]')).toBeNull();
});

it('preserves cached PID when switching workspaces replaces state.panes before unmount so background restart invalidates scroll cache and lands at bottom', async () => {
  // 1. Mount in Workspace A with PID 701, populate 600 lines, scroll up to TRACE-00400
  const viewA = mountTerminal();
  viewA.setPane({ ...runtime, pid: 701, cols: 100, rows: 20 });
  viewA.setGrid(100, 20);
  viewA.settle();

  const initialPayload =
    Array.from({ length: 600 }, (_, i) => `TRACE-${String(i + 1).padStart(5, '0')}`).join('\r\n') + '\r\n';
  await (async () => {
    const done = Promise.withResolvers<void>();
    const rawWrite = viewA.terminal.write.bind(viewA.terminal);
    const spy = vi.spyOn(viewA.terminal, 'write').mockImplementationOnce((data, cb) =>
      rawWrite(data, () => {
        cb?.();
        done.resolve();
      }),
    );
    await act(async () => {
      viewA.receive(initialPayload, 1, false);
      await done.promise;
    });
    spy.mockRestore();
  })();

  act(() => {
    viewA.terminal.scrollToLine(399);
  });
  expect(
    viewA.terminal.buffer.active
      .getLine(viewA.terminal.buffer.active.viewportY)
      ?.translateToString(true),
  ).toBe('TRACE-00400');

  // 2. Simulate selectWorkspace(WS B): store replaces state.panes with another workspace's panes BEFORE unmount!
  act(() => {
    useAppStore.setState({
      panes: [
        {
          ...runtime,
          paneId: 'ws-b-other-pane',
          workspaceId: 'ws-b',
          pid: 999,
        },
      ],
    });
  });
  viewA.unmount();

  // 3. Original pane restarts in background with new PID 702 & fresh output, then user switches back to WS A
  const viewReturned = mountTerminal();
  viewReturned.setPane({ ...runtime, pid: 702, cols: 100, rows: 20 });
  viewReturned.setGrid(100, 20);
  viewReturned.settle();

  const restartedPayload =
    Array.from({ length: 120 }, (_, i) => `RESTART-${String(i + 1).padStart(5, '0')}`).join('\r\n') + '\r\n';
  await (async () => {
    const done = Promise.withResolvers<void>();
    const rawWrite = viewReturned.terminal.write.bind(viewReturned.terminal);
    const spy = vi.spyOn(viewReturned.terminal, 'write').mockImplementation((data, cb) =>
      rawWrite(data, () => {
        cb?.();
        if (typeof data === 'string' && data.includes('RESTART-00120')) {
          done.resolve();
        }
      }),
    );
    await act(async () => {
      viewReturned.receive(restartedPayload, 0, true, { cols: 100, rows: 20 });
      await done.promise;
    });
    spy.mockRestore();
  })();
  viewReturned.frame();

  // Cache MUST have invalidated on PID 701 -> 702 and landed cleanly at the latest output (bottom), NOT line 0!
  expect(viewReturned.terminal.buffer.active.viewportY).toBe(viewReturned.terminal.buffer.active.baseY);
  expect(viewReturned.terminal.buffer.active.viewportY).toBeGreaterThan(50);
  expect(document.querySelector('[data-testid="terminal-jump-bottom"]')).toBeNull();
});

it('uses full visible-viewport anchor matching so repeated 4-line headers do not mis-match later batches after full-buffer eviction', async () => {
  const view = mountTerminal();
  view.setGrid(100, 20);
  view.settle();

  // Build 104 batches of 50 lines each (5200 lines total -> fills 5000-line scrollback cap).
  // Every batch starts with the EXACT same 4-line repeated header, followed by a unique BATCH/TRACE line on row 5!
  const buildBatch = (batchNum: number) => {
    const lines = [
      '====================',
      '[BATCH RUNNER HEADER]',
      'status: ok',
      '--------------------',
    ];
    for (let k = 1; k <= 46; k += 1) {
      lines.push(`TRACE-B${String(batchNum).padStart(3, '0')}-L${String(k).padStart(2, '0')}`);
    }
    return lines.join('\r\n') + '\r\n';
  };

  const initialPayload = Array.from({ length: 104 }, (_, idx) => buildBatch(idx + 1)).join('');
  await (async () => {
    const done = Promise.withResolvers<void>();
    const rawWrite = view.terminal.write.bind(view.terminal);
    const spy = vi.spyOn(view.terminal, 'write').mockImplementationOnce((data, cb) =>
      rawWrite(data, () => {
        cb?.();
        done.resolve();
      }),
    );
    await act(async () => {
      view.receive(initialPayload, 1, false);
      await done.promise;
    });
    spy.mockRestore();
  })();

  const buf = view.terminal.buffer.active;
  expect(buf.baseY).toBe(5000);

  // Locate Batch 095 header row (first 4 rows are identical to Batch 099, 5th row is unique TRACE-B095-L01)
  let batch95HeaderY = -1;
  for (let y = 0; y <= buf.baseY; y += 1) {
    if (
      buf.getLine(y)?.translateToString(true) === '====================' &&
      buf.getLine(y + 4)?.translateToString(true) === 'TRACE-B095-L01'
    ) {
      batch95HeaderY = y;
      break;
    }
  }
  expect(batch95HeaderY).toBeGreaterThan(250);

  act(() => {
    view.terminal.scrollToLine(batch95HeaderY);
  });
  expect(buf.getLine(buf.viewportY + 4)?.translateToString(true)).toBe('TRACE-B095-L01');

  // Trigger replay where 200 lines (4 batches) were evicted so Batch 095 shifts down 200 lines,
  // while Batch 099 now occupies the OLD viewportY with the exact same 4-line repeated header!
  const evictedReplay = Array.from({ length: 104 }, (_, idx) => buildBatch(idx + 5)).join('');
  await (async () => {
    const done = Promise.withResolvers<void>();
    const rawWrite = view.terminal.write.bind(view.terminal);
    const spy = vi.spyOn(view.terminal, 'write').mockImplementation((data, cb) =>
      rawWrite(data, () => {
        cb?.();
        if (typeof data === 'string' && data.includes('TRACE-B108-L46')) {
          done.resolve();
        }
      }),
    );
    await act(async () => {
      view.receive(evictedReplay, 0, true, { cols: 100, rows: 20 });
      await done.promise;
    });
    spy.mockRestore();
  })();
  view.frame();

  // MUST land on Batch 095's shifted position (NOT Batch 099 at old viewportY!)
  expect(view.terminal.buffer.active.getLine(view.terminal.buffer.active.viewportY)?.translateToString(true)).toBe(
    '====================',
  );
  expect(
    view.terminal.buffer.active.getLine(view.terminal.buffer.active.viewportY + 4)?.translateToString(true),
  ).toBe('TRACE-B095-L01');
  expect(view.terminal.buffer.active.viewportY).toBe(batch95HeaderY - 200);
});

it('runs settled offscreen pre-fit on hidden panes after resize/font/lineHeight settles (never while dragging) and achieves 0 pty:resize on return', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const sendPrefitResize = vi.spyOn(wsClient, 'sendPrefitResize').mockReturnValue(true);
  const view = mountTerminal({ isPaneVisible: true });
  view.setGrid(100, 30);
  view.settle();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30]]);
  view.sendResize.mockClear();

  // Hide pane (e.g. switch tab within the same visible window)
  view.render({ isPaneVisible: false });
  expect(sendPrefitResize).not.toHaveBeenCalled();

  // While sidebar/splitter drag is in progress, hidden container resize must NOT fire pre-fit
  view.render({ isPaneVisible: false, isLayoutDragging: true });
  view.setGrid(126, 36);
  view.resizeContainer();
  act(() => {
    vi.advanceTimersByTime(OFFSCREEN_PREFIT_DEBOUNCE_MS + 200);
  });
  expect(sendPrefitResize).not.toHaveBeenCalled();
  expect(view.sendResize).not.toHaveBeenCalled();

  // Finish drag -> waits full OFFSCREEN_PREFIT_DEBOUNCE_MS then sends single active:false prefit:true resize
  view.render({ isPaneVisible: false, isLayoutDragging: false });
  act(() => {
    vi.advanceTimersByTime(OFFSCREEN_PREFIT_DEBOUNCE_MS - 50);
  });
  expect(sendPrefitResize).not.toHaveBeenCalled();
  act(() => {
    vi.advanceTimersByTime(50);
  });
  expect(sendPrefitResize.mock.calls).toEqual([[paneId, 126, 36]]);
  expect(view.sendResize).not.toHaveBeenCalled();

  // Daemon confirms authoritative size via pty:status -> local hidden xterm resizes cleanly in background
  act(() => {
    useAppStore.setState({ panes: [{ ...runtime, cols: 126, rows: 36 }] });
  });
  expect(view.terminal.cols).toBe(126);
  expect(view.terminal.rows).toBe(36);

  // Changing terminalFontSize & terminalLineHeight while hidden also triggers settled offscreen pre-fit
  sendPrefitResize.mockClear();
  view.setGrid(114, 32);
  act(() => {
    useAppStore.setState({ terminalFontSize: 15, terminalLineHeight: 1.1 });
  });
  act(() => {
    vi.advanceTimersByTime(OFFSCREEN_PREFIT_DEBOUNCE_MS);
  });
  expect(sendPrefitResize.mock.calls).toEqual([[paneId, 114, 32]]);
  act(() => {
    useAppStore.setState({ panes: [{ ...runtime, cols: 114, rows: 32 }] });
  });

  // Switch back to visible tab -> 0 pty:resize, 0 term.refresh flicker!
  view.refresh.mockClear();
  view.render({ isPaneVisible: true });
  view.frame();
  view.frame();
  expect(view.sendResize).not.toHaveBeenCalled();
  expect(view.refresh).not.toHaveBeenCalled();
  expect(view.terminal.cols).toBe(114);
  expect(view.terminal.rows).toBe(32);

  // Restore typography store defaults
  act(() => {
    useAppStore.setState({ terminalFontSize: 14, terminalLineHeight: 1.0 });
  });
});

it('consumes OSC 10/11/12 & CSI 14t/16t locally without double-reply and syncs deduplicated display facts without pty:resize', async () => {
  const sendInput = vi.spyOn(wsClient, 'sendInput').mockImplementation(() => {});
  const syncDisplayFacts = vi.spyOn(wsClient, 'syncDisplayFacts');
  const view = mountTerminal({ isPaneVisible: true });
  view.settle();
  view.sendResize.mockClear();
  sendInput.mockClear();

  // Feed OSC 10/11/12 (BEL & ST) + CSI 14t/16t directly into xterm.js: MUST emit zero local sendInput replies
  await act(async () => {
    await new Promise<void>((resolveWrite) => {
      view.terminal.write(
        '\x1b]10;?\x07\x1b]11;?\x1b\\\x1b]12;?\x07\x1b[14t\x1b[16t',
        resolveWrite,
      );
    });
  });
  expect(sendInput).not.toHaveBeenCalled();

  // Mixed OSC set+query (e.g. `\x1b]10;#456789;?\x07`): parser handler MUST NOT swallow the set-color part
  // (so xterm's built-in OSC 10 handler still emits the color-set event for `#456789`), while pure
  // queries (`?`, `?;?`) are consumed and our onData filter blocks any duplicate client reply.
  const colorEvents: unknown[] = [];
  const inputHandler = (
    view.terminal as unknown as {
      _core?: { _inputHandler?: { onColor?: (cb: (ev: unknown) => void) => { dispose(): void } } };
    }
  )._core?._inputHandler;
  const colorSub = inputHandler?.onColor?.((ev) => colorEvents.push(ev));
  await act(async () => {
    await new Promise<void>((resolveWrite) => {
      view.terminal.write('\x1b]10;?\x07\x1b]10;?;?\x07\x1b]10;#456789;?\x07', resolveWrite);
    });
  });
  colorSub?.dispose();
  // Pure `?` and `?;?` were consumed before reaching xterm's built-in handler (0 events);
  // only the mixed `#456789;?` fell through, emitting 1 SET event for `#456789` (fg 256) + 1 REPORT event (bg 257).
  expect(colorEvents).toEqual([
    [{ type: 1, index: 256, color: [0x45, 0x67, 0x89] }],
    [{ type: 0, index: 257 }],
  ]);
  expect(sendInput).not.toHaveBeenCalled();

  // Defense-in-depth reply filter strips leaked OSC/CSI replies while keeping normal human input intact
  expect(
    stripServerHandledProtocolReplies(
      '\x1b]10;rgb:d2d2/d4d4/d9d9\x07\x1b]11;rgb:1717/1919/1d1d\x1b\\\x1b[6;19;9t\x1b[4;570;900t',
    ),
  ).toBe('');
  expect(stripServerHandledProtocolReplies('echo hi\r')).toBe('echo hi\r');

  // Switching themePreset syncs display facts for graphite without emitting any pty:resize
  syncDisplayFacts.mockClear();
  act(() => {
    useAppStore.setState({ themePreset: 'graphite' });
  });
  expect(syncDisplayFacts).toHaveBeenCalledWith(
    expect.objectContaining({
      fg: '#d2d4d9',
      bg: '#17191d',
      cursor: '#d2d4d9',
    }),
  );
  expect(view.sendResize).not.toHaveBeenCalled();
});
