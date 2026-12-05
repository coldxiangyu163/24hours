// @vitest-environment happy-dom
import { act, createElement, Fragment, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CreateHandoffRequest,
  CreateHandoffResponse,
  CreateTaskRequest,
  PaneRole,
  Task,
  TaskAttachment,
  TaskResponse,
  WorkspaceConfig,
} from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { BoardView } from '../src/components/board/BoardView';
import { NewTaskModal } from '../src/components/board/NewTaskModal';
import { TaskDetailDrawer } from '../src/components/board/TaskDetailDrawer';
import { TopBar } from '../src/components/layout/TopBar';
import { translate, type TranslationKey } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';

const timestamp = '2026-11-27T00:00:00.000Z';
const attachment: TaskAttachment = {
  id: 'attachment-1',
  path: '/tmp/evidence.log',
  name: 'evidence.log',
  kind: 'file',
};
const initialState = useAppStore.getState();
const handoffTask = vi.fn<typeof initialState.handoffTask>();
let container: HTMLDivElement;
let root: Root;

function makeWorkspace(id: string, roles: PaneRole[] = ['dev', 'advisor']): WorkspaceConfig {
  return {
    id,
    name: id,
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
      name: role,
      order,
      adapterId: 'claude',
      permissionScope: 'workspace-write',
      autoRestart: false,
      persistent: true,
    })),
  };
}

const workspace = makeWorkspace('workspace-a');

function makeTask(workspaceId: string, payload: CreateTaskRequest, id = 'created-1'): Task {
  return {
    id,
    workspaceId,
    description: '',
    status: 'inbox',
    priority: 'medium',
    source: 'manual',
    labels: [],
    archived: false,
    reviewRound: 0,
    maxReviewRounds: 2,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...payload,
  };
}

function activate(next: WorkspaceConfig) {
  useAppStore.setState({ activeWorkspaceId: next.id, activeWorkspace: next, workspaces: [next] });
}

