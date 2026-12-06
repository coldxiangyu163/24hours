import { APP_NAME, APP_VERSION } from './constants.js';

export type ShortcutPlatform = 'darwin' | 'linux' | 'win32';
export type ShortcutRuntimeEnv = 'electron' | 'browser';
export type ShortcutLocale = 'en' | 'zh-CN';
export type ShortcutSectionId = 'navigation' | 'terminal' | 'desktop';
export type ShortcutSettingsGroupId = 'views' | 'create' | 'workspace' | 'fixed';

export type CustomizableShortcutId =
  | 'command_palette'
  | 'jump_next_attention'
  | 'live_panes'
  | 'kanban_board'
  | 'patrols_view'
  | 'settings'
  | 'toggle_sidebar'
  | 'new_task'
  | 'new_patrol'
  | 'new_workspace'
  | 'toggle_changes_drawer'
  | 'toggle_files_drawer'
  | 'open_commits_drawer'
  | 'toggle_pane_zoom'
  | 'ui_font_increase'
  | 'ui_font_decrease'
  | 'ui_font_reset';

export type FixedShortcutId =
  | 'switch_top_tab'
  | 'prev_next_tab'
  | 'switch_workspace'
  | 'search_scrollback'
  | 'terminal_font_size'
  | 'copy_paste'
  | 'send_sigint'
  | 'quit_app'
  | 'toggle_fullscreen'
  | 'toggle_devtools';

export type ShortcutActionId = CustomizableShortcutId | FixedShortcutId;

/**
 * Platform-neutral shortcut chord using physical `KeyboardEvent.code` so macOS Option
 * combinations (whose `event.key` can be dead keys or symbols like '≠', '–', 'º') stay
 * unambiguous and three-platform rendering derives cleanly from one source of truth.
 */
export interface ShortcutBinding {
  code: string;
  /** Primary platform modifier: Cmd on macOS; Ctrl (or Meta) on Linux/Windows. */
  mod: boolean;
  shift?: boolean;
  alt?: boolean;
}

/**
 * Per-action user overrides persisted in localStorage.
 * - Key absent: use `DEFAULT_CUSTOMIZABLE_SHORTCUTS[id]`
 * - Value `null`: explicitly unbound by the user
 * - Value `ShortcutBinding`: custom validated chord
 */
export type ShortcutOverrides = Partial<Record<CustomizableShortcutId, ShortcutBinding | null>>;

export type ShortcutValidationErrorCode =
  | 'unsupported_key'
  | 'missing_modifier'
  | 'terminal_conflict'
  | 'system_reserved'
  | 'fixed_shortcut';

export type ShortcutValidationResult =
  | { ok: true; binding: ShortcutBinding }
  | { ok: false; reason: ShortcutValidationErrorCode; conflictFixedId?: FixedShortcutId };

export interface ShortcutItemDefinition {
  id: ShortcutActionId;
  section: ShortcutSectionId;
  keys: string[];
  desktopOnly?: boolean;
  customizable?: boolean;
}

export interface ShortcutSectionDefinition {
  id: ShortcutSectionId;
  items: ShortcutItemDefinition[];
}

export const CUSTOMIZABLE_SHORTCUT_GROUPS: ReadonlyArray<{
  id: Exclude<ShortcutSettingsGroupId, 'fixed'>;
  items: readonly CustomizableShortcutId[];
}> = [
  {
    id: 'views',
    items: [
      'command_palette',
      'jump_next_attention',
      'live_panes',
      'kanban_board',
      'patrols_view',
      'settings',
      'toggle_sidebar',
    ],
  },
  {
    id: 'create',
    items: ['new_task', 'new_patrol', 'new_workspace'],
  },
  {
    id: 'workspace',
    items: [
      'toggle_changes_drawer',
      'toggle_files_drawer',
      'open_commits_drawer',
      'toggle_pane_zoom',
      'ui_font_increase',
      'ui_font_decrease',
      'ui_font_reset',
    ],
  },
];

