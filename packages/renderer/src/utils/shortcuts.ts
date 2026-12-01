import type { NavViewId } from '../vite-env';

export type GlobalAppShortcutAction =
  | 'toggle-palette'
  | 'toggle-sidebar'
  | 'toggle-zoom'
  | 'toggle-changes'
  | 'toggle-files'
  | 'prev-tab'
  | 'next-tab'
  | { type: 'select-tab'; index: number }
  | { type: 'select-workspace'; index: number }
  | NavViewId;

export interface ShortcutKeyEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/**
 * Returns true while an IME composition session is active so shortcuts never hijack
 * intermediate CJK / dead-key composition events.
 */
export function isImeComposingEvent(e: {
  isComposing?: boolean;
  keyCode?: number;
  key?: string;
}): boolean {
  return Boolean(e.isComposing || e.keyCode === 229 || e.key === 'Process');
}

/**
 * Canonical single-source-of-truth resolver for global application keyboard shortcuts.
 * Shared by both `App.tsx` (global `keydown` handler) and `TerminalView.tsx`
 * (`xterm.attachCustomKeyEventHandler`) so focused terminals delegate global shortcuts
 * cleanly without leaking control bytes (e.g. `Ctrl+3` -> `0x1B`) into the PTY.
 */
export function resolveGlobalAppShortcut(
  e: ShortcutKeyEventLike,
): GlobalAppShortcutAction | null {
  if (isImeComposingEvent(e)) return null;

  const mod = e.metaKey || e.ctrlKey;
  const lower = e.key.toLowerCase();

  // Alt/Option+1..9 -> switch workspace; Alt/Option+[ / ] -> previous / next top tab.
  // Match physical key codes first so macOS Option chords (whose `e.key` is e.g. '™', '“', '‘')
  // resolve cleanly instead of leaking UTF-8 characters into the PTY, while keeping `e.key`
  // fallback for synthetic events without `code` and preserving AltGr (`ctrlKey && altKey`).
  if (e.altKey && !mod && !e.shiftKey) {
    if (e.code) {
      if (e.code.length === 6 && e.code.startsWith('Digit')) {
        const digit = e.code.charCodeAt(5) - 48;
        if (digit >= 1 && digit <= 9) {
          return { type: 'select-workspace', index: digit - 1 };
        }
      }
      if (e.code === 'BracketLeft') return 'prev-tab';
      if (e.code === 'BracketRight') return 'next-tab';
    }
    if (e.key >= '1' && e.key <= '9') {
      return { type: 'select-workspace', index: Number(e.key) - 1 };
    }
    if (e.key === '[') return 'prev-tab';
    if (e.key === ']') return 'next-tab';
    return null;
  }

  // Cmd/Ctrl+Shift+B/Z/D/E -> sidebar, zoom or exit compare, Changes, Files
  if (mod && e.shiftKey && !e.altKey) {
    if (lower === 'b') return 'toggle-sidebar';
    if (lower === 'z') return 'toggle-zoom';
    if (lower === 'd') return 'toggle-changes';
    if (lower === 'e') return 'toggle-files';
    return null;
  }

  if (!mod || e.altKey || e.shiftKey) return null;
  if (lower === 'k') return 'toggle-palette';
  if (e.key === ',') return 'settings';
  if (e.key >= '1' && e.key <= '9') {
    return { type: 'select-tab', index: Number(e.key) - 1 };
  }
  return null;
}
