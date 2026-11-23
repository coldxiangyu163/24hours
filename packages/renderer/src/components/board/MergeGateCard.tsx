import { useState, useEffect, useCallback } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Copy,
  FileCode2,
  GitBranch,
  GitMerge,
  Lock,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type { MergePreview, MergeStrategy, Task } from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { useAppStore } from '../../store/appStore';
import { copyToClipboard, shortSha } from '../../utils/format';

interface MergeGateCardProps {
  workspaceId: string;
  task: Task;
  onMerged: (updatedTask: Task) => void;
}

export function MergeGateCard({ workspaceId, task, onMerged }: MergeGateCardProps) {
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

  const isUnbranchedInbox =
    task.status === 'inbox' && !task.branchName && !task.mergedSha;

  useEffect(() => {
    setAllowUnverified(false);
    setConfirmOpen(false);
  }, [task.id]);

  const loadPreview = useCallback(async () => {
    if (isUnbranchedInbox) {
      setPreview(null);
      setPreviewError(null);
      setConfirmOpen(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    setPreviewError(null);
    setConfirmOpen(false);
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
  }, [workspaceId, task.id, isUnbranchedInbox]);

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

  return (
    <section
      data-testid="merge-gate-card"
      className="rounded-lg border border-emerald-500/30 bg-[var(--bg-elevated)]/40 p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <GitMerge className="h-4 w-4 text-emerald-500" />
          <h4 className="text-xs font-semibold text-[var(--text-primary)]">
            SHA-Bound Human Merge Gate
          </h4>
          <span className="inline-flex items-center gap-1 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)]">
            <Lock className="h-2.5 w-2.5" />
            Local Only · No Auto-Push
          </span>
        </div>
        {!isUnbranchedInbox && (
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
              Once a task branch has commits, the SHA-bound merge preview and local merge controls
              will appear here.
            </p>
          </div>
        </div>
      )}

      {task.mergedSha && (
        <div className="mt-2.5 flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>
            Merged locally into target branch at{' '}
            <code className="font-mono-code font-semibold">{shortSha(task.mergedSha)}</code>.
          </span>
        </div>
      )}

      {!isUnbranchedInbox && previewError && (
        <div className="mt-2.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-muted)]">
          {previewError}
        </div>
      )}

      {!isUnbranchedInbox && preview && (() => {
        const hasHardMergeBlocker =
          preview.sourceBranch === preview.targetBranch ||
          preview.aheadCount <= 0 ||
          preview.hasMainRepoChanges ||
          preview.hasWorktreeChanges ||
          preview.conflictFiles.length > 0;
        const needsVerificationOverride =
          !preview.verificationOptional && !preview.shaMatchesVerification;
        const canApproveMerge =
          !hasHardMergeBlocker &&
          (preview.canMerge
            ? !needsVerificationOverride || allowUnverified
            : needsVerificationOverride && allowUnverified);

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
                  pushToast({ title: 'Copied HEAD SHA', description: preview.headSha, tone: 'info' });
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

            {(preview.hasWorktreeChanges || preview.hasMainRepoChanges) && (
              <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/35 bg-rose-500/12 px-2 py-0.5 font-medium text-rose-600 dark:text-rose-300">
                <XCircle className="h-3 w-3" />
                {preview.hasMainRepoChanges ? 'Main Repo Dirty' : 'Worktree Dirty'}
              </span>
            )}
          </div>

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

          {/* Diff stat & changed files */}
          {preview.diffStat && (
            <pre className="font-mono-code max-h-28 overflow-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2 text-[10px] leading-relaxed text-[var(--text-secondary)]">
              {preview.diffStat}
            </pre>
          )}

          {preview.filesChanged.length > 0 && (
            <div className="max-h-36 space-y-1 overflow-y-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Changed Files ({preview.filesChanged.length})
              </div>
              {preview.filesChanged.map((f) => (
                <div
                  key={f.path}
                  className="font-mono-code flex items-center justify-between gap-2 text-[11px]"
                >
                  <span className="flex min-w-0 items-center gap-1.5 truncate text-[var(--text-primary)]">
                    <FileCode2 className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                    <span className="truncate">{f.path}</span>
                  </span>
                  <span className="shrink-0">
                    <span className="text-emerald-500">+{f.insertions}</span>{' '}
                    <span className="text-rose-500">-{f.deletions}</span>
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Merge options & deliberate human confirmation */}
          {!task.mergedSha && (
            <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-2.5">
              <div className="grid grid-cols-2 gap-2 text-xs">
                <select
                  value={strategy}
                  onChange={(e) => setStrategy(e.target.value as MergeStrategy)}
                  className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                >
                  <option value="merge">Merge commit (--no-ff)</option>
                  <option value="ff-only">Fast-forward only</option>
                  <option value="squash">Squash merge</option>
                </select>
                <input
                  type="text"
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  placeholder="Optional merge message"
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                />
              </div>

              <div className="flex flex-wrap gap-3 text-[11px] text-[var(--text-secondary)]">
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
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
                  onClick={() => setConfirmOpen(true)}
                  className="flex w-full items-center justify-center gap-1.5 rounded-md bg-emerald-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <GitMerge className="h-3.5 w-3.5" />
                  <span>Approve & Merge Locally (No Auto-Push)</span>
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
