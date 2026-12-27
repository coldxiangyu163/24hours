import { PROTECTED_TASK_METADATA_KEYS } from './taskDecision.js';
import type { AddUserFeedbackRequest, ResolveUserFeedbackRequest } from './userFeedback.js';
import {
  ALERT_KINDS,
  ALERT_SEVERITIES,
  DEFAULT_DIGEST_SINCE_HOURS,
  DEFAULT_DRAFT_WAIT_MS,
  DEFAULT_MAX_REVIEW_ROUNDS,
  HANDOFF_KINDS,
  KANBAN_COLUMNS,
  MAX_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
  MAX_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  MAX_DIGEST_SINCE_HOURS,
  MAX_GIT_BRANCH_NAME_LENGTH,
  MAX_GIT_REMOTE_NAME_LENGTH,
  MAX_PR_BODY_LENGTH,
  MAX_PR_TITLE_LENGTH,
  MAX_PR_URL_LENGTH,
  MAX_PROMPT_GUIDANCE_LENGTH,
  MAX_PTY_COLS,
  MAX_PTY_ROWS,
  MAX_WEBHOOK_CHAT_ID_LENGTH,
  MAX_WEBHOOK_NAME_LENGTH,
  MAX_WEBHOOK_SECRET_LENGTH,
  MAX_WEBHOOK_URL_LENGTH,
  MAX_WORKTREE_LINK_PATH_LENGTH,
  MAX_WORKTREE_LINK_PATHS,
  MAX_WORKTREE_SETUP_COMMAND_LENGTH,
  MERGE_AUTHORITIES,
  MERGE_STRATEGIES,
  MIN_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
  MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  MIN_DIGEST_SINCE_HOURS,
  MIN_PTY_DIMENSION,
  PANE_BLOCKED_ERROR_CODE,
  PANE_DELIVERY_MODES,
  PANE_PERMISSION_SCOPES,
  PANE_PROMPT_MODES,
  PANE_ROLES,
  PANE_STATUSES,
  PANE_WAITING_INPUT_ERROR_CODE,
  PATROL_DIFF_MODES,
  PATROL_DRY_RUN_REASONS,
  PATROL_KINDS,
  PATROL_OUTCOMES,
  REVIEW_MODES,
  TASK_PRIORITIES,
  TASK_REVIEW_SCOPES,
  TASK_VERIFICATION_DECISIONS,
  TASK_SOURCES,
  WEBHOOK_TEMPLATES,
  type DeliveryBlockedErrorCode,
} from './constants.js';
import {
  EXTERNAL_PR_MERGE_STRATEGIES,
  MAX_EXTERNAL_PR_COMMENT_LENGTH,
  normalizeExternalPrHeadSha,
  parseExternalPrUrl,
  type ExternalPrRef,
} from './externalPr.js';
import { normalizeCustomMergeCommitMessage } from './mergeCommitMessage.js';
import {
  TEAM_DRAFT_SECTIONS,
  type ApplyTeamDraftRequest,
  type GenerateTeamDraftRequest,
  type TeamDraft,
  type TeamDraftSelection,
} from './types/teamDraft.js';
import {
  INSTALL_TARGETS,
  type CreateHandoffRequest,
  type CreatePaneRequest,
  type CreatePatrolRequest,
  type CreateTaskRequest,
  type RecordDecisionRequest,
  type CreateWebhookRequest,
  type CreateWorkspaceRequest,
  type ExternalPrActionRequest,
  type ExportTaskPrRequest,
  type InspectRepoRequest,
  type InstallCliAndSkillsRequest,
  type InstallTarget,
  type MergeTaskRequest,
  type PatrolDryRunResponse,
  type RecordReviewRequest,
  type ResolveCommandsRequest,
  type RunPatrolRequest,
  type SendPaneMessageRequest,
  type SendWorkspaceDigestRequest,
  type TransferTaskRequest,
  type TrustRepoConfigRequest,
  type UpdateCollaborationPreferencesRequest,
  type UpdatePaneRequest,
  type UpdatePatrolRequest,
  type UpdateTaskRequest,
  type UpdateWebhookRequest,
  type UpdateWorkspaceRequest,
} from './types/api.js';
import {
  AGENT_LANGUAGES,
  type AgentLanguage,
  type AlertKind,
  type AlertSeverity,
  type HandoffKind,
  type MergeAuthority,
  type MergeStrategy,
  type PaneDeliveryMode,
  type PanePermissionScope,
  type PanePromptMode,
  type PaneRole,
  type PaneStatus,
  type PatrolDiffMode,
  type PatrolKind,
  type PatrolOutcome,
  type ReviewMode,
  type TaskPriority,
  type TaskSource,
  type TaskStatus,
  type WebhookTemplate,
} from './types/domain.js';
import type { WsClientMessage, WsServerEvent } from './types/ws.js';
import { WS_CLIENT_MESSAGE_TYPES, WS_SERVER_EVENT_TYPES } from './types/ws.js';

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; errors: string[] };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MAX_PANE_TAB_LENGTH = 64;
const MAX_TASK_CONCLUSION_LENGTH = 500;
export const MAX_CLIENT_REQUEST_ID_LENGTH = 128;

export function isClientRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= MAX_CLIENT_REQUEST_ID_LENGTH &&
    !/[\p{C}\s]/u.test(value.trim());
}
const MAX_TASK_ATTACHMENTS = 32;
const MAX_ATTACHMENT_PATH_LENGTH = 4096;
const MAX_ATTACHMENT_NAME_LENGTH = 512;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validatePromptGuidanceValue(
  value: unknown,
  fieldName: string,
  errors: string[],
  allowNull = false,
): void {
  if (value === null && allowNull) return;
  if (typeof value !== 'string') {
    errors.push(`${fieldName} must be a string${allowNull ? ' or null' : ''}.`);
    return;
  }
  if (value.includes('\0')) {
    errors.push(`${fieldName} must not contain NUL bytes.`);
    return;
  }
  if (value.length > MAX_PROMPT_GUIDANCE_LENGTH) {
    errors.push(`${fieldName} must be at most ${MAX_PROMPT_GUIDANCE_LENGTH} characters.`);
  }
}

/** Model selectors are single CLI arguments. Reject option prefixes, whitespace and nonprintable Unicode. */
export function isValidModelSelector(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('-') && !/[\p{C}\p{Z}]/u.test(value);
}

function isValidPaneTab(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_PANE_TAB_LENGTH;
}

function isValidTaskConclusion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TASK_CONCLUSION_LENGTH;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false;
  return Object.values(value).every((v) => typeof v === 'string');
}

function validateTaskAttachments(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push('attachments must be an array.');
    return;
  }
  if (value.length > MAX_TASK_ATTACHMENTS) {
    errors.push(`attachments cannot exceed ${MAX_TASK_ATTACHMENTS} items.`);
    return;
  }
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      errors.push(`attachments[${index}] must be an object.`);
      return;
    }
    if (entry.id !== undefined && !isNonEmptyString(entry.id)) {
      errors.push(`attachments[${index}].id must be a non-empty string when provided.`);
    }
    if (!isNonEmptyString(entry.path) || entry.path.trim().length > MAX_ATTACHMENT_PATH_LENGTH) {
      errors.push(
        `attachments[${index}].path must be a non-empty string (<= ${MAX_ATTACHMENT_PATH_LENGTH} chars).`,
      );
    }
    if (!isNonEmptyString(entry.name) || entry.name.trim().length > MAX_ATTACHMENT_NAME_LENGTH) {
      errors.push(
        `attachments[${index}].name must be a non-empty string (<= ${MAX_ATTACHMENT_NAME_LENGTH} chars).`,
      );
    }
    if (entry.kind !== 'image' && entry.kind !== 'file') {
      errors.push(`attachments[${index}].kind must be "image" or "file".`);
    }
    if (entry.mimeType !== undefined && typeof entry.mimeType !== 'string') {
      errors.push(`attachments[${index}].mimeType must be a string.`);
    }
    if (entry.sizeBytes !== undefined && !isNonNegativeInt(entry.sizeBytes)) {
      errors.push(`attachments[${index}].sizeBytes must be a non-negative integer.`);
    }
    if (entry.source !== undefined && entry.source !== 'clipboard' && entry.source !== 'local') {
      errors.push(`attachments[${index}].source must be "clipboard" or "local".`);
    }
  });
}

function validateVerifyCommands(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push('verifyCommands must be an array.');
    return;
  }
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      errors.push(`verifyCommands[${index}] must be an object.`);
      return;
    }
    if (!isNonEmptyString(entry.id)) {
      errors.push(`verifyCommands[${index}].id must be a non-empty string.`);
    }
    if (!isNonEmptyString(entry.name)) {
      errors.push(`verifyCommands[${index}].name must be a non-empty string.`);
    }
    if (!isNonEmptyString(entry.command)) {
      errors.push(`verifyCommands[${index}].command must be a non-empty string.`);
    }
    if (entry.timeoutMs !== undefined && !isPositiveInt(entry.timeoutMs)) {
      errors.push(`verifyCommands[${index}].timeoutMs must be a positive integer (> 0).`);
    }
    if (entry.optional !== undefined && typeof entry.optional !== 'boolean') {
      errors.push(`verifyCommands[${index}].optional must be a boolean.`);
    }
    if (
      entry.cwdScope !== undefined &&
      entry.cwdScope !== 'repoRoot' &&
      entry.cwdScope !== 'workspace'
    ) {
      errors.push(`verifyCommands[${index}].cwdScope must be "repoRoot" or "workspace".`);
    }
  });
}

function validateWorkspacePanes(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push('panes must be an array.');
    return;
  }
  value.forEach((entry, index) => {
    if (!isRecord(entry)) {
      errors.push(`panes[${index}] must be an object.`);
      return;
    }
    if (!isNonEmptyString(entry.name)) {
      errors.push(`panes[${index}].name must be a non-empty string.`);
    }
    if (!isPaneRole(entry.role)) {
      errors.push(`panes[${index}].role must be one of: ${PANE_ROLES.join(', ')}.`);
    }
    if (!isNonEmptyString(entry.adapterId)) {
      errors.push(`panes[${index}].adapterId must be a non-empty string.`);
    }
    if (entry.command !== undefined && typeof entry.command !== 'string') {
      errors.push(`panes[${index}].command must be a string.`);
    }
    if (entry.args !== undefined && !isStringArray(entry.args)) {
      errors.push(`panes[${index}].args must be an array of strings.`);
    }
    if (entry.model !== undefined && typeof entry.model !== 'string') {
      errors.push(`panes[${index}].model must be a string.`);
    }
    if (entry.cwd !== undefined && typeof entry.cwd !== 'string') {
      errors.push(`panes[${index}].cwd must be a string.`);
    }
    if (entry.env !== undefined && !isStringRecord(entry.env)) {
      errors.push(`panes[${index}].env must be an object with string values.`);
    }
    if (entry.systemPrompt !== undefined && typeof entry.systemPrompt !== 'string') {
      errors.push(`panes[${index}].systemPrompt must be a string.`);
    }
    if (entry.promptMode !== undefined && !isPanePromptMode(entry.promptMode)) {
      errors.push(`panes[${index}].promptMode must be one of: ${PANE_PROMPT_MODES.join(', ')}.`);
    }
    if (entry.tab !== undefined && !isValidPaneTab(entry.tab)) {
      errors.push(
        `panes[${index}].tab must be a non-empty string of at most ${MAX_PANE_TAB_LENGTH} characters.`,
      );
    }
    if (entry.permissionScope !== undefined && !isPanePermissionScope(entry.permissionScope)) {
      errors.push(
        `panes[${index}].permissionScope must be one of: ${PANE_PERMISSION_SCOPES.join(', ')}.`,
      );
    }
    if (entry.autoApprove !== undefined && typeof entry.autoApprove !== 'boolean') {
      errors.push(`panes[${index}].autoApprove must be a boolean.`);
    } else if (entry.autoApprove === true) {
      const effectiveScope =
        entry.permissionScope ??
        (entry.role === 'review' || entry.role === 'advisor' ? 'read-only' : 'workspace-write');
      if (effectiveScope === 'read-only') {
        errors.push(
          `panes[${index}].autoApprove cannot be enabled when permissionScope is "read-only".`,
        );
      }
    }
    if (entry.autoRestart !== undefined && typeof entry.autoRestart !== 'boolean') {
      errors.push(`panes[${index}].autoRestart must be a boolean.`);
    }
    if (entry.persistent !== undefined && typeof entry.persistent !== 'boolean') {
      errors.push(`panes[${index}].persistent must be a boolean.`);
    }
    if (entry.order !== undefined && !isNonNegativeInt(entry.order)) {
      errors.push(`panes[${index}].order must be a non-negative integer.`);
    }
  });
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

