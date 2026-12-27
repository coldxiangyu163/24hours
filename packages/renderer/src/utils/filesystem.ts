import type { DaemonHealth } from '@24hours/shared';
import type { DaemonBridgeInfo } from '../vite-env';
import type { RendererPlatform } from './platform';

export interface FilesystemContext {
  /** Whether an Electron desktop bridge (`window.twentyFourHours`) is available (false in Web browser mode). */
  hasElectronBridge: boolean;
  /** Target daemon base URL (e.g. `http://127.0.0.1:24042` or `http://100.64.0.1:24042`). */
  daemonUrl: string;
  /** Optional Electron `DaemonBridgeInfo` from `getDaemonInfo()` / `setDaemonTarget()`. */
  daemonInfo?: Pick<DaemonBridgeInfo, 'mode' | 'embedded'> | null;
  /** Optional `/api/health` snapshot from the connected daemon. */
  health?: Pick<DaemonHealth, 'platform'> | null;
  /** Local renderer OS platform (`win32` | `darwin` | `linux`). */
  rendererPlatform: RendererPlatform;
}

/**
 * Returns true if `rawUrl` targets a local loopback interface (`127.x.x.x`, `localhost`, `::1`).
 */
export function isLoopbackDaemonUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1') return true;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  } catch {
    return false;
  }
}

export function sharesLocalFilesystem(ctx: FilesystemContext): boolean {
  if (!ctx.hasElectronBridge || ctx.daemonInfo?.mode === 'remote') return false;
  if (ctx.daemonInfo?.embedded === true) return true;
  return isLoopbackDaemonUrl(ctx.daemonUrl) && ctx.health?.platform === ctx.rendererPlatform;
}
