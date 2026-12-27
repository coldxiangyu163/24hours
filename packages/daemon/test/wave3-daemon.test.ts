import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  HOOK_ENV_VARS,
  type CreateHandoffRequest,
  type CreateHandoffResponse,
  type CreateWorkspaceRequest,
  type ListHandoffsResponse,
  type MergeAuthority,
  type MergePreviewResponse,
  type MergeTaskResponse,
  type RecordReviewRequest,
  type RecordReviewResponse,
  type Task,
  type TaskDetailResponse,
  type TaskDiffResponse,
  type WorkspaceConfig,
  type WorkspaceGitChangesResponse,
  type WorkspaceSnapshotResponse,
} from '@24hours/shared';
import { runMigrations } from '../src/db.js';
import {
  ALL_REVIEWERS_REPORTED_TAIL,
  LEGACY_ALL_REVIEWERS_REPORTED_TAIL,
  computeSynthesisKey,
  formatCollectedReviews,
} from '../src/handoffMessage.js';
import { execFileCapture } from '../src/execUtil.js';
import { GitManager, parseGitPorcelainZ } from '../src/gitManager.js';
import {
  DaemonStore,
  LATEST_SCHEMA_VERSION,
  listSchemaMigrations,
  openDaemonDatabase,
  parseUnifiedDiff,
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

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initTempGitRepo(branch = 'main'): string {
  const repoDir = makeTempDir('24h-w3-repo-');
  git(repoDir, ['init', '-b', branch]);
  git(repoDir, ['config', 'user.email', 'test@24hours.local']);
  git(repoDir, ['config', 'user.name', '24hours Test']);
  writeFileSync(join(repoDir, 'README.md'), 'line 1\nline 2\nline 3\n', 'utf8');
  writeFileSync(join(repoDir, 'keep.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
  writeFileSync(join(repoDir, 'obsolete.txt'), 'remove me\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'Initial commit']);
  return repoDir;
}

afterEach(async () => {
  if (vi.isFakeTimers()) vi.useRealTimers();
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 3: Bounded Unified Diff API & parser', () => {
  it('parses unified diff hunks, meta lines, renames, binary markers, and edge-case hunk lines starting with ---/+++', () => {
    const sample = [
      'diff --git a/src/old name.ts b/src/new name.ts',
      'similarity index 80%',
      'rename from src/old name.ts',
      'rename to src/new name.ts',
      'index 1111111..2222222 100644',
      '--- a/src/old name.ts',
      '+++ b/src/new name.ts',
      '@@ -1,3 +1,3 @@ export function demo() {',
      ' const keep = 1;',
      '---decrement;',
      '+++increment;',
      '\\ No newline at end of file',
      'diff --git a/assets/icon.png b/assets/icon.png',
      'new file mode 100644',
      'index 0000000..9999999',
      'Binary files /dev/null and b/assets/icon.png differ',
      '',
    ].join('\n');

    const parsed = parseUnifiedDiff(sample);
    expect(parsed).toHaveLength(2);

    const renamed = parsed[0];
    expect(renamed.status).toBe('renamed');
    expect(renamed.oldPath).toBe('src/old name.ts');
    expect(renamed.path).toBe('src/new name.ts');
    expect(renamed.isBinary).toBe(false);
    expect(renamed.additions).toBe(1);
    expect(renamed.deletions).toBe(1);
    expect(renamed.hunks).toHaveLength(1);
    expect(renamed.hunks[0].oldStart).toBe(1);
    expect(renamed.hunks[0].oldLines).toBe(3);
    expect(renamed.hunks[0].newStart).toBe(1);
    expect(renamed.hunks[0].newLines).toBe(3);
    expect(renamed.hunks[0].lines).toEqual([
      { kind: 'context', content: 'const keep = 1;', oldLineNumber: 1, newLineNumber: 1 },
      { kind: 'del', content: '--decrement;', oldLineNumber: 2, newLineNumber: null },
      { kind: 'add', content: '++increment;', oldLineNumber: null, newLineNumber: 2 },
      { kind: 'meta', content: '\\ No newline at end of file', oldLineNumber: null, newLineNumber: null },
    ]);

    const binary = parsed[1];
    expect(binary.path).toBe('assets/icon.png');
    expect(binary.status).toBe('added');
    expect(binary.isBinary).toBe(true);
    expect(binary.hunks).toEqual([]);
    expect(binary.additions).toBe(0);
    expect(binary.deletions).toBe(0);
  });

  it('returns the patch for the reported revisions when both branches advance during a diff request', async () => {
    const repoPath = initTempGitRepo();
    const db = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(db);
      const manager = new GitManager(store);
      const workspace = store.createWorkspace({ name: 'Concurrent diff', repoPath, worktreeEnabled: true });
      const created = store.createTask(workspace.id, { title: 'Review the selected revision' })!;
      const { task, worktreePath, branchName } = await manager.ensureTaskWorktree(workspace, created);
      const file = join(worktreePath, 'README.md');
      writeFileSync(file, 'Reviewed version\n');
      git(worktreePath, ['commit', '-am', 'First version']);
      const reviewedSha = git(worktreePath, ['rev-parse', 'HEAD']);
      const targetSha = git(repoPath, ['rev-parse', 'main']);
      const unread = new Set(['refs/heads/' + branchName, 'refs/heads/main']);

      const readHead = manager.getHeadSha.bind(manager);
      vi.spyOn(manager, 'getHeadSha').mockImplementation(async (cwd, ref) => {
        const sha = await readHead(cwd, ref);
        if (unread.delete(ref ?? 'HEAD') && unread.size === 0) {
          git(repoPath, ['merge', '--ff-only', reviewedSha]);
          writeFileSync(file, 'Later version\n');
          git(worktreePath, ['commit', '-am', 'Next version']);
        }
        return sha;
      });

      const diff = await manager.getTaskDiff(workspace, task, { file: 'README.md' });
      expect(git(worktreePath, ['rev-parse', 'HEAD'])).not.toBe(reviewedSha);
      expect(diff.headSha).toBe(reviewedSha);
      expect(git(repoPath, ['rev-parse', 'main'])).toBe(reviewedSha);
      expect(diff.targetSha).toBe(targetSha);
      expect(diff.baseSha).toBe(targetSha);
      const additions = diff.files[0]?.hunks.flatMap((hunk) => hunk.lines.filter((line) => line.kind === 'add'));
      expect(additions?.map((line) => line.content)).toEqual(['Reviewed version']);
    } finally {
      db.close();
    }
  });

  it('keeps preview counts, files and conflicts bound to the reported branch tips when both refs advance', async () => {
    const repoPath = initTempGitRepo();
    const db = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(db);
      const manager = new GitManager(store);
      const workspace = store.createWorkspace({ name: 'Live preview', repoPath, worktreeEnabled: true, verifyCommands: [] });
      const created = store.createTask(workspace.id, { title: 'Compare the original branches' })!;
      const { task, worktreePath, branchName } = await manager.ensureTaskWorktree(workspace, created);
      writeFileSync(join(worktreePath, 'feature.txt'), 'Feature ready for review\n');
      git(worktreePath, ['add', 'feature.txt']);
      git(worktreePath, ['commit', '-m', 'Implement feature']);
      writeFileSync(join(repoPath, 'README.md'), 'Documentation on main\n');
      git(repoPath, ['commit', '-am', 'Update main documentation']);
      const headSha = git(worktreePath, ['rev-parse', 'HEAD']);
      const targetSha = git(repoPath, ['rev-parse', 'main']);

      const unread = new Set(['refs/heads/main', 'refs/heads/' + branchName]);
      const readHead = manager.getHeadSha.bind(manager);
      vi.spyOn(manager, 'getHeadSha').mockImplementation(async (cwd, ref) => {
        const sha = await readHead(cwd, ref);
        if (unread.delete(ref ?? 'HEAD') && unread.size === 0) {
          writeFileSync(join(worktreePath, 'README.md'), 'Conflicting documentation from task\n');
          git(worktreePath, ['commit', '-am', 'Start next task revision']);
          writeFileSync(join(repoPath, 'README.md'), 'Newer documentation on main\n');
          git(repoPath, ['commit', '-am', 'Advance main again']);
        }
        return sha;
      });

      const first = await manager.getMergePreview(workspace, task);
      expect(first).toMatchObject({
        headSha, targetSha, aheadCount: 1, behindCount: 1, canFastForward: false, canMerge: true, conflictFiles: [],
      });
      expect(first.filesChanged.map((file) => file.path)).toEqual(['feature.txt']);
      expect(first.diffStat).not.toContain('README.md');

      const next = await manager.getMergePreview(workspace, task);
      expect(next).toMatchObject({ aheadCount: 2, behindCount: 2 });
      expect(next.filesChanged.map((file) => file.path)).toContain('README.md');
      if (!next.conflictCheckIndeterminate) expect(next.conflictFiles).toContain('README.md');
    } finally {
      db.close();
    }
  });

  it('serves multi-file unified diff with hunks, ?file filter, binary detection, path traversal rejection, and maxBytes/maxLines truncation', async () => {
    const repoDir = initTempGitRepo('main');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-w3-diff-data-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Diff WS',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
    });
    const task = daemon.store.createTask(ws.id, { title: 'Implement diff feature' })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(ws, task);

    // 1. Modify keep.txt, add added.ts, delete obsolete.txt, add binary blob.bin
    writeFileSync(join(worktreePath, 'keep.txt'), 'alpha\nbeta-edited\ngamma\ndelta\n', 'utf8');
    const bigLines = Array.from({ length: 120 }, (_, i) => `export const line_${i} = ${i};`).join('\n');
    writeFileSync(join(worktreePath, 'added.ts'), `${bigLines}\n`, 'utf8');
    rmSync(join(worktreePath, 'obsolete.txt'));
    writeFileSync(
      join(worktreePath, 'blob.bin'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff]),
    );

    git(worktreePath, ['add', '-A']);
    git(worktreePath, ['commit', '-m', 'Multi-file diff commit']);
    const headSha = git(worktreePath, ['rev-parse', 'HEAD']);

    // Full multi-file diff
    const fullRes = await fetch(`${daemon.url}${API_ROUTES.taskDiff(ws.id, task.id)}`);
    expect(fullRes.status).toBe(200);
    const fullDiff = (await fullRes.json()) as TaskDiffResponse;
    expect(fullDiff.taskId).toBe(task.id);
    expect(fullDiff.workspaceId).toBe(ws.id);
    expect(fullDiff.baseBranch).toBe('main');
    expect(fullDiff.headSha).toBe(headSha);
    expect(fullDiff.truncated).toBe(false);
    expect(fullDiff.totalFiles).toBe(4);
    expect(fullDiff.files).toHaveLength(4);

    const keepFile = fullDiff.files.find((f) => f.path === 'keep.txt')!;
    expect(keepFile.status).toBe('modified');
    expect(keepFile.isBinary).toBe(false);
    expect(keepFile.additions).toBe(2);
    expect(keepFile.deletions).toBe(1);
    expect(keepFile.hunks).toHaveLength(1);
    const delLine = keepFile.hunks[0].lines.find((l) => l.kind === 'del')!;
    expect(delLine.content).toBe('beta');
    expect(delLine.oldLineNumber).toBe(2);
    expect(delLine.newLineNumber).toBeNull();
    const addLines = keepFile.hunks[0].lines.filter((l) => l.kind === 'add');
    expect(addLines.map((l) => [l.content, l.newLineNumber])).toEqual([
      ['beta-edited', 2],
      ['delta', 4],
    ]);

    const addedFile = fullDiff.files.find((f) => f.path === 'added.ts')!;
    expect(addedFile.status).toBe('added');
    expect(addedFile.additions).toBe(120);

    const deletedFile = fullDiff.files.find((f) => f.path === 'obsolete.txt')!;
    expect(deletedFile.status).toBe('deleted');
    expect(deletedFile.deletions).toBe(1);

    const binaryFile = fullDiff.files.find((f) => f.path === 'blob.bin')!;
    expect(binaryFile.status).toBe('added');
    expect(binaryFile.isBinary).toBe(true);
    expect(binaryFile.hunks).toEqual([]);

    // Single-file filter (?file=keep.txt)
    const singleRes = await fetch(
      `${daemon.url}${API_ROUTES.taskDiff(ws.id, task.id)}?file=keep.txt`,
    );
    expect(singleRes.status).toBe(200);
    const singleDiff = (await singleRes.json()) as TaskDiffResponse;
    expect(singleDiff.files).toHaveLength(1);
    expect(singleDiff.files[0].path).toBe('keep.txt');
    expect(singleDiff.truncated).toBe(false);

    // Path traversal rejection (?file=../README.md)
    const traversalRes = await fetch(
      `${daemon.url}${API_ROUTES.taskDiff(ws.id, task.id)}?file=../README.md`,
    );
    expect(traversalRes.status).toBe(400);
    expect(((await traversalRes.json()) as { error: { code: string } }).error.code).toBe(
      'INVALID_FILE_PATH',
    );

    // Truncation via maxLines cap
    const truncLinesRes = await fetch(
      `${daemon.url}${API_ROUTES.taskDiff(ws.id, task.id)}?file=added.ts&maxLines=20`,
    );
    expect(truncLinesRes.status).toBe(200);
    const truncLinesDiff = (await truncLinesRes.json()) as TaskDiffResponse;
    expect(truncLinesDiff.truncated).toBe(true);
    expect(truncLinesDiff.truncatedReason).toContain('max');
    expect(truncLinesDiff.files).toHaveLength(1);
    expect(truncLinesDiff.files[0].additions).toBeLessThan(120);

    // Truncation via maxBytes cap
    const truncBytesRes = await fetch(
      `${daemon.url}${API_ROUTES.taskDiff(ws.id, task.id)}?file=added.ts&maxBytes=400`,
    );
    expect(truncBytesRes.status).toBe(200);
    const truncBytesDiff = (await truncBytesRes.json()) as TaskDiffResponse;
    expect(truncBytesDiff.truncated).toBe(true);
    expect(truncBytesDiff.truncatedReason).toContain('400');
    expect(truncBytesDiff.totalAdditions).toBeLessThan(120);
  });
});

describe('Wave 3: Git <2.38 conflict detection fallback & real conflict reporting', () => {
  it('flags conflictCheckIndeterminate + warning when merge-tree --write-tree exits non-zero without CONFLICT lines, and still detects real conflicts cleanly', async () => {
    const repoDir = initTempGitRepo('main');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-w3-conflict-data-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Conflict WS',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      mergeAuthority: 'either',
      verifyCommands: [],
    });
    const task = daemon.store.createTask(ws.id, { title: 'Test conflict fallback' })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(ws, task);

    writeFileSync(join(worktreePath, 'README.md'), 'branch change\nline 2\nline 3\n', 'utf8');
    git(worktreePath, ['add', 'README.md']);
    git(worktreePath, ['commit', '-m', 'Edit README on branch']);

    // 1. Simulate Git <2.38 returning exit code 129 (`unknown option 'write-tree'`) with NO CONFLICT lines
    daemon.gitManager.setGitRunner(async (cwd, args, timeoutMs) => {
      if (args[0] === 'merge-tree' && args[1] === '--write-tree') {
        return {
          stdout: '',
          stderr: "error: unknown option `write-tree'\nusage: git merge-tree <base-tree> <branch1> <branch2>",
          exitCode: 129,
        };
      }
      return execFileCapture('git', args, { cwd, timeoutMs });
    });

    const fallbackRes = await fetch(`${daemon.url}${API_ROUTES.taskMergePreview(ws.id, task.id)}`);
    expect(fallbackRes.status).toBe(200);
    const { preview: fallbackPreview } = (await fallbackRes.json()) as MergePreviewResponse;
    expect(fallbackPreview.conflictFiles).toEqual([]);
    expect(fallbackPreview.conflictCheckIndeterminate).toBe(true);
    expect(fallbackPreview.conflictCheckError).toContain('write-tree');
    expect(fallbackPreview.mergeAuthority).toBe('either');
    expect(
      fallbackPreview.warnings.some((w) => w.toLowerCase().includes('indeterminate')),
    ).toBe(true);

    // 2. Restore real git runner and introduce a true conflicting edit on main -> conflictFiles populated, indeterminate: false
    daemon.gitManager.setGitRunner(undefined);
    writeFileSync(join(repoDir, 'README.md'), 'main conflicting change\nline 2\nline 3\n', 'utf8');
    git(repoDir, ['add', 'README.md']);
    git(repoDir, ['commit', '-m', 'Conflicting change on main']);

    const conflictRes = await fetch(`${daemon.url}${API_ROUTES.taskMergePreview(ws.id, task.id)}`);
    expect(conflictRes.status).toBe(200);
    const { preview: realConflict } = (await conflictRes.json()) as MergePreviewResponse;
    expect(realConflict.conflictCheckIndeterminate).toBe(false);
    expect(realConflict.conflictCheckError).toBeNull();
    expect(realConflict.conflictFiles).toContain('README.md');
    expect(realConflict.canMerge).toBe(false);
  });
});

