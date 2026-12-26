// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HandoffEvent,
  SendWorkspaceDigestResponse,
  Task,
  WorkspaceConfig,
  WorkspaceDigest,
} from '@24hours/shared';
import { apiClient, ApiClientError } from '../src/api/client';
import { ExternalPrReviewActions } from '../src/components/common/ExternalPrReviewActions';
import { AlertsPopover } from '../src/components/layout/AlertsPopover';
import { MorningDigestModal } from '../src/components/patrols/MorningDigestModal';
import { PatrolsView } from '../src/components/patrols/PatrolsView';
import { translate } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';
import { parseExternalPrEntries } from '../src/utils/externalPr';

const timestamp = '2026-12-07T08:00:00.000Z';
const workspace: WorkspaceConfig = {
  id: 'ws-patrol-digest',
  name: 'Alpha Repo',
  repoPath: '/tmp/alpha',
  defaultBranch: 'main',
  worktreeEnabled: true,
  maxReviewRounds: 2,
  draftWaitMs: 15_000,
  stallTimeoutMs: 600_000,
  verifyCommands: [],
  panes: [
    {
      id: 'pane-adv',
      workspaceId: 'ws-patrol-digest',
      name: 'Advisor',
      role: 'advisor',
      adapterId: 'claude',
      permissionScope: 'read-only',
      autoRestart: true,
      persistent: true,
      order: 0,
    },
  ],
  patrols: [],
  autoStartPanes: false,
  createdAt: timestamp,
  updatedAt: timestamp,
};

function makeDigest(overrides: Partial<WorkspaceDigest> = {}): WorkspaceDigest {
  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    sinceHours: 12,
    windowStart: '2026-12-06T20:00:00.000Z',
    windowEnd: timestamp,
    generatedAt: timestamp,
    mergedTasks: [
      {
        id: 'task-m1',
        seq: 42,
        title: 'Ship zero-friction onboarding',
        mergedSha: 'abcdef1234567890',
        mergedAt: '2026-12-07T04:00:00.000Z',
        conclusion: 'All 5 packages green',
      },
    ],
    mergedCount: 1,
    readyTasks: [
      {
        id: 'task-r1',
        seq: 43,
        title: 'Add Morning Digest',
        branchName: '24h/morning-digest',
        reviewedSha: '1234567890abcdef',
        reviewRound: 1,
        updatedAt: timestamp,
      },
    ],
    readyCount: 1,
    reviews: {
      changesRequestedCount: 2,
      reworkRounds: 1,
      approvedCount: 2,
      escalatedCount: 0,
      affectedTaskCount: 1,
      reviewFeedbackHandoffCount: 1,
    },
    patrols: {
      totalRuns: 8,
      quietRuns: 7,
      dedupedRuns: 3,
      skippedRuns: 0,
      zeroTokenSkippedRuns: 7,
      triggeredRuns: 1,
      errorRuns: 0,
      wakeCount: 1,
      quietRatePct: 87.5,
    },
    unacknowledgedAlerts: [
      {
        id: 'al-1',
        kind: 'merge_ready',
        severity: 'info',
        title: 'Ready to merge: Add Morning Digest',
        message: 'Approved by Review B',
        taskId: 'task-r1',
        createdAt: timestamp,
      },
    ],
    unacknowledgedAlertCount: 1,
    enabledWebhookCount: 1,
    markdown: '# 24hours Morning Digest — Alpha Repo (last 12h)\n- Merged locally: 1',
    ...overrides,
  };
}

const prUrl = 'https://github.com/Owner/Repo/pull/12';
const pr = { url: prUrl, repo: 'Owner/Repo', number: 12, headSha: 'abc1234', draft: true, title: 'Improve startup' };

