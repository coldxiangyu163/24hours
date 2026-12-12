import { createHmac } from 'node:crypto';
import { promises as dnsPromises, type LookupAddress } from 'node:dns';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import {
  APP_VERSION,
  DEFAULT_WEBHOOK_DEDUP_WINDOW_MS,
  DEFAULT_WEBHOOK_TIMEOUT_MS,
  isPrivateOrLocalHost,
  isPrivateOrLocalIp,
  maskSensitiveWebhookUrl,
  validateWebhookUrl,
  type Alert,
  type AlertSeverity,
  type DigestWebhookDeliveryResult,
  type SendWorkspaceDigestResponse,
  type TestWebhookResponse,
  type WebhookTarget,
  type WebhookTemplate,
  type WorkspaceDigest,
} from '@24hours/shared';
import { newId } from './execUtil.js';
import type { DaemonStore, WebhookTargetWithSecret } from './store.js';

const DEFAULT_ALERT_ID_DEDUP_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_DEDUP_ENTRIES = 2_000;
const DEFAULT_MAX_RESPONSE_BYTES = 8_192;
const DEFAULT_MAX_CONCURRENT_DELIVERIES = 8;
const DEFAULT_MAX_QUEUED_DELIVERIES = 128;
const MAX_ERROR_LENGTH = 300;

export interface ResolvedDnsAddress {
  address: string;
  family: 4 | 6;
}

export type WebhookDnsLookup = (hostname: string) => Promise<ResolvedDnsAddress[]>;

export interface WebhookNotifierOptions {
  store: DaemonStore;
  timeoutMs?: number;
  dedupWindowMs?: number;
  alertIdDedupTtlMs?: number;
  maxDedupEntries?: number;
  maxResponseBytes?: number;
  maxConcurrentDeliveries?: number;
  maxQueuedDeliveries?: number;
  now?: () => number;
  dnsLookup?: WebhookDnsLookup;
}

export interface BuildWebhookPayloadOptions {
  workspaceName?: string;
  secret?: string;
  timestampSec: string;
  isTest?: boolean;
  eventType?: 'alert.created' | 'webhook.test' | 'digest.sent';
  digest?: WorkspaceDigest;
}

interface DeliveryOutcome {
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  error?: string;
  skipped?: boolean;
}

interface QueuedDeliveryJob {
  targetId: string;
  targetVersion: string;
  workspaceId: string;
  alert: Alert;
  workspaceName?: string;
}

const DISCORD_SEVERITY_COLORS: Readonly<Record<AlertSeverity, number>> = {
  critical: 0xdc2626,
  error: 0xef4444,
  warning: 0xf59e0b,
  info: 0x3b82f6,
};

/**
 * Computes the standard 24hours HMAC-SHA256 webhook signature header value:
 * `sha256=<hex(HMAC-SHA256(secret, "${timestampSec}.${rawBody}"))>`
 */
