import { useState, useEffect, useCallback, useRef, type ClipboardEvent } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Copy,
  FolderGit2,
  GitBranch,
  GitMerge,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Paperclip,
  Plus,
  Save,
  Send,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import {
  KANBAN_COLUMNS,
  shouldEscalateReview,
  type HandoffEvent,
  type PaneRole,
  type ReviewVerdict,
  type Task,
  type TaskAttachment,
  type TaskEvent,
  type TaskEventType,
  type TaskPriority,
  type TaskStatus,
  type WorkspaceConfig,
} from '@24hours/shared';
import { apiClient } from '../../api/client';
import {
  translate,
  useI18n,
  type Locale,
  type TranslationKey,
  type TranslationParams,
} from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { isTaskEscalated } from '../../utils/briefing';
import {
  formatDurationMs,
  formatRelativeTime,
  getHandoffDeliveryLabel,
  getHandoffKindLabel,
  getPriorityLabel,
  getRoleLabel,
  getTaskStatusLabel,
  HANDOFF_DELIVERY_META,
  shortSha,
} from '../../utils/format';
import {
  mergeAttachments,
  readNativeAttachmentsOnPaste,
} from '../../utils/nativeAttachments';
import { CopyButton, useCopyFeedback } from '../common/CopyButton';
import { NativeAttachmentStrip } from '../common/NativeAttachmentStrip';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { MergeGateCard, type MergePreviewSummary } from './MergeGateCard';
import { resolveTaskTargetPane } from './TaskCard';

interface TaskDetailDrawerProps {
  task: Task;
  scrollToMergeGate?: boolean;
  onMergeGateScrolled?: () => void;
  onClose: () => void;
}

type DrawerTabId = 'overview' | 'changes' | 'activity';
type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string;

const STATUS_DOT_CLASS: Record<TaskStatus, string> = {
  inbox: 'bg-zinc-400 dark:bg-zinc-500',
  active: 'bg-emerald-500',
  review: 'bg-amber-500',
  ready: 'bg-cyan-500',
  done: 'bg-sky-500',
};

const TASK_EVENT_TYPE_KEYS: Record<TaskEventType, TranslationKey> = {
  created: 'board.event.created',
  status_changed: 'board.event.status_changed',
  assigned: 'board.event.assigned',
  handoff: 'board.event.handoff',
  verify_passed: 'board.event.verify_passed',
  verify_failed: 'board.event.verify_failed',
  review_recorded: 'board.event.review_recorded',
  escalated: 'board.event.escalated',
  merged: 'board.event.merged',
  archived: 'board.event.archived',
  unarchived: 'board.event.unarchived',
  comment: 'board.event.comment',
};

function getTaskEventLabel(type: TaskEventType, t: TranslateFn): string {
  const key = TASK_EVENT_TYPE_KEYS[type];
  return key ? t(key) : type.replace(/_/g, ' ');
}

function getVerdictDecisionLabel(
  decision: ReviewVerdict['decision'],
  t: TranslateFn,
): string {
  switch (decision) {
    case 'approved':
      return t('board.verdict.decision.approved');
    case 'changes_requested':
      return t('board.verdict.decision.changes_requested');
    case 'escalated':
      return t('board.verdict.decision.escalated');
  }
}

function getActorLabel(actor: string, locale: Locale, t: TranslateFn): string {
  if (actor === 'human') return t('board.actor.human');
  if (actor === 'daemon') return t('board.actor.daemon');
  if (actor === 'patrol') return t('board.actor.patrol');
  if (actor === 'dev' || actor === 'review' || actor === 'advisor' || actor === 'custom') {
    return getRoleLabel(actor as PaneRole, locale);
  }
  return actor;
}

export function formatStageDelta(deltaMs: number): string | null {
  if (!Number.isFinite(deltaMs) || deltaMs < 1000) return null;
  if (deltaMs < 60_000) return `+${Math.round(deltaMs / 1000)}s`;
  if (deltaMs < 3_600_000) return `+${Math.round(deltaMs / 60_000)}m`;
  if (deltaMs < 86_400_000) return `+${(deltaMs / 3_600_000).toFixed(1)}h`;
  return `+${Math.round(deltaMs / 86_400_000)}d`;
}

export interface ReviewSubmitRouting {
  routesToAdvisorSynthesis: boolean;
  notifyPaneId?: string;
  willHitReviewCap: boolean;
  hintText?: string;
}

export function resolveReviewSubmitRouting(params: {
  workspace: Pick<WorkspaceConfig, 'reviewMode' | 'maxReviewRounds' | 'panes'>;
  task: Pick<Task, 'reviewRound' | 'maxReviewRounds' | 'assignedPaneId'>;
  reviewerPaneId: string;
  decision: 'approved' | 'changes_requested' | 'escalated';
  locale?: Locale;
}): ReviewSubmitRouting {
  const { workspace, task, reviewerPaneId, decision, locale = 'en' } = params;
  const reviewMode = workspace.reviewMode ?? 'single';
  const reviewPanes = workspace.panes.filter((p) => p.role === 'review');
  const selectedReviewer = workspace.panes.find((p) => p.id === reviewerPaneId);
  const advisorPane = workspace.panes.find((p) => p.role === 'advisor');
  const assignedPane = workspace.panes.find((p) => p.id === task.assignedPaneId);
  const devPane =
    assignedPane?.role === 'dev'
      ? assignedPane
      : workspace.panes.find((p) => p.role === 'dev');

  const routesToAdvisorSynthesis =
    reviewMode === 'advisor_synthesizes' &&
    reviewPanes.length >= 2 &&
    selectedReviewer?.role !== 'advisor' &&
    Boolean(advisorPane);

  const maxRounds = task.maxReviewRounds || workspace.maxReviewRounds || 2;
  const nextRound = task.reviewRound + 1;
  const willHitReviewCap =
    decision === 'changes_requested' && shouldEscalateReview(nextRound, maxRounds);

  const notifyPaneId =
    decision === 'changes_requested' && !routesToAdvisorSynthesis && devPane
      ? devPane.id
      : undefined;

  let hintText: string | undefined;
  if (decision === 'changes_requested') {
    if (willHitReviewCap) {
      hintText = advisorPane
        ? translate(locale, 'board.drawer.routing.capToAdvisor', {
            round: nextRound,
            max: maxRounds,
            advisor: advisorPane.name,
          })
        : translate(locale, 'board.drawer.routing.capToHuman', {
            round: nextRound,
            max: maxRounds,
          });
    } else if (routesToAdvisorSynthesis && advisorPane) {
      hintText = translate(locale, 'board.drawer.routing.toAdvisorSynthesis', {
        advisor: advisorPane.name,
      });
    } else if (devPane) {
      hintText = translate(locale, 'board.drawer.routing.toDevPane', {
        dev: devPane.name,
      });
    } else {
      hintText = translate(locale, 'board.drawer.routing.noDevPane');
    }
  }

  return {
    routesToAdvisorSynthesis,
    notifyPaneId,
    willHitReviewCap,
    hintText,
  };
}

