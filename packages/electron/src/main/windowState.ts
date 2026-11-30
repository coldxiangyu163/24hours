import type { Rectangle } from 'electron';
import type { WindowBoundsState } from './config.js';

interface WindowStatePersistenceContext {
  revealed: boolean;
  isVisible: boolean;
  isMinimized: boolean;
  isFullScreen: boolean;
  isFullScreenTransitioning: boolean;
}

export function shouldPersistWindowState(ctx: WindowStatePersistenceContext): boolean {
  return ctx.revealed && ctx.isVisible && !ctx.isMinimized &&
    !ctx.isFullScreen && !ctx.isFullScreenTransitioning;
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
