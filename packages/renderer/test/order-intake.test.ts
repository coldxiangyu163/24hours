// @vitest-environment happy-dom
import { createElement, act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { ORDER_SCHEMA, parseWorkOrder, type WorkspaceConfig } from '@24hours/shared';
import { apiClient } from '../src/api/client';
import { IntakeDialog } from '../src/components/delivery/IntakeDialog';
import { useAppStore } from '../src/store/appStore';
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
