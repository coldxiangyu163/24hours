import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ChevronRight,
  FolderGit2,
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
import { Badge, CountBadge, StatusDot } from '../ui/badge';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { Field } from '../ui/field';
import { Input, Textarea } from '../ui/input';
import { Select, type SelectOption } from '../ui/listbox';
import { Notice } from '../ui/notice';
import { PageHeader, SectionLabel } from '../ui/page-header';
import { NumberInput, Stepper } from '../ui/stepper';
import { Switch } from '../ui/switch';
import { Tooltip } from '../ui/tooltip';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import {
  settingsCardClass,
  settingsHintClass,
  settingsLabelClass,
  settingsRowBoxClass,
} from './settingsStyles';
import { useSettingsDraftGuard } from './useSettingsDraftGuard';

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
  const linkPathsHintId = useId();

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


  // 两组下拉的选项：值保持存储用的枚举，显示文字走 i18n
  const agentLanguageOptions: SelectOption<AgentLanguage>[] = [
    { value: 'auto', label: t('settings.policy.agentLanguage.auto') },
    { value: 'zh-CN', label: t('settings.policy.agentLanguage.zhCN') },
    { value: 'en', label: t('settings.policy.agentLanguage.en') },
  ];
  const mergeAuthorityOptions: SelectOption<MergeAuthority>[] = [
    { value: 'human', label: t('settings.policy.mergeAuthority.human') },
    { value: 'advisor', label: t('settings.policy.mergeAuthority.advisor') },
    { value: 'either', label: t('settings.policy.mergeAuthority.either') },
  ];
  const reviewModeOptions: SelectOption<ReviewMode>[] = [
    { value: 'single', label: t('settings.policy.reviewMode.single') },
    { value: 'dual_consensus', label: t('settings.policy.reviewMode.dual_consensus') },
    { value: 'advisor_synthesizes', label: t('settings.policy.reviewMode.advisor_synthesizes') },
  ];
  const roundsUnit = t('settings.policy.maxReviewRoundsUnit');

  return (
    <section id="settings-guardrails" data-testid="guardrails-section" className="@container space-y-5">
      <PageHeader
        title={
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="shrink-0">{t('settings.tab.policy')}</span>
            {/* 窄屏收起侧栏后，在标题旁标出当前工作区 */}
            <Badge
              data-testid="policy-workspace-scope-badge"
              title={activeWorkspace.name}
              className="min-w-0 max-w-full lg:@[46rem]/settings:hidden"
            >
              <FolderGit2 aria-hidden="true" />
              <span className="truncate">{activeWorkspace.name}</span>
            </Badge>
          </span>
        }
        subtitle={
          <span className="[overflow-wrap:anywhere]">{t('settings.policy.subtitle', { name: activeWorkspace.name })}</span>
        }
      />

      <form onSubmit={handleSubmit} noValidate aria-busy={saving}>
        <fieldset disabled={saving} className="min-w-0 space-y-6">
        {/* Card 1: Workspace & Git */}
        <div className="space-y-2">
          <SectionLabel className="px-0.5">{t('settings.policy.workspaceGit')}</SectionLabel>
          <div className={settingsCardClass}>
            {/* Row 1: Workspace Name + Default Target Branch */}
            <div className={`grid grid-cols-1 gap-4 ${settingsRowBoxClass} @[25rem]:grid-cols-2`}>
              <Field
                id="guardrails-workspace-name"
                label={t('settings.policy.workspaceName')}
                error={!name.trim() ? t('settings.requiredField') : undefined}
              >
                <Input
                  size="lg"
                  required
                  type="text"
                  value={name}
                  onChange={(e) => setField('name', e.target.value)}
                />
              </Field>

              <Field
                label={t('settings.policy.defaultBranch')}
                error={!defaultBranch.trim() ? t('settings.requiredField') : undefined}
              >
                <Input
                  size="lg"
                  required
                  type="text"
                  data-testid="guardrails-branch-input"
                  value={defaultBranch}
                  onChange={(e) => setField('defaultBranch', e.target.value)}
                  className="font-mono-code"
                />
              </Field>
            </div>

            {/* Row 2: Worktree Isolation (top-level L2 toggle; advanced link/setup/tmpdir/push moved to L3) */}
            <Field
              layout="row"
              label={t('settings.policy.worktreeIsolation')}
              description={t('settings.policy.worktreeIsolationHint')}
              className={settingsRowBoxClass}
            >
              <Switch
                data-testid="guardrails-worktree-enabled-switch"
                checked={worktreeEnabled}
                onChange={(checked) => setField('worktreeEnabled', checked)}
              />
            </Field>

            {/* Row 3: Agent Output Language */}
            <Field
              layout="row"
              label={t('settings.policy.agentLanguage')}
              description={t('settings.policy.agentLanguageHint')}
              className={settingsRowBoxClass}
            >
              <Select
                size="lg"
                data-testid="guardrails-agent-language"
                value={agentLanguage}
                options={agentLanguageOptions}
                onChange={(value) => setField('agentLanguage', value)}
                className="w-44 @[34rem]:w-64"
              />
            </Field>
          </div>
        </div>

        {/* Card 2: Merge Gate & Verification */}
        <div className="space-y-2">
          <SectionLabel className="px-0.5">{t('settings.policy.mergeGate')}</SectionLabel>
          <div className={settingsCardClass}>
            {/* Row 1: Merge Authority */}
            <div className={`space-y-3 ${settingsRowBoxClass}`}>
              <Field
                layout="row"
                label={t('settings.policy.mergeAuthority')}
                description={t('settings.policy.mergeAuthorityHint')}
              >
                <Select
                  size="lg"
                  data-testid="guardrails-merge-authority"
                  value={mergeAuthority}
                  options={mergeAuthorityOptions}
                  onChange={(value) => setField('mergeAuthority', value)}
                  className="w-44 @[34rem]:w-72"
                />
              </Field>

              {mergeAuthority !== 'human' && (
                <Notice tone="warn">{mergeAuthorityDescMap[mergeAuthority]}</Notice>
              )}
            </div>

            {/* Row 2: Verify Commands */}
            <div id="settings-verify" className={`space-y-3 ${settingsRowBoxClass}`}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-[1_1_13rem]">
                  <div className="flex items-center gap-2">
                    <span className={settingsLabelClass}>{t('settings.policy.verifyCommands')}</span>
                    {verifyCommands.length > 0 && <CountBadge count={verifyCommands.length} />}
                  </div>
                  <p className={settingsHintClass}>{t('settings.policy.verifyCommandsHint')}</p>
                </div>

                <Button data-testid="add-verify-command" onClick={addVerifyCommand}>
                  <Plus aria-hidden="true" />
                  <span>{t('settings.policy.addCommand')}</span>
                </Button>
              </div>

              {missingRecommendedCommands.length > 0 && (
                <Notice
                  data-testid="guardrails-recommended-verify-panel"
                  title={t('settings.policy.recommendedVerifyTitle')}
                  action={
                    <Button
                      variant="tinted"
                      size="sm"
                      data-testid="guardrails-enable-recommended-verify"
                      onClick={enableRecommendedVerifyCommands}
                    >
                      <Plus aria-hidden="true" />
                      <span>{t('settings.policy.enableRecommendedVerify')}</span>
                    </Button>
                  }
                >
                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                    {missingRecommendedCommands.map((cmd) => (
                      <code
                        key={cmd}
                        className="font-mono-code rounded-sm border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-11 text-[var(--text-primary)]"
                      >
                        {cmd}
                      </code>
                    ))}
                  </div>
                </Notice>
              )}

              {checksConflict && (
                <Notice
                  tone="warn"
                  action={
                    <>
                      <Button size="sm" onClick={() => setVerifyDraft(null)}>{t('settings.policy.verifyUseLatest')}</Button>
                      <Button size="sm" onClick={() => setVerifyDraft({ baseline: savedChecks, steps: verifyCommands })}>
                        {t('settings.policy.verifyKeepDraft')}
                      </Button>
                    </>
                  }
                >
                  {t('settings.policy.verifyConflict')}
                </Notice>
              )}

              <div className="@container divide-y divide-[var(--border-subtle)] overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/40">
                {verifyCommands.length > 0 ? (
                  <>
                    <div className="hidden bg-[var(--bg-elevated)]/60 px-3 py-1.5 text-12 font-medium text-[var(--text-muted)] @[30rem]:grid @[30rem]:grid-cols-[minmax(0,3fr)_minmax(0,6fr)_4.5rem_2rem] @[30rem]:gap-2.5">
                      <span className="px-2.5">{t('settings.policy.verifyStepName')}</span>
                      <span className="px-2.5">{t('settings.policy.verifyShellCommand')}</span>
                      <span className="text-center">{t('settings.policy.verifyOptional')}</span>
                      <span className="sr-only">{t('settings.policy.verifyRemove')}</span>
                    </div>

                    {verifyCommands.map((cmd, idx) => {
                      const removeLabel = t('settings.policy.verifyRemoveAria', {
                        name: cmd.name || t('settings.policy.verifyStepName'),
                      });
                      return (
                        <div
                          key={cmd.id}
                          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-3 py-2 @[30rem]:grid-cols-[minmax(0,3fr)_minmax(0,6fr)_4.5rem_2rem] @[30rem]:gap-2.5"
                        >
                          <Input
                            type="text"
                            required
                            aria-invalid={!cmd.name.trim()}
                            aria-describedby={!cmd.name.trim() ? `verify-error-${cmd.id}` : undefined}
                            value={cmd.name}
                            onChange={(e) => updateVerifyRow(idx, { name: e.target.value })}
                            placeholder={t('settings.policy.verifyStepPlaceholder')}
                            aria-label={t('settings.policy.verifyStepName')}
                            className="col-span-2 w-full @[30rem]:col-span-1"
                          />
                          <Input
                            type="text"
                            required
                            aria-invalid={!cmd.command.trim()}
                            aria-describedby={!cmd.command.trim() ? `verify-error-${cmd.id}` : undefined}
                            value={cmd.command}
                            onChange={(e) => updateVerifyRow(idx, { command: e.target.value })}
                            placeholder={t('settings.policy.verifyCommandPlaceholder')}
                            aria-label={t('settings.policy.verifyShellCommand')}
                            className="font-mono-code col-span-2 w-full @[30rem]:col-span-1"
                          />
                          <div className="flex items-center gap-2 @[30rem]:justify-center">
                            <span className="text-12 text-[var(--text-muted)] @[30rem]:hidden">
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
                            <Tooltip content={t('settings.policy.verifyRemove')}>
                              <Button
                                variant="danger"
                                size="sm"
                                iconOnly
                                onClick={() => removeVerifyRow(idx)}
                                aria-label={removeLabel}
                              >
                                <Trash2 aria-hidden="true" />
                              </Button>
                            </Tooltip>
                          </div>
                          {(!cmd.name.trim() || !cmd.command.trim()) && (
                            <p id={`verify-error-${cmd.id}`} role="alert" className="col-span-full text-12 text-[var(--danger-fg)]">
                              {t('settings.policy.verifyIncomplete')}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </>
                ) : (
                  <p className="px-3.5 py-2.5 text-12 text-[var(--text-muted)]">
                    {t('settings.policy.verifyEmpty')}
                  </p>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Card 3: Advisor Idle Auto-Wake Watchdog */}
        <div className="space-y-2">
          <SectionLabel className="px-0.5">{t('settings.policy.advisorWatchdogSection')}</SectionLabel>
          <div className={settingsCardClass}>
            <div className={`space-y-3 ${settingsRowBoxClass}`}>
              <Field
                layout="row"
                label={t('settings.policy.advisorWatchdog')}
                description={t('settings.policy.advisorWatchdogHint')}
              >
                <Switch
                  data-testid="guardrails-advisor-watchdog-switch"
                  checked={advisorWatchdogEnabled}
                  onChange={(checked) => setField('advisorWatchdogEnabled', checked)}
                />
              </Field>

              <Notice data-testid="guardrails-advisor-watchdog-boundary">
                {t('settings.policy.advisorWatchdogBoundary')}
              </Notice>
            </div>
          </div>
        </div>

        {/* Collapsible Card 4: L3 Advanced guardrails & tuning (collapsed by default) */}
        <div className={`overflow-hidden ${settingsCardClass}`}>
          <button
            type="button"
            data-testid="guardrails-advanced-toggle"
            aria-expanded={advancedOpen}
            aria-controls="guardrails-advanced-panel"
            onClick={() => setAdvancedOpen((prev) => !prev)}
            className="focus-ring-inset flex min-h-[3.25rem] w-full cursor-pointer flex-wrap items-center justify-between gap-2 py-2.5 pl-4 pr-3 text-left transition-colors hover:bg-[var(--bg-elevated)]/50"
          >
            <span className="flex items-center gap-2">
              <ChevronRight
                className={`size-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
                  advancedOpen ? 'rotate-90' : ''
                }`}
                aria-hidden="true"
              />
              <span className={settingsLabelClass}>{t('settings.policy.advancedSafeguards')}</span>
              {advancedInvalid && (
                <Badge tone="danger" data-testid="guardrails-advanced-error-indicator">
                  <AlertTriangle aria-hidden="true" />
                  <span>{t('settings.policy.advancedErrorBadge')}</span>
                </Badge>
              )}
            </span>

            {!advancedOpen && (
              <span
                data-testid="guardrails-advanced-summary"
                className="tabular-nums max-w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-12 [overflow-wrap:anywhere] text-[var(--text-muted)]"
              >
                {advancedSummary}
              </span>
            )}
          </button>

          {advancedOpen && (
            <div
              id="guardrails-advanced-panel"
              className="[&>*+*]:shadow-[inset_0_0.5px_0_var(--border-default)]"
            >
              {/* Worktree Link Paths, Setup Hook & Base Directory */}
              {worktreeEnabled && (
                <div className={`space-y-4 ${settingsRowBoxClass}`}>
                  {/* 说明里是填写规则，出错时也要留着：不走 Field 的 description（会被错误顶替），自己挂 aria-describedby */}
                  <Field
                    label={t('settings.policy.worktreeLinkPaths')}
                    error={
                      !linkPathsValidation.ok ? (
                        <span data-testid="guardrails-worktree-link-paths-error" className="[overflow-wrap:anywhere]">
                          {t('settings.policy.worktreeLinkPathInvalid', {
                            detail: linkPathsValidation.errors[0] ?? '',
                          })}
                        </span>
                      ) : undefined
                    }
                  >
                    <Textarea
                      size="lg"
                      data-testid="guardrails-worktree-link-paths"
                      rows={2}
                      value={worktreeLinkPathsText}
                      onChange={(e) => setField('worktreeLinkPathsText', e.target.value)}
                      placeholder={t('settings.policy.worktreeLinkPathsPlaceholder')}
                      aria-describedby={linkPathsHintId}
                      className="font-mono-code"
                    />
                    <p id={linkPathsHintId} className={`mt-1 ${settingsHintClass}`}>
                      {t('settings.policy.worktreeLinkPathsHint')}
                    </p>
                  </Field>

                  <Field
                    label={t('settings.policy.worktreeSetupCommand')}
                    description={t('settings.policy.worktreeSetupCommandHint')}
                    error={
                      setupCommandTooLong ? (
                        <span data-testid="guardrails-worktree-setup-command-error">
                          {t('settings.policy.worktreeSetupCommandTooLong', {
                            max: MAX_WORKTREE_SETUP_COMMAND_LENGTH,
                          })}
                        </span>
                      ) : undefined
                    }
                  >
                    <Input
                      size="lg"
                      type="text"
                      data-testid="guardrails-worktree-setup-command"
                      value={worktreeSetupCommand}
                      onChange={(e) => setField('worktreeSetupCommand', e.target.value)}
                      placeholder={t('settings.policy.worktreeSetupCommandPlaceholder')}
                      className="font-mono-code"
                    />
                  </Field>

                  <Field
                    id="guardrails-base-dir"
                    label={t('settings.policy.worktreeBaseDir')}
                    description={t('settings.policy.worktreeBaseDirHint')}
                  >
                    <Input
                      size="lg"
                      type="text"
                      value={worktreeBaseDir}
                      onChange={(e) => setField('worktreeBaseDir', e.target.value)}
                      placeholder=".24hours/worktrees"
                      className="font-mono-code"
                    />
                  </Field>
                </div>
              )}

              {/* Auto-isolate short TMPDIR */}
              <Field
                layout="row"
                label={t('settings.policy.shortTmpDir')}
                description={t('settings.policy.shortTmpDirHint')}
                className={settingsRowBoxClass}
              >
                <Switch
                  data-testid="guardrails-short-tmpdir-switch"
                  checked={shortTmpDirEnabled}
                  onChange={(checked) => setField('shortTmpDirEnabled', checked)}
                />
              </Field>

              {/* Block git push in managed panes */}
              <div className={`space-y-3 ${settingsRowBoxClass}`}>
                <Field
                  layout="row"
                  label={t('settings.policy.blockGitPush')}
                  description={t('settings.policy.blockGitPushHint')}
                >
                  <Switch
                    data-testid="guardrails-block-git-push-switch"
                    checked={blockGitPush}
                    onChange={(checked) => setField('blockGitPush', checked)}
                  />
                </Field>

                {!blockGitPush && (
                  <Notice tone="warn" data-testid="guardrails-block-git-push-warning">
                    {t('settings.policy.blockGitPushDisabledWarning')}
                  </Notice>
                )}
              </div>

              {/* Auto-start Squad Panes */}
              <Field
                layout="row"
                label={t('settings.policy.autoStartPanes')}
                description={t('settings.policy.autoStartPanesHint')}
                className={settingsRowBoxClass}
              >
                <Switch
                  checked={autoStartPanes}
                  onChange={(checked) => setField('autoStartPanes', checked)}
                />
              </Field>

              {/* Advisor Watchdog interval & cooldown tuning */}
              {advisorWatchdogEnabled && (
                <div className={`grid grid-cols-1 gap-4 ${settingsRowBoxClass} @[25rem]:grid-cols-2`}>
                  <Field
                    label={t('settings.policy.advisorWatchdogInterval')}
                    description={t('settings.policy.advisorWatchdogIntervalHint', {
                      min: MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
                      max: MAX_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
                    })}
                    error={
                      !advisorWatchdogIntervalValid ? (
                        <span data-testid="guardrails-advisor-watchdog-interval-error">
                          {t('settings.policy.advisorWatchdogIntervalError', {
                            min: MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
                            max: MAX_ADVISOR_WATCHDOG_INTERVAL_SECONDS,
                          })}
                        </span>
                      ) : undefined
                    }
                  >
                    <NumberInput
                      size="lg"
                      inputMode="numeric"
                      min={MIN_ADVISOR_WATCHDOG_INTERVAL_SECONDS}
                      max={MAX_ADVISOR_WATCHDOG_INTERVAL_SECONDS}
                      step={1}
                      data-testid="guardrails-advisor-watchdog-interval"
                      value={advisorWatchdogIntervalText}
                      onChange={(e) => setField('advisorWatchdogIntervalText', e.target.value)}
                      unit={t('settings.policy.advisorWatchdogIntervalUnit')}
                    />
                  </Field>

                  <Field
                    label={t('settings.policy.advisorWatchdogCooldown')}
                    description={t('settings.policy.advisorWatchdogCooldownHint', {
                      min: MIN_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
                      max: MAX_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
                    })}
                    error={
                      !advisorWatchdogCooldownValid ? (
                        <span data-testid="guardrails-advisor-watchdog-cooldown-error">
                          {t('settings.policy.advisorWatchdogCooldownError', {
                            min: MIN_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
                            max: MAX_ADVISOR_WATCHDOG_COOLDOWN_SECONDS,
                          })}
                        </span>
                      ) : undefined
                    }
                  >
                    <NumberInput
                      size="lg"
                      inputMode="numeric"
                      min={MIN_ADVISOR_WATCHDOG_COOLDOWN_SECONDS}
                      max={MAX_ADVISOR_WATCHDOG_COOLDOWN_SECONDS}
                      step={1}
                      data-testid="guardrails-advisor-watchdog-cooldown"
                      value={advisorWatchdogCooldownText}
                      onChange={(e) => setField('advisorWatchdogCooldownText', e.target.value)}
                      unit={t('settings.policy.advisorWatchdogCooldownUnit')}
                    />
                  </Field>
                </div>
              )}

              {/* Review Mode */}
              <Field
                layout="row"
                label={t('settings.policy.reviewMode')}
                description={reviewModeDescMap[reviewMode]}
                className={settingsRowBoxClass}
              >
                <Select
                  size="lg"
                  data-testid="guardrails-review-mode"
                  value={reviewMode}
                  options={reviewModeOptions}
                  onChange={(value) => setField('reviewMode', value)}
                  className="w-44 @[34rem]:w-80"
                />
              </Field>

              {/* 3-Column Numeric Safeguards */}
              <div className={`grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-4 ${settingsRowBoxClass}`}>
                <Field
                  label={t('settings.policy.maxReviewRounds')}
                  description={t('settings.policy.maxReviewRoundsHint')}
                  error={roundsInvalid ? t('settings.policy.integerRange', { min: 1, max: 10 }) : undefined}
                >
                  {/* 1 到 10 的小范围整数用步进器；数值越界时（工作区里存着旧值）按 1–10 收回 */}
                  <Stepper
                    data-testid="guardrails-max-rounds"
                    value={rounds ?? activeWorkspace.maxReviewRounds}
                    min={1}
                    max={10}
                    format={(value) => `${value} ${roundsUnit}`}
                    onChange={(value) => setField('maxReviewRounds', String(value))}
                  />
                </Field>

                <Field
                  label={t('settings.policy.draftShield')}
                  description={t('settings.policy.draftShieldHint')}
                  error={waitInvalid ? t('settings.policy.integerRange', { min: 0, max: 300 }) : undefined}
                >
                  <NumberInput
                    size="lg"
                    min={0}
                    max={300}
                    data-testid="guardrails-draft-wait"
                    value={draftWaitSeconds}
                    onChange={(e) => setField('draftWaitSeconds', e.target.value)}
                    unit={t('settings.policy.draftShieldUnit')}
                  />
                </Field>

                <Field
                  label={t('settings.policy.stallWatchdog')}
                  description={
                    Number(stallTimeoutMinutes) <= 0
                      ? t('settings.policy.stallWatchdogDisabled')
                      : t('settings.policy.stallWatchdogHint')
                  }
                  error={stallInvalid ? t('settings.policy.numberRange', { min: 0, max: 180 }) : undefined}
                >
                  <NumberInput
                    size="lg"
                    min={0}
                    max={180}
                    step="any"
                    data-testid="guardrails-stall-timeout"
                    value={stallTimeoutMinutes}
                    onChange={(e) => setField('stallTimeoutMinutes', e.target.value)}
                    unit={t('settings.policy.stallWatchdogUnit')}
                  />
                </Field>
              </div>
            </div>
          )}
        </div>

        {/* Sticky Dirty-State Save Bar — shown ONLY when policy differs from saved workspace */}
        {saveError && <Notice tone="danger">{saveError}</Notice>}
        {isDirty && (
          <div
            data-testid="guardrails-dirty-bar"
            className="sticky bottom-3 z-[var(--z-sticky)] flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[var(--bg-surface)]/95 px-4 py-2.5 shadow-[var(--shadow-pop)] backdrop-blur-xs"
          >
            <div className="flex min-w-0 items-center gap-2 text-12 font-medium text-[var(--text-primary)]">
              <StatusDot tone="warn" />
              <span className="truncate">{t('settings.policy.unsavedChanges')}</span>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Button size="lg" disabled={saving} onClick={resetDraft}>
                <RotateCcw aria-hidden="true" />
                <span>{t('settings.policy.reset')}</span>
              </Button>
              <Button
                variant="tinted"
                size="lg"
                type="submit"
                data-testid="save-guardrails-button"
                disabled={saving || hasValidationErrors}
              >
                <Save aria-hidden="true" />
                <span>{saving ? t('settings.policy.saving') : t('settings.policy.savePolicy')}</span>
              </Button>
            </div>
          </div>
        )}
        </fieldset>
      </form>

      {/* Quiet, compact Danger Zone card */}
      <Card className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-[1_1_13rem]">
          <div className={settingsLabelClass}>{t('settings.policy.dangerZone')}</div>
          <p className={`[overflow-wrap:anywhere] ${settingsHintClass}`}>
            {t('settings.policy.dangerZoneHint', { name: activeWorkspace.name })}
          </p>
        </div>

        <Button
          variant="danger"
          size="lg"
          data-testid="delete-workspace-button"
          onClick={() => { setDeleteError(null); setDeleteDialogOpen(true); }}
        >
          <Trash2 aria-hidden="true" />
          <span>{t('settings.policy.deleteWorkspace')}</span>
        </Button>
      </Card>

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
