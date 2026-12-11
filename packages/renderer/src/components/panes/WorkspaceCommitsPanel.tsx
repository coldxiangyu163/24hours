import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeftIcon,
  BranchIcon,
  CommitIcon,
  LoadingIcon,
  MergeIcon,
  RefreshIcon,
  WrapTextIcon,
} from '../ui/icons';
import {
  DEFAULT_GIT_COMMITS_LIMIT,
  type WorkspaceGitChangeFile,
  type WorkspaceGitCommitDetailResponse,
  type WorkspaceGitCommitDiffUnavailableReason,
  type WorkspaceGitCommitsResponse,
  type WorkspaceGitCommitsScope,
  type WorkspaceGitCommitSummary,
} from '@24hours/shared';
import { ApiClientError, apiClient } from '../../api/client';
import { wsClient } from '../../api/ws';
import { useI18n, type Locale } from '../../i18n';
import { formatRelativeTime, shortSha } from '../../utils/format';
import { CopyButton } from '../common/CopyButton';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { EmptyState } from '../ui/empty-state';
import { ListRow } from '../ui/list-row';
import { Notice } from '../ui/notice';
import { SegmentedControl } from '../ui/segmented-control';
import { Spinner } from '../ui/spinner';
import { ToggleButton } from '../ui/toggle-button';
import { Tooltip } from '../ui/tooltip';
import {
  COMPANION_AUTO_REFRESH_COALESCE_MS,
  COMPANION_AUTO_REFRESH_THROTTLE_MS,
  isCompanionRefreshEvent,
} from './companionRefresh';
import { GitDiffFileList } from './GitDiffFileList';

export const COMPANION_SUBHEADER_STRIP_CLASS =
  'flex min-h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-app)]/50 px-3 py-0.5 text-12 max-lg:min-h-[55px] max-lg:py-[2px] max-sm:px-2';

export interface WorkspaceCommitsPanelProps {
  workspaceId: string;
  defaultBranch: string;
  paneId?: string;
  paneName?: string;
  contextPath: string;
  isViewVisible?: boolean;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError';
}

function formatFullCommitTime(iso: string, locale: Locale): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

function mergeUniqueCommits(
  existing: WorkspaceGitCommitSummary[],
  incoming: WorkspaceGitCommitSummary[],
): WorkspaceGitCommitSummary[] {
  if (existing.length === 0) return incoming;
  const seen = new Set(existing.map((c) => c.sha));
  const merged = existing.slice();
  for (const commit of incoming) {
    if (!seen.has(commit.sha)) {
      seen.add(commit.sha);
      merged.push(commit);
    }
  }
  return merged;
}

