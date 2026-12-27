import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { lstat as fsLstat, open as fsOpen, readdir as fsReaddir, realpath as fsRealpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_ROUTES,
  type ApiErrorResponse,
  type CreatePaneRequest,
  type ListPanesResponse,
  type PaneRuntimeResponse,
  type WorkspaceFileContentResponse,
  type WorkspaceFileSearchResponse,
  type WorkspaceFilesResponse,
} from '@24hours/shared';
import { DaemonHttpError } from '../src/errors.js';
import { startDaemonServer, type DaemonServerHandle } from '../src/server.js';
import {
  assertContained,
  listWorkspaceFiles,
  readWorkspaceFileContent,
  searchWorkspaceFiles,
} from '../src/workspaceFiles.js';

const AUTH_TOKEN = 'workspace-files-test-token';
const isLinux = process.platform === 'linux';
const daemons: DaemonServerHandle[] = [];
const fixtures: string[] = [];
const shellPane: CreatePaneRequest = {
  name: 'Dev',
  role: 'dev',
  adapterId: 'shell',
  permissionScope: 'workspace-write',
};

async function setup() {
  const fixture = mkdtempSync(join(tmpdir(), '24hf-'));
  fixtures.push(fixture);
  const daemon = await startDaemonServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: join(fixture, 'data'),
    dbPath: ':memory:',
    authToken: AUTH_TOKEN,
    enablePatrolScheduler: false,
    enableAutoStartPanes: false,
  });
  daemons.push(daemon);
  const repoPath = join(fixture, 'repo');
  mkdirSync(repoPath);
  const workspace = daemon.store.createWorkspace({
    name: 'Workspace files',
    repoPath,
    panes: [],
    worktreeEnabled: true,
    defaultBranch: 'main',
  });
  return { fixture, daemon, workspace, repoPath };
}

afterEach(async () => {
  try {
    for (const daemon of daemons.splice(0)) await daemon.stop();
  } finally {
    for (const fixture of fixtures.splice(0)) rmSync(fixture, { force: true, recursive: true });
  }
});

