import {
  ALERT_KINDS,
  ALERT_SEVERITIES,
  DEFAULT_DRAFT_WAIT_MS,
  DEFAULT_MAX_REVIEW_ROUNDS,
  HANDOFF_KINDS,
  KANBAN_COLUMNS,
  MERGE_STRATEGIES,
  PANE_PERMISSION_SCOPES,
  PANE_ROLES,
  PANE_STATUSES,
  PATROL_KINDS,
  PATROL_OUTCOMES,
  TASK_PRIORITIES,
  TASK_SOURCES,
} from './constants.js';
import type {
  CreateHandoffRequest,
  CreatePaneRequest,
  CreatePatrolRequest,
  CreateTaskRequest,
  CreateWorkspaceRequest,
  MergeTaskRequest,
  RecordReviewRequest,
  SendPaneMessageRequest,
  UpdateTaskRequest,
} from './types/api.js';
import type {
  AlertKind,
  AlertSeverity,
  HandoffKind,
  MergeStrategy,
  PanePermissionScope,
  PaneRole,
  PaneStatus,
  PatrolKind,
  PatrolOutcome,
  TaskPriority,
  TaskSource,
  TaskStatus,
} from './types/domain.js';
import type { WsClientMessage, WsServerEvent } from './types/ws.js';
import { WS_CLIENT_MESSAGE_TYPES, WS_SERVER_EVENT_TYPES } from './types/ws.js';

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

// --- Enum Type Guards ---

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (KANBAN_COLUMNS as readonly string[]).includes(value);
}

export function isTaskPriority(value: unknown): value is TaskPriority {
  return typeof value === 'string' && (TASK_PRIORITIES as readonly string[]).includes(value);
}

export function isTaskSource(value: unknown): value is TaskSource {
  return typeof value === 'string' && (TASK_SOURCES as readonly string[]).includes(value);
}

export function isPaneRole(value: unknown): value is PaneRole {
  return typeof value === 'string' && (PANE_ROLES as readonly string[]).includes(value);
}

export function isPaneStatus(value: unknown): value is PaneStatus {
  return typeof value === 'string' && (PANE_STATUSES as readonly string[]).includes(value);
}

export function isPanePermissionScope(value: unknown): value is PanePermissionScope {
  return (
    typeof value === 'string' && (PANE_PERMISSION_SCOPES as readonly string[]).includes(value)
  );
}

export function isHandoffKind(value: unknown): value is HandoffKind {
  return typeof value === 'string' && (HANDOFF_KINDS as readonly string[]).includes(value);
}

export function isPatrolKind(value: unknown): value is PatrolKind {
  return typeof value === 'string' && (PATROL_KINDS as readonly string[]).includes(value);
}

export function isPatrolOutcome(value: unknown): value is PatrolOutcome {
  return typeof value === 'string' && (PATROL_OUTCOMES as readonly string[]).includes(value);
}

export function isAlertSeverity(value: unknown): value is AlertSeverity {
  return typeof value === 'string' && (ALERT_SEVERITIES as readonly string[]).includes(value);
}

export function isAlertKind(value: unknown): value is AlertKind {
  return typeof value === 'string' && (ALERT_KINDS as readonly string[]).includes(value);
}

export function isMergeStrategy(value: unknown): value is MergeStrategy {
  return typeof value === 'string' && (MERGE_STRATEGIES as readonly string[]).includes(value);
}

export function isGitSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-fA-F]{7,40}$/.test(value.trim());
}

// --- Domain Guard Helpers ---

/**
 * Returns true when a review cycle has reached or exceeded the cap and must escalate to Advisor.
 */
export function shouldEscalateReview(
  reviewRound: number,
  maxReviewRounds: number = DEFAULT_MAX_REVIEW_ROUNDS,
): boolean {
  return reviewRound >= Math.max(1, maxReviewRounds);
}

