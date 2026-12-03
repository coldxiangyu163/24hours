import { APP_NAME, APP_VERSION } from './constants.js';

export type ShortcutPlatform = 'darwin' | 'linux' | 'win32';
export type ShortcutRuntimeEnv = 'electron' | 'browser';
export type ShortcutLocale = 'en' | 'zh-CN';
export type ShortcutSectionId = 'navigation' | 'terminal' | 'desktop';

export type ShortcutActionId =
  | 'command_palette'
  | 'kanban_board'
  | 'jump_next_attention'
  | 'switch_top_tab'
  | 'prev_next_tab'
  | 'switch_workspace'
  | 'toggle_sidebar'
  | 'settings'
  | 'toggle_pane_zoom'
  | 'toggle_changes_drawer'
  | 'toggle_files_drawer'
  | 'search_scrollback'
  | 'terminal_font_size'
  | 'copy_paste'
  | 'send_sigint'
  | 'quit_app'
  | 'toggle_fullscreen'
  | 'toggle_devtools';

export interface ShortcutItemDefinition {
  id: ShortcutActionId;
  section: ShortcutSectionId;
  keys: string[];
  desktopOnly?: boolean;
}

export interface ShortcutSectionDefinition {
  id: ShortcutSectionId;
  items: ShortcutItemDefinition[];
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

/**
 * Single source of truth for keyboard shortcut sections and platform-adapted key bindings,
 * shared by both the Electron native Help dialog and the in-app ShortcutsAboutModal.
 */
export function getSharedShortcutDefinitions(options: {
  platform: ShortcutPlatform;
  runtime: ShortcutRuntimeEnv;
}): ShortcutSectionDefinition[] {
  const isMac = options.platform === 'darwin';
  const mod = isMac ? '⌘' : 'Ctrl+';

  const sections: ShortcutSectionDefinition[] = [
    {
      id: 'navigation',
      items: [
        { id: 'command_palette', section: 'navigation', keys: [`${mod}K`] },
        { id: 'kanban_board', section: 'navigation', keys: [isMac ? '⇧⌘K' : 'Ctrl+Shift+K'] },
        { id: 'jump_next_attention', section: 'navigation', keys: [isMac ? '⇧⌘A' : 'Ctrl+Shift+A'] },
        { id: 'switch_top_tab', section: 'navigation', keys: [`${mod}1–9`] },
        { id: 'prev_next_tab', section: 'navigation', keys: ['Alt+[', 'Alt+]'] },
        { id: 'switch_workspace', section: 'navigation', keys: ['Alt+1–9'] },
        { id: 'toggle_sidebar', section: 'navigation', keys: [isMac ? '⇧⌘B' : 'Ctrl+Shift+B'] },
        { id: 'settings', section: 'navigation', keys: [`${mod},`] },
      ],
    },
    {
      id: 'terminal',
      items: [
        { id: 'toggle_pane_zoom', section: 'terminal', keys: [isMac ? '⇧⌘Z' : 'Ctrl+Shift+Z'] },
        { id: 'toggle_changes_drawer', section: 'terminal', keys: [isMac ? '⇧⌘D' : 'Ctrl+Shift+D'] },
        { id: 'toggle_files_drawer', section: 'terminal', keys: [isMac ? '⇧⌘E' : 'Ctrl+Shift+E'] },
        { id: 'search_scrollback', section: 'terminal', keys: [`${mod}F`] },
        { id: 'terminal_font_size', section: 'terminal', keys: [`${mod}=`, `${mod}-`, `${mod}0`] },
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
    kanban_board: 'Kanban Board',
    jump_next_attention: 'Jump to next attention item',
    switch_top_tab: 'Switch top bar tab in order (terminal tabs + Kanban)',
    prev_next_tab: 'Previous / Next tab',
    switch_workspace: 'Switch workspace',
    toggle_sidebar: 'Toggle sidebar rail',
    settings: 'Runtimes & Config',
    toggle_pane_zoom: 'Zoom pane / Exit compare',
    toggle_changes_drawer: 'Toggle Changes / Diff drawer',
    toggle_files_drawer: 'Toggle Files drawer',
    search_scrollback: 'Search scrollback',
    terminal_font_size: 'Terminal font size',
    copy_paste: 'Copy / Paste',
    send_sigint: 'Send SIGINT to focused pane',
    quit_app: 'Quit (confirms if agent panes are active)',
    toggle_fullscreen: 'Toggle Fullscreen',
    toggle_devtools: 'Toggle DevTools',
  },
  'zh-CN': {
    command_palette: '命令面板',
    kanban_board: '任务看板',
    jump_next_attention: '跳转到下一个最需介入项',
    switch_top_tab: '按顶栏顺序切换标签页（终端标签与看板）',
    prev_next_tab: '上一个 / 下一个标签页',
    switch_workspace: '切换工作区',
    toggle_sidebar: '展开 / 收起侧边栏',
    settings: '设置与环境',
    toggle_pane_zoom: '独享当前窗格 / 退出对照',
    toggle_changes_drawer: '展开 / 收起变更伴读栏',
    toggle_files_drawer: '展开 / 收起文件伴读栏',
    search_scrollback: '搜索终端历史',
    terminal_font_size: '调整终端字号',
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
