// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Alert, MergePreview, PaneRuntimeState, Task, TaskDetailResponse, TaskDiffResponse, TransferTaskResponse, WorkspaceConfig } from '@24hours/shared';
import { App } from '../src/App';
import { ApiClientError, apiClient } from '../src/api/client';
import { wsClient } from '../src/api/ws';
import { formatEscalationAlertDisplay } from '../src/components/board/BoardView';
import { MergeGateCard } from '../src/components/board/MergeGateCard';
import { resolveTaskTargetPane, shouldShowTaskJumpButton } from '../src/components/board/TaskCard';
import { translate, type TranslationKey } from '../src/i18n';
import { resetWorkspaceSync, useAppStore } from '../src/store/appStore';
import { PANE_STATUS_META } from '../src/utils/format';
import { BOARD_MOTION } from '../src/utils/motion';

vi.mock('../src/components/panes/PanesView', () => ({ PanesView: () => null }));

const timestamp = '2026-11-27T00:00:00.000Z';
const initialState = useAppStore.getState();

function makeWorkspace(id: string, hasAdvisor = false): WorkspaceConfig {
  return {
    id,
    name: `Workspace ${id}`,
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
    panes: hasAdvisor ? [{
      id: `${id}-advisor`,
      workspaceId: id,
      role: 'advisor',
      name: 'Advisor',
      order: 0,
      adapterId: 'claude',
      permissionScope: 'workspace-write',
      autoRestart: false,
      persistent: true,
    }] : [],
  };
}

const source = makeWorkspace('source');
const advisorTarget = makeWorkspace('advisor', true);
const queueTarget = makeWorkspace('queue');

function makeTask(id: string, workspaceId = source.id, status: Task['status'] = 'inbox'): Task {
  return {
    id,
    workspaceId,
    title: `Task ${id}`,
    description: '',
    status,
    priority: 'medium',
    source: 'manual',
    labels: [],
    archived: false,
    reviewRound: 0,
    maxReviewRounds: 2,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

const inboxTask = makeTask('inbox');
const doneTask = makeTask('done', source.id, 'done');
let container: HTMLDivElement;
let root: Root;

function getTask(workspaceId: string, taskId: string): Task {
  const task = useAppStore.getState().tasks.find((item) => item.workspaceId === workspaceId && item.id === taskId);
  if (!task) throw new Error(`Unexpected task request ${workspaceId}/${taskId}`);
  return task;
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network request')));
  vi.spyOn(wsClient, 'connect').mockImplementation(() => {});
  vi.spyOn(apiClient, 'getTaskDetail').mockImplementation(async (workspaceId, taskId) => ({
    task: getTask(workspaceId, taskId), events: [], handoffs: [],
  }));
  vi.spyOn(apiClient, 'updateTask').mockImplementation(async (workspaceId, taskId, payload) => {
    const task = getTask(workspaceId, taskId);
    return { task: { ...task, archived: payload.archived ?? task.archived } };
  });
  vi.spyOn(apiClient, 'deleteTask').mockResolvedValue({ deleted: true });
  vi.spyOn(apiClient, 'transferTask').mockImplementation(async (workspaceId, taskId, payload) => ({
    task: { ...getTask(workspaceId, taskId), id: `transferred-${taskId}`, workspaceId: payload.targetWorkspaceId },
    deletedSourceTaskId: taskId,
  }));
  useAppStore.setState({
    locale: 'en',
    activeView: 'board',
    activeWorkspaceId: source.id,
    activeWorkspace: source,
    workspaces: [source, advisorTarget, queueTarget],
    tasks: [inboxTask, doneTask],
    selectedTaskId: null,
    pushToast: vi.fn(),
    refreshWorkspaceSummaries: vi.fn().mockResolvedValue(undefined),
    fetchHealth: vi.fn().mockResolvedValue(undefined),
    fetchAdapters: vi.fn().mockResolvedValue(undefined),
    fetchWorkspaces: vi.fn().mockResolvedValue(undefined),
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root.render(createElement(App)));
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  resetWorkspaceSync();
  useAppStore.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function query<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.querySelector<T>(`[data-testid="${id}"]`);
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = query<T>(id);
  if (!node) throw new Error(`Missing control ${id}`);
  return node;
}

function click(id: string) {
  return act(() => byId(id).click());
}

/** 看板 / 归档页签：按切换控件里选项的 data-value 找。 */
function viewTab(mode: 'board' | 'archive') {
  const tab = byId('board-view-switcher').querySelector<HTMLButtonElement>(`[data-value="${mode}"]`);
  if (!tab) throw new Error(`Missing view tab ${mode}`);
  return tab;
}

function clickViewTab(mode: 'board' | 'archive') {
  return act(() => viewTab(mode).click());
}

/** 任务详情抽屉的页签，按 SegmentedControl 输出的 data-value 找。 */
function drawerTab(value: 'overview' | 'changes' | 'activity'): HTMLButtonElement {
  const tab = document.querySelector<HTMLButtonElement>(`[data-testid="drawer-tabs"] [role="tab"][data-value="${value}"]`);
  if (!tab) throw new Error(`Missing drawer tab ${value}`);
  return tab;
}

/** 任务操作菜单里的项：菜单项不带 testid，按角色和名称找。 */
const MENU_ITEM_LABEL = {
  transfer: 'board.transferTask.action',
  archive: 'board.drawer.archiveTask',
  delete: 'board.drawer.deleteTask',
} as const;

function queryMenuItem(action: keyof typeof MENU_ITEM_LABEL): HTMLButtonElement | null {
  const name = translate(useAppStore.getState().locale, MENU_ITEM_LABEL[action]);
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find((item) => item.textContent?.trim() === name) ?? null;
}

function menuItem(action: keyof typeof MENU_ITEM_LABEL): HTMLButtonElement {
  const item = queryMenuItem(action);
  if (!item) throw new Error(`Missing menu item ${action}`);
  return item;
}

function clickMenuItem(action: keyof typeof MENU_ITEM_LABEL) {
  return act(() => menuItem(action).click());
}

/** 触发键带着键盘焦点时提示是打开的；按一下 Esc 只收起提示，外层抽屉不关。 */
async function dismissTriggerTooltip(trigger: HTMLElement) {
  const tooltip = document.getElementById(trigger.getAttribute('aria-describedby') ?? '');
  expect(tooltip?.getAttribute('role')).toBe('tooltip');
  expect(tooltip?.hidden).toBe(false);
  await press(trigger, 'Escape');
  expect(tooltip?.hidden).toBe(true);
  expect(query('task-detail-drawer')).not.toBeNull();
}

function press(element: Element, key: string, modifiers: KeyboardEventInit = {}) {
  return act(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers }));
  });
}

const card = (task: Task) => `task-card-${task.id}`;
const cardMenu = (task: Task) => `task-card-menu-${task.id}`;
const selector = () => byId<HTMLButtonElement>('transfer-task-workspace-select');
const transferTargetOption = (value: string) =>
  document.querySelector<HTMLElement>(`[data-testid="transfer-task-workspace-select-listbox"] [role="option"][data-value="${value}"]`);

/** 目标工作区下拉的选项：打开下拉读出各项的值，再关上。 */
async function transferTargetOptions(): Promise<string[]> {
  await act(() => selector().click());
  const options = document.querySelectorAll<HTMLElement>('[data-testid="transfer-task-workspace-select-listbox"] [role="option"]');
  const values = Array.from(options, (option) => option.dataset.value ?? '');
  await act(() => selector().click());
  return values;
}

async function chooseTransferTarget(value: string) {
  await act(() => selector().click());
  await act(() => transferTargetOption(value)!.click());
}
const dispatchAdvisor = () => byId<HTMLInputElement>('transfer-task-dispatch-advisor');
const submitTransfer = () => byId<HTMLButtonElement>('transfer-task-submit');

async function openActions(origin: 'card' | 'drawer') {
  if (origin === 'drawer' && !query('task-detail-drawer')) await click(card(inboxTask));
  const triggerId = origin === 'card' ? cardMenu(inboxTask) : 'drawer-overflow-menu';
  await click(triggerId);
  return byId<HTMLButtonElement>(triggerId);
}