describe('Wave 3: SQLite v4 migration, seq backfill, conclusion, dual-review template defaults, and #N REST resolution', () => {
  it('upgrades a legacy v3 DB to v4 with deterministic idempotent seq backfill, persists Wave 3 fields, and resolves #N short refs across REST endpoints', async () => {
    const dir = makeTempDir('24h-w3-mig-');
    const dbPath = join(dir, 'legacy-v3.db');
    const repoDir = initTempGitRepo('main');

    // Construct an authentic legacy v3 database (migrations 1, 2, 3 applied; missing v4 columns)
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO meta (key, value, updated_at) VALUES ('schema_version', '3', '2026-01-03T00:00:00.000Z');
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
      INSERT INTO schema_migrations (version, name, applied_at) VALUES
        (1, 'initial_schema', '2026-01-01T00:00:00.000Z'),
        (2, 'wave1_trust_handoff_patrol_columns', '2026-01-02T00:00:00.000Z'),
        (3, 'wave2_pane_tab_column', '2026-01-03T00:00:00.000Z');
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
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL,
        adapter_id TEXT NOT NULL, command TEXT, args_json TEXT, model TEXT, cwd TEXT,
        env_json TEXT, system_prompt TEXT, tab TEXT,
        permission_scope TEXT NOT NULL DEFAULT 'workspace-write',
        auto_restart INTEGER NOT NULL DEFAULT 1, persistent INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'inbox',
        priority TEXT NOT NULL DEFAULT 'medium', source TEXT NOT NULL DEFAULT 'manual',
        source_ref TEXT, labels_json TEXT NOT NULL DEFAULT '[]', archived INTEGER NOT NULL DEFAULT 0,
        assigned_pane_id TEXT, branch_name TEXT, worktree_path TEXT,
        review_round INTEGER NOT NULL DEFAULT 0, max_review_rounds INTEGER NOT NULL DEFAULT 2,
        verified_sha TEXT, reviewed_sha TEXT, merged_sha TEXT,
        last_verify_result_json TEXT, last_review_verdict_json TEXT,
        fingerprint TEXT, metadata_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE task_events (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
        type TEXT NOT NULL, actor TEXT NOT NULL, summary TEXT NOT NULL,
        payload_json TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE handoffs (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, task_id TEXT,
        from_pane_id TEXT, from_role TEXT, to_pane_id TEXT NOT NULL, to_role TEXT NOT NULL,
        kind TEXT NOT NULL, message TEXT NOT NULL, round INTEGER, max_rounds INTEGER,
        escalated_to_advisor INTEGER NOT NULL DEFAULT 0, delivery_status TEXT NOT NULL DEFAULT 'queued',
        respect_draft_shield INTEGER NOT NULL DEFAULT 1, wait_for_idle INTEGER NOT NULL DEFAULT 0,
        delivered_at TEXT, error TEXT, delivery_error TEXT, created_at TEXT NOT NULL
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
      CREATE TABLE patrol_runs (
        id TEXT PRIMARY KEY, patrol_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
        outcome TEXT NOT NULL, output_hash TEXT, output_snippet TEXT, exit_code INTEGER,
        duration_ms INTEGER NOT NULL DEFAULT 0, triggered_task_id TEXT, triggered_handoff_id TEXT,
        error TEXT, started_at TEXT NOT NULL, finished_at TEXT NOT NULL
      );
      CREATE TABLE alerts (
        id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, kind TEXT NOT NULL,
        severity TEXT NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL,
        pane_id TEXT, task_id TEXT, patrol_id TEXT, acknowledged INTEGER NOT NULL DEFAULT 0,
        fingerprint TEXT, created_at TEXT NOT NULL, acknowledged_at TEXT
      );
      INSERT INTO workspaces (id, name, repo_path, created_at, updated_at)
      VALUES ('ws_v3', 'Legacy V3 WS', '${repoDir.replace(/'/g, "''")}', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
      INSERT INTO tasks (id, workspace_id, title, created_at, updated_at) VALUES
        ('task_second', 'ws_v3', 'Second created task', '2026-01-03T02:00:00.000Z', '2026-01-03T02:00:00.000Z'),
        ('task_first',  'ws_v3', 'First created task',  '2026-01-03T01:00:00.000Z', '2026-01-03T01:00:00.000Z');
    `);
    legacy.close();

    // Upgrade via openDaemonDatabase -> v4+ applied & seq backfilled in created_at ASC order
    const db1 = openDaemonDatabase(dbPath);
    expect(db1.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(5);
    expect(listSchemaMigrations(db1.db).map((m) => m.version)).toContain(4);
    expect(listSchemaMigrations(db1.db).map((m) => m.version)).toContain(5);

    const store1 = new DaemonStore(db1);
    const legacyWs = store1.getWorkspace('ws_v3')!;
    expect(legacyWs.reviewMode).toBe('single');
    expect(legacyWs.mergeAuthority).toBe('human');

    const firstTask = store1.getTask('task_first')!;
    const secondTask = store1.getTask('task_second')!;
    expect(firstTask.seq).toBe(1);
    expect(secondTask.seq).toBe(2);

    // New task automatically receives seq = 3
    const thirdTask = store1.createTask('ws_v3', {
      title: 'Third task with conclusion',
      conclusion: 'Initial conclusion',
    })!;
    expect(thirdTask.seq).toBe(3);
    expect(thirdTask.conclusion).toBe('Initial conclusion');

    // Update conclusion & clear with explicit null
    const updatedConclusion = store1.updateTask('ws_v3', '#3', {
      conclusion: 'Updated conclusion',
    })!;
    expect(updatedConclusion.id).toBe(thirdTask.id);
    expect(updatedConclusion.conclusion).toBe('Updated conclusion');

    const clearedConclusion = store1.updateTask('ws_v3', '3', { conclusion: null })!;
    expect(clearedConclusion.conclusion).toBeNull();

    // Update workspace reviewMode & mergeAuthority
    const updatedWs = store1.updateWorkspace('ws_v3', {
      reviewMode: 'dual_consensus',
      mergeAuthority: 'either',
    })!;
    expect(updatedWs.reviewMode).toBe('dual_consensus');
    expect(updatedWs.mergeAuthority).toBe('either');

    // Squad template defaultReviewMode applied when creating workspace with squad-4pane-dual-review
    const dualWs = store1.createWorkspace({
      name: 'Dual Squad WS',
      repoPath: repoDir,
      squadTemplateId: 'squad-4pane-dual-review',
    });
    expect(dualWs.reviewMode).toBe('advisor_synthesizes');
    expect(dualWs.mergeAuthority).toBe('human');
    expect(dualWs.panes).toHaveLength(4);
    expect(dualWs.panes.filter((p) => p.role === 'review')).toHaveLength(2);

    db1.close();

    // Reopen through live daemon server -> migration is idempotent & #1/#2/#3 work on REST endpoints!
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-w3-v4-srv-'),
      dbPath,
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);
    expect(listSchemaMigrations(daemon.database.db).map((m) => m.version)).toEqual(
      Array.from({ length: LATEST_SCHEMA_VERSION }, (_, i) => i + 1),
    );

    // Provision a branch commit on #1 so merge-preview & diff return real data
    const task1 = daemon.store.resolveTask('ws_v3', '#1')!;
    expect(task1.id).toBe('task_first');
    const wsV3 = daemon.store.getWorkspace('ws_v3')!;
    const ensured = await daemon.gitManager.ensureTaskWorktree(wsV3, task1);
    writeFileSync(join(ensured.worktreePath, 'seq-one.txt'), 'resolved via #1\n', 'utf8');
    git(ensured.worktreePath, ['add', 'seq-one.txt']);
    git(ensured.worktreePath, ['commit', '-m', 'Add seq-one.txt']);

    // GET /tasks/%231
    const getRes = await fetch(`${daemon.url}${API_ROUTES.task('ws_v3', '#1')}`);
    expect(getRes.status).toBe(200);
    const getDetail = (await getRes.json()) as TaskDetailResponse;
    expect(getDetail.task.id).toBe('task_first');
    expect(getDetail.task.seq).toBe(1);

    // PATCH /tasks/%231 (conclusion + null clear)
    const patchRes = await fetch(`${daemon.url}${API_ROUTES.task('ws_v3', '#1')}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conclusion: 'Ready for review' }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { task: Task };
    expect(patched.task.id).toBe('task_first');
    expect(patched.task.conclusion).toBe('Ready for review');

    const patchNullRes = await fetch(`${daemon.url}${API_ROUTES.task('ws_v3', '1')}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conclusion: null }),
    });
    expect(patchNullRes.status).toBe(200);
    expect(((await patchNullRes.json()) as { task: Task }).task.conclusion).toBeNull();

    // GET /tasks/%231/merge-preview
    const previewRes = await fetch(`${daemon.url}${API_ROUTES.taskMergePreview('ws_v3', '#1')}`);
    expect(previewRes.status).toBe(200);
    const { preview } = (await previewRes.json()) as MergePreviewResponse;
    expect(preview.taskId).toBe('task_first');
    expect(preview.filesChanged.some((f) => f.path === 'seq-one.txt')).toBe(true);

    // GET /tasks/%231/diff
    const diffRes = await fetch(`${daemon.url}${API_ROUTES.taskDiff('ws_v3', '#1')}`);
    expect(diffRes.status).toBe(200);
    const diff = (await diffRes.json()) as TaskDiffResponse;
    expect(diff.taskId).toBe('task_first');
    expect(diff.files.some((f) => f.path === 'seq-one.txt')).toBe(true);

    // DELETE /tasks/%232
    const delRes = await fetch(`${daemon.url}${API_ROUTES.task('ws_v3', '#2')}`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);
    expect(daemon.store.getTask('task_second')).toBeUndefined();
  });
});

describe('Workspace task sequence watermark', () => {
  it('backfills v7 workspaces from their highest task sequence, including archived tasks', () => {
    const dir = makeTempDir('24h-v8-mig-');
    const dbPath = join(dir, 'legacy-v7.db');
    const legacy = openDaemonDatabase(dbPath);
    try {
      const store = new DaemonStore(legacy);
      const source = store.createWorkspace({ name: 'Source', repoPath: dir, panes: [] });
      const target = store.createWorkspace({ name: 'Target', repoPath: dir, panes: [] });
      store.createWorkspace({ name: 'Empty', repoPath: dir, panes: [] });
      store.createTask(source.id, { title: 'Active task' });
      const archivedTask = store.createTask(source.id, { title: 'Archived task' })!;
      const otherTask = store.createTask(target.id, { title: 'Other task' })!;

      legacy.db.exec(`
        ALTER TABLE workspaces DROP COLUMN last_task_seq;
        DELETE FROM schema_migrations WHERE version = 8;
        UPDATE meta SET value = '7' WHERE key = 'schema_version';
      `);
      const updateTask = legacy.db.prepare('UPDATE tasks SET seq = ?, archived = ? WHERE id = ?');
      updateTask.run(9, 1, archivedTask.id);
      updateTask.run(4, 0, otherTask.id);
    } finally {
      legacy.close();
    }

    const migrated = openDaemonDatabase(dbPath);
    try {
      expect(listSchemaMigrations(migrated.db).map((migration) => migration.version)).toContain(8);
      expect(migrated.db.prepare('SELECT name, last_task_seq FROM workspaces ORDER BY name').all())
        .toEqual([
          { name: 'Empty', last_task_seq: 0 },
          { name: 'Source', last_task_seq: 9 },
          { name: 'Target', last_task_seq: 4 },
        ]);
    } finally {
      migrated.close();
    }
  });

  it('keeps deleted and transferred task numbers reserved after reopening the database', () => {
    const dir = makeTempDir('24h-task-seq-');
    const dbPath = join(dir, 'tasks.db');
    const database = openDaemonDatabase(dbPath);
    let deletedFrom: WorkspaceConfig;
    let movedFrom: WorkspaceConfig;
    let movedTo: WorkspaceConfig;
    try {
      const store = new DaemonStore(database);
      deletedFrom = store.createWorkspace({ name: 'Deleted from', repoPath: dir, panes: [] });
      movedFrom = store.createWorkspace({ name: 'Moved from', repoPath: dir, panes: [] });
      movedTo = store.createWorkspace({ name: 'Moved to', repoPath: dir, panes: [] });

      store.createTask(deletedFrom.id, { title: 'Task to delete' });
      expect(store.deleteTask(deletedFrom.id, '#1')).toBe(true);
      const source = store.createTask(movedFrom.id, { title: 'Task to transfer' })!;
      expect(source.seq).toBe(1);
      const existing = store.createTask(movedTo.id, { title: 'Existing destination task' })!;
      database.db.prepare('UPDATE tasks SET seq = 9 WHERE id = ?').run(existing.id);
      expect(store.transferTask(movedFrom, source, movedTo.id)).toMatchObject({
        source: { id: source.id, seq: 1 },
        task: { workspaceId: movedTo.id, seq: 10 },
      });
    } finally {
      database.close();
    }

    const reopened = openDaemonDatabase(dbPath);
    try {
      const store = new DaemonStore(reopened);
      expect(store.createTask(deletedFrom.id, { title: 'New task after deletion' })?.seq).toBe(2);
      expect(store.resolveTask(deletedFrom.id, '#1')).toBeUndefined();
      expect(store.createTask(movedFrom.id, { title: 'New task after transfer' })?.seq).toBe(2);
      expect(store.resolveTask(movedFrom.id, '#1')).toBeUndefined();
      expect(store.createTask(movedTo.id, { title: 'Next destination task' })?.seq).toBe(11);
    } finally {
      reopened.close();
    }
  });
});

describe('Wave 3: Dual-review aggregation (dual_consensus & advisor_synthesizes)', () => {
  it('enforces dual_consensus approval gating and avoids double round-counting on same SHA', async () => {
    const repoDir = initTempGitRepo('main');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-w3-dual-cons-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Dual Consensus WS',
      repoPath: repoDir,
      squadTemplateId: 'squad-4pane-dual-review',
      reviewMode: 'dual_consensus',
      maxReviewRounds: 2,
      worktreeEnabled: false,
    });
    const [reviewA, reviewB] = ws.panes.filter((p) => p.role === 'review');
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;
    expect(reviewA).toBeTruthy();
    expect(reviewB).toBeTruthy();

    const sha1 = '1111111111111111111111111111111111111111';
    const sha2 = '2222222222222222222222222222222222222222';

    // --- Part A: Consensus approval requires BOTH reviewers ---
    const taskApprove = daemon.store.createTask(ws.id, {
      title: 'Dual approval task',
      status: 'review',
    })!;

    // 1st approved (Review A) MUST NOT flip status to 'ready'
    const a1Res = await fetch(`${daemon.url}${API_ROUTES.taskReview(ws.id, taskApprove.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewerPaneId: reviewA.id,
        decision: 'approved',
        summary: 'Review A LGTM',
        headSha: sha1,
      }),
    });
    expect(a1Res.status).toBe(200);
    const a1 = (await a1Res.json()) as RecordReviewResponse;
    expect(a1.task.status).toBe('review');
    expect(a1.consensusReached).toBe(false);
    expect(a1.pendingReviewerPaneIds).toEqual([reviewB.id]);
    expect(a1.roundVerdicts).toHaveLength(1);
    expect(a1.task.reviewVerdicts).toHaveLength(1);
    expect(a1.task.reviewedSha).toBeUndefined();

    // 2nd approved (Review B on SAME SHA) flips status to 'ready'
    const a2Res = await fetch(`${daemon.url}${API_ROUTES.taskReview(ws.id, taskApprove.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewerPaneId: reviewB.id,
        decision: 'approved',
        summary: 'Review B LGTM',
        headSha: sha1,
      }),
    });
    expect(a2Res.status).toBe(200);
    const a2 = (await a2Res.json()) as RecordReviewResponse;
    expect(a2.task.status).toBe('ready');
    expect(a2.consensusReached).toBe(true);
    expect(a2.pendingReviewerPaneIds).toEqual([]);
    expect(a2.roundVerdicts).toHaveLength(2);
    expect(a2.task.reviewedSha).toBe(sha1);

    // --- Part B: No double round-counting when BOTH reviewers request changes on SAME SHA ---
    const taskBounce = daemon.store.createTask(ws.id, {
      title: 'Dual changes requested task',
      status: 'review',
    })!;

    const c1Res = await fetch(`${daemon.url}${API_ROUTES.taskReview(ws.id, taskBounce.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewerPaneId: reviewA.id,
        decision: 'changes_requested',
        summary: 'Missing null check',
        headSha: sha1,
      }),
    });
    const c1 = (await c1Res.json()) as RecordReviewResponse;
    expect(c1.escalated).toBe(false);
    expect(c1.task.reviewRound).toBe(1);
    expect(c1.task.status).toBe('active');
    expect(c1.consensusReached).toBe(false);

    // Review B also requests changes on SAME sha1 -> MUST NOT increment reviewRound to 2 or escalate!
    const c2Res = await fetch(`${daemon.url}${API_ROUTES.taskReview(ws.id, taskBounce.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewerPaneId: reviewB.id,
        decision: 'changes_requested',
        summary: 'Missing edge case test',
        headSha: sha1,
      }),
    });
    const c2 = (await c2Res.json()) as RecordReviewResponse;
    expect(c2.escalated).toBe(false);
    expect(c2.task.reviewRound).toBe(1);
    expect(c2.task.status).toBe('active');
    expect(c2.roundVerdicts).toHaveLength(2);

    // Round 2 on new commit sha2: Review A requests changes -> hits maxReviewRounds (2) -> auto-escalates to Advisor
    const c3Res = await fetch(`${daemon.url}${API_ROUTES.taskReview(ws.id, taskBounce.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewerPaneId: reviewA.id,
        decision: 'changes_requested',
        summary: 'Still leaking file handles on sha2',
        headSha: sha2,
      }),
    });
    const c3 = (await c3Res.json()) as RecordReviewResponse;
    expect(c3.escalated).toBe(true);
    expect(c3.task.reviewRound).toBe(2);
    expect(c3.task.status).toBe('review');
    expect(c3.handoff?.toPaneId).toBe(advisorPane.id);

    // Review B on same sha2 keeps reviewRound at 2 (not 3!) and preserves full verdict history across sha1 & sha2
    const c4Res = await fetch(`${daemon.url}${API_ROUTES.taskReview(ws.id, taskBounce.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewerPaneId: reviewB.id,
        decision: 'changes_requested',
        summary: 'Also seeing timeout issue on sha2',
        headSha: sha2,
      }),
    });
    const c4 = (await c4Res.json()) as RecordReviewResponse;
    expect(c4.task.reviewRound).toBe(2);
    expect(c4.task.reviewVerdicts).toHaveLength(4);
  });

  async function createReviewFixture({
    repoPath,
    reviewMode,
    squadTemplateId = 'squad-4pane-dual-review',
    maxReviewRounds = 2,
    worktreeEnabled = false,
  }: Pick<CreateWorkspaceRequest, 'repoPath' | 'reviewMode' | 'squadTemplateId' | 'maxReviewRounds' | 'worktreeEnabled'>) {
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-w3-review-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Review WS',
      repoPath,
      squadTemplateId,
      reviewMode,
      worktreeEnabled,
    });

    const dev = ws.panes.find((p) => p.role === 'dev')!;
    const [reviewA, reviewB] = ws.panes.filter((p) => p.role === 'review');
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;

    const task = daemon.store.createTask(ws.id, {
      title: 'Review task',
      status: 'review',
      maxReviewRounds,
    })!;
    function startLocalPane(paneId: string, script = 'process.stdin.resume()') {
      daemon.store.updatePane(ws.id, paneId, {
        adapterId: 'shell',
        command: process.execPath,
        args: ['-e', script],
        autoRestart: false,
      });
      return daemon.ptyManager.startPane(ws.id, paneId);
    }

    async function handoff(request: CreateHandoffRequest, taskId = task.id): Promise<CreateHandoffResponse> {
      const res = await fetch(`${daemon.url}${API_ROUTES.taskHandoff(ws.id, taskId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as CreateHandoffResponse;
    }

    async function requestReview(toPaneId: string, headSha?: string) {
      const response = await handoff({
        fromPaneId: dev.id,
        toPaneId,
        kind: 'review_request',
        message: headSha ? `Review ${headSha}` : 'Ready for review',
      });
      expect(response).toMatchObject({ escalated: false, task: { status: 'review' } });
      return response.handoff;
    }

    async function expectApprovalHandoff(
      fromPaneId: string,
      toPaneId: string,
      status: Task['status'],
      reviewRound: number,
    ): Promise<void> {
      const response = await handoff({ fromPaneId, toPaneId, kind: 'review_approved', message: 'Review approved' });
      expect(response).toMatchObject({
        task: { status, reviewRound },
        escalated: false,
        handoff: { fromPaneId, toPaneId, kind: 'review_approved', deliveryStatus: 'delivered', escalatedToAdvisor: false },
      });
    }

    async function dispatch(round: number, ...paneIds: string[]): Promise<void> {
      for (const toPaneId of paneIds) {
        const handoff = await requestReview(toPaneId);
        expect(handoff).toMatchObject({ toPaneId, kind: 'review_request', round, deliveryStatus: 'delivered' });
      }
    }

    async function record(
      reviewerPaneId: string,
      decision: RecordReviewRequest['decision'],
      summary: string,
      options: Pick<RecordReviewRequest, 'headSha' | 'notifyPaneId'> = {},
    ): Promise<RecordReviewResponse> {
      const res = await fetch(`${daemon.url}${API_ROUTES.taskReview(ws.id, task.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reviewerPaneId, decision, summary, ...options }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as RecordReviewResponse;
    }
    return { daemon, ws, task, dev, reviewA, reviewB, advisorPane, record, startLocalPane, dispatch, requestReview, handoff, expectApprovalHandoff };
  }

  it.each(['approved', 'changes_requested', 'escalated'] as const)(
    'records a concurrent %s request once and returns the original verdict and notification on retry', async decision => {
      const { daemon, ws, task, reviewA, dev } = await createReviewFixture({ repoPath: initTempGitRepo(), reviewMode: 'single' });
      const request = {
        reviewerPaneId: reviewA.id, decision, summary: 'Verify this once', clientRequestId: 'one_review',
        expectedReviewer: { role: reviewA.role, adapterId: reviewA.adapterId },
        ...(decision === 'changes_requested' ? { notifyPaneId: dev.id } : {}),
      };
      const url = daemon.url + API_ROUTES.taskReview(ws.id, task.id);
      const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': request.clientRequestId };
      const post = (body: object) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
      expect((await fetch(url)).status).toBe(400);
      expect((await fetch(url, { headers })).status).toBe(404);
      const votes = await Promise.all(Array.from({ length: 5 }, async () => {
        const res = await post(request);
        expect(res.status).toBe(200);
        return await res.json() as RecordReviewResponse;
      }));
      const first = votes.find(v => !v.recovered)!;
      expect(votes.filter(v => v.recovered)).toHaveLength(4);
      expect(first.task.reviewRound).toBe(1);
      expect(first.clientRequestId).toBe(request.clientRequestId);
      for (const vote of votes) {
        expect(vote.verdict).toEqual(first.verdict);
        expect(vote.handoff?.id).toBe(first.handoff?.id);
      }
      expect(daemon.store.countHandoffs(ws.id)).toBe(decision === 'approved' ? 0 : 1);
      expect(daemon.store.listTaskEvents(task.id).filter(e => e.type === 'review_recorded')).toHaveLength(1);
      expect((await post({ ...request, summary: 'Do not silently reuse the first verdict' })).status).toBe(409);
      expect((await post({ ...request, clientRequestId: 'different_id' })).status).toBe(400);
      const get = await fetch(url, { headers });
      expect(get.headers.get('cache-control')).toBe('no-store');
      expect(await get.json()).toMatchObject({ recovered: true, verdict: first.verdict, task: { id: task.id } });
      const other = daemon.store.createTask(ws.id, { title: 'Other review', status: 'review' })!;
      expect((await fetch(daemon.url + API_ROUTES.taskReview(ws.id, other.id), { headers })).status).toBe(404);
      expect(daemon.orchestrator.deleteTask(daemon.store.getTask(task.id)!)).toBe(true);
      expect(daemon.store.getReviewReceipt(task, request.clientRequestId)).toBeUndefined();
    },
  );

  it('protects an individual reviewer from stale submissions while allowing independent concurrent votes', async () => {
    const { daemon, ws, task, reviewA, reviewB } = await createReviewFixture({
      repoPath: initTempGitRepo(), reviewMode: 'dual_consensus',
    });
    const req: RecordReviewRequest = {
      reviewerPaneId: reviewA.id, decision: 'approved', summary: 'A checked focus',
      clientRequestId: 'first', expectedVerdictRevision: null,
    };
    const record = (patch: Partial<RecordReviewRequest> = {}) =>
      daemon.orchestrator.recordReview(ws.id, task.id, { ...req, ...patch });
    vi.useFakeTimers({ toFake: ['Date'] });
    const [first, second] = await Promise.all([
      record(), record({ reviewerPaneId: reviewB.id, clientRequestId: 'independent', summary: 'B checked touch' }),
    ]);
    expect(second.task).toMatchObject({ status: 'ready', reviewRound: 1 });
    expect(second.task.reviewVerdicts).toHaveLength(2);
    const change = { decision: 'changes_requested' as const, summary: 'Check focus again', clientRequestId: 'third' };
    await expect(record(change)).rejects.toMatchObject({ code: 'REVIEW_UPDATED' });
    expect(daemon.store.getReviewReceipt(task, 'third')).toBeUndefined();
    expect(daemon.store.getTask(task.id)!).toMatchObject({ status: 'ready', reviewRound: 1 });
    expect(daemon.store.listTaskEvents(task.id).filter(e => e.type === 'review_recorded')).toHaveLength(2);
    expect(await record()).toMatchObject({ recovered: true, verdict: first.verdict });
    const fresh = await record({ ...change, expectedVerdictRevision: first.verdict.revisionId });
    expect(fresh.verdict.reviewerPaneId).toBe(reviewA.id);
    expect(fresh.verdict.createdAt).toBe(first.verdict.createdAt);
    expect(fresh.verdict.revisionId).not.toBe(first.verdict.revisionId);
    await expect(record({ ...change, clientRequestId: 'stale', expectedVerdictRevision: first.verdict.revisionId }))
      .rejects.toMatchObject({ code: 'REVIEW_UPDATED' });
  });

  it('keeps a committed verdict when the notification fails and rolls back its receipt when the verdict fails', async () => {
    const { daemon, ws, task, reviewA, dev } = await createReviewFixture({ repoPath: initTempGitRepo(), reviewMode: 'single' });
    const req: RecordReviewRequest = { clientRequestId: 'notify_once', reviewerPaneId: reviewA.id,
      decision: 'changes_requested', notifyPaneId: dev.id, summary: 'Check focus' };
    const record = () => daemon.orchestrator.recordReview(ws.id, task.id, req);
    const fail = vi.spyOn(daemon.store, 'addTaskEvent').mockImplementationOnce(() => { throw new Error('No event written'); });
    await expect(record()).rejects.toThrow('No event written');
    fail.mockRestore();
    expect(daemon.store.getReviewReceipt(task, req.clientRequestId!)).toBeUndefined();
    expect(daemon.store.getTask(task.id)!.reviewRound).toBe(0);
    const send = vi.spyOn(daemon.orchestrator, 'sendToPane').mockRejectedValueOnce(new Error('Disconnected'));
    const first = await record();
    expect(first).toMatchObject({ recovered: true, notificationUnconfirmed: true, verdict: { summary: req.summary } });
    expect(await record()).toMatchObject({ recovered: true, notificationUnconfirmed: true, verdict: first.verdict });
    expect(send).toHaveBeenCalledOnce();
    expect(daemon.store.getTask(task.id)!.reviewRound).toBe(1);
  });

  it('rejects a changed reviewer or destination before writing a verdict', async () => {
    const { daemon, ws, task, reviewA, dev } = await createReviewFixture({ repoPath: initTempGitRepo(), reviewMode: 'single' });
    const wrong = { role: 'custom' as const, adapterId: 'shell' };
    const req: RecordReviewRequest = { clientRequestId: 'changed_pane', reviewerPaneId: reviewA.id,
      decision: 'changes_requested', notifyPaneId: dev.id, summary: 'Only notify the chosen recipient' };
    for (const guard of [{ expectedReviewer: wrong }, { expectedRecipient: wrong }, { expectedAssigneeId: 'previous' }]) {
      await expect(daemon.orchestrator.recordReview(ws.id, task.id, { ...req, ...guard }))
        .rejects.toMatchObject({ code: 'PANE_TARGET_CHANGED' });
    }
    expect(daemon.store.getTask(task.id)!.reviewRound).toBe(0);
    expect(daemon.store.getReviewReceipt(task, req.clientRequestId!)).toBeUndefined();
    expect(daemon.store.countHandoffs(ws.id)).toBe(0);
  });

  it('keeps an opted-in review notification queued once and does not reuse a key across delivery policies', async () => {
    const { daemon, ws, task, reviewA, dev } = await createReviewFixture({ repoPath: initTempGitRepo(), reviewMode: 'single' });
    const req: RecordReviewRequest = {
      clientRequestId: 'queue_notice', reviewerPaneId: reviewA.id, decision: 'changes_requested', notifyPaneId: dev.id,
      waitForIdle: true, queueIfStopped: true, expectedAssigneeId: null, summary: 'Retain focus',
      expectedRecipient: { role: dev.role, adapterId: dev.adapterId },
    };
    const post = (body: object) => fetch(daemon.url + API_ROUTES.taskReview(ws.id, task.id), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    expect((await post({ ...req, queueIfStopped: 'true' })).status).toBe(400);
    const first = await (await post(req)).json() as RecordReviewResponse;
    expect(first.handoff).toMatchObject({ toPaneId: dev.id, deliveryStatus: 'queued', waitForIdle: true });
    expect((await post({ ...req, waitForIdle: false })).status).toBe(409);
    expect(await (await post(req)).json()).toMatchObject({ recovered: true, handoff: { id: first.handoff!.id } });
    expect(daemon.store.countHandoffs(ws.id)).toBe(1);
  });

  async function createSynthesisReview(maxReviewRounds = 2) {
    const repoPath = initTempGitRepo('main');
    const fixture = await createReviewFixture({ repoPath, maxReviewRounds });
    expect(fixture.ws.reviewMode).toBe('advisor_synthesizes');
    return { ...fixture, sha: git(repoPath, ['rev-parse', 'HEAD']) };
  }

  it('counts reviewer and Advisor feedback once before dispatching both reviewers in round two', async () => {
    const { daemon, task, sha, dev, reviewA, reviewB, advisorPane, record, handoff, startLocalPane, dispatch } =
      await createSynthesisReview();
    for (const pane of [dev, reviewA, reviewB, advisorPane]) startLocalPane(pane.id);
    await dispatch(1, reviewA.id, reviewB.id);
    expect(daemon.store.getTask(task.id)).toMatchObject({ status: 'review', reviewRound: 0 });

    const objection = await record(reviewA.id, 'changes_requested', 'Verify rollback', { headSha: sha });
    expect(objection).toMatchObject({
      verdict: { round: 1, decision: 'changes_requested' },
      task: { status: 'review', reviewRound: 1 },
      escalated: false,
      handoff: { toPaneId: advisorPane.id, kind: 'review_feedback', round: 1, deliveryStatus: 'delivered' },
    });
    const ruling = await record(advisorPane.id, 'changes_requested', 'Add a rollback test', { headSha: sha });
    expect(ruling).toMatchObject({
      verdict: { round: 1, decision: 'changes_requested' },
      task: { status: 'active', reviewRound: 1, reviewVerdicts: [objection.verdict, ruling.verdict] },
      escalated: false,
    });

    const feedback = await handoff({
      fromPaneId: advisorPane.id, toPaneId: dev.id, kind: 'review_feedback', message: 'Add a rollback test',
    });
    expect(feedback).toMatchObject({
      task: { status: 'active', reviewRound: 1, assignedPaneId: dev.id },
      escalated: false,
      handoff: { toPaneId: dev.id, kind: 'review_feedback', round: 1, deliveryStatus: 'delivered', escalatedToAdvisor: false },
    });

    await dispatch(2, reviewA.id, reviewB.id);
    expect(daemon.store.getTask(task.id)).toMatchObject({ status: 'review', reviewRound: 1 });
    expect(daemon.store.listTaskEvents(task.id)).not.toContainEqual(expect.objectContaining({ type: 'escalated' }));

    // R2 has a new request and no recorded rejection yet. Its bounce counts once and reaches the cap.
    const second = await handoff({
      fromPaneId: reviewA.id, toPaneId: dev.id, kind: 'review_feedback', message: 'R2 still needs a fix',
    });
    expect(second).toMatchObject({
      escalated: true, task: { status: 'review', reviewRound: 2 },
      handoff: { kind: 'advisor_escalation', round: 2, toPaneId: advisorPane.id },
    });
  });

  it('delivers counted reviewer feedback and Advisor rework at the cap and keeps explicit escalation manual', async () => {
    const { daemon, ws, task, sha, dev, reviewA, reviewB, advisorPane, record, handoff, startLocalPane, dispatch } =
      await createSynthesisReview(3);
    daemon.store.updateTask(ws.id, task.id, { status: 'active', reviewRound: 2 });
    for (const pane of [dev, reviewA, reviewB, advisorPane]) startLocalPane(pane.id);
    await dispatch(3, reviewA.id, reviewB.id);

    const cap = await record(reviewA.id, 'changes_requested', 'Rollback still fails', { headSha: sha });
    expect(cap).toMatchObject({
      task: { status: 'review', reviewRound: 3 },
      escalated: true,
      handoff: { toPaneId: advisorPane.id, kind: 'advisor_escalation', round: 3, deliveryStatus: 'delivered' },
    });
    const manual = await record(reviewB.id, 'escalated', 'Request an Advisor decision', { headSha: sha });
    expect(manual).toMatchObject({
      verdict: { round: 3, decision: 'escalated' },
      task: { status: 'review', reviewRound: 3 },
      escalated: true,
      handoff: { toPaneId: advisorPane.id, kind: 'advisor_escalation', deliveryStatus: 'delivered' },
    });
    expect(manual.handoff?.message).toContain('[Advisor Escalation]');

    const rework = await record(advisorPane.id, 'changes_requested', 'Fix rollback in Dev', { headSha: sha, notifyPaneId: dev.id });
    expect(rework).toMatchObject({
      verdict: { round: 3, decision: 'changes_requested' },
      task: { status: 'active', reviewRound: 3 },
      escalated: false,
      handoff: { toPaneId: dev.id, kind: 'review_feedback', round: 3, deliveryStatus: 'delivered', escalatedToAdvisor: false },
    });
    const escalations = daemon.store.listTaskEvents(task.id).filter((event) => event.type === 'escalated');
    for (const [fromPane, kind] of [
      [advisorPane, 'review_feedback'],
      [advisorPane, 'assign'],
      [reviewA, 'review_feedback'],
    ] as const) {
      const response = await handoff({ fromPaneId: fromPane.id, toPaneId: dev.id, kind, message: 'Fix rollback in Dev' });
      expect(response).toMatchObject({
        task: { status: 'active', reviewRound: 3, assignedPaneId: dev.id },
        escalated: false,
        handoff: { fromPaneId: fromPane.id, toPaneId: dev.id, kind, deliveryStatus: 'delivered', escalatedToAdvisor: false },
      });
      if (kind === 'review_feedback') expect(response.handoff.round).toBe(3);
    }
    expect(daemon.store.listTaskEvents(task.id).filter((event) => event.type === 'escalated')).toEqual(escalations);
  });

  it.each([
    ['single', 'squad-4pane-dual-review'],
    ['advisor_synthesizes', 'squad-3pane'],
    ['dual_consensus', 'squad-3pane'],
  ] as const)('accepts an explicit approval handoff in %s with %s', async (reviewMode, squadTemplateId) => {
    const { dev, reviewA, startLocalPane, expectApprovalHandoff } = await createReviewFixture({
      repoPath: makeTempDir('24h-w3-review-workspace-'), reviewMode, squadTemplateId,
    });
    startLocalPane(dev.id);
    await expectApprovalHandoff(reviewA.id, dev.id, 'ready', 0);
  });

  it.each(['single', 'advisor_synthesizes', 'dual_consensus'] as const)(
    'preserves done when Dev sends an approval handoff to Review in %s', async (reviewMode) => {
      const { daemon, ws, task, dev, reviewA, startLocalPane, expectApprovalHandoff } = await createReviewFixture({
        repoPath: makeTempDir('24h-w3-review-workspace-'), reviewMode, maxReviewRounds: 3,
      });
      daemon.store.updateTask(ws.id, task.id, { status: 'done', reviewRound: 3 });
      startLocalPane(reviewA.id);
      await expectApprovalHandoff(dev.id, reviewA.id, 'done', 3);
    },
  );

  it.each(['done', 'archived'] as const)('keeps %s notifications free of worktree and workflow changes', async (state) => {
    const repoPath = initTempGitRepo();
    const { daemon, ws, task, dev, reviewA, handoff } = await createReviewFixture({ repoPath, worktreeEnabled: true, reviewMode: 'single' });
    const status = state === 'done' ? 'done' : 'active';
    daemon.store.updateTask(ws.id, task.id, { status, archived: state === 'archived' });
    const refs = git(repoPath, ['branch', '--list']);
    for (const kind of ['human_note', 'review_approved'] as const) {
      const req = { fromPaneId: reviewA.id, toPaneId: dev.id, kind, message: 'FYI', queueIfStopped: true };
      await handoff(req);
      await daemon.orchestrator.sendToPane(ws.id, dev.id, { ...req, taskId: task.id, text: req.message });
      expect(daemon.store.getTask(task.id)).toMatchObject({ status, archived: state === 'archived', reviewRound: 0 });
      expect(daemon.store.getTask(task.id)?.worktreePath).toBeUndefined();
      expect(git(repoPath, ['branch', '--list'])).toBe(refs);
    }
  });

  it('delivers approval notices for a done task without rebinding working Dev or creating a worktree', async () => {
    const repoPath = initTempGitRepo();
    const { daemon, ws, task: taskDone, dev, reviewA, advisorPane, handoff } =
      await createReviewFixture({ repoPath, worktreeEnabled: true });
    daemon.store.updateTask(ws.id, taskDone.id, { status: 'done' });
    const taskActive = daemon.store.createTask(ws.id, { title: 'Active implementation' })!;
    // Configure the line reader before queueing. Replacing an agent with a
    // shell while its messages are queued intentionally rejects those messages.
    daemon.store.updatePane(ws.id, dev.id, {
      adapterId: 'shell',
      command: process.execPath,
      args: ['-e', `
        const { createInterface } = require('node:readline');
        createInterface({ input: process.stdin, terminal: false }).on('line', (line) => {
          console.log('\\nReceived in ' + process.cwd() + ': ' + line);
        });
        console.log('Dev test pane ready');
      `],
      autoRestart: false,
    });
    const assignmentMessage = 'Implement the next change';
    const assignment = await handoff({
      fromPaneId: advisorPane.id,
      toPaneId: dev.id,
      kind: 'assign',
      message: assignmentMessage,
      queueIfStopped: true,
    }, taskActive.id);
    expect(assignment).toMatchObject({
      task: { status: 'active', worktreePath: expect.any(String), branchName: expect.any(String) },
      handoff: { deliveryStatus: 'queued' },
    });
    const worktreePath = assignment.task.worktreePath!;
    const branchName = assignment.task.branchName!;
    const worktrees = git(repoPath, ['worktree', 'list', '--porcelain']);
    const { pid } = daemon.ptyManager.startPane(ws.id, dev.id);
    const receiptPrefix = `Received in ${realpathSync(worktreePath)}: `;
    function receipts() {
      const { lines } = daemon.ptyManager.getPaneBuffer(dev.id);
      return lines.filter((line) => line.startsWith(receiptPrefix)).map((line) => line.slice(receiptPrefix.length));
    }
    await expect.poll(receipts).toContain(assignmentMessage);
    daemon.ptyManager.handleHookEvent({ workspaceId: ws.id, paneId: dev.id, event: 'UserPromptSubmit' });

    async function expectNotice(notice: CreateHandoffResponse['handoff'], message: string) {
      expect(notice).toMatchObject({
        taskId: taskDone.id,
        fromPaneId: reviewA.id,
        toPaneId: dev.id,
        kind: 'review_approved',
        deliveryStatus: 'delivered',
      });
      expect(notice.message).toContain(`Task: ${taskDone.id}`);
      expect(notice.message).toContain(message);
      await expect.poll(() => receipts().slice(-2)).toEqual([`[Task: ${taskDone.id}]`, message]);

      expect(daemon.store.getTask(taskDone.id)).toMatchObject({
        status: 'done', worktreePath: undefined, branchName: undefined,
      });
      expect(git(repoPath, ['worktree', 'list', '--porcelain'])).toBe(worktrees);
      const response = await fetch(`${daemon.url}${API_ROUTES.panes(ws.id)}`);
      expect(response.status).toBe(200);
      expect((await response.json()).panes).toContainEqual(expect.objectContaining({
        paneId: dev.id, activeTaskId: taskActive.id, worktreePath, cwd: worktreePath, pid, status: 'working',
      }));
      expect(daemon.ptyManager.buildPaneEnvForTest(daemon.store.getPane(dev.id)!, worktreePath)).toMatchObject({
        [HOOK_ENV_VARS.TASK_ID]: taskActive.id,
        [HOOK_ENV_VARS.WORKTREE_PATH]: worktreePath,
        [HOOK_ENV_VARS.BRANCH_NAME]: branchName,
      });
    }

    const message = 'Review completed for the merged change';
    const response = await handoff({ fromPaneId: reviewA.id, toPaneId: dev.id, kind: 'review_approved', message });
    expect(response).toMatchObject({ task: { id: taskDone.id, status: 'done' }, escalated: false });
    await expectNotice(response.handoff, message);

    const text = 'Additional approval notes for the merged change';
    const direct = await daemon.orchestrator.sendToPane(ws.id, dev.id, {
      fromPaneId: reviewA.id, taskId: taskDone.id, kind: 'review_approved', text,
    });
    await expectNotice(direct, text);
  });

  it('keeps reports in review until an authorized Advisor approval and preserves ready afterwards', async () => {
    const { sha, dev, reviewA, advisorPane, record, startLocalPane, expectApprovalHandoff } = await createSynthesisReview();
    for (const pane of [dev, reviewA, advisorPane]) startLocalPane(pane.id);

    await expectApprovalHandoff(reviewA.id, advisorPane.id, 'review', 0);
    await expectApprovalHandoff(dev.id, advisorPane.id, 'review', 0);
    await expectApprovalHandoff(reviewA.id, dev.id, 'review', 0);
    await expectApprovalHandoff(advisorPane.id, dev.id, 'ready', 1);

    const approved = await record(advisorPane.id, 'approved', 'Ready for merge', { headSha: sha });
    expect(approved).toMatchObject({
      verdict: { round: 1, headSha: sha },
      task: { status: 'ready', reviewRound: 1, reviewedSha: sha },
    });
    await expectApprovalHandoff(dev.id, reviewA.id, 'ready', 1);
    await expectApprovalHandoff(reviewA.id, advisorPane.id, 'ready', 1);
  });

  it('binds an Advisor approval handoff to the dispatched round and live branch HEAD', async () => {
    const repoPath = initTempGitRepo();
    const { daemon, ws, task, dev, reviewA, reviewB, advisorPane, record, startLocalPane, dispatch, expectApprovalHandoff } =
      await createReviewFixture({ repoPath, worktreeEnabled: true });
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(ws, task);
    const sha = git(worktreePath, ['rev-parse', 'HEAD']);
    for (const pane of [dev, reviewA, reviewB, advisorPane]) startLocalPane(pane.id);
    await dispatch(1, reviewA.id, reviewB.id);

    await expectApprovalHandoff(advisorPane.id, dev.id, 'ready', 1);
    const approval = { status: 'ready', reviewRound: 1, reviewedSha: sha };
    expect(daemon.store.getTask(task.id)).toMatchObject(approval);

    await expectApprovalHandoff(reviewB.id, advisorPane.id, 'ready', 1);
    expect(daemon.store.getTask(task.id)).toMatchObject(approval);
    const late = await record(reviewB.id, 'approved', 'Late tests verified', { headSha: sha });
    expect(late).toMatchObject({ verdict: { round: 1, headSha: sha }, task: approval });

    git(worktreePath, ['commit', '--allow-empty', '-m', 'Revise the reviewed branch']);
    await expectApprovalHandoff(reviewB.id, advisorPane.id, 'review', 1);
    await expectApprovalHandoff(advisorPane.id, dev.id, 'review', 1);
    expect(daemon.store.getTask(task.id)).toMatchObject({ ...approval, status: 'review' });
  });

  it.each(['reviewedSha', 'reviewRound'] as const)('backfills %s on a ready task through an Advisor handoff', async (missing) => {
    const { daemon, ws, task, sha, dev, reviewA, advisorPane, startLocalPane, dispatch, expectApprovalHandoff } =
      await createSynthesisReview();
    for (const pane of [dev, reviewA]) startLocalPane(pane.id);
    await dispatch(1, reviewA.id);
    daemon.store.updateTask(ws.id, task.id, {
      branchName: 'main',
      status: 'ready',
      reviewRound: missing === 'reviewRound' ? 0 : 1,
      reviewedSha: missing === 'reviewedSha' ? null : sha,
    });

    await expectApprovalHandoff(advisorPane.id, dev.id, 'ready', 1);
    expect(daemon.store.getTask(task.id)).toMatchObject({ status: 'ready', reviewRound: 1, reviewedSha: sha });
  });

  it('preserves current Advisor synthesis on late reports and rechecks the branch HEAD and round on forwarding', async () => {
    const repoPath = initTempGitRepo();
    const { daemon, ws, task, dev, reviewA, reviewB, advisorPane, record, startLocalPane, dispatch, expectApprovalHandoff } =
      await createReviewFixture({ repoPath, worktreeEnabled: true, maxReviewRounds: 3 });
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(ws, task);
    const sha1 = git(worktreePath, ['rev-parse', 'HEAD']);
    for (const pane of [dev, reviewA, reviewB, advisorPane]) startLocalPane(pane.id);
    await dispatch(1, reviewA.id, reviewB.id);

    const a = await record(reviewA.id, 'approved', 'Logic verified', { headSha: sha1 });
    expect(a.task.status).toBe('review');
    const ruling = await record(advisorPane.id, 'approved', 'Ready for merge', { headSha: sha1 });
    expect(ruling.task).toMatchObject({ status: 'ready', reviewRound: 1, reviewedSha: sha1 });
    const late = await record(reviewB.id, 'approved', 'Tests verified', { headSha: sha1 });
    expect(late).toMatchObject({
      verdict: { round: 1, headSha: sha1, decision: 'approved' },
      task: { status: 'ready', reviewRound: 1, reviewedSha: sha1, lastReviewVerdict: ruling.verdict },
    });
    expect(late.task.reviewVerdicts).toEqual([a.verdict, ruling.verdict, late.verdict]);

    git(repoPath, ['commit', '--allow-empty', '-m', 'Advance main independently']);
    await expectApprovalHandoff(reviewB.id, advisorPane.id, 'ready', 1);
    await expectApprovalHandoff(reviewB.id, dev.id, 'ready', 1);

    git(worktreePath, ['commit', '--allow-empty', '-m', 'Revise the reviewed branch']);
    const sha2 = git(worktreePath, ['rev-parse', 'HEAD']);
    for (const [fromPane, toPane] of [[reviewB, dev], [reviewB, advisorPane], [advisorPane, dev]]) {
      // Exercise each forwarding path starting with the persisted approval for sha1.
      daemon.store.updateTask(ws.id, task.id, { status: 'ready' });
      await expectApprovalHandoff(fromPane.id, toPane.id, 'review', 1);
      expect(daemon.store.getTask(task.id)).toMatchObject({ status: 'review', reviewedSha: sha1 });
    }

    await dispatch(2, reviewA.id, reviewB.id);
    const current = await record(advisorPane.id, 'approved', 'Revised branch verified', { headSha: sha2 });
    expect(current).toMatchObject({
      consensusReached: true,
      task: { status: 'ready', reviewRound: 2, reviewedSha: sha2 },
    });
    await expectApprovalHandoff(advisorPane.id, dev.id, 'ready', 2);

    await dispatch(3, reviewA.id, reviewB.id);
    await expectApprovalHandoff(reviewB.id, dev.id, 'review', 2);
    await expectApprovalHandoff(reviewB.id, advisorPane.id, 'review', 2);
  });

  it('records the last explicit dual approval after the bound branch advances without making it ready', async () => {
    const repoPath = initTempGitRepo();
    const { daemon, ws, task, reviewA, reviewB, record } = await createReviewFixture({
      repoPath, reviewMode: 'dual_consensus', worktreeEnabled: true,
    });
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(ws, task);
    const sha1 = git(worktreePath, ['rev-parse', 'HEAD']);
    const a = await record(reviewA.id, 'approved', 'Initial logic verified', { headSha: sha1 });
    expect(a.task.status).toBe('review');
    expect(a.task.reviewedSha).toBeUndefined();

    git(worktreePath, ['commit', '--allow-empty', '-m', 'Advance the task branch during review']);
    const sha2 = git(worktreePath, ['rev-parse', 'HEAD']);
    const stale = await record(reviewB.id, 'approved', 'Initial tests verified', { headSha: sha1 });
    expect(stale).toMatchObject({
      verdict: { reviewerPaneId: reviewB.id, decision: 'approved', headSha: sha1, round: 1 },
      consensusReached: false,
      task: { status: 'review', reviewRound: 0 },
    });
    expect(stale.task.reviewedSha).toBe(a.task.reviewedSha);
    expect(daemon.store.getTask(task.id)).toMatchObject({
      status: 'review', reviewedSha: a.task.reviewedSha, reviewVerdicts: [a.verdict, stale.verdict],
    });
    expect(daemon.store.listAlerts(ws.id)).not.toContainEqual(expect.objectContaining({ kind: 'merge_ready', taskId: task.id }));

    await record(reviewA.id, 'approved', 'Updated logic verified', { headSha: sha2 });
    const current = await record(reviewB.id, 'approved', 'Updated tests verified', { headSha: sha2 });
    expect(current).toMatchObject({ consensusReached: true, task: { status: 'ready', reviewedSha: sha2 } });

    daemon.store.updateTask(ws.id, task.id, { status: 'done' });
    const readyAlerts = () => daemon.store.listAlerts(ws.id).filter((alert) => alert.kind === 'merge_ready' && alert.taskId === task.id);
    const before = readyAlerts();
    const archivedVote = await record(reviewB.id, 'approved', 'Late report for the old commit', { headSha: sha1 });
    expect(archivedVote).toMatchObject({ consensusReached: false, task: { status: 'done', reviewedSha: sha2 } });
    expect(archivedVote.task.reviewVerdicts).toContainEqual(archivedVote.verdict);
    expect(readyAlerts()).toEqual(before);
  });

  it('revokes approval on a reversal and retries only the failed feedback notification', async () => {
    const repoPath = initTempGitRepo();
    const { daemon, ws, task, record, dev, reviewA, startLocalPane, dispatch } = await createReviewFixture({ repoPath, reviewMode: 'single', maxReviewRounds: 4 });
    daemon.store.updateTask(ws.id, task.id, { branchName: 'main' });
    const sha = git(repoPath, ['rev-parse', 'HEAD']);
    const vote = () => record(reviewA.id, 'approved', 'Checked', { headSha: sha.toUpperCase() });
    const reject = () => record(reviewA.id, 'changes_requested', 'Fix typo', { headSha: sha.slice(0, 8), notifyPaneId: dev.id });
    expect((await vote()).task.reviewedSha).toBe(sha);
    const rejected = await reject();
    expect(rejected.task.reviewedSha).toBeUndefined();
    expect(rejected.handoff?.deliveryStatus).toBe('failed');
    await startLocalPane(dev.id);
    const retry = await reject();
    expect(retry.verdict).toEqual(rejected.verdict);
    expect(retry.handoff?.deliveryStatus).toBe('delivered');
    expect((await reject()).handoff).toBeUndefined();
    await startLocalPane(reviewA.id);
    await dispatch(rejected.verdict.round + 1, reviewA.id);
    expect((await reject()).verdict.round).toBe(rejected.verdict.round + 1);
    expect((await vote()).task.reviewedSha).toBe(sha);
    await expect(daemon.orchestrator.recordReview(ws.id, task.id, { reviewerPaneId: reviewA.id, decision: 'approved', summary: 'Bad', headSha: '0000000' })).rejects.toMatchObject({ code: 'REVIEW_SHA_AMBIGUOUS' });
  });

  it.each([1, 3])('escalates the original feedback only once across retries (initial cap %i)', async (maxReviewRounds) => {
    const { daemon, ws, task, record, dev, reviewA, advisorPane } = await createReviewFixture({
      repoPath: initTempGitRepo(), reviewMode: 'single', maxReviewRounds,
    });
    const reject = () => record(reviewA.id, 'changes_requested', 'Fix rollback', { notifyPaneId: dev.id });
    const first = await reject();
    if (maxReviewRounds > 1) daemon.store.updateTask(ws.id, task.id, { maxReviewRounds: 1 });
    const capped = await reject();
    expect(capped).toMatchObject({ escalated: true, verdict: { round: 1, decision: 'escalated' },
      task: { status: 'review', reviewRound: 1, metadata: { reviewCapExceeded: true } } });
    if (maxReviewRounds === 1) expect(capped.verdict).toEqual(first.verdict);
    expect((await reject()).handoff).toBeUndefined();
    expect(daemon.store.listAlerts(ws.id).filter((a) => a.kind === 'review_escalated')).toHaveLength(1);
    const approved = await record(advisorPane.id, 'approved', 'Checked rollback');
    const retried = await reject();
    expect(retried.handoff).toBeUndefined();
    expect(retried.task).toEqual(approved.task);
  });

  it.each(['advisor_synthesizes', 'dual_consensus'] as const)('keeps rework active on an old %s approval retry', async (reviewMode) => {
    const { record, reviewA, reviewB, advisorPane } = await createReviewFixture({ repoPath: initTempGitRepo(), reviewMode });
    const vote = () => record(reviewA.id, 'approved', 'Checked A');
    const initial = await vote();
    const rework = await record(reviewMode === 'dual_consensus' ? reviewB.id : advisorPane.id, 'changes_requested', 'Fix rollback');
    expect(rework.task.status).toBe('active');
    const repeated = await vote();
    expect(repeated.verdict).toEqual(initial.verdict);
    expect(repeated.task).toEqual(rework.task);
    expect(repeated.handoff).toBeUndefined();
  });

  it.each(['advisor_synthesizes', 'dual_consensus', 'single'] as const)(
    'preserves the current %s review state while archiving late approvals', async (reviewMode) => {
      const repoPath = initTempGitRepo();
      const { daemon, ws, task, reviewA, reviewB, advisorPane, record } = await createReviewFixture({ repoPath, reviewMode });
      daemon.store.updateTask(ws.id, task.id, { branchName: 'main' });
      const sha1 = git(repoPath, ['rev-parse', 'HEAD']);
      git(repoPath, ['commit', '--allow-empty', '-m', 'Update the candidate before approval']);
      const sha2 = git(repoPath, ['rev-parse', 'HEAD']);

      const finalReviewer = reviewMode === 'advisor_synthesizes' ? advisorPane : reviewA;
      if (reviewMode === 'dual_consensus') {
        await record(reviewB.id, 'approved', 'Updated tests verified', { headSha: sha2.slice(0, 9).toUpperCase() });
      }
      const approved = await record(finalReviewer.id, 'approved', 'Updated candidate verified', { headSha: sha2 });
      const finalReview = { reviewRound: 1, reviewedSha: sha2, lastReviewVerdict: approved.verdict };
      expect(approved).toMatchObject({ consensusReached: true, task: { status: 'ready', ...finalReview } });
      const alertsBefore = daemon.store.listAlerts(ws.id).filter((alert) => alert.kind === 'merge_ready');
      expect(alertsBefore).toMatchObject([{ taskId: task.id }]);

      for (const [status, reviewerPaneId, headSha, summary] of [
        ['ready', finalReviewer.id, sha1, 'Old candidate while ready'],
        ['active', finalReviewer.id, sha1, 'Old candidate during rework'],
        ['done', finalReviewer.id, sha1, 'Old candidate after completion'],
        ['done', reviewB.id, sha2, 'Additional current-commit approval'],
        ['done', finalReviewer.id, sha2, 'Amended final approval'],
      ] as const) {
        daemon.store.updateTask(ws.id, task.id, { status });
        const late = await record(reviewerPaneId, 'approved', summary, { headSha });
        expect(late).toMatchObject({ consensusReached: false, verdict: { reviewerPaneId, decision: 'approved', headSha, summary } });
        expect(daemon.store.getTask(task.id)).toMatchObject({
          status, ...finalReview, reviewVerdicts: expect.arrayContaining([late.verdict]),
        });
        expect(daemon.store.listAlerts(ws.id).filter((alert) => alert.kind === 'merge_ready')).toEqual(alertsBefore);
          if (status === 'ready') {
            const forwarded = await daemon.orchestrator.handoffTask(ws.id, task.id, {
              fromPaneId: finalReviewer.id, toPaneId: reviewB.id, kind: 'review_approved', message: 'Approved', queueIfStopped: true,
            });
            expect(forwarded.task).toMatchObject({ status: 'ready', reviewedSha: sha2 });
          }
      }
    },
  );

  it('requires every reviewer to approve the current Git HEAD and dispatched round before handoff', async () => {
    const repoPath = initTempGitRepo('main');
    const { daemon, ws, task, dev, reviewA, reviewB, advisorPane, record, startLocalPane, dispatch, expectApprovalHandoff } =
      await createReviewFixture({ repoPath, reviewMode: 'dual_consensus', maxReviewRounds: 3 });
    for (const pane of [dev, reviewA, reviewB]) startLocalPane(pane.id);
    const forward = (status: Task['status'], round: number) => expectApprovalHandoff(reviewA.id, dev.id, status, round);

    const originalSha = git(repoPath, ['rev-parse', 'HEAD']);
    await dispatch(1, reviewA.id, reviewB.id);
    const originalA = await record(reviewA.id, 'approved', 'Initial logic checked');
    expect(originalA.verdict).toMatchObject({ round: 1, headSha: originalSha });
    await forward('review', 0);

    // Votes from outside the Review panes cannot stand in for Review B.
    const advisor = await record(advisorPane.id, 'approved', 'Initial audit checked');
    expect(advisor.pendingReviewerPaneIds).toEqual([reviewB.id]);
    await forward('review', 0);

    git(repoPath, ['commit', '--allow-empty', '-m', 'Update candidate during review']);
    const headSha = git(repoPath, ['rev-parse', 'HEAD']);
    const b1 = await record(reviewB.id, 'approved', 'Tests on updated candidate');
    expect(b1.verdict).toMatchObject({ round: 1, headSha });
    await forward('review', 0);

    const a1 = await record(reviewA.id, 'approved', 'Logic on updated candidate');
    expect(a1).toMatchObject({
      consensusReached: true,
      task: { status: 'ready', reviewRound: 1, reviewedSha: headSha },
    });
    daemon.store.updateTask(ws.id, task.id, { status: 'review' });
    await forward('ready', 1);

    await dispatch(2, reviewA.id, reviewB.id);
    await forward('review', 1);
    const a2 = await record(reviewA.id, 'approved', 'Logic on updated candidate');
    expect(a2).toMatchObject({
      verdict: { round: 2, headSha },
      consensusReached: false,
      pendingReviewerPaneIds: [reviewB.id],
    });
    await forward('review', 1);
    const b2 = await record(reviewB.id, 'approved', 'Tests on updated candidate');
    expect(b2).toMatchObject({
      verdict: { round: 2, headSha },
      consensusReached: true,
      task: { status: 'ready', reviewRound: 2, reviewedSha: headSha },
    });
    daemon.store.updateTask(ws.id, task.id, { status: 'review' });
    await forward('ready', 2);

    git(repoPath, ['commit', '--allow-empty', '-m', 'Advance HEAD after approval']);
    daemon.store.updateTask(ws.id, task.id, { status: 'review' });
    await forward('review', 2);
  });

  it('requires affirmative votes from the current non-Git round for an approval handoff', async () => {
    const { daemon, ws, task, dev, reviewA, reviewB, record, startLocalPane, dispatch, expectApprovalHandoff } =
      await createReviewFixture({
        repoPath: makeTempDir('24h-w3-review-workspace-'), reviewMode: 'dual_consensus', maxReviewRounds: 3,
      });
    for (const pane of [dev, reviewA, reviewB]) startLocalPane(pane.id);
    const forward = (status: Task['status'], round: number) => expectApprovalHandoff(reviewA.id, dev.id, status, round);

    await dispatch(1, reviewA.id, reviewB.id);
    await record(reviewA.id, 'approved', 'Initial logic checked');
    const initial = await record(reviewB.id, 'approved', 'Initial tests checked');
    expect(initial.verdict.headSha).toBeUndefined();
    expect(initial.task).toMatchObject({ status: 'ready', reviewRound: 1 });
    daemon.store.updateTask(ws.id, task.id, { status: 'review' });
    await forward('ready', 1);

    await dispatch(2, reviewA.id, reviewB.id);
    await forward('review', 1);
    const a2 = await record(reviewA.id, 'approved', 'New logic checked');
    expect(a2.verdict.round).toBe(2);
    const b2 = await record(reviewB.id, 'changes_requested', 'Add a missing test');
    expect(b2).toMatchObject({
      verdict: { round: 2, decision: 'changes_requested' },
      consensusReached: false,
      task: { status: 'active', reviewRound: 2 },
    });
    daemon.store.updateTask(ws.id, task.id, { status: 'review' });
    await forward('review', 2);
  });

  it('persists the first approval, wakes Advisor once for both approvals, and waits for the Advisor decision', async () => {
    const { daemon, ws, task, sha, reviewA, reviewB, advisorPane, record } = await createSynthesisReview();
    const r1 = await record(reviewA.id, 'approved', 'Logic looks clean', { headSha: sha });
    expect(r1.task.status).toBe('review');
    expect(r1.consensusReached).toBe(false);
    expect(r1.pendingReviewerPaneIds).toEqual([reviewB.id]);
    expect(r1.handoff).toBeUndefined();
    expect(daemon.store.getTask(task.id)?.reviewVerdicts).toEqual([r1.verdict]);
    const reviewEvents = daemon.store.listTaskEvents(task.id).filter((e) => e.type === 'review_recorded');
    expect(reviewEvents).toMatchObject([{
      actor: reviewA.name,
      payload: { decision: 'approved', headSha: sha, pendingReviewerPaneIds: [reviewB.id] },
    }]);
    expect(daemon.store.listHandoffs(ws.id, { taskId: task.id })).toEqual([]);

    const r2 = await record(reviewB.id, 'approved', 'Security checks pass', { headSha: sha });
    expect(r2.task.status).toBe('review');
    expect(r2.consensusReached).toBe(false);
    expect(r2.pendingReviewerPaneIds).toEqual([]);
    expect(r2.roundVerdicts).toHaveLength(2);
    expect(r2.handoff?.toPaneId).toBe(advisorPane.id);
    expect(r2.handoff?.message).toContain(`${reviewA.name}=approved (Logic looks clean)`);
    expect(r2.handoff?.message).toContain(`${reviewB.name}=approved (Security checks pass)`);
    expect(r2.handoff?.message).toContain(ALL_REVIEWERS_REPORTED_TAIL);
    expect(daemon.store.listHandoffs(ws.id, { taskId: task.id })).toHaveLength(1);

    const r3 = await record(advisorPane.id, 'approved', 'Ready for merge', { headSha: sha });
    expect(r3.task.status).toBe('ready');
    expect(r3.consensusReached).toBe(true);
    expect(r3.task.reviewedSha).toBe(sha);
  });

  it.each([
    ['changes_requested', 'review_feedback'],
    ['escalated', 'advisor_escalation'],
  ] as const)('wakes Advisor on a first %s and reports both verdicts after the second reviewer approves', async (decision, kind) => {
    const { daemon, ws, task, sha, reviewA, reviewB, advisorPane, record } = await createSynthesisReview();
    const first = await record(reviewA.id, decision, 'Check rollback', { headSha: sha });
    expect(first.escalated).toBe(decision === 'escalated');
    expect(first.task.status).toBe('review');
    expect(first.pendingReviewerPaneIds).toEqual([reviewB.id]);
    expect(first.handoff).toMatchObject({ toPaneId: advisorPane.id, kind });
    expect(first.handoff?.message).toContain(`${reviewA.name}=${decision} (Check rollback)`);
    expect(first.handoff?.message).toContain(`Pending reviewers: ${reviewB.name}`);

    const second = await record(reviewB.id, 'approved', 'Tests pass', { headSha: sha });
    expect(second.task.status).toBe('review');
    expect(second.consensusReached).toBe(false);
    expect(second.pendingReviewerPaneIds).toEqual([]);
    expect(second.handoff?.toPaneId).toBe(advisorPane.id);
    expect(second.handoff?.message).toContain(`${reviewA.name}=${decision} (Check rollback)`);
    expect(second.handoff?.message).toContain(`${reviewB.name}=approved (Tests pass)`);
    expect(second.handoff?.message).toContain('All reviewers reported');
    expect(daemon.store.listHandoffs(ws.id, { taskId: task.id })).toHaveLength(2);
  });

  it('scopes three-reviewer synthesis to the current SHA, including concurrent approvals with implicit HEAD', async () => {
    const { daemon, ws, sha, reviewA, reviewB, advisorPane, record } = await createSynthesisReview();
    const reviewC = daemon.store.createPane(ws.id, { role: 'review', name: 'Review C', adapterId: 'shell' })!;
    const previousSha = 'b'.repeat(40);
    await record(reviewA.id, 'changes_requested', 'Old finding', { headSha: previousSha });
    const mixed = await record(reviewB.id, 'approved', 'Old approval', { headSha: previousSha });
    expect(mixed.pendingReviewerPaneIds).toEqual([reviewC.id]);
    expect(mixed.handoff?.toPaneId).toBe(advisorPane.id);
    expect(mixed.handoff?.message).toContain(`${reviewA.name}=changes_requested (Old finding)`);
    expect(mixed.handoff?.message).toContain(`Pending reviewers: ${reviewC.name}`);

    const approvals = await Promise.all([
      record(reviewA.id, 'approved', 'Logic checked', { notifyPaneId: advisorPane.id }),
      record(reviewB.id, 'approved', 'Tests checked'),
    ]);
    for (const approval of approvals) {
      expect(approval.verdict.headSha).toBe(sha);
      expect(approval.handoff).toBeUndefined();
    }
    const final = await record(reviewC.id, 'approved', 'Docs checked');
    expect(final.task.status).toBe('review');
    expect(final.pendingReviewerPaneIds).toEqual([]);
    expect(final.handoff?.toPaneId).toBe(advisorPane.id);
    expect(final.handoff?.message).toContain('Collected verdicts (3/3)');
    expect(final.handoff?.message).toContain(`${reviewA.name}=approved (Logic checked)`);
    expect(final.handoff?.message).toContain(`${reviewB.name}=approved (Tests checked)`);
    expect(final.handoff?.message).toContain(`${reviewC.name}=approved (Docs checked)`);
    expect(final.handoff?.message).toContain('All reviewers reported');
    expect(final.handoff?.message).not.toContain('Old finding');
  });

  it('sends requested feedback to Dev below the cap and escalates at the cap', async () => {
    const { ws, sha, reviewA, advisorPane, record } = await createSynthesisReview();
    const devPane = ws.panes.find((p) => p.role === 'dev')!;
    const first = await record(reviewA.id, 'changes_requested', 'Fix rollback', {
      headSha: sha, notifyPaneId: devPane.id,
    });
    expect(first).toMatchObject({
      escalated: false, task: { status: 'active' }, handoff: { kind: 'review_feedback', toPaneId: devPane.id },
    });
    const second = await record(reviewA.id, 'changes_requested', 'Rollback still fails', {
      headSha: 'c'.repeat(40), notifyPaneId: devPane.id,
    });
    expect(second).toMatchObject({
      escalated: true, task: { status: 'review' }, handoff: { kind: 'advisor_escalation', toPaneId: advisorPane.id },
    });
  });

  it('collects fresh votes for a reopened round on the same SHA and preserves the earlier ruling', async () => {
    const { daemon, ws, task, sha, dev, reviewA, reviewB, advisorPane, record, startLocalPane, dispatch } =
      await createSynthesisReview(4);
    const head = { headSha: sha };
    startLocalPane(dev.id);
    startLocalPane(reviewA.id);
    startLocalPane(reviewB.id);

    const a1 = await record(reviewA.id, 'approved', 'Initial A', head);
    const b1 = await record(reviewB.id, 'approved', 'Initial B', head);
    const ruling = await record(advisorPane.id, 'changes_requested', 'Verify rollback', head);
    const firstRound = [a1.verdict, b1.verdict, ruling.verdict];
    expect(ruling.task).toMatchObject({ status: 'active', reviewRound: 1, reviewVerdicts: firstRound });

    await dispatch(2, reviewA.id, reviewB.id);
    const a2 = await record(reviewA.id, 'approved', 'Verified rollback', head);
    expect(a2.verdict.round).toBe(2);
    expect(a2.roundVerdicts).toEqual([a2.verdict]);
    expect(a2.pendingReviewerPaneIds).toEqual([reviewB.id]);
    expect(a2.handoff).toBeUndefined();
    const b2 = await record(reviewB.id, 'approved', 'Verified tests', head);
    expect(b2.roundVerdicts).toEqual([a2.verdict, b2.verdict]);
    expect(b2.handoff).toMatchObject({ round: 2, toPaneId: advisorPane.id });
    expect(b2.handoff?.message).toContain('Collected verdicts (2/2)');
    expect(b2.handoff?.message).toContain(`${reviewA.name}=approved (Verified rollback)`);
    expect(b2.handoff?.message).toContain(`${reviewB.name}=approved (Verified tests)`);
    expect(daemon.store.getTask(task.id)?.reviewVerdicts).toEqual([...firstRound, a2.verdict, b2.verdict]);

    // A direct return to Dev also permits a new dispatch without an intervening Advisor verdict.
    await record(reviewB.id, 'changes_requested', 'Check teardown', { ...head, notifyPaneId: dev.id });
    await dispatch(3, reviewA.id, reviewB.id);
    const a3 = await record(reviewA.id, 'approved', 'Verified teardown', head);
    expect(a3.verdict.round).toBe(3);
    expect(a3.roundVerdicts).toEqual([a3.verdict]);
    expect(a3.handoff).toBeUndefined();

    // An Advisor ruling closes its round even before the next explicit dispatch.
    await record(advisorPane.id, 'changes_requested', 'Repeat the teardown check', head);
    const a4 = await record(reviewA.id, 'approved', 'Repeated teardown', head);
    expect(a4.verdict.round).toBe(4);
    expect(a4.roundVerdicts).toEqual([a4.verdict]);
    expect(a4.handoff).toBeUndefined();
  });

  it('counts only review panes and records late approvals without reopening ready or done', async () => {
    const { daemon, ws, task, sha, reviewA, reviewB, advisorPane, record, startLocalPane } =
      await createSynthesisReview();
    const dev = ws.panes.find((p) => p.role === 'dev')!;
    const reviewC = daemon.store.createPane(ws.id, { name: 'Review C', role: 'review', adapterId: 'shell' })!;
    const head = { headSha: sha };
    startLocalPane(advisorPane.id);
    await record(dev.id, 'approved', 'Dev verification', head);
    const objection = await record(reviewA.id, 'changes_requested', 'Check cleanup', head);
    expect(objection.handoff).toMatchObject({ toPaneId: advisorPane.id, deliveryStatus: 'delivered' });
    expect(objection.handoff?.message).toContain('Collected verdicts (1/3)');
    expect(objection.handoff?.message).not.toContain('Dev verification');
    expect(objection.pendingReviewerPaneIds).toEqual([reviewB.id, reviewC.id]);

    const ruling = await record(advisorPane.id, 'approved', 'Cleanup verified', head);
    expect(ruling.task.status).toBe('ready');
    const late = await record(reviewC.id, 'approved', 'C verification', { ...head, notifyPaneId: advisorPane.id });
    expect(late.handoff).toBeUndefined();
    expect(late.verdict.round).toBe(ruling.verdict.round);
    expect(late.task).toMatchObject({ status: 'ready', reviewedSha: sha, lastReviewVerdict: ruling.verdict });
    expect(late.pendingReviewerPaneIds).toEqual([reviewB.id]);
    expect(daemon.store.getTask(task.id)?.reviewVerdicts).toContainEqual(late.verdict);
    expect(daemon.store.listTaskEvents(task.id)).toContainEqual(expect.objectContaining({
      type: 'review_recorded', actor: reviewC.name,
      payload: expect.objectContaining({ round: ruling.verdict.round, headSha: sha, pendingReviewerPaneIds: [reviewB.id] }),
    }));

    daemon.store.updateTask(ws.id, task.id, { status: 'done' });
    const last = await record(reviewB.id, 'approved', 'B verification', head);
    expect(last.task).toMatchObject({ status: 'done', reviewedSha: sha, lastReviewVerdict: ruling.verdict });
    expect(last.pendingReviewerPaneIds).toEqual([]);
    expect(last.handoff).toBeUndefined();
    expect(daemon.store.listHandoffs(ws.id, { taskId: task.id })).toEqual([objection.handoff]);
  });

  it('delivers a complete round once on an exact approval retry and reports a changed verdict', async () => {
    const { daemon, ws, task, sha, reviewA, reviewB, advisorPane, record, startLocalPane } =
      await createSynthesisReview();
    const head = { headSha: sha };
    startLocalPane(advisorPane.id);
    await record(reviewA.id, 'approved', 'Logic verified', head);
    const complete = await record(reviewB.id, 'approved', 'Tests verified', head);
    expect(complete.handoff).toMatchObject({ toPaneId: advisorPane.id, deliveryStatus: 'delivered' });

    const retry = await record(reviewB.id, 'approved', 'Tests verified', head);
    expect(retry.verdict).toEqual(complete.verdict);
    expect(retry.handoff).toBeUndefined();
    expect(daemon.store.getTask(task.id)?.reviewVerdicts).toEqual(complete.task.reviewVerdicts);
    expect(daemon.store.listHandoffs(ws.id, { taskId: task.id })).toEqual([complete.handoff]);
    const events = daemon.store.listTaskEvents(task.id).filter((e) => e.type === 'review_recorded');
    expect(events.map((e) => e.actor)).toEqual([reviewA.name, reviewB.name]);

    await record(reviewB.id, 'changes_requested', 'Missing teardown case', head);
    const amended = await record(reviewB.id, 'approved', 'Teardown verified', head);
    expect(amended.handoff).toMatchObject({ toPaneId: advisorPane.id, deliveryStatus: 'delivered' });
    expect(amended.handoff?.message).toContain(`${reviewB.name}=approved (Teardown verified)`);
    expect(amended.roundVerdicts).toHaveLength(2);
  });

  it.each([false, true])('collects both first votes on a SHA when only A receives its dispatch (new commit: %s)', async (newCommit) => {
    const { daemon, ws, sha, reviewA, reviewB, advisorPane, record, startLocalPane, dispatch, requestReview } =
      await createSynthesisReview(3);
    startLocalPane(reviewA.id);
    startLocalPane(advisorPane.id);
    let headSha = sha;
    if (newCommit) {
      startLocalPane(reviewB.id);
      await dispatch(1, reviewA.id, reviewB.id);
      await record(reviewA.id, 'approved', 'Original A', { headSha });
      await record(reviewB.id, 'approved', 'Original B', { headSha });
      await record(advisorPane.id, 'changes_requested', 'Revise implementation', { headSha });
      daemon.ptyManager.stopPane(ws.id, reviewB.id);
      git(ws.repoPath, ['commit', '--allow-empty', '-m', 'Apply review revision']);
      headSha = git(ws.repoPath, ['rev-parse', 'HEAD']);
    }
    const round = newCommit ? 2 : 1;
    expect(await requestReview(reviewA.id, headSha)).toMatchObject({ round, deliveryStatus: 'delivered' });
    expect(await requestReview(reviewB.id, headSha)).toMatchObject({ round, deliveryStatus: 'failed' });
    const a = await record(reviewA.id, 'approved', 'Verified A', { headSha });
    expect(a.verdict.round).toBe(round);
    expect(a.pendingReviewerPaneIds).toEqual([reviewB.id]);
    expect(a.handoff).toBeUndefined();
    startLocalPane(reviewB.id);
    const b = await record(reviewB.id, 'approved', 'Verified B', { headSha });
    expect(b.verdict.round).toBe(round);
    expect(b.roundVerdicts).toEqual([a.verdict, b.verdict]);
    expect(b.pendingReviewerPaneIds).toEqual([]);
    expect(b.handoff).toMatchObject({ round, toPaneId: advisorPane.id, deliveryStatus: 'delivered' });
    expect(b.handoff?.message).toContain('Collected verdicts (2/2)');
  });

  it('retains B’s implicit R2 vote when only A receives R3', async () => {
    const { daemon, ws, task, sha, reviewA, reviewB, advisorPane, record, startLocalPane, dispatch } =
      await createSynthesisReview(4);
    for (const pane of [reviewA, reviewB, advisorPane]) startLocalPane(pane.id);
    const head = { headSha: sha };
    await dispatch(1, reviewA.id, reviewB.id);
    await record(reviewA.id, 'approved', 'First A', head);
    const b1 = await record(reviewB.id, 'approved', 'First B', head);
    await record(advisorPane.id, 'changes_requested', 'Repeat checks', head);
    const b2 = await record(reviewB.id, 'approved', 'Second B', head);
    const a2 = await record(reviewA.id, 'changes_requested', 'New finding', head);
    expect(b2.verdict.round).toBe(2);
    expect(a2.handoff).toMatchObject({ round: 2, toPaneId: advisorPane.id, deliveryStatus: 'delivered' });
    await dispatch(3, reviewA.id);
    const a3 = await record(reviewA.id, 'approved', 'Third A', head);
    expect(a3.verdict.round).toBe(3);
    expect(a3.pendingReviewerPaneIds).toEqual([reviewB.id]);
    const handoffs = daemon.store.listHandoffs(ws.id, { taskId: task.id });

    const retry = await record(reviewB.id, 'approved', 'Second B', head);
    expect(retry.verdict).toEqual(b2.verdict);
    expect(retry.handoff).toBeUndefined();
    expect(retry.task.reviewVerdicts?.filter((v) => v.reviewerPaneId === reviewB.id)).toEqual([b1.verdict, b2.verdict]);
    expect(daemon.store.listHandoffs(ws.id, { taskId: task.id })).toEqual(handoffs);
  });

  it.each([
    [2, false],
    [2, true],
    [3, true],
  ] as const)('delivers B’s R2 feedback when only A receives R3 (%s completed rounds, formal B verdict %s)', async (completedRound, recordBVote) => {
    const { daemon, task, sha, dev, reviewA, reviewB, advisorPane, record, startLocalPane, dispatch, handoff } =
      await createSynthesisReview(3);
    for (const pane of [dev, reviewA, reviewB, advisorPane]) startLocalPane(pane.id);
    const head = { headSha: sha };
    await record(advisorPane.id, 'changes_requested', 'Add a rollback test', head);
    await dispatch(2, reviewA.id, reviewB.id);
    await record(reviewA.id, 'changes_requested', 'Rollback still fails', head);
    const r2 = await record(advisorPane.id, 'changes_requested', 'Cover retries during rollback', head);
    expect(r2).toMatchObject({ verdict: { round: 2 }, task: { status: 'active', reviewRound: 2 }, escalated: false });
    await dispatch(3, reviewA.id);
    if (completedRound === 3) {
      const ruling = await record(advisorPane.id, 'changes_requested', 'Verify another rollback path', head);
      expect(ruling).toMatchObject({ verdict: { round: 3 }, escalated: false });
    }
    expect(daemon.store.getTask(task.id)?.reviewRound).toBe(completedRound);

    const delivery = {
      fromPaneId: reviewB.id, toPaneId: dev.id, kind: 'review_feedback',
      round: 2, maxRounds: 3, deliveryStatus: 'delivered', escalatedToAdvisor: false,
    };
    if (recordBVote) {
      const objection = await record(reviewB.id, 'changes_requested', 'Cover rollback after a timeout', {
        ...head, notifyPaneId: dev.id,
      });
      expect(objection).toMatchObject({
        verdict: { round: 2, decision: 'changes_requested', headSha: sha },
        task: { status: 'active', reviewRound: completedRound },
        escalated: false,
        handoff: delivery,
      });
      expect(objection.handoff?.message).toContain('[Review R2/3 Changes Requested]');
    }

    const feedback = await handoff({
      fromPaneId: reviewB.id, toPaneId: dev.id, kind: 'review_feedback', message: 'Timeout reproduction from round two',
    });
    expect(feedback).toMatchObject({
      task: { status: 'active', reviewRound: completedRound, assignedPaneId: dev.id },
      escalated: false,
      handoff: delivery,
    });
    expect(daemon.store.listTaskEvents(task.id)).not.toContainEqual(expect.objectContaining({ type: 'escalated' }));
  });

  it.each([
    ['changes_requested', 'advisor', 'review_feedback'],
    ['changes_requested', 'dev', 'review_feedback'],
    ['escalated', 'advisor', 'advisor_escalation'],
  ] as const)('keeps A’s approval retry quiet after B sends %s to %s', async (decision, target, kind) => {
    const { daemon, ws, task, sha, dev, reviewA, reviewB, advisorPane, record, startLocalPane } = await createSynthesisReview();
    const recipient = target === 'dev' ? dev : advisorPane;
    startLocalPane(recipient.id);
    const head = { headSha: sha };
    const a = await record(reviewA.id, 'approved', 'Checked A', head);
    const b = await record(reviewB.id, decision, 'Finding B', { ...head, notifyPaneId: target === 'dev' ? dev.id : undefined });
    expect(b.handoff).toMatchObject({ toPaneId: recipient.id, kind, deliveryStatus: 'delivered' });
    const key = computeSynthesisKey(1, sha, [reviewB, reviewA], new Map([[reviewB.id, b.verdict], [reviewA.id, a.verdict]]));
    expect(daemon.store.getSynthesisDeliveryState(task.id, advisorPane.id, key)).toBe(target === 'dev' ? 'none' : 'active_or_delivered');
    const retry = await record(reviewA.id, 'approved', 'Checked A', head);
    expect(retry.verdict).toEqual(a.verdict);
    expect(retry.handoff).toBeUndefined();
    if (target === 'dev') {
      expect(retry.task.status).toBe('active');
      daemon.store.updateTask(ws.id, task.id, { status: 'review' });
      expect((await record(reviewA.id, 'approved', 'Checked A', head)).handoff).toBeUndefined();
    }
    expect(daemon.store.listHandoffs(ws.id, { taskId: task.id })).toEqual([b.handoff]);
  });

  it.each([true, false])('keeps B on R1 on both sides of A’s R2 vote (explicit R1 dispatch: %s)', async (dispatchR1) => {
    const { daemon, ws, task, sha, dev, reviewA, reviewB, advisorPane, record, startLocalPane, dispatch } =
      await createSynthesisReview();
    for (const pane of [dev, reviewA, reviewB, advisorPane]) startLocalPane(pane.id);
    if (dispatchR1) await dispatch(1, reviewA.id, reviewB.id);
    const head = { headSha: sha };
    const a1 = await record(reviewA.id, 'changes_requested', 'Fix rollback', { ...head, notifyPaneId: dev.id });
    const b1 = await record(reviewB.id, 'approved', 'Initial checks', head);
    expect(a1.handoff).toMatchObject({ round: 1, toPaneId: dev.id, deliveryStatus: 'delivered' });
    expect(b1.handoff).toMatchObject({ round: 1, toPaneId: advisorPane.id, deliveryStatus: 'delivered' });

    await dispatch(2, reviewA.id);
    async function retryB() {
      const retry = await record(reviewB.id, 'approved', 'Initial checks', head);
      expect(retry.verdict).toEqual(b1.verdict);
      expect(retry.roundVerdicts).toEqual([a1.verdict, b1.verdict]);
      expect(retry.handoff).toBeUndefined();
    }
    await retryB();
    const a2 = await record(reviewA.id, 'approved', 'Rollback verified', head);
    expect(a2.verdict.round).toBe(2);
    expect(a2.roundVerdicts).toEqual([a2.verdict]);
    expect(a2.pendingReviewerPaneIds).toEqual([reviewB.id]);
    expect(a2.handoff).toBeUndefined();
    await retryB();
    expect(daemon.store.getTask(task.id)?.reviewVerdicts).toEqual([a1.verdict, b1.verdict, a2.verdict]);

    await dispatch(2, reviewB.id);
    const b2 = await record(reviewB.id, 'approved', 'Rechecked rollback', head);
    expect(b2.handoff).toMatchObject({ round: 2, toPaneId: advisorPane.id, deliveryStatus: 'delivered' });
    expect(b2.handoff?.message).toContain('Collected verdicts (2/2)');
    expect(b2.handoff?.message).not.toContain('Initial checks');
  });

  it('records an early Advisor approval on the newly dispatched round and keeps the old ruling', async () => {
    const { daemon, ws, task, sha, reviewA, reviewB, advisorPane, record, startLocalPane, dispatch } =
      await createSynthesisReview();
    for (const pane of [reviewA, reviewB, advisorPane]) startLocalPane(pane.id);
    const head = { headSha: sha };
    await dispatch(1, reviewA.id, reviewB.id);
    const a1 = await record(reviewA.id, 'approved', 'Initial A', head);
    const b1 = await record(reviewB.id, 'approved', 'Initial B', head);
    const r1 = await record(advisorPane.id, 'changes_requested', 'Provide evidence', head);
    expect(r1.verdict.round).toBe(1);

    await dispatch(2, reviewA.id, reviewB.id);
    const r2 = await record(advisorPane.id, 'approved', 'Evidence verified', head);
    expect(r2.verdict.round).toBe(2);
    expect(r2.roundVerdicts).toEqual([r2.verdict]);
    expect(r2.pendingReviewerPaneIds).toEqual([reviewA.id, reviewB.id]);
    expect(r2.task).toMatchObject({ status: 'ready', reviewedSha: sha });

    const lateA = await record(reviewA.id, 'approved', 'Evidence reproduced', head);
    expect(lateA.verdict.round).toBe(2);
    expect(lateA.handoff).toBeUndefined();
    expect(lateA.pendingReviewerPaneIds).toEqual([reviewB.id]);
    expect(daemon.store.getTask(task.id)).toMatchObject({
      status: 'ready', reviewedSha: sha, lastReviewVerdict: r2.verdict,
      reviewVerdicts: [a1.verdict, b1.verdict, r1.verdict, r2.verdict, lateA.verdict],
    });
    const advisorHandoffs = daemon.store.listHandoffs(ws.id, { taskId: task.id }).filter((h) => h.toPaneId === advisorPane.id);
    expect(advisorHandoffs).toEqual([b1.handoff]);
  });

  it('redelivers a failed approval summary once, even after a later receipt for another SHA in the same round', async () => {
    const { daemon, ws, task, sha, reviewA, reviewB, advisorPane, record, startLocalPane } = await createSynthesisReview();
    const head = { headSha: sha };
    await record(reviewA.id, 'approved', 'Logic verified', head);
    const failed = await record(reviewB.id, 'approved', 'Tests verified', head);
    expect(failed.handoff).toMatchObject({ toPaneId: advisorPane.id, round: 1, deliveryStatus: 'failed' });

    startLocalPane(advisorPane.id);
    const otherHead = { headSha: 'c'.repeat(40) };
    await record(reviewA.id, 'approved', 'Other logic', otherHead);
    const other = await record(reviewB.id, 'approved', 'Other tests', otherHead);
    expect(other.handoff).toMatchObject({ round: 1, deliveryStatus: 'delivered' });

    const retry = await record(reviewB.id, 'approved', 'Tests verified', head);
    expect(retry.verdict).toEqual(failed.verdict);
    expect(retry.handoff).toMatchObject({ toPaneId: advisorPane.id, round: 1, deliveryStatus: 'delivered' });
    expect(retry.handoff?.message).toBe(failed.handoff?.message);
    const again = await record(reviewB.id, 'approved', 'Tests verified', head);
    expect(again.verdict).toEqual(failed.verdict);
    expect(again.handoff).toBeUndefined();
    expect(daemon.store.getTask(task.id)?.reviewVerdicts).toEqual(other.task.reviewVerdicts);
    expect(daemon.store.listTaskEvents(task.id).filter((e) => e.type === 'review_recorded')).toHaveLength(4);
    expect(daemon.store.listHandoffs(ws.id, { taskId: task.id })).toHaveLength(3);
  });

  it('redelivers a cancelled vote set after a different set was delivered in the same millisecond', async () => {
    const { daemon, ws, sha, reviewA, reviewB, advisorPane, record, startLocalPane } = await createSynthesisReview();
    const head = { headSha: sha };
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-02T03:04:05.175Z') });
    startLocalPane(advisorPane.id);
    await record(reviewA.id, 'approved', 'Initial A', head);
    const complete = await record(reviewB.id, 'approved', 'Initial B', head);
    expect(complete.handoff?.deliveryStatus).toBe('delivered');

    daemon.ptyManager.writeInput(advisorPane.id, 'typing', true);
    const amended = await record(reviewA.id, 'approved', 'Amended A', head);
    expect(amended.handoff?.deliveryStatus).toBe('waiting_draft_shield');
    expect(amended.verdict.createdAt).toBe(complete.handoff?.createdAt);
    expect(amended.handoff?.createdAt).toBe(complete.handoff?.createdAt);
    const pendingRetry = await record(reviewB.id, 'approved', 'Initial B', head);
    expect(pendingRetry.handoff).toBeUndefined();

    daemon.ptyManager.stopPane(ws.id, advisorPane.id);
    expect(daemon.store.getHandoff(amended.handoff!.id)?.deliveryStatus).toBe('cancelled');
    daemon.store.updateWorkspace(ws.id, { draftWaitMs: 0 });
    startLocalPane(advisorPane.id);
    const retry = await record(reviewB.id, 'approved', 'Initial B', head);
    expect(retry.handoff?.deliveryStatus).toBe('delivered');
    expect(retry.handoff?.message).toContain(`${reviewA.name}=approved (Amended A)`);
    expect(retry.verdict).toEqual(complete.verdict);
  });

  it('appends the concise triage anchor only when all reviewers have reported without changing synthesis keys', () => {
    const panes = [
      { id: 'rev-a', name: 'Review A' },
      { id: 'rev-b', name: 'Review B' },
    ];
    const partialVotes = new Map([
      [
        'rev-a',
        {
          round: 1,
          decision: 'changes_requested' as const,
          reviewerPaneId: 'rev-a',
          headSha: 'a'.repeat(40),
          summary: 'Fix null crash',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    ]);
    const partialText = formatCollectedReviews(panes, partialVotes);
    expect(partialText).toContain('Pending reviewers: Review B.');
    expect(partialText).not.toContain(ALL_REVIEWERS_REPORTED_TAIL);

    const completeVotes = new Map(partialVotes);
    completeVotes.set('rev-b', {
      round: 1,
      decision: 'approved',
      reviewerPaneId: 'rev-b',
      headSha: 'a'.repeat(40),
      summary: 'Looks good',
      createdAt: '2026-01-01T00:01:00.000Z',
    });
    const completeText = formatCollectedReviews(panes, completeVotes);
    expect(completeText).toContain(ALL_REVIEWERS_REPORTED_TAIL);
    expect(completeText).toContain('verify real production blockers');
    expect(completeText).toContain('downgrade synthetic/non-blocking nits');
    expect(completeText).toContain('keep any rework brief concise');
    // Synthesis key depends only on round, headSha, and sorted [paneId, decision, summary]
    expect(computeSynthesisKey(1, 'a'.repeat(40), panes, completeVotes)).toMatch(/^[\da-f]{64}$/);
  });

  it.each(['single SHA', 'legacy tail', 'distinct texts', 'ambiguous texts', 'unmatched text'] as const)(
    'recovers v6 receipts from complete vote text across colliding timestamps (%s)', async (scenario) => {
      const { daemon, ws, task, sha, reviewA, reviewB, advisorPane, record, startLocalPane } = await createSynthesisReview();
      const db = daemon.database.db;
      const firstTime = '2026-01-02T03:04:05.174Z';
      const collision = '2026-01-02T03:04:05.175Z';
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(firstTime) });
      daemon.store.updateTask(ws.id, task.id, {
        attachments: [{ id: 'evidence', name: 'keep.txt', kind: 'file', path: join(ws.repoPath, 'keep.txt') }],
      });
      startLocalPane(advisorPane.id);
      await record(reviewA.id, 'approved', 'A checked', { headSha: sha });
      const first = await record(reviewB.id, 'approved', 'First B', { headSha: sha });
      expect(first.verdict.createdAt).toBe(firstTime);
      expect(first.handoff?.deliveryStatus).toBe('delivered');
      await vi.waitFor(() => {
        expect(daemon.ptyManager['sessions'].get(advisorPane.id)?.activeWrite).toBeUndefined();
      });
      vi.setSystemTime(new Date(collision));
      const oldMessage = first.handoff!.message.replace('.\nCollected verdicts', '. Collected verdicts');
      const storedMessage =
        scenario === 'unmatched text'
          ? oldMessage.replace('All reviewers reported', 'Historical wording')
          : scenario === 'legacy tail'
            ? oldMessage.replace(ALL_REVIEWERS_REPORTED_TAIL, LEGACY_ALL_REVIEWERS_REPORTED_TAIL)
            : oldMessage;
      db.prepare('UPDATE handoffs SET created_at = ?, delivered_at = ?, message = ? WHERE id = ?').run(
        collision, collision, storedMessage,
        first.handoff!.id,
      );
      const nextSha = 'c'.repeat(40);
      const nextSummary = scenario === 'ambiguous texts' ? 'First B' : 'Second B';
      let failed: RecordReviewResponse | undefined;
      if (scenario !== 'single SHA' && scenario !== 'legacy tail') {
        daemon.ptyManager.stopPane(ws.id, advisorPane.id);
        await record(reviewA.id, 'approved', 'A checked', { headSha: nextSha });
        failed = await record(reviewB.id, 'approved', nextSummary, { headSha: nextSha });
        expect(failed.verdict.createdAt).toBe(collision);
        expect(failed.handoff?.deliveryStatus).toBe('failed');
      }

      db.exec(`ALTER TABLE handoffs DROP COLUMN synthesis_key;
        ALTER TABLE workspaces DROP COLUMN last_task_seq;
        DELETE FROM schema_migrations WHERE version IN (7, 8);
        UPDATE meta SET value = '6' WHERE key = 'schema_version'`);
      expect(runMigrations(db)).toBe(LATEST_SCHEMA_VERSION);
      const receiptKey = db.prepare('SELECT synthesis_key FROM handoffs WHERE id = ?');
      const oldKey = receiptKey.get(first.handoff!.id)?.synthesis_key;
      if (scenario === 'ambiguous texts' || scenario === 'unmatched text') {
        expect(oldKey).toBeNull();
      } else {
        expect(oldKey).toMatch(/^[\da-f]{64}$/);
        expect((await record(reviewB.id, 'approved', 'First B', { headSha: sha })).handoff).toBeUndefined();
      }
      if (failed) {
        const failedKey = receiptKey.get(failed.handoff!.id)?.synthesis_key;
        if (scenario === 'ambiguous texts') expect(failedKey).toBeNull();
        else expect(failedKey).toMatch(/^[\da-f]{64}$/);
        startLocalPane(advisorPane.id);
        const retry = await record(reviewB.id, 'approved', nextSummary, { headSha: nextSha });
        expect(retry.verdict).toEqual(failed.verdict);
        expect(retry.handoff).toMatchObject({ toPaneId: advisorPane.id, deliveryStatus: 'delivered' });
        expect(retry.handoff?.message).toBe(failed.handoff?.message);
        expect((await record(reviewB.id, 'approved', nextSummary, { headSha: nextSha })).handoff).toBeUndefined();
      }
    },
  );

  it('clears stale metadata.escalatedToAdvisor and needsHumanReview when consensus approval moves an escalated task to ready', async () => {
    const repoDir = initTempGitRepo('main');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-w3-esc-clear-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Escalation Clear WS',
      repoPath: repoDir,
      reviewMode: 'single',
      maxReviewRounds: 2,
      worktreeEnabled: false,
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
          name: 'Review',
          role: 'review',
          adapterId: 'shell',
          permissionScope: 'read-only',
          autoRestart: false,
          persistent: true,
          order: 1,
        },
      ],
    });
    const devPane = ws.panes.find((p) => p.role === 'dev')!;
    const reviewPane = ws.panes.find((p) => p.role === 'review')!;

    const task = daemon.store.createTask(ws.id, {
      title: 'Escalated then resolved task',
      status: 'review',
      metadata: { sourceNote: 'keep-me' },
    })!;

    // R1 changes_requested with notifyPaneId -> delivers feedback to Dev (even if stopped, handoff targets Dev)
    const r1Res = await fetch(`${daemon.url}${API_ROUTES.taskReview(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewerPaneId: reviewPane.id,
        decision: 'changes_requested',
        summary: 'Please add error boundary',
        headSha: '1111111111111111111111111111111111111111',
        notifyPaneId: devPane.id,
      }),
    });
    const r1 = (await r1Res.json()) as RecordReviewResponse;
    expect(r1.escalated).toBe(false);
    expect(r1.task.status).toBe('active');
    expect(r1.handoff?.toPaneId).toBe(devPane.id);
    expect(r1.handoff?.message).toContain('Changes Requested');

    // R2 changes_requested -> hits maxReviewRounds (2), sets escalatedToAdvisor & needsHumanReview (no Advisor pane)
    const r2Res = await fetch(`${daemon.url}${API_ROUTES.taskReview(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewerPaneId: reviewPane.id,
        decision: 'changes_requested',
        summary: 'Still broken on R2',
        headSha: '2222222222222222222222222222222222222222',
        notifyPaneId: devPane.id,
      }),
    });
    const r2 = (await r2Res.json()) as RecordReviewResponse;
    expect(r2.escalated).toBe(true);
    expect(r2.task.status).toBe('review');
    expect(r2.task.metadata?.escalatedToAdvisor).toBe(true);
    expect(r2.task.metadata?.needsHumanReview).toBe(true);
    // Escalation branch runs before notifyPaneId -> no feedback sent to Dev at cap
    expect(r2.handoff).toBeUndefined();

    // Resolution approval on new SHA -> flips to ready and clears stale escalation metadata while keeping custom keys
    const r3Res = await fetch(`${daemon.url}${API_ROUTES.taskReview(ws.id, task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewerPaneId: reviewPane.id,
        decision: 'approved',
        summary: 'Resolved cleanly after R2 escalation',
        headSha: '3333333333333333333333333333333333333333',
      }),
    });
    const r3 = (await r3Res.json()) as RecordReviewResponse;
    expect(r3.task.status).toBe('ready');
    expect(r3.consensusReached).toBe(true);
    expect(r3.task.metadata?.escalatedToAdvisor).toBe(false);
    expect(r3.task.metadata?.needsHumanReview).toBe(false);
    expect(r3.task.metadata?.sourceNote).toBe('keep-me');
  });
});

