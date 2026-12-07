import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { StatementSync } from 'node:sqlite';
import {
  ALERT_KINDS,
  BUILTIN_TEMPLATE_SYSTEM_PROMPTS,
  DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
  DEFAULT_ADVISOR_WATCHDOG_ENABLED,
  DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  DEFAULT_AGENT_LANGUAGE,
  DEFAULT_DRAFT_WAIT_MS,
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_PATROL_DEDUP_SECONDS,
  DEFAULT_REVIEW_MODE,
  DEFAULT_SQUAD_TEMPLATE,
  DEFAULT_STALL_TIMEOUT_MS,
  MAX_WEBHOOK_TARGETS,
  MAX_WORKTREE_SETUP_COMMAND_LENGTH,
  getSquadTemplate,
  isAgentLanguage,
  isAlertKind,
  isMergeAuthority,
  isReviewMode,
  isSafeHttpUrl,
  isTaskStatus,
  isValidAdvisorWatchdogCooldownSeconds,
  isValidAdvisorWatchdogIntervalSeconds,
  isWebhookTemplate,
  maskSensitiveWebhookUrl,
  sanitizeWorktreeLinkPaths,
  validateWebhookUrl,
  type AgentLanguage,
  type Alert,
  type AlertKind,
  type AlertSeverity,
  type CreatePaneRequest,
  type CreatePatrolRequest,
  type CreateTaskRequest,
  type CreateWebhookRequest,
  type CreateWorkspaceRequest,
  type HandoffDeliveryStatus,
  type HandoffEvent,
  type HandoffKind,
  type MergeAuthority,
  type PaneConfig,
  type PanePermissionScope,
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
  type UpdatePaneRequest,
  type UpdatePatrolRequest,
  type UpdateTaskRequest,
  type UpdateWebhookRequest,
  type UpdateWorkspaceRequest,
  type VerifyCommandConfig,
  type VerifyRunResult,
  type WebhookTarget,
  type WebhookTemplate,
  type WorkspaceConfig,
} from '@24hours/shared';
import type { DaemonDatabase } from './db.js';
import { DaemonHttpError } from './errors.js';
import { newId } from './execUtil.js';

type Row = Record<string, unknown>;

/** Internal daemon-only carrier pairing a sanitized WebhookTarget with its stored raw URL and signing secret. */
export interface WebhookTargetWithSecret {
  target: WebhookTarget;
  rawUrl: string;
  secret?: string;
}