export function isPaneDeliveryMode(value: unknown): value is PaneDeliveryMode {
  return typeof value === 'string' && (PANE_DELIVERY_MODES as readonly string[]).includes(value);
}

export function isPanePromptMode(value: unknown): value is PanePromptMode {
  return typeof value === 'string' && (PANE_PROMPT_MODES as readonly string[]).includes(value);
}

export function isHandoffKind(value: unknown): value is HandoffKind {
  return typeof value === 'string' && (HANDOFF_KINDS as readonly string[]).includes(value);
}

export function isPatrolKind(value: unknown): value is PatrolKind {
  return typeof value === 'string' && (PATROL_KINDS as readonly string[]).includes(value);
}

export function isPatrolDiffMode(value: unknown): value is PatrolDiffMode {
  return typeof value === 'string' && (PATROL_DIFF_MODES as readonly string[]).includes(value);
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

export function isReviewMode(value: unknown): value is ReviewMode {
  return typeof value === 'string' && (REVIEW_MODES as readonly string[]).includes(value);
}

export function isMergeAuthority(value: unknown): value is MergeAuthority {
  return typeof value === 'string' && (MERGE_AUTHORITIES as readonly string[]).includes(value);
}

export function isAgentLanguage(value: unknown): value is AgentLanguage {
  return typeof value === 'string' && (AGENT_LANGUAGES as readonly string[]).includes(value);
}

export function isGitSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-fA-F]{7,40}$/.test(value.trim());
}

export function isValidAdvisorWatchdogIntervalSeconds(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS &&
    value <= MAX_ADVISOR_WATCHDOG_INTERVAL_SECONDS
  );
}

export function isValidAdvisorWatchdogCooldownSeconds(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_ADVISOR_WATCHDOG_COOLDOWN_SECONDS &&
    value <= MAX_ADVISOR_WATCHDOG_COOLDOWN_SECONDS
  );
}

function validateAdvisorWatchdogFields(
  input: Record<string, unknown>,
  errors: string[],
): void {
  if (
    input.advisorWatchdogEnabled !== undefined &&
    typeof input.advisorWatchdogEnabled !== 'boolean'
  ) {
    errors.push('advisorWatchdogEnabled must be a boolean.');
  }
  if (
    input.advisorWatchdogIntervalSeconds !== undefined &&
    !isValidAdvisorWatchdogIntervalSeconds(input.advisorWatchdogIntervalSeconds)
  ) {
    errors.push(
      `advisorWatchdogIntervalSeconds must be an integer between ${MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS} and ${MAX_ADVISOR_WATCHDOG_INTERVAL_SECONDS}.`,
    );
  }
  if (
    input.advisorWatchdogCooldownSeconds !== undefined &&
    !isValidAdvisorWatchdogCooldownSeconds(input.advisorWatchdogCooldownSeconds)
  ) {
    errors.push(
      `advisorWatchdogCooldownSeconds must be an integer between ${MIN_ADVISOR_WATCHDOG_COOLDOWN_SECONDS} and ${MAX_ADVISOR_WATCHDOG_COOLDOWN_SECONDS}.`,
    );
  }
}

/**
 * Validates and normalizes a single repository-relative POSIX path for worktree hard-link pre-warming.
 * Rejects empty/whitespace strings, control characters (including NUL), lengths > 256,
 * absolute paths (`/...`, `\\...`, Windows drive prefixes `C:...`), backslashes,
 * empty / `.` / `..` segments, and any `.git` segment (case-insensitive, including trailing dot/space variants).
 */
export function validateWorktreeLinkPath(raw: unknown): ValidationResult<string> {
  if (typeof raw !== 'string') {
    return { ok: false, errors: ['Worktree link path must be a string.'] };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return {
      ok: false,
      errors: ['Worktree link path must not contain NUL or control characters.'],
    };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, errors: ['Worktree link path must not be empty.'] };
  }
  if (trimmed.length > MAX_WORKTREE_LINK_PATH_LENGTH) {
    return {
      ok: false,
      errors: [
        `Worktree link path must be at most ${MAX_WORKTREE_LINK_PATH_LENGTH} characters.`,
      ],
    };
  }
  if (trimmed.includes('\\')) {
    return {
      ok: false,
      errors: ['Worktree link path must use POSIX "/" separators and must not contain backslashes.'],
    };
  }
  if (trimmed.startsWith('/')) {
    return {
      ok: false,
      errors: ['Worktree link path must be relative to the repository root (must not start with "/").'],
    };
  }
  if (/^[a-zA-Z]:/.test(trimmed)) {
    return {
      ok: false,
      errors: ['Worktree link path must be relative to the repository root (Windows drive prefixes are not allowed).'],
    };
  }

  const withoutTrailing = trimmed.replace(/\/+$/, '');
  if (withoutTrailing.length === 0) {
    return { ok: false, errors: ['Worktree link path must not be empty.'] };
  }

  const segments = withoutTrailing.split('/');
  for (const segment of segments) {
    if (segment.length === 0) {
      return {
        ok: false,
        errors: [`Worktree link path "${trimmed}" contains an empty path segment.`],
      };
    }
    if (segment === '.' || segment === '..') {
      return {
        ok: false,
        errors: [`Worktree link path "${trimmed}" must not contain "." or ".." segments.`],
      };
    }
    const normalizedDotGit = segment.replace(/[. ]+$/, '').toLowerCase();
    if (normalizedDotGit === '.git') {
      return {
        ok: false,
        errors: [`Worktree link path "${trimmed}" must not target ".git" metadata.`],
      };
    }
  }

  return { ok: true, data: segments.join('/') };
}

/**
 * Validates, normalizes, and deduplicates an array of worktree link paths (max `MAX_WORKTREE_LINK_PATHS`).
 */
export function normalizeWorktreeLinkPaths(paths: readonly unknown[]): ValidationResult<string[]> {
  if (!Array.isArray(paths)) {
    return { ok: false, errors: ['worktreeLinkPaths must be an array of relative paths.'] };
  }
  if (paths.length > MAX_WORKTREE_LINK_PATHS) {
    return {
      ok: false,
      errors: [`worktreeLinkPaths cannot exceed ${MAX_WORKTREE_LINK_PATHS} paths.`],
    };
  }

  const errors: string[] = [];
  const normalized: string[] = [];
  const seen = new Set<string>();

  paths.forEach((entry, index) => {
    const res = validateWorktreeLinkPath(entry);
    if (!res.ok) {
      for (const err of res.errors) {
        errors.push(`worktreeLinkPaths[${index}]: ${err}`);
      }
      return;
    }
    if (!seen.has(res.data)) {
      seen.add(res.data);
      normalized.push(res.data);
    }
  });

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, data: normalized };
}

/**
 * Best-effort allowlist filter used when loading `.24hours/workspace.json` or persisted JSON:
 * retains only strictly validated, deduplicated relative paths up to `MAX_WORKTREE_LINK_PATHS`.
 */
export function sanitizeWorktreeLinkPaths(paths: unknown): string[] {
  if (!Array.isArray(paths)) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of paths) {
    const res = validateWorktreeLinkPath(entry);
    if (!res.ok) continue;
    if (seen.has(res.data)) continue;
    seen.add(res.data);
    normalized.push(res.data);
    if (normalized.length >= MAX_WORKTREE_LINK_PATHS) break;
  }
  return normalized;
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

/**
 * Returns true when a live pane status requires explicit human confirmation or unblock
 * before automated PTY injection (`waiting_input` or `blocked`).
 */
export function isPaneBlockedForAutomatedDelivery(
  status: PaneStatus,
): status is 'waiting_input' | 'blocked' {
  return status === 'waiting_input' || status === 'blocked';
}

/**
 * Builds a structured, actionable delivery rejection error when automated delivery
 * is blocked by a pane in `waiting_input` or `blocked` status.
 */
export function formatBlockedPaneDeliveryError(
  paneName: string,
  paneId: string,
  status: 'waiting_input' | 'blocked',
  detail?: string,
): { code: DeliveryBlockedErrorCode; message: string } {
  const trimmedDetail = detail?.trim();
  const detailSnippet =
    trimmedDetail && trimmedDetail.length > 0
      ? ` (${trimmedDetail.length > 160 ? `${trimmedDetail.slice(0, 160)}...` : trimmedDetail})`
      : '';
  if (status === 'waiting_input') {
    const code = PANE_WAITING_INPUT_ERROR_CODE;
    return {
      code,
      message: `[${code}] Pane "${paneName}" (${paneId}) is waiting for interactive confirmation/input${detailSnippet}. Automated delivery was blocked to avoid answering a confirmation prompt by mistake. Resolve the prompt in the terminal first or pass --force (allowWhenBlocked: true) to override.`,
    };
  }
  const code = PANE_BLOCKED_ERROR_CODE;
  return {
    code,
    message: `[${code}] Pane "${paneName}" (${paneId}) is currently blocked${detailSnippet}. Automated delivery was blocked to avoid injecting into a blocked terminal. Resolve the blocker in the terminal first or pass --force (allowWhenBlocked: true) to override.`,
  };
}

// --- API Request Validators ---

export function validateGenerateTeamDraftRequest(
  input: unknown,
): ValidationResult<GenerateTeamDraftRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  const brief = typeof input.brief === 'string' ? input.brief.trim() : '';
  if (!brief) errors.push('brief must be a non-empty string.');
  else if (brief.length > 8000) errors.push('brief must be at most 8000 characters.');
  const repoPath = typeof input.repoPath === 'string' ? input.repoPath.trim() : undefined;
  const workspaceId =
    typeof input.workspaceId === 'string' ? input.workspaceId.trim() : undefined;
  if (input.repoPath !== undefined && typeof input.repoPath !== 'string') {
    errors.push('repoPath must be a string when provided.');
  } else if (repoPath !== undefined && repoPath.length === 0) {
    errors.push('repoPath must be a non-empty string when provided.');
  }
  if (input.workspaceId !== undefined && typeof input.workspaceId !== 'string') {
    errors.push('workspaceId must be a string when provided.');
  } else if (workspaceId !== undefined && workspaceId.length === 0) {
    errors.push('workspaceId must be a non-empty string when provided.');
  }
  if (!repoPath && !workspaceId) {
    errors.push('repoPath or workspaceId is required.');
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    data: {
      brief,
      ...(repoPath ? { repoPath } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    },
  };
}

