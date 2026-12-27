import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Loader2,
  RefreshCw,
  WrapText,
} from 'lucide-react';
import {
  DEFAULT_GIT_COMMITS_LIMIT,
  type WorkspaceGitChangeFile,
  type WorkspaceGitCommitDetailResponse,
  type WorkspaceGitCommitDiffUnavailableReason,
  type WorkspaceGitCommitsResponse,
  type WorkspaceGitCommitsScope,
  type WorkspaceGitCommitSummary,
} from '@24hours/shared';
import { ApiClientError, apiClient, isTaskCheckoutError } from '../../api/client';
import { wsClient } from '../../api/ws';
import { useI18n, type Locale } from '../../i18n';
import { formatRelativeTime, shortSha } from '../../utils/format';
import { CopyButton } from '../common/CopyButton';
import {
  COMPANION_AUTO_REFRESH_COALESCE_MS,
  COMPANION_AUTO_REFRESH_THROTTLE_MS,
  isCompanionRefreshEvent,
} from './companionRefresh';
import { GitDiffFileList } from './GitDiffFileList';

const FOCUS =
  'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent-fg)]';
const ACTION = `inline-flex min-h-7 cursor-pointer items-center justify-center rounded-md px-1.5 font-medium text-[var(--text-secondary)] transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS}`;
const ICON_ACTION = `${ACTION} min-w-7 shrink-0 max-lg:min-h-[44px] max-lg:min-w-[44px]`;
export const COMPANION_SUBHEADER_STRIP_CLASS =
  'flex min-h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-app)]/50 px-3 py-0.5 text-[0.6875rem] max-lg:min-h-[55px] max-lg:py-[2px] max-sm:px-2';

