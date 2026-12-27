// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAN_SCHEMA, type IntakeResult, type WorkspaceConfig } from '@24hours/shared';
import { apiClient, ApiClientError } from '../src/api/client';
import { useAppStore } from '../src/store/appStore';
import { clearWindowDrafts } from '../src/store/windowDrafts';
import { IntakeDialog } from '../src/components/delivery/IntakeDialog';

const head = 'a'.repeat(40);
const initial = useAppStore.getState();
const workspace: WorkspaceConfig = {
  id: 'plans', name: 'Editor', repoPath: '/example', worktreeEnabled: true, defaultBranch: 'main',
  draftWaitMs: 1000, maxReviewRounds: 3, stallTimeoutMs: 1000, autoStartPanes: false, patrols: [],
  verifyCommands: [{ id: 'check', name: 'Regression', command: 'private-command' }],
  panes: (['dev', 'review'] as const).map((role, order) => ({
    id: role, name: role, role, order, workspaceId: 'plans', adapterId: 'pi', autoRestart: false, persistent: false,
    command: 'private-launcher', env: { PRIVATE: 'not-a-draft-field' }, permissionScope: 'workspace-write' as const,
  })),
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
};
const stored = () => Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.getItem(sessionStorage.key(i)!)).join('\n');
const find = (id: string) => document.querySelector<HTMLInputElement>(`[data-testid="${id}"]`);
const item = (id: string) => {
  const control = find(id);
  if (!control) throw Error('Missing ' + id);
  return control;
};
const click = (id: string) => act(async () => item(id).click());
const fill = (id: string, text: string) => act(async () => {
  const el = item(id);
  Reflect.set(Object.getPrototypeOf(el), 'value', text, el);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
const preview = (document: IntakeResult['document']): IntakeResult => ({
  workspaceId: workspace.id, targetBranch: 'main', document, waiting: false, stage: 'preview', stamp: 'do-not-restore',
  participants: [{ id: 'dev', role: 'dev', name: 'Dev', adapterId: 'pi' }],
  checks: [{ id: 'check', name: 'Regression', optional: false }],
});
let root: Root;
let version: number;
const render = (sha = head, ws = workspace) => act(async () => {
  root.render(createElement(IntakeDialog, { key: version, initialMode: 'plan', workspace: ws, headSha: sha,
    onClose: vi.fn(), onTask: vi.fn(), refresh: vi.fn() }));
});

async function twoSteps() {
  await fill('plan-goal', 'Publish a guide');
  await fill('plan-id', 'guide');
  await fill('compose-goal', '1、Add example\n２．Check 1.2.3');
  await click('plan-split');
  await fill('compose-files', 'guide.md');
  await fill('compose-standard', 'Has an example');
  await click('plan-next');
  await fill('compose-files', 'guide.md');
  await fill('compose-standard', 'Version intact');
  await click('plan-after-0');
}

describe('native plan authoring', () => {
  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    clearWindowDrafts();
    useAppStore.setState({ activeWorkspace: workspace, activeWorkspaceId: workspace.id, locale: 'en' });
    root = createRoot(document.createElement('div'));
    version = 0;
    await render();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    clearWindowDrafts();
    useAppStore.setState(initial, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('checks each line after splitting and never silently drops the end of a pasted list', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => (i + 1) + '. ' + 'Keep version 1.2.3 '.repeat(4) + 'case ' + i);
    expect(lines.join('\n').length).toBeGreaterThan(1500);
    expect(item('compose-goal').maxLength).toBeLessThan(0);
    await fill('compose-goal', [...lines, '31. Extra'].join('\n'));
    expect(find('plan-split')).toBeNull();
    expect(item('plan-paste-limit')).toBeTruthy();
    await fill('compose-goal', lines.join('\n'));
    await click('plan-split');
    expect(item('plan-add').disabled).toBe(true);
    await click('plan-step-29');
    expect(item('compose-goal').value).toBe(lines[29]!.slice(4));
  });

  it('keeps dependencies by identity, blocks accidental removal and never stores launch configuration', async () => {
    const review = vi.spyOn(apiClient, 'reviewIntake').mockImplementation(async (_, doc) => preview(doc));
    await twoSteps();
    expect(item('plan-up').disabled).toBe(true);
    await click('plan-after-0');
    await click('intake-submit');
    expect(item('plan-overlap').textContent).toContain('guide.md');
    expect(review).not.toHaveBeenCalled();
    await click('plan-after-0');
    await click('plan-step-0');
    await fill('compose-external-id', 'first');
    await click('plan-remove');
    await click('plan-remove-confirm');
    expect(item('plan-step-1').getAttribute('aria-current')).toBe('step');
    await click('plan-auto');
    await click('intake-mode-form');
    await fill('compose-goal', 'Separate order');
    version++;
    await render();
    expect(item('plan-auto').checked).toBe(false);
    expect(item('plan-after-0').checked).toBe(true);
    expect(stored()).toContain('Publish a guide');
    expect(stored()).not.toMatch(/not-a-draft-field|private-launcher|private-command/);
    await click('intake-submit');
    expect(review.mock.calls[0]?.[1]).toMatchObject({ schema: PLAN_SCHEMA, goal: 'Publish a guide', autoAdvanceOnMerge: false,
      steps: [{ externalId: 'first', goal: 'Add example' }, { dependsOn: ['first'], goal: 'Check 1.2.3' }] });
  });

  it('preserves measured criteria and pinpoints a missing test in another step without submitting', async () => {
    const read = vi.spyOn(apiClient, 'reviewIntake').mockImplementation(async (_, doc) => preview(doc));
    await twoSteps();
    await click('criterion-add');
    expect(document.activeElement).toBe(item('compose-standard-1'));
    await fill('compose-standard-1', 'No formatting errors');
    await click('criterion-metric-1');
    await fill('metric-key-1', 'format_errors');
    await fill('metric-target-1', ' ');
    await fill('metric-unit-1', 'items');
    await fill('metric-files-1', 'guide.md');
    await click('intake-submit');
    expect(document.activeElement).toBe(item('metric-target-1'));
    await fill('metric-target-1', '0');
    await click('intake-submit');
    expect(document.activeElement).toBe(item('metric-files-1'));
    expect(read).not.toHaveBeenCalled();
    await fill('metric-files-1', 'missing.cjs');
    await click('plan-step-0');
    read.mockRejectedValueOnce(new ApiClientError(409, 'ORDER_TEST_MISSING', 'Missing input',
      { orderId: 'guide.2', criterionId: 'result-2', path: 'missing.cjs' }));
    await click('intake-submit');
    expect(item('plan-step-1').getAttribute('aria-current')).toBe('step');
    expect(document.activeElement).toBe(item('metric-files-1'));
    expect(item('metric-target-1').value).toBe('0');
    await fill('metric-files-1', 'test.cjs');
    await click('intake-submit');
    expect(read.mock.calls[1]?.[1]).toMatchObject({ steps: [
      { acceptance: [{ description: 'Has an example' }] },
      { acceptance: [{ description: 'Version intact' }, { metric: { key: 'format_errors', comparison: 'at_most',
        target: 0, unit: 'items', testFiles: ['test.cjs'] } }] },
    ] });
    expect(read.mock.calls.every(call => call[2] === undefined)).toBe(true);
  });

  it.each([true, false])('uses the original document only for reconciliation after reload, recorded=%s', async recorded => {
    await twoSteps();
    await click('plan-auto');
    let calls = 0;
    const read = vi.spyOn(apiClient, 'reviewIntake').mockImplementation(async (_, doc) => {
      calls++;
      if (calls === 2 || calls === 3) throw new Error('Lost response');
      return calls === 4 && recorded ? { ...preview(doc), stage: 'existing', taskId: 'original' } : preview(doc);
    });
    await click('intake-submit');
    await click('intake-submit');
    expect(item('intake-pending')).toBeTruthy();
    version++;
    await render();
    expect(find('plan-auto')).toBeNull();
    expect(stored()).not.toContain('do-not-restore');
    await click('intake-submit');
    expect(read.mock.calls.map(args => args[2])).toEqual([undefined, 'do-not-restore', undefined, undefined]);
    expect(read.mock.calls.every(args => JSON.stringify(args[1]) === JSON.stringify(read.mock.calls[0]![1]))).toBe(true);
    if (recorded) expect(item('intake-result').textContent).toContain('Already recorded');
    else {
      expect(item('plan-goal').value).toBe('Publish a guide');
      expect(item('plan-auto').checked).toBe(false);
      expect(find('intake-review')).toBeNull();
    }
  });
});
