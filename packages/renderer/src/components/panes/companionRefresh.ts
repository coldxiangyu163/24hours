import type { WsServerEvent } from '@24hours/shared';

export const COMPANION_AUTO_REFRESH_THROTTLE_MS = 1_500;
export const COMPANION_AUTO_REFRESH_COALESCE_MS = 250;

/**
 * Matches daemon WebSocket events that can change the workspace's working tree
 * or Git commit history so companion drawers stay fresh without polling.
 */
export function isCompanionRefreshEvent(
  event: WsServerEvent,
  workspaceId: string,
): boolean {
  if (!workspaceId) return false;
  switch (event.type) {
    case 'pty:status':
    case 'handoff:created':
    case 'board:updated':
      return event.workspaceId === workspaceId;
    default:
      return false;
  }
}
