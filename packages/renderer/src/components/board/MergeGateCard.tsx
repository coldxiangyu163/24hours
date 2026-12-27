import { useState, useEffect, useCallback, useRef } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Compass,
  Copy,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Info,
  Loader2,
  Lock,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  WrapText,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_MERGE_AUTHORITY,
  orderId,
  buildRecommendedMergeCommitMessage,
  getTaskExternalPr,
  getTaskUserFeedback,
  getTaskReviewDecision,
  evaluateUserFeedbackGate,
  UNRESOLVED_USER_REQUIREMENT_CODE,
  isSafeHttpUrl,
  normalizeCustomMergeCommitMessage,
  type MergeAuthority,
  type MergeCommitMessageHintReason,
  type MergePreview,
  type LocalMergeReceipt,
  type MergeStrategy,
  type PrPreview,
  type Task,
  type TaskDiffFile,
  type TaskDiffResponse,
} from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import {
  translate,
  useI18n,
  type Locale,
  type TranslationKey,
  type TranslationParams,
} from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { isDisplayedWorkspace, mergeTaskUpdate, syncState } from '../../store/syncRuntime';
import { CompletedMerge } from './CompletedMerge';
import { feedbackState } from '../../utils/taskFeedback';
import { shortSha } from '../../utils/format';
import { useCopyFeedback } from '../common/CopyButton';
import { Switch } from '../common/Switch';
import { UnifiedDiffViewer, type UnifiedDiffLine } from '../common/UnifiedDiffViewer';
import { AdvisorDecision, decisionBlockerLabel } from './AdvisorDecision';
import { ExternalPrMergeGateCard } from './ExternalPrMergeGateCard';
import { TaskPrBadge } from './TaskPrBadge';

export interface MergePreviewSummary {
  headSha?: string;
  filesCount: number;
  canMerge: boolean;
  isMerged: boolean;
}

export type ShaBindingStatus = 'aligned' | 'stale' | 'missing' | 'optional' | 'pending';

/**
 * Computes exact SHA binding alignment for the MergeGate trust strip (`HEAD` vs `Verify`/`Review`).
 */
export function resolveShaBindingStatus(opts: {
  headSha?: string | null;
  boundSha?: string | null;
  backendAligned?: boolean;
  optional?: boolean;
}): ShaBindingStatus {
  const bound = opts.boundSha?.trim() || '';
  const head = opts.headSha?.trim() || '';
  if (!bound) {
    return opts.optional ? 'optional' : 'missing';
  }
  if (typeof opts.backendAligned === 'boolean') {
    return opts.backendAligned ? 'aligned' : 'stale';
  }
  if (head) {
    return bound === head ? 'aligned' : 'stale';
  }
  return 'pending';
}

const SHA_STATUS_STYLES: Record<
  ShaBindingStatus,
  { labelKey: TranslationKey; badgeClass: string; shaClass: string }
> = {
  aligned: {
    labelKey: 'board.merge.trustStrip.aligned',
    badgeClass: 'bg-emerald-500/[0.12] text-emerald-700 dark:text-emerald-400',
    shaClass: 'text-emerald-700 dark:text-emerald-300',
  },
  stale: {
    labelKey: 'board.merge.trustStrip.stale',
    badgeClass: 'bg-amber-500/[0.14] text-amber-800 dark:text-amber-300',
    shaClass: 'text-amber-800 dark:text-amber-300',
  },
  missing: {
    labelKey: 'board.merge.trustStrip.missing',
    badgeClass: 'bg-[var(--bg-elevated)] text-[var(--text-muted)]',
    shaClass: 'text-[var(--text-faint)]',
  },
  optional: {
    labelKey: 'board.merge.trustStrip.optional',
    badgeClass: 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]',
    shaClass: 'text-[var(--text-muted)]',
  },
  pending: {
    labelKey: 'board.merge.trustStrip.pending',
    badgeClass: 'bg-[var(--bg-elevated)] text-[var(--text-muted)]',
    shaClass: 'text-[var(--text-secondary)]',
  },
};

interface MergeGateCardProps {
  workspaceId: string;
  task: Task;
  mergeReceipt?: LocalMergeReceipt;
  onMerged?: (updatedTask: Task) => void;
  onPrExported?: (updatedTask: Task) => void;
  onExternalPrUpdated?: (updatedTask: Task) => void;
  onPreviewSummary?: (summary: MergePreviewSummary | null) => void;
  onOpenFeedback?: () => void;
  onOpenAdvisor?: (paneId?: string) => void;
  onOpenPolicy?: () => void;
  visible?: boolean;
  onDraftChange?: (dirty: boolean) => void;
  onDiffViewed?: (headSha: string | undefined) => void;
}

type DiffFileWithOptionalTruncated = Omit<TaskDiffFile, 'hunks'> & {
  truncated?: boolean;
  hunks: Array<{
    header: string;
    lines: UnifiedDiffLine[];
  }>;
};

type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string;

const MERGE_AUTHORITY_BADGE: Record<
  MergeAuthority,
  { labelKey: TranslationKey; className: string }
> = {
  human: {
    labelKey: 'board.merge.authority.human',
    className:
      'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)]',
  },
  advisor: {
    labelKey: 'board.merge.authority.advisor',
    className:
      'border-cyan-500/25 bg-cyan-500/[0.08] text-cyan-700 dark:text-cyan-300',
  },
  either: {
    labelKey: 'board.merge.authority.either',
    className:
      'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]',
  },
};

const STRATEGY_LABEL_KEYS: Record<MergeStrategy, TranslationKey> = {
  merge: 'board.merge.options.strategyShortMerge',
  'ff-only': 'board.merge.options.strategyShortFfOnly',
  squash: 'board.merge.options.strategyShortSquash',
};

function isBinaryInDiffStat(diffStat: string | undefined, filePath: string): boolean {
  if (!diffStat) return false;
  const lines = diffStat.split('\n');
  for (const line of lines) {
    if (line.includes(filePath) && /\|\s+Bin\b/.test(line)) {
      return true;
    }
  }
  return false;
}

function getFileStatusChip(
  rawStatus: string | undefined,
  isBinary: boolean,
  t: TranslateFn,
): { code: string; className: string; title: string } {
  if (isBinary) {
    return {
      code: 'BIN',
      className: 'bg-zinc-500/[0.12] text-zinc-600 dark:text-zinc-400',
      title: t('board.merge.fileStatus.binary'),
    };
  }
  const normalized = (rawStatus ?? 'M').trim().toLowerCase();
  if (normalized === 'a' || normalized === 'added' || normalized === 'untracked' || normalized === '?') {
    return {
      code: 'A',
      className: 'bg-emerald-500/[0.12] text-emerald-700 dark:text-emerald-400',
      title: t('board.merge.fileStatus.added'),
    };
  }
  if (normalized === 'd' || normalized === 'deleted') {
    return {
      code: 'D',
      className: 'bg-rose-500/[0.12] text-rose-700 dark:text-rose-400',
      title: t('board.merge.fileStatus.deleted'),
    };
  }
  if (normalized.startsWith('r') || normalized === 'renamed' || normalized === 'copied' || normalized.startsWith('c')) {
    return {
      code: 'R',
      className: 'bg-sky-500/[0.12] text-sky-700 dark:text-sky-400',
      title: t('board.merge.fileStatus.renamed'),
    };
  }
  return {
    code: 'M',
    className: 'bg-amber-500/[0.12] text-amber-800 dark:text-amber-400',
    title: t('board.merge.fileStatus.modified'),
  };
}

interface InlineFileDiffProps {
  filePath: string;
  diffResponse: TaskDiffResponse | null;
  diffFile: DiffFileWithOptionalTruncated | null;
  loading: boolean;
  error: string | null;
  wrapLines: boolean;
  onLoadFile?: () => void;
  onDiffViewed?: (headSha: string) => void;
  t: TranslateFn;
}

function InlineFileDiff({
  filePath,
  diffResponse,
  diffFile,
  loading,
  error,
  wrapLines,
  onLoadFile,
  onDiffViewed,
  t,
}: InlineFileDiffProps) {
  const isTruncated = Boolean(diffFile?.truncated || diffResponse?.truncated);
  useEffect(() => {
    if (diffFile && diffResponse?.headSha) onDiffViewed?.(diffResponse.headSha);
  }, [diffFile, diffResponse?.headSha, onDiffViewed]);

  return (
    <div
      data-testid="diff-viewer"
      data-diff-file={filePath}
      className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]"
    >
      {loading && !diffFile && (
        <div className="flex items-center gap-2 px-3 py-3 text-xs text-[var(--text-muted)] @[34rem]:px-5">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-fg)]" />
          <span>{t('board.merge.diff.loading')}</span>
        </div>
      )}

      {!loading && error && (
        <div className="px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300 @[34rem]:px-5">
          {t('board.merge.diff.loadFailed', { error })}
        </div>
      )}

      {isTruncated && (
        <div
          data-testid="diff-truncated-banner"
          className="flex items-center gap-1.5 border-b border-amber-500/20 bg-amber-500/[0.08] px-3 py-1.5 text-[0.6875rem] text-amber-800 dark:text-amber-200 @[34rem]:px-5"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
          <span>
            {diffResponse?.truncatedReason || t('board.merge.diff.truncatedFallback')}
          </span>
        </div>
      )}

      {!loading && !error && !diffFile && !onLoadFile && (
        <div className="px-5 py-3 text-xs text-[var(--text-muted)]">
          {t('board.merge.diff.noHunks')}
        </div>
      )}

      {!loading && onLoadFile && (
        <button type="button" onClick={onLoadFile} className="focus-ring mx-3 my-2 rounded-sm text-xs font-medium text-[var(--accent-fg)] hover:underline @[34rem]:mx-5">
          {t('board.merge.diff.loadFile')}
        </button>
      )}

      {diffFile && diffFile.isBinary && (
        <div className="px-5 py-3 text-xs italic text-[var(--text-muted)]">
          {t('board.merge.diff.binaryUnavailable')}
        </div>
      )}

      {diffFile && !diffFile.isBinary && diffFile.hunks.length === 0 && (
        <div className="px-5 py-3 text-xs text-[var(--text-muted)]">
          {diffFile.oldPath && diffFile.oldPath !== diffFile.path
            ? t('board.merge.diff.renamedNoChanges', { oldPath: diffFile.oldPath })
            : t('board.merge.diff.noTextChanges')}
        </div>
      )}

      {diffFile && !diffFile.isBinary && diffFile.hunks.length > 0 && (
        <UnifiedDiffViewer
          hunks={diffFile.hunks}
          fileKey={filePath}
          wrapLines={wrapLines}
        />
      )}
    </div>
  );
}

const EXACT_MERGE_WARNING_KEYS: Readonly<Record<string, TranslationKey>> = {
  'No new commits to merge onto target branch.': 'board.merge.warning.noCommits',
  'Task worktree has uncommitted changes.': 'board.merge.warning.worktreeDirty',
  'Main repository checkout has uncommitted changes.': 'board.merge.warning.mainRepoDirty',
  'Current HEAD SHA has not passed workspace verification.': 'board.merge.warning.unverified',
  'Current HEAD SHA does not have a matching review approval.': 'board.merge.warning.unreviewed',
  'Git merge already completed locally. Retry to save the task status and alert acknowledgements.':
    'board.merge.warning.pendingFinalization',
};

const SAME_BRANCH_WARNING_RE = /^Source branch \((.+)\) is identical to target branch \((.+)\)\.$/;
const POTENTIAL_CONFLICTS_WARNING_RE = /^Potential merge conflicts in: (.+)$/;
const CONFLICT_INDETERMINATE_WARNING_RE =
  /^Merge conflict pre-check is indeterminate \(Git >= 2\.38 required for merge-tree --write-tree\): (.+)\. Review diff carefully before merging\.$/;

