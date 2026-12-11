import {
  DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
  DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  DEFAULT_ADVISOR_WATCHDOG_MAX_INEFFECTIVE_WAKES,
  DEFAULT_ADVISOR_WATCHDOG_SILENCE_MS,
  DEFAULT_DRAFT_WAIT_MS,
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_MERGE_AUTHORITY,
  MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  isDraftShieldActive,
  isExternalPrTask,
  shouldEscalateReview,
  type Alert,
  type AlertKind,
  type HandoffEvent,
  type MergeAuthority,
  type PaneRuntimeState,
  type Task,
  type TaskPriority,
  type TaskStatus,
  type WorkspaceConfig,
} from '@24hours/shared';
import type { Orchestrator } from './orchestrator.js';
import type { PtyManager } from './ptyManager.js';
import {
  ADVISOR_WATCHDOG_ESCALATION_ALERT_FINGERPRINT_PREFIX,
  getAdvisorWatchdogEscalationAlertFingerprint,
  type DaemonStore,
} from './store.js';

export const ADVISOR_WATCHDOG_MESSAGE_PREFIX = '[Advisor Watchdog]';

export const ADVISOR_WATCHDOG_BLOCKING_ALERT_KINDS: readonly AlertKind[] = [
  'human_input_needed',
  'review_escalated',
];

const MAX_TASKS_IN_WAKE_SUMMARY = 12;

const TASK_STATUS_SORT_ORDER: Readonly<Record<TaskStatus, number>> = {
  review: 0,
  active: 1,
  ready: 2,
  inbox: 3,
  done: 4,
};

const TASK_PRIORITY_SORT_ORDER: Readonly<Record<TaskPriority, number>> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export type AdvisorWatchdogSkipReason =
  | 'stopped'
  | 'tick_in_progress'
  | 'workspace_not_found'
  | 'watchdog_disabled'
  | 'no_running_advisor'
  | 'advisor_working'
  | 'advisor_not_idle'
  | 'advisor_delivery_pending'
  | 'draft_shield_active'
  | 'advisor_not_silent_long_enough'
  | 'cooldown_active'
  | 'no_actionable_tasks'
  | 'team_working'
  | 'human_blocked_alert'
  | 'ineffective_wake_cap_reached'
  | 'delivery_deferred'
  | 'delivery_failed';

export type AdvisorWatchdogTickResult =
  | {
      outcome: 'woke';
      workspaceId: string;
      advisorPaneId: string;
      primaryTaskId: string;
      actionableTaskIds: string[];
      handoff: HandoffEvent;
    }
  | {
      outcome: 'skipped';
      workspaceId: string;
      reason: AdvisorWatchdogSkipReason;
      advisorPaneId?: string;
      blockingPaneIds?: string[];
      handoff?: HandoffEvent;
      alert?: Alert;
      error?: string;
    };

export interface AdvisorWatchdogOptions {
  store: DaemonStore;
  ptyManager: PtyManager;
  orchestrator: Orchestrator;
  /** Enable automatic background setInterval timers (default `true`). Explicit `tickWorkspace()` still works when `false`. */
  schedulerEnabled?: boolean;
  /** Injectable wall-clock timestamp provider (ms since epoch) for deterministic tests. */
  now?: () => number;
  /** Minimum continuous silence required for the Advisor pane before waking (default `60_000`ms). */
  silenceThresholdMs?: number;
  /** Max consecutive ineffective `patrol_wake` deliveries for the same stalled state before raising a deduplicated `human_input_needed` alert (default `3`). */
  maxIneffectiveWakes?: number;
  /** Optional callback invoked when the watchdog creates an escalation alert. */
  onAlertCreated?: (workspaceId: string, alert: Alert) => void;
  /** Optional callback invoked when Guard 6 auto-acknowledges stale blocking alerts or updates an escalation alert. */
  onAlertUpdated?: (workspaceId: string, alert: Alert) => void;
}

interface WorkspaceTimerEntry {
  intervalMs: number;
  timer: NodeJS.Timeout;
}

interface WatchdogProgressSnapshot {
  latestNonWatchdogHandoffId?: string;
  latestNonWatchdogHandoffCreatedAtMs?: number;
  latestNonWatchdogTaskEventId?: string;
  latestNonWatchdogTaskEventCreatedAtMs?: number;
  maxHumanInputMs?: number;
  maxNonAdvisorOutputMs?: number;
}

interface IneffectiveWakeState {
  blockingSignature: string;
  progressSnapshot: WatchdogProgressSnapshot;
  consecutiveCount: number;
  escalated: boolean;
}

function computeMaxTimestampMs(
  values: readonly (number | undefined)[],
): number | undefined {
  let max: number | undefined;
  for (const val of values) {
    if (val !== undefined && (max === undefined || val > max)) {
      max = val;
    }
  }
  return max;
}

function computeMaxHumanInputMs(paneStates: readonly PaneRuntimeState[]): number | undefined {
  return computeMaxTimestampMs(paneStates.map((pane) => parseTimestampMs(pane.lastHumanInputAt)));
}

function computeMaxNonAdvisorOutputMs(
  paneStates: readonly PaneRuntimeState[],
  advisorPaneId: string,
): number | undefined {
  return computeMaxTimestampMs(
    paneStates
      .filter((pane) => pane.paneId !== advisorPaneId && pane.role !== 'advisor')
      .map((pane) => parseTimestampMs(pane.lastOutputAt)),
  );
}