it('keeps PR radar versions and draft markers, deduplicating case-insensitive bare and formatted links', () => {
  const text = [
    `${prUrl.toLowerCase()}.`,
    `#12 @ABC1234 [draft] Improve startup (${prUrl})`,
    '#14 @fedcba9 Simplify review (https://github.com/Owner/Repo/pull/14)',
    'See https://github.com/Org/Other/pull/12 and https://github.com/Org/Other/pull/19/files',
  ].join('\r\n');
  expect(parseExternalPrEntries(text)).toEqual([
    pr,
    { repo: 'Owner/Repo', number: 14, headSha: 'fedcba9', draft: false, title: 'Simplify review', url: 'https://github.com/Owner/Repo/pull/14' },
    { repo: 'Org/Other', number: 12, url: 'https://github.com/Org/Other/pull/12' },
  ]);
});

const reviewTask: Task = {
  id: 'review-pr', seq: 42, workspaceId: workspace.id, title: pr.title,
  status: 'review', description: '', priority: 'medium', source: 'manual', labels: [],
  archived: false, reviewRound: 0, maxReviewRounds: 2, createdAt: timestamp, updatedAt: timestamp,
  assignedPaneId: workspace.panes[0]!.id,
  metadata: { externalPr: pr },
};

const advisorDispatch: HandoffEvent = {
  id: 'hof-pr-advisor', workspaceId: workspace.id, taskId: reviewTask.id,
  toPaneId: workspace.panes[0]!.id, toRole: 'advisor', kind: 'assign', round: 1,
  message: 'Review PR #12', escalatedToAdvisor: false, respectDraftShield: true,
  deliveryStatus: 'queued', createdAt: timestamp,
};

