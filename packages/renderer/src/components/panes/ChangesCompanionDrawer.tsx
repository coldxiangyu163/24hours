import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  FileDiff,
  ChevronsDownUp,
  ChevronsUpDown,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Loader2,
  Pin,
  FolderGit2,
  RefreshCw,
  WrapText,
  X,
} from 'lucide-react';
import {
  isExternalPrTask,
  type Task,
  type WorkspaceGitChangeFile,
  type WorkspaceGitChangesResponse,
} from '@24hours/shared';
import { apiClient, isTaskCheckoutError } from '../../api/client';
import { wsClient } from '../../api/ws';
import { useI18n } from '../../i18n';
import {
  selectWorkspaceConfig,
  selectWorkspacePanes,
  selectWorkspaceTasks,
  selectWorkspaceViewField,
  useAppStore,
} from '../../store/appStore';
import { shortSha } from '../../utils/format';
import { isCandidateReady } from '../../utils/taskFeedback';
import { isImeComposingEvent } from '../../utils/shortcuts';
import {
  COMPANION_AUTO_REFRESH_COALESCE_MS,
  COMPANION_AUTO_REFRESH_THROTTLE_MS,
  isCompanionRefreshEvent,
} from './companionRefresh';
import { GitDiffFileList } from './GitDiffFileList';
import { COMPANION_OVERLAY_QUERY, PANE_HEADER_HEIGHT_REM } from './splitLayout';
import { COMPANION_SUBHEADER_STRIP_CLASS, WorkspaceCommitsPanel } from './WorkspaceCommitsPanel';
const MergeGateCard = lazy(() => import('../board/MergeGateCard').then(m => ({ default: m.MergeGateCard })));
const WorkspaceFilesPanel = lazy(() => import('./WorkspaceFilesPanel').then(m => ({ default: m.WorkspaceFilesPanel })));

export const COMPANION_DRAWER_WIDTH_STORAGE_KEY = '24hours:companionDrawerWidth';
export const MIN_COMPANION_DRAWER_WIDTH = 360;
export const DEFAULT_COMPANION_DRAWER_WIDTH = 420;
export const MAX_COMPANION_DRAWER_VIEWPORT_RATIO = 0.65;
const RESIZE_KEYBOARD_STEP_PX = 24;

function readViewportWidth(): number {
  if (typeof window === 'undefined') return 1440;
  return Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1440;
}

export function clampCompanionDrawerWidth(width: number, viewportWidth: number): number {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const maxWidth = Math.max(
    MIN_COMPANION_DRAWER_WIDTH,
    Math.floor(safeViewport * MAX_COMPANION_DRAWER_VIEWPORT_RATIO),
  );
  if (!Number.isFinite(width)) {
    return Math.min(DEFAULT_COMPANION_DRAWER_WIDTH, maxWidth);
  }
  return Math.min(maxWidth, Math.max(MIN_COMPANION_DRAWER_WIDTH, Math.round(width)));
}

export function loadCompanionDrawerWidth(viewportWidth: number = readViewportWidth()): number {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(COMPANION_DRAWER_WIDTH_STORAGE_KEY);
      if (raw !== null) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed > 0) {
          return clampCompanionDrawerWidth(parsed, viewportWidth);
        }
      }
    }
  } catch {
    // ignore storage access errors
  }
  return clampCompanionDrawerWidth(DEFAULT_COMPANION_DRAWER_WIDTH, viewportWidth);
}

export function saveCompanionDrawerWidth(width: number, viewportWidth: number = readViewportWidth()): number {
  const clamped = clampCompanionDrawerWidth(width, viewportWidth);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(COMPANION_DRAWER_WIDTH_STORAGE_KEY, String(clamped));
    }
  } catch {
    // ignore storage access errors
  }
  return clamped;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError';
}

function needsFilePreview(file: WorkspaceGitChangeFile, truncated: boolean): boolean {
  if (file.isBinary) return false;
  if (file.previewTruncatedReason === 'size_limit') return false;
  return truncated || !file.hunks?.length;
}

const CHANGES_REVIEW_TABS = [
  { id: 'changes', testId: 'changes-tab-working-tree', label: 'panes.changes.tabWorkingTree', icon: FileDiff },
  { id: 'commits', testId: 'changes-tab-commits', label: 'panes.commits.tab', icon: GitCommitHorizontal },
  { id: 'gate', testId: 'changes-tab-task-gate', label: 'panes.changes.tabTaskGate', icon: GitMerge },
] as const;

const HEADER_ACTION_CLASS = 'focus-ring inline-flex size-6 items-center justify-center rounded text-[var(--text-muted)] transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] max-lg:min-h-[44px] max-lg:min-w-[44px]';

function taskLabel(task: Task) {
  return (task.seq !== undefined ? '#' + task.seq + ' ' : '') + task.title;
}

function hasCheckout(task: Task) {
  return Boolean(task.worktreePath && task.branchName);
}

export interface ChangesCompanionDrawerProps {
  workspaceId?: string;
  isViewVisible?: boolean;
}

