import type {
  AlertSeverity,
  CliAdapterPreset,
  HandoffDeliveryStatus,
  HandoffKind,
  PanePermissionScope,
  PaneRole,
  PaneStatus,
  PatrolKind,
  PatrolOutcome,
  TaskPriority,
  TaskStatus,
} from '@24hours/shared';
import type { StatusDotTone } from '../components/ui/badge';
import type { StatusGlyphShape, StatusGlyphStyle } from '../components/ui/status-glyph';
import type { StatusTone } from '../components/ui/tone';
import type { TranslationKey } from '../i18n/en';
import { translate } from '../i18n/translate';
import type { Locale } from '../i18n/types';

export interface DetectedAdapter extends CliAdapterPreset {
  detected: boolean;
  binaryPath?: string;
  version?: string;
  capabilities: {
    hooks: boolean;
    osc: boolean;
    resume: boolean;
    readOnly: boolean;
  };
}

export interface AdapterBadge {
  id: 'hooks' | 'resume' | 'osc' | 'readOnly';
  label: string;
}

/**
 * Returns capability badges that genuinely belong to an individual CLI adapter.
 * Note: Git worktree isolation is a workspace-level capability available to all adapters,
 * so it is intentionally never shown as an adapter-specific badge.
 */
export function getAdapterBadges(
  adapter: Pick<DetectedAdapter, 'capabilities'>,
  locale: Locale = 'en',
): AdapterBadge[] {
  const badges: AdapterBadge[] = [];
  if (adapter.capabilities.hooks) {
    badges.push({
      id: 'hooks',
      label: translate(locale, 'fmt.adapterBadge.hooks'),
    });
  }
  if (adapter.capabilities.resume) {
    badges.push({
      id: 'resume',
      label: translate(locale, 'fmt.adapterBadge.resume'),
    });
  }
  if (adapter.capabilities.osc) {
    badges.push({
      id: 'osc',
      label: translate(locale, 'fmt.adapterBadge.osc'),
    });
  }
  if (adapter.capabilities.readOnly) {
    badges.push({
      id: 'readOnly',
      label: translate(locale, 'fmt.adapterBadge.readOnly'),
    });
  }
  return badges;
}

/**
 * Normalize adapter objects returned by GET /api/adapters so the UI handles both
 * scaffold presets and enriched CLI scanner responses seamlessly.
 */
export function normalizeAdapters(rawResponse: unknown): DetectedAdapter[] {
  if (!rawResponse || typeof rawResponse !== 'object') return [];
  const resp = rawResponse as Record<string, unknown>;
  const list = Array.isArray(resp.adapters) ? resp.adapters : [];
  const detectedMap =
    (resp.detected && typeof resp.detected === 'object'
      ? (resp.detected as Record<string, Record<string, unknown>>)
      : undefined) ??
    (resp.scan && typeof resp.scan === 'object'
      ? (resp.scan as Record<string, Record<string, unknown>>)
      : undefined);

  return list.map((item) => {
    const raw = item as CliAdapterPreset & Record<string, unknown>;
    const scanEntry = detectedMap?.[raw.id] ?? {};
    const detectedFlag =
      raw.detected ??
      raw.available ??
      raw.installed ??
      scanEntry.detected ??
      scanEntry.available ??
      scanEntry.installed;

    const detected =
      typeof detectedFlag === 'boolean' ? detectedFlag : raw.id === 'shell';

    const binaryPath =
      (raw.binaryPath as string | undefined) ??
      (raw.path as string | undefined) ??
      (raw.resolvedPath as string | undefined) ??
      (scanEntry.binaryPath as string | undefined) ??
      (scanEntry.path as string | undefined);

    const version =
      (raw.version as string | undefined) ??
      (scanEntry.version as string | undefined);

    const rawCaps = (raw.capabilities as Record<string, unknown> | undefined) ?? {};

    return {
      ...raw,
      detected,
      binaryPath,
      version,
      capabilities: {
        hooks:
          typeof rawCaps.hooks === 'boolean'
            ? rawCaps.hooks
            : Boolean(raw.supportsHooks),
        osc:
          typeof rawCaps.osc === 'boolean'
            ? rawCaps.osc
            : Boolean(raw.supportsOscStatus),
        resume:
          typeof rawCaps.resume === 'boolean'
            ? rawCaps.resume
            : Boolean(raw.resumeArgs && raw.resumeArgs.length > 0),
        readOnly:
          typeof rawCaps.readOnly === 'boolean'
            ? rawCaps.readOnly
            : Boolean(raw.readOnlyArgs && raw.readOnlyArgs.length > 0),
      },
    };
  });
}

