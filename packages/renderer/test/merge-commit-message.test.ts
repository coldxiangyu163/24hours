// @vitest-environment happy-dom
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MergePreview, Task, WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { MergeGateCard } from '../src/components/board/MergeGateCard';
import { translate } from '../src/i18n';
import { useAppStore } from '../src/store/appStore';

const timestamp = '2026-12-07T14:00:00.000Z';
const initialState = useAppStore.getState();

let host: HTMLDivElement;
let root: Root;

function makeWorkspace(id = 'ws-merge-msg'): WorkspaceConfig {
  return {
    id,
    name: 'Merge Commit UI',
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
    panes: [],
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-msg-1',
    workspaceId: 'ws-merge-msg',
    seq: 115,
    title: '帮我把登录跳转修一下谢谢！！！\n顺便看下样式',
    description: '',
    status: 'ready',
    priority: 'medium',
    source: 'manual',
    labels: [],
    branchName: '24h/fix-login-redirect',
    worktreePath: '/tmp/ws-merge-msg/.24hours/worktrees/task-msg-1',
    archived: false,
    reviewRound: 1,
    maxReviewRounds: 2,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

function makeMergePreview(overrides: Partial<MergePreview> = {}): MergePreview {
  return {
    taskId: 'task-msg-1',
    workspaceId: 'ws-merge-msg',
    sourceBranch: '24h/fix-login-redirect',
    targetBranch: 'main',
    worktreePath: '/tmp/ws-merge-msg/.24hours/worktrees/task-msg-1',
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
    recommendedCommitMessage: 'Merge 24h/fix-login-redirect: fix(auth): preserve redirect query',
    commitMessageHint: {
      reasons: ['multiline', 'colloquial'],
      originalLength: 23,
    },
    diffStat: ' 1 file changed, 8 insertions(+)',
    filesChanged: [{ path: 'src/auth.ts', insertions: 8, deletions: 0, status: 'M' }],
    warnings: [],
    ...overrides,
  };
}

function byTestId<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.querySelector<T>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`Missing data-testid="${id}"`);
  return el;
}

function queryTestId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.querySelector<T>(`[data-testid="${id}"]`);
}

