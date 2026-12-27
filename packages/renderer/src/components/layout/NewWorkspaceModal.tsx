import { useState, useEffect, useCallback, useId, useMemo, useRef, type FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  FolderOpen,
  Layers,
  Loader2,
  Rocket,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_AGENT_LANGUAGE,
  DEFAULT_DRAFT_WAIT_MS,
  DEFAULT_MAX_REVIEW_ROUNDS,
  adapterSupportsReadOnlyMode,
  getAdapterPreset,
  resolvePanePromptAdapterSupport,
  TEAM_DRAFT_GENERATOR_ADAPTER_IDS,
  SQUAD_TEMPLATES,
  type InspectRepoResponse,
  type PaneConfig,
  type SquadTemplate,
} from '@24hours/shared';
import { translate, useI18n, type Locale, type TranslationKey } from '../../i18n';
import { ApiClientError } from '../../api/client';
import { useAppStore } from '../../store/appStore';
import { RepositoryField, setupSession, useRepositoryLocation } from './RepositoryLocation';
import {
  DEFAULT_ADAPTER_PREFERENCES,
  arrangeAdapters,
} from '../../utils/adapterPreferences';
import { recommendSquadPaneAdapters } from '../../utils/cliRecommendation';
import { formatDurationMs, ROLE_META, type DetectedAdapter } from '../../utils/format';
import { CliAdapterPicker, type CliAdapterPickerOption } from '../common/CliAdapterPicker';
import { CliBrandIcon } from '../common/CliBrandIcon';
import { toVerifyCommandConfigs } from '../../utils/verifyCommands';
import { ModalShell } from '../common/ModalShell';
import { ModelCombobox } from '../common/ModelCombobox';
import { formatPausedRepoConfigFields } from '../../utils/repoConfig';

interface WorkspaceCreatorFormProps {
  onSuccess?: () => void;
  onCancel?: () => void;
  compact?: boolean;
  initialRepoPath?: string;
}

type PaneOverride = Pick<PaneConfig, 'adapterId' | 'model'>;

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

export function WorkspaceCreatorForm(props: WorkspaceCreatorFormProps) {
  const session = useAppStore(setupSession);
  return <WorkspaceEditor key={session} {...props} />;
}