function computeBlockingSignature(
  actionableTasks: readonly Task[],
  paneStates: readonly PaneRuntimeState[],
  selectedAdvisor: PaneRuntimeState,
): string {
  const taskPart = actionableTasks.map((task) => [
    task.id,
    task.status,
    task.assignedPaneId ?? '',
    task.reviewRound,
    task.verifiedSha ?? '',
    task.reviewedSha ?? '',
    task.mergedSha ?? '',
    task.conclusion ?? '',
    task.updatedAt,
    task.metadata?.escalatedToAdvisor === true ? 1 : 0,
    task.metadata?.needsHumanReview === true ? 1 : 0,
  ]);
  const otherPanesPart = paneStates
    .filter((pane) => pane.paneId !== selectedAdvisor.paneId)
    .slice()
    .sort((a, b) => a.paneId.localeCompare(b.paneId))
    .map((pane) => [
      pane.paneId,
      pane.role,
      pane.status,
      pane.stalled ? 1 : 0,
      pane.activeTaskId ?? '',
      pane.restartCount,
      pane.startedAt ?? '',
    ]);
  const advisorPart = [
    selectedAdvisor.paneId,
    selectedAdvisor.restartCount,
    selectedAdvisor.startedAt ?? '',
  ];
  return JSON.stringify({ tasks: taskPart, panes: otherPanesPart, advisor: advisorPart });
}

function hasProgressSinceLastWake(
  prev: IneffectiveWakeState,
  blockingSignature: string,
  current: WatchdogProgressSnapshot,
): boolean {
  if (prev.blockingSignature !== blockingSignature) return true;
  if (prev.progressSnapshot.latestNonWatchdogHandoffId !== current.latestNonWatchdogHandoffId) {
    return true;
  }
  if (prev.progressSnapshot.latestNonWatchdogTaskEventId !== current.latestNonWatchdogTaskEventId) {
    return true;
  }
  if (
    current.maxHumanInputMs !== undefined &&
    (prev.progressSnapshot.maxHumanInputMs === undefined ||
      current.maxHumanInputMs > prev.progressSnapshot.maxHumanInputMs)
  ) {
    return true;
  }
  if (
    current.maxNonAdvisorOutputMs !== undefined &&
    (prev.progressSnapshot.maxNonAdvisorOutputMs === undefined ||
      current.maxNonAdvisorOutputMs > prev.progressSnapshot.maxNonAdvisorOutputMs)
  ) {
    return true;
  }
  return false;
}

function hasProgressAfterPersistedAlert(
  alert: Alert,
  unarchivedTasks: readonly Task[],
  current: WatchdogProgressSnapshot,
): boolean {
  const alertCreatedMs = parseTimestampMs(alert.createdAt);
  if (alertCreatedMs === undefined) return false;
  if (current.maxHumanInputMs !== undefined && current.maxHumanInputMs > alertCreatedMs) {
    return true;
  }
  if (
    current.latestNonWatchdogHandoffCreatedAtMs !== undefined &&
    current.latestNonWatchdogHandoffCreatedAtMs > alertCreatedMs
  ) {
    return true;
  }
  if (
    current.latestNonWatchdogTaskEventCreatedAtMs !== undefined &&
    current.latestNonWatchdogTaskEventCreatedAtMs > alertCreatedMs
  ) {
    return true;
  }
  for (const task of unarchivedTasks) {
    const updatedMs = parseTimestampMs(task.updatedAt);
    if (updatedMs !== undefined && updatedMs > alertCreatedMs) {
      return true;
    }
  }
  return false;
}

function parseTimestampMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isPaneDraftShielded(
  pane: PaneRuntimeState,
  draftWaitMs: number,
  nowMs: number,
): boolean {
  if (isDraftShieldActive(pane.lastHumanInputAt, draftWaitMs, nowMs)) {
    return true;
  }
  const protectedUntilMs = parseTimestampMs(pane.draftProtectedUntil);
  return protectedUntilMs !== undefined && protectedUntilMs > nowMs;
}

function getPaneLastActivityMs(
  pane: PaneRuntimeState,
  idleSinceMs?: number,
): number | undefined {
  const candidates = [
    parseTimestampMs(pane.lastOutputAt),
    parseTimestampMs(pane.lastHumanInputAt),
    parseTimestampMs(pane.startedAt),
    idleSinceMs !== undefined && Number.isFinite(idleSinceMs) ? idleSinceMs : undefined,
  ].filter((value): value is number => value !== undefined);
  if (candidates.length === 0) return undefined;
  return Math.max(...candidates);
}

export function isTaskActionableForAdvisor(
  task: Task,
  advisorPaneId: string,
  mergeAuthority: MergeAuthority = DEFAULT_MERGE_AUTHORITY,
): boolean {
  if (task.archived || isExternalPrTask(task)) return false;
  switch (task.status) {
    case 'active':
    case 'review':
      return true;
    case 'ready':
      return mergeAuthority !== 'human';
    case 'inbox':
      return task.assignedPaneId === advisorPaneId;
    case 'done':
    default:
      return false;
  }
}

