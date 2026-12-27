import type {
  ALERT_KINDS,
  ALERT_SEVERITIES,
  HANDOFF_DELIVERY_STATUSES,
  HANDOFF_KINDS,
  KANBAN_COLUMNS,
  MERGE_AUTHORITIES,
  MERGE_STRATEGIES,
  PANE_DELIVERY_MODES,
  PANE_PERMISSION_SCOPES,
  PANE_PROMPT_MODES,
  PANE_ROLES,
  PANE_STATUSES,
  PATROL_DIFF_MODES,
  PATROL_DRY_RUN_REASONS,
  PATROL_KINDS,
  PATROL_OUTCOMES,
  REVIEW_MODES,
  TASK_REVIEW_SCOPES,
  TASK_VERIFICATION_DECISIONS,
  STATUS_SIGNAL_SOURCES,
  TASK_PRIORITIES,
  TASK_SOURCES,
  WEBHOOK_TEMPLATES,
} from '../constants.js';
import type { MergeCommitMessageHint } from '../mergeCommitMessage.js';

export type TaskStatus = (typeof KANBAN_COLUMNS)[number];
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export type TaskSource = (typeof TASK_SOURCES)[number];
export type TaskAttachmentKind = 'image' | 'file';
export type TaskAttachmentSource = 'clipboard' | 'local';

/**
 * Lightweight local file reference attached to a task or pane handoff.
 * Desktop-native: points directly to a real absolute file path on disk (zero HTTP upload).
 */
export interface TaskAttachment {
  id: string;
  /** Real absolute local path on disk (clipboard images are saved under <dataDir>/clipboard/). */
  path: string;
  /** Display filename (e.g. screenshot.png, error.log). */
  name: string;
  kind: TaskAttachmentKind;
  mimeType?: string;
  sizeBytes?: number;
  source?: TaskAttachmentSource;
}

export type PaneRole = (typeof PANE_ROLES)[number];
export type PaneStatus = (typeof PANE_STATUSES)[number];
export type StatusSignalSource = (typeof STATUS_SIGNAL_SOURCES)[number];
export type PanePermissionScope = (typeof PANE_PERMISSION_SCOPES)[number];
export type PaneDeliveryMode = (typeof PANE_DELIVERY_MODES)[number];
export type PanePromptMode = (typeof PANE_PROMPT_MODES)[number];
export const DEFAULT_PANE_PROMPT_MODE: PanePromptMode = 'inherit';

export type HandoffKind = (typeof HANDOFF_KINDS)[number];
export type HandoffDeliveryStatus = (typeof HANDOFF_DELIVERY_STATUSES)[number];

export type PatrolKind = (typeof PATROL_KINDS)[number];
export type PatrolDiffMode = (typeof PATROL_DIFF_MODES)[number];
export type PatrolOutcome = (typeof PATROL_OUTCOMES)[number];

export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];
export type AlertKind = (typeof ALERT_KINDS)[number];
export type WebhookTemplate = (typeof WEBHOOK_TEMPLATES)[number];

export type MergeStrategy = (typeof MERGE_STRATEGIES)[number];
export type ReviewMode = (typeof REVIEW_MODES)[number];
export type TaskReviewScope = (typeof TASK_REVIEW_SCOPES)[number];
export type TaskVerificationDecision = (typeof TASK_VERIFICATION_DECISIONS)[number];
export type MergeAuthority = (typeof MERGE_AUTHORITIES)[number];

export const AGENT_LANGUAGES = ['auto', 'zh-CN', 'en'] as const;
export type AgentLanguage = (typeof AGENT_LANGUAGES)[number];
export const DEFAULT_AGENT_LANGUAGE: AgentLanguage = 'auto';

export type KnownAdapterId =
  | 'claude'
  | 'codex'
  | 'opencode'
  | 'agy'
  | 'omp'
  | 'pi'
  | 'gemini'
  | 'shell';

export type AdapterId = KnownAdapterId | (string & {});

export type CliResumePlacement = 'args' | 'subcommand';
export type CliSystemPromptMode = 'flag' | 'codex_config' | 'rule_dir';
export type CliScopedHooksFormat = 'claude' | 'agy';
export type CliSessionIsolationMode =
  | 'session_dir'
  | 'explicit_uuid'
  | 'log_capture'
  | 'captured_id';

