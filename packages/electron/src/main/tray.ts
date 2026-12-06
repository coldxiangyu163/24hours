import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve, win32 as win32Path } from 'node:path';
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
import { presentWindow } from './windowState.js';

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

const WIN32_TRAY_ICON_FILENAMES: Partial<Readonly<Record<TrayIconTone, string>>> = {
  light: 'tray-icon-light.ico',
  dark: 'tray-icon-dark.ico',
};

const TRAY_ICON_TONE_RGB: Readonly<Record<TrayIconTone, readonly [number, number, number]>> = {
  template: [0, 0, 0],
  light: [243, 243, 244],
  dark: [15, 15, 15],
};

export const WINDOWS_WM_SETTINGCHANGE = 0x001a;
export const WINDOWS_SETTINGCHANGE_DEBOUNCE_MS = 120;
export const WINDOWS_NO_WINDOW_POLL_INTERVAL_MS = 10_000;
export const WINDOWS_REG_QUERY_TIMEOUT_MS = 2_000;

const WINDOWS_PERSONALIZE_REG_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';
const WINDOWS_SYSTEM_USES_LIGHT_THEME_VALUE = 'SystemUsesLightTheme';
const WINDOWS_SYSTEM_USES_LIGHT_THEME_RE =
  /\bSystemUsesLightTheme\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)\b/i;

export type ExecFileTextRunner = (
  file: string,
  args: readonly string[],
  options: { windowsHide: boolean; timeout: number; maxBuffer: number },
) => Promise<{ stdout: string }>;

function defaultExecFileText(
  file: string,
  args: readonly string[],
  options: { windowsHide: boolean; timeout: number; maxBuffer: number },
): Promise<{ stdout: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(file, [...args], { ...options, encoding: 'utf8' }, (error, stdout) => {
      if (error) {
        rejectPromise(error);
        return;
      }
      resolvePromise({ stdout: typeof stdout === 'string' ? stdout : String(stdout ?? '') });
    });
  });
}

/**
 * Resolves `%SystemRoot%\System32\reg.exe` when available, falling back to `reg.exe` on PATH.
 */
export function resolveWindowsRegExePath(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || env.WINDIR?.trim();
  return systemRoot ? win32Path.join(systemRoot, 'System32', 'reg.exe') : 'reg.exe';
}

/**
 * Parses `reg.exe query` stdout for `SystemUsesLightTheme` (`REG_DWORD`):
 * - `0x0` -> `false` (dark Windows taskbar -> use `'light'` tray silhouette)
 * - `0x1` -> `true` (light Windows taskbar -> use `'dark'` tray silhouette)
 * - missing / unparseable -> `null` (caller falls back to Electron `nativeTheme`)
 */
export function parseWindowsSystemUsesLightTheme(stdout: string): boolean | null {
  const match = WINDOWS_SYSTEM_USES_LIGHT_THEME_RE.exec(stdout);
  if (!match) return null;
  const raw = match[1]!;
  const parsed = raw.toLowerCase().startsWith('0x')
    ? Number.parseInt(raw.slice(2), 16)
    : Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return null;
  if (parsed === 0) return false;
  if (parsed === 1) return true;
  return null;
}

/**
 * Queries the real Windows taskbar dark/light state via `SystemUsesLightTheme` in HKCU Personalize.
 * Returns `true` when the Windows taskbar is dark (`0x0`), `false` when light (`0x1`),
 * or `null` when unavailable/failed so callers can fall back to `nativeTheme`.
 */
export async function queryWindowsSystemTaskbarIsDark(options?: {
  env?: NodeJS.ProcessEnv;
  execFileText?: ExecFileTextRunner;
  timeoutMs?: number;
}): Promise<boolean | null> {
  const runner = options?.execFileText ?? defaultExecFileText;
  const regPath = resolveWindowsRegExePath(options?.env);
  const args = ['query', WINDOWS_PERSONALIZE_REG_KEY, '/v', WINDOWS_SYSTEM_USES_LIGHT_THEME_VALUE];
  const execOptions = {
    windowsHide: true,
    timeout: options?.timeoutMs ?? WINDOWS_REG_QUERY_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
  };

  const runOnce = async (executable: string): Promise<boolean | null> => {
    const { stdout } = await runner(executable, args, execOptions);
    const usesLight = parseWindowsSystemUsesLightTheme(stdout);
    return usesLight === null ? null : !usesLight;
  };

  try {
    return await runOnce(regPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (regPath !== 'reg.exe' && code === 'ENOENT') {
      try {
        return await runOnce('reg.exe');
      } catch {
        return null;
      }
    }
    return null;
  }
}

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
  if (platform === 'darwin' && resolvedTone === 'template') {
    img.setTemplateImage(true);
  }
  return img;
}

