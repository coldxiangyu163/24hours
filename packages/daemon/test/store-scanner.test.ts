import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CLI_ADAPTERS, type AlertKind } from '@24hours/shared';
import {
  CliScanner,
  DaemonStore,
  buildSearchDirectories,
  buildShellSpawnSpec,
  ensureCliShim,
  mergeEnvWithPrependedPath,
  openDaemonDatabase,
  resolveExecutablePath,
  resolvePtySpawnCommand,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite DaemonStore CRUD & persistence', () => {
  it('persists all 8 tables across reopen in WAL mode and enforces 5-state Kanban + archived', () => {
    const dir = makeTempDir('24h-store-');
    const dbPath = join(dir, 'state.db');
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir, { recursive: true });

    const db1 = openDaemonDatabase(dbPath);
    const store1 = new DaemonStore(db1);

    const ws = store1.createWorkspace({
      name: 'Demo Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      maxReviewRounds: 2,
      draftWaitMs: 5000,
    });
    expect(ws.panes).toHaveLength(3);
    expect(ws.panes.map((p) => p.role)).toEqual(['dev', 'review', 'advisor']);

    const customPane = store1.createPane(ws.id, {
      name: 'Ops',
      role: 'custom',
      adapterId: 'shell',
    });
    expect(customPane?.role).toBe('custom');

    const task = store1.createTask(ws.id, {
      title: 'Add health metrics',
      description: 'Expose metrics endpoint',
      priority: 'high',
      labels: ['backend'],
    })!;
    expect(task.status).toBe('inbox');
    expect(task.archived).toBe(false);

    const moved = store1.updateTask(ws.id, task.id, {
      status: 'active',
      assignedPaneId: ws.panes[0].id,
    })!;
    expect(moved.status).toBe('active');

    const events = store1.listTaskEvents(task.id);
    expect(events.map((e) => e.type)).toEqual(['created', 'status_changed', 'assigned']);

    const archived = store1.updateTask(ws.id, task.id, { status: 'done', archived: true })!;
    expect(archived.archived).toBe(true);
    expect(store1.listTasks(ws.id)).toHaveLength(0);
    expect(store1.listTasks(ws.id, { includeArchived: true })).toHaveLength(1);

    const handoff = store1.createHandoff({
      workspaceId: ws.id,
      taskId: task.id,
      fromPaneId: ws.panes[0].id,
      fromRole: 'dev',
      toPaneId: ws.panes[1].id,
      toRole: 'review',
      kind: 'review_request',
      message: 'Please review changes',
    });
    expect(handoff.deliveryStatus).toBe('queued');

    const patrol = store1.createPatrol(ws.id, {
      name: 'Check status',
      kind: 'command',
      command: 'echo ok',
      intervalSeconds: 30,
    })!;
    const run = store1.addPatrolRun({
      patrolId: patrol.id,
      workspaceId: ws.id,
      outcome: 'quiet',
      durationMs: 12,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    });
    expect(run.outcome).toBe('quiet');

    const alert = store1.createAlert({
      workspaceId: ws.id,
      kind: 'pane_stalled',
      severity: 'warning',
      title: 'Dev stalled',
      message: 'No output',
      paneId: ws.panes[0].id,
    });
    expect(alert.acknowledged).toBe(false);
    const acked = store1.acknowledgeAlert(ws.id, alert.id)!;
    expect(acked.acknowledged).toBe(true);
    expect(acked.acknowledgedAt).toBeTruthy();

    db1.close();

    // Reopen database from disk and verify persistence
    const db2 = openDaemonDatabase(dbPath);
    const store2 = new DaemonStore(db2);
    const reloadedWs = store2.getWorkspace(ws.id)!;
    expect(reloadedWs.name).toBe('Demo Repo');
    expect(reloadedWs.panes).toHaveLength(4);
    expect(store2.listTasks(ws.id, { includeArchived: true })).toHaveLength(1);
    expect(store2.listHandoffs(ws.id)).toHaveLength(1);
    expect(store2.listPatrols(ws.id)).toHaveLength(1);
    expect(store2.listPatrolRuns(ws.id)).toHaveLength(1);
    expect(store2.listAlerts(ws.id)[0]?.acknowledged).toBe(true);

    // Cascade delete workspace
    expect(store2.deleteWorkspace(ws.id)).toBe(true);
    expect(store2.getWorkspace(ws.id)).toBeUndefined();
    expect(store2.listTasks(ws.id, { includeArchived: true })).toHaveLength(0);
    expect(store2.listAlerts(ws.id)).toHaveLength(0);
    db2.close();
  });

  it('advances the workspace revision for pane CRUD within one tick and across clock rollback', () => {
    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-02T00:00:00.000Z'));
    try {
      const workspace = store.createWorkspace({ name: 'Versioned', repoPath: makeTempDir('24h-versioned-'), panes: [] });
      let previous = Date.parse(workspace.updatedAt);
      const readNext = () => {
        const updated = store.getWorkspace(workspace.id)!;
        expect(Date.parse(updated.updatedAt)).toBeGreaterThan(previous);
        previous = Date.parse(updated.updatedAt);
        return updated;
      };

      const pane = store.createPane(workspace.id, { name: 'Initial pane', role: 'dev', adapterId: 'shell' })!;
      expect(readNext().panes).toEqual([pane]);
      store.updatePane(workspace.id, pane.id, { name: 'Renamed pane' });
      expect(readNext().panes).toMatchObject([{ name: 'Renamed pane' }]);

      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      store.updateWorkspace(workspace.id, { name: 'Renamed workspace' });
      expect(readNext().name).toBe('Renamed workspace');
      store.setWorkspaceRepoConfigTrust(workspace.id, false);
      expect(readNext().repoConfigTrusted).toBe(false);

      expect(store.deletePane(workspace.id, pane.id)).toBe(true);
      const afterDelete = readNext();
      expect(afterDelete.panes).toEqual([]);
      expect(store.updatePane(workspace.id, pane.id, { name: 'Missing' })).toBeUndefined();
      expect(store.deletePane(workspace.id, pane.id)).toBe(false);
      expect(store.getWorkspace(workspace.id)?.updatedAt).toBe(afterDelete.updatedAt);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('advances the parent config revision for patrol CRUD and leaves it stable on patrol runs', () => {
    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-02T00:00:00.000Z'));
    try {
      const workspace = store.createWorkspace({ name: 'Patrol workspace', repoPath: makeTempDir('24h-patrol-version-'), panes: [] });
      const patrol = store.createPatrol(workspace.id, {
        name: 'Repo check', kind: 'command', command: 'echo ok', intervalSeconds: 60,
      })!;
      const afterCreate = store.getWorkspace(workspace.id)!;
      expect(Date.parse(afterCreate.updatedAt)).toBeGreaterThan(Date.parse(workspace.updatedAt));
      store.updatePatrol(workspace.id, patrol.id, { enabled: false });
      const afterUpdate = store.getWorkspace(workspace.id)!;
      expect(Date.parse(afterUpdate.updatedAt)).toBeGreaterThan(Date.parse(afterCreate.updatedAt));
      expect(afterUpdate.patrols).toMatchObject([{ id: patrol.id, enabled: false }]);
      store.updatePatrolLastRun(patrol.id, { lastRunAt: new Date().toISOString(), lastOutcome: 'quiet' });
      expect(store.getWorkspace(workspace.id)?.updatedAt).toBe(afterUpdate.updatedAt);
      expect(store.deletePatrol(workspace.id, patrol.id)).toBe(true);
      const afterDelete = store.getWorkspace(workspace.id)!;
      expect(Date.parse(afterDelete.updatedAt)).toBeGreaterThan(Date.parse(afterUpdate.updatedAt));
      expect(afterDelete.patrols).toEqual([]);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('guards untrusted .24hours/workspace.json executable fields until explicitly trusted and only syncs back when opted in', () => {
    const dir = makeTempDir('24h-wsjson-');
    const repoDir = join(dir, 'repo');
    const cfgDir = join(repoDir, '.24hours');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, 'workspace.json'),
      JSON.stringify({
        defaultBranch: 'develop',
        maxReviewRounds: 3,
        verifyCommands: [{ id: 'v1', name: 'Echo', command: 'echo ok' }],
      }),
      'utf8',
    );

    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);

    // Without explicit trust, non-executable defaults load while verifyCommands are blocked
    const untrustedWs = store.createWorkspace({
      name: 'Untrusted Repo',
      repoPath: repoDir,
    });
    expect(untrustedWs.defaultBranch).toBe('develop');
    expect(untrustedWs.maxReviewRounds).toBe(3);
    expect(untrustedWs.verifyCommands).toHaveLength(0);
    expect(untrustedWs.repoConfigTrusted).toBe(false);
    expect(untrustedWs.untrustedRepoConfigSummary?.hasVerifyCommands).toBe(true);

    // Explicit trust applies verifyCommands and allows opt-in sync back
    const trustedResult = store.setWorkspaceRepoConfigTrust(untrustedWs.id, true)!;
    expect(trustedResult.workspace.repoConfigTrusted).toBe(true);
    expect(trustedResult.workspace.untrustedRepoConfigSummary).toBeNull();
    expect(trustedResult.workspace.verifyCommands).toHaveLength(1);

    store.updateWorkspace(untrustedWs.id, { maxReviewRounds: 4 });
    const synced = JSON.parse(readFileSync(join(cfgDir, 'workspace.json'), 'utf8')) as {
      maxReviewRounds: number;
    };
    expect(synced.maxReviewRounds).toBe(4);

    // Creating with trustRepoConfig: true applies verifyCommands immediately
    const preTrusted = store.createWorkspace({
      name: 'Trusted Repo',
      repoPath: repoDir,
      trustRepoConfig: true,
    });
    expect(preTrusted.repoConfigTrusted).toBe(true);
    expect(preTrusted.verifyCommands).toHaveLength(1);

    // Repo without .24hours/workspace.json is NOT polluted on create/update
    const cleanRepo = join(dir, 'clean-repo');
    mkdirSync(cleanRepo, { recursive: true });
    const cleanWs = store.createWorkspace({ name: 'Clean', repoPath: cleanRepo });
    store.updateWorkspace(cleanWs.id, { draftWaitMs: 9000 });
    expect(existsSync(join(cleanRepo, '.24hours', 'workspace.json'))).toBe(false);

    db.close();
  });
});

describe('SQLite DaemonStore task alerts', () => {
  function createFixture(store: DaemonStore) {
    const workspace = store.createWorkspace({ name: 'Source', repoPath: makeTempDir('24h-alerts-') });
    const task = store.createTask(workspace.id, { title: 'Task with alerts' })!;
    const createAlert = (
      kind: AlertKind,
      scope: { workspaceId?: string; taskId?: string; paneId?: string } = { taskId: task.id },
    ) =>
      store.createAlert({
        workspaceId: workspace.id,
        kind,
        severity: 'warning',
        title: 'Task alert',
        message: 'Task requires attention',
        ...scope,
      });
    return { workspace, task, createAlert };
  }

  it('acknowledges only unread alerts for the requested workspace, task, and kinds', () => {
    const db = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(db);
      const { workspace, task, createAlert } = createFixture(store);
      const otherWorkspace = store.createWorkspace({
        name: 'Other workspace',
        repoPath: makeTempDir('24h-alerts-'),
      });
      const otherTask = store.createTask(workspace.id, { title: 'Other task' })!;
      const escalated = createAlert('review_escalated');
      const ready = createAlert('merge_ready');
      const failed = createAlert('verify_failed');
      const alreadyRead = createAlert('merge_ready');
      const otherTaskAlert = createAlert('merge_ready', { taskId: otherTask.id });
      const otherWorkspaceAlert = createAlert('merge_ready', {
        workspaceId: otherWorkspace.id,
        taskId: task.id,
      });
      const paneOnly = createAlert('merge_ready', { paneId: workspace.panes[0].id });
      const existingTimestamp = '2000-01-01T00:00:00.000Z';
      db.db
        .prepare('UPDATE alerts SET acknowledged = 1, acknowledged_at = ? WHERE id = ?')
        .run(existingTimestamp, alreadyRead.id);

      expect(store.acknowledgeAlertsByTask(workspace.id, task.id, [])).toEqual([]);
      expect(store.getAlert(ready.id)).toEqual(ready);
      expect(store.acknowledgeAlertsByTask(workspace.id, 'missing-task')).toEqual([]);

      const kinds = ['review_escalated', 'merge_ready'] as const;
      const acknowledged = store.acknowledgeAlertsByTask(workspace.id, task.id, kinds);
      expect(acknowledged.map((alert) => alert.id).sort()).toEqual([escalated.id, ready.id].sort());
      const timestamp = acknowledged[0]?.acknowledgedAt;
      expect(timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      for (const alert of acknowledged) {
        expect(alert).toMatchObject({ acknowledged: true, acknowledgedAt: timestamp });
      }
      expect(store.acknowledgeAlertsByTask(workspace.id, task.id, kinds)).toEqual([]);

      expect(store.acknowledgeAlertsByTask(workspace.id, task.id)).toEqual([
        { ...failed, acknowledged: true, acknowledgedAt: expect.any(String) },
      ]);
      expect(store.acknowledgeAlertsByTask(workspace.id, task.id)).toEqual([]);
      expect(store.getAlert(alreadyRead.id)?.acknowledgedAt).toBe(existingTimestamp);
      for (const alert of [otherTaskAlert, otherWorkspaceAlert, paneOnly]) {
        expect(store.getAlert(alert.id)).toEqual(alert);
      }
    } finally {
      db.close();
    }
  });

  it('acknowledges every alert kind only when task deletion succeeds', () => {
    const db = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(db);
      const { workspace, task, createAlert } = createFixture(store);
      const ready = createAlert('merge_ready');
      const failed = createAlert('verify_failed');
      const taskRef = `#${task.seq}`;

      store.updateTask(workspace.id, task.id, { status: 'done', archived: true });
      expect(store.getAlert(ready.id)).toEqual(ready);

      db.db.exec(`CREATE TRIGGER ignore_task_delete BEFORE DELETE ON tasks
        BEGIN SELECT RAISE(IGNORE); END`);
      expect(store.deleteTaskWithAlerts(workspace.id, taskRef)).toEqual({
        deleted: false,
        acknowledgedAlerts: [],
      });
      expect(store.getTask(task.id)).toBeDefined();
      expect(store.getAlert(ready.id)).toEqual(ready);
      expect(store.getAlert(failed.id)).toEqual(failed);
      db.db.exec('DROP TRIGGER ignore_task_delete');

      const result = store.deleteTaskWithAlerts(workspace.id, taskRef);
      expect(result.deleted).toBe(true);
      expect(result.acknowledgedAlerts.map((alert) => alert.id).sort()).toEqual(
        [ready.id, failed.id].sort(),
      );
      expect(store.getTask(task.id)).toBeUndefined();
      for (const alert of result.acknowledgedAlerts) {
        expect(alert.acknowledged).toBe(true);
        expect(store.getAlert(alert.id)).toEqual(alert);
      }
      expect(store.deleteTaskWithAlerts(workspace.id, taskRef)).toEqual({
        deleted: false,
        acknowledgedAlerts: [],
      });
      expect(store.deleteTask(workspace.id, taskRef)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('commits source alert acknowledgements with transfer and rolls them back on failed deletion', () => {
    const db = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(db);
      const { workspace, task, createAlert } = createFixture(store);
      const target = store.createWorkspace({ name: 'Target', repoPath: makeTempDir('24h-alerts-') });
      const escalated = createAlert('review_escalated');
      const failed = createAlert('verify_failed');

      db.db.exec(`CREATE TRIGGER reject_task_delete BEFORE DELETE ON tasks
        BEGIN SELECT RAISE(ABORT, 'cannot delete source'); END`);
      expect(() => store.transferTask(workspace, task, target.id)).toThrow('cannot delete source');
      expect(store.getTask(task.id)).toEqual(task);
      expect(store.listTasks(target.id)).toEqual([]);
      expect(store.getAlert(escalated.id)).toEqual(escalated);
      expect(store.getAlert(failed.id)).toEqual(failed);
      db.db.exec('DROP TRIGGER reject_task_delete');

      expect(store.transferTask(workspace, task, target.id)).toMatchObject({
        source: { id: task.id },
        task: { workspaceId: target.id, title: task.title },
        acknowledgedAlerts: expect.arrayContaining([
          expect.objectContaining({ id: escalated.id, acknowledged: true }),
          expect.objectContaining({ id: failed.id, acknowledged: true }),
        ]),
      });
      expect(store.getTask(task.id)).toBeUndefined();
      for (const alert of [escalated, failed]) {
        expect(store.getAlert(alert.id)).toMatchObject({
          workspaceId: workspace.id,
          taskId: task.id,
          acknowledged: true,
        });
      }
      expect(store.listAlerts(target.id)).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe('Cross-platform CLI scanner & 24h CLI shim', () => {
  it('builds platform-specific search directories for Linux, macOS, and Windows', () => {
    const linuxDirs = buildSearchDirectories('linux', { PATH: '/custom/bin' }, '/home/alice');
    expect(linuxDirs).toContain('/custom/bin');
    expect(linuxDirs).toContain('/home/alice/.local/bin');
    expect(linuxDirs).toContain('/home/alice/.local/share/mise/shims');

    const macDirs = buildSearchDirectories('darwin', { PATH: '' }, '/Users/alice');
    expect(macDirs).toContain('/opt/homebrew/bin');

    const winDirs = buildSearchDirectories(
      'win32',
      {
        Path: 'C:\\Tools\\bin;D:\\Custom Tools',
        APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      },
      'C:\\Users\\alice',
    );
    expect(winDirs).toContain('C:\\Tools\\bin');
    expect(winDirs).toContain('D:\\Custom Tools');
    expect(winDirs).toContain('C:\\Users\\alice\\AppData\\Roaming\\npm');
    expect(winDirs).toContain('C:\\Users\\alice\\.local\\bin');
  });

  it(
    'resolves local executables via pure Node fs and probes all DEFAULT_CLI_ADAPTERS with caching',
    async () => {
      const binDir = makeTempDir('24h-bin-');
      const fakeBin = join(binDir, 'fake-agent-cli');
      writeFileSync(fakeBin, '#!/bin/sh\necho "fake-agent 1.2.3"\n', 'utf8');
      chmodSync(fakeBin, 0o755);

      const found = resolveExecutablePath('fake-agent-cli', {
        platform: 'linux',
        searchDirs: [binDir],
      });
      expect(found).toBe(fakeBin);

      const scanner = new CliScanner({ cacheTtlMs: 30_000, probeTimeoutMs: 1_500 });
      const first = await scanner.scan();
      expect(first).toHaveLength(Object.keys(DEFAULT_CLI_ADAPTERS).length);
      const shellAdapter = first.find((a) => a.id === 'shell');
      expect(shellAdapter?.available).toBe(true);
      expect(shellAdapter?.detected).toBe(true);
      expect(shellAdapter?.resolvedPath).toBeTruthy();

      // Cached call returns identical reference
      const second = await scanner.scan();
      expect(second).toBe(first);

      // Refresh bypasses cache
      const refreshed = await scanner.scan({ refresh: true });
      expect(refreshed).not.toBe(first);
    },
    15_000,
  );

  it('generates POSIX 24h (0755) and Windows 24h.cmd shims with ELECTRON_RUN_AS_NODE and batch escaping', () => {
    const dataDir = makeTempDir('24h-shim-');
    const cliEntry = join(dataDir, '100%_cli.js');
    writeFileSync(cliEntry, 'console.log("ok");\n', 'utf8');

    const electronShim = ensureCliShim(dataDir, cliEntry, {
      isElectron: true,
      execPath: 'C:\\Program Files\\24hours%App\\electron.exe',
    });
    const posixText = readFileSync(electronShim.posixShimPath, 'utf8');
    const winText = readFileSync(electronShim.windowsShimPath, 'utf8');

    expect(posixText).toContain('export ELECTRON_RUN_AS_NODE=1');
    expect(posixText).toContain('C:\\Program Files\\24hours%App\\electron.exe');
    expect(winText).toContain('set "ELECTRON_RUN_AS_NODE=1"');
    expect(winText).toContain('"C:\\Program Files\\24hours%%App\\electron.exe"');
    expect(winText).toContain('100%%_cli.js');
    if (process.platform !== 'win32') {
      const mode = statSync(electronShim.posixShimPath).mode & 0o777;
      expect(mode & 0o111).toBeGreaterThan(0);
    }
  });

  it('handles Windows ConPTY .cmd/.bat wrapping, verbatim cmd.exe shell args, and case-insensitive Path merging', () => {
    const wrapped = resolvePtySpawnCommand(
      'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\claude.cmd',
      ['--model', 'claude-sonnet-4-6', '--append-system-prompt', 'You are Dev'],
      'win32',
      { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' },
    );
    expect(wrapped.file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(wrapped.args).toBe(
      '/d /s /c ""C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\claude.cmd" --model claude-sonnet-4-6 --append-system-prompt "You are Dev""',
    );

    const directExe = resolvePtySpawnCommand('C:\\Program Files\\Git\\bin\\bash.exe', ['-l'], 'win32');
    expect(directExe.file).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
    expect(directExe.args).toEqual(['-l']);

    const winShell = buildShellSpawnSpec('node -e "console.log(1)"', 'win32', {
      COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
    });
    expect(winShell).toEqual({
      shell: 'C:\\Windows\\System32\\cmd.exe',
      shellArgs: ['/d', '/s', '/c', '"node -e "console.log(1)""'],
      windowsVerbatimArguments: true,
    });

    const mergedWin = mergeEnvWithPrependedPath(
      { Path: 'C:\\Windows\\System32', ComSpec: 'cmd.exe' },
      [{ PATH: 'C:\\Custom\\Bin;C:\\Windows\\System32' }, { path: 'D:\\Pane\\Bin' }],
      'C:\\Users\\alice\\AppData\\Local\\24hours\\bin',
      'win32',
    );
    const pathKeys = Object.keys(mergedWin).filter((k) => k.toLowerCase() === 'path');
    expect(pathKeys).toEqual(['Path']);
    expect(mergedWin.Path).toBe('C:\\Users\\alice\\AppData\\Local\\24hours\\bin;D:\\Pane\\Bin');
  });
});