export const CUSTOMIZABLE_SHORTCUT_IDS: readonly CustomizableShortcutId[] =
  CUSTOMIZABLE_SHORTCUT_GROUPS.flatMap((group) => group.items);

const CUSTOMIZABLE_SHORTCUT_ID_SET: ReadonlySet<string> = new Set(CUSTOMIZABLE_SHORTCUT_IDS);

export const DEFAULT_CUSTOMIZABLE_SHORTCUTS: Readonly<
  Record<CustomizableShortcutId, ShortcutBinding>
> = {
  command_palette: { code: 'KeyK', mod: true },
  jump_next_attention: { code: 'KeyA', mod: true, shift: true },
  live_panes: { code: 'KeyL', mod: true, shift: true },
  kanban_board: { code: 'KeyK', mod: true, shift: true },
  patrols_view: { code: 'KeyP', mod: true, shift: true },
  settings: { code: 'Comma', mod: true },
  toggle_sidebar: { code: 'KeyB', mod: true, shift: true },
  new_task: { code: 'KeyN', mod: true, shift: true },
  new_patrol: { code: 'KeyM', mod: true, shift: true },
  new_workspace: { code: 'KeyO', mod: true, shift: true },
  toggle_changes_drawer: { code: 'KeyD', mod: true, shift: true },
  toggle_files_drawer: { code: 'KeyE', mod: true, shift: true },
  open_commits_drawer: { code: 'KeyG', mod: true, shift: true },
  toggle_pane_zoom: { code: 'KeyZ', mod: true, shift: true },
  ui_font_increase: { code: 'Equal', mod: true, alt: true },
  ui_font_decrease: { code: 'Minus', mod: true, alt: true },
  ui_font_reset: { code: 'Digit0', mod: true, alt: true },
};

const PUNCTUATION_CODE_LABELS: Readonly<Record<string, string>> = {
  Equal: '=',
  Minus: '-',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Backquote: '`',
};

const ALLOWED_SHORTCUT_CODES: ReadonlySet<string> = new Set([
  ...Array.from({ length: 26 }, (_, i) => `Key${String.fromCharCode(65 + i)}`),
  ...Array.from({ length: 10 }, (_, i) => `Digit${i}`),
  ...Object.keys(PUNCTUATION_CODE_LABELS),
  ...Array.from({ length: 10 }, (_, i) => `F${i + 1}`),
]);

const RESERVED_SHIFT_MOD_CODES: ReadonlySet<string> = new Set([
  'KeyR', // Hard reload
  'KeyT', // Reopen closed tab
  'KeyW', // Close window
  'KeyQ', // Quit / logout
]);

export function isCustomizableShortcutId(value: string): value is CustomizableShortcutId {
  return CUSTOMIZABLE_SHORTCUT_ID_SET.has(value);
}

export function isAllowedShortcutCode(code: string): boolean {
  return ALLOWED_SHORTCUT_CODES.has(code);
}

export function resolveShortcutPlatform(
  platform?: string,
  userAgent?: string,
): ShortcutPlatform {
  const normalized = typeof platform === 'string' ? platform.trim() : '';
  if (normalized === 'darwin' || normalized === 'win32' || normalized === 'linux') {
    return normalized;
  }
  const combined = `${normalized} ${userAgent ?? ''}`;
  if (/\bWin(?:32|64|dows|CE)\b/i.test(combined)) {
    return 'win32';
  }
  if (/Mac|iPhone|iPad|iPod|Darwin/i.test(combined)) {
    return 'darwin';
  }
  return 'linux';
}

export function normalizeShortcutBinding(binding: ShortcutBinding): ShortcutBinding {
  const normalized: ShortcutBinding = {
    code: binding.code.trim(),
    mod: Boolean(binding.mod),
  };
  if (binding.shift) normalized.shift = true;
  if (binding.alt) normalized.alt = true;
  return normalized;
}

