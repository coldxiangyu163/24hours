import { useState, useEffect, type FormEvent } from 'react';
import { Plus, Save, Shield, Trash2 } from 'lucide-react';
import {
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_REVIEW_MODE,
  type MergeAuthority,
  type ReviewMode,
  type VerifyCommandConfig,
} from '@24hours/shared';
import { useAppStore } from '../../store/appStore';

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
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!activeWorkspace) return;
    setName(activeWorkspace.name);
    setDefaultBranch(activeWorkspace.defaultBranch);
    setWorktreeEnabled(activeWorkspace.worktreeEnabled);
    setWorktreeBaseDir(activeWorkspace.worktreeBaseDir ?? '');
    setMaxReviewRounds(activeWorkspace.maxReviewRounds);
    setReviewMode(activeWorkspace.reviewMode ?? DEFAULT_REVIEW_MODE);
    setMergeAuthority(activeWorkspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY);
    setDraftWaitSeconds(Math.round(activeWorkspace.draftWaitMs / 1000));
    setStallTimeoutMinutes(
      activeWorkspace.stallTimeoutMs <= 0
        ? 0
        : Math.max(0.02, Number((activeWorkspace.stallTimeoutMs / 60_000).toFixed(2))),
    );
    setStallTimeoutDirty(false);
    setAutoStartPanes(activeWorkspace.autoStartPanes);
    setVerifyCommands(activeWorkspace.verifyCommands.map((v) => ({ ...v })));
    setConfirmDelete(false);
  }, [activeWorkspace]);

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

  return (
    <section
      id="settings-guardrails"
      data-testid="guardrails-section"
      className="space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5"
    >
      <div>
        <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
          <Shield className="h-4 w-4 text-amber-500" />
          <span>Guardrails & Workspace Policy</span>
        </h3>
        <p className="mt-0.5 text-xs text-[var(--text-muted)]">
          Lightweight safety boundaries: isolated worktree, bounded review rounds with automatic
          Advisor escalation, human-typing shield, and optional deterministic verification steps.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              Workspace Name
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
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
              className="font-mono-code w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              Worktree Base Dir (optional)
            </label>
            <input
              type="text"
              value={worktreeBaseDir}
              onChange={(e) => setWorktreeBaseDir(e.target.value)}
              placeholder=".24hours/worktrees"
              className="font-mono-code w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              Max Review Rounds (before Advisor)
            </label>
            <input
              type="number"
              min={1}
              max={10}
              data-testid="guardrails-max-rounds"
              value={maxReviewRounds}
              onChange={(e) => setMaxReviewRounds(Number(e.target.value))}
              className="font-mono-code w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              Human-Typing Shield (seconds)
            </label>
            <input
              type="number"
              min={0}
              max={300}
              data-testid="guardrails-draft-wait"
              value={draftWaitSeconds}
              onChange={(e) => setDraftWaitSeconds(Number(e.target.value))}
              className="font-mono-code w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            />
          </div>

          <div>
            <label className="mb-1 flex items-center justify-between text-xs font-medium text-[var(--text-secondary)]">
              <span>Stall Watchdog Timeout (minutes)</span>
              <span className="text-[10px] font-normal text-[var(--text-muted)]">
                {stallTimeoutMinutes <= 0 ? 'Disabled' : '0 = disabled'}
              </span>
            </label>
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
              className="font-mono-code w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            />
          </div>
        </div>

        {/* Review Mode & Merge Authority Governance */}
        <div className="grid grid-cols-1 gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/60 p-3.5 sm:grid-cols-2">
          <div className="space-y-1">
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
              className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            >
              <option value="single">Single Reviewer (Default)</option>
              <option value="dual_consensus">Dual Consensus (All Reviewers Must Approve)</option>
              <option value="advisor_synthesizes">Advisor Synthesizes (Multi-Reviewer)</option>
            </select>
            <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
              {REVIEW_MODE_DESCRIPTIONS[reviewMode]}
            </p>
          </div>

          <div className="space-y-1">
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
              className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            >
              <option value="human">Human Only (Default · Recommended)</option>
              <option value="advisor">Advisor Autonomous (Verified Advisor Pane)</option>
              <option value="either">Human or Advisor</option>
            </select>
            <p
              className={`text-[11px] leading-relaxed ${
                mergeAuthority === 'human'
                  ? 'text-[var(--text-muted)]'
                  : 'text-amber-700 dark:text-amber-300'
              }`}
            >
              {MERGE_AUTHORITY_DESCRIPTIONS[mergeAuthority]}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap gap-5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/70 px-3.5 py-2.5 text-xs text-[var(--text-primary)]">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={worktreeEnabled}
              onChange={(e) => setWorktreeEnabled(e.target.checked)}
              className="h-3.5 w-3.5 accent-emerald-500"
            />
            <span>Isolate coding panes in dedicated Git worktree</span>
          </label>

          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={autoStartPanes}
              onChange={(e) => setAutoStartPanes(e.target.checked)}
              className="h-3.5 w-3.5 accent-emerald-500"
            />
            <span>Auto-start squad panes on workspace boot</span>
          </label>
        </div>

        {/* Optional Verify Commands Editor */}
        <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/60 p-3.5">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                Optional Verify Commands
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                Leave empty to let agents run project checks freely, or add deterministic commands
                for the SHA-bound merge gate.
              </div>
            </div>
            <button
              type="button"
              data-testid="add-verify-command"
              onClick={addVerifyCommand}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
            >
              <Plus className="h-3 w-3" />
              <span>Add Command</span>
            </button>
          </div>

          {verifyCommands.length > 0 && (
            <div className="space-y-2 pt-1">
              {verifyCommands.map((cmd, idx) => (
                <div
                  key={cmd.id}
                  className="grid grid-cols-1 items-center gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 sm:grid-cols-12"
                >
                  <input
                    type="text"
                    value={cmd.name}
                    onChange={(e) => updateVerifyRow(idx, { name: e.target.value })}
                    placeholder="Step Name"
                    className="rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1 text-xs text-[var(--text-primary)] sm:col-span-3"
                  />
                  <input
                    type="text"
                    value={cmd.command}
                    onChange={(e) => updateVerifyRow(idx, { command: e.target.value })}
                    placeholder="e.g. pnpm typecheck && pnpm test"
                    className="font-mono-code rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1 text-xs text-[var(--text-primary)] sm:col-span-6"
                  />
                  <div className="flex items-center justify-between gap-2 sm:col-span-3">
                    <label className="flex cursor-pointer items-center gap-1 text-[11px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={Boolean(cmd.optional)}
                        onChange={(e) => updateVerifyRow(idx, { optional: e.target.checked })}
                        className="h-3 w-3 accent-amber-500"
                      />
                      <span>Optional</span>
                    </label>
                    <button
                      type="button"
                      onClick={() => removeVerifyRow(idx)}
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          {/* Danger zone */}
          <div>
            {!confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="inline-flex items-center gap-1 text-xs font-medium text-rose-500 hover:underline"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Delete workspace</span>
              </button>
            ) : (
              <div className="flex items-center gap-2 text-xs">
                <span className="text-rose-500">Delete &ldquo;{activeWorkspace.name}&rdquo;?</span>
                <button
                  type="button"
                  onClick={() => void deleteWorkspace(activeWorkspace.id)}
                  className="rounded bg-rose-600 px-2.5 py-1 font-medium text-white hover:bg-rose-500"
                >
                  Confirm Delete
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="text-[var(--text-muted)] hover:underline"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>

          <button
            type="submit"
            data-testid="save-guardrails-button"
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            <span>{saving ? 'Saving...' : 'Save Policy'}</span>
          </button>
        </div>
      </form>
    </section>
  );
}
