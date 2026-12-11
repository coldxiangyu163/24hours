// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SendWorkspaceDigestResponse,
  WorkspaceConfig,
  WorkspaceDigest,
} from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { PatrolsView } from '../src/components/patrols/PatrolsView';
import { translate } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';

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

describe('PatrolModal new 0-token presets & MorningDigestModal UI', () => {
  const originalState = useAppStore.getState();
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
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
      expect(host.querySelector('#patrol-kind-select')?.getAttribute('data-value')).toBe('issue_poll');
      const mode = host.querySelector<HTMLElement>('#patrol-diff-mode-select')!;
      expect(mode.getAttribute('data-value')).toBe('new_lines');
      expect(mode.textContent).toBe(translate(locale, 'patrols.modal.diffNewLines'));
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
      expect(host.querySelector('#patrol-kind-select')?.getAttribute('data-value')).toBe('command');
      expect(mode.getAttribute('data-value')).toBe('snapshot');
      expect(mode.textContent).toBe(translate(locale, 'patrols.modal.diffSnapshot'));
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
        expect(host.querySelector('#patrol-kind-select')?.getAttribute('data-value')).toBe('issue_poll');
        expect(mode.getAttribute('data-value')).toBe('new_lines');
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
      // 打开后焦点落在右上角的关闭键
      expect(document.activeElement).toBe(
        host.querySelector('[data-testid="morning-digest-modal"] [data-dialog-header] button[aria-label]'),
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
        host.querySelector<HTMLButtonElement>('[data-testid="digest-window"] [data-value="24"]')!.click();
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
