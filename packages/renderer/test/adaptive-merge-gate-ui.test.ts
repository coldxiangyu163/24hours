// @vitest-environment happy-dom
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MergePreview, Task, TaskReviewDecision, WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { MergeGateCard } from '../src/components/board/MergeGateCard';
import { useAppStore } from '../src/store/appStore';

const timestamp = '2026-12-18T10:00:00.000Z';
const initialState = useAppStore.getState();
let host: HTMLDivElement;
let root: Root;

function makeWorkspace(): WorkspaceConfig {
  return {
    id: 'ws-adaptive-ui',
    name: 'Adaptive UI',
    repoPath: '/tmp/ws-adaptive-ui',
    defaultBranch: 'main',
    worktreeEnabled: true,
    reviewMode: 'adaptive',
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
    id: 'task-adaptive-ui-1',
    workspaceId: 'ws-adaptive-ui',
    seq: 1,
    title: 'Adaptive merge card',
    description: '',
    status: 'ready',
    priority: 'medium',
    source: 'manual',
    labels: [],
    branchName: '24h/adaptive-ui',
    worktreePath: '/tmp/ws-adaptive-ui/.24hours/worktrees/task-adaptive-ui-1',
    archived: false,
    reviewRound: 0,
    maxReviewRounds: 2,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

function makeDecision(overrides: Partial<TaskReviewDecision> = {}): TaskReviewDecision {
  return {
    headSha: 'abc1234def5678901234567890abcdef12345678',
    scope: 'single',
    verification: 'required',
    rationale: 'decision',
    byPaneId: 'pane-advisor',
    recordedAt: timestamp,
    targetBranch: 'main',
    targetSha: '1112223334445556667778889990001112223334',
    ...overrides,
  };
}

function makePreview(overrides: Partial<MergePreview> = {}): MergePreview {
  return {
    taskId: 'task-adaptive-ui-1',
    workspaceId: 'ws-adaptive-ui',
    sourceBranch: '24h/adaptive-ui',
    targetBranch: 'main',
    worktreePath: '/tmp/ws-adaptive-ui/.24hours/worktrees/task-adaptive-ui-1',
    headSha: 'abc1234def5678901234567890abcdef12345678',
    targetSha: '1112223334445556667778889990001112223334',
    verifiedSha: null,
    reviewedSha: null,
    shaMatchesVerification: false,
    shaMatchesReview: false,
    verificationOptional: true,
    reviewMode: 'adaptive',
    reviewDecision: makeDecision(),
    decisionMatchesHead: true,
    reviewScope: 'single',
    requiredReviewCount: 1,
    approvedReviewerCount: 1,
    reviewRequired: true,
    reviewWaived: false,
    reviewSatisfied: true,
    verificationRequired: true,
    verificationWaived: false,
    verificationSatisfied: true,
    mergeBlockers: [],
    canMerge: true,
    hasWorktreeChanges: false,
    hasMainRepoChanges: false,
    aheadCount: 1,
    behindCount: 0,
    canFastForward: true,
    conflictFiles: [],
    mergeAuthority: 'human',
    warnings: [],
    filesChanged: [],
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function renderCard(task: Task, preview: MergePreview): Promise<void> {
  await act(async () => {
    root.unmount();
  });
  root = createRoot(host);
  vi.restoreAllMocks();
  vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({ preview });
  await act(async () => {
    root.render(createElement(MergeGateCard, { workspaceId: task.workspaceId, task }));
  });
  await flush();
}

function queryTestId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.querySelector<T>(`[data-testid="${id}"]`);
}

function requireTestId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = queryTestId<T>(id);
  if (!element) throw new Error(`Missing data-testid="${id}"`);
  return element;
}

describe('MergeGateCard adaptive decision/waiver states', () => {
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

  it('labels missing, pending, waived, and satisfied adaptive decisions distinctly', async () => {
    const task = makeTask({ reviewedSha: 'abc1234def5678901234567890abcdef12345678' });

    await renderCard(
      makeTask(),
      makePreview({
        reviewDecision: null,
        decisionMatchesHead: false,
        reviewScope: undefined,
        requiredReviewCount: 0,
        approvedReviewerCount: 0,
        reviewRequired: false,
        reviewSatisfied: false,
        verificationRequired: false,
        verificationSatisfied: false,
        canMerge: false,
        mergeBlockers: [{ code: 'REVIEW_DECISION_MISSING', message: 'Missing decision' }],
      }),
    );
    let pill = requireTestId('merge-adaptive-decision-pill');
    expect(pill.getAttribute('data-state')).toBe('missing');
    expect(pill.textContent).toContain('No current decision');
    expect(requireTestId('merge-review-pending-badge').textContent).toContain('Review pending');

    await renderCard(
      makeTask(),
      makePreview({
        reviewSatisfied: false,
        requiredReviewCount: 1,
        approvedReviewerCount: 0,
        verificationWaived: true,
        verificationSatisfied: true,
        verificationRequired: false,
        canMerge: false,
        mergeBlockers: [{ code: 'REVIEW_REQUIRED', message: 'Review approval required' }],
      }),
    );
    pill = requireTestId('merge-adaptive-decision-pill');
    expect(pill.getAttribute('data-state')).toBe('pending');
    expect(pill.textContent).toContain('Decision pending');
    expect(requireTestId('merge-review-pending-badge').textContent).toContain('Review pending');

    await renderCard(
      task,
      makePreview({
        reviewDecision: makeDecision({ scope: 'direct', verification: 'not_required' }),
        reviewScope: 'direct',
        requiredReviewCount: 0,
        approvedReviewerCount: 0,
        reviewRequired: false,
        reviewWaived: true,
        reviewSatisfied: true,
        verificationRequired: false,
        verificationWaived: true,
        verificationSatisfied: true,
      }),
    );
    pill = requireTestId('merge-adaptive-decision-pill');
    expect(pill.getAttribute('data-state')).toBe('waived');
    expect(pill.textContent).toContain('Explicitly waived');
    expect(requireTestId('merge-review-waived-badge').textContent).toContain('Review explicitly waived');
    expect(requireTestId('merge-verify-optional-badge').textContent).toContain('Explicitly waived');

    await renderCard(
      task,
      makePreview({
        reviewedSha: 'abc1234def5678901234567890abcdef12345678',
        verifiedSha: 'abc1234def5678901234567890abcdef12345678',
        shaMatchesReview: true,
        shaMatchesVerification: true,
        verificationOptional: false,
        verificationRequired: true,
        verificationSatisfied: true,
      }),
    );
    pill = requireTestId('merge-adaptive-decision-pill');
    expect(pill.getAttribute('data-state')).toBe('satisfied');
    expect(pill.textContent).toContain('Decision satisfied');
    expect(requireTestId('merge-review-satisfied-badge').textContent).toContain('Reviewed');
  });

  it('shows the current rationale and routes a missing decision to the correct Advisor or team setup', async () => {
    const task = makeTask();
    const preview = makePreview({
      canMerge: false, decisionMatchesHead: false,
      reviewDecision: makeDecision({ rationale: 'Independently verify the risky change', adjudication: 'Recheck on latest' }),
      mergeBlockers: [{ code: 'REVIEW_DECISION_STALE', message: 'Technical detail' }],
    });
    const open = vi.fn();
    vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({ preview });
    await act(() => root.render(createElement(MergeGateCard, { workspaceId: task.workspaceId, task, onOpenAdvisor: open })));
    expect(requireTestId('merge-adaptive-gate').textContent).toContain('Independently verify the risky change');
    expect(requireTestId('merge-adaptive-gate').textContent).toContain('Recheck on latest');
    const action = () => requireTestId('merge-advisor-next-step').querySelector('button')!;
    expect(action().textContent).toContain('Set up Advisor');
    await act(() => action().click());
    expect(open).toHaveBeenLastCalledWith(undefined);
    await act(() => useAppStore.setState({ activeWorkspace: { ...makeWorkspace(), panes: [{ role: 'advisor', id: 'new-advisor' }] } }));
    await act(() => action().click());
    expect(open).toHaveBeenLastCalledWith('new-advisor');
    expect(requireTestId('merge-blocker-hint').textContent).toContain('The candidate changed');
    expect(requireTestId<HTMLButtonElement>('merge-approve-start').disabled).toBe(true);
  });

  it('never shows green no-verify-scripts when adaptive verification is blocked', async () => {
    await renderCard(
      makeTask(),
      makePreview({
        reviewDecision: makeDecision({ scope: 'direct', verification: 'required' }),
        reviewScope: 'direct',
        requiredReviewCount: 0,
        approvedReviewerCount: 0,
        reviewRequired: false,
        reviewWaived: true,
        reviewSatisfied: true,
        verificationOptional: true,
        verificationRequired: true,
        verificationWaived: false,
        verificationSatisfied: false,
        shaMatchesVerification: false,
        canMerge: false,
        mergeBlockers: [
          { code: 'VERIFICATION_CONFIG_MISSING', message: 'Verification config missing' },
        ],
        warnings: ['Verification config missing'],
      }),
    );
    expect(requireTestId('merge-adaptive-decision-pill').getAttribute('data-state')).toBe('pending');
    expect(requireTestId('merge-verify-blocked-badge').textContent).toContain('Verification blocked');
    expect(requireTestId('merge-verify-blocked-badge').className).toContain('amber');
    expect(document.body.textContent).not.toContain('No verify scripts');
    expect(requireTestId('merge-adaptive-gate').textContent).toContain('VERIFICATION_CONFIG_MISSING');
  });

  it('uses bilingual adaptive labels in zh-CN', async () => {
    useAppStore.setState({ locale: 'zh-CN' });
    await renderCard(
      makeTask(),
      makePreview({
        reviewDecision: null,
        decisionMatchesHead: false,
        reviewScope: undefined,
        requiredReviewCount: 0,
        approvedReviewerCount: 0,
        reviewRequired: false,
        reviewSatisfied: false,
        verificationRequired: false,
        verificationSatisfied: false,
        canMerge: false,
        mergeBlockers: [{ code: 'VERIFICATION_CONFIG_MISSING', message: '验证配置缺失' }],
      }),
    );
    expect(requireTestId('merge-adaptive-decision-pill').textContent).toContain('当前提交无裁决');
    expect(requireTestId('merge-verify-blocked-badge').textContent).toContain('验证受阻');
  });

  it('shows an unconfigured-verification toast instead of passed for empty adaptive verification results', async () => {
    const task = makeTask();
    const preview = makePreview({
      reviewDecision: makeDecision({ scope: 'direct', verification: 'not_required' }),
      reviewScope: 'direct',
      requiredReviewCount: 0,
      approvedReviewerCount: 0,
      reviewRequired: false,
      reviewWaived: true,
      reviewSatisfied: true,
      verificationRequired: false,
      verificationWaived: true,
      verificationSatisfied: true,
      canMerge: true,
    });
    await renderCard(task, preview);
    const verifyTask = vi.spyOn(apiClient, 'verifyTask').mockResolvedValue({
      task: {
        ...task,
        lastVerifyResult: {
          id: 'ver-empty',
          taskId: task.id,
          headSha: preview.headSha,
          policyHash: 'policy',
          passed: false,
          steps: [],
          startedAt: timestamp,
          finishedAt: timestamp,
        },
      },
      result: {
        id: 'ver-empty',
        taskId: task.id,
        headSha: preview.headSha,
        policyHash: 'policy',
        passed: false,
        steps: [],
        startedAt: timestamp,
        finishedAt: timestamp,
      },
    });
    await act(async () => {
      requireTestId('merge-run-verify-btn').click();
      await flush();
    });
    expect(verifyTask).toHaveBeenCalled();
    const pushToast = useAppStore.getState().pushToast as unknown as ReturnType<typeof vi.fn>;
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Verification not configured',
      tone: 'warning',
    }));
    expect(pushToast.mock.calls.some(([toast]) => String(toast.title).includes('Verification passed'))).toBe(false);
  });

  it('shows user feedback kinds, evidence, and blocks merge for unresolved requirements in fixed mode', async () => {
    const task = makeTask({
      metadata: {
        userFeedback: [
          {
            id: 'fb-open',
            text: '必须保留的用户原话',
            kind: 'requirement',
            status: 'open',
            createdAt: timestamp,
            source: 'human',
          },
          {
            id: 'fb-suggestion',
            text: '普通建议',
            kind: 'suggestion',
            status: 'resolved',
            createdAt: timestamp,
            source: 'human',
            resolution: {
              conclusion: '已考虑',
              evidence: '设计记录 /tmp/evidence.log',
              headSha: 'abc1234def5678901234567890abcdef12345678',
              resolvedAt: timestamp,
              resolvedBy: { type: 'human' },
            },
          },
        ],
      },
    });
    const preview = makePreview({
      reviewMode: 'single',
      reviewDecision: null,
      decisionMatchesHead: false,
      reviewScope: undefined,
      requiredReviewCount: undefined,
      approvedReviewerCount: undefined,
      reviewRequired: undefined,
      reviewWaived: undefined,
      reviewSatisfied: undefined,
      verificationRequired: undefined,
      verificationWaived: undefined,
      verificationSatisfied: undefined,
      warnings: ['Unresolved user requirement fb-open: 必须保留的用户原话', 'Other Git warning'],
      mergeBlockers: [
        {
          code: 'UNRESOLVED_USER_REQUIREMENT',
          message: 'Unresolved user requirement fb-open: 必须保留的用户原话',
        },
      ],
      canMerge: false,
    });
    await renderCard(task, preview);
    const gate = requireTestId('merge-feedback-gate');
    expect(gate.textContent).toContain('User feedback gate');
    expect(gate.textContent).toContain('必须保留的用户原话');
    expect(gate.textContent).toContain('Requirement (blocking)');
    expect(gate.textContent).toContain('Suggestion');
    expect(gate.textContent).toContain('设计记录 /tmp/evidence.log');
    expect(requireTestId('merge-gate-scroll-body').textContent).toContain('Other Git warning');
    expect(requireTestId('merge-gate-scroll-body').textContent).not.toContain('fb-open');
    expect(gate.textContent?.split('必须保留的用户原话')).toHaveLength(2);
    expect((requireTestId<HTMLButtonElement>('merge-approve-start')).disabled).toBe(true);
    expect(requireTestId('merge-blocker-hint').textContent).toContain(
      'Unresolved user requirement blocks merge',
    );
  });

  it('updates feedback blocking immediately and reloads preview when feedback changes in the same column', async () => {
    const headSha = 'abc1234def5678901234567890abcdef12345678';
    const feedback = {
      id: 'fb-live',
      text: '保持原话的阻断要求',
      kind: 'requirement' as const,
      status: 'open' as const,
      createdAt: timestamp,
      source: 'human' as const,
    };
    const task = makeTask({ metadata: { userFeedback: [feedback] } });
    const preview = makePreview({
      reviewMode: 'single',
      reviewDecision: null,
      decisionMatchesHead: false,
      reviewScope: undefined,
      requiredReviewCount: 0,
      approvedReviewerCount: 0,
      reviewRequired: false,
      reviewWaived: false,
      reviewSatisfied: false,
      verificationRequired: false,
      verificationWaived: false,
      verificationSatisfied: true,
      mergeBlockers: [],
      canMerge: true,
    });
    await act(async () => root.unmount());
    root = createRoot(host);
    vi.restoreAllMocks();
    const previewSpy = vi.spyOn(apiClient, 'getMergePreview').mockResolvedValue({ preview });
    await act(async () => {
      useAppStore.setState({ tasks: [task] });
      root.render(createElement(MergeGateCard, { workspaceId: task.workspaceId, task }));
    });
    await flush();
    expect(useAppStore.getState().tasks.find((item) => item.id === task.id)?.currentHeadSha).toBe(preview.headSha);
    expect(queryTestId<HTMLButtonElement>('merge-approve-start')?.disabled).toBe(true);
    expect(queryTestId('merge-feedback-gate')?.textContent).toContain('保持原话的阻断要求');

    const resolvedTask = makeTask({
      updatedAt: '2026-11-21T10:09:00.000Z',
      metadata: {
        userFeedback: [
          {
            ...feedback,
            status: 'resolved',
            resolution: {
              conclusion: '已完成',
              evidence: 'evidence log',
              headSha,
              resolvedAt: '2026-11-21T10:08:30.000Z',
              resolvedBy: { type: 'human' },
            },
          },
        ],
      },
    });
    await act(async () => {
      root.render(createElement(MergeGateCard, { workspaceId: task.workspaceId, task: resolvedTask }));
    });
    await flush();
    expect(previewSpy.mock.calls.length).toBeGreaterThan(1);
    expect(queryTestId<HTMLButtonElement>('merge-approve-start')?.disabled).toBe(false);
    expect(queryTestId('merge-feedback-gate')?.textContent).toContain('evidence log');
  });
});
