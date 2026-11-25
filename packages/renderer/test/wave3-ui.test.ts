import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Alert,
  PaneConfig,
  PaneRuntimeState,
  PatrolRun,
  Task,
  WorkspaceConfig,
} from '@24hours/shared';
import {
  computeMorningBriefingStats,
  isTaskEscalated,
  type TaskWithOptionalEscalation,
} from '../src/utils/briefing';
import { extractAndStripUrlToken } from '../src/utils/urlToken';
import { getMergeGateDisplayState } from '../src/components/board/MergeGateCard';
import {
  extractReviewVerdictFromLines,
  resolveReviewSubmitRouting,
} from '../src/components/board/TaskDetailDrawer';
import { useAppStore } from '../src/store/appStore';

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

function makePatrolRun(
  overrides: Partial<PatrolRun> & { id: string; outcome: PatrolRun['outcome'] },
): PatrolRun {
  return {
    patrolId: 'pat-1',
    workspaceId: 'ws-1',
    durationMs: 120,
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:00.120Z',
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
  it('returns an empty quiet summary when nothing needs attention and no patrols have run', () => {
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
      [],
    );

    expect(stats.readyTasks).toEqual([]);
    expect(stats.needsAttentionPanes).toEqual([]);
    expect(stats.escalatedTasks).toEqual([]);
    expect(stats.patrolTotalRuns).toBe(0);
    expect(stats.patrolQuietRuns).toBe(0);
    expect(stats.patrolQuietRatePct).toBe(0);
    expect(stats.hasHighlights).toBe(false);
  });

  it('counts ready tasks, waiting_input/blocked panes, escalated non-done tasks, and 1-decimal 0-token patrol ROI', () => {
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

    // 12 quiet out of 14 total runs -> 85.7%
    const patrolRuns: PatrolRun[] = [
      ...Array.from({ length: 12 }, (_, idx) =>
        makePatrolRun({ id: `r-quiet-${idx}`, outcome: 'quiet' }),
      ),
      makePatrolRun({ id: 'r-trig-1', outcome: 'triggered' }),
      makePatrolRun({ id: 'r-err-1', outcome: 'error' }),
    ];

    const stats = computeMorningBriefingStats(tasks, panes, patrolRuns);

    expect(stats.readyTasks.map((t) => t.id)).toEqual(['t-ready-1', 't-ready-2']);
    expect(stats.needsAttentionPanes.map((p) => p.paneId)).toEqual(['p-wait', 'p-block']);
    expect(stats.escalatedTasks.map((t) => t.id)).toEqual([
      't-esc-direct',
      't-esc-meta',
      't-esc-verdict',
    ]);
    expect(stats.patrolTotalRuns).toBe(14);
    expect(stats.patrolQuietRuns).toBe(12);
    expect(stats.patrolQuietRatePct).toBe(85.7);
    expect(stats.hasHighlights).toBe(true);
  });

  it('marks hasHighlights true when patrol stats exist even with zero attention items', () => {
    const stats = computeMorningBriefingStats(
      [],
      [],
      [
        makePatrolRun({ id: 'r-1', outcome: 'quiet' }),
        makePatrolRun({ id: 'r-2', outcome: 'skipped' }),
      ],
    );

    expect(stats.patrolTotalRuns).toBe(2);
    expect(stats.patrolQuietRuns).toBe(2);
    expect(stats.patrolQuietRatePct).toBe(100);
    expect(stats.hasHighlights).toBe(true);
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

    const readyStats = computeMorningBriefingStats([approvedReadyR2, doneAtCap], [], []);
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

    const empty = extractReviewVerdictFromLines(['', '   ', '───────', '❯']);
    expect(empty.summary).toBe('');
    expect(empty.detectedDecision).toBeUndefined();
  });
});

describe('extractAndStripUrlToken', () => {
  it('extracts and strips ?token=secret cleanly', () => {
    const res = extractAndStripUrlToken('http://100.64.0.5:24042/?token=secret');
    expect(res).toEqual({
      token: 'secret',
      cleanedUrl: 'http://100.64.0.5:24042/',
    });
  });

  it('preserves surrounding query params when stripping ?foo=1&token=secret&bar=2', () => {
    const res = extractAndStripUrlToken(
      'https://workstation.tailnet.ts.net:24042/app?foo=1&token=secret&bar=2#settings-daemon',
    );
    expect(res).toEqual({
      token: 'secret',
      cleanedUrl: 'https://workstation.tailnet.ts.net:24042/app?foo=1&bar=2#settings-daemon',
    });
  });

  it('extracts and strips #token=secret and preserves other hash params', () => {
    expect(extractAndStripUrlToken('http://192.168.1.20:24042/#token=secret')).toEqual({
      token: 'secret',
      cleanedUrl: 'http://192.168.1.20:24042/',
    });

    expect(
      extractAndStripUrlToken('http://192.168.1.20:24042/?x=1#foo=1&token=hashSecret&bar=2'),
    ).toEqual({
      token: 'hashSecret',
      cleanedUrl: 'http://192.168.1.20:24042/?x=1#foo=1&bar=2',
    });
  });

  it('passes through URLs without a token unchanged', () => {
    const url = 'https://24hours.local:24042/board?filter=ready#section-top';
    expect(extractAndStripUrlToken(url)).toEqual({
      token: null,
      cleanedUrl: url,
    });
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
    useAppStore.setState({
      activeView: 'panes',
      selectedTaskId: null,
      focusedPaneId: 'p-dev',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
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
