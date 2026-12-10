// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_VERSION, type DesktopUpdateState } from '@24hours/shared';
import { App } from '../src/App';
import { wsClient } from '../src/api/ws';
import { DesktopUpdateNotice } from '../src/components/layout/DesktopUpdateNotice';
import { GeneralSection } from '../src/components/settings/GeneralSection';
import { useAppStore } from '../src/store/appStore';
import type { TwentyFourHoursBridge } from '../src/vite-env';

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

const release = { version: '2.1.0', url: 'https://example.invalid/releases/2.1.0' };

function updateState(overrides: Partial<DesktopUpdateState> = {}): DesktopUpdateState {
  return {
    currentVersion: '2.0.0',
    source: 'appimage',
    canAutoUpdate: true,
    policy: 'notify',
    status: 'idle',
    ...overrides,
  };
}

function mockBridge(initial: DesktopUpdateState) {
  let state = initial;
  let listener: ((next: DesktopUpdateState) => void) | undefined;
  const unsubscribe = vi.fn(() => { listener = undefined; });
  const bridge = {
    isElectron: true,
    platform: 'linux',
    version: initial.currentVersion,
    getUpdateState: vi.fn(async () => state),
    onUpdateStateChange: vi.fn((callback: (next: DesktopUpdateState) => void) => {
      listener = callback;
      return unsubscribe;
    }),
    checkForUpdates: vi.fn(async () => state),
    setUpdatePolicy: vi.fn<NonNullable<TwentyFourHoursBridge['setUpdatePolicy']>>(async (policy) => {
      state = { ...state, policy };
      return state;
    }),
    ignoreUpdate: vi.fn<NonNullable<TwentyFourHoursBridge['ignoreUpdate']>>(async (ignoredVersion) => {
      state = { ...state, ignoredVersion };
      return state;
    }),
    downloadUpdate: vi.fn(async () => state),
    installUpdate: vi.fn<NonNullable<TwentyFourHoursBridge['installUpdate']>>().mockResolvedValue({ status: 'started' }),
    openExternal: vi.fn().mockResolvedValue(undefined),
  } satisfies TwentyFourHoursBridge;
  window.twentyFourHours = bridge;
  return {
    ...bridge,
    unsubscribe,
    emit(next: DesktopUpdateState) {
      state = next;
      listener?.(next);
    },
  };
}

