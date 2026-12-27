import {
  API_ROUTES,
  PATROL_DIFF_MODES,
  PATROL_KINDS,
  isPatrolDiffMode,
  type AlertResponse,
  type CreatePatrolRequest,
  type DaemonHealth,
  type DeleteResponse,
  type ListAlertsResponse,
  type ListPatrolsResponse,
  type PatrolConfig,
  type PatrolKind,
  type PatrolResponse,
  type PatrolRunResponse,
  type PatrolDryRunResponse,
  type UpdatePatrolRequest,
} from '@24hours/shared';
import {
  CliUsageError,
  getBoolOption,
  getPositiveIntOption,
  getStringOption,
} from '../args.js';
import { resolvePaneTarget } from '../client.js';
import { formatAlertsList, formatPatrolRun, formatPatrolsList } from '../format.js';
import type { CliCommandContext } from './context.js';

function isPatrolKind(value: string): value is PatrolKind {
  return (PATROL_KINDS as readonly string[]).includes(value);
}

function resolvePatrolTarget(patrols: readonly PatrolConfig[], selector: string): PatrolConfig {
  const trimmed = selector.trim();
  if (!trimmed) {
    throw new CliUsageError('Patrol ID or name cannot be empty.');
  }
  const byId = patrols.find((p) => p.id === trimmed);
  if (byId) return byId;

  const lower = trimmed.toLowerCase();
  const byIdCi = patrols.find((p) => p.id.toLowerCase() === lower);
  if (byIdCi) return byIdCi;

  const byName = patrols.filter((p) => p.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    const matches = byName.map((p) => `  - ${p.id} (${p.name})`).join('\n');
    throw new CliUsageError(
      `Multiple patrols match name "${selector}"; specify an explicit patrol ID:\n${matches}`,
    );
  }

  const available =
    patrols.length > 0 ? patrols.map((p) => `${p.id} (${p.name})`).join(', ') : '(none)';
  throw new CliUsageError(`Patrol "${selector}" not found. Available patrols: ${available}`);
}