export function localizeMergeWarning(warning: string, locale: Locale): string {
  const exactKey = EXACT_MERGE_WARNING_KEYS[warning];
  if (exactKey) {
    return translate(locale, exactKey);
  }
  const sameBranchMatch = SAME_BRANCH_WARNING_RE.exec(warning);
  if (sameBranchMatch) {
    return translate(locale, 'board.merge.warning.sameBranch', {
      source: sameBranchMatch[1]!,
      target: sameBranchMatch[2]!,
    });
  }
  const conflictsMatch = POTENTIAL_CONFLICTS_WARNING_RE.exec(warning);
  if (conflictsMatch) {
    return translate(locale, 'board.merge.warning.potentialConflicts', {
      files: conflictsMatch[1]!,
    });
  }
  const indeterminateMatch = CONFLICT_INDETERMINATE_WARNING_RE.exec(warning);
  if (indeterminateMatch) {
    return translate(locale, 'board.merge.warning.conflictIndeterminate', {
      detail: indeterminateMatch[1]!,
    });
  }
  return warning;
}

export function getMergeGateDisplayState(
  task: Pick<Task, 'status' | 'branchName' | 'mergedSha'>,
): {
  isUnbranchedInbox: boolean;
  isAlreadyMerged: boolean;
  shouldLoadPreview: boolean;
} {
  const isAlreadyMerged = Boolean(task.mergedSha);
  const isUnbranchedInbox = task.status === 'inbox' && !task.branchName && !isAlreadyMerged;
  return {
    isUnbranchedInbox,
    isAlreadyMerged,
    shouldLoadPreview: !isUnbranchedInbox && !isAlreadyMerged,
  };
}

export function MergeGateCard(props: MergeGateCardProps) {
  const { workspaceId, task, onExternalPrUpdated } = props;
  const pr = getTaskExternalPr(task);
  return pr ? (
    <ExternalPrMergeGateCard key={`${workspaceId}:${task.id}`} workspaceId={workspaceId} task={task} pr={pr} onUpdated={onExternalPrUpdated} />
  ) : <LocalMergeGateCard {...props} />;
}

