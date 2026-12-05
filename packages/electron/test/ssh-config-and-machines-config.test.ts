import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => tmpdir()),
  },
  screen: {
    getAllDisplays: vi.fn(() => []),
    getPrimaryDisplay: vi.fn(() => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } })),
  },
}));

import {
  DEFAULT_DESKTOP_CONFIG,
  MIGRATED_REMOTE_MACHINE_ID,
  loadDesktopConfig,
  normalizeMachineSaveInput,
  removeMachineFromConfig,
  saveDesktopConfig,
  syncConfigWithLegacyDaemonTarget,
  upsertMachineInConfig,
  validateHttpMachineUrl,
  validateMachinePort,
  validateSshTarget,
} from '../src/main/config.js';
import {
  MAX_SSH_INCLUDE_DEPTH,
  detectOpenSshBinary,
  discoverSshConfigHosts,
  discoverSshEnvironment,
} from '../src/main/sshConfig.js';
import { LOCAL_MACHINE_ID } from '../src/shared/ipc.js';

describe('Machine config persistence, strict validation, and legacy migration', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), '24h-machines-cfg-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates sshTarget strictly against option/shell/control injection while allowing legitimate aliases and user@host forms', () => {
    for (const valid of [
      'gpu-box',
      'dev_node.internal',
      'alice@10.0.0.8',
      'ops+ci@build.example.com',
      'alice@2001:db8::1',
      'alice@corp.example@bastion.internal',
    ]) {
      expect(validateSshTarget(valid)).toBe(valid);
    }

    for (const invalid of [
      '',
      '   ',
      '-oProxyCommand=id',
      '--help',
      'alice@-oProxyCommand=id',
      'host with spaces',
      'host\nid',
      'host\rid',
      'host\x00id',
      'host;rm -rf /',
      'host|cat',
      'host&&id',
      'host$(whoami)',
      'host`id`',
      '"host"',
      "'host'",
      'host/path',
      'host=val',
      'user@',
      '@host',
      'a'.repeat(256),
    ]) {
      expect(() => validateSshTarget(invalid), `expected rejection for: ${JSON.stringify(invalid)}`).toThrow();
    }
  });

  it('validates sshPort, remotePort (default 24042), HTTP URLs, and forbids modifying or removing built-in local', () => {
    expect(validateMachinePort(22, 'SSH port')).toBe(22);
    expect(validateMachinePort('24042', 'Remote port')).toBe(24042);
    for (const badPort of [0, -1, 65536, 22.5, '22a', '', Number.NaN, null]) {
      expect(() => validateMachinePort(badPort, 'Port')).toThrow();
    }

    expect(validateHttpMachineUrl('https://remote.example.com:8443///')).toBe(
      'https://remote.example.com:8443',
    );
    expect(validateHttpMachineUrl('http://10.0.0.5:24042/')).toBe('http://10.0.0.5:24042');
    for (const badUrl of ['', 'ftp://host:21', 'file:///etc/passwd', 'http://bad host:24042', 'not-a-url']) {
      expect(() => validateHttpMachineUrl(badUrl)).toThrow();
    }

    const sshDefaultPort = normalizeMachineSaveInput({
      name: 'GPU Box',
      kind: 'ssh',
      sshTarget: 'gpu-box',
    });
    expect(sshDefaultPort.kind).toBe('ssh');
    if (sshDefaultPort.kind === 'ssh') {
      expect(sshDefaultPort.remotePort).toBe(24042);
      expect(sshDefaultPort.sshPort).toBeUndefined();
      expect(sshDefaultPort.authToken).toBeUndefined();
    }

    expect(() =>
      normalizeMachineSaveInput({
        id: LOCAL_MACHINE_ID,
        name: 'Hijack',
        kind: 'http',
        url: 'http://10.0.0.9:24042',
      }),
    ).toThrow(/built-in local/i);
    expect(() =>
      normalizeMachineSaveInput({
        name: 'Hijack Local Kind',
        kind: 'local',
      } as never),
    ).toThrow(/built-in local/i);
    expect(() => removeMachineFromConfig(structuredClone(DEFAULT_DESKTOP_CONFIG), LOCAL_MACHINE_ID)).toThrow(
      /built-in local/i,
    );
  });

  it('losslessly migrates legacy desktop-config.json remote daemon URL into an active HTTP machine without leaking token to local', () => {
    const configPath = join(tempDir, 'desktop-config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        daemon: {
          mode: 'remote',
          url: 'http://10.0.0.42:24042///',
          authToken: 'remote-secret-token',
          host: '127.0.0.1',
          port: 24042,
        },
        window: { width: 1280, height: 800, isMaximized: false },
      }),
      'utf8',
    );

    const migrated = loadDesktopConfig(configPath);
    expect(migrated.activeMachineId).toBe(MIGRATED_REMOTE_MACHINE_ID);
    expect(migrated.machines).toHaveLength(2);
    expect(migrated.machines[0]).toMatchObject({
      id: LOCAL_MACHINE_ID,
      kind: 'local',
      host: '127.0.0.1',
      port: 24042,
    });
    expect(migrated.machines[0]!.authToken).toBeUndefined();
    expect(migrated.machines[1]).toMatchObject({
      id: MIGRATED_REMOTE_MACHINE_ID,
      kind: 'http',
      name: '10.0.0.42:24042',
      url: 'http://10.0.0.42:24042',
      authToken: 'remote-secret-token',
    });

    // Save with 0o600 and verify removing the migrated active machine returns cleanly to local
    saveDesktopConfig(migrated, configPath);
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }

    const removed = removeMachineFromConfig(migrated, MIGRATED_REMOTE_MACHINE_ID);
    expect(removed.wasActive).toBe(true);
    expect(removed.config.activeMachineId).toBe(LOCAL_MACHINE_ID);
    expect(removed.config.machines).toHaveLength(1);
    expect(removed.config.daemon.mode).toBe('local');
    expect(removed.config.daemon.authToken).toBeUndefined();

    // Once saved with `machines` present, reloading must NOT re-migrate old remote entries
    saveDesktopConfig(removed.config, configPath);
    const reloaded = loadDesktopConfig(configPath);
    expect(reloaded.activeMachineId).toBe(LOCAL_MACHINE_ID);
    expect(reloaded.machines).toHaveLength(1);
  });

  it('upserts SSH/HTTP machines cleanly, detects connectionChanged, and syncs legacy daemon targets', () => {
    const configPath = join(tempDir, 'machines-roundtrip.json');
    let cfg = structuredClone(DEFAULT_DESKTOP_CONFIG);

    const added = upsertMachineInConfig(cfg, {
      name: 'Prod GPU',
      kind: 'ssh',
      sshTarget: 'dev@gpu-prod',
      sshPort: 2222,
      remotePort: 24055,
      authToken: 'ssh-host-token',
    });
    expect(added.isNew).toBe(true);
    expect(added.connectionChanged).toBe(true);
    cfg = added.config;

    // Renaming alone does not flag connectionChanged
    const renamed = upsertMachineInConfig(cfg, {
      id: added.machine.id,
      name: 'Prod GPU (Renamed)',
      kind: 'ssh',
      sshTarget: 'dev@gpu-prod',
      sshPort: 2222,
      remotePort: 24055,
      authToken: 'ssh-host-token',
    });
    expect(renamed.isNew).toBe(false);
    expect(renamed.connectionChanged).toBe(false);
    cfg = renamed.config;

    // Persist and verify reload preserves every field
    saveDesktopConfig(cfg, configPath);
    const reloaded = loadDesktopConfig(configPath);
    const reloadedSsh = reloaded.machines.find((m) => m.id === added.machine.id);
    expect(reloadedSsh).toMatchObject({
      name: 'Prod GPU (Renamed)',
      kind: 'ssh',
      sshTarget: 'dev@gpu-prod',
      sshPort: 2222,
      remotePort: 24055,
      authToken: 'ssh-host-token',
    });

    // Legacy setDaemonTarget remote syncs activeMachineId to HTTP machine, then local syncs back to 'local'
    const syncedRemote = syncConfigWithLegacyDaemonTarget(reloaded, {
      mode: 'remote',
      url: 'http://10.20.30.40:24042',
      authToken: 'http-tok',
      host: '127.0.0.1',
      port: 24042,
    });
    expect(syncedRemote.activeMachineId).not.toBe(LOCAL_MACHINE_ID);
    const syncedHttp = syncedRemote.config.machines.find(
      (m) => m.id === syncedRemote.activeMachineId,
    );
    expect(syncedHttp).toMatchObject({
      kind: 'http',
      url: 'http://10.20.30.40:24042',
      authToken: 'http-tok',
    });

    const syncedLocal = syncConfigWithLegacyDaemonTarget(syncedRemote.config, {
      mode: 'local',
      host: '127.0.0.1',
      port: 24099,
      authToken: 'local-only-tok',
    });
    expect(syncedLocal.activeMachineId).toBe(LOCAL_MACHINE_ID);
    expect(syncedLocal.config.machines[0]).toMatchObject({
      id: LOCAL_MACHINE_ID,
      port: 24099,
      authToken: 'local-only-tok',
    });
  });
});

