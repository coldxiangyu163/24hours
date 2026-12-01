import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    name: '24hours',
    isPackaged: false,
    getPath: vi.fn(() => tmpdir()),
    getLoginItemSettings: vi.fn(() => ({ openAtLogin: false, wasOpenedAtLogin: false })),
    setLoginItemSettings: vi.fn(),
  },
  screen: {
    getAllDisplays: vi.fn(() => []),
    getPrimaryDisplay: vi.fn(() => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } })),
  },
}));

import {
  HIDDEN_LAUNCH_ARG,
  applyLaunchAtLoginSetting,
  buildLinuxAutostartDesktopEntry,
  escapeDesktopExecArg,
  resolveLinuxAutostartDesktopPath,
  resolveLinuxAutostartExecPath,
  shouldStartHidden,
} from '../src/main/autoLaunch.js';
import {
  DEFAULT_DESKTOP_CONFIG,
  applyDesktopPreferencesPatch,
  loadDesktopConfig,
  saveDesktopConfig,
} from '../src/main/config.js';
import {
  RENDERER_CRASH_MAX_RECOVERIES,
  RENDERER_CRASH_WINDOW_MS,
  RendererCrashRecovery,
} from '../src/main/crashRecovery.js';
import { shouldQuitOnAllWindowsClosed } from '../src/main/tray.js';

