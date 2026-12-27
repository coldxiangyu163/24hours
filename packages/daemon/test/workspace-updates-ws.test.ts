import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  API_ROUTES,
  type ApiErrorResponse,
  type CreatePaneResponse,
  type DeleteResponse,
  type PaneConfig,
  type WorkspaceConfig,
  type WorkspaceResponse,
  type WorkspaceUpdateAction,
  type WsClientMessage,
  type WsServerEvent,
} from '@24hours/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { startDaemonServer, type DaemonServerHandle } from '../src/server.js';

const daemons: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

const runningPane = {
  name: 'Fixture pane',
  role: 'dev',
  adapterId: 'shell',
  command: process.execPath,
  args: ['-e', 'process.stdin.resume()'],
  permissionScope: 'workspace-write',
  autoRestart: false,
  persistent: false,
  order: 0,
} satisfies Omit<PaneConfig, 'id' | 'workspaceId'>;

afterEach(async () => {
  vi.restoreAllMocks();
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), '24h-workspace-updates-ws-'));
  tempDirs.push(root);
  const repoPath = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repoPath]);
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    authToken: '',
    dataDir: join(root, 'data'),
    enablePatrolScheduler: false,
  });
  daemons.push(daemon);
  return { daemon, repoPath, root };
}

interface WorkspaceSocket {
  drain(): Promise<WsServerEvent[]>;
  subscribe(workspaceId: string): Promise<void>;
}

async function connectWs(daemon: DaemonServerHandle): Promise<WorkspaceSocket> {
  const socket = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}${API_ROUTES.WS}`);
  const events: WsServerEvent[] = [];
  socket.on('message', (raw) => events.push(JSON.parse(raw.toString()) as WsServerEvent));
  await once(socket, 'open');

  let ping = 0;
  async function drain() {
    const ts = ++ping;
    socket.send(JSON.stringify({ type: 'ping', ts } satisfies WsClientMessage));
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'pong', ts }), { interval: 5 });
    return events.splice(0).filter((event) => event.type !== 'pong');
  }
  return {
    drain,
    async subscribe(workspaceId: string) {
      socket.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId } satisfies WsClientMessage));
      await drain();
    },
  };
}

async function requestJson<T>(
  daemon: DaemonServerHandle,
  path: string,
  method: string,
  status: number,
  body?: object,
): Promise<T> {
  const response = await fetch(`${daemon.url}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  expect(response.status).toBe(status);
  return (await response.json()) as T;
}

async function expectWorkspaceChange(
  clients: readonly WorkspaceSocket[],
  action: WorkspaceUpdateAction,
  workspaceId: string,
  workspace?: WorkspaceConfig,
) {
  const batches = await Promise.all(clients.map((client) => client.drain()));
  for (const events of batches) {
    expect(events.filter((event) => event.type === 'workspace:updated')).toStrictEqual([
      {
        type: 'workspace:updated',
        workspaceId,
        action,
        ...(workspace === undefined ? {} : { workspace }),
        ts: expect.any(String),
      },
    ]);
    if (action === 'updated') {
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'board:updated', workspaceId, reason: 'workspace_updated' }),
      );
    }
  }
  return batches;
}

function workspaceAndPaneEvents(events: WsServerEvent[]) {
  return events.filter((event) => event.type === 'workspace:updated' || event.type === 'pty:status');
}

function writeRepoPatrol(repoPath: string): void {
  const configDir = join(repoPath, '.24hours');
  mkdirSync(configDir);
  writeFileSync(join(configDir, 'workspace.json'), JSON.stringify({
    patrols: [{ name: 'Repo patrol', kind: 'command', command: 'echo patrol', intervalSeconds: 60 }],
  }));
}

