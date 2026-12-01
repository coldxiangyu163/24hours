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

export function isMacElectronDesktop(
  bridge: Pick<TwentyFourHoursBridge, 'isElectron' | 'platform'> | undefined =
    typeof window !== 'undefined' ? window.twentyFourHours : undefined,
): boolean {
  return Boolean(bridge?.isElectron && bridge.platform === 'darwin');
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