function compareActionableTasks(a: Task, b: Task): number {
  const statusDiff = TASK_STATUS_SORT_ORDER[a.status] - TASK_STATUS_SORT_ORDER[b.status];
  if (statusDiff !== 0) return statusDiff;
  const priorityDiff = TASK_PRIORITY_SORT_ORDER[a.priority] - TASK_PRIORITY_SORT_ORDER[b.priority];
  if (priorityDiff !== 0) return priorityDiff;
  if (a.seq !== undefined && b.seq !== undefined && a.seq !== b.seq) {
    return a.seq - b.seq;
  }
  return a.createdAt.localeCompare(b.createdAt);
}

function formatTaskRef(task: Task): string {
  return task.seq !== undefined ? `#${task.seq}` : task.id;
}

export function buildWakeMessage(
  workspace: WorkspaceConfig,
  actionableTasks: readonly Task[],
  paneStates: readonly PaneRuntimeState[],
  idleInProgressPanes: readonly PaneRuntimeState[] = [],
): string {
  const paneNameById = new Map(paneStates.map((pane) => [pane.paneId, pane.name]));
  const shownTasks = actionableTasks.slice(0, MAX_TASKS_IN_WAKE_SUMMARY);
  const taskLines = shownTasks.map((task) => {
    const assignee = task.assignedPaneId
      ? ` [assigned: ${paneNameById.get(task.assignedPaneId) ?? task.assignedPaneId}]`
      : '';
    return `- ${formatTaskRef(task)} (${task.status}): ${task.title}${assignee}`;
  });
  if (actionableTasks.length > shownTasks.length) {
    taskLines.push(`- ... and ${actionableTasks.length - shownTasks.length} more actionable task(s)`);
  }

  const paneLines = paneStates.map((pane) => {
    const stalledSuffix = pane.stalled ? ' [stalled]' : '';
    return `- ${pane.name} (${pane.role}): ${pane.status}${stalledSuffix}`;
  });

  const idleRecoveryLine =
    idleInProgressPanes.length > 0
      ? `Note: pane(s) [${idleInProgressPanes.map((pane) => pane.name).join(', ')}] associated with active/review work dropped to idle — run \`24h read\` to inspect recent output (e.g., transient network error or interactive prompt), and if no genuine human blocker exists, retry/resume directly in place.`
      : undefined;

  return [
    `${ADVISOR_WATCHDOG_MESSAGE_PREFIX} Idle check-in for workspace "${workspace.name}": ${actionableTasks.length} actionable task(s) need coordination while no dev/review pane is actively working.`,
    'Actionable tasks:',
    ...taskLines,
    'Pane states:',
    ...paneLines,
    ...(idleRecoveryLine ? [idleRecoveryLine] : []),
    'Please inspect status (`24h status` / `24h tasks`), unblock stalled work or coordinate next steps, and leave unassigned inbox drafts untouched.',
  ].join('\n');
}

/**
 * Guarded, opt-in Advisor idle auto-wake watchdog.
 *
 * Strictly zero-token when disabled or idle: wakes an idle Advisor pane ONLY when all 6 guards
 * pass simultaneously:
 *   1. Workspace has `advisorWatchdogEnabled === true` and a running `advisor` pane (none actively working).
 *   2. Advisor pane is `idle`/`done`, continuously silent >= 60s, and outside Draft Shield.
 *   3. Elapsed time since the last actual watchdog wake >= `advisorWatchdogCooldownSeconds`.
 *   4. At least one unarchived actionable task exists (`active`, `review`, `ready` when
 *      `mergeAuthority !== 'human'`, or `inbox` explicitly assigned to that Advisor pane;
 *      unassigned `inbox` drafts are NEVER touched).
 *   5. No associated `dev`/`review` (or actionable-task-bound) pane is currently `working` without `stalled`.
 *   6. No live unacknowledged `human_input_needed` or `review_escalated` alert is actively blocking the workspace.
 */
export class AdvisorWatchdog {
  private readonly store: DaemonStore;
  private readonly ptyManager: PtyManager;
  private readonly orchestrator: Orchestrator;
  private readonly schedulerEnabled: boolean;
  private readonly now: () => number;
  private readonly silenceThresholdMs: number;
  private readonly maxIneffectiveWakes: number;
  private readonly onAlertCreated?: (workspaceId: string, alert: Alert) => void;
  private readonly onAlertUpdated?: (workspaceId: string, alert: Alert) => void;
  private readonly timers = new Map<string, WorkspaceTimerEntry>();
  private readonly lastWakeAtMs = new Map<string, number>();
  private readonly ineffectiveWakeState = new Map<string, IneffectiveWakeState>();
  private readonly inFlight = new Set<string>();
  private stopped = false;

  constructor(options: AdvisorWatchdogOptions) {
    this.store = options.store;
    this.ptyManager = options.ptyManager;
    this.orchestrator = options.orchestrator;
    this.schedulerEnabled = options.schedulerEnabled ?? true;
    this.now = options.now ?? (() => Date.now());
    this.silenceThresholdMs = Math.max(
      0,
      options.silenceThresholdMs ?? DEFAULT_ADVISOR_WATCHDOG_SILENCE_MS,
    );
    this.maxIneffectiveWakes =
      options.maxIneffectiveWakes !== undefined && Number.isFinite(options.maxIneffectiveWakes)
        ? Math.max(1, Math.floor(options.maxIneffectiveWakes))
        : DEFAULT_ADVISOR_WATCHDOG_MAX_INEFFECTIVE_WAKES;
    this.onAlertCreated = options.onAlertCreated;
    this.onAlertUpdated = options.onAlertUpdated;
  }