export function computeWebhookSignature(
  secret: string,
  timestampSec: string,
  rawBody: string,
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`, 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
}

/**
 * Computes the official Feishu / Lark custom bot signature:
 * `base64(HMAC-SHA256(key="${timestampSec}\n${secret}", data=""))`
 */
export function computeFeishuSignature(secret: string, timestampSec: string): string {
  return createHmac('sha256', `${timestampSec}\n${secret}`).digest('base64');
}

/**
 * Redacts signing secrets, provider token URL paths (Telegram/Slack/Discord/Feishu),
 * and embedded credentials before logging or persisting delivery errors.
 */
export function redactWebhookError(raw: unknown, secret?: string): string {
  const text =
    raw instanceof Error
      ? raw.message || raw.name
      : typeof raw === 'string'
        ? raw
        : String(raw ?? 'Delivery failed');
  let cleaned = maskSensitiveWebhookUrl(text);
  if (secret && secret.length > 0) {
    cleaned = cleaned.split(secret).join('<redacted>');
  }
  // eslint-disable-next-line no-control-regex
  cleaned = cleaned.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  if (!cleaned) return 'Delivery failed';
  return cleaned.length > MAX_ERROR_LENGTH
    ? `${cleaned.slice(0, MAX_ERROR_LENGTH - 3)}...`
    : cleaned;
}

/**
 * Inspects HTTP 2xx JSON responses for Feishu / Telegram business-level rejections
 * (e.g. Feishu non-zero `code` / `StatusCode` or Telegram `ok: false`).
 */
function inspectTemplateBusinessRejection(
  template: WebhookTemplate,
  rawBody: string,
  secret?: string,
): string | undefined {
  if (template !== 'feishu' && template !== 'telegram') return undefined;
  const trimmed = rawBody.trim();
  if (!trimmed || !trimmed.startsWith('{')) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;

  if (template === 'feishu') {
    if (typeof obj.code === 'number' && Number.isFinite(obj.code) && obj.code !== 0) {
      const msg =
        typeof obj.msg === 'string' && obj.msg.trim()
          ? obj.msg.trim()
          : typeof obj.message === 'string' && obj.message.trim()
            ? obj.message.trim()
            : '';
      return redactWebhookError(
        msg ? `Feishu rejected delivery (code ${obj.code}): ${msg}` : `Feishu rejected delivery (code ${obj.code})`,
        secret,
      );
    }
    if (
      typeof obj.StatusCode === 'number' &&
      Number.isFinite(obj.StatusCode) &&
      obj.StatusCode !== 0
    ) {
      const msg =
        typeof obj.StatusMessage === 'string' && obj.StatusMessage.trim()
          ? obj.StatusMessage.trim()
          : typeof obj.msg === 'string' && obj.msg.trim()
            ? obj.msg.trim()
            : '';
      return redactWebhookError(
        msg
          ? `Feishu rejected delivery (StatusCode ${obj.StatusCode}): ${msg}`
          : `Feishu rejected delivery (StatusCode ${obj.StatusCode})`,
        secret,
      );
    }
  }

  if (template === 'telegram' && obj.ok === false) {
    const code =
      typeof obj.error_code === 'number' && Number.isFinite(obj.error_code)
        ? obj.error_code
        : undefined;
    const desc =
      typeof obj.description === 'string' && obj.description.trim() ? obj.description.trim() : '';
    const prefix =
      code !== undefined
        ? `Telegram rejected delivery (error ${code})`
        : 'Telegram rejected delivery';
    return redactWebhookError(desc ? `${prefix}: ${desc}` : prefix, secret);
  }

  return undefined;
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 3))}...`;
}

function formatAlertSummaryText(
  alert: Alert,
  workspaceName?: string,
  isTest = false,
  eventType?: 'alert.created' | 'webhook.test' | 'digest.sent',
): string {
  const severityTag = alert.severity.toUpperCase();
  const prefix =
    eventType === 'digest.sent'
      ? '[24hours][DIGEST]'
      : isTest
        ? '[24hours][TEST]'
        : `[24hours][${severityTag}]`;
  const lines = [`${prefix} ${alert.title}`];
  const metaParts: string[] = [];
  if (workspaceName) metaParts.push(`Workspace: ${workspaceName}`);
  if (eventType !== 'digest.sent') {
    metaParts.push(`Kind: ${alert.kind}`);
  }
  if (alert.taskId) metaParts.push(`Task: ${alert.taskId}`);
  if (alert.paneId) metaParts.push(`Pane: ${alert.paneId}`);
  if (metaParts.length > 0) {
    lines.push(metaParts.join(' | '));
  }
  if (alert.message) {
    lines.push(alert.message);
  }
  return truncateText(lines.join('\n'), 3500);
}

/**
 * Builds the outbound JSON payload for any of the 5 supported webhook templates.
 */
