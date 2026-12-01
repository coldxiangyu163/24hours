import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  INSTALL_CONFLICT_ERROR_CODE,
  type ApiErrorResponse,
  type CliInstallStatusResponse,
  type InstallCliAndSkillsResponse,
  type InstallConflictDetail,
} from '@24hours/shared';
import { startDaemonServer, type DaemonServerHandle } from '../src/server.js';

describe('Daemon CLI & Agent Skill status / install API', () => {
  const tempDirs: string[] = [];
  const servers: DaemonServerHandle[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function requestJson<T>(
    url: string,
    init: RequestInit = {},
  ): Promise<{ status: number; body: T }> {
    const res = await fetch(url, init);
    const body = (await res.json()) as T;
    return { status: res.status, body };
  }

  it('enforces Bearer auth, keeps GET /api/install/status read-only, and installs cli / skill / both cleanly in isolated temp dirs', async () => {
    const root = makeTempDir('24h-daemon-install-');
    const dataDir = join(root, 'data');
    const homeDir = join(root, 'home');
    const binDir = join(homeDir, '.local', 'bin');
    const claudeSkills = join(homeDir, '.claude', 'skills');
    const codexSkills = join(homeDir, '.codex', 'skills');
    const skillSourceDir = join(root, 'repo', 'skills', '24hours');
    const cliEntry = join(root, 'repo', 'packages', 'cli', 'dist', 'index.js');

    mkdirSync(claudeSkills, { recursive: true });
    mkdirSync(codexSkills, { recursive: true });
    mkdirSync(skillSourceDir, { recursive: true });
    mkdirSync(join(root, 'repo', 'packages', 'cli', 'dist'), { recursive: true });
    writeFileSync(join(skillSourceDir, 'SKILL.md'), '---\nname: 24hours\n---\n# Test Skill\n');
    writeFileSync(cliEntry, '#!/usr/bin/env node\nconsole.log("ok");\n');

    const authToken = 'test-install-secret-token';
    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir,
      authToken,
      cliEntryPath: cliEntry,
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
      installOptions: {
        homeDir,
        binDir,
        pathEnv: '/usr/bin',
        skillSourceDir,
        env: {},
        isElectron: false,
      },
    });
    servers.push(daemon);

    const authHeaders = {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
    };

    // 1. Auth gate rejects unauthenticated GET & POST
    const unauthStatus = await requestJson<ApiErrorResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL_STATUS}`,
    );
    expect(unauthStatus.status).toBe(401);
    expect(unauthStatus.body.error.code).toBe('UNAUTHORIZED');

    const unauthInstall = await requestJson<ApiErrorResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'both' }),
      },
    );
    expect(unauthInstall.status).toBe(401);

    // 2. Authenticated GET /api/install/status is strictly read-only
    const statusRes = await requestJson<CliInstallStatusResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL_STATUS}`,
      { headers: authHeaders },
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.packaged).toBe(false);
    expect(statusRes.body.defaultSkillMode).toBe('symlink');
    expect(statusRes.body.cli.status).toBe('not-installed');
    expect(statusRes.body.cli.target).toBe(join(binDir, '24h'));
    expect(statusRes.body.cli.onPath).toBe(false);
    expect(statusRes.body.skills.map((s) => s.agent)).toEqual(['Claude Code', 'Codex']);
    expect(statusRes.body.skills.every((s) => s.status === 'not-installed')).toBe(true);
    expect(statusRes.body.commands.installCli).toContain('install-bin');
    expect(statusRes.body.commands.installSkill).toContain('skill install');
    expect(statusRes.body.commands.addToPath).toContain(binDir);
    expect(existsSync(join(binDir, '24h'))).toBe(false);
    expect(existsSync(join(claudeSkills, '24hours'))).toBe(false);

    // 3. Invalid payload -> 400 VALIDATION_ERROR
    const invalidRes = await requestJson<ApiErrorResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL}`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ target: 'invalid' }),
      },
    );
    expect(invalidRes.status).toBe(400);
    expect(invalidRes.body.error.code).toBe('VALIDATION_ERROR');

    // 4. Explicit POST /api/install { target: 'cli' }
    const cliInstallRes = await requestJson<InstallCliAndSkillsResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL}`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ target: 'cli' }),
      },
    );
    expect(cliInstallRes.status).toBe(200);
    expect(cliInstallRes.body.ok).toBe(true);
    expect(cliInstallRes.body.cli?.status).toBe('linked');
    expect(cliInstallRes.body.status.cli.status).toBe('installed');
    expect(readlinkSync(join(binDir, '24h'))).toBe(realpathSync(join(dataDir, 'bin', '24h')));
    expect(existsSync(join(claudeSkills, '24hours'))).toBe(false);

    // 5. Explicit POST /api/install { target: 'skill' } installs both detected skill roots
    const skillInstallRes = await requestJson<InstallCliAndSkillsResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL}`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ target: 'skill' }),
      },
    );
    expect(skillInstallRes.status).toBe(200);
    expect(skillInstallRes.body.skill?.entries).toHaveLength(2);
    expect(skillInstallRes.body.status.skills.every((s) => s.status === 'installed')).toBe(true);
    expect(lstatSync(join(claudeSkills, '24hours')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(codexSkills, '24hours')).isSymbolicLink()).toBe(true);
  });

  it('refuses silent conflict overwrite without force (touching zero files) and overwrites cleanly with force: true in packaged mode', async () => {
    const root = makeTempDir('24h-daemon-conflict-');
    const dataDir = join(root, 'data');
    const homeDir = join(root, 'home');
    const binDir = join(homeDir, '.local', 'bin');
    const claudeSkills = join(homeDir, '.claude', 'skills');
    const resourcesDir = join(root, '.mount_24hourTest', 'resources');
    const bundledSkillDir = join(resourcesDir, 'cli', 'skills', '24hours');
    const cliEntry = join(resourcesDir, 'cli', 'dist', 'index.js');

    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(claudeSkills, '24hours'), { recursive: true });
    mkdirSync(bundledSkillDir, { recursive: true });
    mkdirSync(join(resourcesDir, 'cli', 'dist'), { recursive: true });

    writeFileSync(cliEntry, '#!/usr/bin/env node\nconsole.log("packaged");\n');
    writeFileSync(join(bundledSkillDir, 'SKILL.md'), '---\nname: 24hours\n---\n# Bundled\n');

    // Pre-existing conflicting file at ~/.local/bin/24h AND conflicting skill directory
    const existingBin = join(binDir, '24h');
    writeFileSync(existingBin, '#!/bin/sh\necho custom-user-script\n', 'utf8');
    const existingSkillMarker = join(claudeSkills, '24hours', 'custom.txt');
    writeFileSync(existingSkillMarker, 'do-not-overwrite-silently', 'utf8');

    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir,
      cliEntryPath: cliEntry,
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
      installOptions: {
        homeDir,
        binDir,
        pathEnv: `${binDir}:/usr/bin`,
        resourcesPath: resourcesDir,
        isElectron: true,
        execPath: '/opt/24hours/24hours',
        env: {},
      },
    });
    servers.push(daemon);

    // Status reports packaged + copy default + conflict on both CLI and Claude skill
    const statusRes = await requestJson<CliInstallStatusResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL_STATUS}`,
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.packaged).toBe(true);
    expect(statusRes.body.defaultSkillMode).toBe('copy');
    expect(statusRes.body.cli.status).toBe('conflict');
    expect(statusRes.body.skills[0]?.status).toBe('conflict');

    // POST /api/install { target: 'both' } without force -> 409 INSTALL_CONFLICT, zero mutations
    const conflictRes = await requestJson<ApiErrorResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'both' }),
      },
    );
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe(INSTALL_CONFLICT_ERROR_CODE);
    const details = conflictRes.body.error.details as {
      conflicts: InstallConflictDetail[];
      status: CliInstallStatusResponse;
    };
    expect(details.conflicts).toHaveLength(2);
    expect(details.conflicts.map((c) => c.kind).sort()).toEqual(['cli', 'skill']);
    expect(readFileSync(existingBin, 'utf8')).toContain('custom-user-script');
    expect(readFileSync(existingSkillMarker, 'utf8')).toBe('do-not-overwrite-silently');

    // Partial forcePaths only confirms CLI -> still returns 409 with the FULL current conflict set (CLI + skill) and mutates ZERO files
    const partialForceRes = await requestJson<ApiErrorResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'both', forcePaths: [existingBin] }),
      },
    );
    expect(partialForceRes.status).toBe(409);
    expect(partialForceRes.body.error.code).toBe(INSTALL_CONFLICT_ERROR_CODE);
    const partialDetails = partialForceRes.body.error.details as {
      conflicts: InstallConflictDetail[];
    };
    expect(partialDetails.conflicts.map((c) => c.target).sort()).toEqual(
      [existingBin, join(claudeSkills, '24hours')].sort(),
    );
    // Even the confirmed CLI file must remain untouched until all conflicts are confirmed
    expect(readFileSync(existingBin, 'utf8')).toContain('custom-user-script');
    expect(readFileSync(existingSkillMarker, 'utf8')).toBe('do-not-overwrite-silently');

    // Exact forcePaths covering both conflicts overwrites cleanly with durable runtime + stable shim + safe copy
    const forcedRes = await requestJson<InstallCliAndSkillsResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target: 'both',
          forcePaths: [existingBin, join(claudeSkills, '24hours')],
        }),
      },
    );
    expect(forcedRes.status).toBe(200);
    expect(forcedRes.body.ok).toBe(true);
    expect(forcedRes.body.status.cli.status).toBe('installed');
    expect(forcedRes.body.status.skills[0]?.status).toBe('installed');
    expect(forcedRes.body.status.skills[0]?.installedMode).toBe('copy');
    expect(lstatSync(existingBin).isSymbolicLink()).toBe(true);
    expect(readlinkSync(existingBin)).toBe(realpathSync(join(dataDir, 'bin', '24h')));
    expect(readFileSync(join(dataDir, 'bin', '24h'), 'utf8')).toContain(
      'export ELECTRON_RUN_AS_NODE=1',
    );
    expect(readFileSync(join(dataDir, 'bin', '24h'), 'utf8')).toContain(
      join(dataDir, 'cli', 'dist', 'index.js'),
    );
    expect(lstatSync(join(claudeSkills, '24hours')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(claudeSkills, '24hours', 'SKILL.md'), 'utf8')).toContain('# Bundled');
    expect(existsSync(existingSkillMarker)).toBe(false);
  });

  it('pre-checks non-24hours files at <dataDir>/bin/24h.cmd before installing and requires explicit forcePaths confirmation', async () => {
    const root = makeTempDir('24h-daemon-shim-conflict-');
    const dataDir = join(root, 'data');
    const homeDir = join(root, 'home');
    const binDir = join(homeDir, '.local', 'bin');
    const skillSourceDir = join(root, 'repo', 'skills', '24hours');
    const cliEntry = join(root, 'repo', 'packages', 'cli', 'dist', 'index.js');

    mkdirSync(skillSourceDir, { recursive: true });
    mkdirSync(join(root, 'repo', 'packages', 'cli', 'dist'), { recursive: true });
    writeFileSync(join(skillSourceDir, 'SKILL.md'), '---\nname: 24hours\n---\n# Skill\n');
    writeFileSync(cliEntry, '#!/usr/bin/env node\nconsole.log("ok");\n');

    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir,
      cliEntryPath: cliEntry,
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
      installOptions: {
        homeDir,
        binDir,
        pathEnv: `${binDir}:/usr/bin`,
        skillSourceDir,
        env: {},
        isElectron: false,
      },
    });
    servers.push(daemon);

    // Replace <dataDir>/bin/24h.cmd with an unrelated user batch script
    const foreignCmdShim = join(dataDir, 'bin', '24h.cmd');
    writeFileSync(foreignCmdShim, '@echo off\r\necho unrelated-user-batch\r\n', 'utf8');

    const statusRes = await requestJson<CliInstallStatusResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL_STATUS}`,
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.cli.status).toBe('conflict');
    expect(statusRes.body.cli.conflictReason).toContain(foreignCmdShim);

    const conflictRes = await requestJson<ApiErrorResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'cli' }),
      },
    );
    expect(conflictRes.status).toBe(409);
    const details = conflictRes.body.error.details as { conflicts: InstallConflictDetail[] };
    expect(details.conflicts.map((c) => c.target)).toContain(foreignCmdShim);
    expect(readFileSync(foreignCmdShim, 'utf8')).toContain('unrelated-user-batch');
    expect(existsSync(join(binDir, '24h'))).toBe(false);

    const confirmedRes = await requestJson<InstallCliAndSkillsResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'cli', forcePaths: [foreignCmdShim] }),
      },
    );
    expect(confirmedRes.status).toBe(200);
    expect(confirmedRes.body.status.cli.status).toBe('installed');
    expect(readFileSync(foreignCmdShim, 'utf8')).toContain(':: 24hours-cli-shim');
  });

  it('catches explicit copy: false mode-conversion conflict in pre-flight before mutating CLI', async () => {
    const root = makeTempDir('24h-daemon-mode-conv-');
    const dataDir = join(root, 'data');
    const homeDir = join(root, 'home');
    const binDir = join(homeDir, '.local', 'bin');
    const claudeSkills = join(homeDir, '.claude', 'skills');
    const skillSourceDir = join(root, 'repo', 'skills', '24hours');
    const cliEntry = join(root, 'repo', 'packages', 'cli', 'dist', 'index.js');

    mkdirSync(join(claudeSkills, '24hours'), { recursive: true });
    mkdirSync(skillSourceDir, { recursive: true });
    mkdirSync(join(root, 'repo', 'packages', 'cli', 'dist'), { recursive: true });
    const skillText = '---\nname: 24hours\n---\n# Identical Copy\n';
    writeFileSync(join(skillSourceDir, 'SKILL.md'), skillText, 'utf8');
    // Byte-identical copy already exists at ~/.claude/skills/24hours
    writeFileSync(join(claudeSkills, '24hours', 'SKILL.md'), skillText, 'utf8');
    writeFileSync(cliEntry, '#!/usr/bin/env node\nconsole.log("ok");\n');

    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir,
      cliEntryPath: cliEntry,
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
      installOptions: {
        homeDir,
        binDir,
        pathEnv: `${binDir}:/usr/bin`,
        skillSourceDir,
        env: {},
        isElectron: false,
      },
    });
    servers.push(daemon);

    // Default GET status recognizes byte-identical copy as installed
    const statusRes = await requestJson<CliInstallStatusResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL_STATUS}`,
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.skills[0]?.status).toBe('installed');
    expect(statusRes.body.skills[0]?.installedMode).toBe('copy');

    // POST { target: 'both', copy: false } must fail pre-flight with 409 BEFORE touching CLI
    const conflictRes = await requestJson<ApiErrorResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'both', copy: false }),
      },
    );
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe(INSTALL_CONFLICT_ERROR_CODE);
    expect(existsSync(join(binDir, '24h'))).toBe(false);
    expect(lstatSync(join(claudeSkills, '24hours')).isSymbolicLink()).toBe(false);

    // Confirming the skill path converts cleanly to symlink and installs CLI together
    const confirmedRes = await requestJson<InstallCliAndSkillsResponse>(
      `${daemon.url}${API_ROUTES.CLI_INSTALL}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target: 'both',
          copy: false,
          forcePaths: [join(claudeSkills, '24hours')],
        }),
      },
    );
    expect(confirmedRes.status).toBe(200);
    expect(existsSync(join(binDir, '24h'))).toBe(true);
    expect(lstatSync(join(claudeSkills, '24hours')).isSymbolicLink()).toBe(true);
  });
});
