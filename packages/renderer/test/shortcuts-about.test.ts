import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_NAME, APP_VERSION } from '@24hours/shared';

// Zustand v5's useSyncExternalStore server snapshot reads api.getInitialState(), which stays
// frozen at module load time during renderToStaticMarkup. Point getInitialState -> getState
// in SSR unit tests so setState({ locale: 'zh-CN' }) reflects accurately in static renders.
vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>();
  const vanilla = await import('zustand/vanilla');
  return {
    ...actual,
    create: ((createState?: unknown) => {
      const wrap = (fn: Parameters<typeof vanilla.createStore>[0]) => {
        const rawApi = vanilla.createStore(fn);
        const api = { ...rawApi, getInitialState: rawApi.getState };
        const useBoundStore = (selector?: (s: unknown) => unknown) =>
          actual.useStore(api, selector as never);
        return Object.assign(useBoundStore, api);
      };
      return createState ? wrap(createState as Parameters<typeof vanilla.createStore>[0]) : wrap;
    }) as typeof actual.create,
  };
});

import { resolveGlobalAppShortcut } from '../src/App';
import { AlertsPopover } from '../src/components/layout/AlertsPopover';
import {
  buildSystemPaletteItems,
  CommandPalette,
  scoreMatch,
} from '../src/components/layout/CommandPalette';
import { BoardView } from '../src/components/board/BoardView';
import { ConfirmDialog } from '../src/components/layout/ConfirmDialog';
import { NewWorkspaceModal } from '../src/components/layout/NewWorkspaceModal';
import { OnboardingEmptyState } from '../src/components/layout/OnboardingEmptyState';
import {
  InsecureNetworkBanner,
  UntrustedRepoConfigBanner,
} from '../src/components/layout/SecurityBanners';
import {
  buildShortcutSections,
  handleShortcutsModalKeyDown,
  resolveIsMacPlatform,
  ShortcutsAboutModal,
} from '../src/components/layout/ShortcutsAboutModal';
import { SidebarRail } from '../src/components/layout/SidebarRail';
import { TopBar } from '../src/components/layout/TopBar';
import { useAppStore } from '../src/store/appStore';

