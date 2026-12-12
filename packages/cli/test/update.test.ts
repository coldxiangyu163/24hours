import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import semver from 'semver';
import { APP_VERSION } from '@24hours/shared';
import { runCli } from '../src/index.js';

const repo = 'coldxiangyu163/24hours';
const releaseRoot = `https://github.com/${repo}/releases`;
const apiRoot = `https://api.github.com/repos/${repo}/releases`;
const version = '1.2.3';
const downloadRoot = `${releaseRoot}/download/v${version}`;
const artifactBody = 'verified release artifact\n';
const digest = createHash('sha256').update(artifactBody).digest('hex');

function mockRequests(routes: Record<string, () => Response> = {}) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    const respond = routes[url];
    if (!respond) throw new Error(`Unexpected request: ${url}`);
    return respond();
  });
}

function releaseMetadata(tag: string, assets: string[]): Response {
  return new Response(JSON.stringify({ tag_name: tag, assets: assets.map(name => ({ name })) }));
}

function downloadRequests(asset: string) {
  return mockRequests({
    [`${downloadRoot}/SHA256SUMS.txt`]: () => new Response(`${digest.toUpperCase()} *${asset}\r\n`),
    [`${downloadRoot}/${asset}`]: () => new Response(artifactBody),
  });
}

// Run the real built CLI from the standalone packaged layout, without a monorepo or daemon.
describe('24h update', () => {
  let runtimeRoot: string;
  let caseDir: string;
  let homeDir: string;
  let packagedRunCli: typeof runCli;

  beforeAll(() => {
    runtimeRoot = mkdtempSync(join(tmpdir(), '24h-update-runtime-'));
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const sourceCli = join(repoRoot, 'packages', 'cli');
    const resourcesCli = join(runtimeRoot, 'resources', 'cli');
    const shared = join(resourcesCli, 'node_modules', '@24hours', 'shared');
    mkdirSync(shared, { recursive: true });
    cpSync(join(sourceCli, 'package.json'), join(resourcesCli, 'package.json'));
    cpSync(join(sourceCli, 'dist'), join(resourcesCli, 'dist'), { recursive: true });
    cpSync(join(repoRoot, 'packages', 'shared', 'package.json'), join(shared, 'package.json'));
    cpSync(join(repoRoot, 'packages', 'shared', 'dist'), join(shared, 'dist'), { recursive: true });
    cpSync(realpathSync(join(sourceCli, 'node_modules', 'semver')), join(resourcesCli, 'node_modules', 'semver'), { recursive: true });
    const runtime: { runCli: typeof runCli } = createRequire(import.meta.url)(join(resourcesCli, 'dist', 'index.js'));
    packagedRunCli = runtime.runCli;
  });

  afterAll(() => rmSync(runtimeRoot, { recursive: true, force: true }));
  beforeEach(() => {
    caseDir = mkdtempSync(join(runtimeRoot, 'case-'));
    homeDir = join(caseDir, 'home');
  });
  afterEach(() => rmSync(caseDir, { recursive: true, force: true }));

  async function execute(args: string[], options: {
    env?: NodeJS.ProcessEnv;
    request?: ReturnType<typeof mockRequests>;
    source?: boolean;
  } = {}) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const request = options.request ?? mockRequests();
    const runner = options.source ? runCli : packagedRunCli;
    const code = await runner(['update', ...args], {
      cwd: caseDir,
      env: {
        HOME: homeDir,
        USERPROFILE: homeDir,
        TWENTYFOUR_INSTALL_OS: 'linux',
        TWENTYFOUR_INSTALL_ARCH: 'x64',
        TWENTYFOUR_API_URL: 'http://127.0.0.1:1',
        TWENTYFOUR_AUTH_TOKEN: 'fixture-daemon-token',
        ...options.env,
      },
      fetchImpl: request,
      stdout: line => stdout.push(line),
      stderr: line => stderr.push(line),
    });
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n'), request };
  }

  it.each([
    ['linux', 'x64', '', 'linux', 'x64', 'AppImage', 'x86_64'],
    ['linux', 'amd64', 'deb', 'linux', 'x64', 'deb', 'amd64'],
    ['linux', 'aarch64', 'appimage', 'linux', 'arm64', 'AppImage', 'arm64'],
    ['linux', 'arm64', 'deb', 'linux', 'arm64', 'deb', 'arm64'],
    ['darwin', 'arm64', '', 'mac', 'arm64', 'dmg', 'arm64'],
    ['macos', 'x86_64', 'dmg', 'mac', 'x64', 'dmg', 'x64'],
    ['mac', 'arm64', 'zip', 'mac', 'arm64', 'zip', 'arm64'],
    ['osx', 'x64', 'zip', 'mac', 'x64', 'zip', 'x64'],
    ['win32', 'AMD64', '', 'win', 'x64', 'exe', 'x64'],
    ['windows', 'x86_64', 'nsis', 'win', 'x64', 'exe', 'x64'],
    ['win', 'x64', 'zip', 'win', 'x64', 'zip', 'x64'],
  ] as const)('resolves %s/%s/%s using installer naming and defaults', async (rawOS, rawArch, rawFormat, os, arch, format, assetArch) => {
    const result = await execute(['--dry-run', '--version', `v${version}`, '--json'], {
      env: { TWENTYFOUR_INSTALL_OS: rawOS, TWENTYFOUR_INSTALL_ARCH: rawArch, TWENTYFOUR_FORMAT: rawFormat },
    });
    expect(result.code, result.stderr).toBe(0);
    const assetName = `24hours-${version}-${os}-${assetArch}.${format}`;
    const installDir = format === 'AppImage' ? join(homeDir, '.local', 'bin') : join(homeDir, 'Downloads');
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'dry-run', currentVersion: APP_VERSION, targetVersion: version, os, arch, format, assetArch,
      tag: `v${version}`, assetName, installDir, sourceCheckout: false, verifyChecksum: true,
      downloadUrl: `${downloadRoot}/${assetName}`, checksumsUrl: `${downloadRoot}/SHA256SUMS.txt`,
    });
    expect(result.request).not.toHaveBeenCalled();
    expect(existsSync(installDir)).toBe(false);
  });

  it('honors environment variables and explicit options, and previews latest without the network', async () => {
    const env = {
      TWENTYFOUR_REPO: 'acme/releases', TWENTYFOUR_VERSION: 'v2.3.4', TWENTYFOUR_FORMAT: 'deb',
      TWENTYFOUR_INSTALL_DIR: 'env-dir', TWENTYFOUR_INSTALL_ARCH: 'amd64',
    };
    const fromEnv = await execute(['--dry-run', '--json'], { env });
    expect(JSON.parse(fromEnv.stdout)).toMatchObject({
      repo: 'acme/releases', targetVersion: '2.3.4', format: 'deb', installDir: join(caseDir, 'env-dir'),
      assetName: '24hours-2.3.4-linux-amd64.deb',
    });
    const explicit = await execute(['--dry-run', '--version=latest', '--repo', 'other/project', '--format=AppImage', '--install-dir', 'chosen', '--no-verify', '--json'], { env });
    expect(JSON.parse(explicit.stdout)).toMatchObject({
      repo: 'other/project', targetVersion: null, updateAvailable: null, tag: 'latest', format: 'AppImage',
      installDir: join(caseDir, 'chosen'), verifyChecksum: false,
      assetName: '24hours-<version>-linux-x86_64.AppImage',
      releaseApiUrl: 'https://api.github.com/repos/other/project/releases/latest',
      downloadUrl: 'https://github.com/other/project/releases/download/<tag>/24hours-<version>-linux-x86_64.AppImage',
      checksumsUrl: 'https://github.com/other/project/releases/latest/download/SHA256SUMS.txt',
    });
    expect(fromEnv.request).not.toHaveBeenCalled();
    expect(explicit.request).not.toHaveBeenCalled();
  });

  it.each([
    ['latest', `${semver.major(APP_VERSION)}.${semver.minor(APP_VERSION) + 10}.0`, true],
    [APP_VERSION, APP_VERSION, false],
    [`${APP_VERSION}-rc.1`, `${APP_VERSION}-rc.1`, false],
  ] as const)('checks %s with semver and only fetches release metadata', async (requested, target, available) => {
    const apiUrl = `${apiRoot}/${requested === 'latest' ? 'latest' : `tags/v${requested}`}`;
    const asset = `24hours-${target}-linux-x86_64.AppImage`;
    const request = mockRequests({ [apiUrl]: () => releaseMetadata(`v${target}`, [asset, 'SHA256SUMS.txt']) });
    const result = await execute(['--check', '--version', requested, '--json'], { request, source: true });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'checked', currentVersion: APP_VERSION, targetVersion: target, updateAvailable: available,
      sourceCheckout: true, releaseUrl: `${releaseRoot}/tag/v${target}`, assetName: asset,
      assetAvailable: true, checksumsAvailable: true,
    });
    expect(request).toHaveBeenCalledExactlyOnceWith(apiUrl, expect.objectContaining({
      headers: { Accept: 'application/vnd.github+json' },
    }));
    expect(existsSync(homeDir)).toBe(false);
  });

  it('reports a missing matching release asset and invalid release tags', async () => {
    const newer = semver.inc(APP_VERSION, 'major')!;
    const missing = mockRequests({ [`${apiRoot}/latest`]: () => releaseMetadata(`v${newer}`, ['SHA256SUMS.txt']) });
    const checked = await execute(['--check', '--json'], { request: missing });
    expect(checked.code).toBe(0);
    expect(JSON.parse(checked.stdout)).toMatchObject({ assetAvailable: false, checksumsAvailable: true });
    const blocked = await execute([], { request: missing });
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain('has no asset');
    expect(existsSync(homeDir)).toBe(false);
    const invalid = mockRequests({ [`${apiRoot}/latest`]: () => releaseMetadata('../invalid-tag', []) });
    const failed = await execute(['--check'], { request: invalid });
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain('invalid or unexpected release tag');
  });

  it.each([
    [['--repo', 'https://github.com/acme/project'], {}, 'Invalid --repo'],
    [['--repo', 'owner/..'], {}, 'Invalid --repo'],
    [['--repo', 'owner/repo\n'], {}, 'Invalid --repo'],
    [['--version', 'v1.2'], {}, 'Invalid --version'],
    [['--version', '1.2.3-01'], {}, 'Invalid --version'],
    [['--version', '1.2.3+build'], {}, 'Invalid --version'],
    [['--version', '--json'], {}, 'requires a value'],
    [['--install-dir', '--json'], {}, 'requires a value'],
    [['--format='], {}, 'requires a value'],
    [['--install-dir', 'bad\0path'], {}, 'Invalid --install-dir'],
    [['--format', 'dmg'], {}, 'Unsupported format'],
    [[], { TWENTYFOUR_INSTALL_OS: 'freebsd' }, 'Unsupported OS'],
    [[], { TWENTYFOUR_INSTALL_ARCH: 'ia32' }, 'Unsupported architecture'],
    [[], { TWENTYFOUR_INSTALL_OS: 'win32', TWENTYFOUR_INSTALL_ARCH: 'arm64' }, 'Unsupported Windows architecture'],
    [['--force'], {}, 'Unknown update option'],
    [['unexpected'], {}, 'Unexpected update argument'],
    [['--check', '--dry-run'], {}, 'Use either'],
  ] as const)('rejects invalid arguments %j with %j', async (args, env, message) => {
    const result = await execute([...args], { env });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(result.request).not.toHaveBeenCalled();
    expect(existsSync(homeDir)).toBe(false);
  });

  it('refuses source-checkout upgrades even when APPIMAGE is inherited and allows a preview', async () => {
    const args = ['--version', version, '--install-dir', 'chosen'];
    const env = { APPIMAGE: '/fixture/old.AppImage' };
    const blocked = await execute(args, { source: true, env });
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain('git pull && pnpm build');
    expect(blocked.request).not.toHaveBeenCalled();
    expect(existsSync(join(caseDir, 'chosen'))).toBe(false);
    const preview = await execute([...args, '--dry-run'], { source: true, env });
    expect(preview.code).toBe(0);
    expect(preview.stdout).toContain('git pull && pnpm build');
    expect(preview.request).not.toHaveBeenCalled();
  });

  it('does not download anything when latest is already installed', async () => {
    const request = mockRequests({ [`${apiRoot}/latest`]: () => releaseMetadata(`v${APP_VERSION}`, []) });
    const result = await execute(['--json'], { request });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'up-to-date', updateAvailable: false });
    expect(request).toHaveBeenCalledTimes(1);
    expect(existsSync(homeDir)).toBe(false);
  });

  it('downloads a newer latest release with its matching checksum', async () => {
    const newer = semver.inc(APP_VERSION, 'major')!;
    const asset = `24hours-${newer}-linux-amd64.deb`;
    const base = `${releaseRoot}/download/v${newer}`;
    const request = mockRequests({
      [`${apiRoot}/latest`]: () => releaseMetadata(`v${newer}`, [asset, 'SHA256SUMS.txt']),
      [`${base}/SHA256SUMS.txt`]: () => new Response(`${digest}  ${asset}`),
      [`${base}/${asset}`]: () => new Response(artifactBody),
    });
    const result = await execute(['--format', 'deb', '--json'], { request });
    expect(result.code, result.stderr).toBe(0);
    const data = JSON.parse(result.stdout);
    expect(data).toMatchObject({ status: 'downloaded', targetVersion: newer, updateAvailable: true, checksumVerified: true });
    expect(readFileSync(data.assetPath, 'utf8')).toBe(artifactBody);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.skipIf(process.platform === 'win32')('verifies and atomically replaces an AppImage and the existing launcher', async () => {
    const installDir = join(caseDir, 'install');
    mkdirSync(installDir);
    const oldPath = join(installDir, '24hours-0.1.0-linux-x86_64.AppImage');
    const asset = `24hours-${version}-linux-x86_64.AppImage`;
    const assetPath = join(installDir, asset);
    const launcher = join(installDir, '24hours');
    writeFileSync(oldPath, 'old version');
    writeFileSync(assetPath, 'previous download');
    symlinkSync(basename(oldPath), launcher);
    const login = join(homeDir, '.config', 'autostart', '24hours.desktop');
    mkdirSync(join(homeDir, '.config', 'autostart'), { recursive: true });
    writeFileSync(login, 'Exec=' + oldPath + ' --hidden\n');
    const mismatch = mockRequests({
      [`${downloadRoot}/SHA256SUMS.txt`]: () => new Response(`${'0'.repeat(64)}  ${asset}`),
      [`${downloadRoot}/${asset}`]: () => new Response(artifactBody),
    });
    const failed = await execute(['--version', version, '--install-dir', installDir], { request: mismatch });
    expect(failed.code).toBe(1);
    expect(readFileSync(assetPath, 'utf8')).toBe('previous download');
    expect(readlinkSync(launcher)).toBe(basename(oldPath));
    expect(readdirSync(installDir).sort()).toEqual([basename(oldPath), asset, '24hours'].sort());
    const request = downloadRequests(asset);
    const result = await execute(['--version', version, '--install-dir', installDir, '--json'], { request });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'installed', assetPath, launcherPath: launcher, checksumVerified: true });
    expect(readFileSync(assetPath, 'utf8')).toBe(artifactBody);
    expect(lstatSync(assetPath).mode & 0o111).toBe(0o111);
    expect(lstatSync(launcher).isSymbolicLink()).toBe(true);
    expect(readlinkSync(launcher)).toBe(assetPath);
    expect(readFileSync(launcher, 'utf8')).toBe(artifactBody);
    expect(readFileSync(login, 'utf8')).toBe('Exec=' + assetPath + ' --hidden\n');
    expect(readFileSync(oldPath, 'utf8')).toBe('old version');
    expect(readdirSync(installDir).sort()).toEqual([basename(oldPath), asset, '24hours'].sort());
  });

  it('protects an unrelated regular launcher before downloading', async () => {
    const installDir = join(caseDir, 'install');
    mkdirSync(installDir);
    const launcher = join(installDir, '24hours');
    writeFileSync(launcher, 'user executable');
    const result = await execute(['--version', version, '--install-dir', installDir]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Refusing to overwrite');
    expect(result.request).not.toHaveBeenCalled();
    expect(readFileSync(launcher, 'utf8')).toBe('user executable');
    expect(readdirSync(installDir)).toEqual(['24hours']);
  });

  it.each(['missing manifest', 'missing hash', 'mismatch', 'HTTP failure', 'interrupted download'] as const)(
    'rejects %s and leaves existing artifacts intact with no staged files', async (failure) => {
      const installDir = join(caseDir, 'install');
      mkdirSync(installDir);
      const asset = `24hours-${version}-linux-amd64.deb`;
      const assetPath = join(installDir, asset);
      writeFileSync(assetPath, 'previous package');
      const request = mockRequests({
        [`${downloadRoot}/SHA256SUMS.txt`]: () => {
          if (failure === 'missing manifest') return new Response('', { status: 404 });
          if (failure === 'missing hash') return new Response(`${digest}  other.deb`);
          return new Response(`${failure === 'mismatch' ? '0'.repeat(64) : digest}  ${asset}`);
        },
        [`${downloadRoot}/${asset}`]: () => {
          if (failure === 'HTTP failure') return new Response('', { status: 503 });
          if (failure === 'interrupted download') return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              controller.error(new Error('connection interrupted'));
            },
          }));
          return new Response(artifactBody);
        },
      });
      const result = await execute(['--version', version, '--format', 'deb', '--install-dir', installDir], { request });
      expect(result.code).toBe(1);
      const errors = {
        'missing manifest': 'Unable to download SHA256SUMS.txt', 'missing hash': 'not found in SHA256SUMS.txt',
        mismatch: 'SHA-256 checksum mismatch', 'HTTP failure': 'Asset download failed', 'interrupted download': 'connection interrupted',
      };
      expect(result.stderr).toContain(errors[failure]);
      expect(readFileSync(assetPath, 'utf8')).toBe('previous package');
      expect(readdirSync(installDir)).toEqual([asset]);
    },
  );

  it('allows explicit --no-verify without contacting the checksum endpoint', async () => {
    const asset = `24hours-${version}-linux-amd64.deb`;
    const request = mockRequests({ [`${downloadRoot}/${asset}`]: () => new Response(artifactBody) });
    const result = await execute(['--version', version, '--format', 'deb', '--no-verify', '--json'], { request });
    expect(result.code, result.stderr).toBe(0);
    const data = JSON.parse(result.stdout);
    expect(data).toMatchObject({ status: 'downloaded', verifyChecksum: false, checksumVerified: false });
    expect(data.instructions.join(' ')).toContain('sudo apt install');
    expect(readFileSync(data.assetPath, 'utf8')).toBe(artifactBody);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['mac', 'arm64', 'dmg', 'open '],
    ['mac', 'x64', 'zip', 'ditto -x -k'],
    ['win', 'x64', 'exe', 'Start-Process'],
    ['win', 'x64', 'zip', 'Expand-Archive'],
  ] as const)('downloads %s/%s/%s with platform instructions', async (os, arch, format, guide) => {
    const asset = `24hours-${version}-${os}-${arch}.${format}`;
    const request = downloadRequests(asset);
    const result = await execute(['--version', version, '--format', format, '--json'], {
      env: { TWENTYFOUR_INSTALL_OS: os, TWENTYFOUR_INSTALL_ARCH: arch }, request,
    });
    expect(result.code, result.stderr).toBe(0);
    const data = JSON.parse(result.stdout);
    expect(data).toMatchObject({ status: 'downloaded', checksumVerified: true, assetPath: join(homeDir, 'Downloads', asset) });
    expect(readFileSync(data.assetPath, 'utf8')).toBe(artifactBody);
    expect(data.instructions.join(' ')).toContain(guide);
    if (os === 'mac') expect(data.instructions.join(' ')).toContain('xattr -cr "/Applications/24hours.app"');
    expect(readdirSync(join(homeDir, 'Downloads'))).toEqual([asset]);
  });
});
