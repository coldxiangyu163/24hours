// @vitest-environment happy-dom
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GH_AUTH_REQUIRED_ERROR_CODE,
  GH_CLI_NOT_FOUND_ERROR_CODE,
  type MergePreview,
  type PrPreview,
  type ExternalPrRef,
  type SyncExternalPrStatusResponse,
  type Task,
  type WorkspaceConfig,
} from '@24hours/shared';
import { apiClient, ApiClientError } from '../src/api/client';
import { BoardArchiveView, matchesArchiveSearch } from '../src/components/board/BoardArchiveView';
import { MergeGateCard } from '../src/components/board/MergeGateCard';
import { TaskCard } from '../src/components/board/TaskCard';
import { TaskDetailDrawer } from '../src/components/board/TaskDetailDrawer';
import { TaskPrBadge } from '../src/components/board/TaskPrBadge';
import { translate } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';

const timestamp = '2026-12-07T12:00:00.000Z';
const initialState = useAppStore.getState();

let host: HTMLDivElement;
let root: Root;

function makeWorkspace(id = 'ws-1', name = 'PR Squad'): WorkspaceConfig {
  return {
    id,
    name,
    repoPath: `/tmp/${id}`,
    defaultBranch: 'main',
    worktreeEnabled: true,
    maxReviewRounds: 2,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    autoStartPanes: false,
    patrols: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    panes: [
      {
        id: 'pane-dev',
        workspaceId: id,
        name: 'Dev',
        role: 'dev',
        adapterId: 'shell',
        permissionScope: 'workspace-write',
        autoRestart: false,
        persistent: false,
        order: 0,
      },
    ],
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-pr-1',
    workspaceId: 'ws-1',
    seq: 12,
    title: 'Add GitHub PR export bypass',
    description: 'Explicit human push and PR creation outside managed panes.',
    status: 'ready',
    priority: 'high',
    source: 'manual',
    labels: ['pr-export'],
    branchName: '24h/pr-export',
    worktreePath: '/tmp/ws-1/.24hours/worktrees/task-pr-1',
    archived: false,
    reviewRound: 1,
    maxReviewRounds: 2,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

const externalPr: ExternalPrRef = {
  repo: 'acme/demo', number: 42, url: 'https://github.com/acme/demo/pull/42',
  title: 'Restore timer coverage', author: 'octocat', draftReviewComment: 'Advisor’s suggested reply.',
};

function makeExternalTask(pr: ExternalPrRef, overrides: Partial<Task> = {}): Task {
  return makeTask({
    title: pr.title, branchName: undefined, worktreePath: undefined,
    metadata: { externalPr: pr }, ...overrides,
  });
}

function makeMergePreview(overrides: Partial<MergePreview> = {}): MergePreview {
  return {
    taskId: 'task-pr-1',
    workspaceId: 'ws-1',
    sourceBranch: '24h/pr-export',
    targetBranch: 'main',
    worktreePath: '/tmp/ws-1/.24hours/worktrees/task-pr-1',
    headSha: 'abc1234def5678901234567890abcdef12345678',
    targetSha: '1112223334445556667778889990001112223334',
    verifiedSha: 'abc1234def5678901234567890abcdef12345678',
    reviewedSha: 'abc1234def5678901234567890abcdef12345678',
    shaMatchesVerification: true,
    shaMatchesReview: true,
    verificationOptional: false,
    canMerge: true,
    hasWorktreeChanges: false,
    hasMainRepoChanges: false,
    aheadCount: 2,
    behindCount: 0,
    canFastForward: true,
    conflictFiles: [],
    mergeAuthority: 'human',
    diffStat: ' 1 file changed, 10 insertions(+)',
    filesChanged: [{ path: 'src/pr.ts', insertions: 10, deletions: 0, status: 'A' }],
    warnings: [],
    ...overrides,
  };
}

function makePrPreview(overrides: Partial<PrPreview> = {}): PrPreview {
  return {
    taskId: 'task-pr-1',
    workspaceId: 'ws-1',
    sourceBranch: '24h/pr-export',
    baseBranch: 'main',
    worktreePath: '/tmp/ws-1/.24hours/worktrees/task-pr-1',
    headSha: 'abc1234def5678901234567890abcdef12345678',
    aheadCount: 2,
    behindCount: 0,
    hasWorktreeChanges: false,
    verifiedSha: 'abc1234def5678901234567890abcdef12345678',
    reviewedSha: 'abc1234def5678901234567890abcdef12345678',
    shaMatchesVerification: true,
    shaMatchesReview: true,
    verificationOptional: false,
    reviewRequiredForReadyPr: false,
    ghAvailable: true,
    ghVersion: 'gh version 2.65.0',
    ghAuthenticated: true,
    ghStatusCode: 'ready',
    remotes: [
      {
        name: 'origin',
        fetchUrl: 'https://github.com/acme/demo.git',
        pushUrl: 'https://github.com/acme/demo.git',
      },
      {
        name: 'upstream',
        fetchUrl: 'https://github.com/upstream/demo.git',
        pushUrl: 'https://github.com/upstream/demo.git',
      },
    ],
    defaultRemote: 'origin',
    suggestedTitle: 'Add GitHub PR export bypass',
    suggestedBody: '## Summary\n\nAuto summary body',
    canExport: true,
    canExportDraft: true,
    blockers: [],
    warnings: [],
    ...overrides,
  };
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = host.querySelector<T>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`Missing [data-testid="${id}"]`);
  return el;
}

function query<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return host.querySelector<T>(`[data-testid="${id}"]`);
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (!setter) throw new Error('Missing native value setter');
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('GitHub PR export bilingual UI & safe badge rendering', () => {
  beforeEach(() => {
    const ws = makeWorkspace();
    useAppStore.setState({
      ...initialState,
      locale: 'en',
      workspaces: [ws],
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      tasks: [],
      panes: [],
      handoffs: [],
      alerts: [],
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
    useAppStore.setState(initialState);
  });

  it.each(['en', 'zh-CN'] as const)('keeps edits through refresh and full SHA binding, then submits the exact draft (%s)', async (locale) => {
    const pr = { ...externalPr, headSha: 'abc1234' };
    const workspace = makeWorkspace();
    workspace.panes = [
      { ...workspace.panes[0]!, id: 'review-a', name: 'Review A', role: 'review' },
      { ...workspace.panes[0]!, id: 'review-b', name: 'Review B', role: 'review' },
      { ...workspace.panes[0]!, id: 'advisor', name: 'Advisor', role: 'advisor' },
    ];
    const task = makeExternalTask(pr, { reviewVerdicts: workspace.panes.map((pane) => ({
      reviewerPaneId: pane.id, decision: 'changes_requested', round: 1, createdAt: timestamp,
      headSha: pr.headSha, summary: `Summary from ${pane.name}`,
    })) });
    useAppStore.setState({ locale, activeWorkspace: workspace, tasks: [task] });
    vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    const previews = [
      vi.spyOn(apiClient, 'getMergePreview'), vi.spyOn(apiClient, 'getTaskDiff'), vi.spyOn(apiClient, 'getTaskPrPreview'),
    ];
    const response = Promise.withResolvers<{ task: Task }>();
    const action = vi.spyOn(apiClient, 'runExternalPrAction').mockReturnValue(response.promise);
    const render = (item: Task) => act(async () => root.render(createElement(TaskDetailDrawer, { task: item, onClose: vi.fn() })));
    await render(task);
    const gate = byId('drawer-external-pr');
    expect(gate.textContent).toContain(pr.title);
    expect(gate.textContent).toContain(pr.author);
    for (const pane of workspace.panes) expect(gate.textContent).toContain(`Summary from ${pane.name}`);
    expect(gate.querySelector('a')?.getAttribute('href')).toBe(pr.url);
    expect(gate.querySelector('code')?.textContent).toBe(pr.headSha);
    expect(byId<HTMLButtonElement>('external-pr-merge').disabled).toBe(true);
    expect(byId<HTMLTextAreaElement>('external-pr-draft').value).toBe(pr.draftReviewComment);

    const comment = 'Please keep this regression check.';
    await act(async () => setInputValue(byId<HTMLTextAreaElement>('external-pr-draft'), comment));
    const refreshed = { ...task, updatedAt: '2026-12-07T12:01:00.000Z', metadata: { externalPr: { ...pr, draftReviewComment: 'New server draft.' } } };
    await act(async () => useAppStore.setState({ tasks: [refreshed] }));
    await render(refreshed);
    expect(byId<HTMLTextAreaElement>('external-pr-draft').value).toBe(comment);

    const fullPr = { ...pr, headSha: pr.headSha.padEnd(40, '0'), draftReviewComment: 'Draft from the full commit.' };
    const fullTask: Task = {
      ...refreshed, updatedAt: '2026-12-07T12:02:00.000Z', metadata: { externalPr: fullPr },
    };
    await act(async () => useAppStore.setState({ tasks: [fullTask] }));
    await render(fullTask);
    expect(byId<HTMLTextAreaElement>('external-pr-draft').value).toBe(comment);
    expect(gate.querySelector('code')?.textContent).toBe(fullPr.headSha);
    expect(byId('external-pr-request-changes').textContent).toBe(translate(locale, 'board.externalPr.requestChanges'));
    await act(async () => byId('external-pr-request-changes').click());
    expect(action).not.toHaveBeenCalled();
    await act(async () => byId('confirm-dialog-confirm').click());
    expect(action).toHaveBeenCalledWith(workspace.id, task.id, {
      action: 'request_changes', confirmHumanApproval: true, headSha: fullPr.headSha, comment,
    });
    expect(byId<HTMLButtonElement>('confirm-dialog-confirm').disabled).toBe(true);
    expect(byId<HTMLButtonElement>('external-pr-mark-done').disabled).toBe(true);

    const updated: Task = {
      ...fullTask, status: 'active', updatedAt: '2026-12-07T12:03:00.000Z',
      metadata: { externalPr: { ...fullPr, draftReviewComment: comment, changesRequest: { headSha: fullPr.headSha, submittedAt: timestamp } } },
    };
    await act(async () => response.resolve({ task: updated }));
    await render(useAppStore.getState().tasks[0]!);
    expect(byId('drawer-external-pr').textContent).toContain(translate(locale, 'board.externalPr.awaitingUpdate'));
    expect(byId<HTMLTextAreaElement>('external-pr-draft').value).toBe(comment);
    expect(byId<HTMLButtonElement>('external-pr-request-changes').disabled).toBe(true);
    for (const preview of previews) expect(preview).not.toHaveBeenCalled();
  });

  it.each([
    ['keeps the known SHA', 'abc1234', 'abc1234'],
    ['expands the short SHA', 'abc1234', 'abc1234'.padEnd(40, '0')],
    ['binds the bare PR link', undefined, 'abc1234'.padEnd(40, '0')],
  ] as const)('keeps the edited draft when the first verdict %s', async (_scenario, initialHead, reviewedHead) => {
    const render = (reviewRound: number, headSha?: string) => {
      const task = makeExternalTask({ ...externalPr, headSha, draftReviewComment: undefined }, { status: 'review', reviewRound });
      return act(async () => root.render(createElement(MergeGateCard, { workspaceId: task.workspaceId, task })));
    };
    const draft = () => byId<HTMLTextAreaElement>('external-pr-draft');
    const requestChanges = () => byId<HTMLButtonElement>('external-pr-request-changes');
    const comment = 'Please preserve the timer regression check.';

    await render(0, initialHead);
    await act(async () => setInputValue(draft(), comment));
    await render(1, reviewedHead);
    expect(draft().value).toBe(comment);
    expect(requestChanges().disabled).toBe(false);

    await render(2, 'def5678');
    expect(draft().value).toBe('');
    expect(requestChanges().disabled).toBe(true);
  });

  it.each([
    ['a different commit', 'abc1234'.padEnd(40, '1'), 1],
    ['a new round on the same commit', 'abc1234'.padEnd(40, '0'), 2],
    ['a new round on a different commit', 'def5678', 2],
  ] as const)('uses the current draft after %s', async (_change, nextHead, nextRound) => {
    const pr = { ...externalPr, headSha: 'abc1234'.padEnd(40, '0') };
    const task = makeExternalTask(pr);
    const response = Promise.withResolvers<{ task: Task }>();
    const action = vi.spyOn(apiClient, 'runExternalPrAction').mockReturnValue(response.promise);
    const render = (item: Task) => act(async () => root.render(createElement(MergeGateCard, { workspaceId: item.workspaceId, task: item })));
    await render(task);
    await act(async () => setInputValue(byId<HTMLTextAreaElement>('external-pr-draft'), 'Edited reply for the previous review.'));
    await act(async () => byId('external-pr-request-changes').click());
    await act(async () => byId('confirm-dialog-confirm').click());
    expect(action).toHaveBeenCalledOnce();

    const nextPr = { ...pr, headSha: nextHead, draftReviewComment: undefined };
    const next = makeExternalTask(nextPr, { status: 'review', reviewRound: nextRound });
    await render(next);
    expect(byId<HTMLTextAreaElement>('external-pr-draft').value).toBe('');
    await act(async () => response.reject(new ApiClientError(409, 'EXTERNAL_PR_HEAD_CHANGED', 'Previous review became stale')));
    expect(byId('drawer-external-pr').querySelector('[role="alert"]')).toBeNull();
    expect(byId<HTMLButtonElement>('external-pr-request-changes').disabled).toBe(true);

    const draft = 'Advisor’s reply for the current review.';
    await render({ ...next, metadata: { externalPr: { ...nextPr, draftReviewComment: draft } } });
    expect(byId<HTMLTextAreaElement>('external-pr-draft').value).toBe(draft);
    expect(byId<HTMLButtonElement>('external-pr-request-changes').disabled).toBe(false);
  });

  it('confirms the chosen external merge strategy, reports a drift error, and offers local completion', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    const headSha = 'a'.repeat(40);
    const task = makeExternalTask({ ...externalPr, headSha });
    const completed = { ...task, status: 'done' } as const;
    const update = vi.fn();
    const action = vi.spyOn(apiClient, 'runExternalPrAction')
      .mockRejectedValueOnce(new ApiClientError(409, 'EXTERNAL_PR_HEAD_CHANGED', 'HEAD mismatch'))
      .mockResolvedValueOnce({ task: completed });
    await act(async () => root.render(createElement(MergeGateCard, { workspaceId: task.workspaceId, task, onExternalPrUpdated: update })));
    await act(async () => setInputValue(byId<HTMLSelectElement>('external-pr-merge-strategy'), 'rebase'));
    await act(async () => byId('external-pr-merge').click());
    expect(byId('confirm-dialog').textContent).toContain('变基并合并');
    expect(byId('confirm-dialog').textContent).toContain(headSha);
    expect(action).not.toHaveBeenCalled();
    await act(async () => byId('confirm-dialog-confirm').click());
    expect(action).toHaveBeenCalledWith(task.workspaceId, task.id, {
      action: 'merge', strategy: 'rebase', headSha, confirmHumanApproval: true,
    });
    expect(byId('drawer-external-pr').querySelector('[role="alert"]')?.textContent).toContain(translate('zh-CN', 'board.externalPr.headChanged'));

    await act(async () => byId('external-pr-mark-done').click());
    expect(action).toHaveBeenCalledTimes(1);
    await act(async () => byId('confirm-dialog-cancel').click());
    expect(action).toHaveBeenCalledTimes(1);
    await act(async () => byId('external-pr-mark-done').click());
    await act(async () => byId('confirm-dialog-confirm').click());
    expect(action).toHaveBeenLastCalledWith(task.workspaceId, task.id, { action: 'mark_done' });
    expect(update).toHaveBeenCalledWith(completed);
  });

  it.each(['en', 'zh-CN'] as const)('syncs PR status in the drawer and distinguishes all completed states (%s)', async (locale) => {
    const pr = { ...externalPr, headSha: 'abc1234' };
    const task = makeExternalTask(pr);
    const mergedSha = 'e'.repeat(40);
    const completed = makeExternalTask({ ...pr, remoteCompletion: { state: 'MERGED', checkedAt: timestamp, mergedSha } }, {
      status: 'done', updatedAt: '2026-12-07T12:05:00.000Z',
    });
    useAppStore.setState({ locale, tasks: [task] });
    const detail = vi.spyOn(apiClient, 'getTaskDetail').mockResolvedValue({ task, events: [], handoffs: [] });
    const pending = Promise.withResolvers<SyncExternalPrStatusResponse>();
    const sync = vi.spyOn(apiClient, 'syncExternalPrStatus')
      .mockRejectedValueOnce(new ApiClientError(502, 'EXTERNAL_PR_GITHUB_FAILED', 'Timed out'))
      .mockResolvedValueOnce({ state: 'OPEN', task })
      .mockReturnValueOnce(pending.promise);
    const render = (item: Task) => act(async () => root.render(createElement(TaskDetailDrawer, { task: item, onClose: vi.fn() })));
    const gate = () => byId('drawer-external-pr');
    const syncButton = (label = translate(locale, 'board.externalPr.syncStatus')) =>
      Array.from(gate().querySelectorAll('button')).find((button) => button.textContent === label);
    await render(task);

    await act(async () => syncButton()!.click());
    expect(gate().querySelector('[role="alert"]')?.textContent).toContain(translate(locale, 'board.externalPr.syncFailed'));
    await act(async () => syncButton()!.click());
    expect(gate().textContent).toContain(translate(locale, 'board.externalPr.stillOpen'));
    expect(gate().querySelector('[role="alert"]')).toBeNull();
    await act(async () => syncButton()!.click());
    expect(syncButton(translate(locale, 'board.externalPr.syncingStatus'))?.disabled).toBe(true);
    expect(byId<HTMLButtonElement>('external-pr-mark-done').disabled).toBe(true);
    expect(sync).toHaveBeenLastCalledWith(task.workspaceId, task.id);

    detail.mockResolvedValue({ task: completed, events: [], handoffs: [] });
    await act(async () => pending.resolve({ state: 'MERGED', task: completed }));
    expect(useAppStore.getState().tasks).toEqual([completed]);
    await render(completed);
    expect(gate().querySelector('[role="status"]')?.textContent).toContain(translate(locale, 'board.externalPr.merged'));
    expect(gate().querySelector('[role="status"] code')?.textContent).toBe(mergedSha);
    expect(syncButton()).toBeUndefined();

    await render(makeExternalTask({ ...pr, remoteCompletion: { state: 'CLOSED', checkedAt: timestamp } }, { status: 'done' }));
    expect(gate().querySelector('[role="status"]')?.textContent).toBe(translate(locale, 'board.externalPr.closed'));
    await render(makeExternalTask(pr, { status: 'done' }));
    expect(gate().querySelector('[role="status"]')?.textContent).toBe(translate(locale, 'board.externalPr.manuallyCompleted'));
  });

  it('keeps PR export collapsed on mount, loads preview on demand, edits fields, and submits human-confirmed Draft PR export (en & zh-CN)', async () => {
    const task = makeTask();
    const getMergeSpy = vi
      .spyOn(apiClient, 'getMergePreview')
      .mockResolvedValue({ preview: makeMergePreview() });
    const getPrSpy = vi
      .spyOn(apiClient, 'getTaskPrPreview')
      .mockResolvedValue({ preview: makePrPreview() });
    const exportSpy = vi.spyOn(apiClient, 'exportTaskPr').mockResolvedValue({
      result: {
        ok: true,
        prUrl: 'https://github.com/acme/demo/pull/42',
        prNumber: 42,
        draft: true,
        alreadyExisted: false,
        remote: 'upstream',
        sourceBranch: '24h/pr-export',
        baseBranch: 'develop',
        headSha: 'abc1234def5678901234567890abcdef12345678',
        pushed: true,
      },
      task: makeTask({
        prUrl: 'https://github.com/acme/demo/pull/42',
        prNumber: 42,
        prDraft: true,
        prHeadSha: 'abc1234def5678901234567890abcdef12345678',
        prRemote: 'upstream',
        prBaseBranch: 'develop',
        prCreatedAt: timestamp,
      }),
    });
    const onPrExported = vi.fn();

    await act(async () => {
      root.render(
        createElement(MergeGateCard, {
          workspaceId: 'ws-1',
          task,
          onPrExported,
        }),
      );
    });
    await flush();

    // Local merge preview loaded, PR preview NOT fetched until user explicitly opens it
    expect(getMergeSpy).toHaveBeenCalledTimes(1);
    expect(getPrSpy).toHaveBeenCalledTimes(0);
    expect(byId('pr-export-section')).toBeTruthy();
    expect(query('pr-export-panel')).toBeNull();

    // Open PR export panel
    await act(async () => {
      byId('pr-export-toggle').click();
    });
    await flush();

    expect(getPrSpy).toHaveBeenCalledTimes(1);
    expect(byId('pr-export-panel')).toBeTruthy();
    expect(byId('pr-export-gh-status').textContent).toContain('GitHub CLI ready (gh version 2.65.0)');
    expect(byId<HTMLInputElement>('pr-export-title').value).toBe('Add GitHub PR export bypass');
    expect(byId<HTMLTextAreaElement>('pr-export-body').value).toContain('Auto summary body');
    expect(byId('pr-export-confirm-box').textContent).toContain('24h/pr-export');

    // Edit remote (triggers preview refresh), base (triggers preview refresh on blur), title, body, and toggle Draft PR
    await act(async () => {
      setInputValue(byId<HTMLSelectElement>('pr-export-remote'), 'upstream');
    });
    await flush();
    expect(getPrSpy).toHaveBeenLastCalledWith('ws-1', 'task-pr-1', {
      remote: 'upstream',
      base: 'main',
    });

    await act(async () => {
      const baseInput = byId<HTMLInputElement>('pr-export-base');
      setInputValue(baseInput, 'develop');
      baseInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    await flush();
    expect(getPrSpy).toHaveBeenLastCalledWith('ws-1', 'task-pr-1', {
      remote: 'upstream',
      base: 'develop',
    });

    await act(async () => {
      setInputValue(byId<HTMLInputElement>('pr-export-title'), 'Draft: PR export bypass');
      setInputValue(byId<HTMLTextAreaElement>('pr-export-body'), 'Edited PR summary');
      byId<HTMLInputElement>('pr-export-draft').click();
    });

    // Switch locale to zh-CN and verify localized button & push warning text
    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(byId('pr-export-confirm-button').textContent).toContain('确认推送并导出 Draft PR');
    expect(byId('pr-export-confirm-box').textContent).toContain('人工显式确认');

    // Submit explicit human-confirmed PR export
    await act(async () => {
      byId('pr-export-confirm-button').click();
    });
    await flush();

    expect(exportSpy).toHaveBeenCalledWith('ws-1', 'task-pr-1', {
      expectedHeadSha: 'abc1234def5678901234567890abcdef12345678',
      confirmHumanApproval: true,
      remote: 'upstream',
      baseBranch: 'develop',
      title: 'Draft: PR export bypass',
      body: 'Edited PR summary',
      draft: true,
    });
    expect(onPrExported).toHaveBeenCalledTimes(1);
  });

  it('displays gh missing / auth-required guidance and disables confirmation when gh is unready', async () => {
    const task = makeTask();
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({ preview: makeMergePreview() });
    const getPrSpy = vi.spyOn(apiClient, 'getTaskPrPreview').mockResolvedValue({
      preview: makePrPreview({
        ghAvailable: false,
        ghAuthenticated: false,
        ghStatusCode: GH_CLI_NOT_FOUND_ERROR_CODE,
        ghGuidance: 'Install GitHub CLI (https://cli.github.com/)',
        canExport: false,
        canExportDraft: false,
        blockers: ['GH_CLI_NOT_FOUND: Install GitHub CLI'],
      }),
    });

    await act(async () => {
      root.render(createElement(MergeGateCard, { workspaceId: 'ws-1', task }));
    });
    await flush();

    await act(async () => {
      byId('pr-export-toggle').click();
    });
    await flush();

    expect(byId('pr-export-gh-status').textContent).toContain('GitHub CLI (gh) not installed');
    expect(byId('pr-export-gh-guidance').textContent).toContain('cli.github.com');
    expect(byId<HTMLButtonElement>('pr-export-confirm-button').disabled).toBe(true);

    // Refresh when gh is installed but unauthenticated
    getPrSpy.mockResolvedValueOnce({
      preview: makePrPreview({
        ghAvailable: true,
        ghAuthenticated: false,
        ghStatusCode: GH_AUTH_REQUIRED_ERROR_CODE,
        ghGuidance: 'Run "gh auth login" in an external terminal.',
        canExport: false,
        canExportDraft: false,
        blockers: ['GH_AUTH_REQUIRED: Run gh auth login'],
      }),
    });
    await act(async () => {
      byId('pr-export-refresh').click();
    });
    await flush();

    expect(byId('pr-export-gh-status').textContent).toContain('GitHub CLI login required');
    expect(byId('pr-export-gh-guidance').textContent).toContain('gh auth login');
    expect(byId<HTMLButtonElement>('pr-export-confirm-button').disabled).toBe(true);
  });

  it('renders safe external PR badges in TaskPrBadge, TaskCard, BoardArchiveView, and TaskDetailDrawer while blocking unsafe javascript: URLs', async () => {
    const safeTask = makeTask({
      prUrl: 'https://github.com/acme/demo/pull/42',
      prNumber: 42,
      prDraft: true,
      prHeadSha: 'abc1234def5678',
      prRemote: 'origin',
      prBaseBranch: 'main',
      prCreatedAt: timestamp,
    });
    const unsafeTask = makeTask({
      id: 'task-xss',
      seq: 13,
      prUrl: 'javascript:alert(1)',
      prNumber: 99,
      prDraft: false,
    });

    // Archive search matches pr#42
    expect(matchesArchiveSearch(safeTask, 'pr#42')).toBe(true);

    // 1. Direct TaskPrBadge safe vs unsafe
    await act(async () => {
      root.render(
        createElement(
          'div',
          null,
          createElement(TaskPrBadge, { task: safeTask, testId: 'safe-pr-badge' }),
          createElement(TaskPrBadge, { task: unsafeTask, testId: 'unsafe-pr-badge' }),
        ),
      );
    });
    const safeLink = byId<HTMLAnchorElement>('safe-pr-badge');
    expect(safeLink.getAttribute('href')).toBe('https://github.com/acme/demo/pull/42');
    expect(safeLink.getAttribute('target')).toBe('_blank');
    expect(safeLink.getAttribute('rel')).toBe('noopener noreferrer');
    expect(safeLink.textContent).toContain('PR #42');
    expect(safeLink.textContent).toContain('Draft');
    expect(query('unsafe-pr-badge')).toBeNull();

    // 2. TaskCard renders PR badge safely in both active/ready AND done variants, and hides unsafe URLs
    await act(async () => {
      root.render(
        createElement(
          'div',
          null,
          createElement(TaskCard, {
            task: safeTask,
            panes: [],
            isSelected: false,
            hasDevPane: false,
            hasReviewPane: false,
            onClick: () => {},
          }),
          createElement(TaskCard, {
            task: { ...safeTask, id: 'task-pr-done', status: 'done' },
            panes: [],
            isSelected: false,
            hasDevPane: false,
            hasReviewPane: false,
            onClick: () => {},
          }),
          createElement(TaskCard, {
            task: unsafeTask,
            panes: [],
            isSelected: false,
            hasDevPane: false,
            hasReviewPane: false,
            onClick: () => {},
          }),
        ),
      );
    });
    const cardPrLink = byId<HTMLAnchorElement>('task-pr-badge-task-pr-1');
    expect(cardPrLink.getAttribute('href')).toBe('https://github.com/acme/demo/pull/42');
    expect(cardPrLink.getAttribute('rel')).toBe('noopener noreferrer');
    expect(byId<HTMLAnchorElement>('task-pr-badge-task-pr-done').getAttribute('href')).toBe(
      'https://github.com/acme/demo/pull/42',
    );
    expect(query('task-pr-badge-task-xss')).toBeNull();

    // 3. BoardArchiveView renders PR badge as a sibling (not nested inside button)
    await act(async () => {
      root.render(
        createElement(BoardArchiveView, {
          filterKey: 'ws-1',
          statusCounts: { all: 2, done: 0, archived: 2 },
          totalMatches: 2,
          visibleLimit: 50,
          onLoadMore: vi.fn(),
          tasks: [
            { ...safeTask, archived: true },
            { ...unsafeTask, archived: true },
          ],
          nowMs: Date.now(),
          selectedTaskId: null,
          search: '',
          onSearchChange: () => {},
          statusFilter: 'all',
          onStatusFilterChange: () => {},
          sourceFilter: 'all',
          onSourceFilterChange: () => {},
          onClearFilters: () => {},
          onSelectTask: () => {},
          onRestoreTask: () => {},
        }),
      );
    });
    const archivePr = byId<HTMLAnchorElement>('archive-row-pr-task-pr-1');
    expect(archivePr.getAttribute('href')).toBe('https://github.com/acme/demo/pull/42');
    expect(archivePr.closest('button')).toBeNull();
    expect(query('archive-row-pr-task-xss')).toBeNull();

    // 4. TaskDetailDrawer shows PR badge in MergeGateCard (changes tab) & Overview property grid,
    //    and hides the entire PR row for unsafe javascript: URLs
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({ preview: makeMergePreview() });
    vi.spyOn(apiClient, 'getTaskDetail').mockImplementation(async (_wsId, taskId) => ({
      task: taskId === safeTask.id ? safeTask : unsafeTask,
      events: [],
      handoffs: [],
    }));
    await act(async () => {
      root.render(createElement(TaskDetailDrawer, { task: safeTask, onClose: () => {} }));
    });
    await flush();
    expect(byId<HTMLAnchorElement>('merge-gate-pr-badge').getAttribute('href')).toBe(
      'https://github.com/acme/demo/pull/42',
    );
    await act(async () => {
      byId('drawer-tab-overview').click();
    });
    const drawerLink = byId<HTMLAnchorElement>('drawer-pr-link');
    expect(drawerLink.getAttribute('href')).toBe('https://github.com/acme/demo/pull/42');

    await act(async () => {
      root.render(createElement(TaskDetailDrawer, { task: unsafeTask, onClose: () => {} }));
    });
    await flush();
    await act(async () => {
      byId('drawer-tab-overview').click();
    });
    expect(query('drawer-pr-link')).toBeNull();
    const dtLabels = Array.from(host.querySelectorAll('dt')).map((el) => el.textContent);
    expect(dtLabels).not.toContain(translate('en', 'board.pr.drawerField'));

    // 5. Bilingual translations exist symmetrically for pr_exported & PR section
    expect(translate('en', 'board.event.pr_exported')).toBe('PR exported');
    expect(translate('zh-CN', 'board.event.pr_exported')).toBe('已导出 PR');
  });

  it('bounds PR export footer/panel with vertical scroll, refreshes unedited body on base change while preserving manual edits, and ignores stale in-flight previews across task switches', async () => {
    const task1 = makeTask({ id: 'task-pr-1', title: 'Task One' });
    const task2 = makeTask({ id: 'task-pr-2', title: 'Task Two', branchName: '24h/task-two' });

    vi.spyOn(apiClient, 'getMergePreview').mockImplementation(async (_ws, tid) => ({
      preview: makeMergePreview({ taskId: tid }),
    }));

    let resolveStaleTask1!: (value: { preview: PrPreview }) => void;
    const getPrSpy = vi.spyOn(apiClient, 'getTaskPrPreview');
    getPrSpy.mockResolvedValueOnce({
      preview: makePrPreview({
        baseBranch: 'main',
        suggestedTitle: 'Initial Title',
        suggestedBody: 'Initial auto body (main)',
      }),
    });

    await act(async () => {
      root.render(createElement(MergeGateCard, { workspaceId: 'ws-1', task: task1 }));
    });
    await flush();

    // Open PR panel and verify bounded vertical scroll classes on footer & panel
    await act(async () => {
      byId('pr-export-toggle').click();
    });
    await flush();

    expect(byId('merge-gate-footer').className).toContain('max-h-[65vh]');
    expect(byId('merge-gate-footer').className).toContain('overflow-y-auto');
    expect(byId('pr-export-panel').className).toContain('max-h-[52vh]');
    expect(byId('pr-export-panel').className).toContain('overflow-y-auto');
    expect(byId<HTMLTextAreaElement>('pr-export-body').value).toBe('Initial auto body (main)');

    // Change base branch while body is UNEDITED -> refreshes preview with { remote, base } and updates auto body
    getPrSpy.mockResolvedValueOnce({
      preview: makePrPreview({
        baseBranch: 'release',
        suggestedTitle: 'Initial Title',
        suggestedBody: 'Refreshed auto body (release)',
      }),
    });
    await act(async () => {
      const baseInput = byId<HTMLInputElement>('pr-export-base');
      setInputValue(baseInput, 'release');
      baseInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();

    expect(getPrSpy).toHaveBeenLastCalledWith('ws-1', 'task-pr-1', {
      remote: 'origin',
      base: 'release',
    });
    expect(byId<HTMLTextAreaElement>('pr-export-body').value).toBe('Refreshed auto body (release)');

    // Manually edit body, then click Refresh -> passes { remote, base } and preserves user's manual body
    await act(async () => {
      setInputValue(byId<HTMLTextAreaElement>('pr-export-body'), 'Hand-edited PR notes');
    });
    getPrSpy.mockResolvedValueOnce({
      preview: makePrPreview({
        baseBranch: 'release',
        suggestedTitle: 'Initial Title',
        suggestedBody: 'Server regenerated body',
      }),
    });
    await act(async () => {
      byId('pr-export-refresh').click();
    });
    await flush();
    expect(getPrSpy).toHaveBeenLastCalledWith('ws-1', 'task-pr-1', {
      remote: 'origin',
      base: 'release',
    });
    expect(byId<HTMLTextAreaElement>('pr-export-body').value).toBe('Hand-edited PR notes');

    // Start an in-flight refresh on task1, switch to task2 before it resolves -> stale response is ignored
    getPrSpy.mockImplementationOnce(
      () =>
        new Promise<{ preview: PrPreview }>((resolve) => {
          resolveStaleTask1 = resolve;
        }),
    );
    await act(async () => {
      byId('pr-export-refresh').click();
    });
    await act(async () => {
      root.render(createElement(MergeGateCard, { workspaceId: 'ws-1', task: task2 }));
    });
    await flush();

    // Resolve stale task1 preview -> task2 must remain closed & unpolluted
    await act(async () => {
      resolveStaleTask1({
        preview: makePrPreview({
          taskId: 'task-pr-1',
          suggestedTitle: 'STALE TASK 1 TITLE',
        }),
      });
      await Promise.resolve();
    });
    expect(query('pr-export-panel')).toBeNull();
  });

  it('displays preview errors inline above the PR form without losing user title/body drafts and recovers cleanly when baseBranch is fixed', async () => {
    const task = makeTask();
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({ preview: makeMergePreview() });
    const getPrSpy = vi.spyOn(apiClient, 'getTaskPrPreview');
    getPrSpy.mockResolvedValueOnce({ preview: makePrPreview({ baseBranch: 'main' }) });

    await act(async () => {
      root.render(createElement(MergeGateCard, { workspaceId: 'ws-1', task }));
    });
    await flush();

    await act(async () => {
      byId('pr-export-toggle').click();
    });
    await flush();

    // Hand-edit title & body drafts before triggering a 400 preview error on an invalid baseBranch
    await act(async () => {
      setInputValue(byId<HTMLInputElement>('pr-export-title'), 'My Hand-Crafted PR Title');
      setInputValue(byId<HTMLTextAreaElement>('pr-export-body'), 'My Hand-Crafted PR Body');
    });

    getPrSpy.mockRejectedValueOnce(new Error('Base branch name "bad..branch" is not a valid Git branch ref.'));
    await act(async () => {
      const baseInput = byId<HTMLInputElement>('pr-export-base');
      setInputValue(baseInput, 'bad..branch');
      baseInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    await flush();

    // Error banner renders inline, form stays visible with drafts intact, and confirm button is disabled
    expect(byId('pr-export-preview-error').textContent).toContain('bad..branch');
    expect(byId<HTMLInputElement>('pr-export-base').value).toBe('bad..branch');
    expect(byId<HTMLInputElement>('pr-export-title').value).toBe('My Hand-Crafted PR Title');
    expect(byId<HTMLTextAreaElement>('pr-export-body').value).toBe('My Hand-Crafted PR Body');
    expect(byId<HTMLButtonElement>('pr-export-confirm-button').disabled).toBe(true);

    // Fix baseBranch back to 'main' and blur -> clears error, keeps drafts, re-enables confirm button
    getPrSpy.mockResolvedValueOnce({ preview: makePrPreview({ baseBranch: 'main' }) });
    await act(async () => {
      const baseInput = byId<HTMLInputElement>('pr-export-base');
      setInputValue(baseInput, 'main');
      baseInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    await flush();

    expect(query('pr-export-preview-error')).toBeNull();
    expect(byId<HTMLInputElement>('pr-export-title').value).toBe('My Hand-Crafted PR Title');
    expect(byId<HTMLTextAreaElement>('pr-export-body').value).toBe('My Hand-Crafted PR Body');
    expect(byId<HTMLButtonElement>('pr-export-confirm-button').disabled).toBe(false);
  });
});
