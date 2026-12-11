import {
  CUSTOMIZABLE_SHORTCUT_IDS,
  formatShortcutBinding,
  getEffectiveShortcutBinding,
  isAllowedShortcutCode,
  normalizeShortcutOverrides,
  type CustomizableShortcutId,
  type ShortcutBinding,
  type ShortcutOverrides,
} from '@24hours/shared';
import type { NavViewId } from '../vite-env';
import { detectRendererPlatform, type RendererPlatform } from './platform';

export type GlobalAppShortcutAction =
  | 'toggle-palette'
  | 'toggle-board'
  | 'toggle-sidebar'
  | 'toggle-zoom'
  | 'toggle-changes'
  | 'toggle-files'
  | 'open-commits'
  | 'jump-next-attention'
  | 'new-task'
  | 'new-patrol'
  | 'new-workspace'
  | 'ui-font-increase'
  | 'ui-font-decrease'
  | 'ui-font-reset'
  | 'prev-tab'
  | 'next-tab'
  | { type: 'select-tab'; index: number }
  | { type: 'select-workspace'; index: number }
  | NavViewId
  // 巡检是设置里的页签，不是视图：这个动作打开设置里的巡检
  | 'patrols';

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
  getModifierState?: (keyArg: string) => boolean;
}

export const SHORTCUT_OVERRIDES_STORAGE_KEY = '24hours:shortcutOverrides';

let shortcutRecordingActive = false;

export function setShortcutRecordingActive(active: boolean): void {
  shortcutRecordingActive = active;
}

export function isShortcutRecordingActive(): boolean {
  return shortcutRecordingActive;
}

const CUSTOMIZABLE_ID_TO_ACTION: Readonly<Record<CustomizableShortcutId, GlobalAppShortcutAction>> =
  {
    command_palette: 'toggle-palette',
    jump_next_attention: 'jump-next-attention',
    live_panes: 'panes',
    kanban_board: 'toggle-board',
    patrols_view: 'patrols',
    settings: 'settings',
    toggle_sidebar: 'toggle-sidebar',
    new_task: 'new-task',
    new_patrol: 'new-patrol',
    new_workspace: 'new-workspace',
    toggle_changes_drawer: 'toggle-changes',
    toggle_files_drawer: 'toggle-files',
    open_commits_drawer: 'open-commits',
    toggle_pane_zoom: 'toggle-zoom',
    ui_font_increase: 'ui-font-increase',
    ui_font_decrease: 'ui-font-decrease',
    ui_font_reset: 'ui-font-reset',
  };

const EDITABLE_GUARDED_CUSTOMIZABLE_IDS: ReadonlySet<CustomizableShortcutId> = new Set([
  'jump_next_attention',
  'live_panes',
  'kanban_board',
  'patrols_view',
  'new_task',
  'new_patrol',
  'new_workspace',
  'open_commits_drawer',
  'toggle_pane_zoom',
]);

const MODIFIER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'Control',
  'Shift',
  'Alt',
  'Meta',
  'AltGraph',
]);

const KEY_TO_CANONICAL_CODE: Readonly<Record<string, string>> = {
  '=': 'Equal',
  '+': 'Equal',
  '-': 'Minus',
  _: 'Minus',
  ',': 'Comma',
  '<': 'Comma',
  '.': 'Period',
  '>': 'Period',
  '/': 'Slash',
  '?': 'Slash',
  ';': 'Semicolon',
  ':': 'Semicolon',
  "'": 'Quote',
  '"': 'Quote',
  '[': 'BracketLeft',
  '{': 'BracketLeft',
  ']': 'BracketRight',
  '}': 'BracketRight',
  '\\': 'Backslash',
  '|': 'Backslash',
  '`': 'Backquote',
  '~': 'Backquote',
};

function keyToCanonicalCode(key: string): string | null {
  if (!key) return null;
  if (key.length === 1) {
    const upper = key.toUpperCase();
    if (upper >= 'A' && upper <= 'Z') return `Key${upper}`;
    if (key >= '0' && key <= '9') return `Digit${key}`;
    return KEY_TO_CANONICAL_CODE[key] ?? null;
  }
  if (/^F(?:[1-9]|10)$/.test(key)) {
    return key;
  }
  return null;
}

export function resolveEventCanonicalCode(e: Pick<ShortcutKeyEventLike, 'key' | 'code'>): string | null {
  if (typeof e.code === 'string' && e.code.length > 0) {
    return isAllowedShortcutCode(e.code) ? e.code : null;
  }
  return keyToCanonicalCode(e.key);
}

/**
 * Loads validated custom shortcut overrides from `localStorage`.
 */
export function loadShortcutOverrides(): ShortcutOverrides {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(SHORTCUT_OVERRIDES_STORAGE_KEY);
    if (!raw) return {};
    return normalizeShortcutOverrides(JSON.parse(raw));
  } catch {
    return {};
  }
}

/**
 * Persists validated custom shortcut overrides to `localStorage` (clears key when empty).
 */
export function saveShortcutOverrides(overrides: ShortcutOverrides): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const cleaned = normalizeShortcutOverrides(overrides);
    if (Object.keys(cleaned).length === 0) {
      window.localStorage.removeItem(SHORTCUT_OVERRIDES_STORAGE_KEY);
    } else {
      window.localStorage.setItem(SHORTCUT_OVERRIDES_STORAGE_KEY, JSON.stringify(cleaned));
    }
  } catch {
    // ignore storage quota errors
  }
}

export type ArrowDirection = 'up' | 'down' | 'left' | 'right';

