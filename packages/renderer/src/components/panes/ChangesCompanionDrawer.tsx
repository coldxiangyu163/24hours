import { useCallback, useEffect, useId, useMemo, useState, type KeyboardEvent } from 'react';
import {
  FileDiff,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  Loader2,
  RefreshCw,
  X,
} from 'lucide-react';
import type {
  WorkspaceGitChangeFile,
  WorkspaceGitChangesResponse,
} from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { shortSha } from '../../utils/format';
import { MergeGateCard } from '../board/MergeGateCard';
import { GitDiffFileList } from './GitDiffFileList';
import { WorkspaceCommitsPanel } from './WorkspaceCommitsPanel';
import { WorkspaceFilesPanel } from './WorkspaceFilesPanel';

const COMPANION_TABS = [
  { id: 'changes', testId: 'changes-tab-working-tree', label: 'panes.changes.tabWorkingTree', icon: FileDiff },
  { id: 'files', testId: 'changes-tab-files', label: 'panes.files.tab', icon: FolderOpen },
  { id: 'commits', testId: 'changes-tab-commits', label: 'panes.commits.tab', icon: GitCommitHorizontal },
  { id: 'gate', testId: 'changes-tab-task-gate', label: 'panes.changes.tabTaskGate', icon: GitMerge },
] as const;

const HEADER_ACTION_CLASS = 'inline-flex size-6 items-center justify-center rounded text-[var(--text-muted)] transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] max-lg:min-h-[44px] max-lg:min-w-[44px]';

