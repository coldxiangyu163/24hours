import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
  DEFAULT_ADVISOR_WATCHDOG_ENABLED,
  DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  type WorkspaceConfig,
} from '@24hours/shared';
import {
  ADVISOR_WATCHDOG_MESSAGE_PREFIX,
  AdvisorWatchdog,
  DaemonStore,
  LATEST_SCHEMA_VERSION,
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

    // Guard 6: Unacknowledged human_input_needed & review_escalated alerts skip waking Advisor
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
});
