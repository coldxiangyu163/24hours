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
} from 'electron';
import { APP_NAME, APP_VERSION } from '@24hours/shared';
import {
  IPC_CHANNELS,
  type AppInfo,
  type AttachmentThumbnailResult,
  type DaemonTargetConfig,
  type DesktopLocale,
  type DesktopPreferences,
  type NavigateView,
  type NotificationTarget,
  type OpenAttachmentOptions,
  type OpenAttachmentResult,
  type PickAttachmentsOptions,
  type PickDirectoryOptions,
} from '../shared/ipc.js';
import {
  getLocalAttachmentThumbnail,
  inspectLocalPaths,
  openLocalAttachmentPath,
  readClipboardAttachments,
} from './attachments.js';
import { BackgroundAlertWatcher } from './backgroundAlerts.js';
import {
  DEFAULT_DESKTOP_CONFIG,
  getDesktopConfigPath,
  loadDesktopConfig,
  resolveVisibleWindowBounds,
  saveDesktopConfig,
  type DesktopConfig,
} from './config.js';
import { DaemonBridge } from './daemonBridge.js';
import {
  buildApplicationMenu,
  getQuitDialogStrings,
  resolveDesktopShortcutAction,
  shouldUseNativeApplicationMenu,
} from './menu.js';
import {
  TRAY_SUSPEND_GRACE_MS,
  createAppTray,
  loadAppIconImage,
  normalizeDesktopLocale,
  shouldHideToTrayOnClose,
  shouldQuitOnAllWindowsClosed,
  shouldSuspendWindowInTray,
  type AppTrayHandle,
} from './tray.js';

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
let appTray: AppTrayHandle | null = null;
let desktopConfig: DesktopConfig = structuredClone(DEFAULT_DESKTOP_CONFIG);
let daemonBridge: DaemonBridge | null = null;
let isQuitting = false;
let isConfirmingQuit = false;
let quitConfirmed = false;
let isShuttingDown = false;
let shutdownComplete = false;
let isAppInitialized = false;
let pendingSecondInstanceFocus = false;
let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null;
let traySuspendTimer: ReturnType<typeof setTimeout> | null = null;
let isWindowSuspendedInTray = false;
let backgroundAlertWatcher: BackgroundAlertWatcher | null = null;

function getActiveLocale(): DesktopLocale {
  if (desktopConfig.locale) {
    return desktopConfig.locale;
  }
  try {
    return normalizeDesktopLocale(app.getLocale());
  } catch {
    return 'en';
  }
}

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
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', () => {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC_CHANNELS.NAVIGATE_EVENT, view);
      }
    });
  } else {
    win.webContents.send(IPC_CHANNELS.NAVIGATE_EVENT, view);
  }
}

function showDesktopNotification(
  title: string,
  body: string,
  target?: NotificationTarget,
): void {
  if (!Notification.isSupported()) {
    return;
  }
  const icon = loadAppIconImage(mainDir);
  const notification = new Notification({
    title: String(title || APP_NAME),
    body: String(body || ''),
    ...(icon.isEmpty() ? {} : { icon }),
  });
  notification.on('click', () => {
    const win = ensureMainWindow();
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
    if (target && !win.isDestroyed()) {
      if (win.webContents.isLoading()) {
        win.webContents.once('did-finish-load', () => {
          if (!win.isDestroyed()) {
            win.webContents.send(IPC_CHANNELS.NOTIFICATION_CLICK_EVENT, target);
          }
        });
      } else {
        win.webContents.send(IPC_CHANNELS.NOTIFICATION_CLICK_EVENT, target);
      }
    }
  });
  notification.show();
}

function cancelTrayWindowSuspend(): void {
  if (traySuspendTimer !== null) {
    clearTimeout(traySuspendTimer);
    traySuspendTimer = null;
  }
}

function stopBackgroundAlertWatcher(): void {
  backgroundAlertWatcher?.stop();
}

