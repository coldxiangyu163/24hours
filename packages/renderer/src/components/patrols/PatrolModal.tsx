import { useState, useEffect, useRef, type ComponentType, type FormEvent } from 'react';
import {
  ChevronRight,
  CircleDot,
  FileSearch,
  GitBranch,
  GitPullRequest,
  Globe,
  Info,
  ListChecks,
  Plus,
  Radar,
  ShieldAlert,
  Sparkles,
  Tag,
  Terminal,
  X,
} from 'lucide-react';
import {
  DEFAULT_PATROL_DEDUP_SECONDS,
  PATROL_STARTER_PRESETS,
  type PatrolStarterPresetId,
  type WorkspaceConfig,
  type PatrolConfig,
  type PatrolDiffMode,
  type PatrolKind,
} from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { formatInterval, formatPaneWithRole, getPatrolKindLabel } from '../../utils/format';
import { ModalShell } from '../common/ModalShell';
import { Switch } from '../common/Switch';
import { ConfirmDialog } from '../layout/ConfirmDialog';

interface PatrolModalProps {
  open: boolean;
  editingPatrol?: PatrolConfig | null;
  focusPresetsInitially?: boolean;
  onClose: () => void;
}

interface PatrolFormSnapshot {
  name: string;
  kind: PatrolKind;
  diffMode: PatrolDiffMode;
  intervalInput: string;
  dedupInput: string;
  command: string;
  url: string;
  targetPaneId: string;
  createTaskOnTrigger: boolean;
  wakePaneOnTrigger: boolean;
  promptTemplate: string;
  enabled: boolean;
}

function arePatrolSnapshotsEqual(a: PatrolFormSnapshot, b: PatrolFormSnapshot): boolean {
  return (
    a.name === b.name &&
    a.kind === b.kind &&
    a.diffMode === b.diffMode &&
    a.intervalInput === b.intervalInput &&
    a.dedupInput === b.dedupInput &&
    a.command === b.command &&
    a.url === b.url &&
    a.targetPaneId === b.targetPaneId &&
    a.createTaskOnTrigger === b.createTaskOnTrigger &&
    a.wakePaneOnTrigger === b.wakePaneOnTrigger &&
    a.promptTemplate === b.promptTemplate &&
    a.enabled === b.enabled
  );
}

const PATROL_KINDS: PatrolKind[] = ['command', 'http_poll', 'git_status', 'issue_poll'];

const CADENCE_PRESETS: Array<{ label: string; seconds: number }> = [
  { label: '1m', seconds: 60 },
  { label: '5m', seconds: 300 },
  { label: '10m', seconds: 600 },
  { label: '30m', seconds: 1800 },
  { label: '1h', seconds: 3600 },
];

interface StarterPreset {
  id: PatrolStarterPresetId;
  labelKey: TranslationKey;
  promptKey: TranslationKey;
  kind: PatrolKind;
  diffMode: PatrolDiffMode;
  intervalSeconds: number;
  icon: ComponentType<{ className?: string }>;
  command?: string;
  url?: string;
  createTaskOnTrigger: boolean;
  wakePaneOnTrigger: boolean;
}

const STARTER_PRESET_UI: Readonly<
  Record<
    PatrolStarterPresetId,
    {
      labelKey: TranslationKey;
      promptKey: TranslationKey;
      icon: ComponentType<{ className?: string }>;
    }
  >