export function getShortcutBindingKey(binding: ShortcutBinding): string {
  const n = normalizeShortcutBinding(binding);
  return `${n.mod ? 'M' : ''}${n.alt ? 'A' : ''}${n.shift ? 'S' : ''}:${n.code}`;
}

export function areShortcutBindingsEqual(
  a: ShortcutBinding | null | undefined,
  b: ShortcutBinding | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.code === b.code &&
    Boolean(a.mod) === Boolean(b.mod) &&
    Boolean(a.shift) === Boolean(b.shift) &&
    Boolean(a.alt) === Boolean(b.alt)
  );
}

export function formatShortcutKeyCode(code: string): string {
  if (code.length === 4 && code.startsWith('Key')) {
    return code.slice(3).toUpperCase();
  }
  if (code.length === 6 && code.startsWith('Digit')) {
    return code.slice(5);
  }
  if (code in PUNCTUATION_CODE_LABELS) {
    return PUNCTUATION_CODE_LABELS[code]!;
  }
  return code;
}

export function formatShortcutBinding(
  binding: ShortcutBinding,
  platform: ShortcutPlatform,
): string {
  const key = formatShortcutKeyCode(binding.code);
  if (platform === 'darwin') {
    return `${binding.alt ? '⌥' : ''}${binding.shift ? '⇧' : ''}${binding.mod ? '⌘' : ''}${key}`;
  }
  const parts: string[] = [];
  if (binding.mod) parts.push('Ctrl');
  if (binding.alt) parts.push('Alt');
  if (binding.shift) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

/**
 * Validates that a recorded or loaded custom shortcut binding is safe across desktop/web
 * environments and never hijacks terminal PTY control chords or reserved OS/browser keys.
 */
export function validateShortcutBinding(
  raw: ShortcutBinding,
  platform: ShortcutPlatform = 'linux',
): ShortcutValidationResult {
  const binding = normalizeShortcutBinding(raw);
  const { code, mod, shift = false, alt = false } = binding;

  if (!ALLOWED_SHORTCUT_CODES.has(code)) {
    return { ok: false, reason: 'unsupported_key' };
  }

  // Without the primary Mod key (Ctrl / Cmd), reject bare keys, Shift+key, and Alt+key
  // (Alt+1..9 and Alt+[/] are fixed navigation chords; Alt+letter are terminal Meta chords).
  if (!mod) {
    if (alt && !shift) {
      if (code.startsWith('Digit') && code !== 'Digit0') {
        return { ok: false, reason: 'fixed_shortcut', conflictFixedId: 'switch_workspace' };
      }
      if (code === 'BracketLeft' || code === 'BracketRight') {
        return { ok: false, reason: 'fixed_shortcut', conflictFixedId: 'prev_next_tab' };
      }
    }
    return { ok: false, reason: 'missing_modifier' };
  }

  // Primary Mod without Shift or Alt
  if (!shift && !alt) {
    if (code.startsWith('Digit') && code !== 'Digit0') {
      return { ok: false, reason: 'fixed_shortcut', conflictFixedId: 'switch_top_tab' };
    }
    if (code === 'Equal' || code === 'Minus' || code === 'Digit0') {
      return { ok: false, reason: 'fixed_shortcut', conflictFixedId: 'terminal_font_size' };
    }
    if (code === 'KeyF') {
      return { ok: false, reason: 'fixed_shortcut', conflictFixedId: 'search_scrollback' };
    }
    if (code === 'KeyQ') {
      return { ok: false, reason: 'fixed_shortcut', conflictFixedId: 'quit_app' };
    }
    if (code === 'BracketLeft' || code === 'Backslash' || code === 'BracketRight') {
      return { ok: false, reason: 'terminal_conflict' };
    }
    // Protect single Ctrl+letter PTY control keys (and macOS OS/clipboard single Cmd+letter keys),
    // keeping only Mod+K (the existing Command Palette binding) permitted.
    if (code.length === 4 && code.startsWith('Key') && code !== 'KeyK') {
      if (platform === 'darwin' && (code === 'KeyC' || code === 'KeyV')) {
        return { ok: false, reason: 'fixed_shortcut', conflictFixedId: 'copy_paste' };
      }
      return { ok: false, reason: 'terminal_conflict' };
    }
  }

  // Shift + Mod (no Alt)
  if (shift && !alt) {
    if (code === 'KeyC' || code === 'KeyV') {
      return { ok: false, reason: 'fixed_shortcut', conflictFixedId: 'copy_paste' };
    }
    if (code === 'KeyI') {
      return { ok: false, reason: 'fixed_shortcut', conflictFixedId: 'toggle_devtools' };
    }
    if (code === 'Equal' || code === 'Minus') {
      return { ok: false, reason: 'fixed_shortcut', conflictFixedId: 'terminal_font_size' };
    }
    if (RESERVED_SHIFT_MOD_CODES.has(code)) {
      return { ok: false, reason: 'system_reserved' };
    }
  }

  // Alt + Mod (no Shift)
  if (alt && !shift && code === 'KeyI') {
    return { ok: false, reason: 'fixed_shortcut', conflictFixedId: 'toggle_devtools' };
  }

  return { ok: true, binding };
}

export function getEffectiveShortcutBinding(
  id: CustomizableShortcutId,
  overrides?: ShortcutOverrides,
): ShortcutBinding | null {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, id)) {
    const custom = overrides[id];
    return custom === null ? null : custom ?? DEFAULT_CUSTOMIZABLE_SHORTCUTS[id];
  }
  return DEFAULT_CUSTOMIZABLE_SHORTCUTS[id];
}

