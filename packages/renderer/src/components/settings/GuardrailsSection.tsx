import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { AlertTriangle, Plus, RotateCcw, Save, Trash2 } from 'lucide-react';
import {
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_REVIEW_MODE,
  type MergeAuthority,
  type ReviewMode,
  type VerifyCommandConfig,
  type WorkspaceConfig,
} from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { Switch } from '../common/Switch';
import { ConfirmDialog } from '../layout/ConfirmDialog';

const REVIEW_MODE_DESCRIPTIONS: Record<ReviewMode, string> = {
  single:
    'A single independent Review pane approves or requests changes (default for 2-pane/3-pane squads).',
  dual_consensus:
    'Requires every configured Review pane to approve the exact same HEAD SHA before moving a task to Ready to Merge.',
  advisor_synthesizes:
    'Collects verdicts from all Review panes and routes to the Advisor pane to synthesize findings and issue the final approval.',
};

const MERGE_AUTHORITY_DESCRIPTIONS: Record<MergeAuthority, string> = {
  human:
    'Only explicit human approval in UI or CLI can execute local merges. All agent panes are blocked from merging. Remote git push is never run.',
  advisor:
    'Verified Advisor pane may execute local SHA-bound merges autonomously; human UI merge button is disabled. Dev/Review panes remain blocked, and remote git push is never run.',
  either:
    'Both explicit human confirmation and a verified Advisor pane may execute local SHA-bound merges. Dev/Review panes remain blocked, and remote git push is never run.',
};

const INPUT_CLASS =
  'w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/20';

function formatInitialStallMinutes(stallTimeoutMs: number): number {
  return stallTimeoutMs <= 0
    ? 0
    : Math.max(0.02, Number((stallTimeoutMs / 60_000).toFixed(2)));
}

function areVerifyCommandsEqual(
  a: VerifyCommandConfig[],
  b: VerifyCommandConfig[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.id !== right.id ||
      left.name !== right.name ||
      left.command !== right.command ||
      Boolean(left.optional) !== Boolean(right.optional) ||
      left.timeoutMs !== right.timeoutMs
    ) {
      return false;
    }
  }
  return true;
}

