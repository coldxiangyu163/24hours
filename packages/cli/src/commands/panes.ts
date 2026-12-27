import {
  API_ROUTES,
  HANDOFF_KINDS,
  HOOK_ENV_VARS,
  PANE_BUFFER_READ_MODES,
  isHandoffKind,
  isPaneBufferReadMode,
  stripAnsi,
  type CreateHandoffRequest,
  type CreateHandoffResponse,
  type HandoffEvent,
  type HandoffKind,
  type PaneBufferReadMode,
  type PaneBufferResponse,
  type PaneRuntimeResponse,
  type PaneQueueResponse,
  type PaneRuntimeState,
  type SendPaneMessageRequest,
  type SendPaneMessageResponse,
} from '@24hours/shared';
import {
  CliUsageError,
  getBoolOption,
  getPositiveIntOption,
  getStringListOption,
  getStringOption,
  type ParsedArgs,
} from '../args.js';
import { resolvePaneTarget } from '../client.js';
import {
  formatHandoffSummary,
  formatHumanReviewEscalation,
  formatPaneStatus,
  formatPaneQueue,
  receiptState,
  getHandoffDeliveryError,
} from '../format.js';
import { resolveCliAttachments, type CliCommandContext } from './context.js';

function inferHandoffKind(toPane: PaneRuntimeState, fromRole?: string): HandoffKind {
  if (toPane.role === 'advisor') return 'advisor_report';
  if (toPane.role === 'review') return 'review_request';
  if (fromRole === 'review') return 'review_feedback';
  if (fromRole === 'advisor') return 'advisor_guidance';
  return 'assign';
}

function resolveActiveTaskId(
  options: ParsedArgs['options'],
  panes: readonly PaneRuntimeState[],
  env: NodeJS.ProcessEnv,
  fromPane?: PaneRuntimeState,
): string | undefined {
  const explicit = getStringOption(options, 'task')?.trim();
  if (explicit) return explicit;

  const fromActive = fromPane?.activeTaskId?.trim();
  if (fromActive) return fromActive;

  const callerPaneId = env[HOOK_ENV_VARS.PANE_ID]?.trim();
  if (callerPaneId && callerPaneId !== fromPane?.paneId) {
    const callerPane = panes.find((p) => p.paneId === callerPaneId);
    const callerActive = callerPane?.activeTaskId?.trim();
    if (callerActive) return callerActive;
  }

  const envTaskId = env[HOOK_ENV_VARS.TASK_ID]?.trim();
  if (envTaskId) return envTaskId;

  return undefined;
}

function emitHandoffResult<T extends { handoff: HandoffEvent }>(
  jsonMode: boolean,
  data: T,
  writeOut: (chunk: string) => void,
  writeErr: (chunk: string) => void,
  summaryOptions?: { escalated?: boolean; taskStatus?: string },
): number {
  const deliveryError = getHandoffDeliveryError(data.handoff);
  const handoff: HandoffEvent = {
    ...data.handoff,
    deliveryError: deliveryError ?? data.handoff.deliveryError ?? null,
  };
  const jsonPayload = {
    ...data,
    handoff,
    deliveryStatus: handoff.deliveryStatus,
    deliveryError: deliveryError ?? null,
  };

  if (handoff.deliveryStatus === 'failed') {
    if (jsonMode) {
      writeOut(JSON.stringify(jsonPayload, null, 2));
      writeErr(
        `[24h] Delivery failed for ${handoff.toPaneId} (${handoff.toRole}): ${deliveryError ?? 'target pane unavailable'}`,
      );
    } else {
      writeErr(`[24h] Delivery failed: ${formatHandoffSummary(handoff, summaryOptions)}`);
    }
    return 1;
  }

  if (jsonMode) {
    writeOut(JSON.stringify(jsonPayload, null, 2));
  } else {
    writeOut(formatHandoffSummary(handoff, summaryOptions));
  }
  return 0;
}

