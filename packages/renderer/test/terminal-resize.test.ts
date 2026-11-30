// @vitest-environment jsdom
import type { PaneRuntimeState } from '@24hours/shared';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { wsClient } from '../src/api/ws';
import { TerminalView, type TerminalViewProps } from '../src/components/panes/TerminalView';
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

function mountTerminal(props: Partial<TerminalViewProps> = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const initialPanes = useAppStore.getState().panes;
  useAppStore.setState({ panes: [] });

  let frameId = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { frames.delete(id); });
  const frame = () => act(() => {
    for (const [id, callback] of [...frames]) {
      if (frames.delete(id)) callback(0);
    }
  });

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
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.stubGlobal('devicePixelRatio', 1);
  const queries: Array<EventTarget & { media: string }> = [];
  vi.stubGlobal('matchMedia', (media: string) => {
    const query = Object.assign(new EventTarget(), { media });
    queries.push(query);
    return query;
  });

  let terminal!: Terminal;
  let grid = { cols: 100, rows: 30 };
  let box = { width: 800, height: 600 };
  vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (this: Terminal, container) {
    terminal = this;
    Object.defineProperties(container, {
      offsetWidth: { get: () => box.width },
      offsetHeight: { get: () => box.height },
    });
  });
  const fit = vi.spyOn(FitAddon.prototype, 'fit').mockImplementation(() => terminal.resize(grid.cols, grid.rows));
  const clearAtlas = vi.spyOn(Terminal.prototype, 'clearTextureAtlas').mockImplementation(() => {});
  const refresh = vi.spyOn(Terminal.prototype, 'refresh').mockImplementation(() => {});
  const sendResize = vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
  const clearDesiredResize = vi.spyOn(wsClient, 'clearDesiredResize');
  let receive!: Parameters<typeof wsClient.subscribePane>[1];
  const unsubscribe = vi.fn();
  vi.spyOn(wsClient, 'subscribePane').mockImplementation((_paneId, listener) => {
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
    if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
    else Reflect.deleteProperty(document, 'fonts');
    useAppStore.setState({ panes: initialPanes });
  };
  render();

  return {
    fit, clearAtlas, refresh, sendResize, frame, frames, render, unmount, fonts, resolveFonts, queries, unsubscribe,
    clearDesiredResize,
    setGrid: (cols: number, rows: number) => { grid = { cols, rows }; },
    setBox: (width: number, height: number) => { box = { width, height }; },
    resizeWindow: () => window.dispatchEvent(new Event('resize')),
    resizeContainer: () => triggerObserver(),
    setDocumentHidden: (value: boolean) => {
      hidden.mockReturnValue(value);
      act(() => document.dispatchEvent(new Event('visibilitychange')));
    },
    receive: (chunk: string, seq: number, isReplay: boolean) => receive(chunk, seq, isReplay),
    setPane: (state: PaneRuntimeState | null) => act(() => useAppStore.setState({ panes: state ? [state] : [] })),
  };
}

it('retries the same grid once the socket can send and de-duplicates subsequent fits', () => {
  const view = mountTerminal();
  view.sendResize.mockReturnValueOnce(false);
  view.frame();
  view.frame();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30]]);

  view.receive('', 0, true);
  view.frame();
  view.resizeWindow();
  view.frame();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30], [paneId, 100, 30]]);
});

it('replaces the queued resize if layout returns to the last sent grid while disconnected', () => {
  const view = mountTerminal();
  view.frame();
  view.frame();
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
  view.frame();
  view.frame();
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
  view.frame();
  view.frame();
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

  view.setDocumentHidden(false);
  view.frame();
  expect(view.fit).not.toHaveBeenCalled();
  view.setBox(800, 600);
  view.frame();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 100, 30]]);

  view.render({ layoutKey: 'changed split' });
  view.setGrid(74, 29);
  view.frame();
  expect(view.sendResize).toHaveBeenCalledTimes(1);
  view.setGrid(81, 29);
  view.frame();
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 81, 29);
});

it.each(['pane', 'document'] as const)('clears the size while the %s is hidden and refits on return', async (source) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const view = mountTerminal();
  const setVisible = (visible: boolean) => {
    if (source === 'pane') view.render({ isPaneVisible: visible });
    else view.setDocumentHidden(!visible);
  };
  view.setGrid(119, 28);
  view.frame();
  view.frame();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 119, 28]]);

  view.resizeWindow();
  view.resizeContainer();
  setVisible(false);
  expect(view.clearDesiredResize).toHaveBeenCalledExactlyOnceWith(paneId);
  expect(view.frames.size).toBe(0);
  expect(view.unsubscribe).not.toHaveBeenCalled();

  // A hidden surface can still have a box, for example when the whole document is hidden.
  view.setGrid(149, 35);
  view.resolveFonts();
  await view.fonts.ready;
  view.fonts.dispatchEvent(new Event('loadingdone'));
  view.queries[0]!.dispatchEvent(new Event('change'));
  view.receive('', 0, true);
  view.resizeWindow();
  view.resizeContainer();
  vi.advanceTimersByTime(45);
  view.frame();
  view.frame();
  expect(view.fit).toHaveBeenCalledTimes(1);
  expect(view.sendResize).toHaveBeenCalledTimes(1);

  setVisible(true);
  view.frame();
  expect(view.sendResize).toHaveBeenCalledTimes(1);
  // Both a newly measured grid and the same grid as before hiding must be sent.
  const grid = source === 'pane' ? [124, 30] as const : [119, 28] as const;
  view.setGrid(...grid);
  view.frame();
  expect(view.sendResize.mock.calls).toEqual([[paneId, 119, 28], [paneId, ...grid]]);
  expect(view.clearAtlas).toHaveBeenCalledTimes(1);
});

it('fits on window resize and rebinds the DPR listener after each change', () => {
  const view = mountTerminal();
  view.frame();
  view.frame();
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
  view.frame();
  view.frame();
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

it('checks the grid after a replay has been written and also after empty replay', () => {
  const view = mountTerminal();
  view.frame();
  view.frame();
  let finishWrite: (() => void) | undefined;
  vi.spyOn(Terminal.prototype, 'write').mockImplementation((_text, callback) => { finishWrite = callback; });

  view.setGrid(98, 28);
  view.receive('shell prompt', 0, true);
  view.frame();
  expect(view.sendResize).toHaveBeenCalledTimes(1);
  expect(finishWrite).toBeDefined();
  act(() => finishWrite?.());
  view.frame();
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 98, 28);

  view.setGrid(90, 26);
  view.receive('', 0, true);
  view.frame();
  expect(view.sendResize).toHaveBeenLastCalledWith(paneId, 90, 26);
});

it('re-sends an unchanged grid for a starting or restarted PTY', () => {
  const view = mountTerminal();
  view.frame();
  view.frame();
  view.setPane(runtime);
  view.frame();
  view.setPane({ ...runtime, pid: 102 });
  view.frame();
  expect(view.sendResize.mock.calls).toEqual(Array.from({ length: 3 }, () => [paneId, 100, 30]));

  view.setPane({ ...runtime, pid: undefined, status: 'exited' });
  view.frame();
  expect(view.sendResize).toHaveBeenCalledTimes(3);
  view.setPane({ ...runtime, pid: undefined });
  view.frame();
  expect(view.sendResize).toHaveBeenCalledTimes(4);
  view.setPane({ ...runtime, pid: undefined, status: 'working' });
  view.frame();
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
  expect(view.unsubscribe).toHaveBeenCalledTimes(1);
});
