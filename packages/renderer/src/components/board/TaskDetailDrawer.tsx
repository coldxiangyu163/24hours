import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  useId,
  useRef,
  type ClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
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
  getTaskExternalPr,
  orderId,
  isSafeHttpUrl,
  resolveEffectiveReviewMode,
  isOutstandingDelivery,
  isWithdrawn,
  preferredPaneForRole,
  shouldEscalateReview,
  type HandoffEvent,
  type LocalMergeReceipt,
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
import { detailDraftKey, useWindowDraft } from '../../store/windowDrafts';
import { readDetailDraft, type DetailDraft } from './detailDraft';
import { recipientRef } from './taskDraft';
import { OrderPanel } from './OrderPanel';
import { useReviewReceipt } from './useReviewReceipt';
import { ReviewConflict, useReviewRevision } from './ReviewRevision';
import { ReviewNotification, useReviewNotification } from './ReviewNotification';
import { applyReceiptUpdate, syncState, newerHandoff, mergeTaskUpdate } from '../../store/syncRuntime';
import type { PendingMerge } from '@24hours/shared';
import { BackToInbox } from '../common/BackToInbox';
import { RecoveryActions } from '../common/WorkspaceRecovery';
import { canReceiveTaskPrompt, deliveryProblem, deliveryLabel, dispatchNotice, dispatchPolicy, isPendingAssignment, isPendingDelivery, latestDeliveries, type Delivery } from '../../utils/deliveries';
import { isTaskEscalated } from '../../utils/briefing';
import { isCandidateReady } from '../../utils/taskFeedback';
import {
  formatDurationMs,
  formatPaneWithRole,
  formatRelativeTime,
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
import { ToastContainer } from '../layout/ToastContainer';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { HandoffReceiptDialog } from './HandoffReceiptDialog';
import { useTaskHandoffHistory } from './useTaskHandoffHistory';
import { MergeGateCard, type MergePreviewSummary } from './MergeGateCard';
import { TaskFeedbackSection, useTaskFeedback } from './TaskFeedback';
import { TaskPrBadge } from './TaskPrBadge';
import { DispatchRecipient, matchesRecipient, type Recipient } from './DispatchRecipient';
import { dispatchTaskReview, runTaskHandoff, usePendingTaskHandoffs } from './pendingTaskHandoffs';
import { TaskActionsMenu, type TaskActions } from './TaskActionsMenu';
import { resolveTaskTargetPane } from './TaskCard';

interface TaskDetailDrawerProps {
  task: Task;
  taskActions?: TaskActions;
  scrollToMergeGate?: boolean;
  onMergeGateScrolled?: () => void;
  initialAction?: 'verdict' | 'advisor' | 'feedback' | null;
  onInitialActionConsumed?: () => void;
  onClose: () => void;
}

type DrawerTabId = 'overview' | 'changes' | 'activity';
const DRAWER_TABS: readonly DrawerTabId[] = ['overview', 'changes', 'activity'];
const EXTERNAL_PR_DRAWER_TABS: readonly DrawerTabId[] = ['overview', 'activity'];
type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string;

const STATUS_DOT_CLASS: Record<TaskStatus, string> = {
  inbox: 'bg-zinc-400 dark:bg-zinc-500',
  active: 'bg-sky-500',
  review: 'bg-amber-500',
  ready: 'bg-emerald-500',
  done: 'bg-emerald-500/55',
};

const TASK_EVENT_TYPE_KEYS: Record<TaskEventType, TranslationKey> = {
  created: 'board.event.created',
  status_changed: 'board.event.status_changed',
  assigned: 'board.event.assigned',
  handoff: 'board.event.handoff',
  verify_passed: 'board.event.verify_passed',
  verify_failed: 'board.event.verify_failed',
  review_recorded: 'board.event.review_recorded',
  decision_recorded: 'board.event.decision_recorded',
  feedback_added: 'board.event.feedback_added',
  feedback_resolved: 'board.event.feedback_resolved',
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
  chooseRecipient: boolean;
  willHitReviewCap: boolean;
  hintText?: string;
}

export function resolveReviewSubmitRouting(params: {
  workspace: Pick<WorkspaceConfig, 'reviewMode' | 'maxReviewRounds' | 'panes'>;
  task: Pick<Task, 'reviewRound' | 'maxReviewRounds' | 'assignedPaneId'> & { metadata?: Task['metadata'] };
  reviewerPaneId: string;
  decision: 'approved' | 'changes_requested' | 'escalated';
  locale?: Locale;
}): ReviewSubmitRouting {
  const { workspace, task, reviewerPaneId, decision, locale = 'en' } = params;
  const reviewMode = resolveEffectiveReviewMode(workspace.reviewMode, task);
  const reviewPanes = workspace.panes.filter((p) => p.role === 'review');
  const selectedReviewer = workspace.panes.find((p) => p.id === reviewerPaneId);
  const advisorPane = preferredPaneForRole(workspace.panes, 'advisor');
  const assignedPane = workspace.panes.find((p) => p.id === task.assignedPaneId);
  const devPane =
    assignedPane?.role === 'dev'
      ? assignedPane
      : preferredPaneForRole(workspace.panes, 'dev');

  const routesToAdvisorSynthesis =
    reviewMode === 'advisor_synthesizes' &&
    reviewPanes.length >= 2 &&
    selectedReviewer?.role !== 'advisor' &&
    Boolean(advisorPane);

  const maxRounds = task.maxReviewRounds || workspace.maxReviewRounds || 2;
  const nextRound = task.reviewRound + 1;
  const willHitReviewCap =
    decision === 'changes_requested' && selectedReviewer?.role !== 'advisor' && shouldEscalateReview(nextRound, maxRounds);

  const direct = decision === 'changes_requested' && !willHitReviewCap && !routesToAdvisorSynthesis;
  const chooseRecipient = direct && assignedPane?.role !== 'dev' &&
    workspace.panes.filter(pane => pane.role === 'dev' && canReceiveTaskPrompt(pane)).length > 1;
  const notifyPaneId = direct && !chooseRecipient && devPane && canReceiveTaskPrompt(devPane) ? devPane.id : undefined;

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
    } else if (chooseRecipient) {
      hintText = translate(locale, 'board.reviewNotify.choose');
    } else if (devPane && !canReceiveTaskPrompt(devPane)) {
      hintText = translate(locale, 'board.delivery.shellFeedback');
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
    chooseRecipient,
    willHitReviewCap,
    hintText,
  };
}

export interface PulledReviewVerdict {
  summary: string;
  detectedDecision?: 'approved' | 'changes_requested' | 'escalated';
}