describe('Cross-platform auto-launch, --hidden detection & desktop config launchAtLogin', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), '24h-autolaunch-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('defaults launchAtLogin to false and persists true/false across save/load cycles', () => {
    const configPath = join(tempDir, 'desktop-config.json');
    expect(DEFAULT_DESKTOP_CONFIG.launchAtLogin).toBe(false);
    expect(loadDesktopConfig(configPath).launchAtLogin).toBe(false);

    // Legacy config without launchAtLogin defaults to false
    writeFileSync(
      configPath,
      JSON.stringify({
        daemon: { mode: 'local', host: '127.0.0.1', port: 24042 },
        minimizeToTrayOnClose: true,
        suspendWindowInTray: true,
      }),
      'utf8',
    );
    expect(loadDesktopConfig(configPath).launchAtLogin).toBe(false);

    saveDesktopConfig({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), launchAtLogin: true }, configPath);
    expect(loadDesktopConfig(configPath).launchAtLogin).toBe(true);

    saveDesktopConfig({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), launchAtLogin: false }, configPath);
    expect(loadDesktopConfig(configPath).launchAtLogin).toBe(false);
  });

  it('configures macOS and Windows login items with openAsHidden and --hidden via mocked API', () => {
    const setLoginItemSettings = vi.fn();

    applyLaunchAtLoginSetting(true, { platform: 'darwin', setLoginItemSettings });
    expect(setLoginItemSettings).toHaveBeenLastCalledWith({
      openAtLogin: true,
      openAsHidden: true,
      args: [HIDDEN_LAUNCH_ARG],
    });

    applyLaunchAtLoginSetting(false, { platform: 'win32', setLoginItemSettings });
    expect(setLoginItemSettings).toHaveBeenLastCalledWith({
      openAtLogin: false,
      openAsHidden: true,
      args: [HIDDEN_LAUNCH_ARG],
    });

    const failingSetter = vi.fn(() => {
      throw new Error('EPERM: access denied');
    });
    expect(() =>
      applyLaunchAtLoginSetting(true, { platform: 'darwin', setLoginItemSettings: failingSetter }),
    ).toThrow(/Failed to update system login item settings: EPERM: access denied/);
  });

  it('writes and deletes Linux XDG autostart .desktop entry in isolated temp XDG dir and prioritizes APPIMAGE', () => {
    const xdgDir = join(tempDir, 'xdg-config');
    const homeDir = join(tempDir, 'fake-home');
    const expectedPath = resolveLinuxAutostartDesktopPath({ XDG_CONFIG_HOME: xdgDir }, homeDir);
    expect(expectedPath).toBe(join(xdgDir, 'autostart', '24hours.desktop'));

    // Default fallback uses <homeDir>/.config/autostart/24hours.desktop when XDG_CONFIG_HOME is unset or relative
    expect(resolveLinuxAutostartDesktopPath({}, homeDir)).toBe(
      join(homeDir, '.config', 'autostart', '24hours.desktop'),
    );
    expect(resolveLinuxAutostartDesktopPath({ XDG_CONFIG_HOME: 'relative/config' }, homeDir)).toBe(
      join(homeDir, '.config', 'autostart', '24hours.desktop'),
    );

    // Packaged AppImage path (including spaces and '%') takes priority over process.execPath and is safely escaped
    const appImagePath = '/opt/My Apps/100% Stable/24hours-0.1.0.AppImage';
    expect(resolveLinuxAutostartExecPath({ APPIMAGE: appImagePath }, '/tmp/.mount_24h/24hours')).toBe(
      appImagePath,
    );
    expect(escapeDesktopExecArg('/usr/bin/24hours')).toBe('/usr/bin/24hours');
    expect(escapeDesktopExecArg(appImagePath)).toBe('"/opt/My Apps/100%% Stable/24hours-0.1.0.AppImage"');
    expect(() => escapeDesktopExecArg('/bad\nExec=evil')).toThrow(/newlines or NUL/);

    applyLaunchAtLoginSetting(true, {
      platform: 'linux',
      env: { XDG_CONFIG_HOME: xdgDir, APPIMAGE: appImagePath },
      homeDir,
      execPath: '/tmp/.mount_24h/24hours',
    });

    expect(existsSync(expectedPath)).toBe(true);
    const content = readFileSync(expectedPath, 'utf8');
    expect(content).toBe(buildLinuxAutostartDesktopEntry(appImagePath));
    expect(content).toContain('[Desktop Entry]');
    expect(content).toContain('Name=24hours');
    expect(content).toContain('Exec="/opt/My Apps/100%% Stable/24hours-0.1.0.AppImage" --hidden');
    expect(content).toContain('X-GNOME-Autostart-enabled=true');

    // Disabling removes the .desktop file cleanly and is idempotent
    applyLaunchAtLoginSetting(false, {
      platform: 'linux',
      env: { XDG_CONFIG_HOME: xdgDir },
      homeDir,
    });
    expect(existsSync(expectedPath)).toBe(false);
    expect(() =>
      applyLaunchAtLoginSetting(false, {
        platform: 'linux',
        env: { XDG_CONFIG_HOME: xdgDir },
        homeDir,
      }),
    ).not.toThrow();

    // Non-AppImage Linux falls back to execPath
    applyLaunchAtLoginSetting(true, {
      platform: 'linux',
      env: { XDG_CONFIG_HOME: xdgDir },
      homeDir,
      execPath: '/usr/bin/24hours',
    });
    expect(readFileSync(expectedPath, 'utf8')).toContain('Exec=/usr/bin/24hours --hidden');

    // Write failure when XDG_CONFIG_HOME is blocked by a regular file throws a clear error
    const blockingFile = join(tempDir, 'not-a-directory');
    writeFileSync(blockingFile, 'blocker', 'utf8');
    expect(() =>
      applyLaunchAtLoginSetting(true, {
        platform: 'linux',
        env: { XDG_CONFIG_HOME: blockingFile },
        homeDir,
        execPath: '/usr/bin/24hours',
      }),
    ).toThrow(/Failed to write Linux autostart entry/);
  });

  it('never touches OS login items unless launchAtLogin is explicitly patched, and preserves other saved prefs on failure', () => {
    const configPath = join(tempDir, 'prefs-atomic.json');
    const applyLaunchAtLogin = vi.fn();
    let current = structuredClone(DEFAULT_DESKTOP_CONFIG);

    // Non-autostart preference patch must NEVER invoke applyLaunchAtLogin
    const localeResult = applyDesktopPreferencesPatch(current, { locale: 'zh-CN' }, {
      saveConfig: (next) => {
        current = next;
        saveDesktopConfig(next, configPath);
      },
      applyLaunchAtLogin,
    });
    expect(applyLaunchAtLogin).not.toHaveBeenCalled();
    expect(localeResult.config.locale).toBe('zh-CN');
    expect(loadDesktopConfig(configPath).locale).toBe('zh-CN');

    // Combined patch where applyLaunchAtLogin fails must still preserve other prefs and keep launchAtLogin unchanged
    const failingAutoLaunch = vi.fn(() => {
      throw new Error('OS autostart denied');
    });
    expect(() =>
      applyDesktopPreferencesPatch(
        current,
        { minimizeToTrayOnClose: false, launchAtLogin: true },
        {
          saveConfig: (next) => {
            current = next;
            saveDesktopConfig(next, configPath);
          },
          applyLaunchAtLogin: failingAutoLaunch,
        },
      ),
    ).toThrow('OS autostart denied');
    expect(failingAutoLaunch).toHaveBeenCalledExactlyOnceWith(true);
    const afterFailure = loadDesktopConfig(configPath);
    expect(afterFailure.minimizeToTrayOnClose).toBe(false);
    expect(afterFailure.launchAtLogin).toBe(false);

    // Succeeding launchAtLogin patch persists launchAtLogin: true
    const okResult = applyDesktopPreferencesPatch(current, { launchAtLogin: true }, {
      saveConfig: (next) => {
        current = next;
        saveDesktopConfig(next, configPath);
      },
      applyLaunchAtLogin,
    });
    expect(applyLaunchAtLogin).toHaveBeenCalledExactlyOnceWith(true);
    expect(okResult.config.launchAtLogin).toBe(true);
    expect(loadDesktopConfig(configPath).launchAtLogin).toBe(true);
  });

  it('detects --hidden flag on all platforms and macOS login-item hidden/login launch flags', () => {
    expect(shouldStartHidden({ argv: ['24hours', '--hidden'], platform: 'linux' })).toBe(true);
    expect(shouldStartHidden({ argv: ['24hours', '--hidden'], platform: 'win32' })).toBe(true);
    expect(
      shouldStartHidden({
        argv: ['24hours'],
        platform: 'linux',
        getLoginItemSettings: () => ({ wasOpenedAsHidden: true, wasOpenedAtLogin: true }),
      }),
    ).toBe(false);
    expect(
      shouldStartHidden({
        argv: ['24hours'],
        platform: 'darwin',
        getLoginItemSettings: () => ({ wasOpenedAsHidden: true }),
      }),
    ).toBe(true);
    expect(
      shouldStartHidden({
        argv: ['24hours'],
        platform: 'darwin',
        getLoginItemSettings: () => ({ wasOpenedAtLogin: true }),
      }),
    ).toBe(true);
    expect(
      shouldStartHidden({
        argv: ['24hours'],
        platform: 'darwin',
        getLoginItemSettings: () => ({ wasOpenedAsHidden: false, wasOpenedAtLogin: false }),
      }),
    ).toBe(false);
  });
});

