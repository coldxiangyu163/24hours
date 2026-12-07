import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  API_ROUTES,
  GH_AUTH_REQUIRED_ERROR_CODE,
  GH_CLI_NOT_FOUND_ERROR_CODE,
  HOOK_ENV_VARS,
  PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE,
  type ExportPrResponse,
  type PrPreviewResponse,
  type Task,
  type VerifyCommand,
  type WsBoardUpdatedEvent,
} from '@24hours/shared';
import { LATEST_SCHEMA_VERSION, openDaemonDatabase } from '../src/db.js';
import {
  parseGitRemotesOutput,
  sanitizePrCliOutput,
  startDaemonServer,
  type DaemonServerHandle,
  type PrCommandRunner,
} from '../src/index.js';

interface RecordedPrCommand {
  binary: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

const handles: DaemonServerHandle[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initTempGitRepo(): string {
  const repoDir = makeTempDir('24h-pr-repo-');
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@24hours.local']);
  git(repoDir, ['config', 'user.name', '24hours Test']);
  writeFileSync(join(repoDir, 'README.md'), '# PR Export Test Repo\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'Initial commit']);
  return repoDir;
}

interface MockPrRunnerBehavior {
  remotesOutput?: string;
  ghVersionExitCode?: number;
  ghVersionStdout?: string;
  ghAuthExitCode?: number;
  ghAuthStderr?: string;
  gitPushExitCode?: number;
  gitPushStderr?: string;
  ghListStdout?: string;
  ghListExitCode?: number;
  ghCreateExitCode?: number;
  ghCreateStdout?: string;
  ghCreateStderr?: string;
  ghViewExitCode?: number;
  ghViewStdout?: string;
}

function createMockPrRunner(
  behavior: MockPrRunnerBehavior = {},
): {
  runner: PrCommandRunner;
  commands: RecordedPrCommand[];
  setBehavior: (patch: Partial<MockPrRunnerBehavior>) => void;
} {
  const state: Required<MockPrRunnerBehavior> = {
    remotesOutput: [
      'origin\thttps://user:secret_token@github.com/acme/demo.git (fetch)',
      'origin\thttps://user:secret_token@github.com/acme/demo.git (push)',
    ].join('\n'),
    ghVersionExitCode: 0,
    ghVersionStdout: 'gh version 2.65.0 (2026-01-01)\nhttps://github.com/cli/cli/releases/tag/v2.65.0\n',
    ghAuthExitCode: 0,
    ghAuthStderr: '',
    gitPushExitCode: 0,
    gitPushStderr: '',
    ghListStdout: '[]',
    ghListExitCode: 0,
    ghCreateExitCode: 0,
    ghCreateStdout: 'https://github.com/acme/demo/pull/42\n',
    ghCreateStderr: '',
    ghViewExitCode: 0,
    ghViewStdout: JSON.stringify({
      number: 42,
      url: 'https://github.com/acme/demo/pull/42',
      isDraft: false,
    }),
    ...behavior,
  };
  const commands: RecordedPrCommand[] = [];

  const runner: PrCommandRunner = async (binary, args, opts) => {
    commands.push({ binary, args: [...args], cwd: opts.cwd, env: opts.env });

    const isGh = /(?:^|[\\/])gh(?:\.exe)?$/i.test(binary);
    if (!isGh && args[0] === 'remote' && args[1] === '-v') {
      return { exitCode: 0, stdout: state.remotesOutput, stderr: '', timedOut: false };
    }
    if (!isGh && args[0] === 'push') {
      return {
        exitCode: state.gitPushExitCode,
        stdout: '',
        stderr: state.gitPushStderr,
        timedOut: false,
      };
    }
    if (isGh && args[0] === '--version') {
      return {
        exitCode: state.ghVersionExitCode,
        stdout: state.ghVersionExitCode === 0 ? state.ghVersionStdout : '',
        stderr: state.ghVersionExitCode === 0 ? '' : 'gh: command not found',
        timedOut: false,
      };
    }
    if (isGh && args[0] === 'auth' && args[1] === 'status') {
      return {
        exitCode: state.ghAuthExitCode,
        stdout: state.ghAuthExitCode === 0 ? 'Logged in to github.com account octocat' : '',
        stderr: state.ghAuthExitCode === 0 ? '' : state.ghAuthStderr || 'You are not logged into any GitHub hosts.',
        timedOut: false,
      };
    }
    if (isGh && args[0] === 'pr' && args[1] === 'list') {
      return {
        exitCode: state.ghListExitCode,
        stdout: state.ghListStdout,
        stderr: '',
        timedOut: false,
      };
    }
    if (isGh && args[0] === 'pr' && args[1] === 'create') {
      return {
        exitCode: state.ghCreateExitCode,
        stdout: state.ghCreateStdout,
        stderr: state.ghCreateStderr,
        timedOut: false,
      };
    }
    if (isGh && args[0] === 'pr' && args[1] === 'view') {
      return {
        exitCode: state.ghViewExitCode,
        stdout: state.ghViewStdout,
        stderr: '',
        timedOut: false,
      };
    }
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Unexpected mock command: ${binary} ${args.join(' ')}`,
      timedOut: false,
    };
  };

  return {
    runner,
    commands,
    setBehavior: (patch) => Object.assign(state, patch),
  };
}

async function setupTaskFixture(opts: {
  verifyCommands?: VerifyCommand[];
  mergeAuthority?: 'human' | 'advisor' | 'either';
  withReviewPane?: boolean;
  runnerBehavior?: MockPrRunnerBehavior;
} = {}) {
  const dataDir = makeTempDir('24h-pr-data-');
  const repoDir = initTempGitRepo();
  const mock = createMockPrRunner(opts.runnerBehavior);

  const daemon = await startDaemonServer({
    port: 0,
    dataDir,
    dbPath: ':memory:',
    enablePatrolScheduler: false,
    prCommandRunner: mock.runner,
  });
  handles.push(daemon);

  const panes = [
    {
      name: 'Dev',
      role: 'dev' as const,
      adapterId: 'shell' as const,
      permissionScope: 'workspace-write' as const,
      autoRestart: false,
      persistent: false,
    },
    ...(opts.withReviewPane
      ? [
          {
            name: 'Review A',
            role: 'review' as const,
            adapterId: 'shell' as const,
            permissionScope: 'read-only' as const,
            autoRestart: false,
            persistent: false,
          },
        ]
      : []),
    {
      name: 'Advisor',
      role: 'advisor' as const,
      adapterId: 'shell' as const,
      permissionScope: 'read-only' as const,
      autoRestart: false,
      persistent: false,
    },
  ];

  const workspace = daemon.store.createWorkspace({
    name: 'PR Test Squad',
    repoPath: repoDir,
    defaultBranch: 'main',
    worktreeEnabled: true,
    verifyCommands: opts.verifyCommands ?? [],
    mergeAuthority: opts.mergeAuthority ?? 'either',
    panes,
  });

  const task = daemon.store.createTask(workspace.id, {
    title: 'Add human-explicit PR export',
    description: 'Allows humans to push and create a GitHub PR outside managed panes.',
    priority: 'high',
  })!;

  const ensured = await daemon.gitManager.ensureTaskWorktree(workspace, task);
  writeFileSync(join(ensured.worktreePath, 'feature.ts'), 'export const prFeature = true;\n', 'utf8');
  git(ensured.worktreePath, ['add', 'feature.ts']);
  git(ensured.worktreePath, ['commit', '-m', 'feat: add pr export helper']);
  const headSha = git(ensured.worktreePath, ['rev-parse', 'HEAD']);

  const devPane = workspace.panes.find((p) => p.role === 'dev')!;
  const reviewPane = workspace.panes.find((p) => p.role === 'review');
  const advisorPane = workspace.panes.find((p) => p.role === 'advisor')!;

  return {
    daemon,
    workspace,
    task: daemon.store.getTask(task.id)!,
    worktreePath: ensured.worktreePath,
    branchName: ensured.branchName,
    headSha,
    devPane,
    reviewPane,
    advisorPane,
    mock,
  };
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('GitHub PR export bypass (offline mocked runner + dual-layer managed-pane guard)', () => {
  it('migrates SQLite schema cleanly from v17 to v18 with all 7 task PR metadata columns', () => {
    const dir = makeTempDir('24h-pr-mig-');
    const dbPath = join(dir, 'daemon.sqlite');

    const initial = openDaemonDatabase(dbPath);
    initial.close();

    // Downgrade to v17 by removing the 7 PR columns and schema_migrations entry >= 18
    const raw = new DatabaseSync(dbPath);
    for (const col of [
      'pr_url',
      'pr_number',
      'pr_draft',
      'pr_head_sha',
      'pr_remote',
      'pr_base_branch',
      'pr_created_at',
    ]) {
      raw.exec(`ALTER TABLE tasks DROP COLUMN ${col};`);
    }
    raw.exec('DELETE FROM schema_migrations WHERE version >= 18;');
    raw.exec("UPDATE meta SET value = '17' WHERE key = 'schema_version';");
    raw.close();

    const migrated = openDaemonDatabase(dbPath);
    expect(migrated.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(18);
    const cols = (
      migrated.db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(cols).toEqual(
      expect.arrayContaining([
        'pr_url',
        'pr_number',
        'pr_draft',
        'pr_head_sha',
        'pr_remote',
        'pr_base_branch',
        'pr_created_at',
      ]),
    );
    migrated.close();
  });

  it('redacts embedded credentials and GitHub tokens from remote lists and CLI error text', () => {
    const remotes = parseGitRemotesOutput(
      [
        'origin\thttps://octocat:ghp_12345678901234567890123456@github.com/acme/repo.git (fetch)',
        'origin\thttps://octocat:ghp_12345678901234567890123456@github.com/acme/repo.git (push)',
        '--upload-pack=evil\thttps://evil.example/repo.git (fetch)',
      ].join('\n'),
    );
    expect(remotes).toEqual([
      {
        name: 'origin',
        fetchUrl: 'https://<redacted>@github.com/acme/repo.git',
        pushUrl: 'https://<redacted>@github.com/acme/repo.git',
      },
    ]);

    const sanitized = sanitizePrCliOutput(
      'fatal: authentication failed for https://alice:s3cr3t@github.com/acme/repo.git token=ghp_12345678901234567890123456',
    );
    expect(sanitized).not.toContain('s3cr3t');
    expect(sanitized).not.toContain('ghp_12345678901234567890123456');
    expect(sanitized).toContain('<redacted>');
  });

  it('HARD BLOCKS POST /export-pr with 403 PR_EXPORT_FORBIDDEN_IN_PANE from ANY managed pane (Dev, Review, AND Advisor even with mergeAuthority=advisor)', async () => {
    const { daemon, workspace, task, headSha, devPane, reviewPane, advisorPane, mock } =
      await setupTaskFixture({
        mergeAuthority: 'advisor',
        withReviewPane: true,
      });

    const url = `${daemon.url}${API_ROUTES.taskExportPr(workspace.id, task.id)}`;
    const validBody = {
      expectedHeadSha: headSha,
      confirmHumanApproval: true,
      remote: 'origin',
      baseBranch: 'main',
    };

    // 1. Dev pane header
    const devRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Pane-Id': devPane.id },
      body: JSON.stringify(validBody),
    });
    expect(devRes.status).toBe(403);
    expect((await devRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE },
    });

    // 2. Review pane header
    const revRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Pane-Id': reviewPane!.id },
      body: JSON.stringify(validBody),
    });
    expect(revRes.status).toBe(403);
    expect((await revRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE },
    });

    // 3. Advisor pane header (EVEN when mergeAuthority === 'advisor'!)
    const advHeaderRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Pane-Id': advisorPane.id },
      body: JSON.stringify(validBody),
    });
    expect(advHeaderRes.status).toBe(403);
    expect((await advHeaderRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE },
    });

    // 4. X-Hook-Token header (pane hook token)
    const hookRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hook-Token': 'any-pane-token' },
      body: JSON.stringify(validBody),
    });
    expect(hookRes.status).toBe(403);
    expect((await hookRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE },
    });

    // 5. Body callerPaneId (Advisor)
    const bodyPaneRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...validBody, callerPaneId: advisorPane.id }),
    });
    expect(bodyPaneRes.status).toBe(403);
    expect((await bodyPaneRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE },
    });

    // 6. Missing confirmHumanApproval: true rejected as 400 VALIDATION_ERROR
    const unconfirmedRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHeadSha: headSha, confirmHumanApproval: false }),
    });
    expect(unconfirmedRes.status).toBe(400);
    expect((await unconfirmedRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'VALIDATION_ERROR' },
    });

    // Zero git/gh commands executed across all blocked attempts
    expect(mock.commands).toHaveLength(0);
  });

  it('reports GH_CLI_NOT_FOUND, GH_AUTH_REQUIRED, missing/invalid remote, dirty worktree, SHA mismatch, and verify/review gates accurately', async () => {
    const { daemon, workspace, task, worktreePath, headSha, reviewPane, mock } =
      await setupTaskFixture({
        verifyCommands: [
          { id: 'smoke', name: 'Smoke Check', command: 'node -e "process.exit(0)"' },
        ],
        withReviewPane: true,
      });

    const previewUrl = `${daemon.url}${API_ROUTES.taskPrPreview(workspace.id, task.id)}`;
    const exportUrl = `${daemon.url}${API_ROUTES.taskExportPr(workspace.id, task.id)}`;

    // 1. gh missing -> GH_CLI_NOT_FOUND in preview & 400 on export
    mock.setBehavior({ ghVersionExitCode: 127 });
    const missingPreview = (await (await fetch(previewUrl)).json()) as PrPreviewResponse;
    expect(missingPreview.preview.ghAvailable).toBe(false);
    expect(missingPreview.preview.ghStatusCode).toBe(GH_CLI_NOT_FOUND_ERROR_CODE);
    expect(missingPreview.preview.ghGuidance).toContain('cli.github.com');
    expect(missingPreview.preview.canExport).toBe(false);
    expect(missingPreview.preview.canExportDraft).toBe(false);

    const missingExport = await fetch(exportUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHeadSha: headSha, confirmHumanApproval: true }),
    });
    expect(missingExport.status).toBe(400);
    expect((await missingExport.json()) as { error: { code: string } }).toMatchObject({
      error: { code: GH_CLI_NOT_FOUND_ERROR_CODE },
    });

    // 2. gh unauthenticated -> GH_AUTH_REQUIRED in preview & 400 on export
    mock.setBehavior({ ghVersionExitCode: 0, ghAuthExitCode: 1 });
    const authPreview = (await (await fetch(previewUrl)).json()) as PrPreviewResponse;
    expect(authPreview.preview.ghAvailable).toBe(true);
    expect(authPreview.preview.ghAuthenticated).toBe(false);
    expect(authPreview.preview.ghStatusCode).toBe(GH_AUTH_REQUIRED_ERROR_CODE);
    expect(authPreview.preview.ghGuidance).toContain('gh auth login');

    const authExport = await fetch(exportUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHeadSha: headSha, confirmHumanApproval: true }),
    });
    expect(authExport.status).toBe(400);
    expect((await authExport.json()) as { error: { code: string } }).toMatchObject({
      error: { code: GH_AUTH_REQUIRED_ERROR_CODE },
    });

    // 3. No git remote -> blocker & 400 NO_GIT_REMOTE
    mock.setBehavior({ ghAuthExitCode: 0, remotesOutput: '' });
    const noRemoteRes = await fetch(exportUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHeadSha: headSha, confirmHumanApproval: true }),
    });
    expect(noRemoteRes.status).toBe(400);
    expect((await noRemoteRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'NO_GIT_REMOTE' },
    });

    // 4. Unknown remote & flag-injection remote rejected cleanly
    mock.setBehavior({
      remotesOutput: 'origin\thttps://github.com/acme/demo.git (push)\n',
    });
    const unknownRemoteRes = await fetch(exportUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: headSha,
        confirmHumanApproval: true,
        remote: 'nonexistent',
      }),
    });
    expect(unknownRemoteRes.status).toBe(400);
    expect((await unknownRemoteRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'INVALID_GIT_REMOTE' },
    });

    const flagPreviewRes = await fetch(`${previewUrl}?remote=--upload-pack=evil`);
    expect(flagPreviewRes.status).toBe(400);
    expect((await flagPreviewRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'INVALID_GIT_REMOTE' },
    });

    // 5. Dirty worktree -> 409 WORKTREE_DIRTY
    writeFileSync(join(worktreePath, 'untracked.tmp'), 'dirty', 'utf8');
    const dirtyRes = await fetch(exportUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHeadSha: headSha, confirmHumanApproval: true }),
    });
    expect(dirtyRes.status).toBe(409);
    expect((await dirtyRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'WORKTREE_DIRTY' },
    });
    rmSync(join(worktreePath, 'untracked.tmp'));

    // 6. SHA mismatch -> 409 SHA_MISMATCH
    const shaMismatchRes = await fetch(exportUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHeadSha: 'deadbeef', confirmHumanApproval: true }),
    });
    expect(shaMismatchRes.status).toBe(409);
    expect((await shaMismatchRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'SHA_MISMATCH' },
    });

    // 7. Required verify unverified -> 409 VERIFICATION_REQUIRED
    const unverifiedRes = await fetch(exportUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHeadSha: headSha, confirmHumanApproval: true }),
    });
    expect(unverifiedRes.status).toBe(409);
    expect((await unverifiedRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'VERIFICATION_REQUIRED' },
    });

    // Pass required verification bound to headSha
    const verifyRes = await fetch(
      `${daemon.url}${API_ROUTES.taskVerify(workspace.id, task.id)}`,
      { method: 'POST' },
    );
    expect(verifyRes.status).toBe(200);

    // 8. Review gate: without review verdict, non-draft PR returns 409 REVIEW_REQUIRED,
    //    while preview shows canExport=false, canExportDraft=true, and draft PR succeeds!
    const preReviewPreview = (await (await fetch(previewUrl)).json()) as PrPreviewResponse;
    expect(preReviewPreview.preview.shaMatchesVerification).toBe(true);
    expect(preReviewPreview.preview.reviewRequiredForReadyPr).toBe(true);
    expect(preReviewPreview.preview.shaMatchesReview).toBe(false);
    expect(preReviewPreview.preview.canExport).toBe(false);
    expect(preReviewPreview.preview.canExportDraft).toBe(true);

    const readyBlockedRes = await fetch(exportUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: headSha,
        confirmHumanApproval: true,
        draft: false,
      }),
    });
    expect(readyBlockedRes.status).toBe(409);
    expect((await readyBlockedRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'REVIEW_REQUIRED' },
    });

    // Record review approval bound to headSha + task conclusion -> structured PR body includes all 3
    daemon.store.updateTask(workspace.id, task.id, {
      conclusion: 'Implemented dual-layer guarded PR export workflow.',
    });
    const reviewRes = await fetch(
      `${daemon.url}${API_ROUTES.taskReview(workspace.id, task.id)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewerPaneId: reviewPane!.id,
          decision: 'approved',
          summary: 'Verified dual-layer guardrails and SQLite v18 persistence.',
          sha: headSha,
        }),
      },
    );
    expect(reviewRes.status).toBe(200);

    const readyPreview = (await (await fetch(previewUrl)).json()) as PrPreviewResponse;
    expect(readyPreview.preview.canExport).toBe(true);
    expect(readyPreview.preview.canExportDraft).toBe(true);
    expect(readyPreview.preview.suggestedTitle).toBe('Add human-explicit PR export');
    expect(readyPreview.preview.suggestedBody).toContain(
      'Implemented dual-layer guarded PR export workflow.',
    );
    expect(readyPreview.preview.suggestedBody).toContain('## Verification');
    expect(readyPreview.preview.suggestedBody).toContain('Smoke Check');
    expect(readyPreview.preview.suggestedBody).toContain('## Review Verdicts');
    expect(readyPreview.preview.suggestedBody).toContain(
      'Verified dual-layer guardrails and SQLite v18 persistence.',
    );
    expect(readyPreview.preview.remotes[0]?.pushUrl).toBe('https://github.com/acme/demo.git');
  });

  it('rejects branches with zero commits ahead of base branch with 409 NO_COMMITS_AHEAD', async () => {
    const dataDir = makeTempDir('24h-pr-empty-data-');
    const repoDir = initTempGitRepo();
    const mock = createMockPrRunner();
    const daemon = await startDaemonServer({
      port: 0,
      dataDir,
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      prCommandRunner: mock.runner,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Empty Branch Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      verifyCommands: [],
    });
    const task = daemon.store.createTask(ws.id, { title: 'No commits yet' })!;
    const ensured = await daemon.gitManager.ensureTaskWorktree(ws, task);
    const headSha = git(ensured.worktreePath, ['rev-parse', 'HEAD']);

    const res = await fetch(`${daemon.url}${API_ROUTES.taskExportPr(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHeadSha: headSha, confirmHumanApproval: true }),
    });
    expect(res.status).toBe(409);
    expect((await res.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'NO_COMMITS_AHEAD' },
    });
  });

  it('pushes with real git + GIT_TERMINAL_PROMPT=0, creates ready & draft PRs, persists metadata + event, and broadcasts board:updated', async () => {
    const { daemon, workspace, task, branchName, headSha, mock } = await setupTaskFixture();

    // Subscribe to board:updated via WebSocket
    const wsClient = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}${API_ROUTES.WS}`);
    const boardEvents: WsBoardUpdatedEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      wsClient.once('open', () => {
        wsClient.send(JSON.stringify({ type: 'workspace:subscribe', workspaceId: workspace.id }));
        setTimeout(resolve, 25);
      });
      wsClient.once('error', reject);
    });
    wsClient.on('message', (data) => {
      const msg = JSON.parse(String(data)) as { type?: string };
      if (msg.type === 'board:updated') {
        boardEvents.push(msg as WsBoardUpdatedEvent);
      }
    });

    // Simulate leaked pane guard env in parent process to verify PrExporter strips it cleanly
    const prevBlock = process.env[HOOK_ENV_VARS.BLOCK_PUSH];
    process.env[HOOK_ENV_VARS.BLOCK_PUSH] = '1';
    try {
      const exportUrl = `${daemon.url}${API_ROUTES.taskExportPr(workspace.id, task.id)}`;

      // 1. Ready PR creation
      const readyRes = await fetch(exportUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedHeadSha: headSha,
          confirmHumanApproval: true,
          remote: 'origin',
          baseBranch: 'main',
          title: 'Custom PR Title',
          body: 'Custom PR Body',
          draft: false,
        }),
      });
      expect(readyRes.status).toBe(200);
      const readyBody = (await readyRes.json()) as ExportPrResponse;
      expect(readyBody.result).toEqual({
        ok: true,
        prUrl: 'https://github.com/acme/demo/pull/42',
        prNumber: 42,
        draft: false,
        alreadyExisted: false,
        remote: 'origin',
        sourceBranch: branchName,
        baseBranch: 'main',
        headSha,
        pushed: true,
      });
      expect(readyBody.task).toMatchObject({
        id: task.id,
        prUrl: 'https://github.com/acme/demo/pull/42',
        prNumber: 42,
        prDraft: false,
        prHeadSha: headSha,
        prRemote: 'origin',
        prBaseBranch: 'main',
      });
      expect(readyBody.task.prCreatedAt).toBeTruthy();

      // Verify exact git push command and sanitized environment
      const pushCmd = mock.commands.find((c) => c.args[0] === 'push');
      expect(pushCmd).toBeDefined();
      expect(pushCmd!.args).toEqual([
        'push',
        '-u',
        '--',
        'origin',
        `refs/heads/${branchName}:refs/heads/${branchName}`,
      ]);
      expect(pushCmd!.env?.GIT_TERMINAL_PROMPT).toBe('0');
      expect(pushCmd!.env?.GH_PROMPT_DISABLED).toBe('1');
      expect(pushCmd!.env?.[HOOK_ENV_VARS.BLOCK_PUSH]).toBeUndefined();
      expect(pushCmd!.env?.[HOOK_ENV_VARS.PANE_ID]).toBeUndefined();

      // Verify gh pr create arguments (ready PR -> no --draft)
      const createCmd = mock.commands.find((c) => c.args[0] === 'pr' && c.args[1] === 'create');
      expect(createCmd).toBeDefined();
      expect(createCmd!.args).toEqual([
        'pr',
        'create',
        '--base',
        'main',
        '--head',
        branchName,
        '--title',
        'Custom PR Title',
        '--body',
        'Custom PR Body',
      ]);

      // Verify persisted task & pr_exported TaskEvent
      const storedTask: Task | undefined = daemon.store.getTask(task.id);
      expect(storedTask?.prUrl).toBe('https://github.com/acme/demo/pull/42');
      expect(storedTask?.prNumber).toBe(42);
      expect(storedTask?.prDraft).toBe(false);
      const events = daemon.store.listTaskEvents(task.id);
      expect(events.some((e) => e.type === 'pr_exported' && e.actor === 'human')).toBe(true);

      // Verify WebSocket broadcast arrived
      await new Promise((r) => setTimeout(r, 30));
      expect(
        boardEvents.some((e) => e.reason === 'task_updated' && e.task?.prNumber === 42),
      ).toBe(true);

      // 2. Draft PR creation (passes --draft and persists prDraft: true)
      mock.commands.length = 0;
      mock.setBehavior({
        ghCreateStdout: 'https://github.com/acme/demo/pull/77\n',
      });
      const draftRes = await fetch(exportUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedHeadSha: headSha,
          confirmHumanApproval: true,
          draft: true,
        }),
      });
      expect(draftRes.status).toBe(200);
      const draftBody = (await draftRes.json()) as ExportPrResponse;
      expect(draftBody.result).toMatchObject({
        ok: true,
        prUrl: 'https://github.com/acme/demo/pull/77',
        prNumber: 77,
        draft: true,
        alreadyExisted: false,
      });
      expect(draftBody.task.prDraft).toBe(true);
      const draftCreateCmd = mock.commands.find(
        (c) => c.args[0] === 'pr' && c.args[1] === 'create',
      );
      expect(draftCreateCmd!.args).toContain('--draft');
    } finally {
      if (prevBlock === undefined) {
        delete process.env[HOOK_ENV_VARS.BLOCK_PUSH];
      } else {
        process.env[HOOK_ENV_VARS.BLOCK_PUSH] = prevBlock;
      }
      wsClient.close();
    }
  });

  it('idempotently backfills an existing PR via gh pr list and via gh pr create "already exists" fallback, and rejects unsafe non-http(s) URLs', async () => {
    const { daemon, workspace, task, headSha, mock } = await setupTaskFixture();
    const exportUrl = `${daemon.url}${API_ROUTES.taskExportPr(workspace.id, task.id)}`;

    // 1. Existing PR returned by gh pr list -> skips gh pr create and backfills cleanly
    mock.setBehavior({
      ghListStdout: JSON.stringify([
        {
          number: 99,
          url: 'https://github.com/acme/demo/pull/99',
          isDraft: true,
        },
      ]),
    });
    const listHitRes = await fetch(exportUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHeadSha: headSha, confirmHumanApproval: true }),
    });
    expect(listHitRes.status).toBe(200);
    const listHit = (await listHitRes.json()) as ExportPrResponse;
    expect(listHit.result).toMatchObject({
      ok: true,
      prUrl: 'https://github.com/acme/demo/pull/99',
      prNumber: 99,
      draft: true,
      alreadyExisted: true,
    });
    expect(mock.commands.some((c) => c.args[0] === 'pr' && c.args[1] === 'create')).toBe(false);

    // 2. gh pr list empty, gh pr create returns "already exists" -> gh pr view backfills cleanly
    mock.commands.length = 0;
    mock.setBehavior({
      ghListStdout: '[]',
      ghCreateExitCode: 1,
      ghCreateStdout: '',
      ghCreateStderr:
        'a pull request for branch "24h/add" into branch "main" already exists:\nhttps://github.com/acme/demo/pull/105',
      ghViewExitCode: 0,
      ghViewStdout: JSON.stringify({
        number: 105,
        url: 'https://github.com/acme/demo/pull/105',
        isDraft: false,
      }),
    });
    const raceHitRes = await fetch(exportUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHeadSha: headSha, confirmHumanApproval: true }),
    });
    expect(raceHitRes.status).toBe(200);
    const raceHit = (await raceHitRes.json()) as ExportPrResponse;
    expect(raceHit.result).toMatchObject({
      ok: true,
      prUrl: 'https://github.com/acme/demo/pull/105',
      prNumber: 105,
      draft: false,
      alreadyExisted: true,
    });
    expect(daemon.store.getTask(task.id)?.prNumber).toBe(105);

    // 3. Unsafe javascript: URL returned by mock gh is rejected with 502 INVALID_PR_URL & never persisted
    mock.setBehavior({
      ghListStdout: '[]',
      ghCreateExitCode: 0,
      ghCreateStdout: 'javascript:alert(1)\n',
      ghViewExitCode: 0,
      ghViewStdout: JSON.stringify({ number: 666, url: 'javascript:alert(1)', isDraft: false }),
    });
    const badUrlRes = await fetch(exportUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHeadSha: headSha, confirmHumanApproval: true }),
    });
    expect(badUrlRes.status).toBe(502);
    expect((await badUrlRes.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'INVALID_PR_URL' },
    });
    // Previously persisted valid PR #105 remains intact
    expect(daemon.store.getTask(task.id)?.prUrl).toBe('https://github.com/acme/demo/pull/105');
  });
});