export interface PulledReviewVerdict {
  summary: string;
  detectedDecision?: 'approved' | 'changes_requested' | 'escalated';
}

const TUI_CHROME_LINE_RE = /^[\s─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯•·\-*=_~`❯›>$%#]+$/;
const CHANGES_REQUESTED_RE =
  /(?:^|[\s*`#:\[(])(CHANGES[_\s-]+REQUESTED)(?:[\s*`#:\]).!—-]|$)/i;
const ESCALATED_RE = /(?:^|[\s*`#:\[(])(ESCALATED?)(?:[\s*`#:\]).!—-]|$)/i;
const APPROVED_RE = /(?:^|[\s*`#:\[(])(APPROVED?)(?:[\s*`#:\]).!—-]|$)/i;
const NEGATED_APPROVE_RE = /\b(?:not|cannot|can't|do not|don't)\s+approv(?:e|ed)\b/i;

function detectDecisionFromLine(
  line: string,
): 'approved' | 'changes_requested' | 'escalated' | undefined {
  if (CHANGES_REQUESTED_RE.test(line)) return 'changes_requested';
  if (ESCALATED_RE.test(line)) return 'escalated';
  if (APPROVED_RE.test(line) && !NEGATED_APPROVE_RE.test(line)) return 'approved';
  return undefined;
}

export function extractReviewVerdictFromLines(lines: readonly string[]): PulledReviewVerdict {
  const cleaned = lines
    .map((line) => line.replace(/\r/g, '').trim())
    .filter((line) => line.length > 0 && !TUI_CHROME_LINE_RE.test(line));

  if (cleaned.length === 0) {
    return { summary: '' };
  }

  let matchIndex = -1;
  let detectedDecision: 'approved' | 'changes_requested' | 'escalated' | undefined;
  for (let i = cleaned.length - 1; i >= 0; i -= 1) {
    const decision = detectDecisionFromLine(cleaned[i]);
    if (decision) {
      matchIndex = i;
      detectedDecision = decision;
      break;
    }
  }

  const slice =
    matchIndex !== -1 ? cleaned.slice(matchIndex, matchIndex + 6) : cleaned.slice(-6);
  const joined = slice.join('\n').trim();
  const summary = joined.length > 500 ? `${joined.slice(0, 497).trimEnd()}...` : joined;

  return {
    summary,
    ...(detectedDecision ? { detectedDecision } : {}),
  };
}

export function TaskDetailDrawer({
  task,
  scrollToMergeGate = false,
  onMergeGateScrolled,
  onClose,
}: TaskDetailDrawerProps) {
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const updateTask = useAppStore((s) => s.updateTask);
  const deleteTask = useAppStore((s) => s.deleteTask);
  const handoffTask = useAppStore((s) => s.handoffTask);
  const recordReview = useAppStore((s) => s.recordReview);
  const jumpToPane = useAppStore((s) => s.jumpToPane);
  const pushToast = useAppStore((s) => s.pushToast);

  const [activeTab, setActiveTab] = useState<DrawerTabId>(() =>
    scrollToMergeGate || task.status === 'ready' ? 'changes' : 'overview',
  );
  const [wideOverride, setWideOverride] = useState<boolean | null>(null);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [mergeSummary, setMergeSummary] = useState<MergePreviewSummary | null>(null);

  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description);
  const [conclusionInput, setConclusionInput] = useState(task.conclusion ?? '');
  const [conclusionFocused, setConclusionFocused] = useState(false);
  const [savingConclusion, setSavingConclusion] = useState(false);
  const [priority, setPriority] = useState<TaskPriority>(task.priority);
  const [status, setStatus] = useState<TaskStatus>(task.status);
  const [newLabelInput, setNewLabelInput] = useState('');
  const [saving, setSaving] = useState(false);

  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [taskHandoffs, setTaskHandoffs] = useState<HandoffEvent[]>([]);
  const [verifying, setVerifying] = useState(false);
  const [dispatching, setDispatching] = useState(false);

  // Expanded verification step outputs (failed steps default expanded)
  const [expandedVerifySteps, setExpandedVerifySteps] = useState<Record<string, boolean>>({});

  // Record review verdict form
  const [reviewFormOpen, setReviewFormOpen] = useState(false);
  const [reviewDecision, setReviewDecision] = useState<
    'approved' | 'changes_requested' | 'escalated'
  >('approved');
  const [reviewSummary, setReviewSummary] = useState('');
  const [reviewerPaneId, setReviewerPaneId] = useState('');
  const [pullingFromPane, setPullingFromPane] = useState(false);

  // Ask advisor prompt
  const [advisorPromptOpen, setAdvisorPromptOpen] = useState(false);
  const [advisorPrompt, setAdvisorPrompt] = useState('');

  const overflowMenuRef = useRef<HTMLDivElement>(null);
  const { copied: copiedTaskId, copy: copyTaskId } = useCopyFeedback(2000);

  const panes = activeWorkspace?.panes ?? [];
  const devPane = panes.find((p) => p.role === 'dev');
  const reviewPane = panes.find((p) => p.role === 'review');
  const advisorPane = panes.find((p) => p.role === 'advisor');
  const assignedPane = panes.find((p) => p.id === task.assignedPaneId) ?? null;
  const headerTargetPane = resolveTaskTargetPane(task, panes);

  useEffect(() => {
    setTitle(task.title);
    setDescription(task.description);
    setConclusionInput(task.conclusion ?? '');
    setPriority(task.priority);
    setStatus(task.status);
  }, [task.id, task.title, task.description, task.conclusion, task.priority, task.status]);

  // Context-smart tab selection when switching tasks
  useEffect(() => {
    setActiveTab(scrollToMergeGate || task.status === 'ready' ? 'changes' : 'overview');
    setWideOverride(null);
    setOverflowOpen(false);
    setMergeSummary(null);
    setConfirmDeleteOpen(false);
    setNewLabelInput('');
    setExpandedVerifySteps({});
    setReviewFormOpen(false);
    setAdvisorPromptOpen(false);
  }, [task.id]);

  // Switch directly to Changes & Merge when triggered via Open Merge Gate
  useEffect(() => {
    if (!scrollToMergeGate) return;
    setActiveTab('changes');
    onMergeGateScrolled?.();
  }, [scrollToMergeGate, onMergeGateScrolled]);

  // Default expand failed verification steps when verify result updates
  useEffect(() => {
    const steps = task.lastVerifyResult?.steps ?? [];
    if (steps.length === 0) return;
    setExpandedVerifySteps((prev) => {
      const next = { ...prev };
      for (const step of steps) {
        if (!(step.commandId in next) && !step.passed && step.outputTail) {
          next[step.commandId] = true;
        }
      }
      return next;
    });
  }, [task.lastVerifyResult]);

  useEffect(() => {
    if (!reviewerPaneId) {
      const preferred = reviewPane ?? advisorPane ?? panes[0];
      if (preferred) {
        setReviewerPaneId(preferred.id);
      }
    }
  }, [reviewerPaneId, reviewPane, advisorPane, panes]);

  // Close overflow menu on outside click
  useEffect(() => {
    if (!overflowOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (overflowMenuRef.current && !overflowMenuRef.current.contains(e.target as Node)) {
        setOverflowOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [overflowOpen]);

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
      if (e.key === 'Escape') {
        if (overflowOpen) {
          setOverflowOpen(false);
          return;
        }
        if (!confirmDeleteOpen) {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, confirmDeleteOpen, overflowOpen]);

  if (!activeWorkspace) return null;

  const isWide = wideOverride !== null ? wideOverride : activeTab === 'changes';
  const isDirty = title.trim() !== task.title || description !== task.description;
  const savedConclusion = task.conclusion ?? '';
  const conclusionDirty = conclusionInput.trim() !== savedConclusion.trim();
  const escalated = isTaskEscalated(task);

  const handleSaveConclusion = async (overrideValue?: string | null) => {
    const rawValue = overrideValue !== undefined ? overrideValue : conclusionInput;
    const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
    const nextValue = trimmed.length > 0 ? trimmed : null;
    if ((nextValue ?? '') === savedConclusion.trim()) {
      setConclusionInput(savedConclusion);
      return;
    }
    setSavingConclusion(true);
    try {
      const updated = await updateTask(task.id, { conclusion: nextValue });
      if (updated) {
        setConclusionInput(updated.conclusion ?? '');
        pushToast({
          title: nextValue
            ? t('board.drawer.toast.conclusionUpdated')
            : t('board.drawer.toast.conclusionCleared'),
          tone: 'success',
        });
        await loadDetail();
      }
    } finally {
      setSavingConclusion(false);
    }
  };

  const handleSave = async () => {
    if (!title.trim()) return;
    setSaving(true);
    try {
      const updated = await updateTask(task.id, {
        title: title.trim(),
        description,
      });
      if (updated) {
        pushToast({ title: t('board.drawer.toast.taskSaved'), tone: 'success' });
        await loadDetail();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleStatusChange = async (nextStatus: TaskStatus) => {
    setStatus(nextStatus);
    const updated = await updateTask(task.id, { status: nextStatus });
    if (updated) {
      await loadDetail();
    } else {
      setStatus(task.status);
    }
  };

  const handlePriorityChange = async (nextPriority: TaskPriority) => {
    setPriority(nextPriority);
    const updated = await updateTask(task.id, { priority: nextPriority });
    if (!updated) {
      setPriority(task.priority);
    }
  };

  const handleAddLabel = async () => {
    const candidates = newLabelInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (candidates.length === 0) return;

    const merged = Array.from(new Set([...task.labels, ...candidates]));
    setNewLabelInput('');
    if (merged.length === task.labels.length) return;
    await updateTask(task.id, { labels: merged });
  };

  const handleRemoveLabel = async (labelToRemove: string) => {
    const nextLabels = task.labels.filter((l) => l !== labelToRemove);
    await updateTask(task.id, { labels: nextLabels });
  };

  const handleConfirmDelete = async () => {
    setDeleting(true);
    try {
      await deleteTask(task.id);
      setConfirmDeleteOpen(false);
    } finally {
      setDeleting(false);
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
        title: res.result.passed
          ? t('board.drawer.toast.verifyPassed')
          : t('board.drawer.toast.verifyFailed'),
        description: t('board.drawer.toast.verifyBoundDesc', {
          sha: shortSha(res.result.headSha),
          count: res.result.steps.length,
        }),
        tone: res.result.passed ? 'success' : 'error',
      });
      await loadDetail();
    } catch (err) {
      pushToast({
        title: t('board.drawer.toast.verifyError'),
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setVerifying(false);
    }
  };

  const reviewRouting = activeWorkspace
    ? resolveReviewSubmitRouting({
        workspace: activeWorkspace,
        task,
        reviewerPaneId,
        decision: reviewDecision,
        locale,
      })
    : null;

  const handlePullReviewFromPane = async () => {
    if (!activeWorkspace || !reviewerPaneId) return;
    setPullingFromPane(true);
    try {
      const buf = await apiClient.getPaneBuffer(activeWorkspace.id, reviewerPaneId, 40);
      const sourceLines = buf.cleanLines?.length ? buf.cleanLines : buf.lines ?? [];
      const pulled = extractReviewVerdictFromLines(sourceLines);
      if (!pulled.summary) {
        pushToast({
          title: t('board.drawer.toast.noReviewerOutput'),
          description: t('board.drawer.toast.noReviewerOutputDesc'),
          tone: 'info',
        });
        return;
      }
      setReviewSummary(pulled.summary);
      if (pulled.detectedDecision) {
        setReviewDecision(pulled.detectedDecision);
      }
    } catch (err) {
      pushToast({
        title: t('board.drawer.toast.readPaneFailed'),
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setPullingFromPane(false);
    }
  };

  const handleSubmitReview = async () => {
    if (!activeWorkspace || !reviewerPaneId || !reviewSummary.trim()) return;
    setDispatching(true);
    try {
      const routing = resolveReviewSubmitRouting({
        workspace: activeWorkspace,
        task,
        reviewerPaneId,
        decision: reviewDecision,
        locale,
      });
      // Omit headSha so the daemon resolves the live HEAD of the task worktree.
      const ok = await recordReview(task.id, {
        reviewerPaneId,
        decision: reviewDecision,
        summary: reviewSummary.trim(),
        ...(routing.notifyPaneId ? { notifyPaneId: routing.notifyPaneId } : {}),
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
      badge: getTaskEventLabel(ev.type, t),
      actor: getActorLabel(ev.actor, locale, t),
      text: ev.summary,
      escalated: ev.type === 'escalated',
      positive: ev.type === 'merged' || ev.type === 'verify_passed',
      deliveryStatus: undefined as HandoffEvent['deliveryStatus'] | undefined,
      deliveryError: undefined as string | undefined,
    })),
    ...taskHandoffs.map((h) => ({
      id: `ho-${h.id}`,
      createdAt: h.createdAt,
      badge: getHandoffKindLabel(h.kind, locale),
      actor: `${getActorLabel(h.fromRole ?? 'human', locale, t)} → ${getActorLabel(h.toRole, locale, t)}`,
      text: h.message,
      escalated: h.escalatedToAdvisor,
      positive: h.kind === 'review_approved',
      deliveryStatus: h.deliveryStatus,
      deliveryError: h.deliveryError || h.error || undefined,
    })),
  ].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  // Determine primary workflow button styling based on status
  const primaryActionKey: 'dispatch' | 'review' | 'verdict' | 'advisor' | 'merge' | null =
    task.status === 'inbox'
      ? 'dispatch'
      : task.status === 'active'
        ? 'review'
        : task.status === 'review'
          ? escalated
            ? 'advisor'
            : 'verdict'
          : task.status === 'ready'
            ? 'merge'
            : null;

  const primaryBtnClass =
    'inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-white shadow-2xs transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45';
  const secondaryBtnClass =
    'inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45';

  const conclusionBarClass = escalated
    ? 'border-l-rose-500 bg-rose-500/[0.06]'
    : task.status === 'ready'
      ? 'border-l-emerald-500 bg-emerald-500/[0.06]'
      : 'border-l-[var(--border-strong)] bg-[var(--bg-elevated)]/45';

  return (
    <div
      data-testid="task-detail-drawer"
      className="fixed inset-0 z-40 flex justify-end bg-black/45 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !confirmDeleteOpen) onClose();
      }}
    >
      <aside
        className={`flex h-full flex-col border-l border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl transition-[width] duration-200 ease-out ${
          isWide ? 'w-[920px] max-w-[94vw]' : 'w-[680px] max-w-[92vw]'
        }`}
      >
        {/* Clean Sticky Header (h-12) */}
        <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5">
          <div className="flex min-w-0 items-center gap-2">
            {typeof task.seq === 'number' && (
              <span
                data-testid="drawer-task-seq"
                className="font-mono-code tabular-nums shrink-0 text-xs font-semibold text-[var(--text-muted)]"
              >
                #{task.seq}
              </span>
            )}

            {/* Clickable Status Selector */}
            <div className="relative inline-flex shrink-0 items-center">
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute left-2 h-2 w-2 rounded-full ${STATUS_DOT_CLASS[status]}`}
              />
              <select
                data-testid="drawer-status-select"
                aria-label={t('board.drawer.statusAria')}
                value={status}
                onChange={(e) => void handleStatusChange(e.target.value as TaskStatus)}
                className="h-7 cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 pl-5 pr-2 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-default)] focus:border-[var(--accent)] focus:outline-none"
              >
                {KANBAN_COLUMNS.map((col) => (
                  <option key={col} value={col}>
                    {getTaskStatusLabel(col, locale)}
                  </option>
                ))}
              </select>
            </div>

            {/* Clickable Priority Selector */}
            <select
              data-testid="drawer-priority-select"
              aria-label={t('board.drawer.priorityAria')}
              value={priority}
              onChange={(e) => void handlePriorityChange(e.target.value as TaskPriority)}
              className="h-7 shrink-0 cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            >
              <option value="urgent">{getPriorityLabel('urgent', locale)}</option>
              <option value="high">{getPriorityLabel('high', locale)}</option>
              <option value="medium">{getPriorityLabel('medium', locale)}</option>
              <option value="low">{getPriorityLabel('low', locale)}</option>
            </select>

            {/* Review Round / Escalation Indicator */}
            <span
              data-testid="drawer-review-rounds"
              className={`font-mono-code tabular-nums inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${
                escalated
                  ? 'bg-rose-500/[0.10] text-rose-600 dark:text-rose-400'
                  : task.reviewRound > 0
                    ? 'bg-amber-500/[0.10] text-amber-700 dark:text-amber-300'
                    : 'text-[var(--text-muted)]'
              }`}
            >
              {escalated && <AlertTriangle className="h-3 w-3 shrink-0" />}
              <span>
                R{task.reviewRound}/{task.maxReviewRounds}
                {escalated ? t('board.drawer.escalatedSuffix') : ''}
              </span>
            </span>

            {/* Subtle Hover/Copy Internal ID Trigger */}
            <CopyButton
              text={task.id}
              iconOnly
              variant="ghost"
              size="xs"
              title={t('board.drawer.copyTaskIdTitle', { id: task.id })}
              aria-label={t('board.drawer.copyTaskId')}
              className="text-[var(--text-faint)] hover:text-[var(--text-secondary)]"
            />
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {/* Persistent One-Click Jump to Task Terminal (available across all drawer tabs) */}
            {headerTargetPane && (
              <button
                type="button"
                data-testid="drawer-header-jump-pane"
                onClick={() => {
                  onClose();
                  jumpToPane(headerTargetPane.id);
                }}
                title={t('board.drawer.jumpToPaneTitle', { name: headerTargetPane.name })}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-2 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Terminal className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                <span className="max-w-[96px] truncate">
                  {t('board.drawer.openTerminal', { name: headerTargetPane.name })}
                </span>
                <ArrowUpRight className="h-3 w-3 shrink-0 text-[var(--text-faint)]" />
              </button>
            )}

            {/* Wide / Compact Drawer Toggle */}
            <button
              type="button"
              data-testid="drawer-width-toggle"
              onClick={() => setWideOverride(!isWide)}
              title={isWide ? t('board.drawer.switchCompact') : t('board.drawer.expandWide')}
              aria-label={isWide ? t('board.drawer.switchCompact') : t('board.drawer.expandWide')}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {isWide ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
            </button>

            {/* Overflow Menu (Archive, Copy ID, Delete) */}
            <div ref={overflowMenuRef} className="relative">
              <button
                type="button"
                data-testid="drawer-overflow-menu"
                aria-haspopup="menu"
                aria-expanded={overflowOpen}
                aria-label={t('board.drawer.moreActionsAria')}
                title={t('board.drawer.moreActions')}
                onClick={() => setOverflowOpen((v) => !v)}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>

              {overflowOpen && (
                <div
                  role="menu"
                  className="absolute right-0 top-full z-30 mt-1 w-44 overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] py-1 shadow-xl"
                >
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="task-archive-button"
                    onClick={() => {
                      setOverflowOpen(false);
                      void updateTask(task.id, { archived: !task.archived });
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {task.archived ? (
                      <ArchiveRestore className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    ) : (
                      <Archive className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    )}
                    <span>
                      {task.archived
                        ? t('board.drawer.restoreTask')
                        : t('board.drawer.archiveTask')}
                    </span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      void copyTaskId(task.id);
                      setOverflowOpen(false);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {copiedTaskId ? (
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    )}
                    <span>
                      {copiedTaskId ? t('board.drawer.copiedId') : t('board.drawer.copyTaskId')}
                    </span>
                  </button>

                  <div className="my-1 border-t border-[var(--border-subtle)]" />

                  <button
                    type="button"
                    role="menuitem"
                    data-testid="task-delete-button"
                    onClick={() => {
                      setOverflowOpen(false);
                      setConfirmDeleteOpen(true);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs font-medium text-rose-600 transition hover:bg-rose-500/[0.08] dark:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>{t('board.drawer.deleteTask')}</span>
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              data-testid="close-task-drawer"
              onClick={onClose}
              aria-label={t('board.drawer.closeAria')}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Segmented Tab Bar */}
        <nav
          role="tablist"
          aria-label={t('board.drawer.tabsAria')}
          className="flex h-9 shrink-0 items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'overview'}
            data-testid="drawer-tab-overview"
            onClick={() => setActiveTab('overview')}
            className={`relative inline-flex h-full items-center gap-1.5 px-2.5 text-xs font-medium transition ${
              activeTab === 'overview'
                ? 'text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <span>{t('board.drawer.tab.overview')}</span>
            {activeTab === 'overview' && (
              <span className="absolute inset-x-0 bottom-0 h-[2px] rounded-t-full bg-[var(--accent)]" />
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'changes'}
            data-testid="drawer-tab-changes"
            onClick={() => setActiveTab('changes')}
            className={`relative inline-flex h-full items-center gap-1.5 px-2.5 text-xs font-medium transition ${
              activeTab === 'changes'
                ? 'text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <span>{t('board.drawer.tab.changes')}</span>
            {mergeSummary && mergeSummary.filesCount > 0 && (
              <span className="font-mono-code tabular-nums rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                {mergeSummary.filesCount}
              </span>
            )}
            {(task.mergedSha || mergeSummary?.canMerge) && (
              <CheckCircle2
                aria-label={
                  task.mergedSha ? t('board.drawer.mergedAria') : t('board.drawer.mergeableAria')
                }
                className="h-3 w-3 text-emerald-500"
              />
            )}
            {activeTab === 'changes' && (
              <span className="absolute inset-x-0 bottom-0 h-[2px] rounded-t-full bg-[var(--accent)]" />
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'activity'}
            data-testid="drawer-tab-activity"
            onClick={() => setActiveTab('activity')}
            className={`relative inline-flex h-full items-center gap-1.5 px-2.5 text-xs font-medium transition ${
              activeTab === 'activity'
                ? 'text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <span>{t('board.drawer.tab.activity')}</span>
            <span className="font-mono-code tabular-nums rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
              {timeline.length}
            </span>
            {activeTab === 'activity' && (
              <span className="absolute inset-x-0 bottom-0 h-[2px] rounded-t-full bg-[var(--accent)]" />
            )}
          </button>
        </nav>

        {/* Tab 1: Overview */}
        {activeTab === 'overview' && (
          <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
            {/* Inline-Editable Borderless Hero Title + Description */}
            <div
              className="space-y-2"
              onPaste={(e: ClipboardEvent<HTMLDivElement>) => {
                void readNativeAttachmentsOnPaste(e).then((pasted) => {
                  if (pasted.length > 0) {
                    const next = mergeAttachments(task.attachments ?? [], pasted);
                    void updateTask(task.id, { attachments: next });
                  }
                });
              }}
            >
              <input
                type="text"
                data-testid="drawer-title-input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && isDirty) {
                    e.preventDefault();
                    void handleSave();
                  }
                }}
                aria-label={t('board.newTaskModal.titleAria')}
                className="-mx-1.5 w-[calc(100%+12px)] rounded-md bg-transparent px-1.5 py-1 text-[17px] font-semibold leading-snug tracking-[-0.015em] text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]/40 focus:bg-[var(--bg-app)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]/40"
              />
              <textarea
                rows={3}
                data-testid="drawer-desc-input"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && isDirty) {
                    e.preventDefault();
                    void handleSave();
                  }
                }}
                placeholder={t('board.drawer.descPlaceholder')}
                aria-label={t('board.newTaskModal.descAria')}
                className="-mx-1.5 w-[calc(100%+12px)] resize-y rounded-md bg-transparent px-1.5 py-1 text-[13px] leading-relaxed text-[var(--text-secondary)] placeholder:text-[var(--text-faint)] transition hover:bg-[var(--bg-hover)]/40 focus:bg-[var(--bg-app)] focus:outline-none focus:ring-1 focus:ring-[var(--accent)]/40"
              />

              {isDirty && (
                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      setTitle(task.title);
                      setDescription(task.description);
                    }}
                    className="h-7 rounded-md px-2.5 text-xs font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {t('board.drawer.discard')}
                  </button>
                  <button
                    type="button"
                    data-testid="drawer-save-button"
                    disabled={saving || !title.trim()}
                    onClick={() => void handleSave()}
                    className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-white transition hover:brightness-110 disabled:opacity-50"
                  >
                    <Save className="h-3 w-3" />
                    <span>{saving ? t('board.drawer.saving') : t('common.save')}</span>
                  </button>
                </div>
              )}
            </div>

            {/* Wrapping Editable Conclusion Callout */}
            <section
              data-testid="task-conclusion-card"
              className={`rounded-r-md border-l-2 px-3.5 py-2.5 transition-colors ${conclusionBarClass}`}
            >
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="task-conclusion-field"
                  className="text-[11px] font-medium text-[var(--text-muted)]"
                >
                  {t('board.drawer.conclusion')}
                </label>
                {(conclusionDirty || conclusionFocused) && (
                  <div className="flex items-center gap-1.5">
                    {savedConclusion && (
                      <button
                        type="button"
                        data-testid="task-conclusion-clear"
                        disabled={savingConclusion}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => void handleSaveConclusion(null)}
                        className="rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-surface)] hover:text-rose-500 disabled:opacity-50"
                      >
                        {t('board.drawer.clear')}
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="task-conclusion-save"
                      disabled={savingConclusion || !conclusionDirty}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void handleSaveConclusion()}
                      className="inline-flex items-center gap-1 rounded bg-[var(--accent)] px-2 py-0.5 text-[11px] font-medium text-white transition hover:brightness-110 disabled:opacity-45"
                    >
                      <Save className="h-2.5 w-2.5" />
                      <span>
                        {savingConclusion ? t('board.drawer.saving') : t('common.save')}
                      </span>
                    </button>
                  </div>
                )}
              </div>
              <div className="mt-1 grid">
                <div
                  aria-hidden="true"
                  className="pointer-events-none invisible col-start-1 row-start-1 min-h-[26px] whitespace-pre-wrap break-words py-0.5 text-[13px] font-medium leading-relaxed"
                >
                  {(conclusionInput || t('board.drawer.conclusionPlaceholder')) + '\u200b'}
                </div>
                <textarea
                  id="task-conclusion-field"
                  data-testid="task-conclusion-input"
                  rows={1}
                  maxLength={500}
                  value={conclusionInput}
                  onFocus={() => setConclusionFocused(true)}
                  onChange={(e) => setConclusionInput(e.target.value)}
                  onBlur={() => {
                    setConclusionFocused(false);
                    if (conclusionDirty) {
                      void handleSaveConclusion();
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSaveConclusion();
                    }
                  }}
                  placeholder={t('board.drawer.conclusionPlaceholder')}
                  className="col-start-1 row-start-1 h-full w-full resize-none overflow-hidden break-words bg-transparent py-0.5 text-[13px] font-medium leading-relaxed text-[var(--text-primary)] placeholder:font-normal placeholder:text-[var(--text-faint)] focus:outline-none"
                />
              </div>
            </section>

            {/* Native Local Attachments */}
            <section
              data-testid="drawer-attachments-section"
              className="space-y-2"
            >
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                <Paperclip className="h-3 w-3 shrink-0" />
                <span>{t('board.attachments.title')}</span>
                {(task.attachments?.length ?? 0) > 0 && (
                  <span className="font-mono-code tabular-nums text-[10.5px]">
                    ({task.attachments!.length})
                  </span>
                )}
              </div>
              <NativeAttachmentStrip
                attachments={task.attachments ?? []}
                onChange={(next: TaskAttachment[]) => {
                  void updateTask(task.id, { attachments: next });
                }}
                defaultPath={task.worktreePath || activeWorkspace.repoPath}
                showEmptyPicker
                testIdPrefix="drawer-attachments"
              />
            </section>

            {/* Compact 2-Column Hairline Property Grid */}
            <dl className="grid grid-cols-[116px_1fr] items-center gap-x-4 gap-y-2.5 border-y border-[var(--border-subtle)] py-3.5 text-xs">
              <dt className="text-[var(--text-muted)]">{t('board.field.status')}</dt>
              <dd className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                <span className={`h-2 w-2 rounded-full ${STATUS_DOT_CLASS[status]}`} />
                <span>{getTaskStatusLabel(status, locale)}</span>
                {task.mergedSha && (
                  <code className="font-mono-code rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[11px] font-normal text-[var(--text-muted)]">
                    {t('board.drawer.mergedSha', { sha: shortSha(task.mergedSha) })}
                  </code>
                )}
              </dd>

              <dt className="text-[var(--text-muted)]">{t('board.field.priority')}</dt>
              <dd className="text-[var(--text-primary)]">{getPriorityLabel(priority, locale)}</dd>

              <dt className="text-[var(--text-muted)]">{t('board.field.assignedPane')}</dt>
              <dd className="flex min-w-0 items-center gap-1.5">
                {assignedPane ? (
                  <button
                    type="button"
                    onClick={() => {
                      jumpToPane(assignedPane.id);
                      onClose();
                    }}
                    title={t('board.drawer.jumpToPaneTitle', { name: assignedPane.name })}
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 -ml-1.5 font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--accent-fg)]"
                  >
                    <span>{assignedPane.name}</span>
                    <span className="text-[11px] font-normal text-[var(--text-muted)]">
                      ({getRoleLabel(assignedPane.role, locale)})
                    </span>
                    <ArrowUpRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  </button>
                ) : (
                  <span className="text-[var(--text-faint)]">{t('board.drawer.unassigned')}</span>
                )}
              </dd>

              {task.branchName && (
                <>
                  <dt className="text-[var(--text-muted)]">{t('board.field.branch')}</dt>
                  <dd className="flex min-w-0 items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" />
                      <code
                        className="font-mono-code truncate text-[12px] text-[var(--text-primary)]"
                        title={task.branchName}
                      >
                        {task.branchName}
                      </code>
                    </div>
                    <CopyButton
                      text={task.branchName}
                      iconOnly
                      variant="ghost"
                      size="xs"
                      title={t('board.drawer.copyBranch')}
                      aria-label={t('board.drawer.copyBranch')}
                    />
                  </dd>
                </>
              )}

              {task.worktreePath && (
                <>
                  <dt className="text-[var(--text-muted)]">{t('board.field.worktree')}</dt>
                  <dd className="flex min-w-0 items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" />
                      <code
                        className="font-mono-code truncate text-[12px] text-[var(--text-secondary)]"
                        title={task.worktreePath}
                      >
                        {task.worktreePath}
                      </code>
                    </div>
                    <CopyButton
                      text={task.worktreePath}
                      data-testid="copy-worktree-path"
                      variant="ghost"
                      size="xs"
                      title={t('board.drawer.copyWorktree')}
                    />
                  </dd>
                </>
              )}

              <dt className="self-start pt-1 text-[var(--text-muted)]">
                {t('board.field.labels')}
              </dt>
              <dd className="flex flex-wrap items-center gap-1.5">
                {task.labels.map((label) => (
                  <span
                    key={label}
                    data-testid={`drawer-label-chip-${label}`}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)]"
                  >
                    <span>#{label}</span>
                    <button
                      type="button"
                      data-testid={`remove-label-${label}`}
                      onClick={() => void handleRemoveLabel(label)}
                      aria-label={t('board.drawer.removeLabelAria', { label })}
                      className="rounded p-0.5 text-[var(--text-faint)] transition hover:text-rose-500"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </span>
                ))}
                <div className="inline-flex items-center gap-1">
                  <input
                    type="text"
                    data-testid="drawer-label-input"
                    value={newLabelInput}
                    onChange={(e) => setNewLabelInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleAddLabel();
                      }
                    }}
                    placeholder={t('board.drawer.addLabelPlaceholder')}
                    className="h-6 w-24 rounded-md border border-[var(--border-subtle)] bg-transparent px-2 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <button
                    type="button"
                    data-testid="drawer-label-add"
                    disabled={!newLabelInput.trim()}
                    onClick={() => void handleAddLabel()}
                    className="inline-flex h-6 items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-2 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Plus className="h-3 w-3" />
                    <span>{t('board.drawer.addLabel')}</span>
                  </button>
                </div>
              </dd>
            </dl>

            {/* Streamlined Context-Aware Action Bar */}
            <section className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                {primaryActionKey === 'merge' && (
                  <button
                    type="button"
                    onClick={() => setActiveTab('changes')}
                    className={primaryBtnClass}
                  >
                    <GitMerge className="h-3.5 w-3.5" />
                    <span>{t('board.drawer.action.reviewAndMerge')}</span>
                  </button>
                )}

                <button
                  type="button"
                  data-testid="task-dispatch-dev"
                  disabled={dispatching || !devPane}
                  title={
                    devPane
                      ? t('board.drawer.action.dispatchDevTitle', { name: devPane.name })
                      : t('board.drawer.action.noDevPane')
                  }
                  onClick={() => void handleDispatchDev()}
                  className={
                    primaryActionKey === 'dispatch' ? primaryBtnClass : secondaryBtnClass
                  }
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>{t('board.drawer.action.dispatchDev')}</span>
                </button>

                <button
                  type="button"
                  data-testid="task-handoff-review"
                  disabled={dispatching || !reviewPane}
                  title={
                    reviewPane
                      ? t('board.drawer.action.handoffReviewTitle', { name: reviewPane.name })
                      : t('board.drawer.action.noReviewPane')
                  }
                  onClick={() => void handleHandoffReview()}
                  className={
                    primaryActionKey === 'review' ? primaryBtnClass : secondaryBtnClass
                  }
                >
                  <ArrowRight className="h-3.5 w-3.5" />
                  <span className="tabular-nums">
                    {t('board.drawer.action.handoffReview', {
                      round: task.reviewRound,
                      max: task.maxReviewRounds,
                    })}
                  </span>
                </button>

                <button
                  type="button"
                  data-testid="task-record-review-toggle"
                  onClick={() => {
                    setAdvisorPromptOpen(false);
                    setReviewFormOpen((v) => !v);
                  }}
                  className={
                    primaryActionKey === 'verdict' ? primaryBtnClass : secondaryBtnClass
                  }
                >
                  <ClipboardCheck className="h-3.5 w-3.5" />
                  <span>{t('board.drawer.action.recordVerdict')}</span>
                </button>

                <button
                  type="button"
                  data-testid="task-ask-advisor"
                  disabled={dispatching || !advisorPane}
                  title={
                    advisorPane
                      ? t('board.drawer.action.askAdvisorTitle', { name: advisorPane.name })
                      : t('board.drawer.action.noAdvisorPane')
                  }
                  onClick={() => {
                    if (advisorPane) {
                      setReviewFormOpen(false);
                      setAdvisorPromptOpen((v) => !v);
                    }
                  }}
                  className={
                    primaryActionKey === 'advisor' ? primaryBtnClass : secondaryBtnClass
                  }
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>{t('board.drawer.action.askAdvisor')}</span>
                </button>

                <button
                  type="button"
                  data-testid="task-run-verify"
                  disabled={verifying}
                  onClick={() => void handleRunVerify()}
                  className={secondaryBtnClass}
                >
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
                  <span>
                    {verifying
                      ? t('board.drawer.action.verifying')
                      : t('board.drawer.action.runVerify')}
                  </span>
                </button>
              </div>

              {/* Inline Ask Advisor Composer */}
              {advisorPromptOpen && advisorPane && (
                <div className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)]/40 p-3">
                  <textarea
                    rows={2}
                    value={advisorPrompt}
                    onChange={(e) => setAdvisorPrompt(e.target.value)}
                    placeholder={t('board.drawer.advisor.placeholder', {
                      name: advisorPane.name,
                    })}
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setAdvisorPromptOpen(false)}
                      className="h-7 rounded-md px-2.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {t('common.cancel')}
                    </button>
                    <button
                      type="button"
                      data-testid="confirm-ask-advisor"
                      disabled={dispatching}
                      onClick={() => void handleAskAdvisor()}
                      className="h-7 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-white hover:brightness-110 disabled:opacity-50"
                    >
                      {t('board.drawer.advisor.send')}
                    </button>
                  </div>
                </div>
              )}

              {/* Inline Record Review Verdict Form */}
              {reviewFormOpen && (
                <div
                  data-testid="record-review-form"
                  className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)]/40 p-3"
                >
                  <div className="grid grid-cols-2 gap-2">
                    <select
                      value={reviewerPaneId}
                      onChange={(e) => setReviewerPaneId(e.target.value)}
                      className="h-7 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    >
                      {panes.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({getRoleLabel(p.role, locale)})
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
                      className="h-7 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    >
                      <option value="approved">{t('board.verdict.decision.approved')}</option>
                      <option value="changes_requested">
                        {t('board.verdict.decision.changes_requested')}
                      </option>
                      <option value="escalated">{t('board.verdict.option.escalated')}</option>
                    </select>
                  </div>
                  <textarea
                    rows={3}
                    data-testid="review-summary-input"
                    value={reviewSummary}
                    onChange={(e) => setReviewSummary(e.target.value)}
                    placeholder={t('board.drawer.verdict.placeholder')}
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  {reviewDecision === 'changes_requested' && reviewRouting?.hintText && (
                    <p
                      data-testid="review-routing-hint"
                      className={`text-[11px] leading-snug ${
                        reviewRouting.willHitReviewCap
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-[var(--text-muted)]'
                      }`}
                    >
                      {reviewRouting.hintText}
                    </p>
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      data-testid="pull-review-from-pane"
                      disabled={!reviewerPaneId || pullingFromPane}
                      onClick={() => void handlePullReviewFromPane()}
                      title={t('board.drawer.verdict.pullTitle')}
                      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <Terminal className="h-3 w-3 text-[var(--text-muted)]" />
                      <span>
                        {pullingFromPane
                          ? t('board.drawer.verdict.pulling')
                          : t('board.drawer.verdict.pullFromPane')}
                      </span>
                    </button>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setReviewFormOpen(false)}
                        className="h-7 rounded-md px-2.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        data-testid="submit-review-verdict"
                        disabled={!reviewSummary.trim() || dispatching}
                        onClick={() => void handleSubmitReview()}
                        className="h-7 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-white hover:brightness-110 disabled:opacity-45"
                      >
                        {t('board.drawer.action.recordVerdict')}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </section>

            {/* Reviewer Verdicts — Flat Hairline Section */}
            {task.reviewVerdicts && task.reviewVerdicts.length > 0 && (
              <section
                data-testid="drawer-review-verdicts"
                className="space-y-2 border-t border-[var(--border-subtle)] pt-4"
              >
                <div className="flex items-center justify-between">
                  <h4 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {t('board.drawer.verdictsTitle')}
                  </h4>
                  <span className="font-mono-code tabular-nums text-[11px] text-[var(--text-muted)]">
                    {task.reviewVerdicts.length}
                  </span>
                </div>
                <div className="divide-y divide-[var(--border-subtle)]">
                  {task.reviewVerdicts
                    .slice()
                    .reverse()
                    .map((verdict, idx) => {
                      const reviewerPane = panes.find((p) => p.id === verdict.reviewerPaneId);
                      const decisionTone =
                        verdict.decision === 'approved'
                          ? 'bg-emerald-500/[0.09] text-emerald-700 dark:text-emerald-400'
                          : verdict.decision === 'escalated'
                            ? 'bg-rose-500/[0.09] text-rose-600 dark:text-rose-400'
                            : 'bg-amber-500/[0.10] text-amber-700 dark:text-amber-300';
                      return (
                        <div
                          key={`${verdict.round}-${verdict.reviewerPaneId}-${verdict.createdAt}-${idx}`}
                          className="py-2.5 first:pt-1 last:pb-0"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono-code tabular-nums text-[11px] text-[var(--text-muted)]">
                                R{verdict.round}
                              </span>
                              <span className="font-medium text-[var(--text-primary)]">
                                {reviewerPane ? reviewerPane.name : verdict.reviewerPaneId}
                              </span>
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium ${decisionTone}`}
                              >
                                {getVerdictDecisionLabel(verdict.decision, t)}
                              </span>
                              {verdict.headSha && (
                                <code className="font-mono-code text-[10.5px] text-[var(--text-muted)]">
                                  @{shortSha(verdict.headSha)}
                                </code>
                              )}
                            </div>
                            <span className="tabular-nums text-[11px] text-[var(--text-muted)]">
                              {formatRelativeTime(verdict.createdAt, locale)}
                            </span>
                          </div>
                          {verdict.summary && (
                            <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-secondary)]">
                              {verdict.summary}
                            </p>
                          )}
                        </div>
                      );
                    })}
                </div>
              </section>
            )}

            {/* Latest Verification Results — Flat Hairline Section with Collapsible Steps */}
            {task.lastVerifyResult && (
              <section className="space-y-2 border-t border-[var(--border-subtle)] pt-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
                    {task.lastVerifyResult.passed ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5 text-rose-500" />
                    )}
                    <span>
                      {task.lastVerifyResult.passed
                        ? t('board.drawer.verify.passed')
                        : t('board.drawer.verify.failed')}
                    </span>
                    <code className="font-mono-code text-[11px] font-normal text-[var(--text-muted)]">
                      @{shortSha(task.lastVerifyResult.headSha)}
                    </code>
                  </div>
                  <span className="tabular-nums text-[11px] text-[var(--text-muted)]">
                    {formatRelativeTime(task.lastVerifyResult.finishedAt, locale)}
                  </span>
                </div>

                {task.lastVerifyResult.steps.length > 0 && (
                  <div className="divide-y divide-[var(--border-subtle)]">
                    {task.lastVerifyResult.steps.map((step) => {
                      const hasOutput = Boolean(step.outputTail?.trim());
                      const isOpen = Boolean(expandedVerifySteps[step.commandId]);
                      return (
                        <div key={step.commandId} className="py-1.5">
                          <button
                            type="button"
                            disabled={!hasOutput}
                            onClick={() => {
                              if (!hasOutput) return;
                              setExpandedVerifySteps((prev) => ({
                                ...prev,
                                [step.commandId]: !prev[step.commandId],
                              }));
                            }}
                            className={`flex w-full items-center justify-between gap-2 rounded py-0.5 text-left text-xs ${
                              hasOutput
                                ? 'cursor-pointer hover:text-[var(--text-primary)]'
                                : 'cursor-default'
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              {hasOutput ? (
                                isOpen ? (
                                  <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                                ) : (
                                  <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                                )
                              ) : (
                                <span className="w-3 shrink-0" />
                              )}
                              <span
                                className={
                                  step.passed
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : 'text-rose-600 dark:text-rose-400'
                                }
                              >
                                {step.passed ? '✓' : '✗'}
                              </span>
                              <span className="truncate font-medium text-[var(--text-primary)]">
                                {step.name}
                              </span>
                            </span>
                            <span className="font-mono-code tabular-nums shrink-0 text-[11px] text-[var(--text-muted)]">
                              {formatDurationMs(step.durationMs)}
                            </span>
                          </button>

                          {hasOutput && isOpen && (
                            <pre className="font-mono-code mt-1.5 max-h-48 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                              {step.outputTail}
                            </pre>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            )}
          </div>
        )}

        {/* Tab 2: Changes & Merge (Full-Bleed inside Wide Drawer) */}
        {activeTab === 'changes' && (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <MergeGateCard
              workspaceId={activeWorkspace.id}
              task={task}
              onPreviewSummary={setMergeSummary}
              onMerged={(mergedTask) => {
                useAppStore.setState((s) => ({
                  tasks: s.tasks.map((t) => (t.id === mergedTask.id ? mergedTask : t)),
                }));
                void loadDetail();
              }}
            />
          </div>
        )}

        {/* Tab 3: Activity — Vertical Timeline Rail */}
        {activeTab === 'activity' && (
          <div className="flex-1 overflow-y-auto px-6 py-5">
            {timeline.length === 0 ? (
              <div className="py-12 text-center text-xs text-[var(--text-muted)]">
                {t('board.drawer.activityEmpty')}
              </div>
            ) : (
              <ol className="relative ml-2 border-l border-[var(--border-subtle)] pl-5 space-y-5">
                {timeline.map((item, idx) => {
                  const prevItem = timeline[idx + 1];
                  const stageDelta = prevItem
                    ? formatStageDelta(Date.parse(item.createdAt) - Date.parse(prevItem.createdAt))
                    : null;
                  const nodeClass = item.escalated
                    ? 'bg-rose-500 ring-rose-500/20'
                    : item.positive
                      ? 'bg-emerald-500 ring-emerald-500/20'
                      : 'bg-[var(--text-faint)] ring-[var(--border-subtle)]';

                  return (
                    <li key={item.id} className="relative">
                      <span
                        aria-hidden="true"
                        className={`absolute -left-[24.5px] top-1.5 h-2 w-2 rounded-full ring-4 ring-[var(--bg-surface)] ${nodeClass}`}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium ${
                              item.escalated
                                ? 'bg-rose-500/[0.09] text-rose-600 dark:text-rose-400'
                                : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                            }`}
                          >
                            {item.badge}
                          </span>
                          <span className="font-mono-code text-[11px] text-[var(--text-muted)]">
                            {item.actor}
                          </span>
                          {item.deliveryStatus && (
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${HANDOFF_DELIVERY_META[item.deliveryStatus].className}`}
                            >
                              {getHandoffDeliveryLabel(item.deliveryStatus, locale)}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {stageDelta && (
                            <span
                              data-testid={`timeline-delta-${item.id}`}
                              className="font-mono-code tabular-nums rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]"
                            >
                              {stageDelta}
                            </span>
                          )}
                          <span className="tabular-nums text-[11px] text-[var(--text-muted)]">
                            {formatRelativeTime(item.createdAt, locale)}
                          </span>
                        </div>
                      </div>

                      {item.text && (
                        <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-secondary)]">
                          {item.text}
                        </p>
                      )}
                      {item.deliveryError && (
                        <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400">
                          {item.deliveryError}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        )}
      </aside>

      <ConfirmDialog
        open={confirmDeleteOpen}
        title={t('board.drawer.deleteDialog.title')}
        description={t('board.drawer.deleteDialog.desc', { title: task.title })}
        confirmLabel={t('board.drawer.deleteDialog.confirm')}
        busy={deleting}
        onConfirm={handleConfirmDelete}
        onCancel={() => setConfirmDeleteOpen(false)}
      />
    </div>
  );
}
