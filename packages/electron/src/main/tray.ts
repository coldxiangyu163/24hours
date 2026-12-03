import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { app, BrowserWindow, Menu, nativeImage, Tray, type MenuItemConstructorOptions } from 'electron';
import { APP_NAME } from '@24hours/shared';
import type { DesktopLocale, NavigateView } from '../shared/ipc.js';
import { isHeadlessSession } from './headless.js';

export function normalizeDesktopLocale(raw?: string | null): DesktopLocale {
  if (typeof raw !== 'string') return 'en';
  const normalized = raw.trim().toLowerCase().replace(/_/g, '-');
  if (normalized.startsWith('zh')) {
    return 'zh-CN';
  }
  return 'en';
}

export interface TrayStrings {
  tooltip: string;
  showApp: string;
  hideWindow: string;
  livePanes: string;
  kanbanBoard: string;
  patrols: string;
  settings: string;
  quitApp: string;
}

export function getTrayStrings(locale: DesktopLocale): TrayStrings {
  if (locale === 'zh-CN') {
    return {
      tooltip: `${APP_NAME} — 多 Agent 常驻工作台`,
      showApp: `显示 ${APP_NAME}`,
      hideWindow: '隐藏窗口',
      livePanes: '实时终端',
      kanbanBoard: '任务看板',
      patrols: '24h 巡检',
      settings: '设置与环境',
      quitApp: `退出 ${APP_NAME}`,
    };
  }

  return {
    tooltip: `${APP_NAME} — Multi-Agent Workbench`,
    showApp: `Show ${APP_NAME}`,
    hideWindow: 'Hide Window',
    livePanes: 'Live Panes',
    kanbanBoard: 'Kanban Board',
    patrols: '24h Patrols',
    settings: 'Settings',
    quitApp: `Quit ${APP_NAME}`,
  };
}

export interface CloseBehaviorContext {
  minimizeToTrayOnClose: boolean;
  isQuitting: boolean;
  hasTray: boolean;
}

export const TRAY_SUSPEND_GRACE_MS = 30_000;

export interface TraySuspendContext {
  minimizeToTrayOnClose: boolean;
  suspendWindowInTray: boolean;
  isQuitting: boolean;
  hasTray: boolean;
  isWindowVisible: boolean;
  isDevToolsOpened: boolean;
}

export interface WindowAllClosedContext {
  platform: NodeJS.Platform;
  isQuitting: boolean;
  hasTray: boolean;
  isWindowSuspendedInTray: boolean;
  isRecoveringWindow?: boolean;
}

/**
 * Pure decision helper determining whether closing the main window should hide it
 * to the system tray (keeping the embedded daemon & agent panes alive 24/7) instead
 * of closing/quitting.
 */
export function shouldHideToTrayOnClose(ctx: CloseBehaviorContext): boolean {
  if (ctx.isQuitting) return false;
  if (!ctx.minimizeToTrayOnClose) return false;
  if (!ctx.hasTray) return false;
  return true;
}

/**
 * Pure decision helper determining whether a hidden main window should be destroyed
 * after the tray grace period to reclaim Chromium Renderer + GPU memory (~250+ MB)
 * while keeping the daemon, agent panes, patrols, and background alert watcher alive.
 */
export function shouldSuspendWindowInTray(ctx: TraySuspendContext): boolean {
  if (ctx.isQuitting) return false;
  if (!ctx.minimizeToTrayOnClose) return false;
  if (!ctx.suspendWindowInTray) return false;
  if (!ctx.hasTray) return false;
  if (ctx.isWindowVisible) return false;
  if (ctx.isDevToolsOpened) return false;
  return true;
}

/**
 * Pure decision helper for Electron's `window-all-closed` event so destroying the
 * hidden main window in low-memory tray mode never terminates the desktop app.
 */
