// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import { wsClient } from '../src/api/ws';
import {
  DEFAULT_TERMINAL_FONT_FAMILY,
  TerminalView,
  WINDOWS_TERMINAL_FONT_FAMILY,
  resolveTerminalFontFamily,
  shouldAttachWebgl,
} from '../src/components/panes/TerminalView';
import { GeneralSection } from '../src/components/settings/GeneralSection';
import { SETTINGS_EN } from '../src/i18n/settings.en';
import { SETTINGS_ZH_CN } from '../src/i18n/settings.zh-CN';
import {
  DEFAULT_TERMINAL_RENDERER,
  normalizeTerminalRendererMode,
  useAppStore,
} from '../src/store/appStore';
import {
  applyRendererPlatformAttribute,
  detectRendererPlatform,
} from '../src/utils/platform';
import type { TwentyFourHoursBridge } from '../src/vite-env';

const webgl = vi.hoisted(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  return {
    activate: vi.fn(),
    dispose: vi.fn(),
    onContextLoss: vi.fn<(listener: () => void) => void>(),
  };
});

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    activate = webgl.activate;
    dispose = webgl.dispose;
    onContextLoss = webgl.onContextLoss;
  },
}));

describe('Windows font stacks, ClearType data-platform, terminalRenderer WebGL/DOM policy & dynamic switching', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalState = useAppStore.getInitialState();
  let prevBridge: TwentyFourHoursBridge | undefined;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    prevBridge = window.twentyFourHours;
    delete window.twentyFourHours;
    delete document.documentElement.dataset.platform;
    localStorage.clear();
    useAppStore.setState({
      ...originalState,
      locale: 'zh-CN',
      terminalRenderer: DEFAULT_TERMINAL_RENDERER,
      panes: [],
    });
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    webgl.activate.mockClear();
    webgl.dispose.mockClear();
    webgl.onContextLoss.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    if (prevBridge === undefined) {
      delete window.twentyFourHours;
    } else {
      window.twentyFourHours = prevBridge;
    }
    delete document.documentElement.dataset.platform;
    useAppStore.setState(originalState, true);
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('detects platform from Electron bridge with web fallback and sets data-platform pre-paint and at runtime', () => {
    expect(detectRendererPlatform({ bridge: { platform: 'win32' }, navigatorPlatform: 'MacIntel' })).toBe('win32');
    expect(detectRendererPlatform({ bridge: { platform: 'darwin' }, navigatorPlatform: 'Win32' })).toBe('darwin');
    expect(detectRendererPlatform({ bridge: { platform: 'linux' }, navigatorPlatform: 'Win32' })).toBe('linux');

    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'Win32', userAgent: '' })).toBe('win32');
    expect(
      detectRendererPlatform({
        bridge: undefined,
        navigatorPlatform: '',
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      }),
    ).toBe('win32');
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'MacIntel', userAgent: '' })).toBe('darwin');
    // Ensure "Darwin" does not accidentally match "win"
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: '', userAgent: 'Darwin/24.0' })).toBe('darwin');
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'Linux x86_64', userAgent: '' })).toBe('linux');

    expect(applyRendererPlatformAttribute(document, 'win32')).toBe('win32');
    expect(document.documentElement.dataset.platform).toBe('win32');

    // Verify index.html pre-paint script sets data-platform across win32, darwin, and linux
    for (const expected of ['win32', 'darwin', 'linux'] as const) {
      const page = new JSDOM(indexHtml, {
        url: 'https://renderer.test/',
        runScripts: 'dangerously',
        beforeParse(win) {
          (win as unknown as Window).twentyFourHours = {
            isElectron: true,
            platform: expected,
          };
        },
      });
      try {
        expect(page.window.document.documentElement.dataset.platform).toBe(expected);
      } finally {
        page.window.close();
      }
    }
  });

  it('resolves platform terminal font stacks with CJK sans-serif fallbacks before monospace and preserves macOS/Linux CSS rules', () => {
    const winFont = resolveTerminalFontFamily('win32');
    expect(winFont).toBe(WINDOWS_TERMINAL_FONT_FAMILY);
    expect(winFont.startsWith("'Cascadia Mono'")).toBe(true);
    expect(winFont).toContain("'JetBrains Mono Variable'");
    expect(winFont).toContain("'Symbols Nerd Font Mono'");
    expect(winFont).toContain("'Symbols Nerd Font'");
    expect(winFont).toContain("'Segoe UI Symbol'");
    expect(winFont).toContain("'Segoe UI Emoji'");
    expect(winFont.indexOf("'Symbols Nerd Font Mono'")).toBeLessThan(winFont.indexOf("'Consolas'"));
    expect(winFont).toContain("'Consolas'");
    expect(winFont.indexOf("'Microsoft YaHei UI'")).toBeGreaterThan(-1);
    expect(winFont.indexOf("'Microsoft YaHei UI'")).toBeLessThan(winFont.indexOf('ui-monospace'));

    for (const platform of ['darwin', 'linux'] as const) {
      const nonWinFont = resolveTerminalFontFamily(platform);
      expect(nonWinFont).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
      expect(nonWinFont.startsWith("'JetBrains Mono Variable'")).toBe(true);
      expect(nonWinFont).toContain("'Symbols Nerd Font Mono'");
      expect(nonWinFont).toContain("'Symbols Nerd Font'");
      expect(nonWinFont.indexOf("'Symbols Nerd Font Mono'")).toBeLessThan(nonWinFont.indexOf("'PingFang SC'"));
      expect(nonWinFont.indexOf("'PingFang SC'")).toBeGreaterThan(-1);
      expect(nonWinFont.indexOf("'Noto Sans Mono CJK SC'")).toBeGreaterThan(
        nonWinFont.indexOf("'PingFang SC'"),
      );
      expect(nonWinFont.indexOf("'Microsoft YaHei UI'")).toBeGreaterThan(
        nonWinFont.indexOf("'Noto Sans Mono CJK SC'"),
      );
      expect(nonWinFont.indexOf("'Microsoft YaHei'")).toBeLessThan(nonWinFont.indexOf('ui-monospace'));
    }

    const css = readFileSync(join(import.meta.dirname, '../src/index.css'), 'utf8');
    // Default macOS/Linux smoothing remains untouched
    expect(css).toContain('-webkit-font-smoothing: antialiased;');
    // .font-mono-code prefers PingFang/Noto CJK before Microsoft YaHei and ui-monospace
    expect(css).toMatch(
      /\.font-mono-code\s*\{[\s\S]*'PingFang SC'[\s\S]*'Noto Sans Mono CJK SC'[\s\S]*'Microsoft YaHei UI'[\s\S]*ui-monospace/,
    );
    // Windows-only ClearType & UI/mono font stack rules
    expect(css).toContain("[data-platform='win32']");
    expect(css).toContain('-webkit-font-smoothing: auto;');
    expect(css).toContain("'Segoe UI', 'Microsoft YaHei UI', 'Microsoft YaHei'");
    expect(css).toContain("[data-platform='win32'] .font-mono-code");
    expect(css).toContain("'Cascadia Mono'");
  });

  it('enforces shouldAttachWebgl policy across auto, webgl, dom, platforms, and Windows DPI scaling', () => {
    // 'dom' always disables WebGL on every platform/DPR
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(
        shouldAttachWebgl({
          isPaneVisible: true,
          isDocumentVisible: true,
          webglUnsupported: false,
          rendererMode: 'dom',
          platform,
          devicePixelRatio: 2,
        }),
      ).toBe(false);
    }

    // 'webgl' forces WebGL when visible and supported, even on Windows 1x/1.25x
    expect(
      shouldAttachWebgl({
        isPaneVisible: true,
        isDocumentVisible: true,
        webglUnsupported: false,
        rendererMode: 'webgl',
        platform: 'win32',
        devicePixelRatio: 1.25,
      }),
    ).toBe(true);
    expect(
      shouldAttachWebgl({
        isPaneVisible: true,
        isDocumentVisible: true,
        webglUnsupported: true,
        rendererMode: 'webgl',
        platform: 'win32',
        devicePixelRatio: 2,
      }),
    ).toBe(false);

    // 'auto' keeps WebGL on macOS and Linux across all DPRs
    for (const platform of ['darwin', 'linux'] as const) {
      for (const dpr of [1, 1.25, 1.5, 2]) {
        expect(
          shouldAttachWebgl({
            isPaneVisible: true,
            isDocumentVisible: true,
            webglUnsupported: false,
            rendererMode: 'auto',
            platform,
            devicePixelRatio: dpr,
          }),
        ).toBe(true);
      }
    }

    // 'auto' on Windows prefers DOM ClearType at low DPI (< 2) or non-integer scaling
    for (const lowOrFractionalDpr of [1, 1.25, 1.5, 1.75, 2.25]) {
      expect(
        shouldAttachWebgl({
          isPaneVisible: true,
          isDocumentVisible: true,
          webglUnsupported: false,
          rendererMode: 'auto',
          platform: 'win32',
          devicePixelRatio: lowOrFractionalDpr,
        }),
      ).toBe(false);
    }

    // 'auto' on Windows enables WebGL at integer HiDPI (>= 2)
    for (const highIntegerDpr of [2, 3]) {
      expect(
        shouldAttachWebgl({
          isPaneVisible: true,
          isDocumentVisible: true,
          webglUnsupported: false,
          rendererMode: 'auto',
          platform: 'win32',
          devicePixelRatio: highIntegerDpr,
        }),
      ).toBe(true);
    }
  });

  it('dynamically attaches/detaches WebglAddon on renderer & DPR changes without recreating PTY and preserves Windows font stack across refreshMetrics', async () => {
    window.twentyFourHours = { isElectron: true, platform: 'win32' };
    let currentDpr = 1.25;
    Object.defineProperty(window, 'devicePixelRatio', {
      configurable: true,
      get: () => currentDpr,
    });

    let frameId = 0;
    let frameTime = 0;
    const frames = new Map<number, FrameRequestCallback>();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.set(++frameId, cb);
      return frameId;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id);
    });
    const runFrames = (elapsed = 16) =>
      act(() => {
        frameTime += elapsed;
        for (const [id, cb] of [...frames]) {
          if (frames.delete(id)) cb(frameTime);
        }
      });

    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );

    const queries: Array<EventTarget & { media: string }> = [];
    vi.stubGlobal('matchMedia', (media: string) => {
      const q = Object.assign(new EventTarget(), { media });
      queries.push(q);
      return q;
    });

    const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    const { promise: fontsReady, resolve: resolveFonts } = Promise.withResolvers<void>();
    const fonts = Object.assign(new EventTarget(), { ready: fontsReady });
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);

    let terminal!: Terminal;
    const openSpy = vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (
      this: Terminal,
      container,
    ) {
      terminal = this;
      Object.defineProperties(container, {
        offsetWidth: { get: () => 800 },
        offsetHeight: { get: () => 600 },
      });
    });
    const fitSpy = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({
      cols: 100,
      rows: 30,
    });
    vi.spyOn(Terminal.prototype, 'clearTextureAtlas').mockImplementation(() => {});
    const refreshSpy = vi.spyOn(Terminal.prototype, 'refresh').mockImplementation(() => {});
    vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
    vi.spyOn(wsClient, 'setPaneVisibility').mockReturnValue(true);
    const unsubscribe = vi.fn();
    const subscribeSpy = vi.spyOn(wsClient, 'subscribePane').mockReturnValue(unsubscribe);

    try {
      act(() => {
        root.render(
          createElement(TerminalView, {
            paneId: 'pane-win',
            isFocused: true,
            isPaneVisible: true,
            onFocus: vi.fn(),
          }),
        );
      });

      // Settle initial fit & PTY subscription
      runFrames();
      runFrames();
      runFrames(150);

      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(subscribeSpy).toHaveBeenCalledTimes(1);
      expect(unsubscribe).not.toHaveBeenCalled();

      // Terminal uses Windows font stack, 14px default, 1.24 lineHeight, and keeps rescaleOverlappingGlyphs false in DOM mode
      expect(terminal.options.fontFamily).toBe(WINDOWS_TERMINAL_FONT_FAMILY);
      expect(terminal.options.fontSize).toBe(14);
      expect(terminal.options.lineHeight).toBe(1.24);
      expect(terminal.options.rescaleOverlappingGlyphs).toBe(false);

      // At Windows 1.25 DPR in 'auto' mode, WebGL is NOT attached
      expect(webgl.activate).not.toHaveBeenCalled();

      // Font loading refreshMetrics preserves resolved Windows font stack
      resolveFonts();
      await act(async () => {
        await Promise.resolve();
      });
      runFrames();
      expect(terminal.options.fontFamily?.trim()).toBe(WINDOWS_TERMINAL_FONT_FAMILY);

      // Switch to 'webgl' -> attaches WebglAddon, turns ON rescaleOverlappingGlyphs on win32, & re-fits WITHOUT recreating PTY or Terminal
      fitSpy.mockClear();
      act(() => useAppStore.getState().setTerminalRenderer('webgl'));
      runFrames();
      expect(webgl.activate).toHaveBeenCalledTimes(1);
      expect(terminal.options.rescaleOverlappingGlyphs).toBe(true);
      runFrames();
      expect(fitSpy).toHaveBeenCalled();
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(subscribeSpy).toHaveBeenCalledTimes(1);
      expect(unsubscribe).not.toHaveBeenCalled();

      // Switch to 'dom' -> disposes WebglAddon, resets rescaleOverlappingGlyphs to false, refreshes & re-fits WITHOUT recreating PTY
      fitSpy.mockClear();
      refreshSpy.mockClear();
      act(() => useAppStore.getState().setTerminalRenderer('dom'));
      expect(webgl.dispose).toHaveBeenCalledTimes(1);
      expect(terminal.options.rescaleOverlappingGlyphs).toBe(false);
      expect(refreshSpy).toHaveBeenCalled();
      runFrames();
      expect(fitSpy).toHaveBeenCalled();
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(subscribeSpy).toHaveBeenCalledTimes(1);
      expect(unsubscribe).not.toHaveBeenCalled();

      // Switch back to 'auto' and change DPR 1.25 -> 2 -> dynamically attaches WebGL & enables rescaleOverlappingGlyphs
      act(() => useAppStore.getState().setTerminalRenderer('auto'));
      runFrames();
      expect(webgl.activate).toHaveBeenCalledTimes(1);
      expect(terminal.options.rescaleOverlappingGlyphs).toBe(false);

      currentDpr = 2;
      act(() => {
        queries.at(-1)?.dispatchEvent(new Event('change'));
      });
      runFrames();
      expect(webgl.activate).toHaveBeenCalledTimes(2);
      expect(terminal.options.rescaleOverlappingGlyphs).toBe(true);

      // Change DPR 2 -> 1.5 -> dynamically detaches WebGL & resets rescaleOverlappingGlyphs to false
      currentDpr = 1.5;
      act(() => {
        queries.at(-1)?.dispatchEvent(new Event('change'));
      });
      expect(webgl.dispose).toHaveBeenCalledTimes(2);
      expect(terminal.options.rescaleOverlappingGlyphs).toBe(false);

      // WebGL context loss on Windows also resets rescaleOverlappingGlyphs back to false
      currentDpr = 2;
      act(() => {
        queries.at(-1)?.dispatchEvent(new Event('change'));
      });
      runFrames();
      expect(webgl.activate).toHaveBeenCalledTimes(3);
      expect(terminal.options.rescaleOverlappingGlyphs).toBe(true);
      act(() => {
        webgl.onContextLoss.mock.calls.at(-1)?.[0]();
      });
      expect(webgl.dispose).toHaveBeenCalledTimes(3);
      expect(terminal.options.rescaleOverlappingGlyphs).toBe(false);
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(subscribeSpy).toHaveBeenCalledTimes(1);
      expect(unsubscribe).not.toHaveBeenCalled();

      // Non-Windows platforms (Linux & macOS) keep rescaleOverlappingGlyphs false even when WebGL is attached
      for (const nonWinPlatform of ['linux', 'darwin'] as const) {
        act(() => root.unmount());
        root = createRoot(host);
        window.twentyFourHours = { isElectron: true, platform: nonWinPlatform };
        useAppStore.setState({ terminalRenderer: 'webgl' });
        act(() => {
          root.render(
            createElement(TerminalView, {
              paneId: `pane-${nonWinPlatform}`,
              isFocused: true,
              isPaneVisible: true,
              onFocus: vi.fn(),
            }),
          );
        });
        runFrames();
        expect(terminal.options.fontFamily).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
        expect(terminal.options.lineHeight).toBe(1.24);
        expect(terminal.options.rescaleOverlappingGlyphs).toBe(false);
      }
    } finally {
      if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
      else Reflect.deleteProperty(document, 'fonts');
    }
  });

  it('persists terminalRenderer in GeneralSection with symmetric bilingual labels and safe normalization', async () => {
    expect(normalizeTerminalRendererMode('auto')).toBe('auto');
    expect(normalizeTerminalRendererMode('webgl')).toBe('webgl');
    expect(normalizeTerminalRendererMode('dom')).toBe('dom');
    expect(normalizeTerminalRendererMode('invalid')).toBe('auto');
    expect(normalizeTerminalRendererMode(null)).toBe('auto');

    // Symmetric i18n keys exist in both EN and ZH-CN
    expect(Object.keys(SETTINGS_ZH_CN).sort()).toEqual(Object.keys(SETTINGS_EN).sort());
    expect(SETTINGS_EN['settings.general.terminalRenderer']).toBe('Terminal Renderer');
    expect(SETTINGS_ZH_CN['settings.general.terminalRenderer']).toBe('终端渲染器');

    act(() => {
      root.render(createElement(GeneralSection));
    });

    const advToggle = host.querySelector<HTMLButtonElement>('[data-testid="general-advanced-toggle"]')!;
    expect(advToggle).not.toBeNull();
    expect(advToggle.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('[data-testid="terminal-renderer-auto"]')).toBeNull();

    act(() => {
      advToggle.click();
    });
    expect(advToggle.getAttribute('aria-expanded')).toBe('true');

    const autoBtn = host.querySelector<HTMLButtonElement>('[data-testid="terminal-renderer-auto"]')!;
    const webglBtn = host.querySelector<HTMLButtonElement>('[data-testid="terminal-renderer-webgl"]')!;
    const domBtn = host.querySelector<HTMLButtonElement>('[data-testid="terminal-renderer-dom"]')!;
    expect(autoBtn).not.toBeNull();
    expect(webglBtn).not.toBeNull();
    expect(domBtn).not.toBeNull();

    expect(autoBtn.textContent).toBe('自动');
    expect(autoBtn.getAttribute('aria-pressed')).toBe('true');
    expect(webglBtn.getAttribute('aria-pressed')).toBe('false');
    expect(domBtn.getAttribute('aria-pressed')).toBe('false');

    act(() => domBtn.click());
    expect(useAppStore.getState().terminalRenderer).toBe('dom');
    expect(localStorage.getItem('24hours:terminalRenderer')).toBe('dom');
    expect(domBtn.getAttribute('aria-pressed')).toBe('true');
    expect(autoBtn.getAttribute('aria-pressed')).toBe('false');

    act(() => webglBtn.click());
    expect(useAppStore.getState().terminalRenderer).toBe('webgl');
    expect(localStorage.getItem('24hours:terminalRenderer')).toBe('webgl');
    expect(webglBtn.getAttribute('aria-pressed')).toBe('true');

    // Switch locale to English and confirm labels switch symmetrically
    act(() => useAppStore.setState({ locale: 'en' }));
    expect(autoBtn.textContent).toBe('Auto');
    expect(webglBtn.textContent).toBe('WebGL');
    expect(domBtn.textContent).toBe('DOM');

    // Expandable tray-suspend-toggle is also housed inside L3 when Electron desktop bridge exists
    const prevBridge = window.twentyFourHours;
    window.twentyFourHours = {
      isElectron: true,
      getDesktopPreferences: vi
        .fn()
        .mockResolvedValue({ minimizeToTrayOnClose: true, suspendWindowInTray: true }),
      setDesktopPreferences: vi
        .fn()
        .mockResolvedValue({ minimizeToTrayOnClose: true, suspendWindowInTray: true }),
    };
    try {
      await act(async () => {
        root.unmount();
        root = createRoot(host);
        root.render(createElement(GeneralSection));
        await Promise.resolve();
      });
      expect(host.querySelector('[data-testid="tray-close-toggle"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="tray-suspend-toggle"]')).toBeNull();
      expect(host.querySelector('[data-testid="general-advanced-summary"]')?.textContent).toContain(
        'Tray sleep: On',
      );
      act(() => {
        host.querySelector<HTMLButtonElement>('[data-testid="general-advanced-toggle"]')!.click();
      });
      expect(host.querySelector('[data-testid="tray-suspend-toggle"]')).not.toBeNull();
    } finally {
      window.twentyFourHours = prevBridge;
    }
  });
});
