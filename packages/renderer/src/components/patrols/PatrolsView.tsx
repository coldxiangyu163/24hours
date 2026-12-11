import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AddIcon,
  ArrowUpRightIcon,
  ChevronRightIcon,
  DeleteIcon,
  EditIcon,
  ErrorIcon,
  FileIcon,
  LoadingIcon,
  PatrolIcon,
  PlayIcon,
  RetryIcon,
  TerminalIcon,
} from '../ui/icons';
import type {
  PatrolConfig,
  PatrolDryRunReason,
  PatrolDryRunResult,
  PatrolOutcome,
  PatrolRun,
  WorkspaceConfig,
} from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n, type Locale, type TranslationKey, type TranslationParams } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import type { AppState } from '../../store/types';
import { parseExternalPrEntries } from '../../utils/externalPr';
import {
  formatDurationMs,
  formatInterval,
  formatRelativeTime,
  getPatrolKindLabel,
  getPatrolOutcomeMeta,
  getPatrolOutcomeTone,
} from '../../utils/format';
import { CopyButton } from '../common/CopyButton';
import { ExternalPrReviewActions } from '../common/ExternalPrReviewActions';
import { hasBlockingModalOver } from '../common/overlayStack';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { Badge, StatusDot, type StatusDotTone } from '../ui/badge';
import { TONE_TEXT_CLASS } from '../ui/tone';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { Dialog, DialogBody, DialogHeader } from '../ui/dialog';
import { EmptyState } from '../ui/empty-state';
import { Select } from '../ui/listbox';
import { Notice } from '../ui/notice';
import { PageHeader } from '../ui/page-header';
import { SegmentedControl } from '../ui/segmented-control';
import { Switch } from '../ui/switch';
import { Tooltip } from '../ui/tooltip';
import { MorningDigestModal } from './MorningDigestModal';
import { PatrolModal } from './PatrolModal';
import { settingsHeadingClass, settingsToolbarClass, settingsToolbarEndClass } from '../settings/settingsStyles';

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

const OUTCOME_LABEL_KEYS: Record<PatrolOutcome, TranslationKey> = {
  quiet: 'patrols.outcome.quiet',
  triggered: 'patrols.outcome.triggered',
  error: 'patrols.outcome.error',
  skipped: 'patrols.outcome.skipped',
};

/** 列表里的短标签；tone 和完整说明（getPatrolOutcomeMeta）同出 getPatrolOutcomeTone。 */
function getOutcomeDisplay(
  outcome: PatrolOutcome | string | undefined,
  t: TranslateFn,
  fallbackLabel: string,
): { label: string; tone: StatusDotTone } {
  const key = outcome ? OUTCOME_LABEL_KEYS[outcome as PatrolOutcome] : undefined;
  return { label: key ? t(key) : fallbackLabel, tone: getPatrolOutcomeTone(outcome) };
}

const getRunOutcomeDisplay = (outcome: PatrolOutcome | string | undefined, t: TranslateFn) =>
  getOutcomeDisplay(outcome, t, outcome || t('patrols.outcome.unknown'));


function formatCompactHash(hash: string): string {
  if (hash.length <= 18) return hash;
  return `${hash.slice(0, 8)}…${hash.slice(-8)}`;
}

function formatPercent(value: number): string {
  return Number.isInteger(value) ? `${value}%` : `${value.toFixed(1)}%`;
}

/**
 * Formats a patrol run timestamp with explicit seconds and timezone abbreviation
 * so runs occurring within the same minute are unambiguously distinguishable.
 */