export function buildWebhookPayload(
  target: WebhookTarget,
  alert: Alert,
  opts: BuildWebhookPayloadOptions,
): Record<string, unknown> {
  const { workspaceName, secret, timestampSec, isTest = false, eventType, digest } = opts;
  const resolvedEventType = eventType ?? (isTest ? 'webhook.test' : 'alert.created');
  const summaryText = formatAlertSummaryText(alert, workspaceName, isTest, resolvedEventType);

  switch (target.template) {
    case 'slack': {
      const fields: Array<{ type: 'mrkdwn'; text: string }> = [
        { type: 'mrkdwn', text: `*Severity*\n\`${alert.severity}\`` },
        { type: 'mrkdwn', text: `*Kind*\n\`${alert.kind}\`` },
      ];
      if (workspaceName) {
        fields.push({ type: 'mrkdwn', text: `*Workspace*\n${workspaceName}` });
      }
      if (alert.taskId) {
        fields.push({ type: 'mrkdwn', text: `*Task*\n\`${alert.taskId}\`` });
      }
      return {
        text: summaryText,
        blocks: [
          {
            type: 'header',
            text: {
              type: 'plain_text',
              text: truncateText(
                isTest ? `[TEST] ${alert.title}` : `[${alert.severity.toUpperCase()}] ${alert.title}`,
                150,
              ),
              emoji: true,
            },
          },
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: truncateText(alert.message || alert.title, 2500),
            },
            fields,
          },
          {
            type: 'context',
            elements: [
              {
                type: 'mrkdwn',
                text: `24hours • \`${alert.id}\` • ${alert.createdAt}`,
              },
            ],
          },
        ],
      };
    }

    case 'discord': {
      const fields: Array<{ name: string; value: string; inline: boolean }> = [
        { name: 'Severity', value: alert.severity, inline: true },
        { name: 'Kind', value: alert.kind, inline: true },
      ];
      if (workspaceName) {
        fields.push({ name: 'Workspace', value: truncateText(workspaceName, 256), inline: true });
      }
      if (alert.taskId) {
        fields.push({ name: 'Task', value: alert.taskId, inline: true });
      }
      return {
        content: truncateText(summaryText, 1900),
        embeds: [
          {
            title: truncateText(alert.title, 256),
            description: truncateText(alert.message || alert.title, 2000),
            color: DISCORD_SEVERITY_COLORS[alert.severity] ?? DISCORD_SEVERITY_COLORS.info,
            fields,
            footer: { text: `24hours • ${alert.id}` },
            timestamp: alert.createdAt,
          },
        ],
      };
    }

    case 'feishu': {
      const payload: Record<string, unknown> = {
        msg_type: 'text',
        content: {
          text: summaryText,
        },
      };
      if (secret && secret.length > 0) {
        payload.timestamp = timestampSec;
        payload.sign = computeFeishuSignature(secret, timestampSec);
      }
      return payload;
    }

    case 'telegram': {
      return {
        chat_id: target.chatId ?? '',
        text: summaryText,
        disable_web_page_preview: true,
      };
    }

    case 'generic':
    default: {
      if (resolvedEventType === 'digest.sent' && digest) {
        return {
          event: 'digest.sent',
          test: false,
          timestamp: digest.generatedAt,
          workspace: {
            id: digest.workspaceId,
            name: digest.workspaceName,
          },
          digest,
        };
      }
      return {
        event: isTest ? 'webhook.test' : 'alert.created',
        test: isTest,
        timestamp: alert.createdAt,
        workspace: {
          id: alert.workspaceId,
          ...(workspaceName ? { name: workspaceName } : {}),
        },
        alert: {
          id: alert.id,
          workspaceId: alert.workspaceId,
          kind: alert.kind,
          severity: alert.severity,
          title: alert.title,
          message: alert.message,
          ...(alert.paneId ? { paneId: alert.paneId } : {}),
          ...(alert.taskId ? { taskId: alert.taskId } : {}),
          ...(alert.patrolId ? { patrolId: alert.patrolId } : {}),
          ...(alert.fingerprint ? { fingerprint: alert.fingerprint } : {}),
          createdAt: alert.createdAt,
        },
      };
    }
  }
}

async function defaultDnsLookup(hostname: string): Promise<ResolvedDnsAddress[]> {
  const records = await dnsPromises.lookup(hostname, { all: true, verbatim: true });
  return records
    .filter((rec): rec is LookupAddress => Boolean(rec && typeof rec.address === 'string'))
    .map((rec) => ({
      address: rec.address,
      family: rec.family === 6 ? 6 : 4,
    }));
}

function buildBurstDedupKey(targetId: string, alert: Alert): string {
  if (alert.fingerprint) {
    return `burst:${targetId}:${alert.workspaceId}:${alert.kind}:fp:${alert.fingerprint}`;
  }
  return `burst:${targetId}:${alert.workspaceId}:${alert.kind}:${alert.paneId ?? ''}:${alert.taskId ?? ''}:${alert.patrolId ?? ''}:${alert.title}`;
}

export class WebhookNotifier {
  private readonly store: DaemonStore;
  private readonly timeoutMs: number;
  private readonly dedupWindowMs: number;
  private readonly alertIdDedupTtlMs: number;
  private readonly maxDedupEntries: number;
  private readonly maxResponseBytes: number;
  private readonly maxConcurrentDeliveries: number;
  private readonly maxQueuedDeliveries: number;
  private readonly now: () => number;
  private readonly dnsLookup: WebhookDnsLookup;

  private readonly dedupCache = new Map<string, number>();
  private readonly deliveryQueue: QueuedDeliveryJob[] = [];
  private readonly inFlightControllers = new Set<AbortController>();
  private readonly inFlightPromises = new Set<Promise<void>>();
  private activeDeliveries = 0;
  private stopped = false;

