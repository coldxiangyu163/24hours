import type { LocalMergeReceipt } from './mergeReceipt.js';
import type { HandoffDeliveryStatus, Task } from './types/domain.js';
import type { UserFeedbackKind } from './userFeedback.js';
import { isRecord } from './validation.js';

export const ORDER_SCHEMA = '24hours.order.v1' as const;
export const RECEIPT_SCHEMA = '24hours.receipt.v1' as const;

export interface OrderCriterion {
  id: string;
  description: string;
  /** An existing, mandatory workspace check. Never executable text from intake. */
  checkId: string;
}

export interface WorkOrder {
  schema: typeof ORDER_SCHEMA;
  externalId: string;
  executor: '24hours';
  goal: string;
  baseSha: string;
  allowedPaths: string[];
  acceptance: OrderCriterion[];
  developerPaneId: string;
  reviewerPaneIds: string[];
}

export interface OrderMember {
  paneId: string;
  name: string;
  adapterId: string;
}

export interface OrderTransport {
  id?: string;
  status: HandoffDeliveryStatus | 'writing' | 'unknown' | 'not_sent';
  at?: string;
}

export interface OrderFile {
  path: string;
  change: 'add' | 'modify' | 'delete';
  /** Git blob of the file in the candidate. Deleted files have no blob. */
  blob?: string;
}

export interface OrderCheck {
  id: string;
  name: string;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
}

export interface OrderVerification {
  id: string;
  headSha: string;
  passed: boolean;
  finishedAt: string;
  steps: OrderCheck[];
}

export interface OrderVote {
  member: OrderMember;
  delivery: OrderTransport;
  decision?: 'approved' | 'changes_requested' | 'escalated';
  headSha?: string;
  summary?: string;
  recordedAt?: string;
  canRedeliver?: boolean;
  previousDeliveries?: OrderTransport[];
}

export type OrderStatus = 'waiting' | 'dispatched' | 'received' | 'submitted' | 'checking' |
  'review' | 'rework' | 'blocked' | 'unknown' | 'accepted' | 'merged' | 'retired';

export interface OrderReceipt {
  schema: typeof RECEIPT_SCHEMA;
  revision: number;
  observedAt: string;
  actions: ('start' | 'retry')[];
  externalId: string;
  workspaceId: string;
  taskId: string;
  taskNumber: number;
  goal: string;
  executor: '24hours';
  owner: OrderMember;
  attemptId: string;
  attempt: number;
  maxAttempts: number;
  status: OrderStatus;
  baseSha: string;
  targetBranch: string;
  candidateSha?: string;
  currentHeadSha?: string;
  allowedPaths: string[];
  delivery: OrderTransport;
  receivedAt?: string;
  execution?: { headSha: string; completedAt: string; summary: string };
  verification?: OrderVerification;
  reviewers: OrderVote[];
  acceptance: (OrderCriterion & { outcome: 'passed' | 'failed' | 'unknown' })[];
  requirements: { id: string; kind: UserFeedbackKind; text: string; covered: boolean; headSha?: string; evidence?: string }[];
  artifacts: OrderFile[];
  scopeViolations?: string[];
  risks: string[];
  blockers: string[];
  next: string;
  accepted: boolean;
  acceptedAt?: string;
  merged: boolean;
  mergeReceipt?: LocalMergeReceipt;
  history: {
    attemptId: string; attempt: number; owner: string; headSha?: string; reason: string;
    outcome: string; verification?: OrderVerification; reviewers: OrderVote[];
  }[];
}

export interface OrderCompletion {
  attemptId: string;
  headSha: string;
  summary: string;
  risks: string[];
}

export interface OrderReview {
  attemptId: string;
  headSha: string;
  summary: string;
  decision: 'approved' | 'changes_requested';
}

export interface OrderRetry {
  attemptId: string;
  reason: string;
  developerPaneId?: string;
}

export function orderId(task: Pick<Task, 'metadata'>): string | undefined {
  const id = task.metadata?.deliveryOrderId;
  return typeof id === 'string' && id ? id : undefined;
}

export function validOrderId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(value);
}

export function fullOrderSha(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

export function validOrderText(value: unknown, max = 2000): value is string {
  return typeof value === 'string' && value.length <= max && !!value.trim() && !/[\x00-\x08\x0b-\x1f\x7f]/.test(value);
}

/** Exact repository-relative files keep scope checks identical across hosts. */
export function validOrderPath(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.length <= 512 && !/[\\:*?"<>|\x00-\x1f\x7f]/.test(value) &&
    value.split('/').every(part => !!part && !/^\.{1,2}$|^\.(?:git|24hours)$|[. ]$/i.test(part));
}

export function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]) {
  return Object.keys(value).every(key => allowed.includes(key));
}

export function parseWorkOrder(raw: unknown): WorkOrder {
  if (!isRecord(raw) || raw.schema !== ORDER_SCHEMA || raw.executor !== '24hours' || !validOrderId(raw.externalId) ||
      !validOrderText(raw.goal, 1500) || !fullOrderSha(raw.baseSha) || !validOrderId(raw.developerPaneId) ||
      !onlyKeys(raw, ['schema', 'executor', 'externalId', 'goal', 'baseSha', 'allowedPaths', 'acceptance', 'developerPaneId', 'reviewerPaneIds'])) {
    throw new Error('Expected a 24hours.order.v1 with a business ID, executor 24hours, goal, base commit and developer pane.');
  }
  const { allowedPaths, reviewerPaneIds, acceptance } = raw;
  if (!Array.isArray(allowedPaths) || !allowedPaths.length || allowedPaths.length > 100 ||
      !allowedPaths.every(validOrderPath) || new Set(allowedPaths).size !== allowedPaths.length) {
    throw new Error('allowedPaths must list 1–100 distinct repository-relative files.');
  }
  if (!Array.isArray(reviewerPaneIds) || !reviewerPaneIds.length || reviewerPaneIds.length > 10 ||
      !reviewerPaneIds.every(validOrderId) || reviewerPaneIds.includes(raw.developerPaneId) ||
      new Set(reviewerPaneIds).size !== reviewerPaneIds.length) {
    throw new Error('Select 1–10 distinct reviewers other than the developer.');
  }
  if (!Array.isArray(acceptance) || !acceptance.length || acceptance.length > 30) {
    throw new Error('Provide 1–30 acceptance criteria.');
  }
  const ids = new Set<string>();
  const criteria = acceptance.map((item): OrderCriterion => {
    if (!isRecord(item) || !onlyKeys(item, ['id', 'description', 'checkId']) || !validOrderId(item.id) ||
        ids.has(item.id) || !validOrderText(item.description, 500) || !validOrderId(item.checkId)) {
      throw new Error('Each criterion needs a unique id, description and configured checkId.');
    }
    ids.add(item.id);
    return { id: item.id, description: item.description.trim(), checkId: item.checkId };
  });
  return {
    schema: ORDER_SCHEMA, executor: '24hours', externalId: raw.externalId, goal: raw.goal.trim(),
    baseSha: raw.baseSha, allowedPaths: [...allowedPaths].sort(), acceptance: criteria,
    developerPaneId: raw.developerPaneId, reviewerPaneIds: [...reviewerPaneIds].sort(),
  };
}
