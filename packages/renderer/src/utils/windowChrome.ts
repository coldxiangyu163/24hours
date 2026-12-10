import type { TwentyFourHoursBridge } from '../vite-env';

/**
 * Physical CSS pixels reserved on the left for macOS hiddenInset traffic lights
 * (`trafficLightPosition: { x: 12, y: 14 }`, 3×12px buttons ending at x=64px + 14px breathing room).
 */
export const MAC_TRAFFIC_LIGHT_SAFE_INSET_PX = 78;

/**
 * Target horizontal start offset for TopBar content when the narrow collapsed rail
 * sits underneath the traffic lights (x=64px + 14px clearance).
 */
export const MAC_COLLAPSED_TOPBAR_CLEARANCE_PX = 78;

/**
 * Fallback physical CSS pixels reserved on the right for Windows native titleBarOverlay
 * caption controls in LTR when `env(titlebar-area-width)` is not populated (3×46px = 138px).
 */
export const WINDOWS_TITLE_BAR_OVERLAY_INSET_PX = 138;

/**
 * Physical CSS pixel height of the Windows native `titleBarOverlay` strip.
 */
export const WINDOWS_TITLE_BAR_OVERLAY_HEIGHT_PX = 40;

export interface WindowControlsOverlayLike {
  visible?: boolean;
  getTitlebarAreaRect?: () => { x: number; y: number; width: number; height: number };
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface MacTitleBarLayout {
  /** Running inside macOS Electron desktop. */
  isMacDesktop: boolean;
  /** Top bar blank space acts as a native macOS window drag region. */
  enableWindowDrag: boolean;
  /** macOS traffic lights are embedded inside the 40px desktop titlebar strip (non-fullscreen). */
  hasTrafficLightInset: boolean;
  /** Expanded SidebarRail reserves 78px on the left of its single-row 40px header. */
  sidebarExpandedInset: boolean;
  /** Collapsed narrow SidebarRail keeps its top 40px cell clear for traffic lights. */
  sidebarCollapsedSpacer: boolean;
  /** TopBar adds left padding so content clears the rightmost traffic light when rail is collapsed. */
  topBarCollapsedInset: boolean;
}

export interface WindowTitleBarLayout extends MacTitleBarLayout {
  /** Running inside Windows Electron desktop. */
  isWindowsDesktop: boolean;
  /** Windows native titleBarOverlay controls occupy the top strip (non-fullscreen). */
  hasWindowsOverlayInset: boolean;
  /** TopBar applies Windows titleBarOverlay left/right safe insets and exact 40px height lock. */
  topBarWindowsOverlayInset: boolean;
  /** Expanded SidebarRail header applies env(titlebar-area-x) left clearance (16px in LTR, overlay width + 16px in RTL). */
  sidebarWindowsExpandedInset: boolean;
  /** Expanded SidebarRail relocates brand button below the 40px strip when Windows overlay sits on the left (RTL). */
  sidebarWindowsRtlExpandedSpacer: boolean;
  /** Collapsed SidebarRail relocates brand button below the 40px strip when Windows overlay sits on the left (RTL). */
  sidebarWindowsCollapsedSpacer: boolean;
  /** Top bar blank space acts as a native desktop window drag region (macOS or Windows non-fullscreen). */
  enableTopBarWindowDrag: boolean;
  /** Sidebar 40px header blank space acts as a native desktop window drag region (macOS or Windows non-fullscreen desktop). */
  enableSidebarWindowDrag: boolean;
  /** Fixed top-aligned drawers (e.g. TaskDetailDrawer) start below the 40px Windows native overlay. */
  drawerWindowsOverlayOffset: boolean;
}

export function isMacElectronDesktop(
  bridge: Pick<TwentyFourHoursBridge, 'isElectron' | 'platform'> | undefined =
    typeof window !== 'undefined' ? window.twentyFourHours : undefined,
): boolean {
  return Boolean(bridge?.isElectron && bridge.platform === 'darwin');
}

/** 盖满窗口的大浮层（设置）左右至少留的距离：macOS 要避开左上角的红绿灯，其余平台 24px。 */
export const OVERLAY_INLINE_INSET_PX = 24;
export function resolveOverlayInlineInsetPx(
  bridge: Pick<TwentyFourHoursBridge, 'isElectron' | 'platform'> | undefined =
    typeof window !== 'undefined' ? window.twentyFourHours : undefined,
): number {
  return isMacElectronDesktop(bridge) ? MAC_TRAFFIC_LIGHT_SAFE_INSET_PX : OVERLAY_INLINE_INSET_PX;
}

export function isWindowsElectronDesktop(
  bridge: Pick<TwentyFourHoursBridge, 'isElectron' | 'platform'> | undefined =
    typeof window !== 'undefined' ? window.twentyFourHours : undefined,
): boolean {
  return Boolean(bridge?.isElectron && bridge.platform === 'win32');
}

export function getWindowControlsOverlay(): WindowControlsOverlayLike | undefined {
  if (typeof navigator === 'undefined') return undefined;
  return (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike })
    .windowControlsOverlay;
}

