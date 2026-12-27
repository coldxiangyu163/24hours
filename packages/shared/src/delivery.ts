import type { ProjectMemory } from './projectMemory.js';
import type { OrderReceipt } from './orders.js';
import type { ResourceReport } from './resources.js';
import type { WorkspaceDigest } from './types/api.js';
import type { PlanReceipt } from './workPlans.js';

export type DeliveryItem = Pick<OrderReceipt,
  'taskId' | 'externalId' | 'taskNumber' | 'owner' | 'goal' | 'plan' | 'status' | 'next' | 'blockers' |
  'candidateSha' | 'accepted' | 'acceptedAt' | 'attempt' | 'maxAttempts' | 'attemptId'> & {
  risks: number;
  checks: number;
  passed: number;
  reviews: number;
  approved: number;
  summary?: string;
};

export type DeliveryPlan = Pick<PlanReceipt,
  'externalId' | 'goal' | 'status' | 'expectedBaseSha' | 'nextStepId' | 'activeStepId' | 'blockers' |
  'autoAdvanceOnMerge' | 'paused'> & { completed: number; total: number; taskId?: string };

export interface DeliveryFailure {
  externalId: string;
  taskId: string;
  goal: string;
  attemptId: string;
  headSha: string;
  reason: string;
  files: string[];
}

export interface PatrolSignal {
  patrolId: string;
  name: string;
  runId: string;
  observedAt: string;
  kind: 'finding' | 'error' | 'isolated';
  evidenceHash?: string;
  taskId?: string;
  title?: string;
}

export interface DeliveryOverview {
  workspaceId: string;
  observedAt: string;
  sinceHours: 24 | 168;
  orders: DeliveryItem[];
  ordersTruncated: boolean;
  plans: DeliveryPlan[];
  plansTruncated: boolean;
  resources: ResourceReport;
  memory: ProjectMemory;
  recentFailures: DeliveryFailure[];
  patrolSignals: PatrolSignal[];
  digest: Pick<WorkspaceDigest, 'mergedTasks' | 'mergedCount' | 'externalMergedCount' | 'patrols' | 'reviews'>;
}