describe('PatrolModal new 0-token presets & MorningDigestModal UI', () => {
  const originalState = useAppStore.getState();
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(apiClient, 'workspaceRecovery').mockResolvedValue({ merges: [], deliveries: [] });
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    useAppStore.setState({
      activeWorkspace: workspace,
      activeWorkspaceId: workspace.id,
      locale: 'en',
      patrols: [],
      recentPatrolRuns: [],
      tasks: [],
      handoffs: [],
      toasts: [],
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    useAppStore.setState(originalState, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ['en', 'Review PR', '+1 more'],
    ['zh-CN', '评审 PR', '+1 条'],
  ] as const)('previews the first nonempty line and only badges a quiet repeat (%s)', async (locale, reviewLabel, moreLabel) => {
    const firstLine = `#12 @abc1234 [draft] Improve startup (${prUrl})`;
    const secondLine = '#14 @fedcba9 Simplify review (https://github.com/Owner/REPO/pull/14)';
    const outputSnippet = `\n  \n${firstLine}\r\n\t\r\n${secondLine}\n`;
    const previous = {
      id: 'previous', workspaceId: workspace.id, patrolId: 'pr-radar', outcome: 'triggered' as const,
      outputSnippet, outputHash: 'same', startedAt: '2026-12-07T07:00:00.000Z', finishedAt: '2026-12-07T07:00:00.000Z', durationMs: 5,
    };
    useAppStore.setState({ locale, recentPatrolRuns: [
      { ...previous, id: 'quiet', outcome: 'quiet', startedAt: '2026-12-07T09:00:00.000Z', finishedAt: '2026-12-07T09:00:00.000Z' },
      { ...previous, id: 'triggered', startedAt: timestamp, finishedAt: timestamp },
      previous,
    ] });
    await act(async () => root.render(createElement(PatrolsView)));
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="patrol-runs-show-heartbeats"]')!.click());

    const row = host.querySelector('[data-testid="patrol-run-row-triggered"]')!;
    expect(row.querySelector('[data-testid="patrol-run-dedup-triggered"]')).toBeNull();
    expect(host.querySelector('[data-testid="patrol-run-dedup-quiet"]')?.textContent).toBe(translate(locale, 'patrols.runs.dedupBadge'));
    const summary = row.querySelector('code')!;
    expect(summary.textContent).toBe(firstLine);
    expect(summary.parentElement?.textContent).toBe(firstLine + moreLabel);
    expect(summary.title).toBe(outputSnippet);
    expect(Array.from(row.querySelectorAll('button[title^="Owner/"]'), (button) => button.textContent)).toEqual([
      `${reviewLabel} #12`, `${reviewLabel} #14`,
    ]);
  });

  it('adds a repository qualifier only in mixed groups and uses owners for name collisions', async () => {
    const entries = parseExternalPrEntries([
      `#12 @abc1234 [draft] Improve startup (${prUrl})`,
      'https://github.com/Other/repo/pull/12',
      'https://github.com/Org/Unique/pull/12',
      'https://github.com/ORG/unique/pull/14',
    ].join('\n'));
    await act(async () => root.render(createElement(ExternalPrReviewActions, {
      workspaceId: workspace.id, entries, observedAt: timestamp, tasks: [{ ...reviewTask, status: 'ready' }],
    })));
    expect(Array.from(host.querySelectorAll('button'), ({ textContent, title }) => [textContent, title])).toEqual([
      ['View #42 · Owner/Repo#12', 'Owner/Repo#12 · Improve startup'],
      ['Review PR #12 · Other/repo#12', 'Other/repo#12'],
      ['Review PR #12 · Unique#12', 'Org/Unique#12'],
      ['Review PR #14 · unique#14', 'ORG/unique#14'],
    ]);
  });

  it('arranges review from a run row and opens the same review from the inspector without a second request', async () => {
    const schedule = vi.spyOn(apiClient, 'scheduleExternalPrReview').mockResolvedValue({
      task: reviewTask, action: 'created', handoff: advisorDispatch,
    });
    useAppStore.setState({
      locale: 'zh-CN', activeView: 'patrols', selectedTaskId: null,
      recentPatrolRuns: [{
        id: 'pr-run', workspaceId: workspace.id, patrolId: 'pr-radar', outcome: 'triggered',
        outputSnippet: `#12 @abc1234 [draft] Improve startup (${prUrl})`,
        startedAt: '2026-12-07T07:59:59.000Z', finishedAt: timestamp, durationMs: 1000,
      }],
    });
    await act(async () => root.render(createElement(PatrolsView)));
    const row = host.querySelector('[data-testid="patrol-run-row-pr-run"]')!;
    const arrange = Array.from(row.querySelectorAll('button')).find((button) => button.textContent === '评审 PR #12')!;
    await act(async () => arrange.click());
    expect(schedule).toHaveBeenCalledWith(workspace.id, { ...pr, observedAt: timestamp });
    expect(useAppStore.getState().selectedTaskId).toBe(reviewTask.id);

    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="patrol-run-view-pr-run"]')!.click());
    const inspector = Array.from(document.querySelectorAll('[role="dialog"]')).find((dialog) =>
      dialog.querySelector('[data-testid="patrol-output-copy"]'),
    )!;
    const open = Array.from(inspector.querySelectorAll('button')).find((button) => button.textContent === '查看评审 #42')!;
    await act(async () => open.click());
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState()).toMatchObject({ selectedTaskId: reviewTask.id, activeView: 'board' });
  });

  it('arranges a new SHA from an alert even when the PR already has a review card', async () => {
    const headSha = 'fedcba9';
    const observedAt = '2026-12-07T09:00:00.000Z';
    const completed: Task = {
      ...reviewTask, status: 'ready', metadata: { externalPr: { ...pr, headObservedAt: timestamp } },
    };
    const updated = { ...reviewTask, metadata: { externalPr: { ...pr, headSha, headObservedAt: observedAt } } };
    const schedule = vi.spyOn(apiClient, 'scheduleExternalPrReview').mockResolvedValue({ task: updated, action: 'reopened' });
    useAppStore.setState({
      activeView: 'patrols', alertsPopoverOpen: true, tasks: [completed], workspaces: [workspace],
      alerts: [{
        id: 'alert-pr', workspaceId: workspace.id, kind: 'patrol_triggered', severity: 'info', title: 'PR radar',
        message: `#12 @${headSha} [draft] Improve startup (${prUrl})`, acknowledged: false, createdAt: observedAt,
      }],
    });
    await act(async () => root.render(createElement(AlertsPopover)));
    const alert = document.querySelector('[data-testid="alert-item-alert-pr"]')!;
    const arrange = Array.from(alert.querySelectorAll('button')).find((button) => button.textContent === 'Review PR #12')!;
    await act(async () => arrange.click());
    expect(schedule).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledWith(workspace.id, { ...pr, headSha, observedAt });
    expect(useAppStore.getState()).toMatchObject({ selectedTaskId: reviewTask.id, activeView: 'board', alertsPopoverOpen: false, tasks: [updated] });
  });

  it.each([
    ['run', 'ready', '2026-12-07T07:00:00.000Z'],
    ['alert', 'ready', '2026-12-07T07:00:00.000Z'],
    ['alert', 'done', '2026-12-07T09:00:00.000Z'],
  ] as const)('opens the existing review from a %s when the task is %s', async (source, status, observedAt) => {
    const schedule = vi.spyOn(apiClient, 'scheduleExternalPrReview');
    const completed: Task = {
      ...reviewTask, status,
      metadata: { externalPr: {
        ...pr, headSha: 'fedcba9', headObservedAt: timestamp, seenHeadShas: ['fedcba9'],
        draftReviewComment: 'Thanks for the update.',
      } },
    };
    const message = `#12 @abc1234 Improve startup (${prUrl})`;
    useAppStore.setState({
      activeView: 'patrols', alertsPopoverOpen: source === 'alert', tasks: [completed], workspaces: [workspace],
      alerts: [{
        id: 'old-pr-alert', workspaceId: workspace.id, kind: 'patrol_triggered', severity: 'info', title: 'PR radar',
        message, acknowledged: false, createdAt: observedAt,
      }],
      recentPatrolRuns: [{
        id: 'old-pr-run', workspaceId: workspace.id, patrolId: 'pr-radar', outcome: 'triggered',
        outputSnippet: message, startedAt: observedAt, finishedAt: observedAt, durationMs: 5,
      }],
    });
    await act(async () => root.render(createElement(source === 'alert' ? AlertsPopover : PatrolsView)));
    const entryId = source === 'alert' ? 'alert-item-old-pr-alert' : 'patrol-run-row-old-pr-run';
    const entry = document.querySelector(`[data-testid="${entryId}"]`)!;
    const open = Array.from(entry.querySelectorAll('button')).find((button) => button.textContent === 'View #42')!;
    await act(async () => open.click());
    expect(schedule).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ selectedTaskId: reviewTask.id, activeView: 'board', tasks: [completed] });
  });

  it.each([
    ['en', 'CLOSED', 'PR #12 was closed on GitHub'],
    ['zh-CN', 'CLOSED', 'PR #12 已在 GitHub 关闭'],
    ['en', 'MERGED', 'PR #12 was merged on GitHub'],
    ['zh-CN', 'MERGED', 'PR #12 已在 GitHub 合并'],
  ] as const)('refreshes a completed review and reports the GitHub state (%s, %s)', async (locale, state, title) => {
    const completed: Task = { ...reviewTask, status: 'done', updatedAt: '2026-12-07T08:05:00.000Z',
      metadata: { externalPr: { ...pr, remoteCompletion: { state, checkedAt: timestamp } } },
    };
    const reopened: Task = { ...reviewTask, reviewRound: 2, updatedAt: '2026-12-07T08:10:00.000Z' };
    const schedule = vi.spyOn(apiClient, 'scheduleExternalPrReview')
      .mockRejectedValueOnce(new ApiClientError(409, `EXTERNAL_PR_REMOTE_${state}`, 'Terminal PR', { task: completed }))
      .mockResolvedValueOnce({ task: reopened, action: 'reopened' });
    useAppStore.setState({ locale, activeView: 'patrols', tasks: [reviewTask], selectedTaskId: null, handoffs: [] });
    function renderActions(tasks: Task[]) {
      return act(async () => root.render(createElement(ExternalPrReviewActions, {
        workspaceId: workspace.id, entries: [pr], observedAt: timestamp, tasks,
      })));
    }
    await renderActions([reviewTask]);
    const button = () => host.querySelector<HTMLButtonElement>('button')!;
    await act(async () => button().click());
    expect(useAppStore.getState()).toMatchObject({ activeView: 'patrols', selectedTaskId: null, tasks: [completed] });
    expect(useAppStore.getState().toasts).toContainEqual(expect.objectContaining({ title, tone: 'warning' }));

    await renderActions([completed]);
    await act(async () => button().click());
    expect(schedule).toHaveBeenCalledTimes(state === 'CLOSED' ? 2 : 1);
    expect(useAppStore.getState()).toMatchObject({ selectedTaskId: reviewTask.id, tasks: [state === 'CLOSED' ? reopened : completed] });
  });

  it.each(['en', 'zh-CN'] as const)('warns about a failed dispatch and retries from the same patrol entry (%s)', async (locale) => {
    const schedule = vi.spyOn(apiClient, 'scheduleExternalPrReview')
      .mockResolvedValueOnce({ task: reviewTask, action: 'created', handoff: { ...advisorDispatch, deliveryStatus: 'failed' } })
      .mockResolvedValueOnce({ task: reviewTask, action: 'existing', handoff: { ...advisorDispatch, id: 'hof-pr-retry' } });
    useAppStore.setState({
      locale, activeView: 'patrols', selectedTaskId: null,
      recentPatrolRuns: [{
        id: 'retry-run', workspaceId: workspace.id, patrolId: 'pr-radar', outcome: 'triggered',
        outputSnippet: `#12 @abc1234 [draft] Improve startup (${prUrl})`,
        startedAt: timestamp, finishedAt: timestamp, durationMs: 5,
      }],
    });
    await act(async () => root.render(createElement(PatrolsView)));
    const row = host.querySelector('[data-testid="patrol-run-row-retry-run"]')!;
    const arrange = Array.from(row.querySelectorAll('button')).find((button) =>
      button.textContent === translate(locale, 'board.externalPr.schedule', { number: 12 }),
    )!;
    await act(async () => arrange.click());
    expect(useAppStore.getState()).toMatchObject({ activeView: 'patrols', selectedTaskId: null, tasks: [reviewTask] });
    expect(useAppStore.getState().toasts).toContainEqual(expect.objectContaining({
      title: translate(locale, 'board.externalPr.advisorDeliveryFailed'),
      description: translate(locale, 'board.externalPr.advisorDeliveryRetry'),
    }));

    const retry = Array.from(row.querySelectorAll('button')).find((button) =>
      button.textContent === translate(locale, 'board.externalPr.openReviewNumber', { seq: 42 }),
    )!;
    await act(async () => retry.click());
    expect(schedule).toHaveBeenCalledTimes(2);
    expect(schedule).toHaveBeenLastCalledWith(workspace.id, { ...pr, observedAt: timestamp });
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: reviewTask.id, tasks: [reviewTask] });
  });

  it.each(['en', 'zh-CN'] as const)(
    'applies all GitHub patrol presets and the CI Failure Watch in PatrolModal (%s)',
    async (locale) => {
      useAppStore.setState({ locale });
      await act(async () => root.render(createElement(PatrolsView)));

      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="new-patrol-button"]')!.click();
      });

      // 1. GitHub Issue Label Poll preset
      await act(async () => {
        host
          .querySelector<HTMLButtonElement>('[data-testid="patrol-preset-github-issue-label-poll"]')!
          .click();
      });
      expect(host.querySelector<HTMLInputElement>('#patrol-name-input')?.value).toBe(
        translate(locale, 'patrols.modal.preset.githubIssuePoll.label'),
      );
      expect(host.querySelector<HTMLSelectElement>('#patrol-kind-select')?.value).toBe('issue_poll');
      const mode = host.querySelector<HTMLSelectElement>('#patrol-diff-mode-select')!;
      expect(mode.value).toBe('new_lines');
      expect(mode.selectedOptions[0]?.textContent).toBe(translate(locale, 'patrols.modal.diffNewLines'));
      expect(host.querySelector<HTMLInputElement>('#patrol-command-input')?.value).toContain(
        'gh issue list --label agent-ready --state open --limit 100 --json number,title,url --template ',
      );
      expect(host.querySelector<HTMLInputElement>('#patrol-interval-input')?.value).toBe('300');

      // 2. CI / Regression Failure Watch preset
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="patrol-preset-ci-failure-watch"]')!.click();
      });
      expect(host.querySelector<HTMLInputElement>('#patrol-name-input')?.value).toBe(
        translate(locale, 'patrols.modal.preset.ciFailureWatch.label'),
      );
      expect(host.querySelector<HTMLSelectElement>('#patrol-kind-select')?.value).toBe('command');
      expect(mode.value).toBe('snapshot');
      expect(mode.selectedOptions[0]?.textContent).toBe(translate(locale, 'patrols.modal.diffSnapshot'));
      expect(host.querySelector<HTMLInputElement>('#patrol-command-input')?.value).toContain(
        'gh run list --status failure --limit 5 --json databaseId,workflowName,headBranch,displayTitle,url,createdAt',
      );

      expect(host.querySelectorAll('[data-testid^="patrol-preset-"]')).toHaveLength(9);
      const presets = [
        ['github-new-issues-radar', 'githubIssueRadar', 'gh issue list', false],
        ['github-new-prs-radar', 'githubPrRadar', 'gh pr list', false],
        ['github-pr-review-poll', 'githubPrReview', 'gh pr list --label agent-review', true],
      ] as const;
      for (const [id, key, command, wakes] of presets) {
        const button = host.querySelector<HTMLButtonElement>(`[data-testid="patrol-preset-${id}"]`)!;
        await act(async () => button.click());
        expect(button.getAttribute('aria-pressed')).toBe('true');
        expect(host.querySelector<HTMLInputElement>('#patrol-name-input')?.value).toBe(
          translate(locale, `patrols.modal.preset.${key}.label`),
        );
        expect(host.querySelector<HTMLSelectElement>('#patrol-kind-select')?.value).toBe('issue_poll');
        expect(mode.value).toBe('new_lines');
        expect(host.querySelector<HTMLInputElement>('#patrol-command-input')?.value).toContain(
          `${command} --state open --limit 100`,
        );
        expect(host.querySelector('#patrol-create-task-switch')?.getAttribute('aria-checked')).toBe(String(wakes));
        expect(host.querySelector('#patrol-wake-switch')?.getAttribute('aria-checked')).toBe(String(wakes));
        const prompt = host.querySelector<HTMLTextAreaElement>('#patrol-prompt-textarea')!;
        expect(prompt.disabled).toBe(!wakes);
        expect(prompt.value).toBe(translate(locale, `patrols.modal.preset.${key}.prompt`));
        if (wakes) {
          for (const action of [
            'gh pr view', 'gh pr diff', 'gh pr checks', 'pnpm install', 'pnpm test',
            'gh pr comment', 'gh pr review', 'gh pr merge', 'git push',
          ]) expect(prompt.value).toContain(`\`${action}\``);
        }
      }
    },
  );

  it('opens live feedback from the digest without including it in the report or sending a webhook', async () => {
    const feedback = { id: 'req', kind: 'requirement', text: 'Preserve selection', status: 'open', createdAt: timestamp };
    const task = { ...reviewTask, id: 'local', metadata: { userFeedback: [feedback] } };
    useAppStore.setState({ tasks: [task], activeView: 'patrols' });
    const close = vi.fn();
    const send = vi.spyOn(apiClient, 'sendWorkspaceDigest');
    vi.spyOn(apiClient, 'getWorkspaceDigest').mockResolvedValue({ digest: makeDigest() });
    await act(() => root.render(createElement(MorningDigestModal, { open: true, workspace, onClose: close })));
    const button = host.querySelector<HTMLButtonElement>('[data-testid="digest-attention-local"]')!;
    expect(button.textContent).toContain(feedback.text);
    const markdown = host.querySelector('[data-testid="digest-markdown-preview"]')!;
    expect(markdown.textContent).not.toContain(feedback.text);
    expect(markdown.closest('details')?.open).toBe(false);
    await act(() => button.click());
    expect(close).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({ activeView: 'board', selectedTaskId: 'local',
      taskDrawerRequest: { taskId: 'local', action: 'feedback' } });
  });

  it('never sends or copies the previous time window after a report fetch fails', async () => {
    vi.spyOn(apiClient, 'getWorkspaceDigest').mockResolvedValueOnce({ digest: makeDigest() })
      .mockRejectedValueOnce(new Error('Unavailable'));
    await act(() => root.render(createElement(MorningDigestModal, { open: true, workspace, onClose: vi.fn() })));
    await act(() => host.querySelector<HTMLButtonElement>('[data-testid="digest-window-24h"]')!.click());
    expect(host.querySelector('[data-testid="digest-error"]')?.textContent).toContain('Unavailable');
    expect(host.querySelector('[data-testid="digest-send-webhook-button"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[data-testid="digest-copy-button"]')!.disabled).toBe(true);
    expect(host.querySelector('[data-testid="digest-markdown-preview"]')).toBeNull();
  });

  it.each(['en', 'zh-CN'] as const)(
    'loads Morning Digest, switches window, copies markdown, and pushes to enabled webhook (%s)',
    async (locale) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      });

      const getDigestSpy = vi
        .spyOn(apiClient, 'getWorkspaceDigest')
        .mockImplementation(async (_wsId, hours = 12) => ({
          digest: makeDigest({
            sinceHours: hours,
            markdown: `# 24hours Morning Digest — Alpha Repo (last ${hours}h)`,
          }),
        }));

      const sendDigestSpy = vi.spyOn(apiClient, 'sendWorkspaceDigest').mockResolvedValue({
        ok: true,
        attempted: 1,
        succeeded: 1,
        failed: 0,
        deliveries: [
          {
            webhookId: 'wh-1',
            webhookName: 'Team Slack',
            template: 'slack',
            ok: true,
            statusCode: 200,
            latencyMs: 42,
          },
        ],
        digest: makeDigest({ sinceHours: 24 }),
      } satisfies SendWorkspaceDigestResponse);

      useAppStore.setState({ locale });
      await act(async () => root.render(createElement(PatrolsView)));

      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="patrols-digest-button"]')!.click();
      });
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="morning-digest-modal"]')).not.toBeNull(),
      );
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="digest-stat-merged"]')?.textContent).toBe('1'),
      );

      expect(getDigestSpy).toHaveBeenCalledWith(workspace.id, 12);
      expect(host.querySelector('[data-testid="digest-stat-rework"]')?.textContent).toBe('2');
      expect(host.querySelector('[data-testid="digest-stat-ready"]')?.textContent).toBe('1');
      expect(host.querySelector('[data-testid="digest-stat-patrols"]')?.textContent).toBe('8');
      expect(host.querySelector('[data-testid="digest-markdown-preview"]')?.textContent).toContain(
        'last 12h',
      );

      // Switch time window to 24h
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="digest-window-24h"]')!.click();
      });
      await vi.waitFor(() => expect(getDigestSpy).toHaveBeenCalledWith(workspace.id, 24));
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="digest-markdown-preview"]')?.textContent).toContain(
          'last 24h',
        ),
      );

      // Copy markdown summary
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="digest-copy-button"]')!.click();
      });
      expect(writeText).toHaveBeenCalledWith('# 24hours Morning Digest — Alpha Repo (last 24h)');

      // Push digest via enabled webhook
      const sendBtn = host.querySelector<HTMLButtonElement>('[data-testid="digest-send-webhook-button"]')!;
      expect(sendBtn).not.toBeNull();
      await act(async () => sendBtn.click());
      expect(sendDigestSpy).toHaveBeenCalledWith(workspace.id, { sinceHours: 24 });
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="digest-send-status"]')).not.toBeNull(),
      );
    },
  );

  it('hides webhook push button when no enabled webhooks exist', async () => {
    vi.spyOn(apiClient, 'getWorkspaceDigest').mockResolvedValue({
      digest: makeDigest({ enabledWebhookCount: 0 }),
    });
    await act(async () => root.render(createElement(PatrolsView)));
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="patrols-digest-button"]')!.click();
    });
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="digest-markdown-preview"]')).not.toBeNull(),
    );
    expect(host.querySelector('[data-testid="digest-send-webhook-button"]')).toBeNull();
  });
});
