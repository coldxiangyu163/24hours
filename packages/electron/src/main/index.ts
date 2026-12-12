import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  Notification,
  powerMonitor,
  shell,
} from 'electron';
import electronUpdater from 'electron-updater';
import {
  APP_NAME,
  APP_VERSION,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  type DesktopUpdatePolicy,
} from '@24hours/shared';
import {
  IPC_CHANNELS,
  type AppInfo,
  type AttachmentThumbnailResult,
  type DaemonTargetConfig,
  type DesktopLocale,
  type DesktopPreferences,
  type MachineStateChangeEvent,
  type NavigateView,
  type NotificationTarget,
  type OpenAttachmentOptions,
  type OpenAttachmentResult,
  type PickAttachmentsOptions,
  type PickDirectoryOptions,
  type SaveMachineInput,
  type WindowThemeMode,
} from '../shared/ipc.js';
import {
  getLocalAttachmentThumbnail,
  inspectLocalPaths,
  openLocalAttachmentPath,
  readClipboardAttachments,
  readLocalAttachmentBytes,
} from './attachments.js';
import { BackgroundAlertWatcher } from './backgroundAlerts.js';
import { applyLaunchAtLoginSetting, hasHiddenLaunchArg, migrateLinuxAppImageLaunchers, shouldStartHidden } from './autoLaunch.js';
import {
  DEFAULT_DESKTOP_CONFIG,
  applyDesktopPreferencesPatch,
  getDesktopConfigPath,
  loadDesktopConfig,
  resolveVisibleWindowBounds,
  saveDesktopConfig,
  type DesktopConfig,
} from './config.js';
import { RendererCrashRecovery } from './crashRecovery.js';
import { DaemonBridge } from './daemonBridge.js';
import { isHeadlessSession, shouldSkipQuitConfirmation } from './headless.js';
import { MachineController } from './machineController.js';
import {
  buildApplicationMenu,
  getQuitDialogStrings,
  resolveDesktopShortcutAction,
  shouldUseNativeApplicationMenu,
} from './menu.js';
import { createQuitController } from './quit.js';
import { listSystemFonts } from './systemFonts.js';
import { DesktopUpdater, detectDesktopUpdateCapability, listLocalWorkingPanes } from './updater.js';
import {
  TRAY_SUSPEND_GRACE_MS,
  applyMacDockIcon,
  createAppTray,
  loadAppIconImage,
  normalizeDesktopLocale,
  shouldHideToTrayOnClose,
  shouldQuitOnAllWindowsClosed,
  shouldSuspendWindowInTray,
  type AppTrayHandle,
} from './tray.js';
import {
  DEFAULT_WINDOW_BACKGROUND_COLORS,
  applyWindowTheme,
  getWindowTitleBarOptions,
  notifyWindowFullScreenChange,
} from './windowAppearance.js';
import {
  createWindowMaximizeRestorer,
  presentWindow,
  shouldPersistWindowState,
  toWindowBoundsState,
  type WindowInitialShowMode,
  type WindowMaximizeRestorer,
} from './windowState.js';

// Note: electron-vite injects `__dirname` in ESM main bundles; never redeclare `const __dirname`.
const mainDir = dirname(fileURLToPath(import.meta.url));
const headlessSession = isHeadlessSession({ commandLine: app.commandLine });

