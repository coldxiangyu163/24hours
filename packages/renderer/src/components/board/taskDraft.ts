import {
  isClientRequestId, isRecord, isTaskPriority, validateCreateTaskRequest,
  type TaskAttachment, type TaskPriority,
} from '@24hours/shared';
import { readWindowDraft } from '../../store/windowDrafts';
import type { BatchTaskRow } from './BatchTaskChecklist';
import type { DispatchRole, Recipient } from './DispatchRecipient';

export interface TaskDraft {
  lastOpened?: number;
  title: string;
  description: string;
  labelsInput: string;
  branchName: string;
  priority: TaskPriority;
  attachments: TaskAttachment[];
  destination: string;
  route: DispatchRole;
  recipient: Recipient | null;
  rows: Pick<BatchTaskRow, 'clientRequestId' | 'title'>[] | null;
  requestId?: string;
  cursor?: [number, number];
}

// A second composer opened while the original is still saving must not
// restore the in-flight input. This set does not survive a page reload.
export const submittingDrafts = new Set<string>();

export function recipientRef(pane: Recipient | null | undefined): Recipient | null {
  if (!pane) return null;
  const { id, role, workspaceId, adapterId } = pane;
  return { id, role, workspaceId, adapterId };
}

export function readTaskDraft(key: string | null): TaskDraft | null {
  const raw = readWindowDraft(key);
  if (!isRecord(raw) || typeof raw.title !== 'string' || typeof raw.description !== 'string' ||
      typeof raw.destination !== 'string' || !raw.destination || typeof raw.branchName !== 'string' ||
      typeof raw.labelsInput !== 'string' || !isTaskPriority(raw.priority) || !Array.isArray(raw.attachments) ||
      !validateCreateTaskRequest({ title: 'draft', attachments: raw.attachments }).ok ||
      (raw.route !== 'none' && raw.route !== 'dev' && raw.route !== 'advisor')) return null;
  const selected = raw.recipient;
  if (raw.route === 'none' ? selected !== null : !isRecord(selected) ||
      typeof selected.id !== 'string' || !selected.id || selected.workspaceId !== raw.destination ||
      selected.role !== raw.route || typeof selected.adapterId !== 'string' || !selected.adapterId) return null;
  if (raw.lastOpened !== undefined && !Number.isSafeInteger(raw.lastOpened)) return null;
  if (raw.requestId !== undefined && (!isClientRequestId(raw.requestId) || submittingDrafts.has(raw.requestId))) return null;
  if (raw.rows !== null) {
    if (!Array.isArray(raw.rows) || !raw.rows.length || !raw.rows.every(row => isRecord(row) &&
        isClientRequestId(row.clientRequestId) && typeof row.title === 'string')) return null;
    if (new Set(raw.rows.map(row => row.clientRequestId)).size !== raw.rows.length) return null;
  }
  if (raw.cursor !== undefined && (!Array.isArray(raw.cursor) || raw.cursor.length !== 2 ||
      !raw.cursor.every(n => Number.isSafeInteger(n) && n >= 0))) return null;
  return raw as unknown as TaskDraft;
}

export function taskDraftList(keys: readonly string[]) {
  return keys.flatMap(key => {
    const draft = readTaskDraft(key);
    return draft ? [{ key, draft }] : [];
  }).sort((a, b) => (b.draft.lastOpened ?? 0) - (a.draft.lastOpened ?? 0));
}

export function remainingRows(rows: BatchTaskRow[] | null) {
  return rows?.filter(row => row.status !== 'created' && !row.createdTask && row.title.trim())
    .map(({ title, clientRequestId }) => ({ title, clientRequestId })) ?? null;
}

export function restoreRows(draft: TaskDraft | null): BatchTaskRow[] | null {
  return draft?.rows?.map(row => ({
    id: 'restored-' + row.clientRequestId, title: row.title, clientRequestId: row.clientRequestId, status: 'pending',
  })) ?? null;
}