const ARROW_KEYS: Readonly<Record<ArrowDirection, { glyph: string; key: string }>> = {
  up: { glyph: '↑', key: 'ArrowUp' },
  down: { glyph: '↓', key: 'ArrowDown' },
  left: { glyph: '←', key: 'ArrowLeft' },
  right: { glyph: '→', key: 'ArrowRight' },
};

/**
 * Alt 加方向键（侧栏里上移、下移工作区这类固定快捷键）的显示文案和给读屏的写法。
 * 修饰键的写法和可自定义的快捷键一致（formatShortcutBinding）：macOS 是 ⌥↑，Linux、Windows 是 Alt+↑；
 * ariaKeyShortcuts 写到 aria-keyshortcuts 上，是 Alt+ArrowUp。
 */
export function formatAltArrowShortcut(
  direction: ArrowDirection,
  platform: RendererPlatform = detectRendererPlatform(),
): { label: string; ariaKeyShortcuts: string } {
  const { glyph, key } = ARROW_KEYS[direction];
  return {
    label: formatShortcutBinding({ code: glyph, mod: false, alt: true }, platform),
    ariaKeyShortcuts: `Alt+${key}`,
  };
}

/**
 * 主修饰键加一个键的显示文案，和可自定义的快捷键写法一致（formatShortcutBinding）：
 * macOS 是 ⌘V、⌘↵，Linux、Windows 是 Ctrl+V、Ctrl+↵。key 是按键码（KeyV）或直接给符号（↵）。
 */
export function formatModShortcut(key: string, platform: RendererPlatform = detectRendererPlatform()): string {
  return formatShortcutBinding({ code: key, mod: true }, platform);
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

export type RecordedShortcutEvent =
  | { kind: 'ignore' }
  | { kind: 'cancel' }
  | { kind: 'clear' }
  | { kind: 'ctrl-on-mac' }
  | { kind: 'unsupported-key' }
  | { kind: 'binding'; binding: ShortcutBinding };

/**
 * Interprets a raw `keydown` event captured during shortcut recording in Settings → Shortcuts.
 */
export function parseRecordedShortcutEvent(
  e: ShortcutKeyEventLike,
  isMac: boolean = isMacShortcutPlatform(),
): RecordedShortcutEvent {
  if (
    isImeComposingEvent(e) ||
    MODIFIER_ONLY_KEYS.has(e.key) ||
    (typeof e.getModifierState === 'function' && e.getModifierState('AltGraph'))
  ) {
    return { kind: 'ignore' };
  }

  const noMods = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
  if (noMods && e.key === 'Escape') {
    return { kind: 'cancel' };
  }
  if (noMods && (e.key === 'Backspace' || e.key === 'Delete')) {
    return { kind: 'clear' };
  }
  if (isMac && e.ctrlKey) {
    return { kind: 'ctrl-on-mac' };
  }

  const code = resolveEventCanonicalCode(e);
  if (!code) {
    return { kind: 'unsupported-key' };
  }

  const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey || e.metaKey;
  const binding: ShortcutBinding = {
    code,
    mod,
    ...(e.shiftKey ? { shift: true } : {}),
    ...(e.altKey ? { alt: true } : {}),
  };
  return { kind: 'binding', binding };
}

/**
 * Matches a keyboard event against a canonical `ShortcutBinding` on the given platform.
 */
export function matchesShortcutBinding(
  e: ShortcutKeyEventLike,
  binding: ShortcutBinding,
  isMac: boolean = isMacShortcutPlatform(),
): boolean {
  if (isImeComposingEvent(e)) return false;
  if (typeof e.getModifierState === 'function' && e.getModifierState('AltGraph')) {
    return false;
  }
  const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey || e.metaKey;
  if (mod !== binding.mod) return false;
  if (Boolean(binding.shift) !== e.shiftKey) return false;
  if (Boolean(binding.alt) !== e.altKey) return false;
  return resolveEventCanonicalCode(e) === binding.code;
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
  overrides?: ShortcutOverrides,
): GlobalAppShortcutAction | null {
  if (isImeComposingEvent(e)) return null;

  const editableTarget =
    isEditableInputTarget(e.target) ||
    (typeof window !== 'undefined' &&
      e.target === window &&
      typeof document !== 'undefined' &&
      isEditableInputTarget(document.activeElement));

  // Fixed Alt/Option+1..9 -> switch workspace; Alt/Option+[ / ] -> previous / next top tab.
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

  // Customizable global app shortcuts (single source of truth from @24hours/shared + user overrides)
  for (const id of CUSTOMIZABLE_SHORTCUT_IDS) {
    const binding = getEffectiveShortcutBinding(id, overrides);
    if (!binding) continue;
    if (matchesShortcutBinding(e, binding, isMac)) {
      if (editableTarget && EDITABLE_GUARDED_CUSTOMIZABLE_IDS.has(id)) {
        return null;
      }
      return CUSTOMIZABLE_ID_TO_ACTION[id];
    }
  }

  // Fixed Cmd/Ctrl+1..9 -> select top bar tab in order
  const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey || e.metaKey;
  if (!mod || e.altKey || e.shiftKey) return null;
  if (e.code && e.code.length === 6 && e.code.startsWith('Digit')) {
    const digit = e.code.charCodeAt(5) - 48;
    if (digit >= 1 && digit <= 9) {
      return { type: 'select-tab', index: digit - 1 };
    }
  }
  if (e.key >= '1' && e.key <= '9') {
    return { type: 'select-tab', index: Number(e.key) - 1 };
  }
  return null;
}
