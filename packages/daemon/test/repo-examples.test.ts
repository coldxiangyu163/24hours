import { chmodSync, statSync, symlinkSync, unlinkSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  validateCreatePatrolRequest,
  validateCreateWorkspaceRequest,
} from '@24hours/shared';
import { openDaemonDatabase } from '../src/db.js';
import {
  DaemonStore,
  inspectRepoWorkspaceConfig,
  type RepoWorkspaceFile,
} from '../src/store.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const EXAMPLES_DIR = join(REPO_ROOT, 'examples');

const BLUEPRINTS = [
  {
    slug: 'dual-review-engineering',
    expectedPaneCount: 4,
    expectedReviewMode: 'advisor_synthesizes',
    expectedVerifyCount: 2,
    expectedPatrolCount: 1,
    expectedCustomPaneCommandCount: 0,
  },
  {
    slug: 'lightweight-solo-verify',
    expectedPaneCount: 2,
    expectedReviewMode: 'single',
    expectedVerifyCount: 1,
    expectedPatrolCount: 0,
    expectedCustomPaneCommandCount: 0,
  },
  {
    slug: 'editorial-content-review',
    expectedPaneCount: 4,
    expectedReviewMode: 'advisor_synthesizes',
    expectedVerifyCount: 0,
    expectedPatrolCount: 0,
    expectedCustomPaneCommandCount: 4,
  },
] as const;

const tempDirs: string[] = [];

