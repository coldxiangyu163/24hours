import {
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { Archive, ArchiveRestore, CircleCheckBig, RotateCcw, X } from 'lucide-react';
import type { Task, TaskPriority, TaskSource, TaskStatus } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import type { BoardSourceFilter } from '../../store/appStore';
import { formatRelativeTime, getTaskStatusLabel, shortSha } from '../../utils/format';
import { Button } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { SearchInput } from '../ui/input';
import { ListRow } from '../ui/list-row';
import { Select, type SelectOption } from '../ui/listbox';
import { SectionLabel } from '../ui/page-header';
import { SegmentedControl, type SegmentedOption } from '../ui/segmented-control';
import { Tooltip } from '../ui/tooltip';
import { TaskPrBadge } from './TaskPrBadge';

export type ArchiveStatusFilter = 'all' | 'done' | 'archived';
export type ArchiveTimeGroupId = 'today' | 'yesterday' | 'thisWeek' | 'earlier';

export const ARCHIVE_PAGE_SIZE = 50;

export const BOARD_SOURCE_OPTIONS: ReadonlyArray<{
  id: BoardSourceFilter;
  labelKey: TranslationKey;
}> = [
  { id: 'all', labelKey: 'board.source.all' },
  { id: 'manual', labelKey: 'board.source.manual' },
  { id: 'patrol', labelKey: 'board.source.patrol' },
  { id: 'cli', labelKey: 'board.source.cli' },
  { id: 'agent', labelKey: 'board.source.agent' },
];

const ARCHIVE_GROUP_ORDER: readonly ArchiveTimeGroupId[] = [
  'today',
  'yesterday',
  'thisWeek',
  'earlier',
];

const ARCHIVE_GROUP_LABEL_KEYS: Record<ArchiveTimeGroupId, TranslationKey> = {
  today: 'board.archive.group.today',
  yesterday: 'board.archive.group.yesterday',
  thisWeek: 'board.archive.group.thisWeek',
  earlier: 'board.archive.group.earlier',
};

export function matchesBoardSourceFilter(
  source: TaskSource,
  filter: BoardSourceFilter,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'agent') return source === 'agent' || source === 'webhook';
  return source === filter;
}

export function getTaskArchiveTimestampMs(
  task: Pick<Task, 'updatedAt' | 'createdAt'>,
): number {
  const updated = Date.parse(task.updatedAt);
  if (Number.isFinite(updated)) return updated;
  const created = Date.parse(task.createdAt);
  return Number.isFinite(created) ? created : 0;
}

/**
 * Classifies a timestamp into local calendar day / week buckets (`today`, `yesterday`,
 * `thisWeek`, `earlier`) using local midnight boundaries so crossing midnight or DST
 * transitions never skews grouping.
 */
interface ArchiveTimeBoundaries {
  todayStart: number;
  yesterdayStart: number;
  thisWeekStart: number;
}

function computeArchiveTimeBoundaries(nowMs: number): ArchiveTimeBoundaries {
  const now = new Date(nowMs);
  const year = now.getFullYear();
  const month = now.getMonth();
  const date = now.getDate();
  const daysSinceMonday = (now.getDay() + 6) % 7;
  return {
    todayStart: new Date(year, month, date).getTime(),
    yesterdayStart: new Date(year, month, date - 1).getTime(),
    thisWeekStart: new Date(year, month, date - daysSinceMonday).getTime(),
  };
}

function classifyWithBoundaries(
  timestampMs: number,
  bounds: ArchiveTimeBoundaries,
): ArchiveTimeGroupId {
  if (timestampMs >= bounds.todayStart) return 'today';
  if (timestampMs >= bounds.yesterdayStart) return 'yesterday';
  if (timestampMs >= bounds.thisWeekStart) return 'thisWeek';
  return 'earlier';
}

export function classifyArchiveTimeGroup(
  timestampMs: number,
  nowMs: number,
): ArchiveTimeGroupId {
  return classifyWithBoundaries(timestampMs, computeArchiveTimeBoundaries(nowMs));
}

export interface ArchiveTimeGroup {
  id: ArchiveTimeGroupId;
  tasks: Task[];
}

