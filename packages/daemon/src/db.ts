import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AGENT_LANGUAGES,
  buildHandoffLanguageReminder,
  type PaneConfig,
  type ReviewVerdict,
  type TaskAttachment,
} from '@24hours/shared';
import {
  appendMissingAttachments,
  computeSynthesisKey,
  formatCollectedReviewsCandidates,
} from './handoffMessage.js';

export const LATEST_SCHEMA_VERSION = 35 as const;

export interface SchemaMigrationRecord {
  version: number;
  name: string;
  appliedAt: string;
}

export interface DaemonDatabase {
  db: DatabaseSync;
  dbPath: string;
  schemaVersion: number;
  close(): void;
}

interface SchemaMigration {
  version: number;
  name: string;
  up(db: DatabaseSync): void;
}

const BOOTSTRAP_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
`;

const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  worktree_base_dir TEXT,
  worktree_enabled INTEGER NOT NULL DEFAULT 1,
  block_git_push INTEGER NOT NULL DEFAULT 1,
  block_git_push_source TEXT NOT NULL DEFAULT 'default',
  worktree_link_paths_json TEXT NOT NULL DEFAULT '[]',
  worktree_setup_command TEXT,
  worktree_setup_command_source TEXT NOT NULL DEFAULT 'default',
  short_tmp_dir_enabled INTEGER NOT NULL DEFAULT 1,
  max_review_rounds INTEGER NOT NULL DEFAULT 2,
  agent_language TEXT NOT NULL DEFAULT 'auto',
  draft_wait_ms INTEGER NOT NULL DEFAULT 15000,
  stall_timeout_ms INTEGER NOT NULL DEFAULT 600000,
  advisor_watchdog_enabled INTEGER NOT NULL DEFAULT 1,
  advisor_watchdog_enabled_source TEXT NOT NULL DEFAULT 'default',
  advisor_watchdog_interval_seconds INTEGER NOT NULL DEFAULT 120,
  advisor_watchdog_cooldown_seconds INTEGER NOT NULL DEFAULT 600,
  verify_commands_json TEXT NOT NULL DEFAULT '[]',
  auto_start_panes INTEGER NOT NULL DEFAULT 0,
  last_task_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS panes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  adapter_id TEXT NOT NULL,
  command TEXT,
  args_json TEXT,
  model TEXT,
  cwd TEXT,
  env_json TEXT,
  system_prompt TEXT,
  permission_scope TEXT NOT NULL DEFAULT 'workspace-write',
  auto_restart INTEGER NOT NULL DEFAULT 1,
  persistent INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_panes_workspace ON panes(workspace_id, sort_order);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'inbox',
  priority TEXT NOT NULL DEFAULT 'medium',
  source TEXT NOT NULL DEFAULT 'manual',
  source_ref TEXT,
  labels_json TEXT NOT NULL DEFAULT '[]',
  archived INTEGER NOT NULL DEFAULT 0,
  assigned_pane_id TEXT,
  branch_name TEXT,
  worktree_path TEXT,
  review_round INTEGER NOT NULL DEFAULT 0,
  max_review_rounds INTEGER NOT NULL DEFAULT 2,
  verified_sha TEXT,
  reviewed_sha TEXT,
  merged_sha TEXT,
  last_verify_result_json TEXT,
  last_review_verdict_json TEXT,
  fingerprint TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_id, status, archived);
CREATE INDEX IF NOT EXISTS idx_tasks_fingerprint ON tasks(workspace_id, fingerprint);

CREATE TABLE IF NOT EXISTS task_events (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, created_at);

CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT,
  from_pane_id TEXT,
  from_role TEXT,
  to_pane_id TEXT NOT NULL,
  to_role TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  round INTEGER,
  synthesis_key TEXT,
  max_rounds INTEGER,
  escalated_to_advisor INTEGER NOT NULL DEFAULT 0,
  delivery_status TEXT NOT NULL DEFAULT 'queued',
  respect_draft_shield INTEGER NOT NULL DEFAULT 1,
  wait_for_idle INTEGER NOT NULL DEFAULT 0,
  delivered_at TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_handoffs_workspace ON handoffs(workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_handoffs_task ON handoffs(task_id, created_at);

CREATE TABLE IF NOT EXISTS patrols (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL DEFAULT 60,
  command TEXT,
  url TEXT,
  target_pane_id TEXT,
  create_task_on_trigger INTEGER NOT NULL DEFAULT 1,
  wake_pane_on_trigger INTEGER NOT NULL DEFAULT 1,
  prompt_template TEXT,
  dedup_window_seconds INTEGER NOT NULL DEFAULT 600,
  timeout_ms INTEGER,
  last_run_at TEXT,
  last_output_hash TEXT,
  last_outcome TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_patrols_workspace ON patrols(workspace_id);

CREATE TABLE IF NOT EXISTS patrol_runs (
  id TEXT PRIMARY KEY,
  patrol_id TEXT NOT NULL REFERENCES patrols(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL,
  output_hash TEXT,
  output_snippet TEXT,
  exit_code INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  triggered_task_id TEXT,
  triggered_handoff_id TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_patrol_runs_workspace ON patrol_runs(workspace_id, started_at);
CREATE INDEX IF NOT EXISTS idx_patrol_runs_patrol ON patrol_runs(patrol_id, started_at);

CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  pane_id TEXT,
  task_id TEXT,
  patrol_id TEXT,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  fingerprint TEXT,
  created_at TEXT NOT NULL,
  acknowledged_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_alerts_workspace ON alerts(workspace_id, acknowledged, created_at);
`;