// Reading a receipt does not retry delivery or dump the message and attachments.
export async function handleReceiptCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, env, cwd, rest, printOutput } = ctx;
  const id = rest[0]?.trim();
  if (!id || rest.length !== 1) throw new CliUsageError('Usage: 24h receipt <handoff-id>');
  const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
  const { handoff } = await client.request<SendPaneMessageResponse>('GET', API_ROUTES.handoff(workspaceId, id));
  if (handoff?.workspaceId !== workspaceId || handoff.id !== id) throw new Error('Unexpected handoff receipt.');
  const { taskId, toPaneId, kind, deliveryStatus, deliveryVersion, createdAt } = handoff;
  printOutput(globals.json, {
    id, workspaceId, taskId, toPaneId, kind, createdAt, state: receiptState(handoff), deliveryStatus, deliveryVersion,
    ...(handoff.writePending ? { writePending: true } : { deliveredAt: handoff.deliveredAt }),
    ...(handoff.deliveryCheckedAt ? { deliveryCheckedAt: handoff.deliveryCheckedAt } : {}),
    deliveryError: getHandoffDeliveryError(handoff) ?? null,
  }, stripAnsi(formatHandoffSummary(handoff)));
  return 0;
}

// --- 24h status ---
export async function handleStatusCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, env, cwd, printOutput } = ctx;
  const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
  const panes = await client.listPanes(workspaceId);
  printOutput(globals.json, { workspaceId, panes }, formatPaneStatus(panes));
  return 0;
}

// --- 24h panes [list|start|stop|restart|interrupt] ---
export async function handlePanesCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, rest, env, cwd, printOutput } = ctx;
  const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
  const sub = rest[0] ?? 'list';

  if (sub === 'list') {
    const panes = await client.listPanes(workspaceId);
    printOutput(globals.json, { workspaceId, panes }, formatPaneStatus(panes));
    return 0;
  }

  if (sub === 'queue') {
    const selector = rest[1];
    if (!selector || rest.length !== 2) throw new CliUsageError('Usage: 24h panes queue <role-or-pane-id>');
    const { paneId } = resolvePaneTarget(await client.listPanes(workspaceId), selector);
    const data = await client.request<PaneQueueResponse>('GET', API_ROUTES.paneQueue(workspaceId, paneId));
    if (data?.workspaceId !== workspaceId || data.paneId !== paneId || !Array.isArray(data.items)) {
      throw new Error('Unexpected pane queue response.');
    }
    printOutput(globals.json, data, formatPaneQueue(data));
    return 0;
  }

  if (sub === 'start' || sub === 'stop' || sub === 'restart') {
    const selector = rest[1];
    if (!selector) {
      throw new CliUsageError(`Usage: 24h panes ${sub} <role-or-pane-id|all>`);
    }
    const panes = await client.listPanes(workspaceId);
    const routeFor = (paneId: string) =>
      sub === 'start'
        ? API_ROUTES.paneStart(workspaceId, paneId)
        : sub === 'stop'
          ? API_ROUTES.paneStop(workspaceId, paneId)
          : API_ROUTES.paneRestart(workspaceId, paneId);

    if (selector.trim().toLowerCase() === 'all') {
      const updated: PaneRuntimeState[] = [];
      for (const pane of panes) {
        const res = await client.request<PaneRuntimeResponse>('POST', routeFor(pane.paneId), {});
        updated.push(res.runtime);
      }
      const pastTense = sub === 'start' ? 'Started' : sub === 'stop' ? 'Stopped' : 'Restarted';
      printOutput(
        globals.json,
        { workspaceId, action: sub, panes: updated },
        updated.length > 0
          ? `${pastTense} ${updated.length} pane(s):\n${formatPaneStatus(updated)}`
          : 'No panes configured in this workspace.',
      );
      return 0;
    }

    const target = resolvePaneTarget(panes, selector);
    const data = await client.request<PaneRuntimeResponse>('POST', routeFor(target.paneId), {});
    const pastTense = sub === 'start' ? 'Started' : sub === 'stop' ? 'Stopped' : 'Restarted';
    printOutput(
      globals.json,
      data,
      `${pastTense} pane ${data.runtime.paneId} (${data.runtime.name}, role=${data.runtime.role}) -> ${data.runtime.status}`,
    );
    return 0;
  }

  if (sub === 'interrupt') {
    const selector = rest[1];
    if (!selector) {
      throw new CliUsageError('Usage: 24h panes interrupt <role-or-pane-id>');
    }
    const panes = await client.listPanes(workspaceId);
    const target = resolvePaneTarget(panes, selector);
    const data = await client.request<PaneRuntimeResponse>(
      'POST',
      API_ROUTES.paneInterrupt(workspaceId, target.paneId),
      {},
    );
    printOutput(
      globals.json,
      data,
      `Sent SIGINT to pane ${data.runtime.paneId} (${data.runtime.name}) -> ${data.runtime.status}`,
    );
    return 0;
  }

  throw new CliUsageError(
    `Unknown panes subcommand "${sub}". Use: 24h panes [list | queue <pane> | start <pane|all> | stop <pane|all> | restart <pane|all> | interrupt <pane>]`,
  );
}