describe('Wave 3: mergeAuthority & Per-Pane Hook Token Authorization Matrix', () => {
  async function createMergeableTask(
    daemon: DaemonServerHandle,
    ws: WorkspaceConfig,
    fileName: string,
  ): Promise<{ task: Task; headSha: string }> {
    const task = daemon.store.createTask(ws.id, { title: `Task ${fileName}` })!;
    const { worktreePath } = await daemon.gitManager.ensureTaskWorktree(ws, task);
    writeFileSync(join(worktreePath, fileName), `content for ${fileName}\n`, 'utf8');
    git(worktreePath, ['add', fileName]);
    git(worktreePath, ['commit', '-m', `Add ${fileName}`]);
    const headSha = git(worktreePath, ['rev-parse', 'HEAD']);
    return { task: daemon.store.getTask(task.id)!, headSha };
  }

  it('enforces the full mergeAuthority matrix across human, either, advisor, dev, review, and forged tokens', async () => {
    const repoDir = initTempGitRepo('main');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-w3-merge-auth-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Merge Auth WS',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      mergeAuthority: 'human',
      verifyCommands: [],
    });
    const otherWs = daemon.store.createWorkspace({
      name: 'Other WS',
      repoPath: initTempGitRepo('main'),
      defaultBranch: 'main',
      worktreeEnabled: false,
      mergeAuthority: 'advisor',
    });

    const devPane = ws.panes.find((p) => p.role === 'dev')!;
    const reviewPane = ws.panes.find((p) => p.role === 'review')!;
    const advisorPane = ws.panes.find((p) => p.role === 'advisor')!;
    const otherAdvisor = otherWs.panes.find((p) => p.role === 'advisor')!;

    // Initialize pane sessions so each pane receives its real per-pane hook token
    for (const p of [devPane, reviewPane, advisorPane, otherAdvisor]) {
      daemon.ptyManager.getPaneState(p);
    }
    const devToken = daemon.ptyManager.getPaneHookToken(devPane.id)!;
    const reviewToken = daemon.ptyManager.getPaneHookToken(reviewPane.id)!;
    const advisorToken = daemon.ptyManager.getPaneHookToken(advisorPane.id)!;
    const otherAdvisorToken = daemon.ptyManager.getPaneHookToken(otherAdvisor.id)!;
    expect(advisorToken).toBeTruthy();

    // Helper to assert dev, review, forged token, and cross-workspace token are ALWAYS rejected with 403 MERGE_FORBIDDEN_ROLE
    const assertAlwaysForbiddenAgents = async (
      mode: MergeAuthority,
      taskId: string,
      headSha: string,
    ) => {
      daemon.store.updateWorkspace(ws.id, { mergeAuthority: mode });

      const forbiddenAttempts: Array<{
        label: string;
        headers: Record<string, string>;
        body: Record<string, unknown>;
      }> = [
        {
          label: `${mode}: dev pane`,
          headers: { 'X-Pane-Id': devPane.id, 'X-Hook-Token': devToken },
          body: { expectedHeadSha: headSha, confirmHumanApproval: true },
        },
        {
          label: `${mode}: review pane`,
          headers: { 'X-Pane-Id': reviewPane.id, 'X-Hook-Token': reviewToken },
          body: { expectedHeadSha: headSha, confirmHumanApproval: true },
        },
        {
          label: `${mode}: forged advisor token`,
          headers: { 'X-Pane-Id': advisorPane.id, 'X-Hook-Token': 'forged-bad-token' },
          body: { expectedHeadSha: headSha },
        },
        {
          label: `${mode}: callerPaneId without hook token`,
          headers: {},
          body: { expectedHeadSha: headSha, callerPaneId: advisorPane.id },
        },
        {
          label: `${mode}: cross-workspace advisor pane`,
          headers: { 'X-Pane-Id': otherAdvisor.id, 'X-Hook-Token': otherAdvisorToken },
          body: { expectedHeadSha: headSha },
        },
      ];

      for (const attempt of forbiddenAttempts) {
        const res = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, taskId)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...attempt.headers },
          body: JSON.stringify(attempt.body),
        });
        expect(res.status, attempt.label).toBe(403);
        const err = (await res.json()) as { error: { code: string } };
        expect(err.error.code, attempt.label).toBe('MERGE_FORBIDDEN_ROLE');
      }
    };

    // --- Mode 1: mergeAuthority = 'human' ---
    const tHuman = await createMergeableTask(daemon, ws, 'human-mode.txt');
    await assertAlwaysForbiddenAgents('human', tHuman.task.id, tHuman.headSha);

    // Verified Advisor is REJECTED in 'human' mode
    const advInHumanRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, tHuman.task.id)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Pane-Id': advisorPane.id,
        'X-Hook-Token': advisorToken,
      },
      body: JSON.stringify({ expectedHeadSha: tHuman.headSha }),
    });
    expect(advInHumanRes.status).toBe(403);
    expect(((await advInHumanRes.json()) as { error: { code: string } }).error.code).toBe(
      'MERGE_FORBIDDEN_ROLE',
    );

    // Human without confirmHumanApproval: true -> 400 HUMAN_APPROVAL_REQUIRED
    const noConfirmRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, tHuman.task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedHeadSha: tHuman.headSha }),
    });
    expect(noConfirmRes.status).toBe(400);
    expect(((await noConfirmRes.json()) as { error: { code: string } }).error.code).toBe(
      'HUMAN_APPROVAL_REQUIRED',
    );

    // Human WITH confirmHumanApproval: true -> SUCCEEDS
    const humanOkRes = await fetch(`${daemon.url}${API_ROUTES.taskMerge(ws.id, tHuman.task.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedHeadSha: tHuman.headSha,
        confirmHumanApproval: true,
        cleanupWorktree: true,
      }),
    });
    expect(humanOkRes.status).toBe(200);
    const humanOk = (await humanOkRes.json()) as MergeTaskResponse;
    expect(humanOk.result.ok).toBe(true);
    expect(humanOk.result.mergedBy).toBe('human');
    expect(humanOk.result.mergedByPaneId).toBeUndefined();
    expect(humanOk.result.pushed).toBe(false);
    const humanEvents = daemon.store.listTaskEvents(tHuman.task.id);
    expect(humanEvents.find((e) => e.type === 'merged')?.actor).toBe('human');

    // --- Mode 2: mergeAuthority = 'either' ---
    const tEitherAdv = await createMergeableTask(daemon, ws, 'either-adv.txt');
    await assertAlwaysForbiddenAgents('either', tEitherAdv.task.id, tEitherAdv.headSha);

    // Verified Advisor SUCCEEDS in 'either' mode (local-only, pushed: false)
    const advEitherRes = await fetch(
      `${daemon.url}${API_ROUTES.taskMerge(ws.id, tEitherAdv.task.id)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pane-Id': advisorPane.id,
          'X-Hook-Token': advisorToken,
        },
        body: JSON.stringify({
          expectedHeadSha: tEitherAdv.headSha,
          cleanupWorktree: true,
        }),
      },
    );
    expect(advEitherRes.status).toBe(200);
    const advEither = (await advEitherRes.json()) as MergeTaskResponse;
    expect(advEither.result.ok).toBe(true);
    expect(advEither.result.mergedBy).toBe('advisor');
    expect(advEither.result.mergedByPaneId).toBe(advisorPane.id);
    expect(advEither.result.pushed).toBe(false);
    expect(daemon.store.listTaskEvents(tEitherAdv.task.id).find((e) => e.type === 'merged')?.actor).toBe(
      'advisor',
    );

    // Human ALSO SUCCEEDS in 'either' mode
    const tEitherHuman = await createMergeableTask(daemon, ws, 'either-human.txt');
    const humanEitherRes = await fetch(
      `${daemon.url}${API_ROUTES.taskMerge(ws.id, tEitherHuman.task.id)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedHeadSha: tEitherHuman.headSha,
          confirmHumanApproval: true,
          cleanupWorktree: true,
        }),
      },
    );
    expect(humanEitherRes.status).toBe(200);
    const humanEither = (await humanEitherRes.json()) as MergeTaskResponse;
    expect(humanEither.result.mergedBy).toBe('human');
    expect(humanEither.result.pushed).toBe(false);

    // --- Mode 3: mergeAuthority = 'advisor' ---
    const tAdvisor = await createMergeableTask(daemon, ws, 'advisor-only.txt');
    await assertAlwaysForbiddenAgents('advisor', tAdvisor.task.id, tAdvisor.headSha);

    // Human is REJECTED with 403 MERGE_FORBIDDEN_ROLE in 'advisor' mode
    const humanInAdvRes = await fetch(
      `${daemon.url}${API_ROUTES.taskMerge(ws.id, tAdvisor.task.id)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedHeadSha: tAdvisor.headSha,
          confirmHumanApproval: true,
        }),
      },
    );
    expect(humanInAdvRes.status).toBe(403);
    expect(((await humanInAdvRes.json()) as { error: { code: string } }).error.code).toBe(
      'MERGE_FORBIDDEN_ROLE',
    );

    // Verified Advisor SUCCEEDS in 'advisor' mode
    const advOnlyRes = await fetch(
      `${daemon.url}${API_ROUTES.taskMerge(ws.id, tAdvisor.task.id)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pane-Id': advisorPane.id,
          'X-Hook-Token': advisorToken,
        },
        body: JSON.stringify({
          expectedHeadSha: tAdvisor.headSha,
          cleanupWorktree: true,
        }),
      },
    );
    expect(advOnlyRes.status).toBe(200);
    const advOnly = (await advOnlyRes.json()) as MergeTaskResponse;
    expect(advOnly.result.ok).toBe(true);
    expect(advOnly.result.mergedBy).toBe('advisor');
    expect(advOnly.result.mergedByPaneId).toBe(advisorPane.id);
    expect(advOnly.result.pushed).toBe(false);
    expect(daemon.store.listTaskEvents(tAdvisor.task.id).find((e) => e.type === 'merged')?.actor).toBe(
      'advisor',
    );
  });
});

describe('Desktop-only daemon: Web UI hosting disabled', () => {
  it('returns 404 WEB_UI_DISABLED for non-API HTTP paths instead of serving static web assets', async () => {
    const daemonDefault = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-w3-web-disabled-data-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemonDefault);

    const rootRes = await fetch(`${daemonDefault.url}/`);
    expect(rootRes.status).toBe(404);
    const rootBody = (await rootRes.json()) as { error?: { code?: string } };
    expect(rootBody.error?.code).toBe('WEB_UI_DISABLED');

    const favRes = await fetch(`${daemonDefault.url}/favicon.ico`);
    expect(favRes.status).toBe(404);
  });
});

describe('Wave 3 fix: Git-tracked .24hours/workspace.json sync guard & patrols preservation', () => {
  it('never dirties a Git-tracked .24hours/workspace.json on workspace/pane updates, keeps Merge Gate unlocked, and preserves patrols on explicit force export', async () => {
    const repoDir = initTempGitRepo('main');
    const configDir = join(repoDir, '.24hours');
    const configPath = join(configDir, 'workspace.json');
    mkdirSync(configDir, { recursive: true });
    const committedConfig = {
      name: 'Tracked Config Repo',
      defaultBranch: 'main',
      worktreeEnabled: true,
      maxReviewRounds: 2,
      verifyCommands: [],
      patrols: [
        {
          name: 'Team Health Patrol',
          enabled: true,
          kind: 'command',
          intervalSeconds: 120,
          command: 'node -e "console.log(\'ok\')"',
          createTaskOnTrigger: true,
          wakePaneOnTrigger: true,
          dedupWindowSeconds: 600,
        },
      ],
    };
    writeFileSync(configPath, `${JSON.stringify(committedConfig, null, 2)}\n`, 'utf8');
    git(repoDir, ['add', '.24hours/workspace.json']);
    git(repoDir, ['commit', '-m', 'Add tracked workspace config with patrols']);
    expect(git(repoDir, ['status', '--porcelain'])).toBe('');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-w3-tracked-cfg-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    // 1. Create workspace (untrusted initially) -> trust via REST
    const createRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Tracked Config Repo',
        repoPath: repoDir,
        autoStartPanes: false,
      }),
    });
    expect(createRes.status).toBe(201);
    const { workspace: createdWs } = (await createRes.json()) as { workspace: WorkspaceConfig };
    expect(createdWs.repoConfigTrusted).toBe(false);

    const trustRes = await fetch(`${daemon.url}${API_ROUTES.workspaceTrustConfig(createdWs.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trust: true }),
    });
    expect(trustRes.status).toBe(200);
    const trustedWs = daemon.store.getWorkspace(createdWs.id)!;
    expect(trustedWs.repoConfigTrusted).toBe(true);
    expect(trustedWs.patrols).toHaveLength(1);
    expect(trustedWs.patrols[0].name).toBe('Team Health Patrol');

    // 2. Mutate workspace guardrails & pane settings (triggers syncRepoWorkspaceConfig(..., false))
    const patchWsRes = await fetch(`${daemon.url}${API_ROUTES.workspace(createdWs.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mergeAuthority: 'either',
        maxReviewRounds: 3,
      }),
    });
    expect(patchWsRes.status).toBe(200);

    const devPane = trustedWs.panes.find((p) => p.role === 'dev')!;
    const patchPaneRes = await fetch(
      `${daemon.url}${API_ROUTES.pane(createdWs.id, devPane.id)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-sonnet-4' }),
      },
    );
    expect(patchPaneRes.status).toBe(200);

    // Main repo MUST stay clean, committed patrols MUST stay intact on disk
    expect(git(repoDir, ['status', '--porcelain'])).toBe('');
    const diskAfterPatch = JSON.parse(readFileSync(configPath, 'utf8')) as {
      patrols?: Array<{ name: string }>;
      maxReviewRounds?: number;
    };
    expect(diskAfterPatch.patrols).toHaveLength(1);
    expect(diskAfterPatch.patrols?.[0].name).toBe('Team Health Patrol');
    expect(diskAfterPatch.maxReviewRounds).toBe(2);

    // 3. Create a branched task & verify Merge Gate is NOT self-locked by hasMainRepoChanges
    const task = daemon.store.createTask(createdWs.id, { title: 'Feature on clean main' });
    const latestWs = daemon.store.getWorkspace(createdWs.id)!;
    const wt = await daemon.gitManager.ensureTaskWorktree(latestWs, task);
    writeFileSync(join(wt.worktreePath, 'feature.txt'), 'clean change\n', 'utf8');
    git(wt.worktreePath, ['add', 'feature.txt']);
    git(wt.worktreePath, ['commit', '-m', 'Add feature']);
    const taskWithBranch = daemon.store.getTask(task.id)!;

    const preview = await daemon.gitManager.getMergePreview(latestWs, taskWithBranch);
    expect(preview.hasMainRepoChanges).toBe(false);
    expect(preview.canMerge).toBe(true);

    // 4. Explicit force=true export writes updated settings AND preserves patrols as CreatePatrolRequest
    const exported = daemon.store.syncRepoWorkspaceConfig(latestWs, true);
    expect(exported).toBe(true);
    const forcedDisk = JSON.parse(readFileSync(configPath, 'utf8')) as {
      mergeAuthority?: string;
      maxReviewRounds?: number;
      patrols?: Array<Record<string, unknown>>;
    };
    expect(forcedDisk.mergeAuthority).toBe('either');
    expect(forcedDisk.maxReviewRounds).toBe(3);
    expect(forcedDisk.patrols).toHaveLength(1);
    expect(forcedDisk.patrols?.[0]).toMatchObject({
      name: 'Team Health Patrol',
      enabled: true,
      kind: 'command',
      intervalSeconds: 120,
      command: 'node -e "console.log(\'ok\')"',
    });
    expect(forcedDisk.patrols?.[0]).not.toHaveProperty('id');
    expect(forcedDisk.patrols?.[0]).not.toHaveProperty('workspaceId');
    expect(forcedDisk.patrols?.[0]).not.toHaveProperty('lastRunAt');
    expect(forcedDisk.patrols?.[0]).not.toHaveProperty('lastOutputHash');
    expect(forcedDisk.patrols?.[0]).not.toHaveProperty('lastOutcome');
  });
});

