import type { IncomingMessage, ServerResponse } from 'node:http';
import type { InspectCliAndSkillsOptions } from '@24hours/cli/install';
import type {
  Task,
  TeamDraftBinding,
  TeamDraftGeneratorInfo,
  WorkspaceConfig,
} from '@24hours/shared';
import type { AdvisorWatchdog } from '../advisorWatchdog.js';
import { DaemonHttpError } from '../errors.js';
import type { GitManager } from '../gitManager.js';
import type { Orchestrator } from '../orchestrator.js';
import type { PatrolEngine } from '../patrolEngine.js';
import type { PrExporter } from '../prExporter.js';
import type { PtyManager } from '../ptyManager.js';
import type { CliScanner } from '../scanner.js';
import type { ShortTmpDirManager } from '../shortTmpDir.js';
import type { DaemonStore } from '../store.js';
import type { WebAuthSessionManager } from '../webUi.js';
import type { WebhookNotifier } from '../webhookNotifier.js';
import type { DaemonWsHub } from './wsHub.js';

export const TASK_IDEMPOTENCY_KEY_MAX_LEN = 128;

const TASK_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const TASK_IDEMPOTENCY_MAX_ENTRIES = 1_000;

export interface TaskIdempotencyCache {
  lookup(workspaceId: string, key: string): Task | null;
  record(workspaceId: string, key: string, taskId: string): void;
  clear(): void;
}

/**
 * Lightweight bounded in-memory idempotency cache for POST /api/workspaces/:id/tasks
 * so client retries after a dropped response never create duplicate cards (no DB migration).
 */
export function createTaskIdempotencyCache(store: DaemonStore): TaskIdempotencyCache {
  const entries = new Map<string, { taskId: string; expiresAt: number }>();

  const prune = (now: number): void => {
    for (const [cacheKey, entry] of entries) {
      if (entry.expiresAt <= now) {
        entries.delete(cacheKey);
      }
    }
  };

  return {
    lookup(workspaceId: string, key: string): Task | null {
      const cacheKey = `${workspaceId}\0${key}`;
      const entry = entries.get(cacheKey);
      if (!entry) return null;
      const now = Date.now();
      if (entry.expiresAt <= now) {
        entries.delete(cacheKey);
        return null;
      }
      const existing = store.getTask(entry.taskId);
      if (!existing || existing.workspaceId !== workspaceId) {
        entries.delete(cacheKey);
        return null;
      }
      return existing;
    },
    record(workspaceId: string, key: string, taskId: string): void {
      const now = Date.now();
      prune(now);
      const cacheKey = `${workspaceId}\0${key}`;
      entries.delete(cacheKey);
      while (entries.size >= TASK_IDEMPOTENCY_MAX_ENTRIES) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
      entries.set(cacheKey, {
        taskId,
        expiresAt: now + TASK_IDEMPOTENCY_TTL_MS,
      });
    },
    clear(): void {
      entries.clear();
    },
  };
}

export interface TeamDraftPendingRecord {
  draftId: string;
  binding: TeamDraftBinding;
  generator: TeamDraftGeneratorInfo;
  generatedAt: string;
  expiresAt: number;
}

export interface TeamDraftCache {
  record(entry: Omit<TeamDraftPendingRecord, 'expiresAt'>): void;
  lookup(draftId: string): TeamDraftPendingRecord | null;
  consume(draftId: string): void;
  clear(): void;
}

const TEAM_DRAFT_TTL_MS = 30 * 60 * 1000;
const TEAM_DRAFT_MAX_ENTRIES = 200;

export function createTeamDraftCache(): TeamDraftCache {
  const entries = new Map<string, TeamDraftPendingRecord>();
  const prune = (now: number): void => {
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(id);
    }
  };
  return {
    record(entry): void {
      const now = Date.now();
      prune(now);
      entries.delete(entry.draftId);
      while (entries.size >= TEAM_DRAFT_MAX_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      entries.set(entry.draftId, { ...entry, expiresAt: now + TEAM_DRAFT_TTL_MS });
    },
    lookup(draftId): TeamDraftPendingRecord | null {
      const entry = entries.get(draftId);
      if (!entry) return null;
      if (entry.expiresAt <= Date.now()) {
        entries.delete(draftId);
        return null;
      }
      return entry;
    },
    consume(draftId): void {
      entries.delete(draftId);
    },
    clear(): void {
      entries.clear();
    },
  };
}

export interface DaemonRouteContext {
  readonly host: string;
  readonly dataDir: string;
  readonly startedAt: string;
  readonly authToken: string | undefined;
  readonly authEnabled: boolean;
  readonly enableWebUi: boolean;
  readonly trustProxy: boolean;
  readonly insecureNonLoopback: boolean;
  readonly securityWarnings: readonly string[];
  readonly enableAutoStartPanes: boolean;
  readonly maxAttachmentUploadBytes: number;
  readonly installOptions?: InspectCliAndSkillsOptions;
  readonly webAuth: WebAuthSessionManager;
  readonly store: DaemonStore;
  readonly scanner: CliScanner;
  readonly shortTmpDirManager: ShortTmpDirManager;
  readonly ptyManager: PtyManager;
  readonly gitManager: GitManager;
  readonly prExporter: PrExporter;
  readonly orchestrator: Orchestrator;
  readonly patrolEngine: PatrolEngine;
  readonly advisorWatchdog: AdvisorWatchdog;
  readonly webhookNotifier: WebhookNotifier;
  readonly wsHub: DaemonWsHub;
  readonly taskIdempotencyCache: TaskIdempotencyCache;
  readonly teamDraftCache: TeamDraftCache;
}

export interface ApiRequestContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly method: string;
  readonly pathname: string;
  readonly parts: string[];
  readonly corsHeaders: Record<string, string>;
  readonly noStoreHeaders: Record<string, string>;
}

export interface WorkspaceRouteContext extends ApiRequestContext {
  readonly workspaceId: string;
  readonly workspace: WorkspaceConfig;
}

export function parsePositiveIntQueryParam(
  url: URL,
  name: string,
  maxVal: number,
): number | undefined {
  const rawVal = url.searchParams.get(name);
  if (rawVal === null || rawVal.trim() === '') return undefined;
  const trimmed = rawVal.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new DaemonHttpError(
      400,
      'VALIDATION_ERROR',
      `Query parameter "${name}" must be a positive integer.`,
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new DaemonHttpError(
      400,
      'VALIDATION_ERROR',
      `Query parameter "${name}" must be a positive integer.`,
    );
  }
  return Math.min(parsed, maxVal);
}

export function parseNonNegativeIntQueryParam(
  url: URL,
  name: string,
  maxVal?: number,
): number | undefined {
  const rawVal = url.searchParams.get(name);
  if (rawVal === null || rawVal.trim() === '') return undefined;
  const trimmed = rawVal.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new DaemonHttpError(
      400,
      'VALIDATION_ERROR',
      `Query parameter "${name}" must be a non-negative integer.`,
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || (maxVal !== undefined && parsed > maxVal)) {
    throw new DaemonHttpError(
      400,
      'VALIDATION_ERROR',
      maxVal !== undefined
        ? `Query parameter "${name}" must be a non-negative integer <= ${maxVal}.`
        : `Query parameter "${name}" must be a non-negative integer.`,
    );
  }
  return parsed;
}