export function validateApplyTeamDraftRequest(
  input: unknown,
): ValidationResult<ApplyTeamDraftRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  const applyId = typeof input.applyId === 'string' ? input.applyId.trim() : '';
  if (!applyId) errors.push('applyId must be a non-empty string.');
  else if (applyId.length > 128) errors.push('applyId must be at most 128 characters.');
  const selectionRecord = isRecord(input.selection) ? input.selection : null;
  if (!selectionRecord) {
    errors.push('selection must be an object.');
  } else {
    for (const section of TEAM_DRAFT_SECTIONS) {
      if (typeof selectionRecord[section] !== 'boolean') {
        errors.push(`selection.${section} must be a boolean.`);
      }
    }
    if (!TEAM_DRAFT_SECTIONS.some((section) => selectionRecord[section] === true)) {
      errors.push('At least one draft section must be selected.');
    }
  }
  const draft = input.draft;
  if (!isRecord(draft)) {
    errors.push('draft must be an object.');
  } else {
    if (typeof draft.draftId !== 'string' || !draft.draftId.trim()) {
      errors.push('draft.draftId must be a non-empty string.');
    }
    if (draft.mode !== 'create' && draft.mode !== 'update') {
      errors.push('draft.mode must be create or update.');
    }
    if (typeof draft.repoPath !== 'string' || !draft.repoPath.trim()) {
      errors.push('draft.repoPath must be a non-empty string.');
    }
    if (typeof draft.name !== 'string') errors.push('draft.name must be a string.');
    if (!isRecord(draft.binding)) errors.push('draft.binding must be an object.');
    if (!isRecord(draft.team) || !Array.isArray(draft.team.panes)) {
      errors.push('draft.team.panes must be an array.');
    }
    if (!isRecord(draft.guidance)) errors.push('draft.guidance must be an object.');
    if (!isRecord(draft.git)) errors.push('draft.git must be an object.');
    if (!isRecord(draft.verify) || !Array.isArray(draft.verify.commands)) {
      errors.push('draft.verify.commands must be an array.');
    }
    if (!isRecord(draft.review)) errors.push('draft.review must be an object.');
    if (!isRecord(draft.merge)) errors.push('draft.merge must be an object.');
    if (!isRecord(draft.patrol)) errors.push('draft.patrol must be an object.');
    if (!isRecord(draft.generator)) errors.push('draft.generator must be an object.');
    if (!isRecord(draft.evidence)) errors.push('draft.evidence must be an object.');
  }
  if (errors.length > 0) return { ok: false, errors };
  const selection: TeamDraftSelection = {
    team: selectionRecord?.team === true,
    guidance: selectionRecord?.guidance === true,
    git: selectionRecord?.git === true,
    verify: selectionRecord?.verify === true,
    review: selectionRecord?.review === true,
    merge: selectionRecord?.merge === true,
  };
  return {
    ok: true,
    data: {
      applyId,
      draft: draft as TeamDraft,
      selection,
    },
  };
}

export function validateInspectRepoRequest(
  input: unknown,
): ValidationResult<InspectRepoRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (!isNonEmptyString(input.repoPath)) {
    errors.push('repoPath must be a non-empty string.');
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as InspectRepoRequest };
}

export function validateTrustRepoConfigRequest(
  input: unknown,
): ValidationResult<TrustRepoConfigRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (typeof input.trust !== 'boolean') {
    errors.push('trust must be a boolean.');
  }
  if (input.repoConfigRevision !== undefined && (typeof input.repoConfigRevision !== 'string' ||
      !/^(?:missing|[a-f0-9]{64})$/.test(input.repoConfigRevision))) {
    errors.push('repoConfigRevision must identify a reviewed repository configuration.');
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as TrustRepoConfigRequest };
}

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
  if (input.worktreeBaseDir !== undefined && !isNonEmptyString(input.worktreeBaseDir)) {
    errors.push('worktreeBaseDir must be a non-empty string when provided.');
  }
  if (input.maxReviewRounds !== undefined && !isPositiveInt(input.maxReviewRounds)) {
    errors.push('maxReviewRounds must be a positive integer.');
  }
  if (input.reviewMode !== undefined && !isReviewMode(input.reviewMode)) {
    errors.push(`reviewMode must be one of: ${REVIEW_MODES.join(', ')}.`);
  }
  if (input.mergeAuthority !== undefined && !isMergeAuthority(input.mergeAuthority)) {
    errors.push(`mergeAuthority must be one of: ${MERGE_AUTHORITIES.join(', ')}.`);
  }
  if (input.agentLanguage !== undefined && !isAgentLanguage(input.agentLanguage)) {
    errors.push(`agentLanguage must be one of: ${AGENT_LANGUAGES.join(', ')}.`);
  }
  if (input.projectGuidance !== undefined) {
    validatePromptGuidanceValue(input.projectGuidance, 'projectGuidance', errors);
  }
  if (input.inheritGlobalGuidance !== undefined && typeof input.inheritGlobalGuidance !== 'boolean') {
    errors.push('inheritGlobalGuidance must be a boolean.');
  }
  if (input.draftWaitMs !== undefined && !isNonNegativeInt(input.draftWaitMs)) {
    errors.push('draftWaitMs must be a non-negative integer.');
  }
  if (input.stallTimeoutMs !== undefined && !isNonNegativeInt(input.stallTimeoutMs)) {
    errors.push('stallTimeoutMs must be a non-negative integer.');
  }
  validateAdvisorWatchdogFields(input, errors);
  if (input.worktreeEnabled !== undefined && typeof input.worktreeEnabled !== 'boolean') {
    errors.push('worktreeEnabled must be a boolean.');
  }
  if (input.worktreeLinkPaths !== undefined) {
    const linkRes = normalizeWorktreeLinkPaths(input.worktreeLinkPaths as readonly unknown[]);
    if (!linkRes.ok) {
      errors.push(...linkRes.errors);
    }
  }
  if (input.worktreeSetupCommand !== undefined) {
    if (typeof input.worktreeSetupCommand !== 'string') {
      errors.push('worktreeSetupCommand must be a string.');
    } else if (input.worktreeSetupCommand.includes('\0')) {
      errors.push('worktreeSetupCommand must not contain NUL bytes.');
    } else if (input.worktreeSetupCommand.length > MAX_WORKTREE_SETUP_COMMAND_LENGTH) {
      errors.push(
        `worktreeSetupCommand must be at most ${MAX_WORKTREE_SETUP_COMMAND_LENGTH} characters.`,
      );
    }
  }
  if (input.shortTmpDirEnabled !== undefined && typeof input.shortTmpDirEnabled !== 'boolean') {
    errors.push('shortTmpDirEnabled must be a boolean.');
  }
  if (input.blockGitPush !== undefined && typeof input.blockGitPush !== 'boolean') {
    errors.push('blockGitPush must be a boolean.');
  }
  if (input.autoStartPanes !== undefined && typeof input.autoStartPanes !== 'boolean') {
    errors.push('autoStartPanes must be a boolean.');
  }
  if (input.trustRepoConfig !== undefined && typeof input.trustRepoConfig !== 'boolean') {
    errors.push('trustRepoConfig must be a boolean.');
  }
  if (input.verifyCommands !== undefined) {
    validateVerifyCommands(input.verifyCommands, errors);
  }
  if (input.squadTemplateId !== undefined && !isNonEmptyString(input.squadTemplateId)) {
    errors.push('squadTemplateId must be a non-empty string when provided.');
  }
  if (input.panes !== undefined) {
    validateWorkspacePanes(input.panes, errors);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as CreateWorkspaceRequest };
}

export function validateUpdateWorkspaceRequest(
  input: unknown,
): ValidationResult<UpdateWorkspaceRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (input.name !== undefined && !isNonEmptyString(input.name)) {
    errors.push('name must be a non-empty string.');
  }
  if (input.defaultBranch !== undefined && !isNonEmptyString(input.defaultBranch)) {
    errors.push('defaultBranch must be a non-empty string.');
  }
  if (
    input.worktreeBaseDir !== undefined &&
    input.worktreeBaseDir !== null &&
    typeof input.worktreeBaseDir !== 'string'
  ) {
    errors.push('worktreeBaseDir must be a string or null.');
  }
  if (input.worktreeEnabled !== undefined && typeof input.worktreeEnabled !== 'boolean') {
    errors.push('worktreeEnabled must be a boolean.');
  }
  if (input.worktreeLinkPaths !== undefined) {
    const linkRes = normalizeWorktreeLinkPaths(input.worktreeLinkPaths as readonly unknown[]);
    if (!linkRes.ok) {
      errors.push(...linkRes.errors);
    }
  }
  if (input.worktreeSetupCommand !== undefined && input.worktreeSetupCommand !== null) {
    if (typeof input.worktreeSetupCommand !== 'string') {
      errors.push('worktreeSetupCommand must be a string or null.');
    } else if (input.worktreeSetupCommand.includes('\0')) {
      errors.push('worktreeSetupCommand must not contain NUL bytes.');
    } else if (input.worktreeSetupCommand.length > MAX_WORKTREE_SETUP_COMMAND_LENGTH) {
      errors.push(
        `worktreeSetupCommand must be at most ${MAX_WORKTREE_SETUP_COMMAND_LENGTH} characters.`,
      );
    }
  }
  if (input.shortTmpDirEnabled !== undefined && typeof input.shortTmpDirEnabled !== 'boolean') {
    errors.push('shortTmpDirEnabled must be a boolean.');
  }
  if (input.blockGitPush !== undefined && typeof input.blockGitPush !== 'boolean') {
    errors.push('blockGitPush must be a boolean.');
  }
  if (input.maxReviewRounds !== undefined && !isPositiveInt(input.maxReviewRounds)) {
    errors.push('maxReviewRounds must be a positive integer.');
  }
  if (input.reviewMode !== undefined && !isReviewMode(input.reviewMode)) {
    errors.push(`reviewMode must be one of: ${REVIEW_MODES.join(', ')}.`);
  }
  if (input.mergeAuthority !== undefined && !isMergeAuthority(input.mergeAuthority)) {
    errors.push(`mergeAuthority must be one of: ${MERGE_AUTHORITIES.join(', ')}.`);
  }
  if (input.agentLanguage !== undefined && !isAgentLanguage(input.agentLanguage)) {
    errors.push(`agentLanguage must be one of: ${AGENT_LANGUAGES.join(', ')}.`);
  }
  if (input.projectGuidance !== undefined) {
    validatePromptGuidanceValue(input.projectGuidance, 'projectGuidance', errors, true);
  }
  if (input.inheritGlobalGuidance !== undefined && typeof input.inheritGlobalGuidance !== 'boolean') {
    errors.push('inheritGlobalGuidance must be a boolean.');
  }
  if (input.draftWaitMs !== undefined && !isNonNegativeInt(input.draftWaitMs)) {
    errors.push('draftWaitMs must be a non-negative integer.');
  }
  if (
    input.stallTimeoutMs !== undefined &&
    (typeof input.stallTimeoutMs !== 'number' ||
      !Number.isInteger(input.stallTimeoutMs) ||
      (input.stallTimeoutMs !== 0 && input.stallTimeoutMs < 1000))
  ) {
    errors.push('stallTimeoutMs must be 0 (disabled) or an integer >= 1000.');
  }
  validateAdvisorWatchdogFields(input, errors);
  if (input.verifyCommands !== undefined) {
    validateVerifyCommands(input.verifyCommands, errors);
  }
  if (input.autoStartPanes !== undefined && typeof input.autoStartPanes !== 'boolean') {
    errors.push('autoStartPanes must be a boolean.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as UpdateWorkspaceRequest };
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
  if (input.command !== undefined && typeof input.command !== 'string') {
    errors.push('command must be a string.');
  }
  if (input.permissionScope !== undefined && !isPanePermissionScope(input.permissionScope)) {
    errors.push(`permissionScope must be one of: ${PANE_PERMISSION_SCOPES.join(', ')}.`);
  }
  if (input.autoApprove !== undefined && typeof input.autoApprove !== 'boolean') {
    errors.push('autoApprove must be a boolean.');
  } else if (input.autoApprove === true) {
    const effectiveScope =
      input.permissionScope ??
      (input.role === 'review' || input.role === 'advisor' ? 'read-only' : 'workspace-write');
    if (effectiveScope === 'read-only') {
      errors.push('autoApprove cannot be enabled when permissionScope is "read-only".');
    }
  }
  if (input.args !== undefined && !isStringArray(input.args)) {
    errors.push('args must be an array of strings.');
  }
  if (input.model !== undefined && typeof input.model !== 'string') {
    errors.push('model must be a string.');
  }
  if (input.cwd !== undefined && typeof input.cwd !== 'string') {
    errors.push('cwd must be a string.');
  }
  if (input.env !== undefined && !isStringRecord(input.env)) {
    errors.push('env must be an object with string values.');
  }
  if (input.systemPrompt !== undefined && typeof input.systemPrompt !== 'string') {
    errors.push('systemPrompt must be a string.');
  }
  if (input.promptMode !== undefined && !isPanePromptMode(input.promptMode)) {
    errors.push(`promptMode must be one of: ${PANE_PROMPT_MODES.join(', ')}.`);
  }
  if (input.tab !== undefined && !isValidPaneTab(input.tab)) {
    errors.push(`tab must be a non-empty string of at most ${MAX_PANE_TAB_LENGTH} characters.`);
  }
  if (input.autoRestart !== undefined && typeof input.autoRestart !== 'boolean') {
    errors.push('autoRestart must be a boolean.');
  }
  if (input.persistent !== undefined && typeof input.persistent !== 'boolean') {
    errors.push('persistent must be a boolean.');
  }
  if (input.order !== undefined && !isNonNegativeInt(input.order)) {
    errors.push('order must be a non-negative integer.');
  }
  if (input.startImmediately !== undefined && typeof input.startImmediately !== 'boolean') {
    errors.push('startImmediately must be a boolean.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as CreatePaneRequest };
}

export function validateUpdatePaneRequest(input: unknown): ValidationResult<UpdatePaneRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (input.name !== undefined && !isNonEmptyString(input.name)) {
    errors.push('name must be a non-empty string.');
  }
  if (input.role !== undefined && !isPaneRole(input.role)) {
    errors.push(`role must be one of: ${PANE_ROLES.join(', ')}.`);
  }
  if (input.adapterId !== undefined && !isNonEmptyString(input.adapterId)) {
    errors.push('adapterId must be a non-empty string.');
  }
  if (input.command !== undefined && input.command !== null && typeof input.command !== 'string') {
    errors.push('command must be a string or null.');
  }
  if (input.args !== undefined && input.args !== null && !isStringArray(input.args)) {
    errors.push('args must be an array of strings or null.');
  }
  if (input.model !== undefined && input.model !== null && typeof input.model !== 'string') {
    errors.push('model must be a string or null.');
  }
  if (input.cwd !== undefined && input.cwd !== null && typeof input.cwd !== 'string') {
    errors.push('cwd must be a string or null.');
  }
  if (input.env !== undefined && input.env !== null && !isStringRecord(input.env)) {
    errors.push('env must be an object with string values or null.');
  }
  if (input.systemPrompt !== undefined && input.systemPrompt !== null && typeof input.systemPrompt !== 'string') {
    errors.push('systemPrompt must be a string or null.');
  }
  if (input.promptMode !== undefined && !isPanePromptMode(input.promptMode)) {
    errors.push(`promptMode must be one of: ${PANE_PROMPT_MODES.join(', ')}.`);
  }
  if (input.tab !== undefined && input.tab !== null && !isValidPaneTab(input.tab)) {
    errors.push(
      `tab must be a non-empty string of at most ${MAX_PANE_TAB_LENGTH} characters or null.`,
    );
  }
  if (input.permissionScope !== undefined && !isPanePermissionScope(input.permissionScope)) {
    errors.push(`permissionScope must be one of: ${PANE_PERMISSION_SCOPES.join(', ')}.`);
  }
  if (input.autoApprove !== undefined && typeof input.autoApprove !== 'boolean') {
    errors.push('autoApprove must be a boolean.');
  } else if (input.permissionScope === 'read-only' && input.autoApprove === true) {
    errors.push('autoApprove cannot be enabled when permissionScope is "read-only".');
  }
  if (input.autoRestart !== undefined && typeof input.autoRestart !== 'boolean') {
    errors.push('autoRestart must be a boolean.');
  }
  if (input.persistent !== undefined && typeof input.persistent !== 'boolean') {
    errors.push('persistent must be a boolean.');
  }
  if (input.order !== undefined && !isNonNegativeInt(input.order)) {
    errors.push('order must be a non-negative integer.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as UpdatePaneRequest };
}

export function validateResolveCommandsRequest(
  input: unknown,
): ValidationResult<ResolveCommandsRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  if (!Array.isArray(input.commands) || input.commands.length === 0) {
    return { ok: false, errors: ['commands must be a non-empty string array.'] };
  }
  if (input.commands.length > 64) {
    return { ok: false, errors: ['commands must contain at most 64 entries.'] };
  }
  const commands: string[] = [];
  for (const [index, entry] of input.commands.entries()) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      return {
        ok: false,
        errors: [`commands[${index}] must be a non-empty string.`],
      };
    }
    if (entry.length > 4096) {
      return { ok: false, errors: [`commands[${index}] is too long.`] };
    }
    commands.push(entry.trim());
  }
  return { ok: true, data: { commands } };
}

export function validateUpdateCollaborationPreferencesRequest(
  input: unknown,
): ValidationResult<UpdateCollaborationPreferencesRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (input.collaborationGuidance === undefined) {
    errors.push('collaborationGuidance is required.');
  } else {
    validatePromptGuidanceValue(input.collaborationGuidance, 'collaborationGuidance', errors);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as UpdateCollaborationPreferencesRequest };
}