describe('Stage 3: Live Working Tree Git Changes API (GET /api/workspaces/:wid/git/changes)', () => {
  it('parses porcelain-v1 -z output with spaces & renames and serves live modified/untracked diffs with path-traversal protection', async () => {
    const parsed = parseGitPorcelainZ(
      ' M src/app main.ts\0?? notes/new file.md\0R  dest/renamed.ts\0src/old.ts\0UU conflict.ts\0',
    );
    expect(parsed).toEqual([
      {
        path: 'src/app main.ts',
        indexStatus: ' ',
        worktreeStatus: 'M',
        status: 'modified',
        staged: false,
        unstaged: true,
      },
      {
        path: 'notes/new file.md',
        indexStatus: '?',
        worktreeStatus: '?',
        status: 'untracked',
        staged: false,
        unstaged: true,
      },
      {
        path: 'dest/renamed.ts',
        oldPath: 'src/old.ts',
        indexStatus: 'R',
        worktreeStatus: ' ',
        status: 'renamed',
        staged: true,
        unstaged: false,
      },
      {
        path: 'conflict.ts',
        indexStatus: 'U',
        worktreeStatus: 'U',
        status: 'conflicted',
        staged: true,
        unstaged: true,
      },
    ]);

    const repoDir = initTempGitRepo('main');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-s3-git-changes-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Changes WS',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
    });

    // 1. Clean repo initially
    const cleanRes = await fetch(`${daemon.url}${API_ROUTES.workspaceGitChanges(ws.id)}`);
    expect(cleanRes.status).toBe(200);
    const cleanBody = (await cleanRes.json()) as WorkspaceGitChangesResponse;
    expect(cleanBody.clean).toBe(true);
    expect(cleanBody.files).toEqual([]);
    expect(cleanBody.branch).toBe('main');
    expect(cleanBody.headSha.length).toBeGreaterThanOrEqual(7);

    // 2. Introduce modified tracked file + nested untracked file
    writeFileSync(join(repoDir, 'README.md'), '# Updated README\nsecond line\n', 'utf8');
    mkdirSync(join(repoDir, 'nested'), { recursive: true });
    writeFileSync(join(repoDir, 'nested', 'untracked-note.txt'), 'hello stage 3\n', 'utf8');

    const dirtyRes = await fetch(`${daemon.url}${API_ROUTES.workspaceGitChanges(ws.id)}`);
    expect(dirtyRes.status).toBe(200);
    const dirtyBody = (await dirtyRes.json()) as WorkspaceGitChangesResponse;
    expect(dirtyBody.clean).toBe(false);
    expect(dirtyBody.files.map((f) => f.path).sort()).toEqual([
      'README.md',
      'nested/untracked-note.txt',
    ]);

    const readmeEntry = dirtyBody.files.find((f) => f.path === 'README.md')!;
    expect(readmeEntry.status).toBe('modified');
    expect(readmeEntry.additions).toBeGreaterThanOrEqual(2);
    expect(readmeEntry.hunks?.length).toBeGreaterThan(0);

    const untrackedEntry = dirtyBody.files.find((f) => f.path === 'nested/untracked-note.txt')!;
    expect(untrackedEntry.status).toBe('untracked');
    expect(untrackedEntry.additions).toBe(1);
    expect(untrackedEntry.hunks?.[0]?.lines[0]?.content).toBe('hello stage 3');

    // 3. Single-file filter (?file=README.md) returns only README.md
    const singleRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitChanges(ws.id)}?file=README.md`,
    );
    expect(singleRes.status).toBe(200);
    const singleBody = (await singleRes.json()) as WorkspaceGitChangesResponse;
    expect(singleBody.files.map((f) => f.path)).toEqual(['README.md']);

    // 4. Rejects path traversal (?file=../../etc/passwd) with 400
    const badRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitChanges(ws.id)}?file=../../etc/passwd`,
    );
    expect(badRes.status).toBe(400);
  });
});

