import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  Notification,
  shell,
  type Tray,
} from 'electron';
import { APP_NAME, APP_VERSION } from '@24hours/shared';
import {
  IPC_CHANNELS,
  type AppInfo,
  type DaemonTargetConfig,
  type NavigateView,
  type PickDirectoryOptions,
} from '../shared/ipc.js';
import {
  DEFAULT_DESKTOP_CONFIG,
  getDesktopConfigPath,
  loadDesktopConfig,
  resolveVisibleWindowBounds,
  saveDesktopConfig,
  type DesktopConfig,
} from './config.js';
import { DaemonBridge } from './daemonBridge.js';
import { buildApplicationMenu } from './menu.js';
import { createAppTray } from './tray.js';

// Note: electron-vite injects `__dirname` in ESM main bundles; never redeclare `const __dirname`.
const mainDir = dirname(fileURLToPath(import.meta.url));

if (process.platform === 'win32') {
  app.setAppUserModelId('app.24hours.desktop');
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
let appTray: Tray | null = null;
let desktopConfig: DesktopConfig = structuredClone(DEFAULT_DESKTOP_CONFIG);
let daemonBridge: DaemonBridge | null = null;
let isShuttingDown = false;
let shutdownComplete = false;
let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null;

function isSafeExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

function scheduleSaveWindowState(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  if (saveBoundsTimer) {
    clearTimeout(saveBoundsTimer);
  }
  saveBoundsTimer = setTimeout(() => {
    saveBoundsTimer = null;
    if (win.isDestroyed()) return;
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    desktopConfig = {
      ...desktopConfig,
      window: {
        x: bounds.x,
        y: bounds.y,
        width: Math.max(960, bounds.width),
        height: Math.max(640, bounds.height),
        isMaximized,
      },
    };
    saveDesktopConfig(desktopConfig);
  }, 250);
}

function flushSaveWindowState(win: BrowserWindow): void {
  if (saveBoundsTimer) {
    clearTimeout(saveBoundsTimer);
    saveBoundsTimer = null;
  }
  if (win.isDestroyed()) return;
  const isMaximized = win.isMaximized();
  const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
  desktopConfig = {
    ...desktopConfig,
    window: {
      x: bounds.x,
      y: bounds.y,
      width: Math.max(960, bounds.width),
      height: Math.max(640, bounds.height),
      isMaximized,
    },
  };
  saveDesktopConfig(desktopConfig);
}

function sendNavigateToRenderer(view: NavigateView): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC_CHANNELS.NAVIGATE_EVENT, view);
  }
}

function createMainWindow(): BrowserWindow {
  const restored = resolveVisibleWindowBounds(desktopConfig.window);

  const win = new BrowserWindow({
    x: restored.x,
    y: restored.y,
    width: restored.width,
    height: restored.height,
    minWidth: 960,
    minHeight: 640,
    title: APP_NAME,
    backgroundColor: '#0b0d12',
    show: false,
    webPreferences: {
      preload: join(mainDir, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (restored.isMaximized) {
    win.maximize();
  }

  let revealed = false;
  const revealWindow = () => {
    if (revealed || win.isDestroyed()) return;
    revealed = true;
    win.show();
  };
  win.once('ready-to-show', revealWindow);
  setTimeout(revealWindow, 1500);

  win.on('resize', () => scheduleSaveWindowState(win));
  win.on('move', () => scheduleSaveWindowState(win));
  win.on('maximize', () => scheduleSaveWindowState(win));
  win.on('unmaximize', () => scheduleSaveWindowState(win));
  win.on('close', () => flushSaveWindowState(win));
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const devUrl = process.env.ELECTRON_RENDERER_URL?.trim();
  const allowedOrigin = devUrl ? new URL(devUrl).origin : null;

  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (targetUrl.startsWith('file://')) return;
    if (allowedOrigin && targetUrl.startsWith(allowedOrigin)) return;
    if (isSafeExternalUrl(targetUrl)) {
      event.preventDefault();
      void shell.openExternal(targetUrl);
    }
  });

  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(join(mainDir, '../renderer/index.html'));
  }

  mainWindow = win;
  return win;
}

function ensureMainWindow(): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return mainWindow;
  }
  return createMainWindow();
}

function registerIpcHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.DIALOG_PICK_DIRECTORY,
    async (_event, options?: PickDirectoryOptions): Promise<string | null> => {
      const parent = BrowserWindow.getFocusedWindow() ?? mainWindow ?? undefined;
      const dialogOptions: Electron.OpenDialogOptions = {
        title: options?.title || 'Select Repository Directory',
        defaultPath: options?.defaultPath,
        properties: ['openDirectory', 'createDirectory'],
      };
      const result = parent
        ? await dialog.showOpenDialog(parent, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }
      return result.filePaths[0] ?? null;
    },
  );

  ipcMain.handle(IPC_CHANNELS.DAEMON_GET_INFO, async () => {
    if (!daemonBridge) {
      throw new Error('Daemon bridge not initialized.');
    }
    return daemonBridge.refreshInfo();
  });

  ipcMain.handle(
    IPC_CHANNELS.DAEMON_SET_TARGET,
    async (_event, target: DaemonTargetConfig) => {
      if (!daemonBridge) {
        throw new Error('Daemon bridge not initialized.');
      }
      const mode = target?.mode === 'remote' ? 'remote' : 'local';
      let normalizedUrl: string | undefined;

      if (mode === 'remote') {
        const rawUrl = target.url?.trim() ?? '';
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          throw new Error('Remote daemon URL must be a valid http:// or https:// URL.');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('Remote daemon URL must use http:// or https://.');
        }
        normalizedUrl = rawUrl.replace(/\/+$/, '');
      }

      const nextTarget: DaemonTargetConfig = {
        mode,
        url: normalizedUrl,
        authToken: target?.authToken?.trim() || undefined,
        host: target?.host?.trim() || desktopConfig.daemon.host,
        port: target?.port ?? desktopConfig.daemon.port,
      };

      desktopConfig = {
        ...desktopConfig,
        daemon: nextTarget,
      };
      saveDesktopConfig(desktopConfig);

      return daemonBridge.switchTarget(nextTarget);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.SHELL_OPEN_EXTERNAL,
    async (_event, url: string): Promise<boolean> => {
      if (typeof url !== 'string' || !isSafeExternalUrl(url)) {
        return false;
      }
      await shell.openExternal(url);
      return true;
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.NOTIFY_SHOW,
    async (_event, title: string, body: string): Promise<boolean> => {
      if (!Notification.isSupported()) {
        return false;
      }
      const notification = new Notification({
        title: String(title || APP_NAME),
        body: String(body || ''),
      });
      notification.on('click', () => {
        const win = ensureMainWindow();
        if (!win.isVisible()) win.show();
        if (win.isMinimized()) win.restore();
        win.focus();
      });
      notification.show();
      return true;
    },
  );

  ipcMain.handle(IPC_CHANNELS.APP_GET_INFO, async (): Promise<AppInfo> => ({
    name: APP_NAME,
    version: app.getVersion() || APP_VERSION,
    platform: process.platform,
    arch: process.arch,
    isPackaged: app.isPackaged,
    userDataDir: app.getPath('userData'),
    configPath: getDesktopConfigPath(),
    versions: {
      electron: process.versions.electron ?? '',
      chrome: process.versions.chrome ?? '',
      node: process.versions.node ?? '',
    },
  }));
}

async function performShutdown(): Promise<void> {
  if (shutdownComplete || isShuttingDown) return;
  isShuttingDown = true;
  try {
    // Destroy all renderer windows first so WebSocket clients disconnect cleanly
    // before the embedded daemon shuts down (avoiding ERR_CONNECTION_REFUSED logs).
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        flushSaveWindowState(win);
        win.destroy();
      }
    }
    mainWindow = null;

    if (appTray && !appTray.isDestroyed()) {
      appTray.destroy();
      appTray = null;
    }
    if (daemonBridge) {
      await daemonBridge.stop();
    }
  } finally {
    shutdownComplete = true;
    isShuttingDown = false;
  }
}

if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    const win = ensureMainWindow();
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.on('before-quit', (event) => {
    if (shutdownComplete) return;
    if (isShuttingDown) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    void performShutdown().finally(() => {
      app.quit();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  const handleSignal = () => {
    void performShutdown().finally(() => {
      app.exit(0);
    });
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  app.whenReady().then(async () => {
    desktopConfig = loadDesktopConfig();
    daemonBridge = new DaemonBridge(mainDir);
    await daemonBridge.startOrConnect(desktopConfig.daemon);

    registerIpcHandlers();

    const menu = buildApplicationMenu({
      ensureMainWindow,
    });
    Menu.setApplicationMenu(menu);

    createMainWindow();

    appTray = createAppTray({
      getMainWindow: () => mainWindow,
      ensureMainWindow,
      onNavigate: sendNavigateToRenderer,
    });

    app.on('activate', () => {
      const win = ensureMainWindow();
      if (!win.isVisible()) win.show();
      win.focus();
    });
  });
}
