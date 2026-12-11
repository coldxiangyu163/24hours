// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HandoffEvent,
  PaneRole,
  PaneRuntimeState,
  Task,
  WorkspaceConfig,
} from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { TaskDetailDrawer } from '../src/components/board/TaskDetailDrawer';
import { CommandPalette } from '../src/components/layout/CommandPalette';
import { TopBar } from '../src/components/layout/TopBar';
import { QuickHandoffBar } from '../src/components/panes/QuickHandoffBar';
import { translate } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';

const timestamp = '2026-12-05T10:00:00.000Z';
const initialState = useAppStore.getState();

let container: HTMLDivElement;
let root: Root;

function makeWorkspace(id: string, roles: PaneRole[] = ['dev', 'review', 'advisor']): WorkspaceConfig {
  return {
    id,
    name: id === 'ws-a' ? 'Alpha' : 'Beta',
    repoPath: `/tmp/${id}`,
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15000,
    stallTimeoutMs: 600000,
    verifyCommands: [],
    autoStartPanes: false,
    patrols: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    panes: roles.map((role, order) => ({
      id: `${id}-${role}`,
      workspaceId: id,
      role,
      name: role === 'dev' ? 'Dev' : role === 'review' ? 'Review' : 'Advisor',
      order,
      adapterId: 'claude',
      permissionScope: 'workspace-write',
      autoRestart: false,
      persistent: true,
    })),
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    workspaceId: 'ws-a',
    seq: 83,
    title: 'Progressive disclosure task',
    description: 'Body text',
    status: 'inbox',
    priority: 'medium',
    source: 'manual',
    labels: [],
    archived: false,
    reviewRound: 0,
    maxReviewRounds: 2,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

function makeRuntime(workspace: WorkspaceConfig, role: PaneRole, status: PaneRuntimeState['status']): PaneRuntimeState {
  const pane = workspace.panes.find((p) => p.role === role)!;
  return {
    paneId: pane.id,
    workspaceId: workspace.id,
    name: pane.name,
    role: pane.role,
    adapterId: pane.adapterId,
    status,
    ptyRunning: status !== 'exited',
    lastActivityAt: timestamp,
    restartCount: 0,
  };
}

function makeHandoff(id: string, workspaceId = 'ws-a'): HandoffEvent {
  return {
    id,
    workspaceId,
    taskId: 'task-1',
    fromRole: 'dev',
    toPaneId: `${workspaceId}-review`,
    toRole: 'review',
    kind: 'review_request',
    message: 'Ready for review',
    escalatedToAdvisor: false,
    deliveryStatus: 'delivered',
    respectDraftShield: true,
    createdAt: timestamp,
  };
}

// 「其他流程操作」的菜单挂在 body 上，所以在整个文档里找；抽屉本身也在文档里
function byId<T extends HTMLElement = HTMLElement>(testId: string): T {
  const el = document.querySelector<T>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`Missing [data-testid="${testId}"]`);
  return el;
}

function query<T extends HTMLElement = HTMLElement>(testId: string): T | null {
  return document.querySelector<T>(`[data-testid="${testId}"]`);
}

function queryAll<T extends HTMLElement = HTMLElement>(testId: string): T[] {
  return Array.from(document.querySelectorAll<T>(`[data-testid="${testId}"]`));
}

/** 任务详情抽屉的页签，按 SegmentedControl 输出的 data-value 找。 */
function drawerTab(value: 'overview' | 'changes' | 'activity'): HTMLElement {
  const tab = document.querySelector<HTMLElement>(`[data-testid="drawer-tabs"] [role="tab"][data-value="${value}"]`);
  if (!tab) throw new Error(`Missing drawer tab ${value}`);
  return tab;
}

function click(el: HTMLElement) {
  return act(() => el.click());
}

/** 顶栏小队菜单（Menu 挂在 body 上），按 testId 找菜单本身。 */
const squadMenu = () => document.querySelector<HTMLElement>('[data-testid="topbar-squad-menu"]');

/** 菜单项按角色和文字找（Menu 的项不带 testId）。 */
function menuItem(key: Parameters<typeof translate>[1]): HTMLElement | null {
  const label = translate('en', key);
  return (
    Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]')).find((item) =>
      item.textContent?.includes(label),
    ) ?? null
  );
}

