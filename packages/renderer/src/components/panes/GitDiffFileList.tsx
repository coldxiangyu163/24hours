import { ChevronDownIcon, ChevronRightIcon, FolderOpenIcon } from '../ui/icons';
import type {
  GitChangeFileStatus,
  WorkspaceGitChangeFile,
  WorkspaceGitCommitDiffUnavailableReason,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { formatAttachmentSize } from '../../utils/nativeAttachments';
import { UnifiedDiffViewer } from '../common/UnifiedDiffViewer';
import { Badge, type BadgeTone } from '../ui/badge';
import { Button } from '../ui/button';
import { Banner, Notice } from '../ui/notice';
import { Spinner } from '../ui/spinner';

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

// 文件状态字母的配色：新增 ok、修改 warn、删除与冲突 danger、重命名 info
export const FILE_STATUS_BADGE: Record<GitChangeFileStatus, { code: string; tone: BadgeTone }> = {
  added: { code: 'A', tone: 'ok' },
  untracked: { code: 'U', tone: 'ok' },
  modified: { code: 'M', tone: 'warn' },
  deleted: { code: 'D', tone: 'danger' },
  renamed: { code: 'R', tone: 'info' },
  conflicted: { code: '!', tone: 'danger' },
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

function OpenInFilesButton({
  file,
  onOpenFile,
}: {
  file: WorkspaceGitChangeFile;
  onOpenFile: (file: WorkspaceGitChangeFile) => void;
}) {
  const { t } = useI18n();
  return (
    <Button
      variant="secondary"
      size="sm"
      data-testid="untracked-open-file-viewer"
      data-path={file.path}
      onClick={() => onOpenFile(file)}
    >
      <FolderOpenIcon aria-hidden="true" />
      <span>{t('panes.changes.openInFiles')}</span>
    </Button>
  );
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
              className="focus-ring-inset flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors duration-150 ease-[var(--ease)] hover:bg-[var(--bg-hover)]/65"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                {isOpen ? (
                  <ChevronDownIcon className="size-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                ) : (
                  <ChevronRightIcon className="size-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                )}
                <Badge tone={badge.tone} data-file-status={file.status} className="font-mono-code">
                  {badge.code}
                </Badge>
                <span
                  title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                  className="font-mono-code min-w-0 truncate text-12"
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
                {showStagedTag && file.staged && <Badge>{t('panes.changes.stagedTag')}</Badge>}
                {file.isBinary ? (
                  <Badge>{t('panes.commits.binaryTag')}</Badge>
                ) : file.previewTruncated && file.previewTruncatedReason === 'size_limit' ? (
                  <Badge tone="warn" className="tabular-nums">
                    {t('panes.changes.untrackedSizeLimitBadge', {
                      limit: formatAttachmentSize(file.previewByteLimit ?? 64 * 1024) ?? '64 KB',
                    })}
                  </Badge>
                ) : (
                  (file.additions > 0 || file.deletions > 0) && (
                    <span className="font-mono-code tabular-nums text-11">
                      {file.additions > 0 && (
                        <span className="text-[var(--ok-fg)]">
                          +{file.additions}
                          {file.previewTruncated &&
                            file.previewTruncatedReason === 'line_limit' &&
                            typeof file.totalLines === 'number' &&
                            `/${file.totalLines}`}
                        </span>
                      )}
                      {file.deletions > 0 && (
                        <span className="ml-1 text-[var(--danger-fg)]">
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
                  <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-1 font-mono-code text-12 text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                    {t('panes.commits.renamedFrom', { oldPath: file.oldPath })}
                  </div>
                )}

                {isLoadingThis ? (
                  <div role="status" className="flex items-center gap-1.5 px-3 py-2 text-12 text-[var(--text-muted)]">
                    <Spinner size={12} decorative />
                    <span>{t('common.loading')}</span>
                  </div>
                ) : fileError ? (
                  <Notice
                    tone="danger"
                    className="m-2"
                    action={
                      onRetryFile && (
                        <Button variant="secondary" size="sm" onClick={() => onRetryFile(file)}>
                          {t('panes.commits.retry')}
                        </Button>
                      )
                    }
                  >
                    {fileError}
                  </Notice>
                ) : file.isBinary ? (
                  <p className="px-3 py-2 text-12 text-[var(--text-muted)]">{t('panes.changes.binaryFile')}</p>
                ) : unavailableReason ? (
                  <Banner tone="warn" data-testid="commit-file-diff-unavailable">
                    {unavailableReason === 'shallow_boundary'
                      ? t('panes.commits.diffUnavailableShallow')
                      : t('panes.commits.diffUnavailableMissingObjects')}
                  </Banner>
                ) : file.previewTruncated && file.previewTruncatedReason === 'size_limit' ? (
                  <Banner
                    tone="warn"
                    data-testid="untracked-preview-truncated"
                    data-reason="size_limit"
                    action={onOpenFile && <OpenInFilesButton file={file} onOpenFile={onOpenFile} />}
                  >
                    <span className="[overflow-wrap:anywhere]">
                      {t('panes.changes.untrackedSizeLimit', {
                        size:
                          formatAttachmentSize(file.fileSizeBytes) ??
                          `${(file.fileSizeBytes ?? 0).toLocaleString(locale)} B`,
                        limit: formatAttachmentSize(file.previewByteLimit ?? 64 * 1024) ?? '64 KB',
                      })}
                    </span>
                  </Banner>
                ) : isSingleFileTruncated && (!file.hunks || file.hunks.length === 0) ? (
                  <Banner tone="warn" data-testid="commit-file-truncated-only">
                    {t('panes.commits.fileTruncatedNotice')}
                  </Banner>
                ) : !file.hunks || file.hunks.length === 0 ? (
                  <p className="px-3 py-2 text-12 text-[var(--text-muted)]">{t('panes.changes.noHunks')}</p>
                ) : (
                  <>
                    {file.previewTruncated && file.previewTruncatedReason === 'line_limit' && (
                      <Banner
                        tone="warn"
                        data-testid="untracked-preview-truncated"
                        data-reason="line_limit"
                        action={onOpenFile && <OpenInFilesButton file={file} onOpenFile={onOpenFile} />}
                      >
                        <span className="tabular-nums [overflow-wrap:anywhere]">
                          {t('panes.changes.untrackedLineLimit', {
                            shown: (file.previewLines ?? file.additions).toLocaleString(locale),
                            total: (file.totalLines ?? file.previewLines ?? file.additions).toLocaleString(locale),
                          })}
                        </span>
                      </Banner>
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
