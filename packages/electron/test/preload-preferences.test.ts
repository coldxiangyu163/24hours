import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type { DesktopUpdateState } from '@24hours/shared';
import {
  IPC_CHANNELS,
  type DesktopPreferences,
  type TwentyFourHoursBridge,
} from '../src/shared/ipc.js';

const { exposedBridges, invokeMock } = vi.hoisted(() => ({
  exposedBridges: new Map<string, unknown>(),
  invokeMock: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => tmpdir()),
  },
  contextBridge: {
    exposeInMainWorld: vi.fn((key: string, api: unknown) => {
      exposedBridges.set(key, api);
    }),
  },
  ipcRenderer: {
    invoke: invokeMock,
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  screen: {
    getAllDisplays: vi.fn(() => []),
    getPrimaryDisplay: vi.fn(() => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } })),
  },
  webUtils: {
    getPathForFile: vi.fn(() => ''),
  },
}));

import {
  DEFAULT_DESKTOP_CONFIG,
  applyDesktopPreferencesPatch,
  loadDesktopConfig,
  saveDesktopConfig,
  type DesktopConfig,
} from '../src/main/config.js';
import '../src/preload/index.js';

describe('Preload setDesktopPreferences launchAtLogin forwarding', () => {
  let tempDir: string;
  let configPath: string;
  let config: DesktopConfig;
  let applyLaunchAtLogin: ReturnType<typeof vi.fn<(enabled: boolean) => void>>;
  let bridge: TwentyFourHoursBridge;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), '24h-preload-prefs-'));
    configPath = join(tempDir, 'desktop-config.json');
    config = structuredClone(DEFAULT_DESKTOP_CONFIG);
    applyLaunchAtLogin = vi.fn<(enabled: boolean) => void>();
    bridge = exposedBridges.get('twentyFourHours') as TwentyFourHoursBridge;
    expect(bridge).toBeDefined();

    invokeMock.mockReset();
    invokeMock.mockImplementation(async (channel: string, patch?: Partial<DesktopPreferences>) => {
      if (channel === IPC_CHANNELS.PREFS_GET) {
        return {
          minimizeToTrayOnClose: config.minimizeToTrayOnClose,
          suspendWindowInTray: config.suspendWindowInTray,
          launchAtLogin: config.launchAtLogin,
          locale: config.locale,
        };
      }
      if (channel === IPC_CHANNELS.PREFS_SET) {
        const result = applyDesktopPreferencesPatch(config, patch, {
          saveConfig: (next) => {
            config = next;
            saveDesktopConfig(next, configPath);
          },
          applyLaunchAtLogin,
        });
        config = result.config;
        return {
          minimizeToTrayOnClose: config.minimizeToTrayOnClose,
          suspendWindowInTray: config.suspendWindowInTray,
          launchAtLogin: config.launchAtLogin,
          locale: config.locale,
        };
      }
      throw new Error(`Unexpected IPC channel: ${channel}`);
    });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('forwards boolean launchAtLogin enable/disable through real preload to PREFS_SET and propagates OS failures', async () => {
    // Non-autostart patch strips invalid launchAtLogin and never invokes applyLaunchAtLogin
    await bridge.setDesktopPreferences({
      locale: 'zh-CN',
      launchAtLogin: 'yes' as unknown as boolean,
    });
    expect(invokeMock).toHaveBeenLastCalledWith(IPC_CHANNELS.PREFS_SET, { locale: 'zh-CN' });
    expect(applyLaunchAtLogin).not.toHaveBeenCalled();

    // Enable launchAtLogin -> forwarded verbatim and persisted
    const enabled = await bridge.setDesktopPreferences({ launchAtLogin: true });
    expect(invokeMock).toHaveBeenLastCalledWith(IPC_CHANNELS.PREFS_SET, { launchAtLogin: true });
    expect(applyLaunchAtLogin).toHaveBeenCalledExactlyOnceWith(true);
    expect(enabled.launchAtLogin).toBe(true);
    expect(loadDesktopConfig(configPath).launchAtLogin).toBe(true);

    // Disable launchAtLogin -> forwarded verbatim and persisted
    const disabled = await bridge.setDesktopPreferences({ launchAtLogin: false });
    expect(invokeMock).toHaveBeenLastCalledWith(IPC_CHANNELS.PREFS_SET, { launchAtLogin: false });
    expect(applyLaunchAtLogin).toHaveBeenLastCalledWith(false);
    expect(disabled.launchAtLogin).toBe(false);
    expect(loadDesktopConfig(configPath).launchAtLogin).toBe(false);

    // Failure during OS login-item update rejects through preload without corrupting other prefs
    applyLaunchAtLogin.mockImplementationOnce(() => {
      throw new Error('OS login item denied');
    });
    await expect(
      bridge.setDesktopPreferences({ minimizeToTrayOnClose: false, launchAtLogin: true }),
    ).rejects.toThrow('OS login item denied');
    expect(loadDesktopConfig(configPath)).toMatchObject({
      minimizeToTrayOnClose: false,
      launchAtLogin: false,
      locale: 'zh-CN',
    });
  });

  it('exposes update state, explicit actions and a removable state subscription', async () => {
    const state: DesktopUpdateState = {
      currentVersion: '1.0.0', source: 'appimage', canAutoUpdate: true,
      policy: 'notify', status: 'available',
      release: { version: '1.1.0', url: 'https://github.com/coldxiangyu163/24hours/releases/tag/v1.1.0' },
    };
    invokeMock.mockResolvedValue(state);
    expect(await bridge.getUpdateState()).toEqual(state);
    expect(invokeMock).toHaveBeenLastCalledWith(IPC_CHANNELS.UPDATE_GET_STATE);
    await bridge.checkForUpdates();
    expect(invokeMock).toHaveBeenLastCalledWith(IPC_CHANNELS.UPDATE_CHECK);
    await bridge.setUpdatePolicy('off');
    expect(invokeMock).toHaveBeenLastCalledWith(IPC_CHANNELS.UPDATE_SET_POLICY, 'off');
    await bridge.ignoreUpdate('1.1.0');
    expect(invokeMock).toHaveBeenLastCalledWith(IPC_CHANNELS.UPDATE_IGNORE, '1.1.0');
    await bridge.downloadUpdate();
    expect(invokeMock).toHaveBeenLastCalledWith(IPC_CHANNELS.UPDATE_DOWNLOAD);
    await bridge.installUpdate();
    expect(invokeMock).toHaveBeenLastCalledWith(IPC_CHANNELS.UPDATE_INSTALL, false);
    await bridge.installUpdate(true);
    expect(invokeMock).toHaveBeenLastCalledWith(IPC_CHANNELS.UPDATE_INSTALL, true);

    const callback = vi.fn();
    const unsubscribe = bridge.onUpdateStateChange(callback);
    const listener = vi.mocked(ipcRenderer.on).mock.calls.findLast(([channel]) => channel === IPC_CHANNELS.UPDATE_STATE_CHANGE_EVENT)?.[1];
    expect(listener).toBeDefined();
    listener!({} as IpcRendererEvent, state);
    expect(callback).toHaveBeenCalledExactlyOnceWith(state);
    unsubscribe();
    expect(ipcRenderer.removeListener).toHaveBeenLastCalledWith(IPC_CHANNELS.UPDATE_STATE_CHANGE_EVENT, listener);
  });
});
