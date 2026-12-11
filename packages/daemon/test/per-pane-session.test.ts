import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isatty } from 'node:tty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PaneConfig } from '@24hours/shared';
import {
  CliScanner,
  DaemonStore,
  LATEST_SCHEMA_VERSION,
  PtyManager,
  claudeSessionFileExists,
  codexSessionFileExists,
  extractAgyConversationIdFromLog,
  extractCapturedSessionIdFromOutput,
  geminiSessionFileExists,
  hasSavedSessionFiles,
  isCapturedSessionResumable,
  listSchemaMigrations,
  openDaemonDatabase,
  resolvePaneLogFilePath,
  resolvePaneSessionDir,
  startDaemonServer,
  type DaemonServerHandle,
} from '../src/index.js';
import { autoRestartDelayMs } from '../src/ptyManager.js';

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(): string {
  const repoDir = makeTempDir('24h-session-iso-repo-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@24hours.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', '24hours Test'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# Session Isolation Test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  return repoDir;
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 5_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T = await check();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    last = await check();
  }
  return last;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Per-pane session isolation helpers & DB migration v6', () => {
  it('extracts latest active agy conversation UUID and ignores read-only lookup lines', () => {
    const sampleLog = [
      'I1126 19:06:55.099 server.go:3530] GetConversationDetail: found conversation 11111111-1111-4111-8111-111111111111 (active=false)',
      'I1126 19:06:55.124 common.go:496] Created conversation 22222222-2222-4222-8222-222222222222 (backend=cloud)',
      'I1126 19:06:55.125 conversation_manager.go:1282] Streaming conversation 22222222-2222-4222-8222-222222222222',
      'I1126 19:06:55.200 server.go:3530] GetConversationDetail: found conversation 33333333-3333-4333-8333-333333333333 (active=false)',
      'I1126 19:34:15.053 manager.go:1190] Full redraw completed (RerenderAll) for conversation E8D621D5-ABAA-4EC3-9FD8-C087ED19833C (epoch 0, items 25) in 2ms',
    ].join('\n');

    expect(extractAgyConversationIdFromLog(sampleLog)).toBe(
      'e8d621d5-abaa-4ec3-9fd8-c087ed19833c',
    );
    expect(
      extractAgyConversationIdFromLog(
        'GetConversationDetail: found conversation 11111111-1111-4111-8111-111111111111',
      ),
    ).toBeUndefined();
  });

  it('extracts codex & opencode session IDs from clean output', () => {
    expect(
      extractCapturedSessionIdFromOutput(
        'codex',
        'OpenAI Codex v0.169.0\nsession id: 9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab\n',
      ),
    ).toBe('9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab');
    expect(
      extractCapturedSessionIdFromOutput('opencode', 'ready session id: ses_abc123456789'),
    ).toBe('ses_abc123456789');
  });

  it('detects saved session files across flat and nested session dirs, claude projects, gemini chats, and codex rollouts', () => {
    const dir = makeTempDir('24h-session-files-');
    expect(hasSavedSessionFiles(dir)).toBe(false);

    // Hidden / empty / lock files must not trigger --continue
    writeFileSync(join(dir, '.lock'), '123', 'utf8');
    writeFileSync(join(dir, 'empty.jsonl'), '', 'utf8');
    expect(hasSavedSessionFiles(dir)).toBe(false);

    // Nested subdirectory session file (e.g. omp/pi per-cwd subdir)
    const nested = join(dir, '--repo-path--');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'session-1.jsonl'), '{"type":"session"}\n', 'utf8');
    expect(hasSavedSessionFiles(dir)).toBe(true);

    // Claude session file lookup respecting CLAUDE_CONFIG_DIR
    const fakeClaudeDir = makeTempDir('24h-fake-claude-');
    const claudeUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    expect(claudeSessionFileExists(claudeUuid, { env: { CLAUDE_CONFIG_DIR: fakeClaudeDir } })).toBe(
      false,
    );
    const claudeProjDir = join(fakeClaudeDir, 'projects', '-tmp-demo');
    mkdirSync(claudeProjDir, { recursive: true });
    writeFileSync(join(claudeProjDir, `${claudeUuid}.jsonl`), '{"role":"user"}\n', 'utf8');
    expect(claudeSessionFileExists(claudeUuid, { env: { CLAUDE_CONFIG_DIR: fakeClaudeDir } })).toBe(
      true,
    );

    // Gemini session file lookup under ~/.gemini/tmp/*/chats/
    const fakeHome = makeTempDir('24h-fake-home-');
    const geminiUuid = '12345678-9abc-4def-8012-3456789abcde';
    expect(geminiSessionFileExists(geminiUuid, { homeDir: fakeHome })).toBe(false);
    const geminiChats = join(fakeHome, '.gemini', 'tmp', 'demo-project', 'chats');
    mkdirSync(geminiChats, { recursive: true });
    writeFileSync(join(geminiChats, 'session-2026-11-27-12345678.json'), '{}', 'utf8');
    expect(geminiSessionFileExists(geminiUuid, { homeDir: fakeHome })).toBe(true);

    // Codex rollout lookup under <CODEX_HOME>/sessions/<yyyy>/<mm>/<dd>/: a printed ID with no (or an empty)
    // rollout is not resumable
    const fakeCodexHome = makeTempDir('24h-fake-codex-');
    const codexEnv = { env: { CODEX_HOME: fakeCodexHome } };
    const codexUuid = '01a25f38-86d8-7132-9dfd-6db53e882af4';
    expect(codexSessionFileExists(codexUuid, codexEnv)).toBe(false);
    const codexDay = join(fakeCodexHome, 'sessions', '2026', '12', '10');
    mkdirSync(codexDay, { recursive: true });
    const rollout = join(codexDay, `rollout-2026-12-10T10-00-00-${codexUuid}.jsonl`);
    writeFileSync(rollout, '', 'utf8');
    expect(codexSessionFileExists(codexUuid, codexEnv)).toBe(false);
    writeFileSync(rollout, '{"type":"session_meta"}\n', 'utf8');
    expect(codexSessionFileExists(codexUuid.toUpperCase(), codexEnv)).toBe(true);
    expect(isCapturedSessionResumable('codex', codexUuid, codexEnv)).toBe(true);
    expect(isCapturedSessionResumable('codex', '01a25f38-0000-7000-8000-000000000000', codexEnv)).toBe(false);
    // Adapters whose session store is unknown keep trusting the captured ID
    expect(isCapturedSessionResumable('opencode', 'ses_9876543210')).toBe(true);
  });

  it('persists pane session_id via SQLite v6 without leaking into .24hours/workspace.json and clears it on adapter change', () => {
    const repoDir = initTempGitRepo();
    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);

    try {
      expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(6);
      expect(listSchemaMigrations(db.db).map((m) => m.version)).toContain(6);

      const ws = store.createWorkspace({
        name: 'Session DB WS',
        repoPath: repoDir,
        worktreeEnabled: false,
        panes: [
          {
            name: 'Advisor',
            role: 'advisor',
            adapterId: 'agy',
            permissionScope: 'read-only',
            autoRestart: false,
            persistent: true,
            order: 0,
          },
        ],
      });
      // Opt in to workspace.json syncing
      store.syncRepoWorkspaceConfig(ws, true);
      const paneId = ws.panes[0].id;

      const updated = store.setPaneSessionId(paneId, '466fb6ee-b641-43ac-b7bd-7d1faaa408b4')!;
      expect(updated.sessionId).toBe('466fb6ee-b641-43ac-b7bd-7d1faaa408b4');
      expect(store.getPane(paneId)?.sessionId).toBe('466fb6ee-b641-43ac-b7bd-7d1faaa408b4');

      // Force sync workspace.json and verify sessionId is NEVER written to repo config
      const refreshedWs = store.getWorkspace(ws.id)!;
      store.syncRepoWorkspaceConfig(refreshedWs, true);
      const repoConfigJson = JSON.parse(
        readFileSync(join(repoDir, '.24hours', 'workspace.json'), 'utf8'),
      ) as { panes: Array<Record<string, unknown>> };
      expect(repoConfigJson.panes[0].sessionId).toBeUndefined();

      // Updating unrelated field preserves sessionId
      const renamed = store.updatePane(ws.id, paneId, { name: 'Advisor Renamed' })!;
      expect(renamed.sessionId).toBe('466fb6ee-b641-43ac-b7bd-7d1faaa408b4');

      // Changing adapterId clears sessionId so an agy UUID is never fed into claude
      const switched = store.updatePane(ws.id, paneId, { adapterId: 'claude' })!;
      expect(switched.sessionId).toBeUndefined();
    } finally {
      db.close();
    }
  });
});

