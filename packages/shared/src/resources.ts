import { validOrderId, validOrderText, onlyKeys } from './orders.js';
import { isRecord } from './validation.js';
import type { PaneStatus } from './types/domain.js';

export interface ResourceProfile {
  revision: number;
  skills: string[];
  /** An operator-defined billing boundary, never a credential. */
  channel?: string;
  quota?: { remaining: number; resetsAt: string };
  reportedAt?: string;
  outdated?: boolean;
}

export type ResourceUpdate = Pick<ResourceProfile, 'skills' | 'channel' | 'quota'> & {
  expectedRevision: number;
  adapterId: string;
};

export type ResourceBlocker = 'not_agent' | 'read_only' | 'offline' | 'busy' | 'blocked' | 'stalled' |
  'restart' | 'draft' | 'queue' | 'assigned' | 'channel' | 'skills' | 'exhausted' | 'expired' | 'outdated';

export interface ResourceMember {
  paneId: string;
  name: string;
  adapterId: string;
  role: 'dev' | 'review';
  status: PaneStatus;
  profile: ResourceProfile;
  assigned: number;
  queued: number;
  completed: number;
  rework: number;
  capacity: 'available' | 'exhausted' | 'expired' | 'unknown';
  blockers: ResourceBlocker[];
}

export interface ResourceReport {
  workspaceId: string;
  observedAt: string;
  skills: string[];
  channel?: string;
  members: ResourceMember[];
  recommended: Partial<Record<'dev' | 'review', string>>;
}

export function resourceSkills(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 24 || !raw.every(v => validOrderText(v, 48) && !/[\r\n\t]/.test(v))) {
    throw new Error('Expected at most 24 short, nonempty skill tags.');
  }
  return [...new Set(raw.map(v => v.trim().toLowerCase()))].sort();
}

export function parseResourceUpdate(raw: unknown): ResourceUpdate {
  if (!isRecord(raw) || !onlyKeys(raw, ['expectedRevision', 'adapterId', 'skills', 'channel', 'quota']) ||
      typeof raw.expectedRevision !== 'number' || !Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 0 ||
      !validOrderId(raw.adapterId) || (raw.channel !== undefined && !validOrderId(raw.channel))) {
    throw new Error('Supply expectedRevision, adapterId, skills and an optional channel or quota.');
  }
  let quota: ResourceProfile['quota'];
  if (raw.quota !== undefined) {
    const value = raw.quota;
    if (!isRecord(value) || !onlyKeys(value, ['remaining', 'resetsAt']) ||
        typeof value.remaining !== 'number' || !Number.isSafeInteger(value.remaining) || value.remaining < 0 ||
        typeof value.resetsAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value.resetsAt) ||
        !Number.isFinite(Date.parse(value.resetsAt))) {
      throw new Error('Use a nonnegative remaining count and a UTC resetsAt timestamp.');
    }
    quota = { remaining: value.remaining, resetsAt: new Date(value.resetsAt).toISOString() };
  }
  return { expectedRevision: raw.expectedRevision, adapterId: raw.adapterId, skills: resourceSkills(raw.skills), channel: raw.channel, quota };
}