function get(daemon: DaemonServerHandle, route: string, query?: Record<string, string>, signal?: AbortSignal) {
  const url = new URL(route, daemon.url);
  url.search = new URLSearchParams(query).toString();
  return fetch(url, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` }, signal });
}

async function list(daemon: DaemonServerHandle, workspaceId: string, query?: Record<string, string>) {
  const response = await get(daemon, API_ROUTES.workspaceFiles(workspaceId), query);
  expect(response.status).toBe(200);
  return await response.json() as WorkspaceFilesResponse;
}

async function read(daemon: DaemonServerHandle, workspaceId: string, query: Record<string, string>) {
  const response = await get(daemon, API_ROUTES.workspaceFileContent(workspaceId), query);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return await response.json() as WorkspaceFileContentResponse;
}

async function expectError(request: Promise<Response>, status: number, code: string) {
  const response = await request;
  const body = await response.json() as ApiErrorResponse;
  expect(response.status).toBe(status);
  expect(body.error.code).toBe(code);
  return body;
}

async function patchCwd(daemon: DaemonServerHandle, workspaceId: string, paneId: string, cwd: string | null) {
  const response = await fetch(daemon.url + API_ROUTES.pane(workspaceId, paneId), {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${AUTH_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ cwd }),
  });
  expect(response.status).toBe(200);
  return await response.json() as PaneRuntimeResponse;
}

describe('workspace file HTTP routes', () => {
  it('reads one registered task checkout across files, search, worktree changes and commit history', async () => {
    const { daemon, workspace, repoPath, fixture } = await setup();
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
    git(repoPath, 'init', '-b', 'main');
    git(repoPath, 'config', 'user.name', '24hours Test');
    git(repoPath, 'config', 'user.email', 'test@24hours.local');
    writeFileSync(join(repoPath, 'shared.txt'), 'main\n');
    git(repoPath, 'add', 'shared.txt');
    git(repoPath, 'commit', '-m', 'main');
    const { id } = workspace;
    const checkout = (branchName: string) => {
      const task = daemon.store.createTask(id, { title: branchName, status: 'active' })!;
      const worktreePath = join(fixture, branchName);
      git(repoPath, 'worktree', 'add', '-b', branchName, worktreePath);
      writeFileSync(join(worktreePath, 'shared.txt'), 'commit in ' + branchName + '\n');
      git(worktreePath, 'commit', '-am', branchName);
      writeFileSync(join(worktreePath, 'shared.txt'), 'pending in ' + branchName + '\n');
      daemon.store.updateTask(id, task.id, { branchName, worktreePath });
      return { taskId: task.id, path: worktreePath, sha: git(worktreePath, 'rev-parse', 'HEAD') };
    };
    const first = checkout('one');
    const second = checkout('two');
    for (const [name, task] of [['one', first], ['two', second]] as const) {
      const selected = { taskId: task.taskId };
      const expected = { ...selected, rootPath: realpathSync.native(task.path) };
      expect(await list(daemon, id, selected)).toMatchObject(expected);
      expect(await read(daemon, id, { ...selected, path: 'shared.txt', rootPath: repoPath }))
        .toMatchObject({ ...expected, content: 'pending in ' + name + '\n' });
      const search = await get(daemon, API_ROUTES.workspaceFilesSearch(id), { ...selected, q: 'shared' });
      expect(await search.json()).toMatchObject({ ...expected, matches: [{ path: 'shared.txt' }] });
      const changes = await get(daemon, API_ROUTES.workspaceGitChanges(id), selected);
      const diff = await changes.json();
      expect(diff).toMatchObject({ ...selected, branch: name, headSha: task.sha, files: [{ path: 'shared.txt' }] });
      expect(JSON.stringify(diff)).toContain('pending in ' + name);
      const commits = await get(daemon, API_ROUTES.workspaceGitCommits(id), { ...selected, limit: '1' });
      expect(await commits.json()).toMatchObject({ ...selected, branch: name, commits: [{ sha: task.sha }] });
      const detail = await get(daemon, API_ROUTES.workspaceGitCommitDetail(id, task.sha), { ...selected, file: 'shared.txt' });
      expect(await detail.json()).toMatchObject({ ...selected, commit: { sha: task.sha, subject: name } });
    }
    const pane = daemon.store.createPane(id, shellPane)!;
    const other = daemon.store.createWorkspace({ name: 'Other', repoPath, panes: [] });
    const noCheckout = daemon.store.createTask(id, { title: 'no worktree' })!;
    git(first.path, 'switch', '-c', 'moved');
    for (const route of [API_ROUTES.workspaceFiles, API_ROUTES.workspaceGitChanges, API_ROUTES.workspaceGitCommits]) {
      await expectError(get(daemon, route(id), { taskId: first.taskId }), 409, 'WORKTREE_CHANGED');
      await expectError(get(daemon, route(id), { taskId: noCheckout.id }), 409, 'WORKTREE_CHANGED');
      await expectError(get(daemon, route(id), { taskId: second.taskId, paneId: pane.id }), 400, 'INVALID_SCOPE');
      await expectError(get(daemon, route(other.id), { taskId: second.taskId }), 404, 'TASK_NOT_FOUND');
    }
    daemon.store.updateTask(id, second.taskId, { archived: true });
    await expectError(get(daemon, API_ROUTES.workspaceFileContent(id), { taskId: second.taskId, path: 'shared.txt' }), 409, 'WORKTREE_CHANGED');
    expect((await read(daemon, id, { path: 'shared.txt' })).content).toBe('main\n');
  });

  it('lists one directory at a time with stable directory-first ordering, dotfiles and metadata', async () => {
    const { daemon, workspace, repoPath } = await setup();
    for (const name of ['.git', 'Z-dir', 'a-dir', '.github']) mkdirSync(join(repoPath, name));
    writeFileSync(join(repoPath, '.git', 'hidden.txt'), 'git internal');
    writeFileSync(join(repoPath, '.gitignore'), 'ignored\n');
    writeFileSync(join(repoPath, '.env.example'), 'PORT=8123\n');
    writeFileSync(join(repoPath, 'B.txt'), 'b');
    writeFileSync(join(repoPath, 'a.txt'), 'abc');
    writeFileSync(join(repoPath, 'a-dir', 'nested.txt'), 'nested');
    if (process.platform === 'linux') writeFileSync(join(repoPath, 'A.txt'), 'tie');

    const files = await list(daemon, workspace.id);
    expect(files).toMatchObject({
      workspaceId: workspace.id,
      rootPath: realpathSync.native(repoPath),
      path: '',
      truncated: false,
      generatedAt: expect.any(String),
    });
    expect(Number.isFinite(Date.parse(files.generatedAt))).toBe(true);
    expect(files).not.toHaveProperty('paneId');
    const expectedFiles = process.platform === 'linux' ? ['A.txt', 'a.txt', 'B.txt'] : ['a.txt', 'B.txt'];
    expect(files.entries.map((entry) => [entry.name, entry.kind])).toEqual([
      ['.github', 'directory'],
      ['a-dir', 'directory'],
      ['Z-dir', 'directory'],
      ['.env.example', 'file'],
      ['.gitignore', 'file'],
      ...expectedFiles.map((name) => [name, 'file']),
    ]);
    expect(files.entries.find((entry) => entry.name === 'a.txt')).toMatchObject({
      name: 'a.txt', path: 'a.txt', kind: 'file', sizeBytes: 3, modifiedAt: expect.any(String),
    });
    const limited = await list(daemon, workspace.id, { maxEntries: '2' });
    expect(limited.truncated).toBe(true);
    expect(limited.entries).toEqual(files.entries.slice(0, 2));

    const nested = await list(daemon, workspace.id, { path: 'a-dir' });
    expect(nested).toMatchObject({
      path: 'a-dir',
      truncated: false,
      entries: [{ name: 'nested.txt', path: 'a-dir/nested.txt', kind: 'file', sizeBytes: 6 }],
    });
    expect(await list(daemon, workspace.id, { path: 'Z-dir' })).toMatchObject({ entries: [], truncated: false });
  });

  it('resolves the repository, the pane cwd, and its active Git worktree in order of precedence', async () => {
    const { daemon, fixture, workspace, repoPath } = await setup();
    const cwd = join(fixture, 'pane cwd');
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'context.txt'), 'pane');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath });
    writeFileSync(join(repoPath, 'context.txt'), 'repo');
    execFileSync('git', ['add', 'context.txt'], { cwd: repoPath });
    execFileSync('git', ['-c', 'user.email=test@24hours.local', '-c', 'user.name=24hours Test', 'commit', '-m', 'Initial'], {
      cwd: repoPath,
    });
    const pane = daemon.store.createPane(workspace.id, { ...shellPane, cwd })!;

    const repoFile = await read(daemon, workspace.id, { path: 'context.txt', cwd });
    expect(repoFile).toMatchObject({ rootPath: realpathSync.native(repoPath), content: 'repo' });
    expect(repoFile).not.toHaveProperty('paneId');
    const paneFile = await read(daemon, workspace.id, { path: 'context.txt', paneId: pane.id });
    expect(paneFile).toMatchObject({ rootPath: realpathSync.native(cwd), paneId: pane.id, content: 'pane' });

    const task = daemon.store.createTask(workspace.id, { title: 'Read from worktree' })!;
    const { worktreePath, branchName } = await daemon.gitManager.ensureTaskWorktree(workspace, task);
    daemon.ptyManager.setActiveTask(pane.id, task.id, { worktreePath, branchName });
    writeFileSync(join(worktreePath, 'context.txt'), 'worktree');
    expect((await patchCwd(daemon, workspace.id, pane.id, repoPath)).runtime).toMatchObject({
      cwd, worktreePath,
    });
    const worktreeFile = await read(daemon, workspace.id, { path: 'context.txt', paneId: pane.id });
    expect(worktreeFile).toMatchObject({
      rootPath: realpathSync.native(worktreePath), paneId: pane.id, content: 'worktree',
    });
    expect(await list(daemon, workspace.id, { paneId: pane.id })).toMatchObject({
      rootPath: realpathSync.native(worktreePath), paneId: pane.id, entries: [{ name: 'context.txt' }],
    });
  });

  it('refreshes the cached cwd of an unstarted pane when PATCH changes and clears it', async () => {
    const { daemon, fixture, workspace, repoPath } = await setup();
    const newCwd = join(fixture, 'updated');
    mkdirSync(newCwd);
    for (const [root, name] of [[repoPath, 'main'], [newCwd, 'updated']]) {
      execFileSync('git', ['init', '-b', name], { cwd: root });
      execFileSync('git', ['-c', 'user.email=test@24hours.local', '-c', 'user.name=24hours Test', 'commit', '--allow-empty', '-m', 'Initial'], { cwd: root });
      writeFileSync(join(root, 'context.txt'), `file from ${name}`);
    }
    const pane = daemon.store.createPane(workspace.id, shellPane)!;
    const query = { paneId: pane.id };

    async function expectContext(cwd: string, branch: string) {
      const rootPath = realpathSync.native(cwd);
      const content = `file from ${branch}`;
      expect(await list(daemon, workspace.id, query)).toMatchObject({
        rootPath, entries: [{ name: 'context.txt', sizeBytes: Buffer.byteLength(content) }],
      });
      expect(await read(daemon, workspace.id, { ...query, path: 'context.txt' })).toMatchObject({ rootPath, content });
      const panesResponse = await get(daemon, API_ROUTES.panes(workspace.id));
      expect(panesResponse.status).toBe(200);
      const { panes } = await panesResponse.json() as ListPanesResponse;
      expect(panes).toMatchObject([{ paneId: pane.id, status: 'exited', cwd, worktreePath: null }]);
      const changes = await get(daemon, API_ROUTES.workspaceGitChanges(workspace.id), query);
      expect(changes.status).toBe(200);
      expect(await changes.json()).toMatchObject({ cwd, branch });
    }

    await expectContext(repoPath, 'main');
    expect((await patchCwd(daemon, workspace.id, pane.id, newCwd)).runtime.cwd).toBe(newCwd);
    await expectContext(newCwd, 'updated');
    expect((await patchCwd(daemon, workspace.id, pane.id, '')).runtime.cwd).toBe(repoPath);
    await expectContext(repoPath, 'main');
  });

  it.skipIf(process.platform === 'win32')('opens a literal POSIX colon name and omits paths for disallowed name characters', async () => {
    const { daemon, workspace, repoPath } = await setup();
    const name = 'a:agenda.md';
    writeFileSync(join(repoPath, name), 'Monday agenda');
    let path = name;
    const disallowed = ['line\nfeed', 'back\\slash'];
    for (const bad of disallowed) writeFileSync(join(repoPath, bad), 'one');
    const { entries } = await list(daemon, workspace.id);
    const agenda = entries.find((entry) => entry.name === name)!;
    expect(agenda.path).toBe(name);
    path = agenda.path!;
    for (const bad of disallowed) {
      const entry = entries.find((entry) => entry.name === bad)!;
      expect(entry).toMatchObject({ nameBytes: Buffer.from(bad).toString('hex'), sizeBytes: 3 });
      expect(entry).not.toHaveProperty('path');
    }
    expect(await read(daemon, workspace.id, { path })).toMatchObject({ name, content: 'Monday agenda' });
  });

  it.skipIf(!isLinux)('returns distinct metadata and no openable paths for lossy names', async () => {
    const { daemon, workspace, repoPath } = await setup();
    const names = [Buffer.from('caf\xe9.txt', 'latin1'), Buffer.from('caf\xff.txt', 'latin1')] as const;
    writeFileSync(Buffer.concat([Buffer.from(`${repoPath}/`), names[0]]), 'first');
    writeFileSync(Buffer.concat([Buffer.from(`${repoPath}/`), names[1]]), 'second-file');
    writeFileSync(join(repoPath, 'caf�.txt'), 'valid replacement character');

    const { entries } = await list(daemon, workspace.id);
    const blocked = entries.filter((entry) => entry.path === undefined);
    expect(blocked.map(({ name, nameBytes, sizeBytes }) => ({ name, nameBytes, sizeBytes }))).toEqual([
      { name: 'caf�.txt', nameBytes: names[0].toString('hex'), sizeBytes: 5 },
      { name: 'caf�.txt', nameBytes: names[1].toString('hex'), sizeBytes: 11 },
    ]);
    const [openable] = entries.filter((entry) => entry.path !== undefined);
    expect(openable?.path).toBe('caf�.txt');
    expect(await read(daemon, workspace.id, { path: openable!.path! })).toMatchObject({ content: 'valid replacement character' });
  });

  it('requires existing workspace and exact member pane IDs and an existing directory root', async () => {
    const { daemon, fixture, workspace, repoPath } = await setup();
    const foreign = daemon.store.createWorkspace({ name: 'Other workspace', repoPath: fixture, panes: [] });
    const foreignPane = daemon.store.createPane(foreign.id, shellPane)!;
    const localPane = daemon.store.createPane(workspace.id, shellPane)!;
    const missing = daemon.store.createWorkspace({ name: 'Missing', repoPath: join(fixture, 'missing'), panes: [] });
    const notDirectory = join(fixture, 'not-a-directory');
    writeFileSync(notDirectory, 'file');
    const fileRoot = daemon.store.createWorkspace({ name: 'File root', repoPath: notDirectory, panes: [] });
    const missingPaneCwd = daemon.store.createPane(workspace.id, { ...shellPane, cwd: missing.repoPath })!;
    writeFileSync(join(repoPath, 'context.txt'), 'repo');

    for (const route of [API_ROUTES.workspaceFiles, API_ROUTES.workspaceFileContent]) {
      const query = { path: 'context.txt' };
      await expectError(get(daemon, route('missing'), query), 404, 'WORKSPACE_NOT_FOUND');
      for (const paneId of ['', 'missing', foreignPane.id, ` ${localPane.id}`]) {
        await expectError(get(daemon, route(workspace.id), { ...query, paneId }), 404, 'PANE_NOT_FOUND');
      }
      for (const root of [missing, fileRoot]) {
        await expectError(get(daemon, route(root.id), query), 404, 'WORKSPACE_ROOT_NOT_FOUND');
      }
      await expectError(
        get(daemon, route(workspace.id), { ...query, paneId: missingPaneCwd.id }),
        404, 'WORKSPACE_ROOT_NOT_FOUND',
      );
    }
  });

  it('requires daemon auth and serves both routes only for GET', async () => {
    const { daemon, workspace } = await setup();
    for (const route of [API_ROUTES.workspaceFiles, API_ROUTES.workspaceFileContent]) {
      const url = daemon.url + route(workspace.id);
      await expectError(fetch(url), 401, 'UNAUTHORIZED');
      await expectError(fetch(url, {
        method: 'POST', headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      }), 404, 'NOT_FOUND');
    }
  });

  it('rejects invalid relative paths and reports missing paths and type mismatches', async () => {
    const { daemon, workspace, repoPath } = await setup();
    writeFileSync(join(repoPath, 'file.txt'), 'x');
    mkdirSync(join(repoPath, 'dir'));
    const contentRoute = API_ROUTES.workspaceFileContent(workspace.id);
    const listRoute = API_ROUTES.workspaceFiles(workspace.id);
    const invalidPaths = [
      '/etc/passwd', '//host/share',
      'C:\\Windows', '\\\\host\\share', 'dir\\file.txt', '..', '../file.txt', 'dir/../file.txt', 'dir/..',
      'nul\x00file', 'line\nfeed', 'tab\tfile', 'carriage\rreturn', 'control\x1ffile', 'delete\x7ffile', 'c1\x85file',
    ];
    if (process.platform === 'win32') invalidPaths.push('C:/Windows', 'C:relative', 'dir/d:drive', 'file.txt:stream');
    for (const route of [listRoute, contentRoute]) {
      for (const path of invalidPaths) await expectError(get(daemon, route, { path }), 400, 'INVALID_PATH');
      await expectError(get(daemon, route, { path: 'missing' }), 404, 'FILE_NOT_FOUND');
    }
    await expectError(get(daemon, contentRoute), 400, 'INVALID_PATH');
    await expectError(get(daemon, contentRoute, { path: '' }), 400, 'INVALID_PATH');
    await expectError(get(daemon, contentRoute, { path: 'dir' }), 400, 'PATH_IS_DIRECTORY');
    await expectError(get(daemon, listRoute, { path: 'file.txt' }), 400, 'NOT_A_DIRECTORY');
  });

  it.skipIf(process.platform === 'win32')('follows internal links and rejects outside and dangling links', async () => {
    const { daemon, fixture, workspace, repoPath } = await setup();
    const sibling = join(fixture, 'repo-sibling');
    mkdirSync(sibling);
    mkdirSync(join(repoPath, 'nested'));
    const secretPath = join(sibling, 'secret.txt');
    writeFileSync(secretPath, 'private sibling content');
    writeFileSync(join(repoPath, 'nested', 'inside.txt'), 'inside');
    symlinkSync('nested/inside.txt', join(repoPath, 'inside-file'), 'file');
    symlinkSync('nested', join(repoPath, 'inside-dir'), 'dir');
    symlinkSync(secretPath, join(repoPath, 'outside-file'), 'file');
    symlinkSync(sibling, join(repoPath, 'outside-dir'), 'dir');
    symlinkSync('missing', join(repoPath, 'dangling'), 'file');
    const listRoute = API_ROUTES.workspaceFiles(workspace.id);
    const contentRoute = API_ROUTES.workspaceFileContent(workspace.id);

    const files = await list(daemon, workspace.id);
    const symlinks = files.entries.filter((entry) => entry.kind === 'symlink');
    expect(symlinks).toEqual(['dangling', 'inside-dir', 'inside-file', 'outside-dir', 'outside-file'].map((name) => ({
      name, path: name, kind: 'symlink', isSymlink: true,
    })));
    expect(await list(daemon, workspace.id, { path: 'inside-dir' })).toMatchObject({
      path: 'inside-dir', entries: [{ name: 'inside.txt', path: 'inside-dir/inside.txt' }],
    });
    expect(await read(daemon, workspace.id, { path: 'inside-file' })).toMatchObject({
      name: 'inside-file', path: 'inside-file', sizeBytes: 6, content: 'inside',
    });
    expect(await read(daemon, workspace.id, { path: 'inside-dir/inside.txt' })).toMatchObject({ content: 'inside' });

    for (const route of [listRoute, contentRoute]) {
      for (const path of ['outside-file', 'outside-dir', 'outside-dir/secret.txt']) {
        const body = await expectError(get(daemon, route, { path }), 403, 'PATH_OUTSIDE_WORKSPACE');
        expect(JSON.stringify(body)).not.toContain(sibling);
      }
      await expectError(get(daemon, route, { path: 'dangling' }), 404, 'FILE_NOT_FOUND');
    }
  });

  it.skipIf(!isLinux)('follows queryable links to raw byte paths while confining them to the raw root', async () => {
    const { daemon, fixture, workspace, repoPath } = await setup();
    const rootPath = realpathSync.native(repoPath);
    const rawFileName = Buffer.from('caf\xe9.txt', 'latin1');
    const rawDirectoryName = Buffer.from('doc\xff', 'latin1');
    const rawDirectory = Buffer.concat([Buffer.from(`${rootPath}/`), rawDirectoryName]);
    const outside = Buffer.concat([Buffer.from(`${fixture}/`), rawFileName]);
    writeFileSync(Buffer.concat([Buffer.from(`${rootPath}/`), rawFileName]), 'raw filename content');
    mkdirSync(rawDirectory);
    writeFileSync(Buffer.concat([rawDirectory, Buffer.from('/chapter.txt')]), 'raw directory content');
    writeFileSync(outside, 'outside fixture');
    symlinkSync(rawFileName, join(repoPath, 'readable-alias.txt'));
    symlinkSync(rawDirectoryName, join(repoPath, 'documents'));
    symlinkSync(outside, join(repoPath, 'outside-alias.txt'));

    const { entries } = await list(daemon, workspace.id);
    const fileAlias = entries.find(({ name }) => name === 'readable-alias.txt')!;
    const directoryAlias = entries.find(({ name }) => name === 'documents')!;
    expect(fileAlias).toMatchObject({ path: 'readable-alias.txt', kind: 'symlink' });
    expect(directoryAlias).toMatchObject({ path: 'documents', kind: 'symlink' });
    expect(await read(daemon, workspace.id, { path: fileAlias.path! })).toMatchObject({
      rootPath, path: 'readable-alias.txt', content: 'raw filename content',
    });
    const documents = await list(daemon, workspace.id, { path: directoryAlias.path! });
    expect(documents).toMatchObject({
      rootPath, path: 'documents', entries: [{ name: 'chapter.txt', path: 'documents/chapter.txt' }],
    });
    expect(await read(daemon, workspace.id, { path: documents.entries[0]!.path! })).toMatchObject({
      content: 'raw directory content',
    });
    for (const route of [API_ROUTES.workspaceFiles, API_ROUTES.workspaceFileContent]) {
      const body = await expectError(get(daemon, route(workspace.id), { path: 'outside-alias.txt' }), 403, 'PATH_OUTSIDE_WORKSPACE');
      expect(JSON.stringify(body)).not.toContain('outside fixture');
    }

    const pane = daemon.store.createPane(workspace.id, { ...shellPane, cwd: join(rootPath, 'documents') })!;
    const paneId = pane.id;
    const displayedRoot = rawDirectory.toString('utf8');
    expect(await list(daemon, workspace.id, { paneId })).toMatchObject({
      rootPath: displayedRoot, entries: [{ path: 'chapter.txt' }],
    });
    expect(await read(daemon, workspace.id, { paneId, path: 'chapter.txt' })).toMatchObject({
      rootPath: displayedRoot, path: 'chapter.txt', content: 'raw directory content',
    });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('lists chmod 000 metadata without reading the file', async () => {
    const { daemon, workspace, repoPath } = await setup();
    const blocked = '00-restricted.txt';
    const readable = '01-readable.txt';
    const restrictedPath = join(repoPath, blocked);
    writeFileSync(restrictedPath, 'restricted fixture');
    writeFileSync(join(repoPath, readable), 'readable fixture');
    chmodSync(restrictedPath, 0o000);

    try {
      const { entries, truncated } = await list(daemon, workspace.id);
      expect(truncated).toBe(false);
      expect(entries).toMatchObject([
        { path: blocked, sizeBytes: 18, modifiedAt: expect.any(String) }, { path: readable, sizeBytes: 16 },
      ]);
      expect(await list(daemon, workspace.id, { maxEntries: '1' })).toMatchObject({
        entries: [entries[0]], truncated: true,
      });
      expect(await read(daemon, workspace.id, { path: readable })).toMatchObject({ content: 'readable fixture' });
      await expectError(get(daemon, API_ROUTES.workspaceFileContent(workspace.id), { path: blocked }), 403, 'PERMISSION_DENIED');
    } finally {
      chmodSync(restrictedPath, 0o600);
    }
  });

  it('reads literal Unicode filenames and truncates on UTF-8 boundaries', async () => {
    const { daemon, workspace, repoPath } = await setup();
    const name = ' 中文 文件..ts';
    const content = 'α🙂汉\r\nlast line\rold Mac line\n';
    writeFileSync(join(repoPath, name), content);
    const text = await read(daemon, workspace.id, { path: name });
    expect(text).toMatchObject({
      workspaceId: workspace.id,
      rootPath: realpathSync.native(repoPath),
      path: name,
      name,
      sizeBytes: Buffer.byteLength(content),
      modifiedAt: expect.any(String),
      generatedAt: expect.any(String),
      isBinary: false,
      content,
      truncated: false,
      lineCount: 3,
    });
    expect(await read(daemon, workspace.id, { path: name, maxBytes: '3' })).toMatchObject({
      isBinary: false, content: 'α', truncated: true, lineCount: 1,
    });
    expect(await read(daemon, workspace.id, { path: name, maxBytes: '6' })).toMatchObject({
      isBinary: false, content: 'α🙂', truncated: true, lineCount: 1,
    });
  });

  it('rejects an incomplete UTF-8 tail at EOF with or without truncation', async () => {
    const { daemon, workspace, repoPath } = await setup();
    const path = 'incomplete.txt';
    const limit = 131_072;
    writeFileSync(join(repoPath, path), Buffer.concat([Buffer.alloc(limit, 'a'), Buffer.from([0xe2])]));

    for (const maxBytes of [limit, limit + 1]) {
      expect(await read(daemon, workspace.id, { path, maxBytes: String(maxBytes) })).toMatchObject({
        isBinary: true, content: null, sizeBytes: limit + 1, truncated: maxBytes === limit,
      });
    }
    const fullLookahead = Buffer.concat([Buffer.from('abc汉'), Buffer.from([0xe2, 0x82])]);
    writeFileSync(join(repoPath, path), fullLookahead);
    expect(await read(daemon, workspace.id, { path, maxBytes: '4' })).toMatchObject({
      isBinary: true, content: null, sizeBytes: 8, truncated: true,
    });
  });

  it('validates UTF-8 across the preview boundary at EOF and with more data available', async () => {
    const { daemon, workspace, repoPath } = await setup();
    const path = 'boundary.txt';
    const maxBytes = '4';
    for (const point of ['汉', '🙂']) {
      for (const suffix of ['', 'more bytes after the lookahead']) {
        writeFileSync(join(repoPath, path), `abc${point}${suffix}`);
        expect(await read(daemon, workspace.id, { path, maxBytes })).toMatchObject({
          isBinary: false, content: 'abc', truncated: true, lineCount: 1,
        });
      }
    }
    writeFileSync(join(repoPath, path), Buffer.concat([Buffer.from('abc'), Buffer.from([0xf0, 0x9f, 0x41])]));
    expect(await read(daemon, workspace.id, { path, maxBytes })).toMatchObject({
      isBinary: true, content: null, truncated: true,
    });
  });

  it('distinguishes NUL, non-text controls and invalid UTF-8 from empty files', async () => {
    const { daemon, workspace, repoPath } = await setup();
    const samples = [
      ['nul.bin', Buffer.from([0x61, 0, 0x62])],
      ['control.bin', Buffer.from([0x61, 0x01, 0x02, 0x62])],
      ['invalid-utf8.bin', Buffer.from([0x61, 0xff, 0x62])],
      ['incomplete-utf8.bin', Buffer.from([0x61, 0xe2, 0x82])],
    ] as const;
    for (const [name, sample] of samples) {
      writeFileSync(join(repoPath, name), sample);
      const file = await read(daemon, workspace.id, { path: name });
      expect(file).toMatchObject({ isBinary: true, content: null, sizeBytes: sample.length, truncated: false });
      expect(file).not.toHaveProperty('lineCount');
    }
    writeFileSync(join(repoPath, 'empty.txt'), '');
    expect(await read(daemon, workspace.id, { path: 'empty.txt' })).toMatchObject({
      sizeBytes: 0, isBinary: false, content: '', lineCount: 0, truncated: false,
    });
  });

  it('enforces default and hard caps for directory entries and preview bytes', async () => {
    const { daemon, workspace, repoPath } = await setup();
    mkdirSync(join(repoPath, 'many'));
    for (let i = 0; i <= 2_000; i++) writeFileSync(join(repoPath, 'many', String(i).padStart(4, '0')), '');
    const defaultFiles = await list(daemon, workspace.id, { path: 'many' });
    expect(defaultFiles.truncated).toBe(true);
    expect(defaultFiles.entries).toHaveLength(500);
    const capped = await list(daemon, workspace.id, { path: 'many', maxEntries: '4000' });
    expect(capped.truncated).toBe(true);
    expect(capped.entries).toHaveLength(2_000);
    expect(capped.entries.at(-1)?.name).toBe('1999');

    const hardCap = 1024 * 1024;
    writeFileSync(join(repoPath, 'large.txt'), Buffer.alloc(hardCap + 13, 'a'));
    const defaultFile = await read(daemon, workspace.id, { path: 'large.txt' });
    expect(defaultFile).toMatchObject({ isBinary: false, truncated: true, sizeBytes: hardCap + 13 });
    expect(defaultFile.content).toHaveLength(256 * 1024);
    const cappedFile = await read(daemon, workspace.id, { path: 'large.txt', maxBytes: String(hardCap * 2) });
    expect(cappedFile).toMatchObject({ isBinary: false, truncated: true, sizeBytes: hardCap + 13 });
    expect(cappedFile.content).toHaveLength(hardCap);
  });

  it.skipIf(process.platform === 'win32')('rejects a FIFO without waiting for a writer', async () => {
    const { daemon, workspace, repoPath } = await setup();
    execFileSync('mkfifo', [join(repoPath, 'fifo')]);
    await expectError(
      get(daemon, API_ROUTES.workspaceFileContent(workspace.id), { path: 'fifo' }, AbortSignal.timeout(1_000)),
      400,
      'NOT_A_REGULAR_FILE',
    );
    expect((await list(daemon, workspace.id)).entries).toEqual([]);
  });

  it('searches repo-wide via git ls-files with worktree scoping, cap, and traversal/symlink escape protection', async () => {
    const { daemon, fixture, workspace, repoPath } = await setup();
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath });
    mkdirSync(join(repoPath, 'packages', 'core', 'deep'), { recursive: true });
    mkdirSync(join(repoPath, 'ignored-dir'), { recursive: true });
    writeFileSync(join(repoPath, '.gitignore'), 'ignored-dir/\n*.secret\n');
    writeFileSync(join(repoPath, 'packages', 'core', 'deep', 'target.ts'), 'export const a = 1;\n');
    writeFileSync(join(repoPath, 'packages', 'core', 'target-helper.ts'), 'export const b = 2;\n');
    writeFileSync(join(repoPath, 'ignored-dir', 'target-ignored.ts'), 'ignored\n');
    writeFileSync(join(repoPath, 'target.secret'), 'secret\n');
    execFileSync('git', ['add', '.gitignore', 'packages/core/deep/target.ts'], { cwd: repoPath });
    execFileSync(
      'git',
      ['-c', 'user.email=test@24hours.local', '-c', 'user.name=24hours Test', 'commit', '-m', 'Initial'],
      { cwd: repoPath },
    );

    // Untracked non-ignored file must also appear via --others --exclude-standard
    writeFileSync(join(repoPath, 'packages', 'core', 'deep', 'target-untracked.ts'), 'untracked\n');

    // Symlink escaping outside workspace root must never be returned or traversable
    const outsideDir = join(fixture, 'outside-search');
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, 'target-outside.ts'), 'outside\n');
    if (process.platform !== 'win32') {
      symlinkSync(join(outsideDir, 'target-outside.ts'), join(repoPath, 'target-escape-link.ts'));
      symlinkSync(outsideDir, join(repoPath, 'escape-dir'));
    }

    const res = await get(daemon, API_ROUTES.workspaceFilesSearch(workspace.id), { q: 'target' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = (await res.json()) as WorkspaceFileSearchResponse;
    expect(body.source).toBe('git');
    expect(body.truncated).toBe(false);
    expect(body.matches.map((m) => m.path)).toEqual([
      'packages/core/deep/target.ts',
      'packages/core/target-helper.ts',
      'packages/core/deep/target-untracked.ts',
    ]);
    expect(body.matches[0]).toEqual({
      path: 'packages/core/deep/target.ts',
      name: 'target.ts',
      dir: 'packages/core/deep',
    });

    // Limit enforcement + truncated flag
    const limitedRes = await get(daemon, API_ROUTES.workspaceFilesSearch(workspace.id), {
      q: 'target',
      limit: '2',
    });
    expect(limitedRes.status).toBe(200);
    const limited = (await limitedRes.json()) as WorkspaceFileSearchResponse;
    expect(limited.matches).toHaveLength(2);
    expect(limited.truncated).toBe(true);

    // Path traversal & invalid query rejection
    await expectError(
      get(daemon, API_ROUTES.workspaceFilesSearch(workspace.id), { q: 'target', path: '../outside-search' }),
      400,
      'INVALID_PATH',
    );
    await expectError(
      get(daemon, API_ROUTES.workspaceFilesSearch(workspace.id), { q: 'bad\u0000query' }),
      400,
      'INVALID_QUERY',
    );
    if (process.platform !== 'win32') {
      await expectError(
        get(daemon, API_ROUTES.workspaceFilesSearch(workspace.id), { q: 'target', path: 'escape-dir' }),
        403,
        'PATH_OUTSIDE_WORKSPACE',
      );
    }

    // Pane worktree scoping
    const pane = daemon.store.createPane(workspace.id, shellPane)!;
    const task = daemon.store.createTask(workspace.id, { title: 'Worktree search' })!;
    const { worktreePath, branchName } = await daemon.gitManager.ensureTaskWorktree(workspace, task);
    daemon.ptyManager.setActiveTask(pane.id, task.id, { worktreePath, branchName });
    writeFileSync(join(worktreePath, 'only-in-worktree.ts'), 'wt\n');

    const wtRes = await get(daemon, API_ROUTES.workspaceFilesSearch(workspace.id), {
      q: 'only-in-worktree',
      paneId: pane.id,
    });
    expect(wtRes.status).toBe(200);
    const wtBody = (await wtRes.json()) as WorkspaceFileSearchResponse;
    expect(wtBody.paneId).toBe(pane.id);
    expect(wtBody.rootPath).toBe(realpathSync.native(worktreePath));
    expect(wtBody.matches.map((m) => m.path)).toEqual(['only-in-worktree.ts']);
  });

  it('falls back safely to bounded directory walk for non-git workspaces', async () => {
    const { daemon, fixture, workspace, repoPath } = await setup();
    mkdirSync(join(repoPath, 'nested', 'sub'), { recursive: true });
    mkdirSync(join(repoPath, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(repoPath, 'nested', 'sub', 'walk-hit.md'), '# hi\n');
    writeFileSync(join(repoPath, 'node_modules', 'pkg', 'walk-hit.md'), 'skip\n');

    const outside = join(fixture, 'outside-walk.md');
    writeFileSync(outside, 'outside\n');
    if (process.platform !== 'win32') {
      symlinkSync(outside, join(repoPath, 'walk-hit-escape.md'));
    }

    const res = await get(daemon, API_ROUTES.workspaceFilesSearch(workspace.id), { q: 'walk-hit' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as WorkspaceFileSearchResponse;
    expect(body.source).toBe('walk');
    expect(body.matches).toEqual([
      { path: 'nested/sub/walk-hit.md', name: 'walk-hit.md', dir: 'nested/sub' },
    ]);
  });

  it('maps missing/dangling/forbidden search paths via filesystemError without leaking host paths and deduplicates git merge conflicts', async () => {
    const { daemon, workspace, repoPath } = await setup();
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath });
    writeFileSync(join(repoPath, 'conflict.ts'), 'base\n');
    writeFileSync(join(repoPath, 'conflict-other.ts'), 'other\n');
    execFileSync('git', ['add', 'conflict.ts', 'conflict-other.ts'], { cwd: repoPath });
    execFileSync(
      'git',
      ['-c', 'user.email=test@24hours.local', '-c', 'user.name=24hours Test', 'commit', '-m', 'base'],
      { cwd: repoPath },
    );

    // Create an unmerged Git conflict (stages 1, 2, 3) so git ls-files emits conflict.ts 3 times
    execFileSync('git', ['checkout', '-b', 'side'], { cwd: repoPath });
    writeFileSync(join(repoPath, 'conflict.ts'), 'side\n');
    execFileSync(
      'git',
      ['-c', 'user.email=test@24hours.local', '-c', 'user.name=24hours Test', 'commit', '-am', 'side'],
      { cwd: repoPath },
    );
    execFileSync('git', ['checkout', 'main'], { cwd: repoPath });
    writeFileSync(join(repoPath, 'conflict.ts'), 'main\n');
    execFileSync(
      'git',
      ['-c', 'user.email=test@24hours.local', '-c', 'user.name=24hours Test', 'commit', '-am', 'main'],
      { cwd: repoPath },
    );
    try {
      execFileSync('git', ['merge', 'side'], { cwd: repoPath, stdio: 'ignore' });
    } catch {
      // Expected merge conflict leaving stages 1/2/3 in the index
    }

    const dedupRes = await get(daemon, API_ROUTES.workspaceFilesSearch(workspace.id), {
      q: 'conflict',
      limit: '2',
    });
    expect(dedupRes.status).toBe(200);
    const dedupBody = (await dedupRes.json()) as WorkspaceFileSearchResponse;
    expect(dedupBody.source).toBe('git');
    expect(dedupBody.truncated).toBe(false);
    expect(dedupBody.matches.map((m) => m.path)).toEqual(['conflict.ts', 'conflict-other.ts']);

    // Missing subdirectory -> 404 FILE_NOT_FOUND with no host path leak
    const missingErr = await expectError(
      get(daemon, API_ROUTES.workspaceFilesSearch(workspace.id), { q: 'conflict', path: 'no-such-dir' }),
      404,
      'FILE_NOT_FOUND',
    );
    expect(missingErr.error.message).not.toContain(repoPath);

    // Dangling symlink -> 404 FILE_NOT_FOUND
    if (process.platform !== 'win32') {
      symlinkSync(join(repoPath, 'missing-target'), join(repoPath, 'dangling-dir'));
      const danglingErr = await expectError(
        get(daemon, API_ROUTES.workspaceFilesSearch(workspace.id), { q: 'conflict', path: 'dangling-dir' }),
        404,
        'FILE_NOT_FOUND',
      );
      expect(danglingErr.error.message).not.toContain(repoPath);
    }

    // Permission denied subdirectory -> 403 PERMISSION_DENIED (non-root POSIX)
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const secretDir = join(repoPath, 'locked-dir');
      mkdirSync(join(secretDir, 'inner'), { recursive: true });
      chmodSync(secretDir, 0o000);
      try {
        const permErr = await expectError(
          get(daemon, API_ROUTES.workspaceFilesSearch(workspace.id), { q: 'conflict', path: 'locked-dir/inner' }),
          403,
          'PERMISSION_DENIED',
        );
        expect(permErr.error.message).not.toContain(repoPath);
      } finally {
        chmodSync(secretDir, 0o755);
      }
    }
  });

  it('supports bounded offsetBytes continuation across UTF-8 & CRLF boundaries up to EOF while keeping path safety', async () => {
    const { daemon, workspace, repoPath } = await setup();
    const outsideRoot = mkdtempSync(join(tmpdir(), '24hf-out-'));
    fixtures.push(outsideRoot);
    writeFileSync(join(outsideRoot, 'secret.txt'), 'OUTSIDE_OFFSET_SECRET\n', 'utf8');

    // Build a ~165 KiB untracked text file with multibyte UTF-8 characters straddling 128 KiB and a distinct EOF marker
    const prefix = 'a'.repeat(131_070); // byte 131070..131072 splits 3-byte '汉' across 131072!
    const middle = '汉\r\n' + '中文日志行-0123456789\r\n'.repeat(1050);
    const tailMarker = 'EOF_MARKER_165KB_COMPLETE\n';
    const fullContent = prefix + middle + tailMarker;
    const totalBytes = Buffer.byteLength(fullContent, 'utf8');
    expect(totalBytes).toBeGreaterThan(160_000);
    writeFileSync(join(repoPath, 'large-untracked.log'), fullContent, 'utf8');

    const chunk1 = await read(daemon, workspace.id, {
      path: 'large-untracked.log',
      maxBytes: String(128 * 1024),
    });
    expect(chunk1.isBinary).toBe(false);
    expect(chunk1.truncated).toBe(true);
    expect(chunk1.sizeBytes).toBe(totalBytes);
    expect(chunk1.offsetBytes).toBe(0);
    expect(chunk1.nextOffsetBytes).toBe(131_070);
    expect(chunk1.content).not.toContain('EOF_MARKER_165KB_COMPLETE');

    const chunk2 = await read(daemon, workspace.id, {
      path: 'large-untracked.log',
      maxBytes: String(256 * 1024),
      offsetBytes: String(chunk1.nextOffsetBytes),
    });
    expect(chunk2.isBinary).toBe(false);
    expect(chunk2.truncated).toBe(false);
    expect(chunk2.offsetBytes).toBe(131_070);
    expect(chunk2.nextOffsetBytes).toBe(totalBytes);
    expect(chunk2.content).toContain('EOF_MARKER_165KB_COMPLETE');
    expect((chunk1.content ?? '') + (chunk2.content ?? '')).toBe(fullContent);

    // Path traversal & escaping symlink remain blocked even with offsetBytes
    await expectError(
      get(daemon, API_ROUTES.workspaceFileContent(workspace.id), {
        path: '../secret.txt',
        offsetBytes: '0',
        maxBytes: '1024',
      }),
      400,
      'INVALID_PATH',
    );
    if (process.platform !== 'win32') {
      symlinkSync(join(outsideRoot, 'secret.txt'), join(repoPath, 'escape-offset-link.txt'));
      await expectError(
        get(daemon, API_ROUTES.workspaceFileContent(workspace.id), {
          path: 'escape-offset-link.txt',
          offsetBytes: '0',
          maxBytes: '1024',
        }),
        403,
        'PATH_OUTSIDE_WORKSPACE',
      );
    }
  });

  it('reconstructs >128 KiB UTF-8 BOM files bit-for-bit across multibyte Chinese, embedded FEFF, and CRLF chunk seams', async () => {
    const { daemon, workspace, repoPath } = await setup();
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const limit = 128 * 1024; // 131,072

    // Case A: UTF-8 BOM at offset 0 + 3-byte Chinese '汉' straddling 128 KiB (bytes 131071..131073)
    // plus an embedded U+FEFF right after '汉' and another U+FEFF at a continuation chunk start.
    const caseABuf = Buffer.concat([
      bom,
      Buffer.from('a'.repeat(limit - 4), 'utf8'), // total 131,071 bytes before '汉'
      Buffer.from('汉\uFEFF中文CSV,字段二\r\n', 'utf8'),
      Buffer.from('行记录,测试数据-0123456789\r\n'.repeat(1_200), 'utf8'),
      Buffer.from('BOM_MULTIBYTE_EOF_OK\r\n', 'utf8'),
    ]);
    writeFileSync(join(repoPath, 'bom-multibyte.csv'), caseABuf);

    const chunkA1 = await read(daemon, workspace.id, {
      path: 'bom-multibyte.csv',
      maxBytes: String(limit),
    });
    expect(chunkA1.isBinary).toBe(false);
    expect(chunkA1.truncated).toBe(true);
    expect(chunkA1.offsetBytes).toBe(0);
    // Exact byte alignment: 3 (BOM) + (131072 - 4) = 131,071 — NOT 131,074!
    expect(chunkA1.nextOffsetBytes).toBe(limit - 1);
    expect(chunkA1.content?.startsWith('\uFEFF')).toBe(true);

    const chunkA2 = await read(daemon, workspace.id, {
      path: 'bom-multibyte.csv',
      maxBytes: String(256 * 1024),
      offsetBytes: String(chunkA1.nextOffsetBytes),
    });
    expect(chunkA2.isBinary).toBe(false);
    expect(chunkA2.truncated).toBe(false);
    expect(chunkA2.offsetBytes).toBe(limit - 1);
    expect(chunkA2.nextOffsetBytes).toBe(caseABuf.length);
    expect(chunkA2.content?.startsWith('汉\uFEFF中文CSV,字段二\r\n')).toBe(true);
    expect(chunkA2.content).toContain('BOM_MULTIBYTE_EOF_OK');
    expect(Buffer.from((chunkA1.content ?? '') + (chunkA2.content ?? ''), 'utf8').equals(caseABuf)).toBe(true);

    // Case B: UTF-8 BOM at offset 0 + CRLF (\r at byte 131071, \n at byte 131072)
    // plus continuation chunk starting directly with U+FEFF after CRLF.
    const caseBBuf = Buffer.concat([
      bom,
      Buffer.from('b'.repeat(limit - 4), 'utf8'), // bytes 0..131070 (131,071 bytes)
      Buffer.from('\r\n\uFEFF后续中文段\r\n', 'utf8'), // \r at 131071, \n at 131072
      Buffer.from('CRLF_LINE_PAYLOAD_中文\r\n'.repeat(1_000), 'utf8'),
      Buffer.from('BOM_CRLF_EOF_OK\r\n', 'utf8'),
    ]);
    writeFileSync(join(repoPath, 'bom-crlf.csv'), caseBBuf);

    const chunkB1 = await read(daemon, workspace.id, {
      path: 'bom-crlf.csv',
      maxBytes: String(limit),
    });
    expect(chunkB1.isBinary).toBe(false);
    expect(chunkB1.truncated).toBe(true);
    expect(chunkB1.nextOffsetBytes).toBe(limit - 1);
    expect(chunkB1.content?.endsWith('\r')).toBe(false);

    const chunkB2 = await read(daemon, workspace.id, {
      path: 'bom-crlf.csv',
      maxBytes: String(256 * 1024),
      offsetBytes: String(chunkB1.nextOffsetBytes),
    });
    expect(chunkB2.isBinary).toBe(false);
    expect(chunkB2.truncated).toBe(false);
    expect(chunkB2.content?.startsWith('\r\n\uFEFF后续中文段\r\n')).toBe(true);
    expect(Buffer.from((chunkB1.content ?? '') + (chunkB2.content ?? ''), 'utf8').equals(caseBBuf)).toBe(true);

    // Case C: Multi-chunk (>300 KiB) BOM CSV loop with U+FEFF at exact continuation boundary (offset 131072)
    const caseCBuf = Buffer.concat([
      bom,
      Buffer.from('c'.repeat(limit - 3), 'utf8'), // exact 131,072 bytes
      bom, // starts continuation chunk at offset 131,072 — must NOT be stripped by TextDecoder!
      Buffer.from('第二块开头含FEFF与中文\r\n'.repeat(6_000), 'utf8'),
      Buffer.from('BOM_MULTI_CHUNK_EOF_OK\r\n', 'utf8'),
    ]);
    writeFileSync(join(repoPath, 'bom-multi-seam.csv'), caseCBuf);

    let cursor = 0;
    let assembled = '';
    let chunks = 0;
    while (true) {
      const part = await read(daemon, workspace.id, {
        path: 'bom-multi-seam.csv',
        maxBytes: String(limit),
        ...(cursor > 0 ? { offsetBytes: String(cursor) } : {}),
      });
      expect(part.isBinary).toBe(false);
      expect(part.content).not.toBeNull();
      expect(part.nextOffsetBytes).toBeGreaterThan(cursor);
      assembled += part.content ?? '';
      cursor = part.nextOffsetBytes!;
      chunks++;
      if (!part.truncated) break;
      expect(chunks).toBeLessThan(10);
    }
    expect(chunks).toBeGreaterThanOrEqual(3);
    expect(cursor).toBe(caseCBuf.length);
    expect(Buffer.from(assembled, 'utf8').equals(caseCBuf)).toBe(true);
  });
});

describe('cross-platform workspaceFiles directory listing & security boundaries (linux / darwin / win32)', () => {
  function createFixtureRepo() {
    const fixture = mkdtempSync(join(tmpdir(), '24hf-xplat-'));
    fixtures.push(fixture);
    const repoPath = join(fixture, 'repo');
    const outsideDir = join(fixture, 'outside');
    mkdirSync(repoPath);
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, 'secret.txt'), 'top-secret');
    return {
      fixture,
      repoPath,
      outsideDir,
      scope: { workspaceId: 'ws-xplat', rootPath: repoPath },
    };
  }

  async function expectDaemonError(promise: Promise<unknown>, status: number, code: string) {
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DaemonHttpError);
    expect((caught as DaemonHttpError).statusCode).toBe(status);
    expect((caught as DaemonHttpError).code).toBe(code);
  }

  // Real-FS Linux listing relies on /proc/self/fd verification; only simulate 'linux'
  // on Linux hosts while always exercising both non-Linux branches ('darwin', 'win32').
  const realFsListingPlatforms =
    process.platform === 'linux' ? (['linux', 'darwin', 'win32'] as const) : (['darwin', 'win32'] as const);

  it.each(realFsListingPlatforms)(
    'lists directories with stable ordering, truncation, and platform-appropriate open behavior on %s',
    async (targetPlatform) => {
      const { repoPath, scope } = createFixtureRepo();
      mkdirSync(join(repoPath, '.git'));
      mkdirSync(join(repoPath, '.github'));
      mkdirSync(join(repoPath, 'src'));
      writeFileSync(join(repoPath, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(join(repoPath, '.gitignore'), 'dist/\n');
      writeFileSync(join(repoPath, 'README.md'), '# hello\n');
      writeFileSync(join(repoPath, 'src', 'index.ts'), 'export const ok = true;\n');
      if (process.platform === 'linux') {
        mkdirSync(join(repoPath, '.GIT'));
        writeFileSync(join(repoPath, '.GIT', 'config'), '[core]\n');
      }

      const openSpy = vi.fn(fsOpen);
      const result = await listWorkspaceFiles(scope, '', undefined, {
        platform: targetPlatform,
        open: openSpy,
      });

      expect(result.rootPath).toBe(realpathSync.native(repoPath));
      expect(result.path).toBe('');
      expect(result.truncated).toBe(false);

      const names = result.entries.map((e) => e.name);
      expect(names).toContain('.github');
      expect(names).toContain('src');
      expect(names).toContain('.gitignore');
      expect(names).toContain('README.md');
      expect(names).not.toContain('.git');
      if (targetPlatform === 'darwin' || targetPlatform === 'win32') {
        expect(names).not.toContain('.GIT');
        // Non-Linux MUST NOT call open(dir, O_DIRECTORY) which is unsupported on Windows
        expect(openSpy).not.toHaveBeenCalled();
      } else if (process.platform === 'linux') {
        expect(openSpy).toHaveBeenCalledTimes(1);
      }

      // Truncation respects maxEntries
      const limited = await listWorkspaceFiles(scope, '', 2, {
        platform: targetPlatform,
        open: openSpy,
      });
      expect(limited.truncated).toBe(true);
      expect(limited.entries).toHaveLength(2);

      // Nested directory listing works cleanly
      const nested = await listWorkspaceFiles(scope, 'src', undefined, {
        platform: targetPlatform,
      });
      expect(nested.entries).toEqual([
        expect.objectContaining({
          name: 'index.ts',
          path: 'src/index.ts',
          kind: 'file',
        }),
      ]);
    },
  );

  it.each(['linux', 'darwin', 'win32'] as const)(
    'rejects traversal, control chars, .git boundary (with case variants on darwin/win32), and Windows colon paths on %s',
    async (targetPlatform) => {
      const { repoPath, scope } = createFixtureRepo();
      mkdirSync(join(repoPath, '.git'));
      mkdirSync(join(repoPath, 'sub', '.git'), { recursive: true });
      writeFileSync(join(repoPath, '.git', 'config'), '[core]\n');
      writeFileSync(join(repoPath, 'sub', '.git', 'HEAD'), 'ref\n');
      if (process.platform === 'linux') {
        mkdirSync(join(repoPath, '.GIT'));
        writeFileSync(join(repoPath, '.GIT', 'HEAD'), 'ref\n');
      }

      // Path traversal & control characters -> 400 INVALID_PATH
      for (const bad of ['..', '../outside', 'sub/../outside', 'a\x00b', 'a\nb', '/abs', 'a\\b']) {
        await expectDaemonError(
          listWorkspaceFiles(scope, bad, undefined, { platform: targetPlatform }),
          400,
          'INVALID_PATH',
        );
      }

      // Windows drive / ADS segments -> 400 INVALID_PATH on win32
      if (targetPlatform === 'win32') {
        for (const winBad of ['C:/Windows', 'C:relative', 'sub/d:drive', 'file.txt:stream']) {
          await expectDaemonError(
            listWorkspaceFiles(scope, winBad, undefined, { platform: 'win32' }),
            400,
            'INVALID_PATH',
          );
          await expectDaemonError(
            readWorkspaceFileContent(scope, winBad, undefined, undefined, { platform: 'win32' }),
            400,
            'INVALID_PATH',
          );
        }
      }

      // .git boundary -> 403 PATH_OUTSIDE_WORKSPACE across list, read, and search
      for (const gitPath of ['.git', '.git/config', 'sub/.git', 'sub/.git/HEAD']) {
        await expectDaemonError(
          listWorkspaceFiles(scope, gitPath, undefined, { platform: targetPlatform }),
          403,
          'PATH_OUTSIDE_WORKSPACE',
        );
        await expectDaemonError(
          readWorkspaceFileContent(scope, gitPath, undefined, undefined, { platform: targetPlatform }),
          403,
          'PATH_OUTSIDE_WORKSPACE',
        );
        await expectDaemonError(
          searchWorkspaceFiles(scope, 'HEAD', { path: gitPath, runtime: { platform: targetPlatform } }),
          403,
          'PATH_OUTSIDE_WORKSPACE',
        );
      }

      // Case-insensitive .GIT / .Git variants blocked on darwin and win32
      if (targetPlatform === 'darwin' || targetPlatform === 'win32') {
        for (const variant of ['.GIT', '.Git', '.GIT/HEAD', 'sub/.Git/config']) {
          await expectDaemonError(
            listWorkspaceFiles(scope, variant, undefined, { platform: targetPlatform }),
            403,
            'PATH_OUTSIDE_WORKSPACE',
          );
          await expectDaemonError(
            readWorkspaceFileContent(scope, variant, undefined, undefined, { platform: targetPlatform }),
            403,
            'PATH_OUTSIDE_WORKSPACE',
          );
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'enforces symlink isolation and blocks escaping/git-alias symlinks on darwin and win32',
    async () => {
      const { repoPath, outsideDir, scope } = createFixtureRepo();
      mkdirSync(join(repoPath, 'nested'));
      mkdirSync(join(repoPath, '.git'));
      writeFileSync(join(repoPath, '.git', 'config'), '[core]\n');
      writeFileSync(join(repoPath, 'nested', 'inside.txt'), 'ok');
      symlinkSync('nested', join(repoPath, 'inside-dir'), 'dir');
      symlinkSync('nested/inside.txt', join(repoPath, 'inside-file'), 'file');
      symlinkSync(outsideDir, join(repoPath, 'outside-dir'), 'dir');
      symlinkSync(join(outsideDir, 'secret.txt'), join(repoPath, 'outside-file'), 'file');
      symlinkSync('.git', join(repoPath, 'git-alias'), 'dir');

      for (const targetPlatform of ['darwin', 'win32'] as const) {
        // Root listing reports symlinks without following them
        const rootListing = await listWorkspaceFiles(scope, '', undefined, { platform: targetPlatform });
        const symlinks = rootListing.entries.filter((e) => e.kind === 'symlink');
        expect(symlinks.map((e) => [e.name, e.isSymlink])).toEqual([
          ['git-alias', true],
          ['inside-dir', true],
          ['inside-file', true],
          ['outside-dir', true],
          ['outside-file', true],
        ]);

        // Internal symlink directory resolves and preserves logical query path
        const inside = await listWorkspaceFiles(scope, 'inside-dir', undefined, { platform: targetPlatform });
        expect(inside.entries).toEqual([
          expect.objectContaining({ name: 'inside.txt', path: 'inside-dir/inside.txt', kind: 'file' }),
        ]);

        // Outside symlinks and symlink aliasing .git are strictly rejected with 403 PATH_OUTSIDE_WORKSPACE
        for (const blocked of ['outside-dir', 'outside-file', 'outside-dir/secret.txt', 'git-alias', 'git-alias/config']) {
          await expectDaemonError(
            listWorkspaceFiles(scope, blocked, undefined, { platform: targetPlatform }),
            403,
            'PATH_OUTSIDE_WORKSPACE',
          );
          await expectDaemonError(
            readWorkspaceFileContent(scope, blocked, undefined, undefined, { platform: targetPlatform }),
            403,
            'PATH_OUTSIDE_WORKSPACE',
          );
        }
      }
    },
  );

  it('enforces strict canonical containment, Windows drive/extended-prefix normalization, and .git boundaries in assertContained', () => {
    const expectOutside = (
      root: string,
      target: string,
      targetPlatform: NodeJS.Platform,
      pathSep: string,
    ) => {
      let caught: unknown;
      try {
        assertContained(Buffer.from(root), Buffer.from(target), targetPlatform, pathSep);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DaemonHttpError);
      expect((caught as DaemonHttpError).statusCode).toBe(403);
      expect((caught as DaemonHttpError).code).toBe('PATH_OUTSIDE_WORKSPACE');
    };

    // Windows: normalize drive-letter casing, separators, and \\?\ / \\?\UNC\ prefixes only
    expect(() =>
      assertContained(
        Buffer.from('C:\\Users\\Dev\\Repo'),
        Buffer.from('c:\\Users\\Dev\\Repo\\src\\App.tsx'),
        'win32',
        '\\',
      ),
    ).not.toThrow();
    expect(() =>
      assertContained(
        Buffer.from('C:\\Users\\Dev\\Repo'),
        Buffer.from('\\\\?\\c:\\Users\\Dev\\Repo\\src\\App.tsx'),
        'win32',
        '\\',
      ),
    ).not.toThrow();
    expect(() =>
      assertContained(
        Buffer.from('\\\\?\\C:\\Users\\Dev\\Repo'),
        Buffer.from('c:/Users/Dev/Repo/src/App.tsx'),
        'win32',
        '\\',
      ),
    ).not.toThrow();
    expect(() =>
      assertContained(
        Buffer.from('\\\\?\\UNC\\server\\share\\Repo'),
        Buffer.from('\\\\server\\share\\Repo\\src\\App.tsx'),
        'win32',
        '\\',
      ),
    ).not.toThrow();
    expect(() =>
      assertContained(
        Buffer.from('C:\\'),
        Buffer.from('c:\\src\\App.tsx'),
        'win32',
        '\\',
      ),
    ).not.toThrow();

    // Windows: case-sensitive NTFS sibling directories MUST NOT collide; sibling prefixes & .GIT remain blocked
    expectOutside('C:\\Users\\Dev\\repo', 'C:\\Users\\Dev\\Repo\\secret.txt', 'win32', '\\');
    expectOutside('C:\\Users\\Dev\\Repo', 'C:\\Users\\Dev\\Repo-Sibling\\secret.txt', 'win32', '\\');
    expectOutside('C:\\Users\\Dev\\Repo', '\\\\?\\c:\\Users\\Dev\\Repo\\Sub\\.GIT\\config', 'win32', '\\');

    // macOS: strict case-sensitive canonical prefix (safe on case-sensitive APFS) + case-insensitive .git blocking
    expect(() =>
      assertContained(
        Buffer.from('/Users/dev/Repo'),
        Buffer.from('/Users/dev/Repo/packages/app.ts'),
        'darwin',
        '/',
      ),
    ).not.toThrow();
    expectOutside('/Users/dev/repo', '/Users/dev/Repo/secret.txt', 'darwin', '/');
    expectOutside('/Users/dev/Repo', '/Users/dev/Repo/.Git/HEAD', 'darwin', '/');

    // Linux: strict case-sensitive canonical prefix + .git blocking
    expect(() =>
      assertContained(
        Buffer.from('/tmp/repo'),
        Buffer.from('/tmp/repo/src/index.ts'),
        'linux',
        '/',
      ),
    ).not.toThrow();
    expectOutside('/tmp/repo', '/tmp/Repo/secret.txt', 'linux', '/');
    expectOutside('/tmp/repo', '/tmp/repo/.git/config', 'linux', '/');
  });

  it.each(['darwin', 'win32'] as const)(
    'blocks TOCTOU directory replacement and mid-enumeration symlink escape on %s',
    async (targetPlatform) => {
      const { repoPath, outsideDir, scope } = createFixtureRepo();
      const targetDir = join(repoPath, 'sub');
      const decoyDir = join(repoPath, 'decoy');
      mkdirSync(targetDir);
      mkdirSync(decoyDir);
      writeFileSync(join(targetDir, 'a.txt'), 'a');
      writeFileSync(join(decoyDir, 'b.txt'), 'b');

      // Case 1: Mid-enumeration directory swap to a different inode -> post verifyNamedTarget throws 403 PATH_UNVERIFIED
      const decoyStats = await fsLstat(decoyDir, { bigint: true });
      let lstatTargetCalls = 0;
      const targetReal = realpathSync.native(targetDir);
      await expectDaemonError(
        listWorkspaceFiles(scope, 'sub', undefined, {
          platform: targetPlatform,
          lstat: (async (target: Parameters<typeof fsLstat>[0], opts?: Parameters<typeof fsLstat>[1]) => {
            const actual = await fsLstat(target, opts as never);
            if (Buffer.isBuffer(target) && target.toString('utf8') === targetReal) {
              lstatTargetCalls += 1;
              if (lstatTargetCalls >= 2) {
                // Simulate directory replaced by another directory (different inode) after readdir
                return decoyStats as never;
              }
            }
            return actual as never;
          }) as typeof fsLstat,
        }),
        403,
        'PATH_UNVERIFIED',
      );
      expect(lstatTargetCalls).toBe(2);

      // Case 2: Mid-enumeration swap to symlink escaping workspace -> post verifyNamedTarget throws 403 PATH_OUTSIDE_WORKSPACE
      let realpathTargetCalls = 0;
      await expectDaemonError(
        listWorkspaceFiles(scope, 'sub', undefined, {
          platform: targetPlatform,
          realpath: (async (target: Parameters<typeof fsRealpath>[0], opts?: Parameters<typeof fsRealpath>[1]) => {
            const resolved = await fsRealpath(target, opts as never);
            if (Buffer.isBuffer(target) && target.toString('utf8') === targetReal) {
              realpathTargetCalls += 1;
              if (realpathTargetCalls >= 2) {
                return Buffer.from(realpathSync.native(outsideDir)) as never;
              }
            }
            return resolved as never;
          }) as typeof fsRealpath,
        }),
        403,
        'PATH_OUTSIDE_WORKSPACE',
      );
      expect(realpathTargetCalls).toBe(2);

      // Case 3: Pre-enumeration swap before readdir -> fails before readdir is ever called
      const readdirSpy = vi.fn(fsReaddir);
      await expectDaemonError(
        listWorkspaceFiles(scope, 'sub', undefined, {
          platform: targetPlatform,
          readdir: readdirSpy,
          lstat: (async (target: Parameters<typeof fsLstat>[0], opts?: Parameters<typeof fsLstat>[1]) => {
            if (Buffer.isBuffer(target) && target.toString('utf8') === targetReal) {
              return decoyStats as never;
            }
            return (await fsLstat(target, opts as never)) as never;
          }) as typeof fsLstat,
        }),
        403,
        'PATH_UNVERIFIED',
      );
      expect(readdirSpy).not.toHaveBeenCalled();
    },
  );
});