export function getEffectiveShortcutLabel(
  id: CustomizableShortcutId,
  platform: ShortcutPlatform,
  overrides?: ShortcutOverrides,
): string | undefined {
  const binding = getEffectiveShortcutBinding(id, overrides);
  return binding ? formatShortcutBinding(binding, platform) : undefined;
}

export function isShortcutCustomized(
  id: CustomizableShortcutId,
  overrides?: ShortcutOverrides,
): boolean {
  if (!overrides || !Object.prototype.hasOwnProperty.call(overrides, id)) {
    return false;
  }
  return !areShortcutBindingsEqual(overrides[id], DEFAULT_CUSTOMIZABLE_SHORTCUTS[id]);
}

export function countCustomizedShortcuts(overrides?: ShortcutOverrides): number {
  if (!overrides) return 0;
  let count = 0;
  for (const id of CUSTOMIZABLE_SHORTCUT_IDS) {
    if (isShortcutCustomized(id, overrides)) count += 1;
  }
  return count;
}

export function findShortcutConflict(
  targetId: CustomizableShortcutId,
  candidate: ShortcutBinding,
  overrides?: ShortcutOverrides,
): CustomizableShortcutId | null {
  for (const id of CUSTOMIZABLE_SHORTCUT_IDS) {
    if (id === targetId) continue;
    const effective = getEffectiveShortcutBinding(id, overrides);
    if (effective && areShortcutBindingsEqual(effective, candidate)) {
      return id;
    }
  }
  return null;
}

/**
 * Sanitizes persisted override JSON so corrupted, invalid, unsafe, redundant, or duplicate
 * bindings are dropped cleanly without ever risking PTY control-key hijacking.
 */