/**
 * CLI adapter definition for launching interactive agent sessions inside a PTY pane.
 * Interactive PTY is the universal transport; hooks and OSC signals enrich status when available.
 */
export interface CliAdapterPreset {
  id: AdapterId;
  name: string;
  description: string;
  /** Executable name (resolved via PATH) or `'auto'` for the platform's default shell. */
  command: string;
  defaultArgs: string[];
  /** CLI flag used to pass a model override, e.g. `--model` or `-m`. */
  modelFlag?: string;
  /** Optional arguments used when resuming a previous persistent session. */
  resumeArgs?: string[];
  /**
   * How `resumeArgs` should be positioned when building argv:
   * - `'args'` (default): normal flag arguments appended alongside other options.
   * - `'subcommand'`: subcommand form placed before flags (e.g. `codex resume --last [OPTIONS]`).
   */
  resumePlacement?: CliResumePlacement;
  /**
   * Per-pane session isolation & targeted resume strategy so multiple panes using the
   * same CLI in the same working directory never hijack each other's conversation:
   * - `'session_dir'`: isolate each pane in `<dataDir>/sessions/<paneId>` via `sessionDirFlag`.
   * - `'explicit_uuid'`: bind a persisted per-pane UUID via `sessionIdFlag` / `resumeByIdFlag`.
   * - `'log_capture'`: write per-pane CLI log via `logFileFlag`, capture conversation UUID, resume via `resumeByIdFlag`.
   * - `'captured_id'`: resume by persisted `pane.sessionId` when captured; avoid shared `--last`/`-c` when sibling panes share `cwd`.
   */
  sessionIsolationMode?: CliSessionIsolationMode;
  /** Flag for per-pane session storage directory (e.g. `--session-dir` for `omp`/`pi`). */
  sessionDirFlag?: string;
  /** Flag for binding an explicit UUID on initial session creation (e.g. `--session-id`). */
  sessionIdFlag?: string;
  /** Flag for resuming a specific session/conversation ID (e.g. `--resume`, `--conversation`, `-s`). */
  resumeByIdFlag?: string;
  /** Flag for writing a per-pane log file used to capture session/conversation IDs (e.g. `--log-file`). */
  logFileFlag?: string;
  /** Optional CLI flag for passing an initial role/system prompt (`'flag'`) or rule directory (`'rule_dir'`). */
  systemPromptFlag?: string;
  /**
   * How `pane.systemPrompt` is injected into the CLI:
   * - `'flag'`: `[systemPromptFlag, prompt]` (e.g. `--append-system-prompt`).
   * - `'codex_config'`: `['-c', `${systemPromptConfigKey}=${JSON.stringify(prompt)}`]`.
   * - `'rule_dir'`: materializes per-pane `AGENTS.md` inside an ephemeral rule directory and passes `[systemPromptFlag, ruleDir]` (e.g. `--add-dir <dir>`).
   */
  systemPromptMode?: CliSystemPromptMode;
  /** Config key used when `systemPromptMode === 'codex_config'` (e.g. `'developer_instructions'`). */
  systemPromptConfigKey?: string;
  /** Optional CLI flags for read-only / sandboxed review or advisor panes. */
  readOnlyArgs?: string[];
  /**
   * Optional CLI flags for explicit opt-in autonomous tool auto-approval.
   * Injected ONLY when `pane.autoApprove === true` and `pane.permissionScope !== 'read-only'`.
   */
  autoApproveArgs?: string[];
  /** Optional CLI flag for passing a per-session settings JSON string or file (e.g. `'--settings'`). */
  settingsFlag?: string;
  /** True when the CLI natively supports env-gated lifecycle hooks. */
  supportsHooks: boolean;
  /**
   * True when lifecycle hooks can be injected cleanly per-session via `settingsFlag`
   * without mutating any global user config files.
   */
  supportsScopedSettingsHooks?: boolean;
  /** Schema format used when generating per-session hook settings via `settingsFlag`. */
  scopedHooksFormat?: CliScopedHooksFormat;
  /** True when the CLI or wrapper emits OSC 7501 status sequences. */
  supportsOscStatus: boolean;
  /** Delay (ms) between pasting multi-line text and sending CR for TUI prompts. */
  promptSubmitDelayMs?: number;
  recommendedRoles: PaneRole[];
  env?: Record<string, string>;
}

