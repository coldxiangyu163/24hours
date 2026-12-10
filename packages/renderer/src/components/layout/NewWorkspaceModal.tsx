import { useState, useEffect, useCallback, useId, useMemo, useRef, type FormEvent } from 'react';
import { CheckCircle2, ChevronRight, FolderOpen, Layers, Rocket, Sparkles } from 'lucide-react';
import {
  DEFAULT_AGENT_LANGUAGE,
  DEFAULT_DRAFT_WAIT_MS,
  DEFAULT_MAX_REVIEW_ROUNDS,
  getAdapterPreset,
  SQUAD_TEMPLATES,
  type InspectRepoResponse,
  type PaneConfig,
  type SquadTemplate,
} from '@24hours/shared';
import { translate, useI18n, type Locale, type TranslationKey } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import {
  DEFAULT_ADAPTER_PREFERENCES,
  arrangeAdapters,
} from '../../utils/adapterPreferences';
import { recommendSquadPaneAdapters } from '../../utils/cliRecommendation';
import { ROLE_META, type DetectedAdapter } from '../../utils/format';
import { CliAdapterPicker, type CliAdapterPickerOption } from '../common/CliAdapterPicker';
import { CliBrandIcon } from '../common/CliBrandIcon';
import { toVerifyCommandConfigs } from '../../utils/verifyCommands';
import { ModelCombobox } from '../common/ModelCombobox';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Dialog, DialogBody, DialogHeader } from '../ui/dialog';
import { Field } from '../ui/field';
import { Input } from '../ui/input';
import { Notice } from '../ui/notice';
import { SectionLabel } from '../ui/page-header';
import { Spinner } from '../ui/spinner';
import { Stepper } from '../ui/stepper';
import { formatPausedRepoConfigFields } from './SecurityBanners';

interface WorkspaceCreatorFormProps {
  onSuccess?: () => void;
  onCancel?: () => void;
  compact?: boolean;
}

type PaneOverride = Pick<PaneConfig, 'adapterId' | 'model'>;

// 推荐验证命令：等宽小标签
const CODE_CHIP_CLASS =
  'font-mono-code rounded-sm border border-[var(--border-subtle)] bg-[var(--bg-app)] px-1.5 py-0.5 text-11 text-[var(--text-secondary)]';

function inferWorkspaceNameFromPath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const segments = cleaned.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? '';
}

const TEMPLATE_COPY_KEYS: Record<
  string,
  { nameKey: TranslationKey; descriptionKey: TranslationKey }
> = {
  'squad-3pane': {
    nameKey: 'newWorkspace.template.squad-3pane.name',
    descriptionKey: 'newWorkspace.template.squad-3pane.description',
  },
  'squad-2pane': {
    nameKey: 'newWorkspace.template.squad-2pane.name',
    descriptionKey: 'newWorkspace.template.squad-2pane.description',
  },
  'squad-solo': {
    nameKey: 'newWorkspace.template.squad-solo.name',
    descriptionKey: 'newWorkspace.template.squad-solo.description',
  },
  'squad-4pane-dual-review': {
    nameKey: 'newWorkspace.template.squad-4pane-dual-review.name',
    descriptionKey: 'newWorkspace.template.squad-4pane-dual-review.description',
  },
};

const REVIEW_MODE_KEYS: Record<string, TranslationKey> = {
  dual_consensus: 'newWorkspace.reviewMode.dual_consensus',
  advisor_synthesizes: 'newWorkspace.reviewMode.advisor_synthesizes',
};

/**
 * Strips duplicated product/command names from CLI `--version` strings so dropdown
 * options render cleanly (e.g. "2.1.318 (Claude Code)" -> "2.1.318",
 * "codex-cli 0.169.0" -> "0.169.0", "omp/19.1.1" -> "19.1.1").
 */
export function cleanAdapterVersion(
  adapterName: string,
  adapterId: string,
  rawVersion?: string,
): string | null {
  if (!rawVersion) return null;
  let v = rawVersion.trim();
  if (!v) return null;

  // Strip trailing parenthetical echoing the adapter name or id
  v = v
    .replace(/\s*\([^)]*\)\s*$/, (match) => {
      const inner = match.replace(/[()]/g, '').trim().toLowerCase();
      const nameLower = adapterName.toLowerCase();
      const idLower = adapterId.toLowerCase();
      if (
        inner === nameLower ||
        inner === idLower ||
        nameLower.includes(inner) ||
        inner.includes(idLower)
      ) {
        return '';
      }
      return match;
    })
    .trim();

  // Strip leading id/command prefix like "codex-cli ", "omp/", "agy "
  const escapedId = adapterId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefixRegex = new RegExp(`^${escapedId}(?:[-_ ]?cli)?[\\s/:@-]+`, 'i');
  v = v.replace(prefixRegex, '').trim();

  // Strip leading full adapter name if present (e.g. "Claude Code 2.1.318")
  const baseName = adapterName.replace(/\s*\([^)]*\)\s*/g, '').trim();
  if (baseName) {
    const escapedName = baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    v = v.replace(new RegExp(`^${escapedName}[\\s/:@-]+`, 'i'), '').trim();
  }

  // Strip a bare leading "v" prefix before a version number (e.g. "v1.19.5" -> "1.19.5")
  v = v.replace(/^v(?=[0-9])/i, '').trim();

  return v || null;
}

