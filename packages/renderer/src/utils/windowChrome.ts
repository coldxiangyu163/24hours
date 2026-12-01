import type { TwentyFourHoursBridge } from '../vite-env';

/**
 * Physical CSS pixels reserved on the left for macOS hiddenInset traffic lights
 * (`trafficLightPosition: { x: 14, y: 13 }`, 3×12px buttons ending at x=66px + 10px margin).
 */
export const MAC_TRAFFIC_LIGHT_SAFE_INSET_PX = 76;

/**
 * Target horizontal start offset for TopBar content when the narrow collapsed rail
 * sits underneath the traffic lights (x=66px + 12px clearance).
 */
export const MAC_COLLAPSED_TOPBAR_CLEARANCE_PX = 78;

/**
 * Minimum physical CSS pixels reserved on the right for Windows native titleBarOverlay
 * caption controls (Minimize / Maximize / Close: 3×46px = 138px at 100% scaling).
 * Combined with `env(titlebar-area-width)` in CSS to adapt dynamically on higher/custom scaling.
 */
export const WINDOWS_TITLE_BAR_OVERLAY_INSET_PX = 138;

export interface MacTitleBarLayout {
  /** Running inside macOS Electron desktop. */
  isMacDesktop: boolean;
  /** Top bar blank space acts as a native macOS window drag region. */
  enableWindowDrag: boolean;
  /** macOS traffic lights are embedded inside the 40px top bar (non-fullscreen). */
  hasTrafficLightInset: boolean;
  /** Expanded SidebarRail reserves 76px on the left of its 40px header. */
  sidebarExpandedInset: boolean;
  /** Collapsed narrow SidebarRail keeps its top 40px cell clear for traffic lights. */
  sidebarCollapsedSpacer: boolean;
  /** TopBar adds left padding so content clears the rightmost traffic light when rail is collapsed. */
  topBarCollapsedInset: boolean;
}

export interface WindowTitleBarLayout extends MacTitleBarLayout {
  /** Running inside Windows Electron desktop. */
  isWindowsDesktop: boolean;
  /** Windows native titleBarOverlay controls occupy the top-right corner (non-fullscreen). */
  hasWindowsOverlayInset: boolean;
  /** TopBar reserves right-side clearance for Windows native caption controls (— / □ / ×). */
  topBarWindowsOverlayInset: boolean;
  /** Top bar blank space acts as a native desktop window drag region (macOS or Windows non-fullscreen). */
  enableTopBarWindowDrag: boolean;
  /** Sidebar 40px header blank space acts as a native desktop window drag region (macOS or Windows non-fullscreen desktop). */
  enableSidebarWindowDrag: boolean;
}

export function isMacElectronDesktop(
  bridge: Pick<TwentyFourHoursBridge, 'isElectron' | 'platform'> | undefined =
    typeof window !== 'undefined' ? window.twentyFourHours : undefined,
): boolean {
  return Boolean(bridge?.isElectron && bridge.platform === 'darwin');
}

export function isWindowsElectronDesktop(
  bridge: Pick<TwentyFourHoursBridge, 'isElectron' | 'platform'> | undefined =
    typeof window !== 'undefined' ? window.twentyFourHours : undefined,
): boolean {
  return Boolean(bridge?.isElectron && bridge.platform === 'win32');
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
}): WindowTitleBarLayout {
  const mac = resolveMacTitleBarLayout(options);
  const isWindowsDesktop = isWindowsElectronDesktop(options.bridge);
  const hasWindowsOverlayInset = isWindowsDesktop && !options.isFullScreen;
  return {
    ...mac,
    isWindowsDesktop,
    hasWindowsOverlayInset,
    topBarWindowsOverlayInset: hasWindowsOverlayInset,
    enableTopBarWindowDrag: mac.enableWindowDrag || hasWindowsOverlayInset,
    enableSidebarWindowDrag: mac.enableWindowDrag || (hasWindowsOverlayInset && !options.mobileOpen),
  };
}
