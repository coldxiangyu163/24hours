import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { showMessageBoxMock } = vi.hoisted(() => ({
  showMessageBoxMock: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
}));

vi.mock('electron', () => ({
  app: {
    name: '24hours',
    isPackaged: false,
    getPath: vi.fn(() => tmpdir()),
    getAppPath: vi.fn(() => process.cwd()),
    quit: vi.fn(),
  },
  screen: {
    getAllDisplays: vi.fn(() => [
      { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
    ]),
    getPrimaryDisplay: vi.fn(() => ({
      workArea: { x: 0, y: 0, width: 1920, height: 1080 },
    })),
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => null),
  },
  dialog: {
    showMessageBox: showMessageBoxMock,
  },
  Menu: {
    buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => ({ template })),
  },
  nativeImage: {
    createFromPath: vi.fn(() => ({
      isEmpty: () => false,
      resize: () => ({ isEmpty: () => false, setTemplateImage: vi.fn() }),
      setTemplateImage: vi.fn(),
    })),
    createFromBuffer: vi.fn(() => ({
      isEmpty: () => false,
      setTemplateImage: vi.fn(),
    })),
  },
  Tray: vi.fn(),
}));

import {
  DEFAULT_DESKTOP_CONFIG,
  loadDesktopConfig,
  saveDesktopConfig,
  type DesktopConfig,
} from '../src/main/config.js';
import {
  buildApplicationMenuTemplate,
  resolveDesktopShortcutAction,
  shouldUseNativeApplicationMenu,
  type DesktopShortcutInput,
} from '../src/main/menu.js';
import { resolveAppIconPath, shouldHideToTrayOnClose } from '../src/main/tray.js';

function collectMenuItems(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  const flat: MenuItemConstructorOptions[] = [];
  for (const item of items) {
    flat.push(item);
    if (Array.isArray(item.submenu)) {
      flat.push(...collectMenuItems(item.submenu));
    }
  }
  return flat;
}

describe('Electron desktop config security & tray preferences', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), '24hours-electron-test-'));
    showMessageBoxMock.mockClear();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('defaults minimizeToTrayOnClose to true when config is absent or omits the field', () => {
    const missingPath = join(tempDir, 'missing-config.json');
    const fresh = loadDesktopConfig(missingPath);
    expect(fresh.minimizeToTrayOnClose).toBe(true);
    expect(DEFAULT_DESKTOP_CONFIG.minimizeToTrayOnClose).toBe(true);

    // Legacy config without minimizeToTrayOnClose should also default to true
    const legacyPath = join(tempDir, 'legacy-config.json');
    writeFileSync(
      legacyPath,
      JSON.stringify({
        daemon: { mode: 'local', host: '127.0.0.1', port: 24042 },
        window: { width: 1280, height: 800, isMaximized: false },
      }),
      'utf8',
    );
    const loadedLegacy = loadDesktopConfig(legacyPath);
    expect(loadedLegacy.minimizeToTrayOnClose).toBe(true);
  });

  it('persists minimizeToTrayOnClose false and true accurately across save/load cycles', () => {
    const configPath = join(tempDir, 'desktop-config.json');

    const disabled: DesktopConfig = {
      ...structuredClone(DEFAULT_DESKTOP_CONFIG),
      minimizeToTrayOnClose: false,
    };
    saveDesktopConfig(disabled, configPath);
    expect(loadDesktopConfig(configPath).minimizeToTrayOnClose).toBe(false);

    const enabled: DesktopConfig = {
      ...structuredClone(DEFAULT_DESKTOP_CONFIG),
      minimizeToTrayOnClose: true,
    };
    saveDesktopConfig(enabled, configPath);
    expect(loadDesktopConfig(configPath).minimizeToTrayOnClose).toBe(true);
  });

  it('enforces POSIX 0o600 mode on desktop-config.json on create and tightens pre-existing files', () => {
    if (process.platform === 'win32') {
      return;
    }

    const configPath = join(tempDir, 'desktop-config.json');
    const config: DesktopConfig = {
      ...structuredClone(DEFAULT_DESKTOP_CONFIG),
      daemon: {
        mode: 'remote',
        url: 'http://10.0.0.5:24042',
        authToken: 'super-secret-token',
      },
    };

    // 1. Fresh write sets 0o600
    saveDesktopConfig(config, configPath);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);

    // 2. Pre-existing world-readable 0o644 file is tightened back to 0o600 on save
    chmodSync(configPath, 0o644);
    expect(statSync(configPath).mode & 0o777).toBe(0o644);

    saveDesktopConfig(config, configPath);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });
});

