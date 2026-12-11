// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_ROLE_DEFAULT_PROMPTS,
  type PaneConfig,
  type WorkspaceConfig,
} from '@24hours/shared';
import { GuardrailsSection } from '../src/components/settings/GuardrailsSection';
import { SquadSection } from '../src/components/settings/SquadSection';
import { useAppStore } from '../src/store/appStore';

function makeWorkspace(overrides: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  return {
    id: 'ws-lang-ui',
    name: 'Language UI Demo',
    repoPath: '/tmp/lang-ui-demo',
    defaultBranch: 'main',
    worktreeEnabled: true,
    worktreeLinkPaths: [],
    shortTmpDirEnabled: true,
    maxReviewRounds: 2,
    reviewMode: 'advisor_synthesizes',
    mergeAuthority: 'human',
    agentLanguage: 'auto',
    draftWaitMs: 15_000,
    stallTimeoutMs: 600_000,
    advisorWatchdogEnabled: true,
    advisorWatchdogIntervalSeconds: 120,
    advisorWatchdogCooldownSeconds: 600,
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

/** Select 的弹层挂在 body 上：打开下拉，按 data-value 取选项 */
function listOptions(trigger: HTMLElement): HTMLElement[] {
  const listbox = document.querySelector(`[data-testid="${trigger.dataset.testid}-listbox"]`);
  if (!listbox) throw new Error('listbox is not open');
  return Array.from(listbox.querySelectorAll<HTMLElement>('[role="option"]'));
}

async function readOptions(trigger: HTMLElement): Promise<[string | undefined, string | null][]> {
  await act(async () => trigger.click());
  const options = listOptions(trigger).map((option): [string | undefined, string | null] => [option.dataset.value, option.textContent]);
  await act(async () => trigger.click());
  return options;
}

async function chooseOption(trigger: HTMLElement, value: string): Promise<void> {
  await act(async () => trigger.click());
  const option = listOptions(trigger).find((item) => item.dataset.value === value);
  if (!option) throw new Error(`Missing option ${value}`);
  await act(async () => option.click());
}

describe('Task #67 UI: Guardrails agentLanguage selector & Squad inherited prompt indicator', () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalLocale = useAppStore.getState().locale;
  const originalWorkspace = useAppStore.getState().activeWorkspace;
  const originalUpdateWorkspace = useAppStore.getState().updateWorkspace;
  const originalPanes = useAppStore.getState().panes;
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
      updateWorkspace: originalUpdateWorkspace,
      panes: originalPanes,
      adapters: originalAdapters,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders guardrails-agent-language in EN and zh-CN, tracks dirty state, and saves selected agentLanguage', async () => {
    const updateWorkspaceMock = vi.fn().mockResolvedValue(undefined);
    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace({ agentLanguage: 'auto' }),
      updateWorkspace: updateWorkspaceMock,
    });

    await act(async () => root.render(createElement(GuardrailsSection)));

    const select = get<HTMLButtonElement>('guardrails-agent-language');
    expect(select.getAttribute('role')).toBe('combobox');
    expect(select.dataset.value).toBe('auto');
    const options = await readOptions(select);
    expect(options.map(([value]) => value)).toEqual(['auto', 'zh-CN', 'en']);
    expect(options[0][1]).toContain('Follow task language');
    expect(query('guardrails-dirty-bar')).toBeNull();

    await chooseOption(select, 'zh-CN');
    expect(select.dataset.value).toBe('zh-CN');
    expect(get('guardrails-dirty-bar')).toBeTruthy();

    await act(async () => {
      get<HTMLButtonElement>('save-guardrails-button').click();
    });
    expect(updateWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(updateWorkspaceMock.mock.calls[0][0]).toMatchObject({ agentLanguage: 'zh-CN' });

    // Verify zh-CN localized label renders cleanly
    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(host.textContent).toContain('Agent 输出语言');
    expect((await readOptions(get('guardrails-agent-language')))[0][1]).toContain('跟随任务语言');
  });

  it('shows muted inherited default role prompt indicator for empty non-shell panes and custom prompt when set', async () => {
    const panes: PaneConfig[] = [
      {
        id: 'pane-dev',
        workspaceId: 'ws-lang-ui',
        name: 'Dev',
        role: 'dev',
        adapterId: 'omp',
        permissionScope: 'workspace-write',
        autoRestart: true,
        persistent: true,
        order: 0,
      },
      {
        id: 'pane-rev-a',
        workspaceId: 'ws-lang-ui',
        name: 'Review A',
        role: 'review',
        adapterId: 'omp',
        permissionScope: 'read-only',
        autoRestart: true,
        persistent: true,
        order: 1,
        systemPrompt: '   \n\t  ',
      },
      {
        id: 'pane-rev-b',
        workspaceId: 'ws-lang-ui',
        name: 'Review B',
        role: 'review',
        adapterId: 'agy',
        permissionScope: 'read-only',
        autoRestart: true,
        persistent: true,
        order: 2,
        systemPrompt: 'Custom security audit focus.',
      },
      {
        id: 'pane-shell',
        workspaceId: 'ws-lang-ui',
        name: 'Shell',
        role: 'dev',
        adapterId: 'shell',
        permissionScope: 'workspace-write',
        autoRestart: false,
        persistent: false,
        order: 3,
      },
      {
        id: 'pane-custom',
        workspaceId: 'ws-lang-ui',
        name: 'Ops Helper',
        role: 'custom',
        adapterId: 'claude',
        permissionScope: 'workspace-write',
        autoRestart: false,
        persistent: false,
        order: 4,
      },
    ];

    useAppStore.setState({
      locale: 'en',
      activeWorkspace: makeWorkspace({ panes }),
      panes: [],
      adapters: [],
    });

    await act(async () => root.render(createElement(SquadSection)));

    // Empty non-shell Dev & Review A show inherited indicator with dynamic prompt preview in title
    const devHint = get('squad-pane-inherited-prompt-pane-dev');
    expect(devHint.textContent).toBe('Inheriting built-in default role prompt');
    expect(devHint.getAttribute('title')).toBe(BUILTIN_ROLE_DEFAULT_PROMPTS.dev_dual);

    const revAHint = get('squad-pane-inherited-prompt-pane-rev-a');
    expect(revAHint.textContent).toBe('Inheriting built-in default role prompt');
    expect(revAHint.getAttribute('title')).toBe(BUILTIN_ROLE_DEFAULT_PROMPTS.review_a);

    // Custom prompt displays custom text instead of inherited indicator
    expect(query('squad-pane-inherited-prompt-pane-rev-b')).toBeNull();
    expect(get('squad-pane-pane-rev-b').textContent).toContain('Custom security audit focus.');

    // Shell pane and custom role pane do not display inherited indicator
    expect(query('squad-pane-inherited-prompt-pane-shell')).toBeNull();
    expect(query('squad-pane-inherited-prompt-pane-custom')).toBeNull();

    // Opening pane editor -> Advanced shows blank-inherits / text-overrides placeholder & helper copy
    await act(async () => {
      get<HTMLButtonElement>('edit-pane-pane-dev').click();
    });
    const advancedBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Advanced'),
    );
    expect(advancedBtn).toBeTruthy();
    await act(async () => {
      advancedBtn!.click();
    });
    const promptTextarea = get<HTMLTextAreaElement>('pane-form-prompt');
    expect(promptTextarea.placeholder).toContain('Leave blank to dynamically inherit');
    expect(get('pane-form-prompt-hint').textContent).toContain('overrides the built-in prompt');

    // Switch to zh-CN and verify localized inherited indicator & helper copy
    await act(async () => {
      useAppStore.setState({ locale: 'zh-CN' });
    });
    expect(get('squad-pane-inherited-prompt-pane-dev').textContent).toBe('继承内置默认角色提示词');
    expect(get('pane-form-prompt-hint').textContent).toContain('动态继承');
  });
});
