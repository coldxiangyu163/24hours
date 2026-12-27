// @vitest-environment happy-dom
import { act, createElement, Fragment, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CreateHandoffRequest,
  CreateHandoffResponse,
  CreateTaskRequest,
  PaneRole,
  OrderReceipt,
  Task,
  TaskAttachment,
  TaskResponse,
  WorkspaceConfig,
} from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { BoardView } from '../src/components/board/BoardView';
import { clearWindowDrafts, detailDraftKey, draftKey, readWindowDraft } from '../src/store/windowDrafts';
import { NewTaskModal } from '../src/components/board/NewTaskModal';
import { TaskDetailDrawer } from '../src/components/board/TaskDetailDrawer';
import { TopBar } from '../src/components/layout/TopBar';
import { translate, type TranslationKey } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';
import { HANDOFF_WITHDRAWN_REASON } from '@24hours/shared';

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
    createElement(BoardView, { newTaskModalOpen: open, onNewTask: () => setOpen(true) }),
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
  clearWindowDrafts();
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
    { target: 'dev', status: 'inbox', shortcut: { metaKey: true } },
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
        toPaneId: `${workspace.id}-${target}`, kind: 'assign', respectDraftShield: true, waitForIdle: true, queueIfStopped: true,
      }), workspace.id);
    }
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each([false, true])('saves tasks without injecting generated prose into a running shell (batch %s)', async batch => {
    const team = makeWorkspace('shell-only', ['dev', 'advisor']);
    for (const p of team.panes) p.adapterId = 'shell';
    await act(() => activate(team));
    await openModal();
    expect(submit().textContent).toContain('Save to Inbox');
    expect(byId('new-task-delivery-notice').textContent).toContain('Shell');
    await fill(description(), batch ? 'First note\nSecond note' : 'First note');
    if (batch) {
      await click(byId('new-task-batch-preview-toggle'));
      expect(byId<HTMLSelectElement>('batch-task-dispatch-select').options).toHaveLength(1);
      await click(byId('batch-task-submit'));
    } else await enter(description(), { ctrlKey: true });
    expect(apiClient.createTask).toHaveBeenCalledTimes(batch ? 2 : 1);
    for (const [, payload] of vi.mocked(apiClient.createTask).mock.calls) expect(payload.status).toBe('inbox');
    expect(handoffTask).not.toHaveBeenCalled();
  });

  it('offers an agent instead of a shell for both Advisor intake and direct Dev assignments', async () => {
    const team = makeWorkspace('mixed', ['advisor', 'dev', 'dev']);
    team.panes[0]!.adapterId = team.panes[1]!.adapterId = 'shell';
    const developer = team.panes[2]!;
    developer.id = 'agent-dev';
    developer.name = 'Agent Dev';
    await act(() => activate(team));
    await openModal();
    await openMoreOptions();
    expect(submit().textContent).toContain('Agent Dev');
    expect(container.querySelector('[data-testid="new-task-route-advisor"]')).toBeNull();
    expect(container.querySelector('[data-testid="new-task-recipient"]')).toBeNull();
    await fill(description(), 'A task for the actual developer');
    await click(submit());
    expect(handoffTask).toHaveBeenCalledExactlyOnceWith('created-1', expect.objectContaining({ toPaneId: developer.id }), team.id);
  });

  it('defaults to Dev dispatch in Dev-only workspaces and saves directly to Inbox via independent Save to Inbox button', async () => {
    const devOnly = makeWorkspace('workspace-dev-only', ['dev']);
    await act(() => activate(devOnly));
    await openModal();
    expect(submit().textContent).toContain('Create & Send to dev');
    expect(queueOnly().textContent).toContain('Save to Inbox');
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
    const [initial, retry] = vi.mocked(apiClient.createTask).mock.calls;
    expect(initial[1].clientRequestId).toBeTruthy();
    expect(retry[1].clientRequestId).toBe(initial[1].clientRequestId);
    expect(handoffTask.mock.calls[0]![1].creationRequestId).toBe(initial[1].clientRequestId);
    expect(apiClient.createTask).toHaveBeenLastCalledWith(workspace.id, expect.objectContaining({
      title: 'Investigate', description: 'Details', priority: 'high', labels: ['triage', 'ui'],
      branchName: 'fix/board', status: 'inbox', source: 'manual', attachments: [attachment],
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

  it('retries an interrupted Save to Inbox without implicitly assigning the default recipient', async () => {
    vi.mocked(apiClient.createTask).mockRejectedValueOnce(new Error('No confirmation'));
    await openModal();
    await fill(description(), 'Decide who should pick this up later');
    await click(queueOnly());
    expect(submit().textContent).toContain('Save to Inbox');
    await click(cancel());
    await openModal();
    expect(submit().textContent).toContain('Save to Inbox');
    await enter(description(), { ctrlKey: true });
    const [[, first], [, retry]] = vi.mocked(apiClient.createTask).mock.calls;
    expect(retry.clientRequestId).toBe(first.clientRequestId);
    expect(handoffTask).not.toHaveBeenCalled();
    expect(readWindowDraft(draftKey(useAppStore.getState()))).toBeNull();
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

  it('restores only the selected recipient reference and requires confirmation to clear a saved draft', async () => {
    const team = makeWorkspace('same-role', ['dev', 'dev']);
    const [first, second] = team.panes;
    second.id = 'dev-original';
    second.env = { EXAMPLE_VALUE: 'never-store-pane-env' };
    second.command = 'never-store-pane-command';
    await act(() => activate(team));
    await openModal();
    await fill(description(), 'Keep the selected recipient');
    await openMoreOptions();
    await fill(priority(), 'high');
    await fill(byId<HTMLSelectElement>('new-task-recipient'), second.id);
    await click(cancel());
    const key = draftKey(useAppStore.getState());
    expect(JSON.stringify(readWindowDraft(key))).not.toContain('never-store-pane');
    expect(byId('topbar-new-task').getAttribute('data-has-draft')).toBe('true');
    await act(() => activate({ ...team, panes: [first, { ...second, id: 'replacement' }] }));
    await openModal();
    expect(submit().disabled).toBe(true);
    expect(description().value).toBe('Keep the selected recipient');
    expect(priority().value).toBe('high');
    await click(byId('discard-task-draft'));
    await click(byId('confirm-dialog-cancel'));
    expect(description().value).toBe('Keep the selected recipient');
    await click(byId('discard-task-draft'));
    await click(byId('confirm-dialog-confirm'));
    expect(description().value).toBe('');
    expect(readWindowDraft(key)).toBeNull();
    expect(apiClient.createTask).not.toHaveBeenCalled();
    await click(cancel());
    await openModal();
    expect(description().value).toBe('');
  });

  it('never restores one workspace’s text into another and clears it only on successful creation', async () => {
    const other = makeWorkspace('different', ['dev']);
    await openModal();
    await fill(description(), 'Original private draft');
    await click(cancel());
    await act(() => activate(other));
    await openModal();
    expect(description().value).toBe('');
    await fill(description(), 'Second draft');
    await click(cancel());
    await act(() => activate(workspace));
    await openModal();
    expect(description().value).toBe('Original private draft');
    await click(queueOnly());
    await openModal();
    expect(description().value).toBe('');
    await click(cancel());
    await act(() => activate(other));
    await openModal();
    expect(description().value).toBe('Second draft');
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

  it('keeps single and batch drafts independent when recording an urgent task in between', async () => {
    await openModal();
    await fill(description(), 'Long task');
    await openMoreOptions();
    await fill(priority(), 'high');
    await click(route('dev'));
    await click(byId('task-draft-new'));
    expect(description().value).toBe('');
    await fill(description(), 'One\nTwo');
    await click(byId('new-task-batch-preview-toggle'));
    await fill(byId('batch-task-dispatch-select'), 'none');
    await click(byId('task-draft-new'));
    await fill(description(), 'Urgent');
    await click(cancel());
    expect(byId('topbar-new-task').getAttribute('data-draft-count')).toBe('3');
    await openModal();
    expect(description().value).toBe('Urgent');
    expect(apiClient.createTask).not.toHaveBeenCalled();
    const selectDraft = async (text: string) => {
      const menu = byId<HTMLSelectElement>('task-draft-switch');
      const option = [...menu.options].find(item => item.textContent?.includes(text));
      expect(option).toBeTruthy();
      await fill(menu, option!.value);
    };
    await selectDraft('Long task');
    await openMoreOptions();
    expect(priority().value).toBe('high');
    expect(route('dev').checked).toBe(true);
    await selectDraft('One');
    expect(byId<HTMLSelectElement>('batch-task-dispatch-select').value).toBe('none');
    await selectDraft('Urgent');
    await click(queueOnly());
    expect(apiClient.createTask).toHaveBeenCalledTimes(1);
    expect(handoffTask).not.toHaveBeenCalled();
    expect(byId('topbar-new-task').getAttribute('data-draft-count')).toBe('2');
    await openModal();
    await click(byId('discard-task-draft'));
    await click(byId('confirm-dialog-confirm'));
    await click(cancel());
    await openModal();
    expect(description().value).toBe('Long task');
    expect(container.querySelector('[data-testid="task-draft-switch"]')).toBeNull();
    await click(submit());
    expect(handoffTask).toHaveBeenCalledOnce();
    expect(handoffTask.mock.calls[0]![1].toPaneId).toBe(workspace.panes[0]!.id);
    expect(byId('topbar-new-task').hasAttribute('data-has-draft')).toBe(false);
  });

  it('ignores a late file selection from a discarded draft even if the new editor stays open', async () => {
    const pending = Promise.withResolvers<TaskAttachment[]>();
    vi.mocked(window.twentyFourHours!.pickAttachments).mockReturnValueOnce(pending.promise);
    await openModal();
    await fill(description(), 'Discard this');
    await click(byId('new-task-attachments-add-button'));
    expect(byId<HTMLButtonElement>('task-draft-new').disabled).toBe(true);
    await click(byId('discard-task-draft'));
    await click(byId('confirm-dialog-confirm'));
    await fill(description(), 'New task');
    await act(() => pending.resolve([attachment]));
    expect(byId('new-task-attachments-strip').textContent).not.toContain(attachment.name);
    await click(queueOnly());
    expect(vi.mocked(apiClient.createTask).mock.calls[0]![1].attachments).toBeUndefined();
  });

  it('finishes the original draft if its save completes while viewing another workspace', async () => {
    const pending = Promise.withResolvers<TaskResponse>();
    vi.mocked(apiClient.createTask).mockReturnValueOnce(pending.promise);
    await openModal();
    await fill(description(), 'Keep until saved');
    const key = draftKey(useAppStore.getState());
    await click(queueOnly());
    await act(() => activate(makeWorkspace('different-workspace')));
    await fill(description(), 'Keep this other draft');
    expect(readWindowDraft(key)).toMatchObject({ description: 'Keep until saved' });
    await act(() => pending.resolve({ task: makeTask(workspace.id, { title: 'Keep until saved' }) }));
    expect(description().value).toBe('Keep this other draft');
    expect(readWindowDraft(key)).toBeNull();
    await act(() => activate(workspace));
    expect(description().value).toBe('');
    expect(handoffTask).not.toHaveBeenCalled();
  });

  it('does not revive a pending draft after logout, even on a late pagehide', async () => {
    await openModal();
    await fill(description(), 'Do not store after logout');
    const key = draftKey(useAppStore.getState());
    await act(() => {
      clearWindowDrafts();
      window.dispatchEvent(new Event('pagehide'));
    });
    await click(cancel());
    expect(readWindowDraft(key)).toBeNull();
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

describe('BoardView toolbar and filtering', () => {
  it('guides the first task, queues a stopped agent, and hides unavailable PR filters', async () => {
    const advisor = workspace.panes[1]!;
    await act(() => useAppStore.setState({ panes: [{ paneId: advisor.id, status: 'exited', name: advisor.name }] }));
    expect(container.querySelector('[data-testid="board-scope-external"]')).toBeNull();
    await click(byId('board-empty-create'));
    expect(byId('new-task-delivery-notice').textContent).toContain('stopped');
    await fill(description(), 'Wait for startup');
    await click(submit());
    expect(handoffTask).toHaveBeenCalledWith('created-1', expect.objectContaining({
      toPaneId: advisor.id, queueIfStopped: true, respectDraftShield: true, waitForIdle: true,
    }), workspace.id);
    const receipt = { id: 'delivery-1', taskId: 'created-1', workspaceId: workspace.id,
      kind: 'assign', toPaneId: advisor.id, deliveryStatus: 'queued', createdAt: timestamp };
    await act(() => useAppStore.setState({ handoffs: [receipt] }));
    expect(byId('task-delivery-created-1').textContent).toContain('Waiting for start');
    expect(container.querySelector('[data-testid="task-quick-dispatch-created-1"]')).toBeNull();
    await act(() => useAppStore.setState({ handoffs: [{ ...receipt, deliveryStatus: 'delivered', deliveryVersion: 2 }, receipt] }));
    expect(container.querySelector('[data-testid="task-delivery-created-1"]')).toBeNull();
    expect(byId('task-quick-dispatch-created-1')).toBeTruthy();
  });

  it('lets a human choose a particular Dev and refuses a silent replacement if its client changes', async () => {
    const team = makeWorkspace('more-than-one', ['dev', 'dev', 'advisor']);
    const [first, second] = team.panes;
    second.id = 'original-second';
    const recipient = () => byId<HTMLSelectElement>('new-task-recipient');
    await act(() => activate(team));
    await openModal();
    await fill(description(), 'Target the right session');
    await openMoreOptions();
    await click(route('dev'));
    expect(recipient().options[0].textContent).not.toBe(recipient().options[1].textContent);
    await fill(recipient(), second.id);
    await act(() => activate({ ...team, panes: [{ ...second, adapterId: 'shell' }, first] }));
    expect(recipient().value).toBe('');
    expect(submit().disabled).toBe(true);
    await enter(description(), { ctrlKey: true });
    expect(apiClient.createTask).not.toHaveBeenCalled();
    await fill(recipient(), first.id);
    expect(submit().disabled).toBe(false);
    await click(submit());
    expect(handoffTask).toHaveBeenCalledExactlyOnceWith('created-1', expect.objectContaining({
      toPaneId: first.id, expectedRecipient: { role: 'dev', adapterId: 'claude' },
    }), team.id);
  });

  it('shows and saves clean Chinese checklist titles without stripping release versions', async () => {
    await openModal();
    await fill(description(), '1、修复登录\n２．补充校验\n1.2.3 发布');
    await click(byId('new-task-batch-preview-toggle'));
    const titles = ['修复登录', '补充校验', '1.2.3 发布'];
    expect(titles.map((_, i) => byId<HTMLTextAreaElement>('batch-task-row-input-' + i).value)).toEqual(titles);
    await fill(byId('batch-task-dispatch-select'), 'none');
    await click(byId('batch-task-submit'));
    expect(vi.mocked(apiClient.createTask).mock.calls.map(([, row]) => row.title)).toEqual(titles);
    expect(handoffTask).not.toHaveBeenCalled();
  });

  it('restores only unfinished batch rows with their own request IDs and the original recipient', async () => {
    const team = makeWorkspace('batch-draft', ['dev', 'dev']);
    const second = team.panes[1];
    second.id = 'selected';
    second.name = 'Second Dev';
    await act(() => activate(team));
    vi.mocked(apiClient.createTask)
      .mockResolvedValueOnce({ task: makeTask(team.id, { title: 'first task' }, 'one') })
      .mockRejectedValueOnce(new Error('Interrupted'))
      .mockResolvedValueOnce({ task: makeTask(team.id, { title: 'last task' }, 'three') })
      .mockResolvedValueOnce({ task: makeTask(team.id, { title: 'middle task' }, 'two') });
    await openModal();
    await fill(description(), 'first task\nmiddle task\nlast task');
    await click(byId('new-task-batch-preview-toggle'));
    const recipient = () => byId<HTMLSelectElement>('batch-task-recipient');
    await fill(recipient(), second.id);
    await click(byId('batch-task-submit'));
    expect(document.activeElement).toBe(byId('batch-task-row-1'));
    await click(byId('batch-task-cancel'));
    const key = draftKey(useAppStore.getState());
    expect(readWindowDraft(key)).toMatchObject({ description: 'middle task', rows: [{ title: 'middle task' }] });
    await openModal();
    expect(recipient().value).toBe(second.id);
    expect(byId('batch-task-list').children).toHaveLength(1);
    expect(byId<HTMLTextAreaElement>('batch-task-row-input-0').value).toBe('middle task');
    await click(byId('batch-task-submit'));
    const ids = vi.mocked(apiClient.createTask).mock.calls.map(([, row]) => row.clientRequestId);
    expect(ids).toHaveLength(4);
    expect(ids[3]).toBe(ids[1]);
    expect(new Set(ids).size).toBe(3);
    expect(useAppStore.getState().tasks).toHaveLength(3);
    expect(handoffTask.mock.calls.map(([id, body]) => [id, body.toPaneId])).toEqual([
      ['one', second.id], ['three', second.id], ['two', second.id],
    ]);
    expect(readWindowDraft(key)).toBeNull();
  });

  it('keeps the original recipient on batch retry and pauses if that member disappears', async () => {
    const team = makeWorkspace('batch-team', ['dev', 'dev']);
    const [first, second] = team.panes;
    second.id = 'selected';
    second.name = 'Second Dev';
    vi.mocked(apiClient.createTask)
      .mockResolvedValueOnce({ task: makeTask(team.id, { title: 'first task' }, 'one') })
      .mockRejectedValueOnce(new Error('Network interrupted'))
      .mockResolvedValueOnce({ task: makeTask(team.id, { title: 'second task' }, 'two') });
    await act(() => activate(team));
    await openModal();
    await fill(description(), 'first task\nsecond task');
    await click(byId('new-task-batch-preview-toggle'));
    const select = () => byId<HTMLSelectElement>('batch-task-recipient');
    await fill(select(), second.id);
    await click(byId('batch-task-submit'));
    expect(handoffTask.mock.calls.map(([id, body]) => [id, body.toPaneId])).toEqual([['one', second.id]]);
    await act(() => activate({ ...team, panes: [{ ...second, name: 'Moved' }, first] }));
    expect(select().value).toBe(second.id);
    expect(select().disabled).toBe(true);
    await act(() => activate({ ...team, panes: [first] }));
    expect(byId<HTMLButtonElement>('batch-task-retry-failed').disabled).toBe(true);
    await fill(select(), first.id);
    await click(byId('batch-task-retry-failed'));
    expect(handoffTask.mock.calls.map(([id, body]) => [id, body.toPaneId])).toEqual([['one', second.id], ['two', first.id]]);
    expect(apiClient.createTask).toHaveBeenCalledTimes(3);
  });

  it('keeps the read-only input comparison available during refresh and requires consent for the exact two commits', async () => {
    const team = makeWorkspace('input', ['dev', 'review']);
    const task = makeTask(team.id, { title: 'Waiting', status: 'inbox', metadata: { deliveryOrderId: 'studio.waiting' } });
    const fromSha = 'a'.repeat(40), toSha = 'b'.repeat(40), later = 'c'.repeat(40);
    const receipt: OrderReceipt = {
      schema: '24hours.receipt.v1', attempt: 1, maxAttempts: 2, attemptId: 'old', revision: 1, observedAt: timestamp,
      externalId: 'studio.waiting', executor: '24hours', goal: task.title, workspaceId: team.id, taskId: task.id, taskNumber: 7,
      targetBranch: 'main', baseSha: fromSha, pendingBaseSha: toSha, allowedPaths: ['file.ts'],
      owner: { paneId: team.panes[0]!.id, name: 'Dev', adapterId: 'pi' }, delivery: { status: 'not_sent' },
      acceptance: [], reviewers: [], measurements: [], requirements: [], artifacts: [], risks: [],
      blockers: ['ORDER_BASE_CHANGED'], next: 'resolve_blocker', accepted: false, merged: false, history: [], actions: [], status: 'blocked',
    };
    const preview = { externalId: receipt.externalId, workspaceId: team.id, taskId: task.id, attemptId: 'old',
      targetBranch: 'main', fromSha, toSha, paths: ['notes.md'], changedFiles: 1, result: 'compatible' as const };
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    const read = vi.spyOn(apiClient, 'getOrder').mockResolvedValue(receipt);
    const compare = vi.spyOn(apiClient, 'getOrderInput').mockResolvedValue(preview);
    const send = vi.spyOn(apiClient, 'manageOrder');
    await act(() => { activate(team); useAppStore.setState({ tasks: [task], selectedTaskId: task.id, handoffs: [] }); });
    const guidance = byId('order-next');
    let release!: (r: OrderReceipt) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await click(byId('order-refresh'));
    expect(byId('order-next')).toBe(guidance);
    await click(byId('input-review'));
    expect(byId('input-panel').textContent).toContain('notes.md');
    expect(byId<HTMLButtonElement>('input-confirm').disabled).toBe(true);
    await act(async () => release(receipt));
    await fill(byId('input-reason'), 'Only notes changed');
    await click(byId('input-ack'));
    expect(byId<HTMLButtonElement>('input-confirm').disabled).toBe(false);
    read.mockResolvedValue({ ...receipt, pendingBaseSha: later });
    await click(byId('order-refresh'));
    expect(container.querySelector('[data-testid="input-confirm"]')).toBeNull();
    compare.mockResolvedValue({ ...preview, toSha: later });
    await click(byId('input-recheck'));
    expect(byId<HTMLTextAreaElement>('input-reason').value).toBe('Only notes changed');
    expect(byId<HTMLInputElement>('input-ack').checked).toBe(false);
    expect(send).not.toHaveBeenCalled();
    await click(byId('input-ack'));
    send.mockImplementationOnce(async (_, __, change) => {
      if (change.action !== 'confirm-base') throw new Error('Unexpected action');
      read.mockResolvedValue({ ...receipt, pendingBaseSha: undefined, attemptId: 'next', baseSha: later,
        baseChanges: [{ ...change, nextAttemptId: 'next', at: timestamp, changedFiles: 1 }],
        blockers: [], actions: ['start'], status: 'waiting', next: 'start_when_available' });
      throw new Error('Lost reply');
    });
    await click(byId('input-confirm'));
    expect(send).toHaveBeenCalledExactlyOnceWith(team.id, receipt.externalId, expect.objectContaining({
      action: 'confirm-base', attemptId: 'old', fromSha, toSha: later, confirmHumanApproval: true,
    }));
    expect(byId('order-recovered')).toBeTruthy();
    expect(byId('order-start')).toBeTruthy();
    expect(handoffTask).not.toHaveBeenCalled();
  });

  it('keeps external cards bound to a receipt and recovers a confirmed repair after losing the response', async () => {
    const team = makeWorkspace('order', ['dev', 'dev', 'review']);
    const [first, next, review] = team.panes;
    next.id = 'other-developer';
    next.env = { PRIVATE_SETTING: 'never-store' };
    const task = makeTask(team.id, {
      title: 'Check version numbers', status: 'active', assignedPaneId: first.id,
      metadata: { deliveryOrderId: 'studio.7' },
    });
    const receipt: OrderReceipt = {
      schema: '24hours.receipt.v1', attempt: 1, maxAttempts: 2, attemptId: 'old', revision: 2, observedAt: timestamp,
      externalId: 'studio.7', executor: '24hours', goal: task.title, workspaceId: team.id, taskId: task.id, taskNumber: 7,
      targetBranch: 'main', baseSha: 'a'.repeat(40), candidateSha: 'b'.repeat(40), allowedPaths: ['file.ts'],
      owner: { paneId: first.id, name: first.name, adapterId: first.adapterId }, delivery: { status: 'delivered' },
      receivedAt: timestamp, execution: { headSha: 'b'.repeat(40), summary: 'Fix attempt', completedAt: timestamp },
      reviewers: [{ member: { paneId: review.id, name: review.name, adapterId: review.adapterId }, delivery: { status: 'not_sent' } }],
      acceptance: [{ id: 'one', checkId: 'test', description: 'Regression passes', outcome: 'failed' }],
      requirements: [], measurements: [], artifacts: [], risks: ['Native platform unchecked'], blockers: ['ORDER_CHECK_FAILED'],
      next: 'return_with_reason', accepted: false, merged: false, history: [], actions: ['retry'], status: 'rework',
    };
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    const read = vi.spyOn(apiClient, 'getOrder').mockResolvedValue(receipt);
    const manage = vi.spyOn(apiClient, 'manageOrder').mockRejectedValue(new Error('lost'));
    await act(() => { activate(team); useAppStore.setState({ tasks: [task], selectedTaskId: task.id, handoffs: [] }); });
    expect(byId('order-risks').textContent).toContain(receipt.risks[0]);
    expect(byId('order-status').textContent).toBe('Needs revision');
    for (const name of ['drawer-status-select', 'drawer-title-input', 'drawer-workflow-actions', 'task-quick-review-' + task.id]) {
      expect(container.querySelector('[data-testid="' + name + '"]')).toBeNull();
    }
    expect(byId('task-card-' + task.id).getAttribute('draggable')).toBe('false');
    await click(byId('order-retry'));
    expect(byId<HTMLButtonElement>('order-confirm').disabled).toBe(true);
    await fill(byId('order-owner'), next.id);
    await fill(byId('order-reason'), 'Cover versions too');
    await click(byId('drawer-tab-activity'));
    expect(JSON.stringify(sessionStorage)).not.toContain('never-store');
    await click(byId('drawer-tab-overview'));
    expect(byId<HTMLSelectElement>('order-owner').value).toBe(next.id);
    expect(byId<HTMLTextAreaElement>('order-reason').value).toBe('Cover versions too');
    read.mockResolvedValue({ ...receipt, attempt: 2, attemptId: 'new', owner: { ...receipt.owner, paneId: next.id },
      status: 'dispatched', actions: [], history: [{ attemptId: 'old', attempt: 1, owner: first.id,
        reason: 'Cover versions too', outcome: 'ORDER_CHECK_FAILED', reviewers: [] }] });
    await click(byId('order-confirm'));
    expect(manage).toHaveBeenCalledExactlyOnceWith(team.id, receipt.externalId, {
      action: 'retry', reason: 'Cover versions too', attemptId: 'old', developerPaneId: next.id,
    });
    expect(byId('order-recovered')).toBeTruthy();
    expect(container.querySelector('[data-testid="order-action-form"]')).toBeNull();
    expect(handoffTask).not.toHaveBeenCalled();
    read.mockResolvedValue({ ...receipt, taskId: 'unrelated' });
    await click(byId('order-refresh'));
    expect(container.querySelector('[data-testid="order-receipt"]')).toBeNull();
    expect(byId('order-panel').textContent).toContain('Could not confirm');
  });

  it('can redirect a withdrawn assignment to another Dev without duplicating execution', async () => {
    const team = makeWorkspace('reassign-team', ['dev', 'dev']);
    const [first, second] = team.panes;
    second.name = 'Dev B';
    second.id = 'new-target';
    const task = makeTask(team.id, { title: 'Move this assignment', status: 'active', assignedPaneId: first.id });
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    const receipt = { id: 'before', taskId: task.id, workspaceId: team.id, kind: 'assign', createdAt: timestamp,
      toPaneId: first.id, deliveryStatus: 'cancelled', deliveryError: HANDOFF_WITHDRAWN_REASON, deliveryVersion: 2 };
    await act(() => {
      activate(team);
      useAppStore.setState({ tasks: [task], selectedTaskId: task.id, handoffs: [receipt] });
    });
    await fill(byId('drawer-dispatch-recipient'), second.id);
    expect(handoffTask).not.toHaveBeenCalled();
    expect(byId('task-dispatch-dev').textContent).toContain('Dev B');
    await click(byId('task-dispatch-dev'));
    expect(handoffTask).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({ toPaneId: second.id }));
    const accepted = { ...receipt, id: 'after', toPaneId: second.id, deliveryStatus: 'delivered', deliveryError: null };
    await act(() => useAppStore.setState({ handoffs: [accepted, receipt] }));
    expect(container.querySelector('[data-testid="workspace-recovery"]')).toBeNull();
    await act(() => useAppStore.setState({ handoffs: [accepted, { ...receipt, deliveryStatus: 'unconfirmed' }] }));
    expect(byId('workspace-recovery').textContent).toContain('Unconfirmed');
  });


  it('offers a failed assignment back to its original Dev and avoids automatic retries for uncertain delivery', async () => {
    const team = makeWorkspace('two-dev', ['dev', 'dev', 'advisor']);
    team.panes[1] = { ...team.panes[1]!, name: 'Dev B', id: 'second-dev' };
    const task = makeTask(team.id, { status: 'active', title: 'Inspect delivery', assignedPaneId: 'second-dev' });
    const receipt = { id: 'h', workspaceId: team.id, taskId: task.id, toPaneId: 'second-dev', kind: 'assign',
      deliveryStatus: 'failed', createdAt: timestamp, deliveryVersion: 1 };
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    await act(() => {
      activate(team);
      useAppStore.setState({ tasks: [task], handoffs: [receipt], selectedTaskId: task.id });
    });
    expect(byId('task-dispatch-dev').textContent).toContain('Dev B');
    await click(byId('task-dispatch-dev'));
    expect(handoffTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ toPaneId: 'second-dev', queueIfStopped: true }));
    await act(() => useAppStore.setState({ handoffs: [{ ...receipt, deliveryStatus: 'unconfirmed', deliveryVersion: 2 }] }));
    expect(container.querySelector('[data-testid="task-dispatch-dev"]')).toBeNull();
    expect(handoffTask).toHaveBeenCalledTimes(1);
  });

  it('allows inbox save but not accidental dispatch to a blocked pane, including keyboard submission', async () => {
    const advisor = workspace.panes[1]!;
    await act(() => useAppStore.setState({ panes: [{ paneId: advisor.id, name: advisor.name, status: 'blocked' }] }));
    await openModal();
    await fill(description(), 'Blocked target');
    expect(submit().disabled).toBe(true);
    await enter(description(), { ctrlKey: true });
    expect(apiClient.createTask).not.toHaveBeenCalled();
    await click(queueOnly());
    expect(apiClient.createTask).toHaveBeenCalledTimes(1);
    expect(handoffTask).not.toHaveBeenCalled();
  });

  it('omits the redundant inline quick-create widget while keeping the slim filter toolbar and "/" shortcut', async () => {
    expect(byId('board-toolbar')).toBeTruthy();
    expect(container.querySelector('[data-testid="board-quick-create-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="board-quick-create-group"]')).toBeNull();
    expect(container.querySelector('[data-testid="board-quick-create-box"]')).toBeNull();
    expect(container.querySelector('[data-testid="board-quick-create-attach"]')).toBeNull();
    expect(container.querySelector('[data-testid="board-quick-create-attachments-row"]')).toBeNull();

    // Pressing '/' opens the search dialog.
    await act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    });
    expect(byId('board-filter-popover').contains(byId('board-search'))).toBe(true);
    expect(byId('board-filter-trigger').getAttribute('aria-expanded')).toBe('true');
  });

  it('prevents a second card dispatch while a task created via new task dialog is being delivered', async () => {
    const delivery = Promise.withResolvers<boolean>();
    handoffTask.mockReturnValueOnce(delivery.promise);
    await openModal();
    await fill(description(), 'Create and deliver');
    await click(submit());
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

  it('finds a copied task ID in archive history and keeps the search when dismissed with Escape', async () => {
    const archived = { ...makeTask(workspace.id, { title: 'Investigate review' }, 'copied-uuid'), archived: true };
    await act(() => useAppStore.setState({ tasks: [archived] }));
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
    expect(byId('board-archive-view').contains(byId(`archive-row-${archived.id}`))).toBe(true);
    expect(byId<HTMLInputElement>('archive-search').value).toBe(archived.id);
    await fill(byId<HTMLInputElement>('archive-search'), 'unmatched query');
    expect(byId('archive-empty-state').textContent).toContain(translate('en', 'board.archive.emptyFiltered'));
    await click(byId('archive-filter-clear'));
    expect(byId(`archive-row-${archived.id}`)).toBeTruthy();
  });

  it('filters board lanes & Archive view by assignee and source with high-contrast search focus border', async () => {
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
    const activeFilterBar = byId('board-active-filter-bar');
    expect(activeFilterBar.className).toContain('flex-[1_1_16rem]');
    expect(activeFilterBar.className).not.toContain('flex-1 ');
    expect(get('[data-testid="kanban-col-inbox"]').textContent).toContain('Patrol Inbox Finding');
    expect(get('[data-testid="kanban-col-active"]').textContent).not.toContain('Manual Dev Active');

    // Filter by Dev pane -> shows Manual Dev Active, hides Patrol Inbox Finding
    await click(byId(`board-assignee-${workspace.panes[0]!.id}`));
    expect(get('[data-testid="kanban-col-active"]').textContent).toContain('Manual Dev Active');
    expect(get('[data-testid="kanban-col-inbox"]').textContent).not.toContain('Patrol Inbox Finding');

    // Reset assignee filter and filter by source 'agent' -> preserves source filter into Archive view & matches webhook Done task
    await click(byId('board-assignee-all'));
    await click(byId('board-source-agent'));
    expect(get('[data-testid="kanban-col-inbox"]').textContent).not.toContain('Patrol Inbox Finding');
    expect(get('[data-testid="kanban-col-active"]').textContent).not.toContain('Manual Dev Active');
    await click(byId('board-view-tab-archive'));
    expect(byId<HTMLSelectElement>('archive-source-select').value).toBe('agent');
    expect(byId('board-archive-view').textContent).toContain('Webhook Done Item');

    // Switch back to Board and clear all filters restores full board and clears red dot
    await click(byId('board-view-tab-board'));
    await click(byId('board-toolbar-clear-filters'));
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

  it('keeps saved cards visible when batch dispatch fails without offering a duplicate create', async () => {
    let n = 0;
    vi.mocked(apiClient.createTask).mockImplementation(async (id, payload) => ({
      task: makeTask(id, payload, 'task-' + (++n)),
    }));
    handoffTask.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await openModal();
    await fill(description(), 'One\nTwo');
    await click(byId('new-task-batch-preview-toggle'));
    await click(byId('batch-task-submit'));
    expect(byId('batch-task-row-0').textContent).toContain(translate('en', 'board.batchCreate.handoffWarning'));
    expect(container.querySelector('[data-testid="batch-task-retry-failed"]')).toBeNull();
    expect(container.querySelector('[data-testid="batch-task-submit"]')).toBeNull();
    expect(handoffTask).toHaveBeenCalledTimes(2);
    expect(apiClient.createTask).toHaveBeenCalledTimes(2);
    await click(byId('batch-task-cancel'));
    expect(container.querySelector('[data-testid="batch-task-checklist"]')).toBeNull();
  });

  it('opens the exact requirement, preserves each draft across tabs and guards leaving the drawer', async () => {
    const task = makeTask(workspace.id, {
      title: 'Review feedback', status: 'review', currentHeadSha: 'a'.repeat(40),
      metadata: { userFeedback: ['one', 'two'].map(id => ({
        id, kind: 'requirement', status: 'open', createdAt: timestamp, text: 'Check ' + id,
      })) },
    });
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    await act(() => { useAppStore.setState({ tasks: [task] }); });
    await click(byId('task-requirements-' + task.id));
    expect(document.activeElement).toBe(byId('task-feedback-section'));
    expect(container.querySelector('[data-testid="feedback-input"]')).toBeNull();
    await click(byId('feedback-resolve-one'));
    await fill(byId<HTMLTextAreaElement>('feedback-resolution-evidence'), 'First evidence');
    await click(byId('feedback-resolve-two'));
    expect(byId<HTMLTextAreaElement>('feedback-resolution-evidence').value).toBe('');
    await fill(byId<HTMLTextAreaElement>('feedback-resolution-conclusion'), 'Second result');
    await click(byId('feedback-resolve-one'));
    expect(byId<HTMLTextAreaElement>('feedback-resolution-evidence').value).toBe('First evidence');
    await click(byId('drawer-tab-activity'));
    await click(byId('close-task-drawer'));
    await click(byId('confirm-dialog-cancel'));
    await click(byId('drawer-tab-overview'));
    await click(byId('feedback-resolve-two'));
    expect(byId<HTMLTextAreaElement>('feedback-resolution-conclusion').value).toBe('Second result');
    await click(byId('close-task-drawer'));
    await click(byId('confirm-dialog-confirm'));
    expect(useAppStore.getState().selectedTaskId).toBeNull();
  });

  it('keeps feedback drafts per task without sending them, pins old evidence, and discards only on confirmation', async () => {
    const original = 'a'.repeat(40);
    const latest = 'b'.repeat(40);
    const feedback = { id: 'requirement', text: 'Check both', kind: 'requirement', status: 'open', createdAt: timestamp };
    const task = makeTask(workspace.id, { title: 'Proof', currentHeadSha: original, metadata: { userFeedback: [feedback] } });
    const other = makeTask(workspace.id, { title: 'Other' }, 'other');
    const save = vi.spyOn(apiClient, 'resolveUserFeedback');
    const add = vi.spyOn(apiClient, 'addUserFeedback');
    vi.spyOn(apiClient, 'getTaskDetail').mockImplementation(async (_, id) => ({
      task: useAppStore.getState().tasks.find(t => t.id === id)!, events: [], handoffs: [],
    }));
    await act(() => { useAppStore.setState({ tasks: [task, other], selectedTaskId: task.id }); });
    const key = detailDraftKey(useAppStore.getState(), task);
    await click(byId('feedback-resolve-requirement'));
    await fill(byId('feedback-resolution-evidence'), 'Captured at original SHA');
    await click(byId('feedback-add-toggle'));
    await click(byId('feedback-kind-suggestion'));
    await fill(byId('feedback-input'), 'Another suggestion');
    await click(byId('close-task-drawer'));
    await click(byId('confirm-dialog-alternative'));
    expect(readWindowDraft(key)).toMatchObject({
      note: { text: 'Another suggestion', kind: 'suggestion' },
      resolutions: [['requirement', { evidence: 'Captured at original SHA', headSha: original }]],
    });
    await click(byId('task-card-' + other.id));
    expect(container.querySelector('[data-testid="detail-draft-resume"]')).toBeNull();
    await click(byId('close-task-drawer'));
    await act(() => { useAppStore.setState({ tasks: [{ ...task, currentHeadSha: latest }, other] }); });
    await click(byId('task-draft-' + task.id));
    await click(byId('detail-resume-feedback'));
    expect(byId<HTMLTextAreaElement>('feedback-input').value).toBe('Another suggestion');
    expect(byId<HTMLInputElement>('feedback-kind-suggestion').checked).toBe(true);
    await click(byId('feedback-resolve-requirement'));
    expect(byId<HTMLTextAreaElement>('feedback-resolution-evidence').value).toBe('Captured at original SHA');
    expect(byId<HTMLButtonElement>('feedback-resolve-submit').disabled).toBe(true);
    await click(byId('feedback-use-current-head'));
    expect(add).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    await click(byId('close-task-drawer'));
    await click(byId('confirm-dialog-confirm'));
    expect(readWindowDraft(key)).toBeNull();
    expect(container.querySelector('[data-testid="task-draft-' + task.id + '"]')).toBeNull();
  });

  it('cannot write a pending feedback draft back after another client deletes the task', async () => {
    const task = makeTask(workspace.id, { title: 'Delete while typing' });
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    await act(() => { useAppStore.setState({ tasks: [task], selectedTaskId: task.id }); });
    const key = detailDraftKey(useAppStore.getState(), task);
    await click(byId('feedback-add-toggle'));
    await fill(byId('feedback-input'), 'Original feedback');
    await act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(readWindowDraft(key)).toMatchObject({ note: { text: 'Original feedback' } });
    await fill(byId('feedback-input'), 'Another keystroke');
    await act(() => {
      useAppStore.getState().handleWsEvent({
        type: 'board:updated', workspaceId: workspace.id, reason: 'task_deleted', taskId: task.id, ts: timestamp,
      });
    });
    await act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(readWindowDraft(key)).toBeNull();
  });

  it('requires explicit confirmation for restored evidence that had no candidate when the window closed', async () => {
    const task = makeTask(workspace.id, { title: 'Awaiting commit', metadata: { userFeedback: [
      { id: 'q', text: 'Check focus', kind: 'requirement', status: 'open', createdAt: timestamp },
    ] } });
    const detail = vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    await act(() => { useAppStore.setState({ tasks: [task], selectedTaskId: task.id }); });
    await click(byId('feedback-resolve-q'));
    await fill(byId('feedback-resolution-conclusion'), 'Check');
    await fill(byId('feedback-resolution-evidence'), 'Capture');
    await click(byId('close-task-drawer'));
    await click(byId('confirm-dialog-alternative'));
    const known = { ...task, currentHeadSha: 'a'.repeat(40) };
    detail.mockResolvedValue({ task: known, events: [], handoffs: [] });
    await act(() => { useAppStore.setState({ tasks: [known] }); });
    await click(byId('task-draft-' + task.id));
    await click(byId('detail-resume-feedback'));
    expect(byId<HTMLButtonElement>('feedback-resolve-submit').disabled).toBe(true);
    await click(byId('feedback-use-current-head'));
    expect(byId<HTMLButtonElement>('feedback-resolve-submit').disabled).toBe(false);
  });

  it('restores review text without an approval and blocks a reassigned reviewer until reselected', async () => {
    const team = makeWorkspace('review-draft-team', ['dev', 'review']);
    team.panes[1].env = { API_KEY: 'private-review-env' };
    const task = makeTask(team.id, { title: 'Review after reload', status: 'review', branchName: 'task/1' });
    const headSha = 'a'.repeat(40);
    vi.spyOn(apiClient, 'getTaskDiff').mockResolvedValue({ headSha } as Awaited<ReturnType<typeof apiClient.getTaskDiff>>);
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    const record = vi.fn().mockResolvedValue(true);
    await act(() => { activate(team); useAppStore.setState({ tasks: [task], selectedTaskId: task.id, recordReview: record }); });
    await click(byId('task-record-review-toggle'));
    await fill(byId('review-summary-input'), 'All checks passed');
    await fill(byId('review-decision-select'), 'approved');
    expect(byId<HTMLButtonElement>('submit-review-verdict').disabled).toBe(false);
    const key = detailDraftKey(useAppStore.getState(), task);
    await click(byId('close-task-drawer'));
    await click(byId('confirm-dialog-alternative'));
    const saved = readWindowDraft(key);
    expect(saved).toMatchObject({ review: { summary: 'All checks passed', headSha } });
    expect(JSON.stringify(saved)).not.toMatch(/approved|private-review-env/);
    await act(() => activate({ ...team, panes: team.panes.map(p => ({ ...p, adapterId: 'codex' })) }));
    await click(byId('task-draft-' + task.id));
    await click(byId('detail-resume-review'));
    expect(byId<HTMLSelectElement>('reviewer-select').value).toBe('');
    expect(byId<HTMLSelectElement>('review-decision-select').value).toBe('');
    expect(byId<HTMLTextAreaElement>('review-summary-input').value).toBe('All checks passed');
    expect(byId<HTMLButtonElement>('submit-review-verdict').disabled).toBe(true);
    expect(record).not.toHaveBeenCalled();
    await fill(byId('reviewer-select'), team.panes[1].id);
    await fill(byId('review-decision-select'), 'approved');
    await click(byId('submit-review-verdict'));
    expect(record).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({
      reviewerPaneId: team.panes[1].id, headSha, summary: 'All checks passed', decision: 'approved',
    }));
    expect(readWindowDraft(key)).toBeNull();
  });

  it.each([false, true])('requires a fresh decision when this reviewer has a newer vote (reopened = %s)', async reopen => {
    const team = makeWorkspace('concurrent-review', ['dev', 'review']);
    const task = makeTask(team.id, { title: 'Same review seat', status: 'review' });
    const record = vi.fn<typeof initialState.recordReview>().mockResolvedValue(true);
    vi.spyOn(apiClient, 'getTaskDetail').mockImplementation(async () => ({
      task: useAppStore.getState().tasks[0]!, events: [], handoffs: [],
    }));
    await act(() => {
      activate(team);
      useAppStore.setState({ tasks: [task], selectedTaskId: task.id, recordReview: record });
    });
    await click(byId('task-record-review-toggle'));
    await fill(byId('review-summary-input'), 'My notes');
    await fill(byId('review-decision-select'), 'approved');
    if (reopen) {
      await click(byId('close-task-drawer'));
      await click(byId('confirm-dialog-alternative'));
    }
    const vote = {
      reviewerPaneId: team.panes[1]!.id, decision: 'changes_requested' as const, summary: 'Newer notes',
      round: 1, createdAt: '2026-12-27T00:00:00.000Z',
    };
    await act(() => { useAppStore.setState({ tasks: [{ ...task, reviewVerdicts: [vote], reviewRound: 1 }] }); });
    if (reopen) {
      await click(byId('task-draft-' + task.id));
      await click(byId('detail-resume-review'));
    }
    expect(byId('review-conflict').textContent).toContain('Newer notes');
    expect(byId<HTMLTextAreaElement>('review-summary-input').value).toBe('My notes');
    expect(byId<HTMLButtonElement>('submit-review-verdict').disabled).toBe(true);
    await click(byId('review-conflict-checked'));
    expect(byId<HTMLSelectElement>('review-decision-select').value).toBe('');
    expect(record).not.toHaveBeenCalled();
    await fill(byId('review-decision-select'), 'approved');
    await click(byId('submit-review-verdict'));
    expect(record).toHaveBeenCalledExactlyOnceWith(task.id, expect.objectContaining({
      summary: 'My notes', expectedVerdictRevision: vote.createdAt,
    }));
  });

  it('checks an unknown review on reopen without restoring the approval or sending another verdict', async () => {
    const team = makeWorkspace('unconfirmed', ['dev', 'review']);
    const task = makeTask(team.id, { title: 'Save once', status: 'review' });
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    const record = vi.fn<typeof initialState.recordReview>().mockResolvedValue('unconfirmed');
    const check = vi.fn<typeof initialState.checkReviewReceipt>()
      .mockResolvedValueOnce('unconfirmed').mockResolvedValueOnce('recorded');
    await act(() => {
      activate(team);
      useAppStore.setState({ tasks: [task], selectedTaskId: task.id, recordReview: record, checkReviewReceipt: check });
    });
    await click(byId('task-record-review-toggle'));
    await fill(byId('review-summary-input'), 'Keep this review');
    await fill(byId('review-decision-select'), 'approved');
    await click(byId('submit-review-verdict'));
    expect(byId<HTMLButtonElement>('submit-review-verdict').disabled).toBe(true);
    expect(byId<HTMLSelectElement>('review-decision-select').value).toBe('');
    const request = record.mock.calls[0]![1];
    expect(request.clientRequestId).toMatch(/^review_/);
    expect(request.expectedReviewer).toEqual({ role: 'review', adapterId: 'claude' });
    await click(byId('close-task-drawer'));
    await click(byId('confirm-dialog-alternative'));
    const key = detailDraftKey(useAppStore.getState(), task);
    expect(readWindowDraft(key)).toMatchObject({ review: { requestId: request.clientRequestId, summary: request.summary } });
    expect(JSON.stringify(readWindowDraft(key))).not.toContain('approved');
    await click(byId('task-draft-' + task.id));
    expect(check.mock.calls[0]?.slice(0, 2)).toEqual([task.id, request.clientRequestId]);
    await click(byId('detail-resume-review'));
    await click(byId('review-receipt-check'));
    expect(check).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledOnce();
    expect(readWindowDraft(key)).toBeNull();
    expect(container.querySelector('[data-testid="record-review-form"]')).toBeNull();
  });

  it.each(['queue', 'opt out', 'reassigned', 'waiting_input', 'restored'] as const)(
    'only notifies the confirmed developer when requesting changes (%s)', async mode => {
      const team = makeWorkspace('notify', ['dev', 'dev', 'review']);
      const [first, second] = team.panes;
      second.id = 'selected-dev';
      second.name = 'Dev B';
      const task = makeTask(team.id, { title: 'Confirm Dev', status: 'review', assignedPaneId: second.id });
      const record = vi.fn<typeof initialState.recordReview>().mockResolvedValue(true);
      const detail = vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
      await act(() => {
        activate(team);
        useAppStore.setState({ tasks: [task], selectedTaskId: task.id, recordReview: record, panes: [{
          ...second, paneId: second.id, status: mode === 'waiting_input' ? 'waiting_input' : 'exited',
          statusSource: 'hook', cwd: team.repoPath, cols: 80, rows: 24, restartCount: 0, stalled: false,
        }] });
      });
      await click(byId('task-record-review-toggle'));
      await fill(byId('review-summary-input'), 'Recheck keyboard focus');
      await fill(byId('review-decision-select'), 'changes_requested');
      const option = () => byId<HTMLInputElement>('review-notify');
      expect(option().checked).toBe(mode !== 'waiting_input');
      expect(option().disabled).toBe(mode === 'waiting_input');
      if (mode === 'opt out') await click(option());
      if (mode === 'reassigned') {
        const updated = { ...task, assignedPaneId: first.id };
        detail.mockResolvedValue({ task: updated, events: [], handoffs: [] });
        await act(() => { useAppStore.setState({ tasks: [updated] }); });
        expect(byId('review-routing-hint').textContent).toContain('recipient changed');
      }
      if (mode === 'restored') {
        await click(byId('close-task-drawer'));
        await click(byId('confirm-dialog-alternative'));
        await click(byId('task-draft-' + task.id));
        await click(byId('detail-resume-review'));
        await fill(byId('review-decision-select'), 'changes_requested');
      }
      expect(option().checked).toBe(mode === 'queue');
      await click(byId('submit-review-verdict'));
      expect(record).toHaveBeenCalledTimes(1);
      const request = record.mock.calls[0]![1];
      if (mode === 'queue') {
        expect(request).toMatchObject({ notifyPaneId: second.id, waitForIdle: true, queueIfStopped: true,
          expectedAssigneeId: second.id, expectedRecipient: { role: 'dev', adapterId: 'claude' } });
      } else {
        expect(request.notifyPaneId).toBeUndefined();
        expect(request.queueIfStopped).toBeUndefined();
      }
    },
  );

  it.each([false, true])('requires an explicit choice among unassigned developers (notify = %s)', async notify => {
    const team = makeWorkspace('choose-recipient', ['dev', 'dev', 'review']);
    const second = team.panes[1]!;
    second.id = 'another-developer';
    const task = makeTask(team.id, { title: 'Unassigned review', status: 'review' });
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    const record = vi.fn<typeof initialState.recordReview>().mockResolvedValue(true);
    await act(() => {
      activate(team);
      useAppStore.setState({ tasks: [task], selectedTaskId: task.id, recordReview: record });
    });
    await click(byId('task-record-review-toggle'));
    await fill(byId('review-summary-input'), 'Check focus');
    await fill(byId('review-decision-select'), 'changes_requested');
    const recipients = byId<HTMLSelectElement>('review-notify-recipient');
    expect(recipients.value).toBe('');
    expect(recipients.options[1].textContent).not.toBe(recipients.options[2].textContent);
    if (notify) await fill(recipients, second.id);
    await act(() => activate({ ...team, panes: [...team.panes].reverse() }));
    expect(recipients.value).toBe(notify ? second.id : '');
    await click(byId('submit-review-verdict'));
    expect(record).toHaveBeenCalledOnce();
    const request = record.mock.calls[0]![1];
    expect(request.notifyPaneId).toBe(notify ? second.id : undefined);
    if (notify) expect(request.expectedAssigneeId).toBeNull();
  });

  it('uses the current owner for saved feedback and quick review, and preserves a deliberate change of recipient', async () => {
    const team = makeWorkspace('owners', ['dev', 'dev', 'review', 'advisor']);
    const [first, second, reviewer, advisor] = team.panes;
    second.id = 'second-owner';
    second.name = 'Dev B';
    const active = makeTask(team.id, {
      title: 'Check ownership', status: 'active', assignedPaneId: second.id,
      metadata: { userFeedback: [{ id: 'q1', kind: 'suggestion', status: 'open',
        source: 'human', text: 'Check the focus position', createdAt: timestamp }] },
    });
    const send = vi.fn().mockResolvedValue(null);
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task: active, events: [], handoffs: [] });
    await act(() => {
      activate(team);
      useAppStore.setState({ tasks: [active], selectedTaskId: active.id, sendPaneMessage: send });
    });
    expect(byId<HTMLSelectElement>('feedback-recipient').value).toBe(second.id);
    await click(byId('feedback-forward'));
    expect(send).toHaveBeenLastCalledWith(second.id, expect.objectContaining({ kind: 'human_note' }));
    await fill(byId('feedback-recipient'), advisor.id);
    await act(() => activate({ ...team, panes: [reviewer, second, first, advisor] }));
    expect(byId<HTMLSelectElement>('feedback-recipient').value).toBe(advisor.id);
    await act(() => activate({ ...team, panes: [first, second, reviewer, { ...advisor, role: 'dev' }] }));
    expect(byId('feedback-reselect')).toBeTruthy();
    expect(send).toHaveBeenCalledOnce();
    await click(byId('close-task-drawer'));
    await click(byId('task-quick-review-' + active.id));
    expect(handoffTask).toHaveBeenCalledExactlyOnceWith(active.id, expect.objectContaining({
      fromPaneId: second.id, toPaneId: reviewer.id, kind: 'review_request',
    }));
  });

  it('keeps unsaved feedback local, retries failed saves, and forwards only a saved note on explicit request', async () => {
    const task = makeTask(workspace.id, { title: 'New input', status: 'active' });
    const feedback = { id: 'fb-1', kind: 'requirement', status: 'open', source: 'human', text: 'Keep my draft', createdAt: timestamp } as const;
    const updated = { ...task, metadata: { userFeedback: [feedback] } };
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    const add = vi.spyOn(apiClient, 'addUserFeedback').mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ task: updated, feedback });
    const send = vi.fn().mockResolvedValue({ id: 'h', toPaneId: workspace.panes[1]!.id, taskId: task.id,
      workspaceId: workspace.id, deliveryStatus: 'waiting_idle', createdAt: timestamp });
    await act(() => { useAppStore.setState({ tasks: [task], selectedTaskId: task.id, sendPaneMessage: send }); });
    await click(byId('feedback-add-toggle'));
    await fill(byId<HTMLTextAreaElement>('feedback-input'), feedback.text);
    await click(byId('close-task-drawer'));
    await click(byId('confirm-dialog-cancel'));
    await click(byId('feedback-submit'));
    expect(byId('feedback-error').textContent).toContain('offline');
    expect(byId<HTMLTextAreaElement>('feedback-input').value).toBe(feedback.text);
    await click(byId('feedback-submit'));
    const firstRequest = add.mock.calls[0]![2].clientRequestId;
    expect(firstRequest).toMatch(/^feedback_/);
    expect(add).toHaveBeenLastCalledWith(workspace.id, task.id, {
      text: feedback.text, kind: 'requirement', clientRequestId: firstRequest,
    });
    expect(send).not.toHaveBeenCalled();
    expect(byId('task-detail-drawer').dataset.dirty).toBe('false');
    await click(byId('feedback-forward'));
    expect(send).toHaveBeenCalledWith(workspace.panes[1]!.id, expect.objectContaining({
      taskId: task.id, kind: 'human_note', respectDraftShield: true, waitForIdle: true, queueIfStopped: true,
    }));
    expect(byId('feedback-delivery').textContent).toContain('advisor');
    expect(byId<HTMLButtonElement>('feedback-forward').disabled).toBe(true);
  });

  it('keeps the focused evidence and requires comparison before replacing a live resolution at the same SHA', async () => {
    const headSha = 'c'.repeat(40);
    const item = { id: 'one', text: 'Keep focus', kind: 'requirement', status: 'open', createdAt: timestamp, source: 'human' } as const;
    const task = makeTask(workspace.id, { title: 'Concurrent edits', status: 'active', currentHeadSha: headSha,
      metadata: { userFeedback: [item] } });
    const incoming = { ...item, status: 'resolved' as const, resolution: {
      conclusion: 'Restored focus', evidence: 'Desktop', resolvedAt: '2026-12-02T01:00:00.000Z',
      headSha, resolvedBy: { type: 'human' as const },
    } };
    const updated = { ...task, metadata: { userFeedback: [incoming] }, updatedAt: incoming.resolution.resolvedAt };
    const detail = vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    const resolve = vi.spyOn(apiClient, 'resolveUserFeedback').mockResolvedValue({ feedback: incoming, task: updated });
    await act(() => { useAppStore.setState({ tasks: [task], selectedTaskId: task.id }); });
    await click(byId('feedback-resolve-one'));
    await fill(byId<HTMLTextAreaElement>('feedback-resolution-conclusion'), 'Tested both layouts');
    const evidence = byId<HTMLTextAreaElement>('feedback-resolution-evidence');
    await fill(evidence, 'Mobile and desktop');
    evidence.focus();
    evidence.setSelectionRange(1, 4);
    detail.mockResolvedValue({ task: updated, events: [], handoffs: [] });
    await act(() => { useAppStore.setState({ tasks: [updated] }); });
    expect(byId('feedback-resolution').textContent).toContain('Desktop');
    expect(byId('feedback-resolution-conflict')).toBeTruthy();
    expect(document.activeElement).toBe(evidence);
    expect([evidence.selectionStart, evidence.selectionEnd]).toEqual([1, 4]);
    const save = byId<HTMLButtonElement>('feedback-resolve-submit');
    expect(save.disabled).toBe(true);
    await click(save);
    await click(byId('feedback-keep-draft'));
    expect(resolve).not.toHaveBeenCalled();
    expect(evidence.value).toBe('Mobile and desktop');
    await click(save);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(workspace.id, task.id, item.id, {
      conclusion: 'Tested both layouts', evidence: 'Mobile and desktop', headSha,
      expectedResolvedAt: incoming.resolution.resolvedAt,
    });
  });

  it('waits for current candidate SHA before enabling feedback resolution and retains a captured SHA across HEAD changes', async () => {
    const h1 = '1'.repeat(40);
    const h2 = '2'.repeat(40);
    const task = makeTask(
      workspace.id,
      {
        title: 'Feedback candidate binding',
        status: 'active',
        metadata: {
          userFeedback: [
            {
              id: 'fb-bind',
              text: '必须保留原话',
              kind: 'requirement',
              status: 'open',
              createdAt: timestamp,
              source: 'human',
            },
          ],
        },
      },
      'task-feedback-bind',
    );
    useAppStore.setState({ tasks: [task], selectedTaskId: task.id });
    const deferredDetail = Promise.withResolvers<{
      task: Task;
      events: [];
      handoffs: [];
      pendingMerge: null;
    }>();
    vi.spyOn(apiClient, 'getTaskDetail').mockReturnValue(deferredDetail.promise);
    const resolveSpy = vi.spyOn(apiClient, 'resolveUserFeedback').mockResolvedValue({
      feedback: {
        ...task.metadata!.userFeedback[0],
        status: 'resolved',
        resolution: {
          conclusion: 'done',
          evidence: 'log',
          headSha: h2,
          resolvedAt: timestamp,
          resolvedBy: { type: 'human' },
        },
      },
      task: { ...task, currentHeadSha: h2 },
    } as never);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const drawerRoot = createRoot(host);
    function Harness() {
      const currentTask = useAppStore((state) => state.tasks.find((item) => item.id === task.id))!;
      return createElement(TaskDetailDrawer, { task: currentTask, onClose: () => {} });
    }
    try {
      await act(() => drawerRoot.render(createElement(Harness)));
      await act(async () => {
        (host.querySelector('[data-testid="drawer-tab-overview"]') as HTMLElement | null)?.click();
      });
      const openResolve = host.querySelector('[data-testid^="feedback-resolve-"]') as HTMLButtonElement;
      await act(async () => openResolve.click());
      const submit = host.querySelector('[data-testid="feedback-resolve-submit"]') as HTMLButtonElement;
      expect(submit.disabled).toBe(true);
      expect(host.querySelector('[data-testid="feedback-resolution-head-pending"]')).toBeTruthy();

      const setText = (sel: string, value: string) => {
        const el = host.querySelector(sel) as HTMLTextAreaElement;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        setter.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      await act(async () => {
        setText('[data-testid="feedback-resolution-conclusion"]', '已处理');
        setText('[data-testid="feedback-resolution-evidence"]', 'evidence log');
      });
      expect(submit.disabled).toBe(true);

      await act(async () => {
        deferredDetail.resolve({
          task: { ...task, currentHeadSha: h2 },
          events: [],
          handoffs: [],
          pendingMerge: null,
        });
        await deferredDetail.promise;
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(useAppStore.getState().tasks.find((item) => item.id === task.id)?.currentHeadSha).toBe(h2);
      expect((host.querySelector('[data-testid="feedback-resolve-submit"]') as HTMLButtonElement).disabled).toBe(false);

      await act(async () => {
        (host.querySelector('[data-testid="feedback-resolve-submit"]') as HTMLButtonElement).click();
        await Promise.resolve();
      });
      expect(resolveSpy).toHaveBeenCalledWith(
        workspace.id,
        task.id,
        'fb-bind',
        expect.objectContaining({ headSha: h2, conclusion: '已处理', evidence: 'evidence log' }),
      );

      // Re-open with a known H1 then move task.currentHeadSha to H2: captured H1 must remain.
      resolveSpy.mockClear();
      const h1Task: Task = {
        ...task,
        currentHeadSha: h1,
        metadata: {
          userFeedback: [
            {
              id: 'fb-bind-2',
              text: '第二个要求',
              kind: 'requirement',
              status: 'open',
              createdAt: timestamp,
              source: 'human',
            },
          ],
        },
      };
      vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({
        task: h1Task,
        events: [],
        handoffs: [],
        pendingMerge: null,
      });
      await act(async () => {
        useAppStore.setState({ tasks: [h1Task] });
      });
      await act(async () => {
        drawerRoot.render(createElement(Harness));
      });
      await act(async () => {
        (host.querySelector('[data-testid="feedback-resolve-fb-bind-2"]') as HTMLButtonElement).click();
      });
      await act(async () => {
        setText('[data-testid="feedback-resolution-conclusion"]', '已处理2');
        setText('[data-testid="feedback-resolution-evidence"]', 'evidence2');
      });
      await act(async () => {
        useAppStore.setState((state) => ({
          tasks: state.tasks.map((item) => item.id === task.id ? { ...item, currentHeadSha: h2 } : item),
        }));
      });
      await act(async () => {
        (host.querySelector('[data-testid="feedback-resolve-submit"]') as HTMLButtonElement).click();
        await Promise.resolve();
      });
      // Keep the old binding until the user explicitly checks the new commit.
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(get<HTMLButtonElement>('[data-testid="feedback-resolve-submit"]', host).disabled).toBe(true);
      expect(host.querySelector('code[title="' + h1 + '"]')).toBeTruthy();
      await click(get('[data-testid="feedback-use-current-head"]', host));
      await click(get('[data-testid="feedback-resolve-submit"]', host));
      expect(resolveSpy).toHaveBeenCalledWith(
        workspace.id,
        task.id,
        'fb-bind-2',
        expect.objectContaining({ headSha: h2, conclusion: '已处理2', evidence: 'evidence2' }),
      );
    } finally {
      await act(() => drawerRoot.unmount());
      host.remove();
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
