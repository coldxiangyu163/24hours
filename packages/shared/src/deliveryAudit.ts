/** Recorded events only. No inferred uptime, provider activity or unattended duration. */
export type DeliveryFact = 'intake' | 'assignment_write' | 'received' | 'submission' | 'repair' |
  'review_replacement' | 'no_progress' | 'manual_repair' | 'manual_archive' | 'base_confirmed' | 'merged';

export interface MergeAuditProof {
  actor: 'human' | 'advisor';
  candidateSha: string;
  mergedSha: string;
  submittedSha?: string;
  verificationSha?: string;
  approvals: string[];
  required: number;
  result: 'matched' | 'mismatched' | 'unknown';
}

export interface DeliveryAuditEntry {
  workspaceId: string;
  externalId: string;
  taskId: string;
  attemptId: string;
  event: DeliveryFact;
  recordedAt: string;
  handoffId?: string;
  headSha?: string;
  proof?: MergeAuditProof;
  repeatedWrite?: boolean;
  uncertainWrite?: boolean;
  taskRemoved?: boolean;
}

export interface DeliveryAuditPage {
  issuesOnly?: boolean;
  cursor?: string;
}

export function auditIssue(entry: Pick<DeliveryAuditEntry, 'event' | 'proof' | 'repeatedWrite' | 'uncertainWrite'>) {
  return !!entry.repeatedWrite || !!entry.uncertainWrite || entry.event === 'no_progress' ||
    entry.event === 'merged' && entry.proof?.result !== 'matched';
}

export function validAuditCursor(value: unknown): value is string {
  return typeof value === 'string' && /^v1[.](24|168)[.](all|issues)[.][1-9]\d{0,14}[.][1-9]\d{0,15}[.][1-9]\d{0,15}$/.test(value);
}

export interface DeliveryAudit extends DeliveryAuditPage {
  schema: '24hours.delivery-audit.v1';
  workspaceId: string;
  sinceHours: 24 | 168;
  windowStart: string;
  windowEnd: string;
  trackingSince: string;
  /** Deployment and workspace creation times do not establish continuous uptime. */
  partialWindow: boolean;
  counts: Record<DeliveryFact, number>;
  repeatedWrites: number;
  uncertainWrites: number;
  humanMerges: number;
  advisorMerges: number;
  matched: number;
  mismatched: number;
  unknownProof: number;
  /** Number of events needing inspection. A single write may carry two warnings. */
  issueCount: number;
  /** Totals always cover the whole window. Paging only affects these entries. */
  nextCursor?: string;
  entries: DeliveryAuditEntry[];
  truncated: boolean;
}

export function auditPageQuery(hours: number, { issuesOnly, cursor }: DeliveryAuditPage = {}) {
  const params = new URLSearchParams({ hours: String(hours) });
  if (issuesOnly) params.set('issues', 'true');
  if (cursor) params.set('cursor', cursor);
  return '?' + params.toString();
}

/** An older daemon may silently ignore filters. Never present its latest page as the requested slice. */
export function matchesAuditPage(value: DeliveryAudit, workspaceId: string, hours: number, page: DeliveryAuditPage) {
  return value?.schema === '24hours.delivery-audit.v1' && value.workspaceId === workspaceId && value.sinceHours === hours &&
    !!value.counts && Array.isArray(value.entries) && (value.issuesOnly ?? false) === !!page.issuesOnly &&
    value.cursor === page.cursor && (value.nextCursor === undefined || validAuditCursor(value.nextCursor) &&
      value.nextCursor.startsWith(`v1.${hours}.${page.issuesOnly ? 'issues' : 'all'}.`) && value.nextCursor !== page.cursor) &&
    value.entries.every(e => e?.workspaceId === workspaceId && !!e.externalId && !!e.taskId &&
      (!page.issuesOnly || auditIssue(e)));
}
