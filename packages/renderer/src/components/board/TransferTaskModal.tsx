import { useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { AlertCircle } from 'lucide-react';
import type { Task, TransferTaskRequest, WorkspaceConfig } from '@24hours/shared';
import { ApiClientError } from '../../api/client';
import { useI18n, type TranslationKey } from '../../i18n';

interface TransferTaskModalProps {
  task: Task;
  targets: readonly WorkspaceConfig[];
  onTransfer: (payload: TransferTaskRequest) => Promise<void>;
  onClose: () => void;
}

const FOCUS_CLASS = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-fg)] forced-colors:focus-visible:outline-[Highlight]';

function transferErrorKey(error: unknown): TranslationKey {
  if (!(error instanceof ApiClientError) || error.status !== 409 || error.code !== 'TASK_TRANSFER_HAS_CODE_CHANGES') {
    return 'board.transferTask.error.generic';
  }
  const details = error.details;
  const reason = details && typeof details === 'object' && 'reason' in details ? details.reason : undefined;
  switch (reason) {
    case 'dirty': return 'board.transferTask.error.dirty';
    case 'ahead': return 'board.transferTask.error.ahead';
    case 'in_use': return 'board.transferTask.error.in_use';
    default: return 'board.transferTask.error.unverifiable';
  }
}

export function TransferTaskModal({ task, targets, onTransfer, onClose }: TransferTaskModalProps) {
  const { t } = useI18n();
  const [targetWorkspaceId, setTargetWorkspaceId] = useState(() => targets[0]?.id ?? '');
  const [dispatchToAdvisor, setDispatchToAdvisor] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<TranslationKey | null>(null);
  const pending = useRef(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const id = useId();
  const titleId = `${id}-title`;
  const taskTitleId = `${id}-task`;
  const selectId = `${id}-workspace`;
  const advisorHintId = `${id}-advisor-hint`;
  const target = targets.find((workspace) => workspace.id === targetWorkspaceId);
  const hasAdvisor = target?.panes.some((pane) => pane.role === 'advisor') ?? false;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    selectRef.current?.focus({ preventScroll: true });
    return () => dialog.close();
  }, []);

  useLayoutEffect(() => {
    if (submitting) formRef.current?.focus({ preventScroll: true });
    else if (error) {
      const target = submitRef.current?.disabled ? selectRef.current : submitRef.current;
      target?.focus({ preventScroll: true });
    }
  }, [submitting, error]);

  const dismiss = () => {
    if (!pending.current) onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      dismiss();
    } else if (event.key === 'Tab') {
      const controls = event.currentTarget.querySelectorAll<HTMLElement>('select:not(:disabled), input:not(:disabled), button:not(:disabled)');
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!first || document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!target || pending.current) return;
    pending.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await onTransfer({ targetWorkspaceId, dispatchToAdvisor: hasAdvisor && dispatchToAdvisor });
      onClose();
    } catch (error) {
      setError(transferErrorKey(error));
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      data-testid="transfer-task-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={taskTitleId}
      aria-busy={submitting}
      onKeyDown={handleKeyDown}
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      onMouseDown={(event) => { if (event.target === event.currentTarget) dismiss(); }}
      className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xl backdrop:bg-black/55 forced-colors:border-[CanvasText]"
    >
      <form ref={formRef} tabIndex={-1} onSubmit={(event) => void submit(event)} className="space-y-4 p-5 outline-none">
        <div>
          <h2 id={titleId} className="text-sm font-semibold">{t('board.transferTask.title')}</h2>
          <p id={taskTitleId} className="mt-1 text-xs leading-relaxed [overflow-wrap:anywhere] text-[var(--text-secondary)]">{task.title}</p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor={selectId} className="block text-xs font-medium">
            {t('board.transferTask.targetWorkspace')}
          </label>
          <select
            ref={selectRef}
            id={selectId}
            data-testid="transfer-task-workspace-select"
            value={targetWorkspaceId}
            disabled={submitting}
            onChange={(event) => {
              setTargetWorkspaceId(event.target.value);
              setError(null);
            }}
            className={`h-9 w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 text-sm disabled:opacity-60 forced-colors:border-[ButtonText] [@media(pointer:coarse)]:h-11 ${FOCUS_CLASS}`}
          >
            {!target && <option value={targetWorkspaceId} disabled>{t('board.newTaskModal.targetUnavailable')}</option>}
            {targets.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
          </select>
        </div>

        <div>
          <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] [@media(pointer:coarse)]:min-h-11">
            <input
              type="checkbox"
              data-testid="transfer-task-dispatch-advisor"
              checked={hasAdvisor && dispatchToAdvisor}
              disabled={!hasAdvisor || submitting}
              aria-describedby={target && !hasAdvisor ? advisorHintId : undefined}
              onChange={(event) => setDispatchToAdvisor(event.target.checked)}
              className={`size-4 shrink-0 accent-[var(--accent-fg)] ${FOCUS_CLASS}`}
            />
            {t('board.transferTask.dispatchAdvisor')}
          </label>
          {target && !hasAdvisor && (
            <p id={advisorHintId} className="mt-1 pl-6 text-xs leading-relaxed text-[var(--text-muted)]">
              {t('board.transferTask.noAdvisor')}
            </p>
          )}
        </div>

        {error && (
          <p role="alert" className="flex items-start gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs leading-relaxed text-rose-700 dark:text-rose-300 forced-colors:border-[CanvasText]">
            <AlertCircle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            {t(error)}
          </p>
        )}

        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <button
            type="button"
            data-testid="transfer-task-cancel"
            disabled={submitting}
            onClick={dismiss}
            className={`min-h-8 rounded-md border border-[var(--border-subtle)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50 forced-colors:border-[ButtonText] [@media(pointer:coarse)]:min-h-11 ${FOCUS_CLASS}`}
          >
            {t('common.cancel')}
          </button>
          <button
            ref={submitRef}
            type="submit"
            data-testid="transfer-task-submit"
            disabled={submitting || !target}
            className={`min-h-8 rounded-md border border-transparent bg-[var(--accent)] px-3.5 text-xs font-medium text-white hover:brightness-110 disabled:opacity-50 forced-colors:border-[ButtonText] [@media(pointer:coarse)]:min-h-11 ${FOCUS_CLASS}`}
          >
            {t(submitting ? 'board.transferTask.submitting' : 'board.transferTask.title')}
          </button>
        </div>
      </form>
    </dialog>
  );
}
