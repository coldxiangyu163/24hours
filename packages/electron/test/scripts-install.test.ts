import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const INSTALL_SH = resolve(REPO_ROOT, 'scripts/install.sh');
const INSTALL_PS1 = resolve(REPO_ROOT, 'scripts/install.ps1');
const ELECTRON_BUILDER_YML = resolve(REPO_ROOT, 'electron-builder.yml');

function parseKeyValues(output: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of output.split(/\r?\n/)) {
    const idx = rawLine.indexOf('=');
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim();
    if (/^[A-Z0-9_]+$/.test(key)) {
      result[key] = rawLine.slice(idx + 1).trim();
    }
  }
  return result;
}

const HAS_BASH =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0;

const POWERSHELL_BIN = (() => {
  for (const candidate of process.platform === 'win32' ? ['pwsh', 'powershell.exe'] : ['pwsh']) {
    const res = spawnSync(candidate, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
      encoding: 'utf8',
    });
    if (res.status === 0) return candidate;
  }
  return null;
})();

describe('Release install scripts alignment & offline dry-run', () => {
  it.skipIf(!HAS_BASH || process.platform !== 'linux')('preserves an existing file and installs executable relative launchers offline', () => {
    const cwd = mkdtempSync(resolve(tmpdir(), '24h-install-'));
    try {
      writeFileSync(resolve(cwd, 'curl'), '#!/bin/sh\nwhile [ "$1" != -o ]; do shift; done\nprintf "#!/bin/sh\\necho installed\\n" > "$2"\n', { mode: 0o755 });
      for (const dir of ['./apps', './with spaces', resolve(cwd, 'absolute')]) {
        const run = () => spawnSync('bash', [INSTALL_SH, '--os', 'linux', '--version', '0.1.0', '--install-dir', dir, '--no-verify'], {
          cwd, encoding: 'utf8', env: { HOME: cwd, PATH: cwd + ':' + process.env.PATH },
        });
        const path = resolve(cwd, dir, '24hours');
        expect(run().status).toBe(0);
        expect(run().status).toBe(0);
        expect(spawnSync(path, [], { encoding: 'utf8' }).stdout).toBe('installed\n');
        rmSync(path);
        writeFileSync(path, 'original');
        expect(run().status).not.toBe(0);
        expect(readFileSync(path, 'utf8')).toBe('original');
      }
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it('aligns scripts/install.sh and scripts/install.ps1 with electron-builder.yml artifact names', () => {
    expect(existsSync(INSTALL_SH)).toBe(true);
    expect(existsSync(INSTALL_PS1)).toBe(true);

    const builderYml = readFileSync(ELECTRON_BUILDER_YML, 'utf8');
    expect(builderYml).toContain("artifactName: '${productName}-${version}-linux-${arch}.${ext}'");
    expect(builderYml).toContain("artifactName: '${productName}-${version}-mac-${arch}.${ext}'");
    expect(builderYml).toContain("artifactName: '${productName}-${version}-win-${arch}.${ext}'");

    const sh = readFileSync(INSTALL_SH, 'utf8');
    expect(sh).toContain('DEFAULT_REPO="coldxiangyu163/24hours"');
    expect(sh).toContain('resolve_asset_arch');

    const ps1 = readFileSync(INSTALL_PS1, 'utf8');
    expect(ps1).toContain("'coldxiangyu163/24hours'");
    expect(ps1).toContain('$Version');
    expect(ps1).toContain('$Repo');
    expect(ps1).toContain('$Format');
    expect(ps1).toContain('$InstallDir');
    expect(ps1).toContain('$Arch');
    expect(ps1).toContain('[switch]$DryRun');
    expect(ps1).toContain('TWENTYFOUR_REPO');
    expect(ps1).toContain('24hours-$ResolvedVersion-win-$NormalizedArch.$NormalizedFormat');
    expect(ps1).toContain('SHA256SUMS.txt');
    expect(ps1).toContain('Get-FileHash -Path $AssetPath -Algorithm SHA256');
    expect(ps1).toContain('https://github.com/$NormalizedRepo/releases/download/$Tag/$AssetName');
    expect(ps1).toContain('https://api.github.com/repos/$NormalizedRepo/releases/latest');
    expect(ps1).toContain("^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+$");
    expect(ps1).toContain("Contains('..')");
    expect(ps1).toContain("EndsWith('/.')");
    expect(ps1).toContain('SecurityProtocolType]::Tls12');
    expect(ps1).toContain('win-x64');

    // Balanced braces/parentheses structural sanity check for install.ps1
    const openBraces = (ps1.match(/\{/g) ?? []).length;
    const closeBraces = (ps1.match(/\}/g) ?? []).length;
    expect(openBraces).toBe(closeBraces);
  });

  it.skipIf(!HAS_BASH)(
    'resolves Linux and macOS architectures, formats, URLs, and macOS unlock notice via bash --dry-run offline',
    () => {
      // Syntax check
      const syntax = spawnSync('bash', ['-n', INSTALL_SH], { encoding: 'utf8' });
      expect(syntax.status, syntax.stderr).toBe(0);

      // Run with PATH stripped of curl/wget to prove --dry-run performs zero network calls
      const offlineEnv: NodeJS.ProcessEnv = {
        HOME: '/tmp/24h-install-home',
        PATH: '/usr/bin:/bin',
      };

      // 1. Linux x86_64 default repo & format -> coldxiangyu163/24hours + AppImage (x86_64 asset) + ~/.local/bin
      const linuxDefault = spawnSync(
        'bash',
        [INSTALL_SH, '--version', '0.1.0', '--os', 'Linux', '--arch', 'x86_64', '--dry-run'],
        { encoding: 'utf8', env: offlineEnv },
      );
      expect(linuxDefault.status, linuxDefault.stderr).toBe(0);
      const linuxKv = parseKeyValues(linuxDefault.stdout);
      expect(linuxKv).toMatchObject({
        DRY_RUN: 'true',
        REPO: 'coldxiangyu163/24hours',
        OS: 'linux',
        ARCH: 'x64',
        FORMAT: 'AppImage',
        TAG: 'v0.1.0',
        VERSION: '0.1.0',
        ASSET: '24hours-0.1.0-linux-x86_64.AppImage',
        DOWNLOAD_URL:
          'https://github.com/coldxiangyu163/24hours/releases/download/v0.1.0/24hours-0.1.0-linux-x86_64.AppImage',
        CHECKSUMS_URL:
          'https://github.com/coldxiangyu163/24hours/releases/download/v0.1.0/SHA256SUMS.txt',
        INSTALL_DIR: '/tmp/24h-install-home/.local/bin',
      });
      expect(linuxDefault.stdout).not.toContain('xattr -cr');

      // 1b. Linux x64 + deb -> amd64 asset + ~/Downloads
      const linuxX64Deb = spawnSync(
        'bash',
        [INSTALL_SH, '--version', '0.1.0', '--os', 'linux', '--arch', 'x64', '--format', 'deb', '--dry-run'],
        { encoding: 'utf8', env: offlineEnv },
      );
      expect(linuxX64Deb.status, linuxX64Deb.stderr).toBe(0);
      expect(parseKeyValues(linuxX64Deb.stdout)).toMatchObject({
        DRY_RUN: 'true',
        REPO: 'coldxiangyu163/24hours',
        OS: 'linux',
        ARCH: 'x64',
        FORMAT: 'deb',
        TAG: 'v0.1.0',
        VERSION: '0.1.0',
        ASSET: '24hours-0.1.0-linux-amd64.deb',
        DOWNLOAD_URL:
          'https://github.com/coldxiangyu163/24hours/releases/download/v0.1.0/24hours-0.1.0-linux-amd64.deb',
        CHECKSUMS_URL:
          'https://github.com/coldxiangyu163/24hours/releases/download/v0.1.0/SHA256SUMS.txt',
        INSTALL_DIR: '/tmp/24h-install-home/Downloads',
      });

      // 1c. Linux x64 AppImage latest --dry-run (offline) preserves x86_64 asset arch
      const linuxLatest = spawnSync(
        'bash',
        [INSTALL_SH, '--os', 'linux', '--arch', 'x64', '--format', 'AppImage', '--dry-run'],
        { encoding: 'utf8', env: offlineEnv },
      );
      expect(linuxLatest.status, linuxLatest.stderr).toBe(0);
      expect(parseKeyValues(linuxLatest.stdout)).toMatchObject({
        OS: 'linux',
        ARCH: 'x64',
        FORMAT: 'AppImage',
        TAG: 'latest',
        ASSET: '24hours-<version>-linux-x86_64.AppImage',
        DOWNLOAD_URL:
          'https://github.com/coldxiangyu163/24hours/releases/download/<tag>/24hours-<version>-linux-x86_64.AppImage',
      });

      // 2. Linux arm64 + AppImage -> arm64 asset
      const linuxArmAppImage = spawnSync(
        'bash',
        [INSTALL_SH, '--version', '0.1.0', '--os', 'linux', '--arch', 'arm64', '--format', 'AppImage', '--dry-run'],
        { encoding: 'utf8', env: offlineEnv },
      );
      expect(linuxArmAppImage.status, linuxArmAppImage.stderr).toBe(0);
      expect(parseKeyValues(linuxArmAppImage.stdout)).toMatchObject({
        OS: 'linux',
        ARCH: 'arm64',
        FORMAT: 'AppImage',
        TAG: 'v0.1.0',
        VERSION: '0.1.0',
        ASSET: '24hours-0.1.0-linux-arm64.AppImage',
        DOWNLOAD_URL:
          'https://github.com/coldxiangyu163/24hours/releases/download/v0.1.0/24hours-0.1.0-linux-arm64.AppImage',
        INSTALL_DIR: '/tmp/24h-install-home/.local/bin',
      });

      // 2b. Linux aarch64 + deb via TWENTYFOUR_REPO env -> arm64 asset
      const linuxDeb = spawnSync(
        'bash',
        [INSTALL_SH, '--version', 'v0.2.3-rc.1', '--os', 'linux', '--arch', 'aarch64', '--format', 'deb', '--dry-run'],
        { encoding: 'utf8', env: { ...offlineEnv, TWENTYFOUR_REPO: 'example-org/24hours' } },
      );
      expect(linuxDeb.status, linuxDeb.stderr).toBe(0);
      expect(parseKeyValues(linuxDeb.stdout)).toMatchObject({
        REPO: 'example-org/24hours',
        OS: 'linux',
        ARCH: 'arm64',
        FORMAT: 'deb',
        TAG: 'v0.2.3-rc.1',
        VERSION: '0.2.3-rc.1',
        ASSET: '24hours-0.2.3-rc.1-linux-arm64.deb',
        DOWNLOAD_URL:
          'https://github.com/example-org/24hours/releases/download/v0.2.3-rc.1/24hours-0.2.3-rc.1-linux-arm64.deb',
      });

      // 3. macOS arm64 default -> dmg + unsigned xattr -cr unlock notice
      const macDmg = spawnSync(
        'bash',
        [INSTALL_SH, '--repo', 'acme/24hours', '--version', 'v0.1.0', '--os', 'Darwin', '--arch', 'arm64', '--dry-run'],
        { encoding: 'utf8', env: offlineEnv },
      );
      expect(macDmg.status, macDmg.stderr).toBe(0);
      expect(parseKeyValues(macDmg.stdout)).toMatchObject({
        OS: 'mac',
        ARCH: 'arm64',
        FORMAT: 'dmg',
        ASSET: '24hours-0.1.0-mac-arm64.dmg',
        DOWNLOAD_URL: 'https://github.com/acme/24hours/releases/download/v0.1.0/24hours-0.1.0-mac-arm64.dmg',
        CHECKSUMS_URL: 'https://github.com/acme/24hours/releases/download/v0.1.0/SHA256SUMS.txt',
      });
      expect(macDmg.stdout).toContain('xattr -cr "/Applications/24hours.app"');

      // 4. macOS x64 + zip via env OS/arch injection + latest --dry-run (offline)
      const macZipLatest = spawnSync(
        'bash',
        [INSTALL_SH, '--repo', 'acme/24hours', '--format', 'zip', '--dry-run'],
        {
          encoding: 'utf8',
          env: {
            ...offlineEnv,
            TWENTYFOUR_INSTALL_OS: 'macos',
            TWENTYFOUR_INSTALL_ARCH: 'amd64',
          },
        },
      );
      expect(macZipLatest.status, macZipLatest.stderr).toBe(0);
      expect(parseKeyValues(macZipLatest.stdout)).toMatchObject({
        OS: 'mac',
        ARCH: 'x64',
        FORMAT: 'zip',
        TAG: 'latest',
        ASSET: '24hours-<version>-mac-x64.zip',
        DOWNLOAD_URL:
          'https://github.com/acme/24hours/releases/download/<tag>/24hours-<version>-mac-x64.zip',
        CHECKSUMS_URL: 'https://github.com/acme/24hours/releases/latest/download/SHA256SUMS.txt',
        RELEASE_API_URL: 'https://api.github.com/repos/acme/24hours/releases/latest',
      });
      expect(macZipLatest.stdout).toContain('xattr -cr');

      // 5. Validation failures: bad repo, bad version, mismatched OS/format, bad arch
      for (const badArgs of [
        ['--repo', '../evil', '--dry-run'],
        ['--version', 'not-a-semver', '--dry-run'],
        ['--os', 'linux', '--arch', 'x64', '--format', 'dmg', '--dry-run'],
        ['--os', 'mac', '--arch', 'arm64', '--format', 'deb', '--dry-run'],
        ['--os', 'linux', '--arch', 'riscv64', '--dry-run'],
      ]) {
        const res = spawnSync('bash', [INSTALL_SH, ...badArgs], {
          encoding: 'utf8',
          env: offlineEnv,
        });
        expect(res.status, `Expected failure for ${badArgs.join(' ')}`).not.toBe(0);
      }
    },
  );

  it.skipIf(!POWERSHELL_BIN)(
    'resolves Windows x64 exe/zip URLs and rejects invalid inputs via PowerShell -DryRun offline',
    () => {
      const exeRun = spawnSync(
        POWERSHELL_BIN!,
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          INSTALL_PS1,
          '-Version',
          'v0.1.0',
          '-Arch',
          'AMD64',
          '-Format',
          'nsis',
          '-DryRun',
        ],
        { encoding: 'utf8', env: { ...process.env, TWENTYFOUR_REPO: '' } },
      );
      expect(exeRun.status, exeRun.stderr).toBe(0);
      expect(parseKeyValues(exeRun.stdout)).toMatchObject({
        DRY_RUN: 'true',
        REPO: 'coldxiangyu163/24hours',
        OS: 'win',
        ARCH: 'x64',
        FORMAT: 'exe',
        TAG: 'v0.1.0',
        VERSION: '0.1.0',
        ASSET: '24hours-0.1.0-win-x64.exe',
        DOWNLOAD_URL:
          'https://github.com/coldxiangyu163/24hours/releases/download/v0.1.0/24hours-0.1.0-win-x64.exe',
        CHECKSUMS_URL:
          'https://github.com/coldxiangyu163/24hours/releases/download/v0.1.0/SHA256SUMS.txt',
      });

      const zipRun = spawnSync(
        POWERSHELL_BIN!,
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          INSTALL_PS1,
          '-Version',
          '0.2.0',
          '-Arch',
          'x64',
          '-Format',
          'zip',
          '-DryRun',
        ],
        { encoding: 'utf8', env: { ...process.env, TWENTYFOUR_REPO: 'example-org/24hours' } },
      );
      expect(zipRun.status, zipRun.stderr).toBe(0);
      expect(parseKeyValues(zipRun.stdout)).toMatchObject({
        REPO: 'example-org/24hours',
        ARCH: 'x64',
        FORMAT: 'zip',
        ASSET: '24hours-0.2.0-win-x64.zip',
        DOWNLOAD_URL: 'https://github.com/example-org/24hours/releases/download/v0.2.0/24hours-0.2.0-win-x64.zip',
      });

      const badArch = spawnSync(
        POWERSHELL_BIN!,
        ['-NoProfile', '-NonInteractive', '-File', INSTALL_PS1, '-Arch', 'arm64', '-DryRun'],
        { encoding: 'utf8' },
      );
      expect(badArch.status).not.toBe(0);
    },
  );
});