export function shouldQuitOnAllWindowsClosed(ctx: WindowAllClosedContext): boolean {
  if (ctx.platform === 'darwin') return false;
  if (!ctx.isQuitting && ctx.isRecoveringWindow) return false;
  if (!ctx.isQuitting && ctx.hasTray && ctx.isWindowSuspendedInTray) return false;
  return true;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * 16x16 Night Watch fallback bitmap on a light gray-white rounded squircle:
 * '.' = transparent rounded corner, 'L' = light gray-white (#f6f6f7), '#' = near-black (#0f0f0f).
 */
const FALLBACK_TRAY_ICON_BITMAP = [
  '..LLLLLLLLLLLL..',
  '.LLLLLLLLLLLLLL.',
  'LLLLLLLLLLLLLLLL',
  'LL#LLLLLLLLLL#LL',
  'LL###LLLLLL###LL',
  'LL############LL',
  'LLL##########LLL',
  'LL##LLL#######LL',
  'LL##L#L#######LL',
  'LL##LLL##LLL##LL',
  'LLL#LLL#######LL',
  'LLL####LL####LLL',
  'LLLL########LLLL',
  'LLLLLL####LLLLLL',
  '.LLLLLLLLLLLLLL.',
  '..LLLLLLLLLLLL..',
] as const;

/**
 * Encodes the self-contained 16x16 RGBA PNG fallback icon in Night Watch
 * silhouette branding with transparent rounded corners.
 */
export function createFallbackTrayIconPngBuffer(): Buffer {
  const size = 16;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const row = FALLBACK_TRAY_ICON_BITMAP[y]!;
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter type 0
    for (let x = 0; x < size; x += 1) {
      const px = rowStart + 1 + x * 4;
      const cell = row[x];
      if (cell === '.') {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
      } else if (cell === 'L') {
        raw[px] = 246;
        raw[px + 1] = 246;
        raw[px + 2] = 247;
        raw[px + 3] = 255;
      } else {
        raw[px] = 15;
        raw[px + 1] = 15;
        raw[px + 2] = 15;
        raw[px + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Builds a crisp, self-contained 16x16 RGBA PNG fallback icon so system tray / window
 * icons never fail due to missing external asset paths across Linux, macOS, and Windows.
 */
export function createFallbackTrayIconImage(): Electron.NativeImage {
  const img = nativeImage.createFromBuffer(createFallbackTrayIconPngBuffer());
  if (process.platform === 'darwin') {
    img.setTemplateImage(false);
  }
  return img;
}

/**
 * Resolves the repository/packaged `build/icon.png` asset if present on disk.
 */
export function resolveAppIconPath(mainDir?: string): string | undefined {
  const candidates: string[] = [];
  if (app?.isPackaged) {
    if (process.resourcesPath) {
      candidates.push(join(process.resourcesPath, 'build', 'icon.png'));
      candidates.push(join(process.resourcesPath, 'icon.png'));
    }
    if (typeof app.getAppPath === 'function') {
      candidates.push(join(app.getAppPath(), 'build', 'icon.png'));
    }
  }
  if (mainDir) {
    candidates.push(resolve(mainDir, '../../../../build/icon.png'));
    candidates.push(resolve(mainDir, '../../../build/icon.png'));
  }
  if (typeof app?.getAppPath === 'function') {
    candidates.push(resolve(app.getAppPath(), 'build', 'icon.png'));
  }
  candidates.push(resolve(process.cwd(), 'build', 'icon.png'));

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Loads `build/icon.png` when available, falling back gracefully to the embedded PNG.
 */
export function loadAppIconImage(mainDir?: string): Electron.NativeImage {
  const iconPath = resolveAppIconPath(mainDir);
  if (iconPath) {
    try {
      const img = nativeImage.createFromPath(iconPath);
      if (!img.isEmpty()) {
        return img;
      }
    } catch {
      // Fall back to embedded PNG below
    }
  }
  return createFallbackTrayIconImage();
}

export function createTrayIconImage(mainDir?: string): Electron.NativeImage {
  const appIcon = loadAppIconImage(mainDir);
  if (!appIcon.isEmpty()) {
    try {
      const resized = appIcon.resize({ width: 16, height: 16, quality: 'best' });
      if (!resized.isEmpty()) {
        if (process.platform === 'darwin') {
          resized.setTemplateImage(false);
        }
        return resized;
      }
    } catch {
      // Fall back to full image or embedded PNG
    }
    if (process.platform === 'darwin') {
      appIcon.setTemplateImage(false);
    }
    return appIcon;
  }
  return createFallbackTrayIconImage();
}

export interface ApplyMacDockIconOptions {
  platform?: NodeJS.Platform;
  headless?: boolean;
  dock?: { setIcon?: (image: Electron.NativeImage) => void } | null;
}

/**
 * Applies the 24hours app icon to the macOS Dock so both unpackaged dev launches
 * and packaged bundles consistently display the Night Watch brand icon.
 */
export function applyMacDockIcon(
  mainDir?: string,
  options?: ApplyMacDockIconOptions,
): boolean {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') return false;

  const headless = options?.headless ?? isHeadlessSession({ commandLine: app?.commandLine });
  if (headless) return false;

  const dock = options?.dock !== undefined ? options.dock : app?.dock;
  if (!dock || typeof dock.setIcon !== 'function') return false;

  try {
    const icon = loadAppIconImage(mainDir);
    if (icon.isEmpty()) return false;
    dock.setIcon(icon);
    return true;
  } catch {
    return false;
  }
}

export interface TrayCallbacks {
  mainDir?: string;
  locale?: DesktopLocale;
  getMainWindow: () => BrowserWindow | null;
  ensureMainWindow: () => BrowserWindow;
  onNavigate: (view: NavigateView) => void;
  onQuit?: () => void;
}

export interface AppTrayHandle {
  tray: Tray;
  getLocale: () => DesktopLocale;
  setLocale: (locale: DesktopLocale) => void;
  isDestroyed: () => boolean;
  destroy: () => void;
}

export function buildTrayMenuTemplate(
  callbacks: TrayCallbacks,
  locale: DesktopLocale = 'en',
): MenuItemConstructorOptions[] {
  const strings = getTrayStrings(locale);

  const showWindow = () => {
    const win = callbacks.ensureMainWindow();
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
  };

  const hideWindow = () => {
    const win = callbacks.getMainWindow();
    if (win && !win.isDestroyed()) {
      win.hide();
    }
  };

  const showAndNavigate = (view: NavigateView) => {
    showWindow();
    callbacks.onNavigate(view);
  };

  return [
    { label: strings.showApp, click: showWindow },
    { label: strings.hideWindow, click: hideWindow },
    { type: 'separator' },
    { label: strings.livePanes, click: () => showAndNavigate('panes') },
    { label: strings.kanbanBoard, click: () => showAndNavigate('board') },
    { label: strings.patrols, click: () => showAndNavigate('patrols') },
    { label: strings.settings, click: () => showAndNavigate('settings') },
    { type: 'separator' },
    {
      label: strings.quitApp,
      click: () => {
        if (callbacks.onQuit) {
          callbacks.onQuit();
        } else {
          app.quit();
        }
      },
    },
  ];
}

export function refreshTrayMenu(
  tray: Tray,
  callbacks: TrayCallbacks,
  locale: DesktopLocale,
): void {
  if (tray.isDestroyed()) return;
  const strings = getTrayStrings(locale);
  tray.setToolTip(strings.tooltip);
  const contextMenu = Menu.buildFromTemplate(buildTrayMenuTemplate(callbacks, locale));
  tray.setContextMenu(contextMenu);
}

/**
 * Creates an optional system tray with quick show/hide/navigate/quit actions.
 * Falls back silently (returns null) in headless sessions or unsupported desktop environments.
 */
export function createAppTray(callbacks: TrayCallbacks): AppTrayHandle | null {
  if (isHeadlessSession({ commandLine: app.commandLine })) return null;

  try {
    const icon = createTrayIconImage(callbacks.mainDir);
    if (icon.isEmpty()) return null;

    const tray = new Tray(icon);
    let currentLocale: DesktopLocale = callbacks.locale ?? 'en';

    const toggleWindow = () => {
      const win = callbacks.getMainWindow();
      const isCrashed = Boolean(
        win && typeof win.webContents?.isCrashed === 'function' && win.webContents.isCrashed(),
      );
      if (win && !win.isDestroyed() && !isCrashed) {
        if (win.isVisible() && !win.isMinimized()) {
          win.hide();
        } else {
          win.show();
          win.restore();
          win.focus();
        }
      } else {
        const nextWin = callbacks.ensureMainWindow();
        if (!nextWin.isVisible()) nextWin.show();
        if (nextWin.isMinimized()) nextWin.restore();
        nextWin.focus();
      }
    };

    refreshTrayMenu(tray, callbacks, currentLocale);
    tray.on('click', toggleWindow);

    return {
      tray,
      getLocale: () => currentLocale,
      setLocale: (nextLocale: DesktopLocale) => {
        currentLocale = nextLocale;
        refreshTrayMenu(tray, callbacks, currentLocale);
      },
      isDestroyed: () => tray.isDestroyed(),
      destroy: () => {
        if (!tray.isDestroyed()) {
          tray.destroy();
        }
      },
    };
  } catch {
    return null;
  }
}