describe('In-app Keyboard Shortcuts & About modal, CommandPalette i18n & Ctrl+, shortcut', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    useAppStore.setState({
      activeView: 'panes',
      settingsTab: 'general',
      shortcutsModalOpen: false,
      newWorkspaceModalOpen: false,
      alertsPopoverOpen: false,
      activeWorkspace: null,
      workspaces: [],
      panes: [],
      tasks: [],
      alerts: [],
      patrols: [],
      recentPatrolRuns: [],
      health: null,
      theme: 'dark',
      locale: 'en',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it('CommandPalette exposes Keyboard Shortcuts & About under System in en and zh-CN and opens ShortcutsAboutModal', () => {
    const items = buildSystemPaletteItems({
      theme: 'dark',
      locale: 'en',
      onRefreshWorkspace: vi.fn(),
      onToggleTheme: vi.fn(),
      onSwitchLanguage: vi.fn(),
      onOpenShortcutsAbout: () => useAppStore.getState().setShortcutsModalOpen(true),
    });

    const shortcutsItem = items.find((i) => i.id === 'action-shortcuts-about');
    expect(shortcutsItem).toBeDefined();
    expect(shortcutsItem?.category).toBe('System');
    expect(shortcutsItem?.title).toBe('Keyboard Shortcuts & About');
    expect(shortcutsItem?.subtitle).toBe('Hotkeys, terminal bindings & version');

    // Matches fuzzy/keyword queries in both English and Chinese
    for (const q of ['help', 'shortcuts', 'about', 'version', 'hotkeys', '快捷键', '帮助', '关于']) {
      expect(scoreMatch(q, shortcutsItem!)).toBeGreaterThan(0);
    }

    // Rendered palette includes the command button in English
    const paletteHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onClose: vi.fn(),
        onNewTask: vi.fn(),
        onNewPatrol: vi.fn(),
      }),
    );
    expect(paletteHtml).toContain('data-testid="command-item-action-shortcuts-about"');
    expect(paletteHtml).toContain('Keyboard Shortcuts &amp; About');

    // Executing the item opens ShortcutsAboutModal in store
    expect(useAppStore.getState().shortcutsModalOpen).toBe(false);
    shortcutsItem!.run();
    expect(useAppStore.getState().shortcutsModalOpen).toBe(true);

    // Chinese locale renders localized labels
    useAppStore.setState({ locale: 'zh-CN' });
    const zhPaletteHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onClose: vi.fn(),
        onNewTask: vi.fn(),
        onNewPatrol: vi.fn(),
      }),
    );
    expect(zhPaletteHtml).toContain('快捷键与关于');
    expect(zhPaletteHtml).toContain('命令面板');
  });

  it('CommandPalette exposes Switch Language under System, matches 中文/language queries, and toggles locale between en and zh-CN', () => {
    const toggleLocale = () => {
      const curr = useAppStore.getState().locale;
      useAppStore.getState().setLocale(curr === 'zh-CN' ? 'en' : 'zh-CN');
    };

    const enItems = buildSystemPaletteItems({
      theme: 'dark',
      locale: 'en',
      onRefreshWorkspace: vi.fn(),
      onToggleTheme: vi.fn(),
      onSwitchLanguage: toggleLocale,
      onOpenShortcutsAbout: vi.fn(),
    });
    const enLangItem = enItems.find((i) => i.id === 'action-switch-language');
    expect(enLangItem).toBeDefined();
    expect(enLangItem?.category).toBe('System');
    expect(enLangItem?.title).toBe('Switch Language');
    expect(enLangItem?.subtitle).toBe('Switch to 中文');

    for (const q of ['language', 'lang', 'chinese', 'english', '中文', '英文', '语言']) {
      expect(scoreMatch(q, enLangItem!)).toBeGreaterThan(0);
    }

    // Rendered palette exposes action-switch-language button in English
    const enHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onClose: vi.fn(),
        onNewTask: vi.fn(),
        onNewPatrol: vi.fn(),
      }),
    );
    expect(enHtml).toContain('data-testid="command-item-action-switch-language"');
    expect(enHtml).toContain('Switch Language');
    expect(enHtml).toContain('Switch to 中文');

    // Executing toggles en -> zh-CN
    expect(useAppStore.getState().locale).toBe('en');
    enLangItem!.run();
    expect(useAppStore.getState().locale).toBe('zh-CN');

    // In zh-CN, subtitle prompts switching to English and running toggles zh-CN -> en
    const zhItems = buildSystemPaletteItems({
      theme: 'dark',
      locale: 'zh-CN',
      onRefreshWorkspace: vi.fn(),
      onToggleTheme: vi.fn(),
      onSwitchLanguage: toggleLocale,
      onOpenShortcutsAbout: vi.fn(),
    });
    const zhLangItem = zhItems.find((i) => i.id === 'action-switch-language');
    expect(zhLangItem?.category).toBe('系统');
    expect(zhLangItem?.title).toBe('切换语言');
    expect(zhLangItem?.subtitle).toBe('切换到 English');

    const zhHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onClose: vi.fn(),
        onNewTask: vi.fn(),
        onNewPatrol: vi.fn(),
      }),
    );
    expect(zhHtml).toContain('data-testid="command-item-action-switch-language"');
    expect(zhHtml).toContain('切换语言');
    expect(zhHtml).toContain('切换到 English');

    zhLangItem!.run();
    expect(useAppStore.getState().locale).toBe('en');
  });

  it('ShortcutsAboutModal renders cleanly in both en and zh-CN with Night Watch BrandIcon, Electron runtime info, and closes on Esc', () => {
    // Closed state renders empty markup
    expect(renderToStaticMarkup(createElement(ShortcutsAboutModal))).toBe('');

    // Open in Electron Linux environment (English)
    Object.defineProperty(globalThis, 'window', {
      value: {
        twentyFourHours: {
          isElectron: true,
          platform: 'linux',
          version: APP_VERSION,
          versions: { electron: '45.4.1', chrome: '136.0.0', node: '24.21.0' },
        },
      },
      configurable: true,
      writable: true,
    });

    useAppStore.getState().setShortcutsModalOpen(true);
    expect(useAppStore.getState().shortcutsModalOpen).toBe(true);
    const html = renderToStaticMarkup(createElement(ShortcutsAboutModal, { open: true }));
    expect(html).toContain('data-testid="shortcuts-about-modal"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('data-brand-icon="night-watch"');
    expect(html).toContain('./brand/night-watch.svg');
    expect(html).not.toContain('src="./favicon.svg"');
    expect(html).not.toContain('src="/favicon.svg"');
    expect(html).toContain(`${APP_NAME}`);
    expect(html).toContain(`v${APP_VERSION}`);
    expect(html).toContain('Electron Desktop · Electron 45.4.1 · Chrome 136.0.0 · Node 24.21.0');
    expect(html).toContain('Ctrl+K');
    expect(html).toContain('Ctrl+Shift+K');
    expect(html).toContain('Ctrl+Shift+A');
    expect(html).toContain('Ctrl+,');
    expect(html).toContain('Ctrl+Shift+C');
    expect(html).not.toContain('Ctrl+Shift+J');
    expect(html).toContain('F11');
    expect(html).toContain('F12');
    expect(html).toContain('Ctrl+Shift+I');
    expect(html).toContain('system tray');

    // Open in Electron Linux environment (Chinese zh-CN)
    useAppStore.setState({ locale: 'zh-CN' });
    const zhElectronHtml = renderToStaticMarkup(
      createElement(ShortcutsAboutModal, { open: true }),
    );
    expect(zhElectronHtml).toContain('data-brand-icon="night-watch"');
    expect(zhElectronHtml).toContain('./brand/night-watch.svg');
    expect(zhElectronHtml).not.toContain('src="./favicon.svg"');
    expect(zhElectronHtml).not.toContain('src="/favicon.svg"');
    expect(zhElectronHtml).toContain(
      'Electron 桌面端 · Electron 45.4.1 · Chrome 136.0.0 · Node 24.21.0',
    );
    expect(zhElectronHtml).toContain('全局导航');
    expect(zhElectronHtml).toContain('终端窗格');
    expect(zhElectronHtml).toContain('桌面窗口');
    expect(zhElectronHtml).toContain('命令面板');
    expect(zhElectronHtml).toContain('按顶栏顺序切换标签页（终端标签与看板）');
    expect(zhElectronHtml).toContain('切换工作区');
    expect(zhElectronHtml).toContain('设置与环境');
    expect(zhElectronHtml).toContain('向当前终端发送 SIGINT');
    expect(zhElectronHtml).not.toContain('底部指令坞');
    expect(zhElectronHtml).toContain('系统托盘');

    // bridge.platform takes precedence over host navigator.platform (e.g. macOS host testing platform: 'linux')
    expect(resolveIsMacPlatform('linux', 'MacIntel')).toBe(false);
    expect(resolveIsMacPlatform('win32', 'MacIntel')).toBe(false);
    expect(resolveIsMacPlatform('darwin', 'Linux x86_64')).toBe(true);
    expect(resolveIsMacPlatform(undefined, 'MacIntel')).toBe(true);
    expect(resolveIsMacPlatform(undefined, 'Linux x86_64')).toBe(false);

    // Simulate macOS host navigator.platform while bridge explicitly reports 'linux'
    const navDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      value: { platform: 'MacIntel' },
      configurable: true,
      writable: true,
    });
    try {
      Object.defineProperty(globalThis, 'window', {
        value: {
          twentyFourHours: {
            isElectron: true,
            platform: 'linux',
            version: APP_VERSION,
          },
        },
        configurable: true,
        writable: true,
      });
      useAppStore.setState({ locale: 'en' });
      const macHostLinuxBridgeHtml = renderToStaticMarkup(
        createElement(ShortcutsAboutModal, { open: true }),
      );
      expect(macHostLinuxBridgeHtml).toContain('Ctrl+K');
      expect(macHostLinuxBridgeHtml).toContain('Ctrl+,');
      expect(macHostLinuxBridgeHtml).toContain('Ctrl+Shift+C');
      expect(macHostLinuxBridgeHtml).not.toContain('⌘K');

      // Without bridge on simulated macOS host, falls back to macOS shortcuts
      Object.defineProperty(globalThis, 'window', {
        value: {},
        configurable: true,
        writable: true,
      });
      const macHostNoBridgeHtml = renderToStaticMarkup(
        createElement(ShortcutsAboutModal, { open: true }),
      );
      expect(macHostNoBridgeHtml).toContain('⌘K');
      expect(macHostNoBridgeHtml).toContain('⌘,');
      expect(macHostNoBridgeHtml).toContain('⌘C');
    } finally {
      if (navDescriptor) {
        Object.defineProperty(globalThis, 'navigator', navDescriptor);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }

    // Open in Electron macOS (darwin) environment
    Object.defineProperty(globalThis, 'window', {
      value: {
        twentyFourHours: {
          isElectron: true,
          platform: 'darwin',
          version: APP_VERSION,
          versions: { electron: '45.4.1', chrome: '136.0.0', node: '24.21.0' },
        },
      },
      configurable: true,
      writable: true,
    });
    useAppStore.setState({ locale: 'en' });
    const macElectronHtml = renderToStaticMarkup(createElement(ShortcutsAboutModal, { open: true }));
    expect(macElectronHtml).toContain('⌘K');
    expect(macElectronHtml).toContain('⌘,');
    expect(macElectronHtml).toContain('⌘C');
    expect(macElectronHtml).toContain('⌃⌘F');
    expect(macElectronHtml).toContain('⌥⌘I');
    expect(macElectronHtml).not.toContain('Ctrl+Shift+C');
    expect(macElectronHtml).not.toContain('F11');

    // Web browser mode without Electron bridge displays actual Web Browser runtime,
    // omits desktop-only shortcuts/tray footer, and falls back to host navigator.platform accurately.
    Object.defineProperty(globalThis, 'window', {
      value: {},
      configurable: true,
      writable: true,
    });
    const hostIsMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
    useAppStore.setState({ locale: 'zh-CN' });
    const zhFallbackHtml = renderToStaticMarkup(createElement(ShortcutsAboutModal, { open: true }));
    expect(zhFallbackHtml).toContain('Web 浏览器');
    expect(zhFallbackHtml).not.toContain('Electron 桌面端');
    expect(zhFallbackHtml).not.toContain('data-testid="shortcuts-section-desktop"');
    expect(zhFallbackHtml).not.toContain('退出应用');
    expect(zhFallbackHtml).not.toContain('切换全屏');
    expect(zhFallbackHtml).not.toContain('切换开发者工具');
    expect(zhFallbackHtml).toContain('仅在桌面端生效');

    useAppStore.setState({ locale: 'en' });
    const enFallbackHtml = renderToStaticMarkup(createElement(ShortcutsAboutModal, { open: true }));
    expect(enFallbackHtml).toContain('Web Browser');
    expect(enFallbackHtml).not.toContain('Electron Desktop');
    expect(enFallbackHtml).not.toContain('Desktop Window');
    expect(enFallbackHtml).not.toContain('Toggle Fullscreen');
    expect(enFallbackHtml).not.toContain('Toggle DevTools');
    expect(enFallbackHtml).toContain('Running in a web browser');
    if (hostIsMac) {
      expect(enFallbackHtml).toContain('⌘K');
      expect(enFallbackHtml).toContain('⌘,');
      expect(enFallbackHtml).toContain('⌘C');
    } else {
      expect(enFallbackHtml).toContain('Ctrl+K');
      expect(enFallbackHtml).toContain('Ctrl+,');
      expect(enFallbackHtml).toContain('Ctrl+Shift+C');
    }

    // macOS & Linux shortcut grouping helper
    const macSections = buildShortcutSections({ isMac: true, locale: 'en' });
    expect(macSections.map((s) => s.id)).toEqual(['navigation', 'terminal', 'desktop']);
    expect(macSections[0].rows.find((r) => r.label === 'Runtimes & Config')?.keys).toEqual(['⌘,']);
    expect(
      macSections[0].rows.find((r) => r.id === 'switch_top_tab')?.keys,
    ).toEqual(['⌘1–9']);
    expect(macSections[1].rows.find((r) => r.label === 'Copy / Paste')?.keys).toEqual(['⌘C', '⌘V']);
    expect(macSections[1].rows.flatMap((row) => row.keys)).not.toContain('⇧⌘J');
    expect(macSections[2].rows.find((r) => r.label === 'Toggle Fullscreen')?.keys).toEqual(['⌃⌘F']);
    expect(macSections[2].rows.find((r) => r.label === 'Toggle DevTools')?.keys).toEqual(['⌥⌘I']);

    const browserSections = buildShortcutSections({ isMac: false, isElectron: false, locale: 'en' });
    expect(browserSections.map((s) => s.id)).toEqual(['navigation', 'terminal']);

    const zhMacSections = buildShortcutSections({
      isMac: true,
      locale: 'zh-CN',
    });
    expect(zhMacSections[0].title).toBe('全局导航');
    expect(zhMacSections[0].rows.find((r) => r.label === '设置与环境')?.keys).toEqual(['⌘,']);

    const linuxSections = buildShortcutSections({ isMac: false });
    expect(linuxSections.map((s) => s.id)).toEqual(['navigation', 'terminal', 'desktop']);

    // Esc closes the modal cleanly and prevents default
    const preventDefault = vi.fn();
    const handled = handleShortcutsModalKeyDown({ key: 'Escape', preventDefault }, () =>
      useAppStore.getState().setShortcutsModalOpen(false),
    );
    expect(handled).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().shortcutsModalOpen).toBe(false);

    // IME-composing Escape must not close the modal
    useAppStore.setState({ shortcutsModalOpen: true });
    expect(
      handleShortcutsModalKeyDown(
        { key: 'Escape', isComposing: true, preventDefault: vi.fn() },
        () => useAppStore.getState().setShortcutsModalOpen(false),
      ),
    ).toBe(false);
    expect(
      handleShortcutsModalKeyDown(
        { key: 'Escape', keyCode: 229, preventDefault: vi.fn() },
        () => useAppStore.getState().setShortcutsModalOpen(false),
      ),
    ).toBe(false);
    expect(useAppStore.getState().shortcutsModalOpen).toBe(true);

    // Non-Escape key does not close
    expect(
      handleShortcutsModalKeyDown({ key: 'Enter', preventDefault: vi.fn() }, () =>
        useAppStore.getState().setShortcutsModalOpen(false),
      ),
    ).toBe(false);
    expect(useAppStore.getState().shortcutsModalOpen).toBe(true);
  });

  it('Shell and global modal components render localized zh-CN copy and Night Watch BrandIcon cleanly', () => {
    useAppStore.setState({
      locale: 'zh-CN',
      newWorkspaceModalOpen: true,
      alertsPopoverOpen: true,
      health: {
        ok: true,
        version: APP_VERSION,
        uptimeSec: 12,
        host: '0.0.0.0',
        port: 24042,
        insecureNonLoopback: true,
        platform: 'linux',
        pid: 1234,
        ptyBackend: 'node-pty',
        storageBackend: 'sqlite',
      } as never,
      activeWorkspace: {
        id: 'ws-1',
        name: 'demo-repo',
        repoPath: '/tmp/demo-repo',
        defaultBranch: 'main',
        worktreeEnabled: true,
        maxReviewRounds: 2,
        draftWaitMs: 15_000,
        stallTimeoutMs: 600_000,
        verifyCommands: [],
        panes: [],
        patrols: [],
        autoStartPanes: true,
        repoConfigTrusted: false,
        untrustedRepoConfigSummary: {
          sourcePath: '.24hours/workspace.json',
          hasVerifyCommands: true,
          verifyCommandCount: 2,
          hasCustomPaneCommands: false,
          hasPatrols: false,
        },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      tasks: [
        {
          id: 't-1',
          workspaceId: 'ws-1',
          title: 'Ship i18n',
          description: '',
          status: 'ready',
          priority: 'medium',
          source: 'manual',
          labels: [],
          archived: false,
          reviewRound: 1,
          maxReviewRounds: 2,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const paletteHtml = renderToStaticMarkup(createElement(CommandPalette, {
      open: true,
      onClose: vi.fn(),
      onNewTask: vi.fn(),
      onNewPatrol: vi.fn(),
    }));
    expect(paletteHtml).toContain('data-testid="command-item-layout-toggle-changes"');
    expect(paletteHtml).not.toContain('data-testid="command-item-layout-toggle-handoff-dock"');

    const sidebarHtml = renderToStaticMarkup(createElement(SidebarRail));
    expect(sidebarHtml).toContain('data-brand-icon="night-watch"');
    expect(sidebarHtml).toContain('./brand/night-watch.svg');
    expect(sidebarHtml).not.toContain('src="./favicon.svg"');
    expect(sidebarHtml).not.toContain('src="/favicon.svg"');
    useAppStore.setState({ railCollapsed: true });
    const collapsedSidebarHtml = renderToStaticMarkup(createElement(SidebarRail));
    expect(collapsedSidebarHtml).toContain('data-brand-icon="night-watch"');
    expect(collapsedSidebarHtml).not.toContain('src="./favicon.svg"');
    useAppStore.setState({ railCollapsed: false });
    expect(sidebarHtml).toContain('data-testid="sidebar-workspaces"');
    expect(sidebarHtml).toContain('data-testid="workspace-option-ws-1"');
    expect(sidebarHtml).toContain('工作区');
    expect(sidebarHtml).toContain('收起 demo-repo 的 Agent');
    expect(sidebarHtml).toContain('aria-controls="workspace-agents-ws-1"');
    expect(sidebarHtml).toContain('暂无已配置 Agent');
    expect(sidebarHtml).not.toContain('data-testid="sidebar-live-agents"');
    // Unconfigured patrols stay hidden in SidebarRail until configured or viewing Patrols
    expect(sidebarHtml).not.toContain('data-testid="nav-patrols"');
    expect(sidebarHtml).toContain('设置与环境');

    useAppStore.setState({ activeView: 'patrols' });
    const patrolsSidebarHtml = renderToStaticMarkup(createElement(SidebarRail));
    expect(patrolsSidebarHtml).toContain('24h 巡检');
    useAppStore.setState({ activeView: 'panes' });

    const topbarHtml = renderToStaticMarkup(
      createElement(TopBar, {
        onQuickNewTask: vi.fn(),
        onOpenCommandPalette: vi.fn(),
        onOpenMobileNav: vi.fn(),
      }),
    );
    expect(topbarHtml).toContain('data-testid="topbar-tab-board"');
    expect(topbarHtml).toContain('任务看板');
    expect(topbarHtml).toContain('命令');
    expect(topbarHtml).toContain('任务');

    const onboardingHtml = renderToStaticMarkup(createElement(OnboardingEmptyState));
    expect(onboardingHtml).toContain('data-brand-icon="night-watch"');
    expect(onboardingHtml).toContain('./brand/night-watch.svg');
    expect(onboardingHtml).not.toContain('src="./favicon.svg"');
    expect(onboardingHtml).not.toContain('src="/favicon.svg"');
    expect(onboardingHtml).toContain('创建你的第一个工作区');
    expect(onboardingHtml).not.toContain('PTY');
    expect(onboardingHtml).not.toContain('0-Token');
    expect(onboardingHtml).not.toContain('SHA');

    const newWsHtml = renderToStaticMarkup(createElement(NewWorkspaceModal));
    expect(newWsHtml).toContain('创建工作区');
    expect(newWsHtml).toContain('更换团队');
    expect(newWsHtml).toContain('自定义角色与策略');
    expect(newWsHtml).not.toContain('Worktree 隔离');

    const insecureHtml = renderToStaticMarkup(createElement(InsecureNetworkBanner));
    expect(insecureHtml).toContain('高安全风险');

    const untrustedHtml = renderToStaticMarkup(createElement(UntrustedRepoConfigBanner));
    expect(untrustedHtml).toContain('信任并应用仓库配置');

    const alertsHtml = renderToStaticMarkup(createElement(AlertsPopover));
    expect(alertsHtml).toContain('告警与升级');
    expect(alertsHtml).toContain('0 条未读');

    const confirmHtml = renderToStaticMarkup(
      createElement(ConfirmDialog, {
        open: true,
        title: '删除工作区',
        description: '确认删除？',
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
    expect(confirmHtml).toContain('确认');
    expect(confirmHtml).toContain('取消');

    const boardHtml = renderToStaticMarkup(createElement(BoardView, { newTaskModalOpen: false }));
    expect(boardHtml).toContain('data-testid="board-toolbar"');
    expect(boardHtml).toContain('data-testid="board-attention-ready"');
    expect(boardHtml).toContain('1 项待合并');
    expect(boardHtml).not.toContain('morning-briefing');
  });

  it('keeps renderer Night Watch SVG/favicon assets synchronized with build/icon.svg, forced-colors CSS, and index.html link', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const brandSvg = readFileSync(
      join(repoRoot, 'packages/renderer/public/brand/night-watch.svg'),
      'utf8',
    );
    const indexCss = readFileSync(join(repoRoot, 'packages/renderer/src/index.css'), 'utf8');
    const faviconSvg = readFileSync(join(repoRoot, 'packages/renderer/public/favicon.svg'), 'utf8');
    const buildSvg = readFileSync(join(repoRoot, 'build/icon.svg'), 'utf8');
    const indexHtml = readFileSync(join(repoRoot, 'packages/renderer/index.html'), 'utf8');

    expect(brandSvg).toContain('<mask ');
    expect(brandSvg).toContain('<path');
    expect(brandSvg).not.toContain('#f6f6f7');
    expect(indexCss).toContain('[data-brand-icon]');
    expect(indexCss).toContain('background-color: CanvasText');

    expect(faviconSvg).toBe(buildSvg);
    expect(faviconSvg).toContain('viewBox="0 0 512 512"');
    expect(faviconSvg).toContain('id="night-watch-bg"');
    expect(faviconSvg).toContain('#f8f8f9');
    expect(faviconSvg).toContain('#f3f3f4');
    expect(faviconSvg).toContain('#ededef');
    expect(faviconSvg).toContain('#0f0f0f');
    expect(faviconSvg).not.toMatch(/#10b981|#34d399|#071713|data:image\/|<image\b/i);
    expect(indexHtml).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />');
  });

  it('maps Ctrl+, and Cmd+, to settings navigation without hijacking Alt/Shift/terminal shortcuts', () => {
    expect(
      resolveGlobalAppShortcut({
        key: ',',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe('settings');

    expect(
      resolveGlobalAppShortcut({
        key: ',',
        ctrlKey: false,
        metaKey: true,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe('settings');

    expect(
      resolveGlobalAppShortcut({
        key: 'k',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBe('toggle-palette');

    expect(
      resolveGlobalAppShortcut({
        key: '1',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toEqual({ type: 'select-tab', index: 0 });

    expect(
      resolveGlobalAppShortcut({
        key: '2',
        ctrlKey: false,
        metaKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toEqual({ type: 'select-workspace', index: 1 });

    expect(
      resolveGlobalAppShortcut({
        key: '[',
        ctrlKey: false,
        metaKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toBe('prev-tab');

    expect(
      resolveGlobalAppShortcut({
        key: ']',
        ctrlKey: false,
        metaKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toBe('next-tab');

    expect(
      resolveGlobalAppShortcut({
        key: 'B',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBe('toggle-sidebar');

    expect(
      resolveGlobalAppShortcut({
        key: 'Z',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBe('toggle-zoom');

    expect(
      resolveGlobalAppShortcut({
        key: 'A',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }, false),
    ).toBe('jump-next-attention');

    expect(
      resolveGlobalAppShortcut({
        key: 'a',
        ctrlKey: false,
        metaKey: true,
        altKey: false,
        shiftKey: true,
      }, true),
    ).toBe('jump-next-attention');

    expect(
      resolveGlobalAppShortcut({
        key: 'A',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }, true),
    ).toBeNull();

    // Never intercepts terminal keys (e.g. Ctrl+C, Ctrl+J newline, Ctrl+R) or invalid modifier combos
    for (const evt of [
      { key: 'c', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      { key: 'j', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      { key: 'J', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true },
      { key: 'J', ctrlKey: false, metaKey: true, altKey: false, shiftKey: true },
      { key: 'r', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      { key: ',', ctrlKey: true, metaKey: false, altKey: true, shiftKey: false },
      { key: ',', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true },
    ]) {
      expect(resolveGlobalAppShortcut(evt)).toBeNull();
    }
  });

  it('tightens CommandPalette scoreMatch against loose cross-haystack subsequences and indexes workspace tasks', () => {
    const filesDrawerItem = {
      id: 'layout-toggle-files',
      category: 'Layout',
      title: 'Toggle Files Drawer',
      subtitle: 'Browse workspace directory tree and preview files',
      keywords: 'file files explorer folder tree browse preview 文件 浏览 目录',
      icon: (() => null) as never,
      run: vi.fn(),
    };
    const settingsItem = {
      id: 'view-settings',
      category: 'Views',
      title: 'Settings',
      subtitle: 'Adapters, policies and workspace preferences',
      keywords: 'settings preferences config runtimes 设置 环境 配置',
      icon: (() => null) as never,
      run: vi.fn(),
    };

    // Exact / prefix / substring / multi-token / strict title word-initial matches work
    expect(scoreMatch('Settings', settingsItem)).toBe(1000);
    expect(scoreMatch('Toggle', filesDrawerItem)).toBe(800);
    expect(scoreMatch('Files', filesDrawerItem)).toBeGreaterThan(600);
    expect(scoreMatch('toggle preview', filesDrawerItem)).toBeGreaterThan(200);
    expect(scoreMatch('tfd', filesDrawerItem)).toBeGreaterThan(200);

    // Loose cross-haystack subsequences (letters scattered across title/subtitle/keywords) must NOT match
    expect(scoreMatch('git', settingsItem)).toBe(0);
    expect(scoreMatch('dev', filesDrawerItem)).toBe(0);
    expect(scoreMatch('cat', settingsItem)).toBe(0);
    expect(scoreMatch('fix', filesDrawerItem)).toBe(0);

    // Workspace tasks are indexed by #seq, title, and branchName
    useAppStore.setState({
      locale: 'en',
      activeWorkspaceId: 'ws-pal',
      activeWorkspace: {
        id: 'ws-pal',
        name: 'Palette Repo',
        repoPath: '/tmp/palette-repo',
        defaultBranch: 'main',
        worktreeEnabled: true,
        maxReviewRounds: 3,
        draftWaitMs: 15_000,
        stallTimeoutMs: 600_000,
        verifyCommands: [],
        panes: [],
        patrols: [],
        autoStartPanes: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      tasks: [
        {
          id: 't-48',
          workspaceId: 'ws-pal',
          seq: 48,
          title: 'Tighten CommandPalette search',
          description: '',
          status: 'active',
          priority: 'high',
          source: 'manual',
          labels: ['renderer'],
          branchName: '24h/palette-search-48',
          archived: false,
          reviewRound: 0,
          maxReviewRounds: 3,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });

    const paletteHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onClose: vi.fn(),
        onNewTask: vi.fn(),
        onNewPatrol: vi.fn(),
      }),
    );
    expect(paletteHtml).toContain('data-testid="command-item-task-t-48"');
    expect(paletteHtml).toContain('#48 Tighten CommandPalette search');
    expect(paletteHtml).toContain('24h/palette-search-48');
    expect(paletteHtml).toContain('data-testid="command-item-action-jump-next-attention"');

    // Mac shortcut sheet includes ⇧⌘K (Kanban Board) and ⇧⌘A (Jump to Next Attention Item)
    const macSections = buildShortcutSections({ isMac: true, locale: 'en' });
    const navRows = macSections.find((s) => s.id === 'navigation')?.rows ?? [];
    expect(navRows.some((r) => r.label === 'Kanban Board' && r.keys.includes('⇧⌘K'))).toBe(true);
    expect(navRows.some((r) => r.keys.includes('⇧⌘A'))).toBe(true);
  });
});
