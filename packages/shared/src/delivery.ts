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

export interface DeliveryOverview {
  workspaceId: string;
  observedAt: string;
  sinceHours: 24 | 168;
  orders: DeliveryItem[];
  ordersTruncated: boolean;
  plans: DeliveryPlan[];
  plansTruncated: boolean;
  resources: ResourceReport;
  digest: Pick<WorkspaceDigest, 'mergedTasks' | 'mergedCount' | 'externalMergedCount' | 'patrols' | 'reviews'>;
}