describe('Desktop-native local attachments (v5 schema, persistence, and PTY path injection)', () => {
  it('persists local attachment refs on tasks & handoffs and injects deduplicated paths into PTY payloads', async () => {
    const repoDir = initTempGitRepo('main');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-native-att-data-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Attachment Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
      autoStartPanes: false,
    });
    const devPane = ws.panes.find((p) => p.role === 'dev')!;

    const shotAtt = {
      id: 'att_shot1',
      path: '/tmp/clip-20261127-143000-a1b2c3.png',
      name: 'clip-20261127-143000-a1b2c3.png',
      kind: 'image' as const,
      mimeType: 'image/png',
      sizeBytes: 24576,
      source: 'clipboard' as const,
    };
    const logAtt = {
      id: 'att_log1',
      path: '/tmp/error.log',
      name: 'error.log',
      kind: 'file' as const,
      mimeType: 'text/plain',
      sizeBytes: 1024,
      source: 'local' as const,
    };

    // 1. Create task with attachments via REST API
    const createRes = await fetch(`${daemon.url}${API_ROUTES.tasks(ws.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Investigate crash screenshot',
        description: 'See attached screenshot',
        attachments: [shotAtt, shotAtt], // duplicate path should be deduplicated
      }),
    });
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as { task: Task };
    expect(createdBody.task.attachments).toHaveLength(1);
    expect(createdBody.task.attachments?.[0]?.path).toBe(shotAtt.path);
    expect(createdBody.task.attachments?.[0]?.source).toBe('clipboard');

    // 2. Patch task to add second local attachment
    const patchRes = await fetch(`${daemon.url}${API_ROUTES.task(ws.id, createdBody.task.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attachments: [shotAtt, logAtt] }),
    });
    expect(patchRes.status).toBe(200);
    const patchedBody = (await patchRes.json()) as { task: Task };
    expect(patchedBody.task.attachments).toHaveLength(2);

    // 3. Handoff task -> message injects [Attachments (2)] with real local paths (no duplicates)
    const handoffRes = await fetch(
      `${daemon.url}${API_ROUTES.taskHandoff(ws.id, createdBody.task.id)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          toPaneId: devPane.id,
          kind: 'assign',
          message: 'Please fix the layout bug shown in the screenshot.',
          attachments: [shotAtt], // already on task -> must not duplicate!
          queueIfStopped: true,
        }),
      },
    );
    expect(handoffRes.status).toBe(200);
    const handoffBody = (await handoffRes.json()) as { handoff: { message: string; attachments?: Array<{ path: string }> } };
    expect(handoffBody.handoff.message).toContain('[Attachments (2)]');
    expect(handoffBody.handoff.message).toContain(shotAtt.path);
    expect(handoffBody.handoff.message).toContain(logAtt.path);
    // Ensure shotAtt.path appears exactly once (no double injection)
    expect(handoffBody.handoff.message.split(shotAtt.path).length - 1).toBe(1);
    expect(handoffBody.handoff.attachments).toHaveLength(2);

    // 4. Direct pane send with empty text + attachment only succeeds
    const directSendRes = await fetch(
      `${daemon.url}${API_ROUTES.paneSend(ws.id, devPane.id)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '',
          attachments: [logAtt],
          queueIfStopped: true,
        }),
      },
    );
    expect(directSendRes.status).toBe(200);
    const directBody = (await directSendRes.json()) as { handoff: { message: string; attachments?: Array<{ path: string }> } };
    expect(directBody.handoff.message).toContain('[Attachments (1)]');
    expect(directBody.handoff.message).toContain(logAtt.path);
    expect(directBody.handoff.attachments).toHaveLength(1);
  });
});

