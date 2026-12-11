import { useState, useEffect, useCallback, useRef } from 'react';
import {
  ArrowRightIcon,
  BranchIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CommitIcon,
  CopyIcon,
  ErrorIcon,
  FileIcon,
  InfoIcon,
  LoadingIcon,
  LockIcon,
  MergeIcon,
  OptionsIcon,
  PlayIcon,
  PullRequestIcon,
  RefreshIcon,
  ResetIcon,
  ShieldWarningIcon,
  SparklesIcon,
  SuccessIcon,
  WarningIcon,
  WrapTextIcon,
} from '../ui/icons';
import {
  DEFAULT_MERGE_AUTHORITY,
  buildRecommendedMergeCommitMessage,
  getTaskExternalPr,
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
import { Field } from '../ui/field';
import { Input, Textarea } from '../ui/input';
import { ListRow } from '../ui/list-row';
import { Select } from '../ui/listbox';
import { Banner, Notice } from '../ui/notice';
import { DetailRow, DetailRows, DetailSection, Property, PropertyList, detailRevealClass } from '../ui/detail';
import { SegmentedControl } from '../ui/segmented-control';
import { Spinner } from '../ui/spinner';
import { Switch } from '../ui/switch';
import { ToggleButton } from '../ui/toggle-button';
import { Tooltip } from '../ui/tooltip';
import { UnifiedDiffViewer, type UnifiedDiffLine } from '../common/UnifiedDiffViewer';
import { ExternalPrMergeGateCard } from './ExternalPrMergeGateCard';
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


interface MergeGateCardProps {
  workspaceId: string;
  task: Task;
  onMerged?: (updatedTask: Task) => void;
  onPrExported?: (updatedTask: Task) => void;
  onExternalPrUpdated?: (updatedTask: Task) => void;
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
        <div role="status" className="flex items-center gap-2 px-3 py-3 text-12 text-[var(--text-muted)] @[34rem]:px-5">
          <Spinner decorative />
          <span>{t('board.merge.diff.loading')}</span>
        </div>
      )}

      {!loading && error && (
        <Notice tone="danger" className="mx-3 my-3 [overflow-wrap:anywhere] @[34rem]:mx-5">
          {t('board.merge.diff.loadFailed', { error })}
        </Notice>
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

  // 合并检查：按后端预览的结构化字段分三类——挡合并（红）、可放行（校验，黄）、只提醒（评审，黄），通过的打勾。
  // 已经由结构化字段说明过的警告不再重复，其余警告照原文列出
  const sameBranch = Boolean(preview && preview.sourceBranch === preview.targetBranch);
  const nothingToMerge = Boolean(preview && (sameBranch || preview.aheadCount <= 0));
  // 只在对应的那一行确实显示时才略去这条警告：后端只给了警告、字段没置上时，原文照样列出
  const blockersShown = Boolean(preview && !pendingFinalization);
  const remainingWarnings = preview
    ? preview.warnings.filter((w) => {
        const exact = EXACT_MERGE_WARNING_KEYS[w];
        // 分支相同本身就没有可合入的提交，「分支相同」那一行已经说了
        if (exact === 'board.merge.warning.noCommits') return !(blockersShown && (sameBranch || preview.aheadCount <= 0));
        if (exact === 'board.merge.warning.worktreeDirty') return !(blockersShown && preview.hasWorktreeChanges);
        if (exact === 'board.merge.warning.mainRepoDirty') return !(blockersShown && preview.hasMainRepoChanges);
        // 校验、评审两行一直在，说的就是这两条
        if (exact === 'board.merge.warning.unverified' || exact === 'board.merge.warning.unreviewed') return false;
        if (SAME_BRANCH_WARNING_RE.test(w)) return !(blockersShown && sameBranch);
        if (POTENTIAL_CONFLICTS_WARNING_RE.test(w)) return !(blockersShown && preview.conflictFiles.length > 0);
        if (CONFLICT_INDETERMINATE_WARNING_RE.test(w)) return !preview.conflictCheckIndeterminate;
        return true;
      })
    : [];
  const shaPair = (bound: string | undefined) =>
    t('board.merge.check.boundVsHead', {
      bound: bound ? `@${shortSha(bound)}` : '—',
      head: trustHeadSha ? `@${shortSha(trustHeadSha)}` : '—',
    });
  const blockIcon = <ErrorIcon aria-hidden="true" className="text-[var(--danger-fg)]" />;
  // 只有需要处理的才上色：红色挡住合并，黄色提醒；通过的、只是说明情况的用中性色
  const okIcon = <SuccessIcon aria-hidden="true" className="text-[var(--text-muted)]" />;
  const remindIcon = <WarningIcon aria-hidden="true" className="text-[var(--warn-fg)]" />;
  const infoIcon = <InfoIcon aria-hidden="true" className="text-[var(--text-faint)]" />;

  // 校验、评审两行：需要处理（过期、缺失）时排在提醒里，否则和通过的放在一起
  const verifyNeedsAttention = verifyStatus === 'stale' || verifyStatus === 'missing';
  const reviewNeedsAttention = reviewStatus === 'stale' || reviewStatus === 'missing';
  const verifyRow = (
    <DetailRow
      data-testid="merge-trust-verify"
      data-status={verifyStatus}
      title={
        verifyStatus === 'aligned'
          ? t('board.merge.check.verifyAligned')
          : verifyStatus === 'optional'
            ? t('board.merge.check.verifyOptional')
            : verifyStatus === 'stale' || verifyStatus === 'missing'
              ? t('board.merge.warning.unverified')
              : t('board.merge.trustStrip.verify')
      }
      icon={
        verifyStatus === 'aligned'
          ? okIcon
          : verifyStatus === 'optional' || verifyStatus === 'pending'
            ? infoIcon
            : remindIcon
      }
      description={
        <>
          {verifyStatus === 'aligned' && effectiveTask.verifiedSha && (
            <code className="font-mono-code">@{shortSha(effectiveTask.verifiedSha)}</code>
          )}
          {verifyStatus === 'optional' && t('board.merge.check.verifyOptionalDesc')}
          {verifyStatus === 'stale' && shaPair(effectiveTask.verifiedSha)}
          {verifyStatus === 'pending' && (
            <>
              {effectiveTask.verifiedSha && <code className="font-mono-code">@{shortSha(effectiveTask.verifiedSha)} </code>}
              {t('board.merge.check.pendingDesc')}
            </>
          )}
          {needsVerificationOverride && (
            <span className="block">{t('board.merge.check.verifyOverride')}</span>
          )}
        </>
      }
      meta={
        shouldLoadPreview &&
        !isAlreadyMerged && (
          <Button
            variant="secondary"
            size="sm"
            data-testid="merge-run-verify-btn"
            disabled={verifying || merging}
            onClick={() => void handleRunVerify()}
            title={t('board.merge.trustStrip.runVerifyTitle')}
          >
            {verifying ? <LoadingIcon className="animate-spin" aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
            <span>{verifying ? t('board.drawer.action.verifying') : t('board.drawer.action.runVerify')}</span>
          </Button>
        )
      }
    />
  );
  const reviewRow = (
    <DetailRow
      data-testid="merge-trust-review"
      data-status={reviewStatus}
      title={
        reviewStatus === 'aligned'
          ? t('board.merge.check.reviewAligned')
          : reviewStatus === 'stale' || reviewStatus === 'missing'
            ? t('board.merge.warning.unreviewed')
            : t('board.merge.trustStrip.review')
      }
      icon={reviewStatus === 'aligned' ? okIcon : reviewStatus === 'pending' ? infoIcon : remindIcon}
      description={
        reviewStatus === 'aligned' ? (
          effectiveTask.reviewedSha && <code className="font-mono-code">@{shortSha(effectiveTask.reviewedSha)}</code>
        ) : reviewStatus === 'pending' ? (
          <>
            {effectiveTask.reviewedSha && <code className="font-mono-code">@{shortSha(effectiveTask.reviewedSha)} </code>}
            {t('board.merge.check.pendingDesc')}
          </>
        ) : (
          <>
            {reviewStatus === 'stale' && <span className="block">{shaPair(effectiveTask.reviewedSha)}</span>}
            {t('board.merge.check.remindOnly')}
          </>
        )
      }
    />
  );

  return (
    <section
      data-testid="merge-gate-card"
      className="@container flex h-full min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* 摘要和合并检查固定在滚动区外：往下看差异时校验入口和提交对照一直在，吸顶的文件头也压不住它们。
          内容多时这一块自己滚动，最多占一半高度；下面的变更文件在滚动区里，文件头吸顶，合并操作固定在底部 */}
      <div
        data-testid="merge-gate-header"
        className="grid max-h-[50%] shrink-0 gap-6 overflow-y-auto border-b border-[var(--border-subtle)] px-4 pt-5 pb-4 @[34rem]:px-5"
      >
            <PropertyList>
              <Property label={t('board.merge.prop.merge')} icon={<BranchIcon />}>
                {preview ? (
                  <span className="flex min-w-0 items-center gap-1.5">
                    <code className="font-mono-code min-w-0 truncate text-12" title={preview.sourceBranch}>
                      {preview.sourceBranch}
                    </code>
                    <ArrowRightIcon aria-hidden="true" className="size-3 shrink-0 text-[var(--text-faint)]" />
                    <code className="font-mono-code min-w-0 truncate text-12" title={preview.targetBranch}>
                      {preview.targetBranch}
                    </code>
                  </span>
                ) : (
                  <span className="text-[var(--text-faint)]">—</span>
                )}
              </Property>
              <Property
                label={t('board.merge.prop.commit')}
                icon={<CommitIcon />}
                data-testid="merge-trust-head"
                title={trustHeadSha || undefined}
              >
                {trustHeadSha ? (
                  <code data-testid={preview ? 'merge-head-sha' : undefined} className="font-mono-code text-12 tabular-nums">
                    {shortSha(trustHeadSha)}
                  </code>
                ) : (
                  <span className="text-[var(--text-faint)]">—</span>
                )}
                {preview && (
                  <>
                    <span className="text-12 tabular-nums text-[var(--text-muted)]">
                      {t('board.merge.aheadBehind', { ahead: preview.aheadCount, behind: preview.behindCount })}
                    </span>
                    <Button
                      size="sm"
                      iconOnly
                      onClick={() => void copySha(preview.headSha)}
                      aria-label={t('board.merge.copyHeadShaTitle', { sha: preview.headSha })}
                      title={copiedSha ? t('copyBtn.copied') : t('board.merge.copyHeadShaTitle', { sha: preview.headSha })}
                      className={copiedSha ? undefined : detailRevealClass}
                    >
                      {copiedSha ? <CheckIcon className="text-[var(--ok-fg)]" /> : <CopyIcon />}
                    </Button>
                  </>
                )}
              </Property>
              {preview && (
                <Property label={t('board.merge.prop.changes')} icon={<FileIcon />}>
                  {preview.filesChanged.length === 0 ? (
                    <span className="text-[var(--text-muted)]">{t('board.merge.noFiles')}</span>
                  ) : (
                    <>
                      <span className="tabular-nums">{t('board.merge.filesSummary', { count: preview.filesChanged.length })}</span>
                      <span className="font-mono-code tabular-nums text-12">
                        <span className="text-[var(--diff-add-fg)]">+{totalInsertions}</span>{' '}
                        <span className="text-[var(--diff-del-fg)]">−{totalDeletions}</span>
                      </span>
                    </>
                  )}
                </Property>
              )}
              <Property label={t('board.merge.prop.policy')} icon={<LockIcon />}>
                <span>{t('board.merge.localOnly')}</span>
                <span aria-hidden="true" className="text-[var(--text-faint)]">·</span>
                <span
                  data-testid="merge-authority-badge"
                  title={t('board.merge.authorityTitle', { authority: authorityLabel })}
                  className="inline-flex items-center gap-1 text-[var(--text-secondary)]"
                >
                  {effectiveMergeAuthority === 'advisor' && (
                    <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
                  )}
                  {t('board.merge.authorityValue', { authority: authorityLabel })}
                </span>
              </Property>
              {effectiveTask.prUrl && isSafeHttpUrl(effectiveTask.prUrl) && (
                <Property label={t('board.pr.drawerField')} icon={<PullRequestIcon />}>
                  <TaskPrBadge task={effectiveTask} testId="merge-gate-pr-badge" />
                </Property>
              )}
            </PropertyList>

            <DetailSection
              data-testid="merge-sha-trust-strip"
              aria-label={t('board.merge.trustStrip.ariaLabel')}
              title={t('board.merge.checks.title')}
              actions={
                shouldLoadPreview && (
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
                      {loading ? <LoadingIcon className="animate-spin" /> : <RefreshIcon />}
                    </Button>
                  </Tooltip>
                )
              }
            >
              <DetailRows>
                {/* 挡合并：任意一条在就不能本地合并 */}
                {preview && !pendingFinalization && sameBranch && (
                  <DetailRow
                    icon={blockIcon}
                    title={t('board.merge.warning.sameBranch', { source: preview.sourceBranch, target: preview.targetBranch })}
                    description={t('board.merge.check.blocks')}
                  />
                )}
                {preview && !pendingFinalization && !sameBranch && preview.aheadCount <= 0 && (
                  <DetailRow icon={blockIcon} title={t('board.merge.warning.noCommits')} description={t('board.merge.check.blocks')} />
                )}
                {preview && !pendingFinalization && preview.conflictFiles.length > 0 && (
                  <DetailRow
                    icon={blockIcon}
                    title={t('board.merge.blocker.conflicts', { count: preview.conflictFiles.length })}
                    description={
                      <span className="font-mono-code [overflow-wrap:anywhere]">
                        {t('board.merge.conflictsList', { files: preview.conflictFiles.join(', ') })}
                      </span>
                    }
                  />
                )}
                {preview && !pendingFinalization && preview.hasWorktreeChanges && (
                  <DetailRow icon={blockIcon} title={t('board.merge.warning.worktreeDirty')} description={t('board.merge.blocker.worktreeDirty')} />
                )}
                {preview && !pendingFinalization && preview.hasMainRepoChanges && (
                  <DetailRow icon={blockIcon} title={t('board.merge.warning.mainRepoDirty')} description={t('board.merge.blocker.mainDirty')} />
                )}
                {preview && !pendingFinalization && strategy === 'ff-only' && !preview.canFastForward && (
                  <DetailRow icon={blockIcon} title={t('board.merge.blocker.fastForward')} description={t('board.merge.check.blocks')} />
                )}
                {preview?.conflictCheckIndeterminate && (
                  <DetailRow
                    data-testid="merge-conflict-indeterminate"
                    icon={<ShieldWarningIcon aria-hidden="true" className="text-[var(--danger-fg)]" />}
                    title={t('board.merge.indeterminate.title')}
                    description={preview.conflictCheckError || t('board.merge.indeterminate.fallback')}
                  />
                )}
                {!task.mergedSha && advisorOnlyAuthority && (
                  <DetailRow
                    data-testid="merge-advisor-authority-notice"
                    icon={<SparklesIcon aria-hidden="true" className="text-[var(--text-muted)]" />}
                    title={t('board.merge.advisorNotice.title')}
                    description={
                      <>
                        {t('board.merge.advisorNotice.part1')}
                        <span className="font-medium">{t('settings.policy.mergeAuthority.advisor')}</span>
                        {t('board.merge.advisorNotice.part2')}
                        <code className="font-mono-code">24h tasks merge</code>
                        {t('board.merge.advisorNotice.part3')}
                      </>
                    }
                  />
                )}
                {remainingWarnings.map((warning, index) => (
                  <DetailRow
                    key={`warning-${index}`}
                    icon={pendingFinalization ? infoIcon : remindIcon}
                    title={localizeMergeWarning(warning, locale)}
                  />
                ))}

                {verifyNeedsAttention && verifyRow}
                {reviewNeedsAttention && reviewRow}

                {/* 通过和只是说明情况的放在最后，图标中性：校验、评审（已对齐或可选）、工作区干净、冲突 */}
                {!verifyNeedsAttention && verifyRow}
                {!reviewNeedsAttention && reviewRow}
                {preview && !preview.hasWorktreeChanges && !preview.hasMainRepoChanges && (
                  <DetailRow icon={okIcon} title={t('board.merge.check.treeClean')} />
                )}
                {preview && nothingToMerge && (
                  <DetailRow
                    icon={infoIcon}
                    title={t('board.merge.check.conflictsNotChecked')}
                    description={t('board.merge.check.conflictsNotCheckedDesc')}
                  />
                )}
                {preview && !nothingToMerge && preview.conflictFiles.length === 0 && !preview.conflictCheckIndeterminate && (
                  <DetailRow icon={okIcon} title={t('board.merge.check.noConflicts', { target: preview.targetBranch })} />
                )}
              </DetailRows>
            </DetailSection>
      </div>

      <div data-testid="merge-gate-scroll-body" className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex min-w-0 flex-col gap-6 px-4 py-5 empty:hidden @[34rem]:px-5">
          {isUnbranchedInbox && (
            <Notice data-testid="merge-gate-inbox-guidance" icon={<BranchIcon />} title={t('board.merge.inbox.title')}>
              <p className="mt-0.5">{t('board.merge.inbox.desc')}</p>
            </Notice>
          )}

          {isAlreadyMerged && task.mergedSha && (
            <Notice data-testid="merge-gate-merged-banner" tone="ok">
              {t('board.merge.alreadyMergedPrefix')}
              <code className="font-mono-code font-semibold">{shortSha(task.mergedSha)}</code>
              {t('board.merge.alreadyMergedSuffix')}
            </Notice>
          )}

          {shouldLoadPreview && loading && !preview && (
            <div role="status" className="flex items-center gap-2 py-4 text-12 text-[var(--text-muted)]">
              <Spinner size={16} decorative />
              <span>{t('board.merge.loadingPreview')}</span>
            </div>
          )}

          {shouldLoadPreview && previewError && (
            <Notice tone="danger" className="[overflow-wrap:anywhere]">
              {previewError}
            </Notice>
          )}

          {shouldLoadPreview && preview && preview.filesChanged.length > 0 && (
            <DetailSection
              title={t('board.merge.files.title')}
              count={preview.filesChanged.length}
              actions={
                <>
                  <ToggleButton
                    size="sm"
                    pressed={wrapLines}
                    onClick={() => setWrapLines((v) => !v)}
                    title={wrapLines ? t('board.merge.files.disableWrapTitle') : t('board.merge.files.enableWrapTitle')}
                  >
                    <WrapTextIcon aria-hidden="true" />
                    <span>{t('board.merge.files.wrap')}</span>
                  </ToggleButton>
                  <Button variant="secondary" size="sm" data-testid="diff-toggle-all" onClick={handleToggleAllFiles}>
                    {allFilesExpanded ? t('board.merge.files.collapseAll') : t('board.merge.files.expandAll')}
                  </Button>
                </>
              }
            >
              <div className="-mx-2">
                {preview.filesChanged.map((f, index) => {
                  const isExpanded = Boolean(expandedFiles[f.path]);
                  const singleEntry = singleFileDiffs[f.path];
                  const matchedFromFull = fullDiff?.files.find((df) => df.path === f.path || df.oldPath === f.path);
                  const matchedFromSingle = singleEntry?.response?.files.find(
                    (df) => df.path === f.path || df.oldPath === f.path,
                  );
                  const resolvedDiffFile = (matchedFromSingle ?? matchedFromFull ?? null) as DiffFileWithOptionalTruncated | null;
                  const resolvedDiffResponse = singleEntry?.response ?? fullDiff;
                  const resolvedLoading = Boolean(singleEntry?.loading || fullDiffLoading);
                  const resolvedError = singleEntry ? singleEntry.error : fullDiffError;
                  const isBinary = Boolean(
                    resolvedDiffFile?.isBinary ||
                      isBinaryInDiffStat(preview.diffStat, f.path) ||
                      f.status?.toLowerCase() === 'binary',
                  );
                  const chip = getFileStatusChip(resolvedDiffFile?.status ?? f.status, isBinary, t);
                  const filePath = f.path ?? '';
                  const slash = filePath.lastIndexOf('/');
                  return (
                    <div key={f.path}>
                      {/* 文件头在滚动区里吸顶：不透明底，免得差异从下面透出来 */}
                      <div className="sticky top-0 z-10 bg-[var(--bg-surface)]">
                        <ListRow
                          density="compact"
                          data-testid={`diff-file-toggle-${index}`}
                          aria-expanded={isExpanded}
                          onClick={() => handleToggleFileDiff(f.path)}
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-2">
                            {isExpanded ? (
                              <ChevronDownIcon className="size-3.5 text-[var(--text-muted)]" />
                            ) : (
                              <ChevronRightIcon className="size-3.5 text-[var(--text-muted)]" />
                            )}
                            <Badge tone={chip.tone} title={chip.title}>
                              {chip.code}
                            </Badge>
                            <span className="font-mono-code truncate text-12 text-[var(--text-primary)]" title={filePath}>
                              {slash >= 0 && <span className="text-[var(--text-muted)]">{filePath.slice(0, slash + 1)}</span>}
                              {filePath.slice(slash + 1)}
                            </span>
                          </span>
                          {isBinary ? (
                            <span className="shrink-0 text-12 text-[var(--text-muted)]">{t('board.merge.files.binary')}</span>
                          ) : (
                            <span className="font-mono-code tabular-nums shrink-0 text-11">
                              <span className="text-[var(--diff-add-fg)]">+{f.insertions}</span>{' '}
                              <span className="text-[var(--diff-del-fg)]">−{f.deletions}</span>
                            </span>
                          )}
                        </ListRow>
                      </div>
                      {isExpanded && (
                        <div className="px-2 pt-1 pb-2">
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
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </DetailSection>
          )}
        </div>
      </div>

      {/* Fixed Bottom Merge Action Bar */}
      {shouldLoadPreview && preview && !effectiveTask.mergedSha && (
        <div
          data-testid="merge-gate-footer"
          className={`grid shrink-0 gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 @[34rem]:px-5 ${
            prPanelOpen ? 'max-h-[65vh] overflow-y-auto' : ''
          }`}
        >
          {/* 导出 PR 的预览与确认：打开后在操作行上方，和本地合并分开（人工旁路，推送到远端） */}
          {prPanelOpen && (
            <div
              data-testid="pr-export-panel"
              className="grid max-h-[52vh] gap-3 overflow-y-auto border-b border-[var(--border-subtle)] pb-3 text-12"
            >
              <p className="text-12 text-[var(--text-muted)]">{t('board.pr.sectionSubtitle')}</p>
              {prLoading && !prPreview ? (
                <div role="status" className="flex items-center gap-2 py-2 text-[var(--text-muted)]">
                  <Spinner decorative />
                  <span>{t('board.pr.loadingPreview')}</span>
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
                          <SuccessIcon aria-hidden="true" />
                          <span>{t('board.pr.ghReady', { version: prPreview.ghVersion ?? 'gh' })}</span>
                        </>
                      ) : (
                        <>
                          <WarningIcon aria-hidden="true" />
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
                      {prLoading ? <LoadingIcon className="animate-spin" /> : <RefreshIcon />}
                      <span>{t('board.pr.refreshPreview')}</span>
                    </Button>
                  </div>

                  {prPreview.ghGuidance && (
                    <Notice data-testid="pr-export-gh-guidance" tone="warn">
                      {prPreview.ghGuidance}
                    </Notice>
                  )}

                  {/* Remote & Base branch */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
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
                  <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 px-3 py-2">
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
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2"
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
                        <LoadingIcon className="animate-spin" aria-hidden="true" />
                      ) : (
                        <PullRequestIcon aria-hidden="true" />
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

          {/* Collapsible Merge Options Disclosure */}
          {optionsOpen && !confirmOpen && (
            <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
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
              className="grid gap-1.5"
            >
              <Field
                id="task-merge-message"
                label={t('board.merge.commitMessage.label')}
                labelAction={
                  strategy !== 'ff-only' &&
                  isCommitMessageEdited && (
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
                      <ResetIcon aria-hidden="true" />
                      <span>{t('board.merge.commitMessage.reset')}</span>
                    </Button>
                  )
                }
                error={
                  strategy !== 'ff-only' && commitMessageError ? (
                    <span data-testid="merge-commit-message-error">{commitMessageError}</span>
                  ) : undefined
                }
              >
                {strategy === 'ff-only' ? (
                  <Notice data-testid="merge-commit-message-ff-notice">
                    {t('board.merge.commitMessage.ffOnlyNotice')}
                  </Notice>
                ) : (
                  <Textarea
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
                    className="font-mono-code"
                  />
                )}
              </Field>

              {strategy !== 'ff-only' &&
                preview.commitMessageHint &&
                preview.commitMessageHint.reasons.length > 0 && (
                  <Notice data-testid="merge-commit-message-hint" tone="info">
                    {t('board.merge.commitMessage.hint', {
                      reasons: formatCommitMessageHintReasons(preview.commitMessageHint.reasons),
                    })}
                  </Notice>
                )}
            </div>
          )}

          {/* Step 1 vs Step 2 SHA-Pinned Confirmation */}
          {!confirmOpen ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  disabled={advisorOnlyAuthority}
                  aria-expanded={optionsOpen}
                  onClick={() => setOptionsOpen((v) => !v)}
                >
                  <OptionsIcon aria-hidden="true" />
                  <span>{t('board.merge.options.button')}</span>
                  <Badge>{t(STRATEGY_LABEL_KEYS[strategy])}</Badge>
                </Button>
                {/* 导出 PR 是独立的人工旁路入口，不是合并方式 */}
                <span data-testid="pr-export-section" className="contents">
                  <Button
                    variant="secondary"
                    data-testid="pr-export-toggle"
                    aria-expanded={prPanelOpen}
                    title={t('board.pr.sectionSubtitle')}
                    onClick={handleTogglePrPanel}
                  >
                    <PullRequestIcon aria-hidden="true" />
                    <span>
                      {prPanelOpen
                        ? t('board.pr.toggleClose')
                        : effectiveTask.prUrl
                          ? t('board.pr.toggleUpdate')
                          : t('board.pr.toggleOpen')}
                    </span>
                  </Button>
                </span>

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
                      className="inline-flex cursor-pointer items-center gap-1 text-12 text-[var(--text-secondary)] select-none"
                    >
                      <WarningIcon className="size-3 shrink-0 text-[var(--warn-fg)]" aria-hidden="true" />
                      {t('board.merge.allowUnverified')}
                    </label>
                  </div>
                )}
              </div>

              <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
                {!canApproveMerge && mergeBlockerReason && !advisorOnlyAuthority && (
                  <span
                    data-testid="merge-blocker-hint"
                    className="inline-flex max-w-full items-center gap-1 text-12 text-[var(--text-secondary)]"
                  >
                    {/* 真正挡住合并的用红色；只差放行校验的用黄色 */}
                    {hasHardMergeBlocker ? (
                      <ErrorIcon className="size-3 shrink-0 text-[var(--danger-fg)]" aria-hidden="true" />
                    ) : (
                      <WarningIcon className="size-3 shrink-0 text-[var(--warn-fg)]" aria-hidden="true" />
                    )}
                    <span className="[overflow-wrap:anywhere]">{mergeBlockerReason}</span>
                  </span>
                )}
                <Button
                  variant="tinted"
                  data-testid="merge-approve-start"
                  disabled={!approvalEnabled}
                  title={mergeBlockerReason ?? undefined}
                  onClick={() => {
                    setOptionsOpen(false);
                    setConfirmOpen(true);
                  }}
                  className="max-w-full"
                >
                  <MergeIcon />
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
              className="flex flex-wrap items-center justify-between gap-3 text-12"
            >
              <div className="min-w-0 [overflow-wrap:anywhere] text-[var(--text-primary)]">
                <span className="font-semibold">{t('board.merge.confirm.mergePrefix')}</span>
                <code className="font-mono-code font-semibold">{preview.sourceBranch}</code>
                <span className="mx-1 text-[var(--text-muted)]">&rarr;</span>
                <code className="font-mono-code font-semibold">{preview.targetBranch}</code>
                <span className="mx-1 text-[var(--text-muted)]">@</span>
                <code className="font-mono-code tabular-nums font-semibold">{shortSha(preview.headSha)}</code>
                <span className="ml-1.5 text-[var(--text-secondary)]">
                  {t('board.merge.confirm.localNoPush')}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  disabled={merging}
                  onClick={() => setConfirmOpen(false)}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  variant="tinted"
                  data-testid="confirm-merge-button"
                  disabled={!approvalEnabled || Boolean(commitMessageError)}
                  onClick={() => void handleConfirmMerge()}
                >
                  <SuccessIcon />
                  <span>
                    {merging ? t('board.merge.confirm.merging') : t('board.merge.confirm.button')}
                  </span>
                </Button>
              </div>
            </div>
          )}

        </div>
      )}
    </section>
  );
}
