import {
  ALERT_KINDS,
  DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
  DEFAULT_ADVISOR_WATCHDOG_ENABLED,
  DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  DEFAULT_AGENT_LANGUAGE,
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_PANE_PROMPT_MODE,
  DEFAULT_PATROL_DEDUP_SECONDS,
  DEFAULT_REVIEW_MODE,
  MAX_WORKTREE_SETUP_COMMAND_LENGTH,
  isAgentLanguage,
  isAlertKind,
  isMergeAuthority,
  isPanePromptMode,
  isReviewMode,
  isSafeHttpUrl,
  isTaskStatus,
  isValidAdvisorWatchdogCooldownSeconds,
  isValidAdvisorWatchdogIntervalSeconds,
  isWebhookTemplate,
  maskSensitiveWebhookUrl,
  sanitizeWorktreeLinkPaths,
  type AgentLanguage,
  type Alert,
  type AlertKind,
  type AlertSeverity,
  type HandoffDeliveryStatus,
  type HandoffEvent,
  type HandoffKind,
  type MergeAuthority,
  type PaneConfig,
  type PanePermissionScope,
  type PanePromptMode,
  type PaneRole,
  type PatrolConfig,
  type PatrolKind,
  type PatrolOutcome,
  type PatrolRun,
  type RepoConfigTrustSummary,
  type ReviewMode,
  type ReviewVerdict,
  type Task,
  type TaskAttachment,
  type TaskEvent,
  type TaskEventType,
  type TaskPriority,
  type TaskSource,
  type TaskStatus,
  type VerifyCommandConfig,
  type VerifyRunResult,
  type WebhookTarget,
  type WebhookTemplate,
  type WorkspaceConfig,
} from '@24hours/shared';
import { newId } from '../execUtil.js';

export type Row = Record<string, unknown>;

/** Internal daemon-only carrier pairing a sanitized WebhookTarget with its stored raw URL and signing secret. */
export interface WebhookTargetWithSecret {
  target: WebhookTarget;
  rawUrl: string;
  secret?: string;
}

export function normalizeWebhookAlertKinds(raw: readonly AlertKind[] | undefined): AlertKind[] {
  if (raw === undefined) return [...ALERT_KINDS];
  const seen = new Set<AlertKind>();
  const out: AlertKind[] = [];
  for (const kind of raw) {
    if (isAlertKind(kind) && !seen.has(kind)) {
      seen.add(kind);
      out.push(kind);
    }
  }
  return out;
}

export function sanitizeStoredWebhookError(
  rawError: string | undefined | null,
  secret?: string,
): string | null {
  if (typeof rawError !== 'string') return null;
  let cleaned = maskSensitiveWebhookUrl(rawError);
  if (secret && secret.length > 0) {
    cleaned = cleaned.split(secret).join('<redacted>');
  }
  // eslint-disable-next-line no-control-regex
  cleaned = cleaned.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > 300 ? `${cleaned.slice(0, 297)}...` : cleaned;
}