describe('desktop software updates', () => {
  let host: HTMLDivElement;
  let root: Root;
  let previousBridge: TwentyFourHoursBridge | undefined;
  let previousClipboard: PropertyDescriptor | undefined;

  function query<T extends HTMLElement = HTMLElement>(id: string) {
    return host.querySelector<T>(`[data-testid="${id}"]`);
  }

  function byId<T extends HTMLElement = HTMLButtonElement>(id: string): T {
    const element = query<T>(id);
    if (!element) throw new Error(`Missing ${id}`);
    return element;
  }

  async function click(id: string) {
    await act(async () => byId(id).click());
  }

  async function renderGeneral() {
    await act(async () => root.render(createElement(GeneralSection)));
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network request')));
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    previousBridge = window.twentyFourHours;
    delete window.twentyFourHours;
    previousClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    useAppStore.setState({
      ...useAppStore.getInitialState(),
      locale: 'en',
      activeView: 'panes',
      settingsTab: 'general',
      activeWorkspace: null,
      activeWorkspaceId: null,
      workspaces: [],
      loadingWorkspaces: true,
      fetchHealth: vi.fn().mockResolvedValue(undefined),
      fetchAuthSession: vi.fn().mockResolvedValue(undefined),
      fetchAdapters: vi.fn().mockResolvedValue(undefined),
      fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
    }, true);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    if (previousBridge === undefined) delete window.twentyFourHours;
    else window.twentyFourHours = previousBridge;
    if (previousClipboard) Object.defineProperty(navigator, 'clipboard', previousClipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
    useAppStore.setState(useAppStore.getInitialState(), true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ['web', undefined],
    ['older desktop bridge', { isElectron: true, platform: 'linux' }],
  ] as const)('keeps General usable for %s without updater methods', async (_label, bridge) => {
    window.twentyFourHours = bridge;
    await act(async () => root.render(createElement(Fragment, null,
      createElement(DesktopUpdateNotice), createElement(GeneralSection),
    )));

    expect(query('software-update-section')).toBeNull();
    expect(query('desktop-update-notice')).toBeNull();
    expect(byId('general-section').textContent).toContain(`24hours v${APP_VERSION}`);
    expect(query('open-shortcuts-button')).not.toBeNull();
  });

  it('loads version and installation type, saves policy, checks manually, and exposes manual upgrade actions', async () => {
    const initial = updateState({ source: 'source', canAutoUpdate: false });
    const bridge = mockBridge(initial);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await renderGeneral();

    expect(byId('software-update-section').textContent).toContain('24hours v2.0.0');
    expect(byId('software-update-section').textContent).toContain('Source checkout');
    expect(byId('desktop-update-policy').getAttribute('aria-checked')).toBe('true');
    expect(bridge.checkForUpdates).not.toHaveBeenCalled();

    await click('desktop-update-policy');
    expect(bridge.setUpdatePolicy).toHaveBeenCalledWith('off');
    expect(byId('desktop-update-policy').getAttribute('aria-checked')).toBe('false');
    expect(byId('desktop-update-check').disabled).toBe(false);

    const available = {
      ...initial,
      policy: 'off',
      status: 'available',
      release,
      upgradeCommand: 'git pull --ff-only && pnpm build',
      postInstallCommand: '24h daemon restart',
    } satisfies DesktopUpdateState;
    const check = Promise.withResolvers<DesktopUpdateState>();
    bridge.checkForUpdates.mockReturnValueOnce(check.promise);
    act(() => byId('desktop-update-check').click());
    expect(byId('desktop-update-status').textContent).toContain('Checking for updates');
    expect(byId('desktop-update-check').disabled).toBe(true);
    await act(async () => check.resolve(available));

    expect(byId('desktop-update-status').textContent).toBe('Update available');
    expect(byId('software-update-section').textContent).toContain('Version 2.1.0');
    expect(query('desktop-update-download')).toBeNull();
    expect(query('desktop-update-install')).toBeNull();
    await click('desktop-update-release');
    expect(bridge.openExternal).toHaveBeenCalledWith(release.url);
    await click('desktop-update-copy-upgrade');
    await click('desktop-update-copy-post-install');
    expect(writeText.mock.calls).toEqual([[available.upgradeCommand], [available.postInstallCommand]]);

    const ignored = { ...available, ignoredVersion: release.version };
    bridge.ignoreUpdate.mockResolvedValueOnce(ignored);
    await click('desktop-update-ignore');
    expect(bridge.ignoreUpdate).toHaveBeenCalledWith(release.version);
    expect(byId('software-update-section').textContent).toContain('Version 2.1.0 is ignored for notifications.');
    expect(query('desktop-update-ignore')).toBeNull();
    expect(byId('desktop-update-check').disabled).toBe(false);
    bridge.checkForUpdates.mockResolvedValueOnce(ignored);
    await click('desktop-update-check');
    expect(bridge.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(query('desktop-update-release')).not.toBeNull();

    act(() => useAppStore.setState({ locale: 'zh-CN' }));
    expect(byId('software-update-section').textContent).toContain('软件更新');
    expect(byId('desktop-update-status').textContent).toBe('有可用更新');
    expect(byId('software-update-section').textContent).toContain('源码安装');
  });

  it('recovers from a failed initial status read through manual check', async () => {
    const bridge = mockBridge(updateState({ policy: 'off' }));
    bridge.getUpdateState.mockRejectedValueOnce(new Error('Unable to reach updater'));
    await renderGeneral();

    expect(byId('desktop-update-error').textContent).toBe('Unable to reach updater');
    expect(query('desktop-update-policy')).toBeNull();
    expect(byId('desktop-update-check').disabled).toBe(false);
    bridge.checkForUpdates.mockResolvedValueOnce(updateState({ policy: 'off', status: 'up-to-date' }));
    await click('desktop-update-check');
    expect(byId('desktop-update-status').textContent).toBe('You’re up to date');
    expect(query('desktop-update-error')).toBeNull();
    expect(byId('desktop-update-policy').getAttribute('aria-checked')).toBe('false');
  });

  it('reports explicit download progress and errors and allows retry', async () => {
    const available = updateState({ source: 'nsis', status: 'available', release });
    const bridge = mockBridge(available);
    const first = Promise.withResolvers<DesktopUpdateState>();
    bridge.downloadUpdate.mockReturnValueOnce(first.promise);
    await renderGeneral();

    expect(byId('software-update-section').textContent).toContain('Windows installer (NSIS)');
    expect(bridge.downloadUpdate).not.toHaveBeenCalled();
    act(() => byId('desktop-update-download').click());
    expect(bridge.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(byId('desktop-update-status').textContent).toContain('Downloading update');
    act(() => bridge.emit({ ...available, status: 'downloading', progress: 43 }));
    expect(host.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('43');
    expect(byId('software-update-section').textContent).toContain('43%');
    expect(byId('desktop-update-check').disabled).toBe(true);

    const failed = { ...available, status: 'error', error: 'Download interrupted' } as const;
    await act(async () => {
      bridge.emit(failed);
      first.resolve(failed);
    });
    expect(byId('desktop-update-status').textContent).toBe('Update failed');
    expect(byId('desktop-update-error').textContent).toBe('Download interrupted');
    expect(byId('desktop-update-download').disabled).toBe(false);
    expect(byId('desktop-update-check').disabled).toBe(false);

    bridge.downloadUpdate.mockResolvedValueOnce({ ...available, status: 'downloaded', progress: 100 });
    await click('desktop-update-download');
    expect(bridge.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(byId('desktop-update-status').textContent).toBe('Update downloaded and ready to install');
    expect(byId('desktop-update-install').disabled).toBe(false);
    expect(query('desktop-update-error')).toBeNull();
    expect(bridge.installUpdate).not.toHaveBeenCalled();
  });

  it('lists working panes, allows postponement, reports unknown local status and blocked installs, and requires explicit force', async () => {
    const downloaded = updateState({ status: 'downloaded', release });
    const bridge = mockBridge(downloaded);
    const panes = [
      { workspaceId: 'alpha', workspaceName: 'Alpha', paneId: 'dev', paneName: 'Dev' },
      { workspaceId: 'bravo', workspaceName: 'Bravo', paneId: 'review', paneName: 'Review' },
    ];
    bridge.installUpdate.mockResolvedValueOnce({ status: 'confirmation-required', panes });
    await renderGeneral();

    await click('desktop-update-install');
    expect(bridge.installUpdate).toHaveBeenLastCalledWith(false);
    const dialog = byId('confirm-dialog');
    expect(dialog.querySelector('ul')?.textContent).toContain('Alpha · Dev');
    expect(dialog.querySelector('ul')?.textContent).toContain('Bravo · Review');
    expect(byId('confirm-dialog-cancel').textContent).toBe('Postpone');
    await click('confirm-dialog-cancel');
    expect(query('confirm-dialog')).toBeNull();
    expect(bridge.installUpdate).toHaveBeenCalledTimes(1);
    expect(byId('desktop-update-install').disabled).toBe(false);

    const unknown = { status: 'confirmation-required' as const, panes: [], probeError: 'Local daemon timed out' };
    bridge.installUpdate.mockResolvedValueOnce(unknown);
    await click('desktop-update-install');
    expect(byId('confirm-dialog').textContent).toContain('Could not determine the status of local Agent panes');
    expect(byId('confirm-dialog').textContent).toContain(unknown.probeError);
    bridge.installUpdate.mockResolvedValueOnce({ status: 'blocked', error: 'Restart blocked by shutdown guard' });
    await click('confirm-dialog-confirm');
    expect(bridge.installUpdate).toHaveBeenLastCalledWith(true);
    expect(query('confirm-dialog')).toBeNull();
    expect(byId('desktop-update-error').textContent).toBe('Restart blocked by shutdown guard');
    expect(byId('desktop-update-install').disabled).toBe(false);

    bridge.installUpdate.mockResolvedValueOnce({ status: 'confirmation-required', panes });
    await click('desktop-update-install');
    bridge.installUpdate.mockResolvedValueOnce({ status: 'started' });
    await click('confirm-dialog-confirm');
    expect(bridge.installUpdate.mock.calls).toEqual([[false], [false], [true], [false], [true]]);
    expect(query('confirm-dialog')).toBeNull();
    expect(byId('desktop-update-status').textContent).toContain('Installing update and restarting');
    expect(byId('desktop-update-check').disabled).toBe(true);
    expect(query('desktop-update-error')).toBeNull();
  });

  it('shares the App notice with General settings, protects newer events, and honors policy and ignored versions', async () => {
    const idle = updateState();
    const available = { ...idle, status: 'available', release } as const;
    const bridge = mockBridge(idle);
    const initial = Promise.withResolvers<DesktopUpdateState>();
    bridge.getUpdateState.mockReturnValueOnce(initial.promise);
    await act(async () => root.render(createElement(App)));

    expect(query('desktop-update-notice')).toBeNull();
    act(() => bridge.emit(available));
    expect(byId('desktop-update-notice').textContent).toContain('24hours v2.1.0 is available.');
    await act(async () => initial.resolve(idle));
    expect(query('desktop-update-notice')).not.toBeNull();

    await act(async () => {
      byId('desktop-update-review').click();
      // Wait for App's lazy SettingsView boundary inside act to exercise the real navigation.
      await import('../src/components/settings/SettingsView');
    });
    await vi.waitFor(() => expect(query('software-update-section')).not.toBeNull());
    expect(useAppStore.getState().activeView).toBe('settings');
    expect(useAppStore.getState().settingsTab).toBe('general');
    expect(query('desktop-update-notice')).toBeNull();
    expect(byId('desktop-update-status').textContent).toBe('Update available');
    expect(bridge.getUpdateState).toHaveBeenCalledTimes(1);
    expect(bridge.onUpdateStateChange).toHaveBeenCalledTimes(1);

    await click('desktop-update-ignore');
    expect(bridge.ignoreUpdate).toHaveBeenLastCalledWith(release.version);
    act(() => useAppStore.setState({ activeView: 'panes' }));
    expect(query('desktop-update-notice')).toBeNull();
    const next = { ...available, ignoredVersion: release.version, release: { ...release, version: '2.2.0' } };
    act(() => bridge.emit({ ...next, policy: 'off' }));
    expect(query('desktop-update-notice')).toBeNull();
    act(() => bridge.emit(next));
    expect(byId('desktop-update-notice').textContent).toContain('24hours v2.2.0 is available.');
    await click('desktop-update-notice-ignore');
    expect(bridge.ignoreUpdate).toHaveBeenLastCalledWith('2.2.0');
    expect(query('desktop-update-notice')).toBeNull();

    act(() => root.render(null));
    expect(bridge.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
