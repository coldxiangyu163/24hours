import type { Rectangle } from 'electron';
import type { WindowBoundsState } from './config.js';

export type WindowInitialShowMode = 'show' | 'hidden' | 'minimized';

export interface WindowStatePersistenceContext {
  revealed: boolean;
  isVisible: boolean;
  isMinimized: boolean;
  isFullScreen: boolean;
  isFullScreenTransitioning: boolean;
  isMaximizeRestoring?: boolean;
}

export interface PresentableWindowLike {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  isMaximized(): boolean;
  isFullScreen?(): boolean;
  show(): void;
  hide(): void;
  minimize(): void;
  restore(): void;
  maximize(): void;
  focus(): void;
}

export const MAXIMIZE_RESTORE_TIMEOUT_MS = 500;

export interface WindowMaximizeRestorerOptions {
  initialMaximized: boolean;
  initialShowMode?: WindowInitialShowMode;
  maximizeRestoreTimeoutMs?: number;
  isFullScreenTransitioning?: () => boolean;
  onBeforeHide?: () => void;
  onAfterRevealOrPresent?: () => void;
  onInitialSilentHidden?: () => void;
  onMaximizeRestoreTimeout?: () => void;
}

export interface WindowMaximizeRestorer {
  isRevealed(): boolean;
  shouldRestoreMaximized(): boolean;
  isRestoringMaximize(): boolean;
  /**
   * Called once on `ready-to-show` (or fallback reveal timer).
   * Reveals the window cleanly in its target mode without clobbering maximize state.
   */
  revealInitial(): void;
  /**
   * Unified foreground activation entry point (notifications, tray, menu, second-instance, activate).
   * - Before `ready-to-show`: defers showing until `revealInitial()` so premature `win.show()` never
   *   clobbers maximize restoration or persists transient `isMaximized: false`.
   * - Visible & not minimized: calls `focus()` only (never `show()` or `restore()`).
   * - Minimized: calls `restore()`, re-applies `maximize()` if previously maximized, then `focus()`.
   * - Hidden in tray: calls `show()`, re-applies `maximize()` if previously maximized, then `focus()`.
   */
  present(): void;
  /**
   * Programmatic hide-to-tray helper that locks maximize intent before hiding so synchronous OS
   * `unmaximize` events emitted during `win.hide()` cannot clear it.
   */
  hide(): void;
  handleShow(): void;
  handleHide(): void;
  handleMinimize(): void;
  handleRestore(): void;
  handleMaximize(): void;
  handleUnmaximize(): void;
  handleResize(): void;
  dispose(): void;
}

export function shouldPersistWindowState(ctx: WindowStatePersistenceContext): boolean {
  return (
    ctx.revealed &&
    ctx.isVisible &&
    !ctx.isMinimized &&
    !ctx.isFullScreen &&
    !ctx.isFullScreenTransitioning &&
    !ctx.isMaximizeRestoring
  );
}

export function toWindowBoundsState(bounds: Rectangle, isMaximized: boolean): WindowBoundsState {
  return {
    x: bounds.x,
    y: bounds.y,
    width: Math.max(960, bounds.width),
    height: Math.max(640, bounds.height),
    isMaximized,
  };
}

/**
 * Stateless fallback presentation helper used when a tray/menu callback operates on a bare
 * `BrowserWindow` outside `createWindowMaximizeRestorer`.
 */
export function presentWindow(
  win: Pick<
    PresentableWindowLike,
    'isDestroyed' | 'isVisible' | 'isMinimized' | 'isMaximized' | 'show' | 'restore' | 'maximize' | 'focus'
  >,
  options: { shouldBeMaximized?: boolean } = {},
): void {
  if (win.isDestroyed()) return;
  const visible = win.isVisible();
  const minimized = win.isMinimized();

  if (visible && !minimized) {
    win.focus();
    return;
  }

  const restoreMaximized = Boolean(options.shouldBeMaximized);
  if (minimized) {
    win.restore();
    if (!win.isVisible()) {
      win.show();
    }
    if (restoreMaximized && !win.isMaximized()) {
      win.maximize();
    }
    win.focus();
    return;
  }

  win.show();
  if (restoreMaximized && !win.isMaximized()) {
    win.maximize();
  }
  win.focus();
}

