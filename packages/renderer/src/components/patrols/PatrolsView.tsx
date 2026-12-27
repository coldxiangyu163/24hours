import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  ChevronRight,
  FileText,
  Pencil,
  Play,
  Plus,
  Radar,
  RotateCw,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  PatrolConfig,
  PatrolDryRunReason,
  PatrolDryRunResult,
  PatrolOutcome,
  PatrolRun,
  WorkspaceConfig,
  WorkspaceTaskSummary,
} from '@24hours/shared';
import { apiClient } from '../../api/client';
import { WorkspaceRecovery } from '../common/WorkspaceRecovery';
import { useI18n, type TranslationKey, type TranslationParams } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import type { AppState } from '../../store/types';
import { parseExternalPrEntries } from '../../utils/externalPr';
import {
  formatDurationMs,
  formatExactTimestamp as formatExactPatrolTimestamp,
  formatInterval,
  formatRelativeTime,
  getPatrolKindLabel,
  getPatrolOutcomeMeta,
} from '../../utils/format';
import { CopyButton } from '../common/CopyButton';
import { ExternalPrReviewActions } from '../common/ExternalPrReviewActions';
import { ModalShell } from '../common/ModalShell';
import { hasExternalBlockingModal } from '../common/overlayStack';
import { Switch } from '../common/Switch';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { MorningDigestModal } from './MorningDigestModal';
import { PatrolModal } from './PatrolModal';

interface PatrolsViewProps {
  newPatrolModalOpen?: boolean;
  setNewPatrolModalOpen?: (open: boolean) => void;
}

type RunOutcomeFilter = 'all' | 'triggered' | 'quiet' | 'error' | 'skipped';
type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string;

const PREVIEW_REASONS: Record<PatrolDryRunReason, TranslationKey> = {
  empty_output: 'patrols.preview.emptyOutput',
  unchanged_output: 'patrols.preview.unchangedOutput',
  dedup_window: 'patrols.preview.recentRepeat',
  open_finding: 'patrols.preview.openFinding',
  failure_streak: 'patrols.preview.held',
  changed_output: 'patrols.preview.changedOutput',
  probe_error: 'patrols.preview.checkFailed',
  already_running: 'patrols.preview.checkBusy',
};

function supportsPatrolDryRun(state: AppState): boolean {
  return Boolean(state.patrolStats24h || state.health?.capabilities?.patrolDryRun === true);
}

interface PatrolPreview {
  patrol: PatrolConfig;
  result?: PatrolDryRunResult;
  error?: string;
}

const OUTCOME_FILTERS: Array<{ id: RunOutcomeFilter; labelKey: TranslationKey }> = [
  { id: 'all', labelKey: 'patrols.filter.all' },
  { id: 'triggered', labelKey: 'patrols.filter.triggered' },
  { id: 'quiet', labelKey: 'patrols.filter.quiet' },
  { id: 'error', labelKey: 'patrols.filter.error' },
  { id: 'skipped', labelKey: 'patrols.filter.skipped' },
];

function resolveRunOutcome(run: PatrolRun): PatrolOutcome | string | undefined {
  if (run.outcome) return run.outcome;
  if ('status' in run && typeof run.status === 'string') return run.status;
  return run.error ? 'error' : undefined;
}

function getRunCodeLabel(run: Pick<PatrolRun, 'exitCode'>, patrol: PatrolConfig | undefined, t: TranslateFn): string {
  const code = run.exitCode ?? '—';
  if (patrol?.kind === 'http_poll') return t('patrols.inspector.httpStatus', { code });
  if (!patrol || patrol.kind === 'issue_poll') return t('patrols.inspector.resultCode', { code });
  return t('patrols.inspector.exitCode', { code });
}

function getCardOutcomeDisplay(
  outcome: PatrolOutcome | string | undefined,
  t: TranslateFn,
): {
  label: string;
  dotClass: string;
  textClass: string;
} {
  switch (outcome) {
    case 'quiet':
      return {
        label: t('patrols.outcome.quiet'),
        dotClass: 'bg-emerald-500',
        textClass: 'text-emerald-700 dark:text-emerald-400',
      };
    case 'triggered':
      return {
        label: t('patrols.outcome.triggered'),
        dotClass: 'bg-amber-500',
        textClass: 'text-amber-700 dark:text-amber-400',
      };
    case 'error':
      return {
        label: t('patrols.outcome.error'),
        dotClass: 'bg-rose-500',
        textClass: 'text-rose-700 dark:text-rose-400',
      };
    case 'skipped':
      return {
        label: t('patrols.outcome.skipped'),
        dotClass: 'bg-[var(--text-muted)]',
        textClass: 'text-[var(--text-muted)]',
      };
    default:
      return {
        label: t('patrols.outcome.never'),
        dotClass: 'bg-[var(--text-faint)]',
        textClass: 'text-[var(--text-muted)]',
      };
  }
}

function getRunPillStyle(
  outcome: PatrolOutcome | string | undefined,
  t: TranslateFn,
): {
  label: string;
  dotClass: string;
  pillClass: string;
} {
  if (outcome === 'error') {
    return {
      label: t('patrols.outcome.error'),
      dotClass: 'bg-rose-500',
      pillClass:
        'border-rose-500/30 bg-rose-500/12 text-rose-700 dark:text-rose-300',
    };
  }
  switch (outcome) {
    case 'quiet':
      return {
        label: t('patrols.outcome.quiet'),
        dotClass: 'bg-emerald-500',
        pillClass:
          'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
      };
    case 'triggered':
      return {
        label: t('patrols.outcome.triggered'),
        dotClass: 'bg-amber-500',
        pillClass:
          'border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300',
      };
    case 'skipped':
      return {
        label: t('patrols.outcome.skipped'),
        dotClass: 'bg-[var(--text-muted)]',
        pillClass:
          'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]',
      };
    default:
      return {
        label: outcome || t('patrols.outcome.unknown'),
        dotClass: 'bg-[var(--text-faint)]',
        pillClass:
          'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]',
      };
  }
}

function formatCompactHash(hash: string): string {
  if (hash.length <= 18) return hash;
  return `${hash.slice(0, 8)}…${hash.slice(-8)}`;
}

function formatPercent(value: number): string {
  return Number.isInteger(value) ? `${value}%` : `${value.toFixed(1)}%`;
}

export { formatExactPatrolTimestamp };

let lastFocusedPatrolsSeq = 0;

export function PatrolsView(props: PatrolsViewProps) {
  const workspace = useAppStore((s) => s.activeWorkspace);
  return workspace ? <WorkspacePatrols key={workspace.id} activeWorkspace={workspace} {...props} /> : null;
}

