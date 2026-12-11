import type { Task } from './types/domain.js';

export const EXTERNAL_PR_MERGE_STRATEGIES = ['merge', 'squash', 'rebase'] as const;
export type ExternalPrMergeStrategy = (typeof EXTERNAL_PR_MERGE_STRATEGIES)[number];

// The review body travels as one argument. Leave room for Windows command-line escaping.
export const MAX_EXTERNAL_PR_COMMENT_LENGTH = 12_000;

export type ExternalPrRemoteCompletion = { checkedAt: string; headSha?: string } & (
  | { state: 'CLOSED'; closedAt?: string }
  | { state: 'MERGED'; mergedAt?: string; mergedSha?: string }
);

export interface ExternalPrRef {
  repo: string;
  number: number;
  url: string;
  headSha?: string;
  observedAt?: string;
  headObservedAt?: string;
  seenHeadShas?: string[];
  title?: string;
  author?: string;
  draft?: boolean;
  draftReviewComment?: string;
  changesRequest?: { headSha: string; submittedAt: string };
  merge?: { headSha: string; strategy: ExternalPrMergeStrategy; mergedAt: string; mergedSha?: string };
  remoteCompletion?: ExternalPrRemoteCompletion;
}

export function parseExternalPrUrl(value: unknown): Pick<ExternalPrRef, 'repo' | 'number' | 'url'> | undefined {
  if (typeof value !== 'string') return undefined;
  const url = value.trim();
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)$/.exec(url);
  if (!match || match[2] === '.' || match[2] === '..') return undefined;
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number)) return undefined;
  return { repo: `${match[1]}/${match[2]}`, number, url };
}

export function normalizeExternalPrHeadSha(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const sha = value.trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(sha) ? sha : undefined;
}

export function getTaskExternalPr(task: Pick<Task, 'metadata'>): ExternalPrRef | undefined {
  const value = task.metadata?.externalPr;
  if (!value || typeof value !== 'object') return undefined;
  const pr = value as Partial<ExternalPrRef>;
  const identity = parseExternalPrUrl(pr.url);
  if (!identity || pr.repo !== identity.repo || pr.number !== identity.number) return undefined;
  return pr as ExternalPrRef;
}

export function isExternalPrTask(task: Pick<Task, 'metadata'>): boolean {
  return getTaskExternalPr(task) !== undefined;
}

export function isLocalTaskReadyForMerge(task: Pick<Task, 'status' | 'archived' | 'metadata'>): boolean {
  return task.status === 'ready' && !task.archived && !isExternalPrTask(task);
}

/** Radar entries carry a short SHA, while a verdict may have bound the full commit ID. */
export function hasNewExternalPrHead(current: ExternalPrRef, incoming: Pick<ExternalPrRef, 'headSha' | 'observedAt'>): boolean {
  const headSha = incoming.headSha?.toLowerCase();
  if (!headSha) return false;
  if (incoming.observedAt && current.headObservedAt &&
      Date.parse(incoming.observedAt) <= Date.parse(current.headObservedAt)) {
    return false;
  }
  const matchesHead = (knownSha?: string) => {
    if (!knownSha) return false;
    const normalized = knownSha.toLowerCase();
    return normalized.startsWith(headSha) || headSha.startsWith(normalized);
  };
  return !matchesHead(current.headSha) && !current.seenHeadShas?.some(matchesHead);
}