export function groupArchiveTasksByTime(
  tasks: readonly Task[],
  nowMs: number,
): ArchiveTimeGroup[] {
  const bounds = computeArchiveTimeBoundaries(nowMs);
  const buckets: Record<ArchiveTimeGroupId, Task[]> = {
    today: [],
    yesterday: [],
    thisWeek: [],
    earlier: [],
  };

  for (const task of tasks) {
    const groupId = classifyWithBoundaries(getTaskArchiveTimestampMs(task), bounds);
    buckets[groupId].push(task);
  }

  return ARCHIVE_GROUP_ORDER
    .filter((id) => buckets[id].length > 0)
    .map((id) => ({ id, tasks: buckets[id] }));
}

function buildArchiveSearchHaystack(task: Task): string {
  const seqToken = typeof task.seq === 'number' ? `#${task.seq} ${task.seq}` : '';
  return `${task.id} ${seqToken} ${task.title} ${task.conclusion ?? ''} ${task.mergedSha ?? ''} ${task.reviewedSha ?? ''} ${task.branchName ?? ''} ${task.prNumber ? `pr#${task.prNumber} #${task.prNumber}` : ''} ${task.description} ${task.labels.join(' ')}`.toLowerCase();
}

export function matchesArchiveSearch(task: Task, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  return buildArchiveSearchHaystack(task).includes(query);
}

function collapseSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

const PRIORITY_LABEL_KEYS: Record<TaskPriority, TranslationKey> = {
  urgent: 'board.filter.urgent',
  high: 'board.filter.high',
  medium: 'board.filter.medium',
  low: 'board.filter.low',
};

export interface BoardArchiveViewProps {
  workspaceId: string;
  tasks: readonly Task[];
  nowMs: number;
  selectedTaskId: string | null;
  search: string;
  onSearchChange: (value: string) => void;
  statusFilter: ArchiveStatusFilter;
  onStatusFilterChange: (value: ArchiveStatusFilter) => void;
  sourceFilter: BoardSourceFilter;
  onSourceFilterChange: (value: BoardSourceFilter) => void;
  priorityFilter?: 'all' | TaskPriority;
  onClearPriorityFilter?: () => void;
  assigneeFilter?: 'all' | 'unassigned' | string;
  assigneeLabel?: string;
  onClearAssigneeFilter?: () => void;
  taskStatusFilter?: 'all' | Exclude<TaskStatus, 'done'>;
  onClearTaskStatusFilter?: () => void;
  onClearFilters: () => void;
  onSelectTask: (task: Task) => void;
  onRestoreTask: (task: Task) => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  /** 看板 / 归档切换里归档页签的 id 与本面板的 id，面板据此输出 role="tabpanel"。 */
  tabId?: string;
  tabPanelId?: string;
}

