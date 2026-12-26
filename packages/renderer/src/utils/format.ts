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
  className: string;
}

const MONOCHROME_BADGE_CLASS =
  'border bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-subtle)]';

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
      className: MONOCHROME_BADGE_CLASS,
    });
  }
  if (adapter.capabilities.resume) {
    badges.push({
      id: 'resume',
      label: translate(locale, 'fmt.adapterBadge.resume'),
      className: MONOCHROME_BADGE_CLASS,
    });
  }
  if (adapter.capabilities.osc) {
    badges.push({
      id: 'osc',
      label: translate(locale, 'fmt.adapterBadge.osc'),
      className: MONOCHROME_BADGE_CLASS,
    });
  }
  if (adapter.capabilities.readOnly) {
    badges.push({
      id: 'readOnly',
      label: translate(locale, 'fmt.adapterBadge.readOnly'),
      className: MONOCHROME_BADGE_CLASS,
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

const ROLE_BADGE_CLASS =
  'bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-subtle)]';
const ROLE_PILL_ACTIVE_CLASS =
  'bg-[var(--bg-surface)] border-[var(--border-strong)] text-[var(--text-primary)] shadow-2xs';

export const ROLE_META: Record<
  PaneRole,
  {
    label: string;
    shortLabel: string;
    badgeClass: string;
    dotClass: string;
    borderAccent: string;
    pillActiveClass: string;
  }
> = {
  dev: {
    label: 'Dev',
    shortLabel: 'DEV',
    badgeClass: ROLE_BADGE_CLASS,
    dotClass: 'bg-[var(--text-muted)]',
    borderAccent: 'border-t-transparent',
    pillActiveClass: ROLE_PILL_ACTIVE_CLASS,
  },
  review: {
    label: 'Review',
    shortLabel: 'REV',
    badgeClass: ROLE_BADGE_CLASS,
    dotClass: 'bg-[var(--text-muted)]',
    borderAccent: 'border-t-transparent',
    pillActiveClass: ROLE_PILL_ACTIVE_CLASS,
  },
  advisor: {
    label: 'Advisor',
    shortLabel: 'ADV',
    badgeClass: ROLE_BADGE_CLASS,
    dotClass: 'bg-[var(--text-muted)]',
    borderAccent: 'border-t-transparent',
    pillActiveClass: ROLE_PILL_ACTIVE_CLASS,
  },
  custom: {
    label: 'Custom',
    shortLabel: 'AUX',
    badgeClass: ROLE_BADGE_CLASS,
    dotClass: 'bg-[var(--text-muted)]',
    borderAccent: 'border-t-transparent',
    pillActiveClass: ROLE_PILL_ACTIVE_CLASS,
  },
};

export const PANE_STATUS_META: Record<
  PaneStatus,
  {
    label: string;
    dotClass: string;
    textClass: string;
    animated?: boolean;
    pulse?: boolean;
  }
> = {
  working: {
    label: 'Working',
    dotClass: 'bg-emerald-500 status-pulse-working',
    textClass: 'text-emerald-700 dark:text-emerald-400',
    animated: true,
    pulse: true,
  },
  idle: {
    label: 'Idle',
    dotClass: 'bg-zinc-400 dark:bg-zinc-500',
    textClass: 'text-[var(--text-muted)]',
  },
  waiting_input: {
    label: 'Waiting Input',
    dotClass: 'bg-amber-500 animate-pulse',
    textClass: 'text-amber-600 dark:text-amber-400',
    animated: true,
    pulse: true,
  },
  blocked: {
    label: 'Blocked',
    dotClass: 'bg-rose-500 animate-pulse',
    textClass: 'text-rose-600 dark:text-rose-400',
    animated: true,
    pulse: true,
  },
  done: {
    label: 'Done',
    dotClass: 'bg-emerald-500/70',
    textClass: 'text-[var(--text-secondary)]',
  },
  exited: {
    label: 'Exited',
    dotClass: 'border border-zinc-400 dark:border-zinc-500 bg-transparent',
    textClass: 'text-[var(--text-muted)]',
  },
};

export const PRIORITY_META: Record<
  TaskPriority,
  { label: string; badgeClass: string; dotClass: string }
> = {
  urgent: {
    label: 'Urgent',
    badgeClass: 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/30',
    dotClass: 'bg-rose-500',
  },
  high: {
    label: 'High',
    badgeClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
    dotClass: 'bg-amber-500',
  },
  medium: {
    label: 'Medium',
    badgeClass: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/25',
    dotClass: 'bg-sky-500',
  },
  low: {
    label: 'Low',
    badgeClass: 'bg-zinc-500/12 text-zinc-600 dark:text-zinc-400 border-zinc-500/25',
    dotClass: 'bg-zinc-400',
  },
};

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  inbox: 'Inbox',
  active: 'In Progress',
  review: 'Review',
  ready: 'Ready to Merge',
  done: 'Done',
};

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

export const HANDOFF_DELIVERY_META: Record<
  HandoffDeliveryStatus,
  { label: string; className: string }
> = {
  queued: { label: 'Queued', className: MONOCHROME_BADGE_CLASS },
  unconfirmed: { label: 'Unconfirmed', className: 'border bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  waiting_draft_shield: {
    label: 'Draft Shield',
    className: 'border bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
  },
  waiting_idle: {
    label: 'Waiting Idle',
    className: MONOCHROME_BADGE_CLASS,
  },
  delivered: {
    label: 'Delivered',
    className: MONOCHROME_BADGE_CLASS,
  },
  failed: {
    label: 'Failed',
    className: 'border bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25',
  },
  cancelled: {
    label: 'Cancelled',
    className:
      'border bg-[var(--bg-elevated)] text-[var(--text-muted)] border-[var(--border-subtle)]',
  },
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
  unconfirmed: 'fmt.handoffDelivery.unconfirmed',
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
  return key ? translate(locale, key) : (PRIORITY_META[priority]?.label ?? String(priority));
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

export function getPatrolOutcomeMeta(
  outcome?: PatrolOutcome | string,
  locale: Locale = 'en',
): {
  label: string;
  className: string;
} {
  switch (outcome) {
    case 'quiet':
      return {
        label: translate(locale, 'fmt.patrolOutcome.quiet'),
        className:
          'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
      };
    case 'triggered':
      return {
        label: translate(locale, 'fmt.patrolOutcome.triggered'),
        className:
          'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/35',
      };
    case 'error':
      return {
        label: translate(locale, 'fmt.patrolOutcome.error'),
        className: 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35',
      };
    case 'skipped':
      return {
        label: translate(locale, 'fmt.patrolOutcome.skipped'),
        className: 'bg-zinc-500/12 text-zinc-600 dark:text-zinc-400 border-zinc-500/25',
      };
    default:
      return {
        label: translate(locale, 'fmt.patrolOutcome.never'),
        className: 'bg-zinc-500/10 text-zinc-500 border-zinc-500/20',
      };
  }
}

export const ALERT_SEVERITY_CLASSES: Record<AlertSeverity, string> = {
  info: 'bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/30',
  warning: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/30',
  error: 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/30',
  critical: 'bg-rose-600/20 text-rose-700 dark:text-rose-200 border-rose-500/50',
};

/**
 * Formats a local timestamp with explicit seconds and timezone abbreviation
 * so events occurring within the same minute are unambiguously distinguishable.
 */
export function formatExactTimestamp(
  iso: string,
  locale: Locale,
  timeZone?: string,
): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZoneName: 'short',
      ...(timeZone ? { timeZone } : {}),
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

export function formatRelativeTime(iso?: string, locale: Locale = 'en'): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const diffSec = Math.floor((Date.now() - ms) / 1000);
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
export function formatCompactDuration(sinceMs: number | undefined, nowMs: number): string | null {
  if (!sinceMs) return null;
  const elapsedSec = Math.floor((nowMs - sinceMs) / 1000);
  if (elapsedSec < 60) return null;
  const mins = Math.floor(elapsedSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h`;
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