function resolveBuildAssetPath(
  filenames: string | readonly string[],
  mainDir?: string,
): string | undefined {
  const names = typeof filenames === 'string' ? [filenames] : filenames;
  const candidateDirs: string[] = [];
  if (app?.isPackaged) {
    if (process.resourcesPath) {
      candidateDirs.push(join(process.resourcesPath, 'build'));
      candidateDirs.push(process.resourcesPath);
    }
    if (typeof app.getAppPath === 'function') {
      candidateDirs.push(join(app.getAppPath(), 'build'));
    }
  }
  if (mainDir) {
    candidateDirs.push(resolve(mainDir, '../../../../build'));
    candidateDirs.push(resolve(mainDir, '../../../build'));
  }
  if (typeof app?.getAppPath === 'function') {
    candidateDirs.push(resolve(app.getAppPath(), 'build'));
  }
  candidateDirs.push(resolve(process.cwd(), 'build'));

  for (const dir of candidateDirs) {
    if (!dir) continue;
    for (const filename of names) {
      const candidate = join(dir, filename);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/**
 * Resolves the repository/packaged app icon asset if present on disk:
 * - Windows (`win32`): prefers full-bleed multi-resolution `build/icon-win.ico` (falling back to `build/icon.png`)
 * - macOS / Linux: resolves `build/icon.png`
 */
export function resolveAppIconPath(
  mainDir?: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return resolveBuildAssetPath(
    platform === 'win32' ? ['icon-win.ico', 'icon.png'] : 'icon.png',
    mainDir,
  );
}

/**
 * Resolves the repository/packaged borderless tray icon for the given tone and platform:
 * - Windows (`win32`): prefers multi-DPI `tray-icon-light.ico` / `tray-icon-dark.ico` (falling back to `.png`)
 * - macOS (`darwin`): `tray-icon-Template.png` (auto-loads `@2x`)
 * - Linux: `tray-icon-light.png` / `tray-icon-dark.png`
 */
export function resolveTrayIconPath(
  tone: TrayIconTone,
  mainDir?: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const pngFilename = TRAY_ICON_FILENAMES[tone];
  const winFilename = platform === 'win32' ? WIN32_TRAY_ICON_FILENAMES[tone] : undefined;
  return resolveBuildAssetPath(winFilename ? [winFilename, pngFilename] : pngFilename, mainDir);
}

/**
 * Loads the platform-appropriate app icon when available, falling back gracefully to the embedded PNG.
 */
export function loadAppIconImage(
  mainDir?: string,
  platform: NodeJS.Platform = process.platform,
): Electron.NativeImage {
  const iconPath = resolveAppIconPath(mainDir, platform);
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

export function createTrayIconImageForTone(
  tone: TrayIconTone,
  mainDir?: string,
  platform: NodeJS.Platform = process.platform,
): Electron.NativeImage {
  const iconPath = resolveTrayIconPath(tone, mainDir, platform);
  if (iconPath) {
    try {
      const img = nativeImage.createFromPath(iconPath);
      if (!img.isEmpty()) {
        if (platform === 'darwin' && tone === 'template') {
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

/**
 * Loads the borderless system status bar / tray silhouette tailored to the host OS:
 * - macOS (`darwin`): 18x18 / @2x 36x36 monochrome template PNG (`setTemplateImage(true)`)
 * - Windows (`win32`): multi-DPI 16/20/24/32/48px `.ico` light (`#f3f3f4`) or dark (`#0f0f0f`) silhouette (fallback `.png`)
 * - Linux: native 32x32 light (`#f3f3f4`) or dark (`#0f0f0f`) PNG silhouette without downsampling
 */
export function createTrayIconImage(
  mainDir?: string,
  options?: TrayIconOptions,
): Electron.NativeImage {
  const platform = options?.platform ?? process.platform;
  const tone = resolveTrayIconTone({ platform, theme: options?.theme });
  return createTrayIconImageForTone(tone, mainDir, platform);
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
    const icon = loadAppIconImage(mainDir, platform);
    if (icon.isEmpty()) return false;
    dock.setIcon(icon);
    return true;
  } catch {
    return false;
  }
}

export interface TrayBindableWindow {
  isDestroyed(): boolean;
  hookWindowMessage?: (
    message: number,
    callback: (wParam: Buffer, lParam: Buffer) => void,
  ) => void;
  unhookWindowMessage?: (message: number) => void;
  isWindowMessageHooked?: (message: number) => boolean;
  once?: (event: 'closed', listener: () => void) => unknown;
  on?: (event: 'closed', listener: () => void) => unknown;
  off?: (event: 'closed', listener: () => void) => unknown;
  removeListener?: (event: 'closed', listener: () => void) => unknown;
}

export interface TrayCallbacks {
  mainDir?: string;
  locale?: DesktopLocale;
  platform?: NodeJS.Platform;
  theme?: TrayNativeThemeLike;
  queryWindowsTaskbarIsDark?: () => Promise<boolean | null>;
  windowsSettingChangeDebounceMs?: number;
  windowsNoWindowPollIntervalMs?: number;
  getMainWindow: () => BrowserWindow | null;
  ensureMainWindow: () => BrowserWindow;
  showMainWindow?: () => BrowserWindow;
  hideMainWindow?: () => void;
  onNavigate: (view: NavigateView) => void;
  onQuit?: () => void;
}

export interface AppTrayHandle {
  tray: Tray;
  getLocale: () => DesktopLocale;
  setLocale: (locale: DesktopLocale) => void;
  bindWindow: (win: TrayBindableWindow | null) => void;
  isDestroyed: () => boolean;
  destroy: () => void;
}

export function buildTrayMenuTemplate(
  callbacks: TrayCallbacks,
  locale: DesktopLocale = 'en',
): MenuItemConstructorOptions[] {
  const strings = getTrayStrings(locale);

  const showWindow = () => {
    if (callbacks.showMainWindow) {
      callbacks.showMainWindow();
      return;
    }
    const win = callbacks.ensureMainWindow();
    presentWindow(win);
  };

  const hideWindow = () => {
    if (callbacks.hideMainWindow) {
      callbacks.hideMainWindow();
      return;
    }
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
): Menu | null {
  if (tray.isDestroyed()) return null;
  const strings = getTrayStrings(locale);
  tray.setToolTip(strings.tooltip);
  const contextMenu = Menu.buildFromTemplate(buildTrayMenuTemplate(callbacks, locale));
  tray.setContextMenu(contextMenu);
  return contextMenu;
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
    const icon = createTrayIconImageForTone(currentTone, callbacks.mainDir, platform);
    if (icon.isEmpty()) return null;

    const tray = new Tray(icon);
    let currentLocale: DesktopLocale = callbacks.locale ?? 'en';
    let destroyed = false;

    const applyTone = (nextTone: TrayIconTone) => {
      if (destroyed || tray.isDestroyed()) return;
      if (nextTone === currentTone) return;
      currentTone = nextTone;
      const nextIcon = createTrayIconImageForTone(nextTone, callbacks.mainDir, platform);
      if (!nextIcon.isEmpty() && typeof tray.setImage === 'function') {
        tray.setImage(nextIcon);
      }
    };

    // Windows 10/11 taskbar sync: Chromium ignores `SystemUsesLightTheme` and Electron
    // leaves it uninitialized on cold start. Keep all Windows-specific polling/hooks strictly
    // isolated to `win32` so macOS and Linux incur zero extra overhead.
    const isWin32 = platform === 'win32';
    const queryWinTaskbar =
      callbacks.queryWindowsTaskbarIsDark ?? (() => queryWindowsSystemTaskbarIsDark());
    const debounceMs = callbacks.windowsSettingChangeDebounceMs ?? WINDOWS_SETTINGCHANGE_DEBOUNCE_MS;
    const pollIntervalMs =
      callbacks.windowsNoWindowPollIntervalMs ?? WINDOWS_NO_WINDOW_POLL_INTERVAL_MS;

    let winQueryInFlight = false;
    let winQueryPendingRerun = false;
    let winQueryEpoch = 0;
    let settingChangeTimer: ReturnType<typeof setTimeout> | null = null;
    let noWindowPollTimer: ReturnType<typeof setInterval> | null = null;
    let boundWindow: TrayBindableWindow | null = null;
    let boundWindowHooked = false;
    let boundWindowClosedListener: (() => void) | null = null;

    const clearSettingChangeTimer = () => {
      if (settingChangeTimer === null) return;
      clearTimeout(settingChangeTimer);
      settingChangeTimer = null;
    };

    const stopWindowsNoWindowPoll = () => {
      if (noWindowPollTimer === null) return;
      clearInterval(noWindowPollTimer);
      noWindowPollTimer = null;
    };

    const runWindowsTaskbarSync = async () => {
      if (!isWin32 || destroyed || tray.isDestroyed()) return;
      if (winQueryInFlight) {
        winQueryPendingRerun = true;
        return;
      }
      winQueryInFlight = true;
      winQueryPendingRerun = false;
      const epoch = ++winQueryEpoch;

      try {
        const taskbarIsDark = await queryWinTaskbar();
        if (destroyed || tray.isDestroyed() || epoch !== winQueryEpoch) return;
        const nextTone: TrayIconTone =
          typeof taskbarIsDark === 'boolean'
            ? taskbarIsDark
              ? 'light'
              : 'dark'
            : resolveTrayIconTone({ platform, theme });
        applyTone(nextTone);
      } catch {
        if (!destroyed && !tray.isDestroyed() && epoch === winQueryEpoch) {
          applyTone(resolveTrayIconTone({ platform, theme }));
        }
      } finally {
        winQueryInFlight = false;
        if (winQueryPendingRerun && !destroyed && !tray.isDestroyed()) {
          winQueryPendingRerun = false;
          void runWindowsTaskbarSync();
        }
      }
    };

    const scheduleWindowsTaskbarSync = () => {
      if (!isWin32 || destroyed || tray.isDestroyed()) return;
      clearSettingChangeTimer();
      settingChangeTimer = setTimeout(() => {
        settingChangeTimer = null;
        void runWindowsTaskbarSync();
      }, debounceMs);
      settingChangeTimer.unref?.();
    };

    const startWindowsNoWindowPoll = () => {
      if (!isWin32 || destroyed || tray.isDestroyed()) return;
      if (boundWindowHooked || noWindowPollTimer !== null) return;
      noWindowPollTimer = setInterval(() => {
        if (destroyed || tray.isDestroyed()) {
          stopWindowsNoWindowPoll();
          return;
        }
        void runWindowsTaskbarSync();
      }, pollIntervalMs);
      noWindowPollTimer.unref?.();
    };

    const unbindCurrentWindow = (resumeFallbackPoll: boolean) => {
      if (!isWin32) return;
      const prevWin = boundWindow;
      const prevClosed = boundWindowClosedListener;
      const wasHooked = boundWindowHooked;
      boundWindow = null;
      boundWindowClosedListener = null;
      boundWindowHooked = false;

      if (prevWin) {
        if (prevClosed) {
          try {
            if (typeof prevWin.off === 'function') {
              prevWin.off('closed', prevClosed);
            } else if (typeof prevWin.removeListener === 'function') {
              prevWin.removeListener('closed', prevClosed);
            }
          } catch {
            // Ignore cleanup errors on closing window
          }
        }
        if (wasHooked && !prevWin.isDestroyed() && typeof prevWin.unhookWindowMessage === 'function') {
          try {
            if (
              typeof prevWin.isWindowMessageHooked !== 'function' ||
              prevWin.isWindowMessageHooked(WINDOWS_WM_SETTINGCHANGE)
            ) {
              prevWin.unhookWindowMessage(WINDOWS_WM_SETTINGCHANGE);
            }
          } catch {
            // Ignore platform unhook errors
          }
        }
      }

      if (resumeFallbackPoll && !destroyed && !tray.isDestroyed()) {
        startWindowsNoWindowPoll();
      }
    };

    const bindWindow = (win: TrayBindableWindow | null) => {
      if (!isWin32 || destroyed || tray.isDestroyed()) return;
      if (!win || win.isDestroyed()) {
        unbindCurrentWindow(true);
        return;
      }
      if (win === boundWindow) return;

      unbindCurrentWindow(false);

      if (typeof win.hookWindowMessage !== 'function') {
        startWindowsNoWindowPoll();
        return;
      }

      try {
        win.hookWindowMessage(WINDOWS_WM_SETTINGCHANGE, () => {
          scheduleWindowsTaskbarSync();
        });
        boundWindow = win;
        boundWindowHooked = true;
        stopWindowsNoWindowPoll();

        const onClosed = () => {
          if (boundWindow === win) {
            unbindCurrentWindow(true);
          }
        };
        boundWindowClosedListener = onClosed;
        if (typeof win.once === 'function') {
          win.once('closed', onClosed);
        } else if (typeof win.on === 'function') {
          win.on('closed', onClosed);
        }
        // Catch up any taskbar theme switch that occurred while no window was bound
        // before the next fallback poll tick (prior WM_SETTINGCHANGE is not replayed).
        void runWindowsTaskbarSync();
      } catch {
        boundWindow = null;
        boundWindowHooked = false;
        boundWindowClosedListener = null;
        startWindowsNoWindowPoll();
      }
    };

    const toggleWindow = () => {
      if (isWin32) {
        void runWindowsTaskbarSync();
      }
      const win = callbacks.getMainWindow();
      const alive = Boolean(win && !win.isDestroyed());
      const wcAlive = Boolean(
        alive &&
          win &&
          win.webContents &&
          (typeof win.webContents.isDestroyed !== 'function' || !win.webContents.isDestroyed()),
      );
      const isCrashed = Boolean(
        wcAlive &&
          win &&
          typeof win.webContents.isCrashed === 'function' &&
          win.webContents.isCrashed(),
      );
      if (alive && win && !isCrashed && win.isVisible() && !win.isMinimized()) {
        if (callbacks.hideMainWindow) {
          callbacks.hideMainWindow();
        } else {
          win.hide();
        }
        return;
      }

      if (callbacks.showMainWindow) {
        callbacks.showMainWindow();
      } else {
        const nextWin =
          win && !win.isDestroyed() && !isCrashed ? win : callbacks.ensureMainWindow();
        presentWindow(nextWin);
      }
    };

    let currentContextMenu: Menu | null = null;
    const handleMenuWillShow = () => {
      if (destroyed || tray.isDestroyed()) return;
      void runWindowsTaskbarSync();
    };

    const detachContextMenuListener = () => {
      if (!isWin32 || !currentContextMenu) return;
      const prevMenu = currentContextMenu;
      currentContextMenu = null;
      try {
        if (typeof prevMenu.off === 'function') {
          prevMenu.off('menu-will-show', handleMenuWillShow);
        } else if (typeof prevMenu.removeListener === 'function') {
          prevMenu.removeListener('menu-will-show', handleMenuWillShow);
        }
      } catch {
        // Ignore menu cleanup errors
      }
    };

    const applyTrayMenu = (locale: DesktopLocale) => {
      detachContextMenuListener();
      const nextMenu = refreshTrayMenu(tray, callbacks, locale);
      if (isWin32 && nextMenu && typeof nextMenu.on === 'function') {
        nextMenu.on('menu-will-show', handleMenuWillShow);
        currentContextMenu = nextMenu;
      }
    };

    applyTrayMenu(currentLocale);
    tray.on('click', toggleWindow);

    const handleThemeUpdated = () => {
      if (destroyed || tray.isDestroyed()) return;
      if (isWin32) {
        scheduleWindowsTaskbarSync();
        return;
      }
      applyTone(resolveTrayIconTone({ platform, theme }));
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

    if (isWin32) {
      const initialWin = callbacks.getMainWindow();
      if (initialWin && !initialWin.isDestroyed()) {
        bindWindow(initialWin);
      } else {
        startWindowsNoWindowPoll();
      }
      // Async cold-start correction for Electron's uninitialized SystemUsesLightTheme cache.
      if (!winQueryInFlight) {
        void runWindowsTaskbarSync();
      }
    }

    return {
      tray,
      getLocale: () => currentLocale,
      setLocale: (nextLocale: DesktopLocale) => {
        currentLocale = nextLocale;
        applyTrayMenu(currentLocale);
      },
      bindWindow,
      isDestroyed: () => tray.isDestroyed(),
      destroy: () => {
        destroyed = true;
        winQueryEpoch += 1;
        winQueryPendingRerun = false;
        clearSettingChangeTimer();
        stopWindowsNoWindowPoll();
        unbindCurrentWindow(false);
        detachContextMenuListener();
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