  constructor(options: WebhookNotifierOptions) {
    this.store = options.store;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
    this.dedupWindowMs = options.dedupWindowMs ?? DEFAULT_WEBHOOK_DEDUP_WINDOW_MS;
    this.alertIdDedupTtlMs = options.alertIdDedupTtlMs ?? DEFAULT_ALERT_ID_DEDUP_TTL_MS;
    this.maxDedupEntries = Math.max(2, options.maxDedupEntries ?? DEFAULT_MAX_DEDUP_ENTRIES);
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxConcurrentDeliveries = Math.max(
      1,
      options.maxConcurrentDeliveries ?? DEFAULT_MAX_CONCURRENT_DELIVERIES,
    );
    this.maxQueuedDeliveries = Math.max(
      0,
      options.maxQueuedDeliveries ?? DEFAULT_MAX_QUEUED_DELIVERIES,
    );
    this.now = options.now ?? (() => Date.now());
    this.dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  }

  /**
   * Fire-and-forget alert notification entrypoint hooked into `broadcastAlert`.
   * Never throws, never blocks the caller, respects concurrency & queue bounds,
   * and never creates secondary alerts.
   */
  notifyAlert(workspaceId: string, alert: Alert): void {
    if (this.stopped) return;
    let targets: WebhookTargetWithSecret[];
    let workspaceName: string | undefined;
    try {
      targets = this.store.listEnabledWebhookTargetsForWorkspace(workspaceId);
      if (targets.length === 0) return;
      workspaceName = this.store.getWorkspace(workspaceId)?.name;
    } catch {
      return;
    }

    for (const entry of targets) {
      const { target } = entry;
      if (target.alertKinds.length > 0 && !target.alertKinds.includes(alert.kind)) {
        continue;
      }
      // Drop excess background alert deliveries safely when both concurrency and queue are saturated.
      if (
        this.activeDeliveries >= this.maxConcurrentDeliveries &&
        this.deliveryQueue.length >= this.maxQueuedDeliveries
      ) {
        continue;
      }
      if (this.shouldSuppressDuplicate(target.id, alert)) {
        continue;
      }
      const job: QueuedDeliveryJob = {
        targetId: target.id,
        targetVersion: target.updatedAt,
        workspaceId,
        alert,
        workspaceName,
      };
      if (this.activeDeliveries < this.maxConcurrentDeliveries) {
        this.startDeliveryJob(job);
      } else if (this.deliveryQueue.length < this.maxQueuedDeliveries) {
        this.deliveryQueue.push(job);
      }
    }
  }

  /**
   * Sends a synchronous-awaitable synthetic test notification for `POST /api/webhooks/:id/test`.
   * Bypasses deduplication and background queue so operators get immediate diagnostic feedback.
   */
  async testWebhook(webhookId: string): Promise<TestWebhookResponse | undefined> {
    if (this.stopped) {
      return { ok: false, latencyMs: 0, error: 'Daemon is shutting down.' };
    }
    const entry = this.store.getWebhookTargetWithSecret(webhookId);
    if (!entry) return undefined;

    const workspaceName = entry.target.workspaceId
      ? this.store.getWorkspace(entry.target.workspaceId)?.name
      : undefined;
    const nowIso = new Date(this.now()).toISOString();
    const sampleAlert: Alert = {
      id: newId('test'),
      workspaceId: entry.target.workspaceId ?? 'global',
      kind: entry.target.alertKinds[0] ?? 'patrol_triggered',
      severity: 'info',
      title: '24hours Test Notification',
      message: `Test webhook delivery for "${entry.target.name}".`,
      acknowledged: false,
      createdAt: nowIso,
    };

    const outcome = await this.deliverOnce(entry, sampleAlert, {
      workspaceName,
      isTest: true,
    });
    const updatedWebhook = this.safeRecordResult(entry.target, outcome);

    return {
      ok: outcome.ok,
      ...(outcome.statusCode !== undefined ? { statusCode: outcome.statusCode } : {}),
      latencyMs: outcome.latencyMs,
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(updatedWebhook ? { webhook: updatedWebhook } : {}),
    };
  }

