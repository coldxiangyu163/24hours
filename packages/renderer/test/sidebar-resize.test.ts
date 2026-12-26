// @vitest-environment jsdom
import type { PaneConfig, PaneRuntimeState, WorkspaceConfig } from '@24hours/shared';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { wsClient } from '../src/api/ws';
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  getMaxSidebarWidth,
  loadPreferredSidebarWidth,
  loadSidebarWidth,
  MAX_SIDEBAR_VIEWPORT_RATIO,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  normalizePreferredSidebarWidth,
  saveSidebarWidth,
  SIDEBAR_KEYBOARD_LARGE_STEP_PX,
  SIDEBAR_KEYBOARD_STEP_PX,
  SIDEBAR_WIDTH_STORAGE_KEY,
  SidebarRail,
} from '../src/components/layout/SidebarRail';
import { useAppStore } from '../src/store/appStore';

vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

const timestamp = '2026-01-01T00:00:00.000Z';
const devPaneConfig: PaneConfig = {
  id: 'pane-dev',
  workspaceId: 'ws-1',
  name: 'Dev',
  role: 'dev',
  adapterId: 'shell',
  cwd: '/repo',
  permissionScope: 'workspace-write',
  autoRestart: true,
  persistent: true,
  order: 0,
};
const devPaneRuntime: PaneRuntimeState = {
  paneId: devPaneConfig.id,
  workspaceId: devPaneConfig.workspaceId,
  name: devPaneConfig.name,
  role: devPaneConfig.role,
  adapterId: devPaneConfig.adapterId,
  cwd: '/repo',
  status: 'idle',
  statusSource: 'manual',
  pid: 101,
  cols: 80,
  rows: 24,
  restartCount: 0,
  stalled: false,
};
const workspace: WorkspaceConfig = {
  id: 'ws-1',
  name: '24hours',
  repoPath: '/repo',
  defaultBranch: 'main',
  worktreeEnabled: true,
  maxReviewRounds: 2,
  draftWaitMs: 15_000,
  stallTimeoutMs: 60_000,
  verifyCommands: [],
  panes: [devPaneConfig],
  patrols: [],
  autoStartPanes: true,
  createdAt: timestamp,
  updatedAt: timestamp,
};

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
}

function mockMatchMedia(isDesktop: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => {
      const matches = query.includes('min-width: 48rem')
        ? isDesktop
        : query.includes('max-width: 639px')
          ? !isDesktop
          : false;
      return {
        matches,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

describe('sidebar width helpers', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('clamps widths against min, max, and 42% viewport ratio safely', () => {
    expect(MIN_SIDEBAR_WIDTH).toBe(220);
    expect(DEFAULT_SIDEBAR_WIDTH).toBe(256);
    expect(MAX_SIDEBAR_WIDTH).toBe(440);
    expect(MAX_SIDEBAR_VIEWPORT_RATIO).toBe(0.42);

    expect(getMaxSidebarWidth(1440)).toBe(440);
    expect(getMaxSidebarWidth(1024)).toBe(Math.floor(1024 * 0.42));
    expect(getMaxSidebarWidth(768)).toBe(Math.floor(768 * 0.42));
    expect(getMaxSidebarWidth(480)).toBe(MIN_SIDEBAR_WIDTH);

    expect(clampSidebarWidth(100, 1440)).toBe(MIN_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(999, 1440)).toBe(MAX_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(400, 768)).toBe(322);
    expect(clampSidebarWidth(300.6, 1440)).toBe(301);
    expect(clampSidebarWidth(Number.NaN, 1440)).toBe(DEFAULT_SIDEBAR_WIDTH);
    expect(clampSidebarWidth(Number.POSITIVE_INFINITY, 768)).toBe(DEFAULT_SIDEBAR_WIDTH);
  });

  it('loads and saves persisted sidebar width with malformed fallback', () => {
    expect(loadSidebarWidth(1440)).toBe(DEFAULT_SIDEBAR_WIDTH);

    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, 'not-a-number');
    expect(loadSidebarWidth(1440)).toBe(DEFAULT_SIDEBAR_WIDTH);

    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, '-50');
    expect(loadSidebarWidth(1440)).toBe(DEFAULT_SIDEBAR_WIDTH);

    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, '   ');
    expect(loadSidebarWidth(1440)).toBe(DEFAULT_SIDEBAR_WIDTH);

    expect(saveSidebarWidth(360, 1440)).toBe(360);
    expect(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('360');
    expect(loadPreferredSidebarWidth()).toBe(360);
    expect(loadSidebarWidth(1440)).toBe(360);
    expect(loadSidebarWidth(768)).toBe(322);

    // Preferred width clamps strictly to [MIN, MAX] without truncating to a narrow startup viewport
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, '440');
    expect(loadPreferredSidebarWidth()).toBe(440);
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, '999');
    expect(loadPreferredSidebarWidth()).toBe(MAX_SIDEBAR_WIDTH);
    expect(normalizePreferredSidebarWidth(100)).toBe(MIN_SIDEBAR_WIDTH);
    expect(normalizePreferredSidebarWidth(Number.NaN)).toBe(DEFAULT_SIDEBAR_WIDTH);
  });
});

