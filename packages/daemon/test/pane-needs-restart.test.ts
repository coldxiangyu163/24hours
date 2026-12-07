import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { API_ROUTES, type PaneConfig, type PaneRuntimeState, type WsServerEvent } from '@24hours/shared';
import {
  computePaneStartupConfigSignature,
  startDaemonServer,
  type DaemonServerHandle,
} from '../src/index.js';

const tempDirs: string[] = [];
const handles: DaemonServerHandle[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  stepMs = 25,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return predicate();
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Running pane startup-config needsRestart tracking', () => {
  it('computes deterministic startup config signatures ignoring non-startup fields and env key order', () => {
    const base: PaneConfig = {
      id: 'p1',
      workspaceId: 'ws1',
      name: 'Dev',
      role: 'dev',
      adapterId: 'claude',
      model: 'claude-sonnet-4-6',
      command: undefined,
      args: ['--verbose'],
      cwd: undefined,
      env: { B: '2', A: '1' },
      systemPrompt: 'Focus on tests',
      tab: 'Main',
      permissionScope: 'workspace-write',
      autoApprove: false,
      autoRestart: true,
      persistent: true,
      order: 0,
    };

    const nonStartupChanged: PaneConfig = {
      ...base,
      name: 'Dev Renamed',
      tab: 'Other',
      autoRestart: false,
      persistent: false,
      order: 5,
      env: { A: '1', B: '2' },
    };
    expect(computePaneStartupConfigSignature(base)).toBe(
      computePaneStartupConfigSignature(nonStartupChanged),
    );

    expect(computePaneStartupConfigSignature({ ...base, model: 'claude-opus-4-6' })).not.toBe(
      computePaneStartupConfigSignature(base),
    );
    expect(computePaneStartupConfigSignature({ ...base, autoApprove: true })).not.toBe(
      computePaneStartupConfigSignature(base),
    );
    expect(computePaneStartupConfigSignature({ ...base, systemPrompt: 'Other prompt' })).not.toBe(
      computePaneStartupConfigSignature(base),
    );
    expect(computePaneStartupConfigSignature({ ...base, adapterId: 'codex' })).not.toBe(
      computePaneStartupConfigSignature(base),
    );
  });

  it('tracks needsRestart across PATCH, revert, non-startup edits, restart, and stop with pty:status broadcasts', async () => {
    const root = createTempDir('24h-needs-restart-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    mkdirSync(repoDir, { recursive: true });

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAdvisorWatchdogScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Restart Flag Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          model: 'claude-sonnet-4-6',
          command: process.execPath,
          args: ['-e', 'process.stdin.resume(); setInterval(() => {}, 60000);'],
          permissionScope: 'workspace-write',
          autoApprove: false,
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = ws.panes[0]!;

    const events: WsServerEvent[] = [];
    const client = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}/ws`);
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.once('error', reject);
    });
    client.on('message', (raw) => {
      events.push(JSON.parse(raw.toString()) as WsServerEvent);
    });
    client.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws.id }));
    await new Promise((r) => setTimeout(r, 40));

    try {
      // 1. Stopped pane: changing startup fields NEVER flags needsRestart
      const patchStopped = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, pane.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-opus-4-6' }),
      });
      expect(patchStopped.status).toBe(200);
      const stoppedBody = (await patchStopped.json()) as { runtime: PaneRuntimeState };
      expect(stoppedBody.runtime.status).toBe('exited');
      expect(stoppedBody.runtime.needsRestart).toBe(false);

      // 2. Start pane -> snapshot captured with model='claude-opus-4-6', needsRestart=false
      const started = daemon.ptyManager.startPane(ws.id, pane.id);
      expect(started.status).toBe('idle');
      expect(started.needsRestart).toBe(false);

      // 3. Non-startup edits (name, tab, autoRestart) do NOT set needsRestart
      const nonStartupRes = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, pane.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Dev Primary', tab: 'Core', autoRestart: true }),
      });
      expect(nonStartupRes.status).toBe(200);
      const nonStartupBody = (await nonStartupRes.json()) as { runtime: PaneRuntimeState };
      expect(nonStartupBody.runtime.needsRestart).toBe(false);

      // 4. Startup edit (model) sets needsRestart=true and broadcasts pty:status
      const modelEditRes = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, pane.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-sonnet-4-6' }),
      });
      expect(modelEditRes.status).toBe(200);
      const modelEditBody = (await modelEditRes.json()) as { runtime: PaneRuntimeState };
      expect(modelEditBody.runtime.needsRestart).toBe(true);
      expect(
        daemon.ptyManager.listWorkspacePaneStates(ws.id).find((p) => p.paneId === pane.id)
          ?.needsRestart,
      ).toBe(true);
      expect(
        await waitForCondition(() =>
          events.some(
            (ev) =>
              ev.type === 'pty:status' &&
              ev.paneId === pane.id &&
              ev.state.needsRestart === true,
          ),
        ),
      ).toBe(true);

      // 5. Reverting model back to launched value restores needsRestart=false & broadcasts pty:status
      events.length = 0;
      const revertRes = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, pane.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-opus-4-6' }),
      });
      expect(revertRes.status).toBe(200);
      const revertBody = (await revertRes.json()) as { runtime: PaneRuntimeState };
      expect(revertBody.runtime.needsRestart).toBe(false);
      expect(
        await waitForCondition(() =>
          events.some(
            (ev) =>
              ev.type === 'pty:status' &&
              ev.paneId === pane.id &&
              ev.state.needsRestart === false,
          ),
        ),
      ).toBe(true);

      // 6. Changing autoApprove & systemPrompt marks needsRestart=true; restartPane clears to false
      const startupRes = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, pane.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoApprove: true, systemPrompt: 'Ship minimal patches' }),
      });
      expect(startupRes.status).toBe(200);
      expect(((await startupRes.json()) as { runtime: PaneRuntimeState }).runtime.needsRestart).toBe(
        true,
      );

      const restartRes = await fetch(`${daemon.url}${API_ROUTES.paneRestart(ws.id, pane.id)}`, {
        method: 'POST',
      });
      expect(restartRes.status).toBe(200);
      const restartedBody = (await restartRes.json()) as { runtime: PaneRuntimeState };
      expect(restartedBody.runtime.status).toBe('idle');
      expect(restartedBody.runtime.needsRestart).toBe(false);

      // 7. Changing adapterId marks needsRestart=true; stopPane clears needsRestart to false
      const adapterRes = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, pane.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ adapterId: 'codex' }),
      });
      expect(adapterRes.status).toBe(200);
      expect(((await adapterRes.json()) as { runtime: PaneRuntimeState }).runtime.needsRestart).toBe(
        true,
      );

      const stopRes = await fetch(`${daemon.url}${API_ROUTES.paneStop(ws.id, pane.id)}`, {
        method: 'POST',
      });
      expect(stopRes.status).toBe(200);
      const stoppedAfter = (await stopRes.json()) as { runtime: PaneRuntimeState };
      expect(stoppedAfter.runtime.status).toBe('exited');
      expect(stoppedAfter.runtime.needsRestart).toBe(false);
    } finally {
      client.close();
    }
  });
});
