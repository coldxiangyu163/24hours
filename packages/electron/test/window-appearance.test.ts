import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WINDOW_BACKGROUND_COLORS,
  MACOS_TRAFFIC_LIGHT_POSITION,
  WINDOWS_TITLE_BAR_OVERLAY_COLOR,
  WINDOWS_TITLE_BAR_OVERLAY_HEIGHT,
  WINDOWS_TITLE_BAR_OVERLAY_SYMBOL_COLORS,
  applyWindowTheme,
  getWindowTitleBarOptions,
  getWindowsTitleBarOverlay,
  normalizeWindowBackgroundColor,
  notifyWindowFullScreenChange,
  parseWindowThemePayload,
} from '../src/main/windowAppearance.js';
import { IPC_CHANNELS, type TwentyFourHoursBridge } from '../src/shared/ipc.js';

describe('Platform integrated titlebar options (macOS hiddenInset & Windows titleBarOverlay), native theme sync, and fullscreen IPC helpers', () => {
  it('returns hiddenInset on darwin, 40px transparent titleBarOverlay on win32, and {} on linux/other platforms', () => {
    const macOpts = getWindowTitleBarOptions('darwin');
    expect(macOpts).toEqual({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 14, y: 13 },
    });
    expect('trafficLightPosition' in macOpts && macOpts.trafficLightPosition).toEqual(
      MACOS_TRAFFIC_LIGHT_POSITION,
    );
    expect('trafficLightPosition' in macOpts && macOpts.trafficLightPosition).not.toBe(
      MACOS_TRAFFIC_LIGHT_POSITION,
    );

    const winDefaultOpts = getWindowTitleBarOptions('win32');
    expect(winDefaultOpts).toEqual({
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: WINDOWS_TITLE_BAR_OVERLAY_COLOR,
        symbolColor: WINDOWS_TITLE_BAR_OVERLAY_SYMBOL_COLORS.dark,
        height: WINDOWS_TITLE_BAR_OVERLAY_HEIGHT,
      },
    });
    expect(WINDOWS_TITLE_BAR_OVERLAY_COLOR).toBe('#00000000');
    expect(WINDOWS_TITLE_BAR_OVERLAY_HEIGHT).toBe(40);

    const winLightOpts = getWindowTitleBarOptions('win32', {
      theme: 'light',
      backgroundColor: '#F1EDD8',
    });
    expect(winLightOpts).toEqual({
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: WINDOWS_TITLE_BAR_OVERLAY_COLOR,
        symbolColor: WINDOWS_TITLE_BAR_OVERLAY_SYMBOL_COLORS.light,
        height: 40,
      },
    });

    expect(getWindowsTitleBarOverlay('dark', '#16161e')).toEqual({
      color: '#16161e',
      symbolColor: '#ececef',
      height: 40,
    });
    expect(getWindowsTitleBarOverlay('light', 'not-a-color')).toEqual({
      color: WINDOWS_TITLE_BAR_OVERLAY_COLOR,
      symbolColor: '#09090b',
      height: 40,
    });

    for (const platform of ['linux', 'freebsd'] as const) {
      const opts = getWindowTitleBarOptions(platform);
      expect(opts).toEqual({});
      expect('titleBarStyle' in opts).toBe(false);
      expect('trafficLightPosition' in opts).toBe(false);
      expect('titleBarOverlay' in opts).toBe(false);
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
    expect(DEFAULT_WINDOW_BACKGROUND_COLORS).toEqual({
      dark: '#121316',
      light: '#f5f5f7',
    });
    expect(parseWindowThemePayload({ theme: 'dark' })).toEqual({
      theme: 'dark',
      backgroundColor: '#121316',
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

  it('syncs nativeTheme.themeSource on darwin & win32, updates win32 titleBarOverlay safely, and leaves linux nativeTheme untouched', () => {
    const nativeTheme: { themeSource: 'system' | 'light' | 'dark' } = { themeSource: 'system' };
    const activeWin = {
      isDestroyed: () => false,
      setBackgroundColor: vi.fn(),
      setTitleBarOverlay: vi.fn(),
    };
    const destroyedWin = {
      isDestroyed: () => true,
      setBackgroundColor: vi.fn(),
      setTitleBarOverlay: vi.fn(),
    };
    const throwingWin = {
      isDestroyed: () => false,
      setBackgroundColor: vi.fn(() => {
        throw new Error('unsupported');
      }),
      setTitleBarOverlay: vi.fn(() => {
        throw new Error('overlay unsupported');
      }),
    };
    const noOverlayWin = {
      isDestroyed: () => false,
      setBackgroundColor: vi.fn(),
    };

    // 1. On macOS (darwin): updates nativeTheme.themeSource & backgroundColor, NEVER calls setTitleBarOverlay
    const appliedDarkMac = applyWindowTheme(
      { theme: 'dark', backgroundColor: '#16161e' },
      { nativeTheme, windows: [activeWin, destroyedWin, throwingWin, null], platform: 'darwin' },
    );
    expect(appliedDarkMac).toEqual({ theme: 'dark', backgroundColor: '#16161e' });
    expect(nativeTheme.themeSource).toBe('dark');
    expect(activeWin.setBackgroundColor).toHaveBeenCalledWith('#16161e');
    expect(activeWin.setTitleBarOverlay).not.toHaveBeenCalled();
    expect(destroyedWin.setBackgroundColor).not.toHaveBeenCalled();
    expect(throwingWin.setBackgroundColor).toHaveBeenCalledWith('#16161e');
    expect(throwingWin.setTitleBarOverlay).not.toHaveBeenCalled();

    const appliedLightMac = applyWindowTheme(
      { theme: 'light' },
      { nativeTheme, windows: [activeWin], platform: 'darwin' },
    );
    expect(appliedLightMac).toEqual({ theme: 'light', backgroundColor: '#f5f5f7' });
    expect(nativeTheme.themeSource).toBe('light');
    expect(activeWin.setBackgroundColor).toHaveBeenLastCalledWith('#f5f5f7');
    expect(activeWin.setTitleBarOverlay).not.toHaveBeenCalled();

    // 2. On Windows (win32): updates nativeTheme.themeSource, backgroundColor, AND transparent setTitleBarOverlay with dark/light contrast symbolColor
    const winNativeTheme: { themeSource: 'system' | 'light' | 'dark' } = { themeSource: 'system' };
    activeWin.setBackgroundColor.mockClear();
    activeWin.setTitleBarOverlay.mockClear();
    throwingWin.setBackgroundColor.mockClear();
    throwingWin.setTitleBarOverlay.mockClear();

    const appliedDarkWin = applyWindowTheme(
      { theme: 'dark', backgroundColor: '#232a2e' },
      {
        nativeTheme: winNativeTheme,
        windows: [activeWin, destroyedWin, throwingWin, noOverlayWin, null],
        platform: 'win32',
      },
    );
    expect(appliedDarkWin).toEqual({ theme: 'dark', backgroundColor: '#232a2e' });
    expect(winNativeTheme.themeSource).toBe('dark');
    expect(activeWin.setBackgroundColor).toHaveBeenLastCalledWith('#232a2e');
    expect(activeWin.setTitleBarOverlay).toHaveBeenLastCalledWith({
      color: WINDOWS_TITLE_BAR_OVERLAY_COLOR,
      symbolColor: WINDOWS_TITLE_BAR_OVERLAY_SYMBOL_COLORS.dark,
      height: 40,
    });
    expect(destroyedWin.setTitleBarOverlay).not.toHaveBeenCalled();
    expect(throwingWin.setTitleBarOverlay).toHaveBeenCalledWith({
      color: WINDOWS_TITLE_BAR_OVERLAY_COLOR,
      symbolColor: WINDOWS_TITLE_BAR_OVERLAY_SYMBOL_COLORS.dark,
      height: 40,
    });
    expect(noOverlayWin.setBackgroundColor).toHaveBeenLastCalledWith('#232a2e');

    const appliedLightWin = applyWindowTheme(
      { theme: 'light', backgroundColor: '#f1edd8' },
      {
        nativeTheme: winNativeTheme,
        windows: [activeWin],
        platform: 'win32',
      },
    );
    expect(appliedLightWin).toEqual({ theme: 'light', backgroundColor: '#f1edd8' });
    expect(winNativeTheme.themeSource).toBe('light');
    expect(activeWin.setBackgroundColor).toHaveBeenLastCalledWith('#f1edd8');
    expect(activeWin.setTitleBarOverlay).toHaveBeenLastCalledWith({
      color: WINDOWS_TITLE_BAR_OVERLAY_COLOR,
      symbolColor: WINDOWS_TITLE_BAR_OVERLAY_SYMBOL_COLORS.light,
      height: 40,
    });

    // 3. On Linux: STRICTLY keeps nativeTheme.themeSource untouched and NEVER calls setTitleBarOverlay
    const linuxNativeTheme: { themeSource: 'system' | 'light' | 'dark' } = {
      themeSource: 'system',
    };
    activeWin.setBackgroundColor.mockClear();
    activeWin.setTitleBarOverlay.mockClear();
    const appliedLinux = applyWindowTheme(
      { theme: 'dark', backgroundColor: '#09090b' },
      { nativeTheme: linuxNativeTheme, windows: [activeWin], platform: 'linux' },
    );
    expect(appliedLinux).toEqual({ theme: 'dark', backgroundColor: '#09090b' });
    expect(linuxNativeTheme.themeSource).toBe('system');
    expect(activeWin.setBackgroundColor).toHaveBeenCalledWith('#09090b');
    expect(activeWin.setTitleBarOverlay).not.toHaveBeenCalled();

    // 4. Invalid payloads are rejected as strict no-ops
    activeWin.setBackgroundColor.mockClear();
    activeWin.setTitleBarOverlay.mockClear();
    expect(
      applyWindowTheme(
        { theme: 'bogus', backgroundColor: '#000000' },
        { nativeTheme: winNativeTheme, windows: [activeWin], platform: 'win32' },
      ),
    ).toBeNull();
    expect(winNativeTheme.themeSource).toBe('light');
    expect(activeWin.setBackgroundColor).not.toHaveBeenCalled();
    expect(activeWin.setTitleBarOverlay).not.toHaveBeenCalled();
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
