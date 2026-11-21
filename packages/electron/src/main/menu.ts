import { app, BrowserWindow, Menu, shell, type MenuItemConstructorOptions } from 'electron';
import { APP_NAME } from '@24hours/shared';
import { IPC_CHANNELS, type NavigateView } from '../shared/ipc.js';

export interface AppMenuCallbacks {
  ensureMainWindow: () => BrowserWindow;
  onNavigate?: (view: NavigateView) => void;
}

export function buildApplicationMenu(callbacks: AppMenuCallbacks): Menu {
  const isMac = process.platform === 'darwin';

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

  const template: MenuItemConstructorOptions[] = [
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
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        ...(isMac
          ? [{ role: 'pasteAndMatchStyle' as const }, { role: 'delete' as const }, { role: 'selectAll' as const }]
          : [{ role: 'delete' as const }, { type: 'separator' as const }, { role: 'selectAll' as const }]),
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
          label: '24hours Documentation',
          click: () => {
            void shell.openExternal('https://github.com/24hours-dev/24hours');
          },
        },
      ],
    },
  ];

  return Menu.buildFromTemplate(template);
}