// 角色是类别，不配颜色（D19）：页面用默认 neutral 的 Badge 显示 shortLabel
export const ROLE_META: Record<
  PaneRole,
  {
    label: string;
    shortLabel: string;
  }
> = {
  dev: { label: 'Dev', shortLabel: 'DEV' },
  review: { label: 'Review', shortLabel: 'REV' },
  advisor: { label: 'Advisor', shortLabel: 'ADV' },
  custom: { label: 'Custom', shortLabel: 'AUX' },
};

// 窗格状态的形状、配色只在这里定，各处写 <StatusGlyph {...paneStatusGlyph(status)} />。
// 只有工作中会转（spin）：等待输入、已阻塞靠形状和颜色区分，不再闪烁（动就表示在跑）。
export const PANE_STATUS_META: Record<
  PaneStatus,
  {
    label: string;
    tone: StatusDotTone;
    glyph: StatusGlyphShape;
    spin?: boolean;
  }
> = {
  working: {
    label: 'Working',
    tone: 'ok',
    glyph: 'running',
    spin: true,
  },
  idle: {
    label: 'Idle',
    tone: 'neutral',
    glyph: 'idle',
  },
  waiting_input: {
    label: 'Waiting Input',
    tone: 'warn',
    glyph: 'waiting',
  },
  blocked: {
    label: 'Blocked',
    tone: 'danger',
    glyph: 'blocked',
  },
  done: {
    label: 'Done',
    tone: 'ok',
    glyph: 'done',
  },
  exited: {
    label: 'Exited',
    tone: 'neutral',
    glyph: 'stopped',
  },
};

/** 窗格状态 → StatusGlyph 的形状、色调与转动；未知状态按已退出处理。 */
export function paneStatusGlyph(status: PaneStatus): StatusGlyphStyle {
  const meta = PANE_STATUS_META[status] ?? PANE_STATUS_META.exited;
  return { shape: meta.glyph, tone: meta.tone, spin: meta.spin };
}

// 优先级不是状态，不配颜色（D19）：页面用默认 neutral 的 Badge
export const PRIORITY_LABELS: Record<TaskPriority, string> = {
  urgent: 'Urgent',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  inbox: 'Inbox',
  active: 'In Progress',
  review: 'Review',
  ready: 'Ready to Merge',
  done: 'Done',
};

/** 任务状态的 tone：收件箱没有状态色，进行中 info，评审中 warn，可合并与已完成 ok。 */
export const TASK_STATUS_TONE: Record<TaskStatus, StatusDotTone> = {
  inbox: 'neutral',
  active: 'info',
  review: 'warn',
  ready: 'ok',
  done: 'ok',
};

/** 任务状态的形状（给 StatusGlyph）：看板列头、卡片眉行、详情抽屉共用。任务状态都是静态图形，不转。 */
export const TASK_STATUS_GLYPH: Record<TaskStatus, StatusGlyphShape> = {
  inbox: 'queued',
  active: 'running',
  review: 'review',
  ready: 'ready',
  done: 'done',
};

/** 任务状态 → StatusGlyph 的形状与色调。 */
export function taskStatusGlyph(status: TaskStatus): StatusGlyphStyle {
  return { shape: TASK_STATUS_GLYPH[status] ?? 'queued', tone: TASK_STATUS_TONE[status] ?? 'neutral' };
}

export const HANDOFF_KIND_LABELS: Record<HandoffKind, string> = {
  assign: 'Assign',
  review_request: 'Review Req',
  review_feedback: 'Feedback',
  review_approved: 'Approved',
  advisor_report: 'Advisor Report',
  advisor_escalation: 'Escalation',
  advisor_guidance: 'Advisor Note',
  human_note: 'Human Note',
  patrol_wake: 'Patrol Wake',
};

