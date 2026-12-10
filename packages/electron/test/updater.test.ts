import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppUpdater } from 'electron-updater';
import type {
  DesktopUpdatePolicy,
  DesktopUpdateSource,
  DesktopUpdateWorkingPane,
} from '@24hours/shared';
import {
  buildLinuxAutostartDesktopEntry,
  migrateLinuxAppImageLaunchers,
  resolveLinuxAutostartDesktopPath,
} from '../src/main/autoLaunch.js';
import {
  DesktopUpdater,
  detectDesktopUpdateCapability,
  listLocalWorkingPanes,
} from '../src/main/updater.js';

vi.mock('electron', () => ({ app: { isPackaged: true } }));

const services: DesktopUpdater[] = [];
const releaseApi = 'https://api.github.com/repos/coldxiangyu163/24hours/releases/latest';
const releasePage = 'https://github.com/coldxiangyu163/24hours/releases/tag/';
const checkInterval = 12 * 60 * 60 * 1000;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status });
}

function fixture(options: {
  source?: DesktopUpdateSource;
  currentVersion?: string;
  policy?: DesktopUpdatePolicy;
  ignoredVersion?: string;
  onAppImageFilenameUpdated?: (path: string) => void;
} = {}) {
  const source = options.source ?? 'deb';
  const backend = Object.assign(new EventEmitter(), {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    autoRunAppAfterInstall: false,
    allowPrerelease: true,
    allowDowngrade: true,
    requestHeaders: null as AppUpdater['requestHeaders'],
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.10.0' } })),
    downloadUpdate: vi.fn(async () => ['update-file']),
    quitAndInstall: vi.fn(),
  });
  const request = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({ tag_name: 'v1.10.0' }));
  const savePreferences = vi.fn();
  const getNativeUpdater = vi.fn(async () => backend as unknown as AppUpdater);
  const listWorkingPanes = vi.fn(async (): Promise<DesktopUpdateWorkingPane[]> => []);
  const install = vi.fn(async (quitAndInstall: () => void) => quitAndInstall());
  const onStateChange = vi.fn();
  const updater = new DesktopUpdater({
    currentVersion: options.currentVersion ?? '1.9.0',
    capability: { source, canAutoUpdate: source === 'appimage' || source === 'nsis' },
    preferences: { updatePolicy: options.policy ?? 'notify', ignoredVersion: options.ignoredVersion },
    savePreferences,
    getNativeUpdater,
    listWorkingPanes,
    onAppImageFilenameUpdated: options.onAppImageFilenameUpdated,
    install,
    onStateChange,
    request,
  });
  services.push(updater);
  return { updater, backend, request, savePreferences, getNativeUpdater, listWorkingPanes, install, onStateChange };
}

afterEach(() => {
  for (const updater of services.splice(0)) updater.dispose();
  vi.useRealTimers();
});

describe('desktop update capabilities', () => {
  const baseEnvironment = {
    isPackaged: true,
    resourcesPath: '/fixture/resources',
    executablePath: '/fixture/24hours.exe',
    env: {},
  };

  it.each([
    { platform: 'linux', appImage: 'image', metadata: true, uninstaller: false, source: 'appimage', auto: true },
    { platform: 'linux', appImage: 'image', metadata: false, uninstaller: false, source: 'appimage', auto: false },
    { platform: 'linux', appImage: '', metadata: true, uninstaller: false, source: 'deb', auto: false },
    { platform: 'darwin', appImage: '', metadata: true, uninstaller: false, source: 'macos', auto: false },
    { platform: 'win32', appImage: '', metadata: true, uninstaller: true, source: 'nsis', auto: true },
    { platform: 'win32', appImage: '', metadata: false, uninstaller: true, source: 'nsis', auto: false },
    { platform: 'win32', appImage: '', metadata: true, uninstaller: false, source: 'zip', auto: false },
  ] as const)('classifies $platform $source with auto=$auto', (sample) => {
    const capability = detectDesktopUpdateCapability({
      ...baseEnvironment,
      platform: sample.platform,
      env: { APPIMAGE: sample.appImage },
    }, (path) => path.endsWith('app-update.yml') ? sample.metadata : sample.uninstaller);
    expect(capability).toMatchObject({ source: sample.source, canAutoUpdate: sample.auto });
    if (sample.source === 'macos') {
      expect(capability.postInstallCommand).toBe('xattr -cr "/Applications/24hours.app"');
      expect(capability.upgradeCommand).toContain('--format dmg');
    }
    if (sample.source === 'zip') expect(capability.upgradeCommand).toContain('-Format zip');
    if (sample.source === 'deb') expect(capability.upgradeCommand).toContain('--format deb');
  });

  it('never enables native updates for source builds or Windows portable executables', () => {
    const exists = vi.fn(() => true);
    expect(detectDesktopUpdateCapability({
      ...baseEnvironment, isPackaged: false, platform: 'linux', env: { APPIMAGE: 'image' },
    }, exists)).toMatchObject({ source: 'source', canAutoUpdate: false });
    expect(exists).not.toHaveBeenCalled();
    expect(detectDesktopUpdateCapability({
      ...baseEnvironment, platform: 'win32', env: { PORTABLE_EXECUTABLE_FILE: 'portable.exe' },
    }, exists)).toMatchObject({ source: 'zip', canAutoUpdate: false });
  });
});