export function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  if (raw === '[]' && Array.isArray(fallback)) return [] as unknown as T;
  if (raw === '{}' && fallback !== null && typeof fallback === 'object' && !Array.isArray(fallback)) {
    return {} as unknown as T;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function asOptionalString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export function asTrimmedOptionalString(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function sanitizeWorktreeSetupCommand(v: unknown): string | undefined {
  const trimmed = asTrimmedOptionalString(v);
  if (trimmed === undefined) return undefined;
  if (trimmed.includes('\0') || trimmed.length > MAX_WORKTREE_SETUP_COMMAND_LENGTH) {
    return undefined;
  }
  return trimmed;
}

export function asOptionalNumber(v: unknown): number | undefined {
  return typeof v === 'number' && !Number.isNaN(v) ? v : undefined;
}

export function toBool(v: unknown): boolean {
  return v === 1 || v === true;
}

export function resolveNullableString(
  incoming: string | null | undefined,
  existing: string | undefined,
  options: { trim?: boolean } = {},
): string | undefined {
  if (incoming === undefined) return existing;
  if (incoming === null) return undefined;
  const value = options.trim ? incoming.trim() : incoming;
  return value.length > 0 ? value : undefined;
}

export function nextWorkspaceUpdatedAt(previous: unknown): string {
  const previousMs = typeof previous === 'string' ? Date.parse(previous) : NaN;
  return new Date(Math.max(Date.now(), Number.isNaN(previousMs) ? -Infinity : previousMs + 1)).toISOString();
}

export function normalizeAttachments(items?: readonly TaskAttachment[]): TaskAttachment[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const seen = new Set<string>();
  const normalized: TaskAttachment[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rawPath = typeof item.path === 'string' ? item.path.trim() : '';
    const rawName = typeof item.name === 'string' ? item.name.trim() : '';
    if (!rawPath || !rawName) continue;
    if (seen.has(rawPath)) continue;
    seen.add(rawPath);
    normalized.push({
      id: typeof item.id === 'string' && item.id.trim().length > 0 ? item.id.trim() : newId('att'),
      path: rawPath,
      name: rawName,
      kind: item.kind === 'image' ? 'image' : 'file',
      ...(typeof item.mimeType === 'string' && item.mimeType.trim().length > 0
        ? { mimeType: item.mimeType.trim() }
        : {}),
      ...(typeof item.sizeBytes === 'number' && Number.isInteger(item.sizeBytes) && item.sizeBytes >= 0
        ? { sizeBytes: item.sizeBytes }
        : {}),
      ...(item.source === 'clipboard' || item.source === 'local' ? { source: item.source } : {}),
    });
  }
  return normalized;
}

export function mapPane(row: Row): PaneConfig {
  const systemPrompt = asOptionalString(row.system_prompt);
  const rawPromptMode = row.prompt_mode;
  const promptMode: PanePromptMode = isPanePromptMode(rawPromptMode)
    ? rawPromptMode
    : systemPrompt && systemPrompt.trim().length > 0
      ? 'replace'
      : DEFAULT_PANE_PROMPT_MODE;
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    name: String(row.name),
    role: String(row.role) as PaneRole,
    adapterId: String(row.adapter_id),
    command: asOptionalString(row.command),
    args: row.args_json ? parseJson<string[] | undefined>(row.args_json, undefined) : undefined,
    model: asOptionalString(row.model),
    cwd: asOptionalString(row.cwd),
    env: row.env_json
      ? parseJson<Record<string, string> | undefined>(row.env_json, undefined)
      : undefined,
    systemPrompt,
    promptMode,
    tab: asTrimmedOptionalString(row.tab),
    permissionScope: String(row.permission_scope) as PanePermissionScope,
    autoApprove: toBool(row.auto_approve),
    autoRestart: toBool(row.auto_restart),
    persistent: toBool(row.persistent),
    sessionId: asTrimmedOptionalString(row.session_id),
    order: Number(row.sort_order ?? 0),
  };
}

export function mapPatrol(row: Row): PatrolConfig {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    name: String(row.name),
    enabled: toBool(row.enabled),
    kind: String(row.kind) as PatrolKind,
    diffMode: row.diff_mode === 'new_lines' ? 'new_lines' : 'snapshot',
    intervalSeconds: Number(row.interval_seconds),
    command: asOptionalString(row.command),
    url: asOptionalString(row.url),
    targetPaneId: asOptionalString(row.target_pane_id),
    createTaskOnTrigger: toBool(row.create_task_on_trigger),
    wakePaneOnTrigger: toBool(row.wake_pane_on_trigger),
    promptTemplate: asOptionalString(row.prompt_template),
    dedupWindowSeconds: Number(row.dedup_window_seconds ?? DEFAULT_PATROL_DEDUP_SECONDS),
    timeoutMs: asOptionalNumber(row.timeout_ms),
    createdAt: asOptionalString(row.created_at),
    probeVersion: Number(row.probe_version ?? 0),
    lastRunAt: asOptionalString(row.last_run_at),
    lastTriggeredAt: asOptionalString(row.last_triggered_at),
    lastOutputHash: asOptionalString(row.last_output_hash),
    lastOutcome: asOptionalString(row.last_outcome) as PatrolOutcome | undefined,
  };
}