describe('Per-pane spawn isolation across all 4 modes', () => {
  it('isolates session_dir (omp/pi), explicit_uuid (claude/gemini), log_capture (agy), and captured_id (codex/opencode) when siblings share cwd', () => {
    const dataDir = makeTempDir('24h-iso-specs-');
    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    const scanner = new CliScanner();
    const ptyManager = new PtyManager({
      store,
      scanner,
      dataDir,
      daemonUrl: 'http://127.0.0.1:24042',
    });

    const mkPane = (overrides: Partial<PaneConfig>): PaneConfig => ({
      id: 'pane_a',
      workspaceId: 'ws_iso',
      name: 'Pane',
      role: 'review',
      adapterId: 'omp',
      permissionScope: 'read-only',
      autoRestart: false,
      persistent: true,
      order: 0,
      ...overrides,
    });

    try {
      // 1. Two omp panes get two physically distinct --session-dir paths; empty dir omits --continue
      const omp1Dir = resolvePaneSessionDir(dataDir, 'pane_omp_1');
      const omp2Dir = resolvePaneSessionDir(dataDir, 'pane_omp_2');
      expect(omp1Dir).not.toBe(omp2Dir);

      const omp1Fresh = ptyManager.resolveSpawnSpecForPane(
        mkPane({ id: 'pane_omp_1', adapterId: 'omp' }),
        { resume: true, hasSiblingInSameCwd: true },
      );
      expect(omp1Fresh.args).toContain('--session-dir');
      expect(omp1Fresh.args).toContain(omp1Dir);
      expect(omp1Fresh.args).not.toContain('--continue');

      // Once pane 1 has a saved session file, ONLY pane 1 gets --continue; pane 2 stays clean
      writeFileSync(join(omp1Dir, 'session.jsonl'), '{"id":"s1"}\n', 'utf8');
      const omp1Resumed = ptyManager.resolveSpawnSpecForPane(
        mkPane({ id: 'pane_omp_1', adapterId: 'omp' }),
        { resume: true, hasSiblingInSameCwd: true },
      );
      const omp2StillFresh = ptyManager.resolveSpawnSpecForPane(
        mkPane({ id: 'pane_omp_2', adapterId: 'omp' }),
        { resume: true, hasSiblingInSameCwd: true },
      );
      expect(omp1Resumed.args).toContain('--continue');
      expect(omp2StillFresh.args).toContain(omp2Dir);
      expect(omp2StillFresh.args).not.toContain('--continue');

      // 2. Claude explicit_uuid: uses --session-id until file exists on disk, then --resume <uuid>
      const claudeUuid = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb';
      const claudeFresh = ptyManager.resolveSpawnSpecForPane(
        mkPane({ id: 'pane_c1', adapterId: 'claude', sessionId: claudeUuid }),
        { resume: true, hasSiblingInSameCwd: true, persistedSessionExists: false },
      );
      expect(claudeFresh.args).toContain('--session-id');
      expect(claudeFresh.args).toContain(claudeUuid);
      expect(claudeFresh.args).not.toContain('--resume');
      expect(claudeFresh.args).not.toContain('--continue');

      const claudeResume = ptyManager.resolveSpawnSpecForPane(
        mkPane({ id: 'pane_c1', adapterId: 'claude', sessionId: claudeUuid }),
        { resume: true, hasSiblingInSameCwd: true, persistedSessionExists: true },
      );
      expect(claudeResume.args).toContain('--resume');
      expect(claudeResume.args).toContain(claudeUuid);
      expect(claudeResume.args).not.toContain('--session-id');

      // 3. agy log_capture: NEVER passes shared --continue when sibling shares cwd & no sessionId yet;
      //    once sessionId is captured, resumes strictly with --conversation <sessionId>
      const agyUnassigned = ptyManager.resolveSpawnSpecForPane(
        mkPane({ id: 'pane_agy_1', adapterId: 'agy' }),
        { resume: true, hasSiblingInSameCwd: true },
      );
      expect(agyUnassigned.args).toContain('--log-file');
      expect(agyUnassigned.args).toContain(resolvePaneLogFilePath(dataDir, 'agy', 'pane_agy_1'));
      expect(agyUnassigned.args).not.toContain('--continue');
      expect(agyUnassigned.args).not.toContain('--conversation');

      const agyUuid = '466fb6ee-b641-43ac-b7bd-7d1faaa408b4';
      const agyTargeted = ptyManager.resolveSpawnSpecForPane(
        mkPane({ id: 'pane_agy_1', adapterId: 'agy', sessionId: agyUuid }),
        { resume: true, hasSiblingInSameCwd: true },
      );
      expect(agyTargeted.args).toContain('--conversation');
      expect(agyTargeted.args).toContain(agyUuid);
      expect(agyTargeted.args).not.toContain('--continue');

      // 4. codex & opencode captured_id: suppress shared resume --last / -c when sibling shares cwd;
      //    resume exact ID when captured
      const codexBlocked = ptyManager.resolveSpawnSpecForPane(
        mkPane({ id: 'pane_codex_1', adapterId: 'codex' }),
        { resume: true, hasSiblingInSameCwd: true },
      );
      expect(codexBlocked.args).not.toContain('resume');
      expect(codexBlocked.args).not.toContain('--last');

      const codexTargeted = ptyManager.resolveSpawnSpecForPane(
        mkPane({ id: 'pane_codex_1', adapterId: 'codex', sessionId: 'c0de0000-1111-4222-8333-444444444444' }),
        { resume: true, hasSiblingInSameCwd: true, persistedSessionExists: true },
      );
      expect(codexTargeted.args.slice(0, 2)).toEqual([
        'resume',
        'c0de0000-1111-4222-8333-444444444444',
      ]);

      // A captured ID that was never saved is not resumed, and does not fall back to the shared `resume --last`
      const codexUnsaved = ptyManager.resolveSpawnSpecForPane(
        mkPane({ id: 'pane_codex_1', adapterId: 'codex', sessionId: 'c0de0000-1111-4222-8333-444444444444' }),
        { resume: true, persistedSessionExists: false },
      );
      expect(codexUnsaved.args).not.toContain('resume');
      expect(codexUnsaved.args).not.toContain('--last');
      expect(codexUnsaved.sessionId).toBeUndefined();

      const opencodeBlocked = ptyManager.resolveSpawnSpecForPane(
        mkPane({ id: 'pane_oc_1', adapterId: 'opencode' }),
        { resume: true, hasSiblingInSameCwd: true },
      );
      expect(opencodeBlocked.args).not.toContain('-c');

      const opencodeTargeted = ptyManager.resolveSpawnSpecForPane(
        mkPane({ id: 'pane_oc_1', adapterId: 'opencode', sessionId: 'ses_9876543210' }),
        { resume: true, hasSiblingInSameCwd: true },
      );
      expect(opencodeTargeted.args.slice(0, 2)).toEqual(['-s', 'ses_9876543210']);
    } finally {
      ptyManager.stopAll();
      db.close();
    }
  });

  it('captures distinct agy conversation UUIDs from per-pane --log-file across two sibling panes in the same cwd and restarts each with its own --conversation', async () => {
    const dataDir = makeTempDir('24h-agy-live-sim-');
    const dbPath = join(dataDir, 'daemon.db');
    const repoDir = initTempGitRepo();
    const recordDir = makeTempDir('24h-agy-args-');

    // Executable fake agy binary that records its argv and writes realistic agy conversation logs to --log-file
    const fakeAgyScript = join(dataDir, 'fake-agy.mjs');
    writeFileSync(
      fakeAgyScript,
      `#!${process.execPath}
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const paneId = process.env.TWENTYFOUR_PANE_ID || 'unknown';
const logIdx = args.indexOf('--log-file');
const logFile = logIdx >= 0 ? args[logIdx + 1] : null;
const convIdx = args.indexOf('--conversation');
const convArg = convIdx >= 0 ? args[convIdx + 1] : null;
const fakeUuid = process.env.FAKE_CONV_UUID;

appendFileSync(
  join(${JSON.stringify(recordDir)}, paneId + '.jsonl'),
  JSON.stringify({ args, convArg }) + '\\n',
  'utf8',
);

if (logFile) {
  const id = convArg || fakeUuid;
  const verb = convArg ? 'Resuming' : 'Created';
  writeFileSync(
    logFile,
    \`I1127 12:00:00.001 common.go:496] \${verb} conversation \${id} (backend=cloud)\\n\`,
    'utf8',
  );
}

process.stdout.write('FAKE_AGY_READY ' + (convArg || fakeUuid) + '\\n');
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    chmodSync(fakeAgyScript, 0o755);

    const uuidA = '11111111-aaaa-4bbb-8ccc-000000000001';
    const uuidB = '22222222-aaaa-4bbb-8ccc-000000000002';

    const daemon1 = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon1);

    const ws = daemon1.store.createWorkspace({
      name: 'Dual AGY WS',
      repoPath: repoDir,
      worktreeEnabled: false,
      panes: [
        {
          name: 'Advisor',
          role: 'advisor',
          adapterId: 'agy',
          command: fakeAgyScript,
          env: { FAKE_CONV_UUID: uuidA },
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
        {
          name: 'Review B',
          role: 'review',
          adapterId: 'agy',
          command: fakeAgyScript,
          env: { FAKE_CONV_UUID: uuidB },
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 1,
        },
      ],
    });
    const [paneA, paneB] = ws.panes;

    // 1. First launch of both panes in the exact same repoDir
    daemon1.ptyManager.startPane(ws.id, paneA.id);
    daemon1.ptyManager.startPane(ws.id, paneB.id);

    // Wait for both fake agy processes to emit logs and daemon to capture UUIDs
    await waitFor(
      () => ({
        a: daemon1.store.getPane(paneA.id)?.sessionId,
        b: daemon1.store.getPane(paneB.id)?.sessionId,
      }),
      (v) => v.a === uuidA && v.b === uuidB,
      5_000,
    );

    expect(daemon1.store.getPane(paneA.id)?.sessionId).toBe(uuidA);
    expect(daemon1.store.getPane(paneB.id)?.sessionId).toBe(uuidB);

    // 2. Restart both panes -> each MUST relaunch with `--conversation <its-own-uuid>` and NEVER `--continue`
    daemon1.ptyManager.restartPane(ws.id, paneA.id);
    daemon1.ptyManager.restartPane(ws.id, paneB.id);

    const readRuns = (paneId: string) => {
      const p = join(recordDir, `${paneId}.jsonl`);
      if (!existsSync(p)) return [];
      return readFileSync(p, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { args: string[]; convArg: string | null });
    };

    await waitFor(
      () => ({ a: readRuns(paneA.id).length, b: readRuns(paneB.id).length }),
      (v) => v.a >= 2 && v.b >= 2,
      5_000,
    );

    const runsA = readRuns(paneA.id);
    const runsB = readRuns(paneB.id);
    expect(runsA[0].convArg).toBeNull();
    expect(runsA[0].args).not.toContain('--continue');
    expect(runsA[1].convArg).toBe(uuidA);
    expect(runsA[1].args).not.toContain('--continue');

    expect(runsB[0].convArg).toBeNull();
    expect(runsB[0].args).not.toContain('--continue');
    expect(runsB[1].convArg).toBe(uuidB);
    expect(runsB[1].args).not.toContain('--continue');

    // 3. Full daemon restart (stopAll MUST preserve persisted sessions & DB session_id)
    await daemon1.stop();
    handles.pop();

    const daemon2 = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon2);

    // Starting panes in fresh daemon automatically resumes each pane's own conversation UUID!
    daemon2.ptyManager.startPane(ws.id, paneA.id);
    daemon2.ptyManager.startPane(ws.id, paneB.id);

    await waitFor(
      () => ({ a: readRuns(paneA.id).length, b: readRuns(paneB.id).length }),
      (v) => v.a >= 3 && v.b >= 3,
      5_000,
    );

    expect(readRuns(paneA.id)[2].convArg).toBe(uuidA);
    expect(readRuns(paneB.id)[2].convArg).toBe(uuidB);
  });

  it('preserves session_dir across daemon restart (stopAll) and purges it on pane deletion', async () => {
    const dataDir = makeTempDir('24h-session-purge-');
    const dbPath = join(dataDir, 'daemon.db');
    const repoDir = initTempGitRepo();

    const daemon1 = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon1);

    const ws = daemon1.store.createWorkspace({
      name: 'OMP Purge WS',
      repoPath: repoDir,
      worktreeEnabled: false,
      panes: [
        {
          name: 'Dev OMP',
          role: 'dev',
          adapterId: 'omp',
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    const paneId = ws.panes[0].id;
    const sessionDir = resolvePaneSessionDir(dataDir, paneId);
    mkdirSync(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, 'saved.jsonl');
    writeFileSync(sessionFile, '{"type":"session"}\n', 'utf8');

    // Populate session map and stop daemon (stopAll) -> session dir MUST survive!
    daemon1.ptyManager.getPaneState(ws.panes[0]);
    await daemon1.stop();
    handles.pop();
    expect(existsSync(sessionFile)).toBe(true);

    // Reopen daemon -> deleting pane MUST purge session dir cleanly
    const daemon2 = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon2);

    daemon2.ptyManager.removePaneSession(ws.id, paneId);
    expect(existsSync(sessionDir)).toBe(false);
  });

  it('routes Advisor unified intake without prematurely provisioning a worktree or moving out of inbox until Dev is assigned', async () => {
    const dataDir = makeTempDir('24h-advisor-intake-');
    const repoDir = initTempGitRepo();

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Advisor Intake WS',
      repoPath: repoDir,
      worktreeEnabled: true,
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
        {
          name: 'Advisor',
          role: 'advisor',
          adapterId: 'shell',
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 1,
        },
      ],
    });
    const devPane = ws.panes.find((p) => p.role === 'dev')!;
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;

    daemon.ptyManager.startPane(ws.id, devPane.id);
    daemon.ptyManager.startPane(ws.id, advisorPane.id);

    const task = daemon.store.createTask(ws.id, {
      title: 'Advisor triages before Dev',
      status: 'inbox',
    })!;

    // 1. Hand off to Advisor with kind='assign' -> stays in inbox, NO worktree created yet!
    const intakeRes = await daemon.orchestrator.handoffTask(ws.id, task.id, {
      toPaneId: advisorPane.id,
      kind: 'assign',
      message: 'Please triage and decide how to split or dispatch',
      respectDraftShield: false,
    });
    expect(intakeRes.task.status).toBe('inbox');
    expect(intakeRes.task.assignedPaneId).toBe(advisorPane.id);
    expect(intakeRes.task.worktreePath).toBeUndefined();

    // 2. Advisor hands off to Dev with kind='assign' -> provisions worktree and moves to active!
    const devRes = await daemon.orchestrator.handoffTask(ws.id, task.id, {
      fromPaneId: advisorPane.id,
      toPaneId: devPane.id,
      kind: 'assign',
      message: 'Implement in isolated worktree',
      respectDraftShield: false,
    });
    expect(devRes.task.status).toBe('active');
    expect(devRes.task.assignedPaneId).toBe(devPane.id);
    expect(devRes.task.worktreePath).toBeTruthy();
  });
});

describe('Unsaved captured sessions', () => {
  it('drops a codex session ID that was never saved, launches fresh instead of resuming, and captures the new ID', async () => {
    const dataDir = makeTempDir('24h-codex-unsaved-');
    const repoDir = initTempGitRepo();
    const codexHome = makeTempDir('24h-codex-home-');
    const argsLog = join(dataDir, 'codex-args.jsonl');
    const unsavedId = '01a25f38-86d8-7132-9dfd-6db53e882af4';
    const freshId = '01a25f99-0000-7000-8000-000000000001';

    // Fake codex: `resume <id>` fails like the real CLI does for an unsaved session; a fresh launch prints its ID
    const fakeCodex = join(dataDir, 'fake-codex.mjs');
    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n', 'utf8');
if (args[0] === 'resume' && args[1] && args[1] !== '--last') {
  process.stdout.write('ERROR: No saved session found with ID ' + args[1] + '\\n');
  process.exit(1);
}
process.stdout.write('OpenAI Codex (fake)\\nsession id: ${freshId}\\n');
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    chmodSync(fakeCodex, 0o755);

    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      const daemon = await startDaemonServer({
        port: 0,
        dataDir,
        dbPath: ':memory:',
        enablePatrolScheduler: false,
        enableAutoStartPanes: false,
      });
      handles.push(daemon);

      const ws = daemon.store.createWorkspace({
        name: 'Codex Unsaved WS',
        repoPath: repoDir,
        worktreeEnabled: false,
        panes: [
          {
            name: 'Review',
            role: 'review',
            adapterId: 'codex',
            command: fakeCodex,
            args: [],
            permissionScope: 'read-only',
            autoRestart: false,
            persistent: true,
            order: 0,
          },
        ],
      });
      const pane = ws.panes[0]!;
      daemon.store.setPaneSessionId(pane.id, unsavedId);

      daemon.ptyManager.startPane(ws.id, pane.id);

      const captured = await waitFor(
        () => daemon.store.getPane(pane.id)?.sessionId,
        (id) => id === freshId,
      );
      expect(captured).toBe(freshId);
      const launches = readFileSync(argsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
      expect(launches).toHaveLength(1);
      expect(launches[0]).not.toContain('resume');
      expect(launches[0]).not.toContain(unsavedId);
      expect(daemon.ptyManager.getPaneState(daemon.store.getPane(pane.id)!).status).not.toBe('exited');
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }
  });
});

describe('Auto-restart after quick exits', () => {
  it('stops auto-restarting after five quick exits in a row and says so in the alert', async () => {
    const dataDir = makeTempDir('24h-quick-exit-');
    const repoDir = initTempGitRepo();
    const launchLog = join(dataDir, 'launches.log');
    const crashScript = join(dataDir, 'crash.mjs');
    writeFileSync(
      crashScript,
      `#!${process.execPath}
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(launchLog)}, 'launch\\n', 'utf8');
process.exit(1);
`,
      'utf8',
    );
    chmodSync(crashScript, 0o755);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      restartBackoffBaseMs: 10,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Quick Exit WS',
      repoPath: repoDir,
      worktreeEnabled: false,
      panes: [
        {
          name: 'Crasher',
          role: 'dev',
          adapterId: 'shell',
          command: crashScript,
          args: [],
          permissionScope: 'workspace-write',
          autoRestart: true,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = ws.panes[0]!;
    // node-pty 1.1.0 on macOS left an extra /dev/ptmx open on every launch, so a crash loop used up the system's PTYs.
    const countTtyFds = () => readdirSync('/dev/fd').filter((fd) => isatty(Number(fd))).length;
    const ttyFdsBefore = countTtyFds();
    daemon.ptyManager.startPane(ws.id, pane.id);

    const exitAlerts = await waitFor(
      () => daemon.store.listAlerts(ws.id).filter((alert) => alert.kind === 'pane_exited'),
      (alerts) => alerts.some((alert) => alert.message.includes('Auto-restart stopped')),
      10_000,
    );
    const countLaunches = () => readFileSync(launchLog, 'utf8').trim().split('\n').length;
    expect(countLaunches()).toBe(5);
    expect(exitAlerts).toHaveLength(5);
    expect(exitAlerts.find((alert) => alert.message.includes('Auto-restart stopped'))?.message).toContain(
      'after 5 quick exits in a row',
    );

    // No further launches once suspended
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(countLaunches()).toBe(5);

    // Each exited launch closes its PTY. Earlier tests' PTYs may still be closing, so the count can only drop.
    expect(await waitFor(countTtyFds, (count) => count <= ttyFdsBefore)).toBeLessThanOrEqual(ttyFdsBefore);
  });

  it('backs off by quick exits in a row and starts over after a longer run', () => {
    expect([0, 1, 2, 3, 4].map((streak) => autoRestartDelayMs(1_000, streak))).toEqual([
      1_000, 1_000, 2_000, 4_000, 8_000,
    ]);
    expect(autoRestartDelayMs(10_000, 4)).toBe(30_000);
  });
});

describe('Pane start failures', () => {
  it('raises an alert when an automatic restart cannot launch the pane', async () => {
    const dataDir = makeTempDir('24h-restart-fail-');
    const repoDir = initTempGitRepo();
    const crashScript = join(dataDir, 'crash.mjs');
    writeFileSync(crashScript, `#!${process.execPath}\nprocess.exit(1);\n`, 'utf8');
    chmodSync(crashScript, 0o755);

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      restartBackoffBaseMs: 10,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);
    const ws = daemon.store.createWorkspace({
      name: 'Restart Fail WS',
      repoPath: repoDir,
      worktreeEnabled: false,
      panes: [
        {
          name: 'Crasher',
          role: 'dev',
          adapterId: 'shell',
          command: crashScript,
          args: [],
          permissionScope: 'workspace-write',
          autoRestart: true,
          persistent: false,
          order: 0,
        },
      ],
    });
    const pane = ws.panes[0]!;
    daemon.ptyManager.startPane(ws.id, pane.id);
    // The scheduled restart fails the way it did once the system ran out of PTYs
    vi.spyOn(daemon.ptyManager, 'startPane').mockImplementation(() => {
      throw new Error('out of pty devices');
    });

    const alerts = await waitFor(
      () => daemon.store.listAlerts(ws.id),
      (list) => list.some((alert) => alert.title === 'Pane failed to start: Crasher'),
    );
    expect(alerts.find((alert) => alert.title === 'Pane failed to start: Crasher')).toMatchObject({
      kind: 'pane_exited',
      severity: 'error',
      paneId: pane.id,
      message:
        'Pane "Crasher" could not be restarted automatically: out of pty devices. Fix the cause, then start the pane manually.',
    });
  });

  it('raises an alert when a pane cannot be started with the daemon', async () => {
    const dataDir = makeTempDir('24h-boot-fail-');
    const repoDir = initTempGitRepo();
    const dbPath = join(dataDir, '24hours.db');
    const first = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    const ws = first.store.createWorkspace({
      name: 'Boot Fail WS',
      repoPath: repoDir,
      worktreeEnabled: false,
      autoStartPanes: true,
      panes: [
        {
          name: 'Shell',
          role: 'dev',
          adapterId: 'shell',
          args: [],
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
      ],
    });
    await first.stop();

    vi.spyOn(PtyManager.prototype, 'startPane').mockImplementation(() => {
      throw new Error('out of pty devices');
    });
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath,
      enablePatrolScheduler: false,
      enableAutoStartPanes: true,
    });
    handles.push(daemon);

    expect(daemon.store.listAlerts(ws.id)).toContainEqual(
      expect.objectContaining({
        kind: 'pane_exited',
        title: 'Pane failed to start: Shell',
        message:
          'Pane "Shell" could not be started with the daemon: out of pty devices. Fix the cause, then start the pane manually.',
      }),
    );
  });
});
