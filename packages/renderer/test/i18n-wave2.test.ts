import { createElement } from 'react';
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HandoffDeliveryStatus,
  HandoffKind,
  PaneConfig,
  PaneRole,
  PaneRuntimeState,
  PaneStatus,
  PatrolConfig,
  PatrolKind,
  PatrolRun,
  Task,
  TaskPriority,
  TaskStatus,
  WorkspaceConfig,
} from '@24hours/shared';

// In Zustand v5, React.useSyncExternalStore's SSR snapshot reads api.getInitialState().
// Redirect getInitialState() to api.getState() in this SSR test suite so useAppStore.setState()
// updates are reflected cleanly in renderToStaticMarkup without modifying production store code.
vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>();
  const { createStore } = await import('zustand/vanilla');
  const wrapCreate = (createState?: unknown): unknown => {
    if (!createState) return wrapCreate;
    const api = createStore(createState as never);
    const ssrApi = { ...api, getInitialState: () => api.getState() };
    const useBoundStore = (selector?: (s: unknown) => unknown) =>
      actual.useStore(ssrApi as never, selector as never);
    return Object.assign(useBoundStore, api);
  };
  return {
    ...actual,
    create: wrapCreate,
  };
});

// Keep xterm packages safe to import under Node SSR without DOM globals.
vi.mock('@xterm/xterm', () => ({ Terminal: class {} }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {} }));
vi.mock('@xterm/addon-search', () => ({ SearchAddon: class {} }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class {} }));

import { EN_MESSAGES, ZH_CN_MESSAGES, type TranslationKey } from '../src/i18n';
import { DELIVERY_EN } from '../src/i18n/delivery.en';
import { DELIVERY_ZH_CN } from '../src/i18n/delivery.zh-CN';
import { BOARD_EN } from '../src/i18n/board.en';
import { BOARD_ZH_CN } from '../src/i18n/board.zh-CN';
import { COMMON_EN } from '../src/i18n/common.en';
import { TEAM_DRAFT_EN } from '../src/i18n/teamDraft.en';
import { TEAM_DRAFT_ZH_CN } from '../src/i18n/teamDraft.zh-CN';
import { COMMON_ZH_CN } from '../src/i18n/common.zh-CN';
import { PANES_EN } from '../src/i18n/panes.en';
import { PANES_ZH_CN } from '../src/i18n/panes.zh-CN';
import { PATROLS_EN } from '../src/i18n/patrols.en';
import { PATROLS_ZH_CN } from '../src/i18n/patrols.zh-CN';
import { SETTINGS_EN } from '../src/i18n/settings.en';
import { SETTINGS_ZH_CN } from '../src/i18n/settings.zh-CN';
import { SHELL_EN } from '../src/i18n/shell.en';
import { SHELL_ZH_CN } from '../src/i18n/shell.zh-CN';
import { BoardView } from '../src/components/board/BoardView';
import { MergeGateCard, localizeMergeWarning } from '../src/components/board/MergeGateCard';
import {
  resolveReviewSubmitRouting,
  TaskDetailDrawer,
} from '../src/components/board/TaskDetailDrawer';
import { CopyButton } from '../src/components/common/CopyButton';
import { TopBar } from '../src/components/layout/TopBar';
import { PanesView } from '../src/components/panes/PanesView';
import { PatrolModal } from '../src/components/patrols/PatrolModal';
import { PatrolsView } from '../src/components/patrols/PatrolsView';
import { useAppStore } from '../src/store/appStore';
import {
  formatRelativeTime,
  getHandoffDeliveryLabel,
  getHandoffKindLabel,
  getPaneStatusLabel,
  getPatrolKindLabel,
  getPatrolOutcomeMeta,
  getPriorityLabel,
  getRoleLabel,
  getTaskStatusLabel,
} from '../src/utils/format';

function extractPlaceholders(template: string): string[] {
  const matches = template.match(/\{([a-zA-Z0-9_]+)\}/g) ?? [];
  return [...new Set(matches)].sort();
}