export function GuardrailsSection() {
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const updateWorkspace = useAppStore((s) => s.updateWorkspace);
  const deleteWorkspace = useAppStore((s) => s.deleteWorkspace);

  const [name, setName] = useState('');
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [worktreeEnabled, setWorktreeEnabled] = useState(true);
  const [worktreeBaseDir, setWorktreeBaseDir] = useState('');
  const [maxReviewRounds, setMaxReviewRounds] = useState(2);
  const [reviewMode, setReviewMode] = useState<ReviewMode>(DEFAULT_REVIEW_MODE);
  const [mergeAuthority, setMergeAuthority] = useState<MergeAuthority>(DEFAULT_MERGE_AUTHORITY);
  const [draftWaitSeconds, setDraftWaitSeconds] = useState(15);
  const [stallTimeoutMinutes, setStallTimeoutMinutes] = useState(10);
  const [stallTimeoutDirty, setStallTimeoutDirty] = useState(false);
  const [autoStartPanes, setAutoStartPanes] = useState(true);
  const [verifyCommands, setVerifyCommands] = useState<VerifyCommandConfig[]>([]);
  const [saving, setSaving] = useState(false);

  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deletingWorkspace, setDeletingWorkspace] = useState(false);

  const syncFromWorkspace = useCallback((ws: WorkspaceConfig) => {
    setName(ws.name);
    setDefaultBranch(ws.defaultBranch);
    setWorktreeEnabled(ws.worktreeEnabled);
    setWorktreeBaseDir(ws.worktreeBaseDir ?? '');
    setMaxReviewRounds(ws.maxReviewRounds);
    setReviewMode(ws.reviewMode ?? DEFAULT_REVIEW_MODE);
    setMergeAuthority(ws.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY);
    setDraftWaitSeconds(Math.round(ws.draftWaitMs / 1000));
    setStallTimeoutMinutes(formatInitialStallMinutes(ws.stallTimeoutMs));
    setStallTimeoutDirty(false);
    setAutoStartPanes(ws.autoStartPanes);
    setVerifyCommands(ws.verifyCommands.map((v) => ({ ...v })));
    setDeleteDialogOpen(false);
  }, []);

  useEffect(() => {
    if (!activeWorkspace) return;
    syncFromWorkspace(activeWorkspace);
  }, [activeWorkspace, syncFromWorkspace]);

  const isDirty = useMemo(() => {
    if (!activeWorkspace) return false;
    const initialDraftWaitSeconds = Math.round(activeWorkspace.draftWaitMs / 1000);
    const initialStallMinutes = formatInitialStallMinutes(activeWorkspace.stallTimeoutMs);
    const initialReviewMode = activeWorkspace.reviewMode ?? DEFAULT_REVIEW_MODE;
    const initialMergeAuthority = activeWorkspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;

    return (
      name !== activeWorkspace.name ||
      defaultBranch !== activeWorkspace.defaultBranch ||
      worktreeEnabled !== activeWorkspace.worktreeEnabled ||
      worktreeBaseDir !== (activeWorkspace.worktreeBaseDir ?? '') ||
      autoStartPanes !== activeWorkspace.autoStartPanes ||
      reviewMode !== initialReviewMode ||
      mergeAuthority !== initialMergeAuthority ||
      maxReviewRounds !== activeWorkspace.maxReviewRounds ||
      draftWaitSeconds !== initialDraftWaitSeconds ||
      (stallTimeoutDirty && stallTimeoutMinutes !== initialStallMinutes) ||
      !areVerifyCommandsEqual(verifyCommands, activeWorkspace.verifyCommands)
    );
  }, [
    activeWorkspace,
    name,
    defaultBranch,
    worktreeEnabled,
    worktreeBaseDir,
    autoStartPanes,
    reviewMode,
    mergeAuthority,
    maxReviewRounds,
    draftWaitSeconds,
    stallTimeoutDirty,
    stallTimeoutMinutes,
    verifyCommands,
  ]);

  if (!activeWorkspace) return null;

  const addVerifyCommand = () => {
    setVerifyCommands((prev) => [
      ...prev,
      {
        id: `verify-${Date.now()}-${prev.length + 1}`,
        name: 'Test Suite',
        command: 'pnpm test',
        timeoutMs: 120_000,
        optional: false,
      },
    ]);
  };

  const updateVerifyRow = (idx: number, patch: Partial<VerifyCommandConfig>) => {
    setVerifyCommands((prev) => prev.map((v, i) => (i === idx ? { ...v, ...patch } : v)));
  };

  const removeVerifyRow = (idx: number) => {
    setVerifyCommands((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const parsedStallMinutes = Number(stallTimeoutMinutes);
      const stallTimeoutMs = !stallTimeoutDirty
        ? activeWorkspace.stallTimeoutMs <= 0
          ? 0
          : Math.max(1_000, Math.round(activeWorkspace.stallTimeoutMs))
        : !Number.isFinite(parsedStallMinutes) || parsedStallMinutes <= 0
          ? 0
          : Math.max(1_000, Math.round(parsedStallMinutes * 60_000));

      await updateWorkspace({
        name: name.trim() || activeWorkspace.name,
        defaultBranch: defaultBranch.trim() || 'main',
        worktreeEnabled,
        worktreeBaseDir: worktreeBaseDir.trim() || null,
        maxReviewRounds: Math.max(1, Number(maxReviewRounds) || 2),
        reviewMode,
        mergeAuthority,
        draftWaitMs: Math.max(0, Math.round((Number(draftWaitSeconds) || 0) * 1000)),
        stallTimeoutMs,
        autoStartPanes,
        verifyCommands: verifyCommands.filter((v) => v.name.trim() && v.command.trim()),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDeleteWorkspace = async () => {
    setDeletingWorkspace(true);
    try {
      await deleteWorkspace(activeWorkspace.id);
      setDeleteDialogOpen(false);
    } finally {
      setDeletingWorkspace(false);
    }
  };

  return (
    <section
      id="settings-guardrails"
      data-testid="guardrails-section"
      className="scroll-mt-14 space-y-5 lg:scroll-mt-6"
    >
      <div>
        <h3 className="text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
          Guardrails &amp; Workspace Policy
        </h3>
        <p className="mt-1 text-xs text-[var(--text-muted)]">
          Safety boundaries for Git worktree isolation, review governance, loop safeguards, and
          SHA-bound deterministic merge checks.
        </p>
      </div>

      <form onSubmit={handleSubmit}>
        <div className="divide-y divide-[var(--border-subtle)]">
          {/* 1. General & Git */}
          <div className="space-y-4 pb-6">
            <div>
              <h4 className="text-xs font-semibold text-[var(--text-primary)]">
                General &amp; Git
              </h4>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                Workspace identity, merge target branch, and worktree isolation behavior.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                  Workspace Name
                </label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                  Default Target Branch
                </label>
                <input
                  type="text"
                  data-testid="guardrails-branch-input"
                  value={defaultBranch}
                  onChange={(e) => setDefaultBranch(e.target.value)}
                  className={`font-mono-code ${INPUT_CLASS}`}
                />
              </div>
            </div>

            <div className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              <div className="space-y-3 px-3.5 py-3">
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-[var(--text-primary)]">
                      Worktree Isolation
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      Isolate coding panes in a dedicated Git worktree per task branch.
                    </p>
                  </div>
                  <Switch
                    checked={worktreeEnabled}
                    onChange={setWorktreeEnabled}
                    aria-label="Isolate coding panes in dedicated Git worktree"
                  />
                </div>

                {worktreeEnabled && (
                  <div className="border-t border-[var(--border-subtle)] pt-2.5">
                    <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                      Worktree Base Directory (optional)
                    </label>
                    <input
                      type="text"
                      value={worktreeBaseDir}
                      onChange={(e) => setWorktreeBaseDir(e.target.value)}
                      placeholder=".24hours/worktrees"
                      className={`font-mono-code ${INPUT_CLASS}`}
                    />
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between gap-4 px-3.5 py-3">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[var(--text-primary)]">
                    Auto-start squad panes
                  </div>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Launch configured CLI panes automatically when this workspace boots.
                  </p>
                </div>
                <Switch
                  checked={autoStartPanes}
                  onChange={setAutoStartPanes}
                  aria-label="Auto-start squad panes on workspace boot"
                />
              </div>
            </div>
          </div>

          {/* 2. Review & Merge Governance */}
          <div className="space-y-4 py-6">
            <div>
              <h4 className="text-xs font-semibold text-[var(--text-primary)]">
                Review &amp; Merge Governance
              </h4>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                Control multi-reviewer consensus and who may execute SHA-bound local merges.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="guardrails-review-mode-select"
                  className="block text-xs font-medium text-[var(--text-secondary)]"
                >
                  Review Mode
                </label>
                <select
                  id="guardrails-review-mode-select"
                  data-testid="guardrails-review-mode"
                  value={reviewMode}
                  onChange={(e) => setReviewMode(e.target.value as ReviewMode)}
                  className={INPUT_CLASS}
                >
                  <option value="single">Single Reviewer (Default)</option>
                  <option value="dual_consensus">Dual Consensus (All Reviewers Must Approve)</option>
                  <option value="advisor_synthesizes">Advisor Synthesizes (Multi-Reviewer)</option>
                </select>
                <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                  {REVIEW_MODE_DESCRIPTIONS[reviewMode]}
                </p>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="guardrails-merge-authority-select"
                  className="block text-xs font-medium text-[var(--text-secondary)]"
                >
                  Merge Authority
                </label>
                <select
                  id="guardrails-merge-authority-select"
                  data-testid="guardrails-merge-authority"
                  value={mergeAuthority}
                  onChange={(e) => setMergeAuthority(e.target.value as MergeAuthority)}
                  className={INPUT_CLASS}
                >
                  <option value="human">Human Only (Default · Recommended)</option>
                  <option value="advisor">Advisor Autonomous (Verified Advisor Pane)</option>
                  <option value="either">Human or Advisor</option>
                </select>
                {mergeAuthority === 'human' && (
                  <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                    {MERGE_AUTHORITY_DESCRIPTIONS.human}
                  </p>
                )}
              </div>
            </div>

            {mergeAuthority !== 'human' && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 border-l-2 border-l-amber-500 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <span>{MERGE_AUTHORITY_DESCRIPTIONS[mergeAuthority]}</span>
              </div>
            )}
          </div>

          {/* 3. Loop & Stall Safeguards */}
          <div className="space-y-4 py-6">
            <div>
              <h4 className="text-xs font-semibold text-[var(--text-primary)]">
                Loop &amp; Stall Safeguards
              </h4>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                Bound autonomous review loops, protect active human typing, and detect stalled PTYs.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                  Max Review Rounds
                </label>
                <div className="relative">
                  <input
                    type="number"
                    min={1}
                    max={10}
                    data-testid="guardrails-max-rounds"
                    value={maxReviewRounds}
                    onChange={(e) => setMaxReviewRounds(Number(e.target.value))}
                    className={`font-mono-code tabular-nums pr-14 ${INPUT_CLASS}`}
                  />
                  <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-[var(--text-faint)]">
                    rounds
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                  Escalates to Advisor after limit
                </p>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                  Human-Typing Shield
                </label>
                <div className="relative">
                  <input
                    type="number"
                    min={0}
                    max={300}
                    data-testid="guardrails-draft-wait"
                    value={draftWaitSeconds}
                    onChange={(e) => setDraftWaitSeconds(Number(e.target.value))}
                    className={`font-mono-code tabular-nums pr-10 ${INPUT_CLASS}`}
                  />
                  <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-[var(--text-faint)]">
                    sec
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                  Pauses queued handoffs while typing
                </p>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                  Stall Watchdog
                </label>
                <div className="relative">
                  <input
                    type="number"
                    min={0}
                    max={180}
                    step="any"
                    data-testid="guardrails-stall-timeout"
                    value={stallTimeoutMinutes}
                    onChange={(e) => {
                      setStallTimeoutDirty(true);
                      setStallTimeoutMinutes(Number(e.target.value));
                    }}
                    className={`font-mono-code tabular-nums pr-10 ${INPUT_CLASS}`}
                  />
                  <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-[var(--text-faint)]">
                    min
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                  {stallTimeoutMinutes <= 0 ? 'Disabled (watchdog off)' : 'Set 0 to disable'}
                </p>
              </div>
            </div>
          </div>

          {/* 4. Deterministic Verify Commands */}
          <div id="settings-verify" className="scroll-mt-14 space-y-3 py-6 lg:scroll-mt-6">
            <div className="flex flex-wrap items-start justify-between gap-3 sm:flex-nowrap">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <h4 className="text-xs font-semibold text-[var(--text-primary)]">
                    Deterministic Verify Commands
                  </h4>
                  {verifyCommands.length > 0 && (
                    <span className="font-mono-code tabular-nums rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                      {verifyCommands.length}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  Leave empty to let agents run checks freely, or add deterministic commands for the
                  SHA-bound merge gate.
                </p>
              </div>

              <button
                type="button"
                data-testid="add-verify-command"
                onClick={addVerifyCommand}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
              >
                <Plus className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>Add Command</span>
              </button>
            </div>

            <div className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] divide-y divide-[var(--border-subtle)]">
              {verifyCommands.length > 0 ? (
                <>
                  <div className="hidden bg-[var(--bg-elevated)]/50 px-3 py-1.5 text-[10px] font-medium uppercase tracking-wider text-[var(--text-muted)] sm:grid sm:grid-cols-[minmax(0,3fr)_minmax(0,6fr)_84px_32px] sm:gap-2.5">
                    <span>Step Name</span>
                    <span>Shell Command</span>
                    <span className="text-center">Optional</span>
                    <span className="sr-only">Remove</span>
                  </div>

                  {verifyCommands.map((cmd, idx) => (
                    <div
                      key={cmd.id}
                      className="grid grid-cols-1 items-center gap-2 px-3 py-2 sm:grid-cols-[minmax(0,3fr)_minmax(0,6fr)_84px_32px] sm:gap-2.5"
                    >
                      <input
                        type="text"
                        value={cmd.name}
                        onChange={(e) => updateVerifyRow(idx, { name: e.target.value })}
                        placeholder="Step Name"
                        aria-label="Verify step name"
                        className="w-full rounded-md border border-transparent bg-[var(--bg-app)]/70 px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition hover:border-[var(--border-subtle)] focus:border-[var(--accent)] focus:bg-[var(--bg-surface)] focus:outline-none"
                      />
                      <input
                        type="text"
                        value={cmd.command}
                        onChange={(e) => updateVerifyRow(idx, { command: e.target.value })}
                        placeholder="e.g. pnpm typecheck && pnpm test"
                        aria-label="Verify shell command"
                        className="font-mono-code w-full rounded-md border border-transparent bg-[var(--bg-app)]/70 px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition hover:border-[var(--border-subtle)] focus:border-[var(--accent)] focus:bg-[var(--bg-surface)] focus:outline-none"
                      />
                      <div className="flex items-center justify-between sm:justify-center">
                        <span className="text-[11px] text-[var(--text-muted)] sm:hidden">
                          Optional
                        </span>
                        <Switch
                          size="sm"
                          checked={Boolean(cmd.optional)}
                          onChange={(checked) => updateVerifyRow(idx, { optional: checked })}
                          aria-label={`Mark ${cmd.name || 'verify step'} as optional`}
                        />
                      </div>
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => removeVerifyRow(idx)}
                          aria-label={`Remove ${cmd.name || 'verify step'}`}
                          title="Remove command"
                          className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-rose-500/12 hover:text-rose-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/50 dark:hover:text-rose-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </>
              ) : (
                <div className="px-3.5 py-3 text-xs text-[var(--text-muted)]">
                  No deterministic verify commands configured — agents will run project checks
                  freely.
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Sticky Dirty-State Save Bar — shown ONLY when policy differs from saved workspace */}
        {isDirty && (
          <div
            data-testid="guardrails-dirty-bar"
            className="sticky bottom-3 z-20 mt-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-4 py-2.5 shadow-lg backdrop-blur-xs"
          >
            <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
              <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
              <span>Unsaved policy changes</span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => syncFromWorkspace(activeWorkspace)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <RotateCcw className="h-3 w-3" />
                <span>Reset</span>
              </button>
              <button
                type="submit"
                data-testid="save-guardrails-button"
                disabled={saving}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{saving ? 'Saving...' : 'Save Policy'}</span>
              </button>
            </div>
          </div>
        )}
      </form>

      {/* Calm Danger Zone */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-5 sm:flex-nowrap">
        <div className="min-w-0 flex-1">
          <div className="text-xs font-semibold text-[var(--text-primary)]">Danger Zone</div>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            Remove <span className="font-medium text-[var(--text-secondary)]">{activeWorkspace.name}</span>{' '}
            from 24hours and stop its panes. Your local Git repository files remain untouched.
          </p>
        </div>

        <button
          type="button"
          data-testid="delete-workspace-button"
          onClick={() => setDeleteDialogOpen(true)}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-rose-500/35 bg-transparent px-3 py-1.5 text-xs font-medium text-rose-600 transition hover:bg-rose-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/50 dark:text-rose-400"
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>Delete workspace</span>
        </button>
      </div>

      <ConfirmDialog
        open={deleteDialogOpen}
        title="Delete Workspace"
        description={`Remove "${activeWorkspace.name}" from 24hours? Active PTY panes, tasks, and patrol schedules for this workspace will be stopped and removed from the daemon database. Your Git repository on disk will not be deleted.`}
        confirmLabel="Delete Workspace"
        destructive
        busy={deletingWorkspace}
        onConfirm={handleConfirmDeleteWorkspace}
        onCancel={() => setDeleteDialogOpen(false)}
      />
    </section>
  );
}
