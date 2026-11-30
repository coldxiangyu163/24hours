import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  API_ROUTES,
  isWsServerEvent,
  type Alert,
  type PaneConfig,
  type PatrolConfig,
  type WorkspaceConfig,
  type WsAlertUpdatedEvent,
  type WsPatrolUpdatedEvent,
  type WsPtyStatusEvent,
  type WsServerEvent,
} from '@24hours/shared';
import {
  DaemonStore,
  LATEST_SCHEMA_VERSION,
  listSchemaMigrations,
  openDaemonDatabase,
  startDaemonServer,
  type DaemonServerHandle,
} from '../src/index.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(branch = 'main'): string {
  const repoDir = makeTempDir('24h-w2-repo-');
  execFileSync('git', ['init', '-b', branch], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@24hours.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', '24hours Test'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# Wave 2 Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoDir });
  return repoDir;
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T = await check();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    last = await check();
  }
  return last;
}

function connectWs(url: string): Promise<{ ws: WebSocket; events: WsServerEvent[] }> {
  return new Promise((resolveConn, rejectConn) => {
    const ws = new WebSocket(url);
    const events: WsServerEvent[] = [];
    ws.on('message', (raw) => {
      try {
        events.push(JSON.parse(raw.toString()) as WsServerEvent);
      } catch {
        // ignore non-JSON frames
      }
    });
    ws.once('open', () => resolveConn({ ws, events }));
    ws.once('error', rejectConn);
  });
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 2: SQLite Migration v3 + PaneConfig.tab persistence', () => {
  it('upgrades a v2 DB without panes.tab cleanly to v3, stays idempotent, and persists/clears pane.tab across store & workspace.json', async () => {
    const dir = makeTempDir('24h-w2-mig-');
    const dbPath = join(dir, 'legacy-v2.db');
    const repoDir = initTempGitRepo('main');

    // Construct an authentic v2 database (migrations 1 & 2 applied, panes table lacks `tab`)
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO meta (key, value, updated_at) VALUES ('schema_version', '2', '2026-01-02T00:00:00.000Z');
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
      INSERT INTO schema_migrations (version, name, applied_at) VALUES
        (1, 'initial_schema', '2026-01-01T00:00:00.000Z'),
        (2, 'wave1_trust_handoff_patrol_columns', '2026-01-02T00:00:00.000Z');
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main', worktree_base_dir TEXT,
        worktree_enabled INTEGER NOT NULL DEFAULT 1, max_review_rounds INTEGER NOT NULL DEFAULT 2,
        draft_wait_ms INTEGER NOT NULL DEFAULT 15000, stall_timeout_ms INTEGER NOT NULL DEFAULT 600000,
        verify_commands_json TEXT NOT NULL DEFAULT '[]', auto_start_panes INTEGER NOT NULL DEFAULT 0,
        repo_config_trusted INTEGER NOT NULL DEFAULT 1, untrusted_repo_config_json TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE panes (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name TEXT NOT NULL, role TEXT NOT NULL, adapter_id TEXT NOT NULL,
        command TEXT, args_json TEXT, model TEXT, cwd TEXT, env_json TEXT, system_prompt TEXT,
        permission_scope TEXT NOT NULL DEFAULT 'workspace-write',
        auto_restart INTEGER NOT NULL DEFAULT 1, persistent INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE patrols (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL, interval_seconds INTEGER NOT NULL DEFAULT 60,
        command TEXT, url TEXT, target_pane_id TEXT,
        create_task_on_trigger INTEGER NOT NULL DEFAULT 1, wake_pane_on_trigger INTEGER NOT NULL DEFAULT 1,
        prompt_template TEXT, dedup_window_seconds INTEGER NOT NULL DEFAULT 600, timeout_ms INTEGER,
        last_run_at TEXT, last_output_hash TEXT, last_outcome TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO workspaces (id, name, repo_path, created_at, updated_at)
      VALUES ('ws_v2', 'V2 Workspace', '${repoDir.replace(/'/g, "''")}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
      INSERT INTO panes (id, workspace_id, name, role, adapter_id, sort_order, created_at, updated_at)
      VALUES ('pane_v2', 'ws_v2', 'Legacy Dev', 'dev', 'shell', 0, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
    `);
    legacy.close();

    // Open with openDaemonDatabase -> applies migrations v3 & v4
    const db1 = openDaemonDatabase(dbPath);
    expect(db1.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(3);
    expect(listSchemaMigrations(db1.db).map((m) => m.version)).toEqual(
      Array.from({ length: LATEST_SCHEMA_VERSION }, (_, i) => i + 1),
    );
    const watermark = db1.db.prepare('SELECT last_task_seq FROM workspaces WHERE id = ?');
    expect(watermark.get('ws_v2')?.last_task_seq).toBe(0);

    const paneCols = (
      db1.db.prepare('PRAGMA table_info(panes)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(paneCols).toContain('tab');

    const store1 = new DaemonStore(db1);
    const legacyPane = store1.getPane('pane_v2');
    expect(legacyPane?.name).toBe('Legacy Dev');
    expect(legacyPane?.tab).toBeUndefined();

    // Create pane with padded tab -> stored trimmed
    const createdPane = store1.createPane('ws_v2', {
      name: 'Ops Shell',
      role: 'custom',
      adapterId: 'shell',
      tab: '  Backend  ',
    })!;
    expect(createdPane.tab).toBe('Backend');
    expect(store1.getPane(createdPane.id)?.tab).toBe('Backend');
    expect(store1.listPanes('ws_v2').find((p) => p.id === createdPane.id)?.tab).toBe('Backend');

    // Update unrelated field -> preserves existing tab
    const renamed = store1.updatePane('ws_v2', createdPane.id, { name: 'Ops Primary' })!;
    expect(renamed.name).toBe('Ops Primary');
    expect(renamed.tab).toBe('Backend');

    // Update tab -> trimmed & persisted
    const retabbed = store1.updatePane('ws_v2', createdPane.id, { tab: '  Infra  ' })!;
    expect(retabbed.tab).toBe('Infra');

    // Update legacy pane to have a tab, then clear createdPane's tab with explicit null -> SQL NULL / undefined
    store1.updatePane('ws_v2', 'pane_v2', { tab: 'Core' });
    const cleared = store1.updatePane('ws_v2', createdPane.id, { tab: null })!;
    expect(cleared.tab).toBeUndefined();

    const rawNullRow = db1.db
      .prepare('SELECT tab FROM panes WHERE id = ?')
      .get(createdPane.id) as { tab: string | null };
    expect(rawNullRow.tab).toBeNull();

    // Sync to .24hours/workspace.json and verify export + load roundtrip
    const wsV2 = store1.getWorkspace('ws_v2')!;
    expect(store1.syncRepoWorkspaceConfig(wsV2, true)).toBe(true);
    const exportedJson = JSON.parse(
      readFileSync(join(repoDir, '.24hours', 'workspace.json'), 'utf8'),
    ) as { panes: Array<{ name: string; tab?: string }> };
    expect(exportedJson.panes.find((p) => p.name === 'Legacy Dev')?.tab).toBe('Core');
    expect(exportedJson.panes.find((p) => p.name === 'Ops Primary')?.tab).toBeUndefined();

    // Load .24hours/workspace.json with padded & blank tabs -> normalized cleanly on createWorkspace
    const repo2 = initTempGitRepo('main');
    mkdirSync(join(repo2, '.24hours'), { recursive: true });
    writeFileSync(
      join(repo2, '.24hours', 'workspace.json'),
      JSON.stringify({
        panes: [
          {
            name: 'API Dev',
            role: 'dev',
            adapterId: 'shell',
            tab: '  API  ',
            permissionScope: 'workspace-write',
            autoRestart: false,
            persistent: true,
            order: 0,
          },
          {
            name: 'Default Pane',
            role: 'review',
            adapterId: 'shell',
            tab: '   ',
            permissionScope: 'read-only',
            autoRestart: false,
            persistent: true,
            order: 1,
          },
        ],
      }),
      'utf8',
    );
    const loadedCfg = store1.loadRepoWorkspaceConfig(repo2);
    expect(loadedCfg?.panes?.[0]?.tab).toBe('API');
    expect(loadedCfg?.panes?.[1]?.tab).toBeUndefined();

    const wsFromRepo = store1.createWorkspace({ name: 'From Repo', repoPath: repo2 });
    expect(wsFromRepo.repoConfigTrusted).toBe(true); // tab is NOT an exec field
    expect(wsFromRepo.panes[0].tab).toBe('API');
    expect(wsFromRepo.panes[1].tab).toBeUndefined();

    db1.close();

    // Reopen from disk -> idempotent migration & persisted tab values intact
    const db2 = openDaemonDatabase(dbPath);
    expect(listSchemaMigrations(db2.db).map((m) => m.version)).toEqual(
      Array.from({ length: LATEST_SCHEMA_VERSION }, (_, i) => i + 1),
    );
    const store2 = new DaemonStore(db2);
    expect(store2.getPane('pane_v2')?.tab).toBe('Core');
    expect(store2.getPane(createdPane.id)?.tab).toBeUndefined();
    expect(store2.getWorkspace(wsFromRepo.id)?.panes[0]?.tab).toBe('API');
    db2.close();

    // Also verify REST API create/patch/null-clear for pane.tab
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-w2-api-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const wsRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'REST Tab WS',
        repoPath: repoDir,
        panes: [
          {
            name: 'Dev',
            role: 'dev',
            adapterId: 'shell',
            tab: '  Sprint 1  ',
            permissionScope: 'workspace-write',
            autoRestart: false,
            persistent: true,
            order: 0,
          },
        ],
      }),
    });
    expect(wsRes.status).toBe(201);
    const { workspace: restWs } = (await wsRes.json()) as { workspace: WorkspaceConfig };
    expect(restWs.panes[0].tab).toBe('Sprint 1');

    const createPaneRes = await fetch(`${daemon.url}${API_ROUTES.panes(restWs.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'QA',
        role: 'custom',
        adapterId: 'shell',
        tab: '  QA Group  ',
      }),
    });
    expect(createPaneRes.status).toBe(201);
    const { pane: qaPane } = (await createPaneRes.json()) as { pane: PaneConfig };
    expect(qaPane.tab).toBe('QA Group');

    const clearTabRes = await fetch(`${daemon.url}${API_ROUTES.pane(restWs.id, qaPane.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tab: null }),
    });
    expect(clearTabRes.status).toBe(200);
    const { pane: clearedQa } = (await clearTabRes.json()) as { pane: PaneConfig };
    expect(clearedQa.tab).toBeUndefined();
  });
});

describe('Wave 2: Draft Shield emitStatus throttling & precise expiry timer', () => {
  it('emits immediately on Draft Shield entry, throttles 20 rapid keystrokes within 100ms to <= 2 broadcasts, and emits once on expiry clearing draftProtectedUntil', async () => {
    const dataDir = makeTempDir('24h-w2-draft-');
    const repoDir = initTempGitRepo('main');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      silenceIdleMs: 5_000,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Draft Shield Throttle WS',
      repoPath: repoDir,
      draftWaitMs: 320,
      worktreeEnabled: false,
      panes: [
        {
          name: 'Shell',
          role: 'dev',
          adapterId: 'shell',
          command: '/bin/sh',
          args: ['-c', 'sleep 30'],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    const paneId = ws.panes[0].id;
    daemon.ptyManager.startPane(ws.id, paneId);

    // Pin explicit hook status `working` so PTY character echoes do not trigger extra `pty_activity` status flips
    const hookToken = daemon.ptyManager.getPaneHookToken(paneId)!;
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId,
      hookToken,
      event: 'PreToolUse',
      detail: 'typing test',
    });

    const wsUrl = daemon.url.replace(/^http/, 'ws') + API_ROUTES.WS;
    const { ws: client, events } = await connectWs(wsUrl);
    client.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws.id }));
    client.send(JSON.stringify({ type: 'pty:subscribe', paneId, includeBuffer: false }));

    // Wait for initial subscription status snapshot, then clear buffer before measuring keystroke burst
    await waitFor(
      () => events,
      (evs) => evs.some((e) => e.type === 'pty:status' && e.paneId === paneId),
    );
    events.length = 0;

    // Send a rapid burst of 20 human keystrokes within ~60ms (< 100ms)
    for (let i = 0; i < 20; i += 1) {
      client.send(JSON.stringify({ type: 'pty:input', paneId, data: 'a', fromHuman: true }));
      await new Promise((r) => setTimeout(r, 3));
    }

    // Wait briefly for server to process all 20 frames (still well before 320ms expiry)
    await new Promise((r) => setTimeout(r, 40));

    const burstStatuses = events.filter(
      (e): e is WsPtyStatusEvent => e.type === 'pty:status' && e.paneId === paneId,
    );
    // Entry broadcast fired immediately, and 19 subsequent rapid keystrokes were throttled!
    expect(burstStatuses.length).toBeGreaterThanOrEqual(1);
    expect(burstStatuses.length).toBeLessThanOrEqual(2);
    expect(burstStatuses[0].state.draftProtectedUntil).toBeTruthy();
    expect(Date.parse(burstStatuses[0].state.draftProtectedUntil!)).toBeGreaterThan(Date.now());

    const countBeforeExpiry = burstStatuses.length;

    // Wait for precise expiry timer (~320ms after last keystroke) to broadcast cleared draftProtectedUntil
    await waitFor(
      () =>
        events.filter(
          (e): e is WsPtyStatusEvent => e.type === 'pty:status' && e.paneId === paneId,
        ),
      (list) => list.length > countBeforeExpiry && list[list.length - 1].state.draftProtectedUntil === undefined,
      2_500,
    );

    // Wait a little longer to confirm expiry broadcast fires exactly once (no extra broadcasts)
    await new Promise((r) => setTimeout(r, 120));

    const allStatuses = events.filter(
      (e): e is WsPtyStatusEvent => e.type === 'pty:status' && e.paneId === paneId,
    );
    expect(allStatuses.length).toBe(countBeforeExpiry + 1);
    expect(allStatuses[allStatuses.length - 1].state.draftProtectedUntil).toBeUndefined();

    // Continuous typing past the 1000ms throttle interval emits a throttled refresh, and stopPane cleans up the timer
    daemon.store.updateWorkspace(ws.id, { draftWaitMs: 1_500 });
    events.length = 0;

    // Keystroke #1 -> immediate entry broadcast
    expect(daemon.ptyManager.writeInput(paneId, 'x', true)).toBe(true);
    await waitFor(
      () =>
        events.filter(
          (e): e is WsPtyStatusEvent => e.type === 'pty:status' && e.paneId === paneId,
        ),
      (list) => list.length === 1,
    );
    const firstProtectedUntil = (
      events.find((e): e is WsPtyStatusEvent => e.type === 'pty:status' && e.paneId === paneId)!
    ).state.draftProtectedUntil!;

    // Rapid follow-ups inside 1000ms -> throttled (still 1)
    for (let i = 0; i < 5; i += 1) {
      daemon.ptyManager.writeInput(paneId, 'y', true);
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(
      events.filter((e): e is WsPtyStatusEvent => e.type === 'pty:status' && e.paneId === paneId)
        .length,
    ).toBe(1);

    // After >= 1000ms while shield is still active -> next keystroke emits 2nd throttled status with extended deadline
    await new Promise((r) => setTimeout(r, 1_020));
    daemon.ptyManager.writeInput(paneId, 'z', true);
    await waitFor(
      () =>
        events.filter(
          (e): e is WsPtyStatusEvent => e.type === 'pty:status' && e.paneId === paneId,
        ),
      (list) => list.length === 2,
    );
    const extendedStatuses = events.filter(
      (e): e is WsPtyStatusEvent => e.type === 'pty:status' && e.paneId === paneId,
    );
    expect(Date.parse(extendedStatuses[1].state.draftProtectedUntil!)).toBeGreaterThan(
      Date.parse(firstProtectedUntil),
    );

    // Stopping the pane clears draftProtectedUntil and cancels pending draftShieldTimer cleanly
    const stopped = daemon.ptyManager.stopPane(ws.id, paneId);
    expect(stopped.status).toBe('exited');
    expect(stopped.draftProtectedUntil).toBeUndefined();

    client.close();
  }, 15_000);
});

describe('Wave 2: Live WS real-time sync for patrol:updated & alert:updated', () => {
  it('broadcasts patrol:updated (created, updated, deleted) and alert:updated (ack) strictly to workspace subscribers', async () => {
    const dataDir = makeTempDir('24h-w2-ws-');
    const repoDir1 = initTempGitRepo('main');
    const repoDir2 = initTempGitRepo('main');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws1 = daemon.store.createWorkspace({ name: 'WS One', repoPath: repoDir1 });
    const ws2 = daemon.store.createWorkspace({ name: 'WS Two', repoPath: repoDir2 });

    const wsUrl = daemon.url.replace(/^http/, 'ws') + API_ROUTES.WS;
    const { ws: sub1, events: events1 } = await connectWs(wsUrl);
    const { ws: sub2, events: events2 } = await connectWs(wsUrl);

    sub1.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws1.id }));
    sub2.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws2.id }));
    sub1.send(JSON.stringify({ type: 'ping', ts: 1 }));
    sub2.send(JSON.stringify({ type: 'ping', ts: 2 }));
    await waitFor(
      () => events1,
      (evs) => evs.some((e) => e.type === 'pong' && e.ts === 1),
    );
    await waitFor(
      () => events2,
      (evs) => evs.some((e) => e.type === 'pong' && e.ts === 2),
    );

    // 1. POST /patrols -> patrol:updated (action: 'created')
    const createPatrolRes = await fetch(`${daemon.url}${API_ROUTES.patrols(ws1.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'CI Watcher',
        kind: 'command',
        command: 'echo ok',
        intervalSeconds: 30,
      }),
    });
    expect(createPatrolRes.status).toBe(201);
    const { patrol: createdPatrol } = (await createPatrolRes.json()) as { patrol: PatrolConfig };

    await waitFor(
      () => events1,
      (evs) =>
        evs.some(
          (e) =>
            e.type === 'patrol:updated' &&
            e.patrolId === createdPatrol.id &&
            e.action === 'created',
        ),
    );
    const createdEv = events1.find(
      (e): e is WsPatrolUpdatedEvent =>
        e.type === 'patrol:updated' && e.patrolId === createdPatrol.id && e.action === 'created',
    )!;
    expect(isWsServerEvent(createdEv)).toBe(true);
    expect(createdEv.workspaceId).toBe(ws1.id);
    expect(createdEv.patrol?.name).toBe('CI Watcher');
    expect(createdEv.ts).toBeTruthy();

    // 2. PATCH /patrols/:pid -> patrol:updated (action: 'updated')
    const patchPatrolRes = await fetch(
      `${daemon.url}${API_ROUTES.patrol(ws1.id, createdPatrol.id)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false, name: 'CI Watcher Paused' }),
      },
    );
    expect(patchPatrolRes.status).toBe(200);

    await waitFor(
      () => events1,
      (evs) =>
        evs.some(
          (e) =>
            e.type === 'patrol:updated' &&
            e.patrolId === createdPatrol.id &&
            e.action === 'updated',
        ),
    );
    const updatedEv = events1.find(
      (e): e is WsPatrolUpdatedEvent =>
        e.type === 'patrol:updated' && e.patrolId === createdPatrol.id && e.action === 'updated',
    )!;
    expect(isWsServerEvent(updatedEv)).toBe(true);
    expect(updatedEv.patrol?.enabled).toBe(false);
    expect(updatedEv.patrol?.name).toBe('CI Watcher Paused');

    // 3. DELETE /patrols/:pid -> patrol:updated (action: 'deleted')
    const deletePatrolRes = await fetch(
      `${daemon.url}${API_ROUTES.patrol(ws1.id, createdPatrol.id)}`,
      {
        method: 'DELETE',
      },
    );
    expect(deletePatrolRes.status).toBe(200);

    await waitFor(
      () => events1,
      (evs) =>
        evs.some(
          (e) =>
            e.type === 'patrol:updated' &&
            e.patrolId === createdPatrol.id &&
            e.action === 'deleted',
        ),
    );
    const deletedEv = events1.find(
      (e): e is WsPatrolUpdatedEvent =>
        e.type === 'patrol:updated' && e.patrolId === createdPatrol.id && e.action === 'deleted',
    )!;
    expect(isWsServerEvent(deletedEv)).toBe(true);
    expect(deletedEv.patrol).toBeUndefined();

    // 4. POST /alerts/:aid/ack -> alert:updated
    const alert = daemon.store.createAlert({
      workspaceId: ws1.id,
      kind: 'pane_stalled',
      severity: 'warning',
      title: 'Dev stalled',
      message: 'No output for 60s',
      paneId: ws1.panes[0].id,
    });
    expect(alert.acknowledged).toBe(false);

    const ackRes = await fetch(`${daemon.url}${API_ROUTES.alertAck(ws1.id, alert.id)}`, {
      method: 'POST',
    });
    expect(ackRes.status).toBe(200);
    const { alert: ackedAlert } = (await ackRes.json()) as { alert: Alert };
    expect(ackedAlert.acknowledged).toBe(true);

    await waitFor(
      () => events1,
      (evs) => evs.some((e) => e.type === 'alert:updated' && e.alert.id === alert.id),
    );
    const alertUpdatedEv = events1.find(
      (e): e is WsAlertUpdatedEvent => e.type === 'alert:updated' && e.alert.id === alert.id,
    )!;
    expect(isWsServerEvent(alertUpdatedEv)).toBe(true);
    expect(alertUpdatedEv.workspaceId).toBe(ws1.id);
    expect(alertUpdatedEv.alert.acknowledged).toBe(true);
    expect(alertUpdatedEv.alert.acknowledgedAt).toBeTruthy();

    // Workspace isolation: sub2 (subscribed only to ws2) MUST NOT receive ws1 patrol/alert events
    expect(events2.some((e) => e.type === 'patrol:updated' || e.type === 'alert:updated')).toBe(
      false,
    );

    sub1.close();
    sub2.close();
  });
});