function BoardScreen() {
  const [open, setOpen] = useState(false);
  return createElement(Fragment, null,
    createElement(TopBar, {
      onQuickNewTask: () => setOpen(true),
      onOpenCommandPalette: () => {},
      onOpenMobileNav: () => {},
    }),
    createElement(BoardView, { newTaskModalOpen: open }),
    createElement(NewTaskModal, { open, onClose: () => setOpen(false) }),
  );
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network request')));
  vi.stubGlobal('twentyFourHours', { pickAttachments: vi.fn().mockResolvedValue([attachment]) });
  vi.spyOn(apiClient, 'createTask').mockImplementation(async (workspaceId, payload) => ({
    task: makeTask(workspaceId, payload),
  }));
  handoffTask.mockReset().mockResolvedValue(true);
  activate(workspace);
  // Keep the real createTask action, including its null-on-error contract. Toast timers are unrelated.
  useAppStore.setState({
    locale: 'en',
    daemonInfo: { embedded: true, mode: 'embedded' },
    handoffTask,
    pushToast: vi.fn(),
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root.render(createElement(BoardScreen)));
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  useAppStore.setState(initialState, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function get<T extends HTMLElement = HTMLElement>(selector: string, scope: ParentNode = container): T {
  const node = scope.querySelector<T>(selector);
  if (!node) throw new Error(`Missing control ${selector}`);
  return node;
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  return get<T>(`[data-testid="${id}"]`);
}

const title = () => byId<HTMLInputElement>('task-title-input');
const description = () => byId<HTMLTextAreaElement>('task-desc-input');
const priority = () => byId<HTMLSelectElement>('task-priority-select');
const submit = () => byId<HTMLButtonElement>('create-task-submit');
const queueOnly = () => byId<HTMLButtonElement>('create-task-queue-only');
const cancel = () => byId<HTMLButtonElement>('create-task-cancel');
const moreOptionsToggle = () => byId<HTMLButtonElement>('new-task-more-options-toggle');
const destination = () => byId<HTMLSelectElement>('new-task-workspace-select');
const quick = () => byId<HTMLInputElement>('board-quick-create-input');
const route = (name: 'none' | 'advisor' | 'dev') => byId<HTMLInputElement>(`new-task-route-${name}`);
const namedInput = (key: TranslationKey) => get<HTMLInputElement>(`input[aria-label="${translate('en', key)}"]`);

function openMoreOptions() {
  if (moreOptionsToggle().getAttribute('aria-expanded') === 'true') return Promise.resolve();
  return click(moreOptionsToggle());
}

function expectAccentAction(button: HTMLButtonElement) {
  const classes = [...button.classList];
  expect(classes).toEqual(expect.arrayContaining(['bg-[var(--accent)]', 'text-white', 'enabled:hover:brightness-110']));
  expect(classes).not.toContain('dark:bg-[var(--accent)]');
  expect(classes).not.toContain('text-[var(--bg-surface)]');
}

function expectPendingQuickAction(button: HTMLButtonElement, label: string) {
  expect(button.disabled).toBe(true);
  expect(button.getAttribute('aria-busy')).toBe('true');
  expect(get('span[aria-hidden="false"]', button).textContent).toBe(label);
  expect(button.querySelector('svg.lucide-loader-circle[aria-hidden="true"]')?.classList.contains('motion-reduce:animate-none')).toBe(true);
  expect(button.classList.contains('cursor-wait')).toBe(true);
  expect(button.classList.contains('disabled:opacity-50')).toBe(false);
}

function expectLockedQuickAction(button: HTMLButtonElement, label: string) {
  expect(button.disabled).toBe(true);
  expect(button.getAttribute('aria-busy')).toBe('false');
  expect(get('span[aria-hidden="false"]', button).textContent).toBe(label);
  expect(button.querySelector('svg.lucide-loader-circle')).toBeNull();
  expect([...button.classList]).toEqual(expect.arrayContaining([
    'cursor-not-allowed', 'bg-[var(--bg-elevated)]', 'text-[var(--text-secondary)]',
  ]));
}

function click(control: HTMLElement) {
  return act(() => control.click());
}

function fill(control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  return act(() => {
    // A user edit changes the native value before React's change listener reads it.
    Reflect.set(Object.getPrototypeOf(control), 'value', value, control);
    control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

function enter(control: HTMLElement, init: KeyboardEventInit = {}) {
  return act(() => {
    control.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, ...init,
    }));
  });
}

function openModal() {
  return click(byId('topbar-new-task'));
}

const composingEnter: KeyboardEventInit[] = [
  { isComposing: true }, { isComposing: true, ctrlKey: true }, { isComposing: true, metaKey: true },
  { keyCode: 229 }, { keyCode: 229, ctrlKey: true }, { keyCode: 229, metaKey: true },
];

describe('NewTaskModal', () => {
  it('keeps the header and footer outside the scrollable form body, removes status select, and collapses title, priority, and secondary overrides in More options', async () => {
    await openModal();
    expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    const dialog = get('[role="dialog"]');
    const header = get('header', dialog);
    expect(header.textContent).toContain(workspace.name);
    expect(header.querySelector('[data-testid="new-task-workspace-select"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-status-select"]')).toBeNull();
    const footer = get('footer', dialog);
    const form = get<HTMLFormElement>('form', dialog);
    const overlay = header.closest<HTMLElement>('.fixed');
    const card = header.closest<HTMLElement>('[class*="max-h-"]');
    const body = description().closest<HTMLElement>('.overflow-y-auto, .overflow-auto');

    expect(overlay?.matches('.overflow-y-auto, .overflow-auto')).toBe(true);
    expect(card?.className).toMatch(/\bmax-h-(?:\[[^\]]*vh[^\]]*\]|screen|[dls]vh|full)(?:\s|$)/);
    expect(card?.classList.contains('overflow-hidden')).toBe(true);
    expect(card?.classList.contains('flex-col')).toBe(true);
    expect(card?.contains(footer)).toBe(true);
    expect(header.matches('.shrink-0, .flex-none')).toBe(true);
    expect(footer.matches('.shrink-0, .flex-none')).toBe(true);
    expect(form.classList.contains('min-h-0')).toBe(true);
    expect(form.noValidate).toBe(true);
    expect(form.contains(body)).toBe(true);
    expect(body?.classList.contains('min-h-0')).toBe(true);
    expect(body?.contains(header)).toBe(false);
    expect(body?.contains(footer)).toBe(false);
    expect(body?.contains(description())).toBe(true);
    expect(Number(description().rows)).toBe(5);

    // Body order: Description -> Attachments -> default-collapsed More options
    const attachmentsStrip = byId('new-task-attachments-strip');
    expect(description().compareDocumentPosition(attachmentsStrip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(attachmentsStrip.compareDocumentPosition(moreOptionsToggle()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // L0 state hides optional title, priority, and secondary overrides completely out of DOM/Tab order
    expect(moreOptionsToggle().tagName).toBe('BUTTON');
    expect(moreOptionsToggle().getAttribute('aria-expanded')).toBe('false');
    expect(byId('new-task-more-options-summary').textContent).toBe('Title, priority, labels, branch, workspace and routing');
    expect(container.querySelector('[data-testid="task-title-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="task-priority-select"]')).toBeNull();
    expect(container.querySelector('[data-testid="new-task-route-advisor"]')).toBeNull();
    expect(container.querySelector(`input[aria-label="${translate('en', 'board.field.labels')}"]`)).toBeNull();
    expect(container.querySelector('[data-testid="new-task-more-options-badge"]')).toBeNull();
    expect(footer.querySelectorAll('button')).toHaveLength(3);
    expect(footer.contains(cancel())).toBe(true);
    expect(footer.contains(queueOnly())).toBe(true);
    expect(footer.contains(submit())).toBe(true);
    expect(queueOnly().disabled).toBe(false);

    const frame = Promise.withResolvers<void>();
    requestAnimationFrame(() => frame.resolve());
    await frame.promise;
    expect(document.activeElement).toBe(description());

    // Expand More options: optional title + priority (default medium) appear at head before labels/branch/workspace/routing
    await openMoreOptions();
    expect(moreOptionsToggle().getAttribute('aria-expanded')).toBe('true');
    expect(title().required).toBe(false);
    expect(priority().value).toBe('medium');
    expect(description().compareDocumentPosition(title()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(title().compareDocumentPosition(priority()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const labelsField = namedInput('board.field.labels');
    expect(priority().compareDocumentPosition(labelsField) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const group = route('advisor').closest<HTMLElement>('fieldset, [role="radiogroup"]');
    expect(body?.contains(group)).toBe(true);
    const radios = [...group!.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios).toHaveLength(3);
    expect(new Set(radios.map((radio) => radio.name))).toEqual(new Set([route('advisor').name]));
    expect(route('advisor').name).toBeTruthy();
    expect(radios.filter((radio) => radio.checked)).toEqual([route('advisor')]);
  });

  it('creates from a body-only click, using its first nonblank line and saving the full description', async () => {
    const body = '\n  \n  修复登录 retry  \n\nKeep these details.\n  最后一行  \n';
    await openModal();
    await fill(description(), body);
    expect(container.querySelector('[data-testid="task-title-input"]')).toBeNull();
    expect(submit().disabled).toBe(false);
    expectAccentAction(submit());
    expect([...get('kbd', submit()).classList]).toEqual(expect.arrayContaining(['bg-white/8', 'text-white']));
    await click(submit());
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(workspace.id, expect.objectContaining({
      title: '修复登录 retry', description: body.trim(), priority: 'medium', source: 'manual',
    }));
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(get('[data-testid="kanban-col-inbox"]').textContent).toContain('修复登录 retry');
  });

  it.each(['en', 'zh-CN'] as const)('counts explicit title and non-default priority in overrideParts summary and allows title-only submission in %s', async (locale) => {
    await act(() => useAppStore.setState({ locale }));
    await openModal();
    expect(byId('new-task-more-options-summary').textContent).toBe(
      translate(locale, 'board.newTaskModal.moreOptionsHint'),
    );
    await openMoreOptions();
    await fill(title(), 'Explicit custom title');
    await fill(priority(), 'urgent');
    expect(byId('new-task-more-options-badge').textContent).toBe('2');
    const summaryText = byId('new-task-more-options-summary').textContent ?? '';
    expect(summaryText).toContain('Explicit custom title');
    expect(summaryText).toContain(locale === 'zh-CN' ? '紧急' : 'Urgent');

    // Collapsing preserves override badge & summary while removing inputs from DOM/Tab order
    await click(moreOptionsToggle());
    expect(moreOptionsToggle().getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="task-title-input"]')).toBeNull();
    expect(byId('new-task-more-options-badge').textContent).toBe('2');
    expect(byId('new-task-more-options-summary').textContent).toContain('Explicit custom title');

    // Title-only submission (empty description) succeeds
    expect(description().value).toBe('');
    await click(submit());
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(workspace.id, expect.objectContaining({
      title: 'Explicit custom title',
      description: '',
      priority: 'urgent',
      source: 'manual',
    }));
  });

  it.each([
    { target: 'advisor', status: 'inbox', shortcut: { ctrlKey: true } },
    { target: 'dev', status: 'active', shortcut: { metaKey: true } },
    { target: 'none', status: 'inbox', shortcut: null },
  ] as const)('creates a manual task in $status when $target is selected', async ({ target, status, shortcut }) => {
    await openModal();
    await openMoreOptions();
    await click(route(target));
    expect(route(target).checked).toBe(true);
    if (target === 'none') {
      expect(container.querySelector('[data-testid="create-task-queue-only"]')).toBeNull();
    } else {
      expect(queueOnly()).toBeTruthy();
    }
    await fill(title(), '  Chosen title  ');
    await fill(description(), '  A different first line  ');
    if (shortcut) await enter(description(), shortcut);
    else await click(submit());
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(workspace.id, expect.objectContaining({
      title: 'Chosen title', description: 'A different first line', status, source: 'manual',
    }));
    if (target === 'none') {
      expect(handoffTask).not.toHaveBeenCalled();
    } else {
      expect(handoffTask).toHaveBeenCalledExactlyOnceWith('created-1', expect.objectContaining({
        toPaneId: `${workspace.id}-${target}`, kind: 'assign', respectDraftShield: true,
      }), workspace.id);
    }
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('defaults to Dev dispatch in Dev-only workspaces and saves directly to Inbox via independent Queue only button', async () => {
    const devOnly = makeWorkspace('workspace-dev-only', ['dev']);
    await act(() => activate(devOnly));
    await openModal();
    expect(submit().textContent).toContain('Create & Send to dev');
    expect(queueOnly().textContent).toContain('Queue only');
    await fill(description(), 'Hold in backlog');
    await click(queueOnly());
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(devOnly.id, expect.objectContaining({
      title: 'Hold in backlog', status: 'inbox', source: 'manual',
    }));
    expect(handoffTask).not.toHaveBeenCalled();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('uses the selected workspace’s current roles and creates and dispatches only there', async () => {
    const west = makeWorkspace('workspace-west', ['advisor']);
    west.panes[0]!.name = 'West Intake';
    const east = makeWorkspace('workspace-east', ['dev']);
    east.panes[0]!.name = 'East Dev';
    const empty = makeWorkspace('workspace-empty', []);
    const workspaces = [workspace, west, east, empty];
    const summaries = { [west.id]: { runningPaneCount: 0, openTaskCount: 1, enabledPatrolCount: 0 } };
    const refresh = vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({ workspaces, summaries });
    await act(() => useAppStore.setState({ workspaces }));
    await openModal();
    await openMoreOptions();
    expect(destination().value).toBe(workspace.id);
    expect(destination().getAttribute('aria-label')).toBe('Target workspace');

    await fill(destination(), east.id);
    expect(route('dev').checked).toBe(true);
    expect(route('dev').closest('label')?.textContent).toContain('East Dev');
    expect(container.querySelector('[data-testid="new-task-route-advisor"]')).toBeNull();
    expect(byId('new-task-more-options-badge').textContent).toBe('1');
    await fill(destination(), empty.id);
    expect(container.querySelector('[data-testid="create-task-queue-only"]')).toBeNull();
    expect(submit().textContent).toContain('Save to Inbox');
    await fill(destination(), west.id);
    expect(route('advisor').checked).toBe(true);
    expect(route('advisor').closest('label')?.textContent).toContain('West Intake');
    expect(container.querySelector('[data-testid="new-task-route-dev"]')).toBeNull();
    await fill(title(), 'Create in West');
    await click(submit());

    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(west.id, expect.objectContaining({
      title: 'Create in West', status: 'inbox',
    }));
    expect(handoffTask).toHaveBeenCalledExactlyOnceWith('created-1', expect.objectContaining({
      toPaneId: west.panes[0]!.id, kind: 'assign',
    }), west.id);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(useAppStore.getState().activeWorkspaceId).toBe(workspace.id);
    expect(useAppStore.getState().tasks).toEqual([]);
    expect(refresh).toHaveBeenCalledOnce();
    expect(useAppStore.getState().workspaceSummaries[west.id]?.openTaskCount).toBe(1);
  });

  it('requires a new selection if the chosen workspace disappears and preserves queue-only intent', async () => {
    const other = makeWorkspace('workspace-other');
    await act(() => useAppStore.setState({ workspaces: [workspace, other] }));
    await openModal();
    await openMoreOptions();
    await click(route('none'));
    await fill(destination(), other.id);
    expect(route('none').checked).toBe(true);
    await fill(title(), 'Keep my draft');
    expectAccentAction(submit());
    const shortcut = get('kbd', submit()).textContent;
    await act(() => useAppStore.setState({ workspaces: [workspace] }));
    expect(destination().selectedOptions[0]?.textContent).toBe('Workspace no longer available');
    expect(submit().disabled).toBe(true);
    expect([...submit().classList]).toEqual(expect.arrayContaining([
      'cursor-not-allowed', 'border-[var(--border-default)]', 'bg-[var(--bg-elevated)]',
      'text-[var(--text-secondary)]', 'forced-colors:border-[GrayText]', 'forced-colors:text-[GrayText]',
    ]));
    expect(submit().classList.contains('bg-[var(--accent)]')).toBe(false);
    expect(submit().querySelector('kbd')).toBeNull();
    await click(submit());
    await enter(title(), { ctrlKey: true });
    await enter(title(), { metaKey: true });
    expect(apiClient.createTask).not.toHaveBeenCalled();
    expect(title().value).toBe('Keep my draft');
    await fill(destination(), workspace.id);
    expect(submit().disabled).toBe(false);
    expectAccentAction(submit());
    expect(get('kbd', submit()).textContent).toBe(shortcut);
    expect(route('none').checked).toBe(true);
    await enter(title(), { ctrlKey: true });
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(workspace.id, expect.objectContaining({
      title: 'Keep my draft', status: 'inbox',
    }));
    expect(handoffTask).not.toHaveBeenCalled();
  });

  it('auto-expands More options when an explicitly selected workspace disappears while collapsed, preserving typed text and focus', async () => {
    const other = makeWorkspace('workspace-other');
    await act(() => useAppStore.setState({ workspaces: [workspace, other] }));
    await openModal();
    await openMoreOptions();
    await fill(destination(), other.id);
    await click(moreOptionsToggle());
    expect(moreOptionsToggle().getAttribute('aria-expanded')).toBe('false');
    await fill(description(), 'Keep typing while target vanishes');
    await act(() => description().focus());
    expect(document.activeElement).toBe(description());

    // Selected target workspace disappears while panel is collapsed
    await act(() => useAppStore.setState({ workspaces: [workspace] }));
    expect(moreOptionsToggle().getAttribute('aria-expanded')).toBe('true');
    expect(destination().selectedOptions[0]?.textContent).toBe('Workspace no longer available');
    expect(submit().disabled).toBe(true);
    expect(description().value).toBe('Keep typing while target vanishes');
    expect(document.activeElement).toBe(description());

    // Reselecting a valid workspace restores submit without losing the draft
    await fill(destination(), workspace.id);
    expect(submit().disabled).toBe(false);
    expect(description().value).toBe('Keep typing while target vanishes');
  });

  it.each([
    ['click', 'en', 'Optional — leave blank to automatically use the first line of the description.', 'The first line becomes the title unless you enter one.'],
    ['Ctrl+Enter', 'zh-CN', '可选 — 留空时自动截取描述首行作为标题。', '只填描述即可，首行会成为任务标题。'],
  ] as const)('reports a whitespace-only draft inline and focuses its prompt on %s in %s', async (method, locale, titleHint, descHint) => {
    await act(() => useAppStore.setState({ locale }));
    await openModal();
    const descHintId = description().getAttribute('aria-describedby');
    expect(descHintId && document.getElementById(descHintId)?.textContent).toBe(descHint);
    await openMoreOptions();
    const titleHintId = title().getAttribute('aria-describedby');
    expect(titleHintId && document.getElementById(titleHintId)?.textContent).toBe(titleHint);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await fill(title(), '   ');
    await fill(description(), '\n \t\n');
    title().focus();
    if (method === 'click') {
      expect(submit().disabled).toBe(false);
      await click(submit());
    } else {
      await enter(description(), { ctrlKey: true });
    }
    const error = get('[role="alert"]', get('[role="dialog"]'));
    expect(error.textContent?.trim()).toBeTruthy();
    expect(description().getAttribute('aria-describedby')).toBe(error.id);
    expect(document.activeElement).toBe(description());
    expect(apiClient.createTask).not.toHaveBeenCalled();
    expect(handoffTask).not.toHaveBeenCalled();
  });

  it('preserves an unsuccessful draft for retry, then closes and clears it even when its handoff rejects', async () => {
    vi.mocked(apiClient.createTask).mockRejectedValueOnce(new Error('Create failed'));
    handoffTask.mockRejectedValueOnce(new Error('Pane unavailable'));
    await openModal();
    await fill(description(), '  Details  ');
    await openMoreOptions();
    await fill(title(), '  Investigate  ');
    await fill(priority(), 'high');
    await fill(namedInput('board.field.labels'), 'triage, ui');
    await fill(namedInput('board.newTaskModal.branchAria'), 'fix/board');
    await click(route('dev'));
    expect(byId('new-task-more-options-badge').textContent).toBe('5');
    await click(byId('new-task-attachments-add-button'));
    await click(submit());
    expect(get('[role="alert"]', get('[role="dialog"]')).textContent?.trim()).toBeTruthy();
    expect(title().value).toBe('  Investigate  ');
    expect(description().value).toBe('  Details  ');
    expect(priority().value).toBe('high');
    expect(namedInput('board.field.labels').value).toBe('triage, ui');
    expect(namedInput('board.newTaskModal.branchAria').value).toBe('fix/board');
    expect(byId('new-task-attachments-strip').textContent).toContain(attachment.name);
    expect(route('dev').checked).toBe(true);
    expect(handoffTask).not.toHaveBeenCalled();

    await click(submit());
    expect(apiClient.createTask).toHaveBeenCalledTimes(2);
    expect(apiClient.createTask).toHaveBeenLastCalledWith(workspace.id, expect.objectContaining({
      title: 'Investigate', description: 'Details', priority: 'high', labels: ['triage', 'ui'],
      branchName: 'fix/board', status: 'active', source: 'manual', attachments: [attachment],
    }));
    expect(handoffTask).toHaveBeenCalledExactlyOnceWith('created-1', expect.objectContaining({
      toPaneId: `${workspace.id}-dev`, attachments: [attachment],
    }), workspace.id);
    expect(useAppStore.getState().tasks).toHaveLength(1);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    await openModal();
    await openMoreOptions();
    expect(title().value).toBe('');
    expect(description().value).toBe('');
    expect(priority().value).toBe('medium');
    expect(namedInput('board.field.labels').value).toBe('');
    expect(namedInput('board.newTaskModal.branchAria').value).toBe('');
    expect(byId('new-task-attachments-strip').textContent).not.toContain(attachment.name);
    expect(route('advisor').checked).toBe(true);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('reopens a populated draft with its destination and queue-only choice intact', async () => {
    const target = makeWorkspace('second-workspace', ['advisor']);
    await act(() => useAppStore.setState({ workspaces: [workspace, target] }));
    await openModal();
    await fill(description(), 'Prepare the other workspace');
    await openMoreOptions();
    await fill(destination(), target.id);
    await click(route('none'));
    await click(cancel());
    await openModal();
    expect(description().value).toBe('Prepare the other workspace');
    await openMoreOptions();
    expect(destination().value).toBe(target.id);
    expect(route('none').checked).toBe(true);
    await click(submit());
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(target.id, expect.objectContaining({
      title: 'Prepare the other workspace', status: 'inbox',
    }));
    expect(handoffTask).not.toHaveBeenCalled();
  });

  it('does not attach a file picked for a closed composer to the next submission', async () => {
    const pending = Promise.withResolvers<TaskAttachment[]>();
    vi.mocked(window.twentyFourHours!.pickAttachments).mockReturnValueOnce(pending.promise);
    await openModal();
    await click(byId('new-task-attachments-add-button'));
    await click(cancel());
    await openModal();
    await fill(description(), 'Independent task');
    await act(() => pending.resolve([attachment]));
    expect(byId('new-task-attachments-strip').textContent).not.toContain(attachment.name);
    await click(queueOnly());
    expect(vi.mocked(apiClient.createTask).mock.calls[0]?.[1].attachments).toBeUndefined();
  });

  it('keeps route and error on a same-workspace pane refresh and resets both on reopen or workspace change', async () => {
    await openModal();
    await openMoreOptions();
    await click(route('dev'));
    await click(submit());
    const error = get('[role="alert"]').textContent;
    const refreshed = {
      ...workspace,
      panes: workspace.panes.map((pane) => pane.role === 'advisor' ? { ...pane, id: 'new-advisor' } : { ...pane }),
    };
    await act(() => activate(refreshed));
    expect(route('dev').checked).toBe(true);
    expect(get('[role="alert"]').textContent).toBe(error);
    await click(cancel());
    await openModal();
    await openMoreOptions();
    expect(route('advisor').checked).toBe(true);
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await click(route('none'));
    await click(submit());
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    await act(() => activate(makeWorkspace('workspace-b')));
    await openMoreOptions();
    expect(route('advisor').checked).toBe(true);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(['switch workspace', 'close and reopen', 'switch after selecting a destination'] as const)(
    'keeps a newer draft and submission lock when an older creation finishes after %s', async (transition) => {
      const original = Promise.withResolvers<TaskResponse>();
      const current = Promise.withResolvers<TaskResponse>();
      const crossWorkspace = transition === 'switch after selecting a destination';
      const submitWorkspace = crossWorkspace ? makeWorkspace('workspace-destination') : workspace;
      vi.mocked(apiClient.createTask).mockReturnValueOnce(original.promise).mockReturnValueOnce(current.promise);
      const onClose = vi.fn();
      const show = (ws: WorkspaceConfig, open: boolean) => act(() => {
        activate(ws);
        root.render(createElement(NewTaskModal, { key: ws.id, open, onClose }));
      });

      await show(workspace, true);
      if (crossWorkspace) {
        vi.spyOn(apiClient, 'listWorkspaces').mockResolvedValue({ workspaces: [workspace, submitWorkspace] });
        await act(() => useAppStore.setState({ workspaces: [workspace, submitWorkspace] }));
        await openMoreOptions();
        await fill(destination(), submitWorkspace.id);
      } else {
        await openMoreOptions();
      }
      await fill(title(), 'Original submission');
      await click(submit());
      await show(transition === 'close and reopen' ? workspace : makeWorkspace('workspace-b'), false);
      await show(workspace, true);
      expect(submit().disabled).toBe(false);
      await openMoreOptions();
      await fill(title(), 'New draft');
      await click(route('none'));
      await click(submit());

      await act(() => original.resolve({ task: makeTask(submitWorkspace.id, { title: 'Original submission' }, 'first') }));
      expect(handoffTask).toHaveBeenCalledExactlyOnceWith('first', expect.objectContaining({
        toPaneId: `${submitWorkspace.id}-advisor`,
      }), submitWorkspace.id);
      expect(onClose).not.toHaveBeenCalled();
      expect(title().value).toBe('New draft');
      expect(submit().disabled).toBe(true);
      expect(submit().classList.contains('cursor-wait')).toBe(true);
      expectAccentAction(submit());

      await act(() => current.reject(new Error('Retry this draft')));
      expect(submit().disabled).toBe(false);
      expect(title().value).toBe('New draft');
      expect(get('[role="alert"]').textContent).toBeTruthy();
    },
  );

  it('ignores IME Enter including Ctrl/Cmd and legacy 229, then submits the committed text', async () => {
    await openModal();
    await fill(description(), '输入中文');
    await openMoreOptions();
    for (const field of [title(), description()]) {
      for (const keys of composingEnter) await enter(field, keys);
    }
    expect(apiClient.createTask).not.toHaveBeenCalled();
    expect(description().value).toBe('输入中文');
    await enter(description(), { ctrlKey: true });
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(workspace.id, expect.objectContaining({
      title: '输入中文', description: '输入中文', source: 'manual',
    }));
  });
});

describe('BoardView quick create', () => {
  it.each(['click', 'Enter'])('shows busy feedback on queue only and saves without a handoff via %s', async (method) => {
    const create = Promise.withResolvers<TaskResponse>();
    vi.mocked(apiClient.createTask).mockReturnValueOnce(create.promise);
    await fill(quick(), '  Quick task  ');
    const queueButton = byId<HTMLButtonElement>('board-quick-create-submit');
    const dispatchButton = byId<HTMLButtonElement>('board-quick-create-dispatch');
    if (method === 'click') await click(queueButton);
    else await enter(quick());

    expectPendingQuickAction(queueButton, translate('en', 'board.newTaskModal.creating'));
    expect([...queueButton.classList]).toEqual(expect.arrayContaining(['bg-[var(--bg-surface)]', 'text-[var(--text-primary)]']));
    expectLockedQuickAction(dispatchButton, translate('en', 'board.quickCreate.dispatchTo', { name: 'advisor' }));
    expect(dispatchButton.querySelector('svg.lucide-send')).not.toBeNull();
    await click(queueButton);
    await click(dispatchButton);
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(workspace.id, expect.objectContaining({
      title: 'Quick task', source: 'manual', status: 'inbox',
    }));
    await act(() => create.resolve({ task: makeTask(workspace.id, { title: 'Quick task' }) }));
    expect(handoffTask).not.toHaveBeenCalled();
    expect(quick().value).toBe('');
  });

  it('queues a modified Enter when the workspace has no intake pane', async () => {
    await act(() => activate(makeWorkspace(workspace.id, [])));
    await fill(quick(), 'Queue only');
    expect(container.querySelector('[data-testid="board-quick-create-dispatch"]')).toBeNull();
    await enter(quick(), { ctrlKey: true });
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(workspace.id, expect.objectContaining({
      title: 'Queue only', source: 'manual', status: 'inbox',
    }));
    expect(handoffTask).not.toHaveBeenCalled();
    expect(quick().value).toBe('');
  });

  it.each([
    { roles: ['dev', 'advisor'], target: 'advisor', shortcut: null },
    { roles: ['dev', 'advisor'], target: 'advisor', shortcut: { ctrlKey: true } },
    { roles: ['dev'], target: 'dev', shortcut: { metaKey: true } },
  ] satisfies Array<{ roles: PaneRole[]; target: PaneRole; shortcut: KeyboardEventInit | null }>)
  ('dispatches to $target with the intake panes $roles and shortcut $shortcut', async ({ roles, target, shortcut }) => {
    await act(() => activate(makeWorkspace(workspace.id, roles)));
    await fill(quick(), '  Dispatch me  ');
    expectAccentAction(byId<HTMLButtonElement>('board-quick-create-dispatch'));
    if (shortcut) await enter(quick(), shortcut);
    else await click(byId('board-quick-create-dispatch'));
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(workspace.id, expect.objectContaining({
      title: 'Dispatch me', source: 'manual',
    }));
    expect(handoffTask).toHaveBeenCalledExactlyOnceWith('created-1', expect.objectContaining({
      toPaneId: `${workspace.id}-${target}`, kind: 'assign', respectDraftShield: true,
    }), workspace.id);
    expect(quick().value).toBe('');
  });

  it.each(['en', 'zh-CN'] as const)('shows busy feedback and preserves the draft on failed create in %s', async (locale) => {
    await act(() => useAppStore.setState({ locale }));
    const create = Promise.withResolvers<TaskResponse>();
    vi.mocked(apiClient.createTask).mockReturnValueOnce(create.promise);
    handoffTask.mockRejectedValueOnce(new Error('Dispatch failed'));
    await fill(quick(), '  Preserve this  ');
    await click(byId('board-quick-create-attach'));
    const pending = byId<HTMLButtonElement>('board-quick-create-dispatch');
    const queueButton = byId<HTMLButtonElement>('board-quick-create-submit');
    await click(pending);
    expectPendingQuickAction(pending, translate(locale, 'board.newTaskModal.creating'));
    expectAccentAction(pending);
    expect(pending.querySelector('svg.lucide-send')).toBeNull();
    expectLockedQuickAction(queueButton, translate(locale, 'board.quickCreate.add'));
    await click(queueButton);
    await click(pending);
    expect(apiClient.createTask).toHaveBeenCalledTimes(1);
    await act(() => create.reject(new Error('Create failed')));
    expect(quick().value).toBe('  Preserve this  ');
    expect(byId('board-quick-create-attachments-row').textContent).toContain(attachment.name);
    expect(handoffTask).not.toHaveBeenCalled();

    const retry = byId<HTMLButtonElement>('board-quick-create-dispatch');
    expect(retry.disabled).toBe(false);
    expect(get('span[aria-hidden="false"]', retry).textContent).toBe(translate(locale, 'board.quickCreate.dispatchTo', { name: 'advisor' }));
    expect(retry.querySelector('svg.lucide-send')).not.toBeNull();
    await click(retry);
    expect(apiClient.createTask).toHaveBeenCalledTimes(2);
    expect(apiClient.createTask).toHaveBeenLastCalledWith(workspace.id, expect.objectContaining({
      title: 'Preserve this', source: 'manual', attachments: [attachment],
    }));
    expect(handoffTask).toHaveBeenCalledExactlyOnceWith('created-1', expect.objectContaining({
      toPaneId: `${workspace.id}-advisor`, attachments: [attachment],
    }), workspace.id);
    expect(quick().value).toBe('');
    expect(container.querySelector('[data-testid="board-quick-create-attachments-row"]')).toBeNull();
    expect(useAppStore.getState().tasks).toHaveLength(1);
  });

  it('resets the quick draft on a workspace switch and dispatches the old task to its original pane', async () => {
    const original = Promise.withResolvers<TaskResponse>();
    const current = Promise.withResolvers<TaskResponse>();
    vi.mocked(apiClient.createTask).mockReturnValueOnce(original.promise).mockReturnValueOnce(current.promise);
    await fill(quick(), 'Queue for Advisor');
    await click(byId('board-quick-create-attach'));
    expect(byId('board-quick-create-attachments-row').textContent).toContain(attachment.name);
    await enter(quick(), { ctrlKey: true });

    const next = makeWorkspace('workspace-b');
    await act(() => activate(next));
    expect(quick().value).toBe('');
    expect(quick().readOnly).toBe(false);
    expect(container.querySelector('[data-testid="board-quick-create-attachments-row"]')).toBeNull();
    await fill(quick(), 'Draft on B');
    await enter(quick());

    await act(() => original.resolve({ task: makeTask(workspace.id, { title: 'Queue for Advisor' }, 'quick-a') }));
    expect(handoffTask).toHaveBeenCalledExactlyOnceWith('quick-a', expect.objectContaining({
      toPaneId: `${workspace.id}-advisor`, attachments: [attachment],
    }), workspace.id);
    expect(quick().value).toBe('Draft on B');
    expect(quick().readOnly).toBe(true);
    expect(byId('board-quick-create-submit').getAttribute('aria-busy')).toBe('true');
    expect(byId('board-quick-create-dispatch').getAttribute('aria-busy')).toBe('false');
    await act(() => current.reject(new Error('Keep draft B')));
    expect(quick().readOnly).toBe(false);
    expect(byId('board-quick-create-submit').getAttribute('aria-busy')).toBe('false');
    expect(quick().value).toBe('Draft on B');
  });

  it('ignores a pending attachment picker after switching away and back', async () => {
    await click(byId('board-quick-create-attach'));
    const picked = Promise.withResolvers<TaskAttachment[]>();
    vi.mocked(window.twentyFourHours!.pickAttachments).mockReturnValueOnce(picked.promise);
    await click(byId('board-quick-attachments-add-button'));
    await act(() => activate(makeWorkspace('workspace-b')));
    await act(() => activate(workspace));
    await act(() => picked.resolve([{ ...attachment, id: 'late', path: '/tmp/late.log', name: 'late.log' }]));
    expect(container.querySelector('[data-testid="board-quick-create-attachments-row"]')).toBeNull();
  });

  it('ignores composing and 229 Enter for both queue and dispatch, then accepts normal Enter', async () => {
    await fill(quick(), '中文输入');
    for (const keys of composingEnter) await enter(quick(), keys);
    expect(apiClient.createTask).not.toHaveBeenCalled();
    expect(handoffTask).not.toHaveBeenCalled();
    expect(quick().value).toBe('中文输入');
    await enter(quick());
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(workspace.id, expect.objectContaining({
      title: '中文输入', source: 'manual', status: 'inbox',
    }));
    expect(handoffTask).not.toHaveBeenCalled();
  });

  it('preserves the quick title and its attachments together across an Escape dismissal', async () => {
    await fill(quick(), 'Investigate the attached log');
    await click(byId('board-quick-create-attach'));
    await act(() => quick().focus());
    for (const composing of [true, false]) {
      await act(() => {
        quick().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: composing, bubbles: true, cancelable: true }));
      });
      expect(document.activeElement === quick()).toBe(composing);
      expect(quick().value).toBe('Investigate the attached log');
      expect(byId('board-quick-create-attachments-row').textContent).toContain(attachment.name);
      expect(apiClient.createTask).not.toHaveBeenCalled();
    }
    await act(() => quick().focus());
    await enter(quick());
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(workspace.id, expect.objectContaining({
      title: 'Investigate the attached log', attachments: [attachment],
    }));
    expect(container.querySelector('[data-testid="board-quick-create-attachments-row"]')).toBeNull();
  });

  it.each(['quick input', 'new task dialog'])('prevents a second card dispatch while a task created via %s is being delivered', async (origin) => {
    const delivery = Promise.withResolvers<boolean>();
    handoffTask.mockReturnValueOnce(delivery.promise);
    if (origin === 'quick input') {
      await fill(quick(), 'Create and deliver');
      await enter(quick(), { ctrlKey: true });
    } else {
      await openModal();
      await fill(description(), 'Create and deliver');
      await click(submit());
    }
    const button = byId<HTMLButtonElement>('task-quick-dispatch-created-1');
    try {
      expect(button.disabled).toBe(true);
      await click(button);
      expect(handoffTask).toHaveBeenCalledTimes(1);
    } finally {
      await act(() => delivery.resolve(false));
    }
    expect(button.disabled).toBe(false);
  });

  it('finds a copied task ID in collapsed history and keeps the search when dismissed with Escape', async () => {
    const archived = { ...makeTask(workspace.id, { title: 'Investigate review' }, 'copied-uuid'), archived: true };
    await act(() => useAppStore.setState({ tasks: [archived] }));
    await click(byId('toggle-done-column'));
    await click(byId('done-source-patrol'));
    await click(byId('toggle-done-column'));
    await click(byId('board-filter-trigger'));
    const search = byId<HTMLInputElement>('board-search');
    await fill(search, archived.id);
    const escape = (isComposing: boolean) => act(() => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing, bubbles: true, cancelable: true }));
    });
    await escape(true);
    expect(byId('board-search')).toBe(search);
    await escape(false);
    expect(document.activeElement).toBe(byId('board-filter-trigger'));
    expect(byId('board-filter-results').textContent).toBe(translate('en', 'board.filter.results', { active: 0, done: 1 }));
    await click(byId('board-show-done-matches'));
    expect(byId('kanban-col-done').contains(byId(`task-card-${archived.id}`))).toBe(true);
    expect(document.activeElement).toBe(byId('toggle-done-column'));
    await click(byId('board-filter-trigger'));
    expect(byId<HTMLInputElement>('board-search').value).toBe(archived.id);
    await fill(byId('board-search'), 'unmatched query');
    expect(byId('board-filter-results').textContent).toBe(translate('en', 'board.filter.noMatches'));
    await click(byId('board-filter-clear'));
    expect(byId(`task-card-${archived.id}`)).toBeTruthy();
  });

  it('shows non-overlapping flex inline & narrow quick-create hints without focus/blur layout shift, uses high-contrast focus borders, and filters board lanes & Done section by assignee and source', async () => {
    const group = () => byId('board-quick-create-group');
    const column = () => byId('board-quick-create-column');
    const box = () => byId('board-quick-create-box');
    const hint = () => container.querySelector('[data-testid="board-quick-create-hint"]');
    const narrowHint = () => container.querySelector('[data-testid="board-quick-create-hint-narrow"]');
    const attach = () => byId('board-quick-create-attach');

    const initialGroupClassName = group().className;
    expect(column().classList.contains('@container/quickbox')).toBe(true);
    expect(column().classList.contains('flex-[1_1_10rem]')).toBe(true);
    expect(box().classList.contains('flex')).toBe(true);
    expect(box().classList.contains('focus-within:border-[var(--accent-fg)]')).toBe(true);
    expect(quick().classList.contains('flex-1')).toBe(true);
    expect(quick().classList.contains('min-w-[5rem]')).toBe(true);
    expect(box().contains(hint())).toBe(true);
    expect(box().contains(narrowHint())).toBe(false);

    // Wide-screen hint sits strictly after input and before attach button in flex flow (no absolute overlay),
    // keyed to the quick-create column's own @container/quickbox width so medium toolbars with Queue/Dispatch
    // and attention chips yield cleanly to the below-box narrow hint instead of pushing attach into submit buttons.
    expect(quick().compareDocumentPosition(hint()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(hint()!.compareDocumentPosition(attach()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(hint()!.classList.contains('absolute')).toBe(false);
    expect(hint()!.classList.contains('hidden')).toBe(true);
    expect(hint()!.classList.contains('@[26rem]/quickbox:inline')).toBe(true);
    expect(hint()!.classList.contains('shrink-0')).toBe(true);
    expect(hint()!.classList.contains('opacity-0')).toBe(true);
    expect(hint()!.classList.contains('opacity-100')).toBe(false);
    expect(attach().classList.contains('shrink-0')).toBe(true);
    expect(narrowHint()!.classList.contains('@[26rem]/quickbox:hidden')).toBe(true);
    expect(narrowHint()!.classList.contains('absolute')).toBe(false);
    expect(narrowHint()!.classList.contains('truncate')).toBe(false);
    expect(narrowHint()!.classList.contains('opacity-0')).toBe(true);
    expect(hint()?.textContent).toContain('Enter queue');
    expect(hint()?.textContent).toContain('+Enter dispatch');
    expect(narrowHint()?.textContent).toContain('Enter queue');
    expect(narrowHint()?.textContent).toContain('+Enter dispatch');

    // Focus reveals hints via opacity-100 without changing flex-basis or causing 0px reflow; blur returns empty hints to quiet opacity-0;
    // non-empty text keeps both hints mounted and visible (opacity-100) even after blur until input is cleared.
    await act(() => {
      quick().dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(group().className).toBe(initialGroupClassName);
    expect(hint()).not.toBeNull();
    expect(narrowHint()).not.toBeNull();
    expect(hint()!.classList.contains('opacity-100')).toBe(true);
    expect(narrowHint()!.classList.contains('opacity-100')).toBe(true);
    await act(() => {
      quick().dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(group().className).toBe(initialGroupClassName);
    expect(hint()!.classList.contains('opacity-0')).toBe(true);
    expect(narrowHint()!.classList.contains('opacity-0')).toBe(true);
    await fill(quick(), '   ');
    expect(hint()!.classList.contains('opacity-100')).toBe(true);
    expect(narrowHint()!.classList.contains('opacity-100')).toBe(true);
    await fill(quick(), 'x');
    expect(group().className).toBe(initialGroupClassName);
    expect(hint()).not.toBeNull();
    expect(narrowHint()).not.toBeNull();
    expect(hint()!.classList.contains('opacity-100')).toBe(true);
    expect(narrowHint()!.classList.contains('opacity-100')).toBe(true);
    await fill(quick(), '');
    expect(group().className).toBe(initialGroupClassName);
    expect(hint()).not.toBeNull();
    expect(narrowHint()).not.toBeNull();
    expect(hint()!.classList.contains('opacity-0')).toBe(true);
    expect(narrowHint()!.classList.contains('opacity-0')).toBe(true);

    // Seed tasks across lanes + Done with varied assignees and sources
    const manualDevActive: Task = {
      ...makeTask(workspace.id, { title: 'Manual Dev Active', status: 'active' }, 't-man-dev'),
      source: 'manual',
      assignedPaneId: workspace.panes[0]!.id,
    };
    const patrolUnassignedInbox: Task = {
      ...makeTask(workspace.id, { title: 'Patrol Inbox Finding', status: 'inbox' }, 't-pat-un'),
      source: 'patrol',
    };
    const webhookAgentDone: Task = {
      ...makeTask(workspace.id, { title: 'Webhook Done Item', status: 'done' }, 't-web-done'),
      source: 'webhook',
      assignedPaneId: workspace.panes[1]!.id,
    };
    await act(() => {
      useAppStore.setState({ tasks: [manualDevActive, patrolUnassignedInbox, webhookAgentDone] });
    });

    await click(byId('board-filter-trigger'));
    expect(byId('board-search').classList.contains('focus:border-[var(--accent-fg)]')).toBe(true);
    expect(byId('board-search').classList.contains('focus:border-[var(--accent)]')).toBe(false);
    expect(container.querySelector('[data-testid="board-filter-active-dot"]')).toBeNull();

    // Filter by unassigned -> shows only Patrol Inbox Finding
    await click(byId('board-assignee-unassigned'));
    expect(byId('board-filter-active-dot')).toBeTruthy();
    expect(get('[data-testid="kanban-col-inbox"]').textContent).toContain('Patrol Inbox Finding');
    expect(get('[data-testid="kanban-col-active"]').textContent).not.toContain('Manual Dev Active');

    // Filter by Dev pane -> shows Manual Dev Active, hides Patrol Inbox Finding
    await click(byId(`board-assignee-${workspace.panes[0]!.id}`));
    expect(get('[data-testid="kanban-col-active"]').textContent).toContain('Manual Dev Active');
    expect(get('[data-testid="kanban-col-inbox"]').textContent).not.toContain('Patrol Inbox Finding');

    // Reset assignee filter and filter by source 'agent' -> matches webhook Done task too
    await click(byId('board-assignee-all'));
    await click(byId('board-source-agent'));
    await click(byId('toggle-done-column'));
    expect(get('[data-testid="kanban-col-done"]').textContent).toContain('Webhook Done Item');
    expect(get('[data-testid="kanban-col-inbox"]').textContent).not.toContain('Patrol Inbox Finding');
    expect(get('[data-testid="kanban-col-active"]').textContent).not.toContain('Manual Dev Active');

    // Clear all filters restores full board + Done count and clears red dot
    await click(byId('board-filter-clear'));
    expect(container.querySelector('[data-testid="board-filter-active-dot"]')).toBeNull();
    expect(get('[data-testid="kanban-col-inbox"]').textContent).toContain('Patrol Inbox Finding');
    expect(get('[data-testid="kanban-col-active"]').textContent).toContain('Manual Dev Active');
  });
});

it.each(['advisor', 'dev'] as const)('finishes the delayed %s dispatch in A after switching to B', async (role) => {
  const next = makeWorkspace('workspace-b');
  const taskA = makeTask(workspace.id, { title: 'Created on A' }, 'created-a');
  const taskB = makeTask(next.id, { title: 'Already on B' }, 'existing-b');
  const createResponse = Promise.withResolvers<TaskResponse>();
  const handoffResponse = Promise.withResolvers<CreateHandoffResponse>();
  vi.mocked(apiClient.createTask).mockReturnValueOnce(createResponse.promise);
  vi.spyOn(apiClient, 'handoffTask').mockReturnValueOnce(handoffResponse.promise);
  await act(() => useAppStore.setState({ handoffTask: initialState.handoffTask }));

  const assignment: CreateHandoffRequest = {
    toPaneId: `${workspace.id}-${role}`, kind: 'assign', message: 'Handle task A', respectDraftShield: true,
  };
  await openModal();
  await openMoreOptions();
  await click(route(role));
  await fill(title(), taskA.title);
  await click(submit());
  expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(workspace.id, expect.objectContaining({ title: taskA.title }));
  expect(apiClient.handoffTask).not.toHaveBeenCalled();

  await act(() => {
    activate(next);
    useAppStore.setState({ tasks: [taskB], handoffs: [] });
  });
  await act(async () => {
    createResponse.resolve({ task: taskA });
    await createResponse.promise;
  });
  expect(apiClient.handoffTask).toHaveBeenCalledExactlyOnceWith(workspace.id, taskA.id, expect.objectContaining({
    toPaneId: assignment.toPaneId, kind: 'assign',
  }));
  await act(async () => {
    handoffResponse.resolve({
      task: { ...taskA, assignedPaneId: assignment.toPaneId },
      escalated: false,
      handoff: {
        ...assignment,
        id: 'handoff-a',
        workspaceId: workspace.id,
        taskId: taskA.id,
        toRole: role,
        escalatedToAdvisor: false,
        deliveryStatus: 'delivered',
        respectDraftShield: true,
        createdAt: timestamp,
      },
    });
    await handoffResponse.promise;
  });
  expect(useAppStore.getState().tasks).toEqual([taskB]);
  expect(useAppStore.getState().handoffs).toEqual([]);
});

describe('Attachment upload concurrency guards (Task #87 R2)', () => {
  it('disables NewTaskModal submit buttons & Ctrl+Enter while an attachment upload is in flight, then submits with the attachment (R2 #1)', async () => {
    const pendingPick = Promise.withResolvers<TaskAttachment[]>();
    vi.mocked(window.twentyFourHours!.pickAttachments).mockReturnValueOnce(pendingPick.promise);

    await openModal();
    await fill(description(), 'Fix remote screenshot upload');
    await click(byId('new-task-attachments-add-button'));

    expect((submit() as HTMLButtonElement).disabled).toBe(true);
    expect((queueOnly() as HTMLButtonElement).disabled).toBe(true);
    expect(byId('new-task-uploading-hint')).toBeTruthy();

    // Ctrl+Enter while uploading must NOT create or dispatch a task without the attachment
    const form = byId('new-task-modal').querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(apiClient.createTask).not.toHaveBeenCalled();
    expect(handoffTask).not.toHaveBeenCalled();

    // Resolving upload re-enables submission and attaches the uploaded file to both task & handoff
    await act(async () => {
      pendingPick.resolve([attachment]);
      await pendingPick.promise;
    });
    expect((submit() as HTMLButtonElement).disabled).toBe(false);
    expect((queueOnly() as HTMLButtonElement).disabled).toBe(false);
    expect(container.querySelector('[data-testid="new-task-uploading-hint"]')).toBeNull();

    await click(submit());
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(
      workspace.id,
      expect.objectContaining({ attachments: [attachment] }),
    );
    expect(handoffTask).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ attachments: [attachment] }),
      workspace.id,
    );
  });

  it('disables BoardView quick-create buttons & Enter/Ctrl+Enter while an attachment upload is in flight (R2 #1)', async () => {
    const pendingPick = Promise.withResolvers<TaskAttachment[]>();
    vi.mocked(window.twentyFourHours!.pickAttachments).mockReturnValueOnce(pendingPick.promise);

    await fill(quick(), 'Quick task with pending upload');
    await click(byId('board-quick-create-attach'));

    expect((byId('board-quick-create-submit') as HTMLButtonElement).disabled).toBe(true);
    expect((byId('board-quick-create-dispatch') as HTMLButtonElement).disabled).toBe(true);
    expect(byId('board-quick-uploading-hint')).toBeTruthy();

    await enter(quick());
    await enter(quick(), { ctrlKey: true });
    expect(apiClient.createTask).not.toHaveBeenCalled();
    expect(handoffTask).not.toHaveBeenCalled();

    await act(async () => {
      pendingPick.resolve([attachment]);
      await pendingPick.promise;
    });
    expect((byId('board-quick-create-submit') as HTMLButtonElement).disabled).toBe(false);
    expect((byId('board-quick-create-dispatch') as HTMLButtonElement).disabled).toBe(false);
    expect(container.querySelector('[data-testid="board-quick-uploading-hint"]')).toBeNull();

    await enter(quick(), { ctrlKey: true });
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(
      workspace.id,
      expect.objectContaining({ attachments: [attachment] }),
    );
    expect(handoffTask).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ attachments: [attachment] }),
      workspace.id,
    );
  });

  it('does not resurrect a deleted attachment when an in-flight upload resolves in NativeAttachmentStrip (R2 #3)', async () => {
    const attA: TaskAttachment = {
      id: 'att-a',
      path: '/tmp/old-a.png',
      name: 'old-a.png',
      kind: 'image',
    };
    const attB: TaskAttachment = {
      id: 'att-b',
      path: '/tmp/new-b.png',
      name: 'new-b.png',
      kind: 'image',
    };

    const secondPick = Promise.withResolvers<TaskAttachment[]>();
    vi.mocked(window.twentyFourHours!.pickAttachments)
      .mockResolvedValueOnce([attA])
      .mockReturnValueOnce(secondPick.promise);

    await openModal();
    await fill(description(), 'Delete A while B is uploading');
    // 1. Add attA first
    await click(byId('new-task-attachments-add-button'));
    expect(byId('attachment-chip-att-a')).toBeTruthy();

    // 2. Start async upload of attB
    await click(byId('new-task-attachments-add-button'));
    // 3. Delete attA while attB is still uploading
    await click(byId('attachment-remove-att-a'));
    expect(container.querySelector('[data-testid="attachment-chip-att-a"]')).toBeNull();

    // 4. Resolve attB -> attA MUST NOT come back
    await act(async () => {
      secondPick.resolve([attB]);
      await secondPick.promise;
    });
    expect(container.querySelector('[data-testid="attachment-chip-att-a"]')).toBeNull();
    expect(byId('attachment-chip-att-b')).toBeTruthy();

    await click(queueOnly());
    expect(apiClient.createTask).toHaveBeenCalledExactlyOnceWith(
      workspace.id,
      expect.objectContaining({ attachments: [attB] }),
    );
  });

  it('prevents stale-closure resurrection and cross-task write leakage in TaskDetailDrawer during async upload (R2 #3)', async () => {
    const attA: TaskAttachment = {
      id: 'drawer-a',
      path: '/tmp/drawer-a.png',
      name: 'drawer-a.png',
      kind: 'image',
    };
    const attB: TaskAttachment = {
      id: 'drawer-b',
      path: '/tmp/drawer-b.png',
      name: 'drawer-b.png',
      kind: 'image',
    };

    const task1 = makeTask(workspace.id, { title: 'Task 1', attachments: [attA] }, 'task-drawer-1');
    const task2 = makeTask(workspace.id, { title: 'Task 2', attachments: [] }, 'task-drawer-2');
    const updateTaskSpy = vi.fn().mockImplementation(async (taskId: string, patch: Partial<Task>) => {
      useAppStore.setState((state) => ({
        tasks: state.tasks.map((t) => (t.id === taskId ? { ...t, ...patch } : t)),
      }));
      return useAppStore.getState().tasks.find((t) => t.id === taskId) ?? null;
    });

    useAppStore.setState({
      tasks: [task1, task2],
      selectedTaskId: task1.id,
      updateTask: updateTaskSpy,
    });

    const drawerHost = document.createElement('div');
    document.body.appendChild(drawerHost);
    const drawerRoot = createRoot(drawerHost);

    function DrawerHarness({ activeId }: { activeId: string }) {
      const currentTask = useAppStore((s) => s.tasks.find((item) => item.id === activeId))!;
      return createElement(TaskDetailDrawer, {
        task: currentTask,
        onClose: () => {},
      });
    }

    try {
      await act(() => drawerRoot.render(createElement(DrawerHarness, { activeId: task1.id })));

      // Case 1: Delete attA on Task 1 while attB is uploading -> attA MUST NOT resurrect
      const uploadForTask1 = Promise.withResolvers<TaskAttachment[]>();
      vi.mocked(window.twentyFourHours!.pickAttachments).mockReturnValueOnce(uploadForTask1.promise);

      const addBtn = drawerHost.querySelector<HTMLElement>('[data-testid="drawer-attachments-add-button"]')!;
      await act(async () => addBtn.click());

      const removeA = drawerHost.querySelector<HTMLElement>('[data-testid="attachment-remove-drawer-a"]')!;
      await act(async () => removeA.click());
      expect(updateTaskSpy).toHaveBeenLastCalledWith(task1.id, { attachments: [] });

      await act(async () => {
        uploadForTask1.resolve([attB]);
        await uploadForTask1.promise;
      });
      expect(updateTaskSpy).toHaveBeenLastCalledWith(task1.id, { attachments: [attB] });

      // Case 2: Start upload on Task 1, switch drawer to Task 2 before resolve -> Task 2 MUST NOT receive it
      updateTaskSpy.mockClear();
      const staleUpload = Promise.withResolvers<TaskAttachment[]>();
      vi.mocked(window.twentyFourHours!.pickAttachments).mockReturnValueOnce(staleUpload.promise);

      const addBtn2 = drawerHost.querySelector<HTMLElement>('[data-testid="drawer-attachments-add-button"]')!;
      await act(async () => addBtn2.click());

      await act(() => {
        useAppStore.setState({ selectedTaskId: task2.id });
        drawerRoot.render(createElement(DrawerHarness, { activeId: task2.id }));
      });

      await act(async () => {
        staleUpload.resolve([{ id: 'late-c', path: '/tmp/late-c.png', name: 'late-c.png', kind: 'image' }]);
        await staleUpload.promise;
      });

      expect(updateTaskSpy).not.toHaveBeenCalled();
    } finally {
      await act(() => drawerRoot.unmount());
      drawerHost.remove();
    }
  });

  it('locks BatchTaskChecklist submit, queue-only, and Ctrl+Enter while an upload from NewTaskModal is in flight (R3 #1)', async () => {
    const pendingUpload = Promise.withResolvers<TaskAttachment[]>();
    vi.mocked(window.twentyFourHours!.pickAttachments).mockReturnValueOnce(pendingUpload.promise);

    await openModal();
    await fill(description(), 'First batch task\nSecond batch task');

    // Start an async attachment upload, then switch to batch preview before it finishes
    await click(byId('new-task-attachments-add-button'));
    await click(byId('new-task-batch-preview-toggle'));

    expect(byId('batch-task-checklist')).toBeTruthy();
    expect(byId('batch-task-uploading-hint')).toBeTruthy();
    expect((byId('batch-task-submit') as HTMLButtonElement).disabled).toBe(true);
    expect((byId('batch-task-queue-only') as HTMLButtonElement).disabled).toBe(true);

    // Ctrl+Enter while uploading must NOT submit batch tasks
    await act(async () => {
      byId('batch-task-checklist').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(apiClient.createTask).not.toHaveBeenCalled();
    expect(handoffTask).not.toHaveBeenCalled();

    // Resolving upload unlocks batch submit and attaches the uploaded file to every created & handed-off task
    await act(async () => {
      pendingUpload.resolve([attachment]);
      await pendingUpload.promise;
    });
    expect(container.querySelector('[data-testid="batch-task-uploading-hint"]')).toBeNull();
    expect((byId('batch-task-submit') as HTMLButtonElement).disabled).toBe(false);
    expect((byId('batch-task-queue-only') as HTMLButtonElement).disabled).toBe(false);

    await click(byId('batch-task-submit'));
    expect(apiClient.createTask).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(apiClient.createTask).mock.calls) {
      expect(call[1]).toMatchObject({ attachments: [attachment] });
    }
    expect(handoffTask).toHaveBeenCalledTimes(2);
    for (const call of handoffTask.mock.calls) {
      expect(call[1]).toMatchObject({ attachments: [attachment] });
    }
  });

  it('serializes in-flight delete PATCH and concurrent upload append in TaskDetailDrawer so only the new attachment remains (R3 #2)', async () => {
    const attA: TaskAttachment = {
      id: 'serial-a',
      path: '/tmp/serial-a.png',
      name: 'serial-a.png',
      kind: 'image',
    };
    const attB: TaskAttachment = {
      id: 'serial-b',
      path: '/tmp/serial-b.png',
      name: 'serial-b.png',
      kind: 'image',
    };

    const task1 = makeTask(workspace.id, { title: 'Concurrent Task', attachments: [attA] }, 'task-serial-1');
    const deletePatchDeferred = Promise.withResolvers<void>();
    const appliedPatches: Array<{ taskId: string; attachments?: TaskAttachment[] }> = [];

    const updateTaskSpy = vi.fn().mockImplementation(async (taskId: string, patch: Partial<Task>) => {
      appliedPatches.push({ taskId, attachments: patch.attachments ? [...patch.attachments] : undefined });
      if (appliedPatches.length === 1) {
        // Hold the delete PATCH in flight while the upload resolves
        await deletePatchDeferred.promise;
      }
      useAppStore.setState((state) => ({
        tasks: state.tasks.map((t) => (t.id === taskId ? { ...t, ...patch } : t)),
      }));
      return useAppStore.getState().tasks.find((t) => t.id === taskId) ?? null;
    });

    useAppStore.setState({
      tasks: [task1],
      selectedTaskId: task1.id,
      updateTask: updateTaskSpy,
    });

    const drawerHost = document.createElement('div');
    document.body.appendChild(drawerHost);
    const drawerRoot = createRoot(drawerHost);

    function SerialDrawerHarness() {
      const currentTask = useAppStore((s) => s.tasks.find((item) => item.id === task1.id))!;
      return createElement(TaskDetailDrawer, {
        task: currentTask,
        onClose: () => {},
      });
    }

    try {
      await act(() => drawerRoot.render(createElement(SerialDrawerHarness)));

      // 1. Start uploading attB
      const pendingUpload = Promise.withResolvers<TaskAttachment[]>();
      vi.mocked(window.twentyFourHours!.pickAttachments).mockReturnValueOnce(pendingUpload.promise);
      const addBtn = drawerHost.querySelector<HTMLElement>('[data-testid="drawer-attachments-add-button"]')!;
      await act(async () => addBtn.click());

      // 2. Click delete on attA -> delete PATCH starts and remains in flight (store STILL has [attA])
      const removeA = drawerHost.querySelector<HTMLElement>('[data-testid="attachment-remove-serial-a"]')!;
      await act(async () => removeA.click());
      expect(appliedPatches).toEqual([{ taskId: task1.id, attachments: [] }]);
      expect(useAppStore.getState().tasks[0]?.attachments).toEqual([attA]);

      // 3. Upload attB finishes BEFORE delete PATCH resolves -> append PATCH MUST wait in queue
      await act(async () => {
        pendingUpload.resolve([attB]);
        await pendingUpload.promise;
      });
      expect(appliedPatches).toHaveLength(1);

      // 4. Resolve delete PATCH -> queued append runs against latest [] and writes ONLY [attB]
      await act(async () => {
        deletePatchDeferred.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(appliedPatches).toEqual([
        { taskId: task1.id, attachments: [] },
        { taskId: task1.id, attachments: [attB] },
      ]);
      expect(useAppStore.getState().tasks[0]?.attachments).toEqual([attB]);
    } finally {
      await act(() => drawerRoot.unmount());
      drawerHost.remove();
    }
  });
});