  start(): void {
    this.stopped = false;
    if (!this.schedulerEnabled) return;
    for (const workspace of this.store.listWorkspaces()) {
      this.syncWorkspace(workspace);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const entry of this.timers.values()) {
      clearInterval(entry.timer);
    }
    this.timers.clear();
    this.lastWakeAtMs.clear();
    this.ineffectiveWakeState.clear();
  }

  syncWorkspace(workspace: WorkspaceConfig): void {
    if (this.stopped || !this.schedulerEnabled || !workspace.advisorWatchdogEnabled) {
      this.clearWorkspaceTimer(workspace.id);
      return;
    }

    const intervalSeconds = Math.max(
      MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
      workspace.advisorWatchdogIntervalSeconds ?? DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
    );
    const intervalMs = intervalSeconds * 1000;
    const existing = this.timers.get(workspace.id);
    if (existing && existing.intervalMs === intervalMs) {
      return;
    }

    this.clearWorkspaceTimer(workspace.id);
    const timer = setInterval(() => {
      if (this.stopped) return;
      void this.tickWorkspace(workspace.id).catch(() => {
        // Watchdog ticks are best-effort; never crash the daemon on transient errors
      });
    }, intervalMs);
    timer.unref();
    this.timers.set(workspace.id, { intervalMs, timer });
  }

  removeWorkspace(workspaceId: string): void {
    this.clearWorkspaceTimer(workspaceId);
    this.lastWakeAtMs.delete(workspaceId);
    this.ineffectiveWakeState.delete(workspaceId);
  }

  hasTimer(workspaceId: string): boolean {
    return this.timers.has(workspaceId);
  }

  getScheduledIntervalMs(workspaceId: string): number | undefined {
    return this.timers.get(workspaceId)?.intervalMs;
  }

  getScheduledWorkspaceCount(): number {
    return this.timers.size;
  }

  getLastWakeAtMs(workspaceId: string): number | undefined {
    return this.lastWakeAtMs.get(workspaceId);
  }

  getIneffectiveWakeCount(workspaceId: string): number {
    return this.ineffectiveWakeState.get(workspaceId)?.consecutiveCount ?? 0;
  }

  private captureProgressSnapshot(
    workspaceId: string,
    paneStates: readonly PaneRuntimeState[],
    advisorPaneId: string,
  ): WatchdogProgressSnapshot {
    const latestHandoff =
      typeof this.store.getLatestNonWatchdogHandoff === 'function'
        ? this.store.getLatestNonWatchdogHandoff(workspaceId, ADVISOR_WATCHDOG_MESSAGE_PREFIX)
        : typeof this.store.getLatestNonWatchdogHandoffId === 'function'
          ? {
              id: this.store.getLatestNonWatchdogHandoffId(
                workspaceId,
                ADVISOR_WATCHDOG_MESSAGE_PREFIX,
              ),
              createdAt: undefined,
            }
          : undefined;
    const latestTaskEvent =
      typeof this.store.getLatestNonWatchdogTaskEvent === 'function'
        ? this.store.getLatestNonWatchdogTaskEvent(workspaceId, ADVISOR_WATCHDOG_MESSAGE_PREFIX)
        : typeof this.store.getLatestNonWatchdogTaskEventId === 'function'
          ? {
              id: this.store.getLatestNonWatchdogTaskEventId(
                workspaceId,
                ADVISOR_WATCHDOG_MESSAGE_PREFIX,
              ),
              createdAt: undefined,
            }
          : undefined;
    return {
      latestNonWatchdogHandoffId: latestHandoff?.id,
      latestNonWatchdogHandoffCreatedAtMs: parseTimestampMs(latestHandoff?.createdAt),
      latestNonWatchdogTaskEventId: latestTaskEvent?.id,
      latestNonWatchdogTaskEventCreatedAtMs: parseTimestampMs(latestTaskEvent?.createdAt),
      maxHumanInputMs: computeMaxHumanInputMs(paneStates),
      maxNonAdvisorOutputMs: computeMaxNonAdvisorOutputMs(paneStates, advisorPaneId),
    };
  }

  private findUnacknowledgedWatchdogEscalationAlert(workspaceId: string): Alert | undefined {
    if (typeof this.store.listUnacknowledgedAlertsByKinds !== 'function') {
      return undefined;
    }
    const fingerprint = getAdvisorWatchdogEscalationAlertFingerprint(workspaceId);
    const alerts = this.store.listUnacknowledgedAlertsByKinds(workspaceId, ['human_input_needed']);
    return alerts.find((alert) => alert.fingerprint === fingerprint);
  }

  private acknowledgeWatchdogEscalationAlerts(workspaceId: string): void {
    if (typeof this.store.acknowledgeAlertsByFingerprint !== 'function') return;
    const acked = this.store.acknowledgeAlertsByFingerprint(
      workspaceId,
      getAdvisorWatchdogEscalationAlertFingerprint(workspaceId),
    );
    for (const alert of acked) {
      this.onAlertUpdated?.(workspaceId, alert);
    }
  }

  private resetIneffectiveWakeState(
    workspaceId: string,
    options: { acknowledgePersisted?: boolean } = {},
  ): void {
    const hadState = this.ineffectiveWakeState.delete(workspaceId);
    if (!hadState && !options.acknowledgePersisted) return;
    this.acknowledgeWatchdogEscalationAlerts(workspaceId);
  }

