// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_ROLE_DEFAULT_PROMPTS,
  buildAgentLanguageDirective,
  getAdapterPreset,
  type DaemonHealth,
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

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHealth(platform: string): DaemonHealth {
  return {
    ok: true,
    version: '0.1.0',
    pid: 123,
    uptimeSeconds: 1,
    platform,
    nodeVersion: 'v22.0.0',
    sqliteDriver: 'node:sqlite',
    ptyReady: true,
    workspaceCount: 0,
    activePaneCount: 0,
    startedAt: '2026-12-01T00:00:00.000Z',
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
  const originalDaemonUrl = useAppStore.getState().daemonUrl;
  const originalAuthToken = useAppStore.getState().authToken;
  const originalActiveMachineId = useAppStore.getState().activeMachineId;
  const originalHealth = useAppStore.getState().health;
  const originalAdapters = useAppStore.getState().adapters;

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
      daemonUrl: originalDaemonUrl,
      authToken: originalAuthToken,
      activeMachineId: originalActiveMachineId,
      health: originalHealth,
      adapters: originalAdapters,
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

  it('binds global preferences to the active connection and ignores stale loads and drafts when switching empty-workspace machines', async () => {
    const getA = deferred<{ preferences: { collaborationGuidance: string } }>();
    const getB = deferred<{ preferences: { collaborationGuidance: string } }>();
    const getA2 = deferred<{ preferences: { collaborationGuidance: string } }>();
    const getMock = vi
      .spyOn(apiClient, 'getCollaborationPreferences')
      .mockReturnValueOnce(getA.promise)
      .mockReturnValueOnce(getB.promise)
      .mockReturnValueOnce(getA2.promise);
    const updateGlobal = vi.spyOn(apiClient, 'updateCollaborationPreferences');
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: null,
      workspaces: [],
      daemonUrl: 'http://machine-a.local:24042',
      authToken: 'token-a',
      activeMachineId: 'local',
      health: null,
      adapters: [],
    });

    await act(async () => {
      root.render(createElement(PromptsSection));
      await Promise.resolve();
    });

    // Machine A baseline is still pending: input and save are locked.
    expect(get<HTMLTextAreaElement>('prompts-global-input').disabled).toBe(true);
    expect(get<HTMLButtonElement>('prompts-save-global').disabled).toBe(true);

    // Switch to machine B before A resolves; B is also an empty-workspace machine.
    await act(async () => {
      useAppStore.setState({
        daemonUrl: 'http://machine-b.local:24042',
        authToken: 'token-b',
        activeMachineId: 'machine-b',
        activeWorkspace: null,
        workspaces: [],
      });
      await Promise.resolve();
    });
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(get<HTMLTextAreaElement>('prompts-global-input').value).toBe('');
    expect(get<HTMLTextAreaElement>('prompts-global-input').disabled).toBe(true);

    // Late A response must not leak into B.
    await act(async () => {
      getA.resolve({ preferences: { collaborationGuidance: 'MACHINE_A_ONLY' } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(get<HTMLTextAreaElement>('prompts-global-input').value).toBe('');
    expect(get<HTMLTextAreaElement>('prompts-global-input').disabled).toBe(true);

    await act(async () => {
      getB.resolve({ preferences: { collaborationGuidance: 'MACHINE_B_BASELINE' } });
      await Promise.resolve();
      await Promise.resolve();
    });
    const input = get<HTMLTextAreaElement>('prompts-global-input');
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('MACHINE_B_BASELINE');

    // Edit a draft on B, then switch back to A; B draft must not follow the connection.
    await setControlValue(input, 'MACHINE_B_DRAFT');
    await act(async () => {
      useAppStore.setState({
        daemonUrl: 'http://machine-a.local:24042',
        authToken: 'token-a2',
        activeMachineId: 'local',
      });
      await Promise.resolve();
    });
    expect(getMock).toHaveBeenCalledTimes(3);
    expect(get<HTMLTextAreaElement>('prompts-global-input').disabled).toBe(true);
    expect(get<HTMLTextAreaElement>('prompts-global-input').value).toBe('');

    await act(async () => {
      getA2.resolve({ preferences: { collaborationGuidance: 'MACHINE_A_BASELINE_2' } });
      await Promise.resolve();
      await Promise.resolve();
    });
    // A's old response/draft never re-appears; B's unsaved draft cannot be saved to A.
    expect(get<HTMLTextAreaElement>('prompts-global-input').value).toBe(
      'MACHINE_A_BASELINE_2',
    );
    expect(get<HTMLButtonElement>('prompts-save-global').disabled).toBe(true);
    expect(updateGlobal).not.toHaveBeenCalled();
  });

  it('blocks blind writes after a load failure and retries loading separately from saving', async () => {
    const getMock = vi
      .spyOn(apiClient, 'getCollaborationPreferences')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        preferences: { collaborationGuidance: 'RECOVERED_BASELINE' },
      });
    const updateGlobal = vi.spyOn(apiClient, 'updateCollaborationPreferences');
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: null,
      workspaces: [],
      daemonUrl: 'http://machine-a.local:24042',
      authToken: '',
      activeMachineId: 'local',
      health: null,
      adapters: [],
    });

    await act(async () => {
      root.render(createElement(PromptsSection));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(query('prompts-global-load-error')).toBeTruthy();
    expect(query('prompts-global-save-error')).toBeNull();
    expect(query('prompts-global-retry-save')).toBeNull();
    expect(get<HTMLTextAreaElement>('prompts-global-input').disabled).toBe(true);
    expect(get<HTMLButtonElement>('prompts-save-global').disabled).toBe(true);

    await act(async () => {
      get<HTMLButtonElement>('prompts-save-global').click();
      await Promise.resolve();
    });
    expect(updateGlobal).not.toHaveBeenCalled();

    await act(async () => {
      get<HTMLButtonElement>('prompts-global-retry').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(updateGlobal).not.toHaveBeenCalled();
    expect(query('prompts-global-load-error')).toBeNull();
    expect(get<HTMLTextAreaElement>('prompts-global-input').disabled).toBe(false);
    expect(get<HTMLTextAreaElement>('prompts-global-input').value).toBe(
      'RECOVERED_BASELINE',
    );
  });

  it('preserves the draft on save failure and retries saving without reloading the baseline', async () => {
    const getMock = vi.spyOn(apiClient, 'getCollaborationPreferences').mockResolvedValue({
      preferences: { collaborationGuidance: 'BASE_GLOBAL' },
    });
    const updateGlobal = vi
      .spyOn(apiClient, 'updateCollaborationPreferences')
      .mockRejectedValueOnce(new Error('write failed'))
      .mockImplementation(async (payload) => ({
        preferences: { collaborationGuidance: payload.collaborationGuidance.trim() },
      }));
    const pushToast = vi.fn();
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: null,
      workspaces: [],
      daemonUrl: 'http://machine-a.local:24042',
      authToken: '',
      activeMachineId: 'local',
      health: null,
      adapters: [],
      pushToast,
    });

    await act(async () => {
      root.render(createElement(PromptsSection));
      await Promise.resolve();
      await Promise.resolve();
    });

    const input = get<HTMLTextAreaElement>('prompts-global-input');
    expect(input.value).toBe('BASE_GLOBAL');
    await setControlValue(input, 'DRAFT_TO_RETRY');
    await act(async () => {
      get<HTMLButtonElement>('prompts-save-global').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateGlobal).toHaveBeenCalledTimes(1);
    expect(query('prompts-global-save-error')).toBeTruthy();
    expect(query('prompts-global-load-error')).toBeNull();
    expect(query('prompts-global-retry')).toBeNull();
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('DRAFT_TO_RETRY');
    expect(get<HTMLButtonElement>('prompts-save-global').disabled).toBe(false);
    expect(getMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      get<HTMLButtonElement>('prompts-global-retry-save').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateGlobal).toHaveBeenCalledTimes(2);
    expect(updateGlobal).toHaveBeenLastCalledWith({ collaborationGuidance: 'DRAFT_TO_RETRY' });
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(query('prompts-global-save-error')).toBeNull();
    expect(input.value).toBe('DRAFT_TO_RETRY');
    expect(pushToast).toHaveBeenCalled();
  });

  it('evaluates Win32 bare advanced commands from resolved executable type, explicit .cmd, native .exe, and unknown commands', async () => {
    const longGlobal = 'G'.repeat(4000);
    const longProject = 'P'.repeat(4000);
    const baseWorkspace = makeWorkspace({ projectGuidance: longProject });
    const codexPreset = getAdapterPreset('codex')!;
    const detectedCodex = {
      ...codexPreset,
      detected: true,
      binaryPath: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd',
      capabilities: { hooks: false, osc: false, resume: false, readOnly: false },
    };
    const panes: PaneConfig[] = baseWorkspace.panes.map((pane) => {
      if (pane.id === 'pane-dev') {
        return { ...pane, adapterId: 'codex', command: 'codex' };
      }
      if (pane.id === 'pane-review') {
        return { ...pane, adapterId: 'codex', command: 'C:\\tools\\codex.cmd' };
      }
      return pane;
    });
    panes.push(
      {
        ...baseWorkspace.panes[3]!,
        id: 'pane-native',
        name: 'Native CLI',
        adapterId: 'claude',
        command: 'C:\\tools\\claude.exe',
        order: 5,
      },
      {
        ...baseWorkspace.panes[3]!,
        id: 'pane-unknown',
        name: 'Unknown CLI',
        adapterId: 'claude',
        command: 'mystery-cli',
        order: 6,
      },
      {
        ...baseWorkspace.panes[3]!,
        id: 'pane-lookup',
        name: 'Daemon Lookup CLI',
        adapterId: 'claude',
        command: 'lookup-tool',
        order: 7,
      },
    );
    const workspace = makeWorkspace({ projectGuidance: longProject, panes });
    const resolveSpy = vi
      .spyOn(apiClient, 'resolveCommands')
      .mockImplementation(async ({ commands }) => ({
        results: commands.map((command) => ({
          command,
          resolvedPath:
            command === 'codex'
              ? 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd'
              : command === 'lookup-tool'
                ? 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\lookup-tool.cmd'
                : null,
        })),
      }));
    vi.spyOn(apiClient, 'getCollaborationPreferences').mockResolvedValue({
      preferences: { collaborationGuidance: longGlobal },
    });
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: workspace,
      workspaces: [workspace],
      daemonUrl: 'http://machine-a.local:24042',
      authToken: '',
      activeMachineId: 'local',
      health: makeHealth('win32'),
      adapters: [detectedCodex],
    });

    await act(async () => {
      root.render(createElement(PromptsSection));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Bare commands resolve through daemon PATH lookup; explicit paths bypass resolution.
    expect(resolveSpy).toHaveBeenCalledWith({
      commands: ['codex', 'lookup-tool', 'mystery-cli'],
    });
    for (const id of ['pane-dev', 'pane-review', 'pane-lookup']) {
      const warning = query(`prompts-carrier-warning-${id}`);
      expect(warning).toBeTruthy();
      expect(warning?.textContent).toContain('8191');
    }
    // Native .exe uses CreateProcessW (32767), and unresolved unknown command is not guessed.
    expect(query('prompts-carrier-warning-pane-native')).toBeNull();
    expect(query('prompts-carrier-warning-pane-unknown')).toBeNull();
    expect(get('prompts-preview-final-pane-native').textContent).toContain(longGlobal);
  });

  it('warns in configuration preview when composed guidance exceeds the Win32 cmd carrier limit without truncating text', async () => {
    const longGlobal = 'G'.repeat(4000);
    const longProject = 'P'.repeat(4000);
    const baseWorkspace = makeWorkspace({ projectGuidance: longProject });
    const workspace = makeWorkspace({
      projectGuidance: longProject,
      panes: baseWorkspace.panes.map((pane) =>
        pane.id === 'pane-dev'
          ? { ...pane, command: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.cmd' }
          : pane.id === 'pane-review'
            ? { ...pane, command: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd' }
            : pane,
      ),
    });
    vi.spyOn(apiClient, 'getCollaborationPreferences').mockResolvedValue({
      preferences: { collaborationGuidance: longGlobal },
    });
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: workspace,
      workspaces: [workspace],
      daemonUrl: 'http://machine-a.local:24042',
      authToken: '',
      activeMachineId: 'local',
      health: makeHealth('win32'),
      adapters: [],
    });

    await act(async () => {
      root.render(createElement(PromptsSection));
      await Promise.resolve();
      await Promise.resolve();
    });

    for (const id of ['pane-dev', 'pane-review']) {
      const warning = query(`prompts-carrier-warning-${id}`);
      expect(warning).toBeTruthy();
      expect(warning?.textContent).toContain('8191');
      expect(warning?.textContent).toContain('characters');
    }
    // Full prompt is preserved in preview (no silent truncation).
    const finalText = get('prompts-preview-final-pane-dev').textContent ?? '';
    expect(finalText).toContain(longGlobal);
    expect(finalText).toContain(longProject);
    expect(finalText.length).toBeGreaterThan(8191);
    expect(query('prompts-carrier-warning-pane-shell')).toBeNull();

    // Same content is below Linux's per-argument byte limit, so no carrier warning.
    await act(async () => {
      useAppStore.setState({ health: makeHealth('linux') });
      await Promise.resolve();
    });
    expect(query('prompts-carrier-warning-pane-dev')).toBeNull();
    expect(query('prompts-carrier-warning-pane-review')).toBeNull();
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