const FALLBACK_PICKER_ADAPTERS: readonly CliAdapterPickerOption[] = [
  { id: 'claude', name: 'Claude Code' },
  { id: 'codex', name: 'Codex CLI' },
  { id: 'agy', name: 'Antigravity CLI (agy)' },
  { id: 'omp', name: 'Oh My Pi (omp)' },
  { id: 'opencode', name: 'OpenCode' },
  { id: 'gemini', name: 'Gemini CLI' },
  { id: 'pi', name: 'Pi Agent' },
  { id: 'shell', name: 'Interactive Shell' },
];

export function formatAdapterOptionLabel(
  adapter: Pick<DetectedAdapter, 'id' | 'name' | 'version' | 'detected'>,
  locale: Locale = 'en',
): string {
  const statusGlyph = adapter.detected ? '● ' : '○ ';
  const cleanedVersion = cleanAdapterVersion(adapter.name, adapter.id, adapter.version);
  if (cleanedVersion) {
    return `${statusGlyph}${adapter.name} · ${cleanedVersion}`;
  }
  const statusText = adapter.detected
    ? translate(locale, 'newWorkspace.adapterReady')
    : translate(locale, 'newWorkspace.adapterNotFound');
  return `${statusGlyph}${adapter.name} · ${statusText}`;
}