  async tickAll(): Promise<AdvisorWatchdogTickResult[]> {
    const results: AdvisorWatchdogTickResult[] = [];
    for (const workspace of this.store.listWorkspaces()) {
      results.push(await this.tickWorkspace(workspace.id));
    }
    return results;
  }

  private clearWorkspaceTimer(workspaceId: string): void {
    const existing = this.timers.get(workspaceId);
    if (existing) {
      clearInterval(existing.timer);
      this.timers.delete(workspaceId);
    }
  }

  private isPaneAlive(pane: PaneRuntimeState): boolean {
    if (pane.status === 'exited') return false;
    if (typeof this.ptyManager.isPaneRunning === 'function') {
      return this.ptyManager.isPaneRunning(pane.paneId);
    }
    return typeof pane.pid === 'number' && Number.isInteger(pane.pid) && pane.pid > 0;
  }

  private hasPendingDeliveries(paneId: string): boolean {
    return typeof this.ptyManager.hasPendingAutomatedDeliveries === 'function'
      ? this.ptyManager.hasPendingAutomatedDeliveries(paneId)
      : false;
  }

  private getIdleSinceMs(paneId: string): number | undefined {
    return typeof this.ptyManager.getPaneIdleSinceMs === 'function'
      ? this.ptyManager.getPaneIdleSinceMs(paneId)
      : undefined;
  }

  private resolveLastWakeAtMs(workspaceId: string, nowMs: number): number | undefined {
    const inMemory = this.lastWakeAtMs.get(workspaceId);
    const persistedIso = this.store.getLatestAdvisorWatchdogWakeAt(
      workspaceId,
      ADVISOR_WATCHDOG_MESSAGE_PREFIX,
    );
    const persistedMs = parseTimestampMs(persistedIso);
    const validPersistedMs =
      persistedMs !== undefined && persistedMs <= nowMs ? persistedMs : undefined;

    if (inMemory !== undefined && validPersistedMs !== undefined) {
      const latest = Math.max(inMemory, validPersistedMs);
      if (latest > inMemory) {
        this.lastWakeAtMs.set(workspaceId, latest);
      }
      return latest;
    }
    if (inMemory !== undefined) return inMemory;
    if (validPersistedMs !== undefined) {
      this.lastWakeAtMs.set(workspaceId, validPersistedMs);
      return validPersistedMs;
    }
    return undefined;
  }

  private hasActiveBlockingAlerts(
    workspace: WorkspaceConfig,
    paneStates: readonly PaneRuntimeState[],
    unarchivedTasks: readonly Task[],
  ): boolean {
    const workspaceId = workspace.id;
    const candidates = this.store.listUnacknowledgedAlertsByKinds(
      workspaceId,
      ADVISOR_WATCHDOG_BLOCKING_ALERT_KINDS,
    );
    if (candidates.length === 0) return false;

    const paneById = new Map(paneStates.map((pane) => [pane.paneId, pane]));
    const openTasksById = new Map(
      unarchivedTasks
        .filter((task) => !task.archived && task.status !== 'done')
        .map((task) => [task.id, task] as const),
    );
    const openTaskIds = new Set(openTasksById.keys());

    let hasBlockingAlert = false;
    const hasTrackedIneffectiveState = this.ineffectiveWakeState.has(workspaceId);
    for (const alert of candidates) {
      if (alert.kind === 'human_input_needed') {
        if (
          hasTrackedIneffectiveState &&
          alert.fingerprint?.startsWith(ADVISOR_WATCHDOG_ESCALATION_ALERT_FINGERPRINT_PREFIX)
        ) {
          // Handled explicitly by the ineffective-wake cap guard so progress/human input can
          // reset the stall episode cleanly and repeated ticks report `ineffective_wake_cap_reached`.
          continue;
        }
        if (!alert.paneId) {
          // Workspace-level or gitManager (merge conflict / worktree cleanup) alert: always blocks.
          hasBlockingAlert = true;
          continue;
        }

        const pane = paneById.get(alert.paneId);
        const paneActivelyBlocked =
          pane !== undefined &&
          this.isPaneAlive(pane) &&
          (pane.status === 'waiting_input' || pane.status === 'blocked');

        if (alert.taskId) {
          if (openTaskIds.has(alert.taskId) || paneActivelyBlocked) {
            hasBlockingAlert = true;
            continue;
          }
          const acked = this.store.acknowledgeAlert(workspaceId, alert.id);
          if (acked) this.onAlertUpdated?.(workspaceId, acked);
          continue;
        }

        if (paneActivelyBlocked) {
          hasBlockingAlert = true;
          continue;
        }

        const acked = this.store.acknowledgeAlert(workspaceId, alert.id);
        if (acked) this.onAlertUpdated?.(workspaceId, acked);
        continue;
      }

      if (alert.kind === 'review_escalated') {
        if (!alert.taskId) {
          hasBlockingAlert = true;
          continue;
        }
        const openTask = openTasksById.get(alert.taskId);
        if (!openTask) {
          const acked = this.store.acknowledgeAlert(workspaceId, alert.id);
          if (acked) this.onAlertUpdated?.(workspaceId, acked);
          continue;
        }

        const effectiveMaxRounds =
          openTask.maxReviewRounds || workspace.maxReviewRounds || DEFAULT_MAX_REVIEW_ROUNDS;
        const requiresHuman = openTask.metadata?.needsHumanReview === true;
        const capDeadlock =
          openTask.metadata?.reviewCapExceeded === true ||
          shouldEscalateReview(openTask.reviewRound, effectiveMaxRounds);
        const targetPane = alert.paneId ? paneById.get(alert.paneId) : undefined;
        const routedToLiveAdvisor =
          targetPane !== undefined && targetPane.role === 'advisor' && this.isPaneAlive(targetPane);

        if (requiresHuman || capDeadlock || !routedToLiveAdvisor) {
          hasBlockingAlert = true;
          continue;
        }

        // Routine handoff/escalation already routed to a live Advisor (not needsHumanReview and
        // not a maxReviewRounds deadlock): allow Guard 6 to pass so AdvisorWatchdog can still
        // nudge the live Advisor instead of stalling indefinitely.
        continue;
      }

      hasBlockingAlert = true;
    }

    return hasBlockingAlert;
  }

