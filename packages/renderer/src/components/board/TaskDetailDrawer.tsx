import {
  useState,
  useEffect,
  useCallback,
  useId,
  useRef,
  type ClipboardEvent,
  type ReactNode,
} from 'react';
import {
  AddIcon,
  AdvisorIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  BranchIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  CommitIcon,
  ErrorIcon,
  FolderIcon,
  MergeIcon,
  PullRequestIcon,
  SaveIcon,
  SendIcon,
  SuccessIcon,
  TagIcon,
  TerminalIcon,
  VerdictIcon,
  VerifiedIcon,
  WarningIcon,
} from '../ui/icons';
import {
  KANBAN_COLUMNS,
  getTaskExternalPr,
  isExternalPrTask,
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
  getPaneStatusLabel,
  getPriorityLabel,
  getRoleLabel,
  getTaskStatusLabel,
  HANDOFF_DELIVERY_META,
  paneStatusGlyph,
  shortSha,
  taskStatusGlyph,
} from '../../utils/format';
import {
  mergeAttachments,
  readNativeAttachmentsOnPaste,
} from '../../utils/nativeAttachments';
import { isImeComposingEvent } from '../../utils/shortcuts';
import { CopyButton, useCopyFeedback } from '../common/CopyButton';
import { DRAWER_MAX_VIEWPORT_RATIO, DrawerHeader, DrawerShell } from '../common/DrawerShell';
import { useResizableWidth } from '../ui/resize-handle';
import { DetailRow, DetailRows, DetailSection, ExpandableText, Property, PropertyList, Step, StepList, detailRevealClass } from '../ui/detail';
import { NativeAttachmentStrip } from '../common/NativeAttachmentStrip';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { Badge, type BadgeTone } from '../ui/badge';
import { StatusGlyph } from '../ui/status-glyph';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { EmptyState } from '../ui/empty-state';
import { Input, Textarea } from '../ui/input';
import { Select } from '../ui/listbox';
import { Menu, MenuItem } from '../ui/menu';
import { Notice } from '../ui/notice';
import { SectionLabel } from '../ui/page-header';
import { SegmentedControl } from '../ui/segmented-control';
import { Spinner } from '../ui/spinner';
import { MergeGateCard, type MergePreviewSummary } from './MergeGateCard';
import { TaskPrBadge } from './TaskPrBadge';
import { runTaskHandoff, usePendingTaskHandoffs } from './pendingTaskHandoffs';
import { TaskActionsMenu, type TaskActions } from './TaskActionsMenu';
import { resolveTaskLiveRuntimes, resolveTaskTargetPane } from './TaskCard';
import { RuntimeDuration } from '../common/RuntimeDuration';

export const TASK_DRAWER_WIDTH_STORAGE_KEY = '24hours:taskDrawerWidth';
/** 默认 680：抽屉 lg 档 */
export const TASK_DRAWER_DEFAULT_WIDTH = 680;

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

/**
 * 待分配、还没有分支的任务没有变更可看，不显示「变更」页签；其余阶段都显示
 * （没开工作树的任务也要从这里进合并闸门，看它给的原因）。
 * 外部 PR 评审卡没有本地分支，评审和合并在概览里的 PR 卡片上做，也不显示。
 */
const taskHasChanges = (task: Pick<Task, 'status' | 'branchName' | 'mergedSha' | 'metadata'>) =>
  !isExternalPrTask(task) && (task.status !== 'inbox' || Boolean(task.branchName || task.mergedSha));

/** 打开时的页签：待合并（或从「合入」入口打开）直接进变更与合并，其余进概览 */
function defaultDrawerTab(task: Task, toMergeGate: boolean): DrawerTabId {
  return taskHasChanges(task) && (toMergeGate || (!task.archived && task.status === 'ready')) ? 'changes' : 'overview';
}
type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string;