describe('task actions', () => {
  it.each(['top bar', 'Ctrl+K'] as const)('replaces the command palette opened via %s with the new-task dialog', async (entry) => {
    if (entry === 'top bar') {
      await click('command-palette-trigger');
    } else {
      await press(document.body, 'k', { ctrlKey: true });
      await press(byId('command-palette-input'), 'k', { ctrlKey: true });
      expect(query('command-palette')).toBeNull();
      await press(document.body, 'k', { ctrlKey: true });
    }
    expect(query('command-palette')).not.toBeNull();
    await click('command-item-action-new-task');
    expect(query('command-palette')).toBeNull();
    expect(query('new-task-modal')).not.toBeNull();
  });

  it('blocks command and task creation while keeping an unsaved drawer title', async () => {
    await click(card(inboxTask));
    const title = byId<HTMLTextAreaElement>('drawer-title-input');
    const draft = 'Keep this draft title';
    await act(() => {
      title.focus();
      Reflect.set(HTMLTextAreaElement.prototype, 'value', draft, title);
      title.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(query('drawer-save-button')).not.toBeNull();

    await press(title, 'k', { ctrlKey: true });
    expect(query('command-palette')).toBeNull();
    expect(document.activeElement).toBe(title);
    await click('command-palette-trigger');
    expect(query('command-palette')).toBeNull();
    await click('topbar-new-task');
    expect(query('new-task-modal')).toBeNull();
    expect(title.value).toBe(draft);
    expect(query('drawer-save-button')).not.toBeNull();
    expect(apiClient.updateTask).not.toHaveBeenCalled();
  });

  it('keeps About as the only modal after keyboard activation of the top-bar command button', async () => {
    await click('command-palette-trigger');
    await click('command-item-action-shortcuts-about');
    const about = byId('shortcuts-about-modal');
    const commands = byId<HTMLButtonElement>('command-palette-trigger');
    await act(() => {
      commands.focus();
      // Model the activation click Chromium sends for Space on a focused button.
      commands.click();
    });
    expect(query('command-palette')).toBeNull();
    expect(Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]'))).toEqual([about]);
  });

  it('blocks palette task creation when a notification opens a task detail drawer', async () => {
    await click('command-palette-trigger');
    await act(() => useAppStore.getState().handleNotificationTarget({ workspaceId: source.id, taskId: inboxTask.id }));
    const drawer = byId('task-detail-drawer');

    await click('command-item-action-new-task');
    expect(query('command-palette')).toBeNull();
    expect(query('new-task-modal')).toBeNull();
    expect(query('task-detail-drawer')).toBe(drawer);
  });

  it.each(['terminal', 'transfer'] as const)('keeps unsaved review text until the user confirms leaving for %s', async (destination) => {
    const workspace = makeWorkspace(source.id, true);
    const task = { ...makeTask('review-draft', workspace.id, 'review'), assignedPaneId: workspace.panes[0]!.id };
    await act(() => useAppStore.setState({ activeWorkspace: workspace, tasks: [task] }));
    await click(`task-quick-verdict-${task.id}`);
    const summary = byId<HTMLTextAreaElement>('review-summary-input');
    expect(document.activeElement).toBe(summary);
    await act(() => {
      Reflect.set(HTMLTextAreaElement.prototype, 'value', 'Keep this review draft', summary);
      summary.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const leave = async () => {
      if (destination === 'terminal') await click('drawer-header-jump-pane');
      else {
        await click('drawer-overflow-menu');
        await clickMenuItem('transfer');
      }
    };
    await leave();
    expect(query('confirm-dialog')).not.toBeNull();
    expect(query('transfer-task-modal')).toBeNull();
    expect(useAppStore.getState().activeView).toBe('board');
    await click('confirm-dialog-cancel');
    expect(summary.value).toBe('Keep this review draft');
    await leave();
    await click('confirm-dialog-confirm');
    if (destination === 'terminal') {
      expect(useAppStore.getState().activeView).toBe('panes');
      expect(query('task-detail-drawer')).toBeNull();
    } else {
      expect(byId('transfer-task-modal').textContent).toContain(task.title);
      await click('transfer-task-cancel');
      expect(byId<HTMLTextAreaElement>('review-summary-input').value).toBe('');
    }
  });

  it('distinguishes pending, unavailable and loaded activity and retries without closing the task', async () => {
    const pending = Promise.withResolvers<TaskDetailResponse>();
    vi.mocked(apiClient.getTaskDetail).mockReturnValueOnce(pending.promise).mockResolvedValueOnce({
      task: inboxTask, handoffs: [], events: [{
        id: 'saved', taskId: inboxTask.id, workspaceId: source.id, type: 'comment',
        actor: 'human', summary: 'Recorded handover notes', createdAt: timestamp,
      }],
    });
    await click(card(inboxTask));
    await act(() => drawerTab('activity').click());
    const drawer = byId('task-detail-drawer');
    expect(drawer.textContent).toContain(translate('en', 'common.loading'));
    expect(drawer.textContent).not.toContain(translate('en', 'board.drawer.activityEmpty'));
    await act(() => pending.reject(new Error('Offline')));
    const error = drawer.querySelector('[role="alert"]');
    expect(error?.textContent).toContain(translate('en', 'board.drawer.activityFailed'));
    // 重试键是 Notice 的 action，在播报区外
    await act(() => error!.closest('[data-tone]')!.querySelector('button')!.click());
    expect(drawer.querySelector('ol')?.textContent).toContain('Recorded handover notes');
    expect(drawer.querySelector('[role="alert"]')).toBeNull();
  });

  it('archives only the successful patrol findings and retries only the ones left visible', async () => {
    const accepted: Task = { ...makeTask('accepted'), source: 'patrol' };
    const retry: Task = { ...makeTask('retry'), source: 'patrol' };
    await act(() => useAppStore.setState({ tasks: [accepted, retry] }));
    vi.mocked(apiClient.updateTask)
      .mockResolvedValueOnce({ task: { ...accepted, archived: true } })
      .mockRejectedValueOnce(new Error('Offline'));
    await click('board-ack-all-patrols');
    expect(query('patrol-finding-accepted')).toBeNull();
    expect(query('patrol-finding-retry')).not.toBeNull();
    expect(useAppStore.getState().pushToast).toHaveBeenCalledWith({
      title: translate('en', 'board.patrol.ackIncomplete', { count: 1, total: 2 }), tone: 'warning',
    });
    await click('board-ack-all-patrols');
    expect(apiClient.updateTask).toHaveBeenCalledTimes(3);
    expect(apiClient.updateTask).toHaveBeenLastCalledWith(source.id, retry.id, { archived: true });
    expect(query('inbox-patrol-section')).toBeNull();
  });

  it('restores an archived task from archive view back to its original lane', async () => {
    const archived = { ...inboxTask, archived: true };
    await act(() => useAppStore.setState({ tasks: [archived] }));
    await clickViewTab('archive');
    expect(byId('board-archive-view').contains(byId(`archive-row-${archived.id}`))).toBe(true);
    await click(`archive-row-restore-${archived.id}`);
    expect(apiClient.updateTask).toHaveBeenCalledExactlyOnceWith(source.id, archived.id, { archived: false });
    await clickViewTab('board');
    expect(byId('kanban-col-inbox').contains(byId(card(archived)))).toBe(true);
  });

  it('keeps the active card body and anchored menu independently operable and opens detail drawer from archive rows without nested buttons', async () => {
    const trigger = byId<HTMLButtonElement>(cardMenu(inboxTask));
    expect(trigger.parentElement?.closest('button, [role="button"]')).toBeNull();
    expect(trigger.getAttribute('aria-label')).toBe(`Actions for ${inboxTask.title}`);
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(120, 40, 24, 24));

    await act(() => trigger.focus());
    await press(trigger, 'ArrowDown');
    const menu = document.getElementById(trigger.getAttribute('aria-controls')!);
    expect(menu?.parentElement).toBe(document.body);
    expect(menu?.style.top).toBe('68px');
    expect(document.activeElement).toBe(menuItem('transfer'));
    await press(menuItem('transfer'), 'ArrowDown');
    expect(document.activeElement).toBe(menuItem('archive'));
    await press(menuItem('archive'), 'End');
    expect(document.activeElement).toBe(menuItem('delete'));
    expect(query('task-detail-drawer')).toBeNull();
    await press(menuItem('delete'), 'Escape');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);

    const titleButton = byId(card(inboxTask)).querySelector('h4 button');
    expect(titleButton?.textContent).toBe(inboxTask.title);
    await act(() => titleButton!.click());
    expect(query('task-detail-drawer')).not.toBeNull();
    expect(useAppStore.getState().selectedTaskId).toBe(inboxTask.id);
    await act(() => useAppStore.setState({ selectedTaskId: null }));

    // In Archive view, the row open trigger and quick restore button are independent sibling buttons
    await clickViewTab('archive');
    const openBtn = byId<HTMLButtonElement>(`archive-row-open-${doneTask.id}`);
    const restoreBtn = byId<HTMLButtonElement>(`archive-row-restore-${doneTask.id}`);
    expect(openBtn.contains(restoreBtn)).toBe(false);
    expect(restoreBtn.contains(openBtn)).toBe(false);
    await act(() => openBtn.click());
    expect(query('task-detail-drawer')).not.toBeNull();
    expect(useAppStore.getState().selectedTaskId).toBe(doneTask.id);
  });

  it('omits transfer without another workspace and restores drawer menu focus on Escape', async () => {
    await act(() => useAppStore.setState({ workspaces: [source] }));
    await openActions('card');
    expect(queryMenuItem('transfer')).toBeNull();
    expect(queryMenuItem('delete')).not.toBeNull();
    await press(menuItem('archive'), 'Escape');

    const drawerTrigger = await openActions('drawer');
    expect(queryMenuItem('transfer')).toBeNull();
    expect(document.querySelector('[role="menu"]')?.textContent).toContain('Copy task ID');
    await press(menuItem('archive'), 'Escape');
    expect(document.activeElement).toBe(drawerTrigger);
    expect(query('task-detail-drawer')).not.toBeNull();
    // 键盘回焦到触发键会弹出它的提示：第一下 Esc 只收起提示，抽屉留着；再按一下才关抽屉
    await dismissTriggerTooltip(drawerTrigger);
    await press(drawerTrigger, 'Escape');
    expect(query('task-detail-drawer')).toBeNull();
  });

  it('archives from the active card and restores from the archive row', async () => {
    await openActions('card');
    await clickMenuItem('archive');
    expect(apiClient.updateTask).toHaveBeenCalledWith(source.id, inboxTask.id, { archived: true });
    // 卡片先在原地显示「已归档」，停留结束才离开看板（docs/board-interaction.md）
    expect(byId(`task-card-settled-${inboxTask.id}`).textContent).toBe(translate('en', 'board.archived'));
    await act(() => new Promise((resolve) => setTimeout(resolve, BOARD_MOTION.holdMs + 20)));
    expect(query(card(inboxTask))).toBeNull();
    await clickViewTab('archive');
    expect(byId(`archive-row-${inboxTask.id}`)).toBeTruthy();
    await click(`archive-row-restore-${inboxTask.id}`);
    expect(apiClient.updateTask).toHaveBeenLastCalledWith(source.id, inboxTask.id, { archived: false });
    expect(query('task-detail-drawer')).toBeNull();
    await clickViewTab('board');
    expect(query(card(inboxTask))).not.toBeNull();
  });

  it.each(['card', 'drawer'] as const)('confirms deletion from the %s and returns focus on cancel', async (origin) => {
    const trigger = await openActions(origin);
    await clickMenuItem('delete');
    const confirmation = byId('confirm-dialog');
    expect(confirmation.parentElement).toBe(document.body);
    await click('topbar-new-task');
    expect(query('new-task-modal')).toBeNull();
    expect(confirmation.textContent).toContain(inboxTask.title);
    expect(apiClient.deleteTask).not.toHaveBeenCalled();
    const cancel = byId('confirm-dialog-cancel');
    const confirm = byId('confirm-dialog-confirm');
    expect(document.activeElement).toBe(cancel);
    await act(() => confirm.focus());
    await press(confirm, 'Tab');
    expect(document.activeElement).toBe(confirmation.querySelector('button'));

    if (origin === 'card') await click('confirm-dialog-cancel');
    else await press(cancel, 'Escape');
    expect(query('confirm-dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(query(card(inboxTask))).not.toBeNull();
    expect(apiClient.deleteTask).not.toHaveBeenCalled();

    if (origin === 'drawer') {
      await dismissTriggerTooltip(trigger);
      await press(trigger, 'Escape');
    }
    await click('topbar-new-task');
    expect(query('new-task-modal')).not.toBeNull();
    await press(byId('task-desc-input'), 'Escape');

    await openActions(origin);
    await clickMenuItem('delete');
    await click('confirm-dialog-confirm');
    expect(apiClient.deleteTask).toHaveBeenCalledExactlyOnceWith(source.id, inboxTask.id);
    expect(query(card(inboxTask))).toBeNull();
    expect(query('confirm-dialog')).toBeNull();
    expect(query('task-detail-drawer')).toBeNull();
    expect(document.activeElement).toBe(byId('board-filter-trigger'));
  });
});

describe('board motion', () => {
  const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const lane = (task: Task) => byId(card(task)).closest('section')?.getAttribute('data-testid');
  const setStatus = (status: Task['status'], minute: number) =>
    act(() =>
      useAppStore.setState({
        tasks: [{ ...inboxTask, status, updatedAt: `2026-12-11T00:${String(minute).padStart(2, '0')}:00.000Z` }, doneTask],
      }),
    );

  it('shows a new status in place, moves the card after the hold, and restarts the hold on another change', async () => {
    await setStatus('active', 1);
    // 原地变化：卡片还在待分配，眉行图形已经换成进行中
    expect(lane(inboxTask)).toBe('kanban-col-inbox');
    expect(byId(`task-status-glyph-${inboxTask.id}`).getAttribute('data-shape')).toBe('running');
    await wait(BOARD_MOTION.holdMs / 2);
    // 停留期间又变了：重新计时，卡片仍在原列
    await setStatus('review', 2);
    await wait(BOARD_MOTION.holdMs / 2 + 100);
    expect(lane(inboxTask)).toBe('kanban-col-inbox');
    await wait(BOARD_MOTION.holdMs / 2 + 100);
    expect(lane(inboxTask)).toBe('kanban-col-review');
    expect(byId('kanban-col-review').textContent).toContain(inboxTask.title);
  });

  it('times each held card on its own: another card changing does not delay it', async () => {
    const other = makeTask('other');
    const set = (first: Task['status'], second: Task['status']) =>
      act(() => useAppStore.setState({ tasks: [{ ...inboxTask, status: first }, { ...other, status: second }, doneTask] }));
    await set('inbox', 'inbox');
    await set('active', 'inbox');
    await wait(BOARD_MOTION.holdMs * 0.6);
    await set('active', 'review');
    await wait(BOARD_MOTION.holdMs * 0.4 + 100);
    expect(lane(inboxTask)).toBe('kanban-col-active');
    expect(lane(other)).toBe('kanban-col-inbox');
    await wait(BOARD_MOTION.holdMs * 0.6 + 100);
    expect(lane(other)).toBe('kanban-col-review');
  });

  it('counts a task that finishes while the archive view is open (no card on the board to fly)', async () => {
    const archiveTab = () =>
      [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.id.endsWith('-tab-archive'))!;
    const archiveCount = () => archiveTab().querySelector('[data-segmented-count]')?.textContent;
    expect(archiveCount()).toBe('1');
    await act(() => archiveTab().click());
    await setStatus('done', 1);
    await wait(BOARD_MOTION.holdMs + 100);
    expect(archiveCount()).toBe('2');
  });

  it('disables dispatching a patrol finding once it has really left the inbox, even while it is still held in place', async () => {
    const finding: Task = { ...makeTask('finding', advisorTarget.id), source: 'patrol' };
    await act(() =>
      useAppStore.setState({ activeWorkspaceId: advisorTarget.id, activeWorkspace: advisorTarget, tasks: [finding] }),
    );
    expect(byId<HTMLButtonElement>(`task-quick-dispatch-${finding.id}`).disabled).toBe(false);
    // 在等你分拣：顶部画强调色条（D41）
    expect(byId(`task-card-${finding.id}`).dataset.attention).toBe('true');
    await act(() => useAppStore.setState({ tasks: [{ ...finding, status: 'active' }] }));
    // 停留期间卡片还在巡检分区，但已经派出去了：原地换成进行中，不能再派一次
    expect(byId(`patrol-finding-${finding.id}`)).toBeTruthy();
    expect(query(`task-quick-dispatch-${finding.id}`)).toBeNull();
    expect(byId(`task-card-${finding.id}`).dataset.attention).toBeUndefined();
  });
});

describe('task transfer', () => {
  it.each(['card', 'drawer'] as const)('uses the same focus-managed dialog and routes the %s transfer', async (origin) => {
    const trigger = await openActions(origin);
    await clickMenuItem('transfer');
    const modal = byId('transfer-task-modal');
    expect(modal.getAttribute('role')).toBe('dialog');
    expect(modal.getAttribute('aria-modal')).toBe('true');
    expect(modal.getAttribute('aria-labelledby') && document.getElementById(modal.getAttribute('aria-labelledby')!)?.textContent)
      .toBe(translate('en', 'board.transferTask.title'));
    expect(modal.parentElement).toBe(document.body);
    await click('topbar-new-task');
    expect(query('new-task-modal')).toBeNull();
    expect(await transferTargetOptions()).toEqual([advisorTarget.id, queueTarget.id]);
    expect(selector().labels?.[0]?.textContent).toBe('Target workspace');
    expect(dispatchAdvisor().checked).toBe(true);
    expect(dispatchAdvisor().disabled).toBe(false);
    expect(document.activeElement).toBe(selector());
    // 焦点困在弹窗里：头部的关闭键是第一个可聚焦元素，提交键是最后一个
    const closeButton = modal.querySelector<HTMLButtonElement>(`[data-dialog-header] button[aria-label="${translate('en', 'common.close')}"]`)!;
    await act(() => closeButton.focus());
    await press(closeButton, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(submitTransfer());
    await press(submitTransfer(), 'Tab');
    expect(document.activeElement).toBe(closeButton);
    await press(selector(), 'Escape');
    expect(query('transfer-task-modal')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(apiClient.transferTask).not.toHaveBeenCalled();

    await openActions(origin);
    await clickMenuItem('transfer');
    const target = origin === 'card' ? advisorTarget : queueTarget;
    if (origin === 'drawer') {
      await chooseTransferTarget(target.id);
      expect(dispatchAdvisor().checked).toBe(false);
      expect(dispatchAdvisor().disabled).toBe(true);
      const hint = document.getElementById(dispatchAdvisor().getAttribute('aria-describedby')!);
      expect(hint?.textContent).toBe('The selected workspace has no Advisor pane.');
    }
    await click('transfer-task-submit');
    expect(apiClient.transferTask).toHaveBeenCalledExactlyOnceWith(source.id, inboxTask.id, {
      targetWorkspaceId: target.id,
      dispatchToAdvisor: origin === 'card',
    });
    expect(query(card(inboxTask))).toBeNull();
    expect(query('transfer-task-modal')).toBeNull();
    expect(useAppStore.getState().activeWorkspaceId).toBe(source.id);
  });

  it.each(['dirty', 'ahead', 'in_use', 'unverifiable'] as const)('localizes a %s conflict and preserves the source task', async (reason) => {
    await act(() => useAppStore.setState({ locale: 'zh-CN' }));
    const request = Promise.withResolvers<TransferTaskResponse>();
    vi.mocked(apiClient.transferTask).mockReturnValueOnce(request.promise);
    await openActions('card');
    await clickMenuItem('transfer');
    await click('transfer-task-submit');
    expect(submitTransfer().disabled).toBe(true);
    expect(dispatchAdvisor().disabled).toBe(true);
    expect(selector().disabled).toBe(true);
    const form = submitTransfer().form!;
    await press(form, 'Escape');
    expect(query('transfer-task-modal')).not.toBeNull();
    await act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(apiClient.transferTask).toHaveBeenCalledTimes(1);

    await act(() => request.reject(new ApiClientError(409, 'TASK_TRANSFER_HAS_CODE_CHANGES', 'Backend conflict', { reason })));
    expect(byId('transfer-task-modal').querySelector('[role="alert"]')?.textContent)
      .toBe(translate('zh-CN', `board.transferTask.error.${reason}`));
    expect(selector().dataset.value).toBe(advisorTarget.id);
    expect(dispatchAdvisor().checked).toBe(true);
    expect(submitTransfer().disabled).toBe(false);
    expect(document.activeElement).toBe(submitTransfer());
    expect(query(card(inboxTask))).not.toBeNull();
  });

  it('keeps a new workspace’s transfer dialog open when the previous workspace’s request completes', async () => {
    const pending = Promise.withResolvers<TransferTaskResponse>();
    vi.mocked(apiClient.transferTask).mockReturnValueOnce(pending.promise);
    await openActions('card');
    await clickMenuItem('transfer');
    await click('transfer-task-submit');

    await act(() => useAppStore.setState({ activeWorkspaceId: advisorTarget.id, loadingSnapshot: true }));
    expect(query('transfer-task-modal')).toBeNull();
    expect(query(cardMenu(inboxTask))).toBeNull();
    const nextTask = makeTask('next-task', advisorTarget.id);
    await act(() => useAppStore.setState({ activeWorkspace: advisorTarget, tasks: [nextTask], loadingSnapshot: false }));
    await click(cardMenu(nextTask));
    await clickMenuItem('transfer');
    expect(selector().dataset.value).toBe(source.id);

    await act(() => pending.resolve({
      task: makeTask('transferred-inbox', advisorTarget.id),
      deletedSourceTaskId: inboxTask.id,
    }));
    expect(byId('transfer-task-modal').textContent).toContain(nextTask.title);
    expect(selector().dataset.value).toBe(source.id);
    await click('transfer-task-submit');
    expect(apiClient.transferTask).toHaveBeenNthCalledWith(1, source.id, inboxTask.id, {
      targetWorkspaceId: advisorTarget.id, dispatchToAdvisor: true,
    });
    expect(apiClient.transferTask).toHaveBeenNthCalledWith(2, advisorTarget.id, nextTask.id, {
      targetWorkspaceId: source.id, dispatchToAdvisor: false,
    });
  });
});

describe('board review escalations', () => {
  function makeEscalation(task: Task): Alert {
    return {
      id: `escalation-${task.id}`,
      workspaceId: task.workspaceId,
      kind: 'review_escalated',
      severity: 'warning',
      title: `Review escalated for ${task.title}`,
      message: '',
      taskId: task.id,
      acknowledged: false,
      createdAt: timestamp,
    };
  }

  const archivedTask = { ...makeTask('archived', source.id, 'active'), archived: true };

  it.each([
    { state: 'done', task: doneTask, tasks: [doneTask] },
    { state: 'archived', task: archivedTask, tasks: [archivedTask] },
    { state: 'missing', task: inboxTask, tasks: [] },
  ])('hides an escalation for a $state task', async ({ task, tasks }) => {
    await act(() => useAppStore.setState({ tasks, alerts: [makeEscalation(task)] }));
    expect(query('board-alerts-banner')).toBeNull();
  });

  it('hides the previous workspace’s escalation when switching starts', async () => {
    const alert = makeEscalation(inboxTask);
    await act(() => useAppStore.setState({ alerts: [alert] }));
    expect(byId('board-alerts-banner').textContent).toContain(alert.title);

    await act(() => useAppStore.setState({ activeWorkspaceId: advisorTarget.id, loadingSnapshot: true }));
    expect(query('kanban-board')).not.toBeNull();
    expect(query('board-alerts-banner')).toBeNull();
  });

  it('hides escalations when either the alert or task belongs to a different workspace', async () => {
    const staleTask = makeTask('stale', advisorTarget.id, 'active');
    await act(() => useAppStore.setState({
      tasks: [inboxTask, staleTask],
      alerts: [
        { ...makeEscalation(inboxTask), workspaceId: advisorTarget.id },
        { ...makeEscalation(staleTask), workspaceId: source.id },
      ],
    }));
    expect(query('board-alerts-banner')).toBeNull();
  });

  it('shows active and review escalations in alert order and hides them on WebSocket acknowledgement', async () => {
    const activeTask = makeTask('active', source.id, 'active');
    const reviewTask = makeTask('review', source.id, 'review');
    const tasks = [activeTask, reviewTask];
    const alerts = [makeEscalation(reviewTask), makeEscalation(activeTask)];
    const acknowledgedAt = '2026-11-27T00:01:00.000Z';
    await act(() => useAppStore.setState({ tasks, alerts }));

    for (const alert of alerts) {
      expect(byId('board-alerts-banner').textContent).toContain(alert.title);
      await act(() => useAppStore.getState().handleWsEvent({
        type: 'alert:updated',
        workspaceId: source.id,
        alert: { ...alert, acknowledged: true, acknowledgedAt },
        ts: acknowledgedAt,
      }));
    }

    expect(query('board-alerts-banner')).toBeNull();
    for (const task of tasks) {
      expect(query(card(task))).not.toBeNull();
      expect(getTask(source.id, task.id).status).toBe(task.status);
    }
  });

  it('keeps the newest 100 alerts when an older task alert is acknowledged', async () => {
    const reviewTask = makeTask('review', source.id, 'review');
    const escalation = makeEscalation(reviewTask);
    const older = {
      ...makeEscalation(doneTask), kind: 'merge_ready' as const, createdAt: '2026-11-26T00:00:00.000Z',
    };
    const acknowledgedAt = '2026-11-28T00:00:00.000Z';
    const newer = Array.from({ length: 99 }, (_, index) => ({
      ...older,
      id: `acknowledged-${index}`,
      acknowledged: true,
      acknowledgedAt,
      createdAt: new Date(Date.parse(timestamp) + (99 - index) * 1000).toISOString(),
    }));
    await act(() => useAppStore.setState({ tasks: [reviewTask, doneTask], alerts: [...newer, escalation] }));
    expect(byId('alerts-count').textContent).toBe('1');
    expect(byId('board-alerts-banner').textContent).toContain(escalation.title);

    await act(() => useAppStore.getState().handleWsEvent({
      type: 'alert:updated',
      workspaceId: source.id,
      alert: { ...older, acknowledged: true, acknowledgedAt },
      ts: acknowledgedAt,
    }));

    expect(useAppStore.getState().alerts).toEqual([...newer, escalation]);
    expect(byId('alerts-count').textContent).toBe('1');
    expect(byId('board-alerts-banner').textContent).toContain(escalation.title);
  });
});

describe('pending Merge Gate finalization', () => {
  it.each(['drawer', 'quick merge'] as const)('retries the original squash from %s', async (entry) => {
    const task: Task = {
      ...makeTask('pending-merge', source.id, 'ready'), branchName: '24h/squash-task',
    };
    const headSha = 'a'.repeat(40);
    const targetSha = 'b'.repeat(40);
    const preview: MergePreview = {
      taskId: task.id, workspaceId: source.id, sourceBranch: task.branchName!, targetBranch: 'main',
      worktreePath: '/tmp/squash-task', headSha, targetSha, shaMatchesVerification: false,
      shaMatchesReview: true, verificationOptional: false, canMerge: true,
      pendingFinalizationStrategy: 'squash', hasWorktreeChanges: false, hasMainRepoChanges: true,
      aheadCount: 0, behindCount: 0, canFastForward: false, conflictFiles: [],
      mergeAuthority: 'human', diffStat: '', filesChanged: [], warnings: ['Git merge already completed locally.'],
    };
    const mergedTask: Task = { ...task, status: 'done', mergedSha: targetSha };
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({ preview });
    const mergeTask = vi.spyOn(apiClient, 'mergeTask').mockResolvedValue({ task: mergedTask, result: {
      ok: true, taskId: task.id, mergedSha: targetSha, headSha, targetBranch: 'main',
      strategy: 'squash', pushed: false, worktreeCleaned: true, mergedAt: timestamp,
    } });
    await act(() => useAppStore.setState({ tasks: [task] }));

    if (entry === 'drawer') {
      await click(card(task));
      await act(() => drawerTab('changes').click());
      await click('refresh-merge-preview');
      const approve = byId<HTMLButtonElement>('merge-approve-start');
      expect(approve.disabled).toBe(false);
      expect(approve.textContent).toContain('Squash into One Commit & Merge');
      await click('merge-approve-start');
      await click('confirm-merge-button');
      expect(byId('merge-gate-merged-banner')).toBeTruthy();
      expect(getTask(source.id, task.id).status).toBe('done');
    } else {
      await click(`task-quick-merge-${task.id}`);
      const confirm = byId<HTMLButtonElement>(`task-confirm-merge-${task.id}`);
      expect(confirm.disabled).toBe(false);
      expect(confirm.textContent).toContain(headSha.slice(0, 7));
      await click(`task-confirm-merge-${task.id}`);
      expect(query('task-detail-drawer')).toBeNull();
    }
    expect(mergeTask).toHaveBeenCalledExactlyOnceWith(source.id, task.id, expect.objectContaining({
      expectedHeadSha: headSha, strategy: 'squash', confirmHumanApproval: true, cleanupWorktree: true,
    }));
    expect(useAppStore.getState().pushToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'success' }));
  });
});

describe('cross-workspace alerts bell, dual-review dispatch/progress, and MergeGateCard cleanup default', () => {
  it('reflects cross-workspace unacknowledged alerts on the global bell and allows acking from AlertsPopover without polluting the current board', async () => {
    const bgAlert: Alert = {
      id: 'al-other-ws',
      workspaceId: advisorTarget.id,
      kind: 'review_escalated',
      severity: 'warning',
      title: 'Other WS Escalated',
      message: 'Review round cap hit in advisor workspace',
      taskId: 'bg-task-1',
      acknowledged: false,
      createdAt: '2026-11-27T00:02:00.000Z',
    };
    const ackSpy = vi.spyOn(apiClient, 'ackAlert').mockResolvedValue({
      alert: { ...bgAlert, acknowledged: true, acknowledgedAt: '2026-11-27T00:03:00.000Z' },
    });

    expect(query('alerts-count')).toBeNull();
    await act(() =>
      useAppStore.getState().handleWsEvent({
        type: 'alert:created',
        workspaceId: advisorTarget.id,
        alert: bgAlert,
        ts: bgAlert.createdAt,
      }),
    );

    // Global bell badge reflects unread alert from another workspace, while active board banner stays clean
    expect(byId('alerts-count').textContent).toBe('1');
    expect(query('board-alerts-banner')).toBeNull();
    expect(useAppStore.getState().alerts).toEqual([]);

    // Opening AlertsPopover surfaces the cross-workspace alert with workspace label and Ack button
    await click('alerts-button');
    const popover = byId('alerts-popover');
    expect(popover.textContent).toContain('Other WS Escalated');
    expect(popover.textContent).toContain(advisorTarget.name);

    const ackButton = Array.from(popover.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === translate('en', 'alerts.ack'),
    );
    expect(ackButton).toBeTruthy();
    await act(() => ackButton!.click());

    expect(ackSpy).toHaveBeenCalledExactlyOnceWith(advisorTarget.id, bgAlert.id);
    expect(query('alerts-count')).toBeNull();
  });

  it.each(['inbox', 'patrol', 'review'] as const)('holds the %s handoff across repeated card clicks, board remounts and drawer entry until every recipient settles', async (entry) => {
    const workspace = makeWorkspace(source.id, true);
    const advisor = workspace.panes[0]!;
    const dev = { ...advisor, id: 'p-dev', role: 'dev' as const, name: 'Dev', order: 1 };
    const reviewers = ['p-rev-a', 'p-rev-b'].map((id, index) => ({
      ...advisor, id, role: 'review' as const, name: id, order: index + 2,
    }));
    const reviewing = entry === 'review';
    const target: Task = {
      ...makeTask(`hold-${entry}`, source.id, reviewing ? 'active' : 'inbox'),
      source: entry === 'patrol' ? 'patrol' : 'manual',
    };
    const other = makeTask('independent');
    const recipients = reviewing ? reviewers.map((reviewer) => reviewer.id) : [advisor.id];
    const pending = Promise.withResolvers<boolean>();
    const handoff = vi.fn<typeof initialState.handoffTask>(async (id, request) => {
      if (id === target.id && request.toPaneId === recipients.at(-1)) return pending.promise;
      if (id === target.id && reviewing) throw new Error('First reviewer disconnected');
      return true;
    });
    await act(() => useAppStore.setState({
      activeWorkspace: { ...workspace, panes: [advisor, dev, ...reviewers] },
      tasks: [target, other], handoffTask: handoff,
    }));
    const buttonId = `task-quick-${reviewing ? 'review' : 'dispatch'}-${target.id}`;
    const button = () => byId<HTMLButtonElement>(buttonId);
    const sentToTarget = () => handoff.mock.calls.filter(([id]) => id === target.id).map(([, request]) => request.toPaneId);
    try {
      await act(() => { button().click(); button().click(); });
      expect(sentToTarget()).toEqual(recipients);
      expect(button().disabled).toBe(true);
      expect(button().getAttribute('aria-busy')).toBe('true');
      expect(button().textContent).toContain(translate('en', 'board.card.handoffPending'));
      await click(`task-quick-dispatch-${other.id}`);
      expect(handoff.mock.calls.filter(([id]) => id === other.id)).toHaveLength(1);

      await act(() => useAppStore.setState({ activeView: 'panes' }));
      await act(() => useAppStore.setState({ activeView: 'board' }));
      expect(button().disabled).toBe(true);
      await click(buttonId);
      if (entry === 'patrol') await act(() => byId(`patrol-finding-${target.id}`).querySelector('button')!.click());
      else await click(card(target));
      const drawerAction = reviewing ? 'task-handoff-review' : 'task-dispatch-dev';
      expect(byId<HTMLButtonElement>(drawerAction).disabled).toBe(true);
      await click(drawerAction);
      expect(sentToTarget()).toEqual(recipients);
      await click('close-task-drawer');
    } finally {
      await act(() => pending.resolve(false));
    }
    expect(button().disabled).toBe(false);
    await click(buttonId);
    expect(sentToTarget()).toEqual([...recipients, ...recipients]);
  });

  it('dispatches quick review to all review panes from both TaskCard and TaskDetailDrawer and renders 1/2 pending until dual consensus', async () => {
    const dualWorkspace: WorkspaceConfig = {
      ...source,
      reviewMode: 'advisor_synthesizes',
      panes: [
        { id: 'p-dev', workspaceId: source.id, role: 'dev', name: 'Dev', order: 0, adapterId: 'omp', permissionScope: 'workspace-write', autoRestart: false, persistent: true },
        { id: 'p-rev-a', workspaceId: source.id, role: 'review', name: 'Review A', order: 1, adapterId: 'omp', permissionScope: 'read-only', autoRestart: false, persistent: true },
        { id: 'p-rev-b', workspaceId: source.id, role: 'review', name: 'Review B', order: 2, adapterId: 'agy', permissionScope: 'read-only', autoRestart: false, persistent: true },
      ],
    };
    const activeTask = makeTask('dual-active', source.id, 'active');
    const partialReviewTask: Task = {
      ...makeTask('dual-review', source.id, 'review'),
      reviewRound: 1,
      reviewVerdicts: [
        {
          round: 1,
          reviewerPaneId: 'p-rev-a',
          decision: 'approved',
          summary: 'Review A approved',
          createdAt: timestamp,
        },
      ],
    };
    const handoffTaskMock = vi.fn().mockResolvedValue(true);

    await act(() =>
      useAppStore.setState({
        activeWorkspace: dualWorkspace,
        activeWorkspaceId: dualWorkspace.id,
        workspaces: [dualWorkspace, advisorTarget],
        tasks: [activeTask, partialReviewTask],
        handoffTask: handoffTaskMock,
      }),
    );

    // 1. TaskCard shows 1/2 pending (not ✓ 1/1 green) for single approval in a dual-review workspace
    const verdictChip = byId('task-card-verdicts');
    expect(verdictChip.textContent).toBe('1/2 pending');
    expect(verdictChip.dataset.verdictTone).toBe('info');

    // 2. Quick Review on TaskCard sends review_request to BOTH Review A and Review B
    await click(`task-quick-review-${activeTask.id}`);
    expect(handoffTaskMock).toHaveBeenCalledTimes(2);
    expect(handoffTaskMock.mock.calls.map((c) => c[1].toPaneId)).toEqual(['p-rev-a', 'p-rev-b']);
    expect(handoffTaskMock.mock.calls.every((c) => c[1].kind === 'review_request')).toBe(true);

    // 3. Handoff to Review inside TaskDetailDrawer also sends to BOTH Review A and Review B
    handoffTaskMock.mockClear();
    await click(card(activeTask));
    await click('task-handoff-review');
    expect(handoffTaskMock).toHaveBeenCalledTimes(2);
    expect(handoffTaskMock.mock.calls.map((c) => c[1].toPaneId)).toEqual(['p-rev-a', 'p-rev-b']);

    // 4. Switching workspace reviewMode to 'single' with 2 review panes renders ✓ 1/1 green
    await act(() =>
      useAppStore.setState({
        activeWorkspace: { ...dualWorkspace, reviewMode: 'single' },
      }),
    );
    const singleModeChip = byId('task-card-verdicts');
    expect(singleModeChip.textContent).toBe('1/1 approved');
    expect(singleModeChip.dataset.verdictTone).toBe('ok');

    // 5. R2 review_request handoff on a task with R1 2/2 approvals renders 0/2 pending (NOT stale R1 green)
    const r1ApprovedInR2Task: Task = {
      ...makeTask('dual-review', source.id, 'review'),
      reviewRound: 1,
      verifiedSha: 'sha111',
      reviewVerdicts: [
        {
          round: 1,
          reviewerPaneId: 'p-rev-a',
          decision: 'approved',
          headSha: 'sha111',
          summary: 'R1 A approved',
          createdAt: timestamp,
        },
        {
          round: 1,
          reviewerPaneId: 'p-rev-b',
          decision: 'approved',
          headSha: 'sha111',
          summary: 'R1 B approved',
          createdAt: timestamp,
        },
      ],
    };
    await act(() =>
      useAppStore.setState({
        activeWorkspace: { ...dualWorkspace, reviewMode: 'dual_consensus' },
        tasks: [activeTask, r1ApprovedInR2Task],
        handoffs: [
          {
            id: 'hof-r2-a',
            workspaceId: source.id,
            taskId: r1ApprovedInR2Task.id,
            fromPaneId: 'p-dev',
            fromRole: 'dev',
            toPaneId: 'p-rev-a',
            toRole: 'review',
            kind: 'review_request',
            message: 'Please review R2',
            round: 2,
            maxRounds: 3,
            escalatedToAdvisor: false,
            deliveryStatus: 'delivered',
            respectDraftShield: false,
            createdAt: timestamp,
          },
        ],
      }),
    );
    const r2PendingChip = byId('task-card-verdicts');
    expect(r2PendingChip.textContent).toBe('0/2 pending');
    expect(r2PendingChip.dataset.verdictTone).toBe('info');
  });

  it('defaults MergeGateCard cleanupWorktree switch to true and respects manual toggle off', async () => {
    const task: Task = {
      ...makeTask('cleanup-default', source.id, 'ready'),
      branchName: '24h/cleanup-default',
    };
    const headSha = 'c'.repeat(40);
    const targetSha = 'd'.repeat(40);
    const preview: MergePreview = {
      taskId: task.id, workspaceId: source.id, sourceBranch: task.branchName!, targetBranch: 'main',
      worktreePath: '/tmp/cleanup-default', headSha, targetSha, shaMatchesVerification: true,
      shaMatchesReview: true, verificationOptional: false, canMerge: true,
      hasWorktreeChanges: false, hasMainRepoChanges: false,
      aheadCount: 1, behindCount: 0, canFastForward: false, conflictFiles: [],
      mergeAuthority: 'human', diffStat: '1 file changed', filesChanged: ['a.ts'], warnings: [],
    };
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({ preview });
    const mergeTask = vi.spyOn(apiClient, 'mergeTask').mockResolvedValue({
      task: { ...task, status: 'done', mergedSha: targetSha },
      result: {
        ok: true, taskId: task.id, mergedSha: targetSha, headSha, targetBranch: 'main',
        strategy: 'merge', pushed: false, worktreeCleaned: false, mergedAt: timestamp,
      },
    });
    await act(() => useAppStore.setState({ tasks: [task] }));

    await click(card(task));
    await act(() => drawerTab('changes').click());
    await click('refresh-merge-preview');

    // Open merge options to inspect default cleanupWorktree switch state
    const optionsToggle = Array.from(document.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes(translate('en', 'board.merge.options.button')),
    );
    expect(optionsToggle).toBeTruthy();
    await act(() => optionsToggle!.click());

    const cleanupSwitch = document.getElementById('merge-cleanup-worktree-switch') as HTMLButtonElement | null;
    expect(cleanupSwitch).toBeTruthy();
    expect(cleanupSwitch?.getAttribute('aria-checked')).toBe('true');

    // Toggle off manually and verify mergeTask receives cleanupWorktree: false
    await act(() => cleanupSwitch!.click());
    expect(cleanupSwitch?.getAttribute('aria-checked')).toBe('false');
    await click('merge-approve-start');
    await click('confirm-merge-button');
    expect(mergeTask).toHaveBeenCalledExactlyOnceWith(source.id, task.id, expect.objectContaining({
      expectedHeadSha: headSha,
      cleanupWorktree: false,
    }));
  });

  it('guards TaskDetailDrawer Escape against IME composition and unsaved title/description/conclusion edits', async () => {
    const task = makeTask('esc-guard', source.id, 'active');
    await act(() => useAppStore.setState({ tasks: [task] }));

    // Open drawer and verify IME composing Escape never closes it
    await click(card(task));
    expect(query('task-detail-drawer')).not.toBeNull();
    await act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }));
    });
    expect(query('task-detail-drawer')).not.toBeNull();

    // Dirty title edit: Escape opens discard confirm dialog instead of silently dropping draft
    const titleInput = byId<HTMLTextAreaElement>('drawer-title-input');
    const setTextAreaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(() => {
      setTextAreaValue.call(titleInput, 'Unsaved Title Draft');
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(query('confirm-dialog')).not.toBeNull();
    expect(query('task-detail-drawer')).not.toBeNull();

    // Cancel keeps editing with draft preserved
    await click('confirm-dialog-cancel');
    expect(query('confirm-dialog')).toBeNull();
    expect(byId<HTMLTextAreaElement>('drawer-title-input').value).toBe('Unsaved Title Draft');

    // Revert title, make conclusion dirty -> Escape also prompts confirmation
    await act(() => {
      setTextAreaValue.call(titleInput, task.title);
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const conclusionInput = byId<HTMLTextAreaElement>('task-conclusion-input');
    await act(() => {
      setTextAreaValue.call(conclusionInput, 'Unsaved conclusion draft');
      conclusionInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(query('confirm-dialog')).not.toBeNull();

    // Confirm discard closes drawer cleanly
    await click('confirm-dialog-confirm');
    expect(query('confirm-dialog')).toBeNull();
    expect(query('task-detail-drawer')).toBeNull();

    // Reopen clean drawer -> Escape closes immediately without confirm dialog
    await click(card(task));
    expect(query('task-detail-drawer')).not.toBeNull();
    await act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(query('confirm-dialog')).toBeNull();
    expect(query('task-detail-drawer')).toBeNull();
  });

  it('does not trigger conclusion onBlur autosave or overwrite title/description drafts when ConfirmDialog steals focus on Escape', async () => {
    const task: Task = {
      ...makeTask('esc-blur-guard', source.id, 'active'),
      title: 'Original Title',
      description: 'Original Description',
      conclusion: 'Original Conclusion',
    };
    const updateTaskSpy = vi.spyOn(apiClient, 'updateTask').mockImplementation(async (_wid, _tid, patch) => ({
      task: {
        ...task,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.conclusion !== undefined ? { conclusion: patch.conclusion ?? undefined } : {}),
      },
    }));
    const setTextAreaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(() => useAppStore.setState({ tasks: [task] }));

    // Case 1: Focus conclusion input, edit it, press Escape -> ConfirmDialog steals focus -> Discard & Close must NOT call updateTask
    await click(card(task));
    const conclusion1 = byId<HTMLTextAreaElement>('task-conclusion-input');
    await act(() => {
      conclusion1.focus();
      setTextAreaValue.call(conclusion1, 'Should Be Discarded');
      conclusion1.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.activeElement).toBe(conclusion1);
    await act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(query('confirm-dialog')).not.toBeNull();
    expect(updateTaskSpy).not.toHaveBeenCalled();

    await click('confirm-dialog-confirm');
    expect(query('confirm-dialog')).toBeNull();
    expect(query('task-detail-drawer')).toBeNull();
    expect(updateTaskSpy).not.toHaveBeenCalled();

    // Case 2: Edit title + description + focused conclusion, press Escape -> Keep Editing preserves ALL 3 drafts with 0 updateTask calls
    await click(card(task));
    const title2 = byId<HTMLTextAreaElement>('drawer-title-input');
    const desc2 = byId<HTMLTextAreaElement>('drawer-desc-input');
    const conclusion2 = byId<HTMLTextAreaElement>('task-conclusion-input');
    await act(() => {
      setTextAreaValue.call(title2, 'Draft Title Kept');
      title2.dispatchEvent(new Event('input', { bubbles: true }));
      setTextAreaValue.call(desc2, 'Draft Desc Kept');
      desc2.dispatchEvent(new Event('input', { bubbles: true }));
      conclusion2.focus();
      setTextAreaValue.call(conclusion2, 'Draft Conclusion Kept');
      conclusion2.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.activeElement).toBe(conclusion2);

    await act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(query('confirm-dialog')).not.toBeNull();
    expect(updateTaskSpy).not.toHaveBeenCalled();

    await click('confirm-dialog-cancel');
    expect(query('confirm-dialog')).toBeNull();
    expect(query('task-detail-drawer')).not.toBeNull();
    expect(updateTaskSpy).not.toHaveBeenCalled();
    expect(byId<HTMLTextAreaElement>('drawer-title-input').value).toBe('Draft Title Kept');
    expect(byId<HTMLTextAreaElement>('drawer-desc-input').value).toBe('Draft Desc Kept');
    expect(byId<HTMLTextAreaElement>('task-conclusion-input').value).toBe('Draft Conclusion Kept');

    // Case 3: Clicking close button while conclusion input is focused also suppresses blur autosave
    await act(() => {
      byId<HTMLTextAreaElement>('task-conclusion-input').focus();
    });
    const closeBtn = byId<HTMLButtonElement>('close-task-drawer');
    await act(() => {
      closeBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
      closeBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      byId<HTMLTextAreaElement>('task-conclusion-input').blur();
      closeBtn.click();
    });
    expect(query('confirm-dialog')).not.toBeNull();
    expect(updateTaskSpy).not.toHaveBeenCalled();
    await click('confirm-dialog-cancel');
    expect(byId<HTMLTextAreaElement>('drawer-title-input').value).toBe('Draft Title Kept');
    expect(byId<HTMLTextAreaElement>('drawer-desc-input').value).toBe('Draft Desc Kept');
    expect(byId<HTMLTextAreaElement>('task-conclusion-input').value).toBe('Draft Conclusion Kept');

    // Case 4: Deliberate conclusion update (or external task.conclusion change) never overwrites unsaved title/description drafts
    await act(() => {
      useAppStore.setState({
        tasks: [{ ...task, conclusion: 'Updated From Server' }],
      });
    });
    expect(byId<HTMLTextAreaElement>('task-conclusion-input').value).toBe('Updated From Server');
    expect(byId<HTMLTextAreaElement>('drawer-title-input').value).toBe('Draft Title Kept');
    expect(byId<HTMLTextAreaElement>('drawer-desc-input').value).toBe('Draft Desc Kept');
  });

  it('displays exact HEAD / Verify / Review SHA trust strip and runs inline Run Verify in MergeGateCard', async () => {
    const oldSha = '1111111111111111111111111111111111111111';
    const headSha = '2222222222222222222222222222222222222222';
    const targetSha = '3333333333333333333333333333333333333333';

    const task: Task = {
      ...makeTask('sha-trust', source.id, 'review'),
      branchName: '24h/sha-trust',
      verifiedSha: oldSha,
      reviewedSha: undefined,
    };

    const stalePreview: MergePreview = {
      taskId: task.id,
      workspaceId: source.id,
      sourceBranch: task.branchName!,
      targetBranch: 'main',
      worktreePath: '/tmp/sha-trust',
      headSha,
      targetSha,
      shaMatchesVerification: false,
      shaMatchesReview: false,
      verificationOptional: false,
      canMerge: false,
      hasWorktreeChanges: false,
      hasMainRepoChanges: false,
      aheadCount: 1,
      behindCount: 0,
      canFastForward: false,
      conflictFiles: [],
      mergeAuthority: 'human',
      diffStat: '1 file changed',
      filesChanged: ['a.ts'],
      warnings: [],
    };
    const alignedPreview: MergePreview = {
      ...stalePreview,
      shaMatchesVerification: true,
      canMerge: true,
    };

    const getPreview = vi.spyOn(apiClient, 'getMergePreview')
      .mockResolvedValueOnce({ preview: stalePreview })
      .mockResolvedValue({ preview: alignedPreview });

    const updatedTask: Task = {
      ...task,
      verifiedSha: headSha,
      updatedAt: '2026-01-01T00:05:00.000Z',
    };
    const verifyTask = vi.spyOn(apiClient, 'verifyTask').mockResolvedValue({
      task: updatedTask,
      result: {
        passed: true,
        headSha,
        ranAt: '2026-01-01T00:05:00.000Z',
        totalDurationMs: 120,
        steps: [{ name: 'typecheck', command: 'pnpm typecheck', exitCode: 0, passed: true, durationMs: 120, outputTail: 'ok' }],
      },
    });

    await act(() => useAppStore.setState({ tasks: [task] }));
    await click(card(task));
    await act(async () => {
      drawerTab('changes').click();
      await Promise.resolve();
    });

    // Verify persistent SHA trust strip shows HEAD, stale Verify, and missing Review
    expect(byId('merge-sha-trust-strip')).toBeTruthy();
    expect(byId('merge-trust-head').textContent).toContain(headSha.slice(0, 7));
    expect(byId('merge-trust-verify').getAttribute('data-status')).toBe('stale');
    expect(byId('merge-trust-verify').textContent).toContain(oldSha.slice(0, 7));
    expect(byId('merge-trust-review').getAttribute('data-status')).toBe('missing');

    // Click inline Run Verify right inside MergeGateCard -> updates store + refreshes preview
    await act(async () => {
      byId('merge-run-verify-btn').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(verifyTask).toHaveBeenCalledExactlyOnceWith(source.id, task.id);
    expect(getPreview.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(byId('merge-trust-verify').getAttribute('data-status')).toBe('aligned');
    expect(byId('merge-trust-verify').textContent).toContain(headSha.slice(0, 7));
    expect(useAppStore.getState().tasks.find((item) => item.id === task.id)?.verifiedSha).toBe(headSha);

    // Fixed header sits outside scroll body so per-file sticky toggle never overlaps trust strip or Run Verify
    const header = byId('merge-gate-header');
    const scrollBody = byId('merge-gate-scroll-body');
    expect(header.className).not.toContain('sticky');
    expect(scrollBody.className).toContain('overflow-y-auto');
    expect(scrollBody.contains(header)).toBe(false);
    expect(scrollBody.contains(byId('diff-file-toggle-0'))).toBe(true);
    expect(header.contains(byId('merge-sha-trust-strip'))).toBe(true);
    expect(header.contains(byId('merge-run-verify-btn'))).toBe(true);
  });

  it('clears stale MergeGate preview immediately when switching tasks before the next preview resolves', async () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const targetSha = 'f'.repeat(40);
    const taskA: Task = {
      ...makeTask('switch-a', source.id, 'ready'),
      branchName: '24h/switch-a',
      verifiedSha: shaA,
      reviewedSha: shaA,
    };
    const taskB: Task = {
      ...makeTask('switch-b', source.id, 'review'),
      branchName: '24h/switch-b',
      // Deliberately equals shaA so any stale Task A preview bleed would falsely display 'aligned'
      verifiedSha: shaA,
      reviewedSha: undefined,
    };

    const previewA: MergePreview = {
      taskId: taskA.id, workspaceId: source.id, sourceBranch: taskA.branchName!, targetBranch: 'main',
      worktreePath: '/tmp/switch-a', headSha: shaA, targetSha, shaMatchesVerification: true,
      shaMatchesReview: true, verificationOptional: false, canMerge: true,
      hasWorktreeChanges: false, hasMainRepoChanges: false,
      aheadCount: 1, behindCount: 0, canFastForward: false, conflictFiles: [],
      mergeAuthority: 'human', diffStat: '1 file changed', filesChanged: ['a.ts'], warnings: [],
    };
    const pendingPreviewB = Promise.withResolvers<{ preview: MergePreview }>();

    vi.spyOn(apiClient, 'getMergePreview').mockImplementation(async (_wsId, taskId) => {
      if (taskId === taskA.id) return { preview: previewA };
      return pendingPreviewB.promise;
    });

    await act(() => useAppStore.setState({ tasks: [taskA, taskB] }));
    const gateHost = document.body.appendChild(document.createElement('div'));
    const gateRoot = createRoot(gateHost);
    const gateItem = (id: string) => {
      const el = gateHost.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      if (!el) throw new Error(`Missing ${id}`);
      return el;
    };

    try {
      await act(async () => {
        gateRoot.render(createElement(MergeGateCard, {
          workspaceId: source.id,
          task: taskA,
          onMerged: () => {},
        }));
        await Promise.resolve();
      });
      expect(gateItem('merge-trust-head').textContent).toContain(shaA.slice(0, 7));
      expect(gateItem('merge-trust-verify').getAttribute('data-status')).toBe('aligned');

      // Re-render the SAME MergeGateCard instance with Task B while Task B's preview is still pending
      await act(async () => {
        gateRoot.render(createElement(MergeGateCard, {
          workspaceId: source.id,
          task: taskB,
          onMerged: () => {},
        }));
        await Promise.resolve();
      });
      expect(gateItem('merge-trust-head').textContent).not.toContain(shaA.slice(0, 7));
      expect(gateItem('merge-trust-head').textContent).toContain('—');
      expect(gateItem('merge-trust-verify').getAttribute('data-status')).toBe('pending');
      expect(gateItem('merge-trust-review').getAttribute('data-status')).toBe('missing');

      // Once Task B preview resolves with shaB, trust strip accurately marks Task B's old shaA as stale
      await act(async () => {
        pendingPreviewB.resolve({
          preview: {
            ...previewA,
            taskId: taskB.id,
            sourceBranch: taskB.branchName!,
            headSha: shaB,
            shaMatchesVerification: false,
            shaMatchesReview: false,
            canMerge: false,
          },
        });
        await Promise.resolve();
      });
      expect(gateItem('merge-trust-head').textContent).toContain(shaB.slice(0, 7));
      expect(gateItem('merge-trust-verify').getAttribute('data-status')).toBe('stale');
    } finally {
      act(() => gateRoot.unmount());
      gateHost.remove();
    }
  });

  it('passes live pane runtimes & durations from BoardView to active/review TaskCards and distinguishes assigned vs unassigned jump buttons', async () => {
    const now = Date.now();
    const squadWorkspace: WorkspaceConfig = {
      ...source,
      reviewMode: 'advisor_synthesizes',
      panes: [
        { id: 'p-dev', workspaceId: source.id, role: 'dev', name: 'Dev', order: 0, adapterId: 'omp', permissionScope: 'workspace-write', autoRestart: false, persistent: true },
        { id: 'p-rev-a', workspaceId: source.id, role: 'review', name: 'Review A', order: 1, adapterId: 'omp', permissionScope: 'read-only', autoRestart: false, persistent: true },
        { id: 'p-rev-b', workspaceId: source.id, role: 'review', name: 'Review B', order: 2, adapterId: 'agy', permissionScope: 'read-only', autoRestart: false, persistent: true },
      ],
    };
    const assignedActive: Task = {
      ...makeTask('t-assigned-active', source.id, 'active'),
      seq: 21,
      assignedPaneId: 'p-dev',
    };
    const unassignedReview: Task = {
      ...makeTask('t-unassigned-rev', source.id, 'review'),
      seq: 22,
    };
    const unrelatedUnassignedReview: Task = {
      ...makeTask('t-unassigned-rev-idle', source.id, 'review'),
      seq: 24,
    };
    const finishedTask: Task = {
      ...makeTask('t-done-live', source.id, 'done'),
      seq: 23,
      assignedPaneId: 'p-dev',
    };

    const runtimes: PaneRuntimeState[] = [
      {
        paneId: 'p-dev',
        workspaceId: source.id,
        name: 'Dev',
        role: 'dev',
        adapterId: 'omp',
        status: 'working',
        statusSource: 'hook',
        activeTaskId: assignedActive.id,
        cols: 100,
        rows: 30,
        restartCount: 0,
        stalled: false,
      },
      {
        paneId: 'p-rev-a',
        workspaceId: source.id,
        name: 'Review A',
        role: 'review',
        adapterId: 'omp',
        status: 'blocked',
        statusSource: 'hook',
        statusDetail: 'Permission prompt',
        activeTaskId: unassignedReview.id,
        cols: 100,
        rows: 30,
        restartCount: 0,
        stalled: false,
      },
      {
        paneId: 'p-rev-b',
        workspaceId: source.id,
        name: 'Review B',
        role: 'review',
        adapterId: 'agy',
        status: 'working',
        statusSource: 'osc',
        activeTaskId: unassignedReview.id,
        cols: 100,
        rows: 30,
        restartCount: 0,
        stalled: false,
      },
    ];

    const jumpSpy = vi.fn();
    await act(() =>
      useAppStore.setState({
        activeWorkspace: squadWorkspace,
        workspaces: [squadWorkspace, advisorTarget, queueTarget],
        tasks: [assignedActive, unassignedReview, unrelatedUnassignedReview, finishedTask],
        panes: runtimes,
        paneStatusSince: {
          'p-dev': now - 3 * 60_000 - 15_000,
          'p-rev-b': now - 2 * 60_000 - 15_000,
        },
        jumpToPane: jumpSpy,
      }),
    );

    // 1. Assigned active card displays clickable live Dev Working + 3m runtime pill and suppresses redundant bottom-right Dev jump
    const activeRuntimePill = byId(`task-pane-runtime-${assignedActive.id}-p-dev`);
    expect(activeRuntimePill.textContent).toContain('Dev');
    expect(activeRuntimePill.textContent).toContain('Working');
    expect(byId(`task-pane-runtime-duration-${assignedActive.id}-p-dev`).textContent).toBe('3m 15s');
    expect(query(`task-jump-pane-${assignedActive.id}`)).toBeNull();
    await act(() => activeRuntimePill.click());
    expect(jumpSpy).toHaveBeenCalledWith('p-dev');

    // 2. Unassigned review card bound via activeTaskId surfaces clickable Review A/B pills (suppressing redundant jump),
    //    while an unrelated unassigned review card does NOT inherit blocked Review A and retains its Terminal jump button
    const revPills = byId(`task-live-runtimes-${unassignedReview.id}`);
    expect(revPills.textContent).toContain('Review A');
    expect(revPills.textContent).toContain('Blocked');
    expect(revPills.textContent).toContain('Review B');
    expect(byId(`task-pane-runtime-duration-${unassignedReview.id}-p-rev-b`).textContent).toBe('2m 15s');
    expect(byId(`task-pane-runtime-${unassignedReview.id}-p-rev-a`).getAttribute('title')).toContain('Permission prompt');
    expect(query(`task-jump-pane-${unassignedReview.id}`)).toBeNull();

    expect(query(`task-live-runtimes-${unrelatedUnassignedReview.id}`)).toBeNull();
    const unrelatedJump = byId(`task-jump-pane-${unrelatedUnassignedReview.id}`);
    expect(unrelatedJump.getAttribute('data-assigned')).toBe('false');
    // 打开终端收成图标按钮，未指派时读屏名称写明「未指派」和要打开的窗格
    expect(unrelatedJump.textContent).toBe('');
    expect(unrelatedJump.getAttribute('aria-label')).toContain('Unassigned');
    expect(unrelatedJump.getAttribute('aria-label')).toContain('Review A');
    await act(() => unrelatedJump.click());
    expect(jumpSpy).toHaveBeenCalledWith('p-rev-a');

    // When Dev transitions to idle (no clickable live runtime pill), the assigned Dev jump button reappears cleanly
    await act(() =>
      useAppStore.setState({
        panes: [
          { ...runtimes[0]!, status: 'idle', activeTaskId: undefined },
          { ...runtimes[1]!, activeTaskId: undefined },
        ],
      }),
    );
    expect(query(`task-live-runtimes-${assignedActive.id}`)).toBeNull();
    const idleAssignedJump = byId(`task-jump-pane-${assignedActive.id}`);
    expect(idleAssignedJump.getAttribute('data-assigned')).toBe('true');
    expect(idleAssignedJump.getAttribute('aria-label')).toContain('Dev');
    expect(query(`task-live-runtimes-${unrelatedUnassignedReview.id}`)).toBeNull();
    expect(resolveTaskTargetPane(unrelatedUnassignedReview, squadWorkspace.panes)?.id).toBe('p-rev-a');
    expect(resolveTaskTargetPane(unassignedReview, squadWorkspace.panes)?.id).toBe('p-rev-a');

    await act(() =>
      useAppStore.setState({
        panes: runtimes,
      }),
    );

    // Switch to Archive view -> Done task renders quietly as high-density row with zero live runtime pills
    await clickViewTab('archive');
    expect(byId(`archive-row-${finishedTask.id}`)).toBeTruthy();
    expect(query(`task-live-runtimes-${finishedTask.id}`)).toBeNull();
    await clickViewTab('board');

    // Verify zh-CN unassigned label & live waiting_input/exited states
    await act(() =>
      useAppStore.setState({
        locale: 'zh-CN',
        panes: [
          { ...runtimes[0]!, status: 'waiting_input', statusDetail: 'Confirm?' },
          { ...runtimes[1]!, status: 'exited', exitCode: 1 },
        ],
      }),
    );
    expect(byId(`task-jump-pane-${unrelatedUnassignedReview.id}`).getAttribute('aria-label')).toContain('未指派');
    expect(byId(`task-pane-runtime-${assignedActive.id}-p-dev`).textContent).toContain('等待输入');
    // 负责的窗格在等输入：这张卡在等你，顶部画强调色条（D41）；只是退出了的不算
    expect(byId(`task-card-${assignedActive.id}`).dataset.attention).toBe('true');
    expect(byId(`task-card-${unassignedReview.id}`).dataset.attention).toBeUndefined();
    expect(byId(`task-pane-runtime-${unassignedReview.id}-p-rev-a`).textContent).toContain('已退出');
  });

  it('elides duplicate title/description echoes, silences default medium priority, removes left-bar conclusion indentation, and suppresses redundant Advisor jump buttons on frameless lanes', async () => {
    const advisorWorkspace: WorkspaceConfig = {
      ...source,
      panes: [
        { ...source.panes[0]!, id: 'p-adv', name: 'Advisor', role: 'advisor', order: 0 },
        { ...source.panes[0]!, id: 'p-dev', name: 'Dev', role: 'dev', order: 1 },
        { ...source.panes[0]!, id: 'p-rev', name: 'Review', role: 'review', order: 2 },
      ],
    };

    const dupInbox: Task = {
      ...makeTask('t-dup-inbox', source.id, 'inbox'),
      seq: 78,
      title: '重做任务看板与卡片',
      description: '  重做任务看板与卡片  \n',
      priority: 'medium',
      attachments: [{ path: '/tmp/a.png', name: 'a.png', kind: 'image' }],
    };
    const distinctHighInbox: Task = {
      ...makeTask('t-high-inbox', source.id, 'inbox'),
      seq: 79,
      title: '支持高优筛选',
      description: '补充独立的验收细节说明',
      priority: 'high',
      assignedPaneId: 'p-dev',
    };
    const urgentConcludedActive: Task = {
      ...makeTask('t-urgent-active', source.id, 'active'),
      seq: 80,
      title: '修复线上阻塞',
      description: '与结论区分',
      conclusion: '已完成核心修复并通过全量门禁',
      priority: 'urgent',
    };
    const lowReady: Task = {
      ...makeTask('t-low-ready', source.id, 'ready'),
      seq: 81,
      title: '清理旧文案',
      description: '清理旧文案',
      priority: 'low',
    };

    await act(() =>
      useAppStore.setState({
        locale: 'zh-CN',
        activeWorkspace: advisorWorkspace,
        workspaces: [advisorWorkspace, advisorTarget, queueTarget],
        tasks: [dupInbox, distinctHighInbox, urgentConcludedActive, lowReady],
        panes: [],
      }),
    );

    // 1. Frameless architectural columns (no boxed bg-[var(--bg-rail)] shells)
    expect(byId('kanban-col-inbox').className).not.toContain('bg-[var(--bg-rail)]');
    expect(byId('kanban-col-review').className).not.toContain('bg-[var(--bg-rail)]');

    // 2. Duplicate description hidden & default medium priority completely silent & redundant Adv jump suppressed
    const dupCard = byId(`task-card-${dupInbox.id}`);
    expect(dupCard.querySelector('[data-testid="task-card-description"]')).toBeNull();
    expect(dupCard.querySelector('[data-testid^="task-priority-"]')).toBeNull();
    expect(query(`task-jump-pane-${dupInbox.id}`)).toBeNull();
    expect(byId(`task-card-attachments-${dupInbox.id}`).textContent).toBe('1');

    // 3. Distinct description rendered, high priority visible, and explicit Dev assignment (distinct from Advisor CTA) keeps Dev jump
    const highCard = byId(`task-card-${distinctHighInbox.id}`);
    expect(highCard.querySelector('[data-testid="task-card-description"]')?.textContent).toBe('补充独立的验收细节说明');
    expect(highCard.querySelector('[data-testid="task-priority-high"]')).toBeTruthy();
    expect(byId(`task-jump-pane-${distinctHighInbox.id}`).getAttribute('aria-label')).toContain('Dev');

    // 4. Conclusion aligns flush left without legacy border-l-2 pl-2 indentation, urgent priority visible
    const urgentCard = byId(`task-card-${urgentConcludedActive.id}`);
    const conclusionEl = urgentCard.querySelector('[data-testid="task-card-conclusion"]')!;
    expect(conclusionEl.textContent).toContain('已完成核心修复并通过全量门禁');
    expect(conclusionEl.className).not.toContain('border-l-2');
    expect(conclusionEl.className).not.toContain('pl-2');
    expect(urgentCard.querySelector('[data-testid="task-priority-urgent"]')).toBeTruthy();

    // 5. Low priority explicit indicator, no hover lift (D24), ready card inline merge full-width SHA confirmation & drawer 44px touch target
    const lowCard = byId(`task-card-${lowReady.id}`);
    // 可点卡片悬停不上移，只换描边和阴影（D24）
    expect(lowCard.className).not.toContain('translate');
    expect(lowCard.querySelector('[data-testid="task-priority-low"]')).toBeTruthy();
    expect(byId(`task-jump-pane-${lowReady.id}`)).toBeTruthy();

    const mergeHeadSha = 'd511abc000000000000000000000000000000000';
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValueOnce({
      preview: {
        taskId: lowReady.id,
        workspaceId: source.id,
        sourceBranch: '24h/task-low',
        targetBranch: 'main',
        headSha: mergeHeadSha,
        targetSha: 'c'.repeat(40),
        worktreePath: '/tmp/low-ready',
        shaMatchesVerification: true,
        verificationOptional: false,
        shaMatchesReview: true,
        canMerge: true,
        hasMainRepoChanges: false,
        hasWorktreeChanges: false,
        conflictFiles: [],
        aheadCount: 1,
        behindCount: 0,
        canFastForward: true,
        mergeAuthority: 'human',
        filesChanged: [],
        diffStat: '',
        warnings: [],
      },
    });
    await click(`task-quick-merge-${lowReady.id}`);
    const confirmBtn = byId(`task-confirm-merge-${lowReady.id}`);
    expect(confirmBtn.textContent).toContain('d511abc');
    expect(confirmBtn.innerHTML).not.toContain('truncate');
    expect(query(`task-jump-pane-${lowReady.id}`)).toBeNull();
    await click(`task-cancel-merge-${lowReady.id}`);
    expect(byId(`task-jump-pane-${lowReady.id}`)).toBeTruthy();

    // Open TaskDetailDrawer and verify drawer TaskActionsMenu is a md secondary icon button (28px; Button enlarges coarse-pointer hit targets to 44px)
    await click(`task-card-${lowReady.id}`);
    const drawerOverflow = byId('drawer-overflow-menu');
    expect(drawerOverflow.getAttribute('data-variant')).toBe('secondary');
    expect(drawerOverflow.getAttribute('data-size')).toBe('md');
  });
});

describe('reviewing a changing task branch', () => {
  const task = { ...makeTask('live-branch', source.id, 'ready'), branchName: 'topic' };
  const firstHead = 'a'.repeat(40);
  const nextHead = 'b'.repeat(40);

  function preview(headSha: string): MergePreview {
    return {
      taskId: task.id, workspaceId: source.id, sourceBranch: task.branchName, targetBranch: 'main',
      headSha, targetSha: 'c'.repeat(40), worktreePath: '/tmp/live-branch',
      shaMatchesVerification: false, verificationOptional: false, shaMatchesReview: true, canMerge: false,
      hasMainRepoChanges: false, hasWorktreeChanges: false, conflictFiles: [],
      aheadCount: 1, behindCount: 1, canFastForward: false, mergeAuthority: 'human',
      filesChanged: [{ path: 'feature.ts', insertions: 1, deletions: 0, status: 'A' }], diffStat: '', warnings: [],
    };
  }

  function diff(headSha: string): TaskDiffResponse {
    return {
      taskId: task.id, workspaceId: source.id, headSha, baseBranch: 'main', headBranch: task.branchName,
      truncated: false, totalAdditions: 1, totalDeletions: 0, totalFiles: 1, generatedAt: timestamp,
      files: [{
        path: 'feature.ts', status: 'added', additions: 1, deletions: 0, isBinary: false,
        hunks: [{ header: '@@ -0,0 +1 @@', oldStart: 0, oldLines: 0, newStart: 1, newLines: 1,
          lines: [{ kind: 'add', content: `code for ${headSha}`, newLineNumber: 1 }],
        }],
      }],
    };
  }

  async function openGate() {
    await act(() => useAppStore.setState({ tasks: [task] }));
    await click(card(task));
  }

  it('requires a fresh unverified override for a new SHA and explains a divergent fast-forward-only merge', async () => {
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValueOnce({ preview: preview(firstHead) })
      .mockResolvedValue({ preview: preview(nextHead) });
    await openGate();
    await click('merge-allow-unverified-checkbox');
    await click('merge-approve-start');
    expect(byId('merge-confirm-box').textContent).toContain(firstHead.slice(0, 7));
    await click('refresh-merge-preview');
    expect(query('merge-confirm-box')).toBeNull();
    expect(byId('merge-head-sha').textContent).toBe(nextHead.slice(0, 7));
    expect(byId('merge-allow-unverified-checkbox').getAttribute('aria-checked')).toBe('false');
    expect(byId<HTMLButtonElement>('merge-approve-start').disabled).toBe(true);

    await click('merge-allow-unverified-checkbox');
    const options = Array.from(byId('merge-gate-footer').querySelectorAll('button'))
      .find((button) => button.textContent?.includes(translate('en', 'board.merge.options.button')))!;
    await act(() => options.click());
    const strategy = (key: TranslationKey) =>
      Array.from(byId('merge-strategy').querySelectorAll<HTMLButtonElement>('[role="radio"]'))
        .find((radio) => radio.textContent === translate('en', key))!;
    await act(() => strategy('board.merge.options.strategyShortFfOnly').click());
    expect(strategy('board.merge.options.strategyShortFfOnly').getAttribute('aria-checked')).toBe('true');
    expect(byId<HTMLButtonElement>('merge-approve-start').disabled).toBe(true);
    expect(byId('merge-blocker-hint').textContent).toBe(translate('en', 'board.merge.blocker.fastForward'));
    await act(() => strategy('board.merge.options.strategyShortSquash').click());
    await click('merge-approve-start');
    expect(byId('merge-confirm-box').textContent).toContain(nextHead.slice(0, 7));
  });

  it.each(['full', 'single file'] as const)('ignores delayed %s diffs when the same file has been refreshed to another revision', async (request) => {
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValueOnce({ preview: preview(firstHead) })
      .mockResolvedValue({ preview: preview(nextHead) });
    const outdated = Promise.withResolvers<TaskDiffResponse>();
    const load = vi.spyOn(apiClient, 'getTaskDiff');
    if (request === 'single file') load.mockResolvedValueOnce({ ...diff(firstHead), truncated: true, files: [] });
    load.mockReturnValueOnce(outdated.promise).mockResolvedValue(diff(nextHead));
    await openGate();
    await click('diff-file-toggle-0');
    await click('refresh-merge-preview');
    await click('diff-file-toggle-0');
    expect(byId('diff-viewer').textContent).toContain(`code for ${nextHead}`);
    await act(() => outdated.resolve(diff(firstHead)));
    expect(byId('diff-viewer').textContent).toContain(`code for ${nextHead}`);
    expect(byId('diff-viewer').textContent).not.toContain(`code for ${firstHead}`);
  });

  it.each(['source', 'target'])('refreshes before showing a patch for a newer %s branch SHA', async (changed) => {
    const next = changed === 'source' ? preview(nextHead) : { ...preview(firstHead), targetSha: 'd'.repeat(40) };
    const load = vi.spyOn(apiClient, 'getMergePreview').mockResolvedValueOnce({ preview: preview(firstHead) })
      .mockResolvedValue({ preview: next });
    vi.spyOn(apiClient, 'getTaskDiff').mockResolvedValue({ ...diff(next.headSha), targetSha: next.targetSha });
    await openGate();
    await click('diff-file-toggle-0');
    expect(load).toHaveBeenCalledTimes(2);
    expect(byId('merge-head-sha').textContent).toBe(next.headSha.slice(0, 7));
    expect(query('diff-viewer')).toBeNull();
    await click('diff-file-toggle-0');
    expect(byId('diff-viewer').textContent).toContain(`code for ${next.headSha}`);
  });
});

describe('Task #93 board phase-2 polish (5 refinements)', () => {
  it('enforces overflow containment, deduplicates escalation red bars, cleans zh-CN boilerplate, purifies escalated cards, clears empty columns, and docks global Done bar', async () => {
    const squadWorkspace: WorkspaceConfig = {
      ...source,
      panes: [
        { ...source.panes[0]!, id: 'p-dev', name: 'Dev', role: 'dev', order: 0 },
        { ...source.panes[0]!, id: 'p-adv', name: 'Advisor', role: 'advisor', order: 1 },
        { ...source.panes[0]!, id: 'p-rev-a', name: 'Review A', role: 'review', order: 2 },
        { ...source.panes[0]!, id: 'p-rev-b', name: 'Review B', role: 'review', order: 3 },
      ],
    };

    const sha40 = 'eda269cf50b93c23914da43c2f69521eff0166bd';
    const escalatedVerdict = {
      id: 'v-esc',
      taskId: 't-esc-91',
      round: 1,
      reviewerPaneId: 'p-rev-b',
      decision: 'escalated' as const,
      summary: 'Escalate to Advisor for synthesis',
      headSha: sha40,
      createdAt: timestamp,
    };
    const escalatedReview: Task = {
      ...makeTask('t-esc-91', source.id, 'review'),
      seq: 91,
      title: '现在缺少字体设置，只有一个默认字体',
      conclusion: '已将默认字体对齐标准方案，新增三端系统字体枚举与热更新，并完成全量门禁校验。',
      assignedPaneId: 'p-dev',
      reviewRound: 1,
      maxReviewRounds: 3,
      metadata: { escalatedToAdvisor: true },
      lastReviewVerdict: escalatedVerdict,
      reviewVerdicts: [escalatedVerdict],
    };
    const unassignedIdleReview: Task = {
      ...makeTask('t-idle-rev', source.id, 'review'),
      seq: 92,
      title: '未指派且无运行态的评审任务',
      assignedPaneId: undefined,
    };
    const mergedDone: Task = {
      ...makeTask('t-done-88', source.id, 'done'),
      seq: 88,
      title: '已完成归档记录',
      mergedSha: sha40,
    };

    const escalationAlerts: Alert[] = [
      {
        id: 'al-esc-1',
        workspaceId: source.id,
        kind: 'review_escalated',
        severity: 'warning',
        title: `Escalated to Advisor: ${escalatedReview.title}`,
        message: `Task was manually escalated to Advisor (Advisor): Review B (Task #91 R2, SHA ${sha40}) 已登记 approved，隔离 5 包全量门禁全绿`,
        taskId: escalatedReview.id,
        acknowledged: false,
        createdAt: timestamp,
      },
      {
        id: 'al-esc-2',
        workspaceId: source.id,
        kind: 'review_escalated',
        severity: 'warning',
        title: `Escalated to Advisor: ${escalatedReview.title}`,
        message: 'Task reached 3/3 review rounds and was automatically escalated to Advisor (Advisor).',
        taskId: escalatedReview.id,
        acknowledged: false,
        createdAt: timestamp,
      },
    ];

    const activeRuntimes: PaneRuntimeState[] = [
      {
        paneId: 'p-adv',
        workspaceId: source.id,
        name: 'Advisor',
        role: 'advisor',
        adapterId: 'codex',
        status: 'working',
        statusSource: 'osc',
        activeTaskId: escalatedReview.id,
        cols: 100,
        rows: 30,
        restartCount: 0,
        stalled: false,
      },
      {
        paneId: 'p-rev-b',
        workspaceId: source.id,
        name: 'Review B',
        role: 'review',
        adapterId: 'agy',
        status: 'working',
        statusSource: 'osc',
        activeTaskId: escalatedReview.id,
        cols: 100,
        rows: 30,
        restartCount: 0,
        stalled: false,
      },
    ];

    const updateTaskSpy = vi.fn().mockResolvedValue(escalatedReview);
    await act(() =>
      useAppStore.setState({
        locale: 'zh-CN',
        activeWorkspace: squadWorkspace,
        workspaces: [squadWorkspace, advisorTarget, queueTarget],
        tasks: [escalatedReview, unassignedIdleReview, mergedDone],
        alerts: escalationAlerts,
        panes: activeRuntimes,
        updateTask: updateTaskSpy,
      }),
    );

    // 1) Overflow containment chain across board-view, board-toolbar, board-alerts-banner, and summary truncation
    const boardView = byId('board-view');
    expect(boardView.className).toContain('min-w-0');
    expect(boardView.className).toContain('w-full');
    expect(boardView.className).toContain('overflow-x-hidden');
    const toolbar = byId('board-toolbar');
    expect(toolbar.className).toContain('min-w-0');
    expect(toolbar.className).toContain('w-full');
    const banner = byId('board-alerts-banner');
    expect(banner.className).toContain('min-w-0');
    expect(banner.className).toContain('w-full');
    expect(banner.className).toContain('overflow-x-hidden');
    const summary = byId('board-alerts-summary');
    expect(summary.className).toContain('min-w-0');
    expect(summary.className).toContain('flex-1');
    expect(summary.className).toContain('truncate');

    // 2) No double red bar: toolbar escalated chip is hidden while unread alert banner is shown,
    //    zh-CN strips redundant English daemon boilerplate, and acking alerts reveals quiet toolbar fallback
    expect(query('board-attention-escalated')).toBeNull();
    expect(banner.textContent).toContain(escalatedReview.title);
    expect(banner.textContent).toContain(sha40);
    expect(banner.textContent).not.toContain('Escalated to Advisor:');
    expect(banner.textContent).not.toContain('Task was manually escalated to Advisor');
    expect(summary.getAttribute('title')).toContain('Task was manually escalated to Advisor');

    const zhAuto = formatEscalationAlertDisplay(escalationAlerts[1]!, 'zh-CN', (k, p) =>
      translate('zh-CN', k, p),
    );
    expect(zhAuto.title).toBe(escalatedReview.title);
    expect(zhAuto.message).toContain('3/3');
    expect(zhAuto.message).not.toContain('Task reached');

    // Multiline manual escalation & review-round alerts strip English prefixes across newlines
    // and collapse banner preview to a single clean line while preserving raw multiline tooltip
    const multilineManual = formatEscalationAlertDisplay(
      {
        title: `Escalated to Advisor: ${escalatedReview.title}`,
        message: `Task was manually escalated to Advisor (Advisor): Review B (Task #91 R2)\nSHA ${sha40}\n已登记 approved`,
      },
      'zh-CN',
      (k, p) => translate('zh-CN', k, p),
    );
    expect(multilineManual.title).toBe(escalatedReview.title);
    expect(multilineManual.message).toBe(`Review B (Task #91 R2) SHA ${sha40} 已登记 approved`);
    expect(multilineManual.message).not.toContain('Task was manually escalated');
    expect(multilineManual.message).not.toContain('\n');
    expect(multilineManual.fullTooltip).toContain('\n');

    const multilineRound = formatEscalationAlertDisplay(
      {
        title: `Review escalated to Advisor: ${escalatedReview.title}`,
        message: 'Round 2/3 (escalated): 首行评审发现\n次行补充说明',
      },
      'zh-CN',
      (k, p) => translate('zh-CN', k, p),
    );
    expect(multilineRound.title).toBe(escalatedReview.title);
    expect(multilineRound.message).toBe('R2/3 · 首行评审发现 次行补充说明');
    expect(multilineRound.message).not.toContain('Round 2/3');
    expect(multilineRound.fullTooltip).toContain('首行评审发现\n次行补充说明');

    // 3) Escalated card purification: neutral conclusion color, neutral working pills with a toned status dot,
    //    softened Ask Advisor while Advisor is working, and suppressed irrelevant Dev jump
    const escCard = byId(`task-card-${escalatedReview.id}`);
    const conclusionEl = escCard.querySelector('[data-testid="task-card-conclusion"]')!;
    expect(conclusionEl.className).toContain('text-[var(--text-secondary)]');
    expect(conclusionEl.className).not.toContain('text-rose-700');
    expect(conclusionEl.className).not.toContain('dark:text-rose-300');

    const advPill = byId(`task-pane-runtime-${escalatedReview.id}-p-adv`);
    expect(advPill.getAttribute('data-tone')).toBe('neutral');
    const advGlyph = advPill.querySelector('svg[data-shape]');
    expect(advGlyph?.getAttribute('data-tone')).toBe(PANE_STATUS_META.working.tone);
    expect(advGlyph?.hasAttribute('data-spin')).toBe(true);

    const askAdvisorBtn = byId(`task-quick-advisor-${escalatedReview.id}`);
    expect(askAdvisorBtn.dataset.advisorWorking).toBe('true');
    expect(askAdvisorBtn.dataset.variant).toBe('secondary');

    // Irrelevant trailing Dev jump suppressed when live runtimes exist (and even when idle on review/escalated)
    expect(query(`task-jump-pane-${escalatedReview.id}`)).toBeNull();
    expect(
      shouldShowTaskJumpButton({
        taskStatus: 'review',
        escalated: true,
        assignedPane: squadWorkspace.panes[0],
        targetPane: squadWorkspace.panes[0],
        jumpButtonLabel: 'Dev',
        hasJumpHandler: true,
        liveRuntimes: [],
        showQuickDispatch: false,
        showQuickAdvisor: true,
      }),
    ).toBe(false);
    // Unassigned idle review task preserves its Terminal jump entrypoint
    expect(byId(`task-jump-pane-${unassignedIdleReview.id}`).getAttribute('aria-label')).toContain('未指派');

    // When Advisor stops working & all alerts are acked: Ask Advisor becomes the tinted action and toolbar fallback appears
    await act(() =>
      useAppStore.setState({
        panes: [],
        alerts: escalationAlerts.map((a) => ({ ...a, acknowledged: true })),
      }),
    );
    expect(query('board-alerts-banner')).toBeNull();
    expect(byId('board-attention-escalated').textContent).toContain('1');
    const idleAskAdvisorBtn = byId(`task-quick-advisor-${escalatedReview.id}`);
    expect(idleAskAdvisorBtn.dataset.advisorWorking).toBe('false');
    expect(idleAskAdvisorBtn.dataset.variant).toBe('tinted');
    // Still suppresses stale Dev jump on escalated review card even with no live runtimes
    expect(query(`task-jump-pane-${escalatedReview.id}`)).toBeNull();

    // 4) Empty columns stay true whitespace unless filtering or dragging over
    expect(query('kanban-col-empty-inbox')).toBeNull();
    expect(query('kanban-col-empty-active')).toBeNull();
    expect(query('kanban-col-empty-ready')).toBeNull();
    expect(byId('kanban-col-inbox').dataset.collapsedSingleCol).toBe('true');

    // Active filter with no matches reveals board.filter.noMatches cue
    await click('board-filter-trigger');
    const searchInput = byId<HTMLInputElement>('board-search');
    await act(() => {
      Reflect.set(HTMLInputElement.prototype, 'value', 'no-such-task-xyz', searchInput);
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(byId('kanban-col-empty-inbox').textContent).toContain('没有符合筛选条件的任务');
    await click('board-toolbar-clear-filters');
    expect(query('kanban-col-empty-inbox')).toBeNull();

    // Drag over empty column reveals dropToMove cue
    const activeCol = byId('kanban-col-active');
    const dragOver = new Event('dragover', { bubbles: true, cancelable: true }) as Event & {
      dataTransfer: { dropEffect: string };
    };
    Object.defineProperty(dragOver, 'dataTransfer', { value: { dropEffect: 'none' } });
    await act(() => activeCol.dispatchEvent(dragOver));
    expect(byId('kanban-col-empty-active').textContent).toContain('松开移至');

    // 5) Retired bottom Done bar is completely gone; top toolbar Archive tab accepts drop-to-Done and opens full-screen Archive view
    expect(query('kanban-col-done')).toBeNull();
    const archiveTab = viewTab('archive');
    expect(boardView.contains(archiveTab)).toBe(true);

    // Drop on top toolbar Archive tab marks task done
    const dropDone = new Event('drop', { bubbles: true, cancelable: true }) as Event & {
      dataTransfer: { getData: (type: string) => string };
    };
    Object.defineProperty(dropDone, 'dataTransfer', { value: { getData: () => escalatedReview.id } });
    await act(() => archiveTab.dispatchEvent(dropDone));
    expect(updateTaskSpy).toHaveBeenCalledWith(escalatedReview.id, { status: 'done' });

    // Switching to Archive tab opens full-screen high-density timeline with inline status/source filters
    await clickViewTab('archive');
    const archiveView = byId('board-archive-view');
    expect(byId('archive-status-filter').querySelector('[data-value="all"]')).toBeTruthy();
    expect(byId('archive-source-select')).toBeTruthy();
    expect(archiveView.textContent).toContain(mergedDone.title);
  });
});