export function createWindowMaximizeRestorer(
  win: PresentableWindowLike,
  options: WindowMaximizeRestorerOptions,
): WindowMaximizeRestorer {
  const initialShowMode: WindowInitialShowMode = options.initialShowMode ?? 'show';
  const maximizeRestoreTimeoutMs = Math.max(
    0,
    options.maximizeRestoreTimeoutMs ?? MAXIMIZE_RESTORE_TIMEOUT_MS,
  );
  let revealed = false;
  let shouldBeMaximized = Boolean(options.initialMaximized);
  let pendingPresent = false;
  let hiddenOrMinimized = initialShowMode !== 'show';
  let suppressingStateEvents = false;
  let awaitingMaximizeRestore = false;
  let maximizeRestoreTimer: ReturnType<typeof setTimeout> | null = null;

  const isWindowFullScreen = (): boolean => Boolean(win.isFullScreen?.());
  const isFullScreenTransitioning = (): boolean => Boolean(options.isFullScreenTransitioning?.());

  const clearAwaitingMaximizeRestore = (): void => {
    awaitingMaximizeRestore = false;
    if (maximizeRestoreTimer !== null) {
      clearTimeout(maximizeRestoreTimer);
      maximizeRestoreTimer = null;
    }
  };

  const scheduleMaximizeRestoreTimeout = (): void => {
    if (maximizeRestoreTimer !== null) {
      clearTimeout(maximizeRestoreTimer);
    }
    maximizeRestoreTimer = setTimeout(() => {
      maximizeRestoreTimer = null;
      if (!awaitingMaximizeRestore) return;
      awaitingMaximizeRestore = false;
      if (!win.isDestroyed()) {
        options.onMaximizeRestoreTimeout?.();
      }
    }, maximizeRestoreTimeoutMs);
  };

  const canAcceptUserUnmaximize = (): boolean =>
    revealed &&
    !suppressingStateEvents &&
    !awaitingMaximizeRestore &&
    !hiddenOrMinimized &&
    !win.isDestroyed() &&
    win.isVisible() &&
    !win.isMinimized() &&
    !isWindowFullScreen() &&
    !isFullScreenTransitioning();

  const withSuppressedStateEvents = (fn: () => void): void => {
    const prev = suppressingStateEvents;
    suppressingStateEvents = true;
    try {
      fn();
    } finally {
      suppressingStateEvents = prev;
    }
  };

  const applyMaximizeIfNeeded = (): void => {
    if (!shouldBeMaximized || win.isDestroyed()) return;
    if (win.isMaximized()) {
      clearAwaitingMaximizeRestore();
      return;
    }
    awaitingMaximizeRestore = true;
    try {
      win.maximize();
    } catch {
      clearAwaitingMaximizeRestore();
      return;
    }
    if (win.isMaximized()) {
      clearAwaitingMaximizeRestore();
    } else {
      scheduleMaximizeRestoreTimeout();
    }
  };

  const revealToForeground = (): void => {
    if (win.isDestroyed()) return;
    revealed = true;
    pendingPresent = false;
    hiddenOrMinimized = false;

    withSuppressedStateEvents(() => {
      // Show BEFORE maximize so Windows does not demote an already-maximized surface via SW_SHOWNORMAL.
      if (!win.isVisible()) {
        win.show();
      }
      applyMaximizeIfNeeded();
      win.focus();
    });

    options.onAfterRevealOrPresent?.();
  };

  return {
    isRevealed: () => revealed,
    shouldRestoreMaximized: () => shouldBeMaximized,
    isRestoringMaximize: () => suppressingStateEvents || awaitingMaximizeRestore,

    revealInitial() {
      if (revealed || win.isDestroyed()) return;

      if (!pendingPresent && initialShowMode === 'hidden') {
        revealed = true;
        hiddenOrMinimized = true;
        options.onInitialSilentHidden?.();
        return;
      }

      if (!pendingPresent && initialShowMode === 'minimized') {
        revealed = true;
        hiddenOrMinimized = true;
        withSuppressedStateEvents(() => {
          win.minimize();
        });
        return;
      }

      revealToForeground();
    },

    present() {
      if (win.isDestroyed()) return;

      if (!revealed) {
        // Defer showing until `ready-to-show` (or fallback timer) so premature `win.show()`
        // never flashes an unrendered window, clobbers maximize, or saves `isMaximized: false`.
        pendingPresent = true;
        return;
      }

      const visible = win.isVisible();
      const minimized = win.isMinimized();

      // Already visible & not minimized: focus ONLY (never call show() or restore()).
      if (visible && !minimized) {
        hiddenOrMinimized = false;
        if (win.isMaximized()) {
          shouldBeMaximized = true;
          clearAwaitingMaximizeRestore();
        }
        win.focus();
        return;
      }

      if (minimized) {
        withSuppressedStateEvents(() => {
          win.restore();
          if (!win.isVisible()) {
            win.show();
          }
          applyMaximizeIfNeeded();
          win.focus();
        });
        hiddenOrMinimized = false;
        options.onAfterRevealOrPresent?.();
        return;
      }

      // Hidden in tray (revealed && !visible && !minimized): show() -> maximize() if needed -> focus().
      withSuppressedStateEvents(() => {
        win.show();
        applyMaximizeIfNeeded();
        win.focus();
      });
      hiddenOrMinimized = false;
      options.onAfterRevealOrPresent?.();
    },

    hide() {
      if (win.isDestroyed()) return;
      if (win.isMaximized()) {
        shouldBeMaximized = true;
      }
      options.onBeforeHide?.();
      hiddenOrMinimized = true;
      clearAwaitingMaximizeRestore();
      withSuppressedStateEvents(() => {
        win.hide();
      });
    },

    handleShow() {
      if (win.isDestroyed()) return;
      hiddenOrMinimized = false;
      if (suppressingStateEvents) {
        return;
      }
      revealed = true;
      pendingPresent = false;
      if (shouldBeMaximized && !win.isMaximized()) {
        withSuppressedStateEvents(() => {
          applyMaximizeIfNeeded();
        });
      }
    },

    handleHide() {
      if (win.isDestroyed()) return;
      if (win.isMaximized()) {
        shouldBeMaximized = true;
      }
      hiddenOrMinimized = true;
      clearAwaitingMaximizeRestore();
    },

    handleMinimize() {
      if (win.isDestroyed()) return;
      if (win.isMaximized()) {
        shouldBeMaximized = true;
      }
      hiddenOrMinimized = true;
      clearAwaitingMaximizeRestore();
    },

    handleRestore() {
      if (win.isDestroyed()) return;
      hiddenOrMinimized = false;
      if (suppressingStateEvents) {
        return;
      }
      if (shouldBeMaximized && !win.isMaximized()) {
        withSuppressedStateEvents(() => {
          applyMaximizeIfNeeded();
        });
      }
    },

    handleMaximize() {
      if (win.isDestroyed()) return;
      shouldBeMaximized = true;
      clearAwaitingMaximizeRestore();
    },

    handleUnmaximize() {
      // Ignore spurious OS `unmaximize` events emitted before reveal, during hide/minimize,
      // during fullscreen or fullscreen transitions, or while programmatically restoring maximize.
      if (!canAcceptUserUnmaximize()) {
        return;
      }
      shouldBeMaximized = false;
    },

    handleResize() {
      // macOS AppKit flips `isZoomed` (`isMaximized()`) to `false` when the user drags a zoomed
      // window's edges smaller without emitting `unmaximize`. Sync `shouldBeMaximized` only when
      // the window is stably visible and not transitioning.
      if (!canAcceptUserUnmaximize()) {
        return;
      }
      if (!win.isMaximized()) {
        shouldBeMaximized = false;
      }
    },

    dispose() {
      clearAwaitingMaximizeRestore();
    },
  };
}