/**
 * Returns true while the human-typing shield (`draftWaitMs`) is still active for a pane.
 */
export function isDraftShieldActive(
  lastHumanInputAt: string | undefined,
  draftWaitMs: number = DEFAULT_DRAFT_WAIT_MS,
  nowMs: number = Date.now(),
): boolean {
  if (!lastHumanInputAt || draftWaitMs <= 0) return false;
  const lastMs = Date.parse(lastHumanInputAt);
  if (Number.isNaN(lastMs)) return false;
  return nowMs - lastMs < draftWaitMs;
}

/**
 * Returns remaining milliseconds before the human-typing shield expires (0 if inactive).
 */
export function getDraftShieldRemainingMs(
  lastHumanInputAt: string | undefined,
  draftWaitMs: number = DEFAULT_DRAFT_WAIT_MS,
  nowMs: number = Date.now(),
): number {
  if (!lastHumanInputAt || draftWaitMs <= 0) return 0;
  const lastMs = Date.parse(lastHumanInputAt);
  if (Number.isNaN(lastMs)) return 0;
  return Math.max(0, draftWaitMs - (nowMs - lastMs));
}

// --- API Request Validators ---

export function validateCreateWorkspaceRequest(
  input: unknown,
): ValidationResult<CreateWorkspaceRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (!isNonEmptyString(input.name)) errors.push('name must be a non-empty string.');
  if (!isNonEmptyString(input.repoPath)) errors.push('repoPath must be a non-empty string.');
  if (input.defaultBranch !== undefined && !isNonEmptyString(input.defaultBranch)) {
    errors.push('defaultBranch must be a non-empty string when provided.');
  }
  if (input.maxReviewRounds !== undefined && !isPositiveInt(input.maxReviewRounds)) {
    errors.push('maxReviewRounds must be a positive integer.');
  }
  if (input.draftWaitMs !== undefined && !isNonNegativeInt(input.draftWaitMs)) {
    errors.push('draftWaitMs must be a non-negative integer.');
  }
  if (input.stallTimeoutMs !== undefined && !isNonNegativeInt(input.stallTimeoutMs)) {
    errors.push('stallTimeoutMs must be a non-negative integer.');
  }
  if (input.worktreeEnabled !== undefined && typeof input.worktreeEnabled !== 'boolean') {
    errors.push('worktreeEnabled must be a boolean.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as CreateWorkspaceRequest };
}

export function validateCreatePaneRequest(input: unknown): ValidationResult<CreatePaneRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (!isNonEmptyString(input.name)) errors.push('name must be a non-empty string.');
  if (!isPaneRole(input.role)) {
    errors.push(`role must be one of: ${PANE_ROLES.join(', ')}.`);
  }
  if (!isNonEmptyString(input.adapterId)) errors.push('adapterId must be a non-empty string.');
  if (input.permissionScope !== undefined && !isPanePermissionScope(input.permissionScope)) {
    errors.push(`permissionScope must be one of: ${PANE_PERMISSION_SCOPES.join(', ')}.`);
  }
  if (input.args !== undefined && (!Array.isArray(input.args) || !input.args.every((a) => typeof a === 'string'))) {
    errors.push('args must be an array of strings.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as CreatePaneRequest };
}

export function validateSendPaneMessageRequest(
  input: unknown,
): ValidationResult<SendPaneMessageRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (typeof input.text !== 'string' || input.text.length === 0) {
    errors.push('text must be a non-empty string.');
  }
  if (input.kind !== undefined && !isHandoffKind(input.kind)) {
    errors.push(`kind must be one of: ${HANDOFF_KINDS.join(', ')}.`);
  }
  if (input.submit !== undefined && typeof input.submit !== 'boolean') {
    errors.push('submit must be a boolean.');
  }
  if (input.respectDraftShield !== undefined && typeof input.respectDraftShield !== 'boolean') {
    errors.push('respectDraftShield must be a boolean.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as SendPaneMessageRequest };
}

export function validateCreateTaskRequest(input: unknown): ValidationResult<CreateTaskRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (!isNonEmptyString(input.title)) errors.push('title must be a non-empty string.');
  if (input.description !== undefined && typeof input.description !== 'string') {
    errors.push('description must be a string.');
  }
  if (input.status !== undefined && !isTaskStatus(input.status)) {
    errors.push(`status must be one of the 5 Kanban states: ${KANBAN_COLUMNS.join(', ')}.`);
  }
  if (input.priority !== undefined && !isTaskPriority(input.priority)) {
    errors.push(`priority must be one of: ${TASK_PRIORITIES.join(', ')}.`);
  }
  if (input.source !== undefined && !isTaskSource(input.source)) {
    errors.push(`source must be one of: ${TASK_SOURCES.join(', ')}.`);
  }
  if (
    input.labels !== undefined &&
    (!Array.isArray(input.labels) || !input.labels.every((l) => typeof l === 'string'))
  ) {
    errors.push('labels must be an array of strings.');
  }
  if (input.maxReviewRounds !== undefined && !isPositiveInt(input.maxReviewRounds)) {
    errors.push('maxReviewRounds must be a positive integer.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as CreateTaskRequest };
}

export function validateUpdateTaskRequest(input: unknown): ValidationResult<UpdateTaskRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (input.title !== undefined && !isNonEmptyString(input.title)) {
    errors.push('title must be a non-empty string.');
  }
  if (input.description !== undefined && typeof input.description !== 'string') {
    errors.push('description must be a string.');
  }
  if (input.status !== undefined && !isTaskStatus(input.status)) {
    errors.push(`status must be one of the 5 Kanban states: ${KANBAN_COLUMNS.join(', ')}.`);
  }
  if (input.priority !== undefined && !isTaskPriority(input.priority)) {
    errors.push(`priority must be one of: ${TASK_PRIORITIES.join(', ')}.`);
  }
  if (input.archived !== undefined && typeof input.archived !== 'boolean') {
    errors.push('archived must be a boolean.');
  }
  if (input.maxReviewRounds !== undefined && !isPositiveInt(input.maxReviewRounds)) {
    errors.push('maxReviewRounds must be a positive integer.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as UpdateTaskRequest };
}

export function validateCreateHandoffRequest(
  input: unknown,
): ValidationResult<CreateHandoffRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (!isNonEmptyString(input.toPaneId)) errors.push('toPaneId must be a non-empty string.');
  if (!isHandoffKind(input.kind)) {
    errors.push(`kind must be one of: ${HANDOFF_KINDS.join(', ')}.`);
  }
  if (!isNonEmptyString(input.message)) errors.push('message must be a non-empty string.');

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as CreateHandoffRequest };
}

export function validateRecordReviewRequest(
  input: unknown,
): ValidationResult<RecordReviewRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (!isNonEmptyString(input.reviewerPaneId)) {
    errors.push('reviewerPaneId must be a non-empty string.');
  }
  if (
    input.decision !== 'approved' &&
    input.decision !== 'changes_requested' &&
    input.decision !== 'escalated'
  ) {
    errors.push('decision must be approved, changes_requested, or escalated.');
  }
  if (!isNonEmptyString(input.summary)) errors.push('summary must be a non-empty string.');
  if (input.headSha !== undefined && !isGitSha(input.headSha)) {
    errors.push('headSha must be a 7-40 character hex Git SHA.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as RecordReviewRequest };
}

export function validateMergeRequest(input: unknown): ValidationResult<MergeTaskRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (!isGitSha(input.expectedHeadSha)) {
    errors.push('expectedHeadSha must be a valid 7-40 character hex Git SHA.');
  }
  if (input.confirmHumanApproval !== true) {
    errors.push('confirmHumanApproval must be true (merges require explicit human confirmation).');
  }
  if (input.strategy !== undefined && !isMergeStrategy(input.strategy)) {
    errors.push(`strategy must be one of: ${MERGE_STRATEGIES.join(', ')}.`);
  }
  if (input.cleanupWorktree !== undefined && typeof input.cleanupWorktree !== 'boolean') {
    errors.push('cleanupWorktree must be a boolean.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as MergeTaskRequest };
}

export function validateCreatePatrolRequest(
  input: unknown,
): ValidationResult<CreatePatrolRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (!isNonEmptyString(input.name)) errors.push('name must be a non-empty string.');
  if (!isPatrolKind(input.kind)) {
    errors.push(`kind must be one of: ${PATROL_KINDS.join(', ')}.`);
  }
  if (!isPositiveInt(input.intervalSeconds) || input.intervalSeconds < 10) {
    errors.push('intervalSeconds must be an integer >= 10.');
  }
  if (input.kind === 'command' && !isNonEmptyString(input.command)) {
    errors.push('command is required when kind is "command".');
  }
  if (input.kind === 'http_poll' && !isNonEmptyString(input.url)) {
    errors.push('url is required when kind is "http_poll".');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as CreatePatrolRequest };
}

// --- WebSocket Runtime Guards ---

export function isWsClientMessage(value: unknown): value is WsClientMessage {
  if (!isRecord(value) || typeof value.type !== 'string') return false;
  if (!(WS_CLIENT_MESSAGE_TYPES as readonly string[]).includes(value.type)) return false;

  switch (value.type) {
    case 'pty:input':
      return isNonEmptyString(value.paneId) && typeof value.data === 'string';
    case 'pty:resize':
      return isNonEmptyString(value.paneId) && isPositiveInt(value.cols) && isPositiveInt(value.rows);
    case 'pty:subscribe':
    case 'pty:unsubscribe':
      return isNonEmptyString(value.paneId);
    case 'workspace:subscribe':
      return isNonEmptyString(value.workspaceId);
    case 'ping':
      return typeof value.ts === 'number';
    default:
      return false;
  }
}

export function isWsServerEvent(value: unknown): value is WsServerEvent {
  if (!isRecord(value) || typeof value.type !== 'string') return false;
  if (!(WS_SERVER_EVENT_TYPES as readonly string[]).includes(value.type)) return false;

  switch (value.type) {
    case 'pty:data':
      return (
        isNonEmptyString(value.workspaceId) &&
        isNonEmptyString(value.paneId) &&
        typeof value.data === 'string' &&
        typeof value.seq === 'number'
      );
    case 'pty:status':
      return (
        isNonEmptyString(value.workspaceId) &&
        isNonEmptyString(value.paneId) &&
        isRecord(value.state)
      );
    case 'board:updated':
      return isNonEmptyString(value.workspaceId) && typeof value.reason === 'string';
    case 'handoff:created':
      return isNonEmptyString(value.workspaceId) && isRecord(value.handoff);
    case 'patrol:run':
      return isNonEmptyString(value.workspaceId) && isRecord(value.run);
    case 'alert:created':
      return isNonEmptyString(value.workspaceId) && isRecord(value.alert);
    case 'pong':
      return typeof value.ts === 'number';
    case 'error':
      return typeof value.code === 'string' && typeof value.message === 'string';
    default:
      return false;
  }
}

export function parseWsClientMessage(raw: string): ValidationResult<WsClientMessage> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isWsClientMessage(parsed)) {
      return { ok: false, errors: ['Payload does not match WsClientMessage schema.'] };
    }
    return { ok: true, data: parsed };
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
}

export function parseWsServerEvent(raw: string): ValidationResult<WsServerEvent> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isWsServerEvent(parsed)) {
      return { ok: false, errors: ['Payload does not match WsServerEvent schema.'] };
    }
    return { ok: true, data: parsed };
  } catch (err) {
    return {
      ok: false,
      errors: [`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
}