function setInputValue(el: HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLSelectElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('MergeGateCard recommended merge commit message UX', () => {
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const ws = makeWorkspace();
    useAppStore.setState({
      ...initialState,
      locale: 'en',
      activeWorkspaceId: ws.id,
      activeWorkspace: ws,
      workspaces: [ws],
      pushToast: vi.fn(),
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
    useAppStore.setState(initialState);
  });

  it('prefills recommendedCommitMessage, shows non-blocking hint, supports inline edit & reset, and submits edited message', async () => {
    const task = makeTask();
    const preview = makeMergePreview();
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({ preview });
    const mergeSpy = vi.spyOn(apiClient, 'mergeTask').mockResolvedValue({
      task: { ...task, status: 'done', mergedSha: preview.targetSha },
      result: {
        ok: true,
        taskId: task.id,
        mergedSha: preview.targetSha,
        headSha: preview.headSha,
        targetBranch: 'main',
        strategy: 'merge',
        pushed: false,
        worktreeCleaned: true,
        mergedAt: timestamp,
      },
    });
    const onMerged = vi.fn();

    await act(async () => {
      root.render(
        createElement(MergeGateCard, {
          workspaceId: task.workspaceId,
          task,
          onMerged,
        }),
      );
    });
    await flush();

    // Prefilled directly outside collapsed options + non-blocking hint shown
    const input = byTestId<HTMLTextAreaElement>('merge-commit-message-input');
    expect(input.value).toBe(preview.recommendedCommitMessage);
    expect(queryTestId('merge-commit-message-reset')).toBeNull();
    const hint = byTestId('merge-commit-message-hint');
    expect(hint.textContent).toContain(translate('en', 'board.merge.commitMessage.reason.multiline'));
    expect(hint.textContent).toContain(translate('en', 'board.merge.commitMessage.reason.colloquial'));

    // Inline edit reveals one-click reset button
    await act(async () => {
      setInputValue(input, 'feat(auth): custom merge title\n\nInclude regression tests.');
    });
    expect(input.value).toBe('feat(auth): custom merge title\n\nInclude regression tests.');
    const resetBtn = byTestId<HTMLButtonElement>('merge-commit-message-reset');
    expect(resetBtn).toBeTruthy();

    // Clicking reset restores recommendedCommitMessage and hides reset button
    await act(async () => {
      resetBtn.click();
    });
    expect(input.value).toBe(preview.recommendedCommitMessage);
    expect(queryTestId('merge-commit-message-reset')).toBeNull();

    // Edit again and confirm merge -> custom message is sent in API payload
    await act(async () => {
      setInputValue(input, 'fix(auth): human edited merge subject');
    });
    await act(async () => {
      byTestId<HTMLButtonElement>('merge-approve-start').click();
    });
    expect(byTestId('merge-confirm-box')).toBeTruthy();
    await act(async () => {
      byTestId<HTMLButtonElement>('confirm-merge-button').click();
    });
    await flush();

    expect(mergeSpy).toHaveBeenCalledExactlyOnceWith(
      task.workspaceId,
      task.id,
      expect.objectContaining({
        expectedHeadSha: preview.headSha,
        expectedTargetBranch: preview.targetBranch,
        expectedTargetSha: preview.targetSha,
        strategy: 'merge',
        commitMessage: 'fix(auth): human edited merge subject',
        confirmHumanApproval: true,
      }),
    );
    expect(onMerged).toHaveBeenCalledTimes(1);
  });

  it('shows ff-only notice without commit message input and omits commitMessage on ff-only merge (zh-CN locale)', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    const task = makeTask();
    const preview = makeMergePreview();
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({ preview });
    const mergeSpy = vi.spyOn(apiClient, 'mergeTask').mockResolvedValue({
      task: { ...task, status: 'done', mergedSha: preview.headSha },
      result: {
        ok: true,
        taskId: task.id,
        mergedSha: preview.headSha,
        headSha: preview.headSha,
        targetBranch: 'main',
        strategy: 'ff-only',
        pushed: false,
        worktreeCleaned: true,
        mergedAt: timestamp,
      },
    });

    await act(async () => {
      root.render(
        createElement(MergeGateCard, {
          workspaceId: task.workspaceId,
          task,
          onMerged: vi.fn(),
        }),
      );
    });
    await flush();

    // Verify zh-CN hint copy renders cleanly before switching strategy
    const zhHint = byTestId('merge-commit-message-hint');
    expect(zhHint.textContent).toContain(translate('zh-CN', 'board.merge.commitMessage.reason.colloquial'));

    // Open merge options and switch strategy to ff-only
    const optionsBtn = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(translate('zh-CN', 'board.merge.options.button')),
    );
    expect(optionsBtn).toBeTruthy();
    await act(async () => {
      optionsBtn!.click();
    });
    const strategySelect = document.getElementById('task-merge-strategy') as HTMLSelectElement;
    expect(strategySelect).toBeTruthy();
    await act(async () => {
      setInputValue(strategySelect, 'ff-only');
    });

    // ff-only hides commit input and renders explicit notice
    expect(queryTestId('merge-commit-message-input')).toBeNull();
    const ffNotice = byTestId('merge-commit-message-ff-notice');
    expect(ffNotice.textContent).toContain(translate('zh-CN', 'board.merge.commitMessage.ffOnlyNotice'));

    await act(async () => {
      byTestId<HTMLButtonElement>('merge-approve-start').click();
    });
    await act(async () => {
      byTestId<HTMLButtonElement>('confirm-merge-button').click();
    });
    await flush();

    expect(mergeSpy).toHaveBeenCalledExactlyOnceWith(
      task.workspaceId,
      task.id,
      expect.objectContaining({
        expectedHeadSha: preview.headSha,
        expectedTargetBranch: preview.targetBranch,
        expectedTargetSha: preview.targetSha,
        strategy: 'ff-only',
        commitMessage: undefined,
        confirmHumanApproval: true,
      }),
    );
  });
});
