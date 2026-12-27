/**
 * Core application constants for 24hours.
 *
 * Philosophy: Light-code, pane-native orchestration.
 * - Strictly 5-state Kanban (+ archived boolean)
 * - Persistent interactive PTY panes (no silent context wipes)
 * - Bounded review loop (default max 2 rounds -> automatic Advisor escalation)
 * - Human-typing shield (default 15s draft wait)
 * - Quiet-by-default patrols with output-hash dedup
 * - SHA-bound human merge gate (never auto-push)
 */

export const APP_NAME = '24hours' as const;
export const APP_VERSION = '0.1.1' as const;

export const DEFAULT_DAEMON_HOST = '127.0.0.1' as const;
export const DEFAULT_DAEMON_PORT = 24042 as const;
export const DEFAULT_DAEMON_URL = `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}` as const;
export const ADAPTER_MODELS_TTL_MS = 5 * 60_000;
export const ADAPTER_MODELS_FALLBACK_TTL_MS = 20_000;

/** Default human-typing shield duration in milliseconds (15 seconds). */
export const DEFAULT_DRAFT_WAIT_MS = 15_000 as const;

/** Default maximum dev <-> review rounds before automatic Advisor escalation. */
export const DEFAULT_MAX_REVIEW_ROUNDS = 2 as const;

/** Default inactivity watchdog threshold in milliseconds (10 minutes). */
export const DEFAULT_STALL_TIMEOUT_MS = 600_000 as const;

/** Default PTY dimensions and ring-buffer capacity. */
export const DEFAULT_PTY_COLS = 120 as const;
export const DEFAULT_PTY_ROWS = 36 as const;
export const MIN_PTY_DIMENSION = 2;
export const MAX_PTY_COLS = 500;
export const MAX_PTY_ROWS = 200;
export const DEFAULT_SCROLLBACK_LINES = 5_000 as const;

/** Default patrol dedup suppression window in seconds (10 minutes). */
export const DEFAULT_PATROL_DEDUP_SECONDS = 600 as const;
export const DEFAULT_PATROL_TIMEOUT_MS = 30_000 as const;
export const PATROL_RECENT_RUN_LIMIT = 50 as const;
export const PATROL_SEEN_LINES_LIMIT = 2_000 as const;
export const DEFAULT_VERIFY_TIMEOUT_MS = 300_000 as const;

/** Autonomous delivery Morning Digest time-window bounds (in hours). */
export const DEFAULT_DIGEST_SINCE_HOURS = 12 as const;
export const MIN_DIGEST_SINCE_HOURS = 0.25 as const;
export const MAX_DIGEST_SINCE_HOURS = 720 as const;

/** Worktree dependency pre-warming and setup command limits. */
export const MAX_WORKTREE_LINK_PATHS = 20 as const;
export const MAX_WORKTREE_LINK_PATH_LENGTH = 256 as const;
export const MAX_WORKTREE_SETUP_COMMAND_LENGTH = 2048 as const;
export const DEFAULT_WORKTREE_SETUP_TIMEOUT_MS = 120_000 as const;

/** Guarded Advisor idle auto-wake watchdog defaults and validation bounds. */
export const DEFAULT_ADVISOR_WATCHDOG_ENABLED = true as const;
export const DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS = 120 as const;
export const MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS = 30 as const;
export const MAX_ADVISOR_WATCHDOG_INTERVAL_SECONDS = 86_400 as const;
export const DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS = 600 as const;
export const MIN_ADVISOR_WATCHDOG_COOLDOWN_SECONDS = 60 as const;
export const MAX_ADVISOR_WATCHDOG_COOLDOWN_SECONDS = 86_400 as const;
export const DEFAULT_ADVISOR_WATCHDOG_SILENCE_MS = 60_000 as const;
export const DEFAULT_ADVISOR_WATCHDOG_MAX_INEFFECTIVE_WAKES = 3 as const;