/**
 * Declarative configuration for a persistent interactive PTY pane inside a workspace.
 */
export interface PaneConfig {
  id: string;
  workspaceId: string;
  name: string;
  role: PaneRole;
  adapterId: AdapterId;
  /** Optional executable override instead of the adapter preset's default command. */
  command?: string;
  /** Optional extra or override arguments. */
  args?: string[];
  /** Optional configurable model identifier (e.g., `claude-sonnet-4-6`, `gpt-6-astra`). */
  model?: string;
  /** Optional working directory override; defaults to workspace worktree or repoPath. */
  cwd?: string;
  /** Extra pane-scoped environment variables (never mutates global user config). */
  env?: Record<string, string>;
  /** Short natural-language role instruction; optional, never forces rigid ceremony. */
  systemPrompt?: string;
  /**
   * How `systemPrompt` composes with the dynamic built-in role prompt:
   * `inherit` (default), `append` to the built-in prompt, or `replace` it.
   * Legacy rows with non-empty `systemPrompt` and no stored mode resolve to `replace`.
   */
  promptMode?: PanePromptMode;
  /** Optional pane tab group; absent or empty belongs to the default group. */
  tab?: string;
  permissionScope: PanePermissionScope;
  /** Explicit opt-in autonomous tool auto-approval (default false; strictly disallowed for read-only panes). */
  autoApprove?: boolean;
  autoRestart: boolean;
  /** Persistent long-lived session (default true — never wiped between tasks). */
  persistent: boolean;
  /** Local persisted CLI session/conversation ID bound exclusively to this pane. */
  sessionId?: string;
  order: number;
}

/**
 * Live runtime status of a PTY pane managed by the daemon.
 */
export interface PaneRuntimeState {
  paneId: string;
  workspaceId: string;
  name: string;
  role: PaneRole;
  adapterId: AdapterId;
  status: PaneStatus;
  statusSource: StatusSignalSource;
  pid?: number;
  cwd: string;
  /** Active isolated task worktree path bound to this pane, when applicable. */
  worktreePath?: string | null;
  cols: number;
  rows: number;
  startedAt?: string;
  exitedAt?: string;
  exitCode?: number | null;
  lastOutputAt?: string;
  /** Timestamp of last direct human keystroke in this pane (feeds human-typing shield). */
  lastHumanInputAt?: string;
  /** ISO timestamp until which automated sends are deferred by the human-typing shield. */
  draftProtectedUntil?: string;
  activeTaskId?: string;
  /** Persisted per-pane CLI session/conversation ID (for isolated resume). */
  sessionId?: string;
  /** Live messages still waiting to start. Independent of the history window. */
  pendingHandoffCount?: number;
  restartCount: number;
  stalled: boolean;
  /**
   * True when this running PTY pane has saved startup-level configuration changes
   * (adapterId, role, model, command, args, autoApprove, systemPrompt, permissionScope, cwd, env)
   * that require a restart to take effect. Always false when exited/stopped.
   */
  needsRestart?: boolean;
  statusDetail?: string;
}

/**
 * Execution directory scope for a deterministic verification command.
 * - `'repoRoot'`: repository checkout / worktree root (legacy default when omitted).
 * - `'workspace'`: the registered `workspace.repoPath` directory (or mirrored subdir in worktree).
 */
export type VerifyCommandCwdScope = 'repoRoot' | 'workspace';

/**
 * Optional deterministic verification step run in the task's isolated worktree.
 */
export interface VerifyCommandConfig {
  id: string;
  name: string;
  command: string;
  timeoutMs?: number;
  optional?: boolean;
  /** Execution cwd scope (`'workspace'` for adopted recommendations; omitted preserves checkout-root default). */
  cwdScope?: VerifyCommandCwdScope;
}

export interface VerifyStepResult {
  commandId: string;
  name: string;
  command: string;
  exitCode: number | null;
  passed: boolean;
  durationMs: number;
  outputTail: string;
  timedOut?: boolean;
}

