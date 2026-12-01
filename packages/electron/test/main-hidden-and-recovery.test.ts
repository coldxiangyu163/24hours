import { expect, it, vi } from 'vitest';
import type * as DesktopConfig from '../src/main/config.js';
import { IPC_CHANNELS } from '../src/shared/ipc.js';

type IpcHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
type EventListener = (...args: unknown[]) => void;

const {
  appListeners,
  appQuit,
  ipcHandlers,
  createdWindows,
  createdTrays,
  daemonStart,
  daemonStop,
  bgWatcherStart,
  bgWatcherStop,
  applyLaunchAtLoginSetting,
  saveDesktopConfig,
  errorSpy,
} = vi.hoisted(() => ({
  appListeners: new Map<string, EventListener[]>(),
  appQuit: vi.fn(),
  ipcHandlers: new Map<string, IpcHandler>(),
  createdWindows: [] as Array<{
    destroyed: boolean;
    visible: boolean;
    minimized: boolean;
    crashed: boolean;
    listeners: Map<string, EventListener[]>;
    onceListeners: Map<string, EventListener[]>;
    webContentsListeners: Map<string, EventListener[]>;
    show: ReturnType<typeof vi.fn>;
    hide: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    restore: ReturnType<typeof vi.fn>;
    minimize: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }>,
  createdTrays: [] as Array<{
    listeners: Map<string, EventListener[]>;
    destroyed: boolean;
    destroy: ReturnType<typeof vi.fn>;
  }>,
  daemonStart: vi.fn(async () => {}),
  daemonStop: vi.fn(async () => {}),
  bgWatcherStart: vi.fn(),
  bgWatcherStop: vi.fn(),
  applyLaunchAtLoginSetting: vi.fn(),
  saveDesktopConfig: vi.fn(),
  errorSpy: vi.fn(),
}));

vi.mock('electron', () => {
  class MockWindow {
    static fromWebContents = vi.fn(() => null);
    static getAllWindows = vi.fn(() => createdWindows.filter((w) => !w.destroyed));

    destroyed = false;
    visible = false;
    minimized = false;
    crashed = false;
    listeners = new Map<string, EventListener[]>();
    onceListeners = new Map<string, EventListener[]>();
    webContentsListeners = new Map<string, EventListener[]>();

    webContents = {
      on: vi.fn((event: string, listener: EventListener) => {
        const list = this.webContentsListeners.get(event) ?? [];
        list.push(listener);
        this.webContentsListeners.set(event, list);
      }),
      once: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      send: vi.fn(),
      isLoading: vi.fn(() => false),
      isDevToolsOpened: vi.fn(() => false),
      isCrashed: vi.fn(() => this.crashed),
    };

    on = vi.fn((event: string, listener: EventListener) => {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    });
    once = vi.fn((event: string, listener: EventListener) => {
      const list = this.onceListeners.get(event) ?? [];
      list.push(listener);
      this.onceListeners.set(event, list);
      return this;
    });
    isDestroyed = vi.fn(() => this.destroyed);
    isVisible = vi.fn(() => this.visible);
    isMinimized = vi.fn(() => this.minimized);
    isMaximized = vi.fn(() => false);
    isResizable = vi.fn(() => true);
    isFullScreen = vi.fn(() => false);
    show = vi.fn(() => {
      this.visible = true;
      for (const listener of this.listeners.get('show') ?? []) {
        listener();
      }
    });
    hide = vi.fn(() => {
      this.visible = false;
      for (const listener of this.listeners.get('hide') ?? []) {
        listener();
      }
    });
    focus = vi.fn();
    restore = vi.fn(() => {
      this.minimized = false;
    });
    minimize = vi.fn(() => {
      this.minimized = true;
      for (const listener of this.listeners.get('minimize') ?? []) {
        listener();
      }
    });
    maximize = vi.fn();
    destroy = vi.fn(() => {
      if (this.destroyed) return;
      this.destroyed = true;
      for (const listener of this.listeners.get('closed') ?? []) {
        listener();
      }
      if (MockWindow.getAllWindows().length === 0) {
        for (const listener of appListeners.get('window-all-closed') ?? []) {
          listener();
        }
      }
    });
    setBackgroundColor = vi.fn();
    removeMenu = vi.fn();
    setMenuBarVisibility = vi.fn();
    loadFile = vi.fn(async () => {});

    constructor() {
      createdWindows.push(this);
    }
  }

  class MockTray {
    listeners = new Map<string, EventListener[]>();
    destroyed = false;
    on = vi.fn((event: string, listener: EventListener) => {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    });
    setToolTip = vi.fn();
    setContextMenu = vi.fn();
    isDestroyed = vi.fn(() => this.destroyed);
    destroy = vi.fn(() => {
      this.destroyed = true;
    });
    constructor() {
      createdTrays.push(this);
    }
  }

  const fakeImage = {
    isEmpty: () => false,
    resize: () => fakeImage,
    setTemplateImage: vi.fn(),
  };

  return {
    app: {
      isPackaged: false,
      commandLine: { getSwitchValue: () => '' },
      getLocale: () => 'en-US',
      getPath: () => '/tmp',
      getAppPath: () => '/tmp',
      on: vi.fn((event: string, listener: EventListener) => {
        const list = appListeners.get(event) ?? [];
        list.push(listener);
        appListeners.set(event, list);
      }),
      requestSingleInstanceLock: () => true,
      setAppUserModelId: vi.fn(),
      whenReady: async () => {},
      quit: appQuit,
      exit: vi.fn(),
    },
    BrowserWindow: MockWindow,
    Tray: MockTray,
    clipboard: {},
    dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
    ipcMain: { handle: (channel: string, handler: IpcHandler) => ipcHandlers.set(channel, handler) },
    Menu: { buildFromTemplate: vi.fn(() => ({})), setApplicationMenu: vi.fn() },
    nativeImage: {
      createFromPath: () => fakeImage,
      createFromBuffer: () => fakeImage,
    },
    nativeTheme: { themeSource: 'system' },
    Notification: Object.assign(vi.fn(), { isSupported: () => false }),
    screen: { getAllDisplays: () => [] },
    shell: {},
  };
});

