import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  FileText,
  Loader2,
  RotateCw,
  Send,
  X,
} from 'lucide-react';
import {
  DEFAULT_DIGEST_SINCE_HOURS,
  type SendWorkspaceDigestResponse,
  type WorkspaceConfig,
  type WorkspaceDigest,
} from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { CopyButton } from '../common/CopyButton';
import { ModalShell } from '../common/ModalShell';

const DIGEST_WINDOW_OPTIONS = [6, 12, 24, 72] as const;

interface MorningDigestModalProps {
  open: boolean;
  workspace: WorkspaceConfig;
  onClose: () => void;
  onOpenTask?: (taskId: string) => void;
}

export function MorningDigestModal({
  open,
  workspace,
  onClose,
  onOpenTask,
}: MorningDigestModalProps) {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);

  const [sinceHours, setSinceHours] = useState<number>(DEFAULT_DIGEST_SINCE_HOURS);
  const [digest, setDigest] = useState<WorkspaceDigest | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [lastSendResult, setLastSendResult] = useState<SendWorkspaceDigestResponse | null>(null);
  const reqIdRef = useRef(0);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const fetchDigest = useCallback(
    async (hours: number) => {
      const reqId = ++reqIdRef.current;
      setLoading(true);
      setLoadError(null);
      try {
        const res = await apiClient.getWorkspaceDigest(workspace.id, hours);
        if (reqIdRef.current !== reqId) return;
        setDigest(res.digest);
      } catch (err) {
        if (reqIdRef.current !== reqId) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (reqIdRef.current === reqId) {
          setLoading(false);
        }
      }
    },
    [workspace.id],
  );

  useEffect(() => {
    if (!open) {
      reqIdRef.current += 1;
      setSending(false);
      return;
    }
    setLastSendResult(null);
    void fetchDigest(sinceHours);
    return () => {
      reqIdRef.current += 1;
    };
  }, [open, sinceHours, fetchDigest]);

  const handleSendWebhook = async () => {
    if (!digest || sending || digest.enabledWebhookCount <= 0) return;
    setSending(true);
    setLastSendResult(null);
    try {
      const res = await apiClient.sendWorkspaceDigest(workspace.id, { sinceHours });
      setDigest(res.digest);
      setLastSendResult(res);
      if (res.ok) {
        pushToast({
          title: t('patrols.digest.sentToast', {
            succeeded: res.succeeded,
            attempted: res.attempted,
          }),
          tone: 'success',
        });
      } else {
        pushToast({
          title: t('patrols.digest.sendPartialToast', {
            succeeded: res.succeeded,
            attempted: res.attempted,
          }),
          tone: 'warning',
        });
      }
    } catch (err) {
      pushToast({
        title: t('patrols.digest.sendFailedToast'),
        description: err instanceof Error ? err.message : String(err),
        tone: 'error',
      });
    } finally {
      setSending(false);
    }
  };

  if (!open) return null;

  return (
    <ModalShell
      open
      onClose={onClose}
      closeDisabled={sending}
      initialFocusRef={closeButtonRef}
      testId="morning-digest-modal"
      ariaLabelledBy="morning-digest-title"
      backdropClassName="z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      panelClassName="@container flex max-h-[min(90dvh,calc(100dvh-2rem))] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl"
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div className="min-w-0">
          <h3
            id="morning-digest-title"
            className="flex items-center gap-2 text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]"
          >
            <FileText className="h-4 w-4 shrink-0 text-[var(--accent-fg)]" />
            <span>{t('patrols.digest.title')}</span>
          </h3>
          <p className="mt-0.5 truncate text-[0.6875rem] text-[var(--text-muted)]">
            {t('patrols.digest.subtitle', { workspace: workspace.name, hours: sinceHours })}
          </p>
        </div>
        <button
          ref={closeButtonRef}
          type="button"
          data-testid="digest-close-button"
          disabled={sending}
          onClick={onClose}
          aria-label={t('patrols.digest.closeAria')}
          className="focus-ring shrink-0 cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Controls: Time Window + Refresh + Copy + Optional Webhook Push */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-5 py-2.5">
        <div
          role="group"
          aria-label={t('patrols.digest.windowLabel')}
          className="flex flex-wrap items-center gap-1"
        >
          {DIGEST_WINDOW_OPTIONS.map((hours) => {
            const active = sinceHours === hours;
            return (
              <button
                key={hours}
                type="button"
                data-testid={`digest-window-${hours}h`}
                aria-pressed={active}
                disabled={loading || sending}
                onClick={() => setSinceHours(hours)}
                className={`focus-ring font-mono-code tabular-nums cursor-pointer rounded-md border px-2 py-0.5 text-[0.6875rem] font-medium transition disabled:opacity-50 ${
                  active
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:border-[var(--border-default)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                }`}
              >
                {t('patrols.digest.windowHours', { hours })}
              </button>
            );
          })}
          <button
            type="button"
            data-testid="digest-refresh-button"
            disabled={loading || sending}
            onClick={() => void fetchDigest(sinceHours)}
            title={t('patrols.digest.refresh')}
            aria-label={t('patrols.digest.refresh')}
            className="focus-ring ml-1 inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 text-[0.6875rem] text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RotateCw className={`h-3 w-3 ${loading ? 'animate-spin motion-reduce:animate-none' : ''}`} />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <CopyButton
            data-testid="digest-copy-button"
            text={digest?.markdown ?? ''}
            label={t('patrols.digest.copyMarkdown')}
            size="xs"
            variant="secondary"
            disabled={!digest || loading}
            onCopied={() => pushToast({ title: t('patrols.digest.copiedToast'), tone: 'success' })}
            onCopyFailed={() =>
              pushToast({ title: t('patrols.digest.copyFailedToast'), tone: 'error' })
            }
          />
          {digest && digest.enabledWebhookCount > 0 && (
            <button
              type="button"
              data-testid="digest-send-webhook-button"
              disabled={sending || loading}
              onClick={() => void handleSendWebhook()}
              className="focus-ring inline-flex h-6 cursor-pointer items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 text-[0.6875rem] font-medium text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {sending ? (
                <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
              ) : (
                <Send className="h-3 w-3" />
              )}
              <span>
                {sending
                  ? t('patrols.digest.sendingWebhook')
                  : t('patrols.digest.sendWebhook', { count: digest.enabledWebhookCount })}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-5">
        {loadError && (
          <div
            role="alert"
            data-testid="digest-error"
            className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{t('patrols.digest.loadFailed', { error: loadError })}</span>
          </div>
        )}

        {loading && !digest && (
          <div
            data-testid="digest-loading"
            className="flex items-center justify-center gap-2 py-8 text-xs text-[var(--text-muted)]"
          >
            <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
            <span>{t('patrols.digest.loading')}</span>
          </div>
        )}

        {digest && (
          <>
            {lastSendResult && (
              <div
                data-testid="digest-send-status"
                className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
                  lastSendResult.ok
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                    : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                }`}
              >
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {lastSendResult.ok
                    ? t('patrols.digest.sentToast', {
                        succeeded: lastSendResult.succeeded,
                        attempted: lastSendResult.attempted,
                      })
                    : t('patrols.digest.sendPartialToast', {
                        succeeded: lastSendResult.succeeded,
                        attempted: lastSendResult.attempted,
                      })}
                </span>
              </div>
            )}

            {/* 4-Stat Compact Summary Strip */}
            <div
              data-testid="digest-stats-strip"
              className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--border-subtle)] @[28rem]:grid-cols-4"
            >
              <div className="bg-[var(--bg-app)] px-3 py-2.5">
                <div className="text-[0.65625rem] font-medium text-[var(--text-muted)]">
                  {t('patrols.digest.statMerged')}
                </div>
                <div
                  data-testid="digest-stat-merged"
                  className="mt-1 tabular-nums text-base font-semibold text-emerald-600 dark:text-emerald-400"
                >
                  {digest.mergedCount}
                </div>
              </div>

              <div className="bg-[var(--bg-app)] px-3 py-2.5">
                <div className="text-[0.65625rem] font-medium text-[var(--text-muted)]">
                  {t('patrols.digest.statRework')}
                </div>
                <div
                  data-testid="digest-stat-rework"
                  className="mt-1 tabular-nums text-base font-semibold text-[var(--text-primary)]"
                >
                  {digest.reviews.changesRequestedCount}
                </div>
                <div className="tabular-nums text-[0.625rem] text-[var(--text-muted)]">
                  {t('patrols.digest.statReworkDetail', {
                    rounds: digest.reviews.reworkRounds,
                    approved: digest.reviews.approvedCount,
                  })}
                </div>
              </div>

              <div className="bg-[var(--bg-app)] px-3 py-2.5">
                <div className="text-[0.65625rem] font-medium text-[var(--text-muted)]">
                  {t('patrols.digest.statReady')}
                </div>
                <div
                  data-testid="digest-stat-ready"
                  className={`mt-1 tabular-nums text-base font-semibold ${
                    digest.readyCount > 0
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-[var(--text-primary)]'
                  }`}
                >
                  {digest.readyCount}
                </div>
              </div>

              <div className="bg-[var(--bg-app)] px-3 py-2.5">
                <div className="text-[0.65625rem] font-medium text-[var(--text-muted)]">
                  {t('patrols.digest.statPatrols')}
                </div>
                <div
                  data-testid="digest-stat-patrols"
                  className="mt-1 tabular-nums text-base font-semibold text-[var(--text-primary)]"
                >
                  {digest.patrols.totalRuns}
                </div>
                <div className="tabular-nums text-[0.625rem] text-[var(--text-muted)]">
                  {t('patrols.digest.statPatrolsDetail', {
                    quiet: digest.patrols.zeroTokenSkippedRuns,
                    total: digest.patrols.totalRuns,
                    deduped: digest.patrols.dedupedRuns,
                    wakes: digest.patrols.wakeCount,
                    attempts: digest.patrols.wakeAttempts ?? digest.patrols.wakeCount,
                  })}
                </div>
              </div>
            </div>

            {/* Ready for Merge Gate */}
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                {t('patrols.digest.sectionReady', { count: digest.readyCount })}
              </div>
              {digest.readyTasks.length === 0 ? (
                <p className="text-xs text-[var(--text-muted)]">{t('patrols.digest.emptyReady')}</p>
              ) : (
                <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]">
                  {digest.readyTasks.map((task) => (
                    <li
                      key={task.id}
                      className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <span className="font-mono-code mr-1.5 text-[0.6875rem] text-[var(--text-muted)]">
                          {task.seq !== undefined ? `#${task.seq}` : task.id}
                        </span>
                        <span className="font-medium text-[var(--text-primary)]">{task.title}</span>
                        {task.reviewedSha && (
                          <span className="font-mono-code ml-1.5 text-[0.65625rem] text-[var(--text-muted)]">
                            {task.reviewedSha.slice(0, 8)}
                          </span>
                        )}
                      </div>
                      {onOpenTask && (
                        <button
                          type="button"
                          onClick={() => {
                            onOpenTask(task.id);
                            onClose();
                          }}
                          className="focus-ring inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          <span>{t('patrols.digest.openTask')}</span>
                          <ArrowUpRight className="h-3 w-3" />
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                {t('patrols.digest.sectionMerged', {
                  count: digest.mergedCount - (digest.externalMergedCount ?? 0), external: digest.externalMergedCount ?? 0,
                })}
              </div>
              {digest.mergedTasks.length === 0 ? (
                <p className="text-xs text-[var(--text-muted)]">{t('patrols.digest.emptyMerged')}</p>
              ) : (
                <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]">
                  {digest.mergedTasks.map((task) => (
                    <li key={task.id} className="px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono-code text-[0.6875rem] text-emerald-600 dark:text-emerald-400">
                          {task.seq !== undefined ? `#${task.seq}` : task.id}
                        </span>
                        <span className="font-medium text-[var(--text-primary)]">{task.title}</span>
                        {task.source === 'external_pr' && <span className="text-[var(--text-muted)]">PR</span>}
                        {task.mergedSha && (
                          <code className="font-mono-code text-[0.65625rem] text-[var(--text-muted)]">
                            {task.mergedSha.slice(0, 8)}
                          </code>
                        )}
                      </div>
                      {task.conclusion && (
                        <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                          {task.conclusion}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* Unacknowledged Alerts */}
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                {t('patrols.digest.sectionAlerts', { count: digest.unacknowledgedAlertCount })}
              </div>
              {digest.unacknowledgedAlerts.length === 0 ? (
                <p className="text-xs text-[var(--text-muted)]">{t('patrols.digest.emptyAlerts')}</p>
              ) : (
                <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]">
                  {digest.unacknowledgedAlerts.map((alert) => (
                    <li key={alert.id} className="px-3 py-2 text-xs">
                      <div className="flex items-center gap-1.5">
                        <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1 py-0.5 text-[0.5625rem] font-semibold uppercase text-amber-700 dark:text-amber-300">
                          {alert.severity}
                        </span>
                        <span className="font-medium text-[var(--text-primary)]">{alert.title}</span>
                      </div>
                      {alert.message && (
                        <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                          {alert.message}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* Markdown Preview */}
            <div className="space-y-1.5">
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                {t('patrols.digest.sectionMarkdown')}
              </div>
              <pre
                data-testid="digest-markdown-preview"
                className="font-mono-code max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 text-[0.6875rem] leading-relaxed text-[var(--text-secondary)]"
              >
                {digest.markdown}
              </pre>
            </div>
          </>
        )}
      </div>
    </ModalShell>
  );
}