function WorkspaceEditor({
  onSuccess,
  onCancel,
  compact = false,
  initialRepoPath = '',
}: WorkspaceCreatorFormProps) {
  const { locale, t } = useI18n();
  const formId = useId();
  const location = useRepositoryLocation();
  const { session } = location;
  const adapters = useAppStore((s) => s.adapters);
  const adapterPreferences = useAppStore(
    (s) => s.adapterPreferences ?? DEFAULT_ADAPTER_PREFERENCES,
  );
  const arrangedAdapters = useMemo(
    () => arrangeAdapters(adapters, adapterPreferences),
    [adapters, adapterPreferences],
  );
  const orderedAdapters = arrangedAdapters.pickerOrder;
  const readOnlyAlternative = arrangedAdapters.active.find(adapter => adapterSupportsReadOnlyMode(adapter.id));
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
  const fetchAdapters = useAppStore(s => s.fetchAdapters);
  const scanning = useAppStore(s => s.adaptersLoading);
  const generatorMissing = adapters.length > 0 && !adapters.some(a =>
    a.detected && TEAM_DRAFT_GENERATOR_ADAPTER_IDS.some(id => id === a.id));
  const openTeamDraftModal = useAppStore((s) => s.openTeamDraftModal);

  const availableTemplates: readonly SquadTemplate[] =
    templates.length > 0 ? templates : SQUAD_TEMPLATES;

  const [name, setName] = useState(() => inferWorkspaceNameFromPath(initialRepoPath));
  const nameManuallyEditedRef = useRef(false);
  const [repoPath, setRepoPath] = useState(initialRepoPath);
  const repoInputRef = useRef<HTMLInputElement>(null);
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [branchManuallyEdited, setBranchManuallyEdited] = useState(false);
  const branchManuallyEditedRef = useRef(false);
  const [templateId, setTemplateId] = useState<string>(availableTemplates[0]?.id ?? 'squad-3pane');
  const [paneOverrides, setPaneOverrides] = useState<ReadonlyMap<string, PaneOverride>>(() => new Map());
  const [panesManuallyEdited, setPanesManuallyEdited] = useState(false);
  const [worktreeChoice, setWorktreeEnabled] = useState<boolean>();
  const [roundsChoice, setMaxReviewRounds] = useState<number>();
  const [startChoice, setAutoStartPanes] = useState<boolean>();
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
  const [pathRequired, setPathRequired] = useState(false);
  const [previewChanged, setPreviewChanged] = useState(false);
  const revisionNotice = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      submitEpochRef.current += 1;
      inspectReqIdRef.current += 1;
      inFlightInspectRef.current = null;
    };
  }, []);

  const runInspectRepo = useCallback(
    async (rawPath: string): Promise<InspectRepoResponse | null> => {
      if (session !== setupSession(useAppStore.getState())) return null;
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
          if (!result || typeof result.valid !== 'boolean') throw new Error('Invalid repository inspection response.');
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
    [inspectRepo, session],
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
    if (inspectedRepo?.path === trimmed || inspectError) return;

    const timer = window.setTimeout(() => {
      void runInspectRepo(trimmed);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [repoPath, inspectedRepo?.path, inspectError, runInspectRepo]);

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
  const unsupportedReadOnly = paneDrafts.filter(pane =>
    pane.permissionScope === 'read-only' && !adapterSupportsReadOnlyMode(pane.adapterId));
  const unsupportedPrompt = paneDrafts.filter(pane => pane.adapterId !== 'shell' &&
    resolvePanePromptAdapterSupport(pane.adapterId).level === 'unsupported');
  const hasActiveTemplateOverrides = useMemo(() => {
    const prefix = `${selectedTemplate?.id}/`;
    for (const key of paneOverrides.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }, [paneOverrides, selectedTemplate?.id]);

  const handleRepoPathChange = (nextPath: string) => {
    submitEpochRef.current += 1;
    latestRepoPathRef.current = nextPath;
    setRepoPath(nextPath);
    setSubmitting(false);
    setError(null);
    setPathRequired(false);
    setPreviewChanged(false);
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
    if (!window.twentyFourHours?.pickDirectory || !location.canPickNow()) return;
    const epoch = submitEpochRef.current;
    try {
      const picked = await window.twentyFourHours.pickDirectory();
      if (picked && location.canPickNow() && epoch === submitEpochRef.current) {
        handleRepoPathChange(picked);
        void runInspectRepo(picked);
      }
    } catch {
      if (location.canPickNow() && epoch === submitEpochRef.current) pushToast({ title: t('newWorkspace.directoryPickerCancelled'), tone: 'info' });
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
  const defaults = currentInspection?.repoDefaults;
  const worktreeEnabled = worktreeChoice ?? defaults?.worktreeEnabled ?? true;
  const maxReviewRounds = roundsChoice ?? defaults?.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
  const autoStartPanes = startChoice ?? (currentInspection?.repoConfigHasExecFields && !trustRepoConfig
    ? false : defaults?.autoStartPanes ?? true);
  const repoInvalidMessage = pathRequired && !trimmedRepoPath ? t('newWorkspace.errRepoRequired')
    : inspectError ? t('newWorkspace.checkFailed')
    : !currentInspection || currentInspection.valid ? null
    : !currentInspection.exists ? t('newWorkspace.errDirNotFound')
    : !currentInspection.isGitRepo ? t('newWorkspace.errNotGitRepo')
    : t('newWorkspace.errInvalidRepoPath');
  const repoDiagnostic = inspectError || (!currentInspection?.valid ? currentInspection?.error : undefined);
  const retryInspection = async () => {
    if (!trimmedRepoPath || inspecting) return;
    setInspectedRepo(null);
    await runInspectRepo(trimmedRepoPath);
    if (latestRepoPathRef.current.trim() === trimmedRepoPath) repoInputRef.current?.focus();
  };

  const hasUntrustedExecConfig = Boolean(
    currentInspection?.valid &&
      currentInspection.hasRepoConfig &&
      currentInspection.repoConfigHasExecFields,
  );
  const hasCustomRepoPanes = Boolean(
    defaults?.panes?.length || (hasUntrustedExecConfig && currentInspection?.repoConfigSummary?.hasCustomPaneCommands),
  );
  const useTrustedRepoPanes = hasCustomRepoPanes && (trustRepoConfig || !hasUntrustedExecConfig) && !panesManuallyEdited;
  const pausedRepoFields = currentInspection?.repoConfigSummary
    ? formatPausedRepoConfigFields(currentInspection.repoConfigSummary, locale)
    : [];
  if (hasUntrustedExecConfig && defaults?.autoStartPanes) pausedRepoFields.push(t('repoReview.autoStart'));
  const effectiveReview = (useTrustedRepoPanes ? defaults?.reviewMode : selectedTemplate?.defaultReviewMode) ?? 'single';
  const recommendedVerifyCommands =
    currentInspection?.valid && Array.isArray(currentInspection.recommendedVerifyCommands)
      ? currentInspection.recommendedVerifyCommands
      : [];

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const epoch = ++submitEpochRef.current;
    const submittedPath = trimmedRepoPath;
    setError(null);
    if (!submittedPath) {
      setPathRequired(true);
      repoInputRef.current?.focus();
      return;
    }
    const resolvedName =
      name.trim() || (!nameManuallyEditedRef.current ? inferWorkspaceNameFromPath(submittedPath) : '');
    if (!resolvedName) {
      setCustomizeOpen(true);
      setError(t('newWorkspace.errNameRequired'));
      requestAnimationFrame(() => nameInputRef.current?.focus());
      return;
    }
    if (repoInvalidMessage) {
      repoInputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    try {
      const inspection = currentInspection ?? (await runInspectRepo(submittedPath));
      if (!location.isCurrent() || submitEpochRef.current !== epoch || latestRepoPathRef.current.trim() !== submittedPath) {
        return;
      }
      if (!inspection?.valid) {
        repoInputRef.current?.focus();
        return;
      }

      setPreviewChanged(false);
      const resolvedDefaultBranch = branchManuallyEditedRef.current
        ? defaultBranch.trim() || 'main'
        : inspection?.valid && inspection.defaultBranch
          ? inspection.defaultBranch
          : defaultBranch.trim() || 'main';
      const untrustedExec = Boolean(
        inspection?.valid && inspection.hasRepoConfig && inspection.repoConfigHasExecFields,
      );
      const customRepoPanes = Boolean(
        inspection?.repoDefaults?.panes?.length || (untrustedExec && inspection?.repoConfigSummary?.hasCustomPaneCommands),
      );
      const trustedRepoPanes = customRepoPanes && (trustRepoConfig || !untrustedExec) && !panesManuallyEdited;
      const config = inspection?.repoDefaults;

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
        repoConfigRevision: inspection?.repoConfigRevision,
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
        worktreeEnabled: worktreeChoice ?? config?.worktreeEnabled ?? true,
        maxReviewRounds: Math.max(1, Math.min(10, roundsChoice ?? config?.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS)),
        draftWaitMs: config?.draftWaitMs ?? DEFAULT_DRAFT_WAIT_MS,
        autoStartPanes: startChoice ?? (untrustedExec && !trustRepoConfig ? false : config?.autoStartPanes ?? true),
        ...(resolvedVerifyCommands ? { verifyCommands: resolvedVerifyCommands } : {}),
        trustRepoConfig: untrustedExec ? trustRepoConfig : undefined,
      });
      if (!location.isCurrent() || submitEpochRef.current !== epoch || latestRepoPathRef.current.trim() !== submittedPath) {
        return;
      }
      onSuccess?.();
    } catch (err) {
      if (submitEpochRef.current === epoch && latestRepoPathRef.current.trim() === submittedPath) {
        if (err instanceof ApiClientError && (err.code === 'REPO_CONFIG_CHANGED' || err.code === 'INVALID_REPO_PATH')) {
          // An approval belongs to the preview the user actually inspected.
          // Only read the new version. The next create needs an explicit action.
          setTrustRepoConfig(false);
          setAdoptRecommendedVerify(false);
          setAutoStartPanes(start => start === false ? false : undefined);
          setInspectedRepo(null);
          const fresh = await runInspectRepo(submittedPath);
          if (!location.isCurrent() || submitEpochRef.current !== epoch || latestRepoPathRef.current.trim() !== submittedPath) return;
          if (fresh?.valid) {
            setPreviewChanged(true);
            requestAnimationFrame(() => revisionNotice.current?.focus());
          } else repoInputRef.current?.focus();
        } else {
          setError(err instanceof Error ? err.message : String(err));
        }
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

  const shellsOnly = !useTrustedRepoPanes && paneDrafts.length > 0 && paneDrafts.every(p => p.adapterId === 'shell');
  const automaticShells = shellsOnly && cliRecommendation.strategy === 'shell_fallback' && !hasActiveTemplateOverrides;
  const offerSolo = automaticShells && paneDrafts.length > 1 && availableTemplates.some(t => t.id === 'squad-solo');
  const launchPreview = useRef<HTMLDivElement>(null);
  const rescan = async () => {
    await fetchAdapters(true);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) launchPreview.current?.focus({ preventScroll: true });
    });
  };
  const chooseTemplate = (id: string) => {
    setPanesManuallyEdited(true);
    if (selectedTemplate?.id !== id) setPaneOverrides(new Map());
    setTemplateId(id);
    setTeamPickerOpen(false);
    changeTeamButtonRef.current?.focus();
  };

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
    <form onSubmit={handleSubmit} className={`workspace-creator @container [overflow-wrap:anywhere] ${compact ? 'space-y-3.5' : 'space-y-4'}`}>
      {/* Primary Step 1 Decision A: Git Repository Path */}
      <div className="space-y-1.5">
        <RepositoryField inputId={`${formId}-repo-path`} label={t('newWorkspace.repoPath')} hint={location.hint}>
          <input
            id={`${formId}-repo-path`}
            ref={repoInputRef}
            aria-required="true"
            aria-invalid={Boolean(repoInvalidMessage) || undefined}
            aria-describedby={[location.descriptionId, repoInvalidMessage && `${formId}-repo-error`].filter(Boolean).join(' ') || undefined}
            name="repoPath"
            autoComplete="off"
            type="text"
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="none"
            data-testid="workspace-repo-input"
            value={repoPath}
            onChange={(e) => handleRepoPathChange(e.target.value)}
            onBlur={() => {
              if (trimmedRepoPath && !inspectError && inspectedRepo?.path !== trimmedRepoPath) {
                void runInspectRepo(trimmedRepoPath);
              }
            }}
            placeholder={t(location.windows ? 'newWorkspace.windowsPath' : 'newWorkspace.repoPathPlaceholder')}
            className={`font-mono-code min-w-0 flex-[1_1_14rem] rounded-md border bg-[var(--bg-app)] px-3 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:outline-none ${
              repoInvalidMessage
                ? 'border-rose-500/70 focus:border-rose-500'
                : currentInspection?.valid
                  ? 'border-[var(--accent-border)] focus:border-[var(--accent-fg)]'
                  : 'border-[var(--border-default)] focus:border-[var(--accent-fg)]'
            }`}
          />
          {location.canBrowse && (
            <button
              type="button"
              data-testid="workspace-browse-button"
              onClick={handleBrowse}
              className="focus-ring inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
            >
              <FolderOpen className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <span>{t('newWorkspace.browse')}</span>
            </button>
          )}
        </RepositoryField>

        {/* Inline repo validation status */}
        {inspecting && !repoInvalidMessage && (
          <div
            data-testid="repo-validating-status"
            className="flex items-center gap-1.5 text-[0.6875rem] text-[var(--text-muted)]" role="status"
          >
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
            <span>{t('newWorkspace.inspectingRepo')}</span>
          </div>
        )}

        {repoInvalidMessage && (
          <div
            data-testid="repo-validation-error"
            id={`${formId}-repo-error`}
            className="flex items-start gap-1.5 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[0.6875rem] text-rose-800 dark:text-rose-300"
          >
            <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <p role="alert" data-testid="workspace-form-error">{repoInvalidMessage}</p>
              {repoDiagnostic && <details className="mt-1 text-[var(--text-secondary)]">
                <summary className="focus-ring cursor-pointer rounded-sm">{t('newWorkspace.checkDetails')}</summary>
                <p className="mt-1 whitespace-pre-wrap">{repoDiagnostic}</p>
              </details>}
              {trimmedRepoPath && (
                <button className="focus-ring mt-1 min-h-7 rounded-sm font-medium underline underline-offset-2" type="button"
                  data-testid="repo-inspect-retry" disabled={inspecting || submitting} onClick={() => void retryInspection()}>
                  {t('newWorkspace.retryCheck')}
                </button>
              )}
            </div>
          </div>
        )}

        {currentInspection?.valid && (
          <div
            data-testid="repo-validation-ok"
            role="status" className="flex items-center gap-1.5 text-[0.6875rem] text-[var(--accent-fg)]"
          >
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>
              {currentInspection.defaultBranch
                ? t('newWorkspace.validRepoWithBranch', {
                    branch: currentInspection.defaultBranch,
                  })
                : t('newWorkspace.validRepo')}
            </span>
          </div>
        )}

        {previewChanged && currentInspection?.valid && (
          <div role="alert" ref={revisionNotice} tabIndex={-1} data-testid="repo-preview-changed"
            className="focus-ring rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
            {t('newWorkspace.previewChanged')}
          </div>
        )}

        {recommendedVerifyCommands.length > 0 && (
          <div
            data-testid="repo-recommended-verify-panel"
            title={t('newWorkspace.recommendedVerifyTitle')}
            className="space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-2 text-[0.6875rem]"
          >
            <label
              htmlFor={`${formId}-adopt-recommended-verify`}
              className="flex cursor-pointer items-center gap-2 font-medium text-[var(--text-primary)]"
            >
              <input
                id={`${formId}-adopt-recommended-verify`}
                name="adoptRecommendedVerify"
                type="checkbox"
                data-testid="adopt-recommended-verify-checkbox"
                checked={adoptRecommendedVerify}
                onChange={(e) => setAdoptRecommendedVerify(e.target.checked)}
                className="h-3.5 w-3.5 shrink-0 rounded accent-[var(--accent)]"
              />
              <span>
                {t('newWorkspace.adoptRecommendedVerify', {
                  count: recommendedVerifyCommands.length,
                })}
              </span>
            </label>
            <div className="flex flex-wrap items-center gap-1.5 pl-5.5">
              {recommendedVerifyCommands.map((cmd) => (
                <code
                  key={cmd}
                  className="font-mono-code rounded border border-[var(--border-subtle)] bg-[var(--bg-app)] px-1.5 py-0.5 text-[0.625rem] text-[var(--text-secondary)]"
                >
                  {cmd}
                </code>
              ))}
            </div>
          </div>
        )}

        {currentInspection?.repoConfigPath && currentInspection.hasRepoConfig && (
          <details className="rounded-md text-[0.6875rem] leading-relaxed text-[var(--text-secondary)]">
            <summary className="focus-ring cursor-pointer rounded-sm font-medium">
              {t('newWorkspace.configDetails')}
            </summary>
            <div className="mt-1.5 space-y-1 rounded-md bg-[var(--bg-app)] p-2.5">
              <code>{currentInspection.repoConfigPath}</code>
              {useTrustedRepoPanes && defaults?.panes && <p>{defaults.panes.map(p => p.name + ' (' + p.role + ')').join(' · ')}</p>}
              {defaults && <p>{t('newWorkspace.effectiveConfig', {
                team: t(useTrustedRepoPanes ? 'newWorkspace.fromRepo' : 'newWorkspace.fromForm'),
                review: t(`teamDraft.reviewMode.${effectiveReview}`),
                rounds: maxReviewRounds, wait: formatDurationMs(defaults.draftWaitMs ?? DEFAULT_DRAFT_WAIT_MS),
                start: t(startChoice === undefined && defaults.autoStartPanes !== undefined && (!hasUntrustedExecConfig || trustRepoConfig)
                  ? 'newWorkspace.fromRepo' : 'newWorkspace.fromForm'),
              })}</p>}
            </div>
          </details>
        )}
        {/* Untrusted .24hours/workspace.json confirmation */}
        {hasUntrustedExecConfig && (
          <div
            data-testid="repo-config-trust-panel"
            className="space-y-2 rounded-lg border border-[var(--border-default)] border-l-2 border-l-amber-500 bg-[var(--bg-elevated)]/60 p-3 text-xs text-[var(--text-primary)]"
          >
            <div className="flex items-center gap-2">
              <AlertTriangle aria-hidden className="size-4 shrink-0 text-amber-700 dark:text-amber-300" />
              <p className="font-semibold">{t(trustRepoConfig ? 'newWorkspace.applyConfig' : 'repoReview.paused')}</p>
            </div>
            <code className="block text-[0.6875rem] text-[var(--text-secondary)]">.24hours/workspace.json</code>
            {pausedRepoFields.length ? (
              <ul aria-label={t('repoReview.includes')} className="list-disc space-y-1 pl-4 text-[0.6875rem] leading-relaxed">
                {pausedRepoFields.map(field => <li key={field}>{field}</li>)}
              </ul>
            ) : <p className="text-[0.6875rem]">{t('newWorkspace.repoConfigFallbackFields')}</p>}
            <p className="text-[0.6875rem] leading-relaxed text-[var(--text-secondary)]">
              {t(trustRepoConfig ? 'repoReview.hint' : 'newWorkspace.repoConfigPausedHint')}
            </p>
            <label
              htmlFor={`${formId}-trust-repo-config`}
              className="flex cursor-pointer items-start gap-2 border-t border-[var(--border-subtle)] pt-2 text-[0.6875rem] font-medium pointer-coarse:min-h-[44px]"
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
              <span>{t('newWorkspace.trustCheckbox')}</span>
            </label>
            {hasCustomRepoPanes && trustRepoConfig && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 pl-6 text-[0.6875rem] text-[var(--text-secondary)]">
                <span>
                  {useTrustedRepoPanes
                    ? t('newWorkspace.usingRepoPanesNote')
                    : t('newWorkspace.customOverridesNote')}
                </span>
                {panesManuallyEdited && (
                  <button
                    type="button"
                    data-testid="use-repo-panes-button"
                    onClick={() => setPanesManuallyEdited(false)}
                    className="shrink-0 rounded border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    {t('newWorkspace.useRepoPanes')}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Squad summary + default-collapsed template picker */}
      <div>
        <div className="mb-1.5 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 text-xs @min-[28rem]:flex @min-[28rem]:justify-between">
          <div className="contents min-w-0 items-center gap-1.5 @min-[28rem]:flex">
            <span className="shrink-0 font-medium text-[var(--text-secondary)]">
              {t('newWorkspace.squadTemplate')}
            </span>
            <span aria-hidden="true" className="hidden text-[var(--text-faint)] @min-[28rem]:inline">
              ·
            </span>
            <span
              data-testid="workspace-selected-team-name"
              className="col-span-2 row-start-2 min-w-0 text-balance font-semibold leading-snug text-[var(--text-primary)]"
            >
              {currentTeamLabel}
            </span>
          </div>
          <button
            ref={changeTeamButtonRef}
            type="button"
            data-testid="workspace-change-team-toggle"
            aria-expanded={teamPickerOpen}
            aria-controls={teamPickerOpen ? `${formId}-team-picker` : undefined}
            onClick={() => setTeamPickerOpen((prev) => !prev)}
            className="focus-ring inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ChevronRight
              aria-hidden="true"
              className={`h-3 w-3 shrink-0 text-[var(--text-muted)] transition-transform ${
                teamPickerOpen ? 'rotate-90' : ''
              }`}
            />
            <span>{t('newWorkspace.changeTeam')}</span>
          </button>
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
                  onClick={() => chooseTemplate(tmpl.id)}
                  className={`focus-ring flex cursor-pointer flex-col rounded-lg border px-3 py-2 text-left transition ${
                    selected
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-app)]/50 hover:border-[var(--border-default)] hover:bg-[var(--bg-elevated)]/60'
                  }`}
                >
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <span className="min-w-0 text-xs font-semibold text-[var(--text-primary)]">
                      {tmplName}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="font-mono-code tabular-nums text-[0.625rem] text-[var(--text-muted)]">
                        {t('shell.paneCountShort', { count: tmpl.panes.length })}
                      </span>
                      {selected && (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-fg)]" />
                      )}
                    </div>
                  </div>
                  <div className="mt-0.5 text-[0.6875rem] wrap-anywhere text-[var(--text-muted)]">
                    {tmplDesc}
                    {tmpl.defaultReviewMode && tmpl.defaultReviewMode !== 'single' && reviewModeLabel && (
                      <span className="text-[0.625rem] text-[var(--text-faint)]">
                        {' · '}{reviewModeLabel}
                      </span>
                    )}
                  </div>
                  <div className="mt-1.5 text-[0.65625rem] font-medium text-[var(--text-secondary)]">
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
          data-testid="workspace-launch-preview" ref={launchPreview} tabIndex={-1}
          className="focus-ring rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/45 px-3 py-2 text-[0.6875rem] text-[var(--text-secondary)]"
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
                    ? t(paneDrafts.length === 1 ? 'newWorkspace.launchPreviewSingle' : 'newWorkspace.launchPreviewStarting', { count: paneDrafts.length })
                    : t(paneDrafts.length === 1 ? 'newWorkspace.launchPreviewSingleStopped' : 'newWorkspace.launchPreviewStopped', { count: paneDrafts.length })}
                  {shellsOnly && <span className="ml-1.5 inline-flex items-center gap-1 whitespace-nowrap text-[var(--text-secondary)]">
                    <CliBrandIcon id="shell" size="xs" />{t('newWorkspace.interactiveShell')}
                  </span>}
                </span>
                {paneDrafts.map((pane, idx) => (
                  <span
                    key={`${pane.role}-${pane.name}-${idx}`}
                    data-testid="workspace-launch-preview-pane"
                    className="inline-flex min-w-0 max-w-full items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[0.65625rem] text-[var(--text-primary)]"
                  >
                    {!shellsOnly && <CliBrandIcon id={pane.adapterId} size="xs" />}
                    <span className="font-semibold">{pane.name}</span>
                    {!shellsOnly && <span className="text-[var(--text-muted)]">
                      ({resolvePaneRuntimeName(pane.adapterId)})
                    </span>}
                  </span>
                ))}
              </div>
              {unsupportedReadOnly.length > 0 && (
                <p data-testid="workspace-readonly-warning" className="mt-2 flex items-start gap-1.5 leading-relaxed text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                  <span>
                    {t(shellsOnly ? 'newWorkspace.shellReadOnly' : 'newWorkspace.readOnlyUnavailable', { names: unsupportedReadOnly.map(pane => pane.name).join(', ') })}
                    {readOnlyAlternative && (
                      <button type="button" data-testid="workspace-use-read-only-client"
                        className="focus-ring ml-1.5 rounded-sm font-semibold underline underline-offset-2" disabled={submitting}
                        onClick={() => {
                          paneDrafts.forEach((pane, index) => {
                            if (unsupportedReadOnly.includes(pane)) handlePaneOverride(index, { adapterId: readOnlyAlternative.id });
                          });
                        }}>
                        {t('newWorkspace.useReadOnlyClient', { client: readOnlyAlternative.name })}
                      </button>
                    )}
                  </span>
                </p>
              )}
              {unsupportedPrompt.length > 0 && (
                <p data-testid="workspace-prompt-warning" className="mt-1.5 leading-relaxed text-[var(--text-secondary)]">
                  {t('newWorkspace.promptUnsupported', { names: unsupportedPrompt.map(pane => pane.name).join(', ') })}
                </p>
              )}
              {(recommendationNote || shellsOnly) && (
                <p
                  data-testid="workspace-cli-recommendation-note"
                  className="mt-1.5 text-[0.65625rem] text-[var(--text-muted)]"
                >
                  {recommendationNote ?? t('newWorkspace.manualShell')}
                </p>
              )}
              {automaticShells && (
                <div className="mt-1.5 flex flex-wrap items-center gap-x-4 text-xs font-medium text-[var(--accent-fg)]">
                  {offerSolo && (
                    <button type="button" data-testid="workspace-shell-solo" disabled={submitting}
                      className="focus-ring min-h-7 rounded hover:underline" onClick={() => chooseTemplate('squad-solo')}>
                      {t('newWorkspace.shellSolo')}
                    </button>
                  )}
                  <button type="button" data-testid="team-draft-rescan" disabled={scanning || submitting}
                    className="focus-ring min-h-7 rounded hover:underline disabled:opacity-50"
                    onClick={() => void rescan()}>
                    {t(scanning ? 'common.loading' : 'teamDraft.rescan')}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {!automaticShells && <div data-testid="new-workspace-open-team-draft"
        className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
        <Sparkles className="size-3.5 shrink-0 text-[var(--accent-fg)]" aria-hidden="true" />
        {generatorMissing ? (
          <>
            <span className="min-w-[10rem] flex-1" data-testid="team-draft-unavailable">{t('teamDraft.noGenerator')}</span>
            <button type="button" className="focus-ring min-h-7 rounded text-[var(--accent-fg)] hover:underline disabled:opacity-50"
              data-testid="team-draft-rescan" disabled={scanning || submitting} onClick={() => void rescan()}>
              {t(scanning ? 'common.loading' : 'teamDraft.rescan')}
            </button>
          </>
        ) : (
          <>
            <span className="min-w-[10rem] flex-1">{t('teamDraft.entrySubtitleCreate')}</span>
            <button
              type="button"
              data-testid="new-workspace-open-team-draft-button"
              disabled={submitting}
              title={t('teamDraft.entryTitleCreate')}
              onClick={() => openTeamDraftModal('create', repoPath)}
              className="focus-ring min-h-7 shrink-0 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 font-medium text-[var(--accent-fg)] transition hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              {t('teamDraft.entryButtonCreate')}
            </button>
          </>
        )}
      </div>}

      {/* Secondary Roles & Policy (default-collapsed L1 disclosure) */}
      <div className="border-t border-[var(--border-subtle)] pt-3">
        <button
          type="button"
          data-testid="workspace-customize-toggle"
          aria-expanded={customizeOpen}
          aria-controls={customizeOpen ? `${formId}-customize-panel` : undefined}
          onClick={() => setCustomizeOpen((prev) => !prev)}
          className="focus-ring flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left transition hover:bg-[var(--bg-elevated)]/60"
        >
          <span className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
            <ChevronRight
              aria-hidden="true"
              className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform ${
                customizeOpen ? 'rotate-90' : ''
              }`}
            />
            <span>{t('newWorkspace.customizeToggle')}</span>
          </span>
          <span
            data-testid="workspace-customize-summary"
            className="hidden min-w-0 truncate @min-[23rem]:inline text-[0.6875rem] text-[var(--text-muted)]"
          >
            {customizeSummary}
          </span>
        </button>

        {customizeOpen && (
          <div id={`${formId}-customize-panel`} className="mt-3 space-y-4">
            {/* Workspace Name + Branch */}
            <div className="grid grid-cols-1 items-end gap-3 @[27rem]:grid-cols-3">
              <div className="@[27rem]:col-span-2">
                <label
                  htmlFor={`${formId}-name`}
                  className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                >
                  {t('newWorkspace.workspaceName')}
                </label>
                <input
                  id={`${formId}-name`}
                  name="workspaceName"
                  ref={nameInputRef}
                  type="text"
                  data-testid="workspace-name-input"
                  value={name}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    nameManuallyEditedRef.current = nextVal.trim().length > 0;
                    setName(nextVal);
                    setError(null);
                  }}
                  placeholder={t('newWorkspace.workspaceNamePlaceholder')}
                  className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-3 py-1.5 text-[0.8125rem] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent-fg)] focus:outline-none"
                />
              </div>
              <div>
                <label
                  htmlFor={`${formId}-branch`}
                  className="mb-1 flex flex-wrap items-center justify-between gap-x-1.5 text-xs font-medium text-[var(--text-secondary)]"
                >
                  <span>{t('newWorkspace.defaultBranch')}</span>
                  {currentInspection?.valid &&
                    currentInspection.defaultBranch &&
                    !branchManuallyEdited && (
                      <span className="text-[0.625rem] font-normal text-[var(--accent-fg)]">
                        {t('newWorkspace.autoDetected')}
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
                  className="font-mono-code w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-3 py-1.5 text-[0.8125rem] text-[var(--text-primary)] focus:border-[var(--accent-fg)] focus:outline-none"
                />
              </div>
            </div>

            {/* Per-role CLI Adapter mapping (unboxed section separated by hairline) */}
            <div className="border-t border-[var(--border-subtle)] pt-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <div className="text-xs font-medium text-[var(--text-secondary)]">
                  {t('newWorkspace.roleCliMapping')}
                </div>
                <div className="flex items-center gap-2">
                  {hasActiveTemplateOverrides && (
                    <button
                      type="button"
                      data-testid="workspace-reset-cli-recommendation"
                      onClick={handleResetCliRecommendation}
                      className="focus-ring cursor-pointer text-[0.6875rem] font-medium text-[var(--accent-fg)] hover:underline"
                    >
                      {t('newWorkspace.recommendationReset')}
                    </button>
                  )}
                  <span className="tabular-nums text-[0.6875rem] text-[var(--text-muted)]">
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
                          className={`inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[0.625rem] font-medium uppercase ${roleMeta.badgeClass}`}
                        >
                          {roleMeta.shortLabel}
                        </span>
                        <span className="min-w-0 text-xs font-medium text-[var(--text-primary)]">
                          {pane.name}
                        </span>
                        {pane.tab && (
                          <span className="max-w-full rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[0.5625rem] font-medium text-[var(--text-muted)]">
                            {pane.tab}
                          </span>
                        )}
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
                  className="h-3.5 w-3.5 shrink-0 rounded accent-[var(--accent-fg)]"
                />
                <span className="flex items-center gap-1.5">
                  <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                  <span>{t('newWorkspace.worktreeIsolation')}</span>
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
                  className="h-3.5 w-3.5 shrink-0 rounded accent-[var(--accent-fg)]"
                />
                <span className="flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                  <span>{t('newWorkspace.launchPanesImmediately')}</span>
                </span>
              </label>

              <div className="flex items-center justify-between gap-2 text-xs">
                <label htmlFor={`${formId}-max-rounds`} className="text-[var(--text-secondary)]">
                  {t('newWorkspace.maxReviewRounds')}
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
                  className="font-mono-code tabular-nums w-14 shrink-0 rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2 py-1 text-center text-xs text-[var(--text-primary)] focus:border-[var(--accent-fg)] focus:outline-none"
                />
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Keep server failures next to the primary action on long, scrollable forms. */}
      {error && (
        <div data-testid="workspace-form-error" role="alert"
          className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {onCancel && (
          <button
            type="button"
            data-testid="create-workspace-cancel"
            onClick={handleCancel}
            className="focus-ring inline-flex h-8 cursor-pointer items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {t('common.cancel')}
          </button>
        )}
        <button
          type="submit"
          data-testid="create-workspace-submit"
          disabled={submitting}
          className="focus-ring inline-flex min-h-8 max-w-full cursor-pointer items-center justify-center gap-1.5 rounded-md bg-[var(--accent)] px-3.5 py-1 text-xs font-semibold text-white shadow-xs transition hover:brightness-110 disabled:opacity-50"
        >
          <Rocket className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>
            {autoStartPanes
              ? submitting
                ? t('newWorkspace.launchingSquad')
                : shellsOnly
                  ? t(paneDrafts.length === 1 ? 'newWorkspace.launchShell' : 'newWorkspace.launchShells', { count: paneDrafts.length })
                  : t('newWorkspace.createAndLaunch')
              : submitting
                ? t('newWorkspace.creatingWorkspace')
                : t('newWorkspace.createWorkspace')}
          </span>
        </button>
      </div>
    </form>
  );
}

export function NewWorkspaceModal() {
  const { t } = useI18n();
  const open = useAppStore((s) => s.newWorkspaceModalOpen);
  const initialRepoPath = useAppStore(s => s.workspaceSetupPath);
  const setOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);

  if (!open) return null;

  return (
    <ModalShell
      open={open}
      onClose={() => setOpen(false)}
      testId="new-workspace-modal"
      ariaLabel={t('newWorkspace.modalTitle')}
      backdropClassName="z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      panelClassName="flex max-h-[min(90dvh,calc(100dvh-2rem))] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl"
    >
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div>
          <h2 className="text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
            {t('newWorkspace.modalTitle')}
          </h2>
          <p className="text-xs text-[var(--text-muted)]">
            {t('newWorkspace.modalSubtitle')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setOpen(false)}
          aria-label={t('newWorkspace.closeModal')}
          className="focus-ring shrink-0 rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 overflow-y-auto overscroll-contain p-5">
        <WorkspaceCreatorForm
          initialRepoPath={initialRepoPath}
          onSuccess={() => setOpen(false)}
          onCancel={() => setOpen(false)}
        />
      </div>
    </ModalShell>
  );
}