> = {
  'git-status-watch': {
    labelKey: 'patrols.modal.preset.gitWatch.label',
    promptKey: 'patrols.modal.preset.gitWatch.prompt',
    icon: GitBranch,
  },
  'github-issue-label-poll': {
    labelKey: 'patrols.modal.preset.githubIssuePoll.label',
    promptKey: 'patrols.modal.preset.githubIssuePoll.prompt',
    icon: Tag,
  },
  'github-new-issues-radar': {
    labelKey: 'patrols.modal.preset.githubIssueRadar.label',
    promptKey: 'patrols.modal.preset.githubIssueRadar.prompt',
    icon: CircleDot,
  },
  'github-new-prs-radar': {
    labelKey: 'patrols.modal.preset.githubPrRadar.label',
    promptKey: 'patrols.modal.preset.githubPrRadar.prompt',
    icon: GitPullRequest,
  },
  'github-pr-review-poll': {
    labelKey: 'patrols.modal.preset.githubPrReview.label',
    promptKey: 'patrols.modal.preset.githubPrReview.prompt',
    icon: FileSearch,
  },
  'ci-failure-watch': {
    labelKey: 'patrols.modal.preset.ciFailureWatch.label',
    promptKey: 'patrols.modal.preset.ciFailureWatch.prompt',
    icon: ShieldAlert,
  },
  'script-probe': {
    labelKey: 'patrols.modal.preset.scriptProbe.label',
    promptKey: 'patrols.modal.preset.scriptProbe.prompt',
    icon: Terminal,
  },
  'http-endpoint': {
    labelKey: 'patrols.modal.preset.httpEndpoint.label',
    promptKey: 'patrols.modal.preset.httpEndpoint.prompt',
    icon: Globe,
  },
  'todo-check': {
    labelKey: 'patrols.modal.preset.todoCheck.label',
    promptKey: 'patrols.modal.preset.todoCheck.prompt',
    icon: ListChecks,
  },
};

const STARTER_PRESETS: readonly StarterPreset[] = PATROL_STARTER_PRESETS.map((preset) => ({
  id: preset.id,
  kind: preset.kind,
  diffMode: preset.diffMode ?? 'snapshot',
  intervalSeconds: preset.intervalSeconds,
  command: preset.command,
  url: preset.url,
  createTaskOnTrigger: preset.createTaskOnTrigger,
  wakePaneOnTrigger: preset.wakePaneOnTrigger,
  ...STARTER_PRESET_UI[preset.id],
}));

export function PatrolModal({
  open,
  editingPatrol,
  focusPresetsInitially = false,
  onClose,
}: PatrolModalProps) {
  const workspace = useAppStore((s) => s.activeWorkspace);
  if (!open || !workspace || (editingPatrol && editingPatrol.workspaceId !== workspace.id)) return null;
  return (
    <PatrolForm
      key={`${workspace.id}/${editingPatrol?.id ?? 'new'}`}
      workspace={workspace}
      editingPatrol={editingPatrol}
      focusPresetsInitially={focusPresetsInitially}
      onClose={onClose}
    />
  );
}