function WorkspaceCommitsScope({
  workspaceId,
  defaultBranch,
  paneId,
  paneName,
  isViewVisible = true,
}: WorkspaceCommitsPanelProps) {
  const { locale, t } = useI18n();

  const [scope, setScope] = useState<WorkspaceGitCommitsScope>('head');
  const [commitsMeta, setCommitsMeta] = useState<Omit<WorkspaceGitCommitsResponse, 'commits'> | null>(
    null,
  );
  const [commits, setCommits] = useState<WorkspaceGitCommitSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  const [selectedCommit, setSelectedCommit] = useState<WorkspaceGitCommitSummary | null>(null);
  const [lastSelectedSha, setLastSelectedSha] = useState<string | null>(null);
  const [detail, setDetail] = useState<WorkspaceGitCommitDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>({});
  const [fileDetails, setFileDetails] = useState<Record<string, WorkspaceGitChangeFile>>({});
  const [loadingFiles, setLoadingFiles] = useState<Set<string>>(() => new Set());
  const [wrapLines, setWrapLines] = useState(false);
  const [fileErrors, setFileErrors] = useState<Record<string, string>>({});
  const [fileTruncated, setFileTruncated] = useState<Record<string, boolean>>({});
  const [fileUnavailable, setFileUnavailable] = useState<
    Record<string, WorkspaceGitCommitDiffUnavailableReason>
  >({});

  const listAbortRef = useRef<AbortController | null>(null);
  const listSeqRef = useRef(0);
  const baselineHeadShaRef = useRef<string>('');
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailSeqRef = useRef(0);
  const fileAbortsRef = useRef(new Map<string, AbortController>());
  const fileSeqRef = useRef(new Map<string, number>());

  const mountedRef = useRef(true);
  const isViewVisibleRef = useRef(isViewVisible);
  isViewVisibleRef.current = isViewVisible;
  const loadedKeyRef = useRef<string | null>(null);
  const dirtyWhileHiddenRef = useRef(false);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const commitsRef = useRef(commits);
  commitsRef.current = commits;
  const selectedCommitRef = useRef(selectedCommit);
  selectedCommitRef.current = selectedCommit;
  const pendingAutoRefreshRef = useRef(false);
  const autoRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRefreshAtRef = useRef(0);
  const scheduleAutoRefreshRef = useRef<() => void>(() => {});

  const backBtnRef = useRef<HTMLButtonElement>(null);
  const selectedCommitBtnRef = useRef<HTMLButtonElement>(null);
  const wasViewingDetailRef = useRef(false);

  const clearAutoRefreshTimer = useCallback(() => {
    if (autoRefreshTimerRef.current !== null) {
      clearTimeout(autoRefreshTimerRef.current);
      autoRefreshTimerRef.current = null;
    }
  }, []);

  const abortList = useCallback(() => {
    listAbortRef.current?.abort();
    listAbortRef.current = null;
  }, []);

  const abortFiles = useCallback(() => {
    for (const controller of fileAbortsRef.current.values()) {
      controller.abort();
    }
    fileAbortsRef.current.clear();
  }, []);

  const abortDetail = useCallback(() => {
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    abortFiles();
  }, [abortFiles]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearAutoRefreshTimer();
      pendingAutoRefreshRef.current = false;
      abortList();
      abortDetail();
    };
  }, [abortList, abortDetail, clearAutoRefreshTimer]);

  const loadCommits = useCallback(
    async (
      targetScope: WorkspaceGitCommitsScope,
      opts: { append?: boolean; skip?: number; expectedHeadSha?: string; silent?: boolean } = {},
    ) => {
      const append = Boolean(opts.append);
      const silent = Boolean(opts.silent);
      const skip = opts.skip ?? 0;
      const expectedHeadSha = opts.expectedHeadSha ?? baselineHeadShaRef.current;

      if (silent && listAbortRef.current !== null) {
        // Never abort or overwrite an active commits/pagination request.
        pendingAutoRefreshRef.current = true;
        return;
      }

      if (!silent) {
        clearAutoRefreshTimer();
        pendingAutoRefreshRef.current = false;
        abortList();
      }

      const controller = new AbortController();
      listAbortRef.current = controller;
      lastRefreshAtRef.current = Date.now();
      const seq = ++listSeqRef.current;

      const isCurrent = () =>
        mountedRef.current &&
        listSeqRef.current === seq &&
        listAbortRef.current === controller &&
        !controller.signal.aborted;

      if (append) {
        setLoadingMore(true);
        setLoadMoreError(null);
      } else if (!silent) {
        setListLoading(true);
        setLoadingMore(false);
        setListError(null);
        setLoadMoreError(null);
      }

      try {
        const res = await apiClient.getWorkspaceGitCommits(workspaceId, {
          paneId,
          limit: DEFAULT_GIT_COMMITS_LIMIT,
          skip,
          scope: targetScope,
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        if (res.workspaceId !== workspaceId || res.paneId !== paneId || res.scope !== targetScope) {
          if (append) setLoadMoreError(t('panes.commits.loadMoreError'));
          else if (!silent || commitsRef.current.length === 0) setListError(t('panes.commits.loadError'));
          return;
        }

        // If HEAD changed (branch switched or new commits landed) during pagination,
        // never splice the old and new histories — reload cleanly from skip = 0.
        if (append && expectedHeadSha && res.headSha !== expectedHeadSha) {
          baselineHeadShaRef.current = res.headSha;
          setLoadingMore(false);
          setCommits([]);
          setCommitsMeta(null);
          void loadCommits(targetScope, { append: false, skip: 0 });
          return;
        }

        const { commits: pageCommits, ...meta } = res;
        const prevHeadSha = baselineHeadShaRef.current;
        if (!append) {
          baselineHeadShaRef.current = res.headSha;
        }
        const keepPaginatedTail =
          silent &&
          !append &&
          commitsRef.current.length > DEFAULT_GIT_COMMITS_LIMIT &&
          Boolean(prevHeadSha) &&
          res.headSha === prevHeadSha;

        if (!keepPaginatedTail) {
          setCommitsMeta(meta);
        }
        setListError(null);
        setCommits((prev) =>
          append
            ? mergeUniqueCommits(prev, pageCommits)
            : keepPaginatedTail
              ? mergeUniqueCommits(pageCommits, prev)
              : pageCommits,
        );
      } catch (err) {
        if (!isCurrent() || isAbortError(err)) return;
        const msg = err instanceof ApiClientError && err.message
          ? err.message
          : append
            ? t('panes.commits.loadMoreError')
            : t('panes.commits.loadError');
        if (append) setLoadMoreError(msg);
        else if (!silent || commitsRef.current.length === 0) setListError(msg);
      } finally {
        if (isCurrent()) {
          listAbortRef.current = null;
          if (!silent) {
            setListLoading(false);
            setLoadingMore(false);
          }
          if (pendingAutoRefreshRef.current && !selectedCommitRef.current) {
            pendingAutoRefreshRef.current = false;
            scheduleAutoRefreshRef.current();
          }
        }
      }
    },
    [abortList, clearAutoRefreshTimer, paneId, t, workspaceId],
  );

  const scheduleAutoRefresh = useCallback(() => {
    if (!mountedRef.current || !isViewVisibleRef.current || !workspaceId) return;
    if (selectedCommitRef.current !== null || listAbortRef.current !== null) {
      pendingAutoRefreshRef.current = true;
      return;
    }
    if (autoRefreshTimerRef.current !== null) return;
    const elapsed = Date.now() - lastRefreshAtRef.current;
    const delay = Math.max(
      COMPANION_AUTO_REFRESH_COALESCE_MS,
      COMPANION_AUTO_REFRESH_THROTTLE_MS - elapsed,
    );
    autoRefreshTimerRef.current = setTimeout(() => {
      autoRefreshTimerRef.current = null;
      if (!mountedRef.current || !isViewVisibleRef.current) return;
      if (selectedCommitRef.current !== null || listAbortRef.current !== null) {
        pendingAutoRefreshRef.current = true;
        return;
      }
      void loadCommits(scopeRef.current, { append: false, skip: 0, silent: true });
    }, delay);
  }, [loadCommits, workspaceId]);
  scheduleAutoRefreshRef.current = scheduleAutoRefresh;

  const loadKey = `${workspaceId}:${paneId ?? ''}:${scope}`;

  useEffect(() => {
    if (!isViewVisible) {
      if (autoRefreshTimerRef.current !== null || pendingAutoRefreshRef.current) {
        dirtyWhileHiddenRef.current = true;
      }
      clearAutoRefreshTimer();
      pendingAutoRefreshRef.current = false;
      return;
    }

    if (loadedKeyRef.current !== loadKey) {
      loadedKeyRef.current = loadKey;
      dirtyWhileHiddenRef.current = false;
      void loadCommits(scope, { append: false, skip: 0 });
      return;
    }

    if (dirtyWhileHiddenRef.current) {
      dirtyWhileHiddenRef.current = false;
      if (selectedCommitRef.current !== null || listAbortRef.current !== null) {
        pendingAutoRefreshRef.current = true;
      } else {
        void loadCommits(scope, { append: false, skip: 0, silent: true });
      }
    }
  }, [clearAutoRefreshTimer, isViewVisible, loadCommits, loadKey, scope]);

  useEffect(() => {
    if (!workspaceId) return;
    const unsubscribe = wsClient.onEvent((event) => {
      if (!isCompanionRefreshEvent(event, workspaceId)) return;
      if (!isViewVisibleRef.current) {
        dirtyWhileHiddenRef.current = true;
        return;
      }
      scheduleAutoRefresh();
    });
    return () => {
      unsubscribe();
      clearAutoRefreshTimer();
      pendingAutoRefreshRef.current = false;
    };
  }, [clearAutoRefreshTimer, scheduleAutoRefresh, workspaceId]);

  const loadCommitDetail = useCallback(
    async (commit: WorkspaceGitCommitSummary) => {
      abortDetail();
      const controller = new AbortController();
      detailAbortRef.current = controller;
      const seq = ++detailSeqRef.current;

      const isCurrent = () =>
        detailSeqRef.current === seq &&
        detailAbortRef.current === controller &&
        !controller.signal.aborted;

      setSelectedCommit(commit);
      setLastSelectedSha(commit.sha);
      setDetail(null);
      setDetailError(null);
      setDetailLoading(true);
      setExpandedFiles({});
      setFileDetails({});
      setLoadingFiles(new Set());
      setFileErrors({});
      setFileTruncated({});
      setFileUnavailable({});

      try {
        const res = await apiClient.getWorkspaceGitCommitDetail(workspaceId, commit.sha, {
          paneId,
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        if (res.workspaceId !== workspaceId || res.paneId !== paneId || res.commit.sha !== commit.sha) {
          setDetailError(t('panes.commits.detailError'));
          return;
        }
        setDetail(res);
        setSelectedCommit(res.commit);
        if (
          res.files.length > 0 &&
          res.files.length <= 3 &&
          !res.files[0]!.isBinary &&
          res.files[0]!.hunks &&
          res.files[0]!.hunks.length > 0
        ) {
          setExpandedFiles({ [res.files[0]!.path]: true });
        }
      } catch (err) {
        if (!isCurrent() || isAbortError(err)) return;
        if (err instanceof ApiClientError && err.status === 404) {
          setDetailError(t('panes.commits.notFound'));
        } else {
          setDetailError(
            err instanceof Error && err.message ? err.message : t('panes.commits.detailError'),
          );
        }
      } finally {
        if (isCurrent()) {
          detailAbortRef.current = null;
          setDetailLoading(false);
        }
      }
    },
    [abortDetail, paneId, t, workspaceId],
  );

  const closeDetail = useCallback(() => {
    abortDetail();
    selectedCommitRef.current = null;
    setSelectedCommit(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    setExpandedFiles({});
    setFileDetails({});
    setLoadingFiles(new Set());
    setFileErrors({});
    setFileTruncated({});
    setFileUnavailable({});
    if (pendingAutoRefreshRef.current) {
      pendingAutoRefreshRef.current = false;
      scheduleAutoRefreshRef.current();
    }
  }, [abortDetail]);

  const selectedSha = selectedCommit?.sha;
  useEffect(() => {
    if (selectedSha !== undefined) {
      backBtnRef.current?.focus();
    } else if (wasViewingDetailRef.current) {
      selectedCommitBtnRef.current?.focus();
    }
    wasViewingDetailRef.current = selectedSha !== undefined;
  }, [selectedSha]);

  const fetchSingleFileDiff = useCallback(
    async (commitSha: string, filePath: string) => {
      fileAbortsRef.current.get(filePath)?.abort();
      const controller = new AbortController();
      fileAbortsRef.current.set(filePath, controller);
      const nextSeq = (fileSeqRef.current.get(filePath) ?? 0) + 1;
      fileSeqRef.current.set(filePath, nextSeq);

      const isCurrent = () =>
        fileSeqRef.current.get(filePath) === nextSeq &&
        fileAbortsRef.current.get(filePath) === controller &&
        !controller.signal.aborted;

      setLoadingFiles((prev) => new Set(prev).add(filePath));
      setFileErrors((prev) => {
        if (!Object.hasOwn(prev, filePath)) return prev;
        const next = { ...prev };
        delete next[filePath];
        return next;
      });
      setFileUnavailable((prev) => {
        if (!Object.hasOwn(prev, filePath)) return prev;
        const next = { ...prev };
        delete next[filePath];
        return next;
      });

      try {
        const res = await apiClient.getWorkspaceGitCommitDetail(workspaceId, commitSha, {
          paneId,
          file: filePath,
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        if (res.workspaceId !== workspaceId || res.paneId !== paneId || res.commit.sha !== commitSha) {
          setFileErrors((prev) => ({ ...prev, [filePath]: t('panes.commits.fileLoadError') }));
          return;
        }
        const matched = res.files.find((f) => f.path === filePath);
        if (matched) {
          setFileDetails((prev) => ({ ...prev, [filePath]: matched }));
          if (res.truncated) {
            setFileTruncated((prev) => ({ ...prev, [filePath]: true }));
          }
          if (res.diffUnavailable && (!matched.hunks || matched.hunks.length === 0)) {
            setFileUnavailable((prev) => ({
              ...prev,
              [filePath]: res.diffUnavailableReason ?? 'missing_objects',
            }));
          }
        } else if (res.diffUnavailable) {
          setFileUnavailable((prev) => ({
            ...prev,
            [filePath]: res.diffUnavailableReason ?? 'missing_objects',
          }));
        }
      } catch (err) {
        if (!isCurrent() || isAbortError(err)) return;
        setFileErrors((prev) => ({ ...prev, [filePath]: t('panes.commits.fileLoadError') }));
      } finally {
        if (isCurrent()) {
          fileAbortsRef.current.delete(filePath);
          setLoadingFiles((prev) => {
            if (!prev.has(filePath)) return prev;
            const next = new Set(prev);
            next.delete(filePath);
            return next;
          });
        }
      }
    },
    [paneId, t, workspaceId],
  );

  const handleToggleFile = useCallback(
    (file: WorkspaceGitChangeFile) => {
      if (!selectedCommit) return;
      const currentlyOpen = Object.hasOwn(expandedFiles, file.path) && Boolean(expandedFiles[file.path]);
      const nextOpen = !currentlyOpen;
      setExpandedFiles((prev) => ({ ...prev, [file.path]: nextOpen }));

      const hasMissingHunks =
        file.hunks === undefined ||
        (file.hunks.length === 0 && (file.additions > 0 || file.deletions > 0));
      const needsFetch =
        nextOpen &&
        !file.isBinary &&
        !Object.hasOwn(fileDetails, file.path) &&
        !Object.hasOwn(fileUnavailable, file.path) &&
        (hasMissingHunks || Boolean(detail?.truncated) || Boolean(detail?.diffUnavailable));

      if (needsFetch) {
        void fetchSingleFileDiff(selectedCommit.sha, file.path);
      }
    },
    [detail?.diffUnavailable, detail?.truncated, expandedFiles, fetchSingleFileDiff, fileDetails, fileUnavailable, selectedCommit],
  );

  const handleRetryFile = useCallback(
    (file: WorkspaceGitChangeFile) => {
      if (!selectedCommit) return;
      void fetchSingleFileDiff(selectedCommit.sha, file.path);
    },
    [fetchSingleFileDiff, selectedCommit],
  );

  const allCommitFilesExpanded = Boolean(
    detail &&
      detail.files.length > 0 &&
      detail.files.every(
        (f) => Object.hasOwn(expandedFiles, f.path) && Boolean(expandedFiles[f.path]),
      ),
  );

  const handleToggleAllCommitFiles = useCallback(() => {
    if (!selectedCommit || !detail || detail.files.length === 0) return;
    if (allCommitFilesExpanded) {
      setExpandedFiles({});
      return;
    }
    const next: Record<string, boolean> = {};
    for (const file of detail.files) {
      next[file.path] = true;
      const hasMissingHunks =
        file.hunks === undefined ||
        (file.hunks.length === 0 && (file.additions > 0 || file.deletions > 0));
      const needsFetch =
        !file.isBinary &&
        !Object.hasOwn(fileDetails, file.path) &&
        !Object.hasOwn(fileUnavailable, file.path) &&
        (hasMissingHunks || Boolean(detail.truncated) || Boolean(detail.diffUnavailable));
      if (needsFetch) {
        void fetchSingleFileDiff(selectedCommit.sha, file.path);
      }
    }
    setExpandedFiles(next);
  }, [allCommitFilesExpanded, detail, fetchSingleFileDiff, fileDetails, fileUnavailable, selectedCommit]);

  const handleScopeChange = (nextScope: WorkspaceGitCommitsScope) => {
    if (nextScope === scope) return;
    closeDetail();
    baselineHeadShaRef.current = '';
    setListLoading(true);
    setCommits([]);
    setCommitsMeta(null);
    setListError(null);
    setLoadMoreError(null);
    setScope(nextScope);
  };

  const handleRefreshList = () => {
    void loadCommits(scope, { append: false, skip: 0 });
  };

  const handleLoadMore = () => {
    if (listLoading || loadingMore || !commitsMeta?.hasMore) return;
    const nextSkip = commitsMeta.nextSkip ?? commits.length;
    void loadCommits(scope, {
      append: true,
      skip: nextSkip,
      expectedHeadSha: commitsMeta.headSha || baselineHeadShaRef.current,
    });
  };

  const resolvedBranch = commitsMeta?.branch || null;
  const branchLoading = listLoading;
  const displayHeadSha = listLoading ? '' : (commitsMeta?.headSha ?? '');

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-12">
      {/* Context strip: branch + HEAD SHA + focused pane + head/default scope + refresh */}
      <div
        data-testid="workspace-commits-context"
        className={COMPANION_SUBHEADER_STRIP_CLASS}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-[var(--text-secondary)] @container">
          <BranchIcon className="size-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          {branchLoading ? (
            <span
              role="status"
              data-testid="commits-branch-loading"
              className="inline-flex min-w-0 items-center gap-1 truncate text-[var(--text-muted)]"
            >
              <Spinner size={12} decorative />
              <span className="truncate">{t('panes.commits.loadingBranch')}</span>
            </span>
          ) : resolvedBranch ? (
            <span
              data-testid="commits-branch-name"
              title={resolvedBranch}
              className="font-mono-code min-w-0 truncate font-medium text-[var(--text-primary)]"
            >
              {resolvedBranch}
            </span>
          ) : (
            <span
              data-testid="commits-branch-unavailable"
              className="min-w-0 truncate text-[var(--text-muted)]"
            >
              {t('panes.commits.branchUnavailable')}
            </span>
          )}
          {displayHeadSha && (
            <span
              data-testid="commits-head-sha"
              title={displayHeadSha}
              className="font-mono-code tabular-nums hidden shrink-0 text-11 text-[var(--text-faint)] @[10rem]:inline"
            >
              {shortSha(displayHeadSha)}
            </span>
          )}
          {paneName && (
            <span
              title={t('panes.files.focusedPane', { name: paneName })}
              className="hidden min-w-0 truncate text-[var(--text-muted)] @[8rem]:inline"
            >
              · {paneName}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <SegmentedControl
            aria-label={t('panes.commits.scopeGroup')}
            data-testid="commits-scope"
            value={scope}
            onChange={handleScopeChange}
            options={[
              {
                value: 'head',
                label: <span title={t('panes.commits.scopeHeadTitle')}>{t('panes.commits.scopeHead')}</span>,
              },
              {
                value: 'default',
                label: (
                  <span title={t('panes.commits.scopeDefaultTitle', { branch: defaultBranch })}>
                    {t('panes.commits.scopeDefault')}
                  </span>
                ),
              },
            ]}
          />

          {!selectedCommit && (
            <Tooltip content={t('panes.commits.refreshTitle')}>
              <Button
                variant="secondary"
                size="sm"
                iconOnly
                data-testid="commits-refresh-btn"
                disabled={listLoading}
                onClick={handleRefreshList}
                aria-label={t('panes.commits.refreshTitle')}
              >
                {listLoading ? <LoadingIcon className="animate-spin" aria-hidden="true" /> : <RefreshIcon aria-hidden="true" />}
              </Button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Commit List View (kept mounted while drilling into detail to preserve scroll/pages) */}
      <div
        hidden={selectedCommit !== null}
        className={`${selectedCommit ? 'hidden' : 'flex'} min-h-0 min-w-0 flex-1 flex-col overflow-hidden`}
      >
        <div
          data-testid="workspace-commits-list"
          role="region"
          aria-label={t('panes.commits.listLabel')}
          aria-busy={listLoading}
          className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-3"
        >
          {listLoading && commits.length === 0 ? (
            <div role="status" className="flex items-center justify-center gap-2 py-12 text-[var(--text-muted)]">
              <Spinner decorative />
              <span>{t('panes.commits.loading')}</span>
            </div>
          ) : listError && commits.length === 0 ? (
            <EmptyState
              kind="error"
              data-testid="workspace-commits-error"
              title={<span role="alert">{listError}</span>}
              action={
                <Button
                  variant="secondary"
                  size="md"
                  data-testid="workspace-commits-retry"
                  onClick={handleRefreshList}
                >
                  {t('panes.commits.retry')}
                </Button>
              }
            />
          ) : commits.length === 0 ? (
            <EmptyState
              data-testid="workspace-commits-empty"
              icon={<CommitIcon />}
              title={t('panes.commits.emptyTitle')}
              description={t('panes.commits.emptyDesc', { branch: resolvedBranch ?? defaultBranch })}
            />
          ) : (
            <div className="space-y-1.5">
              {commitsMeta?.statsUnavailable && (
                <Notice tone="warn" data-testid="commits-stats-unavailable">
                  {t('panes.commits.statsUnavailableNotice')}
                </Notice>
              )}

              {listError && <Notice tone="danger">{listError}</Notice>}

              <ul className="space-y-0.5">
                {commits.map((commit) => {
                  const isLastSelected = lastSelectedSha === commit.sha;
                  const additions = commit.additions ?? 0;
                  const deletions = commit.deletions ?? 0;
                  const hasStats =
                    typeof commit.additions === 'number' ||
                    typeof commit.deletions === 'number' ||
                    typeof commit.filesChanged === 'number';
                  return (
                    <li key={commit.sha} className="flex min-w-0 items-start gap-1">
                      {/* 三行：短哈希、标记与增删统计；标题（最多两行）；作者与时间。上次打开的提交用选中底标出 */}
                      <ListRow
                        ref={isLastSelected ? selectedCommitBtnRef : undefined}
                        multiline
                        selected={isLastSelected}
                        data-testid={`commit-item-${commit.sha}`}
                        data-commit-sha={commit.sha}
                        onClick={() => void loadCommitDetail(commit)}
                        className="flex-1"
                      >
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-center gap-1.5 text-12 font-normal">
                            <span className="font-mono-code shrink-0 font-medium text-[var(--text-secondary)]">
                              {commit.shortSha}
                            </span>
                            {commit.isMerge && (
                              <Badge data-testid={`commit-merge-badge-${commit.sha}`}>
                                <MergeIcon aria-hidden="true" />
                                {t('panes.commits.mergeBadge')}
                              </Badge>
                            )}
                            {commit.parents.length === 0 && <Badge>{t('panes.commits.rootBadge')}</Badge>}
                            {hasStats && (
                              <span className="font-mono-code tabular-nums ms-auto flex shrink-0 items-center gap-1 text-11">
                                {additions > 0 && (
                                  <span className="text-[var(--ok-fg)]">+{additions}</span>
                                )}
                                {deletions > 0 && (
                                  <span className="text-[var(--danger-fg)]">-{deletions}</span>
                                )}
                                {additions === 0 && deletions === 0 && (
                                  <span className="text-[var(--text-muted)]">
                                    {commit.filesChanged === 1
                                      ? t('panes.commits.oneFile')
                                      : t('panes.commits.filesCount', {
                                          count: commit.filesChanged ?? 0,
                                        })}
                                  </span>
                                )}
                              </span>
                            )}
                          </span>
                          <span className="line-clamp-2 text-12 font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
                            {commit.subject}
                          </span>
                          <span className="flex min-w-0 items-center gap-1.5 text-12 font-normal text-[var(--text-muted)]">
                            <span className="min-w-0 truncate">{commit.authorName}</span>
                            <span aria-hidden="true">·</span>
                            <time
                              dateTime={commit.authoredAt}
                              title={formatFullCommitTime(commit.authoredAt, locale)}
                              className="shrink-0 tabular-nums"
                            >
                              {formatRelativeTime(commit.authoredAt, locale)}
                            </time>
                          </span>
                        </span>
                      </ListRow>

                      <CopyButton
                        text={commit.sha}
                        iconOnly
                        variant="secondary"
                        size="sm"
                        label={t('panes.commits.copySha')}
                        copiedLabel={t('panes.commits.copiedSha')}
                        title={t('panes.commits.copyShaTitle', { sha: commit.shortSha })}
                        aria-label={t('panes.commits.copyShaTitle', { sha: commit.shortSha })}
                        data-testid={`commit-copy-${commit.sha}`}
                        // 与第一行文字居中对齐：行上内边距 6 加半行 8，减去按钮半高 12
                        className="mt-0.5"
                      />
                    </li>
                  );
                })}
              </ul>

              {loadMoreError && <Notice tone="danger">{loadMoreError}</Notice>}

              {commitsMeta?.hasMore && (
                <div className="pt-1">
                  <Button
                    variant="secondary"
                    size="lg"
                    data-testid="commits-load-more"
                    disabled={listLoading || loadingMore}
                    onClick={handleLoadMore}
                    className="w-full"
                  >
                    {loadingMore && <Spinner decorative />}
                    <span>
                      {loadingMore ? t('panes.commits.loadingMore') : t('panes.commits.loadMore')}
                    </span>
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Commit Detail View */}
      {selectedCommit && (
        <section
          data-testid="workspace-commit-detail"
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          {/* Detail Top Bar */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5">
            <Button
              ref={backBtnRef}
              variant="secondary"
              size="md"
              data-testid="commit-detail-back"
              aria-label={t('panes.commits.back')}
              title={t('panes.commits.back')}
              onClick={closeDetail}
            >
              <ArrowLeftIcon aria-hidden="true" />
              <span>{t('panes.commits.backShort')}</span>
            </Button>

            <div className="flex shrink-0 items-center gap-1">
              <CopyButton
                key={selectedCommit.sha}
                text={selectedCommit.sha}
                label={selectedCommit.shortSha}
                copiedLabel={t('panes.commits.copiedSha')}
                title={t('panes.commits.copyFullShaTitle')}
                data-testid="commit-detail-copy-sha"
                size="sm"
                className="font-mono-code"
              />
              <Tooltip content={t('panes.commits.refreshDetail')}>
                <Button
                  variant="secondary"
                  size="md"
                  iconOnly
                  data-testid="commit-detail-refresh"
                  disabled={detailLoading}
                  onClick={() => void loadCommitDetail(selectedCommit)}
                  aria-label={t('panes.commits.refreshDetail')}
                >
                  {detailLoading ? <LoadingIcon className="animate-spin" aria-hidden="true" /> : <RefreshIcon aria-hidden="true" />}
                </Button>
              </Tooltip>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-3">
            {/* Commit Metadata Card */}
            <Card density="compact">
              {(selectedCommit.isMerge || selectedCommit.parents.length === 0) && (
                <div className="mb-1 flex flex-wrap items-center gap-1.5">
                  {selectedCommit.isMerge && (
                    <Badge>
                      <MergeIcon aria-hidden="true" />
                      {t('panes.commits.mergeBadge')}
                    </Badge>
                  )}
                  {selectedCommit.parents.length === 0 && <Badge>{t('panes.commits.rootBadge')}</Badge>}
                </div>
              )}

              <h3
                data-testid="commit-detail-subject"
                className="text-13 font-semibold text-[var(--text-primary)] [overflow-wrap:anywhere]"
              >
                {selectedCommit.subject}
              </h3>

              {selectedCommit.body && (
                <pre
                  data-testid="commit-detail-body"
                  className="mt-2 whitespace-pre-wrap break-words rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5 font-sans text-12 text-[var(--text-secondary)]"
                >
                  {selectedCommit.body}
                </pre>
              )}

              <div className="mt-2 space-y-1 text-12 text-[var(--text-secondary)]">
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  <span className="font-medium text-[var(--text-primary)] [overflow-wrap:anywhere]">
                    {selectedCommit.authorName}
                  </span>
                  {selectedCommit.authorEmail && (
                    <span className="text-[var(--text-muted)] [overflow-wrap:anywhere]">
                      &lt;{selectedCommit.authorEmail}&gt;
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[var(--text-muted)]">
                  <time dateTime={selectedCommit.authoredAt} className="tabular-nums">
                    {formatFullCommitTime(selectedCommit.authoredAt, locale)}
                  </time>
                  <span aria-hidden="true">·</span>
                  <span>{formatRelativeTime(selectedCommit.authoredAt, locale)}</span>
                </div>

                {selectedCommit.parents.length > 0 && (
                  <div
                    data-testid="commit-detail-parents"
                    className="flex flex-wrap items-center gap-1 pt-0.5"
                  >
                    <span className="font-medium text-[var(--text-muted)]">
                      {selectedCommit.parents.length > 1
                        ? t('panes.commits.parentsLabel')
                        : t('panes.commits.parentLabel')}
                      :
                    </span>
                    {selectedCommit.parents.map((parentSha) => (
                      <code
                        key={parentSha}
                        title={parentSha}
                        className="font-mono-code rounded-sm bg-[var(--bg-elevated)] px-1 py-0.5 text-11 text-[var(--text-secondary)]"
                      >
                        {shortSha(parentSha)}
                      </code>
                    ))}
                  </div>
                )}
              </div>

              {detail && (!detail.diffUnavailable || detail.files.length > 0) && (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2 text-12">
                  <span className="text-[var(--text-secondary)]">
                    {detail.files.length === 1
                      ? t('panes.commits.oneFile')
                      : t('panes.commits.filesCount', { count: detail.files.length })}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {!detail.diffUnavailable && (
                      <div className="font-mono-code tabular-nums flex items-center gap-1.5">
                        <span className="text-[var(--ok-fg)]">+{detail.totalAdditions}</span>
                        <span className="text-[var(--danger-fg)]">-{detail.totalDeletions}</span>
                      </div>
                    )}
                    {detail.files.length > 0 && (
                      <>
                        {!detail.diffUnavailable && (
                          <span aria-hidden="true" className="h-3 w-px bg-[var(--border-subtle)]" />
                        )}
                        <ToggleButton
                          size="sm"
                          pressed={wrapLines}
                          data-testid="commit-wrap-toggle"
                          title={t('panes.changes.wrapLinesTitle')}
                          onClick={() => setWrapLines((v) => !v)}
                        >
                          <WrapTextIcon aria-hidden="true" />
                          <span>{t('panes.changes.wrapLines')}</span>
                        </ToggleButton>
                        <Button
                          variant="secondary"
                          size="sm"
                          data-testid="commit-expand-all-toggle"
                          onClick={handleToggleAllCommitFiles}
                        >
                          {allCommitFilesExpanded
                            ? t('panes.changes.collapseAll')
                            : t('panes.changes.expandAll')}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </Card>

            {/* Diff Files Section */}
            <div className="mt-2">
              {detailLoading ? (
                <div role="status" className="flex items-center justify-center gap-2 py-8 text-[var(--text-muted)]">
                  <Spinner decorative />
                  <span>{t('panes.commits.loadingDetail')}</span>
                </div>
              ) : detailError ? (
                <EmptyState
                  kind="error"
                  data-testid="commit-detail-error"
                  title={<span role="alert">{detailError}</span>}
                  action={
                    <Button
                      variant="secondary"
                      size="md"
                      data-testid="commit-detail-retry"
                      onClick={() => void loadCommitDetail(selectedCommit)}
                    >
                      {t('panes.commits.retry')}
                    </Button>
                  }
                />
              ) : detail ? (
                <div className="space-y-2">
                  {detail.diffUnavailable && (
                    <Notice
                      tone="warn"
                      data-testid="commit-detail-diff-unavailable"
                      data-reason={detail.diffUnavailableReason ?? 'missing_objects'}
                    >
                      {detail.diffUnavailableReason === 'shallow_boundary'
                        ? t('panes.commits.diffUnavailableShallow')
                        : t('panes.commits.diffUnavailableMissingObjects')}
                    </Notice>
                  )}

                  {detail.files.length === 0 ? (
                    !detail.diffUnavailable && (
                      <p
                        data-testid="commit-detail-no-files"
                        className="py-6 text-center text-12 text-[var(--text-muted)]"
                      >
                        {t('panes.commits.noFiles')}
                      </p>
                    )
                  ) : (
                    <>
                      {detail.truncated && (
                        <Notice tone="warn" data-testid="commit-detail-truncated">
                          {t('panes.commits.truncatedNotice')}
                        </Notice>
                      )}
                      <GitDiffFileList
                        files={detail.files}
                        fileDetails={fileDetails}
                        expandedFiles={expandedFiles}
                        loadingFiles={loadingFiles}
                        fileErrors={fileErrors}
                        fileTruncated={fileTruncated}
                        fileUnavailable={fileUnavailable}
                        onToggleFile={handleToggleFile}
                        onRetryFile={handleRetryFile}
                        testIdPrefix="commit-file"
                        wrapLines={wrapLines}
                      />
                    </>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

export function WorkspaceCommitsPanel(props: WorkspaceCommitsPanelProps) {
  const { workspaceId, paneId, contextPath } = props;
  return <WorkspaceCommitsScope key={JSON.stringify([workspaceId, paneId, contextPath])} {...props} />;
}