function LocalMergeGateCard({
  workspaceId,
  task,
  mergeReceipt,
  onMerged,
  onPrExported,
  onPreviewSummary,
  onOpenFeedback,
  onOpenAdvisor,
  onOpenPolicy,
  visible = true,
  onDraftChange,
  onDiffViewed,
}: MergeGateCardProps) {
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const pushToast = useAppStore((s) => s.pushToast);

  const managed = !!orderId(task);
  const [rawPreview, setPreview] = useState<MergePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [rawPreviewError, setRawPreviewError] = useState<{
    taskId: string;
    workspaceId: string;
    message: string;
  } | null>(null);

  const [strategy, setStrategy] = useState<MergeStrategy>('merge');
  const [commitMessage, setCommitMessage] = useState('');
  const commitMessageDirtyRef = useRef(false);
  const [cleanupWorktree, setCleanupWorktree] = useState(true);
  const [unverifiedHead, setUnverifiedHead] = useState<string | null>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const filesRef = useRef<HTMLDivElement>(null);
  const approvalRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const revisionRef = useRef<HTMLDivElement>(null);
  const [lastRejection, setLastRejection] = useState<'revision' | 'tree'>();
  const footerRef = useRef<HTMLDivElement>(null);
  const [messageOpen, setMessageOpen] = useState(false);
  const [checksOpen, setChecksOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [merging, setMerging] = useState(false);

  useEffect(() => {
    if (confirmOpen) {
      cancelRef.current?.focus({ preventScroll: true });
      cancelRef.current?.parentElement?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [confirmOpen]);
  const [verifying, setVerifying] = useState(false);
  const [verifiedTaskOverride, setVerifiedTaskOverride] = useState<Task | null>(null);

  // Explicit human-only GitHub PR Export bypass state (strictly separate from Local Merge Gate)
  const [prPanelOpen, setPrPanelOpen] = useState(false);
  const [prPreview, setPrPreview] = useState<PrPreview | null>(null);
  const [prLoading, setPrLoading] = useState(false);
  const [prPreviewError, setPrPreviewError] = useState<string | null>(null);
  const [prRemote, setPrRemote] = useState('');
  const [prBase, setPrBase] = useState('');
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prDraft, setPrDraft] = useState(false);
  const [prExporting, setPrExporting] = useState(false);
  const [prExportError, setPrExportError] = useState<string | null>(null);
  const prPreviewSeqRef = useRef(0);
  const prTitleDirtyRef = useRef(false);
  const prBodyDirtyRef = useRef(false);

  const mountedRef = useRef(true);
  const currentTaskIdRef = useRef(task.id);
  currentTaskIdRef.current = task.id;
  const previewSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setVerifiedTaskOverride(null);
  }, [task.id, task.verifiedSha, task.reviewedSha, task.updatedAt]);

  // Never let a late Verify result revive a preview for a merged task,
  // whose worktree and source branch may already have been removed.
  const effectiveTask =
    !task.mergedSha && task.status !== 'done' && verifiedTaskOverride && verifiedTaskOverride.id === task.id &&
    verifiedTaskOverride.workspaceId === workspaceId && verifiedTaskOverride.updatedAt >= task.updatedAt
      ? verifiedTaskOverride : task;
  // Never pair a previous task's cached preview with the newly selected task's SHAs.
  const preview =
    !effectiveTask.mergedSha && rawPreview &&
    rawPreview.taskId === effectiveTask.id &&
    rawPreview.workspaceId === workspaceId
      ? rawPreview
      : null;
  const allowUnverified = preview !== null && unverifiedHead === preview.headSha;
  const previewError =
    rawPreviewError &&
    rawPreviewError.taskId === effectiveTask.id &&
    rawPreviewError.workspaceId === workspaceId
      ? rawPreviewError.message
      : null;

  // Inline diff viewer state
  const [wrapLines, setWrapLines] = useState(false);
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>({});
  const [fullDiff, setFullDiff] = useState<TaskDiffResponse | null>(null);
  const [fullDiffLoading, setFullDiffLoading] = useState(false);
  const [fullDiffError, setFullDiffError] = useState<string | null>(null);
  const [singleFileDiffs, setSingleFileDiffs] = useState<
    Record<
      string,
      {
        response: TaskDiffResponse | null;
        loading: boolean;
        error: string | null;
      }
    >
  >({});

  const { copied: copiedSha, copy: copySha } = useCopyFeedback(2000);

  const { isUnbranchedInbox, isAlreadyMerged, shouldLoadPreview } =
    getMergeGateDisplayState(effectiveTask);

  const resetDiffState = useCallback(() => {
    setExpandedFiles({});
    setFullDiff(null);
    setFullDiffLoading(false);
    setFullDiffError(null);
    setSingleFileDiffs({});
  }, []);

  useEffect(() => {
    setPreview(null);
    setRawPreviewError(null);
    setStrategy('merge');
    setCommitMessage('');
    setMessageOpen(false);
    setChecksOpen(false);
    setLastRejection(undefined);
    commitMessageDirtyRef.current = false;
    setCleanupWorktree(true);
    setUnverifiedHead(null);
    setConfirmOpen(false);
    setOptionsOpen(false);
    setVerifying(false);
    setPrPanelOpen(false);
    setPrPreview(null);
    setPrLoading(false);
    setPrPreviewError(null);
    setPrRemote('');
    setPrBase('');
    setPrTitle('');
    setPrBody('');
    setPrDraft(false);
    setPrExporting(false);
    setPrExportError(null);
    prPreviewSeqRef.current += 1;
    prTitleDirtyRef.current = false;
    prBodyDirtyRef.current = false;
    resetDiffState();
  }, [task.id, workspaceId, resetDiffState]);

  const loadPreview = useCallback(async () => {
    const seq = ++previewSeqRef.current;
    if (!shouldLoadPreview) {
      setPreview(null);
      setRawPreviewError(null);
      setConfirmOpen(false);
      setLoading(false);
      resetDiffState();
      onPreviewSummary?.(
        isAlreadyMerged
          ? { filesCount: 0, canMerge: false, isMerged: true }
          : null,
      );
      return;
    }
    setLoading(true);
    setPreview(null);
    setRawPreviewError(null);
    setConfirmOpen(false);
    resetDiffState();
    try {
      const { preview: data } = await apiClient.getMergePreview(workspaceId, task.id);
      if (!mountedRef.current || previewSeqRef.current !== seq) return;
      setPreview(data);
      setUnverifiedHead((allowed) => allowed === data.headSha ? allowed : null);
      if (data.pendingFinalizationStrategy) setStrategy(data.pendingFinalizationStrategy);
      if (!commitMessageDirtyRef.current) {
        const nextRecommended =
          data.recommendedCommitMessage?.trim() ||
          buildRecommendedMergeCommitMessage({
            sourceBranch: data.sourceBranch,
            taskTitle: task.title,
            taskSeq: task.seq,
            taskId: task.id,
          });
        setCommitMessage(nextRecommended);
      }
      onPreviewSummary?.({
        headSha: data.headSha,
        filesCount: data.filesChanged.length,
        canMerge: data.canMerge,
        isMerged: false,
      });
    } catch (err) {
      if (!mountedRef.current || previewSeqRef.current !== seq) return;
      setPreview(null);
      onPreviewSummary?.(null);
      setRawPreviewError({
        taskId: task.id,
        workspaceId,
        message:
          err instanceof ApiClientError
            ? err.message
            : err instanceof Error
              ? err.message
              : t('board.merge.error.previewLoad'),
      });
    } finally {
      if (mountedRef.current && previewSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [workspaceId, task.id, shouldLoadPreview, isAlreadyMerged, resetDiffState, onPreviewSummary, t]);

  const feedbackEntries = getTaskUserFeedback(task);
  const feedbackSyncKey = feedbackEntries
    .map((entry) => [
      entry.id,
      entry.kind,
      entry.status,
      entry.resolution?.headSha ?? '',
      entry.resolution?.resolvedAt ?? '',
      entry.resolution?.conclusion ?? '',
      entry.resolution?.evidence ?? '',
    ].join(':'))
    .join('|');

  const previousCandidate = useRef(task.currentHeadSha);
  useEffect(() => {
    previousCandidate.current = task.currentHeadSha;
    if (!visible) {
      previewSeqRef.current++;
      setConfirmOpen(false);
      setPrPanelOpen(false);
      return;
    }
    void loadPreview();
  }, [
    visible,
    loadPreview,
    task.verifiedSha,
    task.reviewedSha,
    task.lastVerifyResult?.id,
    task.lastReviewVerdict?.createdAt,
    task.lastReviewVerdict?.revisionId,
    getTaskReviewDecision(task)?.recordedAt,
    task.status,
    task.branchName,
    task.worktreePath,
    task.mergedSha,
    feedbackSyncKey,
  ]);

  useEffect(() => {
    if (!preview?.headSha) return;
    useAppStore.setState((state) => {
      const existing = state.tasks.find((item) => item.id === task.id);
      if (!existing || existing.currentHeadSha === preview.headSha) return {};
      return {
        tasks: state.tasks.map((item) =>
          item.id === task.id ? { ...item, currentHeadSha: preview.headSha } : item,
        ),
      };
    });
  }, [preview?.headSha, task.id]);

  useEffect(() => {
    if (visible && lastRejection && preview) {
      revisionRef.current?.focus({ preventScroll: true });
      revisionRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [visible, lastRejection, preview]);

  useEffect(() => {
    const changed = task.currentHeadSha && previousCandidate.current !== task.currentHeadSha;
    previousCandidate.current = task.currentHeadSha;
    // A new snapshot may report a commit without moving the card or changing
    // any verdict. Ignore our own preview being written back to the store.
    if (changed && visible && shouldLoadPreview && task.currentHeadSha !== preview?.headSha) {
      onDiffViewed?.(undefined);
      void loadPreview();
    }
  }, [task.currentHeadSha, visible, shouldLoadPreview, preview?.headSha, onDiffViewed, loadPreview]);

  const previewHead = preview?.headSha;
  const previewTarget = preview?.targetSha;
  const readPreviewDiff = useCallback(async (filePath?: string) => {
    const seq = previewSeqRef.current;
    const diff = await apiClient.getTaskDiff(workspaceId, task.id, filePath);
    if (!mountedRef.current || seq !== previewSeqRef.current) return null;
    if (diff.headSha !== previewHead || (diff.targetSha !== undefined && diff.targetSha !== previewTarget)) {
      pushToast({ title: t('board.merge.diff.revisionChanged'), tone: 'info' });
      void loadPreview();
      return null;
    }
    return diff;
  }, [workspaceId, task.id, previewHead, previewTarget, loadPreview, pushToast, t]);

  const ensureFullDiffLoaded = useCallback(async (): Promise<TaskDiffResponse | null> => {
    if (fullDiff) return fullDiff;
    if (fullDiffLoading) return null;
    const seq = previewSeqRef.current;
    setFullDiffLoading(true);
    setFullDiffError(null);
    try {
      const res = await readPreviewDiff();
      if (!res || seq !== previewSeqRef.current) return null;
      setFullDiff(res);
      return res;
    } catch (err) {
      if (!mountedRef.current || seq !== previewSeqRef.current) return null;
      const msg =
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : t('board.merge.error.taskDiffLoad');
      setFullDiffError(msg);
      return null;
    } finally {
      if (mountedRef.current && seq === previewSeqRef.current) setFullDiffLoading(false);
    }
  }, [fullDiff, fullDiffLoading, readPreviewDiff, t]);

  const loadSingleFileDiff = useCallback(
    async (filePath: string) => {
      const seq = previewSeqRef.current;
      setSingleFileDiffs((prev) => ({
        ...prev,
        [filePath]: { response: prev[filePath]?.response ?? null, loading: true, error: null },
      }));
      try {
        const res = await readPreviewDiff(filePath);
        if (!res || seq !== previewSeqRef.current) return;
        setSingleFileDiffs((prev) => ({
          ...prev,
          [filePath]: { response: res, loading: false, error: null },
        }));
      } catch (err) {
        if (!mountedRef.current || seq !== previewSeqRef.current) return;
        const msg =
          err instanceof ApiClientError
            ? err.message
            : err instanceof Error
              ? err.message
              : t('board.merge.error.fileDiffLoad');
        setSingleFileDiffs((prev) => ({
          ...prev,
          [filePath]: { response: null, loading: false, error: msg },
        }));
      }
    },
    [readPreviewDiff, t],
  );

  const handleToggleFileDiff = (filePath: string) => {
    const willExpand = !expandedFiles[filePath];
    setExpandedFiles((prev) => ({ ...prev, [filePath]: willExpand }));
    if (!willExpand) return;

    if (!fullDiff && !fullDiffLoading) {
      void ensureFullDiffLoaded().then((loaded) => {
        if (!loaded) return;
        const found = loaded.files.find(
          (df) => df.path === filePath || df.oldPath === filePath,
        );
        if (!found && loaded.truncated) {
          void loadSingleFileDiff(filePath);
        }
      });
    } else if (fullDiff) {
      const found = fullDiff.files.find(
        (df) => df.path === filePath || df.oldPath === filePath,
      );
      if (
        !found &&
        fullDiff.truncated &&
        !singleFileDiffs[filePath]?.loading &&
        !singleFileDiffs[filePath]?.response
      ) {
        void loadSingleFileDiff(filePath);
      }
    }
  };

  const handleToggleAllFiles = () => {
    if (!preview || preview.filesChanged.length === 0) return;
    const allExpanded = preview.filesChanged.every((f) => Boolean(expandedFiles[f.path]));
    if (allExpanded) {
      setExpandedFiles({});
      return;
    }
    const next: Record<string, boolean> = {};
    for (const f of preview.filesChanged) {
      next[f.path] = true;
    }
    setExpandedFiles(next);
    if (!fullDiff && !fullDiffLoading) {
      void ensureFullDiffLoaded();
    }
  };

  const recommendedCommitMessage = preview
    ? preview.recommendedCommitMessage?.trim() ||
      buildRecommendedMergeCommitMessage({
        sourceBranch: preview.sourceBranch,
        taskTitle: effectiveTask.title,
        taskSeq: effectiveTask.seq,
        taskId: effectiveTask.id,
      })
    : '';

  const isCommitMessageEdited =
    strategy !== 'ff-only' &&
    Boolean(recommendedCommitMessage) &&
    commitMessage !== recommendedCommitMessage;

  // Keep the editor alive when navigating to feedback. Returning to the
  // gate always fetches a fresh preview and never restores approval.
  const dirty = !effectiveTask.mergedSha && (
    (commitMessageDirtyRef.current && (!preview || commitMessage !== recommendedCommitMessage)) ||
    (prTitleDirtyRef.current && prTitle !== prPreview?.suggestedTitle) ||
    (prBodyDirtyRef.current && prBody !== prPreview?.suggestedBody)
  );
  useEffect(() => { onDraftChange?.(dirty); }, [dirty, onDraftChange]);

  const customCommitMessageCheck =
    strategy !== 'ff-only' && commitMessage.trim().length > 0
      ? normalizeCustomMergeCommitMessage(commitMessage)
      : null;

  const commitMessageError =
    customCommitMessageCheck && !customCommitMessageCheck.ok
      ? customCommitMessageCheck.error
      : null;

  const formatCommitMessageHintReasons = (reasons: MergeCommitMessageHintReason[]): string => {
    const keyMap: Record<MergeCommitMessageHintReason, TranslationKey> = {
      overlong: 'board.merge.commitMessage.reason.overlong',
      multiline: 'board.merge.commitMessage.reason.multiline',
      colloquial: 'board.merge.commitMessage.reason.colloquial',
    };
    return reasons
      .map((reason) => t(keyMap[reason]))
      .join(t('board.merge.commitMessage.reasonSeparator'));
  };

  const handleConfirmMerge = async () => {
    if (!preview || !confirmOpen || !approvalEnabled || commitMessageError) return;
    const seq = previewSeqRef.current;
    const target = syncState.workspaceTargetSeq;
    const resolvedCommitMessage =
      strategy === 'ff-only' || Boolean(preview.pendingFinalizationStrategy)
        ? undefined
        : customCommitMessageCheck && customCommitMessageCheck.ok
          ? customCommitMessageCheck.message
          : undefined;
    setMerging(true);
    try {
      const res = await apiClient.mergeTask(workspaceId, task.id, {
        expectedHeadSha: preview.headSha,
        expectedTargetBranch: preview.targetBranch,
        expectedTargetSha: preview.targetSha,
        strategy,
        commitMessage: resolvedCommitMessage,
        cleanupWorktree,
        allowUnverified: preview.verificationOptional ? undefined : allowUnverified,
        confirmHumanApproval: true,
      });
      if (syncState.workspaceTargetSeq !== target || currentTaskIdRef.current !== task.id) return;
      if (res.result.ok) {
        pushToast({
          title: t(res.recovered ? 'board.merge.receipt.recovered' : 'board.merge.toast.mergedTitle'),
          description: `${preview.sourceBranch} → ${res.result.targetBranch} @ ${shortSha(res.result.mergedSha || res.result.headSha)}`,
          tone: 'success',
        });
        setConfirmOpen(false);
        setOptionsOpen(false);
        onMerged?.(res.task);
      } else {
        pushToast({
          title: t('board.merge.toast.blockedTitle'),
          description: res.result.error || t('board.merge.toast.failedFallback'),
          tone: 'error',
        });
        if (mountedRef.current && seq === previewSeqRef.current) await loadPreview();
      }
    } catch (err) {
      if (syncState.workspaceTargetSeq !== target || currentTaskIdRef.current !== task.id) return;
      if (mountedRef.current && seq === previewSeqRef.current &&
          err instanceof ApiClientError && ['SHA_MISMATCH', 'TARGET_CHANGED', 'MERGE_TREE_CHANGED'].includes(err.code)) {
        setLastRejection(err.code === 'MERGE_TREE_CHANGED' ? 'tree' : 'revision');
        onDiffViewed?.(undefined);
      } else if (err instanceof ApiClientError && err.code === 'MERGE_RESULT_UNKNOWN') {
        pushToast({ title: t('board.merge.receipt.unknown'), tone: 'warning' });
      } else {
        pushToast({
          title: t('board.merge.toast.rejectedTitle'),
          description: err instanceof Error ? err.message : String(err),
          tone: 'error',
        });
      }
      if (mountedRef.current && seq === previewSeqRef.current) await loadPreview();
    } finally {
      setMerging(false);
    }
  };

  const handleRunVerify = async () => {
    if (!shouldLoadPreview || isAlreadyMerged || verifying || merging) return;
    const targetTaskId = task.id;
    setConfirmOpen(false);
    setVerifying(true);
    try {
      const target = syncState.workspaceTargetSeq;
      const seq = previewSeqRef.current;
      const res = await apiClient.verifyTask(workspaceId, targetTaskId);
      if (!mountedRef.current || target !== syncState.workspaceTargetSeq || res.task.id !== targetTaskId ||
          res.task.workspaceId !== workspaceId || currentTaskIdRef.current !== targetTaskId) return;
      const live = useAppStore.getState().tasks.find(item => item.workspaceId === workspaceId && item.id === targetTaskId);
      if (live?.mergedSha || (live && live.updatedAt > res.task.updatedAt)) return;
      useAppStore.setState(s => isDisplayedWorkspace(s, workspaceId) ? { tasks: mergeTaskUpdate(s.tasks, res.task) } : s);
      setVerifiedTaskOverride(res.task);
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
      if (seq === previewSeqRef.current) await loadPreview();
    } catch (err) {
      if (!mountedRef.current || currentTaskIdRef.current !== targetTaskId) return;
      pushToast({
        title: t('board.drawer.toast.verifyError'),
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      if (mountedRef.current && currentTaskIdRef.current === targetTaskId) {
        setVerifying(false);
      }
    }
  };

  const loadPrPreview = useCallback(
    async (opts?: { remote?: string; base?: string; preserveEdits?: boolean }) => {
      const seq = ++prPreviewSeqRef.current;
      const targetTaskId = task.id;
      const trimmedRemote = opts?.remote?.trim();
      const trimmedBase = opts?.base?.trim();
      const queryOpts =
        trimmedRemote || trimmedBase
          ? {
              ...(trimmedRemote ? { remote: trimmedRemote } : {}),
              ...(trimmedBase ? { base: trimmedBase } : {}),
            }
          : undefined;
      setPrLoading(true);
      setPrPreviewError(null);
      try {
        const res = await apiClient.getTaskPrPreview(workspaceId, targetTaskId, queryOpts);
        if (!mountedRef.current || seq !== prPreviewSeqRef.current || currentTaskIdRef.current !== targetTaskId) {
          return;
        }
        const data = res.preview;
        setPrPreview(data);
        if (!opts?.preserveEdits) {
          prTitleDirtyRef.current = false;
          prBodyDirtyRef.current = false;
          setPrRemote(data.defaultRemote ?? data.remotes[0]?.name ?? '');
          setPrBase(data.baseBranch);
          setPrTitle(data.suggestedTitle);
          setPrBody(data.suggestedBody);
          setPrDraft(
            data.existingPrDraft ?? (!data.canExport && data.canExportDraft),
          );
        } else {
          if (!prTitleDirtyRef.current) {
            setPrTitle(data.suggestedTitle);
          }
          if (!prBodyDirtyRef.current) {
            setPrBody(data.suggestedBody);
          }
        }
      } catch (err) {
        if (!mountedRef.current || seq !== prPreviewSeqRef.current || currentTaskIdRef.current !== targetTaskId) {
          return;
        }
        if (!opts?.preserveEdits) {
          setPrPreview(null);
        }
        setPrPreviewError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current && seq === prPreviewSeqRef.current) {
          setPrLoading(false);
        }
      }
    },
    [task.id, workspaceId],
  );

  const handleTogglePrPanel = () => {
    const nextOpen = !prPanelOpen;
    setPrPanelOpen(nextOpen);
    setPrExportError(null);
    if (nextOpen) {
      setConfirmOpen(false);
      setMessageOpen(false);
      setOptionsOpen(false);
      void loadPrPreview(prPreview ? { remote: prRemote, base: prBase, preserveEdits: true } : undefined);
    }
  };

  const handleConfirmExportPr = async () => {
    if (!prPreview || prLoading || prExporting) return;
    const targetTaskId = task.id;
    setPrExporting(true);
    setPrExportError(null);
    try {
      const res = await apiClient.exportTaskPr(workspaceId, targetTaskId, {
        expectedHeadSha: prPreview.headSha,
        ...(prRemote.trim() ? { remote: prRemote.trim() } : {}),
        ...(prBase.trim() ? { baseBranch: prBase.trim() } : {}),
        ...(prTitle.trim() ? { title: prTitle.trim() } : {}),
        body: prBody,
        draft: prDraft,
        confirmHumanApproval: true,
      });
      if (!mountedRef.current) return;
      useAppStore.setState((s) => ({
        tasks: s.tasks.map((item) => (item.id === res.task.id ? res.task : item)),
      }));
      if (currentTaskIdRef.current !== targetTaskId) return;
      setVerifiedTaskOverride(res.task);
      prTitleDirtyRef.current = false;
      prBodyDirtyRef.current = false;
      onPrExported?.(res.task);
      pushToast({
        title: res.result.alreadyExisted
          ? t('board.pr.toast.syncedTitle')
          : t('board.pr.toast.createdTitle'),
        description: res.result.prUrl ?? `${res.result.remote}/${res.result.baseBranch}`,
        tone: 'success',
      });
      await loadPrPreview({ remote: prRemote, base: prBase, preserveEdits: true });
    } catch (err) {
      if (!mountedRef.current || currentTaskIdRef.current !== targetTaskId) return;
      const msg = err instanceof Error ? err.message : String(err);
      setPrExportError(msg);
      pushToast({
        title: t('board.pr.toast.failedTitle'),
        description: msg,
        tone: 'error',
      });
    } finally {
      if (mountedRef.current && currentTaskIdRef.current === targetTaskId) {
        setPrExporting(false);
      }
    }
  };

  const canConfirmPrExport = Boolean(
    prPreview &&
      !prPreviewError &&
      prPreview.ghStatusCode === 'ready' &&
      prRemote.trim().length > 0 &&
      prBase.trim().length > 0 &&
      (prDraft ? prPreview.canExportDraft : prPreview.canExport),
  );

  const effectiveMergeAuthority: MergeAuthority =
    preview?.mergeAuthority ?? activeWorkspace?.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
  const authorityMeta =
    MERGE_AUTHORITY_BADGE[effectiveMergeAuthority] ?? MERGE_AUTHORITY_BADGE.human;
  const authorityLabel = t(authorityMeta.labelKey);

  const totalInsertions = preview
    ? preview.filesChanged.reduce((sum, f) => sum + f.insertions, 0)
    : 0;
  const totalDeletions = preview
    ? preview.filesChanged.reduce((sum, f) => sum + f.deletions, 0)
    : 0;

  const advisorOnlyAuthority = effectiveMergeAuthority === 'advisor';
  const advisor = activeWorkspace?.id === workspaceId ? activeWorkspace.panes.find(p => p.role === 'advisor') : undefined;
  const pendingFinalization = Boolean(preview?.pendingFinalizationStrategy);
  const hasHardMergeBlocker = preview && !pendingFinalization
    ? preview.sourceBranch === preview.targetBranch ||
      preview.aheadCount <= 0 ||
      (strategy === 'ff-only' && !preview.canFastForward) ||
      preview.hasMainRepoChanges ||
      preview.hasWorktreeChanges ||
      preview.conflictFiles.length > 0
    : !preview;
  const adaptivePreview = Boolean(preview && preview.reviewMode === 'adaptive');
  const adaptiveBlockerCodes = new Set((preview?.mergeBlockers ?? []).map((blocker) => blocker.code));
  const knownFeedbackHead = preview?.headSha ?? task.currentHeadSha;
  const pendingIds = new Set(feedbackEntries.filter(entry =>
    entry.kind === 'requirement' && feedbackState(entry, knownFeedbackHead) !== 'resolved').map(entry => entry.id));
  feedbackEntries.sort((a, b) => Number(pendingIds.has(b.id)) - Number(pendingIds.has(a.id)));
  const previewFeedbackBlockers = (preview?.mergeBlockers ?? []).filter(
    (blocker) => blocker.code === UNRESOLVED_USER_REQUIREMENT_CODE,
  );
  const liveFeedbackBlockers = evaluateUserFeedbackGate(task, knownFeedbackHead);
  // The same blocker also arrives as a plain warning. Render it once from
  // the structured data, keeping unrelated Git warnings intact.
  const described = new Set((preview?.mergeBlockers ?? [])
    .filter(blocker => adaptivePreview || blocker.code === UNRESOLVED_USER_REQUIREMENT_CODE)
    .map(blocker => blocker.message));
  const warnings = preview?.warnings.filter(message => !described.has(message)) ?? [];
  const otherBlockers = (preview?.mergeBlockers ?? []).filter(b => b.code !== UNRESOLVED_USER_REQUIREMENT_CODE);
  const feedbackBlocked = liveFeedbackBlockers.length > 0 || previewFeedbackBlockers.length > 0;
  const adaptiveVerificationBlocked =
    adaptivePreview && (preview?.mergeBlockers ?? []).some((blocker) => blocker.code.startsWith('VERIFICATION_'));
  const adaptiveReviewBlocked =
    adaptivePreview && (preview?.mergeBlockers ?? []).some((blocker) =>
      blocker.code === 'BLOCKING_REVIEW_VERDICT' ||
      blocker.code === 'ESCALATION_UNRESOLVED' ||
      blocker.code.startsWith('REVIEW_'),
    );
  const adaptiveDecisionMissing = Boolean(
    adaptivePreview &&
    (
      !preview?.reviewDecision ||
      preview.decisionMatchesHead !== true ||
      adaptiveBlockerCodes.has('REVIEW_DECISION_MISSING') ||
      adaptiveBlockerCodes.has('REVIEW_DECISION_STALE') ||
      adaptiveBlockerCodes.has('TARGET_CHANGED') ||
      adaptiveBlockerCodes.has('TARGET_SNAPSHOT_MISSING')
    ),
  );
  const adaptiveRequirementsPending = Boolean(
    adaptivePreview &&
    [
      'REVIEW_REQUIRED',
      'REVIEW_PANES_UNAVAILABLE',
      'BLOCKING_REVIEW_VERDICT',
      'ESCALATION_UNRESOLVED',
      'REVIEW_CONSTRAINT_VIOLATION',
      'VERIFICATION_REQUIRED',
      'VERIFICATION_FAILED',
      'VERIFICATION_STALE',
      'VERIFICATION_POLICY_CHANGED',
      'VERIFICATION_CONFIG_MISSING',
      'VERIFICATION_CONSTRAINT_VIOLATION',
    ].some((code) => adaptiveBlockerCodes.has(code)),
  );
  const adaptiveDecisionWaived = Boolean(
    adaptivePreview &&
    !adaptiveDecisionMissing &&
    !adaptiveRequirementsPending &&
    (preview?.reviewWaived || preview?.verificationWaived),
  );
  const adaptiveDecisionSatisfied = Boolean(
    adaptivePreview &&
    !adaptiveDecisionMissing &&
    !adaptiveRequirementsPending &&
    !adaptiveDecisionWaived,
  );
  const adaptiveDecisionState = adaptiveDecisionMissing
    ? 'missing'
    : adaptiveRequirementsPending
      ? 'pending'
      : adaptiveDecisionWaived
        ? 'waived'
        : adaptiveDecisionSatisfied
          ? 'satisfied'
          : 'pending';
  const adaptiveDecisionPillKey =
    adaptiveDecisionState === 'missing'
      ? 'board.merge.pill.decisionMissing'
      : adaptiveDecisionState === 'pending'
        ? 'board.merge.pill.decisionPending'
        : adaptiveDecisionState === 'waived'
          ? 'board.merge.pill.decisionWaived'
          : 'board.merge.pill.decisionSatisfied';
  const adaptiveDecisionPillClass =
    adaptiveDecisionState === 'satisfied'
      ? 'bg-emerald-500/[0.08] text-emerald-700 dark:text-emerald-400'
      : adaptiveDecisionState === 'waived'
        ? 'bg-sky-500/[0.10] text-sky-700 dark:text-sky-300'
        : 'bg-amber-500/[0.10] text-amber-800 dark:text-amber-300';
  const adaptiveBlocked = adaptivePreview && otherBlockers.length > 0;
  const needsVerificationOverride = !managed && preview && !pendingFinalization && preview.reviewMode !== 'adaptive'
    ? !preview.verificationOptional && !preview.shaMatchesVerification
    : false;
  const canApproveMerge = preview
    ? !advisorOnlyAuthority &&
      !hasHardMergeBlocker &&
      !adaptiveBlocked &&
      !feedbackBlocked &&
      (preview.canMerge
        ? !needsVerificationOverride || allowUnverified
        : needsVerificationOverride && allowUnverified)
    : false;
  const mergeBlockerReason: string | null = (() => {
    if (!preview || canApproveMerge) return null;
    if (advisorOnlyAuthority) return t('board.merge.disabledAdvisorOnlyTitle');
    if (!pendingFinalization) {
      if (preview.sourceBranch === preview.targetBranch) {
        return t('board.merge.blocker.sameBranch');
      }
      if (preview.aheadCount <= 0) {
        return t('board.merge.blocker.noCommits');
      }
      if (preview.conflictFiles.length > 0) {
        return t('board.merge.blocker.conflicts', { count: preview.conflictFiles.length });
      }
      if (preview.hasWorktreeChanges) {
        return t('board.merge.blocker.worktreeDirty');
      }
      if (preview.hasMainRepoChanges) {
        return t('board.merge.blocker.mainDirty');
      }
      if (strategy === 'ff-only' && !preview.canFastForward) return t('board.merge.blocker.fastForward');
      if (feedbackBlocked) {
        return t('board.merge.feedback.blocked');
      }
      if (managed && otherBlockers.some(b => b.code.startsWith('ORDER_'))) return t('order.mergeBlocked');
      if (adaptiveBlocked) {
        return otherBlockers[0] ? decisionBlockerLabel(otherBlockers[0], t) : t('board.merge.blocker.generic');
      }
      if (needsVerificationOverride && !allowUnverified) {
        return t('board.merge.blocker.unverified');
      }
    }
    return (
      (preview.warnings[0] ? localizeMergeWarning(preview.warnings[0], locale) : null) ||
      t('board.merge.blocker.generic')
    );
  })();
  const approvalEnabled = canApproveMerge && !loading && !verifying && !merging;
  const isCleanTree = preview
    ? !preview.hasWorktreeChanges &&
      !preview.hasMainRepoChanges &&
      !preview.conflictCheckIndeterminate &&
      preview.conflictFiles.length === 0
    : false;
  const allFilesExpanded = preview
    ? preview.filesChanged.length > 0 &&
      preview.filesChanged.every((f) => Boolean(expandedFiles[f.path]))
    : false;

  if (isAlreadyMerged && mergeReceipt && mergeReceipt.taskId === task.id && mergeReceipt.mergedSha === task.mergedSha) {
    return <CompletedMerge task={task} receipt={mergeReceipt} onOpenFeedback={onOpenFeedback} />;
  }

  const trustHeadSha = preview?.headSha ?? '';
  const verifyStatus = resolveShaBindingStatus({
    headSha: trustHeadSha,
    boundSha: preview?.verificationOptional && !adaptivePreview && !preview.shaMatchesVerification
      ? undefined : effectiveTask.verifiedSha,
    backendAligned: preview
      ? adaptivePreview
        ? preview.verificationWaived
          ? undefined
          : preview.verificationSatisfied
        : preview.shaMatchesVerification
      : undefined,
    optional: adaptivePreview ? preview?.verificationWaived : preview?.verificationOptional,
  });
  const reviewStatus = resolveShaBindingStatus({
    headSha: trustHeadSha,
    boundSha: effectiveTask.reviewedSha,
    backendAligned: preview
      ? adaptivePreview
        ? preview.reviewWaived && !adaptiveReviewBlocked
          ? undefined
          : preview.reviewSatisfied
        : preview.shaMatchesReview
      : undefined,
  });
  const verifyStyle: (typeof SHA_STATUS_STYLES)[ShaBindingStatus] =
    adaptivePreview && preview?.verificationWaived
      ? { ...SHA_STATUS_STYLES.optional, labelKey: 'board.merge.trustStrip.waived' }
      : SHA_STATUS_STYLES[verifyStatus];
  const adaptiveReviewWaivedAccepted = Boolean(
    adaptivePreview && preview?.reviewWaived && !adaptiveReviewBlocked,
  );
  const reviewStyle: (typeof SHA_STATUS_STYLES)[ShaBindingStatus] =
    adaptiveReviewWaivedAccepted
      ? { ...SHA_STATUS_STYLES.optional, labelKey: 'board.merge.trustStrip.waived' }
      : adaptivePreview && preview?.reviewSatisfied
        ? SHA_STATUS_STYLES.aligned
        : SHA_STATUS_STYLES[reviewStatus];

  return (
    <section
      data-testid="merge-gate-card"
      className="merge-gate-viewport flex h-full min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
    >
      {/* Fixed Gate Summary Header outside the diff scroll container so sticky file headers never overlap */}
      <div
        data-testid="merge-gate-header"
        className="merge-gate-summary max-h-[38%] shrink-0 space-y-1.5 overflow-y-auto overscroll-contain border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 @[34rem]:px-5 @[34rem]:py-2.5"
      >
        {/* Row 1: Branch Arrow + Ahead/Behind + Copyable SHA + Refresh | Policy Tags */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {preview ? (
              <>
                <div className="flex min-w-0 items-center gap-1.5 text-xs">
                  <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--accent-fg)]" />
                  <code title={preview.sourceBranch} className="font-mono-code max-w-[200px] truncate font-semibold text-[var(--text-primary)]">
                    {preview.sourceBranch}
                  </code>
                  <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-faint)]" />
                  <code title={preview.targetBranch} className="font-mono-code max-w-[140px] truncate font-semibold text-[var(--accent-fg)]">
                    {preview.targetBranch}
                  </code>
                </div>

                <span className="font-mono-code tabular-nums text-[0.6875rem] text-[var(--text-muted)]">
                  +{preview.aheadCount} / -{preview.behindCount}
                </span>

                <button
                  type="button"
                  onClick={() => void copySha(preview.headSha)}
                  title={t('board.merge.copyHeadShaTitle', { sha: preview.headSha })}
                  className={`focus-ring font-mono-code inline-flex h-6 items-center gap-1 rounded border px-1.5 text-[0.6875rem] font-medium transition ${
                    copiedSha
                      ? 'border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--border-default)]'
                  }`}
                >
                  <span data-testid="merge-head-sha" className="tabular-nums">
                    {shortSha(preview.headSha)}
                  </span>
                  {copiedSha ? (
                    <span className="inline-flex items-center gap-0.5 text-[0.65625rem] font-sans font-medium text-emerald-700 dark:text-emerald-400">
                      <Check className="h-3 w-3" />
                      <span>{t('copyBtn.copied')}</span>
                    </span>
                  ) : (
                    <Copy className="h-2.5 w-2.5 text-[var(--text-muted)]" />
                  )}
                </button>
              </>
            ) : (
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <GitMerge className="h-3.5 w-3.5 text-[var(--accent-fg)]" />
                <span>{t('board.merge.title')}</span>
              </div>
            )}

            {shouldLoadPreview && (
              <button
                type="button"
                data-testid="refresh-merge-preview"
                onClick={() => {
                  onDiffViewed?.(undefined);
                  void loadPreview();
                }}
                disabled={loading || verifying || merging}
                title={t('board.merge.refreshTitle')}
                aria-label={t('board.merge.refreshTitle')}
                className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[0.65625rem] font-medium text-[var(--text-muted)]">
              <Lock className="h-2.5 w-2.5" />
              <span>{t('board.merge.localOnly')}</span>
            </span>
            <span
              data-testid="merge-authority-badge"
              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[0.65625rem] font-medium ${authorityMeta.className}`}
              title={t('board.merge.authorityTitle', { authority: authorityLabel })}
            >
              {effectiveMergeAuthority === 'advisor' && <Sparkles className="h-2.5 w-2.5" />}
              <span>{authorityLabel}</span>
            </span>
          </div>
        </div>

        {preview && !effectiveTask.mergedSha && (
          <div className="merge-gate-jumps hidden flex-wrap items-center gap-3 text-xs text-[var(--accent-fg)]">
            {preview.filesChanged.length > 0 && (
              <button type="button" data-testid="merge-jump-files" className="focus-ring min-h-7 rounded-sm hover:underline"
                onClick={() => {
                  filesRef.current?.focus({ preventScroll: true });
                  filesRef.current?.scrollIntoView?.({ block: 'start' });
                }}>
                {t('board.merge.jumpFiles', { count: preview.filesChanged.length })}
              </button>
            )}
            <button type="button" data-testid="merge-jump-actions" className="focus-ring min-h-7 rounded-sm hover:underline"
              onClick={() => {
                footerRef.current?.focus({ preventScroll: true });
                footerRef.current?.scrollIntoView?.({ block: 'start' });
              }}>
              {t('board.merge.actions')}
            </button>
          </div>
        )}

        {/* Keep the verdicts visible. Exact commit bindings are one disclosure away. */}
        {!isAlreadyMerged && <>
        <div className="flex flex-wrap items-start justify-between gap-1.5">
          <button
            type="button"
            data-testid="merge-checks-toggle"
            aria-expanded={checksOpen}
            onClick={() => setChecksOpen(open => !open)}
            className="focus-ring inline-flex min-h-6 min-w-0 flex-1 basis-48 items-center gap-1.5 rounded-md text-left text-[0.6875rem] text-[var(--text-muted)] pointer-coarse:min-h-9"
          >
            <ChevronDown aria-hidden="true" className={`size-3 shrink-0 ${checksOpen ? '' : '-rotate-90'}`} />
            <span className={preview ? 'sr-only' : undefined}>{t('board.merge.trustStrip.ariaLabel')}</span>
            {shouldLoadPreview && preview && (
              <span className="flex flex-wrap items-center gap-1.5 text-[0.6875rem]">
                {preview.reviewMode === 'adaptive' && (
                  <span
                    data-testid="merge-adaptive-decision-pill"
                    data-state={adaptiveDecisionState}
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ${adaptiveDecisionPillClass}`}
                  >
                    <Compass className="h-3 w-3" />
                    <span>{t(adaptiveDecisionPillKey)}</span>
                  </span>
                )}
                {adaptivePreview ? (
                  preview.verificationWaived ? (
                    <span
                      data-testid="merge-verify-optional-badge"
                      className="inline-flex items-center gap-1 rounded-full bg-emerald-500/[0.08] px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-400"
                    >
                      <ShieldCheck className="h-3 w-3" />
                      <span>{t('board.merge.pill.waived')}</span>
                    </span>
                  ) : preview.verificationSatisfied ? (
                    <span
                      data-testid="merge-verify-optional-badge"
                      className="inline-flex items-center gap-1 rounded-full bg-emerald-500/[0.08] px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-400"
                    >
                      <ShieldCheck className="h-3 w-3" />
                      <span>{t('board.merge.pill.verified')}</span>
                    </span>
                  ) : (
                    <span
                      data-testid="merge-verify-blocked-badge"
                      className="inline-flex items-center gap-1 rounded-full bg-amber-500/[0.10] px-2 py-0.5 font-medium text-amber-800 dark:text-amber-300"
                    >
                      <AlertTriangle className="h-3 w-3" />
                      <span>
                        {adaptiveVerificationBlocked
                          ? t('board.merge.pill.verifyBlocked')
                          : t('board.merge.pill.unverified')}
                      </span>
                    </span>
                  )
                ) : preview.verificationWaived ? (
                  <span
                    data-testid="merge-verify-optional-badge"
                    className="inline-flex items-center gap-1 rounded-full bg-emerald-500/[0.08] px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-400"
                  >
                    <ShieldCheck className="h-3 w-3" />
                    <span>{t('board.merge.pill.waived')}</span>
                  </span>
                ) : preview.verificationOptional ? (
                  <span
                    data-testid="merge-verify-optional-badge"
                    className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 font-medium text-[var(--text-secondary)]"
                  >
                    <Info className="h-3 w-3" />
                    <span>{t('board.merge.pill.noVerifyScripts')}</span>
                  </span>
                ) : preview.shaMatchesVerification ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/[0.08] px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-400">
                    <ShieldCheck className="h-3 w-3" />
                    <span>{t('board.merge.pill.verified')}</span>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/[0.10] px-2 py-0.5 font-medium text-amber-800 dark:text-amber-300">
                    <AlertTriangle className="h-3 w-3" />
                    <span>{t('board.merge.pill.unverified')}</span>
                  </span>
                )}

                {adaptivePreview ? (
                  preview.reviewWaived && !adaptiveReviewBlocked ? (
                    <span
                      data-testid="merge-review-waived-badge"
                      className="inline-flex items-center gap-1 rounded-full bg-sky-500/[0.10] px-2 py-0.5 font-medium text-sky-700 dark:text-sky-300"
                    >
                      <ShieldCheck className="h-3 w-3" />
                      <span>{t('board.merge.pill.reviewWaived')}</span>
                    </span>
                  ) : preview.reviewSatisfied ? (
                    <span
                      data-testid="merge-review-satisfied-badge"
                      className="inline-flex items-center gap-1 rounded-full bg-emerald-500/[0.08] px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-400"
                    >
                      <CheckCircle2 className="h-3 w-3" />
                      <span>{t('board.merge.pill.reviewed')}</span>
                    </span>
                  ) : (
                    <span
                      data-testid="merge-review-pending-badge"
                      className="inline-flex items-center gap-1 rounded-full bg-amber-500/[0.10] px-2 py-0.5 font-medium text-amber-800 dark:text-amber-300"
                    >
                      <AlertTriangle className="h-3 w-3" />
                      <span>{t('board.merge.pill.reviewPending')}</span>
                    </span>
                  )
                ) : (
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ${
                      preview.shaMatchesReview
                        ? 'bg-emerald-500/[0.08] text-emerald-700 dark:text-emerald-400'
                        : 'bg-[var(--bg-elevated)] text-[var(--text-muted)]'
                    }`}
                  >
                    {preview.shaMatchesReview ? <CheckCircle2 className="h-3 w-3" /> : <Info className="h-3 w-3" />}
                    <span data-testid="merge-review-status">
                      {t(preview.shaMatchesReview ? 'board.merge.pill.reviewed'
                        : reviewStatus === 'stale' ? 'board.merge.pill.reviewNotShaBound' : 'board.merge.pill.reviewPending')}
                    </span>
                  </span>
                )}

                {isCleanTree ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/[0.08] px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-400">
                    <Check className="h-3 w-3" />
                    <span>{t('board.merge.pill.cleanTree')}</span>
                  </span>
                ) : (
                  <>
                    {preview.conflictCheckIndeterminate && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/[0.10] px-2 py-0.5 font-medium text-rose-700 dark:text-rose-300">
                        <ShieldAlert className="h-3 w-3" />
                        <span>{t('board.merge.pill.conflictIndeterminate')}</span>
                      </span>
                    )}
                    {(preview.hasWorktreeChanges || preview.hasMainRepoChanges) && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/[0.10] px-2 py-0.5 font-medium text-rose-700 dark:text-rose-300">
                        <XCircle className="h-3 w-3" />
                        <span>
                          {preview.hasMainRepoChanges
                            ? t('board.merge.pill.mainRepoDirty')
                            : t('board.merge.pill.worktreeDirty')}
                        </span>
                      </span>
                    )}
                    {preview.conflictFiles.length > 0 && (
                      <span className="tabular-nums inline-flex items-center gap-1 rounded-full bg-rose-500/[0.10] px-2 py-0.5 font-medium text-rose-700 dark:text-rose-300">
                        <AlertTriangle className="h-3 w-3" />
                        <span>
                          {t('board.merge.pill.conflicts', { count: preview.conflictFiles.length })}
                        </span>
                      </span>
                    )}
                  </>
                )}
              </span>
            )}
          </button>
          {!managed && shouldLoadPreview && !isAlreadyMerged && (
            <button
              type="button"
              data-testid="merge-run-verify-btn"
              disabled={verifying || merging}
              onClick={() => void handleRunVerify()}
              title={t('board.merge.trustStrip.runVerifyTitle')}
              className="focus-ring inline-flex min-h-6 shrink-0 cursor-pointer pointer-coarse:min-h-9 items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {verifying ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : (
                <Play className="h-3 w-3 text-[var(--accent-fg)]" aria-hidden="true" />
              )}
              <span>
                {verifying ? t('board.drawer.action.verifying') : t('board.drawer.action.runVerify')}
              </span>
            </button>
          )}
        </div>
        <div
          data-testid="merge-sha-trust-strip"
          aria-label={t('board.merge.trustStrip.ariaLabel')}
          hidden={!checksOpen}
          className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)]/70 px-2.5 py-1.5 text-[0.6875rem]"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <div
              data-testid="merge-trust-head"
              title={trustHeadSha || undefined}
              className="inline-flex items-center gap-1.5"
            >
              <span className="font-medium text-[var(--text-muted)]">
                {t('board.merge.trustStrip.head')}
              </span>
              <code className="font-mono-code tabular-nums font-semibold text-[var(--text-primary)]">
                {trustHeadSha ? shortSha(trustHeadSha) : '—'}
              </code>
            </div>

            <div
              data-testid="merge-trust-verify"
              data-status={verifyStatus}
              title={effectiveTask.verifiedSha || undefined}
              className="inline-flex items-center gap-1.5"
            >
              <span className="font-medium text-[var(--text-muted)]">
                {t('board.merge.trustStrip.verify')}
              </span>
              <code className={`font-mono-code tabular-nums font-semibold ${verifyStyle.shaClass}`}>
                {effectiveTask.verifiedSha ? shortSha(effectiveTask.verifiedSha) : '—'}
              </code>
              <span className={`rounded px-1.5 py-0.5 text-[0.625rem] font-medium ${verifyStyle.badgeClass}`}>
                {t(verifyStyle.labelKey)}
              </span>
            </div>

            <div
              data-testid="merge-trust-review"
              data-status={reviewStatus}
              title={effectiveTask.reviewedSha || undefined}
              className="inline-flex items-center gap-1.5"
            >
              <span className="font-medium text-[var(--text-muted)]">
                {t('board.merge.trustStrip.review')}
              </span>
              <code className={`font-mono-code tabular-nums font-semibold ${reviewStyle.shaClass}`}>
                {effectiveTask.reviewedSha ? shortSha(effectiveTask.reviewedSha) : '—'}
              </code>
              <span className={`rounded px-1.5 py-0.5 text-[0.625rem] font-medium ${reviewStyle.badgeClass}`}>
                {t(reviewStyle.labelKey)}
              </span>
            </div>
          </div>
        </div>
        </>}
      </div>

      {/* Independent Scrollable Content Area (per-file sticky headers stay strictly below the fixed header) */}
      <div data-testid="merge-gate-scroll-body" className="merge-gate-changes min-h-[min(36%,14rem)] flex-1 overflow-y-auto overscroll-contain">
        {isUnbranchedInbox && (
          <div
            data-testid="merge-gate-inbox-guidance"
            className="mx-3 my-3.5 flex items-start gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3.5 py-3 text-xs text-[var(--text-secondary)] @[34rem]:mx-5 @[34rem]:my-4 @[34rem]:px-4 @[34rem]:py-3.5"
          >
            <GitBranch className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-fg)]" />
            <div className="space-y-1">
              <div className="font-medium text-[var(--text-primary)]">
                {t('board.merge.inbox.title')}
              </div>
              <p className="text-[0.71875rem] leading-relaxed text-[var(--text-muted)]">
                {t('board.merge.inbox.desc')}
              </p>
            </div>
          </div>
        )}

        {isAlreadyMerged && task.mergedSha && (
          <div
            data-testid="merge-gate-merged-banner"
            className="mx-3 my-3.5 flex items-center gap-2.5 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.08] px-3.5 py-3 text-xs text-emerald-800 dark:text-emerald-300 @[34rem]:mx-5 @[34rem]:my-4 @[34rem]:px-4"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
            <span>
              {t('board.merge.alreadyMergedPrefix')}
              <code className="font-mono-code font-semibold">{shortSha(task.mergedSha)}</code>
              {t('board.merge.alreadyMergedSuffix')}
            </span>
          </div>
        )}

        {lastRejection && preview && (
          <div role="alert" tabIndex={-1} ref={revisionRef} data-testid="merge-revision-changed"
            className="focus-ring-inset border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-amber-800 @[34rem]:px-5 dark:text-amber-300">
            {lastRejection === 'tree' ? t('board.merge.treeRejected') : t('board.merge.revisionRejected', { sha: shortSha(preview.headSha) })}
          </div>
        )}

        {shouldLoadPreview && loading && !preview && (
          <div className="flex items-center gap-2 px-3 py-8 text-xs text-[var(--text-muted)] @[34rem]:px-5">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--accent-fg)]" />
            <span>{t('board.merge.loadingPreview')}</span>
          </div>
        )}

        {shouldLoadPreview && previewError && (
          <div className="mx-3 my-3.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3.5 py-3 text-xs [overflow-wrap:anywhere] text-[var(--text-secondary)] @[34rem]:mx-5 @[34rem]:my-4 @[34rem]:px-4">
            {previewError}
          </div>
        )}

        {shouldLoadPreview && preview && (
          <div>
            {/* Conditional Full Warning Callouts (ONLY when blocked / dirty / indeterminate / advisor-only) */}
            {(preview.conflictCheckIndeterminate ||
              warnings.length > 0 || adaptivePreview ||
              preview.conflictFiles.length > 0 ||
              feedbackBlocked ||
              feedbackEntries.length > 0 ||
              (!task.mergedSha && advisorOnlyAuthority)) && (
              <div className="space-y-2 border-b border-[var(--border-subtle)] px-3 py-2.5 @[34rem]:px-5 @[34rem]:py-3">
                {preview.conflictCheckIndeterminate && (
                  <div
                    data-testid="merge-conflict-indeterminate"
                    className="flex items-start gap-2 rounded-md border border-rose-500/30 bg-rose-500/[0.08] px-3 py-2 text-xs text-rose-700 dark:text-rose-200"
                  >
                    <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-500" />
                    <div className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
                      <div className="font-semibold">
                        {t('board.merge.indeterminate.title')}
                      </div>
                      <p className="text-[0.71875rem] leading-relaxed">
                        {preview.conflictCheckError || t('board.merge.indeterminate.fallback')}
                      </p>
                    </div>
                  </div>
                )}

                {(feedbackEntries.length > 0 || feedbackBlocked) && (
                  <section
                    data-testid="merge-feedback-gate"
                    className={`rounded-md border px-3 py-2 text-xs [overflow-wrap:anywhere] ${feedbackBlocked
                      ? 'border-amber-500/30 bg-amber-500/[0.06]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40'}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <h3 className="font-medium text-[var(--text-primary)]">{t('board.merge.feedback.title')}</h3>
                      {onOpenFeedback && (
                        <button type="button" data-testid="merge-open-feedback" onClick={onOpenFeedback}
                          className="focus-ring inline-flex min-h-6 items-center gap-1 rounded-sm font-medium text-[var(--accent-fg)] hover:underline pointer-coarse:min-h-9">
                          {t(feedbackBlocked ? 'board.feedback.review' : 'board.feedback.view')}
                          <ArrowRight className="size-3" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    {feedbackEntries.length === 0 && feedbackBlocked && <p>{t('board.merge.feedback.blocked')}</p>}
                    {feedbackEntries.map(entry => {
                      const state = feedbackState(entry, knownFeedbackHead);
                      const pending = entry.kind === 'requirement' && state !== 'resolved';
                      return (
                        <details key={entry.id} data-testid={`merge-feedback-item-${entry.id}`}
                          data-feedback-kind={entry.kind} data-feedback-status={entry.status}
                          className="group/entry mt-1 text-[var(--text-secondary)]">
                          <summary className="focus-ring flex min-h-6 cursor-pointer list-none items-start gap-1.5 rounded-sm leading-relaxed">
                            <ChevronRight aria-hidden="true" className="mt-1 size-3 shrink-0 group-open/entry:rotate-90" />
                            <span className={`min-w-0 group-open/entry:line-clamp-none ${pending ? 'line-clamp-2' : 'line-clamp-1'}`}>
                              <span className={pending ? 'mr-2 font-medium text-amber-800 dark:text-amber-300' : 'mr-2 text-[var(--text-muted)]'}>
                                {t(entry.kind === 'suggestion' ? 'board.feedback.kind.suggestion' :
                                  state === 'outdated' ? 'board.feedback.uncoveredSha' :
                                  pending ? 'board.feedback.kind.requirement' : 'board.feedback.status.resolved')}
                              </span>
                              <span className="whitespace-pre-wrap">{entry.text}</span>
                            </span>
                          </summary>
                          <div className="ml-4 space-y-1 border-l border-[var(--border-default)] pl-2.5 text-[0.71875rem] leading-relaxed">
                            {entry.resolution ? <>
                              <p className="whitespace-pre-wrap">{entry.resolution.conclusion}</p>
                              <p className="whitespace-pre-wrap">{t('board.feedback.evidenceLabel')} · {entry.resolution.evidence}</p>
                              <code title={entry.resolution.headSha}>{shortSha(entry.resolution.headSha)}</code>
                            </> : <p>{t(pending ? 'board.feedback.openBlocking' : 'board.feedback.suggestionHint')}</p>}
                          </div>
                        </details>
                      );
                    })}
                  </section>
                )}

                {adaptivePreview && !pendingFinalization && (
                  <AdvisorDecision preview={preview} blockers={otherBlockers} needsDecision={adaptiveDecisionMissing}
                    advisorId={advisor?.id} onOpenAdvisor={onOpenAdvisor} onOpenPolicy={onOpenPolicy} />
                )}

                {(warnings.length > 0 || preview.conflictFiles.length > 0) && (
                  <div className="space-y-1 rounded-md border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2 text-[0.71875rem] [overflow-wrap:anywhere] text-amber-800 dark:text-amber-300">
                    {warnings.map((w, i) => (
                      <div key={i} className="flex items-start gap-1.5">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
                        <span>{localizeMergeWarning(w, locale)}</span>
                      </div>
                    ))}
                    {preview.conflictFiles.length > 0 && (
                      <div className="font-mono-code pt-0.5 text-rose-700 dark:text-rose-300">
                        {t('board.merge.conflictsList', {
                          files: preview.conflictFiles.join(', '),
                        })}
                      </div>
                    )}
                  </div>
                )}

                {!task.mergedSha && advisorOnlyAuthority && (
                  <div
                    data-testid="merge-advisor-authority-notice"
                    className="flex items-start gap-2 rounded-md border border-cyan-500/25 bg-cyan-500/[0.08] px-3 py-2 text-[0.71875rem] text-cyan-800 dark:text-cyan-200"
                  >
                    <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan-500" />
                    <div>
                      <div className="font-semibold">{t('board.merge.advisorNotice.title')}</div>
                      <p className="mt-0.5 leading-relaxed">
                        {t('board.merge.advisorNotice.part1')}
                        <span className="font-medium">
                          {t('settings.policy.mergeAuthority.advisor')}
                        </span>
                        {t('board.merge.advisorNotice.part2')}
                        <code className="font-mono-code">24h tasks merge</code>
                        {t('board.merge.advisorNotice.part3')}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Changed Files Toolbar + Full-Flow Unified Diff Viewer */}
            {preview.filesChanged.length === 0 ? (
              <div className="px-3 py-10 text-center text-xs text-[var(--text-muted)] @[34rem]:px-5">
                {t('board.merge.files.empty')}
              </div>
            ) : (
              <div ref={filesRef} role="group" tabIndex={-1} className="focus-ring-inset" aria-label={t('board.merge.files.title')}>
                {/* Changed Files Toolbar (replaces raw ASCII diffStat <pre>) */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 @[34rem]:px-5">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-semibold text-[var(--text-primary)]">
                      {t('board.merge.files.title')}
                    </span>
                    <span className="font-mono-code tabular-nums text-[0.6875rem] text-[var(--text-muted)]">
                      {preview.filesChanged.length === 1
                        ? t('board.merge.files.countOne', { count: preview.filesChanged.length })
                        : t('board.merge.files.countMany', { count: preview.filesChanged.length })}
                    </span>
                    <span aria-hidden="true" className="text-[var(--text-faint)]">
                      ·
                    </span>
                    <span className="font-mono-code tabular-nums text-[0.6875rem] font-medium">
                      <span className="text-emerald-700 dark:text-emerald-400">
                        +{totalInsertions}
                      </span>{' '}
                      <span className="text-rose-700 dark:text-rose-300">-{totalDeletions}</span>
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      aria-pressed={wrapLines}
                      onClick={() => setWrapLines((v) => !v)}
                      title={
                        wrapLines
                          ? t('board.merge.files.disableWrapTitle')
                          : t('board.merge.files.enableWrapTitle')
                      }
                      className={`inline-flex h-6 items-center gap-1 rounded border px-2 text-[0.6875rem] font-medium transition ${
                        wrapLines
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-default)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <WrapText className="h-3 w-3" />
                      <span>{t('board.merge.files.wrap')}</span>
                    </button>

                    <button
                      type="button"
                      data-testid="diff-toggle-all"
                      onClick={handleToggleAllFiles}
                      className="h-6 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:text-[var(--text-primary)]"
                    >
                      {allFilesExpanded
                        ? t('board.merge.files.collapseAll')
                        : t('board.merge.files.expandAll')}
                    </button>
                  </div>
                </div>

                {/* Natural-Flow File List with Sticky File Headers */}
                <div>
                  {preview.filesChanged.map((f, index) => {
                    const isExpanded = Boolean(expandedFiles[f.path]);
                    const singleEntry = singleFileDiffs[f.path];
                    const matchedFromFull = fullDiff?.files.find(
                      (df) => df.path === f.path || df.oldPath === f.path,
                    );
                    const matchedFromSingle = singleEntry?.response?.files.find(
                      (df) => df.path === f.path || df.oldPath === f.path,
                    );
                    const resolvedDiffFile = (matchedFromSingle ?? matchedFromFull ?? null) as
                      | DiffFileWithOptionalTruncated
                      | null;
                    const resolvedDiffResponse = singleEntry?.response ?? fullDiff;
                    const resolvedLoading = Boolean(singleEntry?.loading || fullDiffLoading);
                    const resolvedError = singleEntry ? singleEntry.error : fullDiffError;

                    const isBinary = Boolean(
                      resolvedDiffFile?.isBinary ||
                        isBinaryInDiffStat(preview.diffStat, f.path) ||
                        f.status?.toLowerCase() === 'binary',
                    );
                    const chip = getFileStatusChip(resolvedDiffFile?.status ?? f.status, isBinary, t);

                    return (
                      <div key={f.path}>
                        <button
                          type="button"
                          data-testid={`diff-file-toggle-${index}`}
                          aria-expanded={isExpanded}
                          onClick={() => handleToggleFileDiff(f.path)}
                          className="sticky top-0 z-10 flex w-full items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/95 px-3 py-2 text-left text-xs backdrop-blur-xs transition hover:bg-[var(--bg-hover)] @[34rem]:px-5"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {isExpanded ? (
                              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                            )}
                            <span
                              title={chip.title}
                              className={`font-mono-code inline-flex h-[1.125rem] min-w-[1.125rem] shrink-0 items-center justify-center rounded px-1 text-[0.625rem] font-semibold leading-none ${chip.className}`}
                            >
                              {chip.code}
                            </span>
                            <span
                              className="font-mono-code truncate text-xs font-medium text-[var(--text-primary)]"
                              title={f.path}
                            >
                              {f.path}
                            </span>
                          </span>

                          {isBinary ? (
                            <span className="shrink-0 text-[0.6875rem] text-[var(--text-muted)]">
                              {t('board.merge.files.binary')}
                            </span>
                          ) : (
                            <span className="font-mono-code tabular-nums shrink-0 text-[0.6875rem] font-medium">
                              <span className="text-emerald-700 dark:text-emerald-400">
                                +{f.insertions}
                              </span>{' '}
                              <span className="text-rose-700 dark:text-rose-300">
                                -{f.deletions}
                              </span>
                            </span>
                          )}
                        </button>

                        {isExpanded && (
                          <InlineFileDiff
                            filePath={f.path}
                            diffResponse={resolvedDiffResponse}
                            diffFile={resolvedDiffFile}
                            onDiffViewed={onDiffViewed}
                            loading={resolvedLoading}
                            error={resolvedError}
                            wrapLines={wrapLines}
                            onLoadFile={!resolvedDiffFile && (resolvedError || fullDiff?.truncated)
                              ? () => void loadSingleFileDiff(f.path)
                              : undefined}
                            t={t}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Fixed Bottom Merge Action Bar */}
      {shouldLoadPreview && preview && !effectiveTask.mergedSha && (
        <div
          data-testid="merge-gate-footer"
          ref={footerRef}
          role="group"
          tabIndex={-1}
          aria-label={t('board.merge.actions')}
          className={`merge-gate-actions focus-ring-inset min-h-0 overflow-y-auto overscroll-contain border-t border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 @[34rem]:px-5 ${
            prPanelOpen ? 'max-h-[65vh]' : 'max-h-[50%]'
          }`}
        >
          {/* Collapsible Merge Options Disclosure */}
          {optionsOpen && !confirmOpen && (
            <div className="mb-3 space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3">
              <div className="grid grid-cols-1 gap-2 @[28rem]:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="task-merge-strategy" className="block text-[0.6875rem] font-medium text-[var(--text-muted)]">
                    {t('board.merge.options.strategy')}
                  </label>
                  <select
                    id="task-merge-strategy"
                    value={strategy}
                    disabled={advisorOnlyAuthority || pendingFinalization}
                    onChange={(e) => setStrategy(e.target.value as MergeStrategy)}
                    className="h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-fg)] focus:outline-none disabled:opacity-50"
                  >
                    <option value="merge">{t('board.merge.options.strategyMerge')}</option>
                    <option value="ff-only">{t('board.merge.options.strategyFfOnly')}</option>
                    <option value="squash">{t('board.merge.options.strategySquash')}</option>
                  </select>
                </div>
                <div className="flex items-end pb-1">
                  <div className="flex items-center gap-2">
                    <Switch
                      id="merge-cleanup-worktree-switch"
                      size="sm"
                      disabled={advisorOnlyAuthority || pendingFinalization}
                      checked={cleanupWorktree}
                      onChange={setCleanupWorktree}
                      aria-label={t('board.merge.options.cleanupWorktree')}
                    />
                    <label
                      htmlFor="merge-cleanup-worktree-switch"
                      className="cursor-pointer text-xs text-[var(--text-secondary)] select-none"
                    >
                      {t('board.merge.options.cleanupWorktree')}
                    </label>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Inline Recommended Merge Commit Message (visible & editable before confirming merge) */}
          {!pendingFinalization && (
            <div
              data-testid="merge-commit-message-section"
              className="mb-2 space-y-1.5"
            >
              <div className="flex min-w-0 items-center gap-2">
                <button type="button" data-testid="merge-commit-message-toggle"
                  className="focus-ring inline-flex min-h-6 min-w-0 flex-1 items-center gap-2 rounded text-left text-[0.6875rem] text-[var(--text-muted)] hover:text-[var(--text-primary)] pointer-coarse:min-h-9"
                  aria-expanded={messageOpen || Boolean(commitMessageError)}
                  disabled={strategy === 'ff-only' || merging}
                  title={commitMessage || recommendedCommitMessage}
                  onClick={() => setMessageOpen(value => !value)}>
                  <Pencil className="size-3 shrink-0" aria-hidden="true" />
                  <span className="sr-only shrink-0 font-medium @[25rem]:not-sr-only">{t('board.merge.commitMessage.label')}</span>
                  {strategy !== 'ff-only' && <>
                    <span className="font-mono-code min-w-0 flex-1 truncate text-[var(--text-secondary)]">{commitMessage || recommendedCommitMessage}</span>
                    <ChevronDown aria-hidden="true" className={`size-3 shrink-0 ${messageOpen ? 'rotate-180' : ''}`} />
                  </>}
                </button>
                {strategy !== 'ff-only' && isCommitMessageEdited && messageOpen && (
                  <button
                    type="button"
                    data-testid="merge-commit-message-reset"
                    disabled={advisorOnlyAuthority || merging}
                    onClick={() => {
                      commitMessageDirtyRef.current = false;
                      setCommitMessage(recommendedCommitMessage);
                    }}
                    className="focus-ring inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--accent-fg)] transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                    <span>{t('board.merge.commitMessage.reset')}</span>
                  </button>
                )}
              </div>

              {strategy === 'ff-only' ? (
                <p
                  data-testid="merge-commit-message-ff-notice"
                  className="rounded-md border border-dashed border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-2.5 py-1.5 text-[0.6875rem] text-[var(--text-muted)]"
                >
                  {t('board.merge.commitMessage.ffOnlyNotice')}
                </p>
              ) : (
                <div hidden={!messageOpen && !commitMessageError} className="space-y-1.5">
                  <textarea
                    id="task-merge-message"
                    aria-label={t('board.merge.commitMessage.label')}
                    data-testid="merge-commit-message-input"
                    rows={2}
                    value={commitMessage}
                    disabled={advisorOnlyAuthority || merging}
                    onChange={(e) => {
                      commitMessageDirtyRef.current = true;
                      setCommitMessage(e.target.value);
                    }}
                    placeholder={
                      recommendedCommitMessage || t('board.merge.options.commitMessagePlaceholder')
                    }
                    className="font-mono-code w-full resize-y rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/45 px-2.5 py-1.5 text-xs leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent-fg)] focus:bg-[var(--bg-surface)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                  />
                  {commitMessageError && (
                    <p
                      data-testid="merge-commit-message-error"
                      className="text-[0.6875rem] font-medium text-rose-700 dark:text-rose-300"
                    >
                      {commitMessageError}
                    </p>
                  )}
                  {preview.commitMessageHint && preview.commitMessageHint.reasons.length > 0 && (
                    <div
                      data-testid="merge-commit-message-hint"
                      className="flex items-start gap-1.5 rounded-md border border-sky-500/20 bg-sky-500/[0.06] px-2 py-1 text-[0.6875rem] leading-snug text-sky-800 dark:border-sky-400/20 dark:bg-sky-400/[0.07] dark:text-sky-300"
                    >
                      <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>
                        {t('board.merge.commitMessage.hint', {
                          reasons: formatCommitMessageHintReasons(preview.commitMessageHint.reasons),
                        })}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Step 1 vs Step 2 SHA-Pinned Confirmation */}
          {!confirmOpen ? (
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={advisorOnlyAuthority}
                  data-testid="merge-options-toggle"
                  aria-expanded={optionsOpen}
                  onClick={() => setOptionsOpen((v) => !v)}
                  className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                    optionsOpen
                      ? 'border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-default)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>{t('board.merge.options.button')}</span>
                  <span className="hidden rounded bg-[var(--bg-elevated)] px-1 py-0.5 text-[0.625rem] text-[var(--text-muted)] @[28rem]:inline">
                    {t(STRATEGY_LABEL_KEYS[strategy])}
                  </span>
                </button>

                {needsVerificationOverride && (
                  <div className="flex items-center gap-2">
                    <Switch
                      id="merge-allow-unverified-switch"
                      data-testid="merge-allow-unverified-checkbox"
                      size="sm"
                      disabled={advisorOnlyAuthority}
                      checked={allowUnverified}
                      onChange={(checked) => setUnverifiedHead(checked ? preview.headSha : null)}
                      aria-label={t('board.merge.allowUnverified')}
                    />
                    <label
                      htmlFor="merge-allow-unverified-switch"
                      className="cursor-pointer text-xs font-medium text-amber-800 select-none dark:text-amber-400"
                    >
                      {t('board.merge.allowUnverified')}
                    </label>
                  </div>
                )}
              </div>

              <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
                {!canApproveMerge && mergeBlockerReason && !advisorOnlyAuthority && (
                  <span
                    data-testid="merge-blocker-hint"
                    className="inline-flex min-w-0 max-w-full items-center gap-1 text-[0.6875rem] font-medium text-amber-800 dark:text-amber-300"
                  >
                    <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="line-clamp-2 [overflow-wrap:anywhere]" title={mergeBlockerReason}>{mergeBlockerReason}</span>
                  </span>
                )}
                <button
                  type="button"
                  ref={approvalRef}
                  data-testid="merge-approve-start"
                  disabled={!approvalEnabled || Boolean(commitMessageError)}
                  title={mergeBlockerReason ?? undefined}
                  onClick={() => {
                    setOptionsOpen(false);
                    setMessageOpen(false);
                    setLastRejection(undefined);
                    setPrPanelOpen(false);
                    setConfirmOpen(true);
                  }}
                  className={`group/merge-approve inline-flex min-h-8 max-w-full items-center gap-2 rounded-md border px-3.5 py-1 text-left text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/50 ${
                    approvalEnabled
                      ? 'cursor-pointer border-transparent bg-[var(--accent)] text-white shadow-xs hover:brightness-110'
                      : 'cursor-not-allowed border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-muted)]'
                  }`}
                >
                  <GitMerge className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    {advisorOnlyAuthority
                      ? t('board.merge.delegatedToAdvisor')
                      : strategy === 'squash'
                        ? t('board.merge.squashMergeLocally')
                        : t('board.merge.approveAndMerge')}
                  </span>
                  {!advisorOnlyAuthority && (
                    <code
                      className={`font-mono-code tabular-nums rounded border px-1.5 py-0.5 text-[0.65625rem] font-medium ${
                        approvalEnabled
                          ? 'border-white/40 bg-white/8 text-white group-hover/merge-approve:bg-transparent'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)]'
                      }`}
                    >
                      {shortSha(preview.headSha)}
                    </code>
                  )}
                </button>
              </div>
            </div>
          ) : (
            <div
              data-testid="merge-confirm-box"
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-500/35 bg-emerald-500/[0.08] px-3.5 py-2.5 text-xs"
            >
              <div className="min-w-0 leading-relaxed [overflow-wrap:anywhere] text-[var(--text-primary)]">
                <span className="font-semibold">{t('board.merge.confirm.mergePrefix')}</span>
                <code className="font-mono-code font-semibold">{preview.sourceBranch}</code>
                <span className="mx-1 text-[var(--text-muted)]">&rarr;</span>
                <code className="font-mono-code font-semibold text-emerald-700 dark:text-emerald-400">
                  {preview.targetBranch}
                </code>
                <span className="mx-1 text-[var(--text-muted)]">@</span>
                <code className="font-mono-code inline-block whitespace-nowrap tabular-nums rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-semibold text-emerald-700 ring-1 ring-emerald-500/30 dark:text-emerald-300">
                  {shortSha(preview.headSha)}
                </code>
                <span className="ml-1.5 text-[0.71875rem] text-[var(--text-secondary)]">
                  {t('board.merge.confirm.localNoPush')}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  ref={cancelRef}
                  disabled={merging}
                  onClick={() => {
                    setConfirmOpen(false);
                    window.requestAnimationFrame(() => approvalRef.current?.focus());
                  }}
                  className="focus-ring h-8 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  data-testid="confirm-merge-button"
                  disabled={!approvalEnabled || Boolean(commitMessageError)}
                  onClick={() => void handleConfirmMerge()}
                  className="focus-ring inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 py-1 text-xs font-semibold text-white shadow-xs transition hover:brightness-110 disabled:opacity-50"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  <span>
                    {merging ? t('board.merge.confirm.merging') : t('board.merge.confirm.button')}
                  </span>
                </button>
              </div>
            </div>
          )}

          {/* Separated Human-Explicit GitHub PR Export Bypass (clearly distinct from Local Merge Gate) */}
          {!managed && <div
            data-testid="pr-export-section"
            className="mt-2 border-t border-dashed border-[var(--border-subtle)] pt-1.5"
          >
            <div className="flex flex-wrap items-center gap-2">
              {effectiveTask.prUrl && isSafeHttpUrl(effectiveTask.prUrl) && (
                <TaskPrBadge task={effectiveTask} testId="merge-gate-pr-badge" />
              )}
              <button
                type="button"
                data-testid="pr-export-toggle"
                aria-expanded={prPanelOpen}
                onClick={handleTogglePrPanel}
                title={t('board.pr.sectionSubtitle')}
                className="focus-ring inline-flex min-h-6 cursor-pointer items-center gap-1.5 rounded-md text-[0.6875rem] font-medium text-[var(--text-muted)] transition hover:text-[var(--text-primary)] pointer-coarse:min-h-9"
              >
                <GitPullRequest className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>
                  {prPanelOpen
                    ? t('board.pr.toggleClose')
                    : effectiveTask.prUrl
                      ? t('board.pr.toggleUpdate')
                      : t('board.pr.toggleOpen')}
                </span>
              </button>
            </div>

            {prPanelOpen && <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
              {t('board.pr.sectionSubtitle')}
            </p>}

            {prPanelOpen && (
              <div
                data-testid="pr-export-panel"
                className="mt-2.5 max-h-[52vh] space-y-3 overflow-y-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-xs"
              >
                {prLoading && !prPreview ? (
                  <div className="flex items-center gap-2 py-2 text-[var(--text-muted)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>{t('board.pr.loadingPreview')}</span>
                  </div>
                ) : (
                  <>
                    {prPreviewError && (
                      <div
                        data-testid="pr-export-preview-error"
                        className="flex items-center justify-between gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-rose-700 dark:text-rose-300"
                      >
                        <span>{prPreviewError}</span>
                        <button
                          type="button"
                          onClick={() =>
                            void loadPrPreview({
                              remote: prRemote,
                              base: prBase,
                              preserveEdits: Boolean(prPreview),
                            })
                          }
                          className="cursor-pointer font-medium underline"
                        >
                          {t('board.pr.refreshPreview')}
                        </button>
                      </div>
                    )}
                    {prPreview && (
                      <>
                    {/* GitHub CLI readiness & guidance */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span
                        data-testid="pr-export-gh-status"
                        className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[0.6875rem] font-medium ${
                          prPreview.ghStatusCode === 'ready'
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                            : 'border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300'
                        }`}
                      >
                        {prPreview.ghStatusCode === 'ready' ? (
                          <>
                            <CheckCircle2 className="h-3 w-3 shrink-0" />
                            <span>{t('board.pr.ghReady', { version: prPreview.ghVersion ?? 'gh' })}</span>
                          </>
                        ) : (
                          <>
                            <AlertTriangle className="h-3 w-3 shrink-0" />
                            <span>
                              {prPreview.ghStatusCode === 'GH_CLI_NOT_FOUND'
                                ? t('board.pr.ghNotFound')
                                : t('board.pr.ghAuthRequired')}
                            </span>
                          </>
                        )}
                      </span>
                      <button
                        type="button"
                        data-testid="pr-export-refresh"
                        disabled={prLoading || prExporting}
                        onClick={() =>
                          void loadPrPreview({
                            remote: prRemote,
                            base: prBase,
                            preserveEdits: true,
                          })
                        }
                        className="inline-flex cursor-pointer items-center gap-1 text-[0.6875rem] text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3 w-3 ${prLoading ? 'animate-spin' : ''}`} />
                        <span>{t('board.pr.refreshPreview')}</span>
                      </button>
                    </div>

                    {prPreview.ghGuidance && (
                      <div
                        data-testid="pr-export-gh-guidance"
                        className="rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[0.6875rem] text-amber-800 dark:text-amber-200"
                      >
                        {prPreview.ghGuidance}
                      </div>
                    )}

                    {/* Remote & Base branch */}
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                          {t('board.pr.fieldRemote')}
                        </label>
                        {prPreview.remotes.length > 0 ? (
                          <select
                            data-testid="pr-export-remote"
                            value={prRemote}
                            onChange={(e) => {
                              const nextRemote = e.target.value;
                              setPrRemote(nextRemote);
                              void loadPrPreview({
                                remote: nextRemote,
                                base: prBase,
                                preserveEdits: true,
                              });
                            }}
                            className="font-mono-code w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                          >
                            {prPreview.remotes.map((r) => (
                              <option key={r.name} value={r.name}>
                                {r.name}
                                {r.pushUrl ? ` (${r.pushUrl})` : ''}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[0.6875rem] text-amber-800 dark:text-amber-300">
                            {t('board.pr.noRemotes')}
                          </div>
                        )}
                      </div>

                      <div>
                        <label className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                          {t('board.pr.fieldBase')}
                        </label>
                        <input
                          type="text"
                          data-testid="pr-export-base"
                          value={prBase}
                          onChange={(e) => setPrBase(e.target.value)}
                          onBlur={(e) => {
                            const trimmed = e.currentTarget.value.trim();
                            if (trimmed && (trimmed !== prPreview?.baseBranch || Boolean(prPreviewError))) {
                              void loadPrPreview({
                                remote: prRemote,
                                base: trimmed,
                                preserveEdits: true,
                              });
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              const trimmed = e.currentTarget.value.trim();
                              if (trimmed) {
                                void loadPrPreview({
                                  remote: prRemote,
                                  base: trimmed,
                                  preserveEdits: true,
                                });
                              }
                            }
                          }}
                          className="font-mono-code w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                        />
                      </div>
                    </div>

                    {/* PR Title & Auto-generated Body */}
                    <div>
                      <label className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                        {t('board.pr.fieldTitle')}
                      </label>
                      <input
                        type="text"
                        data-testid="pr-export-title"
                        value={prTitle}
                        onChange={(e) => {
                          prTitleDirtyRef.current = true;
                          setPrTitle(e.target.value);
                        }}
                        className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                      />
                    </div>

                    <div>
                      <label className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                        {t('board.pr.fieldBody')}
                      </label>
                      <textarea
                        data-testid="pr-export-body"
                        rows={5}
                        value={prBody}
                        onChange={(e) => {
                          prBodyDirtyRef.current = true;
                          setPrBody(e.target.value);
                        }}
                        className="font-mono-code w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[0.6875rem] leading-relaxed text-[var(--text-primary)]"
                      />
                    </div>

                    {/* Draft PR switch */}
                    <div className="flex items-start justify-between gap-3 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 px-2.5 py-2">
                      <div className="min-w-0">
                        <div className="text-xs font-medium text-[var(--text-primary)]">
                          {t('board.pr.fieldDraft')}
                        </div>
                        <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                          {t('board.pr.fieldDraftHint')}
                        </p>
                      </div>
                      <Switch
                        checked={prDraft}
                        onChange={setPrDraft}
                        data-testid="pr-export-draft"
                        aria-label={t('board.pr.fieldDraft')}
                        size="sm"
                      />
                    </div>

                    {/* Blockers / Warnings */}
                    {prPreview.blockers.length > 0 && (
                      <ul
                        data-testid="pr-export-blockers"
                        className="space-y-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[0.6875rem] text-rose-700 dark:text-rose-300"
                      >
                        {prPreview.blockers.map((b, idx) => (
                          <li key={idx}>• {b}</li>
                        ))}
                      </ul>
                    )}

                    {prPreview.warnings.length > 0 && (
                      <ul
                        data-testid="pr-export-warnings"
                        className="space-y-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[0.6875rem] text-amber-800 dark:text-amber-200"
                      >
                        {prPreview.warnings.map((w, idx) => (
                          <li key={idx}>• {w}</li>
                        ))}
                      </ul>
                    )}

                    {prExportError && (
                      <div
                        data-testid="pr-export-error"
                        className="rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-[0.6875rem] text-rose-700 dark:text-rose-300"
                      >
                        {prExportError}
                      </div>
                    )}

                    {/* Explicit remote-push confirmation footer */}
                    <div
                      data-testid="pr-export-confirm-box"
                      className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-violet-500/30 bg-violet-500/[0.08] px-3 py-2"
                    >
                      <span className="min-w-0 flex-1 text-[0.6875rem] leading-relaxed text-[var(--text-primary)]">
                        {t('board.pr.pushWarning', {
                          branch: prPreview.sourceBranch,
                          remote: prRemote || prPreview.defaultRemote || 'origin',
                          base: prBase || prPreview.baseBranch,
                          sha: shortSha(prPreview.headSha),
                        })}
                      </span>
                      <button
                        type="button"
                        data-testid="pr-export-confirm-button"
                        disabled={!canConfirmPrExport || prExporting || prLoading}
                        onClick={() => void handleConfirmExportPr()}
                        className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md bg-violet-600 px-3 text-xs font-semibold text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        {prExporting ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <GitPullRequest className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {prExporting
                            ? t('board.pr.exporting')
                            : prDraft
                              ? t('board.pr.confirmDraftButton')
                              : t('board.pr.confirmButton')}
                        </span>
                      </button>
                    </div>
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </div>}
        </div>
      )}
    </section>
  );
}
