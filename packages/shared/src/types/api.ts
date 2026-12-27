import type { ExternalPrMergeStrategy, ExternalPrRemoteCompletion } from '../externalPr.js';
import type { OrderReceipt } from '../orders.js';
import type { LocalMergeReceipt } from '../mergeReceipt.js';
import type {
  AdapterId,
  AgentLanguage,
  Alert,
  AlertKind,
  AlertSeverity,
  CliAdapterPreset,
  CollaborationPreferences,
  DaemonHealth,
  DiffHunk,
  ExportPrRequest,
  ExportPrResult,
  HandoffEvent,
  HandoffKind,
  MergeAuthority,
  MergePreview,
  MergeRequest,
  MergeResult,
  PaneConfig,
  PaneDeliveryMode,
  PanePermissionScope,
  PanePromptMode,
  PaneRole,
  PaneRuntimeState,
  PaneStatus,
  PatrolConfig,
  PatrolDiffMode,
  PatrolDryRunResult,
  PatrolKind,
  PatrolRun,
  PatrolStats24h,
  PrPreview,
  RepoConfigTrustSummary,
  ReviewMode,
  ReviewVerdict,
  SquadTemplate,
  StatusSignalSource,
  Task,
  TaskAttachment,
  TaskDiffResponse,
  TaskEvent,
  TaskPriority,
  TaskReviewDecision,
  TaskReviewScope,
  TaskSource,
  TaskStatus,
  TaskVerificationDecision,
  VerifyCommandConfig,
  VerifyRunResult,
  WebhookTarget,
  WebhookTemplate,
  WorkspaceConfig,
} from './domain.js';

export type { TaskDiffResponse };

/**
 * Canonical REST & WebSocket route constants shared by daemon, CLI, and renderer.
 */
