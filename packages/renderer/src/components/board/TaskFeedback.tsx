import { useEffect, useId, useMemo, useRef, useState, type Ref } from 'react';
import { CheckCircle2, ChevronDown, MessageSquarePlus, Send } from 'lucide-react';
import {
  getTaskUserFeedback,
  isExternalPrTask,
  orderId,
  type HandoffEvent,
  type Task,
  type UserFeedbackEntry,
  type UserFeedbackKind,
} from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { applyReceiptUpdate, isDisplayedWorkspace, mergeTaskUpdate, syncState } from '../../store/syncRuntime';
import { formatExactTimestamp, formatRelativeTime, getPaneStatusLabel, shortSha } from '../../utils/format';
import { CopyButton } from '../common/CopyButton';
import { matchesRecipient, type Recipient } from './DispatchRecipient';
import { runTaskHandoff, usePendingTaskHandoffs } from './pendingTaskHandoffs';
import { canReceiveTaskPrompt, deliveryProblem, deliveryLabel, dispatchPolicy, isPendingDelivery, type Delivery } from '../../utils/deliveries';
import { feedbackState } from '../../utils/taskFeedback';
import { nextClientRequestId } from '../../utils/clientRequestId';
import { hasResolutionText as hasText, type DetailDraft, type ResolutionDraft } from './detailDraft';

