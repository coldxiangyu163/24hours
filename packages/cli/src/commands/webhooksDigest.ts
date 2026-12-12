import {
  ALERT_KINDS,
  API_ROUTES,
  WEBHOOK_TEMPLATES,
  isAlertKind,
  isWebhookTemplate,
  validateDigestSinceHours,
  type AlertKind,
  type CreateWebhookRequest,
  type DeleteResponse,
  type ListWebhooksResponse,
  type ListWorkspacesResponse,
  type SendWorkspaceDigestResponse,
  type TestWebhookResponse,
  type UpdateWebhookRequest,
  type WebhookResponse,
  type WebhookTarget,
  type WorkspaceDigestResponse,
} from '@24hours/shared';
import {
  CliUsageError,
  getBoolOption,
  getStringListOption,
  getStringOption,
} from '../args.js';
import { resolveWorkspaceRef } from '../client.js';
import { formatWebhooksList, formatWebhookTestResult } from '../format.js';
import type { CliCommandContext } from './context.js';

// --- 24h webhooks [list | add | update | rm | test] (alias: webhook) ---
export async function handleWebhooksCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, options, rest, printOutput } = ctx;
  const sub = rest[0] ?? 'list';

  const parseEventsOption = (): AlertKind[] | undefined => {
    const rawEvents = [
      ...(getStringListOption(options, 'events') ?? []),
      ...(getStringListOption(options, 'alert-kinds') ?? []),
    ];
    if (rawEvents.length === 0) return undefined;
    const parsedKinds: AlertKind[] = [];
    for (const chunk of rawEvents) {
      for (const part of chunk.split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        if (trimmed.toLowerCase() === 'all') {
          return [...ALERT_KINDS];
        }
        if (!isAlertKind(trimmed)) {
          throw new CliUsageError(
            `Invalid alert kind "${trimmed}". Valid kinds: ${ALERT_KINDS.join(', ')}`,
          );
        }
        if (!parsedKinds.includes(trimmed)) {
          parsedKinds.push(trimmed);
        }
      }
    }
    return parsedKinds;
  };

  const resolveOptionalWorkspaceScope = async (): Promise<string | undefined> => {
    if (!globals.workspace) return undefined;
    const { workspaces } = await client.request<ListWorkspacesResponse>(
      'GET',
      API_ROUTES.WORKSPACES,
    );
    return resolveWorkspaceRef(workspaces, globals.workspace).id;
  };

  const resolveWebhookTarget = (
    webhooks: readonly WebhookTarget[],
    selector: string,
  ): WebhookTarget => {
    const trimmed = selector.trim();
    const byId = webhooks.find((w) => w.id === trimmed);
    if (byId) return byId;
    const lower = trimmed.toLowerCase();
    const byName = webhooks.filter((w) => w.name.trim().toLowerCase() === lower);
    if (byName.length === 1) return byName[0]!;
    if (byName.length > 1) {
      throw new CliUsageError(
        `Multiple webhooks match "${selector}". Specify the webhook ID instead.`,
      );
    }
    throw new CliUsageError(`Webhook not found: ${selector}`);
  };

  if (sub === 'list') {
    const data = await client.request<ListWebhooksResponse>('GET', API_ROUTES.WEBHOOKS);
    printOutput(globals.json, data, formatWebhooksList(data.webhooks));
    return 0;
  }

  if (sub === 'add' || sub === 'create') {
    const name = (getStringOption(options, 'name') ?? rest[1] ?? '').trim();
    const endpointUrl = (
      getStringOption(options, 'endpoint') ??
      (getStringOption(options, 'name') ? rest[1] : rest[2]) ??
      ''
    ).trim();
    if (!name || !endpointUrl) {
      throw new CliUsageError(
        'Usage: 24h webhooks add <name> <endpointUrl> [--template generic|slack|discord|feishu|telegram] [--events <k1,k2>] [--secret <s>] [--chat-id <id>] [--allow-private-host] [-w <workspace>]',
      );
    }
    const templateRaw = getStringOption(options, 'template');
    if (templateRaw !== undefined && !isWebhookTemplate(templateRaw)) {
      throw new CliUsageError(
        `Invalid template "${templateRaw}". Valid templates: ${WEBHOOK_TEMPLATES.join(', ')}`,
      );
    }
    const alertKinds = parseEventsOption();
    const workspaceId = await resolveOptionalWorkspaceScope();
    const secret = getStringOption(options, 'secret');
    const chatId = getStringOption(options, 'chat-id');
    const disabled = getBoolOption(options, 'disabled') || getBoolOption(options, 'disable');
    const allowPrivateHost = getBoolOption(options, 'allow-private-host');

    const body: CreateWebhookRequest = {
      name,
      url: endpointUrl,
      ...(templateRaw ? { template: templateRaw } : {}),
      ...(disabled ? { enabled: false } : {}),
      ...(alertKinds !== undefined ? { alertKinds } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(chatId !== undefined ? { chatId } : {}),
      ...(allowPrivateHost ? { allowPrivateHost: true } : {}),
      ...(secret !== undefined ? { secret } : {}),
    };

    const data = await client.request<WebhookResponse>('POST', API_ROUTES.WEBHOOKS, body);
    printOutput(
      globals.json,
      data,
      `Created webhook ${data.webhook.id} (${data.webhook.name}) [${data.webhook.template}]`,
    );
    return 0;
  }

  if (sub === 'update') {
    const selector = rest[1];
    if (!selector) {
      throw new CliUsageError(
        'Usage: 24h webhooks update <id|name> [--name <n>] [--endpoint <url>] [--template <t>] [--events <k1,k2>] [--secret <s>|--clear-secret] [--chat-id <id>|--clear-chat-id] [--enable|--disable] [--allow-private-host|--disallow-private-host] [-w <ws>|--global]',
      );
    }
    const { webhooks } = await client.request<ListWebhooksResponse>('GET', API_ROUTES.WEBHOOKS);
    const target = resolveWebhookTarget(webhooks, selector);

    const body: UpdateWebhookRequest = {};
    const name = getStringOption(options, 'name');
    if (name !== undefined) body.name = name;

    const endpointUrl = getStringOption(options, 'endpoint');
    if (endpointUrl !== undefined) body.url = endpointUrl;

    const templateRaw = getStringOption(options, 'template');
    if (templateRaw !== undefined) {
      if (!isWebhookTemplate(templateRaw)) {
        throw new CliUsageError(
          `Invalid template "${templateRaw}". Valid templates: ${WEBHOOK_TEMPLATES.join(', ')}`,
        );
      }
      body.template = templateRaw;
    }

    const alertKinds = parseEventsOption();
    if (alertKinds !== undefined) body.alertKinds = alertKinds;

    if (getBoolOption(options, 'clear-secret')) {
      body.secret = null;
    } else {
      const secret = getStringOption(options, 'secret');
      if (secret !== undefined) body.secret = secret;
    }

    if (getBoolOption(options, 'clear-chat-id')) {
      body.chatId = null;
    } else {
      const chatId = getStringOption(options, 'chat-id');
      if (chatId !== undefined) body.chatId = chatId;
    }

    const enableFlag = getBoolOption(options, 'enable');
    const disableFlag = getBoolOption(options, 'disable') || getBoolOption(options, 'disabled');
    if (enableFlag && disableFlag) {
      throw new CliUsageError('Cannot pass both --enable and --disable.');
    }
    if (enableFlag) body.enabled = true;
    if (disableFlag) body.enabled = false;

    const allowPriv = getBoolOption(options, 'allow-private-host');
    const disallowPriv = getBoolOption(options, 'disallow-private-host');
    if (allowPriv && disallowPriv) {
      throw new CliUsageError(
        'Cannot pass both --allow-private-host and --disallow-private-host.',
      );
    }
    if (allowPriv) body.allowPrivateHost = true;
    if (disallowPriv) body.allowPrivateHost = false;

    if (getBoolOption(options, 'global')) {
      body.workspaceId = null;
    } else if (globals.workspace) {
      body.workspaceId = await resolveOptionalWorkspaceScope();
    }

    if (Object.keys(body).length === 0) {
      throw new CliUsageError('No update flags specified for "24h webhooks update".');
    }

    const data = await client.request<WebhookResponse>(
      'PATCH',
      API_ROUTES.webhook(target.id),
      body,
    );
    printOutput(
      globals.json,
      data,
      `Updated webhook ${data.webhook.id} (${data.webhook.name}) [${data.webhook.enabled ? 'enabled' : 'disabled'}]`,
    );
    return 0;
  }

  if (sub === 'rm' || sub === 'delete' || sub === 'remove') {
    const selector = rest[1];
    if (!selector || rest.length !== 2) {
      throw new CliUsageError('Usage: 24h webhooks rm <id-or-name> --yes');
    }
    if (!getBoolOption(options, 'yes') && !getBoolOption(options, 'force')) {
      throw new CliUsageError('Refusing to remove webhook without --yes (or --force).');
    }
    const { webhooks } = await client.request<ListWebhooksResponse>('GET', API_ROUTES.WEBHOOKS);
    const target = resolveWebhookTarget(webhooks, selector);
    const data = await client.request<DeleteResponse>('DELETE', API_ROUTES.webhook(target.id));
    printOutput(
      globals.json,
      { webhookId: target.id, name: target.name, ...data },
      data.deleted
        ? `Removed webhook ${target.id} (${target.name}).`
        : `Webhook ${target.id} was not removed.`,
    );
    return data.deleted ? 0 : 1;
  }

  if (sub === 'test') {
    const selector = rest[1];
    if (!selector) {
      throw new CliUsageError('Usage: 24h webhooks test <id-or-name>');
    }
    const { webhooks } = await client.request<ListWebhooksResponse>('GET', API_ROUTES.WEBHOOKS);
    const target = resolveWebhookTarget(webhooks, selector);
    const data = await client.request<TestWebhookResponse>(
      'POST',
      API_ROUTES.webhookTest(target.id),
      {},
    );
    printOutput(globals.json, data, formatWebhookTestResult(data, target.name));
    return data.ok ? 0 : 1;
  }

  throw new CliUsageError(
    `Unknown webhooks subcommand "${sub}". Use: 24h webhooks [list | add | update | rm | test]`,
  );
}

