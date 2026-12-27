import { normalizeFullGitSha } from './taskDecision.js';
import type { MergeGateBlocker, Task } from './types/domain.js';

export const USER_FEEDBACK_METADATA_KEY = 'userFeedback';
export const UNRESOLVED_USER_REQUIREMENT_CODE = 'UNRESOLVED_USER_REQUIREMENT';

export type UserFeedbackKind = 'requirement' | 'suggestion';
export type UserFeedbackStatus = 'open' | 'resolved';

export interface UserFeedbackResolver {
  type: 'human' | 'advisor';
  paneId?: string;
  paneName?: string;
}

export interface UserFeedbackResolution {
  conclusion: string;
  evidence: string;
  headSha: string;
  resolvedAt: string;
  resolvedBy: UserFeedbackResolver;
}

export interface UserFeedbackEntry {
  id: string;
  text: string;
  kind: UserFeedbackKind;
  status: UserFeedbackStatus;
  createdAt: string;
  source: 'human';
  resolution?: UserFeedbackResolution;
}

export interface AddUserFeedbackRequest {
  text: string;
  kind: UserFeedbackKind;
  /** Stable for one submission, including retries. Scoped to this task. */
  clientRequestId?: string;
}

export function feedbackIdForRequest(clientRequestId: string): string {
  return 'fb_client_' + clientRequestId;
}

export interface AddUserFeedbackResponse {
  feedback: UserFeedbackEntry;
  task: Task;
}

export interface ResolveUserFeedbackRequest {
  conclusion: string;
  evidence: string;
  headSha?: string;
  callerPaneId?: string;
  /** null expects an open entry. Omission preserves the legacy update behavior. */
  expectedResolvedAt?: string | null;
}

export interface ResolveUserFeedbackResponse {
  feedback: UserFeedbackEntry;
  task: Task;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeResolution(raw: unknown): UserFeedbackResolution | undefined {
  if (!isRecord(raw)) return undefined;
  const conclusion = typeof raw.conclusion === 'string' ? raw.conclusion.trim() : '';
  const evidence = typeof raw.evidence === 'string' ? raw.evidence.trim() : '';
  const headSha = normalizeFullGitSha(raw.headSha);
  const resolvedAt = typeof raw.resolvedAt === 'string' && raw.resolvedAt.trim() ? raw.resolvedAt : undefined;
  const resolverRaw = raw.resolvedBy;
  if (!conclusion || !evidence || !headSha || !resolvedAt || !isRecord(resolverRaw)) return undefined;
  const type = resolverRaw.type === 'advisor' ? 'advisor' : resolverRaw.type === 'human' ? 'human' : undefined;
  if (!type) return undefined;
  return {
    conclusion,
    evidence,
    headSha,
    resolvedAt,
    resolvedBy: {
      type,
      ...(typeof resolverRaw.paneId === 'string' && resolverRaw.paneId.trim()
        ? { paneId: resolverRaw.paneId.trim() }
        : {}),
      ...(typeof resolverRaw.paneName === 'string' && resolverRaw.paneName.trim()
        ? { paneName: resolverRaw.paneName.trim() }
        : {}),
    },
  };
}

export function getTaskUserFeedback(
  task: Pick<Task, 'metadata'> | { metadata?: Record<string, unknown> },
): UserFeedbackEntry[] {
  const raw = task.metadata?.[USER_FEEDBACK_METADATA_KEY];
  if (!Array.isArray(raw)) return [];
  const entries: UserFeedbackEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const text = typeof item.text === 'string' ? item.text : '';
    const kind = item.kind === 'requirement' || item.kind === 'suggestion' ? item.kind : undefined;
    const status = item.status === 'resolved' ? 'resolved' : item.status === 'open' ? 'open' : undefined;
    const createdAt = typeof item.createdAt === 'string' && item.createdAt.trim() ? item.createdAt : undefined;
    if (!id || !text.trim() || !kind || !status || !createdAt) continue;
    const resolution = status === 'resolved' ? normalizeResolution(item.resolution) : undefined;
    entries.push({
      id,
      text,
      kind,
      status: resolution ? 'resolved' : status === 'resolved' ? 'open' : status,
      createdAt,
      source: 'human',
      ...(resolution ? { resolution } : {}),
    });
  }
  return entries;
}

export function isUserFeedbackResolutionCoveringHead(
  entry: UserFeedbackEntry,
  headSha: string | undefined,
): boolean {
  const normalized = normalizeFullGitSha(headSha);
  if (!normalized || entry.status !== 'resolved' || !entry.resolution) return false;
  return entry.resolution.headSha === normalized;
}

export function getUnresolvedUserRequirementFeedback(
  task: Pick<Task, 'metadata'> | { metadata?: Record<string, unknown> },
  headSha: string | undefined,
): UserFeedbackEntry[] {
  return getTaskUserFeedback(task).filter(
    (entry) =>
      entry.kind === 'requirement' && !isUserFeedbackResolutionCoveringHead(entry, headSha),
  );
}

export function evaluateUserFeedbackGate(
  task: Pick<Task, 'metadata'> | { metadata?: Record<string, unknown> },
  headSha: string | undefined,
): MergeGateBlocker[] {
  const normalized = normalizeFullGitSha(headSha);
  const unresolved = getUnresolvedUserRequirementFeedback(task, normalized);
  return unresolved.map((entry) => {
    const uncoveredResolution = entry.status === 'resolved' && entry.resolution;
    const message = uncoveredResolution
      ? `User requirement ${entry.id} was resolved for ${entry.resolution!.headSha.slice(0, 8)}, not current HEAD ${normalized?.slice(0, 8) ?? 'unknown'}: ${entry.text.trim()}`
      : `Unresolved user requirement ${entry.id}: ${entry.text.trim()}`;
    return { code: UNRESOLVED_USER_REQUIREMENT_CODE, message };
  });
}
