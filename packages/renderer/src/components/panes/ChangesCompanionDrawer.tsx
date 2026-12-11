import {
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
import { createPortal } from 'react-dom';
import {
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  RefreshCw,
  WrapText,
  X,
} from 'lucide-react';
import type {
  WorkspaceGitChangeFile,
  WorkspaceGitChangesResponse,
} from '@24hours/shared';
import { apiClient } from '../../api/client';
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
import { MergeGateCard } from '../board/MergeGateCard';
import { DrawerShell } from '../common/DrawerShell';
import { StatusDot } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Select } from '../ui/listbox';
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
import { COMPANION_OVERLAY_QUERY, PANE_HEADER_HEIGHT_REM } from './splitLayout';
import { COMPANION_SUBHEADER_STRIP_CLASS, WorkspaceCommitsPanel } from './WorkspaceCommitsPanel';
import { WorkspaceFilesPanel } from './WorkspaceFilesPanel';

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

function removeFileEntry<T>(entries: Record<string, T>, path: string): Record<string, T> {
  if (!Object.hasOwn(entries, path)) return entries;
  const next = { ...entries };
  delete next[path];
  return next;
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
  const paneId = focusedConfig?.id;
  const focusedRuntime = panes.find((pane) => pane.paneId === paneId && pane.workspaceId === workspaceId);
  const contextPath = focusedRuntime?.worktreePath || focusedRuntime?.cwd || focusedConfig?.cwd || activeWorkspace?.repoPath || '';
  const changesScope = useMemo(() => JSON.stringify([workspaceId, paneId, contextPath]), [workspaceId, paneId, contextPath]);

  const tabId = useId();
  const asideRef = useRef<HTMLDivElement>(null);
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
  const [loadingFiles, setLoadingFiles] = useState<Set<string>>(() => new Set());
  const [wrapLines, setWrapLines] = useState(false);
  const [pendingFileOpen, setPendingFileOpen] = useState<{ path: string; scope: string; seq: number } | null>(null);
  const [taskChoice, setTaskChoice] = useState<{ taskId: string; paneId?: string } | null>(null);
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
  const fileDetailSeqRef = useRef(new Map<string, number>());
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

  const openTasks = useMemo(() => {
    const rank: Record<string, number> = { ready: 0, review: 1, active: 2, inbox: 3 };
    return tasks
      .filter((item) => !item.archived && item.status !== 'done')
      .slice()
      .sort((a, b) => {
        const ra = rank[a.status] ?? 9;
        const rb = rank[b.status] ?? 9;
        if (ra !== rb) return ra - rb;
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      });
  }, [tasks]);

  const fetchSingleFileDetail = useCallback(
    async (filePath: string, opts: { silent?: boolean } = {}) => {
      if (!workspaceId) return;
      fileDetailAbortsRef.current.get(filePath)?.abort();
      const controller = new AbortController();
      fileDetailAbortsRef.current.set(filePath, controller);
      const nextSeq = (fileDetailSeqRef.current.get(filePath) ?? 0) + 1;
      fileDetailSeqRef.current.set(filePath, nextSeq);

      const isCurrent = () =>
        mountedRef.current &&
        fileDetailSeqRef.current.get(filePath) === nextSeq &&
        fileDetailAbortsRef.current.get(filePath) === controller &&
        !controller.signal.aborted;

      if (!opts.silent) {
        setLoadingFiles((prev) => {
          const next = new Set(prev);
          next.add(filePath);
          return next;
        });
      }

      try {
        const single = await apiClient.getWorkspaceGitChanges(workspaceId, {
          paneId,
          file: filePath,
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        const matched = single.files.find((f) => f.path === filePath);
        if (!matched) {
          setFileErrors((prev) => ({ ...prev, [filePath]: t('panes.changes.fileGone') }));
          return;
        }
        setFileDetails((prev) => ({ ...prev, [filePath]: matched }));
        setFileErrors((prev) => removeFileEntry(prev, filePath));
        setFileTruncated((prev) => single.truncated
          ? { ...prev, [filePath]: true }
          : removeFileEntry(prev, filePath));
      } catch (err) {
        if (!isCurrent() || isAbortError(err)) return;
        setFileErrors((prev) => ({ ...prev, [filePath]: t('panes.commits.fileLoadError') }));
      } finally {
        if (isCurrent()) {
          fileDetailAbortsRef.current.delete(filePath);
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

  const loadChanges = useCallback(async (opts: { silent?: boolean } = {}) => {
    if (!workspaceId) return;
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
        paneId,
        signal: controller.signal,
      });
      if (!isCurrent()) return;
      setSnapshot({ scope: changesScope, data: res });
      if (silent) {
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
        for (const [path, pending] of fileDetailAbortsRef.current) {
          if (pathsToRefetch.has(path)) continue;
          pending.abort();
          fileDetailAbortsRef.current.delete(path);
        }
        setLoadingFiles((prev) => {
          let next = prev;
          for (const path of prev) {
            if (pathsToRefetch.has(path)) continue;
            if (next === prev) next = new Set(prev);
            next.delete(path);
          }
          return next;
        });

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
        for (const filePath of pathsToRefetch) {
          void fetchSingleFileDetail(filePath, { silent: true });
        }
      } else {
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
      if (!silent || !changesRef.current) {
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
  }, [abortAllFileDetails, changesScope, clearAutoRefreshTimer, fetchSingleFileDetail, paneId, t, workspaceId]);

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

  useEffect(() => {
    if (isViewVisible && activeTab === 'changes') {
      void loadChanges();
    } else {
      clearAutoRefreshTimer();
      pendingAutoRefreshRef.current = false;
    }
  }, [activeTab, clearAutoRefreshTimer, isViewVisible, loadChanges]);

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
    const drawer = asideRef.current;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const alreadyInsideDrawer = Boolean(activeEl && drawer?.contains(activeEl));
    const onInactiveTab =
      !isFilesMode &&
      activeEl instanceof HTMLElement &&
      Boolean(drawer?.contains(activeEl)) &&
      activeEl.getAttribute('role') === 'tab' &&
      activeEl.getAttribute('aria-selected') !== 'true';
    if (!wasOverlayVisibleRef.current || !alreadyInsideDrawer || onInactiveTab) {
      wasOverlayVisibleRef.current = true;
      const target = isFilesMode
        ? drawer?.querySelector<HTMLElement>('[data-testid="workspace-file-back"]') ??
          drawer?.querySelector<HTMLElement>('[data-testid="workspace-files-filter"]') ??
          drawer?.querySelector<HTMLElement>('[data-testid="changes-close-btn"]')
        : drawer?.querySelector<HTMLElement>('[role="tablist"] [role="tab"][aria-selected="true"]');
      target?.focus({ preventScroll: true });
    }
  }, [isOverlayViewport, isViewVisible, activeTab, isFilesMode]);

  if (!activeWorkspace) return null;

  const chosenTaskId = taskChoice?.paneId === paneId ? taskChoice?.taskId : undefined;
  const selectedTask = openTasks.find((task) => task.id === chosenTaskId)
    ?? openTasks.find((task) => task.id === focusedRuntime?.activeTaskId)
    ?? openTasks[0];
  const hasReadyTask = openTasks.some((item) => item.status === 'ready');
  const panelProps = {
    id: `${tabId}-${activeTab}-panel`,
    role: 'tabpanel',
    'aria-labelledby': `${tabId}-${activeTab}`,
    tabIndex: 0,
    className: 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
  };

  const toggleFileExpand = async (file: WorkspaceGitChangeFile) => {
    const nextOpen = !(Object.hasOwn(expandedFiles, file.path) && expandedFiles[file.path]);
    setExpandedFiles((prev) => ({ ...prev, [file.path]: nextOpen }));
    if (
      nextOpen &&
      needsFilePreview(file, Boolean(changes?.truncated)) &&
      !Object.hasOwn(fileDetails, file.path)
    ) {
      await fetchSingleFileDetail(file.path);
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
      setExpandedFiles({});
      return;
    }
    const next: Record<string, boolean> = Object.create(null);
    for (const file of changes.files) {
      next[file.path] = true;
      if (
        needsFilePreview(file, changes.truncated) &&
        !Object.hasOwn(fileDetails, file.path)
      ) {
        void fetchSingleFileDetail(file.path);
      }
    }
    setExpandedFiles(next);
  };

  const maxDrawerWidth = Math.max(
    MIN_COMPANION_DRAWER_WIDTH,
    Math.floor(viewportWidth * MAX_COMPANION_DRAWER_VIEWPORT_RATIO),
  );
  const effectiveDrawerWidth = clampCompanionDrawerWidth(drawerWidth, viewportWidth);

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isOverlayViewport || event.button !== 0) return;
    event.preventDefault();
    dragCleanupRef.current?.();
    const startX = event.clientX;
    const startWidth = effectiveDrawerWidth;
    let latestWidth = startWidth;
    setIsResizing(true);
    setCompanionDrawerResizing(true);

    const onPointerMove = (moveEvent: PointerEvent) => {
      latestWidth = clampCompanionDrawerWidth(
        startWidth + (startX - moveEvent.clientX),
        readViewportWidth(),
      );
      setDrawerWidth(latestWidth);
    };

    const finish = () => {
      cleanup();
      const saved = saveCompanionDrawerWidth(latestWidth, readViewportWidth());
      setDrawerWidth(saved);
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      dragCleanupRef.current = null;
      setIsResizing(false);
      setCompanionDrawerResizing(false);
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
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

  const drawerLabel = isFilesMode ? t('panes.files.drawerAriaLabel') : t('panes.changes.ariaLabel');
  const reviewTabs = CHANGES_REVIEW_TABS.map(({ id, label, icon: Icon }) => ({
    value: id,
    id: `${tabId}-${id}`,
    controls: `${tabId}-${id}-panel`,
    icon: <Icon aria-hidden="true" />,
    label:
      id === 'gate' && hasReadyTask ? (
        <>
          {t(label)}
          <StatusDot tone="ok" />
        </>
      ) : (
        t(label)
      ),
    count: id === 'changes' && changes && changes.files.length > 0 ? changes.files.length : undefined,
  }));

  const content = isFilesMode ? (
    <WorkspaceFilesPanel
      workspaceId={workspaceId}
      paneId={paneId}
      paneName={focusedConfig?.name}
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
    />
  ) : (
    <>
      <header
        data-testid="changes-drawer-header"
        style={{ minHeight: `${PANE_HEADER_HEIGHT_REM}rem` }}
        className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 max-lg:py-1 max-sm:px-2"
      >
        <SegmentedControl
          kind="tabs"
          aria-label={t('panes.changes.ariaLabel')}
          data-testid="changes-review-tabs"
          value={activeTab}
          onChange={(next) => openCompanionDrawer(next)}
          options={reviewTabs}
          className="min-w-0"
        />

        {/* 预留两个图标按钮的宽度，切换页签时右侧不跳动；触屏时按钮放大到 44 */}
        <div className="flex min-w-[3.125rem] shrink-0 items-center justify-end gap-0.5 pointer-coarse:min-w-[calc(88px+0.125rem)]">
          {activeTab === 'changes' && (
            <Tooltip content={t('panes.changes.refreshTitle')}>
              <Button
                variant="secondary"
                size="sm"
                iconOnly
                data-testid="changes-refresh-btn"
                disabled={loading}
                onClick={() => void loadChanges()}
                aria-label={t('panes.changes.refreshTitle')}
              >
                <RefreshCw className={loading ? 'animate-spin' : undefined} />
              </Button>
            </Tooltip>
          )}
          <Tooltip content={t('panes.changes.closeTitle')}>
            <Button
              variant="secondary"
              size="sm"
              iconOnly
              data-testid="changes-close-btn"
              onClick={() => setChangesDrawerOpen(false)}
              aria-label={t('panes.changes.closeTitle')}
            >
              <X />
            </Button>
          </Tooltip>
        </div>
      </header>

      {CHANGES_REVIEW_TABS.map(({ id }) => id !== activeTab && (
        <div key={id} id={`${tabId}-${id}-panel`} role="tabpanel" aria-labelledby={`${tabId}-${id}`} hidden />
      ))}
      {activeTab === 'changes' ? (
        <div {...panelProps}>
          {/* Context strip: branch + SHA + focused pane scope + totals */}
          <div data-testid="changes-diff-context" className={COMPANION_SUBHEADER_STRIP_CLASS}>
            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-[var(--text-secondary)] @container">
              {changes && (
                <>
                  <GitBranch className="size-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                  <span className="font-mono-code min-w-0 truncate font-medium text-[var(--text-primary)]">{changes.branch}</span>
                  {changes.headSha && (
                    <span className="font-mono-code tabular-nums hidden shrink-0 text-11 text-[var(--text-faint)] @[10rem]:inline">
                      {shortSha(changes.headSha)}
                    </span>
                  )}
                </>
              )}
              {focusedConfig && (
                <span className="hidden min-w-0 truncate text-12 text-[var(--text-muted)] @[8rem]:inline">
                  {changes && '· '}{focusedConfig.name}
                </span>
              )}
            </div>

            {changes && !changes.clean && changes.files.length > 0 && (
              <div className="flex shrink-0 items-center gap-1.5 max-sm:gap-1">
                <div className="font-mono-code tabular-nums flex shrink-0 items-center gap-1.5 text-11 max-sm:gap-1">
                  <span className="text-[var(--ok-fg)]">+{changes.totalAdditions}</span>
                  <span className="text-[var(--danger-fg)]">-{changes.totalDeletions}</span>
                </div>
                <span aria-hidden="true" className="h-3 w-px bg-[var(--border-subtle)]" />
                <ToggleButton
                  size="sm"
                  pressed={wrapLines}
                  data-testid="changes-wrap-toggle"
                  title={t('panes.changes.wrapLinesTitle')}
                  onClick={() => setWrapLines((v) => !v)}
                >
                  <WrapText aria-hidden="true" />
                  <span>{t('panes.changes.wrapLines')}</span>
                </ToggleButton>
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="changes-expand-all-toggle"
                  onClick={handleToggleAllChangesFiles}
                >
                  {allChangesExpanded
                    ? t('panes.changes.collapseAll')
                    : t('panes.changes.expandAll')}
                </Button>
              </div>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
            {error ? (
              <Notice tone="danger">{error}</Notice>
            ) : !changes ? (
              <div role="status" className="flex items-center justify-center gap-2 py-12 text-12 text-[var(--text-muted)]">
                <Spinner decorative />
                <span>{t('panes.changes.loading')}</span>
              </div>
            ) : changes.clean || changes.files.length === 0 ? (
              <EmptyState
                data-testid="changes-clean-state"
                icon={<FileDiff />}
                title={t('panes.changes.cleanTitle')}
                description={t('panes.changes.cleanDesc', {
                  branch: changes?.branch ?? activeWorkspace.defaultBranch,
                })}
                className="py-12"
              />
            ) : (
              <div className="space-y-1.5">
                {changes.truncated && <Notice tone="warn">{t('panes.changes.truncatedNotice')}</Notice>}

                <GitDiffFileList
                  files={changes.files}
                  fileDetails={fileDetails}
                  expandedFiles={expandedFiles}
                  loadingFiles={loadingFiles}
                  fileErrors={fileErrors}
                  fileTruncated={fileTruncated}
                  onRetryFile={(file) => void fetchSingleFileDetail(file.path)}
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
            workspaceId={workspaceId}
            defaultBranch={activeWorkspace.defaultBranch}
            paneId={paneId}
            paneName={focusedConfig?.name}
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
                <Select
                  id={isViewVisible ? 'companion-gate-task-select' : undefined}
                  data-testid="companion-gate-task-select"
                  value={selectedTask.id}
                  onChange={(taskId) => setTaskChoice({ paneId, taskId })}
                  options={openTasks.map((item) => ({
                    value: item.id,
                    label: `${typeof item.seq === 'number' ? `#${item.seq} ` : ''}${item.title}`,
                  }))}
                  className="min-w-0 flex-1"
                />
              </div>
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <MergeGateCard
                  key={selectedTask.id}
                  workspaceId={activeWorkspace.id}
                  task={selectedTask}
                  onMerged={() => void refreshActiveWorkspace()}
                />
              </div>
            </>
          ) : (
            <>
              <div data-testid="changes-gate-context" className={COMPANION_SUBHEADER_STRIP_CLASS}>
                <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-[var(--text-secondary)]">
                  <GitBranch className="size-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                  <span className="font-mono-code min-w-0 truncate font-medium text-[var(--text-primary)]">
                    {activeWorkspace.defaultBranch}
                  </span>
                  {focusedConfig && (
                    <span className="min-w-0 truncate text-12 text-[var(--text-muted)]">
                      · {focusedConfig.name}
                    </span>
                  )}
                </div>
              </div>
              <EmptyState
                icon={<GitMerge />}
                title={t('panes.changes.noTasksTitle')}
                description={t('panes.changes.noTasksDesc')}
                action={
                  <Button variant="secondary" size="md" onClick={() => setActiveView('board')}>
                    {t('panes.changes.openBoard')}
                  </Button>
                }
                className="flex-1 justify-center px-5 py-12"
              />
            </>
          )}
        </div>
      )}
    </>
  );

  const drawerAttrs = {
    ref: asideRef,
    id: isViewVisible ? 'changes-companion-drawer' : undefined,
    'data-testid': 'changes-companion-drawer',
    'data-drawer-mode': isFilesMode ? 'files' : 'changes',
    'data-overlay': isOverlayViewport ? 'true' : 'false',
  } as const;

  // 窄于 80rem 时是盖在工作台上的非模态抽屉，挂到 body：Esc、点遮罩关闭和焦点圈定由 DrawerShell 负责，
  // 打开时的焦点落点由上面的 useLayoutEffect 决定，回焦由 PanesView 负责（它知道该回到哪个窗格的终端），所以不让 DrawerShell 回焦。
  // 它是伴随面板（companion），不挡 App 的全局入口，和宽屏停靠时一样，Ctrl+Shift+D / E 照常切换、关闭它。
  // 工作区藏到后台时（切到别的工作区或看板）抽屉跟着收起，回来时再打开。
  if (isOverlayViewport) {
    if (typeof document === 'undefined') return null;
    return createPortal(
      <DrawerShell
        open={isViewVisible}
        onClose={() => setChangesDrawerOpen(false)}
        companion
        size="lg"
        restoreFocus={false}
        ariaLabel={drawerLabel}
      >
        <div {...drawerAttrs} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {content}
        </div>
      </DrawerShell>,
      document.body,
    );
  }

  // 宽屏时停靠在工作区右侧，是版面的一部分，左边缘可拖动调宽
  return (
    <aside
      {...drawerAttrs}
      aria-label={drawerLabel}
      style={{ width: `${effectiveDrawerWidth}px` }}
      className="relative flex h-full min-w-0 shrink-0 flex-col overflow-hidden border-l border-[var(--border-subtle)] bg-[var(--bg-surface)]"
    >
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
        className={`focus-ring-inset absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize select-none transition-colors duration-150 ease-[var(--ease)] ${
          isResizing ? 'bg-[var(--accent-fg)]/70' : 'hover:bg-[var(--accent-fg)]/40'
        }`}
      />
      {content}
    </aside>
  );
}
