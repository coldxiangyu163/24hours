import { fullOrderSha, onlyKeys, validOrderId, validOrderPath, validOrderText } from './orders.js';
import { isRecord } from './validation.js';

export interface ProjectNoteInput {
  id: string;
  kind: 'decision' | 'failure' | 'rule';
  text: string;
  files: string[];
  revisitWhen: string;
  baseSha: string;
  sourceOrderId?: string;
}

export interface ProjectNote extends ProjectNoteInput {
  workspaceId: string;
  targetBranch: string;
  revision: number;
  createdAt: string;
  confirmations: { headSha: string; at: string }[];
  archivedAt?: string;
}

export interface ProjectNoteView extends ProjectNote {
  state: 'current' | 'revisit' | 'unknown' | 'archived';
  changedFiles: string[];
}

export interface AppliedRule {
  id: string;
  revision: number;
  text: string;
  confirmedSha: string;
}

export interface ProjectMemory {
  workspaceId: string;
  targetBranch: string;
  headSha?: string;
  notes: ProjectNoteView[];
}

export function parseProjectNote(raw: unknown): ProjectNoteInput {
  if (!isRecord(raw) || !onlyKeys(raw, ['id', 'kind', 'text', 'files', 'revisitWhen', 'baseSha', 'sourceOrderId']) ||
      !validOrderId(raw.id) || !fullOrderSha(raw.baseSha) || !validOrderText(raw.text, 1200) ||
      !validOrderText(raw.revisitWhen, 400) || (raw.kind !== 'rule' && raw.kind !== 'decision' && raw.kind !== 'failure') ||
      !Array.isArray(raw.files) || !raw.files.length || raw.files.length > 12 || !raw.files.every(validOrderPath) ||
      new Set(raw.files).size !== raw.files.length || raw.sourceOrderId !== undefined && !validOrderId(raw.sourceOrderId)) {
    throw new Error('A note needs an ID, kind, text, 1–12 exact file paths, revisit condition and the current target commit.');
  }
  return {
    id: raw.id, kind: raw.kind, text: raw.text.trim(), files: [...raw.files].sort(), revisitWhen: raw.revisitWhen.trim(),
    baseSha: raw.baseSha, ...(raw.sourceOrderId ? { sourceOrderId: raw.sourceOrderId } : {}),
  };
}
