// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task, WorkspaceConfig } from '@24hours/shared';
import indexHtml from '../index.html?raw';
import { App } from '../src/App';
import { apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { TaskDetailDrawer } from '../src/components/board/TaskDetailDrawer';
import { SidebarRail } from '../src/components/layout/SidebarRail';
import { TopBar } from '../src/components/layout/TopBar';
import { useAppStore } from '../src/store/appStore';
import { getThemePreset } from '../src/theme/presets';
import {
  WINDOWS_TITLE_BAR_OVERLAY_HEIGHT_PX,
  WINDOWS_TITLE_BAR_OVERLAY_INSET_PX,
  hasWindowsLeftOverlay,
  isWindowsElectronDesktop,
  resolveWindowTitleBarLayout,
  type WindowControlsOverlayLike,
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

const demoTask: Task = {
  id: 'task_win_drawer',
  seq: 37,
  workspaceId: 'ws-win',
  title: 'Verify Windows overlay clearance',
  description: 'Drawer close button must stay clear of native titleBarOverlay.',
  status: 'active',
  priority: 'high',
  source: 'manual',
  labels: [],
  reviewRound: 1,
  maxReviewRounds: 3,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('Windows integrated titleBarOverlay insets (LTR/RTL), 40px header height lock, TaskDetailDrawer offset, drag regions, and fullscreen sync', () => {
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

  function setNavigatorOverlay(overlay: WindowControlsOverlayLike | undefined): void {
    Object.defineProperty(navigator, 'windowControlsOverlay', {
      configurable: true,
      writable: true,
      value: overlay,
    });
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
    setNavigatorOverlay(undefined);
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
    setNavigatorOverlay(undefined);
    useAppStore.setState(originalState, true);
    localStorage.clear();
    if (!hadScrollIntoView) Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves Windows titleBarOverlay layout purely for win32 Electron (LTR/RTL) vs fullscreen/macOS/Linux/Web', () => {
    expect(WINDOWS_TITLE_BAR_OVERLAY_INSET_PX).toBe(138);
    expect(WINDOWS_TITLE_BAR_OVERLAY_HEIGHT_PX).toBe(40);
    expect(isWindowsElectronDesktop({ isElectron: true, platform: 'win32' })).toBe(true);
    expect(isWindowsElectronDesktop({ isElectron: true, platform: 'darwin' })).toBe(false);
    expect(isWindowsElectronDesktop({ isElectron: true, platform: 'linux' })).toBe(false);
    expect(isWindowsElectronDesktop({ isElectron: false, platform: 'win32' })).toBe(false);
    expect(isWindowsElectronDesktop(undefined)).toBe(false);

    expect(
      hasWindowsLeftOverlay({
        visible: true,
        getTitlebarAreaRect: () => ({ x: 0, y: 0, width: 1142, height: 40 }),
      }),
    ).toBe(false);
    expect(
      hasWindowsLeftOverlay({
        visible: true,
        getTitlebarAreaRect: () => ({ x: 138, y: 0, width: 1142, height: 40 }),
      }),
    ).toBe(true);

    // Windows non-fullscreen desktop (LTR)
    expect(
      resolveWindowTitleBarLayout({
        bridge: { isElectron: true, platform: 'win32' },
        isFullScreen: false,
        railCollapsed: false,
        windowsLeftOverlay: false,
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
      sidebarWindowsExpandedInset: true,
      sidebarWindowsRtlExpandedSpacer: false,
      sidebarWindowsCollapsedSpacer: false,
      enableTopBarWindowDrag: true,
      enableSidebarWindowDrag: true,
      drawerWindowsOverlayOffset: true,
    });

    // Windows expanded RTL relocates sidebar brand button below 40px strip to prevent crowding next to 138px controls
    expect(
      resolveWindowTitleBarLayout({
        bridge: { isElectron: true, platform: 'win32' },
        isFullScreen: false,
        railCollapsed: false,
        windowsLeftOverlay: true,
      }),
    ).toMatchObject({
      isWindowsDesktop: true,
      topBarWindowsOverlayInset: true,
      sidebarWindowsExpandedInset: true,
      sidebarWindowsRtlExpandedSpacer: true,
      sidebarWindowsCollapsedSpacer: false,
      drawerWindowsOverlayOffset: true,
    });

    // Windows collapsed RTL relocates sidebar brand button below 40px overlay strip
    expect(
      resolveWindowTitleBarLayout({
        bridge: { isElectron: true, platform: 'win32' },
        isFullScreen: false,
        railCollapsed: true,
        windowsLeftOverlay: true,
      }),
    ).toMatchObject({
      isWindowsDesktop: true,
      topBarWindowsOverlayInset: true,
      sidebarWindowsExpandedInset: false,
      sidebarWindowsRtlExpandedSpacer: false,
      sidebarWindowsCollapsedSpacer: true,
      drawerWindowsOverlayOffset: true,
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
      drawerWindowsOverlayOffset: true,
    });

    // Windows fullscreen clears all overlay insets, drawer offset, and drag regions
    expect(
      resolveWindowTitleBarLayout({
        bridge: { isElectron: true, platform: 'win32' },
        isFullScreen: true,
        railCollapsed: false,
        windowsLeftOverlay: true,
      }),
    ).toMatchObject({
      isWindowsDesktop: true,
      hasWindowsOverlayInset: false,
      topBarWindowsOverlayInset: false,
      sidebarWindowsExpandedInset: false,
      sidebarWindowsRtlExpandedSpacer: false,
      sidebarWindowsCollapsedSpacer: false,
      enableTopBarWindowDrag: false,
      enableSidebarWindowDrag: false,
      drawerWindowsOverlayOffset: false,
    });

    // macOS, Linux, and Web never enable Windows overlay inset or drawer offset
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
        sidebarWindowsExpandedInset: false,
        sidebarWindowsRtlExpandedSpacer: false,
        sidebarWindowsCollapsedSpacer: false,
        drawerWindowsOverlayOffset: false,
      });
    }
  });

  it('applies 40px header height lock, LTR/RTL overlay insets, drag/no-drag exclusions, and RTL collapsed spacer on Windows non-fullscreen', () => {
    const geometryListeners = new Set<() => void>();
    let overlayX = 0;
    setNavigatorOverlay({
      visible: true,
      getTitlebarAreaRect: () => ({ x: overlayX, y: 0, width: 1142, height: 40 }),
      addEventListener: (type, cb) => {
        if (type === 'geometrychange') geometryListeners.add(cb);
      },
      removeEventListener: (type, cb) => {
        if (type === 'geometrychange') geometryListeners.delete(cb);
      },
    });
    setBridge({ isElectron: true, platform: 'win32' });
    renderShell();

    const sidebarHeader = host.querySelector<HTMLElement>('[data-testid="sidebar-header"]')!;
    const topBar = host.querySelector<HTMLElement>('[data-testid="top-bar"]')!;

    // 1. LTR expanded: TopBar and SidebarRail both lock to 40px header height & apply overlay insets
    expect(topBar.dataset.winTitlebarOverlayInset).toBe('right');
    expect(topBar.dataset.macTrafficLightInset).toBe('none');
    expect(topBar.classList.contains('win-topbar-overlay-inset')).toBe(true);
    expect(topBar.classList.contains('win-titlebar-header')).toBe(true);
    expect(topBar.classList.contains('win-titlebar-drag')).toBe(true);
    expect(topBar.classList.contains('mac-titlebar-drag')).toBe(false);

    expect(sidebarHeader.dataset.macTrafficLightInset).toBe('none');
    expect(sidebarHeader.dataset.winTitlebarOverlayInset).toBe('left');
    expect(sidebarHeader.classList.contains('win-titlebar-drag')).toBe(true);
    expect(sidebarHeader.classList.contains('win-titlebar-header')).toBe(true);
    expect(sidebarHeader.classList.contains('win-sidebar-overlay-inset')).toBe(true);
    expect(sidebarHeader.classList.contains('pl-4')).toBe(true);
    expect(sidebarHeader.classList.contains('pr-2.5')).toBe(true);
    expect(sidebarHeader.classList.contains('mac-titlebar-drag')).toBe(false);
    expect(sidebarHeader.classList.contains('pl-[78px]')).toBe(false);
    expect(sidebarHeader.querySelector('[data-testid="sidebar-brand-button"]')).not.toBeNull();
    expect(
      host.querySelector('[data-testid="sidebar-workspaces"] [data-testid="sidebar-brand-button"]'),
    ).toBeNull();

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

    // 2. Switching to RTL geometry (titlebar-area-x = 138px) while expanded relocates brand below 40px strip and keeps only collapse button in header
    overlayX = 138;
    act(() => {
      for (const cb of geometryListeners) cb();
    });
    expect(sidebarHeader.dataset.winTitlebarOverlayInset).toBe('expanded-rtl');
    expect(sidebarHeader.classList.contains('win-sidebar-overlay-inset')).toBe(true);
    expect(sidebarHeader.classList.contains('justify-end')).toBe(true);
    expect(sidebarHeader.querySelector('[data-testid="sidebar-brand-button"]')).toBeNull();
    expect(sidebarHeader.querySelector('[data-testid="sidebar-collapse-button"]')).not.toBeNull();
    const relocatedExpandedBrand = host.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-workspaces"] [data-testid="sidebar-brand-button"]',
    );
    expect(relocatedExpandedBrand).not.toBeNull();
    expect(relocatedExpandedBrand!.querySelector('[data-brand-icon="night-watch"]')?.className).toContain('size-[18px]');
    act(() => useAppStore.setState({ activeView: 'settings' }));
    act(() => relocatedExpandedBrand!.click());
    expect(useAppStore.getState().activeView).toBe('panes');

    // 3. Collapsed rail in LTR keeps brand button in 40px header
    overlayX = 0;
    act(() => {
      for (const cb of geometryListeners) cb();
      useAppStore.setState({ railCollapsed: true });
    });
    expect(sidebarHeader.dataset.winTitlebarOverlayInset).toBe('none');
    expect(sidebarHeader.querySelector('[data-testid="sidebar-brand-button"]')).not.toBeNull();

    // 4. Switching to RTL geometry (titlebar-area-x = 138px) while collapsed relocates collapsed brand button below 40px strip
    overlayX = 138;
    act(() => {
      for (const cb of geometryListeners) cb();
    });
    expect(sidebarHeader.dataset.winTitlebarOverlayInset).toBe('collapsed-spacer');
    expect(sidebarHeader.querySelectorAll('button')).toHaveLength(0);
    const relocatedBrand = host.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-workspaces"] [data-testid="sidebar-brand-button"]',
    );
    expect(relocatedBrand).not.toBeNull();
    act(() => useAppStore.setState({ activeView: 'settings' }));
    act(() => relocatedBrand!.click());
    expect(useAppStore.getState().activeView).toBe('panes');

    // Mobile drawer open disables sidebar-header drag on narrow screens
    renderShell(true);
    expect(sidebarHeader.classList.contains('win-titlebar-drag')).toBe(false);
  });

  it('offsets TaskDetailDrawer below Windows 40px titleBarOverlay so drawer close never hits native close button', async () => {
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({
      task: demoTask,
      reviews: [],
      handoffs: [],
      events: [],
    });
    const onClose = vi.fn();

    // 1. Windows non-fullscreen: drawer starts below 40px overlay and close button closes only the drawer
    setBridge({ isElectron: true, platform: 'win32' });
    await act(async () => {
      root.render(
        createElement(TaskDetailDrawer, {
          task: demoTask,
          workspace: demoWorkspace,
          onClose,
          onUpdated: vi.fn(),
        }),
      );
      await Promise.resolve();
    });

    const drawer = host.querySelector<HTMLElement>('[data-testid="task-detail-drawer"]')!;
    expect(drawer).not.toBeNull();
    expect(drawer.dataset.winTitlebarOverlayOffset).toBe('top');
    expect(drawer.classList.contains('win-drawer-overlay-offset')).toBe(true);
    expect(drawer.classList.contains('inset-x-0')).toBe(true);
    expect(drawer.classList.contains('bottom-0')).toBe(true);
    expect(drawer.classList.contains('inset-0')).toBe(false);

    const closeBtn = drawer.querySelector<HTMLButtonElement>('[data-testid="close-task-drawer"]')!;
    expect(closeBtn).not.toBeNull();
    act(() => closeBtn.click());
    expect(onClose).toHaveBeenCalledTimes(1);

    // 2. Windows fullscreen (F11): drawer reclaims full height (inset-0, no offset)
    act(() => useAppStore.setState({ windowFullScreen: true }));
    expect(drawer.dataset.winTitlebarOverlayOffset).toBe('none');
    expect(drawer.classList.contains('win-drawer-overlay-offset')).toBe(false);
    expect(drawer.classList.contains('inset-0')).toBe(true);

    // 3. macOS, Linux, and Web: zero Windows drawer offset
    for (const bridge of [
      { isElectron: true, platform: 'darwin' } as TwentyFourHoursBridge,
      { isElectron: true, platform: 'linux' } as TwentyFourHoursBridge,
      undefined,
    ]) {
      setBridge(bridge);
      await act(async () => {
        useAppStore.setState({ windowFullScreen: false });
        root.render(
          createElement(TaskDetailDrawer, {
            task: demoTask,
            workspace: demoWorkspace,
            onClose,
            onUpdated: vi.fn(),
          }),
        );
        await Promise.resolve();
      });
      expect(drawer.dataset.winTitlebarOverlayOffset).toBe('none');
      expect(drawer.classList.contains('win-drawer-overlay-offset')).toBe(false);
      expect(drawer.classList.contains('inset-0')).toBe(true);
    }
  });

  it('removes Windows overlay insets & height lock in fullscreen and never adds them on macOS, Linux, or Web', () => {
    // Windows fullscreen (F11)
    setBridge({ isElectron: true, platform: 'win32' });
    useAppStore.setState({ windowFullScreen: true });
    renderShell();

    const sidebarHeader = host.querySelector<HTMLElement>('[data-testid="sidebar-header"]')!;
    const topBar = host.querySelector<HTMLElement>('[data-testid="top-bar"]')!;
    expect(topBar.dataset.winTitlebarOverlayInset).toBe('none');
    expect(topBar.classList.contains('win-topbar-overlay-inset')).toBe(false);
    expect(topBar.classList.contains('win-titlebar-header')).toBe(false);
    expect(topBar.classList.contains('win-titlebar-drag')).toBe(false);
    expect(sidebarHeader.dataset.winTitlebarOverlayInset).toBe('none');
    expect(sidebarHeader.classList.contains('win-sidebar-overlay-inset')).toBe(false);
    expect(sidebarHeader.classList.contains('win-titlebar-header')).toBe(false);
    expect(sidebarHeader.classList.contains('win-titlebar-drag')).toBe(false);

    // macOS, Linux, and Web have zero Windows overlay classes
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
      expect(topBar.classList.contains('win-titlebar-header')).toBe(false);
      expect(topBar.classList.contains('win-titlebar-drag')).toBe(false);
      expect(sidebarHeader.dataset.winTitlebarOverlayInset).toBe('none');
      expect(sidebarHeader.classList.contains('win-sidebar-overlay-inset')).toBe(false);
      expect(sidebarHeader.classList.contains('win-titlebar-header')).toBe(false);
      expect(sidebarHeader.classList.contains('win-titlebar-drag')).toBe(false);
    }
  });

  it('syncs Windows fullscreen (F11) transitions live, syncs themes, and defines LTR/RTL + 40px font-size CSS rules', async () => {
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
    expect(mountedTopBar.classList.contains('win-titlebar-header')).toBe(true);
    expect(themeCalls).toContainEqual({
      theme: 'dark',
      backgroundColor: getThemePreset('dark').appBackground,
    });

    // Enter fullscreen (F11) -> reclaims overlay inset & height lock live
    act(() => fullScreenListener?.(true));
    expect(mountedTopBar.dataset.winTitlebarOverlayInset).toBe('none');
    expect(mountedTopBar.classList.contains('win-topbar-overlay-inset')).toBe(false);
    expect(mountedTopBar.classList.contains('win-titlebar-header')).toBe(false);
    expect(mountedTopBar.classList.contains('win-titlebar-drag')).toBe(false);

    // Leave fullscreen -> restores overlay inset, height lock, & drag region live
    act(() => fullScreenListener?.(false));
    expect(mountedTopBar.dataset.winTitlebarOverlayInset).toBe('right');
    expect(mountedTopBar.classList.contains('win-topbar-overlay-inset')).toBe(true);
    expect(mountedTopBar.classList.contains('win-titlebar-header')).toBe(true);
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

    // CSS contract check for LTR/RTL env() insets, unified 40px height lock across uiFontSize 11..18, visible 4px scrollbar budget, and drawer top offset
    const css = readFileSync(join(import.meta.dirname, '../src/index.css'), 'utf8').replace(/\r\n/g, '\n');
    expect(css).toContain('.win-titlebar-drag');
    expect(css).toContain('.shell-titlebar-header');
    expect(css).toContain('.win-titlebar-header');
    expect(css).toContain('height: 40px');
    expect(css).toContain('max-height: 38px');
    expect(css).toContain('max-height: 32px');
    expect(css).toContain('max-height: 30px');
    expect(css).toContain('scrollbar-width: thin');
    expect(css).toContain('height: 4px');
    expect(css).not.toContain('scrollbar-width: none');
    expect(css).toContain("[data-testid='top-pane-pills']::-webkit-scrollbar");
    expect(css).toContain("[data-testid='sidebar-collapse-button']");
    expect(css).toContain('--win-titlebar-overlay-left: clamp(0px, env(titlebar-area-x, 0px), 220px)');
    expect(css).toContain('--win-titlebar-overlay-right: clamp(\n    0px,');
    expect(css).toContain('env(titlebar-area-width, calc(100vw - 138px))');
    expect(css).toContain('.win-sidebar-overlay-inset');
    expect(css).toContain('padding-left: calc(var(--win-titlebar-overlay-left) + 1rem);');
    expect(css).toContain('.win-drawer-overlay-offset');
    expect(css).toContain('env(titlebar-area-height, 40px)');
    expect(css).toContain(".win-titlebar-drag [draggable='true']");

    act(() => root.unmount());
    expect(unsubscribeFullScreen).toHaveBeenCalledTimes(1);
    root = createRoot(host);
  });

  it.each(['linux', 'darwin', 'win32'] as const)('reveals offscreen tabs without moving focus or undoing wheel scroll on %s', (platform) => {
    setBridge({ isElectron: true, platform });
    renderShell();
    const strip = host.querySelector<HTMLElement>('[data-testid="top-pane-pills"]')!;
    const board = strip.querySelector<HTMLElement>('[data-testid="topbar-tab-board"]')!;
    const first = strip.querySelector<HTMLElement>('[role="tab"]')!;
    Object.defineProperties(strip, { scrollWidth: { value: 400 }, clientWidth: { value: 240 } });
    vi.spyOn(strip, 'getBoundingClientRect').mockReturnValue(new DOMRect(80, 0, 240, 32));
    vi.spyOn(board, 'getBoundingClientRect').mockImplementation(() => new DOMRect(380 - strip.scrollLeft, 0, 100, 30));
    vi.spyOn(first, 'getBoundingClientRect').mockImplementation(() => new DOMRect(80 - strip.scrollLeft, 0, 90, 30));
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="command-palette-trigger"]')!;
    trigger.focus();
    act(() => useAppStore.getState().setActiveView('board'));
    expect(board.getBoundingClientRect().right).toBeLessThanOrEqual(strip.getBoundingClientRect().right);
    expect(document.activeElement).toBe(trigger);
    strip.dispatchEvent(new WheelEvent('wheel', { deltaY: -50, cancelable: true }));
    const manual = strip.scrollLeft;
    act(() => useAppStore.setState({ panes: [...useAppStore.getState().panes] }));
    expect(strip.scrollLeft).toBe(manual);
    act(() => useAppStore.getState().setActiveView('panes'));
    expect(first.getBoundingClientRect().left).toBeGreaterThanOrEqual(strip.getBoundingClientRect().left);
    expect(document.activeElement).toBe(trigger);
  });

  it('translates vertical mouse wheel into horizontal scrollLeft on overflowing top-pane-pills without intercepting non-overflow or horizontal wheel', () => {
    setBridge({ isElectron: true, platform: 'win32' });
    renderShell();

    const strip = host.querySelector<HTMLDivElement>('[data-testid="top-pane-pills"]')!;
    expect(strip).not.toBeNull();
    let scrollWidthValue = 640;
    let clientWidthValue = 280;
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, get: () => scrollWidthValue });
    Object.defineProperty(strip, 'clientWidth', { configurable: true, get: () => clientWidthValue });
    strip.scrollLeft = 0;

    // 1. Vertical wheel (pixel mode) scrolls horizontally and prevents default
    const wheelDown = new WheelEvent('wheel', { deltaY: 120, deltaX: 0, deltaMode: 0, cancelable: true });
    strip.dispatchEvent(wheelDown);
    expect(wheelDown.defaultPrevented).toBe(true);
    expect(strip.scrollLeft).toBe(120);

    // 2. Vertical wheel (line mode) scales cleanly into pixel scrollLeft
    const wheelLines = new WheelEvent('wheel', { deltaY: 3, deltaX: 0, deltaMode: 1, cancelable: true });
    strip.dispatchEvent(wheelLines);
    expect(wheelLines.defaultPrevented).toBe(true);
    expect(strip.scrollLeft).toBe(168);

    // 3. Ctrl/Meta + wheel (browser zoom & trackpad pinch-to-zoom) is NOT intercepted
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }] as const) {
      const wheelZoom = new WheelEvent('wheel', {
        deltaY: 120,
        deltaX: 0,
        cancelable: true,
        ...modifier,
      });
      strip.dispatchEvent(wheelZoom);
      expect(wheelZoom.defaultPrevented).toBe(false);
      expect(strip.scrollLeft).toBe(168);
    }

    // 4. Pure horizontal trackpad/wheel gesture is NOT intercepted
    const wheelHorizontal = new WheelEvent('wheel', { deltaY: 0, deltaX: 60, cancelable: true });
    strip.dispatchEvent(wheelHorizontal);
    expect(wheelHorizontal.defaultPrevented).toBe(false);
    expect(strip.scrollLeft).toBe(168);

    // 5. Non-overflowing tab strip does NOT intercept vertical wheel
    scrollWidthValue = 240;
    clientWidthValue = 280;
    const wheelNoOverflow = new WheelEvent('wheel', { deltaY: 80, deltaX: 0, cancelable: true });
    strip.dispatchEvent(wheelNoOverflow);
    expect(wheelNoOverflow.defaultPrevented).toBe(false);
    expect(strip.scrollLeft).toBe(168);
  });
});
