import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ChevronRight,
  FolderGit2,
  Info,
  Plus,
  RotateCcw,
  Save,
  Trash2,
} from 'lucide-react';
import {
  DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
  DEFAULT_ADVISOR_WATCHDOG_ENABLED,
  DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  DEFAULT_AGENT_LANGUAGE,
  DEFAULT_MERGE_AUTHORITY,
  DEFAULT_REVIEW_MODE,
  MAX_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
  MAX_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  MAX_WORKTREE_SETUP_COMMAND_LENGTH,
  MIN_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
  MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
  isValidAdvisorWatchdogCooldownSeconds,
  isValidAdvisorWatchdogIntervalSeconds,
  normalizeWorktreeLinkPaths,
  type AgentLanguage,
  type MergeAuthority,
  type ReviewMode,
  type UpdateWorkspaceRequest,
  type VerifyCommandConfig,
  type WorkspaceConfig,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { toVerifyCommandConfigs } from '../../utils/verifyCommands';
import { Switch } from '../common/Switch';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { useSettingsDraftGuard } from './useSettingsDraftGuard';

const INPUT_CLASS =
  'w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/20';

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
      left.timeoutMs !== right.timeoutMs ||
      (left.cwdScope ?? '') !== (right.cwdScope ?? '')
    ) {
      return false;
    }
  }
  return true;
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function parseRawWorktreeLinkPaths(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseStrictIntegerInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

interface PolicyValues {
  name: string;
  defaultBranch: string;
  worktreeEnabled: boolean;
  worktreeLinkPathsText: string;
  worktreeSetupCommand: string;
  shortTmpDirEnabled: boolean;
  blockGitPush: boolean;
  worktreeBaseDir: string;
  maxReviewRounds: string;
  reviewMode: ReviewMode;
  mergeAuthority: MergeAuthority;
  agentLanguage: AgentLanguage;
  draftWaitSeconds: string;
  stallTimeoutMinutes: string;
  autoStartPanes: boolean;
  advisorWatchdogEnabled: boolean;
  advisorWatchdogIntervalText: string;
  advisorWatchdogCooldownText: string;
}

function policyValues(ws: WorkspaceConfig): PolicyValues {
  return {
    name: ws.name,
    defaultBranch: ws.defaultBranch,
    worktreeEnabled: ws.worktreeEnabled,
    worktreeLinkPathsText: (ws.worktreeLinkPaths ?? []).join('\n'),
    worktreeSetupCommand: ws.worktreeSetupCommand ?? '',
    shortTmpDirEnabled: ws.shortTmpDirEnabled ?? true,
    blockGitPush: ws.blockGitPush ?? true,
    worktreeBaseDir: ws.worktreeBaseDir ?? '',
    maxReviewRounds: String(ws.maxReviewRounds),
    reviewMode: ws.reviewMode ?? DEFAULT_REVIEW_MODE,
    mergeAuthority: ws.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY,
    agentLanguage: ws.agentLanguage ?? DEFAULT_AGENT_LANGUAGE,
    draftWaitSeconds: String(Math.round(ws.draftWaitMs / 1000)),
    stallTimeoutMinutes: String(formatInitialStallMinutes(ws.stallTimeoutMs)),
    autoStartPanes: ws.autoStartPanes,
    advisorWatchdogEnabled: ws.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED,
    advisorWatchdogIntervalText: String(ws.advisorWatchdogIntervalSeconds ?? DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS),
    advisorWatchdogCooldownText: String(ws.advisorWatchdogCooldownSeconds ?? DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS),
  };
}

export function GuardrailsSection() {
  const workspace = useAppStore((s) => s.activeWorkspace);
  return workspace ? <WorkspacePolicy key={workspace.id} activeWorkspace={workspace} /> : null;
}

function WorkspacePolicy({ activeWorkspace }: { activeWorkspace: WorkspaceConfig }) {
  const { t } = useI18n();
  const inspectRepo = useAppStore((s) => s.inspectRepo);
  const updateWorkspace = useAppStore((s) => s.updateWorkspace);
  const deleteWorkspace = useAppStore((s) => s.deleteWorkspace);
  const saved = useMemo(() => policyValues(activeWorkspace), [activeWorkspace]);
  // Untouched fields follow incoming workspace updates, even while another field is being edited.
  const [draft, setDraft] = useState<Partial<PolicyValues>>({});
  const [verifyDraft, setVerifyDraft] = useState<{ baseline: VerifyCommandConfig[]; steps: VerifyCommandConfig[] } | null>(null);
  const savedChecks = activeWorkspace.verifyCommands;
  const verifyCommands = verifyDraft?.steps ?? savedChecks;
  const checksChanged = verifyDraft !== null && !areVerifyCommandsEqual(verifyCommands, savedChecks);
  const checksConflict = checksChanged && !areVerifyCommandsEqual(verifyDraft.baseline, savedChecks);
  const [saveError, setSaveError] = useState<string | null>(null);
  const {
    name, defaultBranch, worktreeEnabled, worktreeLinkPathsText, worktreeSetupCommand,
    shortTmpDirEnabled, blockGitPush, worktreeBaseDir, maxReviewRounds, reviewMode,
    mergeAuthority, agentLanguage, draftWaitSeconds, stallTimeoutMinutes, autoStartPanes, advisorWatchdogEnabled,
    advisorWatchdogIntervalText, advisorWatchdogCooldownText,
  } = { ...saved, ...draft };

  useEffect(() => {
    setDraft((previous) => {
      let remaining = previous;
      for (const key of Object.keys(previous) as (keyof PolicyValues)[]) {
        if (previous[key] !== saved[key]) continue;
        if (remaining === previous) remaining = { ...previous };
        delete remaining[key];
      }
      return remaining;
    });
  }, [saved]);

  useEffect(() => {
    if (verifyDraft && !checksChanged) setVerifyDraft(null);
  }, [verifyDraft, checksChanged]);

  function setField<K extends keyof PolicyValues>(key: K, value: PolicyValues[K]) {
    setSaveError(null);
    setDraft((previous) => {
      if (value !== saved[key]) return { ...previous, [key]: value };
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }

  function editChecks(steps: VerifyCommandConfig[]) {
    setSaveError(null);
    setVerifyDraft(areVerifyCommandsEqual(steps, savedChecks) ? null : {
      baseline: verifyDraft?.baseline ?? savedChecks,
      steps,
    });
  }

  function resetDraft() {
    setDraft({});
    setVerifyDraft(null);
    setSaveError(null);
  }

  const [saving, setSaving] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [recommendedVerifyCommands, setRecommendedVerifyCommands] = useState<string[]>([]);

  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deletingWorkspace, setDeletingWorkspace] = useState(false);

  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    const repoPath = activeWorkspace?.repoPath?.trim();
    if (!repoPath) {
      setRecommendedVerifyCommands([]);
      return;
    }
    let cancelled = false;
    setRecommendedVerifyCommands([]);
    void inspectRepo(repoPath)
      .then((result) => {
        if (cancelled) return;
        setRecommendedVerifyCommands(
          result.valid && Array.isArray(result.recommendedVerifyCommands)
            ? result.recommendedVerifyCommands
            : [],
        );
      })
      .catch(() => {
        if (!cancelled) setRecommendedVerifyCommands([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeWorkspace?.id, activeWorkspace?.repoPath, inspectRepo]);

  const linkPathsValidation = useMemo(
    () => normalizeWorktreeLinkPaths(parseRawWorktreeLinkPaths(worktreeLinkPathsText)),
    [worktreeLinkPathsText],
  );

  const parsedAdvisorWatchdogInterval = useMemo(
    () => parseStrictIntegerInput(advisorWatchdogIntervalText),
    [advisorWatchdogIntervalText],
  );
  const advisorWatchdogIntervalValid =
    parsedAdvisorWatchdogInterval !== null &&
    isValidAdvisorWatchdogIntervalSeconds(parsedAdvisorWatchdogInterval);

  const parsedAdvisorWatchdogCooldown = useMemo(
    () => parseStrictIntegerInput(advisorWatchdogCooldownText),
    [advisorWatchdogCooldownText],
  );
  const advisorWatchdogCooldownValid =
    parsedAdvisorWatchdogCooldown !== null &&
    isValidAdvisorWatchdogCooldownSeconds(parsedAdvisorWatchdogCooldown);

  const setupCommandTooLong = worktreeSetupCommand.length > MAX_WORKTREE_SETUP_COMMAND_LENGTH;
  const rounds = parseStrictIntegerInput(maxReviewRounds);
  const draftWait = parseStrictIntegerInput(draftWaitSeconds);
  const stallMinutes = Number(stallTimeoutMinutes);
  const roundsInvalid = draft.maxReviewRounds !== undefined && (rounds === null || rounds < 1 || rounds > 10);
  const waitInvalid = draft.draftWaitSeconds !== undefined && (draftWait === null || draftWait > 300);
  const stallInvalid = draft.stallTimeoutMinutes !== undefined &&
    (!stallTimeoutMinutes.trim() || !Number.isFinite(stallMinutes) || stallMinutes < 0 || stallMinutes > 180);
  const hasAdvisor = activeWorkspace.panes.some(p => p.role === 'advisor');
  const missingAdvisor = !hasAdvisor && (reviewMode === 'adaptive' || mergeAuthority === 'advisor');
  const advancedInvalid = roundsInvalid || waitInvalid || stallInvalid ||
    (worktreeEnabled && (!linkPathsValidation.ok || setupCommandTooLong)) ||
    (advisorWatchdogEnabled && (!advisorWatchdogIntervalValid || !advisorWatchdogCooldownValid));
  const hasValidationErrors = advancedInvalid || checksConflict || !name.trim() || !defaultBranch.trim() ||
    verifyCommands.some((step) => !step.name.trim() || !step.command.trim());

  useEffect(() => {
    if (advancedInvalid) {
      setAdvancedOpen(true);
    }
  }, [advancedInvalid]);

  const existingCommandSet = useMemo(
    () => new Set(verifyCommands.map((v) => v.command.trim()).filter(Boolean)),
    [verifyCommands],
  );
  const missingRecommendedCommands = useMemo(
    () => recommendedVerifyCommands.filter((cmd) => !existingCommandSet.has(cmd.trim())),
    [recommendedVerifyCommands, existingCommandSet],
  );

  const patch: UpdateWorkspaceRequest = {};
  if (draft.name !== undefined && name.trim() !== saved.name) patch.name = name.trim();
  if (draft.defaultBranch !== undefined && defaultBranch.trim() !== saved.defaultBranch) patch.defaultBranch = defaultBranch.trim();
  if (worktreeEnabled !== saved.worktreeEnabled) patch.worktreeEnabled = worktreeEnabled;
  if (worktreeEnabled && draft.worktreeLinkPathsText !== undefined && linkPathsValidation.ok &&
      !areStringArraysEqual(linkPathsValidation.data, activeWorkspace.worktreeLinkPaths ?? [])) {
    patch.worktreeLinkPaths = linkPathsValidation.data;
  }
  if (worktreeEnabled && draft.worktreeSetupCommand !== undefined && worktreeSetupCommand.trim() !== saved.worktreeSetupCommand) {
    patch.worktreeSetupCommand = worktreeSetupCommand.trim() || null;
  }
  if (worktreeEnabled && draft.worktreeBaseDir !== undefined && worktreeBaseDir.trim() !== saved.worktreeBaseDir) {
    patch.worktreeBaseDir = worktreeBaseDir.trim() || null;
  }
  if (shortTmpDirEnabled !== saved.shortTmpDirEnabled) patch.shortTmpDirEnabled = shortTmpDirEnabled;
  if (blockGitPush !== saved.blockGitPush) patch.blockGitPush = blockGitPush;
  if (reviewMode !== saved.reviewMode) patch.reviewMode = reviewMode;
  if (mergeAuthority !== saved.mergeAuthority) patch.mergeAuthority = mergeAuthority;
  if (agentLanguage !== saved.agentLanguage) patch.agentLanguage = agentLanguage;
  if (rounds !== null && rounds !== activeWorkspace.maxReviewRounds) patch.maxReviewRounds = rounds;
  if (draft.draftWaitSeconds !== undefined && draftWait !== null && draftWait !== Number(saved.draftWaitSeconds)) {
    patch.draftWaitMs = draftWait * 1000;
  }
  if (draft.stallTimeoutMinutes !== undefined && stallMinutes !== Number(saved.stallTimeoutMinutes)) {
    patch.stallTimeoutMs = stallMinutes > 0 ? Math.max(1_000, Math.round(stallMinutes * 60_000)) : 0;
  }
  if (autoStartPanes !== saved.autoStartPanes) patch.autoStartPanes = autoStartPanes;
  const watchdogChanged = advisorWatchdogEnabled !== saved.advisorWatchdogEnabled;
  if (watchdogChanged) patch.advisorWatchdogEnabled = advisorWatchdogEnabled;
  if (advisorWatchdogEnabled && parsedAdvisorWatchdogInterval !== null &&
      (watchdogChanged || parsedAdvisorWatchdogInterval !== Number(saved.advisorWatchdogIntervalText))) {
    patch.advisorWatchdogIntervalSeconds = parsedAdvisorWatchdogInterval;
  }
  if (advisorWatchdogEnabled && parsedAdvisorWatchdogCooldown !== null &&
      (watchdogChanged || parsedAdvisorWatchdogCooldown !== Number(saved.advisorWatchdogCooldownText))) {
    patch.advisorWatchdogCooldownSeconds = parsedAdvisorWatchdogCooldown;
  }
  if (checksChanged) patch.verifyCommands = verifyCommands;
  const isDirty = Object.keys(patch).length > 0 || (hasValidationErrors && Object.keys(draft).length > 0);
  useSettingsDraftGuard(isDirty && !saving, resetDraft);

  const reviewModeShortMap: Record<ReviewMode, string> = {
    single: t('settings.policy.reviewModeShort.single'),
    dual_consensus: t('settings.policy.reviewModeShort.dual_consensus'),
    advisor_synthesizes: t('settings.policy.reviewModeShort.advisor_synthesizes'),
    adaptive: t('settings.policy.reviewModeShort.adaptive'),
  };

  const reviewModeDescMap: Record<ReviewMode, string> = {
    single: t('settings.policy.reviewModeDesc.single'),
    dual_consensus: t('settings.policy.reviewModeDesc.dual_consensus'),
    advisor_synthesizes: t('settings.policy.reviewModeDesc.advisor_synthesizes'),
    adaptive: t('settings.policy.reviewModeDesc.adaptive'),
  };

  const mergeAuthorityDescMap: Record<MergeAuthority, string> = {
    human: t('settings.policy.mergeAuthorityDesc.human'),
    advisor: t('settings.policy.mergeAuthorityDesc.advisor'),
    either: t('settings.policy.mergeAuthorityDesc.either'),
  };

  const advancedSummary = [
    reviewModeShortMap[reviewMode],
    t('settings.policy.summaryRounds', { count: maxReviewRounds }),
    t('settings.policy.summaryShield', { seconds: draftWaitSeconds }),
    Number(stallTimeoutMinutes) <= 0
      ? t('settings.policy.summaryWatchdogOff')
      : t('settings.policy.summaryWatchdog', { minutes: stallTimeoutMinutes }),
    !blockGitPush ? t('settings.policy.summaryPushUnblocked') : undefined,
  ]
    .filter((item): item is string => Boolean(item))
    .join(' · ');

  const enableRecommendedVerifyCommands = () => {
    if (missingRecommendedCommands.length === 0) return;
    editChecks([
      ...verifyCommands,
      ...toVerifyCommandConfigs(missingRecommendedCommands, verifyCommands),
    ]);
  };

  const addVerifyCommand = () => {
    editChecks([
      ...verifyCommands,
      {
        id: `verify-${Date.now()}-${verifyCommands.length + 1}`,
        name: t('settings.policy.verifyDefaultName'),
        command: 'pnpm test',
        timeoutMs: 120_000,
        optional: false,
      },
    ]);
  };

  const updateVerifyRow = (idx: number, patch: Partial<VerifyCommandConfig>) => {
    editChecks(verifyCommands.map((v, i) => (i === idx ? { ...v, ...patch } : v)));
  };

  const removeVerifyRow = (idx: number) => {
    editChecks(verifyCommands.filter((_, i) => i !== idx));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || !isDirty || hasValidationErrors) return;
    setSaving(true);
    try {
      await updateWorkspace(patch);
      resetDraft();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : t('settings.saveError'));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDeleteWorkspace = async () => {
    if (deletingWorkspace) return;
    setDeletingWorkspace(true);
    setDeleteError(null);
    try {
      await deleteWorkspace(activeWorkspace.id);
      setDeleteDialogOpen(false);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : t('settings.deleteError'));
    } finally {
      setDeletingWorkspace(false);
    }
  };

  return (
    <section id="settings-guardrails" data-testid="guardrails-section" className="@container space-y-5">
      <div className="min-w-0">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="shrink-0 text-base font-semibold leading-6 tracking-[-0.02em] text-[var(--text-primary)]">
            {t('settings.tab.policy')}
          </h3>
          <span
            data-testid="policy-workspace-scope-badge"
            title={activeWorkspace.name}
            className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--accent-fg)] lg:@[46rem]/settings:hidden"
          >
            <FolderGit2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{activeWorkspace.name}</span>
          </span>
        </div>
        <p className="mt-1 text-xs [overflow-wrap:anywhere] text-[var(--text-muted)]">
          {t('settings.policy.subtitle', { name: activeWorkspace.name })}
        </p>
      </div>

      <form onSubmit={handleSubmit} noValidate aria-busy={saving}>
        <fieldset disabled={saving} className="min-w-0 space-y-6">
        {/* Card 1: Workspace & Git */}
        <div className="space-y-2">
          <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
            {t('settings.policy.workspaceGit')}
          </h4>
          <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {/* Row 1: Workspace Name + Default Target Branch */}
            <div className="grid grid-cols-1 gap-4 px-4 py-3.5 @[25rem]:grid-cols-2">
              <div>
                <label htmlFor="guardrails-workspace-name" className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                  {t('settings.policy.workspaceName')}
                </label>
                <input
                  id="guardrails-workspace-name"
                  required
                  aria-invalid={!name.trim()}
                  aria-describedby={!name.trim() ? 'guardrails-name-error' : undefined}
                  type="text"
                  value={name}
                  onChange={(e) => setField('name', e.target.value)}
                  className={INPUT_CLASS}
                />
                {!name.trim() && <p id="guardrails-name-error" role="alert" className="mt-1 text-xs text-rose-600 dark:text-rose-400">{t('settings.requiredField')}</p>}
              </div>

              <div>
                <label htmlFor="guardrails-default-branch" className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                  {t('settings.policy.defaultBranch')}
                </label>
                <input
                  id="guardrails-default-branch"
                  required
                  aria-invalid={!defaultBranch.trim()}
                  aria-describedby={!defaultBranch.trim() ? 'guardrails-branch-error' : undefined}
                  type="text"
                  data-testid="guardrails-branch-input"
                  value={defaultBranch}
                  onChange={(e) => setField('defaultBranch', e.target.value)}
                  className={`font-mono-code ${INPUT_CLASS}`}
                />
                {!defaultBranch.trim() && <p id="guardrails-branch-error" role="alert" className="mt-1 text-xs text-rose-600 dark:text-rose-400">{t('settings.requiredField')}</p>}
              </div>
            </div>

            {/* Row 2: Worktree Isolation (top-level L2 toggle; advanced link/setup/tmpdir/push moved to L3) */}
            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  {t('settings.policy.worktreeIsolation')}
                </div>
                <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                  {t('settings.policy.worktreeIsolationHint')}
                </p>
              </div>
              <Switch
                data-testid="guardrails-worktree-enabled-switch"
                checked={worktreeEnabled}
                onChange={(checked) => setField('worktreeEnabled', checked)}
                aria-label={t('settings.policy.worktreeIsolation')}
              />
            </div>

            {/* Row 3: Agent Output Language */}
            <div className="flex flex-col gap-3 px-4 py-3.5 @[34rem]:flex-row @[34rem]:items-center @[34rem]:justify-between">
              <div className="min-w-0">
                <label
                  htmlFor="guardrails-agent-language-select"
                  className="block text-xs font-medium text-[var(--text-primary)]"
                >
                  {t('settings.policy.agentLanguage')}
                </label>
                <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                  {t('settings.policy.agentLanguageHint')}
                </p>
              </div>

              <select
                id="guardrails-agent-language-select"
                data-testid="guardrails-agent-language"
                value={agentLanguage}
                onChange={(e) => setField('agentLanguage', e.target.value as AgentLanguage)}
                className={`${INPUT_CLASS} shrink-0 @[34rem]:w-64`}
              >
                <option value="auto">{t('settings.policy.agentLanguage.auto')}</option>
                <option value="zh-CN">{t('settings.policy.agentLanguage.zhCN')}</option>
                <option value="en">{t('settings.policy.agentLanguage.en')}</option>
              </select>
            </div>
          </div>
        </div>

        {/* Card 2: Merge Gate & Verification */}
        <div className="space-y-2">
          <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
            {t('settings.policy.mergeGate')}
          </h4>
          <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {/* Row 1: Merge Authority */}
            <div className="space-y-3 px-4 py-3.5">
              <div className="flex flex-col gap-3 @[34rem]:flex-row @[34rem]:items-center @[34rem]:justify-between">
                <div className="min-w-0">
                  <label
                    htmlFor="guardrails-merge-authority-select"
                    className="block text-xs font-medium text-[var(--text-primary)]"
                  >
                    {t('settings.policy.mergeAuthority')}
                  </label>
                  <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.policy.mergeAuthorityHint')}
                  </p>
                </div>

                <select
                  id="guardrails-merge-authority-select"
                  data-testid="guardrails-merge-authority"
                  value={mergeAuthority}
                  onChange={(e) => setField('mergeAuthority', e.target.value as MergeAuthority)}
                  className={`${INPUT_CLASS} shrink-0 @[34rem]:w-72`}
                >
                  <option value="human">{t('settings.policy.mergeAuthority.human')}</option>
                  <option value="advisor">{t('settings.policy.mergeAuthority.advisor')}</option>
                  <option value="either">{t('settings.policy.mergeAuthority.either')}</option>
                </select>
              </div>

              {missingAdvisor && (
                <p role="status" data-testid="policy-advisor-missing" className="flex items-start gap-1.5 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  {t('settings.policy.noAdvisor')}
                </p>
              )}
              {mergeAuthority !== 'human' && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 border-l-2 border-l-amber-500 bg-amber-500/10 px-3 py-2 text-[0.6875rem] leading-relaxed text-amber-800 dark:text-amber-200">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span>{mergeAuthorityDescMap[mergeAuthority]}</span>
                </div>
              )}
            </div>

            {/* Row 2: Verify Commands */}
            <div id="settings-verify" className="space-y-3 px-4 py-3.5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-[1_1_13rem]">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-[var(--text-primary)]">
                      {t('settings.policy.verifyCommands')}
                    </span>
                    {verifyCommands.length > 0 && (
                      <span className="font-mono-code tabular-nums rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] text-[var(--text-secondary)]">
                        {verifyCommands.length}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.policy.verifyCommandsHint')}
                  </p>
                </div>

                <button
                  type="button"
                  data-testid="add-verify-command"
                  onClick={addVerifyCommand}
                  className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
                >
                  <Plus className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>{t('settings.policy.addCommand')}</span>
                </button>
              </div>

              {missingRecommendedCommands.length > 0 && (
                <div
                  data-testid="guardrails-recommended-verify-panel"
                  className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/45 px-3 py-2"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-[0.6875rem] font-medium text-[var(--text-secondary)]">
                      {t('settings.policy.recommendedVerifyTitle')}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {missingRecommendedCommands.map((cmd) => (
                        <code
                          key={cmd}
                          className="font-mono-code rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[0.625rem] text-[var(--text-primary)]"
                        >
                          {cmd}
                        </code>
                      ))}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="guardrails-enable-recommended-verify"
                    onClick={enableRecommendedVerifyCommands}
                    className="focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 text-xs font-medium text-[var(--accent-fg)] transition hover:brightness-95 dark:hover:brightness-110"
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" />
                    <span>{t('settings.policy.enableRecommendedVerify')}</span>
                  </button>
                </div>
              )}

              <div className="@container divide-y divide-[var(--border-subtle)] overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/40">
                    {checksConflict && (
                      <div role="alert" className="space-y-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-[var(--text-primary)]">
                        <p>{t('settings.policy.verifyConflict')}</p>
                        <div className="flex flex-wrap gap-2">
                          <button type="button" className="focus-ring rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1" onClick={() => setVerifyDraft(null)}>{t('settings.policy.verifyUseLatest')}</button>
                          <button type="button" className="focus-ring rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1" onClick={() => setVerifyDraft({ baseline: savedChecks, steps: verifyCommands })}>{t('settings.policy.verifyKeepDraft')}</button>
                        </div>
                      </div>
                    )}

                {verifyCommands.length > 0 ? (
                  <>
                    <div className="hidden bg-[var(--bg-elevated)]/60 px-3 py-1.5 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-muted)] @[30rem]:grid @[30rem]:grid-cols-[minmax(0,3fr)_minmax(0,6fr)_4.5rem_2rem] @[30rem]:gap-2.5">
                      <span className="border-x border-transparent px-2">
                        {t('settings.policy.verifyStepName')}
                      </span>
                      <span className="border-x border-transparent px-2">
                        {t('settings.policy.verifyShellCommand')}
                      </span>
                      <span className="text-center">{t('settings.policy.verifyOptional')}</span>
                      <span className="sr-only">{t('settings.policy.verifyRemove')}</span>
                    </div>

                    {verifyCommands.map((cmd, idx) => (
                      <div
                        key={cmd.id}
                        className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-3 py-2 @[30rem]:grid-cols-[minmax(0,3fr)_minmax(0,6fr)_4.5rem_2rem] @[30rem]:gap-2.5"
                      >
                        <input
                          type="text"
                          required
                          aria-invalid={!cmd.name.trim()}
                          aria-describedby={!cmd.name.trim() ? `verify-error-${cmd.id}` : undefined}
                          value={cmd.name}
                          onChange={(e) => updateVerifyRow(idx, { name: e.target.value })}
                          placeholder={t('settings.policy.verifyStepPlaceholder')}
                          aria-label={t('settings.policy.verifyStepName')}
                          className="col-span-2 w-full rounded-md border border-transparent bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition hover:border-[var(--border-subtle)] focus:border-[var(--accent-fg)] focus:outline-none @[30rem]:col-span-1"
                        />
                        <input
                          type="text"
                          required
                          aria-invalid={!cmd.command.trim()}
                          aria-describedby={!cmd.command.trim() ? `verify-error-${cmd.id}` : undefined}
                          value={cmd.command}
                          onChange={(e) => updateVerifyRow(idx, { command: e.target.value })}
                          placeholder={t('settings.policy.verifyCommandPlaceholder')}
                          aria-label={t('settings.policy.verifyShellCommand')}
                          className="font-mono-code col-span-2 w-full rounded-md border border-transparent bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition hover:border-[var(--border-subtle)] focus:border-[var(--accent-fg)] focus:outline-none @[30rem]:col-span-1"
                        />
                        <div className="flex items-center gap-2 @[30rem]:justify-center">
                          <span className="text-[0.6875rem] text-[var(--text-muted)] @[30rem]:hidden">
                            {t('settings.policy.verifyOptional')}
                          </span>
                          <Switch
                            size="sm"
                            checked={Boolean(cmd.optional)}
                            onChange={(checked) => updateVerifyRow(idx, { optional: checked })}
                            aria-label={t('settings.policy.verifyOptionalAria', {
                              name: cmd.name || t('settings.policy.verifyStepName'),
                            })}
                          />
                        </div>
                        <div className="flex justify-end">
                          <button
                            type="button"
                            onClick={() => removeVerifyRow(idx)}
                            aria-label={t('settings.policy.verifyRemoveAria', {
                              name: cmd.name || t('settings.policy.verifyStepName'),
                            })}
                            title={t('settings.policy.verifyRemove')}
                            className="cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-rose-500/12 hover:text-rose-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/50 dark:hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                        {(!cmd.name.trim() || !cmd.command.trim()) && (
                          <p id={`verify-error-${cmd.id}`} role="alert" className="col-span-full text-xs text-rose-600 dark:text-rose-400">
                            {t('settings.policy.verifyIncomplete')}
                          </p>
                        )}
                      </div>
                    ))}
                  </>
                ) : (
                  <div className="px-3.5 py-2.5 text-xs text-[var(--text-muted)]">
                    {t('settings.policy.verifyEmpty')}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Card 3: Advisor Idle Auto-Wake Watchdog */}
        <div className="space-y-2">
          <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
            {t('settings.policy.advisorWatchdogSection')}
          </h4>
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <div className="space-y-3.5 px-4 py-3.5">
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[var(--text-primary)]">
                    {t('settings.policy.advisorWatchdog')}
                  </div>
                  <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.policy.advisorWatchdogHint')}
                  </p>
                </div>
                <Switch
                  data-testid="guardrails-advisor-watchdog-switch"
                  checked={advisorWatchdogEnabled}
                  onChange={(checked) => setField('advisorWatchdogEnabled', checked)}
                  aria-label={t('settings.policy.advisorWatchdog')}
                />
              </div>

              <div
                data-testid="guardrails-advisor-watchdog-boundary"
                className="flex items-start gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/40 px-3 py-2 text-[0.6875rem] leading-relaxed text-[var(--text-secondary)]"
              >
                <Info
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                  aria-hidden="true"
                />
                <span>{t('settings.policy.advisorWatchdogBoundary')}</span>
              </div>
            </div>
          </div>
        </div>

        {/* Collapsible Card 4: L3 Advanced guardrails & tuning (collapsed by default) */}
        <div
          className={`overflow-hidden rounded-xl border bg-[var(--bg-surface)] ${
            advancedInvalid ? 'border-rose-500/50' : 'border-[var(--border-subtle)]'
          }`}
        >
          <button
            type="button"
            data-testid="guardrails-advanced-toggle"
            aria-expanded={advancedOpen}
            aria-controls={advancedOpen ? 'guardrails-advanced-panel' : undefined}
            onClick={() => setAdvancedOpen((prev) => !prev)}
            className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-2 px-4 py-3 text-left transition hover:bg-[var(--bg-elevated)]/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]/50"
          >
            <span className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
              <ChevronRight
                className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
                  advancedOpen ? 'rotate-90' : ''
                }`}
                aria-hidden="true"
              />
              <span>{t('settings.policy.advancedSafeguards')}</span>
              {advancedInvalid && (
                <span
                  data-testid="guardrails-advanced-error-indicator"
                  className="inline-flex items-center gap-1 rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-px text-[0.625rem] font-medium text-rose-600 dark:text-rose-400"
                >
                  <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{t('settings.policy.advancedErrorBadge')}</span>
                </span>
              )}
            </span>

            {!advancedOpen && (
              <span
                data-testid="guardrails-advanced-summary"
                className="font-mono-code tabular-nums max-w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[0.6875rem] [overflow-wrap:anywhere] text-[var(--text-muted)]"
              >
                {advancedSummary}
              </span>
            )}
          </button>

          {advancedOpen && (
            <div
              id="guardrails-advanced-panel"
              className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]"
            >
              {/* Worktree Link Paths, Setup Hook & Base Directory */}
              {worktreeEnabled && (
                <div className="space-y-3.5 px-4 py-3.5">
                  <div>
                    <label
                      htmlFor="guardrails-worktree-link-paths-input"
                      className="block text-xs font-medium text-[var(--text-primary)]"
                    >
                      {t('settings.policy.worktreeLinkPaths')}
                    </label>
                    <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                      {t('settings.policy.worktreeLinkPathsHint')}
                    </p>
                    <textarea
                      id="guardrails-worktree-link-paths-input"
                      data-testid="guardrails-worktree-link-paths"
                      rows={2}
                      value={worktreeLinkPathsText}
                      onChange={(e) => setField('worktreeLinkPathsText', e.target.value)}
                      placeholder={t('settings.policy.worktreeLinkPathsPlaceholder')}
                      aria-invalid={!linkPathsValidation.ok}
                      className={`mt-1.5 font-mono-code resize-y ${INPUT_CLASS} ${
                        !linkPathsValidation.ok
                          ? 'border-rose-500/70 focus:border-rose-500 focus-visible:ring-rose-500/20'
                          : ''
                      }`}
                    />
                    {!linkPathsValidation.ok && (
                      <p
                        data-testid="guardrails-worktree-link-paths-error"
                        role="alert"
                        className="mt-1 text-[0.6875rem] leading-relaxed [overflow-wrap:anywhere] text-rose-600 dark:text-rose-400"
                      >
                        {t('settings.policy.worktreeLinkPathInvalid', {
                          detail: linkPathsValidation.errors[0] ?? '',
                        })}
                      </p>
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="guardrails-worktree-setup-command-input"
                      className="block text-xs font-medium text-[var(--text-primary)]"
                    >
                      {t('settings.policy.worktreeSetupCommand')}
                    </label>
                    <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                      {t('settings.policy.worktreeSetupCommandHint')}
                    </p>
                    <input
                      id="guardrails-worktree-setup-command-input"
                      type="text"
                      data-testid="guardrails-worktree-setup-command"
                      value={worktreeSetupCommand}
                      onChange={(e) => setField('worktreeSetupCommand', e.target.value)}
                      placeholder={t('settings.policy.worktreeSetupCommandPlaceholder')}
                      aria-invalid={setupCommandTooLong}
                      className={`mt-1.5 font-mono-code ${INPUT_CLASS} ${
                        setupCommandTooLong
                          ? 'border-rose-500/70 focus:border-rose-500 focus-visible:ring-rose-500/20'
                          : ''
                      }`}
                    />
                    {setupCommandTooLong && (
                      <p
                        data-testid="guardrails-worktree-setup-command-error"
                        role="alert"
                        className="mt-1 text-[0.6875rem] leading-relaxed text-rose-600 dark:text-rose-400"
                      >
                        {t('settings.policy.worktreeSetupCommandTooLong', {
                          max: MAX_WORKTREE_SETUP_COMMAND_LENGTH,
                        })}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-col gap-3 @[34rem]:flex-row @[34rem]:items-center @[34rem]:justify-between">
                    <div className="min-w-0">
                      <label htmlFor="guardrails-base-dir" className="block text-xs font-medium text-[var(--text-primary)]">
                        {t('settings.policy.worktreeBaseDir')}
                      </label>
                      <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                        {t('settings.policy.worktreeBaseDirHint')}
                      </p>
                    </div>
                    <input
                      id="guardrails-base-dir"
                      type="text"
                      value={worktreeBaseDir}
                      onChange={(e) => setField('worktreeBaseDir', e.target.value)}
                      placeholder=".24hours/worktrees"
                      className={`font-mono-code ${INPUT_CLASS} shrink-0 @[34rem]:w-80`}
                    />
                  </div>
                </div>
              )}

              {/* Auto-isolate short TMPDIR */}
              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[var(--text-primary)]">
                    {t('settings.policy.shortTmpDir')}
                  </div>
                  <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.policy.shortTmpDirHint')}
                  </p>
                </div>
                <Switch
                  data-testid="guardrails-short-tmpdir-switch"
                  checked={shortTmpDirEnabled}
                  onChange={(checked) => setField('shortTmpDirEnabled', checked)}
                  aria-label={t('settings.policy.shortTmpDir')}
                />
              </div>

              {/* Block git push in managed panes */}
              <div className="space-y-3 px-4 py-3.5">
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-[var(--text-primary)]">
                      {t('settings.policy.blockGitPush')}
                    </div>
                    <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                      {t('settings.policy.blockGitPushHint')}
                    </p>
                  </div>
                  <Switch
                    data-testid="guardrails-block-git-push-switch"
                    checked={blockGitPush}
                    onChange={(checked) => setField('blockGitPush', checked)}
                    aria-label={t('settings.policy.blockGitPush')}
                  />
                </div>

                {!blockGitPush && (
                  <div
                    data-testid="guardrails-block-git-push-warning"
                    role="alert"
                    className="flex items-start gap-2 rounded-lg border border-amber-500/30 border-l-2 border-l-amber-500 bg-amber-500/10 px-3 py-2 text-[0.6875rem] leading-relaxed text-amber-800 dark:text-amber-200"
                  >
                    <AlertTriangle
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                      aria-hidden="true"
                    />
                    <span>{t('settings.policy.blockGitPushDisabledWarning')}</span>
                  </div>
                )}
              </div>

              {/* Auto-start Squad Panes */}
              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[var(--text-primary)]">
                    {t('settings.policy.autoStartPanes')}
                  </div>
                  <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.policy.autoStartPanesHint')}
                  </p>
                </div>
                <Switch
                  checked={autoStartPanes}
                  onChange={(checked) => setField('autoStartPanes', checked)}
                  aria-label={t('settings.policy.autoStartPanes')}
                />
              </div>

              {/* Advisor Watchdog interval & cooldown tuning */}
              {advisorWatchdogEnabled && (
                <div className="grid grid-cols-1 gap-4 px-4 py-3.5 @[25rem]:grid-cols-2">
                  <div>
                    <label
                      htmlFor="guardrails-advisor-watchdog-interval-input"
                      className="mb-1 block text-xs font-medium text-[var(--text-primary)]"
                    >
                      {t('settings.policy.advisorWatchdogInterval')}
                    </label>
                    <div className="relative">
                      <input
                        id="guardrails-advisor-watchdog-interval-input"
                        type="number"
                        inputMode="numeric"
                        min={MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS}
                        max={MAX_ADVISOR_WATCHDOG_INTERVAL_SECONDS}
                        step={1}
                        data-testid="guardrails-advisor-watchdog-interval"
                        value={advisorWatchdogIntervalText}
                        onChange={(e) => setField('advisorWatchdogIntervalText', e.target.value)}
                        aria-invalid={!advisorWatchdogIntervalValid}
                        className={`font-mono-code tabular-nums pr-10 ${INPUT_CLASS} ${
                          !advisorWatchdogIntervalValid
                            ? 'border-rose-500/70 focus:border-rose-500 focus-visible:ring-rose-500/20'
                            : ''
                        }`}
                      />
                      <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[0.6875rem] text-[var(--text-faint)]">
                        {t('settings.policy.advisorWatchdogIntervalUnit')}
                      </span>
                    </div>
                    <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                      {t('settings.policy.advisorWatchdogIntervalHint', {
                        min: MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
                        max: MAX_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
                      })}
                    </p>
                    {!advisorWatchdogIntervalValid && (
                      <p
                        data-testid="guardrails-advisor-watchdog-interval-error"
                        role="alert"
                        className="mt-1 text-[0.6875rem] leading-relaxed text-rose-600 dark:text-rose-400"
                      >
                        {t('settings.policy.advisorWatchdogIntervalError', {
                          min: MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
                          max: MAX_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
                        })}
                      </p>
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="guardrails-advisor-watchdog-cooldown-input"
                      className="mb-1 block text-xs font-medium text-[var(--text-primary)]"
                    >
                      {t('settings.policy.advisorWatchdogCooldown')}
                    </label>
                    <div className="relative">
                      <input
                        id="guardrails-advisor-watchdog-cooldown-input"
                        type="number"
                        inputMode="numeric"
                        min={MIN_ADVISOR_WATCHDOG_COOLDOWN_SECONDS}
                        max={MAX_ADVISOR_WATCHDOG_COOLDOWN_SECONDS}
                        step={1}
                        data-testid="guardrails-advisor-watchdog-cooldown"
                        value={advisorWatchdogCooldownText}
                        onChange={(e) => setField('advisorWatchdogCooldownText', e.target.value)}
                        aria-invalid={!advisorWatchdogCooldownValid}
                        className={`font-mono-code tabular-nums pr-10 ${INPUT_CLASS} ${
                          !advisorWatchdogCooldownValid
                            ? 'border-rose-500/70 focus:border-rose-500 focus-visible:ring-rose-500/20'
                            : ''
                        }`}
                      />
                      <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[0.6875rem] text-[var(--text-faint)]">
                        {t('settings.policy.advisorWatchdogCooldownUnit')}
                      </span>
                    </div>
                    <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                      {t('settings.policy.advisorWatchdogCooldownHint', {
                        min: MIN_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
                        max: MAX_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
                      })}
                    </p>
                    {!advisorWatchdogCooldownValid && (
                      <p
                        data-testid="guardrails-advisor-watchdog-cooldown-error"
                        role="alert"
                        className="mt-1 text-[0.6875rem] leading-relaxed text-rose-600 dark:text-rose-400"
                      >
                        {t('settings.policy.advisorWatchdogCooldownError', {
                          min: MIN_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
                          max: MAX_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
                        })}
                      </p>
                    )}
                  </div>
                </div>
              )}

              {/* Review Mode */}
              <div className="flex flex-col gap-3 px-4 py-3.5 @[34rem]:flex-row @[34rem]:items-center @[34rem]:justify-between">
                <div className="min-w-0">
                  <label
                    htmlFor="guardrails-review-mode-select"
                    className="block text-xs font-medium text-[var(--text-primary)]"
                  >
                    {t('settings.policy.reviewMode')}
                  </label>
                  <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                    {reviewModeDescMap[reviewMode]}
                  </p>
                  {!hasAdvisor && (
                    <p className="mt-1 text-[0.6875rem] text-[var(--text-secondary)]">{t('settings.policy.adaptiveNeedsAdvisor')}</p>
                  )}
                </div>

                <select
                  id="guardrails-review-mode-select"
                  data-testid="guardrails-review-mode"
                  value={reviewMode}
                  onChange={(e) => setField('reviewMode', e.target.value as ReviewMode)}
                  className={`${INPUT_CLASS} shrink-0 @[34rem]:w-80`}
                >
                  <option value="single">{t('settings.policy.reviewMode.single')}</option>
                  <option value="dual_consensus">
                    {t('settings.policy.reviewMode.dual_consensus')}
                  </option>
                  <option value="advisor_synthesizes">
                    {t('settings.policy.reviewMode.advisor_synthesizes')}
                  </option>
                  <option value="adaptive" disabled={!hasAdvisor && saved.reviewMode !== 'adaptive'}>
                    {t('settings.policy.reviewMode.adaptive')}
                  </option>
                </select>
              </div>

              {/* 3-Column Numeric Safeguards */}
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-4 px-4 py-3.5">
                <div>
                  <label htmlFor="guardrails-rounds" className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                    {t('settings.policy.maxReviewRounds')}
                  </label>
                  <div className="relative">
                    <input
                      id="guardrails-rounds"
                      aria-invalid={roundsInvalid}
                      aria-describedby={roundsInvalid ? 'guardrails-rounds-error' : undefined}
                      type="number"
                      min={1}
                      max={10}
                      data-testid="guardrails-max-rounds"
                      value={maxReviewRounds}
                      onChange={(e) => setField('maxReviewRounds', e.target.value)}
                      className={`font-mono-code tabular-nums pr-14 ${INPUT_CLASS}`}
                    />
                    <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[0.6875rem] text-[var(--text-faint)]">
                      {t('settings.policy.maxReviewRoundsUnit')}
                    </span>
                  </div>
                  <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.policy.maxReviewRoundsHint')}
                  </p>
                  {roundsInvalid && <p id="guardrails-rounds-error" role="alert" className="mt-1 text-xs text-rose-600 dark:text-rose-400">{t('settings.policy.integerRange', { min: 1, max: 10 })}</p>}
                </div>

                <div>
                  <label htmlFor="guardrails-wait" className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                    {t('settings.policy.draftShield')}
                  </label>
                  <div className="relative">
                    <input
                      id="guardrails-wait"
                      aria-invalid={waitInvalid}
                      aria-describedby={waitInvalid ? 'guardrails-wait-error' : undefined}
                      type="number"
                      min={0}
                      max={300}
                      data-testid="guardrails-draft-wait"
                      value={draftWaitSeconds}
                      onChange={(e) => setField('draftWaitSeconds', e.target.value)}
                      className={`font-mono-code tabular-nums pr-10 ${INPUT_CLASS}`}
                    />
                    <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[0.6875rem] text-[var(--text-faint)]">
                      {t('settings.policy.draftShieldUnit')}
                    </span>
                  </div>
                  <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.policy.draftShieldHint')}
                  </p>
                  {waitInvalid && <p id="guardrails-wait-error" role="alert" className="mt-1 text-xs text-rose-600 dark:text-rose-400">{t('settings.policy.integerRange', { min: 0, max: 300 })}</p>}
                </div>

                <div>
                  <label htmlFor="guardrails-stall" className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                    {t('settings.policy.stallWatchdog')}
                  </label>
                  <div className="relative">
                    <input
                      id="guardrails-stall"
                      aria-invalid={stallInvalid}
                      aria-describedby={stallInvalid ? 'guardrails-stall-error' : undefined}
                      type="number"
                      min={0}
                      max={180}
                      step="any"
                      data-testid="guardrails-stall-timeout"
                      value={stallTimeoutMinutes}
                      onChange={(e) => setField('stallTimeoutMinutes', e.target.value)}
                      className={`font-mono-code tabular-nums pr-12 ${INPUT_CLASS}`}
                    />
                    <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[0.6875rem] text-[var(--text-faint)]">
                      {t('settings.policy.stallWatchdogUnit')}
                    </span>
                  </div>
                  <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                    {Number(stallTimeoutMinutes) <= 0
                      ? t('settings.policy.stallWatchdogDisabled')
                      : t('settings.policy.stallWatchdogHint')}
                  </p>
                  {stallInvalid && <p id="guardrails-stall-error" role="alert" className="mt-1 text-xs text-rose-600 dark:text-rose-400">{t('settings.policy.numberRange', { min: 0, max: 180 })}</p>}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Sticky Dirty-State Save Bar — shown ONLY when policy differs from saved workspace */}
        {saveError && <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">{saveError}</p>}
        {isDirty && (
          <div
            data-testid="guardrails-dirty-bar"
            className="sticky bottom-3 z-20 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-4 py-2.5 shadow-lg backdrop-blur-xs"
          >
            <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
              <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
              <span className="truncate">{t('settings.policy.unsavedChanges')}</span>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={resetDraft}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <RotateCcw className="h-3 w-3" />
                <span>{t('settings.policy.reset')}</span>
              </button>
              <button
                type="submit"
                data-testid="save-guardrails-button"
                disabled={saving || hasValidationErrors}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 py-1.5 text-xs font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{saving ? t('settings.policy.saving') : t('settings.policy.savePolicy')}</span>
              </button>
            </div>
          </div>
        )}
        </fieldset>
      </form>

      {/* Quiet, compact Danger Zone card */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/20 bg-[var(--bg-surface)] px-4 py-3.5">
        <div className="min-w-0 flex-[1_1_13rem]">
          <div className="text-xs font-semibold text-[var(--text-primary)]">
            {t('settings.policy.dangerZone')}
          </div>
          <p className="mt-0.5 text-[0.6875rem] [overflow-wrap:anywhere] text-[var(--text-muted)]">
            {t('settings.policy.dangerZoneHint', { name: activeWorkspace.name })}
          </p>
        </div>

        <button
          type="button"
          data-testid="delete-workspace-button"
          onClick={() => { setDeleteError(null); setDeleteDialogOpen(true); }}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-rose-500/35 bg-transparent px-3 py-1.5 text-xs font-medium text-rose-600 transition hover:bg-rose-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/50 dark:text-rose-400"
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>{t('settings.policy.deleteWorkspace')}</span>
        </button>
      </div>

      <ConfirmDialog
        open={deleteDialogOpen}
        title={t('settings.policy.deleteDialogTitle')}
        description={[t('settings.policy.deleteDialogDesc', { name: activeWorkspace.name }), deleteError].filter(Boolean).join(' ')}
        confirmLabel={t('settings.policy.deleteWorkspace')}
        cancelLabel={t('settings.policy.cancel')}
        destructive
        busy={deletingWorkspace}
        onConfirm={handleConfirmDeleteWorkspace}
        onCancel={() => setDeleteDialogOpen(false)}
      />
    </section>
  );
}
