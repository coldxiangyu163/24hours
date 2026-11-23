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
import { buildApplicationMenuTemplate } from '../src/main/menu.js';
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

  it('contains zero placeholder 404 external URLs and opens local About & Keyboard Shortcuts dialog', () => {
    for (const platform of ['linux', 'win32', 'darwin'] as const) {
      const template = buildApplicationMenuTemplate(callbacks, platform);
      const allItems = collectMenuItems(template);

      for (const item of allItems) {
        const label = item.label ?? '';
        const clickSrc = typeof item.click === 'function' ? item.click.toString() : '';
        expect(label).not.toMatch(/24hours\.dev|https?:\/\//i);
        expect(clickSrc).not.toMatch(/openExternal|https?:\/\/|24hours\.dev|github\.com\/24hours-dev/i);
      }

      const helpMenu = template.find((m) => m.role === 'help');
      expect(helpMenu).toBeDefined();
      const helpItems = Array.isArray(helpMenu?.submenu) ? helpMenu.submenu : [];
      const aboutItem = helpItems.find((i) => i.label === 'About & Keyboard Shortcuts');
      expect(aboutItem).toBeDefined();
      expect(typeof aboutItem?.click).toBe('function');

      showMessageBoxMock.mockClear();
      (aboutItem!.click as () => void)();
      expect(showMessageBoxMock).toHaveBeenCalledTimes(1);
    }
  });

  it('preserves Linux & Windows Ctrl+C terminal safety in Edit menu while keeping macOS roles', () => {
    for (const platform of ['linux', 'win32'] as const) {
      const template = buildApplicationMenuTemplate(callbacks, platform);
      const editMenu = template.find((m) => m.label === 'Edit');
      expect(editMenu).toBeDefined();
      const editItems = Array.isArray(editMenu?.submenu) ? editMenu.submenu : [];
      const actionItems = editItems.filter((item) => item.type !== 'separator');
      expect(actionItems.length).toBeGreaterThanOrEqual(5);

      for (const item of actionItems) {
        expect(item.role).toBeUndefined();
        expect(item.accelerator).toBeUndefined();
        expect(typeof item.click).toBe('function');
      }
    }

    const macTemplate = buildApplicationMenuTemplate(callbacks, 'darwin');
    const macEdit = macTemplate.find((m) => m.label === 'Edit');
    const macItems = Array.isArray(macEdit?.submenu) ? macEdit.submenu : [];
    expect(macItems.some((item) => item.role === 'copy')).toBe(true);
    expect(macItems.some((item) => item.role === 'paste')).toBe(true);
  });
});
