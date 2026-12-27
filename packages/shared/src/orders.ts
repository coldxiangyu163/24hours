import type { AppliedRule } from './projectMemory.js';
import type { LocalMergeReceipt } from './mergeReceipt.js';
import type { HandoffDeliveryStatus, Task } from './types/domain.js';
import type { UserFeedbackKind } from './userFeedback.js';
import { isRecord } from './validation.js';

export const MAX_ORDER_CRITERIA = 30;
export const MAX_ORDER_TEST_FILES = 12;
export const ORDER_SCHEMA = '24hours.order.v1' as const;
export const RECEIPT_SCHEMA = '24hours.receipt.v1' as const;

export interface OrderMetric {
  key: string;
  unit: string;
  comparison: 'at_most' | 'at_least';
  target: number;
  /** Committed test inputs that must be outside the developer's allowed scope. */
  testFiles: string[];
}

export interface OrderMeasurement {
  criterionId: string;
  metric: OrderMetric;
  tests: { path: string; blob: string }[];
  baseSha: string;
  baseline?: number;
  baselineExitCode: number | null;
  candidateSha?: string;
  candidate?: number;
  outcome: 'unknown' | 'not_reproduced' | 'reproduced' | 'passed' | 'failed';
}

export interface OrderCriterion {
  id: string;
  description: string;
  /** An existing, mandatory workspace check. Never executable text from intake. */
  checkId: string;
  metric?: OrderMetric;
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
  /** Explicitly authorized only in workspaces with a multi-seat Advisor synthesis policy. */
  advisorPaneId?: string;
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

export interface OrderDecision {
  requestId: string;
  attemptId: string;
  decision: 'authorize_once' | 'archive';
  expectedHeadSha: string;
  reason: string;
  developerPaneId?: string;
}

/** A comparison is read-only. Both commits are rechecked when the operator confirms. */
export interface OrderBasePreview {
  workspaceId: string;
  taskId: string;
  externalId: string;
  attemptId: string;
  targetBranch: string;
  fromSha: string;
  toSha: string;
  result: 'compatible' | 'diverged' | 'scope_changed' | 'tests_changed';
  changedFiles: number;
  paths: string[];
}

export interface OrderBaseConfirmation {
  requestId: string;
  attemptId: string;
  fromSha: string;
  toSha: string;
  reason: string;
}

export interface OrderBaseChange extends OrderBaseConfirmation {
  at: string;
  nextAttemptId: string;
  changedFiles: number;
}

export interface OrderReceipt {
  schema: typeof RECEIPT_SCHEMA;
  revision: number;
  observedAt: string;
  actions: ('start' | 'retry')[];
  humanActions?: OrderDecision['decision'][];
  decisions?: (OrderDecision & { at: string })[];
  /** The target has advanced before any assignment. This only permits a comparison. */
  pendingBaseSha?: string;
  baseChanges?: OrderBaseChange[];
  waitingFor?: {
    paneId: string;
    name: string;
    role: 'dev' | 'review' | 'advisor';
    reason: 'stopped' | 'interrupted' | 'input' | 'stalled' | 'restart';
    handoffId?: string;
  };
  externalId: string;
  workspaceId: string;
  taskId: string;
  taskNumber: number;
  plan?: { externalId: string; goal: string; dependsOn: string[] };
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
  candidateTreeSha?: string;
  repeatedCandidate?: { headSha: string; previousAttemptId: string; detectedAt: string };
  currentHeadSha?: string;
  allowedPaths: string[];
  delivery: OrderTransport;
  receivedAt?: string;
  execution?: { headSha: string; completedAt: string; summary: string };
  verification?: OrderVerification;
  reviewers: OrderVote[];
  synthesis?: OrderVote;
  acceptance: (OrderCriterion & { outcome: 'passed' | 'failed' | 'unknown' })[];
  measurements: OrderMeasurement[];
  appliedRules?: AppliedRule[];
  requirements: { id: string; kind: UserFeedbackKind; text: string; covered: boolean; headSha?: string; conclusion?: string; evidence?: string }[];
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
    outcome: string; treeSha?: string; verification?: OrderVerification; reviewers: OrderVote[]; synthesis?: OrderVote; measurements?: OrderMeasurement[];
    appliedRules?: AppliedRule[]; completedAt?: string; summary?: string; risks?: string[];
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
  expectedHeadSha?: string;
}

export function matchesOrder(value: OrderReceipt | undefined, workspaceId: string, taskId: string, id: string): value is OrderReceipt {
  return value?.schema === RECEIPT_SCHEMA && value.workspaceId === workspaceId && value.taskId === taskId &&
    value.externalId === id && value.executor === '24hours' && !!value.attemptId && !!value.owner?.paneId &&
    (!value.pendingBaseSha || (fullOrderSha(value.pendingBaseSha) && value.pendingBaseSha !== value.baseSha && !value.plan)) &&
    (!value.baseChanges || Array.isArray(value.baseChanges) && value.baseChanges.every((change, i) =>
      fullOrderSha(change?.fromSha) && fullOrderSha(change.toSha) && typeof change.reason === 'string' &&
      change.toSha === (value.baseChanges?.[i + 1]?.fromSha ?? value.baseSha))) &&
    Array.isArray(value.actions) && Array.isArray(value.reviewers) && Array.isArray(value.acceptance) &&
    Array.isArray(value.artifacts) && Array.isArray(value.risks) && Array.isArray(value.history) &&
    Array.isArray(value.requirements) && Array.isArray(value.blockers) && Array.isArray(value.allowedPaths) &&
    (value.status !== 'accepted' || value.accepted && !value.merged) && (value.status !== 'merged' || value.merged) &&
    (!value.accepted || !!(fullOrderSha(value.candidateSha) && value.execution?.headSha === value.candidateSha &&
      value.verification?.passed && value.verification.headSha === value.candidateSha && !value.blockers.length &&
      (!value.synthesis || value.synthesis.decision === 'approved' && value.synthesis.headSha === value.candidateSha) &&
      value.reviewers.length > 0 && value.reviewers.every(r => r.decision === 'approved' && r.headSha === value.candidateSha) &&
      (value.merged ? value.mergeReceipt?.headSha === value.candidateSha &&
        (value.candidateTreeSha === undefined && value.mergeReceipt.checks?.treeSha === undefined ||
          fullOrderSha(value.candidateTreeSha) && value.mergeReceipt.checks?.treeSha === value.candidateTreeSha)
        : value.currentHeadSha === value.candidateSha)));
}

export function currentOrderApproval(
  order: Pick<OrderReceipt, 'merged' | 'candidateSha' | 'currentHeadSha'>, vote: OrderVote,
) {
  return vote.decision === 'approved' && vote.delivery?.status === 'delivered' && fullOrderSha(vote.headSha) &&
    vote.headSha === order.candidateSha && (order.merged || vote.headSha === order.currentHeadSha);
}

export function orderProgress(order: OrderReceipt) {
  const votes = order.synthesis ? [...order.reviewers, order.synthesis] : order.reviewers;
  const requirements = order.requirements.filter(q => q.kind === 'requirement');
  return {
    checks: order.acceptance.length,
    passed: order.acceptance.filter(c => c.outcome === 'passed').length,
    reviews: votes.length,
    approved: votes.filter(v => currentOrderApproval(order, v)).length,
    requirements: requirements.length,
    covered: requirements.filter(q => q.covered).length,
  };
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

export function isOrderBasePreview(value: unknown): value is OrderBasePreview {
  return isRecord(value) && typeof value.result === 'string' && ['compatible', 'diverged', 'scope_changed', 'tests_changed'].includes(value.result) &&
    validOrderId(value.workspaceId) && validOrderId(value.externalId) && validOrderId(value.taskId) && validOrderId(value.attemptId) &&
    typeof value.targetBranch === 'string' && !!value.targetBranch && fullOrderSha(value.fromSha) && fullOrderSha(value.toSha) &&
    value.fromSha !== value.toSha && typeof value.changedFiles === 'number' && Number.isSafeInteger(value.changedFiles) &&
    value.changedFiles >= 0 && Array.isArray(value.paths) && value.paths.every(validOrderPath);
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

function parseMetric(raw: unknown, allowed: string[]): OrderMetric {
  if (!isRecord(raw) || !onlyKeys(raw, ['key', 'unit', 'comparison', 'target', 'testFiles']) ||
      !validOrderId(raw.key) || !validOrderText(raw.unit, 32) || /[\r\n]/.test(raw.unit) ||
      (raw.comparison !== 'at_most' && raw.comparison !== 'at_least') ||
      typeof raw.target !== 'number' || !Number.isFinite(raw.target) ||
      !Array.isArray(raw.testFiles) || raw.testFiles.length < 1 || raw.testFiles.length > MAX_ORDER_TEST_FILES ||
      !raw.testFiles.every(file => validOrderPath(file) && !allowed.includes(file)) ||
      new Set(raw.testFiles).size !== raw.testFiles.length) {
    throw new Error('A measurement needs a key, unit, numeric target, comparison and protected test files outside allowedPaths.');
  }
  return { key: raw.key, unit: raw.unit.trim(), comparison: raw.comparison, target: raw.target, testFiles: [...raw.testFiles].sort() };
}

export function parseWorkOrder(raw: unknown): WorkOrder {
  if (!isRecord(raw) || raw.schema !== ORDER_SCHEMA || raw.executor !== '24hours' || !validOrderId(raw.externalId) ||
      !validOrderText(raw.goal, 1500) || !fullOrderSha(raw.baseSha) || !validOrderId(raw.developerPaneId) ||
      !onlyKeys(raw, ['schema', 'executor', 'externalId', 'goal', 'baseSha', 'allowedPaths', 'acceptance', 'developerPaneId', 'reviewerPaneIds', 'advisorPaneId'])) {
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
  if (raw.advisorPaneId !== undefined && (!validOrderId(raw.advisorPaneId) ||
      reviewerPaneIds.includes(raw.advisorPaneId) || raw.developerPaneId === raw.advisorPaneId)) {
    throw new Error('The synthesis Advisor must be a separate pane.');
  }
  if (!Array.isArray(acceptance) || !acceptance.length || acceptance.length > MAX_ORDER_CRITERIA) {
    throw new Error('Provide 1–30 acceptance criteria.');
  }
  const ids = new Set<string>();
  const criteria = acceptance.map((item): OrderCriterion => {
    if (!isRecord(item) || !onlyKeys(item, ['id', 'description', 'checkId', 'metric']) || !validOrderId(item.id) ||
        ids.has(item.id) || !validOrderText(item.description, 500) || !validOrderId(item.checkId)) {
      throw new Error('Each criterion needs a unique id, description and configured checkId.');
    }
    ids.add(item.id);
    return { id: item.id, description: item.description.trim(), checkId: item.checkId,
      ...(item.metric === undefined ? {} : { metric: parseMetric(item.metric, allowedPaths) }) };
  });
  return {
    schema: ORDER_SCHEMA, executor: '24hours', externalId: raw.externalId, goal: raw.goal.trim(),
    baseSha: raw.baseSha, allowedPaths: [...allowedPaths].sort(), acceptance: criteria,
    developerPaneId: raw.developerPaneId, reviewerPaneIds: [...reviewerPaneIds].sort(),
    ...(raw.advisorPaneId ? { advisorPaneId: raw.advisorPaneId } : {}),
  };
}