  /**
   * Delivers a workspace Morning Digest summary to all enabled workspace/global webhooks
   * (or an optional allowlist of `webhookIds`), reusing the full SSRF, DNS-pinning,
   * HMAC/Feishu signing, timeout, and error-redaction pipeline.
   */
  async sendDigest(
    workspaceId: string,
    digest: WorkspaceDigest,
    options?: { webhookIds?: readonly string[] },
  ): Promise<SendWorkspaceDigestResponse> {
    if (this.stopped) {
      return {
        ok: false,
        attempted: 0,
        succeeded: 0,
        failed: 0,
        deliveries: [],
        digest,
      };
    }

    const enabledTargets = this.store.listEnabledWebhookTargetsForWorkspace(workspaceId);
    const idFilter =
      options?.webhookIds && options.webhookIds.length > 0
        ? new Set(options.webhookIds)
        : null;
    const selectedTargets = idFilter
      ? enabledTargets.filter((entry) => idFilter.has(entry.target.id))
      : enabledTargets;

    const digestAlert: Alert = {
      id: newId('dig'),
      workspaceId: digest.workspaceId,
      kind: 'patrol_triggered',
      severity: digest.unacknowledgedAlertCount > 0 ? 'warning' : 'info',
      title: `Morning Digest — ${digest.workspaceName} (${digest.sinceHours}h)`,
      message: digest.markdown,
      acknowledged: false,
      createdAt: digest.generatedAt,
    };

    const deliveries = await Promise.all(
      selectedTargets.map(async (entry): Promise<DigestWebhookDeliveryResult> => {
        const outcome = await this.deliverOnce(entry, digestAlert, {
          workspaceName: digest.workspaceName,
          isTest: false,
          workspaceId,
          eventType: 'digest.sent',
          digest,
        });
        if (!outcome.skipped) {
          this.safeRecordResult(entry.target, outcome);
        }
        return {
          webhookId: entry.target.id,
          webhookName: entry.target.name,
          template: entry.target.template,
          ok: outcome.ok,
          ...(outcome.statusCode !== undefined ? { statusCode: outcome.statusCode } : {}),
          latencyMs: outcome.latencyMs,
          ...(outcome.error
            ? { error: outcome.error }
            : outcome.skipped
              ? { error: 'Webhook target was disabled or modified during delivery.' }
              : {}),
        };
      }),
    );

    const attempted = deliveries.length;
    const succeeded = deliveries.filter((d) => d.ok).length;
    const failed = attempted - succeeded;

    return {
      ok: attempted > 0 && failed === 0,
      attempted,
      succeeded,
      failed,
      deliveries,
      digest,
    };
  }

  clearTarget(targetId: string): void {
    const alertPrefix = `alert:${targetId}:`;
    const burstPrefix = `burst:${targetId}:`;
    for (const key of this.dedupCache.keys()) {
      if (key.startsWith(alertPrefix) || key.startsWith(burstPrefix)) {
        this.dedupCache.delete(key);
      }
    }
    for (let i = this.deliveryQueue.length - 1; i >= 0; i -= 1) {
      if (this.deliveryQueue[i]?.targetId === targetId) {
        this.deliveryQueue.splice(i, 1);
      }
    }
  }

  async flush(): Promise<void> {
    while (!this.stopped && (this.inFlightPromises.size > 0 || this.deliveryQueue.length > 0)) {
      if (this.inFlightPromises.size === 0 && this.deliveryQueue.length > 0) {
        this.drainQueue();
      }
      if (this.inFlightPromises.size === 0) break;
      await Promise.allSettled([...this.inFlightPromises]);
    }
  }

  stop(): void {
    this.stopped = true;
    this.deliveryQueue.length = 0;
    for (const controller of [...this.inFlightControllers]) {
      try {
        controller.abort();
      } catch {
        // ignore abort errors
      }
    }
    this.inFlightControllers.clear();
    this.dedupCache.clear();
  }

  private startDeliveryJob(job: QueuedDeliveryJob): void {
    if (this.stopped) return;
    this.activeDeliveries += 1;

    const promise = this.executeQueuedDelivery(job)
      .catch(() => {
        // Never allow unhandled rejections from background webhook delivery
      })
      .finally(() => {
        this.activeDeliveries = Math.max(0, this.activeDeliveries - 1);
        this.inFlightPromises.delete(promise);
        this.drainQueue();
      });
    this.inFlightPromises.add(promise);
  }

  private drainQueue(): void {
    while (
      !this.stopped &&
      this.activeDeliveries < this.maxConcurrentDeliveries &&
      this.deliveryQueue.length > 0
    ) {
      const next = this.deliveryQueue.shift();
      if (!next) break;
      this.startDeliveryJob(next);
    }
  }

  private loadActiveTargetForAlert(
    targetId: string,
    workspaceId: string,
    alert: Alert,
  ): WebhookTargetWithSecret | undefined {
    if (this.stopped) return undefined;
    try {
      const live = this.store.getWebhookTargetWithSecret(targetId);
      if (!live || !live.target.enabled) return undefined;
      if (live.target.workspaceId && live.target.workspaceId !== workspaceId) return undefined;
      if (live.target.alertKinds.length > 0 && !live.target.alertKinds.includes(alert.kind)) {
        return undefined;
      }
      return live;
    } catch {
      return undefined;
    }
  }