export function ChangesCompanionDrawer() {
  const { t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const panes = useAppStore((s) => s.panes);
  const tasks = useAppStore((s) => s.tasks);
  const focusedPaneId = useAppStore((s) => s.focusedPaneId);
  const activeTab = useAppStore((s) => s.companionDrawerTab);
  const openCompanionDrawer = useAppStore((s) => s.openCompanionDrawer);
  const setChangesDrawerOpen = useAppStore((s) => s.setChangesDrawerOpen);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const refreshActiveWorkspace = useAppStore((s) => s.refreshActiveWorkspace);

  const tabId = useId();
  const [changes, setChanges] = useState<WorkspaceGitChangesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>({});
  const [fileDetails, setFileDetails] = useState<Record<string, WorkspaceGitChangeFile>>({});
  const [loadingFile, setLoadingFile] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string>('');

  const workspaceId = activeWorkspace?.id ?? '';
  const focusedConfig = activeWorkspace?.panes.find((p) => p.id === focusedPaneId);
  const focusedRuntime = panes.find((p) => p.paneId === focusedConfig?.id && p.workspaceId === workspaceId);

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

  // Keep selected Task Gate target synced with focused pane activeTaskId or highest-priority open task
  useEffect(() => {
    if (focusedRuntime?.activeTaskId) {
      if (tasks.some((item) => item.id === focusedRuntime.activeTaskId)) {
        setSelectedTaskId(focusedRuntime.activeTaskId);
        return;
      }
    }
    setSelectedTaskId((prev) => {
      if (prev && openTasks.some((item) => item.id === prev)) return prev;
      return openTasks[0]?.id ?? '';
    });
  }, [focusedRuntime?.activeTaskId, openTasks, tasks]);

  const loadChanges = useCallback(async () => {
    if (!workspaceId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.getWorkspaceGitChanges(workspaceId, {
        paneId: focusedPaneId || undefined,
      });
      setChanges(res);
      setFileDetails({});
      // Auto-expand first file when there are 1-3 modified files with inline hunks
      if (res.files.length > 0 && res.files.length <= 3 && res.files[0]?.hunks?.length) {
        setExpandedFiles({ [res.files[0].path]: true });
      } else {
        setExpandedFiles({});
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('panes.changes.loadError'));
    } finally {
      setLoading(false);
    }
  }, [workspaceId, focusedPaneId, t]);

  useEffect(() => {
    if (activeTab === 'changes') {
      void loadChanges();
    }
  }, [activeTab, loadChanges]);

  if (!activeWorkspace) return null;

  const selectedTask = tasks.find((item) => item.id === selectedTaskId) ?? openTasks[0] ?? null;
  const hasReadyTask = openTasks.some((item) => item.status === 'ready');
  const panelProps = {
    id: `${tabId}-${activeTab}-panel`,
    role: 'tabpanel',
    'aria-labelledby': `${tabId}-${activeTab}`,
    tabIndex: 0,
    className: 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = COMPANION_TABS.length - 1;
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
    openCompanionDrawer(COMPANION_TABS[next]!.id);
  };

  const toggleFileExpand = async (file: WorkspaceGitChangeFile) => {
    const nextOpen = !(Object.hasOwn(expandedFiles, file.path) && expandedFiles[file.path]);
    setExpandedFiles((prev) => ({ ...prev, [file.path]: nextOpen }));
    if (
      nextOpen &&
      !file.isBinary &&
      (!file.hunks || file.hunks.length === 0) &&
      !Object.hasOwn(fileDetails, file.path)
    ) {
      setLoadingFile(file.path);
      try {
        const single = await apiClient.getWorkspaceGitChanges(workspaceId, {
          paneId: focusedPaneId || undefined,
          file: file.path,
        });
        const matched = single.files.find((f) => f.path === file.path);
        if (matched) {
          setFileDetails((prev) => ({ ...prev, [file.path]: matched }));
        }
      } catch {
        // leave summary-only state
      } finally {
        setLoadingFile((cur) => (cur === file.path ? null : cur));
      }
    }
  };

  return (
    <aside
      id="changes-companion-drawer"
      data-testid="changes-companion-drawer"
      aria-label={t('companion.ariaLabel')}
      className="absolute inset-0 z-[var(--z-drawer-bottom)] flex min-w-0 flex-col overflow-hidden bg-[var(--bg-surface)] lg:static lg:z-auto lg:h-full lg:w-[23.75rem] lg:max-w-[48%] lg:shrink-0 lg:border-l lg:border-[var(--border-subtle)] xl:w-[26.25rem]"
    >
      <header className="flex shrink-0 items-start justify-between gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-rail)]/65 px-2 py-1">
        <div
          role="tablist"
          aria-label={t('companion.ariaLabel')}
          className="inline-flex min-w-0 flex-wrap items-stretch rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5"
        >
          {COMPANION_TABS.map(({ id, testId, label, icon: Icon }, index) => (
            <button
              key={id}
              id={`${tabId}-${id}`}
              type="button"
              role="tab"
              data-testid={testId}
              aria-controls={`${tabId}-${id}-panel`}
              aria-selected={activeTab === id}
              tabIndex={activeTab === id ? 0 : -1}
              onClick={() => openCompanionDrawer(id)}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
              className={`inline-flex min-h-6 min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-sm px-1.5 py-0.5 text-left text-[0.6875rem] font-medium transition-colors motion-reduce:transition-none max-lg:min-h-[44px] ${
                activeTab === id
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Icon aria-hidden="true" className="size-3 shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{t(label)}</span>
              {id === 'changes' && changes && changes.files.length > 0 && (
                <span aria-hidden="true" className="font-mono-code tabular-nums shrink-0 rounded bg-[var(--bg-elevated)] px-1 text-[0.625rem] text-[var(--text-secondary)]">
                  {changes.files.length}
                </span>
              )}
              {id === 'gate' && hasReadyTask && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-emerald-500" />}
            </button>
          ))}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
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

      {COMPANION_TABS.map(({ id }) => id !== activeTab && (
        <div key={id} id={`${tabId}-${id}-panel`} role="tabpanel" aria-labelledby={`${tabId}-${id}`} hidden />
      ))}
      {activeTab === 'changes' ? (
        <div {...panelProps}>
          {/* Context strip: branch + SHA + focused pane scope + totals */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-app)]/50 px-3 py-1.5 text-[0.6875rem]">
            <div className="flex min-w-0 items-center gap-1.5 text-[var(--text-secondary)]">
              <GitBranch className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
              <span className="font-mono-code truncate font-medium text-[var(--text-primary)]">
                {changes?.branch ?? activeWorkspace.defaultBranch}
              </span>
              {changes?.headSha && (
                <span className="font-mono-code tabular-nums shrink-0 text-[0.625rem] text-[var(--text-faint)]">
                  {shortSha(changes.headSha)}
                </span>
              )}
              {focusedConfig && (
                <span className="truncate text-[0.625rem] text-[var(--text-muted)]">
                  · {focusedConfig.name}
                </span>
              )}
            </div>

            {changes && !changes.clean && (
              <div className="font-mono-code tabular-nums flex shrink-0 items-center gap-1.5 text-[0.65625rem]">
                <span className="text-emerald-600 dark:text-emerald-400">
                  +{changes.totalAdditions}
                </span>
                <span className="text-rose-600 dark:text-rose-400">
                  -{changes.totalDeletions}
                </span>
              </div>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
            {loading && !changes ? (
              <div className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>{t('panes.changes.loading')}</span>
              </div>
            ) : error ? (
              <div className="rounded-lg border border-rose-500/25 bg-rose-500/[0.06] px-3 py-2.5 text-xs text-rose-700 dark:text-rose-300">
                {error}
              </div>
            ) : !changes || changes.clean || changes.files.length === 0 ? (
              <div
                data-testid="changes-clean-state"
                className="flex flex-col items-center justify-center px-4 py-12 text-center"
              >
                <div className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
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
                {changes.truncated && (
                  <div className="rounded-md border border-amber-500/25 bg-amber-500/[0.06] px-2.5 py-1.5 text-[0.6875rem] text-amber-700 dark:text-amber-300">
                    {t('panes.changes.truncatedNotice')}
                  </div>
                )}

                <GitDiffFileList
                  files={changes.files}
                  fileDetails={fileDetails}
                  expandedFiles={expandedFiles}
                  loadingFiles={loadingFile}
                  onToggleFile={(file) => void toggleFileExpand(file)}
                  testIdPrefix="changes-file"
                  showStagedTag
                />
              </div>
            )}
          </div>
        </div>
      ) : activeTab === 'files' ? (
        <div {...panelProps}>
          <WorkspaceFilesPanel
            workspaceId={workspaceId}
            paneId={focusedConfig?.id}
            paneName={focusedConfig?.name}
            contextPath={focusedRuntime?.worktreePath || focusedRuntime?.cwd || focusedConfig?.cwd || activeWorkspace.repoPath}
          />
        </div>
      ) : activeTab === 'commits' ? (
        <div {...panelProps}>
          <WorkspaceCommitsPanel
            workspaceId={workspaceId}
            defaultBranch={activeWorkspace.defaultBranch}
            paneId={focusedConfig?.id}
            paneName={focusedConfig?.name}
            contextPath={focusedRuntime?.worktreePath || focusedRuntime?.cwd || focusedConfig?.cwd || activeWorkspace.repoPath}
          />
        </div>
      ) : (
        <div {...panelProps}>
          {openTasks.length > 0 && selectedTask ? (
            <>
              <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-app)]/50 px-3 py-1.5">
                <label
                  htmlFor="companion-gate-task-select"
                  className="shrink-0 text-[0.65625rem] font-medium text-[var(--text-muted)]"
                >
                  {t('panes.changes.selectTaskLabel')}
                </label>
                <select
                  id="companion-gate-task-select"
                  data-testid="companion-gate-task-select"
                  value={selectedTask.id}
                  onChange={(e) => setSelectedTaskId(e.target.value)}
                  className="h-6 min-w-0 flex-1 cursor-pointer truncate rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[0.6875rem] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                >
                  {openTasks.map((item) => (
                    <option key={item.id} value={item.id}>
                      {typeof item.seq === 'number' ? `#${item.seq} ` : ''}
                      {item.title}
                    </option>
                  ))}
                </select>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                <MergeGateCard
                  workspaceId={activeWorkspace.id}
                  task={selectedTask}
                  onMerged={() => void refreshActiveWorkspace()}
                />
              </div>
            </>
          ) : (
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
          )}
        </div>
      )}
    </aside>
  );
}