export interface WorkspaceCommitsPanelProps {
  workspaceId: string;
  defaultBranch: string;
  paneId?: string;
  taskId?: string;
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
  taskId,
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
          paneId, taskId,
          limit: DEFAULT_GIT_COMMITS_LIMIT,
          skip,
          scope: targetScope,
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        if (res.workspaceId !== workspaceId || res.paneId !== paneId || res.taskId !== taskId || res.scope !== targetScope) {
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
        if (isTaskCheckoutError(err)) {
          setCommits([]);
          setCommitsMeta(null);
          setListError(t('panes.scope.unavailable'));
          return;
        }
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
    [abortList, clearAutoRefreshTimer, paneId, taskId, t, workspaceId],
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

  const loadKey = `${workspaceId}:${paneId ?? ''}:${taskId ?? ''}:${scope}`;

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
          paneId, taskId,
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        if (res.workspaceId !== workspaceId || res.paneId !== paneId || res.taskId !== taskId || res.commit.sha !== commit.sha) {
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
        if (isTaskCheckoutError(err)) {
          setDetailError(t('panes.scope.unavailable'));
        } else if (err instanceof ApiClientError && err.status === 404) {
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
    [abortDetail, paneId, taskId, t, workspaceId],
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
          paneId, taskId,
          file: filePath,
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        if (res.workspaceId !== workspaceId || res.paneId !== paneId || res.taskId !== taskId || res.commit.sha !== commitSha) {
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
    [paneId, taskId, t, workspaceId],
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
    <div className="companion-history flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-xs" data-detail={Boolean(selectedCommit)}>
      {/* Context strip: branch + HEAD SHA + focused pane + head/default scope + refresh */}
      <div
        data-testid="workspace-commits-context"
        className={COMPANION_SUBHEADER_STRIP_CLASS}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-[var(--text-secondary)] @container">
          <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          {branchLoading ? (
            <span
              data-testid="commits-branch-loading"
              role="status"
              className="inline-flex min-w-0 items-center gap-1 truncate text-[var(--text-muted)]"
            >
              <Loader2 className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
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
              className="font-mono-code tabular-nums hidden shrink-0 text-[0.625rem] text-[var(--text-faint)] @[10rem]:inline"
            >
              {shortSha(displayHeadSha)}
            </span>
          )}
          {paneName && (
            <span
              title={t('panes.files.focusedPane', { name: paneName })}
              className="hidden min-w-0 truncate text-[0.6875rem] text-[var(--text-muted)] @[8rem]:inline"
            >
              · {paneName}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <div
            role="group"
            aria-label={t('panes.commits.scopeGroup')}
            className="inline-flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5 max-lg:p-[2px]"
          >
            <button
              type="button"
              data-testid="commits-scope-head"
              aria-pressed={scope === 'head'}
              title={t('panes.commits.scopeHeadTitle')}
              onClick={() => handleScopeChange('head')}
              className={`inline-flex h-5 cursor-pointer items-center whitespace-nowrap rounded-sm px-1.5 text-[0.625rem] font-medium leading-none transition-colors motion-reduce:transition-none max-lg:h-auto max-lg:min-h-[44px] ${FOCUS} ${
                scope === 'head'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)] dark:ring-[var(--border-default)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('panes.commits.scopeHead')}
            </button>
            <button
              type="button"
              data-testid="commits-scope-default"
              aria-pressed={scope === 'default'}
              title={t('panes.commits.scopeDefaultTitle', { branch: defaultBranch })}
              onClick={() => handleScopeChange('default')}
              className={`inline-flex h-5 cursor-pointer items-center whitespace-nowrap rounded-sm px-1.5 text-[0.625rem] font-medium leading-none transition-colors motion-reduce:transition-none max-lg:h-auto max-lg:min-h-[44px] ${FOCUS} ${
                scope === 'default'
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)] dark:ring-[var(--border-default)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t('panes.commits.scopeDefault')}
            </button>
          </div>

          {!selectedCommit && (
            <button
              type="button"
              data-testid="commits-refresh-btn"
              disabled={listLoading}
              onClick={handleRefreshList}
              title={t('panes.commits.refreshTitle')}
              aria-label={t('panes.commits.refreshTitle')}
              className={`inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--text-muted)] transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50 max-lg:min-h-[44px] max-lg:min-w-[44px] ${FOCUS}`}
            >
              <RefreshCw
                className={`h-3 w-3 ${listLoading ? 'animate-spin motion-reduce:animate-none' : ''}`}
                aria-hidden="true"
              />
            </button>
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
          className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-2.5"
        >
          {listLoading && commits.length === 0 ? (
            <div
              role="status"
              className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--text-muted)]"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              <span>{t('panes.commits.loading')}</span>
            </div>
          ) : listError && commits.length === 0 ? (
            <div
              data-testid="workspace-commits-error"
              className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300"
            >
              <p role="alert">{listError}</p>
              <button
                type="button"
                data-testid="workspace-commits-retry"
                onClick={handleRefreshList}
                className={`${ACTION} mt-2 border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[0.6875rem] text-[var(--text-primary)]`}
              >
                {t('panes.commits.retry')}
              </button>
            </div>
          ) : commits.length === 0 ? (
            <div
              data-testid="workspace-commits-empty"
              className="flex flex-col items-center justify-center px-4 py-12 text-center"
            >
              <div className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--bg-elevated)] text-[var(--text-muted)]">
                <GitCommitHorizontal className="h-4 w-4" aria-hidden="true" />
              </div>
              <p className="mt-2.5 text-xs font-medium text-[var(--text-primary)]">
                {t('panes.commits.emptyTitle')}
              </p>
              <p className="mt-1 max-w-[260px] text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
                {t('panes.commits.emptyDesc', { branch: resolvedBranch ?? defaultBranch })}
              </p>
            </div>
          ) : (
            <div className="space-y-1.5">
              {commitsMeta?.statsUnavailable && (
                <div
                  data-testid="commits-stats-unavailable"
                  className="rounded-md border border-amber-500/25 bg-amber-500/[0.06] px-2.5 py-1.5 text-[0.6875rem] text-amber-700 dark:text-amber-300"
                >
                  {t('panes.commits.statsUnavailableNotice')}
                </div>
              )}

              {listError && (
                <div
                  role="alert"
                  className="rounded-md border border-rose-500/25 bg-rose-500/[0.06] px-2.5 py-1.5 text-[0.6875rem] text-rose-700 dark:text-rose-300"
                >
                  {listError}
                </div>
              )}

              <ul className="space-y-1.5">
                {commits.map((commit) => {
                  const isLastSelected = lastSelectedSha === commit.sha;
                  const additions = commit.additions ?? 0;
                  const deletions = commit.deletions ?? 0;
                  const hasStats =
                    typeof commit.additions === 'number' ||
                    typeof commit.deletions === 'number' ||
                    typeof commit.filesChanged === 'number';
                  return (
                    <li
                      key={commit.sha}
                      className={`rounded-lg border transition-colors motion-reduce:transition-none ${
                        isLastSelected
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]/50'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-app)]/55 hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)]/45'
                      }`}
                    >
                      <div className="flex items-start gap-1 px-2 py-1.5">
                        <button
                          ref={isLastSelected ? selectedCommitBtnRef : undefined}
                          type="button"
                          data-testid={`commit-item-${commit.sha}`}
                          data-commit-sha={commit.sha}
                          onClick={() => void loadCommitDetail(commit)}
                          className={`min-w-0 flex-1 cursor-pointer rounded text-left ${FOCUS}`}
                        >
                          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                            <span className="font-mono-code text-[0.6875rem] font-medium text-[var(--accent-fg)]">
                              {commit.shortSha}
                            </span>
                            {commit.isMerge && (
                              <span
                                data-testid={`commit-merge-badge-${commit.sha}`}
                                className="inline-flex items-center gap-0.5 rounded bg-sky-500/12 px-1 py-0.5 text-[0.625rem] font-medium text-sky-700 dark:text-sky-300"
                              >
                                <GitMerge className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                                {t('panes.commits.mergeBadge')}
                              </span>
                            )}
                            {commit.parents.length === 0 && (
                              <span className="rounded bg-[var(--bg-elevated)] px-1 py-0.5 text-[0.625rem] font-medium text-[var(--text-secondary)]">
                                {t('panes.commits.rootBadge')}
                              </span>
                            )}
                            {hasStats && (
                              <span className="font-mono-code tabular-nums ms-auto flex shrink-0 items-center gap-1 text-[0.625rem]">
                                {additions > 0 && (
                                  <span className="text-emerald-700 dark:text-emerald-300">
                                    +{additions}
                                  </span>
                                )}
                                {deletions > 0 && (
                                  <span className="text-rose-700 dark:text-rose-300">
                                    -{deletions}
                                  </span>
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
                          </div>

                          <p className="mt-0.5 line-clamp-2 text-xs font-medium leading-snug text-[var(--text-primary)] [overflow-wrap:anywhere]">
                            {commit.subject}
                          </p>

                          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                            <span className="min-w-0 truncate">{commit.authorName}</span>
                            <span aria-hidden="true">·</span>
                            <time
                              dateTime={commit.authoredAt}
                              title={formatFullCommitTime(commit.authoredAt, locale)}
                              className="shrink-0 tabular-nums"
                            >
                              {formatRelativeTime(commit.authoredAt, locale)}
                            </time>
                          </div>
                        </button>

                        <CopyButton
                          text={commit.sha}
                          iconOnly
                          variant="ghost"
                          size="xs"
                          label={t('panes.commits.copySha')}
                          copiedLabel={t('panes.commits.copiedSha')}
                          title={t('panes.commits.copyShaTitle', { sha: commit.shortSha })}
                          aria-label={t('panes.commits.copyShaTitle', { sha: commit.shortSha })}
                          data-testid={`commit-copy-${commit.sha}`}
                          className="mt-0.5 shrink-0"
                        />
                      </div>
                    </li>
                  );
                })}
              </ul>

              {loadMoreError && (
                <div
                  role="alert"
                  className="rounded-md border border-rose-500/25 bg-rose-500/[0.06] px-2.5 py-1.5 text-[0.6875rem] text-rose-700 dark:text-rose-300"
                >
                  {loadMoreError}
                </div>
              )}

              {commitsMeta?.hasMore && (
                <div className="pt-1">
                  <button
                    type="button"
                    data-testid="commits-load-more"
                    disabled={listLoading || loadingMore}
                    onClick={handleLoadMore}
                    className={`flex min-h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 max-lg:min-h-[44px] ${FOCUS}`}
                  >
                    {loadingMore && (
                      <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    )}
                    <span>
                      {loadingMore ? t('panes.commits.loadingMore') : t('panes.commits.loadMore')}
                    </span>
                  </button>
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
            <button
              ref={backBtnRef}
              type="button"
              data-testid="commit-detail-back"
              aria-label={t('panes.commits.back')}
              title={t('panes.commits.back')}
              onClick={closeDetail}
              className={`${ACTION} gap-1 px-2 text-[0.6875rem] max-lg:min-h-[44px]`}
            >
              <ArrowLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t('panes.commits.backShort')}</span>
            </button>

            <div className="flex shrink-0 items-center gap-1">
              <CopyButton
                key={selectedCommit.sha}
                text={selectedCommit.sha}
                label={selectedCommit.shortSha}
                copiedLabel={t('panes.commits.copiedSha')}
                title={t('panes.commits.copyFullShaTitle')}
                data-testid="commit-detail-copy-sha"
                size="xs"
                className="font-mono-code"
              />
              <button
                type="button"
                data-testid="commit-detail-refresh"
                disabled={detailLoading}
                onClick={() => void loadCommitDetail(selectedCommit)}
                title={t('panes.commits.refreshDetail')}
                aria-label={t('panes.commits.refreshDetail')}
                className={`${ICON_ACTION} min-h-6 min-w-6`}
              >
                <RefreshCw
                  className={`h-3 w-3 ${detailLoading ? 'animate-spin motion-reduce:animate-none' : ''}`}
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-2.5">
            {/* Commit Metadata Card */}
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/55 p-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {selectedCommit.isMerge && (
                  <span className="inline-flex items-center gap-0.5 rounded bg-sky-500/12 px-1.5 py-0.5 text-[0.625rem] font-medium text-sky-700 dark:text-sky-300">
                    <GitMerge className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                    {t('panes.commits.mergeBadge')}
                  </span>
                )}
                {selectedCommit.parents.length === 0 && (
                  <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-secondary)]">
                    {t('panes.commits.rootBadge')}
                  </span>
                )}
              </div>

              <h2
                data-testid="commit-detail-subject"
                className="mt-1 text-xs font-semibold leading-snug text-[var(--text-primary)] [overflow-wrap:anywhere]"
              >
                {selectedCommit.subject}
              </h2>

              {selectedCommit.body && (
                <pre
                  data-testid="commit-detail-body"
                  className="mt-2 whitespace-pre-wrap break-words rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 font-sans text-[0.6875rem] leading-relaxed text-[var(--text-secondary)]"
                >
                  {selectedCommit.body}
                </pre>
              )}

              <div className="mt-2 space-y-1 text-[0.6875rem] text-[var(--text-secondary)]">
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
                    <span className="text-[0.625rem] font-medium text-[var(--text-muted)]">
                      {selectedCommit.parents.length > 1
                        ? t('panes.commits.parentsLabel')
                        : t('panes.commits.parentLabel')}
                      :
                    </span>
                    {selectedCommit.parents.map((parentSha) => (
                      <code
                        key={parentSha}
                        title={parentSha}
                        className="font-mono-code rounded bg-[var(--bg-elevated)] px-1 py-0.5 text-[0.625rem] text-[var(--text-secondary)]"
                      >
                        {shortSha(parentSha)}
                      </code>
                    ))}
                  </div>
                )}
              </div>

              {detail && (!detail.diffUnavailable || detail.files.length > 0) && (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2 text-[0.6875rem]">
                  <span className="text-[var(--text-secondary)]">
                    {detail.files.length === 1
                      ? t('panes.commits.oneFile')
                      : t('panes.commits.filesCount', { count: detail.files.length })}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {!detail.diffUnavailable && (
                      <div className="font-mono-code tabular-nums flex items-center gap-1.5">
                        <span className="text-emerald-700 dark:text-emerald-300">
                          +{detail.totalAdditions}
                        </span>
                        <span className="text-rose-700 dark:text-rose-300">
                          -{detail.totalDeletions}
                        </span>
                      </div>
                    )}
                    {detail.files.length > 0 && (
                      <>
                        {!detail.diffUnavailable && (
                          <span aria-hidden="true" className="h-3 w-px bg-[var(--border-subtle)]" />
                        )}
                        <button
                          type="button"
                          data-testid="commit-wrap-toggle"
                          aria-pressed={wrapLines}
                          title={t('panes.changes.wrapLinesTitle')}
                          onClick={() => setWrapLines((v) => !v)}
                          className={`inline-flex h-5 cursor-pointer items-center gap-1 rounded px-1.5 text-[0.625rem] font-medium transition ${
                            wrapLines
                              ? 'bg-[var(--accent-soft)] text-[var(--accent-fg)]'
                              : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <WrapText className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>{t('panes.changes.wrapLines')}</span>
                        </button>
                        <button
                          type="button"
                          data-testid="commit-expand-all-toggle"
                          onClick={handleToggleAllCommitFiles}
                          className="inline-flex h-5 cursor-pointer items-center rounded px-1.5 text-[0.625rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          {allCommitFilesExpanded
                            ? t('panes.changes.collapseAll')
                            : t('panes.changes.expandAll')}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Diff Files Section */}
            <div className="mt-2.5">
              {detailLoading ? (
                <div
                  role="status"
                  className="flex items-center justify-center gap-2 py-8 text-xs text-[var(--text-muted)]"
                >
                  <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  <span>{t('panes.commits.loadingDetail')}</span>
                </div>
              ) : detailError ? (
                <div
                  data-testid="commit-detail-error"
                  className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300"
                >
                  <p role="alert">{detailError}</p>
                  <button
                    type="button"
                    data-testid="commit-detail-retry"
                    onClick={() => void loadCommitDetail(selectedCommit)}
                    className={`${ACTION} mt-2 border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[0.6875rem] text-[var(--text-primary)]`}
                  >
                    {t('panes.commits.retry')}
                  </button>
                </div>
              ) : detail ? (
                <div className="space-y-2">
                  {detail.diffUnavailable && (
                    <div
                      data-testid="commit-detail-diff-unavailable"
                      data-reason={detail.diffUnavailableReason ?? 'missing_objects'}
                      className="rounded-md border border-amber-500/25 bg-amber-500/[0.06] px-2.5 py-2 text-[0.6875rem] leading-relaxed text-amber-700 dark:text-amber-300"
                    >
                      {detail.diffUnavailableReason === 'shallow_boundary'
                        ? t('panes.commits.diffUnavailableShallow')
                        : t('panes.commits.diffUnavailableMissingObjects')}
                    </div>
                  )}

                  {detail.files.length === 0 ? (
                    !detail.diffUnavailable && (
                      <p
                        data-testid="commit-detail-no-files"
                        className="py-6 text-center text-[0.6875rem] text-[var(--text-muted)]"
                      >
                        {t('panes.commits.noFiles')}
                      </p>
                    )
                  ) : (
                    <>
                      {detail.truncated && (
                        <div
                          data-testid="commit-detail-truncated"
                          className="rounded-md border border-amber-500/25 bg-amber-500/[0.06] px-2.5 py-1.5 text-[0.6875rem] text-amber-700 dark:text-amber-300"
                        >
                          {t('panes.commits.truncatedNotice')}
                        </div>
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
  const { workspaceId, paneId, taskId, contextPath } = props;
  return <WorkspaceCommitsScope key={JSON.stringify([workspaceId, paneId, taskId, contextPath])} {...props} />;
}
