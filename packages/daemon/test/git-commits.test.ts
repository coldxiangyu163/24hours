import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  type ApiErrorResponse,
  type WorkspaceGitCommitDetailResponse,
  type WorkspaceGitCommitsResponse,
} from '@24hours/shared';
import {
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

function initGitRepo(branch = 'main'): string {
  const repoDir = makeTempDir('24h-commits-repo-');
  git(repoDir, ['init', '-b', branch]);
  git(repoDir, ['config', 'user.email', 'dev@24hours.local']);
  git(repoDir, ['config', 'user.name', '24hours Dev']);
  return repoDir;
}

async function createIsolatedDaemon() {
  const dataDir = makeTempDir('24h-commits-data-');
  const daemon = await startDaemonServer({
    port: 0,
    dataDir,
    dbPath: ':memory:',
    enablePatrolScheduler: false,
    enableAutoStartPanes: false,
  });
  handles.push(daemon);
  return daemon;
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Read-only workspace Git commits & single-commit diff endpoints', () => {
  it('paginates commits, preserves side-branch history, supports head vs default scope, and returns accurate stats', async () => {
    const repoDir = initGitRepo('main');

    // 1. Root commit with text + binary file + multi-line body
    writeFileSync(join(repoDir, 'README.md'), '# Commits Demo\nLine 2\n', 'utf8');
    writeFileSync(join(repoDir, 'logo.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00]));
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'Root commit', '-m', 'Body paragraph 1\n\nBody paragraph 2']);
    const rootSha = git(repoDir, ['rev-parse', 'HEAD']);

    // 2. Side branch commit with rename + Chinese UTF-8 file
    git(repoDir, ['checkout', '-b', 'feature/side']);
    mkdirSync(join(repoDir, '文档'), { recursive: true });
    writeFileSync(join(repoDir, '文档', '说明.md'), '第一行\n第二行\n', 'utf8');
    git(repoDir, ['mv', 'README.md', 'DOCS.md']);
    writeFileSync(join(repoDir, 'DOCS.md'), '# Commits Demo\nLine 2\nLine 3 from side\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'Add Chinese doc and rename README']);
    const sideSha = git(repoDir, ['rev-parse', 'HEAD']);

    // 3. Main branch commit
    git(repoDir, ['checkout', 'main']);
    writeFileSync(join(repoDir, 'main-only.txt'), 'main line 1\nmain line 2\n', 'utf8');
    git(repoDir, ['add', 'main-only.txt']);
    git(repoDir, ['commit', '-m', 'Main branch update']);
    const mainOnlySha = git(repoDir, ['rev-parse', 'HEAD']);

    // 4. 2-parent merge commit on main
    git(repoDir, ['merge', '--no-ff', 'feature/side', '-m', 'Merge feature/side into main']);
    const mergeSha = git(repoDir, ['rev-parse', 'HEAD']);

    // 5. Empty commit on main
    git(repoDir, ['commit', '--allow-empty', '-m', 'Empty milestone commit']);
    const emptySha = git(repoDir, ['rev-parse', 'HEAD']);

    // 6. Create an isolated worktree on a new branch for pane scope testing
    const wtDir = join(makeTempDir('24h-commits-wt-'), 'lane');
    git(repoDir, ['worktree', 'add', '-b', 'lane/dev', wtDir, 'main']);
    writeFileSync(join(wtDir, 'lane.txt'), 'lane edit\n', 'utf8');
    git(wtDir, ['add', 'lane.txt']);
    git(wtDir, ['commit', '-m', 'Lane-only commit']);
    const laneHeadSha = git(wtDir, ['rev-parse', 'HEAD']);

    const daemon = await createIsolatedDaemon();
    const ws = daemon.store.createWorkspace({
      name: 'Commits Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      panes: [
        {
          name: 'Dev',
          role: 'dev',
          adapterId: 'shell',
          cwd: wtDir,
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    const devPane = ws.panes[0]!;

    // Page 1 on main (limit=2, skip=0): emptySha + mergeSha (and side branch NOT hidden)
    const p1Res = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?limit=2&skip=0`,
    );
    expect(p1Res.status).toBe(200);
    const p1 = (await p1Res.json()) as WorkspaceGitCommitsResponse;
    expect(p1.workspaceId).toBe(ws.id);
    expect(p1.scope).toBe('head');
    expect(p1.branch).toBe('main');
    expect(p1.headSha).toBe(emptySha);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextSkip).toBe(2);
    expect(p1.commits.map((c) => c.sha)).toEqual([emptySha, mergeSha]);
    expect(p1.commits[0]).toMatchObject({
      sha: emptySha,
      subject: 'Empty milestone commit',
      isMerge: false,
      filesChanged: 0,
      additions: 0,
      deletions: 0,
    });
    // Merge commit stats are relative to first-parent only (DOCS.md +1 + 文档/说明.md +2 = +3, 2 files; NOT main-only.txt!)
    expect(p1.commits[1]).toMatchObject({
      sha: mergeSha,
      subject: 'Merge feature/side into main',
      isMerge: true,
      parents: [mainOnlySha, sideSha],
      filesChanged: 2,
      additions: 3,
      deletions: 0,
    });

    // Page 2 (limit=2, skip=2): mainOnlySha + sideSha (side branch commit preserved!)
    const p2Res = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?limit=2&skip=2`,
    );
    expect(p2Res.status).toBe(200);
    const p2 = (await p2Res.json()) as WorkspaceGitCommitsResponse;
    expect(p2.hasMore).toBe(true);
    expect(p2.nextSkip).toBe(4);
    expect(new Set(p2.commits.map((c) => c.sha))).toEqual(new Set([mainOnlySha, sideSha]));

    // Page 3 (limit=2, skip=4): rootSha, hasMore=false
    const p3Res = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?limit=2&skip=4`,
    );
    expect(p3Res.status).toBe(200);
    const p3 = (await p3Res.json()) as WorkspaceGitCommitsResponse;
    expect(p3.hasMore).toBe(false);
    expect(p3.nextSkip).toBeUndefined();
    expect(p3.commits).toHaveLength(1);
    expect(p3.commits[0]).toMatchObject({
      sha: rootSha,
      subject: 'Root commit',
      body: 'Body paragraph 1\n\nBody paragraph 2',
      parents: [],
      isMerge: false,
      filesChanged: 2,
      additions: 2,
      deletions: 0,
    });

    // Skip past end returns empty cleanly
    const pastRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?limit=10&skip=99`,
    );
    expect(pastRes.status).toBe(200);
    const past = (await pastRes.json()) as WorkspaceGitCommitsResponse;
    expect(past.commits).toEqual([]);
    expect(past.hasMore).toBe(false);

    // Pane scope=head shows lane/dev branch with laneHeadSha; scope=default switches to main (emptySha)
    const paneHeadRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?paneId=${devPane.id}&scope=head&limit=5`,
    );
    expect(paneHeadRes.status).toBe(200);
    const paneHead = (await paneHeadRes.json()) as WorkspaceGitCommitsResponse;
    expect(paneHead.paneId).toBe(devPane.id);
    expect(paneHead.branch).toBe('lane/dev');
    expect(paneHead.headSha).toBe(laneHeadSha);
    expect(paneHead.commits[0]?.sha).toBe(laneHeadSha);

    const paneDefaultRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?paneId=${devPane.id}&scope=default&limit=5`,
    );
    expect(paneDefaultRes.status).toBe(200);
    const paneDefault = (await paneDefaultRes.json()) as WorkspaceGitCommitsResponse;
    expect(paneDefault.paneId).toBe(devPane.id);
    expect(paneDefault.scope).toBe('default');
    expect(paneDefault.branch).toBe('main');
    expect(paneDefault.headSha).toBe(emptySha);
    expect(paneDefault.commits[0]?.sha).toBe(emptySha);

    // Limit > 100 is bounded to 100 cleanly
    const hugeLimitRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?limit=999`,
    );
    expect(hugeLimitRes.status).toBe(200);

    // Root commit detail: 0 parents, text file + binary file, short 7-char uppercase SHA resolves to 40-char lowercase
    const rootDetailRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, rootSha.slice(0, 8).toUpperCase())}`,
    );
    expect(rootDetailRes.status).toBe(200);
    const rootDetail = (await rootDetailRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(rootDetail.commit.sha).toBe(rootSha);
    expect(rootDetail.commit.parents).toEqual([]);
    expect(rootDetail.commit.isMerge).toBe(false);
    expect(rootDetail.commit.body).toBe('Body paragraph 1\n\nBody paragraph 2');
    expect(rootDetail.files.map((f) => f.path).sort()).toEqual(['README.md', 'logo.bin']);
    const readmeFile = rootDetail.files.find((f) => f.path === 'README.md')!;
    expect(readmeFile.status).toBe('added');
    expect(readmeFile.additions).toBe(2);
    expect(readmeFile.isBinary).toBe(false);
    expect(readmeFile.hunks?.length).toBeGreaterThan(0);
    const binFile = rootDetail.files.find((f) => f.path === 'logo.bin')!;
    expect(binFile.isBinary).toBe(true);
    expect(binFile.hunks).toEqual([]);
    expect(binFile.additions).toBe(0);
    expect(binFile.deletions).toBe(0);

    // Merge commit detail (--first-parent): only DOCS.md (renamed from README.md) and 文档/说明.md (Chinese path), NO main-only.txt!
    const mergeDetailRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, mergeSha)}`,
    );
    expect(mergeDetailRes.status).toBe(200);
    const mergeDetail = (await mergeDetailRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(mergeDetail.commit.isMerge).toBe(true);
    expect(mergeDetail.commit.parents).toEqual([mainOnlySha, sideSha]);
    expect(mergeDetail.files.map((f) => f.path).sort()).toEqual(['DOCS.md', '文档/说明.md']);
    const renamedFile = mergeDetail.files.find((f) => f.path === 'DOCS.md')!;
    expect(renamedFile.status).toBe('renamed');
    expect(renamedFile.oldPath).toBe('README.md');
    expect(renamedFile.additions).toBe(1);
    expect(renamedFile.hunks?.[0]?.lines.some((l) => l.kind === 'add' && l.content === 'Line 3 from side')).toBe(true);
    const zhFile = mergeDetail.files.find((f) => f.path === '文档/说明.md')!;
    expect(zhFile.status).toBe('added');
    expect(zhFile.additions).toBe(2);
    expect(zhFile.hunks?.[0]?.lines.some((l) => l.kind === 'add' && l.content === '第一行')).toBe(true);

    // Single-file ?file= filtering for Chinese path and renamed file
    const zhFilterRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, mergeSha)}?file=${encodeURIComponent('文档/说明.md')}`,
    );
    expect(zhFilterRes.status).toBe(200);
    const zhFilter = (await zhFilterRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(zhFilter.files).toHaveLength(1);
    expect(zhFilter.files[0]?.path).toBe('文档/说明.md');
    expect(zhFilter.totalAdditions).toBe(2);

    const renameFilterRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, mergeSha)}?file=${encodeURIComponent('DOCS.md')}`,
    );
    expect(renameFilterRes.status).toBe(200);
    const renameFilter = (await renameFilterRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(renameFilter.files).toHaveLength(1);
    expect(renameFilter.files[0]?.status).toBe('renamed');
    expect(renameFilter.files[0]?.oldPath).toBe('README.md');
    expect(renameFilter.files[0]?.hunks?.length).toBe(1);

    // Empty commit detail returns empty files cleanly
    const emptyDetailRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, emptySha)}`,
    );
    expect(emptyDetailRes.status).toBe(200);
    const emptyDetail = (await emptyDetailRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(emptyDetail.files).toEqual([]);
    expect(emptyDetail.totalAdditions).toBe(0);
    expect(emptyDetail.totalDeletions).toBe(0);
  });

  it('handles 3-parent octopus merges with unique first-parent diff and large-diff truncation', async () => {
    const repoDir = initGitRepo('main');
    writeFileSync(join(repoDir, 'base.txt'), 'base\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'Base']);

    git(repoDir, ['checkout', '-b', 'b1']);
    writeFileSync(join(repoDir, 'from-b1.txt'), 'b1\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'Branch 1']);

    git(repoDir, ['checkout', '-b', 'b2', 'main']);
    writeFileSync(join(repoDir, 'from-b2.txt'), 'b2\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'Branch 2']);

    git(repoDir, ['checkout', 'main']);
    writeFileSync(join(repoDir, 'on-main.txt'), 'main\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'Main advance']);

    git(repoDir, ['merge', '--no-ff', 'b1', 'b2', '-m', 'Octopus merge']);
    const octoSha = git(repoDir, ['rev-parse', 'HEAD']);

    // Large commit with 2 files to test maxLines and maxBytes truncation
    const bigLines = Array.from({ length: 120 }, (_, i) => `big-line-${i + 1}-${'x'.repeat(40)}`).join('\n') + '\n';
    writeFileSync(join(repoDir, 'aaa-big.txt'), bigLines, 'utf8');
    writeFileSync(join(repoDir, 'zzz-tail.txt'), 'tail-line-1\ntail-line-2\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'Large diff commit']);
    const bigSha = git(repoDir, ['rev-parse', 'HEAD']);

    const daemon = await createIsolatedDaemon();
    const ws = daemon.store.createWorkspace({ name: 'Octo Repo', repoPath: repoDir });

    // Octopus merge: 3 parents, only net changes from b1 + b2 (NOT on-main.txt, NO duplicates!)
    const octoRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, octoSha)}`,
    );
    expect(octoRes.status).toBe(200);
    const octo = (await octoRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(octo.commit.isMerge).toBe(true);
    expect(octo.commit.parents).toHaveLength(3);
    expect(octo.files.map((f) => f.path).sort()).toEqual(['from-b1.txt', 'from-b2.txt']);

    // Truncate by maxLines -> keeps complete file list + accurate totals, truncated=true, tail file has no hunks yet
    const truncLinesRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, bigSha)}?maxLines=15`,
    );
    expect(truncLinesRes.status).toBe(200);
    const truncLines = (await truncLinesRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(truncLines.truncated).toBe(true);
    expect(truncLines.truncatedReason).toContain('15 lines');
    expect(truncLines.files.map((f) => f.path)).toEqual(['aaa-big.txt', 'zzz-tail.txt']);
    expect(truncLines.totalAdditions).toBe(122);
    expect(truncLines.files[1]?.hunks).toBeUndefined();

    // Truncate by maxBytes
    const truncBytesRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, bigSha)}?maxBytes=400`,
    );
    expect(truncBytesRes.status).toBe(200);
    const truncBytes = (await truncBytesRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(truncBytes.truncated).toBe(true);
    expect(truncBytes.truncatedReason).toContain('400 bytes');

    // On-demand single-file fetch loads zzz-tail.txt hunks cleanly
    const tailRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, bigSha)}?file=zzz-tail.txt`,
    );
    expect(tailRes.status).toBe(200);
    const tail = (await tailRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(tail.truncated).toBe(false);
    expect(tail.files).toHaveLength(1);
    expect(tail.files[0]?.hunks?.[0]?.lines.map((l) => l.content)).toEqual(['tail-line-1', 'tail-line-2']);
  });

  it('handles unborn HEAD (0 commits) gracefully without 500', async () => {
    const repoDir = initGitRepo('main');
    const daemon = await createIsolatedDaemon();
    const ws = daemon.store.createWorkspace({ name: 'Empty Repo', repoPath: repoDir, defaultBranch: 'main' });

    for (const scope of ['head', 'default'] as const) {
      const res = await fetch(
        `${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?scope=${scope}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as WorkspaceGitCommitsResponse;
      expect(body.headSha).toBe('');
      expect(body.commits).toEqual([]);
      expect(body.hasMore).toBe(false);
      expect(body.branch).toBe('main');
    }

    const detailRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, 'abcdef1')}`,
    );
    expect(detailRes.status).toBe(404);
    const err = (await detailRes.json()) as ApiErrorResponse;
    expect(err.error.code).toBe('COMMIT_NOT_FOUND');
  });

  it('enforces strict SHA, scope, file, pane, workspace, and non-git-repo boundaries plus worktree fallback', async () => {
    const repoDir = initGitRepo('main');
    writeFileSync(join(repoDir, 'hello.txt'), 'hello\n', 'utf8');
    git(repoDir, ['add', 'hello.txt']);
    git(repoDir, ['commit', '-m', 'Init']);
    const headSha = git(repoDir, ['rev-parse', 'HEAD']);
    const blobSha = git(repoDir, ['rev-parse', 'HEAD:hello.txt']);
    const treeSha = git(repoDir, ['rev-parse', 'HEAD^{tree}']);

    const nonGitDir = makeTempDir('24h-non-git-');
    const removedWorktreeDir = join(makeTempDir('24h-removed-wt-'), 'gone');

    const daemon = await createIsolatedDaemon();
    const ws = daemon.store.createWorkspace({
      name: 'Boundary Repo',
      repoPath: repoDir,
      defaultBranch: '--malicious-flag-branch',
      panes: [
        {
          name: 'Gone Pane',
          role: 'dev',
          adapterId: 'shell',
          cwd: removedWorktreeDir,
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    const nonGitWs = daemon.store.createWorkspace({ name: 'Plain Dir', repoPath: nonGitDir });

    // Unknown workspace -> 404 WORKSPACE_NOT_FOUND
    const noWs = await fetch(`${daemon.url}${API_ROUTES.workspaceGitCommits('ws_missing')}`);
    expect(noWs.status).toBe(404);
    expect(((await noWs.json()) as ApiErrorResponse).error.code).toBe('WORKSPACE_NOT_FOUND');

    // Unknown paneId -> 404 PANE_NOT_FOUND on both list and detail
    for (const url of [
      `${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?paneId=pane_nope`,
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, headSha)}?paneId=pane_nope`,
    ]) {
      const res = await fetch(url);
      expect(res.status).toBe(404);
      expect(((await res.json()) as ApiErrorResponse).error.code).toBe('PANE_NOT_FOUND');
    }

    // Non-git directory -> 400 NOT_A_GIT_REPO
    for (const url of [
      `${daemon.url}${API_ROUTES.workspaceGitCommits(nonGitWs.id)}`,
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(nonGitWs.id, headSha)}`,
    ]) {
      const res = await fetch(url);
      expect(res.status).toBe(400);
      expect(((await res.json()) as ApiErrorResponse).error.code).toBe('NOT_A_GIT_REPO');
    }

    // Removed worktree cwd safely falls back to workspace.repoPath
    const fallbackRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?paneId=${ws.panes[0]!.id}`,
    );
    expect(fallbackRes.status).toBe(200);
    const fallback = (await fallbackRes.json()) as WorkspaceGitCommitsResponse;
    expect(realpathSync(fallback.cwd)).toBe(realpathSync(repoDir));
    expect(fallback.commits[0]?.sha).toBe(headSha);

    // Malicious defaultBranch starting with '-' safely falls back instead of option injection
    const safeDefaultRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?scope=default`,
    );
    expect(safeDefaultRes.status).toBe(200);
    const safeDefault = (await safeDefaultRes.json()) as WorkspaceGitCommitsResponse;
    expect(safeDefault.commits[0]?.sha).toBe(headSha);

    // Invalid scope -> 400 INVALID_SCOPE
    const badScope = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?scope=all`,
    );
    expect(badScope.status).toBe(400);
    expect(((await badScope.json()) as ApiErrorResponse).error.code).toBe('INVALID_SCOPE');

    // Invalid limit / skip (including > 2^31-1 overflow) -> 400 VALIDATION_ERROR
    for (const qs of ['limit=0', 'limit=-5', 'limit=abc', 'skip=-1', 'skip=1.5', 'skip=2147483648']) {
      const res = await fetch(`${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?${qs}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as ApiErrorResponse).error.code).toBe('VALIDATION_ERROR');
    }

    // Invalid SHAs -> 400 INVALID_COMMIT_SHA
    const invalidShas = [
      '-p',
      '--help',
      '123456',
      '0'.repeat(65),
      'zzzzzzz',
      '1234567..890abcd',
      '..abcdef',
      '1234567~1',
      '1234567^',
      '1234567@{0}',
      'abc/def0',
      ' 1234567',
    ];
    for (const badSha of invalidShas) {
      const res = await fetch(
        `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, badSha)}`,
      );
      expect(res.status, `Expected 400 for SHA "${badSha}"`).toBe(400);
      expect(((await res.json()) as ApiErrorResponse).error.code).toBe('INVALID_COMMIT_SHA');
    }

    // Direct call with literal ".." also fails closed with 400 INVALID_COMMIT_SHA
    await expect(daemon.gitManager.getWorkspaceCommitDetail(ws, '..')).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_COMMIT_SHA',
    });

    // Blob SHA, Tree SHA, and non-existent SHA -> 404 COMMIT_NOT_FOUND
    for (const nonCommitSha of [blobSha, treeSha, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef']) {
      const res = await fetch(
        `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, nonCommitSha)}`,
      );
      expect(res.status).toBe(404);
      expect(((await res.json()) as ApiErrorResponse).error.code).toBe('COMMIT_NOT_FOUND');
    }

    // Path traversal in ?file= -> 400 INVALID_FILE_PATH
    for (const badFile of ['../secret', '/etc/passwd', 'a/../b']) {
      const res = await fetch(
        `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, headSha)}?file=${encodeURIComponent(badFile)}`,
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as ApiErrorResponse).error.code).toBe('INVALID_FILE_PATH');
    }

    // Ambiguous prefix -> 400 INVALID_COMMIT_SHA
    const originalRunner = daemon.gitManager;
    originalRunner.setGitRunner(async (_cwd, args) => {
      if (args.includes('--is-inside-work-tree')) {
        return { exitCode: 0, stdout: 'true\n', stderr: '' };
      }
      if (args.includes('rev-parse') && args.includes('deadbee^{commit}')) {
        return { exitCode: 128, stdout: '', stderr: 'error: short object ID deadbee is ambiguous\n' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected' };
    });
    try {
      const ambigRes = await fetch(
        `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, 'deadbee')}`,
      );
      expect(ambigRes.status).toBe(400);
      expect(((await ambigRes.json()) as ApiErrorResponse).error.code).toBe('INVALID_COMMIT_SHA');
    } finally {
      originalRunner.setGitRunner();
    }
  });

  it('never triggers lazy fetch on blob:none partial clones and degrades stats/diff cleanly', async () => {
    const originDir = initGitRepo('main');
    git(originDir, ['config', 'uploadpack.allowfilter', 'true']);

    writeFileSync(join(originDir, 'history.txt'), 'v1 line 1\nv1 line 2\n', 'utf8');
    writeFileSync(join(originDir, 'ephemeral.txt'), 'only in v1 and v2\n', 'utf8');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Initial commit']);
    const c1Sha = git(originDir, ['rev-parse', 'HEAD']);
    const c1HistoryBlob = git(originDir, ['rev-parse', `${c1Sha}:history.txt`]);

    writeFileSync(join(originDir, 'history.txt'), 'v2 line 1\nv2 line 2\nv2 line 3\n', 'utf8');
    writeFileSync(join(originDir, 'ephemeral.txt'), 'updated in v2\n', 'utf8');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Modify history and ephemeral']);
    const c2Sha = git(originDir, ['rev-parse', 'HEAD']);
    const c2EphemeralBlob = git(originDir, ['rev-parse', `${c2Sha}:ephemeral.txt`]);

    git(originDir, ['rm', 'ephemeral.txt']);
    writeFileSync(join(originDir, 'history.txt'), 'v3 final\n', 'utf8');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Finalize history and remove ephemeral']);
    const c3Sha = git(originDir, ['rev-parse', 'HEAD']);

    const cloneParent = makeTempDir('24h-partial-clone-');
    const cloneDir = join(cloneParent, 'repo');
    git(cloneParent, ['clone', '--filter=blob:none', pathToFileURL(originDir).href, cloneDir]);

    const packDir = join(cloneDir, '.git', 'objects', 'pack');
    const listPacks = () => readdirSync(packDir).sort();
    const isBlobLocal = (oid: string): boolean => {
      try {
        execFileSync('git', ['cat-file', '-e', oid], {
          cwd: cloneDir,
          env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
          stdio: 'ignore',
        });
        return true;
      } catch {
        return false;
      }
    };

    const packsBefore = listPacks();
    expect(isBlobLocal(c1HistoryBlob)).toBe(false);
    expect(isBlobLocal(c2EphemeralBlob)).toBe(false);

    const daemon = await createIsolatedDaemon();
    const ws = daemon.store.createWorkspace({
      name: 'Partial Clone Repo',
      repoPath: cloneDir,
      defaultBranch: 'main',
    });

    // 1. GET /git/commits degrades cleanly to metadata-only without fetching missing blobs
    const listRes = await fetch(`${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?limit=10`);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as WorkspaceGitCommitsResponse;
    expect(list.statsUnavailable).toBe(true);
    expect(list.commits.map((c) => c.sha)).toEqual([c3Sha, c2Sha, c1Sha]);
    for (const c of list.commits) {
      expect(c.additions).toBeUndefined();
      expect(c.deletions).toBeUndefined();
      expect(c.filesChanged).toBeUndefined();
    }
    expect(listPacks()).toEqual(packsBefore);
    expect(isBlobLocal(c1HistoryBlob)).toBe(false);
    expect(isBlobLocal(c2EphemeralBlob)).toBe(false);

    // 2. GET /git/commits/:sha preserves commit metadata & tree-readable file list with diffUnavailable
    const detailRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, c2Sha)}`,
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(detail.commit.sha).toBe(c2Sha);
    expect(detail.commit.parents).toEqual([c1Sha]);
    expect(detail.diffUnavailable).toBe(true);
    expect(detail.diffUnavailableReason).toBe('missing_objects');
    expect(detail.files.map((f) => f.path).sort()).toEqual(['ephemeral.txt', 'history.txt']);
    expect(listPacks()).toEqual(packsBefore);
    expect(isBlobLocal(c1HistoryBlob)).toBe(false);
    expect(isBlobLocal(c2EphemeralBlob)).toBe(false);

    // 3. Single-file fetch on missing-blob commit also avoids lazy fetch
    const fileRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, c2Sha)}?file=ephemeral.txt`,
    );
    expect(fileRes.status).toBe(200);
    const fileDetail = (await fileRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(fileDetail.diffUnavailable).toBe(true);
    expect(fileDetail.diffUnavailableReason).toBe('missing_objects');
    expect(listPacks()).toEqual(packsBefore);
    expect(isBlobLocal(c2EphemeralBlob)).toBe(false);
  });

  it('fetches single-file diffs from repo root for subdirectory panes with literal pathspecs and POSIX special names', async () => {
    const repoDir = initGitRepo('main');
    mkdirSync(join(repoDir, 'pkg', 'inner'), { recursive: true });
    writeFileSync(join(repoDir, 'root.txt'), 'root line 1\n', 'utf8');
    writeFileSync(join(repoDir, 'pkg', 'inner', 'source.ts'), 'export const v = 1;\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'Base structure']);

    const bigLines = Array.from({ length: 120 }, (_, i) => `filler-${i + 1}`).join('\n') + '\n';
    writeFileSync(join(repoDir, '000-big.txt'), bigLines, 'utf8');
    writeFileSync(join(repoDir, 'root.txt'), 'root line 1\nroot line 2\n', 'utf8');
    writeFileSync(join(repoDir, 'pkg', 'inner', 'source.ts'), 'export const v = 2;\n', 'utf8');
    writeFileSync(join(repoDir, '[id].ts'), 'export const bracket = true;\n', 'utf8');
    writeFileSync(join(repoDir, ' leading.txt'), 'leading space file\n', 'utf8');
    const includeColonFile = process.platform !== 'win32';
    if (includeColonFile) {
      writeFileSync(join(repoDir, 'a:agenda.md'), '# Colon agenda\n', 'utf8');
    }
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'Touch subdir, root, and special filenames']);
    const targetSha = git(repoDir, ['rev-parse', 'HEAD']);

    const pkgSubdir = join(repoDir, 'pkg');
    const daemon = await createIsolatedDaemon();
    const ws = daemon.store.createWorkspace({
      name: 'Subdir Pane Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
      panes: [
        {
          name: 'Pkg Dev',
          role: 'dev',
          adapterId: 'shell',
          cwd: pkgSubdir,
          permissionScope: 'workspace-write',
          autoRestart: false,
          persistent: true,
          order: 0,
        },
      ],
    });
    const pkgPane = ws.panes[0]!;

    // Truncated full detail still reports pane cwd as pkgSubdir
    const truncRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, targetSha)}?paneId=${pkgPane.id}&maxLines=10`,
    );
    expect(truncRes.status).toBe(200);
    const trunc = (await truncRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(realpathSync(trunc.cwd)).toBe(realpathSync(pkgSubdir));
    expect(trunc.truncated).toBe(true);

    // Every single-file fetch from the subdirectory pane resolves from repo root literally with non-empty hunks
    const checks: Array<{ file: string; expectedLine: string }> = [
      { file: 'pkg/inner/source.ts', expectedLine: 'export const v = 2;' },
      { file: 'root.txt', expectedLine: 'root line 2' },
      { file: '[id].ts', expectedLine: 'export const bracket = true;' },
      { file: ' leading.txt', expectedLine: 'leading space file' },
    ];
    if (includeColonFile) {
      checks.push({ file: 'a:agenda.md', expectedLine: '# Colon agenda' });
    }

    for (const check of checks) {
      const res = await fetch(
        `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, targetSha)}?paneId=${pkgPane.id}&file=${encodeURIComponent(check.file)}`,
      );
      expect(res.status, `Expected 200 for file "${check.file}"`).toBe(200);
      const body = (await res.json()) as WorkspaceGitCommitDetailResponse;
      expect(realpathSync(body.cwd)).toBe(realpathSync(pkgSubdir));
      expect(body.files).toHaveLength(1);
      expect(body.files[0]?.path).toBe(check.file);
      expect(body.files[0]?.hunks?.length).toBeGreaterThan(0);
      const allLines = body.files[0]!.hunks!.flatMap((h) => h.lines.map((l) => l.content));
      expect(allLines).toContain(check.expectedLine);
    }
  });

  it('preserves real parents and reports shallow_boundary on depth=1 and depth=2 shallow clones', async () => {
    const originDir = initGitRepo('main');
    writeFileSync(join(originDir, 'unchanged.txt'), 'line 1\nline 2\nline 3\nline 4\nline 5\n', 'utf8');
    writeFileSync(join(originDir, 'notes.txt'), 'note v1\n', 'utf8');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Commit 1 base']);
    const c1Sha = git(originDir, ['rev-parse', 'HEAD']);

    writeFileSync(join(originDir, 'notes.txt'), 'note v1\nnote v2\n', 'utf8');
    git(originDir, ['add', 'notes.txt']);
    git(originDir, ['commit', '-m', 'Commit 2 note update']);
    const c2Sha = git(originDir, ['rev-parse', 'HEAD']);

    writeFileSync(join(originDir, 'notes.txt'), 'note v1\nnote v2\nnote v3\n', 'utf8');
    git(originDir, ['add', 'notes.txt']);
    git(originDir, ['commit', '-m', 'Commit 3 latest']);
    const c3Sha = git(originDir, ['rev-parse', 'HEAD']);

    // depth=1 shallow clone
    const shallow1Parent = makeTempDir('24h-shallow1-');
    const shallow1Dir = join(shallow1Parent, 'repo');
    git(shallow1Parent, ['clone', '--depth=1', pathToFileURL(originDir).href, shallow1Dir]);

    // depth=2 shallow clone (c3 has local parent c2, while c2 is shallow boundary whose parent c1 is absent)
    const shallow2Parent = makeTempDir('24h-shallow2-');
    const shallow2Dir = join(shallow2Parent, 'repo');
    git(shallow2Parent, ['clone', '--depth=2', pathToFileURL(originDir).href, shallow2Dir]);

    const daemon = await createIsolatedDaemon();
    const ws1 = daemon.store.createWorkspace({
      name: 'Shallow Depth 1',
      repoPath: shallow1Dir,
      defaultBranch: 'main',
    });
    const ws2 = daemon.store.createWorkspace({
      name: 'Shallow Depth 2',
      repoPath: shallow2Dir,
      defaultBranch: 'main',
    });

    // depth=1 list preserves real parent [c2Sha] and omits fake full-tree addition stats
    const s1ListRes = await fetch(`${daemon.url}${API_ROUTES.workspaceGitCommits(ws1.id)}`);
    expect(s1ListRes.status).toBe(200);
    const s1List = (await s1ListRes.json()) as WorkspaceGitCommitsResponse;
    expect(s1List.commits).toHaveLength(1);
    expect(s1List.commits[0]?.sha).toBe(c3Sha);
    expect(s1List.commits[0]?.parents).toEqual([c2Sha]);
    expect(s1List.commits[0]?.isMerge).toBe(false);
    expect(s1List.commits[0]?.filesChanged).toBeUndefined();
    expect(s1List.commits[0]?.additions).toBeUndefined();
    expect(s1List.commits[0]?.deletions).toBeUndefined();

    // depth=1 detail NEVER diffs against empty tree; reports shallow_boundary with real parent
    const s1DetailRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws1.id, c3Sha)}`,
    );
    expect(s1DetailRes.status).toBe(200);
    const s1Detail = (await s1DetailRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(s1Detail.commit.sha).toBe(c3Sha);
    expect(s1Detail.commit.parents).toEqual([c2Sha]);
    expect(s1Detail.files).toEqual([]);
    expect(s1Detail.totalAdditions).toBe(0);
    expect(s1Detail.totalDeletions).toBe(0);
    expect(s1Detail.diffUnavailable).toBe(true);
    expect(s1Detail.diffUnavailableReason).toBe('shallow_boundary');

    // depth=2: HEAD c3 has accurate stats & diff, boundary c2 preserves [c1Sha] & reports shallow_boundary
    const s2ListRes = await fetch(`${daemon.url}${API_ROUTES.workspaceGitCommits(ws2.id)}`);
    expect(s2ListRes.status).toBe(200);
    const s2List = (await s2ListRes.json()) as WorkspaceGitCommitsResponse;
    expect(s2List.commits.map((c) => c.sha)).toEqual([c3Sha, c2Sha]);
    expect(s2List.commits[0]).toMatchObject({
      sha: c3Sha,
      parents: [c2Sha],
      filesChanged: 1,
      additions: 1,
      deletions: 0,
    });
    expect(s2List.commits[1]?.parents).toEqual([c1Sha]);
    expect(s2List.commits[1]?.additions).toBeUndefined();

    const s2BoundaryRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws2.id, c2Sha)}`,
    );
    expect(s2BoundaryRes.status).toBe(200);
    const s2Boundary = (await s2BoundaryRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(s2Boundary.commit.parents).toEqual([c1Sha]);
    expect(s2Boundary.diffUnavailable).toBe(true);
    expect(s2Boundary.diffUnavailableReason).toBe('shallow_boundary');
    expect(s2Boundary.files).toEqual([]);
  });

  it('supports SHA-256 repositories with 64-character commit OIDs', async () => {
    const repoDir = makeTempDir('24h-sha256-repo-');
    git(repoDir, ['init', '--object-format=sha256', '-b', 'main']);
    git(repoDir, ['config', 'user.email', 'dev@24hours.local']);
    git(repoDir, ['config', 'user.name', '24hours Dev']);

    writeFileSync(join(repoDir, 'sha256.txt'), 'hello sha256\n', 'utf8');
    git(repoDir, ['add', 'sha256.txt']);
    git(repoDir, ['commit', '-m', 'Initial SHA-256 commit']);
    const sha256Head = git(repoDir, ['rev-parse', 'HEAD']);
    expect(sha256Head).toMatch(/^[0-9a-f]{64}$/);

    const daemon = await createIsolatedDaemon();
    const ws = daemon.store.createWorkspace({
      name: 'SHA256 Repo',
      repoPath: repoDir,
      defaultBranch: 'main',
    });

    const listRes = await fetch(`${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}`);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as WorkspaceGitCommitsResponse;
    expect(list.headSha).toBe(sha256Head);
    expect(list.commits[0]?.sha).toBe(sha256Head);
    expect(list.commits[0]?.filesChanged).toBe(1);
    expect(list.commits[0]?.additions).toBe(1);

    const detailRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, sha256Head)}`,
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(detail.commit.sha).toBe(sha256Head);
    expect(detail.files).toHaveLength(1);
    expect(detail.files[0]?.path).toBe('sha256.txt');
    expect(detail.files[0]?.hunks?.[0]?.lines.map((l) => l.content)).toContain('hello sha256');
  });

  it('returns 200 missing_objects without lazy fetch on tree:0 partial clone historical commits', async () => {
    const originDir = initGitRepo('main');
    git(originDir, ['config', 'uploadpack.allowfilter', 'true']);

    writeFileSync(join(originDir, 'a.txt'), 'v1\n', 'utf8');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Initial commit']);
    const c1Sha = git(originDir, ['rev-parse', 'HEAD']);

    writeFileSync(join(originDir, 'a.txt'), 'v2\n', 'utf8');
    writeFileSync(join(originDir, 'b.txt'), 'added in c2\n', 'utf8');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', '历史提交：修改并新增文件', '-m', '历史正文说明']);
    const c2Sha = git(originDir, ['rev-parse', 'HEAD']);

    writeFileSync(join(originDir, 'a.txt'), 'v3\n', 'utf8');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Latest HEAD commit']);
    const c3Sha = git(originDir, ['rev-parse', 'HEAD']);

    const cloneParent = makeTempDir('24h-tree0-clone-');
    const cloneDir = join(cloneParent, 'repo');
    git(cloneParent, ['clone', '--filter=tree:0', pathToFileURL(originDir).href, cloneDir]);

    const snapshotObjectStore = (dir: string) => {
      const objRoot = join(dir, '.git', 'objects');
      const packDir = join(objRoot, 'pack');
      const packs = existsSync(packDir) ? readdirSync(packDir).sort() : [];
      const loose: string[] = [];
      for (const entry of readdirSync(objRoot)) {
        if (/^[0-9a-f]{2}$/.test(entry)) {
          for (const sub of readdirSync(join(objRoot, entry))) {
            loose.push(`${entry}/${sub}`);
          }
        }
      }
      loose.sort();
      return { packs, loose };
    };

    const beforeStore = snapshotObjectStore(cloneDir);

    const daemon = await createIsolatedDaemon();
    const ws = daemon.store.createWorkspace({
      name: 'Tree0 Partial Repo',
      repoPath: cloneDir,
      defaultBranch: 'main',
    });

    // List degrades cleanly without fetching missing trees
    const listRes = await fetch(`${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?limit=10`);
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as WorkspaceGitCommitsResponse;
    expect(list.statsUnavailable).toBe(true);
    expect(list.commits.map((c) => c.sha)).toEqual([c3Sha, c2Sha, c1Sha]);
    expect(list.commits[1]?.subject).toBe('历史提交：修改并新增文件');
    expect(list.commits[1]?.body).toBe('历史正文说明');

    // Non-HEAD historical commit detail returns 200 + metadata + missing_objects (never 409 GIT_SHOW_FAILED)
    const histRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, c2Sha)}`,
    );
    expect(histRes.status).toBe(200);
    const hist = (await histRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(hist.commit.sha).toBe(c2Sha);
    expect(hist.commit.subject).toBe('历史提交：修改并新增文件');
    expect(hist.commit.body).toBe('历史正文说明');
    expect(hist.commit.parents).toEqual([c1Sha]);
    expect(hist.files).toEqual([]);
    expect(hist.diffUnavailable).toBe(true);
    expect(hist.diffUnavailableReason).toBe('missing_objects');

    // HEAD commit whose parent tree is missing also returns 200 missing_objects
    const headRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, c3Sha)}`,
    );
    expect(headRes.status).toBe(200);
    const headDetail = (await headRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(headDetail.commit.sha).toBe(c3Sha);
    expect(headDetail.diffUnavailable).toBe(true);
    expect(headDetail.diffUnavailableReason).toBe('missing_objects');

    // Object store remained strictly read-only
    expect(snapshotObjectStore(cloneDir)).toEqual(beforeStore);
  });

  it('handles blob:none commits with add+delete and modified rename without 409 or lazy fetch', async () => {
    const originDir = initGitRepo('main');
    git(originDir, ['config', 'uploadpack.allowfilter', 'true']);

    writeFileSync(join(originDir, 'keep.txt'), 'keep v1\n', 'utf8');
    writeFileSync(join(originDir, 'delete-me.txt'), 'removed line 1\nremoved line 2\n', 'utf8');
    writeFileSync(join(originDir, 'rename-src.txt'), 'line 1\nline 2\nline 3\nline 4\n', 'utf8');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Base files']);
    const c1Sha = git(originDir, ['rev-parse', 'HEAD']);
    const deletedBlob = git(originDir, ['rev-parse', `${c1Sha}:delete-me.txt`]);

    // Commit 2: simultaneous delete + add + modified rename (triggers git show -s rename probe bug)
    git(originDir, ['rm', 'delete-me.txt']);
    writeFileSync(join(originDir, 'brand-new.txt'), 'checked out at HEAD\n', 'utf8');
    git(originDir, ['mv', 'rename-src.txt', 'rename-dst.txt']);
    writeFileSync(
      join(originDir, 'rename-dst.txt'),
      'line 1\nline 2\nline 3\nline 4\nmodified rename line 5\n',
      'utf8',
    );
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Add, delete, and modified rename']);
    const c2Sha = git(originDir, ['rev-parse', 'HEAD']);
    const c2RenamedBlob = git(originDir, ['rev-parse', `${c2Sha}:rename-dst.txt`]);

    // Commit 3 modifies keep.txt and rename-dst.txt (so c2RenamedBlob is historical, while brand-new.txt stays in HEAD)
    writeFileSync(join(originDir, 'keep.txt'), 'keep v2\n', 'utf8');
    writeFileSync(join(originDir, 'rename-dst.txt'), 'final rename content\n', 'utf8');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Advance HEAD']);

    const cloneParent = makeTempDir('24h-blobnone-adddel-');
    const cloneDir = join(cloneParent, 'repo');
    git(cloneParent, ['clone', '--filter=blob:none', pathToFileURL(originDir).href, cloneDir]);

    const packDir = join(cloneDir, '.git', 'objects', 'pack');
    const listPacks = () => readdirSync(packDir).sort();
    const isLocal = (oid: string): boolean => {
      try {
        execFileSync('git', ['cat-file', '-e', oid], {
          cwd: cloneDir,
          env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
          stdio: 'ignore',
        });
        return true;
      } catch {
        return false;
      }
    };

    const packsBefore = listPacks();
    expect(isLocal(deletedBlob)).toBe(false);
    expect(isLocal(c2RenamedBlob)).toBe(false);

    const daemon = await createIsolatedDaemon();
    const ws = daemon.store.createWorkspace({
      name: 'BlobNone AddDel Rename Repo',
      repoPath: cloneDir,
      defaultBranch: 'main',
    });

    // Whole commit detail: 200 + complete tree-level file list + missing_objects, zero lazy fetch
    const detailRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, c2Sha)}`,
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(detail.commit.sha).toBe(c2Sha);
    expect(detail.commit.parents).toEqual([c1Sha]);
    expect(detail.diffUnavailable).toBe(true);
    expect(detail.diffUnavailableReason).toBe('missing_objects');
    expect(detail.files.map((f) => f.path).sort()).toEqual([
      'brand-new.txt',
      'delete-me.txt',
      'rename-dst.txt',
      'rename-src.txt',
    ]);
    expect(listPacks()).toEqual(packsBefore);
    expect(isLocal(deletedBlob)).toBe(false);
    expect(isLocal(c2RenamedBlob)).toBe(false);

    // Single-file fetch for missing blob returns 200 + missing_objects
    const delFileRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, c2Sha)}?file=delete-me.txt`,
    );
    expect(delFileRes.status).toBe(200);
    const delFile = (await delFileRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(delFile.diffUnavailable).toBe(true);
    expect(delFile.diffUnavailableReason).toBe('missing_objects');
    expect(listPacks()).toEqual(packsBefore);

    // Single-file fetch for locally checked-out blob uses --no-renames so unrelated missing blobs do not block its hunks
    const localFileRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, c2Sha)}?file=brand-new.txt`,
    );
    expect(localFileRes.status).toBe(200);
    const localFile = (await localFileRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(localFile.files).toHaveLength(1);
    expect(localFile.files[0]?.path).toBe('brand-new.txt');
    expect(localFile.files[0]?.hunks?.[0]?.lines.map((l) => l.content)).toContain(
      'checked out at HEAD',
    );
    expect(listPacks()).toEqual(packsBefore);
    expect(isLocal(deletedBlob)).toBe(false);
    expect(isLocal(c2RenamedBlob)).toBe(false);
  });

  it('forces English diagnostics under LANGUAGE=zh_CN while preserving UTF-8 Chinese metadata and paths', async () => {
    const prevEnv = {
      LANGUAGE: process.env.LANGUAGE,
      LC_ALL: process.env.LC_ALL,
      LC_MESSAGES: process.env.LC_MESSAGES,
      LANG: process.env.LANG,
    };

    try {
      process.env.LANGUAGE = 'zh_CN';
      delete process.env.LC_ALL;
      process.env.LC_MESSAGES = 'zh_CN.UTF-8';
      process.env.LANG = 'zh_CN.UTF-8';

      const originDir = initGitRepo('main');
      git(originDir, ['config', 'uploadpack.allowfilter', 'true']);
      git(originDir, ['config', 'user.name', '测试工程师']);

      mkdirSync(join(originDir, '文档'), { recursive: true });
      writeFileSync(join(originDir, '旧文件.txt'), '旧内容第一行\n', 'utf8');
      writeFileSync(join(originDir, '文档', '中文说明.md'), '初始说明\n', 'utf8');
      git(originDir, ['add', '.']);
      git(originDir, ['commit', '-m', '初始提交：中文路径']);

      git(originDir, ['rm', '旧文件.txt']);
      writeFileSync(join(originDir, '文档', '中文说明.md'), '更新后的中文说明\n', 'utf8');
      git(originDir, ['add', '.']);
      git(originDir, ['commit', '-m', '增删与中文文档更新', '-m', '正文第一行\n正文第二行']);
      const c2Sha = git(originDir, ['rev-parse', 'HEAD']);

      writeFileSync(join(originDir, '文档', '中文说明.md'), '最终版本说明\n', 'utf8');
      git(originDir, ['add', '.']);
      git(originDir, ['commit', '-m', '最终提交']);

      const cloneParent = makeTempDir('24h-zh-locale-');
      const cloneDir = join(cloneParent, 'repo');
      git(cloneParent, ['clone', '--filter=blob:none', pathToFileURL(originDir).href, cloneDir]);

      const packDir = join(cloneDir, '.git', 'objects', 'pack');
      const packsBefore = readdirSync(packDir).sort();

      const daemon = await createIsolatedDaemon();
      const ws = daemon.store.createWorkspace({
        name: 'ZH Locale Partial Clone',
        repoPath: cloneDir,
        defaultBranch: 'main',
      });

      // Commit list degrades to 200 + statsUnavailable (not 409) with intact UTF-8 Chinese
      const listRes = await fetch(`${daemon.url}${API_ROUTES.workspaceGitCommits(ws.id)}?limit=10`);
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as WorkspaceGitCommitsResponse;
      expect(list.statsUnavailable).toBe(true);
      const c2Row = list.commits.find((c) => c.sha === c2Sha);
      expect(c2Row?.subject).toBe('增删与中文文档更新');
      expect(c2Row?.body).toBe('正文第一行\n正文第二行');
      expect(c2Row?.authorName).toBe('测试工程师');

      // Commit detail degrades to 200 + missing_objects with intact Chinese file paths
      const detailRes = await fetch(
        `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, c2Sha)}`,
      );
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as WorkspaceGitCommitDetailResponse;
      expect(detail.diffUnavailable).toBe(true);
      expect(detail.diffUnavailableReason).toBe('missing_objects');
      expect(detail.commit.subject).toBe('增删与中文文档更新');
      expect(detail.commit.body).toBe('正文第一行\n正文第二行');
      expect(detail.commit.authorName).toBe('测试工程师');
      expect(detail.files.map((f) => f.path).sort()).toEqual(['文档/中文说明.md', '旧文件.txt']);

      // Single-file query under LANGUAGE=zh_CN also degrades cleanly to 200 missing_objects
      const fileRes = await fetch(
        `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, c2Sha)}?file=${encodeURIComponent('旧文件.txt')}`,
      );
      expect(fileRes.status).toBe(200);
      const fileDetail = (await fileRes.json()) as WorkspaceGitCommitDetailResponse;
      expect(fileDetail.diffUnavailable).toBe(true);
      expect(fileDetail.diffUnavailableReason).toBe('missing_objects');

      expect(readdirSync(packDir).sort()).toEqual(packsBefore);
    } finally {
      for (const key of ['LANGUAGE', 'LC_ALL', 'LC_MESSAGES', 'LANG'] as const) {
        if (prevEnv[key] === undefined) delete process.env[key];
        else process.env[key] = prevEnv[key];
      }
    }
  });

  it('recomputes accurate first-parent stats on multi-branch shallow clones (--depth=1 --no-single-branch)', async () => {
    const originDir = initGitRepo('stable');
    for (let i = 1; i <= 5; i += 1) {
      writeFileSync(join(originDir, `base-${i}.txt`), `line A ${i}\nline B ${i}\nline C ${i}\n`, 'utf8');
    }
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Stable base with 5 files']);
    const s1Sha = git(originDir, ['rev-parse', 'HEAD']);

    writeFileSync(join(originDir, 'base-1.txt'), 'line A 1\nline B 1\nline C 1\nline D 1\n', 'utf8');
    git(originDir, ['add', 'base-1.txt']);
    git(originDir, ['commit', '-m', 'Stable tip update']);
    const stableTipSha = git(originDir, ['rev-parse', 'HEAD']);

    // main based on stableTip adds ONLY root.txt (+1)
    git(originDir, ['checkout', '-b', 'main']);
    writeFileSync(join(originDir, 'root.txt'), 'only one line\n', 'utf8');
    git(originDir, ['add', 'root.txt']);
    git(originDir, ['commit', '-m', 'Main adds root.txt']);
    const mainTipSha = git(originDir, ['rev-parse', 'HEAD']);

    // main-bin based on stableTip adds root.txt (+1) + binary asset (checks binary filesChanged semantics)
    git(originDir, ['checkout', '-b', 'main-bin', stableTipSha]);
    writeFileSync(join(originDir, 'root.txt'), 'only one line\n', 'utf8');
    writeFileSync(join(originDir, 'asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Main-bin adds text and binary']);
    const mainBinTipSha = git(originDir, ['rev-parse', 'HEAD']);

    git(originDir, ['checkout', 'main']);

    // Multi-branch shallow clone: both mainTip and stableTip are local, yet .git/shallow grafts mainTip as shallow root!
    const cloneParent = makeTempDir('24h-multi-shallow-');
    const shallowDir = join(cloneParent, 'repo');
    git(cloneParent, [
      'clone',
      '--depth=1',
      '--no-single-branch',
      pathToFileURL(originDir).href,
      shallowDir,
    ]);
    // Ensure local tracking branches exist for stable and main-bin as well
    git(shallowDir, ['branch', 'stable', 'origin/stable']);
    git(shallowDir, ['branch', 'main-bin', 'origin/main-bin']);

    // Confirm .git/shallow truly grafted mainTipSha
    const shallowFile = readFileSync(join(shallowDir, '.git', 'shallow'), 'utf8');
    expect(shallowFile).toContain(mainTipSha);

    const daemon = await createIsolatedDaemon();
    const fullWs = daemon.store.createWorkspace({
      name: 'Full Origin Reference',
      repoPath: originDir,
      defaultBranch: 'main',
    });
    const shallowMainWs = daemon.store.createWorkspace({
      name: 'Multi Shallow Main',
      repoPath: shallowDir,
      defaultBranch: 'main',
    });
    const shallowBinWs = daemon.store.createWorkspace({
      name: 'Multi Shallow Bin',
      repoPath: shallowDir,
      defaultBranch: 'main-bin',
    });
    const shallowStableWs = daemon.store.createWorkspace({
      name: 'Multi Shallow Stable',
      repoPath: shallowDir,
      defaultBranch: 'stable',
    });

    // 1. main tip in multi-branch shallow clone matches full repo & detail stats (1 file, +1, -0 — NEVER full tree!)
    const [fullListRes, shallowMainListRes, shallowMainDetailRes] = await Promise.all([
      fetch(`${daemon.url}${API_ROUTES.workspaceGitCommits(fullWs.id)}?limit=5`),
      fetch(`${daemon.url}${API_ROUTES.workspaceGitCommits(shallowMainWs.id)}?limit=5`),
      fetch(`${daemon.url}${API_ROUTES.workspaceGitCommitDetail(shallowMainWs.id, mainTipSha)}`),
    ]);
    expect(fullListRes.status).toBe(200);
    expect(shallowMainListRes.status).toBe(200);
    expect(shallowMainDetailRes.status).toBe(200);

    const fullList = (await fullListRes.json()) as WorkspaceGitCommitsResponse;
    const shallowMainList = (await shallowMainListRes.json()) as WorkspaceGitCommitsResponse;
    const shallowMainDetail = (await shallowMainDetailRes.json()) as WorkspaceGitCommitDetailResponse;

    expect(shallowMainList.commits[0]).toMatchObject({
      sha: mainTipSha,
      parents: [stableTipSha],
      isMerge: false,
      filesChanged: 1,
      additions: 1,
      deletions: 0,
    });
    expect(shallowMainList.commits[0]?.filesChanged).toBe(fullList.commits[0]?.filesChanged);
    expect(shallowMainList.commits[0]?.additions).toBe(fullList.commits[0]?.additions);
    expect(shallowMainList.commits[0]?.deletions).toBe(fullList.commits[0]?.deletions);
    expect(shallowMainDetail.files.map((f) => f.path)).toEqual(['root.txt']);
    expect(shallowMainDetail.totalAdditions).toBe(1);
    expect(shallowMainDetail.totalDeletions).toBe(0);

    // 2. main-bin preserves binary filesChanged semantics (2 files, +1, -0)
    const shallowBinRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommits(shallowBinWs.id)}?scope=default&limit=5`,
    );
    expect(shallowBinRes.status).toBe(200);
    const shallowBinList = (await shallowBinRes.json()) as WorkspaceGitCommitsResponse;
    expect(shallowBinList.commits[0]).toMatchObject({
      sha: mainBinTipSha,
      parents: [stableTipSha],
      filesChanged: 2,
      additions: 1,
      deletions: 0,
    });

    // 3. stable tip (whose real parent s1Sha is NOT present locally) omits stats and detail returns shallow_boundary
    const shallowStableListRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommits(shallowStableWs.id)}?scope=default&limit=5`,
    );
    expect(shallowStableListRes.status).toBe(200);
    const shallowStableList = (await shallowStableListRes.json()) as WorkspaceGitCommitsResponse;
    expect(shallowStableList.commits[0]?.sha).toBe(stableTipSha);
    expect(shallowStableList.commits[0]?.parents).toEqual([s1Sha]);
    expect(shallowStableList.commits[0]?.filesChanged).toBeUndefined();
    expect(shallowStableList.commits[0]?.additions).toBeUndefined();
    expect(shallowStableList.commits[0]?.deletions).toBeUndefined();

    const shallowStableDetailRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(shallowStableWs.id, stableTipSha)}`,
    );
    expect(shallowStableDetailRes.status).toBe(200);
    const shallowStableDetail =
      (await shallowStableDetailRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(shallowStableDetail.commit.parents).toEqual([s1Sha]);
    expect(shallowStableDetail.diffUnavailable).toBe(true);
    expect(shallowStableDetail.diffUnavailableReason).toBe('shallow_boundary');
    expect(shallowStableDetail.files).toEqual([]);
  });

  it('keeps single-file and truncated additions/deletions invariant across preview limits on blob:none clones', async () => {
    const originDir = initGitRepo('main');
    git(originDir, ['config', 'uploadpack.allowfilter', 'true']);

    writeFileSync(join(originDir, 'keep.txt'), 'keep v1\n', 'utf8');
    writeFileSync(join(originDir, 'zzz-delete.txt'), 'to be deleted\nline 2\n', 'utf8');
    writeFileSync(join(originDir, 'zzz-rename-src.txt'), 'a\nb\nc\nd\n', 'utf8');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Base commit']);
    const c1Sha = git(originDir, ['rev-parse', 'HEAD']);
    const deletedBlob = git(originDir, ['rev-parse', `${c1Sha}:zzz-delete.txt`]);

    // Mixed commit: 3200-line Chinese file + 3200-line ASCII file sorting first + delete + modified rename
    mkdirSync(join(originDir, '文档'), { recursive: true });
    const lines3200 =
      Array.from({ length: 3200 }, (_, i) => `变更记录行-${i + 1}`).join('\n') + '\n';
    writeFileSync(join(originDir, '文档', '变更清单.txt'), lines3200, 'utf8');
    writeFileSync(join(originDir, '000-big-local.txt'), lines3200, 'utf8');
    git(originDir, ['rm', 'zzz-delete.txt']);
    git(originDir, ['mv', 'zzz-rename-src.txt', 'zzz-rename-dst.txt']);
    writeFileSync(join(originDir, 'zzz-rename-dst.txt'), 'a\nb\nc\nd\ne\n', 'utf8');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Mixed partial-clone commit with 3200-line local files']);
    const c2Sha = git(originDir, ['rev-parse', 'HEAD']);
    const c2RenameBlob = git(originDir, ['rev-parse', `${c2Sha}:zzz-rename-dst.txt`]);

    // Advance HEAD modifying keep.txt & zzz-rename-dst.txt so c2RenameBlob is historical/missing,
    // while 文档/变更清单.txt and 000-big-local.txt stay checked out locally in HEAD
    writeFileSync(join(originDir, 'keep.txt'), 'keep v2\n', 'utf8');
    writeFileSync(join(originDir, 'zzz-rename-dst.txt'), 'final renamed version\n', 'utf8');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-m', 'Advance HEAD']);

    const cloneParent = makeTempDir('24h-blobnone-numstat-');
    const cloneDir = join(cloneParent, 'repo');
    git(cloneParent, ['clone', '--filter=blob:none', pathToFileURL(originDir).href, cloneDir]);

    const snapshotObjectStoreWithDigests = (dir: string) => {
      const objRoot = join(dir, '.git', 'objects');
      const packDir = join(objRoot, 'pack');
      const packs = existsSync(packDir)
        ? readdirSync(packDir)
            .sort()
            .map((name) => ({
              name,
              sha256: createHash('sha256').update(readFileSync(join(packDir, name))).digest('hex'),
            }))
        : [];
      const loose: Array<{ path: string; sha256: string }> = [];
      for (const entry of readdirSync(objRoot).sort()) {
        if (/^[0-9a-f]{2}$/.test(entry)) {
          for (const sub of readdirSync(join(objRoot, entry)).sort()) {
            const rel = `${entry}/${sub}`;
            loose.push({
              path: rel,
              sha256: createHash('sha256').update(readFileSync(join(objRoot, rel))).digest('hex'),
            });
          }
        }
      }
      return { packs, loose };
    };

    const isLocal = (oid: string): boolean => {
      try {
        execFileSync('git', ['cat-file', '-e', oid], {
          cwd: cloneDir,
          env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
          stdio: 'ignore',
        });
        return true;
      } catch {
        return false;
      }
    };

    const beforeStore = snapshotObjectStoreWithDigests(cloneDir);
    expect(isLocal(deletedBlob)).toBe(false);
    expect(isLocal(c2RenameBlob)).toBe(false);

    const daemon = await createIsolatedDaemon();
    const ws = daemon.store.createWorkspace({
      name: 'BlobNone Scoped Numstat Repo',
      repoPath: cloneDir,
      defaultBranch: 'main',
    });

    const targetFile = '文档/变更清单.txt';
    const cases: Array<{
      label: string;
      qs: string;
      expectTruncated: boolean;
      expectFullHunkLines: boolean;
    }> = [
      {
        label: 'maxLines=2',
        qs: `file=${encodeURIComponent(targetFile)}&maxLines=2`,
        expectTruncated: true,
        expectFullHunkLines: false,
      },
      {
        label: 'maxLines=12',
        qs: `file=${encodeURIComponent(targetFile)}&maxLines=12`,
        expectTruncated: true,
        expectFullHunkLines: false,
      },
      {
        label: 'default (3000 lines)',
        qs: `file=${encodeURIComponent(targetFile)}`,
        expectTruncated: true,
        expectFullHunkLines: false,
      },
      {
        label: 'maxBytes=10',
        qs: `file=${encodeURIComponent(targetFile)}&maxBytes=10`,
        expectTruncated: true,
        expectFullHunkLines: false,
      },
      {
        label: 'maxLines=5000',
        qs: `file=${encodeURIComponent(targetFile)}&maxLines=5000`,
        expectTruncated: false,
        expectFullHunkLines: true,
      },
    ];

    const hunkLineCounts = new Map<string, number>();
    for (const c of cases) {
      const res = await fetch(
        `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, c2Sha)}?${c.qs}`,
      );
      expect(res.status, `Expected 200 for ${c.label}`).toBe(200);
      const body = (await res.json()) as WorkspaceGitCommitDetailResponse;
      expect(body.diffUnavailable, `Unexpected diffUnavailable for ${c.label}`).toBeUndefined();
      expect(body.commit.additions).toBeUndefined();
      expect(body.commit.deletions).toBeUndefined();
      expect(body.files).toHaveLength(1);
      expect(body.files[0]?.path).toBe(targetFile);
      expect(body.files[0]?.additions, `files[0].additions at ${c.label}`).toBe(3200);
      expect(body.files[0]?.deletions, `files[0].deletions at ${c.label}`).toBe(0);
      expect(body.totalAdditions, `totalAdditions at ${c.label}`).toBe(3200);
      expect(body.totalDeletions, `totalDeletions at ${c.label}`).toBe(0);
      expect(body.truncated, `truncated at ${c.label}`).toBe(c.expectTruncated);

      const renderedAdds = (body.files[0]?.hunks ?? [])
        .flatMap((h) => h.lines)
        .filter((l) => l.kind === 'add').length;
      hunkLineCounts.set(c.label, renderedAdds);
      if (c.expectFullHunkLines) {
        expect(renderedAdds).toBe(3200);
      } else {
        expect(renderedAdds).toBeLessThan(3200);
      }
    }

    // Confirm rendered hunk line counts genuinely vary with preview limit while totals stay 3200
    expect(hunkLineCounts.get('maxLines=2')!).toBeLessThan(hunkLineCounts.get('maxLines=12')!);
    expect(hunkLineCounts.get('maxLines=12')!).toBeLessThan(
      hunkLineCounts.get('default (3000 lines)')!,
    );
    expect(hunkLineCounts.get('default (3000 lines)')!).toBeLessThan(
      hunkLineCounts.get('maxLines=5000')!,
    );

    // Whole-commit preview on partial clone must never report truncated patch counts (e.g. 6) as real totals
    const wholeTruncRes = await fetch(
      `${daemon.url}${API_ROUTES.workspaceGitCommitDetail(ws.id, c2Sha)}?maxLines=12`,
    );
    expect(wholeTruncRes.status).toBe(200);
    const wholeTrunc = (await wholeTruncRes.json()) as WorkspaceGitCommitDetailResponse;
    expect(wholeTrunc.diffUnavailable).toBe(true);
    expect(wholeTrunc.diffUnavailableReason).toBe('missing_objects');
    const localFirstFile = wholeTrunc.files.find((f) => f.path === '000-big-local.txt');
    expect(localFirstFile?.additions).toBe(wholeTrunc.truncated ? 3200 : 0);
    expect(localFirstFile?.deletions).toBe(0);

    // Strictly zero lazy fetch: pack files, loose objects, and SHA-256 digests unchanged
    expect(snapshotObjectStoreWithDigests(cloneDir)).toEqual(beforeStore);
    expect(isLocal(deletedBlob)).toBe(false);
    expect(isLocal(c2RenameBlob)).toBe(false);
  });
});
