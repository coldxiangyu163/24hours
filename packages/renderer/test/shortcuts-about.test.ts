import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_NAME, APP_VERSION } from '@24hours/shared';
import { resolveGlobalAppShortcut } from '../src/App';
import {
  buildSystemPaletteItems,
  CommandPalette,
  scoreMatch,
} from '../src/components/layout/CommandPalette';
import {
  buildShortcutSections,
  handleShortcutsModalKeyDown,
  ShortcutsAboutModal,
} from '../src/components/layout/ShortcutsAboutModal';
import { DaemonConnectionSection } from '../src/components/settings/DaemonConnectionSection';
import { useAppStore } from '../src/store/appStore';

describe('In-app Keyboard Shortcuts & About modal, CommandPalette entry & Ctrl+, shortcut', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    useAppStore.setState({
      activeView: 'panes',
      shortcutsModalOpen: false,
      activeWorkspace: null,
      workspaces: [],
      panes: [],
      theme: 'dark',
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

  it('CommandPalette exposes Keyboard Shortcuts & About under System and opens ShortcutsAboutModal', () => {
    const items = buildSystemPaletteItems({
      theme: 'dark',
      onRefreshWorkspace: vi.fn(),
      onToggleTheme: vi.fn(),
      onOpenShortcutsAbout: () => useAppStore.getState().setShortcutsModalOpen(true),
    });

    const shortcutsItem = items.find((i) => i.id === 'action-shortcuts-about');
    expect(shortcutsItem).toBeDefined();
    expect(shortcutsItem?.category).toBe('System');
    expect(shortcutsItem?.title).toBe('Keyboard Shortcuts & About');
    expect(shortcutsItem?.subtitle).toBe('Hotkeys, terminal bindings & version');

    // Matches fuzzy/keyword queries for help, shortcuts, about, version
    for (const q of ['help', 'shortcuts', 'about', 'version', 'hotkeys']) {
      expect(scoreMatch(q, shortcutsItem!)).toBeGreaterThan(0);
    }

    // Rendered palette includes the command button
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
  });

  it('ShortcutsAboutModal renders version, platform-adapted shortcuts, Electron runtime info, and closes on Esc', () => {
    // Closed state renders empty markup
    expect(renderToStaticMarkup(createElement(ShortcutsAboutModal))).toBe('');

    // Open in Electron Linux environment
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
    expect(html).toContain(`${APP_NAME}`);
    expect(html).toContain(`v${APP_VERSION}`);
    expect(html).toContain('Electron Desktop · Electron 45.4.1 · Chrome 136.0.0 · Node 24.21.0');
    expect(html).toContain('Ctrl+K');
    expect(html).toContain('Ctrl+,');
    expect(html).toContain('Ctrl+Shift+C');
    expect(html).toContain('F11');
    expect(html).toContain('F12');
    expect(html).toContain('Ctrl+Shift+I');
    expect(html).toContain('system tray');

    // Web client hides Desktop Window section and shows Web Client subtitle
    Object.defineProperty(globalThis, 'window', {
      value: {},
      configurable: true,
      writable: true,
    });
    const webHtml = renderToStaticMarkup(createElement(ShortcutsAboutModal, { open: true }));
    expect(webHtml).toContain('Web Client');
    expect(webHtml).not.toContain('Desktop Window');

    // macOS vs Web shortcut grouping helper
    const macSections = buildShortcutSections({ isMac: true, isElectron: true });
    expect(macSections.map((s) => s.id)).toEqual(['navigation', 'terminal', 'desktop']);
    expect(macSections[0].rows.find((r) => r.label === 'Runtimes & Config')?.keys).toEqual([
      '⌘4',
      '⌘,',
    ]);
    expect(macSections[1].rows.find((r) => r.label === 'Copy / Paste')?.keys).toEqual(['⌘C', '⌘V']);
    expect(macSections[2].rows.find((r) => r.label === 'Toggle Fullscreen')?.keys).toEqual(['⌃⌘F']);
    expect(macSections[2].rows.find((r) => r.label === 'Toggle DevTools')?.keys).toEqual(['⌥⌘I']);

    const webSections = buildShortcutSections({ isMac: false, isElectron: false });
    expect(webSections.map((s) => s.id)).toEqual(['navigation', 'terminal']);

    // Esc closes the modal cleanly and prevents default
    const preventDefault = vi.fn();
    const handled = handleShortcutsModalKeyDown({ key: 'Escape', preventDefault }, () =>
      useAppStore.getState().setShortcutsModalOpen(false),
    );
    expect(handled).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().shortcutsModalOpen).toBe(false);

    // Non-Escape key does not close
    useAppStore.getState().setShortcutsModalOpen(true);
    expect(
      handleShortcutsModalKeyDown({ key: 'Enter', preventDefault: vi.fn() }, () =>
        useAppStore.getState().setShortcutsModalOpen(false),
      ),
    ).toBe(false);
    expect(useAppStore.getState().shortcutsModalOpen).toBe(true);
  });

  it('DaemonConnectionSection renders version & Keyboard Shortcuts entry button', () => {
    Object.defineProperty(globalThis, 'window', {
      value: {},
      configurable: true,
      writable: true,
    });
    const html = renderToStaticMarkup(createElement(DaemonConnectionSection));
    expect(html).toContain(`${APP_NAME} v${APP_VERSION}`);
    expect(html).toContain('data-testid="open-shortcuts-button"');
    expect(html).toContain('Keyboard Shortcuts');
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
    ).toBe('panes');

    // Never intercepts terminal keys or Alt/Shift combos
    for (const evt of [
      { key: 'c', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      { key: 'r', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      { key: ',', ctrlKey: true, metaKey: false, altKey: true, shiftKey: false },
      { key: ',', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true },
    ]) {
      expect(resolveGlobalAppShortcut(evt)).toBeNull();
    }
  });
});
