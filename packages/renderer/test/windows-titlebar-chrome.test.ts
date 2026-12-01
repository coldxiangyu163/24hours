// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceConfig } from '@24hours/shared';
import indexHtml from '../index.html?raw';
import { App } from '../src/App';
import { wsClient } from '../src/api/ws';
import { SidebarRail } from '../src/components/layout/SidebarRail';
import { TopBar } from '../src/components/layout/TopBar';
import { useAppStore } from '../src/store/appStore';
import { getThemePreset } from '../src/theme/presets';
import {
  WINDOWS_TITLE_BAR_OVERLAY_INSET_PX,
  isWindowsElectronDesktop,
  resolveWindowTitleBarLayout,
} from '../src/utils/windowChrome';
import type { TwentyFourHoursBridge, WindowThemePayload } from '../src/vite-env';

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

const demoWorkspace: WorkspaceConfig = {
  id: 'ws-win',
  name: 'demo-repo',
  repoPath: 'C:/demo-repo',
  defaultBranch: 'main',
  worktreeEnabled: true,
  maxReviewRounds: 2,
  draftWaitMs: 15_000,
  stallTimeoutMs: 600_000,
  verifyCommands: [],
  panes: [
    {
      id: 'pane-dev',
      workspaceId: 'ws-win',
      name: 'Dev',
      role: 'dev',
      adapterId: 'shell',
      permissionScope: 'workspace-write',
      autoRestart: false,
      persistent: false,
      order: 0,
    },
    {
      id: 'pane-review',
      workspaceId: 'ws-win',
      name: 'Review',
      role: 'review',
      adapterId: 'shell',
      permissionScope: 'read-only',
      autoRestart: false,
      persistent: false,
      order: 1,
    },
  ],
  patrols: [],
  autoStartPanes: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('Windows integrated titleBarOverlay right-side inset, drag regions, fullscreen sync, and zero macOS/Linux/Web regressions', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalState = useAppStore.getInitialState();
  const hadScrollIntoView = Boolean(Element.prototype.scrollIntoView);

  function setBridge(bridge: TwentyFourHoursBridge | undefined): void {
    if (bridge === undefined) {
      delete window.twentyFourHours;
    } else {
      window.twentyFourHours = bridge;
    }
  }

  function renderShell(mobileOpen = false) {
    act(() => {
      root.render(
        createElement(
          'div',
          null,
          createElement(SidebarRail, { mobileOpen }),
          createElement(TopBar, {
            onQuickNewTask: vi.fn(),
            onOpenCommandPalette: vi.fn(),
            onOpenMobileNav: vi.fn(),
          }),
        ),
      );
    });
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));
    if (!hadScrollIntoView) Element.prototype.scrollIntoView = vi.fn();
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    localStorage.clear();
    setBridge(undefined);
    useAppStore.setState({
      ...originalState,
      locale: 'en',
      activeView: 'panes',
      railCollapsed: false,
      windowFullScreen: false,
      workspaces: [demoWorkspace],
      activeWorkspaceId: demoWorkspace.id,
      activeWorkspace: demoWorkspace,
      loadingWorkspaces: false,
      fetchHealth: vi.fn().mockResolvedValue(undefined),
      fetchAdapters: vi.fn().mockResolvedValue(undefined),
      fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
    });
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    setBridge(undefined);
    useAppStore.setState(originalState, true);
    localStorage.clear();
    if (!hadScrollIntoView) Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves Windows titleBarOverlay layout purely for win32 Electron non-fullscreen vs fullscreen/macOS/Linux/Web', () => {
    expect(WINDOWS_TITLE_BAR_OVERLAY_INSET_PX).toBe(138);
    expect(isWindowsElectronDesktop({ isElectron: true, platform: 'win32' })).toBe(true);
    expect(isWindowsElectronDesktop({ isElectron: true, platform: 'darwin' })).toBe(false);
    expect(isWindowsElectronDesktop({ isElectron: true, platform: 'linux' })).toBe(false);
    expect(isWindowsElectronDesktop({ isElectron: false, platform: 'win32' })).toBe(false);
    expect(isWindowsElectronDesktop(undefined)).toBe(false);

    // Windows non-fullscreen desktop
    expect(
      resolveWindowTitleBarLayout({
        bridge: { isElectron: true, platform: 'win32' },
        isFullScreen: false,
        railCollapsed: false,
      }),
    ).toEqual({
      isMacDesktop: false,
      enableWindowDrag: false,
      hasTrafficLightInset: false,
      sidebarExpandedInset: false,
      sidebarCollapsedSpacer: false,
      topBarCollapsedInset: false,
      isWindowsDesktop: true,
      hasWindowsOverlayInset: true,
      topBarWindowsOverlayInset: true,
      enableTopBarWindowDrag: true,
      enableSidebarWindowDrag: true,
    });

    // Windows non-fullscreen with mobile drawer open keeps drawer header non-draggable
    expect(
      resolveWindowTitleBarLayout({
        bridge: { isElectron: true, platform: 'win32' },
        isFullScreen: false,
        railCollapsed: true,
        mobileOpen: true,
      }),
    ).toMatchObject({
      isWindowsDesktop: true,
      topBarWindowsOverlayInset: true,
      enableTopBarWindowDrag: true,
      enableSidebarWindowDrag: false,
    });

    // Windows fullscreen clears overlay inset and drag regions
    expect(
      resolveWindowTitleBarLayout({
        bridge: { isElectron: true, platform: 'win32' },
        isFullScreen: true,
        railCollapsed: false,
      }),
    ).toMatchObject({
      isWindowsDesktop: true,
      hasWindowsOverlayInset: false,
      topBarWindowsOverlayInset: false,
      enableTopBarWindowDrag: false,
      enableSidebarWindowDrag: false,
    });

    // macOS, Linux, and Web never enable Windows overlay inset
    for (const bridge of [
      { isElectron: true, platform: 'darwin' },
      { isElectron: true, platform: 'linux' },
      undefined,
    ]) {
      expect(
        resolveWindowTitleBarLayout({
          bridge,
          isFullScreen: false,
          railCollapsed: false,
        }),
      ).toMatchObject({
        isWindowsDesktop: false,
        hasWindowsOverlayInset: false,
        topBarWindowsOverlayInset: false,
      });
    }
  });

  it('applies right-side overlay inset, drag region, and interactive no-drag exclusions on Windows non-fullscreen', () => {
    setBridge({ isElectron: true, platform: 'win32' });
    renderShell();

    const sidebarHeader = host.querySelector<HTMLElement>('[data-testid="sidebar-header"]')!;
    const topBar = host.querySelector<HTMLElement>('[data-testid="top-bar"]')!;

    expect(topBar.dataset.winTitlebarOverlayInset).toBe('right');
    expect(topBar.dataset.macTrafficLightInset).toBe('none');
    expect(topBar.classList.contains('win-topbar-overlay-inset')).toBe(true);
    expect(topBar.classList.contains('win-titlebar-drag')).toBe(true);
    expect(topBar.classList.contains('mac-titlebar-drag')).toBe(false);
    expect(topBar.classList.contains('mac-topbar-collapsed-inset')).toBe(false);
    expect(topBar.classList.contains('mac-topbar-mobile-inset')).toBe(false);

    // Sidebar 40px header allows dragging blank space on Windows desktop without macOS left padding
    expect(sidebarHeader.dataset.macTrafficLightInset).toBe('none');
    expect(sidebarHeader.classList.contains('win-titlebar-drag')).toBe(true);
    expect(sidebarHeader.classList.contains('mac-titlebar-drag')).toBe(false);
    expect(sidebarHeader.classList.contains('pl-[76px]')).toBe(false);

    // Interactive controls, draggable tabs, menus, and right action cluster remain no-drag
    const devTab = topBar.querySelector<HTMLButtonElement>('[data-testid="pane-pill-pane-dev"]')!;
    expect(devTab.draggable).toBe(true);
    expect(devTab.classList.contains('mac-titlebar-no-drag')).toBe(true);
    expect(topBar.querySelector('[data-testid="topbar-tab-board"]')?.classList.contains('mac-titlebar-no-drag')).toBe(true);
    expect(topBar.querySelector('[data-testid="mobile-nav-toggle"]')?.classList.contains('mac-titlebar-no-drag')).toBe(true);
    expect(topBar.querySelector('[data-testid="topbar-squad-menu-trigger"]')?.closest('.mac-titlebar-no-drag')).not.toBeNull();
    expect(topBar.querySelector('[data-testid="command-palette-trigger"]')?.closest('.mac-titlebar-no-drag')).not.toBeNull();
    expect(topBar.querySelector('[data-testid="topbar-new-task"]')?.closest('.mac-titlebar-no-drag')).not.toBeNull();

    // Opening dropdown menus keeps overlay-aware right positioning and stays inside no-drag subtree
    act(() => {
      topBar.querySelector<HTMLButtonElement>('[data-testid="topbar-squad-menu-trigger"]')?.click();
    });
    const squadMenu = topBar.querySelector<HTMLElement>('[data-testid="topbar-squad-menu"]');
    expect(squadMenu).not.toBeNull();
    expect(squadMenu?.closest('.mac-titlebar-no-drag')).not.toBeNull();
    expect(squadMenu?.className).toContain('--win-titlebar-overlay-right');

    // Mobile drawer open disables sidebar-header drag on narrow screens
    renderShell(true);
    expect(sidebarHeader.classList.contains('win-titlebar-drag')).toBe(false);
  });

  it('removes Windows right-side inset in fullscreen and never adds Windows inset on macOS, Linux, or Web', () => {
    // Windows fullscreen (F11)
    setBridge({ isElectron: true, platform: 'win32' });
    useAppStore.setState({ windowFullScreen: true });
    renderShell();

    const sidebarHeader = host.querySelector<HTMLElement>('[data-testid="sidebar-header"]')!;
    const topBar = host.querySelector<HTMLElement>('[data-testid="top-bar"]')!;
    expect(topBar.dataset.winTitlebarOverlayInset).toBe('none');
    expect(topBar.classList.contains('win-topbar-overlay-inset')).toBe(false);
    expect(topBar.classList.contains('win-titlebar-drag')).toBe(false);
    expect(sidebarHeader.classList.contains('win-titlebar-drag')).toBe(false);

    // macOS, Linux, and Web have zero Windows right-side inset
    for (const bridge of [
      { isElectron: true, platform: 'darwin' } as TwentyFourHoursBridge,
      { isElectron: true, platform: 'linux' } as TwentyFourHoursBridge,
      undefined,
    ]) {
      setBridge(bridge);
      act(() => useAppStore.setState({ windowFullScreen: false }));
      renderShell();
      expect(topBar.dataset.winTitlebarOverlayInset).toBe('none');
      expect(topBar.classList.contains('win-topbar-overlay-inset')).toBe(false);
      expect(topBar.classList.contains('win-titlebar-drag')).toBe(false);
      expect(sidebarHeader.classList.contains('win-titlebar-drag')).toBe(false);
    }
  });

  it('syncs Windows fullscreen (F11) transitions live and syncs theme payloads via App and index.html', async () => {
    const themeCalls: WindowThemePayload[] = [];
    let fullScreenListener: ((isFullScreen: boolean) => void) | null = null;
    const unsubscribeFullScreen = vi.fn();

    setBridge({
      isElectron: true,
      platform: 'win32',
      setWindowTheme: (payload) => {
        themeCalls.push(payload);
      },
      getWindowFullScreen: vi.fn(async () => false),
      onFullScreenChange: (cb) => {
        fullScreenListener = cb;
        return unsubscribeFullScreen;
      },
    });

    useAppStore.setState({
      activeView: 'board',
      activeWorkspace: null,
      workspaces: [],
      loadingWorkspaces: true,
    });
    await act(async () => {
      root.render(createElement(App));
      await Promise.resolve();
    });

    const mountedTopBar = host.querySelector<HTMLElement>('[data-testid="top-bar"]')!;
    expect(mountedTopBar.dataset.winTitlebarOverlayInset).toBe('right');
    expect(mountedTopBar.classList.contains('win-topbar-overlay-inset')).toBe(true);
    expect(themeCalls).toContainEqual({
      theme: 'dark',
      backgroundColor: getThemePreset('dark').appBackground,
    });

    // Enter fullscreen (F11) -> reclaims right-side overlay inset live
    act(() => fullScreenListener?.(true));
    expect(mountedTopBar.dataset.winTitlebarOverlayInset).toBe('none');
    expect(mountedTopBar.classList.contains('win-topbar-overlay-inset')).toBe(false);
    expect(mountedTopBar.classList.contains('win-titlebar-drag')).toBe(false);

    // Leave fullscreen -> restores right-side overlay inset & drag region live
    act(() => fullScreenListener?.(false));
    expect(mountedTopBar.dataset.winTitlebarOverlayInset).toBe('right');
    expect(mountedTopBar.classList.contains('win-topbar-overlay-inset')).toBe(true);
    expect(mountedTopBar.classList.contains('win-titlebar-drag')).toBe(true);

    // Switching themes syncs light & dark presets on Windows
    act(() => useAppStore.getState().setThemePreset('light'));
    expect(themeCalls.at(-1)).toEqual({ theme: 'light', backgroundColor: '#f5f5f7' });

    act(() => useAppStore.getState().setThemePreset('nord'));
    expect(themeCalls.at(-1)).toEqual({ theme: 'dark', backgroundColor: '#242933' });

    // Pre-paint index.html theme sync also runs on Windows
    const prePaintCalls: WindowThemePayload[] = [];
    const page = new JSDOM(indexHtml, {
      url: 'https://renderer.test/',
      runScripts: 'dangerously',
      beforeParse(win) {
        win.localStorage.setItem('24hours:theme', 'everforest-light');
        (win as unknown as Window).twentyFourHours = {
          isElectron: true,
          platform: 'win32',
          setWindowTheme: (payload) => {
            prePaintCalls.push(payload);
          },
        };
      },
    });
    try {
      expect(prePaintCalls).toEqual([{ theme: 'light', backgroundColor: '#f1edd8' }]);
    } finally {
      page.window.close();
    }

    // CSS contract check for Windows overlay inset (138px + env(titlebar-area-width)) and drag/no-drag rules
    const css = readFileSync(join(import.meta.dirname, '../src/index.css'), 'utf8');
    expect(css).toContain('.win-titlebar-drag');
    expect(css).toContain('.win-topbar-overlay-inset');
    expect(css).toContain('138px');
    expect(css).toContain('env(titlebar-area-width');
    expect(css).toContain('.win-titlebar-drag [draggable=\'true\']');

    act(() => root.unmount());
    expect(unsubscribeFullScreen).toHaveBeenCalledTimes(1);
    root = createRoot(host);
  });
});
