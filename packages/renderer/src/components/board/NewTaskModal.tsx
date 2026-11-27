import {
  useEffect,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { GitBranch, Send, Tag, X } from 'lucide-react';
import {
  KANBAN_COLUMNS,
  type TaskAttachment,
  type TaskPriority,
  type TaskStatus,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { getPriorityLabel, getTaskStatusLabel } from '../../utils/format';
import {
  inspectDroppedNativeAttachments,
  isFileDragEvent,
  mergeAttachments,
  readNativeAttachmentsOnPaste,
} from '../../utils/nativeAttachments';
import { NativeAttachmentStrip } from '../common/NativeAttachmentStrip';

type DispatchTarget = 'none' | 'advisor' | 'dev';

interface NewTaskModalProps {
  open: boolean;
  onClose: () => void;
}

export function NewTaskModal({ open, onClose }: NewTaskModalProps) {
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const createTask = useAppStore((s) => s.createTask);
  const handoffTask = useAppStore((s) => s.handoffTask);

  const advisorPane = activeWorkspace?.panes.find((p) => p.role === 'advisor');
  const devPane =
    activeWorkspace?.panes.find((p) => p.role === 'dev') ?? activeWorkspace?.panes[0];
  const defaultDispatchTarget: DispatchTarget = advisorPane ? 'advisor' : 'none';

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<TaskPriority>('medium');
  const [status, setStatus] = useState<TaskStatus>('inbox');
  const [labelsInput, setLabelsInput] = useState('');
  const [branchName, setBranchName] = useState('');
  const [attachments, setAttachments] = useState<TaskAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [dispatchTarget, setDispatchTarget] = useState<DispatchTarget>(defaultDispatchTarget);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setDispatchTarget(advisorPane ? 'advisor' : 'none');
  }, [open, advisorPane?.id]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  if (!open || !activeWorkspace) return null;

  const effectiveDispatchTarget: DispatchTarget =
    dispatchTarget === 'advisor' && !advisorPane
      ? devPane
        ? 'dev'
        : 'none'
      : dispatchTarget === 'dev' && !devPane
        ? 'none'
        : dispatchTarget;
  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
  const submitShortcut = isMac ? '⌘↵' : 'Ctrl↵';

  const submitTask = async () => {
    if (!title.trim() || submitting) return;
    setSubmitting(true);
    try {
      const labels = labelsInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const initialStatus: TaskStatus =
        effectiveDispatchTarget === 'dev'
          ? 'active'
          : effectiveDispatchTarget === 'advisor'
            ? 'inbox'
            : status;

      const created = await createTask({
        title: title.trim(),
        description: description.trim(),
        priority,
        status: initialStatus,
        labels,
        ...(attachments.length > 0 ? { attachments } : {}),
        branchName: branchName.trim() || undefined,
      });

      if (created && effectiveDispatchTarget === 'advisor' && advisorPane) {
        await handoffTask(created.id, {
          toPaneId: advisorPane.id,
          kind: 'assign',
          message: `New incoming task [${created.title}]: ${created.description || 'Please inspect the board and codebase, triage/split if needed, and assign Dev via `24h handoff dev ... --kind assign`.'}`,
          ...(attachments.length > 0 ? { attachments } : {}),
          respectDraftShield: true,
        });
      } else if (created && effectiveDispatchTarget === 'dev' && devPane) {
        await handoffTask(created.id, {
          toPaneId: devPane.id,
          kind: 'assign',
          message: `Task [${created.title}]: ${created.description || 'Please inspect and implement according to repo conventions.'}`,
          ...(attachments.length > 0 ? { attachments } : {}),
          respectDraftShield: true,
        });
      }

      if (created) {
        setTitle('');
        setDescription('');
        setLabelsInput('');
        setBranchName('');
        setAttachments([]);
        setDispatchTarget(advisorPane ? 'advisor' : 'none');
        onClose();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitTask();
  };

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void submitTask();
    }
  };

  const handlePaste = async (e: ClipboardEvent<HTMLFormElement>) => {
    const pasted = await readNativeAttachmentsOnPaste(e);
    if (pasted.length > 0) {
      setAttachments((prev) => mergeAttachments(prev, pasted));
    }
  };

  const handleModalDrop = async (e: DragEvent<HTMLDivElement>) => {
    if (!isFileDragEvent(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    const dropped = await inspectDroppedNativeAttachments(e.dataTransfer);
    if (dropped.length > 0) {
      setAttachments((prev) => mergeAttachments(prev, dropped));
    }
  };

  return (
    <div
      data-testid="new-task-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-task-modal-title"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 px-4 pt-[12vh] backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        onDragOver={(e) => {
          if (!isFileDragEvent(e.dataTransfer)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          setDragOver(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setDragOver(false);
        }}
        onDrop={(e) => {
          void handleModalDrop(e);
        }}
        className={`w-full max-w-xl overflow-hidden rounded-xl border bg-[var(--bg-surface)] shadow-2xl transition ${
          dragOver
            ? 'border-[var(--accent)] ring-2 ring-[var(--accent)]/30'
            : 'border-[var(--border-default)]'
        }`}
      >
        {/* Quiet Breadcrumb Header */}
        <div className="flex items-center justify-between px-5 pb-2 pt-3.5">
          <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
            <span className="font-medium text-[var(--text-secondary)]">
              {activeWorkspace.name}
            </span>
            <span aria-hidden="true" className="text-[var(--text-faint)]">
              /
            </span>
            <h3 id="new-task-modal-title" className="font-medium text-[var(--text-primary)]">
              {t('board.newTask')}
            </h3>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label={t('board.newTaskModal.closeAria')}
            className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          onKeyDown={handleComposerKeyDown}
          onPaste={(e) => {
            void handlePaste(e);
          }}
        >
          {/* Linear-Style Borderless Composer Body */}
          <div className="space-y-2 px-5 pb-4 pt-1">
            <input
              type="text"
              autoFocus
              required
              data-testid="task-title-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('board.newTaskModal.titlePlaceholder')}
              aria-label={t('board.newTaskModal.titleAria')}
              className="w-full bg-transparent text-[15px] font-medium tracking-[-0.01em] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:outline-none"
            />

            <textarea
              rows={4}
              data-testid="task-desc-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('board.newTaskModal.descPlaceholder')}
              aria-label={t('board.newTaskModal.descAria')}
              className="w-full resize-none bg-transparent text-[13px] leading-relaxed text-[var(--text-secondary)] placeholder:text-[var(--text-faint)] focus:outline-none"
            />

            {/* Native Local File / Clipboard Image Attachments */}
            <NativeAttachmentStrip
              attachments={attachments}
              onChange={setAttachments}
              defaultPath={activeWorkspace.repoPath}
              showEmptyPicker
              testIdPrefix="new-task-attachments"
            />

            {/* Compact Property Pill Row */}
            <div className="flex flex-wrap items-center gap-2 pt-2">
              <select
                data-testid="task-priority-select"
                aria-label={t('board.field.priority')}
                value={priority}
                onChange={(e) => setPriority(e.target.value as TaskPriority)}
                className="h-7 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-default)] focus:border-[var(--accent)] focus:outline-none"
              >
                <option value="urgent">{getPriorityLabel('urgent', locale)}</option>
                <option value="high">{getPriorityLabel('high', locale)}</option>
                <option value="medium">{getPriorityLabel('medium', locale)}</option>
                <option value="low">{getPriorityLabel('low', locale)}</option>
              </select>

              <select
                data-testid="task-status-select"
                aria-label={t('board.newTaskModal.initialColumnAria')}
                disabled={effectiveDispatchTarget !== 'none'}
                title={
                  effectiveDispatchTarget === 'dev'
                    ? t('board.newTaskModal.dispatchedStartsActive')
                    : effectiveDispatchTarget === 'advisor'
                      ? t('board.newTaskModal.advisorStartsInbox')
                      : t('board.newTaskModal.initialColumnTitle')
                }
                value={
                  effectiveDispatchTarget === 'dev'
                    ? 'active'
                    : effectiveDispatchTarget === 'advisor'
                      ? 'inbox'
                      : status
                }
                onChange={(e) => setStatus(e.target.value as TaskStatus)}
                className="h-7 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-default)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-55"
              >
                {KANBAN_COLUMNS.map((col) => (
                  <option key={col} value={col}>
                    {getTaskStatusLabel(col, locale)}
                  </option>
                ))}
              </select>

              <div className="relative flex items-center">
                <Tag
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--text-faint)]"
                />
                <input
                  type="text"
                  value={labelsInput}
                  onChange={(e) => setLabelsInput(e.target.value)}
                  placeholder={t('board.newTaskModal.labelsPlaceholder')}
                  aria-label={t('board.field.labels')}
                  className="h-7 w-32 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 pl-6 pr-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition hover:border-[var(--border-default)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>

              <div className="relative flex min-w-[148px] flex-1 items-center">
                <GitBranch
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2 h-3 w-3 text-[var(--text-faint)]"
                />
                <input
                  type="text"
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                  placeholder={t('board.newTaskModal.branchPlaceholder')}
                  aria-label={t('board.newTaskModal.branchAria')}
                  className="font-mono-code h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 pl-6 pr-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition hover:border-[var(--border-default)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
            </div>
          </div>

          {/* Footer: Unified Intake Route Selector on left, Cancel & Create Task on right */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg-rail)]/50 px-5 py-3">
            {advisorPane || devPane ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)]">
                  <Send className="h-3 w-3 text-[var(--accent-fg)]" />
                  <span>{t('board.newTaskModal.dispatchLabel')}</span>
                </span>
                <div
                  role="radiogroup"
                  aria-label={t('board.newTaskModal.dispatchLabel')}
                  className="inline-flex rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5"
                >
                  {advisorPane && (
                    <button
                      type="button"
                      role="radio"
                      aria-checked={effectiveDispatchTarget === 'advisor'}
                      data-testid="new-task-route-advisor"
                      disabled={submitting}
                      onClick={() => setDispatchTarget('advisor')}
                      className={`h-6 rounded px-2 text-[11px] font-medium transition ${
                        effectiveDispatchTarget === 'advisor'
                          ? 'bg-[var(--accent)] text-white shadow-2xs'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {t('board.newTaskModal.dispatchAdvisor', { name: advisorPane.name })}
                    </button>
                  )}
                  {devPane && (
                    <button
                      type="button"
                      role="radio"
                      aria-checked={effectiveDispatchTarget === 'dev'}
                      data-testid="new-task-route-dev"
                      disabled={submitting}
                      onClick={() => setDispatchTarget('dev')}
                      className={`h-6 rounded px-2 text-[11px] font-medium transition ${
                        effectiveDispatchTarget === 'dev'
                          ? 'bg-[var(--accent)] text-white shadow-2xs'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {t('board.newTaskModal.dispatchDev', { name: devPane.name })}
                    </button>
                  )}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={effectiveDispatchTarget === 'none'}
                    data-testid="new-task-route-none"
                    disabled={submitting}
                    onClick={() => setDispatchTarget('none')}
                    className={`h-6 rounded px-2 text-[11px] font-medium transition ${
                      effectiveDispatchTarget === 'none'
                        ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {t('board.newTaskModal.dispatchNone')}
                  </button>
                </div>
              </div>
            ) : (
              <span />
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="h-7 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                data-testid="create-task-submit"
                disabled={submitting || !title.trim()}
                className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 text-xs font-semibold text-white shadow-2xs transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <span>
                  {submitting ? t('board.newTaskModal.creating') : t('board.newTaskModal.create')}
                </span>
                {!submitting && (
                  <kbd className="font-mono-code rounded bg-white/15 px-1 py-0.5 text-[10px] font-normal leading-none text-white/90">
                    {submitShortcut}
                  </kbd>
                )}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
