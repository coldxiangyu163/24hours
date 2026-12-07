import { lstat, mkdir, mkdtemp, open, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listWorkspaceFiles, readWorkspaceFileContent } from '../src/workspaceFiles.js';

vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof import('node:fs/promises')>();
  return { ...actual, lstat: vi.fn(actual.lstat), open: vi.fn(actual.open), readdir: vi.fn(actual.readdir), readlink: vi.fn(actual.readlink) };
});

vi.mock('node:os', async (load) => {
  const actual = await load<typeof import('node:os')>();
  return { ...actual, platform: vi.fn(actual.platform) };
});

const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

function fsError(code: string, syscall: string) {
  return Object.assign(new Error(`${syscall}: ${code}`), { code, syscall });
}

describe.skipIf(process.platform !== 'linux')('workspace directory verification', () => {
  const relativeDirectory = 'parent/nested';
  let fixture: string;
  let rootPath: string;
  let directory: string;
  let outside: string;

  beforeEach(async () => {
    fixture = await mkdtemp(join(tmpdir(), '24h-race-'));
    rootPath = join(fixture, 'repo');
    directory = join(rootPath, relativeDirectory);
    outside = join(fixture, 'unrelated');
    await mkdir(directory, { recursive: true });
    await mkdir(outside);
    await writeFile(join(directory, 'local.txt'), 'local');
  });

  afterEach(async () => {
    vi.resetAllMocks();
    await rm(fixture, { recursive: true, force: true });
  });

  async function addDirectoryAndLink() {
    await mkdir(join(directory, 'child'));
    await symlink('missing', join(directory, 'dangling'), 'file');
  }

  function list(limit?: number) {
    return listWorkspaceFiles({ workspaceId: 'work', rootPath }, relativeDirectory, limit);
  }

  it('keeps file, directory and link metadata on the verified FD across an in-root parent rename', async () => {
    await addDirectoryAndLink();
    vi.mocked(readdir).mockImplementationOnce(async (path, options) => {
      expect(Buffer.isBuffer(path)).toBe(true);
      expect(path.toString()).toMatch(/^\/proc\/self\/fd\/\d+$/);
      await rename(join(rootPath, 'parent'), join(rootPath, 'renamed'));
      return fs.readdir(path, options);
    });

    const listing = await list();
    expect(listing.entries).toMatchObject([
      { name: 'child', path: `${relativeDirectory}/child`, kind: 'directory', modifiedAt: expect.any(String) },
      { name: 'dangling', path: `${relativeDirectory}/dangling`, kind: 'symlink', isSymlink: true },
      { name: 'local.txt', path: `${relativeDirectory}/local.txt`, kind: 'file', sizeBytes: 5 },
    ]);
    const fdPath = vi.mocked(readdir).mock.calls[0]![0];
    expect(vi.mocked(lstat).mock.calls.map(([path]) => path)).toEqual(
      listing.entries.map(({ name }) => Buffer.from(`${fdPath}/${name}`)),
    );
    expect(vi.mocked(readlink).mock.calls.map(([path]) => path)).toEqual([fdPath, fdPath]);
  });

  it('discards all entries if the opened directory’s parent moves outside the verified root', async () => {
    await addDirectoryAndLink();
    vi.mocked(readdir).mockImplementationOnce(async (path, options) => {
      await rename(join(rootPath, 'parent'), join(outside, 'moved'));
      return fs.readdir(path, options);
    });

    await expect(list()).rejects.toMatchObject({
      statusCode: 403, code: 'PATH_OUTSIDE_WORKSPACE', message: 'The path points outside the workspace.',
    });
  });

  it.each(['darwin', 'win32'] as const)(
    'lists directories on %s via pre/post named-target verification without open(O_DIRECTORY) and blocks mid-scan swaps',
    async (os) => {
      vi.mocked(platform).mockReturnValue(os);

      const listing = await list();
      expect(listing.entries).toMatchObject([
        { name: 'local.txt', path: `${relativeDirectory}/local.txt`, kind: 'file', sizeBytes: 5 },
      ]);
      expect(open).not.toHaveBeenCalled();
      expect(readlink).not.toHaveBeenCalled();
      expect(readdir).toHaveBeenCalledTimes(1);

      // Mid-enumeration swap to another directory (different inode) must be rejected by post verifyNamedTarget
      const replacementDir = join(rootPath, 'replacement');
      await mkdir(replacementDir);
      await writeFile(join(replacementDir, 'other.txt'), 'other');
      vi.mocked(readdir).mockImplementationOnce(async (path, options) => {
        const result = await fs.readdir(path, options);
        await rename(directory, join(rootPath, 'moved-away'));
        await rename(replacementDir, directory);
        return result;
      });

      await expect(list()).rejects.toMatchObject({ statusCode: 403, code: 'PATH_UNVERIFIED' });
      expect(open).not.toHaveBeenCalled();
      expect(readlink).not.toHaveBeenCalled();
    },
  );

  it.each(['ENOENT', 'EACCES'])('refuses directory enumeration when procfs readlink fails with %s', async (code) => {
    vi.mocked(readlink).mockRejectedValueOnce(fsError(code, 'readlink'));

    await expect(list()).rejects.toMatchObject({ statusCode: 403, code: 'PATH_UNVERIFIED' });
    expect(readdir).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalled();
  });

  it('discards the result if procfs stops verifying the FD before the response', async () => {
    vi.mocked(readlink).mockImplementationOnce(fs.readlink).mockRejectedValueOnce(fsError('ENOENT', 'readlink'));

    await expect(list()).rejects.toMatchObject({ statusCode: 403, code: 'PATH_UNVERIFIED' });
    expect(readdir).toHaveBeenCalledTimes(1);
  });

  it('refuses a directory whose opened handle does not match the resolved identity', async () => {
    const otherDirectory = join(rootPath, 'other');
    await mkdir(otherDirectory);
    vi.mocked(open).mockImplementationOnce((_path, flags) => fs.open(otherDirectory, flags));

    await expect(list()).rejects.toMatchObject({ statusCode: 403, code: 'PATH_UNVERIFIED' });
    expect(readdir).not.toHaveBeenCalled();
  });

  it.each(['darwin', 'win32'] as const)('keeps verified file previews available on %s', async (os) => {
    vi.mocked(platform).mockReturnValue(os);
    const scope = { workspaceId: 'work', rootPath };
    const path = `${relativeDirectory}/local.txt`;
    expect(await readWorkspaceFileContent(scope, path)).toMatchObject({ path, content: 'local' });
    const replacement = join(rootPath, 'other.txt');
    await writeFile(replacement, 'different file');
    vi.mocked(open).mockImplementationOnce((_path, flags) => fs.open(replacement, flags));

    await expect(readWorkspaceFileContent(scope, path)).rejects.toMatchObject({ statusCode: 403, code: 'PATH_UNVERIFIED' });
    expect(readlink).not.toHaveBeenCalled();
  });

  it('skips unavailable or changed entries and computes truncation from verified children', async () => {
    const unavailable: Record<string, string> = {
      'a-denied.txt': 'EACCES', 'b-denied.txt': 'EPERM', 'c-disappeared.txt': 'ENOENT',
    };
    const changed = 'd-changed.txt';
    const later = join(directory, 'z-later.txt');
    for (const name of [...Object.keys(unavailable), changed]) await writeFile(join(directory, name), name);
    await writeFile(later, 'later');
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      const name = basename(path.toString());
      const code = unavailable[name];
      if (code) throw fsError(code, 'lstat');
      return fs.lstat(name === changed ? directory : path, options);
    });

    expect(await list(1)).toMatchObject({ truncated: true, entries: [{ name: 'local.txt', sizeBytes: 5 }] });
    await rm(later);
    expect(await list(1)).toMatchObject({ truncated: false, entries: [{ name: 'local.txt', sizeBytes: 5 }] });
  });

  it('isolates a failed lookup of an unknown dirent type on the same FD', async () => {
    await addDirectoryAndLink();
    await writeFile(join(directory, 'a-blocked.txt'), 'blocked');
    vi.mocked(readdir).mockRejectedValueOnce(fsError('EACCES', 'lstat'));
    vi.mocked(lstat).mockImplementation(async (path, options) => {
      if (basename(path.toString()) === 'a-blocked.txt') throw fsError('EACCES', 'lstat');
      return fs.lstat(path, options);
    });

    expect(await list(2)).toMatchObject({
      truncated: true, entries: [{ name: 'child', kind: 'directory' }, { name: 'dangling', kind: 'symlink' }],
    });
    const bindings = vi.mocked(readdir).mock.calls.map(([path]) => path);
    expect(bindings).toHaveLength(2);
    expect(bindings[0]).toEqual(bindings[1]);
  });
});