describe('Cross-platform ~/.ssh/config discovery and OpenSSH binary detection', () => {
  let tempHome: string;
  let sshDir: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), '24h-ssh-discovery-'));
    sshDir = join(tempHome, '.ssh');
    mkdirSync(sshDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
  });

  it('parses named hosts, skips wildcards/negations/Match, deduplicates by first occurrence, and supports safe Include globs', () => {
    const confDir = join(sshDir, 'config.d');
    mkdirSync(confDir, { recursive: true });

    // Outside file that relative Include traversal and symlinks must NEVER read
    writeFileSync(
      join(tempHome, 'outside-secret.conf'),
      'Host leaked-outside\n  HostName 192.0.2.99\n',
      'utf8',
    );
    writeFileSync(
      join(confDir, '01-work.conf'),
      [
        '# Included config file',
        'Host gpu-east *.staging !blocked-box',
        '  HostName=10.10.0.15',
        '  User ubuntu',
        '  Port 2222',
        '',
        'Host gpu-east',
        '  HostName 10.10.0.99',
        '  User ignored-second-user',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(confDir, '02-lab.conf'),
      [
        'Host lab-arm64',
        '  HostName 10.10.0.25',
        '  User dev',
        '  Port 22',
      ].join('\n'),
      'utf8',
    );

    if (process.platform !== 'win32') {
      symlinkSync(join(tempHome, 'outside-secret.conf'), join(confDir, '99-escape.conf'));
    }

    writeFileSync(
      join(sshDir, 'config'),
      [
        'Include ../outside-secret.conf',
        'Include config.d/../../outside-secret.conf',
        'Include config.d/*.conf',
        'Include config.d/missing-optional.conf',
        '',
        'Host *',
        '  User default-wildcard-user',
        '',
        'Host mac-studio ?-temp !excluded',
        '  HostName mac-studio.local',
        '  User ops',
        '  Port 2200',
        '',
        'Match host *.corp',
        '  User match-user',
        '  HostName should-not-bleed.corp',
        '',
        'Host gpu-east',
        '  HostName 10.99.99.99',
      ].join('\n'),
      'utf8',
    );

    const candidates = discoverSshConfigHosts({ homeDir: tempHome, sshDir });
    expect(candidates).toEqual([
      { alias: 'gpu-east', hostName: '10.10.0.15', user: 'ubuntu', port: 2222 },
      { alias: 'lab-arm64', hostName: '10.10.0.25', user: 'dev', port: 22 },
      { alias: 'mac-studio', hostName: 'mac-studio.local', user: 'ops', port: 2200 },
    ]);
  });

  it('guards against cyclic Include references and enforces maximum Include recursion depth of 5', () => {
    const cycleA = join(sshDir, 'a.conf');
    const cycleB = join(sshDir, 'b.conf');
    writeFileSync(cycleA, 'Include b.conf\nHost node-a\n  HostName 10.0.0.1\n', 'utf8');
    writeFileSync(cycleB, 'Include a.conf\nHost node-b\n  HostName 10.0.0.2\n', 'utf8');

    // Depth chain: config (0) -> d1 (1) -> d2 (2) -> d3 (3) -> d4 (4) -> d5 (5) -> d6 (6, skipped!)
    for (let d = 1; d <= MAX_SSH_INCLUDE_DEPTH + 1; d += 1) {
      const nextLine = d <= MAX_SSH_INCLUDE_DEPTH ? `Include d${d + 1}.conf\n` : '';
      writeFileSync(
        join(sshDir, `d${d}.conf`),
        `${nextLine}Host depth-${d}\n  HostName 10.0.1.${d}\n`,
        'utf8',
      );
    }

    writeFileSync(join(sshDir, 'config'), 'Include a.conf\nInclude d1.conf\n', 'utf8');

    const aliases = discoverSshConfigHosts({ homeDir: tempHome, sshDir }).map((c) => c.alias);
    expect(aliases).toContain('node-a');
    expect(aliases).toContain('node-b');
    expect(aliases).toContain('depth-1');
    expect(aliases).toContain('depth-5');
    expect(aliases).not.toContain('depth-6');
  });

  it('strips UTF-8 BOM and unquoted inline # comments while preserving # inside quoted paths', () => {
    const confDir = join(sshDir, 'config.d');
    mkdirSync(confDir, { recursive: true });
    writeFileSync(
      join(confDir, 'team #1.conf'),
      '\uFEFFHost team-node # inline comment after alias\r\n  HostName 10.20.0.8 # internal address\r\n',
      'utf8',
    );
    writeFileSync(
      join(sshDir, 'config'),
      [
        '\uFEFFHost prod-bom # production linux server',
        '  HostName 10.20.0.5 # ipv4 target',
        '  User deploy # service user',
        '  Port 2202 # non-standard ssh port',
        '',
        'Include "config.d/team #1.conf" # quoted hash path with trailing comment',
      ].join('\r\n'),
      'utf8',
    );

    const candidates = discoverSshConfigHosts({ homeDir: tempHome, sshDir });
    expect(candidates).toEqual([
      { alias: 'prod-bom', hostName: '10.20.0.5', user: 'deploy', port: 2202 },
      { alias: 'team-node', hostName: '10.20.0.8' },
    ]);
  });

  it('detects OpenSSH client binary across win32, darwin, and linux PATH and system fallback locations', () => {
    // 1. Windows: prefers PATH ssh.exe, falls back to System32\OpenSSH\ssh.exe
    const winFromPath = detectOpenSshBinary({
      platform: 'win32',
      env: { PATH: '"C:\\Tools\\SSH";C:\\Windows\\System32', SystemRoot: 'C:\\Windows' },
      checkFile: (p) => p === 'C:\\Tools\\SSH\\ssh.exe',
    });
    expect(winFromPath).toEqual({ available: true, path: 'C:\\Tools\\SSH\\ssh.exe' });

    const winFallback = detectOpenSshBinary({
      platform: 'win32',
      env: { PATH: 'C:\\Empty', SystemRoot: 'C:\\Windows' },
      checkFile: (p) => p === 'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
    });
    expect(winFallback).toEqual({
      available: true,
      path: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
    });

    // 2. macOS / Linux: checks PATH first, falls back to /usr/bin/ssh
    for (const posixPlatform of ['linux', 'darwin'] as const) {
      const fromPath = detectOpenSshBinary({
        platform: posixPlatform,
        env: { PATH: '/opt/homebrew/bin:/usr/bin' },
        checkFile: (p) => p === '/opt/homebrew/bin/ssh',
      });
      expect(fromPath).toEqual({ available: true, path: '/opt/homebrew/bin/ssh' });

      const fromUsrBin = detectOpenSshBinary({
        platform: posixPlatform,
        env: { PATH: '/empty/bin' },
        checkFile: (p) => p === '/usr/bin/ssh',
      });
      expect(fromUsrBin).toEqual({ available: true, path: '/usr/bin/ssh' });

      const missing = detectOpenSshBinary({
        platform: posixPlatform,
        env: { PATH: '/empty/bin' },
        checkFile: () => false,
      });
      expect(missing).toEqual({ available: false });
    }

    // 3. Full discovery combines ssh availability + parsed config hosts
    const fakeBinDir = join(tempHome, 'bin');
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeSsh = join(fakeBinDir, 'ssh');
    writeFileSync(fakeSsh, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') {
      chmodSync(fakeSsh, 0o755);
    }
    writeFileSync(join(sshDir, 'config'), 'Host my-dev\n  HostName 10.0.5.5\n', 'utf8');

    const envResult = discoverSshEnvironment({
      platform: 'linux',
      env: { PATH: fakeBinDir },
      homeDir: tempHome,
      sshDir,
    });
    expect(envResult.sshAvailable).toBe(true);
    expect(envResult.sshPath).toBe(fakeSsh);
    expect(envResult.candidates).toEqual([{ alias: 'my-dev', hostName: '10.0.5.5' }]);
  });
});