function normalizeWebhookAlertKinds(raw: readonly AlertKind[] | undefined): AlertKind[] {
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

function sanitizeStoredWebhookError(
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

function parseJson<T>(raw: unknown, fallback: T): T {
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

function asOptionalString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function asTrimmedOptionalString(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeWorktreeSetupCommand(v: unknown): string | undefined {
  const trimmed = asTrimmedOptionalString(v);
  if (trimmed === undefined) return undefined;
  if (trimmed.includes('\0') || trimmed.length > MAX_WORKTREE_SETUP_COMMAND_LENGTH) {
    return undefined;
  }
  return trimmed;
}

function asOptionalNumber(v: unknown): number | undefined {
  return typeof v === 'number' && !Number.isNaN(v) ? v : undefined;
}

function toBool(v: unknown): boolean {
  return v === 1 || v === true;
}

function resolveNullableString(
  incoming: string | null | undefined,
  existing: string | undefined,
  options: { trim?: boolean } = {},
): string | undefined {
  if (incoming === undefined) return existing;
  if (incoming === null) return undefined;
  const value = options.trim ? incoming.trim() : incoming;
  return value.length > 0 ? value : undefined;
}

function nextWorkspaceUpdatedAt(previous: unknown): string {
  const previousMs = typeof previous === 'string' ? Date.parse(previous) : NaN;
  return new Date(Math.max(Date.now(), Number.isNaN(previousMs) ? -Infinity : previousMs + 1)).toISOString();
}

function normalizeAttachments(items?: readonly TaskAttachment[]): TaskAttachment[] {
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

export interface RepoWorkspaceFile {
  name?: string;
  defaultBranch?: string;
  worktreeBaseDir?: string;
  worktreeEnabled?: boolean;
  worktreeLinkPaths?: string[];
  worktreeSetupCommand?: string;
  shortTmpDirEnabled?: boolean;
  blockGitPush?: boolean;
  maxReviewRounds?: number;
  reviewMode?: ReviewMode;
  mergeAuthority?: MergeAuthority;
  agentLanguage?: AgentLanguage;
  draftWaitMs?: number;
  stallTimeoutMs?: number;
  advisorWatchdogEnabled?: boolean;
  advisorWatchdogIntervalSeconds?: number;
  advisorWatchdogCooldownSeconds?: number;
  verifyCommands?: VerifyCommandConfig[];
  autoStartPanes?: boolean;
  panes?: Array<Omit<PaneConfig, 'id' | 'workspaceId'>>;
  patrols?: Array<CreatePatrolRequest>;
}

export interface RepoWorkspaceInspection {
  raw: RepoWorkspaceFile | null;
  hasRepoConfig: boolean;
  hasExecFields: boolean;
  summary: RepoConfigTrustSummary | null;
}

function isReplaceableSystemPrompt(prompt: string | undefined | null): boolean {
  if (prompt === undefined || prompt === null) return true;
  const trimmed = prompt.trim();
  return trimmed.length === 0 || BUILTIN_TEMPLATE_SYSTEM_PROMPTS.has(trimmed);
}

type PaneAutoApproveSource = 'default' | 'user' | 'repo_trust';

type InitialPaneWithSource = Omit<PaneConfig, 'id' | 'workspaceId'> & {
  _autoApproveSource?: PaneAutoApproveSource;
};

function isPaneAutoApproveSource(value: unknown): value is PaneAutoApproveSource {
  return value === 'default' || value === 'user' || value === 'repo_trust';
}

function hasPaneExecOrOverrideFields(
  p: Partial<Omit<PaneConfig, 'id' | 'workspaceId'>> | undefined,
): boolean {
  if (!p || typeof p !== 'object') return false;
  const rawAutoApprove = (p as { autoApprove?: unknown }).autoApprove;
  return (
    (typeof p.command === 'string' && p.command.trim().length > 0) ||
    (Array.isArray(p.args) && p.args.length > 0) ||
    (typeof p.env === 'object' &&
      p.env !== null &&
      !Array.isArray(p.env) &&
      Object.keys(p.env).length > 0) ||
    (typeof p.systemPrompt === 'string' && p.systemPrompt.trim().length > 0) ||
    (typeof p.cwd === 'string' && p.cwd.trim().length > 0) ||
    rawAutoApprove === true ||
    (rawAutoApprove !== undefined && typeof rawAutoApprove !== 'boolean')
  );
}

function findMatchingPaneIndex<T extends { name: string; role: PaneRole; order?: number }>(
  candidates: readonly T[],
  rp: Partial<Omit<PaneConfig, 'id' | 'workspaceId'>>,
  repoIndex: number,
  usedIndices: Set<number>,
): number {
  const byNameAndRole = candidates.findIndex(
    (ep, idx) => !usedIndices.has(idx) && ep.name === rp.name && ep.role === rp.role,
  );
  if (byNameAndRole !== -1) return byNameAndRole;

  const byRoleAndOrder = candidates.findIndex(
    (ep, idx) =>
      !usedIndices.has(idx) &&
      ep.role === rp.role &&
      (ep.order ?? idx) === (rp.order ?? repoIndex),
  );
  if (byRoleAndOrder !== -1) return byRoleAndOrder;

  const byRole = candidates.findIndex(
    (ep, idx) => !usedIndices.has(idx) && ep.role === rp.role,
  );
  if (byRole !== -1) return byRole;

  if (repoIndex < candidates.length && !usedIndices.has(repoIndex)) {
    return repoIndex;
  }
  return -1;
}

function mergeTrustedRepoPaneFields(
  basePanes: ReadonlyArray<Omit<PaneConfig, 'id' | 'workspaceId'>>,
  repoPanes: ReadonlyArray<Omit<PaneConfig, 'id' | 'workspaceId'>>,
): InitialPaneWithSource[] {
  const merged: InitialPaneWithSource[] = basePanes.map((p) => ({
    ...p,
    _autoApproveSource: p.autoApprove === true ? 'user' : 'default',
  }));
  const usedIndices = new Set<number>();

  for (let i = 0; i < repoPanes.length; i += 1) {
    const rp = repoPanes[i];
    if (!hasPaneExecOrOverrideFields(rp)) continue;

    const matchIdx = findMatchingPaneIndex(merged, rp, i, usedIndices);
    if (matchIdx === -1) continue;
    usedIndices.add(matchIdx);

    const target = merged[matchIdx];
    const next: InitialPaneWithSource = { ...target };

    if (
      (!next.command || next.command.trim().length === 0) &&
      typeof rp.command === 'string' &&
      rp.command.trim().length > 0
    ) {
      next.command = rp.command.trim();
    }
    if (next.args === undefined && Array.isArray(rp.args) && rp.args.length > 0) {
      next.args = [...rp.args];
    }
    if (
      typeof rp.env === 'object' &&
      rp.env !== null &&
      !Array.isArray(rp.env) &&
      Object.keys(rp.env).length > 0
    ) {
      next.env = next.env ? { ...rp.env, ...next.env } : { ...rp.env };
    }
    if (
      isReplaceableSystemPrompt(next.systemPrompt) &&
      typeof rp.systemPrompt === 'string' &&
      rp.systemPrompt.trim().length > 0
    ) {
      next.systemPrompt = rp.systemPrompt;
    }
    if (
      (!next.cwd || next.cwd.trim().length === 0) &&
      typeof rp.cwd === 'string' &&
      rp.cwd.trim().length > 0
    ) {
      next.cwd = rp.cwd.trim();
    }
    if (
      next.autoApprove === undefined &&
      rp.autoApprove === true &&
      next.permissionScope !== 'read-only'
    ) {
      next.autoApprove = true;
      next._autoApproveSource = 'repo_trust';
    }

    merged[matchIdx] = next;
  }

  return merged;
}

/**
 * Inspects `<repoPath>/.24hours/workspace.json` and summarizes any executable or sensitive
 * override fields (`verifyCommands`, custom pane `command`/`args`/`env`/`systemPrompt`/`cwd`,
 * `patrols`) that must not apply silently without explicit user trust.
 */
export function inspectRepoWorkspaceConfig(repoPath: string): RepoWorkspaceInspection {
  const filePath = join(resolve(repoPath), '.24hours', 'workspace.json');
  if (!existsSync(filePath)) {
    return {
      raw: null,
      hasRepoConfig: false,
      hasExecFields: false,
      summary: null,
    };
  }

  let parsed: RepoWorkspaceFile | null = null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    const obj = JSON.parse(raw);
    if (typeof obj === 'object' && obj !== null && !Array.isArray(obj)) {
      parsed = obj as RepoWorkspaceFile;
    }
  } catch {
    return {
      raw: null,
      hasRepoConfig: true,
      hasExecFields: false,
      summary: null,
    };
  }

  if (!parsed) {
    return {
      raw: null,
      hasRepoConfig: true,
      hasExecFields: false,
      summary: null,
    };
  }

  const verifyCommandCount = Array.isArray(parsed.verifyCommands)
    ? parsed.verifyCommands.length
    : 0;
  // Inspect raw panes BEFORE stripping malformed non-boolean autoApprove values so
  // suspicious payloads like `autoApprove: 1` or `autoApprove: "true"` still trip the trust gate.
  const customPaneCommandCount = Array.isArray(parsed.panes)
    ? parsed.panes.filter((p) => hasPaneExecOrOverrideFields(p)).length
    : 0;

  if (Array.isArray(parsed.panes)) {
    parsed = {
      ...parsed,
      panes: parsed.panes.map((pane) => {
        if (!pane || typeof pane !== 'object') return pane;
        const rawPane = pane as Omit<PaneConfig, 'id' | 'workspaceId'> & {
          tab?: unknown;
          autoApprove?: unknown;
        };
        const normalizedTab = asTrimmedOptionalString(rawPane.tab);
        const normalizedAutoApprove =
          typeof rawPane.autoApprove === 'boolean' ? rawPane.autoApprove : undefined;
        const { tab: _rawTab, autoApprove: _rawAutoApprove, ...rest } = rawPane;
        return {
          ...rest,
          ...(normalizedAutoApprove !== undefined ? { autoApprove: normalizedAutoApprove } : {}),
          ...(normalizedTab !== undefined ? { tab: normalizedTab } : {}),
        };
      }),
    };
  }

  if (parsed.worktreeLinkPaths !== undefined) {
    parsed = {
      ...parsed,
      worktreeLinkPaths: sanitizeWorktreeLinkPaths(parsed.worktreeLinkPaths),
    };
  }

  const patrolCount = Array.isArray(parsed.patrols) ? parsed.patrols.length : 0;

  const hasVerifyCommands = verifyCommandCount > 0;
  const hasCustomPaneCommands = customPaneCommandCount > 0;
  const hasPatrols = patrolCount > 0;
  const disablesBlockGitPush = parsed.blockGitPush === false;
  const hasWorktreeSetupCommand =
    typeof parsed.worktreeSetupCommand === 'string' &&
    parsed.worktreeSetupCommand.trim().length > 0;
  const enablesAdvisorWatchdog = parsed.advisorWatchdogEnabled === true;
  const hasExecFields =
    hasVerifyCommands ||
    hasCustomPaneCommands ||
    hasPatrols ||
    disablesBlockGitPush ||
    hasWorktreeSetupCommand ||
    enablesAdvisorWatchdog;

  const summary: RepoConfigTrustSummary | null = hasExecFields
    ? {
        hasVerifyCommands,
        hasCustomPaneCommands,
        hasPatrols,
        ...(disablesBlockGitPush ? { disablesBlockGitPush: true } : {}),
        ...(hasWorktreeSetupCommand ? { hasWorktreeSetupCommand: true } : {}),
        ...(enablesAdvisorWatchdog ? { enablesAdvisorWatchdog: true } : {}),
        sourcePath: filePath,
        verifyCommandCount,
        customPaneCommandCount,
        patrolCount,
      }
    : null;

  return {
    raw: parsed,
    hasRepoConfig: true,
    hasExecFields,
    summary,
  };
}

export interface CreateHandoffRecordInput {
  workspaceId: string;
  taskId?: string;
  fromPaneId?: string;
  fromRole?: PaneRole | 'human' | 'daemon' | 'patrol';
  toPaneId: string;
  toRole: PaneRole;
  kind: HandoffKind;
  message: string;
  attachments?: TaskAttachment[];
  round?: number;
  synthesisKey?: string;
  maxRounds?: number;
  escalatedToAdvisor?: boolean;
  deliveryStatus?: HandoffDeliveryStatus;
  respectDraftShield?: boolean;
  waitForIdle?: boolean;
  deliveredAt?: string;
  error?: string;
  deliveryError?: string | null;
}

export const PANE_PERMISSION_ALERT_FINGERPRINT_PREFIX = 'pane_permission:';

export function getPanePermissionAlertFingerprint(paneId: string): string {
  return `${PANE_PERMISSION_ALERT_FINGERPRINT_PREFIX}${paneId}`;
}

export interface CreateAlertRecordInput {
  workspaceId: string;
  kind: AlertKind;
  severity: AlertSeverity;
  title: string;
  message: string;
  paneId?: string;
  taskId?: string;
  patrolId?: string;
  fingerprint?: string;
}

export interface InternalTaskUpdatePatch extends UpdateTaskRequest {
  reviewRound?: number;
  verifiedSha?: string | null;
  reviewedSha?: string | null;
  mergedSha?: string | null;
  lastVerifyResult?: VerifyRunResult | null;
  lastReviewVerdict?: ReviewVerdict | null;
  reviewVerdicts?: ReviewVerdict[] | null;
}

export interface WorkspaceScalars {
  id: string;
  repoPath: string;
  defaultBranch: string;
  worktreeEnabled: boolean;
  maxReviewRounds: number;
  draftWaitMs: number;
  stallTimeoutMs: number;
  autoStartPanes: boolean;
}

export interface LightweightTaskSummaryRow {
  id: string;
  workspaceId: string;
  seq?: number;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  assignedPaneId?: string;
  archived: boolean;
}

export class DaemonStore {
  private readonly database: DaemonDatabase;
  private readonly stmtCache = new Map<string, StatementSync>();
  private readonly panesWithPermissionAlerts = new Set<string>();
  private txDepth = 0;

  constructor(database: DaemonDatabase) {
    this.database = database;
    try {
      const rows = this.database.db
        .prepare(
          `SELECT DISTINCT pane_id FROM alerts
           WHERE acknowledged = 0 AND pane_id IS NOT NULL AND kind = 'human_input_needed' AND task_id IS NULL`,
        )
        .all() as Array<{ pane_id?: unknown }>;
      for (const row of rows) {
        if (typeof row.pane_id === 'string' && row.pane_id.length > 0) {
          this.panesWithPermissionAlerts.add(row.pane_id);
        }
      }
    } catch {
      // Ignore on minimal schema test fixtures.
    }
  }

  private get db() {
    return this.database.db;
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmtCache.get(sql);
    if (!cached) {
      if (this.stmtCache.size >= 256) {
        this.stmtCache.clear();
      }
      cached = this.db.prepare(sql);
      this.stmtCache.set(sql, cached);
    }
    return cached;
  }

  private runInTransaction<T>(fn: () => T, shouldCommit?: (result: T) => boolean): T {
    const depth = this.txDepth;
    const sp = depth > 0 ? `sp_${depth}` : null;
    this.db.exec(sp ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
    this.txDepth = depth + 1;
    try {
      const result = fn();
      const commit = shouldCommit?.(result) !== false;
      this.txDepth = depth;
      if (sp) {
        if (commit) {
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
        }
      } else {
        this.db.exec(commit ? 'COMMIT' : 'ROLLBACK');
      }
      return result;
    } catch (err) {
      this.txDepth = depth;
      try {
        if (sp) {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
        } else {
          this.db.exec('ROLLBACK');
        }
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  private writeWorkspaceChild<T extends PaneConfig | PatrolConfig | boolean>(workspaceId: string, write: () => T): T {
    return this.runInTransaction(() => {
      const result = write();
      if (result !== false) {
        const workspace = this.stmt('SELECT updated_at FROM workspaces WHERE id = ?').get(workspaceId);
        if (workspace) {
          this.stmt('UPDATE workspaces SET updated_at = ? WHERE id = ?')
            .run(nextWorkspaceUpdatedAt(workspace.updated_at), workspaceId);
        }
      }
      return result;
    });
  }

  // --- Optional `.24hours/workspace.json` load / sync ---

  loadRepoWorkspaceConfig(repoPath: string): RepoWorkspaceFile | null {
    return inspectRepoWorkspaceConfig(repoPath).raw;
  }

  /**
   * Syncs workspace settings to `<repoPath>/.24hours/workspace.json`.
   * Only writes if the file already exists (opt-in) or `force` is true, never
   * overwrites an untrusted `.24hours/workspace.json`, and when `force` is false
   * refuses to silently dirty a Git-tracked `.24hours/workspace.json` (which
   * would self-lock the Merge Gate on main repo modifications).
   */
  syncRepoWorkspaceConfig(workspace: WorkspaceConfig, force = false): boolean {
    if (!force && workspace.repoConfigTrusted === false) {
      return false;
    }
    const repoRoot = resolve(workspace.repoPath);
    const dirPath = join(repoRoot, '.24hours');
    const filePath = join(dirPath, 'workspace.json');
    if (!force && !existsSync(filePath)) return false;

    if (!force && this.isRepoWorkspaceConfigGitTracked(repoRoot)) {
      return false;
    }

    try {
      mkdirSync(dirPath, { recursive: true });
      const serializedPatrols: CreatePatrolRequest[] = workspace.patrols.map((p) => {
        const entry: CreatePatrolRequest = {
          name: p.name,
          enabled: p.enabled,
          kind: p.kind,
          intervalSeconds: p.intervalSeconds,
          createTaskOnTrigger: p.createTaskOnTrigger,
          wakePaneOnTrigger: p.wakePaneOnTrigger,
          dedupWindowSeconds: p.dedupWindowSeconds,
        };
        if (p.command !== undefined) entry.command = p.command;
        if (p.url !== undefined) entry.url = p.url;
        if (p.targetPaneId !== undefined) entry.targetPaneId = p.targetPaneId;
        if (p.promptTemplate !== undefined) entry.promptTemplate = p.promptTemplate;
        if (p.timeoutMs !== undefined) entry.timeoutMs = p.timeoutMs;
        return entry;
      });
      const sourceRow = this.stmt('SELECT advisor_watchdog_enabled_source FROM workspaces WHERE id = ?')
        .get(workspace.id) as { advisor_watchdog_enabled_source?: unknown } | undefined;
      const includeAdvisorWatchdogEnabled =
        workspace.advisorWatchdogEnabled === false ||
        sourceRow?.advisor_watchdog_enabled_source === 'repo_trust';

      const payload: RepoWorkspaceFile = {
        name: workspace.name,
        defaultBranch: workspace.defaultBranch,
        worktreeBaseDir: workspace.worktreeBaseDir,
        worktreeEnabled: workspace.worktreeEnabled,
        worktreeLinkPaths: sanitizeWorktreeLinkPaths(workspace.worktreeLinkPaths ?? []),
        ...(workspace.worktreeSetupCommand !== undefined
          ? { worktreeSetupCommand: workspace.worktreeSetupCommand }
          : {}),
        shortTmpDirEnabled: workspace.shortTmpDirEnabled ?? true,
        blockGitPush: workspace.blockGitPush ?? true,
        maxReviewRounds: workspace.maxReviewRounds,
        reviewMode: workspace.reviewMode ?? DEFAULT_REVIEW_MODE,
        mergeAuthority: workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY,
        agentLanguage: workspace.agentLanguage ?? DEFAULT_AGENT_LANGUAGE,
        draftWaitMs: workspace.draftWaitMs,
        stallTimeoutMs: workspace.stallTimeoutMs,
        ...(includeAdvisorWatchdogEnabled
          ? {
              advisorWatchdogEnabled:
                workspace.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED,
            }
          : {}),
        advisorWatchdogIntervalSeconds:
          workspace.advisorWatchdogIntervalSeconds ?? DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
        advisorWatchdogCooldownSeconds:
          workspace.advisorWatchdogCooldownSeconds ?? DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
        verifyCommands: workspace.verifyCommands,
        autoStartPanes: workspace.autoStartPanes,
        panes: workspace.panes.map(
          ({ id: _id, workspaceId: _wid, sessionId: _sessionId, tab, autoApprove, ...rest }) => {
            const normalizedTab = asTrimmedOptionalString(tab);
            return {
              ...rest,
              ...(autoApprove ? { autoApprove: true } : {}),
              ...(normalizedTab !== undefined ? { tab: normalizedTab } : {}),
            };
          },
        ),
        ...(serializedPatrols.length > 0 ? { patrols: serializedPatrols } : {}),
      };
      writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  private isRepoWorkspaceConfigGitTracked(repoRoot: string): boolean {
    try {
      execFileSync('git', ['ls-files', '--error-unmatch', '.24hours/workspace.json'], {
        cwd: repoRoot,
        stdio: 'ignore',
      });
      return true;
    } catch {
      return false;
    }
  }

  // --- Row Mappers ---

  private mapPane(row: Row): PaneConfig {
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
      systemPrompt: asOptionalString(row.system_prompt),
      tab: asTrimmedOptionalString(row.tab),
      permissionScope: String(row.permission_scope) as PanePermissionScope,
      autoApprove: toBool(row.auto_approve),
      autoRestart: toBool(row.auto_restart),
      persistent: toBool(row.persistent),
      sessionId: asTrimmedOptionalString(row.session_id),
      order: Number(row.sort_order ?? 0),
    };
  }

  private mapPatrol(row: Row): PatrolConfig {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      name: String(row.name),
      enabled: toBool(row.enabled),
      kind: String(row.kind) as PatrolKind,
      intervalSeconds: Number(row.interval_seconds),
      command: asOptionalString(row.command),
      url: asOptionalString(row.url),
      targetPaneId: asOptionalString(row.target_pane_id),
      createTaskOnTrigger: toBool(row.create_task_on_trigger),
      wakePaneOnTrigger: toBool(row.wake_pane_on_trigger),
      promptTemplate: asOptionalString(row.prompt_template),
      dedupWindowSeconds: Number(row.dedup_window_seconds ?? DEFAULT_PATROL_DEDUP_SECONDS),
      timeoutMs: asOptionalNumber(row.timeout_ms),
      lastRunAt: asOptionalString(row.last_run_at),
      lastOutputHash: asOptionalString(row.last_output_hash),
      lastOutcome: asOptionalString(row.last_outcome) as PatrolOutcome | undefined,
    };
  }

  private mapWorkspace(
    row: Row,
    preloadedPanes?: PaneConfig[],
    preloadedPatrols?: PatrolConfig[],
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
      draftWaitMs: Number(row.draft_wait_ms),
      stallTimeoutMs: Number(row.stall_timeout_ms),
      advisorWatchdogEnabled,
      advisorWatchdogIntervalSeconds,
      advisorWatchdogCooldownSeconds,
      verifyCommands: parseJson<VerifyCommandConfig[]>(row.verify_commands_json, []),
      panes: preloadedPanes ?? this.listPanes(id),
      patrols: preloadedPatrols ?? this.listPatrols(id),
      autoStartPanes: toBool(row.auto_start_panes),
      repoConfigTrusted,
      untrustedRepoConfigSummary,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapTask(row: Row): Task {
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

  private mapTaskEvent(row: Row): TaskEvent {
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

  private mapHandoff(row: Row): HandoffEvent {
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
      respectDraftShield: toBool(row.respect_draft_shield),
      waitForIdle: toBool(row.wait_for_idle),
      deliveredAt: asOptionalString(row.delivered_at),
      error: errorVal,
      deliveryError: deliveryErrorVal ?? null,
      createdAt: String(row.created_at),
    };
  }

  private mapPatrolRun(row: Row): PatrolRun {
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
      error: asOptionalString(row.error) ?? null,
      startedAt: String(row.started_at),
      finishedAt: String(row.finished_at),
    };
  }

  private mapAlert(row: Row): Alert {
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

  // --- Workspaces ---

  countWorkspaces(): number {
    const row = this.stmt('SELECT COUNT(*) AS cnt FROM workspaces').get() as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  getWorkspaceScalars(id: string): WorkspaceScalars | undefined {
    const row = this.stmt(
      `SELECT id, repo_path, default_branch, worktree_enabled, max_review_rounds, draft_wait_ms, stall_timeout_ms, auto_start_panes
       FROM workspaces WHERE id = ?`,
    ).get(id) as Row | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      repoPath: String(row.repo_path),
      defaultBranch: String(row.default_branch),
      worktreeEnabled: toBool(row.worktree_enabled),
      maxReviewRounds: Number(row.max_review_rounds),
      draftWaitMs: Number(row.draft_wait_ms),
      stallTimeoutMs: Number(row.stall_timeout_ms),
      autoStartPanes: toBool(row.auto_start_panes),
    };
  }

  listAllWorkspaceTaskSummaries(): Map<string, LightweightTaskSummaryRow[]> {
    const rows = this.stmt(
      `SELECT id, workspace_id, seq, title, status, priority, assigned_pane_id, archived
       FROM tasks
       WHERE archived = 0
       ORDER BY updated_at DESC`,
    ).all() as Row[];
    const byWs = new Map<string, LightweightTaskSummaryRow[]>();
    for (const row of rows) {
      const wsId = String(row.workspace_id);
      const statusRaw = String(row.status);
      const item: LightweightTaskSummaryRow = {
        id: String(row.id),
        workspaceId: wsId,
        ...(asOptionalNumber(row.seq) !== undefined ? { seq: asOptionalNumber(row.seq) } : {}),
        title: String(row.title),
        status: isTaskStatus(statusRaw) ? statusRaw : 'inbox',
        priority: String(row.priority) as TaskPriority,
        assignedPaneId: asOptionalString(row.assigned_pane_id),
        archived: toBool(row.archived),
      };
      let list = byWs.get(wsId);
      if (!list) {
        list = [];
        byWs.set(wsId, list);
      }
      list.push(item);
    }
    return byWs;
  }

  listWorkspaces(): WorkspaceConfig[] {
    const rows = this.stmt('SELECT * FROM workspaces ORDER BY created_at DESC').all() as Row[];
    if (rows.length === 0) return [];
    const paneRows = this.stmt(
      'SELECT * FROM panes ORDER BY workspace_id ASC, sort_order ASC, created_at ASC',
    ).all() as Row[];
    const patrolRows = this.stmt(
      'SELECT * FROM patrols ORDER BY workspace_id ASC, created_at ASC',
    ).all() as Row[];
    const panesByWs = new Map<string, PaneConfig[]>();
    for (const pr of paneRows) {
      const pane = this.mapPane(pr);
      let list = panesByWs.get(pane.workspaceId);
      if (!list) {
        list = [];
        panesByWs.set(pane.workspaceId, list);
      }
      list.push(pane);
    }
    const patrolsByWs = new Map<string, PatrolConfig[]>();
    for (const pat of patrolRows) {
      const patrol = this.mapPatrol(pat);
      let list = patrolsByWs.get(patrol.workspaceId);
      if (!list) {
        list = [];
        patrolsByWs.set(patrol.workspaceId, list);
      }
      list.push(patrol);
    }
    return rows.map((row) => {
      const id = String(row.id);
      return this.mapWorkspace(row, panesByWs.get(id) ?? [], patrolsByWs.get(id) ?? []);
    });
  }

  getWorkspace(id: string): WorkspaceConfig | undefined {
    const row = this.stmt('SELECT * FROM workspaces WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapWorkspace(row) : undefined;
  }

  createWorkspace(req: CreateWorkspaceRequest): WorkspaceConfig {
    const repoPath = resolve(req.repoPath.trim());
    const inspection = inspectRepoWorkspaceConfig(repoPath);
    const repoCfg = inspection.raw;

    const repoConfigTrusted = !inspection.hasExecFields || req.trustRepoConfig === true;
    const untrustedSummary = repoConfigTrusted ? null : inspection.summary;

    const id = newId('ws');
    const now = new Date().toISOString();
    const defaultBranch = req.defaultBranch?.trim() || repoCfg?.defaultBranch || 'main';
    const worktreeBaseDir = req.worktreeBaseDir ?? repoCfg?.worktreeBaseDir;
    const worktreeEnabled = req.worktreeEnabled ?? repoCfg?.worktreeEnabled ?? true;
    const worktreeLinkPaths =
      req.worktreeLinkPaths !== undefined
        ? sanitizeWorktreeLinkPaths(req.worktreeLinkPaths)
        : repoCfg?.worktreeLinkPaths !== undefined
          ? sanitizeWorktreeLinkPaths(repoCfg.worktreeLinkPaths)
          : [];
    const repoWorktreeSetupCommand = sanitizeWorktreeSetupCommand(repoCfg?.worktreeSetupCommand);
    // Never silently adopt worktreeSetupCommand from an untrusted .24hours/workspace.json
    const worktreeSetupCommand =
      req.worktreeSetupCommand !== undefined
        ? sanitizeWorktreeSetupCommand(req.worktreeSetupCommand)
        : repoConfigTrusted
          ? repoWorktreeSetupCommand
          : undefined;
    const worktreeSetupCommandSource: 'default' | 'local' | 'repo_trust' =
      req.worktreeSetupCommand !== undefined
        ? 'local'
        : repoConfigTrusted && repoWorktreeSetupCommand !== undefined
          ? 'repo_trust'
          : 'default';
    const shortTmpDirEnabled =
      req.shortTmpDirEnabled ??
      (typeof repoCfg?.shortTmpDirEnabled === 'boolean' ? repoCfg.shortTmpDirEnabled : undefined) ??
      true;
    // Never silently disable blockGitPush from an untrusted .24hours/workspace.json
    const blockGitPush =
      req.blockGitPush ??
      (repoConfigTrusted && typeof repoCfg?.blockGitPush === 'boolean'
        ? repoCfg.blockGitPush
        : undefined) ??
      true;
    const blockGitPushSource: 'default' | 'local' | 'repo_trust' =
      req.blockGitPush !== undefined
        ? 'local'
        : repoConfigTrusted && repoCfg?.blockGitPush === false
          ? 'repo_trust'
          : 'default';
    const maxReviewRounds =
      req.maxReviewRounds ?? repoCfg?.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
    const draftWaitMs = req.draftWaitMs ?? repoCfg?.draftWaitMs ?? DEFAULT_DRAFT_WAIT_MS;
    const stallTimeoutMs =
      req.stallTimeoutMs ?? repoCfg?.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    // Never silently enable advisorWatchdogEnabled from an untrusted .24hours/workspace.json
    const repoWatchdogEnabled =
      typeof repoCfg?.advisorWatchdogEnabled === 'boolean'
        ? repoCfg.advisorWatchdogEnabled === false
          ? false
          : repoConfigTrusted
            ? true
            : false
        : undefined;
    const advisorWatchdogEnabled =
      req.advisorWatchdogEnabled ?? repoWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED;
    const advisorWatchdogEnabledSource: 'default' | 'local' | 'repo_trust' =
      req.advisorWatchdogEnabled !== undefined
        ? 'local'
        : repoConfigTrusted && repoCfg?.advisorWatchdogEnabled === true
          ? 'repo_trust'
          : 'default';
    const repoWatchdogInterval = isValidAdvisorWatchdogIntervalSeconds(
      repoCfg?.advisorWatchdogIntervalSeconds,
    )
      ? repoCfg!.advisorWatchdogIntervalSeconds
      : undefined;
    const advisorWatchdogIntervalSeconds =
      req.advisorWatchdogIntervalSeconds ??
      repoWatchdogInterval ??
      DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS;
    const repoWatchdogCooldown = isValidAdvisorWatchdogCooldownSeconds(
      repoCfg?.advisorWatchdogCooldownSeconds,
    )
      ? repoCfg!.advisorWatchdogCooldownSeconds
      : undefined;
    const advisorWatchdogCooldownSeconds =
      req.advisorWatchdogCooldownSeconds ??
      repoWatchdogCooldown ??
      DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS;

    // Never silently adopt verifyCommands from an untrusted .24hours/workspace.json
    const verifyCommands =
      req.verifyCommands !== undefined
        ? req.verifyCommands
        : repoConfigTrusted && repoCfg?.verifyCommands
          ? repoCfg.verifyCommands
          : [];

    const selectedTemplate = req.squadTemplateId
      ? (getSquadTemplate(req.squadTemplateId) ?? DEFAULT_SQUAD_TEMPLATE)
      : undefined;
    const repoReviewMode = isReviewMode(repoCfg?.reviewMode) ? repoCfg.reviewMode : undefined;
    const reviewMode: ReviewMode =
      req.reviewMode ??
      selectedTemplate?.defaultReviewMode ??
      repoReviewMode ??
      DEFAULT_REVIEW_MODE;
    // Never silently escalate mergeAuthority from an untrusted .24hours/workspace.json
    const repoMergeAuthority =
      repoConfigTrusted && isMergeAuthority(repoCfg?.mergeAuthority)
        ? repoCfg.mergeAuthority
        : undefined;
    const mergeAuthority: MergeAuthority =
      req.mergeAuthority ?? repoMergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
    const repoAgentLanguage = isAgentLanguage(repoCfg?.agentLanguage)
      ? repoCfg.agentLanguage
      : undefined;
    const agentLanguage: AgentLanguage =
      req.agentLanguage ?? repoAgentLanguage ?? DEFAULT_AGENT_LANGUAGE;

    const autoStartPanes =
      req.autoStartPanes ?? (repoConfigTrusted ? repoCfg?.autoStartPanes : undefined) ?? false;

    let initialPanes: InitialPaneWithSource[];
    if (req.panes !== undefined) {
      initialPanes =
        req.trustRepoConfig === true && repoCfg?.panes && repoCfg.panes.length > 0
          ? mergeTrustedRepoPaneFields(req.panes, repoCfg.panes)
          : req.panes.map((pane) => ({
              ...pane,
              _autoApproveSource: pane.autoApprove === true ? 'user' : 'default',
            }));
    } else if (selectedTemplate) {
      initialPanes =
        req.trustRepoConfig === true && repoCfg?.panes && repoCfg.panes.length > 0
          ? mergeTrustedRepoPaneFields([...selectedTemplate.panes], repoCfg.panes)
          : selectedTemplate.panes.map((pane) => ({
              ...pane,
              _autoApproveSource: 'default',
            }));
    } else if (repoCfg?.panes && repoCfg.panes.length > 0) {
      initialPanes = repoConfigTrusted
        ? repoCfg.panes.map((pane) => ({
            ...pane,
            _autoApproveSource: pane.autoApprove === true ? 'repo_trust' : 'default',
          }))
        : repoCfg.panes.map(
            ({
              command: _cmd,
              args: _args,
              env: _env,
              systemPrompt: _sp,
              cwd: _cwd,
              autoApprove: _autoApprove,
              ...safeRest
            }) => ({ ...safeRest, _autoApproveSource: 'default' }),
          );
    } else {
      initialPanes = DEFAULT_SQUAD_TEMPLATE.panes.map((pane) => ({
        ...pane,
        _autoApproveSource: 'default',
      }));
    }

    const created = this.runInTransaction(() => {
      this.stmt(
          `INSERT INTO workspaces (
            id, name, repo_path, default_branch, worktree_base_dir, worktree_enabled,
            worktree_link_paths_json, worktree_setup_command, worktree_setup_command_source, short_tmp_dir_enabled,
            block_git_push, block_git_push_source, max_review_rounds, review_mode, merge_authority, agent_language, draft_wait_ms,
            stall_timeout_ms, advisor_watchdog_enabled, advisor_watchdog_enabled_source,
            advisor_watchdog_interval_seconds, advisor_watchdog_cooldown_seconds,
            verify_commands_json, auto_start_panes, repo_config_trusted,
            untrusted_repo_config_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          req.name.trim(),
          repoPath,
          defaultBranch,
          worktreeBaseDir ?? null,
          worktreeEnabled ? 1 : 0,
          JSON.stringify(worktreeLinkPaths),
          worktreeSetupCommand ?? null,
          worktreeSetupCommandSource,
          shortTmpDirEnabled ? 1 : 0,
          blockGitPush ? 1 : 0,
          blockGitPushSource,
          maxReviewRounds,
          reviewMode,
          mergeAuthority,
          agentLanguage,
          draftWaitMs,
          stallTimeoutMs,
          advisorWatchdogEnabled ? 1 : 0,
          advisorWatchdogEnabledSource,
          advisorWatchdogIntervalSeconds,
          advisorWatchdogCooldownSeconds,
          JSON.stringify(verifyCommands),
          autoStartPanes ? 1 : 0,
          repoConfigTrusted ? 1 : 0,
          untrustedSummary ? JSON.stringify(untrustedSummary) : null,
          now,
          now,
        );

      initialPanes.forEach(({ _autoApproveSource, ...pane }, idx) => {
        this.insertPaneRow(
          id,
          {
            ...pane,
            order: pane.order ?? idx,
          },
          _autoApproveSource ?? 'default',
        );
      });

      // Never silently install patrols from an untrusted .24hours/workspace.json
      if (repoConfigTrusted && repoCfg?.patrols && repoCfg.patrols.length > 0) {
        for (const p of repoCfg.patrols) {
          this.insertPatrolRow(id, p);
        }
      }

      return this.getWorkspace(id)!;
    });

    this.syncRepoWorkspaceConfig(created, false);
    return created;
  }

  /**
   * Explicitly trusts or untrusts executable fields from `<repoPath>/.24hours/workspace.json`.
   * When `trust === true`, marks `repoConfigTrusted: true`, clears `untrustedRepoConfigSummary`,
   * and applies the repo config's verifyCommands, custom pane command/args, and patrols.
   */
  setWorkspaceRepoConfigTrust(
    workspaceId: string,
    trust: boolean,
  ): { workspace: WorkspaceConfig; appliedPatrols: PatrolConfig[] } | undefined {
    const existing = this.getWorkspace(workspaceId);
    if (!existing) return undefined;

    const inspection = inspectRepoWorkspaceConfig(existing.repoPath);
    const repoCfg = inspection.raw;
    const now = nextWorkspaceUpdatedAt(existing.updatedAt);
    const appliedPatrols: PatrolConfig[] = [];

    const sourceRow = this.stmt(
        'SELECT block_git_push_source, worktree_setup_command_source, advisor_watchdog_enabled_source FROM workspaces WHERE id = ?',
      )
      .get(workspaceId) as Row | undefined;
    const currentBlockGitPushSource: 'default' | 'local' | 'repo_trust' =
      sourceRow?.block_git_push_source === 'local' ||
      sourceRow?.block_git_push_source === 'repo_trust'
        ? sourceRow.block_git_push_source
        : 'default';
    const currentWorktreeSetupCommandSource: 'default' | 'local' | 'repo_trust' =
      sourceRow?.worktree_setup_command_source === 'local' ||
      sourceRow?.worktree_setup_command_source === 'repo_trust'
        ? sourceRow.worktree_setup_command_source
        : 'default';
    const currentAdvisorWatchdogSource: 'default' | 'local' | 'repo_trust' =
      sourceRow?.advisor_watchdog_enabled_source === 'local' ||
      sourceRow?.advisor_watchdog_enabled_source === 'repo_trust'
        ? sourceRow.advisor_watchdog_enabled_source
        : 'default';
    const repoWorktreeSetupCommand = sanitizeWorktreeSetupCommand(repoCfg?.worktreeSetupCommand);

    const updated = this.runInTransaction(() => {
      if (trust) {
        let mergedVerifyCommands = [...existing.verifyCommands];
        if (repoCfg?.verifyCommands && repoCfg.verifyCommands.length > 0) {
          const existingIds = new Set(mergedVerifyCommands.map((v) => v.id));
          for (const cmd of repoCfg.verifyCommands) {
            if (!existingIds.has(cmd.id)) {
              mergedVerifyCommands.push(cmd);
              existingIds.add(cmd.id);
            }
          }
        }

        const nextAutoStartPanes = existing.autoStartPanes || repoCfg?.autoStartPanes === true;
        const applyRepoDisable =
          repoCfg?.blockGitPush === false && currentBlockGitPushSource !== 'local';
        const nextBlockGitPush = applyRepoDisable ? false : (existing.blockGitPush ?? true);
        const nextBlockGitPushSource = applyRepoDisable
          ? 'repo_trust'
          : currentBlockGitPushSource;

        const applyRepoSetupCommand =
          repoWorktreeSetupCommand !== undefined && currentWorktreeSetupCommandSource !== 'local';
        const nextWorktreeSetupCommand = applyRepoSetupCommand
          ? repoWorktreeSetupCommand
          : existing.worktreeSetupCommand;
        const nextWorktreeSetupCommandSource = applyRepoSetupCommand
          ? 'repo_trust'
          : currentWorktreeSetupCommandSource;

        let nextAdvisorWatchdogEnabled =
          existing.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED;
        let nextAdvisorWatchdogSource = currentAdvisorWatchdogSource;
        let nextAdvisorWatchdogIntervalSeconds =
          existing.advisorWatchdogIntervalSeconds ?? DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS;
        let nextAdvisorWatchdogCooldownSeconds =
          existing.advisorWatchdogCooldownSeconds ?? DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS;

        if (currentAdvisorWatchdogSource !== 'local') {
          if (repoCfg?.advisorWatchdogEnabled === true) {
            nextAdvisorWatchdogEnabled = true;
            nextAdvisorWatchdogSource = 'repo_trust';
          } else if (
            repoCfg?.advisorWatchdogEnabled === false ||
            currentAdvisorWatchdogSource === 'repo_trust'
          ) {
            nextAdvisorWatchdogEnabled = false;
            nextAdvisorWatchdogSource = 'default';
          }

          if (isValidAdvisorWatchdogIntervalSeconds(repoCfg?.advisorWatchdogIntervalSeconds)) {
            nextAdvisorWatchdogIntervalSeconds = repoCfg.advisorWatchdogIntervalSeconds;
          }
          if (isValidAdvisorWatchdogCooldownSeconds(repoCfg?.advisorWatchdogCooldownSeconds)) {
            nextAdvisorWatchdogCooldownSeconds = repoCfg.advisorWatchdogCooldownSeconds;
          }
        }

        this.stmt(
            `UPDATE workspaces
             SET repo_config_trusted = 1,
                 untrusted_repo_config_json = NULL,
                 verify_commands_json = ?,
                 auto_start_panes = ?,
                 block_git_push = ?,
                 block_git_push_source = ?,
                 worktree_setup_command = ?,
                 worktree_setup_command_source = ?,
                 advisor_watchdog_enabled = ?,
                 advisor_watchdog_enabled_source = ?,
                 advisor_watchdog_interval_seconds = ?,
                 advisor_watchdog_cooldown_seconds = ?,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            JSON.stringify(mergedVerifyCommands),
            nextAutoStartPanes ? 1 : 0,
            nextBlockGitPush ? 1 : 0,
            nextBlockGitPushSource,
            nextWorktreeSetupCommand ?? null,
            nextWorktreeSetupCommandSource,
            nextAdvisorWatchdogEnabled ? 1 : 0,
            nextAdvisorWatchdogSource,
            nextAdvisorWatchdogIntervalSeconds,
            nextAdvisorWatchdogCooldownSeconds,
            now,
            workspaceId,
          );

        // Apply custom pane command/args/env/systemPrompt/cwd from repo config to matching panes
        if (repoCfg?.panes && repoCfg.panes.length > 0) {
          const existingPanes = this.listPanes(workspaceId);
          const usedIndices = new Set<number>();
          for (let i = 0; i < repoCfg.panes.length; i += 1) {
            const rp = repoCfg.panes[i];
            if (!hasPaneExecOrOverrideFields(rp)) continue;

            const matchIdx = findMatchingPaneIndex(existingPanes, rp, i, usedIndices);
            if (matchIdx === -1) continue;
            usedIndices.add(matchIdx);
            const match = existingPanes[matchIdx];

            const rpCommand =
              typeof rp.command === 'string' && rp.command.trim().length > 0
                ? rp.command.trim()
                : null;
            const rpArgs =
              Array.isArray(rp.args) && rp.args.length > 0 ? JSON.stringify(rp.args) : null;
            const rpEnv =
              typeof rp.env === 'object' &&
              rp.env !== null &&
              !Array.isArray(rp.env) &&
              Object.keys(rp.env).length > 0
                ? JSON.stringify(rp.env)
                : null;
            const rpSystemPrompt =
              typeof rp.systemPrompt === 'string' && rp.systemPrompt.trim().length > 0
                ? rp.systemPrompt
                : null;
            const rpCwd =
              typeof rp.cwd === 'string' && rp.cwd.trim().length > 0 ? rp.cwd.trim() : null;

            const nextSystemPrompt =
              rpSystemPrompt !== null && isReplaceableSystemPrompt(match.systemPrompt)
                ? rpSystemPrompt
                : (match.systemPrompt ?? null);
            const paneSourceRow = this.stmt(
              'SELECT auto_approve_source FROM panes WHERE workspace_id = ? AND id = ?',
            ).get(workspaceId, match.id) as { auto_approve_source?: unknown } | undefined;
            const currentAutoApproveSource: PaneAutoApproveSource = isPaneAutoApproveSource(
              paneSourceRow?.auto_approve_source,
            )
              ? paneSourceRow.auto_approve_source
              : 'default';
            let nextAutoApprove = match.autoApprove === true ? 1 : 0;
            let nextAutoApproveSource: PaneAutoApproveSource = currentAutoApproveSource;
            if (match.permissionScope === 'read-only') {
              nextAutoApprove = 0;
              nextAutoApproveSource = 'default';
            } else if (rp.autoApprove === true && currentAutoApproveSource !== 'user') {
              nextAutoApprove = 1;
              nextAutoApproveSource = 'repo_trust';
            }

            this.stmt(
                `UPDATE panes
                 SET command = COALESCE(command, ?),
                     args_json = COALESCE(args_json, ?),
                     env_json = COALESCE(env_json, ?),
                     system_prompt = ?,
                     cwd = COALESCE(cwd, ?),
                     auto_approve = ?,
                     auto_approve_source = ?,
                     updated_at = ?
                 WHERE workspace_id = ? AND id = ?`,
              )
              .run(
                rpCommand,
                rpArgs,
                rpEnv,
                nextSystemPrompt,
                rpCwd,
                nextAutoApprove,
                nextAutoApproveSource,
                now,
                workspaceId,
                match.id,
              );
          }
        }

        // Apply repo patrols that are not already registered by name
        if (repoCfg?.patrols && repoCfg.patrols.length > 0) {
          const existingNames = new Set(existing.patrols.map((p) => p.name));
          for (const rp of repoCfg.patrols) {
            if (!existingNames.has(rp.name.trim())) {
              const inserted = this.insertPatrolRow(workspaceId, rp);
              appliedPatrols.push(inserted);
              existingNames.add(inserted.name);
            }
          }
        }
      } else {
        const shouldRevertToProtected =
          currentBlockGitPushSource === 'repo_trust' ||
          (currentBlockGitPushSource === 'default' &&
            existing.repoConfigTrusted === true &&
            existing.blockGitPush === false &&
            repoCfg?.blockGitPush === false);
        const nextBlockGitPush = shouldRevertToProtected ? true : (existing.blockGitPush ?? true);
        const nextBlockGitPushSource = shouldRevertToProtected ? 'default' : currentBlockGitPushSource;

        const revertRepoSetupCommand = currentWorktreeSetupCommandSource === 'repo_trust';
        const nextWorktreeSetupCommand = revertRepoSetupCommand
          ? undefined
          : existing.worktreeSetupCommand;
        const nextWorktreeSetupCommandSource = revertRepoSetupCommand
          ? 'default'
          : currentWorktreeSetupCommandSource;

        const revertRepoAdvisorWatchdog = currentAdvisorWatchdogSource === 'repo_trust';
        const nextAdvisorWatchdogEnabled = revertRepoAdvisorWatchdog
          ? false
          : (existing.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED);
        const nextAdvisorWatchdogSource = revertRepoAdvisorWatchdog
          ? 'default'
          : currentAdvisorWatchdogSource;

        this.stmt(
            `UPDATE workspaces
             SET repo_config_trusted = 0,
                 untrusted_repo_config_json = ?,
                 block_git_push = ?,
                 block_git_push_source = ?,
                 worktree_setup_command = ?,
                 worktree_setup_command_source = ?,
                 advisor_watchdog_enabled = ?,
                 advisor_watchdog_enabled_source = ?,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            inspection.summary ? JSON.stringify(inspection.summary) : null,
            nextBlockGitPush ? 1 : 0,
            nextBlockGitPushSource,
            nextWorktreeSetupCommand ?? null,
            nextWorktreeSetupCommandSource,
            nextAdvisorWatchdogEnabled ? 1 : 0,
            nextAdvisorWatchdogSource,
            now,
            workspaceId,
          );

        // Revoking repo trust rolls back any pane auto_approve adopted from `.24hours/workspace.json`
        // while preserving panes explicitly enabled by the user (`auto_approve_source = 'user'`).
        this.stmt(
          `UPDATE panes
           SET auto_approve = 0,
               auto_approve_source = 'default',
               updated_at = ?
           WHERE workspace_id = ?
             AND auto_approve_source = 'repo_trust'`,
        ).run(now, workspaceId);
      }

      return this.getWorkspace(workspaceId)!;
    });

    return { workspace: updated, appliedPatrols };
  }

  updateWorkspace(id: string, req: UpdateWorkspaceRequest): WorkspaceConfig | undefined {
    const existing = this.getWorkspace(id);
    if (!existing) return undefined;

    const now = nextWorkspaceUpdatedAt(existing.updatedAt);
    const name = req.name !== undefined ? req.name.trim() : existing.name;
    const defaultBranch =
      req.defaultBranch !== undefined ? req.defaultBranch.trim() : existing.defaultBranch;
    const worktreeBaseDir = resolveNullableString(req.worktreeBaseDir, existing.worktreeBaseDir, {
      trim: true,
    });
    const worktreeEnabled = req.worktreeEnabled ?? existing.worktreeEnabled;
    const worktreeLinkPaths =
      req.worktreeLinkPaths !== undefined
        ? sanitizeWorktreeLinkPaths(req.worktreeLinkPaths)
        : (existing.worktreeLinkPaths ?? []);
    const existingWorktreeSetupCommand = existing.worktreeSetupCommand;
    const worktreeSetupCommand = sanitizeWorktreeSetupCommand(
      resolveNullableString(req.worktreeSetupCommand, existingWorktreeSetupCommand, { trim: true }),
    );
    const hasExplicitWorktreeSetupCommand = req.worktreeSetupCommand !== undefined;
    const worktreeSetupCommandChanged =
      hasExplicitWorktreeSetupCommand && worktreeSetupCommand !== existingWorktreeSetupCommand;
    const shortTmpDirEnabled = req.shortTmpDirEnabled ?? existing.shortTmpDirEnabled ?? true;
    const existingBlockGitPush = existing.blockGitPush ?? true;
    const blockGitPush = req.blockGitPush ?? existingBlockGitPush;
    const hasExplicitBlockGitPush = req.blockGitPush !== undefined;
    const blockGitPushChanged = hasExplicitBlockGitPush && blockGitPush !== existingBlockGitPush;
    const maxReviewRounds = req.maxReviewRounds ?? existing.maxReviewRounds;
    const reviewMode = req.reviewMode ?? existing.reviewMode ?? DEFAULT_REVIEW_MODE;
    const mergeAuthority = req.mergeAuthority ?? existing.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
    const agentLanguage = req.agentLanguage ?? existing.agentLanguage ?? DEFAULT_AGENT_LANGUAGE;
    const draftWaitMs = req.draftWaitMs ?? existing.draftWaitMs;
    const stallTimeoutMs = req.stallTimeoutMs ?? existing.stallTimeoutMs;
    const existingAdvisorWatchdogEnabled =
      existing.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED;
    const advisorWatchdogEnabled =
      req.advisorWatchdogEnabled ?? existingAdvisorWatchdogEnabled;
    const hasExplicitAdvisorWatchdogEnabled = req.advisorWatchdogEnabled !== undefined;
    const advisorWatchdogEnabledChanged =
      hasExplicitAdvisorWatchdogEnabled &&
      advisorWatchdogEnabled !== existingAdvisorWatchdogEnabled;
    const advisorWatchdogIntervalSeconds =
      req.advisorWatchdogIntervalSeconds ??
      existing.advisorWatchdogIntervalSeconds ??
      DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS;
    const advisorWatchdogCooldownSeconds =
      req.advisorWatchdogCooldownSeconds ??
      existing.advisorWatchdogCooldownSeconds ??
      DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS;
    const verifyCommands = req.verifyCommands ?? existing.verifyCommands;
    const autoStartPanes = req.autoStartPanes ?? existing.autoStartPanes;

    this.stmt(
        `UPDATE workspaces SET
          name = ?, default_branch = ?, worktree_base_dir = ?, worktree_enabled = ?,
          worktree_link_paths_json = ?,
          worktree_setup_command = ?,
          worktree_setup_command_source = CASE
            WHEN ? = 1 AND (? = 1 OR worktree_setup_command_source != 'repo_trust') THEN 'local'
            ELSE worktree_setup_command_source
          END,
          short_tmp_dir_enabled = ?,
          block_git_push = ?,
          block_git_push_source = CASE
            WHEN ? = 1 AND (? = 1 OR block_git_push_source != 'repo_trust') THEN 'local'
            ELSE block_git_push_source
          END,
          max_review_rounds = ?, review_mode = ?, merge_authority = ?, agent_language = ?,
          draft_wait_ms = ?, stall_timeout_ms = ?,
          advisor_watchdog_enabled = ?,
          advisor_watchdog_enabled_source = CASE
            WHEN ? = 1 AND (? = 1 OR advisor_watchdog_enabled_source != 'repo_trust') THEN 'local'
            ELSE advisor_watchdog_enabled_source
          END,
          advisor_watchdog_interval_seconds = ?,
          advisor_watchdog_cooldown_seconds = ?,
          verify_commands_json = ?, auto_start_panes = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        name,
        defaultBranch,
        worktreeBaseDir ?? null,
        worktreeEnabled ? 1 : 0,
        JSON.stringify(worktreeLinkPaths),
        worktreeSetupCommand ?? null,
        hasExplicitWorktreeSetupCommand ? 1 : 0,
        worktreeSetupCommandChanged ? 1 : 0,
        shortTmpDirEnabled ? 1 : 0,
        blockGitPush ? 1 : 0,
        hasExplicitBlockGitPush ? 1 : 0,
        blockGitPushChanged ? 1 : 0,
        maxReviewRounds,
        reviewMode,
        mergeAuthority,
        agentLanguage,
        draftWaitMs,
        stallTimeoutMs,
        advisorWatchdogEnabled ? 1 : 0,
        hasExplicitAdvisorWatchdogEnabled ? 1 : 0,
        advisorWatchdogEnabledChanged ? 1 : 0,
        advisorWatchdogIntervalSeconds,
        advisorWatchdogCooldownSeconds,
        JSON.stringify(verifyCommands),
        autoStartPanes ? 1 : 0,
        now,
        id,
      );

    const updated = this.getWorkspace(id);
    if (!updated) return undefined;
    this.syncRepoWorkspaceConfig(updated, false);
    return updated;
  }

  deleteWorkspace(id: string): boolean {
    const paneRows = this.stmt('SELECT id FROM panes WHERE workspace_id = ?').all(id) as Array<{
      id?: unknown;
    }>;
    const res = this.stmt('DELETE FROM workspaces WHERE id = ?').run(id);
    const deleted = Number(res.changes ?? 0) > 0;
    if (deleted) {
      for (const row of paneRows) {
        if (typeof row.id === 'string' && row.id.length > 0) {
          this.panesWithPermissionAlerts.delete(row.id);
        }
      }
    }
    return deleted;
  }

  // --- Panes ---

  private insertPaneRow(
    workspaceId: string,
    req: CreatePaneRequest,
    autoApproveSourceOverride?: PaneAutoApproveSource,
  ): PaneConfig {
    const id = newId('pane');
    const now = new Date().toISOString();
    const existingCountRow = this.stmt('SELECT COUNT(*) as cnt FROM panes WHERE workspace_id = ?')
      .get(workspaceId) as Row | undefined;
    const defaultOrder = Number(existingCountRow?.cnt ?? 0);
    const tab = asTrimmedOptionalString(req.tab);
    const permissionScope: PanePermissionScope =
      req.permissionScope ??
      (req.role === 'review' || req.role === 'advisor' ? 'read-only' : 'workspace-write');
    const autoApprove = permissionScope === 'read-only' ? false : req.autoApprove === true;
    const autoApproveSource: PaneAutoApproveSource =
      permissionScope === 'read-only'
        ? 'default'
        : autoApproveSourceOverride ?? (autoApprove ? 'user' : 'default');

    this.stmt(
        `INSERT INTO panes (
          id, workspace_id, name, role, adapter_id, command, args_json, model, cwd,
          env_json, system_prompt, tab, permission_scope, auto_approve, auto_approve_source, auto_restart, persistent, sort_order,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        workspaceId,
        req.name.trim(),
        req.role,
        req.adapterId,
        req.command ?? null,
        req.args ? JSON.stringify(req.args) : null,
        req.model ?? null,
        req.cwd ?? null,
        req.env ? JSON.stringify(req.env) : null,
        req.systemPrompt ?? null,
        tab ?? null,
        permissionScope,
        autoApprove ? 1 : 0,
        autoApproveSource,
        (req.autoRestart ?? true) ? 1 : 0,
        (req.persistent ?? true) ? 1 : 0,
        req.order ?? defaultOrder,
        now,
        now,
      );

    return this.getPane(id)!;
  }

  listPanes(workspaceId: string): PaneConfig[] {
    const rows = this.stmt('SELECT * FROM panes WHERE workspace_id = ? ORDER BY sort_order ASC, created_at ASC')
      .all(workspaceId) as Row[];
    return rows.map((row) => this.mapPane(row));
  }

  getPane(paneId: string): PaneConfig | undefined {
    const row = this.stmt('SELECT * FROM panes WHERE id = ?').get(paneId) as Row | undefined;
    return row ? this.mapPane(row) : undefined;
  }

  getPaneInWorkspace(workspaceId: string, paneId: string): PaneConfig | undefined {
    const row = this.stmt('SELECT * FROM panes WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, paneId) as Row | undefined;
    return row ? this.mapPane(row) : undefined;
  }

  findPaneByRole(workspaceId: string, role: PaneRole): PaneConfig | undefined {
    const row = this.stmt(
        'SELECT * FROM panes WHERE workspace_id = ? AND role = ? ORDER BY sort_order ASC LIMIT 1',
      )
      .get(workspaceId, role) as Row | undefined;
    return row ? this.mapPane(row) : undefined;
  }

  createPane(workspaceId: string, req: CreatePaneRequest): PaneConfig | undefined {
    const ws = this.getWorkspace(workspaceId);
    if (!ws) return undefined;
    const pane = this.writeWorkspaceChild(workspaceId, () => this.insertPaneRow(workspaceId, req));
    const updatedWs = this.getWorkspace(workspaceId);
    if (updatedWs) this.syncRepoWorkspaceConfig(updatedWs, false);
    return pane;
  }

  updatePane(workspaceId: string, paneId: string, req: UpdatePaneRequest): PaneConfig | undefined {
    const existing = this.getPaneInWorkspace(workspaceId, paneId);
    if (!existing) return undefined;

    const now = new Date().toISOString();
    const name = req.name !== undefined ? req.name.trim() : existing.name;
    const role = req.role ?? existing.role;
    const adapterId = req.adapterId ?? existing.adapterId;
    const command = resolveNullableString(req.command, existing.command, { trim: true });
    const args = req.args === undefined ? existing.args : (req.args ?? undefined);
    const model = resolveNullableString(req.model, existing.model, { trim: true });
    const cwd = resolveNullableString(req.cwd, existing.cwd, { trim: true });
    const env = req.env === undefined ? existing.env : (req.env ?? undefined);
    const systemPrompt = resolveNullableString(req.systemPrompt, existing.systemPrompt);
    const tab = resolveNullableString(req.tab, existing.tab, { trim: true });
    const permissionScope = req.permissionScope ?? existing.permissionScope;
    if (req.autoApprove === true && permissionScope === 'read-only') {
      throw new DaemonHttpError(
        400,
        'VALIDATION_ERROR',
        'autoApprove cannot be enabled when permissionScope is "read-only".',
      );
    }
    const existingSourceRow = this.stmt(
      'SELECT auto_approve_source FROM panes WHERE workspace_id = ? AND id = ?',
    ).get(workspaceId, paneId) as { auto_approve_source?: unknown } | undefined;
    const existingAutoApproveSource: PaneAutoApproveSource = isPaneAutoApproveSource(
      existingSourceRow?.auto_approve_source,
    )
      ? existingSourceRow.auto_approve_source
      : 'default';
    const autoApprove =
      permissionScope === 'read-only'
        ? false
        : req.autoApprove !== undefined
          ? req.autoApprove === true
          : existing.autoApprove === true;
    const autoApproveChanged =
      req.autoApprove !== undefined &&
      (req.autoApprove === true) !== (existing.autoApprove === true);
    const autoApproveSource: PaneAutoApproveSource =
      permissionScope === 'read-only'
        ? 'default'
        : autoApproveChanged
          ? 'user'
          : existingAutoApproveSource;
    const autoRestart = req.autoRestart ?? existing.autoRestart;
    const persistent = req.persistent ?? existing.persistent;
    const order = req.order ?? existing.order;
    const adapterChanged = adapterId !== existing.adapterId;

    const update = this.stmt(
      `UPDATE panes SET
        name = ?, role = ?, adapter_id = ?, command = ?, args_json = ?, model = ?, cwd = ?,
        env_json = ?, system_prompt = ?, tab = ?, permission_scope = ?, auto_approve = ?, auto_approve_source = ?, auto_restart = ?,
        persistent = ?, session_id = ?, sort_order = ?, updated_at = ?
       WHERE workspace_id = ? AND id = ?`,
    );
    this.writeWorkspaceChild(workspaceId, () => Number(update.run(
      name,
      role,
      adapterId,
      command ?? null,
      args ? JSON.stringify(args) : null,
      model ?? null,
      cwd ?? null,
      env ? JSON.stringify(env) : null,
      systemPrompt ?? null,
      tab ?? null,
      permissionScope,
      autoApprove ? 1 : 0,
      autoApproveSource,
      autoRestart ? 1 : 0,
      persistent ? 1 : 0,
      adapterChanged ? null : (existing.sessionId ?? null),
      order,
      now,
      workspaceId,
      paneId,
    ).changes) > 0);

    const updated = this.getPane(paneId)!;
    const updatedWs = this.getWorkspace(workspaceId);
    if (updatedWs) this.syncRepoWorkspaceConfig(updatedWs, false);
    return updated;
  }

  /**
   * Persists (or clears) a pane's local CLI session/conversation ID in SQLite without
   * rewriting `.24hours/workspace.json` (session IDs are strictly machine-local runtime state).
   */
  setPaneSessionId(paneId: string, sessionId: string | null): PaneConfig | undefined {
    const existing = this.getPane(paneId);
    if (!existing) return undefined;
    const normalized = sessionId ? asTrimmedOptionalString(sessionId) ?? null : null;
    if ((existing.sessionId ?? null) === normalized) {
      return existing;
    }
    const now = new Date().toISOString();
    this.stmt('UPDATE panes SET session_id = ?, updated_at = ? WHERE id = ?')
      .run(normalized, now, paneId);
    return this.getPane(paneId);
  }

  getPaneDimensions(paneId: string): { cols: number; rows: number } | undefined {
    const row = this.stmt('SELECT last_cols, last_rows FROM panes WHERE id = ?')
      .get(paneId) as { last_cols: number | null; last_rows: number | null } | undefined;
    if (row && row.last_cols !== null && row.last_rows !== null) {
      return { cols: row.last_cols, rows: row.last_rows };
    }
  }

  setPaneDimensions(paneId: string, cols: number, rows: number): void {
    this.stmt('UPDATE panes SET last_cols = ?, last_rows = ? WHERE id = ?').run(cols, rows, paneId);
  }

  private prunePanePermissionTrackingIfClear(workspaceId: string, paneId: string): void {
    if (!this.panesWithPermissionAlerts.has(paneId)) return;
    const remaining = this.stmt(
      `SELECT 1 AS found FROM alerts
       WHERE workspace_id = ? AND pane_id = ? AND kind = 'human_input_needed'
         AND task_id IS NULL AND acknowledged = 0
       LIMIT 1`,
    ).get(workspaceId, paneId) as { found?: number } | undefined;
    if (!remaining) {
      this.panesWithPermissionAlerts.delete(paneId);
    }
  }

  deletePane(workspaceId: string, paneId: string): boolean {
    const remove = this.stmt('DELETE FROM panes WHERE workspace_id = ? AND id = ?');
    const deleted = this.writeWorkspaceChild(workspaceId, () => Number(remove.run(workspaceId, paneId).changes) > 0);
    if (deleted) {
      this.prunePanePermissionTrackingIfClear(workspaceId, paneId);
      const updatedWs = this.getWorkspace(workspaceId);
      if (updatedWs) this.syncRepoWorkspaceConfig(updatedWs, false);
    }
    return deleted;
  }

  // --- Tasks & Task Events ---

  listTasks(
    workspaceId: string,
    opts: { includeArchived?: boolean; status?: TaskStatus } = {},
  ): Task[] {
    const clauses = ['workspace_id = ?'];
    const params: Array<string | number> = [workspaceId];

    if (!opts.includeArchived) {
      clauses.push('archived = 0');
    }
    if (opts.status) {
      clauses.push('status = ?');
      params.push(opts.status);
    }

    const rows = this.stmt(`SELECT * FROM tasks WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC`)
      .all(...params) as Row[];
    return rows.map((row) => this.mapTask(row));
  }

  *attachmentPaths(): IterableIterator<string> {
    const rows = this.stmt(`
        SELECT attachments_json FROM tasks WHERE attachments_json <> '[]'
        UNION ALL
        SELECT attachments_json FROM handoffs
        WHERE attachments_json <> '[]' AND delivery_status NOT IN ('cancelled', 'failed')
      `)
      .iterate();
    for (const row of rows) {
      const attachments = parseJson<TaskAttachment[]>(row.attachments_json, []);
      if (!Array.isArray(attachments)) continue;
      for (const attachment of attachments) {
        const path = typeof attachment?.path === 'string' ? attachment.path.trim() : '';
        if (path) yield path;
      }
    }
  }

  getTask(taskId: string): Task | undefined {
    const row = this.stmt('SELECT * FROM tasks WHERE id = ?').get(taskId) as Row | undefined;
    return row ? this.mapTask(row) : undefined;
  }

  /**
   * Resolves a task inside `workspaceId` by either exact `task.id` OR workspace-scoped
   * short sequence reference (`#1`, `1`, `#12`, `12`).
   */
  resolveTask(workspaceId: string, taskRef: string): Task | undefined {
    const trimmed = taskRef.trim();
    if (!trimmed) return undefined;

    const byId = this.stmt('SELECT * FROM tasks WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, trimmed) as Row | undefined;
    if (byId) return this.mapTask(byId);

    const seqMatch = trimmed.match(/^#?([1-9]\d*)$/);
    if (seqMatch) {
      const seq = Number.parseInt(seqMatch[1], 10);
      if (Number.isSafeInteger(seq) && seq > 0) {
        const bySeq = this.stmt('SELECT * FROM tasks WHERE workspace_id = ? AND seq = ? LIMIT 1')
          .get(workspaceId, seq) as Row | undefined;
        if (bySeq) return this.mapTask(bySeq);
      }
    }

    return undefined;
  }

  getTaskInWorkspace(workspaceId: string, taskRef: string): Task | undefined {
    return this.resolveTask(workspaceId, taskRef);
  }

  findTaskByFingerprint(workspaceId: string, fingerprint: string): Task | undefined {
    const row = this.stmt(
        'SELECT * FROM tasks WHERE workspace_id = ? AND fingerprint = ? AND archived = 0 ORDER BY created_at DESC LIMIT 1',
      )
      .get(workspaceId, fingerprint) as Row | undefined;
    return row ? this.mapTask(row) : undefined;
  }

  createTask(workspaceId: string, req: CreateTaskRequest, actor = 'user'): Task | undefined {
    const workspace = this.getWorkspace(workspaceId);
    if (!workspace) return undefined;
    return this.runInTransaction(() => this.insertTask(workspace, req.title.trim(), req, actor));
  }

  private insertTask(
    workspace: WorkspaceConfig,
    title: string,
    req: Omit<CreateTaskRequest, 'title'>,
    actor: string,
  ): Task {
    const workspaceId = workspace.id;

    const id = newId('task');
    const now = new Date().toISOString();
    const status: TaskStatus = req.status && isTaskStatus(req.status) ? req.status : 'inbox';
    const maxReviewRounds = req.maxReviewRounds ?? workspace.maxReviewRounds;
    const conclusion = asTrimmedOptionalString(req.conclusion) ?? null;

    const seqRows = this.stmt(
        `UPDATE workspaces
         SET last_task_seq = MAX(
           last_task_seq,
           COALESCE((SELECT MAX(seq) FROM tasks WHERE workspace_id = workspaces.id), 0)
         ) + 1
         WHERE id = ?
         RETURNING last_task_seq`,
      )
      .all(workspaceId) as Row[];
    const seqRow = seqRows[0];
    if (!seqRow) throw new Error(`Workspace ${workspaceId} disappeared during task creation.`);
    const seq = Number(seqRow.last_task_seq);

    const attachments = normalizeAttachments(req.attachments);
    this.stmt(
        `INSERT INTO tasks (
          id, workspace_id, seq, title, description, conclusion, status, priority, source, source_ref,
          labels_json, attachments_json, archived, assigned_pane_id, branch_name, worktree_path,
          review_round, max_review_rounds, review_verdicts_json, fingerprint, metadata_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, 0, ?, NULL, ?, ?, ?, ?)`,
      )
      .run(
        id,
        workspaceId,
        seq,
        title,
        req.description ?? '',
        conclusion,
        status,
        req.priority ?? 'medium',
        req.source ?? 'manual',
        req.sourceRef ?? null,
        JSON.stringify(req.labels ?? []),
        JSON.stringify(attachments),
        req.assignedPaneId ?? null,
        req.branchName ?? null,
        maxReviewRounds,
        req.fingerprint ?? null,
        req.metadata ? JSON.stringify(req.metadata) : null,
        now,
        now,
      );

    this.addTaskEvent({
      taskId: id,
      workspaceId,
      type: 'created',
      actor,
      summary: `Task created in ${status}`,
    });

    return this.getTask(id)!;
  }

  transferTask(
    sourceWorkspace: WorkspaceConfig,
    checkedSource: Task,
    targetWorkspaceId: string,
  ):
    | { source: Task; task: Task; acknowledgedAlerts: Alert[] }
    | 'source_missing'
    | 'source_changed'
    | 'target_missing' {
    return this.runInTransaction(() => {
      // The async Git and PTY checks apply only to this exact row and checkout association.
      const source = this.getTask(checkedSource.id);
      if (!source || source.workspaceId !== sourceWorkspace.id) return 'source_missing';
      const currentWorkspace = this.getWorkspace(source.workspaceId);
      if (!currentWorkspace) return 'source_missing';
      if (
        source.branchName !== checkedSource.branchName ||
        source.worktreePath !== checkedSource.worktreePath ||
        currentWorkspace.repoPath !== sourceWorkspace.repoPath ||
        currentWorkspace.defaultBranch !== sourceWorkspace.defaultBranch ||
        currentWorkspace.worktreeBaseDir !== sourceWorkspace.worktreeBaseDir
      ) {
        return 'source_changed';
      }

      const destination = this.getWorkspace(targetWorkspaceId);
      if (!destination) return 'target_missing';
      const task = this.insertTask(
        destination,
        source.title,
        {
          description: source.description,
          priority: source.priority,
          source: source.source,
          sourceRef: source.sourceRef,
          labels: source.labels,
          attachments: source.attachments,
        },
        'user',
      );
      this.addTaskEvent({
        taskId: task.id,
        workspaceId: destination.id,
        type: 'transferred_from',
        actor: 'user',
        summary: `Transferred from ${currentWorkspace.name} (${source.seq === undefined ? source.id : `#${source.seq}`})`,
        payload: {
          sourceWorkspaceId: source.workspaceId,
          sourceTaskId: source.id,
          sourceTaskSeq: source.seq,
        },
      });
      const acknowledgedAlerts = this.acknowledgeAlertsByTask(source.workspaceId, source.id);
      if (!this.deleteTaskById(source.workspaceId, source.id)) {
        throw new Error(`Could not delete source task ${source.id} during transfer.`);
      }
      return { source, task, acknowledgedAlerts };
    });
  }

  updateTask(
    workspaceId: string,
    taskRef: string,
    patch: InternalTaskUpdatePatch,
    actor = 'user',
  ): Task | undefined {
    return this.updateTaskWith(workspaceId, taskRef, patch, actor, (_previous, updated) => updated);
  }

  /** Run synchronous database writes alongside the task update and return their result after commit. */
  updateTaskWith<T>(
    workspaceId: string,
    taskRef: string,
    patch: InternalTaskUpdatePatch,
    actor: string,
    afterUpdate: (previous: Task, updated: Task) => T,
  ): T | undefined {
    return this.runInTransaction(() => {
      const previous = this.resolveTask(workspaceId, taskRef);
      if (!previous) return undefined;
      return afterUpdate(previous, this.writeTask(previous, patch, actor));
    });
  }

  private writeTask(existing: Task, patch: InternalTaskUpdatePatch, actor: string): Task {
    const { id: resolvedTaskId, workspaceId } = existing;

    const now = new Date().toISOString();
    const title = patch.title !== undefined ? patch.title.trim() : existing.title;
    const description = patch.description !== undefined ? patch.description : existing.description;
    let conclusion: string | null;
    if (patch.conclusion === undefined) {
      conclusion = existing.conclusion ?? null;
    } else if (patch.conclusion === null) {
      conclusion = null;
    } else {
      const trimmed = patch.conclusion.trim();
      conclusion = trimmed.length > 0 ? trimmed : null;
    }
    const status = patch.status !== undefined ? patch.status : existing.status;
    const priority = patch.priority !== undefined ? patch.priority : existing.priority;
    const labels = patch.labels !== undefined ? patch.labels : existing.labels;
    const attachments =
      patch.attachments !== undefined
        ? normalizeAttachments(patch.attachments)
        : (existing.attachments ?? []);
    const archived = patch.archived !== undefined ? patch.archived : existing.archived;
    const assignedPaneId = resolveNullableString(patch.assignedPaneId, existing.assignedPaneId, {
      trim: true,
    });
    const branchName = resolveNullableString(patch.branchName, existing.branchName, {
      trim: true,
    });
    const worktreePath = resolveNullableString(patch.worktreePath, existing.worktreePath, {
      trim: true,
    });
    const reviewRound = patch.reviewRound !== undefined ? patch.reviewRound : existing.reviewRound;
    const maxReviewRounds =
      patch.maxReviewRounds !== undefined ? patch.maxReviewRounds : existing.maxReviewRounds;
    const verifiedSha = resolveNullableString(patch.verifiedSha, existing.verifiedSha, {
      trim: true,
    });
    const reviewedSha = resolveNullableString(patch.reviewedSha, existing.reviewedSha, {
      trim: true,
    });
    const mergedSha = resolveNullableString(patch.mergedSha, existing.mergedSha, { trim: true });
    const lastVerifyResult =
      patch.lastVerifyResult !== undefined
        ? (patch.lastVerifyResult ?? undefined)
        : existing.lastVerifyResult;
    const lastReviewVerdict =
      patch.lastReviewVerdict !== undefined
        ? (patch.lastReviewVerdict ?? undefined)
        : existing.lastReviewVerdict;
    const reviewVerdicts =
      patch.reviewVerdicts !== undefined
        ? (patch.reviewVerdicts ?? undefined)
        : existing.reviewVerdicts;
    const metadata =
      patch.metadata === undefined ? existing.metadata : (patch.metadata ?? undefined);

    this.stmt(
        `UPDATE tasks SET
          title = ?, description = ?, conclusion = ?, status = ?, priority = ?, labels_json = ?,
          attachments_json = ?, archived = ?, assigned_pane_id = ?, branch_name = ?, worktree_path = ?,
          review_round = ?, max_review_rounds = ?, verified_sha = ?, reviewed_sha = ?,
          merged_sha = ?, last_verify_result_json = ?, last_review_verdict_json = ?,
          review_verdicts_json = ?, metadata_json = ?, updated_at = ?
         WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        title,
        description,
        conclusion,
        status,
        priority,
        JSON.stringify(labels),
        JSON.stringify(attachments),
        archived ? 1 : 0,
        assignedPaneId ?? null,
        branchName ?? null,
        worktreePath ?? null,
        reviewRound,
        maxReviewRounds,
        verifiedSha ?? null,
        reviewedSha ?? null,
        mergedSha ?? null,
        lastVerifyResult ? JSON.stringify(lastVerifyResult) : null,
        lastReviewVerdict ? JSON.stringify(lastReviewVerdict) : null,
        reviewVerdicts ? JSON.stringify(reviewVerdicts) : null,
        metadata ? JSON.stringify(metadata) : null,
        now,
        workspaceId,
        resolvedTaskId,
      );

    if (status !== existing.status) {
      this.addTaskEvent({
        taskId: resolvedTaskId,
        workspaceId,
        type: 'status_changed',
        actor,
        summary: `Moved from ${existing.status} to ${status}`,
        payload: { from: existing.status, to: status },
      });
    }
    if (archived !== existing.archived) {
      this.addTaskEvent({
        taskId: resolvedTaskId,
        workspaceId,
        type: archived ? 'archived' : 'unarchived',
        actor,
        summary: archived ? 'Task archived' : 'Task unarchived',
      });
    }
    if (assignedPaneId !== existing.assignedPaneId && assignedPaneId) {
      this.addTaskEvent({
        taskId: resolvedTaskId,
        workspaceId,
        type: 'assigned',
        actor,
        summary: `Assigned to pane ${assignedPaneId}`,
        payload: { assignedPaneId },
      });
    }

    return this.getTask(resolvedTaskId)!;
  }

  recordTaskPrExport(
    workspaceId: string,
    taskId: string,
    pr: {
      prUrl: string;
      prNumber?: number;
      prDraft: boolean;
      prHeadSha: string;
      prRemote: string;
      prBaseBranch: string;
      prCreatedAt?: string;
      alreadyExisted?: boolean;
      actor?: string;
    },
  ): Task {
    const existing = this.getTaskInWorkspace(workspaceId, taskId);
    if (!existing) {
      throw new DaemonHttpError(404, 'TASK_NOT_FOUND', `Task ${taskId} not found.`);
    }
    const cleanUrl = pr.prUrl.trim();
    if (!isSafeHttpUrl(cleanUrl)) {
      throw new DaemonHttpError(
        400,
        'INVALID_PR_URL',
        'PR URL must be a valid http:// or https:// URL without credentials.',
      );
    }
    const prNumber =
      typeof pr.prNumber === 'number' && Number.isInteger(pr.prNumber) && pr.prNumber > 0
        ? pr.prNumber
        : null;
    const now = new Date().toISOString();
    const prCreatedAt = pr.prCreatedAt ?? existing.prCreatedAt ?? now;

    this.writeWorkspaceChild(workspaceId, () =>
      Number(
        this.stmt(
          `UPDATE tasks
           SET pr_url = ?, pr_number = ?, pr_draft = ?, pr_head_sha = ?,
               pr_remote = ?, pr_base_branch = ?, pr_created_at = ?, updated_at = ?
           WHERE workspace_id = ? AND id = ?`,
        ).run(
          cleanUrl,
          prNumber,
          pr.prDraft ? 1 : 0,
          pr.prHeadSha,
          pr.prRemote,
          pr.prBaseBranch,
          prCreatedAt,
          now,
          workspaceId,
          existing.id,
        ).changes,
      ) > 0,
    );

    const actionVerb = pr.alreadyExisted ? 'Synced existing' : 'Exported';
    const draftTag = pr.prDraft ? 'Draft ' : '';
    const numberTag = prNumber !== null ? ` #${prNumber}` : '';
    this.addTaskEvent({
      taskId: existing.id,
      workspaceId,
      type: 'pr_exported',
      actor: pr.actor ?? 'human',
      summary: `${actionVerb} ${draftTag}PR${numberTag} (${pr.prRemote}/${pr.prBaseBranch} @ ${pr.prHeadSha.slice(0, 7)})`,
      payload: {
        prUrl: cleanUrl,
        ...(prNumber !== null ? { prNumber } : {}),
        prDraft: pr.prDraft,
        prHeadSha: pr.prHeadSha,
        prRemote: pr.prRemote,
        prBaseBranch: pr.prBaseBranch,
        alreadyExisted: Boolean(pr.alreadyExisted),
      },
    });

    return this.getTaskInWorkspace(workspaceId, existing.id)!;
  }

  deleteTask(workspaceId: string, taskRef: string): boolean {
    return this.deleteTaskWithAlerts(workspaceId, taskRef).deleted;
  }

  deleteTaskWithAlerts(
    workspaceId: string,
    taskRef: string,
  ): { deleted: boolean; acknowledgedAlerts: Alert[] } {
    return this.runInTransaction(
      () => {
        const task = this.resolveTask(workspaceId, taskRef);
        if (!task) return { deleted: false, acknowledgedAlerts: [] };

        const acknowledgedAlerts = this.acknowledgeAlertsByTask(workspaceId, task.id);
        const deleted = this.deleteTaskById(workspaceId, task.id);
        return { deleted, acknowledgedAlerts: deleted ? acknowledgedAlerts : [] };
      },
      ({ deleted }) => deleted,
    );
  }

  private deleteTaskById(workspaceId: string, taskId: string): boolean {
    const res = this.stmt('DELETE FROM tasks WHERE workspace_id = ? AND id = ?')
      .run(workspaceId, taskId);
    return Number(res.changes ?? 0) > 0;
  }

  addTaskEvent(input: {
    taskId: string;
    workspaceId: string;
    type: TaskEventType;
    actor: string;
    summary: string;
    payload?: Record<string, unknown>;
  }): TaskEvent {
    const id = newId('evt');
    const createdAt = new Date().toISOString();
    this.stmt(
        `INSERT INTO task_events (id, task_id, workspace_id, type, actor, summary, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.taskId,
        input.workspaceId,
        input.type,
        input.actor,
        input.summary,
        input.payload ? JSON.stringify(input.payload) : null,
        createdAt,
      );

    return {
      id,
      taskId: input.taskId,
      workspaceId: input.workspaceId,
      type: input.type,
      actor: input.actor,
      summary: input.summary,
      payload: input.payload,
      createdAt,
    };
  }

  listTaskEvents(taskId: string, limit = 100): TaskEvent[] {
    const rows = this.stmt('SELECT * FROM task_events WHERE task_id = ? ORDER BY created_at ASC LIMIT ?')
      .all(taskId, limit) as Row[];
    return rows.map((row) => this.mapTaskEvent(row));
  }

  getLatestTaskEvent(taskId: string, type: TaskEventType): TaskEvent | undefined {
    const row = this.stmt(
      'SELECT * FROM task_events WHERE task_id = ? AND type = ? ORDER BY rowid DESC LIMIT 1',
    ).get(taskId, type) as Row | undefined;
    return row ? this.mapTaskEvent(row) : undefined;
  }

  // --- Handoffs ---

  createHandoff(input: CreateHandoffRecordInput): HandoffEvent {
    const id = newId('hof');
    const createdAt = new Date().toISOString();
    const deliveryStatus: HandoffDeliveryStatus = input.deliveryStatus ?? 'queued';
    const effectiveError = input.deliveryError ?? input.error ?? null;

    const attachments = normalizeAttachments(input.attachments);
    this.stmt(
        `INSERT INTO handoffs (
          id, workspace_id, task_id, from_pane_id, from_role, to_pane_id, to_role,
          kind, message, attachments_json, round, synthesis_key, max_rounds, escalated_to_advisor, delivery_status,
          respect_draft_shield, wait_for_idle, delivered_at, error, delivery_error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workspaceId,
        input.taskId ?? null,
        input.fromPaneId ?? null,
        input.fromRole ?? null,
        input.toPaneId,
        input.toRole,
        input.kind,
        input.message,
        JSON.stringify(attachments),
        input.round ?? null,
        input.synthesisKey ?? null,
        input.maxRounds ?? null,
        input.escalatedToAdvisor ? 1 : 0,
        deliveryStatus,
        (input.respectDraftShield ?? true) ? 1 : 0,
        (input.waitForIdle ?? false) ? 1 : 0,
        input.deliveredAt ?? null,
        effectiveError,
        effectiveError,
        createdAt,
      );

    return this.getHandoff(id)!;
  }

  getHandoff(id: string): HandoffEvent | undefined {
    const row = this.stmt('SELECT * FROM handoffs WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapHandoff(row) : undefined;
  }

  updateHandoff(
    id: string,
    patch: {
      deliveryStatus?: HandoffDeliveryStatus;
      deliveredAt?: string;
      error?: string | null;
      deliveryError?: string | null;
    },
  ): HandoffEvent | undefined {
    const existing = this.getHandoff(id);
    if (!existing) return undefined;

    const nextStatus = patch.deliveryStatus ?? existing.deliveryStatus;
    const nextDeliveredAt =
      patch.deliveredAt !== undefined ? patch.deliveredAt : (existing.deliveredAt ?? null);

    let nextError: string | null;
    if (patch.deliveryError !== undefined) {
      nextError = patch.deliveryError;
    } else if (patch.error !== undefined) {
      nextError = patch.error;
    } else if (nextStatus === 'delivered') {
      nextError = null;
    } else {
      nextError = existing.deliveryError ?? existing.error ?? null;
    }

    this.stmt(
        `UPDATE handoffs SET delivery_status = ?, delivered_at = ?, error = ?, delivery_error = ? WHERE id = ?`,
      )
      .run(nextStatus, nextDeliveredAt, nextError, nextError, id);

    return this.getHandoff(id);
  }

  getLatestReviewRequestRound(taskId: string, toPaneId?: string): number {
    const row = this.stmt(
        `SELECT MAX(round) AS round FROM handoffs
         WHERE task_id = ? AND to_role = 'review'
           AND (kind = 'review_request' OR (from_role = 'dev' AND kind <> 'review_approved'))
           AND delivery_status NOT IN ('failed', 'cancelled') AND (? IS NULL OR to_pane_id = ?)`,
      )
      .get(taskId, toPaneId ?? null, toPaneId ?? null) as Row;
    return Number(row.round ?? 0);
  }

  getSynthesisDeliveryState(
    taskId: string,
    advisorPaneId: string,
    synthesisKey: string,
  ): 'active_or_delivered' | 'failed_only' | 'none' {
    const row = this.stmt(
        `SELECT MAX(delivery_status NOT IN ('failed', 'cancelled')) AS active
         FROM handoffs WHERE task_id = ? AND to_pane_id = ? AND synthesis_key = ?`,
      )
      .get(taskId, advisorPaneId, synthesisKey) as { active: number | null };
    if (row.active === null) return 'none';
    return row.active === 1 ? 'active_or_delivered' : 'failed_only';
  }

  getLatestDeliveredSynthesisKeyByPrefix(
    workspaceId: string,
    toPaneId: string,
    prefix: string,
  ): string | undefined {
    const row = this.stmt(
      `SELECT synthesis_key FROM handoffs
       WHERE workspace_id = ? AND to_pane_id = ?
         AND synthesis_key LIKE ?
         AND delivery_status NOT IN ('failed', 'cancelled')
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    ).get(workspaceId, toPaneId, `${prefix}%`) as { synthesis_key?: string } | undefined;
    return row?.synthesis_key;
  }

  countHandoffs(
    workspaceId: string,
    opts: { taskId?: string } = {},
  ): number {
    if (opts.taskId) {
      const row = this.stmt('SELECT COUNT(*) AS count FROM handoffs WHERE workspace_id = ? AND task_id = ?')
        .get(workspaceId, opts.taskId) as { count: number } | undefined;
      return row?.count ?? 0;
    }
    const row = this.stmt('SELECT COUNT(*) AS count FROM handoffs WHERE workspace_id = ?')
      .get(workspaceId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  listHandoffs(
    workspaceId: string,
    opts: { taskId?: string; limit?: number; offset?: number; beforeId?: string } = {},
  ): HandoffEvent[] {
    const rawLimit = opts.limit ?? 100;
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(501, Math.floor(rawLimit))) : 100;
    const beforeId = opts.beforeId?.trim() || undefined;
    if (beforeId) {
      const cursor = opts.taskId
        ? (this.stmt(
              'SELECT created_at, rowid FROM handoffs WHERE workspace_id = ? AND task_id = ? AND id = ?',
            )
            .get(workspaceId, opts.taskId, beforeId) as
            | { created_at: string; rowid: number }
            | undefined)
        : (this.stmt('SELECT created_at, rowid FROM handoffs WHERE workspace_id = ? AND id = ?')
            .get(workspaceId, beforeId) as { created_at: string; rowid: number } | undefined);
      if (!cursor) return [];
      if (opts.taskId) {
        const rows = this.stmt(
            `SELECT * FROM handoffs
             WHERE workspace_id = ?
               AND task_id = ?
               AND (created_at < ? OR (created_at = ? AND rowid < ?))
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?`,
          )
          .all(
            workspaceId,
            opts.taskId,
            cursor.created_at,
            cursor.created_at,
            cursor.rowid,
            limit,
          ) as Row[];
        return rows.map((row) => this.mapHandoff(row));
      }
      const rows = this.stmt(
          `SELECT * FROM handoffs
           WHERE workspace_id = ?
             AND (created_at < ? OR (created_at = ? AND rowid < ?))
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(workspaceId, cursor.created_at, cursor.created_at, cursor.rowid, limit) as Row[];
      return rows.map((row) => this.mapHandoff(row));
    }

    const rawOffset = opts.offset ?? 0;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
    if (opts.taskId) {
      const rows = this.stmt(
          'SELECT * FROM handoffs WHERE workspace_id = ? AND task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?',
        )
        .all(workspaceId, opts.taskId, limit, offset) as Row[];
      return rows.map((row) => this.mapHandoff(row));
    }
    const rows = this.stmt(
        'SELECT * FROM handoffs WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?',
      )
      .all(workspaceId, limit, offset) as Row[];
    return rows.map((row) => this.mapHandoff(row));
  }

  /**
   * Queries the timestamp of the most recent delivered Advisor watchdog wake in a workspace
   * directly in SQLite so ordinary handoff volume never truncates cooldown persistence.
   */
  getLatestAdvisorWatchdogWakeAt(
    workspaceId: string,
    messagePrefix: string,
  ): string | undefined {
    const row = this.stmt(
        `SELECT COALESCE(delivered_at, created_at) AS wake_at
         FROM handoffs
         WHERE workspace_id = ?
           AND from_role = 'daemon'
           AND kind = 'patrol_wake'
           AND to_role = 'advisor'
           AND delivery_status = 'delivered'
           AND substr(message, 1, ?) = ?
         ORDER BY COALESCE(delivered_at, created_at) DESC
         LIMIT 1`,
      )
      .get(workspaceId, messagePrefix.length, messagePrefix) as
      | { wake_at: string | null }
      | undefined;
    return row?.wake_at ?? undefined;
  }

  // --- Patrols & Patrol Runs ---

  private insertPatrolRow(workspaceId: string, req: CreatePatrolRequest): PatrolConfig {
    const id = newId('pat');
    const now = new Date().toISOString();
    this.stmt(
        `INSERT INTO patrols (
          id, workspace_id, name, enabled, kind, interval_seconds, command, url,
          target_pane_id, create_task_on_trigger, wake_pane_on_trigger, prompt_template,
          dedup_window_seconds, timeout_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        workspaceId,
        req.name.trim(),
        (req.enabled ?? true) ? 1 : 0,
        req.kind,
        req.intervalSeconds,
        req.command ?? null,
        req.url ?? null,
        req.targetPaneId ?? null,
        (req.createTaskOnTrigger ?? true) ? 1 : 0,
        (req.wakePaneOnTrigger ?? true) ? 1 : 0,
        req.promptTemplate ?? null,
        req.dedupWindowSeconds ?? DEFAULT_PATROL_DEDUP_SECONDS,
        req.timeoutMs ?? null,
        now,
        now,
      );
    return this.getPatrol(id)!;
  }

  listPatrols(workspaceId: string): PatrolConfig[] {
    const rows = this.stmt('SELECT * FROM patrols WHERE workspace_id = ? ORDER BY created_at ASC')
      .all(workspaceId) as Row[];
    return rows.map((row) => this.mapPatrol(row));
  }

  listAllEnabledPatrols(): PatrolConfig[] {
    const rows = this.stmt('SELECT * FROM patrols WHERE enabled = 1 ORDER BY created_at ASC')
      .all() as Row[];
    return rows.map((row) => this.mapPatrol(row));
  }

  getPatrol(patrolId: string): PatrolConfig | undefined {
    const row = this.stmt('SELECT * FROM patrols WHERE id = ?').get(patrolId) as
      | Row
      | undefined;
    return row ? this.mapPatrol(row) : undefined;
  }

  getPatrolInWorkspace(workspaceId: string, patrolId: string): PatrolConfig | undefined {
    const row = this.stmt('SELECT * FROM patrols WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, patrolId) as Row | undefined;
    return row ? this.mapPatrol(row) : undefined;
  }

  createPatrol(workspaceId: string, req: CreatePatrolRequest): PatrolConfig | undefined {
    if (!this.getWorkspace(workspaceId)) return undefined;
    return this.writeWorkspaceChild(workspaceId, () => this.insertPatrolRow(workspaceId, req));
  }

  updatePatrol(
    workspaceId: string,
    patrolId: string,
    req: UpdatePatrolRequest,
  ): PatrolConfig | undefined {
    const existing = this.getPatrolInWorkspace(workspaceId, patrolId);
    if (!existing) return undefined;

    const now = new Date().toISOString();
    const name = req.name !== undefined ? req.name.trim() : existing.name;
    const enabled = req.enabled ?? existing.enabled;
    const intervalSeconds = req.intervalSeconds ?? existing.intervalSeconds;
    const command = resolveNullableString(req.command, existing.command, { trim: true });
    const url = resolveNullableString(req.url, existing.url, { trim: true });
    const targetPaneId = resolveNullableString(req.targetPaneId, existing.targetPaneId, {
      trim: true,
    });
    const createTaskOnTrigger = req.createTaskOnTrigger ?? existing.createTaskOnTrigger;
    const wakePaneOnTrigger = req.wakePaneOnTrigger ?? existing.wakePaneOnTrigger;
    const promptTemplate = resolveNullableString(req.promptTemplate, existing.promptTemplate);
    const dedupWindowSeconds = req.dedupWindowSeconds ?? existing.dedupWindowSeconds;
    const timeoutMs = req.timeoutMs === undefined ? existing.timeoutMs : (req.timeoutMs ?? undefined);

    const update = this.stmt(
      `UPDATE patrols SET
        name = ?, enabled = ?, interval_seconds = ?, command = ?, url = ?,
        target_pane_id = ?, create_task_on_trigger = ?, wake_pane_on_trigger = ?,
        prompt_template = ?, dedup_window_seconds = ?, timeout_ms = ?, updated_at = ?
       WHERE workspace_id = ? AND id = ?`,
    );
    this.writeWorkspaceChild(workspaceId, () => Number(update.run(
      name,
      enabled ? 1 : 0,
      intervalSeconds,
      command ?? null,
      url ?? null,
      targetPaneId ?? null,
      createTaskOnTrigger ? 1 : 0,
      wakePaneOnTrigger ? 1 : 0,
      promptTemplate ?? null,
      dedupWindowSeconds,
      timeoutMs ?? null,
      now,
      workspaceId,
      patrolId,
    ).changes) > 0);

    return this.getPatrol(patrolId)!;
  }

  updatePatrolLastRun(
    patrolId: string,
    patch: {
      lastRunAt: string;
      lastOutcome: PatrolOutcome;
      lastOutputHash?: string | null;
    },
  ): PatrolConfig | undefined {
    const existing = this.getPatrol(patrolId);
    if (!existing) return undefined;

    const nextHash =
      patch.lastOutputHash !== undefined
        ? patch.lastOutputHash
        : (existing.lastOutputHash ?? null);

    this.stmt(
        `UPDATE patrols SET last_run_at = ?, last_outcome = ?, last_output_hash = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(patch.lastRunAt, patch.lastOutcome, nextHash, new Date().toISOString(), patrolId);

    return this.getPatrol(patrolId)!;
  }

  deletePatrol(workspaceId: string, patrolId: string): boolean {
    const remove = this.stmt('DELETE FROM patrols WHERE workspace_id = ? AND id = ?');
    return this.writeWorkspaceChild(workspaceId, () => Number(remove.run(workspaceId, patrolId).changes) > 0);
  }

  addPatrolRun(run: Omit<PatrolRun, 'id'>): PatrolRun {
    const id = newId('prun');
    this.stmt(
        `INSERT INTO patrol_runs (
          id, patrol_id, workspace_id, outcome, output_hash, output_snippet,
          exit_code, duration_ms, triggered_task_id, triggered_handoff_id,
          error, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        run.patrolId,
        run.workspaceId,
        run.outcome,
        run.outputHash ?? null,
        run.outputSnippet ?? null,
        run.exitCode ?? null,
        run.durationMs,
        run.triggeredTaskId ?? null,
        run.triggeredHandoffId ?? null,
        run.error ?? null,
        run.startedAt,
        run.finishedAt,
      );

    return { id, ...run };
  }

  listPatrolRuns(workspaceId: string, limit = 50): PatrolRun[] {
    const rows = this.stmt(
        'SELECT * FROM patrol_runs WHERE workspace_id = ? ORDER BY started_at DESC LIMIT ?',
      )
      .all(workspaceId, limit) as Row[];
    return rows.map((row) => this.mapPatrolRun(row));
  }

  listPatrolRunsSince(
    workspaceId: string,
    sinceIso: string,
    untilIso?: string,
  ): PatrolRun[] {
    const rows = (
      untilIso
        ? this.stmt(
            'SELECT * FROM patrol_runs WHERE workspace_id = ? AND finished_at >= ? AND finished_at <= ? ORDER BY started_at DESC',
          ).all(workspaceId, sinceIso, untilIso)
        : this.stmt(
            'SELECT * FROM patrol_runs WHERE workspace_id = ? AND finished_at >= ? ORDER BY started_at DESC',
          ).all(workspaceId, sinceIso)
    ) as Row[];
    return rows.map((row) => this.mapPatrolRun(row));
  }

  listTaskEventsSince(
    workspaceId: string,
    type: string,
    sinceIso: string,
    untilIso?: string,
  ): TaskEvent[] {
    const rows = (
      untilIso
        ? this.stmt(
            'SELECT * FROM task_events WHERE workspace_id = ? AND type = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC',
          ).all(workspaceId, type, sinceIso, untilIso)
        : this.stmt(
            'SELECT * FROM task_events WHERE workspace_id = ? AND type = ? AND created_at >= ? ORDER BY created_at DESC',
          ).all(workspaceId, type, sinceIso)
    ) as Row[];
    return rows.map((row) => ({
      id: String(row.id),
      taskId: String(row.task_id),
      workspaceId: String(row.workspace_id),
      type: String(row.type) as TaskEvent['type'],
      actor: String(row.actor),
      summary: String(row.summary),
      payload: row.payload_json
        ? parseJson<Record<string, unknown> | undefined>(row.payload_json, undefined)
        : undefined,
      createdAt: String(row.created_at),
    }));
  }

  hasTaskEventOfType(taskId: string, type: string): boolean {
    const row = this.stmt(
        'SELECT 1 AS found FROM task_events WHERE task_id = ? AND type = ? LIMIT 1',
      )
      .get(taskId, type) as { found?: number } | undefined;
    return Boolean(row?.found);
  }

  countHandoffsSince(
    workspaceId: string,
    kind: HandoffKind,
    sinceIso: string,
    untilIso?: string,
  ): number {
    const row = (
      untilIso
        ? this.stmt(
            'SELECT COUNT(*) AS cnt FROM handoffs WHERE workspace_id = ? AND kind = ? AND created_at >= ? AND created_at <= ?',
          ).get(workspaceId, kind, sinceIso, untilIso)
        : this.stmt(
            'SELECT COUNT(*) AS cnt FROM handoffs WHERE workspace_id = ? AND kind = ? AND created_at >= ?',
          ).get(workspaceId, kind, sinceIso)
    ) as { cnt?: unknown } | undefined;
    return Number(row?.cnt ?? 0);
  }

  findRecentTriggeredRunByHash(
    patrolId: string,
    outputHash: string,
    sinceIso: string,
  ): PatrolRun | undefined {
    const row = this.stmt(
        `SELECT * FROM patrol_runs
         WHERE patrol_id = ? AND outcome = 'triggered' AND output_hash = ? AND started_at >= ?
         ORDER BY started_at DESC LIMIT 1`,
      )
      .get(patrolId, outputHash, sinceIso) as Row | undefined;
    return row ? this.mapPatrolRun(row) : undefined;
  }

  findRecentRunByHash(
    patrolId: string,
    outputHash: string,
    sinceIso: string,
    outcomes: readonly PatrolOutcome[] = ['triggered', 'error'],
  ): PatrolRun | undefined {
    const placeholders = outcomes.map(() => '?').join(', ');
    const row = this.stmt(
        `SELECT * FROM patrol_runs
         WHERE patrol_id = ? AND outcome IN (${placeholders}) AND output_hash = ? AND started_at >= ?
         ORDER BY started_at DESC LIMIT 1`,
      )
      .get(patrolId, ...outcomes, outputHash, sinceIso) as Row | undefined;
    return row ? this.mapPatrolRun(row) : undefined;
  }

  // --- Alerts ---

  findUnacknowledgedAlertByFingerprint(
    workspaceId: string,
    fingerprint: string,
  ): Alert | undefined {
    const row = this.stmt(
        `SELECT * FROM alerts
         WHERE workspace_id = ? AND fingerprint = ? AND acknowledged = 0
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(workspaceId, fingerprint) as Row | undefined;
    return row ? this.mapAlert(row) : undefined;
  }

  createAlert(input: CreateAlertRecordInput): Alert {
    const id = newId('alt');
    const createdAt = new Date().toISOString();
    this.stmt(
      `INSERT INTO alerts (
          id, workspace_id, kind, severity, title, message, pane_id, task_id, patrol_id,
          acknowledged, fingerprint, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(
      id,
      input.workspaceId,
      input.kind,
      input.severity,
      input.title,
      input.message,
      input.paneId ?? null,
      input.taskId ?? null,
      input.patrolId ?? null,
      input.fingerprint ?? null,
      createdAt,
    );

    if (input.paneId && input.kind === 'human_input_needed' && !input.taskId) {
      this.panesWithPermissionAlerts.add(input.paneId);
    }

    return {
      id,
      workspaceId: input.workspaceId,
      kind: input.kind,
      severity: input.severity,
      title: input.title,
      message: input.message,
      paneId: input.paneId || undefined,
      taskId: input.taskId || undefined,
      patrolId: input.patrolId || undefined,
      acknowledged: false,
      fingerprint: input.fingerprint || undefined,
      createdAt,
      acknowledgedAt: undefined,
    };
  }

  upsertUnacknowledgedAlertByFingerprint(
    input: CreateAlertRecordInput & { fingerprint: string },
  ): { alert: Alert; created: boolean } {
    return this.runInTransaction(() => {
      const existing = this.findUnacknowledgedAlertByFingerprint(input.workspaceId, input.fingerprint);
      if (existing) {
        const updatedAt = new Date().toISOString();
        const res = this.stmt(
          `UPDATE alerts
           SET kind = ?, severity = ?, title = ?, message = ?, pane_id = ?, task_id = ?, patrol_id = ?, created_at = ?
           WHERE workspace_id = ? AND id = ? AND acknowledged = 0`,
        ).run(
          input.kind,
          input.severity,
          input.title,
          input.message,
          input.paneId ?? null,
          input.taskId ?? null,
          input.patrolId ?? null,
          updatedAt,
          input.workspaceId,
          existing.id,
        );
        if (Number(res.changes ?? 0) > 0) {
          if (input.paneId && input.kind === 'human_input_needed' && !input.taskId) {
            this.panesWithPermissionAlerts.add(input.paneId);
          }
          const refreshed = this.getAlert(existing.id);
          if (refreshed) return { alert: refreshed, created: false };
        }
      }
      return { alert: this.createAlert(input), created: true };
    });
  }

  getAlert(alertId: string): Alert | undefined {
    const row = this.stmt('SELECT * FROM alerts WHERE id = ?').get(alertId) as
      | Row
      | undefined;
    return row ? this.mapAlert(row) : undefined;
  }

  listAlerts(
    workspaceId: string,
    opts: { unacknowledgedOnly?: boolean; limit?: number } = {},
  ): Alert[] {
    const limit = opts.limit ?? 100;
    const sql = opts.unacknowledgedOnly
      ? 'SELECT * FROM alerts WHERE workspace_id = ? AND acknowledged = 0 ORDER BY created_at DESC LIMIT ?'
      : 'SELECT * FROM alerts WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?';
    const rows = this.stmt(sql).all(workspaceId, limit) as Row[];
    return rows.map((row) => this.mapAlert(row));
  }

  countUnacknowledgedAlerts(workspaceId: string): number {
    const row = this.stmt(
        'SELECT COUNT(*) AS cnt FROM alerts WHERE workspace_id = ? AND acknowledged = 0',
      )
      .get(workspaceId) as { cnt?: unknown } | undefined;
    return Number(row?.cnt ?? 0);
  }

  listUnacknowledgedAlertsByKinds(
    workspaceId: string,
    kinds: readonly AlertKind[],
  ): Alert[] {
    if (kinds.length === 0) return [];
    const placeholders = kinds.map(() => '?').join(', ');
    const rows = this.stmt(
        `SELECT * FROM alerts
         WHERE workspace_id = ? AND acknowledged = 0 AND kind IN (${placeholders})
         ORDER BY created_at DESC`,
      )
      .all(workspaceId, ...kinds) as Row[];
    return rows.map((row) => this.mapAlert(row));
  }

  hasUnacknowledgedAlertKinds(workspaceId: string, kinds: readonly AlertKind[]): boolean {
    if (kinds.length === 0) return false;
    const placeholders = kinds.map(() => '?').join(', ');
    const row = this.stmt(
        `SELECT 1 AS found FROM alerts WHERE workspace_id = ? AND acknowledged = 0 AND kind IN (${placeholders}) LIMIT 1`,
      )
      .get(workspaceId, ...kinds) as { found: number } | undefined;
    return Boolean(row);
  }

  acknowledgeAlert(workspaceId: string, alertId: string): Alert | undefined {
    const row = this.stmt('SELECT * FROM alerts WHERE workspace_id = ? AND id = ?')
      .get(workspaceId, alertId) as Row | undefined;
    if (!row) return undefined;

    const now = new Date().toISOString();
    const updatedRows = this.stmt(
      'UPDATE alerts SET acknowledged = 1, acknowledged_at = ? WHERE workspace_id = ? AND id = ? RETURNING *',
    ).all(now, workspaceId, alertId) as Row[];
    const updatedRow = updatedRows[0];
    if (!updatedRow) return undefined;
    const mapped = this.mapAlert(updatedRow);
    if (mapped.paneId && mapped.kind === 'human_input_needed' && !mapped.taskId) {
      this.prunePanePermissionTrackingIfClear(workspaceId, mapped.paneId);
    }
    return mapped;
  }

  acknowledgeAlertsByTask(
    workspaceId: string,
    taskId: string,
    kinds?: readonly AlertKind[],
  ): Alert[] {
    if (kinds?.length === 0) return [];

    const kindFilter = kinds ? ` AND kind IN (${kinds.map(() => '?').join(', ')})` : '';
    const now = new Date().toISOString();
    const rows = this.stmt(
        `UPDATE alerts SET acknowledged = 1, acknowledged_at = ?
         WHERE workspace_id = ? AND task_id = ? AND acknowledged = 0${kindFilter}
         RETURNING *`,
      )
      .all(now, workspaceId, taskId, ...(kinds ?? [])) as Row[];
    return rows.map((row) => this.mapAlert(row));
  }

  acknowledgePanePermissionAlerts(workspaceId: string, paneId: string): Alert[] {
    if (!this.panesWithPermissionAlerts.has(paneId)) {
      return [];
    }
    const fingerprint = getPanePermissionAlertFingerprint(paneId);
    const now = new Date().toISOString();
    const rows = this.stmt(
        `UPDATE alerts SET acknowledged = 1, acknowledged_at = ?
         WHERE workspace_id = ? AND pane_id = ? AND kind = 'human_input_needed'
           AND task_id IS NULL AND acknowledged = 0
           AND (fingerprint = ? OR (fingerprint IS NULL AND title LIKE 'Input requested:%'))
         RETURNING *`,
      )
      .all(now, workspaceId, paneId, fingerprint) as Row[];
    this.panesWithPermissionAlerts.delete(paneId);
    return rows.map((row) => this.mapAlert(row));
  }

  // --- Outbound Webhook Targets ---

  private mapWebhookTarget(row: Row): WebhookTarget {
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

  private mapWebhookTargetWithSecret(row: Row): WebhookTargetWithSecret {
    const target = this.mapWebhookTarget(row);
    const rawUrl = String(row.url);
    const secret =
      typeof row.secret === 'string' && row.secret.length > 0 ? row.secret : undefined;
    return { target, rawUrl, secret };
  }

  listWebhookTargets(): WebhookTarget[] {
    const rows = this.stmt('SELECT * FROM webhook_targets ORDER BY created_at ASC, id ASC').all() as Row[];
    return rows.map((row) => this.mapWebhookTarget(row));
  }

  getWebhookTarget(id: string): WebhookTarget | undefined {
    const row = this.stmt('SELECT * FROM webhook_targets WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapWebhookTarget(row) : undefined;
  }

  getWebhookTargetWithSecret(id: string): WebhookTargetWithSecret | undefined {
    const row = this.stmt('SELECT * FROM webhook_targets WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapWebhookTargetWithSecret(row) : undefined;
  }

  listEnabledWebhookTargetsForWorkspace(workspaceId: string): WebhookTargetWithSecret[] {
    const rows = this.stmt(
      `SELECT * FROM webhook_targets
       WHERE enabled = 1 AND (workspace_id IS NULL OR workspace_id = ?)
       ORDER BY created_at ASC, id ASC`,
    ).all(workspaceId) as Row[];
    return rows.map((row) => this.mapWebhookTargetWithSecret(row));
  }

  createWebhookTarget(req: CreateWebhookRequest): WebhookTarget {
    const countRow = this.stmt('SELECT COUNT(*) AS cnt FROM webhook_targets').get() as {
      cnt: number;
    };
    if (Number(countRow.cnt) >= MAX_WEBHOOK_TARGETS) {
      throw new DaemonHttpError(
        400,
        'VALIDATION_ERROR',
        `Maximum number of webhook targets (${MAX_WEBHOOK_TARGETS}) reached.`,
      );
    }

    const name = req.name.trim();
    const url = req.url.trim();
    const template: WebhookTemplate = req.template ?? 'generic';
    const enabled = req.enabled ?? true;
    const allowPrivateHost = req.allowPrivateHost === true;
    const chatId = asTrimmedOptionalString(req.chatId);
    const workspaceId = asTrimmedOptionalString(req.workspaceId);
    const secret = asTrimmedOptionalString(req.secret);
    const alertKinds = normalizeWebhookAlertKinds(req.alertKinds);

    const urlCheck = validateWebhookUrl(url, { allowPrivateHost });
    if (!urlCheck.ok) {
      throw new DaemonHttpError(400, 'VALIDATION_ERROR', urlCheck.errors.join('; '));
    }
    if (template === 'telegram' && !chatId) {
      throw new DaemonHttpError(
        400,
        'VALIDATION_ERROR',
        'chatId is required when template is "telegram".',
      );
    }
    if (workspaceId && !this.getWorkspace(workspaceId)) {
      throw new DaemonHttpError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace ${workspaceId} not found.`,
      );
    }

    const id = newId('whk');
    const now = new Date().toISOString();
    this.stmt(
      `INSERT INTO webhook_targets (
         id, name, url, template, enabled, alert_kinds_json, workspace_id, chat_id,
         allow_private_host, secret, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      name,
      url,
      template,
      enabled ? 1 : 0,
      JSON.stringify(alertKinds),
      workspaceId ?? null,
      chatId ?? null,
      allowPrivateHost ? 1 : 0,
      secret ?? null,
      now,
      now,
    );

    return this.getWebhookTarget(id)!;
  }

  updateWebhookTarget(id: string, req: UpdateWebhookRequest): WebhookTarget | undefined {
    const existingRow = this.stmt('SELECT * FROM webhook_targets WHERE id = ?').get(id) as
      | Row
      | undefined;
    if (!existingRow) return undefined;

    const existing = this.mapWebhookTargetWithSecret(existingRow);
    const name = req.name !== undefined ? req.name.trim() : existing.target.name;
    const url = req.url !== undefined ? req.url.trim() : existing.rawUrl;
    const template: WebhookTemplate = req.template ?? existing.target.template;
    const enabled = req.enabled ?? existing.target.enabled;
    const allowPrivateHost = req.allowPrivateHost ?? existing.target.allowPrivateHost;
    const alertKinds =
      req.alertKinds !== undefined
        ? normalizeWebhookAlertKinds(req.alertKinds)
        : existing.target.alertKinds;
    const workspaceId =
      req.workspaceId === undefined
        ? existing.target.workspaceId
        : asTrimmedOptionalString(req.workspaceId);
    const chatId =
      req.chatId === undefined ? existing.target.chatId : asTrimmedOptionalString(req.chatId);

    // Omitting `secret` preserves the stored secret; passing null or empty string clears it.
    let secret: string | undefined;
    if (req.secret === undefined) {
      secret = existing.secret;
    } else if (req.secret === null) {
      secret = undefined;
    } else {
      secret = asTrimmedOptionalString(req.secret);
    }

    const urlCheck = validateWebhookUrl(url, { allowPrivateHost });
    if (!urlCheck.ok) {
      throw new DaemonHttpError(400, 'VALIDATION_ERROR', urlCheck.errors.join('; '));
    }
    if (template === 'telegram' && !chatId) {
      throw new DaemonHttpError(
        400,
        'VALIDATION_ERROR',
        'chatId is required when template is "telegram".',
      );
    }
    if (workspaceId && !this.getWorkspace(workspaceId)) {
      throw new DaemonHttpError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace ${workspaceId} not found.`,
      );
    }

    const now = new Date().toISOString();
    this.stmt(
      `UPDATE webhook_targets
       SET name = ?, url = ?, template = ?, enabled = ?, alert_kinds_json = ?,
           workspace_id = ?, chat_id = ?, allow_private_host = ?, secret = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      name,
      url,
      template,
      enabled ? 1 : 0,
      JSON.stringify(alertKinds),
      workspaceId ?? null,
      chatId ?? null,
      allowPrivateHost ? 1 : 0,
      secret ?? null,
      now,
      id,
    );

    return this.getWebhookTarget(id);
  }

  deleteWebhookTarget(id: string): boolean {
    const res = this.stmt('DELETE FROM webhook_targets WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  recordWebhookDeliveryResult(
    id: string,
    result: {
      ok: boolean;
      statusCode?: number;
      error?: string;
      deliveredAt?: string;
    },
  ): WebhookTarget | undefined {
    const existingRow = this.stmt('SELECT * FROM webhook_targets WHERE id = ?').get(id) as
      | Row
      | undefined;
    if (!existingRow) return undefined;

    const existing = this.mapWebhookTargetWithSecret(existingRow);
    const now = result.deliveredAt ?? new Date().toISOString();
    const lastDeliveredAt = result.ok ? now : (existing.target.lastDeliveredAt ?? null);
    const lastStatus =
      typeof result.statusCode === 'number' && Number.isFinite(result.statusCode)
        ? Math.floor(result.statusCode)
        : null;
    const lastError = result.ok
      ? null
      : sanitizeStoredWebhookError(result.error ?? 'Delivery failed', existing.secret);

    this.stmt(
      `UPDATE webhook_targets
       SET last_delivered_at = ?, last_status = ?, last_error = ?, updated_at = ?
       WHERE id = ?`,
    ).run(lastDeliveredAt, lastStatus, lastError, now, id);

    return this.getWebhookTarget(id);
  }
}
