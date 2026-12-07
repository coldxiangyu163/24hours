import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  BUILTIN_ROLE_DEFAULT_PROMPTS,
  DEFAULT_AGENT_LANGUAGE,
  DEFAULT_SQUAD_TEMPLATE,
  SQUAD_DUAL_REVIEW_TEMPLATE,
  buildAgentLanguageDirective,
  buildHandoffLanguageReminder,
  composePaneSystemPrompt,
  type WorkspaceConfig,
} from '@24hours/shared';
import {
  CliScanner,
  DaemonStore,
  LATEST_SCHEMA_VERSION,
  PtyManager,
  listSchemaMigrations,
  openDaemonDatabase,
  resolvePanePromptRuleDir,
  startDaemonServer,
  type DaemonServerHandle,
} from '../src/index.js';

const tempDirs: string[] = [];
const handles: DaemonServerHandle[] = [];

function makeTempDir(prefix: string): string {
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
      GIT_AUTHOR_NAME: '24hours-test',
      GIT_AUTHOR_EMAIL: 'test@24hours.local',
      GIT_COMMITTER_NAME: '24hours-test',
      GIT_COMMITTER_EMAIL: 'test@24hours.local',
    },
  }).trim();
}

function initTempGitRepo(): string {
  const dir = makeTempDir('24h-lang-repo-');
  git(dir, ['init', '-b', 'main']);
  writeFileSync(join(dir, 'README.md'), '# test\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Task #67: agentLanguage persistence, dynamic built-in prompt inheritance & handoff reminders', () => {
  it('migrates SQLite v13 -> v14 idempotently, defaults legacy/unknown rows to auto, and persists agentLanguage via API', async () => {
    const dbPath = join(makeTempDir('24h-v14-mig-'), 'daemon.db');
    const repoDir = initTempGitRepo();
    const now = '2026-12-01T00:00:00.000Z';

    // Seed a realistic pre-v14 database without agent_language column
    const seedDb = new DatabaseSync(dbPath);
    seedDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main',
        worktree_base_dir TEXT,
        worktree_enabled INTEGER NOT NULL DEFAULT 1,
        worktree_link_paths_json TEXT NOT NULL DEFAULT '[]',
        worktree_setup_command TEXT,
        worktree_setup_command_source TEXT NOT NULL DEFAULT 'default',
        short_tmp_dir_enabled INTEGER NOT NULL DEFAULT 1,
        block_git_push INTEGER NOT NULL DEFAULT 1,
        block_git_push_source TEXT NOT NULL DEFAULT 'default',
        max_review_rounds INTEGER NOT NULL DEFAULT 2,
        review_mode TEXT NOT NULL DEFAULT 'single',
        merge_authority TEXT NOT NULL DEFAULT 'human',
        draft_wait_ms INTEGER NOT NULL DEFAULT 15000,
        stall_timeout_ms INTEGER NOT NULL DEFAULT 600000,
        advisor_watchdog_enabled INTEGER NOT NULL DEFAULT 1,
        advisor_watchdog_enabled_source TEXT NOT NULL DEFAULT 'default',
        advisor_watchdog_interval_seconds INTEGER NOT NULL DEFAULT 120,
        advisor_watchdog_cooldown_seconds INTEGER NOT NULL DEFAULT 600,
        verify_commands_json TEXT NOT NULL DEFAULT '[]',
        auto_start_panes INTEGER NOT NULL DEFAULT 0,
        repo_config_trusted INTEGER NOT NULL DEFAULT 1,
        untrusted_repo_config_json TEXT,
        last_task_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE panes (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        adapter_id TEXT NOT NULL,
        command TEXT,
        args_json TEXT,
        model TEXT,
        cwd TEXT,
        env_json TEXT,
        system_prompt TEXT,
        tab TEXT,
        permission_scope TEXT NOT NULL DEFAULT 'workspace-write',
        auto_restart INTEGER NOT NULL DEFAULT 1,
        persistent INTEGER NOT NULL DEFAULT 1,
        session_id TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE patrols (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        kind TEXT NOT NULL,
        interval_seconds INTEGER NOT NULL DEFAULT 300,
        command TEXT,
        url TEXT,
        target_pane_id TEXT,
        create_task_on_trigger INTEGER NOT NULL DEFAULT 1,
        wake_pane_on_trigger INTEGER NOT NULL DEFAULT 1,
        prompt_template TEXT,
        dedup_window_seconds INTEGER NOT NULL DEFAULT 1800,
        timeout_ms INTEGER,
        last_run_at TEXT,
        last_output_hash TEXT,
        last_outcome TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    for (let v = 1; v <= 13; v += 1) {
      seedDb
        .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(v, `m${v}`, now);
    }
    seedDb
      .prepare("INSERT INTO meta (key, value, updated_at) VALUES ('schema_version', '13', ?)")
      .run(now);
    seedDb
      .prepare(
        `INSERT INTO workspaces (id, name, repo_path, created_at, updated_at)
         VALUES ('ws_v13', 'Legacy V13 Workspace', ?, ?, ?)`,
      )
      .run(repoDir, now, now);
    seedDb.close();

    const migrated = openDaemonDatabase(dbPath);
    try {
      expect(migrated.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(14);
      expect(
        listSchemaMigrations(migrated.db).some(
          (m) => m.version === 14 && m.name === 'workspace_agent_language',
        ),
      ).toBe(true);

      const store = new DaemonStore(migrated);
      expect(store.getWorkspace('ws_v13')?.agentLanguage).toBe(DEFAULT_AGENT_LANGUAGE);

      // Corrupt/unknown column values safely fall back to 'auto'
      migrated.db
        .prepare("UPDATE workspaces SET agent_language = 'fr-FR' WHERE id = 'ws_v13'")
        .run();
      expect(store.getWorkspace('ws_v13')?.agentLanguage).toBe('auto');
    } finally {
      migrated.close();
    }

    // Reopening is idempotent
    const reopened = openDaemonDatabase(dbPath);
    try {
      expect(reopened.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    } finally {
      reopened.close();
    }

    // HTTP POST / PATCH persistence & validation
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-lang-api-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const badCreate = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bad Lang', repoPath: repoDir, agentLanguage: 'ja-JP' }),
    });
    expect(badCreate.status).toBe(400);

    const createRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Default Template WS',
        repoPath: repoDir,
        squadTemplateId: DEFAULT_SQUAD_TEMPLATE.id,
      }),
    });
    expect(createRes.status).toBe(201);
    const { workspace: created } = (await createRes.json()) as { workspace: WorkspaceConfig };
    expect(created.agentLanguage).toBe('auto');
    // Newly created default template workspaces leave systemPrompt empty in SQLite
    expect(created.panes.every((p) => p.systemPrompt === undefined)).toBe(true);

    const patchZh = await fetch(`${daemon.url}${API_ROUTES.workspace(created.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentLanguage: 'zh-CN' }),
    });
    expect(patchZh.status).toBe(200);
    const { workspace: updatedZh } = (await patchZh.json()) as { workspace: WorkspaceConfig };
    expect(updatedZh.agentLanguage).toBe('zh-CN');

    const badPatch = await fetch(`${daemon.url}${API_ROUTES.workspace(created.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentLanguage: 'es-ES' }),
    });
    expect(badPatch.status).toBe(400);
    expect(daemon.store.getWorkspace(created.id)?.agentLanguage).toBe('zh-CN');
  });

  it('keeps legacy DB built-in prompts replaceable by trusted .24hours/workspace.json while preserving custom user prompts', () => {
    const repoDir = initTempGitRepo();
    mkdirSync(join(repoDir, '.24hours'), { recursive: true });
    writeFileSync(
      join(repoDir, '.24hours', 'workspace.json'),
      JSON.stringify({
        panes: [
          {
            name: 'Dev',
            role: 'dev',
            adapterId: 'claude',
            permissionScope: 'workspace-write',
            autoRestart: true,
            persistent: true,
            order: 0,
            systemPrompt: 'Repo trusted Dev contract.',
          },
          {
            name: 'Review',
            role: 'review',
            adapterId: 'codex',
            permissionScope: 'read-only',
            autoRestart: true,
            persistent: true,
            order: 1,
            systemPrompt: 'Repo trusted Review contract.',
          },
        ],
      }),
      'utf8',
    );

    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    try {
      // Simulate a legacy workspace whose panes had old hard-copied built-in prompt strings in SQLite
      const legacyWs = store.createWorkspace({
        name: 'Legacy Prompt WS',
        repoPath: repoDir,
        panes: [
          {
            name: 'Dev',
            role: 'dev',
            adapterId: 'claude',
            permissionScope: 'workspace-write',
            autoRestart: true,
            persistent: true,
            order: 0,
            systemPrompt: BUILTIN_ROLE_DEFAULT_PROMPTS.dev,
          },
          {
            name: 'Review',
            role: 'review',
            adapterId: 'codex',
            permissionScope: 'read-only',
            autoRestart: true,
            persistent: true,
            order: 1,
            systemPrompt: 'User-authored custom Review prompt.',
          },
        ],
      });

      expect(legacyWs.repoConfigTrusted).toBe(false);
      expect(legacyWs.panes[0].systemPrompt).toBe(BUILTIN_ROLE_DEFAULT_PROMPTS.dev);
      expect(legacyWs.panes[1].systemPrompt).toBe('User-authored custom Review prompt.');

      const trusted = store.setWorkspaceRepoConfigTrust(legacyWs.id, true)!;
      // Built-in legacy prompt WAS replaced by trusted repo config; custom user prompt WAS preserved
      expect(trusted.workspace.panes[0].systemPrompt).toBe('Repo trusted Dev contract.');
      expect(trusted.workspace.panes[1].systemPrompt).toBe('User-authored custom Review prompt.');
    } finally {
      db.close();
    }
  });

  it('dynamically injects inherited default prompts + language directive into flag and codex_config adapters without mutating DB or shell panes', () => {
    const dataDir = makeTempDir('24h-pty-lang-');
    const repoDir = initTempGitRepo();
    const db = openDaemonDatabase(':memory:');
    const store = new DaemonStore(db);
    const scanner = new CliScanner();
    const ptyManager = new PtyManager({
      store,
      scanner,
      dataDir,
      daemonUrl: 'http://127.0.0.1:24042',
    });

    try {
      // 1. Dual-review workspace using SQUAD_DUAL_REVIEW_TEMPLATE + shell pane + flag/codex_config adapters
      const ws = store.createWorkspace({
        name: 'Dual Lang WS',
        repoPath: repoDir,
        agentLanguage: 'zh-CN',
        squadTemplateId: SQUAD_DUAL_REVIEW_TEMPLATE.id,
      });
      const devPane = ws.panes.find((p) => p.role === 'dev')!;
      const rawReviewAPane = ws.panes.find((p) => p.name === 'Review A')!;
      const reviewBPane = ws.panes.find((p) => p.name === 'Review B')!;
      // Use flag adapter (`omp`) on Review A and `codex` on Review B to exercise both flag & codex_config inheritance
      const reviewAPane = store.updatePane(ws.id, rawReviewAPane.id, { adapterId: 'omp' })!;
      const codexReviewB = store.updatePane(ws.id, reviewBPane.id, { adapterId: 'codex' })!;
      const shellPane = store.createPane(ws.id, {
        name: 'Shell',
        role: 'custom',
        adapterId: 'shell',
        permissionScope: 'workspace-write',
        autoRestart: false,
        persistent: false,
      })!;

      // Flag adapter (`claude` Dev): inherits dev_dual + zh-CN directive dynamically
      const devSpec = ptyManager.resolveSpawnSpecForPane(devPane);
      const devFlagIdx = devSpec.args.indexOf('--append-system-prompt');
      expect(devFlagIdx).toBeGreaterThanOrEqual(0);
      const devInjected = devSpec.args[devFlagIdx + 1];
      expect(devInjected).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.dev_dual);
      expect(devInjected).toContain(buildAgentLanguageDirective('zh-CN'));

      // Flag adapter (`omp` Review A): inherits review_a + zh-CN directive
      const reviewASpec = ptyManager.resolveSpawnSpecForPane(reviewAPane);
      const revAIdx = reviewASpec.args.indexOf('--append-system-prompt');
      expect(reviewASpec.args[revAIdx + 1]).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.review_a);
      expect(reviewASpec.args[revAIdx + 1]).toContain(buildAgentLanguageDirective('zh-CN'));

      // codex_config adapter (`codex` Review B): inherits review_b + zh-CN directive
      const reviewBSpec = ptyManager.resolveSpawnSpecForPane(codexReviewB);
      const cIdx = reviewBSpec.args.indexOf('-c');
      expect(cIdx).toBeGreaterThanOrEqual(0);
      expect(reviewBSpec.args[cIdx + 1]).toBe(
        `developer_instructions=${JSON.stringify(
          composePaneSystemPrompt({
            role: 'review',
            paneId: codexReviewB.id,
            paneName: codexReviewB.name,
            peerPanes: store.getWorkspace(ws.id)!.panes,
            agentLanguage: 'zh-CN',
          }),
        )}`,
      );

      // Shell pane: NEVER receives any system prompt or language directive
      const shellSpec = ptyManager.resolveSpawnSpecForPane(shellPane);
      expect(shellSpec.args.join(' ')).not.toContain('Language policy');
      expect(shellSpec.args.join(' ')).not.toContain('--append-system-prompt');
      expect(shellSpec.args.join(' ')).not.toContain('developer_instructions');

      // Custom prompt overrides built-in default while still appending workspace agentLanguage directive
      const customDev = store.updatePane(ws.id, devPane.id, {
        systemPrompt: 'Custom Dev override instructions.',
      })!;
      store.updateWorkspace(ws.id, { agentLanguage: 'en' });
      const customDevSpec = ptyManager.resolveSpawnSpecForPane(customDev);
      const customIdx = customDevSpec.args.indexOf('--append-system-prompt');
      expect(customDevSpec.args[customIdx + 1]).toBe(
        `Custom Dev override instructions.\n\n${buildAgentLanguageDirective('en')}`,
      );

      // SQLite rows were NEVER mutated with injected prompts or directives
      expect(store.getPane(reviewAPane.id)?.systemPrompt).toBeUndefined();
      expect(store.getPane(codexReviewB.id)?.systemPrompt).toBeUndefined();
      expect(store.getPane(devPane.id)?.systemPrompt).toBe('Custom Dev override instructions.');
    } finally {
      ptyManager.stopAll();
      db.close();
    }
  });

  it('appends compact language reminders to orchestrator Advisor Synthesis and Advisor Escalation handoffs', async () => {
    const repoDir = initTempGitRepo();
    const sha = git(repoDir, ['rev-parse', 'HEAD']);
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-orch-lang-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Orchestrator Lang WS',
      repoPath: repoDir,
      reviewMode: 'advisor_synthesizes',
      agentLanguage: 'zh-CN',
      worktreeEnabled: false,
      maxReviewRounds: 2,
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: false,
          order: 0,
        },
        {
          name: 'Review A',
          role: 'review',
          adapterId: 'shell',
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: false,
          order: 1,
        },
        {
          name: 'Review B',
          role: 'review',
          adapterId: 'shell',
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: false,
          order: 2,
        },
        {
          name: 'Advisor',
          role: 'advisor',
          adapterId: 'shell',
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: false,
          order: 3,
        },
      ],
    });
    const reviewA = ws.panes.find((p) => p.name === 'Review A')!;
    const reviewB = ws.panes.find((p) => p.name === 'Review B')!;
    const advisor = ws.panes.find((p) => p.name === 'Advisor')!;

    const task1 = daemon.store.createTask(ws.id, {
      title: '修复中文语言漂移问题',
      description: '确保评审与交接使用中文',
      status: 'review',
    });

    await daemon.orchestrator.recordReview(ws.id, task1.id, {
      reviewerPaneId: reviewA.id,
      decision: 'approved',
      summary: '逻辑核验通过',
      headSha: sha,
    });
    const synth = await daemon.orchestrator.recordReview(ws.id, task1.id, {
      reviewerPaneId: reviewB.id,
      decision: 'approved',
      summary: '安全检查通过',
      headSha: sha,
    });
    expect(synth.handoff?.toPaneId).toBe(advisor.id);
    expect(synth.handoff?.message).toContain('[Advisor Synthesis R1]');
    expect(synth.handoff?.message).toContain(buildHandoffLanguageReminder('zh-CN'));

    // Manual escalation via recordReview (`[Advisor Escalation]`) under `'auto'`
    daemon.store.updateWorkspace(ws.id, { agentLanguage: 'auto' });
    const task2 = daemon.store.createTask(ws.id, {
      title: '中文需求升级仲裁',
      description: '范围争议升级至 Advisor',
      status: 'review',
    });
    const escReview = await daemon.orchestrator.recordReview(ws.id, task2.id, {
      reviewerPaneId: reviewA.id,
      decision: 'escalated',
      summary: '需要 Advisor 决定范围边界',
      headSha: sha,
    });
    expect(escReview.handoff?.message).toContain('[Advisor Escalation]');
    expect(escReview.handoff?.message).toContain(buildHandoffLanguageReminder('auto'));

    // Manual escalation via handoffTask (`kind: 'advisor_escalation'`) under `'en'`
    daemon.store.updateWorkspace(ws.id, { agentLanguage: 'en' });
    const task3 = daemon.store.createTask(ws.id, {
      title: 'English escalation test',
      description: 'Escalate to advisor',
      status: 'review',
    });
    const escHandoff = await daemon.orchestrator.handoffTask(ws.id, task3.id, {
      toPaneId: advisor.id,
      fromPaneId: reviewA.id,
      kind: 'advisor_escalation',
      message: 'Need architectural ruling',
    });
    expect(escHandoff.handoff.message).toContain('[Advisor Escalation]');
    expect(escHandoff.handoff.message).toContain(buildHandoffLanguageReminder('en'));
  });

  it('launches real agy Advisor and Review B panes via --add-dir rule_dir, rewrites AGENTS.md on restart, and cleans up on delete', async () => {
    const repoDir = initTempGitRepo();
    const dataDir = makeTempDir('24h-agy-rule-dir-');
    const shimDir = makeTempDir('24h-agy-shim-');
    const probeScript = join(shimDir, 'agy-probe.mjs');

    // Probe script records received argv and reads <addDir>/AGENTS.md from disk into capture file
    writeFileSync(
      probeScript,
      `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const capturePath = process.env.CAPTURE_FILE;
const argv = process.argv.slice(2);
const addDirIdx = argv.indexOf('--add-dir');
const addDir = addDirIdx >= 0 ? argv[addDirIdx + 1] : null;
const agentsMdPath = addDir ? join(addDir, 'AGENTS.md') : null;
const agentsMd = agentsMdPath && existsSync(agentsMdPath) ? readFileSync(agentsMdPath, 'utf8') : null;
writeFileSync(capturePath, JSON.stringify({ argv, addDir, agentsMd }), 'utf8');
setTimeout(() => process.exit(0), 200);
`,
      'utf8',
    );

    const isWin = process.platform === 'win32';
    const shimPath = join(shimDir, isWin ? 'fake-agy.cmd' : 'fake-agy.sh');
    if (isWin) {
      writeFileSync(shimPath, `@echo off\r\n"${process.execPath}" "${probeScript}" %*\r\n`, 'utf8');
    } else {
      writeFileSync(
        shimPath,
        `#!/bin/sh\nexec "${process.execPath}" "${probeScript}" "$@"\n`,
        'utf8',
      );
      chmodSync(shimPath, 0o755);
    }

    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    // 1. Create 4-pane dual-review workspace (Advisor + Review B both use adapterId: 'agy')
    const createRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Dual AGY Rule Dir WS',
        repoPath: repoDir,
        worktreeEnabled: false,
        squadTemplateId: SQUAD_DUAL_REVIEW_TEMPLATE.id,
      }),
    });
    expect(createRes.status).toBe(201);
    const { workspace: ws } = (await createRes.json()) as { workspace: WorkspaceConfig };
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;
    const reviewBPane = ws.panes.find((p) => p.name === 'Review B')!;
    expect(advisorPane.adapterId).toBe('claude');
    expect(reviewBPane.adapterId).toBe('gemini');

    // Save agentLanguage: 'zh-CN' via PATCH API
    const patchLangRes = await fetch(`${daemon.url}${API_ROUTES.workspace(ws.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentLanguage: 'zh-CN' }),
    });
    expect(patchLangRes.status).toBe(200);

    const advisorCapture = join(shimDir, 'advisor-capture.json');
    const reviewBCapture = join(shimDir, 'review-b-capture.json');

    // Configure Advisor & Review B with `adapterId: 'agy'` and point to the lightweight agy shim
    for (const [pane, captureFile] of [
      [advisorPane, advisorCapture],
      [reviewBPane, reviewBCapture],
    ] as const) {
      const patchPaneRes = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, pane.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          adapterId: 'agy',
          command: shimPath,
          autoRestart: false,
          env: { CAPTURE_FILE: captureFile },
        }),
      });
      expect(patchPaneRes.status).toBe(200);
    }

    // 2. Start both Advisor & Review B through real daemon POST /start
    const startAdvisorRes = await fetch(
      `${daemon.url}${API_ROUTES.paneStart(ws.id, advisorPane.id)}`,
      { method: 'POST' },
    );
    expect(startAdvisorRes.status).toBe(200);
    const startReviewBRes = await fetch(
      `${daemon.url}${API_ROUTES.paneStart(ws.id, reviewBPane.id)}`,
      { method: 'POST' },
    );
    expect(startReviewBRes.status).toBe(200);

    type ProbeCapture = { argv: string[]; addDir: string | null; agentsMd: string | null };
    const readCapture = (path: string): ProbeCapture =>
      JSON.parse(readFileSync(path, 'utf8')) as ProbeCapture;

    await vi.waitFor(
      () => {
        expect(existsSync(advisorCapture)).toBe(true);
        expect(existsSync(reviewBCapture)).toBe(true);
      },
      { timeout: 5_000 },
    );

    const advisorRuleDir = resolvePanePromptRuleDir(dataDir, advisorPane.id);
    const reviewBRuleDir = resolvePanePromptRuleDir(dataDir, reviewBPane.id);

    const advCap1 = readCapture(advisorCapture);
    expect(advCap1.argv).toContain('--add-dir');
    expect(advCap1.addDir).toBe(advisorRuleDir);
    expect(advCap1.agentsMd).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.advisor_dual);
    expect(advCap1.agentsMd).toContain(buildAgentLanguageDirective('zh-CN'));

    const revBCap1 = readCapture(reviewBCapture);
    expect(revBCap1.argv).toContain('--add-dir');
    expect(revBCap1.addDir).toBe(reviewBRuleDir);
    expect(revBCap1.agentsMd).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.review_b);
    expect(revBCap1.agentsMd).toContain(buildAgentLanguageDirective('zh-CN'));

    // 3. Switch agentLanguage to 'en', set custom prompt on Review B, restart both via real POST /restart
    rmSync(advisorCapture, { force: true });
    rmSync(reviewBCapture, { force: true });

    const patchEnRes = await fetch(`${daemon.url}${API_ROUTES.workspace(ws.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentLanguage: 'en' }),
    });
    expect(patchEnRes.status).toBe(200);

    const patchCustomRes = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, reviewBPane.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ systemPrompt: 'Custom Review B audit focus.' }),
    });
    expect(patchCustomRes.status).toBe(200);

    expect(
      (
        await fetch(`${daemon.url}${API_ROUTES.paneRestart(ws.id, advisorPane.id)}`, {
          method: 'POST',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${daemon.url}${API_ROUTES.paneRestart(ws.id, reviewBPane.id)}`, {
          method: 'POST',
        })
      ).status,
    ).toBe(200);

    await vi.waitFor(
      () => {
        expect(existsSync(advisorCapture)).toBe(true);
        expect(existsSync(reviewBCapture)).toBe(true);
      },
      { timeout: 5_000 },
    );

    const advCap2 = readCapture(advisorCapture);
    expect(advCap2.agentsMd).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.advisor_dual);
    expect(advCap2.agentsMd).toContain(buildAgentLanguageDirective('en'));
    // Inherited Advisor DB row was NEVER mutated
    expect(daemon.store.getPane(advisorPane.id)?.systemPrompt).toBeUndefined();

    const revBCap2 = readCapture(reviewBCapture);
    expect(revBCap2.agentsMd).toBe(
      `Custom Review B audit focus.\n\n${buildAgentLanguageDirective('en')}\n`,
    );
    expect(revBCap2.agentsMd).not.toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.review_b);

    // 4. Deleting Advisor pane cleans up its ephemeral prompt rule directory on disk
    expect(existsSync(advisorRuleDir)).toBe(true);
    const deleteRes = await fetch(`${daemon.url}${API_ROUTES.pane(ws.id, advisorPane.id)}`, {
      method: 'DELETE',
    });
    expect(deleteRes.status).toBe(200);
    expect(existsSync(advisorRuleDir)).toBe(false);
  });
});
