import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Alert,
  PaneConfig,
  PaneRuntimeState,
  Task,
  WorkspaceConfig,
} from '@24hours/shared';
import {
  computeMorningBriefingStats,
  isTaskEscalated,
  type TaskWithOptionalEscalation,
} from '../src/utils/briefing';
import { getMergeGateDisplayState } from '../src/components/board/MergeGateCard';
import { summarizeLatestRoundVerdicts } from '../src/components/board/TaskCard';
import {
  extractReviewVerdictFromLines,
  resolveReviewSubmitRouting,
} from '../src/components/board/TaskDetailDrawer';
import { translate } from '../src/i18n';
import { apiClient } from '../src/api/client';
import {
  getGlobalUnackedAlertCount,
  resetWorkspaceSync,
  useAppStore,
} from '../src/store/appStore';

function makeTask(
  overrides: Partial<TaskWithOptionalEscalation> & { id: string },
): TaskWithOptionalEscalation {
  return {
    workspaceId: 'ws-1',
    title: 'Sample task',
    description: '',
    status: 'inbox',
    priority: 'medium',
    source: 'manual',
    labels: [],
    archived: false,
    reviewRound: 0,
    maxReviewRounds: 2,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makePaneRuntime(
  overrides: Partial<PaneRuntimeState> & { paneId: string },
): PaneRuntimeState {
  return {
    workspaceId: 'ws-1',
    name: 'Dev',
    role: 'dev',
    adapterId: 'claude',
    status: 'working',
    statusSource: 'pty_activity',
    cwd: '/tmp/repo',
    cols: 120,
    rows: 36,
    restartCount: 0,
    stalled: false,
    ...overrides,
  };
}

function makeWorkspace(panes: PaneConfig[]): WorkspaceConfig {
  return {
    id: 'ws-1',
    name: 'demo-repo',
    repoPath: '/tmp/demo-repo',
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    panes,
    patrols: [],
    autoStartPanes: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('computeMorningBriefingStats', () => {
  it('returns an empty quiet summary when nothing needs attention', () => {
    const stats = computeMorningBriefingStats(
      [
        makeTask({ id: 't-active', status: 'active' }),
        makeTask({ id: 't-done', status: 'done', escalatedToAdvisor: true }),
        makeTask({ id: 't-archived', status: 'ready', archived: true }),
      ],
      [
        makePaneRuntime({ paneId: 'p-1', status: 'working' }),
        makePaneRuntime({ paneId: 'p-2', status: 'idle' }),
        makePaneRuntime({ paneId: 'p-3', status: 'done' }),
      ],
    );

    expect(stats.readyTasks).toEqual([]);
    expect(stats.needsAttentionPanes).toEqual([]);
    expect(stats.escalatedTasks).toEqual([]);
  });

  it('counts ready tasks, waiting_input/blocked panes and escalated non-done tasks', () => {
    const tasks: TaskWithOptionalEscalation[] = [
      makeTask({ id: 't-ready-1', status: 'ready', seq: 1 }),
      makeTask({ id: 't-ready-2', status: 'ready', seq: 2 }),
      makeTask({ id: 't-ready-archived', status: 'ready', archived: true }),
      makeTask({ id: 't-esc-direct', status: 'review', escalatedToAdvisor: true }),
      makeTask({
        id: 't-esc-meta',
        status: 'active',
        metadata: { escalatedToAdvisor: true },
      }),
      makeTask({
        id: 't-esc-verdict',
        status: 'review',
        lastReviewVerdict: {
          round: 2,
          decision: 'escalated',
          reviewerPaneId: 'p-rev',
          summary: 'Need advisor decision',
          createdAt: '2026-01-01T01:00:00.000Z',
        },
      }),
      makeTask({ id: 't-esc-done', status: 'done', escalatedToAdvisor: true }),
      makeTask({ id: 't-esc-archived', status: 'review', archived: true, escalatedToAdvisor: true }),
    ];

    const panes: PaneRuntimeState[] = [
      makePaneRuntime({ paneId: 'p-dev', name: 'Dev', status: 'working' }),
      makePaneRuntime({ paneId: 'p-wait', name: 'Review A', status: 'waiting_input' }),
      makePaneRuntime({ paneId: 'p-block', name: 'Advisor', status: 'blocked' }),
      makePaneRuntime({ paneId: 'p-exit', name: 'Aux', status: 'exited' }),
    ];

    const stats = computeMorningBriefingStats(tasks, panes);

    expect(stats.readyTasks.map((t) => t.id)).toEqual(['t-ready-1', 't-ready-2']);
    expect(stats.needsAttentionPanes.map((p) => p.paneId)).toEqual(['p-wait', 'p-block']);
    expect(stats.escalatedTasks.map((t) => t.id)).toEqual([
      't-esc-direct',
      't-esc-meta',
      't-esc-verdict',
    ]);
  });

  it('never flags approved R2/2 ready or done tasks as escalated while preserving true review escalations', () => {
    const approvedReadyR2 = makeTask({
      id: 't-r2-approved-ready',
      status: 'ready',
      reviewRound: 2,
      maxReviewRounds: 2,
      lastReviewVerdict: {
        round: 2,
        decision: 'approved',
        reviewerPaneId: 'p-rev',
        summary: 'R2 looks good',
        createdAt: '2026-01-01T02:00:00.000Z',
      },
    });
    const doneAtCap = makeTask({
      id: 't-r2-done',
      status: 'done',
      reviewRound: 2,
      maxReviewRounds: 2,
      metadata: { escalatedToAdvisor: true },
    });
    const reviewCapChangesRequested = makeTask({
      id: 't-r2-changes',
      status: 'review',
      reviewRound: 2,
      maxReviewRounds: 2,
      lastReviewVerdict: {
        round: 2,
        decision: 'changes_requested',
        reviewerPaneId: 'p-rev',
        summary: 'Still missing guard',
        createdAt: '2026-01-01T02:00:00.000Z',
      },
    });
    const reviewExplicitEscalated = makeTask({
      id: 't-rev-esc',
      status: 'review',
      reviewRound: 1,
      maxReviewRounds: 2,
      lastReviewVerdict: {
        round: 1,
        decision: 'escalated',
        reviewerPaneId: 'p-rev',
        summary: 'Need advisor',
        createdAt: '2026-01-01T02:00:00.000Z',
      },
    });
    const reviewMetadataEscalated = makeTask({
      id: 't-meta-esc',
      status: 'review',
      reviewRound: 1,
      maxReviewRounds: 2,
      metadata: { escalatedToAdvisor: true },
    });

    expect(isTaskEscalated(approvedReadyR2)).toBe(false);
    expect(isTaskEscalated(doneAtCap)).toBe(false);
    expect(isTaskEscalated(reviewCapChangesRequested)).toBe(true);
    expect(isTaskEscalated(reviewExplicitEscalated)).toBe(true);
    expect(isTaskEscalated(reviewMetadataEscalated)).toBe(true);

    const readyStats = computeMorningBriefingStats([approvedReadyR2, doneAtCap], []);
    expect(readyStats.readyTasks.map((t) => t.id)).toEqual(['t-r2-approved-ready']);
    expect(readyStats.escalatedTasks).toEqual([]);
  });
});

describe('Record Verdict routing & Pull-from-pane extraction', () => {
  const basePanes: PaneConfig[] = [
    {
      id: 'p-dev',
      workspaceId: 'ws-1',
      name: 'Dev',
      role: 'dev',
      adapterId: 'claude',
      permissionScope: 'workspace-write',
      autoRestart: true,
      persistent: true,
      order: 0,
    },
    {
      id: 'p-rev-1',
      workspaceId: 'ws-1',
      name: 'Review A',
      role: 'review',
      adapterId: 'omp',
      permissionScope: 'read-only',
      autoRestart: true,
      persistent: true,
      order: 1,
    },
    {
      id: 'p-rev-2',
      workspaceId: 'ws-1',
      name: 'Review B',
      role: 'review',
      adapterId: 'codex',
      permissionScope: 'read-only',
      autoRestart: true,
      persistent: true,
      order: 2,
    },
    {
      id: 'p-adv',
      workspaceId: 'ws-1',
      name: 'Advisor',
      role: 'advisor',
      adapterId: 'codex',
      permissionScope: 'read-only',
      autoRestart: true,
      persistent: true,
      order: 3,
    },
  ];

  it('auto-notifies Dev on changes_requested in single/dual_consensus modes and respects advisor_synthesizes', () => {
    // Single mode R0 -> notifies Dev
    const singleR1 = resolveReviewSubmitRouting({
      workspace: { reviewMode: 'single', maxReviewRounds: 2, panes: basePanes.slice(0, 2) },
      task: { reviewRound: 0, maxReviewRounds: 2, assignedPaneId: 'p-dev' },
      reviewerPaneId: 'p-rev-1',
      decision: 'changes_requested',
    });
    expect(singleR1.routesToAdvisorSynthesis).toBe(false);
    expect(singleR1.notifyPaneId).toBe('p-dev');
    expect(singleR1.willHitReviewCap).toBe(false);
    expect(singleR1.hintText).toContain('Will deliver feedback to Dev pane');

    // advisor_synthesizes with >=2 review panes and non-advisor reviewer -> omits notifyPaneId so daemon routes to Advisor
    const synthR1 = resolveReviewSubmitRouting({
      workspace: { reviewMode: 'advisor_synthesizes', maxReviewRounds: 2, panes: basePanes },
      task: { reviewRound: 0, maxReviewRounds: 2, assignedPaneId: 'p-dev' },
      reviewerPaneId: 'p-rev-1',
      decision: 'changes_requested',
    });
    expect(synthR1.routesToAdvisorSynthesis).toBe(true);
    expect(synthR1.notifyPaneId).toBeUndefined();
    expect(synthR1.hintText).toContain('Advisor for synthesis');

    // advisor_synthesizes when Advisor itself submits changes_requested -> delivers directly to Dev
    const advisorDirect = resolveReviewSubmitRouting({
      workspace: { reviewMode: 'advisor_synthesizes', maxReviewRounds: 2, panes: basePanes },
      task: { reviewRound: 0, maxReviewRounds: 2, assignedPaneId: 'p-dev' },
      reviewerPaneId: 'p-adv',
      decision: 'changes_requested',
    });
    expect(advisorDirect.routesToAdvisorSynthesis).toBe(false);
    expect(advisorDirect.notifyPaneId).toBe('p-dev');

    // Review cap reached -> warns about escalation to Advisor while keeping notifyPaneId safe
    const capHit = resolveReviewSubmitRouting({
      workspace: { reviewMode: 'single', maxReviewRounds: 2, panes: basePanes },
      task: { reviewRound: 1, maxReviewRounds: 2, assignedPaneId: 'p-dev' },
      reviewerPaneId: 'p-rev-1',
      decision: 'changes_requested',
    });
    expect(capHit.willHitReviewCap).toBe(true);
    expect(capHit.hintText).toContain('escalate to Advisor');

    // Approved decision does not auto-notify Dev
    const approved = resolveReviewSubmitRouting({
      workspace: { reviewMode: 'single', maxReviewRounds: 2, panes: basePanes },
      task: { reviewRound: 0, maxReviewRounds: 2, assignedPaneId: 'p-dev' },
      reviewerPaneId: 'p-rev-1',
      decision: 'approved',
    });
    expect(approved.notifyPaneId).toBeUndefined();
    expect(approved.hintText).toBeUndefined();
  });

  it('extracts concise verdict summary and auto-detects APPROVE / CHANGES_REQUESTED from reviewer pane buffer', () => {
    const approved = extractReviewVerdictFromLines([
      'Inspecting src/server.ts...',
      '───────────────────────────',
      '**APPROVE**',
      'All edge cases covered and tests pass.',
      '❯',
    ]);
    expect(approved.detectedDecision).toBe('approved');
    expect(approved.summary).toBe('**APPROVE**\nAll edge cases covered and tests pass.');

    const changes = extractReviewVerdictFromLines([
      'Review complete:',
      '**CHANGES_REQUESTED** Missing null guard in parseConfig (src/config.ts:42).',
      'Please add a regression unit test.',
      '──────────',
    ]);
    expect(changes.detectedDecision).toBe('changes_requested');
    expect(changes.summary).toContain('Missing null guard');
    for (const text of [
      '暂不能通过', 'Not approved', 'build complete', 'APPROVED / CHANGES_REQUESTED', '通过\n要求修改',
      'Approve this PR?', 'Approve this command?', 'Approved for merge?', '批准 这个改动吗？', '通过 12 个测试',
      'Approved if CI passes', 'APPROVED\nActually I can’t approve this', 'APPROVED\nI don’t approve',
    ]) {
      expect(extractReviewVerdictFromLines(text.split('\n'))).toEqual({ summary: text });
    }
    expect(extractReviewVerdictFromLines(['结论：通过']).detectedDecision).toBe('approved');

    const empty = extractReviewVerdictFromLines(['', '   ', '───────', '❯']);
    expect(empty.summary).toBe('');
    expect(empty.detectedDecision).toBeUndefined();
  });
});

describe('appStore desktop notifications & deep-link click routing', () => {
  const originalWindow = globalThis.window;
  const originalNotification = globalThis.Notification;

  beforeEach(() => {
    const panes: PaneConfig[] = [
      {
        id: 'p-dev',
        workspaceId: 'ws-1',
        name: 'Dev',
        role: 'dev',
        adapterId: 'claude',
        permissionScope: 'workspace-write',
        autoRestart: true,
        persistent: true,
        order: 0,
      },
      {
        id: 'p-rev',
        workspaceId: 'ws-1',
        name: 'Review A',
        role: 'review',
        adapterId: 'omp',
        tab: 'Review',
        permissionScope: 'read-only',
        autoRestart: true,
        persistent: true,
        order: 1,
      },
    ];
    const ws = makeWorkspace(panes);
    resetWorkspaceSync();
    useAppStore.setState({
      locale: 'en',
      activeView: 'panes',
      selectedTaskId: null,
      focusedPaneId: 'p-dev',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaceSummaries: {},
      panes: [makePaneRuntime({ paneId: 'p-dev', status: 'working' })],
      tasks: [makeTask({ id: 't-100', status: 'review', seq: 7 }) as Task],
      alerts: [],
      toasts: [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'Notification', {
      value: originalNotification,
      configurable: true,
      writable: true,
    });
  });

  it('routes notification deep-link targets to board task or terminal pane', () => {
    useAppStore.getState().handleNotificationTarget({
      workspaceId: 'ws-1',
      taskId: 't-100',
      view: 'board',
    });
    expect(useAppStore.getState().activeView).toBe('board');
    expect(useAppStore.getState().selectedTaskId).toBe('t-100');

    useAppStore.getState().handleNotificationTarget({
      workspaceId: 'ws-1',
      paneId: 'p-rev',
      view: 'panes',
    });
    expect(useAppStore.getState().activeView).toBe('panes');
    expect(useAppStore.getState().focusedPaneId).toBe('p-rev');
  });

  it('localizes approval notices, retires only the matching toast and ignores a replay after acknowledgement', async () => {
    const store = useAppStore;
    store.setState({ locale: 'zh-CN', activeView: 'delivery' });
    const ready: Alert = {
      id: 'a-ready', workspaceId: 'ws-1', kind: 'merge_ready', severity: 'info',
      title: 'Ready to merge: 版本 1.2.3', message: 'Approved by Mira at SHA a1b2c3d4.',
      taskId: 't-100', acknowledged: false, createdAt: '2026-01-01T00:01:00.000Z',
    };
    const other = { ...ready, id: 'a-elsewhere', workspaceId: 'ws-elsewhere', taskId: 't-other' };
    const notify = (alert: Alert) => store.getState().handleWsEvent({
      type: 'alert:created', workspaceId: alert.workspaceId, alert, ts: alert.createdAt,
    });
    notify(ready);
    notify(other);
    expect(store.getState().toasts).toHaveLength(2);
    expect(store.getState().toasts[0]).toMatchObject({
      title: '待合并：版本 1.2.3', description: 'Mira 已批准提交 a1b2c3d4。',
    });
    const ts = '2026-01-01T00:02:00.000Z';
    store.getState().handleWsEvent({ type: 'board:updated', workspaceId: ready.workspaceId, reason: 'task_updated',
      taskId: ready.taskId, ts, task: makeTask({ id: 't-100', status: 'done', mergedSha: 'b'.repeat(40), updatedAt: ts }) as Task });
    expect(store.getState().toasts.map(t => t.alert?.id)).toEqual([other.id]);
    const acknowledged = { ...ready, acknowledged: true, acknowledgedAt: ts };
    store.getState().handleWsEvent({ type: 'alert:updated', workspaceId: ready.workspaceId, alert: acknowledged, ts });
    notify(ready);
    expect(store.getState().alerts.find(a => a.id === ready.id)).toEqual(acknowledged);
    expect(store.getState().workspaceSummaries[ready.workspaceId]?.unackedAlertCount).toBe(0);
    expect(store.getState().toasts.map(t => t.alert?.id)).toEqual([other.id]);
    vi.spyOn(apiClient, 'ackAlert').mockResolvedValue({ alert: { ...other, acknowledged: true, acknowledgedAt: ts } });
    await store.getState().ackAlert(other.id, other.workspaceId);
    expect(store.getState().toasts).toHaveLength(0);
    notify({ ...ready, id: 'late-created' });
    expect(store.getState().workspaceSummaries[ready.workspaceId]?.unackedAlertCount).toBe(0);
    expect(store.getState().toasts).toHaveLength(0);
  });

  it('dispatches Electron notifications with target for merge_ready, alert kinds, and waiting_input', () => {
    const showNotification = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis, 'window', {
      value: {
        twentyFourHours: {
          platform: 'linux',
          showNotification,
        },
        setTimeout: globalThis.setTimeout.bind(globalThis),
      },
      configurable: true,
      writable: true,
    });

    // 1. board:updated transitioning task to ready triggers merge_ready notification
    useAppStore.getState().handleWsEvent({
      type: 'board:updated',
      workspaceId: 'ws-1',
      reason: 'task_updated',
      taskId: 't-100',
      task: makeTask({
        id: 't-100',
        seq: 7,
        status: 'ready',
        title: 'Ship Wave 3',
        conclusion: 'All checks passed cleanly',
      }) as Task,
      ts: '2026-01-01T00:05:00.000Z',
    });

    expect(showNotification).toHaveBeenCalledWith(
      'Ready to Merge: #7 Ship Wave 3',
      'All checks passed cleanly',
      { workspaceId: 'ws-1', taskId: 't-100', view: 'board' },
    );

    // 2. alert:created for review_escalated triggers notification with taskId target
    const escAlert: Alert = {
      id: 'al-esc-1',
      workspaceId: 'ws-1',
      kind: 'review_escalated',
      severity: 'warning',
      title: 'Review Escalated',
      message: 'Reached max rounds on #7',
      taskId: 't-100',
      acknowledged: false,
      createdAt: '2026-01-01T00:06:00.000Z',
    };
    useAppStore.getState().handleWsEvent({
      type: 'alert:created',
      workspaceId: 'ws-1',
      alert: escAlert,
      ts: '2026-01-01T00:06:00.000Z',
    });

    expect(showNotification).toHaveBeenCalledWith(
      'Review Escalated',
      'Reached max rounds on #7',
      { workspaceId: 'ws-1', taskId: 't-100', paneId: undefined, view: 'board' },
    );

    // 3. pty:status transitioning to waiting_input triggers notification with paneId target
    useAppStore.getState().handleWsEvent({
      type: 'pty:status',
      workspaceId: 'ws-1',
      paneId: 'p-dev',
      state: makePaneRuntime({
        paneId: 'p-dev',
        name: 'Dev',
        status: 'waiting_input',
        statusDetail: 'Awaiting approval for migration',
      }),
      ts: '2026-01-01T00:07:00.000Z',
    });

    expect(showNotification).toHaveBeenCalledWith(
      'Dev waiting for input',
      'Awaiting approval for migration',
      { workspaceId: 'ws-1', paneId: 'p-dev', view: 'panes' },
    );
  });

  it('falls back to browser Notification API when Electron bridge is absent and handles onclick deep-link', () => {
    const createdInstances: Array<{
      title: string;
      options?: NotificationOptions;
      onclick: (() => void) | null;
      close: ReturnType<typeof vi.fn>;
    }> = [];

    class FakeNotification {
      static permission: NotificationPermission = 'granted';
      title: string;
      options?: NotificationOptions;
      onclick: (() => void) | null = null;
      close = vi.fn();

      constructor(title: string, options?: NotificationOptions) {
        this.title = title;
        this.options = options;
        createdInstances.push(this);
      }
    }

    Object.defineProperty(globalThis, 'window', {
      value: {
        focus: vi.fn(),
        setTimeout: globalThis.setTimeout.bind(globalThis),
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'Notification', {
      value: FakeNotification,
      configurable: true,
      writable: true,
    });

    useAppStore.getState().handleWsEvent({
      type: 'alert:created',
      workspaceId: 'ws-1',
      alert: {
        id: 'al-stalled-1',
        workspaceId: 'ws-1',
        kind: 'pane_stalled',
        severity: 'warning',
        title: 'Pane Stalled',
        message: 'Review A produced no output for 10m',
        paneId: 'p-rev',
        acknowledged: false,
        createdAt: '2026-01-01T00:10:00.000Z',
      },
      ts: '2026-01-01T00:10:00.000Z',
    });

    expect(createdInstances).toHaveLength(1);
    expect(createdInstances[0].title).toBe('Pane Stalled');
    expect(createdInstances[0].options?.body).toBe('Review A produced no output for 10m');

    // Simulate user clicking the browser notification -> jumps directly to pane
    useAppStore.setState({ activeView: 'settings', focusedPaneId: 'p-dev' });
    createdInstances[0].onclick?.();
    expect(useAppStore.getState().activeView).toBe('panes');
    expect(useAppStore.getState().focusedPaneId).toBe('p-rev');
    expect(createdInstances[0].close).toHaveBeenCalledTimes(1);
  });

  it('handles cross-workspace notifications (waiting_input, blocked transitions, ready, alerts) and updates summaries without polluting active workspace display', () => {
    const showNotification = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis, 'window', {
      value: {
        twentyFourHours: {
          platform: 'linux',
          showNotification,
        },
        setTimeout: globalThis.setTimeout.bind(globalThis),
      },
      configurable: true,
      writable: true,
    });

    const initialPanes = useAppStore.getState().panes;
    const initialTasks = useAppStore.getState().tasks;
    useAppStore.setState({
      workspaceSummaries: {
        'ws-1': { runningPaneCount: 1, openTaskCount: 1, readyTaskCount: 0, enabledPatrolCount: 0 },
        'ws-bg': {
          runningPaneCount: 1,
          openTaskCount: 1,
          readyTaskCount: 0,
          enabledPatrolCount: 0,
          panes: [
            makePaneRuntime({
              paneId: 'bg-dev',
              workspaceId: 'ws-bg',
              name: 'BG Dev',
              status: 'working',
            }),
          ],
        },
      },
    });

    // 1. Cross-workspace pty:status -> waiting_input notifies once on transition; repeated event does not duplicate
    useAppStore.getState().handleWsEvent({
      type: 'pty:status',
      workspaceId: 'ws-bg',
      paneId: 'bg-dev',
      state: makePaneRuntime({
        paneId: 'bg-dev',
        workspaceId: 'ws-bg',
        name: 'BG Dev',
        status: 'waiting_input',
        statusDetail: 'Confirm rebase?',
      }),
      ts: '2026-01-01T00:11:00.000Z',
    });
    useAppStore.getState().handleWsEvent({
      type: 'pty:status',
      workspaceId: 'ws-bg',
      paneId: 'bg-dev',
      state: makePaneRuntime({
        paneId: 'bg-dev',
        workspaceId: 'ws-bg',
        name: 'BG Dev',
        status: 'waiting_input',
        statusDetail: 'Confirm rebase?',
      }),
      ts: '2026-01-01T00:11:05.000Z',
    });

    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenLastCalledWith(
      'BG Dev waiting for input',
      'Confirm rebase?',
      { workspaceId: 'ws-bg', paneId: 'bg-dev', view: 'panes' },
    );

    // 2. Cross-workspace pty:status -> blocked notifies once on transition; repeated blocked event does not re-notify
    useAppStore.getState().handleWsEvent({
      type: 'pty:status',
      workspaceId: 'ws-bg',
      paneId: 'bg-dev',
      state: makePaneRuntime({
        paneId: 'bg-dev',
        workspaceId: 'ws-bg',
        name: 'BG Dev',
        status: 'blocked',
        statusDetail: 'Hook reported error',
      }),
      ts: '2026-01-01T00:12:00.000Z',
    });
    useAppStore.getState().handleWsEvent({
      type: 'pty:status',
      workspaceId: 'ws-bg',
      paneId: 'bg-dev',
      state: makePaneRuntime({
        paneId: 'bg-dev',
        workspaceId: 'ws-bg',
        name: 'BG Dev',
        status: 'blocked',
        statusDetail: 'Hook reported error',
      }),
      ts: '2026-01-01T00:12:30.000Z',
    });

    expect(showNotification).toHaveBeenCalledTimes(2);
    expect(showNotification).toHaveBeenLastCalledWith(
      'BG Dev is blocked',
      'Hook reported error',
      { workspaceId: 'ws-bg', paneId: 'bg-dev', view: 'panes' },
    );

    // 3. Cross-workspace board:updated incrementally updates openTaskCount/readyTaskCount and notifies on ready
    useAppStore.getState().handleWsEvent({
      type: 'board:updated',
      workspaceId: 'ws-bg',
      reason: 'task_created',
      taskId: 'bg-t-2',
      task: makeTask({
        id: 'bg-t-2',
        workspaceId: 'ws-bg',
        seq: 12,
        status: 'active',
        title: 'Background Feature',
      }) as Task,
      ts: '2026-01-01T00:13:00.000Z',
    });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']).toMatchObject({
      openTaskCount: 2,
      readyTaskCount: 0,
    });

    useAppStore.getState().handleWsEvent({
      type: 'board:updated',
      workspaceId: 'ws-bg',
      reason: 'task_updated',
      taskId: 'bg-t-2',
      task: makeTask({
        id: 'bg-t-2',
        workspaceId: 'ws-bg',
        seq: 12,
        status: 'ready',
        title: 'Background Feature',
        conclusion: 'Ready for merge',
      }) as Task,
      ts: '2026-01-01T00:14:00.000Z',
    });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']).toMatchObject({
      openTaskCount: 2,
      readyTaskCount: 1,
    });
    expect(showNotification).toHaveBeenCalledTimes(3);
    expect(showNotification).toHaveBeenLastCalledWith(
      'Ready to Merge: #12 Background Feature',
      'Ready for merge',
      { workspaceId: 'ws-bg', taskId: 'bg-t-2', view: 'board' },
    );

    // Merging background task decrements both openTaskCount and readyTaskCount cleanly
    useAppStore.getState().handleWsEvent({
      type: 'board:updated',
      workspaceId: 'ws-bg',
      reason: 'task_merged',
      taskId: 'bg-t-2',
      task: makeTask({
        id: 'bg-t-2',
        workspaceId: 'ws-bg',
        seq: 12,
        status: 'done',
        title: 'Background Feature',
      }) as Task,
      ts: '2026-01-01T00:14:30.000Z',
    });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']).toMatchObject({
      openTaskCount: 1,
      readyTaskCount: 0,
    });

    for (const workspaceId of ['ws-1', 'ws-bg']) {
      const externalPr = makeTask({
        id: `${workspaceId}-pr`, workspaceId, status: 'review', title: 'Contributor patch',
        metadata: { externalPr: { repo: 'Owner/Repo', number: 12, url: 'https://github.com/Owner/Repo/pull/12' } },
      }) as Task;
      useAppStore.getState().handleWsEvent({
        type: 'board:updated', workspaceId, reason: 'task_created', taskId: externalPr.id, task: externalPr,
        ts: '2026-01-01T00:14:31.000Z',
      });
      useAppStore.getState().handleWsEvent({
        type: 'board:updated', workspaceId, reason: 'task_updated', taskId: externalPr.id,
        task: { ...externalPr, status: 'ready' }, ts: '2026-01-01T00:14:32.000Z',
      });
      expect(useAppStore.getState().workspaceSummaries[workspaceId]?.readyTaskCount).toBe(0);
      expect(showNotification).toHaveBeenCalledTimes(3);
      useAppStore.getState().handleWsEvent({
        type: 'board:updated', workspaceId, reason: 'task_deleted', taskId: externalPr.id,
        ts: '2026-01-01T00:14:33.000Z',
      });
    }

    // 4. Cross-workspace alert:created updates summary unread count + notifies, alert:updated acks it
    const bgAlert: Alert = {
      id: 'al-bg-1',
      workspaceId: 'ws-bg',
      kind: 'pane_stalled',
      severity: 'warning',
      title: 'BG Pane Stalled',
      message: 'No output for 10m in ws-bg',
      paneId: 'bg-dev',
      acknowledged: false,
      createdAt: '2026-01-01T00:15:00.000Z',
    };
    useAppStore.getState().handleWsEvent({
      type: 'alert:created',
      workspaceId: 'ws-bg',
      alert: bgAlert,
      ts: '2026-01-01T00:15:00.000Z',
    });
    expect(showNotification).toHaveBeenCalledTimes(4);
    expect(showNotification).toHaveBeenLastCalledWith(
      'BG Pane Stalled',
      'No output for 10m in ws-bg',
      { workspaceId: 'ws-bg', taskId: undefined, paneId: 'bg-dev', view: 'panes' },
    );
    expect(useAppStore.getState().workspaceSummaries['ws-bg']?.unackedAlertCount).toBe(1);
    expect(
      getGlobalUnackedAlertCount(
        useAppStore.getState().alerts,
        useAppStore.getState().activeWorkspace?.id ?? null,
        useAppStore.getState().workspaceSummaries,
      ),
    ).toBe(1);

    // Active workspace panes, tasks, and alerts must remain completely untouched
    expect(useAppStore.getState().panes).toEqual(initialPanes);
    expect(useAppStore.getState().tasks).toEqual(initialTasks);
    expect(useAppStore.getState().alerts).toEqual([]);

    // Acknowledging background alert drops summary & global count back to 0
    useAppStore.getState().handleWsEvent({
      type: 'alert:updated',
      workspaceId: 'ws-bg',
      alert: { ...bgAlert, acknowledged: true, acknowledgedAt: '2026-01-01T00:16:00.000Z' },
      ts: '2026-01-01T00:16:00.000Z',
    });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']?.unackedAlertCount).toBe(0);
    expect(
      getGlobalUnackedAlertCount(
        useAppStore.getState().alerts,
        useAppStore.getState().activeWorkspace?.id ?? null,
        useAppStore.getState().workspaceSummaries,
      ),
    ).toBe(0);
  });

  it('keeps unvisited background workspace counts accurate via server refresh without guessed deltas and prunes stale tracked tasks', async () => {
    const activeWs: WorkspaceConfig = {
      ...makeWorkspace([
        { id: 'act-dev', workspaceId: 'ws-active', name: 'Active Dev', role: 'dev', adapterId: 'claude', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0 },
      ]),
      id: 'ws-active',
      name: 'active-repo',
    };
    const bgWs: WorkspaceConfig = {
      ...makeWorkspace([
        { id: 'bg-dev', workspaceId: 'ws-bg', name: 'BG Dev', role: 'dev', adapterId: 'claude', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0 },
      ]),
      id: 'ws-bg',
      name: 'bg-repo',
    };

    const listSpy = vi.spyOn(apiClient, 'listWorkspaces');
    useAppStore.setState({
      activeWorkspaceId: 'ws-active',
      activeWorkspace: activeWs,
      workspaces: [activeWs, bgWs],
      workspaceSummaries: {
        'ws-active': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
        'ws-bg': { runningPaneCount: 1, openTaskCount: 1, readyTaskCount: 1, enabledPatrolCount: 0 },
      },
      panes: [],
      tasks: [],
      alerts: [],
    });

    // 1. Priority edit on already-ready unvisited task must NOT drift 1/1 -> 2/2; syncs from server
    listSpy.mockResolvedValueOnce({
      workspaces: [activeWs, bgWs],
      summaries: {
        'ws-active': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
        'ws-bg': { runningPaneCount: 1, openTaskCount: 1, readyTaskCount: 1, enabledPatrolCount: 0 },
      },
    });
    useAppStore.getState().handleWsEvent({
      type: 'board:updated',
      workspaceId: 'ws-bg',
      reason: 'task_updated',
      taskId: 'bg-ready-1',
      task: makeTask({
        id: 'bg-ready-1',
        workspaceId: 'ws-bg',
        status: 'ready',
        priority: 'urgent',
        title: 'Already Ready Task',
      }) as Task,
      ts: '2026-01-01T00:20:00.000Z',
    });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']).toMatchObject({
      openTaskCount: 1,
      readyTaskCount: 1,
    });
    await vi.waitFor(() => expect(listSpy).toHaveBeenCalledTimes(1), { interval: 5 });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']).toMatchObject({
      openTaskCount: 1,
      readyTaskCount: 1,
    });

    // 2. Archiving an unvisited ready task must NOT leave readyTaskCount stuck at 1
    listSpy.mockResolvedValueOnce({
      workspaces: [activeWs, bgWs],
      summaries: {
        'ws-active': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
        'ws-bg': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
      },
    });
    useAppStore.getState().handleWsEvent({
      type: 'board:updated',
      workspaceId: 'ws-bg',
      reason: 'task_updated',
      taskId: 'bg-ready-1',
      task: makeTask({
        id: 'bg-ready-1',
        workspaceId: 'ws-bg',
        status: 'ready',
        archived: true,
        title: 'Already Ready Task',
      }) as Task,
      ts: '2026-01-01T00:21:00.000Z',
    });
    await vi.waitFor(() => {
      expect(useAppStore.getState().workspaceSummaries['ws-bg']).toMatchObject({
        openTaskCount: 0,
        readyTaskCount: 0,
      });
    }, { interval: 5 });

    // 3. Back-to-back unsynced archive + unarchive before first refresh settles must NOT drift to 2/2
    useAppStore.setState({
      workspaceSummaries: {
        ...useAppStore.getState().workspaceSummaries,
        'ws-bg': { runningPaneCount: 1, openTaskCount: 1, readyTaskCount: 1, enabledPatrolCount: 0 },
      },
    });
    let resolveFirst!: (val: { workspaces: WorkspaceConfig[]; summaries: Record<string, { runningPaneCount: number; openTaskCount: number; readyTaskCount: number; enabledPatrolCount: number }> }) => void;
    let resolveSecond!: (val: { workspaces: WorkspaceConfig[]; summaries: Record<string, { runningPaneCount: number; openTaskCount: number; readyTaskCount: number; enabledPatrolCount: number }> }) => void;
    listSpy.mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }));
    listSpy.mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));

    useAppStore.getState().handleWsEvent({
      type: 'board:updated',
      workspaceId: 'ws-bg',
      reason: 'task_updated',
      taskId: 'bg-race-1',
      task: makeTask({ id: 'bg-race-1', workspaceId: 'ws-bg', status: 'ready', archived: true }) as Task,
      ts: '2026-01-01T00:22:00.000Z',
    });
    useAppStore.getState().handleWsEvent({
      type: 'board:updated',
      workspaceId: 'ws-bg',
      reason: 'task_updated',
      taskId: 'bg-race-1',
      task: makeTask({ id: 'bg-race-1', workspaceId: 'ws-bg', status: 'ready', archived: false }) as Task,
      ts: '2026-01-01T00:22:01.000Z',
    });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']).toMatchObject({
      openTaskCount: 1,
      readyTaskCount: 1,
    });
    resolveFirst({
      workspaces: [activeWs, bgWs],
      summaries: { 'ws-bg': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 } },
    });
    resolveSecond({
      workspaces: [activeWs, bgWs],
      summaries: { 'ws-bg': { runningPaneCount: 1, openTaskCount: 1, readyTaskCount: 1, enabledPatrolCount: 0 } },
    });
    await vi.waitFor(() => expect(listSpy).toHaveBeenCalledTimes(4), { interval: 5 });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']).toMatchObject({
      openTaskCount: 1,
      readyTaskCount: 1,
    });

    // 4. Refresh / reconnect prunes stale tracked background tasks so later updates fetch authoritative counts
    useAppStore.getState().handleWsEvent({
      type: 'board:updated',
      workspaceId: 'ws-bg',
      reason: 'task_created',
      taskId: 'bg-stale-1',
      task: makeTask({ id: 'bg-stale-1', workspaceId: 'ws-bg', status: 'active' }) as Task,
      ts: '2026-01-01T00:23:00.000Z',
    });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']).toMatchObject({
      openTaskCount: 2,
      readyTaskCount: 1,
    });

    // Simulate list refresh after missed offline archive of bg-stale-1 (server says open=1, ready=1)
    listSpy.mockResolvedValueOnce({
      workspaces: [activeWs, bgWs],
      summaries: { 'ws-bg': { runningPaneCount: 1, openTaskCount: 1, readyTaskCount: 1, enabledPatrolCount: 0 } },
    });
    await useAppStore.getState().refreshWorkspaceSummaries();
    expect(useAppStore.getState().workspaceSummaries['ws-bg']).toMatchObject({
      openTaskCount: 1,
      readyTaskCount: 1,
    });

    // Updating already-archived bg-stale-1 after pruning must NOT subtract 1 from openTaskCount
    listSpy.mockResolvedValueOnce({
      workspaces: [activeWs, bgWs],
      summaries: { 'ws-bg': { runningPaneCount: 1, openTaskCount: 1, readyTaskCount: 1, enabledPatrolCount: 0 } },
    });
    useAppStore.getState().handleWsEvent({
      type: 'board:updated',
      workspaceId: 'ws-bg',
      reason: 'task_updated',
      taskId: 'bg-stale-1',
      task: makeTask({ id: 'bg-stale-1', workspaceId: 'ws-bg', status: 'active', archived: true }) as Task,
      ts: '2026-01-01T00:24:00.000Z',
    });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']).toMatchObject({
      openTaskCount: 1,
      readyTaskCount: 1,
    });
    await vi.waitFor(() => expect(listSpy).toHaveBeenCalledTimes(6), { interval: 5 });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']).toMatchObject({
      openTaskCount: 1,
      readyTaskCount: 1,
    });
  });

  it('hydrates background workspace persisted alerts on cold start and WS reconnect while merging live WS alerts and respecting deletions', async () => {
    const activeWs: WorkspaceConfig = {
      ...makeWorkspace([
        { id: 'act-dev', workspaceId: 'ws-active', name: 'Active Dev', role: 'dev', adapterId: 'claude', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0 },
      ]),
      id: 'ws-active',
      name: 'active-repo',
    };
    const bgWs: WorkspaceConfig = {
      ...makeWorkspace([
        { id: 'bg-dev', workspaceId: 'ws-bg', name: 'BG Dev', role: 'dev', adapterId: 'claude', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0 },
      ]),
      id: 'ws-bg',
      name: 'bg-repo',
    };
    const deletedBgWs: WorkspaceConfig = {
      ...makeWorkspace([
        { id: 'del-dev', workspaceId: 'ws-del', name: 'Del Dev', role: 'dev', adapterId: 'claude', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0 },
      ]),
      id: 'ws-del',
      name: 'del-repo',
    };

    const persistedBgAlert: Alert = {
      id: 'al-bg-persisted',
      workspaceId: 'ws-bg',
      kind: 'pane_stalled',
      severity: 'warning',
      title: 'Persisted BG Stall',
      message: 'Stalled before cold start',
      paneId: 'bg-dev',
      acknowledged: false,
      createdAt: '2026-01-01T00:05:00.000Z',
    };
    const liveBgAlert: Alert = {
      id: 'al-bg-live',
      workspaceId: 'ws-bg',
      kind: 'pane_crashed',
      severity: 'critical',
      title: 'Live BG Crash',
      message: 'Arrived while hydrating',
      paneId: 'bg-dev',
      acknowledged: false,
      createdAt: '2026-01-01T00:06:00.000Z',
    };
    const activeAlert: Alert = {
      id: 'al-act-1',
      workspaceId: 'ws-active',
      kind: 'patrol_failed',
      severity: 'warning',
      title: 'Active Alert',
      message: 'Active workspace issue',
      acknowledged: false,
      createdAt: '2026-01-01T00:04:00.000Z',
    };

    const listWorkspacesSpy = vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValueOnce({
      workspaces: [activeWs, bgWs],
      summaries: {
        'ws-active': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
        'ws-bg': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
      },
    });
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockResolvedValue({
      workspace: activeWs,
      panes: [],
      tasks: [],
      handoffs: [],
      patrols: [],
      recentPatrolRuns: [],
      alerts: [activeAlert],
    });

    let resolveBgHydration!: (res: { alerts: Alert[] }) => void;
    const listAlertsSpy = vi.spyOn(apiClient, 'listAlerts').mockImplementationOnce(
      () => new Promise((resolve) => { resolveBgHydration = resolve; }),
    );
    const ackAlertSpy = vi.spyOn(apiClient, 'ackAllAlerts').mockImplementation(async wid => ({
      alerts: (wid === 'ws-active' ? [activeAlert] : useAppStore.getState().workspaceSummaries[wid]?.alerts ?? [])
        .map(alert => ({ ...alert, acknowledged: true })),
    }));

    // 1. Cold start hydrates ws-bg alerts in parallel while merging live WS alerts
    useAppStore.setState({ activeWorkspaceId: 'ws-active', wsStatus: 'connected' });
    await useAppStore.getState().fetchWorkspaces();
    await vi.waitFor(() => expect(listAlertsSpy).toHaveBeenCalledWith('ws-bg'), { interval: 5 });

    // Live WS alert arrives while listAlerts('ws-bg') is still in flight
    useAppStore.getState().handleWsEvent({
      type: 'alert:created',
      workspaceId: 'ws-bg',
      alert: liveBgAlert,
      ts: liveBgAlert.createdAt,
    });
    resolveBgHydration({ alerts: [persistedBgAlert] });

    await vi.waitFor(() => {
      expect(useAppStore.getState().workspaceSummaries['ws-bg']?.unackedAlertCount).toBe(2);
    }, { interval: 5 });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']?.alerts?.map((a) => a.id)).toEqual([
      'al-bg-live',
      'al-bg-persisted',
    ]);
    expect(
      getGlobalUnackedAlertCount(
        useAppStore.getState().alerts,
        useAppStore.getState().activeWorkspace?.id ?? null,
        useAppStore.getState().workspaceSummaries,
      ),
    ).toBe(3);

    // ackAllAlerts acknowledges both active and hydrated background alerts
    await useAppStore.getState().ackAllAlerts();
    expect(ackAlertSpy).toHaveBeenCalledTimes(2);
    expect(
      getGlobalUnackedAlertCount(
        useAppStore.getState().alerts,
        useAppStore.getState().activeWorkspace?.id ?? null,
        useAppStore.getState().workspaceSummaries,
      ),
    ).toBe(0);

    // 2. WS reconnect reconciles offline alert changes and respects deleted workspace guard
    const offlineAlert: Alert = {
      id: 'al-bg-offline',
      workspaceId: 'ws-bg',
      kind: 'pane_stalled',
      severity: 'warning',
      title: 'Offline BG Stall',
      message: 'Occurred during disconnect',
      acknowledged: false,
      createdAt: '2026-01-01T00:15:00.000Z',
    };
    listWorkspacesSpy.mockResolvedValueOnce({
      workspaces: [activeWs, bgWs, deletedBgWs],
      summaries: {
        'ws-active': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
        'ws-bg': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
        'ws-del': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
      },
    });
    let resolveDelHydration!: (res: { alerts: Alert[] }) => void;
    listAlertsSpy.mockImplementation(async (wid) => {
      if (wid === 'ws-bg') {
        return {
          alerts: [
            offlineAlert,
            { ...persistedBgAlert, acknowledged: true, acknowledgedAt: '2026-01-01T00:12:00.000Z' },
          ],
        };
      }
      return new Promise((resolve) => { resolveDelHydration = resolve; });
    });

    useAppStore.getState().setWsStatus('reconnecting');
    useAppStore.getState().setWsStatus('connected');

    await vi.waitFor(() => {
      expect(useAppStore.getState().workspaceSummaries['ws-bg']?.unackedAlertCount).toBe(1);
    }, { interval: 5 });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']?.alerts?.map((a) => a.id)).toEqual([
      'al-bg-offline',
      'al-bg-persisted',
    ]);

    // Delete ws-del while its listAlerts hydration is in flight; late response must NOT resurrect it
    await vi.waitFor(() => expect(resolveDelHydration).toBeTypeOf('function'), { interval: 5 });
    useAppStore.getState().handleWsEvent({
      type: 'workspace:updated',
      workspaceId: 'ws-del',
      action: 'deleted',
      ts: '2026-01-01T00:16:00.000Z',
    });
    resolveDelHydration({
      alerts: [{ ...offlineAlert, id: 'al-del-1', workspaceId: 'ws-del' }],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(useAppStore.getState().workspaceSummaries['ws-del']).toBeUndefined();
  });

  it('computes dual-review verdict progress by headSha, review seats vs Advisor, and workspace reviewMode', () => {
    const tEn = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
      translate('en', key, params);
    const tZh = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
      translate('zh-CN', key, params);

    const dualPanes: PaneConfig[] = [
      { id: 'p-dev', workspaceId: 'ws-1', name: 'Dev', role: 'dev', adapterId: 'claude', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0 },
      { id: 'p-rev-a', workspaceId: 'ws-1', name: 'Review A', role: 'review', adapterId: 'omp', permissionScope: 'read-only', autoRestart: true, persistent: true, order: 1 },
      { id: 'p-rev-b', workspaceId: 'ws-1', name: 'Review B', role: 'review', adapterId: 'agy', permissionScope: 'read-only', autoRestart: true, persistent: true, order: 2 },
    ];
    const dualWithAdvisorPanes: PaneConfig[] = [
      ...dualPanes,
      { id: 'p-adv', workspaceId: 'ws-1', name: 'Advisor', role: 'advisor', adapterId: 'claude', permissionScope: 'read-only', autoRestart: true, persistent: true, order: 3 },
    ];
    const singlePanes: PaneConfig[] = dualPanes.slice(0, 2);

    const revAApproved = {
      round: 1,
      reviewerPaneId: 'p-rev-a',
      decision: 'approved' as const,
      headSha: 'sha111',
      summary: 'Looks good',
      createdAt: '2026-01-01T00:01:00.000Z',
    };
    const revAApprovedAgain = {
      round: 1,
      reviewerPaneId: 'p-rev-a',
      decision: 'approved' as const,
      headSha: 'sha111',
      summary: 'Reconfirmed on same SHA',
      createdAt: '2026-01-01T00:02:00.000Z',
    };
    const revBApprovedSameSha = {
      round: 1,
      reviewerPaneId: 'p-rev-b',
      decision: 'approved' as const,
      headSha: 'sha111',
      summary: 'Verified clean',
      createdAt: '2026-01-01T00:03:00.000Z',
    };
    const revBApprovedNewerSha = {
      round: 1,
      reviewerPaneId: 'p-rev-b',
      decision: 'approved' as const,
      headSha: 'sha222',
      summary: 'Verified on newer commit',
      createdAt: '2026-01-01T00:04:00.000Z',
    };
    const advisorApprovedSameSha = {
      round: 1,
      reviewerPaneId: 'p-adv',
      decision: 'approved' as const,
      headSha: 'sha111',
      summary: 'Advisor final approval',
      createdAt: '2026-01-01T00:05:00.000Z',
    };
    const revBChangesSameSha = {
      round: 1,
      reviewerPaneId: 'p-rev-b',
      decision: 'changes_requested' as const,
      headSha: 'sha111',
      summary: 'Needs tweak',
      createdAt: '2026-01-01T00:03:00.000Z',
    };

    // 1. dual_consensus with 1/2 approved shows pending status (NOT ✓ 1/1 and NOT emerald green)
    const partialEn = summarizeLatestRoundVerdicts([revAApproved], dualPanes, tEn, 'dual_consensus');
    expect(partialEn.label).toBe('1/2 pending');
    expect(partialEn.toneClass).not.toContain('emerald');
    expect(partialEn.tooltip).toContain('R1 Review A: Approved');
    expect(partialEn.tooltip).toContain('R1 Review B: Pending');

    const partialZh = summarizeLatestRoundVerdicts([revAApproved], dualPanes, tZh, 'dual_consensus');
    expect(partialZh.label).toBe('1/2 待其余评审');
    expect(partialZh.tooltip).toContain('R1 Review B: 待评审');

    // Same reviewer approving twice on same SHA still counts as 1/2 pending
    const dedupedPartial = summarizeLatestRoundVerdicts([revAApproved, revAApprovedAgain], dualPanes, tEn, 'dual_consensus');
    expect(dedupedPartial.label).toBe('1/2 pending');
    expect(dedupedPartial.toneClass).not.toContain('emerald');

    // 2. Mixed headSha within same round must NOT merge A(sha111) + B(sha222) into green 2/2
    const mixedSha = summarizeLatestRoundVerdicts([revAApproved, revBApprovedNewerSha], dualPanes, tEn, 'dual_consensus');
    expect(mixedSha.label).toBe('1/2 pending');
    expect(mixedSha.toneClass).not.toContain('emerald');
    expect(mixedSha.tooltip).toContain('R1 Review B: Approved');
    expect(mixedSha.tooltip).toContain('R1 Review A: Pending');
    expect(mixedSha.tooltip).not.toContain('R1 Review A: Approved');

    // 3. Same-SHA 2/2 approved shows full green checkmark
    const fullDual = summarizeLatestRoundVerdicts([revAApproved, revBApprovedSameSha], dualPanes, tEn, 'dual_consensus');
    expect(fullDual.label).toBe('✓ 2/2');
    expect(fullDual.toneClass).toContain('emerald');

    // 4. 2 review panes + Advisor: Advisor never inflates denominator (✓ 2/2, NOT ✓ 3/3)
    const dualWithAdvisorAllApproved = summarizeLatestRoundVerdicts(
      [revAApproved, revBApprovedSameSha, advisorApprovedSameSha],
      dualWithAdvisorPanes,
      tEn,
      'advisor_synthesizes',
    );
    expect(dualWithAdvisorAllApproved.label).toBe('✓ 2/2');
    expect(dualWithAdvisorAllApproved.toneClass).toContain('emerald');
    expect(dualWithAdvisorAllApproved.tooltip).toContain('R1 Advisor: Approved');

    // Under advisor_synthesizes, Advisor final approval turns approved green even with 1/2 or overruled changes_requested
    const advisorFinalOnPartial = summarizeLatestRoundVerdicts(
      [revAApproved, advisorApprovedSameSha],
      dualWithAdvisorPanes,
      tEn,
      'advisor_synthesizes',
    );
    expect(advisorFinalOnPartial.label).toBe('✓ 1/2');
    expect(advisorFinalOnPartial.toneClass).toContain('emerald');
    expect(advisorFinalOnPartial.tooltip).not.toContain('Pending');

    const advisorOverrulesChanges = summarizeLatestRoundVerdicts(
      [revAApproved, revBChangesSameSha, advisorApprovedSameSha],
      dualWithAdvisorPanes,
      tEn,
      'advisor_synthesizes',
    );
    expect(advisorOverrulesChanges.label).toBe('✓ 1/2');
    expect(advisorOverrulesChanges.toneClass).toContain('emerald');

    // Under dual_consensus, Advisor approval must NOT bypass a missing review seat or inflate denominator
    const advisorCannotBypassDual = summarizeLatestRoundVerdicts(
      [revAApproved, advisorApprovedSameSha],
      dualWithAdvisorPanes,
      tEn,
      'dual_consensus',
    );
    expect(advisorCannotBypassDual.label).toBe('1/2 pending');
    expect(advisorCannotBypassDual.toneClass).not.toContain('emerald');

    // 5. reviewMode: 'single' with 2 review panes matches daemon gate (1 approval -> ✓ 1/1 green)
    const singleModeWithTwoPanes = summarizeLatestRoundVerdicts([revAApproved], dualPanes, tEn, 'single');
    expect(singleModeWithTwoPanes.label).toBe('✓ 1/1');
    expect(singleModeWithTwoPanes.toneClass).toContain('emerald');
    expect(singleModeWithTwoPanes.tooltip).not.toContain('Pending');

    // Single review pane preserves existing ✓ 1/1 green behavior unchanged
    const singleOk = summarizeLatestRoundVerdicts([revAApproved], singlePanes, tEn, 'single');
    expect(singleOk.label).toBe('✓ 1/1');
    expect(singleOk.toneClass).toContain('emerald');

    // 6. Late old-SHA verdict must NOT regress activeSha back to SHA1 to forge green ✓ 2/2
    const revAApprovedSha2 = {
      round: 1,
      reviewerPaneId: 'p-rev-a',
      decision: 'approved' as const,
      headSha: 'sha222',
      summary: 'Approved newer SHA2',
      createdAt: '2026-01-01T00:02:00.000Z',
    };
    const revBLateOldSha1 = {
      round: 1,
      reviewerPaneId: 'p-rev-b',
      decision: 'approved' as const,
      headSha: 'sha111',
      summary: 'Late approval on older SHA1',
      createdAt: '2026-01-01T00:03:00.000Z',
    };
    const lateOldSha = summarizeLatestRoundVerdicts(
      [revAApproved, revAApprovedSha2, revBLateOldSha1],
      dualPanes,
      tEn,
      'dual_consensus',
    );
    expect(lateOldSha.label).toBe('1/2 pending');
    expect(lateOldSha.toneClass).not.toContain('emerald');
    expect(lateOldSha.tooltip).toContain('R1 Review A: Approved');
    expect(lateOldSha.tooltip).toContain('R1 Review B: Pending');

    // 7. Re-entered review round (R2 handoff > R1 verdicts) or newer HEAD shows 0/2 pending, NOT stale R1 green
    const awaitingR2 = summarizeLatestRoundVerdicts(
      [revAApproved, revBApprovedSameSha],
      dualPanes,
      tEn,
      'dual_consensus',
      { taskStatus: 'review', activeReviewRequestRound: 2, currentHeadSha: 'sha111' },
    );
    expect(awaitingR2.label).toBe('0/2 pending');
    expect(awaitingR2.toneClass).not.toContain('emerald');
    expect(awaitingR2.tooltip).toContain('R2 Review A: Pending');
    expect(awaitingR2.tooltip).toContain('R2 Review B: Pending');

    const awaitingNewVerifiedSha = summarizeLatestRoundVerdicts(
      [revAApproved, revBApprovedSameSha],
      dualPanes,
      tEn,
      'dual_consensus',
      { taskStatus: 'review', currentHeadSha: 'sha222' },
    );
    expect(awaitingNewVerifiedSha.label).toBe('0/2 pending');
    expect(awaitingNewVerifiedSha.toneClass).not.toContain('emerald');
    const oldVerification = summarizeLatestRoundVerdicts([revAApprovedSha2, revBLateOldSha1], dualPanes, tEn, 'dual_consensus', {
      taskStatus: 'review', currentHeadSha: 'sha222',
    });
    expect(oldVerification.label).toBe('1/2 pending');

    // Ready task with matching R1 approvals keeps green ✓ 2/2 even if an older or newer field is passed
    const stillReady = summarizeLatestRoundVerdicts(
      [revAApproved, revBApprovedSameSha],
      dualPanes,
      tEn,
      'dual_consensus',
      { taskStatus: 'ready', activeReviewRequestRound: 2 },
    );
    expect(stillReady.label).toBe('✓ 2/2');
    expect(stillReady.toneClass).toContain('emerald');
  });

  it('prevents startup baseline fabrication before listWorkspaces resolves and isolates events when no workspace is selected', async () => {
    const wsA: WorkspaceConfig = {
      ...makeWorkspace([
        { id: 'a-dev', workspaceId: 'ws-a', name: 'A Dev', role: 'dev', adapterId: 'claude', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0 },
      ]),
      id: 'ws-a',
      name: 'repo-a',
    };
    const wsB: WorkspaceConfig = {
      ...makeWorkspace([
        { id: 'b-dev', workspaceId: 'ws-b', name: 'B Dev', role: 'dev', adapterId: 'claude', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0 },
      ]),
      id: 'ws-b',
      name: 'repo-b',
    };

    // Start with NO selected workspace and NO loaded summary baseline
    useAppStore.setState({
      activeWorkspaceId: null,
      activeWorkspace: null,
      workspaces: [],
      workspaceSummaries: {},
      panes: [],
      tasks: [],
      alerts: [],
    });

    const listSpy = vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({
      workspaces: [wsA, wsB],
      summaries: {
        'ws-a': { runningPaneCount: 1, openTaskCount: 3, readyTaskCount: 1, enabledPatrolCount: 0 },
        'ws-b': { runningPaneCount: 1, openTaskCount: 6, readyTaskCount: 2, enabledPatrolCount: 0 },
      },
    });
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockResolvedValue({
      workspace: wsA,
      panes: [],
      tasks: [],
      handoffs: [],
      patrols: [],
      recentPatrolRuns: [],
      alerts: [],
    });
    vi.spyOn(apiClient, 'listAlerts').mockResolvedValue({ alerts: [] });

    // A pty:status arrives before listWorkspaces -> creates only a synthetic pane summary (not a task baseline)
    useAppStore.getState().handleWsEvent({
      type: 'pty:status',
      workspaceId: 'ws-b',
      paneId: 'b-dev',
      state: makePaneRuntime({ paneId: 'b-dev', workspaceId: 'ws-b', status: 'working' }),
      ts: '2026-01-01T00:01:00.000Z',
    });

    // Cross-workspace board:updated & alert:created while activeWorkspaceId === null must NOT pollute display arrays
    useAppStore.getState().handleWsEvent({
      type: 'board:updated',
      workspaceId: 'ws-a',
      reason: 'task_created',
      taskId: 'ta-1',
      task: makeTask({ id: 'ta-1', workspaceId: 'ws-a', status: 'inbox' }) as Task,
      ts: '2026-01-01T00:01:01.000Z',
    });
    useAppStore.getState().handleWsEvent({
      type: 'board:updated',
      workspaceId: 'ws-b',
      reason: 'task_created',
      taskId: 'tb-1',
      task: makeTask({ id: 'tb-1', workspaceId: 'ws-b', status: 'active' }) as Task,
      ts: '2026-01-01T00:01:02.000Z',
    });
    useAppStore.getState().handleWsEvent({
      type: 'alert:created',
      workspaceId: 'ws-b',
      alert: {
        id: 'al-b-early',
        workspaceId: 'ws-b',
        kind: 'pane_stalled',
        severity: 'warning',
        title: 'Early BG Alert',
        message: 'Before selection',
        acknowledged: false,
        createdAt: '2026-01-01T00:01:03.000Z',
      },
      ts: '2026-01-01T00:01:03.000Z',
    });

    expect(useAppStore.getState().tasks).toEqual([]);
    expect(useAppStore.getState().alerts).toEqual([]);

    // Authoritative listWorkspaces baseline (6/2) must NOT be clobbered by a fabricated 1/0 count
    await vi.waitFor(() => {
      expect(useAppStore.getState().workspaceSummaries['ws-b']).toMatchObject({
        openTaskCount: 6,
        readyTaskCount: 2,
      });
    }, { interval: 5 });
    expect(listSpy).toHaveBeenCalled();
  });

  it('retains all unacked alerts beyond 100-item window and keeps badge count, ackAllAlerts, and out-of-cache acks consistent', async () => {
    const activeWs: WorkspaceConfig = {
      ...makeWorkspace([
        { id: 'act-dev', workspaceId: 'ws-active', name: 'Active Dev', role: 'dev', adapterId: 'claude', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0 },
      ]),
      id: 'ws-active',
      name: 'active-repo',
    };
    const bgWs: WorkspaceConfig = {
      ...makeWorkspace([
        { id: 'bg-dev', workspaceId: 'ws-bg', name: 'BG Dev', role: 'dev', adapterId: 'claude', permissionScope: 'workspace-write', autoRestart: true, persistent: true, order: 0 },
      ]),
      id: 'ws-bg',
      name: 'bg-repo',
    };

    const makeIndexedAlert = (i: number, acknowledged: boolean): Alert => ({
      id: `al-bg-${String(i).padStart(3, '0')}`,
      workspaceId: 'ws-bg',
      kind: 'pane_stalled',
      severity: 'warning',
      title: `Alert ${i}`,
      message: `Message ${i}`,
      acknowledged,
      ...(acknowledged ? { acknowledgedAt: '2026-01-01T02:00:00.000Z' } : {}),
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    });

    useAppStore.setState({
      activeWorkspaceId: 'ws-active',
      activeWorkspace: activeWs,
      workspaces: [activeWs, bgWs],
      workspaceSummaries: {
        'ws-active': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
        'ws-bg': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
      },
      alerts: [],
    });

    // 1. 105 unacked live alerts in ws-bg must ALL be retained so badge and ackAllAlerts stay 100% consistent
    for (let i = 1; i <= 105; i++) {
      const alert = makeIndexedAlert(i, false);
      useAppStore.getState().handleWsEvent({
        type: 'alert:created',
        workspaceId: 'ws-bg',
        alert,
        ts: alert.createdAt,
      });
    }
    expect(useAppStore.getState().workspaceSummaries['ws-bg']?.unackedAlertCount).toBe(105);
    expect(useAppStore.getState().workspaceSummaries['ws-bg']?.alerts).toHaveLength(105);
    expect(
      getGlobalUnackedAlertCount(
        useAppStore.getState().alerts,
        'ws-active',
        useAppStore.getState().workspaceSummaries,
      ),
    ).toBe(105);

    const ackSpy = vi.spyOn(apiClient, 'ackAllAlerts').mockImplementation(async wid => ({
      alerts: (useAppStore.getState().workspaceSummaries[wid]?.alerts ?? []).map(alert => ({ ...alert, acknowledged: true })),
    }));
    await useAppStore.getState().ackAllAlerts();
    expect(ackSpy).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().workspaceSummaries['ws-bg']?.unackedAlertCount).toBe(0);
    expect(
      getGlobalUnackedAlertCount(
        useAppStore.getState().alerts,
        'ws-active',
        useAppStore.getState().workspaceSummaries,
      ),
    ).toBe(0);

    // 2. 100 newer acked + 2 older unacked alerts: unacked alerts are never dropped by 100-item trim
    const olderUnacked = [makeIndexedAlert(1, false), makeIndexedAlert(2, false)];
    const newerAcked = Array.from({ length: 100 }, (_, idx) => makeIndexedAlert(idx + 3, true));
    vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValueOnce({
      workspaces: [activeWs, bgWs],
      summaries: {
        'ws-active': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
        'ws-bg': { runningPaneCount: 1, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0 },
      },
    });
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockResolvedValueOnce({
      workspace: activeWs,
      panes: [],
      tasks: [],
      handoffs: [],
      patrols: [],
      recentPatrolRuns: [],
      alerts: [],
    });
    vi.spyOn(apiClient, 'listAlerts').mockResolvedValueOnce({
      alerts: [...newerAcked, ...olderUnacked],
    });
    await useAppStore.getState().fetchWorkspaces();
    await vi.waitFor(() => {
      expect(useAppStore.getState().workspaceSummaries['ws-bg']?.unackedAlertCount).toBe(2);
    }, { interval: 5 });
    const retainedIds = (useAppStore.getState().workspaceSummaries['ws-bg']?.alerts ?? []).map((a) => a.id);
    expect(retainedIds).toHaveLength(100);
    expect(retainedIds).toContain('al-bg-001');
    expect(retainedIds).toContain('al-bg-002');

    // 3. Out-of-cache alert:updated (acknowledged: true) decrements baseCount cleanly when alerts array is already populated
    useAppStore.setState({
      workspaceSummaries: {
        ...useAppStore.getState().workspaceSummaries,
        'ws-bg': {
          runningPaneCount: 1,
          openTaskCount: 0,
          readyTaskCount: 0,
          enabledPatrolCount: 0,
          unackedAlertCount: 1,
          alerts: [makeIndexedAlert(50, true)],
        },
      },
    });
    useAppStore.getState().handleWsEvent({
      type: 'alert:updated',
      workspaceId: 'ws-bg',
      alert: makeIndexedAlert(999, true),
      ts: '2026-01-01T04:00:00.000Z',
    });
    expect(useAppStore.getState().workspaceSummaries['ws-bg']?.unackedAlertCount).toBe(0);
  });
});