if (process.platform === 'win32') {
  app.setAppUserModelId('app.24hours.desktop');
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
let mainWindowPresenter: WindowMaximizeRestorer | null = null;
let appTray: AppTrayHandle | null = null;
let desktopConfig: DesktopConfig = structuredClone(DEFAULT_DESKTOP_CONFIG);
let daemonBridge: DaemonBridge | null = null;
let machineController: MachineController | null = null;
let desktopUpdater: DesktopUpdater | null = null;
let powerResumeBound = false;
let isAppInitialized = false;
let pendingSecondInstanceFocus = false;
let flushMainWindowState: (() => boolean) | null = null;
let traySuspendTimer: ReturnType<typeof setTimeout> | null = null;
let isWindowSuspendedInTray = false;
let isRecoveringMainWindow = false;
let backgroundAlertWatcher: BackgroundAlertWatcher | null = null;
let currentWindowTheme: WindowThemeMode = 'dark';
let currentWindowBackgroundColor = DEFAULT_WINDOW_BACKGROUND_COLORS.dark;
const rendererCrashRecovery = new RendererCrashRecovery();
const crashedWindows = new WeakSet<BrowserWindow>();

const quitController = createQuitController({
  shouldSkipConfirmation: () => shouldSkipQuitConfirmation({ commandLine: app.commandLine }),
  getActivePaneCount: async () => daemonBridge?.getActivePaneCount(1200) ?? 0,
  confirmQuit,
  shutdown: performShutdown,
  quit: () => app.quit(),
  exit: () => app.exit(0),
});

function createDesktopUpdater(): DesktopUpdater {
  const appImagePath = process.env.APPIMAGE;
  return new DesktopUpdater({
    currentVersion: app.getVersion() || APP_VERSION,
    capability: detectDesktopUpdateCapability({
      isPackaged: app.isPackaged,
      platform: process.platform,
      resourcesPath: process.resourcesPath,
      executablePath: process.execPath,
      env: process.env,
    }),
    preferences: desktopConfig,
    savePreferences: (preferences) => {
      const next = { ...desktopConfig, ...preferences };
      saveDesktopConfig(next, undefined, { throwOnError: true });
      desktopConfig = next;
    },
    // The package exposes a lazy getter; only auto-capable builds access it.
    getNativeUpdater: async () => electronUpdater.autoUpdater,
    onAppImageFilenameUpdated: (newPath) => {
      if (appImagePath) migrateLinuxAppImageLaunchers(appImagePath, newPath);
    },
    listWorkingPanes: () => {
      const info = daemonBridge?.getInfo();
      if (info && info.mode !== 'remote' && info.url) {
        return listLocalWorkingPanes({ url: info.url, authToken: info.authToken });
      }
      const local = desktopConfig.machines.find((machine) => machine.kind === 'local');
      const host = local?.host || desktopConfig.daemon.host || DEFAULT_DAEMON_HOST;
      const port = local?.port ?? desktopConfig.daemon.port ?? DEFAULT_DAEMON_PORT;
      const probeHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
      const urlHost = probeHost.includes(':') && !probeHost.startsWith('[') ? `[${probeHost}]` : probeHost;
      return listLocalWorkingPanes({
        url: `http://${urlHost}:${port}`,
        authToken: local?.authToken ?? (desktopConfig.daemon.mode === 'local' ? desktopConfig.daemon.authToken : undefined),
      });
    },
    install: async (quitAndInstall) => {
      if (quitController.isQuitting) throw new Error('The application is already shutting down.');
      try {
        await quitController.requestQuit({
          force: true,
          onQuit: () => {
            // AppImage may launch the new executable immediately, before app.quit().
            app.releaseSingleInstanceLock();
            quitAndInstall();
          },
        });
      } catch (error) {
        const title = getActiveLocale() === 'zh-CN' ? '更新安装失败' : 'Update installation failed';
        dialog.showErrorBox(title, error instanceof Error ? error.message : String(error));
        app.quit();
        throw error;
      }
    },
    onStateChange: (state) => {
      if (isWebContentsAlive(mainWindow)) {
        try {
          mainWindow.webContents.send(IPC_CHANNELS.UPDATE_STATE_CHANGE_EVENT, state);
        } catch {
          // The renderer may be closing or suspended in the tray.
        }
      }
    },
  });
}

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

const MAX_ACTIVE_NOTIFICATIONS = 32;
const ACTIVE_NOTIFICATION_TTL_MS = 5 * 60 * 1000;
const activeNotifications = new Map<Notification, ReturnType<typeof setTimeout>>();
let cachedNotificationIcon: Electron.NativeImage | null = null;

function isWebContentsAlive(win: BrowserWindow | null | undefined): win is BrowserWindow {
  if (!win || win.isDestroyed() || !win.webContents) return false;
  return typeof win.webContents.isDestroyed === 'function' ? !win.webContents.isDestroyed() : true;
}

function sendNavigateToRenderer(view: NavigateView): void {
  const win = mainWindow;
  if (!isWebContentsAlive(win)) return;
  try {
    if (typeof win.webContents.isLoading === 'function' && win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', () => {
        if (isWebContentsAlive(win)) {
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

function showDesktopNotification(
  title: string,
  body: string,
  target?: NotificationTarget,
): void {
  if (headlessSession || !Notification.isSupported()) {
    return;
  }
  if (!cachedNotificationIcon) {
    cachedNotificationIcon = loadAppIconImage(mainDir);
  }
  const icon = cachedNotificationIcon;
  const notification = new Notification({
    title: String(title || APP_NAME),
    body: String(body || ''),
    ...(icon.isEmpty() ? {} : { icon }),
  });

  const releaseNotification = () => {
    const ttlTimer = activeNotifications.get(notification);
    if (ttlTimer !== undefined) {
      clearTimeout(ttlTimer);
      activeNotifications.delete(notification);
    }
  };

  while (activeNotifications.size >= MAX_ACTIVE_NOTIFICATIONS) {
    const oldest = activeNotifications.entries().next().value;
    if (!oldest) break;
    clearTimeout(oldest[1]);
    activeNotifications.delete(oldest[0]);
  }
  const ttlTimer = setTimeout(releaseNotification, ACTIVE_NOTIFICATION_TTL_MS);
  ttlTimer.unref?.();
  activeNotifications.set(notification, ttlTimer);

  const bindOnce = (event: 'close' | 'failed') => {
    if (typeof notification.once === 'function') {
      notification.once(event as never, releaseNotification);
    } else if (typeof notification.on === 'function') {
      notification.on(event as never, releaseNotification);
    }
  };
  bindOnce('close');
  bindOnce('failed');
  notification.on('click', () => {
    releaseNotification();
    const win = showMainWindow();
    if (target && isWebContentsAlive(win)) {
      try {
        if (typeof win.webContents.isLoading === 'function' && win.webContents.isLoading()) {
          win.webContents.once('did-finish-load', () => {
            if (isWebContentsAlive(win)) {
              try {
                win.webContents.send(IPC_CHANNELS.NOTIFICATION_CLICK_EVENT, target);
              } catch {
                // ignore transient teardown errors
              }
            }
          });
        } else {
          win.webContents.send(IPC_CHANNELS.NOTIFICATION_CLICK_EVENT, target);
        }
      } catch {
        // ignore transient teardown errors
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

function broadcastMachineStateChange(event: MachineStateChangeEvent): void {
  if (isWindowSuspendedInTray) {
    if (event.daemonInfo.connected && event.daemonInfo.url) {
      startBackgroundAlertWatcher();
    } else if (!event.daemonInfo.url) {
      stopBackgroundAlertWatcher();
    }
  }
  const windows =
    typeof BrowserWindow.getAllWindows === 'function'
      ? BrowserWindow.getAllWindows()
      : mainWindow
        ? [mainWindow]
        : [];
  for (const win of windows) {
    if (!win || win.isDestroyed()) continue;
    try {
      win.webContents.send(IPC_CHANNELS.MACHINES_STATE_CHANGE_EVENT, event);
    } catch {
      // Ignore transient renderer teardown errors
    }
  }
}

function getElectronPowerMonitor(): typeof powerMonitor | null {
  try {
    return powerMonitor ?? null;
  } catch {
    return null;
  }
}

const handlePowerResume = (): void => {
  void machineController?.handleSystemResume().catch(() => {});
};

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

function syncWindowMaximizedToConfig(
  presenter: WindowMaximizeRestorer | null = mainWindowPresenter,
): void {
  if (!presenter) return;
  const targetMaximized = presenter.shouldRestoreMaximized();
  if (Boolean(desktopConfig.window.isMaximized) !== targetMaximized) {
    desktopConfig = {
      ...desktopConfig,
      window: { ...desktopConfig.window, isMaximized: targetMaximized },
    };
    saveDesktopConfig(desktopConfig);
  }
}

function scheduleTrayWindowSuspend(win: BrowserWindow): void {
  cancelTrayWindowSuspend();
  const hasTray = Boolean(appTray && !appTray.isDestroyed());
  const canSuspend = shouldSuspendWindowInTray({
    minimizeToTrayOnClose: desktopConfig.minimizeToTrayOnClose,
    suspendWindowInTray: desktopConfig.suspendWindowInTray,
    isQuitting: quitController.isQuitting,
    hasTray,
    isWindowVisible: !win.isDestroyed() && win.isVisible(),
    isDevToolsOpened: isWebContentsAlive(win) && win.webContents.isDevToolsOpened(),
  });
  if (!canSuspend) return;

  traySuspendTimer = setTimeout(() => {
    traySuspendTimer = null;
    if (mainWindow !== win || !isWebContentsAlive(win)) return;
    const stillCanSuspend = shouldSuspendWindowInTray({
      minimizeToTrayOnClose: desktopConfig.minimizeToTrayOnClose,
      suspendWindowInTray: desktopConfig.suspendWindowInTray,
      isQuitting: quitController.isQuitting,
      hasTray: Boolean(appTray && !appTray.isDestroyed()),
      isWindowVisible: win.isVisible(),
      isDevToolsOpened: win.webContents.isDevToolsOpened(),
    });
    if (!stillCanSuspend) return;

    syncWindowMaximizedToConfig();

    isWindowSuspendedInTray = true;
    win.destroy();
    startBackgroundAlertWatcher();
  }, TRAY_SUSPEND_GRACE_MS);
}

type WindowShowMode = WindowInitialShowMode;

function isMainWindowCrashed(win: BrowserWindow): boolean {
  if (crashedWindows.has(win)) return true;
  try {
    return Boolean(typeof win.webContents?.isCrashed === 'function' && win.webContents.isCrashed());
  } catch {
    return false;
  }
}

function createMainWindow(options?: { showMode?: WindowShowMode }): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return mainWindow;
  }
  const initialShowMode: WindowShowMode = options?.showMode ?? 'show';
  cancelTrayWindowSuspend();
  isWindowSuspendedInTray = false;
  stopBackgroundAlertWatcher();
  const restored = resolveVisibleWindowBounds(desktopConfig.window);
  const windowIcon = loadAppIconImage(mainDir);
  const useNativeMenu = shouldUseNativeApplicationMenu();

  const titleBarOptions = getWindowTitleBarOptions(process.platform, {
    theme: currentWindowTheme,
    backgroundColor: currentWindowBackgroundColor,
  });

  const win = new BrowserWindow({
    x: restored.x,
    y: restored.y,
    width: restored.width,
    height: restored.height,
    minWidth: 960,
    minHeight: 640,
    title: APP_NAME,
    icon: windowIcon.isEmpty() ? undefined : windowIcon,
    backgroundColor: currentWindowBackgroundColor,
    ...titleBarOptions,
    ...(!useNativeMenu ? { autoHideMenuBar: true } : {}),
    show: false,
    webPreferences: {
      preload: join(mainDir, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = win;
  if (appTray && !appTray.isDestroyed()) {
    appTray.bindWindow(win);
  }

  let fullscreenBlocksPersistence = false;
  let saveBoundsTimer: NodeJS.Timeout | null = null;

  const cancelWindowStateSave = () => {
    if (saveBoundsTimer === null) return;
    clearTimeout(saveBoundsTimer);
    saveBoundsTimer = null;
  };

  let windowPresenter: WindowMaximizeRestorer | null = null;

  const isWindowFullScreenTransitioning = (): boolean =>
    fullscreenBlocksPersistence ||
    (!win.isDestroyed() && process.platform === 'darwin' && !win.isResizable());

  const canPersistWindowState = () => {
    if (mainWindow !== win || win.isDestroyed()) return false;
    return shouldPersistWindowState({
      revealed: windowPresenter?.isRevealed() ?? false,
      isVisible: win.isVisible(),
      isMinimized: win.isMinimized(),
      isFullScreen: win.isFullScreen(),
      // macOS reports a resizable window as non-resizable during native fullscreen transitions.
      isFullScreenTransitioning: isWindowFullScreenTransitioning(),
      isMaximizeRestoring: windowPresenter?.isRestoringMaximize() ?? false,
    });
  };

  const flushSaveWindowState = (): boolean => {
    cancelWindowStateSave();
    if (!canPersistWindowState()) return false;
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    desktopConfig = { ...desktopConfig, window: toWindowBoundsState(bounds, isMaximized) };
    saveDesktopConfig(desktopConfig);
    return true;
  };
  flushMainWindowState = flushSaveWindowState;

  const scheduleSaveWindowState = () => {
    if (!canPersistWindowState()) return;
    cancelWindowStateSave();
    saveBoundsTimer = setTimeout(flushSaveWindowState, 250);
  };

  windowPresenter = createWindowMaximizeRestorer(win, {
    initialMaximized: Boolean(restored.isMaximized),
    initialShowMode,
    isFullScreenTransitioning: isWindowFullScreenTransitioning,
    onBeforeHide: () => {
      flushSaveWindowState();
    },
    onAfterRevealOrPresent: () => {
      clearTimeout(revealTimer);
      cancelTrayWindowSuspend();
      isWindowSuspendedInTray = false;
      stopBackgroundAlertWatcher();
      scheduleSaveWindowState();
    },
    onInitialSilentHidden: () => {
      scheduleTrayWindowSuspend(win);
    },
    onMaximizeRestoreTimeout: () => {
      scheduleSaveWindowState();
    },
  });
  mainWindowPresenter = windowPresenter;

  const suspendFullscreenPersistence = () => {
    fullscreenBlocksPersistence = true;
    cancelWindowStateSave();
  };

  if (!useNativeMenu) {
    win.removeMenu();
    win.setMenuBarVisibility(false);
    win.webContents.on('before-input-event', (event, input) => {
      const action = resolveDesktopShortcutAction(input);
      if (!action) return;
      if (action === 'quit') {
        event.preventDefault();
        void quitController.requestQuit();
      } else if (action === 'toggle-fullscreen') {
        event.preventDefault();
        if (!win.isDestroyed() && win.isFullScreenable()) {
          const fullscreen = !win.isFullScreen();
          suspendFullscreenPersistence();
          win.setFullScreen(fullscreen);
        }
      } else if (action === 'toggle-devtools') {
        event.preventDefault();
        if (!win.isDestroyed()) {
          win.webContents.toggleDevTools();
        }
      }
    });
  }

  const revealWindow = () => {
    if (mainWindow !== win || win.isDestroyed()) return;
    clearTimeout(revealTimer);
    windowPresenter.revealInitial();
  };
  const revealTimer = setTimeout(revealWindow, 1500);
  win.once('ready-to-show', revealWindow);

  win.on('resize', () => {
    windowPresenter.handleResize();
    scheduleSaveWindowState();
  });
  win.on('move', scheduleSaveWindowState);
  win.on('maximize', () => {
    windowPresenter.handleMaximize();
    scheduleSaveWindowState();
  });
  win.on('unmaximize', () => {
    windowPresenter.handleUnmaximize();
    scheduleSaveWindowState();
  });
  win.on('minimize', () => {
    windowPresenter.handleMinimize();
    cancelWindowStateSave();
  });
  win.on('restore', () => {
    windowPresenter.handleRestore();
    scheduleSaveWindowState();
  });
  win.on('enter-full-screen', () => {
    suspendFullscreenPersistence();
    notifyWindowFullScreenChange(win, true);
  });
  win.on('leave-full-screen', () => {
    fullscreenBlocksPersistence = false;
    notifyWindowFullScreenChange(win, false);
    scheduleSaveWindowState();
  });
  win.on('hide', () => {
    windowPresenter.handleHide();
    cancelWindowStateSave();
    scheduleTrayWindowSuspend(win);
  });
  win.on('show', () => {
    clearTimeout(revealTimer);
    cancelTrayWindowSuspend();
    isWindowSuspendedInTray = false;
    stopBackgroundAlertWatcher();
    windowPresenter.handleShow();
    scheduleSaveWindowState();
  });
  win.on('close', (event) => {
    const hasTray = Boolean(appTray && !appTray.isDestroyed());
    if (
      shouldHideToTrayOnClose({
        minimizeToTrayOnClose: desktopConfig.minimizeToTrayOnClose,
        isQuitting: quitController.isQuitting,
        hasTray,
      })
    ) {
      event.preventDefault();
      windowPresenter.hide();
      return;
    }
    if (!quitController.isQuitting && shouldQuitOnAllWindowsClosed({
      platform: process.platform, hasTray, isQuitting: false, isWindowSuspendedInTray,
      isRecoveringWindow: isRecoveringMainWindow,
    })) {
      event.preventDefault();
      void quitController.requestQuit();
      return;
    }
    if (!flushSaveWindowState()) {
      syncWindowMaximizedToConfig(windowPresenter);
    }
  });
  win.on('closed', () => {
    clearTimeout(revealTimer);
    cancelWindowStateSave();
    windowPresenter.dispose();
    if (mainWindow === win) {
      cancelTrayWindowSuspend();
      flushMainWindowState = null;
      mainWindowPresenter = null;
      mainWindow = null;
    }
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    if (mainWindow !== win) return;
    const decision = rendererCrashRecovery.evaluate({
      reason: details.reason,
      exitCode: details.exitCode,
      isQuitting: quitController.isQuitting,
    });
    if (decision.action === 'ignore') return;
    crashedWindows.add(win);

    console.error(
      `[24hours-electron] Renderer process gone (reason=${details.reason}, exitCode=${details.exitCode})`,
    );

    if (decision.action === 'give_up') {
      console.error(
        `[24hours-electron] Renderer auto-recovery limit reached (${decision.maxAttempts} attempts within ${Math.round(decision.windowMs / 60_000)}m); stopping automatic window recreation. Background daemon and agent panes remain running.`,
      );
      const hasTray = Boolean(appTray && !appTray.isDestroyed());
      if (hasTray || process.platform === 'darwin') {
        clearTimeout(revealTimer);
        cancelWindowStateSave();
        cancelTrayWindowSuspend();
        syncWindowMaximizedToConfig(windowPresenter);
        windowPresenter.dispose();
        mainWindow = null;
        mainWindowPresenter = null;
        flushMainWindowState = null;
        isWindowSuspendedInTray = true;
        if (!win.isDestroyed()) {
          win.destroy();
        }
        startBackgroundAlertWatcher();
      }
      return;
    }

    if (win.isDestroyed()) return;
    const wasRevealed = windowPresenter.isRevealed();
    const recoveryShowMode: WindowShowMode = win.isMinimized()
      ? 'minimized'
      : (wasRevealed ? !win.isVisible() : initialShowMode === 'hidden')
        ? 'hidden'
        : !wasRevealed && initialShowMode === 'minimized'
          ? 'minimized'
          : 'show';

    console.error(
      `[24hours-electron] Automatically recreating main window (recovery ${decision.attempt}/${decision.maxAttempts}, mode=${recoveryShowMode}) to reconnect to the running daemon.`,
    );
    isRecoveringMainWindow = true;
    try {
      clearTimeout(revealTimer);
      cancelWindowStateSave();
      cancelTrayWindowSuspend();
      syncWindowMaximizedToConfig(windowPresenter);
      windowPresenter.dispose();
      mainWindow = null;
      mainWindowPresenter = null;
      flushMainWindowState = null;
      createMainWindow({ showMode: recoveryShowMode });
      if (!win.isDestroyed()) {
        win.destroy();
      }
    } finally {
      isRecoveringMainWindow = false;
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url).catch(() => {});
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
      void shell.openExternal(targetUrl).catch(() => {});
    }
  });

  if (devUrl) {
    void win.loadURL(devUrl).catch(() => {});
  } else {
    void win.loadFile(join(mainDir, '../renderer/index.html')).catch(() => {});
  }

  return win;
}

function ensureMainWindow(): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (!isMainWindowCrashed(mainWindow)) {
      return mainWindow;
    }
    const deadWin = mainWindow;
    const deadPresenter = mainWindowPresenter;
    isRecoveringMainWindow = true;
    try {
      syncWindowMaximizedToConfig(deadPresenter);
      deadPresenter?.dispose();
      mainWindow = null;
      mainWindowPresenter = null;
      flushMainWindowState = null;
      const nextWin = createMainWindow();
      if (!deadWin.isDestroyed()) {
        deadWin.destroy();
      }
      return nextWin;
    } finally {
      isRecoveringMainWindow = false;
    }
  }
  return createMainWindow();
}

function showMainWindow(): BrowserWindow {
  const win = ensureMainWindow();
  if (mainWindowPresenter && mainWindow === win) {
    mainWindowPresenter.present();
  } else {
    presentWindow(win, { shouldBeMaximized: Boolean(desktopConfig.window.isMaximized) });
  }
  return win;
}

function hideMainWindow(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (mainWindowPresenter) {
    mainWindowPresenter.hide();
  } else {
    win.hide();
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.DIALOG_PICK_DIRECTORY,
    async (_event, options?: PickDirectoryOptions): Promise<string | null> => {
      if (headlessSession) return null;
      const rawParent = BrowserWindow.getFocusedWindow() ?? mainWindow ?? undefined;
      const parent = rawParent && !rawParent.isDestroyed() ? rawParent : undefined;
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
      if (headlessSession) return [];
      const rawParent = BrowserWindow.getFocusedWindow() ?? mainWindow ?? undefined;
      const parent = rawParent && !rawParent.isDestroyed() ? rawParent : undefined;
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
    IPC_CHANNELS.ATTACHMENTS_READ_BYTES,
    async (_event, filePath: string) => {
      return readLocalAttachmentBytes(filePath);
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
      if (!machineController) {
        throw new Error('Machine controller not initialized.');
      }
      return machineController.applyLegacyDaemonTarget(target);
    },
  );

  ipcMain.handle(IPC_CHANNELS.MACHINES_LIST, async () => {
    if (!machineController) {
      throw new Error('Machine controller not initialized.');
    }
    return machineController.listMachines();
  });

  ipcMain.handle(IPC_CHANNELS.MACHINES_DISCOVER_SSH, async () => {
    if (!machineController) {
      throw new Error('Machine controller not initialized.');
    }
    return machineController.discoverSshHosts();
  });

  ipcMain.handle(IPC_CHANNELS.MACHINES_SAVE, async (_event, input: SaveMachineInput) => {
    if (!machineController) {
      throw new Error('Machine controller not initialized.');
    }
    return machineController.saveMachine(input);
  });

  ipcMain.handle(IPC_CHANNELS.MACHINES_REMOVE, async (_event, machineId: string) => {
    if (!machineController) {
      throw new Error('Machine controller not initialized.');
    }
    return machineController.removeMachine(machineId);
  });

  ipcMain.handle(IPC_CHANNELS.MACHINES_SELECT, async (_event, machineId: string) => {
    if (!machineController) {
      throw new Error('Machine controller not initialized.');
    }
    return machineController.selectMachine(machineId);
  });

  ipcMain.handle(IPC_CHANNELS.MACHINES_RECONNECT, async () => {
    if (!machineController) {
      throw new Error('Machine controller not initialized.');
    }
    return machineController.reconnectMachine();
  });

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
      launchAtLogin: desktopConfig.launchAtLogin,
      locale: desktopConfig.locale,
    }),
  );

  ipcMain.handle(
    IPC_CHANNELS.PREFS_SET,
    async (_event, patch?: Partial<DesktopPreferences>): Promise<DesktopPreferences> => {
      const result = applyDesktopPreferencesPatch(desktopConfig, patch, {
        saveConfig: (next) => {
          saveDesktopConfig(next, undefined, { throwOnError: true });
          desktopConfig = next;
          if (!desktopConfig.minimizeToTrayOnClose || !desktopConfig.suspendWindowInTray) {
            cancelTrayWindowSuspend();
          } else if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
            scheduleTrayWindowSuspend(mainWindow);
          }
          if (next.locale && appTray && !appTray.isDestroyed()) {
            appTray.setLocale(next.locale);
          }
        },
        applyLaunchAtLogin: (enabled) => {
          applyLaunchAtLoginSetting(enabled);
        },
      });
      desktopConfig = result.config;

      if (result.nextLocale && appTray && !appTray.isDestroyed()) {
        appTray.setLocale(result.nextLocale);
      }

      return {
        minimizeToTrayOnClose: desktopConfig.minimizeToTrayOnClose,
        suspendWindowInTray: desktopConfig.suspendWindowInTray,
        launchAtLogin: desktopConfig.launchAtLogin,
        locale: desktopConfig.locale,
      };
    },
  );

  ipcMain.handle(IPC_CHANNELS.UPDATE_GET_STATE, async () => desktopUpdater!.getState());
  ipcMain.handle(IPC_CHANNELS.UPDATE_CHECK, async () => desktopUpdater!.checkForUpdates());
  ipcMain.handle(IPC_CHANNELS.UPDATE_SET_POLICY, async (_event, policy: DesktopUpdatePolicy) =>
    desktopUpdater!.setPolicy(policy),
  );
  ipcMain.handle(IPC_CHANNELS.UPDATE_IGNORE, async (_event, version: string) =>
    desktopUpdater!.ignoreUpdate(version),
  );
  ipcMain.handle(IPC_CHANNELS.UPDATE_DOWNLOAD, async () => desktopUpdater!.downloadUpdate());
  ipcMain.handle(IPC_CHANNELS.UPDATE_INSTALL, async (_event, force?: boolean) =>
    desktopUpdater!.installUpdate(force === true),
  );

  ipcMain.handle(IPC_CHANNELS.FONTS_LIST, async (): Promise<string[]> => listSystemFonts());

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

  ipcMain.handle(
    IPC_CHANNELS.WINDOW_SET_THEME,
    async (event, payload?: unknown): Promise<void> => {
      const senderWin =
        typeof BrowserWindow.fromWebContents === 'function' && event?.sender
          ? BrowserWindow.fromWebContents(event.sender)
          : null;
      const targets: BrowserWindow[] = [];
      if (senderWin && !senderWin.isDestroyed()) {
        targets.push(senderWin);
      }
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow !== senderWin) {
        targets.push(mainWindow);
      }
      const applied = applyWindowTheme(payload, {
        nativeTheme,
        windows: targets,
        platform: process.platform,
      });
      if (applied) {
        currentWindowTheme = applied.theme;
        currentWindowBackgroundColor = applied.backgroundColor;
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.WINDOW_GET_FULLSCREEN, async (event): Promise<boolean> => {
    const senderWin =
      typeof BrowserWindow.fromWebContents === 'function' && event?.sender
        ? BrowserWindow.fromWebContents(event.sender)
        : null;
    const targetWin = senderWin && !senderWin.isDestroyed() ? senderWin : mainWindow;
    if (!targetWin || targetWin.isDestroyed()) return false;
    return Boolean(targetWin.isFullScreen());
  });
}

async function performShutdown(): Promise<void> {
  desktopUpdater?.dispose();
  cancelTrayWindowSuspend();
  isWindowSuspendedInTray = false;
  stopBackgroundAlertWatcher();
  for (const timer of activeNotifications.values()) {
    clearTimeout(timer);
  }
  activeNotifications.clear();
  if (powerResumeBound) {
    powerResumeBound = false;
    try {
      const monitor = getElectronPowerMonitor();
      if (typeof monitor?.removeListener === 'function') {
        monitor.removeListener('resume', handlePowerResume);
      } else if (typeof monitor?.off === 'function') {
        monitor.off('resume', handlePowerResume);
      }
    } catch {
      // Ignore powerMonitor teardown errors
    }
  }
  // Destroy all renderer windows first so WebSocket clients disconnect cleanly
  // before the embedded daemon and managed SSH tunnels shut down.
  if (!flushMainWindowState?.()) {
    syncWindowMaximizedToConfig();
  }
  mainWindowPresenter?.dispose();
  mainWindowPresenter = null;
  flushMainWindowState = null;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.destroy();
  }
  mainWindow = null;

  if (appTray && !appTray.isDestroyed()) {
    appTray.destroy();
    appTray = null;
  }
  try {
    if (machineController) {
      await machineController.dispose();
    }
  } finally {
    if (daemonBridge) {
      await daemonBridge.stop();
    }
  }
}

async function confirmQuit(activePaneCount: number | null): Promise<boolean> {
  const quitStrings = getQuitDialogStrings(getActiveLocale(), {
    activePaneCount,
    embedded: daemonBridge?.ownsLocalDaemon ?? daemonBridge?.getInfo().embedded ?? false,
  });
  const parent =
    mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()
      ? mainWindow
      : undefined;
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: [quitStrings.cancelLabel, quitStrings.quitLabel],
    defaultId: 0,
    cancelId: 0,
    title: quitStrings.title,
    message: quitStrings.message,
    detail: quitStrings.detail,
  };
  const result = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);
  return result.response === 1;
}

if (gotSingleInstanceLock) {
  app.on('second-instance', (_event, commandLine) => {
    if (hasHiddenLaunchArg(commandLine)) {
      return;
    }
    // Never create a BrowserWindow before app.whenReady() finishes daemonBridge & IPC setup
    if (!isAppInitialized) {
      pendingSecondInstanceFocus = true;
      return;
    }
    showMainWindow();
  });

  app.on('before-quit', (event) => {
    if (quitController.shutdownComplete) return;
    event.preventDefault();
    void quitController.requestQuit();
  });

  app.on('window-all-closed', () => {
    const hasTray = Boolean(appTray && !appTray.isDestroyed());
    if (
      headlessSession ||
      shouldQuitOnAllWindowsClosed({
        platform: process.platform,
        isQuitting: quitController.isQuitting,
        hasTray,
        isWindowSuspendedInTray,
        isRecoveringWindow: isRecoveringMainWindow,
      })
    ) {
      app.quit();
    }
  });

  process.once('SIGINT', quitController.requestExit);
  process.once('SIGTERM', quitController.requestExit);

  app.whenReady().then(async () => {
    desktopConfig = loadDesktopConfig();
    daemonBridge = new DaemonBridge(mainDir);
    machineController = new MachineController({
      getConfig: () => desktopConfig,
      setConfig: (next) => {
        desktopConfig = next;
      },
      saveConfig: (next) => {
        saveDesktopConfig(next, undefined, { throwOnError: true });
      },
      daemonBridge,
      onStateChange: broadcastMachineStateChange,
    });
    await machineController.initialize();
    desktopUpdater = createDesktopUpdater();

    const monitor = getElectronPowerMonitor();
    if (typeof monitor?.on === 'function') {
      monitor.on('resume', handlePowerResume);
      powerResumeBound = true;
    }

    registerIpcHandlers();

    if (shouldUseNativeApplicationMenu()) {
      const menu = buildApplicationMenu({
        ensureMainWindow,
        showMainWindow,
        getLocale: getActiveLocale,
      });
      Menu.setApplicationMenu(menu);
    } else {
      Menu.setApplicationMenu(null);
    }

    applyMacDockIcon(mainDir, { headless: headlessSession });

    appTray = createAppTray({
      mainDir,
      locale: getActiveLocale(),
      getMainWindow: () => mainWindow,
      ensureMainWindow,
      showMainWindow,
      hideMainWindow,
      onNavigate: sendNavigateToRenderer,
      onQuit: () => {
        void quitController.requestQuit();
      },
    });

    const hasTray = Boolean(appTray && !appTray.isDestroyed());
    const canStayHidden = hasTray || process.platform === 'darwin';
    const startHidden =
      !headlessSession && !pendingSecondInstanceFocus && canStayHidden && shouldStartHidden();

    if (startHidden) {
      isWindowSuspendedInTray = true;
      startBackgroundAlertWatcher();
      isAppInitialized = true;
    } else {
      ensureMainWindow();
      isAppInitialized = true;
      if (pendingSecondInstanceFocus) {
        pendingSecondInstanceFocus = false;
        showMainWindow();
      }
    }
    desktopUpdater.start();

    app.on('activate', () => {
      showMainWindow();
    });
  }).catch((err) => {
    console.error('[24hours-electron] Fatal error during startup:', err);
    app.exit(1);
  });
}
