import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import {
  app,
  BrowserWindow,
  Menu,
  nativeImage,
  nativeTheme,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron';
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

export type TrayIconTone = 'template' | 'light' | 'dark';

export interface TrayNativeThemeLike {
  shouldUseDarkColors?: boolean;
  shouldUseDarkColorsForSystemIntegratedUI?: boolean;
  on?: (event: 'updated', listener: () => void) => unknown;
  off?: (event: 'updated', listener: () => void) => unknown;
  removeListener?: (event: 'updated', listener: () => void) => unknown;
}

export interface TrayIconOptions {
  platform?: NodeJS.Platform;
  theme?: TrayNativeThemeLike;
}

const TRAY_ICON_FILENAMES: Readonly<Record<TrayIconTone, string>> = {
  template: 'tray-icon-Template.png',
  light: 'tray-icon-light.png',
  dark: 'tray-icon-dark.png',
};

const TRAY_ICON_TONE_RGB: Readonly<Record<TrayIconTone, readonly [number, number, number]>> = {
  template: [0, 0, 0],
  light: [243, 243, 244],
  dark: [15, 15, 15],
};

/**
 * Resolves the appropriate borderless tray silhouette tone for the host OS status bar:
 * - macOS (`darwin`): `'template'` (monochrome template image auto-inverted by AppKit)
 * - Windows (`win32`): inspects `shouldUseDarkColorsForSystemIntegratedUI` first (falling back
 *   to `shouldUseDarkColors`) so syncing `nativeTheme.themeSource` to the App theme never
 *   pollutes the OS taskbar icon contrast
 * - Linux (`linux`) & others: inspects `shouldUseDarkColors`
 */
export function resolveTrayIconTone(options?: TrayIconOptions): TrayIconTone {
  const platform = options?.platform ?? process.platform;
  if (platform === 'darwin') {
    return 'template';
  }

  const theme = options?.theme ?? nativeTheme;
  const isDarkSystemBar =
    platform === 'win32' && typeof theme?.shouldUseDarkColorsForSystemIntegratedUI === 'boolean'
      ? theme.shouldUseDarkColorsForSystemIntegratedUI
      : typeof theme?.shouldUseDarkColors === 'boolean'
        ? theme.shouldUseDarkColors
        : true;

  return isDarkSystemBar ? 'light' : 'dark';
}

/**
 * 16x16 borderless Night Watch fallback bitmap on a fully transparent canvas:
 * '.' = transparent (outer margins, left eye sclera, right wink bar, beak),
 * '#' = monochrome owl silhouette & solid left pupil.
 */
const FALLBACK_TRAY_ICON_BITMAP = [
  '................',
  '................',
  '................',
  '..#..........#..',
  '..###......###..',
  '..############..',
  '...##########...',
  '..##...#######..',
  '..##.#.#######..',
  '..##...##...##..',
  '...#...#######..',
  '...####..####...',
  '....########....',
  '......####......',
  '................',
  '................',
] as const;

/**
 * Encodes the self-contained 16x16 RGBA PNG fallback icon as a borderless
 * Night Watch silhouette colored for `'template'` (`#000000`), `'light'` (`#f3f3f4`),
 * or `'dark'` (`#0f0f0f`) on a transparent background.
 */
export function createFallbackTrayIconPngBuffer(tone: TrayIconTone = 'dark'): Buffer {
  const size = 16;
  const [r, g, b] = TRAY_ICON_TONE_RGB[tone];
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
      } else {
        raw[px] = r;
        raw[px + 1] = g;
        raw[px + 2] = b;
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
 * Builds a crisp, self-contained 16x16 borderless RGBA PNG fallback icon so system tray / window
 * icons never fail due to missing external asset paths across Linux, macOS, and Windows.
 */
export function createFallbackTrayIconImage(
  tone?: TrayIconTone,
  platform: NodeJS.Platform = process.platform,
): Electron.NativeImage {
  const resolvedTone = tone ?? resolveTrayIconTone({ platform });
  const img = nativeImage.createFromBuffer(createFallbackTrayIconPngBuffer(resolvedTone));
  if (platform === 'darwin') {
    img.setTemplateImage(true);
  }
  return img;
}

function resolveBuildAssetPath(filename: string, mainDir?: string): string | undefined {
  const candidates: string[] = [];
  if (app?.isPackaged) {
    if (process.resourcesPath) {
      candidates.push(join(process.resourcesPath, 'build', filename));
      candidates.push(join(process.resourcesPath, filename));
    }
    if (typeof app.getAppPath === 'function') {
      candidates.push(join(app.getAppPath(), 'build', filename));
    }
  }
  if (mainDir) {
    candidates.push(resolve(mainDir, '../../../../build', filename));
    candidates.push(resolve(mainDir, '../../../build', filename));
  }
  if (typeof app?.getAppPath === 'function') {
    candidates.push(resolve(app.getAppPath(), 'build', filename));
  }
  candidates.push(resolve(process.cwd(), 'build', filename));

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Resolves the repository/packaged `build/icon.png` asset if present on disk.
 */
export function resolveAppIconPath(mainDir?: string): string | undefined {
  return resolveBuildAssetPath('icon.png', mainDir);
}

/**
 * Resolves the repository/packaged borderless tray icon PNG for the given tone.
 */
export function resolveTrayIconPath(tone: TrayIconTone, mainDir?: string): string | undefined {
  return resolveBuildAssetPath(TRAY_ICON_FILENAMES[tone], mainDir);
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
  return createFallbackTrayIconImage('dark');
}

/**
 * Loads the borderless system status bar / tray silhouette PNG tailored to the host OS:
 * - macOS (`darwin`): 18x18 / @2x 36x36 monochrome template image (`setTemplateImage(true)`)
 * - Windows / Linux: native 32x32 light (`#f3f3f4`) or dark (`#0f0f0f`) silhouette without downsampling
 */
export function createTrayIconImage(
  mainDir?: string,
  options?: TrayIconOptions,
): Electron.NativeImage {
  const platform = options?.platform ?? process.platform;
  const tone = resolveTrayIconTone({ platform, theme: options?.theme });
  const iconPath = resolveTrayIconPath(tone, mainDir);
  if (iconPath) {
    try {
      const img = nativeImage.createFromPath(iconPath);
      if (!img.isEmpty()) {
        if (platform === 'darwin') {
          img.setTemplateImage(true);
        }
        return img;
      }
    } catch {
      // Fall back to borderless embedded PNG below
    }
  }
  return createFallbackTrayIconImage(tone, platform);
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
  platform?: NodeJS.Platform;
  theme?: TrayNativeThemeLike;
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
    const platform = callbacks.platform ?? process.platform;
    const theme = callbacks.theme ?? nativeTheme;
    let currentTone = resolveTrayIconTone({ platform, theme });
    const icon = createTrayIconImage(callbacks.mainDir, { platform, theme });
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

    const handleThemeUpdated = () => {
      if (tray.isDestroyed()) return;
      const nextTone = resolveTrayIconTone({ platform, theme });
      if (nextTone === currentTone) return;
      currentTone = nextTone;
      const nextIcon = createTrayIconImage(callbacks.mainDir, { platform, theme });
      if (!nextIcon.isEmpty() && typeof tray.setImage === 'function') {
        tray.setImage(nextIcon);
      }
    };

    const subscribedToTheme = platform !== 'darwin' && typeof theme?.on === 'function';
    if (subscribedToTheme) {
      theme.on!('updated', handleThemeUpdated);
    }

    let unsubscribed = false;
    const unsubscribeTheme = () => {
      if (!subscribedToTheme || unsubscribed) return;
      unsubscribed = true;
      if (typeof theme?.off === 'function') {
        theme.off('updated', handleThemeUpdated);
      } else if (typeof theme?.removeListener === 'function') {
        theme.removeListener('updated', handleThemeUpdated);
      }
    };

    return {
      tray,
      getLocale: () => currentLocale,
      setLocale: (nextLocale: DesktopLocale) => {
        currentLocale = nextLocale;
        refreshTrayMenu(tray, callbacks, currentLocale);
      },
      isDestroyed: () => tray.isDestroyed(),
      destroy: () => {
        unsubscribeTheme();
        if (!tray.isDestroyed()) {
          tray.destroy();
        }
      },
    };
  } catch {
    return null;
  }
}