// --- 24h read <role-or-pane-id> [--lines 80] [--mode unwrapped|recent|visible|raw] [--ansi] ---
export async function handleReadCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, options, rest, env, cwd, printOutput } = ctx;
  const selector = rest[0];
  if (!selector) {
    throw new CliUsageError(
      'Usage: 24h read <role-or-pane-id> [--lines 80] [--mode unwrapped|recent|visible|raw] [--ansi]',
    );
  }
  const linesCount = getPositiveIntOption(options, 'lines', 80)!;
  const modeRaw = getStringOption(options, 'mode');
  if (modeRaw !== undefined && !isPaneBufferReadMode(modeRaw)) {
    throw new CliUsageError(
      `Invalid --mode "${modeRaw}". Valid modes: ${PANE_BUFFER_READ_MODES.join(', ')}.`,
    );
  }
  const explicitAnsiFlag = getBoolOption(options, 'ansi') || getBoolOption(options, 'raw');
  if (explicitAnsiFlag && modeRaw !== undefined && modeRaw !== 'raw') {
    throw new CliUsageError(
      `Cannot combine --ansi/--raw with --mode ${modeRaw}. Use --mode raw or omit --ansi/--raw.`,
    );
  }
  const effectiveMode: PaneBufferReadMode = explicitAnsiFlag ? 'raw' : (modeRaw ?? 'unwrapped');
  const includeAnsi = effectiveMode === 'raw';
  const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
  const panes = await client.listPanes(workspaceId);
  const target = resolvePaneTarget(panes, selector);

  const query = new URLSearchParams({
    lines: String(linesCount),
    mode: effectiveMode,
  });
  if (includeAnsi) {
    query.set('raw', '1');
  }

  const data = await client.request<PaneBufferResponse>(
    'GET',
    `${API_ROUTES.paneBuffer(workspaceId, target.paneId)}?${query.toString()}`,
  );

  if (includeAnsi) {
    const rawText = data.raw ?? (Array.isArray(data.lines) ? data.lines.join('\n') : '');
    printOutput(globals.json, data, rawText);
    return 0;
  }

  const sourceLines =
    Array.isArray(data.cleanLines) && data.cleanLines.length > 0
      ? data.cleanLines
      : Array.isArray(data.lines)
        ? data.lines
        : [];
  const cleanLines = sourceLines.map((line) => stripAnsi(line));
  const cleanText = cleanLines.length > 0 ? cleanLines.join('\n') : stripAnsi(data.raw ?? '');
  const cleanPayload: PaneBufferResponse = {
    ...data,
    lines: cleanLines,
    cleanLines,
    ...(data.raw !== undefined ? { raw: stripAnsi(data.raw) } : {}),
  };
  printOutput(globals.json, cleanPayload, cleanText);
  return 0;
}