export function mapWorkspace(
  row: Row,
  panes: PaneConfig[],
  patrols: PatrolConfig[],
): WorkspaceConfig {
  const id = String(row.id);
  const repoConfigTrusted =
    row.repo_config_trusted === undefined || row.repo_config_trusted === null
      ? true
      : toBool(row.repo_config_trusted);
  const untrustedRepoConfigSummary = row.untrusted_repo_config_json
    ? parseJson<RepoConfigTrustSummary | null>(row.untrusted_repo_config_json, null)
    : null;
  const reviewMode: ReviewMode = isReviewMode(row.review_mode)
    ? row.review_mode
    : DEFAULT_REVIEW_MODE;
  const mergeAuthority: MergeAuthority = isMergeAuthority(row.merge_authority)
    ? row.merge_authority
    : DEFAULT_MERGE_AUTHORITY;
  const agentLanguage: AgentLanguage = isAgentLanguage(row.agent_language)
    ? row.agent_language
    : DEFAULT_AGENT_LANGUAGE;
  const blockGitPush =
    row.block_git_push === undefined || row.block_git_push === null
      ? true
      : toBool(row.block_git_push);
  const worktreeLinkPaths = sanitizeWorktreeLinkPaths(
    parseJson<unknown>(row.worktree_link_paths_json, []),
  );
  const worktreeSetupCommand = sanitizeWorktreeSetupCommand(row.worktree_setup_command);
  const shortTmpDirEnabled =
    row.short_tmp_dir_enabled === undefined || row.short_tmp_dir_enabled === null
      ? true
      : toBool(row.short_tmp_dir_enabled);
  const advisorWatchdogEnabled =
    row.advisor_watchdog_enabled === undefined || row.advisor_watchdog_enabled === null
      ? DEFAULT_ADVISOR_WATCHDOG_ENABLED
      : toBool(row.advisor_watchdog_enabled);
  const advisorWatchdogIntervalSeconds = isValidAdvisorWatchdogIntervalSeconds(
    row.advisor_watchdog_interval_seconds,
  )
    ? row.advisor_watchdog_interval_seconds
    : DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS;
  const advisorWatchdogCooldownSeconds = isValidAdvisorWatchdogCooldownSeconds(
    row.advisor_watchdog_cooldown_seconds,
  )
    ? row.advisor_watchdog_cooldown_seconds
    : DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS;
  const projectGuidance = asTrimmedOptionalString(row.project_guidance);
  const inheritGlobalGuidance =
    row.inherit_global_guidance === undefined || row.inherit_global_guidance === null
      ? true
      : toBool(row.inherit_global_guidance);

  return {
    id,
    name: String(row.name),
    repoPath: String(row.repo_path),
    defaultBranch: String(row.default_branch),
    worktreeBaseDir: asOptionalString(row.worktree_base_dir),
    worktreeEnabled: toBool(row.worktree_enabled),
    worktreeLinkPaths,
    ...(worktreeSetupCommand !== undefined ? { worktreeSetupCommand } : {}),
    shortTmpDirEnabled,
    blockGitPush,
    maxReviewRounds: Number(row.max_review_rounds),
    reviewMode,
    mergeAuthority,
    agentLanguage,
    ...(projectGuidance !== undefined ? { projectGuidance } : {}),
    inheritGlobalGuidance,
    draftWaitMs: Number(row.draft_wait_ms),
    stallTimeoutMs: Number(row.stall_timeout_ms),
    advisorWatchdogEnabled,
    advisorWatchdogIntervalSeconds,
    advisorWatchdogCooldownSeconds,
    verifyCommands: parseJson<VerifyCommandConfig[]>(row.verify_commands_json, []),
    panes,
    patrols,
    autoStartPanes: toBool(row.auto_start_panes),
    repoConfigTrusted,
    untrustedRepoConfigSummary,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapTask(row: Row): Task {
  const statusRaw = String(row.status);
  const status: TaskStatus = isTaskStatus(statusRaw) ? statusRaw : 'inbox';
  const seq = asOptionalNumber(row.seq);
  const conclusion = asTrimmedOptionalString(row.conclusion) ?? null;
  const reviewVerdicts = row.review_verdicts_json
    ? parseJson<ReviewVerdict[] | undefined>(row.review_verdicts_json, undefined)
    : undefined;
  const attachments =
    typeof row.attachments_json === 'string' &&
    row.attachments_json.length > 2 &&
    row.attachments_json !== '[]'
      ? normalizeAttachments(parseJson<TaskAttachment[]>(row.attachments_json, []))
      : [];

  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    ...(seq !== undefined ? { seq } : {}),
    title: String(row.title),
    description: String(row.description ?? ''),
    conclusion,
    status,
    priority: String(row.priority) as TaskPriority,
    source: String(row.source) as TaskSource,
    sourceRef: asOptionalString(row.source_ref),
    labels: parseJson<string[]>(row.labels_json, []),
    ...(attachments.length > 0 ? { attachments } : {}),
    archived: toBool(row.archived),
    assignedPaneId: asOptionalString(row.assigned_pane_id),
    branchName: asOptionalString(row.branch_name),
    worktreePath: asOptionalString(row.worktree_path),
    reviewRound: Number(row.review_round ?? 0),
    maxReviewRounds: Number(row.max_review_rounds ?? DEFAULT_MAX_REVIEW_ROUNDS),
    verifiedSha: asOptionalString(row.verified_sha),
    reviewedSha: asOptionalString(row.reviewed_sha),
    mergedSha: asOptionalString(row.merged_sha),
    ...(isSafeHttpUrl(row.pr_url) ? { prUrl: row.pr_url.trim() } : {}),
    ...(typeof row.pr_number === 'number' && Number.isInteger(row.pr_number) && row.pr_number > 0
      ? { prNumber: row.pr_number }
      : {}),
    ...(row.pr_draft !== null && row.pr_draft !== undefined
      ? { prDraft: toBool(row.pr_draft) }
      : {}),
    ...(asOptionalString(row.pr_head_sha) ? { prHeadSha: asOptionalString(row.pr_head_sha) } : {}),
    ...(asOptionalString(row.pr_remote) ? { prRemote: asOptionalString(row.pr_remote) } : {}),
    ...(asOptionalString(row.pr_base_branch)
      ? { prBaseBranch: asOptionalString(row.pr_base_branch) }
      : {}),
    ...(asOptionalString(row.pr_created_at)
      ? { prCreatedAt: asOptionalString(row.pr_created_at) }
      : {}),
    lastVerifyResult: row.last_verify_result_json
      ? parseJson<VerifyRunResult | undefined>(row.last_verify_result_json, undefined)
      : undefined,
    lastReviewVerdict: row.last_review_verdict_json
      ? parseJson<ReviewVerdict | undefined>(row.last_review_verdict_json, undefined)
      : undefined,
    ...(reviewVerdicts !== undefined ? { reviewVerdicts } : {}),
    fingerprint: asOptionalString(row.fingerprint),
    metadata: row.metadata_json
      ? parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined)
      : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapTaskEvent(row: Row): TaskEvent {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    workspaceId: String(row.workspace_id),
    type: String(row.type) as TaskEventType,
    actor: String(row.actor),
    summary: String(row.summary),
    payload: row.payload_json
      ? parseJson<Record<string, unknown> | undefined>(row.payload_json, undefined)
      : undefined,
    createdAt: String(row.created_at),
  };
}

export function mapHandoff(row: Row): HandoffEvent {
  const errorVal = asOptionalString(row.error) ?? asOptionalString(row.delivery_error);
  const deliveryErrorVal = asOptionalString(row.delivery_error) ?? asOptionalString(row.error);
  const attachments =
    typeof row.attachments_json === 'string' &&
    row.attachments_json.length > 2 &&
    row.attachments_json !== '[]'
      ? normalizeAttachments(parseJson<TaskAttachment[]>(row.attachments_json, []))
      : [];
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    taskId: asOptionalString(row.task_id),
    fromPaneId: asOptionalString(row.from_pane_id),
    fromRole: asOptionalString(row.from_role) as HandoffEvent['fromRole'],
    toPaneId: String(row.to_pane_id),
    toRole: String(row.to_role) as PaneRole,
    kind: String(row.kind) as HandoffKind,
    message: String(row.message),
    ...(attachments.length > 0 ? { attachments } : {}),
    round: asOptionalNumber(row.round),
    maxRounds: asOptionalNumber(row.max_rounds),
    escalatedToAdvisor: toBool(row.escalated_to_advisor),
    deliveryStatus: String(row.delivery_status) as HandoffDeliveryStatus,
    deliveryVersion: Number(row.delivery_version ?? 0),
    ...(row.delivery_status === 'unconfirmed' && row.delivery_checked_at
      ? { deliveryCheckedAt: String(row.delivery_checked_at) } : {}),
    ...(row.delivery_status === 'delivered' && toBool(row.write_pending) ? { writePending: true } : {}),
    respectDraftShield: toBool(row.respect_draft_shield),
    waitForIdle: toBool(row.wait_for_idle),
    deliveredAt: asOptionalString(row.delivered_at),
    error: errorVal,
    deliveryError: deliveryErrorVal ?? null,
    createdAt: String(row.created_at),
  };
}

