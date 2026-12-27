// @vitest-environment happy-dom
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { ORDER_SCHEMA, parseWorkOrder, type WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { IntakeDialog } from '../src/components/delivery/IntakeDialog';
import { useAppStore } from '../src/store/appStore';
import { criterionIssue, restoreCriteria } from '../src/components/delivery/criteria';
import { deliveryStartKey } from '../src/store/storagePrefs';

describe('delivery workspace entry', () => {
  it('only reconciles a dropped confirmation with a preview of the exact document', async () => {
    const initial = useAppStore.getState();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const workspace: WorkspaceConfig = {
      id: 'ws', name: 'Example', repoPath: '/example', worktreeEnabled: true, defaultBranch: 'main', draftWaitMs: 1000,
      maxReviewRounds: 3, stallTimeoutMs: 1000, autoStartPanes: false, panes: [], patrols: [],
      verifyCommands: [{ id: 'check', name: 'Regression', command: 'test' }],
      createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    };
    const root = createRoot(document.createElement('div'));
    const parsed = parseWorkOrder({
      schema: ORDER_SCHEMA, executor: '24hours', externalId: 'studio.1', goal: 'Quality', baseSha: 'a'.repeat(40),
      allowedPaths: ['one.ts'], developerPaneId: 'd', reviewerPaneIds: ['r'],
      acceptance: [{ id: 'one', checkId: 'check', description: 'Run the checks' }],
    });
    const base = { workspaceId: 'ws', targetBranch: 'main', document: parsed, waiting: false };
    const review = vi.spyOn(apiClient, 'reviewIntake')
      .mockResolvedValueOnce({ ...base, stage: 'preview', stamp: 'checked',
        participants: [{ id: 'd', name: 'Lin', role: 'dev', adapterId: 'pi' }, { id: 'r', name: 'Jo', role: 'review', adapterId: 'pi' }],
        checks: [{ id: 'check', name: 'Regression', optional: false }] })
      .mockRejectedValueOnce(new Error('connection interrupted'))
      .mockResolvedValueOnce({ ...base, stage: 'existing', taskId: 'original' });
    const onTask = vi.fn();
    const item = (name: string) => document.querySelector<HTMLElement>('[data-testid="intake-' + name + '"]')!;
    try {
      useAppStore.setState({ activeWorkspaceId: workspace.id, activeWorkspace: workspace, locale: 'en' });
      await act(async () => root.render(createElement(IntakeDialog, { workspace, onClose: vi.fn(), onTask, refresh: vi.fn() })));
      const input = item('input') as HTMLTextAreaElement;
      const paste = (value: string) => act(() => {
        Reflect.set(HTMLTextAreaElement.prototype, 'value', value, input);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await paste(JSON.stringify({ ...parsed, executor: 'elsewhere' }));
      await act(async () => item('submit').click());
      expect(review).not.toHaveBeenCalled();
      await paste(JSON.stringify(parsed));
      await act(async () => item('submit').click());
      expect(item('review').textContent).toContain('Lin');
      expect(review).toHaveBeenCalledTimes(1);
      await act(async () => item('submit').click());
      expect(item('result').textContent).toContain('Already recorded');
      expect(review.mock.calls.map(call => call[2])).toEqual([undefined, 'checked', undefined]);
      expect(review.mock.calls.every(call => call[0] === workspace.id && call[1].externalId === parsed.externalId)).toBe(true);
      await act(async () => item('open-task').click());
      expect(onTask).toHaveBeenCalledExactlyOnceWith('original');
    } finally {
      await act(async () => root.unmount());
      useAppStore.setState(initial, true);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('scopes startup preference to a host and workspace without embedding credentials', () => {
    const local = { activeMachineId: 'local', daemonUrl: 'http://user:pass@localhost:4141/' };
    const key = deliveryStartKey(local, 'alpha');
    expect(key).toBe(deliveryStartKey({ ...local, daemonUrl: 'http://127.0.0.1:4141' }, 'alpha'));
    expect(key).not.toContain('pass');
    expect(key).not.toBe(deliveryStartKey(local, 'beta'));
    expect(key).not.toBe(deliveryStartKey({ ...local, activeMachineId: 'remote' }, 'alpha'));
  });
});

it('preserves a manual order draft across remounts, only authorizes explicit file paths and rechecks missing members', async () => {
  const initial = useAppStore.getState();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const member = (id: string, role: 'dev' | 'review', order: number) => ({
    id, role, name: 'Same', order, adapterId: 'pi', workspaceId: 'studio', autoRestart: false, persistent: false,
    permissionScope: 'workspace-write' as const, env: { PRIVATE: 'must-not-persist' }, command: 'private-command',
  });
  const dev = member('dev', 'dev', 0), other = member('other', 'dev', 1), review = member('rev', 'review', 2);
  const workspace: WorkspaceConfig = {
    id: 'studio', name: 'Studio', repoPath: '/repo', defaultBranch: 'main', worktreeEnabled: true, autoStartPanes: false,
    maxReviewRounds: 2, draftWaitMs: 1000, stallTimeoutMs: 60000, panes: [dev, other, review], patrols: [],
    verifyCommands: [{ id: 'check', name: 'Required', command: 'test' }, { id: 'extra', name: 'Optional', command: 'maybe', optional: true }],
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  };
  const root = createRoot(document.createElement('div'));
  const input = (testId: string) => document.querySelector<HTMLInputElement>('[data-testid="' + testId + '"]')!;
  const fill = (id: string, value: string) => act(() => {
    const node = input('compose-' + id);
    Reflect.set(Object.getPrototypeOf(node), 'value', value, node);
    node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
  const render = (ws: WorkspaceConfig) => act(async () => {
    useAppStore.setState({ activeWorkspace: ws, activeWorkspaceId: ws.id, locale: 'en' });
    root.render(createElement(IntakeDialog, {
      initialMode: 'form', workspace: ws, headSha: '1'.repeat(40), onTask: vi.fn(), onClose: vi.fn(), refresh: vi.fn(),
    }));
  });
  const preview = vi.spyOn(apiClient, 'reviewIntake').mockImplementation(async (workspaceId, document) => ({
    workspaceId, document, stage: 'preview', stamp: 'preview', waiting: false, targetBranch: 'main',
    participants: [dev, other, review], checks: [{ id: 'check', name: 'Required', optional: false }],
  }));
  try {
    await render(workspace);
    expect(input('compose-developer').value).toBe('');
    expect(input('compose-check').textContent).not.toContain('Optional');
    await fill('goal', 'Normalize lists');
    await fill('files', '../invalid');
    await fill('standard', 'All titles match');
    await fill('developer', other.id);
    await act(async () => input('intake-submit').click());
    expect(preview).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input('compose-files'));
    await fill('files', 'src/title.ts\nnew.test.ts');
    const businessId = input('compose-external-id').value;
    await act(async () => root.render(null));
    expect(JSON.stringify(sessionStorage)).not.toMatch(/must-not-persist|private-command/);
    await render({ ...workspace, panes: [dev, review] });
    expect(input('compose-goal').value).toBe('Normalize lists');
    expect(input('compose-external-id').value).toBe(businessId);
    expect(input('compose-developer').value).toBe('');
    await act(async () => input('intake-submit').click());
    expect(preview).not.toHaveBeenCalled();
    await fill('developer', dev.id);
    await act(async () => input('intake-submit').click());
    expect(preview).toHaveBeenCalledExactlyOnceWith('studio', expect.objectContaining({
      externalId: businessId, developerPaneId: dev.id, reviewerPaneIds: ['rev'], allowedPaths: ['new.test.ts', 'src/title.ts'],
      acceptance: [{ id: 'result', description: 'All titles match', checkId: 'check' }],
    }), undefined);
    expect(document.activeElement?.getAttribute('role')).toBe('region');
  } finally {
    await act(async () => root.unmount());
    sessionStorage.clear();
    useAppStore.setState(initial, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});


it('recovers the original single condition and refuses incomplete, truncated or overlapping controls', () => {
  const previous = { description: 'The titles match', checkId: 'titles', secret: 'not part of a criterion' };
  const rows = restoreCriteria(previous)!;
  expect(rows).toEqual([{ id: 'result', description: previous.description, checkId: 'titles' }]);
  const checks = [{ id: 'titles' }];
  const metric = { enabled: true, key: 'count', comparison: 'at_most' as const, target: '0', unit: 'items', paths: 'control.ts' };
  const validate = (patch: Partial<typeof metric>) => criterionIssue([{ ...rows[0]!, metric: { ...metric, ...patch } }], checks, ['edit.ts']);
  expect(validate({})).toBeUndefined();
  for (const target of ['', ' ', 'NaN', 'Infinity', '1e9999', '1e-999', '1.00000000000000001', '0x10']) expect(validate({ target })?.field).toBe('target');
  for (const target of ['0', '0.000', '0.2', '.1', '-0.1', '1e-3']) expect(validate({ target })).toBeUndefined();
  expect(validate({ key: 'too many spaces' })?.field).toBe('key');
  expect(validate({ unit: 'x'.repeat(33) })?.field).toBe('unit');
  expect(validate({ paths: 'edit.ts' })?.message).toBe('order.criterion.overlap');
  expect(validate({ paths: '../unsafe' })?.field).toBe('paths');
  expect(validate({ paths: 'a.ts\na.ts' })?.field).toBe('paths');
  expect(validate({ paths: Array.from({ length: 13 }, (_, i) => i + '.ts').join('\n') })?.field).toBe('paths');
  expect(validate({ enabled: false, key: '', paths: '' })).toBeUndefined();
});
