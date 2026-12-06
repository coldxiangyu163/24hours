import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { buildApplicationMenuTemplate } from '../src/main/menu.js';
import { notifyWindowFullScreenChange } from '../src/main/windowAppearance.js';
import { IPC_CHANNELS } from '../src/shared/ipc.js';

const electronState = vi.hoisted(() => {
  const trayListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  return {
    trayListeners,
    reset() {
      trayListeners.clear();
    },
  };
});

vi.mock('electron', () => {
  class MockTray {
    setToolTip = vi.fn();
    setContextMenu = vi.fn();
    setImage = vi.fn();
    isDestroyed = vi.fn(() => false);
    destroy = vi.fn();
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = electronState.trayListeners.get(event) ?? [];
      list.push(listener);
      electronState.trayListeners.set(event, list);
      return this;
    }
  }
  return {
    app: {
      commandLine: { hasSwitch: () => false },
    },
    Menu: {
      buildFromTemplate: vi.fn((template) => ({ template })),
    },
    nativeImage: {
      createFromPath: vi.fn(() => ({ isEmpty: () => false, resize: () => ({ isEmpty: () => false }) })),
      createFromBuffer: vi.fn(() => ({
        isEmpty: () => false,
        setTemplateImage: vi.fn(),
        resize: () => ({ isEmpty: () => false, setTemplateImage: vi.fn() }),
      })),
      createFromDataURL: vi.fn(() => ({
        isEmpty: () => false,
        setTemplateImage: vi.fn(),
        resize: () => ({ isEmpty: () => false, setTemplateImage: vi.fn() }),
      })),
    },
    nativeTheme: {
      shouldUseDarkColors: true,
      on: vi.fn(),
      off: vi.fn(),
    },
    Tray: MockTray,
  };
});

describe('Task #104 Electron main-process lifecycle crash hardening', () => {
  beforeEach(() => {
    // Ensure tray tests stay green on headless Linux CI runners without X11 DISPLAY / WAYLAND_DISPLAY.
    vi.stubEnv('DISPLAY', ':99');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('tray toggleWindow safely recreates window when existing BrowserWindow is destroyed and .webContents throws', async () => {
    electronState.reset();
    const { createAppTray } = await import('../src/main/tray.js');

    // Simulate real Electron native C++ behavior: accessing `.webContents` on a destroyed BrowserWindow throws.
    const destroyedWin = {
      isDestroyed: () => true,
      isVisible: () => false,
      isMinimized: () => false,
      get webContents(): never {
        throw new Error('Object has been destroyed');
      },
    } as unknown as BrowserWindow;

    const freshWin = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      show: vi.fn(),
      focus: vi.fn(),
      restore: vi.fn(),
      webContents: {
        isDestroyed: () => false,
        isCrashed: () => false,
      },
    } as unknown as BrowserWindow;

    const ensureMainWindow = vi.fn(() => freshWin);
    const showMainWindow = vi.fn(() => freshWin);

    const tray = createAppTray({
      platform: 'linux',
      getMainWindow: () => destroyedWin,
      ensureMainWindow,
      showMainWindow,
      hideMainWindow: vi.fn(),
      onNavigate: vi.fn(),
      onQuit: vi.fn(),
    });
    expect(tray).not.toBeNull();

    // Trigger tray click -> must NOT throw on destroyedWin.webContents and must recover via ensureMainWindow/showMainWindow.
    const clickHandlers = electronState.trayListeners.get('click') ?? [];
    expect(clickHandlers.length).toBeGreaterThan(0);
    expect(() => clickHandlers.forEach((fn) => fn())).not.toThrow();
    expect(showMainWindow).toHaveBeenCalledTimes(1);

    tray?.destroy();
  });

  it('tray toggleWindow detects crashed webContents even when mock webContents omits isDestroyed()', async () => {
    electronState.reset();
    const { createAppTray } = await import('../src/main/tray.js');

    const crashedWin = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      hide: vi.fn(),
      webContents: {
        isCrashed: () => true,
      },
    } as unknown as BrowserWindow;

    const recoveredWin = {
      isDestroyed: () => false,
      isVisible: () => false,
      isMinimized: () => false,
      show: vi.fn(),
      focus: vi.fn(),
      restore: vi.fn(),
      webContents: { isDestroyed: () => false, isCrashed: () => false },
    } as unknown as BrowserWindow;

    const ensureMainWindow = vi.fn(() => recoveredWin);
    const tray = createAppTray({
      platform: 'linux',
      getMainWindow: () => crashedWin,
      ensureMainWindow,
      onNavigate: vi.fn(),
      onQuit: vi.fn(),
    });
    expect(tray).not.toBeNull();

    const clickHandlers = electronState.trayListeners.get('click') ?? [];
    clickHandlers.forEach((fn) => fn());
    expect(crashedWin.hide).not.toHaveBeenCalled();
    expect(ensureMainWindow).toHaveBeenCalledTimes(1);

    tray?.destroy();
  });

  it('notifyWindowFullScreenChange returns false cleanly when webContents is destroyed or send throws', () => {
    const destroyedWcWin = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => true,
        send: vi.fn(),
      },
    };
    expect(notifyWindowFullScreenChange(destroyedWcWin, true)).toBe(false);
    expect(destroyedWcWin.webContents.send).not.toHaveBeenCalled();

    const throwingWin = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(() => {
          throw new Error('Render frame was disposed');
        }),
      },
    };
    expect(notifyWindowFullScreenChange(throwingWin, false)).toBe(false);
  });

  it('application menu navigate guards destroyed webContents and defers IPC until did-finish-load while loading', () => {
    const finishListeners: Array<() => void> = [];
    const sendSpy = vi.fn();
    let loading = true;
    const loadingWin = {
      isDestroyed: () => false,
      isMinimized: () => false,
      show: vi.fn(),
      focus: vi.fn(),
      webContents: {
        isDestroyed: () => false,
        isLoading: () => loading,
        once: vi.fn((event: string, cb: () => void) => {
          if (event === 'did-finish-load') finishListeners.push(cb);
        }),
        send: sendSpy,
      },
    } as unknown as BrowserWindow;

    const template = buildApplicationMenuTemplate(
      {
        getMainWindow: () => loadingWin,
        ensureMainWindow: () => loadingWin,
        showMainWindow: () => loadingWin,
        onQuit: vi.fn(),
      },
      'linux',
    );
    const fileMenu = template.find((item) => item.label === 'File');
    const settingsItem = Array.isArray(fileMenu?.submenu)
      ? fileMenu.submenu.find((sub) => typeof sub === 'object' && sub.label === 'Settings')
      : undefined;
    expect(settingsItem?.click).toBeTypeOf('function');

    // While loading, menu navigation defers send to did-finish-load rather than dropping it.
    settingsItem!.click!(undefined as never, undefined as never, undefined as never);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(finishListeners.length).toBe(1);

    loading = false;
    finishListeners[0]!();
    expect(sendSpy).toHaveBeenCalledWith(IPC_CHANNELS.NAVIGATE_EVENT, 'settings');
  });
});
