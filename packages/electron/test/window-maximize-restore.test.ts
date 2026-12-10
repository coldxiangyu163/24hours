import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as DesktopConfig from '../src/main/config.js';
import { TRAY_SUSPEND_GRACE_MS } from '../src/main/tray.js';
import { MAXIMIZE_RESTORE_TIMEOUT_MS } from '../src/main/windowState.js';
import { IPC_CHANNELS } from '../src/shared/ipc.js';

vi.mock('electron-updater', () => ({ default: { get autoUpdater() { throw new Error('Unexpected native updater initialization'); } } }));

type IpcHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
type EventListener = (...args: unknown[]) => void;

const {
  appListeners,
  ipcHandlers,
  createdWindows,
  createdTrays,
  createdNotifications,
  trayMenus,
  appMenuTemplates,
  saveDesktopConfig,
  configBox,
} = vi.hoisted(() => ({
  appListeners: new Map<string, EventListener[]>(),
  ipcHandlers: new Map<string, IpcHandler>(),
  createdWindows: [] as Array<{
    destroyed: boolean;
    visible: boolean;
    minimized: boolean;
    maximized: boolean;
    resizable: boolean;
    fullScreen: boolean;
    loading: boolean;
    calls: string[];
    listeners: Map<string, EventListener[]>;
    onceListeners: Map<string, EventListener[]>;
    webContentsOnceListeners: Map<string, EventListener[]>;
    webContents: {
      on: ReturnType<typeof vi.fn>;
      once: ReturnType<typeof vi.fn>;
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
      send: ReturnType<typeof vi.fn>;
      isLoading: ReturnType<typeof vi.fn>;
      isDevToolsOpened: ReturnType<typeof vi.fn>;
      isCrashed: ReturnType<typeof vi.fn>;
    };
    show: ReturnType<typeof vi.fn>;
    hide: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    restore: ReturnType<typeof vi.fn>;
    minimize: ReturnType<typeof vi.fn>;
    maximize: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    emitEvent: (event: string, ...args: unknown[]) => void;
    emitReadyToShow: () => void;
    emitDidFinishLoad: () => void;
  }>,
  createdTrays: [] as Array<{
    listeners: Map<string, EventListener[]>;
    destroyed: boolean;
    destroy: ReturnType<typeof vi.fn>;
  }>,
  createdNotifications: [] as Array<{
    listeners: Map<string, EventListener[]>;
    show: ReturnType<typeof vi.fn>;
    click: () => void;
  }>,
  trayMenus: [] as Array<Array<{ label?: string; click?: () => void }>>,
  appMenuTemplates: [] as Array<Array<{ label?: string; submenu?: Array<{ label?: string; click?: () => void }> }>>,
  saveDesktopConfig: vi.fn(),
  configBox: {
    initialMaximized: true,
    ignoreMaximize: false,
    savedSnapshots: [] as Array<{ window: { isMaximized: boolean } }>,
  },
}));