export function formatExactPatrolTimestamp(
  iso: string,
  locale: Locale,
  timeZone?: string,
): string {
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
      hour12: false,
      timeZoneName: 'short',
      ...(timeZone ? { timeZone } : {}),
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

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
  const handoffs = useAppStore((s) => s.handoffs);
  const recentPatrolRuns = useAppStore((s) => s.recentPatrolRuns);
  const patrolStats24h = useAppStore((s) => s.patrolStats24h);
  const supportsDryRun = useAppStore(supportsPatrolDryRun);
  const updatePatrol = useAppStore((s) => s.updatePatrol);
  const deletePatrol = useAppStore((s) => s.deletePatrol);
  const runPatrolNow = useAppStore((s) => s.runPatrolNow);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const openBoardWithFilters = useAppStore((s) => s.openBoardWithFilters);
  const setSelectedTaskId = useAppStore((s) => s.setSelectedTaskId);
  const jumpToPane = useAppStore((s) => s.jumpToPane);
  const pushToast = useAppStore((s) => s.pushToast);
  const explicitPatrolsFocusSeq = useAppStore((s) => s.explicitPatrolsFocusSeq);

  const [localModalOpen, setLocalModalOpen] = useState(false);
  const [digestModalOpen, setDigestModalOpen] = useState(false);
  const [editingPatrol, setEditingPatrol] = useState<PatrolConfig | null>(null);
  const [preview, setPreview] = useState<PatrolPreview | null>(null);
  const [pendingActions, setPendingActions] = useState<ReadonlySet<string>>(() => new Set());
  const viewRef = useRef<HTMLDivElement>(null);
  const newPatrolRef = useRef<HTMLButtonElement>(null);
  // 运行详情、试跑结果打开时焦点落在关闭键：两者都是只读内容，先给用户一个能直接关掉的落点
  const inspectorCloseRef = useRef<HTMLButtonElement>(null);
  const previewCloseRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (explicitPatrolsFocusSeq <= 0 || explicitPatrolsFocusSeq <= lastFocusedPatrolsSeq) return;
    lastFocusedPatrolsSeq = explicitPatrolsFocusSeq;
    // 巡检页在设置浮层里：所在的浮层不算挡住，浮层里再打开的弹窗才算
    const view = viewRef.current;
    if (hasBlockingModalOver(view)) return;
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
    for (const run of recentPatrolRuns) {
      const finished = Date.parse(run.finishedAt || run.startedAt);
      if (!(finished >= start && finished <= now)) continue;
      if (run.triggeredHandoffId) wakeCount += 1;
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
      quietRatePct: evaluatedRuns > 0 ? Math.round((quietRuns / evaluatedRuns) * 1000) / 10 : null,
    };
  }, [patrolStats24h, recentPatrolRuns]);

  const patrolById = useMemo(
    () => new Map(patrols.map((p) => [p.id, p])),
    [patrols],
  );
  const taskById = useMemo(
    () => new Map(tasks.map((item) => [item.id, item])),
    [tasks],
  );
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
      // 巡检是设置里的页签：滚动和内边距由设置的内容区提供，这里不再套一层
      className="focus-ring-inset min-w-0"
    >
      <div className="@container w-full min-w-0 space-y-4">
        <PageHeader title={t('patrols.header.title')} subtitle={t('patrols.header.subtitle')} />

        <div className={settingsToolbarClass}>
          <div className={settingsToolbarEndClass}>
            {patrolInboxCount > 0 && (
              <Button
                variant="secondary"
                size="lg"
                data-testid="patrols-inbox-findings-link"
                onClick={() => openBoardWithFilters({ source: 'patrol', status: 'inbox' })}
                title={t('patrols.header.inboxFindingsTitle')}
              >
                <StatusDot tone="warn" />
                <span className="tabular-nums">
                  {t('patrols.header.inboxFindings', { count: patrolInboxCount })}
                </span>
                <ArrowUpRightIcon />
              </Button>
            )}
            <Button
              variant="secondary"
              size="lg"
              data-testid="patrols-digest-button"
              onClick={() => setDigestModalOpen(true)}
              title={t('patrols.header.morningDigestTitle')}
            >
              <FileIcon />
              <span>{t('patrols.header.morningDigest')}</span>
            </Button>
            {hasPatrols && (
              <Button
                variant="tinted"
                size="lg"
                data-testid="new-patrol-button"
                ref={newPatrolRef}
                onClick={openNewPatrol}
              >
                <AddIcon />
                <span>{t('patrols.header.newPatrol')}</span>
              </Button>
            )}
          </div>
        </div>

        {/* 近 24 小时的巡检统计：有巡检或有运行记录后出现；后台给出统计时用它，旧版后台按已加载的记录估算 */}
        {(hasPatrols || hasPatrolRuns) && (
          <section data-testid="patrol-roi-strip" aria-labelledby="patrol-stats-heading" className="space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h2 id="patrol-stats-heading" className={settingsHeadingClass}>
                {t('patrols.stats.window')}
              </h2>
              <p className="text-12 text-[var(--text-muted)]">
                {t('patrols.stats.quietRate')}{' '}
                <span data-testid="patrol-quiet-rate-value" className="tabular-nums">
                  {stats.quietRatePct === null ? '—' : formatPercent(stats.quietRatePct)}
                </span>
                {!patrolStats24h && hasPatrolRuns && <> · {t('patrols.stats.fromLoadedRuns')}</>}
              </p>
            </div>
            <Card padding="none">
              {/* 格子之间的分隔线：网格底色取描边色，格子各自铺卡片底，1px 间隙露出来就是线；两行两列和一行四列都适用 */}
              <dl className="grid grid-cols-2 gap-px bg-[var(--border-subtle)] @[32rem]:grid-cols-4">
                {([
                  ['triggered', 'patrols.stats.triggered', stats.triggeredRuns],
                  ['wakes', 'patrols.stats.agentWakes', stats.wakeCount],
                  ['errors', 'patrols.stats.errors', stats.errorRuns],
                  ['enabled', 'patrols.stats.activePatrols', patrols.reduce((count, patrol) => count + Number(patrol.enabled), 0)],
                ] as const).map(([key, label, value]) => {
                  // 只有异常数是状态：大于 0 时用 danger 文字色
                  const tone = key === 'errors' && value > 0 ? 'danger' : undefined;
                  return (
                    <div key={key} className="min-w-0 bg-[var(--bg-surface)] px-3 py-3">
                      <dt className="text-12 font-medium text-[var(--text-secondary)]">{t(label)}</dt>
                      <dd
                        data-testid={`patrol-stat-${key}`}
                        data-tone={tone}
                        className={`mt-1 text-16 font-semibold tabular-nums ${tone ? TONE_TEXT_CLASS[tone] : 'text-[var(--text-primary)]'}`}
                      >
                        {value}
                      </dd>
                    </div>
                  );
                })}
              </dl>
            </Card>
          </section>
        )}

        {/* Configured Patrols */}
        <section className="space-y-3">
          {hasPatrols && (
            <h2 className={settingsHeadingClass}>
              {t('patrols.configured.heading')}{' '}
              <span className="tabular-nums">({patrols.length})</span>
            </h2>
          )}
          {hasPatrols && !supportsDryRun && (
            // 卡片上的「试跑」键经 aria-describedby 指向这里；页面打开就在，不播报
            <Notice id="patrol-preview-unavailable" live="off">
              {t('patrols.preview.unavailable')}
            </Notice>
          )}

          {!hasPatrols ? (
            <EmptyState
              data-testid="patrols-empty-state"
              icon={<PatrolIcon />}
              title={t('patrols.configured.emptyTitle')}
              description={t('patrols.configured.emptyDesc')}
              action={
                <Button
                  variant="tinted"
                  size="lg"
                  ref={newPatrolRef}
                  data-testid="new-patrol-button"
                  onClick={openNewPatrol}
                >
                  <AddIcon />
                  <span>{t('patrols.configured.emptyCta')}</span>
                </Button>
              }
            />
          ) : (
            <div
              data-testid="patrols-grid"
              className={`grid gap-2 ${
                patrols.length <= 1
                  ? 'grid-cols-1'
                  : patrols.length === 2 || patrols.length === 4
                    ? 'grid-cols-1 @[25rem]:grid-cols-2'
                    : 'grid-cols-1 @[25rem]:grid-cols-2 xl:@[42rem]:grid-cols-3'
              }`}
            >
              {patrols.map((patrol) => {
                const outcomeDisplay = getOutcomeDisplay(patrol.lastOutcome, t, t('patrols.outcome.never'));
                const fullOutcomeMeta = getPatrolOutcomeMeta(patrol.lastOutcome, locale);
                const targetPane = patrol.wakePaneOnTrigger
                  ? panes.find((p) => p.id === patrol.targetPaneId) ?? panes.find((p) => p.role === 'advisor')
                  : undefined;
                const targetProbeText =
                  patrol.kind === 'git_status'
                    ? 'git status --porcelain'
                    : patrol.kind === 'http_poll' ? patrol.url : patrol.command || patrol.url;
                const kindLabel = getPatrolKindLabel(patrol.kind, locale);
                const isRunning = pendingActions.has(`run:${patrol.id}`);
                const isToggling = pendingActions.has(`toggle:${patrol.id}`);

                // 停用的巡检整体调淡、不画状态条；启用时异常、已触发在顶部画状态条
                const cardTone =
                  patrol.enabled && outcomeDisplay.tone !== 'neutral' && outcomeDisplay.tone !== 'ok'
                    ? outcomeDisplay.tone
                    : undefined;

                return (
                  <Card
                    key={patrol.id}
                    density="compact"
                    tone={cardTone}
                    data-testid={`patrol-item-${patrol.id}`}
                    className={`group flex flex-col justify-between gap-2 ${patrol.enabled ? '' : 'opacity-65'}`}
                  >
                    {/* Header: Name + muted human-readable kind + Switch */}
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                        <h3
                          title={patrol.name}
                          className="truncate text-13 font-semibold text-[var(--text-primary)]"
                        >
                          {patrol.name}
                        </h3>
                        <span className="shrink-0 text-12 text-[var(--text-muted)]">
                          {kindLabel}
                        </span>
                        {patrol.diffMode === 'new_lines' && (
                          <span className="shrink-0 text-12 font-medium text-[var(--text-secondary)]">
                            {t('patrols.card.newLinesOnly')}
                          </span>
                        )}
                      </div>

                      {isToggling && (
                        <span role="status" className="ml-auto text-12 text-[var(--text-muted)]">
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
                      <div className="flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-1">
                        <code
                          title={targetProbeText}
                          className="font-mono-code min-w-0 flex-1 truncate text-12 text-[var(--text-secondary)]"
                        >
                          {targetProbeText}
                        </code>
                        <CopyButton
                          text={targetProbeText}
                          title={t('patrols.card.copyProbeTitle')}
                          aria-label={t('patrols.card.copyProbeAria', { name: patrol.name })}
                          variant="secondary"
                          size="sm"
                          className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 data-[copied=true]:opacity-100"
                        />
                      </div>
                    )}

                    {/* 触发后做什么（建任务、唤醒哪个窗格，都不做时只告警）和上次有效触发的时间 */}
                    <div className="flex flex-wrap items-center gap-1.5 text-12">
                      {patrol.createTaskOnTrigger && <Badge>{t('patrols.card.createsTask')}</Badge>}
                      {targetPane && (
                        <Badge
                          as="button"
                          data-testid={`patrol-target-pane-${patrol.id}`}
                          onClick={() => jumpToPane(targetPane.id)}
                          title={t('patrols.card.jumpTargetPaneTitle', { name: targetPane.name })}
                          className="max-w-full"
                        >
                          <TerminalIcon className="size-3 shrink-0" aria-hidden="true" />
                          <span className="truncate">{t('patrols.card.wakesPane', { name: targetPane.name })}</span>
                        </Badge>
                      )}
                      {!patrol.createTaskOnTrigger && !targetPane && <Badge>{t('patrols.card.alertOnly')}</Badge>}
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
                      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-12">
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
                            patrol.enabled ? TONE_TEXT_CLASS[outcomeDisplay.tone] : 'text-[var(--text-muted)]'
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
                          <StatusDot tone={patrol.enabled ? outcomeDisplay.tone : 'neutral'} />
                          <span>{outcomeDisplay.label}</span>
                        </span>
                        {patrol.lastRunAt && (
                          <span className="tabular-nums text-12 text-[var(--text-faint)]">
                            {formatRelativeTime(patrol.lastRunAt, locale)}
                          </span>
                        )}
                      </div>

                      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
                        <Tooltip content={t('patrols.card.editTitle')}>
                          <Button
                            variant="secondary"
                            size="sm"
                            iconOnly
                            disabled={isToggling}
                            onClick={() => {
                              setEditingPatrol(patrol);
                              setLocalModalOpen(true);
                            }}
                            aria-label={t('patrols.card.editAria', { name: patrol.name })}
                            className="focus-visible:opacity-100 sm:opacity-55 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 sm:pointer-coarse:opacity-100"
                          >
                            <EditIcon />
                          </Button>
                        </Tooltip>
                        <Tooltip content={t('patrols.card.deleteTitle')}>
                          <Button
                            variant="danger"
                            size="sm"
                            iconOnly
                            data-testid={`patrol-delete-${patrol.id}`}
                            disabled={isToggling}
                            onClick={() => {
                              setDeleteError(null);
                              setPendingDeletePatrol(patrol);
                            }}
                            aria-label={t('patrols.card.deleteAria', { name: patrol.name })}
                            className="focus-visible:opacity-100 sm:opacity-55 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 sm:pointer-coarse:opacity-100"
                          >
                            <DeleteIcon />
                          </Button>
                        </Tooltip>
                        <Button
                          variant="secondary"
                          size="sm"
                          data-testid={`patrol-preview-${patrol.id}`}
                          aria-label={t('patrols.card.previewAria', { name: patrol.name })}
                          disabled={!supportsDryRun}
                          aria-describedby={supportsDryRun ? undefined : 'patrol-preview-unavailable'}
                          onClick={() => void handlePreview(patrol)}
                        >
                          {t('patrols.card.preview')}
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          data-testid={`patrol-run-${patrol.id}`}
                          disabled={isRunning}
                          onClick={() => void handleRunNow(patrol.id)}
                          className={patrol.enabled ? undefined : 'opacity-60'}
                        >
                          {isRunning ? (
                            <LoadingIcon className="animate-spin" />
                          ) : (
                            <PlayIcon />
                          )}
                          <span>
                            {isRunning ? t('patrols.card.running') : t('patrols.card.run')}
                          </span>
                        </Button>
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </section>

        {/* Scannable Run History Ledger (hidden until a patrol exists or runs exist) */}
        {(hasPatrols || hasPatrolRuns) && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className={settingsHeadingClass}>
              {t('patrols.runs.heading')}{' '}
              <span className="tabular-nums">
                (
                {filteredRuns.length !== recentPatrolRuns.length
                  ? `${filteredRuns.length}/${recentPatrolRuns.length}`
                  : recentPatrolRuns.length}
                )
              </span>
            </h2>

            {/* Inline Outcome Filter Pills + Patrol Filter Select (shown once runs exist) */}
            {hasPatrolRuns && (
              <div data-testid="patrol-runs-filters" className="flex flex-wrap items-center gap-2">
                <SegmentedControl
                  data-testid="patrol-runs-outcome-filter"
                  aria-label={t('patrols.runs.filterByOutcomeAria')}
                  value={outcomeFilter}
                  options={OUTCOME_FILTERS.map((filter) => ({ value: filter.id, label: t(filter.labelKey) }))}
                  onChange={setOutcomeFilter}
                />

                <Select
                  aria-label={t('patrols.runs.filterByPatrolAria')}
                  data-testid="patrol-runs-patrol-filter"
                  value={effectivePatrolFilter}
                  options={[
                    { value: 'all', label: t('patrols.runs.allPatrols') },
                    ...patrolFilterOptions.map((option) => ({ value: option.id, label: option.name })),
                  ]}
                  onChange={setPatrolFilter}
                  className="max-w-[min(100%,11.875rem)]"
                />

                {/* 默认只列已触发和异常的记录；静默、跳过的心跳打开后才列出，按结果筛选时不起作用 */}
                <div className="inline-flex items-center gap-2">
                  <Switch
                    id="patrol-runs-show-heartbeats"
                    size="sm"
                    data-testid="patrol-runs-show-heartbeats"
                    checked={showHeartbeats}
                    disabled={outcomeFilter !== 'all'}
                    onChange={setShowHeartbeats}
                  />
                  <label htmlFor="patrol-runs-show-heartbeats" className="text-12 text-[var(--text-secondary)] select-none">
                    {t('patrols.runs.showHeartbeats')}
                  </label>
                </div>
              </div>
            )}
          </div>

          <Card data-testid="patrol-runs-list" padding="none">
            {recentPatrolRuns.length === 0 ? (
              <EmptyState
                title={t(patrols.length ? 'patrols.runs.emptyNoRuns' : 'patrols.runs.emptyBeforeSetup')}
                className="px-4"
              />
            ) : filteredRuns.length === 0 && !hasActiveRunFilters ? (
              // 有记录但都是静默、跳过的心跳，默认不列出
              <EmptyState title={t('patrols.runs.onlyHeartbeats')} className="px-4" />
            ) : filteredRuns.length === 0 ? (
              <EmptyState
                kind="no-results"
                title={t('patrols.runs.emptyFiltered')}
                className="px-4"
                action={
                  <Button
                    variant="secondary"
                    size="md"
                    onClick={() => {
                      setOutcomeFilter('all');
                      setPatrolFilter('all');
                    }}
                  >
                    {t('patrols.runs.resetFilters')}
                  </Button>
                }
              />
            ) : (
              <div data-testid="patrol-runs-scroll" className="relative overflow-x-auto">
                <table className="w-full table-fixed text-left text-12 @[34rem]:table-auto">
                  <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 text-12 text-[var(--text-muted)]">
                    <tr>
                      <th className="hidden px-3 py-2 font-medium @[34rem]:table-cell">
                        {t('patrols.runs.colTime')}
                      </th>
                      <th className="px-3 py-2 font-medium @[34rem]:px-3">
                        {t('patrols.runs.colPatrol')}
                      </th>
                      <th className="w-[7.25rem] px-2 py-2 font-medium @[34rem]:w-auto @[34rem]:px-3">
                        {t('patrols.runs.colOutcome')}
                      </th>
                      <th className="hidden px-3 py-2 font-medium @[34rem]:table-cell">
                        {t('patrols.runs.colDuration')}
                      </th>
                      <th className="hidden px-3 py-2 font-medium @[34rem]:table-cell">
                        {t('patrols.runs.colOutput')}
                      </th>
                      {/* 窄屏是固定表格布局，列宽由这里定：触屏时按钮放大到 44，列宽跟着放到 60（44 加左右内边距 16） */}
                      <th className="relative w-10 py-2 pr-3 pl-1 pointer-coarse:w-15 @[34rem]:w-8">
                        <span className="sr-only">{t('patrols.runs.colInspect')}</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {filteredRuns.map((run, rowIndex) => {
                      const outcome = resolveRunOutcome(run);
                      const hasErrorDetail = Boolean(run.error);
                      const pill = getRunOutcomeDisplay(outcome, t);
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
                          <td className="hidden tabular-nums whitespace-nowrap px-3 py-2 text-12 text-[var(--text-muted)] @[34rem]:table-cell">
                            <time dateTime={runTimestamp} title={exactRunTime}>
                              {relativeRunTime}
                            </time>
                          </td>
                          <td className="min-w-0 px-3 py-3 font-medium text-[var(--text-primary)] @[34rem]:whitespace-nowrap @[34rem]:px-3 @[34rem]:py-2">
                            <div className="truncate">{patrolName}</div>
                            <div className="mt-0.5 flex items-center gap-1.5 text-12 font-normal text-[var(--text-muted)] @[34rem]:hidden">
                              <time dateTime={runTimestamp} title={exactRunTime} className="tabular-nums truncate">
                                {relativeRunTime}
                              </time>
                              {triggeredTask && typeof triggeredTask.seq === 'number' && (
                                <span className="font-mono-code tabular-nums shrink-0 text-[var(--text-secondary)]">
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
                          <td className="px-2 py-3 @[34rem]:whitespace-nowrap @[34rem]:px-3 @[34rem]:py-2">
                            {/* Unified outcome pill + readable dedup indicator (SHA-256 hash lives in Inspector) */}
                            <div className="inline-flex max-w-full flex-wrap items-center gap-1.5">
                              <Badge
                                tone={pill.tone}
                                title={run.error ?? fullOutcomeMeta.label}
                                className="max-w-full"
                              >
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
                              </Badge>
                              {isDedupMatch && (
                                // Badge 自带 inline-flex，窄容器里隐藏交给外层
                                <span className="hidden @[34rem]:inline-flex">
                                  <Badge
                                    tone="ok"
                                    data-testid={`patrol-run-dedup-${run.id}`}
                                    title={t('patrols.runs.dedupTooltip')}
                                  >
                                    {t('patrols.runs.dedupBadge')}
                                  </Badge>
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="font-mono-code hidden tabular-nums whitespace-nowrap px-3 py-2 text-12 text-[var(--text-muted)] @[34rem]:table-cell">
                            {formatDurationMs(run.durationMs)}
                          </td>
                          <td className="hidden max-w-md px-3 py-2 text-12 text-[var(--text-secondary)] @[34rem]:table-cell">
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
                                          setSelectedTaskId(triggeredTask.id);
                                          setActiveView('board');
                                        }}
                                        title={t('patrols.runs.openTaskTitle', {
                                          title: triggeredTask.title,
                                        })}
                                        className="focus-ring inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 font-medium text-[var(--accent-fg)] underline-offset-2 hover:underline"
                                      >
                                        <span className="tabular-nums">
                                          {typeof triggeredTask.seq === 'number'
                                            ? t('patrols.runs.openTask', { seq: triggeredTask.seq })
                                            : t('patrols.runs.openTaskFallback')}
                                        </span>
                                        <ArrowUpRightIcon className="size-3 shrink-0" aria-hidden="true" />
                                      </button>
                                    ) : (
                                      <Badge
                                        data-testid={`patrol-run-task-deleted-${run.id}`}
                                        title={t('patrols.runs.taskDeletedTitle', {
                                          id: run.triggeredTaskId,
                                        })}
                                      >
                                        {t('patrols.runs.taskDeleted')}
                                      </Badge>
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
                                      className="focus-ring inline-flex cursor-pointer items-center gap-1 rounded-sm px-1 font-medium text-[var(--text-secondary)] transition-colors duration-150 ease-[var(--ease)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                    >
                                      <TerminalIcon className="size-3 shrink-0" aria-hidden="true" />
                                      <span>→ {runTargetPane.name}</span>
                                    </button>
                                  )}
                                  {run.triggeredHandoffId && !runTargetPane && (
                                    <span className="text-[var(--text-muted)]">{t('patrols.runs.wakeTargetUnavailable')}</span>
                                  )}
                                </div>
                              )}
                              {hasOutput ? (
                                <div className="space-y-0.5">
                                  {run.error && (
                                    <div
                                      className="flex min-w-0 items-center gap-1 font-medium text-[var(--text-secondary)]"
                                      title={run.error}
                                    >
                                      {outcome !== 'skipped' && (
                                        <ErrorIcon aria-hidden="true" className="size-3 shrink-0 text-[var(--danger-fg)]" />
                                      )}
                                      <span className="truncate">{run.error}</span>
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
                          <td className="w-10 whitespace-nowrap py-2 pr-3 pl-1 text-right pointer-coarse:w-15 @[34rem]:w-8">
                            <Tooltip
                              content={
                                hasOutput
                                  ? t('patrols.runs.inspectOutputTitle')
                                  : t('patrols.runs.inspectDetailsTitle')
                              }
                            >
                              <Button
                                variant="secondary"
                                size="sm"
                                iconOnly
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
                                className={`focus-visible:opacity-100 ${
                                  hasOutput
                                    ? '@[34rem]:opacity-75 @[34rem]:group-hover:opacity-100'
                                    : '@[34rem]:opacity-40 @[34rem]:group-hover:opacity-75'
                                }`}
                              >
                                <ChevronRightIcon />
                              </Button>
                            </Tooltip>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </section>
        )}
      </div>

      {/* 试跑结果：只读，不写运行记录、不触发动作；焦点落在关闭键，关闭后回到卡片上的「试跑」 */}
      {preview && patrolById.has(preview.patrol.id) && (
        <Dialog
          open
          onClose={() => setPreview(null)}
          initialFocusRef={previewCloseRef}
          testId="patrol-preview-modal"
          ariaBusy={!preview.result && preview.error === undefined}
        >
          <DialogHeader
            description={preview.patrol.name}
            closeRef={previewCloseRef}
            closeTestId="patrol-preview-close"
          >
            {t('patrols.preview.title')}
          </DialogHeader>
          <DialogBody>
            {preview.result ? (
              <>
                <div role="status" className="space-y-1">
                  <p className="font-medium text-[var(--text-primary)]">
                    {t(preview.result.wouldTrigger ? 'patrols.preview.wouldTrigger' : 'patrols.preview.noTrigger')}
                  </p>
                  <p>
                    {t(preview.patrol.diffMode === 'new_lines' && preview.result.outcome === 'quiet' && preview.result.reason === 'unchanged_output'
                      ? 'patrols.preview.noNewLines'
                      : PREVIEW_REASONS[preview.result.reason])}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-12 tabular-nums text-[var(--text-muted)]">
                  <time dateTime={preview.result.checkedAt}>
                    {formatExactPatrolTimestamp(preview.result.checkedAt, locale)}
                  </time>
                  <span>{t('patrols.preview.duration', { duration: formatDurationMs(preview.result.durationMs) })}</span>
                  {preview.result.exitCode !== null && <span>{getRunCodeLabel(preview.result, preview.patrol, t)}</span>}
                </div>
                {preview.result.error && (
                  <Notice tone="danger">
                    <span className="wrap-anywhere">{preview.result.error}</span>
                  </Notice>
                )}
                {preview.result.outputSnippet && preview.result.outputSnippet !== preview.result.error && (
                  <pre
                    data-testid="patrol-preview-output"
                    className="font-mono-code whitespace-pre-wrap wrap-anywhere rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 text-12 text-[var(--text-primary)]"
                  >
                    {preview.result.outputSnippet}
                  </pre>
                )}
              </>
            ) : preview.error !== undefined ? (
              <Notice tone="danger">
                <span className="wrap-anywhere">{t('patrols.preview.failed', { error: preview.error })}</span>
              </Notice>
            ) : (
              <p role="status">{t('patrols.preview.running')}</p>
            )}
          </DialogBody>
        </Dialog>
      )}

      {/* Refined Output Inspector Modal */}
      {selectedRun &&
        (() => {
          const outcome = resolveRunOutcome(selectedRun);
          const pill = getRunOutcomeDisplay(outcome, t);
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
            <Dialog
              open
              size="lg"
              onClose={() => setSelectedRun(null)}
              initialFocusRef={inspectorCloseRef}
              testId="patrol-output-modal"
              ariaLabel={t('patrols.inspector.dialogAria')}
            >
              <DialogHeader closeRef={inspectorCloseRef}>{patrolName}</DialogHeader>
              <DialogBody>
                {/* 结果与完成时间 */}
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <Badge tone={pill.tone}>
                    <span>{pill.label}</span>
                    {outcome === 'error' && typeof selectedRun.exitCode === 'number' && (
                      <span className="font-mono-code tabular-nums">
                        · {getRunCodeLabel(selectedRun, patrolConfig, t)}
                      </span>
                    )}
                  </Badge>
                  {(() => {
                    const finishedIso = selectedRun.finishedAt || selectedRun.startedAt;
                    const exactFinishedAt = formatExactPatrolTimestamp(finishedIso, locale);
                    const relativeFinishedAt = formatRelativeTime(finishedIso, locale);
                    return (
                      <div
                        data-testid="patrol-output-finished-at"
                        className="tabular-nums flex flex-wrap items-center gap-x-1.5 text-12 text-[var(--text-muted)]"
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

                {/* Single compact mono meta strip */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-12">
                  <div className="font-mono-code tabular-nums flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[var(--text-secondary)]">
                    <span
                      className={
                        outcome === 'error'
                          ? 'font-medium text-[var(--danger-fg)]'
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
                      <span className="font-sans">
                        <Badge tone="ok" title={t('patrols.inspector.dedupMatchTooltip')}>
                          {t('patrols.runs.dedupBadge')}
                        </Badge>
                      </span>
                    )}
                  </div>

                  {selectedRun.outputHash && (
                    <CopyButton
                      text={selectedRun.outputHash}
                      label={t('patrols.inspector.copyHash')}
                      title={t('patrols.inspector.copyHashTitle')}
                      aria-label={t('patrols.inspector.copyHashTitle')}
                      variant="secondary"
                      size="sm"
                    />
                  )}
                </div>

                {/* Unified Terminal-Styled Frame combining Error header + stderr/stdout */}
                <div className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-terminal)]">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
                    <div className="flex items-center gap-1.5 text-12 font-medium text-[var(--text-secondary)]">
                      {selectedRun.error && !skipped ? (
                        <StatusDot tone="danger" />
                      ) : (
                        <TerminalIcon className="size-3.5 text-[var(--text-muted)]" />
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
                          <Button
                            variant="tinted"
                            size="sm"
                            data-testid="patrol-inspector-open-task"
                            onClick={() => {
                              setSelectedRun(null);
                              setSelectedTaskId(inspectorTriggeredTask.id);
                              setActiveView('board');
                            }}
                            title={t('patrols.runs.openTaskTitle', {
                              title: inspectorTriggeredTask.title,
                            })}
                          >
                            <span className="tabular-nums">
                              {typeof inspectorTriggeredTask.seq === 'number'
                                ? t('patrols.runs.openTask', { seq: inspectorTriggeredTask.seq })
                                : t('patrols.runs.openTaskFallback')}
                            </span>
                            <ArrowUpRightIcon aria-hidden="true" />
                          </Button>
                        ) : (
                          <Badge
                            data-testid="patrol-inspector-task-deleted"
                            title={t('patrols.runs.taskDeletedTitle', {
                              id: selectedRun.triggeredTaskId,
                            })}
                          >
                            {t('patrols.runs.taskDeleted')}
                          </Badge>
                        ))}
                      {inspectorTargetPane && (
                        <Button
                          variant="secondary"
                          size="sm"
                          data-testid="patrol-inspector-jump-pane"
                          onClick={() => {
                            setSelectedRun(null);
                            jumpToPane(inspectorTargetPane.id);
                          }}
                          title={t('patrols.card.jumpTargetPaneTitle', {
                            name: inspectorTargetPane.name,
                          })}
                        >
                          <TerminalIcon aria-hidden="true" />
                          <span>{t('patrols.inspector.jumpPane', { name: inspectorTargetPane.name })}</span>
                        </Button>
                      )}
                      {selectedRun.triggeredHandoffId && !inspectorTargetPane && (
                        <span className="text-12 text-[var(--text-muted)]">{t('patrols.runs.wakeTargetUnavailable')}</span>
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
                        size="sm"
                        onCopied={() =>
                          pushToast({
                            title: t('patrols.inspector.copiedOutputToast'),
                            tone: 'info',
                          })
                        }
                      />
                      {patrolExists && (
                        <Button
                          variant="secondary"
                          size="sm"
                          data-testid="patrol-output-rerun"
                          disabled={isRerunning}
                          onClick={() => void handleRunNow(selectedRun.patrolId, selectedRun.id)}
                        >
                          {isRerunning ? <LoadingIcon className="animate-spin" /> : <RetryIcon />}
                          <span>
                            {isRerunning
                              ? t('patrols.card.running')
                              : t('patrols.inspector.runAgain')}
                          </span>
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="max-h-[55vh] overflow-auto">
                    {selectedRun.error && (
                      <div className="px-3 py-3 text-[var(--text-secondary)]">
                        <div className="flex items-center gap-1.5 text-12 font-semibold text-[var(--text-primary)]">
                          {!skipped && <ErrorIcon aria-hidden="true" className="size-3.5 shrink-0 text-[var(--danger-fg)]" />}
                          {reasonLabel}
                        </div>
                        <pre
                          data-testid={isDuplicateErrorSnippet ? 'patrol-output-content' : undefined}
                          className="font-mono-code mt-1 whitespace-pre-wrap break-words text-12"
                        >
                          {selectedRun.error}
                        </pre>
                      </div>
                    )}
                    {!isDuplicateErrorSnippet && (!skipped || selectedRun.outputSnippet) && (
                      <pre
                        data-testid="patrol-output-content"
                        className={`font-mono-code whitespace-pre-wrap break-words px-3 py-3 text-12 ${
                          selectedRun.outputSnippet ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                        }`}
                      >
                        {selectedRun.outputSnippet || t('patrols.inspector.noOutputRecorded')}
                      </pre>
                    )}
                  </div>
                </div>
              </DialogBody>
            </Dialog>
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
        onOpenTask={(taskId) => {
          setSelectedTaskId(taskId);
          setActiveView('board');
        }}
      />

      <ConfirmDialog
        destructive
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
