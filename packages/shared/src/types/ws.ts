import type {
  Alert,
  HandoffEvent,
  PaneRuntimeState,
  PatrolConfig,
  PatrolRun,
  PatrolStats24h,
  Task,
  WorkspaceConfig,
} from './domain.js';

/**
 * WebSocket protocol between the local 24hours daemon and clients (Electron renderer, web browser, CLI).
 *
 * Core event names:
 * - Client -> Server: `pty:input`, `pty:resize`, `pty:visibility`, `pty:subscribe`, `pty:unsubscribe`, `workspace:subscribe`, `client:display`, `ping`
 * - Server -> Client: `pty:data`, `pty:status`, `board:updated`, `workspace:updated`, `handoff:created`, `patrol:run`, `patrol:updated`, `alert:created`, `alert:updated`, `pong`, `error`
 */

export interface WsPtyInputMessage {
  type: 'pty:input';
  paneId: string;
  data: string;
  binary?: boolean;
  /** Defaults to true for interactive UI keystrokes; activates the human-typing shield. */
  fromHuman?: boolean;
}

export interface WsPtyResizeMessage {
  type: 'pty:resize';
  paneId: string;
  cols: number;
  rows: number;
  /** Defaults to true; false records a background viewport without driving the PTY size unless `prefit: true`. */
  active?: boolean;
  /** Defaults to false; true indicates explicit human intent to claim PTY dimension ownership. */
  claim?: boolean;
  /**
   * Defaults to false; true indicates a settled offscreen pre-fit for a hidden tab or warm
   * background workspace. Always paired with `active: false` and never claims ownership.
   */
  prefit?: boolean;
}

export interface WsPtyVisibilityMessage {
  type: 'pty:visibility';
  paneId: string;
  active: boolean;
  cols?: number;
  rows?: number;
  /** Defaults to false; true claims PTY dimension ownership alongside active cols/rows. */
  claim?: boolean;
}

export interface WsPtySubscribeMessage {
  type: 'pty:subscribe';
  paneId: string;
  includeBuffer?: boolean;
  /** Defaults to true; false marks a background/inactive subscription. */
  active?: boolean;
}

export interface WsPtyUnsubscribeMessage {
  type: 'pty:unsubscribe';
  paneId: string;
}

export interface WsWorkspaceSubscribeMessage {
  type: 'workspace:subscribe';
  workspaceId: string;
}

export interface TerminalDisplayFacts {
  /** Terminal foreground color in `#rrggbb` hex format (used for server-side OSC 10 replies). */
  fg: string;
  /** Terminal background color in `#rrggbb` hex format (used for server-side OSC 11 replies). */
  bg: string;
  /** Terminal cursor color in `#rrggbb` hex format (used for server-side OSC 12 replies). */
  cursor: string;
  /** Optional terminal cell width in device pixels (used for server-side CSI 16t / 14t replies). */
  cellWidth?: number;
  /** Optional terminal cell height in device pixels (used for server-side CSI 16t / 14t replies). */
  cellHeight?: number;
}

export interface WsClientDisplayMessage extends TerminalDisplayFacts {
  type: 'client:display';
}

export interface WsPingMessage {
  type: 'ping';
  ts: number;
}

export type WsClientMessage =
  | WsPtyInputMessage
  | WsPtyResizeMessage
  | WsPtyVisibilityMessage
  | WsPtySubscribeMessage
  | WsPtyUnsubscribeMessage
  | WsWorkspaceSubscribeMessage
  | WsClientDisplayMessage
  | WsPingMessage;

export interface WsPtyDataEvent {
  type: 'pty:data';
  workspaceId: string;
  paneId: string;
  data: string;
  seq: number;
  /** Starting sequence number when multiple consecutive PTY chunks are coalesced into one WS frame (`firstSeq <= seq`). */
  firstSeq?: number;
  /** Replay boundary and dimensions for events with seq 0. */
  snapshotSeq?: number;
  cols?: number;
  rows?: number;
  ts: string;
}

export interface WsPtyStatusEvent {
  type: 'pty:status';
  workspaceId: string;
  paneId: string;
  state: PaneRuntimeState;
  ts: string;
}

export type BoardUpdateReason =
  | 'task_created'
  | 'task_updated'
  | 'task_deleted'
  | 'task_merged'
  | 'workspace_updated';

// Invalidate the workspace projection without broadcasting note contents, quota or client settings.
export interface WsDeliveryUpdatedEvent {
  type: 'delivery:updated';
  workspaceId: string;
  topic: 'plans' | 'resources' | 'memory';
  ts: string;
}

export interface WsBoardUpdatedEvent {
  type: 'board:updated';
  workspaceId: string;
  reason: BoardUpdateReason;
  taskId?: string;
  task?: Task;
  ts: string;
}

export type WorkspaceUpdateAction = 'created' | 'updated' | 'deleted';

export interface WsWorkspaceUpdatedEvent {
  type: 'workspace:updated';
  workspaceId: string;
  action: WorkspaceUpdateAction;
  workspace?: WorkspaceConfig;
  ts: string;
}

export interface WsHandoffCreatedEvent {
  type: 'handoff:created';
  workspaceId: string;
  handoff: HandoffEvent;
  total?: number;
  patrolStats24h?: PatrolStats24h;
  ts: string;
}

export interface WsPatrolRunEvent {
  type: 'patrol:run';
  workspaceId: string;
  run: PatrolRun;
  patrolStats24h?: PatrolStats24h;
  ts: string;
}

export type PatrolUpdateAction = 'created' | 'updated' | 'deleted';

export interface WsPatrolUpdatedEvent {
  type: 'patrol:updated';
  workspaceId: string;
  patrolId: string;
  action: PatrolUpdateAction;
  patrol?: PatrolConfig;
  patrolStats24h?: PatrolStats24h;
  ts: string;
}

export interface WsAlertCreatedEvent {
  type: 'alert:created';
  workspaceId: string;
  alert: Alert;
  ts: string;
}

export interface WsAlertUpdatedEvent {
  type: 'alert:updated';
  workspaceId: string;
  alert: Alert;
  ts: string;
}

export interface WsPongEvent {
  type: 'pong';
  ts: number;
}

export interface WsErrorEvent {
  type: 'error';
  code: string;
  message: string;
}

export type WsServerEvent =
  | WsPtyDataEvent
  | WsPtyStatusEvent
  | WsBoardUpdatedEvent
  | WsDeliveryUpdatedEvent
  | WsWorkspaceUpdatedEvent
  | WsHandoffCreatedEvent
  | WsPatrolRunEvent
  | WsPatrolUpdatedEvent
  | WsAlertCreatedEvent
  | WsAlertUpdatedEvent
  | WsPongEvent
  | WsErrorEvent;

export type WsClientMessageType = WsClientMessage['type'];
export type WsServerEventType = WsServerEvent['type'];

export const WS_CLIENT_MESSAGE_TYPES: readonly WsClientMessageType[] = [
  'pty:input',
  'pty:resize',
  'pty:visibility',
  'pty:subscribe',
  'pty:unsubscribe',
  'workspace:subscribe',
  'client:display',
  'ping',
] as const;

export const WS_SERVER_EVENT_TYPES: readonly WsServerEventType[] = [
  'pty:data',
  'pty:status',
  'board:updated',
  'delivery:updated',
  'workspace:updated',
  'handoff:created',
  'patrol:run',
  'patrol:updated',
  'alert:created',
  'alert:updated',
  'pong',
  'error',
] as const;
