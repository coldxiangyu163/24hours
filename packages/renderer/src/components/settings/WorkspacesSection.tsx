import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  FolderGit2,
  GitBranch,
  Pencil,
  Plus,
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
import { CopyablePath } from '../common/CopyButton';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { Badge, CountBadge, StatusDot } from '../ui/badge';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { Input, SearchInput } from '../ui/input';
import { Notice } from '../ui/notice';
import { PageHeader } from '../ui/page-header';
import { Spinner } from '../ui/spinner';
import { ToggleButton } from '../ui/toggle-button';
import { Tooltip } from '../ui/tooltip';
import { useSettingsDraftGuard } from './useSettingsDraftGuard';
import { settingsToolbarClass, settingsToolbarEndClass } from './settingsStyles';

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
  workspaceId: string;
  repoPath: string;
}

function WorkspacePathCopyButton({ workspaceId, repoPath }: WorkspacePathCopyButtonProps) {
  const { t } = useI18n();
  return (
    <CopyablePath
      fullPath={repoPath}
      displayPath={formatCompactHomePath(repoPath)}
      copyTitle={t('settings.workspaces.copyPathTitle', { path: repoPath })}
      copiedLabel={t('settings.workspaces.copied')}
      testIdPrefix={`workspace-path-${workspaceId}`}
    />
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
  const renameErrorId = useId();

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
      <PageHeader
        title={
          <span className="inline-flex items-center gap-2">
            {t('settings.tab.workspaces')}
            {(workspaces.length > 0 || (!loadingWorkspaces && !workspaceListError)) && (
              <CountBadge count={workspaces.length} />
            )}
          </span>
        }
        subtitle={t('settings.workspaces.subtitle')}
      />

      {/* 列表工具栏：左边搜索（有工作区时才显示），右边新建 */}
      <div className={settingsToolbarClass}>
        {workspaces.length > 0 && (
          <>
            <SearchInput
              data-testid="workspaces-search"
              value={query}
              onChange={(e) => changeFilter(e.target.value)}
              placeholder={t('settings.workspaces.searchPlaceholder')}
              aria-label={t('settings.workspaces.searchPlaceholder')}
              className="w-full @[26rem]:w-80"
            />

            {query.trim().length > 0 && (
              <span className="tabular-nums text-12 text-[var(--text-muted)]">
                {t('settings.workspaces.filteredCount', {
                  shown: filtered.length,
                  total: workspaces.length,
                })}
              </span>
            )}
          </>
        )}
        <div className={settingsToolbarEndClass}>
          <Button
            variant="tinted"
            size="lg"
            data-testid="workspaces-new-button"
            onClick={() => setNewWorkspaceModalOpen(true)}
          >
            <Plus aria-hidden="true" />
            <span>{t('settings.workspaces.newButton')}</span>
          </Button>
        </div>
      </div>

      {/* Workspace Table / Empty States */}
      {workspaceListError && (
        <Notice
          tone="danger"
          title={t('workspaceLoad.title')}
          action={
            <>
              <Button size="sm" disabled={loadingWorkspaces} onClick={() => void fetchWorkspaces()}>
                {t('workspaceLoad.retry')}
              </Button>
              <Button size="sm" onClick={() => setSettingsTab('daemon')}>
                {t('workspaceLoad.settings')}
              </Button>
            </>
          }
        >
          <p className="mt-1">{t(workspaceListError)} {workspaces.length > 0 && t('settings.cachedList')}</p>
        </Notice>
      )}
      {loadingWorkspaces && (
        <div className="flex items-center gap-2 px-1 text-12 text-[var(--text-muted)]">
          <Spinner size={12} label={t('workspaceLoad.loading')} />
          <span aria-hidden="true">{t('workspaceLoad.loading')}</span>
        </div>
      )}
      {workspaces.length === 0 && (loadingWorkspaces || workspaceListError) ? null : workspaces.length === 0 ? (
        <EmptyState
          data-testid="workspaces-empty"
          icon={<FolderGit2 />}
          title={t('settings.workspaces.emptyTitle')}
          description={t('settings.workspaces.emptyDesc')}
          action={
            <Button onClick={() => setNewWorkspaceModalOpen(true)}>
              <Plus aria-hidden="true" />
              <span>{t('settings.workspaces.newButton')}</span>
            </Button>
          }
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          kind="no-results"
          data-testid="workspaces-no-matches"
          title={<span className="[overflow-wrap:anywhere]">{t('settings.workspaces.noMatchesTitle', { query: query.trim() })}</span>}
          action={<Button onClick={() => setQuery('')}>{t('settings.workspaces.noMatchesReset')}</Button>}
        />
      ) : (
        <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {/* Table header for the column layout */}
          <div className="hidden bg-[var(--bg-elevated)]/50 px-4 py-2 text-12 font-medium text-[var(--text-muted)] @[50rem]:grid @[50rem]:grid-cols-[minmax(0,2.5fr)_minmax(11.25rem,1.2fr)_minmax(11.25rem,1.25fr)_13.75rem] @[50rem]:gap-3">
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
                // 当前工作区用中性的卡内静态底标出，不用强调淡底（强调色只给强调操作）
                className={`grid grid-cols-1 gap-2.5 px-4 py-3 transition-colors duration-150 ease-[var(--ease)] @[50rem]:grid-cols-[minmax(0,2.5fr)_minmax(11.25rem,1.2fr)_minmax(11.25rem,1.25fr)_13.75rem] @[50rem]:items-center @[50rem]:gap-3 ${
                  isActive ? 'bg-[var(--bg-elevated)]' : 'hover:bg-[var(--bg-elevated)]/40'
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
                      <Input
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
                        aria-invalid={renameError ? true : undefined}
                        aria-describedby={renameError ? renameErrorId : undefined}
                        className="flex-1"
                      />
                      <Tooltip content={t('settings.workspaces.saveRename')}>
                        <Button
                          variant="tinted"
                          iconOnly
                          type="submit"
                          disabled={savingRename || !renameDraft.trim()}
                          aria-label={t('settings.workspaces.saveRename')}
                        >
                          <Check aria-hidden="true" />
                        </Button>
                      </Tooltip>
                      <Tooltip content={t('settings.workspaces.cancelRename')}>
                        <Button
                          iconOnly
                          disabled={savingRename}
                          onClick={cancelRename}
                          aria-label={t('settings.workspaces.cancelRename')}
                        >
                          <X aria-hidden="true" />
                        </Button>
                      </Tooltip>
                    </form>
                  ) : (
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-13 font-semibold text-[var(--text-primary)]">
                        {ws.name}
                      </span>
                      {isActive && (
                        <Badge data-testid={`workspace-active-badge-${ws.id}`}>
                          {t('settings.workspaces.activeBadge')}
                        </Badge>
                      )}
                    </div>
                  )}
                  {isRenaming && renameError && (
                    <p id={renameErrorId} role="alert" className="text-12 text-[var(--danger-fg)]">
                      {renameError}
                    </p>
                  )}

                  <div className="min-w-0">
                    <WorkspacePathCopyButton workspaceId={ws.id} repoPath={ws.repoPath} />
                  </div>
                </div>

                {/* Col 2: Branch & Policy */}
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span className="inline-flex min-w-0 max-w-full items-center gap-1 font-mono-code text-12 text-[var(--text-secondary)]">
                    <GitBranch
                      className="size-3 shrink-0 text-[var(--text-faint)]"
                      aria-hidden="true"
                    />
                    <span className="truncate">{ws.defaultBranch}</span>
                  </span>
                  {ws.worktreeEnabled && <Badge>{t('settings.workspaces.worktreePill')}</Badge>}
                  <Badge>{mergeLabel}</Badge>
                </div>

                {/* Col 3: Squad & Live Activity */}
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-1.5 text-12">
                    <StatusDot
                      tone={summary.runningPaneCount > 0 ? 'ok' : 'neutral'}
                      className={summary.runningPaneCount > 0 ? 'animate-pulse' : undefined}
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
                    <div className="tabular-nums truncate pl-3 text-12 text-[var(--text-muted)]">
                      {activityExtras.join(' · ')}
                    </div>
                  )}
                </div>

                {/* Col 4: Crisp Always-Visible Actions */}
                <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
                  {isActive ? (
                    <Button
                      data-testid={`workspace-open-${ws.id}`}
                      onClick={() => void openWorkspace(ws.id, 'panes')}
                      className="max-w-full"
                    >
                      <Terminal aria-hidden="true" />
                      <span>{t('settings.workspaces.openPanes')}</span>
                    </Button>
                  ) : (
                    <Button
                      data-testid={`workspace-switch-${ws.id}`}
                      disabled={isBusy}
                      onClick={() => void openWorkspace(ws.id, 'panes')}
                      className="max-w-full"
                    >
                      <span>{t('settings.workspaces.switch')}</span>
                      <ArrowRight aria-hidden="true" />
                    </Button>
                  )}

                  <Tooltip content={t('settings.workspaces.configureTitle')}>
                    <Button
                      iconOnly
                      data-testid={`workspace-config-${ws.id}`}
                      disabled={isBusy}
                      onClick={() => void openWorkspace(ws.id, 'squad')}
                      aria-label={t('settings.workspaces.configureAria', { name: ws.name })}
                    >
                      <SlidersHorizontal aria-hidden="true" />
                    </Button>
                  </Tooltip>

                  <Tooltip content={t('settings.workspaces.renameTitle')}>
                    <ToggleButton
                      iconOnly
                      pressed={isRenaming}
                      data-testid={`workspace-rename-${ws.id}`}
                      disabled={savingRename}
                      onClick={(e) => {
                        const opener = e.currentTarget;
                        requestSettingsNavigation(() => isRenaming ? cancelRename() : startRename(ws, opener));
                      }}
                      aria-label={t('settings.workspaces.renameAria', { name: ws.name })}
                    >
                      <Pencil aria-hidden="true" />
                    </ToggleButton>
                  </Tooltip>

                  <Tooltip content={t('settings.workspaces.removeTitle')}>
                    <Button
                      variant="danger"
                      iconOnly
                      data-testid={`workspace-delete-${ws.id}`}
                      disabled={savingRename}
                      onClick={() => { setDeleteError(null); setPendingDelete(ws); }}
                      aria-label={t('settings.workspaces.removeAria', { name: ws.name })}
                    >
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </Tooltip>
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