function makeWorkspace(overrides?: Partial<WorkspaceConfig>): WorkspaceConfig {
  return {
    id: 'ws-wave2',
    name: 'Wave2 Demo',
    repoPath: '/tmp/wave2-demo',
    defaultBranch: 'main',
    worktreeEnabled: true,
    worktreeBaseDir: '.24hours/worktrees',
    maxReviewRounds: 2,
    reviewMode: 'single',
    mergeAuthority: 'human',
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    panes: [
      {
        id: 'p-dev',
        workspaceId: 'ws-wave2',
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
        workspaceId: 'ws-wave2',
        name: 'Review A',
        role: 'review',
        adapterId: 'codex',
        permissionScope: 'read-only',
        autoRestart: true,
        persistent: true,
        order: 1,
      },
      {
        id: 'p-adv',
        workspaceId: 'ws-wave2',
        name: 'Advisor',
        role: 'advisor',
        adapterId: 'codex',
        permissionScope: 'read-only',
        autoRestart: true,
        persistent: true,
        order: 2,
      },
    ],
    patrols: [],
    autoStartPanes: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makePaneRuntime(
  overrides: Partial<PaneRuntimeState> & { paneId: string },
): PaneRuntimeState {
  return {
    workspaceId: 'ws-wave2',
    name: 'Dev',
    role: 'dev',
    adapterId: 'claude',
    status: 'working',
    statusSource: 'pty_activity',
    cwd: '/tmp/wave2-demo',
    cols: 120,
    rows: 36,
    restartCount: 0,
    stalled: false,
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    workspaceId: 'ws-wave2',
    seq: 1,
    title: 'Sample task',
    description: 'Task details',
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

function makePatrol(overrides: Partial<PatrolConfig> & { id: string }): PatrolConfig {
  return {
    workspaceId: 'ws-wave2',
    name: 'Health Probe',
    enabled: true,
    kind: 'command',
    intervalSeconds: 300,
    dedupWindowSeconds: 1800,
    command: 'echo ok',
    targetPaneId: 'p-adv',
    createTaskOnTrigger: true,
    wakePaneOnTrigger: true,
    lastOutcome: 'quiet',
    lastRunAt: new Date(Date.now() - 120_000).toISOString(),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makePatrolRun(overrides: Partial<PatrolRun> & { id: string }): PatrolRun {
  return {
    patrolId: 'pat-1',
    workspaceId: 'ws-wave2',
    outcome: 'quiet',
    durationMs: 42,
    outputHash: 'aabbccdd11223344556677889900aabb',
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    finishedAt: new Date(Date.now() - 59_000).toISOString(),
    ...overrides,
  };
}

describe('Wave 2 i18n full-app dictionary integrity', () => {
  it('enforces zero key collisions across all domain modules and 100% EN/zh-CN key + placeholder parity', () => {
    const domainModules: Array<{
      name: string;
      en: Record<string, string>;
      zh: Record<string, string>;
    }> = [
      { name: 'shell', en: SHELL_EN, zh: SHELL_ZH_CN },
      { name: 'settings', en: SETTINGS_EN, zh: SETTINGS_ZH_CN },
      { name: 'panes', en: PANES_EN, zh: PANES_ZH_CN },
      { name: 'board', en: BOARD_EN, zh: BOARD_ZH_CN },
      { name: 'delivery', en: DELIVERY_EN, zh: DELIVERY_ZH_CN },
      { name: 'patrols', en: PATROLS_EN, zh: PATROLS_ZH_CN },
      { name: 'common', en: COMMON_EN, zh: COMMON_ZH_CN },
      { name: 'teamDraft', en: TEAM_DRAFT_EN, zh: TEAM_DRAFT_ZH_CN },
    ];

    const seenKeys = new Map<string, string>();
    let totalModuleKeyCount = 0;

    for (const mod of domainModules) {
      const modEnKeys = Object.keys(mod.en).sort();
      const modZhKeys = Object.keys(mod.zh).sort();

      expect(modEnKeys.length, `Module "${mod.name}" EN dictionary must be non-empty`).toBeGreaterThan(
        0,
      );
      expect(modZhKeys, `Module "${mod.name}" ZH-CN keys must match EN keys`).toEqual(modEnKeys);

      for (const key of modEnKeys) {
        const prevOwner = seenKeys.get(key);
        expect(
          prevOwner,
          `Duplicate i18n key "${key}" found in both "${prevOwner}" and "${mod.name}"`,
        ).toBeUndefined();
        seenKeys.set(key, mod.name);
      }
      totalModuleKeyCount += modEnKeys.length;
    }

    const mergedEnKeys = Object.keys(EN_MESSAGES).sort() as TranslationKey[];
    const mergedZhKeys = Object.keys(ZH_CN_MESSAGES).sort() as TranslationKey[];

    expect(mergedEnKeys.length).toBe(totalModuleKeyCount);
    expect(mergedZhKeys).toEqual(mergedEnKeys);

    for (const key of mergedEnKeys) {
      const enVal = EN_MESSAGES[key];
      const zhVal = ZH_CN_MESSAGES[key];

      expect(enVal.trim().length, `EN key "${key}" must be non-empty`).toBeGreaterThan(0);
      expect(zhVal.trim().length, `ZH-CN key "${key}" must be non-empty`).toBeGreaterThan(0);
      expect(
        extractPlaceholders(zhVal),
        `Interpolation tokens for key "${key}" must match between EN and ZH-CN`,
      ).toEqual(extractPlaceholders(enVal));
    }
  });
});

describe('Wave 2 localized format.ts helpers, routing hints & CopyButton', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('localizes formatRelativeTime in both en and zh-CN across all time buckets', () => {
    const now = Date.parse('2026-06-01T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);

    expect(formatRelativeTime(undefined, 'en')).toBe('—');
    expect(formatRelativeTime(undefined, 'zh-CN')).toBe('—');

    const iso2s = new Date(now - 2_000).toISOString();
    expect(formatRelativeTime(iso2s, 'en')).toBe('just now');
    expect(formatRelativeTime(iso2s, 'zh-CN')).toBe('刚刚');

    const iso30s = new Date(now - 30_000).toISOString();
    expect(formatRelativeTime(iso30s, 'en')).toBe('30s ago');
    expect(formatRelativeTime(iso30s, 'zh-CN')).toBe('30秒前');

    const iso12m = new Date(now - 12 * 60_000).toISOString();
    expect(formatRelativeTime(iso12m, 'en')).toBe('12m ago');
    expect(formatRelativeTime(iso12m, 'zh-CN')).toBe('12分钟前');

    const iso5h = new Date(now - 5 * 3_600_000).toISOString();
    expect(formatRelativeTime(iso5h, 'en')).toBe('5h ago');
    expect(formatRelativeTime(iso5h, 'zh-CN')).toBe('5小时前');

    const iso3d = new Date(now - 3 * 86_400_000).toISOString();
    expect(formatRelativeTime(iso3d, 'en')).toBe('3d ago');
    expect(formatRelativeTime(iso3d, 'zh-CN')).toBe('3天前');
  });

  it('localizes all enum label helpers cleanly in en and zh-CN', () => {
    const roles: Array<[PaneRole, string, string]> = [
      ['dev', 'Dev', 'Dev'],
      ['review', 'Review', 'Review'],
      ['advisor', 'Advisor', 'Advisor'],
      ['custom', 'Custom', '自定义'],
    ];
    for (const [role, en, zh] of roles) {
      expect(getRoleLabel(role, 'en')).toBe(en);
      expect(getRoleLabel(role, 'zh-CN')).toBe(zh);
    }

    const paneStatuses: Array<[PaneStatus, string, string]> = [
      ['working', 'Working', '工作中'],
      ['idle', 'Idle', '空闲'],
      ['waiting_input', 'Waiting Input', '等待输入'],
      ['blocked', 'Blocked', '已阻塞'],
      ['done', 'Done', '已完成'],
      ['exited', 'Exited', '已退出'],
    ];
    for (const [status, en, zh] of paneStatuses) {
      expect(getPaneStatusLabel(status, 'en')).toBe(en);
      expect(getPaneStatusLabel(status, 'zh-CN')).toBe(zh);
    }

    const taskStatuses: Array<[TaskStatus, string, string]> = [
      ['inbox', 'Inbox', '待分配'],
      ['active', 'In Progress', '进行中'],
      ['review', 'Review', '评审中'],
      ['ready', 'Ready to Merge', '待合并'],
      ['done', 'Done', '已完成'],
    ];
    for (const [status, en, zh] of taskStatuses) {
      expect(getTaskStatusLabel(status, 'en')).toBe(en);
      expect(getTaskStatusLabel(status, 'zh-CN')).toBe(zh);
    }

    const priorities: Array<[TaskPriority, string, string]> = [
      ['urgent', 'Urgent', '紧急'],
      ['high', 'High', '高'],
      ['medium', 'Medium', '中'],
      ['low', 'Low', '低'],
    ];
    for (const [priority, en, zh] of priorities) {
      expect(getPriorityLabel(priority, 'en')).toBe(en);
      expect(getPriorityLabel(priority, 'zh-CN')).toBe(zh);
    }

    const handoffKinds: Array<[HandoffKind, string, string]> = [
      ['assign', 'Assign', '指派'],
      ['review_request', 'Review Req', '请求评审'],
      ['review_feedback', 'Feedback', '修改意见'],
      ['review_approved', 'Approved', '评审通过'],
      ['advisor_report', 'Advisor Report', '顾问汇报'],
      ['advisor_escalation', 'Escalation', '升级顾问'],
      ['advisor_guidance', 'Advisor Note', '顾问意见'],
      ['human_note', 'Human Note', '人工备注'],
      ['patrol_wake', 'Patrol Wake', '巡检唤醒'],
    ];
    for (const [kind, en, zh] of handoffKinds) {
      expect(getHandoffKindLabel(kind, 'en')).toBe(en);
      expect(getHandoffKindLabel(kind, 'zh-CN')).toBe(zh);
    }

    const deliveries: Array<[HandoffDeliveryStatus, string, string]> = [
      ['queued', 'Queued', '排队中'],
      ['waiting_draft_shield', 'Draft Shield', '输入防打断'],
      ['waiting_idle', 'Waiting Idle', '等待空闲'],
      ['delivered', 'Delivered', '已投递'],
      ['failed', 'Failed', '投递失败'],
      ['cancelled', 'Cancelled', '已取消'],
    ];
    for (const [status, en, zh] of deliveries) {
      expect(getHandoffDeliveryLabel(status, 'en')).toBe(en);
      expect(getHandoffDeliveryLabel(status, 'zh-CN')).toBe(zh);
    }

    const patrolKinds: Array<[PatrolKind, string, string]> = [
      ['command', 'Command Check', '命令检查'],
      ['http_poll', 'Endpoint Check', '接口检查'],
      ['git_status', 'Git Status Monitor', 'Git 状态监控'],
      ['issue_poll', 'Issue Check', 'Issue 检查'],
    ];
    for (const [kind, en, zh] of patrolKinds) {
      expect(getPatrolKindLabel(kind, 'en')).toBe(en);
      expect(getPatrolKindLabel(kind, 'zh-CN')).toBe(zh);
    }

    expect(getPatrolOutcomeMeta('quiet', 'en').label).toBe('quiet · no AI used');
    expect(getPatrolOutcomeMeta('quiet', 'zh-CN').label).toBe('静默 · 未消耗额度');
    expect(getPatrolOutcomeMeta('triggered', 'en').label).toBe('triggered');
    expect(getPatrolOutcomeMeta('triggered', 'zh-CN').label).toBe('已触发');
    expect(getPatrolOutcomeMeta('error', 'en').label).toBe('error');
    expect(getPatrolOutcomeMeta('error', 'zh-CN').label).toBe('异常');
    expect(getPatrolOutcomeMeta('skipped', 'en').label).toBe('skipped');
    expect(getPatrolOutcomeMeta('skipped', 'zh-CN').label).toBe('已跳过');
    expect(getPatrolOutcomeMeta(undefined, 'en').label).toBe('never run');
    expect(getPatrolOutcomeMeta(undefined, 'zh-CN').label).toBe('尚未运行');
  });

  it('localizes resolveReviewSubmitRouting hints in en and zh-CN', () => {
    const panes: PaneConfig[] = [
      {
        id: 'p-dev',
        workspaceId: 'ws-wave2',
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
        workspaceId: 'ws-wave2',
        name: 'Review A',
        role: 'review',
        adapterId: 'codex',
        permissionScope: 'read-only',
        autoRestart: true,
        persistent: true,
        order: 1,
      },
      {
        id: 'p-rev-2',
        workspaceId: 'ws-wave2',
        name: 'Review B',
        role: 'review',
        adapterId: 'omp',
        permissionScope: 'read-only',
        autoRestart: true,
        persistent: true,
        order: 2,
      },
      {
        id: 'p-adv',
        workspaceId: 'ws-wave2',
        name: 'Advisor',
        role: 'advisor',
        adapterId: 'codex',
        permissionScope: 'read-only',
        autoRestart: true,
        persistent: true,
        order: 3,
      },
    ];

    const singleEn = resolveReviewSubmitRouting({
      workspace: { reviewMode: 'single', maxReviewRounds: 2, panes },
      task: { reviewRound: 0, maxReviewRounds: 2, assignedPaneId: 'p-dev' },
      reviewerPaneId: 'p-rev-1',
      decision: 'changes_requested',
      locale: 'en',
    });
    const singleZh = resolveReviewSubmitRouting({
      workspace: { reviewMode: 'single', maxReviewRounds: 2, panes },
      task: { reviewRound: 0, maxReviewRounds: 2, assignedPaneId: 'p-dev' },
      reviewerPaneId: 'p-rev-1',
      decision: 'changes_requested',
      locale: 'zh-CN',
    });
    expect(singleEn.hintText).toContain('Will deliver feedback to Dev pane');
    expect(singleZh.hintText).toBe('会将修改意见自动发送至 Dev 窗格。');

    const synthZh = resolveReviewSubmitRouting({
      workspace: { reviewMode: 'advisor_synthesizes', maxReviewRounds: 2, panes },
      task: { reviewRound: 0, maxReviewRounds: 2, assignedPaneId: 'p-dev' },
      reviewerPaneId: 'p-rev-1',
      decision: 'changes_requested',
      locale: 'zh-CN',
    });
    expect(synthZh.routesToAdvisorSynthesis).toBe(true);
    expect(synthZh.hintText).toBe('会将评审意见汇总至 Advisor 进行综合裁决。');

    const capZh = resolveReviewSubmitRouting({
      workspace: { reviewMode: 'single', maxReviewRounds: 2, panes },
      task: { reviewRound: 1, maxReviewRounds: 2, assignedPaneId: 'p-dev' },
      reviewerPaneId: 'p-rev-1',
      decision: 'changes_requested',
      locale: 'zh-CN',
    });
    expect(capZh.willHitReviewCap).toBe(true);
    expect(capZh.hintText).toBe('已达评审轮次上限（R2/2）— 将自动升级至 Advisor。');
  });

  it('localizes CopyButton default label in en and zh-CN while honoring custom label override', () => {
    useAppStore.setState({ locale: 'en' });
    const enHtml = renderToStaticMarkup(createElement(CopyButton, { text: 'hello' }));
    expect(enHtml).toContain('>Copy<');

    useAppStore.setState({ locale: 'zh-CN' });
    const zhHtml = renderToStaticMarkup(createElement(CopyButton, { text: 'hello' }));
    expect(zhHtml).toContain('>复制<');
    expect(zhHtml).not.toContain('>Copy<');

    const customHtml = renderToStaticMarkup(
      createElement(CopyButton, { text: 'abc1234', label: '复制哈希' }),
    );
    expect(customHtml).toContain('>复制哈希<');
  });
});

describe('Wave 2 zh-CN SSR rendering checks (PanesView, BoardView, PatrolsView, MergeGateCard)', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'window', {
      value: {},
      configurable: true,
      writable: true,
    });
    const ws = makeWorkspace();
    useAppStore.setState({
      locale: 'zh-CN',
      theme: 'dark',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      paneLayout: 'autopilot',
      focusedPaneId: 'p-dev',
      maximizedPaneId: null,
      activePaneTab: null,
      terminalFontSize: 13,
      panes: [
        makePaneRuntime({ paneId: 'p-dev', name: 'Dev', role: 'dev', status: 'working' }),
        makePaneRuntime({ paneId: 'p-rev', name: 'Review A', role: 'review', status: 'idle' }),
        makePaneRuntime({
          paneId: 'p-adv',
          name: 'Advisor',
          role: 'advisor',
          status: 'exited',
          exitCode: 0,
        }),
      ],
      tasks: [
        makeTask({ id: 't-inbox', seq: 1, title: '整理巡检文档', status: 'inbox', priority: 'high' }),
        makeTask({
          id: 't-active',
          seq: 2,
          title: '修复日志去重',
          status: 'active',
          priority: 'urgent',
          assignedPaneId: 'p-dev',
          branchName: '24h/fix-dedup',
        }),
        makeTask({
          id: 't-ready',
          seq: 3,
          title: '完成 Wave 2 本地化',
          status: 'ready',
          priority: 'medium',
          branchName: '24h/wave2-i18n',
        }),
      ],
      patrols: [
        makePatrol({
          id: 'pat-1',
          name: '生产健康检查',
          kind: 'command',
          intervalSeconds: 300,
          dedupWindowSeconds: 1800,
          lastOutcome: 'quiet',
        }),
        makePatrol({
          id: 'pat-2',
          name: '仓库变更监控',
          kind: 'git_status',
          command: undefined,
          intervalSeconds: 600,
          dedupWindowSeconds: 3600,
          lastOutcome: 'triggered',
        }),
      ],
      recentPatrolRuns: [
        makePatrolRun({
          id: 'run-2',
          patrolId: 'pat-1',
          outcome: 'quiet',
          outputHash: '11223344aabbccdd556677889900eeff',
          startedAt: '2026-06-01T11:55:00.000Z',
          finishedAt: '2026-06-01T11:55:01.000Z',
        }),
        makePatrolRun({
          id: 'run-1',
          patrolId: 'pat-1',
          outcome: 'triggered',
          outputHash: '11223344aabbccdd556677889900eeff',
          outputSnippet: 'alert: latency spike',
          startedAt: '2026-06-01T11:50:00.000Z',
          finishedAt: '2026-06-01T11:50:01.000Z',
        }),
      ],
      handoffs: [],
      alerts: [],
      selectedTaskId: null,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it('renders localized terminal status and activity with the changes drawer available', async () => {
    const html = renderToStaticMarkup(createElement(PanesView, { isVisible: true }));

    expect(html).toContain('data-testid="panes-view"');
    expect(html).toContain('data-testid="quick-handoff-bar"');
    expect(html).toContain('data-testid="panes-status-bar"');
    expect(html).toContain('工作中');
    expect(html).toContain('2/3 运行中');
    expect(html).toContain('1 项待合并');
    expect(html).toContain('空闲');
    expect(html).toContain('终端已停止');
    // Activity button is hidden when there are 0 handoffs and the timeline is closed
    expect(html).not.toContain('data-testid="toggle-handoff-timeline"');
    expect(html).toContain('data-testid="pane-card-p-dev"');
    expect(html).not.toMatch(/data-testid="(?:expand-handoff-dock|quick-handoff-composer|nudge-advisor-button|pane-quicksend-[^"]+)"/);

    // When handoffs exist, the localized activity button appears
    useAppStore.setState({
      handoffs: [
        {
          id: 'ho-1',
          workspaceId: 'ws-zh',
          taskId: 't-ready',
          fromRole: 'dev',
          toPaneId: 'p-rev',
          toRole: 'review',
          kind: 'review_request',
          message: '请复核',
          escalatedToAdvisor: false,
          deliveryStatus: 'delivered',
          respectDraftShield: true,
          createdAt: '2026-06-01T11:55:00.000Z',
        },
      ],
    });
    const htmlWithHandoffs = renderToStaticMarkup(createElement(PanesView, { isVisible: true }));
    expect(htmlWithHandoffs).toContain('动态');
    expect(htmlWithHandoffs).toContain('data-testid="toggle-handoff-timeline"');

    // No secondary layout toolbar clutter and no leftover English chrome
    expect(html).not.toContain('>Autopilot<');
    expect(html).not.toContain('>3-Col<');
    expect(html).not.toContain('>2-Col<');
    expect(html).not.toContain('>Grid<');
    expect(html).not.toContain('>Start All<');
    expect(html).not.toContain('>Stop All<');
    expect(html).not.toContain('>Squad<');
    expect(html).not.toContain('>Pane stopped<');

    useAppStore.setState({ focusedPaneId: 'p-rev', changesDrawerOpen: true, companionDrawerTab: 'changes' });
    const changesHtml = renderToStaticMarkup(createElement(PanesView, { isVisible: true }));
    expect(changesHtml).toContain('data-testid="changes-companion-drawer"');
    expect(changesHtml).toContain('data-drawer-mode="changes"');
    expect(changesHtml).toContain('>差异</span>');
    expect(changesHtml).toContain('>提交</span>');
    expect(changesHtml).toContain('>本地合并</span>');
    expect(changesHtml).not.toContain('data-testid="changes-tab-files"');

    useAppStore.setState({ focusedPaneId: 'p-rev', changesDrawerOpen: true, companionDrawerTab: 'files' });
    const filesStream = await renderToReadableStream(createElement(PanesView, { isVisible: true }));
    await filesStream.allReady;
    const filesHtml = await new Response(filesStream).text();
    expect(filesHtml).toContain('data-drawer-mode="files"');
    expect(filesHtml).toContain('aria-label="工作区文件栏"');
    expect(filesHtml).toContain('data-testid="workspace-files-context"');
    expect(filesHtml).not.toContain('role="tablist"');

    // Bound task in pane header prioritizes `#seq title`, tucks branch name into tooltip, and hides raw worktree slug
    useAppStore.setState({
      activeWorkspace: makeWorkspace(),
      panes: [
        makePaneRuntime({
          paneId: 'p-dev',
          name: 'Dev',
          role: 'dev',
          status: 'working',
          activeTaskId: 't-bound-1',
          worktreePath: '/tmp/repo/.24hours/worktrees/task-bound-1-slug',
        }),
      ],
      tasks: [
        makeTask({
          id: 't-bound-1',
          seq: 46,
          title: '修复热键与分屏',
          status: 'active',
          branchName: '24h/fix-hotkeys-46',
        }),
      ],
      focusedPaneId: 'p-dev',
      changesDrawerOpen: false,
    });
    const boundHtml = renderToStaticMarkup(createElement(PanesView, { isVisible: true }));
    expect(boundHtml).toContain('data-testid="pane-active-task-p-dev"');
    expect(boundHtml).toContain('#46 修复热键与分屏');
    expect(boundHtml).toContain('24h/fix-hotkeys-46');
    expect(boundHtml).not.toContain('data-testid="pane-dir-p-dev"');

    // Empty panes state in zh-CN
    useAppStore.setState({
      activeWorkspace: makeWorkspace({ panes: [] }),
      panes: [],
      changesDrawerOpen: false,
    });
    const emptyHtml = renderToStaticMarkup(createElement(PanesView, { isVisible: true }));
    expect(emptyHtml).toContain('当前工作区暂无终端窗格');
    expect(emptyHtml).toContain('配置团队');
  });

  it('renders BoardView in zh-CN with Operator Control Plane toolbar, 4 columns, patrol findings, and non-overlapping card footers', () => {
    const existingTasks = useAppStore.getState().tasks;
    useAppStore.setState({
      tasks: [
        ...existingTasks,
        {
          id: 't-patrol',
          workspaceId: 'ws-1',
          seq: 4,
          title: '巡检发现：测试超时告警',
          description: 'Patrol detected flaky test',
          status: 'inbox',
          priority: 'high',
          source: 'patrol',
          labels: ['patrol'],
          archived: false,
          reviewRound: 0,
          maxReviewRounds: 2,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });

    const html = renderToStaticMarkup(createElement(BoardView, { newTaskModalOpen: false }));

    expect(html).toContain('data-testid="board-view"');
    expect(html).not.toContain('data-testid="board-quick-create-input"');
    expect(html).not.toContain('data-testid="board-quick-create-group"');
    expect(html).toContain('data-testid="board-filter-trigger"');
    expect(html).toContain('>筛选<');
    expect(html).toContain('data-testid="board-toolbar"');
    expect(html).not.toContain('flex-[1_1_28rem]');
    expect(html).toContain('@[40rem]:flex-nowrap');
    expect(html).not.toContain('data-testid="new-task-button"');
    expect(html).not.toContain('>详细<');
    expect(html).not.toContain('data-testid="board-squad-button"');
    expect(html).not.toContain('data-testid="board-role-jump-dev"');
    expect(html).toContain('data-testid="board-attention-chips"');
    expect(html).toContain('data-testid="board-attention-ready"');
    expect(html).toContain('1 项待合并');

    const topbar = renderToStaticMarkup(createElement(TopBar, {
      onQuickNewTask: () => {},
      onOpenCommandPalette: () => {},
      onOpenMobileNav: () => {},
    }));
    expect(topbar).toContain('data-testid="topbar-new-task"');
    expect(topbar).toContain('>任务<');

    // 4 main kanban columns + top dual-view switcher (Board | Archive), no bottom kanban-col-done bar
    expect(html).toContain('待分配');
    expect(html).toContain('进行中');
    expect(html).toContain('评审中');
    expect(html).toContain('待合并');
    expect(html).toContain('data-testid="board-view-switcher"');
    expect(html).toContain('data-testid="board-view-tab-archive"');
    expect(html).toContain('归档');
    expect(html).not.toContain('data-testid="kanban-col-done"');

    // Inbox built-in 24h patrol findings sub-section
    expect(html).toContain('data-testid="inbox-patrol-section"');
    expect(html).toContain('24h 巡检发现');
    expect(html).toContain('全部已知悉');
    expect(html).toContain('已知悉');

    // Non-overlapping TaskCard footer primary CTAs + deduplicated terminal jump controls
    expect(html).toContain('交给 Advisor');
    expect(html).toContain('提交评审');
    expect(html).toContain('合入 main');
    // Inbox card already targets Advisor via "交给 Advisor" — suppress redundant Adv jump button
    expect(html).not.toContain('data-testid="task-jump-pane-t-inbox"');
    // Ready & non-active cards keep direct terminal access
    expect(html).toContain('data-testid="task-jump-pane-t-ready"');
    // Unfiltered empty columns stay clean whitespace (no redundant "暂无任务" / "No tasks" copy)
    expect(html).not.toContain('暂无任务');

    // No leftover English column/toolbar labels
    expect(html).not.toContain('>New Task<');
    expect(html).not.toContain('>Ready to Merge<');
    expect(html).not.toContain('>In Progress<');
    expect(html).not.toContain('>No tasks<');

    // TaskDetailDrawer sticky header includes persistent terminal jump button
    const readyTask = useAppStore.getState().tasks.find((item) => item.id === 't-ready')!;
    const drawerHtml = renderToStaticMarkup(
      createElement(TaskDetailDrawer, { task: readyTask, onClose: () => {} }),
    );
    expect(drawerHtml).toContain('data-testid="drawer-header-jump-pane"');
    expect(drawerHtml).toContain('打开 Advisor');
  });

  it('renders PatrolsView and PatrolModal in zh-CN with Chinese stats, pills, ledger, and modal fields', () => {
    useAppStore.setState({
      tasks: [
        ...useAppStore.getState().tasks,
        {
          id: 't-patrol-link',
          workspaceId: 'ws-wave2',
          seq: 9,
          title: '巡检发现：测试告警',
          description: '',
          status: 'inbox',
          priority: 'medium',
          source: 'patrol',
          labels: [],
          archived: false,
          reviewRound: 0,
          maxReviewRounds: 2,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const html = renderToStaticMarkup(createElement(PatrolsView));

    expect(html).toContain('data-testid="patrols-view"');
    expect(html).toContain('data-testid="patrols-inbox-findings-link"');
    expect(html).toContain('1 条待分拣发现');
    expect(html).toContain('24h 巡检与触发器');
    expect(html).toContain('默认静默 · 无变化时不消耗 AI 额度');
    expect(html).not.toContain('SHA-256 输出哈希');
    expect(html).toContain('新建巡检');
    expect(html).toContain('静默率');
    expect(html).toContain('唤醒次数');
    expect(html).toContain('已启用巡检');
    expect(html).toContain('有效触发');
    expect(html).toContain('异常数');
    expect(html).toContain('已配置巡检');
    expect(html).toContain('命令检查');
    expect(html).toContain('Git 状态监控');
    expect(html).toContain('每 5m');
    expect(html).toContain('静默跳过');
    expect(html).toContain('已触发');
    expect(html).toContain('>立即执行<');
    expect(html).toContain('显示静默心跳');
    expect(html).toContain('近期巡检记录');
    expect(html).toContain('>全部<');
    expect(html).toContain('>静默<');
    expect(html).toContain('>异常<');
    expect(html).toContain('全部巡检');
    expect(html).toContain('>时间<');
    expect(html).toContain('>巡检项<');
    expect(html).toContain('>结果<');
    expect(html).not.toContain('>SHA-256<');
    expect(html).toContain('>耗时<');
    expect(html).toContain('>输出摘要<');
    expect(html).not.toContain('data-testid="patrol-run-row-run-2"');

    // No leftover English PatrolsView chrome
    expect(html).not.toContain('24h Patrols &amp; Triggers');
    expect(html).not.toContain('0-Token Quiet Rate');
    expect(html).not.toContain('Agent Wakes');
    expect(html).not.toContain('Active Patrols');
    expect(html).not.toContain('Configured Patrols');
    expect(html).not.toContain('Recent Patrol Runs');
    expect(html).not.toContain('All patrols');
    expect(html).not.toContain('= dedup');
    expect(html).not.toContain('No output diff');

    // 0 configured patrols hides empty ROI stats and duplicate header CTA, never claiming "全部正常" / "All nominal"
    useAppStore.setState({ patrols: [], recentPatrolRuns: [] });
    const zeroPatrolsHtml = renderToStaticMarkup(createElement(PatrolsView));
    expect(zeroPatrolsHtml).toContain('data-testid="patrols-empty-state"');
    expect(zeroPatrolsHtml.match(/data-testid="new-patrol-button"/g)).toHaveLength(1);
    expect(zeroPatrolsHtml).not.toContain('data-testid="patrol-roi-strip"');
    expect(zeroPatrolsHtml).not.toContain('全部正常');
    expect(zeroPatrolsHtml).not.toContain('All nominal');

    // PatrolModal open in zh-CN
    const modalHtml = renderToStaticMarkup(
      createElement(PatrolModal, { open: true, editingPatrol: null, onClose: () => {} }),
    );
    expect(modalHtml).toContain('data-testid="patrol-modal"');
    expect(modalHtml).toContain('新建 24h 巡检');
    expect(modalHtml).toContain('快速预设');
    expect(modalHtml).toContain('巡检名称');
    expect(modalHtml).toContain('巡检类型');
    expect(modalHtml).toContain('命令检查');
    expect(modalHtml).toContain('接口检查');
    expect(modalHtml).toContain('Git 状态监控');
    expect(modalHtml).toContain('Issue 检查');
    expect(modalHtml).toContain('检查频率');
    expect(modalHtml).toContain('data-testid="patrol-modal-advanced-toggle"');
    expect(modalHtml).toContain('aria-expanded="false"');
    expect(modalHtml).toContain('高级选项');
    expect(modalHtml).toContain('去重窗口：10m');
    expect(modalHtml).not.toContain('id="patrol-dedup-input"');
    expect(modalHtml).toContain('触发时唤醒窗格');
    expect(modalHtml).not.toContain('输出哈希');
    expect(modalHtml).toContain('触发时创建任务');
    expect(modalHtml).toContain('唤醒提示词（可选）');
    expect(modalHtml).toContain('创建巡检');
    expect(modalHtml).toContain('取消');
    expect(modalHtml).not.toContain('New 24h Patrol');
    expect(modalHtml).not.toContain('Natural-Language Wake Prompt');
  });

  it('renders MergeGateCard in zh-CN for inbox guidance, merged state, and merge authority badges', () => {
    const inboxTask = makeTask({
      id: 't-inbox-mg',
      status: 'inbox',
      branchName: undefined,
      mergedSha: undefined,
    });

    const inboxHtml = renderToStaticMarkup(
      createElement(MergeGateCard, {
        workspaceId: 'ws-wave2',
        task: inboxTask,
        onMerged: () => {},
      }),
    );

    expect(inboxHtml).toContain('data-testid="merge-gate-card"');
    expect(inboxHtml).toContain('本地合并');
    expect(inboxHtml).toContain('仅本地合并');
    expect(inboxHtml).toContain('仅人工');
    expect(inboxHtml).toContain('请先将此任务派发给 Dev，以创建独立任务目录与任务分支');
    expect(inboxHtml).not.toContain('>Merge Gate<');
    expect(inboxHtml).not.toContain('>Local only<');
    expect(inboxHtml).not.toContain('>Human Only<');

    // Already-merged task with advisor authority badge
    useAppStore.setState({
      activeWorkspace: makeWorkspace({ mergeAuthority: 'advisor' }),
    });
    const mergedTask = makeTask({
      id: 't-merged-mg',
      status: 'done',
      branchName: '24h/done-branch',
      mergedSha: 'abcdef1234567890',
    });
    const mergedHtml = renderToStaticMarkup(
      createElement(MergeGateCard, {
        workspaceId: 'ws-wave2',
        task: mergedTask,
        onMerged: () => {},
      }),
    );
    expect(mergedHtml).toContain('data-testid="merge-gate-merged-banner"');
    expect(mergedHtml).toContain('仅顾问');
    expect(mergedHtml).toContain('已本地合并至目标分支，提交 ');
    expect(mergedHtml).toContain('abcdef1');
    expect(mergedHtml).not.toContain('Merged locally');

    // localizeMergeWarning covers all known daemon preview warning templates symmetrically and preserves unknown fallback
    const warningCases: Array<[string, string, string]> = [
      [
        'Source branch (24h/feat) is identical to target branch (main).',
        'Task branch (24h/feat) is identical to target branch (main).',
        '任务分支（24h/feat）与目标分支（main）相同。',
      ],
      [
        'No new commits to merge onto target branch.',
        'No new commits to merge onto the target branch.',
        '当前分支暂无可合入目标分支的新提交。',
      ],
      [
        'Task worktree has uncommitted changes.',
        'Task directory has uncommitted changes.',
        '任务目录有未提交改动。',
      ],
      [
        'Main repository checkout has uncommitted changes.',
        'Main repository has uncommitted changes.',
        '主仓库有未提交改动。',
      ],
      [
        'Current HEAD SHA has not passed workspace verification.',
        'Current commit has not passed workspace verification.',
        '当前提交尚未通过工作区校验。',
      ],
      [
        'Current HEAD SHA does not have a matching review approval.',
        'Current commit does not have a matching review approval.',
        '当前提交尚未获得对应的评审通过记录。',
      ],
      [
        'Potential merge conflicts in: a.ts, b.ts',
        'Potential merge conflicts in: a.ts, b.ts',
        '以下文件可能存在合并冲突：a.ts, b.ts',
      ],
      [
        'Merge conflict pre-check is indeterminate (Git >= 2.38 required for merge-tree --write-tree): git too old. Review diff carefully before merging.',
        'Merge conflict pre-check is indeterminate (requires Git 2.38 or newer): git too old. Review the diff carefully before merging.',
        '无法确定是否存在合并冲突（冲突预检需要 Git 2.38 及以上版本）：git too old。合并前请仔细检查变更差异。',
      ],
      [
        'Git merge already completed locally. Retry to save the task status and alert acknowledgements.',
        'Local merge already completed. Retry to save the task status and alert acknowledgements.',
        '本地合并已完成，请重试以保存任务状态与告警已读记录。',
      ],
    ];
    for (const [raw, expectedEn, expectedZh] of warningCases) {
      expect(localizeMergeWarning(raw, 'en')).toBe(expectedEn);
      expect(localizeMergeWarning(raw, 'zh-CN')).toBe(expectedZh);
    }
    expect(localizeMergeWarning('Custom git failure output', 'zh-CN')).toBe(
      'Custom git failure output',
    );
  });
});