export function mapPatrolRun(row: Row): PatrolRun {
  return {
    id: String(row.id),
    patrolId: String(row.patrol_id),
    workspaceId: String(row.workspace_id),
    outcome: String(row.outcome) as PatrolOutcome,
    outputHash: asOptionalString(row.output_hash),
    outputSnippet: asOptionalString(row.output_snippet),
    exitCode: typeof row.exit_code === 'number' ? row.exit_code : null,
    durationMs: Number(row.duration_ms ?? 0),
    triggeredTaskId: asOptionalString(row.triggered_task_id),
    triggeredHandoffId: asOptionalString(row.triggered_handoff_id),
    ...(row.held_reason === 'open_finding' || row.held_reason === 'failure_streak' ? { heldReason: row.held_reason } : {}),
    error: asOptionalString(row.error) ?? null,
    startedAt: String(row.started_at),
    finishedAt: String(row.finished_at),
  };
}

export function mapAlert(row: Row): Alert {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    kind: String(row.kind) as AlertKind,
    severity: String(row.severity) as AlertSeverity,
    title: String(row.title),
    message: String(row.message),
    paneId: asOptionalString(row.pane_id),
    taskId: asOptionalString(row.task_id),
    patrolId: asOptionalString(row.patrol_id),
    acknowledged: toBool(row.acknowledged),
    fingerprint: asOptionalString(row.fingerprint),
    createdAt: String(row.created_at),
    acknowledgedAt: asOptionalString(row.acknowledged_at),
  };
}