// Keep drafts in the drawer, above its tab panels. Each receipt belongs to
// one entry and the commit the user saw when they started editing it.
export function useTaskFeedback(
  task: Task, head: string | undefined, reload: () => Promise<void>, saved: DetailDraft | null,
) {
  const { t } = useI18n();
  const entries = useMemo(() => getTaskUserFeedback(task), [task.metadata]);
  const [text, setText] = useState(saved?.note?.text ?? '');
  const [kind, setKind] = useState<UserFeedbackKind>(saved?.note?.kind ?? 'requirement');
  const [attempt, setAttempt] = useState(() => saved?.note?.clientRequestId ? {
    text: saved.note.text, kind: saved.note.kind, id: saved.note.clientRequestId,
  } : undefined);
  const [adding, setAdding] = useState(false);
  const [openResolution, setOpenResolution] = useState<{ id: string; inHistory: boolean } | null>(null);
  const editing = openResolution?.id ?? null;
  const [drafts, setDrafts] = useState(() => new Map<string, ResolutionDraft>(saved?.resolutions));
  const [saving, setSaving] = useState<string | null>();
  const busy = saving !== undefined;
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState<{ id: string | null; message: string }>();
  const inFlight = useRef(false);
  const session = useRef(0);
  const closed = task.archived || task.status === 'done' || Boolean(task.mergedSha);
  const [receipt, setReceipt] = useState<HandoffEvent | null>(null);
  const [choice, setChoice] = useState<Recipient>();
  const note = useMemo(() => text.trim() ? {
    text, kind, ...(attempt?.text === text && attempt.kind === kind ? { clientRequestId: attempt.id } : {}),
  } : undefined, [text, kind, attempt]);
  const resolutions = useMemo(() => [...drafts].filter(([, value]) => hasText(value)), [drafts]);
  const count = (note ? 1 : 0) + resolutions.length;
  const dirty = count > 0;

  function reset() {
    setText('');
    setAttempt(undefined);
    setReceipt(null);
    setChoice(undefined);
    setExpanded(false);
    setKind('requirement');
    setAdding(false);
    setOpenResolution(null);
    setDrafts(new Map());
    setError(undefined);
  }

  // The owning drawer remounts for a new task, machine, or web session.
  useEffect(() => () => { session.current++; }, []);

  // A detail read may finish after the user starts typing. Fill in a missing
  // SHA once, never replace a pinned one when a new commit arrives.
  useEffect(() => {
    if (!head || !editing) return;
    setDrafts(current => {
      const draft = current.get(editing);
      if (!draft || draft.headSha !== undefined) return current;
      return new Map(current).set(editing, { ...draft, headSha: head });
    });
  }, [editing, head]);

  function toggleResolution(id: string) {
    if (busy) return;
    if (editing === id) {
      setOpenResolution(null);
      return;
    }
    setDrafts(current => hasText(current.get(id)) ? current : new Map(current).set(id, {
      conclusion: '', evidence: '', headSha: head,
      expectedResolvedAt: entries.find(entry => entry.id === id)?.resolution?.resolvedAt ?? null,
    }));
    setOpenResolution({ id, inHistory: !pending.some(entry => entry.id === id) });
    setError(undefined);
  }

  function resume() {
    if (closed || busy) return;
    if (note) {
      setAdding(true);
      return;
    }
    const id = resolutions[0]?.[0];
    if (!id || !entries.some(entry => entry.id === id)) return;
    if (!pending.some(entry => entry.id === id)) setExpanded(true);
    if (editing !== id) toggleResolution(id);
  }

  function changeDraft(id: string, change: Partial<ResolutionDraft>) {
    setDrafts(current => new Map(current).set(id, { ...current.get(id)!, ...change }));
    setError(undefined);
  }

  async function save(id: string | null) {
    if (closed || inFlight.current) return;
    const draft = id ? drafts.get(id) : undefined;
    if (id && (!draft?.headSha || !draft.conclusion.trim() || !draft.evidence.trim())) {
      setError({ id, message: t('board.feedback.resolutionRequired') });
      return;
    }
    if (!id && !text.trim()) return;
    const original = entries.find(entry => entry.id === id);
    if (id && (!original || !draft || draft.headSha !== head ||
        draft.expectedResolvedAt !== (original.resolution?.resolvedAt ?? null))) return;
    const atStart = session.current;
    const target = syncState.workspaceTargetSeq;
    const destination = useAppStore.getState();
    if (!isDisplayedWorkspace(destination, task.workspaceId) || destination.activeWorkspaceId !== task.workspaceId) return;
    inFlight.current = true;
    setSaving(id);
    setError(undefined);
    try {
      let result;
      if (id && draft?.headSha) {
        result = await apiClient.resolveUserFeedback(task.workspaceId, task.id, id, {
          conclusion: draft.conclusion.trim(), evidence: draft.evidence.trim(), headSha: draft.headSha,
          expectedResolvedAt: draft.expectedResolvedAt,
        });
      } else {
        const request = attempt?.text === text && attempt.kind === kind
          ? attempt : { text, kind, id: nextClientRequestId('feedback') };
        setAttempt(request);
        result = await apiClient.addUserFeedback(task.workspaceId, task.id, { text, kind, clientRequestId: request.id });
      }
      if (target !== syncState.workspaceTargetSeq || session.current !== atStart) return;
      useAppStore.setState(state => isDisplayedWorkspace(state, task.workspaceId)
        ? { tasks: mergeTaskUpdate(state.tasks, result.task) } : state);
      if (id) {
        setDrafts(current => {
          const next = new Map(current);
          next.delete(id);
          return next;
        });
        setOpenResolution(null);
      } else {
        setText('');
        setAttempt(undefined);
        setAdding(false);
      }
      const movedBack = task.status === 'ready' && result.task.status === 'review';
      const ready = task.status !== 'ready' && result.task.status === 'ready';
      useAppStore.getState().pushToast({
        title: t(id ? 'board.feedback.resolvedToast' : 'board.feedback.addedToast'),
        description: movedBack ? t('board.feedback.returned') : ready ? t('board.feedback.ready') : undefined,
        tone: 'success',
      });
    } catch (reason) {
      if (target !== syncState.workspaceTargetSeq || atStart !== session.current) return;
      const code = reason instanceof ApiClientError ? reason.code : undefined;
      const stale = code === 'SHA_MISMATCH';
      const conflict = code === 'FEEDBACK_UPDATED';
      setError({ id, message: conflict ? t('board.feedback.updatedRetry') : stale ? t('board.feedback.refreshRequired') :
        reason instanceof Error ? reason.message : String(reason) });
      if (stale || conflict) await reload();
    } finally {
      if (atStart === session.current) {
        inFlight.current = false;
        setSaving(undefined);
      }
    }
  }

  const actionable = !closed && !isExternalPrTask(task);
  const blocksMerge = (entry: UserFeedbackEntry) => actionable &&
    entry.kind === 'requirement' && feedbackState(entry, head) !== 'resolved';
  const pending = entries.filter(blocksMerge);
  // Keep the focused textarea mounted when another client moves its
  // entry between groups. Counts and actions still use the live status.
  const primary = !openResolution || closed ? pending :
    entries.filter(entry => entry.id === editing ? !openResolution.inHistory : blocksMerge(entry));
  return {
    task, entries, pending, primary, head, closed, dirty, reset, note, resolutions, count, resume,
    receipt, setReceipt, choice, setChoice,
    text, setText, kind, setKind, adding, setAdding,
    editing, drafts, toggleResolution, changeDraft,
    save, busy, saving, expanded, setExpanded, error, reload,
  };
}

