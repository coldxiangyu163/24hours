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
  MAC_COLLAPSED_TOPBAR_CLEARANCE_PX,
  MAC_TRAFFIC_LIGHT_SAFE_INSET_PX,
  OVERLAY_INLINE_INSET_PX,
  isMacElectronDesktop,
  resolveMacTitleBarLayout,
  resolveOverlayInlineInsetPx,
} from '../src/utils/windowChrome';
import type { TwentyFourHoursBridge, WindowThemePayload } from '../src/vite-env';

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

const demoWorkspace: WorkspaceConfig = {
  id: 'ws-mac',
  name: 'demo-repo',
  repoPath: '/tmp/demo-repo',
  defaultBranch: 'main',
  worktreeEnabled: true,
  maxReviewRounds: 2,
  draftWaitMs: 15_000,
  stallTimeoutMs: 600_000,
  verifyCommands: [],
  panes: [
    {
      id: 'pane-dev',
      workspaceId: 'ws-mac',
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
      workspaceId: 'ws-mac',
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

describe('macOS integrated titlebar safe area, drag regions, fullscreen sync, and native theme sync', () => {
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

  it('computes titlebar layout purely for macOS Electron vs fullscreen vs non-macOS/web', () => {
    expect(MAC_TRAFFIC_LIGHT_SAFE_INSET_PX).toBe(78);
    expect(MAC_COLLAPSED_TOPBAR_CLEARANCE_PX).toBe(78);
    expect(isMacElectronDesktop({ isElectron: true, platform: 'darwin' })).toBe(true);
    expect(isMacElectronDesktop({ isElectron: true, platform: 'linux' })).toBe(false);
    expect(isMacElectronDesktop({ isElectron: true, platform: 'win32' })).toBe(false);
    expect(isMacElectronDesktop({ isElectron: false, platform: 'darwin' })).toBe(false);
    expect(isMacElectronDesktop(undefined)).toBe(false);

    // macOS non-fullscreen expanded
    expect(
      resolveMacTitleBarLayout({
        bridge: { isElectron: true, platform: 'darwin' },
        isFullScreen: false,
        railCollapsed: false,
      }),
    ).toEqual({
      isMacDesktop: true,
      enableWindowDrag: true,
      hasTrafficLightInset: true,
      sidebarExpandedInset: true,
      sidebarCollapsedSpacer: false,
      topBarCollapsedInset: false,
    });

    // macOS non-fullscreen collapsed
    expect(
      resolveMacTitleBarLayout({
        bridge: { isElectron: true, platform: 'darwin' },
        isFullScreen: false,
        railCollapsed: true,
      }),
    ).toEqual({
      isMacDesktop: true,
      enableWindowDrag: true,
      hasTrafficLightInset: true,
      sidebarExpandedInset: false,
      sidebarCollapsedSpacer: true,
      topBarCollapsedInset: true,
    });

    // macOS fullscreen removes all traffic-light insets
    expect(
      resolveMacTitleBarLayout({
        bridge: { isElectron: true, platform: 'darwin' },
        isFullScreen: true,
        railCollapsed: true,
      }),
    ).toEqual({
      isMacDesktop: true,
      enableWindowDrag: false,
      hasTrafficLightInset: false,
      sidebarExpandedInset: false,
      sidebarCollapsedSpacer: false,
      topBarCollapsedInset: false,
    });

    // Linux / Windows / Web have zero macOS chrome flags
    for (const bridge of [
      { isElectron: true, platform: 'linux' },
      { isElectron: true, platform: 'win32' },
      undefined,
    ]) {
      expect(
        resolveMacTitleBarLayout({
          bridge,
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
      });
    }
  });

  it('applies unified single-row 40px header with continuous border-b, 78px traffic-light inset, and drag/no-drag isolation on macOS non-fullscreen', () => {
    setBridge({ isElectron: true, platform: 'darwin' });

    // 1. Expanded sidebar on macOS non-fullscreen: unified single-row 40px header with continuous border-b hosts brand + collapse button
    renderShell();
    const sidebarHeader = host.querySelector<HTMLElement>('[data-testid="sidebar-header"]')!;
    const topBar = host.querySelector<HTMLElement>('[data-testid="top-bar"]')!;
    expect(sidebarHeader.dataset.macTrafficLightInset).toBe('expanded');
    expect(sidebarHeader.classList.contains('mac-titlebar-header')).toBe(true);
    expect(sidebarHeader.classList.contains('border-b')).toBe(true);
    expect(sidebarHeader.classList.contains('border-b-0')).toBe(false);
    expect(sidebarHeader.classList.contains('pl-[78px]')).toBe(true);
    expect(sidebarHeader.classList.contains('pr-2.5')).toBe(true);
    expect(sidebarHeader.classList.contains('justify-between')).toBe(true);
    expect(sidebarHeader.classList.contains('mac-titlebar-drag')).toBe(true);
    const expandedHeaderButtons = sidebarHeader.querySelectorAll('button');
    expect(expandedHeaderButtons).toHaveLength(2);
    const expandedBrand = sidebarHeader.querySelector<HTMLButtonElement>('[data-testid="sidebar-brand-button"]')!;
    expect(expandedBrand).toBe(expandedHeaderButtons[0]);
    expect(expandedBrand.classList.contains('mac-titlebar-no-drag')).toBe(true);
    expect(expandedBrand.querySelector('[data-brand-icon="night-watch"]')?.getAttribute('data-size')).toBe('18');
    const collapseBtn = sidebarHeader.querySelector<HTMLButtonElement>('[data-testid="sidebar-collapse-button"]')!;
    expect(collapseBtn).toBe(expandedHeaderButtons[1]);
    expect(collapseBtn.classList.contains('mac-titlebar-no-drag')).toBe(true);
    expect(collapseBtn.classList.contains('hidden')).toBe(true);
    expect(collapseBtn.classList.contains('md:inline-flex')).toBe(true);
    expect(collapseBtn.classList.contains('inline-flex')).toBe(false);
    expect(collapseBtn.classList.contains('flex')).toBe(false);
    expect(collapseBtn.classList.contains('size-6')).toBe(true);
    // No duplicate 2nd-row brand masthead inside sidebar-workspaces on macOS expanded
    expect(
      host.querySelector('[data-testid="sidebar-workspaces"] [data-testid="sidebar-brand-button"]'),
    ).toBeNull();

    act(() => useAppStore.setState({ activeView: 'settings' }));
    act(() => expandedBrand.click());
    expect(useAppStore.getState().activeView).toBe('panes');

    expect(topBar.dataset.macTrafficLightInset).toBe('mobile-only');
    expect(topBar.classList.contains('mac-titlebar-header')).toBe(true);
    expect(topBar.classList.contains('border-b')).toBe(true);
    expect(topBar.classList.contains('mac-titlebar-drag')).toBe(true);
    expect(topBar.classList.contains('mac-topbar-mobile-inset')).toBe(true);
    expect(topBar.classList.contains('mac-topbar-collapsed-inset')).toBe(false);

    // Draggable tabs, board tab, squad menu trigger, mobile nav toggle, and right cluster stay no-drag
    const devTab = topBar.querySelector<HTMLButtonElement>('[data-testid="pane-pill-pane-dev"]')!;
    expect(devTab.draggable).toBe(true);
    expect(devTab.classList.contains('mac-titlebar-no-drag')).toBe(true);
    expect(topBar.querySelector('[data-testid="topbar-tab-board"]')?.classList.contains('mac-titlebar-no-drag')).toBe(true);
    expect(topBar.querySelector('[data-testid="mobile-nav-toggle"]')?.classList.contains('mac-titlebar-no-drag')).toBe(true);
    expect(topBar.querySelector('[data-testid="topbar-squad-menu-trigger"]')?.closest('.mac-titlebar-no-drag')).not.toBeNull();
    expect(topBar.querySelector('[data-testid="command-palette-trigger"]')?.closest('.mac-titlebar-no-drag')).not.toBeNull();
    expect(topBar.querySelector('[data-testid="topbar-new-task"]')?.closest('.mac-titlebar-no-drag')).not.toBeNull();

    // 2. Collapsed narrow rail on macOS non-fullscreen
    act(() => useAppStore.setState({ railCollapsed: true }));
    expect(sidebarHeader.dataset.macTrafficLightInset).toBe('collapsed-spacer');
    expect(sidebarHeader.classList.contains('mac-titlebar-header')).toBe(true);
    expect(sidebarHeader.classList.contains('border-b')).toBe(true);
    expect(sidebarHeader.classList.contains('border-b-0')).toBe(false);
    expect(sidebarHeader.classList.contains('md:-mr-px')).toBe(true);
    expect(sidebarHeader.classList.contains('mac-titlebar-drag')).toBe(true);
    // No button overlaps the traffic-light strip inside the 40px collapsed header
    expect(sidebarHeader.querySelectorAll('button')).toHaveLength(0);
    // Brand home button is relocated cleanly inside the workspace rail below the 40px header
    const relocatedBrand = host.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-workspaces"] [data-testid="sidebar-brand-button"]',
    );
    expect(relocatedBrand).not.toBeNull();
    expect(relocatedBrand!.querySelector('[data-brand-icon="night-watch"]')?.getAttribute('data-size')).toBe('20');
    act(() => useAppStore.setState({ activeView: 'settings' }));
    act(() => relocatedBrand!.click());
    expect(useAppStore.getState().activeView).toBe('panes');

    // TopBar clears the rightmost traffic light dynamically relative to --rail-width and shares 40px lock
    expect(topBar.dataset.macTrafficLightInset).toBe('collapsed-topbar');
    expect(topBar.classList.contains('mac-titlebar-header')).toBe(true);
    expect(topBar.classList.contains('mac-topbar-collapsed-inset')).toBe(true);
    expect(topBar.classList.contains('mac-titlebar-drag')).toBe(true);

    // 3. Mobile slide-over drawer keeps 44px close header border-b intact with single-row brand clearing traffic lights
    renderShell(true);
    expect(sidebarHeader.classList.contains('shell-titlebar-header')).toBe(false);
    expect(sidebarHeader.classList.contains('mac-titlebar-header')).toBe(false);
    expect(sidebarHeader.classList.contains('border-b')).toBe(true);
    expect(sidebarHeader.classList.contains('border-b-0')).toBe(false);
    expect(sidebarHeader.classList.contains('pl-[78px]')).toBe(true);
    expect(sidebarHeader.querySelector('[data-testid="mobile-nav-close"]')).not.toBeNull();
    expect(sidebarHeader.querySelector('[data-testid="sidebar-brand-button"]')).not.toBeNull();
    expect(
      host.querySelector('[data-testid="sidebar-workspaces"] [data-testid="sidebar-brand-button"]'),
    ).toBeNull();
  });

  it('removes all extra safe-area insets in macOS fullscreen and on Linux, Windows, and Web', () => {
    // macOS fullscreen (both expanded and collapsed)
    setBridge({ isElectron: true, platform: 'darwin' });
    useAppStore.setState({ windowFullScreen: true, railCollapsed: false });
    renderShell();
    const sidebarHeader = host.querySelector<HTMLElement>('[data-testid="sidebar-header"]')!;
    const topBar = host.querySelector<HTMLElement>('[data-testid="top-bar"]')!;
    expect(sidebarHeader.dataset.macTrafficLightInset).toBe('none');
    expect(sidebarHeader.classList.contains('pl-[78px]')).toBe(false);
    expect(sidebarHeader.classList.contains('pl-4')).toBe(true);
    expect(sidebarHeader.classList.contains('pr-2.5')).toBe(true);
    expect(sidebarHeader.classList.contains('mac-titlebar-drag')).toBe(false);
    expect(sidebarHeader.classList.contains('shell-titlebar-header')).toBe(true);
    expect(sidebarHeader.classList.contains('mac-titlebar-header')).toBe(false);
    expect(sidebarHeader.classList.contains('border-b')).toBe(true);
    expect(sidebarHeader.classList.contains('border-b-0')).toBe(false);
    const fullscreenBrand = sidebarHeader.querySelector('[data-testid="sidebar-brand-button"]');
    expect(fullscreenBrand).not.toBeNull();
    expect(fullscreenBrand?.querySelector('[data-brand-icon="night-watch"]')?.getAttribute('data-size')).toBe('18');
    expect(topBar.dataset.macTrafficLightInset).toBe('none');
    expect(topBar.classList.contains('shell-titlebar-header')).toBe(true);
    expect(topBar.classList.contains('mac-titlebar-header')).toBe(false);
    expect(topBar.classList.contains('mac-topbar-collapsed-inset')).toBe(false);
    expect(topBar.classList.contains('mac-topbar-mobile-inset')).toBe(false);
    expect(topBar.classList.contains('mac-titlebar-drag')).toBe(false);

    act(() => useAppStore.setState({ railCollapsed: true }));
    expect(sidebarHeader.dataset.macTrafficLightInset).toBe('none');
    expect(sidebarHeader.querySelector('[data-testid="sidebar-brand-button"]')).not.toBeNull();
    expect(topBar.dataset.macTrafficLightInset).toBe('none');
    expect(topBar.classList.contains('mac-titlebar-header')).toBe(false);
    expect(topBar.classList.contains('mac-topbar-collapsed-inset')).toBe(false);

    // Linux, Windows, and Web (no bridge)
    for (const bridge of [
      { isElectron: true, platform: 'linux' } as TwentyFourHoursBridge,
      { isElectron: true, platform: 'win32' } as TwentyFourHoursBridge,
      undefined,
    ]) {
      setBridge(bridge);
      act(() => useAppStore.setState({ windowFullScreen: false, railCollapsed: false }));
      renderShell();
      expect(sidebarHeader.dataset.macTrafficLightInset).toBe('none');
      expect(sidebarHeader.classList.contains('pl-[78px]')).toBe(false);
      expect(sidebarHeader.classList.contains('pl-4')).toBe(true);
      expect(sidebarHeader.classList.contains('pr-2.5')).toBe(true);
      expect(sidebarHeader.classList.contains('mac-titlebar-drag')).toBe(false);
      expect(sidebarHeader.classList.contains('shell-titlebar-header')).toBe(true);
      expect(sidebarHeader.classList.contains('mac-titlebar-header')).toBe(false);
      expect(sidebarHeader.classList.contains('border-b')).toBe(true);
      expect(sidebarHeader.classList.contains('border-b-0')).toBe(false);
      expect(sidebarHeader.querySelector('[data-testid="sidebar-brand-button"]')).not.toBeNull();
      expect(topBar.dataset.macTrafficLightInset).toBe('none');
      expect(topBar.classList.contains('shell-titlebar-header')).toBe(true);
      expect(topBar.classList.contains('mac-titlebar-header')).toBe(false);
      expect(topBar.classList.contains('mac-titlebar-drag')).toBe(false);

      act(() => useAppStore.setState({ railCollapsed: true }));
      expect(sidebarHeader.dataset.macTrafficLightInset).toBe('none');
      expect(topBar.dataset.macTrafficLightInset).toBe('none');
      expect(topBar.classList.contains('mac-titlebar-header')).toBe(false);
      expect(topBar.classList.contains('mac-topbar-collapsed-inset')).toBe(false);
    }
  });

  it('syncs fullscreen transitions, cleans up subscriptions, and calls setWindowTheme on init & theme switches', async () => {
    const themeCalls: WindowThemePayload[] = [];
    const setWindowTheme = vi.fn((payload: WindowThemePayload) => {
      themeCalls.push(payload);
      return Promise.resolve();
    });
    let fullScreenListener: ((isFullScreen: boolean) => void) | null = null;
    const unsubscribeFullScreen = vi.fn();
    const getWindowFullScreen = vi.fn(async () => true);

    setBridge({
      isElectron: true,
      platform: 'darwin',
      setWindowTheme,
      getWindowFullScreen,
      onFullScreenChange: (cb) => {
        fullScreenListener = cb;
        return unsubscribeFullScreen;
      },
    });

    useAppStore.setState({ activeView: 'board', activeWorkspace: null, workspaces: [], loadingWorkspaces: true });
    await act(async () => {
      root.render(createElement(App));
      await Promise.resolve();
    });

    // Expanded App shell defaults to 256px dynamic rail width (safe clearance for single-row macOS header)
    const appShell = host.querySelector<HTMLElement>('[data-testid="app-shell"]')!;
    expect(appShell.style.getPropertyValue('--rail-width')).toBe('256px');

    // Initial theme sync ran on mount
    expect(setWindowTheme).toHaveBeenCalledWith({
      theme: 'dark',
      backgroundColor: getThemePreset('dark').appBackground,
    });

    // Initial fullscreen query resolves true -> insets cleared
    await vi.waitFor(() => {
      expect(useAppStore.getState().windowFullScreen).toBe(true);
    });
    expect(
      host.querySelector<HTMLElement>('[data-testid="sidebar-header"]')?.dataset.macTrafficLightInset,
    ).toBe('none');

    // Leaving fullscreen enables traffic-light safe area live
    act(() => fullScreenListener?.(false));
    expect(useAppStore.getState().windowFullScreen).toBe(false);
    expect(
      host.querySelector<HTMLElement>('[data-testid="sidebar-header"]')?.dataset.macTrafficLightInset,
    ).toBe('expanded');

    // Showing InsecureNetworkBanner keeps TopBar pinned as the first top-row element above the warning
    act(() => {
      useAppStore.setState({
        health: {
          ok: true,
          version: '0.1.0',
          uptimeSec: 10,
          host: '0.0.0.0',
          port: 24042,
          insecureNonLoopback: true,
          platform: 'darwin',
          pid: 1234,
          ptyBackend: 'node-pty',
          storageBackend: 'sqlite',
        } as never,
      });
    });
    const mountedTopBar = host.querySelector<HTMLElement>('[data-testid="top-bar"]')!;
    const insecureBanner = host.querySelector<HTMLElement>('[data-testid="insecure-network-banner"]')!;
    expect(mountedTopBar).not.toBeNull();
    expect(insecureBanner).not.toBeNull();
    expect(mountedTopBar.parentElement?.firstElementChild).toBe(mountedTopBar);
    expect(
      mountedTopBar.compareDocumentPosition(insecureBanner) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(mountedTopBar.classList.contains('mac-titlebar-drag')).toBe(true);

    // Entering fullscreen clears safe area live
    act(() => fullScreenListener?.(true));
    expect(useAppStore.getState().windowFullScreen).toBe(true);
    expect(
      host.querySelector<HTMLElement>('[data-testid="sidebar-header"]')?.dataset.macTrafficLightInset,
    ).toBe('none');

    // Switching themes syncs native appearance + exact preset --bg-app hex color
    act(() => useAppStore.getState().setThemePreset('everforest-light'));
    expect(themeCalls.at(-1)).toEqual({
      theme: 'light',
      backgroundColor: '#f1edd8',
    });

    act(() => useAppStore.getState().setThemePreset('tokyo-night'));
    expect(themeCalls.at(-1)).toEqual({
      theme: 'dark',
      backgroundColor: '#16161e',
    });

    act(() => useAppStore.getState().toggleTheme());
    expect(themeCalls.at(-1)).toEqual({
      theme: 'light',
      backgroundColor: '#f1edd8',
    });

    // Unmounting releases the fullscreen IPC listener
    act(() => root.unmount());
    expect(unsubscribeFullScreen).toHaveBeenCalledTimes(1);
    root = createRoot(host);
  });

  it('syncs saved theme pre-paint from index.html and defines drag/no-drag CSS rules in index.css', () => {
    const prePaintCalls: WindowThemePayload[] = [];
    const page = new JSDOM(indexHtml, {
      url: 'https://renderer.test/',
      runScripts: 'dangerously',
      beforeParse(win) {
        win.localStorage.setItem('24hours:theme', 'everforest-dark');
        (win as unknown as Window).twentyFourHours = {
          isElectron: true,
          platform: 'darwin',
          setWindowTheme: (payload) => {
            prePaintCalls.push(payload);
          },
        };
      },
    });
    try {
      expect(prePaintCalls).toEqual([{ theme: 'dark', backgroundColor: '#21282c' }]);
    } finally {
      page.window.close();
    }

    const css = readFileSync(join(import.meta.dirname, '../src/index.css'), 'utf8').replace(/\r\n/g, '\n');
    expect(css).toContain('.mac-titlebar-drag');
    expect(css).toContain('.shell-titlebar-header,\n.mac-titlebar-header,\n.win-titlebar-header');
    expect(css).toContain('height: 40px;');
    expect(css).toContain('min-height: 40px;');
    expect(css).toContain('padding-left: 78px;');
    expect(css).toContain(":is(.shell-titlebar-header, .mac-titlebar-header, .win-titlebar-header)\n    [data-testid='top-pane-pills']");
    expect(css).toContain('max-height: 38px;');
    expect(css).toContain('overflow-y: hidden;');
    expect(css).toContain('scrollbar-width: thin;');
    expect(css).not.toContain('scrollbar-width: none;');
    expect(css).toContain(":is(.shell-titlebar-header, .mac-titlebar-header, .win-titlebar-header)\n    [data-testid='top-pane-pills']::-webkit-scrollbar");
    expect(css).toContain('height: 4px;');
    expect(css).toContain(":is(.shell-titlebar-header, .mac-titlebar-header, .win-titlebar-header)\n    :is(button, input, .h-7):not([data-testid='topbar-squad-menu'] *)");
    expect(css).toContain('max-height: 32px;');
    expect(css).toContain(":is(.shell-titlebar-header, .mac-titlebar-header, .win-titlebar-header)\n    [data-testid='top-pane-pills']\n    :is(button, input, .h-7)");
    expect(css).toContain('max-height: 30px;');
    expect(css).toContain(":is(.shell-titlebar-header, .mac-titlebar-header, .win-titlebar-header)\n    [data-testid='sidebar-collapse-button']");
    expect(css).toContain('max-width: 32px;');
    expect(css).toContain('-webkit-app-region: drag');
    expect(css).toContain('.mac-titlebar-no-drag');
    expect(css).toContain("-webkit-app-region: no-drag");
    expect(css).toContain("[draggable='true']");
    expect(css).toContain('.mac-topbar-collapsed-inset');
    expect(css).toContain('calc(78px - var(--rail-width, 3rem))');
  });
});

describe('settings overlay inline inset', () => {
  // 盖满窗口的设置浮层：macOS 左右留出红绿灯的安全距离，Windows 与 Linux 用常规 24px
  it.each([
    ['darwin', MAC_TRAFFIC_LIGHT_SAFE_INSET_PX],
    ['win32', OVERLAY_INLINE_INSET_PX],
    ['linux', OVERLAY_INLINE_INSET_PX],
  ] as const)('uses %s-specific spacing', (platform, inset) => {
    expect(resolveOverlayInlineInsetPx({ isElectron: true, platform })).toBe(inset);
  });

  it('uses the regular spacing in the browser', () => {
    expect(resolveOverlayInlineInsetPx(undefined)).toBe(OVERLAY_INLINE_INSET_PX);
    expect(resolveOverlayInlineInsetPx({ isElectron: false, platform: 'darwin' })).toBe(OVERLAY_INLINE_INSET_PX);
  });
});