function validateExpectedRecipient(value: unknown, errors: string[], field = 'expectedRecipient') {
  if (value === undefined) return;
  if (!isRecord(value) || !isPaneRole(value.role) || !isNonEmptyString(value.adapterId)) {
    errors.push(`${field} must specify a role and adapterId.`);
  }
}

export function validateSendPaneMessageRequest(
  input: unknown,
): ValidationResult<SendPaneMessageRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  validateExpectedRecipient(input.expectedRecipient, errors);
  const hasAttachments = Array.isArray(input.attachments) && input.attachments.length > 0;
  if (typeof input.text !== 'string' || (input.text.length === 0 && !hasAttachments)) {
    errors.push('text must be a non-empty string (unless attachments are provided).');
  }
  if (input.attachments !== undefined) {
    validateTaskAttachments(input.attachments, errors);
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
  if (input.allowWhenBlocked !== undefined && typeof input.allowWhenBlocked !== 'boolean') {
    errors.push('allowWhenBlocked must be a boolean.');
  }
  if (input.waitForIdle !== undefined && typeof input.waitForIdle !== 'boolean') {
    errors.push('waitForIdle must be a boolean.');
  }
  if (input.queueIfStopped !== undefined && typeof input.queueIfStopped !== 'boolean') {
    errors.push('queueIfStopped must be a boolean.');
  }
  if (input.deliveryMode !== undefined && !isPaneDeliveryMode(input.deliveryMode)) {
    errors.push(`deliveryMode must be one of: ${PANE_DELIVERY_MODES.join(', ')}.`);
  }
  if (input.fromPaneId !== undefined && !isNonEmptyString(input.fromPaneId)) {
    errors.push('fromPaneId must be a non-empty string.');
  }
  if (input.taskId !== undefined && !isNonEmptyString(input.taskId)) {
    errors.push('taskId must be a non-empty string.');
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
  if (input.conclusion !== undefined && !isValidTaskConclusion(input.conclusion)) {
    errors.push(`conclusion must be a string of at most ${MAX_TASK_CONCLUSION_LENGTH} characters.`);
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
  if (input.labels !== undefined && !isStringArray(input.labels)) {
    errors.push('labels must be an array of strings.');
  }
  if (input.attachments !== undefined) {
    validateTaskAttachments(input.attachments, errors);
  }
  if (input.assignedPaneId !== undefined && !isNonEmptyString(input.assignedPaneId)) {
    errors.push('assignedPaneId must be a non-empty string.');
  }
  if (input.maxReviewRounds !== undefined && !isPositiveInt(input.maxReviewRounds)) {
    errors.push('maxReviewRounds must be a positive integer.');
  }
  if (input.requireReview !== undefined && typeof input.requireReview !== 'boolean') {
    errors.push('requireReview must be a boolean.');
  }
  if (input.requireVerification !== undefined && typeof input.requireVerification !== 'boolean') {
    errors.push('requireVerification must be a boolean.');
  }
  if (input.metadata !== undefined && !isRecord(input.metadata)) {
    errors.push('metadata must be a JSON object.');
  } else if (isRecord(input.metadata)) {
    for (const key of PROTECTED_TASK_METADATA_KEYS) {
      if (Object.prototype.hasOwnProperty.call(input.metadata, key)) {
        errors.push(`metadata.${key} is managed internally and cannot be supplied on task creation.`);
      }
    }
  }
  if (input.clientRequestId !== undefined && !isClientRequestId(input.clientRequestId)) {
    errors.push(`clientRequestId must be a non-empty token of at most ${MAX_CLIENT_REQUEST_ID_LENGTH} characters without whitespace.`);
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
  if (
    input.conclusion !== undefined &&
    input.conclusion !== null &&
    !isValidTaskConclusion(input.conclusion)
  ) {
    errors.push(
      `conclusion must be a string of at most ${MAX_TASK_CONCLUSION_LENGTH} characters or null.`,
    );
  }
  if (input.status !== undefined && !isTaskStatus(input.status)) {
    errors.push(`status must be one of the 5 Kanban states: ${KANBAN_COLUMNS.join(', ')}.`);
  }
  if (input.priority !== undefined && !isTaskPriority(input.priority)) {
    errors.push(`priority must be one of: ${TASK_PRIORITIES.join(', ')}.`);
  }
  if (input.labels !== undefined && !isStringArray(input.labels)) {
    errors.push('labels must be an array of strings.');
  }
  if (input.attachments !== undefined) {
    validateTaskAttachments(input.attachments, errors);
  }
  if (input.archived !== undefined && typeof input.archived !== 'boolean') {
    errors.push('archived must be a boolean.');
  }
  if (
    input.assignedPaneId !== undefined &&
    input.assignedPaneId !== null &&
    typeof input.assignedPaneId !== 'string'
  ) {
    errors.push('assignedPaneId must be a string or null.');
  }
  if (
    input.branchName !== undefined &&
    input.branchName !== null &&
    typeof input.branchName !== 'string'
  ) {
    errors.push('branchName must be a string or null.');
  }
  if (
    input.worktreePath !== undefined &&
    input.worktreePath !== null &&
    typeof input.worktreePath !== 'string'
  ) {
    errors.push('worktreePath must be a string or null.');
  }
  if (input.maxReviewRounds !== undefined && !isPositiveInt(input.maxReviewRounds)) {
    errors.push('maxReviewRounds must be a positive integer.');
  }
  if (input.requireReview !== undefined && typeof input.requireReview !== 'boolean') {
    errors.push('requireReview must be a boolean.');
  }
  if (input.requireVerification !== undefined && typeof input.requireVerification !== 'boolean') {
    errors.push('requireVerification must be a boolean.');
  }
  if (input.metadata !== undefined && input.metadata !== null && !isRecord(input.metadata)) {
    errors.push('metadata must be a JSON object or null.');
  } else if (isRecord(input.metadata)) {
    for (const key of PROTECTED_TASK_METADATA_KEYS) {
      if (Object.prototype.hasOwnProperty.call(input.metadata, key)) {
        errors.push(`metadata.${key} is managed internally and cannot be modified via PATCH.`);
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  const publicWritableFields = [
    'title',
    'description',
    'conclusion',
    'status',
    'priority',
    'labels',
    'attachments',
    'archived',
    'assignedPaneId',
    'branchName',
    'worktreePath',
    'maxReviewRounds',
    'requireReview',
    'requireVerification',
    'metadata',
  ] as const;
  const sanitized: Record<string, unknown> = {};
  for (const field of publicWritableFields) {
    if (Object.prototype.hasOwnProperty.call(input, field)) sanitized[field] = input[field];
  }
  return { ok: true, data: sanitized as unknown as UpdateTaskRequest };
}

export function validateScheduleExternalPrReviewRequest(input: unknown): ValidationResult<ExternalPrRef> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const identity = parseExternalPrUrl(input.url);
  if (!identity) {
    return { ok: false, errors: ['url must be a standard https://github.com/<owner>/<repo>/pull/<number> link.'] };
  }
  const headSha = normalizeExternalPrHeadSha(input.headSha);
  if (input.headSha !== undefined && !headSha) {
    return { ok: false, errors: ['headSha must contain 7 to 40 hexadecimal characters.'] };
  }
  const { title, author, draft, observedAt } = input;
  if (observedAt !== undefined && (
    typeof observedAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(observedAt) ||
    !Number.isFinite(Date.parse(observedAt))
  )) {
    return { ok: false, errors: ['observedAt must be a valid ISO timestamp with a time zone.'] };
  }
  if (title !== undefined && (typeof title !== 'string' || title.length > MAX_PR_TITLE_LENGTH)) {
    return { ok: false, errors: [`title must be a string of at most ${MAX_PR_TITLE_LENGTH} characters.`] };
  }
  if (author !== undefined && (typeof author !== 'string' || author.length > MAX_PR_TITLE_LENGTH)) {
    return { ok: false, errors: [`author must be a string of at most ${MAX_PR_TITLE_LENGTH} characters.`] };
  }
  if (draft !== undefined && typeof draft !== 'boolean') {
    return { ok: false, errors: ['draft must be a boolean.'] };
  }
  const data: ExternalPrRef = { ...identity };
  if (headSha) data.headSha = headSha;
  if (observedAt !== undefined) data.observedAt = observedAt;
  if (title?.trim()) data.title = title.trim();
  if (author?.trim()) data.author = author.trim();
  if (draft !== undefined) data.draft = draft;
  return { ok: true, data };
}

export function validateExternalPrActionRequest(input: unknown): ValidationResult<ExternalPrActionRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const { action, confirmHumanApproval } = input;
  if (action === 'mark_done') return { ok: true, data: { action } };
  if (action !== 'request_changes' && action !== 'merge') {
    return { ok: false, errors: ['action must be request_changes, merge, or mark_done.'] };
  }
  if (confirmHumanApproval !== true) {
    return { ok: false, errors: ['confirmHumanApproval must be true.'] };
  }

  // The daemon compares the submitted SHA with the locked task binding and reports a conflict.
  const headSha = typeof input.headSha === 'string' ? input.headSha : '';
  if (action === 'request_changes') {
    const comment = typeof input.comment === 'string' ? input.comment : '';
    if (!comment.trim() || comment.length > MAX_EXTERNAL_PR_COMMENT_LENGTH || comment.includes('\0')) {
      return { ok: false, errors: [`Provide a non-empty review comment of at most ${MAX_EXTERNAL_PR_COMMENT_LENGTH} characters without NUL bytes.`] };
    }
    return { ok: true, data: { action, confirmHumanApproval, headSha, comment } };
  }
  const strategy = EXTERNAL_PR_MERGE_STRATEGIES.find((option) => option === input.strategy);
  if (!strategy) return { ok: false, errors: ['strategy must be merge, squash, or rebase.'] };
  return { ok: true, data: { action, confirmHumanApproval, headSha, strategy } };
}

export function validateTransferTaskRequest(input: unknown): ValidationResult<TransferTaskRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const { targetWorkspaceId, dispatchToAdvisor } = input;
  if (!isNonEmptyString(targetWorkspaceId)) {
    return { ok: false, errors: ['targetWorkspaceId must be a non-empty string.'] };
  }
  if (dispatchToAdvisor !== undefined && typeof dispatchToAdvisor !== 'boolean') {
    return { ok: false, errors: ['dispatchToAdvisor must be a boolean.'] };
  }
  return { ok: true, data: { targetWorkspaceId: targetWorkspaceId.trim(), dispatchToAdvisor } };
}

export function validateCreateHandoffRequest(
  input: unknown,
): ValidationResult<CreateHandoffRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  validateExpectedRecipient(input.expectedRecipient, errors);
  if (input.creationRequestId !== undefined && (input.kind !== 'assign' || !isClientRequestId(input.creationRequestId))) {
    errors.push('creationRequestId must be a valid request ID for an initial assignment.');
  }
  if (!isNonEmptyString(input.toPaneId)) errors.push('toPaneId must be a non-empty string.');
  if (!isHandoffKind(input.kind)) {
    errors.push(`kind must be one of: ${HANDOFF_KINDS.join(', ')}.`);
  }
  const hasAttachments = Array.isArray(input.attachments) && input.attachments.length > 0;
  if (typeof input.message !== 'string' || (input.message.trim().length === 0 && !hasAttachments)) {
    errors.push('message must be a non-empty string (unless attachments are provided).');
  }
  if (input.attachments !== undefined) {
    validateTaskAttachments(input.attachments, errors);
  }
  if (input.fromPaneId !== undefined && !isNonEmptyString(input.fromPaneId)) {
    errors.push('fromPaneId must be a non-empty string.');
  }
  if (input.respectDraftShield !== undefined && typeof input.respectDraftShield !== 'boolean') {
    errors.push('respectDraftShield must be a boolean.');
  }
  if (input.allowWhenBlocked !== undefined && typeof input.allowWhenBlocked !== 'boolean') {
    errors.push('allowWhenBlocked must be a boolean.');
  }
  if (input.waitForIdle !== undefined && typeof input.waitForIdle !== 'boolean') {
    errors.push('waitForIdle must be a boolean.');
  }
  if (input.queueIfStopped !== undefined && typeof input.queueIfStopped !== 'boolean') {
    errors.push('queueIfStopped must be a boolean.');
  }
  if (input.deliveryMode !== undefined && !isPaneDeliveryMode(input.deliveryMode)) {
    errors.push(`deliveryMode must be one of: ${PANE_DELIVERY_MODES.join(', ')}.`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as CreateHandoffRequest };
}

export function validateRecordDecisionRequest(
  input: unknown,
): ValidationResult<RecordDecisionRequest> {
  if (!isRecord(input)) return { ok: false, errors: ['Request body must be a JSON object.'] };
  const errors: string[] = [];
  const rawScope = input.scope ?? input.reviewScope;
  const rawVerification =
    input.verification ??
    input.verificationDecision ??
    (typeof input.verificationRequired === 'boolean'
      ? (input.verificationRequired ? 'required' : 'not_required')
      : undefined);
  let verification: unknown = rawVerification;
  if (verification === 'none' || verification === 'waived' || verification === 'skip') verification = 'not_required';
  if (verification === 'require' || verification === 'run') verification = 'required';
  const rationale = input.rationale ?? input.reason;
  const headSha = input.headSha ?? input.sha;
  const adjudication = input.adjudication ?? input.note;
  const reusedEvidence = input.reusedEvidence ?? input.reuse;
  if (typeof rawScope !== 'string' || !(TASK_REVIEW_SCOPES as readonly string[]).includes(rawScope)) {
    errors.push(`scope must be one of: ${TASK_REVIEW_SCOPES.join(', ')}.`);
  }
  if (
    typeof verification !== 'string' ||
    !(TASK_VERIFICATION_DECISIONS as readonly string[]).includes(verification)
  ) {
    errors.push(`verification must be one of: ${TASK_VERIFICATION_DECISIONS.join(', ')}.`);
  }
  if (!isNonEmptyString(rationale)) errors.push('rationale must be a non-empty string.');
  if (headSha !== undefined && !isGitSha(headSha)) {
    errors.push('headSha must be a 7-40 character hex Git SHA.');
  }
  if (adjudication !== undefined && typeof adjudication !== 'string') {
    errors.push('adjudication must be a string.');
  }
  if (reusedEvidence !== undefined) {
    if (!isStringArray(reusedEvidence) || reusedEvidence.some((item) => !item.trim())) {
      errors.push('reusedEvidence must be an array of non-empty strings.');
    }
  }
  if (input.callerPaneId !== undefined && !isNonEmptyString(input.callerPaneId)) {
    errors.push('callerPaneId must be a non-empty string.');
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    data: {
      scope: rawScope as RecordDecisionRequest['scope'],
      verification: verification as RecordDecisionRequest['verification'],
      rationale: rationale as string,
      ...(headSha !== undefined ? { headSha: headSha as string } : {}),
      ...(adjudication !== undefined ? { adjudication: adjudication as string } : {}),
      ...(reusedEvidence !== undefined ? { reusedEvidence: reusedEvidence as string[] } : {}),
      ...(typeof input.callerPaneId === 'string' && input.callerPaneId.trim() ? { callerPaneId: input.callerPaneId } : {}),
    },
  };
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
  if (input.clientRequestId !== undefined && !isSubmissionId(input.clientRequestId)) {
    errors.push('clientRequestId must be 1-128 letters, digits, underscores or hyphens.');
  }
  validateExpectedRecipient(input.expectedReviewer, errors, 'expectedReviewer');
  if (input.expectedVerdictRevision !== undefined && input.expectedVerdictRevision !== null &&
      !isClientRequestId(input.expectedVerdictRevision)) {
    errors.push('expectedVerdictRevision must be a revision ID or null.');
  }
  if (input.expectedAssigneeId !== undefined && input.expectedAssigneeId !== null && !isNonEmptyString(input.expectedAssigneeId)) {
    errors.push('expectedAssigneeId must be a non-empty string or null.');
  }
  validateExpectedRecipient(input.expectedRecipient, errors);
  for (const field of ['waitForIdle', 'queueIfStopped'] as const) {
    if (input[field] !== undefined && typeof input[field] !== 'boolean') errors.push(`${field} must be a boolean.`);
  }
  if ((input.notifyPaneId !== undefined || input.expectedRecipient !== undefined ||
       input.waitForIdle || input.queueIfStopped) && !isNonEmptyString(input.notifyPaneId)) {
    errors.push('notifyPaneId must be a non-empty string when specifying a recipient.');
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
  if (input.requireCurrentHead !== undefined && (typeof input.requireCurrentHead !== 'boolean' || (input.requireCurrentHead && !isGitSha(input.headSha)))) {
    errors.push('requireCurrentHead requires an explicit headSha.');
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
  if (input.expectedTargetBranch !== undefined || input.expectedTargetSha !== undefined) {
    if (!isNonEmptyString(input.expectedTargetBranch) || typeof input.expectedTargetSha !== 'string' || !/^[a-fA-F0-9]{40}$/.test(input.expectedTargetSha)) {
      errors.push('Supply the preview target branch and full target SHA together.');
    }
  }
  if (
    input.confirmHumanApproval !== undefined &&
    typeof input.confirmHumanApproval !== 'boolean'
  ) {
    errors.push('confirmHumanApproval must be a boolean.');
  }
  if (input.callerPaneId !== undefined && !isNonEmptyString(input.callerPaneId)) {
    errors.push('callerPaneId must be a non-empty string.');
  }
  if (input.strategy !== undefined && !isMergeStrategy(input.strategy)) {
    errors.push(`strategy must be one of: ${MERGE_STRATEGIES.join(', ')}.`);
  }
  if (input.cleanupWorktree !== undefined && typeof input.cleanupWorktree !== 'boolean') {
    errors.push('cleanupWorktree must be a boolean.');
  }
  let normalizedCommitMessage: string | undefined;
  if (input.commitMessage !== undefined) {
    if (typeof input.commitMessage !== 'string') {
      errors.push('commitMessage must be a string.');
    } else {
      const checked = normalizeCustomMergeCommitMessage(input.commitMessage);
      if (!checked.ok) {
        errors.push(`${checked.error}.`);
      } else {
        normalizedCommitMessage = checked.message;
      }
    }
  }
  if (input.allowUnverified !== undefined && typeof input.allowUnverified !== 'boolean') {
    errors.push('allowUnverified must be a boolean.');
  }
  if (input.allowUnverifiedSha !== undefined && typeof input.allowUnverifiedSha !== 'boolean') {
    errors.push('allowUnverifiedSha must be a boolean.');
  }

  if (errors.length > 0) return { ok: false, errors };
  const data: MergeTaskRequest =
    normalizedCommitMessage !== undefined
      ? { ...(input as unknown as MergeTaskRequest), commitMessage: normalizedCommitMessage }
      : (input as unknown as MergeTaskRequest);
  return { ok: true, data };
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
  if (input.diffMode !== undefined && !isPatrolDiffMode(input.diffMode)) {
    errors.push(`diffMode must be one of: ${PATROL_DIFF_MODES.join(', ')}.`);
  }
  if (!isPositiveInt(input.intervalSeconds) || input.intervalSeconds < 5) {
    errors.push('intervalSeconds must be an integer >= 5.');
  }
  if (input.kind === 'command' && !isNonEmptyString(input.command)) {
    errors.push('command is required when kind is "command".');
  }
  if (input.kind === 'http_poll' && !isNonEmptyString(input.url)) {
    errors.push('url is required when kind is "http_poll".');
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    errors.push('enabled must be a boolean.');
  }
  if (input.targetPaneId !== undefined && typeof input.targetPaneId !== 'string') {
    errors.push('targetPaneId must be a string.');
  }
  if (input.createTaskOnTrigger !== undefined && typeof input.createTaskOnTrigger !== 'boolean') {
    errors.push('createTaskOnTrigger must be a boolean.');
  }
  if (input.wakePaneOnTrigger !== undefined && typeof input.wakePaneOnTrigger !== 'boolean') {
    errors.push('wakePaneOnTrigger must be a boolean.');
  }
  if (input.promptTemplate !== undefined && typeof input.promptTemplate !== 'string') {
    errors.push('promptTemplate must be a string.');
  }
  if (input.dedupWindowSeconds !== undefined && !isNonNegativeInt(input.dedupWindowSeconds)) {
    errors.push('dedupWindowSeconds must be a non-negative integer.');
  }
  if (input.timeoutMs !== undefined && !isPositiveInt(input.timeoutMs)) {
    errors.push('timeoutMs must be a positive integer (> 0).');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as CreatePatrolRequest };
}

export function validateUpdatePatrolRequest(
  input: unknown,
): ValidationResult<UpdatePatrolRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  if (input.name !== undefined && !isNonEmptyString(input.name)) {
    errors.push('name must be a non-empty string.');
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    errors.push('enabled must be a boolean.');
  }
  if (input.diffMode !== undefined && !isPatrolDiffMode(input.diffMode)) {
    errors.push(`diffMode must be one of: ${PATROL_DIFF_MODES.join(', ')}.`);
  }
  if (
    input.intervalSeconds !== undefined &&
    (!isPositiveInt(input.intervalSeconds) || input.intervalSeconds < 5)
  ) {
    errors.push('intervalSeconds must be an integer >= 5.');
  }
  if (input.command !== undefined && input.command !== null && typeof input.command !== 'string') {
    errors.push('command must be a string or null.');
  }
  if (input.url !== undefined && input.url !== null && typeof input.url !== 'string') {
    errors.push('url must be a string or null.');
  }
  if (
    input.targetPaneId !== undefined &&
    input.targetPaneId !== null &&
    typeof input.targetPaneId !== 'string'
  ) {
    errors.push('targetPaneId must be a string or null.');
  }
  if (input.createTaskOnTrigger !== undefined && typeof input.createTaskOnTrigger !== 'boolean') {
    errors.push('createTaskOnTrigger must be a boolean.');
  }
  if (input.wakePaneOnTrigger !== undefined && typeof input.wakePaneOnTrigger !== 'boolean') {
    errors.push('wakePaneOnTrigger must be a boolean.');
  }
  if (
    input.promptTemplate !== undefined &&
    input.promptTemplate !== null &&
    typeof input.promptTemplate !== 'string'
  ) {
    errors.push('promptTemplate must be a string or null.');
  }
  if (input.dedupWindowSeconds !== undefined && !isNonNegativeInt(input.dedupWindowSeconds)) {
    errors.push('dedupWindowSeconds must be a non-negative integer.');
  }
  if (
    input.timeoutMs !== undefined &&
    input.timeoutMs !== null &&
    !isPositiveInt(input.timeoutMs)
  ) {
    errors.push('timeoutMs must be a positive integer (> 0) or null.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as UpdatePatrolRequest };
}

export function validateRunPatrolRequest(input: unknown): ValidationResult<RunPatrolRequest> {
  if (!isRecord(input)) return { ok: false, errors: ['Request body must be an object.'] };
  if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') {
    return { ok: false, errors: ['dryRun must be a boolean.'] };
  }
  return { ok: true, data: { dryRun: input.dryRun } };
}

export function isPatrolDryRunResponse(input: unknown): input is PatrolDryRunResponse {
  if (!isRecord(input) || !isRecord(input.preview)) return false;
  const { wouldTrigger, outcome, reason, exitCode, durationMs, checkedAt, error, outputSnippet, outputHash } = input.preview;
  return (
    typeof wouldTrigger === 'boolean' &&
    isPatrolOutcome(outcome) &&
    typeof reason === 'string' && (PATROL_DRY_RUN_REASONS as readonly string[]).includes(reason) &&
    (exitCode === null || (typeof exitCode === 'number' && Number.isInteger(exitCode))) &&
    typeof durationMs === 'number' && Number.isFinite(durationMs) &&
    typeof checkedAt === 'string' && Number.isFinite(Date.parse(checkedAt)) &&
    (error === undefined || typeof error === 'string') &&
    (outputSnippet === undefined || typeof outputSnippet === 'string') &&
    (outputHash === undefined || typeof outputHash === 'string')
  );
}

// --- Outbound Webhook Validation & SSRF Host Guards ---

// eslint-disable-next-line no-control-regex
const WEBHOOK_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TELEGRAM_BOT_TOKEN_PATH_RE = /\/bot\d+:[A-Za-z0-9_-]+/gi;
const SLACK_WEBHOOK_PATH_RE = /\/services\/[^/?#\s]+\/[^/?#\s]+\/[^/?#\s]+/gi;
const DISCORD_WEBHOOK_PATH_RE = /(\/api(?:\/v\d+)?\/webhooks\/[^/?#\s]+)\/[^/?#\s]+/gi;
const FEISHU_WEBHOOK_PATH_RE = /(\/open-apis\/bot\/v\d+\/hook)\/[^/?#\s]+/gi;
const URL_EMBEDDED_CRED_RE = /^https?:\/\/[^/?#]*@/;
const BLOCKED_LOCAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

export function isWebhookTemplate(value: unknown): value is WebhookTemplate {
  return typeof value === 'string' && (WEBHOOK_TEMPLATES as readonly string[]).includes(value);
}

/**
 * Masks sensitive path tokens in Telegram, Slack, Discord, and Feishu/Lark webhook URLs
 * as well as embedded HTTP basic-auth credentials, while leaving generic URLs untouched.
 */
export function maskSensitiveWebhookUrl(rawUrl: string): string {
  if (!rawUrl) return rawUrl;
  return rawUrl
    .replace(TELEGRAM_BOT_TOKEN_PATH_RE, '/bot<redacted>')
    .replace(SLACK_WEBHOOK_PATH_RE, '/services/<redacted>')
    .replace(DISCORD_WEBHOOK_PATH_RE, '$1/<redacted>')
    .replace(FEISHU_WEBHOOK_PATH_RE, '$1/<redacted>')
    .replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1<redacted>@');
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPrivateOrLocalIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 (this network / unspecified)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Groups(rawIp: string): number[] | null {
  const withoutZone = rawIp.split('%')[0] ?? rawIp;
  if (!withoutZone.includes(':')) return null;

  const doubleColonParts = withoutZone.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segment: string, allowIpv4Tail: boolean): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (allowIpv4Tail && i === tokens.length - 1 && token.includes('.')) {
        const ipv4 = parseIpv4Octets(token);
        if (!ipv4) return null;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0]!, true);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegmentList(doubleColonParts[0]!, false);
  const tail = parseSegmentList(doubleColonParts[1]!, true);
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function isPrivateOrLocalIpv6Groups(g: readonly number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const firstSixZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  // :: (unspecified) and ::1 (loopback)
  if (firstSixZero && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
  // Deprecated IPv4-compatible IPv6 (::a.b.c.d)
  if (firstSixZero) {
    return isPrivateOrLocalIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // IPv4-mapped IPv6 (::ffff:a.b.c.d)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateOrLocalIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // IPv4-translated IPv6 (::ffff:0:a.b.c.d)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateOrLocalIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // NAT64 well-known prefix (64:ff9b::/96)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPrivateOrLocalIpv4Octets(g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff);
  }
  // 6to4 (2002::/16 embeds IPv4 in g1..g2)
  if (g0 === 0x2002) {
    return isPrivateOrLocalIpv4Octets(g1 >> 8, g1 & 0xff, g2 >> 8, g2 & 0xff);
  }
  // Unique Local Addresses (fc00::/7)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // Link-Local (fe80::/10)
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // Deprecated Site-Local (fec0::/10)
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // Multicast (ff00::/8)
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Returns true if the supplied IPv4 or IPv6 literal belongs to loopback, private,
 * link-local, metadata, CGNAT, multicast, or unspecified address ranges.
 */
export function isPrivateOrLocalIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!cleaned) return true;
  const v4 = parseIpv4Octets(cleaned);
  if (v4) {
    return isPrivateOrLocalIpv4Octets(v4[0], v4[1], v4[2], v4[3]);
  }
  const v6 = parseIpv6Groups(cleaned);
  if (v6) {
    return isPrivateOrLocalIpv6Groups(v6);
  }
  return false;
}

/**
 * Returns true if a hostname or IP literal targets localhost, loopback, link-local,
 * cloud metadata, or private networks.
 */
export function isPrivateOrLocalHost(rawHostname: string): boolean {
  const normalized = rawHostname
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  if (!normalized) return true;
  if (BLOCKED_LOCAL_HOSTNAMES.has(normalized) || normalized.endsWith('.localhost')) {
    return true;
  }
  return isPrivateOrLocalIp(normalized);
}

export function validateWebhookUrl(
  rawUrl: unknown,
  options: { allowPrivateHost?: boolean } = {},
): ValidationResult<URL> {
  if (typeof rawUrl !== 'string') {
    return { ok: false, errors: ['url must be a non-empty string.'] };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, errors: ['url must be a non-empty string.'] };
  }
  if (trimmed.length > MAX_WEBHOOK_URL_LENGTH) {
    return { ok: false, errors: [`url must be at most ${MAX_WEBHOOK_URL_LENGTH} characters.`] };
  }
  if (WEBHOOK_CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) {
    return { ok: false, errors: ['url must not contain control characters or whitespace.'] };
  }
  if (URL_EMBEDDED_CRED_RE.test(trimmed)) {
    return { ok: false, errors: ['url must not contain embedded user:pass credentials.'] };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, errors: ['url must be a valid http:// or https:// URL.'] };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, errors: ['url protocol must be http: or https:.'] };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, errors: ['url must not contain embedded user:pass credentials.'] };
  }
  if (!parsed.hostname) {
    return { ok: false, errors: ['url must include a valid hostname.'] };
  }
  if (options.allowPrivateHost !== true && isPrivateOrLocalHost(parsed.hostname)) {
    return {
      ok: false,
      errors: [
        'url targets a loopback, private, link-local, or metadata host (enable allowPrivateHost explicitly to allow internal endpoints).',
      ],
    };
  }
  return { ok: true, data: parsed };
}

export function validateCreateWebhookRequest(
  input: unknown,
): ValidationResult<CreateWebhookRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];

  if (!isNonEmptyString(input.name)) {
    errors.push('name must be a non-empty string.');
  } else if (input.name.trim().length > MAX_WEBHOOK_NAME_LENGTH) {
    errors.push(`name must be at most ${MAX_WEBHOOK_NAME_LENGTH} characters.`);
  } else if (WEBHOOK_CONTROL_CHAR_RE.test(input.name)) {
    errors.push('name must not contain control characters.');
  }

  if (input.allowPrivateHost !== undefined && typeof input.allowPrivateHost !== 'boolean') {
    errors.push('allowPrivateHost must be a boolean.');
  }
  const allowPrivateHost = input.allowPrivateHost === true;

  const urlCheck = validateWebhookUrl(input.url, { allowPrivateHost });
  if (!urlCheck.ok) {
    errors.push(...urlCheck.errors);
  }

  const template: WebhookTemplate =
    input.template === undefined
      ? 'generic'
      : isWebhookTemplate(input.template)
        ? input.template
        : 'generic';
  if (input.template !== undefined && !isWebhookTemplate(input.template)) {
    errors.push(`template must be one of: ${WEBHOOK_TEMPLATES.join(', ')}.`);
  }

  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    errors.push('enabled must be a boolean.');
  }

  if (input.alertKinds !== undefined) {
    if (!Array.isArray(input.alertKinds) || !input.alertKinds.every((k) => isAlertKind(k))) {
      errors.push(`alertKinds must be an array of: ${ALERT_KINDS.join(', ')}.`);
    }
  }

  if (
    input.workspaceId !== undefined &&
    input.workspaceId !== null &&
    (typeof input.workspaceId !== 'string' || WEBHOOK_CONTROL_CHAR_RE.test(input.workspaceId))
  ) {
    errors.push('workspaceId must be a string or null.');
  }

  if (input.chatId !== undefined && input.chatId !== null) {
    if (typeof input.chatId !== 'string') {
      errors.push('chatId must be a string or null.');
    } else if (input.chatId.trim().length > MAX_WEBHOOK_CHAT_ID_LENGTH) {
      errors.push(`chatId must be at most ${MAX_WEBHOOK_CHAT_ID_LENGTH} characters.`);
    } else if (WEBHOOK_CONTROL_CHAR_RE.test(input.chatId)) {
      errors.push('chatId must not contain control characters.');
    }
  }
  if (
    template === 'telegram' &&
    (typeof input.chatId !== 'string' || input.chatId.trim().length === 0)
  ) {
    errors.push('chatId is required when template is "telegram".');
  }

  if (input.secret !== undefined && input.secret !== null) {
    if (typeof input.secret !== 'string') {
      errors.push('secret must be a string or null.');
    } else if (input.secret.length > MAX_WEBHOOK_SECRET_LENGTH) {
      errors.push(`secret must be at most ${MAX_WEBHOOK_SECRET_LENGTH} characters.`);
    } else if (WEBHOOK_CONTROL_CHAR_RE.test(input.secret)) {
      errors.push('secret must not contain control characters.');
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as CreateWebhookRequest };
}

export function validateUpdateWebhookRequest(
  input: unknown,
): ValidationResult<UpdateWebhookRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];

  if (input.name !== undefined) {
    if (!isNonEmptyString(input.name)) {
      errors.push('name must be a non-empty string.');
    } else if (input.name.trim().length > MAX_WEBHOOK_NAME_LENGTH) {
      errors.push(`name must be at most ${MAX_WEBHOOK_NAME_LENGTH} characters.`);
    } else if (WEBHOOK_CONTROL_CHAR_RE.test(input.name)) {
      errors.push('name must not contain control characters.');
    }
  }

  if (input.allowPrivateHost !== undefined && typeof input.allowPrivateHost !== 'boolean') {
    errors.push('allowPrivateHost must be a boolean.');
  }

  if (input.url !== undefined) {
    // Syntax/protocol/credential validation here; merged allowPrivateHost SSRF check also runs in DaemonStore.updateWebhookTarget
    const urlCheck = validateWebhookUrl(input.url, { allowPrivateHost: true });
    if (!urlCheck.ok) {
      errors.push(...urlCheck.errors);
    }
  }

  if (input.template !== undefined && !isWebhookTemplate(input.template)) {
    errors.push(`template must be one of: ${WEBHOOK_TEMPLATES.join(', ')}.`);
  }

  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    errors.push('enabled must be a boolean.');
  }

  if (input.alertKinds !== undefined) {
    if (!Array.isArray(input.alertKinds) || !input.alertKinds.every((k) => isAlertKind(k))) {
      errors.push(`alertKinds must be an array of: ${ALERT_KINDS.join(', ')}.`);
    }
  }

  if (
    input.workspaceId !== undefined &&
    input.workspaceId !== null &&
    (typeof input.workspaceId !== 'string' || WEBHOOK_CONTROL_CHAR_RE.test(input.workspaceId))
  ) {
    errors.push('workspaceId must be a string or null.');
  }

  if (input.chatId !== undefined && input.chatId !== null) {
    if (typeof input.chatId !== 'string') {
      errors.push('chatId must be a string or null.');
    } else if (input.chatId.trim().length > MAX_WEBHOOK_CHAT_ID_LENGTH) {
      errors.push(`chatId must be at most ${MAX_WEBHOOK_CHAT_ID_LENGTH} characters.`);
    } else if (WEBHOOK_CONTROL_CHAR_RE.test(input.chatId)) {
      errors.push('chatId must not contain control characters.');
    }
  }

  if (input.secret !== undefined && input.secret !== null) {
    if (typeof input.secret !== 'string') {
      errors.push('secret must be a string or null.');
    } else if (input.secret.length > MAX_WEBHOOK_SECRET_LENGTH) {
      errors.push(`secret must be at most ${MAX_WEBHOOK_SECRET_LENGTH} characters.`);
    } else if (WEBHOOK_CONTROL_CHAR_RE.test(input.secret)) {
      errors.push('secret must not contain control characters.');
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, data: input as unknown as UpdateWebhookRequest };
}

// --- GitHub PR Export Validation ---

const GIT_REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// eslint-disable-next-line no-control-regex
const GIT_REF_FORBIDDEN_RE = /[\x00-\x1f\x7f\s~^:?*[\]\\]/;

/**
 * Returns true strictly for safe `http://` or `https://` URLs with no embedded credentials
 * or control characters (used to validate persisted `prUrl` and UI external links).
 */
export function isSafeHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_PR_URL_LENGTH) return false;
  if (WEBHOOK_CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) return false;
  if (URL_EMBEDDED_CRED_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function isValidGitRemoteName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_GIT_REMOTE_NAME_LENGTH) return false;
  if (trimmed.startsWith('-')) return false;
  if (!GIT_REMOTE_NAME_RE.test(trimmed)) return false;
  if (trimmed.includes('..') || trimmed.includes('//') || trimmed.endsWith('/')) return false;
  return true;
}

