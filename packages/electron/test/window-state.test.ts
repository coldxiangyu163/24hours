import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAXIMIZE_RESTORE_TIMEOUT_MS,
  createWindowMaximizeRestorer,
  presentWindow,
  shouldPersistWindowState,
  toWindowBoundsState,
  type PresentableWindowLike,
} from '../src/main/windowState.js';

interface FakeWindowOptions {
  /** Simulates Win32 quirks: hide() & show() clear maximized flag and fire `unmaximize`. */
  win32UnmaximizeOnHideOrShow?: boolean;
  /** Simulates Win32 quirk: minimize()/restore() clears maximized flag. */
  win32LoseMaximizeOnRestore?: boolean;
  /** Simulates async compositor or Linux tiling WM where maximize() does not flip state synchronously. */
  asyncMaximize?: boolean;
  /** Simulates maximize() throwing synchronously. */
  throwOnMaximize?: boolean;
}

function createFakeWindow(opts: FakeWindowOptions = {}) {
  const calls: string[] = [];
  let onShow: (() => void) | undefined;
  let onHide: (() => void) | undefined;
  let onMinimize: (() => void) | undefined;
  let onRestore: (() => void) | undefined;
  let onMaximize: (() => void) | undefined;
  let onUnmaximize: (() => void) | undefined;

  const state = {
    destroyed: false,
    visible: false,
    minimized: false,
    maximized: false,
    fullScreen: false,
  };

  const win: PresentableWindowLike = {
    isDestroyed: vi.fn(() => state.destroyed),
    isVisible: vi.fn(() => state.visible),
    isMinimized: vi.fn(() => state.minimized),
    isMaximized: vi.fn(() => state.maximized),
    isFullScreen: vi.fn(() => state.fullScreen),
    show: vi.fn(() => {
      calls.push('show');
      if (opts.win32UnmaximizeOnHideOrShow && state.maximized) {
        state.maximized = false;
        onUnmaximize?.();
      }
      state.visible = true;
      onShow?.();
    }),
    hide: vi.fn(() => {
      calls.push('hide');
      if (opts.win32UnmaximizeOnHideOrShow && state.maximized) {
        state.maximized = false;
        onUnmaximize?.();
      }
      state.visible = false;
      onHide?.();
    }),
    minimize: vi.fn(() => {
      calls.push('minimize');
      state.minimized = true;
      if (opts.win32LoseMaximizeOnRestore && state.maximized) {
        state.maximized = false;
        onUnmaximize?.();
      }
      onMinimize?.();
    }),
    restore: vi.fn(() => {
      calls.push('restore');
      // Calling restore() on a non-minimized maximized window on Windows unmaximizes it!
      if (!state.minimized && state.maximized) {
        state.maximized = false;
        onUnmaximize?.();
        return;
      }
      state.minimized = false;
      if (opts.win32LoseMaximizeOnRestore) {
        state.maximized = false;
      }
      onRestore?.();
    }),
    maximize: vi.fn(() => {
      calls.push('maximize');
      if (opts.throwOnMaximize) {
        throw new Error('maximize failed');
      }
      if (!opts.asyncMaximize) {
        state.maximized = true;
        onMaximize?.();
      }
    }),
    focus: vi.fn(() => {
      calls.push('focus');
    }),
  };

  const bindRestorer = (restorer: ReturnType<typeof createWindowMaximizeRestorer>) => {
    onShow = () => restorer.handleShow();
    onHide = () => restorer.handleHide();
    onMinimize = () => restorer.handleMinimize();
    onRestore = () => restorer.handleRestore();
    onMaximize = () => restorer.handleMaximize();
    onUnmaximize = () => restorer.handleUnmaximize();
  };

  const emitUserMaximize = () => {
    state.maximized = true;
    onMaximize?.();
  };
  const emitUserUnmaximize = () => {
    state.maximized = false;
    onUnmaximize?.();
  };
  const completeAsyncMaximize = () => {
    state.maximized = true;
    onMaximize?.();
  };

  return {
    win,
    state,
    calls,
    bindRestorer,
    emitUserMaximize,
    emitUserUnmaximize,
    completeAsyncMaximize,
  };
}