// 交接的投递状态：tone 给 Badge（<Badge tone={meta.tone}>）。只有被草稿保护拦住和投递失败是要人留意的状态
export const HANDOFF_DELIVERY_META: Record<HandoffDeliveryStatus, { label: string; tone: StatusDotTone }> = {
  queued: { label: 'Queued', tone: 'neutral' },
  waiting_draft_shield: { label: 'Draft Shield', tone: 'warn' },
  waiting_idle: { label: 'Waiting Idle', tone: 'neutral' },
  delivered: { label: 'Delivered', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

export const PATROL_KIND_LABELS: Record<PatrolKind, string> = {
  command: 'Command Check',
  http_poll: 'Endpoint Check',
  git_status: 'Git Status Monitor',
  issue_poll: 'Issue Check',
};

const PERMISSION_SCOPE_KEYS: Record<PanePermissionScope, TranslationKey> = {
  'read-only': 'fmt.permissionScope.readOnly',
  'workspace-write': 'fmt.permissionScope.workspaceWrite',
  full: 'fmt.permissionScope.fullAccess',
};

const ROLE_KEYS: Record<PaneRole, TranslationKey> = {
  dev: 'fmt.role.dev',
  review: 'fmt.role.review',
  advisor: 'fmt.role.advisor',
  custom: 'fmt.role.custom',
};

const PANE_STATUS_KEYS: Record<PaneStatus, TranslationKey> = {
  working: 'fmt.paneStatus.working',
  idle: 'fmt.paneStatus.idle',
  waiting_input: 'fmt.paneStatus.waiting_input',
  blocked: 'fmt.paneStatus.blocked',
  done: 'fmt.paneStatus.done',
  exited: 'fmt.paneStatus.exited',
};

const PRIORITY_KEYS: Record<TaskPriority, TranslationKey> = {
  urgent: 'fmt.priority.urgent',
  high: 'fmt.priority.high',
  medium: 'fmt.priority.medium',
  low: 'fmt.priority.low',
};

const TASK_STATUS_KEYS: Record<TaskStatus, TranslationKey> = {
  inbox: 'fmt.taskStatus.inbox',
  active: 'fmt.taskStatus.active',
  review: 'fmt.taskStatus.review',
  ready: 'fmt.taskStatus.ready',
  done: 'fmt.taskStatus.done',
};

const HANDOFF_KIND_KEYS: Record<HandoffKind, TranslationKey> = {
  assign: 'fmt.handoffKind.assign',
  review_request: 'fmt.handoffKind.review_request',
  review_feedback: 'fmt.handoffKind.review_feedback',
  review_approved: 'fmt.handoffKind.review_approved',
  advisor_report: 'fmt.handoffKind.advisor_report',
  advisor_escalation: 'fmt.handoffKind.advisor_escalation',
  advisor_guidance: 'fmt.handoffKind.advisor_guidance',
  human_note: 'fmt.handoffKind.human_note',
  patrol_wake: 'fmt.handoffKind.patrol_wake',
};

const HANDOFF_DELIVERY_KEYS: Record<HandoffDeliveryStatus, TranslationKey> = {
  queued: 'fmt.handoffDelivery.queued',
  waiting_draft_shield: 'fmt.handoffDelivery.waiting_draft_shield',
  waiting_idle: 'fmt.handoffDelivery.waiting_idle',
  delivered: 'fmt.handoffDelivery.delivered',
  failed: 'fmt.handoffDelivery.failed',
  cancelled: 'fmt.handoffDelivery.cancelled',
};

const PATROL_KIND_KEYS: Record<PatrolKind, TranslationKey> = {
  command: 'fmt.patrolKind.command',
  http_poll: 'fmt.patrolKind.http_poll',
  git_status: 'fmt.patrolKind.git_status',
  issue_poll: 'fmt.patrolKind.issue_poll',
};

export function getPermissionScopeLabel(
  scope: PanePermissionScope,
  locale: Locale = 'en',
): string {
  const key = PERMISSION_SCOPE_KEYS[scope];
  return key ? translate(locale, key) : String(scope);
}

export function getRoleLabel(role: PaneRole, locale: Locale = 'en'): string {
  const key = ROLE_KEYS[role];
  return key ? translate(locale, key) : (ROLE_META[role]?.label ?? String(role));
}

export function formatPaneWithRole(
  pane: { name: string; role: PaneRole },
  locale: Locale = 'en',
): string {
  const roleLabel = getRoleLabel(pane.role, locale);
  if (pane.name.trim().toLowerCase() === roleLabel.trim().toLowerCase()) {
    return pane.name;
  }
  return `${pane.name} (${roleLabel})`;
}

export function getPaneStatusLabel(status: PaneStatus, locale: Locale = 'en'): string {
  const key = PANE_STATUS_KEYS[status];
  return key ? translate(locale, key) : (PANE_STATUS_META[status]?.label ?? String(status));
}

export function getTaskStatusLabel(status: TaskStatus, locale: Locale = 'en'): string {
  const key = TASK_STATUS_KEYS[status];
  return key ? translate(locale, key) : (TASK_STATUS_LABELS[status] ?? String(status));
}

export function getPriorityLabel(priority: TaskPriority, locale: Locale = 'en'): string {
  const key = PRIORITY_KEYS[priority];
  return key ? translate(locale, key) : (PRIORITY_LABELS[priority] ?? String(priority));
}

export function getHandoffKindLabel(kind: HandoffKind, locale: Locale = 'en'): string {
  const key = HANDOFF_KIND_KEYS[kind];
  return key ? translate(locale, key) : (HANDOFF_KIND_LABELS[kind] ?? String(kind));
}

export function getHandoffDeliveryLabel(
  status: HandoffDeliveryStatus,
  locale: Locale = 'en',
): string {
  const key = HANDOFF_DELIVERY_KEYS[status];
  return key ? translate(locale, key) : (HANDOFF_DELIVERY_META[status]?.label ?? String(status));
}

export function getPatrolKindLabel(kind: PatrolKind, locale: Locale = 'en'): string {
  const key = PATROL_KIND_KEYS[kind];
  return key ? translate(locale, key) : (PATROL_KIND_LABELS[kind] ?? String(kind));
}

/** 巡检最近一次结果的文案与 tone（给 Badge 或 StatusDot）；还没运行过和跳过的没有状态色。 */
/** 巡检结果的 tone：静默是正常，已触发要留意，异常是错误；跳过和未运行没有状态色。 */
export function getPatrolOutcomeTone(outcome?: PatrolOutcome | string): StatusDotTone {
  switch (outcome) {
    case 'quiet':
      return 'ok';
    case 'triggered':
      return 'warn';
    case 'error':
      return 'danger';
    default:
      return 'neutral';
  }
}

const PATROL_OUTCOME_KEYS: Record<PatrolOutcome, TranslationKey> = {
  quiet: 'fmt.patrolOutcome.quiet',
  triggered: 'fmt.patrolOutcome.triggered',
  error: 'fmt.patrolOutcome.error',
  skipped: 'fmt.patrolOutcome.skipped',
};

export function getPatrolOutcomeMeta(
  outcome?: PatrolOutcome | string,
  locale: Locale = 'en',
): {
  label: string;
  tone: StatusDotTone;
} {
  const key = outcome ? PATROL_OUTCOME_KEYS[outcome as PatrolOutcome] : undefined;
  return {
    label: translate(locale, key ?? 'fmt.patrolOutcome.never'),
    tone: getPatrolOutcomeTone(outcome),
  };
}

/** 告警级别对应的状态色；error 和 critical 同为 danger，级别靠文字区分。 */
export const ALERT_SEVERITY_TONE: Record<AlertSeverity, StatusTone> = {
  info: 'info',
  warning: 'warn',
  error: 'danger',
  critical: 'danger',
};

export function formatRelativeTime(iso?: string, locale: Locale = 'en', nowMs: number = Date.now()): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const diffSec = Math.floor((nowMs - ms) / 1000);
  if (diffSec < 5) return translate(locale, 'fmt.time.justNow');
  if (diffSec < 60) return translate(locale, 'fmt.time.secondsAgo', { n: diffSec });
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return translate(locale, 'fmt.time.minutesAgo', { n: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return translate(locale, 'fmt.time.hoursAgo', { n: diffHr });
  const diffDay = Math.floor(diffHr / 24);
  return translate(locale, 'fmt.time.daysAgo', { n: diffDay });
}

export function formatInterval(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Formats elapsed time since `sinceMs` into compact minute/hour tokens (`1m`, `2h`) once >= 60s. */
const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * 运行时长：从 0s 起显示，42s → 3m 07s → 1h 05m → 2d 3h（docs/design-system.md「状态表达」）。
 * 没有起始时间时返回 null；页面上用 components/common/RuntimeDuration 每秒走字。
 */
export function formatRuntimeDuration(sinceMs: number | undefined, nowMs: number): string | null {
  if (!sinceMs) return null;
  const sec = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${pad2(sec % 60)}s`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ${pad2(min % 60)}m`;
  return `${Math.floor(hr / 24)}d ${hr % 24}h`;
}

export function shortSha(sha?: string): string {
  if (!sha) return '—';
  return sha.slice(0, 7);
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document === 'undefined' || !document.body) {
    return false;
  }
  const active = document.activeElement as
    | { focus?: (options?: FocusOptions) => void; isConnected?: boolean }
    | null;
  const previousActive = active && typeof active.focus === 'function' ? active : null;
  const el = document.createElement('textarea');
  el.value = text;
  el.setAttribute('readonly', '');
  el.setAttribute('aria-hidden', 'true');
  el.style.position = 'fixed';
  el.style.top = '-9999px';
  el.style.left = '-9999px';
  el.style.opacity = '0';
  document.body.appendChild(el);
  try {
    el.focus({ preventScroll: true });
    el.select();
    return typeof document.execCommand === 'function' ? Boolean(document.execCommand('copy')) : false;
  } catch {
    return false;
  } finally {
    document.body.removeChild(el);
    if (
      previousActive &&
      previousActive.isConnected !== false &&
      document.activeElement !== previousActive
    ) {
      previousActive.focus?.({ preventScroll: true });
    }
  }
}