describe('sidebar drag resize, keyboard accessibility, terminal debounce, and OS chrome parity', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalBridge = window.twentyFourHours;
  const originalOverlay = Object.getOwnPropertyDescriptor(navigator, 'windowControlsOverlay');

  beforeEach(() => {
    localStorage.clear();
    setViewportWidth(1440);
    mockMatchMedia(true);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';

    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    vi.spyOn(wsClient, 'subscribeWorkspace').mockImplementation(() => {});
    vi.spyOn(wsClient, 'onStatus').mockReturnValue(() => {});
    vi.spyOn(wsClient, 'onEvent').mockReturnValue(() => {});

    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        locale: 'en',
        railCollapsed: false,
        sidebarResizing: false,
        windowFullScreen: false,
        activeView: 'panes',
        workspaces: [workspace],
        activeWorkspaceId: workspace.id,
        activeWorkspace: workspace,
        panes: [devPaneRuntime],
        focusedPaneId: devPaneConfig.id,
        fetchHealth: vi.fn().mockResolvedValue(undefined),
        fetchAdapters: vi.fn().mockResolvedValue(undefined),
        fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
      },
      true,
    );

    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    localStorage.clear();
    if (originalBridge === undefined) {
      delete window.twentyFourHours;
    } else {
      window.twentyFourHours = originalBridge;
    }
    if (originalOverlay) {
      Object.defineProperty(navigator, 'windowControlsOverlay', originalOverlay);
    } else {
      Reflect.deleteProperty(navigator, 'windowControlsOverlay');
    }
    useAppStore.setState(useAppStore.getInitialState(), true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function query<T extends HTMLElement = HTMLElement>(testId: string): T | null {
    return host.querySelector<T>(`[data-testid="${testId}"]`);
  }

  function item<T extends HTMLElement = HTMLElement>(testId: string): T {
    const el = query<T>(testId);
    if (!el) throw new Error(`Missing [data-testid="${testId}"]`);
    return el;
  }

  async function renderApp() {
    await act(() => root.render(createElement(App)));
    await act(async () => { await vi.dynamicImportSettled(); });
  }

  it('supports pointer drag, body cursor lock & cleanup, double-click reset, persistence, and sidebarResizing -> PanesView drag guard', async () => {
    await renderApp();

    const appShell = item('app-shell');
    const handle = item('sidebar-resize-handle');
    expect(appShell.style.getPropertyValue('--rail-width')).toBe('256px');
    expect(handle.getAttribute('role')).toBe('separator');
    expect(handle.getAttribute('tabindex')).toBe('0');
    expect(handle.getAttribute('aria-orientation')).toBe('vertical');
    expect(handle.getAttribute('aria-valuemin')).toBe(String(MIN_SIDEBAR_WIDTH));
    expect(handle.getAttribute('aria-valuemax')).toBe(String(MAX_SIDEBAR_WIDTH));
    expect(handle.getAttribute('aria-valuenow')).toBe('256');
    expect(handle.getAttribute('aria-valuetext')).toBe('256px');
    expect(handle.className).toContain('mac-titlebar-no-drag');
    expect(handle.className).toContain('cursor-col-resize');

    // Start drag: locks body cursor/userSelect and sets appStore.sidebarResizing -> PanesView drag guard
    await act(async () => {
      handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 256 }));
    });
    expect(document.body.style.cursor).toBe('col-resize');
    expect(document.body.style.userSelect).toBe('none');
    expect(useAppStore.getState().sidebarResizing).toBe(true);
    expect(handle.getAttribute('data-resizing')).toBe('true');
    expect(item('panes-stage').className).toContain('select-none');
    expect(item(`pane-slot-${devPaneConfig.id}`).className).toContain('pointer-events-none');

    // Drag right by +104px -> 360px live without writing localStorage until release
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 360 }));
    });
    expect(appShell.style.getPropertyValue('--rail-width')).toBe('360px');
    expect(handle.getAttribute('aria-valuenow')).toBe('360');
    expect(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBeNull();

    // Release -> restores body cursor/userSelect, clears sidebarResizing, persists width
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 360 }));
    });
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');
    expect(useAppStore.getState().sidebarResizing).toBe(false);
    expect(handle.getAttribute('data-resizing')).toBe('false');
    expect(item(`pane-slot-${devPaneConfig.id}`).className).not.toContain('pointer-events-none');
    expect(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('360');

    // Theme menu keeps syncing with dynamic --rail-width
    await act(async () => {
      item('theme-toggle').click();
    });
    const themeMenu = host.querySelector<HTMLElement>('[role="menu"]');
    expect(themeMenu).not.toBeNull();
    expect(themeMenu!.className).toContain('md:left-[calc(var(--rail-width)+0.75rem)]');

    // pointercancel also cleans up body cursor & sidebarResizing reliably
    await act(async () => {
      handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 360 }));
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 400 }));
    });
    expect(useAppStore.getState().sidebarResizing).toBe(true);
    await act(async () => {
      window.dispatchEvent(new Event('pointercancel'));
    });
    expect(document.body.style.cursor).toBe('');
    expect(useAppStore.getState().sidebarResizing).toBe(false);
    expect(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('400');

    // Viewport shrink to 768px re-clamps --rail-width live to floor(768 * 0.42) = 322px, and widens back at 1440px
    await act(async () => {
      setViewportWidth(768);
      window.dispatchEvent(new Event('resize'));
    });
    expect(appShell.style.getPropertyValue('--rail-width')).toBe('322px');
    expect(handle.getAttribute('aria-valuemax')).toBe('322');
    expect(handle.getAttribute('aria-valuenow')).toBe('322');

    await act(async () => {
      setViewportWidth(1440);
      window.dispatchEvent(new Event('resize'));
    });
    expect(appShell.style.getPropertyValue('--rail-width')).toBe('400px');
    expect(handle.getAttribute('aria-valuemax')).toBe('440');

    // Double-click resets back to default 256px and persists
    await act(async () => {
      handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(appShell.style.getPropertyValue('--rail-width')).toBe('256px');
    expect(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('256');
  });

  it('preserves a 440px saved preference when booting at 768px (clamped to 322px) and restores 440px when enlarged back to 1440px', async () => {
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, '440');
    setViewportWidth(768);

    await renderApp();

    const appShell = item('app-shell');
    const handle = item('sidebar-resize-handle');
    // Displays 322px on 768px startup without truncating the stored 440px preference
    expect(appShell.style.getPropertyValue('--rail-width')).toBe('322px');
    expect(handle.getAttribute('aria-valuemax')).toBe('322');
    expect(handle.getAttribute('aria-valuenow')).toBe('322');
    expect(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('440');

    // Clicking the handle with vertical-only pointer jitter (clientX === startX) must NOT overwrite in-memory preference
    await act(async () => {
      handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 322, clientY: 200 }));
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 322, clientY: 204 }));
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 322, clientY: 204 }));
    });
    expect(appShell.style.getPropertyValue('--rail-width')).toBe('322px');
    expect(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('440');

    // Enlarging back to 1440px automatically restores the full 440px preference
    await act(async () => {
      setViewportWidth(1440);
      window.dispatchEvent(new Event('resize'));
    });
    expect(appShell.style.getPropertyValue('--rail-width')).toBe('440px');
    expect(handle.getAttribute('aria-valuemax')).toBe('440');
    expect(handle.getAttribute('aria-valuenow')).toBe('440');
    expect(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('440');
  });

  it('supports keyboard resizing (±16px, Shift ±40px, Home/End, 0 reset), IME guard, and bilingual labels', async () => {
    await renderApp();

    const appShell = item('app-shell');
    const handle = item('sidebar-resize-handle');

    const pressKey = async (key: string, init: KeyboardEventInit = {}) => {
      await act(async () => {
        handle.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
      });
    };

    await pressKey('ArrowRight');
    expect(appShell.style.getPropertyValue('--rail-width')).toBe(`${256 + SIDEBAR_KEYBOARD_STEP_PX}px`);

    await pressKey('ArrowLeft');
    expect(appShell.style.getPropertyValue('--rail-width')).toBe('256px');

    await pressKey('ArrowRight', { shiftKey: true });
    expect(appShell.style.getPropertyValue('--rail-width')).toBe(`${256 + SIDEBAR_KEYBOARD_LARGE_STEP_PX}px`);

    await pressKey('ArrowLeft', { shiftKey: true });
    expect(appShell.style.getPropertyValue('--rail-width')).toBe('256px');

    await pressKey('End');
    expect(appShell.style.getPropertyValue('--rail-width')).toBe(`${MAX_SIDEBAR_WIDTH}px`);

    await pressKey('Home');
    expect(appShell.style.getPropertyValue('--rail-width')).toBe(`${MIN_SIDEBAR_WIDTH}px`);

    // IME composition event must be ignored
    await pressKey('ArrowRight', { isComposing: true });
    expect(appShell.style.getPropertyValue('--rail-width')).toBe(`${MIN_SIDEBAR_WIDTH}px`);

    // '0' resets back to default 256px
    await pressKey('0');
    expect(appShell.style.getPropertyValue('--rail-width')).toBe(`${DEFAULT_SIDEBAR_WIDTH}px`);

    // Bilingual aria-label & title parity
    expect(handle.getAttribute('aria-label')).toBe('Resize sidebar');
    expect(handle.getAttribute('title')).toContain('Double-click');
    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(handle.getAttribute('aria-label')).toBe('调整侧边栏宽度');
    expect(handle.getAttribute('title')).toContain('双击');
  });

  it('hides resize handle in collapsed mode and mobile drawer, and cleans up mid-drag collapse or unmount', async () => {
    await renderApp();

    const appShell = item('app-shell');
    const handle = item('sidebar-resize-handle');

    // Start dragging then collapse mid-drag -> must clean up body cursor & sidebarResizing and hide handle
    await act(async () => {
      handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 256 }));
    });
    expect(useAppStore.getState().sidebarResizing).toBe(true);
    expect(document.body.style.cursor).toBe('col-resize');

    await act(async () => {
      useAppStore.getState().toggleRailCollapsed();
    });
    expect(appShell.style.getPropertyValue('--rail-width')).toBe('3rem');
    expect(query('sidebar-resize-handle')).toBeNull();
    expect(useAppStore.getState().sidebarResizing).toBe(false);
    expect(document.body.style.cursor).toBe('');

    // Re-expand and verify mobile drawer does NOT render the resize handle
    await act(async () => {
      useAppStore.getState().toggleRailCollapsed();
    });
    expect(query('sidebar-resize-handle')).not.toBeNull();

    await act(async () => {
      root.render(createElement(SidebarRail, { mobileOpen: true, onCloseMobile: vi.fn() }));
      await Promise.resolve();
    });
    expect(query('sidebar-resize-handle')).toBeNull();

    // Unmount mid-drag also restores cursor and sidebarResizing
    await act(async () => {
      root.render(createElement(SidebarRail, { mobileOpen: false }));
      await Promise.resolve();
    });
    const standaloneHandle = item('sidebar-resize-handle');
    await act(async () => {
      standaloneHandle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 256 }));
    });
    expect(useAppStore.getState().sidebarResizing).toBe(true);
    expect(document.body.style.cursor).toBe('col-resize');
    await act(async () => {
      root.unmount();
    });
    expect(useAppStore.getState().sidebarResizing).toBe(false);
    expect(document.body.style.cursor).toBe('');
    // Recreate root for afterEach cleanup
    root = createRoot(host);
  });

  it('coexists cleanly with linux, darwin, and win32 (LTR + RTL) titlebar chrome at minimum sidebar width', async () => {
    saveSidebarWidth(MIN_SIDEBAR_WIDTH, 1440);

    const platforms: Array<{
      label: string;
      platform: 'linux' | 'darwin' | 'win32';
      rtlOverlay?: boolean;
      expectedMacInset: string;
      expectedWinInset: string;
    }> = [
      { label: 'linux', platform: 'linux', expectedMacInset: 'none', expectedWinInset: 'none' },
      { label: 'darwin', platform: 'darwin', expectedMacInset: 'expanded', expectedWinInset: 'none' },
      { label: 'win32-ltr', platform: 'win32', rtlOverlay: false, expectedMacInset: 'none', expectedWinInset: 'left' },
      { label: 'win32-rtl', platform: 'win32', rtlOverlay: true, expectedMacInset: 'none', expectedWinInset: 'expanded-rtl' },
    ];

    for (const tc of platforms) {
      window.twentyFourHours = {
        isElectron: true,
        platform: tc.platform,
        versions: { electron: '45.0.0', chrome: '136.0.0', node: '24.0.0' },
        getWindowFullScreen: vi.fn().mockResolvedValue(false),
        onFullScreenChange: vi.fn(() => () => {}),
      };
      if (tc.platform === 'win32') {
        Object.defineProperty(navigator, 'windowControlsOverlay', {
          configurable: true,
          value: {
            visible: true,
            getTitlebarAreaRect: () => ({ x: tc.rtlOverlay ? 138 : 0, y: 0, width: 1302, height: 40 }),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          },
        });
      } else {
        Reflect.deleteProperty(navigator, 'windowControlsOverlay');
      }

      await act(async () => {
        root.render(createElement(App, { key: tc.label }));
        await Promise.resolve();
      });

      const appShell = item('app-shell');
      const header = item('sidebar-header');
      const handle = item('sidebar-resize-handle');
      expect(appShell.style.getPropertyValue('--rail-width')).toBe(`${MIN_SIDEBAR_WIDTH}px`);
      expect(header.dataset.macTrafficLightInset).toBe(tc.expectedMacInset);
      expect(header.dataset.winTitlebarOverlayInset).toBe(tc.expectedWinInset);
      expect(handle.className).toContain('mac-titlebar-no-drag');
      expect(handle.className).toContain('win-titlebar-no-drag');
      expect(query('sidebar-collapse-button')).not.toBeNull();
      expect(query('sidebar-brand-button')).not.toBeNull();
    }
  });
});
