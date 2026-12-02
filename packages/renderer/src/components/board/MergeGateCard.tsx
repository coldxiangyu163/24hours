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
  Loader2,
  Lock,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  WrapText,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_MERGE_AUTHORITY,
  type DiffLine,
  type MergeAuthority,
  type MergePreview,
  type MergeStrategy,
  type Task,
  type TaskDiffFile,
  type TaskDiffResponse,
} from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { useI18n, type TranslationKey, type TranslationParams } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { shortSha } from '../../utils/format';
import { useCopyFeedback } from '../common/CopyButton';
import { Switch } from '../common/Switch';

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
  { labelKey: TranslationKey; badgeClass: string; shaClass: string }
> = {
  aligned: {
    labelKey: 'board.merge.trustStrip.aligned',
    badgeClass: 'bg-emerald-500/[0.12] text-emerald-700 dark:text-emerald-400',
    shaClass: 'text-emerald-700 dark:text-emerald-300',
  },
  stale: {
    labelKey: 'board.merge.trustStrip.stale',
    badgeClass: 'bg-amber-500/[0.14] text-amber-700 dark:text-amber-300',
    shaClass: 'text-amber-700 dark:text-amber-300',
  },
  missing: {
    labelKey: 'board.merge.trustStrip.missing',
    badgeClass: 'bg-[var(--bg-elevated)] text-[var(--text-muted)]',
    shaClass: 'text-[var(--text-faint)]',
  },
  optional: {
    labelKey: 'board.merge.trustStrip.optional',
    badgeClass: 'bg-emerald-500/[0.08] text-emerald-700 dark:text-emerald-400',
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
  onMerged: (updatedTask: Task) => void;
  onPreviewSummary?: (summary: MergePreviewSummary | null) => void;
}

type DiffFileWithOptionalTruncated = TaskDiffFile & {
  truncated?: boolean;
};

type DiffLineCompat = DiffLine & {
  oldLine?: number | null;
  newLine?: number | null;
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

const STRATEGY_LABELS: Record<MergeStrategy, string> = {
  merge: '--no-ff',
  'ff-only': 'ff-only',
  squash: 'Squash',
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
    className: 'bg-amber-500/[0.12] text-amber-700 dark:text-amber-400',
    title: t('board.merge.fileStatus.modified'),
  };
}

function getLinePrefix(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return '+';
    case 'del':
      return '-';
    case 'meta':
      return '\\';
    default:
      return ' ';
  }
}

function getGutterClass(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return 'bg-emerald-500/[0.16] text-emerald-700/80 dark:text-emerald-300/80';
    case 'del':
      return 'bg-rose-500/[0.16] text-rose-700/80 dark:text-rose-300/80';
    default:
      return 'bg-[var(--bg-rail)]/60 text-[var(--text-faint)]';
  }
}

function getPrefixCellClass(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return 'bg-emerald-500/[0.08] text-emerald-700 dark:text-emerald-400';
    case 'del':
      return 'bg-rose-500/[0.08] text-rose-700 dark:text-rose-400';
    case 'meta':
      return 'bg-[var(--bg-elevated)]/50 text-[var(--text-muted)]';
    default:
      return 'text-[var(--text-faint)]';
  }
}

function getCodeCellClass(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return 'bg-emerald-500/[0.08] text-[var(--text-primary)]';
    case 'del':
      return 'bg-rose-500/[0.08] text-[var(--text-primary)]';
    case 'meta':
      return 'bg-[var(--bg-elevated)]/50 italic text-[var(--text-muted)]';
    default:
      return 'text-[var(--text-secondary)]';
  }
}

interface InlineFileDiffProps {
  filePath: string;
  diffResponse: TaskDiffResponse | null;
  diffFile: DiffFileWithOptionalTruncated | null;
  loading: boolean;
  error: string | null;
  wrapLines: boolean;
  t: TranslateFn;
}