  private async executeQueuedDelivery(job: QueuedDeliveryJob): Promise<void> {
    const live = this.loadActiveTargetForAlert(job.targetId, job.workspaceId, job.alert);
    if (!live || live.target.updatedAt !== job.targetVersion) return;

    const outcome = await this.deliverOnce(live, job.alert, {
      workspaceName: job.workspaceName,
      isTest: false,
      workspaceId: job.workspaceId,
    });
    if (!outcome.skipped) {
      this.safeRecordResult(live.target, outcome);
    }
  }

  private pruneDedupCache(nowMs: number, maxEntries = this.maxDedupEntries): void {
    for (const [key, expiresAt] of this.dedupCache.entries()) {
      if (expiresAt <= nowMs) {
        this.dedupCache.delete(key);
      }
    }
    const targetLimit = Math.max(0, maxEntries);
    while (this.dedupCache.size > targetLimit) {
      const oldestKey = this.dedupCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.dedupCache.delete(oldestKey);
    }
  }

  private shouldSuppressDuplicate(targetId: string, alert: Alert): boolean {
    const nowMs = this.now();
    if (this.dedupCache.size >= Math.floor(this.maxDedupEntries / 2)) {
      this.pruneDedupCache(nowMs);
    }

    const alertKey = `alert:${targetId}:${alert.id}`;
    const alertExpiry = this.dedupCache.get(alertKey);
    if (alertExpiry !== undefined && alertExpiry > nowMs) {
      return true;
    }

    const burstKey = buildBurstDedupKey(targetId, alert);
    const burstExpiry = this.dedupCache.get(burstKey);
    if (burstExpiry !== undefined && burstExpiry > nowMs) {
      return true;
    }

    const slotsNeeded = this.dedupWindowMs > 0 ? 2 : 1;
    if (this.dedupCache.size + slotsNeeded > this.maxDedupEntries) {
      this.pruneDedupCache(nowMs, this.maxDedupEntries - slotsNeeded);
    }
    this.dedupCache.set(alertKey, nowMs + this.alertIdDedupTtlMs);
    if (this.dedupWindowMs > 0) {
      this.dedupCache.set(burstKey, nowMs + this.dedupWindowMs);
    }
    return false;
  }

  private safeRecordResult(
    target: WebhookTarget,
    outcome: DeliveryOutcome,
  ): WebhookTarget | undefined {
    if (this.stopped) return undefined;
    try {
      if (this.store.getWebhookTarget(target.id)?.updatedAt !== target.updatedAt) return undefined;
      return this.store.recordWebhookDeliveryResult(target.id, {
        ok: outcome.ok,
        statusCode: outcome.statusCode,
        error: outcome.error,
        deliveredAt: new Date(this.now()).toISOString(),
      });
    } catch {
      return undefined;
    }
  }

