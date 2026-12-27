import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DaemonClient } from '../src/client.js';
import { formatPaneStatus, formatReviewResult, formatTaskDetail, formatTasksList, toCompactTask, formatVerifyResult } from '../src/format.js';
import {
  APP_VERSION,
  HANDOFF_WITHDRAWN_REASON,
  CLI_ADAPTER_LIST,
  GH_CLI_NOT_FOUND_ERROR_CODE,
  HOOK_ENV_VARS,
  PANE_BLOCKED_ERROR_CODE,
  PANE_BUFFER_READ_MODES,
  PANE_WAITING_INPUT_ERROR_CODE,
  PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE,
  SQUAD_TEMPLATES,
  formatBlockedPaneDeliveryError,
  isPaneBlockedForAutomatedDelivery,
  isPaneBufferReadMode,
  maskSensitiveWebhookUrl,
  validateCreateHandoffRequest,
  validateCreatePatrolRequest,
  validateExportPrRequest,
  validateMergeRequest,
  validateSendPaneMessageRequest,
  validateUpdateTaskRequest,
  type Alert,
  type DaemonHealth,
  type ExportPrRequest,
  type HandoffDeliveryStatus,
  type MergePreview,
  type MergeTaskRequest,
  type PaneRuntimeState,
  type PatrolConfig,
  type PatrolRun,
  type PrPreview,
  type Task,
  type TaskDiffResponse,
  type UpdateTaskRequest,
  type WebhookTarget,
  type WorkspaceConfig,
  type WorkspaceRuntimeSummary,
} from '@24hours/shared';
import {
  buildWindowsAddToPathCommand,
  ensureCliShim,
  inspectCliAndSkillsStatus,
  inspectCliBinStatus,
  installCliBin,
  installSkill,
  isManagedCliShimContent,
  isPackagedOrEphemeralPath,
  parseCliArgs,
  resolvePaneTarget,
  resolveSkillDir,
  runCli,
} from '../src/index.js';

interface RecordedRequest {
  method: string;
  url: string;
  pathname: string;
  query: Record<string, string>;
  headers: IncomingMessage['headers'];
  body: unknown;
}

function makePane(overrides: Partial<PaneRuntimeState> = {}): PaneRuntimeState {
  return {
    paneId: 'pane-dev-1',
    workspaceId: 'ws-1',
    name: 'Dev',
    role: 'dev',
    adapterId: 'claude',
    status: 'idle',
    statusSource: 'hook',
    pid: 12345,
    cwd: '/repo',
    cols: 120,
    rows: 36,
    startedAt: '2026-11-21T10:00:00.000Z',
    lastOutputAt: '2026-11-21T10:05:00.000Z',
    restartCount: 0,
    stalled: false,
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    workspaceId: 'ws-1',
    seq: 1,
    title: 'Fix login redirect',
    description: 'Ensure callback preserves query params',
    status: 'active',
    priority: 'high',
    source: 'cli',
    labels: ['auth'],
    archived: false,
    reviewRound: 1,
    maxReviewRounds: 2,
    createdAt: '2026-11-21T10:00:00.000Z',
    updatedAt: '2026-11-21T10:05:00.000Z',
    ...overrides,
  };
}

describe('parseCliArgs', () => {
  it('preserves explicit and positional dash-prefixed literals', () => {
    expect(parseCliArgs(['--message=--dry-run', '--title', '-text', '--', '--dry-run'])).toMatchObject({
      options: { message: '--dry-run', title: '-text' }, positionals: ['--dry-run'],
    });
  });

  it.skipIf(process.platform === 'win32')('preserves task references in the Bash skill examples', () => {
    const command = readFileSync(join(resolveSkillDir(), 'SKILL.md'), 'utf8').match(/^ +24h tasks merge-preview .*--json$/m)![0];
    expect(execFileSync('bash', ['-c', 'function 24h { printf "%s " "$@"; }\n' + command], { encoding: 'utf8' }).trim())
      .toBe('tasks merge-preview #N --json');
  });

  it('parses global flags anywhere alongside command flags and trailing messages', () => {
    const parsed = parseCliArgs([
      '--url',
      'http://127.0.0.1:24999',
      '-w',
      'ws-abc',
      'send',
      'review',
      'Please',
      'check',
      'auth',
      '--if-idle',
      '--force',
      '--no-submit',
      '--json',
      '--token=secret-123',
    ]);

    expect(parsed.globals).toEqual({
      url: 'http://127.0.0.1:24999',
      workspace: 'ws-abc',
      token: 'secret-123',
      json: true,
      help: false,
      version: false,
    });
    expect(parsed.positionals).toEqual(['send', 'review', 'Please', 'check', 'auth']);
    expect(parsed.options['if-idle']).toBe(true);
    expect(parsed.options.force).toBe(true);
    expect(parsed.options['no-submit']).toBe(true);
  });

  it('supports -- separator so message words starting with dashes are preserved', () => {
    const parsed = parseCliArgs(['send', 'dev', '--', '--fix-all', '-v']);
    expect(parsed.positionals).toEqual(['send', 'dev', '--fix-all', '-v']);
    expect(parsed.globals.version).toBe(false);
  });

  it('parses --ansi, --raw, and --queue boolean flags', () => {
    const readParsed = parseCliArgs(['read', 'dev', '--lines', '50', '--ansi']);
    expect(readParsed.positionals).toEqual(['read', 'dev']);
    expect(readParsed.options.lines).toBe('50');
    expect(readParsed.options.ansi).toBe(true);

    const rawParsed = parseCliArgs(['read', 'dev', '--raw']);
    expect(rawParsed.options.raw).toBe(true);

    const queueParsed = parseCliArgs(['handoff', 'review', 'Ready', '--queue', '--if-idle']);
    expect(queueParsed.positionals).toEqual(['handoff', 'review', 'Ready']);
    expect(queueParsed.options.queue).toBe(true);
    expect(queueParsed.options['if-idle']).toBe(true);
  });

  it('parses update target versions without changing the global version flag', () => {
    expect(parseCliArgs(['--version']).globals.version).toBe(true);
    const parsed = parseCliArgs(['update', '--version', 'v0.1.0', '--check', '--json']);
    expect(parsed.globals).toMatchObject({ version: false, json: true });
    expect(parsed.options).toMatchObject({ version: 'v0.1.0', check: true });
    expect(parseCliArgs(['update', '--version=1.2.3', '--format=deb', '--no-verify']).options)
      .toMatchObject({ version: '1.2.3', format: 'deb', 'no-verify': true });
    expect(() => parseCliArgs(['update', '--version', '--json'])).toThrow(/requires a value/);
  });

  it('rejects unknown flags and missing flag values', () => {
    expect(() => parseCliArgs(['--unknown-flag'])).toThrow(/Unknown option/);
    expect(() => parseCliArgs(['--url'])).toThrow(/requires a value/);
  });
});

describe('resolvePaneTarget', () => {
  const panes: PaneRuntimeState[] = [
    makePane({ paneId: 'p-dev', name: 'Dev', role: 'dev', status: 'working' }),
    makePane({ paneId: 'p-rev', name: 'Code Review', role: 'review', status: 'idle' }),
    makePane({ paneId: 'p-adv', name: 'Advisor', role: 'advisor', status: 'idle' }),
  ];

  it('resolves by exact paneId, name, role, and friendly alias', () => {
    expect(resolvePaneTarget(panes, 'p-rev').paneId).toBe('p-rev');
    expect(resolvePaneTarget(panes, 'code review').paneId).toBe('p-rev');
    expect(resolvePaneTarget(panes, 'dev').paneId).toBe('p-dev');
    expect(resolvePaneTarget(panes, 'review').paneId).toBe('p-rev');
    expect(resolvePaneTarget(panes, 'reviewer').paneId).toBe('p-rev');
    expect(resolvePaneTarget(panes, 'advisor').paneId).toBe('p-adv');
  });

  it('prefers non-exited pane when multiple share the same role', () => {
    const dupPanes = [
      makePane({ paneId: 'p-dev-old', name: 'Old Dev', role: 'dev', status: 'exited' }),
      makePane({ paneId: 'p-dev-live', name: 'Live Dev', role: 'dev', status: 'idle' }),
    ];
    expect(resolvePaneTarget(dupPanes, 'dev').paneId).toBe('p-dev-live');
  });

  it('throws descriptive error when target is missing', () => {
    expect(() => resolvePaneTarget(panes, 'nonexistent')).toThrow(/not found/i);
  });
});