describe('shouldHideToTrayOnClose decision matrix', () => {
  it('hides to tray ONLY when minimizeToTrayOnClose=true, isQuitting=false, and hasTray=true', () => {
    const cases: Array<{
      input: { minimizeToTrayOnClose: boolean; isQuitting: boolean; hasTray: boolean };
      expected: boolean;
    }> = [
      { input: { minimizeToTrayOnClose: true, isQuitting: false, hasTray: true }, expected: true },
      { input: { minimizeToTrayOnClose: false, isQuitting: false, hasTray: true }, expected: false },
      { input: { minimizeToTrayOnClose: true, isQuitting: true, hasTray: true }, expected: false },
      { input: { minimizeToTrayOnClose: true, isQuitting: false, hasTray: false }, expected: false },
      { input: { minimizeToTrayOnClose: false, isQuitting: true, hasTray: true }, expected: false },
      { input: { minimizeToTrayOnClose: false, isQuitting: false, hasTray: false }, expected: false },
      { input: { minimizeToTrayOnClose: true, isQuitting: true, hasTray: false }, expected: false },
      { input: { minimizeToTrayOnClose: false, isQuitting: true, hasTray: false }, expected: false },
    ];

    for (const c of cases) {
      expect(shouldHideToTrayOnClose(c.input)).toBe(c.expected);
    }
  });
});

