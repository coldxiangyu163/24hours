import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  feedbackIdForRequest,
  HANDOFF_WITHDRAWN_REASON,
  KANBAN_COLUMNS,
  type Alert,
  type HandoffEvent,
  type PaneConfig,
  type PaneRuntimeState,
  type PatrolConfig,
  type Task,
  type WorkspaceConfig,
  type WorkspaceSnapshotResponse,
  type WorkspaceUpdateAction,
} from '@24hours/shared';
import { apiClient, ApiClientError, DaemonApiClient } from '../src/api/client';
import { syncState, upsertHandoffState } from '../src/store/syncRuntime';
import { wsClient } from '../src/api/ws';
import { saveWorkspaceTabOrder } from '../src/components/panes/splitLayout';
import { resolveGlobalAppShortcut } from '../src/App';
import { buildWorkspaceAgentGroups, getWorkspaceAggregateStatus, isWorkspaceExpanded } from '../src/components/layout/SidebarRail';
import { resolveTaskTargetPane } from '../src/components/board/TaskCard';
import { formatStageDelta } from '../src/components/board/TaskDetailDrawer';
import { suggestSmartTabForRole } from '../src/components/settings/SquadSection';
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  isDefaultLocalDaemonUrl,
  resetWorkspaceSync,
  resolveDesktopDaemonTarget,
  useAppStore,
} from '../src/store/appStore';
import {
  formatEnvRecord,
  formatShellArgs,
  parseEnvText,
  parseShellArgs,
} from '../src/utils/args';
import {
  getAdapterBadges,
  normalizeAdapters,
  TASK_STATUS_LABELS,
} from '../src/utils/format';

