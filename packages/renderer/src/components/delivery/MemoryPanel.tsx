import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, Plus } from 'lucide-react';
import {
  fullOrderSha, isRecord, parseProjectNote, validOrderId,
  type DeliveryFailure, type ProjectMemory, type ProjectNoteInput, type ProjectNoteView,
} from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { draftKey, readWindowDraft, useWindowDraft } from '../../store/windowDrafts';
import { nextClientRequestId } from '../../utils/clientRequestId';
import { amber, field, heading, outline, panel, primary, small, soft } from './styles';

type Draft = Omit<ProjectNoteInput, 'files'> & { paths: string };
type Props = { memory: ProjectMemory; failures: DeliveryFailure[]; refresh: () => void; openTask: (id: string) => void };

function readDraft(key: string | null): Draft | undefined {
  const d = readWindowDraft(key);
  if (!isRecord(d) || !validOrderId(d.id) || !fullOrderSha(d.baseSha) ||
      (d.kind !== 'decision' && d.kind !== 'failure' && d.kind !== 'rule') ||
      typeof d.text !== 'string' || typeof d.revisitWhen !== 'string' || typeof d.paths !== 'string' ||
      (d.sourceOrderId !== undefined && !validOrderId(d.sourceOrderId))) return;
  return { id: d.id, baseSha: d.baseSha, kind: d.kind, text: d.text, paths: d.paths,
    revisitWhen: d.revisitWhen, sourceOrderId: d.sourceOrderId };
}

