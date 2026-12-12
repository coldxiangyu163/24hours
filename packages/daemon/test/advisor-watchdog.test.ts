import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  BRACKETED_PASTE,
  DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
  DEFAULT_ADVISOR_WATCHDOG_ENABLED,
  DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  DEFAULT_ADVISOR_WATCHDOG_MAX_INEFFECTIVE_WAKES,
  type Alert,
  type WorkspaceConfig,
  type WsServerEvent,
} from '@24hours/shared';
import {
  ADVISOR_WATCHDOG_MESSAGE_PREFIX,
  AdvisorWatchdog,
  DaemonStore,
  LATEST_SCHEMA_VERSION,
  getAdvisorWatchdogEscalationAlertFingerprint,
  getPanePermissionAlertFingerprint,
  listSchemaMigrations,
  openDaemonDatabase,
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

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(dir, 'README.md'), '# Watchdog Test Repo\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'initial commit']);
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

function makeQuietNodePane(name: string, role: 'advisor' | 'dev' | 'review', order: number) {
  return {
    name,
    role,
    adapterId: 'shell',
    command: process.execPath,
    args: ['-e', 'process.stdin.resume(); setInterval(() => {}, 60000);'],
    permissionScope: role === 'dev' ? ('workspace-write' as const) : ('read-only' as const),
    autoRestart: false,
    persistent: false,
    order,
  };
}

afterEach(async () => {
  while (handles.length > 0) {
    const handle = handles.pop()!;
    await handle.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Task #27: Guarded Advisor idle auto-wake watchdog', () => {
  it('migrates SQLite v12 -> v13 cleanly without losing existing workspaces and applies safe defaults', () => {
    const root = createTempDir('24h-t27-v13-');
    const repoDir = join(root, 'repo');
    initGitRepo(repoDir);

    const dbPath = join(root, 'v12-legacy.db');
    const seedDb = openDaemonDatabase(dbPath);
    seedDb.db.exec(`
      ALTER TABLE workspaces DROP COLUMN advisor_watchdog_enabled;
      ALTER TABLE workspaces DROP COLUMN advisor_watchdog_enabled_source;
      ALTER TABLE workspaces DROP COLUMN advisor_watchdog_interval_seconds;
      ALTER TABLE workspaces DROP COLUMN advisor_watchdog_cooldown_seconds;
      DELETE FROM schema_migrations WHERE version >= 13;
      UPDATE meta SET value = '12' WHERE key = 'schema_version';
    `);
    const now = new Date().toISOString();
    seedDb.db
      .prepare(
        `INSERT INTO workspaces (
          id, name, repo_path, default_branch, worktree_enabled,
          worktree_link_paths_json, worktree_setup_command, worktree_setup_command_source, short_tmp_dir_enabled,
          block_git_push, block_git_push_source, max_review_rounds, review_mode, merge_authority,
          draft_wait_ms, stall_timeout_ms, verify_commands_json, auto_start_panes,
          repo_config_trusted, created_at, updated_at
        ) VALUES (?, ?, ?, 'main', 1, '[]', NULL, 'default', 1, 1, 'default', 2, 'single', 'human', 15000, 600000, '[]', 0, 1, ?, ?)`,
      )
      .run('ws_v12', 'Legacy V12 Workspace', repoDir, now, now);
    seedDb.close();

    const migrated = openDaemonDatabase(dbPath);
    try {
      expect(migrated.schemaVersion).toBeGreaterThanOrEqual(13);
      expect(migrated.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(
        listSchemaMigrations(migrated.db).some(
          (m) => m.version === 13 && m.name === 'workspace_advisor_watchdog',
        ),
      ).toBe(true);

      const store = new DaemonStore(migrated);
      const ws = store.getWorkspace('ws_v12')!;
      expect(ws.name).toBe('Legacy V12 Workspace');
      expect(ws.advisorWatchdogEnabled).toBe(DEFAULT_ADVISOR_WATCHDOG_ENABLED);
      expect(ws.advisorWatchdogIntervalSeconds).toBe(DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS);
      expect(ws.advisorWatchdogCooldownSeconds).toBe(DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS);

      const row = migrated.db
        .prepare('SELECT advisor_watchdog_enabled_source FROM workspaces WHERE id = ?')
        .get('ws_v12') as { advisor_watchdog_enabled_source: string };
      expect(row.advisor_watchdog_enabled_source).toBe('default');
    } finally {
      migrated.close();
    }
  });

  it('enables advisorWatchdogEnabled by default for plain workspaces while honoring .24hours/workspace.json opt-out', async () => {
    const root = createTempDir('24h-t51-default-');
    const plainRepo = join(root, 'plain-repo');
    const optOutRepo = join(root, 'optout-repo');
    const dataDir = join(root, 'data');
    initGitRepo(plainRepo);
    initGitRepo(optOutRepo);

    mkdirSync(join(optOutRepo, '.24hours'), { recursive: true });
    writeFileSync(
      join(optOutRepo, '.24hours', 'workspace.json'),
      JSON.stringify({ advisorWatchdogEnabled: false }, null, 2),
      'utf8',
    );

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: true,
    });
    handles.push(daemon);

    const plainRes = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Plain Default Repo', repoPath: plainRepo }),
    });
    expect(plainRes.status).toBe(201);
    const plainWs = ((await plainRes.json()) as { workspace: WorkspaceConfig }).workspace;
    expect(plainWs.advisorWatchdogEnabled).toBe(true);
    expect(daemon.advisorWatchdog.hasTimer(plainWs.id)).toBe(true);

    const optOutRes = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'OptOut Repo', repoPath: optOutRepo }),
    });
    expect(optOutRes.status).toBe(201);
    const optOutWs = ((await optOutRes.json()) as { workspace: WorkspaceConfig }).workspace;
    expect(optOutWs.repoConfigTrusted).toBe(true);
    expect(optOutWs.advisorWatchdogEnabled).toBe(false);
    expect(daemon.advisorWatchdog.hasTimer(optOutWs.id)).toBe(false);
  });

  it('omits inherited default/local enabled advisorWatchdogEnabled from synced .24hours/workspace.json so removing and re-adding stays trusted and enabled', async () => {
    const root = createTempDir('24h-t51-resync-');
    const repoDir = join(root, 'synced-repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    mkdirSync(join(repoDir, '.24hours'), { recursive: true });
    writeFileSync(
      join(repoDir, '.24hours', 'workspace.json'),
      JSON.stringify({ defaultBranch: 'main' }, null, 2),
      'utf8',
    );

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: true,
    });
    handles.push(daemon);

    // 1. Register repo with untracked benign {"defaultBranch":"main"} -> trusted, watchdog ON by default, sync runs
    const benignPanes = [
      {
        name: 'Advisor',
        role: 'advisor' as const,
        adapterId: 'shell' as const,
        permissionScope: 'workspace-write' as const,
        autoRestart: false,
        persistent: true,
        order: 0,
      },
      {
        name: 'Dev',
        role: 'dev' as const,
        adapterId: 'shell' as const,
        permissionScope: 'workspace-write' as const,
        autoRestart: false,
        persistent: true,
        order: 1,
      },
    ];
    const firstCreateRes = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Synced Repo', repoPath: repoDir, panes: benignPanes }),
    });
    expect(firstCreateRes.status).toBe(201);
    const firstWs = ((await firstCreateRes.json()) as { workspace: WorkspaceConfig }).workspace;
    expect(firstWs.repoConfigTrusted).toBe(true);
    expect(firstWs.advisorWatchdogEnabled).toBe(true);
    expect(daemon.advisorWatchdog.hasTimer(firstWs.id)).toBe(true);

    // Synced .24hours/workspace.json MUST omit advisorWatchdogEnabled when inherited from default
    const syncedJsonAfterCreate = JSON.parse(
      readFileSync(join(repoDir, '.24hours', 'workspace.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect('advisorWatchdogEnabled' in syncedJsonAfterCreate).toBe(false);

    // 2. Remove workspace and re-add same repo -> MUST remain trusted & watchdog enabled with scheduled timer
    const deleteRes = await fetch(`${daemon.url}/api/workspaces/${firstWs.id}`, { method: 'DELETE' });
    expect(deleteRes.status).toBe(200);
    expect(daemon.advisorWatchdog.hasTimer(firstWs.id)).toBe(false);

    const reAddRes = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Synced Repo Re-Added', repoPath: repoDir }),
    });
    expect(reAddRes.status).toBe(201);
    const reAddedWs = ((await reAddRes.json()) as { workspace: WorkspaceConfig }).workspace;
    expect(reAddedWs.repoConfigTrusted).toBe(true);
    expect(reAddedWs.untrustedRepoConfigSummary).toBeNull();
    expect(reAddedWs.advisorWatchdogEnabled).toBe(true);
    expect(daemon.advisorWatchdog.hasTimer(reAddedWs.id)).toBe(true);

    // 3. Explicit local PATCH { advisorWatchdogEnabled: true } still omits the field on sync, whereas false serializes opt-out
    await fetch(`${daemon.url}/api/workspaces/${reAddedWs.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ advisorWatchdogEnabled: true }),
    });
    const syncedAfterLocalEnable = JSON.parse(
      readFileSync(join(repoDir, '.24hours', 'workspace.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect('advisorWatchdogEnabled' in syncedAfterLocalEnable).toBe(false);

    await fetch(`${daemon.url}/api/workspaces/${reAddedWs.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ advisorWatchdogEnabled: false }),
    });
    const syncedAfterDisable = JSON.parse(
      readFileSync(join(repoDir, '.24hours', 'workspace.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(syncedAfterDisable.advisorWatchdogEnabled).toBe(false);
  });

  it('blocks untrusted .24hours/workspace.json from silently enabling advisorWatchdogEnabled and tracks repo_trust vs local provenance', async () => {
    const root = createTempDir('24h-t27-trust-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    mkdirSync(join(repoDir, '.24hours'), { recursive: true });
    writeFileSync(
      join(repoDir, '.24hours', 'workspace.json'),
      JSON.stringify(
        {
          advisorWatchdogEnabled: true,
          advisorWatchdogIntervalSeconds: 45,
          advisorWatchdogCooldownSeconds: 180,
        },
        null,
        2,
      ),
      'utf8',
    );

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: true,
    });
    handles.push(daemon);

    // 1. Untrusted creation MUST keep advisorWatchdogEnabled=false & schedule zero timers
    const createRes = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Untrusted Watchdog Repo', repoPath: repoDir }),
    });
    expect(createRes.status).toBe(201);
    const created = ((await createRes.json()) as { workspace: WorkspaceConfig }).workspace;
    expect(created.repoConfigTrusted).toBe(false);
    expect(created.untrustedRepoConfigSummary?.enablesAdvisorWatchdog).toBe(true);
    expect(created.advisorWatchdogEnabled).toBe(false);
    expect(created.advisorWatchdogIntervalSeconds).toBe(45);
    expect(created.advisorWatchdogCooldownSeconds).toBe(180);
    expect(daemon.advisorWatchdog.hasTimer(created.id)).toBe(false);

    // 2. Trusting repo config applies advisorWatchdogEnabled=true and starts interval timer
    const trustRes = await fetch(`${daemon.url}/api/workspaces/${created.id}/trust-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trust: true }),
    });
    expect(trustRes.status).toBe(200);
    const trusted = ((await trustRes.json()) as { workspace: WorkspaceConfig }).workspace;
    expect(trusted.repoConfigTrusted).toBe(true);
    expect(trusted.advisorWatchdogEnabled).toBe(true);
    expect(daemon.advisorWatchdog.hasTimer(created.id)).toBe(true);
    expect(daemon.advisorWatchdog.getScheduledIntervalMs(created.id)).toBe(45_000);

    // 3. Updating an unrelated field (name) preserves repo_trust provenance
    const renameRes = await fetch(`${daemon.url}/api/workspaces/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Trusted Renamed' }),
    });
    expect(renameRes.status).toBe(200);
    const provenanceRow = daemon.database.db
      .prepare('SELECT advisor_watchdog_enabled_source FROM workspaces WHERE id = ?')
      .get(created.id) as { advisor_watchdog_enabled_source: string };
    expect(provenanceRow.advisor_watchdog_enabled_source).toBe('repo_trust');

    // 3b. Re-trusting after .24hours/workspace.json updates interval/cooldown syncs latest repo values
    writeFileSync(
      join(repoDir, '.24hours', 'workspace.json'),
      JSON.stringify(
        {
          advisorWatchdogEnabled: true,
          advisorWatchdogIntervalSeconds: 90,
          advisorWatchdogCooldownSeconds: 240,
        },
        null,
        2,
      ),
      'utf8',
    );
    const reTrustUpdatedRes = await fetch(`${daemon.url}/api/workspaces/${created.id}/trust-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trust: true }),
    });
    expect(reTrustUpdatedRes.status).toBe(200);
    const reTrustedUpdated = ((await reTrustUpdatedRes.json()) as { workspace: WorkspaceConfig })
      .workspace;
    expect(reTrustedUpdated.advisorWatchdogEnabled).toBe(true);
    expect(reTrustedUpdated.advisorWatchdogIntervalSeconds).toBe(90);
    expect(reTrustedUpdated.advisorWatchdogCooldownSeconds).toBe(240);
    expect(daemon.advisorWatchdog.getScheduledIntervalMs(created.id)).toBe(90_000);

    // 3c. Re-trusting after .24hours/workspace.json switches advisorWatchdogEnabled back to false disables it & stops timer
    writeFileSync(
      join(repoDir, '.24hours', 'workspace.json'),
      JSON.stringify(
        {
          advisorWatchdogEnabled: false,
          advisorWatchdogIntervalSeconds: 120,
          advisorWatchdogCooldownSeconds: 600,
        },
        null,
        2,
      ),
      'utf8',
    );
    const reTrustFalseRes = await fetch(`${daemon.url}/api/workspaces/${created.id}/trust-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trust: true }),
    });
    expect(reTrustFalseRes.status).toBe(200);
    const reTrustedFalse = ((await reTrustFalseRes.json()) as { workspace: WorkspaceConfig })
      .workspace;
    expect(reTrustedFalse.advisorWatchdogEnabled).toBe(false);
    expect(reTrustedFalse.advisorWatchdogIntervalSeconds).toBe(120);
    expect(reTrustedFalse.advisorWatchdogCooldownSeconds).toBe(600);
    expect(daemon.advisorWatchdog.hasTimer(created.id)).toBe(false);

    // Restore advisorWatchdogEnabled: true in repo config and re-trust before testing revoke
    writeFileSync(
      join(repoDir, '.24hours', 'workspace.json'),
      JSON.stringify(
        {
          advisorWatchdogEnabled: true,
          advisorWatchdogIntervalSeconds: 45,
          advisorWatchdogCooldownSeconds: 180,
        },
        null,
        2,
      ),
      'utf8',
    );
    const reTrustTrueRes = await fetch(`${daemon.url}/api/workspaces/${created.id}/trust-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trust: true }),
    });
    expect(reTrustTrueRes.status).toBe(200);
    expect(daemon.advisorWatchdog.hasTimer(created.id)).toBe(true);
    expect(daemon.advisorWatchdog.getScheduledIntervalMs(created.id)).toBe(45_000);

    // 4. Revoking trust reverts repo_trust advisorWatchdogEnabled back to false & clears timer
    const revokeRes = await fetch(`${daemon.url}/api/workspaces/${created.id}/trust-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trust: false }),
    });
    expect(revokeRes.status).toBe(200);
    const revoked = ((await revokeRes.json()) as { workspace: WorkspaceConfig }).workspace;
    expect(revoked.repoConfigTrusted).toBe(false);
    expect(revoked.advisorWatchdogEnabled).toBe(false);
    expect(daemon.advisorWatchdog.hasTimer(created.id)).toBe(false);

    // 5. Explicit local override survives subsequent trust revocation and re-trust
    const localEnableRes = await fetch(`${daemon.url}/api/workspaces/${created.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        advisorWatchdogEnabled: true,
        advisorWatchdogIntervalSeconds: 75,
        advisorWatchdogCooldownSeconds: 300,
      }),
    });
    expect(localEnableRes.status).toBe(200);
    expect(daemon.advisorWatchdog.hasTimer(created.id)).toBe(true);

    const revokeAgainRes = await fetch(`${daemon.url}/api/workspaces/${created.id}/trust-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trust: false }),
    });
    expect(revokeAgainRes.status).toBe(200);
    const afterLocalRevoke = ((await revokeAgainRes.json()) as { workspace: WorkspaceConfig })
      .workspace;
    expect(afterLocalRevoke.advisorWatchdogEnabled).toBe(true);
    expect(daemon.advisorWatchdog.hasTimer(created.id)).toBe(true);

    // Re-trusting with a local override must not overwrite local enabled/interval/cooldown
    writeFileSync(
      join(repoDir, '.24hours', 'workspace.json'),
      JSON.stringify(
        {
          advisorWatchdogEnabled: false,
          advisorWatchdogIntervalSeconds: 180,
          advisorWatchdogCooldownSeconds: 900,
        },
        null,
        2,
      ),
      'utf8',
    );
    const reTrustLocalRes = await fetch(`${daemon.url}/api/workspaces/${created.id}/trust-config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trust: true }),
    });
    expect(reTrustLocalRes.status).toBe(200);
    const afterLocalReTrust = ((await reTrustLocalRes.json()) as { workspace: WorkspaceConfig })
      .workspace;
    expect(afterLocalReTrust.advisorWatchdogEnabled).toBe(true);
    expect(afterLocalReTrust.advisorWatchdogIntervalSeconds).toBe(75);
    expect(afterLocalReTrust.advisorWatchdogCooldownSeconds).toBe(300);
    expect(daemon.advisorWatchdog.getScheduledIntervalMs(created.id)).toBe(75_000);
  });

  it('enforces all 6 guards strictly: disabled/stopped, silence >=60s, Draft Shield backoff, cooldown, actionable task rules, active vs stalled team panes, and human-blocking alerts', async () => {
    const root = createTempDir('24h-t27-guards-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    let fakeNowMs = Date.now();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: false,
      advisorWatchdogNow: () => fakeNowMs,
      silenceIdleMs: 120,
      stallCheckIntervalMs: 50,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Guarded Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      mergeAuthority: 'human',
      draftWaitMs: 15_000,
      stallTimeoutMs: 1_000,
      advisorWatchdogEnabled: false,
      advisorWatchdogIntervalSeconds: 120,
      advisorWatchdogCooldownSeconds: 600,
      panes: [
        makeQuietNodePane('Advisor', 'advisor', 0),
        makeQuietNodePane('Dev', 'dev', 1),
        makeQuietNodePane('Review', 'review', 2),
      ],
    });
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;
    const devPane = ws.panes.find((p) => p.role === 'dev')!;
    const reviewPane = ws.panes.find((p) => p.role === 'review')!;

    // Guard 1a: Workspace disabled by default -> skipped
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'watchdog_disabled',
    });

    // Enable watchdog; Advisor pane not yet started -> Guard 1b: no_running_advisor
    daemon.store.updateWorkspace(ws.id, { advisorWatchdogEnabled: true });
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'no_running_advisor',
    });

    // Start all 3 panes and mark them idle deterministically
    daemon.ptyManager.startPane(ws.id, advisorPane.id);
    daemon.ptyManager.startPane(ws.id, devPane.id);
    daemon.ptyManager.startPane(ws.id, reviewPane.id);
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');
    daemon.ptyManager.reportStatus(ws.id, reviewPane.id, 'idle', 'manual');

    const startedAtMs = Date.parse(daemon.ptyManager.getPaneState(advisorPane).startedAt!);

    // Guard 1c / 2a: Advisor in working / waiting_input / blocked must NEVER wake
    for (const [status, expectedReason] of [
      ['working', 'advisor_working'],
      ['waiting_input', 'advisor_not_idle'],
      ['blocked', 'advisor_not_idle'],
    ] as const) {
      daemon.ptyManager.reportStatus(ws.id, advisorPane.id, status, 'manual');
      fakeNowMs = startedAtMs + 120_000;
      expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
        outcome: 'skipped',
        reason: expectedReason,
      });
    }
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');

    // Guard 2b: Silence < 60s (59_999ms) -> skipped
    const lastAdvisorActivityMs = Math.max(
      Date.parse(daemon.ptyManager.getPaneState(advisorPane).startedAt ?? '0'),
      Date.parse(daemon.ptyManager.getPaneState(advisorPane).lastOutputAt ?? '0'),
      daemon.ptyManager.getPaneIdleSinceMs(advisorPane.id) ?? 0,
    );
    fakeNowMs = lastAdvisorActivityMs + 59_999;
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'advisor_not_silent_long_enough',
    });

    // Advance past 60s silence
    fakeNowMs = lastAdvisorActivityMs + 60_000;

    // Guard 4: Unassigned inbox draft, dev-assigned inbox, done, archived active, and ready(human) MUST all be skipped
    const unassignedDraft = daemon.store.createTask(ws.id, {
      title: 'Unassigned draft idea',
      status: 'inbox',
    })!;
    const devInbox = daemon.store.createTask(ws.id, {
      title: 'Inbox assigned to Dev',
      status: 'inbox',
      assignedPaneId: devPane.id,
    })!;
    daemon.store.createTask(ws.id, { title: 'Completed task', status: 'done' });
    const archivedActive = daemon.store.createTask(ws.id, {
      title: 'Archived active task',
      status: 'active',
    })!;
    daemon.store.updateTask(ws.id, archivedActive.id, { archived: true });
    const readyTask = daemon.store.createTask(ws.id, {
      title: 'Ready task awaiting human merge',
      status: 'ready',
    })!;

    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'no_actionable_tasks',
    });
    expect(daemon.store.listHandoffs(ws.id)).toHaveLength(0);

    // Guard 4: Ready task becomes actionable when mergeAuthority is 'advisor' (and 'either')
    daemon.store.updateWorkspace(ws.id, { mergeAuthority: 'advisor' });
    const readyWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(readyWake.outcome).toBe('woke');
    if (readyWake.outcome === 'woke') {
      expect(readyWake.primaryTaskId).toBe(readyTask.id);
      expect(readyWake.actionableTaskIds).toEqual([readyTask.id]);
      expect(readyWake.handoff.fromRole).toBe('daemon');
      expect(readyWake.handoff.kind).toBe('patrol_wake');
      expect(readyWake.handoff.toPaneId).toBe(advisorPane.id);
      expect(readyWake.handoff.message).toContain(ADVISOR_WATCHDOG_MESSAGE_PREFIX);
      expect(readyWake.handoff.message).toContain(`#${readyTask.seq} (ready)`);
      expect(readyWake.handoff.message).not.toContain(unassignedDraft.title);
      expect(readyWake.handoff.message).not.toContain(devInbox.title);
    }

    // Wait briefly for deferred CR submit timer to flush so pending delivery clears cleanly
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
        1_000,
      ),
    ).toBe(true);

    // Guard 3: Cooldown blocks immediate re-wake and 599.999s re-wake
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'cooldown_active',
    });
    fakeNowMs += 599_999;
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'cooldown_active',
    });

    // Switch back to mergeAuthority='human' and expire cooldown -> readyTask no longer actionable
    daemon.store.updateWorkspace(ws.id, { mergeAuthority: 'human' });
    fakeNowMs += 1;
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'no_actionable_tasks',
    });

    // Guard 4: mergeAuthority='either' makes readyTask actionable again
    daemon.store.updateWorkspace(ws.id, { mergeAuthority: 'either' });
    const eitherWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(eitherWake.outcome).toBe('woke');
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
        1_000,
      ),
    ).toBe(true);

    // Reset back to mergeAuthority='human' and test inbox explicitly assigned to Advisor
    daemon.store.updateWorkspace(ws.id, { mergeAuthority: 'human' });
    const advisorInbox = daemon.store.createTask(ws.id, {
      title: 'Triage release notes',
      status: 'inbox',
      assignedPaneId: advisorPane.id,
    })!;
    fakeNowMs += 600_000;
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'done', 'manual');
    const advisorInboxWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(advisorInboxWake.outcome).toBe('woke');
    if (advisorInboxWake.outcome === 'woke') {
      expect(advisorInboxWake.actionableTaskIds).toEqual([advisorInbox.id]);
      expect(advisorInboxWake.handoff.message).toContain(`#${advisorInbox.seq} (inbox)`);
    }
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
        1_000,
      ),
    ).toBe(true);

    // Guard 5: Active dev or review pane (working && !stalled) MUST block waking Advisor
    const activeTask = daemon.store.createTask(ws.id, {
      title: 'Implement watchdog',
      status: 'active',
      assignedPaneId: devPane.id,
    })!;
    fakeNowMs += 600_000;
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'working', 'manual');
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'team_working',
      blockingPaneIds: [devPane.id],
    });

    // Switch Dev idle, Review working -> still blocked by Review
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');
    daemon.ptyManager.reportStatus(ws.id, reviewPane.id, 'working', 'manual');
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'team_working',
      blockingPaneIds: [reviewPane.id],
    });
    daemon.ptyManager.reportStatus(ws.id, reviewPane.id, 'idle', 'manual');

    // Guard 5 exception: When Dev is working AND stalled (stallTimeoutMs=1000ms), watchdog IS allowed to wake Advisor!
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'working', 'manual');
    const becameStalled = await waitForCondition(
      () => daemon.ptyManager.getPaneState(devPane).stalled === true,
      2_500,
    );
    expect(becameStalled).toBe(true);
    // Note: onStalled also created an unacknowledged 'pane_stalled' alert, proving non-blocking alerts do NOT block!
    expect(
      daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .some((alert) => alert.kind === 'pane_stalled'),
    ).toBe(true);

    const stalledWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(stalledWake.outcome).toBe('woke');
    if (stalledWake.outcome === 'woke') {
      expect(stalledWake.primaryTaskId).toBe(activeTask.id);
      expect(stalledWake.handoff.message).toContain(`#${activeTask.seq} (active)`);
      expect(stalledWake.handoff.message).toContain('Dev (dev): working [stalled]');
      const taskEvents = daemon.store.listTaskEvents(activeTask.id);
      expect(
        taskEvents.some(
          (ev) => ev.type === 'handoff' && ev.actor === 'advisor-watchdog',
        ),
      ).toBe(true);
    }

    // Set Dev back to idle for Guard 6 tests
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
        1_000,
      ),
    ).toBe(true);
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');
    fakeNowMs += 600_000;

    // Guard 6: Unacknowledged active human_input_needed (pane actively waiting_input) & review_escalated alerts skip waking Advisor
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'waiting_input', 'manual');
    const humanAlert = daemon.store.createAlert({
      workspaceId: ws.id,
      kind: 'human_input_needed',
      severity: 'warning',
      title: 'Need approval',
      message: 'Please confirm deploy step',
      paneId: devPane.id,
    });
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'human_blocked_alert',
    });

    daemon.store.acknowledgeAlert(ws.id, humanAlert.id);
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');
    const escalatedAlert = daemon.store.createAlert({
      workspaceId: ws.id,
      kind: 'review_escalated',
      severity: 'error',
      title: 'Review round limit reached',
      message: 'Needs human review escalation decision',
      taskId: activeTask.id,
    });
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'human_blocked_alert',
    });

    // Once acknowledged, Guard 6 passes and Advisor wakes cleanly
    daemon.store.acknowledgeAlert(ws.id, escalatedAlert.id);
    const postAckWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(postAckWake.outcome).toBe('woke');
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
        1_000,
      ),
    ).toBe(true);
  });

  it('backs off cleanly during Draft Shield without consuming cooldown or corrupting subsequent delivery, and preserves cooldown across restarts', async () => {
    const root = createTempDir('24h-t27-draft-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    const captureFile = join(root, 'advisor-stdin.log');
    initGitRepo(repoDir);

    let fakeNowMs = Date.now();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: false,
      advisorWatchdogNow: () => fakeNowMs,
      silenceIdleMs: 120,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Draft Shield Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      draftWaitMs: 150,
      advisorWatchdogEnabled: true,
      advisorWatchdogCooldownSeconds: 600,
      panes: [
        {
          name: 'Advisor',
          role: 'advisor',
          adapterId: 'shell',
          command: process.execPath,
          args: [
            '-e',
            `const fs = require('node:fs'); process.stdin.on('data', (chunk) => fs.appendFileSync(${JSON.stringify(captureFile)}, chunk)); setInterval(() => {}, 60000);`,
          ],
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
        {
          name: 'Logs Shell',
          role: 'custom',
          adapterId: 'shell',
          command: process.execPath,
          args: ['-e', 'process.stdin.resume(); setInterval(() => {}, 60000);'],
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: false,
          order: 1,
        },
      ],
    });
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;
    const customPane = ws.panes.find((p) => p.role === 'custom')!;
    const reviewTask = daemon.store.createTask(ws.id, { title: 'Review PR', status: 'review' })!;

    // Unrelated PatrolEngine wake (fromRole='patrol') must NOT falsely block watchdog cooldown
    daemon.store.createHandoff({
      workspaceId: ws.id,
      taskId: reviewTask.id,
      fromRole: 'patrol',
      toPaneId: advisorPane.id,
      toRole: 'advisor',
      kind: 'patrol_wake',
      message: '[Patrol: ci] unrelated patrol wake',
      deliveryStatus: 'delivered',
    });

    daemon.ptyManager.startPane(ws.id, advisorPane.id);
    daemon.ptyManager.startPane(ws.id, customPane.id);
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    // Unrelated custom pane working must NOT block Advisor watchdog
    daemon.ptyManager.reportStatus(ws.id, customPane.id, 'working', 'manual');

    // Simulate human typing in the Advisor pane -> activates Draft Shield
    daemon.ptyManager.writeInput(advisorPane.id, 'draft note', true);
    const humanInputAtMs = Date.parse(daemon.ptyManager.getPaneState(advisorPane).lastHumanInputAt!);

    // Inside Draft Shield (50ms < 150ms): backs off as draft_shield_active with ZERO daemon handoffs & NO cooldown consumed
    fakeNowMs = humanInputAtMs + 50;
    const duringShield = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(duringShield).toMatchObject({
      outcome: 'skipped',
      reason: 'draft_shield_active',
    });
    expect(
      daemon.store.listHandoffs(ws.id).filter((h) => h.fromRole === 'daemon'),
    ).toHaveLength(0);
    expect(daemon.advisorWatchdog.getLastWakeAtMs(ws.id)).toBeUndefined();

    // Outside Draft Shield (200ms) but < 60s silence -> skipped as advisor_not_silent_long_enough
    fakeNowMs = humanInputAtMs + 200;
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'advisor_not_silent_long_enough',
    });

    // Wait for real wall-clock Draft Shield (150ms) to expire and advance logical silence >= 60s
    await new Promise((resolve) => setTimeout(resolve, 220));
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    const latestActivityMs = Math.max(
      Date.parse(daemon.ptyManager.getPaneState(advisorPane).lastHumanInputAt ?? '0'),
      Date.parse(daemon.ptyManager.getPaneState(advisorPane).lastOutputAt ?? '0'),
    );
    fakeNowMs = latestActivityMs + 60_000;

    // Normal delivery now succeeds cleanly with respectDraftShield + waitForIdle!
    const afterShield = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(afterShield.outcome).toBe('woke');
    if (afterShield.outcome === 'woke') {
      expect(afterShield.handoff.deliveryStatus).toBe('delivered');
      expect(afterShield.handoff.respectDraftShield).toBe(true);
      expect(afterShield.handoff.waitForIdle).toBe(true);
      expect(daemon.advisorWatchdog.getLastWakeAtMs(ws.id)).toBe(fakeNowMs);
    }

    // Confirm the wake summary actually reached the Advisor PTY process cleanly before teardown
    const deliveredToPty = await waitForCondition(
      () =>
        existsSync(captureFile) &&
        readFileSync(captureFile, 'utf8').includes(ADVISOR_WATCHDOG_MESSAGE_PREFIX),
      2_000,
    );
    expect(deliveredToPty).toBe(true);
    // Let deferred CR prompt-submit timer flush cleanly before daemon teardown
    await new Promise((resolve) => setTimeout(resolve, 150));

    // Fresh AdvisorWatchdog instance (simulating daemon restart) honors persisted cooldown even after >100 ordinary handoffs
    for (let i = 0; i < 115; i += 1) {
      daemon.store.createHandoff({
        workspaceId: ws.id,
        taskId: reviewTask.id,
        fromRole: 'dev',
        toPaneId: customPane.id,
        toRole: 'custom',
        kind: 'review_request',
        message: `ordinary handoff #${i}`,
        deliveryStatus: 'delivered',
      });
    }
    const restartedWatchdog = new AdvisorWatchdog({
      store: daemon.store,
      ptyManager: daemon.ptyManager,
      orchestrator: daemon.orchestrator,
      schedulerEnabled: false,
      now: () => fakeNowMs + 60_000,
    });
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    expect(await restartedWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'cooldown_active',
    });
  });

  it('enforces live PTY liveness, idleSinceMs after silent working->Stop, pending-delivery skip, and delivered-only cooldown/timeline accounting', async () => {
    const root = createTempDir('24h-t27-r2-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    let fakeNowMs = Date.now();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: false,
      advisorWatchdogNow: () => fakeNowMs,
      silenceIdleMs: 120,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'R2 Regression Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      draftWaitMs: 15_000,
      advisorWatchdogEnabled: true,
      advisorWatchdogCooldownSeconds: 600,
      panes: [
        makeQuietNodePane('Advisor', 'advisor', 0),
        makeQuietNodePane('Dev', 'dev', 1),
      ],
    });
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;
    const devPane = ws.panes.find((p) => p.role === 'dev')!;
    const activeTask = daemon.store.createTask(ws.id, {
      title: 'R2 guard verification',
      status: 'active',
    })!;

    // 1a. Stopped Advisor with a late hook marking it 'idle' must NOT be treated as running
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'hook');
    expect(daemon.ptyManager.isPaneRunning(advisorPane.id)).toBe(false);
    fakeNowMs = Date.now() + 120_000;
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'no_running_advisor',
    });

    // 1b. Stopped Dev with a late hook marking it 'working' must NOT block a live idle Advisor
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'working', 'hook');
    expect(daemon.ptyManager.isPaneRunning(devPane.id)).toBe(false);

    // Start live Advisor PTY
    daemon.ptyManager.startPane(ws.id, advisorPane.id);
    expect(daemon.ptyManager.isPaneRunning(advisorPane.id)).toBe(true);
    const startedAtMs = Date.parse(daemon.ptyManager.getPaneState(advisorPane).startedAt!);

    // 2. Silent working -> Stop transition resets continuous idle timer to the transition timestamp
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'working', 'hook');
    await new Promise((resolve) => setTimeout(resolve, 40));
    daemon.ptyManager.handleHookEvent({
      workspaceId: ws.id,
      paneId: advisorPane.id,
      event: 'Stop',
    });
    const idleSinceMs = daemon.ptyManager.getPaneIdleSinceMs(advisorPane.id)!;
    expect(idleSinceMs).toBeGreaterThan(startedAtMs);

    // 1ms after Stop (even if startedAt + 60s were met), must skip as advisor_not_silent_long_enough
    fakeNowMs = idleSinceMs + 1;
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'advisor_not_silent_long_enough',
    });
    fakeNowMs = idleSinceMs + 59_999;
    expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'advisor_not_silent_long_enough',
    });

    // 3. Only deliveryStatus === 'delivered' records cooldown & TaskEvent (queued/deferred/failed do NOT)
    fakeNowMs = idleSinceMs + 60_000;
    for (const [status, expectedReason] of [
      ['queued', 'delivery_deferred'],
      ['waiting_idle', 'delivery_deferred'],
      ['waiting_draft_shield', 'draft_shield_active'],
      ['failed', 'delivery_failed'],
    ] as const) {
      const stubOrchestrator = {
        sendToPane: async () =>
          daemon.store.createHandoff({
            workspaceId: ws.id,
            taskId: activeTask.id,
            fromRole: 'daemon',
            toPaneId: advisorPane.id,
            toRole: 'advisor',
            kind: 'patrol_wake',
            message: `${ADVISOR_WATCHDOG_MESSAGE_PREFIX} simulated ${status}`,
            deliveryStatus: status,
          }),
      };
      const watchdog = new AdvisorWatchdog({
        store: daemon.store,
        ptyManager: daemon.ptyManager,
        orchestrator: stubOrchestrator as unknown as typeof daemon.orchestrator,
        schedulerEnabled: false,
        now: () => fakeNowMs,
      });

      const res = await watchdog.tickWorkspace(ws.id);
      expect(res).toMatchObject({ outcome: 'skipped', reason: expectedReason });
      expect(watchdog.getLastWakeAtMs(ws.id)).toBeUndefined();
      expect(
        daemon.store.listTaskEvents(activeTask.id).filter((ev) => ev.actor === 'advisor-watchdog'),
      ).toHaveLength(0);
    }

    // Also confirm none of those non-delivered DB handoffs falsely trigger persisted cooldown
    expect(
      daemon.store.getLatestAdvisorWatchdogWakeAt(ws.id, ADVISOR_WATCHDOG_MESSAGE_PREFIX),
    ).toBeUndefined();

    // 1c. Live Advisor with pending automated delivery/submit queue skips tick with advisor_delivery_pending
    // Trigger a real wake -> immediately while its CR submit timer is active, next tick skips as advisor_delivery_pending
    const liveWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(liveWake.outcome).toBe('woke');
    if (daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id)) {
      const whilePending = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(whilePending).toMatchObject({
        outcome: 'skipped',
        reason: 'advisor_delivery_pending',
      });
    }
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
        1_000,
      ),
    ).toBe(true);
    // And verify an explicitly queued delivery (e.g., pending waitForIdle / draft shield via ptyManager) also skips cleanly
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'working', 'manual');
    daemon.ptyManager.sendAutomatedMessage({
      workspaceId: ws.id,
      paneId: advisorPane.id,
      handoffId: 'hof_pending_test',
      text: 'existing queued handoff',
      submit: true,
      waitForIdle: true,
      respectDraftShield: false,
      onUpdate: () => {},
    });
    expect(daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id)).toBe(true);
    // Force a mock idle state check while pending delivery exists
    const fakePendingPty = {
      listWorkspacePaneStates: () => [
        {
          ...daemon.ptyManager.getPaneState(advisorPane),
          status: 'idle' as const,
          lastOutputAt: undefined,
          lastHumanInputAt: undefined,
        },
      ],
      isPaneRunning: () => true,
      hasPendingAutomatedDeliveries: () => true,
      getPaneIdleSinceMs: () => idleSinceMs,
    };
    const pendingWatchdog = new AdvisorWatchdog({
      store: daemon.store,
      ptyManager: fakePendingPty as unknown as typeof daemon.ptyManager,
      orchestrator: daemon.orchestrator,
      schedulerEnabled: false,
      now: () => fakeNowMs + 700_000,
    });
    expect(await pendingWatchdog.tickWorkspace(ws.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'advisor_delivery_pending',
    });
    // Cleanly drain/cancel pending test delivery before teardown
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
        1_000,
      ),
    ).toBe(true);
  });

  it('syncs scheduler intervals on workspace PATCH/DELETE and tears down all timers cleanly on stop()', async () => {
    const root = createTempDir('24h-t27-timers-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: true,
    });
    handles.push(daemon);

    // 1. Default workspace has advisorWatchdogEnabled=true -> default 120s timer scheduled immediately
    const createRes = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Timer Lifecycle Repo', repoPath: repoDir }),
    });
    expect(createRes.status).toBe(201);
    const ws1 = ((await createRes.json()) as { workspace: WorkspaceConfig }).workspace;
    expect(ws1.advisorWatchdogEnabled).toBe(true);
    expect(daemon.advisorWatchdog.hasTimer(ws1.id)).toBe(true);
    expect(daemon.advisorWatchdog.getScheduledIntervalMs(ws1.id)).toBe(120_000);
    expect(daemon.advisorWatchdog.getScheduledWorkspaceCount()).toBe(1);

    // 2. PATCH enables watchdog with 45s interval -> timer created
    const enableRes = await fetch(`${daemon.url}/api/workspaces/${ws1.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        advisorWatchdogEnabled: true,
        advisorWatchdogIntervalSeconds: 45,
        advisorWatchdogCooldownSeconds: 120,
      }),
    });
    expect(enableRes.status).toBe(200);
    expect(daemon.advisorWatchdog.hasTimer(ws1.id)).toBe(true);
    expect(daemon.advisorWatchdog.getScheduledIntervalMs(ws1.id)).toBe(45_000);
    expect(daemon.advisorWatchdog.getScheduledWorkspaceCount()).toBe(1);

    // 3. PATCH updates interval to 90s -> timer resynced
    const resyncRes = await fetch(`${daemon.url}/api/workspaces/${ws1.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ advisorWatchdogIntervalSeconds: 90 }),
    });
    expect(resyncRes.status).toBe(200);
    expect(daemon.advisorWatchdog.getScheduledIntervalMs(ws1.id)).toBe(90_000);

    // 4. PATCH disables watchdog -> timer cleared
    const disableRes = await fetch(`${daemon.url}/api/workspaces/${ws1.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ advisorWatchdogEnabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(daemon.advisorWatchdog.hasTimer(ws1.id)).toBe(false);
    expect(daemon.advisorWatchdog.getScheduledWorkspaceCount()).toBe(0);

    // 5. DELETE removes workspace timer cleanly
    const repoDir2 = join(root, 'repo2');
    initGitRepo(repoDir2);
    const createRes2 = await fetch(`${daemon.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Delete Cleanup Repo',
        repoPath: repoDir2,
        advisorWatchdogEnabled: true,
        advisorWatchdogIntervalSeconds: 60,
      }),
    });
    expect(createRes2.status).toBe(201);
    const ws2 = ((await createRes2.json()) as { workspace: WorkspaceConfig }).workspace;
    expect(daemon.advisorWatchdog.hasTimer(ws2.id)).toBe(true);

    const deleteRes = await fetch(`${daemon.url}/api/workspaces/${ws2.id}`, { method: 'DELETE' });
    expect(deleteRes.status).toBe(200);
    expect(daemon.advisorWatchdog.hasTimer(ws2.id)).toBe(false);

    // 6. Re-enable ws1 and call daemon.stop() -> all timers cleared & tickWorkspace returns stopped
    await fetch(`${daemon.url}/api/workspaces/${ws1.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ advisorWatchdogEnabled: true }),
    });
    expect(daemon.advisorWatchdog.getScheduledWorkspaceCount()).toBe(1);

    handles.pop();
    await daemon.stop();
    expect(daemon.advisorWatchdog.hasTimer(ws1.id)).toBe(false);
    expect(daemon.advisorWatchdog.getScheduledWorkspaceCount()).toBe(0);
    expect(await daemon.advisorWatchdog.tickWorkspace(ws1.id)).toMatchObject({
      outcome: 'skipped',
      reason: 'stopped',
    });
  });

  it('deduplicates repeated pane PermissionRequest alerts and auto-acknowledges them on recovery without touching gitManager or task-bound alerts', async () => {
    const root = createTempDir('24h-t81-perm-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: false,
      silenceIdleMs: 120,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Permission Dedup Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      panes: [
        makeQuietNodePane('Dev', 'dev', 0),
        makeQuietNodePane('Review', 'review', 1),
        makeQuietNodePane('Disposable', 'review', 2),
      ],
    });
    const devPane = ws.panes.find((p) => p.name === 'Dev')!;
    const reviewPane = ws.panes.find((p) => p.name === 'Review')!;
    const disposablePane = ws.panes.find((p) => p.name === 'Disposable')!;
    const activeTask = daemon.store.createTask(ws.id, {
      title: 'Open work',
      status: 'active',
      assignedPaneId: devPane.id,
    })!;
    const doneTask = daemon.store.createTask(ws.id, {
      title: 'Merged work needing manual cleanup',
      status: 'done',
    })!;

    daemon.ptyManager.startPane(ws.id, devPane.id);
    daemon.ptyManager.startPane(ws.id, reviewPane.id);
    daemon.ptyManager.startPane(ws.id, disposablePane.id);

    const wsEvents: WsServerEvent[] = [];
    const client = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}/ws`);
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => {
        client.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws.id }));
        client.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      });
      client.on('message', (raw) => {
        const ev = JSON.parse(raw.toString()) as WsServerEvent;
        wsEvents.push(ev);
        if (ev.type === 'pong') resolve();
      });
      client.once('error', reject);
    });

    try {
      // Seed protected alerts that MUST NEVER be auto-acknowledged when Dev recovers
      const gitConflictAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Merge conflict: Open work',
        message: 'Manual merge conflict resolution required',
        taskId: activeTask.id,
      });
      const gitCleanupAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Worktree cleanup required: Merged work',
        message: 'Could not remove worktree automatically',
        taskId: doneTask.id,
      });
      const taskBoundPaneAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Task-bound manual check',
        message: 'Confirm migration before proceeding',
        paneId: devPane.id,
        taskId: activeTask.id,
      });
      const stalledAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'pane_stalled',
        severity: 'warning',
        title: 'Pane stalled: Dev',
        message: 'Dev stalled earlier',
        paneId: devPane.id,
      });
      // Legacy pre-Task-#81 un-fingerprinted permission alert for Dev
      const legacyPermAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Input requested: Dev',
        message: 'Legacy permission prompt',
        paneId: devPane.id,
      });

      // 1. Consecutive PermissionRequest hooks on the same pane deduplicate in-place (1 row, refreshed message)
      daemon.ptyManager.handleHookEvent({
        workspaceId: ws.id,
        paneId: devPane.id,
        event: 'PermissionRequest',
        detail: 'Allow running pnpm test?',
      });
      daemon.ptyManager.handleHookEvent({
        workspaceId: ws.id,
        paneId: devPane.id,
        event: 'PermissionRequest',
        detail: 'Allow writing file A?',
      });
      daemon.ptyManager.handleHookEvent({
        workspaceId: ws.id,
        paneId: devPane.id,
        event: 'PermissionRequest',
        detail: 'Allow writing file B?',
      });

      // Independent PermissionRequest on Review pane uses its own fingerprint and stays untouched
      daemon.ptyManager.handleHookEvent({
        workspaceId: ws.id,
        paneId: reviewPane.id,
        event: 'PermissionRequest',
        detail: 'Review pane prompt',
      });

      const devFingerprinted = daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter(
          (a) =>
            a.paneId === devPane.id &&
            a.fingerprint === getPanePermissionAlertFingerprint(devPane.id),
        );
      expect(devFingerprinted).toHaveLength(1);
      expect(devFingerprinted[0]!.message).toBe('Allow writing file B?');

      expect(
        await waitForCondition(
          () =>
            wsEvents.filter(
              (ev) => ev.type === 'alert:created' && ev.alert.id === devFingerprinted[0]!.id,
            ).length === 1 &&
            wsEvents.filter(
              (ev) => ev.type === 'alert:updated' && ev.alert.id === devFingerprinted[0]!.id,
            ).length >= 2,
        ),
      ).toBe(true);

      // 2. Staying in blocked does NOT clear Dev's permission alert
      daemon.ptyManager.handleHookEvent({
        workspaceId: ws.id,
        paneId: devPane.id,
        event: 'Error',
        detail: 'Still blocked',
      });
      expect(daemon.store.getAlert(devFingerprinted[0]!.id)!.acknowledged).toBe(false);

      // 3. Recovering to working auto-acknowledges Dev's current + legacy permission alerts and broadcasts alert:updated
      daemon.ptyManager.handleHookEvent({
        workspaceId: ws.id,
        paneId: devPane.id,
        event: 'PostToolUse',
        detail: 'Approved tool',
      });
      expect(daemon.store.getAlert(devFingerprinted[0]!.id)!.acknowledged).toBe(true);
      expect(daemon.store.getAlert(legacyPermAlert.id)!.acknowledged).toBe(true);
      expect(
        await waitForCondition(() =>
          wsEvents.some(
            (ev) =>
              ev.type === 'alert:updated' &&
              ev.alert.id === devFingerprinted[0]!.id &&
              ev.alert.acknowledged === true,
          ),
        ),
      ).toBe(true);

      // All protected & unrelated alerts MUST remain unacknowledged
      expect(daemon.store.getAlert(gitConflictAlert.id)!.acknowledged).toBe(false);
      expect(daemon.store.getAlert(gitCleanupAlert.id)!.acknowledged).toBe(false);
      expect(daemon.store.getAlert(taskBoundPaneAlert.id)!.acknowledged).toBe(false);
      expect(daemon.store.getAlert(stalledAlert.id)!.acknowledged).toBe(false);
      const reviewPermAlerts = daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.fingerprint === getPanePermissionAlertFingerprint(reviewPane.id));
      expect(reviewPermAlerts).toHaveLength(1);

      // 4. Subsequent recovery paths: idle (Stop), done, stopPane (exited), restartPane, and DELETE pane
      const triggerAndVerifyClear = (action: () => void) => {
        daemon.ptyManager.handleHookEvent({
          workspaceId: ws.id,
          paneId: devPane.id,
          event: 'PermissionRequest',
          detail: 'Transient prompt',
        });
        const activeAlert = daemon.store.findUnacknowledgedAlertByFingerprint(
          ws.id,
          getPanePermissionAlertFingerprint(devPane.id),
        );
        expect(activeAlert).toBeDefined();
        action();
        expect(daemon.store.getAlert(activeAlert!.id)!.acknowledged).toBe(true);
      };

      triggerAndVerifyClear(() =>
        daemon.ptyManager.handleHookEvent({ workspaceId: ws.id, paneId: devPane.id, event: 'Stop' }),
      );
      triggerAndVerifyClear(() => daemon.ptyManager.reportStatus(ws.id, devPane.id, 'done', 'manual'));
      triggerAndVerifyClear(() => daemon.ptyManager.stopPane(ws.id, devPane.id));
      daemon.ptyManager.startPane(ws.id, devPane.id);
      triggerAndVerifyClear(() => daemon.ptyManager.restartPane(ws.id, devPane.id));

      // DELETE pane clears its permission alert and broadcasts alert:updated
      daemon.ptyManager.handleHookEvent({
        workspaceId: ws.id,
        paneId: disposablePane.id,
        event: 'PermissionRequest',
        detail: 'Delete me',
      });
      const disposableAlert = daemon.store.findUnacknowledgedAlertByFingerprint(
        ws.id,
        getPanePermissionAlertFingerprint(disposablePane.id),
      )!;
      expect(disposableAlert).toBeDefined();
      const delRes = await fetch(
        `${daemon.url}/api/workspaces/${ws.id}/panes/${disposablePane.id}`,
        { method: 'DELETE' },
      );
      expect(delRes.status).toBe(200);
      expect(daemon.store.getAlert(disposableAlert.id)!.acknowledged).toBe(true);
      expect(
        await waitForCondition(() =>
          wsEvents.some(
            (ev) =>
              ev.type === 'alert:updated' &&
              ev.alert.id === disposableAlert.id &&
              ev.alert.acknowledged === true,
          ),
        ),
      ).toBe(true);

      // gitManager alerts STILL unacknowledged after every pane lifecycle transition
      expect(daemon.store.getAlert(gitConflictAlert.id)!.acknowledged).toBe(false);
      expect(daemon.store.getAlert(gitCleanupAlert.id)!.acknowledged).toBe(false);
    } finally {
      client.close();
    }
  });

  it('validates Guard 6 alerts in real time so stale pane/task alerts auto-clear without locking watchdog while live blockers stay enforced', async () => {
    const root = createTempDir('24h-t81-guard6-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    let fakeNowMs = Date.now();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: false,
      advisorWatchdogNow: () => fakeNowMs,
      silenceIdleMs: 120,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Live Guard 6 Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      advisorWatchdogEnabled: true,
      advisorWatchdogCooldownSeconds: 60,
      panes: [
        makeQuietNodePane('Advisor', 'advisor', 0),
        makeQuietNodePane('Dev', 'dev', 1),
        makeQuietNodePane('Review', 'review', 2),
      ],
    });
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;
    const devPane = ws.panes.find((p) => p.role === 'dev')!;
    const reviewPane = ws.panes.find((p) => p.role === 'review')!;

    const activeTask = daemon.store.createTask(ws.id, {
      title: 'Fix Guard 6 lock',
      status: 'active',
      assignedPaneId: devPane.id,
    })!;
    const doneTask = daemon.store.createTask(ws.id, {
      title: 'Already completed task',
      status: 'done',
    })!;
    const archivedTask = daemon.store.createTask(ws.id, {
      title: 'Already archived task',
      status: 'review',
    })!;
    daemon.store.updateTask(ws.id, archivedTask.id, { archived: true });

    daemon.ptyManager.startPane(ws.id, advisorPane.id);
    daemon.ptyManager.startPane(ws.id, devPane.id);
    daemon.ptyManager.startPane(ws.id, reviewPane.id);
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');
    daemon.ptyManager.reportStatus(ws.id, reviewPane.id, 'idle', 'manual');

    const alertUpdates: Alert[] = [];
    const client = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}/ws`);
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => {
        client.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws.id }));
        client.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      });
      client.on('message', (raw) => {
        const ev = JSON.parse(raw.toString()) as WsServerEvent;
        if (ev.type === 'alert:updated') alertUpdates.push(ev.alert);
        if (ev.type === 'pong') resolve();
      });
      client.once('error', reject);
    });

    try {
      const baseActivityMs = Math.max(
        Date.parse(daemon.ptyManager.getPaneState(advisorPane).startedAt ?? '0'),
        daemon.ptyManager.getPaneIdleSinceMs(advisorPane.id) ?? 0,
      );
      fakeNowMs = baseActivityMs + 120_000;

      // 1. Historical stale alerts: idle pane human_input_needed, removed pane human_input_needed,
      //    and done/archived/deleted task review_escalated -> NONE should block Guard 6, all auto-cleared & broadcast!
      const staleIdlePaneAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Input requested: Dev',
        message: 'Old permission prompt after Dev already returned idle',
        paneId: devPane.id,
      });
      const staleRemovedPaneAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Input requested: Ghost',
        message: 'Pane no longer exists',
        paneId: 'pane_removed_ghost',
      });
      const staleDoneReviewAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'review_escalated',
        severity: 'error',
        title: 'Old done review escalation',
        message: 'Task already done',
        taskId: doneTask.id,
      });
      const staleArchivedReviewAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'review_escalated',
        severity: 'error',
        title: 'Old archived review escalation',
        message: 'Task already archived',
        taskId: archivedTask.id,
      });
      const staleDeletedReviewAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'review_escalated',
        severity: 'error',
        title: 'Old deleted review escalation',
        message: 'Task deleted long ago',
        taskId: 'task_deleted_ghost',
      });

      const wakeAfterStale = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(wakeAfterStale.outcome).toBe('woke');
      for (const stale of [
        staleIdlePaneAlert,
        staleRemovedPaneAlert,
        staleDoneReviewAlert,
        staleArchivedReviewAlert,
        staleDeletedReviewAlert,
      ]) {
        expect(daemon.store.getAlert(stale.id)!.acknowledged).toBe(true);
      }
      expect(
        await waitForCondition(() =>
          [
            staleIdlePaneAlert.id,
            staleRemovedPaneAlert.id,
            staleDoneReviewAlert.id,
            staleArchivedReviewAlert.id,
            staleDeletedReviewAlert.id,
          ].every((id) => alertUpdates.some((a) => a.id === id && a.acknowledged)),
        ),
      ).toBe(true);
      expect(
        await waitForCondition(
          () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
          1_000,
        ),
      ).toBe(true);

      // 2. Genuine live blockers MUST strictly block Guard 6:
      fakeNowMs += 120_000;
      daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');

      // 2a. Pane alive + waiting_input / blocked with pane-only human_input_needed
      daemon.ptyManager.reportStatus(ws.id, devPane.id, 'waiting_input', 'manual');
      const livePaneWaitingAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Input requested: Dev',
        message: 'Confirm dangerous command',
        paneId: devPane.id,
      });
      expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
        outcome: 'skipped',
        reason: 'human_blocked_alert',
      });
      expect(daemon.store.getAlert(livePaneWaitingAlert.id)!.acknowledged).toBe(false);

      daemon.ptyManager.reportStatus(ws.id, devPane.id, 'blocked', 'manual');
      expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
        outcome: 'skipped',
        reason: 'human_blocked_alert',
      });
      daemon.store.acknowledgeAlert(ws.id, livePaneWaitingAlert.id);
      daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');

      // 2b. gitManager merge conflict / post-merge cleanup alert (no paneId) MUST strictly block even on done task
      const gitCleanupAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Worktree cleanup required',
        message: 'Manual cleanup needed after merge',
        taskId: doneTask.id,
      });
      expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
        outcome: 'skipped',
        reason: 'human_blocked_alert',
      });
      expect(daemon.store.getAlert(gitCleanupAlert.id)!.acknowledged).toBe(false);
      daemon.store.acknowledgeAlert(ws.id, gitCleanupAlert.id);

      // 2c. Task-bound human_input_needed on an open unarchived task MUST block even if pane is idle
      const openTaskHumanAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Approval required for task',
        message: 'Confirm breaking API change',
        paneId: devPane.id,
        taskId: activeTask.id,
      });
      expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
        outcome: 'skipped',
        reason: 'human_blocked_alert',
      });
      expect(daemon.store.getAlert(openTaskHumanAlert.id)!.acknowledged).toBe(false);
      daemon.store.acknowledgeAlert(ws.id, openTaskHumanAlert.id);

      // 2d. Active review_escalated on an open unarchived task MUST block
      const openEscalationAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'review_escalated',
        severity: 'error',
        title: 'Review round cap reached',
        message: 'Needs escalation decision',
        taskId: activeTask.id,
      });
      expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
        outcome: 'skipped',
        reason: 'human_blocked_alert',
      });
      daemon.store.acknowledgeAlert(ws.id, openEscalationAlert.id);

      // Once all real blockers are cleared, watchdog wakes again cleanly
      const finalWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(finalWake.outcome).toBe('woke');
      expect(
        await waitForCondition(
          () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
          1_000,
        ),
      ).toBe(true);
    } finally {
      client.close();
    }
  });

  it('includes a concise 24h read & retry hint in buildWakeMessage only when active/review panes dropped to idle, without suggesting model switches', async () => {
    const root = createTempDir('24h-t81-hint-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    let fakeNowMs = Date.now();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: false,
      advisorWatchdogNow: () => fakeNowMs,
      silenceIdleMs: 120,
      stallCheckIntervalMs: 50,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Idle Recovery Hint Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      mergeAuthority: 'advisor',
      stallTimeoutMs: 500,
      advisorWatchdogEnabled: true,
      advisorWatchdogCooldownSeconds: 60,
      panes: [
        makeQuietNodePane('Advisor', 'advisor', 0),
        makeQuietNodePane('Dev', 'dev', 1),
        makeQuietNodePane('Review A', 'review', 2),
      ],
    });
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;
    const devPane = ws.panes.find((p) => p.role === 'dev')!;
    const reviewPane = ws.panes.find((p) => p.role === 'review')!;

    daemon.ptyManager.startPane(ws.id, advisorPane.id);
    daemon.ptyManager.startPane(ws.id, devPane.id);
    daemon.ptyManager.startPane(ws.id, reviewPane.id);
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');
    daemon.ptyManager.reportStatus(ws.id, reviewPane.id, 'idle', 'manual');

    const baseActivityMs = Math.max(
      Date.parse(daemon.ptyManager.getPaneState(advisorPane).startedAt ?? '0'),
      daemon.ptyManager.getPaneIdleSinceMs(advisorPane.id) ?? 0,
    );
    fakeNowMs = baseActivityMs + 120_000;

    // 1. Only a ready task (no active/review task) -> NO dropped-to-idle hint
    const readyTask = daemon.store.createTask(ws.id, {
      title: 'Ready for merge',
      status: 'ready',
    })!;
    const readyWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(readyWake.outcome).toBe('woke');
    if (readyWake.outcome === 'woke') {
      expect(readyWake.handoff.message).not.toContain('24h read');
    }
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
        1_000,
      ),
    ).toBe(true);
    daemon.store.updateTask(ws.id, readyTask.id, { status: 'done' });

    // 2. Active task whose assigned Dev pane dropped silently to idle -> includes 24h read + retry hint, NO model-switch inducement
    const activeTask = daemon.store.createTask(ws.id, {
      title: 'Recover interrupted dev work',
      status: 'active',
      assignedPaneId: devPane.id,
    })!;
    fakeNowMs += 120_000;
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    const activeIdleWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(activeIdleWake.outcome).toBe('woke');
    if (activeIdleWake.outcome === 'woke') {
      const msg = activeIdleWake.handoff.message;
      expect(msg).toContain('24h read');
      expect(msg).toContain('[Dev]');
      expect(msg).toMatch(/retry|resume/i);
      expect(msg).not.toMatch(/switch\s+model|change\s+model|切换模型/i);
    }
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
        1_000,
      ),
    ).toBe(true);

    // 3. Review task whose Review A pane dropped to idle -> mentions Review A & 24h read
    daemon.store.updateTask(ws.id, activeTask.id, { status: 'review' });
    fakeNowMs += 120_000;
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    const reviewIdleWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(reviewIdleWake.outcome).toBe('woke');
    if (reviewIdleWake.outcome === 'woke') {
      const msg = reviewIdleWake.handoff.message;
      expect(msg).toContain('24h read');
      expect(msg).toContain('Review A');
      expect(msg).not.toMatch(/switch\s+model|change\s+model|切换模型/i);
    }
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
        1_000,
      ),
    ).toBe(true);

    // 4. Active task where Dev is working [stalled] (not idle) -> NO dropped-to-idle hint
    daemon.store.updateTask(ws.id, activeTask.id, { status: 'active' });
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'working', 'manual');
    expect(
      await waitForCondition(() => daemon.ptyManager.getPaneState(devPane).stalled === true, 2_000),
    ).toBe(true);
    fakeNowMs += 120_000;
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    const stalledWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(stalledWake.outcome).toBe('woke');
    if (stalledWake.outcome === 'woke') {
      expect(stalledWake.handoff.message).not.toContain('24h read');
    }
    expect(
      await waitForCondition(
        () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
        1_000,
      ),
    ).toBe(true);
  });

  it('caps consecutive ineffective patrol_wake deliveries, raises one fingerprint-deduplicated human_input_needed alert, and resets on new progress or human input', async () => {
    const root = createTempDir('24h-t137-cap-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    let fakeNowMs = Date.now();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: false,
      advisorWatchdogNow: () => fakeNowMs,
      advisorWatchdogMaxIneffectiveWakes: DEFAULT_ADVISOR_WATCHDOG_MAX_INEFFECTIVE_WAKES,
      silenceIdleMs: 120,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Watchdog Ineffective Cap Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      mergeAuthority: 'advisor',
      draftWaitMs: 150,
      advisorWatchdogEnabled: true,
      advisorWatchdogCooldownSeconds: 60,
      panes: [
        makeQuietNodePane('Advisor', 'advisor', 0),
        makeQuietNodePane('Dev', 'dev', 1),
      ],
    });
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;
    const devPane = ws.panes.find((p) => p.role === 'dev')!;

    daemon.ptyManager.startPane(ws.id, advisorPane.id);
    daemon.ptyManager.startPane(ws.id, devPane.id);
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');

    const task = daemon.store.createTask(ws.id, {
      title: 'Stalled active task',
      status: 'active',
      assignedPaneId: devPane.id,
    })!;

    const wsUrl = daemon.url.replace(/^http/, 'ws') + '/ws';
    const client = new WebSocket(wsUrl);
    const wsEvents: WsServerEvent[] = [];
    client.on('message', (raw) => {
      try {
        wsEvents.push(JSON.parse(raw.toString()) as WsServerEvent);
      } catch {
        // ignore
      }
    });
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.once('error', reject);
    });
    client.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws.id }));

    try {
      const baseActivityMs = Math.max(
        Date.parse(daemon.ptyManager.getPaneState(advisorPane).startedAt ?? '0'),
        daemon.ptyManager.getPaneIdleSinceMs(advisorPane.id) ?? 0,
      );
      fakeNowMs = baseActivityMs + 120_000;

      const countPatrolWakes = () =>
        daemon.store.listHandoffs(ws.id).filter((h) => h.kind === 'patrol_wake').length;

      // 1. First 3 consecutive wakes on the exact same stalled signature all succeed (`woke`)
      for (let i = 1; i <= DEFAULT_ADVISOR_WATCHDOG_MAX_INEFFECTIVE_WAKES; i += 1) {
        const res = await daemon.advisorWatchdog.tickWorkspace(ws.id);
        expect(res.outcome).toBe('woke');
        expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(i);
        expect(
          await waitForCondition(
            () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
            1_000,
          ),
        ).toBe(true);
        fakeNowMs += 120_000;
        daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
      }
      expect(countPatrolWakes()).toBe(3);
      expect(
        daemon.store.listAlerts(ws.id).filter((a) => a.kind === 'human_input_needed'),
      ).toHaveLength(0);

      // 2. 4th tick hits the cap: STOPS patrol_wake and raises ONE deduplicated human_input_needed alert
      const capped1 = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(capped1).toMatchObject({
        outcome: 'skipped',
        reason: 'ineffective_wake_cap_reached',
        advisorPaneId: advisorPane.id,
      });
      expect(countPatrolWakes()).toBe(3);

      const expectedFingerprint = getAdvisorWatchdogEscalationAlertFingerprint(ws.id);
      const alertsAfterCap1 = daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed');
      expect(alertsAfterCap1).toHaveLength(1);
      expect(alertsAfterCap1[0]!.fingerprint).toBe(expectedFingerprint);
      const firstEscalationAlertId = alertsAfterCap1[0]!.id;

      expect(
        await waitForCondition(
          () =>
            wsEvents.some(
              (ev) => ev.type === 'alert:created' && ev.alert.id === firstEscalationAlertId,
            ),
          1_000,
        ),
      ).toBe(true);

      for (const deliveryStatus of ['failed', 'cancelled', 'queued', 'waiting_idle', 'waiting_draft_shield'] as const) {
        const attempt = daemon.store.createHandoff({ workspaceId: ws.id, taskId: task.id, fromRole: 'patrol',
          toPaneId: devPane.id, toRole: 'dev', kind: 'assign', message: 'Pending work', deliveryStatus });
        daemon.store.addTaskEvent({ workspaceId: ws.id, taskId: task.id, type: 'handoff', actor: 'daemon',
          summary: 'Dispatch attempt', payload: { handoffId: attempt.id } });
        fakeNowMs += 120_000;
        expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({ reason: 'ineffective_wake_cap_reached' });
        expect(daemon.store.getAlert(firstEscalationAlertId)?.acknowledged).toBe(false);
      }

      // 3. Subsequent ticks while still stalled MUST NOT send more patrol_wakes or create duplicate alerts
      fakeNowMs += 120_000;
      const capped2 = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(capped2).toMatchObject({
        outcome: 'skipped',
        reason: 'ineffective_wake_cap_reached',
      });
      fakeNowMs += 120_000;
      const capped3 = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(capped3).toMatchObject({
        outcome: 'skipped',
        reason: 'ineffective_wake_cap_reached',
      });
      expect(countPatrolWakes()).toBe(3);
      const alertsAfterCap3 = daemon.store
        .listAlerts(ws.id)
        .filter((a) => a.kind === 'human_input_needed');
      expect(alertsAfterCap3).toHaveLength(1);
      expect(alertsAfterCap3[0]!.id).toBe(firstEscalationAlertId);

      // 4. New task progress (status update) resets counter, auto-acknowledges stale alert, and allows waking again
      daemon.store.updateTask(ws.id, task.id, { status: 'review' });
      fakeNowMs += 120_000;
      const wakeAfterProgress = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(wakeAfterProgress.outcome).toBe('woke');
      expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(1);
      expect(daemon.store.getAlert(firstEscalationAlertId)!.acknowledged).toBe(true);
      expect(countPatrolWakes()).toBe(4);
      expect(
        await waitForCondition(
          () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
          1_000,
        ),
      ).toBe(true);

      // 5. Drive to cap a second time (wakes #2 and #3 on the new review stall -> 4th tick caps)
      for (let i = 2; i <= DEFAULT_ADVISOR_WATCHDOG_MAX_INEFFECTIVE_WAKES; i += 1) {
        fakeNowMs += 120_000;
        daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
        const wake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
        expect(wake.outcome).toBe('woke');
        expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(i);
        expect(
          await waitForCondition(
            () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
            1_000,
          ),
        ).toBe(true);
      }
      fakeNowMs += 120_000;
      daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
      const secondCap = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(secondCap).toMatchObject({
        outcome: 'skipped',
        reason: 'ineffective_wake_cap_reached',
      });
      const secondUnacked = daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .filter((a) => a.kind === 'human_input_needed');
      expect(secondUnacked).toHaveLength(1);
      const secondAlertId = secondUnacked[0]!.id;
      expect(secondAlertId).not.toBe(firstEscalationAlertId);

      // 6. Human input resets counter & auto-acknowledges stale watchdog alert cleanly
      daemon.ptyManager.writeInput(advisorPane.id, 'check status', true);
      const humanInputAtMs = Date.parse(
        daemon.ptyManager.getPaneState(advisorPane).lastHumanInputAt!,
      );
      fakeNowMs = Math.max(fakeNowMs, humanInputAtMs) + 50;
      const afterHumanDraft = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(afterHumanDraft.outcome).toBe('skipped');
      expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(0);
      expect(daemon.store.getAlert(secondAlertId)!.acknowledged).toBe(true);

      // Wait for real wall-clock Draft Shield (150ms) and any deferred delivery to settle
      await new Promise((resolve) => setTimeout(resolve, 220));
      expect(
        await waitForCondition(
          () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
          1_000,
        ),
      ).toBe(true);
      daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
      const postHumanMs = Math.max(
        fakeNowMs,
        Date.parse(daemon.ptyManager.getPaneState(advisorPane).lastHumanInputAt ?? '0'),
        Date.parse(daemon.ptyManager.getPaneState(advisorPane).lastOutputAt ?? '0'),
      );
      fakeNowMs = postHumanMs + 120_000;
      const wakeAfterHuman = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(wakeAfterHuman.outcome).toBe('woke');
      expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(1);
      expect(
        await waitForCondition(
          () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
          1_000,
        ),
      ).toBe(true);

      // 7. New non-watchdog handoff (e.g. routine advisor_report) resets ineffective wake count cleanly
      await daemon.orchestrator.handoffTask(ws.id, task.id, {
        fromPaneId: devPane.id,
        toPaneId: advisorPane.id,
        kind: 'advisor_report',
        message: 'Dev made progress and reported to Advisor.',
      });
      expect(
        await waitForCondition(
          () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
          1_000,
        ),
      ).toBe(true);
      fakeNowMs += 120_000;
      daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
      const wakeAfterHandoff = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(wakeAfterHandoff.outcome).toBe('woke');
      // Counter was reset from 1 -> 0 by the new non-watchdog handoff before this wake bumped it back to 1
      expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(1);
      expect(
        await waitForCondition(
          () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
          1_000,
        ),
      ).toBe(true);

      // 8. Team becoming actively working (`team_working`) also resets the counter to 0
      daemon.ptyManager.reportStatus(ws.id, devPane.id, 'working', 'manual');
      fakeNowMs += 120_000;
      daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
      const duringTeamWork = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(duringTeamWork).toMatchObject({
        outcome: 'skipped',
        reason: 'team_working',
      });
      expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(0);
    } finally {
      client.close();
    }
  });

  it('attributes watchdog patrol_wake delivery fallback/unacknowledged task events to advisor-watchdog on non-shell CLI adapters so ineffective wakes still reach cap and alert', async () => {
    const root = createTempDir('24h-t137-nonshell-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    let fakeNowMs = Date.now();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: false,
      advisorWatchdogNow: () => fakeNowMs,
      advisorWatchdogMaxIneffectiveWakes: DEFAULT_ADVISOR_WATCHDOG_MAX_INEFFECTIVE_WAKES,
      automatedWriteChunkBytes: 256,
      automatedWriteChunkDelayMs: 2,
      deliveryVerifyMs: 50,
      silenceIdleMs: 120,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Non-Shell Advisor Watchdog Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      mergeAuthority: 'advisor',
      draftWaitMs: 0,
      advisorWatchdogEnabled: true,
      advisorWatchdogCooldownSeconds: 60,
      panes: [
        {
          name: 'AgyAdvisor',
          role: 'advisor',
          adapterId: 'agy',
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
        makeQuietNodePane('Dev', 'dev', 1),
      ],
    });
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;
    const devPane = ws.panes.find((p) => p.role === 'dev')!;

    // Attach silent mock PTY to the non-shell `agy` Advisor pane so real armDeliveryVerification ->
    // onFallbackRetry -> onDeliveryUnacknowledged timers execute deterministically.
    daemon.ptyManager.getPaneState(advisorPane);
    const advisorSession = daemon.ptyManager['sessions'].get(advisorPane.id)!;
    const writes: string[] = [];
    advisorSession.ptyProcess = {
      pid: process.pid,
      write: (chunk: string) => {
        writes.push(chunk);
      },
      kill: vi.fn(),
      resize: vi.fn(),
    } as unknown as NonNullable<typeof advisorSession.ptyProcess>;
    advisorSession.state.pid = process.pid;
    advisorSession.state.startedAt = new Date().toISOString();
    advisorSession.bracketedPaste.feed(BRACKETED_PASTE.ENABLE);
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'osc');

    daemon.ptyManager.startPane(ws.id, devPane.id);
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');

    const task = daemon.store.createTask(ws.id, {
      title: 'Unresponsive non-shell advisor task',
      status: 'active',
      assignedPaneId: devPane.id,
    })!;

    const baseActivityMs = Math.max(
      Date.parse(daemon.ptyManager.getPaneState(advisorPane).startedAt ?? '0'),
      daemon.ptyManager.getPaneIdleSinceMs(advisorPane.id) ?? 0,
    );
    fakeNowMs = baseActivityMs + 120_000;

    const wakeHandoffIds: string[] = [];
    for (let i = 1; i <= DEFAULT_ADVISOR_WATCHDOG_MAX_INEFFECTIVE_WAKES; i += 1) {
      const wake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(wake.outcome).toBe('woke');
      if (wake.outcome !== 'woke') throw new Error('Expected woke outcome');
      const handoffId = wake.handoff.id;
      wakeHandoffIds.push(handoffId);
      expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(i);

      // Wait for primary verify -> degraded fallback retry -> fallback verify -> unacknowledged
      const sawFallbackAndUnack = await waitForCondition(() => {
        const events = daemon.store.listTaskEvents(task.id);
        const hasFallback = events.some(
          (ev) => ev.payload?.handoffId === handoffId && ev.payload?.degradedFallback === true,
        );
        const hasUnack = events.some(
          (ev) => ev.payload?.handoffId === handoffId && ev.payload?.unacknowledged === true,
        );
        return (
          hasFallback &&
          hasUnack &&
          !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id)
        );
      }, 3_000);
      expect(sawFallbackAndUnack).toBe(true);

      const handoffEvents = daemon.store
        .listTaskEvents(task.id)
        .filter((ev) => ev.payload?.handoffId === handoffId);
      const fallbackEv = handoffEvents.find((ev) => ev.payload?.degradedFallback === true);
      const unackEv = handoffEvents.find((ev) => ev.payload?.unacknowledged === true);
      expect(fallbackEv?.actor).toBe('advisor-watchdog');
      expect(unackEv?.actor).toBe('advisor-watchdog');

      fakeNowMs += 120_000;
      daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'osc');
    }

    // Defense-in-depth: even a legacy daemon-actor fallback event referencing a watchdog patrol_wake
    // handoff MUST NOT count as non-watchdog task progress.
    const legacyFallbackEvent = daemon.store.addTaskEvent({
      taskId: task.id,
      workspaceId: ws.id,
      type: 'handoff',
      actor: 'daemon',
      summary: 'Legacy fallback event tied to watchdog wake',
      payload: {
        handoffId: wakeHandoffIds[0]!,
        paneId: advisorPane.id,
        degradedFallback: true,
      },
    });
    expect(
      daemon.store.getLatestNonWatchdogTaskEvent(ws.id, ADVISOR_WATCHDOG_MESSAGE_PREFIX)?.id,
    ).not.toBe(legacyFallbackEvent.id);

    // 4th tick MUST hit the ineffective-wake cap and raise one deduplicated human_input_needed alert
    const capped = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(capped).toMatchObject({
      outcome: 'skipped',
      reason: 'ineffective_wake_cap_reached',
      advisorPaneId: advisorPane.id,
    });
    expect(
      daemon.store.listHandoffs(ws.id).filter((h) => h.kind === 'patrol_wake'),
    ).toHaveLength(DEFAULT_ADVISOR_WATCHDOG_MAX_INEFFECTIVE_WAKES);
    const escalationAlerts = daemon.store
      .listAlerts(ws.id, { unacknowledgedOnly: true })
      .filter((a) => a.kind === 'human_input_needed');
    expect(escalationAlerts).toHaveLength(1);
    expect(escalationAlerts[0]!.fingerprint).toBe(
      getAdvisorWatchdogEscalationAlertFingerprint(ws.id),
    );
    expect(
      daemon.store.listAlerts(ws.id).some((a) => a.kind === 'pane_stalled'),
    ).toBe(true);

    // External non-watchdog `daemon` task event (e.g. verification/merge) MUST still count as progress
    const externalDaemonEvent = daemon.store.addTaskEvent({
      taskId: task.id,
      workspaceId: ws.id,
      type: 'verified',
      actor: 'daemon',
      summary: 'Task HEAD verified cleanly',
      payload: { sha: 'abc1234' },
    });
    expect(
      daemon.store.getLatestNonWatchdogTaskEvent(ws.id, ADVISOR_WATCHDOG_MESSAGE_PREFIX)?.id,
    ).toBe(externalDaemonEvent.id);

    fakeNowMs += 120_000;
    const resumedWake = await daemon.advisorWatchdog.tickWorkspace(ws.id);
    expect(resumedWake.outcome).toBe('woke');
    expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(1);
    expect(daemon.store.getAlert(escalationAlerts[0]!.id)!.acknowledged).toBe(true);
    expect(writes.length).toBeGreaterThan(0);
  });

  it('keeps persisted watchdog escalation alert blocking across stop()+start() when no progress occurred, and auto-acknowledges it on real progress or human input without bypassing independent blockers', async () => {
    const root = createTempDir('24h-t137-restart-');
    const repoDir = join(root, 'repo');
    const dataDir = join(root, 'data');
    initGitRepo(repoDir);

    let fakeNowMs = Date.now();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
      enableAdvisorWatchdog: false,
      advisorWatchdogNow: () => fakeNowMs,
      advisorWatchdogMaxIneffectiveWakes: DEFAULT_ADVISOR_WATCHDOG_MAX_INEFFECTIVE_WAKES,
      silenceIdleMs: 120,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Restart Recovery Squad',
      repoPath: repoDir,
      worktreeEnabled: false,
      mergeAuthority: 'advisor',
      draftWaitMs: 150,
      advisorWatchdogEnabled: true,
      advisorWatchdogCooldownSeconds: 60,
      panes: [
        makeQuietNodePane('Advisor', 'advisor', 0),
        makeQuietNodePane('Dev', 'dev', 1),
      ],
    });
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;
    const devPane = ws.panes.find((p) => p.role === 'dev')!;

    daemon.ptyManager.startPane(ws.id, advisorPane.id);
    daemon.ptyManager.startPane(ws.id, devPane.id);
    daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
    daemon.ptyManager.reportStatus(ws.id, devPane.id, 'idle', 'manual');

    const task = daemon.store.createTask(ws.id, {
      title: 'Stalled task across watchdog restart',
      status: 'active',
      assignedPaneId: devPane.id,
    })!;

    const wsUrl = daemon.url.replace(/^http/, 'ws') + '/ws';
    const client = new WebSocket(wsUrl);
    const wsEvents: WsServerEvent[] = [];
    client.on('message', (raw) => {
      try {
        wsEvents.push(JSON.parse(raw.toString()) as WsServerEvent);
      } catch {
        // ignore
      }
    });
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.once('error', reject);
    });
    client.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: ws.id }));

    const countPatrolWakes = () =>
      daemon.store.listHandoffs(ws.id).filter((h) => h.kind === 'patrol_wake').length;

    const driveToCap = async (initialCount = 0): Promise<Alert> => {
      for (let i = initialCount + 1; i <= DEFAULT_ADVISOR_WATCHDOG_MAX_INEFFECTIVE_WAKES; i += 1) {
        fakeNowMs += 120_000;
        daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
        const res = await daemon.advisorWatchdog.tickWorkspace(ws.id);
        expect(res.outcome).toBe('woke');
        expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(i);
        expect(
          await waitForCondition(
            () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
            1_000,
          ),
        ).toBe(true);
      }
      fakeNowMs += 120_000;
      daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
      const capped = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(capped).toMatchObject({
        outcome: 'skipped',
        reason: 'ineffective_wake_cap_reached',
      });
      const persisted = daemon.store
        .listAlerts(ws.id, { unacknowledgedOnly: true })
        .find(
          (a) =>
            a.kind === 'human_input_needed' &&
            a.fingerprint === getAdvisorWatchdogEscalationAlertFingerprint(ws.id),
        );
      expect(persisted).toBeDefined();
      return persisted!;
    };

    try {
      const baseActivityMs = Math.max(
        Date.parse(daemon.ptyManager.getPaneState(advisorPane).startedAt ?? '0'),
        daemon.ptyManager.getPaneIdleSinceMs(advisorPane.id) ?? 0,
      );
      fakeNowMs = baseActivityMs;

      // 1. Reach cap -> persisted watchdog escalation alert1
      const alert1 = await driveToCap(0);
      expect(countPatrolWakes()).toBe(3);

      // 2. Simulate daemon restart / watchdog stop()+start() clearing in-memory ineffectiveWakeState
      daemon.advisorWatchdog.stop();
      daemon.advisorWatchdog.start();
      expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(0);

      // 2a. With NO progress after restart, persisted alert MUST stay unacknowledged and block wakes (no wake storm)
      fakeNowMs += 120_000;
      expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
        outcome: 'skipped',
        reason: 'human_blocked_alert',
      });
      fakeNowMs += 120_000;
      expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
        outcome: 'skipped',
        reason: 'human_blocked_alert',
      });
      expect(countPatrolWakes()).toBe(3);
      expect(daemon.store.getAlert(alert1.id)!.acknowledged).toBe(false);

      // 2b. Once real task progress occurs after alert1.createdAt, watchdog auto-acks alert1 and resumes waking
      await new Promise((resolve) => setTimeout(resolve, 25));
      daemon.store.updateTask(ws.id, task.id, {
        status: 'review',
        conclusion: 'Implemented fix and moved to review',
      });
      fakeNowMs += 120_000;
      const wakeAfterRestartProgress = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(wakeAfterRestartProgress.outcome).toBe('woke');
      expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(1);
      expect(daemon.store.getAlert(alert1.id)!.acknowledged).toBe(true);
      expect(
        await waitForCondition(
          () =>
            wsEvents.some(
              (ev) =>
                ev.type === 'alert:updated' &&
                ev.alert.id === alert1.id &&
                ev.alert.acknowledged === true,
            ),
          1_000,
        ),
      ).toBe(true);
      expect(
        await waitForCondition(
          () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
          1_000,
        ),
      ).toBe(true);

      // 3. Drive to cap again -> alert2, restart watchdog, add independent human_input_needed blocker
      const alert2 = await driveToCap(1);
      daemon.advisorWatchdog.stop();
      daemon.advisorWatchdog.start();
      const independentAlert = daemon.store.createAlert({
        workspaceId: ws.id,
        kind: 'human_input_needed',
        severity: 'error',
        title: 'Manual conflict resolution required',
        message: 'Resolve merge conflict before continuing',
      });

      // 3a. Human input after alert2.createdAt auto-acks alert2 ONLY while keeping independentAlert active
      await new Promise((resolve) => setTimeout(resolve, 25));
      daemon.ptyManager.writeInput(advisorPane.id, 'investigating', true);
      const humanInputAtMs = Date.parse(
        daemon.ptyManager.getPaneState(advisorPane).lastHumanInputAt!,
      );
      fakeNowMs = humanInputAtMs + 50;
      const tickDuringDraft = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(tickDuringDraft).toMatchObject({
        outcome: 'skipped',
        reason: 'draft_shield_active',
      });
      expect(daemon.store.getAlert(alert2.id)!.acknowledged).toBe(true);
      expect(daemon.store.getAlert(independentAlert.id)!.acknowledged).toBe(false);

      // After Draft Shield + silence expire, independentAlert MUST still block Guard 6
      await new Promise((resolve) => setTimeout(resolve, 220));
      daemon.ptyManager.reportStatus(ws.id, advisorPane.id, 'idle', 'manual');
      fakeNowMs =
        Math.max(
          Date.now(),
          Date.parse(daemon.ptyManager.getPaneState(advisorPane).lastHumanInputAt ?? '0'),
          Date.parse(daemon.ptyManager.getPaneState(advisorPane).lastOutputAt ?? '0'),
        ) + 120_000;
      expect(await daemon.advisorWatchdog.tickWorkspace(ws.id)).toMatchObject({
        outcome: 'skipped',
        reason: 'human_blocked_alert',
      });

      // Once independentAlert is acknowledged, watchdog resumes waking cleanly
      daemon.store.acknowledgeAlert(ws.id, independentAlert.id);
      const wakeAfterIndependentCleared = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(wakeAfterIndependentCleared.outcome).toBe('woke');
      expect(daemon.advisorWatchdog.getIneffectiveWakeCount(ws.id)).toBe(1);
      expect(
        await waitForCondition(
          () => !daemon.ptyManager.hasPendingAutomatedDeliveries(advisorPane.id),
          1_000,
        ),
      ).toBe(true);

      // 4. Drive to cap a third time -> alert3, restart watchdog, team_working clears alert3 cleanly
      const alert3 = await driveToCap(1);
      daemon.advisorWatchdog.stop();
      daemon.advisorWatchdog.start();
      daemon.ptyManager.reportStatus(ws.id, devPane.id, 'working', 'manual');
      fakeNowMs += 120_000;
      const teamWorkingTick = await daemon.advisorWatchdog.tickWorkspace(ws.id);
      expect(teamWorkingTick).toMatchObject({
        outcome: 'skipped',
        reason: 'team_working',
      });
      expect(daemon.store.getAlert(alert3.id)!.acknowledged).toBe(true);
    } finally {
      client.close();
    }
  });
});