export function isValidGitBranchRefName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_GIT_BRANCH_NAME_LENGTH) return false;
  if (trimmed.startsWith('-') || trimmed.startsWith('/') || trimmed.startsWith('.')) return false;
  if (trimmed.endsWith('/') || trimmed.endsWith('.') || trimmed.endsWith('.lock')) return false;
  if (
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('@{') ||
    trimmed.includes('/.')
  ) {
    return false;
  }
  if (GIT_REF_FORBIDDEN_RE.test(trimmed)) return false;
  return true;
}

export function validateExportPrRequest(
  input: unknown,
): ValidationResult<ExportTaskPrRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];

  if (!isGitSha(input.expectedHeadSha)) {
    errors.push('expectedHeadSha must be a 7-40 character hexadecimal Git SHA.');
  }
  if (input.confirmHumanApproval !== true) {
    errors.push('confirmHumanApproval must be explicitly set to true for remote PR export.');
  }
  if (input.remote !== undefined && !isValidGitRemoteName(input.remote)) {
    errors.push('remote must be a valid Git remote name (cannot start with "-" or contain spaces).');
  }
  if (input.baseBranch !== undefined && !isValidGitBranchRefName(input.baseBranch)) {
    errors.push('baseBranch must be a valid Git branch name.');
  }
  if (input.title !== undefined) {
    if (!isNonEmptyString(input.title)) {
      errors.push('title must be a non-empty string.');
    } else if (input.title.trim().length > MAX_PR_TITLE_LENGTH) {
      errors.push(`title must be at most ${MAX_PR_TITLE_LENGTH} characters.`);
    } else if (/[\x00-\x1f\x7f]/.test(input.title)) {
      errors.push('title must not contain control characters or newlines.');
    }
  }
  if (input.body !== undefined) {
    if (typeof input.body !== 'string') {
      errors.push('body must be a string.');
    } else if (input.body.length > MAX_PR_BODY_LENGTH) {
      errors.push(`body must be at most ${MAX_PR_BODY_LENGTH} characters.`);
    } else if (input.body.includes('\0')) {
      errors.push('body must not contain null bytes.');
    }
  }
  if (input.draft !== undefined && typeof input.draft !== 'boolean') {
    errors.push('draft must be a boolean.');
  }

  if (errors.length > 0) return { ok: false, errors };
  const data: ExportTaskPrRequest = {
    expectedHeadSha: (input.expectedHeadSha as string).trim(),
    confirmHumanApproval: true,
    ...(typeof input.remote === 'string' ? { remote: input.remote.trim() } : {}),
    ...(typeof input.baseBranch === 'string' ? { baseBranch: input.baseBranch.trim() } : {}),
    ...(typeof input.title === 'string' ? { title: input.title.trim() } : {}),
    ...(typeof input.body === 'string' ? { body: input.body } : {}),
    ...(typeof input.draft === 'boolean' ? { draft: input.draft } : {}),
  };
  return { ok: true, data };
}