// --- 24h send <role-or-pane-id> <message...> [--attach <path>] [--if-idle] [--force] [--no-submit] [--queue] ---
export async function handleSendCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, options, rest, env, cwd, writeOut, writeErr } = ctx;
  const [selector, ...messageParts] = rest;
  const text = messageParts.join(' ').trim();
  const attachments = resolveCliAttachments(getStringListOption(options, 'attach'), cwd);
  if (!selector || (!text && !attachments?.length)) {
    throw new CliUsageError(
      'Usage: 24h send <role-or-pane-id> <message...> [--task <id|#N>] [--attach <path>] [--if-idle] [--force] [--no-submit] [--queue]',
    );
  }

  const kindRaw = getStringOption(options, 'kind');
  if (kindRaw !== undefined && !isHandoffKind(kindRaw)) {
    throw new CliUsageError(
      `Invalid --kind "${kindRaw}". Valid kinds: ${HANDOFF_KINDS.join(', ')}`,
    );
  }

  const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
  const panes = await client.listPanes(workspaceId);
  const target = resolvePaneTarget(panes, selector);
  const force = getBoolOption(options, 'force');
  const queueIfStopped = getBoolOption(options, 'queue');

  const payload: SendPaneMessageRequest = {
    text,
    ...(attachments ? { attachments } : {}),
    submit: !getBoolOption(options, 'no-submit'),
    respectDraftShield: !force,
    allowWhenBlocked: force,
    waitForIdle: getBoolOption(options, 'if-idle'),
    ...(queueIfStopped
      ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
      : {}),
    fromPaneId:
      getStringOption(options, 'from')?.trim() || env[HOOK_ENV_VARS.PANE_ID]?.trim() || undefined,
    kind: kindRaw,
    taskId: getStringOption(options, 'task')?.trim() || undefined,
  };

  const data = await client.request<SendPaneMessageResponse>(
    'POST',
    API_ROUTES.paneSend(workspaceId, target.paneId),
    payload,
  );
  return emitHandoffResult(globals.json, data, writeOut, writeErr);
}

// --- 24h handoff <to-role-or-pane-id> <message...> [--task <id>] [--kind <HandoffKind>] [--attach <path>] [--if-idle] [--force] [--queue] ---
export async function handleHandoffCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, options, rest, env, cwd, writeOut, writeErr } = ctx;
  const [selector, ...messageParts] = rest;
  const message = messageParts.join(' ').trim();
  const attachments = resolveCliAttachments(getStringListOption(options, 'attach'), cwd);
  if (!selector || (!message && !attachments?.length)) {
    throw new CliUsageError(
      'Usage: 24h handoff <to-role-or-pane-id> <message...> [--task <id>] [--kind <HandoffKind>] [--attach <path>] [--if-idle] [--force] [--queue]',
    );
  }

  const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
  const panes = await client.listPanes(workspaceId);
  const target = resolvePaneTarget(panes, selector);

  const fromPaneId =
    getStringOption(options, 'from')?.trim() || env[HOOK_ENV_VARS.PANE_ID]?.trim() || undefined;
  const fromPane = fromPaneId ? panes.find((p) => p.paneId === fromPaneId) : undefined;
  const fromRole = env[HOOK_ENV_VARS.PANE_ROLE]?.trim() || fromPane?.role;

  const kindRaw = getStringOption(options, 'kind');
  if (kindRaw !== undefined && !isHandoffKind(kindRaw)) {
    throw new CliUsageError(
      `Invalid --kind "${kindRaw}". Valid kinds: ${HANDOFF_KINDS.join(', ')}`,
    );
  }
  const kind: HandoffKind = kindRaw ?? inferHandoffKind(target, fromRole);

  const taskId = resolveActiveTaskId(options, panes, env, fromPane);
  const force = getBoolOption(options, 'force');
  const respectDraftShield = !force;
  const allowWhenBlocked = force;
  const waitForIdle = getBoolOption(options, 'if-idle');
  const queueIfStopped = getBoolOption(options, 'queue');

  if (taskId) {
    const body: CreateHandoffRequest = {
      fromPaneId,
      toPaneId: target.paneId,
      kind,
      message,
      ...(attachments ? { attachments } : {}),
      respectDraftShield,
      allowWhenBlocked,
      waitForIdle,
      ...(queueIfStopped
        ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
        : {}),
    };
    const data: CreateHandoffResponse = await client.handoffTask(workspaceId, taskId, body);
    return emitHandoffResult(globals.json, data, writeOut, writeErr, {
      escalated: data.escalated && data.handoff.deliveryStatus !== 'failed',
      taskStatus: data.task.status,
    });
  }

  const body: SendPaneMessageRequest = {
    text: message,
    ...(attachments ? { attachments } : {}),
    submit: true,
    respectDraftShield,
    allowWhenBlocked,
    waitForIdle,
    ...(queueIfStopped
      ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
      : {}),
    fromPaneId,
    kind,
  };
  const data = await client.request<SendPaneMessageResponse>(
    'POST',
    API_ROUTES.paneSend(workspaceId, target.paneId),
    body,
  );
  return emitHandoffResult(globals.json, data, writeOut, writeErr);
}