export function ChangesCompanionDrawer({
  workspaceId: propWorkspaceId,
  isViewVisible = true,
}: ChangesCompanionDrawerProps) {
  const { t } = useI18n();
  const activeWorkspace = useAppStore((s) => selectWorkspaceConfig(s, propWorkspaceId));
  const panes = useAppStore((s) => selectWorkspacePanes(s, propWorkspaceId));
  const tasks = useAppStore((s) => selectWorkspaceTasks(s, propWorkspaceId));
  const focusedPaneId = useAppStore((s) =>
    selectWorkspaceViewField(s, 'focusedPaneId', propWorkspaceId),
  );
  const activeTab = useAppStore((s) =>
    selectWorkspaceViewField(s, 'companionDrawerTab', propWorkspaceId),
  );
  const openCompanionDrawer = useAppStore((s) => s.openCompanionDrawer);
  const setChangesDrawerOpen = useAppStore((s) => s.setChangesDrawerOpen);
  const setCompanionDrawerResizing = useAppStore((s) => s.setCompanionDrawerResizing);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const refreshActiveWorkspace = useAppStore((s) => s.refreshActiveWorkspace);

  const workspaceId = activeWorkspace?.id ?? '';
  const focusedConfig = activeWorkspace?.panes.find((pane) => pane.id === focusedPaneId);
  const openTasks = useMemo(() => {
    const rank: Record<string, number> = { ready: 0, review: 1, active: 2, inbox: 3 };
    return tasks
      .filter((item) => !item.archived && !item.mergedSha && item.status !== 'done' && !isExternalPrTask(item))
      .slice()
      .sort((a, b) => {
        const ra = rank[a.status] ?? 9;
        const rb = rank[b.status] ?? 9;
        if (ra !== rb) return ra - rb;
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      });
  }, [tasks]);

  // An explicit choice follows the task across all companion tabs and
  // terminal focus changes. Closing the drawer restores the default scope.
  const [taskChoice, setTaskChoice] = useState<string | null>(null);
  const chosenTask = openTasks.find(task => task.id === taskChoice);
  const taskId = chosenTask?.id;
  const missingCheckout = Boolean(chosenTask && !hasCheckout(chosenTask));
  const paneId = taskId ? undefined : focusedConfig?.id;
  const focusedRuntime = panes.find(pane => pane.paneId === focusedConfig?.id && pane.workspaceId === workspaceId);
  const selectedTask = chosenTask ?? openTasks.find(task => task.id === focusedRuntime?.activeTaskId) ?? openTasks[0];
  const contextPath = chosenTask ? chosenTask.worktreePath ?? ''
    : focusedRuntime?.worktreePath || focusedRuntime?.cwd || focusedConfig?.cwd || activeWorkspace?.repoPath || '';
  const changesScope = JSON.stringify([workspaceId, paneId, taskId, contextPath, chosenTask?.branchName]);
  const directorySelect = useRef<HTMLSelectElement>(null);
  const focusDirectory = useRef(false);
  useLayoutEffect(() => {
    if (focusDirectory.current) {
      focusDirectory.current = false;
      directorySelect.current?.focus({ preventScroll: true });
    }
  }, [changesScope]);
  useEffect(() => {
    if (taskChoice && !chosenTask) setTaskChoice(null);
  }, [taskChoice, chosenTask]);

  const tabId = useId();
  const asideRef = useRef<HTMLElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const wasOverlayVisibleRef = useRef(false);
  const [snapshot, setSnapshot] = useState<{
    scope: string;
    data?: WorkspaceGitChangesResponse;
    error?: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const currentSnapshot = snapshot?.scope === changesScope ? snapshot : null;
  const changes = currentSnapshot?.data;
  const error = !loading && currentSnapshot?.error;
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>({});
  const [fileDetails, setFileDetails] = useState<Record<string, WorkspaceGitChangeFile>>({});
  const [fileErrors, setFileErrors] = useState<Record<string, string>>({});
  const [fileTruncated, setFileTruncated] = useState<Record<string, boolean>>({});
  const totals = useMemo(() => {
    let additions = 0, deletions = 0, partial = false;
    for (const item of changes?.files ?? []) {
      const loaded = Object.hasOwn(fileDetails, item.path);
      const file = loaded ? fileDetails[item.path]! : item;
      additions += file.totalLines ?? file.additions;
      deletions += file.deletions;
      if (!file.isBinary && (file.previewTruncatedReason === 'size_limit' ||
        (file.status === 'untracked' && !file.hunks) ||
        (loaded ? Object.hasOwn(fileTruncated, item.path) : changes?.truncated || changes?.patchFailed))) partial = true;
    }
    return { additions, deletions, partial };
  }, [changes, fileDetails, fileTruncated]);
  const [loadingFiles, setLoadingFiles] = useState<Set<string>>(() => new Set());
  const [wrapLines, setWrapLines] = useState(false);
  const [pendingFileOpen, setPendingFileOpen] = useState<{ path: string; scope: string; seq: number } | null>(null);
  const [viewportWidth, setViewportWidth] = useState<number>(readViewportWidth);
  const [isOverlayViewport, setIsOverlayViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' && (window.matchMedia?.(COMPANION_OVERLAY_QUERY).matches ?? false),
  );
  const [drawerWidth, setDrawerWidth] = useState<number>(() => loadCompanionDrawerWidth());
  const [isResizing, setIsResizing] = useState(false);

  const mountedRef = useRef(true);
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const changesRef = useRef(changes);
  changesRef.current = changes;
  const expandedFilesRef = useRef(expandedFiles);
  expandedFilesRef.current = expandedFiles;
  const changesAbortRef = useRef<AbortController | null>(null);
  const changesSeqRef = useRef(0);
  const changesInFlightRef = useRef(false);
  const fileDetailAbortsRef = useRef(new Map<string, AbortController>());
  const pendingAutoRefreshRef = useRef(false);
  const autoRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRefreshAtRef = useRef(0);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const scheduleAutoRefreshRef = useRef<() => void>(() => {});

  const abortAllFileDetails = useCallback(() => {
    for (const controller of fileDetailAbortsRef.current.values()) {
      controller.abort();
    }
    fileDetailAbortsRef.current.clear();
  }, []);

  const clearAutoRefreshTimer = useCallback(() => {
    if (autoRefreshTimerRef.current !== null) {
      clearTimeout(autoRefreshTimerRef.current);
      autoRefreshTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      changesAbortRef.current?.abort();
      changesAbortRef.current = null;
      changesInFlightRef.current = false;
      abortAllFileDetails();
      pendingAutoRefreshRef.current = false;
      clearAutoRefreshTimer();
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, [abortAllFileDetails, clearAutoRefreshTimer]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const media = window.matchMedia?.(COMPANION_OVERLAY_QUERY);
    const onMediaChange = () => setIsOverlayViewport(media?.matches ?? false);
    onMediaChange();
    media?.addEventListener('change', onMediaChange);

    const onWindowResize = () => setViewportWidth(readViewportWidth());
    window.addEventListener('resize', onWindowResize);
    return () => {
      media?.removeEventListener('change', onMediaChange);
      window.removeEventListener('resize', onWindowResize);
    };
  }, []);

  const fetchDetails = useCallback(async (files: WorkspaceGitChangeFile[], listing: WorkspaceGitChangesResponse, silent = false) => {
    if (!workspaceId || !files.length) return;
    const owners = fileDetailAbortsRef.current;
    const batches: { paths: string[]; controller: AbortController }[] = [];
    let group: string[] = [];
    for (const file of files) {
      const path = file.path;
      owners.get(path)?.abort();
      const batchable = listing.previewId && file.status === 'untracked' && path.length < 200;
      if (!batchable || !group.length || group.length === 12) {
        group = [];
        batches.push({ paths: group, controller: new AbortController() });
      }
      group.push(path);
      owners.set(path, batches[batches.length - 1]!.controller);
      if (!batchable) group = [];
    }
    if (!silent) setLoadingFiles(prev => new Set([...prev, ...files.map(f => f.path)]));
    let index = 0;
    const worker = async () => {
      while (index < batches.length) {
        const { paths, controller } = batches[index++]!;
        const current = (path: string) => mountedRef.current && owners.get(path) === controller && !controller.signal.aborted;
        const selected = paths.filter(current);
        if (!selected.length) continue;
        let detail: WorkspaceGitChangesResponse | undefined;
        try {
          detail = await apiClient.getWorkspaceGitChanges(workspaceId, {
            paneId, taskId, previewId: listing.previewId, signal: controller.signal,
            ...(selected.length === 1 ? { file: selected[0] } : { files: selected }),
          });
          if (detail.workspaceId !== workspaceId || detail.paneId !== paneId || detail.taskId !== taskId ||
              detail.cwd !== listing.cwd || detail.branch !== listing.branch || (taskId && detail.headSha !== listing.headSha)) {
            detail = undefined;
          }
        } catch (err) {
          if (isAbortError(err) && controller.signal.aborted) continue;
        }
        const active = selected.filter(current);
        if (!active.length) continue;
        const matches = new Map(detail?.files.map(f => [f.path, f]));
        const fresh: Record<string, WorkspaceGitChangeFile> = Object.create(null);
        const errors: Record<string, string> = Object.create(null);
        for (const path of active) {
          owners.delete(path);
          const match = matches.get(path);
          if (!detail || detail.patchFailed) errors[path] = t('panes.commits.fileLoadError');
          else if (!match) errors[path] = t('panes.changes.fileGone');
          else fresh[path] = match;
        }
        setFileDetails(prev => ({ ...prev, ...fresh }));
        setFileErrors(prev => {
          const next = { ...prev };
          for (const path of active) delete next[path];
          return { ...next, ...errors };
        });
        setFileTruncated(prev => {
          const next = { ...prev };
          for (const path of active) {
            if (detail?.truncated) next[path] = true;
            else delete next[path];
          }
          return next;
        });
        setLoadingFiles(prev => {
          const next = new Set(prev);
          for (const path of active) next.delete(path);
          return next;
        });
      }
    };
    await Promise.all([worker(), worker()]);
  }, [paneId, taskId, t, workspaceId]);

  const loadChanges = useCallback(async (opts: { silent?: boolean } = {}) => {
    if (!workspaceId || missingCheckout) return;
    const silent = Boolean(opts.silent);
    if (silent && changesInFlightRef.current) {
      // Never abort or overwrite an active request on background WS events.
      pendingAutoRefreshRef.current = true;
      return;
    }

    if (!silent) {
      clearAutoRefreshTimer();
      pendingAutoRefreshRef.current = false;
      changesAbortRef.current?.abort();
      abortAllFileDetails();
      setLoadingFiles(new Set());
    }

    const controller = new AbortController();
    changesAbortRef.current = controller;
    changesInFlightRef.current = true;
    lastRefreshAtRef.current = Date.now();
    const seq = ++changesSeqRef.current;

    const isCurrent = () =>
      mountedRef.current &&
      changesSeqRef.current === seq &&
      changesAbortRef.current === controller &&
      !controller.signal.aborted;

    if (!silent) setLoading(true);

    try {
      const res = await apiClient.getWorkspaceGitChanges(workspaceId, {
        paneId, taskId, signal: controller.signal,
      });
      if (!isCurrent()) return;
      if (res.workspaceId !== workspaceId || res.paneId !== paneId || res.taskId !== taskId) {
        setSnapshot({ scope: changesScope, error: t('panes.scope.unavailable') });
        return;
      }
      setSnapshot({ scope: changesScope, data: res });
      if (silent && (!taskId || (changesRef.current?.headSha === res.headSha && changesRef.current.branch === res.branch))) {
        const filesByPath = new Map(res.files.map((item) => [item.path, item]));
        const preservedExpanded: Record<string, boolean> = Object.create(null);
        for (const [filePath, isOpen] of Object.entries(expandedFilesRef.current)) {
          if (isOpen && filesByPath.has(filePath)) {
            preservedExpanded[filePath] = true;
          }
        }
        setExpandedFiles(preservedExpanded);

        const pathsToRefetch = new Set<string>();
        for (const [filePath, item] of filesByPath) {
          if (preservedExpanded[filePath] && needsFilePreview(item, res.truncated)) {
            pathsToRefetch.add(filePath);
          }
        }
        abortAllFileDetails();
        setLoadingFiles(prev => new Set([...prev].filter(path => pathsToRefetch.has(path))));

        // Keep expanded previews in place until their individual requests finish.
        const keepPending = <T,>(prev: Record<string, T>) => {
          let next = prev;
          for (const path of Object.keys(prev)) {
            if (pathsToRefetch.has(path)) continue;
            if (next === prev) next = { ...prev };
            delete next[path];
          }
          return next;
        };
        setFileDetails(keepPending);
        setFileErrors(keepPending);
        setFileTruncated(keepPending);
        void fetchDetails([...pathsToRefetch].map(path => filesByPath.get(path)!), res, true);
      } else {
        abortAllFileDetails();
        setLoadingFiles(new Set());
        setFileDetails({});
        setFileErrors({});
        setFileTruncated({});
        if (!res.truncated && res.files.length > 0 && res.files.length <= 3 && res.files[0]?.hunks?.length) {
          // Auto-expand first file when there are 1-3 modified files with inline hunks
          setExpandedFiles({ [res.files[0].path]: true });
        } else {
          setExpandedFiles({});
        }
      }
    } catch (err) {
      if (!isCurrent() || isAbortError(err)) return;
      if (isTaskCheckoutError(err)) {
        setSnapshot({ scope: changesScope, error: t('panes.scope.unavailable') });
      } else if (!silent || !changesRef.current) {
        setSnapshot({ scope: changesScope, error: err instanceof Error && err.message ? err.message : t('panes.changes.loadError') });
      }
    } finally {
      if (isCurrent()) {
        changesAbortRef.current = null;
        changesInFlightRef.current = false;
        if (!silent) {
          setLoading(false);
        }
        if (pendingAutoRefreshRef.current) {
          pendingAutoRefreshRef.current = false;
          scheduleAutoRefreshRef.current();
        }
      }
    }
  }, [abortAllFileDetails, changesScope, clearAutoRefreshTimer, fetchDetails, missingCheckout, paneId, taskId, t, workspaceId]);

  const scheduleAutoRefresh = useCallback(() => {
    if (!mountedRef.current || activeTabRef.current !== 'changes' || !workspaceId) return;
    if (changesInFlightRef.current) {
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
      if (!mountedRef.current || activeTabRef.current !== 'changes') return;
      if (changesInFlightRef.current) {
        pendingAutoRefreshRef.current = true;
        return;
      }
      void loadChanges({ silent: true });
    }, delay);
  }, [loadChanges, workspaceId]);
  scheduleAutoRefreshRef.current = scheduleAutoRefresh;

  useLayoutEffect(() => {
    setSnapshot(null);
    setPendingFileOpen(null);
    return () => {
      changesAbortRef.current?.abort();
      changesInFlightRef.current = false;
      clearAutoRefreshTimer();
      abortAllFileDetails();
    };
  }, [changesScope, clearAutoRefreshTimer, abortAllFileDetails]);

  useEffect(() => {
    if (isViewVisible && activeTab === 'changes') {
      void loadChanges();
    } else {
      abortAllFileDetails();
      clearAutoRefreshTimer();
      pendingAutoRefreshRef.current = false;
    }
  }, [abortAllFileDetails, activeTab, clearAutoRefreshTimer, isViewVisible, loadChanges]);

  useEffect(() => {
    if (!isViewVisible || activeTab !== 'changes' || !workspaceId) return;
    const unsubscribe = wsClient.onEvent((event) => {
      if (isCompanionRefreshEvent(event, workspaceId)) {
        scheduleAutoRefresh();
      }
    });
    return () => {
      unsubscribe();
      clearAutoRefreshTimer();
      pendingAutoRefreshRef.current = false;
    };
  }, [activeTab, clearAutoRefreshTimer, isViewVisible, scheduleAutoRefresh, workspaceId]);

  const isFilesMode = activeTab === 'files';

  useLayoutEffect(() => {
    const overlayVisible = isOverlayViewport && isViewVisible;
    if (!overlayVisible) {
      wasOverlayVisibleRef.current = false;
      return;
    }
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const alreadyInsideDrawer = Boolean(activeEl && asideRef.current?.contains(activeEl));
    const onInactiveTab =
      !isFilesMode &&
      activeEl instanceof HTMLElement &&
      Boolean(tabListRef.current?.contains(activeEl)) &&
      activeEl.getAttribute('role') === 'tab' &&
      activeEl.getAttribute('aria-selected') !== 'true';
    if (!wasOverlayVisibleRef.current || !alreadyInsideDrawer || onInactiveTab) {
      wasOverlayVisibleRef.current = true;
      const target = isFilesMode
        ? asideRef.current?.querySelector<HTMLElement>('[data-testid="workspace-file-back"]') ??
          asideRef.current?.querySelector<HTMLElement>('[data-testid="workspace-files-filter"]') ??
          asideRef.current?.querySelector<HTMLElement>('[data-testid="changes-close-btn"]')
        : tabListRef.current?.querySelector<HTMLButtonElement>(
            '[role="tab"][aria-selected="true"]',
          );
      target?.focus({ preventScroll: true });
    }
  }, [isOverlayViewport, isViewVisible, activeTab, isFilesMode]);

  const handleAsideKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      isOverlayViewport &&
      isViewVisible &&
      event.key === 'Escape' &&
      !event.defaultPrevented &&
      !isImeComposingEvent(event.nativeEvent)
    ) {
      event.preventDefault();
      event.stopPropagation();
      setChangesDrawerOpen(false);
    }
  };

  if (!activeWorkspace) return null;

  const checkoutOptions = openTasks.filter(task => hasCheckout(task) || task.id === taskId);
  const followLabel = focusedConfig ? t('panes.scope.pane', { name: focusedConfig.name }) : t('panes.scope.workspace');
  const scopeControl = checkoutOptions.length ? (
    <label className="flex min-w-0 flex-1 items-center gap-1.5 text-[0.6875rem] text-[var(--text-secondary)]">
      {taskId ? <Pin className="size-3.5 shrink-0 text-[var(--accent-fg)]" aria-hidden /> :
        <FolderGit2 className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden />}
      <select ref={directorySelect} data-testid="companion-directory" aria-label={t('panes.scope.label')}
        title={contextPath || t('panes.scope.unbound')} value={taskId ?? ''}
        onChange={event => {
          focusDirectory.current = true;
          setTaskChoice(event.target.value || null);
        }}
        className="focus-ring min-h-6 min-w-0 flex-1 cursor-pointer truncate rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 text-[var(--text-primary)] max-lg:min-h-[44px]">
        <option value="">{followLabel}</option>
        <optgroup label={t('panes.scope.worktrees')}>
          {checkoutOptions.map(item => (
            <option key={item.id} value={item.id}>
              {taskLabel(item)} · {hasCheckout(item) ? item.branchName : t('panes.scope.unbound')}
            </option>
          ))}
        </optgroup>
      </select>
    </label>
  ) : undefined;
  const noCheckout = missingCheckout && chosenTask ? (
    <div data-testid="companion-no-checkout" className="flex min-h-0 flex-1 flex-col items-center gap-2 overflow-y-auto px-5 py-5 text-center text-xs">
      <FolderGit2 className="size-5 shrink-0 text-[var(--text-muted)]" aria-hidden />
      <p className="max-w-full font-medium [overflow-wrap:anywhere]">{taskLabel(chosenTask)}</p>
      <p className="text-[var(--text-muted)]">{t('panes.scope.unbound')}</p>
      <button type="button" className="focus-ring min-h-8 rounded-md border border-[var(--border-default)] px-3 hover:bg-[var(--bg-hover)] max-lg:min-h-[44px]"
        onClick={() => { focusDirectory.current = true; setTaskChoice(null); }}>{followLabel}</button>
    </div>
  ) : null;
  const hasReadyTask = openTasks.some(isCandidateReady);
  const panelProps = {
    id: `${tabId}-${activeTab}-panel`,
    role: 'tabpanel',
    'aria-labelledby': `${tabId}-${activeTab}`,
    tabIndex: 0,
    className: 'companion-panel flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = CHANGES_REVIEW_TABS.length - 1;
    let next: number;
    switch (event.key) {
      case 'ArrowLeft': next = index === 0 ? last : index - 1; break;
      case 'ArrowRight': next = index === last ? 0 : index + 1; break;
      case 'Home': next = 0; break;
      case 'End': next = last; break;
      default: return;
    }
    event.preventDefault();
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
    openCompanionDrawer(CHANGES_REVIEW_TABS[next]!.id);
  };

  const toggleFileExpand = async (file: WorkspaceGitChangeFile) => {
    const nextOpen = !(Object.hasOwn(expandedFiles, file.path) && expandedFiles[file.path]);
    setExpandedFiles((prev) => ({ ...prev, [file.path]: nextOpen }));
    if (!nextOpen) {
      const pending = fileDetailAbortsRef.current;
      const owner = pending.get(file.path);
      if (owner) {
        pending.delete(file.path);
        if (![...pending.values()].includes(owner)) owner.abort();
        setLoadingFiles(prev => { const next = new Set(prev); next.delete(file.path); return next; });
      }
      return;
    }
    if (
      changes &&
      needsFilePreview(file, Boolean(changes?.truncated)) &&
      !Object.hasOwn(fileDetails, file.path)
    ) {
      await fetchDetails([file], changes);
    }
  };

  const allChangesExpanded = Boolean(
    changes &&
      changes.files.length > 0 &&
      changes.files.every((f) => Object.hasOwn(expandedFiles, f.path) && Boolean(expandedFiles[f.path])),
  );

  const handleToggleAllChangesFiles = () => {
    if (!changes || changes.files.length === 0) return;
    if (allChangesExpanded) {
      abortAllFileDetails();
      setLoadingFiles(new Set());
      setExpandedFiles({});
      return;
    }
    const next: Record<string, boolean> = Object.create(null);
    const missing = changes.files.filter(file => {
      next[file.path] = true;
      return needsFilePreview(file, changes.truncated) && !Object.hasOwn(fileDetails, file.path);
    });
    abortAllFileDetails();
    void fetchDetails(missing, changes);
    setExpandedFiles(next);
  };

  const maxDrawerWidth = Math.max(
    MIN_COMPANION_DRAWER_WIDTH,
    Math.floor(viewportWidth * MAX_COMPANION_DRAWER_VIEWPORT_RATIO),
  );
  const effectiveDrawerWidth = clampCompanionDrawerWidth(drawerWidth, viewportWidth);

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isOverlayViewport || event.button !== 0 || event.isPrimary === false || dragCleanupRef.current) return;
    event.preventDefault();
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startWidth = effectiveDrawerWidth;
    let latestWidth = startWidth;
    setIsResizing(true);
    setCompanionDrawerResizing(true);

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      latestWidth = clampCompanionDrawerWidth(
        startWidth + (startX - moveEvent.clientX),
        readViewportWidth(),
      );
      setDrawerWidth(latestWidth);
    };

    const finish = (end: Event) => {
      if ('pointerId' in end && end.pointerId !== pointerId) return;
      cleanup();
      const saved = saveCompanionDrawerWidth(latestWidth, readViewportWidth());
      setDrawerWidth(saved);
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
      dragCleanupRef.current = null;
      setIsResizing(false);
      setCompanionDrawerResizing(false);
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
  };

  const handleResizeDoubleClick = () => {
    if (isOverlayViewport) return;
    const saved = saveCompanionDrawerWidth(DEFAULT_COMPANION_DRAWER_WIDTH, readViewportWidth());
    setDrawerWidth(saved);
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isOverlayViewport) return;
    let targetWidth: number | null = null;
    switch (event.key) {
      case 'ArrowLeft':
        targetWidth = effectiveDrawerWidth + RESIZE_KEYBOARD_STEP_PX;
        break;
      case 'ArrowRight':
        targetWidth = effectiveDrawerWidth - RESIZE_KEYBOARD_STEP_PX;
        break;
      case 'Home':
        targetWidth = MIN_COMPANION_DRAWER_WIDTH;
        break;
      case 'End':
        targetWidth = maxDrawerWidth;
        break;
      default:
        return;
    }
    event.preventDefault();
    const saved = saveCompanionDrawerWidth(targetWidth, readViewportWidth());
    setDrawerWidth(saved);
  };

  return (
    <aside
      ref={asideRef}
      id={isViewVisible ? 'changes-companion-drawer' : undefined}
      data-testid="changes-companion-drawer"
      data-drawer-mode={isFilesMode ? 'files' : 'changes'}
      data-overlay={isOverlayViewport ? 'true' : 'false'}
      aria-label={isFilesMode ? t('panes.files.drawerAriaLabel') : t('panes.changes.ariaLabel')}
      onKeyDown={handleAsideKeyDown}
      style={isOverlayViewport ? undefined : { width: `${effectiveDrawerWidth}px` }}
      className="companion-viewport absolute inset-0 z-[var(--z-drawer-bottom)] flex min-w-0 flex-col overflow-x-hidden overflow-y-auto bg-[var(--bg-surface)] xl:relative xl:inset-auto xl:z-auto xl:h-full xl:shrink-0 xl:border-l xl:border-[var(--border-subtle)]"
    >
      {!isOverlayViewport && (
        <div
          role="separator"
          tabIndex={0}
          data-testid="companion-drawer-resize-handle"
          aria-orientation="vertical"
          aria-label={t('panes.changes.resizeHandleTitle')}
          aria-valuemin={MIN_COMPANION_DRAWER_WIDTH}
          aria-valuemax={maxDrawerWidth}
          aria-valuenow={effectiveDrawerWidth}
          title={t('panes.changes.resizeHandleTitle')}
          onPointerDown={handleResizePointerDown}
          onDoubleClick={handleResizeDoubleClick}
          onKeyDown={handleResizeKeyDown}
          className={`group absolute inset-y-0 left-0 z-20 hidden w-1.5 cursor-col-resize select-none xl:block touch-none focus-ring-inset focus-visible:bg-[var(--accent-fg)] ${
            isResizing ? 'bg-[var(--accent-fg)]/70' : 'hover:bg-[var(--accent-fg)]/40'
          }`}
        />
      )}

      {isFilesMode && noCheckout ? (
        <>
          <header className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-1">
            {scopeControl}
            <button type="button" data-testid="changes-close-btn" aria-label={t('panes.files.closeTitle')}
              onClick={() => setChangesDrawerOpen(false)} className={HEADER_ACTION_CLASS}>
              <X className="size-3.5" />
            </button>
          </header>
          {noCheckout}
        </>
      ) : isFilesMode ? (
        <Suspense fallback={<p role="status" className="p-3 text-xs">{t('common.loading')}</p>}>
          <WorkspaceFilesPanel
            key={changesScope}
            workspaceId={workspaceId}
            paneId={paneId}
            taskId={taskId}
            scopeControl={scopeControl}
            paneName={taskId ? undefined : focusedConfig?.name}
            contextPath={contextPath}
            initialFileOpen={
              pendingFileOpen && pendingFileOpen.scope === changesScope
                ? { path: pendingFileOpen.path, seq: pendingFileOpen.seq }
                : null
            }
            onInitialFileOpenConsumed={(seq) => {
              setPendingFileOpen((prev) => (prev?.seq === seq ? null : prev));
            }}
            onCloseDrawer={() => setChangesDrawerOpen(false)}
            headerHeightRem={PANE_HEADER_HEIGHT_REM}
            focusFilterOnOpen={isOverlayViewport && isViewVisible && !pendingFileOpen}
          />
        </Suspense>
      ) : (
        <>
          <header
            data-testid="changes-drawer-header"
            style={{ minHeight: `${PANE_HEADER_HEIGHT_REM}rem` }}
            className="companion-header flex shrink-0 flex-wrap items-center justify-between gap-x-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 max-lg:py-1 max-sm:px-2"
          >
            <div
              ref={tabListRef}
              role="tablist"
              aria-label={t('panes.changes.ariaLabel')}
              className="companion-tabs flex min-w-0 flex-wrap items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)]/80 p-0.5"
            >
              {CHANGES_REVIEW_TABS.map(({ id, testId, label, icon: Icon }, index) => (
                <button
                  key={id}
                  id={`${tabId}-${id}`}
                  type="button"
                  role="tab"
                  title={t(label)}
                  aria-label={t(label)}
                  data-testid={testId}
                  aria-controls={`${tabId}-${id}-panel`}
                  aria-selected={activeTab === id}
                  tabIndex={activeTab === id ? 0 : -1}
                  onClick={() => openCompanionDrawer(id)}
                  onKeyDown={(event) => handleTabKeyDown(event, index)}
                  className={`focus-ring inline-flex h-[22px] max-w-full shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-[4px] px-2 text-[0.6875rem] font-medium transition-colors duration-150 motion-reduce:transition-none max-lg:h-auto max-lg:min-h-[36px] max-sm:px-1.5 pointer-coarse:min-h-[44px] ${
                    activeTab === id
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-inset ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)] dark:ring-[var(--border-default)]'
                      : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)]/50 hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon
                    aria-hidden="true"
                    className={`size-3 shrink-0 ${activeTab === id ? 'text-[var(--accent-fg)]' : ''}`}
                  />
                  <span className="companion-tab-name">{t(label)}</span>
                  {id === 'changes' && changes && changes.files.length > 0 && (
                    <span
                      aria-hidden="true"
                      className="font-mono-code tabular-nums shrink-0 rounded bg-[var(--bg-app)] px-1 text-[0.625rem] leading-4 text-[var(--text-secondary)] dark:bg-[var(--bg-surface)]/80"
                    >
                      {changes.files.length}
                    </span>
                  )}
                  {id === 'gate' && hasReadyTask && (
                    <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
                  )}
                </button>
              ))}
            </div>

            {activeTab !== 'gate' && scopeControl && (
              <div className="companion-source order-last flex min-w-0 basis-full items-center pb-1 pt-0.5 max-lg:pb-0">
                {scopeControl}
              </div>
            )}

            <div className="flex min-w-[3.125rem] shrink-0 items-center justify-end gap-0.5 max-lg:min-w-[calc(88px+0.125rem)]">
              {activeTab === 'changes' && (
                <button
                  type="button"
                  data-testid="changes-refresh-btn"
                  disabled={loading}
                  onClick={() => void loadChanges()}
                  title={t('panes.changes.refreshTitle')}
                  aria-label={t('panes.changes.refreshTitle')}
                  className={`${HEADER_ACTION_CLASS} disabled:opacity-50`}
                >
                  <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin motion-reduce:animate-none' : ''}`} />
                </button>
              )}
              <button
                type="button"
                data-testid="changes-close-btn"
                onClick={() => setChangesDrawerOpen(false)}
                title={t('panes.changes.closeTitle')}
                aria-label={t('panes.changes.closeTitle')}
                className={HEADER_ACTION_CLASS}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </header>

          {CHANGES_REVIEW_TABS.map(({ id }) => id !== activeTab && (
            <div key={id} id={`${tabId}-${id}-panel`} role="tabpanel" aria-labelledby={`${tabId}-${id}`} hidden />
          ))}
          {noCheckout && activeTab !== 'gate' ? (
            <div {...panelProps}>{noCheckout}</div>
          ) : activeTab === 'changes' ? (
            <div {...panelProps}>
              {/* Context strip: branch + SHA + focused pane scope + totals */}
              <div data-testid="changes-diff-context" className={COMPANION_SUBHEADER_STRIP_CLASS}>
                <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-[var(--text-secondary)] @container">
                  {changes && (
                    <>
                      <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                      <span title={changes.branch} className="font-mono-code min-w-0 truncate font-medium text-[var(--text-primary)]">{changes.branch}</span>
                      {changes.headSha && (
                        <span className="font-mono-code tabular-nums hidden shrink-0 text-[0.625rem] text-[var(--text-faint)] @[10rem]:inline">
                          {shortSha(changes.headSha)}
                        </span>
                      )}
                    </>
                  )}
                  {!scopeControl && focusedConfig && (
                    <span className="hidden min-w-0 truncate text-[0.6875rem] text-[var(--text-muted)] @[8rem]:inline">
                      {changes && '· '}{focusedConfig.name}
                    </span>
                  )}
                </div>

                {changes && !changes.clean && changes.files.length > 0 && (
                  <div className="flex shrink-0 items-center gap-1.5 max-sm:gap-1">
                    <div className="font-mono-code tabular-nums flex shrink-0 items-center gap-1.5 text-[0.65625rem] max-sm:gap-1">
                      {totals.partial && <span className="text-[var(--text-muted)]">{t('panes.changes.partial')}</span>}
                      <span className="text-emerald-700 dark:text-emerald-400">
                        +{totals.additions}
                      </span>
                      <span className="text-rose-700 dark:text-rose-300">
                        -{totals.deletions}
                      </span>
                    </div>
                    <span aria-hidden="true" className="h-3 w-px bg-[var(--border-subtle)]" />
                    <button
                      type="button"
                      data-testid="changes-wrap-toggle"
                      aria-pressed={wrapLines}
                      aria-label={t('panes.changes.wrapLines')}
                      title={t('panes.changes.wrapLinesTitle')}
                      onClick={() => setWrapLines((v) => !v)}
                      className={`focus-ring inline-flex h-5 cursor-pointer items-center gap-1 whitespace-nowrap rounded px-1.5 text-[0.625rem] font-medium transition-colors motion-reduce:transition-none max-lg:h-auto max-lg:min-h-[44px] ${
                        wrapLines
                          ? 'bg-[var(--accent-soft)] text-[var(--accent-fg)]'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <WrapText className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="companion-action-name">{t('panes.changes.wrapLines')}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="changes-expand-all-toggle"
                      title={t(allChangesExpanded ? 'panes.changes.collapseAll' : 'panes.changes.expandAll')}
                      aria-label={t(allChangesExpanded ? 'panes.changes.collapseAll' : 'panes.changes.expandAll')}
                      onClick={handleToggleAllChangesFiles}
                      className="focus-ring inline-flex h-5 cursor-pointer items-center whitespace-nowrap rounded px-1.5 text-[0.625rem] font-medium text-[var(--text-muted)] transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] max-lg:h-auto max-lg:min-h-[44px]"
                    >
                      {allChangesExpanded ? <ChevronsDownUp className="companion-fold-icon hidden size-3.5" /> :
                        <ChevronsUpDown className="companion-fold-icon hidden size-3.5" />}
                      <span className="companion-action-name">{t(allChangesExpanded ? 'panes.changes.collapseAll' : 'panes.changes.expandAll')}</span>
                    </button>
                  </div>
                )}
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
                {error ? (
                  <div role="alert" className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300">
                    {error}
                  </div>
                ) : !changes ? (
                  <div role="status" className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--text-muted)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                    <span>{t('panes.changes.loading')}</span>
                  </div>
                ) : changes.clean || changes.files.length === 0 ? (
                  <div
                    data-testid="changes-clean-state"
                    className="flex flex-col items-center justify-center px-4 py-12 text-center"
                  >
                    <div className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
                      <FileDiff className="h-4 w-4" />
                    </div>
                    <p className="mt-2.5 text-xs font-medium text-[var(--text-primary)]">
                      {t('panes.changes.cleanTitle')}
                    </p>
                    <p className="mt-1 max-w-[260px] text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
                      {t('panes.changes.cleanDesc', {
                        branch: changes?.branch ?? activeWorkspace.defaultBranch,
                      })}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                  {changes.patchFailed && (
                    <p role="alert" className="mb-2 text-xs text-amber-700 dark:text-amber-300">
                      {t('panes.changes.patchFailed')}{' '}
                      <button type="button" className="focus-ring underline" onClick={() => void loadChanges()}>{t('panes.commits.retry')}</button>
                    </p>
                  )}
                    {changes.truncated && (
                      <div className="rounded-md border border-amber-500/25 bg-amber-500/[0.06] px-2.5 py-1.5 text-[0.6875rem] text-amber-700 dark:text-amber-300">
                        {t('panes.changes.truncatedNotice')}
                      </div>
                    )}

                    <GitDiffFileList
                      files={changes.files}
                      fileDetails={fileDetails}
                      expandedFiles={expandedFiles}
                      loadingFiles={loadingFiles}
                      fileErrors={fileErrors}
                      fileTruncated={fileTruncated}
                      onRetryFile={(file) => void fetchDetails([file], changes)}
                      onToggleFile={(file) => void toggleFileExpand(file)}
                      onOpenFile={(file) => {
                        setPendingFileOpen((prev) => ({
                          path: file.path,
                          scope: changesScope,
                          seq: (prev?.seq ?? 0) + 1,
                        }));
                        openCompanionDrawer('files');
                      }}
                      testIdPrefix="changes-file"
                      showStagedTag
                      wrapLines={wrapLines}
                    />
                  </div>
                )}
              </div>
            </div>
          ) : activeTab === 'commits' ? (
            <div {...panelProps}>
              <WorkspaceCommitsPanel
                key={changesScope}
                workspaceId={workspaceId}
                taskId={taskId}
                defaultBranch={activeWorkspace.defaultBranch}
                paneId={paneId}
                paneName={scopeControl ? undefined : focusedConfig?.name}
                contextPath={contextPath}
                isViewVisible={isViewVisible}
              />
            </div>
          ) : (
            <div {...panelProps}>
              {openTasks.length > 0 && selectedTask ? (
                <>
                  <div data-testid="changes-gate-context" className={COMPANION_SUBHEADER_STRIP_CLASS}>
                    <label
                      htmlFor={isViewVisible ? 'companion-gate-task-select' : undefined}
                      className="shrink-0 font-medium text-[var(--text-muted)]"
                    >
                      {t('panes.changes.selectTaskLabel')}
                    </label>
                    <select
                      id={isViewVisible ? 'companion-gate-task-select' : undefined}
                      data-testid="companion-gate-task-select"
                      value={selectedTask.id}
                      onChange={(event) => setTaskChoice(event.target.value)}
                      className="h-6 min-w-0 flex-1 cursor-pointer truncate rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[0.6875rem] text-[var(--text-primary)] focus:border-[var(--accent-fg)] focus:outline-none max-lg:h-[44px]"
                    >
                      {openTasks.map((item) => (
                        <option key={item.id} value={item.id}>
                          {taskLabel(item)}
                        </option>
                      ))}
                    </select>
                    {(taskId || hasCheckout(selectedTask)) && (
                      <button type="button" data-testid="companion-pin-task"
                        title={t(taskId ? 'panes.scope.unpin' : 'panes.scope.pin')}
                        aria-label={t(taskId ? 'panes.scope.unpin' : 'panes.scope.pin')}
                        aria-pressed={Boolean(taskId)} onClick={() => setTaskChoice(taskId ? null : selectedTask.id)}
                        className={`focus-ring inline-grid size-6 shrink-0 place-items-center rounded hover:bg-[var(--bg-hover)] max-lg:size-[44px] ${taskId ? 'text-[var(--accent-fg)]' : 'text-[var(--text-muted)]'}`}>
                        <Pin className={`size-3.5 ${taskId ? 'fill-current' : ''}`} />
                      </button>
                    )}
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                    <Suspense fallback={<p role="status" className="p-3 text-xs">{t('common.loading')}</p>}>
                      <MergeGateCard
                        key={selectedTask.id}
                        workspaceId={activeWorkspace.id}
                        task={selectedTask}
                        onMerged={() => void refreshActiveWorkspace()}
                        onOpenPolicy={() => useAppStore.getState().openSettingsTab('policy')}
                        onOpenAdvisor={paneId => {
                          const state = useAppStore.getState();
                          if (state.activeWorkspace?.id !== selectedTask.workspaceId) return;
                          if (paneId) state.jumpToPane(paneId);
                          else state.openSettingsTab('squad');
                        }}
                        onOpenFeedback={() => {
                          const state = useAppStore.getState();
                          if (state.activeWorkspace?.id !== selectedTask.workspaceId) return;
                          state.setSelectedTaskId(selectedTask.id, 'feedback');
                          setActiveView('board');
                        }}
                      />
                    </Suspense>
                  </div>
                </>
              ) : (
                <>
                  <div data-testid="changes-gate-context" className={COMPANION_SUBHEADER_STRIP_CLASS}>
                    <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-[var(--text-secondary)]">
                      <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                      <span className="font-mono-code min-w-0 truncate font-medium text-[var(--text-primary)]">
                        {activeWorkspace.defaultBranch}
                      </span>
                      {focusedConfig && (
                        <span className="min-w-0 truncate text-[0.6875rem] text-[var(--text-muted)]">
                          · {focusedConfig.name}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-1 flex-col items-center justify-center px-5 py-12 text-center">
                    <GitMerge className="h-5 w-5 text-[var(--text-muted)]" />
                    <p className="mt-2.5 text-xs font-medium text-[var(--text-primary)]">
                      {t('panes.changes.noTasksTitle')}
                    </p>
                    <p className="mt-1 max-w-[260px] text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
                      {t('panes.changes.noTasksDesc')}
                    </p>
                    <button
                      type="button"
                      onClick={() => setActiveView('board')}
                      className="mt-3 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
                    >
                      {t('panes.changes.openBoard')}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </>
      )}
    </aside>
  );
}