// --- WebSocket Runtime Guards ---

export function isValidPtySize(cols: unknown, rows: unknown): boolean {
  return isPositiveInt(cols) && cols >= MIN_PTY_DIMENSION && cols <= MAX_PTY_COLS &&
    isPositiveInt(rows) && rows >= MIN_PTY_DIMENSION && rows <= MAX_PTY_ROWS;
}

const HEX_COLOR_6_RE = /^#[0-9a-fA-F]{6}$/;

function isValidDisplayCellDimension(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 256;
}

export function isWsClientMessage(value: unknown): value is WsClientMessage {
  if (!isRecord(value) || typeof value.type !== 'string') return false;
  if (!(WS_CLIENT_MESSAGE_TYPES as readonly string[]).includes(value.type)) return false;

  switch (value.type) {
    case 'pty:input':
      return isNonEmptyString(value.paneId) && typeof value.data === 'string' && (value.binary === undefined || typeof value.binary === 'boolean');
    case 'pty:resize':
      return (
        isNonEmptyString(value.paneId) &&
        isValidPtySize(value.cols, value.rows) &&
        (value.active === undefined || typeof value.active === 'boolean') &&
        (value.claim === undefined || typeof value.claim === 'boolean') &&
        (value.prefit === undefined || typeof value.prefit === 'boolean') &&
        !(value.prefit === true && (value.active !== false || value.claim === true))
      );
    case 'pty:visibility':
      return (
        isNonEmptyString(value.paneId) &&
        typeof value.active === 'boolean' &&
        ((value.cols === undefined && value.rows === undefined) ||
          isValidPtySize(value.cols, value.rows)) &&
        (value.claim === undefined || typeof value.claim === 'boolean')
      );
    case 'pty:subscribe':
      return (
        isNonEmptyString(value.paneId) &&
        (value.includeBuffer === undefined || typeof value.includeBuffer === 'boolean') &&
        (value.active === undefined || typeof value.active === 'boolean')
      );
    case 'pty:unsubscribe':
      return isNonEmptyString(value.paneId);
    case 'workspace:subscribe':
      return isNonEmptyString(value.workspaceId);
    case 'client:display':
      return (
        typeof value.fg === 'string' &&
        HEX_COLOR_6_RE.test(value.fg) &&
        typeof value.bg === 'string' &&
        HEX_COLOR_6_RE.test(value.bg) &&
        typeof value.cursor === 'string' &&
        HEX_COLOR_6_RE.test(value.cursor) &&
        (value.cellWidth === undefined || isValidDisplayCellDimension(value.cellWidth)) &&
        (value.cellHeight === undefined || isValidDisplayCellDimension(value.cellHeight))
      );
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
        typeof value.seq === 'number' &&
        Number.isSafeInteger(value.seq) &&
        value.seq >= 0 &&
        (value.seq === 0
          ? value.firstSeq === undefined &&
            (value.snapshotSeq === undefined ||
              (typeof value.snapshotSeq === 'number' &&
                Number.isSafeInteger(value.snapshotSeq) &&
                value.snapshotSeq >= 0)) &&
            (value.cols === undefined || isPositiveInt(value.cols)) &&
            (value.rows === undefined || isPositiveInt(value.rows))
          : (value.firstSeq === undefined ||
              (isPositiveInt(value.firstSeq) && value.firstSeq <= value.seq)) &&
            value.snapshotSeq === undefined &&
            value.cols === undefined &&
            value.rows === undefined)
      );
    case 'pty:status':
      return (
        isNonEmptyString(value.workspaceId) &&
        isNonEmptyString(value.paneId) &&
        isRecord(value.state)
      );
    case 'delivery:updated':
      return isNonEmptyString(value.workspaceId) && isNonEmptyString(value.ts) &&
        (value.topic === 'plans' || value.topic === 'resources' || value.topic === 'memory');
    case 'board:updated':
      return isNonEmptyString(value.workspaceId) && typeof value.reason === 'string';
    case 'workspace:updated': {
      if (
        !isNonEmptyString(value.workspaceId) ||
        !isNonEmptyString(value.ts) ||
        (value.action !== 'created' && value.action !== 'updated' && value.action !== 'deleted')
      ) {
        return false;
      }
      const { workspace } = value;
      if (workspace === undefined) return true;
      return (
        value.action !== 'deleted' &&
        isRecord(workspace) &&
        workspace.id === value.workspaceId &&
        isNonEmptyString(workspace.name) &&
        isNonEmptyString(workspace.repoPath) &&
        Array.isArray(workspace.panes) &&
        Array.isArray(workspace.patrols)
      );
    }
    case 'handoff:created':
      return (
        isNonEmptyString(value.workspaceId) &&
        isRecord(value.handoff) &&
        (value.total === undefined ||
          (typeof value.total === 'number' && Number.isFinite(value.total) && value.total >= 0))
      );
    case 'patrol:run':
      return (
        isNonEmptyString(value.workspaceId) &&
        isRecord(value.run) &&
        (value.patrolStats24h === undefined || isRecord(value.patrolStats24h))
      );
    case 'patrol:updated':
      return (
        isNonEmptyString(value.workspaceId) &&
        isNonEmptyString(value.patrolId) &&
        (value.action === 'created' ||
          value.action === 'updated' ||
          value.action === 'deleted') &&
        (value.patrol === undefined || isRecord(value.patrol)) &&
        (value.patrolStats24h === undefined || isRecord(value.patrolStats24h)) &&
        isNonEmptyString(value.ts)
      );
    case 'alert:created':
      return isNonEmptyString(value.workspaceId) && isRecord(value.alert);
    case 'alert:updated':
      return (
        isNonEmptyString(value.workspaceId) &&
        isRecord(value.alert) &&
        isNonEmptyString(value.ts)
      );
    case 'pong':
      return typeof value.ts === 'number';
    case 'error':
      return typeof value.code === 'string' && typeof value.message === 'string';
    default:
      return false;
  }
}

