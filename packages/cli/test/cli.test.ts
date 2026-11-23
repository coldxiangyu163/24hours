import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  APP_VERSION,
  CLI_ADAPTER_LIST,
  HOOK_ENV_VARS,
  SQUAD_TEMPLATES,
  validateCreateHandoffRequest,
  validateSendPaneMessageRequest,
  type DaemonHealth,
  type HandoffDeliveryStatus,
  type PaneRuntimeState,
  type Task,
  type WorkspaceConfig,
} from '@24hours/shared';
import { parseCliArgs, resolvePaneTarget, runCli } from '../src/index.js';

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
  let mockPanes: PaneRuntimeState[] = [];
  let mockWorkspaces: WorkspaceConfig[] = [];
  let mockTasks: Task[] = [];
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

  async function execCli(
    argv: string[],
    env: NodeJS.ProcessEnv = {},
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, {
      env,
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
        sendJson(200, { workspaces: mockWorkspaces });
        return;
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

      if (method === 'GET' && pathname === '/api/workspaces/ws-1/panes') {
        sendJson(200, { panes: mockPanes });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/workspaces/ws-1/panes/') && pathname.endsWith('/buffer')) {
        const paneId = pathname.split('/')[5]!;
        if (query.raw === '1') {
          sendJson(200, {
            paneId,
            lines: mockBufferResponse.lines,
            raw: mockBufferResponse.raw,
          });
        } else {
          sendJson(200, {
            paneId,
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
        } else {
          deliveryStatus = body.respectDraftShield ? 'waiting_draft_shield' : 'delivered';
        }
        sendJson(200, {
          handoff: {
            id: 'hoff-1',
            workspaceId: 'ws-1',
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
        const body = parsedBody as { title: string; description?: string; priority?: Task['priority']; status?: Task['status'] };
        const created = makeTask({
          id: 'task-new',
          title: body.title,
          description: body.description ?? '',
          priority: body.priority ?? 'medium',
          status: body.status ?? 'inbox',
        });
        mockTasks.push(created);
        sendJson(201, { task: created });
        return;
      }

      if (method === 'GET' && pathname === '/api/workspaces/ws-1/tasks/task-1') {
        sendJson(200, {
          task: mockTasks[0],
          events: [
            {
              id: 'ev-1',
              taskId: 'task-1',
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

      if (method === 'PATCH' && pathname === '/api/workspaces/ws-1/tasks/task-1') {
        const body = parsedBody as { status?: Task['status'] };
        const updated = { ...mockTasks[0]!, status: body.status ?? mockTasks[0]!.status };
        mockTasks[0] = updated;
        sendJson(200, { task: updated });
        return;
      }

      if (method === 'POST' && pathname.startsWith('/api/workspaces/ws-1/tasks/') && pathname.endsWith('/handoff')) {
        const taskId = pathname.split('/')[5]!;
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
          queueIfStopped?: boolean;
          deliveryMode?: string;
        };
        const target = mockPanes.find((p) => p.paneId === body.toPaneId);
        const escalated = body.kind === 'advisor_escalation' || body.toPaneId === 'p-adv';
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
        }
        const matchedTask = mockTasks.find((t) => t.id === taskId) ?? makeTask({ id: taskId });
        sendJson(200, {
          handoff: {
            id: `hoff-${taskId}`,
            workspaceId: 'ws-1',
            taskId,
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
            ...matchedTask,
            status: 'review',
            reviewRound: 2,
            ...(escalated && !hasAdvisorPane
              ? {
                  metadata: {
                    ...(matchedTask.metadata ?? {}),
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

      if (method === 'POST' && pathname === '/api/workspaces/ws-1/tasks/task-1/verify') {
        sendJson(200, {
          result: {
            id: 'ver-1',
            taskId: 'task-1',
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
          task: { ...mockTasks[0]!, verifiedSha: 'abc1234' },
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/workspaces/ws-1/tasks/task-1/review') {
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
            ...mockTasks[0]!,
            status: body.decision === 'approved' ? 'ready' : 'review',
            reviewRound: 2,
          },
          escalated: body.decision === 'escalated',
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/hooks/event') {
        sendJson(200, { ok: true, status: 'idle' });
        return;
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
    mockBufferResponse = {
      lines: ['line 1: tests running', 'line 2: 12 passed'],
      raw: 'line 1: tests running\nline 2: 12 passed\n',
    };
    mockNextDelivery = null;
  });

  it('prints help and version without network calls', async () => {
    const helpRes = await execCli(['help'], { TWENTYFOUR_API_URL: baseUrl });
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain('24h handoff');
    expect(helpRes.stdout).toContain('24h hook');
    expect(helpRes.stdout).toContain('--ansi');
    expect(helpRes.stdout).toContain('--queue');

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

  it('lists and creates workspaces', async () => {
    const listRes = await execCli(['workspaces', '--url', baseUrl]);
    expect(listRes.code).toBe(0);
    expect(listRes.stdout).toContain('ws-1');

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

    // Default read: requests without raw=1 and strips ANSI as defense-in-depth
    const cleanRes = await execCli(['read', 'dev', '--lines', '25'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(cleanRes.code).toBe(0);
    expect(cleanRes.stdout).toBe('PASS 中文测试 ok\nWARN: 0 errors');
    expect(cleanRes.stdout).not.toContain('\x1b');
    const cleanReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-dev/buffer');
    expect(cleanReq?.query).toEqual({ lines: '25' });

    // Default read with --json also outputs ANSI-stripped lines
    const cleanJsonRes = await execCli(['read', 'dev', '--json'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(cleanJsonRes.code).toBe(0);
    const cleanJson = JSON.parse(cleanJsonRes.stdout);
    expect(cleanJson.lines).toEqual(['PASS 中文测试 ok', 'WARN: 0 errors']);
    expect(cleanJson.cleanLines).toEqual(['PASS 中文测试 ok', 'WARN: 0 errors']);
    expect(cleanJson.raw).not.toContain('\x1b');

    // --ansi requests raw=1 and outputs raw ANSI stream verbatim
    requests = [];
    const ansiRes = await execCli(['read', 'dev', '--lines', '25', '--ansi'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(ansiRes.code).toBe(0);
    expect(ansiRes.stdout).toBe(rawStream);
    expect(ansiRes.stdout).toContain('\x1b[32m');
    const ansiReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-dev/buffer');
    expect(ansiReq?.query).toEqual({ lines: '25', raw: '1' });

    // --raw alias behaves identically to --ansi
    requests = [];
    const rawRes = await execCli(['read', 'dev', '--raw'], {
      TWENTYFOUR_API_URL: baseUrl,
      [HOOK_ENV_VARS.WORKSPACE_ID]: 'ws-1',
    });
    expect(rawRes.code).toBe(0);
    expect(rawRes.stdout).toBe(rawStream);
    const rawReq = requests.find((r) => r.pathname === '/api/workspaces/ws-1/panes/p-dev/buffer');
    expect(rawReq?.query.raw).toBe('1');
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
});