vi.mock('../src/main/config.js', async (importOriginal) => {
  const config = await importOriginal<typeof DesktopConfig>();
  return {
    ...config,
    loadDesktopConfig: () => structuredClone(config.DEFAULT_DESKTOP_CONFIG),
    saveDesktopConfig,
  };
});

vi.mock('../src/main/daemonBridge.js', () => ({
  DaemonBridge: class {
    startOrConnect = daemonStart;
    stop = daemonStop;
    getInfo() {
      return { url: 'http://127.0.0.1:24042', authToken: undefined, embedded: true };
    }
  },
}));

vi.mock('../src/main/backgroundAlerts.js', () => ({
  BackgroundAlertWatcher: class {
    start = bgWatcherStart;
    stop = bgWatcherStop;
  },
}));

vi.mock('../src/main/autoLaunch.js', () => ({
  hasHiddenLaunchArg: (argv?: readonly string[]) => Array.isArray(argv) && argv.includes('--hidden'),
  shouldStartHidden: () => true,
  applyLaunchAtLoginSetting,
}));

it('keeps --hidden boot and --hidden second-instance silent, preserves hidden/minimized state on crash recovery, and allows manual reopen after give_up', async () => {
  vi.stubEnv('DISPLAY', ':0');
  vi.stubEnv('ELECTRON_RENDERER_URL', undefined);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(errorSpy);
  const signals = (['SIGINT', 'SIGTERM'] as const).map((signal) => ({
    signal,
    original: new Set(process.listeners(signal)),
  }));

  try {
    await import('../src/main/index.js');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // 1. --hidden boot: daemon + tray + background watcher started, NO mainWindow, NO OS autostart writes
    expect(daemonStart).toHaveBeenCalledTimes(1);
    expect(createdTrays).toHaveLength(1);
    expect(bgWatcherStart).toHaveBeenCalledTimes(1);
    expect(createdWindows).toHaveLength(0);
    expect(applyLaunchAtLoginSetting).not.toHaveBeenCalled();

    // 2. Non-autostart PREFS_SET never touches OS login items; explicit launchAtLogin patch invokes it
    await ipcHandlers.get(IPC_CHANNELS.PREFS_SET)!(null, { locale: 'zh-CN' });
    expect(applyLaunchAtLoginSetting).not.toHaveBeenCalled();

    const updatedPrefs = await ipcHandlers.get(IPC_CHANNELS.PREFS_SET)!(null, {
      launchAtLogin: true,
    });
    expect(applyLaunchAtLoginSetting).toHaveBeenCalledExactlyOnceWith(true);
    expect(updatedPrefs).toMatchObject({ launchAtLogin: true, locale: 'zh-CN' });

    const emitSecondInstance = (commandLine: string[]) => {
      for (const listener of appListeners.get('second-instance') ?? []) {
        listener({}, commandLine, '/');
      }
    };

    const emitReadyToShow = (winIndex: number) => {
      const win = createdWindows[winIndex]!;
      const listeners = win.onceListeners.get('ready-to-show') ?? [];
      win.onceListeners.delete('ready-to-show');
      for (const listener of listeners) {
        listener();
      }
    };

    const emitRendererGone = (winIndex: number, reason: string, exitCode = 1) => {
      const win = createdWindows[winIndex]!;
      if (reason !== 'clean-exit' && reason !== 'killed') {
        win.crashed = true;
      }
      for (const listener of win.webContentsListeners.get('render-process-gone') ?? []) {
        listener({}, { reason, exitCode });
      }
    };

    // 3. second-instance with --hidden stays silent and does NOT create/show/focus a window
    emitSecondInstance(['24hours', '--hidden']);
    expect(createdWindows).toHaveLength(0);

    // 4. Normal second-instance immediately creates, shows, and focuses mainWindow
    emitSecondInstance(['24hours']);
    expect(createdWindows).toHaveLength(1);
    expect(createdWindows[0]!.show).toHaveBeenCalled();
    expect(createdWindows[0]!.focus).toHaveBeenCalled();
    expect(bgWatcherStop).toHaveBeenCalled();

    // 5. Ignored reasons (clean-exit, killed) do not recreate the window or touch the daemon
    emitRendererGone(0, 'clean-exit', 0);
    emitRendererGone(0, 'killed', 9);
    expect(createdWindows).toHaveLength(1);

    // 6. Crash #1 while visible -> recreates foreground window and shows/focuses on ready-to-show
    emitRendererGone(0, 'crashed', 139);
    expect(createdWindows).toHaveLength(2);
    expect(createdWindows[0]!.destroyed).toBe(true);
    emitReadyToShow(1);
    expect(createdWindows[1]!.show).toHaveBeenCalledTimes(1);
    expect(createdWindows[1]!.focus).toHaveBeenCalledTimes(1);

    // 7. Crash #2 while hidden in tray -> recreates silently without show/focus stealing
    createdWindows[1]!.hide();
    emitRendererGone(1, 'oom', 137);
    expect(createdWindows).toHaveLength(3);
    expect(createdWindows[1]!.destroyed).toBe(true);
    emitReadyToShow(2);
    expect(createdWindows[2]!.show).not.toHaveBeenCalled();
    expect(createdWindows[2]!.focus).not.toHaveBeenCalled();

    // 8. Crash #3 while minimized -> recreates minimized without show/focus stealing
    createdWindows[2]!.show();
    createdWindows[2]!.minimize();
    emitRendererGone(2, 'abnormal-exit', 1);
    expect(createdWindows).toHaveLength(4);
    expect(createdWindows[2]!.destroyed).toBe(true);
    emitReadyToShow(3);
    expect(createdWindows[3]!.minimize).toHaveBeenCalledTimes(1);
    expect(createdWindows[3]!.show).not.toHaveBeenCalled();
    expect(createdWindows[3]!.focus).not.toHaveBeenCalled();

    // 9. Crash #4 within 5 minutes hits give_up: stops auto-recreation, cleans up dead window into tray without quitting/stopping daemon
    emitRendererGone(3, 'crashed', 139);
    expect(createdWindows).toHaveLength(4);
    expect(createdWindows[3]!.destroyed).toBe(true);
    expect(daemonStop).not.toHaveBeenCalled();
    expect(appQuit).not.toHaveBeenCalled();

    // 10. Manual reopen via tray click after give_up opens a fresh healthy window reconnecting to daemon
    for (const listener of createdTrays[0]!.listeners.get('click') ?? []) {
      listener();
    }
    expect(createdWindows).toHaveLength(5);
    expect(createdWindows[4]!.crashed).toBe(false);
    expect(createdWindows[4]!.show).toHaveBeenCalled();
    expect(createdWindows[4]!.focus).toHaveBeenCalled();

    // 11. Normal second-instance also replaces a crashed window cleanly if webContents.isCrashed() is true
    createdWindows[4]!.crashed = true;
    emitSecondInstance(['24hours']);
    expect(createdWindows).toHaveLength(6);
    expect(createdWindows[4]!.destroyed).toBe(true);
    expect(createdWindows[5]!.crashed).toBe(false);
    expect(createdWindows[5]!.show).toHaveBeenCalled();
    expect(createdWindows[5]!.focus).toHaveBeenCalled();
    expect(daemonStop).not.toHaveBeenCalled();
    expect(appQuit).not.toHaveBeenCalled();
  } finally {
    consoleErrorSpy.mockRestore();
    for (const { signal, original } of signals) {
      for (const listener of process.listeners(signal)) {
        if (!original.has(listener)) process.off(signal, listener);
      }
    }
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});
