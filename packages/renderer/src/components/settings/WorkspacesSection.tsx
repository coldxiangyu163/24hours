import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  Copy,
  FolderGit2,
  GitBranch,
  Pencil,
  Plus,
  Search,
  SlidersHorizontal,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  DEFAULT_MERGE_AUTHORITY,
  type MergeAuthority,
  type WorkspaceConfig,
  type WorkspaceRuntimeSummary,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { useCopyFeedback } from '../common/CopyButton';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { useSettingsDraftGuard } from './useSettingsDraftGuard';

export function formatCompactHomePath(rawPath: string): string {
  return rawPath
    .replace(/^\/home\/[^/]+(?=\/)/, '~')
    .replace(/^\/Users\/[^/]+(?=\/)/, '~');
}

export function filterWorkspaces(
  workspaces: WorkspaceConfig[],
  query: string,
): WorkspaceConfig[] {
  const q = query.trim().toLowerCase();
  if (!q) return workspaces;
  return workspaces.filter(
    (ws) =>
      ws.name.toLowerCase().includes(q) ||
      ws.repoPath.toLowerCase().includes(q) ||
      ws.defaultBranch.toLowerCase().includes(q),
  );
}

interface WorkspacePathCopyButtonProps {
  repoPath: string;
}

function WorkspacePathCopyButton({ repoPath }: WorkspacePathCopyButtonProps) {
  const { t } = useI18n();
  const { copied, copy } = useCopyFeedback(2000);
  const compactPath = formatCompactHomePath(repoPath);

  return (
    <button
      type="button"
      onClick={() => void copy(repoPath)}
      title={
        copied
          ? t('settings.workspaces.copied')
          : t('settings.workspaces.copyPathTitle', { path: repoPath })
      }
      className="group/path inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
    >
      <span className="font-mono-code truncate text-[0.6875rem] text-[var(--text-muted)] transition group-hover/path:text-[var(--text-primary)]">
        {compactPath}
      </span>
      {copied ? (
        <span className="inline-flex shrink-0 items-center gap-0.5 text-[0.625rem] font-medium text-emerald-600 dark:text-emerald-400">
          <Check className="h-3 w-3" aria-hidden="true" />
          <span>{t('settings.workspaces.copied')}</span>
        </span>
      ) : (
        <Copy
          aria-hidden="true"
          className="h-3 w-3 shrink-0 text-[var(--text-faint)] opacity-0 transition group-hover/path:opacity-100 group-focus-visible/path:opacity-100"
        />
      )}
    </button>
  );
}

