import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_ROUTES } from '@24hours/shared';
import { DaemonApiClient } from '../src/api/client';

const origin = 'http://daemon.invalid';

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('workspace file requests', () => {
  it('preserves exact names and optional pane limits, sends GET and forwards the abort signal', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => jsonResponse({}));
    vi.stubGlobal('fetch', fetch);
    const client = new DaemonApiClient(origin, 'fixture-token');
    const { signal } = new AbortController();
    const directory = ' dir 中文 ';
    const path = `${directory}/a #?% .txt`;

    await client.listWorkspaceFiles('workspace/id', { path: directory, paneId: 'pane?1', maxEntries: 19, signal });
    await client.readWorkspaceFileContent('workspace/id', { path, paneId: 'pane?1', maxBytes: 49, signal });
    await client.searchWorkspaceFiles('workspace/id', { q: 'hello', paneId: 'pane?1', path: directory, limit: 25, signal });

    const [[dirUrl, dirInit], [fileUrl, fileInit], [searchUrl, searchInit]] = fetch.mock.calls;
    expect(new URL(String(dirUrl)).pathname).toBe(API_ROUTES.workspaceFiles('workspace/id'));
    expect(new URL(String(fileUrl)).pathname).toBe(API_ROUTES.workspaceFileContent('workspace/id'));
    expect(new URL(String(searchUrl)).pathname).toBe(API_ROUTES.workspaceFilesSearch('workspace/id'));
    expect(Object.fromEntries(new URL(String(dirUrl)).searchParams)).toEqual({ path: directory, paneId: 'pane?1', maxEntries: '19' });
    expect(Object.fromEntries(new URL(String(fileUrl)).searchParams)).toEqual({ path, paneId: 'pane?1', maxBytes: '49' });
    expect(Object.fromEntries(new URL(String(searchUrl)).searchParams)).toEqual({
      q: 'hello', paneId: 'pane?1', path: directory, limit: '25',
    });
    for (const init of [dirInit, fileInit, searchInit]) {
      expect(init?.signal).toBe(signal);
      expect(init?.cache).toBe('no-store');
      expect(init?.method ?? 'GET').toBe('GET');
      expect(init?.body).toBeUndefined();
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture-token');
    }
  });

  it('uses the task ID on every checkout read and rejects a daemon that silently falls back to the main repo', async () => {
    const taskId = 'task-1';
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => jsonResponse({ workspaceId: 'ws', taskId }));
    vi.stubGlobal('fetch', fetch);
    const client = new DaemonApiClient(origin);
    await client.listWorkspaceFiles('ws', { taskId });
    await client.readWorkspaceFileContent('ws', { taskId, path: 'index.ts', offsetBytes: 10 });
    await client.searchWorkspaceFiles('ws', { taskId, q: 'index' });
    await client.getWorkspaceGitChanges('ws', { taskId, file: 'index.ts' });
    await client.getWorkspaceGitCommits('ws', { taskId, scope: 'head', skip: 5 });
    await client.getWorkspaceGitCommitDetail('ws', 'a'.repeat(40), { taskId, file: 'index.ts' });
    for (const [href] of fetch.mock.calls) {
      const params = new URL(String(href)).searchParams;
      expect(params.get('taskId')).toBe(taskId);
      expect(params.has('paneId') || params.has('rootPath')).toBe(false);
    }
    fetch.mockResolvedValueOnce(jsonResponse({ workspaceId: 'ws', content: 'wrong root' }));
    await expect(client.readWorkspaceFileContent('ws', { taskId, path: 'index.ts' }))
      .rejects.toMatchObject({ code: 'WORKTREE_CHANGED' });
  });

  it('retains the machine-readable error needed for refused file previews', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      error: { code: 'PATH_OUTSIDE_WORKSPACE', message: 'Path is outside the workspace.' },
    }, 403)));
    const client = new DaemonApiClient(origin);

    await expect(client.readWorkspaceFileContent('ws', { path: 'link.txt' })).rejects.toMatchObject({
      name: 'ApiClientError', status: 403, code: 'PATH_OUTSIDE_WORKSPACE',
    });
  });
});