describe('shouldPersistWindowState', () => {
  const ready = {
    revealed: true,
    isVisible: true,
    isMinimized: false,
    isFullScreen: false,
    isFullScreenTransitioning: false,
    isMaximizeRestoring: false,
  };

  it('allows a revealed, visible window in a stable state', () => {
    expect(shouldPersistWindowState(ready)).toBe(true);
  });

  it.each([
    ['before reveal with a visible window', { revealed: false }],
    ['after the window is hidden', { isVisible: false }],
    ['while minimized', { isMinimized: true }],
    ['while fullscreen', { isFullScreen: true }],
    ['during a transition with the fullscreen flag cleared', { isFullScreenTransitioning: true }],
    ['while restoring maximized state', { isMaximizeRestoring: true }],
  ] as const)('blocks persistence %s', (_description, flags) => {
    expect(shouldPersistWindowState({ ...ready, ...flags })).toBe(false);
  });
});

describe('toWindowBoundsState', () => {
  it('preserves normal bounds and monitor coordinates with maximized state', () => {
    const normalBounds = { x: -1280, y: 160, width: 1200, height: 760 };
    expect(toWindowBoundsState(normalBounds, true)).toEqual({ ...normalBounds, isMaximized: true });
  });

  it('clamps the saved size to the minimum window dimensions', () => {
    expect(toWindowBoundsState({ x: 32, y: 64, width: 800, height: 600 }, false)).toEqual({
      x: 32,
      y: 64,
      width: 960,
      height: 640,
      isMaximized: false,
    });
  });
});