export function mapWebhookTarget(row: Row): WebhookTarget {
  const rawKinds = parseJson<unknown[]>(row.alert_kinds_json, []);
  const alertKinds: AlertKind[] = [];
  const seen = new Set<AlertKind>();
  if (Array.isArray(rawKinds)) {
    for (const item of rawKinds) {
      if (isAlertKind(item) && !seen.has(item)) {
        seen.add(item);
        alertKinds.push(item);
      }
    }
  }
  const rawTemplate = row.template;
  const template: WebhookTemplate = isWebhookTemplate(rawTemplate) ? rawTemplate : 'generic';
  const rawSecret = typeof row.secret === 'string' && row.secret.length > 0 ? row.secret : undefined;
  const lastStatus =
    typeof row.last_status === 'number' && Number.isFinite(row.last_status)
      ? row.last_status
      : undefined;

  return {
    id: String(row.id),
    name: String(row.name),
    url: maskSensitiveWebhookUrl(String(row.url)),
    template,
    enabled: Boolean(row.enabled),
    alertKinds,
    workspaceId: asOptionalString(row.workspace_id),
    chatId: asOptionalString(row.chat_id),
    allowPrivateHost: Boolean(row.allow_private_host),
    hasSecret: rawSecret !== undefined,
    lastDeliveredAt: asOptionalString(row.last_delivered_at),
    lastStatus,
    lastError: asOptionalString(row.last_error),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function mapWebhookTargetWithSecret(row: Row): WebhookTargetWithSecret {
  const target = mapWebhookTarget(row);
  const rawUrl = String(row.url);
  const secret =
    typeof row.secret === 'string' && row.secret.length > 0 ? row.secret : undefined;
  return { target, rawUrl, secret };
}