type Editor = ReturnType<typeof useTaskFeedback>;
const link = 'focus-ring inline-flex min-h-6 items-center gap-1 rounded-sm text-[0.71875rem] font-medium text-[var(--accent-fg)] hover:underline disabled:opacity-50 pointer-coarse:min-h-9';
const submit = 'focus-ring inline-flex min-h-7 items-center rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45 pointer-coarse:min-h-10';
const field = 'focus-ring mt-1 block w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2.5 py-2 text-xs leading-relaxed text-[var(--text-primary)]';

function FeedbackDelivery({ editor, pendingNotes }: { editor: Editor; pendingNotes: Delivery[] }) {
  const { t, locale } = useI18n();
  const { task, entries, receipt, setReceipt } = editor;
  const workspace = useAppStore(s => s.activeWorkspace);
  const sendPaneMessage = useAppStore(s => s.sendPaneMessage);
  const sending = usePendingTaskHandoffs(s => s.has(task.id));
  // Free-form feedback is for agent CLIs. Never submit it to a plain shell.
  const targets = workspace?.panes.filter(p =>
    (!orderId(task) || p.id === task.assignedPaneId && p.role === 'dev') && (p.role === 'dev' || p.role === 'advisor') && canReceiveTaskPrompt(p)) ?? [];
  const { choice, setChoice } = editor;
  const target = choice ? targets.find(p => matchesRecipient(p, choice)) :
    targets.find(p => p.id === task.assignedPaneId) ?? targets.find(p => p.role === 'advisor') ?? targets[0];
  const pane = useAppStore(s => s.panes.find(p => p.paneId === target?.id));
  const updates = useAppStore(s => s.receiptUpdates);
  const activeReceipt = useAppStore(s => receipt && s.handoffs.find(h => h.id === receipt.id)) ?? receipt;
  const latest = activeReceipt && applyReceiptUpdate(activeReceipt, updates);
  const problem = latest && deliveryProblem(latest, locale);
  const waiting = pendingNotes.some(note => note.toPaneId === target?.id) ||
    (latest && latest.toPaneId === target?.id && isPendingDelivery(latest));
  const blocked = pane?.status === 'blocked' || pane?.status === 'waiting_input';
  if (choice && !target && targets.length) {
    return (
      <button type="button" data-testid="feedback-reselect" className={link} onClick={() => setChoice(undefined)}>
        {t('board.feedback.reselect')}
      </button>
    );
  }
  if (!target) {
    return (
      <div className="mt-2 flex justify-end">
        <CopyButton text={entries.map(entry => entry.text).join('\n\n')}
          label={t('board.feedback.copy')} data-testid="feedback-copy" size="xs" />
      </div>
    );
  }
  const send = () => {
    const current = useAppStore.getState();
    if (current.activeWorkspace?.id !== task.workspaceId || current.activeWorkspaceId !== task.workspaceId ||
        !current.activeWorkspace.panes.some(p => matchesRecipient(p, target)) ||
        !current.tasks.some(item => item.id === task.id && !item.archived && item.status !== 'done' && !item.mergedSha)) return;
    // The daemon attaches saved entries and worktree context to the note.
    // Keep unsaved text local and leave review rounds unchanged.
    void runTaskHandoff(task, async () => {
      const sent = await sendPaneMessage(target.id, {
        taskId: task.id, kind: 'human_note', ...dispatchPolicy(target),
        text: t(target.role === 'advisor' ? 'board.feedback.advise' : 'board.feedback.revise'),
      });
      if (sent) setReceipt(sent);
    });
  };
  return (
    <div className="mt-3 space-y-1.5 text-[0.71875rem] text-[var(--text-secondary)]">
      <div className="flex flex-wrap items-center gap-2">
        <label className="inline-flex min-w-0 max-w-full items-center gap-2">
          <span className="shrink-0">{t('board.feedback.forward')}</span>
          <select className="focus-ring min-h-7 min-w-0 truncate rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-xs pointer-coarse:min-h-10"
            value={target.id} onChange={event => setChoice(targets.find(p => p.id === event.target.value))} data-testid="feedback-recipient" disabled={sending}>
            {targets.map(pane => (
              <option key={pane.id} value={pane.id}>
                {pane.name}{targets.some(other => other !== pane && other.name === pane.name) && ' · ' + pane.id.slice(-6)}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className={`${link} px-1`} data-testid="feedback-forward" onClick={send}
          disabled={blocked || sending || Boolean(waiting) || editor.busy}>
          <Send className="size-3" aria-hidden="true" />
          {t(pane?.status === 'exited' ? 'board.feedback.queue' : 'board.feedback.send')}
        </button>
      </div>
      {blocked && <p>{t('board.feedback.busy', { name: target.name, status: getPaneStatusLabel(pane.status, locale) })}</p>}
      {latest && !pendingNotes.some(note => note.id === latest.id) && <p role="status" data-testid="feedback-delivery">
        {workspace?.panes.find(p => p.id === latest.toPaneId)?.name ?? latest.toPaneId}
        {' · '}{deliveryLabel(latest, undefined, locale)} · <FeedbackTime iso={latest.createdAt} />
        {problem && <span className="block text-rose-700 dark:text-rose-300">{problem}</span>}
      </p>}
    </div>
  );
}

function FeedbackTime({ iso }: { iso: string }) {
  const { locale } = useI18n();
  const exact = formatExactTimestamp(iso, locale);
  return (
    <time dateTime={iso} title={exact}>
      <span aria-hidden="true">{formatRelativeTime(iso, locale)}</span>
      <span className="sr-only">{exact}</span>
    </time>
  );
}

function FeedbackError({ message }: { message: string }) {
  return <p data-testid="feedback-error" role="alert" className="text-xs text-rose-700 [overflow-wrap:anywhere] dark:text-rose-300">{message}</p>;
}

function ResolutionForm({ entry, editor }: { entry: UserFeedbackEntry; editor: Editor }) {
  const { t } = useI18n();
  const { id } = entry;
  const { head, drafts, changeDraft, busy, error, reload } = editor;
  const draft = drafts.get(id)!;
  const outdated = Boolean(head && draft.headSha !== undefined && head !== draft.headSha);
  const revision = entry.resolution?.resolvedAt ?? null;
  const conflict = revision !== draft.expectedResolvedAt;
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  return (
    <div className="mt-2 space-y-2.5 text-xs text-[var(--text-secondary)]">
      {conflict && !busy && (
        <div data-testid="feedback-resolution-conflict" role="status"
          className="space-y-1 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 leading-relaxed text-amber-800 dark:text-amber-300">
          <p>{t('board.feedback.updated')}</p>
          <button type="button" data-testid="feedback-keep-draft" className={link}
            onClick={() => changeDraft(id, { expectedResolvedAt: revision })}>
            {t('board.feedback.reviewed')}
          </button>
        </div>
      )}
      <label className="block">
        {t('board.feedback.conclusionLabel')}
        <textarea ref={input} data-testid="feedback-resolution-conclusion" rows={2} disabled={busy}
          value={draft.conclusion} onChange={e => changeDraft(id, { conclusion: e.target.value })}
          placeholder={t('board.feedback.conclusionPlaceholder')} className={field} />
      </label>
      <label className="block">
        {t('board.feedback.evidenceLabel')}
        <textarea data-testid="feedback-resolution-evidence" rows={2} disabled={busy}
          value={draft.evidence} onChange={e => changeDraft(id, { evidence: e.target.value })}
          placeholder={t('board.feedback.evidencePlaceholder')} className={field} />
      </label>
      {(!head || draft.headSha === undefined) && (
        <p data-testid="feedback-resolution-head-pending" className="text-[var(--text-muted)]">
          {t('board.feedback.candidateHeadPending')}{' '}
          <button type="button" className={link} onClick={() => void reload()}>{t('board.feedback.checkAgain')}</button>
        </p>
      )}
      {outdated && (
        <div role="status" className="rounded-md bg-amber-500/10 px-2.5 py-2 leading-relaxed text-amber-800 dark:text-amber-300">
          {draft.headSha === null ? t('board.feedback.unboundDraft') :
            t('board.feedback.headChanged', { before: shortSha(draft.headSha), after: shortSha(head) })}{' '}
          <button type="button" data-testid="feedback-use-current-head" disabled={busy} className={link}
            onClick={() => changeDraft(id, { headSha: head })}>
            {t('board.feedback.useCurrent', { sha: shortSha(head) })}
          </button>
        </div>
      )}
      {error?.id === id && !conflict && !outdated && <FeedbackError message={error.message} />}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {draft.headSha && <span className="text-[0.6875rem] text-[var(--text-muted)]">
          {t('board.feedback.boundSha')} <code title={draft.headSha}>{shortSha(draft.headSha)}</code>
        </span>}
        <button type="button" data-testid="feedback-resolve-submit" className={submit}
          disabled={busy || !head || !draft.headSha || outdated || conflict} onClick={() => void editor.save(id)}>
          {t(editor.saving === id ? 'board.feedback.resolving' : 'board.feedback.resolveSubmit')}
        </button>
      </div>
    </div>
  );
}

function FeedbackRow({ entry, editor }: { entry: UserFeedbackEntry; editor: Editor }) {
  const { t } = useI18n();
  const { head, closed, editing, busy, drafts, toggleResolution } = editor;
  const { id, resolution } = entry;
  const state = feedbackState(entry, head);
  const blocking = !closed && !isExternalPrTask(editor.task) && entry.kind === 'requirement' && state !== 'resolved';
  const open = editing === id;
  const saved = hasText(drafts.get(id));
  const status = state === 'outdated' ? 'board.feedback.uncoveredSha' :
    state === 'unchecked' ? 'board.feedback.unchecked' : 'board.feedback.openBlocking';
  return (
    <li data-testid={`feedback-item-${id}`} data-feedback-kind={entry.kind} data-feedback-status={entry.status}
      className="space-y-1.5 py-3 text-xs [overflow-wrap:anywhere] last:pb-0">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.6875rem] text-[var(--text-muted)]">
        {blocking ? (
          <span data-testid={`feedback-blocking-${id}`} className="font-medium text-amber-800 dark:text-amber-300">
            {t(status)}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1">
            {resolution && <CheckCircle2 aria-hidden="true" className="size-3 text-emerald-600 dark:text-emerald-400" />}
            {t(entry.kind === 'suggestion' ? 'board.feedback.kind.suggestion' : 'board.feedback.requirement')}
            {resolution && ` · ${t('board.feedback.status.resolved')}`}
          </span>
        )}
        <FeedbackTime iso={entry.createdAt} />
        {!closed && (
          <button type="button" data-testid={`feedback-resolve-${id}`} className={`${link} ml-auto`}
            disabled={busy} aria-expanded={open} onClick={() => toggleResolution(id)}>
            {t(open ? 'board.feedback.collapse' : saved ? 'board.detailDraft.proof' :
              state === 'outdated' ? 'board.feedback.recheck' : resolution ? 'board.feedback.update' : 'board.feedback.resolveTitle')}
          </button>
        )}
      </div>
      <p data-testid="feedback-original-text" className="whitespace-pre-wrap text-[0.8125rem] leading-relaxed text-[var(--text-primary)]">{entry.text}</p>
      {resolution && (
        <div data-testid="feedback-resolution" className="space-y-1 border-l-2 border-[var(--border-default)] pl-2.5 leading-relaxed text-[var(--text-secondary)]">
          <p className="whitespace-pre-wrap">{resolution.conclusion}</p>
          <p className="whitespace-pre-wrap">{t('board.feedback.evidenceLabel')} · {resolution.evidence}</p>
          <div className="text-[0.6875rem] text-[var(--text-muted)]">
            <code title={resolution.headSha}>{shortSha(resolution.headSha)}</code>
            {' · '}{resolution.resolvedBy.type === 'advisor' ? resolution.resolvedBy.paneName || t('board.feedback.advisor') : t('board.feedback.human')}
            {' · '}<FeedbackTime iso={resolution.resolvedAt} />
          </div>
        </div>
      )}
      {open && !closed && <ResolutionForm entry={entry} editor={editor} />}
    </li>
  );
}

export function TaskFeedbackSection({ editor, sectionRef, pendingNotes }: {
  editor: Editor; sectionRef: Ref<HTMLElement>; pendingNotes: Delivery[];
}) {
  const { t } = useI18n();
  const prefix = useId();
  const { entries, adding, setAdding, kind, setKind, text, setText, busy, error, closed } = editor;
  const addInput = useRef<HTMLTextAreaElement>(null);
  const { expanded, setExpanded } = editor;
  useEffect(() => { if (adding) addInput.current?.focus(); }, [adding]);
  const pending = editor.pending;
  const primaryIds = new Set(editor.primary.map(entry => entry.id));
  const other = entries.filter(entry => !primaryIds.has(entry.id));
  const hasOtherDraft = other.some(e => hasText(editor.drafts.get(e.id)));
  if (closed && !entries.length && !editor.dirty) return null;

  return (
    <section ref={sectionRef} tabIndex={-1} aria-labelledby={prefix} data-testid="task-feedback-section"
      className={`focus-ring scroll-mt-4 rounded-lg border px-3.5 py-2.5 ${pending.length
        ? 'border-amber-500/30 bg-amber-500/[0.045]'
        : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/20'}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={prefix} className="text-xs font-medium text-[var(--text-primary)]">{t('board.feedback.title')}</h3>
        {pending.length > 0 && <span className="text-[0.6875rem] font-medium text-amber-800 dark:text-amber-300">
          {t('board.feedback.pendingCount', { count: pending.length })}
        </span>}
        {!closed && (
          <button type="button" data-testid="feedback-add-toggle" aria-expanded={adding} disabled={busy}
            className={`${link} ml-auto`} onClick={() => setAdding(!adding)}>
            <MessageSquarePlus aria-hidden="true" className="size-3.5" />
            {t(adding ? 'board.feedback.collapse' : text.trim() ? 'board.detailDraft.note' : 'board.feedback.addSubmit')}
          </button>
        )}
      </div>
      {closed && editor.dirty && (
        <div data-testid="feedback-closed-drafts" className="mt-2 space-y-1 text-xs text-[var(--text-secondary)]">
          <p role="status">{t('board.feedback.closedDraft')}</p>
          {[text, ...[...editor.drafts.values()].map(draft => [draft.conclusion, draft.evidence].join('\n'))]
            .filter(value => value.trim()).map((value, index) => (
              <p key={index} className="select-text whitespace-pre-wrap rounded border border-[var(--border-subtle)] p-2 [overflow-wrap:anywhere]">{value}</p>
            ))}
        </div>
      )}
      {adding && !closed && (
        <div className="mt-2 space-y-2 pb-1 text-xs text-[var(--text-secondary)]">
          <label className="block">
            <span className="sr-only">{t('board.feedback.addLabel')}</span>
            <textarea ref={addInput} data-testid="feedback-input" rows={3} value={text} disabled={busy}
              onChange={e => setText(e.target.value)} placeholder={t('board.feedback.addPlaceholder')} className={field} />
          </label>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {(['requirement', 'suggestion'] as const).map(value => (
              <label key={value} className="inline-flex min-h-7 cursor-pointer items-center gap-1.5 pointer-coarse:min-h-10">
                <input type="radio" name={prefix} data-testid={`feedback-kind-${value}`} disabled={busy}
                  checked={kind === value} onChange={() => setKind(value)} />
                {t(value === 'requirement' ? 'board.feedback.kind.requirement' : 'board.feedback.kind.suggestion')}
              </label>
            ))}
            <button type="button" data-testid="feedback-submit" className={`${submit} ml-auto`} disabled={busy || !text.trim()}
              onClick={() => void editor.save(null)}>
              {t(editor.saving === null ? 'board.feedback.adding' : 'board.feedback.addSubmit')}
            </button>
          </div>
          <p className="text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
            {t(kind === 'requirement' ? 'board.feedback.requirementHint' : 'board.feedback.suggestionHint')}
          </p>
          {error?.id === null && <FeedbackError message={error.message} />}
        </div>
      )}
      {editor.primary.length > 0 && (
        <ul data-testid="feedback-list" className="mt-2 divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
          {editor.primary.map(entry => <FeedbackRow key={entry.id} entry={entry} editor={editor} />)}
        </ul>
      )}
      {!closed && !isExternalPrTask(editor.task) && (pending.length > 0 || other.some(e => e.status === 'open')) && (
        <FeedbackDelivery editor={editor} pendingNotes={pendingNotes} />
      )}
      {other.length > 0 && (
        <div className="mt-2 border-t border-[var(--border-subtle)] pt-2">
          <button type="button" data-testid="feedback-history-toggle" className={link}
            aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            <ChevronDown aria-hidden="true" className={`size-3.5 ${expanded ? '' : '-rotate-90'}`} />
            {t('board.feedback.history', { count: other.length })}
            {hasOtherDraft && !expanded && ` · ${t('board.feedback.resume')}`}
          </button>
          {expanded && (
            <ul className="divide-y divide-[var(--border-subtle)]">
              {other.map(entry => <FeedbackRow key={entry.id} entry={entry} editor={editor} />)}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