function makePane(overrides: Partial<PaneConfig> & { id: string; name: string }): PaneConfig {
  return {
    workspaceId: 'ws-1',
    role: 'dev',
    adapterId: 'claude',
    permissionScope: 'workspace-write',
    autoRestart: true,
    persistent: true,
    order: 0,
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

function makePatrol(overrides: Partial<PatrolConfig> & { id: string; name: string }): PatrolConfig {
  return {
    workspaceId: 'ws-1',
    enabled: true,
    kind: 'command',
    intervalSeconds: 300,
    command: 'echo ok',
    createTaskOnTrigger: false,
    wakePaneOnTrigger: true,
    dedupWindowSeconds: 600,
    ...overrides,
  };
}

function makeAlert(overrides: Partial<Alert> & { id: string }): Alert {
  return {
    workspaceId: 'ws-1',
    kind: 'pane_stalled',
    severity: 'warning',
    title: 'Pane stalled',
    message: 'No output for 10m',
    acknowledged: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function resetStore() {
  resetWorkspaceSync();
  useAppStore.setState({
    activeView: 'board',
    activePaneTab: null,
    activeWorkspaceTabId: null,
    workspaceTabOrder: {},
    terminalFontSize: DEFAULT_TERMINAL_FONT_SIZE,
    focusedPaneId: null,
    maximizedPaneId: null,
    selectedTaskId: null,
    splitComparePaneId: null,
    changesDrawerOpen: false,
    newWorkspaceModalOpen: false,
    wsStatus: 'disconnected',
    daemonUrl: useAppStore.getInitialState().daemonUrl,
    authToken: useAppStore.getInitialState().authToken,
    _wsNeedsResync: false,
    activeWorkspaceId: null,
    activeWorkspace: null,
    loadingWorkspaces: false,
    workspaceListError: null,
    loadingSnapshot: false,
    workspaceSummaries: {},
    paneStatusSince: {},
    workspaces: [],
    panes: [],
    tasks: [],
    handoffs: [],
    patrols: [],
    recentPatrolRuns: [],
    alerts: [],
    toasts: [],
  });
}

describe('parseShellArgs & formatShellArgs', () => {
  it('handles empty and whitespace-only inputs', () => {
    expect(parseShellArgs('')).toEqual([]);
    expect(parseShellArgs('   \t\n  ')).toEqual([]);
  });

  it('parses unquoted, single-quoted, double-quoted, and escaped arguments', () => {
    expect(parseShellArgs('--sandbox --model claude-sonnet')).toEqual([
      '--sandbox',
      '--model',
      'claude-sonnet',
    ]);
    expect(parseShellArgs('--prompt "hello world" --note \'keep "double" quotes\'')).toEqual([
      '--prompt',
      'hello world',
      '--note',
      'keep "double" quotes',
    ]);
    expect(parseShellArgs('path\\ with\\ spaces "escaped \\"quote\\" and \\\\slash"')).toEqual([
      'path with spaces',
      'escaped "quote" and \\slash',
    ]);
    expect(parseShellArgs('--flag="value with spaces" --empty ""')).toEqual([
      '--flag=value with spaces',
      '--empty',
      '',
    ]);
  });

  it('formats and round-trips complex arguments losslessly', () => {
    const original = [
      '--sandbox',
      'arg with spaces',
      'has "quotes" and \\backslash',
      "has 'single' quotes",
      '',
    ];
    const formatted = formatShellArgs(original);
    expect(formatted).toContain('"arg with spaces"');
    expect(parseShellArgs(formatted)).toEqual(original);
  });

  it('parses and formats multiline KEY=VALUE env records', () => {
    const parsed = parseEnvText('# comment\n\nFOO=bar\nNODE_OPTIONS=--max-old-space-size=4096\n');
    expect(parsed.errors).toEqual([]);
    expect(parsed.env).toEqual({
      FOO: 'bar',
      NODE_OPTIONS: '--max-old-space-size=4096',
    });
    expect(formatEnvRecord(parsed.env)).toBe(
      'FOO=bar\nNODE_OPTIONS=--max-old-space-size=4096',
    );

    const invalid = parseEnvText('VALID=1\nBROKEN_LINE\n');
    expect(invalid.errors.length).toBe(1);
    expect(invalid.env).toEqual({ VALID: '1' });
  });
});

describe('format.ts English copy & adapter capability badges', () => {
  it('provides clean English-only status labels with zero slash/CJK mix', () => {
    for (const col of KANBAN_COLUMNS) {
      const label = TASK_STATUS_LABELS[col];
      expect(label).toBeTruthy();
      expect(label).not.toContain('/');
      expect(label).not.toMatch(/[\u4e00-\u9fff]/);
    }
    expect(TASK_STATUS_LABELS).toEqual({
      inbox: 'Inbox',
      active: 'In Progress',
      review: 'Review',
      ready: 'Ready to Merge',
      done: 'Done',
    });
  });

  it('does not emit a misleading worktree badge on individual adapters', () => {
    const adapters = normalizeAdapters({
      adapters: [
        {
          id: 'claude',
          name: 'Claude Code',
          description: 'Claude CLI',
          command: 'claude',
          defaultArgs: [],
          supportsHooks: true,
          supportsOscStatus: false,
          resumeArgs: ['--continue'],
          readOnlyArgs: ['--permission-mode', 'plan'],
          recommendedRoles: ['dev'],
          detected: true,
          capabilities: { worktree: true, hooks: true, resume: true, readOnly: true, osc: false },
        },
        {
          id: 'codex',
          name: 'Codex CLI',
          description: 'Codex CLI',
          command: 'codex',
          defaultArgs: [],
          supportsHooks: false,
          supportsOscStatus: true,
          recommendedRoles: ['review'],
          detected: true,
        },
        {
          id: 'agy',
          name: 'Antigravity CLI',
          description: 'AGY CLI',
          command: 'agy',
          defaultArgs: [],
          supportsHooks: true,
          supportsOscStatus: false,
          recommendedRoles: ['advisor'],
          detected: true,
        },
      ],
    });

    for (const adapter of adapters) {
      const badges = getAdapterBadges(adapter);
      expect(badges.some((b) => b.label.toLowerCase().includes('worktree'))).toBe(false);
    }

    const claudeBadges = getAdapterBadges(adapters[0], 'en');
    expect(claudeBadges.map((b) => b.id)).toEqual(['hooks', 'resume', 'readOnly']);
    expect(claudeBadges.map((b) => b.label)).toEqual(['Status hooks', 'Session resume', 'Read-only mode']);

    const claudeZhLabels = getAdapterBadges(adapters[0], 'zh-CN').map((b) => b.label);
    expect(claudeZhLabels).toEqual(['状态感知', '断点续聊', '支持只读']);

    const codexBadges = getAdapterBadges(adapters[1], 'en');
    expect(codexBadges.map((b) => b.id)).toEqual(['osc']);
    expect(codexBadges.map((b) => b.label)).toEqual(['Live status']);
    expect(getAdapterBadges(adapters[1], 'zh-CN').map((b) => b.label)).toEqual(['实时状态']);
  });
});

describe('workspace snapshot request ordering', () => {
  let sessionTime = Date.UTC(2025, 0, 1);

  beforeEach(() => {
    resetStore();
    // Each case represents a separate session outside the toast deduplication window.
    sessionTime += 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(sessionTime);
    const stored = new Map<string, string>();
    vi.stubGlobal('window', { localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    } });
    vi.spyOn(wsClient, 'subscribeWorkspace');
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected GET')));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function snapshot(workspaceId: string, revision = 1): WorkspaceSnapshotResponse {
    const name = `${workspaceId}-v${revision}`;
    const dev = makePane({ workspaceId, id: `${workspaceId}-dev`, name: 'Dev' });
    const review = makePane({ workspaceId, id: `${workspaceId}-review`, name: 'Review', role: 'review', order: 1, tab: 'Reviews' });
    const workspace = { ...makeWorkspace([dev, review]), id: workspaceId, name };
    const patrol = makePatrol({ workspaceId, id: `patrol-${name}`, name });
    const { createdAt, updatedAt } = workspace;
    return {
      workspace,
      panes: workspace.panes.map((p) => ({
        workspaceId, paneId: p.id, role: p.role, adapterId: p.adapterId, name: `${p.name}-${name}`,
        status: 'idle', statusSource: 'hook', cwd: workspace.repoPath, cols: 80, rows: 24, restartCount: 0, stalled: false,
      })),
      tasks: [{
        workspaceId, id: `task-${name}`, title: name, description: '', status: 'inbox', priority: 'medium',
        source: 'manual', labels: [], archived: false, reviewRound: 0, maxReviewRounds: 2, createdAt, updatedAt,
      }],
      handoffs: [{
        workspaceId, id: `handoff-${name}`, toPaneId: dev.id, toRole: 'dev', kind: 'human_note', message: name,
        escalatedToAdvisor: false, deliveryStatus: 'delivered', respectDraftShield: true, createdAt,
      }],
      patrols: [patrol],
      recentPatrolRuns: [{
        workspaceId, id: `run-${name}`, patrolId: patrol.id, outcome: 'quiet', durationMs: 1,
        startedAt: createdAt, finishedAt: updatedAt,
      }],
      alerts: [makeAlert({ workspaceId, id: `alert-${name}` })],
    };
  }

  function nextResponse() {
    const response = Promise.withResolvers<Response>();
    vi.mocked(fetch).mockReturnValueOnce(response.promise);
    return response;
  }

  function expectRequest(method: string, path: string) {
    const [url, options] = vi.mocked(fetch).mock.lastCall!;
    expect(new URL(String(url)).pathname).toBe(path);
    expect(options?.method ?? 'GET').toBe(method);
  }

  function pendingGet(workspaceId: string, action: () => Promise<void>) {
    const response = nextResponse();
    const finished = action();
    expectRequest('GET', API_ROUTES.workspace(workspaceId));
    return {
      async deliver(snap: WorkspaceSnapshotResponse) {
        response.resolve(Response.json(snap));
        await finished;
      },
      async fail(message: string) {
        response.resolve(Response.json({ error: { message } }, { status: 503 }));
        await finished;
      },
    };
  }

  async function switchDaemon(next: WorkspaceSnapshotResponse) {
    vi.spyOn(apiClient, 'setConfig').mockImplementation(() => {});
    vi.spyOn(apiClient, 'getHealth').mockRejectedValue(new Error('Health unavailable'));
    vi.spyOn(apiClient, 'getAdapters').mockResolvedValue({ adapters: [], templates: [] });
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ workspaces: [next.workspace] }));
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(next));
    await useAppStore.getState().setDaemonTarget('https://other-daemon.invalid');
  }

  function renamedSnapshot(updatedAt: string): WorkspaceSnapshotResponse {
    const latest = snapshot('A', 2);
    latest.workspace = {
      ...latest.workspace,
      name: 'Latest workspace',
      updatedAt,
      panes: [{ ...latest.workspace.panes[0]!, name: 'Latest pane' }, ...latest.workspace.panes.slice(1)],
      patrols: latest.patrols,
    };
    latest.panes[0] = { ...latest.panes[0]!, name: 'Latest pane' };
    return latest;
  }

  const select = (id: string) => pendingGet(id, () => useAppStore.getState().selectWorkspace(id));
  const refresh = (id: string) => pendingGet(id, () => useAppStore.getState().refreshActiveWorkspace());

  function expectSnapshot({ workspace, ...slices }: WorkspaceSnapshotResponse): void {
    expect(useAppStore.getState()).toMatchObject({
      activeWorkspaceId: workspace.id, activeWorkspace: workspace, loadingSnapshot: false, ...slices,
    });
  }

  function expectTarget(id: string | null) {
    expect(useAppStore.getState().activeWorkspaceId).toBe(id);
    expect(window.localStorage.getItem('24hours:activeWorkspaceId')).toBe(id ?? '');
    expect(wsClient.subscribeWorkspace).toHaveBeenLastCalledWith(id);
  }

  function selectReviewOnBoard(id: string) {
    const store = useAppStore.getState();
    store.selectWorkspaceTab('group:Reviews');
    store.setActiveView('board');
    store.setSelectedTaskId(store.tasks.find((task) => task.workspaceId === id)!.id);
  }

  it('preserves archived task navigation across terminal status updates', async () => {
    const a = snapshot('A');
    a.taskHistory = [{ id: 'older', title: 'Earlier task', status: 'inbox', external: false, archived: true }];
    await select('A').deliver(a);
    const pane = { ...a.panes[0]!, status: 'working' as const };
    useAppStore.getState().handleWsEvent({ type: 'pty:status', workspaceId: 'A', paneId: pane.paneId,
      state: pane, ts: a.workspace.updatedAt });
    expect(useAppStore.getState().workspaceSummaries.A?.taskHistory).toEqual(a.taskHistory);
  });

  it.each([true, false])('retains the selected history task during an active-only refresh (archived %s)', async archived => {
    const a = snapshot('A');
    const task = { ...a.tasks[0]!, status: 'done' as const, archived };
    await select('A').deliver({ ...a, tasks: [task] });
    useAppStore.getState().setSelectedTaskId(task.id);
    await refresh('A').deliver({ ...a, tasks: [], taskHistory: [{ id: task.id, title: task.title, status: task.status, archived, external: false }] });
    expect(useAppStore.getState()).toMatchObject({ selectedTaskId: task.id, tasks: [task] });
    await refresh('A').deliver({ ...a, tasks: [], taskHistory: [] });
    expect(useAppStore.getState().tasks).toEqual([]);
  });

  it('settles a queued notice in place, survives stale events, and respects a manual dismissal', async () => {
    const a = snapshot('A');
    await select('A').deliver(a);
    useAppStore.setState({ locale: 'en' });
    const state = useAppStore.getState();
    const task = a.tasks[0]!;
    const queued = { ...a.handoffs[0]!, id: 'notify', taskId: task.id, kind: 'assign' as const,
      deliveryStatus: 'queued' as const, deliveryVersion: 1 };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ handoff: queued, task, escalated: false }));
    await state.handoffTask(task.id, { toPaneId: queued.toPaneId, message: 'Check', kind: 'assign' });
    const notices = () => useAppStore.getState().toasts;
    expect(notices()).toMatchObject([{ title: 'Handoff queued' }]);
    const id = notices()[0]!.id;
    const publish = (handoff: HandoffEvent) => state.handleWsEvent({
      type: 'handoff:created', workspaceId: handoff.workspaceId, handoff, ts: queued.createdAt,
    });
    const writing = { ...queued, deliveryStatus: 'delivered' as const, writePending: true, deliveryVersion: 2 };
    publish({ ...writing, workspaceId: 'B' });
    expect(notices()[0]?.title).toBe('Handoff queued');
    publish(writing);
    publish(queued);
    expect(notices()).toMatchObject([{ id, title: 'Writing to terminal' }]);
    const final = { ...writing, writePending: undefined, deliveryVersion: 3 };
    await refresh('A').deliver({ ...a, handoffs: [final] });
    expect(notices()).toMatchObject([{ id, title: 'Handoff delivered', tone: 'success', description: 'Dev' }]);
    state.dismissToast(id);
    publish(final);
    expect(notices()).toEqual([]);
  });

  it('replaces a withdrawn notice without disturbing another recipient in the same task', async () => {
    const a = snapshot('A');
    await select('A').deliver(a);
    useAppStore.setState({ locale: 'zh-CN' });
    const state = useAppStore.getState();
    const queued = { ...a.handoffs[0]!, id: 'withdraw', taskId: a.tasks[0]!.id,
      deliveryStatus: 'queued' as const, deliveryVersion: 1 };
    for (const h of [queued, { ...queued, id: 'keep', toPaneId: 'A-review' }]) {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ handoff: h }));
      await state.sendPaneMessage(h.toPaneId, { text: h.message, queueIfStopped: true });
    }
    const [first, other] = useAppStore.getState().toasts;
    const event = { type: 'handoff:created', workspaceId: 'A', ts: queued.createdAt } as const;
    state.handleWsEvent({ ...event, handoff: { ...queued, deliveryStatus: 'cancelled',
      deliveryVersion: 2, deliveryError: HANDOFF_WITHDRAWN_REASON } });
    state.handleWsEvent({ ...event, handoff: queued });
    expect(useAppStore.getState().toasts).toMatchObject([
      { id: first!.id, title: '消息已在投递前撤回。', tone: 'info' }, other!,
    ]);
    expect(useAppStore.getState().toasts[1]).toBe(other);
  });

  it('uses the newer WS receipt when the sender receives an earlier queued response late', async () => {
    const a = snapshot('A');
    await select('A').deliver(a);
    useAppStore.setState({ locale: 'en' });
    const state = useAppStore.getState();
    const delayed = nextResponse();
    const queued = { ...a.handoffs[0]!, id: 'pending-response', deliveryStatus: 'queued', deliveryVersion: 1 };
    const posted = state.sendPaneMessage(queued.toPaneId, { text: queued.message, queueIfStopped: true });
    const delivered = { ...a.handoffs[0]!, id: queued.id, deliveryVersion: 2 };
    state.handleWsEvent({ type: 'handoff:created', workspaceId: 'A', handoff: delivered, ts: queued.createdAt });
    delayed.resolve(Response.json({ handoff: queued }));
    expect(await posted).toMatchObject({ deliveryStatus: 'delivered', deliveryVersion: 2 });
    expect(useAppStore.getState().toasts).toMatchObject([{ title: 'Delivered to pane', tone: 'success' }]);
  });

  it('keeps the recorded verdict when its queued delivery later fails', async () => {
    const a = snapshot('A');
    await select('A').deliver(a);
    useAppStore.setState({ locale: 'en' });
    const task = a.tasks[0]!;
    const payload = { reviewerPaneId: 'A-review', decision: 'changes_requested' as const, summary: 'Check the draft' };
    const queued = { ...a.handoffs[0]!, id: 'review-notice', taskId: task.id, deliveryStatus: 'queued' as const, deliveryVersion: 2 };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ task, verdict: { ...payload, round: 1 }, handoff: queued, escalated: false }));
    const state = useAppStore.getState();
    expect(await state.recordReview(task.id, payload)).toBe(true);
    const before = useAppStore.getState().toasts[0]!;
    expect(before.description).toContain('queued');
    state.handleWsEvent({ type: 'handoff:created', workspaceId: 'A', ts: queued.createdAt,
      handoff: { ...queued, deliveryStatus: 'failed', deliveryVersion: 3, deliveryError: 'Stopped' } });
    expect(useAppStore.getState().toasts).toMatchObject([{ id: before.id, title: before.title, tone: 'error',
      description: 'Verdict saved, but pane notification failed: Stopped' }]);
  });

  it('recovers only a review receipt for the original workspace, task and request with a single read', async () => {
    const client = new DaemonApiClient('http://first.invalid');
    const task = snapshot('A').tasks[0]!;
    const payload = { reviewerPaneId: 'A-review', decision: 'approved' as const, summary: 'Reviewed',
      clientRequestId: 'review_1' };
    const result = { task, recovered: true, clientRequestId: 'review_1', escalated: false,
      verdict: { ...payload, round: 1, createdAt: task.createdAt } };
    vi.mocked(fetch).mockRejectedValueOnce(new Error('No response')).mockResolvedValueOnce(Response.json(result));
    expect(await client.recordReview('A', task.id, payload)).toEqual(result);
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['POST', 'GET']);
    for (const [, init] of vi.mocked(fetch).mock.calls) {
      expect(new Headers(init?.headers).get('idempotency-key')).toBe('review_1');
    }
    for (const wrong of [{ task: { ...task, workspaceId: 'B' } }, { task: { ...task, id: 'another' } },
      { clientRequestId: 'another' }, { recovered: false }]) {
      vi.mocked(fetch).mockRejectedValueOnce(new Error('Lost')).mockResolvedValueOnce(Response.json({ ...result, ...wrong }));
      await expect(client.recordReview('A', task.id, payload)).rejects.toMatchObject({ code: 'REVIEW_RESULT_UNKNOWN' });
    }
    const active = nextResponse();
    const pending = client.recordReview('A', task.id, payload);
    client.setConfig('http://second.invalid');
    active.reject(new Error('Switched'));
    await expect(pending).rejects.toThrow('Switched');
    expect(fetch).toHaveBeenCalledTimes(11);
  });

  it('confirms a lost merge using the recorded candidate, target and result without repeating approval', async () => {
    const client = new DaemonApiClient('http://first.invalid');
    const task = { ...snapshot('A').tasks[0]!, status: 'done', mergedSha: 'b'.repeat(40) };
    const payload = { expectedHeadSha: 'a'.repeat(40), expectedTargetBranch: 'main', expectedTargetSha: 'c'.repeat(40),
      strategy: 'merge' as const, confirmHumanApproval: true as const };
    const receipt = { ok: true, taskId: task.id, mergedSha: task.mergedSha, headSha: payload.expectedHeadSha,
      sourceBranch: 'task/one', targetBranch: 'main', targetBefore: payload.expectedTargetSha,
      strategy: 'merge', pushed: false, worktreeCleaned: true, mergedBy: 'human', mergedAt: task.updatedAt };
    const lost = (record: object) => vi.mocked(fetch).mockRejectedValueOnce(new Error('Disconnected'))
      .mockResolvedValueOnce(Response.json({ task, events: [], mergeReceipt: record }));
    lost(receipt);
    expect(await client.mergeTask('A', task.id, payload)).toMatchObject({ task, result: receipt, recovered: true });
    for (const changed of [{ taskId: 'other' }, { targetBefore: 'e'.repeat(40) }, { targetBranch: 'other' },
      { strategy: 'ff-only' }, { headSha: task.mergedSha }, { mergedSha: payload.expectedHeadSha }, { pushed: true }]) {
      lost({ ...receipt, ...changed });
      await expect(client.mergeTask('A', task.id, payload)).rejects.toMatchObject({ code: 'MERGE_RESULT_UNKNOWN' });
    }
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.method ?? 'GET'))
      .toEqual(Array(8).fill(['POST', 'GET']).flat());
    vi.mocked(fetch).mockClear().mockResolvedValueOnce(Response.json({ error: { code: 'TARGET_CHANGED' } }, { status: 409 }));
    await expect(client.mergeTask('A', task.id, payload)).rejects.toMatchObject({ code: 'TARGET_CHANGED' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('looks up a lost task response once without repeating the POST or duplicating a live card', async () => {
    const a = snapshot('A');
    const existing = a.tasks[0]!;
    const updated = { ...existing, title: 'Edited elsewhere', updatedAt: '2030-01-01T00:00:00Z' };
    await select('A').deliver({ ...a, tasks: [updated] });
    vi.mocked(fetch).mockClear().mockRejectedValueOnce(new Error('Reply lost'))
      .mockResolvedValueOnce(Response.json({ task: existing, recovered: true }));
    const result = await useAppStore.getState().createTask({ title: existing.title, clientRequestId: 'once' }, 'A');
    expect(result).toEqual(updated);
    expect(useAppStore.getState().tasks).toEqual([updated]);
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['POST', 'GET']);
    expectRequest('GET', API_ROUTES.taskCreation('A'));
    for (const [, init] of vi.mocked(fetch).mock.calls) expect(new Headers(init?.headers).get('idempotency-key')).toBe('once');
  });

  it('reads back a lost feedback response by the exact submission or human evidence, without repeating the write', async () => {
    const task = snapshot('A').tasks[0]!;
    const client = new DaemonApiClient('http://first.invalid');
    const payload = { text: 'Keep my selection', kind: 'requirement' as const, clientRequestId: 'one' };
    const receipt = { id: feedbackIdForRequest('one'), text: payload.text, kind: payload.kind,
      createdAt: task.createdAt, status: 'open', source: 'human' };
    const lost = (entry: object) => vi.mocked(fetch).mockRejectedValueOnce(new Error('No reply'))
      .mockResolvedValueOnce(Response.json({ task: { ...task, metadata: { userFeedback: [entry] } } }));
    lost(receipt);
    expect((await client.addUserFeedback('A', task.id, payload)).feedback).toEqual(receipt);
    lost({ ...receipt, id: 'similar' });
    await expect(client.addUserFeedback('A', task.id, payload)).rejects.toThrow('No reply');
    const proof = { headSha: 'c'.repeat(40), conclusion: 'Done', evidence: 'Tested' };
    const saved = { ...receipt, status: 'resolved',
      resolution: { ...proof, resolvedAt: task.updatedAt, resolvedBy: { type: 'human' } } };
    lost(saved);
    expect((await client.resolveUserFeedback('A', task.id, saved.id, proof)).feedback).toEqual(saved);
    lost(saved);
    await expect(client.resolveUserFeedback('A', task.id, saved.id, { ...proof, headSha: 'f'.repeat(40) }))
      .rejects.toThrow('No reply');
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.method ?? 'GET'))
      .toEqual(['POST', 'GET', 'POST', 'GET', 'POST', 'GET', 'POST', 'GET']);
    const late = nextResponse();
    const pending = client.addUserFeedback('A', task.id, payload);
    client.setConfig('http://other.invalid');
    late.reject(new Error('Target changed'));
    await expect(pending).rejects.toThrow('Target changed');
    expect(fetch).toHaveBeenCalledTimes(9);
  });

  it('never retries a rejected create or follows a changed daemon to resolve its result', async () => {
    const client = new DaemonApiClient('http://first.invalid');
    const input = { title: 'Draft', clientRequestId: 'safe-key' };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: { code: 'VALIDATION_ERROR' } }, { status: 400 }));
    await expect(client.createTask('A', input)).rejects.toMatchObject({ status: 400 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const lost = nextResponse();
    const active = client.createTask('A', input);
    client.setConfig('http://second.invalid');
    lost.reject(new Error('Disconnected'));
    await expect(active).rejects.toThrow('Disconnected');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps the live total when paging an older handoff snapshot', async () => {
    const a = snapshot('A');
    await select('A').deliver({ ...a, handoffTotal: 200 });
    const response = nextResponse();
    const more = useAppStore.getState().loadMoreHandoffs();
    const handoff = { ...a.handoffs[0]!, id: 'fresh' };
    useAppStore.getState().handleWsEvent({ type: 'handoff:created', workspaceId: 'A', handoff, total: 201, ts: handoff.createdAt });
    response.resolve(Response.json({ handoffs: [{ ...handoff, id: 'older' }], total: 200 }));
    await more;
    expect(useAppStore.getState().handoffsTotal).toBe(201);
    expect(useAppStore.getState().handoffs.map(h => h.id)).toEqual(['fresh', a.handoffs[0]!.id, 'older']);
  });

  it('keeps action receipts outside the paginated timeline and reconciles a live completion against a late refresh', async () => {
    const a = snapshot('A');
    const old = { ...a.handoffs[0]!, id: 'old', taskId: a.tasks[0]!.id, deliveryStatus: 'failed' as const,
      deliveryVersion: 1, createdAt: '2000-01-01T00:00:00.000Z', message: 'long historical text' };
    const initial = { ...a, handoffTotal: 500, outstandingDeliveries: [old] };
    await select('A').deliver(initial);
    const state = useAppStore.getState();
    expect(state.outstandingDeliveries).toMatchObject([{ id: 'old', deliveryStatus: 'failed' }]);
    expect(state.outstandingDeliveries![0]).not.toHaveProperty('message');
    expect(state.jumpToNextAttentionItem()).toMatchObject({ taskId: old.taskId, kind: 'delivery' });
    const slow = refresh('A');
    const event = { workspaceId: 'A', total: 500, type: 'handoff:created', ts: old.createdAt } as const;
    state.handleWsEvent({ ...event, handoff: { ...old, deliveryStatus: 'delivered', deliveryVersion: 2 } });
    expect(useAppStore.getState().outstandingDeliveries).toEqual([]);
    await slow.deliver(initial);
    expect(useAppStore.getState()).toMatchObject({ handoffsTotal: 500, handoffs: a.handoffs, outstandingDeliveries: [] });
  });

  it('keeps a newer write result when another client completes an old handoff during pagination', async () => {
    const a = snapshot('A');
    const old = { ...a.handoffs[0]!, id: 'old', taskId: a.tasks[0]!.id, deliveryStatus: 'delivered' as const,
      writePending: true, deliveryVersion: 1, createdAt: '2000-01-01T00:00:00Z', message: 'Historical payload' };
    await select('A').deliver({ ...a, handoffTotal: 200, outstandingDeliveries: [old] });
    const response = nextResponse();
    const more = useAppStore.getState().loadMoreHandoffs();
    const event = { type: 'handoff:created', workspaceId: 'A', total: 200, ts: old.createdAt } as const;
    useAppStore.getState().handleWsEvent({ ...event, handoff: { ...old, deliveryVersion: 2, writePending: undefined } });
    useAppStore.getState().handleWsEvent({ ...event, handoff: old });
    response.resolve(Response.json({ handoffs: [old], total: 200 }));
    await more;
    const state = useAppStore.getState();
    expect(state.outstandingDeliveries).toEqual([]);
    expect(state.handoffs).toEqual([...a.handoffs, { ...old, deliveryVersion: 2, writePending: undefined }]);
    expect(state.receiptUpdates?.get('old')).not.toHaveProperty('message');
    await select('B').deliver(snapshot('B'));
    expect(useAppStore.getState().receiptUpdates).toBeUndefined();
  });

  it('retains multiple real pending messages as activity scrolls off the end, including warm workspaces', async () => {
    const a = snapshot('A');
    const queued = { ...a.handoffs[0]!, taskId: a.tasks[0]!.id, deliveryStatus: 'queued' as const, deliveryVersion: 1 };
    await select('A').deliver({ ...a, handoffs: [queued], outstandingDeliveries: [], handoffTotal: 1 });
    const event = { workspaceId: 'A', type: 'handoff:created', ts: queued.createdAt } as const;
    const emit = useAppStore.getState().handleWsEvent;
    emit({ ...event, handoff: { ...queued, id: 'also-waiting' }, total: 2 });
    for (let i = 0; i < 130; i++) {
      emit({ ...event, handoff: { ...a.handoffs[0]!, id: 'news-' + i }, total: i + 3 });
    }
    expect(useAppStore.getState().handoffs).toHaveLength(120);
    expect(useAppStore.getState().outstandingDeliveries).toHaveLength(2);
    await select('B').deliver(snapshot('B'));
    emit({ ...event, handoff: { ...queued, deliveryStatus: 'delivered', deliveryVersion: 2 }, total: 132 });
    const settled = useAppStore.getState();
    expect(settled.warmWorkspaceSnapshots.A?.outstandingDeliveries).toMatchObject([{ id: 'also-waiting' }]);
    expect(settled.warmWorkspaceSnapshots.A?.handoffs).toHaveLength(120);
    expect(settled.outstandingDeliveries).toBeUndefined();
  });

  it('retains live deletes, acknowledgements and deliveries across a single stale refresh', async () => {
    const a = snapshot('A');
    const queued = { ...a.handoffs[0]!, deliveryStatus: 'queued' as const, deliveryVersion: 0 };
    a.handoffs = [queued];
    a.handoffTotal = 150;
    await select('A').deliver(a);
    const slow = refresh('A');
    const event = { workspaceId: 'A', ts: a.workspace.updatedAt };
    const { handleWsEvent } = useAppStore.getState();
    handleWsEvent({ ...event, type: 'board:updated', reason: 'task_deleted', taskId: a.tasks[0]!.id });
    handleWsEvent({ ...event, type: 'alert:updated', alert: { ...a.alerts[0]!, acknowledged: true } });
    const delivered = { ...queued, deliveryStatus: 'delivered' as const, deliveryVersion: 1 };
    handleWsEvent({ ...event, type: 'handoff:created', handoff: delivered, total: 150 });
    handleWsEvent({ ...event, type: 'handoff:created', handoff: queued, total: 150 });
    handleWsEvent({ ...event, type: 'handoff:created', total: 150,
      handoff: { ...delivered, id: 'outside', createdAt: '2000-01-01T00:00:00Z' } });
    await slow.deliver(a);
    expect(useAppStore.getState()).toMatchObject({ tasks: [], alerts: [{ acknowledged: true }], handoffs: [delivered] });
    expect(syncState.alertMutationSeq.size).toBe(0);
  });

  it('does not acknowledge arrivals after a bulk read started', async () => {
    const a = snapshot('A');
    await select('A').deliver(a);
    const response = nextResponse();
    const pending = useAppStore.getState().ackAllAlerts();
    expect(new URL(String(vi.mocked(fetch).mock.lastCall![0])).searchParams.get('beforeId')).toBe(a.alerts[0]!.id);
    const fresh = makeAlert({ workspaceId: 'A', id: 'newer' });
    useAppStore.getState().handleWsEvent({ type: 'alert:created', workspaceId: 'A', ts: fresh.createdAt, alert: fresh });
    response.resolve(Response.json({ alerts: [{ ...a.alerts[0]!, acknowledged: true }] }));
    await pending;
    const state = useAppStore.getState();
    expect(state.alerts.filter(alert => !alert.acknowledged)).toEqual([fresh]);
    expect(state.workspaceSummaries.A?.unackedAlertCount).toBe(1);
  });

  it.each([true, false])('counts a paged acknowledgement once across HTTP and WS (WS first %s)', async wsFirst => {
    const a = snapshot('A');
    a.alerts = Array.from({ length: 100 }, (_, i) => makeAlert({ workspaceId: 'A', id: 'read-' + i, acknowledged: true }));
    a.unackedAlertCount = 3;
    await select('A').deliver(a);
    const alert = makeAlert({ workspaceId: 'A', id: 'older', acknowledged: true, createdAt: '2020-01-01T00:00:00Z' });
    const ws = () => useAppStore.getState().handleWsEvent({ type: 'alert:updated', workspaceId: 'A', alert, ts: alert.createdAt });
    const response = nextResponse();
    const pending = useAppStore.getState().ackAlert(alert.id, 'A');
    if (wsFirst) ws();
    response.resolve(Response.json({ alert }));
    await pending;
    if (!wsFirst) ws();
    expect(useAppStore.getState().workspaceSummaries.A?.unackedAlertCount).toBe(2);
  });

  it.each([true, false])('keeps newest writes arriving in reverse order, same millisecond %s', async sameTime => {
    const a = snapshot('A');
    await select('A').deliver(a);
    const store = useAppStore.getState();
    const first = { ...a.tasks[0]!, status: 'active' as const, updatedAt: '2026-01-03T00:00:00.001Z' };
    const second = { ...first, priority: 'urgent' as const, updatedAt: sameTime ? first.updatedAt : '2026-01-03T00:00:00.002Z' };
    const early = nextResponse();
    const editStatus = store.updateTask(first.id, { status: first.status });
    const later = nextResponse();
    const editPriority = store.updateTask(first.id, { priority: second.priority });
    later.resolve(Response.json({ task: second }));
    await editPriority;
    early.resolve(Response.json({ task: first }));
    await editStatus;
    expect(useAppStore.getState().tasks).toEqual([second]);
    const latest = { ...a.handoffs[0]!, deliveryVersion: 2 };
    const merged = upsertHandoffState({ handoffs: [latest], handoffsTotal: 1 },
      { ...latest, deliveryStatus: 'queued', deliveryVersion: 1 });
    expect(merged.handoffs).toEqual([latest]);
  });

  it('cancels a hung workspace selection without reporting the superseded request', async () => {
    await select('A').deliver(snapshot('A'));
    vi.mocked(fetch).mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason), { once: true });
    }));
    const waiting = useAppStore.getState().selectWorkspace('B');
    await select('C').deliver(snapshot('C'));
    await waiting;
    expect(useAppStore.getState()).toMatchObject({ activeWorkspaceId: 'C', loadingSnapshot: false, toasts: [] });
  });

  it('retains explicitly opened history and its live updates independently of the recent stream', () => {
    const h = snapshot('A').handoffs[0]!;
    const history = Array.from({ length: 150 }, (_, i) => ({ ...h, id: String(i) }));
    let state: Pick<ReturnType<typeof useAppStore.getState>, 'handoffs' | 'handoffsTotal'> = { handoffs: history, handoffsTotal: 150 };
    syncState.readingHistory.set('A', history[0]!.id);
    try {
      for (let i = 1; i <= 500; i++) state = upsertHandoffState(state, { ...h, id: 'new-' + i }, { serverTotal: 150 + i });
      state = upsertHandoffState(state, { ...history[140]!, deliveryStatus: 'failed', deliveryVersion: 3 }, { serverTotal: 650 });
      expect(state.handoffsTotal).toBe(650);
      expect(state.handoffs[0]?.id).toBe('new-500');
      expect(state.handoffs.slice(120).map(entry => entry.id)).toEqual(history.map(entry => entry.id));
      expect(state.handoffs.at(-10)?.deliveryStatus).toBe('failed');
    } finally {
      syncState.readingHistory.delete('A');
    }
  });

  it('preserves the working session when a proposed target rejects its access token', async () => {
    const a = snapshot('A');
    await select('A').deliver(a);
    const previous = useAppStore.getState().daemonUrl;
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 401 }));
    await expect(useAppStore.getState().setDaemonTarget('https://other-daemon.invalid', 'wrong')).rejects.toThrow();
    expectSnapshot(a);
    expect(useAppStore.getState().daemonUrl).toBe(previous);
    expect(window.localStorage.getItem('24hours:authToken')).toBeNull();
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('ignores a successful target probe after the user chose another daemon', async () => {
    const slow = nextResponse();
    const first = useAppStore.getState().setDaemonTarget('https://superseded.invalid');
    const current = snapshot('B');
    await switchDaemon(current);
    slow.resolve(Response.json({ workspaces: [] }));
    await first;
    expectSnapshot(current);
    expect(useAppStore.getState().daemonUrl).toBe('https://other-daemon.invalid');
  });

  it('keeps every A slice and the selected pane after a slow B snapshot arrives', async () => {
    await select('A').deliver(snapshot('A'));
    const slowB = select('B');
    const current = snapshot('A', 2);
    await select('A').deliver(current);
    useAppStore.getState().selectWorkspaceTab('group:Reviews');
    const before = useAppStore.getState();
    await slowB.deliver(snapshot('B'));
    expectSnapshot(current);
    expect(useAppStore.getState()).toMatchObject({ focusedPaneId: 'A-review', activeWorkspaceTabId: 'group:Reviews' });
    expect(useAppStore.getState()).toBe(before);
  });

  it('keeps A loading and emits no toast when the superseded B selection fails', async () => {
    await select('A').deliver(snapshot('A'));
    const slowB = select('B');
    const currentA = select('A');
    await slowB.fail('Obsolete B');
    expect(useAppStore.getState()).toMatchObject({ activeWorkspaceId: 'A', loadingSnapshot: true, toasts: [] });
    const current = snapshot('A', 2);
    await currentA.deliver(current);
    expectSnapshot(current);
  });

  it('keeps the newer of two refreshes of A and preserves the user’s active tab', async () => {
    await select('A').deliver(snapshot('A'));
    useAppStore.getState().selectWorkspaceTab('group:Reviews');
    const slow = refresh('A');
    const current = snapshot('A', 3);
    await refresh('A').deliver(current);
    await slow.deliver(snapshot('A', 2));
    expectSnapshot(current);
    expect(useAppStore.getState()).toMatchObject({ focusedPaneId: 'A-review', activeWorkspaceTabId: 'group:Reviews' });
  });

  it.each(['B', 'clear', 'empty list'])('discards pending A requests after switching to %s', async (target) => {
    const pendingSelection = select('A');
    const pendingRefresh = refresh('A');
    expect(useAppStore.getState().loadingSnapshot).toBe(true);
    if (target === 'B') {
      await select('B').deliver(snapshot('B'));
      expectSnapshot(snapshot('B'));
    } else {
      if (target === 'clear') {
        await useAppStore.getState().selectWorkspace(null);
      } else {
        vi.mocked(fetch).mockResolvedValueOnce(Response.json({ workspaces: [] }));
        await useAppStore.getState().fetchWorkspaces();
      }
      expect(useAppStore.getState()).toMatchObject({
        activeWorkspaceId: null, activeWorkspace: null, loadingSnapshot: false, focusedPaneId: null,
        activeWorkspaceTabId: null, panes: [], tasks: [], handoffs: [], patrols: [], recentPatrolRuns: [], alerts: [],
      });
    }
    const before = useAppStore.getState();
    await pendingRefresh.deliver(snapshot('A', 2));
    await pendingSelection.deliver(snapshot('A'));
    expect(useAppStore.getState()).toBe(before);
  });

  it.each(['selection', 'refresh before 200', 'refresh before 503'])(
    'initializes B from its saved order after clicking A Planning during %s', async (winner) => {
      const a = snapshot('A');
      const b = snapshot('B', 2);
      a.workspace.panes[0]!.tab = 'Planning';
      b.workspace.panes[0]!.tab = 'Planning';
      await select('A').deliver(a);
      saveWorkspaceTabOrder('B', ['group:Reviews', 'group:Planning']);
      const selection = select('B');
      useAppStore.getState().selectWorkspaceTab('group:Planning');
      useAppStore.getState().setChangesDrawerOpen(true);
      useAppStore.setState({ selectedTaskId: a.tasks[0]!.id, maximizedPaneId: 'A-dev', splitComparePaneId: 'A-review' });
      expect(useAppStore.getState()).toMatchObject({ activeWorkspaceTabId: 'group:Planning', focusedPaneId: 'A-dev' });

      await (winner === 'selection' ? selection : refresh('B')).deliver(b);
      expectSnapshot(b);
      expect(useAppStore.getState()).toMatchObject({
        activeWorkspaceTabId: 'group:Reviews', focusedPaneId: 'B-review', activePaneTab: 'Reviews',
        selectedTaskId: null, maximizedPaneId: null, splitComparePaneId: null, changesDrawerOpen: false,
      });
      if (winner !== 'selection') {
        const before = useAppStore.getState();
        if (winner === 'refresh before 200') await selection.deliver(snapshot('B'));
        else await selection.fail('Obsolete B selection');
        expect(useAppStore.getState()).toBe(before);
      }
    },
  );

  it('commits the original selection after a WS-triggered B refresh returns 503', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    await select('A').deliver(a);
    const selection = select('B');
    const wsRefresh = vi.spyOn(useAppStore.getState(), 'refreshActiveWorkspace');
    const background = pendingGet('B', () => {
      useAppStore.getState().handleWsEvent({
        type: 'board:updated', reason: 'workspace_updated', workspaceId: 'B', ts: b.workspace.updatedAt,
      });
      return wsRefresh.mock.results[0]!.value;
    });
    const before = useAppStore.getState();
    await background.fail('B refresh unavailable');
    expect(useAppStore.getState()).toBe(before);
    expect(before).toMatchObject({ activeWorkspace: a.workspace, tasks: a.tasks, loadingSnapshot: true, toasts: [] });
    await selection.deliver(b);
    expectSnapshot(b);
    expectTarget('B');
  });

  it('creates, edits and sends to the displayed A while B is loading', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    await select('A').deliver(a);
    const switching = select('B');
    const store = useAppStore.getState();
    const created = { ...a.tasks[0]!, id: 'new-in-A', title: 'Still on A' };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ task: created }, { status: 201 }));
    expect(await store.createTask({ title: created.title })).toEqual(created);
    expectRequest('POST', API_ROUTES.tasks('A'));

    const edited = { ...created, title: 'Edited on A' };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ task: edited }));
    await store.updateTask(created.id, { title: edited.title });
    expectRequest('PATCH', API_ROUTES.task('A', created.id));
    const handoff = { ...a.handoffs[0]!, id: 'sent-in-A' };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ handoff }));
    await store.sendPaneMessage('A-dev', { text: 'Still in A' });
    expectRequest('POST', API_ROUTES.paneSend('A', 'A-dev'));
    expect(useAppStore.getState()).toMatchObject({
      activeWorkspaceId: 'B', activeWorkspace: a.workspace, loadingSnapshot: true,
      tasks: [edited, ...a.tasks], handoffs: [handoff, ...a.handoffs],
    });

    store.toggleMaximizePane('A-dev');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({}));
    await store.batchUpdatePaneTabs([{ paneId: 'A-dev', tab: 'Planning' }]);
    expectRequest('PATCH', API_ROUTES.pane('A', 'A-dev'));
    expect(useAppStore.getState().maximizedPaneId).toBe('A-dev');
    await switching.deliver(b);
    expectSnapshot(b);
  });

  it('isolates late A writes from B and does not hand a stale task back to the composer', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    await select('A').deliver(a);
    const store = useAppStore.getState();
    const taskResponse = nextResponse();
    const creating = store.createTask({ title: 'Slow A task' });
    const messageResponse = nextResponse();
    const sending = store.sendPaneMessage('A-dev', { text: 'Slow A message' });
    const configResponse = nextResponse();
    const renaming = store.updateWorkspace({ name: 'Renamed A' });
    await select('B').deliver(b);

    taskResponse.resolve(Response.json({ task: { ...a.tasks[0], id: 'slow-A', title: 'Slow A task' } }, { status: 201 }));
    messageResponse.resolve(Response.json({ handoff: a.handoffs[0] }));
    configResponse.resolve(Response.json({ workspace: { ...a.workspace, name: 'Renamed A' } }));
    expect(await creating).toBeNull();
    await Promise.all([sending, renaming]);
    expectSnapshot(b);
    expect(useAppStore.getState().workspaces.find((ws) => ws.id === 'A')?.name).toBe('Renamed A');
  });

  it('removes a pane from its group through the daemon update contract', async () => {
    const a = snapshot('A');
    const pane = a.workspace.panes.find((item) => item.tab)!;
    await select('A').deliver(a);
    const cleared = { ...pane, tab: undefined };
    vi.mocked(fetch).mockImplementationOnce(async (_url, init) => {
      const { tab } = JSON.parse(String(init?.body));
      expect(tab).toBeNull();
      return Response.json({ pane: cleared });
    }).mockResolvedValueOnce(Response.json({ ...a, workspace: {
      ...a.workspace, panes: a.workspace.panes.map((item) => item.id === pane.id ? cleared : item),
    } }));
    await useAppStore.getState().batchUpdatePaneTabs([{ paneId: pane.id, tab: null }]);
    expect(useAppStore.getState().activeWorkspace?.panes.find((item) => item.id === pane.id)?.tab).toBeUndefined();
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('preserves the new workspace layout if a pane-tab update is awaiting an older refresh', async () => {
    await select('A').deliver(snapshot('A'));
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({}));
    const refreshing = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    vi.mocked(fetch).mockImplementationOnce(() => {
      refreshing.resolve();
      return response.promise;
    });
    const savingTabs = useAppStore.getState().batchUpdatePaneTabs([{ paneId: 'A-dev', tab: 'Planning' }]);
    await refreshing.promise;
    expectRequest('GET', API_ROUTES.workspace('A'));
    await select('B').deliver(snapshot('B'));
    useAppStore.getState().toggleMaximizePane('B-review');
    response.resolve(Response.json(snapshot('A', 2)));
    await savingTabs;
    expect(useAppStore.getState()).toMatchObject({ activeWorkspace: { id: 'B' }, maximizedPaneId: 'B-review' });
  });

  it.each(['stay on A', 'switch to C'])('applies A live events and silently refetches on rollback, then %s', async (next) => {
    const a = snapshot('A');
    await select('A').deliver(a);
    selectReviewOnBoard('A');
    const switching = select('B');
    const ts = a.workspace.updatedAt;
    const live = { ...a.tasks[0]!, id: 'live-A' };
    const handoff = { ...a.handoffs[0]!, id: 'live-handoff-A' };
    const alert = makeAlert({ workspaceId: 'A', id: 'live-alert-A' });
    const pane = { ...a.panes[0]!, status: 'working' as const };
    const store = useAppStore.getState();
    store.handleWsEvent({ type: 'board:updated', workspaceId: 'A', reason: 'task_created', task: live, ts });
    store.handleWsEvent({ type: 'handoff:created', workspaceId: 'A', handoff, ts });
    store.handleWsEvent({ type: 'alert:created', workspaceId: 'A', alert, ts });
    store.handleWsEvent({ type: 'pty:status', workspaceId: 'A', paneId: pane.paneId, state: pane, ts });
    expect(useAppStore.getState()).toMatchObject({
      activeWorkspaceId: 'B', activeWorkspace: a.workspace, loadingSnapshot: true, tasks: [live, ...a.tasks],
      handoffs: [handoff, ...a.handoffs], alerts: [alert, ...a.alerts], panes: [pane, a.panes[1]],
    });

    const refreshAction = vi.spyOn(useAppStore.getState(), 'refreshActiveWorkspace');
    const recovery = nextResponse();
    await switching.fail('B unavailable');
    expectRequest('GET', API_ROUTES.workspace('A'));
    expectTarget('A');
    const resync = refreshAction.mock.results.at(-1)!.value;
    expect(useAppStore.getState()).toMatchObject({ loadingSnapshot: false, activeWorkspaceTabId: 'group:Reviews', focusedPaneId: 'A-review' });
    if (next === 'switch to C') await select('C').deliver(snapshot('C'));
    const onReturn = useAppStore.getState();
    const missed = { ...live, id: 'missed-while-subscribed-to-B' };
    const updatedA = { ...a, tasks: [missed, live, ...a.tasks], handoffs: [handoff, ...a.handoffs], alerts: [alert, ...a.alerts], panes: [pane, a.panes[1]!] };
    recovery.resolve(Response.json(updatedA));
    await resync;
    if (next === 'switch to C') {
      expect(useAppStore.getState()).toBe(onReturn);
      expectSnapshot(snapshot('C'));
    } else {
      expectSnapshot(updatedA);
      expect(useAppStore.getState()).toMatchObject({ activeWorkspaceTabId: 'group:Reviews', focusedPaneId: 'A-review', selectedTaskId: a.tasks[0]!.id });
    }
  });

  it('restores A ownership after B fails, rejects outstanding B data, and posts the next task to A', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    await select('A').deliver(a);
    selectReviewOnBoard('A');
    useAppStore.getState().setChangesDrawerOpen(true);
    const selection = select('B');
    const wsRefresh = vi.spyOn(useAppStore.getState(), 'refreshActiveWorkspace');
    const background = pendingGet('B', () => {
      useAppStore.getState().handleWsEvent({
        type: 'board:updated', reason: 'task_created', task: b.tasks[0], workspaceId: 'B', ts: b.workspace.updatedAt,
      });
      return wsRefresh.mock.results[0]!.value;
    });
    useAppStore.getState().handleWsEvent({
      type: 'pty:status', workspaceId: 'B', paneId: 'B-dev', state: b.panes[0]!, ts: b.workspace.updatedAt,
    });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ workspaces: [a.workspace, b.workspace] }));
    await useAppStore.getState().refreshWorkspaceSummaries();
    expect(useAppStore.getState()).toMatchObject({ activeWorkspace: a.workspace, tasks: a.tasks, panes: a.panes });
    await selection.fail('B selection unavailable');
    expectSnapshot(a);
    expectTarget('A');
    const restored = useAppStore.getState();
    expect(restored).toMatchObject({
      changesDrawerOpen: true, focusedPaneId: 'A-review', activeWorkspaceTabId: 'group:Reviews',
      activeView: 'board', selectedTaskId: a.tasks[0]!.id, toasts: [{ tone: 'error', description: 'B selection unavailable' }],
    });
    await background.deliver(b);
    expect(useAppStore.getState()).toBe(restored);
    const task = { ...a.tasks[0]!, id: 'created-on-A', title: 'After rollback' };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ task }, { status: 201 }));
    expect(await restored.createTask({ title: task.title })).toEqual(task);
    const [url, options] = vi.mocked(fetch).mock.lastCall!;
    expect(new URL(String(url)).pathname).toBe(API_ROUTES.tasks('A'));
    expect(options?.method).toBe('POST');
    expect(useAppStore.getState().tasks).toEqual([task, ...a.tasks]);
  });

  it('clears the target and subscription on initial failure and invalidates a pending refresh', async () => {
    const selection = select('B');
    const background = refresh('B');
    await selection.fail('First selection failed');
    expectTarget(null);
    const cleared = useAppStore.getState();
    expect(cleared).toMatchObject({ activeWorkspace: null, loadingSnapshot: false, tasks: [], focusedPaneId: null,
      activeWorkspaceTabId: null, toasts: [{ tone: 'error', description: 'First selection failed' }] });
    await background.deliver(snapshot('B'));
    expect(useAppStore.getState()).toBe(cleared);
  });

  it('replaces a removed focused pane and tab with a valid tab in the same workspace', async () => {
    await select('A').deliver(snapshot('A'));
    useAppStore.getState().selectWorkspaceTab('group:Reviews');
    const changed = snapshot('A', 2);
    changed.workspace.panes = changed.workspace.panes.filter((pane) => pane.id !== 'A-review');
    changed.panes = changed.panes.filter((pane) => pane.paneId !== 'A-review');
    await refresh('A').deliver(changed);
    expect(useAppStore.getState()).toMatchObject({ activeWorkspaceTabId: 'pane:A-dev', focusedPaneId: 'A-dev', activePaneTab: null });
  });

  it('opens cross-workspace attention at the requested task section and ignores a removed target', async () => {
    await select('A').deliver(snapshot('A'));
    const pending = pendingGet('B', () => useAppStore.getState().handleNotificationTarget({
      workspaceId: 'B', taskId: 'task-B-v1', attentionKind: 'requirement',
    }));
    await pending.deliver(snapshot('B'));
    const state = useAppStore.getState();
    expect(state).toMatchObject({ activeView: 'board', selectedTaskId: 'task-B-v1',
      taskDrawerRequest: { taskId: 'task-B-v1', action: 'feedback' } });
    await state.handleNotificationTarget({ workspaceId: 'B', taskId: 'task-B-v1', attentionKind: 'merge_ready' });
    expect(useAppStore.getState().taskDrawerRequest?.action).toBe('merge');
    await state.handleNotificationTarget({ workspaceId: 'B', taskId: 'removed', attentionKind: 'delivery' });
    expect(useAppStore.getState()).toMatchObject({ selectedTaskId: 'task-B-v1', toasts: [{ tone: 'info' }] });
  });

  describe.each([
    ['live pane', () => useAppStore.getState().jumpToWorkspacePane('B', 'B-review')],
    ['task notification', () => useAppStore.getState().handleNotificationTarget({ workspaceId: 'B', taskId: 'task-B-v1' })],
  ] as const)('%s navigation', (kind, navigate) => {
    it('leaves the A board, task and focus intact after switching back during the B GET', async () => {
      await select('A').deliver(snapshot('A'));
      const pending = pendingGet('B', navigate);
      await select('A').deliver(snapshot('A', 2));
      selectReviewOnBoard('A');
      const board = useAppStore.getState();
      await pending.deliver(snapshot('B'));
      expect(useAppStore.getState()).toBe(board);
      expect(board).toMatchObject({ activeView: 'board', selectedTaskId: 'task-A-v2', focusedPaneId: 'A-review' });
    });

    it('stays on the A board when selecting B fails', async () => {
      await select('A').deliver(snapshot('A'));
      selectReviewOnBoard('A');
      await pendingGet('B', navigate).fail('B unavailable');
      expectTarget('A');
      expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: 'task-A-v1', focusedPaneId: 'A-review' });
    });

    it('finishes on the first committed B snapshot and leaves subsequent task edits intact on late 503', async () => {
      await select('A').deliver(snapshot('A'));
      const b = snapshot('B');
      const manual = { ...b.tasks[0]!, id: 'manually-opened-B', title: 'Second task' };
      b.tasks.push(manual);
      const selecting = vi.spyOn(useAppStore.getState(), 'selectWorkspace');
      const response = nextResponse();
      const navigation = navigate();
      const original = selecting.mock.results.at(-1)!.value;
      await refresh('B').deliver(b);
      const state = useAppStore.getState();
      expect(state).toMatchObject(kind === 'live pane'
        ? { activeView: 'panes', focusedPaneId: 'B-review' }
        : { activeView: 'board', selectedTaskId: b.tasks[0]!.id });
      await navigation;
      state.setActiveView('board');
      state.setSelectedTaskId(manual.id);
      const edited = { ...manual, title: 'Edited in B' };
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ task: edited }));
      await state.updateTask(manual.id, { title: edited.title });
      const afterEdit = useAppStore.getState();
      response.resolve(Response.json({ error: { message: 'Delayed selection error' } }, { status: 503 }));
      await original;
      expect(useAppStore.getState()).toBe(afterEdit);
      expect(afterEdit).toMatchObject({ activeView: 'board', selectedTaskId: manual.id, tasks: [b.tasks[0], edited], toasts: [] });
    });

    it('respects a newer same-workspace navigation after a refresh commits B', async () => {
      await select('A').deliver(snapshot('A'));
      const pending = pendingGet('B', navigate);
      await refresh('B').deliver(snapshot('B', 2));
      await useAppStore.getState().handleNotificationTarget({ workspaceId: 'B', view: 'settings' });
      const newer = useAppStore.getState();
      await pending.deliver(snapshot('B'));
      expect(useAppStore.getState()).toBe(newer);
      expect(newer.activeView).toBe('settings');
    });
  });

  it.each(['open task', 'focus pane'])('invalidates a queued notification when the user chooses to %s', async (action) => {
    await select('A').deliver(snapshot('A'));
    const b = snapshot('B');
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.activeWorkspace?.id !== 'B' || previous.activeWorkspace?.id === 'B') return;
      if (action === 'open task') state.setSelectedTaskId(b.tasks[0]!.id);
      else state.focusPane('B-review', false);
    });
    try {
      const pending = pendingGet('B', () => useAppStore.getState().handleNotificationTarget({ workspaceId: 'B', view: 'settings' }));
      await pending.deliver(b);
      expect(useAppStore.getState()).toMatchObject(action === 'open task'
        ? { activeView: 'board', selectedTaskId: b.tasks[0]!.id }
        : { activeView: 'board', focusedPaneId: 'B-review' });
    } finally {
      unsubscribe();
    }
  });

  it('waits for a B snapshot even when an earlier navigation has already requested B', async () => {
    await select('A').deliver(snapshot('A'));
    const older = pendingGet('B', () => useAppStore.getState().handleNotificationTarget({ workspaceId: 'B', view: 'settings' }));
    const newer = pendingGet('B', () => useAppStore.getState().jumpToWorkspacePane('B', 'B-review'));
    expect(useAppStore.getState()).toMatchObject({ activeWorkspace: { id: 'A' }, activeView: 'board', focusedPaneId: 'A-dev' });
    await newer.deliver(snapshot('B', 2));
    const settled = useAppStore.getState();
    expect(settled).toMatchObject({ activeWorkspace: { id: 'B' }, activeView: 'panes', focusedPaneId: 'B-review' });
    await older.deliver(snapshot('B'));
    expect(useAppStore.getState()).toBe(settled);
  });

  it('only reports the current selection failure when an older refresh rejects', async () => {
    await select('A').deliver(snapshot('A'));
    selectReviewOnBoard('A');
    const obsolete = refresh('A');
    const current = select('A');
    await obsolete.fail('Stale refresh failed');
    expect(useAppStore.getState()).toMatchObject({ loadingSnapshot: true, toasts: [] });
    await current.fail('Current selection failed');
    expectTarget('A');
    expect(useAppStore.getState()).toMatchObject({
      activeWorkspace: { id: 'A' }, focusedPaneId: 'A-review', activeWorkspaceTabId: 'group:Reviews',
      loadingSnapshot: false, toasts: [{ tone: 'error', description: 'Current selection failed' }],
    });
  });

  function workspaceEvent(action: WorkspaceUpdateAction, id: string, workspace?: WorkspaceConfig) {
    useAppStore.getState().handleWsEvent({
      type: 'workspace:updated', workspaceId: id, action, workspace, ts: '2026-01-02T00:00:00.000Z',
    });
  }

  it('adds a workspace once without taking focus from the displayed workspace', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    await select('A').deliver(a);
    selectReviewOnBoard('A');
    workspaceEvent('created', 'B', b.workspace);
    workspaceEvent('created', 'B', b.workspace);

    expectSnapshot(a);
    expect(useAppStore.getState()).toMatchObject({
      workspaces: [a.workspace, b.workspace], focusedPaneId: 'A-review',
      workspaceSummaries: { B: {
        runningPaneCount: 0, openTaskCount: 0, readyTaskCount: 0, enabledPatrolCount: 0,
        panes: [{ paneId: 'B-dev', status: 'exited' }, { paneId: 'B-review', status: 'exited' }],
      } },
    });
    expect(wsClient.subscribeWorkspace).toHaveBeenCalledExactlyOnceWith('A');
  });

  it.each([true, false])('selects an external creation from an empty view with payload=%s', async (hasPayload) => {
    const created = snapshot('B');
    if (!hasPayload) {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ workspaces: [created.workspace] }));
    }
    const response = nextResponse();
    workspaceEvent('created', 'B', hasPayload ? created.workspace : undefined);
    await vi.waitFor(() => expectRequest('GET', API_ROUTES.workspace('B')), { interval: 5 });
    response.resolve(Response.json(created));
    await vi.waitFor(() => expectSnapshot(created), { interval: 5 });
    expect(wsClient.subscribeWorkspace).toHaveBeenCalledExactlyOnceWith('B');
  });

  it('applies background pane additions, removals and renames while retaining live summary fields', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    await select('A').deliver(a);
    const live = { ...b.panes[0]!, status: 'working' as const, pid: 123, cols: 90 };
    useAppStore.setState((state) => ({
      workspaces: [a.workspace, b.workspace],
      paneStatusSince: { ...state.paneStatusSince, 'B-dev': 41, 'B-review': 42 },
      workspaceSummaries: { ...state.workspaceSummaries, B: {
        runningPaneCount: 2, openTaskCount: 6, readyTaskCount: 2, enabledPatrolCount: 0, panes: [live, b.panes[1]!],
      } },
    }));
    const updated: WorkspaceConfig = {
      ...b.workspace, name: 'Renamed B', patrols: b.patrols,
      panes: [
        { ...b.workspace.panes[0]!, name: 'New lead', role: 'advisor', adapterId: 'shell' },
        makePane({ id: 'B-new', workspaceId: 'B', name: 'New agent', order: 1 }),
      ],
    };
    workspaceEvent('updated', 'B', updated);

    expectSnapshot(a);
    expect(useAppStore.getState()).toMatchObject({
      workspaces: [a.workspace, updated], paneStatusSince: { 'B-dev': 41 },
      workspaceSummaries: { B: {
        runningPaneCount: 1, openTaskCount: 6, readyTaskCount: 2, enabledPatrolCount: 1,
        panes: [
          { ...live, name: 'New lead', role: 'advisor', adapterId: 'shell' },
          { paneId: 'B-new', name: 'New agent', status: 'exited', cwd: updated.repoPath },
        ],
      } },
    });
    expect(useAppStore.getState().paneStatusSince['B-review']).toBeUndefined();
  });

  it('keeps active pane removal and rename when an older workspace snapshot finishes', async () => {
    const a = snapshot('A');
    await select('A').deliver(a);
    useAppStore.getState().selectWorkspaceTab('group:Reviews');
    const slow = refresh('A');
    const updated = { ...a.workspace, panes: [{ ...a.workspace.panes[0]!, name: 'Lead' }] };
    workspaceEvent('updated', 'A', updated);
    expect(useAppStore.getState()).toMatchObject({ activeWorkspace: updated, focusedPaneId: 'A-dev' });
    await slow.deliver(a);
    expect(useAppStore.getState()).toMatchObject({
      activeWorkspace: updated, workspaces: [updated], panes: [{ paneId: 'A-dev', name: 'Lead' }],
    });
  });

  it('removes a background workspace and ignores its delayed exited status', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    await select('A').deliver(a);
    workspaceEvent('created', 'B', b.workspace);
    const pane = b.panes[0]!;
    const status = { type: 'pty:status', workspaceId: 'B', paneId: pane.paneId, ts: b.workspace.updatedAt } as const;
    useAppStore.getState().handleWsEvent({ ...status, state: pane });
    expect(useAppStore.getState().paneStatusSince[pane.paneId]).toBeDefined();
    workspaceEvent('deleted', 'B');
    const afterDelete = useAppStore.getState();
    expect(afterDelete.workspaces).toEqual([a.workspace]);
    expect(afterDelete.workspaceSummaries.B).toBeUndefined();
    expect(afterDelete.paneStatusSince[pane.paneId]).toBeUndefined();
    useAppStore.getState().handleWsEvent({ ...status, state: { ...pane, status: 'exited' } });
    expect(useAppStore.getState()).toBe(afterDelete);
    expectSnapshot(a);
  });

  it('clears the old A display and lets its pending B selection finish ahead of C', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    const c = snapshot('C');
    await select('A').deliver(a);
    useAppStore.setState({ workspaces: [c.workspace, a.workspace, b.workspace] });
    const switching = select('B');

    workspaceEvent('deleted', 'A');
    expectTarget('B');
    expect(useAppStore.getState()).toMatchObject({
      activeWorkspace: null, loadingSnapshot: true, panes: [], tasks: [], handoffs: [], patrols: [],
      recentPatrolRuns: [], alerts: [], workspaces: [c.workspace, b.workspace],
    });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
    await switching.deliver(b);
    expectSnapshot(b);
    expect(wsClient.subscribeWorkspace).toHaveBeenCalledTimes(2);
  });

  it('returns to the displayed A when the pending B selection is deleted', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    const c = snapshot('C');
    await select('A').deliver(a);
    useAppStore.setState({ workspaces: [c.workspace, a.workspace, b.workspace] });
    const switching = select('B');
    const response = nextResponse();

    workspaceEvent('deleted', 'B');
    expectRequest('GET', API_ROUTES.workspace('A'));
    await switching.fail('Workspace vanished during the switch');
    expect(useAppStore.getState().toasts).toEqual([]);
    response.resolve(Response.json(a));
    await vi.waitFor(() => expectSnapshot(a), { interval: 5 });
    expectTarget('A');
    expect(useAppStore.getState().workspaces).toEqual([c.workspace, a.workspace]);
  });

  it('does not roll back a failed selection to a workspace missing from the list', async () => {
    const a = snapshot('A');
    const c = snapshot('C');
    await select('A').deliver(a);
    const switching = select('B');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ workspaces: [c.workspace] }));
    await useAppStore.getState().refreshWorkspaceSummaries();
    const response = nextResponse();
    await switching.fail('Could not open B');
    expectTarget('C');
    expectRequest('GET', API_ROUTES.workspace('C'));
    response.resolve(Response.json(c));
    await vi.waitFor(() => expectSnapshot(c), { interval: 5 });
  });

  it('clears the display and subscription when the final workspace is deleted', async () => {
    const a = snapshot('A');
    await select('A').deliver(a);
    workspaceEvent('deleted', 'A');
    expectTarget(null);
    expect(useAppStore.getState()).toMatchObject({
      activeWorkspace: null, loadingSnapshot: false, workspaces: [], panes: [], tasks: [], toasts: [],
      workspaceSummaries: {}, paneStatusSince: {},
    });
  });

  it.each([true, false])('selects a local creation once with WS first=%s', async (wsFirst) => {
    const created = snapshot('B');
    created.panes = created.panes.map((pane, index) => ({ ...pane, name: created.workspace.panes[index]!.name }));
    created.workspace.patrols = created.patrols;
    const response = nextResponse();
    const opening = useAppStore.getState().createWorkspace({ name: created.workspace.name, repoPath: created.workspace.repoPath });
    const snapshotResponse = nextResponse();
    if (wsFirst) {
      workspaceEvent('created', 'B', created.workspace);
      expect(wsClient.subscribeWorkspace).not.toHaveBeenCalled();
    }
    response.resolve(Response.json({ workspace: created.workspace }, { status: 201 }));
    await vi.waitFor(() => expectRequest('GET', API_ROUTES.workspace('B')), { interval: 5 });
    if (!wsFirst) workspaceEvent('created', 'B', created.workspace);
    snapshotResponse.resolve(Response.json(created));
    await opening;

    expectSnapshot(created);
    expect(useAppStore.getState().workspaces).toEqual([created.workspace]);
    expect(wsClient.subscribeWorkspace).toHaveBeenCalledExactlyOnceWith('B');
  });

  it('closes a late local 201 without reviving the workspace or requesting its snapshot', async () => {
    const b = snapshot('B');
    useAppStore.getState().setNewWorkspaceModalOpen(true);
    const response = nextResponse();
    const creating = useAppStore.getState().createWorkspace({ name: b.workspace.name, repoPath: b.workspace.repoPath });
    workspaceEvent('created', 'B', b.workspace);
    workspaceEvent('deleted', 'B');
    response.resolve(Response.json({ workspace: b.workspace }, { status: 201 }));
    await creating;

    expect(useAppStore.getState()).toMatchObject({
      newWorkspaceModalOpen: false, workspaces: [], workspaceSummaries: {}, activeWorkspaceId: null, toasts: [],
    });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    expect(wsClient.subscribeWorkspace).not.toHaveBeenCalled();
  });

  it('rejects a late 201 for a workspace removed by the authoritative reconnect list', async () => {
    const b = snapshot('B');
    const store = useAppStore.getState();
    store.setNewWorkspaceModalOpen(true);
    const response = nextResponse();
    const creating = store.createWorkspace({ name: b.workspace.name, repoPath: b.workspace.repoPath });
    workspaceEvent('created', 'B', b.workspace);
    expect(useAppStore.getState().workspaces).toEqual([b.workspace]);

    store.setWsStatus('reconnecting');
    const list = nextResponse();
    store.setWsStatus('connected');
    expectRequest('GET', API_ROUTES.WORKSPACES);
    list.resolve(Response.json({ workspaces: [], summaries: {} }));
    await vi.waitFor(() => expect(useAppStore.getState().workspaces).toEqual([]), { interval: 5 });
    response.resolve(Response.json({ workspace: b.workspace }, { status: 201 }));
    await creating;

    expect(useAppStore.getState()).toMatchObject({
      newWorkspaceModalOpen: false, workspaces: [], workspaceSummaries: {}, activeWorkspaceId: null, toasts: [],
    });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
    expect(wsClient.subscribeWorkspace).not.toHaveBeenCalled();
  });

  it('selects an external first workspace after a pending local create fails', async () => {
    const b = snapshot('B');
    const rejectedCreate = nextResponse();
    const creating = useAppStore.getState().createWorkspace({ name: 'Rejected', repoPath: '/tmp/rejected' });
    workspaceEvent('created', 'B', b.workspace);
    expect(wsClient.subscribeWorkspace).not.toHaveBeenCalled();
    const response = nextResponse();

    rejectedCreate.resolve(Response.json({ error: { message: 'Invalid workspace' } }, { status: 400 }));
    await expect(creating).rejects.toMatchObject({ status: 400 });
    expectRequest('GET', API_ROUTES.workspace('B'));
    response.resolve(Response.json(b));
    await vi.waitFor(() => expectSnapshot(b), { interval: 5 });
    expect(wsClient.subscribeWorkspace).toHaveBeenCalledExactlyOnceWith('B');
  });

  describe.each(['update', 'rename', 'trust'] as const)('a pending local %s', (action) => {
    it.each(['updated', 'deleted'] as const)('respects a WS %s during the request', async (change) => {
      const a = snapshot('A');
      await select('A').deliver(a);
      const response = nextResponse();
      const store = useAppStore.getState();
      const edit = action === 'update' ? store.updateWorkspace({ name: 'Local edit' })
        : action === 'rename' ? store.renameWorkspace('A', 'Local edit') : store.trustRepoConfig('A', true);
      const live = { ...a.workspace, name: 'Live edit', updatedAt: '2026-01-02T00:00:00.000Z' };
      workspaceEvent(change, 'A', change === 'updated' ? live : undefined);
      const followup = action === 'trust' && change === 'updated' ? nextResponse() : undefined;
      response.resolve(Response.json({ workspace: { ...a.workspace, name: 'Local edit', updatedAt: live.updatedAt } }));

      if (followup) {
        await vi.waitFor(() => expectRequest('GET', API_ROUTES.workspace('A')), { interval: 5 });
        expect(useAppStore.getState().activeWorkspace).toEqual(live);
        followup.resolve(Response.json({ ...a, workspace: live }));
      }
      await edit;
      expect(useAppStore.getState()).toMatchObject(change === 'deleted'
        ? { activeWorkspaceId: null, activeWorkspace: null, workspaces: [] }
        : { activeWorkspaceId: 'A', activeWorkspace: live, workspaces: [live] });
      expect(vi.mocked(fetch)).toHaveBeenCalledTimes(followup ? 3 : 2);
    });
  });

  it('keeps reconnect config when an earlier PATCH response and an old WS config arrive late', async () => {
    const a = snapshot('A');
    await select('A').deliver(a);
    const store = useAppStore.getState();
    store.setWsStatus('reconnecting');
    const patch = nextResponse();
    const renaming = store.renameWorkspace('A', 'Local rename');
    expectRequest('PATCH', API_ROUTES.workspace('A'));
    const local = { ...a.workspace, name: 'Local rename', updatedAt: '2026-01-02T00:00:00.000Z' };
    const latest = renamedSnapshot('2026-01-03T00:00:00.000Z');
    const list = nextResponse();
    store.setWsStatus('connected');
    const details = nextResponse();
    list.resolve(Response.json({ workspaces: [latest.workspace] }));
    await vi.waitFor(() => expectRequest('GET', API_ROUTES.workspace('A')), { interval: 5 });
    details.resolve(Response.json(latest));
    await vi.waitFor(() => expectSnapshot(latest), { interval: 5 });

    patch.resolve(Response.json({ workspace: local }));
    await renaming;
    workspaceEvent('updated', 'A', local);
    expectSnapshot(latest);
    expect(useAppStore.getState().workspaces).toEqual([latest.workspace]);
  });

  it('ignores an old daemon trust result after its follow-up snapshot finishes', async () => {
    const a = snapshot('A');
    await select('A').deliver(a);
    const response = nextResponse();
    const trusting = useAppStore.getState().trustRepoConfig('A', true);
    expectRequest('POST', API_ROUTES.workspaceTrustConfig('A'));
    const refresh = nextResponse();
    const trusted = { ...a.workspace, repoConfigTrusted: true, updatedAt: '2026-01-02T00:00:00.000Z' };
    response.resolve(Response.json({ workspace: trusted }));
    await vi.waitFor(() => expectRequest('GET', API_ROUTES.workspace('A')), { interval: 5 });

    const b = snapshot('B');
    await switchDaemon(b);
    const { toasts } = useAppStore.getState();
    refresh.resolve(Response.json({ ...a, workspace: trusted }));
    expect(await trusting).toBeNull();
    expectSnapshot(b);
    expect(useAppStore.getState().toasts).toEqual(toasts);
  });

  it('does not select the fallback again when the local DELETE response follows WS', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    await select('A').deliver(a);
    useAppStore.setState({ workspaces: [a.workspace, b.workspace] });
    const response = nextResponse();
    const deleting = useAppStore.getState().deleteWorkspace('A');
    const snapshotResponse = nextResponse();
    workspaceEvent('deleted', 'A');
    expectTarget('B');
    expectRequest('GET', API_ROUTES.workspace('B'));
    response.resolve(Response.json({ deleted: true }));
    await deleting;
    expect(wsClient.subscribeWorkspace).toHaveBeenCalledTimes(2);
    expect(useAppStore.getState().toasts).toEqual([expect.objectContaining({ tone: 'info' })]);
    snapshotResponse.resolve(Response.json(b));
    await vi.waitFor(() => expectSnapshot(b), { interval: 5 });
  });

  it.each(['refreshWorkspaceSummaries', 'fetchWorkspaces'] as const)(
    'merges stale rows for %s without losing newer real-time changes', async (action) => {
      const a = snapshot('A');
      const b = snapshot('B');
      const c = snapshot('C');
      await select('A').deliver(a);
      const response = nextResponse();
      const pending = useAppStore.getState()[action]();
      const updated = { ...a.workspace, name: 'Live workspace name' };
      workspaceEvent('created', 'B', b.workspace);
      workspaceEvent('updated', 'A', updated);
      if (action === 'fetchWorkspaces') vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...a, workspace: updated }));
      response.resolve(Response.json({ workspaces: [a.workspace, c.workspace], summaries: {} }));
      await pending;

      expect(useAppStore.getState()).toMatchObject({ loadingWorkspaces: false, activeWorkspace: updated, workspaces: [updated, c.workspace, b.workspace] });
      expect(useAppStore.getState().workspaceSummaries.B?.panes?.map((pane) => pane.paneId)).toEqual(['B-dev', 'B-review']);
      expect(wsClient.subscribeWorkspace).toHaveBeenCalledExactlyOnceWith('A');
    },
  );

  it('keeps A and B from the startup list and selects A after a live creation of C', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    const c = snapshot('C');
    const list = nextResponse();
    const pending = useAppStore.getState().fetchWorkspaces();
    workspaceEvent('created', 'C', c.workspace);
    expect(wsClient.subscribeWorkspace).not.toHaveBeenCalled();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(a));
    list.resolve(Response.json({ workspaces: [a.workspace, b.workspace] }));
    await pending;

    expectSnapshot(a);
    expectTarget('A');
    expect(useAppStore.getState().workspaces).toEqual([a.workspace, b.workspace, c.workspace]);
    expect(wsClient.subscribeWorkspace).toHaveBeenCalledExactlyOnceWith('A');
  });

  it('drops a workspace deleted after a list captured it and retains the other rows', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    const list = nextResponse();
    const pending = useAppStore.getState().fetchWorkspaces();
    workspaceEvent('deleted', 'A');
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(b));
    list.resolve(Response.json({ workspaces: [a.workspace, b.workspace] }));
    await pending;

    expectSnapshot(b);
    expect(useAppStore.getState().workspaces).toEqual([b.workspace]);
    expect(wsClient.subscribeWorkspace).toHaveBeenCalledExactlyOnceWith('B');
  });

  it('lets a newer summary GET finish startup and ignores the superseded list response', async () => {
    const original = snapshot('A');
    const current = snapshot('B');
    const list = nextResponse();
    const startup = useAppStore.getState().fetchWorkspaces();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ workspaces: [current.workspace] }));
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(current));
    await useAppStore.getState().refreshWorkspaceSummaries();
    list.resolve(Response.json({ workspaces: [original.workspace] }));
    await startup;

    expectSnapshot(current);
    expect(useAppStore.getState()).toMatchObject({ workspaces: [current.workspace], loadingWorkspaces: false });
    expect(wsClient.subscribeWorkspace).toHaveBeenCalledExactlyOnceWith('B');
  });

  it.each(['select', 'refresh'] as const)('replaces old list config and keeps newer pane status during %s', async (action) => {
    const a = snapshot('A');
    await select('A').deliver(a);
    const list = nextResponse();
    const pending = useAppStore.getState().refreshWorkspaceSummaries();
    const reading = action === 'select' ? select('A') : refresh('A');
    const live = { ...a.panes[0]!, name: a.workspace.panes[0]!.name, status: 'working' as const, pid: 123 };
    useAppStore.getState().handleWsEvent({
      type: 'pty:status', workspaceId: 'A', paneId: live.paneId, state: live, ts: a.workspace.updatedAt,
    });
    list.resolve(Response.json({ workspaces: [a.workspace] }));
    await pending;

    const fresh = snapshot('A', 2);
    fresh.workspace.patrols = fresh.patrols;
    fresh.workspace.panes.push(makePane({ id: 'A-new', workspaceId: 'A', name: 'Extra' }));
    fresh.panes.push({ ...fresh.panes[0]!, paneId: 'A-new', name: 'Extra', status: 'exited' });
    await reading.deliver(fresh);
    expectSnapshot({ ...fresh, panes: [live, ...fresh.panes.slice(1)] });
    expect(useAppStore.getState().workspaces).toEqual([fresh.workspace]);
  });

  describe.each(['list', 'snapshot'] as const)('a delayed workspace %s', (lateSource) => {
    it.each(['different', 'equal'] as const)('keeps the freshest configuration with %s server timestamps', async (timestamps) => {
      const a = snapshot('A');
      await select('A').deliver(a);
      const latest = renamedSnapshot(timestamps === 'equal' ? a.workspace.updatedAt : '2026-01-02T00:00:00.000Z');
      const store = useAppStore.getState();
      const oldResponse = nextResponse();
      const old = lateSource === 'list' ? store.refreshWorkspaceSummaries() : store.refreshActiveWorkspace();
      const newResponse = nextResponse();
      const reading = lateSource === 'list' ? store.refreshActiveWorkspace() : store.refreshWorkspaceSummaries();
      newResponse.resolve(Response.json(lateSource === 'list' ? latest : { workspaces: [latest.workspace] }));
      await reading;
      expect(useAppStore.getState().activeWorkspace).toEqual(latest.workspace);

      oldResponse.resolve(Response.json(lateSource === 'list' ? { workspaces: [a.workspace] } : a));
      await old;
      expect(useAppStore.getState()).toMatchObject({
        workspaces: [latest.workspace], activeWorkspace: latest.workspace,
        panes: [{ paneId: 'A-dev', name: 'Latest pane' }, expect.objectContaining({ paneId: 'A-review' })],
        patrols: latest.patrols,
        tasks: lateSource === 'list' ? latest.tasks : a.tasks,
        handoffs: lateSource === 'list' ? latest.handoffs : a.handoffs,
        alerts: lateSource === 'list' ? latest.alerts : a.alerts,
      });
    });
  });

  it.each(['panes', 'patrols'] as const)('uses the newest valid config timestamp from %s', async (source) => {
    const a = snapshot('A');
    await select('A').deliver(a);
    const newer = renamedSnapshot('invalid');
    const revision = '2026-01-03T00:00:00.000Z';
    if (source === 'panes') {
      const pane = { ...newer.workspace.panes[0]!, updatedAt: revision };
      newer.workspace.panes[0] = pane;
    } else {
      const patrol = { ...newer.workspace.patrols[0]!, updatedAt: revision };
      newer.workspace.patrols[0] = patrol;
    }
    await refresh('A').deliver(newer);
    workspaceEvent('updated', 'A', { ...a.workspace, updatedAt: '2026-01-02T00:00:00.000Z' });
    expect(useAppStore.getState().activeWorkspace).toEqual(newer.workspace);
  });

  it('discards old lists, snapshots and creations when switching the daemon', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    const c = snapshot('C');
    await select('A').deliver(a);
    const oldSnapshot = refresh('A');
    const oldResponse = nextResponse();
    const store = useAppStore.getState();
    const oldList = store.fetchWorkspaces();
    const oldCreate = nextResponse();
    const creating = store.createWorkspace({ name: c.workspace.name, repoPath: c.workspace.repoPath });
    workspaceEvent('deleted', 'B');

    await switchDaemon(b);
    expectSnapshot(b);

    oldResponse.resolve(Response.json({ workspaces: [a.workspace] }));
    oldCreate.resolve(Response.json({ workspace: c.workspace }, { status: 201 }));
    await Promise.all([oldList, creating, oldSnapshot.deliver(a)]);
    const live = { ...b.panes[0]!, status: 'working' as const };
    store.handleWsEvent({ type: 'pty:status', workspaceId: 'B', paneId: live.paneId, state: live, ts: b.workspace.updatedAt });
    expect(useAppStore.getState()).toMatchObject({
      workspaces: [b.workspace], activeWorkspace: b.workspace, loadingWorkspaces: false,
      loadingSnapshot: false, panes: [live, b.panes[1]],
    });
    expectTarget('B');
    expect(vi.mocked(wsClient.subscribeWorkspace).mock.calls).toEqual([['A'], ['B']]);
  });

  it.each([false, true])('resyncs on reconnect when the former workspace was deleted=%s', async (hadWorkspace) => {
    const a = snapshot('A');
    const b = snapshot('B');
    if (hadWorkspace) await select('A').deliver(a);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ workspaces: [b.workspace] }));
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(b));
    const store = useAppStore.getState();
    store.setWsStatus('reconnecting');
    store.setWsStatus('connected');

    await vi.waitFor(() => expectSnapshot(b), { interval: 5 });
    expectTarget('B');
    expect(useAppStore.getState().workspaces).toEqual([b.workspace]);
    expect(useAppStore.getState().toasts).toEqual([]);
  });

  it('reconciles an offline removal and creation even with a live update during the reconnect list', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    const c = snapshot('C');
    await select('A').deliver(a);
    useAppStore.setState({ workspaces: [a.workspace, b.workspace] });
    const store = useAppStore.getState();
    store.setWsStatus('reconnecting');
    const response = nextResponse();
    store.setWsStatus('connected');
    const updatedB = { ...b.workspace, name: 'Live B' };
    workspaceEvent('updated', 'B', updatedB);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(c));
    response.resolve(Response.json({ workspaces: [c.workspace, b.workspace] }));

    await vi.waitFor(() => expectSnapshot(c), { interval: 5 });
    expectTarget('C');
    expect(useAppStore.getState()).toMatchObject({ workspaces: [c.workspace, updatedB], toasts: [] });
    expect(useAppStore.getState().workspaceSummaries.A).toBeUndefined();
    expect(useAppStore.getState().paneStatusSince['A-dev']).toBeUndefined();
  });

  it('retains a live 1/1 pane count when an in-flight reconnect list reports 0/1', async () => {
    const a = snapshot('A');
    const b = snapshot('B');
    b.workspace.panes = b.workspace.panes.slice(0, 1);
    const exited = { ...b.panes[0]!, name: b.workspace.panes[0]!.name, status: 'exited' as const };
    const running = { ...exited, status: 'working' as const, pid: 123 };
    await select('A').deliver(a);
    useAppStore.setState({ workspaces: [a.workspace, b.workspace] });
    const store = useAppStore.getState();
    store.setWsStatus('reconnecting');
    const response = nextResponse();
    store.setWsStatus('connected');
    store.handleWsEvent({ type: 'pty:status', workspaceId: 'B', paneId: running.paneId, state: running, ts: b.workspace.updatedAt });
    const since = useAppStore.getState().paneStatusSince[running.paneId];
    const activeRefresh = nextResponse();
    response.resolve(Response.json({
      workspaces: [a.workspace, b.workspace],
      summaries: { B: { runningPaneCount: 0, openTaskCount: 3, enabledPatrolCount: 0, panes: [exited] } },
    }));

    await vi.waitFor(() => expectRequest('GET', API_ROUTES.workspace('A')), { interval: 5 });
    expect(useAppStore.getState().workspaceSummaries.B).toEqual({
      runningPaneCount: 1, openTaskCount: 3, enabledPatrolCount: 0, panes: [running],
    });
    expect(useAppStore.getState().paneStatusSince[running.paneId]).toBe(since);
    const refreshed = snapshot('A', 2);
    activeRefresh.resolve(Response.json(refreshed));
    await vi.waitFor(() => expectSnapshot(refreshed), { interval: 5 });
    expect(wsClient.subscribeWorkspace).toHaveBeenCalledExactlyOnceWith('A');
  });

  it.each(['startup', 'reconnect'] as const)('merges server counts and retained plus live panes after a %s list', async (phase) => {
    const a = snapshot('A');
    const b = snapshot('B');
    const store = useAppStore.getState();
    if (phase === 'reconnect') {
      await select('A').deliver(a);
      useAppStore.setState({ workspaces: [a.workspace, b.workspace] });
      store.setWsStatus('reconnecting');
    }
    const list = nextResponse();
    const startup = phase === 'startup' ? store.fetchWorkspaces() : undefined;
    if (phase === 'reconnect') store.setWsStatus('connected');
    expectRequest('GET', API_ROUTES.WORKSPACES);

    const lead = { ...b.workspace.panes[0]!, name: 'New lead', role: 'advisor' as const, adapterId: 'shell' };
    const added = makePane({ id: 'B-added', workspaceId: 'B', name: 'New pane' });
    const updated = {
      ...b.workspace, name: 'Renamed B', panes: [lead, added], patrols: b.patrols, updatedAt: '2026-01-02T00:00:00.000Z',
    };
    workspaceEvent('updated', 'B', updated);
    const existing = { ...b.panes[0]!, status: 'working' as const, pid: 123 };
    const live = { ...existing, paneId: added.id, name: added.name, pid: 456 };
    store.handleWsEvent({ type: 'pty:status', workspaceId: 'B', paneId: added.id, state: live, ts: updated.updatedAt });
    const details = nextResponse();
    list.resolve(Response.json({
      workspaces: [a.workspace, b.workspace],
      summaries: { B: { runningPaneCount: 1, openTaskCount: 6, readyTaskCount: 2, enabledPatrolCount: 0,
        panes: [existing, { ...b.panes[1]!, status: 'exited' }] } },
    }));
    await vi.waitFor(() => expectRequest('GET', API_ROUTES.workspace('A')), { interval: 5 });
    expect(useAppStore.getState()).toMatchObject({ workspaces: [a.workspace, updated] });
    expect(useAppStore.getState().workspaceSummaries.B).toEqual({
      runningPaneCount: 2, openTaskCount: 6, readyTaskCount: 2, enabledPatrolCount: 1,
      panes: [{ ...existing, name: lead.name, role: lead.role, adapterId: lead.adapterId }, live],
    });
    expect(useAppStore.getState().paneStatusSince['B-review']).toBeUndefined();
    const selected = snapshot('A', 2);
    details.resolve(Response.json(selected));
    await startup;
    await vi.waitFor(() => expectSnapshot(selected), { interval: 5 });
  });

  it('clears a workspace deleted during a disconnect when the reconnect list is empty', async () => {
    await select('A').deliver(snapshot('A'));
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ workspaces: [] }));
    const store = useAppStore.getState();
    store.setWsStatus('reconnecting');
    store.setWsStatus('connected');
    await vi.waitFor(() => expectTarget(null), { interval: 5 });
    expect(useAppStore.getState()).toMatchObject({ activeWorkspace: null, workspaces: [], panes: [], toasts: [] });
  });
});