describe('getMergeGateDisplayState (skip merge-preview once merged)', () => {
  it('skips merge-preview for unbranched inbox tasks', () => {
    expect(
      getMergeGateDisplayState({
        status: 'inbox',
        branchName: undefined,
        mergedSha: undefined,
      }),
    ).toEqual({
      isUnbranchedInbox: true,
      isAlreadyMerged: false,
      shouldLoadPreview: false,
    });
  });

  it('skips merge-preview once mergedSha is set (preventing 409 on cleaned-up branches)', () => {
    expect(
      getMergeGateDisplayState({
        status: 'done',
        branchName: '24h/cleaned-branch-123',
        mergedSha: 'a1b2c3d4e5f6',
      }),
    ).toEqual({
      isUnbranchedInbox: false,
      isAlreadyMerged: true,
      shouldLoadPreview: false,
    });

    expect(
      getMergeGateDisplayState({
        status: 'done',
        branchName: undefined,
        mergedSha: 'a1b2c3d4e5f6',
      }),
    ).toEqual({
      isUnbranchedInbox: false,
      isAlreadyMerged: true,
      shouldLoadPreview: false,
    });
  });

  it('loads merge-preview for active, review, and ready branched unmerged tasks', () => {
    expect(
      getMergeGateDisplayState({
        status: 'ready',
        branchName: '24h/feature-123',
        mergedSha: undefined,
      }),
    ).toEqual({
      isUnbranchedInbox: false,
      isAlreadyMerged: false,
      shouldLoadPreview: true,
    });
  });
});
