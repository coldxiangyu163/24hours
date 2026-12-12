import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';
import {
  APP_NAME,
  APP_VERSION,
  formatNativeShortcutsDialog,
  resolveShortcutPlatform,
} from '@24hours/shared';
import { IPC_CHANNELS, type DesktopLocale, type NavigateView } from '../shared/ipc.js';
import { isHeadlessSession } from './headless.js';
import { normalizeDesktopLocale } from './tray.js';
import { presentWindow } from './windowState.js';

export interface QuitDialogParams {
  activePaneCount: number | null;
  embedded: boolean;
}

export interface QuitDialogStrings {
  title: string;
  message: string;
  detail: string;
  cancelLabel: string;
  quitLabel: string;
}

export function getQuitDialogStrings(
  locale: DesktopLocale,
  params: QuitDialogParams,
): QuitDialogStrings {
  const { activePaneCount, embedded } = params;
  if (activePaneCount === null) {
    return locale === 'zh-CN' ? {
      title: `退出 ${APP_NAME}？`, message: '无法确认活跃终端数量',
      detail: embedded ? '退出将停止内置服务及其所有终端。' : '关闭桌面客户端后，独立服务将继续运行。',
      cancelLabel: '取消', quitLabel: '退出',
    } : {
      title: `Quit ${APP_NAME}?`, message: 'Active pane count unavailable',
      detail: embedded ? 'Quitting will stop the embedded daemon and all its panes.' : 'The independent daemon will keep running.',
      cancelLabel: 'Cancel', quitLabel: 'Quit',
    };
  }

  if (locale === 'zh-CN') {
    return {
      title: `退出 ${APP_NAME}？`,
      message: `当前有 ${activePaneCount} 个活跃的 Agent 终端正在运行`,
      detail: embedded
        ? `退出 ${APP_NAME} 将停止内置 Daemon 并终止这 ${activePaneCount} 个活跃的 Agent 终端。`
        : `当前连接的 Daemon 上仍有 ${activePaneCount} 个活跃的 Agent 终端正在运行。确认要关闭桌面客户端吗？`,
      cancelLabel: '取消',
      quitLabel: `退出 ${APP_NAME}`,
    };
  }

  const plural = activePaneCount === 1 ? '' : 's';
  return {
    title: `Quit ${APP_NAME}?`,
    message: `${activePaneCount} active agent pane${plural} currently running`,
    detail: embedded
      ? `Quitting ${APP_NAME} will stop the embedded daemon and terminate ${activePaneCount} active agent pane${plural}.`
      : `There ${activePaneCount === 1 ? 'is' : 'are'} ${activePaneCount} active agent pane${plural} running on the connected daemon. Close the desktop app anyway?`,
    cancelLabel: 'Cancel',
    quitLabel: `Quit ${APP_NAME}`,
  };
}

export interface AppMenuCallbacks {
  ensureMainWindow: () => BrowserWindow;
  showMainWindow?: () => BrowserWindow;
  onNavigate?: (view: NavigateView) => void;
  getLocale?: () => DesktopLocale;
}

export type DesktopShortcutAction =
  | 'quit'
  | 'toggle-devtools'
  | 'toggle-fullscreen';

export interface DesktopShortcutInput {
  type: string;
  key: string;
  control: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
}

/**
 * Native OS menu bar is kept strictly on macOS (0px window chrome cost, required for Cmd Edit roles)
 * and removed completely on Linux & Windows so Alt never steals terminal focus and no OS gray strip
 * consumes vertical terminal canvas.
 */
export function shouldUseNativeApplicationMenu(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'darwin';
}

/**
 * Resolves conflict-free desktop window shortcuts on Linux & Windows when the native application
 * menu is removed. Returns `null` on macOS (native menu handles accelerators), on non-`keyDown`
 * events, and for ALL terminal / editor / renderer shortcuts (`Alt`, `Ctrl+C/Z/A/R/F`,
 * `Ctrl+Shift+C/V`, `Ctrl+=/-/0`, `Ctrl+1..9`, `Ctrl+K`, `Ctrl+,` — handled single-source by
 * renderer so user customization, unbinding, and inline recording work cleanly).
 */
export function resolveDesktopShortcutAction(
  input: DesktopShortcutInput,
  platform: NodeJS.Platform = process.platform,
): DesktopShortcutAction | null {
  if (shouldUseNativeApplicationMenu(platform)) {
    return null;
  }
  if (input.type !== 'keyDown') {
    return null;
  }

  const key = input.key;
  const lower = key.toLowerCase();

  if (input.control && !input.meta && !input.alt && !input.shift) {
    if (lower === 'q') return 'quit';
    return null;
  }

  if (!input.control && !input.meta && !input.alt && !input.shift) {
    if (key === 'F11') return 'toggle-fullscreen';
    if (key === 'F12') return 'toggle-devtools';
    return null;
  }

  if (input.control && input.shift && !input.meta && !input.alt && lower === 'i') {
    return 'toggle-devtools';
  }

  return null;
}

function withFocusedWebContents(action: (wc: WebContents) => void): void {
  const win = BrowserWindow.getFocusedWindow();
  if (win && !win.isDestroyed()) {
    action(win.webContents);
  }
}

