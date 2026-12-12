import {
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  CircleCheckBig,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import type { Task, TaskPriority, TaskSource, TaskStatus } from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import type { BoardSourceFilter } from '../../store/appStore';
import { formatRelativeTime, getTaskStatusLabel, shortSha } from '../../utils/format';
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
  unloaded?: readonly { archived: boolean }[];
  onWindowChange?: (limit: number) => void;
  loading?: boolean;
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
}

export function BoardArchiveView({
  workspaceId,
  tasks,
  unloaded,
  onWindowChange,
  loading,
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
    for (const entry of unloaded ?? []) if (!entry.archived) done += 1;
    let archived = 0;
    if (unloaded) archived = unloaded.length - done;
    for (const entry of indexedHistoryTasks) {
      if (entry.task.archived) archived += 1;
      else done += 1;
    }
    return { all: done + archived, done, archived };
  }, [indexedHistoryTasks, unloaded]);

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
  const remainingCount = Math.max(0, filteredTasks.length + (unloaded?.length ?? 0) - visibleTasks.length);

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

  const statusSegments: ReadonlyArray<{
    id: ArchiveStatusFilter;
    labelKey: TranslationKey;
    count: number;
  }> = [
    { id: 'all', labelKey: 'board.archive.status.all', count: statusCounts.all },
    { id: 'done', labelKey: 'board.archive.status.done', count: statusCounts.done },
    { id: 'archived', labelKey: 'board.archive.status.archived', count: statusCounts.archived },
  ];

  return (
    <div
      data-testid="board-archive-view"
      className="flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-app)]"
    >
      {/* Inline Archive Toolbar: Search + Status Segmented Control + Compact Source Select */}
      <div
        data-testid="board-archive-toolbar"
        className="flex w-full min-w-0 shrink-0 flex-wrap items-center gap-2 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-app)] px-3 py-2 sm:px-4"
      >
        {/* Instant Search */}
        <div className="relative flex min-w-0 flex-[1_1_12rem] items-center sm:max-w-sm">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]"
          />
          <input
            ref={effectiveSearchRef}
            type="text"
            data-testid="archive-search"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={t('board.archive.searchPlaceholder')}
            aria-label={t('board.archive.searchAria')}
            className="focus-ring h-7 w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-fg)]"
          />
          {search ? (
            <button
              type="button"
              data-testid="archive-search-clear"
              onClick={() => {
                onSearchChange('');
                effectiveSearchRef.current?.focus();
              }}
              aria-label={t('board.search.clearAria')}
              className="focus-ring absolute right-1.5 inline-flex h-4.5 w-4.5 cursor-pointer items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          ) : (
            <kbd
              aria-hidden="true"
              className="font-mono-code pointer-events-none absolute right-2 hidden rounded border border-[var(--border-subtle)]/80 bg-[var(--bg-app)]/80 px-1 text-[0.59375rem] leading-tight text-[var(--text-faint)] @[34rem]:inline"
            >
              /
            </kbd>
          )}
        </div>

        {/* Status Segmented Control: All | Done | Archived */}
        <div
          role="group"
          data-testid="archive-status-filter"
          aria-label={t('board.archive.statusFilterAria')}
          className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 p-0.5"
        >
          {statusSegments.map((seg) => {
            const active = statusFilter === seg.id;
            return (
              <button
                key={seg.id}
                type="button"
                data-testid={`archive-status-${seg.id}`}
                aria-pressed={active}
                onClick={() => onStatusFilterChange(seg.id)}
                className={`focus-ring inline-flex h-6 cursor-pointer items-center gap-1 whitespace-nowrap rounded-sm border px-2 text-[0.6875rem] font-medium transition ${
                  active
                    ? 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs dark:border-[var(--border-default)] dark:bg-[var(--bg-elevated)] forced-colors:border-[Highlight]'
                    : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <span>{t(seg.labelKey)}</span>
                <span
                  className={`font-mono-code tabular-nums text-[0.65625rem] font-normal ${
                    active ? 'text-[var(--text-secondary)]' : 'text-[var(--text-faint)]'
                  }`}
                >
                  {seg.count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Compact Secondary Source Dropdown */}
        <div className="relative inline-flex shrink-0 items-center">
          <select
            data-testid="archive-source-select"
            aria-label={t('board.filter.sourceAria')}
            value={sourceFilter}
            onChange={(e) => onSourceFilterChange(e.target.value as BoardSourceFilter)}
            className="focus-ring h-7 cursor-pointer appearance-none rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] pl-2.5 pr-6 text-[0.71875rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:text-[var(--text-primary)]"
          >
            {BOARD_SOURCE_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.id === 'all' ? t('board.archive.sourceOptionAll') : t(opt.labelKey)}
              </option>
            ))}
          </select>
          <ChevronDown
            aria-hidden="true"
            className="pointer-events-none absolute right-1.5 h-3 w-3 text-[var(--text-muted)]"
          />
        </div>

        {/* Carried-over Board Status / Priority / Assignee chips (shown only when active) */}
        {taskStatusChipText && (
          <button
            type="button"
            data-testid="archive-filter-chip-status"
            title={taskStatusChipText}
            aria-label={t('board.archive.clearFilterChipAria', { label: taskStatusChipText })}
            onClick={() => {
              onClearTaskStatusFilter?.();
              effectiveSearchRef.current?.focus();
            }}
            className="focus-ring inline-flex h-7 max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 text-[0.6875rem] font-medium text-[var(--accent-fg)] transition hover:bg-[var(--accent-soft)]/80"
          >
            <span className="min-w-0 truncate">{taskStatusChipText}</span>
            <X className="h-3 w-3 shrink-0" aria-hidden="true" />
          </button>
        )}

        {priorityChipText && (
          <button
            type="button"
            data-testid="archive-filter-chip-priority"
            title={priorityChipText}
            aria-label={t('board.archive.clearFilterChipAria', { label: priorityChipText })}
            onClick={() => {
              onClearPriorityFilter?.();
              effectiveSearchRef.current?.focus();
            }}
            className="focus-ring inline-flex h-7 max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 text-[0.6875rem] font-medium text-[var(--accent-fg)] transition hover:bg-[var(--accent-soft)]/80"
          >
            <span className="min-w-0 truncate">{priorityChipText}</span>
            <X className="h-3 w-3 shrink-0" aria-hidden="true" />
          </button>
        )}

        {assigneeChipText && (
          <button
            type="button"
            data-testid="archive-filter-chip-assignee"
            title={assigneeChipText}
            aria-label={t('board.archive.clearFilterChipAria', { label: assigneeChipText })}
            onClick={() => {
              onClearAssigneeFilter?.();
              effectiveSearchRef.current?.focus();
            }}
            className="focus-ring inline-flex h-7 max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 text-[0.6875rem] font-medium text-[var(--accent-fg)] transition hover:bg-[var(--accent-soft)]/80"
          >
            <span className="min-w-0 truncate">{assigneeChipText}</span>
            <X className="h-3 w-3 shrink-0" aria-hidden="true" />
          </button>
        )}

        {hasActiveArchiveFilter && (
          <button
            type="button"
            data-testid="archive-filter-clear"
            onClick={() => {
              onClearFilters();
              effectiveSearchRef.current?.focus();
            }}
            className="focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t('board.toolbar.clearFilters')}</span>
          </button>
        )}
      </div>

      {/* Timeline List Body */}
      <div
        ref={scrollContainerRef}
        data-testid="board-archive-scroll"
        className="min-h-0 w-full min-w-0 flex-1 overflow-y-auto overflow-x-hidden"
      >
        {loading && <p role="status" className="p-3 text-center text-sm">{t('common.loading')}</p>}
        {filteredTasks.length === 0 ? loading ? null : (
          <div
            data-testid="archive-empty-state"
            className="flex flex-col items-center justify-center gap-2 px-4 py-16 text-center"
          >
            <Archive
              aria-hidden="true"
              strokeWidth={1.5}
              className="h-6 w-6 text-[var(--text-faint)]"
            />
            <p className="text-xs text-[var(--text-muted)]">
              {t(hasActiveArchiveFilter ? 'board.archive.emptyFiltered' : 'board.archive.empty')}
            </p>
            {hasActiveArchiveFilter && (
              <button
                type="button"
                data-testid="archive-empty-clear"
                onClick={() => {
                  onClearFilters();
                  effectiveSearchRef.current?.focus();
                }}
                className="focus-ring mt-1 inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[0.71875rem] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
              >
                {t('board.toolbar.clearFilters')}
              </button>
            )}
          </div>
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
                    <h3 className="text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                      {t(ARCHIVE_GROUP_LABEL_KEYS[group.id])}
                    </h3>
                    <span
                      data-testid={`archive-group-count-${group.id}`}
                      className="font-mono-code tabular-nums text-[0.65625rem] text-[var(--text-muted)]"
                    >
                      {groupCountLabel}
                    </span>
                  </header>

                  <div className="divide-y divide-[var(--border-subtle)]/45 border-b border-[var(--border-subtle)]/50">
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
                        <div
                          key={task.id}
                          data-testid={`archive-row-${task.id}`}
                          data-archived={isManualArchived ? 'true' : 'false'}
                          data-selected={isSelected ? 'true' : 'false'}
                          className={`archive-row group flex min-h-[38px] w-full min-w-0 items-center gap-2 px-3 py-1 transition-colors sm:px-4 ${
                            isSelected
                              ? 'bg-[var(--accent-soft)]/55'
                              : 'hover:bg-[var(--bg-surface)]/80'
                          }`}
                        >
                          <button
                            type="button"
                            data-testid={`archive-row-open-${task.id}`}
                            onClick={() => onSelectTask(task)}
                            className="focus-ring-inset flex min-h-[28px] min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm py-0.5 text-left"
                          >
                            {isManualArchived ? (
                              <Archive
                                data-testid={`archive-row-icon-archived-${task.id}`}
                                aria-label={t('board.archived')}
                                strokeWidth={1.75}
                                className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                              />
                            ) : (
                              <CircleCheckBig
                                data-testid={`archive-row-icon-done-${task.id}`}
                                aria-label={t('board.archive.status.done')}
                                strokeWidth={1.75}
                                className="h-3.5 w-3.5 shrink-0 text-emerald-600/85 dark:text-emerald-400/85"
                              />
                            )}

                            {typeof task.seq === 'number' && (
                              <span
                                data-testid={`archive-row-seq-${task.id}`}
                                className="font-mono-code tabular-nums w-9 shrink-0 text-[0.71875rem] text-[var(--text-muted)]"
                              >
                                #{task.seq}
                              </span>
                            )}

                            <span
                              data-testid={`archive-row-title-${task.id}`}
                              title={task.title}
                              className={`min-w-0 truncate text-[0.8125rem] font-medium leading-snug text-[var(--text-primary)] ${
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
                                className="hidden min-w-0 flex-1 truncate text-[0.75rem] font-normal text-[var(--text-muted)] @[48rem]:inline"
                              >
                                {conclusionText}
                              </span>
                            )}

                            <span className="ml-auto flex shrink-0 items-center gap-2.5 pl-1">
                              {displaySha && (
                                <span
                                  data-testid={`archive-row-sha-${task.id}`}
                                  title={displaySha}
                                  className="font-mono-code tabular-nums hidden w-[3.5rem] shrink-0 text-right text-[0.6875rem] text-[var(--text-faint)] @[24rem]:inline"
                                >
                                  {shortSha(displaySha)}
                                </span>
                              )}
                              <span
                                data-testid={`archive-row-time-${task.id}`}
                                title={displayTimestamp}
                                className="tabular-nums min-w-[3rem] shrink-0 text-right text-[0.6875rem] text-[var(--text-muted)]"
                              >
                                {formatRelativeTime(displayTimestamp, locale)}
                              </span>
                            </span>
                          </button>

                          <TaskPrBadge task={task} testId={`archive-row-pr-${task.id}`} compact />

                          {/* Fixed-slot lightweight restore/unarchive control: zero layout shift, hover/focus on desktop & always visible on touch */}
                          <button
                            type="button"
                            data-testid={`archive-row-restore-${task.id}`}
                            aria-label={restoreAria}
                            title={restoreLabel}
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
                            className="archive-row-restore focus-ring inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[0.6875rem] font-medium text-[var(--text-secondary)] transition-[opacity,background-color,border-color,color] duration-150 motion-reduce:transition-none hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] @[36rem]:w-auto @[36rem]:min-w-[6.25rem] @[36rem]:px-2"
                          >
                            {isManualArchived ? (
                              <ArchiveRestore className="h-3 w-3 shrink-0" aria-hidden="true" />
                            ) : (
                              <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                            )}
                            <span className="hidden @[36rem]:inline">{restoreLabel}</span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}

            {remainingCount > 0 && (
              <div className="flex justify-center px-3 pt-4 sm:px-4">
                <button
                  type="button"
                  data-testid="archive-load-more"
                  disabled={loading}
                  onClick={() => {
                    pendingLoadMoreFocusIdRef.current = filteredTasks[visibleTasks.length]?.id ?? null;
                    onWindowChange?.(visibleLimit + ARCHIVE_PAGE_SIZE);
                    setVisibleLimit((limit) => limit + ARCHIVE_PAGE_SIZE);
                  }}
                  className="focus-ring inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                >
                  {t('board.archive.loadMore', { remaining: remainingCount })}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
