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
  resolveTerminalFontWeights,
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
import { webglContextPool } from '../src/components/panes/webglPool';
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
    // Deterministic Vitest setup pins default host navigator to Linux so macOS/Windows runners never leak host OS
    expect(navigator.platform).toBe('Linux x86_64');
    expect(detectRendererPlatform()).toBe('linux');

    // Priority 1: Electron preload bridge always wins over navigatorPlatform / userAgent
    expect(detectRendererPlatform({ bridge: { platform: 'win32' }, navigatorPlatform: 'MacIntel' })).toBe('win32');
    expect(detectRendererPlatform({ bridge: { platform: 'darwin' }, navigatorPlatform: 'Win32' })).toBe('darwin');
    expect(detectRendererPlatform({ bridge: { platform: 'linux' }, navigatorPlatform: 'Win32' })).toBe('linux');

    // Priority 2: Recognized non-empty navigatorPlatform wins over conflicting userAgent
    const winUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
    const macUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'Win32', userAgent: '' })).toBe('win32');
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'Win32', userAgent: macUa })).toBe('win32');
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'MacIntel', userAgent: '' })).toBe('darwin');
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'MacIntel', userAgent: winUa })).toBe('darwin');
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'Darwin', userAgent: winUa })).toBe('darwin');
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'Linux x86_64', userAgent: '' })).toBe('linux');
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'Linux x86_64', userAgent: macUa })).toBe('linux');
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'Linux x86_64', userAgent: winUa })).toBe('linux');
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'X11; Linux x64', userAgent: macUa })).toBe('linux');

    // Even when global navigator.userAgent carries Windows or macOS, passing navigatorPlatform alone still takes precedence
    const uaSpy = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(winUa);
    try {
      expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'MacIntel' })).toBe('darwin');
      expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: 'Linux x86_64' })).toBe('linux');
    } finally {
      uaSpy.mockRestore();
    }

    // Priority 3: userAgent fallback is consulted only when navigatorPlatform is empty or unrecognized
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: '', userAgent: winUa })).toBe('win32');
    expect(
      detectRendererPlatform({
        bridge: undefined,
        navigatorPlatform: '',
        userAgent: 'Mozilla/5.0 (win32) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/31.0.1',
      }),
    ).toBe('win32');
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: '', userAgent: macUa })).toBe('darwin');
    // Ensure "Darwin" does not accidentally match "win"
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: '', userAgent: 'Darwin/24.0' })).toBe('darwin');
    expect(
      detectRendererPlatform({
        bridge: undefined,
        navigatorPlatform: '',
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
      }),
    ).toBe('linux');
    expect(
      detectRendererPlatform({
        bridge: undefined,
        navigatorPlatform: 'FreeBSD amd64',
        userAgent: winUa,
      }),
    ).toBe('win32');
    expect(
      detectRendererPlatform({
        bridge: undefined,
        navigatorPlatform: 'FreeBSD amd64',
        userAgent: macUa,
      }),
    ).toBe('darwin');
    expect(detectRendererPlatform({ bridge: undefined, navigatorPlatform: '', userAgent: '' })).toBe('linux');

    expect(applyRendererPlatformAttribute(document, 'win32')).toBe('win32');
    expect(document.documentElement.dataset.platform).toBe('win32');

    // Verify index.html pre-paint script sets data-platform across win32, darwin, and linux via bridge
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

    // Verify index.html pre-paint script honors navigator.platform before userAgent when no Electron bridge exists
    const webCases: ReadonlyArray<{ platform: string; userAgent: string; expected: 'win32' | 'darwin' | 'linux' }> = [
      { platform: 'MacIntel', userAgent: winUa, expected: 'darwin' },
      { platform: 'Linux x86_64', userAgent: macUa, expected: 'linux' },
      { platform: 'Win32', userAgent: macUa, expected: 'win32' },
      { platform: '', userAgent: winUa, expected: 'win32' },
      { platform: '', userAgent: 'Darwin/24.0', expected: 'darwin' },
    ];
    for (const tc of webCases) {
      const page = new JSDOM(indexHtml, {
        url: 'https://renderer.test/',
        runScripts: 'dangerously',
        beforeParse(win) {
          Object.defineProperty(win.navigator, 'platform', {
            configurable: true,
            get: () => tc.platform,
          });
          Object.defineProperty(win.navigator, 'userAgent', {
            configurable: true,
            get: () => tc.userAgent,
          });
        },
      });
      try {
        expect(page.window.document.documentElement.dataset.platform).toBe(tc.expected);
      } finally {
        page.window.close();
      }
    }
  });

  it('resolves platform terminal font stacks, optical font weights, and DPI-aware Windows CSS without altering macOS/Linux', () => {
    const winFont = resolveTerminalFontFamily('win32');
    expect(winFont).toBe(WINDOWS_TERMINAL_FONT_FAMILY);
    expect(winFont.startsWith("'JetBrains Mono Variable', 'JetBrains Mono'")).toBe(true);
    expect(winFont).toContain("'Cascadia Mono'");
    expect(winFont).toContain("'Consolas'");
    expect(winFont).toContain("'Symbols Nerd Font Mono'");
    expect(winFont).toContain("'Symbols Nerd Font'");
    expect(winFont).toContain("'Segoe UI Symbol'");
    expect(winFont).toContain("'Segoe UI Emoji'");
    expect(winFont).toContain("'Sarasa Mono SC'");
    expect(winFont).toContain("'Noto Sans Mono CJK SC'");
    expect(winFont).toContain("'Noto Sans CJK SC'");
    expect(winFont).toContain("'Source Han Sans SC'");
    expect(winFont).toContain("'Source Han Sans CN'");
    expect(winFont).toContain("'HarmonyOS Sans SC'");
    expect(winFont).toContain("'MiSans'");
    expect(winFont).toContain("'Microsoft YaHei'");
    expect(winFont).not.toContain("'Microsoft YaHei UI'");
    expect(winFont.indexOf("'JetBrains Mono Variable'")).toBeLessThan(winFont.indexOf("'Cascadia Mono'"));
    expect(winFont.indexOf("'Cascadia Mono'")).toBeLessThan(winFont.indexOf("'Consolas'"));
    expect(winFont.indexOf("'Consolas'")).toBeLessThan(winFont.indexOf("'Symbols Nerd Font Mono'"));
    expect(winFont.indexOf("'Segoe UI Emoji'")).toBeLessThan(winFont.indexOf("'Sarasa Mono SC'"));
    expect(winFont.indexOf("'Microsoft YaHei'")).toBeLessThan(winFont.indexOf('ui-monospace'));

    // Optical dark weight 500 applies consistently across Linux, macOS, and Windows in 'auto' mode;
    // light themes stay at 400, and explicit user overrides (400/500/600) are honored everywhere.
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(resolveTerminalFontWeights(platform, 'dark')).toEqual({ fontWeight: 500, fontWeightBold: 700 });
      expect(resolveTerminalFontWeights(platform, 'dark', 'auto')).toEqual({ fontWeight: 500, fontWeightBold: 700 });
      expect(resolveTerminalFontWeights(platform, 'light')).toEqual({ fontWeight: 400, fontWeightBold: 700 });
      expect(resolveTerminalFontWeights(platform, 'light', 'auto')).toEqual({ fontWeight: 400, fontWeightBold: 700 });
      expect(resolveTerminalFontWeights(platform, 'dark', 400)).toEqual({ fontWeight: 400, fontWeightBold: 700 });
      expect(resolveTerminalFontWeights(platform, 'light', 500)).toEqual({ fontWeight: 500, fontWeightBold: 700 });
      expect(resolveTerminalFontWeights(platform, 'dark', 600)).toEqual({ fontWeight: 600, fontWeightBold: 700 });
    }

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

    const css = readFileSync(join(import.meta.dirname, '../src/index.css'), 'utf8').replace(/\r\n/g, '\n');
    // Default macOS/Linux smoothing & .font-mono-code preserve Geist / JetBrains Mono + CJK fallbacks
    expect(css).toContain('-webkit-font-smoothing: antialiased;');
    expect(css).toMatch(
      /html,\s*body,\s*#root\s*\{[\s\S]*var\(\s*--ui-font-family,\s*'Geist Variable',\s*'Geist',\s*-apple-system[\s\S]*-webkit-font-smoothing: antialiased;/,
    );
    expect(css).toMatch(
      /\.font-mono-code\s*\{[\s\S]*var\(\s*--mono-font-family,\s*'JetBrains Mono Variable',\s*'JetBrains Mono'[\s\S]*'PingFang SC'[\s\S]*'Noto Sans Mono CJK SC'[\s\S]*'Microsoft YaHei UI'[\s\S]*ui-monospace/,
    );
    // Windows-only UI & mono font stacks + low-DPI ClearType + HiDPI grayscale smoothing restoration
    expect(css).toMatch(
      /\[data-platform='win32'\],\s*\[data-platform='win32'\] body,\s*\[data-platform='win32'\] #root\s*\{[\s\S]*var\(\s*--ui-font-family,\s*'Geist Variable',\s*'Geist',\s*'HarmonyOS Sans SC',\s*'MiSans',\s*'Noto Sans SC',[\s\S]*'Source Han Sans SC',\s*'Source Han Sans CN',\s*'Microsoft YaHei',\s*'Segoe UI',[\s\S]*'Microsoft YaHei UI',\s*sans-serif\s*\);[\s\S]*-webkit-font-smoothing: auto;[\s\S]*-moz-osx-font-smoothing: auto;/,
    );
    expect(css).toMatch(
      /@media \(min-resolution: 1\.25dppx\)\s*\{\s*\[data-platform='win32'\],\s*\[data-platform='win32'\] body,\s*\[data-platform='win32'\] #root\s*\{[\s\S]*-webkit-font-smoothing: antialiased;[\s\S]*-moz-osx-font-smoothing: grayscale;/,
    );
    expect(css).toMatch(
      /\[data-platform='win32'\] \.font-mono-code\s*\{[\s\S]*var\(\s*--mono-font-family,\s*'JetBrains Mono Variable',\s*'JetBrains Mono',\s*'Cascadia Mono',\s*'Consolas',[\s\S]*'Sarasa Mono SC'[\s\S]*'Microsoft YaHei',[\s\S]*ui-monospace,\s*monospace\s*\);/,
    );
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

    // 'webgl' forces WebGL when visible and supported, even on Windows 1x low DPI
    expect(
      shouldAttachWebgl({
        isPaneVisible: true,
        isDocumentVisible: true,
        webglUnsupported: false,
        rendererMode: 'webgl',
        platform: 'win32',
        devicePixelRatio: 1,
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
      for (const dpr of [1, 1.25, 1.5, 1.75, 2]) {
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

    // 'auto' on Windows retains DOM ClearType ONLY at low DPI (< 1.25)
    for (const lowDpr of [1, 1.1]) {
      expect(
        shouldAttachWebgl({
          isPaneVisible: true,
          isDocumentVisible: true,
          webglUnsupported: false,
          rendererMode: 'auto',
          platform: 'win32',
          devicePixelRatio: lowDpr,
        }),
      ).toBe(false);
    }

    // 'auto' on Windows enables WebGL on HiDPI displays (>= 1.25: 125%/150%/175%/200%+)
    for (const hiDpiDpr of [1.25, 1.5, 1.75, 2, 2.25, 3]) {
      expect(
        shouldAttachWebgl({
          isPaneVisible: true,
          isDocumentVisible: true,
          webglUnsupported: false,
          rendererMode: 'auto',
          platform: 'win32',
          devicePixelRatio: hiDpiDpr,
        }),
      ).toBe(true);
    }
  });

  it('dynamically updates WebglAddon, customGlyphs, and dark/light optical fontWeight without recreating PTY', async () => {
    window.twentyFourHours = { isElectron: true, platform: 'win32' };
    let currentDpr = 1;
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
    const clearAtlasSpy = vi.spyOn(Terminal.prototype, 'clearTextureAtlas').mockImplementation(() => {});
    const refreshSpy = vi.spyOn(Terminal.prototype, 'refresh').mockImplementation(() => {});
    vi.spyOn(wsClient, 'sendResize').mockReturnValue(true);
    vi.spyOn(wsClient, 'setPaneVisibility').mockReturnValue(true);
    const unsubscribe = vi.fn();
    const subscribeSpy = vi.spyOn(wsClient, 'subscribePane').mockReturnValue(unsubscribe);

    try {
      act(() => {
        useAppStore.setState({ themePreset: 'everforest-dark' });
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

      // Terminal uses Windows font stack, optical dark fontWeight 500, drawBoldTextInBrightColors false,
      // tight lineHeight 1.0, minimumContrastRatio 1, customGlyphs true, and DOM mode at DPR 1.0
      expect(terminal.options.fontFamily).toBe(WINDOWS_TERMINAL_FONT_FAMILY);
      // 终端字号默认跟随界面字号（13 档）
      expect(terminal.options.fontSize).toBe(13);
      expect(terminal.options.fontWeight).toBe(500);
      expect(terminal.options.fontWeightBold).toBe(700);
      expect(terminal.options.drawBoldTextInBrightColors).toBe(false);
      expect(terminal.options.lineHeight).toBe(1.0);
      expect(terminal.options.minimumContrastRatio).toBe(1);
      expect(terminal.options.customGlyphs).toBe(true);
      expect(terminal.options.rescaleOverlappingGlyphs).toBe(false);

      // At Windows 1.0 DPR in 'auto' mode, WebGL is NOT attached
      expect(webgl.activate).not.toHaveBeenCalled();

      // Switching themePreset dark -> light -> dark updates fontWeight reactively and clears texture atlas
      clearAtlasSpy.mockClear();
      act(() => useAppStore.setState({ themePreset: 'light' }));
      expect(terminal.options.fontWeight).toBe(400);
      expect(terminal.options.fontWeightBold).toBe(700);
      expect(clearAtlasSpy).toHaveBeenCalledTimes(1);

      act(() => useAppStore.setState({ themePreset: 'everforest-light' }));
      expect(terminal.options.fontWeight).toBe(400);
      expect(clearAtlasSpy).toHaveBeenCalledTimes(1);

      act(() => useAppStore.setState({ themePreset: 'tokyo-night' }));
      expect(terminal.options.fontWeight).toBe(500);
      expect(terminal.options.fontWeightBold).toBe(700);
      expect(clearAtlasSpy).toHaveBeenCalledTimes(2);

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

      // Switch back to 'auto' at DPR 1.0 -> stays DOM, then move to 150% HiDPI (1.5) -> dynamically attaches WebGL
      act(() => useAppStore.getState().setTerminalRenderer('auto'));
      runFrames();
      expect(webgl.activate).toHaveBeenCalledTimes(1);
      expect(terminal.options.rescaleOverlappingGlyphs).toBe(false);

      currentDpr = 1.5;
      act(() => {
        queries.at(-1)?.dispatchEvent(new Event('change'));
      });
      runFrames();
      expect(webgl.activate).toHaveBeenCalledTimes(2);
      expect(terminal.options.rescaleOverlappingGlyphs).toBe(true);

      // Move back to low-DPI 100% display (1.5 -> 1.0) -> dynamically detaches WebGL & resets rescaleOverlappingGlyphs
      currentDpr = 1;
      act(() => {
        queries.at(-1)?.dispatchEvent(new Event('change'));
      });
      expect(webgl.dispose).toHaveBeenCalledTimes(2);
      expect(terminal.options.rescaleOverlappingGlyphs).toBe(false);

      // Move to 125% HiDPI display (1.0 -> 1.25) -> attaches WebGL; WebGL context loss resets rescaleOverlappingGlyphs
      currentDpr = 1.25;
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

      // Hot-reloading lineHeight, fontWeight, and minimumContrastRatio updates xterm in place,
      // invalidates & notifies shared WebGL TextureAtlas, and never recreates PTY
      const notifyAtlasSpy = vi.spyOn(webglContextPool, 'notifyTextureAtlasCleared');
      clearAtlasSpy.mockClear();
      refreshSpy.mockClear();
      fitSpy.mockClear();
      act(() => useAppStore.getState().setTerminalLineHeight(1.15));
      expect(terminal.options.lineHeight).toBe(1.15);
      expect(clearAtlasSpy).toHaveBeenCalledTimes(1);
      expect(notifyAtlasSpy).toHaveBeenCalledWith('pane-win');
      expect(refreshSpy).toHaveBeenCalled();
      runFrames();
      expect(fitSpy).toHaveBeenCalled();

      clearAtlasSpy.mockClear();
      notifyAtlasSpy.mockClear();
      act(() => useAppStore.getState().setTerminalFontWeight(600));
      expect(terminal.options.fontWeight).toBe(600);
      expect(terminal.options.fontWeightBold).toBe(700);
      expect(clearAtlasSpy).toHaveBeenCalledTimes(1);
      expect(notifyAtlasSpy).toHaveBeenCalledWith('pane-win');

      clearAtlasSpy.mockClear();
      notifyAtlasSpy.mockClear();
      act(() => useAppStore.getState().setTerminalMinContrast(4.5));
      expect(terminal.options.minimumContrastRatio).toBe(4.5);
      expect(clearAtlasSpy).toHaveBeenCalledTimes(1);
      expect(notifyAtlasSpy).toHaveBeenCalledWith('pane-win');

      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(subscribeSpy).toHaveBeenCalledTimes(1);
      expect(unsubscribe).not.toHaveBeenCalled();

      act(() => {
        useAppStore.getState().resetTerminalLineHeight();
        useAppStore.getState().resetTerminalFontWeight();
        useAppStore.getState().resetTerminalMinContrast();
      });

      // Non-Windows platforms (Linux & macOS) use default font stack, unified dark fontWeight 500,
      // lineHeight 1.0, drawBoldTextInBrightColors false, and rescaleOverlappingGlyphs false
      for (const nonWinPlatform of ['linux', 'darwin'] as const) {
        act(() => root.unmount());
        root = createRoot(host);
        window.twentyFourHours = { isElectron: true, platform: nonWinPlatform };
        useAppStore.setState({ terminalRenderer: 'webgl', themePreset: 'everforest-dark' });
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
        expect(terminal.options.fontWeight).toBe(500);
        expect(terminal.options.fontWeightBold).toBe(700);
        expect(terminal.options.drawBoldTextInBrightColors).toBe(false);
        expect(terminal.options.customGlyphs).toBe(true);
        expect(terminal.options.lineHeight).toBe(1.0);
        expect(terminal.options.minimumContrastRatio).toBe(1);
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

    // Symmetric i18n keys exist in both EN and ZH-CN and describe Windows HiDPI (>= 125%) vs 100% compatibility mode
    expect(Object.keys(SETTINGS_ZH_CN).sort()).toEqual(Object.keys(SETTINGS_EN).sort());
    expect(SETTINGS_EN['settings.general.terminalRenderer']).toBe('Terminal Drawing Mode');
    expect(SETTINGS_ZH_CN['settings.general.terminalRenderer']).toBe('终端绘制模式');
    expect(SETTINGS_EN['settings.general.terminalRendererHint']).toContain('125%');
    expect(SETTINGS_EN['settings.general.terminalRendererHint']).toContain('100%');
    expect(SETTINGS_ZH_CN['settings.general.terminalRendererHint']).toContain('125%');
    expect(SETTINGS_ZH_CN['settings.general.terminalRendererHint']).toContain('100%');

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
    expect(webglBtn.textContent).toBe('硬件加速 (WebGL)');
    expect(domBtn.textContent).toBe('兼容模式 (DOM)');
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
    expect(webglBtn.textContent).toBe('Hardware (WebGL)');
    expect(domBtn.textContent).toBe('Compatibility (DOM)');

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
