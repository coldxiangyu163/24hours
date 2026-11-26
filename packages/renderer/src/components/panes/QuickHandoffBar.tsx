import { useState, useEffect, useRef, type FormEvent } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Clock,
  ListPlus,
  Send,
  Shield,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import type { HandoffKind } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import {
  formatRelativeTime,
  getHandoffDeliveryLabel,
  getHandoffKindLabel,
  getRoleLabel,
  getTaskStatusLabel,
  HANDOFF_DELIVERY_META,
} from '../../utils/format';

const MIN_TEXTAREA_HEIGHT_PX = 28;
const MAX_TEXTAREA_HEIGHT_PX = 96;

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

export function QuickHandoffBar() {
  const { locale, t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const handoffs = useAppStore((s) => s.handoffs);
  const tasks = useAppStore((s) => s.tasks);
  const sendPaneMessage = useAppStore((s) => s.sendPaneMessage);
  const handoffTask = useAppStore((s) => s.handoffTask);
  const quickSendTargetPaneId = useAppStore((s) => s.quickSendTargetPaneId);
  const setQuickSendTargetPaneId = useAppStore((s) => s.setQuickSendTargetPaneId);

  const panes = activeWorkspace?.panes ?? [];
  const advisorPane = panes.find((p) => p.role === 'advisor');
  const linkableTasks = tasks.filter((t) => !t.archived && t.status !== 'done');

  const [optionsOpen, setOptionsOpen] = useState(false);
  const [timelineExpanded, setTimelineExpanded] = useState(false);
  const [targetPaneId, setTargetPaneId] = useState<string>(panes[0]?.id ?? '');
  const [linkedTaskId, setLinkedTaskId] = useState<string>('');
  const [kind, setKind] = useState<HandoffKind>('human_note');
  const [message, setMessage] = useState('');
  const [respectDraftShield, setRespectDraftShield] = useState(true);
  const [waitForIdle, setWaitForIdle] = useState(false);
  const [queueIfStopped, setQueueIfStopped] = useState(false);
  const [sending, setSending] = useState(false);

  const barRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (quickSendTargetPaneId) {
      setTargetPaneId(quickSendTargetPaneId);
      setQuickSendTargetPaneId(null);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    } else if (!panes.some((p) => p.id === targetPaneId) && panes[0]) {
      setTargetPaneId(panes[0].id);
    }
  }, [quickSendTargetPaneId, panes, targetPaneId, setQuickSendTargetPaneId]);

  useEffect(() => {
    if (linkedTaskId && !linkableTasks.some((t) => t.id === linkedTaskId)) {
      setLinkedTaskId('');
    }
  }, [linkedTaskId, linkableTasks]);

  // Close floating popovers on outside click or Escape
  useEffect(() => {
    if (!optionsOpen && !timelineExpanded) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(event.target as Node)) {
        setOptionsOpen(false);
        setTimelineExpanded(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOptionsOpen(false);
        setTimelineExpanded(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [optionsOpen, timelineExpanded]);

  // Auto-grow single-line composer textarea smoothly up to 96px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = `${MIN_TEXTAREA_HEIGHT_PX}px`;
    if (message.length > 0) {
      el.style.height = `${Math.min(
        Math.max(el.scrollHeight, MIN_TEXTAREA_HEIGHT_PX),
        MAX_TEXTAREA_HEIGHT_PX,
      )}px`;
    }
  }, [message]);

  const handleSend = async (e?: FormEvent) => {
    e?.preventDefault();
    const trimmed = message.trim();
    if (!targetPaneId || !trimmed || sending) return;

    const stoppedDeliveryOptions = queueIfStopped
      ? { queueIfStopped: true, deliveryMode: 'queue_if_stopped' as const }
      : {};

    setSending(true);
    try {
      if (linkedTaskId) {
        const ok = await handoffTask(linkedTaskId, {
          toPaneId: targetPaneId,
          kind,
          message: trimmed,
          respectDraftShield,
          waitForIdle,
          ...stoppedDeliveryOptions,
        });
        if (ok) {
          setMessage('');
        }
      } else {
        const res = await sendPaneMessage(targetPaneId, {
          text: trimmed,
          kind,
          submit: true,
          respectDraftShield,
          waitForIdle,
          ...stoppedDeliveryOptions,
        });
        if (res && res.deliveryStatus !== 'failed') {
          setMessage('');
        }
      }
    } finally {
      setSending(false);
    }
  };

  const handleNudgeAdvisor = async () => {
    const target = advisorPane ?? panes[0];
    if (!target) return;
    setSending(true);
    try {
      await sendPaneMessage(target.id, {
        text: 'Quick check-in: inspect active Dev/Review panes via `24h status` and `24h read`. Summarize blockers or let them continue quietly if healthy.',
        kind: 'advisor_guidance',
        submit: true,
        respectDraftShield: true,
        waitForIdle: false,
      });
    } finally {
      setSending(false);
    }
  };

  if (!activeWorkspace || panes.length === 0) return null;

  const targetPane = panes.find((p) => p.id === targetPaneId) ?? panes[0];
  const shortcutHint = isMacPlatform() ? '⌘↵' : 'Ctrl+↵';
  const hasCustomOptions =
    Boolean(linkedTaskId) || kind !== 'human_note' || waitForIdle || queueIfStopped;

  const formatFromRole = (fromRole?: (typeof handoffs)[number]['fromRole']): string => {
    if (!fromRole || fromRole === 'human') return t('panes.handoff.fromHuman');
    if (fromRole === 'daemon') return t('panes.handoff.fromDaemon');
    if (fromRole === 'patrol') return t('panes.handoff.fromPatrol');
    return getRoleLabel(fromRole, locale);
  };

  return (
    <div
      ref={barRef}
      data-testid="quick-handoff-bar"
      className="relative min-h-[44px] shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-rail)] px-2 py-1.5 sm:px-2.5"
    >
      {/* Floating Delivery & Task Options Popover (anchored upward, zero terminal reflow) */}
      {optionsOpen && (
        <div
          data-testid="quick-handoff-options-popover"
          className="absolute right-3 bottom-full z-40 mb-2 w-[310px] max-w-[calc(100vw-24px)] space-y-2.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 shadow-2xl"
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold tracking-wide text-[var(--text-primary)]">
              {t('panes.handoff.optionsTitle')}
            </span>
            <button
              type="button"
              onClick={() => setOptionsOpen(false)}
              className="rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title={t('panes.handoff.closeOptionsTitle')}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="space-y-2">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                {t('panes.handoff.linkedTask')}
              </span>
              <select
                data-testid="quick-handoff-task"
                value={linkedTaskId}
                onChange={(e) => setLinkedTaskId(e.target.value)}
                title={t('panes.handoff.linkedTaskTitle')}
                className="h-7 w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              >
                <option value="">{t('panes.handoff.noLinkedTask')}</option>
                {linkableTasks.map((task) => (
                  <option key={task.id} value={task.id}>
                    {task.seq !== undefined ? `#${task.seq} ` : ''}[
                    {getTaskStatusLabel(task.status, locale)}] {task.title}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                {t('panes.handoff.kindLabel')}
              </span>
              <select
                data-testid="handoff-kind-select"
                value={kind}
                onChange={(e) => setKind(e.target.value as HandoffKind)}
                className="h-7 w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              >
                <option value="human_note">{t('panes.handoff.kindOption.human_note')}</option>
                <option value="assign">{t('panes.handoff.kindOption.assign')}</option>
                <option value="review_request">
                  {t('panes.handoff.kindOption.review_request')}
                </option>
                <option value="advisor_guidance">
                  {t('panes.handoff.kindOption.advisor_guidance')}
                </option>
                <option value="advisor_escalation">
                  {t('panes.handoff.kindOption.advisor_escalation')}
                </option>
              </select>
            </label>
          </div>

          <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
            <label
              className="flex cursor-pointer items-center justify-between rounded-md px-1.5 py-1 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title={t('panes.handoff.draftShieldTitle')}
            >
              <span className="inline-flex items-center gap-1.5">
                <Shield className="h-3.5 w-3.5 text-amber-500" />
                <span>{t('panes.handoff.draftShield')}</span>
              </span>
              <input
                type="checkbox"
                data-testid="handoff-draft-shield-toggle"
                checked={respectDraftShield}
                onChange={(e) => setRespectDraftShield(e.target.checked)}
                className="h-3.5 w-3.5 accent-amber-500"
              />
            </label>

            <label
              className="flex cursor-pointer items-center justify-between rounded-md px-1.5 py-1 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title={t('panes.handoff.waitIdleTitle')}
            >
              <span className="inline-flex items-center gap-1.5">
                <Clock className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>{t('panes.handoff.waitIdle')}</span>
              </span>
              <input
                type="checkbox"
                data-testid="handoff-wait-idle-toggle"
                checked={waitForIdle}
                onChange={(e) => setWaitForIdle(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
            </label>

            <label
              className="flex cursor-pointer items-center justify-between rounded-md px-1.5 py-1 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title={t('panes.handoff.queueIfStoppedTitle')}
            >
              <span className="inline-flex items-center gap-1.5">
                <ListPlus className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>{t('panes.handoff.queueIfStopped')}</span>
              </span>
              <input
                type="checkbox"
                data-testid="quick-handoff-queue"
                checked={queueIfStopped}
                onChange={(e) => setQueueIfStopped(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
            </label>
          </div>
        </div>
      )}

      {/* Floating Live Handoff / Activity Timeline Popover (anchored upward, zero terminal reflow) */}
      {timelineExpanded && (
        <div
          data-testid="handoff-timeline"
          className="absolute right-3 bottom-full z-40 mb-2 flex max-h-72 w-[540px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-rail)]/60 px-3 py-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-primary)]">
              <Activity className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <span>{t('panes.handoff.activityTitle')}</span>
              <span className="font-mono-code tabular-nums text-[var(--text-muted)]">
                ({handoffs.length})
              </span>
            </div>
            <button
              type="button"
              onClick={() => setTimelineExpanded(false)}
              className="rounded p-0.5 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title={t('panes.handoff.closeActivityTitle')}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2">
            {handoffs.length === 0 ? (
              <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                {t('panes.handoff.activityEmpty')}
              </div>
            ) : (
              handoffs.slice(0, 20).map((h) => {
                const targetName =
                  panes.find((p) => p.id === h.toPaneId)?.name ??
                  getRoleLabel(h.toRole, locale);
                const deliveryMeta = HANDOFF_DELIVERY_META[h.deliveryStatus];
                return (
                  <div
                    key={h.id}
                    className="flex items-start justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-[11px]"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono-code font-medium uppercase text-[var(--text-secondary)]">
                          {formatFromRole(h.fromRole)}
                        </span>
                        <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                        <span className="font-medium text-[var(--text-primary)]">
                          {targetName}
                        </span>
                        <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                          {getHandoffKindLabel(h.kind, locale)}
                        </span>
                        {h.round !== undefined && h.maxRounds !== undefined && (
                          <span className="font-mono-code tabular-nums rounded bg-amber-500/12 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-300">
                            R{h.round}/{h.maxRounds}
                          </span>
                        )}
                        {h.escalatedToAdvisor && (
                          <span className="inline-flex items-center gap-0.5 whitespace-nowrap rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-600 dark:text-rose-300">
                            <AlertTriangle className="h-2.5 w-2.5" />
                            {t('panes.handoff.escalated')}
                          </span>
                        )}
                        <span
                          className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] ${deliveryMeta.className}`}
                        >
                          {getHandoffDeliveryLabel(h.deliveryStatus, locale)}
                        </span>
                      </div>
                      <p className="truncate text-[var(--text-secondary)]">{h.message}</p>
                      {(h.deliveryError || h.error) && (
                        <p className="truncate text-[10px] text-rose-500">
                          {h.deliveryError || h.error}
                        </p>
                      )}
                    </div>
                    <span className="tabular-nums shrink-0 whitespace-nowrap text-[10px] text-[var(--text-muted)]">
                      {formatRelativeTime(h.createdAt, locale)}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Single-Row Unified Composer Dock */}
      <form onSubmit={handleSend} className="flex items-end gap-1 sm:gap-1.5">
        <label
          htmlFor="handoff-target-select"
          className="hidden shrink-0 self-center whitespace-nowrap text-[11px] font-medium text-[var(--text-muted)] lg:inline"
        >
          {t('panes.handoff.toLabel')}
        </label>
        {/* Target selector pill */}
        <select
          id="handoff-target-select"
          data-testid="handoff-target-select"
          aria-label={t('panes.handoff.targetPaneTitle')}
          value={targetPaneId}
          onChange={(e) => setTargetPaneId(e.target.value)}
          title={t('panes.handoff.targetPaneTitle')}
          className="h-7 max-w-[88px] shrink-0 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-xs font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none sm:max-w-[150px] sm:px-2"
        >
          {panes.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>

        {/* Auto-growing single-line composer textarea */}
        <textarea
          ref={textareaRef}
          rows={1}
          data-testid="quick-handoff-input"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSend();
            }
          }}
          placeholder={t('panes.handoff.placeholder', {
            target: targetPane?.name ?? t('panes.handoff.paneFallback'),
            shortcut: shortcutHint,
          })}
          className={`h-7 min-h-[28px] min-w-0 flex-1 resize-none rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-xs leading-[18px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none sm:px-2.5 ${
            message.length === 0
              ? 'overflow-hidden whitespace-nowrap'
              : 'overflow-y-auto whitespace-normal'
          }`}
        />

        {/* Delivery & Task Options popover toggle */}
        <button
          type="button"
          data-testid="quick-handoff-options-toggle"
          aria-expanded={optionsOpen}
          onClick={() => {
            setTimelineExpanded(false);
            setOptionsOpen((v) => !v);
          }}
          title={
            respectDraftShield
              ? t('panes.handoff.optionsToggleWithShieldTitle')
              : t('panes.handoff.optionsToggleTitle')
          }
          className={`relative inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium transition sm:px-2 ${
            optionsOpen
              ? 'border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
          }`}
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          {respectDraftShield && (
            <span
              className="h-1.5 w-1.5 rounded-full bg-amber-500"
              title={t('panes.handoff.draftShieldActiveDot')}
            />
          )}
          {hasCustomOptions && (
            <span
              className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]"
              title={t('panes.handoff.customOptionsActiveDot')}
            />
          )}
        </button>

        {/* Activity (N) floating timeline popover toggle */}
        <button
          type="button"
          data-testid="toggle-handoff-timeline"
          aria-expanded={timelineExpanded}
          onClick={() => {
            setOptionsOpen(false);
            setTimelineExpanded((v) => !v);
          }}
          title={t('panes.handoff.activityToggleTitle')}
          className={`inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-xs font-medium transition sm:px-2 ${
            timelineExpanded
              ? 'border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-2xs'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
          }`}
        >
          <Activity className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span className="hidden sm:inline">{t('panes.handoff.activity')}</span>
          <span className="font-mono-code tabular-nums text-[11px] text-[var(--text-muted)]">
            ({handoffs.length})
          </span>
        </button>

        {/* Ghost Nudge Advisor button (monochrome hover) */}
        {advisorPane && (
          <button
            type="button"
            data-testid="nudge-advisor-button"
            disabled={sending}
            onClick={() => void handleNudgeAdvisor()}
            title={t('panes.handoff.nudgeAdvisorTitle')}
            className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45 sm:px-2"
          >
            <Sparkles className="h-3 w-3 text-[var(--text-muted)]" />
            <span className="hidden md:inline">{t('panes.handoff.nudgeAdvisor')}</span>
          </button>
        )}

        {/* Primary Send button */}
        <button
          type="submit"
          data-testid="handoff-send-button"
          aria-label={t('panes.handoff.send')}
          disabled={sending || !message.trim()}
          className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-[var(--accent)] px-2 text-xs font-medium text-white transition hover:brightness-110 disabled:opacity-45 sm:px-2.5"
          title={t('panes.handoff.sendTitle', { shortcut: shortcutHint })}
        >
          <Send className="h-3 w-3" />
          <span className="hidden sm:inline">{t('panes.handoff.send')}</span>
        </button>
      </form>
    </div>
  );
}
