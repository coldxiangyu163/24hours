import { expect, it, vi } from 'vitest';
import type * as DesktopConfig from '../src/main/config.js';
import { IPC_CHANNELS } from '../src/shared/ipc.js';

vi.mock('electron-updater', () => ({ default: { get autoUpdater() { throw new Error('Unexpected native updater initialization'); } } }));

type IpcHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const {
  ipcHandlers,
  showOpenDialog,
  notificationSupported,
  Notification,
  rendererLoading,
  nativeThemeMock,
  windowState,
} = vi.hoisted(() => ({
  ipcHandlers: new Map<string, IpcHandler>(),
  showOpenDialog: vi.fn(),
  notificationSupported: vi.fn(() => true),
  Notification: vi.fn(function MockNotification() {}),
  rendererLoading: Promise.withResolvers<void>(),
  nativeThemeMock: { themeSource: 'system' as 'system' | 'light' | 'dark' },
  windowState: {
    instance: null as null | {
      listeners: Map<string, Array<(...args: unknown[]) => void>>;
      fullScreen: boolean;
      setBackgroundColor: ReturnType<typeof vi.fn>;
      webContents: { send: ReturnType<typeof vi.fn> };
    },
  },
}));

vi.mock('electron', () => {
  class MockWindow {
    static fromWebContents = vi.fn(() => null);
    listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    fullScreen = false;
    webContents = { on: vi.fn(), setWindowOpenHandler: vi.fn(), send: vi.fn() };
    on = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    });
    once = vi.fn();
    isDestroyed = vi.fn(() => false);
    isFullScreen = vi.fn(() => this.fullScreen);
    isVisible = vi.fn(() => false);
    isMinimized = vi.fn(() => false);
    isMaximized = vi.fn(() => false);
    isResizable = vi.fn(() => true);
    setBackgroundColor = vi.fn();
    setTitleBarOverlay = vi.fn();
    removeMenu = vi.fn();
    setMenuBarVisibility = vi.fn();
    loadFile = async () => rendererLoading.resolve();
    constructor() {
      windowState.instance = this;
    }
  }

  return {
    app: {
      commandLine: { getSwitchValue: (name: string) => name === 'ozone-platform' ? 'headless' : '' },
      getLocale: () => 'en-US',
      isPackaged: false,
      getVersion: () => '0.1.0',
      on: vi.fn(),
      requestSingleInstanceLock: () => true,
      setAppUserModelId: vi.fn(),
      whenReady: async () => {},
    },
    BrowserWindow: MockWindow,
    clipboard: {},
    dialog: { showOpenDialog },
    ipcMain: { handle: (channel: string, handler: IpcHandler) => ipcHandlers.set(channel, handler) },
    Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
    nativeTheme: nativeThemeMock,
    Notification: Object.assign(Notification, { isSupported: notificationSupported }),
    screen: { getAllDisplays: () => [] },
    shell: {},
  };
});

vi.mock('../src/main/config.js', async (importOriginal) => {
  const config = await importOriginal<typeof DesktopConfig>();
  return { ...config, loadDesktopConfig: () => structuredClone(config.DEFAULT_DESKTOP_CONFIG) };
});

vi.mock('../src/main/daemonBridge.js', () => ({
  DaemonBridge: class {
    async startOrConnect() {}
  },
}));

it('returns canceled picker results and skips native notifications through headless IPC', async () => {
  vi.stubEnv('DISPLAY', ':99');
  vi.stubEnv('WAYLAND_DISPLAY', 'wayland-1');
  vi.stubEnv('ELECTRON_RENDERER_URL', undefined);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const signals = (['SIGINT', 'SIGTERM'] as const).map((signal) => ({
    signal,
    original: new Set(process.listeners(signal)),
  }));

  try {
    // Load the entry point after setting its environment and capturing its global listeners.
    await import('../src/main/index.js');
    await rendererLoading.promise;

    await expect(ipcHandlers.get(IPC_CHANNELS.UPDATE_GET_STATE)!(null)).resolves.toMatchObject({
      currentVersion: '0.1.0', source: 'source', canAutoUpdate: false, policy: 'notify', status: 'idle',
    });
    await expect(ipcHandlers.get(IPC_CHANNELS.DIALOG_PICK_DIRECTORY)!(null)).resolves.toBeNull();
    await expect(ipcHandlers.get(IPC_CHANNELS.ATTACHMENTS_PICK_FILES)!(null)).resolves.toEqual([]);
    await expect(ipcHandlers.get(IPC_CHANNELS.ATTACHMENTS_READ_BYTES)!(null, '')).resolves.toMatchObject({
      ok: false,
      code: 'EMPTY_PATH',
    });
    await ipcHandlers.get(IPC_CHANNELS.NOTIFY_SHOW)!(null, 'Alert', 'Agent pane is waiting');
    expect(showOpenDialog).not.toHaveBeenCalled();
    expect(notificationSupported).not.toHaveBeenCalled();
    expect(Notification).not.toHaveBeenCalled();

    // Window theme IPC validates payload and syncs window background color;
    // process-level nativeTheme.themeSource is only mutated on darwin and win32.
    const expectsThemeSourceSync =
      process.platform === 'darwin' || process.platform === 'win32';
    await ipcHandlers.get(IPC_CHANNELS.WINDOW_SET_THEME)!(null, {
      theme: 'light',
      backgroundColor: '#f5f5f7',
    });
    expect(nativeThemeMock.themeSource).toBe(expectsThemeSourceSync ? 'light' : 'system');
    expect(windowState.instance?.setBackgroundColor).toHaveBeenLastCalledWith('#f5f5f7');

    // Invalid theme payload is safely ignored without altering nativeTheme or backgroundColor
    windowState.instance?.setBackgroundColor.mockClear();
    await ipcHandlers.get(IPC_CHANNELS.WINDOW_SET_THEME)!(null, {
      theme: 'invalid',
      backgroundColor: '#000000',
    });
    expect(nativeThemeMock.themeSource).toBe(expectsThemeSourceSync ? 'light' : 'system');
    expect(windowState.instance?.setBackgroundColor).not.toHaveBeenCalled();

    // Initial fullscreen query and enter/leave fullscreen IPC notifications
    await expect(ipcHandlers.get(IPC_CHANNELS.WINDOW_GET_FULLSCREEN)!(null)).resolves.toBe(false);
    windowState.instance!.fullScreen = true;
    await expect(ipcHandlers.get(IPC_CHANNELS.WINDOW_GET_FULLSCREEN)!(null)).resolves.toBe(true);

    for (const listener of windowState.instance!.listeners.get('enter-full-screen') ?? []) {
      listener();
    }
    expect(windowState.instance!.webContents.send).toHaveBeenCalledWith(
      IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE_EVENT,
      true,
    );
    for (const listener of windowState.instance!.listeners.get('leave-full-screen') ?? []) {
      listener();
    }
    expect(windowState.instance!.webContents.send).toHaveBeenCalledWith(
      IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE_EVENT,
      false,
    );
  } finally {
    for (const { signal, original } of signals) {
      for (const listener of process.listeners(signal)) {
        if (!original.has(listener)) process.off(signal, listener);
      }
    }
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});