function hasTable(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName) as { name?: unknown } | undefined;
  return Boolean(row?.name);
}

function hasColumn(db: DatabaseSync, tableName: string, columnName: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>;
  return rows.some((row) => String(row.name) === columnName);
}

function addColumnIfMissing(
  db: DatabaseSync,
  tableName: string,
  columnName: string,
  columnDef: string,
): void {
  if (!hasColumn(db, tableName, columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef};`);
  }
}

function migrateSynthesisKeys(db: DatabaseSync): void {
  if (!hasTable(db, 'handoffs')) return;
  addColumnIfMissing(db, 'handoffs', 'synthesis_key', 'TEXT');
  if (!hasColumn(db, 'tasks', 'review_verdicts_json') || !hasTable(db, 'panes')) return;

  const loadReceipts = db.prepare(`SELECT id, round, message, attachments_json FROM handoffs
    WHERE task_id = ? AND to_role = 'advisor' AND instr(message, '[Advisor Synthesis R' || round || '] ') > 0`);
  const loadPanes = db.prepare(`SELECT id, name FROM panes WHERE workspace_id = ? AND role = 'review'
    ORDER BY sort_order, created_at`);
  const bind = db.prepare('UPDATE handoffs SET synthesis_key = ? WHERE id = ?');
  const tasks = db.prepare(`SELECT id, workspace_id, review_verdicts_json FROM tasks
    WHERE json_valid(review_verdicts_json)`);

  const languageReminders = AGENT_LANGUAGES.map((lang) => buildHandoffLanguageReminder(lang));

  for (const task of tasks.iterate()) {
    const receipts = loadReceipts.all(task.id) as Array<{
      id: string;
      round: number;
      message: string;
      attachments_json: string;
    }>;
    if (!receipts.length) continue;
    const verdicts: ReviewVerdict[] = JSON.parse(String(task.review_verdicts_json));
    if (!Array.isArray(verdicts)) continue;
    const panes = loadPanes.all(task.workspace_id) as Array<Pick<PaneConfig, 'id' | 'name'>>;
    for (const round of new Set(receipts.map((r) => r.round))) {
      const bySha = new Map<string, Map<string, ReviewVerdict>>();
      for (const vote of verdicts) {
        if (vote?.round !== round) continue;
        const sha = vote.headSha ?? '';
        let votes = bySha.get(sha);
        if (!votes) {
          votes = new Map();
          bySha.set(sha, votes);
        }
        votes.set(vote.reviewerPaneId, vote);
      }
      const candidates = Array.from(bySha, ([sha, votes]) => ({
        texts: formatCollectedReviewsCandidates(panes, votes),
        key: computeSynthesisKey(round, sha, panes, votes),
      }));
      for (const receipt of receipts) {
        if (receipt.round !== round) continue;
        let body = receipt.message;
        const attachmentOffset = body.lastIndexOf('\n\n[Attachments (');
        if (attachmentOffset >= 0) {
          const text = body.slice(0, attachmentOffset);
          const attachments: TaskAttachment[] = JSON.parse(receipt.attachments_json);
          if (appendMissingAttachments(text, attachments) === body) body = text;
        }
        for (const reminder of languageReminders) {
          if (body.endsWith(`\n${reminder}`) || body.endsWith(` ${reminder}`)) {
            body = body.slice(0, body.length - reminder.length - 1);
            break;
          }
        }
        // Legacy messages used a space or a newline before the complete collected-verdicts section,
        // and pre-#31 receipts used the shorter tail sentence without the triage anchor.
        const matches = candidates.filter(({ texts }) =>
          texts.some((text) => body.endsWith(` ${text}`) || body.endsWith(`\n${text}`)),
        );
        if (matches.length === 1) bind.run(matches[0].key, receipt.id);
      }
    }
  }
}

const MIGRATIONS: readonly SchemaMigration[] = [
  {
    version: 1,
    name: 'initial_schema',
    up: (db) => {
      db.exec(SCHEMA_V1_SQL);
    },
  },
  {
    version: 2,
    name: 'wave1_trust_handoff_patrol_columns',
    up: (db) => {
      addColumnIfMissing(db, 'workspaces', 'repo_config_trusted', 'INTEGER NOT NULL DEFAULT 1');
      addColumnIfMissing(db, 'workspaces', 'untrusted_repo_config_json', 'TEXT');
      addColumnIfMissing(db, 'handoffs', 'delivery_error', 'TEXT');
      addColumnIfMissing(db, 'patrol_runs', 'exit_code', 'INTEGER');
      addColumnIfMissing(db, 'patrol_runs', 'error', 'TEXT');
    },
  },
  {
    version: 3,
    name: 'wave2_pane_tab_column',
    up: (db) => {
      addColumnIfMissing(db, 'panes', 'tab', 'TEXT');
    },
  },
  {
    version: 4,
    name: 'wave3_diff_dual_review_merge_authority_seq_conclusion',
    up: (db) => {
      if (hasTable(db, 'workspaces')) {
        addColumnIfMissing(db, 'workspaces', 'review_mode', `TEXT NOT NULL DEFAULT 'single'`);
        addColumnIfMissing(db, 'workspaces', 'merge_authority', `TEXT NOT NULL DEFAULT 'human'`);
      }
      if (hasTable(db, 'tasks')) {
        addColumnIfMissing(db, 'tasks', 'seq', 'INTEGER');
        addColumnIfMissing(db, 'tasks', 'conclusion', 'TEXT');
        addColumnIfMissing(db, 'tasks', 'review_verdicts_json', 'TEXT');

        // Idempotent per-workspace seq backfill for any existing tasks with seq IS NULL
        const wsRows = db
          .prepare('SELECT DISTINCT workspace_id FROM tasks WHERE seq IS NULL')
          .all() as Array<{ workspace_id?: unknown }>;

        const maxSeqStmt = db.prepare(
          'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM tasks WHERE workspace_id = ?',
        );
        const nullTasksStmt = db.prepare(
          `SELECT id FROM tasks
           WHERE workspace_id = ? AND seq IS NULL
           ORDER BY created_at ASC, id ASC`,
        );
        const updateSeqStmt = db.prepare('UPDATE tasks SET seq = ? WHERE id = ?');

        for (const wsRow of wsRows) {
          const wsId = String(wsRow.workspace_id);
          const maxRow = maxSeqStmt.get(wsId) as { max_seq?: unknown } | undefined;
          let nextSeq = Number(maxRow?.max_seq ?? 0);
          const taskRows = nullTasksStmt.all(wsId) as Array<{ id?: unknown }>;
          for (const taskRow of taskRows) {
            nextSeq += 1;
            updateSeqStmt.run(nextSeq, String(taskRow.id));
          }
        }

        db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_workspace_seq ON tasks(workspace_id, seq);');
      }
    },
  },
  {
    version: 5,
    name: 'native_local_attachments',
    up: (db) => {
      if (hasTable(db, 'tasks')) {
        addColumnIfMissing(db, 'tasks', 'attachments_json', `TEXT NOT NULL DEFAULT '[]'`);
      }
      if (hasTable(db, 'handoffs')) {
        addColumnIfMissing(db, 'handoffs', 'attachments_json', `TEXT NOT NULL DEFAULT '[]'`);
      }
    },
  },
  {
    version: 6,
    name: 'per_pane_session_isolation',
    up: (db) => {
      if (hasTable(db, 'panes')) {
        addColumnIfMissing(db, 'panes', 'session_id', 'TEXT');
      }
    },
  },
  {
    version: 7,
    name: 'review_synthesis_vote_set',
    up: migrateSynthesisKeys,
  },
  {
    version: 8,
    name: 'workspace_task_sequence_watermark',
    up: (db) => {
      if (!hasTable(db, 'workspaces')) return;

      addColumnIfMissing(db, 'workspaces', 'last_task_seq', 'INTEGER NOT NULL DEFAULT 0');
      if (hasColumn(db, 'tasks', 'seq')) {
        db.exec(`UPDATE workspaces
          SET last_task_seq = MAX(
            last_task_seq,
            COALESCE((SELECT MAX(seq) FROM tasks WHERE workspace_id = workspaces.id), 0)
          )`);
      }
    },
  },
  {
    version: 9,
    name: 'pane_dimensions',
    up: (db) => {
      if (!hasTable(db, 'panes')) return;
      addColumnIfMissing(db, 'panes', 'last_cols', 'INTEGER');
      addColumnIfMissing(db, 'panes', 'last_rows', 'INTEGER');
    },
  },
  {
    version: 10,
    name: 'workspace_block_git_push_guardrail',
    up: (db) => {
      if (!hasTable(db, 'workspaces')) return;
      addColumnIfMissing(db, 'workspaces', 'block_git_push', 'INTEGER NOT NULL DEFAULT 1');
    },
  },
  {
    version: 11,
    name: 'workspace_block_git_push_source',
    up: (db) => {
      if (!hasTable(db, 'workspaces')) return;
      addColumnIfMissing(
        db,
        'workspaces',
        'block_git_push_source',
        `TEXT NOT NULL DEFAULT 'default'`,
      );
    },
  },
  {
    version: 12,
    name: 'workspace_worktree_prep_and_short_tmpdir',
    up: (db) => {
      if (!hasTable(db, 'workspaces')) return;
      addColumnIfMissing(
        db,
        'workspaces',
        'worktree_link_paths_json',
        `TEXT NOT NULL DEFAULT '[]'`,
      );
      addColumnIfMissing(db, 'workspaces', 'worktree_setup_command', 'TEXT');
      addColumnIfMissing(
        db,
        'workspaces',
        'worktree_setup_command_source',
        `TEXT NOT NULL DEFAULT 'default'`,
      );
      addColumnIfMissing(db, 'workspaces', 'short_tmp_dir_enabled', 'INTEGER NOT NULL DEFAULT 1');
    },
  },
  {
    version: 13,
    name: 'workspace_advisor_watchdog',
    up: (db) => {
      if (!hasTable(db, 'workspaces')) return;
      addColumnIfMissing(db, 'workspaces', 'advisor_watchdog_enabled', 'INTEGER NOT NULL DEFAULT 1');
      addColumnIfMissing(
        db,
        'workspaces',
        'advisor_watchdog_enabled_source',
        `TEXT NOT NULL DEFAULT 'default'`,
      );
      addColumnIfMissing(
        db,
        'workspaces',
        'advisor_watchdog_interval_seconds',
        'INTEGER NOT NULL DEFAULT 120',
      );
      addColumnIfMissing(
        db,
        'workspaces',
        'advisor_watchdog_cooldown_seconds',
        'INTEGER NOT NULL DEFAULT 600',
      );
    },
  },
  {
    version: 14,
    name: 'workspace_agent_language',
    up: (db) => {
      if (!hasTable(db, 'workspaces')) return;
      addColumnIfMissing(
        db,
        'workspaces',
        'agent_language',
        `TEXT NOT NULL DEFAULT 'auto'`,
      );
    },
  },
  {
    version: 15,
    name: 'composite_perf_indexes',
    up: (db) => {
      if (hasTable(db, 'tasks')) {
        db.exec(
          `CREATE INDEX IF NOT EXISTS idx_tasks_ws_updated ON tasks(workspace_id, updated_at DESC);
           CREATE INDEX IF NOT EXISTS idx_tasks_ws_archived_updated ON tasks(workspace_id, archived, updated_at DESC);
           CREATE INDEX IF NOT EXISTS idx_tasks_ws_status_archived_updated ON tasks(workspace_id, status, archived, updated_at DESC);`,
        );
      }
      if (hasTable(db, 'handoffs')) {
        db.exec(
          `CREATE INDEX IF NOT EXISTS idx_handoffs_ws_watchdog ON handoffs(workspace_id, from_role, kind, to_role, delivery_status, created_at DESC);
           CREATE INDEX IF NOT EXISTS idx_handoffs_task_pane ON handoffs(task_id, to_pane_id);`,
        );
      }
      if (hasTable(db, 'patrols')) {
        db.exec(
          `CREATE INDEX IF NOT EXISTS idx_patrols_ws_created ON patrols(workspace_id, created_at ASC);
           CREATE INDEX IF NOT EXISTS idx_patrols_enabled ON patrols(enabled, workspace_id);`,
        );
      }
      if (hasTable(db, 'patrol_runs')) {
        db.exec(
          `CREATE INDEX IF NOT EXISTS idx_patrol_runs_patrol_hash_started ON patrol_runs(patrol_id, output_hash, started_at DESC);`,
        );
      }
      if (hasTable(db, 'alerts')) {
        db.exec(
          `CREATE INDEX IF NOT EXISTS idx_alerts_ws_created ON alerts(workspace_id, created_at DESC);
           CREATE INDEX IF NOT EXISTS idx_alerts_ws_pane_acked ON alerts(workspace_id, pane_id, acknowledged);
           CREATE INDEX IF NOT EXISTS idx_alerts_ws_task_acked ON alerts(workspace_id, task_id, acknowledged);
           CREATE INDEX IF NOT EXISTS idx_alerts_ws_fp_acked ON alerts(workspace_id, fingerprint, acknowledged);`,
        );
      }
    },
  },
  {
    version: 16,
    name: 'pane_auto_approve',
    up: (db) => {
      if (!hasTable(db, 'panes')) return;
      addColumnIfMissing(db, 'panes', 'auto_approve', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(
        db,
        'panes',
        'auto_approve_source',
        `TEXT NOT NULL DEFAULT 'default'`,
      );
    },
  },
  {
    version: 17,
    name: 'webhook_targets',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS webhook_targets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          url TEXT NOT NULL,
          template TEXT NOT NULL DEFAULT 'generic',
          enabled INTEGER NOT NULL DEFAULT 1,
          alert_kinds_json TEXT NOT NULL DEFAULT '[]',
          workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
          chat_id TEXT,
          allow_private_host INTEGER NOT NULL DEFAULT 0,
          secret TEXT,
          last_delivered_at TEXT,
          last_status INTEGER,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_webhook_targets_enabled_ws
          ON webhook_targets(enabled, workspace_id);
      `);
    },
  },
  {
    version: 18,
    name: 'task_pr_metadata',
    up: (db) => {
      if (!hasTable(db, 'tasks')) return;
      addColumnIfMissing(db, 'tasks', 'pr_url', 'TEXT');
      addColumnIfMissing(db, 'tasks', 'pr_number', 'INTEGER');
      addColumnIfMissing(db, 'tasks', 'pr_draft', 'INTEGER');
      addColumnIfMissing(db, 'tasks', 'pr_head_sha', 'TEXT');
      addColumnIfMissing(db, 'tasks', 'pr_remote', 'TEXT');
      addColumnIfMissing(db, 'tasks', 'pr_base_branch', 'TEXT');
      addColumnIfMissing(db, 'tasks', 'pr_created_at', 'TEXT');
    },
  },
  {
    version: 19,
    name: 'patrol_run_retention',
    up: (db) => {
      if (!hasTable(db, 'patrols')) return;
      addColumnIfMissing(db, 'patrols', 'last_triggered_at', 'TEXT');
      if (!hasTable(db, 'patrol_runs')) return;

      db.exec(`
        UPDATE patrols SET last_triggered_at = history.finished_at
        FROM (
          SELECT patrol_id, MAX(finished_at) AS finished_at
          FROM patrol_runs WHERE outcome = 'triggered' GROUP BY patrol_id
        ) AS history
        WHERE patrols.id = history.patrol_id
          AND (last_triggered_at IS NULL OR last_triggered_at < history.finished_at);

        DROP INDEX IF EXISTS idx_patrol_runs_workspace;
        CREATE INDEX idx_patrol_runs_workspace ON patrol_runs(workspace_id, started_at, id);
        CREATE INDEX IF NOT EXISTS idx_patrol_runs_workspace_significant
          ON patrol_runs(workspace_id, started_at, id) WHERE outcome IN ('triggered', 'error');
        CREATE INDEX IF NOT EXISTS idx_patrol_runs_workspace_finished
          ON patrol_runs(workspace_id, finished_at);
        CREATE INDEX IF NOT EXISTS idx_patrol_runs_patrol_quiet_finished
          ON patrol_runs(patrol_id, finished_at, id) WHERE outcome IN ('quiet', 'skipped');
        CREATE INDEX IF NOT EXISTS idx_patrol_runs_patrol_significant_finished
          ON patrol_runs(patrol_id, finished_at, id) WHERE outcome IN ('triggered', 'error');

        CREATE TABLE IF NOT EXISTS patrol_run_rollups (
          patrol_id TEXT NOT NULL REFERENCES patrols(id) ON DELETE CASCADE,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          finished_at TEXT NOT NULL,
          outcome TEXT NOT NULL,
          deduped INTEGER NOT NULL,
          woke INTEGER NOT NULL,
          run_count INTEGER NOT NULL,
          PRIMARY KEY (patrol_id, finished_at, workspace_id, outcome, deduped, woke)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_patrol_run_rollups_workspace_finished
          ON patrol_run_rollups(workspace_id, finished_at);
      `);
    },
  },
  {
    version: 20,
    name: 'patrol_diff_mode_and_seen_lines',
    up: (db) => {
      addColumnIfMissing(db, 'patrols', 'diff_mode', "TEXT NOT NULL DEFAULT 'snapshot'");
      db.exec(`
        CREATE TABLE IF NOT EXISTS patrol_seen_lines (
          patrol_id TEXT NOT NULL REFERENCES patrols(id) ON DELETE CASCADE,
          line_hash TEXT NOT NULL,
          seen_at INTEGER NOT NULL,
          PRIMARY KEY (patrol_id, line_hash)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_patrol_seen_lines_recent
          ON patrol_seen_lines(patrol_id, seen_at DESC, line_hash);
      `);
    },
  },
  {
    version: 21,
    name: 'handoff_pending_write',
    up: (db) => {
      if (hasTable(db, 'handoffs')) addColumnIfMissing(db, 'handoffs', 'write_pending', 'INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 22,
    name: 'patrol_probe_version',
    up: (db) => {
      addColumnIfMissing(db, 'patrols', 'probe_version', 'INTEGER NOT NULL DEFAULT 0');
      if (hasTable(db, 'patrol_runs')) addColumnIfMissing(db, 'patrol_runs', 'probe_version', 'INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 23,
    name: 'handoff_delivery_version',
    up: (db) => {
      if (hasTable(db, 'handoffs')) addColumnIfMissing(db, 'handoffs', 'delivery_version', 'INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 24,
    name: 'prompt_guidance_and_pane_prompt_mode',
    up: (db) => {
      if (hasTable(db, 'workspaces')) {
        addColumnIfMissing(db, 'workspaces', 'project_guidance', 'TEXT');
        addColumnIfMissing(
          db,
          'workspaces',
          'inherit_global_guidance',
          'INTEGER NOT NULL DEFAULT 1',
        );
      }
      if (hasTable(db, 'panes')) {
        addColumnIfMissing(db, 'panes', 'prompt_mode', 'TEXT');
      }
    },
  },
  {
    version: 25,
    name: 'outstanding_handoffs',
    up: (db) => {
      if (hasTable(db, 'handoffs')) {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_handoffs_outstanding
          ON handoffs(workspace_id, created_at) WHERE delivery_status <> 'delivered' OR write_pending = 1`);
      }
    },
  },
  {
    version: 26,
    name: 'checked_handoff_receipts',
    up: (db) => {
      if (hasTable(db, 'handoffs')) addColumnIfMissing(db, 'handoffs', 'delivery_checked_at', 'TEXT');
    },
  },
  {
    version: 27,
    name: 'task_creation_requests',
    up: (db) => {
      if (!hasTable(db, 'tasks')) return;
      addColumnIfMissing(db, 'tasks', 'creation_request_id', 'TEXT');
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_creation_request
        ON tasks(workspace_id, creation_request_id) WHERE creation_request_id IS NOT NULL`);
    },
  },
  {
    version: 28,
    name: 'review_receipts',
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS review_receipts (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        PRIMARY KEY (task_id, request_id)
      ) WITHOUT ROWID`);
    },
  },
  {
    version: 29,
    name: 'work_orders',
    up: (db) => {
      if (hasTable(db, 'handoffs')) addColumnIfMissing(db, 'handoffs', 'order_write_started', 'INTEGER NOT NULL DEFAULT 0');
      db.exec(`CREATE TABLE IF NOT EXISTS work_orders (
        external_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        task_id TEXT UNIQUE REFERENCES tasks(id) ON DELETE SET NULL,
        revision INTEGER NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_work_orders_workspace ON work_orders(workspace_id);`);
    },
  },
  {
    version: 30,
    name: 'work_plans',
    up: db => db.exec(`CREATE TABLE IF NOT EXISTS work_plans (
      external_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      record_json TEXT NOT NULL,
      paused INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_work_plans_workspace ON work_plans(workspace_id);
    CREATE TABLE IF NOT EXISTS work_plan_ids (
      reserved_id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL REFERENCES work_plans(external_id) ON DELETE CASCADE
    ) WITHOUT ROWID;`),
  },
  {
    version: 31,
    name: 'delivery_profiles',
    up: db => db.exec(`CREATE TABLE IF NOT EXISTS delivery_profiles (
      pane_id TEXT PRIMARY KEY REFERENCES panes(id) ON DELETE CASCADE,
      signature TEXT NOT NULL,
      profile_json TEXT NOT NULL
    ) WITHOUT ROWID;`),
  },
  {
    version: 32,
    name: 'project_memory',
    up: db => db.exec(`CREATE TABLE IF NOT EXISTS project_notes (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      note_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      record_json TEXT NOT NULL,
      PRIMARY KEY (workspace_id, note_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_project_notes ON project_notes(workspace_id, archived, updated_at DESC);`),
  },
  {
    version: 33,
    name: 'patrol_holds',
    up: db => {
      if (!hasTable(db, 'patrol_runs')) return;
      addColumnIfMissing(db, 'patrol_runs', 'held_reason', 'TEXT');
      db.exec(`CREATE INDEX IF NOT EXISTS idx_patrol_version_finished
        ON patrol_runs(patrol_id, probe_version, finished_at DESC) WHERE outcome <> 'skipped'`);
    },
  },
  {
    version: 34,
    name: 'digest_event_window',
    up: db => {
      if (hasTable(db, 'task_events') && hasColumn(db, 'task_events', 'workspace_id')) {
        db.exec('CREATE INDEX IF NOT EXISTS idx_task_events_by_window ON task_events(workspace_id, type, created_at DESC)');
      }
      if (hasTable(db, 'tasks') && hasColumn(db, 'tasks', 'last_review_verdict_json') && hasColumn(db, 'tasks', 'review_verdicts_json')) {
        // Retain the newest embedded vote time independently of task updates. Old databases
        // can contain out-of-order verdict arrays without any review_recorded events.
        addColumnIfMissing(db, 'tasks', 'last_vote_at', 'TEXT');
        const latest = (prefix: '' | 'NEW.') => `(SELECT max(coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', stamp), '9999-12-31T23:59:59.999Z'))
          FROM (SELECT json_extract(CASE WHEN type = 'object' THEN value END, '$.createdAt') AS stamp
            FROM json_each(CASE WHEN json_valid(${prefix}review_verdicts_json) THEN ${prefix}review_verdicts_json ELSE '[]' END)
            UNION ALL SELECT json_extract(CASE WHEN json_valid(${prefix}last_review_verdict_json)
              THEN ${prefix}last_review_verdict_json END, '$.createdAt') WHERE ${prefix}last_review_verdict_json IS NOT NULL))`;
        db.exec(`UPDATE tasks SET last_vote_at = ${latest('')}
            WHERE last_review_verdict_json IS NOT NULL OR review_verdicts_json IS NOT NULL;
          CREATE TRIGGER IF NOT EXISTS digest_vote_insert AFTER INSERT ON tasks
          WHEN NEW.last_review_verdict_json IS NOT NULL OR NEW.review_verdicts_json IS NOT NULL BEGIN
            UPDATE tasks SET last_vote_at = ${latest('NEW.')} WHERE id = NEW.id;
          END;
          CREATE TRIGGER IF NOT EXISTS digest_vote_update AFTER UPDATE OF last_review_verdict_json, review_verdicts_json ON tasks
          WHEN OLD.last_review_verdict_json IS NOT NEW.last_review_verdict_json OR OLD.review_verdicts_json IS NOT NEW.review_verdicts_json BEGIN
            UPDATE tasks SET last_vote_at = ${latest('NEW.')} WHERE id = NEW.id;
          END;
          CREATE INDEX IF NOT EXISTS idx_digest_vote_tasks ON tasks(workspace_id, last_vote_at)
            WHERE last_vote_at IS NOT NULL;`);
      }
    },
  },
  {
    version: 35,
    name: 'delivery_facts',
    up: db => db.exec(`CREATE TABLE IF NOT EXISTS delivery_facts (
      id INTEGER PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      external_id TEXT NOT NULL REFERENCES work_orders(external_id) ON DELETE CASCADE,
      task_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      event TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      handoff_id TEXT,
      head_sha TEXT,
      proof_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_fact_window ON delivery_facts(workspace_id, recorded_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_delivery_assignment_attempt ON delivery_facts(external_id, attempt_id, id)
      WHERE event = 'assignment_write';`),
  },
];

export function listSchemaMigrations(db: DatabaseSync): SchemaMigrationRecord[] {
  const rows = db
    .prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC')
    .all() as Array<{ version?: unknown; name?: unknown; applied_at?: unknown }>;
  return rows.map((row) => ({
    version: Number(row.version),
    name: String(row.name),
    appliedAt: String(row.applied_at),
  }));
}

export function runMigrations(db: DatabaseSync): number {
  db.exec(BOOTSTRAP_SQL);

  const appliedRows = db
    .prepare('SELECT version FROM schema_migrations')
    .all() as Array<{ version?: unknown }>;
  const applied = new Set<number>(appliedRows.map((row) => Number(row.version)));

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) {
      continue;
    }

    const now = new Date().toISOString();
    db.exec('BEGIN');
    try {
      migration.up(db);
      db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
      ).run(migration.version, migration.name, now);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback errors
      }
      throw err;
    }
  }

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO meta (key, value, updated_at) VALUES ('schema_version', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(String(LATEST_SCHEMA_VERSION), now);

  return LATEST_SCHEMA_VERSION;
}

/**
 * Opens a SQLite database using Node 24 / Electron built-in `node:sqlite` (`DatabaseSync`)
 * and runs idempotent versioned schema migrations (`schema_migrations`).
 * Zero native C++ addon ABI mismatches between plain Node and Electron!
 */
export function openDaemonDatabase(dbPath: string): DaemonDatabase {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec('PRAGMA cache_size = -16000;');

  const schemaVersion = runMigrations(db);

  return {
    db,
    dbPath,
    schemaVersion,
    close: () => db.close(),
  };
}