// --- 24h escalate <reason...> [--task <id>] [--if-idle] [--force] [--queue] ---
export async function handleEscalateCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, options, rest, env, cwd, writeOut, writeErr } = ctx;
  const reason = rest.join(' ').trim();
  if (!reason) {
    throw new CliUsageError(
      'Usage: 24h escalate <reason...> [--task <id>] [--if-idle] [--force] [--queue]',
    );
  }

  const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
  const panes = await client.listPanes(workspaceId);
  const advisorPanes = panes.filter((p) => p.role === 'advisor');
  const advisorPane = advisorPanes.find((p) => p.status !== 'exited') ?? advisorPanes[0];

  const fromPaneId =
    getStringOption(options, 'from')?.trim() || env[HOOK_ENV_VARS.PANE_ID]?.trim() || undefined;
  const fromPane = fromPaneId ? panes.find((p) => p.paneId === fromPaneId) : undefined;
  const taskId = resolveActiveTaskId(options, panes, env, fromPane);
  const force = getBoolOption(options, 'force');
  const respectDraftShield = !force;
  const allowWhenBlocked = force;
  const waitForIdle = getBoolOption(options, 'if-idle');
  const queueIfStopped = getBoolOption(options, 'queue');

  if (!advisorPane) {
    const placeholderPane = fromPane ?? panes[0];
    if (!taskId || !placeholderPane) {
      throw new CliUsageError(
        !placeholderPane
          ? `Workspace "${workspaceId}" has no advisor pane (or any panes) configured. Configure a pane with role "advisor", or add workspace panes and specify --task <id>.`
          : `Workspace "${workspaceId}" has no advisor pane configured. Configure a pane with role "advisor" or specify --task <id> to escalate for human review.`,
      );
    }

    const body: CreateHandoffRequest = {
      fromPaneId,
      toPaneId: placeholderPane.paneId,
      kind: 'advisor_escalation',
      message: reason,
      respectDraftShield,
      allowWhenBlocked,
      waitForIdle,
      ...(queueIfStopped
        ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
        : {}),
    };
    const data: CreateHandoffResponse = await client.handoffTask(workspaceId, taskId, body);
    const deliveryError = data.handoff ? getHandoffDeliveryError(data.handoff) : undefined;
    const handoff: HandoffEvent | undefined = data.handoff
      ? {
          ...data.handoff,
          deliveryError: deliveryError ?? data.handoff.deliveryError ?? null,
        }
      : undefined;

    if (globals.json) {
      writeOut(
        JSON.stringify(
          {
            ...data,
            ...(handoff ? { handoff } : {}),
            escalated: true,
            humanReviewNeeded: true,
            deliveryStatus: handoff?.deliveryStatus ?? 'failed',
            deliveryError: deliveryError ?? null,
            message: 'Escalated for human review (no Advisor pane configured)',
          },
          null,
          2,
        ),
      );
    } else {
      writeOut(formatHumanReviewEscalation(data.task, handoff));
    }
    return 0;
  }

  if (taskId) {
    const body: CreateHandoffRequest = {
      fromPaneId,
      toPaneId: advisorPane.paneId,
      kind: 'advisor_escalation',
      message: reason,
      respectDraftShield,
      allowWhenBlocked,
      waitForIdle,
      ...(queueIfStopped
        ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
        : {}),
    };
    const data: CreateHandoffResponse = await client.handoffTask(workspaceId, taskId, body);
    return emitHandoffResult(globals.json, data, writeOut, writeErr, {
      escalated: data.escalated && data.handoff.deliveryStatus !== 'failed',
      taskStatus: data.task.status,
    });
  }

  const body: SendPaneMessageRequest = {
    text: reason,
    submit: true,
    respectDraftShield,
    allowWhenBlocked,
    waitForIdle,
    ...(queueIfStopped
      ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
      : {}),
    fromPaneId,
    kind: 'advisor_escalation',
  };
  const data = await client.request<SendPaneMessageResponse>(
    'POST',
    API_ROUTES.paneSend(workspaceId, advisorPane.paneId),
    body,
  );
  return emitHandoffResult(globals.json, data, writeOut, writeErr, {
    escalated: data.handoff.deliveryStatus !== 'failed',
  });
}
