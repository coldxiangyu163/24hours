import {
  fullOrderSha, isRecord, onlyKeys, parseProjectNote, type AppliedRule, type ProjectMemory, type ProjectNote,
  type ProjectNoteInput, type ProjectNoteView, type WorkspaceConfig,
} from '@24hours/shared';
import { DaemonHttpError } from '../errors.js';
import type { Services } from './service.js';

type Source = Pick<Services, 'store' | 'gitManager'>;

async function head(ctx: Source, ws: WorkspaceConfig) {
  try { return await ctx.gitManager.getHeadSha(ws.repoPath, 'refs/heads/' + ws.defaultBranch); }
  catch { return undefined; }
}

function confirmedAt(note: ProjectNote) {
  return note.confirmations.at(-1)?.headSha ?? note.baseSha;
}

async function inspect(ctx: Source, ws: WorkspaceConfig, note: ProjectNote, sha?: string): Promise<ProjectNoteView> {
  if (note.archivedAt) return { ...note, state: 'archived', changedFiles: [] };
  const files = sha && ws.defaultBranch === note.targetBranch
    ? await ctx.gitManager.changedNoteFiles(ws.repoPath, confirmedAt(note), sha, note.files).catch(() => undefined) : undefined;
  return { ...note, state: !files ? 'unknown' : files.length ? 'revisit' : 'current', changedFiles: files ?? [] };
}

export async function projectMemory(ctx: Source, ws: WorkspaceConfig, archived = false, subset?: ProjectNote[]): Promise<ProjectMemory> {
  const notes = subset ?? ctx.store.listProjectNotes(ws.id, archived);
  const sha = await head(ctx, ws);
  const views: ProjectNoteView[] = [];
  for (let i = 0; i < notes.length; i += 4) {
    views.push(...await Promise.all(notes.slice(i, i + 4).map(note => inspect(ctx, ws, note, sha))));
  }
  const stable = ctx.store.getWorkspace(ws.id)?.defaultBranch === ws.defaultBranch &&
    (!notes.length || sha === await head(ctx, ws));
  for (const view of views) {
    const latest = ctx.store.getProjectNote(ws.id, view.id);
    if (!stable || latest?.revision !== view.revision) view.state = 'unknown';
  }
  return { workspaceId: ws.id, targetBranch: ws.defaultBranch, headSha: stable ? sha : undefined, notes: views };
}

/** Only explicitly selected reusable rules can enter an agent prompt. Never auto-convert a failure into instructions. */
export async function rulesForOrder(ctx: Source, ws: WorkspaceConfig, paths: string[], expectedBase: string): Promise<AppliedRule[]> {
  const notes = ctx.store.listProjectNotes(ws.id).filter(n => n.kind === 'rule' && n.files.some(p => paths.includes(p)));
  if (!notes.length) return [];
  const current = await projectMemory(ctx, ws, false, notes);
  if (current.headSha !== expectedBase) throw new DaemonHttpError(409, 'ORDER_BASE_CHANGED', 'The target changed during rule lookup.');
  return current.notes.filter(n => n.state === 'current').map(n => ({
    id: n.id, revision: n.revision, text: n.text, confirmedSha: confirmedAt(n),
  }));
}

async function requireTarget(ctx: Source, ws: WorkspaceConfig, expected: string, files: string[]) {
  if (await head(ctx, ws) !== expected ||
      !(await ctx.gitManager.noteFilesExist(ws.repoPath, expected, files)) ||
      await head(ctx, ws) !== expected || ctx.store.getWorkspace(ws.id)?.defaultBranch !== ws.defaultBranch) {
    throw new DaemonHttpError(409, 'NOTE_TARGET_CHANGED', 'Check the current target and use exact repository-relative files.');
  }
}

export async function remember(ctx: Source, ws: WorkspaceConfig, raw: unknown) {
  let value: ProjectNoteInput;
  try { value = parseProjectNote(raw); }
  catch (e) { throw new DaemonHttpError(400, 'INVALID_NOTE', e instanceof Error ? e.message : 'Invalid note.'); }
  const existing = () => {
    const saved = ctx.store.getProjectNote(ws.id, value.id);
    if (!saved) return;
    if (saved.kind !== value.kind || saved.text !== value.text || saved.revisitWhen !== value.revisitWhen ||
        saved.baseSha !== value.baseSha || saved.sourceOrderId !== value.sourceOrderId ||
        JSON.stringify(saved.files) !== JSON.stringify(value.files)) {
      throw new DaemonHttpError(409, 'NOTE_CONFLICT', 'The same note ID already has different content.');
    }
    return saved;
  };
  const prior = existing();
  if (prior) return prior;
  if (value.sourceOrderId && ctx.store.getOrder(value.sourceOrderId)?.workspaceId !== ws.id) {
    throw new DaemonHttpError(400, 'INVALID_NOTE_SOURCE', 'Use a source order from this workspace.');
  }
  await requireTarget(ctx, ws, value.baseSha, value.files);
  return existing() ?? ctx.store.saveProjectNote({
    ...value, workspaceId: ws.id, targetBranch: ws.defaultBranch, createdAt: new Date().toISOString(), revision: 1, confirmations: [],
  });
}

export async function reviewNote(ctx: Source, ws: WorkspaceConfig, id: string, action: 'confirm' | 'archive', raw: unknown) {
  const archive = action === 'archive';
  if (!isRecord(raw) || !onlyKeys(raw, archive ? ['expectedRevision'] : ['expectedRevision', 'headSha']) ||
      typeof raw.expectedRevision !== 'number' || !Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 1 ||
      !archive && !fullOrderSha(raw.headSha)) {
    throw new DaemonHttpError(400, 'INVALID_NOTE_REVIEW', 'Supply the observed revision and, to confirm, the current target commit.');
  }
  const note = ctx.store.getProjectNote(ws.id, id);
  if (!note) throw new DaemonHttpError(404, 'NOTE_NOT_FOUND', 'Unknown project note.');
  if (note.revision === raw.expectedRevision + 1 && (archive ? note.archivedAt :
      !note.archivedAt && note.confirmations.at(-1)?.headSha === raw.headSha)) return note;
  if (note.archivedAt || note.revision !== raw.expectedRevision || !archive && note.targetBranch !== ws.defaultBranch) {
    throw new DaemonHttpError(409, 'NOTE_CHANGED', 'Reload the latest note before changing it.');
  }
  if (archive) note.archivedAt = new Date().toISOString();
  else {
    const sha = raw.headSha as string;
    await requireTarget(ctx, ws, sha, note.files);
    if (confirmedAt(note) === sha) return note;
    note.confirmations.push({ headSha: sha, at: new Date().toISOString() });
  }
  note.revision++;
  return ctx.store.saveProjectNote(note);
}