export interface VerifyRunResult {
  id: string;
  taskId: string;
  headSha: string;
  policyHash?: string;
  passed: boolean;
  steps: VerifyStepResult[];
  startedAt: string;
  finishedAt: string;
}

export interface ReviewVerdict {
  /** Unique across edits, including two votes in the same millisecond. */
  revisionId?: string;
  round: number;
  decision: 'approved' | 'changes_requested' | 'escalated';
  /** Retain the submitted decision when the round limit escalates it. */
  submittedDecision?: 'changes_requested';
  reviewerPaneId: string;
  headSha?: string;
  summary: string;
  createdAt: string;
}

export interface TaskReviewDecision {
  /** Full 40-character candidate SHA this decision is bound to. */
  headSha: string;
  scope: TaskReviewScope;
  verification: TaskVerificationDecision;
  rationale: string;
  byPaneId: string;
  byPaneName?: string;
  recordedAt: string;
  /** Target branch/SHA observed when this decision was recorded; target movement blocks merge. */
  targetBranch?: string;
  targetSha?: string;
  /** Optional non-blocking adjudication note for mixed/blocking reviewer opinions. */
  adjudication?: string;
  /** Explicitly referenced prior evidence (never a substitute for current-SHA gates). */
  reusedEvidence?: string[];
}

/**
 * Task item on the strictly 5-state Kanban board (+ `archived` flag).
 */