describe('Electron app icon & application menu template', () => {
  const fakeWindow = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    show: vi.fn(),
    restore: vi.fn(),
    focus: vi.fn(),
    webContents: { send: vi.fn() },
  };
  const callbacks = {
    ensureMainWindow: () => fakeWindow as never,
  };

  it('resolves root build/icon.png asset on disk', () => {
    const iconPath = resolveAppIconPath();
    expect(iconPath).toBeDefined();
    expect(iconPath!.endsWith(join('build', 'icon.png'))).toBe(true);
  });

  it('uses native application menu ONLY on macOS and removes it on Linux & Windows', () => {
    expect(shouldUseNativeApplicationMenu('darwin')).toBe(true);
    expect(shouldUseNativeApplicationMenu('linux')).toBe(false);
    expect(shouldUseNativeApplicationMenu('win32')).toBe(false);
  });

  it('resolves conflict-free desktop shortcuts on Linux/Windows while never intercepting terminal/editor/macOS keys', () => {
    const keyEvent = (
      overrides: Partial<DesktopShortcutInput> & { key: string },
    ): DesktopShortcutInput => ({
      type: 'keyDown',
      control: false,
      meta: false,
      alt: false,
      shift: false,
      ...overrides,
    });

    for (const platform of ['linux', 'win32'] as const) {
      // Positive desktop-only shortcuts
      expect(resolveDesktopShortcutAction(keyEvent({ key: 'q', control: true }), platform)).toBe(
        'quit',
      );
      expect(resolveDesktopShortcutAction(keyEvent({ key: 'Q', control: true }), platform)).toBe(
        'quit',
      );
      expect(resolveDesktopShortcutAction(keyEvent({ key: ',', control: true }), platform)).toBe(
        'settings',
      );
      expect(resolveDesktopShortcutAction(keyEvent({ key: 'F11' }), platform)).toBe(
        'toggle-fullscreen',
      );
      expect(resolveDesktopShortcutAction(keyEvent({ key: 'F12' }), platform)).toBe(
        'toggle-devtools',
      );
      expect(
        resolveDesktopShortcutAction(
          keyEvent({ key: 'I', control: true, shift: true }),
          platform,
        ),
      ).toBe('toggle-devtools');
      expect(
        resolveDesktopShortcutAction(
          keyEvent({ key: 'i', control: true, shift: true }),
          platform,
        ),
      ).toBe('toggle-devtools');

      // Non-interception safety: terminal, editor, renderer & keyUp events MUST return null
      const mustPassThrough: DesktopShortcutInput[] = [
        keyEvent({ key: 'c', control: true }),
        keyEvent({ key: 'z', control: true }),
        keyEvent({ key: 'a', control: true }),
        keyEvent({ key: 'r', control: true }),
        keyEvent({ key: 'f', control: true }),
        keyEvent({ key: '=', control: true }),
        keyEvent({ key: '+', control: true }),
        keyEvent({ key: '-', control: true }),
        keyEvent({ key: '0', control: true }),
        keyEvent({ key: 'C', control: true, shift: true }),
        keyEvent({ key: 'V', control: true, shift: true }),
        keyEvent({ key: '1', control: true }),
        keyEvent({ key: '2', control: true }),
        keyEvent({ key: '3', control: true }),
        keyEvent({ key: '4', control: true }),
        keyEvent({ key: 'k', control: true }),
        keyEvent({ key: 'Alt', alt: true }),
        keyEvent({ key: 'b', alt: true }),
        keyEvent({ key: 'f', alt: true }),
        keyEvent({ type: 'keyUp', key: 'q', control: true }),
        keyEvent({ type: 'keyUp', key: 'F11' }),
        keyEvent({ type: 'keyUp', key: 'F12' }),
        keyEvent({ type: 'keyUp', key: ',', control: true }),
      ];

      for (const evt of mustPassThrough) {
        expect(resolveDesktopShortcutAction(evt, platform)).toBeNull();
      }
    }

    // macOS always delegates to native OS menu
    expect(resolveDesktopShortcutAction(keyEvent({ key: 'q', control: true }), 'darwin')).toBeNull();
    expect(resolveDesktopShortcutAction(keyEvent({ key: ',', control: true }), 'darwin')).toBeNull();
    expect(resolveDesktopShortcutAction(keyEvent({ key: 'F11' }), 'darwin')).toBeNull();
    expect(resolveDesktopShortcutAction(keyEvent({ key: 'F12' }), 'darwin')).toBeNull();
    expect(
      resolveDesktopShortcutAction(keyEvent({ key: 'I', control: true, shift: true }), 'darwin'),
    ).toBeNull();
  });

  it('keeps macOS menu template free of 404 URLs, zoom/reload hijacking, and preserves Edit roles & Help dialog', () => {
    const macTemplate = buildApplicationMenuTemplate(callbacks, 'darwin');
    const allItems = collectMenuItems(macTemplate);

    for (const item of allItems) {
      const label = item.label ?? '';
      const clickSrc = typeof item.click === 'function' ? item.click.toString() : '';
      expect(label).not.toMatch(/24hours\.dev|https?:\/\//i);
      expect(clickSrc).not.toMatch(/openExternal|https?:\/\/|24hours\.dev|github\.com\/24hours-dev/i);
    }

    // macOS Edit roles remain intact for Cmd+C/V/X/A/Z
    const macEdit = macTemplate.find((m) => m.label === 'Edit');
    const macEditItems = Array.isArray(macEdit?.submenu) ? macEdit.submenu : [];
    for (const role of [
      'undo',
      'redo',
      'cut',
      'copy',
      'paste',
      'pasteAndMatchStyle',
      'delete',
      'selectAll',
    ]) {
      expect(macEditItems.some((item) => item.role === role)).toBe(true);
    }

    // View submenu removes reload & zoom roles so TerminalView font zoom / Cmd+R aren't hijacked
    const macView = macTemplate.find((m) => m.label === 'View');
    const macViewItems = Array.isArray(macView?.submenu) ? macView.submenu : [];
    const viewRoles = macViewItems.map((i) => i.role).filter(Boolean);
    expect(viewRoles).toEqual(['forceReload', 'toggleDevTools', 'togglefullscreen']);
    expect(viewRoles).not.toContain('reload');
    expect(viewRoles).not.toContain('resetZoom');
    expect(viewRoles).not.toContain('zoomIn');
    expect(viewRoles).not.toContain('zoomOut');

    // Help -> About & Keyboard Shortcuts still opens the local dialog cleanly
    const helpMenu = macTemplate.find((m) => m.role === 'help');
    expect(helpMenu).toBeDefined();
    const helpItems = Array.isArray(helpMenu?.submenu) ? helpMenu.submenu : [];
    const aboutItem = helpItems.find((i) => i.label === 'About & Keyboard Shortcuts');
    expect(aboutItem).toBeDefined();
    expect(typeof aboutItem?.click).toBe('function');

    showMessageBoxMock.mockClear();
    (aboutItem!.click as () => void)();
    expect(showMessageBoxMock).toHaveBeenCalledTimes(1);
  });
});