describe('desktop update controller', () => {
  it.each([
    ['1.9.0', 'v1.10.0', 'available'],
    ['1.10.0', 'v1.9.0', 'up-to-date'],
    ['1.10.0', 'v1.10.0', 'up-to-date'],
    ['1.10.0-beta.2', 'v1.10.0', 'available'],
  ] as const)('compares %s with release %s using semver', async (currentVersion, tag, status) => {
    const { updater, request, getNativeUpdater } = fixture({ currentVersion });
    request.mockResolvedValueOnce(jsonResponse({ tag_name: tag, html_url: 'https://untrusted.invalid/' }));
    const state = await updater.checkForUpdates();
    expect(state.status).toBe(status);
    if (status === 'available') expect(state.release?.url).toBe(`${releasePage}${tag}`);
    else expect(state.release).toBeUndefined();
    expect(request).toHaveBeenCalledExactlyOnceWith(releaseApi, expect.objectContaining({
      headers: { Accept: 'application/vnd.github+json' }, redirect: 'error',
    }));
    expect(getNativeUpdater).not.toHaveBeenCalled();
  });

  it('keeps source builds and policy off out of background checks while allowing manual checks', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const disabled = fixture({ policy: 'off' });
    const source = fixture({ source: 'source' });
    disabled.updater.start();
    source.updater.start();
    await vi.advanceTimersByTimeAsync(checkInterval);
    expect(disabled.request).not.toHaveBeenCalled();
    expect(source.request).not.toHaveBeenCalled();
    expect((await source.updater.checkForUpdates()).status).toBe('available');
    expect((await disabled.updater.checkForUpdates()).status).toBe('available');

    disabled.updater.setPolicy('notify');
    await disabled.updater.checkForUpdates(false);
    expect(disabled.request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(checkInterval);
    expect(disabled.request).toHaveBeenCalledTimes(3);
    disabled.updater.setPolicy('off');
    await vi.advanceTimersByTimeAsync(checkInterval);
    expect(disabled.request).toHaveBeenCalledTimes(3);
    expect(source.request).toHaveBeenCalledTimes(1);
    expect(disabled.savePreferences).toHaveBeenLastCalledWith({ updatePolicy: 'off', ignoredVersion: undefined });
  });

  it('preserves the ignored version and offers subsequent releases', async () => {
    const { updater, request, savePreferences } = fixture({ ignoredVersion: 'v1.8.0' });
    await updater.checkForUpdates();
    expect(updater.ignoreUpdate('v1.10.0').ignoredVersion).toBe('1.10.0');
    expect(savePreferences).toHaveBeenCalledExactlyOnceWith({ updatePolicy: 'notify', ignoredVersion: '1.10.0' });
    expect(() => updater.ignoreUpdate('1.9.0')).toThrow('no longer available');
    request.mockResolvedValueOnce(jsonResponse({ tag_name: 'v1.11.0' }));
    expect(await updater.checkForUpdates()).toMatchObject({
      status: 'available', ignoredVersion: '1.10.0', release: { version: '1.11.0' },
    });
  });

  it('reports failed release requests and retries without clearing preferences', async () => {
    const { updater, request } = fixture({ policy: 'off', ignoredVersion: '1.8.0' });
    request.mockRejectedValueOnce(new Error('offline'));
    expect(await updater.checkForUpdates()).toMatchObject({ status: 'error', error: 'offline', policy: 'off', ignoredVersion: '1.8.0' });
    request.mockResolvedValueOnce(jsonResponse({}, 503));
    expect(await updater.checkForUpdates()).toMatchObject({ status: 'error', error: expect.stringContaining('503') });
    expect((await updater.checkForUpdates()).status).toBe('available');
  });

  it('does not initialize or query the native updater with background checks disabled', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { updater, getNativeUpdater, backend } = fixture({ source: 'appimage', policy: 'off' });
    updater.start();
    await vi.advanceTimersByTimeAsync(checkInterval);
    expect(getNativeUpdater).not.toHaveBeenCalled();
    expect(backend.checkForUpdates).not.toHaveBeenCalled();
    expect((await updater.checkForUpdates()).status).toBe('available');
    expect(backend.checkForUpdates).toHaveBeenCalledOnce();
  });

  it.each(['appimage', 'nsis'] as const)('checks %s without automatic download or installation', async (source) => {
    const { updater, backend, request } = fixture({ source });
    expect(await updater.checkForUpdates()).toMatchObject({ status: 'available', release: { version: '1.10.0' } });
    expect(backend.autoDownload).toBe(false);
    expect(backend.autoInstallOnAppQuit).toBe(false);
    expect(backend.autoRunAppAfterInstall).toBe(true);
    expect(backend.allowPrerelease).toBe(false);
    expect(backend.allowDowngrade).toBe(false);
    expect(backend.setFeedURL).toHaveBeenCalledExactlyOnceWith({ provider: 'github', owner: 'coldxiangyu163', repo: '24hours' });
    expect(backend.requestHeaders).toEqual({ 'x-user-staging-id': '' });
    expect(backend.downloadUpdate).not.toHaveBeenCalled();
    expect(backend.quitAndInstall).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    backend.checkForUpdates.mockResolvedValueOnce({ isUpdateAvailable: false, updateInfo: { version: '1.10.0' } });
    expect((await updater.checkForUpdates()).status).toBe('up-to-date');
  });

  it('reports download failure, progress and completion with explicit retry', async () => {
    const { updater, backend, onStateChange } = fixture({ source: 'appimage' });
    await updater.checkForUpdates();
    backend.downloadUpdate.mockRejectedValueOnce(new Error('download interrupted'));
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'error', error: 'download interrupted', release: { version: '1.10.0' } });
    const started = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<string[]>();
    backend.downloadUpdate.mockImplementationOnce(() => {
      started.resolve();
      return completed.promise;
    });
    const pending = updater.downloadUpdate();
    await started.promise;
    backend.emit('download-progress', { percent: 42.7 });
    expect(onStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'downloading', progress: 43 }));
    completed.resolve(['update-file']);
    expect(await pending).toMatchObject({ status: 'downloaded', progress: 100 });
    expect(backend.quitAndInstall).not.toHaveBeenCalled();
  });

  it('returns working panes and installs only after explicit confirmation', async () => {
    const { updater, backend, install, listWorkingPanes } = fixture({ source: 'nsis' });
    const panes = [{ workspaceId: 'ws', workspaceName: 'Workspace', paneId: 'p', paneName: 'Dev' }];
    listWorkingPanes.mockResolvedValue(panes);
    expect(await updater.installUpdate()).toMatchObject({ status: 'blocked' });
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    expect(await updater.installUpdate()).toMatchObject({ status: 'confirmation-required', panes });
    expect(updater.getState().status).toBe('downloaded');
    expect(backend.quitAndInstall).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(await updater.installUpdate(true)).toEqual({ status: 'started' });
    expect(listWorkingPanes).toHaveBeenCalledTimes(2);
    expect(install).toHaveBeenCalledOnce();
    expect(backend.quitAndInstall).toHaveBeenCalledExactlyOnceWith(false, true);
  });

  it.skipIf(process.platform === 'win32').each(['default', 'custom'] as const)(
    'migrates %s AppImage installation launchers before restart, including during shutdown',
    async (layout) => {
      const root = mkdtempSync(join(tmpdir(), '24h-appimage-update-'));
      try {
        const homeDir = join(root, 'home');
        const binDir = join(homeDir, '.local', 'bin');
        const imageDir = layout === 'default' ? binDir : join(root, '100% Stable Apps');
        const oldImage = join(imageDir, '24hours-1.9.0-linux-x86_64.AppImage');
        const newImage = join(imageDir, '24hours-1.10.0-linux-x86_64.AppImage');
        const env = layout === 'default' ? {} : { XDG_CONFIG_HOME: join(root, 'xdg-config') };
        const desktopPath = resolveLinuxAutostartDesktopPath(env, homeDir);
        const launchers = new Set([join(imageDir, '24hours'), join(binDir, '24hours')]);
        mkdirSync(binDir, { recursive: true });
        mkdirSync(imageDir, { recursive: true });
        mkdirSync(dirname(desktopPath), { recursive: true });
        writeFileSync(oldImage, 'appimage');
        for (const launcher of launchers) {
          symlinkSync(launcher === join(imageDir, '24hours') ? oldImage : relative(binDir, oldImage), launcher);
        }
        const launchArgs = layout === 'default' ? ['--hidden'] : ['--hidden', '--custom'];
        const oldDesktop = buildLinuxAutostartDesktopEntry(oldImage, launchArgs);
        writeFileSync(desktopPath, oldDesktop);

        const { updater, backend, install } = fixture({
          source: 'appimage',
          onAppImageFilenameUpdated: (path) => migrateLinuxAppImageLaunchers(oldImage, path, { env, homeDir }),
        });
        await updater.checkForUpdates();
        await updater.downloadUpdate();

        // An event naming a missing image must leave all launch entries alone.
        backend.emit('appimage-filename-updated', newImage);
        expect(readFileSync(desktopPath, 'utf8')).toBe(oldDesktop);
        for (const launcher of launchers) expect(readFileSync(launcher, 'utf8')).toBe('appimage');

        // Production shuts down (and disposes the controller) before native installation.
        install.mockImplementationOnce(async (quitAndInstall) => {
          updater.dispose();
          quitAndInstall();
        });
        backend.quitAndInstall.mockImplementationOnce(() => {
          renameSync(oldImage, newImage);
          backend.emit('appimage-filename-updated', newImage);
        });
        expect(await updater.installUpdate()).toEqual({ status: 'started' });
        expect(existsSync(oldImage)).toBe(false);
        expect(readFileSync(newImage, 'utf8')).toBe('appimage');
        for (const launcher of launchers) {
          expect(lstatSync(launcher).isSymbolicLink()).toBe(true);
          expect(readlinkSync(launcher)).toBe(newImage);
          expect(readFileSync(launcher, 'utf8')).toBe('appimage');
        }
        expect(readFileSync(desktopPath, 'utf8')).toBe(buildLinuxAutostartDesktopEntry(newImage, launchArgs));
        await vi.waitFor(() => expect(backend.listenerCount('appimage-filename-updated')).toBe(0));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')('preserves unrelated launchers, regular executables and unrelated autostart entries', () => {
    const root = mkdtempSync(join(tmpdir(), '24h-appimage-update-'));
    try {
      const homeDir = join(root, 'home');
      const imageDir = join(root, 'apps');
      const binDir = join(homeDir, '.local', 'bin');
      const oldImage = join(imageDir, '24hours-1.9.0.AppImage');
      const newImage = join(imageDir, '24hours-1.10.0.AppImage');
      const unrelatedImage = `${oldImage}.backup`;
      const desktopPath = resolveLinuxAutostartDesktopPath({}, homeDir);
      mkdirSync(imageDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      mkdirSync(dirname(desktopPath), { recursive: true });
      writeFileSync(newImage, 'new appimage');
      writeFileSync(unrelatedImage, 'unrelated appimage');
      symlinkSync(unrelatedImage, join(imageDir, '24hours'));
      const regularLauncher = join(binDir, '24hours');
      writeFileSync(regularLauncher, 'unrelated executable');

      migrateLinuxAppImageLaunchers(oldImage, newImage, { env: {}, homeDir });
      expect(existsSync(desktopPath)).toBe(false);

      const unrelatedDesktop = buildLinuxAutostartDesktopEntry(unrelatedImage);
      writeFileSync(desktopPath, unrelatedDesktop);
      migrateLinuxAppImageLaunchers(oldImage, newImage, { env: {}, homeDir });
      expect(readlinkSync(join(imageDir, '24hours'))).toBe(unrelatedImage);
      expect(readFileSync(unrelatedImage, 'utf8')).toBe('unrelated appimage');
      expect(lstatSync(regularLauncher).isFile()).toBe(true);
      expect(readFileSync(regularLauncher, 'utf8')).toBe('unrelated executable');
      expect(readFileSync(desktopPath, 'utf8')).toBe(unrelatedDesktop);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('records a failed launch entry migration without aborting installation and removes the listener on disposal', async () => {
    const failure = new Error('launch entry is read-only');
    const migrate = vi.fn(() => { throw failure; });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { updater, backend } = fixture({ source: 'appimage', onAppImageFilenameUpdated: migrate });
      await updater.checkForUpdates();
      await updater.downloadUpdate();
      backend.quitAndInstall.mockImplementationOnce(() => {
        backend.emit('appimage-filename-updated', '/fixture/24hours-1.10.0.AppImage');
      });
      expect(await updater.installUpdate()).toEqual({ status: 'started' });
      expect(migrate).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Failed to migrate AppImage launch entries'), failure);
      updater.dispose();
      expect(backend.listenerCount('appimage-filename-updated')).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('reports an installer error instead of claiming that installation started', async () => {
    const { updater, backend } = fixture({ source: 'appimage' });
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    backend.quitAndInstall.mockImplementationOnce(() => {
      backend.emit('error', new Error('installer unavailable'));
    });
    expect(await updater.installUpdate()).toEqual({ status: 'blocked', error: 'installer unavailable' });
    expect(updater.getState()).toMatchObject({ status: 'downloaded', error: 'installer unavailable' });
  });

  it('requires confirmation when the local pane probe fails and can retry normally', async () => {
    const { updater, backend, listWorkingPanes } = fixture({ source: 'appimage' });
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    listWorkingPanes.mockRejectedValueOnce(new Error('local daemon unavailable'));
    expect(await updater.installUpdate()).toMatchObject({ status: 'confirmation-required', panes: [], probeError: 'local daemon unavailable' });
    expect(backend.quitAndInstall).not.toHaveBeenCalled();
    expect(await updater.installUpdate()).toEqual({ status: 'started' });
    expect(backend.quitAndInstall).toHaveBeenCalledOnce();
  });
});

describe('local working pane probe', () => {
  it('uses current workspace summaries and the legacy pane list with local authentication', async () => {
    const request = vi.fn<typeof fetch>();
    request.mockResolvedValueOnce(jsonResponse({
      workspaces: [{ id: 'a', name: 'Workspace A' }, { id: 'b', name: 'Workspace B' }],
      summaries: { a: { panes: [{ paneId: 'p1', name: 'Dev', status: 'working' }, { paneId: 'p2', name: 'Review', status: 'idle' }] } },
    }));
    request.mockResolvedValueOnce(jsonResponse({ panes: [{ paneId: 'p3', name: 'Advisor', status: 'working' }] }));
    expect(await listLocalWorkingPanes({ url: 'http://127.0.0.1:1/', authToken: 'fixture-token' }, request)).toEqual([
      { workspaceId: 'a', workspaceName: 'Workspace A', paneId: 'p1', paneName: 'Dev' },
      { workspaceId: 'b', workspaceName: 'Workspace B', paneId: 'p3', paneName: 'Advisor' },
    ]);
    expect(request).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:1/api/workspaces', expect.objectContaining({
      headers: { Accept: 'application/json', Authorization: 'Bearer fixture-token' },
    }));
    expect(request).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:1/api/workspaces/b/panes', expect.objectContaining({ redirect: 'error' }));
    request.mockResolvedValueOnce(jsonResponse({}, 401));
    await expect(listLocalWorkingPanes({ url: 'http://127.0.0.1:1' }, request)).rejects.toThrow('401');
  });
});
