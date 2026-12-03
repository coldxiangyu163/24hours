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

function makeWorkspace(overrides: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  return {
    id: 'ws-guard',
    name: 'Guardrails Demo',
    repoPath: '/tmp/guardrails-demo',
    defaultBranch: 'main',
    worktreeEnabled: true,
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

describe('GuardrailsSection blockGitPush switch and SecurityBanners disablesBlockGitPush', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalLocale = useAppStore.getState().locale;
  const originalWorkspace = useAppStore.getState().activeWorkspace;
  const originalUpdateWorkspace = useAppStore.getState().updateWorkspace;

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
      updateWorkspace: originalUpdateWorkspace,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('defaults blockGitPush switch to ON, marks dirty, shows warning when OFF, and submits blockGitPush in en and zh-CN', async () => {
    const updateWorkspaceMock = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace(), // blockGitPush omitted -> defaults to true
      updateWorkspace: updateWorkspaceMock,
    });

    await act(async () => root.render(createElement(GuardrailsSection)));

    expect(get('guardrails-advanced-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(query('guardrails-block-git-push-switch')).toBeNull();
    await act(async () => {
      get<HTMLButtonElement>('guardrails-advanced-toggle').click();
    });
    expect(get('guardrails-advanced-toggle').getAttribute('aria-expanded')).toBe('true');

    const toggle = get<HTMLButtonElement>('guardrails-block-git-push-switch');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(query('guardrails-block-git-push-warning')).toBeNull();
    expect(query('guardrails-dirty-bar')).toBeNull();
    expect(host.textContent).toContain('Block git push in managed panes');

    // Toggle OFF -> shows amber warning & sticky dirty bar
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(get('guardrails-block-git-push-warning').textContent).toContain('git push');
    expect(get('guardrails-dirty-bar')).toBeTruthy();

    // Switch locale to zh-CN and verify localized label + warning
    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(host.textContent).toContain('禁止托管终端执行 git push');
    expect(get('guardrails-block-git-push-warning').textContent).toContain('托管终端 git push 护栏已关闭');

    // Submit form -> calls updateWorkspace with blockGitPush: false
    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });
    expect(updateWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(updateWorkspaceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        blockGitPush: false,
      }),
    );
  });

  it('omits blockGitPush from updateWorkspace payload when only unrelated settings like defaultBranch change', async () => {
    const updateWorkspaceMock = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace({ blockGitPush: false }),
      updateWorkspace: updateWorkspaceMock,
    });

    await act(async () => root.render(createElement(GuardrailsSection)));

    const branchInput = get<HTMLInputElement>('guardrails-branch-input');
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      valueSetter.call(branchInput, 'release');
      branchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });
    expect(updateWorkspaceMock).toHaveBeenCalledTimes(1);
    const firstPayload = updateWorkspaceMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(firstPayload.defaultBranch).toBe('release');
    expect('blockGitPush' in firstPayload).toBe(false);

    // Expand L3 and toggle the switch explicitly -> includes blockGitPush in the next submit
    await act(async () => {
      get<HTMLButtonElement>('guardrails-advanced-toggle').click();
    });
    await act(async () => {
      get<HTMLButtonElement>('guardrails-block-git-push-switch').click();
    });
    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });
    expect(updateWorkspaceMock).toHaveBeenCalledTimes(2);
    const secondPayload = updateWorkspaceMock.mock.calls[1]![0] as Record<string, unknown>;
    expect(secondPayload.blockGitPush).toBe(true);
  });

  it('surfaces disablesBlockGitPush in formatPausedRepoConfigFields and UntrustedRepoConfigBanner (en & zh-CN)', async () => {
    const summary: RepoConfigTrustSummary = {
      hasVerifyCommands: false,
      hasCustomPaneCommands: false,
      hasPatrols: false,
      disablesBlockGitPush: true,
      sourcePath: '/tmp/untrusted/.24hours/workspace.json',
      verifyCommandCount: 0,
      customPaneCommandCount: 0,
      patrolCount: 0,
    };

    expect(formatPausedRepoConfigFields(summary, 'en')).toEqual([
      'blockGitPush: false (disables managed git push guardrail)',
    ]);
    expect(formatPausedRepoConfigFields(summary, 'zh-CN')).toEqual([
      '关闭托管终端 git push 护栏（blockGitPush: false）',
    ]);

    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace({
        blockGitPush: true,
        repoConfigTrusted: false,
        untrustedRepoConfigSummary: summary,
      }),
    });

    await act(async () => root.render(createElement(UntrustedRepoConfigBanner)));
    expect(get('untrusted-repo-config-banner').textContent).toContain(
      'blockGitPush: false (disables managed git push guardrail)',
    );

    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(get('untrusted-repo-config-banner').textContent).toContain(
      '关闭托管终端 git push 护栏（blockGitPush: false）',
    );
  });
});
