import { useState, useEffect, useRef, type ComponentType, type FormEvent } from 'react';
import {
  AddIcon,
  BranchIcon,
  ChecklistIcon,
  FileReviewIcon,
  GlobeIcon,
  IssueIcon,
  PatrolIcon,
  PullRequestIcon,
  ShieldWarningIcon,
  TagIcon,
  TerminalIcon,
} from '../ui/icons';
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
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { Button } from '../ui/button';
import { CardSelectedIndicator, cardClass } from '../ui/card';
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/dialog';
import { Disclosure } from '../ui/disclosure';
import { Field } from '../ui/field';
import { Input, Textarea } from '../ui/input';
import { Select } from '../ui/listbox';
import { Notice } from '../ui/notice';
import { SectionLabel } from '../ui/page-header';
import { SegmentedControl } from '../ui/segmented-control';
import { NumberInput } from '../ui/stepper';
import { Switch } from '../ui/switch';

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
    icon: BranchIcon,
  },
  'github-issue-label-poll': {
    labelKey: 'patrols.modal.preset.githubIssuePoll.label',
    promptKey: 'patrols.modal.preset.githubIssuePoll.prompt',
    icon: TagIcon,
  },
  'github-new-issues-radar': {
    labelKey: 'patrols.modal.preset.githubIssueRadar.label',
    promptKey: 'patrols.modal.preset.githubIssueRadar.prompt',
    icon: IssueIcon,
  },
  'github-new-prs-radar': {
    labelKey: 'patrols.modal.preset.githubPrRadar.label',
    promptKey: 'patrols.modal.preset.githubPrRadar.prompt',
    icon: PullRequestIcon,
  },
  'github-pr-review-poll': {
    labelKey: 'patrols.modal.preset.githubPrReview.label',
    promptKey: 'patrols.modal.preset.githubPrReview.prompt',
    icon: FileReviewIcon,
  },
  'ci-failure-watch': {
    labelKey: 'patrols.modal.preset.ciFailureWatch.label',
    promptKey: 'patrols.modal.preset.ciFailureWatch.prompt',
    icon: ShieldWarningIcon,
  },
  'script-probe': {
    labelKey: 'patrols.modal.preset.scriptProbe.label',
    promptKey: 'patrols.modal.preset.scriptProbe.prompt',
    icon: TerminalIcon,
  },
  'http-endpoint': {
    labelKey: 'patrols.modal.preset.httpEndpoint.label',
    promptKey: 'patrols.modal.preset.httpEndpoint.prompt',
    icon: GlobeIcon,
  },
  'todo-check': {
    labelKey: 'patrols.modal.preset.todoCheck.label',
    promptKey: 'patrols.modal.preset.todoCheck.prompt',
    icon: ChecklistIcon,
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

  // 字段错误交给 Field 显示在字段下方，并由 Field 写好 aria-invalid、aria-describedby；保存失败这类不属于字段的错误放在底部
  const errorFor = (field: string) =>
    validationError?.field === field ? validationError.message : undefined;
  const formError = validationError && !validationError.field ? validationError.message : null;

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
      <Dialog
        open
        ariaBusy={submitting}
        onClose={onClose}
        onBeforeClose={handleBeforeClose}
        closeDisabled={submitting}
        initialFocusRef={focusPresetsInitially && !editingPatrol ? firstPresetRef : nameInputRef}
        testId="patrol-modal"
      >
        <DialogHeader icon={<PatrolIcon aria-hidden="true" className="size-4 shrink-0 text-[var(--text-muted)]" />}>
          {editingPatrol ? t('patrols.modal.editTitle') : t('patrols.modal.newTitle')}
        </DialogHeader>

        <form ref={formRef} onSubmit={handleSubmit} noValidate className="@container flex min-h-0 flex-1 flex-col">
          <DialogBody>
            <fieldset disabled={submitting} className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
              {/* 快速预设：可选择的卡片，选中用卡片的选中态（中性描边、选中底）加右上角对勾 */}
              {!editingPatrol && (
                <div>
                  <SectionLabel as="h3" className="mb-2">
                    {t('patrols.modal.starterPresets')}
                  </SectionLabel>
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
                          className={cardClass(
                            { interactive: true, density: 'compact', selected: isSelected },
                            'group flex items-start gap-2',
                          )}
                        >
                          <span
                            className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-[var(--bg-elevated)] ${
                              isSelected
                                ? 'text-[var(--text-primary)]'
                                : 'text-[var(--text-muted)] group-hover:text-[var(--text-primary)]'
                            }`}
                          >
                            <Icon className="size-3.5" />
                          </span>
                          {/* 右侧留出对勾的位置 */}
                          <div className="min-w-0 flex-1 pr-3">
                            <div className="text-13 font-medium wrap-anywhere text-[var(--text-primary)]">
                              {t(preset.labelKey)}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-12 text-[var(--text-muted)]">
                              <span className="wrap-anywhere">{getPatrolKindLabel(preset.kind, locale)}</span>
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
                          {isSelected && <CardSelectedIndicator />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Name & Kind */}
              <div className="grid grid-cols-1 gap-3 @[26rem]:grid-cols-2">
                <Field id="patrol-name-input" label={t('patrols.modal.nameLabel')} error={errorFor('patrol-name-input')}>
                  <Input
                    ref={nameInputRef}
                    size="lg"
                    type="text"
                    required
                    data-testid="patrol-name-input"
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      setSelectedPresetId(null);
                      setValidationError(null);
                    }}
                    placeholder={t('patrols.modal.namePlaceholder')}
                  />
                </Field>

                <Field id="patrol-kind-select" label={t('patrols.modal.kindLabel')}>
                  <Select
                    size="lg"
                    data-testid="patrol-kind-select"
                    disabled={Boolean(editingPatrol)}
                    value={kind}
                    options={PATROL_KINDS.map((kindOption) => ({
                      value: kindOption,
                      label: getPatrolKindLabel(kindOption, locale),
                    }))}
                    onChange={(next) => {
                      setKind(next);
                      setSelectedPresetId(null);
                      setValidationError(null);
                    }}
                  />
                </Field>
              </div>

              {/* Kind-specific target input (hidden command field on git_status) */}
              {(kind === 'http_poll' || kind === 'issue_poll') && (
                <Field
                  id="patrol-url-input"
                  label={t(kind === 'http_poll' ? 'patrols.modal.urlLabel' : 'patrols.modal.optionalUrlLabel')}
                  description={t(kind === 'http_poll' ? 'patrols.modal.urlHint' : 'patrols.modal.issueSourceHint')}
                  error={errorFor('patrol-url-input')}
                >
                  <Input
                    size="lg"
                    type="url"
                    required={kind === 'http_poll'}
                    data-testid="patrol-url-input"
                    value={url}
                    onChange={(e) => {
                      setUrl(e.target.value);
                      setValidationError(null);
                    }}
                    placeholder="http://127.0.0.1:3000/health"
                    className="font-mono-code"
                  />
                </Field>
              )}
              {kind === 'git_status' ? (
                <Notice data-testid="patrol-git-status-note">
                  {t('patrols.modal.gitStatusNoteBefore')}
                  <code className="font-mono-code text-[var(--text-primary)]">git status --porcelain</code>
                  {t('patrols.modal.gitStatusNoteAfter')}
                </Notice>
              ) : kind !== 'http_poll' && (
                <Field
                  id="patrol-command-input"
                  label={
                    kind === 'command'
                      ? t('patrols.modal.commandRequiredLabel')
                      : t('patrols.modal.commandOptionalLabel')
                  }
                  error={errorFor('patrol-command-input')}
                >
                  <Input
                    size="lg"
                    type="text"
                    required={kind === 'command'}
                    data-testid="patrol-command-input"
                    value={command}
                    onChange={(e) => {
                      setCommand(e.target.value);
                      setValidationError(null);
                    }}
                    placeholder={t('patrols.modal.commandPlaceholder')}
                    className="font-mono-code"
                  />
                </Field>
              )}

              <Field
                id="patrol-diff-mode-select"
                label={t('patrols.modal.diffModeLabel')}
                description={diffMode === 'new_lines' ? t('patrols.modal.diffNewLinesHint') : undefined}
              >
                <Select
                  size="lg"
                  data-testid="patrol-diff-mode-select"
                  value={diffMode}
                  options={[
                    { value: 'snapshot' as const, label: t('patrols.modal.diffSnapshot') },
                    { value: 'new_lines' as const, label: t('patrols.modal.diffNewLines') },
                  ]}
                  onChange={(next) => {
                    setDiffMode(next);
                    setSelectedPresetId(null);
                    setValidationError(null);
                  }}
                />
              </Field>

              {/* Cadence Quick Presets + Numeric Interval and Target Pane */}
              <div className="space-y-3">
                <Field layout="row" label={t('patrols.modal.cadenceLabel')}>
                  <SegmentedControl
                    data-testid="patrol-cadence"
                    value={CADENCE_PRESETS.find((preset) => preset.seconds === intervalSeconds)?.label ?? ''}
                    options={CADENCE_PRESETS.map((preset) => ({ value: preset.label, label: preset.label }))}
                    onChange={(label) => {
                      const preset = CADENCE_PRESETS.find((item) => item.label === label);
                      if (!preset) return;
                      setIntervalInput(String(preset.seconds));
                      setValidationError(null);
                    }}
                  />
                </Field>

                <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-3">
                  <Field
                    id="patrol-interval-input"
                    label={t('patrols.modal.intervalLabel')}
                    description={<span className="font-mono-code tabular-nums">{intervalDisplay}</span>}
                    error={errorFor('patrol-interval-input')}
                  >
                    <NumberInput
                      size="lg"
                      min={5}
                      data-testid="patrol-interval-input"
                      required
                      value={intervalInput}
                      onChange={(e) => {
                        setIntervalInput(e.target.value);
                        setValidationError(null);
                      }}
                      className="font-mono-code"
                    />
                  </Field>

                  <Field id="patrol-target-pane-select" label={t('patrols.modal.targetPaneLabel')}>
                    <Select
                      size="lg"
                      value={selectedTarget}
                      disabled={!wakePaneOnTrigger}
                      options={[
                        {
                          value: '',
                          label: advisor
                            ? t('patrols.modal.targetAuto', { name: advisor.name })
                            : t('patrols.modal.targetAutoUnavailable'),
                        },
                        ...panes.map((p) => ({ value: p.id, label: formatPaneWithRole(p, locale) })),
                      ]}
                      onChange={setTargetPaneId}
                    />
                  </Field>
                </div>
              </div>

              {/* Switch Toggles: Enabled, Wake Target Pane, Create Task on Trigger */}
              <div className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3">
                <Field
                  layout="row"
                  id="patrol-enabled-switch"
                  label={t('patrols.modal.enabledLabel')}
                  description={t('patrols.modal.enabledDesc')}
                  className="py-3"
                >
                  <Switch checked={enabled} onChange={setEnabled} />
                </Field>
                <Field
                  layout="row"
                  id="patrol-wake-switch"
                  label={t('patrols.modal.wakeLabel')}
                  description={t('patrols.modal.wakeDesc')}
                  className="py-3"
                >
                  <Switch checked={wakePaneOnTrigger} onChange={setWakePaneOnTrigger} />
                </Field>
                <Field
                  layout="row"
                  id="patrol-create-task-switch"
                  label={t('patrols.modal.createTaskLabel')}
                  description={t('patrols.modal.createTaskDesc')}
                  className="py-3"
                >
                  <Switch checked={createTaskOnTrigger} onChange={setCreateTaskOnTrigger} />
                </Field>
              </div>

              {/* Wake Prompt */}
              <Field id="patrol-prompt-textarea" label={t('patrols.modal.promptLabel')}>
                <Textarea
                  size="lg"
                  rows={3}
                  disabled={!wakePaneOnTrigger}
                  value={promptTemplate}
                  onChange={(e) => setPromptTemplate(e.target.value)}
                  placeholder={t('patrols.modal.promptPlaceholder')}
                />
              </Field>

              {/* 去重窗口默认收起 */}
              <Disclosure
                divided
                open={advancedOpen}
                onOpenChange={setAdvancedOpen}
                label={t('patrols.modal.advancedToggle')}
                summary={t('patrols.modal.advancedSummaryDedup', { window: dedupDisplay })}
                data-testid="patrol-modal-advanced"
              >
                <Field
                  id="patrol-dedup-input"
                  label={t('patrols.modal.dedupLabel')}
                  description={
                    <>
                      <span className="font-mono-code tabular-nums">{dedupDisplay}</span>
                      {' · '}
                      {t('patrols.modal.dedupHint')}
                    </>
                  }
                  error={errorFor('patrol-dedup-input')}
                >
                  <NumberInput
                    size="lg"
                    min={0}
                    required
                    value={dedupInput}
                    onChange={(e) => {
                      setDedupInput(e.target.value);
                      setValidationError(null);
                    }}
                    className="font-mono-code"
                  />
                </Field>
              </Disclosure>
            </fieldset>
          </DialogBody>

          <DialogFooter>
            {formError && (
              <Notice tone="danger" data-testid="patrol-validation-error" className="basis-full">
                {formError}
              </Notice>
            )}
            <Button
              variant="secondary"
              size="lg"
              data-testid="patrol-cancel-button"
              disabled={submitting}
              onClick={requestCloseForm}
            >
              {t('patrols.modal.cancel')}
            </Button>
            <Button
              type="submit"
              variant="tinted"
              size="lg"
              data-testid="patrol-submit-button"
              disabled={submitting}
            >
              <AddIcon />
              <span>
                {submitting
                  ? t('patrols.modal.saving')
                  : editingPatrol
                    ? t('patrols.modal.savePatrol')
                    : t('patrols.modal.createPatrol')}
              </span>
            </Button>
          </DialogFooter>
        </form>
      </Dialog>

      <ConfirmDialog
        destructive
        open={pendingDiscard !== null}
        stopKeyPropagation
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