// --- DIGEST ---
export async function handleDigestCommand(ctx: CliCommandContext): Promise<number> {
  const { client, globals, options, rest, env, cwd, printOutput } = ctx;
  if (rest.length > 0) {
    throw new CliUsageError('Usage: 24h digest [--since <hours>] [--send] [--json]');
  }
  const rawSince = getStringOption(options, 'since');
  const sinceValidated = validateDigestSinceHours(rawSince);
  if (!sinceValidated.ok) {
    throw new CliUsageError(`Invalid --since value: ${sinceValidated.errors.join(' ')}`);
  }
  const workspaceId = await client.resolveWorkspaceId(globals, env, cwd);
  if (getBoolOption(options, 'send')) {
    const sent = await client.request<SendWorkspaceDigestResponse>(
      'POST',
      API_ROUTES.workspaceDigestSend(workspaceId),
      { sinceHours: sinceValidated.data },
    );
    const deliveryLines = sent.deliveries.map(
      (d) =>
        `  - ${d.webhookName} [${d.template}]: ${d.ok ? `ok (HTTP ${d.statusCode ?? 200}, ${d.latencyMs}ms)` : `failed (${d.error ?? `HTTP ${d.statusCode ?? 'err'}`})`}`,
    );
    const text = [
      `Digest sent to ${sent.succeeded}/${sent.attempted} webhook target(s).`,
      ...deliveryLines,
      '',
      sent.digest.markdown,
    ].join('\n');
    printOutput(globals.json, sent, text);
    return sent.ok ? 0 : 1;
  }

  const data = await client.request<WorkspaceDigestResponse>(
    'GET',
    `${API_ROUTES.workspaceDigest(workspaceId)}?sinceHours=${encodeURIComponent(String(sinceValidated.data))}`,
  );
  printOutput(globals.json, data, data.digest.markdown);
  return 0;
}