export function isInstallTarget(value: unknown): value is InstallTarget {
  return typeof value === 'string' && (INSTALL_TARGETS as readonly string[]).includes(value);
}

export function validateInstallCliAndSkillsRequest(
  input: unknown,
): ValidationResult<InstallCliAndSkillsRequest> {
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];

  if (!isInstallTarget(input.target)) {
    errors.push(`target must be one of: ${INSTALL_TARGETS.join(', ')}.`);
  }
  if (input.force !== undefined && typeof input.force !== 'boolean') {
    errors.push('force must be a boolean.');
  }
  if (input.forcePaths !== undefined) {
    if (
      !Array.isArray(input.forcePaths) ||
      input.forcePaths.length === 0 ||
      input.forcePaths.some((p) => !isNonEmptyString(p) || p.includes('\0'))
    ) {
      errors.push('forcePaths must be a non-empty array of valid path strings.');
    }
  }
  if (input.copy !== undefined && typeof input.copy !== 'boolean') {
    errors.push('copy must be a boolean.');
  }
  if (input.skillTargets !== undefined) {
    if (
      !Array.isArray(input.skillTargets) ||
      input.skillTargets.length === 0 ||
      input.skillTargets.some((t) => !isNonEmptyString(t) || t.includes('\0'))
    ) {
      errors.push('skillTargets must be a non-empty array of valid path strings.');
    }
  }
  if (input.binDir !== undefined) {
    if (!isNonEmptyString(input.binDir) || input.binDir.includes('\0')) {
      errors.push('binDir must be a non-empty valid path string.');
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const data: InstallCliAndSkillsRequest = {
    target: input.target as InstallTarget,
    ...(input.force !== undefined ? { force: input.force as boolean } : {}),
    ...(input.forcePaths !== undefined
      ? { forcePaths: (input.forcePaths as string[]).map((p) => p.trim()) }
      : {}),
    ...(input.copy !== undefined ? { copy: input.copy as boolean } : {}),
    ...(input.skillTargets !== undefined
      ? { skillTargets: (input.skillTargets as string[]).map((s) => s.trim()) }
      : {}),
    ...(input.binDir !== undefined ? { binDir: (input.binDir as string).trim() } : {}),
  };
  return { ok: true, data };
}

export function validateDigestSinceHours(
  raw: unknown,
  defaultValue: number = DEFAULT_DIGEST_SINCE_HOURS,
): ValidationResult<number> {
  if (raw === undefined || raw === null) {
    return { ok: true, data: defaultValue };
  }
  let parsed: number;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return {
        ok: false,
        errors: [
          `sinceHours must be a positive number between ${MIN_DIGEST_SINCE_HOURS} and ${MAX_DIGEST_SINCE_HOURS}.`,
        ],
      };
    }
    parsed = Number(trimmed);
  } else if (typeof raw === 'number') {
    parsed = raw;
  } else {
    return {
      ok: false,
      errors: [
        `sinceHours must be a positive number between ${MIN_DIGEST_SINCE_HOURS} and ${MAX_DIGEST_SINCE_HOURS}.`,
      ],
    };
  }
  if (
    !Number.isFinite(parsed) ||
    parsed < MIN_DIGEST_SINCE_HOURS ||
    parsed > MAX_DIGEST_SINCE_HOURS
  ) {
    return {
      ok: false,
      errors: [
        `sinceHours must be between ${MIN_DIGEST_SINCE_HOURS} and ${MAX_DIGEST_SINCE_HOURS} hours.`,
      ],
    };
  }
  return { ok: true, data: parsed };
}