// 评审结论只给图标着色，且只给需要处理的上色（详情面板的规则）：通过用中性色，需修改黄、升级红
const VERDICT_ICON: Record<ReviewVerdict['decision'], ReactNode> = {
  approved: <SuccessIcon aria-hidden="true" className="text-[var(--text-muted)]" />,
  changes_requested: <WarningIcon aria-hidden="true" className="text-[var(--warn-fg)]" />,
  escalated: <ErrorIcon aria-hidden="true" className="text-[var(--danger-fg)]" />,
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

/** 动态按本地日期分组：今天、昨天，更早的写日期（跨年时带年份）。items 保留在整条时间线里的序号。 */
export function groupTimelineByDay<T extends { createdAt: string }>(
  timeline: readonly T[],
  locale: string,
  t: (key: 'board.drawer.activityToday' | 'board.drawer.activityYesterday') => string,
  now: Date = new Date(),
): Array<{ key: string; label: string; items: Array<{ item: T; index: number }> }> {
  const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
  const today = dayKey(now);
  const yesterday = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const groups: Array<{ key: string; label: string; items: Array<{ item: T; index: number }> }> = [];
  timeline.forEach((item, index) => {
    const date = new Date(item.createdAt);
    const key = Number.isNaN(date.getTime()) ? 'unknown' : dayKey(date);
    let group = groups[groups.length - 1];
    if (!group || group.key !== key) {
      const label =
        key === today
          ? t('board.drawer.activityToday')
          : key === yesterday
            ? t('board.drawer.activityYesterday')
            : Number.isNaN(date.getTime())
              ? '—'
              : new Intl.DateTimeFormat(locale, {
                  month: 'long',
                  day: 'numeric',
                  ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
                }).format(date);
      group = { key, label, items: [] };
      groups.push(group);
    }
    group.items.push({ item, index });
  });
  return groups;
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

  const paneRuntimeStates = useAppStore((s) => s.panes);
  const paneStatusSince = useAppStore((s) => s.paneStatusSince);

  const externalPr = getTaskExternalPr(task);

  const [activeTab, setActiveTab] = useState<DrawerTabId>(() => defaultDrawerTab(task, Boolean(scrollToMergeGate)));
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
  // 宽度由用户拖拽决定并记住，切页签不再自动加宽
  const drawerResize = useResizableWidth({
    storageKey: TASK_DRAWER_WIDTH_STORAGE_KEY,
    edge: 'left',
    defaultWidth: TASK_DRAWER_DEFAULT_WIDTH,
    maxViewportRatio: DRAWER_MAX_VIEWPORT_RATIO,
  });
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
    setActiveTab(defaultDrawerTab(task, Boolean(scrollToMergeGate)));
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
    if (taskHasChanges(task)) setActiveTab('changes');
    onMergeGateScrolled?.();
  }, [scrollToMergeGate, onMergeGateScrolled, task]);

  // 正看着变更时分支没了（比如任务被退回待分配），回到概览
  const hasChanges = taskHasChanges(task);
  useEffect(() => {
    if (!hasChanges) setActiveTab((tab) => (tab === 'changes' ? 'overview' : tab));
  }, [hasChanges]);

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
  // 外部 PR 评审卡不走开发流程：评审和合并在概览里的 PR 卡片上做，派发、校验这些入口都不给
  const hasDevWorkflow = !isTerminalWorkflowState && !externalPr;
  const primaryActionKey: 'dispatch' | 'review' | 'verdict' | 'advisor' | 'merge' | null =
    !hasDevWorkflow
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
    hasDevWorkflow && task.lastVerifyResult?.passed === false;

  // 待分配时，派发和请示顾问写成「交给谁」一节（按阶段把当下最要紧的一块放在标题下，docs/board-interaction.md）
  const routesInFocus = hasDevWorkflow && task.status === 'inbox';
  const hasSafePrUrl = Boolean(task.prUrl && isSafeHttpUrl(task.prUrl));

  // 已完成、已归档只读：不给派发、评审、合并这些入口
  const otherWorkflowKeys: SecondaryWorkflowActionKey[] = !hasDevWorkflow
    ? []
    : (['dispatch', 'review', 'verdict', 'advisor', 'verify'] as const).filter((key) => {
        if (key === primaryActionKey) return false;
        if (key === 'verify' && verifyInlineInFailedResult) return false;
        if (routesInFocus && (key === 'dispatch' || (key === 'advisor' && advisorPane))) return false;
        return true;
      });
  const heroPrimaryKey = routesInFocus ? null : primaryActionKey;
  const showWorkflowSection =
    !externalPr &&
    (Boolean(heroPrimaryKey) ||
      otherWorkflowKeys.length > 0 ||
      handoffPending ||
      advisorPromptOpen ||
      reviewFormOpen);

  // 进行中、评审中：先看窗格在做什么（评审中是评审进度），评审记录提到属性前面
  const stageRuntimes =
    task.status === 'active' || task.status === 'review'
      ? resolveTaskLiveRuntimes(task, panes, paneRuntimeStates)
      : [];
  const verdictsFirst = !isTerminalWorkflowState && (task.status === 'active' || task.status === 'review');

  const renderWorkflowMenuItem = (actionKey: SecondaryWorkflowActionKey) => {
    switch (actionKey) {
      case 'dispatch':
        return (
          <MenuItem
            key="dispatch"
            data-testid="task-dispatch-dev"
            icon={<SendIcon />}
            disabled={dispatching || !devPane}
            description={devPane ? undefined : t('board.drawer.action.noDevPane')}
            onSelect={() => void handleDispatchDev()}
          >
            {t('board.drawer.action.dispatchDev')}
          </MenuItem>
        );
      case 'review':
        return (
          <MenuItem
            key="review"
            data-testid="task-handoff-review"
            icon={<ArrowRightIcon />}
            disabled={dispatching || !reviewPane}
            description={reviewPane ? undefined : t('board.drawer.action.noReviewPane')}
            onSelect={() => void handleHandoffReview()}
          >
            {t('board.drawer.action.handoffReview', { round: task.reviewRound, max: task.maxReviewRounds })}
          </MenuItem>
        );
      case 'verdict':
        return (
          <MenuItem
            key="verdict"
            data-testid="task-record-review-toggle"
            icon={<VerdictIcon />}
            onSelect={() => {
              setAdvisorPromptOpen(false);
              setReviewFormOpen(true);
            }}
          >
            {t('board.drawer.action.recordVerdict')}
          </MenuItem>
        );
      case 'advisor':
        return (
          <MenuItem
            key="advisor"
            data-testid="task-ask-advisor"
            icon={<AdvisorIcon />}
            disabled={dispatching || !advisorPane}
            description={advisorPane ? undefined : t('board.drawer.action.noAdvisorPane')}
            onSelect={() => {
              setReviewFormOpen(false);
              setAdvisorPromptOpen(true);
            }}
          >
            {t('board.drawer.action.askAdvisor')}
          </MenuItem>
        );
      case 'verify':
        return (
          <MenuItem key="verify" data-testid="task-run-verify" icon={<VerifiedIcon />} disabled={verifying} onSelect={() => void handleRunVerify()}>
            {verifying ? t('board.drawer.action.verifying') : t('board.drawer.action.runVerify')}
          </MenuItem>
        );
    }
  };

  const renderWorkflowActionButton = (
    actionKey: SecondaryWorkflowActionKey | 'merge',
    isPrimary: boolean,
    size: 'sm' | 'lg' = 'lg',
  ) => {
    const variant = isPrimary ? 'tinted' : 'secondary';
    switch (actionKey) {
      case 'merge':
        return (
          <Button
            key="merge"
            variant={variant}
            size={size}
            data-testid="task-review-and-merge"
            onClick={() => setActiveTab('changes')}
          >
            <MergeIcon aria-hidden="true" />
            <span>{t('board.drawer.action.reviewAndMerge')}</span>
          </Button>
        );
      case 'dispatch':
        return (
          <Button
            key="dispatch"
            variant={variant}
            size={size}
            data-testid="task-dispatch-dev"
            disabled={dispatching || !devPane}
            title={
              devPane
                ? t('board.drawer.action.dispatchDevTitle', { name: devPane.name })
                : t('board.drawer.action.noDevPane')
            }
            onClick={() => void handleDispatchDev()}
          >
            <SendIcon aria-hidden="true" />
            <span>{t('board.drawer.action.dispatchDev')}</span>
          </Button>
        );
      case 'review':
        return (
          <Button
            key="review"
            variant={variant}
            size={size}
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
            <ArrowRightIcon aria-hidden="true" />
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
            size={size}
            data-testid="task-record-review-toggle"
            aria-expanded={reviewFormOpen}
            onClick={() => {
              setAdvisorPromptOpen(false);
              setReviewFormOpen((v) => !v);
            }}
          >
            <VerdictIcon aria-hidden="true" />
            <span>{t('board.drawer.action.recordVerdict')}</span>
          </Button>
        );
      case 'advisor':
        return (
          <Button
            key="advisor"
            variant={variant}
            size={size}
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
            <AdvisorIcon aria-hidden="true" />
            <span>{t('board.drawer.action.askAdvisor')}</span>
          </Button>
        );
      case 'verify':
        return (
          <Button
            key="verify"
            variant={variant}
            size={size}
            data-testid="task-run-verify"
            disabled={verifying}
            onClick={() => void handleRunVerify()}
          >
            <VerifiedIcon aria-hidden="true" />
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

  const tabId = (tab: DrawerTabId) => `${tabIdPrefix}-tab-${tab}`;
  const visibleTabs = DRAWER_TABS.filter((tab) => tab !== 'changes' || hasChanges);
  const panelId = (tab: DrawerTabId) => `${tabIdPrefix}-panel-${tab}`;
  const mergeReady = Boolean(task.mergedSha || mergeSummary?.canMerge);
  const tabLabels: Record<DrawerTabId, string> = {
    overview: t('board.drawer.tab.overview'),
    changes:
      !task.archived && task.status === 'ready' ? t('board.drawer.tab.changes') : t('board.drawer.tab.changesOnly'),
    activity: t('board.drawer.tab.activity'),
  };
  const tabCounts: Record<DrawerTabId, number | undefined> = {
    overview: undefined,
    changes: mergeSummary && mergeSummary.filesCount > 0 ? mergeSummary.filesCount : undefined,
    activity: activityStatus === 'ready' || timeline.length > 0 ? timeline.length : undefined,
  };
  // 评审记录：最新的在上面，每条一行标题，SHA 和时间在右侧，评审意见默认 3 行可展开。
  // 进行中、评审中提到属性前面（上一轮意见要先看到），其余阶段在结论后面
  const verdictsSection = task.reviewVerdicts && task.reviewVerdicts.length > 0 && (
      <DetailSection
        data-testid="drawer-review-verdicts"
        title={t('board.drawer.verdictsTitle')}
        count={task.reviewVerdicts.length}
      >
        <DetailRows>
          {task.reviewVerdicts
            .slice()
            .reverse()
            .map((verdict, idx) => {
              const reviewerPane = panes.find((p) => p.id === verdict.reviewerPaneId);
              return (
                <DetailRow
                  key={`${verdict.round}-${verdict.reviewerPaneId}-${verdict.createdAt}-${idx}`}
                  icon={VERDICT_ICON[verdict.decision]}
                  title={
                    <>
                      <span className="tabular-nums">R{verdict.round}</span>
                      {' · '}
                      {reviewerPane ? reviewerPane.name : verdict.reviewerPaneId}{' '}
                      {getVerdictDecisionLabel(verdict.decision, t)}
                    </>
                  }
                  meta={
                    <>
                      {verdict.headSha && (
                        <code className="font-mono-code text-11">@{shortSha(verdict.headSha)}</code>
                      )}
                      <span>{formatRelativeTime(verdict.createdAt, locale)}</span>
                    </>
                  }
                >
                  {verdict.summary && <ExpandableText text={verdict.summary} />}
                </DetailRow>
              );
            })}
        </DetailRows>
      </DetailSection>
    );

  const reviewRoundsTone: BadgeTone = escalated ? 'danger' : task.reviewRound > 0 ? 'warn' : 'neutral';
  const conclusionPlaceholder = t(externalPr ? 'board.externalPr.conclusionPlaceholder' : 'board.drawer.conclusionPlaceholder');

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
      resize={drawerResize}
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
        {/* 三个页签的头部都不显示标题：概览正文里有可编辑的标题，读屏仍从头部读到抽屉的名称 */}
        <DrawerHeader
          hideTitle
          closeTestId="close-task-drawer"
          // 按下关闭键时先拦住结论框的失焦保存，交给关闭前的未保存确认
          onClosePointerDown={holdConclusionSave}
          meta={
            <>
              <span className="inline-flex shrink-0 items-center gap-0.5">
                {typeof task.seq === 'number' && (
                  <span data-testid="drawer-task-seq" className="shrink-0 font-semibold tabular-nums">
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
              </span>

              <Select
                data-testid="drawer-status-select"
                aria-label={t('board.drawer.statusAria')}
                value={status}
                onChange={(next) => void handleStatusChange(next)}
                options={KANBAN_COLUMNS.map((col) => ({
                  value: col,
                  label: externalPr && col === 'ready' ? t('board.externalPr.ready') : getTaskStatusLabel(col, locale),
                  icon: <StatusGlyph {...taskStatusGlyph(col)} size="sm" />,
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
                {escalated && <WarningIcon aria-hidden="true" />}
                <span>
                  R{task.reviewRound}{!externalPr && `/${task.maxReviewRounds}`}
                  {escalated ? t('board.drawer.escalatedSuffix') : ''}
                </span>
              </Badge>

              {inlineSaved && (
                <Badge data-testid="drawer-inline-saved" role="status" aria-live="polite" tone="ok">
                  <CheckIcon aria-hidden="true" />
                  <span>{t('board.drawer.inlineSaved')}</span>
                </Badge>
              )}
            </>
          }
          actions={
            <>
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
                  <TerminalIcon />
                  <span className="max-w-24 truncate">
                    {t('board.drawer.openTerminal', { name: headerTargetPane.name })}
                  </span>
                  <ArrowUpRightIcon />
                </Button>
              )}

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
            </>
          }
        >
          {/* 概览页签的正文里有可编辑的大标题，头部的标题只给读屏 */}
          {task.title}
        </DrawerHeader>

        <SegmentedControl
          kind="tabs"
          variant="underline"
          data-testid="drawer-tabs"
          aria-label={t('board.drawer.tabsAria')}
          value={activeTab}
          onChange={setActiveTab}
          options={visibleTabs.map((tab) => ({
            value: tab,
            id: tabId(tab),
            controls: panelId(tab),
            count: tabCounts[tab],
            label:
              tab === 'changes' && mergeReady ? (
                <>
                  {tabLabels[tab]}
                  <SuccessIcon
                    aria-label={
                      task.mergedSha ? t('board.drawer.mergedAria') : t('board.drawer.mergeableAria')
                    }
                    className="text-[var(--text-muted)]"
                  />
                </>
              ) : (
                tabLabels[tab]
              ),
          }))}
          className="shrink-0 px-4 @[24rem]:px-5"
        />

        {visibleTabs.map(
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
            className="focus-ring-inset flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-4 py-5 [overflow-wrap:anywhere] @[24rem]:px-5"
          >
            {/* 先说清是什么、下一步做什么：标题、描述和阶段主操作放在一起 */}
            <div className="grid gap-3">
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
                {/* inline 款不定字号和颜色，随外层；标题里的换行会被去掉，不能拉伸 */}
                <div className="text-16 font-semibold text-[var(--text-primary)]">
                  <Textarea
                    variant="inline"
                    resize="none"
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
                    className="-mx-1.5 block max-h-32 w-[calc(100%+0.75rem)] field-sizing-content overflow-y-auto wrap-anywhere"
                  />
                </div>
                <div className="text-13 text-[var(--text-secondary)]">
                  <Textarea
                    variant="inline"
                    resize="none"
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
                      <SaveIcon />
                      <span>{saving ? t('board.drawer.saving') : t('common.save')}</span>
                    </Button>
                  </div>
                )}
              </div>
              {/* 待分配：交给谁紧跟标题，「其他流程操作」在它下面 */}
              {routesInFocus && (
                <DetailSection data-testid="drawer-stage-routes" title={t('board.drawer.stage.routes')}>
                  <DetailRows>
                    {advisorPane && (
                      <DetailRow
                        icon={<AdvisorIcon className="text-[var(--text-muted)]" />}
                        title={advisorPane.name}
                        description={t('board.drawer.stage.routeAdvisor')}
                        meta={renderWorkflowActionButton('advisor', false, 'sm')}
                      />
                    )}
                    <DetailRow
                      icon={<TerminalIcon className="text-[var(--text-muted)]" />}
                      title={devPane?.name ?? 'Dev'}
                      description={
                        devPane ? (
                          t('board.drawer.stage.routeDev')
                        ) : (
                          <span data-testid="task-dispatch-dev-reason">{t('board.drawer.action.noDevPane')}</span>
                        )
                      }
                      meta={renderWorkflowActionButton('dispatch', true, 'sm')}
                    />
                  </DetailRows>
                </DetailSection>
              )}
              {/* Stage-Primary Workflow Action + Default-Collapsed Secondary Actions (before attachments) */}
              {showWorkflowSection && (
              <section data-testid="drawer-workflow-actions" className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  {heroPrimaryKey && renderWorkflowActionButton(heroPrimaryKey, true)}

                  {heroPrimaryKey === 'dispatch' && !devPane && (
                    <span
                      data-testid="task-dispatch-dev-reason"
                      className="text-12 text-[var(--text-muted)]"
                    >
                      {t('board.drawer.action.noDevPane')}
                    </span>
                  )}

                  {heroPrimaryKey === 'review' && !reviewPane && (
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

                  {/* 其他流程操作收进下拉菜单：标题下只留阶段主操作一个按钮；选了评审结论、请示顾问，表单就地展开 */}
                  {otherWorkflowKeys.length > 0 && (
                    <Menu
                      open={otherWorkflowOpen}
                      onOpenChange={setOtherWorkflowOpen}
                      testId="drawer-other-workflow-panel"
                      minWidth={200}
                      trigger={(props) => (
                        <Button {...props} variant="secondary" size="lg" data-testid="drawer-other-workflow-toggle">
                          <span>{t('board.drawer.action.otherWorkflow')}</span>
                          <ChevronDownIcon aria-hidden="true" />
                        </Button>
                      )}
                    >
                      {otherWorkflowKeys.map((actionKey) => renderWorkflowMenuItem(actionKey))}
                    </Menu>
                  )}
                </div>

                {/* Inline Ask Advisor Composer (kept outside collapsible button list so drafts persist) */}
                {advisorPromptOpen && advisorPane && (
                  <Card density="compact" className="space-y-2">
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
                  <Card density="compact" data-testid="record-review-form" className="space-y-2">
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
                        className={`flex items-start gap-1 text-12 ${
                          reviewRouting.willHitReviewCap ? 'text-[var(--text-secondary)]' : 'text-[var(--text-muted)]'
                        }`}
                      >
                        {reviewRouting.willHitReviewCap && (
                          <WarningIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-[var(--danger-fg)]" />
                        )}
                        <span>{reviewRouting.hintText}</span>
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
                        <TerminalIcon />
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
              )}
            </div>

            {/* 按阶段把当下最要紧的一块放在标题下面：待分配是交给谁（在标题区里），进行中是窗格在做什么，评审中是评审进度，已完成是结果 */}

            {/* 外部 PR 评审卡：评审结论、给贡献者的草稿和合并都在这张卡上，最要紧，放在标题下面 */}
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

            {stageRuntimes.length > 0 && (
              <DetailSection
                data-testid="drawer-stage-panes"
                title={t(task.status === 'review' ? 'board.drawer.stage.reviewProgress' : 'board.drawer.stage.panesNow')}
              >
                <DetailRows>
                  {stageRuntimes.map((rt) => (
                    <DetailRow
                      key={rt.paneId}
                      data-pane-status={rt.status}
                      icon={<StatusGlyph {...paneStatusGlyph(rt.status)} size="sm" />}
                      title={`${rt.name} ${getPaneStatusLabel(rt.status, locale)}`}
                      description={rt.statusDetail?.trim() || undefined}
                      meta={
                        <RuntimeDuration
                          since={
                            rt.status === 'working' || rt.status === 'waiting_input' || rt.status === 'blocked'
                              ? paneStatusSince[rt.paneId]
                              : undefined
                          }
                        />
                      }
                    />
                  ))}
                </DetailRows>
              </DetailSection>
            )}

            {isTerminalWorkflowState && (task.mergedSha || hasSafePrUrl) && (
              <DetailSection data-testid="drawer-stage-result" title={t('board.drawer.stage.result')}>
                <DetailRows>
                  {task.mergedSha && (
                    <DetailRow
                      icon={<MergeIcon className="text-[var(--text-muted)]" />}
                      title={t('board.drawer.stage.mergedInto', { branch: activeWorkspace?.defaultBranch ?? 'main' })}
                      meta={
                        <code data-testid="drawer-merged-sha" className="font-mono-code text-11">
                          {t('board.drawer.mergedSha', { sha: shortSha(task.mergedSha) })}
                        </code>
                      }
                    />
                  )}
                  {hasSafePrUrl && (
                    <DetailRow
                      icon={<PullRequestIcon className="text-[var(--text-muted)]" />}
                      title={<TaskPrBadge task={task} testId="drawer-pr-link" />}
                    />
                  )}
                </DetailRows>
              </DetailSection>
            )}

            {verdictsFirst && verdictsSection}

            {/* 属性表：左 76 的标签、右边值；复制这类操作悬停或聚焦这一行时出现，触屏常显 */}
            <PropertyList>
              <Property label={t('board.field.assignedPane')} icon={<TerminalIcon />}>
                {assignedPane ? (
                  <button
                    type="button"
                    onPointerDown={holdConclusionSave}
                    onMouseDown={holdConclusionSave}
                    onClick={() => openTerminal(assignedPane.id)}
                    title={t('board.drawer.jumpToPaneTitle', { name: assignedPane.name })}
                    className="focus-ring -ml-1.5 inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 rounded-md px-1.5 text-left text-[var(--text-primary)] transition-colors duration-150 ease-[var(--ease)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-fg)]"
                  >
                    <span>{assignedPane.name}</span>
                    {assignedPane.name.trim().toLowerCase() !==
                      getRoleLabel(assignedPane.role, locale).trim().toLowerCase() && (
                      <span className="text-[var(--text-muted)]">· {getRoleLabel(assignedPane.role, locale)}</span>
                    )}
                    <ArrowUpRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
                  </button>
                ) : (
                  <span className="text-[var(--text-faint)]">{t('board.drawer.unassigned')}</span>
                )}
              </Property>

              {task.branchName && (
                <Property label={t('board.field.branch')} icon={<BranchIcon />}>
                  <code className="font-mono-code min-w-0 truncate text-12" title={task.branchName}>
                    {task.branchName}
                  </code>
                  <CopyButton
                    text={task.branchName}
                    iconOnly
                    variant="secondary"
                    size="sm"
                    title={t('board.drawer.copyBranch')}
                    aria-label={t('board.drawer.copyBranch')}
                    className={detailRevealClass}
                  />
                </Property>
              )}

              {task.worktreePath && (
                <Property label={t('board.field.worktree')} icon={<FolderIcon />}>
                  <code className="font-mono-code min-w-0 truncate text-12 text-[var(--text-secondary)]" title={task.worktreePath}>
                    {task.worktreePath}
                  </code>
                  <CopyButton
                    text={task.worktreePath}
                    data-testid="copy-worktree-path"
                    iconOnly
                    variant="secondary"
                    size="sm"
                    title={t('board.drawer.copyWorktree')}
                    aria-label={t('board.drawer.copyWorktree')}
                    className={detailRevealClass}
                  />
                </Property>
              )}

              {task.mergedSha && !isTerminalWorkflowState && (
                <Property label={t('board.field.mergedCommit')} icon={<CommitIcon />}>
                  <code data-testid="drawer-merged-sha" className="font-mono-code text-12 text-[var(--text-secondary)]">
                    {t('board.drawer.mergedSha', { sha: shortSha(task.mergedSha) })}
                  </code>
                </Property>
              )}

              {hasSafePrUrl && !isTerminalWorkflowState && (
                <Property label={t('board.pr.drawerField')} icon={<PullRequestIcon />}>
                  <TaskPrBadge task={task} testId="drawer-pr-link" />
                  {task.prHeadSha && (
                    <code className="font-mono-code text-11 text-[var(--text-muted)]">{shortSha(task.prHeadSha)}</code>
                  )}
                </Property>
              )}

              <Property label={t('board.field.labels')} icon={<TagIcon />}>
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
                      className="focus-ring -mr-0.5 shrink-0 cursor-pointer rounded-sm text-[var(--text-faint)] transition-colors duration-150 ease-[var(--ease)] hover:text-[var(--text-primary)]"
                    >
                      <CloseIcon aria-hidden="true" />
                    </button>
                  </Badge>
                ))}
                <span className="inline-flex max-w-full items-center gap-1">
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
                    size="md"
                    data-testid="drawer-label-add"
                    disabled={!newLabelInput.trim()}
                    onClick={() => void handleAddLabel()}
                  >
                    <AddIcon />
                    <span>{t('board.drawer.addLabel')}</span>
                  </Button>
                </span>
              </Property>
            </PropertyList>

            {/* 已完成、已归档只读：有结论才显示，不给编辑 */}
            {isTerminalWorkflowState ? (
              savedConclusion && (
                <DetailSection data-testid="task-conclusion-card" title={t('board.drawer.conclusion')}>
                  <p data-testid="task-conclusion-readonly" className="text-13 whitespace-pre-wrap text-[var(--text-primary)]">
                    {savedConclusion}
                  </p>
                </DetailSection>
              )
            ) : (
              <>
            {/* 结论：和下面各节一样是标题加内容，不套卡片、不画状态条（状态已在头部的状态与评审轮次里） */}
            <DetailSection
              data-testid="task-conclusion-card"
              title={<label htmlFor="task-conclusion-field">{t('board.drawer.conclusion')}</label>}
              actions={
                (conclusionDirty || conclusionFocused) && (
                  <>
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
                      <SaveIcon />
                      <span>{savingConclusion ? t('board.drawer.saving') : t('common.save')}</span>
                    </Button>
                  </>
                )
              }
            >
              {/* 隐藏的镜像撑出高度，输入框随内容长高；镜像和输入框共用外层的字号、行高与颜色，
                  镜像的内边距同 inline 款（左右 6、上下 2），外层左移 6 让文字和标签对齐 */}
              <div className="-mx-1.5 grid grid-cols-[minmax(0,1fr)] text-13 text-[var(--text-primary)]">
                <div
                  aria-hidden="true"
                  className="pointer-events-none invisible col-start-1 row-start-1 min-h-6 whitespace-pre-wrap break-words px-1.5 py-0.5"
                >
                  {(conclusionInput || conclusionPlaceholder) + '\u200b'}
                </div>
                <Textarea
                  variant="inline"
                  resize="none"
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
                  className="col-start-1 row-start-1 h-full w-full overflow-hidden break-words"
                />
              </div>
            </DetailSection>
              </>
            )}

            {!verdictsFirst && verdictsSection}

            {/* 最近校验：标题行右侧放 SHA、时间和（失败时的）重新校验；第一行是总体结果，下面每步一行，有输出的能展开 */}
            {task.lastVerifyResult && (
              <DetailSection
                data-testid="drawer-verify-result"
                title={t('board.drawer.verify.title')}
                actions={
                  <>
                    <code className="font-mono-code text-11">@{shortSha(task.lastVerifyResult.headSha)}</code>
                    <span>{formatRelativeTime(task.lastVerifyResult.finishedAt, locale)}</span>
                    {verifyInlineInFailedResult && renderWorkflowActionButton('verify', false)}
                  </>
                }
              >
                <DetailRows>
                  <DetailRow
                    icon={
                      task.lastVerifyResult.passed ? (
                        <SuccessIcon aria-hidden="true" className="text-[var(--text-muted)]" />
                      ) : (
                        <ErrorIcon aria-hidden="true" className="text-[var(--danger-fg)]" />
                      )
                    }
                    title={
                      task.lastVerifyResult.passed
                        ? t('board.drawer.verify.passed')
                        : t('board.drawer.verify.failed')
                    }
                  />
                  {task.lastVerifyResult.steps.map((step) => {
                    const hasOutput = Boolean(step.outputTail?.trim());
                    const isOpen = Boolean(expandedVerifySteps[step.commandId]);
                    return (
                      <DetailRow
                        key={step.commandId}
                        icon={
                          step.passed ? (
                            <SuccessIcon
                              aria-label={t('board.drawer.verify.stepPassed')}
                              className="text-[var(--text-muted)]"
                            />
                          ) : (
                            <ErrorIcon
                              aria-label={t('board.drawer.verify.stepFailed')}
                              className="text-[var(--danger-fg)]"
                            />
                          )
                        }
                        title={
                          hasOutput ? (
                            <button
                              type="button"
                              aria-expanded={isOpen}
                              onClick={() =>
                                setExpandedVerifySteps((prev) => ({
                                  ...prev,
                                  [step.commandId]: !prev[step.commandId],
                                }))
                              }
                              className="focus-ring inline-flex max-w-full cursor-pointer items-center gap-1 rounded-sm text-left hover:text-[var(--accent-fg)]"
                            >
                              <span className="font-mono-code truncate text-12">{step.name}</span>
                              {/* 箭头在步骤名后面，步骤名和没有输出的行对齐；展开换成向下的箭头 */}
                              {isOpen ? (
                                <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0 text-[var(--text-muted)]" />
                              ) : (
                                <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0 text-[var(--text-muted)]" />
                              )}
                            </button>
                          ) : (
                            <span className="font-mono-code text-12">{step.name}</span>
                          )
                        }
                        meta={formatDurationMs(step.durationMs)}
                      >
                        {hasOutput && isOpen && (
                          <pre className="font-mono-code max-h-48 overflow-auto rounded-md bg-[var(--bg-app)] p-3 text-12 text-[var(--text-secondary)]">
                            {step.outputTail}
                          </pre>
                        )}
                      </DetailRow>
                    );
                  })}
                </DetailRows>
              </DetailSection>
            )}

            {/* 本地附件 */}
            <DetailSection
              data-testid="drawer-attachments-section"
              title={t('board.attachments.title')}
              count={(task.attachments?.length ?? 0) > 0 ? task.attachments!.length : undefined}
            >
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
            </DetailSection>

          </div>
        )}

        {/* Tab 2: Changes & Merge (Full-Bleed inside Wide Drawer) */}
        {hasChanges && activeTab === 'changes' && (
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
              // 照 affectUI 的步骤列表：事件名当标题，谁做的、对应提交、投递状态放第二行，消息默认 3 行可展开；按天分组
              <div className="grid gap-6">
                {groupTimelineByDay(timeline, locale, t).map((group, groupIndex) => (
                  <section key={group.key} className="grid gap-3">
                    <SectionLabel as="h3">{group.label}</SectionLabel>
                    <StepList>
                      {group.items.map(({ item, index }) => {
                        const prevItem = timeline[index + 1];
                        const stageDelta = prevItem
                          ? formatStageDelta(Date.parse(item.createdAt) - Date.parse(prevItem.createdAt))
                          : null;
                        const deliveryTone = item.deliveryStatus ? HANDOFF_DELIVERY_META[item.deliveryStatus].tone : null;
                        return (
                          <Step
                            key={item.id}
                            latest={groupIndex === 0 && index === 0}
                            data-testid={`activity-item-${item.id}`}
                            title={
                              <span className="inline-flex items-center gap-1.5">
                                {item.escalated && (
                                  <WarningIcon
                                    aria-label={t('board.drawer.activityEscalated')}
                                    className="size-3.5 shrink-0 text-[var(--danger-fg)]"
                                  />
                                )}
                                {item.badge}
                              </span>
                            }
                            time={formatRelativeTime(item.createdAt, locale)}
                            meta={
                              <>
                                <span>{item.actor}</span>
                                {item.deliveryStatus && (
                                  <span className="inline-flex items-center gap-1">
                                    {deliveryTone === 'danger' ? (
                                      <ErrorIcon aria-hidden="true" className="shrink-0 text-[var(--danger-fg)]" />
                                    ) : deliveryTone === 'warn' ? (
                                      <WarningIcon aria-hidden="true" className="shrink-0 text-[var(--warn-fg)]" />
                                    ) : null}
                                    {getHandoffDeliveryLabel(item.deliveryStatus, locale)}
                                  </span>
                                )}
                                {stageDelta && (
                                  <span
                                    data-testid={`timeline-delta-${item.id}`}
                                    title={t('board.drawer.activityDeltaTitle', { delta: stageDelta })}
                                    className="tabular-nums text-[var(--text-faint)]"
                                  >
                                    {stageDelta}
                                  </span>
                                )}
                              </>
                            }
                          >
                            {item.text && <ExpandableText text={item.text} />}
                            {item.deliveryError && (
                              <p className="mt-1 flex items-start gap-1 text-12 text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                                <ErrorIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-[var(--danger-fg)]" />
                                <span>{item.deliveryError}</span>
                              </p>
                            )}
                          </Step>
                        );
                      })}
                    </StepList>
                  </section>
                ))}
              </div>
            )}
          </div>
        )}
    </DrawerShell>
  );
}
