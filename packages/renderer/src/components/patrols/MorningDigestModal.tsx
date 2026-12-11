import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRightIcon,
  FileIcon,
  LoadingIcon,
  RetryIcon,
  SendIcon,
} from '../ui/icons';
import {
  DEFAULT_DIGEST_SINCE_HOURS,
  type SendWorkspaceDigestResponse,
  type WorkspaceConfig,
  type WorkspaceDigest,
} from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { ALERT_SEVERITY_TONE } from '../../utils/format';
import { CopyButton } from '../common/CopyButton';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Dialog, DialogBody, DialogHeader } from '../ui/dialog';
import { Notice } from '../ui/notice';
import { SectionLabel } from '../ui/page-header';
import { SegmentedControl } from '../ui/segmented-control';
import { Spinner } from '../ui/spinner';
import { Tooltip } from '../ui/tooltip';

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
  // 打开时焦点落在关闭键：摘要是只读内容，先给用户一个能直接关掉的落点
  const closeRef = useRef<HTMLButtonElement>(null);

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
    <Dialog
      open
      size="lg"
      onClose={onClose}
      closeDisabled={sending}
      initialFocusRef={closeRef}
      testId="morning-digest-modal"
    >
      <DialogHeader
        closeRef={closeRef}
        icon={<FileIcon aria-hidden="true" className="size-4 shrink-0 text-[var(--text-muted)]" />}
      >
        {t('patrols.digest.title')}
      </DialogHeader>

      {/* Controls: Time Window + Refresh + Copy + Optional Webhook Push */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-y border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-5 py-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <SegmentedControl
            data-testid="digest-window"
            aria-label={t('patrols.digest.windowLabel')}
            disabled={loading || sending}
            value={String(sinceHours)}
            options={DIGEST_WINDOW_OPTIONS.map((hours) => ({
              value: String(hours),
              label: t('patrols.digest.windowHours', { hours }),
            }))}
            onChange={(hours) => setSinceHours(Number(hours))}
          />
          <Tooltip content={t('patrols.digest.refresh')}>
            <Button
              variant="secondary"
              size="sm"
              iconOnly
              data-testid="digest-refresh-button"
              disabled={loading || sending}
              onClick={() => void fetchDigest(sinceHours)}
              aria-label={t('patrols.digest.refresh')}
            >
              {loading ? <LoadingIcon className="animate-spin" /> : <RetryIcon />}
            </Button>
          </Tooltip>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <CopyButton
            data-testid="digest-copy-button"
            text={digest?.markdown ?? ''}
            label={t('patrols.digest.copyMarkdown')}
            size="sm"
            variant="secondary"
            disabled={!digest || loading}
            onCopied={() => pushToast({ title: t('patrols.digest.copiedToast'), tone: 'success' })}
            onCopyFailed={() =>
              pushToast({ title: t('patrols.digest.copyFailedToast'), tone: 'error' })
            }
          />
          {digest && digest.enabledWebhookCount > 0 && (
            <Button
              variant="tinted"
              size="sm"
              data-testid="digest-send-webhook-button"
              disabled={sending || loading}
              onClick={() => void handleSendWebhook()}
            >
              {sending ? <LoadingIcon className="animate-spin" /> : <SendIcon />}
              <span>
                {sending
                  ? t('patrols.digest.sendingWebhook')
                  : t('patrols.digest.sendWebhook', { count: digest.enabledWebhookCount })}
              </span>
            </Button>
          )}
        </div>
      </div>

      <DialogBody>
        {/* 统计条按弹窗宽度切换两列、四列 */}
        <div className="@container flex min-w-0 flex-col gap-3">
          <p className="truncate text-12 text-[var(--text-muted)]">
            {t('patrols.digest.subtitle', { workspace: workspace.name, hours: sinceHours })}
          </p>

          {loadError && (
            <Notice tone="danger" data-testid="digest-error">
              {t('patrols.digest.loadFailed', { error: loadError })}
            </Notice>
          )}

          {loading && !digest && (
            <div
              data-testid="digest-loading"
              className="flex items-center justify-center gap-2 py-8 text-12 text-[var(--text-muted)]"
            >
              <Spinner size={16} label={t('patrols.digest.loading')} />
              <span aria-hidden="true">{t('patrols.digest.loading')}</span>
            </div>
          )}

          {digest && (
            <>
              {lastSendResult && (
                <Notice tone={lastSendResult.ok ? 'ok' : 'warn'} data-testid="digest-send-status">
                  {lastSendResult.ok
                    ? t('patrols.digest.sentToast', {
                        succeeded: lastSendResult.succeeded,
                        attempted: lastSendResult.attempted,
                      })
                    : t('patrols.digest.sendPartialToast', {
                        succeeded: lastSendResult.succeeded,
                        attempted: lastSendResult.attempted,
                      })}
                </Notice>
              )}

              {/* 4-Stat Compact Summary Strip */}
              <div
                data-testid="digest-stats-strip"
                className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--border-subtle)] @[28rem]:grid-cols-4"
              >
                <div className="bg-[var(--bg-app)] px-3 py-3">
                  <div className="text-12 font-medium text-[var(--text-muted)]">
                    {t('patrols.digest.statMerged')}
                  </div>
                  <div
                    data-testid="digest-stat-merged"
                    className="mt-1 tabular-nums text-16 font-semibold text-[var(--ok-fg)]"
                  >
                    {digest.mergedCount}
                  </div>
                </div>

                <div className="bg-[var(--bg-app)] px-3 py-3">
                  <div className="text-12 font-medium text-[var(--text-muted)]">
                    {t('patrols.digest.statRework')}
                  </div>
                  <div
                    data-testid="digest-stat-rework"
                    className="mt-1 tabular-nums text-16 font-semibold text-[var(--text-primary)]"
                  >
                    {digest.reviews.changesRequestedCount}
                  </div>
                  <div className="tabular-nums text-12 text-[var(--text-muted)]">
                    {t('patrols.digest.statReworkDetail', {
                      rounds: digest.reviews.reworkRounds,
                      approved: digest.reviews.approvedCount,
                    })}
                  </div>
                </div>

                <div className="bg-[var(--bg-app)] px-3 py-3">
                  <div className="text-12 font-medium text-[var(--text-muted)]">
                    {t('patrols.digest.statReady')}
                  </div>
                  <div
                    data-testid="digest-stat-ready"
                    className={`mt-1 tabular-nums text-16 font-semibold ${
                      digest.readyCount > 0 ? 'text-[var(--warn-fg)]' : 'text-[var(--text-primary)]'
                    }`}
                  >
                    {digest.readyCount}
                  </div>
                </div>

                <div className="bg-[var(--bg-app)] px-3 py-3">
                  <div className="text-12 font-medium text-[var(--text-muted)]">
                    {t('patrols.digest.statPatrols')}
                  </div>
                  <div
                    data-testid="digest-stat-patrols"
                    className="mt-1 tabular-nums text-16 font-semibold text-[var(--text-primary)]"
                  >
                    {digest.patrols.totalRuns}
                  </div>
                  <div className="tabular-nums text-12 text-[var(--text-muted)]">
                    {t('patrols.digest.statPatrolsDetail', {
                      quiet: digest.patrols.zeroTokenSkippedRuns,
                      total: digest.patrols.totalRuns,
                      deduped: digest.patrols.dedupedRuns,
                      wakes: digest.patrols.wakeCount,
                    })}
                  </div>
                </div>
              </div>

              {/* Ready for Merge Gate */}
              <div className="space-y-1.5">
                <SectionLabel as="h3">
                  {t('patrols.digest.sectionReady', { count: digest.readyCount })}
                </SectionLabel>
                {digest.readyTasks.length === 0 ? (
                  <p className="text-12 text-[var(--text-muted)]">{t('patrols.digest.emptyReady')}</p>
                ) : (
                  <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]">
                    {digest.readyTasks.map((task) => (
                      <li
                        key={task.id}
                        className="flex items-center justify-between gap-2 px-3 py-2 text-12"
                      >
                        <div className="min-w-0 flex-1">
                          <span className="font-mono-code mr-1.5 text-11 text-[var(--text-muted)]">
                            {task.seq !== undefined ? `#${task.seq}` : task.id}
                          </span>
                          <span className="font-medium text-[var(--text-primary)]">{task.title}</span>
                          {task.reviewedSha && (
                            <span className="font-mono-code ml-1.5 text-11 text-[var(--text-muted)]">
                              {task.reviewedSha.slice(0, 8)}
                            </span>
                          )}
                        </div>
                        {onOpenTask && (
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              onOpenTask(task.id);
                              onClose();
                            }}
                          >
                            <span>{t('patrols.digest.openTask')}</span>
                            <ArrowUpRightIcon />
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Merged Locally */}
              <div className="space-y-1.5">
                <SectionLabel as="h3">
                  {t('patrols.digest.sectionMerged', { count: digest.mergedCount })}
                </SectionLabel>
                {digest.mergedTasks.length === 0 ? (
                  <p className="text-12 text-[var(--text-muted)]">{t('patrols.digest.emptyMerged')}</p>
                ) : (
                  <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]">
                    {digest.mergedTasks.map((task) => (
                      <li key={task.id} className="px-3 py-2 text-12">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono-code text-11 text-[var(--ok-fg)]">
                            {task.seq !== undefined ? `#${task.seq}` : task.id}
                          </span>
                          <span className="font-medium text-[var(--text-primary)]">{task.title}</span>
                          {task.mergedSha && (
                            <code className="font-mono-code text-11 text-[var(--text-muted)]">
                              {task.mergedSha.slice(0, 8)}
                            </code>
                          )}
                        </div>
                        {task.conclusion && (
                          <p className="mt-0.5 text-12 text-[var(--text-muted)]">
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
                <SectionLabel as="h3">
                  {t('patrols.digest.sectionAlerts', { count: digest.unacknowledgedAlertCount })}
                </SectionLabel>
                {digest.unacknowledgedAlerts.length === 0 ? (
                  <p className="text-12 text-[var(--text-muted)]">{t('patrols.digest.emptyAlerts')}</p>
                ) : (
                  <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]">
                    {digest.unacknowledgedAlerts.map((alert) => (
                      <li key={alert.id} className="px-3 py-2 text-12">
                        <div className="flex items-center gap-1.5">
                          <Badge tone={ALERT_SEVERITY_TONE[alert.severity]}>{alert.severity}</Badge>
                          <span className="font-medium text-[var(--text-primary)]">{alert.title}</span>
                        </div>
                        {alert.message && (
                          <p className="mt-0.5 text-12 text-[var(--text-muted)]">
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
                <SectionLabel as="h3">
                  {t('patrols.digest.sectionMarkdown')}
                </SectionLabel>
                <pre
                  data-testid="digest-markdown-preview"
                  className="font-mono-code max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 text-12 text-[var(--text-secondary)]"
                >
                  {digest.markdown}
                </pre>
              </div>
            </>
          )}
        </div>
      </DialogBody>
    </Dialog>
  );
}