export function normalizeShortcutOverrides(raw: unknown): ShortcutOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const input = raw as Record<string, unknown>;
  const cleaned: ShortcutOverrides = {};

  for (const id of CUSTOMIZABLE_SHORTCUT_IDS) {
    if (!Object.prototype.hasOwnProperty.call(input, id)) continue;
    const val = input[id];
    if (val === null) {
      cleaned[id] = null;
      continue;
    }
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const candidate = val as Partial<ShortcutBinding>;
    if (typeof candidate.code !== 'string' || typeof candidate.mod !== 'boolean') continue;
    const validated = validateShortcutBinding(
      {
        code: candidate.code,
        mod: candidate.mod,
        shift: Boolean(candidate.shift),
        alt: Boolean(candidate.alt),
      },
      'linux',
    );
    if (!validated.ok) continue;
    if (!areShortcutBindingsEqual(validated.binding, DEFAULT_CUSTOMIZABLE_SHORTCUTS[id])) {
      cleaned[id] = validated.binding;
    }
  }

  // Enforce uniqueness across effective bindings: defaults win first, then custom overrides in order.
  const seenKeys = new Set<string>();
  for (const id of CUSTOMIZABLE_SHORTCUT_IDS) {
    if (Object.prototype.hasOwnProperty.call(cleaned, id)) continue;
    seenKeys.add(getShortcutBindingKey(DEFAULT_CUSTOMIZABLE_SHORTCUTS[id]));
  }
  for (const id of CUSTOMIZABLE_SHORTCUT_IDS) {
    if (!Object.prototype.hasOwnProperty.call(cleaned, id)) continue;
    const custom = cleaned[id];
    if (custom === null || custom === undefined) continue;
    const key = getShortcutBindingKey(custom);
    if (seenKeys.has(key)) {
      delete cleaned[id];
    } else {
      seenKeys.add(key);
    }
  }

  return cleaned;
}

export function getFixedShortcutItems(options: {
  platform: ShortcutPlatform;
  runtime: ShortcutRuntimeEnv;
}): ShortcutItemDefinition[] {
  const isMac = options.platform === 'darwin';
  const mod = isMac ? '⌘' : 'Ctrl+';

  const items: ShortcutItemDefinition[] = [
    { id: 'switch_top_tab', section: 'navigation', keys: [`${mod}1–9`] },
    { id: 'prev_next_tab', section: 'navigation', keys: ['Alt+[', 'Alt+]'] },
    { id: 'switch_workspace', section: 'navigation', keys: ['Alt+1–9'] },
    { id: 'search_scrollback', section: 'terminal', keys: [`${mod}F`] },
    { id: 'terminal_font_size', section: 'terminal', keys: [`${mod}=`, `${mod}-`, `${mod}0`] },
    {
      id: 'copy_paste',
      section: 'terminal',
      keys: isMac ? ['⌘C', '⌘V'] : ['Ctrl+Shift+C', 'Ctrl+Shift+V'],
    },
    { id: 'send_sigint', section: 'terminal', keys: ['Ctrl+C'] },
  ];

  if (options.runtime === 'electron') {
    items.push(
      { id: 'quit_app', section: 'desktop', keys: [`${mod}Q`], desktopOnly: true },
      {
        id: 'toggle_fullscreen',
        section: 'desktop',
        keys: [isMac ? '⌃⌘F' : 'F11'],
        desktopOnly: true,
      },
      {
        id: 'toggle_devtools',
        section: 'desktop',
        keys: isMac ? ['⌥⌘I'] : ['F12', 'Ctrl+Shift+I'],
        desktopOnly: true,
      },
    );
  }

  return items;
}

/**
 * Single source of truth for keyboard shortcut sections and platform-adapted key bindings,
 * shared by the Electron native Help dialog, in-app ShortcutsAboutModal, and Settings → Shortcuts.
 */