function WorkspacePatrols({
  activeWorkspace,
  newPatrolModalOpen = false,
  setNewPatrolModalOpen,
}: PatrolsViewProps & { activeWorkspace: WorkspaceConfig }) {
  const { locale, t } = useI18n();
  const patrols = useAppStore((s) => s.patrols);
  const tasks = useAppStore((s) => s.tasks);
  const history = useAppStore((s) => s.workspaceSummaries[activeWorkspace.id]?.taskHistory);
  const handoffs = useAppStore((s) => s.handoffs);
  const recentPatrolRuns = useAppStore((s) => s.recentPatrolRuns);
  const patrolStats24h = useAppStore((s) => s.patrolStats24h);
  const supportsDryRun = useAppStore(supportsPatrolDryRun);
  const updatePatrol = useAppStore((s) => s.updatePatrol);
  const deletePatrol = useAppStore((s) => s.deletePatrol);
  const runPatrolNow = useAppStore((s) => s.runPatrolNow);
  const handleNotificationTarget = useAppStore((s) => s.handleNotificationTarget);
  const openBoardWithFilters = useAppStore((s) => s.openBoardWithFilters);
  const openTask = (taskId: string) => {
    void handleNotificationTarget({ workspaceId: activeWorkspace.id, taskId, view: 'board' });
  };
  const jumpToPane = useAppStore((s) => s.jumpToPane);
  const pushToast = useAppStore((s) => s.pushToast);
  const explicitPatrolsFocusSeq = useAppStore((s) => s.explicitPatrolsFocusSeq);

  const [localModalOpen, setLocalModalOpen] = useState(false);
  const [digestModalOpen, setDigestModalOpen] = useState(false);
  const [editingPatrol, setEditingPatrol] = useState<PatrolConfig | null>(null);
  const [preview, setPreview] = useState<PatrolPreview | null>(null);
  const [pendingActions, setPendingActions] = useState<ReadonlySet<string>>(() => new Set());
  const viewRef = useRef<HTMLDivElement>(null);
  const previewCloseRef = useRef<HTMLButtonElement>(null);
  const inspectorCloseRef = useRef<HTMLButtonElement>(null);
  const newPatrolRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (explicitPatrolsFocusSeq <= 0 || explicitPatrolsFocusSeq <= lastFocusedPatrolsSeq) return;
    lastFocusedPatrolsSeq = explicitPatrolsFocusSeq;
    if (hasExternalBlockingModal(null)) return;
    const view = viewRef.current;
    if (view && !view.contains(document.activeElement)) {
      view.focus({ preventScroll: true });
    }
  }, [explicitPatrolsFocusSeq]);

  const [selectedRun, setSelectedRun] = useState<PatrolRun | null>(null);
  const [outcomeFilter, setOutcomeFilter] = useState<RunOutcomeFilter>('all');
  const [patrolFilter, setPatrolFilter] = useState<string>('all');
  const [showHeartbeats, setShowHeartbeats] = useState(false);

  const [pendingDeletePatrol, setPendingDeletePatrol] = useState<PatrolConfig | null>(null);
  const [deletingPatrol, setDeletingPatrol] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Compare adjacent runs of each patrol and only badge quiet or failed repeats.
  const dedupMatchedRunIds = useMemo(() => {
    const matched = new Set<string>();
    const byPatrol = new Map<string, Array<{ run: PatrolRun; index: number }>>();

    recentPatrolRuns.forEach((run, index) => {
      const bucket = byPatrol.get(run.patrolId);
      if (bucket) {
        bucket.push({ run, index });
      } else {
        byPatrol.set(run.patrolId, [{ run, index }]);
      }
    });

    for (const entries of byPatrol.values()) {
      const chronological = entries.sort((a, b) => {
        const ta = Date.parse(a.run.finishedAt || a.run.startedAt) || 0;
        const tb = Date.parse(b.run.finishedAt || b.run.startedAt) || 0;
        if (ta !== tb) return ta - tb;
        // recentPatrolRuns is newest-first; higher original index is older
        return b.index - a.index;
      });

      for (let i = 1; i < chronological.length; i += 1) {
        const current = chronological[i].run;
        const previous = chronological[i - 1].run;
        const outcome = resolveRunOutcome(current);
        if (
          (outcome === 'quiet' || outcome === 'error') &&
          current.outputHash &&
          current.outputHash === previous.outputHash
        ) {
          matched.add(current.id);
        }
      }
    }

    return matched;
  }, [recentPatrolRuns]);

  const stats = useMemo(() => {
    if (patrolStats24h) return patrolStats24h;

    const now = Date.now();
    const start = now - 24 * 60 * 60 * 1000;
    let evaluatedRuns = 0;
    let quietRuns = 0;
    let triggeredRuns = 0;
    let errorRuns = 0;
    let wakeCount = 0;
    let wakeAttempts = 0;
    const delivered = new Set(handoffs.filter(h => h.deliveryStatus === 'delivered' && !h.writePending).map(h => h.id));
    for (const run of recentPatrolRuns) {
      const finished = Date.parse(run.finishedAt || run.startedAt);
      if (!(finished >= start && finished <= now)) continue;
      if (run.triggeredHandoffId) {
        wakeAttempts++;
        if (delivered.has(run.triggeredHandoffId)) wakeCount++;
      }
      const outcome = resolveRunOutcome(run);
      if (outcome === 'skipped') continue;
      evaluatedRuns += 1;
      if (outcome === 'quiet') quietRuns += 1;
      if (outcome === 'triggered') triggeredRuns += 1;
      if (outcome === 'error') errorRuns += 1;
    }
    return {
      triggeredRuns,
      errorRuns,
      wakeCount,
      wakeAttempts,
      quietRatePct: evaluatedRuns > 0 ? Math.round((quietRuns / evaluatedRuns) * 1000) / 10 : null,
    };
  }, [patrolStats24h, recentPatrolRuns, handoffs]);

  const patrolById = useMemo(
    () => new Map(patrols.map((p) => [p.id, p])),
    [patrols],
  );
  const taskById = useMemo(() => {
    const pending = new Set<string>();
    for (const run of recentPatrolRuns) {
      if (run.triggeredTaskId) pending.add(run.triggeredTaskId);
    }
    if (selectedRun?.triggeredTaskId) pending.add(selectedRun.triggeredTaskId);
    const linked = new Map<string, WorkspaceTaskSummary>();
    for (const list of [tasks, history]) {
      if (!list || !pending.size) break;
      for (const task of list) {
        if (pending.delete(task.id)) linked.set(task.id, task);
        if (!pending.size) break;
      }
    }
    return linked;
  }, [tasks, history, recentPatrolRuns, selectedRun]);
  const handoffById = useMemo(
    () => new Map(handoffs.map((item) => [item.id, item])),
    [handoffs],
  );

  useEffect(() => {
    if (selectedRun && !patrolById.has(selectedRun.patrolId) && !recentPatrolRuns.some((run) => run.id === selectedRun.id)) {
      setSelectedRun(null);
      newPatrolRef.current?.focus({ preventScroll: true });
    } else if (pendingDeletePatrol && !deletingPatrol && !patrolById.has(pendingDeletePatrol.id)) {
      setPendingDeletePatrol(null);
      newPatrolRef.current?.focus({ preventScroll: true });
    }
  }, [selectedRun, pendingDeletePatrol, deletingPatrol, patrolById, recentPatrolRuns]);

  const patrolFilterOptions = useMemo(() => {
    const options: Array<{ id: string; name: string }> = patrols.map((p) => ({
      id: p.id,
      name: p.name,
    }));
    const seen = new Set(options.map((o) => o.id));
    for (const run of recentPatrolRuns) {
      if (!seen.has(run.patrolId)) {
        seen.add(run.patrolId);
        options.push({
          id: run.patrolId,
          name: t('patrols.filter.deletedPatrol', { id: run.patrolId.slice(0, 8) }),
        });
      }
    }
    return options;
  }, [patrols, recentPatrolRuns, t]);

  const effectivePatrolFilter =
    patrolFilter === 'all' || patrolFilterOptions.some((o) => o.id === patrolFilter)
      ? patrolFilter
      : 'all';

  const filteredRuns = useMemo(() => {
    return recentPatrolRuns.filter((run) => {
      if (effectivePatrolFilter !== 'all' && run.patrolId !== effectivePatrolFilter) {
        return false;
      }
      const outcome = resolveRunOutcome(run);
      if (outcomeFilter === 'error' && outcome !== 'skipped' && run.error) return true;
      if (outcomeFilter === 'all' && !showHeartbeats) return outcome !== 'quiet' && outcome !== 'skipped';
      return outcomeFilter === 'all' || outcome === outcomeFilter;
    });
  }, [recentPatrolRuns, effectivePatrolFilter, outcomeFilter, showHeartbeats]);

  const modalOpen = localModalOpen || newPatrolModalOpen;
  const hasPatrols = patrols.length > 0;
  const hasPatrolRuns = recentPatrolRuns.length > 0;
  const panes = activeWorkspace.panes;
  const hasActiveRunFilters = outcomeFilter !== 'all' || effectivePatrolFilter !== 'all';
  const patrolInboxCount = tasks.filter(
    (item) => !item.archived && item.status === 'inbox' && item.source === 'patrol',
  ).length;

  const openNewPatrol = () => {
    setEditingPatrol(null);
    if (setNewPatrolModalOpen) {
      setNewPatrolModalOpen(true);
    } else {
      setLocalModalOpen(true);
    }
  };

  const closePatrolModal = () => {
    setLocalModalOpen(false);
    setNewPatrolModalOpen?.(false);
    setEditingPatrol(null);
  };

  const applyPatrolAction = async (
    patrolId: string,
    action: 'run' | 'toggle',
    apply: () => Promise<void>,
  ) => {
    const key = `${action}:${patrolId}`;
    if (pendingActions.has(key)) return;
    setPendingActions((current) => new Set(current).add(key));
    try {
      await apply();
    } finally {
      setPendingActions((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  const handleRunNow = (patrolId: string, inspectedRunId?: string) =>
    applyPatrolAction(patrolId, 'run', async () => {
      const nextRun = await runPatrolNow(patrolId);
      if (inspectedRunId && nextRun) {
        setSelectedRun((current) => current?.id === inspectedRunId ? nextRun : current);
      }
    });

  const handlePreview = async (patrol: PatrolConfig) => {
    if (!supportsPatrolDryRun(useAppStore.getState())) return;
    const pending = { patrol };
    setPreview(pending);
    try {
      const { preview: result } = await apiClient.previewPatrolRun(activeWorkspace.id, patrol.id);
      setPreview((current) => current === pending ? { patrol, result } : current);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setPreview((current) => current === pending ? { patrol, error: message } : current);
    }
  };

  const handleToggle = (patrolId: string, enabled: boolean) =>
    applyPatrolAction(patrolId, 'toggle', async () => {
      try {
        await updatePatrol(patrolId, { enabled });
      } catch {
        // The store reports the failure and keeps the last confirmed setting.
      }
    });

  const handleConfirmDeletePatrol = async () => {
    if (!pendingDeletePatrol || deletingPatrol) return;
    setDeleteError(null);
    setDeletingPatrol(true);
    try {
      await deletePatrol(pendingDeletePatrol.id);
      setPendingDeletePatrol(null);
      newPatrolRef.current?.focus({ preventScroll: true });
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeletingPatrol(false);
    }
  };

  return (
    <div
      ref={viewRef}
      data-testid="patrols-view"
      tabIndex={-1}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-4 py-4 focus:outline-none sm:px-5 sm:py-5"
    >
      <div className="@container w-full min-w-0 space-y-4">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
              <Radar className="h-4 w-4 text-[var(--accent-fg)]" />
              <span>{t('patrols.header.title')}</span>
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
              {t('patrols.header.subtitle')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {patrolInboxCount > 0 && (
              <button
                type="button"
                data-testid="patrols-inbox-findings-link"
                onClick={() => openBoardWithFilters({ source: 'patrol', status: 'inbox' })}
                title={t('patrols.header.inboxFindingsTitle')}
                className="focus-ring inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/[0.08] px-2.5 text-xs font-medium text-amber-700 transition hover:bg-amber-500/[0.15] dark:text-amber-300"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
                <span className="tabular-nums">
                  {t('patrols.header.inboxFindings', { count: patrolInboxCount })}
                </span>
                <ArrowUpRight className="h-3.5 w-3.5 opacity-80" />
              </button>
            )}
            <button
              type="button"
              data-testid="patrols-digest-button"
              onClick={() => setDigestModalOpen(true)}
              title={t('patrols.header.morningDigestTitle')}
              className="focus-ring inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
            >
              <FileText className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <span>{t('patrols.header.morningDigest')}</span>
            </button>
            {hasPatrols && (
              <button
                type="button"
                data-testid="new-patrol-button"
                ref={newPatrolRef}
                onClick={openNewPatrol}
                className="focus-ring inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-white shadow-[var(--shadow-accent-btn)] transition hover:brightness-110"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t('patrols.header.newPatrol')}</span>
              </button>
            )}
          </div>
        </div>

        {(hasPatrols || hasPatrolRuns) && (
          <section data-testid="patrol-roi-strip" aria-labelledby="patrol-stats-heading" className="space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs">
              <h2 id="patrol-stats-heading" className="font-medium text-[var(--text-primary)]">
                {t('patrols.stats.window')}
              </h2>
              <p className="text-[var(--text-muted)]">
                {t('patrols.stats.quietRate')}{' '}
                <span data-testid="patrol-quiet-rate-value" className="tabular-nums">
                  {stats.quietRatePct === null ? '—' : formatPercent(stats.quietRatePct)}
                </span>
                {!patrolStats24h && hasPatrolRuns && <> · {t('patrols.stats.fromLoadedRuns')}</>}
              </p>
            </div>
            <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--border-subtle)] @[32rem]:grid-cols-4">
              {([
                ['triggered', 'patrols.stats.triggered', stats.triggeredRuns],
                ['wakes', 'patrols.stats.agentWakes', stats.wakeCount],
                ['errors', 'patrols.stats.errors', stats.errorRuns],
                ['enabled', 'patrols.stats.activePatrols', patrols.reduce((count, patrol) => count + Number(patrol.enabled), 0)],
              ] as const).map(([key, label, value]) => (
                <div key={key} className="min-w-0 bg-[var(--bg-surface)] px-3.5 py-2.5">
                  <dt className="text-xs font-medium text-[var(--text-secondary)]">{t(label)}</dt>
                  <dd
                    data-testid={`patrol-stat-${key}`}
                    className={`mt-1 text-base font-semibold tabular-nums ${key === 'errors' && value > 0
                      ? 'text-rose-600 dark:text-rose-400' : 'text-[var(--text-primary)]'}`}
                  >
                    {value}
                  {key === 'wakes' && stats.wakeAttempts !== undefined && (
                    <span className="ml-1 text-xs font-normal text-[var(--text-muted)]">{' '}{t('patrols.attempts', { count: stats.wakeAttempts })}</span>
                  )}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        )}

        <WorkspaceRecovery key={activeWorkspace.id} workspaceId={activeWorkspace.id} quality />

        {/* Configured Patrols */}
        <section className="space-y-2.5">
          {hasPatrols && (
            <div className="flex items-center justify-between">
              <h3 className="text-[0.6875rem] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {t('patrols.configured.heading')}{' '}
                <span className="tabular-nums font-medium">({patrols.length})</span>
              </h3>
            </div>
          )}
          {hasPatrols && !supportsDryRun && (
            <p id="patrol-preview-unavailable" className="text-xs text-[var(--text-secondary)]">
              {t('patrols.preview.unavailable')}
            </p>
          )}

          {!hasPatrols ? (
            <div
              data-testid="patrols-empty-state"
              className="rounded-lg border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-10 text-center"
            >
              <Radar className="mx-auto h-6 w-6 text-[var(--text-muted)]" />
              <h3 className="mt-2.5 text-sm font-medium text-[var(--text-primary)]">
                {t('patrols.configured.emptyTitle')}
              </h3>
              <p className="mx-auto mt-1.5 max-w-[32em] text-pretty text-xs leading-[1.7] text-[var(--text-muted)]">
                {t('patrols.configured.emptyDesc')}
              </p>
              <button
                type="button"
                ref={newPatrolRef}
                data-testid="new-patrol-button"
                onClick={openNewPatrol}
                className="focus-ring mt-4 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 text-xs font-medium text-white shadow-[var(--shadow-accent-btn)] transition hover:brightness-110"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t('patrols.configured.emptyCta')}</span>
              </button>
            </div>
          ) : (
            <div
              data-testid="patrols-grid"
              className={`grid gap-2.5 ${
                patrols.length <= 1
                  ? 'grid-cols-1'
                  : patrols.length === 2 || patrols.length === 4
                    ? 'grid-cols-1 @[25rem]:grid-cols-2'
                    : 'grid-cols-1 @[25rem]:grid-cols-2 xl:@[42rem]:grid-cols-3'
              }`}
            >
              {patrols.map((patrol) => {
                const outcomeDisplay = getCardOutcomeDisplay(patrol.lastOutcome, t);
                const fullOutcomeMeta = getPatrolOutcomeMeta(patrol.lastOutcome, locale);
                const configuredTarget = patrol.targetPaneId ? panes.find((p) => p.id === patrol.targetPaneId) : panes.find((p) => p.role === 'advisor');
                const targetPane = patrol.wakePaneOnTrigger ? configuredTarget : undefined;
                const targetProbeText =
                  patrol.kind === 'git_status'
                    ? 'git status --porcelain'
                    : patrol.kind === 'http_poll' ? patrol.url : patrol.command || patrol.url;
                const kindLabel = getPatrolKindLabel(patrol.kind, locale);
                const isRunning = pendingActions.has(`run:${patrol.id}`);
                const isToggling = pendingActions.has(`toggle:${patrol.id}`);

                const borderAccentClass = !patrol.enabled
                  ? 'border-dashed border-[var(--border-default)] hover:border-[var(--border-strong)]'
                  : patrol.lastOutcome === 'error'
                    ? 'border-rose-500/35 shadow-[inset_0_2px_0_0_rgb(244_63_94/0.55),var(--shadow-card)] hover:border-rose-500/50'
                    : patrol.lastOutcome === 'triggered'
                      ? 'border-amber-500/35 shadow-[inset_0_2px_0_0_rgb(245_158_11/0.55),var(--shadow-card)] hover:border-amber-500/50'
                      : 'border-[var(--border-subtle)] shadow-[var(--shadow-card)] hover:border-[var(--border-default)] hover:shadow-[var(--shadow-card-hover)]';

                return (
                  <div
                    key={patrol.id}
                    data-testid={`patrol-item-${patrol.id}`}
                    className={`group flex flex-col justify-between gap-2.5 rounded-lg border bg-[var(--bg-surface)] p-3.5 transition-[border-color,box-shadow] duration-150 ${borderAccentClass}`}
                  >
                    {/* Header: Name + muted human-readable kind + Switch */}
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                        <h3
                          title={patrol.name}
                          className="truncate text-[0.8125rem] font-semibold tracking-[-0.01em] text-[var(--text-primary)]"
                        >
                          {patrol.name}
                        </h3>
                        <span className="shrink-0 text-[0.6875rem] text-[var(--text-muted)]">
                          {kindLabel}
                        </span>
                        {!patrol.enabled && (
                          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                            {t('patrols.card.paused')}
                          </span>
                        )}
                        {patrol.diffMode === 'new_lines' && (
                          <span className="shrink-0 text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                            {t('patrols.card.newLinesOnly')}
                          </span>
                        )}
                      </div>

                      {isToggling && (
                        <span role="status" className="ml-auto text-[0.6875rem] text-[var(--text-muted)]">
                          {t('patrols.modal.saving')}
                        </span>
                      )}
                      <Switch
                        size="sm"
                        checked={patrol.enabled}
                        disabled={isToggling}
                        data-testid={`patrol-toggle-${patrol.id}`}
                        aria-label={t(
                          patrol.enabled ? 'patrols.card.disableAria' : 'patrols.card.enableAria',
                          { name: patrol.name },
                        )}
                        title={t(
                          patrol.enabled
                            ? 'patrols.card.disableTitle'
                            : 'patrols.card.enableTitle',
                        )}
                        onChange={(enabled) => void handleToggle(patrol.id, enabled)}
                      />
                    </div>

                    {/* Command / URL monochrome line with hover-revealed inline CopyButton */}
                    {targetProbeText && (
                      <div className="flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1">
                        <code
                          title={targetProbeText}
                          className="font-mono-code min-w-0 flex-1 truncate text-[0.6875rem] text-[var(--text-secondary)]"
                        >
                          {targetProbeText}
                        </code>
                        <CopyButton
                          text={targetProbeText}
                          title={t('patrols.card.copyProbeTitle')}
                          aria-label={t('patrols.card.copyProbeAria', { name: patrol.name })}
                          variant="ghost"
                          size="xs"
                          className="h-5 px-1.5 text-[0.625rem] opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 data-[copied=true]:opacity-100"
                        />
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem] text-[var(--text-secondary)]">
                      {patrol.createTaskOnTrigger && (
                        <span className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5">
                          {t('patrols.card.createsTask')}
                        </span>
                      )}
                      {patrol.targetPaneId && !configuredTarget && <span className="text-amber-600 dark:text-amber-400">{t('patrols.targetMissing')}</span>}
                      {targetPane && (
                        <button
                          type="button"
                          data-testid={`patrol-target-pane-${patrol.id}`}
                          onClick={() => jumpToPane(targetPane.id)}
                          title={t('patrols.card.jumpTargetPaneTitle', { name: targetPane.name })}
                          className="focus-ring inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded border border-[var(--border-subtle)] px-1.5 py-0.5 hover:bg-[var(--accent-soft)] hover:text-[var(--accent-fg)]"
                        >
                          <Terminal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                          <span className="truncate">{t('patrols.card.wakesPane', { name: targetPane.name })}</span>
                        </button>
                      )}
                      {!patrol.createTaskOnTrigger && !targetPane && (
                        <span className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5">
                          {t('patrols.card.alertOnly')}
                        </span>
                      )}
                      {patrol.lastTriggeredAt ? (
                        <time
                          dateTime={patrol.lastTriggeredAt}
                          title={formatExactPatrolTimestamp(patrol.lastTriggeredAt, locale)}
                          className="tabular-nums text-[var(--text-muted)]"
                        >
                          {t('patrols.card.lastTriggered', { time: formatRelativeTime(patrol.lastTriggeredAt, locale) })}
                        </time>
                      ) : (
                        <span className="text-[var(--text-muted)]">{t('patrols.card.neverTriggered')}</span>
                      )}
                    </div>

                    {/* Single compact meta + action footer (no inner divider) */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[0.6875rem]">
                        <span
                          className={`tabular-nums ${
                            patrol.enabled
                              ? 'text-[var(--text-secondary)]'
                              : 'text-[var(--text-muted)]'
                          }`}
                        >
                          {t('patrols.card.everyInterval', {
                            interval: formatInterval(patrol.intervalSeconds),
                          })}
                        </span>
                        <span aria-hidden="true" className="text-[var(--text-faint)]">
                          ·
                        </span>
                        <span
                          className={`inline-flex items-center gap-1.5 font-medium ${
                            patrol.enabled ? outcomeDisplay.textClass : 'text-[var(--text-muted)]'
                          }`}
                          title={
                            patrol.lastRunAt
                              ? t('patrols.card.lastRunTooltip', {
                                  outcome: fullOutcomeMeta.label,
                                  time: formatRelativeTime(patrol.lastRunAt, locale),
                                })
                              : t('patrols.card.noRunsTooltip')
                          }
                        >
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                              patrol.enabled ? outcomeDisplay.dotClass : 'bg-[var(--text-faint)]'
                            }`}
                            aria-hidden="true"
                          />
                          <span>{outcomeDisplay.label}</span>
                        </span>
                        {patrol.lastRunAt && (
                          <span className="tabular-nums text-[0.65625rem] text-[var(--text-faint)]">
                            {formatRelativeTime(patrol.lastRunAt, locale)}
                          </span>
                        )}
                      </div>

                      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
                        <button
                          type="button"
                          disabled={isToggling}
                          onClick={() => {
                            setEditingPatrol(patrol);
                            setLocalModalOpen(true);
                          }}
                          aria-label={t('patrols.card.editAria', { name: patrol.name })}
                          title={t('patrols.card.editTitle')}
                          className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 sm:opacity-55 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 sm:pointer-coarse:opacity-100"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          data-testid={`patrol-delete-${patrol.id}`}
                          disabled={isToggling}
                          onClick={() => {
                            setDeleteError(null);
                            setPendingDeletePatrol(patrol);
                          }}
                          aria-label={t('patrols.card.deleteAria', { name: patrol.name })}
                          title={t('patrols.card.deleteTitle')}
                          className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-rose-500/12 hover:text-rose-600 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/50 dark:hover:text-rose-400 sm:opacity-55 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 sm:pointer-coarse:opacity-100"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          data-testid={`patrol-preview-${patrol.id}`}
                          aria-label={t('patrols.card.previewAria', { name: patrol.name })}
                          title={t('patrols.card.previewHint')}
                          disabled={!supportsDryRun}
                          aria-describedby={supportsDryRun ? undefined : 'patrol-preview-unavailable'}
                          onClick={() => void handlePreview(patrol)}
                          className="focus-ring h-6 rounded-md px-2 text-[0.6875rem] font-medium text-[var(--text-secondary)] enabled:cursor-pointer enabled:hover:bg-[var(--bg-hover)] enabled:hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {t('patrols.card.preview')}
                        </button>
                        <button
                          type="button"
                          data-testid={`patrol-run-${patrol.id}`}
                          disabled={isRunning}
                          aria-label={t('patrols.card.runAria', { name: patrol.name })}
                          title={t('patrols.card.runHint')}
                          onClick={() => void handleRunNow(patrol.id)}
                          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-2 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {isRunning ? (
                            <RotateCw className="h-3 w-3 animate-spin" />
                          ) : (
                            <Play className="h-3 w-3" />
                          )}
                          <span>
                            {isRunning ? t('patrols.card.running') : t('patrols.card.run')}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Scannable Run History Ledger (hidden until a patrol exists or runs exist) */}
        {(hasPatrols || hasPatrolRuns) && (
        <section className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[0.6875rem] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              {t('patrols.runs.heading')}{' '}
              <span className="tabular-nums font-medium">
                (
                {filteredRuns.length !== recentPatrolRuns.length
                  ? `${filteredRuns.length}/${recentPatrolRuns.length}`
                  : recentPatrolRuns.length}
                )
              </span>
            </h3>

            {/* Inline Outcome Filter Pills + Patrol Filter Select (shown once runs exist) */}
            {hasPatrolRuns && (
              <div data-testid="patrol-runs-filters" className="flex flex-wrap items-center gap-2">
                <div
                  role="group"
                  aria-label={t('patrols.runs.filterByOutcomeAria')}
                  className="inline-flex max-w-full flex-wrap items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5"
                >
                  {OUTCOME_FILTERS.map((filter) => {
                    const active = outcomeFilter === filter.id;
                    return (
                      <button
                        key={filter.id}
                        type="button"
                        data-testid={`patrol-runs-filter-${filter.id}`}
                        aria-pressed={active}
                        onClick={() => setOutcomeFilter(filter.id)}
                        className={`cursor-pointer rounded-sm px-2 py-0.5 text-[0.6875rem] font-medium transition ${
                          active
                            ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-subtle)] dark:bg-[var(--bg-elevated)] dark:ring-[var(--border-default)]'
                            : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {t(filter.labelKey)}
                      </button>
                    );
                  })}
                </div>

                <select
                  aria-label={t('patrols.runs.filterByPatrolAria')}
                  data-testid="patrol-runs-patrol-filter"
                  value={effectivePatrolFilter}
                  onChange={(e) => setPatrolFilter(e.target.value)}
                  className="h-7 min-w-0 max-w-[min(100%,11.875rem)] cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[0.6875rem] text-[var(--text-secondary)] transition hover:border-[var(--border-default)] focus:border-[var(--accent-fg)] focus:outline-none"
                >
                  <option value="all">{t('patrols.runs.allPatrols')}</option>
                  {patrolFilterOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.name}
                    </option>
                  ))}
                </select>

                <label className="inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                  <Switch
                    size="sm"
                    data-testid="patrol-runs-show-heartbeats"
                    aria-label={t('patrols.runs.showHeartbeats')}
                    checked={showHeartbeats}
                    disabled={outcomeFilter !== 'all'}
                    onChange={setShowHeartbeats}
                  />
                  {t('patrols.runs.showHeartbeats')}
                </label>
              </div>
            )}
          </div>

          <div
            data-testid="patrol-runs-list"
            className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
          >
            {recentPatrolRuns.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-[var(--text-muted)]">
                {t(patrols.length ? 'patrols.runs.emptyNoRuns' : 'patrols.runs.emptyBeforeSetup')}
              </div>
            ) : filteredRuns.length === 0 && !hasActiveRunFilters ? (
              <div className="px-4 py-8 text-center text-xs text-[var(--text-muted)]">
                {t('patrols.runs.onlyHeartbeats')}
              </div>
            ) : filteredRuns.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-4 py-8 text-center text-xs text-[var(--text-muted)]">
                <span>{t('patrols.runs.emptyFiltered')}</span>
                <button
                  type="button"
                  onClick={() => {
                    setOutcomeFilter('all');
                    setPatrolFilter('all');
                  }}
                  className="cursor-pointer rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:text-[var(--text-primary)]"
                >
                  {t('patrols.runs.resetFilters')}
                </button>
              </div>
            ) : (
              <div data-testid="patrol-runs-scroll" className="relative overflow-x-auto">
                <table className="w-full table-fixed text-left text-xs @[34rem]:table-auto">
                  <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 text-[0.6875rem] text-[var(--text-muted)]">
                    <tr>
                      <th className="hidden px-3.5 py-2 font-medium @[34rem]:table-cell">
                        {t('patrols.runs.colTime')}
                      </th>
                      <th className="px-3 py-2 font-medium @[34rem]:px-3.5">
                        {t('patrols.runs.colPatrol')}
                      </th>
                      <th className="w-[7.25rem] px-2 py-2 font-medium @[34rem]:w-auto @[34rem]:px-3.5">
                        {t('patrols.runs.colOutcome')}
                      </th>
                      <th className="hidden px-3.5 py-2 font-medium @[34rem]:table-cell">
                        {t('patrols.runs.colDuration')}
                      </th>
                      <th className="hidden px-3.5 py-2 font-medium @[34rem]:table-cell">
                        {t('patrols.runs.colOutput')}
                      </th>
                      <th className="relative w-10 py-2 pr-2.5 pl-1 @[34rem]:w-8 @[34rem]:pr-3">
                        <span className="sr-only">{t('patrols.runs.colInspect')}</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {filteredRuns.map((run, rowIndex) => {
                      const outcome = resolveRunOutcome(run);
                      const hasErrorDetail = Boolean(run.error);
                      const pill = getRunPillStyle(outcome, t);
                      const fullOutcomeMeta = getPatrolOutcomeMeta(outcome, locale);
                      const isDedupMatch = dedupMatchedRunIds.has(run.id);
                      const outputLines = run.outputSnippet?.split(/\r?\n/).filter((line) => line.trim());
                      const firstOutputLine = outputLines?.[0];
                      const moreOutputLines = (outputLines?.length ?? 1) - 1;
                      const hasOutput = Boolean(run.error || firstOutputLine);
                      const patrolConfig = patrolById.get(run.patrolId);
                      const patrolName = patrolConfig?.name ?? t('patrols.filter.deletedPatrol', { id: run.patrolId.slice(0, 8) });
                      const runTimestamp = run.finishedAt || run.startedAt;
                      const relativeRunTime = formatRelativeTime(runTimestamp, locale);
                      const exactRunTime = formatExactPatrolTimestamp(runTimestamp, locale);
                      const runHandoff = run.triggeredHandoffId
                        ? handoffById.get(run.triggeredHandoffId)
                        : undefined;
                      const runTargetPane = runHandoff
                        ? panes.find((p) => p.id === runHandoff.toPaneId)
                        : undefined;
                      const triggeredTask = run.triggeredTaskId
                        ? taskById.get(run.triggeredTaskId)
                        : undefined;
                      const prEntries = parseExternalPrEntries(run.outputSnippet);

                      return (
                        <tr
                          key={run.id}
                          data-testid={`patrol-run-row-${run.id}`}
                          onClick={(event) => {
                            event.currentTarget.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')?.focus({ preventScroll: true });
                            setSelectedRun(run);
                          }}
                          className="group cursor-pointer transition-colors hover:bg-[var(--bg-hover)]/50"
                        >
                          <td className="hidden tabular-nums whitespace-nowrap px-3.5 py-2 text-[0.6875rem] text-[var(--text-muted)] @[34rem]:table-cell">
                            <time dateTime={runTimestamp} title={exactRunTime}>
                              {relativeRunTime}
                            </time>
                          </td>
                          <td className="min-w-0 px-3 py-2.5 font-medium text-[var(--text-primary)] @[34rem]:whitespace-nowrap @[34rem]:px-3.5 @[34rem]:py-2">
                            <div className="truncate">{patrolName}</div>
                            <div className="mt-0.5 flex items-center gap-1.5 text-[0.625rem] font-normal text-[var(--text-muted)] @[34rem]:hidden">
                              <time dateTime={runTimestamp} title={exactRunTime} className="tabular-nums truncate">
                                {relativeRunTime}
                              </time>
                              {triggeredTask && typeof triggeredTask.seq === 'number' && (
                                <span className="font-mono-code tabular-nums shrink-0 text-[var(--accent-fg)]">
                                  #{triggeredTask.seq}
                                </span>
                              )}
                            </div>
                            {prEntries.length > 0 && (
                              <div className="mt-1 whitespace-normal">
                                <ExternalPrReviewActions
                                  workspaceId={activeWorkspace.id}
                                  entries={prEntries}
                                  observedAt={runTimestamp}
                                  tasks={tasks}
                                />
                              </div>
                            )}
                          </td>
                          <td className="px-2 py-2.5 @[34rem]:whitespace-nowrap @[34rem]:px-3.5 @[34rem]:py-2">
                            {/* Unified outcome pill + readable dedup indicator (SHA-256 hash lives in Inspector) */}
                            <div className="inline-flex max-w-full flex-wrap items-center gap-1.5">
                              <span
                                title={run.error ?? fullOutcomeMeta.label}
                                className={`inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-[0.65625rem] font-medium ${pill.pillClass}`}
                              >
                                <span
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${pill.dotClass}`}
                                  aria-hidden="true"
                                />
                                <span className="truncate">{pill.label}</span>
                                {outcome === 'error' && typeof run.exitCode === 'number' && (
                                  <span
                                    data-testid="patrol-run-exit-code"
                                    className="font-mono-code hidden tabular-nums @[34rem]:inline"
                                  >
                                    · {getRunCodeLabel(run, patrolConfig, t)}
                                  </span>
                                )}
                                {hasErrorDetail && outcome !== 'error' && outcome !== 'skipped' && (
                                  <span
                                    data-testid="patrol-run-error-badge"
                                    className="hidden @[34rem]:inline"
                                  >
                                    {t('patrols.runs.errorBadge')}
                                  </span>
                                )}
                              </span>
                              {isDedupMatch && (
                                <span
                                  data-testid={`patrol-run-dedup-${run.id}`}
                                  title={t('patrols.runs.dedupTooltip')}
                                  className="hidden items-center gap-1 rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-px text-[0.625rem] font-medium text-emerald-700 dark:text-emerald-400 @[34rem]:inline-flex"
                                >
                                  <span
                                    className="h-1 w-1 rounded-full bg-emerald-500"
                                    aria-hidden="true"
                                  />
                                  <span>{t('patrols.runs.dedupBadge')}</span>
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="font-mono-code hidden tabular-nums whitespace-nowrap px-3.5 py-2 text-[0.6875rem] text-[var(--text-muted)] @[34rem]:table-cell">
                            {formatDurationMs(run.durationMs)}
                          </td>
                          <td className="hidden max-w-md px-3.5 py-2 text-[0.6875rem] text-[var(--text-secondary)] @[34rem]:table-cell">
                            <div className="space-y-1">
                              {(run.triggeredTaskId || run.triggeredHandoffId) && (
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {run.triggeredTaskId &&
                                    (triggeredTask ? (
                                      <button
                                        type="button"
                                        data-testid={`patrol-run-task-${run.id}`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          openTask(triggeredTask.id);
                                        }}
                                        title={t('patrols.runs.openTaskTitle', {
                                          title: triggeredTask.title,
                                        })}
                                        className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-px text-[0.625rem] font-medium text-[var(--accent-fg)] transition hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
                                      >
                                        <span className="tabular-nums">
                                          {typeof triggeredTask.seq === 'number'
                                            ? t('patrols.runs.openTask', { seq: triggeredTask.seq })
                                            : t('patrols.runs.openTaskFallback')}
                                        </span>
                                        <ArrowUpRight className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                                      </button>
                                    ) : (
                                      <span
                                        data-testid={`patrol-run-task-deleted-${run.id}`}
                                        title={t('patrols.runs.taskDeletedTitle', {
                                          id: run.triggeredTaskId,
                                        })}
                                        className="inline-flex items-center rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-px text-[0.625rem] text-[var(--text-muted)]"
                                      >
                                        {t('patrols.runs.taskDeleted')}
                                      </span>
                                    ))}
                                  {run.triggeredHandoffId && runTargetPane && (
                                    <button
                                      type="button"
                                      data-testid={`patrol-run-pane-${run.id}`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        jumpToPane(runTargetPane.id);
                                      }}
                                      title={t('patrols.card.jumpTargetPaneTitle', {
                                        name: runTargetPane.name,
                                      })}
                                      className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-px text-[0.625rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
                                    >
                                      <Terminal className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                                      <span>→ {runTargetPane.name}</span>
                                    </button>
                                  )}
                                  {run.triggeredHandoffId && !runTargetPane && (
                                    <span className="text-[0.625rem] text-[var(--text-muted)]">{t('patrols.runs.wakeTargetUnavailable')}</span>
                                  )}
                                </div>
                              )}
                              {run.heldReason && <p className="whitespace-normal text-[0.6875rem] text-[var(--text-secondary)]">
                                {t(PREVIEW_REASONS[run.heldReason])}
                              </p>}
                              {hasOutput ? (
                                <div className="space-y-0.5">
                                  {run.error && (
                                    <div
                                      className={`truncate font-medium ${outcome === 'skipped' ? 'text-[var(--text-secondary)]' : 'text-rose-800 dark:text-rose-300'}`}
                                      title={run.error}
                                    >
                                      {run.error}
                                    </div>
                                  )}
                                  {firstOutputLine && run.outputSnippet?.trim() !== run.error?.trim() && (
                                    <div className="flex min-w-0 items-baseline gap-1.5">
                                      <code className="font-mono-code min-w-0 truncate" title={run.outputSnippet}>
                                        {firstOutputLine}
                                      </code>
                                      {moreOutputLines > 0 && (
                                        <span className="shrink-0 whitespace-nowrap text-[var(--text-muted)]">
                                          {t('patrols.runs.moreOutputLines', { count: moreOutputLines })}
                                        </span>
                                      )}
                                    </div>
                                  )}
                                </div>
                              ) : !run.triggeredTaskId ? (
                                <span className="text-[var(--text-faint)]">
                                  {t('patrols.runs.noOutputDiff')}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td className="w-10 whitespace-nowrap py-2 pr-2.5 pl-1 text-right @[34rem]:w-8 @[34rem]:pr-3">
                            <button
                              type="button"
                              data-testid={`patrol-run-view-${run.id}`}
                              aria-haspopup="dialog"
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedRun(run);
                              }}
                              aria-label={t('patrols.runs.inspectRowAria', {
                                index: rowIndex + 1,
                                name: patrolName,
                                outcome: pill.label,
                                exact: exactRunTime,
                                relative: relativeRunTime,
                              })}
                              title={
                                hasOutput
                                  ? t('patrols.runs.inspectOutputTitle')
                                  : t('patrols.runs.inspectDetailsTitle')
                              }
                              className={`inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] group-hover:text-[var(--text-primary)] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 @[34rem]:h-6 @[34rem]:w-6 @[34rem]:text-[var(--text-muted)] ${
                                hasOutput
                                  ? '@[34rem]:opacity-75 @[34rem]:group-hover:opacity-100'
                                  : '@[34rem]:opacity-40 @[34rem]:group-hover:opacity-75'
                              }`}
                            >
                              <ChevronRight className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
        )}
      </div>

      {preview && patrolById.has(preview.patrol.id) && (
        <ModalShell
          open
          onClose={() => setPreview(null)}
          initialFocusRef={previewCloseRef}
          testId="patrol-preview-modal"
          ariaLabelledBy="patrol-preview-title"
          ariaBusy={!preview.result && preview.error === undefined}
        >
          <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
            <div className="min-w-0">
              <h2 id="patrol-preview-title" className="text-sm font-semibold text-[var(--text-primary)]">
                {t('patrols.preview.title')}
              </h2>
              <p className="mt-0.5 break-words text-xs text-[var(--text-secondary)]">{preview.patrol.name}</p>
            </div>
            <button
              ref={previewCloseRef}
              type="button"
              data-testid="patrol-preview-close"
              aria-label={t('patrols.preview.close')}
              onClick={() => setPreview(null)}
              className="focus-ring shrink-0 cursor-pointer rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="min-h-0 space-y-3 overflow-y-auto px-5 py-4 text-xs">
            {preview.result ? (
              <>
                <div role="status" className="space-y-1">
                  <p className="font-semibold text-[var(--text-primary)]">
                    {t(preview.result.wouldTrigger ? 'patrols.preview.wouldTrigger' : 'patrols.preview.noTrigger')}
                  </p>
                  <p className="text-[var(--text-secondary)]">
                    {t(preview.patrol.diffMode === 'new_lines' && preview.result.outcome === 'quiet' && preview.result.reason === 'unchanged_output'
                      ? 'patrols.preview.noNewLines'
                      : PREVIEW_REASONS[preview.result.reason])}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[var(--text-muted)] tabular-nums">
                  <time dateTime={preview.result.checkedAt}>
                    {formatExactPatrolTimestamp(preview.result.checkedAt, locale)}
                  </time>
                  <span>{t('patrols.preview.duration', { duration: formatDurationMs(preview.result.durationMs) })}</span>
                  {preview.result.exitCode !== null && <span>{getRunCodeLabel(preview.result, preview.patrol, t)}</span>}
                </div>
                {preview.result.error && <p className="wrap-anywhere text-rose-800 dark:text-rose-300">{preview.result.error}</p>}
                {preview.result.outputSnippet && preview.result.outputSnippet !== preview.result.error && (
                  <pre data-testid="patrol-preview-output" className="font-mono-code whitespace-pre-wrap wrap-anywhere rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 text-[var(--text-primary)]">
                    {preview.result.outputSnippet}
                  </pre>
                )}
              </>
            ) : preview.error !== undefined ? (
              <p role="alert" className="wrap-anywhere text-rose-800 dark:text-rose-300">
                {t('patrols.preview.failed', { error: preview.error })}
              </p>
            ) : (
              <p role="status" className="text-[var(--text-secondary)]">{t('patrols.preview.running')}</p>
            )}
          </div>
        </ModalShell>
      )}

      {/* Refined Output Inspector Modal */}
      {selectedRun &&
        (() => {
          const outcome = resolveRunOutcome(selectedRun);
          const pill = getRunPillStyle(outcome, t);
          const patrolConfig = patrolById.get(selectedRun.patrolId);
          const patrolName = patrolConfig?.name ?? t('patrols.filter.deletedPatrol', { id: selectedRun.patrolId.slice(0, 8) });
          const patrolExists = Boolean(patrolConfig);
          const inspectorHandoff = selectedRun.triggeredHandoffId
            ? handoffById.get(selectedRun.triggeredHandoffId)
            : undefined;
          const inspectorTargetPaneId = selectedRun.triggeredHandoffId
            ? inspectorHandoff?.toPaneId
            : patrolConfig?.targetPaneId;
          const inspectorTargetPane = inspectorTargetPaneId
            ? panes.find((p) => p.id === inspectorTargetPaneId)
            : undefined;
          const inspectorTriggeredTask = selectedRun.triggeredTaskId
            ? taskById.get(selectedRun.triggeredTaskId)
            : undefined;
          const isRerunning = pendingActions.has(`run:${selectedRun.patrolId}`);
          const prEntries = parseExternalPrEntries(selectedRun.outputSnippet);
          const isDedupMatch = dedupMatchedRunIds.has(selectedRun.id);
          const skipped = outcome === 'skipped';
          const reasonLabel = t(skipped ? 'patrols.inspector.skipReason' : 'patrols.inspector.errorLabel');

          const isDuplicateErrorSnippet = Boolean(selectedRun.error && selectedRun.outputSnippet?.trim() === selectedRun.error.trim());
          const combinedCopyText = [
            selectedRun.error && `${reasonLabel}:\n${selectedRun.error}`,
            !isDuplicateErrorSnippet && selectedRun.outputSnippet,
          ].filter(Boolean).join('\n\n');

          return (
            <ModalShell
              open
              bare
              onClose={() => setSelectedRun(null)}
              initialFocusRef={inspectorCloseRef}
              testId="patrol-output-modal"
              ariaLabel={t('patrols.inspector.dialogAria')}
            >
              <div className="flex max-h-[min(85dvh,calc(100dvh-2rem))] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl">
                {/* Modal Header */}
                <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="truncate text-sm font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                        {patrolName}
                      </h3>
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[0.65625rem] font-medium ${pill.pillClass}`}
                      >
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${pill.dotClass}`}
                          aria-hidden="true"
                        />
                        <span>{pill.label}</span>
                        {outcome === 'error' && typeof selectedRun.exitCode === 'number' && (
                          <span className="font-mono-code tabular-nums">
                            · {getRunCodeLabel(selectedRun, patrolConfig, t)}
                          </span>
                        )}
                      </span>
                    </div>
                    {(() => {
                      const finishedIso = selectedRun.finishedAt || selectedRun.startedAt;
                      const exactFinishedAt = formatExactPatrolTimestamp(finishedIso, locale);
                      const relativeFinishedAt = formatRelativeTime(finishedIso, locale);
                      return (
                        <div
                          data-testid="patrol-output-finished-at"
                          className="tabular-nums mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[0.6875rem] text-[var(--text-muted)]"
                        >
                          <time
                            data-testid="patrol-output-exact-time"
                            dateTime={finishedIso}
                            title={finishedIso}
                          >
                            {t('patrols.inspector.finishedAt', { time: exactFinishedAt })}
                          </time>
                          <span aria-hidden="true">·</span>
                          <span>{relativeFinishedAt}</span>
                        </div>
                      );
                    })()}
                  </div>
                  <button
                    type="button"
                    ref={inspectorCloseRef}
                    data-testid="patrol-output-close"
                    onClick={() => setSelectedRun(null)}
                    aria-label={t('patrols.inspector.closeAria')}
                    className="shrink-0 cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                {/* Modal Body (no redundant bottom footer bar) */}
                <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-5 text-xs">
                  {/* Single compact mono meta strip */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2 text-[0.6875rem]">
                    <div className="font-mono-code tabular-nums flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[var(--text-secondary)]">
                      <span
                        className={
                          outcome === 'error'
                            ? 'font-medium text-rose-800 dark:text-rose-300'
                            : 'text-[var(--text-primary)]'
                        }
                      >
                        {getRunCodeLabel(selectedRun, patrolConfig, t)}
                      </span>
                      <span aria-hidden="true" className="text-[var(--text-faint)]">
                        ·
                      </span>
                      <span>{formatDurationMs(selectedRun.durationMs)}</span>
                      <span aria-hidden="true" className="text-[var(--text-faint)]">
                        ·
                      </span>
                      <span
                        className="whitespace-nowrap"
                        title={selectedRun.outputHash ?? t('patrols.inspector.noHashTooltip')}
                      >
                        SHA-256{' '}
                        <span className="text-[var(--text-primary)]">
                          {selectedRun.outputHash ? formatCompactHash(selectedRun.outputHash) : '—'}
                        </span>
                      </span>
                      {isDedupMatch && (
                        <span
                          className="inline-flex items-center gap-1 rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-px font-sans text-[0.625rem] font-medium text-emerald-700 dark:text-emerald-400"
                          title={t('patrols.inspector.dedupMatchTooltip')}
                        >
                          <span
                            className="h-1 w-1 rounded-full bg-emerald-500"
                            aria-hidden="true"
                          />
                          <span>{t('patrols.runs.dedupBadge')}</span>
                        </span>
                      )}
                    </div>

                    {selectedRun.outputHash && (
                      <CopyButton
                        text={selectedRun.outputHash}
                        label={t('patrols.inspector.copyHash')}
                        title={t('patrols.inspector.copyHashTitle')}
                        aria-label={t('patrols.inspector.copyHashTitle')}
                        variant="ghost"
                        size="xs"
                      />
                    )}
                  </div>

                  {/* Unified Terminal-Styled Frame combining Error header + stderr/stdout */}
                  <div className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-terminal)]">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/45 px-3 py-2">
                      <div className="flex items-center gap-1.5 text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                        {selectedRun.error && !skipped ? (
                          <span
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500"
                            aria-hidden="true"
                          />
                        ) : (
                          <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        )}
                        <span>
                          {selectedRun.error && !skipped
                            ? t('patrols.inspector.errorAndOutput')
                            : t('patrols.inspector.patrolOutput')}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {selectedRun.triggeredTaskId &&
                          (inspectorTriggeredTask ? (
                            <button
                              type="button"
                              data-testid="patrol-inspector-open-task"
                              onClick={() => {
                                setSelectedRun(null);
                                openTask(inspectorTriggeredTask.id);
                              }}
                              title={t('patrols.runs.openTaskTitle', {
                                title: inspectorTriggeredTask.title,
                              })}
                              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 text-[0.6875rem] font-medium text-[var(--accent-fg)] transition hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
                            >
                              <span className="tabular-nums">
                                {typeof inspectorTriggeredTask.seq === 'number'
                                  ? t('patrols.runs.openTask', { seq: inspectorTriggeredTask.seq })
                                  : t('patrols.runs.openTaskFallback')}
                              </span>
                              <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                            </button>
                          ) : (
                            <span
                              data-testid="patrol-inspector-task-deleted"
                              title={t('patrols.runs.taskDeletedTitle', {
                                id: selectedRun.triggeredTaskId,
                              })}
                              className="inline-flex h-6 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[0.6875rem] text-[var(--text-muted)]"
                            >
                              {t('patrols.runs.taskDeleted')}
                            </span>
                          ))}
                        {inspectorTargetPane && (
                          <button
                            type="button"
                            data-testid="patrol-inspector-jump-pane"
                            onClick={() => {
                              setSelectedRun(null);
                              jumpToPane(inspectorTargetPane.id);
                            }}
                            title={t('patrols.card.jumpTargetPaneTitle', {
                              name: inspectorTargetPane.name,
                            })}
                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
                          >
                            <Terminal className="h-3 w-3" aria-hidden="true" />
                            <span>{t('patrols.inspector.jumpPane', { name: inspectorTargetPane.name })}</span>
                          </button>
                        )}
                        {selectedRun.triggeredHandoffId && !inspectorTargetPane && (
                          <span className="text-[0.6875rem] text-[var(--text-muted)]">{t('patrols.runs.wakeTargetUnavailable')}</span>
                        )}
                        {prEntries.length > 0 && (
                          <ExternalPrReviewActions
                            workspaceId={activeWorkspace.id}
                            entries={prEntries}
                            observedAt={selectedRun.finishedAt || selectedRun.startedAt}
                            tasks={tasks}
                            onOpen={() => setSelectedRun(null)}
                          />
                        )}
                        <CopyButton
                          text={combinedCopyText}
                          disabled={!combinedCopyText}
                          data-testid="patrol-output-copy"
                          variant="secondary"
                          size="xs"
                          onCopied={() =>
                            pushToast({
                              title: t('patrols.inspector.copiedOutputToast'),
                              tone: 'info',
                            })
                          }
                        />
                        {patrolExists && (
                          <button
                            type="button"
                            data-testid="patrol-output-rerun"
                            disabled={isRerunning}
                            onClick={() => void handleRunNow(selectedRun.patrolId, selectedRun.id)}
                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[0.6875rem] font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <RotateCw
                              className={`h-3 w-3 ${isRerunning ? 'animate-spin' : ''}`}
                            />
                            <span>
                              {isRerunning
                                ? t('patrols.card.running')
                                : t('patrols.inspector.runAgain')}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="max-h-[55vh] overflow-auto">
                      {selectedRun.heldReason && <p role="status" className="px-3.5 py-2 text-xs text-[var(--text-secondary)]">
                        {t(PREVIEW_REASONS[selectedRun.heldReason])}
                      </p>}
                      {selectedRun.error && (
                        <div className={`px-3.5 py-2.5 ${skipped ? 'text-[var(--text-secondary)]' : 'bg-rose-500/8 text-rose-700 dark:text-rose-300'}`}>
                          <div className="text-[0.625rem] font-semibold uppercase tracking-wider">
                            {reasonLabel}
                          </div>
                          <pre
                            data-testid={isDuplicateErrorSnippet ? 'patrol-output-content' : undefined}
                            className="font-mono-code mt-1 whitespace-pre-wrap break-words text-[0.6875rem] leading-relaxed"
                          >
                            {selectedRun.error}
                          </pre>
                        </div>
                      )}
                      {!isDuplicateErrorSnippet && (!skipped || selectedRun.outputSnippet) && (
                        <pre
                          data-testid="patrol-output-content"
                          className={`font-mono-code whitespace-pre-wrap break-words px-3.5 py-3 text-[0.6875rem] leading-relaxed ${
                            selectedRun.outputSnippet ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                          }`}
                        >
                          {selectedRun.outputSnippet || t('patrols.inspector.noOutputRecorded')}
                        </pre>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </ModalShell>
          );
        })()}

      <PatrolModal
        open={modalOpen}
        editingPatrol={editingPatrol}
        focusPresetsInitially={!hasPatrols}
        onClose={closePatrolModal}
      />

      <MorningDigestModal
        open={digestModalOpen}
        workspace={activeWorkspace}
        onClose={() => setDigestModalOpen(false)}
        onOpenTask={openTask}
      />

      <ConfirmDialog
        open={Boolean(pendingDeletePatrol)}
        title={t('patrols.deleteDialog.title')}
        description={
          pendingDeletePatrol
            ? [
                t('patrols.deleteDialog.description', { name: pendingDeletePatrol.name }),
                deleteError && t('patrols.deleteDialog.failed', { error: deleteError }),
              ].filter(Boolean).join(' ')
            : ''
        }
        confirmLabel={t('patrols.deleteDialog.confirm')}
        busy={deletingPatrol}
        onConfirm={handleConfirmDeletePatrol}
        onCancel={() => setPendingDeletePatrol(null)}
      />
    </div>
  );
}