function fill(control: HTMLInputElement | HTMLTextAreaElement, value: string) {
  return act(() => {
    Reflect.set(Object.getPrototypeOf(control), 'value', value, control);
    control.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// 「+ 任务」是全局操作：所有视图同一套浅色调样式，实心强调色只留给弹窗里的提交按钮
function expectGlobalNewTaskStyle() {
  const button = byId('topbar-new-task');
  expect(button.hasAttribute('data-emphasis')).toBe(false);
  expect(button.getAttribute('data-variant')).toBe('tinted');
  expect(button.getAttribute('data-size')).toBe('md');
}

function isBefore(a: HTMLElement, b: HTMLElement): boolean {
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network request')));
  vi.spyOn(apiClient, 'getTaskDetail').mockImplementation(async (_wsId, taskId) => ({
    task: makeTask({ id: taskId }),
    events: [],
    handoffs: [],
  }));
  vi.spyOn(apiClient, 'getTaskDiff').mockResolvedValue({
    workspaceId: 'ws-a',
    taskId: 'task-1',
    baseBranch: 'main',
    headBranch: 'task/1',
    headSha: 'abc1234',
    files: [],
    rawDiff: '',
    truncated: false,
    diffStat: '',
  });
  vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({
    preview: {
      taskId: 'task-1',
      baseBranch: 'main',
      branchName: 'task/1',
      headSha: 'abc1234',
      filesChanged: [],
      diffStat: '',
      commits: [],
      conflicts: [],
      canMerge: true,
      reasons: [],
      requiredReviews: 1,
      approvedReviews: 1,
      hasPendingChangesRequested: false,
      verifyRequired: false,
      verifyPassed: true,
      worktreeDirty: false,
      untrackedFiles: [],
    },
  } as unknown as Awaited<ReturnType<typeof apiClient.getMergePreview>>);

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  useAppStore.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('TaskDetailDrawer stage-focused progressive disclosure (#83)', () => {
  const renderDrawer = async (
    task: Task,
    opts: {
      workspace?: WorkspaceConfig;
      locale?: 'en' | 'zh-CN';
      initialAction?: 'verdict' | 'advisor' | null;
    } = {},
  ) => {
    const workspace = opts.workspace ?? makeWorkspace('ws-a');
    await act(async () => {
      useAppStore.setState({
        locale: opts.locale ?? 'en',
        activeWorkspaceId: workspace.id,
        activeWorkspace: workspace,
        workspaces: [workspace],
        tasks: [task],
        handoffTask: vi.fn().mockResolvedValue(true),
        updateTask: vi.fn().mockResolvedValue(task),
        pushToast: vi.fn(),
      });
      root.render(
        createElement(TaskDetailDrawer, {
          task,
          initialAction: opts.initialAction ?? null,
          onClose: () => {},
        }),
      );
    });
  };

  it.each(['en', 'zh-CN'] as const)(
    'places workflow actions right under the description, before the conclusion and attachments, and collapses secondary actions out of Tab order in %s',
    async (locale) => {
      const task = makeTask({ status: 'inbox', conclusion: 'Needs Dev implementation' });
      await renderDrawer(task, { locale });

      const conclusion = byId('task-conclusion-card');
      const workflow = byId('drawer-workflow-actions');
      const attachments = byId('drawer-attachments-section');
      // 标题、描述和阶段主操作放在一起，结论、附件在下面（docs/design-system.md「详情面板」）
      expect(isBefore(workflow, conclusion)).toBe(true);
      expect(isBefore(conclusion, attachments)).toBe(true);

      // 待分配：当下最要紧的是交给谁，写成标题下的一节（docs/board-interaction.md「详情抽屉」）。
      // 派给 Dev 仍是唯一的强调按钮，请示顾问并排一行
      const routes = byId('drawer-stage-routes');
      expect(isBefore(routes, workflow)).toBe(true);
      expect(isBefore(routes, conclusion)).toBe(true);
      expect(routes.querySelector('[data-testid="task-dispatch-dev"]')?.getAttribute('data-variant')).toBe('tinted');
      expect(routes.querySelector('[data-testid="task-ask-advisor"]')?.getAttribute('data-variant')).toBe('secondary');
      expect(query('task-handoff-review')).toBeNull();
      expect(query('task-record-review-toggle')).toBeNull();
      expect(query('task-run-verify')).toBeNull();
      // 还没有分支，不显示「变更」页签
      expect(document.querySelector('[role="tab"][data-value="changes"]')).toBeNull();

      // Native disclosure button collapsed by default
      const toggle = byId<HTMLButtonElement>('drawer-other-workflow-toggle');
      expect(toggle.tagName).toBe('BUTTON');
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.textContent).toContain(translate(locale, 'board.drawer.action.otherWorkflow'));
      expect(query('drawer-other-workflow-panel')).toBeNull();

      // Expanding reveals remaining actions strictly once (never duplicating the routes)
      await click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      const panel = byId('drawer-other-workflow-panel');
      expect(queryAll('task-dispatch-dev')).toHaveLength(1);
      expect(panel.querySelector('[data-testid="task-dispatch-dev"]')).toBeNull();
      expect(panel.querySelector('[data-testid="task-ask-advisor"]')).toBeNull();
      expect(queryAll('task-handoff-review')).toHaveLength(1);
      expect(queryAll('task-record-review-toggle')).toHaveLength(1);
      expect(queryAll('task-ask-advisor')).toHaveLength(1);
      expect(queryAll('task-run-verify')).toHaveLength(1);
    },
  );

  it('shows inline missing-pane reasons for disabled primary actions on inbox and active stages', async () => {
    const noDevWorkspace = makeWorkspace('ws-a', ['review', 'advisor']);
    await renderDrawer(makeTask({ status: 'inbox' }), { workspace: noDevWorkspace, locale: 'zh-CN' });
    const dispatchBtn = byId<HTMLButtonElement>('task-dispatch-dev');
    expect(dispatchBtn.disabled).toBe(true);
    expect(byId('task-dispatch-dev-reason').textContent).toBe(
      translate('zh-CN', 'board.drawer.action.noDevPane'),
    );

    const noReviewWorkspace = makeWorkspace('ws-a', ['dev', 'advisor']);
    await renderDrawer(makeTask({ id: 'task-2', status: 'active' }), { workspace: noReviewWorkspace, locale: 'en' });
    const reviewBtn = byId<HTMLButtonElement>('task-handoff-review');
    expect(reviewBtn.disabled).toBe(true);
    expect(byId('task-handoff-review-reason').textContent).toBe(
      translate('en', 'board.drawer.action.noReviewPane'),
    );
  });

  it('chooses Ask Advisor when review task is escalated with an Advisor pane, else Record Verdict', async () => {
    // Non-escalated review -> Record Verdict
    await renderDrawer(makeTask({ id: 'r-1', status: 'review', reviewRound: 1, maxReviewRounds: 2 }));
    expect(byId('task-record-review-toggle').getAttribute('data-variant')).toBe('tinted');
    expect(query('task-ask-advisor')).toBeNull();

    // Escalated review with Advisor -> Ask Advisor
    await renderDrawer(makeTask({ id: 'r-2', status: 'review', reviewRound: 2, maxReviewRounds: 2 }));
    expect(byId('task-ask-advisor').getAttribute('data-variant')).toBe('tinted');
    expect(query('task-record-review-toggle')).toBeNull();

    // Escalated review WITHOUT Advisor pane -> falls back to Record Verdict
    await renderDrawer(
      makeTask({ id: 'r-3', status: 'review', reviewRound: 2, maxReviewRounds: 2 }),
      { workspace: makeWorkspace('ws-a', ['dev', 'review']) },
    );
    expect(byId('task-record-review-toggle').getAttribute('data-variant')).toBe('tinted');
    expect(query('task-ask-advisor')).toBeNull();
  });

  it('opens ready tasks to Changes & Merge, offers Review & Merge on Overview, and checks archived first', async () => {
    const readyTask = makeTask({ id: 'ready-1', status: 'ready' });
    await renderDrawer(readyTask);
    expect(drawerTab('changes').getAttribute('aria-selected')).toBe('true');

    // Manually switch to Overview -> primary button returns to Changes tab
    await click(drawerTab('overview'));
    const mergeBtn = byId('task-review-and-merge');
    expect(mergeBtn.getAttribute('data-variant')).toBe('tinted');
    await click(mergeBtn);
    expect(drawerTab('changes').getAttribute('aria-selected')).toBe('true');

    // Archived ready task: checked BEFORE stage -> opens Overview with no primary workflow button
    const archivedReady = makeTask({
      id: 'archived-ready',
      status: 'ready',
      archived: true,
      conclusion: 'Archived summary',
      lastVerifyResult: {
        headSha: 'abc1234',
        passed: false,
        startedAt: timestamp,
        finishedAt: timestamp,
        steps: [],
      },
    });
    await renderDrawer(archivedReady);
    expect(drawerTab('overview').getAttribute('aria-selected')).toBe('true');
    expect(byId('task-conclusion-card').textContent).toContain('Archived summary');
    expect(query('task-review-and-merge')).toBeNull();
    expect(query('task-dispatch-dev')).toBeNull();
    expect(query('task-run-verify')).toBeNull();
    // 已完成、已归档只读：不给派发、评审、合并入口，结论不能编辑
    expect(query('drawer-other-workflow-toggle')).toBeNull();
    expect(query('task-conclusion-input')).toBeNull();

    // Done task: no primary button, verification result stays visible, workflow buttons collapsed
    const doneTask = makeTask({
      id: 'done-1',
      status: 'done',
      conclusion: 'Shipped',
      lastVerifyResult: {
        headSha: 'abc1234',
        passed: false,
        startedAt: timestamp,
        finishedAt: timestamp,
        steps: [],
      },
    });
    await renderDrawer(doneTask);
    expect(query('task-dispatch-dev')).toBeNull();
    expect(query('task-run-verify')).toBeNull();
    expect(byId('drawer-verify-result')).toBeTruthy();
    expect(query('drawer-other-workflow-toggle')).toBeNull();
    expect(byId('task-conclusion-readonly').textContent).toBe('Shipped');
  });

  it('surfaces Run Verify next to a failed verification result once and never duplicates it in collapsed actions', async () => {
    const failedVerifyTask = makeTask({
      id: 'fail-v',
      status: 'active',
      lastVerifyResult: {
        headSha: 'deadbeef',
        passed: false,
        startedAt: timestamp,
        finishedAt: timestamp,
        steps: [{ commandId: 'test', name: 'pnpm test', command: 'pnpm test', exitCode: 1, passed: false, durationMs: 1200, outputTail: 'FAIL' }],
      },
    });
    await renderDrawer(failedVerifyTask);

    const verifySection = byId('drawer-verify-result');
    // 每步通过与否不只靠颜色：失败图标给读屏名称
    expect(verifySection.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(translate('en', 'board.drawer.verify.stepFailed'));
    expect(verifySection.querySelector('[data-testid="task-run-verify"]')).not.toBeNull();
    expect(queryAll('task-run-verify')).toHaveLength(1);

    await click(byId('drawer-other-workflow-toggle'));
    expect(byId('drawer-other-workflow-panel').querySelector('[data-testid="task-run-verify"]')).toBeNull();
    expect(queryAll('task-run-verify')).toHaveLength(1);
  });

  it('keeps inline verdict/advisor drafts intact when collapsing secondary actions, focuses initialAction, and resets disclosure on task switch', async () => {
    const first = makeTask({ id: 'task-a', status: 'inbox' });
    await renderDrawer(first);
    await click(byId('drawer-other-workflow-toggle'));
    await click(byId('task-record-review-toggle'));
    const summaryInput = byId<HTMLTextAreaElement>('review-summary-input');
    expect(document.activeElement).toBe(summaryInput);
    await fill(summaryInput, 'Draft verdict text');

    // 选了菜单项，菜单就收起；再开合菜单，已经展开的结论表单和草稿都还在
    expect(byId('drawer-other-workflow-toggle').getAttribute('aria-expanded')).toBe('false');
    await click(byId('drawer-other-workflow-toggle'));
    expect(byId('drawer-other-workflow-toggle').getAttribute('aria-expanded')).toBe('true');
    await click(byId('drawer-other-workflow-toggle'));
    expect(byId('drawer-other-workflow-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(byId<HTMLTextAreaElement>('review-summary-input').value).toBe('Draft verdict text');

    // 菜单开着时切换任务：菜单收起
    await click(byId('drawer-other-workflow-toggle'));
    expect(byId('drawer-other-workflow-toggle').getAttribute('aria-expanded')).toBe('true');
    const second = makeTask({ id: 'task-b', status: 'review' });
    await renderDrawer(second, { initialAction: 'advisor' });
    expect(byId('drawer-other-workflow-toggle').getAttribute('aria-expanded')).toBe('false');
    const advisorField = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Ask Advisor"]');
    expect(advisorField).not.toBeNull();
    expect(document.activeElement).toBe(advisorField);
  });
});

describe('TopBar view-scoped denoise & CommandPalette workspace navigation (#83)', () => {
  it('keeps Squad menu in panes & board (without split-compare in board), scopes Changes/Files to panes, auto-closes menu on view changes, and keeps New Task styled the same in every view', async () => {
    const wsA = makeWorkspace('ws-a');
    const wsB = makeWorkspace('ws-b');
    const comparePaneId = wsA.panes[1]!.id;
    useAppStore.setState({
      locale: 'en',
      activeWorkspaceId: wsA.id,
      activeWorkspace: wsA,
      workspaces: [wsA, wsB],
      activeView: 'panes',
      splitComparePaneId: comparePaneId,
      panes: [makeRuntime(wsA, 'dev', 'working')],
      tasks: [],
      handoffs: [],
    });

    await act(async () => {
      root.render(
        createElement(TopBar, {
          onQuickNewTask: () => {},
          onOpenCommandPalette: () => {},
          onOpenMobileNav: () => {},
        }),
      );
    });

    // Panes view: Squad menu (with activeComparePane highlight + compare items) + separate Changes & Files buttons + global tinted New Task
    expect(byId('topbar-changes-toggle').nextElementSibling).toBe(byId('topbar-files-toggle'));
    expectGlobalNewTaskStyle();
    // 对比中的面板由页签自己标出（选中底），「更多」键不再用强调色表示状态（D7）
    expect(byId('topbar-squad-menu-trigger').getAttribute('data-variant')).toBe('secondary');
    await click(byId('topbar-squad-menu-trigger'));
    expect(squadMenu()).toBeTruthy();
    const compareName = wsA.panes[1]!.name;
    expect(
      Array.from(squadMenu()!.querySelectorAll('[role="menuitemradio"]')).find((item) => item.textContent?.includes(compareName))
        ?.getAttribute('aria-checked'),
    ).toBe('true');
    expect(menuItem('topbar.compareExitTitle')).not.toBeNull();

    // Switching panes -> board: open menu auto-closes, companion toggles hide, Squad menu trigger stays visible
    await act(async () => useAppStore.getState().setActiveView('board'));
    expect(squadMenu()).toBeNull();
    expect(byId('topbar-squad-menu-trigger')).toBeTruthy();
    expect(query('topbar-changes-toggle')).toBeNull();
    expect(query('topbar-files-toggle')).toBeNull();
    expectGlobalNewTaskStyle();

    // Opening Squad menu in board shows squad/tab actions without split-compare entries
    await click(byId('topbar-squad-menu-trigger'));
    expect(squadMenu()).toBeTruthy();
    expect(menuItem('panes.startAll')).toBeTruthy();
    expect(menuItem('panes.stopAll')).toBeTruthy();
    expect(menuItem('topbar.groupByRole')).toBeTruthy();
    expect(menuItem('settings.squad.addPane')).toBeTruthy();
    expect(menuItem('panes.manageSquadTitle')).toBeTruthy();
    expect(squadMenu()!.querySelector('[role="menuitemradio"]')).toBeNull();
    expect(menuItem('topbar.compareExitTitle')).toBeNull();

    // Switching board -> panes auto-closes open Squad menu
    await act(async () => useAppStore.getState().setActiveView('panes'));
    expect(squadMenu()).toBeNull();

    // Triggering Manage Squad from board cleanly closes menu and enters settings
    await act(async () => useAppStore.getState().setActiveView('board'));
    await click(byId('topbar-squad-menu-trigger'));
    await click(menuItem('panes.manageSquadTitle')!);
    expect(useAppStore.getState().activeView).toBe('settings');
    expect(squadMenu()).toBeNull();
    expect(query('topbar-squad-menu-trigger')).toBeNull();

    // Settings & Patrols (a settings tab) -> Squad menu & companion buttons hidden, New Task keeps the same global style
    const openSettings = () => useAppStore.getState().setActiveView('settings');
    const openPatrols = () => useAppStore.getState().openPatrols();
    for (const open of [openSettings, openPatrols]) {
      await act(async () => open());
      expect(useAppStore.getState().activeView).toBe('settings');
      expect(query('topbar-squad-menu-trigger')).toBeNull();
      expect(query('topbar-changes-toggle')).toBeNull();
      expect(query('topbar-files-toggle')).toBeNull();
      expectGlobalNewTaskStyle();
    }

    // Returning to panes keeps Squad menu closed; opening it then switching workspace auto-closes it
    await act(async () => useAppStore.getState().setActiveView('panes'));
    expect(squadMenu()).toBeNull();
    await click(byId('topbar-squad-menu-trigger'));
    expect(squadMenu()).toBeTruthy();
    await act(async () => {
      useAppStore.setState({ activeWorkspaceId: wsB.id, activeWorkspace: wsB });
    });
    expect(squadMenu()).toBeNull();
  });

  it('视图页签是一组 tab（看板也在里面）：拖动页签排序，双击分组页签改名，按 Enter 提交后焦点回到页签', async () => {
    const base = makeWorkspace('ws-a');
    const ws: WorkspaceConfig = {
      ...base,
      panes: base.panes.map((pane) => (pane.role === 'review' ? pane : { ...pane, tab: 'Main' })),
    };
    const reorderWorkspaceTabs = vi.fn();
    const batchUpdatePaneTabs = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      locale: 'en',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      activeView: 'panes',
      splitComparePaneId: null,
      panes: [],
      tasks: [],
      handoffs: [],
      reorderWorkspaceTabs,
      batchUpdatePaneTabs,
    });
    await act(async () => {
      root.render(
        createElement(TopBar, { onQuickNewTask: () => {}, onOpenCommandPalette: () => {}, onOpenMobileNav: () => {} }),
      );
    });

    const strip = byId('top-pane-pills');
    expect(strip.getAttribute('role')).toBe('tablist');
    const tabs = Array.from(strip.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(tabs.map((tab) => tab.dataset.testid)).toEqual(['workspace-tab-group:Main', 'pane-pill-ws-a-review', 'topbar-tab-board']);
    const [groupTab, reviewTab, boardTab] = tabs as [HTMLElement, HTMLElement, HTMLElement];
    expect(groupTab.getAttribute('aria-selected')).toBe('true');
    expect(reviewTab.getAttribute('draggable')).toBe('true');
    expect(boardTab.hasAttribute('draggable')).toBe(false);

    await click(boardTab);
    expect(useAppStore.getState().activeView).toBe('board');
    expect(boardTab.getAttribute('aria-selected')).toBe('true');
    expect(groupTab.getAttribute('aria-selected')).toBe('false');

    // 把评审页签拖到分组页签上
    await act(async () => reviewTab.dispatchEvent(new Event('dragstart', { bubbles: true })));
    await act(async () => {
      groupTab.dispatchEvent(new Event('dragover', { bubbles: true, cancelable: true }));
      groupTab.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
    });
    expect(reorderWorkspaceTabs).toHaveBeenCalledWith('pane:ws-a-review', 'group:Main');

    // 双击分组页签：改名框盖在页签上并获得焦点；Enter 提交，焦点回到页签
    await act(async () => groupTab.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    const input = container.querySelector<HTMLInputElement>(
      `input[aria-label="${translate('en', 'topbar.renameTabAria', { name: 'Main' })}"]`,
    )!;
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
    await fill(input, 'Lead');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('input[type="text"]')).toBeNull();
    expect(batchUpdatePaneTabs).toHaveBeenCalledTimes(1);
    expect(batchUpdatePaneTabs.mock.calls[0]![0]).toEqual([
      { paneId: 'ws-a-dev', tab: 'Lead' },
      { paneId: 'ws-a-advisor', tab: 'Lead' },
    ]);
    expect(document.activeElement).toBe(byId('workspace-tab-group:Main'));
  });

  it('switches workspace via CommandPalette using navigateToWorkspace and enters panes view', async () => {
    const wsA = makeWorkspace('ws-a');
    const wsB = makeWorkspace('ws-b');
    const navigateSpy = vi.fn(async (workspaceId: string | undefined, navigate: () => void) => {
      useAppStore.setState({
        activeWorkspaceId: workspaceId ?? wsA.id,
        activeWorkspace: workspaceId === wsB.id ? wsB : wsA,
      });
      navigate();
    });
    useAppStore.setState({
      locale: 'en',
      activeWorkspaceId: wsA.id,
      activeWorkspace: wsA,
      workspaces: [wsA, wsB],
      activeView: 'board',
      navigateToWorkspace: navigateSpy,
    });

    await act(async () => {
      root.render(
        createElement(CommandPalette, {
          open: true,
          onClose: () => {},
          onNewTask: () => {},
          onNewPatrol: () => {},
        }),
      );
    });

    const search = container.querySelector<HTMLInputElement>('input[type="text"], input[role="combobox"], input')!;
    await fill(search, 'Beta');
    const option = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('Beta'),
    )!;
    await click(option);
    expect(navigateSpy).toHaveBeenCalledTimes(1);
    expect(navigateSpy.mock.calls[0]?.[0]).toBe(wsB.id);
    expect(useAppStore.getState().activeWorkspaceId).toBe(wsB.id);
    expect(useAppStore.getState().activeView).toBe('panes');
  });
});

describe('QuickHandoffBar exception-first ordering & activity disclosure (#83)', () => {
  it('places Blocked -> Waiting -> Ready -> Escalated -> Unseen Done before branch and running ratio, and gates activity toggle on handoffs or open timeline', async () => {
    const wsA = makeWorkspace('ws-a', ['dev', 'review', 'advisor']);
    const wsB = makeWorkspace('ws-b', ['dev']);
    useAppStore.setState({
      locale: 'en',
      activeWorkspaceId: wsA.id,
      activeWorkspace: wsA,
      workspaces: [wsA, wsB],
      activeView: 'panes',
      panes: [
        makeRuntime(wsA, 'dev', 'blocked'),
        makeRuntime(wsA, 'review', 'waiting_input'),
        makeRuntime(wsA, 'advisor', 'done'),
      ],
      unseenCompletedPaneIds: [wsA.panes[2]!.id],
      tasks: [
        makeTask({ id: 't-ready', status: 'ready' }),
        makeTask({ id: 't-esc', status: 'review', reviewRound: 2, maxReviewRounds: 2 }),
      ],
      handoffs: [],
      handoffsTotal: 0,
    });

    await act(async () => {
      root.render(createElement(QuickHandoffBar));
    });

    const orderedIds = [
      'status-blocked-panes',
      'status-waiting-panes',
      'status-ready-merge',
      'status-escalated-tasks',
      'status-unseen-done',
      'status-branch-summary',
      'status-running-ratio',
    ] as const;
    for (let i = 0; i < orderedIds.length - 1; i++) {
      expect(isBefore(byId(orderedIds[i]!), byId(orderedIds[i + 1]!))).toBe(true);
    }

    // 0 handoffs & collapsed -> activity toggle hidden
    expect(query('toggle-handoff-timeline')).toBeNull();

    // Seed handoff -> activity toggle appears and opens timeline
    await act(async () => {
      useAppStore.setState({ handoffs: [makeHandoff('ho-1')], handoffsTotal: 1 });
    });
    // 时间线是挂在 body 上的 Popover，按整个文档查
    const timeline = () => document.querySelector<HTMLElement>('[data-testid="handoff-timeline"]');
    const toggle = byId<HTMLButtonElement>('toggle-handoff-timeline');
    await click(toggle);
    expect(timeline()).toBeTruthy();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    // Count drops to 0 while expanded -> toggle stays visible so user can close it, then hides once closed
    await act(async () => {
      useAppStore.setState({ handoffs: [], handoffsTotal: 0 });
    });
    expect(byId('toggle-handoff-timeline')).toBeTruthy();
    await click(byId('toggle-handoff-timeline'));
    expect(timeline()).toBeNull();
    expect(query('toggle-handoff-timeline')).toBeNull();

    // Reopen with handoffs then switch workspace -> timeline automatically collapses
    await act(async () => {
      useAppStore.setState({ handoffs: [makeHandoff('ho-2')], handoffsTotal: 1 });
    });
    await click(byId('toggle-handoff-timeline'));
    expect(timeline()).toBeTruthy();
    await act(async () => {
      useAppStore.setState({
        activeWorkspaceId: wsB.id,
        activeWorkspace: wsB,
        panes: [makeRuntime(wsB, 'dev', 'idle')],
        unseenCompletedPaneIds: [],
        tasks: [],
        handoffs: [],
        handoffsTotal: 0,
      });
    });
    expect(timeline()).toBeNull();
    expect(query('toggle-handoff-timeline')).toBeNull();
    // Quiet bar preserves locked min-h-7 & branch/running summary
    expect(byId('panes-status-bar').classList.contains('min-h-7')).toBe(true);
    expect(byId('status-branch-summary')).toBeTruthy();
    expect(byId('status-running-ratio')).toBeTruthy();
  });
});
