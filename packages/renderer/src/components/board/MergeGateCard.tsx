import { useState, useEffect, useCallback } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  GitBranch,
  GitMerge,
  Loader2,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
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
import { useAppStore } from '../../store/appStore';
import { copyToClipboard, shortSha } from '../../utils/format';

interface MergeGateCardProps {
  workspaceId: string;
  task: Task;
  onMerged: (updatedTask: Task) => void;
}

type DiffFileWithOptionalTruncated = TaskDiffFile & {
  truncated?: boolean;
};

type DiffLineCompat = DiffLine & {
  oldLine?: number | null;
  newLine?: number | null;
};

const MERGE_AUTHORITY_BADGE: Record<
  MergeAuthority,
  { label: string; className: string }
> = {
  human: {
    label: 'Human only',
    className:
      'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]',
  },
  advisor: {
    label: 'Advisor autonomous',
    className:
      'border-cyan-500/35 bg-cyan-500/12 text-cyan-700 dark:text-cyan-300',
  },
  either: {
    label: 'Human or Advisor',
    className:
      'border-indigo-500/35 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300',
  },
};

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

function getLineRowClass(kind: DiffLine['kind']): string {
  switch (kind) {
    case 'add':
      return 'bg-emerald-500/12 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-200';
    case 'del':
      return 'bg-rose-500/12 text-rose-800 dark:bg-rose-500/15 dark:text-rose-200';
    case 'meta':
      return 'bg-[var(--bg-elevated)]/60 italic text-[var(--text-muted)]';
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
}

function InlineFileDiff({
  filePath,
  diffResponse,
  diffFile,
  loading,
  error,
}: InlineFileDiffProps) {
  const isTruncated = Boolean(diffFile?.truncated || diffResponse?.truncated);

  return (
    <div
      data-testid="diff-viewer"
      data-diff-file={filePath}
      className="border-t border-[var(--border-subtle)] bg-[var(--bg-app)]"
    >
      {loading && !diffFile && (
        <div className="flex items-center gap-2 px-3 py-3 text-[11px] text-[var(--text-muted)]">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-500" />
          <span>Loading unified diff...</span>
        </div>
      )}

      {!loading && error && (
        <div className="px-3 py-2.5 text-[11px] text-rose-600 dark:text-rose-300">
          Failed to load diff: {error}
        </div>
      )}

      {isTruncated && (
        <div
          data-testid="diff-truncated-banner"
          className="flex items-center gap-1.5 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-200"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
          <span>
            {diffResponse?.truncatedReason ||
              'Diff output was truncated to stay within size/line limits.'}
          </span>
        </div>
      )}

      {!loading && !error && !diffFile && (
        <div className="px-3 py-2.5 text-[11px] text-[var(--text-muted)]">
          No diff hunks available for this file.
        </div>
      )}

      {diffFile && diffFile.isBinary && (
        <div className="px-3 py-3 text-[11px] italic text-[var(--text-muted)]">
          Binary file — preview unavailable
        </div>
      )}

      {diffFile && !diffFile.isBinary && diffFile.hunks.length === 0 && (
        <div className="px-3 py-2.5 text-[11px] text-[var(--text-muted)]">
          {diffFile.oldPath && diffFile.oldPath !== diffFile.path
            ? `Renamed from ${diffFile.oldPath} with no content changes.`
            : 'No textual line changes in this file.'}
        </div>
      )}

      {diffFile && !diffFile.isBinary && diffFile.hunks.length > 0 && (
        <div className="max-h-80 overflow-auto">
          <table className="font-mono-code w-full border-collapse text-[11px] leading-5">
            <tbody>
              {diffFile.hunks.map((hunk, hunkIdx) => (
                <DiffHunkRows
                  key={`${filePath}-hunk-${hunkIdx}`}
                  hunkHeader={hunk.header}
                  lines={hunk.lines}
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
}: {
  hunkHeader: string;
  lines: readonly DiffLineCompat[];
}) {
  return (
    <>
      <tr className="bg-cyan-500/10 text-cyan-700 dark:bg-cyan-500/12 dark:text-cyan-300">
        <td
          colSpan={4}
          className="select-none border-y border-cyan-500/20 px-2.5 py-0.5 text-[10.5px] font-medium"
        >
          {hunkHeader}
        </td>
      </tr>
      {lines.map((line, lineIdx) => {
        const oldNum = line.oldLineNumber ?? line.oldLine ?? null;
        const newNum = line.newLineNumber ?? line.newLine ?? null;
        const prefix = getLinePrefix(line.kind);
        return (
          <tr key={lineIdx} className={getLineRowClass(line.kind)}>
            <td className="w-10 select-none border-r border-[var(--border-subtle)]/50 px-1.5 text-right text-[10px] text-[var(--text-muted)]">
              {oldNum ?? ''}
            </td>
            <td className="w-10 select-none border-r border-[var(--border-subtle)]/50 px-1.5 text-right text-[10px] text-[var(--text-muted)]">
              {newNum ?? ''}
            </td>
            <td className="w-4 select-none px-1 text-center font-semibold opacity-80">
              {prefix}
            </td>
            <td className="whitespace-pre pr-3">{line.content}</td>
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

export function MergeGateCard({ workspaceId, task, onMerged }: MergeGateCardProps) {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const pushToast = useAppStore((s) => s.pushToast);

  const [preview, setPreview] = useState<MergePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [strategy, setStrategy] = useState<MergeStrategy>('merge');
  const [commitMessage, setCommitMessage] = useState('');
  const [cleanupWorktree, setCleanupWorktree] = useState(false);
  const [allowUnverified, setAllowUnverified] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [merging, setMerging] = useState(false);

  // Inline diff viewer state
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

  const { isUnbranchedInbox, isAlreadyMerged, shouldLoadPreview } =
    getMergeGateDisplayState(task);

  const resetDiffState = useCallback(() => {
    setExpandedFiles({});
    setFullDiff(null);
    setFullDiffLoading(false);
    setFullDiffError(null);
    setSingleFileDiffs({});
  }, []);

  useEffect(() => {
    setAllowUnverified(false);
    setConfirmOpen(false);
    resetDiffState();
  }, [task.id, resetDiffState]);

  const loadPreview = useCallback(async () => {
    if (!shouldLoadPreview) {
      setPreview(null);
      setPreviewError(null);
      setConfirmOpen(false);
      setLoading(false);
      resetDiffState();
      return;
    }
    setLoading(true);
    setPreviewError(null);
    setConfirmOpen(false);
    resetDiffState();
    try {
      const { preview: data } = await apiClient.getMergePreview(workspaceId, task.id);
      setPreview(data);
    } catch (err) {
      setPreview(null);
      setPreviewError(
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Unable to load merge preview.',
      );
    } finally {
      setLoading(false);
    }
  }, [workspaceId, task.id, shouldLoadPreview, resetDiffState]);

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
            : 'Unable to load task diff.';
      setFullDiffError(msg);
      return null;
    } finally {
      setFullDiffLoading(false);
    }
  }, [fullDiff, fullDiffLoading, workspaceId, task.id]);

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
              : 'Unable to load file diff.';
        setSingleFileDiffs((prev) => ({
          ...prev,
          [filePath]: { response: null, loading: false, error: msg },
        }));
      }
    },
    [workspaceId, task.id],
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
      if (!found && fullDiff.truncated && !singleFileDiffs[filePath]?.loading && !singleFileDiffs[filePath]?.response) {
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
          title: 'Merged locally (no remote push)',
          description: `${preview.sourceBranch} → ${res.result.targetBranch} @ ${shortSha(res.result.mergedSha || res.result.headSha)}`,
          tone: 'success',
        });
        setConfirmOpen(false);
        onMerged(res.task);
      } else {
        pushToast({
          title: 'Merge blocked',
          description: res.result.error || 'Merge failed.',
          tone: 'error',
        });
      }
    } catch (err) {
      pushToast({
        title: 'Merge rejected',
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setMerging(false);
    }
  };

  const effectiveMergeAuthority: MergeAuthority =
    preview?.mergeAuthority ?? activeWorkspace?.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
  const authorityMeta = MERGE_AUTHORITY_BADGE[effectiveMergeAuthority] ?? MERGE_AUTHORITY_BADGE.human;

  return (
    <section
      data-testid="merge-gate-card"
      className="rounded-lg border border-emerald-500/30 bg-[var(--bg-elevated)]/40 p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <GitMerge className="h-4 w-4 text-emerald-500" />
          <h4 className="text-xs font-semibold text-[var(--text-primary)]">
            SHA-Bound Merge Gate
          </h4>
          <span className="inline-flex items-center gap-1 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)]">
            <Lock className="h-2.5 w-2.5" />
            Local Only · No Auto-Push
          </span>
          <span
            data-testid="merge-authority-badge"
            className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium ${authorityMeta.className}`}
            title={`Workspace merge authority: ${effectiveMergeAuthority}`}
          >
            {effectiveMergeAuthority === 'advisor' && <Sparkles className="h-2.5 w-2.5" />}
            <span>{authorityMeta.label}</span>
          </span>
        </div>
        {shouldLoadPreview && (
          <button
            type="button"
            data-testid="refresh-merge-preview"
            onClick={() => void loadPreview()}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
            <span>Preview</span>
          </button>
        )}
      </div>

      {isUnbranchedInbox && (
        <div
          data-testid="merge-gate-inbox-guidance"
          className="mt-2.5 flex items-start gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-xs text-[var(--text-secondary)]"
        >
          <GitBranch className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
          <div className="space-y-0.5">
            <div className="font-medium text-[var(--text-primary)]">
              Dispatch this task to Dev first to create an isolated worktree &amp; branch
            </div>
            <p className="text-[11px] text-[var(--text-muted)]">
              Once a task branch has commits, the SHA-bound merge preview, inline diff viewer, and
              local merge controls will appear here.
            </p>
          </div>
        </div>
      )}

      {isAlreadyMerged && task.mergedSha && (
        <div
          data-testid="merge-gate-merged-banner"
          className="mt-2.5 flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>
            Merged locally into target branch at{' '}
            <code className="font-mono-code font-semibold">{shortSha(task.mergedSha)}</code>.
          </span>
        </div>
      )}

      {shouldLoadPreview && previewError && (
        <div className="mt-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-muted)]">
          {previewError}
        </div>
      )}

      {shouldLoadPreview && preview && (() => {
        const advisorOnlyAuthority = effectiveMergeAuthority === 'advisor';
        const hasHardMergeBlocker =
          preview.sourceBranch === preview.targetBranch ||
          preview.aheadCount <= 0 ||
          preview.hasMainRepoChanges ||
          preview.hasWorktreeChanges ||
          preview.conflictFiles.length > 0;
        const needsVerificationOverride =
          !preview.verificationOptional && !preview.shaMatchesVerification;
        const canApproveMerge =
          !advisorOnlyAuthority &&
          !hasHardMergeBlocker &&
          (preview.canMerge
            ? !needsVerificationOverride || allowUnverified
            : needsVerificationOverride && allowUnverified);

        const allFilesExpanded =
          preview.filesChanged.length > 0 &&
          preview.filesChanged.every((f) => Boolean(expandedFiles[f.path]));

        return (
          <div className="mt-3 space-y-3">
            {/* Branch & SHA bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs">
              <div className="flex items-center gap-1.5">
                <GitBranch className="h-3.5 w-3.5 text-emerald-500" />
                <code className="font-mono-code font-semibold text-[var(--text-primary)]">
                  {preview.sourceBranch}
                </code>
                <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                <code className="font-mono-code font-semibold text-emerald-600 dark:text-emerald-400">
                  {preview.targetBranch}
                </code>
              </div>
              <div className="flex items-center gap-2">
                <span className="font-mono-code text-[11px] text-[var(--text-secondary)]">
                  +{preview.aheadCount} / -{preview.behindCount}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void copyToClipboard(preview.headSha);
                    pushToast({
                      title: 'Copied HEAD SHA',
                      description: preview.headSha,
                      tone: 'info',
                    });
                  }}
                  className="font-mono-code inline-flex items-center gap-1 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--text-primary)] hover:text-emerald-500"
                  title={`Full HEAD SHA: ${preview.headSha}`}
                >
                  <span data-testid="merge-head-sha">{shortSha(preview.headSha)}</span>
                  <Copy className="h-2.5 w-2.5" />
                </button>
              </div>
            </div>

            {/* Gate status badges */}
            <div className="flex flex-wrap gap-1.5 text-[11px]">
              {preview.verificationOptional ? (
                <span
                  data-testid="merge-verify-optional-badge"
                  className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-300"
                >
                  <ShieldCheck className="h-3 w-3" />
                  No verify scripts configured (Advisor-judged)
                </span>
              ) : (
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium ${
                    preview.shaMatchesVerification
                      ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      : 'border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300'
                  }`}
                >
                  <ShieldCheck className="h-3 w-3" />
                  {preview.shaMatchesVerification ? 'Verify SHA Matched' : 'Unverified HEAD'}
                </span>
              )}

              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium ${
                  preview.shaMatchesReview
                    ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                }`}
              >
                <CheckCircle2 className="h-3 w-3" />
                {preview.shaMatchesReview ? 'Review SHA Matched' : 'Review Not SHA-Bound'}
              </span>

              {preview.conflictCheckIndeterminate && (
                <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/35 bg-rose-500/12 px-2 py-0.5 font-medium text-rose-600 dark:text-rose-300">
                  <ShieldAlert className="h-3 w-3" />
                  Conflict Check Indeterminate
                </span>
              )}

              {(preview.hasWorktreeChanges || preview.hasMainRepoChanges) && (
                <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/35 bg-rose-500/12 px-2 py-0.5 font-medium text-rose-600 dark:text-rose-300">
                  <XCircle className="h-3 w-3" />
                  {preview.hasMainRepoChanges ? 'Main Repo Dirty' : 'Worktree Dirty'}
                </span>
              )}
            </div>

            {/* Indeterminate conflict check banner (never falsely claims zero conflicts) */}
            {preview.conflictCheckIndeterminate && (
              <div
                data-testid="merge-conflict-indeterminate"
                className="flex items-start gap-2 rounded-md border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-200"
              >
                <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-500" />
                <div className="space-y-0.5">
                  <div className="font-semibold">
                    Merge conflict pre-check could not be verified
                  </div>
                  <p className="leading-relaxed">
                    {preview.conflictCheckError ||
                      'Git merge-tree check was indeterminate (for example, Git < 2.38). Do not assume zero conflicts — inspect the diff carefully before merging.'}
                  </p>
                </div>
              </div>
            )}

            {/* Warnings / Conflicts */}
            {(preview.warnings.length > 0 || preview.conflictFiles.length > 0) && (
              <div className="space-y-1 rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-700 dark:text-amber-300">
                {preview.warnings.map((w, i) => (
                  <div key={i} className="flex items-start gap-1.5">
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                    <span>{w}</span>
                  </div>
                ))}
                {preview.conflictFiles.length > 0 && (
                  <div className="font-mono-code text-rose-600 dark:text-rose-300">
                    Conflicts: {preview.conflictFiles.join(', ')}
                  </div>
                )}
              </div>
            )}

            {/* Diff stat */}
            {preview.diffStat && (
              <pre className="font-mono-code max-h-28 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2 text-[10px] leading-relaxed text-[var(--text-secondary)]">
                {preview.diffStat}
              </pre>
            )}

            {/* Interactive File-by-File Unified Diff Viewer */}
            {preview.filesChanged.length > 0 && (
              <div className="overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2.5 py-1.5">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    Changed Files ({preview.filesChanged.length})
                  </div>
                  <button
                    type="button"
                    data-testid="diff-toggle-all"
                    onClick={handleToggleAllFiles}
                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  >
                    {allFilesExpanded ? 'Collapse All' : 'Expand All'}
                  </button>
                </div>

                <div className="divide-y divide-[var(--border-subtle)]">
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

                    return (
                      <div key={f.path}>
                        <button
                          type="button"
                          data-testid={`diff-file-toggle-${index}`}
                          aria-expanded={isExpanded}
                          onClick={() => handleToggleFileDiff(f.path)}
                          className="font-mono-code flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11px] transition hover:bg-[var(--bg-elevated)]/70"
                        >
                          <span className="flex min-w-0 items-center gap-1.5 truncate text-[var(--text-primary)]">
                            {isExpanded ? (
                              <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                            ) : (
                              <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                            )}
                            <FileCode2 className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                            <span className="truncate">{f.path}</span>
                          </span>
                          <span className="shrink-0">
                            <span className="text-emerald-500">+{f.insertions}</span>{' '}
                            <span className="text-rose-500">-{f.deletions}</span>
                          </span>
                        </button>

                        {isExpanded && (
                          <InlineFileDiff
                            filePath={f.path}
                            diffResponse={resolvedDiffResponse}
                            diffFile={resolvedDiffFile}
                            loading={resolvedLoading}
                            error={resolvedError}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Advisor-only merge authority notice */}
            {!task.mergedSha && advisorOnlyAuthority && (
              <div
                data-testid="merge-advisor-authority-notice"
                className="flex items-start gap-2 rounded-md border border-cyan-500/35 bg-cyan-500/10 px-3 py-2 text-[11px] text-cyan-800 dark:text-cyan-200"
              >
                <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan-500" />
                <div>
                  <div className="font-semibold">
                    Advisor autonomous merge policy active
                  </div>
                  <p className="mt-0.5 leading-relaxed">
                    This workspace delegates local merges to the verified Advisor pane (
                    <code className="font-mono-code">mergeAuthority: advisor</code>). Human merge
                    approval is disabled here — ask the Advisor pane to run{' '}
                    <code className="font-mono-code">24h tasks merge</code>, or switch Merge
                    Authority in Settings &rarr; Guardrails.
                  </p>
                </div>
              </div>
            )}

            {/* Merge options & deliberate human confirmation */}
            {!task.mergedSha && (
              <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-2.5">
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <select
                    value={strategy}
                    disabled={advisorOnlyAuthority}
                    onChange={(e) => setStrategy(e.target.value as MergeStrategy)}
                    className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)] disabled:opacity-50"
                  >
                    <option value="merge">Merge commit (--no-ff)</option>
                    <option value="ff-only">Fast-forward only</option>
                    <option value="squash">Squash merge</option>
                  </select>
                  <input
                    type="text"
                    value={commitMessage}
                    disabled={advisorOnlyAuthority}
                    onChange={(e) => setCommitMessage(e.target.value)}
                    placeholder="Optional merge message"
                    className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)] disabled:opacity-50"
                  />
                </div>

                <div className="flex flex-wrap gap-3 text-[11px] text-[var(--text-secondary)]">
                  <label className="flex cursor-pointer items-center gap-1.5">
                    <input
                      type="checkbox"
                      disabled={advisorOnlyAuthority}
                      checked={cleanupWorktree}
                      onChange={(e) => setCleanupWorktree(e.target.checked)}
                      className="h-3 w-3 accent-emerald-500"
                    />
                    <span>Clean up task worktree after merge</span>
                  </label>
                  {needsVerificationOverride && (
                    <label className="flex cursor-pointer items-center gap-1.5 text-amber-600 dark:text-amber-400">
                      <input
                        type="checkbox"
                        data-testid="merge-allow-unverified-checkbox"
                        disabled={advisorOnlyAuthority}
                        checked={allowUnverified}
                        onChange={(e) => setAllowUnverified(e.target.checked)}
                        className="h-3 w-3 accent-amber-500"
                      />
                      <span>Allow unverified SHA</span>
                    </label>
                  )}
                </div>

                {!confirmOpen ? (
                  <button
                    type="button"
                    data-testid="merge-approve-start"
                    disabled={!canApproveMerge}
                    title={
                      advisorOnlyAuthority
                        ? 'Disabled because mergeAuthority is set to Advisor autonomous'
                        : undefined
                    }
                    onClick={() => setConfirmOpen(true)}
                    className="flex w-full items-center justify-center gap-1.5 rounded-md bg-emerald-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <GitMerge className="h-3.5 w-3.5" />
                    <span>
                      {advisorOnlyAuthority
                        ? 'Merge Delegated to Advisor Pane'
                        : 'Approve & Merge Locally (No Auto-Push)'}
                    </span>
                  </button>
                ) : (
                  <div
                    data-testid="merge-confirm-box"
                    className="space-y-2 rounded-lg border border-emerald-500/45 bg-emerald-500/10 p-3 text-xs"
                  >
                    <p className="font-medium text-[var(--text-primary)]">
                      Confirm human-approved local merge bound to SHA{' '}
                      <code className="font-mono-code rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-bold text-emerald-600 dark:text-emerald-400">
                        {shortSha(preview.headSha)}
                      </code>
                      ?
                    </p>
                    <p className="text-[11px] text-[var(--text-secondary)]">
                      Merges <code>{preview.sourceBranch}</code> into{' '}
                      <code>{preview.targetBranch}</code> locally. Remote push is never performed
                      automatically.
                    </p>
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setConfirmOpen(false)}
                        className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)]"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        data-testid="confirm-merge-button"
                        disabled={merging || !canApproveMerge}
                        onClick={() => void handleConfirmMerge()}
                        className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        <span>{merging ? 'Merging...' : 'Confirm Local Merge'}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })()}
    </section>
  );
}
