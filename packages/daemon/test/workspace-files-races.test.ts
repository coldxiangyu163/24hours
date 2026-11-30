import { mkdir, mkdtemp, open, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listWorkspaceFiles } from '../src/workspaceFiles.js';

vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), readdir: vi.fn(actual.readdir), readlink: vi.fn(actual.readlink) };
});

vi.mock('node:os', async (load) => {
  const actual = await load<typeof import('node:os')>();
  return { ...actual, platform: vi.fn(actual.platform) };
});

const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

describe.skipIf(process.platform !== 'linux')('workspace directory verification', () => {
  let fixture: string;
  let rootPath: string;
  let directory: string;
  let outside: string;

  beforeEach(async () => {
    fixture = await mkdtemp(join(tmpdir(), '24h-race-'));
    rootPath = join(fixture, 'repo');
    directory = join(rootPath, 'nested');
    outside = join(fixture, 'unrelated');
    await mkdir(directory, { recursive: true });
    await mkdir(outside);
    await writeFile(join(directory, 'local.txt'), 'local');
    await writeFile(join(outside, 'unrelated.txt'), 'outside fixture');
  });

  afterEach(async () => {
    vi.resetAllMocks();
    await rm(fixture, { recursive: true, force: true });
  });

  it('discards the procfs listing if the opened directory moves outside the verified root', async () => {
    vi.mocked(readdir).mockImplementationOnce(async (path, options) => {
      expect(path).toMatch(/^\/proc\/self\/fd\/\d+$/);
      await rename(directory, join(outside, 'moved'));
      await symlink(outside, directory, 'dir');
      return fs.readdir(path, options);
    });

    await expect(listWorkspaceFiles({ workspaceId: 'work', rootPath }, 'nested')).rejects.toMatchObject({
      statusCode: 403, code: 'PATH_OUTSIDE_WORKSPACE', message: 'The path points outside the workspace.',
    });
  });

  it('fails closed when procfs cannot verify the opened directory', async () => {
    vi.mocked(readlink).mockRejectedValueOnce(Object.assign(new Error('procfs unavailable'), { code: 'ENOENT' }));

    await expect(listWorkspaceFiles({ workspaceId: 'work', rootPath }, 'nested')).rejects.toMatchObject({
      statusCode: 403, code: 'PATH_UNVERIFIED',
    });
    expect(readdir).not.toHaveBeenCalled();
  });

  it.each([undefined, 1])('rejects unverified name and truncation data from a transient named listing (cap %s)', async (limit) => {
    vi.mocked(platform).mockReturnValue('darwin');
    await writeFile(join(outside, 'local.txt'), 'different size');
    // Model the result of readdir during replacement, with the in-root name restored before the next lookup.
    vi.mocked(readdir).mockImplementationOnce((_path, options) => fs.readdir(outside, options));

    await expect(listWorkspaceFiles({ workspaceId: 'work', rootPath }, 'nested', limit)).rejects.toMatchObject({
      statusCode: 404, code: 'FILE_NOT_FOUND', message: 'The workspace path is unavailable.',
    });
  });

  it('rejects a named entry when the opened file fails the identity check', async () => {
    vi.mocked(platform).mockReturnValue('darwin');
    vi.mocked(open).mockImplementationOnce(fs.open)
      .mockImplementationOnce((_path, flags) => fs.open(join(outside, 'unrelated.txt'), flags));

    await expect(listWorkspaceFiles({ workspaceId: 'work', rootPath }, 'nested')).rejects.toMatchObject({
      statusCode: 404, code: 'FILE_NOT_FOUND',
    });
  });

  it('returns verified files, directories and dangling links through the named branch', async () => {
    vi.mocked(platform).mockReturnValue('darwin');
    await mkdir(join(directory, 'child'));
    await symlink('missing', join(directory, 'dangling'), 'file');
    await writeFile(Buffer.concat([Buffer.from(`${directory}/`), Buffer.from('caf\xe9.txt', 'latin1')]), 'raw bytes');

    const { entries, truncated } = await listWorkspaceFiles({ workspaceId: 'work', rootPath }, 'nested');
    expect(truncated).toBe(false);
    expect(entries).toMatchObject([
      { name: 'child', path: 'nested/child', kind: 'directory' },
      { name: 'caf�.txt', kind: 'file', nameBytes: '636166e92e747874', sizeBytes: 9 },
      { name: 'dangling', path: 'nested/dangling', kind: 'symlink', isSymlink: true },
      { name: 'local.txt', path: 'nested/local.txt', kind: 'file', sizeBytes: 5 },
    ]);
    expect(entries[1]).not.toHaveProperty('path');
  });
});
