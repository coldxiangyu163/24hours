import { useState, useEffect, useRef, type FormEvent } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Clock,
  ListPlus,
  Send,
  Shield,
  Sparkles,
} from 'lucide-react';
import type { HandoffKind } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import {
  formatRelativeTime,
  HANDOFF_DELIVERY_META,
  HANDOFF_KIND_LABELS,
  ROLE_META,
} from '../../utils/format';

const MAX_TEXTAREA_HEIGHT_PX = 112;

export function QuickHandoffBar() {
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

  const [collapsed, setCollapsed] = useState(false);
  const [timelineExpanded, setTimelineExpanded] = useState(false);
  const [targetPaneId, setTargetPaneId] = useState<string>(panes[0]?.id ?? '');
  const [linkedTaskId, setLinkedTaskId] = useState<string>('');
  const [kind, setKind] = useState<HandoffKind>('human_note');
  const [message, setMessage] = useState('');
  const [respectDraftShield, setRespectDraftShield] = useState(true);
  const [waitForIdle, setWaitForIdle] = useState(false);
  const [queueIfStopped, setQueueIfStopped] = useState(false);
  const [sending, setSending] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (quickSendTargetPaneId) {
      setTargetPaneId(quickSendTargetPaneId);
      setCollapsed(false);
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

  // Auto-grow multiline textarea smoothly up to ~5 lines
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX)}px`;
  }, [message, collapsed]);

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

  return (
    <div
      data-testid="quick-handoff-bar"
      className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]"
    >
      {/* Bar Header */}
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            {collapsed ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
            <span className="truncate">Quick Handoff & Activity</span>
          </button>

          <button
            type="button"
            data-testid="toggle-handoff-timeline"
            onClick={() => {
              setCollapsed(false);
              setTimelineExpanded((v) => !v);
            }}
            className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition ${
              timelineExpanded
                ? 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300'
                : 'bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Activity className="h-3 w-3" />
            <span>{handoffs.length} handoffs</span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {advisorPane && (
            <button
              type="button"
              data-testid="nudge-advisor-button"
              disabled={sending}
              onClick={() => void handleNudgeAdvisor()}
              className="inline-flex items-center gap-1 rounded-md border border-cyan-500/35 bg-cyan-500/12 px-2.5 py-1 text-[11px] font-medium text-cyan-700 transition hover:bg-cyan-500/20 disabled:opacity-50 dark:text-cyan-300"
            >
              <Sparkles className="h-3 w-3" />
              <span>Nudge Advisor</span>
            </button>
          )}
        </div>
      </div>

      {!collapsed && (
        <div className="space-y-2 border-t border-[var(--border-subtle)] px-3 py-2">
          {/* Prompt composer */}
          <form onSubmit={handleSend} className="flex flex-wrap items-end gap-2">
            <select
              data-testid="handoff-target-select"
              value={targetPaneId}
              onChange={(e) => setTargetPaneId(e.target.value)}
              className="max-w-[180px] rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2 py-1.5 text-xs font-medium text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
            >
              {panes.map((p) => (
                <option key={p.id} value={p.id}>
                  {ROLE_META[p.role]?.shortLabel ?? 'PANE'} · {p.name}
                </option>
              ))}
            </select>

            <select
              data-testid="quick-handoff-task"
              value={linkedTaskId}
              onChange={(e) => setLinkedTaskId(e.target.value)}
              title="Optionally link a task to route through task handoff tracking & review rounds"
              className="max-w-[200px] rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5 text-xs text-[var(--text-secondary)] focus:border-emerald-500 focus:outline-none"
            >
              <option value="">No linked task</option>
              {linkableTasks.map((t) => (
                <option key={t.id} value={t.id}>
                  [{t.status}] {t.title}
                </option>
              ))}
            </select>

            <select
              data-testid="handoff-kind-select"
              value={kind}
              onChange={(e) => setKind(e.target.value as HandoffKind)}
              className="hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1.5 text-xs text-[var(--text-secondary)] focus:border-emerald-500 focus:outline-none md:block"
            >
              <option value="human_note">Human Note</option>
              <option value="assign">Assign Task</option>
              <option value="review_request">Review Request</option>
              <option value="advisor_guidance">Advisor Guidance</option>
              <option value="advisor_escalation">Escalate</option>
            </select>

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
              placeholder="Send guidance or handoff (Cmd/Ctrl+Enter to send, Enter for newline)..."
              className="min-h-[30px] min-w-[180px] flex-1 resize-none overflow-y-auto rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-3 py-1.5 text-xs leading-snug text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-emerald-500 focus:outline-none"
            />

            <div className="flex flex-wrap items-center gap-1.5">
              <label
                className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1 text-[11px] text-[var(--text-secondary)]"
                title="Defer delivery if human typed recently in target pane"
              >
                <input
                  type="checkbox"
                  data-testid="handoff-draft-shield-toggle"
                  checked={respectDraftShield}
                  onChange={(e) => setRespectDraftShield(e.target.checked)}
                  className="h-3 w-3 accent-amber-500"
                />
                <Shield className="h-3 w-3 text-amber-500" />
                <span className="hidden xl:inline">Draft Shield</span>
              </label>

              <label
                className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1 text-[11px] text-[var(--text-secondary)]"
                title="Queue until target pane reports idle or done"
              >
                <input
                  type="checkbox"
                  data-testid="handoff-wait-idle-toggle"
                  checked={waitForIdle}
                  onChange={(e) => setWaitForIdle(e.target.checked)}
                  className="h-3 w-3 accent-sky-500"
                />
                <Clock className="h-3 w-3 text-sky-500" />
                <span className="hidden xl:inline">Wait Idle</span>
              </label>

              <label
                className="inline-flex cursor-pointer items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1 text-[11px] text-[var(--text-secondary)]"
                title="Queue message if target pane is stopped instead of failing immediately"
              >
                <input
                  type="checkbox"
                  data-testid="quick-handoff-queue"
                  checked={queueIfStopped}
                  onChange={(e) => setQueueIfStopped(e.target.checked)}
                  className="h-3 w-3 accent-emerald-500"
                />
                <ListPlus className="h-3 w-3 text-emerald-500" />
                <span className="hidden lg:inline">Queue if stopped</span>
              </label>

              <button
                type="submit"
                data-testid="handoff-send-button"
                disabled={sending || !message.trim()}
                className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-500 disabled:opacity-45"
                title="Send (Cmd/Ctrl+Enter)"
              >
                <Send className="h-3 w-3" />
                <span>Send</span>
              </button>
            </div>
          </form>

          {/* Expandable live handoff/escalation timeline */}
          {timelineExpanded && (
            <div
              data-testid="handoff-timeline"
              className="max-h-40 space-y-1.5 overflow-y-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2"
            >
              {handoffs.length === 0 ? (
                <div className="py-3 text-center text-xs text-[var(--text-muted)]">
                  No pane handoffs yet. Messages sent via UI or `24h handoff` appear live here.
                </div>
              ) : (
                handoffs.slice(0, 20).map((h) => {
                  const targetName =
                    panes.find((p) => p.id === h.toPaneId)?.name ?? h.toRole;
                  const deliveryMeta = HANDOFF_DELIVERY_META[h.deliveryStatus];
                  return (
                    <div
                      key={h.id}
                      className="flex items-start justify-between gap-2 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono-code font-semibold uppercase text-[var(--text-secondary)]">
                            {h.fromRole ?? 'human'}
                          </span>
                          <ArrowRight className="h-3 w-3 text-[var(--text-muted)]" />
                          <span className="font-semibold text-[var(--text-primary)]">
                            {targetName}
                          </span>
                          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                            {HANDOFF_KIND_LABELS[h.kind]}
                          </span>
                          {h.round !== undefined && h.maxRounds !== undefined && (
                            <span className="font-mono-code rounded bg-amber-500/12 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-300">
                              R{h.round}/{h.maxRounds}
                            </span>
                          )}
                          {h.escalatedToAdvisor && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-600 dark:text-rose-300">
                              <AlertTriangle className="h-2.5 w-2.5" />
                              Escalated
                            </span>
                          )}
                          <span className={`rounded px-1.5 py-0.5 text-[10px] ${deliveryMeta.className}`}>
                            {deliveryMeta.label}
                          </span>
                        </div>
                        <p className="truncate text-[var(--text-secondary)]">{h.message}</p>
                        {(h.deliveryError || h.error) && (
                          <p className="truncate text-[10px] text-rose-500">
                            {h.deliveryError || h.error}
                          </p>
                        )}
                      </div>
                      <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                        {formatRelativeTime(h.createdAt)}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
