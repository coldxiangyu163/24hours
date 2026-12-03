import type { NavViewId } from '../vite-env';
import { detectRendererPlatform } from './platform';

export type GlobalAppShortcutAction =
  | 'toggle-palette'
  | 'toggle-board'
  | 'toggle-sidebar'
  | 'toggle-zoom'
  | 'toggle-changes'
  | 'toggle-files'
  | 'jump-next-attention'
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
  target?: EventTarget | null;
}

/**
 * Returns true on macOS where app shortcuts strictly use Cmd (`metaKey && !ctrlKey`)
 * so `Ctrl+*` chords stay completely available to terminal PTYs.
 */
export function isMacShortcutPlatform(): boolean {
  return detectRendererPlatform() === 'darwin';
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
 * Returns true when the event target is a user-editable form control (`input`, `textarea`,
 * `select`, or `[contenteditable]`), explicitly excluding xterm.js's hidden helper textarea
 * so terminal-focused shortcuts continue to delegate cleanly.
 */
export function isEditableInputTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as Partial<HTMLElement>;
  if (el.classList?.contains('xterm-helper-textarea')) return false;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true) return true;
  if (typeof el.getAttribute === 'function') {
    const ce = el.getAttribute('contenteditable');
    if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
  }
  if (typeof el.closest === 'function') {
    const editable = el.closest(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
    );
    if (editable && !editable.classList.contains('xterm-helper-textarea')) return true;
  }
  return false;
}

/**
 * Canonical single-source-of-truth resolver for global application keyboard shortcuts.
 * Shared by both `App.tsx` (global `keydown` handler) and `TerminalView.tsx`
 * (`xterm.attachCustomKeyEventHandler`) so focused terminals delegate global shortcuts
 * cleanly without leaking control bytes into the PTY.
 *
 * On macOS (`isMac = true`), primary modifier shortcuts strictly require Cmd (`metaKey && !ctrlKey`),
 * returning all `Ctrl+*` chords to the terminal PTY. On Linux/Windows, `Ctrl+*` and `Meta+*`
 * remain supported to preserve muscle memory.
 */
export function resolveGlobalAppShortcut(
  e: ShortcutKeyEventLike,
  isMac: boolean = isMacShortcutPlatform(),
): GlobalAppShortcutAction | null {
  if (isImeComposingEvent(e)) return null;

  const editableTarget =
    isEditableInputTarget(e.target) ||
    (typeof window !== 'undefined' &&
      e.target === window &&
      typeof document !== 'undefined' &&
      isEditableInputTarget(document.activeElement));
  const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey || e.metaKey;
  const lower = e.key.toLowerCase();

  // Alt/Option+1..9 -> switch workspace; Alt/Option+[ / ] -> previous / next top tab.
  // Match physical key codes first so macOS Option chords (whose `e.key` is e.g. '™', '“', '‘')
  // resolve cleanly instead of leaking UTF-8 characters into the PTY, while keeping `e.key`
  // fallback for synthetic events without `code` and preserving AltGr (`ctrlKey && altKey`).
  // Never hijack Alt+Digit / Alt+[/] while typing in standard text inputs / textareas / contenteditable.
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    if (editableTarget) return null;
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

  // Cmd/Ctrl+Shift+B/K/Z/D/E/A -> sidebar, Kanban board, zoom/compare, Changes, Files, Jump next attention
  if (mod && e.shiftKey && !e.altKey) {
    if (lower === 'b') return 'toggle-sidebar';
    if (lower === 'k') return editableTarget ? null : 'toggle-board';
    if (lower === 'z') return editableTarget ? null : 'toggle-zoom';
    if (lower === 'd') return 'toggle-changes';
    if (lower === 'e') return 'toggle-files';
    if (lower === 'a') return editableTarget ? null : 'jump-next-attention';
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
