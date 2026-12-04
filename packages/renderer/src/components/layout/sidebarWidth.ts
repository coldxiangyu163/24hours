export const SIDEBAR_WIDTH_STORAGE_KEY = '24hours:sidebarWidth';
export const MIN_SIDEBAR_WIDTH = 220;
export const DEFAULT_SIDEBAR_WIDTH = 256;
export const MAX_SIDEBAR_WIDTH = 440;
export const MAX_SIDEBAR_VIEWPORT_RATIO = 0.42;
export const SIDEBAR_KEYBOARD_STEP_PX = 16;
export const SIDEBAR_KEYBOARD_LARGE_STEP_PX = 40;

export function readSidebarViewportWidth(): number {
  if (typeof window === 'undefined') return 1440;
  return Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1440;
}

export function getMaxSidebarWidth(viewportWidth: number = readSidebarViewportWidth()): number {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const ratioMax = Math.floor(safeViewport * MAX_SIDEBAR_VIEWPORT_RATIO);
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, ratioMax));
}

export function normalizePreferredSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return DEFAULT_SIDEBAR_WIDTH;
  }
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

export function clampSidebarWidth(
  width: number,
  viewportWidth: number = readSidebarViewportWidth(),
): number {
  const maxWidth = getMaxSidebarWidth(viewportWidth);
  if (!Number.isFinite(width)) {
    return Math.min(DEFAULT_SIDEBAR_WIDTH, maxWidth);
  }
  return Math.min(maxWidth, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

export function loadPreferredSidebarWidth(): number {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
      if (raw !== null && raw.trim() !== '') {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) {
          return normalizePreferredSidebarWidth(parsed);
        }
      }
    }
  } catch {
    // ignore storage access errors
  }
  return DEFAULT_SIDEBAR_WIDTH;
}

export function loadSidebarWidth(viewportWidth: number = readSidebarViewportWidth()): number {
  return clampSidebarWidth(loadPreferredSidebarWidth(), viewportWidth);
}

export function saveSidebarWidth(
  width: number,
  viewportWidth: number = readSidebarViewportWidth(),
): number {
  const clamped = clampSidebarWidth(width, viewportWidth);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clamped));
    }
  } catch {
    // ignore storage access errors
  }
  return clamped;
}
