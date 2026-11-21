import type {
  AdapterId,
  Alert,
  CliAdapterPreset,
  DaemonHealth,
  HandoffEvent,
  HandoffKind,
  MergePreview,
  MergeRequest,
  MergeResult,
  PaneConfig,
  PanePermissionScope,
  PaneRole,
  PaneRuntimeState,
  PaneStatus,
  PatrolConfig,
  PatrolKind,
  PatrolRun,
  ReviewVerdict,
  SquadTemplate,
  StatusSignalSource,
  Task,
  TaskEvent,
  TaskPriority,
  TaskSource,
  TaskStatus,
  VerifyCommandConfig,
  VerifyRunResult,
  WorkspaceConfig,
} from './domain.js';

/**
 * Canonical REST & WebSocket route constants shared by daemon, CLI, and renderer.
 */
export const API_ROUTES = {
  HEALTH: '/api/health',
  ADAPTERS: '/api/adapters',
  WORKSPACES: '/api/workspaces',
  HOOK_EVENT: '/api/hooks/event',
  WS: '/ws',
  workspace: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}`,
  panes: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/panes`,
  pane: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}`,
  paneStart: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/start`,
  paneStop: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/stop`,
  paneRestart: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/restart`,
  paneSend: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/send`,
  paneBuffer: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/buffer`,
  paneInterrupt: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/interrupt`,
  paneStatus: (workspaceId: string, paneId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/panes/${encodeURIComponent(paneId)}/status`,
  tasks: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks`,
  task: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}`,
  taskHandoff: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/handoff`,
  taskVerify: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/verify`,
  taskReview: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/review`,
  taskMergePreview: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/merge-preview`,
  taskMerge: (workspaceId: string, taskId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/tasks/${encodeURIComponent(taskId)}/merge`,
  handoffs: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/handoffs`,
  patrols: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/patrols`,
  patrol: (workspaceId: string, patrolId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/patrols/${encodeURIComponent(patrolId)}`,
  patrolRun: (workspaceId: string, patrolId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/patrols/${encodeURIComponent(patrolId)}/run`,
  alerts: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/alerts`,
  alertAck: (workspaceId: string, alertId: string) =>
    `/api/workspaces/${encodeURIComponent(workspaceId)}/alerts/${encodeURIComponent(alertId)}/ack`,
} as const;

export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

// --- Health & Catalog ---

export type GetHealthResponse = DaemonHealth;

export interface GetAdaptersResponse {
  adapters: CliAdapterPreset[];
  templates: SquadTemplate[];
}

// --- Workspaces ---

export interface CreateWorkspaceRequest {
  name: string;
  repoPath: string;
  defaultBranch?: string;
  worktreeBaseDir?: string;
  worktreeEnabled?: boolean;
  maxReviewRounds?: number;
  draftWaitMs?: number;
  stallTimeoutMs?: number;
  verifyCommands?: VerifyCommandConfig[];
  squadTemplateId?: string;
  panes?: Array<Omit<PaneConfig, 'id' | 'workspaceId'>>;
  autoStartPanes?: boolean;
}

export interface UpdateWorkspaceRequest {
  name?: string;
  defaultBranch?: string;
  worktreeBaseDir?: string;
  worktreeEnabled?: boolean;
  maxReviewRounds?: number;
  draftWaitMs?: number;
  stallTimeoutMs?: number;
  verifyCommands?: VerifyCommandConfig[];
  autoStartPanes?: boolean;
}

export interface ListWorkspacesResponse {
  workspaces: WorkspaceConfig[];
}

export interface WorkspaceResponse {
  workspace: WorkspaceConfig;
}

export interface WorkspaceSnapshotResponse {
  workspace: WorkspaceConfig;
  panes: PaneRuntimeState[];
  tasks: Task[];
  handoffs: HandoffEvent[];
  patrols: PatrolConfig[];
  recentPatrolRuns: PatrolRun[];
  alerts: Alert[];
}

export interface DeleteResponse {
  deleted: boolean;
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
  permissionScope?: PanePermissionScope;
  autoRestart?: boolean;
  persistent?: boolean;
  order?: number;
  startImmediately?: boolean;
}

export interface UpdatePaneRequest {
  name?: string;
  adapterId?: AdapterId;
  command?: string;
  args?: string[];
  model?: string;
  cwd?: string;
  env?: Record<string, string>;
  systemPrompt?: string;
  permissionScope?: PanePermissionScope;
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
  text: string;
  /** Append newline / CR submit after text (default true). */
  submit?: boolean;
  /** Defer automated send while human typing shield is active (default true). */
  respectDraftShield?: boolean;
  /** Wait until target pane reports idle/done before injecting (default false). */
  waitForIdle?: boolean;
  fromPaneId?: string;
  kind?: HandoffKind;
  taskId?: string;
}

export interface SendPaneMessageResponse {
  handoff: HandoffEvent;
}

export interface PaneBufferResponse {
  paneId: string;
  lines: string[];
  raw: string;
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
  status?: TaskStatus;
  priority?: TaskPriority;
  source?: TaskSource;
  sourceRef?: string;
  labels?: string[];
  assignedPaneId?: string;
  branchName?: string;
  maxReviewRounds?: number;
  fingerprint?: string;
  metadata?: Record<string, unknown>;
}

export interface UpdateTaskRequest {
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  labels?: string[];
  archived?: boolean;
  assignedPaneId?: string | null;
  branchName?: string | null;
  worktreePath?: string | null;
  maxReviewRounds?: number;
  metadata?: Record<string, unknown>;
}

export interface ListTasksResponse {
  tasks: Task[];
}

export interface TaskResponse {
  task: Task;
}

export interface TaskDetailResponse {
  task: Task;
  events: TaskEvent[];
  handoffs: HandoffEvent[];
}

export interface CreateHandoffRequest {
  fromPaneId?: string;
  toPaneId: string;
  kind: HandoffKind;
  message: string;
  respectDraftShield?: boolean;
  waitForIdle?: boolean;
}

export interface CreateHandoffResponse {
  handoff: HandoffEvent;
  task: Task;
  escalated: boolean;
}

export interface ListHandoffsResponse {
  handoffs: HandoffEvent[];
}

export interface VerifyTaskResponse {
  result: VerifyRunResult;
  task: Task;
}

export interface RecordReviewRequest {
  reviewerPaneId: string;
  decision: 'approved' | 'changes_requested' | 'escalated';
  summary: string;
  headSha?: string;
  /** Optional follow-up message routed automatically back to dev or advisor. */
  notifyPaneId?: string;
}

export interface RecordReviewResponse {
  verdict: ReviewVerdict;
  task: Task;
  escalated: boolean;
  handoff?: HandoffEvent;
}

export interface MergePreviewResponse {
  preview: MergePreview;
}

export type MergeTaskRequest = MergeRequest;

export interface MergeTaskResponse {
  result: MergeResult;
  task: Task;
}

// --- Patrols ---

export interface CreatePatrolRequest {
  name: string;
  enabled?: boolean;
  kind: PatrolKind;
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
  intervalSeconds?: number;
  command?: string;
  url?: string;
  targetPaneId?: string | null;
  createTaskOnTrigger?: boolean;
  wakePaneOnTrigger?: boolean;
  promptTemplate?: string;
  dedupWindowSeconds?: number;
  timeoutMs?: number;
}

export interface ListPatrolsResponse {
  patrols: PatrolConfig[];
  recentRuns: PatrolRun[];
}

export interface PatrolResponse {
  patrol: PatrolConfig;
}

export interface PatrolRunResponse {
  run: PatrolRun;
}

// --- Alerts ---

export interface ListAlertsResponse {
  alerts: Alert[];
}

export interface AlertResponse {
  alert: Alert;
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
