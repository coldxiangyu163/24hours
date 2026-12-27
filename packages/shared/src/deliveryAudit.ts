/** Recorded events only. No inferred uptime, provider activity or unattended duration. */
export type DeliveryFact = 'intake' | 'assignment_write' | 'received' | 'submission' | 'repair' |
  'review_replacement' | 'no_progress' | 'manual_repair' | 'manual_archive' | 'merged';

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
}

export interface DeliveryAudit {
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
  /** Latest events. Totals cover all retained observations in the requested window. */
  entries: DeliveryAuditEntry[];
  truncated: boolean;
}