vi.mock('electron', () => {
  class MockWindow {
    static fromWebContents = vi.fn(() => null);
    static getAllWindows = vi.fn(() => createdWindows.filter((w) => !w.destroyed));
    static getFocusedWindow = vi.fn(() => createdWindows.find((w) => !w.destroyed && w.visible) ?? null);

    destroyed = false;
    visible = false;
    minimized = false;
    maximized = false;
    resizable = true;
    fullScreen = false;
    loading = true;
    calls: string[] = [];
    listeners = new Map<string, EventListener[]>();
    onceListeners = new Map<string, EventListener[]>();
    webContentsOnceListeners = new Map<string, EventListener[]>();

    webContents = {
      on: vi.fn(),
      once: vi.fn((event: string, listener: EventListener) => {
        const list = this.webContentsOnceListeners.get(event) ?? [];
        list.push(listener);
        this.webContentsOnceListeners.set(event, list);
      }),
      setWindowOpenHandler: vi.fn(),
      send: vi.fn(),
      isLoading: vi.fn(() => this.loading),
      isDevToolsOpened: vi.fn(() => false),
      isCrashed: vi.fn(() => false),
    };

    emitEvent = (event: string, ...args: unknown[]) => {
      for (const listener of [...(this.listeners.get(event) ?? [])]) {
        listener(...args);
      }
      const once = this.onceListeners.get(event) ?? [];
      if (once.length > 0) {
        this.onceListeners.delete(event);
        for (const listener of once) {
          listener(...args);
        }
      }
    };

    emitReadyToShow = () => {
      this.emitEvent('ready-to-show');
    };

    emitDidFinishLoad = () => {
      this.loading = false;
      const once = this.webContentsOnceListeners.get('did-finish-load') ?? [];
      this.webContentsOnceListeners.delete('did-finish-load');
      for (const listener of once) {
        listener();
      }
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
    isMaximized = vi.fn(() => this.maximized);
    isResizable = vi.fn(() => this.resizable);
    isFullScreen = vi.fn(() => this.fullScreen);
    getBounds = vi.fn(() => ({ x: 100, y: 80, width: 1440, height: 900 }));
    getNormalBounds = vi.fn(() => ({ x: 100, y: 80, width: 1440, height: 900 }));

    // Simulate Win32 ShowWindow quirks: show() on a hidden maximized window or restore() on a
    // non-minimized maximized window strips the maximize flag and emits `unmaximize`.
    show = vi.fn(() => {
      this.calls.push('show');
      if (process.platform === 'win32' && this.maximized) {
        this.maximized = false;
        this.emitEvent('unmaximize');
      }
      this.visible = true;
      this.emitEvent('show');
    });
    hide = vi.fn(() => {
      this.calls.push('hide');
      if (process.platform === 'win32' && this.maximized) {
        this.maximized = false;
        this.emitEvent('unmaximize');
      }
      this.visible = false;
      this.emitEvent('hide');
    });
    focus = vi.fn(() => {
      this.calls.push('focus');
    });
    restore = vi.fn(() => {
      this.calls.push('restore');
      if (!this.minimized && this.maximized) {
        this.maximized = false;
        this.emitEvent('unmaximize');
        return;
      }
      this.minimized = false;
      if (process.platform === 'win32') {
        this.maximized = false;
      }
      this.emitEvent('restore');
    });
    minimize = vi.fn(() => {
      this.calls.push('minimize');
      this.minimized = true;
      if (process.platform === 'win32' && this.maximized) {
        this.maximized = false;
        this.emitEvent('unmaximize');
      }
      this.emitEvent('minimize');
    });
    maximize = vi.fn(() => {
      this.calls.push('maximize');
      if (configBox.ignoreMaximize) {
        return;
      }
      this.maximized = true;
      this.emitEvent('maximize');
    });
    destroy = vi.fn(() => {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emitEvent('closed');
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

  class MockNotification {
    static isSupported = () => true;
    listeners = new Map<string, EventListener[]>();
    on = vi.fn((event: string, listener: EventListener) => {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    });
    show = vi.fn();
    click = () => {
      for (const listener of this.listeners.get('click') ?? []) {
        listener();
      }
    };
    constructor() {
      createdNotifications.push(this);
    }
  }

  const fakeImage = {
    isEmpty: () => false,
    resize: () => fakeImage,
    setTemplateImage: vi.fn(),
  };

  return {
    app: {
      name: '24hours',
      isPackaged: false,
      getVersion: () => '0.1.0',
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
      quit: vi.fn(),
      exit: vi.fn(),
    },
    BrowserWindow: MockWindow,
    Tray: MockTray,
    clipboard: {},
    dialog: { showOpenDialog: vi.fn(), showMessageBox: vi.fn() },
    ipcMain: { handle: (channel: string, handler: IpcHandler) => ipcHandlers.set(channel, handler) },
    Menu: {
      buildFromTemplate: vi.fn((template: Array<{ label?: string; click?: () => void; submenu?: Array<{ label?: string; click?: () => void }> }>) => {
        if (template.some((item) => item.label === 'Show 24hours' || item.label === '显示 24hours')) {
          trayMenus.push(template);
        } else {
          appMenuTemplates.push(template);
        }
        return { template };
      }),
      setApplicationMenu: vi.fn(),
    },
    nativeImage: {
      createFromPath: () => fakeImage,
      createFromBuffer: () => fakeImage,
    },
    nativeTheme: { themeSource: 'system' },
    Notification: MockNotification,
    screen: { getAllDisplays: () => [] },
    shell: {},
  };
});

vi.mock('../src/main/config.js', async (importOriginal) => {
  const config = await importOriginal<typeof DesktopConfig>();
  return {
    ...config,
    loadDesktopConfig: () => ({
      ...structuredClone(config.DEFAULT_DESKTOP_CONFIG),
      window: { ...config.DEFAULT_WINDOW_STATE, isMaximized: configBox.initialMaximized },
    }),
    saveDesktopConfig: (...args: unknown[]) => {
      const next = args[0] as { window: { isMaximized: boolean } };
      configBox.savedSnapshots.push(structuredClone(next));
      return saveDesktopConfig(...args);
    },
  };
});

vi.mock('../src/main/daemonBridge.js', () => ({
  DaemonBridge: class {
    startOrConnect = vi.fn(async () => {});
    stop = vi.fn(async () => {});
    getInfo() {
      return { url: 'http://127.0.0.1:24042', authToken: undefined, embedded: true };
    }
  },
}));

vi.mock('../src/main/backgroundAlerts.js', () => ({
  BackgroundAlertWatcher: class {
    start = vi.fn();
    stop = vi.fn();
  },
}));

vi.mock('../src/main/autoLaunch.js', () => ({
  hasHiddenLaunchArg: (argv?: readonly string[]) => Array.isArray(argv) && argv.includes('--hidden'),
  shouldStartHidden: () => false,
  applyLaunchAtLoginSetting: vi.fn(),
}));

async function bootMainProcess(
  platform: NodeJS.Platform,
  initialMaximized: boolean,
  options: { ignoreMaximize?: boolean } = {},
) {
  vi.resetModules();
  appListeners.clear();
  ipcHandlers.clear();
  createdWindows.length = 0;
  createdTrays.length = 0;
  createdNotifications.length = 0;
  trayMenus.length = 0;
  appMenuTemplates.length = 0;
  saveDesktopConfig.mockClear();
  configBox.initialMaximized = initialMaximized;
  configBox.ignoreMaximize = Boolean(options.ignoreMaximize);
  configBox.savedSnapshots.length = 0;

  vi.stubEnv('DISPLAY', ':0');
  vi.stubEnv('ELECTRON_RENDERER_URL', undefined);
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  const signals = (['SIGINT', 'SIGTERM'] as const).map((signal) => ({
    signal,
    original: new Set(process.listeners(signal)),
  }));

  await import('../src/main/index.js');
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  const cleanup = () => {
    for (const { signal, original } of signals) {
      for (const listener of process.listeners(signal)) {
        if (!original.has(listener)) process.off(signal, listener);
      }
    }
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  };

  return { cleanup };
}

describe('Main-process notification, tray, menu & suspend wake maximize restoration across win32/darwin/linux', () => {
  let cleanupFn: (() => void) | null = null;

  afterEach(() => {
    cleanupFn?.();
    cleanupFn = null;
  });

  it.each(['win32', 'darwin', 'linux'] as const)(
    'handles all 5 notification/tray/minimize/suspend/normal scenarios cleanly on %s',
    async (platform) => {
      const booted = await bootMainProcess(platform, true);
      cleanupFn = booted.cleanup;

      expect(createdWindows).toHaveLength(1);
      const win0 = createdWindows[0]!;
      win0.emitReadyToShow();
      win0.emitDidFinishLoad();
      expect(win0.calls).toEqual(['show', 'maximize', 'focus']);
      expect(win0.maximized).toBe(true);

      const triggerNotificationClick = async (target: { kind: 'pane'; paneId: string }) => {
        await ipcHandlers.get(IPC_CHANNELS.NOTIFY_SHOW)!(null, '24hours', 'Task ready', target);
        const note = createdNotifications[createdNotifications.length - 1]!;
        note.click();
      };

      const clickTrayIcon = () => {
        for (const listener of createdTrays[0]!.listeners.get('click') ?? []) {
          listener();
        }
      };

      const clickTrayShowMenu = () => {
        const latestMenu = trayMenus[trayMenus.length - 1]!;
        const showItem = latestMenu.find(
          (item) => item.label === 'Show 24hours' || item.label === '显示 24hours',
        );
        showItem!.click!();
      };

      // Scenario 1: Visible maximized window + click Notification -> ONLY focus(), no show()/restore(), delivers target
      win0.calls.length = 0;
      await triggerNotificationClick({ kind: 'pane', paneId: 'pane-1' });
      expect(win0.calls).toEqual(['focus']);
      expect(win0.maximized).toBe(true);
      expect(win0.webContents.send).toHaveBeenLastCalledWith(
        IPC_CHANNELS.NOTIFICATION_CLICK_EVENT,
        { kind: 'pane', paneId: 'pane-1' },
      );

      // Scenario 2: Maximized -> hide to tray (OS fires unmaximize on win32) -> Notification & Tray click restore maximized without calling restore()
      clickTrayIcon(); // hides visible window via unified hideMainWindow()
      expect(win0.visible).toBe(false);
      win0.calls.length = 0;
      await triggerNotificationClick({ kind: 'pane', paneId: 'pane-2' });
      expect(win0.calls).not.toContain('restore');
      expect(win0.calls).toContain('show');
      expect(win0.calls[win0.calls.length - 1]).toBe('focus');
      expect(win0.maximized).toBe(true);

      // Also test hide -> tray icon click (previously called unconditional win.restore() at tray.ts:859!)
      clickTrayIcon(); // hide
      expect(win0.visible).toBe(false);
      win0.calls.length = 0;
      clickTrayIcon(); // show from tray
      expect(win0.calls).not.toContain('restore');
      expect(win0.maximized).toBe(true);

      // Also test hide -> tray menu "Show 24hours"
      clickTrayIcon(); // hide
      win0.calls.length = 0;
      clickTrayShowMenu();
      expect(win0.calls).not.toContain('restore');
      expect(win0.maximized).toBe(true);

      // Scenario 3: Maximized -> minimize to taskbar -> Notification & Tray restore cleanly & preserve maximize
      win0.minimize();
      expect(win0.minimized).toBe(true);
      win0.calls.length = 0;
      await triggerNotificationClick({ kind: 'pane', paneId: 'pane-3' });
      expect(win0.calls[0]).toBe('restore');
      expect(win0.calls[win0.calls.length - 1]).toBe('focus');
      expect(win0.minimized).toBe(false);
      expect(win0.maximized).toBe(true);

      win0.minimize();
      win0.calls.length = 0;
      clickTrayIcon();
      expect(win0.calls[0]).toBe('restore');
      expect(win0.minimized).toBe(false);
      expect(win0.maximized).toBe(true);

      // Scenario 4: Maximized -> hide -> 30s tray suspend destroys window -> click Notification rebuilds window,
      // does NOT prematurely show before ready-to-show, never writes isMaximized: false, restores maximized, and delivers click event
      clickTrayIcon(); // hide
      vi.advanceTimersByTime(TRAY_SUSPEND_GRACE_MS + 50);
      expect(win0.destroyed).toBe(true);

      configBox.savedSnapshots.length = 0;
      await triggerNotificationClick({ kind: 'pane', paneId: 'pane-4' });
      expect(createdWindows).toHaveLength(2);
      const win1 = createdWindows[1]!;
      expect(win1.show).not.toHaveBeenCalled();
      expect(win1.calls).toEqual([]);

      // Advance past debounce before ready-to-show -> MUST NOT persist isMaximized: false
      vi.advanceTimersByTime(300);
      expect(configBox.savedSnapshots.some((snap) => snap.window.isMaximized === false)).toBe(false);

      // ready-to-show -> show -> maximize -> focus; did-finish-load -> delivers NOTIFICATION_CLICK_EVENT
      win1.emitReadyToShow();
      expect(win1.calls).toEqual(['show', 'maximize', 'focus']);
      expect(win1.maximized).toBe(true);

      win1.emitDidFinishLoad();
      expect(win1.webContents.send).toHaveBeenLastCalledWith(
        IPC_CHANNELS.NOTIFICATION_CLICK_EVENT,
        { kind: 'pane', paneId: 'pane-4' },
      );

      vi.advanceTimersByTime(300);
      expect(configBox.savedSnapshots.some((snap) => snap.window.isMaximized === false)).toBe(false);
      expect(configBox.savedSnapshots[configBox.savedSnapshots.length - 1]?.window.isMaximized).toBe(
        true,
      );

      // macOS native application menu "Settings" also uses unified showMainWindow without unmaximizing
      if (platform === 'darwin') {
        expect(appMenuTemplates.length).toBeGreaterThan(0);
        const appSubmenu = appMenuTemplates[0]![0]?.submenu ?? [];
        const settingsItem = appSubmenu.find((item) => item.label === 'Settings');
        expect(settingsItem?.click).toBeTypeOf('function');
        win1.calls.length = 0;
        settingsItem!.click!();
        expect(win1.calls).toEqual(['focus']);
        expect(win1.maximized).toBe(true);
      }

      // Scenario 5: Normal non-maximized window -> hide & minimize -> Notification/Tray keeps it non-maximized
      win1.maximized = false;
      win1.emitEvent('unmaximize');
      vi.advanceTimersByTime(300);
      expect(configBox.savedSnapshots[configBox.savedSnapshots.length - 1]?.window.isMaximized).toBe(
        false,
      );

      clickTrayIcon(); // hide
      win1.calls.length = 0;
      await triggerNotificationClick({ kind: 'pane', paneId: 'pane-5' });
      expect(win1.calls).toEqual(['show', 'focus']);
      expect(win1.maximized).toBe(false);

      win1.minimize();
      win1.calls.length = 0;
      clickTrayIcon();
      expect(win1.calls).toEqual(['restore', 'focus']);
      expect(win1.maximized).toBe(false);
    },
  );

  it('handles macOS drag-edge shrink resize without unmaximize, fullscreen transition unmaximize, and single-write close-to-tray', async () => {
    const booted = await bootMainProcess('darwin', true);
    cleanupFn = booted.cleanup;

    const win0 = createdWindows[0]!;
    win0.emitReadyToShow();
    win0.emitDidFinishLoad();
    expect(win0.maximized).toBe(true);

    const clickTrayIcon = () => {
      for (const listener of createdTrays[0]!.listeners.get('click') ?? []) {
        listener();
      }
    };

    // 1) Fullscreen transition emits unmaximize & resize while macOS marks window non-resizable -> preserves maximize intent
    win0.resizable = false;
    win0.maximized = false;
    win0.emitEvent('unmaximize');
    win0.emitEvent('resize');
    win0.emitEvent('enter-full-screen');
    win0.fullScreen = true;
    win0.fullScreen = false;
    win0.resizable = true;
    win0.emitEvent('leave-full-screen');

    // Hide to tray and restore -> must re-maximize because fullscreen transition did not clear intent
    clickTrayIcon();
    expect(win0.visible).toBe(false);
    win0.calls.length = 0;
    clickTrayIcon();
    expect(win0.calls).toEqual(['show', 'maximize', 'focus']);
    expect(win0.maximized).toBe(true);

    // 2) Close-to-tray must persist config only once (no duplicate save before hide)
    saveDesktopConfig.mockClear();
    const closeEvent = { preventDefault: vi.fn() };
    win0.emitEvent('close', closeEvent);
    expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(win0.visible).toBe(false);
    expect(saveDesktopConfig).toHaveBeenCalledTimes(1);

    // Restore back to maximized before testing macOS drag-edge shrink
    clickTrayIcon();
    expect(win0.maximized).toBe(true);

    // 3) macOS AppKit drag-edge shrink flips isMaximized() to false and emits `resize` only (no `unmaximize`)
    win0.maximized = false;
    win0.emitEvent('resize');
    vi.advanceTimersByTime(300);
    expect(configBox.savedSnapshots[configBox.savedSnapshots.length - 1]?.window.isMaximized).toBe(
      false,
    );

    // Hide & restore -> must remain non-maximized
    clickTrayIcon();
    win0.calls.length = 0;
    clickTrayIcon();
    expect(win0.calls).toEqual(['show', 'focus']);
    expect(win0.maximized).toBe(false);
  });

  it('unlocks window persistence after bounded timeout when Linux tiling WM ignores maximize()', async () => {
    const booted = await bootMainProcess('linux', true, { ignoreMaximize: true });
    cleanupFn = booted.cleanup;

    const win0 = createdWindows[0]!;
    win0.emitReadyToShow();
    win0.emitDidFinishLoad();
    expect(win0.maximized).toBe(false);

    // Persistence stays blocked while waiting for maximize confirmation (< 500ms)
    saveDesktopConfig.mockClear();
    vi.advanceTimersByTime(300);
    expect(saveDesktopConfig).not.toHaveBeenCalled();

    // After bounded 500ms timeout + 250ms debounce, persistence unlocks and saves actual window state
    vi.advanceTimersByTime(MAXIMIZE_RESTORE_TIMEOUT_MS);
    expect(saveDesktopConfig).toHaveBeenCalledTimes(1);
    expect(configBox.savedSnapshots[configBox.savedSnapshots.length - 1]?.window.isMaximized).toBe(
      false,
    );
  });
});
