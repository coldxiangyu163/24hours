import { expect, it, vi } from 'vitest';
import type * as DesktopConfig from '../src/main/config.js';
import { IPC_CHANNELS } from '../src/shared/ipc.js';

type IpcHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const { ipcHandlers, showOpenDialog, notificationSupported, Notification, rendererLoading } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, IpcHandler>(),
  showOpenDialog: vi.fn(),
  notificationSupported: vi.fn(() => true),
  Notification: vi.fn(function MockNotification() {}),
  rendererLoading: Promise.withResolvers<void>(),
}));

vi.mock('electron', () => {
  class MockWindow {
    webContents = { on: vi.fn(), setWindowOpenHandler: vi.fn() };
    on = vi.fn();
    once = vi.fn();
    removeMenu = vi.fn();
    setMenuBarVisibility = vi.fn();
    loadFile = async () => rendererLoading.resolve();
  }

  return {
    app: {
      commandLine: { getSwitchValue: (name: string) => name === 'ozone-platform' ? 'headless' : '' },
      getLocale: () => 'en-US',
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

    await expect(ipcHandlers.get(IPC_CHANNELS.DIALOG_PICK_DIRECTORY)!(null)).resolves.toBeNull();
    await expect(ipcHandlers.get(IPC_CHANNELS.ATTACHMENTS_PICK_FILES)!(null)).resolves.toEqual([]);
    await ipcHandlers.get(IPC_CHANNELS.NOTIFY_SHOW)!(null, 'Alert', 'Agent pane is waiting');
    expect(showOpenDialog).not.toHaveBeenCalled();
    expect(notificationSupported).not.toHaveBeenCalled();
    expect(Notification).not.toHaveBeenCalled();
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