  private findIdleInProgressPanes(
    actionableTasks: readonly Task[],
    paneStates: readonly PaneRuntimeState[],
    advisorPaneId: string,
  ): PaneRuntimeState[] {
    const inProgressTasks = actionableTasks.filter(
      (task) => task.status === 'active' || task.status === 'review',
    );
    if (inProgressTasks.length === 0) return [];

    const associatedPaneIds = new Set<string>();
    const hasReviewPanes = paneStates.some(
      (pane) => pane.paneId !== advisorPaneId && pane.role === 'review',
    );

    for (const task of inProgressTasks) {
      if (task.status === 'review') {
        for (const pane of paneStates) {
          if (pane.paneId === advisorPaneId) continue;
          if (
            pane.role === 'review' ||
            pane.activeTaskId === task.id ||
            (!hasReviewPanes && task.assignedPaneId === pane.paneId)
          ) {
            associatedPaneIds.add(pane.paneId);
          }
        }
        continue;
      }

      let matchedExplicit = false;
      for (const pane of paneStates) {
        if (pane.paneId === advisorPaneId) continue;
        if (pane.paneId === task.assignedPaneId || pane.activeTaskId === task.id) {
          associatedPaneIds.add(pane.paneId);
          matchedExplicit = true;
        }
      }
      if (!matchedExplicit) {
        for (const pane of paneStates) {
          if (pane.paneId !== advisorPaneId && pane.role === 'dev') {
            associatedPaneIds.add(pane.paneId);
          }
        }
      }
    }

    return paneStates.filter(
      (pane) =>
        pane.paneId !== advisorPaneId &&
        associatedPaneIds.has(pane.paneId) &&
        this.isPaneAlive(pane) &&
        pane.status === 'idle',
    );
  }

