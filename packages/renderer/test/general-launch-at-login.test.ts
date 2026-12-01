// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeneralSection } from '../src/components/settings/GeneralSection';
import { useAppStore } from '../src/store/appStore';

describe('GeneralSection launch-at-login preference toggle', () => {
  let host: HTMLDivElement;
  let root: Root;
  let prevBridge: unknown;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    prevBridge = (window as { twentyFourHours?: unknown }).twentyFourHours;
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    useAppStore.setState({
      locale: 'zh-CN',
      toasts: [],
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    if (prevBridge === undefined) {
      delete (window as { twentyFourHours?: unknown }).twentyFourHours;
    } else {
      (window as { twentyFourHours?: unknown }).twentyFourHours = prevBridge;
    }
    useAppStore.setState(useAppStore.getInitialState(), true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('loads launchAtLogin from desktop preferences, toggles and saves it, and rolls back with error toast on failure', async () => {
    const getDesktopPreferences = vi.fn().mockResolvedValue({
      minimizeToTrayOnClose: true,
      suspendWindowInTray: true,
      launchAtLogin: true,
    });
    const setDesktopPreferences = vi.fn().mockResolvedValue({
      minimizeToTrayOnClose: true,
      suspendWindowInTray: true,
      launchAtLogin: false,
    });

    (window as { twentyFourHours?: unknown }).twentyFourHours = {
      isElectron: true,
      platform: 'linux',
      getDesktopPreferences,
      setDesktopPreferences,
    };

    await act(async () => {
      root.render(createElement(GeneralSection));
      await Promise.resolve();
      await Promise.resolve();
    });

    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="launch-at-login-toggle"]');
    expect(toggle).not.toBeNull();
    expect(getDesktopPreferences).toHaveBeenCalledTimes(1);
    expect(toggle!.getAttribute('aria-checked')).toBe('true');

    // Toggle OFF -> persists false and emits info toast
    await act(async () => {
      toggle!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setDesktopPreferences).toHaveBeenLastCalledWith({ launchAtLogin: false });
    expect(toggle!.getAttribute('aria-checked')).toBe('false');
    expect(useAppStore.getState().toasts.at(-1)).toMatchObject({
      tone: 'info',
      title: '已关闭开机自动启动',
    });

    // Toggle ON fails -> rolls back checked state to false and emits error toast with reason
    setDesktopPreferences.mockRejectedValueOnce(new Error('Permission denied on autostart dir'));
    await act(async () => {
      toggle!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setDesktopPreferences).toHaveBeenLastCalledWith({ launchAtLogin: true });
    expect(toggle!.getAttribute('aria-checked')).toBe('false');
    expect(useAppStore.getState().toasts.at(-1)).toMatchObject({
      tone: 'error',
      title: '更新开机自动启动设置失败',
      description: 'Permission denied on autostart dir',
    });

    // Toggle ON resolves with mismatched launchAtLogin: false (e.g. unapplied update) -> rolls back & shows error toast, NEVER false success
    setDesktopPreferences.mockResolvedValueOnce({
      minimizeToTrayOnClose: true,
      suspendWindowInTray: true,
      launchAtLogin: false,
    });
    await act(async () => {
      toggle!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setDesktopPreferences).toHaveBeenLastCalledWith({ launchAtLogin: true });
    expect(toggle!.getAttribute('aria-checked')).toBe('false');
    expect(useAppStore.getState().toasts.at(-1)).toMatchObject({
      tone: 'error',
      title: '更新开机自动启动设置失败',
    });
  });
});