function createTempRepoWithConfig(rawJson: string): string {
  const dir = mkdtempSync(join(tmpdir(), '24h-example-bp-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, '.24hours'), { recursive: true });
  writeFileSync(join(dir, '.24hours', 'workspace.json'), rawJson, 'utf8');
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('examples/ declarative .24hours/workspace.json blueprints', () => {
  it.each(['[1]', '{broken'])('preserves invalid configuration %s across edits', raw => {
    const repoPath = createTempRepoWithConfig(raw);
    const { path, error } = inspectRepoWorkspaceConfig(repoPath);
    expect(error).toContain(path);
    const db = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(db);
      const ws = store.createWorkspace({ repoPath, name: 'A' });
      store.updateWorkspace(ws.id, { name: 'B' });
      expect(readFileSync(path, 'utf8')).toBe(raw);
    } finally { db.close(); }
  });

  it('keeps concurrent changes through preview, partial trust and rename', () => {
    const repoPath = createTempRepoWithConfig('{"verifyCommands":[{"id":"v","name":"V","command":"true"}]}');
    const { path, revision } = inspectRepoWorkspaceConfig(repoPath);
    const db = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(db);
      const ws = store.createWorkspace({ repoPath, name: 'A' });
      const edited = '{"defaultBranch":"changed","worktreeSetupCommand":"true"}';
      writeFileSync(path, edited);
      expect(() => store.createWorkspace({ repoPath, name: 'B', repoConfigRevision: revision })).toThrow(/preview/);
      store.setWorkspaceRepoConfigTrust(ws.id, true);
      store.updateWorkspace(ws.id, { name: 'C' });
      expect(readFileSync(path, 'utf8')).toBe(edited);
    } finally { db.close(); }
  });

  it.skipIf(process.platform === 'win32')('preserves file permissions and refuses read-only files and symlinks', () => {
    const repoPath = createTempRepoWithConfig('{}');
    const { path } = inspectRepoWorkspaceConfig(repoPath);
    chmodSync(path, 0o600);
    const db = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(db);
      const ws = store.createWorkspace({ repoPath, name: 'A' });
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const raw = readFileSync(path, 'utf8');
      chmodSync(path, 0o400);
      store.updateWorkspace(ws.id, { name: 'B' });
      expect(readFileSync(path, 'utf8')).toBe(raw);
      unlinkSync(path);
      writeFileSync(path + '.original', raw);
      symlinkSync(path + '.original', path);
      store.updateWorkspace(ws.id, { name: 'C' });
      expect(readFileSync(path, 'utf8')).toBe(raw);
    } finally { db.close(); }
  });

  it('syncs patrol-only edits and resolves Review B after fresh IDs are assigned', () => {
    const repoPath = createTempRepoWithConfig(readFileSync(join(EXAMPLES_DIR, BLUEPRINTS[0].slug, 'workspace.json'), 'utf8'));
    const db = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(db);
      const ws = store.createWorkspace({ repoPath, name: 'A', trustRepoConfig: true });
      const b = ws.panes.filter(p => p.role === 'review')[1];
      const rule = store.createPatrol(ws.id, { name: 'Review', kind: 'git_status', intervalSeconds: 3600, targetPaneId: b.id })!;
      const { path } = inspectRepoWorkspaceConfig(repoPath);
      const clone = store.createWorkspace({ repoPath: createTempRepoWithConfig(readFileSync(path, 'utf8')), name: 'B', trustRepoConfig: true });
      const target = clone.patrols.find(p => p.name === 'Review')!.targetPaneId;
      expect(target).toBe(clone.panes.find(p => p.name === b.name)!.id);
      expect(target).not.toBe(b.id);
      store.deletePatrol(ws.id, rule.id);
      expect(inspectRepoWorkspaceConfig(repoPath).raw?.patrols?.some(p => p.name === 'Review')).toBe(false);
    } finally { db.close(); }
  });

  it('documents all 3 blueprints and the repoConfigTrusted gate in examples/README.md', () => {
    const readmePath = join(EXAMPLES_DIR, 'README.md');
    expect(existsSync(readmePath)).toBe(true);
    const readme = readFileSync(readmePath, 'utf8');
    expect(readme).toContain('.24hours/workspace.json');
    expect(readme).toContain('repoConfigTrusted');
    for (const bp of BLUEPRINTS) {
      expect(readme).toContain(`${bp.slug}/workspace.json`);
    }
  });

  it.each(BLUEPRINTS)(
    'validates $slug against shared validators, inspectRepoWorkspaceConfig, and DaemonStore trust gating',
    (bp) => {
      const filePath = join(EXAMPLES_DIR, bp.slug, 'workspace.json');
      expect(existsSync(filePath)).toBe(true);
      const rawText = readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(rawText) as RepoWorkspaceFile;

      // 1. Strictly passes @24hours/shared workspace & patrol validators
      const wsValidation = validateCreateWorkspaceRequest({
        ...parsed,
        name: parsed.name ?? bp.slug,
        repoPath: '/tmp/example-repo',
      });
      expect(wsValidation.ok, wsValidation.ok ? '' : wsValidation.errors.join('; ')).toBe(true);

      for (const patrol of parsed.patrols ?? []) {
        const patrolValidation = validateCreatePatrolRequest(patrol);
        expect(
          patrolValidation.ok,
          patrolValidation.ok ? '' : patrolValidation.errors.join('; '),
        ).toBe(true);
      }

      // 2. Passes inspectRepoWorkspaceConfig with accurate exec-field classification
      const repoDir = createTempRepoWithConfig(rawText);
      const inspection = inspectRepoWorkspaceConfig(repoDir);
      expect(inspection.hasRepoConfig).toBe(true);
      expect(inspection.raw).not.toBeNull();
      expect(inspection.hasExecFields).toBe(true);
      expect(inspection.summary).not.toBeNull();
      expect(inspection.summary?.verifyCommandCount).toBe(bp.expectedVerifyCount);
      expect(inspection.summary?.patrolCount).toBe(bp.expectedPatrolCount);
      expect(inspection.summary?.customPaneCommandCount).toBe(bp.expectedCustomPaneCommandCount);
      expect(inspection.summary?.disablesBlockGitPush).toBeUndefined();

      // 3. Untrusted createWorkspace pauses exec fields; trusting applies them cleanly
      const db = openDaemonDatabase(':memory:');
      const store = new DaemonStore(db);
      try {
        const untrusted = store.createWorkspace({
          name: parsed.name ?? bp.slug,
          repoPath: repoDir,
        });
        expect(untrusted.repoConfigTrusted).toBe(false);
        expect(untrusted.untrustedRepoConfigSummary).not.toBeNull();
        expect(untrusted.reviewMode).toBe(bp.expectedReviewMode);
        expect(untrusted.blockGitPush).toBe(true);
        expect(untrusted.autoStartPanes).toBe(false);
        expect(untrusted.verifyCommands).toEqual([]);
        expect(untrusted.patrols).toEqual([]);
        expect(untrusted.panes).toHaveLength(bp.expectedPaneCount);
        if (bp.expectedCustomPaneCommandCount > 0) {
          expect(untrusted.panes.every((p) => !p.systemPrompt)).toBe(true);
        }

        // Explicitly trust and apply
        const trustResult = store.setWorkspaceRepoConfigTrust(untrusted.id, true);
        expect(trustResult).toBeDefined();
        expect(trustResult!.workspace.repoConfigTrusted).toBe(true);
        expect(trustResult!.workspace.untrustedRepoConfigSummary).toBeNull();
        expect(trustResult!.workspace.verifyCommands).toHaveLength(bp.expectedVerifyCount);
        expect(trustResult!.workspace.patrols).toHaveLength(bp.expectedPatrolCount);
        expect(trustResult!.workspace.autoStartPanes).toBe(true);
        if (bp.expectedCustomPaneCommandCount > 0) {
          expect(trustResult!.workspace.panes.every((p) => Boolean(p.systemPrompt?.trim()))).toBe(
            true,
          );
        }
      } finally {
        db.close();
      }
    },
  );
});
