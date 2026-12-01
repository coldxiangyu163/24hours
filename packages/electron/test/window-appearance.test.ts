import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WINDOW_BACKGROUND_COLORS,
  MACOS_TRAFFIC_LIGHT_POSITION,
  applyWindowTheme,
  getWindowTitleBarOptions,
  normalizeWindowBackgroundColor,
  notifyWindowFullScreenChange,
  parseWindowThemePayload,
} from '../src/main/windowAppearance.js';
import { IPC_CHANNELS, type TwentyFourHoursBridge } from '../src/shared/ipc.js';

describe('macOS integrated titlebar options, native theme sync, and fullscreen IPC helpers', () => {
  it('enables hiddenInset titlebar with traffic lights centered in 40px header ONLY on darwin', () => {
    const macOpts = getWindowTitleBarOptions('darwin');
    expect(macOpts).toEqual({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 14, y: 13 },
    });
    expect(macOpts.trafficLightPosition).toEqual(MACOS_TRAFFIC_LIGHT_POSITION);
    expect(macOpts.trafficLightPosition).not.toBe(MACOS_TRAFFIC_LIGHT_POSITION);

    for (const platform of ['linux', 'win32', 'freebsd'] as const) {
      const opts = getWindowTitleBarOptions(platform);
      expect(opts).toEqual({});
      expect('titleBarStyle' in opts).toBe(false);
      expect('trafficLightPosition' in opts).toBe(false);
    }
  });

  it('validates and normalizes window theme IPC payloads safely', () => {
    expect(normalizeWindowBackgroundColor('#232A2E')).toBe('#232a2e');
    expect(normalizeWindowBackgroundColor('  #ABC  ')).toBe('#aabbcc');
    expect(normalizeWindowBackgroundColor('#09090bff')).toBe('#09090bff');
    expect(normalizeWindowBackgroundColor('rgb(0,0,0)')).toBeNull();
    expect(normalizeWindowBackgroundColor('javascript:alert(1)')).toBeNull();
    expect(normalizeWindowBackgroundColor('')).toBeNull();
    expect(normalizeWindowBackgroundColor(123)).toBeNull();

    expect(parseWindowThemePayload({ theme: 'dark', backgroundColor: '#232a2e' })).toEqual({
      theme: 'dark',
      backgroundColor: '#232a2e',
    });
    expect(parseWindowThemePayload({ theme: 'light', backgroundColor: '#F1EDD8' })).toEqual({
      theme: 'light',
      backgroundColor: '#f1edd8',
    });
    expect(parseWindowThemePayload({ theme: 'dark' })).toEqual({
      theme: 'dark',
      backgroundColor: DEFAULT_WINDOW_BACKGROUND_COLORS.dark,
    });
    expect(parseWindowThemePayload({ theme: 'light', backgroundColor: 'not-a-color' })).toEqual({
      theme: 'light',
      backgroundColor: DEFAULT_WINDOW_BACKGROUND_COLORS.light,
    });

    for (const invalid of [
      null,
      undefined,
      'dark',
      [],
      {},
      { theme: 'system' },
      { theme: 'auto', backgroundColor: '#09090b' },
      { theme: 42 },
    ]) {
      expect(parseWindowThemePayload(invalid)).toBeNull();
    }
  });

  it('syncs nativeTheme.themeSource only on darwin while updating non-destroyed window background colors safely', () => {
    const nativeTheme: { themeSource: 'system' | 'light' | 'dark' } = { themeSource: 'system' };
    const activeWin = { isDestroyed: () => false, setBackgroundColor: vi.fn() };
    const destroyedWin = { isDestroyed: () => true, setBackgroundColor: vi.fn() };
    const throwingWin = {
      isDestroyed: () => false,
      setBackgroundColor: vi.fn(() => {
        throw new Error('unsupported');
      }),
    };

    // On macOS (darwin), updates process-level nativeTheme.themeSource and window backgroundColor
    const appliedDark = applyWindowTheme(
      { theme: 'dark', backgroundColor: '#16161e' },
      { nativeTheme, windows: [activeWin, destroyedWin, throwingWin, null], platform: 'darwin' },
    );
    expect(appliedDark).toEqual({ theme: 'dark', backgroundColor: '#16161e' });
    expect(nativeTheme.themeSource).toBe('dark');
    expect(activeWin.setBackgroundColor).toHaveBeenCalledWith('#16161e');
    expect(destroyedWin.setBackgroundColor).not.toHaveBeenCalled();
    expect(throwingWin.setBackgroundColor).toHaveBeenCalledWith('#16161e');

    const appliedLight = applyWindowTheme(
      { theme: 'light' },
      { nativeTheme, windows: [activeWin], platform: 'darwin' },
    );
    expect(appliedLight).toEqual({ theme: 'light', backgroundColor: '#f5f5f7' });
    expect(nativeTheme.themeSource).toBe('light');
    expect(activeWin.setBackgroundColor).toHaveBeenLastCalledWith('#f5f5f7');

    // On non-macOS platforms (Linux / Windows), keeps nativeTheme.themeSource untouched
    for (const nonMacPlatform of ['linux', 'win32'] as const) {
      const nonMacNativeTheme: { themeSource: 'system' | 'light' | 'dark' } = {
        themeSource: 'system',
      };
      activeWin.setBackgroundColor.mockClear();
      const appliedNonMac = applyWindowTheme(
        { theme: 'dark', backgroundColor: '#09090b' },
        { nativeTheme: nonMacNativeTheme, windows: [activeWin], platform: nonMacPlatform },
      );
      expect(appliedNonMac).toEqual({ theme: 'dark', backgroundColor: '#09090b' });
      expect(nonMacNativeTheme.themeSource).toBe('system');
      expect(activeWin.setBackgroundColor).toHaveBeenCalledWith('#09090b');
    }

    // Invalid payloads are rejected as strict no-ops
    activeWin.setBackgroundColor.mockClear();
    expect(
      applyWindowTheme(
        { theme: 'bogus', backgroundColor: '#000000' },
        { nativeTheme, windows: [activeWin], platform: 'darwin' },
      ),
    ).toBeNull();
    expect(nativeTheme.themeSource).toBe('light');
    expect(activeWin.setBackgroundColor).not.toHaveBeenCalled();
  });

  it('notifies fullscreen changes only to live windows and exposes preload fullscreen + theme APIs safely', async () => {
    const send = vi.fn();
    expect(
      notifyWindowFullScreenChange({ isDestroyed: () => false, webContents: { send } }, true),
    ).toBe(true);
    expect(send).toHaveBeenLastCalledWith(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE_EVENT, true);

    expect(
      notifyWindowFullScreenChange({ isDestroyed: () => false, webContents: { send } }, false),
    ).toBe(true);
    expect(send).toHaveBeenLastCalledWith(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE_EVENT, false);

    expect(
      notifyWindowFullScreenChange({ isDestroyed: () => true, webContents: { send } }, true),
    ).toBe(false);
    expect(notifyWindowFullScreenChange(null, true)).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);

    // Verify preload bridge exposes setWindowTheme, getWindowFullScreen, and onFullScreenChange with unsubscribe
    const exposed: Record<string, unknown> = {};
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const invokeMock = vi.fn(async (channel: string) => {
      if (channel === IPC_CHANNELS.WINDOW_GET_FULLSCREEN) return true;
      return undefined;
    });
    const onMock = vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(listener);
      listeners.set(channel, set);
    });
    const removeListenerMock = vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      listeners.get(channel)?.delete(listener);
    });

    vi.resetModules();
    vi.doMock('electron', () => ({
      contextBridge: {
        exposeInMainWorld: (key: string, value: unknown) => {
          exposed[key] = value;
        },
      },
      ipcRenderer: {
        invoke: invokeMock,
        on: onMock,
        removeListener: removeListenerMock,
      },
      webUtils: {
        getPathForFile: vi.fn(() => ''),
      },
    }));

    try {
      await import('../src/preload/index.js');
      const bridge = exposed.twentyFourHours as TwentyFourHoursBridge;
      expect(bridge).toBeDefined();

      // Valid setWindowTheme forwards sanitized payload
      await bridge.setWindowTheme({ theme: 'dark', backgroundColor: ' #232a2e ' });
      expect(invokeMock).toHaveBeenCalledWith(IPC_CHANNELS.WINDOW_SET_THEME, {
        theme: 'dark',
        backgroundColor: '#232a2e',
      });

      // Invalid setWindowTheme is rejected in preload before invoking IPC
      invokeMock.mockClear();
      await bridge.setWindowTheme({ theme: 'system' as 'dark' });
      expect(invokeMock).not.toHaveBeenCalled();

      // getWindowFullScreen queries WINDOW_GET_FULLSCREEN
      await expect(bridge.getWindowFullScreen()).resolves.toBe(true);
      expect(invokeMock).toHaveBeenCalledWith(IPC_CHANNELS.WINDOW_GET_FULLSCREEN);

      // onFullScreenChange forwards events and unsubscribes cleanly
      const seen: boolean[] = [];
      const unsubscribe = bridge.onFullScreenChange((fs) => seen.push(fs));
      expect(onMock).toHaveBeenCalledWith(
        IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE_EVENT,
        expect.any(Function),
      );

      for (const fn of listeners.get(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE_EVENT) ?? []) {
        fn({}, true);
        fn({}, false);
      }
      expect(seen).toEqual([true, false]);

      unsubscribe();
      expect(removeListenerMock).toHaveBeenCalledWith(
        IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE_EVENT,
        expect.any(Function),
      );
      expect(listeners.get(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE_EVENT)?.size ?? 0).toBe(0);
    } finally {
      vi.doUnmock('electron');
      vi.resetModules();
    }
  });
});