  async tickWorkspace(workspaceId: string): Promise<AdvisorWatchdogTickResult> {
    if (this.stopped) {
      return { outcome: 'skipped', workspaceId, reason: 'stopped' };
    }
    if (this.inFlight.has(workspaceId)) {
      return { outcome: 'skipped', workspaceId, reason: 'tick_in_progress' };
    }

    this.inFlight.add(workspaceId);
    try {
      // Guard 1: Workspace enabled + live running Advisor PTY pane
      const workspace = this.store.getWorkspace(workspaceId);
      if (!workspace) {
        return { outcome: 'skipped', workspaceId, reason: 'workspace_not_found' };
      }
      if (!workspace.advisorWatchdogEnabled) {
        return { outcome: 'skipped', workspaceId, reason: 'watchdog_disabled' };
      }

      const paneStates = this.ptyManager.listWorkspacePaneStates(workspaceId);
      const observedHumanInputMs = computeMaxHumanInputMs(paneStates);
      const trackedBeforeGuards = this.ineffectiveWakeState.get(workspaceId);
      if (
        trackedBeforeGuards &&
        observedHumanInputMs !== undefined &&
        (trackedBeforeGuards.progressSnapshot.maxHumanInputMs === undefined ||
          observedHumanInputMs > trackedBeforeGuards.progressSnapshot.maxHumanInputMs)
      ) {
        this.resetIneffectiveWakeState(workspaceId);
      } else if (!trackedBeforeGuards && observedHumanInputMs !== undefined) {
        const persistedAlert = this.findUnacknowledgedWatchdogEscalationAlert(workspaceId);
        const alertCreatedMs = persistedAlert
          ? parseTimestampMs(persistedAlert.createdAt)
          : undefined;
        if (alertCreatedMs !== undefined && observedHumanInputMs > alertCreatedMs) {
          this.acknowledgeWatchdogEscalationAlerts(workspaceId);
        }
      }
      const runningAdvisors = paneStates.filter(
        (pane) => pane.role === 'advisor' && this.isPaneAlive(pane),
      );
      if (runningAdvisors.length === 0) {
        return { outcome: 'skipped', workspaceId, reason: 'no_running_advisor' };
      }

      if (runningAdvisors.some((pane) => pane.status === 'working' && !pane.stalled)) {
        return { outcome: 'skipped', workspaceId, reason: 'advisor_working' };
      }

      const idleAdvisors = runningAdvisors.filter(
        (pane) => pane.status === 'idle' || pane.status === 'done',
      );
      if (idleAdvisors.length === 0) {
        return { outcome: 'skipped', workspaceId, reason: 'advisor_not_idle' };
      }

      // Guard 2: Advisor idle/done, outside Draft Shield, no pending deliveries, and continuously silent >= 60s
      const nowMs = this.now();
      const draftWaitMs = workspace.draftWaitMs ?? DEFAULT_DRAFT_WAIT_MS;
      const readyAdvisors: PaneRuntimeState[] = [];
      let blockedByDraftShield = false;
      let blockedByPendingDelivery = false;

      for (const advisor of idleAdvisors) {
        if (isPaneDraftShielded(advisor, draftWaitMs, nowMs)) {
          blockedByDraftShield = true;
          continue;
        }
        if (this.hasPendingDeliveries(advisor.paneId)) {
          blockedByPendingDelivery = true;
          continue;
        }
        const idleSinceMs = this.getIdleSinceMs(advisor.paneId);
        const lastActivityMs = getPaneLastActivityMs(advisor, idleSinceMs);
        if (lastActivityMs === undefined || nowMs - lastActivityMs < this.silenceThresholdMs) {
          continue;
        }
        readyAdvisors.push(advisor);
      }

      if (readyAdvisors.length === 0) {
        return {
          outcome: 'skipped',
          workspaceId,
          reason: blockedByDraftShield
            ? 'draft_shield_active'
            : blockedByPendingDelivery
              ? 'advisor_delivery_pending'
              : 'advisor_not_silent_long_enough',
          advisorPaneId: idleAdvisors[0]?.paneId,
        };
      }

      // Guard 3: Cooldown window since last actual delivered watchdog wake
      const cooldownSeconds =
        workspace.advisorWatchdogCooldownSeconds ?? DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS;
      const cooldownMs = cooldownSeconds * 1000;
      const lastWakeMs = this.resolveLastWakeAtMs(workspaceId, nowMs);
      if (lastWakeMs !== undefined && nowMs - lastWakeMs < cooldownMs) {
        return {
          outcome: 'skipped',
          workspaceId,
          reason: 'cooldown_active',
          advisorPaneId: readyAdvisors[0]?.paneId,
        };
      }

      // Guard 4: Unarchived actionable tasks (never touch unassigned inbox drafts)
      const tasks = this.store.listTasks(workspaceId, { includeArchived: false });
      const mergeAuthority: MergeAuthority = workspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;

      let selectedAdvisor: PaneRuntimeState | undefined;
      let actionableTasks: Task[] = [];
      for (const candidate of readyAdvisors) {
        const candidateTasks = tasks
          .filter((task) => isTaskActionableForAdvisor(task, candidate.paneId, mergeAuthority))
          .sort(compareActionableTasks);
        if (candidateTasks.length > 0) {
          selectedAdvisor = candidate;
          actionableTasks = candidateTasks;
          break;
        }
      }

      if (!selectedAdvisor || actionableTasks.length === 0) {
        this.resetIneffectiveWakeState(workspaceId, { acknowledgePersisted: true });
        return {
          outcome: 'skipped',
          workspaceId,
          reason: 'no_actionable_tasks',
          advisorPaneId: readyAdvisors[0]?.paneId,
        };
      }

      // Guard 5: No live associated dev/review (or actionable-task-bound) pane actively working (unless stalled)
      const actionableAssignedPaneIds = new Set(
        actionableTasks
          .map((task) => task.assignedPaneId)
          .filter((paneId): paneId is string => Boolean(paneId)),
      );
      const actionableTaskIds = new Set(actionableTasks.map((task) => task.id));

      const workingAssociatedPanes = paneStates.filter((pane) => {
        if (pane.paneId === selectedAdvisor.paneId) return false;
        const isAssociated =
          pane.role === 'dev' ||
          pane.role === 'review' ||
          actionableAssignedPaneIds.has(pane.paneId) ||
          (pane.activeTaskId !== undefined && actionableTaskIds.has(pane.activeTaskId));
        return isAssociated && this.isPaneAlive(pane) && pane.status === 'working' && !pane.stalled;
      });

      if (workingAssociatedPanes.length > 0) {
        this.resetIneffectiveWakeState(workspaceId, { acknowledgePersisted: true });
        return {
          outcome: 'skipped',
          workspaceId,
          reason: 'team_working',
          advisorPaneId: selectedAdvisor.paneId,
          blockingPaneIds: workingAssociatedPanes.map((pane) => pane.paneId),
        };
      }

      // Detect new task/pane progress or human input since the last watchdog wake (or since
      // a persisted watchdog stall alert across restarts) and reset count / auto-ack stale alert.
      const blockingSignature = computeBlockingSignature(
        actionableTasks,
        paneStates,
        selectedAdvisor,
      );
      const progressSnapshot = this.captureProgressSnapshot(
        workspaceId,
        paneStates,
        selectedAdvisor.paneId,
      );
      const prevIneffectiveState = this.ineffectiveWakeState.get(workspaceId);
      if (
        prevIneffectiveState &&
        hasProgressSinceLastWake(prevIneffectiveState, blockingSignature, progressSnapshot)
      ) {
        this.resetIneffectiveWakeState(workspaceId, { acknowledgePersisted: true });
      } else if (!prevIneffectiveState) {
        const persistedAlert = this.findUnacknowledgedWatchdogEscalationAlert(workspaceId);
        if (
          persistedAlert &&
          hasProgressAfterPersistedAlert(persistedAlert, tasks, progressSnapshot)
        ) {
          this.acknowledgeWatchdogEscalationAlerts(workspaceId);
        }
      }

      // Guard 6: Skip while live unacknowledged human-blocking alerts still require intervention
      if (this.hasActiveBlockingAlerts(workspace, paneStates, tasks)) {
        return {
          outcome: 'skipped',
          workspaceId,
          reason: 'human_blocked_alert',
          advisorPaneId: selectedAdvisor.paneId,
        };
      }

      // Guard 7: Cap consecutive ineffective patrol_wake deliveries for the same stalled signature
      // and escalate once via a fingerprint-deduplicated human_input_needed alert.
      const primaryTask = actionableTasks[0]!;
      const activeIneffectiveState = this.ineffectiveWakeState.get(workspaceId);
      if (
        activeIneffectiveState &&
        activeIneffectiveState.consecutiveCount >= this.maxIneffectiveWakes
      ) {
        if (!activeIneffectiveState.escalated) {
          const fingerprint = getAdvisorWatchdogEscalationAlertFingerprint(workspaceId);
          const { alert, created } = this.store.upsertUnacknowledgedAlertByFingerprint({
            workspaceId,
            kind: 'human_input_needed',
            severity: 'warning',
            title: `Advisor watchdog stalled: ${workspace.name}`,
            message: `Advisor (${selectedAdvisor.name}) received ${activeIneffectiveState.consecutiveCount} consecutive watchdog wake(s) with no task or pane progress (${actionableTasks.length} actionable task(s), e.g. ${formatTaskRef(primaryTask)}: ${primaryTask.title}). Auto-wake paused until human input or new progress.`,
            paneId: selectedAdvisor.paneId,
            taskId: primaryTask.id,
            fingerprint,
          });
          if (created) {
            this.onAlertCreated?.(workspaceId, alert);
          } else {
            this.onAlertUpdated?.(workspaceId, alert);
          }
          activeIneffectiveState.escalated = true;
          return {
            outcome: 'skipped',
            workspaceId,
            reason: 'ineffective_wake_cap_reached',
            advisorPaneId: selectedAdvisor.paneId,
            alert,
          };
        }
        return {
          outcome: 'skipped',
          workspaceId,
          reason: 'ineffective_wake_cap_reached',
          advisorPaneId: selectedAdvisor.paneId,
        };
      }

      // All guards passed -> send guarded patrol_wake handoff to Advisor
      const idleInProgressPanes = this.findIdleInProgressPanes(
        actionableTasks,
        paneStates,
        selectedAdvisor.paneId,
      );
      const text = buildWakeMessage(workspace, actionableTasks, paneStates, idleInProgressPanes);

      let handoff: HandoffEvent;
      try {
        handoff = await this.orchestrator.sendToPane(
          workspaceId,
          selectedAdvisor.paneId,
          {
            taskId: primaryTask.id,
            kind: 'patrol_wake',
            text,
            submit: true,
            respectDraftShield: true,
            waitForIdle: true,
            queueIfStopped: false,
            deliveryMode: 'fail_if_stopped',
          },
          {
            fromRole: 'daemon',
            taskEventActor: 'advisor-watchdog',
            skipTaskContextPrefix: true,
          },
        );
      } catch (err) {
        return {
          outcome: 'skipped',
          workspaceId,
          reason: 'delivery_failed',
          advisorPaneId: selectedAdvisor.paneId,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      // Only record cooldown & task timeline event when delivery actually succeeded ('delivered')
      if (handoff.deliveryStatus !== 'delivered') {
        const reason: AdvisorWatchdogSkipReason =
          handoff.deliveryStatus === 'waiting_draft_shield'
            ? 'draft_shield_active'
            : handoff.deliveryStatus === 'failed' || handoff.deliveryStatus === 'cancelled'
              ? 'delivery_failed'
              : 'delivery_deferred';
        return {
          outcome: 'skipped',
          workspaceId,
          reason,
          advisorPaneId: selectedAdvisor.paneId,
          handoff,
          ...(reason === 'delivery_failed'
            ? { error: handoff.deliveryError ?? handoff.error ?? `Delivery ${handoff.deliveryStatus}` }
            : {}),
        };
      }

      if (!this.stopped && this.store.getWorkspaceScalars(workspaceId)) {
        this.lastWakeAtMs.set(workspaceId, nowMs);
        this.ineffectiveWakeState.set(workspaceId, {
          blockingSignature,
          progressSnapshot,
          consecutiveCount: (activeIneffectiveState?.consecutiveCount ?? 0) + 1,
          escalated: false,
        });
      }

      try {
        this.store.addTaskEvent({
          taskId: primaryTask.id,
          workspaceId,
          type: 'handoff',
          actor: 'advisor-watchdog',
          summary: `Advisor watchdog woke ${selectedAdvisor.name} (${actionableTasks.length} actionable task${actionableTasks.length === 1 ? '' : 's'})`,
          payload: {
            handoffId: handoff.id,
            advisorPaneId: selectedAdvisor.paneId,
            deliveryStatus: handoff.deliveryStatus,
            actionableTaskIds: actionableTasks.map((task) => task.id),
            actionableTaskRefs: actionableTasks.map((task) => formatTaskRef(task)),
          },
        });
      } catch {
        // Best-effort audit record; delivery already succeeded
      }

      return {
        outcome: 'woke',
        workspaceId,
        advisorPaneId: selectedAdvisor.paneId,
        primaryTaskId: primaryTask.id,
        actionableTaskIds: actionableTasks.map((task) => task.id),
        handoff,
      };
    } finally {
      this.inFlight.delete(workspaceId);
    }
  }
}