describe('appStore WS sync, reconnect auto-refresh, jumpToPane & terminal font size', () => {
  beforeEach(() => {
    resetStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('auto-refreshes active workspace when WS transitions from reconnecting/disconnected to connected', async () => {
    const ws = makeWorkspace([makePane({ id: 'p-dev', name: 'Dev', role: 'dev' })]);
    const snapshot: WorkspaceSnapshotResponse = {
      workspace: ws,
      panes: [],
      tasks: [],
      handoffs: [],
      patrols: [],
      recentPatrolRuns: [],
      alerts: [],
    };
    const spy = vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockResolvedValue(snapshot);
    const list = vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({ workspaces: [ws] });

    // 1. Initial boot (disconnected -> connecting -> connected) does NOT redundantly refresh
    useAppStore.setState({ activeWorkspaceId: ws.id, activeWorkspace: ws, wsStatus: 'disconnected', _wsNeedsResync: false });
    useAppStore.getState().setWsStatus('connecting');
    useAppStore.getState().setWsStatus('connected');
    expect(spy).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();

    // 2. Reconnecting -> connected triggers refreshActiveWorkspace
    useAppStore.getState().setWsStatus('reconnecting');
    useAppStore.getState().setWsStatus('connected');
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1), { interval: 5 });
    expect(spy).toHaveBeenCalledWith(ws.id, expect.any(AbortSignal));

    // 3. Connected -> disconnected -> connecting -> connected triggers refreshActiveWorkspace
    useAppStore.getState().setWsStatus('disconnected');
    useAppStore.getState().setWsStatus('connecting');
    useAppStore.getState().setWsStatus('connected');
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2), { interval: 5 });

    // 4. Direct disconnected -> connected triggers refreshActiveWorkspace
    useAppStore.setState({ wsStatus: 'disconnected', _wsNeedsResync: false });
    useAppStore.getState().setWsStatus('connected');
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(3), { interval: 5 });

    expect(list).toHaveBeenCalledTimes(3);
  });

  it('handles patrol:updated (created/updated/deleted) and alert:updated WS events in place', () => {
    const p1 = makePatrol({ id: 'pat-1', name: 'Git Watch' });
    const p2 = makePatrol({ id: 'pat-2', name: 'Health Poll', enabled: false });
    const a1 = makeAlert({ id: 'al-1', acknowledged: false });

    useAppStore.setState({
      activeWorkspaceId: 'ws-1',
      patrols: [p1],
      alerts: [a1],
    });

    // patrol:updated created
    useAppStore.getState().handleWsEvent({
      type: 'patrol:updated',
      workspaceId: 'ws-1',
      patrolId: p2.id,
      action: 'created',
      patrol: p2,
      ts: '2026-01-01T00:01:00.000Z',
    });
    expect(useAppStore.getState().patrols.map((p) => p.id)).toEqual(['pat-1', 'pat-2']);

    // patrol:updated updated
    useAppStore.getState().handleWsEvent({
      type: 'patrol:updated',
      workspaceId: 'ws-1',
      patrolId: p2.id,
      action: 'updated',
      patrol: { ...p2, enabled: true, name: 'Health Poll v2' },
      ts: '2026-01-01T00:02:00.000Z',
    });
    expect(useAppStore.getState().patrols.find((p) => p.id === 'pat-2')).toMatchObject({
      enabled: true,
      name: 'Health Poll v2',
    });

    // patrol:updated deleted
    useAppStore.getState().handleWsEvent({
      type: 'patrol:updated',
      workspaceId: 'ws-1',
      patrolId: p1.id,
      action: 'deleted',
      ts: '2026-01-01T00:03:00.000Z',
    });
    expect(useAppStore.getState().patrols.map((p) => p.id)).toEqual(['pat-2']);

    // patrol:updated for another workspace is ignored
    useAppStore.getState().handleWsEvent({
      type: 'patrol:updated',
      workspaceId: 'ws-other',
      patrolId: p2.id,
      action: 'deleted',
      ts: '2026-01-01T00:04:00.000Z',
    });
    expect(useAppStore.getState().patrols.map((p) => p.id)).toEqual(['pat-2']);

    // alert:updated updates matching alert live
    useAppStore.getState().handleWsEvent({
      type: 'alert:updated',
      workspaceId: 'ws-1',
      alert: { ...a1, acknowledged: true, acknowledgedAt: '2026-01-01T00:05:00.000Z' },
      ts: '2026-01-01T00:05:00.000Z',
    });
    expect(useAppStore.getState().alerts[0]).toMatchObject({
      id: 'al-1',
      acknowledged: true,
    });
  });

  it('jumpToPane switches view, switches activePaneTab for multi-tab workspaces, and clears unrelated maximizedPaneId', () => {
    const devPane = makePane({ id: 'p-dev', name: 'Dev', role: 'dev', tab: 'Backend', order: 0 });
    const revPane = makePane({ id: 'p-rev', name: 'Review', role: 'review', tab: 'Frontend', order: 1 });
    const advPane = makePane({ id: 'p-adv', name: 'Advisor', role: 'advisor', order: 2 });
    const multiTabWs = makeWorkspace([devPane, revPane, advPane]);

    useAppStore.setState({
      activeView: 'board',
      activeWorkspaceId: multiTabWs.id,
      activeWorkspace: multiTabWs,
      activePaneTab: 'Backend',
      focusedPaneId: 'p-dev',
      maximizedPaneId: 'p-dev',
    });

    // Jumping to a pane in another tab clears unrelated maximizedPaneId and switches tab
    useAppStore.getState().jumpToPane('p-rev');
    expect(useAppStore.getState()).toMatchObject({
      activeView: 'panes',
      focusedPaneId: 'p-rev',
      activePaneTab: 'Frontend',
      maximizedPaneId: null,
    });

    // Jumping to a pane without explicit tab selects 'Default' when >1 tab groups exist
    useAppStore.getState().jumpToPane('p-adv');
    expect(useAppStore.getState()).toMatchObject({
      focusedPaneId: 'p-adv',
      activePaneTab: 'Default',
    });

    // Jumping to the already-maximized pane keeps it maximized
    useAppStore.setState({ maximizedPaneId: 'p-adv', activeView: 'settings' });
    useAppStore.getState().jumpToPane('p-adv');
    expect(useAppStore.getState()).toMatchObject({
      activeView: 'panes',
      focusedPaneId: 'p-adv',
      maximizedPaneId: 'p-adv',
    });

    // Single-tab workspace leaves activePaneTab null
    const singleTabWs = makeWorkspace([
      makePane({ id: 'p-1', name: 'Dev', role: 'dev', order: 0 }),
      makePane({ id: 'p-2', name: 'Review', role: 'review', order: 1 }),
    ]);
    useAppStore.setState({
      activeWorkspace: singleTabWs,
      activePaneTab: null,
      maximizedPaneId: 'p-1',
    });
    useAppStore.getState().jumpToPane('p-2');
    expect(useAppStore.getState()).toMatchObject({
      focusedPaneId: 'p-2',
      activePaneTab: null,
      activeWorkspaceTabId: 'pane:p-2',
      maximizedPaneId: null,
    });

    // Role-Native Focus Tab switching & 50/50 split compare state
    useAppStore.getState().selectWorkspaceTab('pane:p-1');
    expect(useAppStore.getState()).toMatchObject({
      activeView: 'panes',
      activeWorkspaceTabId: 'pane:p-1',
      focusedPaneId: 'p-1',
    });

    useAppStore.getState().setSplitComparePaneId('p-2');
    expect(useAppStore.getState().splitComparePaneId).toBe('p-2');
    useAppStore.getState().focusPane('p-2', false);
    useAppStore.getState().setSplitComparePaneId(null);
    expect(useAppStore.getState()).toMatchObject({
      activeWorkspaceTabId: 'pane:p-1', focusedPaneId: 'p-1', explicitPaneFocus: { paneId: 'p-1' },
    });
    useAppStore.getState().setSplitComparePaneId('p-2');

    // Selecting the companion pane's own tab clears redundant self-compare cleanly
    useAppStore.getState().selectWorkspaceTab('pane:p-2');
    expect(useAppStore.getState()).toMatchObject({
      activeWorkspaceTabId: 'pane:p-2',
      focusedPaneId: 'p-2',
      splitComparePaneId: null,
    });
  });

  it('clamps and resets terminalFontSize and forwards queueIfStopped/deliveryMode on send & handoff', async () => {
    useAppStore.getState().setTerminalFontSize(99);
    expect(useAppStore.getState().terminalFontSize).toBe(MAX_TERMINAL_FONT_SIZE);

    useAppStore.getState().setTerminalFontSize(4);
    expect(useAppStore.getState().terminalFontSize).toBe(MIN_TERMINAL_FONT_SIZE);

    useAppStore.getState().adjustTerminalFontSize(2);
    expect(useAppStore.getState().terminalFontSize).toBe(MIN_TERMINAL_FONT_SIZE + 2);

    useAppStore.getState().resetTerminalFontSize();
    expect(useAppStore.getState().terminalFontSize).toBe(DEFAULT_TERMINAL_FONT_SIZE);

    const fakeHandoff: HandoffEvent = {
      id: 'ho-1',
      workspaceId: 'ws-1',
      toPaneId: 'p-dev',
      toRole: 'dev',
      kind: 'human_note',
      message: 'queued msg',
      escalatedToAdvisor: false,
      deliveryStatus: 'queued',
      respectDraftShield: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const fakeTask: Task = {
      id: 't-1',
      workspaceId: 'ws-1',
      title: 'Test Task',
      description: '',
      status: 'active',
      priority: 'medium',
      source: 'manual',
      labels: [],
      archived: false,
      reviewRound: 0,
      maxReviewRounds: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const sendSpy = vi
      .spyOn(apiClient, 'sendPaneMessage')
      .mockResolvedValue({ handoff: fakeHandoff });
    const handoffSpy = vi
      .spyOn(apiClient, 'handoffTask')
      .mockResolvedValue({ handoff: fakeHandoff, task: fakeTask, escalated: false });

    useAppStore.setState({ activeWorkspaceId: 'ws-1', tasks: [fakeTask] });

    await useAppStore.getState().sendPaneMessage('p-dev', {
      text: 'queued msg',
      queueIfStopped: true,
      deliveryMode: 'queue_if_stopped',
    });
    expect(sendSpy).toHaveBeenCalledWith('ws-1', 'p-dev', {
      text: 'queued msg',
      queueIfStopped: true,
      deliveryMode: 'queue_if_stopped',
    });

    await useAppStore.getState().handoffTask('t-1', {
      toPaneId: 'p-dev',
      kind: 'assign',
      message: 'queued handoff',
      queueIfStopped: true,
      deliveryMode: 'queue_if_stopped',
    });
    expect(handoffSpy).toHaveBeenCalledWith('ws-1', 't-1', {
      toPaneId: 'p-dev',
      kind: 'assign',
      message: 'queued handoff',
      queueIfStopped: true,
      deliveryMode: 'queue_if_stopped',
    });
  });

  it('uses the displayed source for a transfer, keeps blocked tasks, and refreshes both workspace counts after success', async () => {
    const source = makeWorkspace([]);
    const target = { ...makeWorkspace([]), id: 'ws-2', name: 'Destination' };
    const original: Task = {
      id: 'task-source', workspaceId: source.id, title: 'A task to move', description: '',
      status: 'active', priority: 'medium', source: 'manual', labels: [], archived: false,
      reviewRound: 0, maxReviewRounds: 2, createdAt: source.createdAt, updatedAt: source.updatedAt,
    };
    const unrelated = { ...original, id: 'task-other' };
    const moved = { ...original, id: 'task-destination', workspaceId: target.id, status: 'inbox' as const };
    const conflict = new ApiClientError(409, 'TASK_TRANSFER_HAS_CODE_CHANGES', 'The worktree has changes.');
    const transfer = vi.spyOn(apiClient, 'transferTask').mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({ task: moved, deletedSourceTaskId: original.id });
    const summaries = {
      [source.id]: { runningPaneCount: 0, openTaskCount: 1, enabledPatrolCount: 0 },
      [target.id]: { runningPaneCount: 0, openTaskCount: 1, enabledPatrolCount: 0 },
    };
    const list = vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({ workspaces: [source, target], summaries });
    useAppStore.setState({
      locale: 'en', activeWorkspace: source, activeWorkspaceId: target.id, loadingSnapshot: true,
      workspaces: [source, target], tasks: [original, unrelated], selectedTaskId: original.id,
    });
    const payload = { targetWorkspaceId: target.id };

    await expect(useAppStore.getState().transferTask(original.id, payload)).rejects.toBe(conflict);
    expect(useAppStore.getState().tasks).toEqual([original, unrelated]);
    expect(list).not.toHaveBeenCalled();

    await useAppStore.getState().transferTask(original.id, payload);
    expect(transfer.mock.calls).toEqual([[source.id, original.id, payload], [source.id, original.id, payload]]);
    expect(useAppStore.getState()).toMatchObject({ tasks: [unrelated], selectedTaskId: null });
    await vi.waitFor(() => expect(useAppStore.getState().workspaceSummaries).toEqual(summaries), { interval: 5 });
    expect(useAppStore.getState().toasts).toContainEqual(expect.objectContaining({
      title: 'Task transferred to Destination', tone: 'success',
    }));
  });

  it('keeps workspace and configured pane order while adding runtime-only panes', () => {
    const ws1Dev = makePane({ id: 'p-1-dev', workspaceId: 'ws-1', name: 'Dev', role: 'dev', order: 0 });
    const ws1Rev = makePane({ id: 'p-1-rev', workspaceId: 'ws-1', name: 'Review', role: 'review', order: 1 });
    const ws2Dev = makePane({ id: 'p-2-dev', workspaceId: 'ws-2', name: 'API Dev', role: 'dev', order: 0 });
    const ws2Adv = makePane({ id: 'p-2-adv', workspaceId: 'ws-2', name: 'API Adv', role: 'advisor', order: 1 });

    const transient = makePane({ id: 'p-2-extra', workspaceId: 'ws-2', name: 'Extra' });
    const ws1: WorkspaceConfig = { ...makeWorkspace([ws1Rev, ws1Dev]), id: 'ws-1', name: 'alpha' };
    const ws2: WorkspaceConfig = { ...makeWorkspace([ws2Dev, ws2Adv]), id: 'ws-2', name: 'beta' };

    const makeRuntime = (
      pane: PaneConfig,
      status: PaneRuntimeState['status'],
    ): PaneRuntimeState => ({
      paneId: pane.id,
      workspaceId: pane.workspaceId,
      name: pane.name,
      role: pane.role,
      adapterId: pane.adapterId,
      status,
      statusSource: 'hook',
      cwd: '/tmp/repo',
      cols: 120,
      rows: 36,
      restartCount: 0,
      stalled: false,
    });

    const groups = buildWorkspaceAgentGroups({
      workspaces: [ws2, ws1],
      displayedWorkspaceId: 'ws-1',
      activePanes: [makeRuntime(ws1Rev, 'working')],
      workspaceSummaries: {
        'ws-1': {
          runningPaneCount: 1, openTaskCount: 0, enabledPatrolCount: 0,
          panes: [makeRuntime(ws1Dev, 'blocked')],
        },
        'ws-2': {
          runningPaneCount: 3, openTaskCount: 1, enabledPatrolCount: 0,
          panes: [makeRuntime(transient, 'blocked'), makeRuntime(ws2Adv, 'waiting_input'), makeRuntime(ws2Dev, 'idle')],
        },
      },
      paneStatusSince: { [ws1Rev.id]: 55 },
    });

    expect(groups.map(({ workspace, agents }) => [workspace.id, ...agents.map(({ paneId, status }) => `${paneId}:${status}`)])).toEqual([
      ['ws-2', 'p-2-dev:idle', 'p-2-adv:waiting_input', 'p-2-extra:blocked'],
      ['ws-1', 'p-1-dev:exited', 'p-1-rev:working'],
    ]);
    expect(groups[1]?.agents[1]?.statusSince).toBe(55);
  });

  it('picks the most urgent workspace status regardless of pane order', () => {
    const working = { status: 'working' } as const;
    const waiting = { status: 'waiting_input' } as const;
    const blocked = { status: 'blocked' } as const;
    const idle = { status: 'idle' } as const;
    expect(getWorkspaceAggregateStatus([working, blocked, waiting])).toBe('blocked');
    expect(getWorkspaceAggregateStatus([waiting, idle, working])).toBe('waiting_input');
    expect(getWorkspaceAggregateStatus([idle, working])).toBe('working');
    expect(getWorkspaceAggregateStatus([idle, { status: 'done' }, { status: 'exited' }])).toBeNull();
    expect(getWorkspaceAggregateStatus([])).toBeNull();
  });

  it('defaults to expanding the selected workspace and honors both override values', () => {
    expect(isWorkspaceExpanded('ws-1', 'ws-1', {})).toBe(true);
    expect(isWorkspaceExpanded('ws-2', 'ws-1', {})).toBe(false);
    expect(isWorkspaceExpanded('ws-1', 'ws-1', { 'ws-1': false })).toBe(false);
    expect(isWorkspaceExpanded('ws-2', 'ws-1', { 'ws-2': true })).toBe(true);
  });

  it('syncs pty:status to the background workspace and jumps to its target pane', async () => {
    const ws1Dev = makePane({ id: 'p-1-dev', name: 'Dev' });
    const ws2Dev = makePane({ id: 'p-2-dev', workspaceId: 'ws-2', name: 'Dev' });
    const ws2Adv = makePane({ id: 'p-2-adv', workspaceId: 'ws-2', name: 'Advisor', role: 'advisor', order: 1 });
    const ws1 = makeWorkspace([ws1Dev]);
    const ws2 = { ...makeWorkspace([ws2Dev, ws2Adv]), id: 'ws-2' };
    const makeRuntime = (pane: PaneConfig, status: PaneRuntimeState['status']): PaneRuntimeState => ({
      paneId: pane.id,
      workspaceId: pane.workspaceId,
      name: pane.name,
      role: pane.role,
      adapterId: pane.adapterId,
      status,
      statusSource: 'hook',
      cwd: '/tmp/repo',
      cols: 120,
      rows: 36,
      restartCount: 0,
      stalled: false,
    });

    useAppStore.setState({
      activeWorkspaceId: 'ws-1',
      activeWorkspace: ws1,
      workspaces: [ws1, ws2],
      panes: [makeRuntime(ws1Dev, 'idle')],
      workspaceSummaries: {
        'ws-2': { runningPaneCount: 0, openTaskCount: 0, enabledPatrolCount: 0, panes: [] },
      },
    });

    useAppStore.getState().handleWsEvent({
      type: 'pty:status',
      workspaceId: 'ws-2',
      paneId: 'p-2-dev',
      state: makeRuntime(ws2Dev, 'working'),
      ts: '2026-01-01T00:00:00.000Z',
    });

    expect(useAppStore.getState().panes.map((p) => p.paneId)).toEqual(['p-1-dev']);
    expect(useAppStore.getState().workspaceSummaries['ws-2']?.runningPaneCount).toBe(1);
    expect(useAppStore.getState().workspaceSummaries['ws-2']?.panes?.[0]?.status).toBe('working');

    // jumpToWorkspacePane switches workspace and focuses target pane
    const ws2Snap: WorkspaceSnapshotResponse = {
      workspace: ws2,
      panes: [makeRuntime(ws2Dev, 'working'), makeRuntime(ws2Adv, 'idle')],
      tasks: [],
      handoffs: [],
      patrols: [],
      recentPatrolRuns: [],
      alerts: [],
    };
    vi.spyOn(apiClient, 'getWorkspaceSnapshot').mockResolvedValue(ws2Snap);

    await useAppStore.getState().jumpToWorkspacePane('ws-2', 'p-2-adv');
    expect(useAppStore.getState()).toMatchObject({
      activeWorkspaceId: 'ws-2',
      activeView: 'panes',
      focusedPaneId: 'p-2-adv',
      activeWorkspaceTabId: 'pane:p-2-adv',
    });
  });

  it('resolves task target panes with explicit assignedPaneId precedence and status-aware fallback', () => {
    const devPane = makePane({ id: 'p-dev', name: 'Dev', role: 'dev', order: 0 });
    const revPane = makePane({ id: 'p-rev', name: 'Review', role: 'review', order: 1 });
    const advPane = makePane({ id: 'p-adv', name: 'Advisor', role: 'advisor', order: 2 });
    const panes = [devPane, revPane, advPane];

    expect(resolveTaskTargetPane({ status: 'inbox', assignedPaneId: 'p-rev' }, panes)?.id).toBe(
      'p-rev',
    );
    expect(resolveTaskTargetPane({ status: 'active' }, panes)?.id).toBe('p-dev');
    expect(resolveTaskTargetPane({ status: 'review' }, panes)?.id).toBe('p-rev');
    expect(resolveTaskTargetPane({ status: 'ready' }, panes)?.id).toBe('p-adv');
    expect(resolveTaskTargetPane({ status: 'inbox' }, [])).toBeNull();
  });

  it('supports Stage 3 stage duration formatting, smart tab suggestion, Ctrl+Shift+D shortcut, and changesDrawerOpen toggle', () => {
    expect(formatStageDelta(400)).toBeNull();
    expect(formatStageDelta(12_000)).toBe('+12s');
    expect(formatStageDelta(180_000)).toBe('+3m');
    expect(formatStageDelta(5_400_000)).toBe('+1.5h');
    expect(formatStageDelta(172_800_000)).toBe('+2d');

    const ungrouped = [
      makePane({ id: 'p-1', name: 'Dev', role: 'dev', order: 0 }),
      makePane({ id: 'p-2', name: 'Review', role: 'review', order: 1 }),
    ];
    expect(suggestSmartTabForRole('review', ungrouped)).toBe('');

    const grouped = [
      makePane({ id: 'p-1', name: 'Dev', role: 'dev', tab: 'Main', order: 0 }),
      makePane({ id: 'p-2', name: 'Review', role: 'review', tab: 'Review', order: 1 }),
    ];
    expect(suggestSmartTabForRole('review', grouped)).toBe('Review');
    expect(suggestSmartTabForRole('advisor', grouped)).toBe('Main');
    expect(suggestSmartTabForRole('custom', grouped)).toBe('');

    expect(
      resolveGlobalAppShortcut({
        key: 'D',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: true,
      }),
    ).toBe('toggle-changes');

    useAppStore.setState({ activeWorkspaceId: 'ws-1', changesDrawerOpen: false });
    useAppStore.getState().toggleChangesDrawer();
    expect(useAppStore.getState().changesDrawerOpen).toBe(true);
    useAppStore.getState().setChangesDrawerOpen(false);
    expect(useAppStore.getState().changesDrawerOpen).toBe(false);
  });

  it('classifies only default local HTTP 24042 daemon as local and preserves non-default loopback tunnel ports as remote', async () => {
    expect(isDefaultLocalDaemonUrl('http://127.0.0.1:24042')).toBe(true);
    expect(isDefaultLocalDaemonUrl('http://127.0.0.1:24042/')).toBe(true);
    expect(isDefaultLocalDaemonUrl('http://localhost:24042')).toBe(true);
    expect(isDefaultLocalDaemonUrl('http://LOCALHOST:24042/')).toBe(true);

    for (const remoteUrl of [
      'http://127.0.0.1:24043',
      'http://localhost:24043',
      'https://127.0.0.1:24042',
      'https://localhost:24042',
      'http://127.0.0.1',
      'http://127.0.0.1:24042/proxy',
      'http://127.0.0.1:24042?token=1',
      'http://[::1]:24042',
      'http://10.0.0.5:24042',
    ]) {
      expect(isDefaultLocalDaemonUrl(remoteUrl), remoteUrl).toBe(false);
    }

    expect(resolveDesktopDaemonTarget('http://127.0.0.1:24043/', 'tun-tok')).toEqual({
      mode: 'remote',
      url: 'http://127.0.0.1:24043',
      authToken: 'tun-tok',
    });
    expect(resolveDesktopDaemonTarget('http://localhost:24043')).toEqual({
      mode: 'remote',
      url: 'http://localhost:24043',
      authToken: undefined,
    });
    expect(resolveDesktopDaemonTarget('http://127.0.0.1:24042')).toEqual({
      mode: 'local',
      url: 'http://127.0.0.1:24042',
      host: '127.0.0.1',
      port: 24042,
      authToken: undefined,
    });

    const bridgeSetTarget = vi.fn().mockResolvedValue({ ok: true });
    const storage = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storage.set(key, value);
        },
        removeItem: (key: string) => {
          storage.delete(key);
        },
      },
      twentyFourHours: {
        platform: 'linux',
        setDaemonTarget: bridgeSetTarget,
      },
    });
    vi.spyOn(apiClient, 'setConfig').mockImplementation(() => {});
    const probe = vi.spyOn(DaemonApiClient.prototype, 'listWorkspaces').mockResolvedValue({ workspaces: [], summaries: {} });
    vi.spyOn(wsClient, 'disconnect').mockImplementation(() => {});
    vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
    useAppStore.setState({
      fetchHealth: vi.fn().mockResolvedValue(undefined),
      fetchAdapters: vi.fn().mockResolvedValue(undefined),
      fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
      toasts: [],
    });

    try {
      // Switching to custom loopback forwarded ports persists as remote with full URL
      await useAppStore.getState().setDaemonTarget('http://127.0.0.1:24043', 'ssh-secret');
      expect(bridgeSetTarget).toHaveBeenLastCalledWith({
        mode: 'remote',
        url: 'http://127.0.0.1:24043',
        authToken: 'ssh-secret',
      });
      expect(useAppStore.getState().daemonUrl).toBe('http://127.0.0.1:24043');
      expect(storage.get('24hours:daemonUrl')).toBe('http://127.0.0.1:24043');

      await useAppStore.getState().setDaemonTarget('http://localhost:24043/', '');
      expect(bridgeSetTarget).toHaveBeenLastCalledWith({
        mode: 'remote',
        url: 'http://localhost:24043',
        authToken: undefined,
      });

      // Switching back to default local daemon restores mode: 'local'
      probe.mockRejectedValueOnce(new TypeError('Connection refused'));
      await useAppStore.getState().setDaemonTarget('http://127.0.0.1:24042', '');
      expect(bridgeSetTarget).toHaveBeenLastCalledWith({
        mode: 'local',
        url: 'http://127.0.0.1:24042',
        host: '127.0.0.1',
        port: 24042,
        authToken: undefined,
      });
      bridgeSetTarget.mockClear();
      await useAppStore.getState().setDaemonTarget('http://127.0.0.1:24042', '');
      expect(bridgeSetTarget).not.toHaveBeenCalled();

      // Silent desktop-sync update (persistToDesktop: false) must NOT call back into Electron IPC
      bridgeSetTarget.mockClear();
      useAppStore.setState({ toasts: [] });
      await useAppStore
        .getState()
        .setDaemonTarget('http://127.0.0.1:24043', 'from-main', {
          persistToDesktop: false,
          silent: true,
        });
      expect(bridgeSetTarget).not.toHaveBeenCalled();
      expect(useAppStore.getState().daemonUrl).toBe('http://127.0.0.1:24043');
      expect(useAppStore.getState().authToken).toBe('from-main');
      expect(useAppStore.getState().toasts).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      useAppStore.setState(useAppStore.getInitialState(), true);
    }
  });
});
