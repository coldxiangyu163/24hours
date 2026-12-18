// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_ROLE_DEFAULT_PROMPTS,
  buildAgentLanguageDirective,
  type PaneConfig,
  type WorkspaceConfig,
} from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { PromptsSection } from '../src/components/settings/PromptsSection';
import { SettingsView } from '../src/components/settings/SettingsView';
import { useAppStore } from '../src/store/appStore';

function makeWorkspace(overrides: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  const panes: PaneConfig[] = [
    {
      id: 'pane-dev',
      workspaceId: 'ws-prompts',
      name: 'Dev',
      role: 'dev',
      adapterId: 'claude',
      permissionScope: 'workspace-write',
      autoRestart: true,
      persistent: true,
      order: 0,
      promptMode: 'inherit',
    },
    {
      id: 'pane-review',
      workspaceId: 'ws-prompts',
      name: 'Review',
      role: 'review',
      adapterId: 'codex',
      permissionScope: 'read-only',
      autoRestart: true,
      persistent: true,
      order: 1,
      promptMode: 'inherit',
    },
    {
      id: 'pane-agy',
      workspaceId: 'ws-prompts',
      name: 'Antigravity',
      role: 'custom',
      adapterId: 'agy',
      permissionScope: 'workspace-write',
      autoRestart: true,
      persistent: true,
      order: 2,
      promptMode: 'inherit',
    },
    {
      id: 'pane-gemini',
      workspaceId: 'ws-prompts',
      name: 'Gemini',
      role: 'custom',
      adapterId: 'gemini',
      permissionScope: 'workspace-write',
      autoRestart: true,
      persistent: true,
      order: 3,
      promptMode: 'inherit',
    },
    {
      id: 'pane-shell',
      workspaceId: 'ws-prompts',
      name: 'Shell',
      role: 'custom',
      adapterId: 'shell',
      permissionScope: 'workspace-write',
      autoRestart: false,
      persistent: false,
      order: 4,
      promptMode: 'inherit',
    },
  ];
  return {
    id: 'ws-prompts',
    name: 'Prompt Workspace',
    repoPath: '/tmp/prompts-demo',
    defaultBranch: 'main',
    worktreeEnabled: true,
    worktreeLinkPaths: [],
    shortTmpDirEnabled: true,
    maxReviewRounds: 2,
    reviewMode: 'single',
    mergeAuthority: 'human',
    agentLanguage: 'zh-CN',
    projectGuidance: 'PROJECT_GUIDE',
    inheritGlobalGuidance: true,
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    advisorWatchdogEnabled: true,
    advisorWatchdogIntervalSeconds: 120,
    advisorWatchdogCooldownSeconds: 600,
    verifyCommands: [],
    panes,
    patrols: [],
    autoStartPanes: false,
    repoConfigTrusted: true,
    untrustedRepoConfigSummary: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

async function setControlValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): Promise<void> {
  const proto =
    el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  await act(async () => {
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('Prompt settings UI: global/project guidance, role modes & injection preview', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalLocale = useAppStore.getState().locale;
  const originalWorkspace = useAppStore.getState().activeWorkspace;
  const originalWorkspaces = useAppStore.getState().workspaces;
  const originalUpdateWorkspace = useAppStore.getState().updateWorkspace;
  const originalUpdatePane = useAppStore.getState().updatePane;
  const originalPushToast = useAppStore.getState().pushToast;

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
      workspaces: originalWorkspaces,
      updateWorkspace: originalUpdateWorkspace,
      updatePane: originalUpdatePane,
      pushToast: originalPushToast,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('loads and saves global guidance, workspace opt-out, role modes, and previews exact injected sources and adapter limits', async () => {
    const workspace = makeWorkspace();
    const updateWorkspace = vi.fn().mockResolvedValue(undefined);
    const updatePane = vi.fn().mockResolvedValue(undefined);
    const pushToast = vi.fn();
    vi.spyOn(apiClient, 'getCollaborationPreferences').mockResolvedValue({
      preferences: { collaborationGuidance: 'GLOBAL_GUIDE', updatedAt: '2026-12-01T00:00:00.000Z' },
    });
    const updateGlobal = vi
      .spyOn(apiClient, 'updateCollaborationPreferences')
      .mockImplementation(async (payload) => ({
        preferences: {
          collaborationGuidance: payload.collaborationGuidance.trim(),
          updatedAt: '2026-12-01T00:00:01.000Z',
        },
      }));
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: workspace,
      workspaces: [workspace],
      updateWorkspace,
      updatePane,
      pushToast,
    });

    await act(async () => {
      root.render(createElement(PromptsSection));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(get<HTMLTextAreaElement>('prompts-global-input').value).toBe('GLOBAL_GUIDE');
    expect(get<HTMLTextAreaElement>('prompts-project-input').value).toBe('PROJECT_GUIDE');
    expect(query<HTMLInputElement>('prompts-inherit-global')?.checked).toBe(true);

    const expectedInitial = [
      '## Global Collaboration Guidance\nGLOBAL_GUIDE',
      '## Project Shared Guidance\nPROJECT_GUIDE',
      `## Role Guidance\n${BUILTIN_ROLE_DEFAULT_PROMPTS.dev}`,
      buildAgentLanguageDirective('zh-CN'),
    ].join('\n\n');
    const devPreview = () =>
      get('prompts-preview-final-pane-dev').textContent ?? '';
    expect(devPreview()).toContain('GLOBAL_GUIDE');
    expect(devPreview()).toContain('PROJECT_GUIDE');
    expect(devPreview()).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.dev);
    expect(devPreview()).toContain(buildAgentLanguageDirective('zh-CN'));
    expect(devPreview()).toBe(expectedInitial);

    // Sources are clearly distinguished and excluded duplicates are not injected.
    expect(query('prompts-segment-pane-dev-global_guidance')).toBeTruthy();
    expect(query('prompts-segment-pane-dev-project_guidance')).toBeTruthy();
    expect(query('prompts-segment-pane-dev-role_builtin')).toBeTruthy();
    expect(query('prompts-segment-pane-dev-language')).toBeTruthy();

    // Adapter limitations are surfaced per pane.
    expect(get('prompts-adapter-support-pane-dev').textContent).toContain('Injected');
    expect(get('prompts-adapter-support-pane-agy').textContent).toContain('Limited support');
    expect(get('prompts-adapter-detail-pane-agy').textContent).toContain('--add-dir');
    expect(get('prompts-adapter-support-pane-gemini').textContent).toContain('Not supported');
    expect(get('prompts-adapter-support-pane-shell').textContent).toContain('Not supported');
    expect(get('prompts-preview-final-pane-shell').textContent).toContain(
      'does not support system prompt injection',
    );

    // Live global edit updates preview; saving calls global endpoint and clears dirty state.
    await setControlValue(get<HTMLTextAreaElement>('prompts-global-input'), 'GLOBAL_NEW');
    expect(devPreview()).toContain('GLOBAL_NEW');
    expect(devPreview()).not.toContain('GLOBAL_GUIDE\n');
    expect(get<HTMLButtonElement>('prompts-save-global').disabled).toBe(false);
    await act(async () => {
      get<HTMLButtonElement>('prompts-save-global').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateGlobal).toHaveBeenCalledWith({ collaborationGuidance: 'GLOBAL_NEW' });
    expect(pushToast).toHaveBeenCalled();
    expect(get<HTMLButtonElement>('prompts-save-global').disabled).toBe(true);

    // Workspace opt-out excludes global guidance; project shared guidance stays local.
    await setControlValue(get<HTMLTextAreaElement>('prompts-project-input'), 'PROJECT_NEW');
    const inherit = get<HTMLInputElement>('prompts-inherit-global');
    await act(async () => {
      inherit.click();
    });
    expect(inherit.checked).toBe(false);
    expect(devPreview()).not.toContain('GLOBAL_NEW');
    expect(devPreview()).toContain('PROJECT_NEW');
    expect(query('prompts-segment-pane-dev-global_guidance')?.textContent).toContain(
      'Excluded',
    );
    await act(async () => {
      get<HTMLButtonElement>('prompts-save-workspace').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateWorkspace).toHaveBeenCalledWith({
      projectGuidance: 'PROJECT_NEW',
      inheritGlobalGuidance: false,
    });

    // Append mode keeps built-in + supplement.
    await setControlValue(get<HTMLSelectElement>('prompts-mode-pane-dev'), 'append');
    await setControlValue(get<HTMLTextAreaElement>('prompts-custom-pane-dev'), 'ROLE_SUPPLEMENT');
    expect(devPreview()).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.dev);
    expect(devPreview()).toContain('ROLE_SUPPLEMENT');
    expect(devPreview()).toContain('## Role Guidance (Built-in + Supplement)');
    await act(async () => {
      get<HTMLButtonElement>('prompts-save-pane-pane-dev').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updatePane).toHaveBeenCalledWith('pane-dev', {
      promptMode: 'append',
      systemPrompt: 'ROLE_SUPPLEMENT',
    });

    // Replace mode removes the built-in role prompt and injects only custom content.
    await setControlValue(get<HTMLSelectElement>('prompts-mode-pane-dev'), 'replace');
    await setControlValue(get<HTMLTextAreaElement>('prompts-custom-pane-dev'), 'ROLE_REPLACE');
    expect(devPreview()).toContain('ROLE_REPLACE');
    expect(devPreview()).not.toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.dev);
    await act(async () => {
      get<HTMLButtonElement>('prompts-save-pane-pane-dev').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updatePane).toHaveBeenCalledWith('pane-dev', {
      promptMode: 'replace',
      systemPrompt: 'ROLE_REPLACE',
    });

    // Empty append/replace content is blocked before saving.
    await setControlValue(get<HTMLTextAreaElement>('prompts-custom-pane-dev'), '   ');
    await setControlValue(get<HTMLSelectElement>('prompts-mode-pane-dev'), 'append');
    await act(async () => {
      get<HTMLButtonElement>('prompts-save-pane-pane-dev').click();
      await Promise.resolve();
    });
    expect(query('prompts-error-pane-dev')?.textContent).toContain('Enter role guidance');
  });

  it('renders the Prompts tab inside SettingsView and supports zh-CN labels', async () => {
    const workspace = makeWorkspace();
    useAppStore.setState({ locale: 'zh-CN', activeWorkspace: workspace, workspaces: [workspace] });
    vi.spyOn(apiClient, 'getCollaborationPreferences').mockResolvedValue({
      preferences: { collaborationGuidance: '全局协作' },
    });

    await act(async () => {
      root.render(createElement(SettingsView, { activeTabOverride: 'prompts' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(query('prompts-section')).toBeTruthy();
    expect(host.textContent).toContain('提示词与共同指引');
    expect(host.textContent).toContain('全局协作偏好');
    expect(get<HTMLTextAreaElement>('prompts-global-input').value).toBe('全局协作');
  });
});