function PatrolForm({
  workspace,
  editingPatrol,
  focusPresetsInitially = false,
  onClose,
}: Omit<PatrolModalProps, 'open'> & { workspace: WorkspaceConfig }) {
  const { locale, t } = useI18n();
  const createPatrol = useAppStore((s) => s.createPatrol);
  const updatePatrol = useAppStore((s) => s.updatePatrol);
  const pushToast = useAppStore((s) => s.pushToast);

  const panes = workspace.panes;
  const advisor = panes.find((pane) => pane.role === 'advisor');
  const defaultTarget = advisor?.id ?? panes[0]?.id ?? '';
  const initialTargetPaneId = editingPatrol ? editingPatrol.targetPaneId ?? '' : defaultTarget;
  const initialSelectedTarget = panes.some((pane) => pane.id === initialTargetPaneId)
    ? initialTargetPaneId
    : '';
  const [baselineSnapshot, setBaselineSnapshot] = useState<PatrolFormSnapshot>(() => ({
    name: editingPatrol?.name ?? '',
    kind: editingPatrol?.kind ?? 'command',
    diffMode: editingPatrol?.diffMode ?? 'snapshot',
    intervalInput: String(editingPatrol?.intervalSeconds ?? 300),
    dedupInput: String(editingPatrol?.dedupWindowSeconds ?? DEFAULT_PATROL_DEDUP_SECONDS),
    command: editingPatrol?.command ?? '',
    url: editingPatrol?.url ?? '',
    targetPaneId: initialSelectedTarget,
    createTaskOnTrigger: editingPatrol?.createTaskOnTrigger ?? true,
    wakePaneOnTrigger: editingPatrol?.wakePaneOnTrigger ?? true,
    promptTemplate: editingPatrol?.promptTemplate ?? '',
    enabled: editingPatrol?.enabled ?? true,
  }));

  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  const [name, setName] = useState(editingPatrol?.name ?? '');
  const [kind, setKind] = useState<PatrolKind>(editingPatrol?.kind ?? 'command');
  const [diffMode, setDiffMode] = useState<PatrolDiffMode>(editingPatrol?.diffMode ?? 'snapshot');
  const [intervalInput, setIntervalInput] = useState(String(editingPatrol?.intervalSeconds ?? 300));
  const [dedupInput, setDedupInput] = useState(String(editingPatrol?.dedupWindowSeconds ?? DEFAULT_PATROL_DEDUP_SECONDS));
  const [command, setCommand] = useState(editingPatrol?.command ?? '');
  const [url, setUrl] = useState(editingPatrol?.url ?? '');
  const [targetPaneId, setTargetPaneId] = useState(initialTargetPaneId);
  const [createTaskOnTrigger, setCreateTaskOnTrigger] = useState(editingPatrol?.createTaskOnTrigger ?? true);
  const [wakePaneOnTrigger, setWakePaneOnTrigger] = useState(editingPatrol?.wakePaneOnTrigger ?? true);
  const [promptTemplate, setPromptTemplate] = useState(editingPatrol?.promptTemplate ?? '');
  const [enabled, setEnabled] = useState(editingPatrol?.enabled ?? true);
  const [validationError, setValidationError] = useState<{ field?: string; message: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pendingDiscard, setPendingDiscard] = useState<
    | { kind: 'close' }
    | { kind: 'preset'; presetId: string }
    | null
  >(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const firstPresetRef = useRef<HTMLButtonElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const intervalSeconds = Number(intervalInput);
  const dedupWindowSeconds = Number(dedupInput);
  const selectedTarget = panes.some((pane) => pane.id === targetPaneId) ? targetPaneId : '';
  const currentSnapshot: PatrolFormSnapshot = {
    name,
    kind,
    diffMode,
    intervalInput,
    dedupInput,
    command,
    url,
    targetPaneId: selectedTarget,
    createTaskOnTrigger,
    wakePaneOnTrigger,
    promptTemplate,
    enabled,
  };
  const hasManualEdits = !arePatrolSnapshotsEqual(currentSnapshot, baselineSnapshot);

  useEffect(() => {
    if (!validationError?.field) return;
    const field = formRef.current?.elements.namedItem(validationError.field);
    if (field instanceof HTMLElement) field.focus();
  }, [validationError]);

  const fieldError = (field: string, key: TranslationKey) => {
    setValidationError({ field, message: t(key) });
  };

  const validationProps = (field: string, hint?: string) => {
    const invalid = validationError?.field === field;
    return {
      'aria-invalid': invalid || undefined,
      'aria-describedby': invalid ? 'patrol-validation-error' : hint,
    };
  };

  const applyPresetNow = (presetId: string) => {
    const preset = STARTER_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    const nextName = t(preset.labelKey);
    const nextInterval = String(preset.intervalSeconds);
    const nextCommand = preset.command ?? '';
    const nextUrl = preset.url ?? '';
    const nextPrompt = t(preset.promptKey);
    setSelectedPresetId(preset.id);
    setValidationError(null);
    setName(nextName);
    setKind(preset.kind);
    setDiffMode(preset.diffMode);
    setIntervalInput(nextInterval);
    setCommand(nextCommand);
    setUrl(nextUrl);
    setCreateTaskOnTrigger(preset.createTaskOnTrigger);
    setWakePaneOnTrigger(preset.wakePaneOnTrigger);
    setPromptTemplate(nextPrompt);
    setBaselineSnapshot({
      name: nextName,
      kind: preset.kind,
      diffMode: preset.diffMode,
      intervalInput: nextInterval,
      dedupInput,
      command: nextCommand,
      url: nextUrl,
      targetPaneId: selectedTarget,
      createTaskOnTrigger: preset.createTaskOnTrigger,
      wakePaneOnTrigger: preset.wakePaneOnTrigger,
      promptTemplate: nextPrompt,
      enabled,
    });
  };

  const handleSelectPreset = (presetId: string) => {
    if (submitting) return;
    if (hasManualEdits) {
      setPendingDiscard({ kind: 'preset', presetId });
      return;
    }
    applyPresetNow(presetId);
  };

  const handleBeforeClose = () => {
    if (submitting) return false;
    if (hasManualEdits) {
      setPendingDiscard({ kind: 'close' });
      return false;
    }
    return true;
  };

  const requestCloseForm = () => {
    if (handleBeforeClose()) {
      onClose();
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!name.trim()) {
      fieldError('patrol-name-input', 'patrols.modal.validation.nameRequired');
      return;
    }
    if (kind === 'command' && !command.trim()) {
      fieldError('patrol-command-input', 'patrols.modal.validation.commandRequired');
      return;
    }
    const trimmedUrl = url.trim();
    if (kind === 'http_poll' && !trimmedUrl) {
      fieldError('patrol-url-input', 'patrols.modal.validation.urlRequired');
      return;
    }
    if (
      (kind === 'http_poll' || kind === 'issue_poll') && trimmedUrl &&
      (!/^https?:\/\/\S+$/i.test(trimmedUrl) || !URL.canParse(trimmedUrl))
    ) {
      fieldError('patrol-url-input', 'patrols.modal.validation.urlInvalid');
      return;
    }
    if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 5) {
      fieldError('patrol-interval-input', 'patrols.modal.validation.intervalInvalid');
      return;
    }
    if (!dedupInput || !Number.isSafeInteger(dedupWindowSeconds) || dedupWindowSeconds < 0) {
      setAdvancedOpen(true);
      fieldError('patrol-dedup-input', 'patrols.modal.validation.dedupInvalid');
      return;
    }

    setValidationError(null);
    setSubmitting(true);
    try {
      const safeCommand =
        kind === 'git_status' || kind === 'http_poll' ? null : command.trim() || null;
      const safeUrl =
        kind === 'http_poll' || kind === 'issue_poll' ? trimmedUrl || null : null;

      if (editingPatrol) {
        await updatePatrol(editingPatrol.id, {
          name: name.trim(),
          enabled,
          diffMode,
          intervalSeconds,
          dedupWindowSeconds,
          command: safeCommand,
          url: safeUrl,
          targetPaneId: selectedTarget || null,
          createTaskOnTrigger,
          wakePaneOnTrigger,
          promptTemplate: promptTemplate.trim() || null,
        });
      } else {
        await createPatrol({
          name: name.trim(),
          enabled,
          kind,
          diffMode,
          intervalSeconds,
          dedupWindowSeconds,
          command: safeCommand ?? undefined,
          url: safeUrl ?? undefined,
          targetPaneId: selectedTarget || undefined,
          createTaskOnTrigger,
          wakePaneOnTrigger,
          promptTemplate: promptTemplate.trim() || undefined,
        });
      }
      if (useAppStore.getState().activeWorkspace?.id !== workspace.id) return;
      if (editingPatrol) pushToast({ title: t('patrols.modal.saved', { name: name.trim() }), tone: 'success' });
      onClose();
    } catch (error) {
      setValidationError({
        message: t('patrols.modal.saveFailed', { error: error instanceof Error ? error.message : String(error) }),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const intervalDisplay =
    Number.isSafeInteger(intervalSeconds) && intervalSeconds >= 5
      ? formatInterval(intervalSeconds)
      : '—';
  const dedupDisplay =
    dedupInput && Number.isSafeInteger(dedupWindowSeconds) && dedupWindowSeconds >= 0
      ? dedupWindowSeconds === 0
        ? t('patrols.modal.dedupOff')
        : formatInterval(dedupWindowSeconds)
      : '—';

  const pendingPresetLabel =
    pendingDiscard?.kind === 'preset'
      ? (() => {
          const target = STARTER_PRESETS.find((p) => p.id === pendingDiscard.presetId);
          return target ? t(target.labelKey) : '';
        })()
      : '';

  return (
    <>
      <ModalShell
        open
        ariaBusy={submitting}
        onClose={onClose}
        onBeforeClose={handleBeforeClose}
        closeDisabled={submitting}
        initialFocusRef={focusPresetsInitially && !editingPatrol ? firstPresetRef : nameInputRef}
        testId="patrol-modal"
        ariaLabelledBy="patrol-modal-title"
        backdropClassName="z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
        panelClassName="@container flex max-h-[min(90dvh,calc(100dvh-2rem))] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl"
      >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <Radar className="h-4 w-4 shrink-0 text-[var(--accent-fg)]" />
          <h3
            id="patrol-modal-title"
            className="text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]"
          >
            {editingPatrol ? t('patrols.modal.editTitle') : t('patrols.modal.newTitle')}
          </h3>
        </div>
        <button
          type="button"
          disabled={submitting}
          onClick={requestCloseForm}
          aria-label={t('patrols.modal.closeAria')}
          className="focus-ring shrink-0 cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <form
        id="patrol-config-form"
        ref={formRef}
        onSubmit={handleSubmit}
        noValidate
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        <fieldset disabled={submitting} className="min-w-0 space-y-4 p-5 [overflow-wrap:anywhere]">
          {!editingPatrol && (
            <div>
              <div className="mb-2 flex items-center gap-1.5 text-[0.6875rem] font-medium text-[var(--text-muted)]">
                <Sparkles className="h-3 w-3 text-[var(--accent-fg)]" />
                <span>{t('patrols.modal.starterPresets')}</span>
              </div>
              <div className="grid grid-cols-1 gap-2 @[29rem]:grid-cols-2 @[34rem]:grid-cols-3">
                {STARTER_PRESETS.map((preset, index) => {
                  const Icon = preset.icon;
                  const isSelected = selectedPresetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      ref={index === 0 ? firstPresetRef : undefined}
                      type="button"
                      data-testid={`patrol-preset-${preset.id}`}
                      aria-pressed={isSelected}
                      onClick={() => handleSelectPreset(preset.id)}
                      className={`focus-ring group flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition ${
                        isSelected
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-app)] hover:border-[var(--border-default)] hover:bg-[var(--bg-elevated)]'
                      }`}
                    >
                      <span
                        className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition ${
                          isSelected
                            ? 'border-[var(--accent-border)] bg-[var(--bg-surface)] text-[var(--accent-fg)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium wrap-anywhere text-[var(--text-primary)]">
                          {t(preset.labelKey)}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[0.65625rem] text-[var(--text-muted)]">
                          <span className="wrap-anywhere">
                            {getPatrolKindLabel(preset.kind, locale)}
                          </span>
                          <span aria-hidden="true" className="text-[var(--text-faint)]">
                            ·
                          </span>
                          <span className="font-mono-code tabular-nums shrink-0">
                            {t('patrols.card.everyInterval', {
                              interval: formatInterval(preset.intervalSeconds),
                            })}
                          </span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Name & Kind */}
          <div className="grid grid-cols-1 gap-3 @[26rem]:grid-cols-2">
            <div>
              <label
                htmlFor="patrol-name-input"
                className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
              >
                {t('patrols.modal.nameLabel')}
              </label>
              <input
                ref={nameInputRef}
                id="patrol-name-input"
                type="text"
                required
                data-testid="patrol-name-input"
                {...validationProps('patrol-name-input')}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setSelectedPresetId(null);
                  setValidationError(null);
                }}
                placeholder={t('patrols.modal.namePlaceholder')}
                className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-3 py-1.5 text-xs text-[var(--text-primary)] transition placeholder:text-[var(--text-faint)] focus:border-[var(--accent-fg)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-fg)]/20"
              />
            </div>

            <div>
              <label
                htmlFor="patrol-kind-select"
                className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
              >
                {t('patrols.modal.kindLabel')}
              </label>
              <select
                id="patrol-kind-select"
                data-testid="patrol-kind-select"
                disabled={Boolean(editingPatrol)}
                value={kind}
                onChange={(e) => {
                  setKind(e.target.value as PatrolKind);
                  setSelectedPresetId(null);
                  setValidationError(null);
                }}
                className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] transition focus:border-[var(--accent-fg)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-fg)]/20 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {PATROL_KINDS.map((kindOption) => (
                  <option key={kindOption} value={kindOption}>
                    {getPatrolKindLabel(kindOption, locale)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Kind-specific target input (hidden command field on git_status) */}
          {(kind === 'http_poll' || kind === 'issue_poll') && (
            <div className="space-y-1.5">
              <label
                htmlFor="patrol-url-input"
                className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
              >
                {t(kind === 'http_poll' ? 'patrols.modal.urlLabel' : 'patrols.modal.optionalUrlLabel')}
              </label>
              <input
                id="patrol-url-input"
                type="url"
                required={kind === 'http_poll'}
                {...validationProps('patrol-url-input', 'patrol-url-hint')}
                data-testid="patrol-url-input"
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  setValidationError(null);
                }}
                placeholder="http://127.0.0.1:3000/health"
                className="font-mono-code w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-3 py-1.5 text-xs text-[var(--text-primary)] transition placeholder:text-[var(--text-faint)] focus:border-[var(--accent-fg)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-fg)]/20"
              />
              <p id="patrol-url-hint" className="text-[0.6875rem] leading-snug text-[var(--text-muted)]">
                {t(kind === 'http_poll' ? 'patrols.modal.urlHint' : 'patrols.modal.issueSourceHint')}
              </p>
            </div>
          )}
          {kind === 'git_status' ? (
            <div
              data-testid="patrol-git-status-note"
              className="flex items-start gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2.5 text-[0.6875rem] leading-relaxed text-[var(--text-secondary)]"
            >
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-fg)]" />
              <span>
                {t('patrols.modal.gitStatusNoteBefore')}
                <code className="font-mono-code text-[var(--text-primary)]">
                  git status --porcelain
                </code>
                {t('patrols.modal.gitStatusNoteAfter')}
              </span>
            </div>
          ) : kind !== 'http_poll' && (
            <div>
              <label
                htmlFor="patrol-command-input"
                className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
              >
                {kind === 'command'
                  ? t('patrols.modal.commandRequiredLabel')
                  : t('patrols.modal.commandOptionalLabel')}
              </label>
              <input
                id="patrol-command-input"
                type="text"
                required={kind === 'command'}
                data-testid="patrol-command-input"
                {...validationProps('patrol-command-input')}
                value={command}
                onChange={(e) => {
                  setCommand(e.target.value);
                  setValidationError(null);
                }}
                placeholder={t('patrols.modal.commandPlaceholder')}
                className="font-mono-code w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-3 py-1.5 text-xs text-[var(--text-primary)] transition placeholder:text-[var(--text-faint)] focus:border-[var(--accent-fg)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-fg)]/20"
              />
            </div>
          )}

          <div>
            <label
              htmlFor="patrol-diff-mode-select"
              className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
            >
              {t('patrols.modal.diffModeLabel')}
            </label>
            <select
              id="patrol-diff-mode-select"
              value={diffMode}
              aria-describedby={diffMode === 'new_lines' ? 'patrol-diff-mode-hint' : undefined}
              onChange={(e) => {
                setDiffMode(e.target.value as PatrolDiffMode);
                setSelectedPresetId(null);
                setValidationError(null);
              }}
              className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] transition focus:border-[var(--accent-fg)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-fg)]/20"
            >
              <option value="snapshot">{t('patrols.modal.diffSnapshot')}</option>
              <option value="new_lines">{t('patrols.modal.diffNewLines')}</option>
            </select>
            {diffMode === 'new_lines' && (
              <p id="patrol-diff-mode-hint" className="mt-1.5 text-[0.6875rem] leading-snug text-[var(--text-muted)]">
                {t('patrols.modal.diffNewLinesHint')}
              </p>
            )}
          </div>

          {/* Cadence Quick Presets + Numeric Interval, Dedup, and Target Pane */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                {t('patrols.modal.cadenceLabel')}
              </span>
              <div
                role="group"
                aria-label={t('patrols.modal.cadencePresetsAria')}
                className="flex flex-wrap items-center gap-1"
              >
                {CADENCE_PRESETS.map((preset) => {
                  const active = intervalSeconds === preset.seconds;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      data-testid={`patrol-cadence-${preset.label}`}
                      aria-pressed={active}
                      onClick={() => {
                        setIntervalInput(String(preset.seconds));
                        setValidationError(null);
                      }}
                      className={`focus-ring font-mono-code tabular-nums cursor-pointer rounded-md border px-2 py-0.5 text-[0.6875rem] font-medium transition ${
                        active
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-app)] text-[var(--text-secondary)] hover:border-[var(--border-default)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-3">
              <div>
                <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-1">
                  <label
                    htmlFor="patrol-interval-input"
                    className="text-xs font-medium text-[var(--text-secondary)]"
                  >
                    {t('patrols.modal.intervalLabel')}
                  </label>
                  <span className="font-mono-code tabular-nums text-[0.65625rem] text-[var(--text-muted)]">
                    {intervalDisplay}
                  </span>
                </div>
                <input
                  id="patrol-interval-input"
                  type="number"
                  min={5}
                  data-testid="patrol-interval-input"
                  required
                  {...validationProps('patrol-interval-input')}
                  value={intervalInput}
                  onChange={(e) => {
                    setIntervalInput(e.target.value);
                    setValidationError(null);
                  }}
                  className="font-mono-code tabular-nums w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] transition focus:border-[var(--accent-fg)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-fg)]/20"
                />
              </div>

              <div>
                <label
                  htmlFor="patrol-target-pane-select"
                  className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                >
                  {t('patrols.modal.targetPaneLabel')}
                </label>
                <select
                  id="patrol-target-pane-select"
                  value={selectedTarget}
                  disabled={!wakePaneOnTrigger}
                  onChange={(e) => setTargetPaneId(e.target.value)}
                  className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2 py-1.5 text-xs text-[var(--text-primary)] transition focus:border-[var(--accent-fg)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-fg)]/20"
                >
                  <option value="">
                    {advisor ? t('patrols.modal.targetAuto', { name: advisor.name }) : t('patrols.modal.targetAutoUnavailable')}
                  </option>
                  {panes.map((p) => (
                    <option key={p.id} value={p.id}>
                      {formatPaneWithRole(p, locale)}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {/* Switch Toggles: Enabled, Wake Target Pane, Create Task on Trigger */}
          <div className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3">
            <div className="flex items-center justify-between gap-3 py-2.5">
              <label
                htmlFor="patrol-enabled-switch"
                className="min-w-0 flex-1 cursor-pointer select-none"
              >
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  {t('patrols.modal.enabledLabel')}
                </div>
                <div className="text-[0.6875rem] text-[var(--text-muted)]">
                  {t('patrols.modal.enabledDesc')}
                </div>
              </label>
              <Switch
                id="patrol-enabled-switch"
                size="sm"
                checked={enabled}
                onChange={setEnabled}
                aria-label={t('patrols.modal.enabledLabel')}
              />
            </div>

            <div className="flex items-center justify-between gap-3 py-2.5">
              <label
                htmlFor="patrol-wake-switch"
                className="min-w-0 flex-1 cursor-pointer select-none"
              >
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  {t('patrols.modal.wakeLabel')}
                </div>
                <div className="text-[0.6875rem] text-[var(--text-muted)]">
                  {t('patrols.modal.wakeDesc')}
                </div>
              </label>
              <Switch
                id="patrol-wake-switch"
                size="sm"
                checked={wakePaneOnTrigger}
                onChange={setWakePaneOnTrigger}
                aria-label={t('patrols.modal.wakeLabel')}
              />
            </div>

            <div className="flex items-center justify-between gap-3 py-2.5">
              <label
                htmlFor="patrol-create-task-switch"
                className="min-w-0 flex-1 cursor-pointer select-none"
              >
                <div className="text-xs font-medium text-[var(--text-primary)]">
                  {t('patrols.modal.createTaskLabel')}
                </div>
                <div className="text-[0.6875rem] text-[var(--text-muted)]">
                  {t('patrols.modal.createTaskDesc')}
                </div>
              </label>
              <Switch
                id="patrol-create-task-switch"
                size="sm"
                checked={createTaskOnTrigger}
                onChange={setCreateTaskOnTrigger}
                aria-label={t('patrols.modal.createTaskLabel')}
              />
            </div>
          </div>

          {/* Wake Prompt */}
          <div>
            <label
              htmlFor="patrol-prompt-textarea"
              className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
            >
              {t('patrols.modal.promptLabel')}
            </label>
            <textarea
              id="patrol-prompt-textarea"
              rows={3}
              disabled={!wakePaneOnTrigger}
              value={promptTemplate}
              onChange={(e) => setPromptTemplate(e.target.value)}
              placeholder={t('patrols.modal.promptPlaceholder')}
              className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-3 py-2 text-xs text-[var(--text-primary)] transition placeholder:text-[var(--text-faint)] focus:border-[var(--accent-fg)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-fg)]/20"
            />
          </div>

          {/* L3: Advanced Options (default collapsed) */}
          <div className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]">
            <button
              type="button"
              data-testid="patrol-modal-advanced-toggle"
              aria-expanded={advancedOpen}
              aria-controls={advancedOpen ? 'patrol-modal-advanced-panel' : undefined}
              onClick={() => setAdvancedOpen((prev) => !prev)}
              className="focus-ring flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left transition hover:bg-[var(--bg-elevated)]/45"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <ChevronRight
                  className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform ${
                    advancedOpen ? 'rotate-90' : ''
                  }`}
                  aria-hidden="true"
                />
                <span className="truncate text-xs font-medium text-[var(--text-secondary)]">
                  {t('patrols.modal.advancedToggle')}
                </span>
              </div>
              {!advancedOpen && (
                <span
                  data-testid="patrol-modal-advanced-summary"
                  className="font-mono-code tabular-nums truncate text-[0.6875rem] text-[var(--text-muted)]"
                >
                  {t('patrols.modal.advancedSummaryDedup', { window: dedupDisplay })}
                </span>
              )}
            </button>

            {advancedOpen && (
              <div
                id="patrol-modal-advanced-panel"
                data-testid="patrol-modal-advanced-panel"
                className="border-t border-[var(--border-subtle)] px-3 py-2.5"
              >
                <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-2">
                  <label
                    htmlFor="patrol-dedup-input"
                    className="text-xs font-medium text-[var(--text-secondary)]"
                  >
                    {t('patrols.modal.dedupLabel')}
                  </label>
                  <span className="font-mono-code tabular-nums text-[0.65625rem] text-[var(--text-muted)]">
                    {dedupDisplay}
                  </span>
                </div>
                <input
                  id="patrol-dedup-input"
                  type="number"
                  min={0}
                  required
                  {...validationProps('patrol-dedup-input', 'patrol-dedup-hint')}
                  value={dedupInput}
                  onChange={(e) => {
                    setDedupInput(e.target.value);
                    setValidationError(null);
                  }}
                  className="font-mono-code tabular-nums w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] transition focus:border-[var(--accent-fg)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-fg)]/20"
                />
                <p id="patrol-dedup-hint" className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                  {t('patrols.modal.dedupHint')}
                </p>
              </div>
            )}
          </div>
        </fieldset>
      </form>

        <div className="shrink-0 space-y-2 border-t border-[var(--border-subtle)] px-5 py-3">
          {validationError && (
            <div
              role="alert"
              id="patrol-validation-error"
              data-testid="patrol-validation-error"
              className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
            >
              {validationError.message}
            </div>
          )}

          {/* Footer Actions */}
          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              data-testid="patrol-cancel-button"
              disabled={submitting}
              onClick={requestCloseForm}
              className="focus-ring inline-flex h-8 cursor-pointer items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              {t('patrols.modal.cancel')}
            </button>
            <button
              type="submit"
              form="patrol-config-form"
              data-testid="patrol-submit-button"
              disabled={submitting}
              className="focus-ring inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 text-xs font-semibold text-white shadow-xs transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>
                {submitting
                  ? t('patrols.modal.saving')
                  : editingPatrol
                    ? t('patrols.modal.savePatrol')
                    : t('patrols.modal.createPatrol')}
              </span>
            </button>
          </div>
        </div>
      </ModalShell>

      <ConfirmDialog
        open={pendingDiscard !== null}
        manageFocus
        title={
          pendingDiscard?.kind === 'preset'
            ? t('patrols.modal.discardPresetDialog.title')
            : t('patrols.modal.discardCloseDialog.title')
        }
        description={
          pendingDiscard?.kind === 'preset'
            ? t('patrols.modal.discardPresetDialog.desc', { preset: pendingPresetLabel })
            : t('patrols.modal.discardCloseDialog.desc')
        }
        confirmLabel={
          pendingDiscard?.kind === 'preset'
            ? t('patrols.modal.discardPresetDialog.confirm')
            : t('patrols.modal.discardCloseDialog.confirm')
        }
        cancelLabel={t('patrols.modal.discardDialog.keepEditing')}
        onConfirm={() => {
          const action = pendingDiscard;
          setPendingDiscard(null);
          if (!action) return;
          if (action.kind === 'close') {
            onClose();
          } else {
            applyPresetNow(action.presetId);
          }
        }}
        onCancel={() => setPendingDiscard(null)}
      />
    </>
  );
}
