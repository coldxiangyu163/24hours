import type { StatementSync } from 'node:sqlite';
import type {
  Alert,
  AlertKind,
  AlertSeverity,
  CreatePatrolRequest,
  HandoffDeliveryStatus,
  HandoffKind,
  PaneConfig,
  PaneRole,
  PatrolConfig,
  ReviewVerdict,
  Task,
  TaskAttachment,
  TaskPriority,
  TaskStatus,
  UpdateTaskRequest,
  VerifyRunResult,
  WorkspaceConfig,
} from '@24hours/shared';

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

export const ADVISOR_WATCHDOG_ESCALATION_ALERT_FINGERPRINT_PREFIX = 'advisor_watchdog_stalled:';

export function getAdvisorWatchdogEscalationAlertFingerprint(workspaceId: string): string {
  return `${ADVISOR_WATCHDOG_ESCALATION_ALERT_FINGERPRINT_PREFIX}${workspaceId}`;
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
  readyForMerge: boolean;
}

export interface StoreContext {
  stmt: (sql: string) => StatementSync;
  runInTransaction: <T>(fn: () => T, shouldCommit?: (result: T) => boolean) => T;
  writeWorkspaceChild: <T extends PaneConfig | PatrolConfig | boolean>(
    workspaceId: string,
    write: () => T,
  ) => T;
  panesWithPermissionAlerts: Set<string>;
  prunePanePermissionTrackingIfClear: (workspaceId: string, paneId: string) => void;
  syncRepoWorkspaceConfig: (workspace: WorkspaceConfig, force?: boolean) => boolean;
  getWorkspace: (id: string) => WorkspaceConfig | undefined;
  listPanes: (workspaceId: string) => PaneConfig[];
  listPatrols: (workspaceId: string) => PatrolConfig[];
  insertPatrolRow: (workspaceId: string, req: CreatePatrolRequest) => PatrolConfig;
  resolveTask: (workspaceId: string, taskRef: string) => Task | undefined;
  acknowledgeAlertsByTask: (
    workspaceId: string,
    taskId: string,
    kinds?: readonly AlertKind[],
  ) => Alert[];
}
