// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoConfigTrustSummary, WorkspaceConfig } from '@24hours/shared';
import {
  formatPausedRepoConfigFields,
  UntrustedRepoConfigBanner,
} from '../src/components/layout/SecurityBanners';
import { GuardrailsSection } from '../src/components/settings/GuardrailsSection';
import { useAppStore } from '../src/store/appStore';
import { apiClient, ApiClientError } from '../src/api/client';

function makeWorkspace(overrides: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  return {
    id: 'ws-prep',
    name: 'Worktree Prep Demo',
    repoPath: '/tmp/worktree-prep-demo',
    defaultBranch: 'main',
    worktreeEnabled: true,
    worktreeLinkPaths: [],
    shortTmpDirEnabled: true,
    maxReviewRounds: 2,
    reviewMode: 'single',
    mergeAuthority: 'human',
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    verifyCommands: [],
    panes: [],
    patrols: [],
    autoStartPanes: false,
    repoConfigTrusted: true,
    untrustedRepoConfigSummary: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('GuardrailsSection worktree pre-warm + short TMPDIR & SecurityBanners hasWorktreeSetupCommand', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalLocale = useAppStore.getState().locale;
  const originalWorkspace = useAppStore.getState().activeWorkspace;
  const originalWorkspaceId = useAppStore.getState().activeWorkspaceId;
  const originalUpdateWorkspace = useAppStore.getState().updateWorkspace;
  const originalInspectRepo = useAppStore.getState().inspectRepo;

  function query<T extends HTMLElement = HTMLElement>(id: string) {
    return host.querySelector<T>(`[data-testid="${id}"]`);
  }

  function get<T extends HTMLElement = HTMLElement>(id: string) {
    const el = query<T>(id);
    if (!el) throw new Error(`Missing [data-testid="${id}"]`);
    return el;
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useAppStore.setState({
      locale: originalLocale,
      activeWorkspace: originalWorkspace,
      activeWorkspaceId: originalWorkspaceId,
      updateWorkspace: originalUpdateWorkspace,
      inspectRepo: originalInspectRepo,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('validates worktreeLinkPaths live (blocking .., absolute, and .git), renders bilingual labels, and submits normalized config', async () => {
    const updateWorkspaceMock = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace(),
      updateWorkspace: updateWorkspaceMock,
    });

    await act(async () => root.render(createElement(GuardrailsSection)));

    expect(get('guardrails-advanced-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(query('guardrails-short-tmpdir-switch')).toBeNull();
    expect(query('guardrails-worktree-link-paths')).toBeNull();
    expect(query('guardrails-worktree-setup-command')).toBeNull();

    await act(async () => {
      get<HTMLButtonElement>('guardrails-advanced-toggle').click();
    });
    expect(get('guardrails-advanced-toggle').getAttribute('aria-expanded')).toBe('true');

    const tmpSwitch = get<HTMLButtonElement>('guardrails-short-tmpdir-switch');
    const linkPathsInput = get<HTMLTextAreaElement>('guardrails-worktree-link-paths');
    const setupInput = get<HTMLInputElement>('guardrails-worktree-setup-command');

    expect(tmpSwitch.getAttribute('aria-checked')).toBe('true');
    expect(linkPathsInput.value).toBe('');
    expect(setupInput.value).toBe('');
    expect(query('guardrails-dirty-bar')).toBeNull();
    expect(host.textContent).toContain('Auto-isolate short temp directory');
    expect(host.textContent).toContain('Pre-warmed Dependency Directories');
    expect(host.textContent).toContain('New Task Setup Command');
    expect(host.textContent).toContain('packages/app/node_modules');
    expect(host.textContent).toContain('avoid writable build outputs');

    // Invalid paths show inline error and disable save
    for (const invalidVal of ['../secret', '/etc/passwd', '.git/hooks']) {
      await act(async () => {
        setInputValue(linkPathsInput, invalidVal);
      });
      expect(get('guardrails-worktree-link-paths-error')).toBeTruthy();
      expect(get<HTMLButtonElement>('save-guardrails-button').disabled).toBe(true);
      await act(async () => {
        get<HTMLButtonElement>('save-guardrails-button').click();
      });
      expect(updateWorkspaceMock).not.toHaveBeenCalled();
    }

    // Switch locale to zh-CN and verify localized labels & error copy
    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(host.textContent).toContain('自动隔离短临时目录');
    expect(host.textContent).toContain('加速复用的依赖目录');
    expect(host.textContent).toContain('新任务初始化命令');
    expect(host.textContent).toContain('勿填可写构建产物');
    expect(get('guardrails-worktree-link-paths-error').textContent).toContain('无效的依赖目录路径');

    // Fix to valid comma/newline-separated paths, set setup command, toggle short TMPDIR off
    await act(async () => {
      setInputValue(linkPathsInput, 'node_modules, packages/shared/node_modules\npackages/app/node_modules/');
      setInputValue(setupInput, 'pnpm install --offline --frozen-lockfile');
      tmpSwitch.click();
    });
    expect(query('guardrails-worktree-link-paths-error')).toBeNull();
    expect(get<HTMLButtonElement>('save-guardrails-button').disabled).toBe(false);

    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });
    expect(updateWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(updateWorkspaceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreeLinkPaths: [
          'node_modules',
          'packages/shared/node_modules',
          'packages/app/node_modules',
        ],
        worktreeSetupCommand: 'pnpm install --offline --frozen-lockfile',
        shortTmpDirEnabled: false,
      }),
    );
  });

  it('omits worktreeSetupCommand when only unrelated settings like defaultBranch change (preserves repo_trust)', async () => {
    const updateWorkspaceMock = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace({
        worktreeSetupCommand: 'echo from-repo',
        worktreeLinkPaths: ['node_modules'],
      }),
      updateWorkspace: updateWorkspaceMock,
    });

    await act(async () => root.render(createElement(GuardrailsSection)));

    await act(async () => {
      setInputValue(get<HTMLInputElement>('guardrails-branch-input'), 'release');
    });
    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });
    expect(updateWorkspaceMock).toHaveBeenCalledTimes(1);
    const firstPayload = updateWorkspaceMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(firstPayload.defaultBranch).toBe('release');
    expect('worktreeSetupCommand' in firstPayload).toBe(false);

    // Expand L3 and explicitly edit worktreeSetupCommand -> includes it in payload
    await act(async () => {
      get<HTMLButtonElement>('guardrails-advanced-toggle').click();
    });
    await act(async () => {
      setInputValue(get<HTMLInputElement>('guardrails-worktree-setup-command'), 'echo custom-local');
    });
    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });
    expect(updateWorkspaceMock).toHaveBeenCalledTimes(2);
    const secondPayload = updateWorkspaceMock.mock.calls[1]![0] as Record<string, unknown>;
    expect(secondPayload.worktreeSetupCommand).toBe('echo custom-local');
  });

  it('surfaces hasWorktreeSetupCommand in formatPausedRepoConfigFields and UntrustedRepoConfigBanner (en & zh-CN)', async () => {
    const summary: RepoConfigTrustSummary = {
      hasVerifyCommands: false,
      hasCustomPaneCommands: false,
      hasPatrols: false,
      hasWorktreeSetupCommand: true,
      sourcePath: '/tmp/untrusted/.24hours/workspace.json',
      verifyCommandCount: 0,
      customPaneCommandCount: 0,
      patrolCount: 0,
    };

    expect(formatPausedRepoConfigFields(summary, 'en')).toEqual([
      'task environment setup script',
    ]);
    expect(formatPausedRepoConfigFields(summary, 'zh-CN')).toEqual([
      '任务环境初始化脚本',
    ]);

    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace({
        repoConfigTrusted: false,
        untrustedRepoConfigSummary: summary,
      }),
    });

    await act(async () => root.render(createElement(UntrustedRepoConfigBanner)));
    expect(get('untrusted-repo-config-banner').textContent).toContain(
      'task environment setup script',
    );

    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(get('untrusted-repo-config-banner').textContent).toContain(
      '任务环境初始化脚本',
    );
  });

  it('loads the source only on request and requires a fresh choice after a configuration change', async () => {
    const summary = { hasVerifyCommands: false, hasCustomPaneCommands: true, hasPatrols: false,
      autoApprovePaneCount: 2, sourcePath: '/tmp/workspace/.24hours/workspace.json' };
    const workspace = makeWorkspace({ repoConfigTrusted: false, untrustedRepoConfigSummary: summary });
    useAppStore.setState({ locale: 'zh-CN', activeWorkspace: workspace, activeWorkspaceId: workspace.id });
    const first = { workspaceId: workspace.id, repoConfigRevision: 'a'.repeat(64), summary, hasRepoConfig: true, autoStartPanes: false };
    const second = { ...first, repoConfigRevision: 'b'.repeat(64), autoStartPanes: true };
    const read = vi.spyOn(apiClient, 'reviewRepoConfig').mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...first, source: '{"version":1}' }).mockResolvedValue(second);
    const save = vi.spyOn(apiClient, 'trustRepoConfig').mockRejectedValueOnce(new ApiClientError(409, 'REPO_CONFIG_CHANGED', 'changed'));
    const click = async (id: string) => act(() => get(id).click());
    await act(() => root.render(createElement(UntrustedRepoConfigBanner)));
    expect(read).not.toHaveBeenCalled();
    await click('trust-repo-config-button');
    expect(get('repo-review').textContent).toContain('自动批准的终端（2 个）');
    expect(read).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    expect(query('repo-review-content')).toBeNull();
    await click('repo-review-source');
    expect(read).toHaveBeenLastCalledWith(workspace.id, expect.anything(), first.repoConfigRevision);
    expect(get('repo-review-content').textContent).toBe('{"version":1}');
    await click('repo-review-apply');
    expect(save).toHaveBeenCalledExactlyOnceWith(workspace.id, true, first.repoConfigRevision);
    expect(query('repo-review-apply')).toBeNull();
    expect(get('repo-review-error').textContent).toContain('配置文件已变化');
    await click('repo-review-reload');
    expect(query('repo-review-content')).toBeNull();
    expect(get('repo-review').textContent).toContain('自动启动终端');
    await click('repo-review-cancel');
    expect(query('repo-review')).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
    await click('trust-repo-config-button');
    const other = { ...workspace, id: 'other' };
    await act(() => useAppStore.setState({ activeWorkspace: other, activeWorkspaceId: other.id }));
    expect(query('repo-review')).toBeNull();
    expect(read).toHaveBeenCalledTimes(4);
    await act(() => useAppStore.setState({ activeWorkspace: workspace, activeWorkspaceId: workspace.id }));
    expect(query('repo-review')).toBeNull();
  });

  it('offers opt-in recommended verify commands passively without auto-saving, and flags L3 validation errors clearly', async () => {
    const updateWorkspaceMock = vi.fn().mockResolvedValue(undefined);
    const inspectRepoMock = vi.fn().mockResolvedValue({
      valid: true,
      exists: true,
      isGitRepo: true,
      hasRepoConfig: false,
      repoConfigHasExecFields: false,
      recommendedVerifyCommands: ['pnpm typecheck', 'pnpm test', 'pnpm build'],
    });
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace({
        verifyCommands: [{ id: 'v-existing', name: 'test', command: 'pnpm test', timeoutSeconds: 300 }],
      }),
      updateWorkspace: updateWorkspaceMock,
      inspectRepo: inspectRepoMock,
    });

    await act(async () => root.render(createElement(GuardrailsSection)));
    // Wait for passive inspectRepo promise resolution
    await act(async () => {
      await Promise.resolve();
    });

    expect(inspectRepoMock).toHaveBeenCalledWith('/tmp/worktree-prep-demo');
    const panel = get('guardrails-recommended-verify-panel');
    // Only missing commands are proposed; existing `pnpm test` is omitted
    expect(panel.textContent).toContain('pnpm typecheck');
    expect(panel.textContent).toContain('pnpm build');
    expect(panel.textContent).not.toContain('pnpm test');
    expect(query('guardrails-dirty-bar')).toBeNull();
    expect(updateWorkspaceMock).not.toHaveBeenCalled();

    // Clicking opt-in appends missing commands into draft ONLY (dirty state, no auto-save)
    await act(async () => {
      get<HTMLButtonElement>('guardrails-enable-recommended-verify').click();
    });
    expect(updateWorkspaceMock).not.toHaveBeenCalled();
    expect(query('guardrails-recommended-verify-panel')).toBeNull();
    expect(get('guardrails-dirty-bar')).toBeTruthy();

    // Adding a manual row leaves cwdScope undefined while adopted recommendations carry cwdScope: 'workspace'
    await act(async () => {
      get<HTMLButtonElement>('add-verify-command').click();
    });
    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });
    expect(updateWorkspaceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        verifyCommands: [
          expect.objectContaining({ command: 'pnpm test' }),
          expect.objectContaining({ name: 'typecheck', command: 'pnpm typecheck', timeoutMs: 120_000, cwdScope: 'workspace' }),
          expect.objectContaining({ name: 'build', command: 'pnpm build', timeoutMs: 120_000, cwdScope: 'workspace' }),
          expect.objectContaining({ command: 'pnpm test' }),
        ],
      }),
    );
    const submittedVerify = (updateWorkspaceMock.mock.calls[0]?.[0] as { verifyCommands: Array<{ cwdScope?: string }> }).verifyCommands;
    expect(submittedVerify[0]?.cwdScope).toBeUndefined();
    expect(submittedVerify[3]?.cwdScope).toBeUndefined();

    // Expanding L3 and entering invalid link path shows error indicator even if collapsed manually
    await act(async () => {
      get<HTMLButtonElement>('guardrails-advanced-toggle').click();
    });
    await act(async () => {
      setInputValue(get<HTMLTextAreaElement>('guardrails-worktree-link-paths'), '../secret');
    });
    expect(get('guardrails-advanced-error-indicator')).toBeTruthy();
    await act(async () => {
      get<HTMLButtonElement>('guardrails-advanced-toggle').click();
    });
    expect(get('guardrails-advanced-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(get('guardrails-advanced-error-indicator')).toBeTruthy();
  });
});
