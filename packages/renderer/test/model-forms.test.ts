// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CLI_ADAPTERS,
  DEFAULT_SQUAD_TEMPLATE,
  SQUAD_DUAL_REVIEW_TEMPLATE,
  type WorkspaceConfig,
} from '@24hours/shared';
import { ApiClientError } from '../src/api/client';
import { NewWorkspaceModal } from '../src/components/layout/NewWorkspaceModal';
import { OnboardingEmptyState } from '../src/components/layout/OnboardingEmptyState';
import { SquadSection } from '../src/components/settings/SquadSection';
import { useAppStore, type AppState } from '../src/store/appStore';
import { normalizeAdapters } from '../src/utils/format';

const workspace: WorkspaceConfig = {
  id: 'workspace-1',
  name: 'Model forms',
  repoPath: '/repos/model-forms',
  defaultBranch: 'main',
  worktreeEnabled: true,
  maxReviewRounds: 2,
  draftWaitMs: 15_000,
  stallTimeoutMs: 600_000,
  verifyCommands: [],
  panes: [
    {
      ...DEFAULT_SQUAD_TEMPLATE.panes[0],
      id: 'dev',
      workspaceId: 'workspace-1',
      model: 'private/legacy',
    },
    {
      ...DEFAULT_SQUAD_TEMPLATE.panes[1],
      id: 'terminal',
      workspaceId: 'workspace-1',
      adapterId: 'shell',
      model: 'retired-model',
    },
  ],
  patrols: [],
  autoStartPanes: true,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const createPane = vi.fn<AppState['createPane']>().mockResolvedValue(undefined);
const updatePane = vi.fn<AppState['updatePane']>().mockResolvedValue(undefined);
const createWorkspace = vi.fn<AppState['createWorkspace']>().mockResolvedValue(workspace);
const adapterIds = ['claude', 'codex', 'gemini', 'omp', 'agy', 'pi', 'shell'] as const;
const adapters = normalizeAdapters({
  adapters: adapterIds.map((id) => ({ ...DEFAULT_CLI_ADAPTERS[id], detected: true })),
});
const catalogModel = { id: 'codex-preview', label: 'Codex Preview', source: 'cli' as const };

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState({
    locale: 'en',
    activeWorkspace: workspace,
    adapters,
    adapterModels: new Map([['codex', {
      loading: false,
      result: {
        adapterId: 'codex',
        models: [catalogModel],
        source: 'cli',
        checkedAt: new Date().toISOString(),
      },
    }]]),
    fetchAdapterModels: vi.fn<AppState['fetchAdapterModels']>().mockResolvedValue(undefined),
    createPane,
    updatePane,
    createWorkspace,
    inspectRepo: vi.fn<AppState['inspectRepo']>().mockResolvedValue({
      valid: true, exists: true, isGitRepo: true, hasRepoConfig: false, repoConfigHasExecFields: false,
    }),
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function mount(element: ReactElement) {
  await act(async () => root.render(element));
}

function field<T extends HTMLElement = HTMLElement>(testId: string): T {
  const element = host.querySelector<T>(`[data-testid="${testId}"]`);
  if (!element) throw new Error(`Missing ${testId}`);
  return element;
}

function namedAction(label: string) {
  const buttons = host.querySelectorAll<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(buttons).toHaveLength(1);
  expect(buttons[0].title).toBe(label);
  return buttons[0];
}

async function click(testId: string) {
  const control = field(testId);
  await act(async () => control.focus());
  await act(async () => control.click());
}

async function type(testId: string, value: string) {
  const input = field<HTMLInputElement>(testId);
  await act(async () => {
    input.focus();
    // A native edit must bypass React's programmatic value tracker to emit onChange.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function selectAdapter(testId: string, adapterId: string) {
  const trigger = field<HTMLButtonElement>(testId);
  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  const option = document.querySelector<HTMLElement>(`[data-testid="${testId}-option-${adapterId}"]`);
  if (!option) throw new Error(`Missing ${adapterId} option for ${testId}`);
  await act(async () => option.click());
}

async function key(target: Element, key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', {
      key, bubbles: true, cancelable: true, ...init,
    }));
  });
}

async function commitTypedModel(testId: string, value: string) {
  await type(testId, value);
  await key(field<HTMLInputElement>(testId), 'Enter');
}

async function chooseCatalogModel(input: HTMLInputElement) {
  await act(async () => input.focus());
  await key(input, 'ArrowDown');
  const option = document.getElementById(input.getAttribute('aria-activedescendant') ?? '');
  expect(option?.textContent).toContain(catalogModel.label);
  await key(input, 'Enter');
}

async function expandCustomize() {
  await click('workspace-customize-toggle');
}

async function nameWorkspace() {
  await type('workspace-repo-input', workspace.repoPath);
  await expandCustomize();
  await type('workspace-name-input', workspace.name);
}

