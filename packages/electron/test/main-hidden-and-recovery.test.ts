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
    listeners: Map<string, EventListener[]>;
    webContentsListeners: Map<string, EventListener[]>;
    show: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    restore: ReturnType<typeof vi.fn>;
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
    listeners = new Map<string, EventListener[]>();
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
    };

    on = vi.fn((event: string, listener: EventListener) => {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    });
    once = vi.fn();
    isDestroyed = vi.fn(() => this.destroyed);
    isVisible = vi.fn(() => this.visible);
    isMinimized = vi.fn(() => false);
    isMaximized = vi.fn(() => false);
    isResizable = vi.fn(() => true);
    isFullScreen = vi.fn(() => false);
    show = vi.fn(() => {
      this.visible = true;
    });
    focus = vi.fn();
    restore = vi.fn();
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
  shouldStartHidden: () => true,
  applyLaunchAtLoginSetting,
}));

it('starts silently in tray on --hidden without touching OS login items, shows on second-instance, and rate-limits renderer crash recovery', async () => {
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
    // Flush app.whenReady().then(...) microtasks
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

    // 3. Launching a second instance immediately creates, shows, and focuses mainWindow
    for (const listener of appListeners.get('second-instance') ?? []) {
      listener();
    }
    expect(createdWindows).toHaveLength(1);
    expect(createdWindows[0]!.show).toHaveBeenCalled();
    expect(createdWindows[0]!.focus).toHaveBeenCalled();
    expect(bgWatcherStop).toHaveBeenCalled();

    const emitRendererGone = (winIndex: number, reason: string, exitCode = 1) => {
      const win = createdWindows[winIndex]!;
      for (const listener of win.webContentsListeners.get('render-process-gone') ?? []) {
        listener({}, { reason, exitCode });
      }
    };

    // 4. Ignored reasons (clean-exit, killed) do not recreate the window or touch the daemon
    emitRendererGone(0, 'clean-exit', 0);
    emitRendererGone(0, 'killed', 9);
    expect(createdWindows).toHaveLength(1);

    // 5. Up to 3 real crashes within 5 minutes automatically recreate mainWindow without stopping daemon or quitting
    emitRendererGone(0, 'crashed', 139);
    expect(createdWindows).toHaveLength(2);
    expect(createdWindows[0]!.destroyed).toBe(true);

    emitRendererGone(1, 'oom', 137);
    expect(createdWindows).toHaveLength(3);
    expect(createdWindows[1]!.destroyed).toBe(true);

    emitRendererGone(2, 'abnormal-exit', 1);
    expect(createdWindows).toHaveLength(4);
    expect(createdWindows[2]!.destroyed).toBe(true);

    // 6. 4th crash within 5 minutes hits the limit and stops automatic window recreation
    emitRendererGone(3, 'crashed', 139);
    expect(createdWindows).toHaveLength(4);
    expect(createdWindows[3]!.destroyed).toBe(false);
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