export interface Task {
  id: string;
  workspaceId: string;
  /** Workspace-scoped monotonically increasing sequence number (`#1`, `#2`, ...). */
  seq?: number;
  title: string;
  description: string;
  /** Concise one-line summary/conclusion surfaced on cards and handoffs. */
  conclusion?: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  source: TaskSource;
  sourceRef?: string;
  labels: string[];
  /** Local image/file path attachments linked to this task. */
  attachments?: TaskAttachment[];
  archived: boolean;
  assignedPaneId?: string;
  branchName?: string;
  worktreePath?: string;
  /** Last observed task HEAD, refreshed in bulk on workspace load. */
  currentHeadSha?: string;
  /** Number of review rounds completed for this task. */
  reviewRound: number;
  /** Maximum review rounds allowed before automatic Advisor escalation (default 2). */
  maxReviewRounds: number;
  /** Git HEAD SHA bound to the last passing verification run. */
  verifiedSha?: string;
  /** Git HEAD SHA bound to the last review approval. */
  reviewedSha?: string;
  /** Commit SHA created on the target branch after human-approved merge. */
  mergedSha?: string;
  /** Exported GitHub Pull Request URL (`http:` or `https:` only). */
  prUrl?: string;
  /** Exported GitHub Pull Request number. */
  prNumber?: number;
  /** True when the exported Pull Request is a Draft PR. */
  prDraft?: boolean;
  /** Exact Git HEAD SHA exported to the Pull Request. */
  prHeadSha?: string;
  /** Git remote name pushed to when exporting the Pull Request (e.g. `origin`). */
  prRemote?: string;
  /** Target base branch of the Pull Request (e.g. `main`). */
  prBaseBranch?: string;
  /** ISO timestamp when the Pull Request was exported or synced. */
  prCreatedAt?: string;
  lastVerifyResult?: VerifyRunResult;
  lastReviewVerdict?: ReviewVerdict;
  /** Per-round / per-SHA multi-reviewer verdicts recorded for this task. */
  reviewVerdicts?: ReviewVerdict[];
  /** Optional dedup fingerprint for patrol-generated or webhook-generated tasks. */
  fingerprint?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export type TaskEventType =
  | 'created'
  | 'transferred_from'
  | 'status_changed'
  | 'assigned'
  | 'handoff'
  | 'verify_passed'
  | 'verify_failed'
  | 'review_recorded'
  | 'decision_recorded'
  | 'feedback_added'
  | 'feedback_resolved'
  | 'escalated'
  | 'merged'
  | 'pr_exported'
  | 'archived'
  | 'unarchived'
  | 'comment';

export interface TaskEvent {
  id: string;
  taskId: string;
  workspaceId: string;
  type: TaskEventType;
  actor: string;
  summary: string;
  payload?: Record<string, unknown>;
  createdAt: string;
}

/**
 * Native pane-to-pane handoff record.
 * Tracks dev -> review -> dev loops, human-typing shield deferrals, and Advisor escalations.
 */
export interface HandoffEvent {
  id: string;
  workspaceId: string;
  taskId?: string;
  fromPaneId?: string;
  fromRole?: PaneRole | 'human' | 'daemon' | 'patrol';
  toPaneId: string;
  toRole: PaneRole;
  kind: HandoffKind;
  message: string;
  /** Local image/file path attachments delivered with this handoff. */
  attachments?: TaskAttachment[];
  round?: number;
  maxRounds?: number;
  /** True when exceeding `maxRounds` automatically routed/copied escalation to Advisor. */
  escalatedToAdvisor: boolean;
  deliveryStatus: HandoffDeliveryStatus;
  deliveryVersion?: number;
  /** User checked an uncertain handoff. Never implies successful delivery or review. */
  deliveryCheckedAt?: string;
  /** Initial input accepted, with remaining chunks or the submit key still unwritten. */
  writePending?: boolean;
  /** When true, delivery defers while human typing shield (`draftWaitMs`) is active. */
  respectDraftShield: boolean;
  waitForIdle?: boolean;
  deliveredAt?: string;
  error?: string;
  deliveryError?: string | null;
  createdAt: string;
}

/**
 * Quiet-by-default background Patrol / Trigger configuration.
 * Triggers on changed output or previously unseen lines, depending on the selected mode.
 */
export interface PatrolConfig {
  id: string;
  workspaceId: string;
  name: string;
  enabled: boolean;
  kind: PatrolKind;
  /** Defaults to 'snapshot' when omitted. */
  diffMode?: PatrolDiffMode;
  intervalSeconds: number;
  command?: string;
  url?: string;
  /** Target pane to wake when triggered (usually the Advisor pane). */
  targetPaneId?: string;
  createTaskOnTrigger: boolean;
  wakePaneOnTrigger: boolean;
  promptTemplate?: string;
  dedupWindowSeconds: number;
  timeoutMs?: number;
  createdAt?: string;
  probeVersion?: number;
  lastRunAt?: string;
  lastTriggeredAt?: string;
  lastOutputHash?: string;
  lastOutcome?: PatrolOutcome;
}

/**
 * Execution record for a single Patrol tick.
 * Records `quiet` vs `triggered` with output-hash dedup so zero LLM tokens are wasted on unchanged state.
 */
export interface PatrolRun {
  id: string;
  patrolId: string;
  workspaceId: string;
  outcome: PatrolOutcome;
  outputHash?: string;
  outputSnippet?: string;
  exitCode?: number | null;
  durationMs: number;
  triggeredTaskId?: string;
  triggeredHandoffId?: string;
  /** The observation was recorded, but no new task or wake was authorized. */
  heldReason?: 'open_finding' | 'failure_streak';
  error?: string | null;
  startedAt: string;
  finishedAt: string;
}

export interface PatrolStats24h {
  totalRuns: number;
  triggeredRuns: number;
  wakeCount: number;
  wakeAttempts?: number;
  errorRuns: number;
  quietRuns: number;
  skippedRuns: number;
  quietRatePct: number | null;
  windowHours: 24;
  generatedAt: string;
}

export type PatrolDryRunReason = (typeof PATROL_DRY_RUN_REASONS)[number];

export interface PatrolDryRunResult {
  wouldTrigger: boolean;
  outcome: PatrolOutcome;
  reason: PatrolDryRunReason;
  outputSnippet?: string;
  outputHash?: string;
  exitCode: number | null;
  durationMs: number;
  error?: string;
  checkedAt: string;
}

/**
 * Human-visible alert generated by pane crash/stall watchdogs, escalations, or patrols.
 */
export interface Alert {
  id: string;
  workspaceId: string;
  kind: AlertKind;
  severity: AlertSeverity;
  title: string;
  message: string;
  paneId?: string;
  taskId?: string;
  patrolId?: string;
  acknowledged: boolean;
  fingerprint?: string;
  createdAt: string;
  acknowledgedAt?: string;
}

/**
 * Outbound webhook notification target persisted by the daemon.
 * Never carries plaintext `secret` — API responses expose `hasSecret` only.
 */
export interface WebhookTarget {
  id: string;
  name: string;
  url: string;
  template: WebhookTemplate;
  enabled: boolean;
  alertKinds: AlertKind[];
  workspaceId?: string;
  chatId?: string;
  allowPrivateHost: boolean;
  hasSecret: boolean;
  lastDeliveredAt?: string;
  lastStatus?: number;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Preview returned before a human approves a SHA-bound merge from a task worktree.
 */
export interface MergeDiffFile {
  path: string;
  insertions: number;
  deletions: number;
  status: string;
}

export type DiffLineKind = 'context' | 'add' | 'del' | 'meta';

export interface DiffLine {
  kind: DiffLineKind;
  content: string;
  oldLineNumber?: number | null;
  newLineNumber?: number | null;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface TaskDiffFile {
  path: string;
  oldPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'untracked' | (string & {});
  additions: number;
  deletions: number;
  isBinary: boolean;
  hunks: DiffHunk[];
}

export interface TaskDiffResponse {
  taskId: string;
  workspaceId: string;
  baseBranch: string;
  headBranch?: string;
  baseSha?: string;
  /** Tip of the target branch at comparison time. Older daemons only report the merge base. */
  targetSha?: string;
  headSha: string;
  files: TaskDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  totalFiles: number;
  truncated: boolean;
  truncatedReason?: string;
  rawDiffBytes?: number;
  rawDiffLines?: number;
  hasUncommittedChanges?: boolean;
  generatedAt: string;
}

export interface MergeGateBlocker {
  code: string;
  message: string;
}

export interface MergePreview {
  taskId: string;
  workspaceId: string;
  sourceBranch: string;
  targetBranch: string;
  worktreePath: string;
  /** Exact HEAD SHA of the task branch; human merge MUST bind to this SHA. */
  headSha: string;
  targetSha: string;
  verifiedSha?: string;
  reviewedSha?: string;
  shaMatchesVerification: boolean;
  shaMatchesReview: boolean;
  /** True when the workspace defines zero `verifyCommands` (verification is optional). */
  verificationOptional: boolean;
  /** True when the daemon merge gate considers this branch eligible to merge right now. */
  canMerge: boolean;
  /** Original strategy when Git has merged and only task finalization remains. */
  pendingFinalizationStrategy?: MergeStrategy;
  hasWorktreeChanges: boolean;
  hasMainRepoChanges: boolean;
  aheadCount: number;
  behindCount: number;
  canFastForward: boolean;
  conflictFiles: string[];
  /** True when the daemon could not conclusively verify merge conflicts (e.g. git merge-tree failure). */
  conflictCheckIndeterminate?: boolean;
  /** Optional diagnostic message explaining why conflict checking was indeterminate. */
  conflictCheckError?: string | null;
  /** Effective workspace merge authority governing who may execute this merge. */
  mergeAuthority?: MergeAuthority;
  /** Effective review mode governing the merge gate (`adaptive` decisions bind to headSha). */
  reviewMode?: ReviewMode;
  /** Advisor scope/verification decision bound to this candidate (adaptive mode). */
  reviewDecision?: TaskReviewDecision | null;
  /** True when a decision exists and its full SHA equals the current candidate head. */
  decisionMatchesHead?: boolean;
  /** Effective review scope selected by the Advisor decision. */
  reviewScope?: TaskReviewScope;
  requiredReviewCount?: number;
  approvedReviewerCount?: number;
  reviewRequired?: boolean;
  reviewWaived?: boolean;
  reviewSatisfied?: boolean;
  verificationRequired?: boolean;
  verificationWaived?: boolean;
  verificationSatisfied?: boolean;
  /** Structured reasons blocking the adaptive merge gate. */
  mergeBlockers?: MergeGateBlocker[];
  /** Concise, single-line technical merge commit subject recommended for this branch. */
  recommendedCommitMessage?: string;
  /** Optional non-blocking hint indicating the task title was condensed (overlong, multiline, or colloquial). */
  commitMessageHint?: MergeCommitMessageHint | null;
  diffStat: string;
  filesChanged: MergeDiffFile[];
  warnings: string[];
}

export type PrCliReadinessCode = 'ready' | 'GH_CLI_NOT_FOUND' | 'GH_AUTH_REQUIRED';

export interface PrRemoteInfo {
  name: string;
  pushUrl?: string;
  fetchUrl?: string;
}

export interface PrPreview {
  taskId: string;
  workspaceId: string;
  sourceBranch: string;
  baseBranch: string;
  worktreePath: string;
  headSha: string;
  aheadCount: number;
  behindCount: number;
  hasWorktreeChanges: boolean;
  verifiedSha?: string;
  reviewedSha?: string;
  shaMatchesVerification: boolean;
  shaMatchesReview: boolean;
  verificationOptional: boolean;
  reviewRequiredForReadyPr: boolean;
  ghAvailable: boolean;
  ghVersion?: string;
  ghAuthenticated: boolean;
  ghStatusCode: PrCliReadinessCode;
  ghGuidance?: string;
  remotes: PrRemoteInfo[];
  defaultRemote?: string;
  suggestedTitle: string;
  suggestedBody: string;
  existingPrUrl?: string;
  existingPrNumber?: number;
  existingPrDraft?: boolean;
  canExport: boolean;
  canExportDraft: boolean;
  blockers: string[];
  warnings: string[];
}

export interface ExportPrRequest {
  expectedHeadSha: string;
  remote?: string;
  baseBranch?: string;
  title?: string;
  body?: string;
  draft?: boolean;
  /** Must be explicitly true — confirms human-initiated remote push & PR creation. */
  confirmHumanApproval: true;
  /** Never permitted on PR export; declared so daemon detects & rejects pane callers with 403. */
  callerPaneId?: string;
}

export interface ExportPrResult {
  ok: boolean;
  prUrl?: string;
  prNumber?: number;
  draft: boolean;
  alreadyExisted: boolean;
  remote: string;
  sourceBranch: string;
  baseBranch: string;
  headSha: string;
  pushed: boolean;
  errorCode?: string;
  error?: string;
}

/**
 * Explicit SHA-bound merge request from a task worktree.
 * Daemon enforces `confirmHumanApproval === true` for human merges (`mergeAuthority === 'human'`).
 * 24hours never auto-pushes to any remote.
 */
export interface MergeRequest {
  expectedHeadSha: string;
  expectedTargetBranch?: string;
  expectedTargetSha?: string;
  strategy?: MergeStrategy;
  commitMessage?: string;
  cleanupWorktree?: boolean;
  allowUnverified?: boolean;
  allowUnverifiedSha?: boolean;
  /** Must be `true` for human merges (strictly enforced by daemon when `mergeAuthority === 'human'`). */
  confirmHumanApproval?: boolean;
  /** Optional pane ID when an authorized Advisor pane invokes the merge gate. */
  callerPaneId?: string;
}

export interface MergeResult {
  ok: boolean;
  taskId: string;
  mergedSha?: string;
  headSha: string;
  targetBranch: string;
  strategy: MergeStrategy;
  /** Always false: 24hours never auto-pushes remote branches. */
  pushed: false;
  worktreeCleaned: boolean;
  mergedBy?: 'human' | 'advisor';
  mergedByPaneId?: string;
  error?: string;
  mergedAt: string;
}

/**
 * Summary of potentially executable fields discovered inside a repository's `.24hours/workspace.json`.
 * Used to guard against untrusted command execution when opening third-party repositories.
 */
/** Daemon-wide collaboration guidance shared by inheriting workspaces. */
export interface CollaborationPreferences {
  collaborationGuidance: string;
  updatedAt?: string;
}

export interface RepoConfigTrustSummary {
  hasVerifyCommands: boolean;
  hasCustomPaneCommands: boolean;
  hasPatrols: boolean;
  /** True when `.24hours/workspace.json` attempts to disable the managed `git push` guardrail. */
  disablesBlockGitPush?: boolean;
  /** True when `.24hours/workspace.json` defines a `worktreeSetupCommand` hook. */
  hasWorktreeSetupCommand?: boolean;
  /** True when `.24hours/workspace.json` attempts to enable the Advisor auto-wake watchdog. */
  enablesAdvisorWatchdog?: boolean;
  sourcePath: string;
  verifyCommandCount?: number;
  customPaneCommandCount?: number;
  /** Explicit requests in the file. Existing local policy may keep them disabled. */
  autoApprovePaneCount?: number;
  patrolCount?: number;
}

/**
 * Workspace (repository) configuration tying together panes, patrols, worktrees, and guardrails.
 */
export interface WorkspaceConfig {
  id: string;
  name: string;
  /** Cross-platform absolute path to the Git repository root. */
  repoPath: string;
  defaultBranch: string;
  worktreeBaseDir?: string;
  worktreeEnabled: boolean;
  /** Relative repository paths hard-linked/cloned into newly created task worktrees (default `[]`). */
  worktreeLinkPaths?: string[];
  /** Optional shell command executed inside newly created task worktrees. */
  worktreeSetupCommand?: string;
  /** When true (default), injects a dedicated short `TMPDIR` (`24h-xxxxxx`, 0700) into managed panes and setup hooks. */
  shortTmpDirEnabled?: boolean;
  /** When true (default), 24hours blocks `git push` / `git send-pack` inside managed PTY panes via PATH shim. */
  blockGitPush?: boolean;
  maxReviewRounds: number;
  /** Multi-reviewer orchestration mode (defaults to `'single'`). */
  reviewMode?: ReviewMode;
  /** Merge authority governing who may invoke the SHA-bound merge gate (defaults to `'human'`). */
  mergeAuthority?: MergeAuthority;
  /** Output language policy injected into managed agent panes and orchestration handoffs (defaults to `'auto'`). */
  agentLanguage?: AgentLanguage;
  /** Workspace-scoped shared guidance injected into every managed agent pane in this workspace. */
  projectGuidance?: string;
  /** When true (default), inherit the daemon-wide collaboration guidance in this workspace. */
  inheritGlobalGuidance?: boolean;
  draftWaitMs: number;
  stallTimeoutMs: number;
  /** When true (default `true`), runs a guarded idle auto-wake watchdog for the workspace Advisor pane. */
  advisorWatchdogEnabled?: boolean;
  /** Guarded Advisor watchdog check interval in seconds (default `120`, range `30..86400`). */
  advisorWatchdogIntervalSeconds?: number;
  /** Minimum cooldown in seconds between guarded Advisor auto-wakes (default `600`, range `60..86400`). */
  advisorWatchdogCooldownSeconds?: number;
  verifyCommands: VerifyCommandConfig[];
  panes: PaneConfig[];
  patrols: PatrolConfig[];
  autoStartPanes: boolean;
  /** True when executable fields from `.24hours/workspace.json` in this repo are explicitly trusted. */
  repoConfigTrusted?: boolean;
  /** Present when `.24hours/workspace.json` contains untrusted executable fields awaiting user approval. */
  untrustedRepoConfigSummary?: RepoConfigTrustSummary | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Reusable Squad preset (e.g., default 3-pane `dev` + `review` + `advisor`).
 */
export interface SquadTemplate {
  id: string;
  name: string;
  description: string;
  /** Optional default review mode applied when initializing a workspace from this template. */
  defaultReviewMode?: ReviewMode;
  panes: Array<Omit<PaneConfig, 'id' | 'workspaceId'>>;
}

/**
 * Daemon health and runtime diagnostics returned by `GET /api/health`.
 */
export interface DaemonHealth {
  ok: boolean;
  version: string;
  pid: number;
  uptimeSeconds: number;
  platform: string;
  nodeVersion: string;
  sqliteDriver: 'node:sqlite' | 'better-sqlite3' | 'sql.js';
  ptyReady: boolean;
  workspaceCount: number;
  activePaneCount: number;
  startedAt: string;
  /** Listening bind host address (e.g. `127.0.0.1`, `0.0.0.0`). */
  host?: string;
  /** True when Bearer authToken enforcement is active. */
  authEnabled?: boolean;
  /** True when bound to a non-loopback address without an authToken (high security risk). */
  insecureNonLoopback?: boolean;
  /** Runtime security warnings surfaced in UI warning banners. */
  securityWarnings?: string[];
  /** Optional features supported by this daemon version. */
  capabilities?: { patrolDryRun?: boolean };
}