describe('P2 files/handoffs pagination and untracked preview metadata (task #71)', () => {
  it('returns handoffTotal on workspace snapshot and paginates /handoffs deterministically with limit & offset', async () => {
    const repoDir = initTempGitRepo('main');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-handoff-page-data-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Handoff Pagination Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
      autoStartPanes: false,
    });
    const devPane = ws.panes.find((p) => p.role === 'dev')!;

    for (let i = 1; i <= 25; i += 1) {
      daemon.store.createHandoff({
        workspaceId: ws.id,
        fromRole: 'human',
        toPaneId: devPane.id,
        toRole: 'dev',
        kind: 'note',
        message: `handoff-entry-${String(i).padStart(2, '0')}`,
        escalatedToAdvisor: false,
        deliveryStatus: 'delivered',
        respectDraftShield: false,
      });
    }

    const snapRes = await fetch(`${daemon.url}${API_ROUTES.workspace(ws.id)}`);
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as WorkspaceSnapshotResponse;
    expect(snap.handoffTotal).toBe(25);
    expect(snap.handoffs).toHaveLength(25);

    const page1Res = await fetch(`${daemon.url}${API_ROUTES.handoffs(ws.id)}?limit=10&offset=0`);
    const page2Res = await fetch(`${daemon.url}${API_ROUTES.handoffs(ws.id)}?limit=10&offset=10`);
    const page3Res = await fetch(`${daemon.url}${API_ROUTES.handoffs(ws.id)}?limit=10&offset=20`);
    expect(page1Res.status).toBe(200);
    expect(page2Res.status).toBe(200);
    expect(page3Res.status).toBe(200);

    const page1 = (await page1Res.json()) as ListHandoffsResponse;
    const page2 = (await page2Res.json()) as ListHandoffsResponse;
    const page3 = (await page3Res.json()) as ListHandoffsResponse;

    expect(page1.total).toBe(25);
    expect(page1.hasMore).toBe(true);
    expect(page1.handoffs).toHaveLength(10);
    expect(page2.total).toBe(25);
    expect(page2.hasMore).toBe(true);
    expect(page2.handoffs).toHaveLength(10);
    expect(page3.total).toBe(25);
    expect(page3.hasMore).toBe(false);
    expect(page3.handoffs).toHaveLength(5);

    const allIds = [...page1.handoffs, ...page2.handoffs, ...page3.handoffs].map((h) => h.id);
    expect(new Set(allIds).size).toBe(25);
    expect(page1.handoffs[0]!.message).toBe('handoff-entry-25');
    expect(page3.handoffs[4]!.message).toBe('handoff-entry-01');
  });

  it('paginates >100 handoffs with beforeId keyset cursor without skipping items across out-of-window updates or concurrent inserts', async () => {
    const repoDir = initTempGitRepo('main');
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-handoff-cursor-data-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Handoff Cursor Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
      autoStartPanes: false,
    });
    const devPane = ws.panes.find((p) => p.role === 'dev')!;

    const createdIds: string[] = [];
    for (let i = 1; i <= 107; i += 1) {
      const created = daemon.store.createHandoff({
        workspaceId: ws.id,
        fromRole: 'human',
        toPaneId: devPane.id,
        toRole: 'dev',
        kind: 'note',
        message: `cursor-handoff-${String(i).padStart(3, '0')}`,
        escalatedToAdvisor: false,
        deliveryStatus: i === 3 ? 'queued' : 'delivered',
        respectDraftShield: false,
      });
      createdIds.push(created.id);
    }

    const snapRes = await fetch(`${daemon.url}${API_ROUTES.workspace(ws.id)}`);
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as WorkspaceSnapshotResponse;
    expect(snap.handoffTotal).toBe(107);
    expect(snap.handoffs).toHaveLength(100);
    const tailHandoff = snap.handoffs[snap.handoffs.length - 1]!;
    expect(tailHandoff.message).toBe('cursor-handoff-008');

    // Update an out-of-window queued handoff (#3) to delivered AND insert a concurrent newest handoff (#108)
    daemon.store.updateHandoff(createdIds[2]!, {
      deliveryStatus: 'delivered',
      deliveredAt: new Date().toISOString(),
    });
    const newest108 = daemon.store.createHandoff({
      workspaceId: ws.id,
      fromRole: 'human',
      toPaneId: devPane.id,
      toRole: 'dev',
      kind: 'note',
      message: 'cursor-handoff-108',
      escalatedToAdvisor: false,
      deliveryStatus: 'delivered',
      respectDraftShield: false,
    });

    // Cursor pagination from tail (#8) must return exact #7..#1 with zero skips and updated #3 status
    const olderRes = await fetch(
      `${daemon.url}${API_ROUTES.handoffs(ws.id)}?limit=20&beforeId=${encodeURIComponent(tailHandoff.id)}`,
    );
    expect(olderRes.status).toBe(200);
    const older = (await olderRes.json()) as ListHandoffsResponse;
    expect(older.total).toBe(108);
    expect(older.hasMore).toBe(false);
    expect(older.handoffs.map((h) => h.message)).toEqual([
      'cursor-handoff-007',
      'cursor-handoff-006',
      'cursor-handoff-005',
      'cursor-handoff-004',
      'cursor-handoff-003',
      'cursor-handoff-002',
      'cursor-handoff-001',
    ]);
    expect(older.handoffs.find((h) => h.message === 'cursor-handoff-003')?.deliveryStatus).toBe('delivered');

    // Combining newest108 + initial 100 + older 7 yields all 108 unique records
    const combined = [newest108, ...snap.handoffs, ...older.handoffs];
    expect(new Set(combined.map((h) => h.id)).size).toBe(108);
  });

  it('reports untracked line-limit and 64 KiB size-limit truncation while preserving binary detection and symlink boundary safety', async () => {
    const repoDir = initTempGitRepo('main');
    const outsideDir = makeTempDir('24h-outside-symlink-');
    const outsideSecret = join(outsideDir, 'secret.txt');
    writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_REPO\n', 'utf8');

    const daemon = await startDaemonServer({
      port: 0,
      dataDir: makeTempDir('24h-untracked-meta-data-'),
      dbPath: ':memory:',
      enablePatrolScheduler: false,
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'Untracked Limits Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
      autoStartPanes: false,
    });

    // 1. 405-line untracked text file (under 64 KiB) -> capped at 400 lines with line_limit metadata
    const lines405 = Array.from({ length: 405 }, (_, i) => `line-${i + 1}`).join('\n') + '\n';
    writeFileSync(join(repoDir, 'long-405.txt'), lines405, 'utf8');

    // 2. > 64 KiB untracked text file -> size_limit metadata, not binary
    const largeText = 'a'.repeat(70 * 1024);
    writeFileSync(join(repoDir, 'huge-text.log'), largeText, 'utf8');

    // 3. > 64 KiB untracked binary file (contains NUL byte) -> still classified as binary
    const largeBin = Buffer.alloc(70 * 1024, 0x41);
    largeBin[128] = 0;
    writeFileSync(join(repoDir, 'huge-bin.dat'), largeBin);

    // 4. Untracked symlink escaping repository root -> never read
    symlinkSync(outsideSecret, join(repoDir, 'escape-link.txt'));

    const res = await fetch(`${daemon.url}${API_ROUTES.workspaceGitChanges(ws.id)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as WorkspaceGitChangesResponse;

    const longFile = body.files.find((f) => f.path === 'long-405.txt')!;
    expect(longFile.isBinary).toBe(false);
    expect(longFile.additions).toBe(400);
    expect(longFile.hunks?.[0]?.lines).toHaveLength(400);
    expect(longFile.previewTruncated).toBe(true);
    expect(longFile.previewTruncatedReason).toBe('line_limit');
    expect(longFile.previewLines).toBe(400);
    expect(longFile.totalLines).toBe(405);

    const hugeTextFile = body.files.find((f) => f.path === 'huge-text.log')!;
    expect(hugeTextFile.isBinary).toBe(false);
    expect(hugeTextFile.hunks).toEqual([]);
    expect(hugeTextFile.previewTruncated).toBe(true);
    expect(hugeTextFile.previewTruncatedReason).toBe('size_limit');
    expect(hugeTextFile.previewByteLimit).toBe(64 * 1024);
    expect(hugeTextFile.fileSizeBytes).toBe(70 * 1024);

    const hugeBinFile = body.files.find((f) => f.path === 'huge-bin.dat')!;
    expect(hugeBinFile.isBinary).toBe(true);
    expect(hugeBinFile.previewTruncated).toBeUndefined();

    const escaped = body.files.find((f) => f.path === 'escape-link.txt');
    if (escaped) {
      expect(escaped.hunks).toBeUndefined();
      expect(JSON.stringify(escaped)).not.toContain('TOP_SECRET_OUTSIDE_REPO');
    }
  });

  it('deduplicates retried POST /tasks via Idempotency-Key / clientRequestId without creating duplicate cards', async () => {
    const repoDir = makeTempDir('24h-idem-repo-');
    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir: makeTempDir('24h-idem-data-'),
      enableAutoStartPanes: false,
    });
    handles.push(daemon);

    const ws1 = daemon.store.createWorkspace({
      name: 'Idempotent WS 1',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
      autoStartPanes: false,
    });
    const ws2 = daemon.store.createWorkspace({
      name: 'Idempotent WS 2',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
      autoStartPanes: false,
    });

    const key = 'batch_test_key_row_2';

    // 1. Initial create returns 201 and persists card
    const res1 = await fetch(`${daemon.url}${API_ROUTES.tasks(ws1.id)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify({
        title: 'Retry-safe task',
        status: 'inbox',
        clientRequestId: key,
      }),
    });
    expect(res1.status).toBe(201);
    const body1 = (await res1.json()) as { task: { id: string; seq?: number; title: string } };
    expect(body1.task.title).toBe('Retry-safe task');
    expect(daemon.store.listTasks(ws1.id)).toHaveLength(1);

    // 2. Simulated retry after dropped response (same header + body key) returns 200 with exact same task
    const res2 = await fetch(`${daemon.url}${API_ROUTES.tasks(ws1.id)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify({
        title: 'Retry-safe task',
        status: 'inbox',
        clientRequestId: key,
      }),
    });
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as { task: { id: string; seq?: number } };
    expect(body2.task.id).toBe(body1.task.id);
    expect(body2.task.seq).toBe(body1.task.seq);
    expect(daemon.store.listTasks(ws1.id)).toHaveLength(1);

    // 3. Retry with clientRequestId in body only (no header) also hits cache
    const res3 = await fetch(`${daemon.url}${API_ROUTES.tasks(ws1.id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Retry-safe task',
        status: 'inbox',
        clientRequestId: key,
      }),
    });
    expect(res3.status).toBe(200);
    const body3 = (await res3.json()) as { task: { id: string } };
    expect(body3.task.id).toBe(body1.task.id);
    expect(daemon.store.listTasks(ws1.id)).toHaveLength(1);

    // 4. Same key in a different workspace is isolated by workspaceId
    const resOtherWs = await fetch(`${daemon.url}${API_ROUTES.tasks(ws2.id)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify({ title: 'Other workspace task', clientRequestId: key }),
    });
    expect(resOtherWs.status).toBe(201);
    const bodyOtherWs = (await resOtherWs.json()) as { task: { id: string } };
    expect(bodyOtherWs.task.id).not.toBe(body1.task.id);
    expect(daemon.store.listTasks(ws2.id)).toHaveLength(1);

    // 5. If original task was deleted, reusing key creates a fresh task cleanly
    daemon.store.deleteTask(ws1.id, body1.task.id);
    const resAfterDelete = await fetch(`${daemon.url}${API_ROUTES.tasks(ws1.id)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify({ title: 'Recreated after delete', clientRequestId: key }),
    });
    expect(resAfterDelete.status).toBe(201);
    const bodyAfterDelete = (await resAfterDelete.json()) as { task: { id: string } };
    expect(bodyAfterDelete.task.id).not.toBe(body1.task.id);

    // 6. Malformed header or mismatched header/body returns 400 VALIDATION_ERROR
    const resInvalidHeader = await fetch(`${daemon.url}${API_ROUTES.tasks(ws1.id)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'bad key with spaces',
      },
      body: JSON.stringify({ title: 'Invalid header test' }),
    });
    expect(resInvalidHeader.status).toBe(400);

    const resMismatch = await fetch(`${daemon.url}${API_ROUTES.tasks(ws1.id)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'key-a',
      },
      body: JSON.stringify({ title: 'Mismatch test', clientRequestId: 'key-b' }),
    });
    expect(resMismatch.status).toBe(400);
  });
});