export function hasWindowsLeftOverlay(
  overlay: WindowControlsOverlayLike | undefined = getWindowControlsOverlay(),
): boolean {
  if (!overlay || typeof overlay.getTitlebarAreaRect !== 'function') {
    return false;
  }
  try {
    const rect = overlay.getTitlebarAreaRect();
    return Boolean(rect && typeof rect.x === 'number' && rect.x > 0);
  } catch {
    return false;
  }
}

export function resolveMacTitleBarLayout(options: {
  bridge?: Pick<TwentyFourHoursBridge, 'isElectron' | 'platform'>;
  isFullScreen: boolean;
  railCollapsed: boolean;
  mobileOpen?: boolean;
}): MacTitleBarLayout {
  const isMacDesktop = isMacElectronDesktop(options.bridge);
  const hasTrafficLightInset = isMacDesktop && !options.isFullScreen;
  const effectiveCollapsed = options.railCollapsed && !options.mobileOpen;
  return {
    isMacDesktop,
    enableWindowDrag: hasTrafficLightInset,
    hasTrafficLightInset,
    sidebarExpandedInset: hasTrafficLightInset && !effectiveCollapsed,
    sidebarCollapsedSpacer: hasTrafficLightInset && effectiveCollapsed,
    topBarCollapsedInset: hasTrafficLightInset && options.railCollapsed,
  };
}

export function resolveWindowTitleBarLayout(options: {
  bridge?: Pick<TwentyFourHoursBridge, 'isElectron' | 'platform'>;
  isFullScreen: boolean;
  railCollapsed: boolean;
  mobileOpen?: boolean;
  windowsLeftOverlay?: boolean;
}): WindowTitleBarLayout {
  const mac = resolveMacTitleBarLayout(options);
  const isWindowsDesktop = isWindowsElectronDesktop(options.bridge);
  const hasWindowsOverlayInset = isWindowsDesktop && !options.isFullScreen;
  const effectiveCollapsed = options.railCollapsed && !options.mobileOpen;
  const leftOverlay =
    hasWindowsOverlayInset &&
    (options.windowsLeftOverlay !== undefined
      ? options.windowsLeftOverlay
      : hasWindowsLeftOverlay());

  return {
    ...mac,
    isWindowsDesktop,
    hasWindowsOverlayInset,
    topBarWindowsOverlayInset: hasWindowsOverlayInset,
    sidebarWindowsExpandedInset: hasWindowsOverlayInset && !effectiveCollapsed,
    sidebarWindowsRtlExpandedSpacer: hasWindowsOverlayInset && !effectiveCollapsed && leftOverlay,
    sidebarWindowsCollapsedSpacer: hasWindowsOverlayInset && effectiveCollapsed && leftOverlay,
    enableTopBarWindowDrag: mac.enableWindowDrag || hasWindowsOverlayInset,
    enableSidebarWindowDrag: mac.enableWindowDrag || (hasWindowsOverlayInset && !options.mobileOpen),
    drawerWindowsOverlayOffset: hasWindowsOverlayInset,
  };
}