describe('RendererCrashRecovery & window-all-closed coordination', () => {
  it('ignores clean-exit, killed, and quitting events without consuming recovery quota', () => {
    const recovery = new RendererCrashRecovery();
    expect(recovery.evaluate({ reason: 'clean-exit', isQuitting: false, nowMs: 1_000 })).toEqual({
      action: 'ignore',
      reason: 'clean-exit',
    });
    expect(recovery.evaluate({ reason: 'killed', isQuitting: false, nowMs: 2_000 })).toEqual({
      action: 'ignore',
      reason: 'killed',
    });
    expect(recovery.evaluate({ reason: 'crashed', isQuitting: true, nowMs: 3_000 })).toEqual({
      action: 'ignore',
      reason: 'quitting',
    });

    // Full 3-attempt quota still intact
    expect(recovery.evaluate({ reason: 'crashed', isQuitting: false, nowMs: 4_000 })).toMatchObject({
      action: 'recover',
      attempt: 1,
      maxAttempts: RENDERER_CRASH_MAX_RECOVERIES,
    });
  });

  it('allows up to 3 automatic recoveries in a 5-minute rolling window, gives up on the 4th, and recovers again after window slides', () => {
    const recovery = new RendererCrashRecovery();
    const t0 = 1_000_000;

    expect(recovery.evaluate({ reason: 'crashed', isQuitting: false, nowMs: t0 })).toMatchObject({
      action: 'recover',
      attempt: 1,
    });
    expect(recovery.evaluate({ reason: 'oom', isQuitting: false, nowMs: t0 + 60_000 })).toMatchObject({
      action: 'recover',
      attempt: 2,
    });
    expect(
      recovery.evaluate({ reason: 'abnormal-exit', isQuitting: false, nowMs: t0 + 120_000 }),
    ).toMatchObject({
      action: 'recover',
      attempt: 3,
    });

    // 4th crash within 5 minutes -> stops crash loop
    expect(
      recovery.evaluate({ reason: 'crashed', isQuitting: false, nowMs: t0 + 180_000 }),
    ).toEqual({
      action: 'give_up',
      attemptsInWindow: 3,
      maxAttempts: 3,
      windowMs: RENDERER_CRASH_WINDOW_MS,
    });

    // Once t0 falls outside the 5-minute rolling window, automatic recovery is permitted again
    expect(
      recovery.evaluate({
        reason: 'crashed',
        isQuitting: false,
        nowMs: t0 + RENDERER_CRASH_WINDOW_MS + 1,
      }),
    ).toMatchObject({
      action: 'recover',
      attempt: 3,
    });
  });

  it('prevents window-all-closed from quitting during renderer crash recovery or hidden tray start', () => {
    expect(
      shouldQuitOnAllWindowsClosed({
        platform: 'linux',
        isQuitting: false,
        hasTray: false,
        isWindowSuspendedInTray: false,
        isRecoveringWindow: true,
      }),
    ).toBe(false);
    expect(
      shouldQuitOnAllWindowsClosed({
        platform: 'win32',
        isQuitting: false,
        hasTray: true,
        isWindowSuspendedInTray: true,
      }),
    ).toBe(false);
    expect(
      shouldQuitOnAllWindowsClosed({
        platform: 'linux',
        isQuitting: true,
        hasTray: true,
        isWindowSuspendedInTray: true,
        isRecoveringWindow: true,
      }),
    ).toBe(true);
  });
});