export interface AboutAndShortcutsDialogOptions {
  platform?: NodeJS.Platform;
  locale?: DesktopLocale;
  topBarTabs?: readonly string[];
}

export function showAboutAndShortcutsDialog(
  parent?: BrowserWindow,
  dialogOptions: AboutAndShortcutsDialogOptions = {},
): void {
  if (isHeadlessSession({ commandLine: app.commandLine })) return;

  const platform = resolveShortcutPlatform(dialogOptions.platform ?? process.platform);
  const locale =
    dialogOptions.locale ??
    (() => {
      try {
        return normalizeDesktopLocale(app.getLocale());
      } catch {
        return 'en' as const;
      }
    })();

  const copy = formatNativeShortcutsDialog({
    platform,
    locale,
    appVersion: APP_VERSION,
    topBarTabs: dialogOptions.topBarTabs,
  });

  const options: Electron.MessageBoxOptions = {
    type: 'info',
    buttons: [copy.okLabel],
    title: copy.title,
    message: copy.message,
    detail: copy.detail,
  };
  if (parent && !parent.isDestroyed()) {
    void dialog.showMessageBox(parent, options).catch(() => {});
  } else {
    void dialog.showMessageBox(options).catch(() => {});
  }
}

export function buildApplicationMenuTemplate(
  callbacks: AppMenuCallbacks,
  platform: NodeJS.Platform = process.platform,
): MenuItemConstructorOptions[] {
  const isMac = platform === 'darwin';

  const navigate = (view: NavigateView) => {
    const win = callbacks.showMainWindow ? callbacks.showMainWindow() : callbacks.ensureMainWindow();
    if (!callbacks.showMainWindow) {
      presentWindow(win);
    }
    const isWebContentsReady = () =>
      !win.isDestroyed() &&
      Boolean(win.webContents) &&
      (typeof win.webContents.isDestroyed !== 'function' || !win.webContents.isDestroyed());
    if (isWebContentsReady()) {
      try {
        if (typeof win.webContents.isLoading === 'function' && win.webContents.isLoading()) {
          win.webContents.once('did-finish-load', () => {
            if (isWebContentsReady()) {
              try {
                win.webContents.send(IPC_CHANNELS.NAVIGATE_EVENT, view);
              } catch {
                // ignore transient teardown errors
              }
            }
          });
        } else {
          win.webContents.send(IPC_CHANNELS.NAVIGATE_EVENT, view);
        }
      } catch {
        // ignore transient teardown errors
      }
    }
    callbacks.onNavigate?.(view);
  };

  return [
    ...(isMac
      ? [
          {
            label: app.name || APP_NAME,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              {
                label: 'Settings',
                click: () => navigate('settings'),
              },
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        ...(!isMac
          ? [
              {
                label: 'Settings',
                click: () => navigate('settings'),
              },
              { type: 'separator' as const },
            ]
          : []),
        isMac ? { role: 'close' as const } : { role: 'quit' as const, accelerator: 'Ctrl+Q' },
      ],
    },
    {
      label: 'Edit',
      submenu: isMac
        ? [
            { role: 'undo' },
            { role: 'redo' },
            { type: 'separator' },
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { role: 'pasteAndMatchStyle' },
            { role: 'delete' },
            { role: 'selectAll' },
          ]
        : [
            // On Linux & Windows, omit standard Edit roles and single-Ctrl accelerators so
            // xterm.js always receives Ctrl+C (SIGINT), Ctrl+Z, Ctrl+A, and Ctrl+Shift+C/V
            // cleanly, while Chromium handles standard text input editing natively.
            {
              label: 'Undo',
              click: () => withFocusedWebContents((wc) => wc.undo()),
            },
            {
              label: 'Redo',
              click: () => withFocusedWebContents((wc) => wc.redo()),
            },
            { type: 'separator' },
            {
              label: 'Cut',
              click: () => withFocusedWebContents((wc) => wc.cut()),
            },
            {
              label: 'Copy',
              click: () => withFocusedWebContents((wc) => wc.copy()),
            },
            {
              label: 'Paste',
              click: () => withFocusedWebContents((wc) => wc.paste()),
            },
            {
              label: 'Delete',
              click: () => withFocusedWebContents((wc) => wc.delete()),
            },
            { type: 'separator' },
            {
              label: 'Select All',
              click: () => withFocusedWebContents((wc) => wc.selectAll()),
            },
          ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac
          ? [{ type: 'separator' as const }, { role: 'front' as const }]
          : [{ role: 'close' as const }]),
      ],
    },
    {
      role: 'help',
      submenu: [
        {
          label: 'About & Keyboard Shortcuts',
          click: () => {
            const parent = BrowserWindow.getFocusedWindow() ?? callbacks.ensureMainWindow();
            showAboutAndShortcutsDialog(parent, {
              platform,
              locale: callbacks.getLocale?.(),
            });
          },
        },
      ],
    },
  ];
}

export function buildApplicationMenu(callbacks: AppMenuCallbacks): Menu {
  return Menu.buildFromTemplate(buildApplicationMenuTemplate(callbacks));
}