/** OSC code used for structured pane status signaling (compatible with Herdr OSC 7501). */
export const OSC_STATUS_CODE = 7501 as const;

/**
 * Strictly 5-state Kanban columns.
 * Archived tasks are filtered via `task.archived: boolean`, never extra workflow columns.
 */
export const KANBAN_COLUMNS = ['inbox', 'active', 'review', 'ready', 'done'] as const;

export const KANBAN_COLUMN_META: Readonly<
  Record<
    (typeof KANBAN_COLUMNS)[number],
    { label: string; shortLabel: string; description: string }
  >
> = {
  inbox: {
    label: 'Inbox',
    shortLabel: 'Inbox',
    description: 'New tasks, patrol findings, or ideas awaiting pickup or approval.',
  },
  active: {
    label: 'Active',
    shortLabel: 'Active',
    description: 'Currently being worked on in an interactive dev pane.',
  },
  review: {
    label: 'Review',
    shortLabel: 'Review',
    description: 'Under independent review or Advisor escalation (max 2 rounds by default).',
  },
  ready: {
    label: 'Ready to Merge',
    shortLabel: 'Ready',
    description: 'Verified & reviewed; awaiting explicit SHA-bound human merge.',
  },
  done: {
    label: 'Done',
    shortLabel: 'Done',
    description: 'Merged or completed tasks (can be archived to keep the board clean).',
  },
} as const;

export const TASK_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
export const TASK_SOURCES = ['manual', 'patrol', 'webhook', 'cli', 'agent'] as const;

export const PANE_ROLES = ['dev', 'review', 'advisor', 'custom'] as const;
export const PANE_STATUSES = [
  'idle',
  'working',
  'waiting_input',
  'blocked',
  'done',
  'exited',
] as const;

export const STATUS_SIGNAL_SOURCES = [
  'osc',
  'hook',
  'pty_activity',
  'exit',
  'manual',
] as const;

export const PANE_PERMISSION_SCOPES = ['workspace-write', 'read-only', 'full'] as const;
// Local adapters that implement non-interactive team draft generation.
export const TEAM_DRAFT_GENERATOR_ADAPTER_IDS = ['claude', 'omp', 'pi'] as const;

export const PANE_DELIVERY_MODES = ['fail_if_stopped', 'queue_if_stopped', 'auto_start'] as const;
export const PANE_PROMPT_MODES = ['inherit', 'append', 'replace'] as const;
export const MAX_PROMPT_GUIDANCE_LENGTH = 16000;

export const HANDOFF_KINDS = [
  'assign',
  'review_request',
  'review_feedback',
  'review_approved',
  'advisor_report',
  'advisor_escalation',
  'advisor_guidance',
  'human_note',
  'patrol_wake',
] as const;

export const HANDOFF_DELIVERY_STATUSES = [
  'queued',
  'waiting_draft_shield',
  'waiting_idle',
  'unconfirmed',
  'delivered',
  'failed',
  'cancelled',
] as const;

export const PANE_WAITING_INPUT_ERROR_CODE = 'PANE_WAITING_INPUT' as const;
export const PANE_BLOCKED_ERROR_CODE = 'PANE_BLOCKED' as const;

export const DELIVERY_BLOCKED_ERROR_CODES = {
  WAITING_INPUT: PANE_WAITING_INPUT_ERROR_CODE,
  BLOCKED: PANE_BLOCKED_ERROR_CODE,
} as const;

export type DeliveryBlockedErrorCode =
  (typeof DELIVERY_BLOCKED_ERROR_CODES)[keyof typeof DELIVERY_BLOCKED_ERROR_CODES];

export const INSTALL_CONFLICT_ERROR_CODE = 'INSTALL_CONFLICT' as const;
export const INSTALL_SOURCE_UNAVAILABLE_ERROR_CODE = 'INSTALL_SOURCE_UNAVAILABLE' as const;