describe('createWindowMaximizeRestorer & presentWindow across win32/darwin/linux', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it('1) focuses an already-visible maximized window without calling show() or restore()', () => {
    const { win, state, calls, bindRestorer } = createFakeWindow({
      win32UnmaximizeOnHideOrShow: true,
    });
    const restorer = createWindowMaximizeRestorer(win, { initialMaximized: true });
    bindRestorer(restorer);

    restorer.revealInitial();
    expect(calls).toEqual(['show', 'maximize', 'focus']);
    expect(state.maximized).toBe(true);

    calls.length = 0;
    restorer.present();
    expect(calls).toEqual(['focus']);
    expect(state.maximized).toBe(true);
  });

  it('2) preserves maximized intent across hide-to-tray even when OS fires spurious unmaximize on hide/show', () => {
    const { win, state, calls, bindRestorer, emitUserMaximize } = createFakeWindow({
      win32UnmaximizeOnHideOrShow: true,
    });
    const onBeforeHide = vi.fn();
    const restorer = createWindowMaximizeRestorer(win, {
      initialMaximized: false,
      onBeforeHide,
    });
    bindRestorer(restorer);

    restorer.revealInitial();
    expect(state.maximized).toBe(false);

    // User maximizes later during runtime (after initial startup)
    emitUserMaximize();
    expect(restorer.shouldRestoreMaximized()).toBe(true);

    // Hide to tray triggers OS unmaximize; intent must NOT be lost
    calls.length = 0;
    restorer.hide();
    expect(onBeforeHide).toHaveBeenCalledTimes(1);
    expect(state.visible).toBe(false);
    expect(state.maximized).toBe(false);
    expect(restorer.shouldRestoreMaximized()).toBe(true);

    // Present from tray -> show() -> maximize() -> focus(), NEVER calling restore()
    calls.length = 0;
    restorer.present();
    expect(calls).toEqual(['show', 'maximize', 'focus']);
    expect(state.visible).toBe(true);
    expect(state.maximized).toBe(true);
  });

  it('3) restores maximized state after taskbar minimize -> present (and direct OS taskbar restore)', () => {
    const { win, state, calls, bindRestorer } = createFakeWindow({
      win32LoseMaximizeOnRestore: true,
    });
    const restorer = createWindowMaximizeRestorer(win, { initialMaximized: true });
    bindRestorer(restorer);

    restorer.revealInitial();
    expect(state.maximized).toBe(true);

    win.minimize();
    expect(state.minimized).toBe(true);
    expect(restorer.shouldRestoreMaximized()).toBe(true);

    calls.length = 0;
    restorer.present();
    expect(calls).toEqual(['restore', 'maximize', 'focus']);
    expect(state.minimized).toBe(false);
    expect(state.maximized).toBe(true);

    // Direct OS taskbar click (win.restore without present) also restores maximize
    win.minimize();
    calls.length = 0;
    win.restore();
    expect(calls).toEqual(['restore', 'maximize']);
    expect(state.maximized).toBe(true);
  });

  it('4) defers pre-reveal present() until ready-to-show and blocks intermediate isMaximized:false persistence', () => {
    const { win, state, calls, bindRestorer, completeAsyncMaximize } = createFakeWindow({
      asyncMaximize: true,
    });
    const persistedDuringShow: boolean[] = [];
    const restorer = createWindowMaximizeRestorer(win, {
      initialMaximized: true,
      onAfterRevealOrPresent: () => {
        persistedDuringShow.push(
          shouldPersistWindowState({
            revealed: restorer.isRevealed(),
            isVisible: win.isVisible(),
            isMinimized: win.isMinimized(),
            isFullScreen: false,
            isFullScreenTransitioning: false,
            isMaximizeRestoring: restorer.isRestoringMaximize(),
          }),
        );
      },
    });
    bindRestorer(restorer);

    // Premature present() before ready-to-show must NOT call win.show()
    restorer.present();
    expect(calls).toEqual([]);
    expect(restorer.isRevealed()).toBe(false);

    // ready-to-show reveals in show -> maximize -> focus order; async maximize blocks false persistence until complete
    restorer.revealInitial();
    expect(calls).toEqual(['show', 'maximize', 'focus']);
    expect(persistedDuringShow).toEqual([false]);
    expect(restorer.isRestoringMaximize()).toBe(true);

    completeAsyncMaximize();
    expect(restorer.isRestoringMaximize()).toBe(false);
    expect(
      shouldPersistWindowState({
        revealed: restorer.isRevealed(),
        isVisible: win.isVisible(),
        isMinimized: win.isMinimized(),
        isFullScreen: false,
        isFullScreenTransitioning: false,
        isMaximizeRestoring: restorer.isRestoringMaximize(),
      }),
    ).toBe(true);
    expect(state.maximized).toBe(true);
  });

  it('5) keeps normal non-maximized windows non-maximized across hide/minimize and respects genuine user unmaximize', () => {
    const { win, state, calls, bindRestorer, emitUserUnmaximize } = createFakeWindow({
      win32UnmaximizeOnHideOrShow: true,
      win32LoseMaximizeOnRestore: true,
    });
    const restorer = createWindowMaximizeRestorer(win, { initialMaximized: true });
    bindRestorer(restorer);

    restorer.revealInitial();
    expect(state.maximized).toBe(true);

    // Genuine user unmaximize while visible clears maximize intent
    emitUserUnmaximize();
    expect(restorer.shouldRestoreMaximized()).toBe(false);

    restorer.hide();
    calls.length = 0;
    restorer.present();
    expect(calls).toEqual(['show', 'focus']);
    expect(state.maximized).toBe(false);

    win.minimize();
    calls.length = 0;
    restorer.present();
    expect(calls).toEqual(['restore', 'focus']);
    expect(state.maximized).toBe(false);
  });

  it('presentWindow fallback never calls restore() on non-minimized windows', () => {
    const { win, state, calls } = createFakeWindow();
    state.visible = true;
    state.maximized = true;

    presentWindow(win, { shouldBeMaximized: true });
    expect(calls).toEqual(['focus']);
    expect(state.maximized).toBe(true);

    state.visible = false;
    state.maximized = false;
    calls.length = 0;
    presentWindow(win, { shouldBeMaximized: true });
    expect(calls).toEqual(['show', 'maximize', 'focus']);
    expect(state.maximized).toBe(true);
  });

  it('6) releases awaitingMaximizeRestore after bounded timeout when WM ignores maximize(), handles throw, and clears timer on dispose/hide', () => {
    vi.useFakeTimers();

    // Subcase A: Linux tiling WM (Hyprland/Sway/i3) ignores maximize()
    const tiling = createFakeWindow({ asyncMaximize: true });
    const onTimeout = vi.fn();
    const tilingRestorer = createWindowMaximizeRestorer(tiling.win, {
      initialMaximized: true,
      onMaximizeRestoreTimeout: onTimeout,
    });
    tiling.bindRestorer(tilingRestorer);

    tilingRestorer.revealInitial();
    expect(tilingRestorer.isRestoringMaximize()).toBe(true);
    expect(
      shouldPersistWindowState({
        revealed: tilingRestorer.isRevealed(),
        isVisible: tiling.win.isVisible(),
        isMinimized: tiling.win.isMinimized(),
        isFullScreen: false,
        isFullScreenTransitioning: false,
        isMaximizeRestoring: tilingRestorer.isRestoringMaximize(),
      }),
    ).toBe(false);

    // Before timeout expires, spurious unmaximize is still blocked
    tilingRestorer.handleUnmaximize();
    expect(tilingRestorer.shouldRestoreMaximized()).toBe(true);
    expect(onTimeout).not.toHaveBeenCalled();

    // After bounded 500ms timeout, lock releases, callback triggers re-schedule, and user unmaximize works
    vi.advanceTimersByTime(MAXIMIZE_RESTORE_TIMEOUT_MS);
    expect(tilingRestorer.isRestoringMaximize()).toBe(false);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(
      shouldPersistWindowState({
        revealed: tilingRestorer.isRevealed(),
        isVisible: tiling.win.isVisible(),
        isMinimized: tiling.win.isMinimized(),
        isFullScreen: false,
        isFullScreenTransitioning: false,
        isMaximizeRestoring: tilingRestorer.isRestoringMaximize(),
      }),
    ).toBe(true);

    tilingRestorer.handleUnmaximize();
    expect(tilingRestorer.shouldRestoreMaximized()).toBe(false);

    // Subcase B: win.maximize() throws synchronously -> catches cleanly, clears lock, still focuses
    const throwing = createFakeWindow({ throwOnMaximize: true });
    const throwRestorer = createWindowMaximizeRestorer(throwing.win, { initialMaximized: true });
    throwing.bindRestorer(throwRestorer);

    expect(() => throwRestorer.revealInitial()).not.toThrow();
    expect(throwing.calls).toEqual(['show', 'maximize', 'focus']);
    expect(throwRestorer.isRestoringMaximize()).toBe(false);

    // Subcase C: dispose() cancels pending timeout cleanly
    const disposed = createFakeWindow({ asyncMaximize: true });
    const onDisposedTimeout = vi.fn();
    const disposedRestorer = createWindowMaximizeRestorer(disposed.win, {
      initialMaximized: true,
      onMaximizeRestoreTimeout: onDisposedTimeout,
    });
    disposed.bindRestorer(disposedRestorer);
    disposedRestorer.revealInitial();
    expect(disposedRestorer.isRestoringMaximize()).toBe(true);
    disposedRestorer.dispose();
    expect(disposedRestorer.isRestoringMaximize()).toBe(false);
    vi.advanceTimersByTime(MAXIMIZE_RESTORE_TIMEOUT_MS + 100);
    expect(onDisposedTimeout).not.toHaveBeenCalled();
  });

  it('7) syncs shouldBeMaximized to false on handleResize when macOS drag-shrink clears isMaximized without unmaximize', () => {
    const { win, state, calls, bindRestorer } = createFakeWindow();
    const restorer = createWindowMaximizeRestorer(win, { initialMaximized: true });
    bindRestorer(restorer);

    restorer.revealInitial();
    expect(state.maximized).toBe(true);
    expect(restorer.shouldRestoreMaximized()).toBe(true);

    // Resize while still maximized (e.g. display/dock adjustment) keeps intent
    restorer.handleResize();
    expect(restorer.shouldRestoreMaximized()).toBe(true);

    // macOS AppKit drag-edge shrink sets isZoomed=false and emits `resize` only (no `unmaximize`)
    state.maximized = false;
    restorer.handleResize();
    expect(restorer.shouldRestoreMaximized()).toBe(false);

    // Hide & restore must keep normal size instead of re-maximizing
    restorer.hide();
    calls.length = 0;
    restorer.present();
    expect(calls).toEqual(['show', 'focus']);
    expect(state.maximized).toBe(false);
  });

  it('8) preserves maximize intent across unmaximize and resize emitted during fullscreen transitions', () => {
    let fullScreenTransitioning = false;
    const { win, state, calls, bindRestorer } = createFakeWindow();
    const restorer = createWindowMaximizeRestorer(win, {
      initialMaximized: true,
      isFullScreenTransitioning: () => fullScreenTransitioning,
    });
    bindRestorer(restorer);

    restorer.revealInitial();
    expect(state.maximized).toBe(true);

    // Enter/leave fullscreen transition: OS reports unmaximize & resize while transitioning flag is set
    fullScreenTransitioning = true;
    state.maximized = false;
    restorer.handleUnmaximize();
    restorer.handleResize();
    expect(restorer.shouldRestoreMaximized()).toBe(true);

    // Once transition ends and window is hidden -> present restores maximize cleanly
    fullScreenTransitioning = false;
    restorer.hide();
    calls.length = 0;
    restorer.present();
    expect(calls).toEqual(['show', 'maximize', 'focus']);
    expect(state.maximized).toBe(true);
  });
});