export function MemoryPanel({ memory, failures, refresh, openTask }: Props) {
  const { t } = useI18n();
  const { workspaceId, headSha, notes } = memory;
  const key = useAppStore(s => draftKey(s, 'memory-note', workspaceId));
  const [value, setValue] = useState<Draft | undefined>(() => readDraft(key));
  const [editing, setEditing] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<'failed' | 'stale' | 'invalid'>();
  const dirty = value && !!(value.text.trim() || value.paths.trim() || value.revisitWhen.trim());
  const draft = useWindowDraft(key, dirty ? value : null);
  const sorted = useMemo(() => [...notes].sort((a, b) => Number(a.state === 'current') - Number(b.state === 'current')), [notes]);
  const previous = failures.filter(f => !notes.some(n => n.sourceOrderId === f.externalId && n.text === f.reason));
  const begin = (source?: DeliveryFailure) => {
    if (!headSha) return;
    if (!dirty) setValue({
      id: nextClientRequestId('note'), kind: source ? 'failure' : 'decision', text: source?.reason ?? '',
      sourceOrderId: source?.externalId, baseSha: headSha, paths: source?.files.slice(0, 12).join('\n') ?? '', revisitWhen: '',
    });
    setProblem(undefined);
    setDiscard(false);
    setEditing(true);
  };
  const reset = () => {
    setValue(undefined);
    draft.clear();
    setEditing(false);
    setDiscard(false);
  };
  useEffect(() => {
    if (!value || saving) return;
    const saved = notes.find(n => n.id === value.id);
    if (!saved || saved.baseSha !== value.baseSha || saved.kind !== value.kind || saved.text !== value.text.trim() ||
        saved.revisitWhen !== value.revisitWhen.trim() || saved.sourceOrderId !== value.sourceOrderId) return;
    const paths = value.paths.split(/\r?\n/).map(file => file.trim()).filter(Boolean).sort();
    if (JSON.stringify(paths) === JSON.stringify(saved.files)) {
      setValue(undefined);
      setEditing(false);
      setProblem(undefined);
    }
  }, [value, saving, notes]);
  const save = async () => {
    if (saving || !value || value.baseSha !== headSha) return;
    const { paths, ...rest } = value;
    let note: ProjectNoteInput;
    try { note = parseProjectNote({ ...rest, files: paths.split(/\r?\n/).map(path => path.trim()).filter(Boolean) }); }
    catch { setProblem('invalid'); return; }
    setSaving(true);
    try {
      const saved = await apiClient.saveProjectNote(workspaceId, note);
      if (saved.workspaceId !== workspaceId || saved.id !== note.id) throw new Error('NOTE_CHANGED');
      reset();
    } catch (e) {
      setProblem(e instanceof ApiClientError && e.code === 'NOTE_TARGET_CHANGED' ? 'stale' : 'failed');
    } finally { setSaving(false); refresh(); }
  };
  return <section id="delivery-memory" className={panel + ' focus-ring-inset'} tabIndex={-1} data-testid="project-memory">
    <h3 className={heading}>{t('order.memory.title')}
      {!editing && headSha && <button type="button" className={soft + ' -my-1 ml-auto'} onClick={() => begin()} data-testid="memory-add">
        <Plus className="size-3.5" aria-hidden />{t(dirty ? 'order.memory.continue' : 'order.memory.new')}
      </button>}
    </h3>
    {editing && value && <form className="space-y-3 border-b border-[var(--border-subtle)] px-4 pb-4 text-xs text-[var(--text-secondary)]"
      data-testid="memory-form" onSubmit={e => { e.preventDefault(); void save(); }}>
      <label className="flex flex-col gap-1.5">
        <span>{t('order.memory.type')}</span>
        <select className={field} disabled={saving} value={value.kind} data-testid="memory-kind"
          onChange={e => setValue({ ...value, kind: e.target.value as Draft['kind'] })}>
          {(['decision', 'failure', 'rule'] as const).map(kind => <option value={kind} key={kind}>{t(`order.memory.kind.${kind}`)}</option>)}
        </select>
      </label>
      {value.kind === 'rule' && <p className={amber}>{t('order.memory.ruleWarning')}</p>}
      <label className="flex flex-col gap-1.5">
        <span>{t('order.memory.text')}</span>
        <textarea required maxLength={1200} autoFocus className={field} value={value.text} disabled={saving} rows={3}
          data-testid="memory-text" onChange={e => setValue({ ...value, text: e.target.value })} />
      </label>
      <label className="flex flex-col gap-1.5">
        <span>{t('order.memory.files')}</span>
        <textarea required maxLength={6200} className={field + ' font-mono-code'} value={value.paths} disabled={saving} rows={2}
          data-testid="memory-paths" onChange={e => setValue({ ...value, paths: e.target.value })} />
      </label>
      <label className="flex flex-col gap-1.5">
        <span>{t('order.memory.when')}</span>
        <textarea required maxLength={400} className={field} value={value.revisitWhen} disabled={saving} rows={2}
          data-testid="memory-when" onChange={e => setValue({ ...value, revisitWhen: e.target.value })} />
      </label>
      <p className={small}>{t('order.memory.watch')} · {memory.targetBranch} <code>{value.baseSha.slice(0, 8)}</code></p>
      {draft.volatileOnly && <p role="status" className={amber}>{t('board.draft.volatile')}</p>}
      {problem && <p role="alert" className={amber}>{t(`order.memory.${problem}`)}</p>}
      {value.baseSha !== headSha && <div className={amber} role="alert">
        {t('order.memory.stale')}
        {headSha && <button type="button" className={soft} onClick={() => {
          setValue({ ...value, baseSha: headSha, id: nextClientRequestId('note') }); setProblem(undefined);
        }}>{t('order.memory.newTarget', { sha: headSha.slice(0, 8) })}</button>}
      </div>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {discard && <span className={amber}>{t('order.memory.discardConfirm')}</span>}
        {dirty && <button type="button" className={outline + ' mr-auto'} disabled={saving}
          onClick={() => discard ? reset() : setDiscard(true)}>{t(discard ? 'order.memory.confirm' : 'order.memory.discard')}</button>}
        <button type="button" className={outline} disabled={saving}
          onClick={() => discard ? setDiscard(false) : setEditing(false)}>{t(dirty && !discard ? 'order.memory.skip' : 'common.cancel')}</button>
        {!discard && <button type="submit" disabled={saving || value.baseSha !== headSha} className={primary} data-testid="memory-save">
          {t(saving ? 'common.loading' : 'common.save')}
        </button>}
      </div>
    </form>}
    {!editing && !notes.length && <p className={'px-4 pb-3 ' + small}>{t(headSha ? 'order.memory.empty' : 'order.memory.readOnly')}</p>}
    <div className="divide-y divide-[var(--border-subtle)] px-4">
      {sorted.map(n => <Note key={n.id + n.revision} note={n} headSha={headSha} refresh={refresh} />)}
    </div>
    {!!previous.length && <details className="border-t border-[var(--border-subtle)] px-4 py-3 text-xs">
      <summary className="focus-ring cursor-pointer rounded text-[var(--text-secondary)]">{t('order.memory.failure')} · {previous.length}</summary>
      {previous.map(f => <article key={f.attemptId} className="mt-3 space-y-1 text-[var(--text-secondary)]">
        <p className={small}>{f.goal} · <code>{f.headSha.slice(0, 8)}</code></p>
        <p>{f.reason}</p>
        <div className="flex flex-wrap gap-1">
          <button className={soft} type="button" onClick={() => openTask(f.taskId)}>{t('order.memory.source')}</button>
          {!editing && !dirty && headSha && <button className={outline} type="button" onClick={() => begin(f)}>{t('order.memory.use')}</button>}
        </div>
      </article>)}
    </details>}
  </section>;
}

function Note({ note, headSha, refresh }: { note: ProjectNoteView; headSha?: string; refresh: () => void }) {
  const { t } = useI18n();
  const [confirm, setConfirm] = useState<{ action: 'confirm' | 'archive'; sha?: string }>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const bound = note.confirmations.at(-1)?.headSha ?? note.baseSha;
  const change = async () => {
    if (busy || !confirm || confirm.sha !== headSha) return;
    setBusy(true);
    try {
      await apiClient.reviewProjectNote(note.workspaceId, note.id, confirm.action, note.revision,
        confirm.action === 'confirm' ? confirm.sha : undefined);
      setConfirm(undefined);
    } catch { setError(true); }
    finally { setBusy(false); refresh(); }
  };
  return <details className="group/memory py-3 text-xs" data-testid={'memory-' + note.id}>
    <summary className="focus-ring flex cursor-pointer list-none items-start gap-1.5 rounded-sm">
      <ChevronRight aria-hidden className="mt-0.5 size-3.5 shrink-0 text-[var(--text-muted)] group-open/memory:rotate-90" />
      <span className="min-w-0 flex-1">
        <span className={small}>{t(`order.memory.kind.${note.kind}`)}</span>
        <span className="mt-1 line-clamp-2 text-[0.8125rem] leading-snug text-[var(--text-primary)] group-open/memory:line-clamp-none">{note.text}</span>
      </span>
      <span className={note.state === 'current' ? small : amber}>{t(`order.memory.state.${note.state}`)}</span>
    </summary>
    <div className="mt-2 space-y-2 pl-5 text-[var(--text-secondary)]">
      <p>{note.revisitWhen}</p>
      <p className={small}>{t('order.memory.anchor')} · {note.targetBranch} <code title={bound}>{bound.slice(0, 8)}</code></p>
      {note.files.map(p => <code className={'block ' + (note.changedFiles.includes(p) ? amber : small)} key={p}>
        {note.changedFiles.includes(p) && t('order.memory.changed') + ' · '}{p}
      </code>)}
      {error && <p className={amber} role="alert">{t('order.memory.failed')}</p>}
      {confirm && confirm.sha === headSha ? <>
        <p>{confirm.action === 'confirm' ? t('order.memory.confirmRule', { sha: headSha!.slice(0, 8) }) : t('order.memory.confirmArchive')}</p>
        <div className="flex flex-wrap gap-1.5">
          <button type="button" className={primary} data-testid="memory-confirm" disabled={busy} onClick={() => void change()}>{t('order.memory.confirm')}</button>
          <button type="button" className={outline} disabled={busy} onClick={() => setConfirm(undefined)}>{t('common.cancel')}</button>
        </div>
      </> : <div className="flex flex-wrap gap-1.5">
        {note.state === 'revisit' && headSha && <button type="button" className={outline} data-testid="memory-recheck"
          onClick={() => setConfirm({ action: 'confirm', sha: headSha })}>{t('order.memory.recheck')}</button>}
        <button type="button" className={outline} data-testid="memory-archive"
          onClick={() => setConfirm({ action: 'archive', sha: headSha })}>{t('order.memory.archive')}</button>
      </div>}
    </div>
  </details>;
}
