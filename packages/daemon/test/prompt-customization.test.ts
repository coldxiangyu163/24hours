import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  BUILTIN_ROLE_DEFAULT_PROMPTS,
  LINUX_MAX_ARG_BYTES,
  WIN32_CMD_MAX_COMMAND_LINE_CHARS,
  WIN32_CREATE_PROCESS_MAX_COMMAND_LINE_CHARS,
  assessSpawnCarrier,
  buildAgentLanguageDirective,
  resolvePanePromptAdapterSupport,
  resolvePanePromptPreview,
  type PaneConfig,
  type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from '../src/errors.js';
import {
  resolvePtySpawnCommand,
  startDaemonServer,
  type DaemonServerHandle,
} from '../src/index.js';

const tempDirs: string[] = [];
const handles: DaemonServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: '24hours-test',
      GIT_AUTHOR_EMAIL: 'test@24hours.local',
      GIT_COMMITTER_NAME: '24hours-test',
      GIT_COMMITTER_EMAIL: 'test@24hours.local',
    },
  }).trim();
}

function initTempGitRepo(): string {
  const dir = makeTempDir('24h-prompt-repo-');
  git(dir, ['init', '-b', 'main']);
  mkdirSync(join(dir, '.24hours'), { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# prompt test\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

async function startIsolatedDaemon(
  extra: { platform?: NodeJS.Platform } = {},
): Promise<DaemonServerHandle> {
  const daemon = await startDaemonServer({
    port: 0,
    dataDir: makeTempDir('24h-prompt-data-'),
    dbPath: ':memory:',
    enablePatrolScheduler: false,
    enableAutoStartPanes: false,
    ...extra,
  });
  handles.push(daemon);
  return daemon;
}

async function jsonRequest<T>(
  url: string,
  method: string,
  body?: unknown,
): Promise<{ status: number; json: T }> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as T };
}

async function createWorkspace(
  daemon: DaemonServerHandle,
  name: string,
): Promise<WorkspaceConfig> {
  const res = await jsonRequest<{ workspace: WorkspaceConfig }>(
    `${daemon.url}${API_ROUTES.WORKSPACES}`,
    'POST',
    { name, repoPath: initTempGitRepo() },
  );
  expect(res.status).toBe(201);
  return res.json.workspace;
}

async function patchWorkspace(
  daemon: DaemonServerHandle,
  workspaceId: string,
  body: Record<string, unknown>,
): Promise<WorkspaceConfig> {
  const res = await jsonRequest<{ workspace: WorkspaceConfig }>(
    `${daemon.url}${API_ROUTES.workspace(workspaceId)}`,
    'PATCH',
    body,
  );
  expect(res.status).toBe(200);
  return res.json.workspace;
}

async function patchPane(
  daemon: DaemonServerHandle,
  workspaceId: string,
  paneId: string,
  body: Record<string, unknown>,
): Promise<PaneConfig> {
  const res = await jsonRequest<{ pane: PaneConfig }>(
    `${daemon.url}${API_ROUTES.pane(workspaceId, paneId)}`,
    'PATCH',
    body,
  );
  expect(res.status).toBe(200);
  return res.json.pane;
}

async function setGlobalGuidance(
  daemon: DaemonServerHandle,
  guidance: string,
): Promise<void> {
  const res = await jsonRequest(
    `${daemon.url}${API_ROUTES.COLLABORATION_PREFERENCES}`,
    'PATCH',
    { collaborationGuidance: guidance },
  );
  expect(res.status).toBe(200);
}

function previewFor(daemon: DaemonServerHandle, workspaceId: string, paneId: string) {
  const workspace = daemon.store.getWorkspace(workspaceId)!;
  const pane = workspace.panes.find((entry) => entry.id === paneId)!;
  const preferences = daemon.store.getCollaborationPreferences();
  const preview = resolvePanePromptPreview({
    customSystemPrompt: pane.systemPrompt,
    promptMode: pane.promptMode,
    role: pane.role,
    paneId: pane.id,
    paneName: pane.name,
    peerPanes: workspace.panes,
    agentLanguage: workspace.agentLanguage,
    globalGuidance: preferences.collaborationGuidance,
    projectGuidance: workspace.projectGuidance,
    inheritGlobalGuidance: workspace.inheritGlobalGuidance,
    adapterId: pane.adapterId,
  });
  return { workspace, pane, preview };
}

function extractFlagPrompt(daemon: DaemonServerHandle, pane: PaneConfig): string | undefined {
  const spec = daemon.ptyManager.resolveSpawnSpecForPane(pane);
  const idx = spec.args.indexOf('--append-system-prompt');
  return idx >= 0 ? spec.args[idx + 1] : undefined;
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Prompt inheritance, shared guidance & role customization', () => {
  it('persists global collaboration preferences and workspace opt-out with validation', async () => {
    const daemon = await startIsolatedDaemon();

    const initial = await jsonRequest<{
      preferences: { collaborationGuidance: string };
    }>(`${daemon.url}${API_ROUTES.COLLABORATION_PREFERENCES}`, 'GET');
    expect(initial.status).toBe(200);
    expect(initial.json.preferences.collaborationGuidance).toBe('');

    const invalid = await jsonRequest(
      `${daemon.url}${API_ROUTES.COLLABORATION_PREFERENCES}`,
      'PATCH',
      { collaborationGuidance: 42 },
    );
    expect(invalid.status).toBe(400);

    const saved = await jsonRequest<{
      preferences: { collaborationGuidance: string; updatedAt?: string };
    }>(`${daemon.url}${API_ROUTES.COLLABORATION_PREFERENCES}`, 'PATCH', {
      collaborationGuidance: '  GLOBAL_COLLAB_RULE  ',
    });
    expect(saved.status).toBe(200);
    expect(saved.json.preferences.collaborationGuidance).toBe('GLOBAL_COLLAB_RULE');
    expect(saved.json.preferences.updatedAt).toBeTruthy();

    const reloaded = await jsonRequest<{
      preferences: { collaborationGuidance: string };
    }>(`${daemon.url}${API_ROUTES.COLLABORATION_PREFERENCES}`, 'GET');
    expect(reloaded.json.preferences.collaborationGuidance).toBe('GLOBAL_COLLAB_RULE');

    const wsA = await createWorkspace(daemon, 'Dev Project');
    const wsB = await createWorkspace(daemon, 'Novel Project');
    expect(wsA.inheritGlobalGuidance).toBe(true);
    expect(wsA.projectGuidance).toBeUndefined();
    expect(wsA.panes.every((pane) => pane.systemPrompt === undefined)).toBe(true);
    expect(wsA.panes.every((pane) => pane.promptMode === 'inherit')).toBe(true);

    const updatedA = await patchWorkspace(daemon, wsA.id, {
      projectGuidance: '  PROJECT_A_SHARED  ',
      inheritGlobalGuidance: true,
    });
    expect(updatedA.projectGuidance).toBe('PROJECT_A_SHARED');
    expect(updatedA.inheritGlobalGuidance).toBe(true);

    const updatedB = await patchWorkspace(daemon, wsB.id, {
      projectGuidance: 'PROJECT_B_SHARED',
      inheritGlobalGuidance: false,
    });
    expect(updatedB.projectGuidance).toBe('PROJECT_B_SHARED');
    expect(updatedB.inheritGlobalGuidance).toBe(false);
    // Cross-project isolation: changing workspace B never leaks into workspace A.
    expect(daemon.store.getWorkspace(wsA.id)?.projectGuidance).toBe('PROJECT_A_SHARED');
    expect(daemon.store.getWorkspace(wsA.id)?.inheritGlobalGuidance).toBe(true);

    const badGuidance = await jsonRequest(
      `${daemon.url}${API_ROUTES.workspace(wsA.id)}`,
      'PATCH',
      { projectGuidance: 123 },
    );
    expect(badGuidance.status).toBe(400);
    const badInherit = await jsonRequest(
      `${daemon.url}${API_ROUTES.workspace(wsB.id)}`,
      'PATCH',
      { inheritGlobalGuidance: 'no' },
    );
    expect(badInherit.status).toBe(400);
  });

  it('resolves inherit/append/replace modes, dedupes shared guidance, isolates projects, preserves language and launches exactly what preview shows', async () => {
    const daemon = await startIsolatedDaemon();
    await setGlobalGuidance(daemon, 'GLOBAL_COLLAB_RULE');
    const wsA = await createWorkspace(daemon, 'Dev Project');
    const wsB = await createWorkspace(daemon, 'Novel Project');
    await patchWorkspace(daemon, wsA.id, {
      projectGuidance: 'PROJECT_A_SHARED',
      inheritGlobalGuidance: true,
      agentLanguage: 'zh-CN',
    });
    await patchWorkspace(daemon, wsB.id, {
      projectGuidance: 'PROJECT_B_SHARED',
      inheritGlobalGuidance: false,
      agentLanguage: 'en',
    });

    const wsAUpdated = daemon.store.getWorkspace(wsA.id)!;
    const wsBUpdated = daemon.store.getWorkspace(wsB.id)!;
    const aDev = wsAUpdated.panes.find((pane) => pane.role === 'dev')!;
    const aReview = wsAUpdated.panes.find((pane) => pane.role === 'review')!;
    const aAdvisor = wsAUpdated.panes.find((pane) => pane.role === 'advisor')!;
    const bDev = wsBUpdated.panes.find((pane) => pane.role === 'dev')!;
    const bReview = wsBUpdated.panes.find((pane) => pane.role === 'review')!;

    // Permissions must not be altered by prompt changes.
    const scopesBefore = {
      aDev: aDev.permissionScope,
      aReview: aReview.permissionScope,
      aAdvisor: aAdvisor.permissionScope,
    };

    // Dev A: inherit built-in + global + project + zh-CN language.
    const devInherit = previewFor(daemon, wsA.id, aDev.id);
    expect(devInherit.preview.promptMode).toBe('inherit');
    expect(devInherit.preview.effectivePrompt).toContain('## Global Collaboration Guidance');
    expect(devInherit.preview.effectivePrompt).toContain('GLOBAL_COLLAB_RULE');
    expect(devInherit.preview.effectivePrompt).toContain('## Project Shared Guidance');
    expect(devInherit.preview.effectivePrompt).toContain('PROJECT_A_SHARED');
    expect(devInherit.preview.effectivePrompt).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.dev);
    expect(devInherit.preview.effectivePrompt).toContain(buildAgentLanguageDirective('zh-CN'));
    expect(devInherit.preview.effectivePrompt).not.toContain('PROJECT_B_SHARED');
    expect(devInherit.preview.adapterSupport.level).toBe('supported');
    expect(extractFlagPrompt(daemon, devInherit.pane)).toBe(devInherit.preview.effectivePrompt);

    // Review A: replace custom content with old replacement semantics and codex_config injection.
    const aReviewPatched = await patchPane(daemon, wsA.id, aReview.id, {
      promptMode: 'replace',
      systemPrompt: 'A_REVIEW_REPLACE_ONLY',
    });
    expect(aReviewPatched.systemPrompt).toBe('A_REVIEW_REPLACE_ONLY');
    expect(aReviewPatched.promptMode).toBe('replace');
    const reviewReplace = previewFor(daemon, wsA.id, aReview.id);
    expect(reviewReplace.preview.effectivePrompt).toContain('A_REVIEW_REPLACE_ONLY');
    expect(reviewReplace.preview.effectivePrompt).not.toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.review);
    expect(reviewReplace.preview.effectivePrompt).toContain('GLOBAL_COLLAB_RULE');
    expect(reviewReplace.preview.effectivePrompt).toContain('PROJECT_A_SHARED');
    const codexSpec = daemon.ptyManager.resolveSpawnSpecForPane(reviewReplace.pane);
    const codexArg = codexSpec.args.find((arg) => arg.startsWith('developer_instructions='))!;
    expect(JSON.parse(codexArg.slice('developer_instructions='.length))).toBe(
      reviewReplace.preview.effectivePrompt,
    );

    // Dev A append: built-in + supplement, duplicate supplement is deduped if identical to shared/project.
    const aDevDup = await patchPane(daemon, wsA.id, aDev.id, {
      promptMode: 'append',
      systemPrompt: 'PROJECT_A_SHARED',
    });
    const devDupPreview = previewFor(daemon, wsA.id, aDevDup.id).preview;
    const dupSegment = devDupPreview.segments.find((segment) => segment.source === 'role_custom');
    expect(dupSegment?.included).toBe(false);
    expect(dupSegment?.deduped).toBe(true);
    expect(dupSegment?.content).toBe('PROJECT_A_SHARED');
    expect(devDupPreview.effectivePrompt.split('PROJECT_A_SHARED')).toHaveLength(2);

    const aDevAppend = await patchPane(daemon, wsA.id, aDev.id, {
      promptMode: 'append',
      systemPrompt: 'A_DEV_SUPPLEMENT',
    });
    expect(aDevAppend.promptMode).toBe('append');
    const devAppend = previewFor(daemon, wsA.id, aDev.id);
    expect(devAppend.preview.effectivePrompt).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.dev);
    expect(devAppend.preview.effectivePrompt).toContain('A_DEV_SUPPLEMENT');
    expect(devAppend.preview.effectivePrompt).toContain('## Role Guidance (Built-in + Supplement)');
    expect(extractFlagPrompt(daemon, devAppend.pane)).toBe(devAppend.preview.effectivePrompt);

    // Legacy updatePane({ systemPrompt }) keeps replacement semantics; clearing restores inheritance.
    const bAdvisor = wsBUpdated.panes.find((pane) => pane.role === 'advisor')!;
    const legacyCustom = await patchPane(daemon, wsB.id, bAdvisor.id, {
      systemPrompt: '  LEGACY_CUSTOM_ADVISOR  ',
    });
    expect(legacyCustom.promptMode).toBe('replace');
    // Existing custom prompt text is preserved verbatim (never silently rewritten).
    expect(legacyCustom.systemPrompt).toBe('  LEGACY_CUSTOM_ADVISOR  ');
    const legacyPreview = previewFor(daemon, wsB.id, bAdvisor.id).preview;
    expect(legacyPreview.effectivePrompt).toContain('LEGACY_CUSTOM_ADVISOR');
    expect(legacyPreview.effectivePrompt).not.toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.advisor);
    expect(legacyPreview.effectivePrompt).toContain(buildAgentLanguageDirective('en'));
    expect(legacyPreview.effectivePrompt).not.toContain('GLOBAL_COLLAB_RULE');

    const cleared = await patchPane(daemon, wsB.id, bAdvisor.id, { systemPrompt: null });
    expect(cleared.promptMode).toBe('inherit');
    expect(cleared.systemPrompt).toBeUndefined();
    const clearedPreview = previewFor(daemon, wsB.id, bAdvisor.id).preview;
    expect(clearedPreview.effectivePrompt).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.advisor);
    expect(clearedPreview.effectivePrompt).not.toContain('LEGACY_CUSTOM_ADVISOR');

    // Workspace B opted out of global guidance; project and role guidance stay workspace-scoped.
    const bDevPreview = previewFor(daemon, wsB.id, bDev.id).preview;
    expect(bDevPreview.effectivePrompt).not.toContain('GLOBAL_COLLAB_RULE');
    expect(bDevPreview.effectivePrompt).not.toContain('PROJECT_A_SHARED');
    expect(bDevPreview.effectivePrompt).toContain('PROJECT_B_SHARED');
    expect(bDevPreview.effectivePrompt).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.dev);
    expect(bDevPreview.effectivePrompt).toContain(buildAgentLanguageDirective('en'));
    expect(bDevPreview.effectivePrompt).not.toContain(buildAgentLanguageDirective('zh-CN'));
    const globalSegment = bDevPreview.segments.find(
      (segment) => segment.source === 'global_guidance',
    );
    expect(globalSegment?.included).toBe(false);

    const bReviewAppend = await patchPane(daemon, wsB.id, bReview.id, {
      promptMode: 'append',
      systemPrompt: 'B_REVIEW_SUPPLEMENT',
    });
    expect(bReviewAppend.promptMode).toBe('append');
    const bReviewPreview = previewFor(daemon, wsB.id, bReview.id).preview;
    expect(bReviewPreview.effectivePrompt).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.review);
    expect(bReviewPreview.effectivePrompt).toContain('B_REVIEW_SUPPLEMENT');
    expect(bReviewPreview.effectivePrompt).toContain('PROJECT_B_SHARED');
    expect(bReviewPreview.effectivePrompt).not.toContain('PROJECT_A_SHARED');
    expect(bReviewPreview.effectivePrompt).not.toContain('GLOBAL_COLLAB_RULE');

    // Advisor A dynamically inherits built-in + shared guidance + zh language.
    const advisorPreview = previewFor(daemon, wsA.id, aAdvisor.id).preview;
    expect(advisorPreview.effectivePrompt).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.advisor);
    expect(advisorPreview.effectivePrompt).toContain('GLOBAL_COLLAB_RULE');
    expect(advisorPreview.effectivePrompt).toContain('PROJECT_A_SHARED');
    expect(advisorPreview.effectivePrompt).toContain(buildAgentLanguageDirective('zh-CN'));

    // Adapter capability matrix + no prompt injection for unsupported adapters.
    expect(resolvePanePromptAdapterSupport('claude')).toMatchObject({
      level: 'supported',
      injectionMode: 'flag',
    });
    expect(resolvePanePromptAdapterSupport('codex')).toMatchObject({
      level: 'supported',
      injectionMode: 'codex_config',
    });
    expect(resolvePanePromptAdapterSupport('agy')).toMatchObject({
      level: 'limited',
      injectionMode: 'rule_dir',
      reason: 'rule_dir',
    });
    for (const adapterId of ['gemini', 'opencode', 'shell']) {
      expect(resolvePanePromptAdapterSupport(adapterId).level).toBe('unsupported');
    }
    const geminiPane = daemon.store.createPane(wsA.id, {
      name: 'Gemini Helper',
      role: 'custom',
      adapterId: 'gemini',
      permissionScope: 'workspace-write',
      autoRestart: false,
      persistent: false,
    })!;
    const geminiSpec = daemon.ptyManager.resolveSpawnSpecForPane(geminiPane);
    expect(geminiSpec.args.join(' ')).not.toContain('GLOBAL_COLLAB_RULE');
    expect(geminiSpec.args.join(' ')).not.toContain('PROJECT_A_SHARED');

    const agyPane = daemon.store.createPane(wsA.id, {
      name: 'Antigravity Helper',
      role: 'custom',
      adapterId: 'agy',
      permissionScope: 'workspace-write',
      autoRestart: false,
      persistent: false,
    })!;
    const agyPreview = previewFor(daemon, wsA.id, agyPane.id).preview;
    expect(agyPreview.adapterSupport.level).toBe('limited');
    const agySpec = daemon.ptyManager.resolveSpawnSpecForPane(agyPane);
    expect(agySpec.promptRuleDir).toBeTruthy();
    expect(existsSync(join(agySpec.promptRuleDir!, 'AGENTS.md'))).toBe(true);
    expect(readFileSync(join(agySpec.promptRuleDir!, 'AGENTS.md'), 'utf8').trim()).toBe(
      agyPreview.effectivePrompt,
    );

    // No prompt edits changed any pane permission scope.
    const wsAFinal = daemon.store.getWorkspace(wsA.id)!;
    expect(wsAFinal.panes.find((pane) => pane.id === aDev.id)?.permissionScope).toBe(
      scopesBefore.aDev,
    );
    expect(wsAFinal.panes.find((pane) => pane.id === aReview.id)?.permissionScope).toBe(
      scopesBefore.aReview,
    );
    expect(wsAFinal.panes.find((pane) => pane.id === aAdvisor.id)?.permissionScope).toBe(
      scopesBefore.aAdvisor,
    );
  });

  it('imports legacy repo workspace.json panes whose systemPrompt is null without crashing while preserving custom replacement semantics', async () => {
    const daemon = await startIsolatedDaemon();

    const nullPromptRepo = initTempGitRepo();
    writeFileSync(
      join(nullPromptRepo, '.24hours', 'workspace.json'),
      JSON.stringify(
        {
          panes: [{ name: 'Dev', role: 'dev', adapterId: 'claude', systemPrompt: null }],
        },
        null,
        2,
      ),
      'utf8',
    );
    const nullPromptRes = await jsonRequest<{ workspace: WorkspaceConfig }>(
      `${daemon.url}${API_ROUTES.WORKSPACES}`,
      'POST',
      { name: 'Null Prompt Project', repoPath: nullPromptRepo },
    );
    expect(nullPromptRes.status).toBe(201);
    const nullPane = nullPromptRes.json.workspace.panes[0]!;
    expect(nullPane.systemPrompt).toBeUndefined();
    expect(nullPane.promptMode).toBe('inherit');
    const nullPreview = resolvePanePromptPreview({
      role: nullPane.role,
      paneId: nullPane.id,
      paneName: nullPane.name,
      peerPanes: nullPromptRes.json.workspace.panes,
      customSystemPrompt: nullPane.systemPrompt,
      promptMode: nullPane.promptMode,
      agentLanguage: nullPromptRes.json.workspace.agentLanguage,
      adapterId: nullPane.adapterId,
    });
    expect(nullPreview.effectivePrompt).toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.dev);

    const omittedRepo = initTempGitRepo();
    writeFileSync(
      join(omittedRepo, '.24hours', 'workspace.json'),
      JSON.stringify(
        {
          panes: [{ name: 'Dev', role: 'dev', adapterId: 'claude' }],
        },
        null,
        2,
      ),
      'utf8',
    );
    const omittedRes = await jsonRequest<{ workspace: WorkspaceConfig }>(
      `${daemon.url}${API_ROUTES.WORKSPACES}`,
      'POST',
      { name: 'Omitted Prompt Project', repoPath: omittedRepo },
    );
    expect(omittedRes.status).toBe(201);
    expect(omittedRes.json.workspace.panes[0]?.systemPrompt).toBeUndefined();
    expect(omittedRes.json.workspace.panes[0]?.promptMode).toBe('inherit');

    const customRepo = initTempGitRepo();
    writeFileSync(
      join(customRepo, '.24hours', 'workspace.json'),
      JSON.stringify(
        {
          panes: [
            {
              name: 'Dev',
              role: 'dev',
              adapterId: 'claude',
              systemPrompt: 'LEGACY_REPO_CUSTOM_REPLACE',
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );
    const trustedCustomRes = await jsonRequest<{ workspace: WorkspaceConfig }>(
      `${daemon.url}${API_ROUTES.WORKSPACES}`,
      'POST',
      { name: 'Legacy Custom Project', repoPath: customRepo, trustRepoConfig: true },
    );
    expect(trustedCustomRes.status).toBe(201);
    const customPane = trustedCustomRes.json.workspace.panes[0]!;
    expect(customPane.systemPrompt).toBe('LEGACY_REPO_CUSTOM_REPLACE');
    expect(customPane.promptMode).toBe('replace');
    const customPreview = resolvePanePromptPreview({
      role: customPane.role,
      paneId: customPane.id,
      paneName: customPane.name,
      peerPanes: trustedCustomRes.json.workspace.panes,
      customSystemPrompt: customPane.systemPrompt,
      promptMode: customPane.promptMode,
      agentLanguage: trustedCustomRes.json.workspace.agentLanguage,
      adapterId: customPane.adapterId,
    });
    expect(customPreview.effectivePrompt).toContain('LEGACY_REPO_CUSTOM_REPLACE');
    expect(customPreview.effectivePrompt).not.toContain(BUILTIN_ROLE_DEFAULT_PROMPTS.dev);
  });

  it('assesses Win32 cmd.exe wrapper limits in preview and wrapped spawn targets', () => {
    const globalGuidance = 'G'.repeat(4000);
    const projectGuidance = 'P'.repeat(4000);
    const claudeCmd = 'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\claude.cmd';
    const codexCmd = 'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\codex.cmd';
    const claudePreview = resolvePanePromptPreview({
      role: 'dev',
      customSystemPrompt: '',
      promptMode: 'inherit',
      agentLanguage: 'en',
      globalGuidance,
      projectGuidance,
      inheritGlobalGuidance: true,
      adapterId: 'claude',
      platform: 'win32',
      command: claudeCmd,
    });
    expect(claudePreview.effectivePrompt).toContain(globalGuidance);
    expect(claudePreview.effectivePrompt).toContain(projectGuidance);
    expect(claudePreview.promptCarrier).toMatchObject({
      ok: false,
      carrier: 'win32_cmd',
      platform: 'win32',
      unit: 'chars',
      limit: WIN32_CMD_MAX_COMMAND_LINE_CHARS,
    });
    expect(claudePreview.promptCarrier!.used).toBeGreaterThan(
      WIN32_CMD_MAX_COMMAND_LINE_CHARS,
    );

    const codexPreview = resolvePanePromptPreview({
      role: 'review',
      customSystemPrompt: '',
      promptMode: 'inherit',
      agentLanguage: 'en',
      globalGuidance,
      projectGuidance,
      inheritGlobalGuidance: true,
      adapterId: 'codex',
      platform: 'win32',
      command: codexCmd,
    });
    expect(codexPreview.promptCarrier).toMatchObject({
      ok: false,
      carrier: 'win32_cmd',
      platform: 'win32',
      unit: 'chars',
      limit: WIN32_CMD_MAX_COMMAND_LINE_CHARS,
    });
    expect(codexPreview.promptCarrier!.used).toBeGreaterThan(
      WIN32_CMD_MAX_COMMAND_LINE_CHARS,
    );

    const comspecEnv = { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' };
    const claudeWrapped = resolvePtySpawnCommand(
      claudeCmd,
      ['--append-system-prompt', claudePreview.effectivePrompt],
      'win32',
      comspecEnv,
    );
    const claudeTargetCarrier = assessSpawnCarrier({
      platform: 'win32',
      spawnFile: claudeWrapped.file,
      spawnArgs: claudeWrapped.args,
    });
    expect(claudeTargetCarrier.ok).toBe(false);
    expect(claudeTargetCarrier.carrier).toBe('win32_cmd');
    expect(claudeTargetCarrier.used).toBeGreaterThan(WIN32_CMD_MAX_COMMAND_LINE_CHARS);

    const codexWrapped = resolvePtySpawnCommand(
      codexCmd,
      ['-c', `developer_instructions=${JSON.stringify(codexPreview.effectivePrompt)}`],
      'win32',
      comspecEnv,
    );
    const codexTargetCarrier = assessSpawnCarrier({
      platform: 'win32',
      spawnFile: codexWrapped.file,
      spawnArgs: codexWrapped.args,
    });
    expect(codexTargetCarrier.ok).toBe(false);
    expect(codexTargetCarrier.carrier).toBe('win32_cmd');
    expect(codexTargetCarrier.used).toBeGreaterThan(WIN32_CMD_MAX_COMMAND_LINE_CHARS);

    const shortPreview = resolvePanePromptPreview({
      role: 'dev',
      customSystemPrompt: '',
      promptMode: 'inherit',
      agentLanguage: 'en',
      globalGuidance: 'short',
      projectGuidance: 'also short',
      inheritGlobalGuidance: true,
      adapterId: 'claude',
      platform: 'win32',
      command: claudeCmd,
    });
    expect(shortPreview.promptCarrier).toMatchObject({
      ok: true,
      carrier: 'win32_cmd',
      unit: 'chars',
      limit: WIN32_CMD_MAX_COMMAND_LINE_CHARS,
    });

    const nativePreview = resolvePanePromptPreview({
      role: 'dev',
      customSystemPrompt: '',
      promptMode: 'inherit',
      agentLanguage: 'en',
      globalGuidance,
      projectGuidance,
      inheritGlobalGuidance: true,
      adapterId: 'claude',
      platform: 'win32',
      command: 'C:\\Program Files\\nodejs\\codex.exe',
    });
    expect(nativePreview.promptCarrier).toMatchObject({
      ok: true,
      carrier: 'win32_create_process',
      platform: 'win32',
      unit: 'chars',
      limit: WIN32_CREATE_PROCESS_MAX_COMMAND_LINE_CHARS,
    });

    const unknownCommandPreview = resolvePanePromptPreview({
      role: 'dev',
      customSystemPrompt: '',
      promptMode: 'inherit',
      agentLanguage: 'en',
      globalGuidance,
      projectGuidance,
      inheritGlobalGuidance: true,
      adapterId: 'claude',
      platform: 'win32',
      command: 'mystery-cli',
      commandKnown: false,
    });
    expect(unknownCommandPreview.promptCarrier).toBeUndefined();
  });

  it('resolves commands through the same scanner lookup used by PTY launch', async () => {
    const daemon = await startIsolatedDaemon();
    const resolved = await jsonRequest<{
      results: Array<{ command: string; resolvedPath: string | null }>;
    }>(`${daemon.url}${API_ROUTES.COMMAND_RESOLVE}`, 'POST', {
      commands: ['node', 'definitely-missing-24h-command'],
    });
    expect(resolved.status).toBe(200);
    expect(resolved.json.results).toHaveLength(2);
    expect(resolved.json.results[0]!.command).toBe('node');
    expect(resolved.json.results[0]!.resolvedPath).toBeTruthy();
    expect(existsSync(resolved.json.results[0]!.resolvedPath!)).toBe(true);
    expect(resolved.json.results[1]).toEqual({
      command: 'definitely-missing-24h-command',
      resolvedPath: null,
    });

    const invalid = await jsonRequest(
      `${daemon.url}${API_ROUTES.COMMAND_RESOLVE}`,
      'POST',
      { commands: [] },
    );
    expect(invalid.status).toBe(400);
  });

  it('blocks Win32 .cmd launch through cmd.exe carrier preflight before spawning a PTY', async () => {
    const daemon = await startIsolatedDaemon({ platform: 'win32' });
    const ws = await createWorkspace(daemon, 'Win32 Carrier Project');
    await setGlobalGuidance(daemon, 'G'.repeat(4000));
    await patchWorkspace(daemon, ws.id, {
      projectGuidance: 'P'.repeat(4000),
      inheritGlobalGuidance: true,
      agentLanguage: 'en',
      blockGitPush: false,
    });
    const devPane = ws.panes.find((pane) => pane.role === 'dev')!;
    await patchPane(daemon, ws.id, devPane.id, {
      command: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.cmd',
    });

    const blocked = await jsonRequest<{
      error: {
        code: string;
        details?: {
          carrier?: { carrier: string; platform: string; used: number; limit: number };
        };
      };
    }>(`${daemon.url}${API_ROUTES.paneStart(ws.id, devPane.id)}`, 'POST');
    expect(blocked.status).toBe(400);
    expect(blocked.json.error.code).toBe('PROMPT_CARRIER_LIMIT_EXCEEDED');
    expect(blocked.json.error.details?.carrier).toMatchObject({
      carrier: 'win32_cmd',
      platform: 'win32',
      limit: WIN32_CMD_MAX_COMMAND_LINE_CHARS,
    });
    expect(blocked.json.error.details?.carrier?.used).toBeGreaterThan(
      WIN32_CMD_MAX_COMMAND_LINE_CHARS,
    );
  });

  it('preflights persistent generated session ID arguments consistently with actual start', async () => {
    const daemon = await startIsolatedDaemon({ platform: 'win32' });
    const ws = await createWorkspace(daemon, 'Generated Session Preflight Project');
    await patchWorkspace(daemon, ws.id, {
      agentLanguage: 'en',
      blockGitPush: false,
    });
    const command = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\claude.cmd';
    const pane = daemon.store.createPane(ws.id, {
      name: 'Persistent Claude',
      role: 'custom',
      adapterId: 'claude',
      command,
      persistent: true,
      promptMode: 'replace',
      systemPrompt: 'BASE',
      env: { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' },
      permissionScope: 'workspace-write',
      autoRestart: false,
    })!;
    const fixedSessionId = '11111111-1111-4111-8111-111111111111';
    const measure = (sessionId: string | undefined) => {
      const current = daemon.store.getPaneInWorkspace(ws.id, pane.id)!;
      const spec = daemon.ptyManager.resolveSpawnSpecForPane(
        sessionId ? { ...current, sessionId } : current,
        { resume: false },
      );
      const wrapped = resolvePtySpawnCommand(spec.command, spec.args, 'win32', {
        COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
      });
      return assessSpawnCarrier({
        platform: 'win32',
        spawnFile: wrapped.file,
        spawnArgs: wrapped.args,
      });
    };
    const baseWithSession = measure(fixedSessionId);
    const targetLength = 'BASE'.length + (8200 - baseWithSession.used);
    const updated = daemon.store.updatePane(ws.id, pane.id, {
      promptMode: 'replace',
      systemPrompt: 'X'.repeat(targetLength),
    })!;
    const withoutSession = measure(undefined);
    const withSession = measure(fixedSessionId);
    expect(withoutSession.ok).toBe(true);
    expect(withoutSession.used).toBeLessThanOrEqual(WIN32_CMD_MAX_COMMAND_LINE_CHARS);
    expect(withSession.ok).toBe(false);
    expect(withSession.used).toBeGreaterThan(WIN32_CMD_MAX_COMMAND_LINE_CHARS);

    let caught: unknown;
    try {
      daemon.ptyManager.preflightPaneStart(updated);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DaemonHttpError);
    if (!(caught instanceof DaemonHttpError)) throw caught;
    expect(caught.code).toBe('PROMPT_CARRIER_LIMIT_EXCEEDED');
    expect(caught.details).toMatchObject({
      carrier: {
        used: withSession.used,
        limit: WIN32_CMD_MAX_COMMAND_LINE_CHARS,
      },
    });
  });

  it.runIf(process.platform === 'linux')(
    'rolls back immediate-start pane creation when launch is blocked so retries never duplicate panes',
    async () => {
      const daemon = await startIsolatedDaemon();
      const shimDir = makeTempDir('24h-claude-rollback-shim-');
      const shimPath = join(shimDir, 'fake-claude');
      const capturePath = join(shimDir, 'captured-args.json');
      writeFileSync(
        shimPath,
        `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(process.env.CAPTURE_ARGS_FILE, JSON.stringify(process.argv.slice(2)));\nprocess.stdin.resume();\nsetInterval(() => {}, 60000);\n`,
        'utf8',
      );
      chmodSync(shimPath, 0o755);
      const ws = await createWorkspace(daemon, 'Rollback Project');
      await setGlobalGuidance(daemon, '中'.repeat(15500));
      await patchWorkspace(daemon, ws.id, {
        projectGuidance: '文'.repeat(15500),
        inheritGlobalGuidance: true,
        agentLanguage: 'en',
      });
      const beforeCount = daemon.store.getWorkspace(ws.id)!.panes.length;
      const basePayload = {
        name: 'Carrier New Agent',
        role: 'custom' as const,
        adapterId: 'claude' as const,
        command: shimPath,
        promptMode: 'append' as const,
        systemPrompt: '段'.repeat(15500),
        permissionScope: 'workspace-write' as const,
        autoRestart: false,
        persistent: false,
        env: { CAPTURE_ARGS_FILE: capturePath },
        order: beforeCount,
        startImmediately: true,
      };

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const blocked = await jsonRequest<{ error: { code: string } }>(
          `${daemon.url}${API_ROUTES.panes(ws.id)}`,
          'POST',
          basePayload,
        );
        expect(blocked.status).toBe(400);
        expect(blocked.json.error.code).toBe('PROMPT_CARRIER_LIMIT_EXCEEDED');
        const workspace = daemon.store.getWorkspace(ws.id)!;
        expect(workspace.panes).toHaveLength(beforeCount);
        expect(workspace.panes.some((pane) => pane.name === 'Carrier New Agent')).toBe(false);
        expect(
          daemon.ptyManager
            .listWorkspacePaneStates(ws.id)
            .some((pane) => pane.name === 'Carrier New Agent'),
        ).toBe(false);
        expect(existsSync(capturePath)).toBe(false);
      }

      const created = await jsonRequest<{
        pane: PaneConfig;
        runtime: { paneId: string };
      }>(`${daemon.url}${API_ROUTES.panes(ws.id)}`, 'POST', {
        ...basePayload,
        systemPrompt: '短补充指引',
      });
      expect(created.status).toBe(201);
      expect(created.json.pane.name).toBe('Carrier New Agent');
      expect(created.json.runtime.paneId).toBe(created.json.pane.id);
      const workspaceAfter = daemon.store.getWorkspace(ws.id)!;
      expect(
        workspaceAfter.panes.filter((pane) => pane.name === 'Carrier New Agent'),
      ).toHaveLength(1);
      const captureDeadline = Date.now() + 5_000;
      while (!existsSync(capturePath) && Date.now() < captureDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(existsSync(capturePath)).toBe(true);
      await jsonRequest(
        `${daemon.url}${API_ROUTES.paneStop(ws.id, created.json.pane.id)}`,
        'POST',
      );
    },
  );

  it.runIf(process.platform === 'linux')(
    'blocks Linux start before PTY spawn when composed prompt exceeds MAX_ARG_STRLEN, preserves config, and launches short content in full',
    async () => {
      const daemon = await startIsolatedDaemon();
      const shimDir = makeTempDir('24h-claude-shim-');
      const shimPath = join(shimDir, 'fake-claude');
      const capturePath = join(shimDir, 'captured-args.json');
      writeFileSync(
        shimPath,
        `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(process.env.CAPTURE_ARGS_FILE, JSON.stringify(process.argv.slice(2)));\nprocess.stdin.resume();\nsetInterval(() => {}, 60000);\n`,
        'utf8',
      );
      chmodSync(shimPath, 0o755);

      const ws = await createWorkspace(daemon, 'Carrier Limit Project');
      const globalFragment = '中'.repeat(15500);
      const projectFragment = '文'.repeat(15500);
      const roleFragment = '段'.repeat(15500);
      await setGlobalGuidance(daemon, globalFragment);
      await patchWorkspace(daemon, ws.id, {
        projectGuidance: projectFragment,
        inheritGlobalGuidance: true,
        agentLanguage: 'en',
      });
      const pane = daemon.store.createPane(ws.id, {
        name: 'Carrier Claude',
        role: 'custom',
        adapterId: 'claude',
        command: shimPath,
        promptMode: 'append',
        systemPrompt: roleFragment,
        permissionScope: 'workspace-write',
        persistent: false,
        autoRestart: false,
        env: { CAPTURE_ARGS_FILE: capturePath },
      })!;

      const previewForPane = () => {
        const workspace = daemon.store.getWorkspace(ws.id)!;
        const currentPane = workspace.panes.find((entry) => entry.id === pane.id)!;
        return resolvePanePromptPreview({
          customSystemPrompt: currentPane.systemPrompt,
          promptMode: currentPane.promptMode,
          role: currentPane.role,
          paneId: currentPane.id,
          paneName: currentPane.name,
          peerPanes: workspace.panes,
          agentLanguage: workspace.agentLanguage,
          globalGuidance: daemon.store.getCollaborationPreferences().collaborationGuidance,
          projectGuidance: workspace.projectGuidance,
          inheritGlobalGuidance: workspace.inheritGlobalGuidance,
          adapterId: currentPane.adapterId,
          platform: 'linux',
          command: shimPath,
        });
      };

      const longPreview = previewForPane();
      expect(Buffer.byteLength(longPreview.effectivePrompt, 'utf8')).toBeGreaterThan(
        LINUX_MAX_ARG_BYTES,
      );
      expect(longPreview.promptCarrier).toMatchObject({
        ok: false,
        carrier: 'posix_argv',
        platform: 'linux',
        unit: 'bytes',
        limit: LINUX_MAX_ARG_BYTES,
        reason: 'single_argument_too_long',
      });

      const blocked = await jsonRequest<{
        error: { code: string; message: string; details?: { carrier?: { used: number; limit: number } } };
      }>(`${daemon.url}${API_ROUTES.paneStart(ws.id, pane.id)}`, 'POST');
      expect(blocked.status).toBe(400);
      expect(blocked.json.error.code).toBe('PROMPT_CARRIER_LIMIT_EXCEEDED');
      expect(blocked.json.error.details?.carrier?.used).toBeGreaterThan(LINUX_MAX_ARG_BYTES);
      expect(blocked.json.error.details?.carrier?.limit).toBe(LINUX_MAX_ARG_BYTES);
      expect(existsSync(capturePath)).toBe(false);
      const runtimeRes = await jsonRequest<{
        runtime: { status: string; pid?: number };
      }>(`${daemon.url}${API_ROUTES.pane(ws.id, pane.id)}`, 'GET');
      expect(runtimeRes.status).toBe(200);
      expect(runtimeRes.json.runtime.status).not.toBe('working');
      expect(runtimeRes.json.runtime.status).not.toBe('idle');
      expect(runtimeRes.json.runtime.pid).toBeUndefined();

      // Failed start must not rewrite or truncate stored prompt configuration.
      const afterBlocked = daemon.store.getWorkspace(ws.id)!;
      expect(afterBlocked.projectGuidance).toBe(projectFragment);
      expect(afterBlocked.panes.find((entry) => entry.id === pane.id)?.systemPrompt).toBe(
        roleFragment,
      );
      expect(daemon.store.getCollaborationPreferences().collaborationGuidance).toBe(
        globalFragment,
      );

      // Shortening the role fragment makes the combined prompt fit; full text injects unchanged.
      await patchPane(daemon, ws.id, pane.id, {
        promptMode: 'append',
        systemPrompt: '短补充指引',
      });
      const started = await jsonRequest<{ runtime: { status: string } }>(
        `${daemon.url}${API_ROUTES.paneStart(ws.id, pane.id)}`,
        'POST',
      );
      expect(started.status).toBe(200);
      const captureDeadline = Date.now() + 5_000;
      while (!existsSync(capturePath) && Date.now() < captureDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(existsSync(capturePath)).toBe(true);
      const capturedArgs = JSON.parse(readFileSync(capturePath, 'utf8')) as string[];
      const promptFlagIndex = capturedArgs.indexOf('--append-system-prompt');
      expect(promptFlagIndex).toBeGreaterThanOrEqual(0);
      const capturedPrompt = capturedArgs[promptFlagIndex + 1]!;
      const shortPreview = previewForPane();
      expect(shortPreview.promptCarrier?.ok).toBe(true);
      expect(capturedPrompt).toBe(shortPreview.effectivePrompt);
      expect(Buffer.byteLength(capturedPrompt, 'utf8')).toBeLessThanOrEqual(
        LINUX_MAX_ARG_BYTES,
      );
      expect(capturedPrompt).toContain(globalFragment);
      expect(capturedPrompt).toContain(projectFragment);
      expect(capturedPrompt).toContain('短补充指引');

      await jsonRequest(`${daemon.url}${API_ROUTES.paneStop(ws.id, pane.id)}`, 'POST');
    },
  );

  it('saves prompt settings without restarting running panes or interrupting in-flight tasks', async () => {
    const daemon = await startIsolatedDaemon();
    const ws = await createWorkspace(daemon, 'Live Project');
    const taskRes = await jsonRequest<{ task: { id: string; status: string; updatedAt: string } }>(
      `${daemon.url}${API_ROUTES.tasks(ws.id)}`,
      'POST',
      { title: 'In-flight task', status: 'active' },
    );
    expect(taskRes.status).toBe(201);
    const taskBefore = daemon.store.getTask(taskRes.json.task.id)!;

    const quietPane = daemon.store.createPane(ws.id, {
      name: 'Quiet Runner',
      role: 'custom',
      adapterId: 'shell',
      command: process.execPath,
      args: ['-e', 'process.stdin.resume(); setInterval(() => {}, 60000);'],
      permissionScope: 'workspace-write',
      autoRestart: false,
      persistent: false,
    })!;
    const startRes = await jsonRequest<{ runtime: { pid?: number; startedAt?: string; status: string } }>(
      `${daemon.url}${API_ROUTES.paneStart(ws.id, quietPane.id)}`,
      'POST',
    );
    expect(startRes.status).toBe(200);
    const deadline = Date.now() + 3_000;
    let startedRuntime = startRes.json.runtime;
    while ((!startedRuntime.pid || startedRuntime.status === 'exited') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const snapshot = await jsonRequest<{
        panes: Array<{ paneId: string; pid?: number; startedAt?: string; status: string; restartCount: number }>;
      }>(`${daemon.url}${API_ROUTES.workspace(ws.id)}?view=active`, 'GET');
      startedRuntime = snapshot.json.panes.find((pane) => pane.paneId === quietPane.id)!;
    }
    expect(startedRuntime.pid).toBeGreaterThan(0);
    expect(startedRuntime.status).not.toBe('exited');

    await setGlobalGuidance(daemon, 'GLOBAL_SAVE_NO_RESTART');
    await patchWorkspace(daemon, ws.id, {
      projectGuidance: 'PROJECT_SAVE_NO_RESTART',
      inheritGlobalGuidance: true,
    });
    const devPane = ws.panes.find((pane) => pane.role === 'dev')!;
    await patchPane(daemon, ws.id, devPane.id, {
      promptMode: 'append',
      systemPrompt: 'DEV_SAVE_NO_RESTART',
    });

    const snapshotAfter = await jsonRequest<{
      panes: Array<{
        paneId: string;
        pid?: number;
        startedAt?: string;
        status: string;
        restartCount: number;
      }>;
    }>(`${daemon.url}${API_ROUTES.workspace(ws.id)}?view=active`, 'GET');
    const runningAfter = snapshotAfter.json.panes.find((pane) => pane.paneId === quietPane.id)!;
    expect(runningAfter.pid).toBe(startedRuntime.pid);
    expect(runningAfter.startedAt).toBe(startedRuntime.startedAt);
    expect(runningAfter.status).not.toBe('exited');
    expect(runningAfter.restartCount).toBe(0);

    const taskAfter = daemon.store.getTask(taskBefore.id)!;
    expect(taskAfter.status).toBe('active');
    expect(taskAfter.updatedAt).toBe(taskBefore.updatedAt);

    await jsonRequest(`${daemon.url}${API_ROUTES.paneStop(ws.id, quietPane.id)}`, 'POST');
  });
});
