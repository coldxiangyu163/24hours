import { useEffect, useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  FileText,
  Pencil,
  Play,
  Plus,
  Radar,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import type { PatrolConfig, PatrolRun } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import {
  copyToClipboard,
  formatDurationMs,
  formatInterval,
  formatRelativeTime,
  getPatrolOutcomeMeta,
  PATROL_KIND_LABELS,
} from '../../utils/format';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { PatrolModal } from './PatrolModal';

interface PatrolsViewProps {
  newPatrolModalOpen?: boolean;
  setNewPatrolModalOpen?: (open: boolean) => void;
}

export function PatrolsView({
  newPatrolModalOpen = false,
  setNewPatrolModalOpen,
}: PatrolsViewProps) {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const patrols = useAppStore((s) => s.patrols);
  const recentPatrolRuns = useAppStore((s) => s.recentPatrolRuns);
  const updatePatrol = useAppStore((s) => s.updatePatrol);
  const deletePatrol = useAppStore((s) => s.deletePatrol);
  const runPatrolNow = useAppStore((s) => s.runPatrolNow);
  const pushToast = useAppStore((s) => s.pushToast);

  const [localModalOpen, setLocalModalOpen] = useState(false);
  const [editingPatrol, setEditingPatrol] = useState<PatrolConfig | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);

  const [selectedRun, setSelectedRun] = useState<PatrolRun | null>(null);
  const [copiedOutput, setCopiedOutput] = useState(false);

  const [pendingDeletePatrol, setPendingDeletePatrol] = useState<PatrolConfig | null>(null);
  const [deletingPatrol, setDeletingPatrol] = useState(false);

  useEffect(() => {
    if (!selectedRun) return;
    setCopiedOutput(false);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setSelectedRun(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedRun]);

  if (!activeWorkspace) return null;

  const modalOpen = localModalOpen || newPatrolModalOpen;
  const panes = activeWorkspace.panes;
  const patrolNameById = new Map(patrols.map((p) => [p.id, p.name]));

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

  const handleRunNow = async (patrolId: string) => {
    setRunningId(patrolId);
    try {
      await runPatrolNow(patrolId);
    } finally {
      setRunningId(null);
    }
  };

  const handleConfirmDeletePatrol = async () => {
    if (!pendingDeletePatrol) return;
    setDeletingPatrol(true);
    try {
      await deletePatrol(pendingDeletePatrol.id);
      setPendingDeletePatrol(null);
    } finally {
      setDeletingPatrol(false);
    }
  };

  const handleCopyRunOutput = async (run: PatrolRun) => {
    const parts: string[] = [];
    if (run.error) parts.push(`Error:\n${run.error}`);
    if (run.outputSnippet) parts.push(run.outputSnippet);
    const text = parts.join('\n\n') || 'No output diff';
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedOutput(true);
      pushToast({ title: 'Copied patrol output', tone: 'info' });
      window.setTimeout(() => setCopiedOutput(false), 2000);
    }
  };

  return (
    <div data-testid="patrols-view" className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 sm:p-5">
      <div className="mx-auto w-full max-w-6xl space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-[var(--text-primary)]">
              <Radar className="h-4 w-4 text-emerald-500" />
              <span>24h Patrols & Triggers</span>
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
              Quiet-by-default background loops with SHA-256 output-hash dedup — zero LLM tokens
              burned while state is unchanged.
            </p>
          </div>
          <button
            type="button"
            data-testid="new-patrol-button"
            onClick={openNewPatrol}
            className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New Patrol</span>
          </button>
        </div>

        {/* Configured Patrols */}
        <section className="space-y-2.5">
          <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Configured Patrols ({patrols.length})
          </div>

          {patrols.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)] px-6 py-10 text-center">
              <Radar className="mx-auto h-7 w-7 text-[var(--text-muted)]" />
              <h3 className="mt-2 text-sm font-medium text-[var(--text-primary)]">
                No 24h patrols configured
              </h3>
              <p className="mx-auto mt-1 max-w-md text-xs text-[var(--text-muted)]">
                Add an issue poller, health check command, or Advisor git watchdog. Patrols stay
                completely quiet until output actually changes.
              </p>
              <button
                type="button"
                onClick={openNewPatrol}
                className="mt-4 inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add Your First Patrol</span>
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {patrols.map((patrol) => {
                const outcomeMeta = getPatrolOutcomeMeta(patrol.lastOutcome);
                const targetPane = panes.find((p) => p.id === patrol.targetPaneId);
                return (
                  <div
                    key={patrol.id}
                    data-testid={`patrol-item-${patrol.id}`}
                    className={`flex flex-col justify-between gap-3 rounded-xl border bg-[var(--bg-surface)] p-4 transition ${
                      patrol.enabled
                        ? 'border-[var(--border-subtle)]'
                        : 'border-[var(--border-subtle)] opacity-65'
                    }`}
                  >
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                              {patrol.name}
                            </h3>
                            <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                              {PATROL_KIND_LABELS[patrol.kind] ?? patrol.kind}
                            </span>
                          </div>
                          {patrol.kind === 'git_status' ? (
                            <div className="font-mono-code mt-1 truncate rounded bg-[var(--bg-app)] px-2 py-1 text-[11px] text-[var(--text-secondary)]">
                              git status --porcelain
                            </div>
                          ) : (
                            (patrol.command || patrol.url) && (
                              <div className="font-mono-code mt-1 truncate rounded bg-[var(--bg-app)] px-2 py-1 text-[11px] text-[var(--text-secondary)]">
                                {patrol.command || patrol.url}
                              </div>
                            )
                          )}
                        </div>

                        {/* Enable/Disable Switch */}
                        <button
                          type="button"
                          role="switch"
                          aria-checked={patrol.enabled}
                          data-testid={`patrol-toggle-${patrol.id}`}
                          onClick={() =>
                            void updatePatrol(patrol.id, { enabled: !patrol.enabled })
                          }
                          className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition ${
                            patrol.enabled ? 'bg-emerald-500' : 'bg-zinc-500/40'
                          }`}
                          title={patrol.enabled ? 'Disable patrol' : 'Enable patrol'}
                        >
                          <span
                            className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition ${
                              patrol.enabled ? 'translate-x-4.5' : 'translate-x-1'
                            }`}
                          />
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3" />
                          Every {formatInterval(patrol.intervalSeconds)}
                        </span>
                        <span>·</span>
                        <span>Dedup {formatInterval(patrol.dedupWindowSeconds)}</span>
                        {targetPane && (
                          <>
                            <span>·</span>
                            <span className="inline-flex items-center gap-1 text-cyan-600 dark:text-cyan-400">
                              <Zap className="h-3 w-3" />
                              Wakes {targetPane.name}
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                      <div className="flex items-center gap-2">
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${outcomeMeta.className}`}
                        >
                          {outcomeMeta.label}
                        </span>
                        {patrol.lastRunAt && (
                          <span className="text-[10px] text-[var(--text-muted)]">
                            {formatRelativeTime(patrol.lastRunAt)}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          data-testid={`patrol-run-${patrol.id}`}
                          disabled={runningId === patrol.id}
                          onClick={() => void handleRunNow(patrol.id)}
                          className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                        >
                          <Play className="h-3 w-3" />
                          <span>{runningId === patrol.id ? 'Running...' : 'Run Now'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingPatrol(patrol);
                            setLocalModalOpen(true);
                          }}
                          className="rounded p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                          title="Edit patrol"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          data-testid={`patrol-delete-${patrol.id}`}
                          onClick={() => setPendingDeletePatrol(patrol)}
                          className="rounded p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-500"
                          title="Delete patrol"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Live Patrol Run History */}
        <section className="space-y-2.5">
          <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Recent Patrol Runs ({recentPatrolRuns.length})
          </div>

          <div
            data-testid="patrol-runs-list"
            className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
          >
            {recentPatrolRuns.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-[var(--text-muted)]">
                No patrol ticks recorded yet. Click &ldquo;Run Now&rdquo; on any patrol to verify
                quiet vs triggered hash deduplication.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 text-[11px] text-[var(--text-muted)]">
                    <tr>
                      <th className="px-3.5 py-2 font-medium">Time</th>
                      <th className="px-3.5 py-2 font-medium">Patrol</th>
                      <th className="px-3.5 py-2 font-medium">Outcome</th>
                      <th className="px-3.5 py-2 font-medium">Hash</th>
                      <th className="px-3.5 py-2 font-medium">Duration</th>
                      <th className="px-3.5 py-2 font-medium">Output / Summary</th>
                      <th className="px-3.5 py-2 text-right font-medium">Details</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {recentPatrolRuns.map((run) => {
                      const meta = getPatrolOutcomeMeta(
                        run.outcome ?? (run as unknown as { status?: string }).status,
                      );
                      return (
                        <tr
                          key={run.id}
                          data-testid={`patrol-run-row-${run.id}`}
                          onClick={() => setSelectedRun(run)}
                          className="cursor-pointer hover:bg-[var(--bg-elevated)]/40"
                        >
                          <td className="whitespace-nowrap px-3.5 py-2 text-[11px] text-[var(--text-muted)]">
                            {formatRelativeTime(run.finishedAt || run.startedAt)}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-2 font-medium text-[var(--text-primary)]">
                            {patrolNameById.get(run.patrolId) ?? run.patrolId.slice(0, 8)}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-2">
                            <div className="flex flex-wrap items-center gap-1">
                              <span
                                className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${meta.className}`}
                              >
                                {meta.label}
                              </span>
                              {typeof run.exitCode === 'number' && run.exitCode !== 0 && (
                                <span
                                  data-testid="patrol-run-exit-code"
                                  className="font-mono-code rounded-full border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-300"
                                >
                                  exit {run.exitCode}
                                </span>
                              )}
                              {run.error && run.outcome !== 'error' && (
                                <span
                                  data-testid="patrol-run-error-badge"
                                  className="rounded-full border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-300"
                                  title={run.error}
                                >
                                  error
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="font-mono-code whitespace-nowrap px-3.5 py-2 text-[11px] text-[var(--text-muted)]">
                            {run.outputHash ? run.outputHash.slice(0, 8) : '—'}
                          </td>
                          <td className="font-mono-code whitespace-nowrap px-3.5 py-2 text-[11px] text-[var(--text-muted)]">
                            {formatDurationMs(run.durationMs)}
                          </td>
                          <td className="max-w-md px-3.5 py-2 text-[11px] text-[var(--text-secondary)]">
                            {run.error || run.outputSnippet ? (
                              <div className="space-y-0.5">
                                {run.error && (
                                  <div
                                    className="truncate font-medium text-rose-600 dark:text-rose-400"
                                    title={run.error}
                                  >
                                    {run.error}
                                  </div>
                                )}
                                {run.outputSnippet && (
                                  <code
                                    className="font-mono-code block truncate"
                                    title={run.outputSnippet}
                                  >
                                    {run.outputSnippet}
                                  </code>
                                )}
                              </div>
                            ) : (
                              <span className="text-[var(--text-muted)]">No output diff</span>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3.5 py-2 text-right">
                            <button
                              type="button"
                              data-testid={`patrol-run-view-${run.id}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedRun(run);
                              }}
                              className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                            >
                              <FileText className="h-3 w-3" />
                              <span>View Full Output</span>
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
      </div>

      {/* Patrol Full Output Modal */}
      {selectedRun && (() => {
        const meta = getPatrolOutcomeMeta(
          selectedRun.outcome ?? (selectedRun as unknown as { status?: string }).status,
        );
        const patrolName =
          patrolNameById.get(selectedRun.patrolId) ?? selectedRun.patrolId.slice(0, 8);
        return (
          <div
            data-testid="patrol-output-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Patrol Run Output"
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setSelectedRun(null);
            }}
          >
            <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl">
              <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                      {patrolName}
                    </h3>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${meta.className}`}
                    >
                      {meta.label}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    Finished {formatRelativeTime(selectedRun.finishedAt || selectedRun.startedAt)} ·{' '}
                    Duration {formatDurationMs(selectedRun.durationMs)}
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="patrol-output-close"
                  onClick={() => setSelectedRun(null)}
                  aria-label="Close patrol output modal"
                  className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex-1 space-y-3 overflow-y-auto p-5 text-xs">
                {/* Metadata grid */}
                <div className="grid grid-cols-1 gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 sm:grid-cols-3">
                  <div>
                    <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                      Exit Code
                    </div>
                    <div className="font-mono-code mt-0.5 font-medium text-[var(--text-primary)]">
                      {selectedRun.exitCode !== undefined && selectedRun.exitCode !== null
                        ? String(selectedRun.exitCode)
                        : '—'}
                    </div>
                  </div>
                  <div className="sm:col-span-2">
                    <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                      Output Hash (SHA-256)
                    </div>
                    <div className="font-mono-code mt-0.5 break-all text-[11px] text-[var(--text-primary)]">
                      {selectedRun.outputHash || '—'}
                    </div>
                  </div>
                </div>

                {/* Error details */}
                {selectedRun.error && (
                  <div className="space-y-1">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-rose-600 dark:text-rose-400">
                      Error
                    </div>
                    <pre className="font-mono-code whitespace-pre-wrap break-words rounded-lg border border-rose-500/35 bg-rose-500/10 p-3 text-[11px] leading-relaxed text-rose-700 dark:text-rose-200">
                      {selectedRun.error}
                    </pre>
                  </div>
                )}

                {/* Untruncated Output */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Output / Summary
                    </span>
                    <button
                      type="button"
                      data-testid="patrol-output-copy"
                      onClick={() => void handleCopyRunOutput(selectedRun)}
                      className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    >
                      {copiedOutput ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-500" />
                          <span className="text-emerald-600 dark:text-emerald-400">Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                  <pre
                    data-testid="patrol-output-content"
                    className="font-mono-code max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 text-[11px] leading-relaxed text-[var(--text-primary)]"
                  >
                    {selectedRun.outputSnippet || 'No output diff recorded for this run.'}
                  </pre>
                </div>
              </div>

              <div className="flex justify-end border-t border-[var(--border-subtle)] px-5 py-3">
                <button
                  type="button"
                  onClick={() => setSelectedRun(null)}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)]"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      <PatrolModal
        open={modalOpen}
        editingPatrol={editingPatrol}
        onClose={closePatrolModal}
      />

      <ConfirmDialog
        open={Boolean(pendingDeletePatrol)}
        title="Delete Patrol"
        description={
          pendingDeletePatrol
            ? `Are you sure you want to delete the patrol "${pendingDeletePatrol.name}"? Scheduled checks for this patrol will stop immediately.`
            : ''
        }
        confirmLabel="Delete Patrol"
        busy={deletingPatrol}
        onConfirm={handleConfirmDeletePatrol}
        onCancel={() => setPendingDeletePatrol(null)}
      />
    </div>
  );
}