export const PR_EXPORT_FORBIDDEN_IN_PANE_ERROR_CODE = 'PR_EXPORT_FORBIDDEN_IN_PANE' as const;
export const GH_CLI_NOT_FOUND_ERROR_CODE = 'GH_CLI_NOT_FOUND' as const;
export const GH_AUTH_REQUIRED_ERROR_CODE = 'GH_AUTH_REQUIRED' as const;
export const MAX_PR_TITLE_LENGTH = 256 as const;
export const MAX_PR_BODY_LENGTH = 65_536 as const;
export const MAX_PR_URL_LENGTH = 2048 as const;
export const MAX_GIT_REMOTE_NAME_LENGTH = 128 as const;
export const MAX_GIT_BRANCH_NAME_LENGTH = 256 as const;

export const PATROL_KINDS = ['command', 'git_status', 'http_poll', 'issue_poll'] as const;
export const PATROL_DIFF_MODES = ['snapshot', 'new_lines'] as const;
export const PATROL_OUTCOMES = ['quiet', 'triggered', 'error', 'skipped'] as const;
export const PATROL_DRY_RUN_REASONS = [
  'empty_output',
  'unchanged_output',
  'dedup_window',
  'open_finding',
  'failure_streak',
  'changed_output',
  'probe_error',
  'already_running',
] as const;

export const ALERT_SEVERITIES = ['info', 'warning', 'error', 'critical'] as const;
export const ALERT_KINDS = [
  'pane_exited',
  'pane_stalled',
  'review_escalated',
  'patrol_triggered',
  'verify_failed',
  'merge_ready',
  'human_input_needed',
] as const;

export const WEBHOOK_TEMPLATES = ['generic', 'slack', 'discord', 'feishu', 'telegram'] as const;
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000 as const;
export const DEFAULT_WEBHOOK_DEDUP_WINDOW_MS = 30_000 as const;
export const MAX_WEBHOOK_TARGETS = 50 as const;
export const MAX_WEBHOOK_NAME_LENGTH = 120 as const;
export const MAX_WEBHOOK_URL_LENGTH = 2048 as const;
export const MAX_WEBHOOK_SECRET_LENGTH = 512 as const;
export const MAX_WEBHOOK_CHAT_ID_LENGTH = 128 as const;

export const MERGE_STRATEGIES = ['merge', 'squash', 'ff-only'] as const;

export const REVIEW_MODES = ['single', 'dual_consensus', 'advisor_synthesizes', 'adaptive'] as const;
export const TASK_REVIEW_SCOPES = ['direct', 'single', 'dual'] as const;
export const TASK_VERIFICATION_DECISIONS = ['required', 'not_required'] as const;
export const MERGE_AUTHORITIES = ['human', 'advisor', 'either'] as const;

export const DEFAULT_REVIEW_MODE = 'single' as const;
export const DEFAULT_MERGE_AUTHORITY = 'human' as const;

/** Default payload size caps for inline task diff responses. */
export const DEFAULT_DIFF_MAX_BYTES = 200 * 1024;
export const DEFAULT_DIFF_MAX_LINES = 3000 as const;

/** Maximum binary size accepted for remote/Web attachment uploads (25 MiB). */
export const MAX_ATTACHMENT_UPLOAD_BYTES = 25 * 1024 * 1024;

/** Default & maximum page size for workspace Git commits history queries. */
export const DEFAULT_GIT_COMMITS_LIMIT = 30 as const;
export const MAX_GIT_COMMITS_LIMIT = 100 as const;

/**
 * Env vars injected strictly into 24hours-managed PTY panes.
 * Scoped hooks MUST gate on these variables so global user CLI sessions stay untouched.
 */
