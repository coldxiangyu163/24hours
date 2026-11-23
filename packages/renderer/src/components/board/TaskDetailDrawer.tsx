import { useState, useEffect, useCallback } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowRight,
  CheckCircle2,
  ClipboardCheck,
  ExternalLink,
  Save,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import {
  KANBAN_COLUMNS,
  shouldEscalateReview,
  type HandoffEvent,
  type Task,
  type TaskEvent,
  type TaskPriority,
  type TaskStatus,
} from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useAppStore } from '../../store/appStore';
import {
  formatDurationMs,
  formatRelativeTime,
  HANDOFF_DELIVERY_META,
  HANDOFF_KIND_LABELS,
  ROLE_META,
  shortSha,
  TASK_STATUS_LABELS,
} from '../../utils/format';
import { MergeGateCard } from './MergeGateCard';

interface TaskDetailDrawerProps {
  task: Task;
  onClose: () => void;
}

export function TaskDetailDrawer({ task, onClose }: TaskDetailDrawerProps) {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const updateTask = useAppStore((s) => s.updateTask);
  const deleteTask = useAppStore((s) => s.deleteTask);
  const handoffTask = useAppStore((s) => s.handoffTask);
  const recordReview = useAppStore((s) => s.recordReview);
  const focusPane = useAppStore((s) => s.focusPane);
  const pushToast = useAppStore((s) => s.pushToast);

  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description);
  const [priority, setPriority] = useState<TaskPriority>(task.priority);
  const [status, setStatus] = useState<TaskStatus>(task.status);
  const [saving, setSaving] = useState(false);

  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [taskHandoffs, setTaskHandoffs] = useState<HandoffEvent[]>([]);
  const [verifying, setVerifying] = useState(false);
  const [dispatching, setDispatching] = useState(false);

  // Record review verdict form
  const [reviewFormOpen, setReviewFormOpen] = useState(false);
  const [reviewDecision, setReviewDecision] = useState<
    'approved' | 'changes_requested' | 'escalated'
  >('approved');
  const [reviewSummary, setReviewSummary] = useState('');
  const [reviewerPaneId, setReviewerPaneId] = useState('');

  // Ask advisor prompt
  const [advisorPromptOpen, setAdvisorPromptOpen] = useState(false);
  const [advisorPrompt, setAdvisorPrompt] = useState('');

  const panes = activeWorkspace?.panes ?? [];
  const devPane = panes.find((p) => p.role === 'dev');
  const reviewPane = panes.find((p) => p.role === 'review');
  const advisorPane = panes.find((p) => p.role === 'advisor');

  useEffect(() => {
    setTitle(task.title);
    setDescription(task.description);
    setPriority(task.priority);
    setStatus(task.status);
  }, [task.id, task.title, task.description, task.priority, task.status]);

  useEffect(() => {
    if (!reviewerPaneId) {
      const preferred = reviewPane ?? advisorPane ?? panes[0];
      if (preferred) {
        setReviewerPaneId(preferred.id);
      }
    }
  }, [reviewerPaneId, reviewPane, advisorPane, panes]);

  const loadDetail = useCallback(async () => {
    if (!activeWorkspace) return;
    try {
      const detail = await apiClient.getTaskDetail(activeWorkspace.id, task.id);
      setEvents(detail.events ?? []);
      setTaskHandoffs(detail.handoffs ?? []);
    } catch {
      // ignore if detail endpoint momentarily unavailable
    }
  }, [activeWorkspace, task.id]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail, task.updatedAt]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  if (!activeWorkspace) return null;

  const isDirty =
    title.trim() !== task.title ||
    description !== task.description ||
    priority !== task.priority ||
    status !== task.status;

  const escalated =
    task.lastReviewVerdict?.decision === 'escalated' ||
    (task.reviewRound > 0 && shouldEscalateReview(task.reviewRound, task.maxReviewRounds));

  const handleSave = async () => {
    if (!title.trim()) return;
    setSaving(true);
    try {
      const updated = await updateTask(task.id, {
        title: title.trim(),
        description,
        priority,
        status,
      });
      if (updated) {
        pushToast({ title: 'Task saved', tone: 'success' });
        await loadDetail();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDispatchDev = async () => {
    if (!devPane) return;
    setDispatching(true);
    try {
      await handoffTask(task.id, {
        toPaneId: devPane.id,
        kind: 'assign',
        message: `Work on task "${task.title}": ${task.description || 'Follow repo AGENTS.md conventions and hand off to Review when ready.'}`,
        respectDraftShield: true,
      });
      await loadDetail();
    } finally {
      setDispatching(false);
    }
  };

  const handleHandoffReview = async () => {
    if (!reviewPane) return;
    setDispatching(true);
    try {
      await handoffTask(task.id, {
        fromPaneId: devPane?.id,
        toPaneId: reviewPane.id,
        kind: 'review_request',
        message: `Please review task "${task.title}" (round ${task.reviewRound + 1}/${task.maxReviewRounds}). Focus on real bugs, regressions, and test coverage.`,
        respectDraftShield: true,
      });
      await loadDetail();
    } finally {
      setDispatching(false);
    }
  };

  const handleAskAdvisor = async () => {
    if (!advisorPane) return;
    setDispatching(true);
    try {
      const text =
        advisorPrompt.trim() ||
        `Please advise on task "${task.title}": inspect Dev & Review progress via \`24h read\`, resolve ambiguity or review deadlock, and summarize next step.`;
      const ok = await handoffTask(task.id, {
        toPaneId: advisorPane.id,
        kind: 'advisor_escalation',
        message: text,
        respectDraftShield: true,
      });
      if (ok) {
        setAdvisorPrompt('');
        setAdvisorPromptOpen(false);
      }
      await loadDetail();
    } finally {
      setDispatching(false);
    }
  };

  const handleRunVerify = async () => {
    setVerifying(true);
    try {
      const res = await apiClient.verifyTask(activeWorkspace.id, task.id);
      useAppStore.setState((s) => ({
        tasks: s.tasks.map((t) => (t.id === res.task.id ? res.task : t)),
      }));
      pushToast({
        title: res.result.passed ? 'Verification passed' : 'Verification failed',
        description: `Bound to SHA ${shortSha(res.result.headSha)} (${res.result.steps.length} steps)`,
        tone: res.result.passed ? 'success' : 'error',
      });
      await loadDetail();
    } catch (err) {
      pushToast({
        title: 'Verification error',
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setVerifying(false);
    }
  };

  const handleSubmitReview = async () => {
    if (!reviewerPaneId || !reviewSummary.trim()) return;
    setDispatching(true);
    try {
      // Omit headSha so the daemon resolves the live HEAD of the task worktree.
      const ok = await recordReview(task.id, {
        reviewerPaneId,
        decision: reviewDecision,
        summary: reviewSummary.trim(),
      });
      if (ok) {
        setReviewSummary('');
        setReviewFormOpen(false);
        await loadDetail();
      }
    } finally {
      setDispatching(false);
    }
  };

  // Merge chronological timeline of events + handoffs
  const timeline = [
    ...events.map((ev) => ({
      id: `ev-${ev.id}`,
      createdAt: ev.createdAt,
      badge: ev.type.replace(/_/g, ' '),
      actor: ev.actor,
      text: ev.summary,
      escalated: ev.type === 'escalated',
      deliveryStatus: undefined as HandoffEvent['deliveryStatus'] | undefined,
      deliveryError: undefined as string | undefined,
    })),
    ...taskHandoffs.map((h) => ({
      id: `ho-${h.id}`,
      createdAt: h.createdAt,
      badge: HANDOFF_KIND_LABELS[h.kind],
      actor: `${h.fromRole ?? 'human'} → ${h.toRole}`,
      text: h.message,
      escalated: h.escalatedToAdvisor,
      deliveryStatus: h.deliveryStatus,
      deliveryError: h.deliveryError || h.error || undefined,
    })),
  ].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  return (
    <div
      data-testid="task-detail-drawer"
      className="fixed inset-0 z-40 flex justify-end bg-black/50 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="flex h-full w-full max-w-xl flex-col border-l border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl">
        {/* Drawer Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-5 py-3">
          <div className="flex items-center gap-2">
            <span className="font-mono-code rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[11px] text-[var(--text-muted)]">
              {task.id.slice(0, 8)}
            </span>
            <span
              data-testid="drawer-review-rounds"
              className={`font-mono-code inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${
                escalated
                  ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
                  : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
              }`}
            >
              {escalated && <AlertTriangle className="h-3 w-3" />}
              R{task.reviewRound}/{task.maxReviewRounds}
              {escalated ? ' · Escalated' : ''}
            </span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid="task-archive-button"
              onClick={() => void updateTask(task.id, { archived: !task.archived })}
              className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              title={task.archived ? 'Unarchive task' : 'Archive task'}
            >
              {task.archived ? (
                <ArchiveRestore className="h-4 w-4" />
              ) : (
                <Archive className="h-4 w-4" />
              )}
            </button>
            <button
              type="button"
              data-testid="task-delete-button"
              onClick={() => void deleteTask(task.id)}
              className="rounded p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-500"
              title="Delete task"
            >
              <Trash2 className="h-4 w-4" />
            </button>
            <button
              type="button"
              data-testid="close-task-drawer"
              onClick={onClose}
              className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {/* Quick jump to live panes */}
          {panes.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-[var(--text-muted)]">
                Jump to pane:
              </span>
              {panes.map((p) => {
                const roleMeta = ROLE_META[p.role] ?? ROLE_META.custom;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      focusPane(p.id, true);
                      onClose();
                    }}
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition hover:opacity-85 ${roleMeta.badgeClass}`}
                  >
                    <span>{p.name}</span>
                    <ExternalLink className="h-2.5 w-2.5" />
                  </button>
                );
              })}
            </div>
          )}

          {/* Editable metadata */}
          <div className="space-y-3">
            <input
              type="text"
              data-testid="drawer-title-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-sm font-semibold text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
            />
            <textarea
              rows={3}
              data-testid="drawer-desc-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Add task details, reproduction notes, or acceptance criteria..."
              className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-xs leading-relaxed text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
            />

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-muted)]">
                  Column Status
                </label>
                <select
                  data-testid="drawer-status-select"
                  value={status}
                  onChange={(e) => setStatus(e.target.value as TaskStatus)}
                  className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                >
                  {KANBAN_COLUMNS.map((col) => (
                    <option key={col} value={col}>
                      {TASK_STATUS_LABELS[col]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-muted)]">
                  Priority
                </label>
                <select
                  data-testid="drawer-priority-select"
                  value={priority}
                  onChange={(e) => setPriority(e.target.value as TaskPriority)}
                  className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                >
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                  <option value="urgent">Urgent</option>
                </select>
              </div>
            </div>

            {isDirty && (
              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="drawer-save-button"
                  disabled={saving}
                  onClick={() => void handleSave()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" />
                  <span>{saving ? 'Saving...' : 'Save Changes'}</span>
                </button>
              </div>
            )}
          </div>

          {/* 1-Click Workflow Actions */}
          <section className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Pane-Native Actions
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                data-testid="task-dispatch-dev"
                disabled={dispatching || !devPane}
                title={devPane ? `Dispatch task to ${devPane.name}` : 'No Dev pane in this squad'}
                onClick={() => void handleDispatchDev()}
                className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-45 dark:text-emerald-300"
              >
                <Send className="h-3.5 w-3.5" />
                <span>Dispatch to Dev</span>
              </button>

              <button
                type="button"
                data-testid="task-handoff-review"
                disabled={dispatching || !reviewPane}
                title={
                  reviewPane
                    ? `Handoff task to ${reviewPane.name}`
                    : 'No Review pane in this squad'
                }
                onClick={() => void handleHandoffReview()}
                className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/35 bg-amber-500/12 px-2.5 py-1.5 text-xs font-medium text-amber-700 hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-45 dark:text-amber-300"
              >
                <ArrowRight className="h-3.5 w-3.5" />
                <span>
                  Handoff to Review (R{task.reviewRound}/{task.maxReviewRounds})
                </span>
              </button>

              <button
                type="button"
                data-testid="task-ask-advisor"
                disabled={dispatching || !advisorPane}
                title={
                  advisorPane
                    ? `Ask ${advisorPane.name} for guidance`
                    : 'No Advisor pane in this squad'
                }
                onClick={() => {
                  if (advisorPane) setAdvisorPromptOpen((v) => !v);
                }}
                className="inline-flex items-center gap-1.5 rounded-md border border-cyan-500/35 bg-cyan-500/12 px-2.5 py-1.5 text-xs font-medium text-cyan-700 hover:bg-cyan-500/20 disabled:cursor-not-allowed disabled:opacity-45 dark:text-cyan-300"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>Ask Advisor</span>
              </button>

              <button
                type="button"
                data-testid="task-run-verify"
                disabled={verifying}
                onClick={() => void handleRunVerify()}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-app)] disabled:opacity-50"
              >
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
                <span>{verifying ? 'Verifying...' : 'Run Verify'}</span>
              </button>

              <button
                type="button"
                data-testid="task-record-review-toggle"
                onClick={() => setReviewFormOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-app)]"
              >
                <ClipboardCheck className="h-3.5 w-3.5 text-amber-500" />
                <span>Record Review Verdict</span>
              </button>
            </div>

            {/* Inline Ask Advisor composer */}
            {advisorPromptOpen && advisorPane && (
              <div className="space-y-2 rounded-md border border-cyan-500/30 bg-[var(--bg-surface)] p-2.5">
                <textarea
                  rows={2}
                  value={advisorPrompt}
                  onChange={(e) => setAdvisorPrompt(e.target.value)}
                  placeholder="Optional question for Advisor (leave blank for automatic check-in)..."
                  className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2 text-xs text-[var(--text-primary)]"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setAdvisorPromptOpen(false)}
                    className="rounded px-2 py-1 text-xs text-[var(--text-muted)]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    data-testid="confirm-ask-advisor"
                    onClick={() => void handleAskAdvisor()}
                    className="rounded bg-cyan-600 px-3 py-1 text-xs font-medium text-white hover:bg-cyan-500"
                  >
                    Send to Advisor
                  </button>
                </div>
              </div>
            )}

            {/* Inline Record Review Verdict form */}
            {reviewFormOpen && (
              <div
                data-testid="record-review-form"
                className="space-y-2.5 rounded-md border border-amber-500/30 bg-[var(--bg-surface)] p-3"
              >
                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={reviewerPaneId}
                    onChange={(e) => setReviewerPaneId(e.target.value)}
                    className="rounded border border-[var(--border-strong)] bg-[var(--bg-app)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  >
                    {panes.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.role})
                      </option>
                    ))}
                  </select>
                  <select
                    data-testid="review-decision-select"
                    value={reviewDecision}
                    onChange={(e) =>
                      setReviewDecision(
                        e.target.value as 'approved' | 'changes_requested' | 'escalated',
                      )
                    }
                    className="rounded border border-[var(--border-strong)] bg-[var(--bg-app)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  >
                    <option value="approved">Approved</option>
                    <option value="changes_requested">Changes Requested</option>
                    <option value="escalated">Escalate to Advisor</option>
                  </select>
                </div>
                <textarea
                  rows={2}
                  data-testid="review-summary-input"
                  value={reviewSummary}
                  onChange={(e) => setReviewSummary(e.target.value)}
                  placeholder="Concise review verdict summary..."
                  className="w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2 text-xs text-[var(--text-primary)]"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setReviewFormOpen(false)}
                    className="rounded px-2 py-1 text-xs text-[var(--text-muted)]"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    data-testid="submit-review-verdict"
                    disabled={!reviewSummary.trim() || dispatching}
                    onClick={() => void handleSubmitReview()}
                    className="rounded bg-amber-600 px-3 py-1 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
                  >
                    Record Verdict
                  </button>
                </div>
              </div>
            )}

            {/* Latest Verification Results */}
            {task.lastVerifyResult && (
              <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                    {task.lastVerifyResult.passed ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5 text-rose-500" />
                    )}
                    <span>
                      Last Verify {task.lastVerifyResult.passed ? 'Passed' : 'Failed'} @{' '}
                      <code className="font-mono-code">
                        {shortSha(task.lastVerifyResult.headSha)}
                      </code>
                    </span>
                  </span>
                  <span className="text-[10px] text-[var(--text-muted)]">
                    {formatRelativeTime(task.lastVerifyResult.finishedAt)}
                  </span>
                </div>
                {task.lastVerifyResult.steps.length > 0 && (
                  <div className="mt-2 space-y-1">
                    {task.lastVerifyResult.steps.map((step) => (
                      <div
                        key={step.commandId}
                        className="rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5"
                      >
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="font-medium text-[var(--text-primary)]">
                            {step.passed ? '✓' : '✗'} {step.name}
                          </span>
                          <span className="font-mono-code text-[10px] text-[var(--text-muted)]">
                            {formatDurationMs(step.durationMs)}
                          </span>
                        </div>
                        {step.outputTail && (
                          <pre className="font-mono-code mt-1 max-h-20 overflow-auto text-[10px] text-[var(--text-secondary)]">
                            {step.outputTail}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* SHA-Bound Human Merge Gate */}
          <MergeGateCard
            workspaceId={activeWorkspace.id}
            task={task}
            onMerged={(mergedTask) => {
              useAppStore.setState((s) => ({
                tasks: s.tasks.map((t) => (t.id === mergedTask.id ? mergedTask : t)),
              }));
              void loadDetail();
            }}
          />

          {/* Chronological Timeline */}
          <section className="space-y-2">
            <h4 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Task Events & Handoffs ({timeline.length})
            </h4>
            {timeline.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-5 text-center text-xs text-[var(--text-muted)]">
                No events recorded yet.
              </div>
            ) : (
              <div className="space-y-2">
                {timeline.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium capitalize ${
                            item.escalated
                              ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
                              : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                          }`}
                        >
                          {item.badge}
                        </span>
                        <span className="font-mono-code text-[10px] text-[var(--text-muted)]">
                          {item.actor}
                        </span>
                        {item.deliveryStatus && (
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] ${HANDOFF_DELIVERY_META[item.deliveryStatus].className}`}
                          >
                            {HANDOFF_DELIVERY_META[item.deliveryStatus].label}
                          </span>
                        )}
                      </div>
                      <span className="text-[10px] text-[var(--text-muted)]">
                        {formatRelativeTime(item.createdAt)}
                      </span>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      {item.text}
                    </p>
                    {item.deliveryError && (
                      <p className="mt-1 text-[10px] text-rose-500">{item.deliveryError}</p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </aside>
    </div>
  );
}