export function BoardArchiveView({
  workspaceId,
  tasks,
  nowMs,
  selectedTaskId,
  search,
  onSearchChange,
  statusFilter,
  onStatusFilterChange,
  sourceFilter,
  onSourceFilterChange,
  priorityFilter = 'all',
  onClearPriorityFilter,
  assigneeFilter = 'all',
  assigneeLabel,
  onClearAssigneeFilter,
  taskStatusFilter = 'all',
  onClearTaskStatusFilter,
  onClearFilters,
  onSelectTask,
  onRestoreTask,
  searchInputRef,
  tabId,
  tabPanelId,
}: BoardArchiveViewProps) {
  const { locale, t } = useI18n();
  const [visibleLimit, setVisibleLimit] = useState(ARCHIVE_PAGE_SIZE);
  const internalSearchRef = useRef<HTMLInputElement>(null);
  const effectiveSearchRef = searchInputRef ?? internalSearchRef;
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pendingLoadMoreFocusIdRef = useRef<string | null>(null);
  const pendingRestoreFocusRef = useRef<{
    removedId: string;
    nextId: string | null;
    prevArchived: boolean;
    prevStatus: TaskStatus;
    prevGroupId: ArchiveTimeGroupId;
  } | null>(null);

  // Reset batch window and scroll position whenever workspace or any archive filter changes
  // (using state instead of mutating a ref during render to stay StrictMode-safe).
  const filterResetKey = `${workspaceId}\0${search}\0${statusFilter}\0${sourceFilter}\0${priorityFilter}\0${assigneeFilter}\0${taskStatusFilter}`;
  const [prevResetKey, setPrevResetKey] = useState(filterResetKey);
  if (prevResetKey !== filterResetKey) {
    setPrevResetKey(filterResetKey);
    if (visibleLimit !== ARCHIVE_PAGE_SIZE) {
      setVisibleLimit(ARCHIVE_PAGE_SIZE);
    }
  }

  useEffect(() => {
    pendingLoadMoreFocusIdRef.current = null;
    pendingRestoreFocusRef.current = null;
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [filterResetKey]);

  const deferredSearch = useDeferredValue(search);
  const indexedHistoryTasks = useMemo(
    () =>
      tasks
        .filter((item) => item.status === 'done' || item.archived)
        .map((task) => ({
          task,
          tsMs: getTaskArchiveTimestampMs(task),
          haystack: buildArchiveSearchHaystack(task),
        }))
        .sort((a, b) => {
          const delta = b.tsMs - a.tsMs;
          if (delta !== 0) return delta;
          return (b.task.seq ?? 0) - (a.task.seq ?? 0);
        }),
    [tasks],
  );

  const statusCounts = useMemo(() => {
    let done = 0;
    let archived = 0;
    for (const entry of indexedHistoryTasks) {
      if (entry.task.archived) archived += 1;
      else done += 1;
    }
    return { all: indexedHistoryTasks.length, done, archived };
  }, [indexedHistoryTasks]);

  const timeBounds = useMemo(() => computeArchiveTimeBoundaries(nowMs), [nowMs]);

  const { filteredTasks, totalCountsByGroup } = useMemo(() => {
    const normalizedQuery = deferredSearch.trim().toLowerCase();
    const matched: Task[] = [];
    const counts: Record<ArchiveTimeGroupId, number> = {
      today: 0,
      yesterday: 0,
      thisWeek: 0,
      earlier: 0,
    };
    for (const entry of indexedHistoryTasks) {
      const item = entry.task;
      if (statusFilter === 'done' && (item.archived || item.status !== 'done')) continue;
      if (statusFilter === 'archived' && !item.archived) continue;
      if (taskStatusFilter !== 'all' && item.status !== taskStatusFilter) continue;
      if (priorityFilter !== 'all' && item.priority !== priorityFilter) continue;
      if (assigneeFilter === 'unassigned' && Boolean(item.assignedPaneId)) continue;
      if (
        assigneeFilter !== 'all' &&
        assigneeFilter !== 'unassigned' &&
        item.assignedPaneId !== assigneeFilter
      ) {
        continue;
      }
      if (!matchesBoardSourceFilter(item.source, sourceFilter)) continue;
      if (normalizedQuery && !entry.haystack.includes(normalizedQuery)) continue;
      matched.push(item);
      counts[classifyWithBoundaries(entry.tsMs, timeBounds)] += 1;
    }
    return { filteredTasks: matched, totalCountsByGroup: counts };
  }, [
    indexedHistoryTasks,
    statusFilter,
    taskStatusFilter,
    priorityFilter,
    assigneeFilter,
    sourceFilter,
    deferredSearch,
    timeBounds,
  ]);

  const visibleTasks = useMemo(
    () => filteredTasks.slice(0, visibleLimit),
    [filteredTasks, visibleLimit],
  );
  const remainingCount = Math.max(0, filteredTasks.length - visibleTasks.length);

  // Move focus cleanly to newly revealed first row after Load More (especially when Load More unmounts)
  // or to the adjacent row / archive search input when a restored/unarchived row disappears.
  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    const findRowOpenButton = (taskId: string): HTMLButtonElement | null => {
      if (!container) return null;
      const expected = `archive-row-open-${taskId}`;
      for (const el of container.querySelectorAll<HTMLButtonElement>('[data-testid^="archive-row-open-"]')) {
        if (el.dataset.testid === expected) return el;
      }
      return null;
    };

    const loadMoreTargetId = pendingLoadMoreFocusIdRef.current;
    if (loadMoreTargetId && container) {
      pendingLoadMoreFocusIdRef.current = null;
      const targetBtn = findRowOpenButton(loadMoreTargetId);
      if (targetBtn) {
        targetBtn.focus();
        return;
      }
      const active = document.activeElement;
      if (!active || active === document.body) {
        effectiveSearchRef.current?.focus({ preventScroll: true });
      }
      return;
    }

    const restorePending = pendingRestoreFocusRef.current;
    if (restorePending) {
      const currentTask = visibleTasks.find((t) => t.id === restorePending.removedId);
      if (!currentTask) {
        pendingRestoreFocusRef.current = null;
        const active = document.activeElement;
        if (!active || active === document.body) {
          const adjacentBtn = restorePending.nextId ? findRowOpenButton(restorePending.nextId) : null;
          const fallbackBtn =
            adjacentBtn ??
            container?.querySelector<HTMLButtonElement>('[data-testid^="archive-row-open-"]') ??
            effectiveSearchRef.current;
          fallbackBtn?.focus({ preventScroll: true });
        }
      } else {
        const currentGroupId = classifyArchiveTimeGroup(getTaskArchiveTimestampMs(currentTask), nowMs);
        const migrated =
          Boolean(currentTask.archived) !== restorePending.prevArchived ||
          currentTask.status !== restorePending.prevStatus ||
          currentGroupId !== restorePending.prevGroupId;
        if (migrated) {
          pendingRestoreFocusRef.current = null;
          const active = document.activeElement;
          if (!active || active === document.body) {
            const targetBtn =
              findRowOpenButton(currentTask.id) ??
              (restorePending.nextId ? findRowOpenButton(restorePending.nextId) : null) ??
              container?.querySelector<HTMLButtonElement>('[data-testid^="archive-row-open-"]') ??
              effectiveSearchRef.current;
            targetBtn?.focus();
          }
        }
      }
    }
  }, [visibleTasks, effectiveSearchRef, nowMs]);

  const visibleGroups = useMemo(
    () => groupArchiveTasksByTime(visibleTasks, nowMs),
    [visibleTasks, nowMs],
  );

  const hasActiveArchiveFilter =
    Boolean(search.trim()) ||
    statusFilter !== 'all' ||
    sourceFilter !== 'all' ||
    priorityFilter !== 'all' ||
    assigneeFilter !== 'all' ||
    taskStatusFilter !== 'all';

  const taskStatusChipText =
    taskStatusFilter !== 'all'
      ? t('board.filter.activeStatusChip', { value: getTaskStatusLabel(taskStatusFilter, locale) })
      : null;
  const priorityChipText =
    priorityFilter !== 'all'
      ? t('board.filter.activePriorityChip', { value: t(PRIORITY_LABEL_KEYS[priorityFilter]) })
      : null;
  const assigneeChipText =
    assigneeFilter !== 'all'
      ? t('board.filter.activeAssigneeChip', {
          value:
            assigneeLabel ??
            (assigneeFilter === 'unassigned' ? t('board.filter.unassigned') : assigneeFilter),
        })
      : null;

  const statusSegments: SegmentedOption<ArchiveStatusFilter>[] = [
    { value: 'all', label: t('board.archive.status.all'), count: statusCounts.all },
    { value: 'done', label: t('board.archive.status.done'), count: statusCounts.done },
    { value: 'archived', label: t('board.archive.status.archived'), count: statusCounts.archived },
  ];
  const sourceOptions: SelectOption<BoardSourceFilter>[] = BOARD_SOURCE_OPTIONS.map((opt) => ({
    value: opt.id,
    label: opt.id === 'all' ? t('board.archive.sourceOptionAll') : t(opt.labelKey),
  }));
  const filterChips: ReadonlyArray<{ id: string; text: string | null; onClear?: () => void }> = [
    { id: 'status', text: taskStatusChipText, onClear: onClearTaskStatusFilter },
    { id: 'priority', text: priorityChipText, onClear: onClearPriorityFilter },
    { id: 'assignee', text: assigneeChipText, onClear: onClearAssigneeFilter },
  ];

  return (
    <div
      id={tabPanelId}
      role={tabPanelId ? 'tabpanel' : undefined}
      aria-labelledby={tabId}
      data-testid="board-archive-view"
      className="flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-app)]"
    >
      {/* Inline Archive Toolbar: Search + Status Segmented Control + Compact Source Select */}
      <div
        data-testid="board-archive-toolbar"
        className="flex w-full min-w-0 shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-app)] px-3 py-2 sm:px-4"
      >
        <SearchInput
          ref={effectiveSearchRef}
          data-testid="archive-search"
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={t('board.archive.searchPlaceholder')}
          aria-label={t('board.archive.searchAria')}
          className="min-w-0 flex-[1_1_12rem] sm:max-w-sm"
        />

        <SegmentedControl
          data-testid="archive-status-filter"
          aria-label={t('board.archive.statusFilterAria')}
          value={statusFilter}
          onChange={onStatusFilterChange}
          options={statusSegments}
        />

        <Select
          data-testid="archive-source-select"
          aria-label={t('board.filter.sourceAria')}
          value={sourceFilter}
          onChange={onSourceFilterChange}
          options={sourceOptions}
        />

        {/* Carried-over Board Status / Priority / Assignee chips (shown only when active) */}
        {filterChips.map((chip) =>
          chip.text ? (
            <button
              key={chip.id}
              type="button"
              data-testid={`archive-filter-chip-${chip.id}`}
              title={chip.text}
              aria-label={t('board.archive.clearFilterChipAria', { label: chip.text })}
              onClick={() => {
                chip.onClear?.();
                effectiveSearchRef.current?.focus();
              }}
              className="focus-ring inline-flex h-7 max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md bg-[var(--bg-surface)] px-2 text-12 font-medium text-[var(--text-secondary)] ring-1 ring-inset ring-[var(--border-default)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] forced-colors:border forced-colors:border-[ButtonText]"
            >
              <span className="min-w-0 truncate">{chip.text}</span>
              <X className="size-3 shrink-0" aria-hidden="true" />
            </button>
          ) : null,
        )}

        {hasActiveArchiveFilter && (
          <Button
            variant="secondary"
            size="md"
            data-testid="archive-filter-clear"
            onClick={() => {
              onClearFilters();
              effectiveSearchRef.current?.focus();
            }}
          >
            <X aria-hidden="true" />
            <span>{t('board.toolbar.clearFilters')}</span>
          </Button>
        )}
      </div>

      {/* Timeline List Body */}
      <div
        ref={scrollContainerRef}
        data-testid="board-archive-scroll"
        className="min-h-0 w-full min-w-0 flex-1 overflow-y-auto overflow-x-hidden"
      >
        {filteredTasks.length === 0 ? (
          <EmptyState
            data-testid="archive-empty-state"
            kind={hasActiveArchiveFilter ? 'no-results' : 'empty'}
            icon={hasActiveArchiveFilter ? undefined : <Archive />}
            title={t(hasActiveArchiveFilter ? 'board.archive.emptyFiltered' : 'board.archive.empty')}
            action={
              hasActiveArchiveFilter && (
                <Button
                  variant="secondary"
                  size="md"
                  data-testid="archive-empty-clear"
                  onClick={() => {
                    onClearFilters();
                    effectiveSearchRef.current?.focus();
                  }}
                >
                  {t('board.toolbar.clearFilters')}
                </Button>
              )
            }
            className="mx-4 mt-8"
          />
        ) : (
          <div className="pb-6">
            {visibleGroups.map((group) => {
              const totalInGroup = totalCountsByGroup[group.id];
              const groupCountLabel =
                totalInGroup > group.tasks.length
                  ? `${group.tasks.length}/${totalInGroup}`
                  : String(group.tasks.length);
              return (
                <section
                  key={group.id}
                  data-testid={`archive-group-${group.id}`}
                  aria-label={t(ARCHIVE_GROUP_LABEL_KEYS[group.id])}
                  className="w-full min-w-0"
                >
                  <header className="sticky top-0 z-10 flex h-7 w-full min-w-0 items-center gap-2 border-b border-[var(--border-subtle)]/65 bg-[var(--bg-app)] px-3 sm:px-4">
                    <SectionLabel as="h3">{t(ARCHIVE_GROUP_LABEL_KEYS[group.id])}</SectionLabel>
                    <span
                      data-testid={`archive-group-count-${group.id}`}
                      className="tabular-nums text-11 text-[var(--text-muted)]"
                    >
                      {groupCountLabel}
                    </span>
                  </header>

                  <div className="border-b border-[var(--border-subtle)]/50 px-1 py-1 sm:px-2">
                    {group.tasks.map((task) => {
                      const isSelected = selectedTaskId === task.id;
                      const isManualArchived = Boolean(task.archived);
                      const conclusionText = task.conclusion
                        ? collapseSingleLine(task.conclusion)
                        : '';
                      const displaySha = task.mergedSha ?? task.reviewedSha;
                      const displayTimestamp = task.updatedAt || task.createdAt;
                      const restoreLabel = isManualArchived
                        ? t('board.archive.action.unarchive')
                        : t('board.archive.action.reopen');
                      const restoreAria = isManualArchived
                        ? t('board.archive.action.unarchiveAria', { title: task.title })
                        : t('board.archive.action.reopenAria', { title: task.title });

                      return (
                        <ListRow
                          as="div"
                          key={task.id}
                          selected={isSelected}
                          data-testid={`archive-row-${task.id}`}
                          data-archived={isManualArchived ? 'true' : 'false'}
                          data-selected={isSelected ? 'true' : 'false'}
                          className="archive-row group"
                        >
                          <button
                            type="button"
                            data-testid={`archive-row-open-${task.id}`}
                            onClick={() => onSelectTask(task)}
                            className="focus-ring-inset flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm py-0.5 text-left"
                          >
                            {isManualArchived ? (
                              <Archive
                                data-testid={`archive-row-icon-archived-${task.id}`}
                                aria-label={t('board.archived')}
                                className="size-3.5 shrink-0 text-[var(--text-muted)]"
                              />
                            ) : (
                              <CircleCheckBig
                                data-testid={`archive-row-icon-done-${task.id}`}
                                aria-label={t('board.archive.status.done')}
                                className="size-3.5 shrink-0 text-[var(--ok-fg)]"
                              />
                            )}

                            {typeof task.seq === 'number' && (
                              <span
                                data-testid={`archive-row-seq-${task.id}`}
                                className="font-mono-code tabular-nums w-9 shrink-0 text-11 text-[var(--text-muted)]"
                              >
                                #{task.seq}
                              </span>
                            )}

                            <span
                              data-testid={`archive-row-title-${task.id}`}
                              title={task.title}
                              className={`min-w-0 truncate text-13 font-medium text-[var(--text-primary)] ${
                                conclusionText
                                  ? 'flex-1 @[48rem]:flex-none @[48rem]:max-w-[52%]'
                                  : 'flex-1'
                              }`}
                            >
                              {task.title}
                            </span>

                            {conclusionText && (
                              <span
                                data-testid={`archive-row-conclusion-${task.id}`}
                                title={conclusionText}
                                className="hidden min-w-0 flex-1 truncate text-12 font-normal text-[var(--text-muted)] @[48rem]:inline"
                              >
                                {conclusionText}
                              </span>
                            )}

                            <span className="ml-auto flex shrink-0 items-center gap-2.5 pl-1">
                              {displaySha && (
                                <span
                                  data-testid={`archive-row-sha-${task.id}`}
                                  title={displaySha}
                                  className="font-mono-code tabular-nums hidden w-[3.5rem] shrink-0 text-right text-11 text-[var(--text-faint)] @[24rem]:inline"
                                >
                                  {shortSha(displaySha)}
                                </span>
                              )}
                              <span
                                data-testid={`archive-row-time-${task.id}`}
                                title={displayTimestamp}
                                className="tabular-nums min-w-[3rem] shrink-0 text-right text-12 font-normal text-[var(--text-muted)]"
                              >
                                {formatRelativeTime(displayTimestamp, locale)}
                              </span>
                            </span>
                          </button>

                          <TaskPrBadge task={task} testId={`archive-row-pr-${task.id}`} compact />

                          {/* Fixed-slot lightweight restore/unarchive control: zero layout shift, hover/focus on desktop & always visible on touch */}
                          <Tooltip content={restoreLabel}>
                            <Button
                              variant="secondary"
                              size="sm"
                              data-testid={`archive-row-restore-${task.id}`}
                              aria-label={restoreAria}
                              onClick={() => {
                                const currentIndex = visibleTasks.findIndex((item) => item.id === task.id);
                                const nextCandidate =
                                  (currentIndex >= 0 ? visibleTasks[currentIndex + 1]?.id : undefined) ??
                                  (currentIndex > 0 ? visibleTasks[currentIndex - 1]?.id : undefined) ??
                                  null;
                                pendingRestoreFocusRef.current = {
                                  removedId: task.id,
                                  nextId: nextCandidate,
                                  prevArchived: isManualArchived,
                                  prevStatus: task.status,
                                  prevGroupId: group.id,
                                };
                                onRestoreTask(task);
                              }}
                              className="archive-row-restore transition-[opacity,background-color,color] @[36rem]:min-w-[6.25rem]"
                            >
                              {isManualArchived ? (
                                <ArchiveRestore aria-hidden="true" />
                              ) : (
                                <RotateCcw aria-hidden="true" />
                              )}
                              <span className="hidden @[36rem]:inline">{restoreLabel}</span>
                            </Button>
                          </Tooltip>
                        </ListRow>
                      );
                    })}
                  </div>
                </section>
              );
            })}

            {remainingCount > 0 && (
              <div className="flex justify-center px-3 pt-4 sm:px-4">
                <Button
                  variant="secondary"
                  size="lg"
                  data-testid="archive-load-more"
                  onClick={() => {
                    pendingLoadMoreFocusIdRef.current = filteredTasks[visibleTasks.length]?.id ?? null;
                    setVisibleLimit((limit) => limit + ARCHIVE_PAGE_SIZE);
                  }}
                >
                  {t('board.archive.loadMore', { remaining: remainingCount })}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
