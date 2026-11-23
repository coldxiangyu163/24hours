import type {
  AlertSeverity,
  CliAdapterPreset,
  HandoffDeliveryStatus,
  HandoffKind,
  PaneRole,
  PaneStatus,
  PatrolKind,
  PatrolOutcome,
  TaskPriority,
  TaskStatus,
} from '@24hours/shared';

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

/**
 * Returns capability badges that genuinely belong to an individual CLI adapter.
 * Note: Git worktree isolation is a workspace-level capability available to all adapters,
 * so it is intentionally never shown as an adapter-specific badge.
 */
export function getAdapterBadges(
  adapter: Pick<DetectedAdapter, 'capabilities'>,
): AdapterBadge[] {
  const badges: AdapterBadge[] = [];
  if (adapter.capabilities.hooks) {
    badges.push({
      id: 'hooks',
      label: 'hooks',
      className: 'bg-cyan-500/12 text-cyan-700 dark:text-cyan-300',
    });
  }
  if (adapter.capabilities.resume) {
    badges.push({
      id: 'resume',
      label: 'resume',
      className: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300',
    });
  }
  if (adapter.capabilities.osc) {
    badges.push({
      id: 'osc',
      label: 'osc-7501',
      className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
    });
  }
  if (adapter.capabilities.readOnly) {
    badges.push({
      id: 'readOnly',
      label: 'read-only',
      className: 'bg-zinc-500/12 text-[var(--text-secondary)]',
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
    badgeClass:
      'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
    dotClass: 'bg-emerald-500',
    borderAccent: 'border-t-emerald-500/70',
    pillActiveClass:
      'bg-emerald-500/15 border-emerald-500/40 text-emerald-700 dark:text-emerald-200',
  },
  review: {
    label: 'Review',
    shortLabel: 'REV',
    badgeClass:
      'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/30',
    dotClass: 'bg-amber-500',
    borderAccent: 'border-t-amber-500/70',
    pillActiveClass:
      'bg-amber-500/15 border-amber-500/40 text-amber-700 dark:text-amber-200',
  },
  advisor: {
    label: 'Advisor',
    shortLabel: 'ADV',
    badgeClass:
      'bg-cyan-500/12 text-cyan-700 dark:text-cyan-300 border-cyan-500/30',
    dotClass: 'bg-cyan-500',
    borderAccent: 'border-t-cyan-500/70',
    pillActiveClass:
      'bg-cyan-500/15 border-cyan-500/40 text-cyan-700 dark:text-cyan-200',
  },
  custom: {
    label: 'Custom',
    shortLabel: 'AUX',
    badgeClass:
      'bg-slate-500/12 text-slate-700 dark:text-slate-300 border-slate-500/30',
    dotClass: 'bg-slate-400',
    borderAccent: 'border-t-slate-400/70',
    pillActiveClass:
      'bg-slate-500/15 border-slate-500/40 text-slate-700 dark:text-slate-200',
  },
};

export const PANE_STATUS_META: Record<
  PaneStatus,
  {
    label: string;
    dotClass: string;
    textClass: string;
    animated?: boolean;
  }
> = {
  working: {
    label: 'Working',
    dotClass: 'bg-emerald-400 status-pulse-working',
    textClass: 'text-emerald-600 dark:text-emerald-400',
    animated: true,
  },
  idle: {
    label: 'Idle',
    dotClass: 'bg-zinc-400 dark:bg-zinc-500',
    textClass: 'text-zinc-500 dark:text-zinc-400',
  },
  waiting_input: {
    label: 'Waiting Input',
    dotClass: 'bg-amber-400 animate-pulse',
    textClass: 'text-amber-600 dark:text-amber-400',
    animated: true,
  },
  blocked: {
    label: 'Blocked',
    dotClass: 'bg-rose-500 animate-pulse',
    textClass: 'text-rose-600 dark:text-rose-400',
    animated: true,
  },
  done: {
    label: 'Done',
    dotClass: 'bg-sky-400',
    textClass: 'text-sky-600 dark:text-sky-400',
  },
  exited: {
    label: 'Exited',
    dotClass: 'bg-zinc-400/50 ring-1 ring-zinc-500/60',
    textClass: 'text-zinc-500 dark:text-zinc-500',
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
  advisor_escalation: 'Escalation',
  advisor_guidance: 'Advisor Note',
  human_note: 'Human Note',
  patrol_wake: 'Patrol Wake',
};

export const HANDOFF_DELIVERY_META: Record<
  HandoffDeliveryStatus,
  { label: string; className: string }
> = {
  queued: { label: 'Queued', className: 'bg-zinc-500/15 text-zinc-500 dark:text-zinc-300' },
  waiting_draft_shield: {
    label: 'Draft Shield',
    className: 'bg-amber-500/15 text-amber-600 dark:text-amber-300',
  },
  waiting_idle: {
    label: 'Waiting Idle',
    className: 'bg-sky-500/15 text-sky-600 dark:text-sky-300',
  },
  delivered: {
    label: 'Delivered',
    className: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300',
  },
  failed: { label: 'Failed', className: 'bg-rose-500/15 text-rose-600 dark:text-rose-300' },
  cancelled: { label: 'Cancelled', className: 'bg-zinc-500/15 text-zinc-500' },
};

export const PATROL_KIND_LABELS: Record<PatrolKind, string> = {
  command: 'Command Probe',
  http_poll: 'HTTP Poll',
  git_status: 'Git / Watchdog',
  issue_poll: 'Issue Poller',
};

export function getPatrolOutcomeMeta(outcome?: PatrolOutcome | string): {
  label: string;
  className: string;
} {
  switch (outcome) {
    case 'quiet':
      return {
        label: 'quiet · 0 tokens',
        className:
          'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
      };
    case 'triggered':
      return {
        label: 'triggered · woke agent',
        className:
          'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/35',
      };
    case 'error':
      return {
        label: 'error',
        className: 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35',
      };
    case 'skipped':
      return {
        label: 'skipped · dedup',
        className: 'bg-zinc-500/12 text-zinc-600 dark:text-zinc-400 border-zinc-500/25',
      };
    default:
      return {
        label: 'never run',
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

export function formatRelativeTime(iso?: string): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < 5) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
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

export function shortSha(sha?: string): string {
  if (!sha) return '—';
  return sha.slice(0, 7);
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const el = document.createElement('textarea');
    el.value = text;
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    document.execCommand('copy');
    document.body.removeChild(el);
    return true;
  } catch {
    return false;
  }
}