export function WorkspaceCreatorForm({
  onSuccess,
  onCancel,
  compact = false,
}: WorkspaceCreatorFormProps) {
  const { locale, t } = useI18n();
  const formId = useId();
  const adapters = useAppStore((s) => s.adapters);
  const adapterPreferences = useAppStore(
    (s) => s.adapterPreferences ?? DEFAULT_ADAPTER_PREFERENCES,
  );
  const orderedAdapters = useMemo(
    () => arrangeAdapters(adapters, adapterPreferences).pickerOrder,
    [adapters, adapterPreferences],
  );
  // Adapter detection may still be loading; keep the built-in runtimes selectable meanwhile.
  const pickerAdapters = useMemo<readonly CliAdapterPickerOption[]>(
    () => orderedAdapters.length > 0
      ? orderedAdapters
      : FALLBACK_PICKER_ADAPTERS.map((adapter) => adapter.id === 'shell'
        ? { ...adapter, name: t('newWorkspace.interactiveShell') }
        : adapter),
    [orderedAdapters, t],
  );
  const templates = useAppStore((s) => s.templates);
  const createWorkspace = useAppStore((s) => s.createWorkspace);
  const inspectRepo = useAppStore((s) => s.inspectRepo);
  const pushToast = useAppStore((s) => s.pushToast);

  const availableTemplates: readonly SquadTemplate[] =
    templates.length > 0 ? templates : SQUAD_TEMPLATES;

  const [name, setName] = useState('');
  const nameManuallyEditedRef = useRef(false);
  const [repoPath, setRepoPath] = useState('');
  const repoInputRef = useRef<HTMLInputElement>(null);
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [branchManuallyEdited, setBranchManuallyEdited] = useState(false);
  const branchManuallyEditedRef = useRef(false);
  const [templateId, setTemplateId] = useState<string>(availableTemplates[0]?.id ?? 'squad-3pane');
  const [paneOverrides, setPaneOverrides] = useState<ReadonlyMap<string, PaneOverride>>(() => new Map());
  const [panesManuallyEdited, setPanesManuallyEdited] = useState(false);
  const [worktreeEnabled, setWorktreeEnabled] = useState(true);
  const [maxReviewRounds, setMaxReviewRounds] = useState<number>(DEFAULT_MAX_REVIEW_ROUNDS);
  const [autoStartPanes, setAutoStartPanes] = useState(true);
  const [teamPickerOpen, setTeamPickerOpen] = useState(false);
  const changeTeamButtonRef = useRef<HTMLButtonElement>(null);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [trustRepoConfig, setTrustRepoConfig] = useState(false);
  const [adoptRecommendedVerify, setAdoptRecommendedVerify] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [inspectedRepo, setInspectedRepo] = useState<{
    path: string;
    result: InspectRepoResponse;
  } | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const inspectReqIdRef = useRef(0);
  const submitEpochRef = useRef(0);
  const latestRepoPathRef = useRef(repoPath);
  latestRepoPathRef.current = repoPath;
  const inFlightInspectRef = useRef<{
    path: string;
    promise: Promise<InspectRepoResponse | null>;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      submitEpochRef.current += 1;
      inspectReqIdRef.current += 1;
      inFlightInspectRef.current = null;
    };
  }, []);

  const runInspectRepo = useCallback(
    async (rawPath: string): Promise<InspectRepoResponse | null> => {
      const trimmed = rawPath.trim();
      if (!trimmed) {
        inspectReqIdRef.current += 1;
        inFlightInspectRef.current = null;
        setInspecting(false);
        setInspectedRepo(null);
        setInspectError(null);
        return null;
      }

      if (inFlightInspectRef.current?.path === trimmed) {
        return inFlightInspectRef.current.promise;
      }

      const reqId = ++inspectReqIdRef.current;
      setInspecting(true);
      setInspectError(null);
      const promise = (async (): Promise<InspectRepoResponse | null> => {
        try {
          const result = await inspectRepo(trimmed);
          if (inspectReqIdRef.current !== reqId || latestRepoPathRef.current.trim() !== trimmed) {
            return null;
          }
          setInspectedRepo({ path: trimmed, result });
          if (result.valid && result.defaultBranch && !branchManuallyEditedRef.current) {
            setDefaultBranch(result.defaultBranch);
          }
          return result;
        } catch (err) {
          if (inspectReqIdRef.current !== reqId || latestRepoPathRef.current.trim() !== trimmed) {
            return null;
          }
          setInspectedRepo(null);
          setInspectError(err instanceof Error ? err.message : String(err));
          return null;
        } finally {
          if (inspectReqIdRef.current === reqId) {
            inFlightInspectRef.current = null;
            setInspecting(false);
          }
        }
      })();
      inFlightInspectRef.current = { path: trimmed, promise };
      return promise;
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

  const selectedTemplate =
    availableTemplates.find((tmpl) => tmpl.id === templateId) ?? availableTemplates[0];
  const cliRecommendation = useMemo(
    () =>
      recommendSquadPaneAdapters(
        selectedTemplate?.panes ?? [],
        adapters,
        adapterPreferences,
      ),
    [selectedTemplate, adapters, adapterPreferences],
  );
  const paneDrafts = useMemo(() => {
    return cliRecommendation.panes.map((pane, idx) => {
      const override = paneOverrides.get(`${selectedTemplate?.id}/${idx}`);
      if (
        override &&
        (orderedAdapters.length === 0 ||
          orderedAdapters.some((a) => a.id === override.adapterId))
      ) {
        return { ...pane, adapterId: override.adapterId, model: override.model };
      }
      return pane;
    });
  }, [cliRecommendation.panes, selectedTemplate?.id, orderedAdapters, paneOverrides]);
  const hasActiveTemplateOverrides = useMemo(() => {
    const prefix = `${selectedTemplate?.id}/`;
    for (const key of paneOverrides.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }, [paneOverrides, selectedTemplate?.id]);

  const canBrowseDirectory = Boolean(
    typeof window !== 'undefined' && window.twentyFourHours?.pickDirectory,
  );

  const handleRepoPathChange = (nextPath: string) => {
    submitEpochRef.current += 1;
    latestRepoPathRef.current = nextPath;
    setRepoPath(nextPath);
    setSubmitting(false);
    setError(null);
    if (inFlightInspectRef.current && inFlightInspectRef.current.path !== nextPath.trim()) {
      inspectReqIdRef.current += 1;
      inFlightInspectRef.current = null;
      setInspecting(false);
    }
    if (!nameManuallyEditedRef.current) {
      setName(inferWorkspaceNameFromPath(nextPath));
    }
    setTrustRepoConfig(false);
    setAdoptRecommendedVerify(false);
    setInspectError(null);
    if (inspectedRepo && inspectedRepo.path !== nextPath.trim()) {
      setInspectedRepo(null);
    }
  };

  const handleCancel = () => {
    submitEpochRef.current += 1;
    inspectReqIdRef.current += 1;
    inFlightInspectRef.current = null;
    setInspecting(false);
    setSubmitting(false);
    onCancel?.();
  };

  const handleBrowse = async () => {
    if (!window.twentyFourHours?.pickDirectory) return;
    try {
      const picked = await window.twentyFourHours.pickDirectory();
      if (picked) {
        handleRepoPathChange(picked);
        void runInspectRepo(picked);
      }
    } catch {
      pushToast({ title: t('newWorkspace.directoryPickerCancelled'), tone: 'info' });
    }
  };

  const handlePaneOverride = (idx: number, override: PaneOverride) => {
    setPanesManuallyEdited(true);
    const key = `${selectedTemplate?.id}/${idx}`;
    setPaneOverrides((previous) => new Map(previous).set(key, override));
  };

  const handleResetCliRecommendation = () => {
    const prefix = `${selectedTemplate?.id}/`;
    setPaneOverrides((previous) => {
      const next = new Map(previous);
      for (const key of next.keys()) {
        if (key.startsWith(prefix)) next.delete(key);
      }
      return next;
    });
  };

  const trimmedRepoPath = repoPath.trim();
  const currentInspection =
    inspectedRepo && inspectedRepo.path === trimmedRepoPath ? inspectedRepo.result : null;
  const repoInvalidMessage =
    currentInspection && !currentInspection.valid
      ? currentInspection.error ||
        (!currentInspection.exists
          ? t('newWorkspace.errDirNotFound')
          : !currentInspection.isGitRepo
            ? t('newWorkspace.errNotGitRepo')
            : t('newWorkspace.errInvalidRepoPath'))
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
    ? formatPausedRepoConfigFields(currentInspection.repoConfigSummary, locale)
    : [];
  const recommendedVerifyCommands =
    currentInspection?.valid && Array.isArray(currentInspection.recommendedVerifyCommands)
      ? currentInspection.recommendedVerifyCommands
      : [];

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const epoch = ++submitEpochRef.current;
    const submittedPath = trimmedRepoPath;
    setError(null);
    if (!submittedPath) {
      setError(t('newWorkspace.errRepoRequired'));
      repoInputRef.current?.focus();
      return;
    }
    const resolvedName =
      name.trim() || (!nameManuallyEditedRef.current ? inferWorkspaceNameFromPath(submittedPath) : '');
    if (!resolvedName) {
      setCustomizeOpen(true);
      setError(t('newWorkspace.errNameRequired'));
      return;
    }
    if (currentInspection && !currentInspection.valid) {
      setError(repoInvalidMessage || t('newWorkspace.errRepoMustBeGit'));
      repoInputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    try {
      const inspection = currentInspection ?? (await runInspectRepo(submittedPath));
      if (submitEpochRef.current !== epoch || latestRepoPathRef.current.trim() !== submittedPath) {
        return;
      }
      if (inspection && !inspection.valid) {
        const invalidMsg =
          inspection.error ||
          (!inspection.exists
            ? t('newWorkspace.errDirNotFound')
            : !inspection.isGitRepo
              ? t('newWorkspace.errNotGitRepo')
              : t('newWorkspace.errInvalidRepoPath'));
        setError(invalidMsg);
        repoInputRef.current?.focus();
        return;
      }

      const resolvedDefaultBranch = branchManuallyEditedRef.current
        ? defaultBranch.trim() || 'main'
        : inspection?.valid && inspection.defaultBranch
          ? inspection.defaultBranch
          : defaultBranch.trim() || 'main';
      const untrustedExec = Boolean(
        inspection?.valid && inspection.hasRepoConfig && inspection.repoConfigHasExecFields,
      );
      const customRepoPanes = Boolean(
        untrustedExec && inspection?.repoConfigSummary?.hasCustomPaneCommands,
      );
      const trustedRepoPanes = customRepoPanes && trustRepoConfig && !panesManuallyEdited;

      const resolvedVerifyCommands =
        adoptRecommendedVerify &&
        inspection?.valid &&
        Array.isArray(inspection.recommendedVerifyCommands) &&
        inspection.recommendedVerifyCommands.length > 0
          ? toVerifyCommandConfigs(inspection.recommendedVerifyCommands)
          : undefined;

      await createWorkspace({
        name: resolvedName,
        repoPath: submittedPath,
        defaultBranch: resolvedDefaultBranch,
        squadTemplateId: trustedRepoPanes ? undefined : selectedTemplate?.id,
        reviewMode: trustedRepoPanes ? undefined : selectedTemplate?.defaultReviewMode,
        ...(inspection?.hasRepoConfig ? {} : { agentLanguage: DEFAULT_AGENT_LANGUAGE }),
        panes: trustedRepoPanes
          ? undefined
          : paneDrafts.map(({ model, ...pane }) => {
              const modelId = pane.adapterId === 'shell' ? '' : model?.trim();
              return modelId ? { ...pane, model: modelId } : pane;
            }),
        worktreeEnabled,
        maxReviewRounds: Math.max(1, Math.min(10, Number(maxReviewRounds) || 2)),
        draftWaitMs: DEFAULT_DRAFT_WAIT_MS,
        autoStartPanes,
        ...(resolvedVerifyCommands ? { verifyCommands: resolvedVerifyCommands } : {}),
        trustRepoConfig: untrustedExec ? trustRepoConfig : undefined,
      });
      if (submitEpochRef.current !== epoch || latestRepoPathRef.current.trim() !== submittedPath) {
        return;
      }
      onSuccess?.();
    } catch (err) {
      if (submitEpochRef.current === epoch && latestRepoPathRef.current.trim() === submittedPath) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (submitEpochRef.current === epoch) {
        setSubmitting(false);
      }
    }
  };

  const adapterNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const adapter of adapters) {
      map.set(adapter.id, adapter.name);
    }
    return map;
  }, [adapters]);

  const resolvePaneRuntimeName = useCallback(
    (adapterId: string): string => {
      if (adapterId === 'shell') {
        return adapterNameById.get('shell') ?? t('newWorkspace.interactiveShell');
      }
      return adapterNameById.get(adapterId) ?? getAdapterPreset(adapterId)?.name ?? adapterId;
    },
    [adapterNameById, t],
  );

  const recommendationNote = useMemo(() => {
    if (useTrustedRepoPanes || hasActiveTemplateOverrides) return null;
    const primaryCliId =
      cliRecommendation.uniqueAssignedAgentIds[0] ??
      cliRecommendation.detectedAgentIds[0];
    switch (cliRecommendation.strategy) {
      case 'heterogeneous':
        return t('newWorkspace.recommendationHeterogeneous', {
          count: cliRecommendation.uniqueAssignedAgentIds.length,
        });
      case 'single_cli':
        return primaryCliId
          ? t('newWorkspace.recommendationSingleCli', {
              cli: resolvePaneRuntimeName(primaryCliId),
            })
          : null;
      case 'single_role':
        return primaryCliId
          ? t('newWorkspace.recommendationSingleRole', {
              cli: resolvePaneRuntimeName(primaryCliId),
            })
          : null;
      case 'shell_fallback':
        return t('newWorkspace.recommendationShellFallback');
      case 'unscanned':
      default:
        return null;
    }
  }, [
    useTrustedRepoPanes,
    hasActiveTemplateOverrides,
    cliRecommendation,
    resolvePaneRuntimeName,
    t,
  ]);

  const selectedTemplateCopyKeys = selectedTemplate
    ? TEMPLATE_COPY_KEYS[selectedTemplate.id]
    : undefined;
  const currentTeamLabel = useTrustedRepoPanes
    ? t('newWorkspace.summaryRepoPanes')
    : selectedTemplateCopyKeys
      ? t(selectedTemplateCopyKeys.nameKey)
      : (selectedTemplate?.name ?? '');

  const detectedOrManualBranch = branchManuallyEdited
    ? defaultBranch.trim()
    : currentInspection?.valid && currentInspection.defaultBranch
      ? currentInspection.defaultBranch.trim()
      : '';
  const parsedMaxReviewRounds = Number(maxReviewRounds);
  const reviewRoundsChanged =
    Number.isFinite(parsedMaxReviewRounds) &&
    parsedMaxReviewRounds !== DEFAULT_MAX_REVIEW_ROUNDS;
  const customizeSummaryParts = [
    name.trim() || undefined,
    detectedOrManualBranch || undefined,
    !worktreeEnabled ? t('newWorkspace.summaryWorktreeOff') : undefined,
    reviewRoundsChanged
      ? `${t('newWorkspace.maxReviewRounds')} ${parsedMaxReviewRounds}`
      : undefined,
  ].filter((part): part is string => Boolean(part));
  const customizeSummary = customizeSummaryParts.join(' · ');

  return (
    <form onSubmit={handleSubmit} className={`@container [overflow-wrap:anywhere] ${compact ? 'space-y-3.5' : 'space-y-4'}`}>
      {error && (
        <Notice tone="danger" data-testid="workspace-form-error" id={`${formId}-error`}>
          {error}
        </Notice>
      )}

      {/* Primary Step 1 Decision A: Git Repository Path */}
      <div className="space-y-1.5">
        <Field
          id={`${formId}-repo-path`}
          label={t('newWorkspace.repoPath')}
          error={repoInvalidMessage ? <span data-testid="repo-validation-error">{repoInvalidMessage}</span> : undefined}
        >
        <div className="flex flex-wrap items-center gap-2">
          <Input
            ref={repoInputRef}
            size="lg"
            aria-required="true"
            aria-invalid={!repoInvalidMessage && !trimmedRepoPath && error ? true : undefined}
            aria-describedby={!repoInvalidMessage && !trimmedRepoPath && error ? `${formId}-error` : undefined}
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
            placeholder={t('newWorkspace.repoPathPlaceholder')}
            className="font-mono-code flex-[1_1_14rem]"
          />
          {canBrowseDirectory && (
            <Button
              variant="secondary"
              size="lg"
              data-testid="workspace-browse-button"
              onClick={handleBrowse}
            >
              <FolderOpen />
              <span>{t('newWorkspace.browse')}</span>
            </Button>
          )}
        </div>
        </Field>

        {/* Inline repo validation status */}
        {inspecting && !repoInvalidMessage && (
          <div
            data-testid="repo-validating-status"
            className="flex items-center gap-1.5 text-12 text-[var(--text-muted)]"
          >
            <Spinner label={t('newWorkspace.inspectingRepo')} />
            <span aria-hidden="true">{t('newWorkspace.inspectingRepo')}</span>
          </div>
        )}

        {currentInspection?.valid && (
          <div
            data-testid="repo-validation-ok"
            className="flex flex-wrap items-center gap-1.5 text-12 text-[var(--ok-fg)]"
          >
            <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0" />
            <span>
              {currentInspection.defaultBranch
                ? t('newWorkspace.validRepoWithBranch', {
                    branch: currentInspection.defaultBranch,
                  })
                : t('newWorkspace.validRepo')}
            </span>
          </div>
        )}

        {recommendedVerifyCommands.length > 0 && (
          <div
            data-testid="repo-recommended-verify-panel"
            title={t('newWorkspace.recommendedVerifyTitle')}
            className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-2 text-12"
          >
            <Checkbox
              id={`${formId}-adopt-recommended-verify`}
              name="adoptRecommendedVerify"
              data-testid="adopt-recommended-verify-checkbox"
              checked={adoptRecommendedVerify}
              onChange={(e) => setAdoptRecommendedVerify(e.target.checked)}
            >
              {t('newWorkspace.adoptRecommendedVerify', {
                count: recommendedVerifyCommands.length,
              })}
            </Checkbox>
            <div className="flex flex-wrap items-center gap-1.5 pl-5.5">
              {recommendedVerifyCommands.map((cmd) => (
                <code
                  key={cmd}
                  className={CODE_CHIP_CLASS}
                >
                  {cmd}
                </code>
              ))}
            </div>
          </div>
        )}

        {/* Untrusted .24hours/workspace.json confirmation */}
        {hasUntrustedExecConfig && (
          <Notice
            data-testid="repo-config-trust-panel"
            tone="warn"
            title={
              <>
                {t('newWorkspace.repoConfigHeaderPrefix')}
                <code className="font-mono-code">
                  {currentInspection?.repoConfigSummary?.sourcePath || '.24hours/workspace.json'}
                </code>
              </>
            }
          >
            <p className="mt-0.5">
              {pausedRepoFields.length > 0
                ? t('newWorkspace.repoConfigContains', {
                    fields: pausedRepoFields.join(', '),
                  })
                : t('newWorkspace.repoConfigFallbackFields')}
              {t('newWorkspace.repoConfigPausedHint')}
            </p>
            <Checkbox
              id={`${formId}-trust-repo-config`}
              name="trustRepoConfig"
              data-testid="trust-repo-config-checkbox"
              checked={trustRepoConfig}
              onChange={(e) => setTrustRepoConfig(e.target.checked)}
              className="mt-2"
            >
              {t('newWorkspace.trustCheckboxPrefix')}
              {t('newWorkspace.trustCheckboxSuffix')}
            </Checkbox>
            {hasCustomRepoPanes && trustRepoConfig && (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[var(--text-secondary)]">
                <span>
                  {useTrustedRepoPanes
                    ? t('newWorkspace.usingRepoPanesNote')
                    : t('newWorkspace.customOverridesNote')}
                </span>
                {panesManuallyEdited && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="use-repo-panes-button"
                    onClick={() => setPanesManuallyEdited(false)}
                  >
                    {t('newWorkspace.useRepoPanes')}
                  </Button>
                )}
              </div>
            )}
          </Notice>
        )}
      </div>

      {/* Squad summary + default-collapsed template picker */}
      <div>
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-13">
            <span className="font-medium text-[var(--text-secondary)]">
              {t('newWorkspace.squadTemplate')}
            </span>
            <span aria-hidden="true" className="text-[var(--text-faint)]">
              ·
            </span>
            <span
              data-testid="workspace-selected-team-name"
              className="min-w-0 truncate font-semibold text-[var(--text-primary)]"
            >
              {currentTeamLabel}
            </span>
          </div>
          <Button
            ref={changeTeamButtonRef}
            variant="secondary"
            size="sm"
            data-testid="workspace-change-team-toggle"
            aria-expanded={teamPickerOpen}
            aria-controls={`${formId}-team-picker`}
            onClick={() => setTeamPickerOpen((prev) => !prev)}
          >
            <ChevronRight
              aria-hidden="true"
              className={`transition-transform duration-150 ease-[var(--ease)] ${teamPickerOpen ? 'rotate-90' : ''}`}
            />
            <span>{t('newWorkspace.changeTeam')}</span>
          </Button>
        </div>

        {teamPickerOpen && (
          <div
            id={`${formId}-team-picker`}
            data-testid="workspace-team-picker"
            className="mb-2.5 grid grid-cols-1 gap-2 @[28rem]:grid-cols-2"
          >
            {availableTemplates.map((tmpl) => {
              const selected = tmpl === selectedTemplate;
              const copyKeys = TEMPLATE_COPY_KEYS[tmpl.id];
              const tmplName = copyKeys ? t(copyKeys.nameKey) : tmpl.name;
              const tmplDesc = copyKeys ? t(copyKeys.descriptionKey) : tmpl.description;
              const reviewModeKey = tmpl.defaultReviewMode
                ? REVIEW_MODE_KEYS[tmpl.defaultReviewMode]
                : undefined;
              const reviewModeLabel = tmpl.defaultReviewMode
                ? reviewModeKey
                  ? t(reviewModeKey)
                  : tmpl.defaultReviewMode.replace(/_/g, ' ')
                : null;

              return (
                <button
                  key={tmpl.id}
                  type="button"
                  data-testid={`squad-template-${tmpl.id}`}
                  aria-pressed={selected}
                  onClick={() => {
                    setPanesManuallyEdited(true);
                    if (!selected) setPaneOverrides(new Map());
                    setTemplateId(tmpl.id);
                    setTeamPickerOpen(false);
                    changeTeamButtonRef.current?.focus();
                  }}
                  className={`focus-ring flex cursor-pointer flex-col rounded-lg border px-3 py-2 text-left transition-colors duration-150 ease-[var(--ease)] ${
                    selected
                      ? 'border-[var(--border-strong)] bg-[var(--bg-selected)]'
                      : 'border-[var(--border-subtle)] hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <span className="min-w-0 text-13 font-semibold text-[var(--text-primary)]">
                      {tmplName}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="tabular-nums text-12 text-[var(--text-muted)]">
                        {t('shell.paneCountShort', { count: tmpl.panes.length })}
                      </span>
                      {selected && (
                        <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-primary)]" />
                      )}
                    </div>
                  </div>
                  <div className="mt-0.5 text-12 wrap-anywhere text-[var(--text-muted)]">
                    {tmplDesc}
                    {tmpl.defaultReviewMode && tmpl.defaultReviewMode !== 'single' && reviewModeLabel && (
                      <span className="text-[var(--text-faint)]">
                        {' · '}{reviewModeLabel}
                      </span>
                    )}
                  </div>
                  <div className="mt-1.5 text-12 font-medium text-[var(--text-secondary)]">
                    {t('newWorkspace.templateTerminals', {
                      panes: tmpl.panes.map((pane) => pane.name).join(' · '),
                    })}
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {/* Always-visible terminal launch preview in default collapsed state */}
        <div
          data-testid="workspace-launch-preview"
          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/45 px-3 py-2 text-12 text-[var(--text-secondary)]"
        >
          {useTrustedRepoPanes ? (
            <span>
              {autoStartPanes
                ? t('newWorkspace.launchPreviewRepoPanes')
                : t('newWorkspace.launchPreviewRepoPanesStopped')}
            </span>
          ) : (
            <div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-[var(--text-primary)]">
                  {autoStartPanes
                    ? t('newWorkspace.launchPreviewStarting', { count: paneDrafts.length })
                    : t('newWorkspace.launchPreviewStopped', { count: paneDrafts.length })}
                </span>
                {paneDrafts.map((pane, idx) => (
                  <span
                    key={`${pane.role}-${pane.name}-${idx}`}
                    data-testid="workspace-launch-preview-pane"
                    className="inline-flex items-center gap-1 rounded-sm border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-12 text-[var(--text-primary)]"
                  >
                    <CliBrandIcon id={pane.adapterId} size="xs" />
                    <span className="font-semibold">{pane.name}</span>
                    <span className="text-[var(--text-muted)]">
                      ({resolvePaneRuntimeName(pane.adapterId)})
                    </span>
                  </span>
                ))}
              </div>
              {recommendationNote && (
                <p
                  data-testid="workspace-cli-recommendation-note"
                  className="mt-1.5 text-12 text-[var(--text-muted)]"
                >
                  {recommendationNote}
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Secondary Roles & Policy (default-collapsed L1 disclosure) */}
      <div className="border-t border-[var(--border-subtle)] pt-3">
        <button
          type="button"
          data-testid="workspace-customize-toggle"
          aria-expanded={customizeOpen}
          aria-controls={`${formId}-customize-panel`}
          onClick={() => setCustomizeOpen((prev) => !prev)}
          className="focus-ring flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left transition-colors duration-150 ease-[var(--ease)] hover:bg-[var(--bg-hover)]"
        >
          <span className="flex shrink-0 items-center gap-1.5 text-13 font-medium text-[var(--text-secondary)]">
            <ChevronRight
              aria-hidden="true"
              className={`size-3.5 text-[var(--text-muted)] transition-transform duration-150 ease-[var(--ease)] ${
                customizeOpen ? 'rotate-90' : ''
              }`}
            />
            <span>{t('newWorkspace.customizeToggle')}</span>
          </span>
          <span
            data-testid="workspace-customize-summary"
            className="min-w-0 truncate text-12 text-[var(--text-muted)]"
          >
            {customizeSummary}
          </span>
        </button>

        {customizeOpen && (
          <div id={`${formId}-customize-panel`} className="mt-3 space-y-4">
            {/* Workspace Name + Branch */}
            <div className="grid grid-cols-1 items-end gap-3 @[27rem]:grid-cols-3">
              <Field
                id={`${formId}-name`}
                label={t('newWorkspace.workspaceName')}
                className="@[27rem]:col-span-2"
              >
                <Input
                  size="lg"
                  name="workspaceName"
                  type="text"
                  data-testid="workspace-name-input"
                  value={name}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    nameManuallyEditedRef.current = nextVal.trim().length > 0;
                    setName(nextVal);
                  }}
                  placeholder={t('newWorkspace.workspaceNamePlaceholder')}
                />
              </Field>
              <Field
                id={`${formId}-branch`}
                label={
                  <span className="flex flex-wrap items-center justify-between gap-x-1.5">
                    <span>{t('newWorkspace.defaultBranch')}</span>
                    {currentInspection?.valid &&
                      currentInspection.defaultBranch &&
                      !branchManuallyEdited && (
                        <span className="text-12 font-normal text-[var(--text-muted)]">
                          {t('newWorkspace.autoDetected')}
                        </span>
                      )}
                  </span>
                }
              >
                <Input
                  size="lg"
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
                  className="font-mono-code"
                />
              </Field>
            </div>

            {/* Per-role CLI Adapter mapping (unboxed section separated by hairline) */}
            <div className="border-t border-[var(--border-subtle)] pt-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <SectionLabel as="h3">{t('newWorkspace.roleCliMapping')}</SectionLabel>
                <div className="flex items-center gap-2">
                  {hasActiveTemplateOverrides && (
                    <button
                      type="button"
                      data-testid="workspace-reset-cli-recommendation"
                      onClick={handleResetCliRecommendation}
                      className="focus-ring cursor-pointer rounded-sm text-12 font-medium text-[var(--accent-fg)] hover:underline"
                    >
                      {t('newWorkspace.recommendationReset')}
                    </button>
                  )}
                  <span className="tabular-nums text-12 text-[var(--text-muted)]">
                    {t('newWorkspace.detectedLocally', {
                      count: adapters.filter((a) => a.detected).length,
                    })}
                  </span>
                </div>
              </div>
              <div className="space-y-2">
                {paneDrafts.map((pane, idx) => {
                  const roleMeta = ROLE_META[pane.role] ?? ROLE_META.custom;
                  const firstIdxForRole = paneDrafts.findIndex((p) => p.role === pane.role);
                  const roleSuffix = idx === firstIdxForRole ? pane.role : `${pane.role}-${idx}`;
                  const adapterFieldId = `${formId}-role-adapter-${idx}`;
                  const modelFieldId = `${formId}-role-model-${idx}`;
                  const modelLabel = t('newWorkspace.modelOverrideSrOnly', { name: pane.name });
                  return (
                    <div
                      key={`${pane.role}-${pane.name}-${idx}`}
                      className="grid grid-cols-1 items-center gap-2 @[22rem]:grid-cols-2 @[33rem]:grid-cols-12"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5 @[22rem]:col-span-2 @[33rem]:col-span-3">
                        <span
                          className={`inline-flex shrink-0 items-center rounded-sm border px-1.5 py-0.5 text-11 font-medium uppercase ${roleMeta.badgeClass}`}
                        >
                          {roleMeta.shortLabel}
                        </span>
                        <span className="min-w-0 text-13 font-medium text-[var(--text-primary)]">
                          {pane.name}
                        </span>
                        {pane.tab && <Badge className="max-w-full">{pane.tab}</Badge>}
                      </div>

                      <div className="min-w-0 @[33rem]:col-span-5">
                        <label htmlFor={adapterFieldId} className="sr-only">
                          {t('newWorkspace.cliRuntimeSrOnly', { name: pane.name })}
                        </label>
                        <CliAdapterPicker
                          id={adapterFieldId}
                          name={`paneAdapter-${idx}`}
                          testId={`role-adapter-${roleSuffix}`}
                          label={t('newWorkspace.cliRuntimeSrOnly', { name: pane.name })}
                          value={pane.adapterId}
                          adapters={pickerAdapters}
                          pinnedIds={adapterPreferences.pinnedIds}
                          onChange={(adapterId) => {
                            if (adapterId !== pane.adapterId) handlePaneOverride(idx, { adapterId });
                          }}
                        />
                      </div>

                      <div className="min-w-0 @[33rem]:col-span-4">
                        <label htmlFor={modelFieldId} className="sr-only">
                          {modelLabel}
                        </label>
                        <ModelCombobox
                          id={modelFieldId}
                          name={`paneModel-${idx}`}
                          testId={`role-model-${roleSuffix}`}
                          label={modelLabel}
                          contextLabel={pane.name}
                          adapterId={pane.adapterId}
                          value={pane.adapterId === 'shell' ? '' : pane.model ?? ''}
                          onChange={(model) =>
                            handlePaneOverride(idx, { adapterId: pane.adapterId, model })
                          }
                          placeholder={t('newWorkspace.modelPlaceholder')}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Guardrails row (unboxed section separated by hairline, monochrome icons) */}
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] items-center gap-3 border-t border-[var(--border-subtle)] pt-3">
              <Checkbox
                id={`${formId}-worktree-enabled`}
                name="worktreeEnabled"
                data-testid="workspace-worktree-toggle"
                checked={worktreeEnabled}
                onChange={(e) => setWorktreeEnabled(e.target.checked)}
              >
                <span className="flex items-center gap-1.5">
                  <Layers aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
                  <span>{t('newWorkspace.worktreeIsolation')}</span>
                </span>
              </Checkbox>

              <Checkbox
                id={`${formId}-auto-start`}
                name="autoStartPanes"
                checked={autoStartPanes}
                onChange={(e) => setAutoStartPanes(e.target.checked)}
              >
                <span className="flex items-center gap-1.5">
                  <Sparkles aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
                  <span>{t('newWorkspace.launchPanesImmediately')}</span>
                </span>
              </Checkbox>

              <Field layout="row" label={t('newWorkspace.maxReviewRounds')}>
                <Stepper
                  data-testid="workspace-max-rounds-input"
                  min={1}
                  max={10}
                  value={maxReviewRounds}
                  onChange={setMaxReviewRounds}
                />
              </Field>
            </div>
          </div>
        )}
      </div>

      {/* Submit */}
      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {onCancel && (
          <Button
            variant="secondary"
            size="lg"
            data-testid="create-workspace-cancel"
            onClick={handleCancel}
          >
            {t('common.cancel')}
          </Button>
        )}
        <Button
          type="submit"
          variant="tinted"
          size="lg"
          data-testid="create-workspace-submit"
          disabled={submitting}
        >
          <Rocket />
          <span>
            {autoStartPanes
              ? submitting
                ? t('newWorkspace.launchingSquad')
                : t('newWorkspace.createAndLaunch')
              : submitting
                ? t('newWorkspace.creatingWorkspace')
                : t('newWorkspace.createWorkspace')}
          </span>
        </Button>
      </div>
    </form>
  );
}

export function NewWorkspaceModal() {
  const { t } = useI18n();
  const open = useAppStore((s) => s.newWorkspaceModalOpen);
  const setOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);

  if (!open) return null;

  return (
    <Dialog open={open} size="lg" onClose={() => setOpen(false)} testId="new-workspace-modal">
      <DialogHeader>{t('newWorkspace.modalTitle')}</DialogHeader>
      <DialogBody>
        <p className="text-12 text-[var(--text-muted)]">{t('newWorkspace.modalSubtitle')}</p>
        <WorkspaceCreatorForm
          onSuccess={() => setOpen(false)}
          onCancel={() => setOpen(false)}
        />
      </DialogBody>
    </Dialog>
  );
}