  private async resolvePinnedAddress(
    parsedUrl: URL,
    allowPrivateHost: boolean,
    signal: AbortSignal,
  ): Promise<ResolvedDnsAddress> {
    const rawHost = parsedUrl.hostname.replace(/^\[|\]$/g, '');
    const ipFamily = isIP(rawHost);
    if (ipFamily === 4 || ipFamily === 6) {
      if (!allowPrivateHost && isPrivateOrLocalIp(rawHost)) {
        throw new Error('Blocked private, loopback, link-local, or metadata IP address.');
      }
      return { address: rawHost, family: ipFamily };
    }

    if (!allowPrivateHost && isPrivateOrLocalHost(rawHost)) {
      throw new Error('Blocked private, loopback, link-local, or metadata hostname.');
    }

    const records = await new Promise<ResolvedDnsAddress[]>((resolveLookup, rejectLookup) => {
      if (signal.aborted) {
        rejectLookup(new Error('Webhook request aborted during DNS lookup.'));
        return;
      }
      const onAbort = () => {
        rejectLookup(new Error('Webhook request aborted during DNS lookup.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      this.dnsLookup(rawHost).then(
        (res) => {
          signal.removeEventListener('abort', onAbort);
          resolveLookup(res);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          rejectLookup(err);
        },
      );
    });

    if (!Array.isArray(records) || records.length === 0) {
      throw new Error('DNS lookup returned no IP addresses.');
    }

    if (!allowPrivateHost) {
      for (const rec of records) {
        if (isPrivateOrLocalIp(rec.address)) {
          throw new Error(
            'Blocked private, loopback, link-local, or metadata IP resolved via DNS.',
          );
        }
      }
    }

    return records[0]!;
  }

  private async deliverOnce(
    entry: WebhookTargetWithSecret,
    alert: Alert,
    opts: {
      workspaceName?: string;
      isTest: boolean;
      workspaceId?: string;
      eventType?: 'alert.created' | 'webhook.test' | 'digest.sent';
      digest?: WorkspaceDigest;
    },
  ): Promise<DeliveryOutcome> {
    const startMs = this.now();
    const elapsedMs = () => Math.max(0, Math.round(this.now() - startMs));
    const { target, rawUrl, secret } = entry;

    if (this.stopped) {
      return { ok: false, latencyMs: 0, error: 'Daemon is shutting down.' };
    }

    const urlValidation = validateWebhookUrl(rawUrl, {
      allowPrivateHost: target.allowPrivateHost,
    });
    if (!urlValidation.ok) {
      return {
        ok: false,
        latencyMs: elapsedMs(),
        error: redactWebhookError(urlValidation.errors.join('; '), secret),
      };
    }
    const parsedUrl = urlValidation.data;

    const controller = new AbortController();
    this.inFlightControllers.add(controller);
    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    timeoutTimer.unref?.();

    try {
      const pinned = await this.resolvePinnedAddress(
        parsedUrl,
        target.allowPrivateHost,
        controller.signal,
      );

      // Re-verify target existence & enabled state right before opening the socket
      // in case it was disabled, deleted, or retargeted while waiting for DNS resolution.
      if (!opts.isTest) {
        if (opts.eventType === 'digest.sent') {
          const live = this.store.getWebhookTargetWithSecret(target.id);
          const wsMatch =
            !live?.target.workspaceId ||
            live.target.workspaceId === (opts.workspaceId ?? alert.workspaceId);
          if (!live || !live.target.enabled || !wsMatch || live.target.updatedAt !== target.updatedAt) {
            return { ok: false, latencyMs: elapsedMs(), skipped: true };
          }
        } else {
          const live = this.loadActiveTargetForAlert(
            target.id,
            opts.workspaceId ?? alert.workspaceId,
            alert,
          );
          if (!live || live.target.updatedAt !== target.updatedAt) {
            return { ok: false, latencyMs: elapsedMs(), skipped: true };
          }
        }
      }

      const resolvedEventType = opts.eventType ?? (opts.isTest ? 'webhook.test' : 'alert.created');
      const timestampSec = String(Math.floor(this.now() / 1000));
      const payload = buildWebhookPayload(target, alert, {
        workspaceName: opts.workspaceName,
        secret,
        timestampSec,
        isTest: opts.isTest,
        eventType: resolvedEventType,
        digest: opts.digest,
      });
      const rawBody = JSON.stringify(payload);
      const bodyBuffer = Buffer.from(rawBody, 'utf8');

      const headers: Record<string, string> = {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(bodyBuffer.byteLength),
        'User-Agent': `24hours-daemon/${APP_VERSION}`,
        'X-24hours-Event': resolvedEventType,
        'X-24hours-Delivery': newId('dlv'),
      };
      if (secret && secret.length > 0) {
        headers['X-24hours-Timestamp'] = timestampSec;
        headers['X-24hours-Signature-256'] = computeWebhookSignature(
          secret,
          timestampSec,
          rawBody,
        );
      }

      const rawHost = parsedUrl.hostname.replace(/^\[|\]$/g, '');
      const isHttps = parsedUrl.protocol === 'https:';
      const defaultPort = isHttps ? 443 : 80;
      const port = parsedUrl.port ? Number(parsedUrl.port) : defaultPort;
      const path = `${parsedUrl.pathname || '/'}${parsedUrl.search}`;

      const pinnedLookup = (
        _hostname: string,
        lookupOpts:
          | { all?: boolean }
          | ((
              err: NodeJS.ErrnoException | null,
              address?: string | LookupAddress[],
              family?: number,
            ) => void),
        cb?: (
          err: NodeJS.ErrnoException | null,
          address?: string | LookupAddress[],
          family?: number,
        ) => void,
      ) => {
        const callback = typeof lookupOpts === 'function' ? lookupOpts : cb!;
        const wantAll =
          typeof lookupOpts === 'object' && lookupOpts !== null && lookupOpts.all === true;
        if (wantAll) {
          callback(null, [{ address: pinned.address, family: pinned.family }]);
        } else {
          callback(null, pinned.address, pinned.family);
        }
      };

      const outcome = await new Promise<DeliveryOutcome>((resolveOutcome) => {
        let settled = false;
        const finish = (res: DeliveryOutcome) => {
          if (settled) return;
          settled = true;
          resolveOutcome(res);
        };

        let req: ClientRequest;
        const handleResponse = (res: IncomingMessage) => {
          const statusCode = res.statusCode ?? 0;

          // Explicitly block all 3xx redirects (equivalent to redirect: 'manual' treated as failure)
          if (statusCode >= 300 && statusCode < 400) {
            finish({
              ok: false,
              statusCode,
              latencyMs: elapsedMs(),
              error: `HTTP ${statusCode} redirect blocked (redirects are disabled).`,
            });
            res.destroy();
            return;
          }

          let bytesRead = 0;
          const shouldInspectJsonBody =
            statusCode >= 200 &&
            statusCode < 300 &&
            (target.template === 'feishu' || target.template === 'telegram');
          const bodyChunks: Buffer[] = [];

          const finishFromStatus = () => {
            if (statusCode >= 200 && statusCode < 300) {
              if (shouldInspectJsonBody && bodyChunks.length > 0) {
                const rawResponseText = Buffer.concat(bodyChunks).toString('utf8');
                const rejection = inspectTemplateBusinessRejection(
                  target.template,
                  rawResponseText,
                  secret,
                );
                if (rejection) {
                  finish({
                    ok: false,
                    statusCode,
                    latencyMs: elapsedMs(),
                    error: rejection,
                  });
                  return;
                }
              }
              finish({ ok: true, statusCode, latencyMs: elapsedMs() });
            } else {
              finish({
                ok: false,
                statusCode,
                latencyMs: elapsedMs(),
                error: `HTTP ${statusCode}`,
              });
            }
          };

          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            const remaining = this.maxResponseBytes - bytesRead;
            if (shouldInspectJsonBody && remaining > 0) {
              bodyChunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining));
            }
            bytesRead += chunk.length;
            if (bytesRead > this.maxResponseBytes && !settled) {
              finishFromStatus();
              res.destroy();
            }
          });
          res.on('end', () => {
            finishFromStatus();
          });
          res.on('close', () => {
            if (!settled) {
              finish({
                ok: false,
                statusCode: statusCode || undefined,
                latencyMs: elapsedMs(),
                error: timedOut
                  ? `Webhook request timed out after ${this.timeoutMs}ms.`
                  : 'Webhook response closed before completion.',
              });
            }
          });
          res.on('error', (err) => {
            if (!settled) {
              finish({
                ok: false,
                statusCode: statusCode || undefined,
                latencyMs: elapsedMs(),
                error: timedOut
                  ? `Webhook request timed out after ${this.timeoutMs}ms.`
                  : redactWebhookError(err, secret),
              });
            }
          });
        };

        try {
          if (isHttps) {
            req = httpsRequest(
              {
                agent: false,
                protocol: 'https:',
                hostname: rawHost,
                port,
                path,
                method: 'POST',
                headers,
                signal: controller.signal,
                lookup: pinnedLookup as never,
                ...(isIP(rawHost) === 0 ? { servername: rawHost } : {}),
              },
              handleResponse,
            );
          } else {
            req = httpRequest(
              {
                agent: false,
                protocol: 'http:',
                hostname: rawHost,
                port,
                path,
                method: 'POST',
                headers,
                signal: controller.signal,
                lookup: pinnedLookup as never,
              },
              handleResponse,
            );
          }
        } catch (err) {
          finish({
            ok: false,
            latencyMs: elapsedMs(),
            error: redactWebhookError(err, secret),
          });
          return;
        }

        req.on('error', (err) => {
          if (settled) return;
          if (timedOut) {
            finish({
              ok: false,
              latencyMs: elapsedMs(),
              error: `Webhook request timed out after ${this.timeoutMs}ms.`,
            });
            return;
          }
          if (this.stopped) {
            finish({
              ok: false,
              latencyMs: elapsedMs(),
              error: 'Webhook request aborted (daemon shutting down).',
            });
            return;
          }
          finish({
            ok: false,
            latencyMs: elapsedMs(),
            error: redactWebhookError(err, secret),
          });
        });

        req.end(bodyBuffer);
      });

      return outcome;
    } catch (err) {
      if (timedOut) {
        return {
          ok: false,
          latencyMs: elapsedMs(),
          error: `Webhook request timed out after ${this.timeoutMs}ms.`,
        };
      }
      if (this.stopped) {
        return {
          ok: false,
          latencyMs: elapsedMs(),
          error: 'Webhook request aborted (daemon shutting down).',
        };
      }
      return {
        ok: false,
        latencyMs: elapsedMs(),
        error: redactWebhookError(err, secret),
      };
    } finally {
      clearTimeout(timeoutTimer);
      this.inFlightControllers.delete(controller);
    }
  }
}