const TUI_CHROME_LINE_RE = /^[\s─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯•·\-*=_~`❯›>$%#]+$/;
const DECISION_LINE = /^(?:[*#>\x60_ ]*|(?:decision|verdict|结论|评审决定)\s*[:：]\s*)(approved?|changes[_ -]+requested|escalated?|批准|通过|要求修改|升级)(?=$|[\s*\x60_.!。:：—-])/i;
const APPROVAL_LINE = /^(?:(?:decision|verdict|结论|评审决定)\s*[:：]\s*)?[*#>\x60_ ]*(?:approved?|批准|通过)[*\x60_ ]*[.!。！]?$/i;
const NEGATIVE_OR_MIXED = /(?:\b(?:not|cannot|can't|don't|never|if|unless|conditional(?:ly)?)\b.*\bapprove|(?:不|未|暂缓|拒绝).*?(?:通过|批准)|(?:approved?|通过|批准).*?(?:changes[_ -]+requested|escalated?|要求修改|升级)|(?:changes[_ -]+requested|escalated?|要求修改|升级).*?(?:approved?|通过|批准))/i;

export function extractReviewVerdictFromLines(lines: readonly string[]): PulledReviewVerdict {
  const cleaned = lines
    .map((line) => line.replace(/\r/g, '').trim())
    .filter((line) => line.length > 0 && !TUI_CHROME_LINE_RE.test(line));

  if (cleaned.length === 0) {
    return { summary: '' };
  }

  let matchIndex = -1;
  let detectedDecision: 'approved' | 'changes_requested' | 'escalated' | undefined;
  for (let i = 0; i < cleaned.length; i++) {
    const text = cleaned[i].replaceAll('’', "'");
    const token = DECISION_LINE.exec(text)?.[1];
    const ambiguousApproval = token && /^(?:approve|批准|通过)/i.test(token) && !APPROVAL_LINE.test(text);
    if (ambiguousApproval || NEGATIVE_OR_MIXED.test(text) || (token && detectedDecision)) {
      detectedDecision = undefined;
      matchIndex = -1;
      break;
    }
    if (!token) continue;
    matchIndex = i;
    detectedDecision = /^(?:approve|批准|通过)/i.test(token) ? 'approved'
      : /^(?:changes|要求修改)/i.test(token) ? 'changes_requested' : 'escalated';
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

function useTaskText(id: string, remote: string) {
  const [draft, setDraft] = useState({ id, base: remote, text: remote });
  const submitted = useRef<string | undefined>(undefined);
  useEffect(() => {
    setDraft(old => {
      if (old.id !== id || old.text === old.base || old.text === remote) return { id, text: remote, base: remote };
      if (submitted.current === remote) return { ...old, base: remote };
      return old;
    });
  }, [id, remote]);
  return {
    text: draft.text,
    set: (text: string) => setDraft(old => ({ id, base: text === remote ? remote : old.base, text })),
    conflict: draft.base !== remote && draft.text !== remote && draft.text !== draft.base && submitted.current !== remote,
    keep: () => setDraft(old => ({ ...old, base: remote })),
    submitted,
    accept: (sent: string, value: string) => setDraft(old => old.id === id
      ? { ...old, base: value, text: old.text === sent ? value : old.text } : old),
  };
}

export function TaskDetailDrawer(props: TaskDetailDrawerProps) {
  const scope = useAppStore(state => detailDraftKey(state, props.task));
  const { workspaceId, id } = props.task;
  useLayoutEffect(() => {
    const visibleTaskDrawer = { workspaceId, taskId: id };
    useAppStore.setState({ visibleTaskDrawer });
    return () => {
      if (useAppStore.getState().visibleTaskDrawer === visibleTaskDrawer) useAppStore.setState({ visibleTaskDrawer: undefined });
    };
  }, [workspaceId, id]);
  return <TaskEditor key={scope ?? props.task.id} {...props} scope={scope} />;
}

function TaskEditor({
  scope,
  task,
  taskActions,
  scrollToMergeGate = false,
  onMergeGateScrolled,
  initialAction = null,
  onInitialActionConsumed,
  onClose,
}: TaskDetailDrawerProps & { scope: string | null }) {
  const [saved] = useState(() => readDetailDraft(scope, task));
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const updateTask = useAppStore((s) => s.updateTask);
  const handoffTask = useAppStore((s) => s.handoffTask);
  const jumpToPane = useAppStore((s) => s.jumpToPane);
  const pushToast = useAppStore((s) => s.pushToast);

  const externalPr = getTaskExternalPr(task);
  const order = orderId(task);
  const drawerTabs = externalPr ? EXTERNAL_PR_DRAWER_TABS : DRAWER_TABS;

  const initialTab = !externalPr && initialAction !== 'feedback' &&
    (scrollToMergeGate || (!order && !saved && isCandidateReady(task))) ? 'changes' : 'overview';
  const [activeTab, setActiveTab] = useState<DrawerTabId>(initialTab);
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
  const tabRefs = useRef<Record<DrawerTabId, HTMLButtonElement | null>>({
    overview: null,
    changes: null,
    activity: null,
  });

  const handleTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    currentTab: DrawerTabId,
  ) => {
    if (isImeComposingEvent(event.nativeEvent)) return;
    const index = drawerTabs.indexOf(currentTab);
    const last = drawerTabs.length - 1;
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowLeft':
        nextIndex = index <= 0 ? last : index - 1;
        break;
      case 'ArrowRight':
        nextIndex = index >= last ? 0 : index + 1;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = last;
        break;
      default:
        return;
    }
    event.preventDefault();
    const nextTab = drawerTabs[nextIndex]!;
    setActiveTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  };
  const [wideOverride, setWideOverride] = useState<boolean | null>(null);
  const [mergeDraftDirty, setMergeDraftDirty] = useState(false);
  const [mergeSummary, setMergeSummary] = useState<MergePreviewSummary | null>(null);

  const titleDraft = useTaskText(task.id, task.title);
  const descriptionDraft = useTaskText(task.id, task.description);
  const conclusionDraft = useTaskText(task.id, task.conclusion ?? '');
  const { text: title, set: setTitle } = titleDraft;
  const { text: description, set: setDescription } = descriptionDraft;
  const { text: conclusionInput, set: setConclusionInput } = conclusionDraft;
  const [conclusionFocused, setConclusionFocused] = useState(false);
  const [savingConclusion, setSavingConclusion] = useState(false);
  const feedbackSection = useRef<HTMLElement>(null);
  const [focusFeedback, setFocusFeedback] = useState(false);
  const [priority, setPriority] = useState<TaskPriority>(task.priority);
  const [status, setStatus] = useState<TaskStatus>(task.status);
  const [newLabelInput, setNewLabelInput] = useState('');
  const [saving, setSaving] = useState(false);

  const [events, setEvents] = useState<TaskEvent[]>([]);
  const history = useTaskHandoffHistory(task.workspaceId, task.id);
  const { items: taskHandoffs, replace: replaceHistory } = history;
  const [inspecting, setInspecting] = useState<string>();
  const [olderReceipts, setOlderReceipts] = useState<Delivery[]>([]);
  const [pendingMerge, setPendingMerge] = useState<PendingMerge>();
  const [mergeReceipt, setMergeReceipt] = useState<LocalMergeReceipt>();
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
  const [reviewDecision, setReviewDecision] = useState<PulledReviewVerdict['detectedDecision']>();
  const [reviewSummary, setReviewSummary] = useState(saved?.review?.summary ?? '');
  const finishReview = useCallback(() => {
    setReviewSummary('');
    setReviewDecision(undefined);
    setReviewFormOpen(false);
  }, []);
  const receipt = useReviewReceipt(task.id, saved?.review?.requestId, finishReview);
  const [reviewer, setReviewer] = useState<Recipient | null>(saved?.review?.reviewer ?? null);
  const panes = activeWorkspace?.panes ?? [];
  const agents = panes.filter(canReceiveTaskPrompt);
  const reviewPanes = agents.filter(p => p.role === 'review');
  const reviewPane = reviewPanes[0];
  const advisorPane = preferredPaneForRole(panes, 'advisor');
  const selectedReviewer = reviewer ? panes.find(p => matchesRecipient(p, reviewer))
    : reviewPane ?? panes.find(p => p.role === 'review') ?? advisorPane ?? panes[0];
  const reviewerPaneId = selectedReviewer?.id ?? '';
  const reviewerMissing = Boolean(reviewer && !selectedReviewer);
  useEffect(() => {
    if (!reviewer && selectedReviewer && (reviewSummary.trim() || reviewDecision)) {
      setReviewer(recipientRef(selectedReviewer));
    }
  }, [reviewer, selectedReviewer, reviewSummary, reviewDecision]);
  const [pullingFromPane, setPullingFromPane] = useState(false);
  const reviewRevision = useRef(0);
  const invalidatePull = () => { reviewRevision.current++; setPullingFromPane(false); };
  const boundReview = Boolean(task.branchName || task.worktreePath);
  const [viewedDiffHead, setViewedDiffHead] = useState<string>();
  const [reviewHead, setReviewHead] = useState(saved?.review?.headSha);
  const [checkedHead, setCheckedHead] = useState<string>();
  const [headRefresh, setHeadRefresh] = useState(0);
  const [headError, setHeadError] = useState(false);
  useEffect(() => {
    setCheckedHead(undefined);
    if (activeTab !== 'overview' || !reviewFormOpen || !boundReview) return;
    let alive = true;
    setHeadError(false);
    // A draft pins its original commit. Otherwise start at the last diff the reviewer actually opened.
    const pinned = reviewSummary.trim() || reviewDecision ? reviewHead : undefined;
    const unboundDraft = saved?.review && !saved.review.headSha && headRefresh === 0 && reviewSummary.trim();
    void apiClient.getTaskDiff(task.workspaceId, task.id, { maxLines: 1 }).then((diff) => {
      if (!alive) return;
      setReviewHead(unboundDraft ? undefined : pinned ?? viewedDiffHead ?? diff.headSha);
      setCheckedHead(diff.headSha);
      setHeadError(!diff.headSha);
    }, () => { if (alive) setHeadError(true); });
    return () => { alive = false; };
  }, [task.id, task.workspaceId, task.currentHeadSha, boundReview, reviewFormOpen, activeTab, viewedDiffHead, headRefresh]);
  useEffect(() => {
    invalidatePull();
    return () => { reviewRevision.current++; };
  }, [task.id, reviewerPaneId, reviewFormOpen]);
  const headChanged = Boolean(checkedHead && checkedHead !== reviewHead);
  const headReady = !boundReview || Boolean(checkedHead && !headChanged);
  const reviewClosed = task.archived || task.status === 'done' || Boolean(task.mergedSha);
  const reviewLocked = sendingFromDrawer || reviewClosed || receipt.locked;
  const revision = useReviewRevision(task, reviewer?.id ?? reviewerPaneId, Boolean(reviewSummary.trim() || reviewDecision), saved?.review);
  const reviewConflict = revision.changed && !reviewLocked && !reviewerMissing;
  const reviewReady = !reviewLocked && !reviewConflict && Boolean(reviewerPaneId && reviewSummary.trim() && reviewDecision && headReady);
  useEffect(() => {
    if (reviewerMissing || reviewClosed || headChanged || reviewConflict || receipt.status === 'unknown' || receipt.status === 'missing') setReviewDecision(undefined);
  }, [reviewerMissing, reviewClosed, headChanged, reviewConflict, receipt.status]);

  // Ask advisor prompt
  const [advisorPromptOpen, setAdvisorPromptOpen] = useState(false);
  const [advisorPrompt, setAdvisorPrompt] = useState('');
  const checkReceiptButton = useRef<HTMLButtonElement>(null);
  const reviewInput = useRef<HTMLTextAreaElement>(null);
  const advisorInput = useRef<HTMLTextAreaElement>(null);

  const { copied: copiedTaskId, copy: copyTaskId } = useCopyFeedback(2000);

  const devPanes = agents.filter(p => p.role === 'dev');
  const manualDev = !devPanes.length && panes.some(p => !canReceiveTaskPrompt(p) && (p.role === 'dev' || p.role === 'advisor'));
  const instructions = description.trim().split(/\r?\n/, 1)[0] === title.trim() ? description.trim()
    : [title.trim(), description.trim()].filter(Boolean).join('\n\n');
  const manualReview = panes.some(p => p.role === 'review' && !canReceiveTaskPrompt(p));
  const devPane = devPanes.find(p => p.id === task.assignedPaneId) ?? devPanes[0];
  const runtimes = useAppStore(s => s.panes);
  const [dispatchChoice, setDispatchChoice] = useState<Recipient | null>(null);
  const dispatchPane = dispatchChoice ? devPanes.find(p => matchesRecipient(p, dispatchChoice)) : devPane;
  const dispatchStatus = dispatchChoice && !dispatchPane
    ? { blocked: true, hint: t('board.delivery.recipientChanged') }
    : dispatchNotice(dispatchPane, runtimes, locale);
  useEffect(() => setDispatchChoice(null), [task.id, task.assignedPaneId]);
  const assignedPane = panes.find((p) => p.id === task.assignedPaneId) ?? null;
  const headerTargetPane = resolveTaskTargetPane(task, panes);

  useEffect(() => {
    setPriority(task.priority);
  }, [task.id, task.priority]);

  useEffect(() => {
    setStatus(task.status);
  }, [task.id, task.status]);

  useEffect(() => {
    if (task.currentHeadSha && mergeSummary?.headSha && task.currentHeadSha !== mergeSummary.headSha) {
      setMergeSummary(null);
    }
  }, [task.currentHeadSha, mergeSummary?.headSha]);

  const openFeedback = () => {
    setAdvisorPromptOpen(false);
    setReviewFormOpen(false);
    setActiveTab('overview');
    setFocusFeedback(true);
  };
  // Switch directly to Changes & Merge when triggered via Open Merge Gate
  useEffect(() => {
    if (!scrollToMergeGate || externalPr) return;
    setActiveTab('changes');
    onMergeGateScrolled?.();
  }, [scrollToMergeGate, externalPr, onMergeGateScrolled]);

  // Consume a direct link once, including navigation from the terminal or keyboard.
  useEffect(() => {
    if (!initialAction) return;
    setActiveTab('overview');
    if (initialAction === 'feedback') {
      openFeedback();
    } else if (!order && initialAction === 'advisor' && advisorPane) {
      setReviewFormOpen(false);
      setAdvisorPromptOpen(true);
    } else if (!order && initialAction === 'verdict') {
      setAdvisorPromptOpen(false);
      setReviewFormOpen(true);
    }
    onInitialActionConsumed?.();
  }, [initialAction, advisorPane, onInitialActionConsumed, order]);

  useEffect(() => {
    if (activeTab !== 'overview') return;
    if (reviewFormOpen && receipt.status === 'unknown') checkReceiptButton.current?.focus();
    else if (reviewFormOpen && !receipt.locked) reviewInput.current?.focus();
    if (advisorPromptOpen) advisorInput.current?.focus();
  }, [activeTab, reviewFormOpen, advisorPromptOpen, receipt.status, receipt.locked]);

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

  const loadDetail = useCallback(async () => {
    const request = ++activityRequest.current;
    setActivityStatus('loading');
    try {
      const detail = await apiClient.getTaskDetail(task.workspaceId, task.id);
      if (activityRequest.current !== request) return;
      if (detail.task) {
        useAppStore.setState((state) => ({
          tasks: mergeTaskUpdate(state.tasks, detail.task),
        }));
      }
      setEvents(detail.events ?? []);
      replaceHistory(detail);
      setOlderReceipts(detail.outstandingDeliveries ?? []);
      setPendingMerge(detail.pendingMerge);
      setMergeReceipt(detail.mergeReceipt);
      setActivityStatus('ready');
    } catch {
      if (activityRequest.current === request) setActivityStatus('error');
    }
  }, [task.workspaceId, task.id, replaceHistory]);

  useEffect(() => {
    void loadDetail();
    return () => { activityRequest.current += 1; };
  }, [loadDetail, task.updatedAt]);

  // A disconnected client can miss a settlement that is older than the
  // workspace history window. The task record itself need not have changed.
  const queueOpen = useAppStore(s => s.paneQueueTarget !== null);
  const connected = useAppStore(s => s.wsStatus === 'connected');
  const previous = useRef({ queueOpen, connected });
  useEffect(() => {
    if ((!queueOpen && previous.current.queueOpen) || (connected && !previous.current.connected)) void loadDetail();
    previous.current = { queueOpen, connected };
  }, [queueOpen, connected, loadDetail]);

  const feedback = useTaskFeedback(task, task.currentHeadSha ?? mergeSummary?.headSha, loadDetail, saved);
  const detailSnapshot = useMemo<DetailDraft | null>(() => {
    if (feedback.closed || (!feedback.dirty && !reviewSummary.trim())) return null;
    return {
      createdAt: task.createdAt,
      note: feedback.note,
      resolutions: feedback.resolutions,
      review: reviewSummary.trim() ? {
        summary: reviewSummary, reviewer, headSha: reviewHead, requestId: receipt.requestId,
        expectedVerdictRevision: revision.expected,
      } : undefined,
    };
  }, [task.createdAt, feedback.closed, feedback.dirty, feedback.note, feedback.resolutions, reviewSummary, reviewer, reviewHead, receipt.requestId, revision.expected]);
  const localDraft = useWindowDraft(scope, detailSnapshot, feedback.busy || sendingFromDrawer);
  const resumeFeedback = () => {
    setAdvisorPromptOpen(false);
    setReviewFormOpen(false);
    feedback.resume();
    requestAnimationFrame(() => {
      const input = feedbackSection.current?.querySelector<HTMLTextAreaElement>('textarea');
      input?.focus({ preventScroll: true });
      input?.scrollIntoView?.({ block: 'center' });
    });
  };

  useEffect(() => {
    if (!focusFeedback || activeTab !== 'overview') return;
    if (feedback.pending.length === 0) feedback.setExpanded(true);
    feedbackSection.current?.focus({ preventScroll: true });
    feedbackSection.current?.scrollIntoView?.({ block: 'start' });
    setFocusFeedback(false);
  }, [activeTab, focusFeedback, feedback.pending.length, feedback.setExpanded]);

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
  const otherChanges = mergeDraftDirty || isDirty || conclusionDirty || Boolean(advisorPrompt.trim() || newLabelInput.trim());
  const hasUnsavedChanges = feedback.dirty || Boolean(reviewSummary.trim()) || otherChanges;
  const canKeepDraft = Boolean(scope && detailSnapshot && !otherChanges && !feedback.busy && !sendingFromDrawer);

  const handleBeforeClose = useCallback((action = closeDrawer) => {
    if (hasUnsavedChanges) {
      suppressConclusionBlurSaveRef.current = true;
      setDiscardAction(() => action);
      return false;
    }
    return true;
  }, [hasUnsavedChanges, closeDrawer]);
  useEffect(() => {
    syncState.drawerLeave = handleBeforeClose;
    return () => { if (syncState.drawerLeave === handleBeforeClose) syncState.drawerLeave = undefined; };
  }, [handleBeforeClose]);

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

  // Merge chronological timeline of events + handoffs
  const liveHandoffs = useAppStore(s => s.handoffs);
  const updates = useAppStore(s => s.receiptUpdates);
  const { timeline, unresolved, pendingNotes } = useMemo(() => {
    const byId = new Map(taskHandoffs.map(h => [h.id, applyReceiptUpdate(h, updates)]));
    for (const h of liveHandoffs) {
      if (h.taskId !== task.id) continue;
      const historical = byId.get(h.id);
      byId.set(h.id, historical ? newerHandoff(historical, h) : h);
    }
    const receipts = latestDeliveries(liveHandoffs.filter(h => h.taskId === task.id),
      [...taskHandoffs, ...olderReceipts].map(h => applyReceiptUpdate(h, updates)));
    const unresolved = receipts.filter(isOutstandingDelivery);
    const pendingNotes = unresolved.filter(h => h.kind === 'human_note' && isPendingDelivery(h));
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
        receiptLabel: undefined,
        checkId: undefined,
      })),
      ...[...byId.values()].map((h) => ({
        id: `ho-${h.id}`,
        createdAt: h.createdAt,
        badge: getHandoffKindLabel(h.kind, locale),
        actor: `${getActorLabel(h.fromRole ?? 'human', locale, t)} → ${getActorLabel(h.toRole, locale, t)}`,
        text: h.message,
        escalated: h.escalatedToAdvisor,
        positive: h.kind === 'review_approved',
        deliveryStatus: h.deliveryStatus,
        deliveryError: deliveryProblem(h, locale),
        receiptLabel: deliveryLabel(h, undefined, locale),
        checkId: h.deliveryStatus === 'unconfirmed' && h.deliveryVersion !== undefined ? h.id : undefined,
      })),
  ].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return { timeline, unresolved, pendingNotes };
  }, [events, taskHandoffs, olderReceipts, liveHandoffs, updates, task.id, t, locale]);

  const conflict = (field: ReturnType<typeof useTaskText>, remote: string) => field.conflict && (
    <div role="status" className="my-2 rounded border border-amber-500/50 p-2 text-xs">
      <div className="font-medium">{t('board.drawer.conflict')}</div>
      <p className="my-1 max-h-24 overflow-auto whitespace-pre-wrap break-words">{remote || t('board.drawer.emptyValue')}</p>
      <div className="flex gap-3 text-[var(--accent-fg)]">
        <button type="button" className="focus-ring" onClick={field.keep}>{t('board.drawer.keepLocal')}</button>
        <button type="button" data-testid="use-remote" className="focus-ring" onClick={() => field.set(remote)}>{t('board.drawer.useRemote')}</button>
      </div>
    </div>
  );

  if (!activeWorkspace) return null;

  const isWide = wideOverride !== null ? wideOverride : activeTab === 'changes';
  const escalated = isTaskEscalated(task);

  const handleSaveConclusion = async (overrideValue?: string | null) => {
    const rawValue = overrideValue !== undefined ? overrideValue : conclusionInput;
    const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
    const nextValue = trimmed.length > 0 ? trimmed : null;
    if (conclusionDraft.conflict || conclusionDraft.submitted.current === (nextValue ?? '')) return;
    if ((nextValue ?? '') === savedConclusion.trim()) {
      setConclusionInput(savedConclusion);
      return;
    }
    const reqSession = taskSessionRef.current;
    conclusionDraft.submitted.current = nextValue ?? '';
    setSavingConclusion(true);
    try {
      const updated = await updateTask(task.id, { conclusion: nextValue });
      if (taskSessionRef.current !== reqSession) return;
      if (conclusionDraft.submitted.current !== (nextValue ?? '')) return;
      if (updated) {
        conclusionDraft.accept(conclusionInput, updated.conclusion ?? '');
        pushToast({
          title: nextValue
            ? t('board.drawer.toast.conclusionUpdated')
            : t('board.drawer.toast.conclusionCleared'),
          tone: 'success',
        });
      }
    } finally {
      if (taskSessionRef.current === reqSession) {
        if (conclusionDraft.submitted.current === (nextValue ?? '')) conclusionDraft.submitted.current = undefined;
        if (conclusionDraft.submitted.current === undefined) setSavingConclusion(false);
      }
    }
  };

  const handleSave = async () => {
    if (titleDraft.conflict || descriptionDraft.conflict || saving || !title.trim()) return;
    const reqSession = taskSessionRef.current;
    setSaving(true);
    try {
      const updated = await updateTask(task.id, {
        title: title.trim(),
        description,
      });
      if (taskSessionRef.current !== reqSession) return;
      if (updated) {
        titleDraft.accept(title, updated.title);
        descriptionDraft.accept(description, updated.description);
        pushToast({ title: t('board.drawer.toast.taskSaved'), tone: 'success' });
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

  const assignmentPending = unresolved.some(isPendingAssignment);
  // A failed delivery is not evidence that development started. Offer the
  // current assignment again only for its actual Dev, never for an uncertain receipt.
  const retryAssignment = task.status === 'active' && devPane?.id === task.assignedPaneId &&
    unresolved.some(h => h.kind === 'assign' && h.toPaneId === devPane?.id && (h.deliveryStatus === 'failed' || isWithdrawn(h)));
  const escalationPending = unresolved.some(h => h.kind === 'advisor_escalation' && isPendingDelivery(h));

  const handleDispatchDev = async () => {
    if (!dispatchPane || dispatchStatus?.blocked || dispatching || assignmentPending) return;
    await runTaskHandoff(task, () => handoffTask(task.id, {
      toPaneId: dispatchPane.id,
      kind: 'assign',
      message: `Work on task "${task.title}": ${task.description || 'Follow repo AGENTS.md conventions and hand off to Review when ready.'}`,
      ...dispatchPolicy(dispatchPane),
    }));
  };

  const handleHandoffReview = async () => {
    if (reviewPanes.length === 0 || dispatching || assignmentPending) return;
    await dispatchTaskReview(task, activeWorkspace, devPane, reviewPanes, handoffTask);
  };

  const handleAskAdvisor = async () => {
    if (!advisorPane || !canReceiveTaskPrompt(advisorPane) || dispatching || escalationPending) return;
    setDispatching(true);
    try {
      const text =
        advisorPrompt.trim() ||
        `Please advise on task "${task.title}": inspect Dev & Review progress via \`24h read\`, resolve ambiguity or review deadlock, and summarize next step.`;
      const ok = await handoffTask(task.id, {
        toPaneId: advisorPane.id,
        kind: 'advisor_escalation',
        message: text,
        ...dispatchPolicy(advisorPane),
      });
      if (ok) {
        setAdvisorPrompt('');
        setAdvisorPromptOpen(false);
      }
    } finally {
      setDispatching(false);
    }
  };

  const handleRunVerify = async () => {
    setVerifying(true);
    try {
      const res = await apiClient.verifyTask(activeWorkspace.id, task.id);
      useAppStore.setState((s) => ({
        tasks: mergeTaskUpdate(s.tasks, res.task),
      }));
      const verifyNotConfigured = res.result.steps.length === 0 && !res.result.passed;
      pushToast({
        title: verifyNotConfigured
          ? t('board.drawer.toast.verifyNotConfiguredTitle')
          : res.result.passed
            ? t('board.drawer.toast.verifyPassed')
            : t('board.drawer.toast.verifyFailed'),
        description: verifyNotConfigured
          ? t('board.drawer.toast.verifyNotConfiguredDesc', {
              sha: shortSha(res.result.headSha),
            })
          : t('board.drawer.toast.verifyBoundDesc', {
              sha: shortSha(res.result.headSha),
              count: res.result.steps.length,
            }),
        tone: verifyNotConfigured ? 'warning' : res.result.passed ? 'success' : 'error',
      });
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

  const reviewRouting = activeWorkspace && reviewDecision
    ? resolveReviewSubmitRouting({
        workspace: activeWorkspace,
        task,
        reviewerPaneId,
        decision: reviewDecision,
        locale,
      })
    : null;

  const notification = useReviewNotification({
    requestingChanges: reviewDecision === 'changes_requested',
    target: panes.find(p => p.id === reviewRouting?.notifyPaneId),
    candidates: reviewRouting?.chooseRecipient ? devPanes : undefined,
    owner: task.assignedPaneId, runtimes, restored: Boolean(saved?.review),
  });
  const reviewSubmitKey = !notification.visible ? 'board.drawer.action.recordVerdict'
    : !notification.notify ? 'board.reviewNotify.only'
    : notification.status === 'exited' ? 'board.reviewNotify.queue' : 'board.reviewNotify.send';

  const handlePullReviewFromPane = async () => {
    if (!activeWorkspace || !reviewerPaneId) return;
    const revision = ++reviewRevision.current;
    setPullingFromPane(true);
    try {
      const buf = await apiClient.getPaneBuffer(activeWorkspace.id, reviewerPaneId, 40);
      if (revision !== reviewRevision.current) return;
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
      setReviewDecision(pulled.detectedDecision);
    } catch (err) {
      if (revision !== reviewRevision.current) return;
      pushToast({
        title: t('board.drawer.toast.readPaneFailed'),
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      if (revision === reviewRevision.current) setPullingFromPane(false);
    }
  };

  const handleSubmitReview = async () => {
    if (!reviewRouting || !selectedReviewer || !reviewReady || !reviewDecision || dispatching || pullingFromPane) return;
    const { notify } = notification;
    setDispatching(true);
    try {
      await receipt.submit({
        reviewerPaneId,
        expectedVerdictRevision: revision.expected,
        expectedReviewer: { role: selectedReviewer.role, adapterId: selectedReviewer.adapterId },
        decision: reviewDecision,
        summary: reviewSummary.trim(),
        ...(boundReview ? { headSha: reviewHead, requireCurrentHead: true } : {}),
        ...(notify ? {
          notifyPaneId: notify.id, expectedRecipient: { role: notify.role, adapterId: notify.adapterId },
          expectedAssigneeId: task.assignedPaneId ?? null,
          waitForIdle: true, queueIfStopped: true,
        } : {}),
      });
    } finally {
      setDispatching(false);
    }
  };

  // Check archived / done first, then surface the single stage-appropriate primary action
  type SecondaryWorkflowActionKey = 'dispatch' | 'review' | 'verdict' | 'advisor' | 'verify';
  const isTerminalWorkflowState = feedback.closed;
  const feedbackSectionContent = <TaskFeedbackSection key="feedback" editor={feedback} sectionRef={feedbackSection} pendingNotes={pendingNotes} />;
  const primaryActionKey: 'dispatch' | 'review' | 'verdict' | 'advisor' | 'merge' | null =
    isTerminalWorkflowState || (feedback.pending.length > 0 && (task.status === 'review' || task.status === 'ready'))
      ? null
      : task.status === 'inbox' || retryAssignment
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
    !order && !isTerminalWorkflowState && task.lastVerifyResult?.passed === false;

  const otherWorkflowKeys: SecondaryWorkflowActionKey[] = (
    ['dispatch', 'review', 'verdict', 'advisor', 'verify'] as const
  ).filter((key) => {
    if (key === primaryActionKey) return false;
    if (key === 'verify' && verifyInlineInFailedResult) return false;
    return true;
  });

  const primaryBtnClass =
    'focus-ring inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-white shadow-[var(--shadow-accent-btn)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45';
  const secondaryBtnClass =
    'focus-ring inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/55 px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-default)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45';

  const renderWorkflowActionButton = (
    actionKey: SecondaryWorkflowActionKey | 'merge',
    isPrimary: boolean,
  ) => {
    const btnClass = isPrimary ? primaryBtnClass : secondaryBtnClass;
    if ((actionKey === 'dispatch' && manualDev) || (actionKey === 'review' && manualReview && !reviewPane)) {
      return (
        <CopyButton key={actionKey} variant={isPrimary ? 'primary' : 'secondary'} size="sm"
          data-testid={actionKey === 'dispatch' ? 'manual-copy-task' : 'manual-copy-review'}
          text={instructions}
          label={t('board.delivery.manualCopy')} />
      );
    }
    switch (actionKey) {
      case 'merge':
        return (
          <button
            key="merge"
            type="button"
            data-testid="task-review-and-merge"
            onClick={() => setActiveTab('changes')}
            className={btnClass}
          >
            <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('board.drawer.action.reviewAndMerge')}</span>
          </button>
        );
      case 'dispatch':
        return (
          <div key="dispatch" className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <DispatchRecipient testId="drawer-dispatch-recipient" candidates={devPanes}
              selected={dispatchPane} runtimes={runtimes} onSelect={setDispatchChoice}
              disabled={dispatching || assignmentPending} />
            <button
              type="button"
              data-testid="task-dispatch-dev"
              disabled={dispatching || assignmentPending || !dispatchPane || dispatchStatus?.blocked}
              title={dispatchPane
                ? t('board.drawer.action.dispatchDevTitle', { name: dispatchPane.name })
                : t('board.drawer.action.noDevPane')}
              onClick={() => void handleDispatchDev()}
              className={`${btnClass} max-w-full`}
            >
              <Send className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{!dispatchPane && dispatchChoice ? t('board.delivery.choose')
                : retryAssignment && dispatchPane ? t('board.delivery.reassign', { name: dispatchPane.name })
                : t('board.drawer.action.dispatchDev')}</span>
            </button>
            {dispatchStatus && !assignmentPending && (
              <p role="status" className={`basis-full text-xs leading-relaxed [overflow-wrap:anywhere] ${dispatchStatus.blocked
                ? 'text-amber-800 dark:text-amber-300' : 'text-[var(--text-secondary)]'}`}>{dispatchStatus.hint}</p>
            )}
          </div>
        );
      case 'review':
        return (
          <button
            key="review"
            type="button"
            data-testid="task-handoff-review"
            disabled={dispatching || assignmentPending || !reviewPane}
            title={
              reviewPanes.length > 0
                ? t('board.drawer.action.handoffReviewTitle', {
                    name: reviewPanes.map((p) => p.name).join(', '),
                  })
                : t('board.drawer.action.noReviewPane')
            }
            onClick={() => void handleHandoffReview()}
            className={btnClass}
          >
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="tabular-nums">
              {t('board.drawer.action.handoffReview', {
                round: task.reviewRound,
                max: task.maxReviewRounds,
              })}
            </span>
          </button>
        );
      case 'verdict':
        return (
          <button
            key="verdict"
            type="button"
            data-testid="task-record-review-toggle"
            aria-expanded={reviewFormOpen}
            onClick={() => {
              setAdvisorPromptOpen(false);
              setReviewFormOpen((v) => !v);
            }}
            className={btnClass}
          >
            <ClipboardCheck className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('board.drawer.action.recordVerdict')}</span>
          </button>
        );
      case 'advisor':
        return (
          <button
            key="advisor"
            type="button"
            data-testid="task-ask-advisor"
            aria-expanded={advisorPromptOpen}
            disabled={dispatching || escalationPending || !advisorPane}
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
            className={btnClass}
          >
            <Compass className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('board.drawer.action.askAdvisor')}</span>
          </button>
        );
      case 'verify':
        return (
          <button
            key="verify"
            type="button"
            data-testid="task-run-verify"
            disabled={verifying}
            onClick={() => void handleRunVerify()}
            className={btnClass}
          >
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
            <span>
              {verifying
                ? t('board.drawer.action.verifying')
                : t('board.drawer.action.runVerify')}
            </span>
          </button>
        );
    }
  };

  const conclusionPlaceholder = t(externalPr ? 'board.externalPr.conclusionPlaceholder' : 'board.drawer.conclusionPlaceholder');
  const conclusionBarClass = escalated
    ? 'border-l-rose-500 bg-rose-500/[0.06]'
    : task.status === 'ready'
      ? 'border-l-emerald-500 bg-emerald-500/[0.06]'
      : 'border-l-[var(--border-strong)] bg-[var(--bg-elevated)]/45';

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
      panelClassName={`task-detail-panel @container flex h-full min-w-0 flex-col border-l border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl transition-[width] duration-200 ease-out ${
        isWide ? 'w-full sm:w-[920px] sm:max-w-[94vw]' : 'w-full sm:w-[680px] sm:max-w-[92vw]'
      }`}
      onBackdropPointerDown={holdConclusionSave}
      onBackdropMouseDown={holdConclusionSave}
      overlayChildren={
        inspecting ? <HandoffReceiptDialog key={inspecting} id={inspecting} workspaceId={task.workspaceId} taskId={task.id}
          onClose={() => {
            setInspecting(undefined);
            requestAnimationFrame(() => {
              if (document.activeElement === document.body) tabRefs.current[activeTab]?.focus({ preventScroll: true });
            });
          }} /> : <ConfirmDialog
          open={discardAction !== null}
          manageFocus
          title={t(canKeepDraft ? 'board.detailDraft.leaveTitle' : 'board.drawer.discardDialog.title')}
          description={t(canKeepDraft ? (localDraft.volatileOnly ? 'board.draft.volatile' : 'board.detailDraft.leaveHint') : 'board.drawer.discardDialog.desc')}
          confirmLabel={t(canKeepDraft ? 'board.draft.discard' : 'board.drawer.discardDialog.confirm')}
          alternativeAction={canKeepDraft ? {
            label: t('board.detailDraft.keep'),
            onClick: () => {
              suppressConclusionBlurSaveRef.current = true;
              setDiscardAction(null);
              discardAction?.();
            },
          } : undefined}
          cancelLabel={t('board.drawer.discardDialog.cancel')}
          onConfirm={() => {
            suppressConclusionBlurSaveRef.current = true;
            setTitle(task.title);
            setDescription(task.description);
            setConclusionInput(task.conclusion ?? '');
            localDraft.clear();
            receipt.clear();
            setReviewSummary('');
            setReviewDecision(undefined);
            setAdvisorPrompt('');
            setNewLabelInput('');
            feedback.reset();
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
        {/* Sticky header */}
        <header data-overview={activeTab === 'overview' || undefined} className="task-detail-header flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 @[24rem]:px-5">
          <div className="task-detail-heading contents min-w-0 flex-wrap items-center gap-2 @[36rem]:flex">
            <BackToInbox workspaceId={task.workspaceId} itemId={task.id} beforeLeave={holdConclusionSave}
              onLeave={open => requestLeave(() => { closeDrawer(); open(); })} />
            {activeTab !== 'overview' && (
              <h2 title={task.title} className="min-w-0 flex-1 truncate text-[0.8125rem] font-semibold text-[var(--text-primary)] @[36rem]:max-w-52 @[36rem]:flex-auto @[36rem]:text-sm">
                {task.title}
              </h2>
            )}
            <div className="task-detail-reference inline-flex shrink-0 items-center gap-0.5">
              {typeof task.seq === 'number' && (
                <span
                  data-testid="drawer-task-seq"
                  title={'#' + task.seq}
                  className="font-mono-code tabular-nums shrink-0 text-xs font-semibold text-[var(--text-muted)]"
                >
                  #{task.seq}
                </span>
              )}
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

            <div className={`task-detail-controls order-last flex w-full min-w-0 flex-wrap items-center gap-1.5 @[36rem]:order-none @[36rem]:w-auto ${activeTab !== 'overview' ? '[@media(max-height:28rem)]:hidden' : ''}`}>
              {order ? <span className="inline-flex min-h-7 items-center gap-1.5 rounded-md bg-[var(--accent-soft)] px-2 text-xs font-medium text-[var(--accent-fg)]">
                {t('order.badge')}
              </span> : <div className="relative inline-flex min-w-0 max-w-[46%] items-center @[36rem]:max-w-none">
                <span
                  aria-hidden="true"
                  className={`pointer-events-none absolute left-2 h-2 w-2 rounded-full ${STATUS_DOT_CLASS[status]}`}
                />
                <select
                  data-testid="drawer-status-select"
                  aria-label={t('board.drawer.statusAria')}
                  value={status}
                  onChange={(e) => void handleStatusChange(e.target.value as TaskStatus)}
                  className="focus-ring h-7 min-w-0 cursor-pointer rounded-md border border-transparent bg-[var(--bg-elevated)]/45 pl-5 [field-sizing:content] @[36rem]:[field-sizing:fixed] pr-2 text-xs font-medium text-[var(--text-primary)] transition-colors hover:border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)]"
                >
                  {KANBAN_COLUMNS.map((col) => (
                    <option key={col} value={col}>
                      {externalPr && col === 'ready' ? t('board.externalPr.ready') : getTaskStatusLabel(col, locale)}
                    </option>
                  ))}
                </select>
              </div>}

              {/* Clickable Priority Selector */}
              <select
                data-testid="drawer-priority-select"
                style={order ? { maxWidth: '100%' } : undefined}
                aria-label={t('board.drawer.priorityAria')}
                value={priority}
                onChange={(e) => void handlePriorityChange(e.target.value as TaskPriority)}
                className="focus-ring h-7 min-w-0 max-w-[35%] cursor-pointer rounded-md border border-transparent bg-[var(--bg-elevated)]/45 px-2 [field-sizing:content] @[36rem]:max-w-none @[36rem]:[field-sizing:fixed] text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              >
                <option value="urgent">{getPriorityLabel('urgent', locale)}</option>
                <option value="high">{getPriorityLabel('high', locale)}</option>
                <option value="medium">{getPriorityLabel('medium', locale)}</option>
                <option value="low">{getPriorityLabel('low', locale)}</option>
              </select>

              {/* Review Round / Escalation Indicator */}
              {!order && <span
                data-testid="drawer-review-rounds"
                title={escalated ? 'R' + task.reviewRound + '/' + task.maxReviewRounds + t('board.drawer.escalatedSuffix') : undefined}
                className={`task-detail-rounds font-mono-code tabular-nums inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[0.6875rem] font-medium ${
                  escalated
                    ? 'bg-rose-500/[0.10] text-rose-600 dark:text-rose-400'
                    : task.reviewRound > 0
                      ? 'bg-amber-500/[0.10] text-amber-700 dark:text-amber-300'
                      : 'text-[var(--text-muted)]'
                }`}
              >
                {escalated && <AlertTriangle className="h-3 w-3 shrink-0" />}
                <span>
                  R{task.reviewRound}{!externalPr && `/${task.maxReviewRounds}`}
                  {escalated && <span className="task-detail-escalation">{t('board.drawer.escalatedSuffix')}</span>}
                </span>
              </span>}

              {inlineSaved && (
                <span
                  data-testid="drawer-inline-saved"
                  role="status"
                  aria-live="polite"
                  className="task-detail-saved inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/[0.12] px-2 py-0.5 text-[0.6875rem] font-medium text-emerald-700 dark:text-emerald-300"
                >
                  <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{t('board.drawer.inlineSaved')}</span>
                </span>
              )}
            </div>
          </div>

          <div className="task-detail-tools ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
            {/* Persistent One-Click Jump to Task Terminal (available across all drawer tabs) */}
            {headerTargetPane && (
              <button
                type="button"
                data-testid="drawer-header-jump-pane"
                aria-label={t('board.drawer.openTerminal', { name: headerTargetPane.name })}
                onPointerDown={holdConclusionSave}
                onMouseDown={holdConclusionSave}
                onClick={() => openTerminal(headerTargetPane.id)}
                title={t('board.drawer.jumpToPaneTitle', { name: headerTargetPane.name })}
                className="task-detail-jump inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-2 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Terminal className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                <span className="sr-only max-w-24 truncate @[28rem]:not-sr-only">
                  {t('board.drawer.openTerminal', { name: headerTargetPane.name })}
                </span>
                <ArrowUpRight className="hidden size-3 shrink-0 text-[var(--text-faint)] @[28rem]:block" />
              </button>
            )}

            {/* Wide / Compact Drawer Toggle */}
            <button
              type="button"
              data-testid="drawer-width-toggle"
              onClick={() => setWideOverride(!isWide)}
              title={isWide ? t('board.drawer.switchCompact') : t('board.drawer.expandWide')}
              aria-label={isWide ? t('board.drawer.switchCompact') : t('board.drawer.expandWide')}
              className="hidden h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] sm:inline-flex"
            >
              {isWide ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
            </button>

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

            <button
              type="button"
              data-testid="close-task-drawer"
              onPointerDown={holdConclusionSave}
              onMouseDown={holdConclusionSave}
              onClick={() => requestLeave(closeDrawer)}
              aria-label={t('board.drawer.closeAria')}
              className="focus-ring inline-flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        {/* Segmented Tab Bar */}
        <nav
          role="tablist"
          aria-label={t('board.drawer.tabsAria')}
          className="flex min-h-9 shrink-0 items-stretch gap-x-2.5 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 @[24rem]:gap-x-5 @[24rem]:px-5"
        >
          <button
            ref={(el) => {
              tabRefs.current.overview = el;
            }}
            id={`${tabIdPrefix}-tab-overview`}
            type="button"
            role="tab"
            aria-selected={activeTab === 'overview'}
            aria-controls={`${tabIdPrefix}-panel-overview`}
            tabIndex={activeTab === 'overview' ? 0 : -1}
            data-testid="drawer-tab-overview"
            onClick={() => setActiveTab('overview')}
            onKeyDown={(e) => handleTabKeyDown(e, 'overview')}
            className={`focus-ring relative inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-t-sm text-xs font-medium transition ${
              activeTab === 'overview'
                ? 'text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <span>{t('board.drawer.tab.overview')}</span>
            {activeTab === 'overview' && (
              <span className="absolute inset-x-0 bottom-0 h-0.5 rounded-t-full bg-[var(--accent-fg)]" />
            )}
          </button>

          {!externalPr && <button
            ref={(el) => {
              tabRefs.current.changes = el;
            }}
            id={`${tabIdPrefix}-tab-changes`}
            type="button"
            role="tab"
            aria-selected={activeTab === 'changes'}
            aria-controls={`${tabIdPrefix}-panel-changes`}
            tabIndex={activeTab === 'changes' ? 0 : -1}
            data-testid="drawer-tab-changes"
            aria-label={t('board.drawer.tab.changes')}
            onClick={() => setActiveTab('changes')}
            onKeyDown={(e) => handleTabKeyDown(e, 'changes')}
            className={`focus-ring relative inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-t-sm text-xs font-medium transition ${
              activeTab === 'changes'
                ? 'text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <span className="hidden @[24rem]:inline">{t('board.drawer.tab.changes')}</span>
            <span className="@[24rem]:hidden">{t('board.drawer.tab.changesShort')}</span>
            {mergeSummary && mergeSummary.filesCount > 0 && (
              <span className="font-mono-code hidden tabular-nums @[22rem]:inline rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] text-[var(--text-secondary)]">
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
              <span className="absolute inset-x-0 bottom-0 h-0.5 rounded-t-full bg-[var(--accent-fg)]" />
            )}
          </button>}

          <button
            ref={(el) => {
              tabRefs.current.activity = el;
            }}
            id={`${tabIdPrefix}-tab-activity`}
            type="button"
            role="tab"
            aria-selected={activeTab === 'activity'}
            aria-controls={`${tabIdPrefix}-panel-activity`}
            tabIndex={activeTab === 'activity' ? 0 : -1}
            data-testid="drawer-tab-activity"
            onClick={() => setActiveTab('activity')}
            onKeyDown={(e) => handleTabKeyDown(e, 'activity')}
            className={`focus-ring relative inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-t-sm text-xs font-medium transition ${
              activeTab === 'activity'
                ? 'text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
            }`}
          >
            <span>{t('board.drawer.tab.activity')}</span>
            {(activityStatus === 'ready' || timeline.length > 0) && (
              <span className="font-mono-code hidden tabular-nums @[22rem]:inline rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] text-[var(--text-muted)]">
                {timeline.length}
              </span>
            )}
            {activeTab === 'activity' && (
              <span className="absolute inset-x-0 bottom-0 h-0.5 rounded-t-full bg-[var(--accent-fg)]" />
            )}
          </button>
        </nav>

        <ToastContainer inDrawer displayedReceipts={unresolved} />
        {(!task.archived && task.status !== 'done' || pendingMerge && !task.mergedSha) && (
          <RecoveryActions workspaceId={task.workspaceId} merges={pendingMerge && !task.mergedSha ? [pendingMerge] : []}
            deliveries={unresolved} onCheck={setInspecting} onPane={openTerminal} onTask={() => setActiveTab('changes')}
            onRetryReview={!order && task.status === 'review' && !externalPr && !escalated && !dispatching &&
              !feedback.pending.length && !shouldEscalateReview(task.reviewRound, task.maxReviewRounds)
              ? id => {
                  const reviewer = reviewPanes.find(p => p.id === id);
                  if (reviewer) void dispatchTaskReview(task, activeWorkspace, devPane, [reviewer], handoffTask);
                }
              : undefined} />
        )}

        {drawerTabs.map(
          (tabId) =>
            tabId !== activeTab && !(tabId === 'changes' && mergeDraftDirty) && (
              <div
                key={tabId}
                id={`${tabIdPrefix}-panel-${tabId}`}
                role="tabpanel"
                aria-labelledby={`${tabIdPrefix}-tab-${tabId}`}
                hidden
              />
            ),
        )}

        {/* Tab 1: Overview */}
        {activeTab === 'overview' && (
          <div
            id={`${tabIdPrefix}-panel-overview`}
            role="tabpanel"
            aria-labelledby={`${tabIdPrefix}-tab-overview`}
            tabIndex={0}
            data-testid="drawer-panel-overview"
            className="focus-ring-inset min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 [overflow-wrap:anywhere] @[24rem]:px-5"
          >
            {detailSnapshot && (saved || localDraft.volatileOnly || (!reviewFormOpen && reviewSummary.trim())) && (
              <div data-testid="detail-draft-resume" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 px-3 py-2 text-xs text-[var(--text-secondary)]">
                <span role="status">{t(localDraft.volatileOnly ? 'board.draft.volatile' : 'board.detailDraft.restored')}</span>
                {feedback.dirty && <button type="button" data-testid="detail-resume-feedback" disabled={feedback.busy}
                  onClick={resumeFeedback} className="focus-ring min-h-7 font-medium text-[var(--accent-fg)] hover:underline pointer-coarse:min-h-10">
                  {t('board.detailDraft.feedback', { count: feedback.count })}
                </button>}
                {reviewSummary.trim() && <button type="button" data-testid="detail-resume-review"
                  onClick={() => {
                    setAdvisorPromptOpen(false);
                    setReviewFormOpen(true);
                    if (reviewFormOpen) reviewInput.current?.focus();
                  }} className="focus-ring min-h-7 font-medium text-[var(--accent-fg)] hover:underline pointer-coarse:min-h-10">
                  {t('board.detailDraft.review')}
                </button>}
              </div>
            )}
            {order ? <OrderPanel key={order} task={task} externalId={order} panes={panes} onPane={openTerminal}
              visiblePaneLinks={[headerTargetPane?.id ?? '', ...unresolved.map(h => h.toPaneId)]}
              onChanges={() => { setActiveTab('changes'); tabRefs.current.changes?.focus(); }} onFeedback={openFeedback} /> : <div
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
                className="-mx-1.5 block max-h-32 w-[calc(100%+0.75rem)] field-sizing-content resize-none overflow-y-auto rounded-md bg-transparent px-1.5 py-1 text-[1.0625rem] font-semibold leading-[1.45] wrap-anywhere text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]/40 focus:bg-[var(--bg-app)] focus:outline-none focus:ring-1 focus:ring-[var(--accent-fg)]/50"
              />
              {conflict(titleDraft, task.title)}
              <textarea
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
                className="-mx-1.5 block min-h-[2.75rem] w-[calc(100%+0.75rem)] field-sizing-content resize-y rounded-md bg-transparent px-1.5 py-1 text-[0.8125rem] leading-[1.65] text-[var(--text-secondary)] placeholder:text-[var(--text-faint)] transition hover:bg-[var(--bg-hover)]/40 focus:bg-[var(--bg-app)] focus:outline-none focus:ring-1 focus:ring-[var(--accent-fg)]/50"
              />
              {conflict(descriptionDraft, task.description)}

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
            </div>}

            {externalPr && (
              <MergeGateCard
                workspaceId={task.workspaceId}
                task={task}
                onExternalPrUpdated={(updatedTask) => {
                  useAppStore.setState((state) => ({
                    tasks: state.tasks.map((current) => current.id === updatedTask.id && current.updatedAt <= updatedTask.updatedAt ? updatedTask : current),
                  }));
                }}
              />
            )}

            {/* Wrapping Editable Conclusion Callout */}
            {(!order || savedConclusion) && <section
              data-testid="task-conclusion-card"
              className={`rounded-r-md border-l-2 px-3.5 py-2.5 transition-colors ${conclusionBarClass}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="task-conclusion-field"
                  className="text-[0.6875rem] font-medium text-[var(--text-muted)]"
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
                        className="rounded px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-surface)] hover:text-rose-500 disabled:opacity-50"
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
                      className="inline-flex items-center gap-1 rounded bg-[var(--accent)] px-2 py-0.5 text-[0.6875rem] font-medium text-white transition hover:brightness-110 disabled:opacity-45"
                    >
                      <Save className="h-2.5 w-2.5" />
                      <span>
                        {savingConclusion ? t('board.drawer.saving') : t('common.save')}
                      </span>
                    </button>
                  </div>
                )}
              </div>
              <div className="mt-1 grid grid-cols-[minmax(0,1fr)]">
                <div
                  aria-hidden="true"
                  className="pointer-events-none invisible col-start-1 row-start-1 min-h-[1.625rem] whitespace-pre-wrap break-words py-0.5 text-[0.8125rem] font-medium leading-relaxed"
                >
                  {(conclusionInput || conclusionPlaceholder) + '\u200b'}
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
                  placeholder={conclusionPlaceholder}
                  className="col-start-1 row-start-1 h-full w-full resize-none overflow-hidden break-words rounded-sm bg-transparent py-0.5 text-[0.8125rem] font-medium leading-[1.65] text-[var(--text-primary)] placeholder:font-normal placeholder:text-[var(--text-faint)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-fg)]/60"
                />
              </div>
              {conflict(conclusionDraft, savedConclusion)}
            </section>}

            {feedback.primary.length > 0 && feedbackSectionContent}

            {/* Stage-Primary Workflow Action + Default-Collapsed Secondary Actions (before attachments) */}
            {!order && !externalPr && <section data-testid="drawer-workflow-actions" className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                {primaryActionKey && renderWorkflowActionButton(primaryActionKey, true)}

                {primaryActionKey === 'dispatch' && !devPane && (
                  <span
                    data-testid="task-dispatch-dev-reason"
                    className="text-xs text-[var(--text-muted)]"
                  >
                    {t(manualDev ? 'board.delivery.manualDetail' : 'board.drawer.action.noDevPane')}
                  </span>
                )}

                {primaryActionKey === 'review' && (!reviewPane || manualReview) && (
                  <span
                    data-testid="task-handoff-review-reason"
                    className="text-xs text-[var(--text-muted)]"
                  >
                    {t(manualReview ? 'board.delivery.shellReview' : 'board.drawer.action.noReviewPane')}
                  </span>
                )}

                {handoffPending && (
                  <span role="status" className="text-xs text-[var(--text-secondary)]">
                    {t('board.card.handoffPending')}
                  </span>
                )}

                {otherWorkflowKeys.length > 0 && (
                  <button
                    type="button"
                    data-testid="drawer-other-workflow-toggle"
                    aria-expanded={otherWorkflowOpen}
                    aria-controls={otherWorkflowOpen ? 'drawer-other-workflow-panel' : undefined}
                    onClick={() => setOtherWorkflowOpen((open) => !open)}
                    className="focus-ring inline-flex h-8 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <ChevronRight
                      aria-hidden="true"
                      className={`h-3.5 w-3.5 shrink-0 transition-transform ${
                        otherWorkflowOpen ? 'rotate-90' : ''
                      }`}
                    />
                    <span>{t('board.drawer.action.otherWorkflow')}</span>
                  </button>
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
                <div className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)]/40 p-3">
                  <textarea
                    ref={advisorInput}
                    aria-label={t('board.drawer.action.askAdvisor')}
                    rows={2}
                    value={advisorPrompt}
                    onChange={(e) => setAdvisorPrompt(e.target.value)}
                    placeholder={canReceiveTaskPrompt(advisorPane)
                      ? t('board.drawer.advisor.placeholder', { name: advisorPane.name })
                      : t('board.delivery.advisorQuestion')}
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent-fg)] focus:outline-none"
                  />
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {!canReceiveTaskPrompt(advisorPane) && (
                      <p className="mr-auto text-xs text-[var(--text-secondary)]">{t('board.delivery.manualAdvisor')}</p>
                    )}
                    <button
                      type="button"
                      onClick={() => { setAdvisorPrompt(''); setAdvisorPromptOpen(false); }}
                      className="h-7 rounded-md px-2.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {t('common.cancel')}
                    </button>
                    {!canReceiveTaskPrompt(advisorPane) ? (
                      <CopyButton text={advisorPrompt.trim()} disabled={!advisorPrompt.trim()} variant="primary"
                        label={t('board.delivery.copyQuestion')} data-testid="manual-copy-advisor" />
                    ) : <button
                      type="button"
                      data-testid="confirm-ask-advisor"
                      disabled={dispatching || escalationPending}
                      onClick={() => void handleAskAdvisor()}
                      className="h-7 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-white hover:brightness-110 disabled:opacity-50"
                    >
                      {t('board.drawer.advisor.send')}
                    </button>}
                  </div>
                </div>
              )}

              {/* Inline Record Review Verdict Form (kept outside collapsible button list so drafts persist) */}
              {reviewFormOpen && (
                <div
                  data-testid="record-review-form"
                  className="space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)]/40 p-3"
                >
                  {receipt.status && receipt.status !== 'saving' && (
                    <div data-testid="review-receipt-status" role="status"
                      className="rounded-md bg-amber-500/10 px-2.5 py-2 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
                      {t(`board.reviewReceipt.${receipt.status}`)}{' '}
                      {receipt.status === 'unknown' && (
                        <button type="button" ref={checkReceiptButton} data-testid="review-receipt-check" onClick={receipt.recheck}
                          className="focus-ring min-h-7 font-medium text-[var(--accent-fg)] hover:underline pointer-coarse:min-h-10">
                          {t('board.reviewReceipt.check')}
                        </button>
                      )}
                    </div>
                  )}
                  {reviewConflict && (
                    <ReviewConflict revision={revision} onChecked={() => {
                      setReviewDecision(undefined);
                      reviewInput.current?.focus();
                    }} />
                  )}
                  {boundReview && (
                    <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-relaxed ${headChanged
                      ? 'rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-amber-800 dark:text-amber-300'
                      : 'text-[var(--text-secondary)]'}`}>
                      {headError ? <span role="status">{t('board.drawer.verdict.headError')}</span> : (
                        <details className="min-w-0 max-w-full open:w-full" key={checkedHead}>
                          <summary className="focus-ring cursor-pointer rounded-sm">
                            {t('board.feedback.boundSha')}{' '}
                            <span className="font-mono-code">{reviewHead ? shortSha(reviewHead) : checkedHead ? '—' : '…'}</span>
                            {headChanged && <><ArrowRight aria-hidden="true" className="mx-1 inline size-3.5" />
                              <span className="font-mono-code">{shortSha(checkedHead)}</span></>}
                            <span className="sr-only">{t('board.detailDraft.fullCommits')}</span>
                          </summary>
                          <div className="mt-1.5 grid min-w-0 gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2 text-[var(--text-secondary)]">
                            {reviewHead && <code className="select-all break-all">{reviewHead}</code>}
                            {headChanged && <code className="select-all break-all">{checkedHead}</code>}
                          </div>
                        </details>
                      )}
                      {headChanged && <span role="alert" className="w-full">{t('board.drawer.verdict.changed')}</span>}
                      <button type="button" data-testid="review-check-current" disabled={reviewLocked} className="focus-ring min-h-6 text-[var(--accent-fg)] hover:underline pointer-coarse:min-h-9" onClick={() => {
                        invalidatePull();
                        setReviewDecision(undefined);
                        setReviewHead(undefined);
                        setViewedDiffHead(undefined);
                        setHeadRefresh((v) => v + 1);
                      }}>{t('board.drawer.verdict.reload')}</button>
                      {headChanged && <button type="button" data-testid="review-view-changes"
                        className="focus-ring min-h-6 text-[var(--accent-fg)] hover:underline pointer-coarse:min-h-9"
                        onClick={() => setActiveTab('changes')}>{t('board.detailDraft.changes')}</button>}
                    </div>
                  )}
                  <div className="grid grid-cols-1 gap-2 @[28rem]:grid-cols-2">
                    <select
                      data-testid="reviewer-select"
                      disabled={reviewLocked}
                      aria-label={t('board.drawer.verdict.reviewer')}
                      value={reviewerPaneId}
                      onChange={(e) => {
                        invalidatePull();
                        setReviewer(recipientRef(panes.find(p => p.id === e.target.value)));
                        setReviewDecision(undefined);
                      }}
                      className="h-7 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-fg)] focus:outline-none"
                    >
                      {reviewerMissing && <option value="" disabled>{t('board.delivery.choose')}</option>}
                      {panes.map((p) => (
                        <option key={p.id} value={p.id}>
                          {formatPaneWithRole(p, locale)}
                        </option>
                      ))}
                    </select>
                    <select
                      data-testid="review-decision-select"
                      aria-label={t('board.drawer.verdict.decision')}
                      disabled={reviewLocked || reviewConflict || !headReady || reviewerMissing}
                      value={reviewDecision ?? ''}
                      onChange={(e) => {
                        invalidatePull();
                        setReviewDecision(e.target.value as PulledReviewVerdict['detectedDecision']);
                      }}
                      className="h-7 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-fg)] focus:outline-none"
                    >
                      <option value="" disabled>{t('board.drawer.verdict.select')}</option>
                      <option value="approved">{t('board.verdict.decision.approved')}</option>
                      <option value="changes_requested">
                        {t('board.verdict.decision.changes_requested')}
                      </option>
                      <option value="escalated">{t('board.verdict.option.escalated')}</option>
                    </select>
                  </div>
                  {reviewerMissing && <p role="status" className="text-xs text-amber-800 dark:text-amber-300">
                    {t('board.detailDraft.reselect')}
                  </p>}
                  {saved?.review && !receipt.status && !reviewConflict && reviewSummary.trim() && !reviewDecision && !headChanged && !reviewerMissing && (
                    <p className="text-xs text-[var(--text-secondary)]">{t('board.detailDraft.verdict')}</p>
                  )}
                  {panes.length === 0 && (
                    <p className="text-xs text-[var(--text-secondary)]">{t('board.drawer.verdict.noPanes')}</p>
                  )}
                  <textarea
                    ref={reviewInput}
                    aria-label={t('board.drawer.verdict.summary')}
                    rows={3}
                    data-testid="review-summary-input"
                    readOnly={reviewLocked}
                    value={reviewSummary}
                    onChange={(e) => { invalidatePull(); setReviewSummary(e.target.value); }}
                    placeholder={t('board.drawer.verdict.placeholder')}
                    className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent-fg)] focus:outline-none"
                  />
                  {notification.visible ? (
                    <ReviewNotification option={notification} disabled={reviewLocked} />
                  ) : reviewDecision === 'changes_requested' && reviewRouting?.hintText && (
                    <p
                      data-testid="review-routing-hint"
                      className={`text-[0.6875rem] leading-snug ${
                        reviewRouting.willHitReviewCap
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-[var(--text-muted)]'
                      }`}
                    >
                      {reviewRouting.hintText}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      data-testid="pull-review-from-pane"
                      disabled={reviewLocked || reviewConflict || !reviewerPaneId || pullingFromPane || !headReady}
                      onClick={() => void handlePullReviewFromPane()}
                      title={t('board.drawer.verdict.pullTitle')}
                      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <Terminal className="h-3 w-3 text-[var(--text-muted)]" />
                      <span>
                        {pullingFromPane
                          ? t('board.drawer.verdict.pulling')
                          : t('board.drawer.verdict.pullFromPane')}
                      </span>
                    </button>
                    <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => { invalidatePull(); setReviewDecision(undefined); setReviewFormOpen(false); }}
                        className="h-7 rounded-md px-2.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        {t(reviewSummary.trim() ? 'board.draft.later' : 'common.cancel')}
                      </button>
                      <button
                        type="button"
                        data-testid="submit-review-verdict"
                        disabled={!reviewReady || dispatching || pullingFromPane}
                        onClick={() => void handleSubmitReview()}
                        className="h-7 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-white hover:brightness-110 disabled:opacity-45"
                      >
                        {t(reviewSubmitKey)}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </section>}

            {feedback.primary.length === 0 && feedbackSectionContent}

            {/* Native Local Attachments */}
            <section
              data-testid="drawer-attachments-section"
              className="space-y-2"
            >
              <div className="flex items-center gap-1.5 text-[0.6875rem] font-medium text-[var(--text-muted)]">
                <Paperclip className="h-3 w-3 shrink-0" />
                <span>{t('board.attachments.title')}</span>
                {(task.attachments?.length ?? 0) > 0 && (
                  <span className="font-mono-code tabular-nums text-[0.65625rem]">
                    ({task.attachments!.length})
                  </span>
                )}
              </div>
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
            <dl className="grid grid-cols-[min(5.75rem,28%)_minmax(0,1fr)] items-center gap-x-3 gap-y-2 border-y border-[var(--border-subtle)] py-3 text-xs @[24rem]:gap-x-4">
              {task.mergedSha && (
                <>
                  <dt className="text-[var(--text-muted)]">{t('board.field.mergedCommit')}</dt>
                  <dd className="flex min-w-0 items-center gap-1.5">
                    <code
                      data-testid="drawer-merged-sha"
                      className="font-mono-code rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.6875rem] font-normal text-[var(--text-secondary)]"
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
                      <code className="font-mono-code rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.65625rem] text-[var(--text-muted)]">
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
                    className="-ml-1.5 inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 rounded-md px-1.5 py-0.5 text-left font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--accent-fg)]"
                  >
                    <span>{assignedPane.name}</span>
                    {assignedPane.name.trim().toLowerCase() !==
                      getRoleLabel(assignedPane.role, locale).trim().toLowerCase() && (
                      <span className="text-[0.6875rem] font-normal text-[var(--text-muted)]">
                        ({getRoleLabel(assignedPane.role, locale)})
                      </span>
                    )}
                    <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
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
                        className="font-mono-code truncate text-xs text-[var(--text-primary)]"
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
                        className="font-mono-code truncate text-xs text-[var(--text-secondary)]"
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
              <dd className="flex min-w-0 flex-wrap items-center gap-1.5">
                {task.labels.map((label) => (
                  <span
                    key={label}
                    data-testid={`drawer-label-chip-${label}`}
                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-1.5 py-0.5 text-[0.6875rem] text-[var(--text-secondary)]"
                  >
                    <span>#{label}</span>
                    <button
                      type="button"
                      data-testid={`remove-label-${label}`}
                      onClick={() => void handleRemoveLabel(label)}
                      aria-label={t('board.drawer.removeLabelAria', { label })}
                      className="shrink-0 rounded p-0.5 text-[var(--text-faint)] transition hover:text-rose-500"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </span>
                ))}
                <div className="inline-flex max-w-full items-center gap-1">
                  <input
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
                    className="h-6 w-28 min-w-0 rounded-md border border-[var(--border-subtle)] bg-transparent px-2 text-[0.6875rem] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent-fg)] focus:outline-none"
                  />
                  <button
                    type="button"
                    data-testid="drawer-label-add"
                    disabled={!newLabelInput.trim()}
                    onClick={() => void handleAddLabel()}
                    className="inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-2 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Plus className="h-3 w-3" />
                    <span>{t('board.drawer.addLabel')}</span>
                  </button>
                </div>
              </dd>
            </dl>

            {/* Reviewer Verdicts — Flat Hairline Section */}
            {!order && task.reviewVerdicts && task.reviewVerdicts.length > 0 && (
              <section
                data-testid="drawer-review-verdicts"
                className="space-y-2 border-t border-[var(--border-subtle)] pt-4"
              >
                <div className="flex items-center justify-between">
                  <h4 className="text-[0.6875rem] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    {t('board.drawer.verdictsTitle')}
                  </h4>
                  <span className="font-mono-code tabular-nums text-[0.6875rem] text-[var(--text-muted)]">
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
                              <span className="font-mono-code tabular-nums text-[0.6875rem] text-[var(--text-muted)]">
                                R{verdict.round}
                              </span>
                              <span className="font-medium text-[var(--text-primary)]">
                                {reviewerPane ? reviewerPane.name : verdict.reviewerPaneId}
                              </span>
                              <span
                                className={`rounded px-1.5 py-0.5 text-[0.65625rem] font-medium ${decisionTone}`}
                              >
                                {getVerdictDecisionLabel(verdict.decision, t)}
                              </span>
                              {verdict.headSha && (
                                <code className="font-mono-code text-[0.65625rem] text-[var(--text-muted)]">
                                  @{shortSha(verdict.headSha)}
                                </code>
                              )}
                            </div>
                            <span className="tabular-nums text-[0.6875rem] text-[var(--text-muted)]">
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
              <section
                data-testid="drawer-verify-result"
                className="space-y-2 border-t border-[var(--border-subtle)] pt-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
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
                    <code className="font-mono-code text-[0.6875rem] font-normal text-[var(--text-muted)]">
                      @{shortSha(task.lastVerifyResult.headSha)}
                    </code>
                  </div>
                  <div className="flex items-center gap-2">
                    {verifyInlineInFailedResult && renderWorkflowActionButton('verify', false)}
                    <span className="tabular-nums text-[0.6875rem] text-[var(--text-muted)]">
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
                            <span className="font-mono-code tabular-nums shrink-0 text-[0.6875rem] text-[var(--text-muted)]">
                              {formatDurationMs(step.durationMs)}
                            </span>
                          </button>

                          {hasOutput && isOpen && (
                            <pre className="font-mono-code mt-1.5 max-h-48 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 text-[0.6875rem] leading-relaxed text-[var(--text-secondary)]">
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
        {!externalPr && (activeTab === 'changes' || mergeDraftDirty) && (
          <div
            id={`${tabIdPrefix}-panel-changes`}
            role="tabpanel"
            aria-labelledby={`${tabIdPrefix}-tab-changes`}
            tabIndex={0}
            data-testid="drawer-panel-changes"
            hidden={activeTab !== 'changes'}
            className={`focus-ring-inset min-h-0 flex-1 flex-col overflow-hidden ${activeTab === 'changes' ? 'flex' : 'hidden'}`}
          >
            <MergeGateCard
              workspaceId={activeWorkspace.id}
              task={task}
              mergeReceipt={mergeReceipt}
              onPreviewSummary={setMergeSummary}
              onOpenFeedback={openFeedback}
              onOpenPolicy={() => requestLeave(() => {
                closeDrawer();
                useAppStore.getState().openSettingsTab('policy');
              })}
              onOpenAdvisor={paneId => {
                if (paneId) openTerminal(paneId);
                else requestLeave(() => {
                  closeDrawer();
                  useAppStore.getState().openSettingsTab('squad');
                });
              }}
              visible={activeTab === 'changes'}
              onDraftChange={setMergeDraftDirty}
              onDiffViewed={setViewedDiffHead}
              onMerged={(mergedTask) => {
                useAppStore.setState((s) => ({
                  tasks: mergeTaskUpdate(s.tasks, mergedTask),
                }));
              }}
              onPrExported={(updatedTask) => {
                useAppStore.setState((s) => ({
                  tasks: mergeTaskUpdate(s.tasks, updatedTask),
                }));
              }}
            />
          </div>
        )}

        {/* Tab 3: Activity — Vertical Timeline Rail */}
        {activeTab === 'activity' && (
          <div
            id={`${tabIdPrefix}-panel-activity`}
            role="tabpanel"
            aria-labelledby={`${tabIdPrefix}-tab-activity`}
            tabIndex={0}
            data-testid="drawer-panel-activity"
            className="focus-ring-inset min-h-0 flex-1 overflow-y-auto px-4 py-4 [overflow-wrap:anywhere] @[24rem]:px-5"
          >
            {activityStatus === 'error' && (
              <div role="alert" className="mb-3 flex flex-wrap items-center gap-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3 py-2 text-xs">
                <span>{t('board.drawer.activityFailed')}</span>
                <button type="button" onClick={() => void loadDetail()} className="focus-ring rounded-sm font-medium text-[var(--accent-fg)] hover:underline">
                  {t('board.drawer.activityRetry')}
                </button>
              </div>
            )}
            {timeline.length === 0 && activityStatus !== 'error' && (
              <div role="status" className="py-12 text-center text-xs text-[var(--text-muted)]">
                {t(activityStatus === 'loading' ? 'common.loading' : 'board.drawer.activityEmpty')}
              </div>
            )}
            {timeline.length > 0 && (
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
                    <li key={item.id} id={`${tabIdPrefix}-${item.id}`} tabIndex={-1} className="focus-ring relative rounded-sm">
                      <span
                        aria-hidden="true"
                        className={`absolute -left-[calc(1.5rem+0.5px)] top-1.5 h-2 w-2 rounded-full ring-4 ring-[var(--bg-surface)] ${nodeClass}`}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[0.65625rem] font-medium ${
                              item.escalated
                                ? 'bg-rose-500/[0.09] text-rose-600 dark:text-rose-400'
                                : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                            }`}
                          >
                            {item.badge}
                          </span>
                          <span className="font-mono-code text-[0.6875rem] text-[var(--text-muted)]">
                            {item.actor}
                          </span>
                          {item.deliveryStatus && (
                            <span
                              className={`rounded px-1.5 py-0.5 text-[0.625rem] font-medium ${HANDOFF_DELIVERY_META[item.deliveryStatus].className}`}
                            >
                              {item.receiptLabel}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {stageDelta && (
                            <span
                              data-testid={`timeline-delta-${item.id}`}
                              className="font-mono-code tabular-nums rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] text-[var(--text-muted)]"
                            >
                              {stageDelta}
                            </span>
                          )}
                          <span className="tabular-nums text-[0.6875rem] text-[var(--text-muted)]">
                            {formatRelativeTime(item.createdAt, locale)}
                          </span>
                        </div>
                      </div>

                      {item.text && (
                        <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-[var(--text-secondary)]">
                          {item.text}
                        </p>
                      )}
                      {item.checkId && (
                        <button type="button" data-testid={`activity-check-${item.checkId}`}
                          onClick={() => setInspecting(item.checkId)}
                          className="focus-ring min-h-7 rounded-sm text-xs font-medium text-[var(--accent-fg)] hover:underline pointer-coarse:min-h-[44px]">
                          {t('recovery.receiptTitle')}
                        </button>
                      )}
                      {item.deliveryError && !item.checkId && (
                        <p className="mt-1 text-[0.6875rem] text-rose-600 dark:text-rose-400">
                          {item.deliveryError}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
            {history.more && (
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2 border-t border-[var(--border-subtle)] pt-3 text-xs">
                {history.failed && <span role="alert">{t('recovery.earlierFailed')}</span>}
                <button type="button" data-testid="drawer-earlier-handoffs" aria-disabled={history.loading}
                  onClick={async event => {
                    const trigger = event.currentTarget;
                    const first = await history.loadEarlier();
                    if (!first) return;
                    requestAnimationFrame(() => {
                      if (document.activeElement !== trigger && document.activeElement !== document.body) return;
                      const row = document.getElementById(`${tabIdPrefix}-ho-${first}`);
                      row?.focus({ preventScroll: true });
                      row?.scrollIntoView?.({ block: 'nearest' });
                    });
                  }}
                  className="focus-ring min-h-8 rounded-md px-2 font-medium text-[var(--accent-fg)] hover:bg-[var(--bg-hover)] aria-disabled:opacity-60 pointer-coarse:min-h-[44px]">
                  {t(history.loading ? 'panes.handoff.loadingMore' : 'recovery.earlier')}
                </button>
              </div>
            )}
          </div>
        )}
    </DrawerShell>
  );
}
