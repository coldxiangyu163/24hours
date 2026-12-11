// @vitest-environment jsdom
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    onContextLoss() {}
    activate() {}
    dispose() {}
  },
}));

import { GeneralSection } from '../src/components/settings/GeneralSection';
import { TerminalView } from '../src/components/panes/TerminalView';
import { wsClient } from '../src/api/ws';
import {
  DEFAULT_TERMINAL_FONT_WEIGHT,
  DEFAULT_TERMINAL_LINE_HEIGHT,
  DEFAULT_TERMINAL_MIN_CONTRAST,
  TERMINAL_FONT_WEIGHT_STORAGE_KEY,
  TERMINAL_LINE_HEIGHT_STORAGE_KEY,
  TERMINAL_MIN_CONTRAST_STORAGE_KEY,
  clampTerminalLineHeight,
  normalizeTerminalFontWeight,
  normalizeTerminalMinContrast,
  useAppStore,
} from '../src/store/appStore';
import {
  DEFAULT_TERMINAL_FONT_NAME,
  DEFAULT_UI_FONT_NAME,
  SYSTEM_UI_FONT_NAME,
  TERMINAL_FONT_STORAGE_KEY,
  UI_FONT_STORAGE_KEY,
  applyFontFamiliesToDocument,
  buildMonoCodeFontFamilyCss,
  buildTerminalFontFamilyCss,
  buildUiFontFamilyCss,
  normalizeTerminalFontFamily,
  normalizeUiFontFamily,
  resolveTerminalFontLoadDescriptor,
  sanitizeFontFamilyName,
} from '../src/utils/fonts';
import {
  DEFAULT_TERMINAL_FONT_FAMILY,
  WINDOWS_TERMINAL_FONT_FAMILY,
} from '../src/utils/platform';

const INDEX_HTML_PATH = join(import.meta.dirname, '../index.html');