export function getSharedShortcutDefinitions(options: {
  platform: ShortcutPlatform;
  runtime: ShortcutRuntimeEnv;
  overrides?: ShortcutOverrides;
}): ShortcutSectionDefinition[] {
  const isMac = options.platform === 'darwin';
  const mod = isMac ? '⌘' : 'Ctrl+';
  const customizableKeys = (id: CustomizableShortcutId): string[] => {
    const label = getEffectiveShortcutLabel(id, options.platform, options.overrides);
    return label ? [label] : [];
  };

  const sections: ShortcutSectionDefinition[] = [
    {
      id: 'navigation',
      items: [
        { id: 'command_palette', section: 'navigation', keys: customizableKeys('command_palette'), customizable: true },
        { id: 'jump_next_attention', section: 'navigation', keys: customizableKeys('jump_next_attention'), customizable: true },
        { id: 'live_panes', section: 'navigation', keys: customizableKeys('live_panes'), customizable: true },
        { id: 'kanban_board', section: 'navigation', keys: customizableKeys('kanban_board'), customizable: true },
        { id: 'patrols_view', section: 'navigation', keys: customizableKeys('patrols_view'), customizable: true },
        { id: 'new_task', section: 'navigation', keys: customizableKeys('new_task'), customizable: true },
        { id: 'new_patrol', section: 'navigation', keys: customizableKeys('new_patrol'), customizable: true },
        { id: 'new_workspace', section: 'navigation', keys: customizableKeys('new_workspace'), customizable: true },
        { id: 'switch_top_tab', section: 'navigation', keys: [`${mod}1–9`] },
        { id: 'prev_next_tab', section: 'navigation', keys: ['Alt+[', 'Alt+]'] },
        { id: 'switch_workspace', section: 'navigation', keys: ['Alt+1–9'] },
        { id: 'toggle_sidebar', section: 'navigation', keys: customizableKeys('toggle_sidebar'), customizable: true },
        { id: 'settings', section: 'navigation', keys: customizableKeys('settings'), customizable: true },
      ],
    },
    {
      id: 'terminal',
      items: [
        { id: 'toggle_pane_zoom', section: 'terminal', keys: customizableKeys('toggle_pane_zoom'), customizable: true },
        { id: 'toggle_changes_drawer', section: 'terminal', keys: customizableKeys('toggle_changes_drawer'), customizable: true },
        { id: 'toggle_files_drawer', section: 'terminal', keys: customizableKeys('toggle_files_drawer'), customizable: true },
        { id: 'open_commits_drawer', section: 'terminal', keys: customizableKeys('open_commits_drawer'), customizable: true },
        { id: 'search_scrollback', section: 'terminal', keys: [`${mod}F`] },
        { id: 'terminal_font_size', section: 'terminal', keys: [`${mod}=`, `${mod}-`, `${mod}0`] },
        { id: 'ui_font_increase', section: 'terminal', keys: customizableKeys('ui_font_increase'), customizable: true },
        { id: 'ui_font_decrease', section: 'terminal', keys: customizableKeys('ui_font_decrease'), customizable: true },
        { id: 'ui_font_reset', section: 'terminal', keys: customizableKeys('ui_font_reset'), customizable: true },
        {
          id: 'copy_paste',
          section: 'terminal',
          keys: isMac ? ['⌘C', '⌘V'] : ['Ctrl+Shift+C', 'Ctrl+Shift+V'],
        },
        { id: 'send_sigint', section: 'terminal', keys: ['Ctrl+C'] },
      ],
    },
  ];

  if (options.runtime === 'electron') {
    sections.push({
      id: 'desktop',
      items: [
        { id: 'quit_app', section: 'desktop', keys: [`${mod}Q`], desktopOnly: true },
        {
          id: 'toggle_fullscreen',
          section: 'desktop',
          keys: [isMac ? '⌃⌘F' : 'F11'],
          desktopOnly: true,
        },
        {
          id: 'toggle_devtools',
          section: 'desktop',
          keys: isMac ? ['⌥⌘I'] : ['F12', 'Ctrl+Shift+I'],
          desktopOnly: true,
        },
      ],
    });
  }

  return sections;
}

const SHORTCUT_SECTION_LABELS: Record<ShortcutLocale, Record<ShortcutSectionId, string>> = {
  en: {
    navigation: 'Navigation',
    terminal: 'Terminal Panes',
    desktop: 'Desktop Window',
  },
  'zh-CN': {
    navigation: '全局导航',
    terminal: '终端窗格',
    desktop: '桌面窗口',
  },
};