export const HOOK_ENV_VARS = {
  DAEMON_URL: 'TWENTYFOUR_DAEMON_URL',
  WORKSPACE_ID: 'TWENTYFOUR_WORKSPACE_ID',
  PANE_ID: 'TWENTYFOUR_PANE_ID',
  PANE_ROLE: 'TWENTYFOUR_PANE_ROLE',
  HOOK_TOKEN: 'TWENTYFOUR_HOOK_TOKEN',
  WORKTREE_PATH: 'TWENTYFOUR_WORKTREE_PATH',
  BLOCK_PUSH: 'TWENTYFOUR_BLOCK_PUSH',
  BLOCK_GIT_PUSH: 'TWENTYFOUR_BLOCK_GIT_PUSH',
  REAL_GIT: 'TWENTYFOUR_REAL_GIT',
  PERMISSION_SCOPE: 'TWENTYFOUR_PERMISSION_SCOPE',
  ADAPTER_ID: 'TWENTYFOUR_ADAPTER_ID',
  AUTH_TOKEN: 'TWENTYFOUR_AUTH_TOKEN',
  TASK_ID: 'TWENTYFOUR_TASK_ID',
  BRANCH_NAME: 'TWENTYFOUR_BRANCH_NAME',
} as const;

/** Opt-in remote Web UI & session/ticket authentication constants. */
export const WEB_UI_DISABLED_ERROR_CODE = 'WEB_UI_DISABLED' as const;
export const WEB_UI_AUTH_REQUIRED_ERROR_CODE = 'WEB_UI_AUTH_REQUIRED' as const;
export const SESSION_COOKIE_NAME = '24h_session' as const;
export const WS_TICKET_SUBPROTOCOL_PREFIX = '24h-ws-ticket.' as const;
export const DEFAULT_WEB_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_WS_TICKET_TTL_MS = 30 * 1000;

/** DEC private mode 2004 Bracketed Paste enable/disable and paste framing markers. */
export const BRACKETED_PASTE_ENABLE = '\x1b[?2004h' as const;
export const BRACKETED_PASTE_DISABLE = '\x1b[?2004l' as const;
export const BRACKETED_PASTE_START = '\x1b[200~' as const;
export const BRACKETED_PASTE_END = '\x1b[201~' as const;

export const BRACKETED_PASTE = {
  ENABLE: BRACKETED_PASTE_ENABLE,
  DISABLE: BRACKETED_PASTE_DISABLE,
  START: BRACKETED_PASTE_START,
  END: BRACKETED_PASTE_END,
} as const;

/**
 * ECMA-48 / VT100 / xterm ANSI escape sequence matcher:
 * 1. OSC sequences (7-bit `ESC ]` and 8-bit `0x9D`) terminated by BEL, ST (`ESC \`), or 8-bit ST (`0x9C`)
 * 2. DCS / SOS / PM / APC string sequences (`ESC P`, `ESC X`, `ESC ^`, `ESC _`) terminated by ST or BEL
 * 3. CSI sequences (7-bit `ESC [` and 8-bit `0x9B`): SGR colors, cursor movement, private modes, paste markers
 * 4. 3+ byte ESC nF sequences (e.g. G0/G1 charset selection `ESC ( B`, `ESC # 8`)
 * 5. 2-byte ESC Fp/Fe/Fs sequences (e.g. `ESC 7`, `ESC 8`, `ESC =`, `ESC >`, `ESC M`, `ESC c`)
 *
 * Designed to run in linear time while preserving UTF-8 / CJK / emoji text and `\n` / `\r\n` newlines.
 */
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_PATTERN =
  /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|\x1b[PX^_][^\x07\x1b]*(?:\x1b\\|\x07)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]+[0-~]|\x1b[0-~]/g;

/**
 * Strips ANSI/VT terminal escape sequences (CSI, OSC, DCS/PM/APC/SOS, and ESC sequences)
 * without corrupting UTF-8/Chinese text or newlines.
 */
export function stripAnsi(input: string): string {
  if (!input) return '';
  return input.replace(ANSI_ESCAPE_PATTERN, '');
}

/** Namespace shared by the sign-in document and the workbench. */
export const WINDOW_DRAFT_PREFIX = '24hours:draft:v1:';
