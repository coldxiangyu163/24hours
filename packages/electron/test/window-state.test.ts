import { describe, expect, it } from 'vitest';
import { shouldPersistWindowState, toWindowBoundsState } from '../src/main/windowState.js';

describe('shouldPersistWindowState', () => {
  const ready = {
    revealed: true,
    isVisible: true,
    isMinimized: false,
    isFullScreen: false,
    isFullScreenTransitioning: false,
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