const SHORTCUT_ACTION_LABELS: Record<ShortcutLocale, Record<ShortcutActionId, string>> = {
  en: {
    command_palette: 'Command Palette',
    jump_next_attention: 'Jump to next attention item',
    live_panes: 'Live Panes',
    kanban_board: 'Kanban Board',
    patrols_view: '24h Patrols',
    settings: 'Runtimes & Config',
    toggle_sidebar: 'Toggle sidebar rail',
    new_task: 'New Task',
    new_patrol: 'New Patrol',
    new_workspace: 'New Workspace',
    switch_top_tab: 'Switch top bar tab in order (terminal tabs + Kanban)',
    prev_next_tab: 'Previous / Next tab',
    switch_workspace: 'Switch workspace',
    toggle_pane_zoom: 'Zoom pane / Exit compare',
    toggle_changes_drawer: 'Toggle Changes / Diff drawer',
    toggle_files_drawer: 'Toggle Files drawer',
    open_commits_drawer: 'Open Git Commits',
    search_scrollback: 'Search scrollback',
    terminal_font_size: 'Terminal font size',
    ui_font_increase: 'Increase interface font size',
    ui_font_decrease: 'Decrease interface font size',
    ui_font_reset: 'Reset interface font size',
    copy_paste: 'Copy / Paste',
    send_sigint: 'Send SIGINT to focused pane',
    quit_app: 'Quit (confirms if agent panes are active)',
    toggle_fullscreen: 'Toggle Fullscreen',
    toggle_devtools: 'Toggle DevTools',
  },
  'zh-CN': {
    command_palette: '命令面板',
    jump_next_attention: '跳转到下一个最需介入项',
    live_panes: '实时终端',
    kanban_board: '任务看板',
    patrols_view: '24h 巡检',
    settings: '设置与环境',
    toggle_sidebar: '展开 / 收起侧边栏',
    new_task: '新建任务',
    new_patrol: '新建巡检',
    new_workspace: '新建工作区',
    switch_top_tab: '按顶栏顺序切换标签页（终端标签与看板）',
    prev_next_tab: '上一个 / 下一个标签页',
    switch_workspace: '切换工作区',
    toggle_pane_zoom: '独享当前窗格 / 退出对照',
    toggle_changes_drawer: '展开 / 收起变更伴读栏',
    toggle_files_drawer: '展开 / 收起文件伴读栏',
    open_commits_drawer: '查看提交记录',
    search_scrollback: '搜索终端历史',
    terminal_font_size: '调整终端字号',
    ui_font_increase: '放大界面字号',
    ui_font_decrease: '缩小界面字号',
    ui_font_reset: '重置界面字号',
    copy_paste: '复制 / 粘贴',
    send_sigint: '向当前终端发送 SIGINT',
    quit_app: '退出应用（有活跃终端时弹出确认）',
    toggle_fullscreen: '切换全屏',
    toggle_devtools: '切换开发者工具',
  },
};

export function getShortcutSectionTitle(
  section: ShortcutSectionId,
  locale: ShortcutLocale = 'en',
): string {
  return SHORTCUT_SECTION_LABELS[locale][section];
}

export function getShortcutActionLabel(
  action: ShortcutActionId,
  locale: ShortcutLocale = 'en',
): string {
  return SHORTCUT_ACTION_LABELS[locale][action];
}

/**
 * Explains how Cmd/Ctrl+1–9 maps to top bar tabs in order when a workspace is open
 * (e.g. 2 terminal tabs + 1 Kanban tab -> 1..2 terminals, 3 Kanban), instead of 4 fixed pages.
 */
