import {
  useState,
  useEffect,
  useCallback,
  useId,
  useRef,
  type ClipboardEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Compass,
  FolderGit2,
  GitBranch,
  GitMerge,
  Maximize2,
  Minimize2,
  Paperclip,
  Plus,
  Save,
  Send,
  ShieldCheck,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';
import {
  KANBAN_COLUMNS,
  isSafeHttpUrl,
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
  formatPaneWithRole,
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
import { isImeComposingEvent } from '../../utils/shortcuts';
import { CopyButton, useCopyFeedback } from '../common/CopyButton';
import { DrawerShell } from '../common/DrawerShell';
import { NativeAttachmentStrip } from '../common/NativeAttachmentStrip';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { Badge, CountBadge, StatusDot, type BadgeTone, type StatusDotTone } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { EmptyState } from '../ui/empty-state';
import { Input, Textarea } from '../ui/input';
import { Select } from '../ui/listbox';
import { Notice } from '../ui/notice';
import { SectionLabel } from '../ui/page-header';
import { SegmentedControl } from '../ui/segmented-control';
import { Spinner } from '../ui/spinner';
import type { StatusTone } from '../ui/tone';
import { Tooltip } from '../ui/tooltip';
import { MergeGateCard, type MergePreviewSummary } from './MergeGateCard';
import { TaskPrBadge } from './TaskPrBadge';
import { runTaskHandoff, usePendingTaskHandoffs } from './pendingTaskHandoffs';
import { TaskActionsMenu, type TaskActions } from './TaskActionsMenu';
import { resolveTaskTargetPane } from './TaskCard';

interface TaskDetailDrawerProps {
  task: Task;
  taskActions?: TaskActions;
  scrollToMergeGate?: boolean;
  onMergeGateScrolled?: () => void;
  initialAction?: 'verdict' | 'advisor' | null;
  onInitialActionConsumed?: () => void;
  onClose: () => void;
}

type DrawerTabId = 'overview' | 'changes' | 'activity';
const DRAWER_TABS: readonly DrawerTabId[] = ['overview', 'changes', 'activity'];
type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string;

// 状态选择器里各状态圆点的语气：收件箱没有状态色，进行中 info，评审中 warn，就绪与完成 ok
const TASK_STATUS_TONE: Record<TaskStatus, StatusDotTone> = {
  inbox: 'neutral',
  active: 'info',
  review: 'warn',
  ready: 'ok',
  done: 'ok',
};

const VERDICT_TONE: Record<ReviewVerdict['decision'], BadgeTone> = {
  approved: 'ok',
  changes_requested: 'warn',
  escalated: 'danger',
};

const PRIORITY_OPTIONS: readonly TaskPriority[] = ['urgent', 'high', 'medium', 'low'];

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
  pr_exported: 'board.event.pr_exported',
  archived: 'board.event.archived',
  unarchived: 'board.event.unarchived',
  transferred_from: 'board.event.transferred_from',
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

const taskAttachmentMutationQueues = new Map<string, Promise<void>>();

/**
 * Serializes attachment PATCH mutations per `taskId` so concurrent deletes and async
 * upload appends always compute against the latest committed `store.tasks` state.
 */
export function enqueueTaskAttachmentMutation(
  taskId: string,
  computeNext: (latest: readonly TaskAttachment[]) => TaskAttachment[],
  applyUpdate: (taskId: string, patch: { attachments: TaskAttachment[] }) => Promise<unknown>,
): Promise<void> {
  const prev = taskAttachmentMutationQueues.get(taskId) ?? Promise.resolve();
  const next = prev
    .catch(() => {
      // Never let a prior failed PATCH block subsequent queued mutations for this task
    })
    .then(async () => {
      const currentTask = useAppStore.getState().tasks.find((item) => item.id === taskId);
      if (!currentTask) return;
      const latest = currentTask.attachments ?? [];
      const updated = computeNext(latest);
      await applyUpdate(taskId, { attachments: updated });
    });
  const tracked = next.finally(() => {
    if (taskAttachmentMutationQueues.get(taskId) === tracked) {
      taskAttachmentMutationQueues.delete(taskId);
    }
  });
  taskAttachmentMutationQueues.set(taskId, tracked);
  return tracked;
}

export function TaskDetailDrawer({
  task,
  taskActions,
  scrollToMergeGate = false,
  onMergeGateScrolled,
  initialAction = null,
  onInitialActionConsumed,
  onClose,
}: TaskDetailDrawerProps) {
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const updateTask = useAppStore((s) => s.updateTask);
  const handoffTask = useAppStore((s) => s.handoffTask);
  const recordReview = useAppStore((s) => s.recordReview);
  const jumpToPane = useAppStore((s) => s.jumpToPane);
  const pushToast = useAppStore((s) => s.pushToast);

  const [activeTab, setActiveTab] = useState<DrawerTabId>(() =>
    scrollToMergeGate || (!task.archived && task.status === 'ready') ? 'changes' : 'overview',
  );
  const tabIdPrefix = useId();
  const activeTaskIdRef = useRef(task.id);
  activeTaskIdRef.current = task.id;
  const drawerMountedRef = useRef(true);
  useEffect(() => {
    drawerMountedRef.current = true;
    return () => {
      drawerMountedRef.current = false;
    };
  }, []);
  const [wideOverride, setWideOverride] = useState<boolean | null>(null);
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

  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [taskHandoffs, setTaskHandoffs] = useState<HandoffEvent[]>([]);
  const [activityStatus, setActivityStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const activityRequest = useRef(0);
  const [verifying, setVerifying] = useState(false);
  const [sendingFromDrawer, setDispatching] = useState(false);
  const handoffPending = usePendingTaskHandoffs((pending) => pending.has(task.id));
  const dispatching = sendingFromDrawer || handoffPending;

  // Secondary workflow actions disclosure (default collapsed, reset on task switch)
  const [otherWorkflowOpen, setOtherWorkflowOpen] = useState(false);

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
  const reviewInput = useRef<HTMLTextAreaElement>(null);
  const advisorInput = useRef<HTMLTextAreaElement>(null);

  const { copied: copiedTaskId, copy: copyTaskId } = useCopyFeedback(2000);

  const panes = activeWorkspace?.panes ?? [];
  const devPane = panes.find((p) => p.role === 'dev');
  const reviewPanes = panes.filter((p) => p.role === 'review');
  const reviewPane = reviewPanes[0];
  const advisorPane = panes.find((p) => p.role === 'advisor');
  const assignedPane = panes.find((p) => p.id === task.assignedPaneId) ?? null;
  const headerTargetPane = resolveTaskTargetPane(task, panes);

  // Sync each editable field independently so updating a single field (e.g. conclusion or
  // status) never clobbers unsaved drafts in other fields.
  useEffect(() => {
    setTitle(task.title);
  }, [task.id, task.title]);

  useEffect(() => {
    setDescription(task.description);
  }, [task.id, task.description]);

  useEffect(() => {
    setConclusionInput(task.conclusion ?? '');
  }, [task.id, task.conclusion]);

  useEffect(() => {
    setPriority(task.priority);
  }, [task.id, task.priority]);

  useEffect(() => {
    setStatus(task.status);
  }, [task.id, task.status]);

  // Context-smart tab selection when switching tasks
  useEffect(() => {
    setActiveTab(
      scrollToMergeGate || (!task.archived && task.status === 'ready') ? 'changes' : 'overview',
    );
    setWideOverride(null);
    setMergeSummary(null);
    setNewLabelInput('');
    setOtherWorkflowOpen(false);
    setExpandedVerifySteps({});
    setReviewFormOpen(false);
    setAdvisorPromptOpen(false);
    setReviewSummary('');
    setAdvisorPrompt('');
    setEvents([]);
    setTaskHandoffs([]);
  }, [task.id]);

  // Switch directly to Changes & Merge when triggered via Open Merge Gate
  useEffect(() => {
    if (!scrollToMergeGate) return;
    setActiveTab('changes');
    onMergeGateScrolled?.();
  }, [scrollToMergeGate, onMergeGateScrolled]);

  // Open inline Verdict or Ask Advisor composer when triggered directly from a review card CTA
  useEffect(() => {
    if (!initialAction) return;
    setActiveTab('overview');
    if (initialAction === 'advisor' && advisorPane) {
      setReviewFormOpen(false);
      setAdvisorPromptOpen(true);
    } else if (initialAction === 'verdict') {
      setAdvisorPromptOpen(false);
      setReviewFormOpen(true);
    }
    onInitialActionConsumed?.();
  }, [initialAction, advisorPane, onInitialActionConsumed]);

  useEffect(() => {
    if (activeTab !== 'overview') return;
    if (reviewFormOpen) reviewInput.current?.focus();
    if (advisorPromptOpen) advisorInput.current?.focus();
  }, [activeTab, reviewFormOpen, advisorPromptOpen]);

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
    if (!panes.some((pane) => pane.id === reviewerPaneId)) {
      const preferred = reviewPane ?? advisorPane ?? panes[0];
      setReviewerPaneId(preferred?.id ?? '');
    }
  }, [reviewerPaneId, reviewPane, advisorPane, panes]);

  const loadDetail = useCallback(async () => {
    const request = ++activityRequest.current;
    setActivityStatus('loading');
    try {
      const detail = await apiClient.getTaskDetail(task.workspaceId, task.id);
      if (activityRequest.current !== request) return;
      setEvents(detail.events ?? []);
      setTaskHandoffs(detail.handoffs ?? []);
      setActivityStatus('ready');
    } catch {
      if (activityRequest.current === request) setActivityStatus('error');
    }
  }, [task.workspaceId, task.id]);

  useEffect(() => {
    void loadDetail();
    return () => { activityRequest.current += 1; };
  }, [loadDetail, task.updatedAt]);

  const [discardAction, setDiscardAction] = useState<(() => void) | null>(null);
  const [inlineSaved, setInlineSaved] = useState(false);
  const inlineSavedTimerRef = useRef<number | null>(null);
  const taskSessionRef = useRef(0);

  const clearInlineSaved = useCallback(() => {
    if (inlineSavedTimerRef.current !== null) {
      window.clearTimeout(inlineSavedTimerRef.current);
      inlineSavedTimerRef.current = null;
    }
    setInlineSaved(false);
  }, []);

  const flashInlineSaved = useCallback((expectedSession?: number) => {
    if (expectedSession !== undefined && taskSessionRef.current !== expectedSession) {
      return;
    }
    if (inlineSavedTimerRef.current !== null) {
      window.clearTimeout(inlineSavedTimerRef.current);
    }
    setInlineSaved(true);
    const timerSession = taskSessionRef.current;
    inlineSavedTimerRef.current = window.setTimeout(() => {
      inlineSavedTimerRef.current = null;
      if (taskSessionRef.current === timerSession) {
        setInlineSaved(false);
      }
    }, 1500);
  }, []);

  useEffect(() => () => {
    taskSessionRef.current += 1;
    if (inlineSavedTimerRef.current !== null) {
      window.clearTimeout(inlineSavedTimerRef.current);
      inlineSavedTimerRef.current = null;
    }
  }, []);
  const suppressConclusionBlurSaveRef = useRef(false);

  const closeDrawer = useCallback(() => {
    taskSessionRef.current += 1;
    clearInlineSaved();
    onClose();
  }, [clearInlineSaved, onClose]);

  const isDirty = title.trim() !== task.title || description !== task.description;
  const savedConclusion = task.conclusion ?? '';
  const conclusionDirty = conclusionInput.trim() !== savedConclusion.trim();
  const hasUnsavedChanges = isDirty || conclusionDirty || Boolean(reviewSummary.trim() || advisorPrompt.trim() || newLabelInput.trim());

  const handleBeforeClose = useCallback((action = closeDrawer) => {
    if (hasUnsavedChanges) {
      suppressConclusionBlurSaveRef.current = true;
      setDiscardAction(() => action);
      return false;
    }
    return true;
  }, [hasUnsavedChanges, closeDrawer]);

  const requestLeave = (action: () => void) => {
    if (handleBeforeClose(action)) action();
  };

  const holdConclusionSave = () => {
    if (hasUnsavedChanges) suppressConclusionBlurSaveRef.current = true;
  };

  const openTerminal = (paneId: string) => requestLeave(() => {
    closeDrawer();
    jumpToPane(paneId);
  });

  useEffect(() => {
    taskSessionRef.current += 1;
    suppressConclusionBlurSaveRef.current = false;
    setDiscardAction(null);
    clearInlineSaved();
  }, [task.id, clearInlineSaved]);

  if (!activeWorkspace) return null;

  const isWide = wideOverride !== null ? wideOverride : activeTab === 'changes';
  const escalated = isTaskEscalated(task);

  const handleSaveConclusion = async (overrideValue?: string | null) => {
    const rawValue = overrideValue !== undefined ? overrideValue : conclusionInput;
    const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
    const nextValue = trimmed.length > 0 ? trimmed : null;
    if ((nextValue ?? '') === savedConclusion.trim()) {
      setConclusionInput(savedConclusion);
      return;
    }
    const reqSession = taskSessionRef.current;
    setSavingConclusion(true);
    try {
      const updated = await updateTask(task.id, { conclusion: nextValue });
      if (taskSessionRef.current !== reqSession) return;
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
      if (taskSessionRef.current === reqSession) {
        setSavingConclusion(false);
      }
    }
  };

  const handleSave = async () => {
    if (saving || !title.trim()) return;
    const reqSession = taskSessionRef.current;
    setSaving(true);
    try {
      const updated = await updateTask(task.id, {
        title: title.trim(),
        description,
      });
      if (taskSessionRef.current !== reqSession) return;
      if (updated) {
        pushToast({ title: t('board.drawer.toast.taskSaved'), tone: 'success' });
        await loadDetail();
      }
    } finally {
      if (taskSessionRef.current === reqSession) {
        setSaving(false);
      }
    }
  };

  const handleStatusChange = async (nextStatus: TaskStatus) => {
    const reqSession = taskSessionRef.current;
    setStatus(nextStatus);
    const updated = await updateTask(task.id, { status: nextStatus });
    if (taskSessionRef.current !== reqSession) return;
    if (updated) {
      flashInlineSaved(reqSession);
      await loadDetail();
    } else {
      setStatus(task.status);
    }
  };

  const handlePriorityChange = async (nextPriority: TaskPriority) => {
    const reqSession = taskSessionRef.current;
    setPriority(nextPriority);
    const updated = await updateTask(task.id, { priority: nextPriority });
    if (taskSessionRef.current !== reqSession) return;
    if (updated) {
      flashInlineSaved(reqSession);
    } else {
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
    if (merged.length === task.labels.length) {
      setNewLabelInput('');
      return;
    }
    const reqSession = taskSessionRef.current;
    const updated = await updateTask(task.id, { labels: merged });
    if (taskSessionRef.current !== reqSession) return;
    if (updated) {
      setNewLabelInput((current) => current === newLabelInput ? '' : current);
      flashInlineSaved(reqSession);
    }
  };

  const handleRemoveLabel = async (labelToRemove: string) => {
    const reqSession = taskSessionRef.current;
    const nextLabels = task.labels.filter((l) => l !== labelToRemove);
    const updated = await updateTask(task.id, { labels: nextLabels });
    if (taskSessionRef.current !== reqSession) return;
    if (updated) {
      flashInlineSaved(reqSession);
    }
  };

  const handleDispatchDev = async () => {
    if (!devPane || dispatching) return;
    await runTaskHandoff(task, () => handoffTask(task.id, {
      toPaneId: devPane.id,
      kind: 'assign',
      message: `Work on task "${task.title}": ${task.description || 'Follow repo AGENTS.md conventions and hand off to Review when ready.'}`,
      respectDraftShield: true,
    }));
    await loadDetail();
  };

  const handleHandoffReview = async () => {
    if (reviewPanes.length === 0 || dispatching) return;
    const maxRounds = task.maxReviewRounds || activeWorkspace.maxReviewRounds || 2;
    const targets = shouldEscalateReview(task.reviewRound, maxRounds) ? [reviewPanes[0]] : reviewPanes;
    const message = `Please review task "${task.title}" (round ${task.reviewRound + 1}/${maxRounds}). Focus on real bugs, regressions, and test coverage.`;
    await runTaskHandoff(task, () => Promise.allSettled(
      targets.map((pane) => handoffTask(task.id, {
        fromPaneId: devPane?.id,
        toPaneId: pane.id,
        kind: 'review_request',
        message,
        respectDraftShield: true,
      })),
    ));
    await loadDetail();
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

  // Check archived / done first, then surface the single stage-appropriate primary action
  type SecondaryWorkflowActionKey = 'dispatch' | 'review' | 'verdict' | 'advisor' | 'verify';
  const isTerminalWorkflowState = Boolean(task.archived || task.status === 'done');
  const primaryActionKey: 'dispatch' | 'review' | 'verdict' | 'advisor' | 'merge' | null =
    isTerminalWorkflowState
      ? null
      : task.status === 'inbox'
        ? 'dispatch'
        : task.status === 'active'
          ? 'review'
          : task.status === 'review'
            ? escalated && advisorPane
              ? 'advisor'
              : 'verdict'
            : task.status === 'ready'
              ? 'merge'
              : null;

  const verifyInlineInFailedResult =
    !isTerminalWorkflowState && task.lastVerifyResult?.passed === false;

  const otherWorkflowKeys: SecondaryWorkflowActionKey[] = (
    ['dispatch', 'review', 'verdict', 'advisor', 'verify'] as const
  ).filter((key) => {
    if (key === primaryActionKey) return false;
    if (key === 'verify' && verifyInlineInFailedResult) return false;
    return true;
  });

  const renderWorkflowActionButton = (
    actionKey: SecondaryWorkflowActionKey | 'merge',
    isPrimary: boolean,
  ) => {
    const variant = isPrimary ? 'tinted' : 'secondary';
    switch (actionKey) {
      case 'merge':
        return (
          <Button
            key="merge"
            variant={variant}
            size="lg"
            data-testid="task-review-and-merge"
            onClick={() => setActiveTab('changes')}
          >
            <GitMerge aria-hidden="true" />
            <span>{t('board.drawer.action.reviewAndMerge')}</span>
          </Button>
        );
      case 'dispatch':
        return (
          <Button
            key="dispatch"
            variant={variant}
            size="lg"
            data-testid="task-dispatch-dev"
            disabled={dispatching || !devPane}
            title={
              devPane
                ? t('board.drawer.action.dispatchDevTitle', { name: devPane.name })
                : t('board.drawer.action.noDevPane')
            }
            onClick={() => void handleDispatchDev()}
          >
            <Send aria-hidden="true" />
            <span>{t('board.drawer.action.dispatchDev')}</span>
          </Button>
        );
      case 'review':
        return (
          <Button
            key="review"
            variant={variant}
            size="lg"
            data-testid="task-handoff-review"
            disabled={dispatching || !reviewPane}
            title={
              reviewPanes.length > 0
                ? t('board.drawer.action.handoffReviewTitle', {
                    name: reviewPanes.map((p) => p.name).join(', '),
                  })
                : t('board.drawer.action.noReviewPane')
            }
            onClick={() => void handleHandoffReview()}
          >
            <ArrowRight aria-hidden="true" />
            <span className="tabular-nums">
              {t('board.drawer.action.handoffReview', {
                round: task.reviewRound,
                max: task.maxReviewRounds,
              })}
            </span>
          </Button>
        );
      case 'verdict':
        return (
          <Button
            key="verdict"
            variant={variant}
            size="lg"
            data-testid="task-record-review-toggle"
            aria-expanded={reviewFormOpen}
            onClick={() => {
              setAdvisorPromptOpen(false);
              setReviewFormOpen((v) => !v);
            }}
          >
            <ClipboardCheck aria-hidden="true" />
            <span>{t('board.drawer.action.recordVerdict')}</span>
          </Button>
        );
      case 'advisor':
        return (
          <Button
            key="advisor"
            variant={variant}
            size="lg"
            data-testid="task-ask-advisor"
            aria-expanded={advisorPromptOpen}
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
          >
            <Compass aria-hidden="true" />
            <span>{t('board.drawer.action.askAdvisor')}</span>
          </Button>
        );
      case 'verify':
        return (
          <Button
            key="verify"
            variant={variant}
            size="lg"
            data-testid="task-run-verify"
            disabled={verifying}
            onClick={() => void handleRunVerify()}
          >
            <ShieldCheck aria-hidden="true" />
            <span>
              {verifying
                ? t('board.drawer.action.verifying')
                : t('board.drawer.action.runVerify')}
            </span>
          </Button>
        );
    }
  };

  // 结论卡片的状态条：升级为 danger，就绪为 ok，其余不着色
  const conclusionTone: StatusTone | undefined = escalated ? 'danger' : task.status === 'ready' ? 'ok' : undefined;

  const tabId = (tab: DrawerTabId) => `${tabIdPrefix}-tab-${tab}`;
  const panelId = (tab: DrawerTabId) => `${tabIdPrefix}-panel-${tab}`;
  const mergeReady = Boolean(task.mergedSha || mergeSummary?.canMerge);
  const tabLabels: Record<DrawerTabId, string> = {
    overview: t('board.drawer.tab.overview'),
    changes: t('board.drawer.tab.changes'),
    activity: t('board.drawer.tab.activity'),
  };
  const tabCounts: Record<DrawerTabId, number | undefined> = {
    overview: undefined,
    changes: mergeSummary && mergeSummary.filesCount > 0 ? mergeSummary.filesCount : undefined,
    activity: activityStatus === 'ready' || timeline.length > 0 ? timeline.length : undefined,
  };
  const reviewRoundsTone: BadgeTone = escalated ? 'danger' : task.reviewRound > 0 ? 'warn' : 'neutral';
  const widthToggleLabel = isWide ? t('board.drawer.switchCompact') : t('board.drawer.expandWide');

  return (
    <DrawerShell
      open
      onClose={closeDrawer}
      onBeforeClose={handleBeforeClose}
      blocking={false}
      dirty={hasUnsavedChanges}
      autoFocus
      trapFocus
      focusSyncKey={task.id}
      testId="task-detail-drawer"
      ariaLabel={task.title}
      size={isWide ? 'xl' : 'lg'}
      onBackdropPointerDown={holdConclusionSave}
      onBackdropMouseDown={holdConclusionSave}
      overlayChildren={
        <ConfirmDialog
          destructive
          open={discardAction !== null}
          stopKeyPropagation
          title={t('board.drawer.discardDialog.title')}
          description={t('board.drawer.discardDialog.desc')}
          confirmLabel={t('board.drawer.discardDialog.confirm')}
          cancelLabel={t('board.drawer.discardDialog.cancel')}
          onConfirm={() => {
            suppressConclusionBlurSaveRef.current = true;
            setTitle(task.title);
            setDescription(task.description);
            setConclusionInput(task.conclusion ?? '');
            setReviewSummary('');
            setAdvisorPrompt('');
            setNewLabelInput('');
            setDiscardAction(null);
            discardAction?.();
          }}
          onCancel={() => {
            suppressConclusionBlurSaveRef.current = false;
            setDiscardAction(null);
          }}
        />
      }
    >
        {/* 头部留在页面里写：DrawerHeader 是固定 48 高的单行，只有 h2 标题槽，关闭键也接不了下面的 holdConclusionSave */}
        <header className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-2 @[24rem]:px-5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {activeTab !== 'overview' && (
              <h2 title={task.title} className="max-w-52 truncate text-14 font-semibold text-[var(--text-primary)]">
                {task.title}
              </h2>
            )}
            <div className="inline-flex shrink-0 items-center gap-0.5">
              {typeof task.seq === 'number' && (
                <span
                  data-testid="drawer-task-seq"
                  className="shrink-0 text-12 font-semibold tabular-nums text-[var(--text-muted)]"
                >
                  #{task.seq}
                </span>
              )}
              <CopyButton
                text={task.id}
                iconOnly
                variant="secondary"
                size="sm"
                title={t('board.drawer.copyTaskIdTitle', { id: task.id })}
                aria-label={t('board.drawer.copyTaskId')}
              />
            </div>

            <Select
              data-testid="drawer-status-select"
              aria-label={t('board.drawer.statusAria')}
              value={status}
              onChange={(next) => void handleStatusChange(next)}
              options={KANBAN_COLUMNS.map((col) => ({
                value: col,
                label: getTaskStatusLabel(col, locale),
                icon: <StatusDot tone={TASK_STATUS_TONE[col]} />,
              }))}
            />

            <Select
              data-testid="drawer-priority-select"
              aria-label={t('board.drawer.priorityAria')}
              value={priority}
              onChange={(next) => void handlePriorityChange(next)}
              options={PRIORITY_OPTIONS.map((value) => ({ value, label: getPriorityLabel(value, locale) }))}
            />

            {/* Review Round / Escalation Indicator */}
            <Badge data-testid="drawer-review-rounds" tone={reviewRoundsTone} className="tabular-nums">
              {escalated && <AlertTriangle aria-hidden="true" />}
              <span>
                R{task.reviewRound}/{task.maxReviewRounds}
                {escalated ? t('board.drawer.escalatedSuffix') : ''}
              </span>
            </Badge>

            {inlineSaved && (
              <Badge data-testid="drawer-inline-saved" role="status" aria-live="polite" tone="ok">
                <Check aria-hidden="true" />
                <span>{t('board.drawer.inlineSaved')}</span>
              </Badge>
            )}
          </div>

          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
            {/* Persistent One-Click Jump to Task Terminal (available across all drawer tabs) */}
            {headerTargetPane && (
              <Button
                variant="secondary"
                size="md"
                data-testid="drawer-header-jump-pane"
                onPointerDown={holdConclusionSave}
                onMouseDown={holdConclusionSave}
                onClick={() => openTerminal(headerTargetPane.id)}
                title={t('board.drawer.jumpToPaneTitle', { name: headerTargetPane.name })}
              >
                <Terminal />
                <span className="max-w-24 truncate">
                  {t('board.drawer.openTerminal', { name: headerTargetPane.name })}
                </span>
                <ArrowUpRight />
              </Button>
            )}

            {/* Wide / Compact Drawer Toggle */}
            <Tooltip content={widthToggleLabel}>
              <Button
                variant="secondary"
                size="md"
                iconOnly
                data-testid="drawer-width-toggle"
                onClick={() => setWideOverride(!isWide)}
                aria-label={widthToggleLabel}
                className="max-sm:hidden"
              >
                {isWide ? <Minimize2 /> : <Maximize2 />}
              </Button>
            </Tooltip>

            {taskActions && (
              <TaskActionsMenu
                key={task.id}
                task={task}
                location="drawer"
                copiedId={copiedTaskId}
                onCopyId={() => void copyTaskId(task.id)}
                {...taskActions}
                onAction={(kind, selected, trigger) => {
                  if (kind === 'transfer') requestLeave(() => taskActions.onAction(kind, selected, trigger));
                  else taskActions.onAction(kind, selected, trigger);
                }}
              />
            )}

            <Button
              variant="secondary"
              size="md"
              iconOnly
              data-testid="close-task-drawer"
              onPointerDown={holdConclusionSave}
              onMouseDown={holdConclusionSave}
              onClick={() => requestLeave(closeDrawer)}
              aria-label={t('board.drawer.closeAria')}
            >
              <X />
            </Button>
          </div>
        </header>

        <SegmentedControl
          kind="tabs"
          variant="underline"
          data-testid="drawer-tabs"
          aria-label={t('board.drawer.tabsAria')}
          value={activeTab}
          onChange={setActiveTab}
          options={DRAWER_TABS.map((tab) => ({
            value: tab,
            id: tabId(tab),
            controls: panelId(tab),
            count: tabCounts[tab],
            label:
              tab === 'changes' && mergeReady ? (
                <>
                  {tabLabels[tab]}
                  <CheckCircle2
                    aria-label={
                      task.mergedSha ? t('board.drawer.mergedAria') : t('board.drawer.mergeableAria')
                    }
                    className="text-[var(--ok-fg)]"
                  />
                </>
              ) : (
                tabLabels[tab]
              ),
          }))}
          className="shrink-0 px-4 @[24rem]:px-5"
        />

        {DRAWER_TABS.map(
          (tab) =>
            tab !== activeTab && (
              <div key={tab} id={panelId(tab)} role="tabpanel" aria-labelledby={tabId(tab)} hidden />
            ),
        )}

        {/* Tab 1: Overview */}
        {activeTab === 'overview' && (
          <div
            id={panelId('overview')}
            role="tabpanel"
            aria-labelledby={tabId('overview')}
            tabIndex={0}
            data-testid="drawer-panel-overview"
            className="focus-ring-inset min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 [overflow-wrap:anywhere] @[24rem]:px-5"
          >
            {/* Inline-Editable Borderless Hero Title + Description */}
            <div
              className="space-y-1.5"
              onPaste={(e: ClipboardEvent<HTMLDivElement>) => {
                const originatingTaskId = task.id;
                void readNativeAttachmentsOnPaste(e).then((pasted) => {
                  if (
                    pasted.length > 0 &&
                    drawerMountedRef.current &&
                    activeTaskIdRef.current === originatingTaskId
                  ) {
                    void enqueueTaskAttachmentMutation(
                      originatingTaskId,
                      (latest) => mergeAttachments(latest, pasted),
                      updateTask,
                    );
                  }
                });
              }}
            >
              {/* 标题换行会被去掉，不能拉伸；Textarea 的 inline 款固定 resize-y，className 盖不住，这里仍写原生 textarea */}
              <textarea
                rows={1}
                data-testid="drawer-title-input"
                value={title}
                readOnly={saving}
                onChange={(e) => setTitle(e.target.value.replace(/[\r\n]+/g, ' '))}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || isImeComposingEvent(e.nativeEvent)) return;
                  e.preventDefault();
                  if ((e.metaKey || e.ctrlKey) && isDirty) void handleSave();
                }}
                aria-label={t('board.newTaskModal.titleAria')}
                className="focus-ring-inset -mx-1.5 block max-h-32 w-[calc(100%+0.75rem)] field-sizing-content resize-none overflow-y-auto rounded-md bg-transparent px-1.5 py-1 text-16 font-semibold wrap-anywhere text-[var(--text-primary)] transition-colors duration-150 ease-[var(--ease)] hover:bg-[var(--bg-hover)]"
              />
              {/* inline 款不定字号和颜色，随外层 */}
              <div className="text-13 text-[var(--text-secondary)]">
                <Textarea
                  variant="inline"
                  rows={1}
                  data-testid="drawer-desc-input"
                  value={description}
                  readOnly={saving}
                  onChange={(e) => setDescription(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && isDirty && !isImeComposingEvent(e.nativeEvent)) {
                      e.preventDefault();
                      void handleSave();
                    }
                  }}
                  placeholder={t('board.drawer.descPlaceholder')}
                  aria-label={t('board.newTaskModal.descAria')}
                  className="-mx-1.5 block min-h-[2.75rem] w-[calc(100%+0.75rem)] field-sizing-content"
                />
              </div>

              {isDirty && (
                <div className="flex items-center justify-end gap-2 pt-1">
                  <Button
                    variant="secondary"
                    size="md"
                    disabled={saving}
                    onClick={() => {
                      setTitle(task.title);
                      setDescription(task.description);
                    }}
                  >
                    {t('board.drawer.discard')}
                  </Button>
                  <Button
                    variant="tinted"
                    size="md"
                    data-testid="drawer-save-button"
                    disabled={saving || !title.trim()}
                    onClick={() => void handleSave()}
                  >
                    <Save />
                    <span>{saving ? t('board.drawer.saving') : t('common.save')}</span>
                  </Button>
                </div>
              )}
            </div>

            {/* 可编辑的结论：放了输入框和按钮，不能做成 Notice 那样的播报区，用 Card 的顶部状态条表达状态 */}
            <Card density="compact" tone={conclusionTone} data-testid="task-conclusion-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="task-conclusion-field"
                  className="text-12 font-medium text-[var(--text-muted)]"
                >
                  {t('board.drawer.conclusion')}
                </label>
                {(conclusionDirty || conclusionFocused) && (
                  <div className="flex items-center gap-1.5">
                    {savedConclusion && (
                      <Button
                        variant="secondary"
                        size="sm"
                        data-testid="task-conclusion-clear"
                        disabled={savingConclusion}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => void handleSaveConclusion(null)}
                      >
                        {t('board.drawer.clear')}
                      </Button>
                    )}
                    <Button
                      variant="tinted"
                      size="sm"
                      data-testid="task-conclusion-save"
                      disabled={savingConclusion || !conclusionDirty}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void handleSaveConclusion()}
                    >
                      <Save />
                      <span>
                        {savingConclusion ? t('board.drawer.saving') : t('common.save')}
                      </span>
                    </Button>
                  </div>
                )}
              </div>
              {/* 隐藏的镜像撑出高度，输入框随内容长高；镜像和输入框共用外层的字号与行高。
                  不能拉伸，Textarea 的 inline 款固定 resize-y，这里仍写原生 textarea */}
              <div className="mt-1 grid grid-cols-[minmax(0,1fr)] text-13 font-medium">
                <div
                  aria-hidden="true"
                  className="pointer-events-none invisible col-start-1 row-start-1 min-h-6 whitespace-pre-wrap break-words py-0.5"
                >
                  {(conclusionInput || t('board.drawer.conclusionPlaceholder')) + '\u200b'}
                </div>
                <textarea
                  id="task-conclusion-field"
                  data-testid="task-conclusion-input"
                  rows={1}
                  maxLength={500}
                  value={conclusionInput}
                  onFocus={() => {
                    suppressConclusionBlurSaveRef.current = false;
                    setConclusionFocused(true);
                  }}
                  onChange={(e) => setConclusionInput(e.target.value)}
                  onBlur={() => {
                    setConclusionFocused(false);
                    if (suppressConclusionBlurSaveRef.current) {
                      return;
                    }
                    if (conclusionDirty) {
                      void handleSaveConclusion();
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !isImeComposingEvent(e.nativeEvent)) {
                      e.preventDefault();
                      void handleSaveConclusion();
                    }
                  }}
                  placeholder={t('board.drawer.conclusionPlaceholder')}
                  className="focus-ring-inset col-start-1 row-start-1 h-full w-full resize-none overflow-hidden break-words rounded-sm bg-transparent py-0.5 text-[var(--text-primary)] placeholder:font-normal placeholder:text-[var(--text-faint)]"
                />
              </div>
            </Card>

            {/* Stage-Primary Workflow Action + Default-Collapsed Secondary Actions (before attachments) */}
            <section data-testid="drawer-workflow-actions" className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                {primaryActionKey && renderWorkflowActionButton(primaryActionKey, true)}

                {primaryActionKey === 'dispatch' && !devPane && (
                  <span
                    data-testid="task-dispatch-dev-reason"
                    className="text-12 text-[var(--text-muted)]"
                  >
                    {t('board.drawer.action.noDevPane')}
                  </span>
                )}

                {primaryActionKey === 'review' && !reviewPane && (
                  <span
                    data-testid="task-handoff-review-reason"
                    className="text-12 text-[var(--text-muted)]"
                  >
                    {t('board.drawer.action.noReviewPane')}
                  </span>
                )}

                {handoffPending && (
                  <span role="status" className="text-12 text-[var(--text-secondary)]">
                    {t('board.card.handoffPending')}
                  </span>
                )}

                {otherWorkflowKeys.length > 0 && (
                  <Button
                    variant="secondary"
                    size="lg"
                    data-testid="drawer-other-workflow-toggle"
                    aria-expanded={otherWorkflowOpen}
                    aria-controls="drawer-other-workflow-panel"
                    onClick={() => setOtherWorkflowOpen((open) => !open)}
                  >
                    <ChevronRight
                      aria-hidden="true"
                      className={`transition-transform ${otherWorkflowOpen ? 'rotate-90' : ''}`}
                    />
                    <span>{t('board.drawer.action.otherWorkflow')}</span>
                  </Button>
                )}
              </div>

              {otherWorkflowOpen && otherWorkflowKeys.length > 0 && (
                <div
                  id="drawer-other-workflow-panel"
                  data-testid="drawer-other-workflow-panel"
                  className="flex flex-wrap items-center gap-2"
                >
                  {otherWorkflowKeys.map((actionKey) => renderWorkflowActionButton(actionKey, false))}
                </div>
              )}

              {/* Inline Ask Advisor Composer (kept outside collapsible button list so drafts persist) */}
              {advisorPromptOpen && advisorPane && (
                <Card density="compact" className="space-y-2.5">
                  <Textarea
                    ref={advisorInput}
                    aria-label={t('board.drawer.action.askAdvisor')}
                    rows={2}
                    value={advisorPrompt}
                    onChange={(e) => setAdvisorPrompt(e.target.value)}
                    placeholder={t('board.drawer.advisor.placeholder', {
                      name: advisorPane.name,
                    })}
                    className="w-full"
                  />
                  <div className="flex justify-end gap-2">
                    <Button
                      variant="secondary"
                      size="md"
                      onClick={() => { setAdvisorPrompt(''); setAdvisorPromptOpen(false); }}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      variant="tinted"
                      size="md"
                      data-testid="confirm-ask-advisor"
                      disabled={dispatching}
                      onClick={() => void handleAskAdvisor()}
                    >
                      {t('board.drawer.advisor.send')}
                    </Button>
                  </div>
                </Card>
              )}

              {/* Inline Record Review Verdict Form (kept outside collapsible button list so drafts persist) */}
              {reviewFormOpen && (
                <Card density="compact" data-testid="record-review-form" className="space-y-2.5">
                  <div className="grid grid-cols-1 gap-2 @[28rem]:grid-cols-2">
                    <Select
                      aria-label={t('board.drawer.verdict.reviewer')}
                      value={reviewerPaneId}
                      onChange={setReviewerPaneId}
                      options={panes.map((p) => ({ value: p.id, label: formatPaneWithRole(p, locale) }))}
                      className="w-full"
                    />
                    <Select
                      data-testid="review-decision-select"
                      aria-label={t('board.drawer.verdict.decision')}
                      value={reviewDecision}
                      onChange={setReviewDecision}
                      options={[
                        { value: 'approved', label: t('board.verdict.decision.approved') },
                        { value: 'changes_requested', label: t('board.verdict.decision.changes_requested') },
                        { value: 'escalated', label: t('board.verdict.option.escalated') },
                      ]}
                      className="w-full"
                    />
                  </div>
                  {panes.length === 0 && (
                    <p className="text-12 text-[var(--text-secondary)]">{t('board.drawer.verdict.noPanes')}</p>
                  )}
                  <Textarea
                    ref={reviewInput}
                    aria-label={t('board.drawer.verdict.summary')}
                    rows={3}
                    data-testid="review-summary-input"
                    value={reviewSummary}
                    onChange={(e) => setReviewSummary(e.target.value)}
                    placeholder={t('board.drawer.verdict.placeholder')}
                    className="w-full"
                  />
                  {reviewDecision === 'changes_requested' && reviewRouting?.hintText && (
                    <p
                      data-testid="review-routing-hint"
                      className={`text-12 ${
                        reviewRouting.willHitReviewCap
                          ? 'text-[var(--danger-fg)]'
                          : 'text-[var(--text-muted)]'
                      }`}
                    >
                      {reviewRouting.hintText}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Button
                      variant="secondary"
                      size="md"
                      data-testid="pull-review-from-pane"
                      disabled={!reviewerPaneId || pullingFromPane}
                      onClick={() => void handlePullReviewFromPane()}
                      title={t('board.drawer.verdict.pullTitle')}
                    >
                      <Terminal />
                      <span>
                        {pullingFromPane
                          ? t('board.drawer.verdict.pulling')
                          : t('board.drawer.verdict.pullFromPane')}
                      </span>
                    </Button>
                    <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                      <Button
                        variant="secondary"
                        size="md"
                        onClick={() => { setReviewSummary(''); setReviewFormOpen(false); }}
                      >
                        {t('common.cancel')}
                      </Button>
                      <Button
                        variant="tinted"
                        size="md"
                        data-testid="submit-review-verdict"
                        disabled={!reviewerPaneId || !reviewSummary.trim() || dispatching}
                        onClick={() => void handleSubmitReview()}
                      >
                        {t('board.drawer.action.recordVerdict')}
                      </Button>
                    </div>
                  </div>
                </Card>
              )}
            </section>

            {/* Native Local Attachments */}
            <section
              data-testid="drawer-attachments-section"
              className="space-y-2"
            >
              <SectionLabel as="h3" className="flex items-center gap-1.5">
                <Paperclip aria-hidden="true" className="size-3 shrink-0" />
                <span>{t('board.attachments.title')}</span>
                {(task.attachments?.length ?? 0) > 0 && (
                  <CountBadge count={task.attachments!.length} />
                )}
              </SectionLabel>
              <NativeAttachmentStrip
                key={task.id}
                attachments={task.attachments ?? []}
                onRemove={(removed: TaskAttachment) => {
                  const originatingTaskId = task.id;
                  if (!drawerMountedRef.current || activeTaskIdRef.current !== originatingTaskId) {
                    return;
                  }
                  void enqueueTaskAttachmentMutation(
                    originatingTaskId,
                    (latest) => latest.filter((item) => item.path !== removed.path),
                    updateTask,
                  );
                }}
                onAdd={(incoming: TaskAttachment[]) => {
                  const originatingTaskId = task.id;
                  if (!drawerMountedRef.current || activeTaskIdRef.current !== originatingTaskId) {
                    return;
                  }
                  void enqueueTaskAttachmentMutation(
                    originatingTaskId,
                    (latest) => mergeAttachments(latest, incoming),
                    updateTask,
                  );
                }}
                defaultPath={task.worktreePath || activeWorkspace.repoPath}
                showEmptyPicker
                testIdPrefix="drawer-attachments"
              />
            </section>

            {/* Compact 2-Column Hairline Property Grid */}
            <dl className="grid grid-cols-[min(5.75rem,28%)_minmax(0,1fr)] items-center gap-x-3 gap-y-2 border-y border-[var(--border-subtle)] py-3 text-12 @[24rem]:gap-x-4">
              {task.mergedSha && (
                <>
                  <dt className="text-[var(--text-muted)]">{t('board.field.mergedCommit')}</dt>
                  <dd className="flex min-w-0 items-center gap-1.5">
                    <code
                      data-testid="drawer-merged-sha"
                      className="font-mono-code rounded-sm bg-[var(--bg-elevated)] px-1.5 py-0.5 text-12 font-normal text-[var(--text-secondary)]"
                    >
                      {t('board.drawer.mergedSha', { sha: shortSha(task.mergedSha) })}
                    </code>
                  </dd>
                </>
              )}

              {task.prUrl && isSafeHttpUrl(task.prUrl) && (
                <>
                  <dt className="text-[var(--text-muted)]">{t('board.pr.drawerField')}</dt>
                  <dd className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <TaskPrBadge task={task} testId="drawer-pr-link" />
                    {task.prHeadSha && (
                      <code className="font-mono-code rounded-sm bg-[var(--bg-elevated)] px-1.5 py-0.5 text-11 text-[var(--text-muted)]">
                        {shortSha(task.prHeadSha)}
                      </code>
                    )}
                  </dd>
                </>
              )}

              <dt className="text-[var(--text-muted)]">{t('board.field.assignedPane')}</dt>
              <dd className="flex min-w-0 items-center gap-1.5">
                {assignedPane ? (
                  <button
                    type="button"
                    onPointerDown={holdConclusionSave}
                    onMouseDown={holdConclusionSave}
                    onClick={() => openTerminal(assignedPane.id)}
                    title={t('board.drawer.jumpToPaneTitle', { name: assignedPane.name })}
                    className="focus-ring -ml-1.5 inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 rounded-md px-1.5 py-0.5 text-left font-medium text-[var(--text-primary)] transition-colors duration-150 ease-[var(--ease)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-fg)]"
                  >
                    <span>{assignedPane.name}</span>
                    {assignedPane.name.trim().toLowerCase() !==
                      getRoleLabel(assignedPane.role, locale).trim().toLowerCase() && (
                      <span className="font-normal text-[var(--text-muted)]">
                        ({getRoleLabel(assignedPane.role, locale)})
                      </span>
                    )}
                    <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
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
                      <GitBranch aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-faint)]" />
                      <code
                        className="font-mono-code truncate text-12 text-[var(--text-primary)]"
                        title={task.branchName}
                      >
                        {task.branchName}
                      </code>
                    </div>
                    <CopyButton
                      text={task.branchName}
                      iconOnly
                      variant="secondary"
                      size="sm"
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
                      <FolderGit2 aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-faint)]" />
                      <code
                        className="font-mono-code truncate text-12 text-[var(--text-secondary)]"
                        title={task.worktreePath}
                      >
                        {task.worktreePath}
                      </code>
                    </div>
                    <CopyButton
                      text={task.worktreePath}
                      data-testid="copy-worktree-path"
                      variant="secondary"
                      size="sm"
                      title={t('board.drawer.copyWorktree')}
                    />
                  </dd>
                </>
              )}

              <dt className="self-start pt-1 text-[var(--text-muted)]">
                {t('board.field.labels')}
              </dt>
              <dd className="flex min-w-0 flex-wrap items-center gap-1.5">
                {task.labels.map((label) => (
                  <Badge
                    key={label}
                    data-testid={`drawer-label-chip-${label}`}
                    className="max-w-full"
                  >
                    <span className="truncate">#{label}</span>
                    {/* 胶囊里的移除键：比 Button sm 小，不用 Button */}
                    <button
                      type="button"
                      data-testid={`remove-label-${label}`}
                      onClick={() => void handleRemoveLabel(label)}
                      aria-label={t('board.drawer.removeLabelAria', { label })}
                      className="focus-ring -mr-0.5 shrink-0 cursor-pointer rounded-sm text-[var(--text-faint)] transition-colors duration-150 ease-[var(--ease)] hover:text-[var(--danger-fg)]"
                    >
                      <X aria-hidden="true" />
                    </button>
                  </Badge>
                ))}
                <div className="inline-flex max-w-full items-center gap-1">
                  <Input
                    type="text"
                    data-testid="drawer-label-input"
                    value={newLabelInput}
                    onChange={(e) => setNewLabelInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !isImeComposingEvent(e.nativeEvent)) {
                        e.preventDefault();
                        void handleAddLabel();
                      }
                    }}
                    aria-label={t('board.drawer.addLabel')}
                    placeholder={t('board.drawer.addLabelPlaceholder')}
                    className="w-28"
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="drawer-label-add"
                    disabled={!newLabelInput.trim()}
                    onClick={() => void handleAddLabel()}
                  >
                    <Plus />
                    <span>{t('board.drawer.addLabel')}</span>
                  </Button>
                </div>
              </dd>
            </dl>

            {/* Reviewer Verdicts — Flat Hairline Section */}
            {task.reviewVerdicts && task.reviewVerdicts.length > 0 && (
              <section
                data-testid="drawer-review-verdicts"
                className="space-y-2 border-t border-[var(--border-subtle)] pt-4"
              >
                <div className="flex items-center justify-between">
                  <SectionLabel as="h3">{t('board.drawer.verdictsTitle')}</SectionLabel>
                  <CountBadge count={task.reviewVerdicts.length} />
                </div>
                <div className="divide-y divide-[var(--border-subtle)]">
                  {task.reviewVerdicts
                    .slice()
                    .reverse()
                    .map((verdict, idx) => {
                      const reviewerPane = panes.find((p) => p.id === verdict.reviewerPaneId);
                      return (
                        <div
                          key={`${verdict.round}-${verdict.reviewerPaneId}-${verdict.createdAt}-${idx}`}
                          className="py-2.5 first:pt-1 last:pb-0"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-12">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-11 tabular-nums text-[var(--text-muted)]">
                                R{verdict.round}
                              </span>
                              <span className="font-medium text-[var(--text-primary)]">
                                {reviewerPane ? reviewerPane.name : verdict.reviewerPaneId}
                              </span>
                              <Badge tone={VERDICT_TONE[verdict.decision]}>
                                {getVerdictDecisionLabel(verdict.decision, t)}
                              </Badge>
                              {verdict.headSha && (
                                <code className="font-mono-code text-11 text-[var(--text-muted)]">
                                  @{shortSha(verdict.headSha)}
                                </code>
                              )}
                            </div>
                            <span className="tabular-nums text-[var(--text-muted)]">
                              {formatRelativeTime(verdict.createdAt, locale)}
                            </span>
                          </div>
                          {verdict.summary && (
                            <p className="mt-1 whitespace-pre-wrap text-12 text-[var(--text-secondary)]">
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
              <section
                data-testid="drawer-verify-result"
                className="space-y-2 border-t border-[var(--border-subtle)] pt-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-12 font-medium text-[var(--text-primary)]">
                    {task.lastVerifyResult.passed ? (
                      <CheckCircle2 aria-hidden="true" className="size-3.5 text-[var(--ok-fg)]" />
                    ) : (
                      <XCircle aria-hidden="true" className="size-3.5 text-[var(--danger-fg)]" />
                    )}
                    <span>
                      {task.lastVerifyResult.passed
                        ? t('board.drawer.verify.passed')
                        : t('board.drawer.verify.failed')}
                    </span>
                    <code className="font-mono-code text-11 font-normal text-[var(--text-muted)]">
                      @{shortSha(task.lastVerifyResult.headSha)}
                    </code>
                  </div>
                  <div className="flex items-center gap-2">
                    {verifyInlineInFailedResult && renderWorkflowActionButton('verify', false)}
                    <span className="text-12 tabular-nums text-[var(--text-muted)]">
                      {formatRelativeTime(task.lastVerifyResult.finishedAt, locale)}
                    </span>
                  </div>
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
                            aria-expanded={hasOutput ? isOpen : undefined}
                            onClick={() => {
                              if (!hasOutput) return;
                              setExpandedVerifySteps((prev) => ({
                                ...prev,
                                [step.commandId]: !prev[step.commandId],
                              }));
                            }}
                            className={`focus-ring flex w-full items-center justify-between gap-2 rounded-sm py-0.5 text-left text-12 ${
                              hasOutput
                                ? 'cursor-pointer hover:text-[var(--text-primary)]'
                                : 'cursor-default'
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              {hasOutput ? (
                                isOpen ? (
                                  <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-[var(--text-muted)]" />
                                ) : (
                                  <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-[var(--text-muted)]" />
                                )
                              ) : (
                                <span className="w-3 shrink-0" />
                              )}
                              <span
                                className={
                                  step.passed ? 'text-[var(--ok-fg)]' : 'text-[var(--danger-fg)]'
                                }
                              >
                                {step.passed ? '✓' : '✗'}
                              </span>
                              <span className="truncate font-medium text-[var(--text-primary)]">
                                {step.name}
                              </span>
                            </span>
                            <span className="shrink-0 text-11 tabular-nums text-[var(--text-muted)]">
                              {formatDurationMs(step.durationMs)}
                            </span>
                          </button>

                          {hasOutput && isOpen && (
                            <pre className="font-mono-code mt-1.5 max-h-48 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 text-12 text-[var(--text-secondary)]">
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
          <div
            id={panelId('changes')}
            role="tabpanel"
            aria-labelledby={tabId('changes')}
            tabIndex={0}
            data-testid="drawer-panel-changes"
            className="focus-ring-inset flex min-h-0 flex-1 flex-col overflow-hidden"
          >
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
              onPrExported={(updatedTask) => {
                useAppStore.setState((s) => ({
                  tasks: s.tasks.map((t) => (t.id === updatedTask.id ? updatedTask : t)),
                }));
                void loadDetail();
              }}
            />
          </div>
        )}

        {/* Tab 3: Activity — Vertical Timeline Rail */}
        {activeTab === 'activity' && (
          <div
            id={panelId('activity')}
            role="tabpanel"
            aria-labelledby={tabId('activity')}
            tabIndex={0}
            data-testid="drawer-panel-activity"
            className="focus-ring-inset min-h-0 flex-1 overflow-y-auto px-4 py-4 [overflow-wrap:anywhere] @[24rem]:px-5"
          >
            {activityStatus === 'error' && (
              <Notice
                tone="danger"
                className="mb-3"
                action={
                  <Button size="sm" onClick={() => void loadDetail()}>
                    {t('board.drawer.activityRetry')}
                  </Button>
                }
              >
                {t('board.drawer.activityFailed')}
              </Notice>
            )}
            {timeline.length === 0 && activityStatus === 'loading' && (
              <div className="flex justify-center py-12">
                <Spinner />
              </div>
            )}
            {timeline.length === 0 && activityStatus === 'ready' && (
              <EmptyState title={t('board.drawer.activityEmpty')} />
            )}
            {timeline.length > 0 && (
              <ol className="relative ml-2 border-l border-[var(--border-subtle)] pl-5 space-y-5">
                {timeline.map((item, idx) => {
                  const prevItem = timeline[idx + 1];
                  const stageDelta = prevItem
                    ? formatStageDelta(Date.parse(item.createdAt) - Date.parse(prevItem.createdAt))
                    : null;
                  const nodeClass = item.escalated
                    ? 'bg-[var(--danger-dot)]'
                    : item.positive
                      ? 'bg-[var(--ok-dot)]'
                      : 'bg-[var(--text-faint)]';

                  return (
                    <li key={item.id} className="relative">
                      <span
                        aria-hidden="true"
                        className={`absolute -left-[calc(1.5rem+0.5px)] top-1.5 size-2 rounded-full ring-4 ring-[var(--bg-surface)] ${nodeClass}`}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2 text-12">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={item.escalated ? 'danger' : 'neutral'}>{item.badge}</Badge>
                          <span className="text-[var(--text-muted)]">{item.actor}</span>
                          {item.deliveryStatus && (
                            // 投递状态的配色还在 utils/format.ts 的 HANDOFF_DELIVERY_META 里，等它改成 tone 后换 Badge
                            <span
                              className={`rounded-sm px-1.5 py-0.5 text-12 font-medium ${HANDOFF_DELIVERY_META[item.deliveryStatus].className}`}
                            >
                              {getHandoffDeliveryLabel(item.deliveryStatus, locale)}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {stageDelta && (
                            <Badge data-testid={`timeline-delta-${item.id}`} className="tabular-nums">
                              {stageDelta}
                            </Badge>
                          )}
                          <span className="tabular-nums text-[var(--text-muted)]">
                            {formatRelativeTime(item.createdAt, locale)}
                          </span>
                        </div>
                      </div>

                      {item.text && (
                        <p className="mt-1 whitespace-pre-wrap text-12 text-[var(--text-secondary)]">
                          {item.text}
                        </p>
                      )}
                      {item.deliveryError && (
                        <p className="mt-1 text-12 text-[var(--danger-fg)]">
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
    </DrawerShell>
  );
}
