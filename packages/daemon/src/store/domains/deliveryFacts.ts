import type { DeliveryAudit, DeliveryAuditEntry, DeliveryFact, MergeAuditProof } from '@24hours/shared';
import type { StoreContext } from '../context.js';
import type { OrderRecord } from './orders.js';

export interface Fact {
  event: DeliveryFact;
  handoffId?: string;
  headSha?: string;
  proof?: MergeAuditProof;
}

export function recordFact(ctx: StoreContext, order: OrderRecord, fact: Fact) {
  ctx.stmt(`INSERT INTO delivery_facts(workspace_id, external_id, task_id, attempt_id, event, recorded_at, handoff_id, head_sha, proof_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(order.workspaceId, order.contract.externalId, order.taskId, order.current.id, fact.event,
      new Date().toISOString(), fact.handoffId ?? null, fact.headSha ?? null, fact.proof ? JSON.stringify(fact.proof) : null);
}

/** Record entry into PTY writing, not an assertion that the pane executed any code. Count every start. */
export function recordAssignmentWrite(ctx: StoreContext, handoffId: string) {
  ctx.stmt(`INSERT INTO delivery_facts(workspace_id, external_id, task_id, attempt_id, event, recorded_at, handoff_id)
    SELECT w.workspace_id, w.external_id, w.task_id, json_extract(w.record_json, '$.current.id'), 'assignment_write', ?, h.id
    FROM handoffs h JOIN work_orders w ON w.task_id = h.task_id AND w.workspace_id = h.workspace_id
    WHERE h.id = ? AND h.kind = 'assign' AND h.to_role = 'dev'`).run(new Date().toISOString(), handoffId);
}

export function deliveryAudit(ctx: StoreContext, workspaceId: string, hours: 24 | 168, now = Date.now()): DeliveryAudit {
  const windowStart = new Date(now - hours * 3_600_000).toISOString();
  const windowEnd = new Date(now).toISOString();
  const since = ctx.stmt(`SELECT max(w.created_at, m.applied_at) AS tracking FROM workspaces w
    JOIN schema_migrations m ON m.name = 'delivery_facts' WHERE w.id = ?`).get(workspaceId);
  const trackingSince = String(since?.tracking ?? windowEnd);
  const rows = ctx.stmt(`SELECT f.*, h.delivery_status, h.write_pending,
      (f.event = 'assignment_write' AND EXISTS (
        SELECT 1 FROM delivery_facts older WHERE older.external_id = f.external_id AND older.attempt_id = f.attempt_id
          AND older.event = 'assignment_write' AND older.id < f.id)) AS repeated
    FROM delivery_facts f LEFT JOIN handoffs h ON h.id = f.handoff_id AND h.workspace_id = f.workspace_id AND h.task_id = f.task_id
    WHERE f.workspace_id = ? AND f.recorded_at BETWEEN ? AND ? ORDER BY f.recorded_at DESC, f.id DESC`)
    .iterate(workspaceId, windowStart, windowEnd);
  const counts: DeliveryAudit['counts'] = { intake: 0, assignment_write: 0, received: 0, submission: 0,
    repair: 0, review_replacement: 0, no_progress: 0, manual_repair: 0, manual_archive: 0, merged: 0 };
  const entries: DeliveryAuditEntry[] = [];
  let repeatedWrites = 0, uncertainWrites = 0, humanMerges = 0, advisorMerges = 0;
  let matched = 0, mismatched = 0, unknownProof = 0, truncated = false;
  for (const row of rows) {
    const event = row.event as DeliveryFact;
    counts[event]++;
    const proof: MergeAuditProof | undefined = row.proof_json ? JSON.parse(String(row.proof_json)) : undefined;
    const repeatedWrite = Boolean(row.repeated);
    const uncertainWrite = event === 'assignment_write' && (row.delivery_status !== 'delivered' || Boolean(row.write_pending));
    if (repeatedWrite) repeatedWrites++;
    if (uncertainWrite) uncertainWrites++;
    if (event === 'merged') {
      if (proof?.actor === 'human') humanMerges++;
      if (proof?.actor === 'advisor') advisorMerges++;
      if (proof?.result === 'matched') matched++;
      else if (proof?.result === 'mismatched') mismatched++;
      else unknownProof++;
    }
    if (entries.length >= 80) { truncated = true; continue; }
    entries.push({ workspaceId, externalId: String(row.external_id), taskId: String(row.task_id),
      attemptId: String(row.attempt_id), event, recordedAt: String(row.recorded_at),
      ...(row.handoff_id ? { handoffId: String(row.handoff_id) } : {}),
      ...(row.head_sha ? { headSha: String(row.head_sha) } : {}),
      ...(proof ? { proof } : {}), ...(repeatedWrite ? { repeatedWrite } : {}), ...(uncertainWrite ? { uncertainWrite } : {}),
    });
  }
  return { schema: '24hours.delivery-audit.v1', workspaceId, sinceHours: hours, windowStart, windowEnd, trackingSince,
    partialWindow: trackingSince > windowStart, counts, repeatedWrites, uncertainWrites, humanMerges, advisorMerges,
    matched, mismatched, unknownProof, entries, truncated };
}