function InlineFileDiff({
  filePath,
  diffResponse,
  diffFile,
  loading,
  error,
  wrapLines,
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
        <div className="flex items-center gap-2 px-5 py-3 text-xs text-[var(--text-muted)]">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-500" />
          <span>{t('board.merge.diff.loading')}</span>
        </div>
      )}

      {!loading && error && (
        <div className="px-5 py-2.5 text-xs text-rose-600 dark:text-rose-400">
          {t('board.merge.diff.loadFailed', { error })}
        </div>
      )}

      {isTruncated && (
        <div
          data-testid="diff-truncated-banner"
          className="flex items-center gap-1.5 border-b border-amber-500/20 bg-amber-500/[0.08] px-5 py-1.5 text-[0.6875rem] text-amber-800 dark:text-amber-200"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
          <span>
            {diffResponse?.truncatedReason || t('board.merge.diff.truncatedFallback')}
          </span>
        </div>
      )}

      {!loading && !error && !diffFile && (
        <div className="px-5 py-3 text-xs text-[var(--text-muted)]">
          {t('board.merge.diff.noHunks')}
        </div>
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
        <div className="overflow-x-auto">
          <table className="font-mono-code w-full border-collapse text-xs leading-[1.25rem]">
            <tbody>
              {diffFile.hunks.map((hunk, hunkIdx) => (
                <DiffHunkRows
                  key={`${filePath}-hunk-${hunkIdx}`}
                  hunkHeader={hunk.header}
                  lines={hunk.lines}
                  wrapLines={wrapLines}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function DiffHunkRows({
  hunkHeader,
  lines,
  wrapLines,
}: {
  hunkHeader: string;
  lines: readonly DiffLineCompat[];
  wrapLines: boolean;
}) {
  return (
    <>
      <tr className="bg-[var(--bg-elevated)] text-[var(--text-muted)]">
        <td
          colSpan={4}
          className="select-none border-y border-[var(--border-subtle)] px-4 py-1 text-[0.6875rem] font-medium"
        >
          {hunkHeader}
        </td>
      </tr>
      {lines.map((line, lineIdx) => {
        const oldNum = line.oldLineNumber ?? line.oldLine ?? null;
        const newNum = line.newLineNumber ?? line.newLine ?? null;
        const prefix = getLinePrefix(line.kind);
        const gutterClass = getGutterClass(line.kind);
        const prefixClass = getPrefixCellClass(line.kind);
        const codeClass = getCodeCellClass(line.kind);

        return (
          <tr key={lineIdx}>
            <td
              className={`tabular-nums w-11 min-w-[44px] select-none border-r border-[var(--border-subtle)]/60 px-2 text-right align-top text-[0.6875rem] ${gutterClass}`}
            >
              {oldNum ?? ''}
            </td>
            <td
              className={`tabular-nums w-11 min-w-[44px] select-none border-r border-[var(--border-subtle)]/60 px-2 text-right align-top text-[0.6875rem] ${gutterClass}`}
            >
              {newNum ?? ''}
            </td>
            <td
              className={`w-5 min-w-[20px] select-none text-center align-top font-medium ${prefixClass}`}
            >
              {prefix}
            </td>
            <td
              className={`pl-2 pr-4 align-top text-xs leading-[1.25rem] ${
                wrapLines ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'
              } ${codeClass}`}
            >
              {line.content}
            </td>
          </tr>
        );
      })}
    </>
  );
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
  onPreviewSummary,
}: MergeGateCardProps) {
  const { t } = useI18n();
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
  const [cleanupWorktree, setCleanupWorktree] = useState(true);
  const [allowUnverified, setAllowUnverified] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [merging, setMerging] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifiedTaskOverride, setVerifiedTaskOverride] = useState<Task | null>(null);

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
    setCleanupWorktree(true);
    setAllowUnverified(false);
    setConfirmOpen(false);
    setOptionsOpen(false);
    setVerifying(false);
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
    setRawPreviewError(null);
    setConfirmOpen(false);
    resetDiffState();
    try {
      const { preview: data } = await apiClient.getMergePreview(workspaceId, task.id);
      if (!mountedRef.current || previewSeqRef.current !== seq) return;
      setPreview(data);
      if (data.pendingFinalizationStrategy) setStrategy(data.pendingFinalizationStrategy);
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

  const ensureFullDiffLoaded = useCallback(async (): Promise<TaskDiffResponse | null> => {
    if (fullDiff) return fullDiff;
    if (fullDiffLoading) return null;
    setFullDiffLoading(true);
    setFullDiffError(null);
    try {
      const res = await apiClient.getTaskDiff(workspaceId, task.id);
      setFullDiff(res);
      return res;
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : t('board.merge.error.taskDiffLoad');
      setFullDiffError(msg);
      return null;
    } finally {
      setFullDiffLoading(false);
    }
  }, [fullDiff, fullDiffLoading, workspaceId, task.id, t]);

  const loadSingleFileDiff = useCallback(
    async (filePath: string) => {
      setSingleFileDiffs((prev) => ({
        ...prev,
        [filePath]: { response: prev[filePath]?.response ?? null, loading: true, error: null },
      }));
      try {
        const res = await apiClient.getTaskDiff(workspaceId, task.id, filePath);
        setSingleFileDiffs((prev) => ({
          ...prev,
          [filePath]: { response: res, loading: false, error: null },
        }));
      } catch (err) {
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
    [workspaceId, task.id, t],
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

  const handleConfirmMerge = async () => {
    if (!preview) return;
    setMerging(true);
    try {
      const res = await apiClient.mergeTask(workspaceId, task.id, {
        expectedHeadSha: preview.headSha,
        strategy,
        commitMessage: commitMessage.trim() || undefined,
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
      }
    } catch (err) {
      pushToast({
        title: t('board.merge.toast.rejectedTitle'),
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setMerging(false);
    }
  };

  const handleRunVerify = async () => {
    if (!shouldLoadPreview || isAlreadyMerged || verifying || merging) return;
    const targetTaskId = task.id;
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
  const pendingFinalization = Boolean(preview?.pendingFinalizationStrategy);
  const hasHardMergeBlocker = preview && !pendingFinalization
    ? preview.sourceBranch === preview.targetBranch ||
      preview.aheadCount <= 0 ||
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
      if (needsVerificationOverride && !allowUnverified) {
        return t('board.merge.blocker.unverified');
      }
    }
    return preview.warnings[0] || t('board.merge.blocker.generic');
  })();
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
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Fixed Gate Summary Header outside the diff scroll container so sticky file headers never overlap */}
      <div
        data-testid="merge-gate-header"
        className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3"
      >
        {/* Row 1: Branch Arrow + Ahead/Behind + Copyable SHA + Refresh | Policy Tags */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {preview ? (
              <>
                <div className="flex min-w-0 items-center gap-1.5 text-xs">
                  <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--accent-fg)]" />
                  <code className="font-mono-code max-w-[200px] truncate font-semibold text-[var(--text-primary)]">
                    {preview.sourceBranch}
                  </code>
                  <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-faint)]" />
                  <code className="font-mono-code max-w-[140px] truncate font-semibold text-[var(--accent-fg)]">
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
                  className={`font-mono-code inline-flex h-6 items-center gap-1 rounded border px-1.5 text-[0.6875rem] font-medium transition ${
                    copiedSha
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-emerald-700 dark:text-emerald-300'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--border-default)]'
                  }`}
                >
                  <span data-testid="merge-head-sha" className="tabular-nums">
                    {shortSha(preview.headSha)}
                  </span>
                  {copiedSha ? (
                    <span className="inline-flex items-center gap-0.5 text-[0.65625rem] font-sans font-medium text-emerald-600 dark:text-emerald-400">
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
                onClick={() => void loadPreview()}
                disabled={loading}
                title={t('board.merge.refreshTitle')}
                aria-label={t('board.merge.refreshTitle')}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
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

        {/* Persistent SHA Trust Strip: exact HEAD vs Verify vs Review comparison + inline Run Verify */}
        <div
          data-testid="merge-sha-trust-strip"
          aria-label={t('board.merge.trustStrip.ariaLabel')}
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)]/70 px-2.5 py-1.5 text-[0.6875rem]"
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

          {shouldLoadPreview && !isAlreadyMerged && (
            <button
              type="button"
              data-testid="merge-run-verify-btn"
              disabled={verifying || merging}
              onClick={() => void handleRunVerify()}
              title={t('board.merge.trustStrip.runVerifyTitle')}
              className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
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

        {/* Row 2: Compact Check Pills (when preview is loaded) */}
        {shouldLoadPreview && preview && (
          <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem]">
            {preview.verificationOptional ? (
              <span
                data-testid="merge-verify-optional-badge"
                className="inline-flex items-center gap-1 rounded-full bg-emerald-500/[0.08] px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-400"
              >
                <ShieldCheck className="h-3 w-3" />
                <span>{t('board.merge.pill.noVerifyScripts')}</span>
              </span>
            ) : preview.shaMatchesVerification ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/[0.08] px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-400">
                <ShieldCheck className="h-3 w-3" />
                <span>{t('board.merge.pill.verified')}</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/[0.10] px-2 py-0.5 font-medium text-amber-700 dark:text-amber-300">
                <AlertTriangle className="h-3 w-3" />
                <span>{t('board.merge.pill.unverified')}</span>
              </span>
            )}

            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ${
                preview.shaMatchesReview
                  ? 'bg-emerald-500/[0.08] text-emerald-700 dark:text-emerald-400'
                  : 'bg-[var(--bg-elevated)] text-[var(--text-muted)]'
              }`}
            >
              <CheckCircle2 className="h-3 w-3" />
              <span>
                {preview.shaMatchesReview
                  ? t('board.merge.pill.reviewed')
                  : t('board.merge.pill.reviewNotShaBound')}
              </span>
            </span>

            {isCleanTree ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/[0.08] px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-400">
                <Check className="h-3 w-3" />
                <span>{t('board.merge.pill.cleanTree')}</span>
              </span>
            ) : (
              <>
                {preview.conflictCheckIndeterminate && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/[0.10] px-2 py-0.5 font-medium text-rose-600 dark:text-rose-400">
                    <ShieldAlert className="h-3 w-3" />
                    <span>{t('board.merge.pill.conflictIndeterminate')}</span>
                  </span>
                )}
                {(preview.hasWorktreeChanges || preview.hasMainRepoChanges) && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/[0.10] px-2 py-0.5 font-medium text-rose-600 dark:text-rose-400">
                    <XCircle className="h-3 w-3" />
                    <span>
                      {preview.hasMainRepoChanges
                        ? t('board.merge.pill.mainRepoDirty')
                        : t('board.merge.pill.worktreeDirty')}
                    </span>
                  </span>
                )}
                {preview.conflictFiles.length > 0 && (
                  <span className="tabular-nums inline-flex items-center gap-1 rounded-full bg-rose-500/[0.10] px-2 py-0.5 font-medium text-rose-600 dark:text-rose-400">
                    <AlertTriangle className="h-3 w-3" />
                    <span>
                      {t('board.merge.pill.conflicts', { count: preview.conflictFiles.length })}
                    </span>
                  </span>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Independent Scrollable Content Area (per-file sticky headers stay strictly below the fixed header) */}
      <div data-testid="merge-gate-scroll-body" className="min-h-0 flex-1 overflow-y-auto">
        {isUnbranchedInbox && (
          <div
            data-testid="merge-gate-inbox-guidance"
            className="mx-5 my-5 flex items-start gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-3.5 text-xs text-[var(--text-secondary)]"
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
            className="mx-5 my-5 flex items-center gap-2.5 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.08] px-4 py-3 text-xs text-emerald-800 dark:text-emerald-300"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
            <span>
              {t('board.merge.alreadyMergedPrefix')}
              <code className="font-mono-code font-semibold">{shortSha(task.mergedSha)}</code>
              {t('board.merge.alreadyMergedSuffix')}
            </span>
          </div>
        )}

        {shouldLoadPreview && loading && !preview && (
          <div className="flex items-center gap-2 px-5 py-8 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin text-emerald-500" />
            <span>{t('board.merge.loadingPreview')}</span>
          </div>
        )}

        {shouldLoadPreview && previewError && (
          <div className="mx-5 my-5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-3 text-xs [overflow-wrap:anywhere] text-[var(--text-secondary)]">
            {previewError}
          </div>
        )}

        {shouldLoadPreview && preview && (
          <div>
            {/* Conditional Full Warning Callouts (ONLY when blocked / dirty / indeterminate / advisor-only) */}
            {(preview.conflictCheckIndeterminate ||
              preview.warnings.length > 0 ||
              preview.conflictFiles.length > 0 ||
              (!task.mergedSha && advisorOnlyAuthority)) && (
              <div className="space-y-2 border-b border-[var(--border-subtle)] px-5 py-3">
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

                {(preview.warnings.length > 0 || preview.conflictFiles.length > 0) && (
                  <div className="space-y-1 rounded-md border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2 text-[0.71875rem] [overflow-wrap:anywhere] text-amber-800 dark:text-amber-300">
                    {preview.warnings.map((w, i) => (
                      <div key={i} className="flex items-start gap-1.5">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
                        <span>{w}</span>
                      </div>
                    ))}
                    {preview.conflictFiles.length > 0 && (
                      <div className="font-mono-code pt-0.5 text-rose-600 dark:text-rose-300">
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
                        <code className="font-mono-code">mergeAuthority: advisor</code>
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
              <div className="px-5 py-10 text-center text-xs text-[var(--text-muted)]">
                {t('board.merge.files.empty')}
              </div>
            ) : (
              <div>
                {/* Changed Files Toolbar (replaces raw ASCII diffStat <pre>) */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-2">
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
                      <span className="text-emerald-600 dark:text-emerald-400">
                        +{totalInsertions}
                      </span>{' '}
                      <span className="text-rose-600 dark:text-rose-400">-{totalDeletions}</span>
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
                    const resolvedError = singleEntry?.error ?? fullDiffError;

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
                          className="sticky top-0 z-10 flex w-full items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/95 px-5 py-2 text-left text-xs backdrop-blur-xs transition hover:bg-[var(--bg-hover)]"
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
                              <span className="text-emerald-600 dark:text-emerald-400">
                                +{f.insertions}
                              </span>{' '}
                              <span className="text-rose-600 dark:text-rose-400">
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
                            loading={resolvedLoading}
                            error={resolvedError}
                            wrapLines={wrapLines}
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
          className="shrink-0 border-t border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-5 py-3 backdrop-blur-sm"
        >
          {/* Collapsible Merge Options Disclosure */}
          {optionsOpen && !confirmOpen && (
            <div className="mb-3 space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3">
              <div className="grid grid-cols-1 gap-2 @[28rem]:grid-cols-2">
                <div className="space-y-1">
                  <label className="block text-[0.6875rem] font-medium text-[var(--text-muted)]">
                    {t('board.merge.options.strategy')}
                  </label>
                  <select
                    value={strategy}
                    disabled={advisorOnlyAuthority || pendingFinalization}
                    onChange={(e) => setStrategy(e.target.value as MergeStrategy)}
                    className="h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
                  >
                    <option value="merge">{t('board.merge.options.strategyMerge')}</option>
                    <option value="ff-only">{t('board.merge.options.strategyFfOnly')}</option>
                    <option value="squash">{t('board.merge.options.strategySquash')}</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="block text-[0.6875rem] font-medium text-[var(--text-muted)]">
                    {t('board.merge.options.commitMessage')}
                  </label>
                  <input
                    type="text"
                    value={commitMessage}
                    disabled={advisorOnlyAuthority || pendingFinalization}
                    onChange={(e) => setCommitMessage(e.target.value)}
                    placeholder={t('board.merge.options.commitMessagePlaceholder')}
                    className="h-7 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
                  />
                </div>
              </div>

              <div className="flex items-center gap-2 pt-0.5">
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
          )}

          {/* Step 1 vs Step 2 SHA-Pinned Confirmation */}
          {!confirmOpen ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  disabled={advisorOnlyAuthority}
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
                  <span className="font-mono-code rounded bg-[var(--bg-elevated)] px-1 py-0.5 text-[0.625rem] text-[var(--text-muted)]">
                    {STRATEGY_LABELS[strategy]}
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
                      onChange={setAllowUnverified}
                      aria-label={t('board.merge.allowUnverified')}
                    />
                    <label
                      htmlFor="merge-allow-unverified-switch"
                      className="cursor-pointer text-xs font-medium text-amber-700 select-none dark:text-amber-400"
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
                    className="inline-flex max-w-full items-center gap-1 text-[0.6875rem] font-medium text-amber-700 dark:text-amber-400"
                  >
                    <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="[overflow-wrap:anywhere]">{mergeBlockerReason}</span>
                  </span>
                )}
                <button
                  type="button"
                  data-testid="merge-approve-start"
                  disabled={!canApproveMerge}
                  title={mergeBlockerReason ?? undefined}
                  onClick={() => {
                    setOptionsOpen(false);
                    setConfirmOpen(true);
                  }}
                  className="group/merge-approve inline-flex min-h-8 max-w-full items-center gap-2 rounded-md bg-[var(--accent)] px-3.5 py-1 text-left text-xs font-semibold text-white shadow-xs enabled:hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-45"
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
                    <code className="font-mono-code tabular-nums rounded border border-white/40 bg-white/8 px-1.5 py-0.5 text-[0.65625rem] font-medium text-white group-hover/merge-approve:bg-transparent">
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
                <code className="font-mono-code tabular-nums rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-semibold text-emerald-700 ring-1 ring-emerald-500/30 dark:text-emerald-300">
                  {shortSha(preview.headSha)}
                </code>
                <span className="ml-1.5 text-[0.71875rem] text-[var(--text-secondary)]">
                  {t('board.merge.confirm.localNoPush')}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={merging}
                  onClick={() => setConfirmOpen(false)}
                  className="h-8 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  data-testid="confirm-merge-button"
                  disabled={merging || !canApproveMerge}
                  onClick={() => void handleConfirmMerge()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 text-xs font-semibold text-white shadow-xs transition hover:brightness-110 disabled:opacity-50"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  <span>
                    {merging ? t('board.merge.confirm.merging') : t('board.merge.confirm.button')}
                  </span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