describe('squad pane model overrides', () => {
  it('resets a custom value on an actual adapter change and submits the selected model ID', async () => {
    await mount(createElement(SquadSection));
    await click('add-pane-button');
    await type('pane-form-name', 'Builder');
    const model = field<HTMLInputElement>('pane-form-model');
    expect(model.getAttribute('role')).toBe('combobox');
    expect(model.labels?.[0]?.textContent).toBe('Model Override');
    await commitTypedModel('pane-form-model', 'internal/claude');
    namedAction('Clear model for Builder');
    namedAction('Refresh models for Builder');
    await selectAdapter('pane-form-adapter', 'claude');
    expect(model.value).toBe('internal/claude');
    await selectAdapter('pane-form-adapter', 'codex');
    const codexModel = field<HTMLInputElement>('pane-form-model');
    expect(codexModel.value).toBe('');
    await chooseCatalogModel(codexModel);
    expect(codexModel.value).toBe(catalogModel.id);
    expect(createPane).not.toHaveBeenCalled();
    await click('pane-form-submit');
    expect(createPane).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Builder', adapterId: 'codex', model: catalogModel.id,
    }));
  });

  it.each([
    ['private/custom-preview', 'private/custom-preview'],
    ['', null],
  ] as const)('edits an existing unlisted model and saves %j as %j', async (value, saved) => {
    await mount(createElement(SquadSection));
    await click('edit-pane-dev');
    expect(field<HTMLInputElement>('pane-form-model').value).toBe('private/legacy');
    await commitTypedModel('pane-form-model', value);
    await click('pane-form-submit');
    expect(updatePane).toHaveBeenCalledWith('dev', expect.objectContaining({ adapterId: 'claude', model: saved }));
  });

  it('keeps the saved model when a search is dismissed without a selection', async () => {
    await mount(createElement(SquadSection));
    await click('edit-pane-dev');
    await type('pane-form-model', 'unfinished-query');
    await click('pane-form-submit');
    expect(updatePane).toHaveBeenCalledWith('dev', expect.objectContaining({ model: 'private/legacy' }));
  });

  it.each(['codex', 'shell'])('omits the model when creating a pane using the %s default', async (adapterId) => {
    await mount(createElement(SquadSection));
    await click('add-pane-button');
    await type('pane-form-name', 'Extra');
    await commitTypedModel('pane-form-model', 'internal/claude');
    await selectAdapter('pane-form-adapter', adapterId);
    const model = field<HTMLInputElement>('pane-form-model');
    expect(model.disabled).toBe(adapterId === 'shell');
    expect(model.value).toBe('');
    await click('pane-form-submit');
    expect(createPane).toHaveBeenCalledWith(expect.objectContaining({ adapterId }));
    expect(createPane.mock.calls[0][0]).not.toHaveProperty('model');
  });

  it('clears a saved shell pane’s legacy model on update', async () => {
    await mount(createElement(SquadSection));
    await click('edit-pane-terminal');
    const model = field<HTMLInputElement>('pane-form-model');
    expect(model.disabled).toBe(true);
    expect(model.value).toBe('');
    await click('pane-form-submit');
    expect(updatePane).toHaveBeenCalledWith('terminal', expect.objectContaining({ adapterId: 'shell', model: null }));
  });
});