function extractPrePaintScript(): string {
  const html = readFileSync(INDEX_HTML_PATH, 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  if (!match?.[1]) throw new Error('Pre-paint script not found in index.html');
  return match[1];
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Font settings: Herdr defaults, sanitization, store, picker UI, and TerminalView hot-reload', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    document.documentElement.removeAttribute('data-platform');
    document.documentElement.removeAttribute('data-ui-font');
    document.documentElement.removeAttribute('data-terminal-font');
    document.documentElement.style.removeProperty('--ui-font-family');
    document.documentElement.style.removeProperty('--mono-font-family');
    delete window.twentyFourHours;
    useAppStore.setState({
      locale: 'en',
      themePreset: 'dark',
      uiFontFamily: DEFAULT_UI_FONT_NAME,
      terminalFontFamily: DEFAULT_TERMINAL_FONT_NAME,
      terminalFontSize: 14,
      terminalLineHeight: DEFAULT_TERMINAL_LINE_HEIGHT,
      terminalFontWeight: DEFAULT_TERMINAL_FONT_WEIGHT,
      terminalMinContrast: DEFAULT_TERMINAL_MIN_CONTRAST,
      terminalRenderer: 'dom',
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    delete window.twentyFourHours;
  });

  it('aligns default UI and terminal fonts with Herdr and builds platform-aware CSS stacks safely', () => {
    expect(DEFAULT_UI_FONT_NAME).toBe('Geist');
    expect(DEFAULT_TERMINAL_FONT_NAME).toBe('JetBrains Mono');

    // UI stacks across Linux/macOS and Windows preserve CJK fallback stacks
    expect(buildUiFontFamilyCss('Geist', 'darwin')).toMatch(/^'Geist Variable', 'Geist', -apple-system/);
    expect(buildUiFontFamilyCss('Geist', 'linux')).toMatch(/^'Geist Variable', 'Geist', -apple-system/);
    expect(buildUiFontFamilyCss('Geist', 'win32')).toMatch(
      /^'Geist Variable', 'Geist', 'HarmonyOS Sans SC', 'MiSans'/,
    );
    expect(buildUiFontFamilyCss('Inter', 'linux')).toMatch(/^'Inter Variable', 'Inter', -apple-system/);
    expect(buildUiFontFamilyCss(SYSTEM_UI_FONT_NAME, 'darwin')).toMatch(/^system-ui, -apple-system/);
    expect(buildUiFontFamilyCss(SYSTEM_UI_FONT_NAME, 'win32')).toMatch(/^'Segoe UI', 'HarmonyOS Sans SC'/);
    expect(buildUiFontFamilyCss('IBM Plex Sans', 'linux')).toMatch(
      /^'IBM Plex Sans', 'Geist Variable', 'Geist', -apple-system/,
    );

    // Terminal & code stacks preserve JetBrains Mono default + Windows/POSIX CJK fallback stacks
    expect(buildTerminalFontFamilyCss('JetBrains Mono', 'linux')).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
    expect(buildTerminalFontFamilyCss('JetBrains Mono', 'win32')).toBe(WINDOWS_TERMINAL_FONT_FAMILY);
    expect(buildTerminalFontFamilyCss('Geist Mono', 'linux')).toBe(
      `'Geist Mono Variable', 'Geist Mono', ${DEFAULT_TERMINAL_FONT_FAMILY}`,
    );
    expect(buildTerminalFontFamilyCss('Fira Code', 'win32')).toBe(
      `'Fira Code', ${WINDOWS_TERMINAL_FONT_FAMILY}`,
    );
    expect(buildMonoCodeFontFamilyCss('Geist Mono', 'darwin')).toMatch(
      /^'Geist Mono Variable', 'Geist Mono', 'JetBrains Mono Variable'/,
    );

    // Font face descriptors for document.fonts.load
    expect(resolveTerminalFontLoadDescriptor('JetBrains Mono', 14, 500)).toBe(
      "500 14px 'JetBrains Mono Variable'",
    );
    expect(resolveTerminalFontLoadDescriptor('Geist Mono', 15, 400)).toBe(
      "400 15px 'Geist Mono Variable'",
    );
    expect(resolveTerminalFontLoadDescriptor('Fira Code', 13, 400)).toBe("400 13px 'Fira Code'");

    // CSS injection payloads are neutralized cleanly
    expect(sanitizeFontFamilyName("Fira'; } body { display: none } //")).toBe(
      'Fira body display none',
    );
    expect(sanitizeFontFamilyName(';;;{}()"\'\\/<>')).toBe('');
    expect(normalizeUiFontFamily(';;;{}')).toBe(DEFAULT_UI_FONT_NAME);
    expect(normalizeTerminalFontFamily('   ')).toBe(DEFAULT_TERMINAL_FONT_NAME);
    expect(buildUiFontFamilyCss('Bad"; background: url(evil)', 'linux')).not.toMatch(/[;{}()"]/);
  });

  it('applies persisted fonts in index.html pre-paint script and neutralizes injection payloads', () => {
    const prePaint = extractPrePaintScript();
    localStorage.setItem(UI_FONT_STORAGE_KEY, 'Inter');
    localStorage.setItem(TERMINAL_FONT_STORAGE_KEY, 'Geist Mono');

    new Function(prePaint)();

    expect(document.documentElement.style.getPropertyValue('--ui-font-family')).toMatch(
      /^'Inter Variable', 'Inter',/,
    );
    expect(document.documentElement.style.getPropertyValue('--mono-font-family')).toMatch(
      /^'Geist Mono Variable', 'Geist Mono',/,
    );

    // Malicious payload in localStorage cannot inject CSS tokens
    localStorage.setItem(UI_FONT_STORAGE_KEY, "Evil'; } html { color: red }");
    localStorage.setItem(TERMINAL_FONT_STORAGE_KEY, ';;;{}()');
    new Function(prePaint)();
    const sanitizedUi = document.documentElement.style.getPropertyValue('--ui-font-family');
    const fallbackMono = document.documentElement.style.getPropertyValue('--mono-font-family');
    expect(sanitizedUi).not.toMatch(/[;{}()]/);
    expect(fallbackMono).toMatch(/^'JetBrains Mono Variable', 'JetBrains Mono',/);
  });

  it('persists UI & terminal fonts in appStore, updates CSS variables, and resets cleanly', () => {
    applyFontFamiliesToDocument(DEFAULT_UI_FONT_NAME, DEFAULT_TERMINAL_FONT_NAME, document, 'linux');
    expect(document.documentElement.style.getPropertyValue('--ui-font-family')).toMatch(
      /^'Geist Variable', 'Geist',/,
    );

    useAppStore.getState().setUiFontFamily('IBM Plex Sans');
    useAppStore.getState().setTerminalFontFamily('Fira Code');

    expect(useAppStore.getState().uiFontFamily).toBe('IBM Plex Sans');
    expect(useAppStore.getState().terminalFontFamily).toBe('Fira Code');
    expect(localStorage.getItem(UI_FONT_STORAGE_KEY)).toBe('IBM Plex Sans');
    expect(localStorage.getItem(TERMINAL_FONT_STORAGE_KEY)).toBe('Fira Code');
    expect(document.documentElement.style.getPropertyValue('--ui-font-family')).toMatch(
      /^'IBM Plex Sans', 'Geist Variable'/,
    );
    expect(document.documentElement.style.getPropertyValue('--mono-font-family')).toMatch(
      /^'Fira Code', 'JetBrains Mono Variable'/,
    );

    useAppStore.getState().resetUiFontFamily();
    useAppStore.getState().resetTerminalFontFamily();

    expect(useAppStore.getState().uiFontFamily).toBe('Geist');
    expect(useAppStore.getState().terminalFontFamily).toBe('JetBrains Mono');
    expect(localStorage.getItem(UI_FONT_STORAGE_KEY)).toBe('Geist');
    expect(localStorage.getItem(TERMINAL_FONT_STORAGE_KEY)).toBe('JetBrains Mono');
  });

  it('renders searchable FontPicker in GeneralSection with Electron system fonts, custom input, keyboard nav, and reset', async () => {
    const listSystemFonts = vi.fn(async () => [
      'Fira Code',
      'Geist',
      'IBM Plex Sans',
      'JetBrains Mono',
      'Maple Mono',
    ]);
    window.twentyFourHours = {
      isElectron: true,
      platform: 'linux',
      listSystemFonts,
    };

    await act(async () => {
      root.render(createElement(GeneralSection));
      await flushMicrotasks();
    });

    expect(listSystemFonts).toHaveBeenCalledTimes(1);
    const uiTrigger = host.querySelector<HTMLButtonElement>('[data-testid="ui-font-trigger"]')!;
    const termTrigger = host.querySelector<HTMLButtonElement>('[data-testid="terminal-font-trigger"]')!;
    expect(uiTrigger).not.toBeNull();
    expect(termTrigger).not.toBeNull();
    // 这一行的可见标签和说明接到字体选择器上；字号控件有自己的名称，不接这一行的说明
    const uiRow = host.querySelector<HTMLElement>('[data-testid="ui-font-row"]')!;
    expect(uiRow.querySelector('label')?.getAttribute('for')).toBe(uiTrigger.id);
    const uiHintId = uiRow.querySelector('p[data-tone="neutral"]')?.id;
    expect(uiHintId).toBeTruthy();
    expect(uiTrigger.getAttribute('aria-describedby')).toContain(uiHintId);
    for (const control of uiRow.querySelectorAll('[role="radiogroup"], [role="group"]')) {
      expect(control.getAttribute('aria-describedby') ?? '').not.toContain(uiHintId);
    }
    expect(host.querySelector('[data-testid="ui-font-value"]')?.textContent).toBe('Geist');
    expect(host.querySelector('[data-testid="terminal-font-value"]')?.textContent).toBe(
      'JetBrains Mono',
    );
    expect(host.querySelector('[data-testid="ui-font-reset"]')).toBeNull();

    // Open UI Font picker, search for system font, and select with keyboard ArrowDown/Enter
    act(() => uiTrigger.click());
    const uiSearch = document.body.querySelector<HTMLInputElement>('[data-testid="ui-font-search"]')!;
    expect(uiSearch).not.toBeNull();
    expect(document.activeElement).toBe(uiSearch);
    expect(document.body.querySelector('[data-testid="ui-font-popover"]')?.textContent).toContain(
      'System Fonts',
    );

    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      valueSetter.call(uiSearch, 'IBM');
      uiSearch.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      uiSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    expect(useAppStore.getState().uiFontFamily).toBe('IBM Plex Sans');
    expect(document.activeElement).toBe(uiTrigger);
    expect(document.body.querySelector('[data-testid="ui-font-popover"]')).toBeNull();
    expect(host.querySelector('[data-testid="ui-font-reset"]')).not.toBeNull();

    // Escape closes popover and restores focus to trigger
    act(() => uiTrigger.click());
    const searchReopened = document.body.querySelector<HTMLInputElement>(
      '[data-testid="ui-font-search"]',
    )!;
    act(() => {
      searchReopened.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="ui-font-popover"]')).toBeNull();
    expect(document.activeElement).toBe(uiTrigger);

    // Reset button restores Geist and disappears
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="ui-font-reset"]')!.click();
    });
    expect(useAppStore.getState().uiFontFamily).toBe('Geist');
    expect(host.querySelector('[data-testid="ui-font-reset"]')).toBeNull();

    // Terminal picker supports entering an arbitrary custom font name
    act(() => termTrigger.click());
    const termSearch = document.body.querySelector<HTMLInputElement>(
      '[data-testid="terminal-font-search"]',
    )!;
    act(() => {
      valueSetter.call(termSearch, 'Victor Mono NF');
      termSearch.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const customOpt = document.body.querySelector<HTMLElement>(
      '[data-testid="terminal-font-use-custom"]',
    );
    expect(customOpt).not.toBeNull();
    expect(customOpt?.textContent).toContain('Victor Mono NF');
    act(() => customOpt!.click());
    expect(useAppStore.getState().terminalFontFamily).toBe('Victor Mono NF');
  });

  it('degrades gracefully in Web browser mode without Electron listSystemFonts bridge', () => {
    delete window.twentyFourHours;
    act(() => root.render(createElement(GeneralSection)));

    const termTrigger = host.querySelector<HTMLButtonElement>(
      '[data-testid="terminal-font-trigger"]',
    )!;
    act(() => termTrigger.click());

    const popover = document.body.querySelector('[data-testid="terminal-font-popover"]')!;
    expect(popover).not.toBeNull();
    expect(popover.textContent).toContain('Built-in Presets');
    expect(popover.textContent).toContain('Recommended Fonts');
    expect(popover.textContent).toContain('Geist Mono');
    expect(popover.textContent).toContain('Fira Code');

    const geistMonoOption = popover.querySelector<HTMLElement>('[data-font-value="Geist Mono"]')!;
    act(() => geistMonoOption.click());
    expect(useAppStore.getState().terminalFontFamily).toBe('Geist Mono');
  });

  it('restores trigger focus before closing on Tab/Shift+Tab without preventDefault and keeps forced-colors outline on active option', () => {
    delete window.twentyFourHours;
    act(() => root.render(createElement(GeneralSection)));

    const uiTrigger = host.querySelector<HTMLButtonElement>('[data-testid="ui-font-trigger"]')!;

    // Open UI Font picker and check active option forced-colors outline + ArrowDown progression
    act(() => uiTrigger.click());
    const popover = document.body.querySelector<HTMLElement>('[data-testid="ui-font-popover"]')!;
    const search = document.body.querySelector<HTMLInputElement>('[data-testid="ui-font-search"]')!;
    expect(document.activeElement).toBe(search);

    // 高亮（含高对比度模式的外框）由 ListboxOption 统一，按 data-highlighted 断言
    const firstActive = popover.querySelector<HTMLElement>('[role="option"][data-highlighted="true"]')!;
    expect(firstActive).not.toBeNull();
    expect(search.getAttribute('aria-activedescendant')).toBe(firstActive.id);

    act(() => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    const nextActive = popover.querySelector<HTMLElement>('[role="option"][data-highlighted="true"]')!;
    expect(nextActive.dataset.fontValue).toBe('Inter');
    expect(search.getAttribute('aria-activedescendant')).toBe(nextActive.id);

    // Forward Tab synchronously focuses trigger without preventDefault so native Tab order continues cleanly
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => {
      search.dispatchEvent(tabEvent);
    });
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(uiTrigger);
    expect(document.body.querySelector('[data-testid="ui-font-popover"]')).toBeNull();

    // Shift+Tab behaves symmetrically
    act(() => uiTrigger.click());
    const searchAgain = document.body.querySelector<HTMLInputElement>(
      '[data-testid="ui-font-search"]',
    )!;
    const shiftTabEvent = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      searchAgain.dispatchEvent(shiftTabEvent);
    });
    expect(shiftTabEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(uiTrigger);
    expect(document.body.querySelector('[data-testid="ui-font-popover"]')).toBeNull();
  });

  it('renders dedicated Typography card with font/size rows plus lineHeight/weight/contrast controls, WYSIWYG previews, zero fake-input/code leaks, uniform h-8 controls, and independent semantic resets in en and zh-CN', () => {
    delete window.twentyFourHours;
    useAppStore.setState({
      locale: 'zh-CN',
      uiFontFamily: 'Inter',
      uiFontSize: 16,
      terminalFontFamily: 'Geist Mono',
      terminalFontSize: 16,
      terminalFontSizeFollowsUi: false,
    });

    act(() => root.render(createElement(GeneralSection)));

    const typographySection = host.querySelector<HTMLElement>('[data-testid="typography-section"]')!;
    const typographyCard = host.querySelector<HTMLElement>('[data-testid="typography-card"]')!;
    expect(typographySection).not.toBeNull();
    expect(typographySection.textContent).toContain('字体与排版');
    expect(typographyCard.children).toHaveLength(5);
    expect(host.querySelector('[data-testid="terminal-line-height-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="terminal-font-weight-row"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="terminal-min-contrast-row"]')).not.toBeNull();

    // No grey fake-input preview boxes or leaked sample/code strings anywhere
    expect(host.querySelector('[data-testid="ui-font-preview"]')).toBeNull();
    expect(host.querySelector('[data-testid="terminal-font-preview"]')).toBeNull();
    expect(host.textContent).not.toContain('const ready = true');
    expect(host.textContent).not.toContain('24hours 工作台');
    expect(host.textContent).not.toContain('AaBb');
    expect(host.textContent).not.toContain('01=>');

    // Paired rows: interface font picker + size levels, terminal font picker + stepper (set apart here)
    const uiRow = host.querySelector<HTMLElement>('[data-testid="ui-font-row"]')!;
    const termRow = host.querySelector<HTMLElement>('[data-testid="terminal-font-row"]')!;
    expect(uiRow.textContent).toContain('Geist · 13px');
    expect(termRow.textContent).toContain('默认 JetBrains Mono；字号已单独设置');
    expect(uiRow.querySelector('[data-testid="ui-font-size-levels"] [data-value="16"]')?.getAttribute('aria-checked')).toBe('true');
    expect(termRow.querySelector('[data-testid="font-size"] output')?.textContent).toBe('16px');

    // WYSIWYG inline font-family on triggers
    const uiValueEl = host.querySelector<HTMLElement>('[data-testid="ui-font-value"]')!;
    const termValueEl = host.querySelector<HTMLElement>('[data-testid="terminal-font-value"]')!;
    expect(uiValueEl.style.fontFamily).toContain('Inter');
    expect(termValueEl.style.fontFamily).toContain('Geist Mono');

    // Uniform h-8 control height and semantic zh-CN reset labels positioned before triggers
    const uiTrigger = host.querySelector<HTMLButtonElement>('[data-testid="ui-font-trigger"]')!;
    const termTrigger = host.querySelector<HTMLButtonElement>('[data-testid="terminal-font-trigger"]')!;
    const uiFontReset = host.querySelector<HTMLButtonElement>('[data-testid="ui-font-reset"]')!;
    const uiSizeReset = host.querySelector<HTMLButtonElement>('[data-testid="ui-font-size-reset"]')!;
    const termFontReset = host.querySelector<HTMLButtonElement>('[data-testid="terminal-font-reset"]')!;
    const termSizeReset = host.querySelector<HTMLButtonElement>('[data-testid="font-size-reset"]')!;
    expect(uiTrigger.dataset.size).toBe('lg');
    expect(termTrigger.dataset.size).toBe('lg');
    expect(uiFontReset.textContent).toBe('重置字体');
    expect(uiSizeReset.textContent).toBe('重置字号');
    expect(termFontReset.textContent).toBe('重置字体');
    expect(termSizeReset.textContent).toBe('跟随界面');
    expect(
      Boolean(uiFontReset.compareDocumentPosition(uiTrigger) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(
      Boolean(uiSizeReset.compareDocumentPosition(uiTrigger) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    // Narrow/collapsed (< @[40rem]) keeps controls above resets (0px vertical shift on +/- click)
    // while wide desktop (>= @[40rem]) keeps resets to the left of the fixed-width control cluster
    const uiResetsGroup = host.querySelector<HTMLElement>('[data-testid="ui-font-resets"]')!;
    const uiControlsGroup = host.querySelector<HTMLElement>('[data-testid="ui-font-controls"]')!;
    expect(uiControlsGroup.className).toContain('order-1');
    expect(uiControlsGroup.className).toContain('@[40rem]:order-2');
    expect(uiResetsGroup.className).toContain('order-2');
    expect(uiResetsGroup.className).toContain('w-full');
    expect(uiResetsGroup.className).toContain('@[40rem]:order-1');
    expect(uiResetsGroup.className).toContain('@[40rem]:w-auto');

    // Dropdown renders each font name in its own fontFamily without AaBb/01=> snippets,
    // while custom "Use ..." action stays clean UI font
    act(() => termTrigger.click());
    const popover = document.body.querySelector<HTMLElement>('[data-testid="terminal-font-popover"]')!;
    expect(popover.textContent).not.toContain('01=>');
    expect(popover.textContent).not.toContain('AaBb');
    const jbOpt = popover.querySelector<HTMLElement>('[data-font-value="JetBrains Mono"]')!;
    const jbSpan = jbOpt.querySelector<HTMLElement>('[data-font-preview]')!;
    expect(jbSpan.style.fontFamily).toContain('JetBrains Mono');

    const termSearch = document.body.querySelector<HTMLInputElement>('[data-testid="terminal-font-search"]')!;
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      valueSetter.call(termSearch, 'My Custom Mono');
      termSearch.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const customOpt = document.body.querySelector<HTMLElement>('[data-testid="terminal-font-use-custom"]')!;
    expect(customOpt.querySelector<HTMLElement>('[data-font-preview]')!.style.fontFamily).toBe('');
    act(() => termSearch.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

    // Verify symmetric English labels & resets
    act(() => useAppStore.setState({ locale: 'en' }));
    expect(typographySection.textContent).toContain('Typography');
    expect(uiRow.textContent).toContain('Default: Geist · 13px;');
    expect(termRow.textContent).toContain('Default: JetBrains Mono; the size is set apart');
    expect(host.querySelector('[data-testid="ui-font-reset"]')?.textContent).toBe('Reset font');
    expect(host.querySelector('[data-testid="ui-font-size-reset"]')?.textContent).toBe('Reset size');
  });

  it('hot-reloads TerminalView fontFamily without recreating PTY while preserving Windows dark optical weight', async () => {
    window.twentyFourHours = { isElectron: true, platform: 'win32' };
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
    vi.stubGlobal('matchMedia', (media: string) => Object.assign(new EventTarget(), { media }));

    const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    const { promise: fontsReady, resolve: resolveFonts } = Promise.withResolvers<void>();
    const loadSpy = vi.fn(async () => []);
    const fakeFonts = Object.assign(new EventTarget(), {
      ready: fontsReady,
      load: loadSpy,
    });
    Object.defineProperty(document, 'fonts', { configurable: true, value: fakeFonts });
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
    const proposeSpy = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({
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
        useAppStore.setState({
          themePreset: 'dark',
          terminalFontFamily: 'JetBrains Mono',
        });
        root.render(
          createElement(TerminalView, {
            paneId: 'pane-font-hotreload',
            isFocused: true,
            isPaneVisible: true,
            onFocus: vi.fn(),
          }),
        );
      });

      runFrames();
      runFrames();
      runFrames(150);

      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(subscribeSpy).toHaveBeenCalledTimes(1);
      expect(unsubscribe).not.toHaveBeenCalled();
      expect(terminal.options.fontFamily).toBe(WINDOWS_TERMINAL_FONT_FAMILY);
      expect(terminal.options.fontWeight).toBe(500);
      expect(terminal.options.customGlyphs).toBe(true);

      // Change terminal font at runtime -> updates xterm fontFamily, clears atlas, fits & refreshes without PTY recreate
      clearAtlasSpy.mockClear();
      refreshSpy.mockClear();
      proposeSpy.mockClear();
      loadSpy.mockClear();

      await act(async () => {
        useAppStore.getState().setTerminalFontFamily('Geist Mono');
        await flushMicrotasks();
      });
      runFrames();
      runFrames();

      const expectedGeistMonoWin = buildTerminalFontFamilyCss('Geist Mono', 'win32');
      expect(terminal.options.fontFamily?.trim()).toBe(expectedGeistMonoWin);
      expect(terminal.options.fontWeight).toBe(500);
      expect(terminal.options.customGlyphs).toBe(true);
      expect(loadSpy).toHaveBeenCalledWith("500 14px 'Geist Mono Variable'");
      expect(clearAtlasSpy).toHaveBeenCalled();
      expect(refreshSpy).toHaveBeenCalled();
      expect(proposeSpy).toHaveBeenCalled();
      // PTY & Terminal must NOT be recreated
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(subscribeSpy).toHaveBeenCalledTimes(1);
      expect(unsubscribe).not.toHaveBeenCalled();

      // Late document.fonts.ready refreshMetrics must preserve user-selected Geist Mono rather than reverting
      resolveFonts();
      await act(async () => {
        await fontsReady;
        await flushMicrotasks();
      });
      runFrames();
      expect(terminal.options.fontFamily?.trim()).toBe(expectedGeistMonoWin);
    } finally {
      if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
      else delete (document as { fonts?: unknown }).fonts;
    }
  });

  it('persists terminal lineHeight, fontWeight, and minimumContrastRatio via GeneralSection controls with zero-shift narrow resets and forced-colors focus rings', () => {
    expect(clampTerminalLineHeight(0.5)).toBe(0.9);
    expect(clampTerminalLineHeight(2.0)).toBe(1.4);
    expect(clampTerminalLineHeight('1.15')).toBe(1.15);
    expect(clampTerminalLineHeight('bad')).toBe(1.0);
    expect(normalizeTerminalFontWeight('500')).toBe(500);
    expect(normalizeTerminalFontWeight('invalid')).toBe('auto');
    expect(normalizeTerminalMinContrast('4.5')).toBe(4.5);
    expect(normalizeTerminalMinContrast('7')).toBe(7);
    expect(normalizeTerminalMinContrast('99')).toBe(1);

    act(() => root.render(createElement(GeneralSection)));

    // Defaults show no reset buttons
    const lineHeightValue = () => host.querySelector('[data-testid="terminal-line-height"] output')?.textContent;
    expect(lineHeightValue()).toBe('1.00');
    expect(host.querySelector('[data-testid="terminal-line-height-reset"]')).toBeNull();
    expect(host.querySelector('[data-testid="terminal-font-weight-reset"]')).toBeNull();
    expect(host.querySelector('[data-testid="terminal-min-contrast-reset"]')).toBeNull();

    // 行高是 Stepper，字重和最低对比度是 SegmentedControl；焦点框由组件统一负责
    const lineHeight = host.querySelector<HTMLElement>('[data-testid="terminal-line-height"]')!;
    expect(lineHeight.getAttribute('role')).toBe('group');
    const lhDec = lineHeight.querySelector<HTMLButtonElement>('[data-step="decrement"]')!;
    const lhInc = lineHeight.querySelector<HTMLButtonElement>('[data-step="increment"]')!;
    const fwBtn = host.querySelector<HTMLButtonElement>('[data-testid="terminal-font-weight"] [role="radio"][data-value="600"]')!;
    const mcBtn = host.querySelector<HTMLButtonElement>('[data-testid="terminal-min-contrast"] [role="radio"][data-value="7"]')!;
    for (const btn of [lhDec, lhInc, fwBtn, mcBtn]) expect(btn).not.toBeNull();
    expect(fwBtn.getAttribute('aria-checked')).toBe('false');
    expect(mcBtn.getAttribute('aria-checked')).toBe('false');

    // Adjust line height twice (+0.05 -> 1.05 -> 1.10); narrow-viewport reset wrapper wraps below (w-full)
    act(() => lhInc.click());
    expect(useAppStore.getState().terminalLineHeight).toBe(1.05);
    expect(localStorage.getItem(TERMINAL_LINE_HEIGHT_STORAGE_KEY)).toBe('1.05');
    expect(lineHeightValue()).toBe('1.05');
    act(() => lhInc.click());
    expect(useAppStore.getState().terminalLineHeight).toBe(1.1);
    expect(lineHeightValue()).toBe('1.10');

    const lhResets = host.querySelector<HTMLElement>('[data-testid="terminal-line-height-resets"]')!;
    const lhReset = host.querySelector<HTMLButtonElement>('[data-testid="terminal-line-height-reset"]')!;
    expect(lhResets).not.toBeNull();
    expect(lhResets.className).toContain('order-2');
    expect(lhResets.className).toContain('w-full');
    expect(lhResets.className).toContain('@[40rem]:order-1');
    expect(lhResets.className).toContain('@[40rem]:w-auto');
    expect(lhReset.dataset.variant).toBe('secondary');
    act(() => lhReset.click());
    expect(useAppStore.getState().terminalLineHeight).toBe(1.0);
    expect(host.querySelector('[data-testid="terminal-line-height-reset"]')).toBeNull();
    expect(document.activeElement).toBe(lhDec);

    // Select explicit fontWeight 600 -> narrow-safe reset wrapper + .focus-ring, resets cleanly to 'auto'
    act(() => fwBtn.click());
    expect(useAppStore.getState().terminalFontWeight).toBe(600);
    expect(fwBtn.getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem(TERMINAL_FONT_WEIGHT_STORAGE_KEY)).toBe('600');
    const fwResets = host.querySelector<HTMLElement>('[data-testid="terminal-font-weight-resets"]')!;
    const fwReset = host.querySelector<HTMLButtonElement>('[data-testid="terminal-font-weight-reset"]')!;
    expect(fwResets.className).toContain('order-2');
    expect(fwResets.className).toContain('w-full');
    expect(fwResets.className).toContain('@[40rem]:order-1');
    expect(fwResets.className).toContain('@[40rem]:w-auto');
    expect(fwReset.dataset.variant).toBe('secondary');
    act(() => fwReset.click());
    expect(useAppStore.getState().terminalFontWeight).toBe('auto');
    expect(host.querySelector('[data-testid="terminal-font-weight-reset"]')).toBeNull();
    expect(document.activeElement?.getAttribute('data-value')).toBe('auto');

    // Select minimumContrastRatio 7 -> narrow-safe reset wrapper + .focus-ring, resets cleanly to 1
    act(() => mcBtn.click());
    expect(useAppStore.getState().terminalMinContrast).toBe(7);
    expect(localStorage.getItem(TERMINAL_MIN_CONTRAST_STORAGE_KEY)).toBe('7');
    const mcResets = host.querySelector<HTMLElement>('[data-testid="terminal-min-contrast-resets"]')!;
    const mcReset = host.querySelector<HTMLButtonElement>('[data-testid="terminal-min-contrast-reset"]')!;
    expect(mcResets.className).toContain('order-2');
    expect(mcResets.className).toContain('w-full');
    expect(mcResets.className).toContain('@[40rem]:order-1');
    expect(mcResets.className).toContain('@[40rem]:w-auto');
    expect(mcReset.dataset.variant).toBe('secondary');
    act(() => mcReset.click());
    expect(useAppStore.getState().terminalMinContrast).toBe(1);
    expect(document.activeElement?.getAttribute('data-value')).toBe('1');
    expect(host.querySelector('[data-testid="terminal-min-contrast-reset"]')).toBeNull();
  });

  it('bundles Symbols Nerd Font Mono woff2 with public/licenses single-source license and wires fallback stacks across linux, darwin, and win32 without shadowing Latin or CJK', () => {
    const fontsDir = join(import.meta.dirname, '../src/assets/fonts');
    const woff2Path = join(fontsDir, 'SymbolsNerdFontMono-Regular.woff2');
    const legacyLicensePath = join(fontsDir, 'SYMBOLS-NERD-FONT-LICENSE.txt');
    const publicLicensePath = join(
      import.meta.dirname,
      '../public/licenses/SYMBOLS-NERD-FONT-LICENSE.txt',
    );
    const cssPath = join(fontsDir, 'symbols-nerd-font.css');
    const electronBuilderPath = join(import.meta.dirname, '../../../electron-builder.yml');
    expect(existsSync(woff2Path)).toBe(true);
    expect(statSync(woff2Path).size).toBeGreaterThan(100_000);
    expect(existsSync(legacyLicensePath)).toBe(false);
    expect(existsSync(publicLicensePath)).toBe(true);
    const license = readFileSync(publicLicensePath, 'utf8');
    expect(license).toMatch(/The MIT License/i);
    expect(license).toMatch(/SIL OPEN FONT LICENSE Version 1\.1/i);
    expect(license).not.toMatch(/[ \t]+$/m);

    const builderYaml = readFileSync(electronBuilderPath, 'utf8');
    expect(builderYaml).toMatch(
      /from:\s+packages\/renderer\/public\/licenses\r?\n\s+to:\s+licenses/,
    );

    const fontFaceCss = readFileSync(cssPath, 'utf8');
    expect(fontFaceCss).toContain("font-family: 'Symbols Nerd Font Mono'");
    expect(fontFaceCss).toContain('font-weight: 100 900');
    expect(fontFaceCss).toContain('SymbolsNerdFontMono-Regular.woff2');
    expect(fontFaceCss).toContain('public/licenses/SYMBOLS-NERD-FONT-LICENSE.txt');
    expect(fontFaceCss).toContain('U+E0A0-E0A3');
    expect(fontFaceCss).toContain('U+E0B0-E0D7');
    expect(fontFaceCss).not.toMatch(/U\+00[0-7]/i);

    const mainTsx = readFileSync(join(import.meta.dirname, '../src/main.tsx'), 'utf8');
    expect(mainTsx).toContain("./assets/fonts/symbols-nerd-font.css");

    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const termStack = buildTerminalFontFamilyCss('JetBrains Mono', platform);
      const codeStack = buildMonoCodeFontFamilyCss('JetBrains Mono', platform);
      expect(termStack).toContain("'Symbols Nerd Font Mono'");
      expect(codeStack).toContain("'Symbols Nerd Font Mono'");
      expect(termStack.indexOf("'JetBrains Mono'")).toBeLessThan(
        termStack.indexOf("'Symbols Nerd Font Mono'"),
      );
      expect(codeStack.indexOf("'JetBrains Mono'")).toBeLessThan(
        codeStack.indexOf("'Symbols Nerd Font Mono'"),
      );
      expect(termStack.indexOf("'Symbols Nerd Font Mono'")).toBeLessThan(
        termStack.indexOf("'Noto Sans Mono CJK SC'"),
      );
      expect(codeStack.indexOf("'Symbols Nerd Font Mono'")).toBeLessThan(
        codeStack.indexOf("'Noto Sans Mono CJK SC'"),
      );
    }
  });
});
