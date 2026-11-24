import { useState, useEffect, useCallback, useId, useRef, type FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  Layers,
  Loader2,
  Rocket,
  SearchCheck,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_DRAFT_WAIT_MS,
  DEFAULT_MAX_REVIEW_ROUNDS,
  SQUAD_TEMPLATES,
  type InspectRepoResponse,
  type PaneConfig,
  type SquadTemplate,
} from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { ROLE_META } from '../../utils/format';
import { formatPausedRepoConfigFields } from './SecurityBanners';

interface WorkspaceCreatorFormProps {
  onSuccess?: () => void;
  onCancel?: () => void;
  compact?: boolean;
}

type EditablePaneDraft = Omit<PaneConfig, 'id' | 'workspaceId'>;

export function WorkspaceCreatorForm({
  onSuccess,
  onCancel,
  compact = false,
}: WorkspaceCreatorFormProps) {
  const formId = useId();
  const adapters = useAppStore((s) => s.adapters);
  const templates = useAppStore((s) => s.templates);
  const createWorkspace = useAppStore((s) => s.createWorkspace);
  const inspectRepo = useAppStore((s) => s.inspectRepo);
  const pushToast = useAppStore((s) => s.pushToast);

  const availableTemplates: readonly SquadTemplate[] =
    templates.length > 0 ? templates : SQUAD_TEMPLATES;

  const [name, setName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [branchManuallyEdited, setBranchManuallyEdited] = useState(false);
  const branchManuallyEditedRef = useRef(false);
  const [templateId, setTemplateId] = useState<string>(availableTemplates[0]?.id ?? 'squad-3pane');
  const [paneDrafts, setPaneDrafts] = useState<EditablePaneDraft[]>(() =>
    (availableTemplates[0]?.panes ?? []).map((p) => ({ ...p })),
  );
  const [panesManuallyEdited, setPanesManuallyEdited] = useState(false);
  const [worktreeEnabled, setWorktreeEnabled] = useState(true);
  const [maxReviewRounds, setMaxReviewRounds] = useState<number>(DEFAULT_MAX_REVIEW_ROUNDS);
  const [autoStartPanes, setAutoStartPanes] = useState(true);
  const [trustRepoConfig, setTrustRepoConfig] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [inspectedRepo, setInspectedRepo] = useState<{
    path: string;
    result: InspectRepoResponse;
  } | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const inspectReqIdRef = useRef(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runInspectRepo = useCallback(
    async (rawPath: string) => {
      const trimmed = rawPath.trim();
      if (!trimmed) {
        inspectReqIdRef.current += 1;
        setInspecting(false);
        setInspectedRepo(null);
        setInspectError(null);
        return;
      }

      const reqId = ++inspectReqIdRef.current;
      setInspecting(true);
      setInspectError(null);
      try {
        const result = await inspectRepo(trimmed);
        if (inspectReqIdRef.current !== reqId) return;
        setInspectedRepo({ path: trimmed, result });
        if (result.valid && result.defaultBranch && !branchManuallyEditedRef.current) {
          setDefaultBranch(result.defaultBranch);
        }
      } catch (err) {
        if (inspectReqIdRef.current !== reqId) return;
        setInspectedRepo(null);
        setInspectError(err instanceof Error ? err.message : String(err));
      } finally {
        if (inspectReqIdRef.current === reqId) {
          setInspecting(false);
        }
      }
    },
    [inspectRepo],
  );

  // Debounced auto-inspection when repoPath changes
  useEffect(() => {
    const trimmed = repoPath.trim();
    if (!trimmed) {
      inspectReqIdRef.current += 1;
      setInspecting(false);
      setInspectedRepo(null);
      setInspectError(null);
      return;
    }
    if (inspectedRepo?.path === trimmed) return;

    const timer = window.setTimeout(() => {
      void runInspectRepo(trimmed);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [repoPath, inspectedRepo?.path, runInspectRepo]);

  // Sync template pane selection when templateId changes, favoring detected CLIs when defaults are missing
  useEffect(() => {
    const tmpl = availableTemplates.find((t) => t.id === templateId) ?? availableTemplates[0];
    if (!tmpl) return;

    const detectedNonShell = adapters.filter((a) => a.detected && a.id !== 'shell');
    setPaneDrafts(
      tmpl.panes.map((p) => {
        const match = adapters.find((a) => a.id === p.adapterId);
        if (match?.detected || adapters.length === 0) {
          return { ...p };
        }
        const fallback = detectedNonShell[0]?.id ?? 'shell';
        return { ...p, adapterId: fallback };
      }),
    );
  }, [templateId, availableTemplates, adapters]);

  const canBrowseDirectory = Boolean(window.twentyFourHours?.pickDirectory);

  const handleRepoPathChange = (nextPath: string) => {
    setRepoPath(nextPath);
    setTrustRepoConfig(false);
    setInspectError(null);
    if (inspectedRepo && inspectedRepo.path !== nextPath.trim()) {
      setInspectedRepo(null);
    }
  };

  const handleBrowse = async () => {
    if (!window.twentyFourHours?.pickDirectory) return;
    try {
      const picked = await window.twentyFourHours.pickDirectory();
      if (picked) {
        handleRepoPathChange(picked);
        if (!name.trim()) {
          const segments = picked.replace(/[\\/]+$/, '').split(/[\\/]/);
          const inferred = segments[segments.length - 1];
          if (inferred) setName(inferred);
        }
        void runInspectRepo(picked);
      }
    } catch {
      pushToast({ title: 'Directory picker cancelled', tone: 'info' });
    }
  };

  const handlePaneField = (
    idx: number,
    patch: Partial<EditablePaneDraft>,
  ) => {
    setPanesManuallyEdited(true);
    setPaneDrafts((prev) => prev.map((p, i) => (i === idx ? { ...p, ...patch } : p)));
  };

  const trimmedRepoPath = repoPath.trim();
  const currentInspection =
    inspectedRepo && inspectedRepo.path === trimmedRepoPath ? inspectedRepo.result : null;
  const repoInvalidMessage =
    currentInspection && !currentInspection.valid
      ? currentInspection.error ||
        (!currentInspection.exists
          ? 'Directory does not exist.'
          : !currentInspection.isGitRepo
            ? 'Directory is not a valid Git repository.'
            : 'Invalid repository path.')
      : inspectError;
  const hasUntrustedExecConfig = Boolean(
    currentInspection?.valid &&
      currentInspection.hasRepoConfig &&
      currentInspection.repoConfigHasExecFields,
  );
  const hasCustomRepoPanes = Boolean(
    hasUntrustedExecConfig && currentInspection?.repoConfigSummary?.hasCustomPaneCommands,
  );
  const useTrustedRepoPanes = hasCustomRepoPanes && trustRepoConfig && !panesManuallyEdited;
  const pausedRepoFields = currentInspection?.repoConfigSummary
    ? formatPausedRepoConfigFields(currentInspection.repoConfigSummary)
    : [];

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('Workspace name is required.');
      return;
    }
    if (!trimmedRepoPath) {
      setError('Repository path is required.');
      return;
    }
    if (currentInspection && !currentInspection.valid) {
      setError(repoInvalidMessage || 'Repository path must be a valid Git repository.');
      return;
    }

    setSubmitting(true);
    try {
      const selectedTemplate = availableTemplates.find((t) => t.id === templateId);
      await createWorkspace({
        name: name.trim(),
        repoPath: trimmedRepoPath,
        defaultBranch: defaultBranch.trim() || 'main',
        squadTemplateId: useTrustedRepoPanes ? undefined : templateId,
        reviewMode: useTrustedRepoPanes ? undefined : selectedTemplate?.defaultReviewMode,
        panes: useTrustedRepoPanes ? undefined : paneDrafts,
        worktreeEnabled,
        maxReviewRounds: Math.max(1, Math.min(10, Number(maxReviewRounds) || 2)),
        draftWaitMs: DEFAULT_DRAFT_WAIT_MS,
        autoStartPanes,
        trustRepoConfig: hasUntrustedExecConfig ? trustRepoConfig : undefined,
      });
      onSuccess?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className={compact ? 'space-y-4' : 'space-y-5'}>
      {error && (
        <div
          data-testid="workspace-form-error"
          className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300"
        >
          {error}
        </div>
      )}

      {/* Workspace Name + Branch */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="sm:col-span-2">
          <label
            htmlFor={`${formId}-name`}
            className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
          >
            Workspace Name
          </label>
          <input
            id={`${formId}-name`}
            name="workspaceName"
            type="text"
            data-testid="workspace-name-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. my-service"
            className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-emerald-500 focus:outline-none"
          />
        </div>
        <div>
          <label
            htmlFor={`${formId}-branch`}
            className="mb-1 flex items-center justify-between text-xs font-medium text-[var(--text-secondary)]"
          >
            <span>Default Branch</span>
            {currentInspection?.valid &&
              currentInspection.defaultBranch &&
              !branchManuallyEdited && (
                <span className="text-[10px] font-normal text-emerald-600 dark:text-emerald-400">
                  auto-detected
                </span>
              )}
          </label>
          <input
            id={`${formId}-branch`}
            name="defaultBranch"
            type="text"
            data-testid="workspace-branch-input"
            value={defaultBranch}
            onChange={(e) => {
              branchManuallyEditedRef.current = true;
              setBranchManuallyEdited(true);
              setDefaultBranch(e.target.value);
            }}
            placeholder="main"
            className="font-mono-code w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
          />
        </div>
      </div>

      {/* Repo Path */}
      <div className="space-y-2">
        <label
          htmlFor={`${formId}-repo-path`}
          className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
        >
          Git Repository Path
        </label>
        <div className="flex gap-2">
          <input
            id={`${formId}-repo-path`}
            name="repoPath"
            type="text"
            data-testid="workspace-repo-input"
            value={repoPath}
            onChange={(e) => handleRepoPathChange(e.target.value)}
            onBlur={() => {
              if (trimmedRepoPath && inspectedRepo?.path !== trimmedRepoPath) {
                void runInspectRepo(trimmedRepoPath);
              }
            }}
            placeholder="/path/to/your/git/repo"
            className={`font-mono-code flex-1 rounded-md border bg-[var(--bg-app)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none ${
              repoInvalidMessage
                ? 'border-rose-500/70 focus:border-rose-500'
                : currentInspection?.valid
                  ? 'border-emerald-500/60 focus:border-emerald-500'
                  : 'border-[var(--border-strong)] focus:border-emerald-500'
            }`}
          />
          <button
            type="button"
            data-testid="workspace-inspect-repo-button"
            disabled={!trimmedRepoPath || inspecting}
            onClick={() => void runInspectRepo(repoPath)}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-app)] disabled:opacity-50"
            title="Validate Git repository and detect default branch"
          >
            {inspecting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-500" />
            ) : (
              <SearchCheck className="h-3.5 w-3.5 text-emerald-500" />
            )}
            <span>Inspect</span>
          </button>
          {canBrowseDirectory && (
            <button
              type="button"
              data-testid="workspace-browse-button"
              onClick={handleBrowse}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-app)]"
            >
              <FolderOpen className="h-3.5 w-3.5 text-emerald-500" />
              <span>Browse</span>
            </button>
          )}
        </div>

        {/* Inline repo validation status */}
        {repoInvalidMessage && (
          <div
            data-testid="repo-validation-error"
            className="flex items-start gap-1.5 rounded-md border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-600 dark:text-rose-300"
          >
            <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{repoInvalidMessage}</span>
          </div>
        )}

        {currentInspection?.valid && (
          <div
            data-testid="repo-validation-ok"
            className="flex flex-wrap items-center gap-2 text-[11px] text-emerald-700 dark:text-emerald-300"
          >
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>
              Valid Git repository
              {currentInspection.defaultBranch
                ? ` · detected branch: ${currentInspection.defaultBranch}`
                : ''}
            </span>
          </div>
        )}

        {/* Untrusted .24hours/workspace.json confirmation */}
        {hasUntrustedExecConfig && (
          <div
            data-testid="repo-config-trust-panel"
            className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-950 dark:text-amber-100"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div className="space-y-0.5">
                <div className="font-semibold">
                  Repository defines executable or custom pane settings in{' '}
                  <code className="font-mono-code text-[11px]">
                    {currentInspection?.repoConfigSummary?.sourcePath || '.24hours/workspace.json'}
                  </code>
                </div>
                <p className="text-[11px] text-amber-900 dark:text-amber-200/90">
                  {pausedRepoFields.length > 0
                    ? `Contains: ${pausedRepoFields.join(', ')}, plus repo autoStartPanes if configured. `
                    : 'Custom pane command/args/env/systemPrompt/cwd, verifyCommands, patrols, and autoStartPanes are present. '}
                  All remain paused until trusted — leave unchecked for untrusted third-party
                  repositories (you can review and trust later).
                </p>
              </div>
            </div>
            <label
              htmlFor={`${formId}-trust-repo-config`}
              className="flex cursor-pointer items-start gap-2 pl-6 text-[11px] font-medium"
            >
              <input
                id={`${formId}-trust-repo-config`}
                name="trustRepoConfig"
                type="checkbox"
                data-testid="trust-repo-config-checkbox"
                checked={trustRepoConfig}
                onChange={(e) => setTrustRepoConfig(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded accent-amber-600"
              />
              <span>
                Trust &amp; apply repo-defined pane{' '}
                <code className="font-mono-code">command</code>/
                <code className="font-mono-code">args</code>/
                <code className="font-mono-code">env</code>/
                <code className="font-mono-code">systemPrompt</code>/
                <code className="font-mono-code">cwd</code>, verify commands, patrols, and
                auto-start settings on workspace creation
              </span>
            </label>
            {hasCustomRepoPanes && trustRepoConfig && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 pl-6 text-[11px] text-amber-900 dark:text-amber-200">
                <span>
                  {useTrustedRepoPanes
                    ? 'Applying custom panes directly from .24hours/workspace.json (selecting a template or editing roles below overrides the layout while still merging trusted command/args/env/systemPrompt/cwd).'
                    : 'Custom template/roles selected — trusted repo pane command/args/env/systemPrompt/cwd will still merge onto matching panes.'}
                </span>
                {panesManuallyEdited && (
                  <button
                    type="button"
                    data-testid="use-repo-panes-button"
                    onClick={() => setPanesManuallyEdited(false)}
                    className="shrink-0 rounded border border-amber-600/40 bg-amber-600/15 px-2 py-0.5 text-[11px] font-medium text-amber-950 hover:bg-amber-600/25 dark:text-amber-100"
                  >
                    Use repo panes
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Squad Template cards */}
      <div>
        <div className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
          Squad Template
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {availableTemplates.map((tmpl) => {
            const selected = tmpl.id === templateId;
            return (
              <button
                key={tmpl.id}
                type="button"
                data-testid={`squad-template-${tmpl.id}`}
                onClick={() => {
                  setPanesManuallyEdited(true);
                  setTemplateId(tmpl.id);
                }}
                className={`flex flex-col rounded-lg border p-2.5 text-left transition ${
                  selected
                    ? 'border-emerald-500/60 bg-emerald-500/10 ring-1 ring-emerald-500/30'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 hover:border-[var(--border-strong)]'
                }`}
              >
                <div className="flex items-start justify-between gap-1.5">
                  <span className="text-xs font-semibold leading-snug text-[var(--text-primary)]">
                    {tmpl.name}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <span className="font-mono-code rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)]">
                      {tmpl.panes.length}p
                    </span>
                    {selected && <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />}
                  </div>
                </div>
                <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-[var(--text-muted)]">
                  {tmpl.description}
                </p>
                {tmpl.defaultReviewMode && tmpl.defaultReviewMode !== 'single' && (
                  <span className="mt-1.5 inline-flex w-fit items-center rounded border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-medium text-cyan-700 dark:text-cyan-300">
                    Review mode: {tmpl.defaultReviewMode.replace(/_/g, ' ')}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Per-role CLI Adapter mapping */}
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <div className="text-xs font-medium text-[var(--text-secondary)]">
            Role → Local CLI Runtime
          </div>
          <span className="text-[11px] text-[var(--text-muted)]">
            {adapters.filter((a) => a.detected).length} detected locally
          </span>
        </div>
        <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-2.5">
          {paneDrafts.map((pane, idx) => {
            const roleMeta = ROLE_META[pane.role] ?? ROLE_META.custom;
            const firstIdxForRole = paneDrafts.findIndex((p) => p.role === pane.role);
            const adapterTestId =
              idx === firstIdxForRole
                ? `role-adapter-${pane.role}`
                : `role-adapter-${pane.role}-${idx}`;
            const adapterFieldId = `${formId}-role-adapter-${idx}`;
            const modelFieldId = `${formId}-role-model-${idx}`;
            return (
              <div
                key={`${pane.role}-${pane.name}-${idx}`}
                className="grid grid-cols-1 items-center gap-2 sm:grid-cols-12"
              >
                <div className="flex min-w-0 items-center gap-1.5 sm:col-span-3">
                  <span
                    className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${roleMeta.badgeClass}`}
                  >
                    {roleMeta.shortLabel}
                  </span>
                  <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                    {pane.name}
                  </span>
                  {pane.tab && (
                    <span className="shrink-0 rounded bg-[var(--bg-surface)] px-1 py-0.5 text-[9px] font-medium text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)]">
                      {pane.tab}
                    </span>
                  )}
                </div>

                <div className="sm:col-span-5">
                  <label htmlFor={adapterFieldId} className="sr-only">
                    {pane.name} CLI runtime
                  </label>
                  <select
                    id={adapterFieldId}
                    name={`paneAdapter-${idx}`}
                    data-testid={adapterTestId}
                    value={pane.adapterId}
                    onChange={(e) => handlePaneField(idx, { adapterId: e.target.value })}
                    className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
                  >
                    {adapters.length > 0 ? (
                      adapters.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.detected ? '● ' : '○ '}
                          {a.name}
                          {a.version ? ` (${a.version})` : a.detected ? ' (ready)' : ' (not found)'}
                        </option>
                      ))
                    ) : (
                      <>
                        <option value="claude">Claude Code</option>
                        <option value="codex">Codex CLI</option>
                        <option value="agy">Antigravity CLI (agy)</option>
                        <option value="omp">Oh My Pi (omp)</option>
                        <option value="opencode">OpenCode</option>
                        <option value="gemini">Gemini CLI</option>
                        <option value="pi">Pi Agent</option>
                        <option value="shell">Interactive Shell</option>
                      </>
                    )}
                  </select>
                </div>

                <div className="sm:col-span-4">
                  <label htmlFor={modelFieldId} className="sr-only">
                    {pane.name} model override
                  </label>
                  <input
                    id={modelFieldId}
                    name={`paneModel-${idx}`}
                    type="text"
                    value={pane.model ?? ''}
                    onChange={(e) =>
                      handlePaneField(idx, { model: e.target.value || undefined })
                    }
                    placeholder="Model (optional)"
                    className="font-mono-code w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-emerald-500 focus:outline-none"
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Guardrails row */}
      <div className="grid grid-cols-1 gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 sm:grid-cols-3">
        <label
          htmlFor={`${formId}-worktree-enabled`}
          className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-primary)]"
        >
          <input
            id={`${formId}-worktree-enabled`}
            name="worktreeEnabled"
            type="checkbox"
            data-testid="workspace-worktree-toggle"
            checked={worktreeEnabled}
            onChange={(e) => setWorktreeEnabled(e.target.checked)}
            className="h-3.5 w-3.5 rounded accent-emerald-500"
          />
          <span className="flex items-center gap-1">
            <Layers className="h-3.5 w-3.5 text-emerald-500" />
            Worktree Isolation
          </span>
        </label>

        <label
          htmlFor={`${formId}-auto-start`}
          className="flex cursor-pointer items-center gap-2 text-xs text-[var(--text-primary)]"
        >
          <input
            id={`${formId}-auto-start`}
            name="autoStartPanes"
            type="checkbox"
            checked={autoStartPanes}
            onChange={(e) => setAutoStartPanes(e.target.checked)}
            className="h-3.5 w-3.5 rounded accent-emerald-500"
          />
          <span className="flex items-center gap-1">
            <Sparkles className="h-3.5 w-3.5 text-cyan-500" />
            Launch Panes Immediately
          </span>
        </label>

        <div className="flex items-center justify-between gap-2 text-xs">
          <label htmlFor={`${formId}-max-rounds`} className="text-[var(--text-secondary)]">
            Max Review Rounds
          </label>
          <input
            id={`${formId}-max-rounds`}
            name="maxReviewRounds"
            type="number"
            min={1}
            max={10}
            data-testid="workspace-max-rounds-input"
            value={maxReviewRounds}
            onChange={(e) => setMaxReviewRounds(Number(e.target.value))}
            className="font-mono-code w-16 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-center text-xs text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
          />
        </div>
      </div>

      {/* Submit */}
      <div className="flex items-center justify-end gap-2 pt-1">
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md border border-[var(--border-subtle)] px-3 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            Cancel
          </button>
        )}
        <button
          type="submit"
          data-testid="create-workspace-submit"
          disabled={submitting}
          className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-emerald-500 disabled:opacity-50"
        >
          <Rocket className="h-3.5 w-3.5" />
          <span>{submitting ? 'Launching Squad...' : 'Create & Launch Squad'}</span>
        </button>
      </div>
    </form>
  );
}

export function NewWorkspaceModal() {
  const open = useAppStore((s) => s.newWorkspaceModalOpen);
  const setOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);

  if (!open) return null;

  return (
    <div
      data-testid="new-workspace-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              Create Engineering Workspace
            </h2>
            <p className="text-xs text-[var(--text-muted)]">
              Configure persistent interactive panes inside an isolated Git worktree.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-5">
          <WorkspaceCreatorForm
            onSuccess={() => setOpen(false)}
            onCancel={() => setOpen(false)}
          />
        </div>
      </div>
    </div>
  );
}