describe('workspace pane model overrides', () => {
  it('streamlines step-1 L0 onboarding, hides manual inspect, auto-derives workspace name, and reveals L1 customization', async () => {
    const pendingInspect = Promise.withResolvers<Awaited<ReturnType<AppState['inspectRepo']>>>();
    const inspectRepo = vi.fn<AppState['inspectRepo']>().mockReturnValueOnce(pendingInspect.promise);
    useAppStore.setState({ newWorkspaceModalOpen: true, inspectRepo });
    await mount(createElement(NewWorkspaceModal));

    // Manual inspect button is removed and template picker + secondary controls stay collapsed in L0
    expect(host.querySelector('[data-testid="workspace-inspect-repo-button"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-name-input"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-branch-input"]')).toBeNull();
    expect(host.querySelector('[data-testid="role-model-dev"]')).toBeNull();
    expect(host.querySelector('[data-testid="workspace-worktree-toggle"]')).toBeNull();
    expect(host.querySelector(`[data-testid="squad-template-${SQUAD_DUAL_REVIEW_TEMPLATE.id}"]`)).toBeNull();
    expect(field('workspace-selected-team-name').textContent).toBeTruthy();
    expect(field('workspace-change-team-toggle').getAttribute('aria-expanded')).toBe('false');

    const toggle = field('workspace-customize-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    // Default summary omits empty name, un-inspected branch, and default worktree/review settings
    expect(field('workspace-customize-summary').textContent).toBe('');

    // Expanding Change team reveals template cards and selecting one closes & returns focus
    await click('workspace-change-team-toggle');
    expect(field(`squad-template-${SQUAD_DUAL_REVIEW_TEMPLATE.id}`)).toBeTruthy();
    await click('workspace-change-team-toggle');
    expect(host.querySelector(`[data-testid="squad-template-${SQUAD_DUAL_REVIEW_TEMPLATE.id}"]`)).toBeNull();

    // Entering path + blur triggers automatic inspection indicator & auto-derives name from path segment
    await type('workspace-repo-input', '/repos/streamlined-app/');
    await act(async () => {
      field('workspace-repo-input').focus();
      field('workspace-customize-toggle').focus();
    });
    expect(inspectRepo).toHaveBeenCalledWith('/repos/streamlined-app/');
    expect(field('repo-validating-status')).toBeTruthy();

    await act(async () => {
      pendingInspect.resolve({
        valid: true,
        exists: true,
        isGitRepo: true,
        defaultBranch: 'trunk',
        hasRepoConfig: false,
        repoConfigHasExecFields: false,
      });
      await pendingInspect.promise;
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="repo-validating-status"]')).toBeNull();
    expect(field('workspace-customize-summary').textContent).toBe('streamlined-app · trunk');

    // Submit directly from L0 using derived name & auto-detected branch
    await click('create-workspace-submit');
    expect(createWorkspace).toHaveBeenCalledWith(expect.objectContaining({
      name: 'streamlined-app',
      repoPath: '/repos/streamlined-app/',
      defaultBranch: 'trunk',
      worktreeEnabled: true,
    }));

    // Editing custom name inside L1 prevents overwriting on subsequent path changes
    useAppStore.setState({ newWorkspaceModalOpen: true });
    await mount(createElement(NewWorkspaceModal));
    await expandCustomize();
    expect(field('workspace-customize-toggle').getAttribute('aria-expanded')).toBe('true');
    await type('workspace-name-input', 'Custom Name');
    await type('workspace-repo-input', '/repos/another-repo');
    expect(field<HTMLInputElement>('workspace-name-input').value).toBe('Custom Name');
  });

  it('awaits pending repo inspection on immediate Enter/Submit before 400ms debounce, saving detected release branch and keeping manual overrides', async () => {
    const delayedRelease = Promise.withResolvers<Awaited<ReturnType<AppState['inspectRepo']>>>();
    const inspectRepo = vi.fn<AppState['inspectRepo']>().mockReturnValueOnce(delayedRelease.promise);
    useAppStore.setState({ newWorkspaceModalOpen: true, inspectRepo });
    await mount(createElement(NewWorkspaceModal));

    // Type path and submit immediately before the 400ms debounce timer fires
    await type('workspace-repo-input', '/repos/release-service');
    expect(inspectRepo).not.toHaveBeenCalled();

    const submitPromise = act(async () => {
      field('workspace-repo-input').closest('form')!.requestSubmit();
      await Promise.resolve();
    });
    await submitPromise;
    expect(inspectRepo).toHaveBeenCalledExactlyOnceWith('/repos/release-service');
    expect(createWorkspace).not.toHaveBeenCalled();

    await act(async () => {
      delayedRelease.resolve({
        valid: true,
        exists: true,
        isGitRepo: true,
        defaultBranch: 'release',
        hasRepoConfig: false,
        repoConfigHasExecFields: false,
      });
      await delayedRelease.promise;
      await Promise.resolve();
    });
    expect(inspectRepo).toHaveBeenCalledTimes(1);
    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'release-service',
      repoPath: '/repos/release-service',
      defaultBranch: 'release',
    }));

    // When defaultBranch was manually edited in L1, immediate submit preserves the user override
    createWorkspace.mockClear();
    const delayedOther = Promise.withResolvers<Awaited<ReturnType<AppState['inspectRepo']>>>();
    const inspectOverride = vi.fn<AppState['inspectRepo']>().mockReturnValueOnce(delayedOther.promise);
    useAppStore.setState({ newWorkspaceModalOpen: true, inspectRepo: inspectOverride });
    await mount(createElement(NewWorkspaceModal));
    await expandCustomize();
    await type('workspace-branch-input', 'custom-main');
    await type('workspace-repo-input', '/repos/override-service');
    await act(async () => {
      field('create-workspace-submit').click();
      await Promise.resolve();
    });
    expect(inspectOverride).toHaveBeenCalledExactlyOnceWith('/repos/override-service');
    await act(async () => {
      delayedOther.resolve({
        valid: true,
        exists: true,
        isGitRepo: true,
        defaultBranch: 'release',
        hasRepoConfig: false,
        repoConfigHasExecFields: false,
      });
      await delayedOther.promise;
    });
    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'override-service',
      defaultBranch: 'custom-main',
    }));
  });

  it('cancels workspace creation and displays error if awaited immediate inspection fails validation', async () => {
    const delayedInvalid = Promise.withResolvers<Awaited<ReturnType<AppState['inspectRepo']>>>();
    const inspectRepo = vi.fn<AppState['inspectRepo']>().mockReturnValueOnce(delayedInvalid.promise);
    useAppStore.setState({ newWorkspaceModalOpen: true, inspectRepo });
    await mount(createElement(NewWorkspaceModal));
    await type('workspace-repo-input', '/repos/missing-git');
    await act(async () => {
      field('create-workspace-submit').click();
      await Promise.resolve();
    });
    await act(async () => {
      delayedInvalid.resolve({
        valid: false,
        exists: true,
        isGitRepo: false,
        hasRepoConfig: false,
        repoConfigHasExecFields: false,
      });
      await delayedInvalid.promise;
    });
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(field('workspace-form-error').textContent).toContain('Directory is not a valid Git repository.');
  });

  it('keeps creation separate from retry after a failed repository read', async () => {
    const inspectRepo = vi.fn<AppState['inspectRepo']>()
      .mockRejectedValueOnce(new Error('Temporary outage'))
      .mockResolvedValue({ valid: true, exists: true, isGitRepo: true, defaultBranch: 'stable',
        repoConfigRevision: 'missing', hasRepoConfig: false, repoConfigHasExecFields: false });
    useAppStore.setState({ newWorkspaceModalOpen: true, inspectRepo });
    await mount(createElement(NewWorkspaceModal));
    await type('workspace-repo-input', '/repos/retry');
    await click('create-workspace-submit');
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(field('repo-validation-error').textContent).toContain('Temporary outage');
    expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
    await click('repo-inspect-retry');
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(field<HTMLInputElement>('workspace-repo-input').value).toBe('/repos/retry');
    await click('create-workspace-submit');
    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'retry', defaultBranch: 'stable', repoConfigRevision: 'missing',
    }));
  });

  it('refreshes a changed preview, clears the old approval and waits for a new create action', async () => {
    const config = { valid: true, exists: true, isGitRepo: true, defaultBranch: 'stable',
      repoConfigPath: '/repo/.24hours/workspace.json', hasRepoConfig: true, repoConfigHasExecFields: true };
    const inspectRepo = vi.fn<AppState['inspectRepo']>().mockResolvedValueOnce({ ...config, repoConfigRevision: 'first' })
      .mockResolvedValue({ ...config, repoConfigRevision: 'second', repoDefaults: { maxReviewRounds: 6 } });
    createWorkspace.mockRejectedValueOnce(new ApiClientError(409, 'REPO_CONFIG_CHANGED', 'Configuration changed'));
    useAppStore.setState({ newWorkspaceModalOpen: true, inspectRepo });
    await mount(createElement(NewWorkspaceModal));
    await type('workspace-repo-input', '/repo');
    await act(() => { field('workspace-repo-input').focus(); field('workspace-customize-toggle').focus(); });
    await click('workspace-customize-toggle');
    await type('workspace-name-input', 'Keep this name');
    await click('trust-repo-config-checkbox');
    await click('create-workspace-submit');
    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ repoConfigRevision: 'first', trustRepoConfig: true }));
    expect(field('repo-preview-changed').textContent).toContain('configuration changed');
    expect(field<HTMLInputElement>('trust-repo-config-checkbox').checked).toBe(false);
    expect(field<HTMLInputElement>('workspace-name-input').value).toBe('Keep this name');
    await click('create-workspace-submit');
    expect(createWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({
      repoConfigRevision: 'second', trustRepoConfig: false, maxReviewRounds: 6, autoStartPanes: false,
    }));
  });

  it('ignores pending inspection when cancelled and never closes a newly reopened workspace modal', async () => {
    const delayedCancel = Promise.withResolvers<Awaited<ReturnType<AppState['inspectRepo']>>>();
    const inspectRepo = vi.fn<AppState['inspectRepo']>().mockReturnValueOnce(delayedCancel.promise);
    useAppStore.setState({ newWorkspaceModalOpen: true, inspectRepo });
    await mount(createElement(NewWorkspaceModal));

    await type('workspace-repo-input', '/repos/cancelled-mid-flight');
    await act(async () => {
      field('workspace-repo-input').closest('form')!.requestSubmit();
      await Promise.resolve();
    });
    expect(createWorkspace).not.toHaveBeenCalled();

    // Cancel closes the modal cleanly while inspectRepo is still pending, then reopen a fresh modal
    await click('create-workspace-cancel');
    expect(useAppStore.getState().newWorkspaceModalOpen).toBe(false);
    await act(async () => {
      useAppStore.setState({ newWorkspaceModalOpen: true });
    });
    expect(host.querySelector('[data-testid="new-workspace-modal"]')).not.toBeNull();

    // Delayed completion from cancelled submission must NOT create a workspace or dismiss the new modal
    await act(async () => {
      delayedCancel.resolve({
        valid: true,
        exists: true,
        isGitRepo: true,
        defaultBranch: 'release',
        hasRepoConfig: false,
        repoConfigHasExecFields: false,
      });
      await delayedCancel.promise;
      await Promise.resolve();
    });
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(useAppStore.getState().newWorkspaceModalOpen).toBe(true);
    expect(host.querySelector('[data-testid="new-workspace-modal"]')).not.toBeNull();
  });

  it('aborts in-flight submission when repoPath changes mid-probe and submits only the updated path', async () => {
    const delayedOld = Promise.withResolvers<Awaited<ReturnType<AppState['inspectRepo']>>>();
    const delayedNew = Promise.withResolvers<Awaited<ReturnType<AppState['inspectRepo']>>>();
    const inspectRepo = vi
      .fn<AppState['inspectRepo']>()
      .mockReturnValueOnce(delayedOld.promise)
      .mockReturnValueOnce(delayedNew.promise);
    useAppStore.setState({ newWorkspaceModalOpen: true, inspectRepo });
    await mount(createElement(NewWorkspaceModal));

    await type('workspace-repo-input', '/repos/stale-path');
    await act(async () => {
      field('workspace-repo-input').closest('form')!.requestSubmit();
      await Promise.resolve();
    });

    // Change path while old inspect is still pending and immediately submit the updated path
    await type('workspace-repo-input', '/repos/fresh-path');
    expect(field<HTMLButtonElement>('create-workspace-submit').disabled).toBe(false);
    await act(async () => {
      field('create-workspace-submit').click();
      await Promise.resolve();
    });
    expect(inspectRepo).toHaveBeenCalledTimes(2);

    // Resolve stale inspection first -> must NOT submit stale-path
    await act(async () => {
      delayedOld.resolve({
        valid: true,
        exists: true,
        isGitRepo: true,
        defaultBranch: 'legacy-main',
        hasRepoConfig: false,
        repoConfigHasExecFields: false,
      });
      await delayedOld.promise;
      await Promise.resolve();
    });
    expect(createWorkspace).not.toHaveBeenCalled();

    // Resolve fresh inspection -> submits only fresh-path with its detected branch
    await act(async () => {
      delayedNew.resolve({
        valid: true,
        exists: true,
        isGitRepo: true,
        defaultBranch: 'release',
        hasRepoConfig: false,
        repoConfigHasExecFields: false,
      });
      await delayedNew.promise;
      await Promise.resolve();
    });
    expect(createWorkspace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'fresh-path',
      repoPath: '/repos/fresh-path',
      defaultBranch: 'release',
    }));
  });

  it('submits independent model selections for duplicate review roles during onboarding', async () => {
    await mount(createElement(OnboardingEmptyState));
    await click('workspace-change-team-toggle');
    await click(`squad-template-${SQUAD_DUAL_REVIEW_TEMPLATE.id}`);
    await nameWorkspace();
    const first = field<HTMLInputElement>('role-model-review');
    const second = field<HTMLInputElement>('role-model-review-3');
    expect(first.id).not.toBe(second.id);
    expect(first.name).toBe('paneModel-2');
    expect(second.name).toBe('paneModel-3');
    expect(first.labels?.[0]?.textContent).toBe('Review A model override');
    expect(second.labels?.[0]?.textContent).toBe('Review B model override');
    await commitTypedModel('role-model-review', 'review/private-a');
    await selectAdapter('role-adapter-review', 'codex');
    expect(first.value).toBe('review/private-a');
    await commitTypedModel('role-model-review-3', 'review/old-b');
    await selectAdapter('role-adapter-review-3', 'codex');
    const codexModel = field<HTMLInputElement>('role-model-review-3');
    expect(codexModel.value).toBe('');
    await chooseCatalogModel(codexModel);
    await commitTypedModel('role-model-dev', 'dev/old');
    await selectAdapter('role-adapter-dev', 'shell');
    expect(field<HTMLInputElement>('role-model-dev').disabled).toBe(true);
    await act(async () => useAppStore.setState({ adapters: [...adapters] }));
    expect(first.value).toBe('review/private-a');
    expect(field<HTMLInputElement>('role-model-review-3').value).toBe(catalogModel.id);
    await click('create-workspace-submit');
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    const payload = createWorkspace.mock.calls[0][0];
    expect(payload.squadTemplateId).toBe(SQUAD_DUAL_REVIEW_TEMPLATE.id);
    expect(payload.panes?.map((pane) => [pane.name, pane.adapterId, pane.model])).toEqual([
      ['Dev', 'shell', undefined],
      ['Advisor', 'claude', undefined],
      ['Review A', 'codex', 'review/private-a'],
      ['Review B', 'codex', catalogModel.id],
    ]);
    expect(payload.panes?.[0]).not.toHaveProperty('model');
    expect(payload.panes?.[1]).not.toHaveProperty('model');
  });

  it.each(['en', 'zh-CN'] as const)('distinguishes the two review panes’ model actions in %s', async (locale) => {
    useAppStore.setState({ locale, newWorkspaceModalOpen: true });
    await mount(createElement(NewWorkspaceModal));
    await click('workspace-change-team-toggle');
    await click(`squad-template-${SQUAD_DUAL_REVIEW_TEMPLATE.id}`);
    await expandCustomize();
    await commitTypedModel('role-model-review', 'private/a');
    await commitTypedModel('role-model-review-3', 'private/b');

    const clear = (name: string) => locale === 'en' ? `Clear model for ${name}` : `清除 ${name} 模型`;
    const refresh = (name: string) => locale === 'en' ? `Refresh models for ${name}` : `刷新 ${name} 可用模型`;
    for (const pane of SQUAD_DUAL_REVIEW_TEMPLATE.panes) namedAction(refresh(pane.name));
    namedAction(clear('Review B'));
    await act(async () => namedAction(refresh('Review B')).click());
    expect(useAppStore.getState().fetchAdapterModels).toHaveBeenLastCalledWith('gemini', true);
    await act(async () => namedAction(clear('Review A')).click());
    expect(field<HTMLInputElement>('role-model-review').value).toBe('');
    expect(field<HTMLInputElement>('role-model-review-3').value).toBe('private/b');
  });

  it('keeps a template model only for its original model-capable adapter', async () => {
    const [dev, review, advisor] = DEFAULT_SQUAD_TEMPLATE.panes;
    useAppStore.setState({
      newWorkspaceModalOpen: true,
      adapters: adapters.map((a) => a.id === 'omp' ? { ...a, detected: false } : a),
      templates: [{ ...DEFAULT_SQUAD_TEMPLATE, panes: [
        { ...dev, adapterId: 'omp', model: 'omp/only' },
        { ...review, adapterId: 'shell', model: 'retired-model' },
        { ...advisor, adapterId: 'claude', model: 'private/template' },
      ] }],
    });
    await mount(createElement(NewWorkspaceModal));
    await nameWorkspace();
    expect(field('role-adapter-dev').dataset.value).toBe('claude');
    expect(field<HTMLInputElement>('role-model-dev').value).toBe('');
    expect(field<HTMLInputElement>('role-model-review').disabled).toBe(true);
    expect(field<HTMLInputElement>('role-model-review').value).toBe('');
    expect(field<HTMLInputElement>('role-model-advisor').value).toBe('private/template');
    await click('create-workspace-submit');
    const panes = createWorkspace.mock.calls[0][0].panes!;
    expect(panes[0]).not.toHaveProperty('model');
    expect(panes[1]).not.toHaveProperty('model');
    expect(panes[2].model).toBe('private/template');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it.each([2, 4])('uses the %i-pane repository team even without executable pane overrides', async count => {
    const panes = Array.from({ length: count }, (_, i) => ({ name: 'R' + i, role: 'review' as const, adapterId: 'shell' as const }));
    useAppStore.setState({ newWorkspaceModalOpen: true,
      inspectRepo: vi.fn<AppState['inspectRepo']>().mockResolvedValue({
        valid: true, exists: true, isGitRepo: true, hasRepoConfig: true, repoConfigHasExecFields: true,
        repoConfigPath: '/repo/.24hours/workspace.json', repoConfigRevision: 'v1',
        repoDefaults: { panes, maxReviewRounds: 4, draftWaitMs: 4321, autoStartPanes: false },
      }),
    });
    await mount(createElement(NewWorkspaceModal));
    await nameWorkspace();
    await act(async () => { field('workspace-repo-input').focus(); field('create-workspace-submit').focus(); });
    await click('trust-repo-config-checkbox');
    expect(host.textContent).toContain('R' + (count - 1));
    await click('create-workspace-submit');
    expect(createWorkspace.mock.calls[0][0]).toMatchObject({
      repoConfigRevision: 'v1', panes: undefined, squadTemplateId: undefined, maxReviewRounds: 4,
      draftWaitMs: 4321, autoStartPanes: false,
    });
  });

  it('defers to trusted repository panes when the adapter selection stays the same', async () => {
    useAppStore.setState({
      newWorkspaceModalOpen: true,
      inspectRepo: vi.fn<AppState['inspectRepo']>().mockResolvedValue({
        valid: true,
        exists: true,
        isGitRepo: true,
        hasRepoConfig: true,
        repoConfigHasExecFields: true,
        repoConfigSummary: {
          sourcePath: '.24hours/workspace.json',
          hasCustomPaneCommands: true,
          hasPatrols: false,
          hasVerifyCommands: false,
        },
      }),
    });
    await mount(createElement(NewWorkspaceModal));
    await nameWorkspace();
    await act(async () => {
      field('workspace-repo-input').focus();
      field('create-workspace-submit').focus();
    });
    await click('trust-repo-config-checkbox');
    await selectAdapter('role-adapter-dev', 'claude');
    await click('create-workspace-submit');
    const payload = createWorkspace.mock.calls[0][0];
    expect(payload.trustRepoConfig).toBe(true);
    expect(payload.panes).toBeUndefined();
    expect(payload.squadTemplateId).toBeUndefined();
  });

  it('ignores IME Escape and lets model and CLI adapter popups consume Escape before dismissing the modal', async () => {
    useAppStore.setState({ newWorkspaceModalOpen: true });
    await mount(createElement(NewWorkspaceModal));
    await expandCustomize();
    const name = field<HTMLInputElement>('workspace-name-input');
    await act(async () => name.focus());
    await key(name, 'Escape', { isComposing: true });
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    await key(name, 'Escape', { keyCode: 229 });
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    const model = field<HTMLInputElement>('role-model-review');
    await act(async () => model.focus());
    await key(model, 'ArrowDown');
    expect(model.getAttribute('aria-expanded')).toBe('true');
    await key(model, 'Escape');
    expect(model.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    const adapterPicker = field<HTMLButtonElement>('role-adapter-review');
    await act(async () => adapterPicker.focus());
    await key(adapterPicker, 'ArrowDown');
    expect(adapterPicker.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[role="dialog"] [role="listbox"] [data-cli-icon]')).not.toBeNull();
    await key(adapterPicker, 'Escape');
    expect(adapterPicker.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    await key(document.activeElement!, 'Escape');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps recommended verify commands opt-in by default in NewWorkspaceModal and submits them only when checked', async () => {
    useAppStore.setState({
      newWorkspaceModalOpen: true,
      inspectRepo: vi.fn<AppState['inspectRepo']>().mockResolvedValue({
        valid: true,
        exists: true,
        isGitRepo: true,
        hasRepoConfig: false,
        repoConfigHasExecFields: false,
        recommendedVerifyCommands: ['pnpm typecheck', 'pnpm test'],
      }),
    });
    await mount(createElement(NewWorkspaceModal));
    await nameWorkspace();
    await act(async () => {
      field('workspace-repo-input').focus();
      field('workspace-name-input').focus();
      await Promise.resolve();
    });

    const checkbox = field<HTMLInputElement>('adopt-recommended-verify-checkbox');
    expect(checkbox.checked).toBe(false);
    expect(field('repo-recommended-verify-panel').textContent).toContain('pnpm typecheck');

    // Submitting without opt-in must NOT attach verifyCommands
    await click('create-workspace-submit');
    expect(createWorkspace.mock.calls[0][0].verifyCommands).toBeUndefined();

    // Reopen, opt in explicitly -> normalized verifyCommands submitted
    await act(async () => useAppStore.setState({ newWorkspaceModalOpen: true }));
    await nameWorkspace();
    await act(async () => {
      field('workspace-repo-input').focus();
      field('workspace-name-input').focus();
      await Promise.resolve();
    });
    await click('adopt-recommended-verify-checkbox');
    expect(field<HTMLInputElement>('adopt-recommended-verify-checkbox').checked).toBe(true);
    await click('create-workspace-submit');
    expect(createWorkspace.mock.calls[1][0].verifyCommands).toEqual([
      expect.objectContaining({ name: 'typecheck', command: 'pnpm typecheck', timeoutMs: 120_000, cwdScope: 'workspace' }),
      expect.objectContaining({ name: 'test', command: 'pnpm test', timeoutMs: 120_000, cwdScope: 'workspace' }),
    ]);
  });

  it('controls pane autoApprove in SquadSection with read-only & unsupported-adapter guardrails and surfaces active badge', async () => {
    const wsWithAutoApprove: WorkspaceConfig = {
      ...workspace,
      panes: [
        {
          ...workspace.panes[0]!,
          autoApprove: true,
        },
        {
          ...DEFAULT_SQUAD_TEMPLATE.panes[1],
          id: 'review',
          workspaceId: 'workspace-1',
          permissionScope: 'read-only',
          autoApprove: false,
        },
        workspace.panes[1]!, // shell pane
      ],
    };
    useAppStore.setState({ activeWorkspace: wsWithAutoApprove });
    await mount(createElement(SquadSection));

    // Active autoApprove badge shown on workspace-write Dev pane, absent on read-only Review pane
    expect(host.querySelector('[data-testid="squad-pane-auto-approve-dev"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="squad-pane-auto-approve-review"]')).toBeNull();

    // Open Dev editor: autoApprove switch is enabled & checked, displays exact CLI flag
    await click('edit-pane-dev');
    const toggle = () => field<HTMLButtonElement>('pane-form-auto-approve');
    const hint = () => field('pane-form-auto-approve-hint').textContent ?? '';
    expect(toggle().disabled).toBe(false);
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(hint()).toContain('--dangerously-skip-permissions');

    // Switching permissionScope to read-only immediately unchecks & disables autoApprove with explanation
    // Option values preserve exact stored enums while display labels are localized
    const scopeSelect = field<HTMLSelectElement>('pane-form-permission-scope');
    expect(Array.from(scopeSelect.options).map((o) => [o.value, o.textContent])).toEqual([
      ['workspace-write', 'Workspace write'],
      ['read-only', 'Read-only'],
      ['full', 'Full access'],
    ]);
    await act(async () => {
      scopeSelect.value = 'read-only';
      scopeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(toggle().disabled).toBe(true);
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(hint().toLowerCase()).toContain('read-only');
    expect(hint().toLowerCase()).toContain('restart');

    // Switching back to workspace-write re-enables toggle (stays unchecked until explicitly toggled on)
    await act(async () => {
      scopeSelect.value = 'workspace-write';
      scopeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(toggle().disabled).toBe(false);
    expect(toggle().getAttribute('aria-checked')).toBe('false');

    // Switching to an adapter without autoApproveArgs (pi / shell) disables toggle with reason
    await selectAdapter('pane-form-adapter', 'pi');
    expect(toggle().disabled).toBe(true);
    expect(hint()).toContain('Pi Agent');

    // Switch back to codex, enable autoApprove, and submit -> updatePane receives autoApprove: true
    await selectAdapter('pane-form-adapter', 'codex');
    expect(toggle().disabled).toBe(false);
    expect(hint()).toContain('-a never');
    expect(hint().toLowerCase()).toContain('restart');
    await click('pane-form-auto-approve');
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    await click('pane-form-submit');
    expect(updatePane).toHaveBeenCalledWith(
      'dev',
      expect.objectContaining({
        adapterId: 'codex',
        permissionScope: 'workspace-write',
        autoApprove: true,
      }),
    );
  });

  it('shows subtle Adapter default / 适配器默认 label for non-shell panes without model override while keeping explicit models and shell unchanged', async () => {
    const wsWithRuntimeCases: WorkspaceConfig = {
      ...workspace,
      panes: [
        {
          ...workspace.panes[0]!,
          id: 'explicit',
          name: 'Explicit',
          adapterId: 'claude',
          model: 'claude-opus-4-6',
          order: 0,
        },
        {
          ...workspace.panes[0]!,
          id: 'default-agent',
          name: 'Default Agent',
          adapterId: 'codex',
          model: undefined,
          command: '/usr/local/bin/codex',
          order: 1,
        },
        {
          ...workspace.panes[0]!,
          id: 'blank-model',
          name: 'Blank Model',
          adapterId: 'gemini',
          model: '   ',
          order: 2,
        },
        {
          ...workspace.panes[1]!,
          id: 'shell-pane',
          name: 'Shell',
          adapterId: 'shell',
          model: undefined,
          order: 3,
        },
      ],
    };

    for (const [locale, expectedDefault] of [
      ['en', 'Default model'],
      ['zh-CN', '默认模型'],
    ] as const) {
      useAppStore.setState({ locale, activeWorkspace: wsWithRuntimeCases });
      await mount(createElement(SquadSection));

      const explicitEl = field('squad-pane-runtime-explicit');
      expect(explicitEl.textContent).toBe('claude · claude-opus-4-6');
      expect(explicitEl.getAttribute('title')).toBe('claude · claude-opus-4-6');
      expect(explicitEl.querySelector('.text-\\[var\\(--text-faint\\)\\]')).toBeNull();

      const defaultEl = field('squad-pane-runtime-default-agent');
      expect(defaultEl.textContent).toBe(`codex · ${expectedDefault}`);
      expect(defaultEl.getAttribute('title')).toBe(`codex · ${expectedDefault} · /usr/local/bin/codex`);
      const faintLabel = defaultEl.querySelector('.text-\\[var\\(--text-faint\\)\\]');
      expect(faintLabel?.textContent).toBe(` · ${expectedDefault}`);

      const blankEl = field('squad-pane-runtime-blank-model');
      expect(blankEl.textContent).toBe(`gemini · ${expectedDefault}`);
      expect(blankEl.getAttribute('title')).toBe(`gemini · ${expectedDefault}`);
      expect(blankEl.querySelector('.text-\\[var\\(--text-faint\\)\\]')?.textContent).toBe(` · ${expectedDefault}`);

      const shellEl = field('squad-pane-runtime-shell-pane');
      expect(shellEl.textContent).toBe('shell');
      expect(shellEl.getAttribute('title')).toBe('shell');
      expect(shellEl.querySelector('.text-\\[var\\(--text-faint\\)\\]')).toBeNull();
    }
  });
});