describe('24h CLI end-to-end against local mock daemon', () => {
  let server: Server;
  let baseUrl: string;
  let requests: RecordedRequest[] = [];
  let supportsPatrolDryRun = false;

  it('rejects unsupported previews, missing values and ambiguous deletions without writes', async () => {
    const invalid = ['tasks delete #1 --yes --dry-run', 'tasks merge #1 --sha abcdef1 --dry-run',
      'tasks merge #1 --sha abcdef1 --message --dry-run', 'tasks create --title --dry-run',
      'tasks delete #1 --yes --workspace --dry-run', 'workspaces rename ws-1 name --dry-run'];
    for (const action of ['workspaces delete', 'patrols delete', 'webhooks rm', 'tasks delete']) {
      for (const suffix of ['--yes false', '--yes=false', 'other --yes']) invalid.push(action + ' ws-1 ' + suffix);
    }
    for (const command of invalid) {
      expect((await execCli(command.split(' '), { TWENTYFOUR_WORKSPACE_ID: 'ws-1' })).code, command).toBe(2);
    }
    expect(requests.filter(r => r.method !== 'GET')).toEqual([]);
  });
  let mockPanes: PaneRuntimeState[] = [];
  let mockWorkspaces: WorkspaceConfig[] = [];
  let mockSummaries: Record<string, WorkspaceRuntimeSummary> | undefined = undefined;
  let mockTasks: Task[] = [];
  let mockPatrols: PatrolConfig[] = [];
  let mockAlerts: Alert[] = [];
  let mockWebhooks: Array<WebhookTarget & { _secret?: string }> = [];
  let mockWebhookTestOk = true;
  let mockDiffResponse: TaskDiffResponse | null = null;
  let mockBufferResponse: {
    lines: string[];
    cleanLines?: string[];
    raw?: string;
  } = {
    lines: ['line 1: tests running', 'line 2: 12 passed'],
    raw: 'line 1: tests running\nline 2: 12 passed\n',
  };
  let mockNextDelivery: {
    status: HandoffDeliveryStatus;
    error?: string | null;
  } | null = null;
  let mockMergePreviewOverride: Partial<MergePreview> | null = null;
  let mockPrPreviewOverride: Partial<PrPreview> | null = null;

  function findMockTask(rawSegment: string): Task | undefined {
    const decoded = decodeURIComponent(rawSegment);
    const exact = mockTasks.find((t) => t.id === decoded);
    if (exact) return exact;
    const seqMatch = /^#?(\d+)$/.exec(decoded);
    if (seqMatch) {
      const seqNum = Number.parseInt(seqMatch[1]!, 10);
      return mockTasks.find((t) => t.seq === seqNum);
    }
    return undefined;
  }

  async function execCli(
    argv: string[],
    env: NodeJS.ProcessEnv = {},
    cwd?: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, {
      env,
      cwd,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  }

  beforeAll(async () => {
    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody: unknown = undefined;
      if (rawBody.trim().length > 0) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }

      const fullUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const query: Record<string, string> = {};
      fullUrl.searchParams.forEach((v, k) => {
        query[k] = v;
      });

      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        pathname: fullUrl.pathname,
        query,
        headers: req.headers,
        body: parsedBody,
      });

      const sendJson = (status: number, data: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };

      const { pathname } = fullUrl;
      const method = req.method ?? 'GET';

      if (method === 'GET' && pathname === '/api/health') {
        const health: DaemonHealth = {
          ok: true,
          ...(supportsPatrolDryRun ? { capabilities: { patrolDryRun: true } } : {}),
          version: APP_VERSION,
          pid: 4242,
          uptimeSeconds: 125,
          platform: 'linux',
          nodeVersion: process.version,
          sqliteDriver: 'node:sqlite',
          ptyReady: true,
          workspaceCount: mockWorkspaces.length,
          activePaneCount: mockPanes.length,
          startedAt: '2026-11-21T10:00:00.000Z',
        };
        sendJson(200, health);
        return;
      }

      if (method === 'GET' && pathname === '/api/adapters') {
        sendJson(200, {
          adapters: CLI_ADAPTER_LIST.map((a) => ({
            ...a,
            available: a.id === 'claude' || a.id === 'shell',
            binaryPath: `/usr/bin/${a.command}`,
            version: '1.2.3',
          })),
          templates: [...SQUAD_TEMPLATES],
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/workspaces') {
        sendJson(200, {
          workspaces: mockWorkspaces,
          ...(mockSummaries ? { summaries: mockSummaries } : {}),
        });
        return;
      }

      const wsItemMatch = /^\/api\/workspaces\/([^/]+)$/.exec(pathname);
      if (wsItemMatch) {
        const wid = decodeURIComponent(wsItemMatch[1]!);
        const wsIdx = mockWorkspaces.findIndex((w) => w.id === wid);
        if (wsIdx < 0) {
          sendJson(404, { error: { code: 'WORKSPACE_NOT_FOUND', message: `Workspace ${wid} not found` } });
          return;
        }
        if (method === 'GET') {
          sendJson(200, { workspace: mockWorkspaces[wsIdx]! });
          return;
        }
        if (method === 'PATCH') {
          const body = parsedBody as { name?: string };
          mockWorkspaces[wsIdx] = {
            ...mockWorkspaces[wsIdx]!,
            ...(body.name ? { name: body.name } : {}),
          };
          sendJson(200, { workspace: mockWorkspaces[wsIdx]! });
          return;
        }
        if (method === 'DELETE') {
          mockWorkspaces.splice(wsIdx, 1);
          sendJson(200, { deleted: true });
          return;
        }
      }

      if (method === 'POST' && pathname === '/api/workspaces') {
        const body = parsedBody as { name: string; repoPath: string; defaultBranch?: string };
        const created: WorkspaceConfig = {
          id: 'ws-created',
          name: body.name,
          repoPath: body.repoPath,
          defaultBranch: body.defaultBranch ?? 'main',
          worktreeEnabled: true,
          maxReviewRounds: 2,
          draftWaitMs: 15000,
          stallTimeoutMs: 600000,
          verifyCommands: [],
          panes: [],
          patrols: [],
          autoStartPanes: false,
          createdAt: '2026-11-21T10:00:00.000Z',
          updatedAt: '2026-11-21T10:00:00.000Z',
        };
        mockWorkspaces.push(created);
        sendJson(201, { workspace: created });
        return;
      }

      if (method === 'GET' && /^\/api\/workspaces\/[^/]+\/panes$/.test(pathname)) {
        sendJson(200, { panes: mockPanes });
        return;
      }

      const paneActionMatch = /^\/api\/workspaces\/([^/]+)\/panes\/([^/]+)\/(start|stop|restart|interrupt)$/.exec(
        pathname,
      );
      if (method === 'POST' && paneActionMatch) {
        const paneId = decodeURIComponent(paneActionMatch[2]!);
        const action = paneActionMatch[3]!;
        const target = mockPanes.find((p) => p.paneId === paneId);
        if (!target) {
          sendJson(404, { error: { code: 'PANE_NOT_FOUND', message: `Pane ${paneId} not found` } });
          return;
        }
        const nextStatus =
          action === 'stop' ? 'exited' : action === 'interrupt' ? 'idle' : 'working';
        target.status = nextStatus;
        sendJson(200, { runtime: { ...target } });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/workspaces/ws-1/panes/') && pathname.endsWith('/buffer')) {
        const paneId = pathname.split('/')[5]!;
        if (query.mode !== undefined && !isPaneBufferReadMode(query.mode)) {
          sendJson(400, {
            error: {
              code: 'VALIDATION_ERROR',
              message: `Invalid buffer mode "${query.mode}". Valid modes: ${PANE_BUFFER_READ_MODES.join(', ')}.`,
            },
          });
          return;
        }
        const includeRaw = query.raw === '1' || query.ansi === '1' || query.mode === 'raw';
        const effectiveMode = includeRaw ? 'raw' : (query.mode ?? 'unwrapped');
        if (includeRaw) {
          sendJson(200, {
            paneId,
            mode: 'raw',
            lines: mockBufferResponse.lines,
            raw: mockBufferResponse.raw,
          });
        } else {
          sendJson(200, {
            paneId,
            mode: effectiveMode,
            lines: mockBufferResponse.lines,
            ...(mockBufferResponse.cleanLines ? { cleanLines: mockBufferResponse.cleanLines } : {}),
            ...(mockBufferResponse.raw !== undefined ? { raw: mockBufferResponse.raw } : {}),
          });
        }
        return;
      }

      if (method === 'POST' && pathname.startsWith('/api/workspaces/ws-1/panes/') && pathname.endsWith('/send')) {
        const paneId = pathname.split('/')[5]!;
        const validated = validateSendPaneMessageRequest(parsedBody);
        if (!validated.ok) {
          sendJson(400, {
            error: { code: 'VALIDATION_ERROR', message: validated.errors.join('; ') },
          });
          return;
        }
        const body = parsedBody as Record<string, unknown>;
        const task = validated.data.taskId ? findMockTask(validated.data.taskId) : undefined;
        if (validated.data.taskId && !task) {
          sendJson(404, { error: { code: 'TASK_NOT_FOUND', message: `Task ${validated.data.taskId} not found` } });
          return;
        }
        const target = mockPanes.find((p) => p.paneId === paneId);
        const queueRequested =
          body.queueIfStopped === true || body.deliveryMode === 'queue_if_stopped';
        let deliveryStatus: HandoffDeliveryStatus;
        let deliveryError: string | null = null;
        if (mockNextDelivery) {
          deliveryStatus = mockNextDelivery.status;
          deliveryError = mockNextDelivery.error ?? null;
        } else if (target?.status === 'exited') {
          if (queueRequested) {
            deliveryStatus = 'queued';
          } else {
            deliveryStatus = 'failed';
            deliveryError = `Target pane ${paneId} is stopped (pass --queue to queue until started)`;
          }
        } else if (
          target &&
          isPaneBlockedForAutomatedDelivery(target.status) &&
          body.allowWhenBlocked !== true
        ) {
          deliveryStatus = 'failed';
          deliveryError = formatBlockedPaneDeliveryError(
            target.name,
            target.paneId,
            target.status,
            target.statusDetail,
          ).message;
        } else {
          deliveryStatus = body.respectDraftShield ? 'waiting_draft_shield' : 'delivered';
        }
        sendJson(200, {
          handoff: {
            id: 'hoff-1',
            workspaceId: 'ws-1',
            taskId: task?.id,
            toPaneId: paneId,
            toRole: target?.role ?? 'custom',
            fromPaneId: body.fromPaneId,
            kind: body.kind ?? 'human_note',
            message: String(body.text ?? ''),
            escalatedToAdvisor: body.kind === 'advisor_escalation',
            deliveryStatus,
            deliveryError,
            respectDraftShield: Boolean(body.respectDraftShield),
            waitForIdle: Boolean(body.waitForIdle),
            createdAt: '2026-11-21T10:06:00.000Z',
          },
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/workspaces/ws-1/tasks') {
        sendJson(200, { tasks: mockTasks });
        return;
      }

      if (method === 'POST' && pathname === '/api/workspaces/ws-1/tasks') {
        const body = parsedBody as {
          title: string;
          description?: string;
          conclusion?: string;
          priority?: Task['priority'];
          status?: Task['status'];
          assignedPaneId?: string;
        };
        const nextSeq =
          mockTasks.reduce((max, t) => Math.max(max, t.seq ?? 0), 0) + 1;
        const created = makeTask({
          id: 'task-new',
          seq: nextSeq,
          title: body.title,
          description: body.description ?? '',
          conclusion: body.conclusion ?? null,
          priority: body.priority ?? 'medium',
          status: body.status ?? 'inbox',
          ...(body.assignedPaneId ? { assignedPaneId: body.assignedPaneId } : {}),
        });
        mockTasks.push(created);
        sendJson(201, { task: created });
        return;
      }

      const taskRouteMatch = /^\/api\/workspaces\/ws-1\/tasks\/([^/]+)((?:\/[^/]+)*)?$/.exec(pathname);
      if (taskRouteMatch) {
        const rawTaskSegment = taskRouteMatch[1]!;
        const subAction = taskRouteMatch[2] ?? '';
        const matchedTask = findMockTask(rawTaskSegment);

        if (method === 'GET' && subAction === '/diff') {
          const diff: TaskDiffResponse = mockDiffResponse ?? {
            taskId: matchedTask?.id ?? decodeURIComponent(rawTaskSegment),
            workspaceId: 'ws-1',
            baseBranch: 'main',
            headBranch: '24h/fix-login-redirect',
            headSha: 'abc1234def5678',
            files: [
              {
                path: query.file || 'src/auth.ts',
                status: 'modified',
                additions: 2,
                deletions: 1,
                isBinary: false,
                hunks: [
                  {
                    header: '@@ -10,3 +10,4 @@ export function redirect()',
                    oldStart: 10,
                    oldLines: 3,
                    newStart: 10,
                    newLines: 4,
                    lines: [
                      { kind: 'context', content: 'const next = url.search;' },
                      { kind: 'del', content: 'return "/home";' },
                      { kind: 'add', content: 'return `/home${next}`;' },
                      { kind: 'add', content: '// preserve query params' },
                    ],
                  },
                ],
              },
            ],
            totalAdditions: 2,
            totalDeletions: 1,
            totalFiles: 1,
            truncated: false,
            generatedAt: '2026-11-21T10:15:00.000Z',
          };
          sendJson(200, diff);
          return;
        }

        if (method === 'GET' && subAction === '') {
          if (!matchedTask) {
            sendJson(404, { error: { code: 'TASK_NOT_FOUND', message: `Task ${rawTaskSegment} not found` } });
            return;
          }
          sendJson(200, {
            task: matchedTask,
            events: [
              {
                id: 'ev-1',
                taskId: matchedTask.id,
                workspaceId: 'ws-1',
                type: 'created',
                actor: 'cli',
                summary: 'Created task',
                createdAt: '2026-11-21T10:00:00.000Z',
              },
            ],
            handoffs: [],
          });
          return;
        }

        if (method === 'DELETE' && subAction === '') {
          if (!matchedTask) {
            sendJson(404, {
              error: {
                code: 'TASK_NOT_FOUND',
                message: `Task ${decodeURIComponent(rawTaskSegment)} not found`,
              },
            });
            return;
          }
          mockTasks.splice(mockTasks.indexOf(matchedTask), 1);
          sendJson(200, { deleted: true });
          return;
        }

        if (method === 'PATCH' && subAction === '') {
          if (!matchedTask) {
            sendJson(404, { error: { code: 'TASK_NOT_FOUND', message: `Task ${rawTaskSegment} not found` } });
            return;
          }
          const validated = validateUpdateTaskRequest(parsedBody);
          if (!validated.ok) {
            sendJson(400, {
              error: { code: 'VALIDATION_ERROR', message: validated.errors.join('; ') },
            });
            return;
          }
          const body = parsedBody as UpdateTaskRequest;
          const updated: Task = {
            ...matchedTask,
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...(body.description !== undefined ? { description: body.description } : {}),
            ...(body.priority !== undefined ? { priority: body.priority } : {}),
            ...(body.status !== undefined ? { status: body.status } : {}),
            ...(body.archived !== undefined ? { archived: body.archived } : {}),
            ...(body.conclusion !== undefined ? { conclusion: body.conclusion } : {}),
            ...(body.labels !== undefined ? { labels: body.labels } : {}),
            ...(body.assignedPaneId !== undefined
              ? { assignedPaneId: body.assignedPaneId ?? undefined }
              : {}),
          };
          const idx = mockTasks.findIndex((t) => t.id === matchedTask.id);
          if (idx >= 0) mockTasks[idx] = updated;
          sendJson(200, { task: updated });
          return;
        }

        if (method === 'POST' && subAction === '/handoff') {
          const decodedTaskId = decodeURIComponent(rawTaskSegment);
          const validated = validateCreateHandoffRequest(parsedBody);
          if (!validated.ok) {
            sendJson(400, {
              error: { code: 'VALIDATION_ERROR', message: validated.errors.join('; ') },
            });
            return;
          }
          const body = parsedBody as {
            toPaneId: string;
            kind: string;
            message: string;
            fromPaneId?: string;
            allowWhenBlocked?: boolean;
            queueIfStopped?: boolean;
            deliveryMode?: string;
          };
          const target = mockPanes.find((p) => p.paneId === body.toPaneId);
          const escalated = body.kind === 'advisor_escalation';
          const hasAdvisorPane = mockPanes.some((p) => p.role === 'advisor');
          const queueRequested =
            body.queueIfStopped === true || body.deliveryMode === 'queue_if_stopped';
          let deliveryStatus: HandoffDeliveryStatus = 'delivered';
          let deliveryError: string | null = null;
          if (mockNextDelivery) {
            deliveryStatus = mockNextDelivery.status;
            deliveryError = mockNextDelivery.error ?? null;
          } else if (escalated && !hasAdvisorPane) {
            deliveryStatus = 'failed';
            deliveryError =
              'No Advisor pane is configured in this workspace; human review is required.';
          } else if (target?.status === 'exited') {
            if (queueRequested) {
              deliveryStatus = 'queued';
            } else {
              deliveryStatus = 'failed';
              deliveryError = `Target pane ${body.toPaneId} is stopped`;
            }
          } else if (
            target &&
            isPaneBlockedForAutomatedDelivery(target.status) &&
            body.allowWhenBlocked !== true
          ) {
            deliveryStatus = 'failed';
            deliveryError = formatBlockedPaneDeliveryError(
              target.name,
              target.paneId,
              target.status,
              target.statusDetail,
            ).message;
          }
          const resolvedTask = matchedTask ?? makeTask({ id: decodedTaskId });
          sendJson(200, {
            handoff: {
              id: `hoff-${resolvedTask.id}`,
              workspaceId: 'ws-1',
              taskId: resolvedTask.id,
              fromPaneId: body.fromPaneId,
              toPaneId: body.toPaneId,
              toRole: target?.role ?? (body.toPaneId === 'p-adv' ? 'advisor' : 'review'),
              kind: body.kind,
              message: body.message,
              round: 2,
              maxRounds: 2,
              escalatedToAdvisor: escalated,
              deliveryStatus,
              deliveryError,
              respectDraftShield: true,
              createdAt: '2026-11-21T10:07:00.000Z',
            },
            task: {
              ...resolvedTask,
              status: 'review',
              reviewRound: 2,
              ...(escalated && !hasAdvisorPane
                ? {
                    metadata: {
                      ...(resolvedTask.metadata ?? {}),
                      escalatedToAdvisor: true,
                      needsHumanReview: true,
                    },
                  }
                : {}),
            },
            escalated,
          });
          return;
        }

        if (method === 'POST' && subAction === '/verify') {
          if (!matchedTask) {
            sendJson(404, { error: { code: 'TASK_NOT_FOUND', message: `Task ${rawTaskSegment} not found` } });
            return;
          }
          sendJson(200, {
            result: {
              id: 'ver-1',
              taskId: matchedTask.id,
              headSha: 'abc1234',
              passed: true,
              steps: [
                {
                  commandId: 'test',
                  name: 'Unit tests',
                  command: 'pnpm test',
                  exitCode: 0,
                  passed: true,
                  durationMs: 320,
                  outputTail: 'ok',
                },
              ],
              startedAt: '2026-11-21T10:08:00.000Z',
              finishedAt: '2026-11-21T10:08:01.000Z',
            },
            task: { ...matchedTask, verifiedSha: 'abc1234' },
          });
          return;
        }

        if (method === 'POST' && subAction === '/review') {
          if (!matchedTask) {
            sendJson(404, { error: { code: 'TASK_NOT_FOUND', message: `Task ${rawTaskSegment} not found` } });
            return;
          }
          const body = parsedBody as {
            reviewerPaneId: string;
            decision: 'approved' | 'changes_requested' | 'escalated';
            summary: string;
          };
          sendJson(200, {
            verdict: {
              round: 2,
              decision: body.decision,
              reviewerPaneId: body.reviewerPaneId,
              summary: body.summary,
              createdAt: '2026-11-21T10:09:00.000Z',
            },
            task: {
              ...matchedTask,
              status: body.decision === 'approved' ? 'ready' : 'review',
              reviewRound: 2,
            },
            escalated: body.decision === 'escalated',
          });
          return;
        }

        if (method === 'POST' && subAction === '/decision') {
          if (!matchedTask) {
            sendJson(404, { error: { code: 'TASK_NOT_FOUND', message: `Task ${rawTaskSegment} not found` } });
            return;
          }
          const body = parsedBody as {
            scope: 'direct' | 'single' | 'dual';
            verification: 'required' | 'not_required';
            rationale: string;
            headSha?: string;
            adjudication?: string;
            reusedEvidence?: string[];
            callerPaneId?: string;
          };
          const decision = {
            headSha: body.headSha ?? 'abc1234def5678',
            scope: body.scope,
            verification: body.verification,
            rationale: body.rationale,
            byPaneId: body.callerPaneId ?? 'p-adv',
            byPaneName: 'Advisor',
            recordedAt: '2026-11-21T10:09:30.000Z',
            ...(body.adjudication ? { adjudication: body.adjudication } : {}),
            ...(body.reusedEvidence ? { reusedEvidence: body.reusedEvidence } : {}),
          };
          sendJson(200, {
            decision,
            task: {
              ...matchedTask,
              status: body.scope === 'direct' ? 'ready' : matchedTask.status,
              metadata: { ...(matchedTask.metadata ?? {}), reviewDecision: decision },
            },
          });
          return;
        }

        if (method === 'POST' && subAction === '/feedback') {
          if (!matchedTask) {
            sendJson(404, { error: { code: 'TASK_NOT_FOUND', message: `Task ${rawTaskSegment} not found` } });
            return;
          }
          const body = parsedBody as { text: string; kind: 'requirement' | 'suggestion' };
          const feedback = {
            id: 'fb-test-1',
            text: body.text,
            kind: body.kind,
            status: 'open',
            createdAt: '2026-11-21T10:10:00.000Z',
            source: 'human',
          };
          sendJson(200, { feedback, task: matchedTask });
          return;
        }

        const feedbackResolveMatch = subAction.match(/^\/feedback\/([^/]+)\/resolve$/);
        if (method === 'POST' && feedbackResolveMatch) {
          if (!matchedTask) {
            sendJson(404, { error: { code: 'TASK_NOT_FOUND', message: `Task ${rawTaskSegment} not found` } });
            return;
          }
          const body = parsedBody as { conclusion: string; evidence: string; headSha?: string; callerPaneId?: string };
          const feedback = {
            id: decodeURIComponent(feedbackResolveMatch[1]!),
            text: 'Requirement text',
            kind: 'requirement',
            status: 'resolved',
            createdAt: '2026-11-21T10:10:00.000Z',
            source: 'human',
            resolution: {
              conclusion: body.conclusion,
              evidence: body.evidence,
              headSha: body.headSha ?? 'abc1234def5678',
              resolvedAt: '2026-11-21T10:11:00.000Z',
              resolvedBy: body.callerPaneId
                ? { type: 'advisor', paneId: body.callerPaneId, paneName: 'Advisor' }
                : { type: 'human' },
            },
          };
          sendJson(200, { feedback, task: matchedTask });
          return;
        }

        if (method === 'GET' && subAction === '/merge-preview') {
          if (!matchedTask) {
            sendJson(404, { error: { code: 'TASK_NOT_FOUND', message: `Task ${rawTaskSegment} not found` } });
            return;
          }
          const preview: MergePreview = {
            taskId: matchedTask.id,
            workspaceId: 'ws-1',
            sourceBranch: matchedTask.branchName ?? '24h/fix-login-redirect',
            targetBranch: 'main',
            worktreePath: '/repo/.24hours/worktrees/task-1',
            headSha: 'abc1234def5678',
            targetSha: '1'.repeat(40),
            verifiedSha: 'abc1234def5678',
            reviewedSha: 'abc1234def5678',
            shaMatchesVerification: true,
            shaMatchesReview: true,
            verificationOptional: false,
            canMerge: true,
            hasWorktreeChanges: false,
            hasMainRepoChanges: false,
            aheadCount: 3,
            behindCount: 1,
            canFastForward: false,
            conflictFiles: [],
            mergeAuthority: 'either',
            recommendedCommitMessage: 'Merge 24h/fix-login-redirect: Fix OAuth callback redirect',
            commitMessageHint: null,
            diffStat: ' 2 files changed, 42 insertions(+), 7 deletions(-)',
            filesChanged: [
              { path: 'src/auth.ts', insertions: 30, deletions: 5, status: 'M' },
              { path: 'test/auth.test.ts', insertions: 12, deletions: 2, status: 'M' },
            ],
            warnings: [],
            ...(mockMergePreviewOverride ?? {}),
          };
          sendJson(200, { preview });
          return;
        }

        if (method === 'GET' && subAction === '/pr-preview') {
          if (!matchedTask) {
            sendJson(404, { error: { code: 'TASK_NOT_FOUND', message: `Task ${rawTaskSegment} not found` } });
            return;
          }
          const preview: PrPreview = {
            taskId: matchedTask.id,
            workspaceId: 'ws-1',
            sourceBranch: matchedTask.branchName ?? '24h/fix-login-redirect',
            baseBranch: query.base ?? 'main',
            worktreePath: '/repo/.24hours/worktrees/task-1',
            headSha: 'abc1234def5678901234567890abcdef12345678',
            aheadCount: 3,
            behindCount: 0,
            hasWorktreeChanges: false,
            verifiedSha: 'abc1234def5678901234567890abcdef12345678',
            reviewedSha: 'abc1234def5678901234567890abcdef12345678',
            shaMatchesVerification: true,
            shaMatchesReview: true,
            verificationOptional: false,
            reviewRequiredForReadyPr: true,
            ghAvailable: true,
            ghVersion: 'gh version 2.65.0',
            ghAuthenticated: true,
            ghStatusCode: 'ready',
            remotes: [
              {
                name: 'origin',
                fetchUrl: 'https://github.com/acme/demo.git',
                pushUrl: 'https://github.com/acme/demo.git',
              },
            ],
            defaultRemote: query.remote ?? 'origin',
            suggestedTitle: matchedTask.title,
            suggestedBody: '## Summary\n\nAuto-generated summary',
            canExport: true,
            canExportDraft: true,
            blockers: [],
            warnings: [],
            ...(mockPrPreviewOverride ?? {}),
          };
          sendJson(200, { preview });
          return;
        }

        if (method === 'POST' && subAction === '/export-pr') {
          if (!matchedTask) {
            sendJson(404, { error: { code: 'TASK_NOT_FOUND', message: `Task ${rawTaskSegment} not found` } });
            return;
          }
          if (req.headers['x-pane-id'] !== undefined || req.headers['x-hook-token'] !== undefined) {
            sendJson(403, {
              error: {
                code: PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE,
                message: 'PR export forbidden from managed panes.',
              },
            });
            return;
          }
          const validated = validateExportPrRequest(parsedBody);
          if (!validated.ok) {
            sendJson(400, {
              error: { code: 'VALIDATION_ERROR', message: validated.errors.join('; ') },
            });
            return;
          }
          const body = parsedBody as ExportPrRequest;
          const isDraft = body.draft === true;
          const prUrl = 'https://github.com/acme/demo/pull/42';
          const updatedTask: Task = {
            ...matchedTask,
            prUrl,
            prNumber: 42,
            prDraft: isDraft,
            prHeadSha: body.expectedHeadSha,
            prRemote: body.remote ?? 'origin',
            prBaseBranch: body.baseBranch ?? 'main',
            prCreatedAt: '2026-11-21T10:30:00.000Z',
          };
          const idx = mockTasks.findIndex((t) => t.id === matchedTask.id);
          if (idx >= 0) mockTasks[idx] = updatedTask;
          sendJson(200, {
            result: {
              ok: true,
              prUrl,
              prNumber: 42,
              draft: isDraft,
              alreadyExisted: false,
              remote: body.remote ?? 'origin',
              sourceBranch: matchedTask.branchName ?? '24h/fix-login-redirect',
              baseBranch: body.baseBranch ?? 'main',
              headSha: body.expectedHeadSha,
              pushed: true,
            },
            task: updatedTask,
          });
          return;
        }

        if (method === 'POST' && subAction === '/merge') {
          if (!matchedTask) {
            sendJson(404, { error: { code: 'TASK_NOT_FOUND', message: `Task ${rawTaskSegment} not found` } });
            return;
          }
          const validated = validateMergeRequest(parsedBody);
          if (!validated.ok) {
            sendJson(400, {
              error: { code: 'VALIDATION_ERROR', message: validated.errors.join('; ') },
            });
            return;
          }
          const body = parsedBody as MergeTaskRequest;
          const paneHeader = typeof req.headers['x-pane-id'] === 'string' ? req.headers['x-pane-id'] : undefined;
          const mergedTask: Task = {
            ...matchedTask,
            status: 'done',
            mergedSha: 'deadbeef1234',
          };
          const idx = mockTasks.findIndex((t) => t.id === matchedTask.id);
          if (idx >= 0) mockTasks[idx] = mergedTask;
          sendJson(200, {
            result: {
              ok: true,
              taskId: matchedTask.id,
              mergedSha: 'deadbeef1234',
              headSha: body.expectedHeadSha,
              targetBranch: 'main',
              strategy: body.strategy ?? 'merge',
              pushed: false,
              worktreeCleaned: Boolean(body.cleanupWorktree),
              mergedBy: paneHeader ? 'advisor' : 'human',
              ...(paneHeader ? { mergedByPaneId: paneHeader } : {}),
              mergedAt: '2026-11-21T10:12:00.000Z',
            },
            task: mergedTask,
          });
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/workspaces/ws-1/patrols') {
        sendJson(200, { patrols: mockPatrols, recentRuns: [] });
        return;
      }

      if (method === 'POST' && pathname === '/api/workspaces/ws-1/patrols') {
        const validated = validateCreatePatrolRequest(parsedBody);
        if (!validated.ok) {
          sendJson(400, {
            error: { code: 'VALIDATION_ERROR', message: validated.errors.join('; ') },
          });
          return;
        }
        const body = validated.data;
        const created: PatrolConfig = {
          id: `pat-${mockPatrols.length + 1}`,
          workspaceId: 'ws-1',
          name: body.name,
          enabled: body.enabled ?? true,
          kind: body.kind,
          diffMode: body.diffMode ?? 'snapshot',
          intervalSeconds: body.intervalSeconds,
          command: body.command,
          url: body.url,
          targetPaneId: body.targetPaneId,
          createTaskOnTrigger: body.createTaskOnTrigger ?? true,
          wakePaneOnTrigger: body.wakePaneOnTrigger ?? true,
          promptTemplate: body.promptTemplate,
          dedupWindowSeconds: body.dedupWindowSeconds ?? 600,
        };
        mockPatrols.push(created);
        sendJson(201, { patrol: created });
        return;
      }

      const patrolMatch = /^\/api\/workspaces\/ws-1\/patrols\/([^/]+)(\/run)?$/.exec(pathname);
      if (patrolMatch) {
        const patId = decodeURIComponent(patrolMatch[1]!);
        const isRun = patrolMatch[2] === '/run';
        const patIdx = mockPatrols.findIndex((p) => p.id === patId);
        if (patIdx < 0) {
          sendJson(404, { error: { code: 'PATROL_NOT_FOUND', message: `Patrol ${patId} not found` } });
          return;
        }
        if (isRun && method === 'POST') {
          if ((parsedBody as { dryRun?: boolean })?.dryRun) {
            sendJson(200, { preview: { outcome: 'quiet', wouldTrigger: false, reason: 'open_finding', exitCode: 0,
              durationMs: 12, checkedAt: '2026-11-21T10:15:00.042Z' } });
            return;
          }
          const run: PatrolRun = {
            id: 'run-1',
            patrolId: patId,
            workspaceId: 'ws-1',
            outcome: 'quiet',
            durationMs: 42,
            startedAt: '2026-11-21T10:15:00.000Z',
            finishedAt: '2026-11-21T10:15:00.042Z',
          };
          sendJson(200, { run });
          return;
        }
        if (method === 'PATCH') {
          const body = parsedBody as { enabled?: boolean };
          mockPatrols[patIdx] = {
            ...mockPatrols[patIdx]!,
            ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          };
          sendJson(200, { patrol: mockPatrols[patIdx]! });
          return;
        }
        if (method === 'DELETE') {
          mockPatrols.splice(patIdx, 1);
          sendJson(200, { deleted: true });
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/workspaces/ws-1/alerts') {
        const onlyUnacked = query.unacknowledged === 'true';
        sendJson(200, {
          alerts: onlyUnacked ? mockAlerts.filter((a) => !a.acknowledged) : mockAlerts,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/workspaces/ws-1/alerts/ack-all') {
        const alerts = mockAlerts.filter(item => !item.acknowledged);
        for (const item of alerts) item.acknowledged = true;
        sendJson(200, { alerts, acknowledgedCount: alerts.length });
        return;
      }

      const alertAckMatch = /^\/api\/workspaces\/ws-1\/alerts\/([^/]+)\/ack$/.exec(pathname);
      if (method === 'POST' && alertAckMatch) {
        const alertId = decodeURIComponent(alertAckMatch[1]!);
        const target = mockAlerts.find((a) => a.id === alertId);
        if (!target) {
          sendJson(404, { error: { code: 'ALERT_NOT_FOUND', message: `Alert ${alertId} not found` } });
          return;
        }
        target.acknowledged = true;
        target.acknowledgedAt = '2026-11-21T10:20:00.000Z';
        sendJson(200, { alert: { ...target } });
        return;
      }

      if (method === 'POST' && pathname === '/api/hooks/event') {
        sendJson(200, { ok: true, status: 'idle' });
        return;
      }

      if (pathname === '/api/webhooks') {
        if (method === 'GET') {
          sendJson(200, {
            webhooks: mockWebhooks.map(({ _secret: _s, ...pub }) => ({
              ...pub,
              url: maskSensitiveWebhookUrl(pub.url),
            })),
          });
          return;
        }
        if (method === 'POST') {
          const body = parsedBody as {
            name: string;
            url: string;
            template?: WebhookTarget['template'];
            enabled?: boolean;
            alertKinds?: WebhookTarget['alertKinds'];
            workspaceId?: string | null;
            chatId?: string | null;
            allowPrivateHost?: boolean;
            secret?: string | null;
          };
          const secretVal = typeof body.secret === 'string' && body.secret.trim() ? body.secret.trim() : undefined;
          const created: WebhookTarget & { _secret?: string } = {
            id: `whk-${mockWebhooks.length + 1}`,
            name: body.name,
            url: body.url,
            template: body.template ?? 'generic',
            enabled: body.enabled ?? true,
            alertKinds: body.alertKinds ?? ['merge_ready'],
            workspaceId: body.workspaceId ?? undefined,
            chatId: body.chatId ?? undefined,
            allowPrivateHost: body.allowPrivateHost === true,
            hasSecret: Boolean(secretVal),
            createdAt: '2026-11-21T10:00:00.000Z',
            updatedAt: '2026-11-21T10:00:00.000Z',
            _secret: secretVal,
          };
          mockWebhooks.push(created);
          const { _secret: _s, ...pub } = created;
          sendJson(201, { webhook: { ...pub, url: maskSensitiveWebhookUrl(pub.url) } });
          return;
        }
      }

      const webhookMatch = /^\/api\/webhooks\/([^/]+)(\/test)?$/.exec(pathname);
      if (webhookMatch) {
        const whId = decodeURIComponent(webhookMatch[1]!);
        const isTest = webhookMatch[2] === '/test';
        const idx = mockWebhooks.findIndex((w) => w.id === whId);
        if (idx < 0) {
          sendJson(404, { error: { code: 'WEBHOOK_NOT_FOUND', message: `Webhook ${whId} not found` } });
          return;
        }
        if (isTest && method === 'POST') {
          const cur = mockWebhooks[idx]!;
          const { _secret: _s, ...pub } = cur;
          const maskedPub = { ...pub, url: maskSensitiveWebhookUrl(pub.url) };
          if (mockWebhookTestOk) {
            sendJson(200, { ok: true, statusCode: 200, latencyMs: 14, webhook: { ...maskedPub, lastStatus: 200 } });
          } else {
            sendJson(200, {
              ok: false,
              statusCode: 502,
              latencyMs: 25,
              error: 'HTTP 502',
              webhook: { ...maskedPub, lastStatus: 502, lastError: 'HTTP 502' },
            });
          }
          return;
        }
        if (method === 'PATCH') {
          const body = parsedBody as Record<string, unknown>;
          const cur = mockWebhooks[idx]!;
          const nextSecret =
            body.secret === undefined
              ? cur._secret
              : typeof body.secret === 'string' && body.secret.trim()
                ? body.secret.trim()
                : undefined;
          const updated: WebhookTarget & { _secret?: string } = {
            ...cur,
            ...(typeof body.name === 'string' ? { name: body.name } : {}),
            ...(typeof body.url === 'string' ? { url: body.url } : {}),
            ...(typeof body.template === 'string'
              ? { template: body.template as WebhookTarget['template'] }
              : {}),
            ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(Array.isArray(body.alertKinds)
              ? { alertKinds: body.alertKinds as WebhookTarget['alertKinds'] }
              : {}),
            ...(body.workspaceId !== undefined
              ? { workspaceId: typeof body.workspaceId === 'string' ? body.workspaceId : undefined }
              : {}),
            ...(body.chatId !== undefined
              ? { chatId: typeof body.chatId === 'string' ? body.chatId : undefined }
              : {}),
            ...(typeof body.allowPrivateHost === 'boolean'
              ? { allowPrivateHost: body.allowPrivateHost }
              : {}),
            hasSecret: Boolean(nextSecret),
            _secret: nextSecret,
          };
          mockWebhooks[idx] = updated;
          const { _secret: _s, ...pub } = updated;
          sendJson(200, { webhook: { ...pub, url: maskSensitiveWebhookUrl(pub.url) } });
          return;
        }
        if (method === 'DELETE') {
          mockWebhooks.splice(idx, 1);
          sendJson(200, { deleted: true });
          return;
        }
      }

      sendJson(404, { error: { code: 'NOT_FOUND', message: `No mock route for ${method} ${pathname}` } });
    });

    await new Promise<void>((resolveListen) => {
      server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  });

  beforeEach(() => {
    requests = [];
    mockPanes = [
      makePane({ paneId: 'p-dev', name: 'Dev', role: 'dev', status: 'working' }),
      makePane({ paneId: 'p-rev', name: 'Review', role: 'review', status: 'idle' }),
      makePane({ paneId: 'p-adv', name: 'Advisor', role: 'advisor', status: 'idle' }),
    ];
    mockWorkspaces = [
      {
        id: 'ws-1',
        name: '24hours',
        repoPath: '/repo/24hours',
        defaultBranch: 'main',
        worktreeEnabled: true,
        maxReviewRounds: 2,
        draftWaitMs: 15000,
        stallTimeoutMs: 600000,
        verifyCommands: [],
        panes: [],
        patrols: [],
        autoStartPanes: true,
        createdAt: '2026-11-21T10:00:00.000Z',
        updatedAt: '2026-11-21T10:00:00.000Z',
      },
    ];
    mockTasks = [makeTask()];
    mockSummaries = undefined;
    mockPatrols = [];
    mockAlerts = [];
    mockWebhooks = [];
    mockWebhookTestOk = true;
    mockDiffResponse = null;
    mockBufferResponse = {
      lines: ['line 1: tests running', 'line 2: 12 passed'],
      raw: 'line 1: tests running\nline 2: 12 passed\n',
    };
    mockNextDelivery = null;
    mockMergePreviewOverride = null;
    mockPrPreviewOverride = null;
  });

  it('prints help and version without network calls', async () => {
    const helpRes = await execCli(['help'], { TWENTYFOUR_API_URL: baseUrl });
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain('24h handoff');
    expect(helpRes.stdout).toContain('24h hook');
    expect(helpRes.stdout).toContain('24h tasks delete <id|#N> --yes');
    expect(helpRes.stdout).toContain('--ansi');
    expect(helpRes.stdout).toContain('--queue');
    expect(helpRes.stdout).toContain('24h update --check');
    expect(helpRes.stdout).toContain('--no-verify');

    const verRes = await execCli(['--version']);
    expect(verRes.code).toBe(0);
    expect(verRes.stdout.trim()).toBe(APP_VERSION);
    expect(requests).toHaveLength(0);
  });

  it('fetches health, adapters, and sends bearer auth token', async () => {
    const healthRes = await execCli(['health', '--json'], {
      TWENTYFOUR_API_URL: baseUrl,
      TWENTYFOUR_AUTH_TOKEN: 'tok-xyz',
    });
    expect(healthRes.code).toBe(0);
    expect(JSON.parse(healthRes.stdout).pid).toBe(4242);
    expect(requests[0]?.headers.authorization).toBe('Bearer tok-xyz');

    const adapterRes = await execCli(['adapters', '--url', baseUrl]);
    expect(adapterRes.code).toBe(0);
    expect(adapterRes.stdout).toContain('CLI Adapters:');
    expect(adapterRes.stdout).toContain('Claude Code');
    expect(adapterRes.stdout).toContain('squad-3pane');
  });

  it('lists, shows, and creates workspaces and accepts singular task/workspace aliases', async () => {
    const listRes = await execCli(['workspaces', '--url', baseUrl]);
    expect(listRes.code).toBe(0);
    expect(listRes.stdout).toContain('ws-1');

    const showRes = await execCli(['workspaces', 'show', 'ws-1', '--url', baseUrl]);
    expect(showRes.code).toBe(0);
    expect(showRes.stdout).toContain('Workspace ws-1: 24hours');
    expect(showRes.stdout).toContain('Review Mode:');
    expect(showRes.stdout).toContain('Merge Authority:');

    const aliasTaskRes = await execCli(['task', 'list', '--url', baseUrl]);
    expect(aliasTaskRes.code).toBe(0);
    expect(aliasTaskRes.stdout).toContain('task-1');

    const createRes = await execCli(
      ['workspaces', 'create', 'demo', './demo-repo', '--branch', 'develop', '--json'],
      { TWENTYFOUR_API_URL: baseUrl },
    );
    expect(createRes.code).toBe(0);
    expect(JSON.parse(createRes.stdout).workspace.name).toBe('demo');
    const postReq = requests.find((r) => r.method === 'POST' && r.pathname === '/api/workspaces');
    expect((postReq?.body as { defaultBranch?: string }).defaultBranch).toBe('develop');
  });

  it('auto-resolves sole workspace for status and reads pane scrollback by role', async () => {
    const statusRes = await execCli(['status'], { TWENTYFOUR_API_URL: baseUrl });
    expect(statusRes.code).toBe(0);
    expect(statusRes.stdout).toContain('p-dev');
    expect(statusRes.stdout).toContain('advisor');

    const readRes = await execCli(['read', 'dev', '--lines', '40'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(readRes.code).toBe(0);
    expect(readRes.stdout).toContain('line 2: 12 passed');
    const bufReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-dev/buffer');
    expect(bufReq?.query.lines).toBe('40');
  });

  it('sends text respecting draft shield by default and allows --force / --if-idle / --no-submit', async () => {
    const defaultSend = await execCli(['send', 'review', 'Check', 'the', 'diff'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
    });
    expect(defaultSend.code).toBe(0);
    const req1 = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-rev/send');
    expect(req1?.body).toMatchObject({
      text: 'Check the diff',
      submit: true,
      respectDraftShield: true,
      waitForIdle: false,
      fromPaneId: 'p-dev',
    });

    requests = [];
    const forcedSend = await execCli(
      ['send', 'dev', 'Stop', 'now', '--force', '--if-idle', '--no-submit'],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      },
    );
    expect(forcedSend.code).toBe(0);
    const req2 = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-dev/send');
    expect(req2?.body).toMatchObject({
      text: 'Stop now',
      submit: false,
      respectDraftShield: false,
      waitForIdle: true,
    });
  });

  it('reports a missing explicit --task reference even when --queue is requested', async () => {
    const result = await execCli(['send', 'advisor', 'Old assignment', '--task', '#99', '--queue', '--json'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Task #99 not found');
  });

  it('routes tracked handoff and escalate commands cleanly', async () => {
    const handoffRes = await execCli(
      ['handoff', 'review', 'Ready', 'for', 'round', '2', '--task', 'task-1', '--if-idle'],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
        [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
        [HOOK_ENV_VARS.PANE_ROLE]: 'dev',
      },
    );
    expect(handoffRes.code).toBe(0);
    expect(handoffRes.stdout).toContain('kind=review_request');
    const hoffReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff');
    expect(hoffReq?.body).toMatchObject({
      fromPaneId: 'p-dev',
      toPaneId: 'p-rev',
      kind: 'review_request',
      message: 'Ready for round 2',
      waitForIdle: true,
    });

    requests = [];
    const devReportRes = await execCli(
      ['handoff', 'advisor', 'Dev', 'done', 'and', 'verified', '--task', 'task-1'],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
        [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
        [HOOK_ENV_VARS.PANE_ROLE]: 'dev',
      },
    );
    expect(devReportRes.code).toBe(0);
    expect(devReportRes.stdout).toContain('kind=advisor_report');
    expect(devReportRes.stdout).not.toContain('ESCALATED_TO_ADVISOR');
    const devReportReq = requests.find(
      (r) => r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff',
    );
    expect(devReportReq?.body).toMatchObject({
      fromPaneId: 'p-dev',
      toPaneId: 'p-adv',
      kind: 'advisor_report',
      message: 'Dev done and verified',
    });

    requests = [];
    const reviewReportRes = await execCli(
      ['handoff', 'advisor', 'Review', 'approved', 'for', 'task-1', '--task', 'task-1'],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
        [HOOK_ENV_VARS.PANE_ID]: 'p-rev',
        [HOOK_ENV_VARS.PANE_ROLE]: 'review',
      },
    );
    expect(reviewReportRes.code).toBe(0);
    expect(reviewReportRes.stdout).toContain('kind=advisor_report');
    expect(reviewReportRes.stdout).not.toContain('ESCALATED_TO_ADVISOR');
    const reviewReportReq = requests.find(
      (r) => r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff',
    );
    expect(reviewReportReq?.body).toMatchObject({
      fromPaneId: 'p-rev',
      toPaneId: 'p-adv',
      kind: 'advisor_report',
      message: 'Review approved for task-1',
    });

    requests = [];
    const explicitEscRes = await execCli(
      [
        'handoff',
        'advisor',
        'Scope',
        'conflict',
        'needs',
        'decision',
        '--task',
        'task-1',
        '--kind',
        'advisor_escalation',
      ],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
        [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
        [HOOK_ENV_VARS.PANE_ROLE]: 'dev',
      },
    );
    expect(explicitEscRes.code).toBe(0);
    expect(explicitEscRes.stdout).toContain('kind=advisor_escalation');
    expect(explicitEscRes.stdout).toContain('ESCALATED_TO_ADVISOR');
    const explicitEscReq = requests.find(
      (r) => r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff',
    );
    expect(explicitEscReq?.body).toMatchObject({
      fromPaneId: 'p-dev',
      toPaneId: 'p-adv',
      kind: 'advisor_escalation',
      message: 'Scope conflict needs decision',
    });

    requests = [];
    const escRes = await execCli(
      ['escalate', 'Review', 'deadlock', 'on', 'schema', '--task', 'task-1'],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
        [HOOK_ENV_VARS.PANE_ID]: 'p-rev',
      },
    );
    expect(escRes.code).toBe(0);
    expect(escRes.stdout).toContain('ESCALATED_TO_ADVISOR');
    const escReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff');
    expect(escReq?.body).toMatchObject({
      toPaneId: 'p-adv',
      kind: 'advisor_escalation',
      message: 'Review deadlock on schema',
    });
  });

  it('supports full tasks lifecycle: list, show, create, move, verify, review', async () => {
    const env = {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-rev',
    };

    const listRes = await execCli(['tasks', 'list'], env);
    expect(listRes.code).toBe(0);
    expect(listRes.stdout).toContain('Fix login redirect');

    const showRes = await execCli(['tasks', 'show', 'task-1'], env);
    expect(showRes.code).toBe(0);
    expect(showRes.stdout).toContain('Ensure callback preserves query params');

    const createRes = await execCli(
      ['tasks', 'create', 'Add', 'dark', 'mode', '--desc', 'Support theme toggle', '--priority', 'urgent'],
      env,
    );
    expect(createRes.code).toBe(0);
    expect(createRes.stdout).toContain('task-new');

    const moveRes = await execCli(['tasks', 'move', 'task-1', 'review'], env);
    expect(moveRes.code).toBe(0);
    expect(moveRes.stdout).toContain('-> review');

    const badMove = await execCli(['tasks', 'move', 'task-1', 'invalid_col'], env);
    expect(badMove.code).toBe(2);
    expect(badMove.stderr).toContain('Invalid status');

    const verifyRes = await execCli(['tasks', 'verify', 'task-1'], env);
    expect(verifyRes.code).toBe(0);
    expect(verifyRes.stdout).toContain('PASSED (HEAD abc1234)');

    const reviewRes = await execCli(
      ['tasks', 'review', 'task-1', 'approved', 'Looks', 'clean', 'and', 'tested'],
      env,
    );
    expect(reviewRes.code).toBe(0);
    expect(reviewRes.stdout).toContain('approved');
    const revReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/task-1/review');
    expect(revReq?.body).toMatchObject({
      reviewerPaneId: 'p-rev',
      decision: 'approved',
      summary: 'Looks clean and tested',
    });
  });

  it.each([
    { label: 'no --yes', args: ['#1'] },
    { label: '--force alone', args: ['#1', '--force'] },
    { label: '--yes=false', args: ['#1', '--yes=false'] },
    { label: '--yes false', args: ['#1', '--yes', 'false'] },
    { label: 'no task reference', args: ['--yes'] },
  ])('rejects task deletion with $label before making requests', async ({ args }) => {
    const result = await execCli(['tasks', 'delete', ...args], { TWENTYFOUR_API_URL: baseUrl });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--yes');
    expect(requests).toHaveLength(0);
  });

  it('deletes a short task reference in the selected workspace after confirmation', async () => {
    const result = await execCli(['tasks', 'delete', '#1', '--yes', '--workspace', 'ws-1'], {
      TWENTYFOUR_API_URL: baseUrl,
    });

    expect(result).toEqual({ code: 0, stdout: 'Deleted task #1.', stderr: '' });
    expect(requests.filter(r => r.method !== 'GET')).toMatchObject([
      { method: 'DELETE', url: '/api/workspaces/ws-1/tasks/%231', body: undefined },
    ]);
  });

  it('deletes a full task ID in a workspace selected by name and prints the JSON response', async () => {
    const result = await execCli(
      ['tasks', 'delete', 'task-1', '--yes', '--workspace', '24hours', '--json'],
      { TWENTYFOUR_API_URL: baseUrl, [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-other' },
    );

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ deleted: true });
    expect(requests).toMatchObject([
      { method: 'GET', url: '/api/workspaces' },
      { method: 'DELETE', url: '/api/workspaces/ws-1/tasks/task-1', body: undefined },
    ]);
  });

  it('reports a task deletion 404 as a daemon error', async () => {
    const result = await execCli(['tasks', 'delete', 'task-missing', '--yes'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });

    expect(result).toEqual({ code: 1, stdout: '', stderr: '[24h] Task task-missing not found' });
    expect(requests).toMatchObject([
      { method: 'DELETE', url: '/api/workspaces/ws-1/tasks/task-missing', body: undefined },
    ]);
  });

  it('exits 0 silently with ZERO network calls when hook runs outside 24hours env', async () => {
    // Missing both PANE_ID and HOOK_TOKEN (even with an unreachable URL!)
    const res1 = await execCli(['hook', 'Stop', '--detail', 'done'], {
      TWENTYFOUR_API_URL: 'http://127.0.0.1:1',
    });
    expect(res1.code).toBe(0);
    expect(res1.stdout).toBe('');
    expect(res1.stderr).toBe('');
    expect(requests).toHaveLength(0);

    // PANE_ID set, but HOOK_TOKEN missing -> still silent no-op
    const res2 = await execCli(['hook', 'PreToolUse'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
    });
    expect(res2.code).toBe(0);
    expect(res2.stdout).toBe('');
    expect(res2.stderr).toBe('');
    expect(requests).toHaveLength(0);
  });

  it('posts hook event when scoped 24hours env vars are present and stays silent on daemon failure', async () => {
    const res = await execCli(['hook', 'Stop', '--detail', 'Completed build', '--json'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
      [HOOK_ENV_VARS.HOOK_TOKEN]: 'secret-hook-tok',
    });
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ ok: true, status: 'idle' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.pathname).toBe('/api/hooks/event');
    expect(requests[0]?.body).toMatchObject({
      workspaceId: 'ws-1',
      paneId: 'p-dev',
      hookToken: 'secret-hook-tok',
      event: 'Stop',
      detail: 'Completed build',
    });

    // Unreachable daemon still exits 0 silently so agent hooks never break
    const offlineRes = await execCli(['hook', 'Stop'], {
      TWENTYFOUR_API_URL: 'http://127.0.0.1:1',
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
      [HOOK_ENV_VARS.HOOK_TOKEN]: 'secret-hook-tok',
    });
    expect(offlineRes.code).toBe(0);
    expect(offlineRes.stderr).toBe('');
  });

  it('strips ANSI codes on `24h read` by default and preserves raw ANSI with --ansi / --raw', async () => {
    const ansiLine1 = '\x1b[32mPASS\x1b[0m 中文测试 ok';
    const ansiLine2 = '\x1b]0;dev-pane\x07\x1b[1;33mWARN:\x1b[0m 0 errors';
    const rawStream = `${ansiLine1}\n${ansiLine2}`;
    mockBufferResponse = {
      lines: [ansiLine1, ansiLine2],
      raw: rawStream,
    };

    // Default read: requests mode=unwrapped without raw=1 and strips ANSI as defense-in-depth
    const cleanRes = await execCli(['read', 'dev', '--lines', '25'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(cleanRes.code).toBe(0);
    expect(cleanRes.stdout).toBe('PASS 中文测试 ok\nWARN: 0 errors');
    expect(cleanRes.stdout).not.toContain('\x1b');
    const cleanReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-dev/buffer');
    expect(cleanReq?.query).toEqual({ lines: '25', mode: 'unwrapped' });

    // Default read with --json also outputs ANSI-stripped lines and preserves mode
    const cleanJsonRes = await execCli(['read', 'dev', '--json'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(cleanJsonRes.code).toBe(0);
    const cleanJson = JSON.parse(cleanJsonRes.stdout);
    expect(cleanJson.mode).toBe('unwrapped');
    expect(cleanJson.lines).toEqual(['PASS 中文测试 ok', 'WARN: 0 errors']);
    expect(cleanJson.cleanLines).toEqual(['PASS 中文测试 ok', 'WARN: 0 errors']);
    expect(cleanJson.raw).not.toContain('\x1b');

    // --ansi requests raw=1 & mode=raw and outputs raw ANSI stream verbatim
    requests = [];
    const ansiRes = await execCli(['read', 'dev', '--lines', '25', '--ansi'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(ansiRes.code).toBe(0);
    expect(ansiRes.stdout).toBe(rawStream);
    expect(ansiRes.stdout).toContain('\x1b[32m');
    const ansiReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-dev/buffer');
    expect(ansiReq?.query).toEqual({ lines: '25', mode: 'raw', raw: '1' });

    // --raw alias behaves identically to --ansi
    requests = [];
    const rawRes = await execCli(['read', 'dev', '--raw'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(rawRes.code).toBe(0);
    expect(rawRes.stdout).toBe(rawStream);
    const rawReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-dev/buffer');
    expect(rawReq?.query).toEqual({ lines: '80', mode: 'raw', raw: '1' });
  });

  it('auto-resolves activeTaskId from calling pane runtime state and TWENTYFOUR_TASK_ID fallback', async () => {
    // Calling pane p-dev has activeTaskId='task-1'; omit --task on handoff & escalate
    mockPanes = [
      makePane({ paneId: 'p-dev', name: 'Dev', role: 'dev', status: 'working', activeTaskId: 'task-1' }),
      makePane({ paneId: 'p-rev', name: 'Review', role: 'review', status: 'idle', activeTaskId: 'task-1' }),
      makePane({ paneId: 'p-adv', name: 'Advisor', role: 'advisor', status: 'idle' }),
    ];

    // 1. handoff without --task uses calling pane's activeTaskId (beats stale TWENTYFOUR_TASK_ID)
    const hoffRes = await execCli(['handoff', 'review', 'Ready', 'for', 'review'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
      [HOOK_ENV_VARS.PANE_ROLE]: 'dev',
      [HOOK_ENV_VARS.TASK_ID]: 'task-stale-env',
    });
    expect(hoffRes.code).toBe(0);
    expect(hoffRes.stdout).toContain('delivery=delivered');
    const hoffReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff');
    expect(hoffReq).toBeDefined();
    expect(hoffReq?.body).toMatchObject({
      fromPaneId: 'p-dev',
      toPaneId: 'p-rev',
      kind: 'review_request',
      message: 'Ready for review',
    });
    expect(requests.some((r) => r.pathname.endsWith('/send'))).toBe(false);

    // 2. escalate without --task uses calling pane's activeTaskId
    requests = [];
    const escRes = await execCli(['escalate', 'Blocked', 'on', 'API', 'contract'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-rev',
    });
    expect(escRes.code).toBe(0);
    expect(escRes.stdout).toContain('ESCALATED_TO_ADVISOR');
    const escReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff');
    expect(escReq).toBeDefined();
    expect(escReq?.body).toMatchObject({
      fromPaneId: 'p-rev',
      toPaneId: 'p-adv',
      kind: 'advisor_escalation',
      message: 'Blocked on API contract',
    });

    // 3. Fallback to TWENTYFOUR_TASK_ID when calling pane has no activeTaskId
    requests = [];
    mockPanes = [
      makePane({ paneId: 'p-dev', name: 'Dev', role: 'dev', status: 'working' }),
      makePane({ paneId: 'p-rev', name: 'Review', role: 'review', status: 'idle' }),
      makePane({ paneId: 'p-adv', name: 'Advisor', role: 'advisor', status: 'idle' }),
    ];
    const envFallbackHandoff = await execCli(['handoff', 'review', 'Using', 'env', 'fallback'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
      [HOOK_ENV_VARS.TASK_ID]: 'task-env-7',
    });
    expect(envFallbackHandoff.code).toBe(0);
    expect(
      requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/task-env-7/handoff'),
    ).toBeDefined();

    requests = [];
    const envFallbackEscalate = await execCli(['escalate', 'Need', 'guidance'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
      [HOOK_ENV_VARS.TASK_ID]: 'task-env-7',
    });
    expect(envFallbackEscalate.code).toBe(0);
    expect(
      requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/task-env-7/handoff'),
    ).toBeDefined();
  });

  it('reports honest delivery status (delivered, queued via --queue, and failed with exit 1)', async () => {
    // Mark review and advisor panes as exited (stopped)
    mockPanes = [
      makePane({ paneId: 'p-dev', name: 'Dev', role: 'dev', status: 'working', activeTaskId: 'task-1' }),
      makePane({ paneId: 'p-rev', name: 'Review', role: 'review', status: 'exited' }),
      makePane({ paneId: 'p-adv', name: 'Advisor', role: 'advisor', status: 'exited' }),
    ];
    const env = {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
    };

    // 1. send to stopped pane without --queue -> failed, stderr error, exit code 1
    const failedSend = await execCli(['send', 'review', 'Ping', 'stopped', 'pane'], env);
    expect(failedSend.code).toBe(1);
    expect(failedSend.stdout).toBe('');
    expect(failedSend.stderr).toContain('delivery=failed');
    expect(failedSend.stderr).toContain('Target pane p-rev is stopped');

    // 2. send to stopped pane with --json -> exit code 1, JSON on stdout + error on stderr
    const failedSendJson = await execCli(['send', 'review', 'Ping', 'stopped', '--json'], env);
    expect(failedSendJson.code).toBe(1);
    const parsedFailed = JSON.parse(failedSendJson.stdout);
    expect(parsedFailed.deliveryStatus).toBe('failed');
    expect(parsedFailed.deliveryError).toContain('Target pane p-rev is stopped');
    expect(parsedFailed.handoff.deliveryStatus).toBe('failed');
    expect(failedSendJson.stderr).toContain('Delivery failed');

    // 3. send to stopped pane with --queue -> sends queueIfStopped & deliveryMode, returns queued (exit 0)
    requests = [];
    const queuedSend = await execCli(['send', 'review', 'Queue', 'this', '--queue'], env);
    expect(queuedSend.code).toBe(0);
    expect(queuedSend.stderr).toBe('');
    expect(queuedSend.stdout).toContain('delivery=queued');
    const sendQueueReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-rev/send');
    expect(sendQueueReq?.body).toMatchObject({
      text: 'Queue this',
      queueIfStopped: true,
      deliveryMode: 'queue_if_stopped',
    });

    // 4. handoff to stopped pane without --queue -> failed, exit code 1
    requests = [];
    const failedHandoff = await execCli(['handoff', 'review', 'Review', 'needed'], env);
    expect(failedHandoff.code).toBe(1);
    expect(failedHandoff.stderr).toContain('delivery=failed');
    expect(failedHandoff.stderr).toContain('Target pane p-rev is stopped');

    // 5. handoff to stopped pane with --queue --json -> queued, exit code 0, valid request body
    requests = [];
    const queuedHandoff = await execCli(
      ['handoff', 'review', 'Review', 'when', 'started', '--queue', '--json'],
      env,
    );
    expect(queuedHandoff.code).toBe(0);
    const queuedPayload = JSON.parse(queuedHandoff.stdout);
    expect(queuedPayload.deliveryStatus).toBe('queued');
    expect(queuedPayload.deliveryError).toBeNull();
    expect(queuedPayload.handoff.deliveryStatus).toBe('queued');
    const hoffQueueReq = requests.find(
      (r) => r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff',
    );
    expect(hoffQueueReq?.body).toMatchObject({
      toPaneId: 'p-rev',
      queueIfStopped: true,
      deliveryMode: 'queue_if_stopped',
    });

    // 6. escalate to stopped advisor without --queue -> failed, exit code 1; with --queue -> queued, exit 0
    const failedEsc = await execCli(['escalate', 'Need', 'help'], env);
    expect(failedEsc.code).toBe(1);
    expect(failedEsc.stderr).toContain('delivery=failed');
    expect(failedEsc.stderr).toContain('Target pane p-adv is stopped');
    expect(failedEsc.stderr).not.toContain('ESCALATED_TO_ADVISOR');

    const queuedEsc = await execCli(['escalate', 'Need', 'help', '--queue'], env);
    expect(queuedEsc.code).toBe(0);
    expect(queuedEsc.stdout).toContain('delivery=queued');
    expect(queuedEsc.stdout).toContain('ESCALATED_TO_ADVISOR');

    // 7. delivered status on running pane -> exit 0 with clear delivery=delivered
    mockPanes[1] = makePane({ paneId: 'p-rev', name: 'Review', role: 'review', status: 'idle' });
    const deliveredHandoff = await execCli(['handoff', 'review', 'All', 'ready'], env);
    expect(deliveredHandoff.code).toBe(0);
    expect(deliveredHandoff.stderr).toBe('');
    expect(deliveredHandoff.stdout).toContain('delivery=delivered');
  });

  it('escalates for human review in a 2-pane (no Advisor) squad when taskId is resolved', async () => {
    // 2-pane squad: Dev + Review only (no Advisor pane)
    mockPanes = [
      makePane({ paneId: 'p-dev', name: 'Dev', role: 'dev', status: 'working', activeTaskId: 'task-1' }),
      makePane({ paneId: 'p-rev', name: 'Review', role: 'review', status: 'idle', activeTaskId: 'task-1' }),
    ];

    // 1. Plain-text output using calling pane's activeTaskId
    const plainRes = await execCli(
      ['escalate', 'Need', 'human', 'decision', 'on', 'API', 'breaking', 'change'],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
        [HOOK_ENV_VARS.PANE_ID]: 'p-rev',
      },
    );
    expect(plainRes.code).toBe(0);
    expect(plainRes.stderr).toBe('');
    expect(plainRes.stdout).toContain('Escalated for human review (no Advisor pane configured)');
    expect(plainRes.stdout).toContain('task=task-1');
    const plainReq = requests.find(
      (r) => r.method === 'POST' && r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff',
    );
    expect(plainReq).toBeDefined();
    expect(plainReq?.body).toMatchObject({
      fromPaneId: 'p-rev',
      toPaneId: 'p-rev',
      kind: 'advisor_escalation',
      message: 'Need human decision on API breaking change',
      respectDraftShield: true,
      waitForIdle: false,
    });
    expect(requests.some((r) => r.pathname.endsWith('/send'))).toBe(false);

    // 2. --json output with explicit --task (and no PANE_ID env -> falls back to panes[0])
    requests = [];
    const jsonRes = await execCli(
      ['escalate', 'Disagreement', 'on', 'schema', '--task', 'task-1', '--queue', '--json'],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      },
    );
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe('');
    const parsed = JSON.parse(jsonRes.stdout);
    expect(parsed.escalated).toBe(true);
    expect(parsed.humanReviewNeeded).toBe(true);
    expect(parsed.message).toContain('Escalated for human review (no Advisor pane configured)');
    expect(parsed.task).toMatchObject({
      id: 'task-1',
      status: 'review',
      metadata: expect.objectContaining({ needsHumanReview: true }),
    });
    expect(parsed.handoff).toMatchObject({
      kind: 'advisor_escalation',
      escalatedToAdvisor: true,
      deliveryStatus: 'failed',
    });
    const jsonReq = requests.find(
      (r) => r.method === 'POST' && r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff',
    );
    expect(jsonReq?.body).toMatchObject({
      toPaneId: 'p-dev',
      kind: 'advisor_escalation',
      message: 'Disagreement on schema',
      queueIfStopped: true,
      deliveryMode: 'queue_if_stopped',
    });
  });

  it('returns exit code 2 (CliUsageError) when escalating without Advisor pane and without taskId or panes', async () => {
    // 2-pane squad without any activeTaskId or --task
    mockPanes = [
      makePane({ paneId: 'p-dev', name: 'Dev', role: 'dev', status: 'working' }),
      makePane({ paneId: 'p-rev', name: 'Review', role: 'review', status: 'idle' }),
    ];

    const noTaskRes = await execCli(['escalate', 'Blocked', 'without', 'task'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
    });
    expect(noTaskRes.code).toBe(2);
    expect(noTaskRes.stdout).toBe('');
    expect(noTaskRes.stderr).toMatch(/advisor/i);
    expect(noTaskRes.stderr).toContain('--task');
    expect(requests.some((r) => r.method === 'POST')).toBe(false);

    // 0-pane workspace even when --task is supplied -> still CliUsageError (exit 2)
    requests = [];
    mockPanes = [];
    const noPanesRes = await execCli(['escalate', 'No', 'panes', '--task', 'task-1'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(noPanesRes.code).toBe(2);
    expect(noPanesRes.stderr).toMatch(/advisor/i);
    expect(noPanesRes.stderr).toContain('--task');
    expect(requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('renders WORKTREE column in `24h status` when any pane is bound to a worktree', async () => {
    const plainStatus = await execCli(['status'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(plainStatus.code).toBe(0);
    expect(plainStatus.stdout).not.toContain('WORKTREE');

    mockPanes = [
      makePane({
        paneId: 'p-dev',
        name: 'Dev',
        role: 'dev',
        status: 'working',
        activeTaskId: 'task-1',
        worktreePath: '/repo/.24hours/worktrees/task-1',
      }),
      makePane({ paneId: 'p-rev', name: 'Review', role: 'review', status: 'idle' }),
    ];
    const wtStatus = await execCli(['status'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(wtStatus.code).toBe(0);
    expect(wtStatus.stdout).toContain('WORKTREE');
    expect(wtStatus.stdout).toContain('/repo/.24hours/worktrees/task-1');
  });

  it('omits SESSION from `24h status` when all session IDs are missing or blank', async () => {
    mockPanes = [makePane(), makePane({ paneId: 'p-rev', sessionId: ' \t ' })];

    const result = await execCli(['status', '--url', baseUrl, '-w', 'ws-1']);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('SESSION');
  });

  it('shows trimmed session ID prefixes and placeholders before WORKTREE in `24h status`', async () => {
    const worktreePath = '/repo/.24hours/worktrees/task-1';
    mockPanes = [
      makePane({ worktreePath }),
      makePane({ paneId: 'p-rev', name: 'Review', role: 'review', sessionId: '  0123456789abcdef  ' }),
      makePane({ paneId: 'p-adv', name: 'Advisor', role: 'advisor', sessionId: '  ' }),
    ];

    const result = await execCli(['status', '--url', baseUrl, '-w', 'ws-1']);
    expect(result.code).toBe(0);
    const [header, , ...rows] = result.stdout.split('\n').map((line) => line.split(/ {2,}/));
    expect(header?.slice(-3)).toEqual(['LAST ACTIVITY', 'SESSION', 'WORKTREE']);
    expect(rows.map((row) => row.slice(-2))).toEqual([
      ['-', worktreePath],
      ['0123456789ab', '-'],
      ['-', '-'],
    ]);
  });

  it('forwards X-Pane-Id and X-Hook-Token headers on tasks merge (pane vs human caller)', async () => {
    // 1. Agent Advisor pane env: forwards X-Pane-Id + X-Hook-Token and sends callerPaneId (no confirmHumanApproval)
    const advisorMerge = await execCli(
      [
        'tasks',
        'merge',
        'task-1',
        '--sha',
        'abc1234',
        '--strategy',
        'squash',
        '--cleanup',
        '--message',
        'Squash login redirect fix',
      ],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
        [HOOK_ENV_VARS.PANE_ID]: 'p-adv',
        [HOOK_ENV_VARS.HOOK_TOKEN]: 'advisor-secret-token',
      },
    );
    expect(advisorMerge.code).toBe(0);
    expect(advisorMerge.stdout).toContain('Merged task #1 (task-1) -> main (squash)');
    expect(advisorMerge.stdout).toContain('Merged By:    advisor (p-adv)');
    expect(advisorMerge.stdout).toContain('Pushed: false (local-only)');
    expect(advisorMerge.stdout).toContain('Worktree:     cleaned');

    const advReq = requests.find((r) => r.method === 'POST' && r.pathname.endsWith('/merge'));
    expect(advReq).toBeDefined();
    expect(advReq?.headers['x-pane-id']).toBe('p-adv');
    expect(advReq?.headers['x-hook-token']).toBe('advisor-secret-token');
    expect(advReq?.body).toEqual({
      expectedHeadSha: 'abc1234',
      expectedTargetBranch: 'main',
      expectedTargetSha: '1'.repeat(40),
      strategy: 'squash',
      cleanupWorktree: true,
      commitMessage: 'Squash login redirect fix',
      callerPaneId: 'p-adv',
    });

    // 2. Human CLI shell (no pane env): sends confirmHumanApproval: true and omits X-Pane-Id / X-Hook-Token
    requests = [];
    const humanMerge = await execCli(
      ['tasks', 'merge', 'task-1', '--sha', 'abc1234', '--strategy', 'ff-only', '-m', 'Fast-forward'],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      },
    );
    expect(humanMerge.code).toBe(0);
    expect(humanMerge.stdout).toContain('Merged By:    human');
    expect(humanMerge.stdout).toContain('Worktree:     preserved');

    const humanReq = requests.find((r) => r.method === 'POST' && r.pathname.endsWith('/merge'));
    expect(humanReq).toBeDefined();
    expect(humanReq?.headers['x-pane-id']).toBeUndefined();
    expect(humanReq?.headers['x-hook-token']).toBeUndefined();
    expect(humanReq?.body).toEqual({
      expectedHeadSha: 'abc1234',
      expectedTargetBranch: 'main',
      expectedTargetSha: '1'.repeat(40),
      strategy: 'ff-only',
      cleanupWorktree: false,
      commitMessage: 'Fast-forward',
      confirmHumanApproval: true,
    });

    // 3. Invalid --sha or --strategy fails fast with exit code 2
    const badSha = await execCli(['tasks', 'merge', 'task-1', '--sha', 'not-a-sha'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(badSha.code).toBe(2);
    expect(badSha.stderr).toContain('Invalid --sha');

    const badStrategy = await execCli(
      ['tasks', 'merge', 'task-1', '--sha', 'abc1234', '--strategy', 'rebase'],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      },
    );
    expect(badStrategy.code).toBe(2);
    expect(badStrategy.stderr).toContain('Invalid --strategy');

    // 4. Invalid --message (whitespace-only or control characters) fails fast with exit code 2
    requests = [];
    const blankMessage = await execCli(
      ['tasks', 'merge', 'task-1', '--sha', 'abc1234', '--message', '   \n\t  '],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      },
    );
    expect(blankMessage.code).toBe(2);
    expect(blankMessage.stderr).toContain('Invalid --message');
    expect(requests).toHaveLength(0);

    const ctrlMessage = await execCli(
      ['tasks', 'merge', 'task-1', '--sha', 'abc1234', '-m', 'bad\x07bell'],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      },
    );
    expect(ctrlMessage.code).toBe(2);
    expect(ctrlMessage.stderr).toContain('Invalid --message');
    expect(requests).toHaveLength(0);
  });

  it('records Advisor per-task decisions via tasks decide with SHA, rationale, adjudication, reuse, and pane identity', async () => {
    requests = [];
    const result = await execCli(
      [
        'tasks',
        'decide',
        '#1',
        '--scope',
        'dual',
        '--verification',
        'required',
        '--rationale',
        'Cross-cutting change needs two reviewers and tests.',
        '--sha',
        'abc1234def5678',
        '--adjudication',
        'Optional notes were non-blocking.',
        '--reuse',
        'prior investigation',
        '--reuse',
        'issue thread',
      ],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
        [HOOK_ENV_VARS.PANE_ID]: 'p-adv',
        [HOOK_ENV_VARS.HOOK_TOKEN]: 'advisor-secret-token',
      },
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Decision recorded for task-1');
    expect(result.stdout).toContain('scope=dual, verification=required');
    expect(result.stdout).toContain('Adjudication: Optional notes were non-blocking.');
    const req = requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/%231/decision');
    expect(req).toBeDefined();
    expect(req?.headers['x-pane-id']).toBe('p-adv');
    expect(req?.headers['x-hook-token']).toBe('advisor-secret-token');
    expect(req?.body).toEqual({
      scope: 'dual',
      verification: 'required',
      rationale: 'Cross-cutting change needs two reviewers and tests.',
      headSha: 'abc1234def5678',
      adjudication: 'Optional notes were non-blocking.',
      reusedEvidence: ['prior investigation', 'issue thread'],
      callerPaneId: 'p-adv',
    });

    const invalidScope = await execCli(
      ['tasks', 'decide', '#1', '--scope', 'all', '--verification', 'required', '--rationale', 'x'],
      { TWENTYFOUR_API_URL: baseUrl, [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1' },
    );
    expect(invalidScope.code).toBe(2);
    expect(invalidScope.stderr).toContain('--scope');
    const missingRationale = await execCli(
      ['tasks', 'decide', '#1', '--scope', 'direct', '--verification', 'not_required'],
      { TWENTYFOUR_API_URL: baseUrl, [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1' },
    );
    expect(missingRationale.code).toBe(2);
    expect(missingRationale.stderr).toContain('--rationale');
  });

  it('adds and resolves user feedback via tasks feedback commands', async () => {
    requests = [];
    const added = await execCli(
      ['tasks', 'feedback', '#1', 'requirement', '保留用户原话：不能丢失这句话。'],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      },
    );
    expect(added.code).toBe(0);
    expect(added.stdout).toContain('User feedback added to task-1: fb-test-1 [requirement/open]');
    const addReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/%231/feedback');
    expect(addReq?.body).toEqual({ text: '保留用户原话：不能丢失这句话。', kind: 'requirement' });
    expect(addReq?.headers['x-pane-id']).toBeUndefined();

    const suggestion = await execCli(
      ['tasks', 'feedback', '#1', '--kind', 'suggestion', '--text', '可选建议'],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      },
    );
    expect(suggestion.code).toBe(0);
    const suggestionReq = requests.filter((r) => r.pathname === '/api/workspaces/ws-1/tasks/%231/feedback').at(-1);
    expect(suggestionReq?.body).toEqual({ text: '可选建议', kind: 'suggestion' });

    const resolved = await execCli(
      [
        'tasks',
        'feedback',
        'resolve',
        '#1',
        'fb-test-1',
        '--conclusion',
        '已修复并验证',
        '--evidence',
        'pnpm test 日志',
        '--sha',
        'abc1234def5678',
      ],
      {
        TWENTYFOUR_API_URL: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
        [HOOK_ENV_VARS.PANE_ID]: 'p-adv',
        [HOOK_ENV_VARS.HOOK_TOKEN]: 'advisor-secret-token',
      },
    );
    expect(resolved.code, resolved.stderr).toBe(0);
    expect(resolved.stdout).toContain('User feedback fb-test-1 resolved on task-1 [requirement/resolved]');
    expect(resolved.stdout).toContain('Evidence:    pnpm test 日志');
    const resolveReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/%231/feedback/fb-test-1/resolve');
    expect(resolveReq?.headers['x-pane-id']).toBe('p-adv');
    expect(resolveReq?.body).toEqual({
      conclusion: '已修复并验证',
      evidence: 'pnpm test 日志',
      headSha: 'abc1234def5678',
      callerPaneId: 'p-adv',
    });
  });

  it('supports tasks update, archive / --unarchive, conclude, and merge-preview cleanly', async () => {
    const env = {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    };

    // 1. tasks update
    const updateRes = await execCli(
      [
        'tasks',
        'update',
        'task-1',
        '--title',
        'Fix OAuth callback redirect',
        '--desc',
        'Preserve query and state params',
        '--priority',
        'urgent',
        '--status',
        'review',
        '--conclusion',
        'Root cause fixed and covered by tests',
      ],
      env,
    );
    expect(updateRes.code).toBe(0);
    expect(updateRes.stdout).toContain('Updated task #1 (task-1) [review] Fix OAuth callback redirect');
    expect(updateRes.stdout).toContain('Root cause fixed and covered by tests');
    const patchUpdateReq = requests.find((r) => r.method === 'PATCH');
    expect(patchUpdateReq?.body).toEqual({
      title: 'Fix OAuth callback redirect',
      description: 'Preserve query and state params',
      priority: 'urgent',
      status: 'review',
      conclusion: 'Root cause fixed and covered by tests',
    });

    // Empty update fails with exit code 2
    const emptyUpdate = await execCli(['tasks', 'update', 'task-1'], env);
    expect(emptyUpdate.code).toBe(2);
    expect(emptyUpdate.stderr).toContain('Specify at least one field');

    // 2. tasks conclude + formatting in tasks list & tasks show
    requests = [];
    const concludeRes = await execCli(
      ['tasks', 'conclude', 'task-1', 'All', 'reviewers', 'approved;', 'ready', 'for', 'merge'],
      env,
    );
    expect(concludeRes.code).toBe(0);
    expect(concludeRes.stdout).toContain('Concluded task #1 (task-1): All reviewers approved; ready for merge');
    expect(requests[0]?.body).toEqual({
      conclusion: 'All reviewers approved; ready for merge',
    });

    const listRes = await execCli(['tasks', 'list'], env);
    expect(listRes.code).toBe(0);
    expect(listRes.stdout).toContain('#1');
    expect(listRes.stdout).toContain('CONCLUSION');
    expect(listRes.stdout).toContain('All reviewers approved; ready for merge');

    const showRes = await execCli(['tasks', 'show', 'task-1'], env);
    expect(showRes.code).toBe(0);
    expect(showRes.stdout).toContain('Task #1 (task-1): Fix OAuth callback redirect');
    expect(showRes.stdout).toContain('Conclusion:  All reviewers approved; ready for merge');

    // 3. tasks archive & --unarchive
    requests = [];
    const archiveRes = await execCli(['tasks', 'archive', 'task-1'], env);
    expect(archiveRes.code).toBe(0);
    expect(archiveRes.stdout).toContain('Archived task #1 (task-1)');
    expect(requests[0]?.body).toEqual({ archived: true });

    requests = [];
    const unarchiveRes = await execCli(['tasks', 'archive', 'task-1', '--unarchive'], env);
    expect(unarchiveRes.code).toBe(0);
    expect(unarchiveRes.stdout).toContain('Unarchived task #1 (task-1)');
    expect(requests[0]?.body).toEqual({ archived: false });

    // 4. tasks merge-preview (clean & indeterminate conflict check)
    requests = [];
    const previewRes = await execCli(['tasks', 'merge-preview', 'task-1'], env);
    expect(previewRes.code).toBe(0);
    expect(previewRes.stdout).toContain('24h/fix-login-redirect -> main');
    expect(previewRes.stdout).toContain('HEAD SHA:     abc1234def5678');
    expect(previewRes.stdout).toContain('Ahead/Behind: +3 / -1');
    expect(previewRes.stdout).toContain('Authority:    either');
    expect(previewRes.stdout).toContain('Conflicts:    clean (0 conflicts)');
    expect(previewRes.stdout).toContain(
      'Commit Msg:   Merge 24h/fix-login-redirect: Fix OAuth callback redirect',
    );
    expect(previewRes.stdout).toContain('src/auth.ts');

    mockMergePreviewOverride = {
      conflictCheckIndeterminate: true,
      conflictCheckError: 'git merge-tree --write-tree unsupported on Git 2.34',
      commitMessageHint: { reasons: ['overlong', 'colloquial'], originalLength: 92 },
      warnings: ['Conflict check indeterminate: git < 2.38'],
      canMerge: false,
    };
    const indetPreviewRes = await execCli(['tasks', 'merge-preview', 'task-1'], env);
    expect(indetPreviewRes.code).toBe(0);
    expect(indetPreviewRes.stdout).toContain('INDETERMINATE (git merge-tree --write-tree unsupported on Git 2.34)');
    expect(indetPreviewRes.stdout).toContain('Msg Hint:     task title condensed (overlong, colloquial)');
    expect(indetPreviewRes.stdout).toContain('Can Merge: no');
  });

  it('transparently accepts and URL-encodes #N short refs across all task commands', async () => {
    mockTasks = [
      makeTask({ id: 'task-1', seq: 1, title: 'First task' }),
      makeTask({ id: 'task-2', seq: 2, title: 'Second task' }),
    ];
    const env = {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
      [HOOK_ENV_VARS.HOOK_TOKEN]: 'hook-tok-1',
    };

    // show #1
    requests = [];
    const showRes = await execCli(['tasks', 'show', '#1'], env);
    expect(showRes.code).toBe(0);
    expect(showRes.stdout).toContain('Task #1 (task-1): First task');
    expect(requests[0]?.url).toBe('/api/workspaces/ws-1/tasks/%231');

    // move #2 review
    requests = [];
    const moveRes = await execCli(['tasks', 'move', '#2', 'review'], env);
    expect(moveRes.code).toBe(0);
    expect(moveRes.stdout).toContain('Moved task #2 (task-2) -> review');
    expect(requests[0]?.url).toBe('/api/workspaces/ws-1/tasks/%232');

    // update #1
    requests = [];
    const updateRes = await execCli(['tasks', 'update', '#1', '--priority', 'low'], env);
    expect(updateRes.code).toBe(0);
    expect(requests[0]?.url).toBe('/api/workspaces/ws-1/tasks/%231');

    // archive #2
    requests = [];
    const archiveRes = await execCli(['tasks', 'archive', '#2'], env);
    expect(archiveRes.code).toBe(0);
    expect(requests[0]?.url).toBe('/api/workspaces/ws-1/tasks/%232');

    // conclude #1
    requests = [];
    const concludeRes = await execCli(['tasks', 'conclude', '#1', 'Short', 'ref', 'summary'], env);
    expect(concludeRes.code).toBe(0);
    expect(concludeRes.stdout).toContain('Short ref summary');
    expect(requests[0]?.url).toBe('/api/workspaces/ws-1/tasks/%231');

    // verify #1
    requests = [];
    const verifyRes = await execCli(['tasks', 'verify', '#1'], env);
    expect(verifyRes.code).toBe(0);
    expect(requests[0]?.url).toBe('/api/workspaces/ws-1/tasks/%231/verify');

    // review #1
    requests = [];
    const reviewRes = await execCli(['tasks', 'review', '#1', 'approved', 'LGTM'], env);
    expect(reviewRes.code).toBe(0);
    expect(requests[0]?.url).toBe('/api/workspaces/ws-1/tasks/%231/review');

    // merge-preview #1
    requests = [];
    const previewRes = await execCli(['tasks', 'merge-preview', '#1'], env);
    expect(previewRes.code).toBe(0);
    expect(requests[0]?.url).toBe('/api/workspaces/ws-1/tasks/%231/merge-preview');

    // merge #1
    requests = [];
    const mergeRes = await execCli(['tasks', 'merge', '#1', '--sha', 'abc1234'], env);
    expect(mergeRes.code).toBe(0);
    expect(requests.map(r => r.url)).toEqual(['/api/workspaces/ws-1/tasks/%231/merge-preview', '/api/workspaces/ws-1/tasks/%231/merge']);

    // handoff --task #1
    requests = [];
    const handoffRes = await execCli(['handoff', 'review', 'Check', 'changes', '--task', '#1'], env);
    expect(handoffRes.code).toBe(0);
    const hoffReq = requests.find((r) => r.method === 'POST' && r.url.endsWith('/handoff'));
    expect(hoffReq?.url).toBe('/api/workspaces/ws-1/tasks/%231/handoff');

    // escalate --task #1
    requests = [];
    const escRes = await execCli(['escalate', 'Need', 'advisor', 'help', '--task', '#1'], env);
    expect(escRes.code).toBe(0);
    const escReq = requests.find((r) => r.method === 'POST' && r.url.endsWith('/handoff'));
    expect(escReq?.url).toBe('/api/workspaces/ws-1/tasks/%231/handoff');
  });

  it('supports --skill, skill show|path|install (symlink, copy, dry-run, idempotent, force guard) & install-bin offline', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), '24h-cli-install-test-'));
    try {
      // 1. --skill prints canonical SKILL.md offline
      const flagRes = await execCli(['--skill'], { TWENTYFOUR_API_URL: 'http://127.0.0.1:1' });
      expect(flagRes.code).toBe(0);
      expect(flagRes.stdout).toContain('name: 24hours');
      expect(flagRes.stdout).toContain('24h patrols create');
      expect(flagRes.stdout).toContain('--diff-mode <snapshot\\|new_lines>');

      // 2. skill show & skill path
      const showRes = await execCli(['skill', 'show']);
      expect(showRes.code).toBe(0);
      expect(showRes.stdout).toContain('name: 24hours');

      const pathRes = await execCli(['skill', 'path', '--json']);
      expect(pathRes.code).toBe(0);
      const pathJson = JSON.parse(pathRes.stdout) as { path: string; dir: string };
      expect(pathJson.path.endsWith(join('skills', '24hours', 'SKILL.md'))).toBe(true);
      expect(existsSync(pathJson.path)).toBe(true);

      // 3. skill install --dry-run (does not write)
      const targetRoot = join(tmpRoot, 'agent-a', 'skills');
      const dryRes = await execCli(['skill', 'install', '--target', targetRoot, '--dry-run', '--json']);
      expect(dryRes.code).toBe(0);
      const dryJson = JSON.parse(dryRes.stdout) as { entries: Array<{ status: string; target: string }> };
      expect(dryJson.entries[0]?.status).toBe('would-link');
      expect(existsSync(join(targetRoot, '24hours'))).toBe(false);

      // 4. skill install (symlink) + idempotency
      const linkRes = await execCli(['skill', 'install', '--target', targetRoot, '--json']);
      expect(linkRes.code).toBe(0);
      const linkJson = JSON.parse(linkRes.stdout) as { entries: Array<{ status: string; mode: string; target: string }> };
      expect(linkJson.entries[0]?.status).toBe('linked');
      expect(linkJson.entries[0]?.mode).toBe('symlink');
      expect(lstatSync(join(targetRoot, '24hours')).isSymbolicLink()).toBe(true);
      expect(realpathSync(join(targetRoot, '24hours'))).toBe(realpathSync(pathJson.dir));

      const idempRes = await execCli(['skill', 'install', '--target', targetRoot, '--json']);
      expect(idempRes.code).toBe(0);
      expect((JSON.parse(idempRes.stdout) as { entries: Array<{ status: string }> }).entries[0]?.status).toBe(
        'up-to-date',
      );

      // 5. skill install --copy
      const copyRoot = join(tmpRoot, 'agent-copy', 'skills');
      const copyRes = await execCli(['skill', 'install', '--target', copyRoot, '--copy', '--json']);
      expect(copyRes.code).toBe(0);
      expect((JSON.parse(copyRes.stdout) as { entries: Array<{ status: string }> }).entries[0]?.status).toBe(
        'copied',
      );
      expect(lstatSync(join(copyRoot, '24hours')).isDirectory()).toBe(true);
      expect(lstatSync(join(copyRoot, '24hours')).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(copyRoot, '24hours', 'SKILL.md'), 'utf8')).toContain('name: 24hours');

      // 6. Refuses to overwrite an unrelated real directory without --force, succeeds with --force
      const conflictRoot = join(tmpRoot, 'agent-conflict', 'skills');
      mkdirSync(join(conflictRoot, '24hours'), { recursive: true });
      writeFileSync(join(conflictRoot, '24hours', 'custom.txt'), 'keep me');
      const refusedRes = await execCli(['skill', 'install', '--target', conflictRoot]);
      expect(refusedRes.code).toBe(1);
      expect(refusedRes.stderr).toContain('Refusing to overwrite');

      const forcedRes = await execCli(['skill', 'install', '--target', conflictRoot, '--force', '--json']);
      expect(forcedRes.code).toBe(0);
      expect(lstatSync(join(conflictRoot, '24hours')).isSymbolicLink()).toBe(true);

      // 7. installSkill auto-detects existing default roots under homeDir, including ~/.pi/agent (creating skills/)
      const fakeHome = join(tmpRoot, 'fake-home');
      mkdirSync(join(fakeHome, '.claude', 'skills'), { recursive: true });
      mkdirSync(join(fakeHome, '.codex', 'skills'), { recursive: true });
      mkdirSync(join(fakeHome, '.pi', 'agent'), { recursive: true });
      const autoResult = installSkill({ homeDir: fakeHome });
      expect(autoResult.entries.map((e) => e.target)).toEqual([
        join(fakeHome, '.claude', 'skills', '24hours'),
        join(fakeHome, '.codex', 'skills', '24hours'),
        join(fakeHome, '.pi', 'agent', 'skills', '24hours'),
      ]);
      expect(existsSync(join(fakeHome, '.pi', 'agent', 'skills', '24hours', 'SKILL.md'))).toBe(true);

      // 7b. A broken/cyclic ~/.pi/agent symlink (ELOOP) MUST NOT prevent installing into valid targets
      const brokenHome = join(tmpRoot, 'broken-pi-home');
      mkdirSync(join(brokenHome, '.claude', 'skills'), { recursive: true });
      mkdirSync(join(brokenHome, '.pi'), { recursive: true });
      symlinkSync(join(brokenHome, '.pi', 'agent'), join(brokenHome, '.pi', 'agent'));
      const resilientResult = installSkill({ homeDir: brokenHome });
      expect(resilientResult.entries.map((e) => e.target)).toEqual([
        join(brokenHome, '.claude', 'skills', '24hours'),
      ]);

      // 8. install-bin --dir <tmpBin>
      const fakeEntry = join(tmpRoot, 'dist-entry.js');
      writeFileSync(fakeEntry, '#!/usr/bin/env node\nconsole.log("ok");\n');
      const binDir = join(tmpRoot, 'bin');
      const binResult = installCliBin({
        dir: binDir,
        entryPath: fakeEntry,
        pathEnv: `${binDir}:/usr/bin`,
      });
      expect(binResult.status).toBe('linked');
      expect(binResult.onPath).toBe(true);
      expect(lstatSync(join(binDir, '24h')).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(binDir, '24h'))).toBe(realpathSync(fakeEntry));

      const binAgain = installCliBin({
        dir: binDir,
        entryPath: fakeEntry,
        pathEnv: '/usr/bin',
      });
      expect(binAgain.status).toBe('up-to-date');
      expect(binAgain.onPath).toBe(false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('resolves packaged cli/skills/24hours, defaults packaged skills to copy, and stabilizes packaged/AppImage CLI installs via <dataDir>/bin/24h', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), '24h-packaged-install-test-'));
    try {
      // Simulate packaged AppImage layout: <tmp>/.mount_24hourABC/resources/cli/{dist/index.js, skills/24hours/SKILL.md}
      const mountDir = join(tmpRoot, '.mount_24hourABC');
      const resourcesDir = join(mountDir, 'resources');
      const cliDistDir = join(resourcesDir, 'cli', 'dist');
      const bundledSkillDir = join(resourcesDir, 'cli', 'skills', '24hours');
      mkdirSync(cliDistDir, { recursive: true });
      mkdirSync(bundledSkillDir, { recursive: true });

      const packagedEntry = join(cliDistDir, 'index.js');
      writeFileSync(packagedEntry, '#!/usr/bin/env node\nconsole.log("packaged");\n', 'utf8');
      writeFileSync(
        join(bundledSkillDir, 'SKILL.md'),
        '---\nname: 24hours\n---\n# Packaged Skill v1\n',
        'utf8',
      );

      // 1. Packaged resource detection & SKILL.md resolution
      expect(isPackagedOrEphemeralPath(bundledSkillDir)).toBe(true);
      expect(isPackagedOrEphemeralPath(packagedEntry)).toBe(true);
      expect(isPackagedOrEphemeralPath('/workspace/repo/skills/24hours', { env: {} })).toBe(false);
      // Inheriting env.APPIMAGE must NOT misclassify a normal source repository path as packaged
      expect(
        isPackagedOrEphemeralPath('/workspace/repo/skills/24hours', {
          env: { APPIMAGE: '/opt/24hours.AppImage' },
        }),
      ).toBe(false);
      expect(
        isPackagedOrEphemeralPath('/Applications/24hours.app/Contents/Resources/cli/skills/24hours', {
          env: {},
        }),
      ).toBe(true);

      expect(resolveSkillDir({ entryPath: packagedEntry })).toBe(realpathSync(bundledSkillDir));
      expect(resolveSkillDir({ resourcesPath: resourcesDir })).toBe(realpathSync(bundledSkillDir));

      // 2. Packaged installSkill defaults to safe copy mode (not symlink into ephemeral mount)
      const fakeHome = join(tmpRoot, 'home');
      const dataDir = join(tmpRoot, 'data');
      const claudeSkills = join(fakeHome, '.claude', 'skills');
      mkdirSync(claudeSkills, { recursive: true });

      const copiedRes = installSkill({
        homeDir: fakeHome,
        entryPath: packagedEntry,
        env: {},
      });
      expect(copiedRes.entries).toHaveLength(1);
      expect(copiedRes.entries[0]?.mode).toBe('copy');
      expect(copiedRes.entries[0]?.status).toBe('copied');
      const installedSkillPath = join(claudeSkills, '24hours');
      expect(lstatSync(installedSkillPath).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(installedSkillPath, 'SKILL.md'), 'utf8')).toContain(
        'Packaged Skill v1',
      );

      // Byte-identical copy re-run is idempotent ('up-to-date')
      const idempCopy = installSkill({
        homeDir: fakeHome,
        entryPath: packagedEntry,
        env: {},
      });
      expect(idempCopy.entries[0]?.status).toBe('up-to-date');

      // Modified target directory is protected against silent overwrite unless force: true
      writeFileSync(join(installedSkillPath, 'SKILL.md'), '# Modified locally\n', 'utf8');
      expect(() =>
        installSkill({
          homeDir: fakeHome,
          entryPath: packagedEntry,
          env: {},
        }),
      ).toThrow(/Refusing to overwrite/);

      const forcedCopy = installSkill({
        homeDir: fakeHome,
        entryPath: packagedEntry,
        env: {},
        force: true,
      });
      expect(forcedCopy.entries[0]?.status).toBe('copied');
      expect(readFileSync(join(installedSkillPath, 'SKILL.md'), 'utf8')).toContain(
        'Packaged Skill v1',
      );

      // 3. Packaged / Electron installCliBin syncs durable <dataDir>/cli/ runtime and links ~/.local/bin/24h -> <dataDir>/bin/24h
      const globalBinDir = join(fakeHome, '.local', 'bin');
      const cliRes = installCliBin({
        dir: globalBinDir,
        homeDir: fakeHome,
        dataDir,
        entryPath: packagedEntry,
        execPath: join(mountDir, '24hours'),
        env: { ELECTRON_RUN_AS_NODE: '1', PATH: `${globalBinDir}:/usr/bin` },
      });
      const expectedShim = join(dataDir, 'bin', '24h');
      const expectedDurableEntry = join(dataDir, 'cli', 'dist', 'index.js');
      expect(cliRes.status).toBe('linked');
      expect(cliRes.onPath).toBe(true);
      expect(cliRes.source).toBe(realpathSync(expectedShim));
      expect(readlinkSync(join(globalBinDir, '24h'))).toBe(realpathSync(expectedShim));
      // Must NOT symlink directly into the ephemeral .mount_* directory
      expect(readlinkSync(join(globalBinDir, '24h'))).not.toContain('.mount_');
      expect(existsSync(expectedDurableEntry)).toBe(true);
      expect(existsSync(join(dataDir, 'cli', 'skills', '24hours', 'SKILL.md'))).toBe(true);

      const shimContent = readFileSync(expectedShim, 'utf8');
      expect(shimContent).toContain('export ELECTRON_RUN_AS_NODE=1');
      expect(shimContent).toContain(expectedDurableEntry);
      expect(shimContent).toContain('command -v node');

      // Relaunching from a new AppImage mount path reports 'outdated' and updates durable runtime + shim in-place without force
      const nextMountDir = join(tmpRoot, '.mount_24hourXYZ');
      const nextEntry = join(nextMountDir, 'resources', 'cli', 'dist', 'index.js');
      mkdirSync(join(nextMountDir, 'resources', 'cli', 'dist'), { recursive: true });
      writeFileSync(nextEntry, '#!/usr/bin/env node\nconsole.log("packaged-v2");\n', 'utf8');

      const statusBeforeRefresh = inspectCliAndSkillsStatus({
        homeDir: fakeHome,
        dataDir,
        binDir: globalBinDir,
        entryPath: nextEntry,
        skillSourceDir: bundledSkillDir,
        execPath: join(nextMountDir, '24hours'),
        env: { ELECTRON_RUN_AS_NODE: '1', PATH: `${globalBinDir}:/usr/bin` },
      });
      expect(statusBeforeRefresh.packaged).toBe(true);
      expect(statusBeforeRefresh.defaultSkillMode).toBe('copy');
      expect(statusBeforeRefresh.cli.status).toBe('outdated');
      expect(statusBeforeRefresh.cli.shimPath).toBe(expectedShim);

      const refreshed = installCliBin({
        dir: globalBinDir,
        homeDir: fakeHome,
        dataDir,
        entryPath: nextEntry,
        execPath: join(nextMountDir, '24hours'),
        env: { ELECTRON_RUN_AS_NODE: '1', PATH: `${globalBinDir}:/usr/bin` },
      });
      expect(refreshed.status).toBe('linked');
      expect(readFileSync(expectedDurableEntry, 'utf8')).toContain('packaged-v2');
      expect(readFileSync(expectedShim, 'utf8')).toContain(join(nextMountDir, '24hours'));

      // 4. Windows wrapper mode writes 24h.cmd with ELECTRON_RUN_AS_NODE=1 + node fallback and safe PowerShell PATH cmd (no setx)
      const winBinDir = join(tmpRoot, 'win-bin');
      const winRes = installCliBin({
        dir: winBinDir,
        homeDir: fakeHome,
        dataDir: join(tmpRoot, 'win-data'),
        entryPath: packagedEntry,
        platform: 'win32',
        isElectron: true,
        execPath: 'C:\\Program Files\\24hours\\24hours.exe',
        pathEnv: `${winBinDir};C:\\Windows\\System32`,
      });
      expect(winRes.mode).toBe('wrapper');
      expect(winRes.status).toBe('written');
      expect(winRes.onPath).toBe(true);
      const winCmdContent = readFileSync(join(winBinDir, '24h.cmd'), 'utf8');
      expect(winCmdContent).toContain('set "ELECTRON_RUN_AS_NODE=1"');
      expect(winCmdContent).toContain('C:\\Program Files\\24hours\\24hours.exe');
      expect(winCmdContent).toContain('where node');
      // Uses flat goto labels (never reads %ERRORLEVEL% inside parenthesized if-blocks)
      expect(winCmdContent).toContain('goto run_bundled');
      expect(winCmdContent).toContain('if errorlevel 1 goto no_runtime');
      expect(winCmdContent).not.toMatch(/if\s+[^(\r\n]*\([^)]*%ERRORLEVEL%/i);
      expect(isManagedCliShimContent(winCmdContent)).toBe(true);

      const winStatusOffPath = inspectCliAndSkillsStatus({
        homeDir: fakeHome,
        dataDir: join(tmpRoot, 'win-data'),
        binDir: "C:\\Users\\O'Brien\\AppData\\Local\\24hours\\bin",
        entryPath: packagedEntry,
        skillSourceDir: bundledSkillDir,
        platform: 'win32',
        pathEnv: 'C:\\Windows\\System32',
      });
      expect(winStatusOffPath.commands.installCli).toMatch(/^& ".*24h\.cmd" install-bin$/);
      expect(winStatusOffPath.commands.installSkill).toMatch(
        /^& ".*24h\.cmd" skill install --copy$/,
      );
      expect(winStatusOffPath.commands.addToPath).toBeDefined();
      expect(winStatusOffPath.commands.addToPath).not.toMatch(/\bsetx\b/i);
      expect(winStatusOffPath.commands.addToPath).toContain(
        "[Environment]::GetEnvironmentVariable('Path', 'User')",
      );
      expect(winStatusOffPath.commands.addToPath).toContain("O''Brien");
      expect(winStatusOffPath.commands.addToPath).toContain('-notcontains');
      expect(buildWindowsAddToPathCommand("C:\\Dir'1")).toContain("C:\\Dir''1");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps global 24h CLI working via durable <dataDir>/cli/ + node fallback after AppImage mount exits, and enforces shim/self-source/shadowing guards', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), '24h-durable-guards-'));
    try {
      const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
      const mountDir = join(tmpRoot, '.mount_24hourLIVE');
      const resourcesCli = join(mountDir, 'resources', 'cli');
      mkdirSync(join(resourcesCli, 'node_modules', '@24hours', 'shared'), { recursive: true });

      cpSync(join(repoRoot, 'packages', 'cli', 'package.json'), join(resourcesCli, 'package.json'));
      cpSync(join(repoRoot, 'packages', 'cli', 'dist'), join(resourcesCli, 'dist'), {
        recursive: true,
      });
      cpSync(
        join(repoRoot, 'packages', 'shared', 'package.json'),
        join(resourcesCli, 'node_modules', '@24hours', 'shared', 'package.json'),
      );
      cpSync(
        join(repoRoot, 'packages', 'shared', 'dist'),
        join(resourcesCli, 'node_modules', '@24hours', 'shared', 'dist'),
        { recursive: true },
      );
      cpSync(realpathSync(join(repoRoot, 'packages', 'cli', 'node_modules', 'semver')), join(resourcesCli, 'node_modules', 'semver'), { recursive: true });
      cpSync(join(repoRoot, 'skills', '24hours'), join(resourcesCli, 'skills', '24hours'), {
        recursive: true,
      });

      const fakeHome = join(tmpRoot, 'home');
      const dataDir = join(tmpRoot, 'data');
      const globalBinDir = join(fakeHome, '.local', 'bin');
      const mountEntry = join(resourcesCli, 'dist', 'index.js');
      const mountElectronExec = join(mountDir, '24hours');
      writeFileSync(mountElectronExec, '#!/bin/sh\nexit 0\n', 'utf8');
      chmodSync(mountElectronExec, 0o755);

      installCliBin({
        dir: globalBinDir,
        homeDir: fakeHome,
        dataDir,
        entryPath: mountEntry,
        execPath: mountElectronExec,
        isElectron: true,
        pathEnv: `${globalBinDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
      });

      // A missing runtime dependency marks the durable copy outdated and re-install self-heals it.
      const installOptions = {
        dir: globalBinDir,
        homeDir: fakeHome,
        dataDir,
        entryPath: mountEntry,
        execPath: mountElectronExec,
        isElectron: true,
        pathEnv: `${globalBinDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
      };
      const module = join(dataDir, 'cli', 'dist', 'commands', 'tasks.js');
      const contents = readFileSync(module);
      for (const corrupt of [() => rmSync(module), () => writeFileSync(module, 'broken')]) {
        corrupt();
        expect(inspectCliBinStatus(installOptions).status).toBe('outdated');
        installCliBin(installOptions);
        expect(readFileSync(module)).toEqual(contents);
      }
      const original = lstatSync(module);
      installCliBin({ ...installOptions, force: true });
      expect(lstatSync(module).ino).toBe(original.ino);
      for (const dependency of ['@24hours/shared', 'semver']) {
        const durableDependency = join(dataDir, 'cli', 'node_modules', dependency);
        expect(existsSync(join(durableDependency, 'package.json'))).toBe(true);
        rmSync(durableDependency, { recursive: true, force: true });
        expect(inspectCliBinStatus(installOptions).status).toBe('outdated');
        installCliBin(installOptions);
        expect(existsSync(join(durableDependency, 'package.json'))).toBe(true);
      }

      // Simulate AppImage exiting and unmounting completely
      rmSync(mountDir, { recursive: true, force: true });
      expect(existsSync(mountDir)).toBe(false);

      // Self-invoking installCliBin from durable <dataDir>/cli/dist/index.js (no explicit dataDir) stays in stable-shim mode
      const xdgRoot = join(tmpRoot, 'xdg-self');
      const xdgDataDir = join(xdgRoot, '24hours');
      const xdgDurableEntry = join(xdgDataDir, 'cli', 'dist', 'index.js');
      mkdirSync(dirname(xdgDurableEntry), { recursive: true });
      writeFileSync(xdgDurableEntry, '#!/usr/bin/env node\nconsole.log("durable");\n', 'utf8');
      const selfBinDir = join(fakeHome, '.local', 'bin-self');
      const selfRes = installCliBin({
        dir: selfBinDir,
        homeDir: fakeHome,
        entryPath: xdgDurableEntry,
        platform: 'linux',
        env: { XDG_DATA_HOME: xdgRoot, PATH: `${selfBinDir}:/usr/bin` },
      });
      expect(selfRes.status).toBe('linked');
      expect(readlinkSync(join(selfBinDir, '24h'))).toBe(
        realpathSync(join(xdgDataDir, 'bin', '24h')),
      );
      const selfAgain = installCliBin({
        dir: selfBinDir,
        homeDir: fakeHome,
        entryPath: xdgDurableEntry,
        platform: 'linux',
        env: { XDG_DATA_HOME: xdgRoot, PATH: `${selfBinDir}:/usr/bin` },
      });
      expect(selfAgain.status).toBe('up-to-date');

      // ensureCliShim preserves unmanaged user file and directory by default without throwing, and replaces only with force: true
      const guardedDataDir = join(tmpRoot, 'guarded-ensure-data');
      mkdirSync(join(guardedDataDir, 'bin', '24h'), { recursive: true });
      writeFileSync(join(guardedDataDir, 'bin', '24h', 'keep.txt'), 'user-dir', 'utf8');
      const userCmdFile = join(guardedDataDir, 'bin', '24h.cmd');
      writeFileSync(userCmdFile, '@echo off\r\necho user-custom-cmd\r\n', 'utf8');
      const devEntryForGuard = join(repoRoot, 'packages', 'cli', 'dist', 'index.js');

      ensureCliShim(guardedDataDir, devEntryForGuard);
      expect(lstatSync(join(guardedDataDir, 'bin', '24h')).isDirectory()).toBe(true);
      expect(readFileSync(join(guardedDataDir, 'bin', '24h', 'keep.txt'), 'utf8')).toBe('user-dir');
      expect(readFileSync(userCmdFile, 'utf8')).toContain('user-custom-cmd');

      ensureCliShim(guardedDataDir, devEntryForGuard, { force: true });
      expect(lstatSync(join(guardedDataDir, 'bin', '24h')).isFile()).toBe(true);
      expect(readFileSync(join(guardedDataDir, 'bin', '24h'), 'utf8')).toContain(
        '# 24hours-cli-shim',
      );
      expect(readFileSync(userCmdFile, 'utf8')).toContain(':: 24hours-cli-shim');

      // Global ~/.local/bin/24h falls back to system node + durable <dataDir>/cli/dist/index.js
      const globalBin = join(globalBinDir, '24h');
      const afterUnmount = execFileSync(globalBin, ['--skill'], {
        cwd: tmpRoot,
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: fakeHome },
        encoding: 'utf8',
      });
      expect(afterUnmount).toContain('name: 24hours');
      expect(afterUnmount).toContain('24h install-bin');
      expect(afterUnmount).toContain('24h update --check');
      const updatePlan = JSON.parse(execFileSync(globalBin, ['update', '--version=1.2.3', '--dry-run', '--json'], {
        cwd: tmpRoot,
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: fakeHome, TWENTYFOUR_INSTALL_OS: 'linux', TWENTYFOUR_INSTALL_ARCH: 'x64' },
        encoding: 'utf8',
      }));
      expect(updatePlan).toMatchObject({ status: 'dry-run', sourceCheckout: false, assetName: '24hours-1.2.3-linux-x86_64.AppImage' });

      // When neither Electron execPath nor system node exists, shim exits 127 with clear message
      const noNode = spawnSync(globalBin, ['--version'], {
        cwd: tmpRoot,
        env: { PATH: '', HOME: fakeHome },
        encoding: 'utf8',
      });
      expect(noNode.status).toBe(127);
      expect(noNode.stderr).toContain('Unable to locate 24hours runtime or system node');

      // Tightened isManagedCliShimContent rejects unrelated user index.js scripts
      expect(
        isManagedCliShimContent('#!/bin/sh\nexec \'/usr/bin/node\' \'/opt/mytool/index.js\' "$@"\n'),
      ).toBe(false);
      expect(
        isManagedCliShimContent(
          '@echo off\r\nsetlocal\r\n"C:\\node.exe" "C:\\mytool\\index.js" %*\r\n',
        ),
      ).toBe(false);
      expect(isManagedCliShimContent('#!/bin/sh\n# 24hours-cli-shim\n')).toBe(true);

      // Foreign file at <dataDir>/bin/24h is pre-checked even when ~/.local/bin/24h does not exist
      const foreignDataDir = join(tmpRoot, 'foreign-data');
      const foreignBinDir = join(tmpRoot, 'fresh-bin');
      mkdirSync(join(foreignDataDir, 'bin'), { recursive: true });
      const foreignShim = join(foreignDataDir, 'bin', '24h');
      writeFileSync(foreignShim, '#!/bin/sh\nexec \'/usr/bin/node\' \'/opt/other/index.js\' "$@"\n');
      const devEntry = join(repoRoot, 'packages', 'cli', 'dist', 'index.js');

      const foreignStatus = inspectCliBinStatus({
        dir: foreignBinDir,
        homeDir: fakeHome,
        dataDir: foreignDataDir,
        entryPath: devEntry,
        pathEnv: `${foreignBinDir}:/usr/bin`,
      });
      expect(foreignStatus.status).toBe('conflict');
      expect(foreignStatus.conflictReason).toContain(foreignShim);
      expect(() =>
        installCliBin({
          dir: foreignBinDir,
          homeDir: fakeHome,
          dataDir: foreignDataDir,
          entryPath: devEntry,
        }),
      ).toThrow(/Refusing to overwrite/);
      expect(readFileSync(foreignShim, 'utf8')).toContain('/opt/other/index.js');

      // installSkill --force refuses to overwrite sourceDir itself
      const selfSourceParent = join(tmpRoot, 'self-skills');
      const selfSourceDir = join(selfSourceParent, '24hours');
      mkdirSync(selfSourceDir, { recursive: true });
      writeFileSync(join(selfSourceDir, 'SKILL.md'), '---\nname: 24hours\n---\n# Keep\n');
      expect(() =>
        installSkill({
          sourceDir: selfSourceDir,
          targets: [selfSourceParent],
          force: true,
        }),
      ).toThrow(/Refusing to overwrite skill source directory/);
      expect(readFileSync(join(selfSourceDir, 'SKILL.md'), 'utf8')).toContain('# Keep');

      // Byte-identical directory skill in source checkout mode reports 'installed' (copy), not 'conflict'
      const sourceHome = join(tmpRoot, 'source-home');
      const sourceClaude = join(sourceHome, '.claude', 'skills');
      mkdirSync(sourceClaude, { recursive: true });
      installSkill({
        homeDir: sourceHome,
        sourceDir: selfSourceDir,
        copy: true,
      });
      const sourceInspect = inspectCliAndSkillsStatus({
        homeDir: sourceHome,
        binDir: join(sourceHome, '.local', 'bin'),
        entryPath: devEntry,
        skillSourceDir: selfSourceDir,
        env: {},
      });
      expect(sourceInspect.defaultSkillMode).toBe('symlink');
      expect(sourceInspect.skills[0]?.status).toBe('installed');
      expect(sourceInspect.skills[0]?.installedMode).toBe('copy');

      // Earlier PATH entry shadowing installed 24h makes buildInstallCommands emit explicit path
      const shadowDir = join(tmpRoot, 'shadow-bin');
      const realBinDir = join(tmpRoot, 'real-bin');
      mkdirSync(shadowDir, { recursive: true });
      const shadow24h = join(shadowDir, '24h');
      writeFileSync(shadow24h, '#!/bin/sh\necho shadow\n');
      chmodSync(shadow24h, 0o755);
      installCliBin({
        dir: realBinDir,
        homeDir: sourceHome,
        entryPath: devEntry,
        pathEnv: `${shadowDir}:${realBinDir}:/usr/bin`,
      });
      const shadowedStatus = inspectCliAndSkillsStatus({
        homeDir: sourceHome,
        binDir: realBinDir,
        entryPath: devEntry,
        skillSourceDir: selfSourceDir,
        pathEnv: `${shadowDir}:${realBinDir}:/usr/bin`,
        env: {},
      });
      expect(shadowedStatus.cli.status).toBe('installed');
      expect(shadowedStatus.cli.onPath).toBe(true);
      expect(shadowedStatus.commands.installCli).toContain(join(realBinDir, '24h'));
      expect(shadowedStatus.commands.installCli).not.toBe('24h install-bin');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('executes standalone packaged resources/cli bundle for skill and update without monorepo access', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), '24h-standalone-resources-'));
    try {
      const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
      const resourcesCli = join(tmpRoot, 'resources', 'cli');
      mkdirSync(join(resourcesCli, 'node_modules', '@24hours', 'shared'), { recursive: true });

      cpSync(join(repoRoot, 'packages', 'cli', 'package.json'), join(resourcesCli, 'package.json'));
      cpSync(join(repoRoot, 'packages', 'cli', 'dist'), join(resourcesCli, 'dist'), {
        recursive: true,
      });
      cpSync(
        join(repoRoot, 'packages', 'shared', 'package.json'),
        join(resourcesCli, 'node_modules', '@24hours', 'shared', 'package.json'),
      );
      cpSync(
        join(repoRoot, 'packages', 'shared', 'dist'),
        join(resourcesCli, 'node_modules', '@24hours', 'shared', 'dist'),
        { recursive: true },
      );
      cpSync(realpathSync(join(repoRoot, 'packages', 'cli', 'node_modules', 'semver')), join(resourcesCli, 'node_modules', 'semver'), { recursive: true });
      cpSync(join(repoRoot, 'skills', '24hours'), join(resourcesCli, 'skills', '24hours'), {
        recursive: true,
      });

      const entry = join(resourcesCli, 'dist', 'index.js');
      const fakeHome = join(tmpRoot, 'home');
      const targetRoot = join(fakeHome, '.claude', 'skills');
      mkdirSync(targetRoot, { recursive: true });
      const cleanEnv = { PATH: process.env.PATH ?? '', HOME: fakeHome };

      const skillOut = execFileSync(process.execPath, [entry, '--skill'], {
        cwd: tmpRoot,
        env: cleanEnv,
        encoding: 'utf8',
      });
      expect(skillOut).toContain('name: 24hours');
      expect(skillOut).toContain('24h install-bin');
      expect(skillOut).toContain('24h update --check');
      const updateOut = execFileSync(process.execPath, [entry, 'update', '--version', '1.2.3', '--dry-run', '--json'], {
        cwd: tmpRoot,
        env: { ...cleanEnv, TWENTYFOUR_INSTALL_OS: 'win32', TWENTYFOUR_INSTALL_ARCH: 'x64' },
        encoding: 'utf8',
      });
      expect(JSON.parse(updateOut)).toMatchObject({ status: 'dry-run', sourceCheckout: false, assetName: '24hours-1.2.3-win-x64.exe' });

      const installOut = execFileSync(
        process.execPath,
        [entry, 'skill', 'install', '--json'],
        {
          cwd: tmpRoot,
          env: cleanEnv,
          encoding: 'utf8',
        },
      );
      const parsed = JSON.parse(installOut) as {
        source: string;
        entries: Array<{ target: string; mode: string; status: string }>;
      };
      expect(parsed.source).toBe(realpathSync(join(resourcesCli, 'skills', '24hours')));
      expect(parsed.entries).toHaveLength(1);
      expect(parsed.entries[0]?.mode).toBe('copy');
      expect(parsed.entries[0]?.status).toBe('copied');
      expect(lstatSync(join(targetRoot, '24hours')).isSymbolicLink()).toBe(false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('auto-resolves workspace by cwd (repo root, subdir, worktree) and by workspace name (-w ulegal)', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), '24h-cwd-resolve-'));
    try {
      const repoAlpha = join(tmpRoot, 'alpha');
      const repoUlegal = join(tmpRoot, 'ulegal');
      const subDir = join(repoUlegal, 'packages', 'api');
      const wtDir = join(repoUlegal, '.24hours', 'worktrees', 'task-1');
      mkdirSync(repoAlpha, { recursive: true });
      mkdirSync(subDir, { recursive: true });
      mkdirSync(wtDir, { recursive: true });

      mockWorkspaces = [
        {
          id: 'ws_alpha',
          name: 'Alpha Repo',
          repoPath: repoAlpha,
          defaultBranch: 'main',
          worktreeEnabled: true,
          maxReviewRounds: 2,
          draftWaitMs: 15000,
          stallTimeoutMs: 600000,
          verifyCommands: [],
          panes: [],
          patrols: [],
          autoStartPanes: false,
          createdAt: '2026-11-21T10:00:00.000Z',
          updatedAt: '2026-11-21T10:00:00.000Z',
        },
        {
          id: 'ws_ulegal',
          name: 'ulegal',
          repoPath: repoUlegal,
          defaultBranch: 'main',
          worktreeEnabled: true,
          maxReviewRounds: 2,
          draftWaitMs: 15000,
          stallTimeoutMs: 600000,
          verifyCommands: [],
          panes: [],
          patrols: [],
          autoStartPanes: false,
          createdAt: '2026-11-21T10:00:00.000Z',
          updatedAt: '2026-11-21T10:00:00.000Z',
        },
      ];
      const env = { TWENTYFOUR_API_URL: baseUrl };

      // Repo root
      requests = [];
      const rootRes = await execCli(['status', '--json'], env, repoUlegal);
      expect(rootRes.code).toBe(0);
      expect((JSON.parse(rootRes.stdout) as { workspaceId: string }).workspaceId).toBe('ws_ulegal');

      // Subdirectory inside repo
      const subRes = await execCli(['status', '--json'], env, subDir);
      expect(subRes.code).toBe(0);
      expect((JSON.parse(subRes.stdout) as { workspaceId: string }).workspaceId).toBe('ws_ulegal');

      // Worktree inside repo
      const wtRes = await execCli(['status', '--json'], env, wtDir);
      expect(wtRes.code).toBe(0);
      expect((JSON.parse(wtRes.stdout) as { workspaceId: string }).workspaceId).toBe('ws_ulegal');

      // Explicit workspace name (-w ulegal) from unrelated cwd
      const byNameRes = await execCli(['status', '-w', 'ulegal', '--json'], env, tmpRoot);
      expect(byNameRes.code).toBe(0);
      expect((JSON.parse(byNameRes.stdout) as { workspaceId: string }).workspaceId).toBe('ws_ulegal');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports workspaces list summaries, rename, delete (--yes guard), panes lifecycle, tasks diff, patrols & alerts', async () => {
    const env = {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    };

    mockWorkspaces[0]!.name = 'Demo Repo';
    mockSummaries = {
      'ws-1': { runningPaneCount: 2, openTaskCount: 3, enabledPatrolCount: 1 },
    };

    // 1. workspaces list shows live summaries
    const wsListRes = await execCli(['workspaces', 'list'], env);
    expect(wsListRes.code).toBe(0);
    expect(wsListRes.stdout).toContain('RUNNING');
    expect(wsListRes.stdout).toContain('OPEN TASKS');
    expect(wsListRes.stdout).toContain('2/0');
    expect(wsListRes.stdout).toContain('3');

    // 2. workspaces rename by name & delete (--yes guard)
    const renameRes = await execCli(['workspaces', 'rename', 'Demo Repo', 'Demo', 'Renamed'], env);
    expect(renameRes.code).toBe(0);
    expect(renameRes.stdout).toContain('Renamed workspace ws-1 -> Demo Renamed');

    const delGuard = await execCli(['workspaces', 'delete', 'ws-1'], env);
    expect(delGuard.code).toBe(2);
    expect(delGuard.stderr).toContain('--yes');

    const delOk = await execCli(['workspaces', 'delete', 'Demo Renamed', '--yes'], env);
    expect(delOk.code).toBe(0);
    expect(delOk.stdout).toContain('Deleted workspace ws-1');

    // 3. panes start / stop / restart / interrupt (single + all)
    requests = [];
    const panesListRes = await execCli(['panes'], env);
    expect(panesListRes.code).toBe(0);
    expect(panesListRes.stdout).toContain('p-dev');

    const startAllRes = await execCli(['panes', 'start', 'all'], env);
    expect(startAllRes.code).toBe(0);
    expect(startAllRes.stdout).toContain('Started 3 pane(s)');

    const stopOneRes = await execCli(['panes', 'stop', 'review'], env);
    expect(stopOneRes.code).toBe(0);
    expect(stopOneRes.stdout).toContain('Stopped pane p-rev');

    const restartAllRes = await execCli(['panes', 'restart', 'all'], env);
    expect(restartAllRes.code).toBe(0);
    expect(restartAllRes.stdout).toContain('Restarted 3 pane(s)');

    const intRes = await execCli(['panes', 'interrupt', 'dev'], env);
    expect(intRes.code).toBe(0);
    expect(intRes.stdout).toContain('Sent SIGINT to pane p-dev');

    // 4. tasks diff (with --file and --max-lines)
    requests = [];
    const diffRes = await execCli(
      ['tasks', 'diff', '#1', '--file', 'src/auth.ts', '--max-lines', '120'],
      env,
    );
    expect(diffRes.code).toBe(0);
    expect(diffRes.stdout).toContain('Diff for task-1: 24h/fix-login-redirect (abc1234) vs main');
    expect(diffRes.stdout).toContain('+return `/home${next}`;');
    expect(requests[0]?.pathname).toBe('/api/workspaces/ws-1/tasks/%231/diff');
    expect(requests[0]?.query).toEqual({ file: 'src/auth.ts', maxLines: '120' });

    // 5. patrols create (--endpoint avoids --url collision), list, run, disable, enable, delete
    requests = [];
    const patrolCreateRes = await execCli(
      [
        'patrols',
        'create',
        'Health',
        'Probe',
        '--kind',
        'http_poll',
        '--diff-mode',
        'new_lines',
        '--endpoint',
        'http://127.0.0.1:9000/health',
        '--pane',
        'advisor',
        '--interval',
        '120',
        '--prompt',
        'Check health output',
      ],
      env,
    );
    expect(patrolCreateRes.code).toBe(0);
    expect(patrolCreateRes.stdout).toContain('Created patrol pat-1 (Health Probe) [http_poll, every 120s]');
    const createPatrolReq = requests.find((r) => r.method === 'POST' && r.pathname.endsWith('/patrols'));
    expect(createPatrolReq?.body).toEqual({
      name: 'Health Probe',
      kind: 'http_poll',
      diffMode: 'new_lines',
      intervalSeconds: 120,
      enabled: true,
      url: 'http://127.0.0.1:9000/health',
      targetPaneId: 'p-adv',
      promptTemplate: 'Check health output',
    });

    const invalidMode = await execCli(['patrols', 'create', 'Invalid', '--kind', 'issue_poll', '--diff-mode', 'delta'], env);
    expect(invalidMode.code).toBe(2);
    expect(invalidMode.stderr).toContain('Invalid --diff-mode "delta"');
    expect(requests.filter((r) => r.method === 'POST' && r.pathname.endsWith('/patrols'))).toHaveLength(1);

    const patrolListRes = await execCli(['patrols', 'list'], env);
    expect(patrolListRes.code).toBe(0);
    expect(patrolListRes.stdout).toContain('Health Probe');

    const preview = ['patrols', 'run', 'Health Probe', '--dry-run'];
    expect((await execCli(preview, env)).code).toBe(2);
    expect(requests.some(r => r.pathname.endsWith('/run'))).toBe(false);
    supportsPatrolDryRun = true;
    const dry = await execCli(preview, env);
    expect(dry.stdout).toContain('Would trigger: no');
    expect(dry.stdout).toContain('open_finding');
    const json = await execCli([...preview, '--json'], env);
    expect(JSON.parse(json.stdout)).toMatchObject({ preview: { wouldTrigger: false, reason: 'open_finding' } });
    supportsPatrolDryRun = false;
    expect(dry.code).toBe(0);
    expect(dry.stderr).toContain('still executes');
    expect(requests.at(-1)?.body).toEqual({ dryRun: true });

    const patrolRunRes = await execCli(['patrols', 'run', 'Health Probe'], env);
    expect(patrolRunRes.code).toBe(0);
    expect(patrolRunRes.stdout).toContain('QUIET');

    const patrolDisableRes = await execCli(['patrols', 'disable', 'Health Probe'], env);
    expect(patrolDisableRes.code).toBe(0);
    expect(patrolDisableRes.stdout).toContain('Disabled patrol pat-1');

    const patrolEnableRes = await execCli(['patrols', 'enable', 'pat-1'], env);
    expect(patrolEnableRes.code).toBe(0);
    expect(patrolEnableRes.stdout).toContain('Enabled patrol pat-1');

    const patrolDelGuard = await execCli(['patrols', 'delete', 'pat-1'], env);
    expect(patrolDelGuard.code).toBe(2);

    const patrolDelRes = await execCli(['patrols', 'delete', 'Health Probe', '--yes'], env);
    expect(patrolDelRes.code).toBe(0);
    expect(patrolDelRes.stdout).toContain('Deleted patrol pat-1');

    // 6. alerts list (unacked default vs --all) & ack (single + all)
    mockAlerts = [
      {
        id: 'al-1',
        workspaceId: 'ws-1',
        kind: 'pane_stalled',
        severity: 'warning',
        title: 'Dev pane stalled',
        message: 'No output for 10m',
        acknowledged: false,
        createdAt: '2026-11-21T10:10:00.000Z',
      },
      {
        id: 'al-2',
        workspaceId: 'ws-1',
        kind: 'merge_ready',
        severity: 'info',
        title: 'Task #1 ready to merge',
        message: 'Verified & approved',
        acknowledged: false,
        createdAt: '2026-11-21T10:12:00.000Z',
      },
      {
        id: 'al-3',
        workspaceId: 'ws-1',
        kind: 'patrol_triggered',
        severity: 'info',
        title: 'Old resolved alert',
        message: 'Already acked',
        acknowledged: true,
        createdAt: '2026-11-21T09:00:00.000Z',
      },
    ];

    const alertsOpenRes = await execCli(['alerts', 'list'], env);
    expect(alertsOpenRes.code).toBe(0);
    expect(alertsOpenRes.stdout).toContain('Dev pane stalled');
    expect(alertsOpenRes.stdout).not.toContain('Old resolved alert');

    const alertsAllRes = await execCli(['alerts', 'list', '--all'], env);
    expect(alertsAllRes.code).toBe(0);
    expect(alertsAllRes.stdout).toContain('Old resolved alert');

    const ackOneRes = await execCli(['alerts', 'ack', 'al-1'], env);
    expect(ackOneRes.code).toBe(0);
    expect(ackOneRes.stdout).toContain('Acknowledged alert al-1');

    const ackAllRes = await execCli(['alerts', 'ack', 'all'], env);
    expect(ackAllRes.code).toBe(0);
    expect(ackAllRes.stdout).toContain('Acknowledged 1 alert(s)');
  });

  it('supports repeatable --attach / -a local file paths on tasks create/update, send, and handoff', async () => {
    const attDir = mkdtempSync(join(tmpdir(), '24h-cli-att-'));
    const shotPath = join(attDir, 'bug-shot.png');
    const logPath = join(attDir, 'stack.log');
    writeFileSync(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(logPath, 'TypeError: boom\n', 'utf8');

    try {
      const env = {
        [HOOK_ENV_VARS.DAEMON_URL]: baseUrl,
        [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      };

      // 1. tasks create --attach (repeatable)
      requests.length = 0;
      const createRes = await execCli(
        ['tasks', 'create', 'Fix crash', '--attach', shotPath, '-a', logPath, '--json'],
        env,
      );
      expect(createRes.code).toBe(0);
      const createReq = requests.find((r) => r.method === 'POST' && r.pathname.endsWith('/tasks'));
      const createBody = createReq?.body as { attachments?: Array<{ path: string; kind: string }> };
      expect(createBody.attachments).toHaveLength(2);
      expect(createBody.attachments?.[0]).toMatchObject({ path: shotPath, kind: 'image' });
      expect(createBody.attachments?.[1]).toMatchObject({ path: logPath, kind: 'file' });

      // 2. tasks update --attach
      requests.length = 0;
      const updateRes = await execCli(['tasks', 'update', 'task-1', '--attach', shotPath], env);
      expect(updateRes.code).toBe(0);
      const patchReq = requests.find((r) => r.method === 'PATCH' && r.pathname.endsWith('/tasks/task-1'));
      const patchBody = patchReq?.body as { attachments?: Array<{ path: string }> };
      expect(patchBody.attachments?.[0]?.path).toBe(shotPath);

      // 3. send with --attach (even without message text)
      requests.length = 0;
      const sendRes = await execCli(['send', 'dev', '--attach', shotPath], env);
      expect(sendRes.code).toBe(0);
      const sendReq = requests.find((r) => r.method === 'POST' && r.pathname.endsWith('/send'));
      const sendBody = sendReq?.body as { text: string; attachments?: Array<{ path: string }> };
      expect(sendBody.text).toBe('');
      expect(sendBody.attachments?.[0]?.path).toBe(shotPath);

      // 4. handoff with --attach
      requests.length = 0;
      const handoffRes = await execCli(
        ['handoff', 'review', 'Check screenshot', '--task', 'task-1', '--attach', logPath],
        env,
      );
      expect(handoffRes.code).toBe(0);
      const hofReq = requests.find((r) => r.method === 'POST' && r.pathname.endsWith('/handoff'));
      const hofBody = hofReq?.body as { attachments?: Array<{ path: string }> };
      expect(hofBody.attachments?.[0]?.path).toBe(logPath);

      // 5. Missing file fails cleanly with usage error (exit 2)
      const missingRes = await execCli(
        ['send', 'dev', 'hi', '--attach', join(attDir, 'missing.png')],
        env,
      );
      expect(missingRes.code).toBe(2);
      expect(missingRes.stderr).toContain('Attachment file not found');
    } finally {
      rmSync(attDir, { recursive: true, force: true });
    }
  });

  it('blocks send/handoff/escalate on waiting_input and blocked panes by default and allows override via --force', async () => {
    mockPanes = [
      makePane({
        paneId: 'p-dev',
        name: 'Dev',
        role: 'dev',
        status: 'waiting_input',
        statusDetail: 'Trust folder?',
        activeTaskId: 'task-1',
      }),
      makePane({
        paneId: 'p-rev',
        name: 'Review',
        role: 'review',
        status: 'blocked',
        statusDetail: 'Waiting for auth',
      }),
      makePane({
        paneId: 'p-adv',
        name: 'Advisor',
        role: 'advisor',
        status: 'waiting_input',
        statusDetail: 'Confirm action?',
      }),
    ];
    const env = {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
      [HOOK_ENV_VARS.PANE_ID]: 'p-dev',
    };

    // 1. 24h send without --force on waiting_input -> exit 1, --json preserves deliveryStatus & deliveryError
    requests = [];
    const blockedSend = await execCli(['send', 'dev', 'yes', '--json'], env);
    expect(blockedSend.code).toBe(1);
    expect(blockedSend.stderr).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    const sendJson = JSON.parse(blockedSend.stdout);
    expect(sendJson.deliveryStatus).toBe('failed');
    expect(sendJson.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    expect(sendJson.handoff.deliveryStatus).toBe('failed');
    expect(sendJson.handoff.deliveryError).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    const sendReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-dev/send');
    expect(sendReq?.body).toMatchObject({
      respectDraftShield: true,
      allowWhenBlocked: false,
    });

    // 2. 24h send with --force -> maps respectDraftShield: false AND allowWhenBlocked: true -> delivered (exit 0)
    requests = [];
    const forcedSend = await execCli(['send', 'dev', 'y', '--force', '--json'], env);
    expect(forcedSend.code).toBe(0);
    expect(JSON.parse(forcedSend.stdout).deliveryStatus).toBe('delivered');
    const forcedSendReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-dev/send');
    expect(forcedSendReq?.body).toMatchObject({
      respectDraftShield: false,
      allowWhenBlocked: true,
    });

    // 3. 24h handoff (with task) on blocked pane without --force -> exit 1, PANE_BLOCKED
    requests = [];
    const blockedHandoff = await execCli(
      ['handoff', 'review', 'Please review', '--task', 'task-1', '--json'],
      env,
    );
    expect(blockedHandoff.code).toBe(1);
    expect(blockedHandoff.stderr).toContain(PANE_BLOCKED_ERROR_CODE);
    const hofJson = JSON.parse(blockedHandoff.stdout);
    expect(hofJson.deliveryStatus).toBe('failed');
    expect(hofJson.deliveryError).toContain(PANE_BLOCKED_ERROR_CODE);
    const hofReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff');
    expect(hofReq?.body).toMatchObject({
      respectDraftShield: true,
      allowWhenBlocked: false,
    });

    // 4. 24h handoff (with task) + --force -> exit 0, delivered
    requests = [];
    const forcedHandoff = await execCli(
      ['handoff', 'review', 'Force review', '--task', 'task-1', '--force'],
      env,
    );
    expect(forcedHandoff.code).toBe(0);
    expect(forcedHandoff.stdout).toContain('delivery=delivered');
    const forcedHofReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff');
    expect(forcedHofReq?.body).toMatchObject({
      respectDraftShield: false,
      allowWhenBlocked: true,
    });

    // 5. 24h handoff (pane-only fallback, no task) on blocked pane -> blocked without --force, allowed with --force
    const noTaskEnv = {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    };
    requests = [];
    const blockedPaneHandoff = await execCli(['handoff', 'review', 'Quick ping'], noTaskEnv);
    expect(blockedPaneHandoff.code).toBe(1);
    expect(blockedPaneHandoff.stderr).toContain(PANE_BLOCKED_ERROR_CODE);
    const paneHofReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-rev/send');
    expect(paneHofReq?.body).toMatchObject({
      respectDraftShield: true,
      allowWhenBlocked: false,
    });

    requests = [];
    const forcedPaneHandoff = await execCli(
      ['handoff', 'review', 'Quick ping', '--force'],
      noTaskEnv,
    );
    expect(forcedPaneHandoff.code).toBe(0);
    const forcedPaneHofReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-rev/send');
    expect(forcedPaneHofReq?.body).toMatchObject({
      respectDraftShield: false,
      allowWhenBlocked: true,
    });

    // 6. 24h escalate on waiting_input advisor (task path & pane-only path) -> blocked without --force (no false ESCALATED_TO_ADVISOR), allowed with --force
    requests = [];
    const blockedEsc = await execCli(['escalate', 'Need ruling'], env);
    expect(blockedEsc.code).toBe(1);
    expect(blockedEsc.stderr).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    expect(blockedEsc.stderr).not.toContain('ESCALATED_TO_ADVISOR');

    requests = [];
    const forcedEsc = await execCli(['escalate', 'Need ruling', '--force'], env);
    expect(forcedEsc.code).toBe(0);
    expect(forcedEsc.stdout).toContain('ESCALATED_TO_ADVISOR');
    const forcedEscReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/tasks/task-1/handoff');
    expect(forcedEscReq?.body).toMatchObject({
      respectDraftShield: false,
      allowWhenBlocked: true,
    });

    requests = [];
    const blockedPaneEsc = await execCli(['escalate', 'Urgent pane-only escalation'], noTaskEnv);
    expect(blockedPaneEsc.code).toBe(1);
    expect(blockedPaneEsc.stderr).toContain(PANE_WAITING_INPUT_ERROR_CODE);
    expect(blockedPaneEsc.stderr).not.toContain('ESCALATED_TO_ADVISOR');
    const blockedPaneEscReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-adv/send');
    expect(blockedPaneEscReq?.body).toMatchObject({
      respectDraftShield: true,
      allowWhenBlocked: false,
    });

    requests = [];
    const forcedPaneEsc = await execCli(
      ['escalate', 'Urgent pane-only escalation', '--force'],
      noTaskEnv,
    );
    expect(forcedPaneEsc.code).toBe(0);
    expect(forcedPaneEsc.stdout).toContain('ESCALATED_TO_ADVISOR');
    const forcedPaneEscReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-adv/send');
    expect(forcedPaneEscReq?.body).toMatchObject({
      respectDraftShield: false,
      allowWhenBlocked: true,
    });

    // 7. Canonical SKILL.md stays synced with blocked-pane guard and --force contract
    const skillRes = await execCli(['--skill'], {});
    expect(skillRes.code).toBe(0);
    expect(skillRes.stdout).toContain('PANE_WAITING_INPUT');
    expect(skillRes.stdout).toContain('PANE_BLOCKED');
    expect(skillRes.stdout).toContain('allowWhenBlocked');
  });

  it('supports `24h read --mode <unwrapped|recent|visible|raw>`, rejects invalid/conflicting modes, and syncs SKILL.md', async () => {
    const env = {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    };
    const rawStream = '\x1b[36mRENDERED_LINE_1\x1b[0m\nRENDERED_LINE_2';
    mockBufferResponse = {
      lines: ['\x1b[36mRENDERED_LINE_1\x1b[0m', 'RENDERED_LINE_2'],
      cleanLines: ['RENDERED_LINE_1', 'RENDERED_LINE_2'],
      raw: rawStream,
    };

    // 1. Explicit --mode unwrapped, recent, visible (both space and = syntax)
    for (const [args, expectedQuery] of [
      [['read', 'dev', '--mode', 'unwrapped', '--lines', '30'], { lines: '30', mode: 'unwrapped' }],
      [['read', 'dev', '--mode', 'recent', '-n', '15'], { lines: '15', mode: 'recent' }],
      [['read', 'dev', '--mode=visible', '--json'], { lines: '80', mode: 'visible' }],
    ] as const) {
      requests = [];
      const res = await execCli([...args], env);
      expect(res.code).toBe(0);
      const req = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-dev/buffer');
      expect(req?.query).toEqual(expectedQuery);
      if (args.includes('--json')) {
        const parsed = JSON.parse(res.stdout);
        expect(parsed.mode).toBe('visible');
        expect(parsed.lines).toEqual(['RENDERED_LINE_1', 'RENDERED_LINE_2']);
      } else {
        expect(res.stdout).toBe('RENDERED_LINE_1\nRENDERED_LINE_2');
      }
    }

    // 2. --mode raw sends raw=1 & mode=raw and outputs raw ANSI stream verbatim
    requests = [];
    const rawModeRes = await execCli(['read', 'dev', '--mode', 'raw', '--lines', '20'], env);
    expect(rawModeRes.code).toBe(0);
    expect(rawModeRes.stdout).toBe(rawStream);
    expect(rawModeRes.stdout).toContain('\x1b[36m');
    const rawModeReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-dev/buffer');
    expect(rawModeReq?.query).toEqual({ lines: '20', mode: 'raw', raw: '1' });

    // 3. --mode raw --ansi is allowed (consistent flags)
    requests = [];
    const consistentRes = await execCli(['read', 'dev', '--mode', 'raw', '--ansi'], env);
    expect(consistentRes.code).toBe(0);
    expect(consistentRes.stdout).toBe(rawStream);

    // 4. Invalid --mode returns exit code 2 without network call
    requests = [];
    const invalidRes = await execCli(['read', 'dev', '--mode', 'bogus'], env);
    expect(invalidRes.code).toBe(2);
    expect(invalidRes.stderr).toContain('Invalid --mode "bogus"');
    expect(requests.length).toBe(0);

    // 5. Conflicting --mode visible --ansi returns exit code 2 without network call
    requests = [];
    const conflictRes = await execCli(['read', 'dev', '--mode', 'visible', '--ansi'], env);
    expect(conflictRes.code).toBe(2);
    expect(conflictRes.stderr).toContain('Cannot combine --ansi/--raw with --mode visible');
    expect(requests.length).toBe(0);

    // 6. SKILL.md stays synced with --mode contract
    const skillRes = await execCli(['--skill'], {});
    expect(skillRes.code).toBe(0);
    expect(skillRes.stdout).toContain('--mode unwrapped');
    expect(skillRes.stdout).toContain('recent');
    expect(skillRes.stdout).toContain('visible');
  });

  it('supports --assign <pane> on tasks create and tasks update to queue quietly without waking panes', async () => {
    const env = {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    };

    // 1. tasks create --assign advisor resolves role -> paneId and never sends PTY messages
    requests = [];
    const createRes = await execCli(
      ['tasks', 'create', 'Queued follow-up', '--assign', 'advisor', '--json'],
      env,
    );
    expect(createRes.code).toBe(0);
    const createdJson = JSON.parse(createRes.stdout) as { task: Task };
    expect(createdJson.task.assignedPaneId).toBe('p-adv');
    const createReq = requests.find((r) => r.method === 'POST' && r.pathname === '/api/workspaces/ws-1/tasks');
    expect(createReq?.body).toMatchObject({
      title: 'Queued follow-up',
      assignedPaneId: 'p-adv',
      source: 'cli',
    });
    expect(
      requests.some((r) => r.pathname.endsWith('/send') || r.pathname.endsWith('/handoff')),
    ).toBe(false);

    // 2. tasks update --assign=reviewer (or pane name / ID) updates assignedPaneId quietly
    requests = [];
    const updateRes = await execCli(
      ['tasks', 'update', 'task-1', '--assign=reviewer', '--json'],
      env,
    );
    expect(updateRes.code).toBe(0);
    const updatedJson = JSON.parse(updateRes.stdout) as { task: Task };
    expect(updatedJson.task.assignedPaneId).toBe('p-rev');
    const patchReq = requests.find(
      (r) => r.method === 'PATCH' && r.pathname === '/api/workspaces/ws-1/tasks/task-1',
    );
    expect(patchReq?.body).toEqual({ assignedPaneId: 'p-rev' });
    expect(
      requests.some((r) => r.pathname.endsWith('/send') || r.pathname.endsWith('/handoff')),
    ).toBe(false);

    // 3. Invalid or empty --assign selector fails cleanly with exit code 2 and sends zero mutations
    requests = [];
    const badCreate = await execCli(['tasks', 'create', 'Bad assign', '--assign', 'nonexistent'], env);
    expect(badCreate.code).toBe(2);
    expect(badCreate.stderr).toContain('not found');
    expect(requests.some((r) => r.method === 'POST' || r.method === 'PATCH')).toBe(false);

    requests = [];
    const emptyUpdate = await execCli(['tasks', 'update', 'task-1', '--assign', '   '], env);
    expect(emptyUpdate.code).toBe(2);
    expect(emptyUpdate.stderr).toContain('--assign');
    expect(requests).toHaveLength(0);

    // 4. Help output & SKILL.md stay synced with --assign <pane>
    const helpRes = await execCli(['--help'], env);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain('--assign <pane>');
    const skillRes = await execCli(['--skill'], {});
    expect(skillRes.code).toBe(0);
    expect(skillRes.stdout).toContain('--assign <pane>');
  });

  it('supports 24h webhooks list|add|update|rm|test with --json, secret redaction, --yes guard, and SKILL.md sync', async () => {
    const env = { TWENTYFOUR_API_URL: baseUrl };

    // 1. Add webhook with template, events, secret, chat-id, allow-private-host
    const addRes = await execCli(
      [
        'webhooks',
        'add',
        'Ops Telegram',
        'https://api.telegram.org/bot12345:SECRET_BOT_TOKEN/sendMessage',
        '--template',
        'telegram',
        '--chat-id',
        '-1001234',
        '--events',
        'verify_failed,merge_ready',
        '--secret',
        'cli-hmac-secret',
        '--allow-private-host',
        '-w',
        '24hours',
        '--json',
      ],
      env,
    );
    expect(addRes.code).toBe(0);
    const added = JSON.parse(addRes.stdout) as { webhook: WebhookTarget };
    expect(added.webhook.id).toBe('whk-1');
    expect(added.webhook.template).toBe('telegram');
    expect(added.webhook.chatId).toBe('-1001234');
    expect(added.webhook.workspaceId).toBe('ws-1');
    expect(added.webhook.alertKinds).toEqual(['verify_failed', 'merge_ready']);
    expect(added.webhook.hasSecret).toBe(true);
    expect(added.webhook.url).toBe('https://api.telegram.org/bot<redacted>/sendMessage');
    expect(addRes.stdout).not.toContain('cli-hmac-secret');
    expect(addRes.stdout).not.toContain('SECRET_BOT_TOKEN');

    // 2. List masks Telegram bot token in both human-readable table AND --json output, never prints secret
    const listHuman = await execCli(['webhooks', 'list'], env);
    expect(listHuman.code).toBe(0);
    expect(listHuman.stdout).toContain('Ops Telegram');
    expect(listHuman.stdout).toContain('/bot<redacted>/sendMessage');
    expect(listHuman.stdout).not.toContain('SECRET_BOT_TOKEN');
    expect(listHuman.stdout).not.toContain('cli-hmac-secret');

    const listJson = await execCli(['webhooks', 'list', '--json'], env);
    expect(listJson.code).toBe(0);
    expect(listJson.stdout).not.toContain('SECRET_BOT_TOKEN');
    expect(listJson.stdout).not.toContain('cli-hmac-secret');
    expect((JSON.parse(listJson.stdout) as { webhooks: WebhookTarget[] }).webhooks).toHaveLength(1);

    // 3. Update preserves secret when omitted, and clears secret with --clear-secret
    const updKeep = await execCli(
      ['webhooks', 'update', 'Ops Telegram', '--name', 'Ops TG', '--disable', '--json'],
      env,
    );
    expect(updKeep.code).toBe(0);
    const kept = JSON.parse(updKeep.stdout) as { webhook: WebhookTarget };
    expect(kept.webhook.name).toBe('Ops TG');
    expect(kept.webhook.enabled).toBe(false);
    expect(kept.webhook.hasSecret).toBe(true);

    const updClear = await execCli(
      ['webhooks', 'update', 'whk-1', '--clear-secret', '--enable', '--global', '--json'],
      env,
    );
    expect(updClear.code).toBe(0);
    const cleared = JSON.parse(updClear.stdout) as { webhook: WebhookTarget };
    expect(cleared.webhook.hasSecret).toBe(false);
    expect(cleared.webhook.enabled).toBe(true);
    expect(cleared.webhook.workspaceId).toBeUndefined();

    // 4. Test webhook returns exit 0 on ok and exit 1 on failure
    const testOk = await execCli(['webhooks', 'test', 'Ops TG', '--json'], env);
    expect(testOk.code).toBe(0);
    expect(JSON.parse(testOk.stdout)).toMatchObject({ ok: true, statusCode: 200, latencyMs: 14 });

    mockWebhookTestOk = false;
    const testFail = await execCli(['webhooks', 'test', 'whk-1'], env);
    expect(testFail.code).toBe(1);
    expect(testFail.stdout).toContain('FAILED');

    // 5. rm refuses without --yes (exit 2) and deletes with --yes (exit 0)
    const rmBlocked = await execCli(['webhooks', 'rm', 'whk-1'], env);
    expect(rmBlocked.code).toBe(2);
    expect(rmBlocked.stderr).toContain('--yes');

    const rmOk = await execCli(['webhooks', 'rm', 'whk-1', '--yes', '--json'], env);
    expect(rmOk.code).toBe(0);
    expect(JSON.parse(rmOk.stdout)).toMatchObject({ webhookId: 'whk-1', deleted: true });

    // 6. Help & SKILL.md stay synced
    const helpRes = await execCli(['--help'], env);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain('24h webhooks');
    const skillRes = await execCli(['--skill'], {});
    expect(skillRes.code).toBe(0);
    expect(skillRes.stdout).toContain('24h webhooks');
  });

  it('hard-blocks 24h tasks pr / export-pr inside ANY managed pane (including Advisor) with zero HTTP calls, and supports external human pr-preview & PR export', async () => {
    const baseEnv = {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    };

    // 1. Managed-pane guard blocks ALL 4 env markers (including Advisor) BEFORE any HTTP call
    const blockedEnvs: Array<Record<string, string>> = [
      { ...baseEnv, [HOOK_ENV_VARS.PANE_ID]: 'pane-dev-1', [HOOK_ENV_VARS.PANE_ROLE]: 'dev' },
      { ...baseEnv, [HOOK_ENV_VARS.PANE_ID]: 'pane-review-1', [HOOK_ENV_VARS.PANE_ROLE]: 'review' },
      { ...baseEnv, [HOOK_ENV_VARS.PANE_ID]: 'pane-advisor-1', [HOOK_ENV_VARS.PANE_ROLE]: 'advisor' },
      { ...baseEnv, [HOOK_ENV_VARS.HOOK_TOKEN]: 'secret-pane-hook-token' },
      { ...baseEnv, [HOOK_ENV_VARS.BLOCK_PUSH]: '1' },
      { ...baseEnv, [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1' },
    ];
    for (const blockedEnv of blockedEnvs) {
      requests = [];
      const resPr = await execCli(
        ['tasks', 'pr', '#1', '--sha', 'abc1234', '--confirm-push'],
        blockedEnv,
      );
      expect(resPr.code).toBe(2);
      expect(resPr.stderr).toContain(PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE);
      expect(requests).toHaveLength(0);

      const resAlias = await execCli(
        ['tasks', 'export-pr', '#1', '--sha', 'abc1234', '--yes'],
        blockedEnv,
      );
      expect(resAlias.code).toBe(2);
      expect(resAlias.stderr).toContain(PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE);
      expect(requests).toHaveLength(0);
    }

    // 1b. Managed-pane guard & missing --confirm-push MUST fail with ZERO HTTP calls even when
    //     TWENTYFOUR_WORKSPACE_ID is unset OR -w passes a workspace name (before resolveWorkspaceId)
    const noWsBlockedEnvs: Array<Record<string, string>> = [
      { TWENTYFOUR_API_URL: baseUrl, [HOOK_ENV_VARS.PANE_ID]: 'pane-advisor-1', [HOOK_ENV_VARS.PANE_ROLE]: 'advisor' },
      { TWENTYFOUR_API_URL: baseUrl, [HOOK_ENV_VARS.HOOK_TOKEN]: 'tok-1' },
      { TWENTYFOUR_API_URL: baseUrl, [HOOK_ENV_VARS.BLOCK_PUSH]: '1' },
      { TWENTYFOUR_API_URL: baseUrl, [HOOK_ENV_VARS.BLOCK_GIT_PUSH]: '1' },
    ];
    for (const noWsEnv of noWsBlockedEnvs) {
      requests = [];
      const blockedNoWs = await execCli(
        ['tasks', 'pr', '#1', '-w', '24hours', '--sha', 'abc1234', '--confirm-push'],
        noWsEnv,
      );
      expect(blockedNoWs.code).toBe(2);
      expect(blockedNoWs.stderr).toContain(PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE);
      expect(requests).toHaveLength(0);
    }

    requests = [];
    const unconfirmedNoWs = await execCli(
      ['tasks', 'pr', '#1', '-w', '24hours', '--sha', 'abc1234'],
      { TWENTYFOUR_API_URL: baseUrl },
    );
    expect(unconfirmedNoWs.code).toBe(2);
    expect(unconfirmedNoWs.stderr).toContain('--confirm-push');
    expect(requests).toHaveLength(0);

    // 1c. --remote, --base, --body are strictly single-value flags (string, never string[])
    const singleFlagParsed = parseCliArgs([
      'tasks',
      'pr',
      '#1',
      '--remote',
      'origin',
      '--remote',
      'upstream',
      '--base',
      'main',
      '--base',
      'develop',
      '--body',
      'first',
      '--body',
      'second',
      '--confirm-push',
    ]);
    expect(singleFlagParsed.options.remote).toBe('upstream');
    expect(singleFlagParsed.options.base).toBe('develop');
    expect(singleFlagParsed.options.body).toBe('second');

    // 2. External terminal MUST pass --confirm-push or --yes
    requests = [];
    const noConfirm = await execCli(['tasks', 'pr', '#1', '--sha', 'abc1234'], baseEnv);
    expect(noConfirm.code).toBe(2);
    expect(noConfirm.stderr).toContain('--confirm-push');
    expect(requests).toHaveLength(0);

    // 3. pr-preview works cleanly in human & --json modes (including GH_CLI_NOT_FOUND guidance)
    requests = [];
    const previewHuman = await execCli(
      ['tasks', 'pr-preview', '#1', '--remote', 'origin', '--base', 'main'],
      baseEnv,
    );
    expect(previewHuman.code).toBe(0);
    expect(previewHuman.stdout).toContain('24h/fix-login-redirect -> main');
    expect(previewHuman.stdout).toContain('GitHub CLI:    ready (gh version 2.65.0)');
    expect(previewHuman.stdout).toContain('Ready / Draft: ready / ready');
    expect(requests[0]?.pathname).toBe('/api/workspaces/ws-1/tasks/%231/pr-preview');
    expect(requests[0]?.query).toEqual({ remote: 'origin', base: 'main' });

    mockPrPreviewOverride = {
      ghAvailable: false,
      ghAuthenticated: false,
      ghStatusCode: GH_CLI_NOT_FOUND_ERROR_CODE,
      ghGuidance: 'Install GitHub CLI (https://cli.github.com/)',
      canExport: false,
      canExportDraft: false,
      blockers: ['GH_CLI_NOT_FOUND: Install GitHub CLI'],
    };
    const previewMissingGh = await execCli(['tasks', 'pr-preview', '#1', '--json'], baseEnv);
    expect(previewMissingGh.code).toBe(0);
    expect(JSON.parse(previewMissingGh.stdout)).toMatchObject({
      preview: {
        ghStatusCode: GH_CLI_NOT_FOUND_ERROR_CODE,
        canExport: false,
      },
    });
    mockPrPreviewOverride = null;

    // 4. External human PR export with explicit --sha & --confirm-push & --draft
    requests = [];
    const exportDraft = await execCli(
      [
        'tasks',
        'pr',
        '#1',
        '--remote',
        'origin',
        '--base',
        'main',
        '--title',
        'Fix redirect',
        '--body',
        'Detailed PR body',
        '--draft',
        '--sha',
        'abc1234def5678',
        '--confirm-push',
        '--json',
      ],
      baseEnv,
    );
    expect(exportDraft.code).toBe(0);
    expect(JSON.parse(exportDraft.stdout)).toMatchObject({
      result: {
        ok: true,
        prUrl: 'https://github.com/acme/demo/pull/42',
        prNumber: 42,
        draft: true,
      },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.pathname).toBe('/api/workspaces/ws-1/tasks/%231/export-pr');
    expect(requests[0]?.headers['x-pane-id']).toBeUndefined();
    expect(requests[0]?.body).toEqual({
      expectedHeadSha: 'abc1234def5678',
      confirmHumanApproval: true,
      remote: 'origin',
      baseBranch: 'main',
      title: 'Fix redirect',
      body: 'Detailed PR body',
      draft: true,
    });

    // 5. Alias export-pr with --yes and omitted --sha auto-fetches headSha via pr-preview first
    requests = [];
    const exportAutoSha = await execCli(['tasks', 'export-pr', '#1', '--yes'], baseEnv);
    expect(exportAutoSha.code).toBe(0);
    expect(exportAutoSha.stdout).toContain('Created PR #42');
    expect(exportAutoSha.stdout).toContain('https://github.com/acme/demo/pull/42');
    expect(requests).toHaveLength(2);
    expect(requests[0]?.pathname).toBe('/api/workspaces/ws-1/tasks/%231/pr-preview');
    expect(requests[1]?.pathname).toBe('/api/workspaces/ws-1/tasks/%231/export-pr');
    expect(requests[1]?.body).toMatchObject({
      expectedHeadSha: 'abc1234def5678901234567890abcdef12345678',
      confirmHumanApproval: true,
    });

    // 6. Help & SKILL.md stay synced with pr-preview & external-human-only pr
    const helpRes = await execCli(['--help'], baseEnv);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain('pr-preview:');
    expect(helpRes.stdout).toContain('pr / export-pr:');
    const skillRes = await execCli(['--skill'], {});
    expect(skillRes.code).toBe(0);
    expect(skillRes.stdout).toContain('tasks pr-preview');
    expect(skillRes.stdout).toContain('24h tasks pr');
  });

  it('resolves ID-shaped workspace names, prefers real IDs and rejects ambiguous names', async () => {
    mockWorkspaces = [{ ...mockWorkspaces[0]!, name: 'ws-demo' }];
    const env = { TWENTYFOUR_API_URL: baseUrl };
    for (const args of [['workspaces', 'show', 'ws-demo'], ['workspaces', 'show', '-w', 'ws-demo']]) {
      const res = await execCli([...args, '--json'], env);
      expect(JSON.parse(res.stdout).workspace.id).toBe('ws-1');
    }
    mockWorkspaces.push({ ...mockWorkspaces[0]!, id: 'ws-2' });
    expect((await execCli(['workspaces', 'show', 'ws-demo'], env)).stderr).toContain('Multiple workspaces');
    mockWorkspaces[1]!.name = 'ws-1';
    expect(JSON.parse((await execCli(['workspaces', 'show', 'ws-1', '--json'], env)).stdout).workspace.id).toBe('ws-1');
  });

  it('uses the latest valid human input or start time even with old output', () => {
    const now = new Date().toISOString();
    const old = '2001-01-01T00:00:00Z';
    expect(formatPaneStatus([makePane({ lastOutputAt: old, lastHumanInputAt: now })])).toContain('just now');
    expect(formatPaneStatus([makePane({ startedAt: now, lastOutputAt: undefined, lastHumanInputAt: old })])).toContain('just now');
  });

  it('supports --limit, --compact, combined flags, and validates invalid --limit on `24h tasks list`', async () => {
    const baseEnv = {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    };
    const makeRichTask = (
      seq: number,
      overrides: Partial<Task> = {},
    ): Task =>
      makeTask({
        id: `task-rich-${seq}`,
        seq,
        title: `Task ${seq} title`,
        description: `Verbose markdown spec for task #${seq}: ${'detail-'.repeat(80)}`,
        conclusion: `Completed summary #${seq}`,
        status: seq === 1 ? 'ready' : seq === 2 ? 'ready' : 'active',
        priority: seq === 1 ? 'urgent' : 'high',
        labels: ['p0', `batch-${seq}`],
        assignedPaneId: 'pane-dev-1',
        branchName: `24h/task-${seq}`,
        worktreePath: `/repo/.24hours/worktrees/task-${seq}`,
        verifiedSha: '1111111222222233333334444444555555566666',
        reviewedSha: '1111111222222233333334444444555555566666',
        mergedSha: seq === 1 ? 'aaaaaaa222222233333334444444555555566666' : undefined,
        prUrl: seq === 1 ? 'https://github.com/acme/demo/pull/101' : undefined,
        prNumber: seq === 1 ? 101 : undefined,
        prDraft: seq === 1 ? false : undefined,
        attachments: [
          {
            id: `att-${seq}`,
            path: `/tmp/att-${seq}.png`,
            name: `att-${seq}.png`,
            kind: 'image',
            sizeBytes: 2048,
            source: 'local',
          },
        ],
        lastVerifyResult: {
          passed: true,
          headSha: '1111111222222233333334444444555555566666',
          startedAt: '2026-11-21T10:00:00.000Z',
          finishedAt: '2026-11-21T10:00:05.000Z',
          steps: [
            {
              name: 'test',
              command: 'pnpm test',
              exitCode: 0,
              passed: true,
              durationMs: 5000,
              output: 'verbose verify output '.repeat(100),
            },
          ],
        },
        lastReviewVerdict: {
          id: `verdict-${seq}`,
          round: 1,
          decision: 'approved',
          reviewerPaneId: 'pane-review-1',
          headSha: '1111111222222233333334444444555555566666',
          summary: `Long review transcript #${seq}: ${'note '.repeat(120)}`,
          createdAt: '2026-11-21T10:04:00.000Z',
        },
        reviewVerdicts: [
          {
            id: `verdict-${seq}`,
            round: 1,
            decision: 'approved',
            reviewerPaneId: 'pane-review-1',
            headSha: '1111111222222233333334444444555555566666',
            summary: `Long review transcript #${seq}: ${'note '.repeat(120)}`,
            createdAt: '2026-11-21T10:04:00.000Z',
          },
        ],
        metadata: { internalBlob: 'x'.repeat(200) },
        ...overrides,
      });

    mockTasks = [
      makeRichTask(1),
      makeRichTask(2),
      makeRichTask(3),
      makeRichTask(4, { archived: true, status: 'done' }),
    ];

    // 1. Default `tasks list --json` stays 100% backwards-compatible ({ tasks } with full fields)
    const defaultRes = await execCli(['tasks', 'list', '--json'], baseEnv);
    expect(defaultRes.code).toBe(0);
    const defaultPayload = JSON.parse(defaultRes.stdout) as Record<string, unknown>;
    expect(Object.keys(defaultPayload)).toEqual(['tasks']);
    const defaultTasks = defaultPayload.tasks as Task[];
    expect(defaultTasks).toHaveLength(3);
    expect(defaultTasks[0]?.description).toContain('Verbose markdown spec');
    expect(defaultTasks[0]?.reviewVerdicts).toHaveLength(1);
    expect(defaultTasks[0]?.lastVerifyResult?.steps).toHaveLength(1);
    expect(defaultTasks[0]?.attachments).toHaveLength(1);

    // 2. `--limit <n>` truncates filtered tasks and reports total/truncated in JSON & table footer
    const limitedJson = await execCli(['tasks', 'list', '--limit', '2', '--json'], baseEnv);
    expect(limitedJson.code).toBe(0);
    const limitedPayload = JSON.parse(limitedJson.stdout) as {
      tasks: Task[];
      total: number;
      truncated: boolean;
    };
    expect(limitedPayload.tasks.map((t) => t.seq)).toEqual([1, 2]);
    expect(limitedPayload.total).toBe(3);
    expect(limitedPayload.truncated).toBe(true);
    expect(limitedPayload.tasks[0]?.description).toContain('Verbose markdown spec');

    const nonTruncatedJson = await execCli(['tasks', 'list', '--limit=10', '--json'], baseEnv);
    expect(nonTruncatedJson.code).toBe(0);
    const nonTruncatedPayload = JSON.parse(nonTruncatedJson.stdout) as {
      tasks: Task[];
      total: number;
      truncated: boolean;
    };
    expect(nonTruncatedPayload.tasks).toHaveLength(3);
    expect(nonTruncatedPayload.total).toBe(3);
    expect(nonTruncatedPayload.truncated).toBe(false);

    const limitedTable = await execCli(['tasks', 'list', '--limit', '2'], baseEnv);
    expect(limitedTable.code).toBe(0);
    expect(limitedTable.stdout).toContain('Task 1 title');
    expect(limitedTable.stdout).toContain('Task 2 title');
    expect(limitedTable.stdout).not.toContain('Task 3 title');
    expect(limitedTable.stdout).toContain('Showing 2 of 3 task(s) (truncated by --limit).');

    const fullTable = await execCli(['tasks', 'list', '--limit', '5'], baseEnv);
    expect(fullTable.code).toBe(0);
    expect(fullTable.stdout).not.toContain('truncated by --limit');

    // 3. `--compact` omits verbose fields while preserving core summary fields
    const compactRes = await execCli(['tasks', 'list', '--compact', '--json'], baseEnv);
    expect(compactRes.code).toBe(0);
    const compactPayload = JSON.parse(compactRes.stdout) as Record<string, unknown>;
    expect(Object.keys(compactPayload)).toEqual(['tasks']);
    const compactTasks = compactPayload.tasks as Array<Record<string, unknown>>;
    expect(compactTasks).toHaveLength(3);
    expect(compactTasks[0]).toEqual({
      id: 'task-rich-1',
      workspaceId: 'ws-1',
      seq: 1,
      title: 'Task 1 title',
      status: 'ready',
      priority: 'urgent',
      source: 'cli',
      labels: ['p0', 'batch-1'],
      archived: false,
      assignedPaneId: 'pane-dev-1',
      branchName: '24h/task-1',
      conclusion: 'Completed summary #1',
      reviewRound: 1,
      maxReviewRounds: 2,
      lastReviewDecision: 'approved',
      verifiedSha: '1111111222222233333334444444555555566666',
      reviewedSha: '1111111222222233333334444444555555566666',
      mergedSha: 'aaaaaaa222222233333334444444555555566666',
      prUrl: 'https://github.com/acme/demo/pull/101',
      prNumber: 101,
      prDraft: false,
      createdAt: '2026-11-21T10:00:00.000Z',
      updatedAt: '2026-11-21T10:05:00.000Z',
    });
    expect('description' in compactTasks[0]!).toBe(false);
    expect('reviewVerdicts' in compactTasks[0]!).toBe(false);
    expect('lastReviewVerdict' in compactTasks[0]!).toBe(false);
    expect('lastVerifyResult' in compactTasks[0]!).toBe(false);
    expect('attachments' in compactTasks[0]!).toBe(false);
    expect('worktreePath' in compactTasks[0]!).toBe(false);
    expect('metadata' in compactTasks[0]!).toBe(false);
    expect(compactRes.stdout.length).toBeLessThan(defaultRes.stdout.length / 3);

    // 4. Combined `--status ready --limit 1 --compact --json` applies filter before limit & compaction
    const combinedRes = await execCli(
      ['tasks', 'list', '--status', 'ready', '--limit', '1', '--compact', '--json'],
      baseEnv,
    );
    expect(combinedRes.code).toBe(0);
    const combinedPayload = JSON.parse(combinedRes.stdout) as {
      tasks: Array<Record<string, unknown>>;
      total: number;
      truncated: boolean;
    };
    expect(combinedPayload.total).toBe(2);
    expect(combinedPayload.truncated).toBe(true);
    expect(combinedPayload.tasks).toHaveLength(1);
    expect(combinedPayload.tasks[0]?.id).toBe('task-rich-1');
    expect('description' in combinedPayload.tasks[0]!).toBe(false);

    // 5. Invalid `--limit` values fail fast with CliUsageError (exit code 2) before hitting daemon
    for (const badArgs of [
      ['tasks', 'list', '--limit', '0'],
      ['tasks', 'list', '--limit', '-3'],
      ['tasks', 'list', '--limit', 'abc'],
      ['tasks', 'list', '--limit', '1.5'],
      ['tasks', 'list', '--limit'],
    ]) {
      requests = [];
      const badRes = await execCli(badArgs, baseEnv);
      expect(badRes.code, `expected exit 2 for ${badArgs.join(' ')}`).toBe(2);
      expect(badRes.stderr).toContain('--limit');
      expect(requests).toHaveLength(0);
    }

    // 6. Help & SKILL.md stay synced with `--limit` and `--compact`
    const helpRes = await execCli(['--help'], baseEnv);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain('--limit <n>');
    expect(helpRes.stdout).toContain('--compact');
    const skillRes = await execCli(['--skill'], {});
    expect(skillRes.code).toBe(0);
    expect(skillRes.stdout).toContain('--limit <n>');
    expect(skillRes.stdout).toContain('--compact');
  });

  it('flushes >256KB --json output through a real non-TTY pipe (with slow consumer) without truncation, handles EPIPE cleanly, and exits promptly', async () => {
    const cliDistEntry = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/index.js');
    expect(existsSync(cliDistEntry)).toBe(true);

    // Construct >350KB of realistic task JSON (exceeds 256KB and >5x the 64KB Linux pipe buffer)
    const bigDescription = 'Long task specification line with markdown context. '.repeat(140);
    const bigVerdictSummary = 'Detailed multi-reviewer audit summary payload. '.repeat(60);
    mockTasks = Array.from({ length: 40 }, (_, idx) => {
      const seq = idx + 1;
      return makeTask({
        id: `task-big-${seq}`,
        seq,
        title: `Large payload task #${seq}`,
        description: `[#${seq}] ${bigDescription}`,
        conclusion: `Conclusion for #${seq}`,
        reviewVerdicts: [
          {
            id: `v-${seq}`,
            round: 1,
            decision: 'approved',
            reviewerPaneId: 'pane-review-1',
            headSha: 'abc1234def5678901234567890abcdef12345678',
            summary: `[verdict-${seq}] ${bigVerdictSummary}`,
            createdAt: '2026-11-21T10:04:00.000Z',
          },
        ],
      });
    });

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    };

    // 1. Slow non-TTY pipe consumer receives every byte (>256KB), parses valid JSON, exits 0 promptly (<3.5s)
    const slowStartMs = Date.now();
    const slowResult = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    }>((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [cliDistEntry, 'tasks', 'list', '--json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      const timers: ReturnType<typeof setTimeout>[] = [];

      // Deliberately backpressure the pipe before and between chunks
      child.stdout.pause();
      timers.push(
        setTimeout(() => {
          if (!child.stdout.destroyed) child.stdout.resume();
        }, 30),
      );
      child.stdout.on('data', (chunk: Buffer) => {
        outChunks.push(chunk);
        child.stdout.pause();
        timers.push(
          setTimeout(() => {
            if (!child.stdout.destroyed) child.stdout.resume();
          }, 6),
        );
      });
      child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
      child.once('error', (err) => {
        for (const t of timers) clearTimeout(t);
        rejectRun(err);
      });
      child.once('close', (code, signal) => {
        for (const t of timers) clearTimeout(t);
        resolveRun({
          code,
          signal,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      });
    });
    const slowElapsedMs = Date.now() - slowStartMs;

    expect(slowResult.code).toBe(0);
    expect(slowResult.signal).toBeNull();
    expect(slowResult.stderr).toBe('');
    expect(Buffer.byteLength(slowResult.stdout, 'utf8')).toBeGreaterThan(256 * 1024);
    const parsedBig = JSON.parse(slowResult.stdout) as { tasks: Task[] };
    expect(parsedBig.tasks).toHaveLength(40);
    expect(parsedBig.tasks[39]?.id).toBe('task-big-40');
    expect(parsedBig.tasks[39]?.description).toContain('[#40]');
    expect(parsedBig.tasks[39]?.reviewVerdicts?.[0]?.summary).toContain('[verdict-40]');
    // Ensure Undici fetch keep-alive does NOT stall exit for 4 seconds
    expect(slowElapsedMs).toBeLessThan(3_500);

    // 2. Downstream closes pipe early (EPIPE, like `24h tasks list --json | head -n 1`): no crash or uncaught exception
    const epipeResult = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stderr: string;
    }>((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [cliDistEntry, 'tasks', 'list', '--json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
      });
      const errChunks: Buffer[] = [];
      child.stdout.once('data', () => {
        child.stdout.destroy();
      });
      child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
      child.once('error', rejectRun);
      child.once('close', (code, signal) => {
        resolveRun({
          code,
          signal,
          stderr: Buffer.concat(errChunks).toString('utf8'),
        });
      });
    });

    expect(epipeResult.signal).toBeNull();
    expect(epipeResult.code).toBe(0);
    expect(epipeResult.stderr).toBe('');

    // 3. Real subprocess preserves usage error exit code 2 and flushes stderr
    const badLimitProc = spawnSync(
      process.execPath,
      [cliDistEntry, 'tasks', 'list', '--limit', '0'],
      { env: childEnv, encoding: 'utf8' },
    );
    expect(badLimitProc.status).toBe(2);
    expect(badLimitProc.stderr).toContain('--limit');
  });
});

describe('24h digest command', () => {
  it('supports default 12h text output, --since/--json, --send, --help, and exit code 2 on invalid --since', async () => {
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    const mockDigest = (sinceHours: number) => ({
      workspaceId: 'ws-digest',
      workspaceName: 'Alpha',
      sinceHours,
      windowStart: '2026-12-06T20:00:00.000Z',
      windowEnd: '2026-12-07T08:00:00.000Z',
      generatedAt: '2026-12-07T08:00:00.000Z',
      mergedTasks: [],
      mergedCount: 2,
      externalMergedCount: 1,
      readyTasks: [],
      readyCount: 1,
      reviews: {
        changesRequestedCount: 1,
        reworkRounds: 1,
        approvedCount: 2,
        escalatedCount: 0,
        affectedTaskCount: 1,
        reviewFeedbackHandoffCount: 1,
      },
      patrols: {
        totalRuns: 10,
        quietRuns: 9,
        dedupedRuns: 4,
        skippedRuns: 0,
        zeroTokenSkippedRuns: 9,
        triggeredRuns: 1,
        errorRuns: 0,
        wakeCount: 1,
        quietRatePct: 90,
      },
      unacknowledgedAlerts: [],
      unacknowledgedAlertCount: 0,
      enabledWebhookCount: 1,
      markdown: `# 24hours Morning Digest — Alpha (last ${sinceHours}h)\n- **Merged locally:** 1 · **External PRs merged:** 1`,
    });

    const fetchImpl: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ method, url, body });

      if (url.endsWith('/api/workspaces')) {
        return new Response(
          JSON.stringify({
            workspaces: [{ id: 'ws-digest', name: 'Alpha', repoPath: '/tmp/alpha', panes: [] }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/api/workspaces/ws-digest/digest/send')) {
        const parsed = body ? (JSON.parse(body) as { sinceHours?: number }) : {};
        const digest = mockDigest(parsed.sinceHours ?? 12);
        return new Response(
          JSON.stringify({
            ok: true,
            attempted: 1,
            succeeded: 1,
            failed: 0,
            deliveries: [
              {
                webhookId: 'wh-1',
                webhookName: 'Slack',
                template: 'slack',
                ok: true,
                statusCode: 200,
                latencyMs: 18,
              },
            ],
            digest,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/api/workspaces/ws-digest/digest')) {
        const parsedUrl = new URL(url);
        const sinceHours = Number(parsedUrl.searchParams.get('sinceHours') ?? '12');
        return new Response(JSON.stringify({ digest: mockDigest(sinceHours) }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: url } }), {
        status: 404,
      });
    };

    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, {
        env: { TWENTYFOUR_API_URL: 'http://127.0.0.1:24042', TWENTYFOUR_WORKSPACE_ID: 'ws-digest' },
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
        fetchImpl,
      });
      return { code, stdout: out.join('\n'), stderr: err.join('\n') };
    };

    // 1. Help mentions 24h digest
    const helpRes = await run(['--help']);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain('24h digest [--since <hours>]');

    // 2. Default 12h markdown output
    const defaultRes = await run(['digest']);
    expect(defaultRes.code).toBe(0);
    expect(defaultRes.stdout).toContain('# 24hours Morning Digest — Alpha (last 12h)');

    // 3. Explicit --since 24 --json
    const jsonRes = await run(['digest', '--since', '24', '--json']);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { digest: { sinceHours: number; mergedCount: number; externalMergedCount: number } };
    expect(parsed.digest.sinceHours).toBe(24);
    expect(parsed.digest.mergedCount).toBe(2);
    expect(parsed.digest.externalMergedCount).toBe(1);

    // 4. --send pushes to webhook endpoint
    const sendRes = await run(['digest', '--since', '6', '--send']);
    expect(sendRes.code).toBe(0);
    expect(sendRes.stdout).toContain('Digest sent to 1/1 webhook target(s)');
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/digest/send'))).toBe(true);

    // 5. Invalid --since values return exit code 2 (CliUsageError) without hitting daemon
    const callsBeforeInvalid = calls.length;
    for (const bad of ['0', '-5', 'abc', '9999']) {
      const res = await run(['digest', '--since', bad]);
      expect(res.code, `Expected exit 2 for --since ${bad}`).toBe(2);
      expect(res.stderr).toContain('--since');
    }
    expect(calls.length).toBe(callsBeforeInvalid);
  });
});

it('prints user feedback, original text, resolution, and evidence in tasks show output', () => {
  const task = {
    id: 'task-feedback',
    seq: 1,
    workspaceId: 'ws-1',
    title: 'Feedback task',
    description: '',
    status: 'review',
    priority: 'medium',
    source: 'manual',
    labels: [],
    reviewRound: 0,
    maxReviewRounds: 2,
    createdAt: '2026-11-21T10:00:00.000Z',
    updatedAt: '2026-11-21T10:05:00.000Z',
    metadata: {
      userFeedback: [
        {
          id: 'fb-1',
          text: '用户原话：必须保留。',
          kind: 'requirement',
          status: 'resolved',
          createdAt: '2026-11-21T10:01:00.000Z',
          source: 'human',
          resolution: {
            conclusion: '已修复',
            evidence: 'pnpm test 日志',
            headSha: 'a'.repeat(40),
            resolvedAt: '2026-11-21T10:02:00.000Z',
            resolvedBy: { type: 'advisor', paneId: 'p-adv', paneName: 'Advisor' },
          },
        },
        {
          id: 'fb-2',
          text: '普通建议',
          kind: 'suggestion',
          status: 'open',
          createdAt: '2026-11-21T10:03:00.000Z',
          source: 'human',
        },
      ],
    },
  } as Task;
  const output = formatTaskDetail(task);
  expect(output).toContain('User Feedback (2):');
  expect(output).toContain('[requirement/resolved] fb-1');
  expect(output).toContain('用户原话：必须保留。');
  expect(output).toContain('evidence: pnpm test 日志');
  expect(output).toContain('[suggestion/open] fb-2');
});

it('forwards patrol actor source headers from DaemonClient config', async () => {
  const requests: Array<{ headers: Record<string, string> }> = [];
  const client = new DaemonClient({
    baseUrl: 'http://daemon.invalid',
    actorSource: 'patrol',
    patrolId: 'patrol-42',
    fetchImpl: (async (_url, init) => {
      requests.push({ headers: (init?.headers ?? {}) as Record<string, string> });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });
  await client.request('GET', '/health');
  expect(requests).toHaveLength(1);
  expect(requests[0]!.headers['X-24h-Source']).toBe('patrol');
  expect(requests[0]!.headers['X-Patrol-Id']).toBe('patrol-42');
});

it('reports unpassed empty verification as not configured instead of passed', () => {
  const task = { id: 'task-empty', status: 'review' } as Task;
  const result = {
    id: 'ver-empty',
    taskId: 'task-empty',
    headSha: 'abc1234',
    policyHash: 'policy',
    passed: false,
    steps: [],
    startedAt: '2026-11-21T10:08:00.000Z',
    finishedAt: '2026-11-21T10:08:01.000Z',
  } as import('@24hours/shared').VerifyRunResult;
  const output = formatVerifyResult(result, task);
  expect(output).toContain('NOT CONFIGURED');
  expect(output).toContain('No verify commands configured');
  expect(output).not.toContain('passed cleanly');
});

it('distinguishes human intervention and Advisor delivery outcomes', () => {
  const verdict = { decision: 'escalated' as const, round: 2, summary: 'Blocked', reviewerPaneId: 'review', createdAt: '' };
  const task = { id: 'task', status: 'review', maxReviewRounds: 2 } as Task;
  expect(formatReviewResult(verdict, { ...task, metadata: { needsHumanReview: true } }, true)).toContain('HUMAN REVIEW REQUIRED');
  for (const [deliveryStatus, result] of [['failed', 'NOTIFICATION FAILED'], ['queued', 'NOTIFICATION PENDING'], ['delivered', 'NOTIFIED']] as const) {
    expect(formatReviewResult(verdict, task, true, { deliveryStatus } as import('@24hours/shared').HandoffEvent)).toContain('ADVISOR ' + result);
  }
});

it('reports daemon attention, live pane queues and single receipts using only read operations', async () => {
  const calls: string[] = [];
  const receipt = {
    id: 'hof_123', workspaceId: 'ws-1', taskId: 'task-1', toPaneId: 'pane-dev-1', toRole: 'dev',
    kind: 'assign', createdAt: '2026-12-27T00:00:00Z', deliveryStatus: 'delivered', writePending: true,
    deliveryVersion: 2, deliveryCheckedAt: undefined as string | undefined, message: 'private message', attachments: [{ path: '/private' }], deliveryError: null as string | null,
  };
  const run = async (...argv: string[]) => {
    const output: string[] = [];
    const code = await runCli(argv, {
      env: { TWENTYFOUR_API_URL: 'http://daemon.invalid', TWENTYFOUR_WORKSPACE_ID: 'ws-1' },
      stdout: line => output.push(line), stderr: line => output.push(line),
      fetchImpl: async (input, init) => {
        const path = new URL(String(input)).pathname;
        calls.push((init?.method ?? 'GET') + ' ' + path);
        if (path === '/api/workspaces/attention') return Response.json({ workspaces: [
          { id: 'ws-1', name: 'First', items: [{ kind: 'merge_ready', seq: 7, taskId: 'task-1', title: 'Release', updatedAt: receipt.createdAt }] },
          { id: 'ws-2', name: 'Second', items: [{ kind: 'blocked', paneId: 'p2', name: 'Review' },
            { kind: 'order', taskId: 'task-2', seq: 8, title: 'Fix output', externalId: 'release.fix',
              status: 'blocked', blockers: ['ORDER_BASE_CHANGED'], next: 'resolve_blocker', updatedAt: receipt.createdAt },
            { kind: 'plan', title: 'Release notes', externalId: 'release.plan', status: 'ready',
              blockers: [], nextStepId: 'release.docs' },
          ] },
        ] });
        if (path === '/api/workspaces/ws-1/panes') return Response.json({ panes: [makePane()] });
        if (path === '/api/workspaces/ws-1/panes/pane-dev-1/queue') return Response.json({
          workspaceId: 'ws-1', paneId: 'pane-dev-1', items: [
            { id: 'hof_456', kind: 'assign', deliveryStatus: 'waiting_idle', canWithdraw: true, preview: 'First\nline' },
          ],
        });
        if (path === '/api/workspaces/ws-1/handoffs/hof_123') return Response.json({ handoff: receipt });
        throw new Error('Unexpected endpoint ' + path);
      },
    });
    return { code, text: output.join('\n') };
  };
  const help = await run('--help');
  for (const command of ['workspaces attention', 'panes queue', 'receipt']) expect(help.text).toContain('24h ' + command);
  expect((await run('workspaces', 'attention')).text.split('\n')).toMatchObject([
    expect.stringContaining('Second (ws-2) | blocked'),
    'Second (ws-2) | order blocked ORDER_BASE_CHANGED | #8 Fix output (release.fix, task-2)',
    'Second (ws-2) | plan ready next=release.docs | Release notes (release.plan)',
    expect.stringContaining('First (ws-1) | merge_ready | #7 Release'),
  ]);
  const attention = JSON.parse((await run('workspaces', 'attention', '--json')).text);
  expect(attention.workspaces[1].items.slice(1)).toMatchObject([
    { kind: 'order', externalId: 'release.fix', blockers: ['ORDER_BASE_CHANGED'] },
    { kind: 'plan', externalId: 'release.plan', nextStepId: 'release.docs' },
  ]);
  expect((await run('panes', 'queue', 'dev')).text).toBe('hof_456 | assign | waiting_idle | First line');
  expect((await run('receipt', receipt.id)).text).toContain('delivery=writing');
  const pending = await run('receipt', receipt.id, '--json');
  expect(JSON.parse(pending.text)).toMatchObject({ state: 'writing', writePending: true, deliveryVersion: 2 });
  expect(pending.text).not.toMatch(/private|message|attachments/);
  receipt.writePending = false;
  receipt.deliveryStatus = 'cancelled';
  receipt.deliveryError = HANDOFF_WITHDRAWN_REASON;
  expect(JSON.parse((await run('receipt', receipt.id, '--json')).text)).toMatchObject({ state: 'withdrawn' });
  receipt.deliveryStatus = 'unconfirmed';
  receipt.deliveryCheckedAt = '2026-12-27T00:01:00Z';
  receipt.deliveryError = 'Interrupted';
  expect(JSON.parse((await run('receipt', receipt.id, '--json')).text)).toMatchObject({
    state: 'unconfirmed', deliveryCheckedAt: receipt.deliveryCheckedAt, deliveryError: 'Interrupted',
  });
  expect((await run('receipt', receipt.id)).text).toContain('delivery=unconfirmed | checkedAt=' + receipt.deliveryCheckedAt);
  expect((await run('receipt')).code).toBe(2);
  expect((await run('panes', 'queue')).code).toBe(2);
  expect(calls.every(call => call.startsWith('GET '))).toBe(true);
});

it('compares a queued input by a read-only request and has no command to authorize it', async () => {
  const calls: string[] = [];
  const out: string[] = [];
  const preview = {
    workspaceId: 'ws', taskId: 'task-one', externalId: 'studio.docs', attemptId: 'original', targetBranch: 'main',
    fromSha: 'a'.repeat(40), toSha: 'b'.repeat(40), changedFiles: 1, paths: ['公告.md'], result: 'compatible',
  };
  const run = (...args: string[]) => runCli(['orders', ...args], {
    env: { TWENTYFOUR_API_URL: 'http://daemon.invalid', TWENTYFOUR_WORKSPACE_ID: 'ws' },
    stdout: s => out.push(s), stderr: s => out.push(s),
    fetchImpl: async (url, init) => {
      calls.push(init?.method + ' ' + new URL(String(url)).pathname);
      return Response.json(preview);
    },
  });
  expect(await run('compare', 'studio.docs')).toBe(0);
  expect(out[0]).toContain('公告.md');
  expect(await run('compare', 'studio.docs', '--json')).toBe(0);
  expect(JSON.parse(out[1]!)).toEqual(preview);
  expect(await run('confirm-base', 'studio.docs')).toBe(2);
  expect(await run('compare', 'studio.docs', '--force')).toBe(2);
  expect(calls).toEqual(Array(2).fill('GET /api/workspaces/ws/orders/studio.docs/input'));
  preview.workspaceId = 'unrelated';
  expect(await run('compare', 'studio.docs', '--json')).not.toBe(0);
});

it('imports bounded orders, reports the separate milestones and never guesses an attempt or a reviewer', async () => {
  const dir = mkdtempSync(join(tmpdir(), '24h-cli-order-'));
  const calls: { path: string; method?: string; body?: unknown }[] = [];
  const headSha = 'a'.repeat(40);
  const externalId = 'studio.7';
  const attemptId = 'attempt_123';
  const input = {
    schema: '24hours.order.v1', executor: '24hours', externalId, goal: 'Fix layout', baseSha: headSha,
    allowedPaths: ['index.css'], developerPaneId: 'dev', reviewerPaneIds: ['rev'],
    acceptance: [{ id: 'a1', checkId: 'check', description: 'Fits at 360px' }],
  };
  const receipt = {
    ...input, schema: '24hours.receipt.v1', attemptId, owner: { name: 'Dev', paneId: 'dev' }, workspaceId: 'ws',
    taskNumber: 12, attempt: 1, maxAttempts: 2, accepted: false, merged: false, delivery: { status: 'delivered' },
    plan: { externalId: 'release', goal: 'Release', dependsOn: ['studio.start'] },
    synthesis: { member: { name: 'Lead', paneId: 'advisor' }, delivery: { status: 'not_sent' } },
    humanActions: ['authorize_once', 'archive'],
    waitingFor: { name: 'Dev', paneId: 'dev', role: 'dev', reason: 'interrupted' },
    measurements: [{ metric: { key: 'errors', unit: 'titles', comparison: 'at_most', target: 0 }, baseline: 4, candidate: 0, outcome: 'passed' }],
    status: 'dispatched', acceptance: [{ ...input.acceptance[0], outcome: 'unknown' }], reviewers: [], requirements: [],
    artifacts: [], risks: [], blockers: ['ORDER_NOT_RECEIVED'], next: 'await_acknowledgement', targetBranch: 'main',
  };
  const run = async (...args: string[]) => {
    const out: string[] = [];
    const code = await runCli(['orders', ...args], {
      env: { TWENTYFOUR_API_URL: 'http://daemon.invalid', TWENTYFOUR_WORKSPACE_ID: 'ws' }, cwd: dir,
      stdout: s => out.push(s), stderr: s => out.push(s),
      fetchImpl: async (url, init) => {
        calls.push({ path: new URL(String(url)).pathname, method: init?.method,
          body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return Response.json(receipt);
      },
    });
    return { code, output: out.join('\n') };
  };
  try {
    const metric = { key: 'errors', comparison: 'at_most', target: 0, unit: 'items', testFiles: ['checks.cjs'] };
    const lossy = JSON.stringify({ ...input, acceptance: [{ ...input.acceptance[0], metric }] }).replace('"target":0', '"target":1e-400');
    writeFileSync(join(dir, 'order.json'), lossy);
    expect((await run('import', '--file', 'order.json')).code).toBe(2);
    expect(calls).toHaveLength(0);
    writeFileSync(join(dir, 'order.json'), JSON.stringify(input));
    const help = (await run('--help')).output;
    for (const name of ['import', 'show', 'ack', 'start', 'submit', 'review', 'retry']) expect(help).toContain('24h orders ' + name);
    expect(JSON.parse((await run('import', '--file', 'order.json', '--json')).output)).toEqual(receipt);
    expect(calls[0]).toEqual({ path: '/api/workspaces/ws/orders', method: 'POST', body: input });
    const text = (await run('show', externalId)).output;
    expect(text).toContain('Delivery: delivered  Received: unconfirmed');
    expect(text).toContain('Human decision required in Delivery: authorize_once, archive');
    expect(text).toContain('Check terminal: Dev (dev) · interrupted');
    expect(text).toContain('Advisor synthesis: Lead not_sent');
    expect(text).toContain('Plan: release  Release  after studio.start');
    expect(text).toContain('Metric: errors 4 → 0 titles (≤ 0, passed)');
    expect(text).toContain('Acceptance: unconfirmed  Local merge: unconfirmed');
    expect(calls[1]).toMatchObject({ method: 'GET', path: '/api/workspaces/ws/orders/studio.7' });
    for (const action of ['start', 'ack']) {
      expect((await run(action, externalId, '--attempt', attemptId)).code).toBe(0);
      expect(calls.at(-1)).toEqual({ method: 'POST', path: '/api/workspaces/ws/orders/studio.7/' + action, body: { attemptId } });
    }
    const args = ['--attempt', attemptId, '--sha', headSha, '--message', 'Checked'];
    await run('submit', externalId, ...args, '--risk', 'macOS', '--risk', 'Windows');
    expect(calls.at(-1)?.body).toEqual({ attemptId, headSha, summary: 'Checked', risks: ['macOS', 'Windows'] });
    await run('review', externalId, 'changes_requested', ...args);
    expect(calls.at(-1)?.body).toEqual({ attemptId, headSha, summary: 'Checked', decision: 'changes_requested' });
    await run('retry', externalId, '--attempt', attemptId, '--assign', 'dev2', '--message', 'Fix overflow');
    expect(calls.at(-1)?.body).toEqual({ attemptId, developerPaneId: 'dev2', reason: 'Fix overflow' });
    await run('retry', externalId, '--attempt', attemptId, '--sha', headSha, '--message', 'Review the new head');
    expect(calls.at(-1)?.body).toMatchObject({ expectedHeadSha: headSha });
    expect(help).toContain('24h orders retry-review');
    await run('retry-review', externalId, 'hof_previous', '--attempt', attemptId);
    expect(calls.at(-1)).toMatchObject({ path: '/api/workspaces/ws/orders/studio.7/retry-review',
      body: { attemptId, handoffId: 'hof_previous' } });
    const count = calls.length;
    for (const invalid of [['retry-review', externalId, '--attempt', attemptId], ['show', '../escape'], ['ack', externalId], ['submit', externalId, ...args, '--sha', 'abc'],
      ['review', externalId, 'approve', ...args], ['review', externalId, 'approved', ...args, '--reviewer', 'other']]) {
      expect((await run(...invalid)).code).toBe(2);
    }
    expect(calls).toHaveLength(count);
    expect((await run('show', 'other')).code).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('checks a plan without importing, pins its next step and rejects missing or stale IDs', async () => {
  const cwd = mkdtempSync(join(tmpdir(), '24h-cli-plan-'));
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const baseSha = 'c'.repeat(40);
  const externalId = 'studio.release';
  const input = {
    schema: '24hours.plan.v1', externalId, executor: '24hours', baseSha, goal: 'Ship a fix', autoAdvanceOnMerge: false,
    steps: [{ externalId: 'studio.fix', dependsOn: [], goal: 'Fix a regression', allowedPaths: ['app.js'],
      developerPaneId: 'dev', reviewerPaneIds: ['review'], acceptance: [{ id: 'a', description: 'Test passes', checkId: 'fix' }] }],
  };
  const run = async (...args: string[]) => {
    const output: string[] = [];
    const code = await runCli(['plans', ...args], {
      env: { TWENTYFOUR_API_URL: 'http://daemon.invalid', TWENTYFOUR_WORKSPACE_ID: 'workspace' }, cwd,
      stdout: s => output.push(s), stderr: s => output.push(s),
      fetchImpl: async (url, init) => {
        const path = new URL(String(url)).pathname;
        calls.push({ method: init?.method ?? '', url: path, body: init?.body && JSON.parse(String(init.body)) });
        const plan = { ...input, expectedBaseSha: baseSha, workspaceId: 'workspace',
          schema: '24hours.plan-receipt.v1', controlVersion: 2, blockers: [], status: path.endsWith('/check') ? 'preview' : 'ready',
          targetBranch: 'main', nextStepId: input.steps[0]!.externalId, steps: [{ ...input.steps[0], status: 'eligible' }] };
        if (path.endsWith('/next')) {
          const { dependsOn: _, ...step } = input.steps[0]!;
          return Response.json({ planId: externalId, workspaceId: 'workspace', targetBranch: 'main', controlVersion: 2,
            stage: 'preview', waiting: false, stamp: 'a'.repeat(64),
            document: { schema: '24hours.order.v1', executor: '24hours', ...step, baseSha },
            participants: [{ id: 'dev', role: 'dev', name: 'Lin' }, { id: 'review', role: 'review', name: 'Mira' }],
            checks: [{ id: 'fix', name: 'Required', optional: false }] });
        }
        if (path.endsWith('/held/evidence')) {
          const candidateSha = 'a'.repeat(40);
          const step = { ...input.steps[0]!, taskId: 'task', status: 'blocked', baseSha, candidateSha, ownerPaneId: 'dev' };
          const blockers = ['ORDER_HEAD_CHANGED'];
          const observedAt = '2026-01-01T00:00:00.000Z';
          return Response.json({ schema: '24hours.plan-evidence.v1', observedAt,
            plan: { ...plan, externalId: 'held', status: 'blocked', nextStepId: undefined,
              activeStepId: step.externalId, steps: [step], blockers }, target: { sha: baseSha, checkedOutBranch: 'main', dirty: false },
            orders: [{ ...step, schema: '24hours.receipt.v1', observedAt, executor: '24hours', workspaceId: 'workspace',
              plan: { externalId: 'held', goal: plan.goal, dependsOn: [] }, targetBranch: 'main', blockers,
              currentHeadSha: 'b'.repeat(40), owner: { name: 'Lin', paneId: 'dev' }, attempt: 1, attemptId: 'attempt',
              status: 'blocked', next: 'inspect_candidate', actions: [], accepted: false, merged: false,
              reviewers: [{ member: { paneId: 'review' }, delivery: { status: 'delivered' }, decision: 'approved', headSha: candidateSha }],
              requirements: [{ kind: 'requirement', text: 'Private request', covered: false }], artifacts: [], risks: [], history: [],
            }],
          });
        }
        if (path.endsWith('/evidence')) return Response.json({ schema: '24hours.plan-evidence.v1', plan,
          observedAt: '2026-01-01T00:00:00.000Z', orders: [], target: { sha: baseSha, checkedOutBranch: 'main', dirty: false } });
        return Response.json(plan);
      },
    });
    return { code, text: output.join('\n') };
  };
  try {
    const metric = { key: 'score', comparison: 'at_least', target: 1, unit: 'items', testFiles: ['check.cjs'] };
    const step = input.steps[0]!;
    const lossy = JSON.stringify({ ...input, steps: [{ ...step, acceptance: [{ ...step.acceptance[0], metric }] }] })
      .replace('"target":1', '"target":0.99999999999999999');
    writeFileSync(join(cwd, 'plan.json'), lossy);
    expect((await run('check', '--file', 'plan.json')).code).toBe(2);
    expect(calls).toHaveLength(0);
    writeFileSync(join(cwd, 'plan.json'), JSON.stringify(input));
    const path = '/api/workspaces/workspace/plans';
    expect(JSON.parse((await run('check', '--file', 'plan.json', '--json')).text).status).toBe('preview');
    expect(calls.at(-1)).toEqual({ method: 'POST', url: path + '/check', body: input });
    expect((await run('import', '--file', 'plan.json')).text).toContain('Next: studio.fix');
    expect(calls.at(-1)?.url).toBe(path);
    expect((await run('show', externalId)).text).toContain('manual advancement');
    expect(calls.at(-1)?.method).toBe('GET');
    for (const action of ['pause', 'resume']) {
      expect((await run(action, externalId)).code).toBe(0);
      expect(calls.at(-1)).toEqual({ method: 'POST', url: path + '/' + externalId + '/' + action, body: {} });
    }
    await run('advance', externalId, 'studio.fix', '--sha', baseSha);
    expect(calls.at(-1)?.body).toEqual({ stepId: 'studio.fix', baseSha });
    expect((await run('advance', externalId, 'studio.fix')).code).toBe(2);
    expect((await run('advance', externalId, 'studio.fix', '--sha', 'main')).code).toBe(2);
    expect((await run('check', '--file', 'plan.json', '--force')).code).toBe(2);
    expect(calls).toHaveLength(6);
    expect((await run('show', externalId)).text).toContain('Plan controls: 2');
    expect((await run('advance', externalId, 'studio.fix', '--sha', baseSha, '--plan-version', '0')).code).toBe(0);
    expect(calls.at(-1)?.body).toEqual({ stepId: 'studio.fix', baseSha, expectedControlVersion: 0 });
    for (const action of ['pause', 'resume']) {
      expect((await run(action, externalId, '--plan-version=2')).code).toBe(0);
      expect(calls.at(-1)?.body).toEqual({ expectedControlVersion: 2 });
    }
    for (const invalid of ['1.2', '-1', '1x', '001', '9007199254740992']) {
      expect((await run('resume', externalId, '--plan-version=' + invalid)).code).toBe(2);
    }
    expect((await run('show', externalId, '--plan-version=0')).code).toBe(2);
    expect(calls).toHaveLength(10);
    const preview = JSON.parse((await run('next', externalId, '--json')).text);
    expect(preview).toMatchObject({ controlVersion: 2, document: { externalId: 'studio.fix', baseSha } });
    expect((await run('next', externalId)).text).toContain('Review: Mira (review)');
    expect((await run('evidence', externalId)).text).toContain('0/1 verified local merges');
    expect(JSON.parse((await run('evidence', externalId, '--json')).text)).toMatchObject({ plan: { externalId }, orders: [] });
    expect(calls.slice(10).every(c => c.method === 'GET' && !c.body)).toBe(true);
    expect((await run('next', 'other')).code).toBe(1);
    expect((await run('evidence', 'other')).code).toBe(1);
    const held = (await run('evidence', 'held')).text;
    expect(held).toContain('Current approvals: 0/1 · requirements covered: 0/1');
    expect(held).toContain('Working commit changed: ' + 'b'.repeat(40));
    expect(held).not.toContain('Private request');
    const advance = ['advance', externalId, 'studio.fix', '--sha', baseSha];
    expect((await run(...advance, '--preview-stamp', preview.stamp)).code).toBe(2);
    expect((await run(...advance, '--plan-version', '2', '--preview-stamp', 'short')).code).toBe(2);
    expect((await run(...advance, '--plan-version', '2', '--preview-stamp', preview.stamp)).code).toBe(0);
    expect(calls.at(-1)?.body).toEqual({ baseSha, stepId: 'studio.fix', expectedControlVersion: 2, previewStamp: preview.stamp });
    expect((await run('show', 'another-plan')).code).toBe(1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('reads staffing advice with repeated skills and edits only the specified profile revision', async () => {
  const cwd = mkdtempSync(join(tmpdir(), '24h-profile-'));
  const changes: string[] = [];
  const run = async (...args: string[]) => {
    const lines: string[] = [];
    const code = await runCli(['resources', ...args], {
      cwd, env: { TWENTYFOUR_API_URL: 'http://daemon.invalid', TWENTYFOUR_WORKSPACE_ID: 'w' },
      stdout: s => lines.push(s), stderr: s => lines.push(s),
      fetchImpl: async (url, init) => {
        const req = new URL(String(url));
        changes.push(init?.method + ' ' + req.pathname + req.search);
        if (init?.method === 'PATCH') {
          expect(JSON.parse(String(init.body))).toEqual({ adapterId: 'pi', expectedRevision: 2, skills: ['ui'] });
          return Response.json({ workspaceId: 'w', paneId: 'p', profile: { revision: 3 } });
        }
        return Response.json({ workspaceId: 'w', observedAt: 'now', recommended: { dev: 'p' },
          members: [{ paneId: 'p', name: 'Kai', role: 'dev', adapterId: 'pi', status: 'idle',
            assigned: 0, queued: 0, capacity: 'unknown', completed: 4, rework: 1, blockers: [],
            profile: { revision: 2, skills: ['ui'] } }] });
      },
    });
    return { code, text: lines.join('\n') };
  };
  try {
    writeFileSync(join(cwd, 'profile.json'), JSON.stringify({ expectedRevision: 2, adapterId: 'pi', skills: ['UI'] }));
    const advice = await run('--skill-tag', 'ui', '--skill-tag', 'debug', '--channel', 'personal');
    expect(advice.text).toContain('* Kai (p)');
    expect(advice.text).toContain('returns 1/4');
    expect((await run('profile', 'p', '--file', 'profile.json')).text).toContain('profile revision 3');
    expect((await run('profile', 'p')).code).toBe(2);
    expect((await run('--force')).code).toBe(2);
    expect(changes).toEqual(['GET /api/workspaces/w/resources?skill=ui&skill=debug&channel=personal',
      'PATCH /api/workspaces/w/resources/p']);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('reads project memory separately from archived records without promoting decisions', async () => {
  const paths: string[] = [];
  const output: string[] = [];
  const run = (...args: string[]) => runCli(['memory', ...args], {
    env: { TWENTYFOUR_API_URL: 'http://daemon.invalid', TWENTYFOUR_WORKSPACE_ID: 'ws' },
    stdout: line => output.push(line), stderr: line => output.push(line),
    fetchImpl: async (url, opts) => {
      paths.push(opts?.method + ' ' + new URL(String(url)).pathname + new URL(String(url)).search);
      return Response.json({ workspaceId: 'ws', targetBranch: 'main', headSha: 'a'.repeat(40), notes: [{
        id: 'one', text: 'Keep version numbers', revision: 2, confirmations: [], baseSha: 'b'.repeat(40),
        kind: 'decision', state: 'revisit', files: ['types.ts'], changedFiles: ['types.ts'], revisitWhen: 'When the parser changes',
      }] });
    },
  });
  expect(await run()).toBe(0);
  expect(output[0]).toContain('[revisit] decision one');
  expect(output[0]).toContain('Changed: types.ts');
  expect(await run('archived', '--json')).toBe(0);
  expect(JSON.parse(output[1]!).notes[0].revision).toBe(2);
  expect(await run('approve')).toBe(2);
  expect(paths).toEqual(['GET /api/workspaces/ws/memory', 'GET /api/workspaces/ws/memory?archived=true']);
});

it('reads seven-day evidence without treating a partial window as unattended operation', async () => {
  const paths: string[] = [], output: string[] = [];
  const run = (...args: string[]) => runCli(['delivery', ...args], {
    env: { TWENTYFOUR_API_URL: 'http://daemon.invalid', TWENTYFOUR_WORKSPACE_ID: 'studio' },
    stdout: line => output.push(line), stderr: line => output.push(line),
    fetchImpl: async (url, init) => {
      const target = new URL(String(url));
      paths.push(init?.method + ' ' + target.pathname + target.search);
      return Response.json({
        schema: '24hours.delivery-audit.v1', workspaceId: 'studio', sinceHours: Number(target.searchParams.get('hours')),
        counts: { intake: 1, received: 1, submission: 1, repair: 0, review_replacement: 0, no_progress: 0, assignment_write: 1, merged: 1 },
        entries: [], partialWindow: true, repeatedWrites: 0, uncertainWrites: 0, matched: 1, mismatched: 0, unknownProof: 0, humanMerges: 1, advisorMerges: 0,
      });
    },
  });
  expect(await run('--since', '168')).toBe(0);
  expect(output[0]).toContain('partial window');
  expect(output[0]).toContain('Owner decisions: 0 extra attempts');
  expect(output[0]).toContain('1 matched');
  expect(output[0]).toContain('do not establish continuous uptime');
  expect(await run('--json')).toBe(0);
  expect(JSON.parse(output[1]!).humanMerges).toBe(1);
  expect(await run('--since', '10')).toBe(2);
  expect(await run('--send')).toBe(2);
  expect(await run('--cursor', 'invalid')).toBe(2);
  expect(await run('--issues', '--cursor', 'v1.24.all.1700000000000.90.10')).toBe(2);
  expect(paths).toEqual(['GET /api/workspaces/studio/delivery/audit?hours=168', 'GET /api/workspaces/studio/delivery/audit?hours=24']);
});

it('uses scoped read-only audit pages and rejects a daemon ignoring the issues filter', async () => {
  const paths: string[] = [], output: string[] = [];
  const cursor = 'v1.168.issues.1700000000000.110.30';
  let legacy = false;
  const run = (...args: string[]) => runCli(['delivery', '--since', '168', '--issues', ...args], {
    env: { TWENTYFOUR_API_URL: 'http://daemon.invalid', TWENTYFOUR_WORKSPACE_ID: 'studio' },
    stdout: line => output.push(line), stderr: line => output.push(line),
    fetchImpl: async (url, init) => {
      const target = new URL(String(url));
      paths.push(init?.method + ' ' + target.pathname + target.search);
      return Response.json({
        schema: '24hours.delivery-audit.v1', workspaceId: 'studio', sinceHours: 168,
        issuesOnly: !legacy, counts: {}, issueCount: 81,
        ...(target.searchParams.has('cursor') ? { cursor } : { nextCursor: cursor }),
        entries: [{ workspaceId: 'studio', externalId: 'studio.title', taskId: 'task-1',
          event: 'assignment_write', repeatedWrite: true, uncertainWrite: true }],
      });
    },
  });
  expect(await run()).toBe(0);
  expect(output[0]).toContain('studio.title · assignment_write · repeated · unconfirmed');
  expect(output[0]).toContain('--issues --cursor ' + cursor);
  expect(await run('--cursor', cursor, '--json')).toBe(0);
  expect(JSON.parse(output[1]!).cursor).toBe(cursor);
  legacy = true;
  expect(await run('--json')).not.toBe(0);
  const base = 'GET /api/workspaces/studio/delivery/audit?hours=168&issues=true';
  expect(paths).toEqual([base, base + '&cursor=' + cursor, base]);
});

it('keeps the order reference visible to a compact reader without leaking other task metadata', () => {
  const task = makeTask({ metadata: { deliveryOrderId: 'studio.repair', internal: 'private' } });
  const compact = toCompactTask(task);
  expect(compact.deliveryOrderId).toBe('studio.repair');
  expect(JSON.stringify(compact)).not.toContain('private');
  expect(formatTaskDetail(task)).toContain('24h orders show studio.repair --json');
  expect(formatTasksList([compact])).toContain('studio.repair');
  expect(formatTasksList([task])).toContain('ORDER');
  expect(formatTasksList([makeTask()])).not.toContain('ORDER');
});

describe('source workspace command launchers', () => {
  it.each([['cli', '24h'], ['daemon', '24hours-daemon']])('links %s before compilation and forwards to its own entry', (pkg, command) => {
    const source = join(import.meta.dirname, '..', '..', pkg);
    const target = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')).bin[command] as string;
    const temp = mkdtempSync(join(tmpdir(), '24h 空格 #'));
    try {
      mkdirSync(join(temp, 'bin'));
      const launcher = join(temp, target);
      cpSync(join(source, target), launcher);
      const run = () => spawnSync(process.execPath, [launcher, 'one two', '第三项'], { cwd: tmpdir(), encoding: 'utf8' });
      const missing = run();
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain('pnpm build');
      mkdirSync(join(temp, 'dist'));
      writeFileSync(join(temp, 'package.json'), '{"type":"module"}');
      // Use a probe instead of starting any real server from this test.
      writeFileSync(join(temp, 'dist', 'index.js'), [
        "import { pathToFileURL } from 'node:url';",
        "console.log(JSON.stringify([import.meta.url === pathToFileURL(process.argv[1]).href, ...process.argv.slice(2)]));",
        'process.exitCode = 23;',
      ].join('\n'));
      const ready = run();
      expect(ready.status, ready.stderr).toBe(23);
      expect(JSON.parse(ready.stdout)).toEqual([true, 'one two', '第三项']);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