export function WorkspacesSection() {
  const { t } = useI18n();
  const workspaces = useAppStore((s) => s.workspaces);
  const loadingWorkspaces = useAppStore((s) => s.loadingWorkspaces);
  const workspaceListError = useAppStore((s) => s.workspaceListError);
  const fetchWorkspaces = useAppStore((s) => s.fetchWorkspaces);
  const workspaceSummaries = useAppStore((s) => s.workspaceSummaries);
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const activePanes = useAppStore((s) => s.panes);
  const activeTasks = useAppStore((s) => s.tasks);
  const activePatrols = useAppStore((s) => s.patrols);

  const navigateToWorkspace = useAppStore((s) => s.navigateToWorkspace);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const setNewWorkspaceModalOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);
  const renameWorkspace = useAppStore((s) => s.renameWorkspace);
  const deleteWorkspace = useAppStore((s) => s.deleteWorkspace);
  const refreshWorkspaceSummaries = useAppStore((s) => s.refreshWorkspaceSummaries);
  const requestSettingsNavigation = useAppStore((s) => s.requestSettingsNavigation);

  const [query, setQuery] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [savingRename, setSavingRename] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<WorkspaceConfig | null>(null);
  const [deleting, setDeleting] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameOpenerRef = useRef<HTMLButtonElement | null>(null);
  const renameOriginal = useRef('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    if (!useAppStore.getState().loadingWorkspaces) void refreshWorkspaceSummaries();
  }, [refreshWorkspaceSummaries]);

  useEffect(() => {
    if (renamingId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    } else if (renameOpenerRef.current) {
      renameOpenerRef.current.focus();
      renameOpenerRef.current = null;
    }
  }, [renamingId]);

  const activeLiveSummary = useMemo<WorkspaceRuntimeSummary>(
    () => ({
      runningPaneCount: activePanes.filter((p) => p.status !== 'exited').length,
      openTaskCount: activeTasks.filter((task) => !task.archived && task.status !== 'done').length,
      enabledPatrolCount: activePatrols.filter((p) => p.enabled).length,
    }),
    [activePanes, activeTasks, activePatrols],
  );

  const getSummary = (ws: WorkspaceConfig): WorkspaceRuntimeSummary => {
    if (activeWorkspace && ws.id === activeWorkspace.id) {
      return activeLiveSummary;
    }
    return (
      workspaceSummaries[ws.id] ?? {
        runningPaneCount: 0,
        openTaskCount: 0,
        enabledPatrolCount: (ws.patrols ?? []).filter((p) => p.enabled).length,
      }
    );
  };

  const mergeAuthorityLabels: Record<MergeAuthority, string> = {
    human: t('settings.workspaces.mergeShort.human'),
    advisor: t('settings.workspaces.mergeShort.advisor'),
    either: t('settings.workspaces.mergeShort.either'),
  };

  const filtered = useMemo(() => filterWorkspaces(workspaces, query), [workspaces, query]);

  const startRename = (ws: WorkspaceConfig, opener: HTMLButtonElement) => {
    renameOpenerRef.current = opener;
    renameOriginal.current = ws.name;
    setRenameError(null);
    setRenamingId(ws.id);
    setRenameDraft(ws.name);
  };

  const cancelRename = () => {
    setRenamingId(null);
    setRenameDraft('');
    setRenameError(null);
  };

  const renameWorkspaceDraft = renamingId ? workspaces.find((ws) => ws.id === renamingId) : undefined;
  useSettingsDraftGuard(Boolean(renameWorkspaceDraft) && !savingRename && renameDraft.trim() !== renameOriginal.current, cancelRename);

  const changeFilter = (value: string) => {
    if (renameWorkspaceDraft && filterWorkspaces([renameWorkspaceDraft], value).length === 0) {
      requestSettingsNavigation(() => { cancelRename(); setQuery(value); });
    } else {
      setQuery(value);
    }
  };

  const commitRename = async (ws: WorkspaceConfig) => {
    if (savingRename) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    if (trimmed === ws.name) {
      cancelRename();
      return;
    }
    setSavingRename(true);
    setRenameError(null);
    try {
      await renameWorkspace(ws.id, trimmed);
      cancelRename();
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : t('settings.saveError'));
    } finally {
      setSavingRename(false);
    }
  };

  const openWorkspace = async (wsId: string, destination: 'panes' | 'squad') => {
    setSwitchingId(wsId);
    try {
      await navigateToWorkspace(wsId, () => {
        if (destination === 'panes') setActiveView('panes');
        else setSettingsTab('squad');
      });
    } finally {
      setSwitchingId((current) => current === wsId ? null : current);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteWorkspace(pendingDelete.id);
      if (renamingId === pendingDelete.id) cancelRename();
      setPendingDelete(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : t('settings.deleteError'));
    } finally {
      setDeleting(false);
    }
  };

  const pendingDeleteSummary = pendingDelete ? getSummary(pendingDelete) : null;
  const deleteDialogDescription = pendingDelete
    ? `${
        pendingDeleteSummary && pendingDeleteSummary.runningPaneCount > 0
          ? t('settings.workspaces.deleteDialogRunningWarning', {
              count: pendingDeleteSummary.runningPaneCount,
            })
          : ''
      }${t('settings.workspaces.deleteDialogDesc', { name: pendingDelete.name })}`
    : '';

  return (
    <section id="settings-workspaces" data-testid="workspaces-section" className="@container space-y-5">
      {/* Header Row */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_12rem]">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold leading-6 tracking-[-0.02em] text-[var(--text-primary)]">
              {t('settings.tab.workspaces')}
            </h3>
            {(workspaces.length > 0 || (!loadingWorkspaces && !workspaceListError)) && (
            <span className="font-mono-code tabular-nums rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--text-secondary)]">
              {workspaces.length}
            </span>
            )}
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            {t('settings.workspaces.subtitle')}
          </p>
        </div>

        <button
          type="button"
          data-testid="workspaces-new-button"
          onClick={() => setNewWorkspaceModalOpen(true)}
          className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-semibold text-white transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('settings.workspaces.newButton')}</span>
        </button>
      </div>

      {/* Search / Filter Bar */}
      {workspaces.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="relative w-full @[26rem]:w-80">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-faint)]"
            />
            <input
              type="text"
              data-testid="workspaces-search"
              value={query}
              onChange={(e) => changeFilter(e.target.value)}
              placeholder={t('settings.workspaces.searchPlaceholder')}
              aria-label={t('settings.workspaces.searchPlaceholder')}
              className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/20"
            />
            {query.trim().length > 0 && (
              <button
                type="button"
                onClick={() => setQuery('')}
                aria-label={t('settings.workspaces.clearSearch')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {query.trim().length > 0 && (
            <span className="font-mono-code tabular-nums text-[0.6875rem] text-[var(--text-muted)]">
              {t('settings.workspaces.filteredCount', {
                shown: filtered.length,
                total: workspaces.length,
              })}
            </span>
          )}
        </div>
      )}

      {/* Workspace Table / Empty States */}
      {workspaceListError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-[var(--text-primary)]">
          <div className="min-w-0">
            <p className="font-medium">{t('workspaceLoad.title')}</p>
            <p className="mt-1">{t(workspaceListError)} {workspaces.length > 0 && t('settings.cachedList')}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="focus-ring rounded-md bg-[var(--accent)] px-3 py-2 text-xs font-medium text-white disabled:opacity-50" disabled={loadingWorkspaces} onClick={() => void fetchWorkspaces()}>{t('workspaceLoad.retry')}</button>
            <button type="button" className="focus-ring rounded-md border border-[var(--border-default)] px-3 py-2 text-xs font-medium hover:bg-[var(--bg-elevated)]" onClick={() => setSettingsTab('daemon')}>{t('workspaceLoad.settings')}</button>
          </div>
        </div>
      )}
      {loadingWorkspaces && <p role="status" className="px-1 text-xs text-[var(--text-muted)]">{t('workspaceLoad.loading')}</p>}
      {workspaces.length === 0 && (loadingWorkspaces || workspaceListError) ? null : workspaces.length === 0 ? (
        <div
          data-testid="workspaces-empty"
          className="flex flex-col items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-12 text-center"
        >
          <span className="flex h-10 w-10 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]">
            <FolderGit2 className="h-5 w-5" aria-hidden="true" />
          </span>
          <h4 className="mt-3 text-sm font-medium text-[var(--text-primary)]">
            {t('settings.workspaces.emptyTitle')}
          </h4>
          <p className="mt-1 max-w-md text-xs text-[var(--text-muted)]">
            {t('settings.workspaces.emptyDesc')}
          </p>
          <button
            type="button"
            onClick={() => setNewWorkspaceModalOpen(true)}
            className="mt-4 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 text-xs font-semibold text-white transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{t('settings.workspaces.newButton')}</span>
          </button>
        </div>
      ) : filtered.length === 0 ? (
        <div
          data-testid="workspaces-no-matches"
          className="flex flex-col items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-10 text-center"
        >
          <p className="max-w-full text-xs [overflow-wrap:anywhere] text-[var(--text-secondary)]">
            {t('settings.workspaces.noMatchesTitle', { query: query.trim() })}
          </p>
          <button
            type="button"
            onClick={() => setQuery('')}
            className="mt-3 inline-flex h-7 cursor-pointer items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
          >
            {t('settings.workspaces.noMatchesReset')}
          </button>
        </div>
      ) : (
        <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {/* Table header for the column layout */}
          <div className="hidden bg-[var(--bg-elevated)]/50 px-4 py-2 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-muted)] @[50rem]:grid @[50rem]:grid-cols-[minmax(0,2.5fr)_minmax(11.25rem,1.2fr)_minmax(11.25rem,1.25fr)_13.75rem] @[50rem]:gap-3">
            <span>{t('settings.workspaces.colWorkspacePath')}</span>
            <span>{t('settings.workspaces.colBranchPolicy')}</span>
            <span>{t('settings.workspaces.colSquadActivity')}</span>
            <span className="text-right">{t('settings.workspaces.colActions')}</span>
          </div>

          {filtered.map((ws) => {
            const isActive = ws.id === activeWorkspace?.id;
            const isRenaming = renamingId === ws.id;
            const isBusy = switchingId === ws.id;
            const summary = getSummary(ws);
            const totalPanes = ws.panes.length;
            const mergeAuthority = ws.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
            const mergeLabel =
              mergeAuthorityLabels[mergeAuthority] ?? mergeAuthorityLabels.human;

            const activityExtras: string[] = [];
            if (summary.openTaskCount > 0) {
              activityExtras.push(
                t('settings.workspaces.openTasksTag', { count: summary.openTaskCount }),
              );
            }
            if (summary.enabledPatrolCount > 0) {
              activityExtras.push(
                t(
                  summary.enabledPatrolCount === 1
                    ? 'settings.workspaces.patrolsTagSingle'
                    : 'settings.workspaces.patrolsTag',
                  { count: summary.enabledPatrolCount },
                ),
              );
            }

            return (
              <div
                key={ws.id}
                data-testid={`workspace-row-${ws.id}`}
                data-active={isActive ? 'true' : 'false'}
                className={`grid grid-cols-1 gap-2.5 px-4 py-3 transition @[50rem]:grid-cols-[minmax(0,2.5fr)_minmax(11.25rem,1.2fr)_minmax(11.25rem,1.25fr)_13.75rem] @[50rem]:items-center @[50rem]:gap-3 ${
                  isActive
                    ? 'bg-[var(--accent-soft)]/35 hover:bg-[var(--accent-soft)]/50'
                    : 'hover:bg-[var(--bg-elevated)]/40'
                }`}
              >
                {/* Col 1: Workspace Name (with inline rename) + Compact ~/ Path Copy */}
                <div className="min-w-0 space-y-0.5">
                  {isRenaming ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void commitRename(ws);
                      }}
                      className="flex items-center gap-1.5"
                    >
                      <input
                        ref={renameInputRef}
                        type="text"
                        data-testid={`workspace-rename-input-${ws.id}`}
                        value={renameDraft}
                        disabled={savingRename}
                        onChange={(e) => { setRenameDraft(e.target.value); setRenameError(null); }}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            cancelRename();
                          }
                        }}
                        aria-label={t('settings.workspaces.renameInputAria', { name: ws.name })}
                        className="h-7 min-w-0 flex-1 rounded-md border border-[var(--accent)] bg-[var(--bg-surface)] px-2 text-xs font-medium text-[var(--text-primary)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/30"
                      />
                      <button
                        type="submit"
                        disabled={savingRename || !renameDraft.trim()}
                        aria-label={t('settings.workspaces.saveRename')}
                        title={t('settings.workspaces.saveRename')}
                        className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md bg-[var(--accent)] text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Check className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={savingRename}
                        onClick={cancelRename}
                        aria-label={t('settings.workspaces.cancelRename')}
                        title={t('settings.workspaces.cancelRename')}
                        className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </form>
                  ) : (
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                        {ws.name}
                      </span>
                      {isActive && (
                        <span
                          data-testid={`workspace-active-badge-${ws.id}`}
                          className="shrink-0 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[0.625rem] font-medium leading-none text-[var(--accent-fg)]"
                        >
                          {t('settings.workspaces.activeBadge')}
                        </span>
                      )}
                    </div>
                  )}
                  {isRenaming && renameError && <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">{renameError}</p>}

                  <div className="min-w-0">
                    <WorkspacePathCopyButton repoPath={ws.repoPath} />
                  </div>
                </div>

                {/* Col 2: Branch & Policy */}
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="inline-flex min-w-0 max-w-full items-center gap-1 font-mono-code text-[0.6875rem] text-[var(--text-secondary)]">
                    <GitBranch
                      className="h-3 w-3 shrink-0 text-[var(--text-faint)]"
                      aria-hidden="true"
                    />
                    <span className="truncate">{ws.defaultBranch}</span>
                  </span>
                  {ws.worktreeEnabled && (
                    <span className="whitespace-nowrap rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-secondary)]">
                      {t('settings.workspaces.worktreePill')}
                    </span>
                  )}
                  <span className="whitespace-nowrap rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-muted)]">
                    {mergeLabel}
                  </span>
                </div>

                {/* Col 3: Squad & Live Activity */}
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-1.5 text-[0.6875rem]">
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        summary.runningPaneCount > 0
                          ? 'bg-emerald-500 animate-pulse'
                          : 'border border-[var(--border-strong)] bg-transparent'
                      }`}
                    />
                    <span
                      className={`tabular-nums truncate font-medium ${
                        summary.runningPaneCount > 0
                          ? 'text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)]'
                      }`}
                    >
                      {summary.runningPaneCount > 0
                        ? t('settings.workspaces.runningRatio', {
                            running: summary.runningPaneCount,
                            total: totalPanes,
                          })
                        : t(
                            totalPanes === 1
                              ? 'settings.workspaces.paneCountIdleSingle'
                              : 'settings.workspaces.paneCountIdle',
                            { total: totalPanes },
                          )}
                    </span>
                  </div>
                  {activityExtras.length > 0 && (
                    <div className="tabular-nums truncate pl-3 text-[0.6875rem] text-[var(--text-muted)]">
                      {activityExtras.join(' · ')}
                    </div>
                  )}
                </div>

                {/* Col 4: Crisp Always-Visible Actions */}
                <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
                  {isActive ? (
                    <button
                      type="button"
                      data-testid={`workspace-open-${ws.id}`}
                      onClick={() => void openWorkspace(ws.id, 'panes')}
                      className="inline-flex min-h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-0.5 text-xs font-medium text-[var(--accent-fg)] transition hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 dark:hover:brightness-110"
                    >
                      <Terminal className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>{t('settings.workspaces.openPanes')}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-testid={`workspace-switch-${ws.id}`}
                      disabled={isBusy}
                      onClick={() => void openWorkspace(ws.id, 'panes')}
                      className="inline-flex min-h-7 max-w-full cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 py-0.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <span>{t('settings.workspaces.switch')}</span>
                      <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                    </button>
                  )}

                  <button
                    type="button"
                    data-testid={`workspace-config-${ws.id}`}
                    disabled={isBusy}
                    onClick={() => void openWorkspace(ws.id, 'squad')}
                    aria-label={t('settings.workspaces.configureAria', { name: ws.name })}
                    title={t('settings.workspaces.configureTitle')}
                    className="cursor-pointer rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:opacity-50"
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                  </button>

                  <button
                    type="button"
                    data-testid={`workspace-rename-${ws.id}`}
                    disabled={savingRename}
                    onClick={(e) => {
                      const opener = e.currentTarget;
                      requestSettingsNavigation(() => isRenaming ? cancelRename() : startRename(ws, opener));
                    }}
                    aria-label={t('settings.workspaces.renameAria', { name: ws.name })}
                    title={t('settings.workspaces.renameTitle')}
                    className={`cursor-pointer rounded-md p-1.5 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 ${
                      isRenaming
                        ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] ring-1 ring-[var(--border-default)]'
                        : 'text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>

                  <button
                    type="button"
                    data-testid={`workspace-delete-${ws.id}`}
                    disabled={savingRename}
                    onClick={() => { setDeleteError(null); setPendingDelete(ws); }}
                    aria-label={t('settings.workspaces.removeAria', { name: ws.name })}
                    title={t('settings.workspaces.removeTitle')}
                    className="cursor-pointer rounded-md p-1.5 text-[var(--text-muted)] transition hover:bg-rose-500/12 hover:text-rose-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/50 dark:hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        title={t('settings.workspaces.deleteDialogTitle')}
        description={[deleteDialogDescription, deleteError].filter(Boolean).join(' ')}
        confirmLabel={t('settings.workspaces.deleteConfirm')}
        cancelLabel={t('common.cancel')}
        destructive
        busy={deleting}
        onConfirm={handleConfirmDelete}
        onCancel={() => {
          if (!deleting) setPendingDelete(null);
        }}
      />
    </section>
  );
}
