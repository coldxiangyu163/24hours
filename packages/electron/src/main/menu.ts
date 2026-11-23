import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';
import { APP_NAME, APP_VERSION } from '@24hours/shared';
import { IPC_CHANNELS, type NavigateView } from '../shared/ipc.js';

export interface AppMenuCallbacks {
  ensureMainWindow: () => BrowserWindow;
  onNavigate?: (view: NavigateView) => void;
}

function withFocusedWebContents(action: (wc: WebContents) => void): void {
  const win = BrowserWindow.getFocusedWindow();
  if (win && !win.isDestroyed()) {
    action(win.webContents);
  }
}

export function showAboutAndShortcutsDialog(parent?: BrowserWindow): void {
  const detail = [
    `${APP_NAME} v${APP_VERSION} — Cross-platform multi-agent persistent pane workbench`,
    '',
    'Keyboard Shortcuts:',
    '  Cmd/Ctrl + K         Command Palette (quick jump, tasks, panes)',
    '  Cmd/Ctrl + 1         Live Panes',
    '  Cmd/Ctrl + 2         Kanban Board',
    '  Cmd/Ctrl + 3         24h Patrols',
    '  Cmd/Ctrl + 4         Runtimes & Settings',
    '  Cmd/Ctrl + ,         Settings',
    '  Cmd/Ctrl + Q         Quit 24hours (confirms when agent panes are active)',
    '',
    '24/7 Background & Terminal Notes:',
    '  • Closing the window minimizes to system tray to keep agents running.',
    '  • On Linux/Windows, Ctrl+C sends SIGINT to the focused terminal pane;',
    '    use Ctrl+Shift+C / Ctrl+Shift+V (Cmd+C / Cmd+V on macOS) for clipboard.',
  ].join('\n');

  const options: Electron.MessageBoxOptions = {
    type: 'info',
    buttons: ['OK'],
    title: `About ${APP_NAME}`,
    message: `${APP_NAME} v${APP_VERSION}`,
    detail,
  };
  if (parent && !parent.isDestroyed()) {
    void dialog.showMessageBox(parent, options);
  } else {
    void dialog.showMessageBox(options);
  }
}

export function buildApplicationMenuTemplate(
  callbacks: AppMenuCallbacks,
  platform: NodeJS.Platform = process.platform,
): MenuItemConstructorOptions[] {
  const isMac = platform === 'darwin';

  const navigate = (view: NavigateView) => {
    const win = callbacks.ensureMainWindow();
    if (!win.isDestroyed()) {
      if (!win.isVisible()) win.show();
      if (win.isMinimized()) win.restore();
      win.focus();
      win.webContents.send(IPC_CHANNELS.NAVIGATE_EVENT, view);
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
                accelerator: 'Command+,',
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
                accelerator: 'Ctrl+,',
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
      label: 'Navigate',
      submenu: [
        {
          label: 'Live Panes',
          accelerator: 'CmdOrCtrl+1',
          click: () => navigate('panes'),
        },
        {
          label: 'Kanban Board',
          accelerator: 'CmdOrCtrl+2',
          click: () => navigate('board'),
        },
        {
          label: '24h Patrols',
          accelerator: 'CmdOrCtrl+3',
          click: () => navigate('patrols'),
        },
        {
          label: 'Runtimes & Settings',
          accelerator: 'CmdOrCtrl+4',
          click: () => navigate('settings'),
        },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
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
            showAboutAndShortcutsDialog(parent);
          },
        },
      ],
    },
  ];
}

export function buildApplicationMenu(callbacks: AppMenuCallbacks): Menu {
  return Menu.buildFromTemplate(buildApplicationMenuTemplate(callbacks));
}