function startBackgroundAlertWatcher(): void {
  if (!daemonBridge) return;
  const info = daemonBridge.getInfo();
  if (!info.url) return;
  if (!backgroundAlertWatcher) {
    backgroundAlertWatcher = new BackgroundAlertWatcher({
      onNotify: (title, body, target) => {
        showDesktopNotification(title, body, target);
      },
    });
  }
  backgroundAlertWatcher.start(info.url, info.authToken);
}

function scheduleTrayWindowSuspend(win: BrowserWindow): void {
  cancelTrayWindowSuspend();
  const hasTray = Boolean(appTray && !appTray.isDestroyed());
  const canSuspend = shouldSuspendWindowInTray({
    minimizeToTrayOnClose: desktopConfig.minimizeToTrayOnClose,
    suspendWindowInTray: desktopConfig.suspendWindowInTray,
    isQuitting,
    hasTray,
    isWindowVisible: !win.isDestroyed() && win.isVisible(),
    isDevToolsOpened: !win.isDestroyed() && win.webContents.isDevToolsOpened(),
  });
  if (!canSuspend) return;

  traySuspendTimer = setTimeout(() => {
    traySuspendTimer = null;
    if (mainWindow !== win || win.isDestroyed()) return;
    const stillCanSuspend = shouldSuspendWindowInTray({
      minimizeToTrayOnClose: desktopConfig.minimizeToTrayOnClose,
      suspendWindowInTray: desktopConfig.suspendWindowInTray,
      isQuitting,
      hasTray: Boolean(appTray && !appTray.isDestroyed()),
      isWindowVisible: win.isVisible(),
      isDevToolsOpened: win.webContents.isDevToolsOpened(),
    });
    if (!stillCanSuspend) return;

    flushSaveWindowState(win);
    isWindowSuspendedInTray = true;
    win.destroy();
    startBackgroundAlertWatcher();
  }, TRAY_SUSPEND_GRACE_MS);
}