export function formatTopBarNumberShortcutHint(options: {
  platform: ShortcutPlatform;
  locale?: ShortcutLocale;
  topBarTabs?: readonly string[];
}): string {
  const locale = options.locale ?? 'en';
  const mod = options.platform === 'darwin' ? '⌘' : 'Ctrl+';
  const tabs = (options.topBarTabs ?? [])
    .map((label) => label.trim())
    .filter(Boolean)
    .slice(0, 9);

  if (tabs.length > 0) {
    const mapped = tabs.map((label, idx) => `${mod}${idx + 1} ${label}`).join(' · ');
    return locale === 'zh-CN'
      ? `当前顶栏顺序：${mapped}`
      : `Current top bar order: ${mapped}`;
  }

  return locale === 'zh-CN'
    ? `有工作区时按顶栏顺序切换（例如 2 个终端标签 + 1 个看板：${mod}1–2 切换终端，${mod}3 切换看板）；无工作区时 ${mod}1–4 依次切换主视图。`
    : `With a workspace open, follows the top bar order (e.g. 2 terminal tabs + 1 Kanban: ${mod}1–2 terminals, ${mod}3 Kanban). Without an open workspace, ${mod}1–4 switch main views.`;
}

export interface NativeShortcutsDialogCopy {
  title: string;
  message: string;
  detail: string;
  okLabel: string;
}

/**
 * Formats the native Electron About & Keyboard Shortcuts dialog directly from the shared
 * shortcut definitions so native Help and in-app ShortcutsAboutModal never drift.
 */
export function formatNativeShortcutsDialog(options: {
  platform: ShortcutPlatform;
  locale?: ShortcutLocale;
  appVersion?: string;
  topBarTabs?: readonly string[];
}): NativeShortcutsDialogCopy {
  const locale = options.locale ?? 'en';
  const version = options.appVersion || APP_VERSION;
  const isMac = options.platform === 'darwin';
  const sections = getSharedShortcutDefinitions({
    platform: options.platform,
    runtime: 'electron',
  });
  const topTabHint = formatTopBarNumberShortcutHint({
    platform: options.platform,
    locale,
    topBarTabs: options.topBarTabs,
  });

  const lines: string[] = [
    locale === 'zh-CN'
      ? `${APP_NAME} v${version} — 跨平台多 Agent 持久终端工作台`
      : `${APP_NAME} v${version} — Cross-platform multi-agent persistent pane workbench`,
    '',
  ];

  for (const section of sections) {
    lines.push(`${getShortcutSectionTitle(section.id, locale)}:`);
    for (const item of section.items) {
      const keysText = item.keys.join(' / ');
      const paddedKeys = keysText.padEnd(20, ' ');
      const label = getShortcutActionLabel(item.id, locale);
      lines.push(`  ${paddedKeys} ${label}`);
      if (item.id === 'switch_top_tab') {
        lines.push(`    ↳ ${topTabHint}`);
      }
    }
    lines.push('');
  }

  if (locale === 'zh-CN') {
    lines.push('后台与终端说明:');
    lines.push('  • 关闭窗口将最小化到系统托盘，保持 Agent 24/7 持续运行。');
    lines.push(
      isMac
        ? '  • 在 macOS 上，Ctrl+C 发送给当前终端（SIGINT），复制粘贴使用 ⌘C / ⌘V。'
        : '  • 在 Linux / Windows 上，Ctrl+C 发送给当前终端（SIGINT），复制粘贴使用 Ctrl+Shift+C / Ctrl+Shift+V。',
    );
  } else {
    lines.push('Background & Terminal Notes:');
    lines.push('  • Closing the window minimizes to system tray to keep agents running 24/7.');
    lines.push(
      isMac
        ? '  • On macOS, Ctrl+C sends SIGINT to the focused terminal pane; use ⌘C / ⌘V for clipboard.'
        : '  • On Linux/Windows, Ctrl+C sends SIGINT to the focused terminal pane; use Ctrl+Shift+C / Ctrl+Shift+V for clipboard.',
    );
  }

  return {
    title: locale === 'zh-CN' ? `关于 ${APP_NAME} 与快捷键` : `About ${APP_NAME} & Shortcuts`,
    message: `${APP_NAME} v${version}`,
    detail: lines.join('\n'),
    okLabel: locale === 'zh-CN' ? '确定' : 'OK',
  };
}