export const API_ROUTES = {
  HEALTH: '/api/health',
  AUTH_LOGIN: '/api/auth/login',
  COLLABORATION_PREFERENCES: '/api/collaboration-preferences',
  AUTH_LOGOUT: '/api/auth/logout',
  AUTH_SESSION: '/api/auth/session',
  AUTH_WS_TICKET: '/api/auth/ws-ticket',
  COMMAND_RESOLVE: '/api/commands/resolve',
  ADAPTERS: '/api/adapters',
  adapterModels: (adapterId: AdapterId) => `/api/adapters/${encodeURIComponent(adapterId)}/models`,
  CLI_INSTALL_STATUS: '/api/install/status',
  CLI_INSTALL: '/api/install',
  ATTACHMENTS_UPLOAD: '/api/attachments/upload',
  ATTACHMENTS_CONTENT: '/api/attachments/content',
  TEAM_DRAFTS: '/api/team-drafts',
  TEAM_DRAFTS_APPLY: '/api/team-drafts/apply',
  WORKSPACES: '/api/workspaces',
  WORKSPACES_ATTENTION: '/api/workspaces/attention',
  WORKSPACES_INSPECT_REPO: '/api/workspaces/inspect-repo',
  HOOK_EVENT: '/api/hooks/event',
  WS: '/ws',
  workspace: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}`,
  workspaceTrustConfig: (workspaceId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/trust-config`,
  workspaceGitChanges: (workspaceId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/git/changes`,
  workspaceGitCommits: (workspaceId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/git/commits`,
  workspaceGitCommitDetail: (workspaceId: string, sha: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/git/commits/${encodeURIComponent(sha)}`,
  workspaceFiles: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/files`,
  workspaceFileContent: (workspaceId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/files/content`,
  workspaceFilesSearch: (workspaceId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/files/search`,
  panes: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/panes`,
  pane: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}`,
  paneStart: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/start`,
  paneStop: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/stop`,
  paneRestart: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/restart`,
  paneQueue: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/queue`,
  queuedHandoff: (workspaceId: string, paneId: string, handoffId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/queue/${encodeURIComponent(handoffId)}`,
  paneSend: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/send`,
  paneBuffer: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/buffer`,
  paneInterrupt: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/interrupt`,
  paneStatus: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/status`,
  tasks: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks`,
  taskCreation: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/creation`,
  memory: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/memory`,
  note: (workspaceId: string, noteId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/memory/${encodeURIComponent(noteId)}`,
  intake: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/delivery/intake`,
  deliveryAudit: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/delivery/audit`,
  deliveryRecords: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/delivery/records`,
  delivery: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/delivery`,
  resources: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/resources`,
  resource: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/resources/${encodeURIComponent(paneId)}`,
  plans: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/plans`,
  plan: (workspaceId: string, externalId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/plans/${encodeURIComponent(externalId)}`,
  orders: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/orders`,
  order: (workspaceId: string, externalId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/orders/${encodeURIComponent(externalId)}`,
  externalPrReview: (workspaceId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/external-prs/review`,
  task: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}`,
  taskExternalPrAction: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/external-pr-action`,
  taskExternalPrSync: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/external-pr-sync`,
  taskTransfer: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/transfer`,
  taskHandoff: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/handoff`,
  taskVerify: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/verify`,
  taskReview: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/review`,
  taskDiff: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/diff`,
  taskDecision: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/decision`,
  taskFeedback: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/feedback`,
  taskFeedbackResolve: (workspaceId: string, taskId: string, feedbackId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/feedback/${encodeURIComponent(feedbackId)}/resolve`,
  taskMergePreview: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/merge-preview`,
  taskMerge: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/merge`,
  taskPrPreview: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/pr-preview`,
  taskExportPr: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/export-pr`,
  handoff: (workspaceId: string, handoffId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/handoffs/${encodeURIComponent(handoffId)}`,
  handoffs: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/handoffs`,
  patrols: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/patrols`,
  patrol: (workspaceId: string, patrolId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/patrols/${encodeURIComponent(patrolId)}`,
  patrolRun: (workspaceId: string, patrolId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/patrols/${encodeURIComponent(patrolId)}/run`,
  alerts: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/alerts`,
  recovery: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/alerts/recovery`,
  alertsAckAll: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/alerts/ack-all`,
  alertAck: (workspaceId: string, alertId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/alerts/${encodeURIComponent(alertId)}/ack`,
  workspaceDigest: (workspaceId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/digest`,
  workspaceDigestSend: (workspaceId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/digest/send`,
  WEBHOOKS: '/api/webhooks',
  webhook: (webhookId: string) => `/api/webhooks/${encodeURIComponent(webhookId)}`,
  webhookTest: (webhookId: string) => `/api/webhooks/${encodeURIComponent(webhookId)}/test`,
} as const;

export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

// --- Health & Catalog ---

export interface AuthLoginRequest {
  token: string;
}

export interface AuthSessionResponse {
  /** Per-login, non-credential namespace for tab-local drafts. */
  draftScope?: string;
  authRequired: boolean;
  authenticated: boolean;
  webUiEnabled: boolean;
}

export interface AuthLogoutResponse {
  ok: boolean;
}

export interface AuthWsTicketResponse {
  ticket: string;
  expiresAt: string;
  ttlMs: number;
}

export type GetHealthResponse = DaemonHealth;

export interface GetAdaptersResponse {
  adapters: CliAdapterPreset[];
  templates: SquadTemplate[];
}

export interface AdapterModelOption {
  id: string;
  label: string;
  provider?: string;
  thinkingLevels?: string[];
  source: 'cli' | 'fallback';
}

export interface GetAdapterModelsResponse {
  adapterId: AdapterId;
  models: AdapterModelOption[];
  source: AdapterModelOption['source'] | 'none';
  cached?: boolean;
  checkedAt: string;
  warning?: string;
  fallbackReason?: 'unsupported' | 'not_found' | 'failed';
}

// --- Global CLI & Agent Skill Installation ---

export const INSTALL_TARGETS = ['cli', 'skill', 'both'] as const;
export type InstallTarget = (typeof INSTALL_TARGETS)[number];

export type CliBinInstallState =
  | 'installed'
  | 'outdated'
  | 'not-installed'
  | 'conflict'
  | 'unavailable';

export type AgentSkillInstallState =
  | 'installed'
  | 'outdated'
  | 'not-installed'
  | 'conflict';

export type SkillInstallMode = 'symlink' | 'copy';
export type CliInstallMode = 'symlink' | 'wrapper';

export interface GlobalCliInstallStatus {
  status: CliBinInstallState;
  /** Expected global CLI path, e.g. ~/.local/bin/24h (or 24h.cmd on Windows). */
  target: string;
  /** Directory containing target, e.g. ~/.local/bin. */
  dir: string;
  /** Source binary or stable <dataDir>/bin/24h shim that target points to / invokes. */
  source: string;
  /** Stable <dataDir>/bin/24h (or 24h.cmd) shim path when routed through dataDir. */
  shimPath?: string;
  /** Underlying CLI entrypoint (dist/index.js). */
  entryPath: string;
  /** Whether `dir` is currently present in PATH. */
  onPath: boolean;
  /** Installation mechanism used for the target binary. */
  mode: CliInstallMode;
  /** Current symlink destination or existing file detail when installed/outdated/conflict. */
  existingTarget?: string;
  /** Human-readable conflict or unavailability reason. */
  conflictReason?: string;
}

export interface AgentSkillTargetStatus {
  /** Display label for the agent (e.g. "Claude Code", "Codex", "Gemini CLI"). */
  agent: string;
  /** Relative root under homeDir (e.g. ".claude/skills") or custom root path. */
  root: string;
  /** Full installation destination path (e.g. ~/.claude/skills/24hours). */
  target: string;
  /** Whether the agent's skill root directory (or parent dir) was detected on disk. */
  detected: boolean;
  status: AgentSkillInstallState;
  /** Mode currently installed on disk, or null if absent. */
  installedMode: SkillInstallMode | null;
  /** Default mode for installing/updating on this runtime ('copy' when packaged, 'symlink' in repo). */
  recommendedMode: SkillInstallMode;
  /** Existing symlink target when target is a symlink. */
  existingTarget?: string;
  /** Human-readable conflict reason when status === 'conflict'. */
  conflictReason?: string;
}

export interface CliInstallCommands {
  installCli: string;
  installSkill: string;
  addToPath?: string;
}

export interface CliInstallStatusResponse {
  platform: string;
  packaged: boolean;
  cli: GlobalCliInstallStatus;
  skillSource: string;
  skillSourceAvailable: boolean;
  defaultSkillMode: SkillInstallMode;
  skills: AgentSkillTargetStatus[];
  commands: CliInstallCommands;
}

export interface InstallCliAndSkillsRequest {
  target: InstallTarget;
  force?: boolean;
  /** Optional explicit allowlist of conflict target paths confirmed for overwrite. */
  forcePaths?: string[];
  copy?: boolean;
  skillTargets?: string[];
  binDir?: string;
}

export interface CliInstallActionResult {
  target: string;
  source: string;
  dir: string;
  onPath: boolean;
  mode: CliInstallMode;
  status: 'linked' | 'written' | 'up-to-date' | 'would-link' | 'would-write';
}

export interface SkillInstallActionEntry {
  target: string;
  mode: SkillInstallMode;
  status: 'linked' | 'copied' | 'up-to-date' | 'would-link' | 'would-copy';
}

export interface SkillInstallActionResult {
  source: string;
  entries: SkillInstallActionEntry[];
}

export interface InstallConflictDetail {
  kind: 'cli' | 'skill';
  target: string;
  reason: string;
  existingTarget?: string;
}

export interface InstallCliAndSkillsResponse {
  ok: boolean;
  cli?: CliInstallActionResult;
  skill?: SkillInstallActionResult;
  status: CliInstallStatusResponse;
}

// --- Workspaces ---

export interface InspectRepoRequest {
  repoPath: string;
}

export interface InspectRepoResponse {
  valid: boolean;
  exists: boolean;
  isGitRepo: boolean;
  repoRoot?: string;
  defaultBranch?: string;
  hasRepoConfig: boolean;
  repoConfigPath?: string;
  repoConfigRevision?: string;
  repoDefaults?: {
    panes?: Pick<PaneConfig, 'name' | 'role' | 'adapterId'>[];
    reviewMode?: ReviewMode;
    autoStartPanes?: boolean;
    maxReviewRounds?: number;
    draftWaitMs?: number;
    worktreeEnabled?: boolean;
  };
  repoConfigHasExecFields: boolean;
  repoConfigSummary?: RepoConfigTrustSummary | null;
  recommendedVerifyCommands?: string[];
  error?: string;
}

export interface RepoConfigReview {
  workspaceId: string;
  repoConfigRevision: string;
  hasRepoConfig: boolean;
  summary: RepoConfigTrustSummary | null;
  autoStartPanes: boolean;
  /** Only provided after a separate, explicit request for this revision. */
  source?: string;
}

export interface TrustRepoConfigRequest {
  trust: boolean;
  /** Bind the decision to the bytes that were reviewed. Optional for legacy callers. */
  repoConfigRevision?: string;
}

export interface CreateWorkspaceRequest {
  name: string;
  repoPath: string;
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
  projectGuidance?: string;
  inheritGlobalGuidance?: boolean;
  draftWaitMs?: number;
  stallTimeoutMs?: number;
  advisorWatchdogEnabled?: boolean;
  advisorWatchdogIntervalSeconds?: number;
  advisorWatchdogCooldownSeconds?: number;
  verifyCommands?: VerifyCommandConfig[];
  squadTemplateId?: string;
  panes?: Array<Omit<PaneConfig, 'id' | 'workspaceId'>>;
  autoStartPanes?: boolean;
  /** Explicitly trust executable fields from `.24hours/workspace.json` during creation. */
  trustRepoConfig?: boolean;
  repoConfigRevision?: string;
}

export interface UpdateWorkspaceRequest {
  name?: string;
  defaultBranch?: string;
  worktreeBaseDir?: string | null;
  worktreeEnabled?: boolean;
  worktreeLinkPaths?: string[];
  worktreeSetupCommand?: string | null;
  shortTmpDirEnabled?: boolean;
  blockGitPush?: boolean;
  maxReviewRounds?: number;
  reviewMode?: ReviewMode;
  mergeAuthority?: MergeAuthority;
  agentLanguage?: AgentLanguage;
  projectGuidance?: string | null;
  inheritGlobalGuidance?: boolean;
  draftWaitMs?: number;
  stallTimeoutMs?: number;
  advisorWatchdogEnabled?: boolean;
  advisorWatchdogIntervalSeconds?: number;
  advisorWatchdogCooldownSeconds?: number;
  verifyCommands?: VerifyCommandConfig[];
  autoStartPanes?: boolean;
}

export interface WorkspaceTaskSummary {
  id: string;
  seq?: number;
  title: string;
}

export interface TaskHistoryEntry extends WorkspaceTaskSummary {
  status: TaskStatus;
  branchName?: string;
  external: boolean;
  archived: boolean;
}

export interface WorkspaceRuntimeSummary {
  runningPaneCount: number;
  unackedAlertCount?: number;
  /** Inclusive upper bound for a bulk acknowledgement before the alert page loads. */
  latestUnackedAlertId?: string;
  openTaskCount: number;
  enabledPatrolCount: number;
  readyTaskCount?: number;
  panes?: PaneRuntimeState[];
  tasks?: WorkspaceTaskSummary[];
}

export interface ListWorkspacesResponse {
  workspaces: WorkspaceConfig[];
  summaries?: Record<string, WorkspaceRuntimeSummary>;
}

export interface WorkspaceResponse {
  workspace: WorkspaceConfig;
}

export type GitChangeFileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted';

export type GitChangePreviewTruncatedReason = 'line_limit' | 'size_limit';

export interface WorkspaceGitChangeFile {
  path: string;
  oldPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  status: GitChangeFileStatus;
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  isBinary: boolean;
  hunks?: DiffHunk[];
  previewTruncated?: boolean;
  previewTruncatedReason?: GitChangePreviewTruncatedReason;
  previewLines?: number;
  totalLines?: number;
  previewByteLimit?: number;
  fileSizeBytes?: number;
}

/**
 * Omit both to read the workspace. A single ID selects a pane directory
 * or a registered task checkout. The client never supplies a filesystem root.
 */
export interface WorkspaceReadScope {
  paneId?: string;
  taskId?: string;
}

export interface WorkspaceGitChangesResponse extends WorkspaceReadScope {
  workspaceId: string;
  cwd: string;
  branch: string;
  headSha: string;
  clean: boolean;
  previewId?: string;
  patchFailed?: boolean;
  files: WorkspaceGitChangeFile[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  truncatedReason?: string;
  generatedAt: string;
}

export type WorkspaceGitCommitsScope = 'head' | 'default';
export type WorkspaceGitCommitDiffUnavailableReason = 'missing_objects' | 'shallow_boundary';

export interface WorkspaceGitCommitsQuery extends WorkspaceReadScope {
  limit?: number;
  skip?: number;
  scope?: WorkspaceGitCommitsScope;
}

export interface WorkspaceGitCommitSummary {
  sha: string;
  shortSha: string;
  subject: string;
  body: string;
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  parents: string[];
  isMerge: boolean;
  filesChanged?: number;
  additions?: number;
  deletions?: number;
}

export interface WorkspaceGitCommitsResponse extends WorkspaceReadScope {
  workspaceId: string;
  cwd: string;
  scope: WorkspaceGitCommitsScope;
  branch: string;
  headSha: string;
  commits: WorkspaceGitCommitSummary[];
  hasMore: boolean;
  nextSkip?: number;
  statsUnavailable?: boolean;
  generatedAt: string;
}

export interface WorkspaceGitCommitDetailQuery extends WorkspaceReadScope {
  file?: string;
  maxBytes?: number;
  maxLines?: number;
}

export interface WorkspaceGitCommitDetailResponse extends WorkspaceReadScope {
  workspaceId: string;
  cwd: string;
  commit: WorkspaceGitCommitSummary;
  files: WorkspaceGitChangeFile[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  truncatedReason?: string;
  diffUnavailable?: boolean;
  diffUnavailableReason?: WorkspaceGitCommitDiffUnavailableReason;
  generatedAt: string;
}

export interface WorkspaceFilesQuery extends WorkspaceReadScope {
  path?: string;
  maxEntries?: number;
}

export type WorkspaceFileEntry = {
  name: string;
  kind: 'directory' | 'file' | 'symlink';
  sizeBytes?: number;
  modifiedAt?: string;
  isSymlink?: boolean;
} & (
  | { path: string; nameBytes?: never }
  // A filename that cannot be queried has a lossless, hexadecimal identity for display.
  | { path?: never; nameBytes: string }
);

export interface WorkspaceFilesResponse extends WorkspaceReadScope {
  workspaceId: string;
  rootPath: string;
  path: string;
  entries: WorkspaceFileEntry[];
  truncated: boolean;
  generatedAt: string;
}

export interface WorkspaceFileContentQuery extends WorkspaceReadScope {
  path: string;
  maxBytes?: number;
  offsetBytes?: number;
}

export interface WorkspaceFileContentResponse extends WorkspaceReadScope {
  workspaceId: string;
  rootPath: string;
  path: string;
  name: string;
  sizeBytes: number;
  modifiedAt: string;
  isBinary: boolean;
  content: string | null;
  truncated: boolean;
  offsetBytes?: number;
  nextOffsetBytes?: number;
  lineCount?: number;
  generatedAt: string;
}

export interface WorkspaceFileSearchQuery extends WorkspaceReadScope {
  q: string;
  path?: string;
  limit?: number;
}

export interface WorkspaceFileSearchMatch {
  path: string;
  name: string;
  dir: string;
}

export type WorkspaceFileSearchSource = 'git' | 'walk';

export interface WorkspaceFileSearchResponse extends WorkspaceReadScope {
  workspaceId: string;
  rootPath: string;
  query: string;
  matches: WorkspaceFileSearchMatch[];
  truncated: boolean;
  source: WorkspaceFileSearchSource;
  generatedAt: string;
}

export interface WorkspaceSnapshotResponse {
  workspace: WorkspaceConfig;
  panes: PaneRuntimeState[];
  tasks: Task[];
  /** Newest first. Navigation and archive paging share this list without loading task bodies. */
  taskHistory?: TaskHistoryEntry[];
  handoffs: HandoffEvent[];
  handoffTotal?: number;
  /** Compact unresolved receipts outside the history page, for active snapshots. */
  outstandingDeliveries?: WorkspaceRecoveryResponse['deliveries'];
  patrols: PatrolConfig[];
  recentPatrolRuns: PatrolRun[];
  patrolStats24h?: PatrolStats24h;
  alerts: Alert[];
  unackedAlertCount?: number;
}

export interface DeleteResponse {
  deleted: boolean;
}

export interface CollaborationPreferencesResponse {
  preferences: CollaborationPreferences;
}

export interface UpdateCollaborationPreferencesRequest {
  collaborationGuidance: string;
}

export interface ResolveCommandsRequest {
  commands: string[];
}

export interface ResolvedCommandResult {
  command: string;
  resolvedPath: string | null;
}

export interface ResolveCommandsResponse {
  results: ResolvedCommandResult[];
}

// --- Panes ---

export interface CreatePaneRequest {
  name: string;
  role: PaneRole;
  adapterId: AdapterId;
  command?: string;
  args?: string[];
  model?: string;
  cwd?: string;
  env?: Record<string, string>;
  systemPrompt?: string;
  promptMode?: PanePromptMode;
  tab?: string;
  permissionScope?: PanePermissionScope;
  autoApprove?: boolean;
  autoRestart?: boolean;
  persistent?: boolean;
  order?: number;
  startImmediately?: boolean;
}

export interface UpdatePaneRequest {
  name?: string;
  role?: PaneRole;
  adapterId?: AdapterId;
  command?: string | null;
  args?: string[] | null;
  model?: string | null;
  cwd?: string | null;
  env?: Record<string, string> | null;
  systemPrompt?: string | null;
  promptMode?: PanePromptMode;
  tab?: string | null;
  permissionScope?: PanePermissionScope;
  autoApprove?: boolean;
  autoRestart?: boolean;
  persistent?: boolean;
  order?: number;
}

export interface ListPanesResponse {
  panes: PaneRuntimeState[];
}

export interface CreatePaneResponse {
  pane: PaneConfig;
  runtime: PaneRuntimeState;
}

export interface PaneRuntimeResponse {
  runtime: PaneRuntimeState;
}

export interface SendPaneMessageRequest {
  /** Reject stale UI choices if the pane has since changed roles or clients. */
  expectedRecipient?: Pick<PaneConfig, 'role' | 'adapterId'>;
  text: string;
  /** Append newline / CR submit after text (default true). */
  submit?: boolean;
  /** Defer automated send while human typing shield is active (default true). */
  respectDraftShield?: boolean;
  /** Allow automated delivery even when target pane is in `waiting_input` or `blocked` status (default false). */
  allowWhenBlocked?: boolean;
  /** Wait until target pane reports idle/done before injecting (default false). */
  waitForIdle?: boolean;
  /** Queue message if target pane is stopped instead of failing immediately. */
  queueIfStopped?: boolean;
  /** Explicit delivery policy when target pane is stopped. */
  deliveryMode?: PaneDeliveryMode;
  fromPaneId?: string;
  kind?: HandoffKind;
  taskId?: string;
  attachments?: TaskAttachment[];
}

export interface QueuedHandoff extends Pick<HandoffEvent, 'id' | 'createdAt' | 'kind' | 'taskId' | 'fromRole'> {
  deliveryStatus: 'queued' | 'waiting_draft_shield' | 'waiting_idle';
  preview: string;
  previewTruncated?: boolean;
  canWithdraw: boolean;
}

export interface PaneQueueResponse {
  workspaceId: string;
  paneId: string;
  items: QueuedHandoff[];
}

export interface SendPaneMessageResponse {
  handoff: HandoffEvent;
}

export const PANE_BUFFER_READ_MODES = ['unwrapped', 'recent', 'visible', 'raw'] as const;
export type PaneBufferReadMode = (typeof PANE_BUFFER_READ_MODES)[number];

export function isPaneBufferReadMode(value: unknown): value is PaneBufferReadMode {
  return (
    typeof value === 'string' &&
    (PANE_BUFFER_READ_MODES as readonly string[]).includes(value)
  );
}

export interface PaneBufferResponse {
  paneId: string;
  /** Effective buffer read mode (`unwrapped`, `recent`, `visible`, or `raw`). */
  mode?: PaneBufferReadMode;
  /** Terminal output lines (mirror-rendered clean lines by default; raw ANSI lines when `raw=1` or `mode=raw`). */
  lines: string[];
  /** Explicit ANSI-stripped lines view. */
  cleanLines?: string[];
  /** Raw ANSI-preserving terminal output (included when requested via `raw=1` / `ansi=1` / `mode=raw`). */
  raw?: string;
}

export interface ReportPaneStatusRequest {
  status: PaneStatus;
  source?: StatusSignalSource;
  detail?: string;
}

// --- Tasks & Handoffs ---

export interface CreateTaskRequest {
  title: string;
  description?: string;
  conclusion?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  source?: TaskSource;
  sourceRef?: string;
  labels?: string[];
  attachments?: TaskAttachment[];
  assignedPaneId?: string;
  branchName?: string;
  maxReviewRounds?: number;
  requireReview?: boolean;
  requireVerification?: boolean;
  fingerprint?: string;
  clientRequestId?: string;
  metadata?: Record<string, unknown>;
}

export interface ScheduleExternalPrReviewRequest {
  url: string;
  headSha?: string;
  observedAt?: string;
  title?: string;
  author?: string;
  draft?: boolean;
}

export interface ScheduleExternalPrReviewResponse {
  task: Task;
  action: 'created' | 'existing' | 'reopened';
  handoff?: HandoffEvent;
}

export interface SyncExternalPrStatusResponse extends TaskResponse {
  state: 'OPEN' | ExternalPrRemoteCompletion['state'];
}

export type ExternalPrActionRequest =
  | { action: 'request_changes'; confirmHumanApproval: true; headSha: string; comment: string }
  | { action: 'merge'; confirmHumanApproval: true; headSha: string; strategy: ExternalPrMergeStrategy }
  | { action: 'mark_done' };

export interface UpdateTaskRequest {
  title?: string;
  description?: string;
  conclusion?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  labels?: string[];
  attachments?: TaskAttachment[];
  archived?: boolean;
  assignedPaneId?: string | null;
  branchName?: string | null;
  worktreePath?: string | null;
  maxReviewRounds?: number;
  requireReview?: boolean;
  requireVerification?: boolean;
  metadata?: Record<string, unknown> | null;
}

export interface ListTasksResponse {
  tasks: Task[];
  total?: number;
  truncated?: boolean;
}

export interface TaskCreationResponse {
  task: Task;
  /** Recovered by its request ID, including after an interrupted response. */
  recovered?: boolean;
}

export interface TaskResponse {
  task: Task;
}

export interface UploadAttachmentResponse {
  attachment: TaskAttachment;
}

export interface TaskDetailResponse {
  task: Task;
  mergeReceipt?: LocalMergeReceipt;
  events: TaskEvent[];
  handoffs: HandoffEvent[];
  hasEarlierHandoffs?: boolean;
  pendingMerge?: PendingMerge;
  /** Outstanding receipts may predate the task's activity window. */
  outstandingDeliveries?: WorkspaceRecoveryResponse['deliveries'];
}

export interface TransferTaskRequest {
  targetWorkspaceId: string;
  dispatchToAdvisor?: boolean;
}

export interface TransferTaskResponse {
  task: Task;
  deletedSourceTaskId: string;
  handoff?: HandoffEvent;
}

export interface CreateHandoffRequest {
  /** Only the initial assignment following this specific task creation. */
  creationRequestId?: string;
  /** Reject stale UI choices if the pane has since changed roles or clients. */
  expectedRecipient?: Pick<PaneConfig, 'role' | 'adapterId'>;
  fromPaneId?: string;
  toPaneId: string;
  kind: HandoffKind;
  message: string;
  attachments?: TaskAttachment[];
  respectDraftShield?: boolean;
  /** Allow automated handoff delivery even when target pane is in `waiting_input` or `blocked` status (default false). */
  allowWhenBlocked?: boolean;
  waitForIdle?: boolean;
  /** Queue handoff if target pane is stopped instead of failing immediately. */
  queueIfStopped?: boolean;
  /** Explicit delivery policy when target pane is stopped. */
  deliveryMode?: PaneDeliveryMode;
}

export interface CreateHandoffResponse {
  handoff: HandoffEvent;
  task: Task;
  escalated: boolean;
}

export interface ListHandoffsResponse {
  handoffs: HandoffEvent[];
  total?: number;
  hasMore?: boolean;
}

export interface VerifyTaskResponse {
  result: VerifyRunResult;
  task: Task;
}

export interface RecordReviewRequest {
  /** A single save action, shared by all retries for this task. */
  clientRequestId?: string;
  expectedReviewer?: Pick<PaneConfig, 'role' | 'adapterId'>;
  /** null means this reviewer had no verdict when editing began. */
  expectedVerdictRevision?: string | null;
  /** Prevent a pending return to Dev from targeting a previous task owner. */
  expectedAssigneeId?: string | null;
  expectedRecipient?: Pick<PaneConfig, 'role' | 'adapterId'>;
  /** Delivery policy for an explicitly selected follow-up pane. */
  waitForIdle?: boolean;
  queueIfStopped?: boolean;
  reviewerPaneId: string;
  decision: 'approved' | 'changes_requested' | 'escalated';
  summary: string;
  headSha?: string;
  requireCurrentHead?: boolean;
  /** Optional follow-up message routed automatically back to dev or advisor. */
  notifyPaneId?: string;
}

export interface RecordReviewResponse {
  clientRequestId?: string;
  /** Returned from an existing receipt without recording another vote. */
  recovered?: boolean;
  /** The verdict committed, but the notification step did not finish. */
  notificationUnconfirmed?: boolean;
  verdict: ReviewVerdict;
  task: Task;
  escalated: boolean;
  handoff?: HandoffEvent;
  /** All reviewer verdicts collected for the current round / HEAD SHA. */
  roundVerdicts?: ReviewVerdict[];
  /** True when multi-reviewer consensus criteria are satisfied for the current SHA. */
  consensusReached?: boolean;
  /** Reviewer pane IDs that have not yet submitted a verdict for the current round / SHA. */
  pendingReviewerPaneIds?: string[];
}

export interface RecordDecisionRequest {
  scope: TaskReviewScope;
  verification: TaskVerificationDecision;
  rationale: string;
  /** Optional current candidate SHA; when supplied it must match the actual full HEAD. */
  headSha?: string;
  adjudication?: string;
  reusedEvidence?: string[];
  callerPaneId?: string;
}

export interface RecordDecisionResponse {
  decision: TaskReviewDecision;
  task: Task;
}

export interface MergePreviewResponse {
  preview: MergePreview;
}

export type MergeTaskRequest = MergeRequest;

export interface MergeTaskResponse {
  result: MergeResult;
  task: Task;
  recovered?: boolean;
}

export interface PrPreviewResponse {
  preview: PrPreview;
}

export type ExportTaskPrRequest = ExportPrRequest;

export interface ExportPrResponse {
  result: ExportPrResult;
  task: Task;
}

// --- Patrols ---

export interface CreatePatrolRequest {
  name: string;
  enabled?: boolean;
  kind: PatrolKind;
  diffMode?: PatrolDiffMode;
  intervalSeconds: number;
  command?: string;
  url?: string;
  targetPaneId?: string;
  createTaskOnTrigger?: boolean;
  wakePaneOnTrigger?: boolean;
  promptTemplate?: string;
  dedupWindowSeconds?: number;
  timeoutMs?: number;
}

export interface UpdatePatrolRequest {
  name?: string;
  enabled?: boolean;
  diffMode?: PatrolDiffMode;
  intervalSeconds?: number;
  command?: string | null;
  url?: string | null;
  targetPaneId?: string | null;
  createTaskOnTrigger?: boolean;
  wakePaneOnTrigger?: boolean;
  promptTemplate?: string | null;
  dedupWindowSeconds?: number;
  timeoutMs?: number | null;
}

export interface ListPatrolsResponse {
  patrols: PatrolConfig[];
  recentRuns: PatrolRun[];
  patrolStats24h?: PatrolStats24h;
}

export interface PatrolResponse {
  patrol: PatrolConfig;
  repoConfigSynced?: boolean;
}

export interface RunPatrolRequest {
  dryRun?: boolean;
}

export interface PatrolDryRunResponse {
  preview: PatrolDryRunResult;
}

export interface DeletePatrolResponse extends DeleteResponse {
  patrolStats24h?: PatrolStats24h;
  repoConfigSynced?: boolean;
}

export interface PatrolRunResponse {
  run: PatrolRun;
  patrolStats24h?: PatrolStats24h;
}

// --- Alerts ---

export type WorkspaceAttentionItem =
  | { kind: 'blocked' | 'waiting_input'; paneId: string; name: string }
  | { kind: 'plan'; externalId: string; title: string; status: 'ready' | 'blocked'; blockers: string[]; nextStepId?: string }
  | (Pick<Task, 'title' | 'seq' | 'updatedAt'> & { taskId: string } & (
      | { kind: 'merge_recovery' | 'merge_ready' | 'escalated' }
      | (Pick<OrderReceipt, 'externalId' | 'status' | 'next' | 'blockers'> & {
          kind: 'order';
          waitingFor?: Pick<NonNullable<OrderReceipt['waitingFor']>, 'name' | 'reason'>;
        })
      | { kind: 'requirement'; reason: 'open' | 'outdated' | 'unchecked' }
      | { kind: 'delivery'; status: HandoffEvent['deliveryStatus']; recipient: string; withdrawn?: boolean }
    ));

/** On-demand, daemon-wide summary. No task bodies, terminal logs or raw delivery errors. */
export interface WorkspacesAttentionResponse {
  workspaces: { id: string; name: string; items: WorkspaceAttentionItem[] }[];
}

export interface PendingMerge {
  taskId: string;
  target: string;
  updatedAt: string;
  applied: boolean;
}

export interface CheckHandoffRequest {
  taskId: string;
  expectedVersion: number;
  checked: boolean;
}

export interface WorkspaceRecoveryResponse {
  merges: PendingMerge[];
  deliveries: Pick<HandoffEvent, 'id' | 'taskId' | 'toPaneId' | 'kind' | 'deliveryStatus' | 'deliveryVersion' | 'deliveryCheckedAt' | 'writePending' | 'createdAt' | 'deliveryError'>[];
  quality?: {
    failed: number;
    unconfirmed: number;
    handoffs: number;
    events: number;
    scrollbackBytes: number;
    repeatedWakes: number;
  };
}

export interface ListAlertsResponse {
  alerts: Alert[];
  unackedAlertCount?: number;
  nextBeforeId?: string;
}

export interface AlertResponse {
  alert: Alert;
}

// --- Outbound Webhooks ---

export interface CreateWebhookRequest {
  name: string;
  url: string;
  template?: WebhookTemplate;
  enabled?: boolean;
  alertKinds?: AlertKind[];
  workspaceId?: string | null;
  chatId?: string | null;
  allowPrivateHost?: boolean;
  secret?: string | null;
}

export interface UpdateWebhookRequest {
  name?: string;
  url?: string;
  template?: WebhookTemplate;
  enabled?: boolean;
  alertKinds?: AlertKind[];
  workspaceId?: string | null;
  chatId?: string | null;
  allowPrivateHost?: boolean;
  secret?: string | null;
}

export interface ListWebhooksResponse {
  webhooks: WebhookTarget[];
}

export interface WebhookResponse {
  webhook: WebhookTarget;
}

export interface TestWebhookResponse {
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  error?: string;
  webhook?: WebhookTarget;
}

// --- Autonomous Delivery Morning Digest ---

export interface DigestMergedTaskItem {
  id: string;
  seq?: number;
  title: string;
  mergedSha?: string;
  mergedAt: string;
  source?: 'local' | 'external_pr';
  conclusion?: string | null;
}

export interface DigestReadyTaskItem {
  id: string;
  seq?: number;
  title: string;
  branchName?: string;
  reviewedSha?: string;
  verifiedSha?: string;
  reviewRound: number;
  conclusion?: string | null;
  updatedAt: string;
}

export interface DigestAlertItem {
  id: string;
  kind: AlertKind;
  severity: AlertSeverity;
  title: string;
  message: string;
  taskId?: string;
  patrolId?: string;
  createdAt: string;
}

export interface DigestReviewSummary {
  /** Total `changes_requested` review verdicts recorded inside the time window. */
  changesRequestedCount: number;
  /** Distinct `(taskId, round)` rework rounds triggered by `changes_requested` inside the window. */
  reworkRounds: number;
  /** Total `approved` review verdicts recorded inside the time window. */
  approvedCount: number;
  /** Total `escalated` review verdicts recorded inside the time window. */
  escalatedCount: number;
  /** Distinct tasks with at least one `changes_requested` verdict inside the window. */
  affectedTaskCount: number;
  /** Handoffs of kind `review_feedback` recorded inside the window. */
  reviewFeedbackHandoffCount: number;
}

export interface DigestPatrolSummary {
  totalRuns: number;
  quietRuns: number;
  /** Subset of quiet runs whose SHA-256 hash matched a prior check (0-token deduped). */
  dedupedRuns: number;
  skippedRuns: number;
  /** Total 0-token non-waking ticks (`quietRuns + skippedRuns`). */
  zeroTokenSkippedRuns: number;
  triggeredRuns: number;
  errorRuns: number;
  /** Actual agent wake handoffs emitted by patrol runs inside the window. */
  wakeCount: number;
  wakeAttempts?: number;
  quietRatePct: number | null;
}

export interface WorkspaceDigest {
  workspaceId: string;
  workspaceName: string;
  sinceHours: number;
  windowStart: string;
  windowEnd: string;
  generatedAt: string;
  mergedTasks: DigestMergedTaskItem[];
  mergedCount: number;
  externalMergedCount?: number;
  readyTasks: DigestReadyTaskItem[];
  readyCount: number;
  reviews: DigestReviewSummary;
  patrols: DigestPatrolSummary;
  unacknowledgedAlerts: DigestAlertItem[];
  unacknowledgedAlertCount: number;
  enabledWebhookCount: number;
  markdown: string;
}

export interface WorkspaceDigestResponse {
  digest: WorkspaceDigest;
}

export interface SendWorkspaceDigestRequest {
  sinceHours?: number;
  webhookIds?: string[];
}

export interface DigestWebhookDeliveryResult {
  webhookId: string;
  webhookName: string;
  template: WebhookTemplate;
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  error?: string;
}

export interface SendWorkspaceDigestResponse {
  ok: boolean;
  attempted: number;
  succeeded: number;
  failed: number;
  deliveries: DigestWebhookDeliveryResult[];
  digest: WorkspaceDigest;
}

// --- Scoped CLI Hook Events ---

export interface HookEventPayload {
  workspaceId: string;
  paneId: string;
  hookToken?: string;
  adapterId?: AdapterId;
  event:
    | 'SessionStart'
    | 'UserPromptSubmit'
    | 'PreToolUse'
    | 'PostToolUse'
    | 'PermissionRequest'
    | 'Stop'
    | 'Interrupt'
    | 'Error'
    | (string & {});
  detail?: string;
  ts?: string;
}

export interface HookEventResponse {
  ok: boolean;
  status?: PaneStatus;
}