function createMainWindow(): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return mainWindow;
  }
  cancelTrayWindowSuspend();
  isWindowSuspendedInTray = false;
  stopBackgroundAlertWatcher();
  const restored = resolveVisibleWindowBounds(desktopConfig.window);
  const windowIcon = loadAppIconImage(mainDir);
  const useNativeMenu = shouldUseNativeApplicationMenu();

  const win = new BrowserWindow({
    x: restored.x,
    y: restored.y,
    width: restored.width,
    height: restored.height,
    minWidth: 960,
    minHeight: 640,
    title: APP_NAME,
    icon: windowIcon.isEmpty() ? undefined : windowIcon,
    backgroundColor: '#09090b',
    ...(!useNativeMenu ? { autoHideMenuBar: true } : {}),
    show: false,
    webPreferences: {
      preload: join(mainDir, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (!useNativeMenu) {
    win.removeMenu();
    win.setMenuBarVisibility(false);
    win.webContents.on('before-input-event', (event, input) => {
      const action = resolveDesktopShortcutAction(input);
      if (!action) return;
      if (action === 'quit') {
        event.preventDefault();
        void handleQuitRequest();
      } else if (action === 'settings') {
        event.preventDefault();
        sendNavigateToRenderer('settings');
      } else if (action === 'toggle-fullscreen') {
        event.preventDefault();
        if (!win.isDestroyed()) {
          win.setFullScreen(!win.isFullScreen());
        }
      } else if (action === 'toggle-devtools') {
        event.preventDefault();
        if (!win.isDestroyed()) {
          win.webContents.toggleDevTools();
        }
      }
    });
  }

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
  win.on('hide', () => scheduleTrayWindowSuspend(win));
  win.on('show', () => {
    cancelTrayWindowSuspend();
    isWindowSuspendedInTray = false;
    stopBackgroundAlertWatcher();
  });
  win.on('close', (event) => {
    flushSaveWindowState(win);
    const hasTray = Boolean(appTray && !appTray.isDestroyed());
    if (
      shouldHideToTrayOnClose({
        minimizeToTrayOnClose: desktopConfig.minimizeToTrayOnClose,
        isQuitting,
        hasTray,
      })
    ) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => {
    cancelTrayWindowSuspend();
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
        title:
          options?.title ||
          (getActiveLocale() === 'zh-CN' ? '选择代码仓库目录' : 'Select Repository Directory'),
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

  ipcMain.handle(
    IPC_CHANNELS.ATTACHMENTS_PICK_FILES,
    async (_event, options?: PickAttachmentsOptions) => {
      const parent = BrowserWindow.getFocusedWindow() ?? mainWindow ?? undefined;
      const dialogOptions: Electron.OpenDialogOptions = {
        title:
          options?.title ||
          (getActiveLocale() === 'zh-CN' ? '选择图片或附件文件' : 'Select Images or Files'),
        defaultPath: options?.defaultPath,
        properties: ['openFile', 'multiSelections'],
      };
      const result = parent
        ? await dialog.showOpenDialog(parent, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled || result.filePaths.length === 0) {
        return [];
      }
      return inspectLocalPaths(result.filePaths, 'local');
    },
  );

  ipcMain.handle(IPC_CHANNELS.ATTACHMENTS_READ_CLIPBOARD, async () => {
    const dataDir = daemonBridge?.getInfo().dataDir || app.getPath('userData');
    return readClipboardAttachments(dataDir);
  });

  ipcMain.handle(
    IPC_CHANNELS.ATTACHMENTS_INSPECT_PATHS,
    async (_event, paths: string[]) => {
      if (!Array.isArray(paths)) return [];
      return inspectLocalPaths(paths, 'local');
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ATTACHMENTS_GET_THUMBNAIL,
    async (_event, filePath: string): Promise<AttachmentThumbnailResult> => {
      return getLocalAttachmentThumbnail(filePath);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ATTACHMENTS_OPEN_PATH,
    async (
      _event,
      filePath: string,
      options?: OpenAttachmentOptions,
    ): Promise<OpenAttachmentResult> => {
      return openLocalAttachmentPath(filePath, options);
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
    async (_event, title: string, body: string, target?: NotificationTarget): Promise<void> => {
      showDesktopNotification(title, body, target);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.PREFS_GET,
    async (): Promise<DesktopPreferences> => ({
      minimizeToTrayOnClose: desktopConfig.minimizeToTrayOnClose,
      suspendWindowInTray: desktopConfig.suspendWindowInTray,
      locale: desktopConfig.locale,
    }),
  );

  ipcMain.handle(
    IPC_CHANNELS.PREFS_SET,
    async (_event, patch?: Partial<DesktopPreferences>): Promise<DesktopPreferences> => {
      let changed = false;
      let nextLocale: DesktopLocale | undefined;

      if (patch && typeof patch.minimizeToTrayOnClose === 'boolean') {
        if (desktopConfig.minimizeToTrayOnClose !== patch.minimizeToTrayOnClose) {
          desktopConfig = {
            ...desktopConfig,
            minimizeToTrayOnClose: patch.minimizeToTrayOnClose,
          };
          changed = true;
        }
      }

      if (patch && typeof patch.suspendWindowInTray === 'boolean') {
        if (desktopConfig.suspendWindowInTray !== patch.suspendWindowInTray) {
          desktopConfig = {
            ...desktopConfig,
            suspendWindowInTray: patch.suspendWindowInTray,
          };
          changed = true;
        }
      }

      if (patch && (patch.locale === 'en' || patch.locale === 'zh-CN')) {
        nextLocale = patch.locale;
        if (desktopConfig.locale !== patch.locale) {
          desktopConfig = {
            ...desktopConfig,
            locale: patch.locale,
          };
          changed = true;
        }
      }

      if (changed) {
        saveDesktopConfig(desktopConfig);
        if (!desktopConfig.minimizeToTrayOnClose || !desktopConfig.suspendWindowInTray) {
          cancelTrayWindowSuspend();
        } else if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
          scheduleTrayWindowSuspend(mainWindow);
        }
      }

      if (nextLocale && appTray && !appTray.isDestroyed()) {
        appTray.setLocale(nextLocale);
      }

      return {
        minimizeToTrayOnClose: desktopConfig.minimizeToTrayOnClose,
        suspendWindowInTray: desktopConfig.suspendWindowInTray,
        locale: desktopConfig.locale,
      };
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
  cancelTrayWindowSuspend();
  isWindowSuspendedInTray = false;
  stopBackgroundAlertWatcher();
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

async function handleQuitRequest(options: { force?: boolean } = {}): Promise<void> {
  if (shutdownComplete || isShuttingDown) return;

  const forceQuit = Boolean(options.force || quitConfirmed);
  if (!forceQuit && daemonBridge) {
    isConfirmingQuit = true;
    try {
      const activePaneCount = await daemonBridge.getActivePaneCount(1200);
      if (activePaneCount > 0) {
        const daemonInfo = daemonBridge.getInfo();
        const quitStrings = getQuitDialogStrings(getActiveLocale(), {
          activePaneCount,
          embedded: daemonInfo.embedded,
        });
        const parent =
          mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()
            ? mainWindow
            : undefined;
        const dialogOptions: Electron.MessageBoxOptions = {
          type: 'warning',
          buttons: [quitStrings.cancelLabel, quitStrings.quitLabel],
          defaultId: 0,
          cancelId: 0,
          title: quitStrings.title,
          message: quitStrings.message,
          detail: quitStrings.detail,
        };
        const result = parent
          ? await dialog.showMessageBox(parent, dialogOptions)
          : await dialog.showMessageBox(dialogOptions);
        if (result.response !== 1) {
          return;
        }
      }
    } finally {
      isConfirmingQuit = false;
    }
  }

  quitConfirmed = true;
  isQuitting = true;
  await performShutdown();
  app.quit();
}

if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    // Never create a BrowserWindow before app.whenReady() finishes daemonBridge & IPC setup
    if (!isAppInitialized) {
      pendingSecondInstanceFocus = true;
      return;
    }
    const win = ensureMainWindow();
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.on('before-quit', (event) => {
    if (shutdownComplete) return;
    event.preventDefault();
    if (isShuttingDown || isConfirmingQuit) {
      return;
    }
    void handleQuitRequest();
  });

  app.on('window-all-closed', () => {
    const hasTray = Boolean(appTray && !appTray.isDestroyed());
    if (
      shouldQuitOnAllWindowsClosed({
        platform: process.platform,
        isQuitting,
        hasTray,
        isWindowSuspendedInTray,
      })
    ) {
      app.quit();
    }
  });

  const handleSignal = () => {
    quitConfirmed = true;
    isQuitting = true;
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

    if (shouldUseNativeApplicationMenu()) {
      const menu = buildApplicationMenu({
        ensureMainWindow,
      });
      Menu.setApplicationMenu(menu);
    } else {
      Menu.setApplicationMenu(null);
    }

    const win = ensureMainWindow();
    isAppInitialized = true;
    if (pendingSecondInstanceFocus) {
      pendingSecondInstanceFocus = false;
      if (!win.isVisible()) win.show();
      if (win.isMinimized()) win.restore();
      win.focus();
    }

    appTray = createAppTray({
      mainDir,
      locale: getActiveLocale(),
      getMainWindow: () => mainWindow,
      ensureMainWindow,
      onNavigate: sendNavigateToRenderer,
      onQuit: () => {
        void handleQuitRequest();
      },
    });

    app.on('activate', () => {
      const win = ensureMainWindow();
      if (!win.isVisible()) win.show();
      win.focus();
    });
  });
}
