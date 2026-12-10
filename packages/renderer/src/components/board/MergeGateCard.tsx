import { useState, useEffect, useCallback, useRef } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Loader2,
  Lock,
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
  buildRecommendedMergeCommitMessage,
  isSafeHttpUrl,
  normalizeCustomMergeCommitMessage,
  type MergeAuthority,
  type MergeCommitMessageHintReason,
  type MergePreview,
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
import { shortSha } from '../../utils/format';
import { useCopyFeedback } from '../common/CopyButton';
import { Badge, type BadgeTone } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Field } from '../ui/field';
import { Input, Textarea } from '../ui/input';
import { Select } from '../ui/listbox';
import { Banner, Notice } from '../ui/notice';
import { SegmentedControl } from '../ui/segmented-control';
import { Spinner } from '../ui/spinner';
import { Switch } from '../ui/switch';
import { ToggleButton } from '../ui/toggle-button';
import { Tooltip } from '../ui/tooltip';
import { UnifiedDiffViewer, type UnifiedDiffLine } from '../common/UnifiedDiffViewer';
import { TaskPrBadge } from './TaskPrBadge';

export interface MergePreviewSummary {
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
  { labelKey: TranslationKey; tone: BadgeTone; shaClass: string }
> = {
  aligned: {
    labelKey: 'board.merge.trustStrip.aligned',
    tone: 'ok',
    shaClass: 'text-[var(--ok-fg)]',
  },
  stale: {
    labelKey: 'board.merge.trustStrip.stale',
    tone: 'warn',
    shaClass: 'text-[var(--warn-fg)]',
  },
  missing: {
    labelKey: 'board.merge.trustStrip.missing',
    tone: 'neutral',
    shaClass: 'text-[var(--text-faint)]',
  },
  optional: {
    labelKey: 'board.merge.trustStrip.optional',
    tone: 'ok',
    shaClass: 'text-[var(--text-muted)]',
  },
  pending: {
    labelKey: 'board.merge.trustStrip.pending',
    tone: 'neutral',
    shaClass: 'text-[var(--text-secondary)]',
  },
};

interface MergeGateCardProps {
  workspaceId: string;
  task: Task;
  onMerged: (updatedTask: Task) => void;
  onPrExported?: (updatedTask: Task) => void;
  onPreviewSummary?: (summary: MergePreviewSummary | null) => void;
}

type DiffFileWithOptionalTruncated = Omit<TaskDiffFile, 'hunks'> & {
  truncated?: boolean;
  hunks: Array<{
    header: string;
    lines: UnifiedDiffLine[];
  }>;
};

type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string;

// 合并权限是策略类别，不是状态，徽标一律用中性色（D19），顾问档另加图标区分
const MERGE_AUTHORITY_LABEL_KEYS: Record<MergeAuthority, TranslationKey> = {
  human: 'board.merge.authority.human',
  advisor: 'board.merge.authority.advisor',
  either: 'board.merge.authority.either',
};

const STRATEGY_LABEL_KEYS: Record<MergeStrategy, TranslationKey> = {
  merge: 'board.merge.options.strategyShortMerge',
  'ff-only': 'board.merge.options.strategyShortFfOnly',
  squash: 'board.merge.options.strategyShortSquash',
};

const MERGE_STRATEGIES: readonly MergeStrategy[] = ['merge', 'ff-only', 'squash'];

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
): { code: string; tone: BadgeTone; title: string } {
  if (isBinary) {
    return {
      code: 'BIN',
      tone: 'neutral',
      title: t('board.merge.fileStatus.binary'),
    };
  }
  const normalized = (rawStatus ?? 'M').trim().toLowerCase();
  if (normalized === 'a' || normalized === 'added' || normalized === 'untracked' || normalized === '?') {
    return {
      code: 'A',
      tone: 'ok',
      title: t('board.merge.fileStatus.added'),
    };
  }
  if (normalized === 'd' || normalized === 'deleted') {
    return {
      code: 'D',
      tone: 'danger',
      title: t('board.merge.fileStatus.deleted'),
    };
  }
  if (normalized.startsWith('r') || normalized === 'renamed' || normalized === 'copied' || normalized.startsWith('c')) {
    return {
      code: 'R',
      tone: 'info',
      title: t('board.merge.fileStatus.renamed'),
    };
  }
  return {
    code: 'M',
    tone: 'warn',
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
  t,
}: InlineFileDiffProps) {
  const isTruncated = Boolean(diffFile?.truncated || diffResponse?.truncated);

  return (
    <div
      data-testid="diff-viewer"
      data-diff-file={filePath}
      className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]"
    >
      {loading && !diffFile && (
        <div className="flex items-center gap-2 px-3 py-3 text-12 text-[var(--text-muted)] @[34rem]:px-5">
          <Spinner label={t('board.merge.diff.loading')} />
          <span aria-hidden="true">{t('board.merge.diff.loading')}</span>
        </div>
      )}

      {!loading && error && (
        <div className="px-3 py-2.5 text-12 text-[var(--danger-fg)] @[34rem]:px-5">
          {t('board.merge.diff.loadFailed', { error })}
        </div>
      )}

      {isTruncated && (
        <Banner data-testid="diff-truncated-banner" tone="warn">
          {diffResponse?.truncatedReason || t('board.merge.diff.truncatedFallback')}
        </Banner>
      )}

      {!loading && !error && !diffFile && !onLoadFile && (
        <div className="px-5 py-3 text-12 text-[var(--text-muted)]">
          {t('board.merge.diff.noHunks')}
        </div>
      )}

      {!loading && onLoadFile && (
        <Button size="sm" onClick={onLoadFile} className="mx-3 my-2 @[34rem]:mx-5">
          {t('board.merge.diff.loadFile')}
        </Button>
      )}

      {diffFile && diffFile.isBinary && (
        <div className="px-5 py-3 text-12 italic text-[var(--text-muted)]">
          {t('board.merge.diff.binaryUnavailable')}
        </div>
      )}

      {diffFile && !diffFile.isBinary && diffFile.hunks.length === 0 && (
        <div className="px-5 py-3 text-12 text-[var(--text-muted)]">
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

export function MergeGateCard({
  workspaceId,
  task,
  onMerged,
  onPrExported,
  onPreviewSummary,
}: MergeGateCardProps) {
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const pushToast = useAppStore((s) => s.pushToast);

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
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [merging, setMerging] = useState(false);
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

  const effectiveTask =
    verifiedTaskOverride && verifiedTaskOverride.id === task.id ? verifiedTaskOverride : task;
  // Never pair a previous task's cached preview with the newly selected task's SHAs.
  const preview =
    rawPreview &&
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

  useEffect(() => {
    void loadPreview();
  }, [
    loadPreview,
    task.verifiedSha,
    task.reviewedSha,
    task.status,
    task.branchName,
    task.worktreePath,
    task.mergedSha,
  ]);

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
    if (!preview || !confirmOpen || loading || verifying || merging || commitMessageError) return;
    const seq = previewSeqRef.current;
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
        strategy,
        commitMessage: resolvedCommitMessage,
        cleanupWorktree,
        allowUnverified: preview.verificationOptional ? undefined : allowUnverified,
        confirmHumanApproval: true,
      });
      if (res.result.ok) {
        pushToast({
          title: t('board.merge.toast.mergedTitle'),
          description: `${preview.sourceBranch} → ${res.result.targetBranch} @ ${shortSha(res.result.mergedSha || res.result.headSha)}`,
          tone: 'success',
        });
        setConfirmOpen(false);
        setOptionsOpen(false);
        onMerged(res.task);
      } else {
        pushToast({
          title: t('board.merge.toast.blockedTitle'),
          description: res.result.error || t('board.merge.toast.failedFallback'),
          tone: 'error',
        });
        if (mountedRef.current && seq === previewSeqRef.current) await loadPreview();
      }
    } catch (err) {
      pushToast({
        title: t('board.merge.toast.rejectedTitle'),
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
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
      const res = await apiClient.verifyTask(workspaceId, targetTaskId);
      if (!mountedRef.current) return;
      useAppStore.setState((s) => ({
        tasks: s.tasks.map((item) => (item.id === res.task.id ? res.task : item)),
      }));
      if (currentTaskIdRef.current !== targetTaskId) return;
      setVerifiedTaskOverride(res.task);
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
      await loadPreview();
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
      void loadPrPreview();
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
  const authorityLabel = t(
    MERGE_AUTHORITY_LABEL_KEYS[effectiveMergeAuthority] ?? MERGE_AUTHORITY_LABEL_KEYS.human,
  );

  const totalInsertions = preview
    ? preview.filesChanged.reduce((sum, f) => sum + f.insertions, 0)
    : 0;
  const totalDeletions = preview
    ? preview.filesChanged.reduce((sum, f) => sum + f.deletions, 0)
    : 0;

  const advisorOnlyAuthority = effectiveMergeAuthority === 'advisor';
  const pendingFinalization = Boolean(preview?.pendingFinalizationStrategy);
  const hasHardMergeBlocker = preview && !pendingFinalization
    ? preview.sourceBranch === preview.targetBranch ||
      preview.aheadCount <= 0 ||
      (strategy === 'ff-only' && !preview.canFastForward) ||
      preview.hasMainRepoChanges ||
      preview.hasWorktreeChanges ||
      preview.conflictFiles.length > 0
    : !preview;
  const needsVerificationOverride = preview && !pendingFinalization
    ? !preview.verificationOptional && !preview.shaMatchesVerification
    : false;
  const canApproveMerge = preview
    ? !advisorOnlyAuthority &&
      !hasHardMergeBlocker &&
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

  const trustHeadSha = preview?.headSha || (isAlreadyMerged ? effectiveTask.mergedSha : undefined) || '';
  const verifyStatus = resolveShaBindingStatus({
    headSha: trustHeadSha,
    boundSha: effectiveTask.verifiedSha,
    backendAligned: preview ? preview.shaMatchesVerification : undefined,
    optional: preview?.verificationOptional,
  });
  const reviewStatus = resolveShaBindingStatus({
    headSha: trustHeadSha,
    boundSha: effectiveTask.reviewedSha,
    backendAligned: preview ? preview.shaMatchesReview : undefined,
  });
  const verifyStyle = SHA_STATUS_STYLES[verifyStatus];
  const reviewStyle = SHA_STATUS_STYLES[reviewStatus];

  return (
    <section
      data-testid="merge-gate-card"
      className="@container flex h-full min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Fixed Gate Summary Header outside the diff scroll container so sticky file headers never overlap */}
      <div
        data-testid="merge-gate-header"
        className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 @[34rem]:px-5 @[34rem]:py-3"
      >
        {/* Row 1: Branch Arrow + Ahead/Behind + Copyable SHA + Refresh | Policy Tags */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {preview ? (
              <>
                <div className="flex min-w-0 items-center gap-1.5 text-12">
                  <GitBranch className="size-3.5 shrink-0 text-[var(--accent-fg)]" />
                  <code className="font-mono-code max-w-[200px] truncate font-semibold text-[var(--text-primary)]">
                    {preview.sourceBranch}
                  </code>
                  <ArrowRight className="size-3 shrink-0 text-[var(--text-faint)]" />
                  <code className="font-mono-code max-w-[140px] truncate font-semibold text-[var(--accent-fg)]">
                    {preview.targetBranch}
                  </code>
                </div>

                <span className="font-mono-code tabular-nums text-11 text-[var(--text-muted)]">
                  +{preview.aheadCount} / -{preview.behindCount}
                </span>

                <Button
                  size="sm"
                  onClick={() => void copySha(preview.headSha)}
                  title={t('board.merge.copyHeadShaTitle', { sha: preview.headSha })}
                  className="font-mono-code"
                >
                  <span data-testid="merge-head-sha" className="tabular-nums">
                    {shortSha(preview.headSha)}
                  </span>
                  {copiedSha ? (
                    <>
                      <Check aria-hidden="true" className="text-[var(--ok-fg)]" />
                      <span className="font-sans">{t('copyBtn.copied')}</span>
                    </>
                  ) : (
                    <Copy aria-hidden="true" className="text-[var(--text-muted)]" />
                  )}
                </Button>
              </>
            ) : (
              <div className="flex items-center gap-1.5 text-12 font-semibold text-[var(--text-primary)]">
                <GitMerge className="size-3.5 text-[var(--accent-fg)]" />
                <span>{t('board.merge.title')}</span>
              </div>
            )}

            {shouldLoadPreview && (
              <Tooltip content={t('board.merge.refreshTitle')}>
                <Button
                  variant="secondary"
                  size="sm"
                  iconOnly
                  data-testid="refresh-merge-preview"
                  onClick={() => void loadPreview()}
                  disabled={loading || verifying || merging}
                  aria-label={t('board.merge.refreshTitle')}
                >
                  <RefreshCw className={loading ? 'animate-spin' : undefined} />
                </Button>
              </Tooltip>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Badge>
              <Lock aria-hidden="true" />
              <span>{t('board.merge.localOnly')}</span>
            </Badge>
            <Badge
              data-testid="merge-authority-badge"
              title={t('board.merge.authorityTitle', { authority: authorityLabel })}
            >
              {effectiveMergeAuthority === 'advisor' && <Sparkles aria-hidden="true" />}
              <span>{authorityLabel}</span>
            </Badge>
          </div>
        </div>

        {/* Persistent SHA Trust Strip: exact HEAD vs Verify vs Review comparison + inline Run Verify */}
        <div
          data-testid="merge-sha-trust-strip"
          aria-label={t('board.merge.trustStrip.ariaLabel')}
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)]/70 px-2.5 py-1.5 text-12"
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
              <Badge tone={verifyStyle.tone}>{t(verifyStyle.labelKey)}</Badge>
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
              <Badge tone={reviewStyle.tone}>{t(reviewStyle.labelKey)}</Badge>
            </div>
          </div>

          {shouldLoadPreview && !isAlreadyMerged && (
            <Button
              variant="secondary"
              size="sm"
              data-testid="merge-run-verify-btn"
              disabled={verifying || merging}
              onClick={() => void handleRunVerify()}
              title={t('board.merge.trustStrip.runVerifyTitle')}
            >
              {verifying ? (
                <Loader2 className="animate-spin" aria-hidden="true" />
              ) : (
                <Play aria-hidden="true" />
              )}
              <span>
                {verifying ? t('board.drawer.action.verifying') : t('board.drawer.action.runVerify')}
              </span>
            </Button>
          )}
        </div>

        {/* Row 2: Compact Check Pills (when preview is loaded) */}
        {shouldLoadPreview && preview && (
          <div className="flex flex-wrap items-center gap-1.5">
            {preview.verificationOptional ? (
              <Badge data-testid="merge-verify-optional-badge" tone="ok">
                <ShieldCheck aria-hidden="true" />
                <span>{t('board.merge.pill.noVerifyScripts')}</span>
              </Badge>
            ) : preview.shaMatchesVerification ? (
              <Badge tone="ok">
                <ShieldCheck aria-hidden="true" />
                <span>{t('board.merge.pill.verified')}</span>
              </Badge>
            ) : (
              <Badge tone="warn">
                <AlertTriangle aria-hidden="true" />
                <span>{t('board.merge.pill.unverified')}</span>
              </Badge>
            )}

            <Badge tone={preview.shaMatchesReview ? 'ok' : 'neutral'}>
              <CheckCircle2 aria-hidden="true" />
              <span>
                {preview.shaMatchesReview
                  ? t('board.merge.pill.reviewed')
                  : t('board.merge.pill.reviewNotShaBound')}
              </span>
            </Badge>

            {isCleanTree ? (
              <Badge tone="ok">
                <Check aria-hidden="true" />
                <span>{t('board.merge.pill.cleanTree')}</span>
              </Badge>
            ) : (
              <>
                {preview.conflictCheckIndeterminate && (
                  <Badge tone="danger">
                    <ShieldAlert aria-hidden="true" />
                    <span>{t('board.merge.pill.conflictIndeterminate')}</span>
                  </Badge>
                )}
                {(preview.hasWorktreeChanges || preview.hasMainRepoChanges) && (
                  <Badge tone="danger">
                    <XCircle aria-hidden="true" />
                    <span>
                      {preview.hasMainRepoChanges
                        ? t('board.merge.pill.mainRepoDirty')
                        : t('board.merge.pill.worktreeDirty')}
                    </span>
                  </Badge>
                )}
                {preview.conflictFiles.length > 0 && (
                  <Badge tone="danger">
                    <AlertTriangle aria-hidden="true" />
                    <span className="tabular-nums">
                      {t('board.merge.pill.conflicts', { count: preview.conflictFiles.length })}
                    </span>
                  </Badge>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Independent Scrollable Content Area (per-file sticky headers stay strictly below the fixed header) */}
      <div data-testid="merge-gate-scroll-body" className="min-h-0 flex-1 overflow-y-auto">
        {isUnbranchedInbox && (
          <Notice
            data-testid="merge-gate-inbox-guidance"
            icon={<GitBranch />}
            title={t('board.merge.inbox.title')}
            className="mx-3 my-3.5 @[34rem]:mx-5 @[34rem]:my-4"
          >
            <p className="mt-0.5">{t('board.merge.inbox.desc')}</p>
          </Notice>
        )}

        {isAlreadyMerged && task.mergedSha && (
          <Notice
            data-testid="merge-gate-merged-banner"
            tone="ok"
            className="mx-3 my-3.5 @[34rem]:mx-5 @[34rem]:my-4"
          >
            {t('board.merge.alreadyMergedPrefix')}
            <code className="font-mono-code font-semibold">{shortSha(task.mergedSha)}</code>
            {t('board.merge.alreadyMergedSuffix')}
          </Notice>
        )}

        {shouldLoadPreview && loading && !preview && (
          <div className="flex items-center gap-2 px-3 py-8 text-12 text-[var(--text-muted)] @[34rem]:px-5">
            <Spinner size={16} label={t('board.merge.loadingPreview')} />
            <span aria-hidden="true">{t('board.merge.loadingPreview')}</span>
          </div>
        )}

        {shouldLoadPreview && previewError && (
          <Notice tone="danger" className="mx-3 my-3.5 [overflow-wrap:anywhere] @[34rem]:mx-5 @[34rem]:my-4">
            {previewError}
          </Notice>
        )}

        {shouldLoadPreview && preview && (
          <div>
            {/* Conditional Full Warning Callouts (ONLY when blocked / dirty / indeterminate / advisor-only) */}
            {(preview.conflictCheckIndeterminate ||
              preview.warnings.length > 0 ||
              preview.conflictFiles.length > 0 ||
              (!task.mergedSha && advisorOnlyAuthority)) && (
              <div className="space-y-2 border-b border-[var(--border-subtle)] px-3 py-2.5 @[34rem]:px-5 @[34rem]:py-3">
                {preview.conflictCheckIndeterminate && (
                  <Notice
                    data-testid="merge-conflict-indeterminate"
                    tone="danger"
                    icon={<ShieldAlert />}
                    title={t('board.merge.indeterminate.title')}
                    className="[overflow-wrap:anywhere]"
                  >
                    <p className="mt-0.5">
                      {preview.conflictCheckError || t('board.merge.indeterminate.fallback')}
                    </p>
                  </Notice>
                )}

                {(preview.warnings.length > 0 || preview.conflictFiles.length > 0) && (
                  <Notice tone="warn" className="[overflow-wrap:anywhere]">
                    <ul className="space-y-1">
                      {preview.warnings.map((w, i) => (
                        <li key={i}>{localizeMergeWarning(w, locale)}</li>
                      ))}
                    </ul>
                    {preview.conflictFiles.length > 0 && (
                      <p className="font-mono-code pt-1 text-[var(--danger-fg)]">
                        {t('board.merge.conflictsList', {
                          files: preview.conflictFiles.join(', '),
                        })}
                      </p>
                    )}
                  </Notice>
                )}

                {!task.mergedSha && advisorOnlyAuthority && (
                  <Notice
                    data-testid="merge-advisor-authority-notice"
                    tone="info"
                    icon={<Sparkles />}
                    title={t('board.merge.advisorNotice.title')}
                  >
                    <p className="mt-0.5">
                      {t('board.merge.advisorNotice.part1')}
                      <span className="font-medium">
                        {t('settings.policy.mergeAuthority.advisor')}
                      </span>
                      {t('board.merge.advisorNotice.part2')}
                      <code className="font-mono-code">24h tasks merge</code>
                      {t('board.merge.advisorNotice.part3')}
                    </p>
                  </Notice>
                )}
              </div>
            )}

            {/* Changed Files Toolbar + Full-Flow Unified Diff Viewer */}
            {preview.filesChanged.length === 0 ? (
              <EmptyState title={t('board.merge.files.empty')} />
            ) : (
              <div>
                {/* Changed Files Toolbar (replaces raw ASCII diffStat <pre>) */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 @[34rem]:px-5">
                  <div className="flex flex-wrap items-center gap-2 text-12">
                    <span className="font-semibold text-[var(--text-primary)]">
                      {t('board.merge.files.title')}
                    </span>
                    <span className="tabular-nums text-[var(--text-muted)]">
                      {preview.filesChanged.length === 1
                        ? t('board.merge.files.countOne', { count: preview.filesChanged.length })
                        : t('board.merge.files.countMany', { count: preview.filesChanged.length })}
                    </span>
                    <span aria-hidden="true" className="text-[var(--text-faint)]">
                      ·
                    </span>
                    <span className="font-mono-code tabular-nums text-11 font-medium">
                      <span className="text-[var(--ok-fg)]">+{totalInsertions}</span>{' '}
                      <span className="text-[var(--danger-fg)]">-{totalDeletions}</span>
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <ToggleButton
                      size="sm"
                      pressed={wrapLines}
                      onClick={() => setWrapLines((v) => !v)}
                      title={
                        wrapLines
                          ? t('board.merge.files.disableWrapTitle')
                          : t('board.merge.files.enableWrapTitle')
                      }
                    >
                      <WrapText aria-hidden="true" />
                      <span>{t('board.merge.files.wrap')}</span>
                    </ToggleButton>

                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="diff-toggle-all"
                      onClick={handleToggleAllFiles}
                    >
                      {allFilesExpanded
                        ? t('board.merge.files.collapseAll')
                        : t('board.merge.files.expandAll')}
                    </Button>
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
                          className="focus-ring-inset sticky top-0 z-10 flex w-full cursor-pointer items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/95 px-3 py-2 text-left text-12 backdrop-blur-xs transition-colors duration-150 ease-[var(--ease)] hover:bg-[var(--bg-hover)] @[34rem]:px-5"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {isExpanded ? (
                              <ChevronDown className="size-3.5 shrink-0 text-[var(--text-muted)]" />
                            ) : (
                              <ChevronRight className="size-3.5 shrink-0 text-[var(--text-muted)]" />
                            )}
                            <Badge tone={chip.tone} title={chip.title}>
                              {chip.code}
                            </Badge>
                            <span
                              className="font-mono-code truncate font-medium text-[var(--text-primary)]"
                              title={f.path}
                            >
                              {f.path}
                            </span>
                          </span>

                          {isBinary ? (
                            <span className="shrink-0 text-[var(--text-muted)]">
                              {t('board.merge.files.binary')}
                            </span>
                          ) : (
                            <span className="font-mono-code tabular-nums shrink-0 text-11 font-medium">
                              <span className="text-[var(--ok-fg)]">+{f.insertions}</span>{' '}
                              <span className="text-[var(--danger-fg)]">-{f.deletions}</span>
                            </span>
                          )}
                        </button>

                        {isExpanded && (
                          <InlineFileDiff
                            filePath={f.path}
                            diffResponse={resolvedDiffResponse}
                            diffFile={resolvedDiffFile}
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
          className={`shrink-0 border-t border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-3 py-2.5 backdrop-blur-sm @[34rem]:px-5 @[34rem]:py-3 ${
            prPanelOpen ? 'max-h-[65vh] overflow-y-auto' : ''
          }`}
        >
          {/* Collapsible Merge Options Disclosure */}
          {optionsOpen && !confirmOpen && (
            <div className="mb-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3">
              <Field label={t('board.merge.options.strategy')}>
                <SegmentedControl
                  data-testid="merge-strategy"
                  value={strategy}
                  onChange={setStrategy}
                  disabled={advisorOnlyAuthority || pendingFinalization}
                  options={MERGE_STRATEGIES.map((value) => ({ value, label: t(STRATEGY_LABEL_KEYS[value]) }))}
                />
              </Field>
              <div className="flex h-7 items-center gap-2">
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
                  className="cursor-pointer text-12 text-[var(--text-secondary)] select-none"
                >
                  {t('board.merge.options.cleanupWorktree')}
                </label>
              </div>
            </div>
          )}

          {/* Inline Recommended Merge Commit Message (visible & editable before confirming merge) */}
          {!pendingFinalization && (
            <div
              data-testid="merge-commit-message-section"
              className="mb-3 space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-2"
            >
              {/* 标签行右侧要放「恢复推荐」，Field 没有这个位置，标签与错误先手写 */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="task-merge-message"
                  className="text-12 font-medium text-[var(--text-secondary)]"
                >
                  {t('board.merge.commitMessage.label')}
                </label>
                {strategy !== 'ff-only' && isCommitMessageEdited && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="merge-commit-message-reset"
                    disabled={advisorOnlyAuthority || merging}
                    onClick={() => {
                      commitMessageDirtyRef.current = false;
                      setCommitMessage(recommendedCommitMessage);
                    }}
                  >
                    <RotateCcw aria-hidden="true" />
                    <span>{t('board.merge.commitMessage.reset')}</span>
                  </Button>
                )}
              </div>

              {strategy === 'ff-only' ? (
                <Notice data-testid="merge-commit-message-ff-notice">
                  {t('board.merge.commitMessage.ffOnlyNotice')}
                </Notice>
              ) : (
                <>
                  <Textarea
                    id="task-merge-message"
                    data-testid="merge-commit-message-input"
                    rows={2}
                    value={commitMessage}
                    disabled={advisorOnlyAuthority || merging}
                    aria-invalid={commitMessageError ? true : undefined}
                    aria-describedby={commitMessageError ? 'task-merge-message-error' : undefined}
                    onChange={(e) => {
                      commitMessageDirtyRef.current = true;
                      setCommitMessage(e.target.value);
                    }}
                    placeholder={
                      recommendedCommitMessage || t('board.merge.options.commitMessagePlaceholder')
                    }
                    className="font-mono-code w-full"
                  />
                  {commitMessageError && (
                    <p
                      id="task-merge-message-error"
                      data-testid="merge-commit-message-error"
                      className="text-12 text-[var(--danger-fg)]"
                    >
                      {commitMessageError}
                    </p>
                  )}
                  {preview.commitMessageHint && preview.commitMessageHint.reasons.length > 0 && (
                    <Notice data-testid="merge-commit-message-hint" tone="info">
                      {t('board.merge.commitMessage.hint', {
                        reasons: formatCommitMessageHintReasons(preview.commitMessageHint.reasons),
                      })}
                    </Notice>
                  )}
                </>
              )}
            </div>
          )}

          {/* Step 1 vs Step 2 SHA-Pinned Confirmation */}
          {!confirmOpen ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  size="lg"
                  disabled={advisorOnlyAuthority}
                  aria-expanded={optionsOpen}
                  onClick={() => setOptionsOpen((v) => !v)}
                >
                  <SlidersHorizontal aria-hidden="true" />
                  <span>{t('board.merge.options.button')}</span>
                  <Badge>{t(STRATEGY_LABEL_KEYS[strategy])}</Badge>
                </Button>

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
                      className="cursor-pointer text-12 font-medium text-[var(--warn-fg)] select-none"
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
                    className="inline-flex max-w-full items-center gap-1 text-12 font-medium text-[var(--warn-fg)]"
                  >
                    <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
                    <span className="[overflow-wrap:anywhere]">{mergeBlockerReason}</span>
                  </span>
                )}
                <Button
                  variant="tinted"
                  size="lg"
                  data-testid="merge-approve-start"
                  disabled={!approvalEnabled}
                  title={mergeBlockerReason ?? undefined}
                  onClick={() => {
                    setOptionsOpen(false);
                    setConfirmOpen(true);
                  }}
                  className="max-w-full"
                >
                  <GitMerge />
                  <span>
                    {advisorOnlyAuthority
                      ? t('board.merge.delegatedToAdvisor')
                      : strategy === 'squash'
                        ? t('board.merge.squashMergeLocally')
                        : t('board.merge.approveAndMerge')}
                  </span>
                  {!advisorOnlyAuthority && (
                    <code className="font-mono-code tabular-nums rounded-sm px-1 text-11 ring-1 ring-inset ring-[var(--accent-border)]">
                      {shortSha(preview.headSha)}
                    </code>
                  )}
                </Button>
              </div>
            </div>
          ) : (
            <div
              data-testid="merge-confirm-box"
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--ok-border)] bg-[var(--ok-bg)] px-3.5 py-2.5 text-12"
            >
              <div className="min-w-0 [overflow-wrap:anywhere] text-[var(--text-primary)]">
                <span className="font-semibold">{t('board.merge.confirm.mergePrefix')}</span>
                <code className="font-mono-code font-semibold">{preview.sourceBranch}</code>
                <span className="mx-1 text-[var(--text-muted)]">&rarr;</span>
                <code className="font-mono-code font-semibold text-[var(--ok-fg)]">
                  {preview.targetBranch}
                </code>
                <span className="mx-1 text-[var(--text-muted)]">@</span>
                <code className="font-mono-code tabular-nums rounded-sm bg-[var(--bg-surface)] px-1.5 py-0.5 font-semibold text-[var(--ok-fg)] ring-1 ring-[var(--ok-border)]">
                  {shortSha(preview.headSha)}
                </code>
                <span className="ml-1.5 text-[var(--text-secondary)]">
                  {t('board.merge.confirm.localNoPush')}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  size="lg"
                  disabled={merging}
                  onClick={() => setConfirmOpen(false)}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  variant="tinted"
                  size="lg"
                  data-testid="confirm-merge-button"
                  disabled={!approvalEnabled || Boolean(commitMessageError)}
                  onClick={() => void handleConfirmMerge()}
                >
                  <CheckCircle2 />
                  <span>
                    {merging ? t('board.merge.confirm.merging') : t('board.merge.confirm.button')}
                  </span>
                </Button>
              </div>
            </div>
          )}

          {/* Separated Human-Explicit GitHub PR Export Bypass (clearly distinct from Local Merge Gate) */}
          <div
            data-testid="pr-export-section"
            className="mt-2.5 border-t border-dashed border-[var(--border-subtle)] pt-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-12 font-medium text-[var(--text-primary)]">
                  <GitPullRequest className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                  <span>{t('board.pr.sectionTitle')}</span>
                </span>
                {effectiveTask.prUrl && isSafeHttpUrl(effectiveTask.prUrl) && (
                  <TaskPrBadge task={effectiveTask} testId="merge-gate-pr-badge" />
                )}
              </div>

              <Button
                variant="secondary"
                size="md"
                data-testid="pr-export-toggle"
                aria-expanded={prPanelOpen}
                onClick={handleTogglePrPanel}
              >
                <GitPullRequest aria-hidden="true" />
                <span>
                  {prPanelOpen
                    ? t('board.pr.toggleClose')
                    : effectiveTask.prUrl
                      ? t('board.pr.toggleUpdate')
                      : t('board.pr.toggleOpen')}
                </span>
              </Button>
            </div>

            <p className="mt-1 text-12 text-[var(--text-muted)]">
              {t('board.pr.sectionSubtitle')}
            </p>

            {prPanelOpen && (
              <div
                data-testid="pr-export-panel"
                className="mt-2.5 max-h-[52vh] space-y-3 overflow-y-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-12"
              >
                {prLoading && !prPreview ? (
                  <div className="flex items-center gap-2 py-2 text-[var(--text-muted)]">
                    <Spinner label={t('board.pr.loadingPreview')} />
                    <span aria-hidden="true">{t('board.pr.loadingPreview')}</span>
                  </div>
                ) : (
                  <>
                    {prPreviewError && (
                      <Notice
                        data-testid="pr-export-preview-error"
                        tone="danger"
                        className="[overflow-wrap:anywhere]"
                        action={
                          <Button
                            size="sm"
                            onClick={() =>
                              void loadPrPreview({
                                remote: prRemote,
                                base: prBase,
                                preserveEdits: Boolean(prPreview),
                              })
                            }
                          >
                            {t('board.pr.refreshPreview')}
                          </Button>
                        }
                      >
                        {prPreviewError}
                      </Notice>
                    )}
                    {prPreview && (
                      <>
                    {/* GitHub CLI readiness & guidance */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Badge
                        data-testid="pr-export-gh-status"
                        tone={prPreview.ghStatusCode === 'ready' ? 'ok' : 'warn'}
                      >
                        {prPreview.ghStatusCode === 'ready' ? (
                          <>
                            <CheckCircle2 aria-hidden="true" />
                            <span>{t('board.pr.ghReady', { version: prPreview.ghVersion ?? 'gh' })}</span>
                          </>
                        ) : (
                          <>
                            <AlertTriangle aria-hidden="true" />
                            <span>
                              {prPreview.ghStatusCode === 'GH_CLI_NOT_FOUND'
                                ? t('board.pr.ghNotFound')
                                : t('board.pr.ghAuthRequired')}
                            </span>
                          </>
                        )}
                      </Badge>
                      <Button
                        variant="secondary"
                        size="sm"
                        data-testid="pr-export-refresh"
                        disabled={prLoading || prExporting}
                        onClick={() =>
                          void loadPrPreview({
                            remote: prRemote,
                            base: prBase,
                            preserveEdits: true,
                          })
                        }
                      >
                        <RefreshCw className={prLoading ? 'animate-spin' : undefined} />
                        <span>{t('board.pr.refreshPreview')}</span>
                      </Button>
                    </div>

                    {prPreview.ghGuidance && (
                      <Notice data-testid="pr-export-gh-guidance" tone="warn">
                        {prPreview.ghGuidance}
                      </Notice>
                    )}

                    {/* Remote & Base branch */}
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      {prPreview.remotes.length > 0 ? (
                        <Field label={t('board.pr.fieldRemote')}>
                          <Select
                            data-testid="pr-export-remote"
                            value={prRemote}
                            onChange={(nextRemote) => {
                              setPrRemote(nextRemote);
                              void loadPrPreview({
                                remote: nextRemote,
                                base: prBase,
                                preserveEdits: true,
                              });
                            }}
                            options={prPreview.remotes.map((r) => ({
                              value: r.name,
                              label: r.pushUrl ? `${r.name} (${r.pushUrl})` : r.name,
                            }))}
                            className="w-full"
                          />
                        </Field>
                      ) : (
                        <Notice tone="warn" title={t('board.pr.fieldRemote')}>
                          {t('board.pr.noRemotes')}
                        </Notice>
                      )}

                      <Field label={t('board.pr.fieldBase')}>
                        <Input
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
                          className="font-mono-code w-full"
                        />
                      </Field>
                    </div>

                    {/* PR Title & Auto-generated Body */}
                    <Field label={t('board.pr.fieldTitle')}>
                      <Input
                        type="text"
                        data-testid="pr-export-title"
                        value={prTitle}
                        onChange={(e) => {
                          prTitleDirtyRef.current = true;
                          setPrTitle(e.target.value);
                        }}
                        className="w-full"
                      />
                    </Field>

                    <Field label={t('board.pr.fieldBody')}>
                      <Textarea
                        data-testid="pr-export-body"
                        rows={5}
                        value={prBody}
                        onChange={(e) => {
                          prBodyDirtyRef.current = true;
                          setPrBody(e.target.value);
                        }}
                        className="font-mono-code w-full"
                      />
                    </Field>

                    {/* Draft PR switch */}
                    <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 px-2.5 py-2">
                      <Field
                        layout="row"
                        label={t('board.pr.fieldDraft')}
                        description={t('board.pr.fieldDraftHint')}
                      >
                        <Switch
                          checked={prDraft}
                          onChange={setPrDraft}
                          data-testid="pr-export-draft"
                          size="sm"
                        />
                      </Field>
                    </div>

                    {/* Blockers / Warnings */}
                    {prPreview.blockers.length > 0 && (
                      <Notice data-testid="pr-export-blockers" tone="danger">
                        <ul className="space-y-1">
                          {prPreview.blockers.map((b, idx) => (
                            <li key={idx}>{b}</li>
                          ))}
                        </ul>
                      </Notice>
                    )}

                    {prPreview.warnings.length > 0 && (
                      <Notice data-testid="pr-export-warnings" tone="warn">
                        <ul className="space-y-1">
                          {prPreview.warnings.map((w, idx) => (
                            <li key={idx}>{w}</li>
                          ))}
                        </ul>
                      </Notice>
                    )}

                    {prExportError && (
                      <Notice data-testid="pr-export-error" tone="danger" className="[overflow-wrap:anywhere]">
                        {prExportError}
                      </Notice>
                    )}

                    {/* Explicit remote-push confirmation footer */}
                    <div
                      data-testid="pr-export-confirm-box"
                      className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2"
                    >
                      <span className="min-w-0 flex-1 text-12 text-[var(--text-primary)]">
                        {t('board.pr.pushWarning', {
                          branch: prPreview.sourceBranch,
                          remote: prRemote || prPreview.defaultRemote || 'origin',
                          base: prBase || prPreview.baseBranch,
                          sha: shortSha(prPreview.headSha),
                        })}
                      </span>
                      {/* 展开 PR 面板时底部已有「批准合并」这个强调操作，这里用 secondary，一处只留一个 tinted */}
                      <Button
                        variant="secondary"
                        size="lg"
                        data-testid="pr-export-confirm-button"
                        disabled={!canConfirmPrExport || prExporting || prLoading}
                        onClick={() => void handleConfirmExportPr()}
                      >
                        {prExporting ? (
                          <Loader2 className="animate-spin" aria-hidden="true" />
                        ) : (
                          <GitPullRequest aria-hidden="true" />
                        )}
                        <span>
                          {prExporting
                            ? t('board.pr.exporting')
                            : prDraft
                              ? t('board.pr.confirmDraftButton')
                              : t('board.pr.confirmButton')}
                        </span>
                      </Button>
                    </div>
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