export function validateSendWorkspaceDigestRequest(
  input: unknown,
): ValidationResult<SendWorkspaceDigestRequest> {
  if (input === undefined || input === null) {
    return { ok: true, data: {} };
  }
  if (!isRecord(input)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }
  const errors: string[] = [];
  let sinceHours: number | undefined;
  if (input.sinceHours !== undefined) {
    const parsed = validateDigestSinceHours(input.sinceHours);
    if (!parsed.ok) {
      errors.push(...parsed.errors);
    } else {
      sinceHours = parsed.data;
    }
  }
  let webhookIds: string[] | undefined;
  if (input.webhookIds !== undefined) {
    if (
      !Array.isArray(input.webhookIds) ||
      input.webhookIds.some((id) => !isNonEmptyString(id))
    ) {
      errors.push('webhookIds must be an array of non-empty strings.');
    } else {
      webhookIds = [...new Set((input.webhookIds as string[]).map((id) => id.trim()))];
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    data: {
      ...(sinceHours !== undefined ? { sinceHours } : {}),
      ...(webhookIds !== undefined ? { webhookIds } : {}),
    },
  };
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


const FEEDBACK_SPOOF_FIELDS = [
  'callerPaneId',
  'paneId',
  'fromPaneId',
  'reviewerPaneId',
  'reviewer',
  'paneRole',
  'agentRole',
] as const;

const FEEDBACK_SOURCE_FIELDS = ['source', 'origin', 'actor', 'author', 'createdBy'] as const;

function isHumanSourceValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return typeof value === 'string' && ['human', 'user'].includes(value.trim().toLowerCase());
}

export function validateAddUserFeedbackRequest(
  input: unknown,
): { ok: true; data: AddUserFeedbackRequest } | { ok: false; errors: string[] } {
  if (!isRecord(input)) return { ok: false, errors: ['Request body must be a JSON object.'] };
  const errors: string[] = [];
  const rawText = input.text ?? input.originalText ?? input.content;
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    errors.push('text must be a non-empty string.');
  } else if (rawText.length > 20000) {
    errors.push('text must be at most 20000 characters.');
  }
  if (input.kind !== 'requirement' && input.kind !== 'suggestion') {
    errors.push('kind must be "requirement" or "suggestion".');
  }
  if (input.clientRequestId !== undefined && !isSubmissionId(input.clientRequestId)) {
    errors.push('clientRequestId must be 1-128 letters, digits, underscores or hyphens.');
  }
  for (const field of FEEDBACK_SPOOF_FIELDS) {
    if (input[field] !== undefined && input[field] !== null && input[field] !== '') {
      errors.push(`${field} is not allowed for human user feedback.`);
    }
  }
  for (const field of FEEDBACK_SOURCE_FIELDS) {
    if (!isHumanSourceValue(input[field])) {
      errors.push(`${field} must be human when provided.`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    data: {
      text: rawText as string,
      kind: input.kind as AddUserFeedbackRequest['kind'],
      ...(typeof input.clientRequestId === 'string' ? { clientRequestId: input.clientRequestId } : {}),
    },
  };
}

export function isSubmissionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function validateResolveUserFeedbackRequest(
  input: unknown,
): { ok: true; data: ResolveUserFeedbackRequest } | { ok: false; errors: string[] } {
  if (!isRecord(input)) return { ok: false, errors: ['Request body must be a JSON object.'] };
  const errors: string[] = [];
  const conclusion = typeof input.conclusion === 'string' ? input.conclusion.trim() : '';
  if (!conclusion) errors.push('conclusion must be a non-empty string.');
  else if (conclusion.length > 10000) errors.push('conclusion must be at most 10000 characters.');
  let evidence = '';
  if (typeof input.evidence === 'string') {
    evidence = input.evidence.trim();
  } else if (
    Array.isArray(input.evidence) &&
    input.evidence.length > 0 &&
    input.evidence.every((item) => typeof item === 'string' && item.trim().length > 0)
  ) {
    evidence = input.evidence.map((item) => (item as string).trim()).join('\n');
  }
  if (!evidence) errors.push('evidence must be a non-empty string or non-empty string array.');
  else if (evidence.length > 20000) errors.push('evidence must be at most 20000 characters.');
  const expectedResolvedAt = input.expectedResolvedAt;
  if (expectedResolvedAt !== undefined && expectedResolvedAt !== null &&
      (typeof expectedResolvedAt !== 'string' || !Number.isFinite(Date.parse(expectedResolvedAt)))) {
    errors.push('expectedResolvedAt must be a timestamp or null.');
  }
  if (input.headSha !== undefined) {
    if (typeof input.headSha !== 'string' || !/^[0-9a-fA-F]{7,40}$/.test(input.headSha.trim())) {
      errors.push('headSha must be a 7-40 character hex Git SHA.');
    }
  }
  if (input.callerPaneId !== undefined && input.callerPaneId !== null && input.callerPaneId !== '') {
    if (typeof input.callerPaneId !== 'string') errors.push('callerPaneId must be a string.');
  }
  for (const field of ['paneId', 'fromPaneId', 'reviewerPaneId', 'paneRole', 'agentRole'] as const) {
    if (input[field] !== undefined && input[field] !== null && input[field] !== '') {
      errors.push(`${field} is not allowed for feedback resolution.`);
    }
  }
  for (const field of FEEDBACK_SOURCE_FIELDS) {
    if (!isHumanSourceValue(input[field])) {
      errors.push(`${field} must be human when provided.`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    data: {
      conclusion,
      evidence,
      ...(expectedResolvedAt === null || typeof expectedResolvedAt === 'string' ? { expectedResolvedAt } : {}),
      ...(typeof input.headSha === 'string' && input.headSha.trim()
        ? { headSha: input.headSha.trim() }
        : {}),
      ...(typeof input.callerPaneId === 'string' && input.callerPaneId.trim()
        ? { callerPaneId: input.callerPaneId.trim() }
        : {}),
    },
  };
}
