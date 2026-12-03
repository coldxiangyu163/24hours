import { AlertTriangle, ChevronDown, ChevronRight, FolderOpen, Loader2 } from 'lucide-react';
import type {
  GitChangeFileStatus,
  WorkspaceGitChangeFile,
  WorkspaceGitCommitDiffUnavailableReason,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { formatAttachmentSize } from '../../utils/nativeAttachments';
import { UnifiedDiffViewer } from '../common/UnifiedDiffViewer';

function ownGet<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function splitFilePath(filePath: string): { dir: string; name: string } {
  const slashIdx = filePath.lastIndexOf('/');
  if (slashIdx === -1) return { dir: '', name: filePath };
  return {
    dir: filePath.slice(0, slashIdx + 1),
    name: filePath.slice(slashIdx + 1),
  };
}

export const FILE_STATUS_BADGE: Record<
  GitChangeFileStatus,
  { code: string; className: string }
> = {
  added: {
    code: 'A',
    className: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  untracked: {
    code: 'U',
    className: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  modified: {
    code: 'M',
    className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  },
  deleted: {
    code: 'D',
    className: 'bg-rose-500/12 text-rose-700 dark:text-rose-300',
  },
  renamed: {
    code: 'R',
    className: 'bg-sky-500/12 text-sky-700 dark:text-sky-300',
  },
  conflicted: {
    code: '!',
    className: 'bg-rose-500/18 text-rose-700 dark:text-rose-300',
  },
};

export interface GitDiffFileListProps {
  files: WorkspaceGitChangeFile[];
  fileDetails: Record<string, WorkspaceGitChangeFile>;
  expandedFiles: Record<string, boolean>;
  loadingFiles: ReadonlySet<string> | string | null;
  fileErrors?: Record<string, string>;
  fileTruncated?: Record<string, boolean>;
  fileUnavailable?: Record<string, WorkspaceGitCommitDiffUnavailableReason>;
  onToggleFile: (file: WorkspaceGitChangeFile) => void;
  onRetryFile?: (file: WorkspaceGitChangeFile) => void;
  onOpenFile?: (file: WorkspaceGitChangeFile) => void;
  testIdPrefix: string;
  showStagedTag?: boolean;
  wrapLines?: boolean;
}

export function GitDiffFileList({
  files,
  fileDetails,
  expandedFiles,
  loadingFiles,
  fileErrors,
  fileTruncated,
  fileUnavailable,
  onToggleFile,
  onRetryFile,
  onOpenFile,
  testIdPrefix,
  showStagedTag = false,
  wrapLines = false,
}: GitDiffFileListProps) {
  const { locale, t } = useI18n();

  const isFileLoading = (path: string): boolean => {
    if (loadingFiles === null) return false;
    if (typeof loadingFiles === 'string') return loadingFiles === path;
    return loadingFiles.has(path);
  };

  return (
    <div className="space-y-1.5">
      {files.map((baseFile) => {
        const file = ownGet(fileDetails, baseFile.path) ?? baseFile;
        const badge = ownGet(FILE_STATUS_BADGE, file.status) ?? FILE_STATUS_BADGE.modified;
        const isOpen = Boolean(ownGet(expandedFiles, file.path));
        const isLoadingThis = isFileLoading(file.path);
        const fileError = ownGet(fileErrors, file.path);
        const isSingleFileTruncated = Boolean(ownGet(fileTruncated, file.path));
        const unavailableReason = ownGet(fileUnavailable, file.path);

        return (
          <div
            key={file.path}
            data-testid={`${testIdPrefix}-${file.path}`}
            className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/55"
          >
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => onToggleFile(file)}
              className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left transition hover:bg-[var(--bg-hover)]/65 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent-fg)]"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                {isOpen ? (
                  <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                )}
                <span
                  className={`font-mono-code inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[0.625rem] font-semibold ${badge.className}`}
                >
                  {badge.code}
                </span>
                <span
                  title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                  className="font-mono-code min-w-0 truncate text-[0.6875rem]"
                >
                  {(() => {
                    const { dir, name } = splitFilePath(file.path);
                    return (
                      <>
                        {dir && <span className="text-[var(--text-muted)]">{dir}</span>}
                        <span className="font-medium text-[var(--text-primary)]">{name}</span>
                      </>
                    );
                  })()}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {showStagedTag && file.staged && (
                  <span className="rounded bg-[var(--bg-elevated)] px-1 py-0.5 text-[0.59375rem] font-medium text-[var(--text-muted)]">
                    {t('panes.changes.stagedTag')}
                  </span>
                )}
                {file.isBinary ? (
                  <span className="font-mono-code rounded bg-[var(--bg-elevated)] px-1 py-0.5 text-[0.59375rem] font-medium text-[var(--text-secondary)]">
                    {t('panes.commits.binaryTag')}
                  </span>
                ) : file.previewTruncated && file.previewTruncatedReason === 'size_limit' ? (
                  <span className="font-mono-code tabular-nums rounded bg-amber-500/12 px-1.5 py-0.5 text-[0.59375rem] font-medium text-amber-700 dark:text-amber-300">
                    {t('panes.changes.untrackedSizeLimitBadge', {
                      limit: formatAttachmentSize(file.previewByteLimit ?? 64 * 1024) ?? '64 KB',
                    })}
                  </span>
                ) : (
                  (file.additions > 0 || file.deletions > 0) && (
                    <span className="font-mono-code tabular-nums text-[0.625rem]">
                      {file.additions > 0 && (
                        <span className="text-emerald-700 dark:text-emerald-300">
                          +{file.additions}
                          {file.previewTruncated &&
                            file.previewTruncatedReason === 'line_limit' &&
                            typeof file.totalLines === 'number' &&
                            `/${file.totalLines}`}
                        </span>
                      )}
                      {file.deletions > 0 && (
                        <span className="ml-1 text-rose-700 dark:text-rose-300">
                          -{file.deletions}
                        </span>
                      )}
                    </span>
                  )
                )}
              </div>
            </button>

            {isOpen && (
              <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                {file.oldPath && (
                  <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-2.5 py-1 font-mono-code text-[0.625rem] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                    {t('panes.commits.renamedFrom', { oldPath: file.oldPath })}
                  </div>
                )}

                {isLoadingThis ? (
                  <div className="flex items-center gap-1.5 px-3 py-2 text-[0.6875rem] text-[var(--text-muted)]">
                    <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    <span>{t('common.loading')}</span>
                  </div>
                ) : fileError ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[0.6875rem] text-rose-700 dark:text-rose-300">
                    <span role="alert">{fileError}</span>
                    {onRetryFile && (
                      <button
                        type="button"
                        onClick={() => onRetryFile(file)}
                        className="cursor-pointer rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        {t('panes.commits.retry')}
                      </button>
                    )}
                  </div>
                ) : file.isBinary ? (
                  <div className="px-3 py-2 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('panes.changes.binaryFile')}
                  </div>
                ) : unavailableReason ? (
                  <div
                    data-testid="commit-file-diff-unavailable"
                    className="bg-amber-500/[0.06] px-3 py-2 text-[0.6875rem] text-amber-700 dark:text-amber-300"
                  >
                    {unavailableReason === 'shallow_boundary'
                      ? t('panes.commits.diffUnavailableShallow')
                      : t('panes.commits.diffUnavailableMissingObjects')}
                  </div>
                ) : file.previewTruncated && file.previewTruncatedReason === 'size_limit' ? (
                  <div
                    data-testid="untracked-preview-truncated"
                    data-reason="size_limit"
                    className="flex flex-wrap items-center justify-between gap-2 bg-amber-500/[0.08] px-3 py-2 text-[0.6875rem] text-amber-800 dark:text-amber-200"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-1.5">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden="true" />
                      <span className="[overflow-wrap:anywhere]">
                        {t('panes.changes.untrackedSizeLimit', {
                          size:
                            formatAttachmentSize(file.fileSizeBytes) ??
                            `${(file.fileSizeBytes ?? 0).toLocaleString(locale)} B`,
                          limit: formatAttachmentSize(file.previewByteLimit ?? 64 * 1024) ?? '64 KB',
                        })}
                      </span>
                    </div>
                    {onOpenFile && (
                      <button
                        type="button"
                        data-testid="untracked-open-file-viewer"
                        data-path={file.path}
                        onClick={() => onOpenFile(file)}
                        className="focus-ring inline-flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded border border-amber-500/35 bg-[var(--bg-surface)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
                      >
                        <FolderOpen className="h-3 w-3 shrink-0 text-[var(--accent-fg)]" aria-hidden="true" />
                        <span>{t('panes.changes.openInFiles')}</span>
                      </button>
                    )}
                  </div>
                ) : isSingleFileTruncated && (!file.hunks || file.hunks.length === 0) ? (
                  <div
                    data-testid="commit-file-truncated-only"
                    className="bg-amber-500/[0.06] px-3 py-2 text-[0.6875rem] text-amber-700 dark:text-amber-300"
                  >
                    {t('panes.commits.fileTruncatedNotice')}
                  </div>
                ) : !file.hunks || file.hunks.length === 0 ? (
                  <div className="px-3 py-2 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('panes.changes.noHunks')}
                  </div>
                ) : (
                  <>
                    {file.previewTruncated && file.previewTruncatedReason === 'line_limit' && (
                      <div
                        data-testid="untracked-preview-truncated"
                        data-reason="line_limit"
                        className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/20 bg-amber-500/[0.08] px-3 py-1.5 text-[0.6875rem] text-amber-800 dark:text-amber-200"
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-1.5">
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden="true" />
                          <span className="tabular-nums [overflow-wrap:anywhere]">
                            {t('panes.changes.untrackedLineLimit', {
                              shown: (file.previewLines ?? file.additions).toLocaleString(locale),
                              total: (file.totalLines ?? file.previewLines ?? file.additions).toLocaleString(locale),
                            })}
                          </span>
                        </div>
                        {onOpenFile && (
                          <button
                            type="button"
                            data-testid="untracked-open-file-viewer"
                            data-path={file.path}
                            onClick={() => onOpenFile(file)}
                            className="focus-ring inline-flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded border border-amber-500/35 bg-[var(--bg-surface)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
                          >
                            <FolderOpen className="h-3 w-3 shrink-0 text-[var(--accent-fg)]" aria-hidden="true" />
                            <span>{t('panes.changes.openInFiles')}</span>
                          </button>
                        )}
                      </div>
                    )}
                    <UnifiedDiffViewer
                      hunks={file.hunks}
                      fileKey={file.path}
                      wrapLines={wrapLines}
                      truncated={isSingleFileTruncated}
                      truncatedMessage={t('panes.commits.fileTruncatedNotice')}
                    />
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
