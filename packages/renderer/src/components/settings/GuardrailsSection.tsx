import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { AlertTriangle, ChevronRight, Info, Plus, RotateCcw, Save, Trash2 } from 'lucide-react';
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
  type VerifyCommandConfig,
  type WorkspaceConfig,
} from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { toVerifyCommandConfigs } from '../../utils/verifyCommands';
import { Switch } from '../common/Switch';
import { ConfirmDialog } from '../layout/ConfirmDialog';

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

export function GuardrailsSection() {
  const { t } = useI18n();
  const activeWorkspace = useAppStore((s) => s.activeWorkspace);
  const inspectRepo = useAppStore((s) => s.inspectRepo);
  const updateWorkspace = useAppStore((s) => s.updateWorkspace);
  const deleteWorkspace = useAppStore((s) => s.deleteWorkspace);
  const setSettingsGuardrailsDirty = useAppStore((s) => s.setSettingsGuardrailsDirty);
  const guardrailsDiscardSeq = useAppStore((s) => s.guardrailsDiscardSeq);

  const [name, setName] = useState(() => activeWorkspace?.name ?? '');
  const [defaultBranch, setDefaultBranch] = useState(() => activeWorkspace?.defaultBranch ?? 'main');
  const [worktreeEnabled, setWorktreeEnabled] = useState(
    () => activeWorkspace?.worktreeEnabled ?? true,
  );
  const [worktreeLinkPathsText, setWorktreeLinkPathsText] = useState(
    () => (activeWorkspace?.worktreeLinkPaths ?? []).join('\n'),
  );
  const [worktreeSetupCommand, setWorktreeSetupCommand] = useState(
    () => activeWorkspace?.worktreeSetupCommand ?? '',
  );
  const [worktreeSetupCommandDirty, setWorktreeSetupCommandDirty] = useState(false);
  const [shortTmpDirEnabled, setShortTmpDirEnabled] = useState(
    () => activeWorkspace?.shortTmpDirEnabled ?? true,
  );
  const [blockGitPush, setBlockGitPush] = useState(
    () => activeWorkspace?.blockGitPush ?? true,
  );
  const [blockGitPushDirty, setBlockGitPushDirty] = useState(false);
  const [worktreeBaseDir, setWorktreeBaseDir] = useState(
    () => activeWorkspace?.worktreeBaseDir ?? '',
  );
  const [maxReviewRounds, setMaxReviewRounds] = useState(
    () => activeWorkspace?.maxReviewRounds ?? 2,
  );
  const [reviewMode, setReviewMode] = useState<ReviewMode>(
    () => activeWorkspace?.reviewMode ?? DEFAULT_REVIEW_MODE,
  );
  const [mergeAuthority, setMergeAuthority] = useState<MergeAuthority>(
    () => activeWorkspace?.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY,
  );
  const [agentLanguage, setAgentLanguage] = useState<AgentLanguage>(
    () => activeWorkspace?.agentLanguage ?? DEFAULT_AGENT_LANGUAGE,
  );
  const [draftWaitSeconds, setDraftWaitSeconds] = useState(() =>
    activeWorkspace ? Math.round(activeWorkspace.draftWaitMs / 1000) : 15,
  );
  const [stallTimeoutMinutes, setStallTimeoutMinutes] = useState(() =>
    activeWorkspace ? formatInitialStallMinutes(activeWorkspace.stallTimeoutMs) : 10,
  );
  const [stallTimeoutDirty, setStallTimeoutDirty] = useState(false);
  const [autoStartPanes, setAutoStartPanes] = useState(
    () => activeWorkspace?.autoStartPanes ?? true,
  );
  const [advisorWatchdogEnabled, setAdvisorWatchdogEnabled] = useState(
    () => activeWorkspace?.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED,
  );
  const [advisorWatchdogIntervalText, setAdvisorWatchdogIntervalText] = useState(() =>
    String(
      activeWorkspace?.advisorWatchdogIntervalSeconds ??
        DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
    ),
  );
  const [advisorWatchdogCooldownText, setAdvisorWatchdogCooldownText] = useState(() =>
    String(
      activeWorkspace?.advisorWatchdogCooldownSeconds ??
        DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
    ),
  );
  const [verifyCommands, setVerifyCommands] = useState<VerifyCommandConfig[]>(
    () => activeWorkspace?.verifyCommands.map((v) => ({ ...v })) ?? [],
  );
  const [saving, setSaving] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [recommendedVerifyCommands, setRecommendedVerifyCommands] = useState<string[]>([]);

  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deletingWorkspace, setDeletingWorkspace] = useState(false);

  const syncFromWorkspace = useCallback((ws: WorkspaceConfig) => {
    setName(ws.name);
    setDefaultBranch(ws.defaultBranch);
    setWorktreeEnabled(ws.worktreeEnabled);
    setWorktreeLinkPathsText((ws.worktreeLinkPaths ?? []).join('\n'));
    setWorktreeSetupCommand(ws.worktreeSetupCommand ?? '');
    setWorktreeSetupCommandDirty(false);
    setShortTmpDirEnabled(ws.shortTmpDirEnabled ?? true);
    setBlockGitPush(ws.blockGitPush ?? true);
    setBlockGitPushDirty(false);
    setWorktreeBaseDir(ws.worktreeBaseDir ?? '');
    setMaxReviewRounds(ws.maxReviewRounds);
    setReviewMode(ws.reviewMode ?? DEFAULT_REVIEW_MODE);
    setMergeAuthority(ws.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY);
    setAgentLanguage(ws.agentLanguage ?? DEFAULT_AGENT_LANGUAGE);
    setDraftWaitSeconds(Math.round(ws.draftWaitMs / 1000));
    setStallTimeoutMinutes(formatInitialStallMinutes(ws.stallTimeoutMs));
    setStallTimeoutDirty(false);
    setAutoStartPanes(ws.autoStartPanes);
    setAdvisorWatchdogEnabled(ws.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED);
    setAdvisorWatchdogIntervalText(
      String(ws.advisorWatchdogIntervalSeconds ?? DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS),
    );
    setAdvisorWatchdogCooldownText(
      String(ws.advisorWatchdogCooldownSeconds ?? DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS),
    );
    setVerifyCommands(ws.verifyCommands.map((v) => ({ ...v })));
    setDeleteDialogOpen(false);
  }, []);

  useEffect(() => {
    if (!activeWorkspace) return;
    syncFromWorkspace(activeWorkspace);
  }, [activeWorkspace, guardrailsDiscardSeq, syncFromWorkspace]);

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
  const hasValidationErrors =
    (worktreeEnabled && (!linkPathsValidation.ok || setupCommandTooLong)) ||
    (advisorWatchdogEnabled && (!advisorWatchdogIntervalValid || !advisorWatchdogCooldownValid));

  useEffect(() => {
    if (hasValidationErrors) {
      setAdvancedOpen(true);
    }
  }, [hasValidationErrors]);

  const existingCommandSet = useMemo(
    () => new Set(verifyCommands.map((v) => v.command.trim()).filter(Boolean)),
    [verifyCommands],
  );
  const missingRecommendedCommands = useMemo(
    () => recommendedVerifyCommands.filter((cmd) => !existingCommandSet.has(cmd.trim())),
    [recommendedVerifyCommands, existingCommandSet],
  );

  const isDirty = useMemo(() => {
    if (!activeWorkspace) return false;
    const initialDraftWaitSeconds = Math.round(activeWorkspace.draftWaitMs / 1000);
    const initialStallMinutes = formatInitialStallMinutes(activeWorkspace.stallTimeoutMs);
    const initialReviewMode = activeWorkspace.reviewMode ?? DEFAULT_REVIEW_MODE;
    const initialMergeAuthority = activeWorkspace.mergeAuthority ?? DEFAULT_MERGE_AUTHORITY;
    const initialAgentLanguage = activeWorkspace.agentLanguage ?? DEFAULT_AGENT_LANGUAGE;
    const initialBlockGitPush = activeWorkspace.blockGitPush ?? true;
    const initialShortTmpDir = activeWorkspace.shortTmpDirEnabled ?? true;
    const initialLinkPaths = activeWorkspace.worktreeLinkPaths ?? [];
    const initialSetupCommand = activeWorkspace.worktreeSetupCommand ?? '';
    const initialAdvisorWatchdogEnabled =
      activeWorkspace.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED;
    const initialAdvisorWatchdogInterval =
      activeWorkspace.advisorWatchdogIntervalSeconds ?? DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS;
    const initialAdvisorWatchdogCooldown =
      activeWorkspace.advisorWatchdogCooldownSeconds ?? DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS;

    const linkPathsChanged =
      !linkPathsValidation.ok ||
      !areStringArraysEqual(linkPathsValidation.data, initialLinkPaths);
    const advisorWatchdogIntervalChanged =
      advisorWatchdogEnabled &&
      (!advisorWatchdogIntervalValid ||
        parsedAdvisorWatchdogInterval !== initialAdvisorWatchdogInterval);
    const advisorWatchdogCooldownChanged =
      advisorWatchdogEnabled &&
      (!advisorWatchdogCooldownValid ||
        parsedAdvisorWatchdogCooldown !== initialAdvisorWatchdogCooldown);

    return (
      name !== activeWorkspace.name ||
      defaultBranch !== activeWorkspace.defaultBranch ||
      worktreeEnabled !== activeWorkspace.worktreeEnabled ||
      linkPathsChanged ||
      (worktreeSetupCommandDirty && worktreeSetupCommand.trim() !== initialSetupCommand) ||
      shortTmpDirEnabled !== initialShortTmpDir ||
      blockGitPush !== initialBlockGitPush ||
      worktreeBaseDir !== (activeWorkspace.worktreeBaseDir ?? '') ||
      autoStartPanes !== activeWorkspace.autoStartPanes ||
      advisorWatchdogEnabled !== initialAdvisorWatchdogEnabled ||
      advisorWatchdogIntervalChanged ||
      advisorWatchdogCooldownChanged ||
      reviewMode !== initialReviewMode ||
      mergeAuthority !== initialMergeAuthority ||
      agentLanguage !== initialAgentLanguage ||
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
    linkPathsValidation,
    worktreeSetupCommandDirty,
    worktreeSetupCommand,
    shortTmpDirEnabled,
    blockGitPush,
    worktreeBaseDir,
    autoStartPanes,
    advisorWatchdogEnabled,
    advisorWatchdogIntervalValid,
    parsedAdvisorWatchdogInterval,
    advisorWatchdogCooldownValid,
    parsedAdvisorWatchdogCooldown,
    reviewMode,
    mergeAuthority,
    agentLanguage,
    maxReviewRounds,
    draftWaitSeconds,
    stallTimeoutDirty,
    stallTimeoutMinutes,
    verifyCommands,
  ]);

  useEffect(() => {
    setSettingsGuardrailsDirty(isDirty);
  }, [isDirty, setSettingsGuardrailsDirty]);

  useEffect(() => {
    return () => {
      setSettingsGuardrailsDirty(false);
    };
  }, [setSettingsGuardrailsDirty]);

  if (!activeWorkspace) return null;

  const reviewModeShortMap: Record<ReviewMode, string> = {
    single: t('settings.policy.reviewModeShort.single'),
    dual_consensus: t('settings.policy.reviewModeShort.dual_consensus'),
    advisor_synthesizes: t('settings.policy.reviewModeShort.advisor_synthesizes'),
  };

  const reviewModeDescMap: Record<ReviewMode, string> = {
    single: t('settings.policy.reviewModeDesc.single'),
    dual_consensus: t('settings.policy.reviewModeDesc.dual_consensus'),
    advisor_synthesizes: t('settings.policy.reviewModeDesc.advisor_synthesizes'),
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
    stallTimeoutMinutes <= 0
      ? t('settings.policy.summaryWatchdogOff')
      : t('settings.policy.summaryWatchdog', { minutes: stallTimeoutMinutes }),
    !blockGitPush ? t('settings.policy.summaryPushUnblocked') : undefined,
  ]
    .filter((item): item is string => Boolean(item))
    .join(' · ');

  const enableRecommendedVerifyCommands = () => {
    if (missingRecommendedCommands.length === 0) return;
    setVerifyCommands((prev) => [
      ...prev,
      ...toVerifyCommandConfigs(missingRecommendedCommands, prev),
    ]);
  };

  const addVerifyCommand = () => {
    setVerifyCommands((prev) => [
      ...prev,
      {
        id: `verify-${Date.now()}-${prev.length + 1}`,
        name: t('settings.policy.verifyDefaultName'),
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
    if (hasValidationErrors) return;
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

      const initialAdvisorWatchdogEnabled =
        activeWorkspace.advisorWatchdogEnabled ?? DEFAULT_ADVISOR_WATCHDOG_ENABLED;
      const advisorWatchdogEnabledChanged =
        advisorWatchdogEnabled !== initialAdvisorWatchdogEnabled;
      const initialAdvisorWatchdogInterval =
        activeWorkspace.advisorWatchdogIntervalSeconds ?? DEFAULT_ADVISOR_WATCHDOG_INTERVAL_SECONDS;
      const initialAdvisorWatchdogCooldown =
        activeWorkspace.advisorWatchdogCooldownSeconds ?? DEFAULT_ADVISOR_WATCHDOG_COOLDOWN_SECONDS;

      await updateWorkspace({
        name: name.trim() || activeWorkspace.name,
        defaultBranch: defaultBranch.trim() || 'main',
        worktreeEnabled,
        ...(linkPathsValidation.ok ? { worktreeLinkPaths: linkPathsValidation.data } : {}),
        ...(worktreeSetupCommandDirty
          ? { worktreeSetupCommand: worktreeSetupCommand.trim() || null }
          : {}),
        shortTmpDirEnabled,
        ...(blockGitPushDirty ? { blockGitPush } : {}),
        ...(advisorWatchdogEnabledChanged ? { advisorWatchdogEnabled } : {}),
        ...(advisorWatchdogEnabled &&
        advisorWatchdogIntervalValid &&
        parsedAdvisorWatchdogInterval !== null &&
        (advisorWatchdogEnabledChanged ||
          parsedAdvisorWatchdogInterval !== initialAdvisorWatchdogInterval)
          ? { advisorWatchdogIntervalSeconds: parsedAdvisorWatchdogInterval }
          : {}),
        ...(advisorWatchdogEnabled &&
        advisorWatchdogCooldownValid &&
        parsedAdvisorWatchdogCooldown !== null &&
        (advisorWatchdogEnabledChanged ||
          parsedAdvisorWatchdogCooldown !== initialAdvisorWatchdogCooldown)
          ? { advisorWatchdogCooldownSeconds: parsedAdvisorWatchdogCooldown }
          : {}),
        worktreeBaseDir: worktreeBaseDir.trim() || null,
        maxReviewRounds: Math.max(1, Number(maxReviewRounds) || 2),
        reviewMode,
        mergeAuthority,
        agentLanguage,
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
    <section id="settings-guardrails" data-testid="guardrails-section" className="@container max-w-5xl space-y-5">
      <div>
        <h3 className="text-base font-semibold leading-6 tracking-[-0.02em] text-[var(--text-primary)]">
          {t('settings.tab.policy')}
        </h3>
        <p className="mt-1 text-xs text-[var(--text-muted)]">{t('settings.policy.subtitle')}</p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-6">
        {/* Card 1: Workspace & Git */}
        <div className="space-y-2">
          <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
            {t('settings.policy.workspaceGit')}
          </h4>
          <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {/* Row 1: Workspace Name + Default Target Branch */}
            <div className="grid grid-cols-1 gap-4 px-4 py-3.5 @[25rem]:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                  {t('settings.policy.workspaceName')}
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
                  {t('settings.policy.defaultBranch')}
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
                onChange={setWorktreeEnabled}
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
                onChange={(e) => setAgentLanguage(e.target.value as AgentLanguage)}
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
                  onChange={(e) => setMergeAuthority(e.target.value as MergeAuthority)}
                  className={`${INPUT_CLASS} shrink-0 @[34rem]:w-72`}
                >
                  <option value="human">{t('settings.policy.mergeAuthority.human')}</option>
                  <option value="advisor">{t('settings.policy.mergeAuthority.advisor')}</option>
                  <option value="either">{t('settings.policy.mergeAuthority.either')}</option>
                </select>
              </div>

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
                          value={cmd.name}
                          onChange={(e) => updateVerifyRow(idx, { name: e.target.value })}
                          placeholder={t('settings.policy.verifyStepPlaceholder')}
                          aria-label={t('settings.policy.verifyStepName')}
                          className="col-span-2 w-full rounded-md border border-transparent bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition hover:border-[var(--border-subtle)] focus:border-[var(--accent-fg)] focus:outline-none @[30rem]:col-span-1"
                        />
                        <input
                          type="text"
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
                  onChange={setAdvisorWatchdogEnabled}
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
            hasValidationErrors ? 'border-rose-500/50' : 'border-[var(--border-subtle)]'
          }`}
        >
          <button
            type="button"
            data-testid="guardrails-advanced-toggle"
            aria-expanded={advancedOpen}
            aria-controls="guardrails-advanced-panel"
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
              {hasValidationErrors && (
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
                      onChange={(e) => setWorktreeLinkPathsText(e.target.value)}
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
                      onChange={(e) => {
                        setWorktreeSetupCommand(e.target.value);
                        setWorktreeSetupCommandDirty(true);
                      }}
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
                      <label className="block text-xs font-medium text-[var(--text-primary)]">
                        {t('settings.policy.worktreeBaseDir')}
                      </label>
                      <p className="mt-0.5 text-[0.6875rem] text-[var(--text-muted)]">
                        {t('settings.policy.worktreeBaseDirHint')}
                      </p>
                    </div>
                    <input
                      type="text"
                      value={worktreeBaseDir}
                      onChange={(e) => setWorktreeBaseDir(e.target.value)}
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
                  onChange={setShortTmpDirEnabled}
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
                    onChange={(checked) => {
                      setBlockGitPush(checked);
                      setBlockGitPushDirty(true);
                    }}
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
                  onChange={setAutoStartPanes}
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
                        onChange={(e) => setAdvisorWatchdogIntervalText(e.target.value)}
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
                        onChange={(e) => setAdvisorWatchdogCooldownText(e.target.value)}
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
                </div>

                <select
                  id="guardrails-review-mode-select"
                  data-testid="guardrails-review-mode"
                  value={reviewMode}
                  onChange={(e) => setReviewMode(e.target.value as ReviewMode)}
                  className={`${INPUT_CLASS} shrink-0 @[34rem]:w-80`}
                >
                  <option value="single">{t('settings.policy.reviewMode.single')}</option>
                  <option value="dual_consensus">
                    {t('settings.policy.reviewMode.dual_consensus')}
                  </option>
                  <option value="advisor_synthesizes">
                    {t('settings.policy.reviewMode.advisor_synthesizes')}
                  </option>
                </select>
              </div>

              {/* 3-Column Numeric Safeguards */}
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-4 px-4 py-3.5">
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                    {t('settings.policy.maxReviewRounds')}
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
                    <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[0.6875rem] text-[var(--text-faint)]">
                      {t('settings.policy.maxReviewRoundsUnit')}
                    </span>
                  </div>
                  <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.policy.maxReviewRoundsHint')}
                  </p>
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                    {t('settings.policy.draftShield')}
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
                    <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[0.6875rem] text-[var(--text-faint)]">
                      {t('settings.policy.draftShieldUnit')}
                    </span>
                  </div>
                  <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.policy.draftShieldHint')}
                  </p>
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                    {t('settings.policy.stallWatchdog')}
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
                      className={`font-mono-code tabular-nums pr-12 ${INPUT_CLASS}`}
                    />
                    <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[0.6875rem] text-[var(--text-faint)]">
                      {t('settings.policy.stallWatchdogUnit')}
                    </span>
                  </div>
                  <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                    {stallTimeoutMinutes <= 0
                      ? t('settings.policy.stallWatchdogDisabled')
                      : t('settings.policy.stallWatchdogHint')}
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Sticky Dirty-State Save Bar — shown ONLY when policy differs from saved workspace */}
        {isDirty && (
          <div
            data-testid="guardrails-dirty-bar"
            className="sticky bottom-3 z-20 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]/95 px-4 py-2.5 shadow-lg backdrop-blur-xs"
          >
            <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
              <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
              <span>{t('settings.policy.unsavedChanges')}</span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => syncFromWorkspace(activeWorkspace)}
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
          onClick={() => setDeleteDialogOpen(true)}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-rose-500/35 bg-transparent px-3 py-1.5 text-xs font-medium text-rose-600 transition hover:bg-rose-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500/50 dark:text-rose-400"
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>{t('settings.policy.deleteWorkspace')}</span>
        </button>
      </div>

      <ConfirmDialog
        open={deleteDialogOpen}
        title={t('settings.policy.deleteDialogTitle')}
        description={t('settings.policy.deleteDialogDesc', { name: activeWorkspace.name })}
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