// --- 24h patrols [...] ---
export async function handlePatrolsCommand(ctx: CliCommandContext): Promise<number> {
  if (ctx.rest[0] === 'delete' && ctx.rest.length !== 2) {
    throw new CliUsageError('Usage: 24h patrols delete <id-or-name> --yes');
  }
  const { client, globals, options, rest, env, cwd, printOutput } = ctx;
  const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
  const sub = rest[0] ?? 'list';

  if (sub === 'list') {
    const data = await client.request<ListPatrolsResponse>(
      'GET',
      API_ROUTES.patrols(workspaceId),
    );
    printOutput(globals.json, data, formatPatrolsList(data.patrols));
    return 0;
  }

  if (sub === 'create') {
    const name = rest.slice(1).join(' ').trim();
    const kindRaw = getStringOption(options, 'kind')?.trim();
    if (!name || !kindRaw) {
      throw new CliUsageError(
        'Usage: 24h patrols create <name> --kind <command|http_poll|git_status|issue_poll> [--diff-mode <snapshot|new_lines>] [--pane <role-or-pane-id>] [--cmd <shellCmd>] [--endpoint <httpUrl>] [--interval <sec>] [--prompt <wakePrompt>]',
      );
    }
    if (!isPatrolKind(kindRaw)) {
      throw new CliUsageError(
        `Invalid --kind "${kindRaw}". Valid patrol kinds: ${PATROL_KINDS.join(', ')}`,
      );
    }

    const diffMode = getStringOption(options, 'diff-mode');
    if (diffMode !== undefined && !isPatrolDiffMode(diffMode)) {
      throw new CliUsageError(`Invalid --diff-mode "${diffMode}". Choose ${PATROL_DIFF_MODES.join(' or ')}.`);
    }

    const cmd = getStringOption(options, 'cmd')?.trim();
    const endpoint = getStringOption(options, 'endpoint')?.trim();
    if (kindRaw === 'command' && !cmd) {
      throw new CliUsageError('Option --cmd <shellCmd> is required when --kind is "command".');
    }
    if (kindRaw === 'http_poll' && !endpoint) {
      throw new CliUsageError(
        'Option --endpoint <httpUrl> is required when --kind is "http_poll".',
      );
    }

    const intervalSeconds = getPositiveIntOption(options, 'interval', 300)!;
    const paneSelector = getStringOption(options, 'pane')?.trim();
    let targetPaneId: string | undefined;
    if (paneSelector) {
      const panes = await client.listPanes(workspaceId);
      targetPaneId = resolvePaneTarget(panes, paneSelector).paneId;
    }
    const promptTemplate = getStringOption(options, 'prompt')?.trim();

    const body: CreatePatrolRequest = {
      name,
      kind: kindRaw,
      intervalSeconds,
      enabled: true,
      ...(diffMode !== undefined ? { diffMode } : {}),
      ...(cmd ? { command: cmd } : {}),
      ...(endpoint ? { url: endpoint } : {}),
      ...(targetPaneId ? { targetPaneId } : {}),
      ...(promptTemplate ? { promptTemplate } : {}),
    };
    const data = await client.request<PatrolResponse>(
      'POST',
      API_ROUTES.patrols(workspaceId),
      body,
    );
    printOutput(
      globals.json,
      data,
      `Created patrol ${data.patrol.id} (${data.patrol.name}) [${data.patrol.kind}, every ${data.patrol.intervalSeconds}s]`,
    );
    return 0;
  }

  if (sub === 'run' || sub === 'enable' || sub === 'disable' || sub === 'delete') {
    const selector = rest[1];
    if (!selector) {
      const extra = sub === 'delete' ? ' --yes' : '';
      throw new CliUsageError(`Usage: 24h patrols ${sub} <id-or-name>${extra}`);
    }
    if (sub === 'delete' && !getBoolOption(options, 'yes') && !getBoolOption(options, 'force')) {
      throw new CliUsageError('Refusing to delete patrol without --yes (or --force).');
    }

    const { patrols } = await client.request<ListPatrolsResponse>(
      'GET',
      API_ROUTES.patrols(workspaceId),
    );
    const patrol = resolvePatrolTarget(patrols, selector);

    if (sub === 'run') {
      const dryRun = getBoolOption(options, 'dry-run');
      if (dryRun) {
        const health = await client.request<DaemonHealth>('GET', API_ROUTES.HEALTH);
        if (!health.capabilities?.patrolDryRun) {
          throw new CliUsageError('This daemon does not support patrol dry runs.');
        }
        ctx.writeErr('Dry run still executes the probe, including any command side effects.');
        const data = await client.request<PatrolDryRunResponse>('POST', API_ROUTES.patrolRun(workspaceId, patrol.id), { dryRun: true });
        const preview = data.preview;
        if (!preview || typeof preview.wouldTrigger !== 'boolean') {
          throw new Error('Missing patrol preview. Check the patrol history before trying again.');
        }
        printOutput(globals.json, data, [
          'Preview: ' + patrol.name + ' · ' + preview.outcome.toUpperCase() + ' · ' + preview.reason,
          'Would trigger: ' + (preview.wouldTrigger ? 'yes' : 'no'),
          ...(preview.error ? ['Error: ' + preview.error] : []),
          ...(preview.outputSnippet ? ['Output: ' + preview.outputSnippet] : []),
        ].join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' '));
        return preview.outcome === 'error' ? 1 : 0;
      }
      const data = await client.request<PatrolRunResponse>(
        'POST',
        API_ROUTES.patrolRun(workspaceId, patrol.id),
        {},
      );
      printOutput(globals.json, data, formatPatrolRun(data.run, patrol.name));
      return data.run.outcome === 'error' ? 1 : 0;
    }

    if (sub === 'enable' || sub === 'disable') {
      const enabled = sub === 'enable';
      const body: UpdatePatrolRequest = { enabled };
      const data = await client.request<PatrolResponse>(
        'PATCH',
        API_ROUTES.patrol(workspaceId, patrol.id),
        body,
      );
      printOutput(
        globals.json,
        data,
        `${enabled ? 'Enabled' : 'Disabled'} patrol ${data.patrol.id} (${data.patrol.name})`,
      );
      return 0;
    }

    const data = await client.request<DeleteResponse>(
      'DELETE',
      API_ROUTES.patrol(workspaceId, patrol.id),
    );
    printOutput(
      globals.json,
      { patrolId: patrol.id, name: patrol.name, ...data },
      data.deleted
        ? `Deleted patrol ${patrol.id} (${patrol.name}).`
        : `Patrol ${patrol.id} was not deleted.`,
    );
    return data.deleted ? 0 : 1;
  }

  throw new CliUsageError(
    `Unknown patrols subcommand "${sub}". Use: 24h patrols [list | create | run | enable | disable | delete]`,
  );
}

// --- 24h alerts [list [--all] | ack <alertId|all>] ---
export async function handleAlertsCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, options, rest, env, cwd, printOutput } = ctx;
  const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
  const sub = rest[0] ?? 'list';

  if (sub === 'list') {
    const includeAll = getBoolOption(options, 'all');
    const filtered: ListAlertsResponse['alerts'] = [];
    const query = new URLSearchParams();
    if (!includeAll) query.set('unacknowledged', 'true');
    for (;;) {
      const page = await client.request<ListAlertsResponse>('GET', API_ROUTES.alerts(workspaceId) + '?' + query);
      for (const alert of page.alerts) if (includeAll || !alert.acknowledged) filtered.push(alert);
      if (!page.nextBeforeId) break;
      query.set('beforeId', page.nextBeforeId);
    }
    printOutput(globals.json, { alerts: filtered }, formatAlertsList(filtered, includeAll));
    return 0;
  }

  if (sub === 'ack') {
    const target = rest[1];
    if (!target) {
      throw new CliUsageError('Usage: 24h alerts ack <alertId|all>');
    }
    if (target.trim().toLowerCase() === 'all') {
      const { alerts: acked } = await client.request<ListAlertsResponse>('POST', API_ROUTES.alertsAckAll(workspaceId), {});
      printOutput(
        globals.json,
        { acknowledgedCount: acked.length, alerts: acked },
        acked.length > 0
          ? `Acknowledged ${acked.length} alert(s).`
          : 'No unacknowledged alerts to acknowledge.',
      );
      return 0;
    }

    const data = await client.request<AlertResponse>(
      'POST',
      API_ROUTES.alertAck(workspaceId, target),
      {},
    );
    printOutput(
      globals.json,
      data,
      `Acknowledged alert ${data.alert.id} (${data.alert.title}).`,
    );
    return 0;
  }

  throw new CliUsageError(
    `Unknown alerts subcommand "${sub}". Use: 24h alerts [list [--all] | ack <alertId|all>]`,
  );
}