describe('workspace WebSocket updates', () => {
  it('syncs trusted patrols before publishing workspace creation', async () => {
    const { daemon, repoPath } = await setup();
    writeRepoPatrol(repoPath);
    const syncPatrol = vi.spyOn(daemon.patrolEngine, 'syncPatrol');
    const accepted = once(daemon.wss, 'connection');
    const wildcard = await connectWs(daemon);
    const [serverSocket] = await accepted as [WebSocket];
    const send = vi.spyOn(serverSocket, 'send');
    await wildcard.subscribe('*');

    const { workspace } = await requestJson<WorkspaceResponse>(daemon, API_ROUTES.WORKSPACES, 'POST', 201, {
      name: 'Trusted', repoPath, panes: [runningPane], autoStartPanes: true, trustRepoConfig: true,
    });
    expect(workspace.patrols).toMatchObject([{ name: 'Repo patrol' }]);
    expect(syncPatrol).toHaveBeenCalledExactlyOnceWith(workspace.patrols[0]);
    const [events] = await expectWorkspaceChange([wildcard], 'created', workspace.id, workspace);
    expect(workspaceAndPaneEvents(events).map((event) => event.type)).toEqual(['workspace:updated', 'pty:status']);
    const createdFrame = send.mock.calls.findIndex(([data]) =>
      typeof data === 'string' && JSON.parse(data).type === 'workspace:updated');
    expect(createdFrame).toBeGreaterThanOrEqual(0);
    expect(syncPatrol.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[createdFrame]!);
  });

  it('publishes creation, rename, trust, and deletion to matching workspace subscribers', async () => {
    const { daemon, repoPath, root } = await setup();
    writeRepoPatrol(repoPath);
    const syncPatrol = vi.spyOn(daemon.patrolEngine, 'syncPatrol');

    const otherRepoPath = join(root, 'other-repo');
    execFileSync('git', ['init', '-q', '-b', 'main', otherRepoPath]);
    const otherWorkspace = daemon.store.createWorkspace({
      name: 'Other',
      repoPath: otherRepoPath,
      panes: [],
    });
    const [wildcard, scoped] = await Promise.all([connectWs(daemon), connectWs(daemon)]);
    await Promise.all([wildcard.subscribe('*'), scoped.subscribe(otherWorkspace.id)]);

    const { workspace: created } = await requestJson<WorkspaceResponse>(
      daemon,
      API_ROUTES.WORKSPACES,
      'POST',
      201,
      { name: 'Workspace', repoPath, panes: [runningPane], autoStartPanes: true },
    );
    const paneId = created.panes[0].id;
    const [creation] = await expectWorkspaceChange([wildcard], 'created', created.id, created);
    expect(workspaceAndPaneEvents(creation)).toMatchObject([
      { type: 'workspace:updated' },
      {
        type: 'pty:status',
        workspaceId: created.id,
        paneId,
        state: { status: 'idle', pid: expect.any(Number) },
      },
    ]);
    expect(await scoped.drain()).toEqual([]);
    await scoped.subscribe(created.id);
    const clients = [wildcard, scoped];
    const workspacePath = API_ROUTES.workspace(created.id);

    const { workspace: renamed } = await requestJson<WorkspaceResponse>(
      daemon, workspacePath, 'PATCH', 200, { name: 'Renamed' },
    );
    expect(renamed.name).toBe('Renamed');
    await expectWorkspaceChange(clients, 'updated', created.id, renamed);

    expect(created.repoConfigTrusted).toBe(false);
    expect(created.patrols).toEqual([]);
    const { workspace: trusted } = await requestJson<WorkspaceResponse>(
      daemon, API_ROUTES.workspaceTrustConfig(created.id), 'POST', 200, { trust: true },
    );
    expect(trusted.repoConfigTrusted).toBe(true);
    expect(trusted.patrols).toMatchObject([{ name: 'Repo patrol' }]);
    expect(syncPatrol).toHaveBeenCalledTimes(1);
    expect(syncPatrol).toHaveBeenCalledWith(trusted.patrols[0]);
    for (const events of await expectWorkspaceChange(clients, 'updated', created.id, trusted)) {
      const trustEvents = events.filter(
        (event) => event.type === 'patrol:updated' || event.type === 'workspace:updated',
      );
      expect(trustEvents).toMatchObject([
        { type: 'patrol:updated', action: 'created', patrolId: trusted.patrols[0].id },
        { type: 'workspace:updated' },
      ]);
    }

    expect(await requestJson<DeleteResponse>(daemon, workspacePath, 'DELETE', 200)).toEqual({ deleted: true });
    for (const events of await expectWorkspaceChange(clients, 'deleted', created.id)) {
      expect(workspaceAndPaneEvents(events)).toMatchObject([
        { type: 'pty:status', workspaceId: created.id, paneId, state: { status: 'exited' } },
        { type: 'workspace:updated' },
      ]);
    }

    const missing = await requestJson<ApiErrorResponse>(daemon, workspacePath, 'DELETE', 404);
    expect(missing.error.code).toBe('WORKSPACE_NOT_FOUND');
    expect(await Promise.all(clients.map((client) => client.drain()))).toEqual([[], []]);
  });

  it('publishes a corrected workspace snapshot when immediate pane start throws after the success broadcast', async () => {
    const { daemon, repoPath } = await setup();
    const workspace = daemon.store.createWorkspace({ name: 'Workspace', repoPath, panes: [] });
    const scoped = await connectWs(daemon);
    await scoped.subscribe(workspace.id);
    const startSpy = vi
      .spyOn(daemon.ptyManager, 'startPane')
      .mockImplementation(() => {
        throw new Error('Simulated synchronous ConPTY launch failure');
      });

    const failedResponse = await fetch(`${daemon.url}${API_ROUTES.panes(workspace.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...runningPane, startImmediately: true }),
    });
    expect(failedResponse.status).toBeGreaterThanOrEqual(400);
    expect(daemon.store.getWorkspace(workspace.id)?.panes).toEqual([]);

    const failedEvents = await scoped.drain();
    const workspaceUpdates = failedEvents.filter(
      (event): event is Extract<WsServerEvent, { type: 'workspace:updated' }> =>
        event.type === 'workspace:updated',
    );
    expect(workspaceUpdates.length).toBeGreaterThanOrEqual(2);
    expect(workspaceUpdates[0]?.workspace?.panes).toHaveLength(1);
    expect(workspaceUpdates[workspaceUpdates.length - 1]?.workspace?.panes).toEqual([]);

    startSpy.mockRestore();
    const created = await requestJson<CreatePaneResponse>(
      daemon,
      API_ROUTES.panes(workspace.id),
      'POST',
      201,
      { ...runningPane, startImmediately: true },
    );
    expect(daemon.store.getWorkspace(workspace.id)?.panes).toHaveLength(1);
    expect(daemon.store.getWorkspace(workspace.id)?.panes[0]?.name).toBe(runningPane.name);
    const successEvents = await scoped.drain();
    expect(workspaceAndPaneEvents(successEvents)).toMatchObject([
      { type: 'workspace:updated' },
      {
        type: 'pty:status',
        workspaceId: workspace.id,
        paneId: created.pane.id,
      },
    ]);
  });

  it('publishes fresh workspace snapshots for pane creation, updates, and deletion', async () => {
    const { daemon, repoPath } = await setup();
    const workspace = daemon.store.createWorkspace({ name: 'Workspace', repoPath, panes: [] });
    const scoped = await connectWs(daemon);
    await scoped.subscribe(workspace.id);
    const workspacePath = API_ROUTES.workspace(workspace.id);

    const { pane } = await requestJson<CreatePaneResponse>(
      daemon, API_ROUTES.panes(workspace.id), 'POST', 201, { ...runningPane, startImmediately: true },
    );
    const { workspace: afterCreate } = await requestJson<WorkspaceResponse>(daemon, workspacePath, 'GET', 200);
    expect(afterCreate.panes).toEqual([pane]);
    const [creation] = await expectWorkspaceChange([scoped], 'updated', workspace.id, afterCreate);
    expect(workspaceAndPaneEvents(creation)).toMatchObject([
      { type: 'workspace:updated' },
      {
        type: 'pty:status',
        workspaceId: workspace.id,
        paneId: pane.id,
        state: { status: 'idle', pid: expect.any(Number) },
      },
    ]);

    const panePath = API_ROUTES.pane(workspace.id, pane.id);
    const { pane: updated } = await requestJson<CreatePaneResponse>(
      daemon, panePath, 'PATCH', 200, { name: 'Renamed pane' },
    );
    const { workspace: afterUpdate } = await requestJson<WorkspaceResponse>(daemon, workspacePath, 'GET', 200);
    expect(updated.name).toBe('Renamed pane');
    expect(afterUpdate.panes).toEqual([updated]);
    await expectWorkspaceChange([scoped], 'updated', workspace.id, afterUpdate);

    expect(await requestJson<DeleteResponse>(daemon, panePath, 'DELETE', 200)).toEqual({ deleted: true });
    const { workspace: afterDelete } = await requestJson<WorkspaceResponse>(daemon, workspacePath, 'GET', 200);
    expect(afterDelete.panes).toEqual([]);
    await expectWorkspaceChange([scoped], 'updated', workspace.id, afterDelete);
  });
});

it('invalidates only the subscribed delivery view without broadcasting the profile content', async () => {
  const { daemon, repoPath } = await setup();
  const workspace = daemon.store.createWorkspace({
    name: 'Delivery', repoPath, panes: [{ ...runningPane, adapterId: 'pi', command: undefined, args: undefined }],
  });
  const [scoped, unrelated] = await Promise.all([connectWs(daemon), connectWs(daemon)]);
  await Promise.all([scoped.subscribe(workspace.id), unrelated.subscribe('another-workspace')]);
  const id = workspace.panes[0]!.id;
  await requestJson(daemon, API_ROUTES.resource(workspace.id, id), 'PATCH', 200, {
    adapterId: 'pi', skills: ['private-project'], expectedRevision: 0, channel: 'personal',
  });
  expect(await scoped.drain()).toEqual([{
    type: 'delivery:updated', topic: 'resources', workspaceId: workspace.id, ts: expect.any(String),
  }]);
  expect(await unrelated.drain()).toEqual([]);
  await requestJson(daemon, API_ROUTES.resource(workspace.id, id), 'PATCH', 409, {
    adapterId: 'pi', skills: ['stale'], expectedRevision: 0,
  });
  expect(await scoped.drain()).toEqual([]);
});
