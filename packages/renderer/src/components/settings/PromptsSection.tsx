import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Globe,
  Info,
  RotateCcw,
  Save,
} from 'lucide-react';
import {
  DEFAULT_PANE_PROMPT_MODE,
  classifyWindowsExecutable,
  getAdapterPreset,
  resolvePanePromptAdapterSupport,
  resolvePanePromptMode,
  resolvePanePromptPreview,
  type PaneConfig,
  type PanePromptAdapterSupport,
  type PanePromptMode,
  type PanePromptSegmentSource,
  type WorkspaceConfig,
} from '@24hours/shared';
import { apiClient } from '../../api/client';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { getRoleLabel } from '../../utils/format';
import { useSettingsDraftGuard } from './useSettingsDraftGuard';

const INPUT_CLASS =
  'w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/20 disabled:opacity-60';

const TEXTAREA_CLASS = `leading-relaxed ${INPUT_CLASS}`;

interface PaneDraft {
  promptMode: PanePromptMode;
  systemPrompt: string;
}

function paneBaseline(pane: PaneConfig): PaneDraft {
  return {
    promptMode: resolvePanePromptMode(pane.promptMode, pane.systemPrompt),
    systemPrompt: pane.systemPrompt?.trim() ? (pane.systemPrompt ?? '') : '',
  };
}

function selectedPromptModeLabelKey(mode: PanePromptMode) {
  return `settings.prompts.mode.${mode}` as const;
}

function segmentLabelKey(source: PanePromptSegmentSource, mode: PanePromptMode) {
  if (source === 'role_custom') {
    return mode === 'append'
      ? ('settings.prompts.segment.role_custom_append' as const)
      : ('settings.prompts.segment.role_custom_replace' as const);
  }
  return `settings.prompts.segment.${source}` as const;
}

function adapterSupportDetailKey(support: PanePromptAdapterSupport) {
  if (support.level === 'supported') {
    return 'settings.prompts.previewAdapterSupported' as const;
  }
  if (support.level === 'limited') {
    switch (support.reason) {
      case 'rule_dir':
        return 'settings.prompts.previewLimitedRuleDir' as const;
      default:
        return 'settings.prompts.previewAdapterLimited' as const;
    }
  }
  switch (support.reason) {
    case 'shell':
      return 'settings.prompts.previewUnsupportedShell' as const;
    case 'unknown_adapter':
      return 'settings.prompts.previewUnsupportedUnknown' as const;
    case 'no_system_prompt_flag':
      return 'settings.prompts.previewUnsupportedNoFlag' as const;
    default:
      return 'settings.prompts.previewAdapterUnsupported' as const;
  }
}

export function PromptsSection() {
  const workspace = useAppStore((s) => s.activeWorkspace);
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const authToken = useAppStore((s) => s.authToken);
  const activeMachineId = useAppStore((s) => s.activeMachineId);
  const connectionKey = `${daemonUrl}|${authToken}|${activeMachineId}`;
  return (
    <PromptsWorkspaceView
      key={`${connectionKey}|${workspace?.id ?? 'no-workspace'}`}
      workspace={workspace}
      connectionKey={connectionKey}
    />
  );
}

type GlobalLoadStatus = 'loading' | 'ready' | 'error';

function PromptsWorkspaceView({
  workspace,
  connectionKey,
}: {
  workspace: WorkspaceConfig | null;
  connectionKey: string;
}) {
  const { locale, t } = useI18n();
  const updateWorkspace = useAppStore((s) => s.updateWorkspace);
  const updatePane = useAppStore((s) => s.updatePane);
  const pushToast = useAppStore((s) => s.pushToast);
  const health = useAppStore((s) => s.health);
  const adapters = useAppStore((s) => s.adapters);

  const [globalStatus, setGlobalStatus] = useState<GlobalLoadStatus>('loading');
  const [savedGlobal, setSavedGlobal] = useState('');
  const [globalDraft, setGlobalDraft] = useState<string | null>(null);
  const [globalLoadError, setGlobalLoadError] = useState<string | null>(null);
  const [globalSaveError, setGlobalSaveError] = useState<string | null>(null);
  const [savingGlobal, setSavingGlobal] = useState(false);
  const loadSeqRef = useRef(0);
  const activeRef = useRef(true);
  const connectionKeyRef = useRef(connectionKey);
  connectionKeyRef.current = connectionKey;

  const [projectDraft, setProjectDraft] = useState<string | null>(null);
  const [inheritDraft, setInheritDraft] = useState<boolean | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [savingWorkspace, setSavingWorkspace] = useState(false);

  const [paneDrafts, setPaneDrafts] = useState<Record<string, PaneDraft>>({});
  const [paneErrors, setPaneErrors] = useState<Record<string, string>>({});
  const [savingPanes, setSavingPanes] = useState<Record<string, boolean>>({});
  const [resolvedCommands, setResolvedCommands] = useState<Record<string, string | null>>(
    {},
  );
  const previewPlatform =
    health?.platform ??
    (typeof navigator !== 'undefined' && /Win/i.test(navigator.platform)
      ? 'win32'
      : typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)
        ? 'darwin'
        : 'linux');

  const matchDetectedAdapterBinary = (rawCommand: string): string | undefined => {
    const normalized = rawCommand.toLowerCase();
    const matched = adapters.find(
      (adapter) =>
        Boolean(adapter.binaryPath) &&
        (adapter.command?.trim().toLowerCase() === normalized ||
          adapter.id.toLowerCase() === normalized),
    );
    const binaryPath = matched?.binaryPath;
    return binaryPath && classifyWindowsExecutable(binaryPath) !== 'unknown'
      ? binaryPath
      : undefined;
  };

  const resolvePreviewCommand = (rawCommand: string): { command?: string; known: boolean } => {
    if (previewPlatform !== 'win32') {
      return { command: rawCommand, known: true };
    }
    if (classifyWindowsExecutable(rawCommand) !== 'unknown') {
      return { command: rawCommand, known: true };
    }
    // Prefer fresh daemon PATH resolution (same lookup as PTY launch) once available.
    if (Object.prototype.hasOwnProperty.call(resolvedCommands, rawCommand)) {
      const daemonResolved = resolvedCommands[rawCommand];
      return daemonResolved && classifyWindowsExecutable(daemonResolved) !== 'unknown'
        ? { command: daemonResolved, known: true }
        : { known: false };
    }
    const detectedBinary = matchDetectedAdapterBinary(rawCommand);
    if (detectedBinary) return { command: detectedBinary, known: true };
    return { known: false };
  };

  const isCurrentConnection = () => {
    if (!activeRef.current || connectionKeyRef.current !== connectionKey) return false;
    const state = useAppStore.getState();
    return `${state.daemonUrl}|${state.authToken}|${state.activeMachineId}` === connectionKey;
  };

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  const unresolvedPreviewCommands = useMemo(() => {
    if (previewPlatform !== 'win32' || !workspace) return [];
    const pending = new Set<string>();
    for (const pane of workspace.panes) {
      const support = resolvePanePromptAdapterSupport(pane.adapterId);
      if (!support.injectionMode || support.injectionMode === 'rule_dir') continue;
      const preset = getAdapterPreset(pane.adapterId);
      const rawCommand = (pane.command?.trim() || preset?.command || pane.adapterId).trim();
      if (!rawCommand || classifyWindowsExecutable(rawCommand) !== 'unknown') continue;
      pending.add(rawCommand);
    }
    return [...pending].sort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewPlatform, workspace, adapters]);
  const unresolvedPreviewCommandsKey = unresolvedPreviewCommands.join('\u0000');

  useEffect(() => {
    if (unresolvedPreviewCommands.length === 0) {
      setResolvedCommands({});
      return;
    }
    let cancelled = false;
    const commands = unresolvedPreviewCommands;
    apiClient
      .resolveCommands({ commands })
      .then((res) => {
        if (cancelled || !isCurrentConnection()) return;
        const next: Record<string, string | null> = {};
        for (const result of res.results) {
          next[result.command] = result.resolvedPath;
        }
        setResolvedCommands(next);
      })
      .catch(() => {
        if (cancelled) return;
        setResolvedCommands({});
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionKey, unresolvedPreviewCommandsKey]);

  const loadGlobal = async () => {
    const seq = ++loadSeqRef.current;
    setGlobalStatus('loading');
    setGlobalLoadError(null);
    setGlobalSaveError(null);
    try {
      const res = await apiClient.getCollaborationPreferences();
      if (seq !== loadSeqRef.current || !isCurrentConnection()) return;
      setSavedGlobal(res.preferences.collaborationGuidance);
      setGlobalDraft(null);
      setGlobalStatus('ready');
      setGlobalLoadError(null);
    } catch (error) {
      if (seq !== loadSeqRef.current || !isCurrentConnection()) return;
      setGlobalStatus('error');
      setGlobalLoadError(
        error instanceof Error ? error.message : t('settings.prompts.globalLoadFailed'),
      );
    }
  };

  useEffect(() => {
    let cancelled = false;
    const seq = ++loadSeqRef.current;
    setGlobalStatus('loading');
    setSavedGlobal('');
    setGlobalDraft(null);
    setGlobalLoadError(null);
    setGlobalSaveError(null);
    apiClient
      .getCollaborationPreferences()
      .then((res) => {
        if (cancelled || seq !== loadSeqRef.current || !isCurrentConnection()) return;
        setSavedGlobal(res.preferences.collaborationGuidance);
        setGlobalStatus('ready');
      })
      .catch((error: unknown) => {
        if (cancelled || seq !== loadSeqRef.current || !isCurrentConnection()) return;
        setGlobalStatus('error');
        setGlobalLoadError(
          error instanceof Error ? error.message : t('settings.prompts.globalLoadFailed'),
        );
      });
    return () => {
      cancelled = true;
    };
    // Global baseline is bound to the active daemon connection; locale changes keep drafts intact.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionKey]);

  const savedProject = workspace?.projectGuidance ?? '';
  const savedInherit = workspace?.inheritGlobalGuidance ?? true;
  const globalValue = globalDraft ?? savedGlobal;
  const projectValue = projectDraft ?? savedProject;
  const inheritValue = inheritDraft ?? savedInherit;

  const globalDirty =
    globalStatus === 'ready' &&
    globalDraft !== null &&
    globalDraft.trim() !== savedGlobal.trim();
  const workspaceDirty =
    (projectDraft !== null && projectDraft.trim() !== savedProject.trim()) ||
    (inheritDraft !== null && inheritDraft !== savedInherit);
  const paneDirty = useMemo(
    () =>
      workspace?.panes.some((pane) => {
        const draft = paneDrafts[pane.id];
        if (!draft) return false;
        const baseline = paneBaseline(pane);
        return (
          draft.promptMode !== baseline.promptMode ||
          draft.systemPrompt.trim() !== baseline.systemPrompt.trim()
        );
      }) ?? false,
    [paneDrafts, workspace?.panes],
  );
  const dirty = globalDirty || workspaceDirty || paneDirty;

  useSettingsDraftGuard(dirty, () => {
    setGlobalDraft(null);
    setGlobalSaveError(null);
    setProjectDraft(null);
    setInheritDraft(null);
    setWorkspaceError(null);
    setPaneDrafts({});
    setPaneErrors({});
  });

  const orderedPanes = useMemo(
    () => (workspace?.panes ?? []).slice().sort((a, b) => a.order - b.order),
    [workspace?.panes],
  );

  const handleSaveGlobal = async () => {
    if (savingGlobal || globalStatus !== 'ready' || !isCurrentConnection()) return;
    setSavingGlobal(true);
    setGlobalSaveError(null);
    try {
      const res = await apiClient.updateCollaborationPreferences({
        collaborationGuidance: globalValue,
      });
      if (!isCurrentConnection()) return;
      setSavedGlobal(res.preferences.collaborationGuidance);
      setGlobalDraft(null);
      pushToast({ title: t('settings.prompts.globalSavedToast'), tone: 'success' });
    } catch (error) {
      if (!isCurrentConnection()) return;
      setGlobalSaveError(
        error instanceof Error ? error.message : t('settings.prompts.globalSaveFailed'),
      );
    } finally {
      if (isCurrentConnection()) setSavingGlobal(false);
    }
  };

  const handleSaveWorkspace = async () => {
    if (!workspace || savingWorkspace) return;
    setSavingWorkspace(true);
    setWorkspaceError(null);
    try {
      await updateWorkspace({
        ...(projectDraft !== null
          ? { projectGuidance: projectValue.trim() ? projectValue.trim() : null }
          : {}),
        ...(inheritDraft !== null ? { inheritGlobalGuidance: inheritValue } : {}),
      });
      setProjectDraft(null);
      setInheritDraft(null);
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : t('settings.saveError'));
    } finally {
      setSavingWorkspace(false);
    }
  };

  const updatePaneDraft = (pane: PaneConfig, patch: Partial<PaneDraft>) => {
    setPaneErrors((prev) => {
      if (!(pane.id in prev)) return prev;
      const next = { ...prev };
      delete next[pane.id];
      return next;
    });
    setPaneDrafts((prev) => {
      const baseline = paneBaseline(pane);
      const current = prev[pane.id] ?? baseline;
      const next = { ...current, ...patch };
      if (
        next.promptMode === baseline.promptMode &&
        next.systemPrompt.trim() === baseline.systemPrompt.trim()
      ) {
        if (!(pane.id in prev)) return prev;
        const without = { ...prev };
        delete without[pane.id];
        return without;
      }
      return { ...prev, [pane.id]: next };
    });
  };

  const handleSavePane = async (pane: PaneConfig) => {
    if (savingPanes[pane.id]) return;
    const baseline = paneBaseline(pane);
    const draft = paneDrafts[pane.id] ?? baseline;
    if (draft.promptMode !== 'inherit' && draft.systemPrompt.trim().length === 0) {
      setPaneErrors((prev) => ({
        ...prev,
        [pane.id]: t('settings.prompts.roleEmptyError'),
      }));
      return;
    }
    setSavingPanes((prev) => ({ ...prev, [pane.id]: true }));
    setPaneErrors((prev) => {
      if (!(pane.id in prev)) return prev;
      const next = { ...prev };
      delete next[pane.id];
      return next;
    });
    try {
      await updatePane(pane.id, {
        promptMode: draft.promptMode,
        systemPrompt: draft.promptMode === 'inherit' ? null : draft.systemPrompt,
      });
      setPaneDrafts((prev) => {
        if (!(pane.id in prev)) return prev;
        const next = { ...prev };
        delete next[pane.id];
        return next;
      });
    } catch (error) {
      setPaneErrors((prev) => ({
        ...prev,
        [pane.id]: error instanceof Error ? error.message : t('settings.saveError'),
      }));
    } finally {
      setSavingPanes((prev) => {
        const next = { ...prev };
        delete next[pane.id];
        return next;
      });
    }
  };

  return (
    <section id="settings-prompts" data-testid="prompts-section" className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_14rem]">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="shrink-0 text-base font-semibold leading-6 tracking-[-0.02em] text-[var(--text-primary)]">
              {t('settings.prompts.title')}
            </h3>
            {workspace && (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[0.6875rem] font-medium text-[var(--accent-fg)]">
                <BookOpen className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{workspace.name}</span>
              </span>
            )}
          </div>
          <p className="mt-1 text-xs [overflow-wrap:anywhere] text-[var(--text-muted)]">
            {t('settings.prompts.subtitle')}
          </p>
        </div>
      </div>

      {/* Global collaboration guidance */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2 px-0.5">
          <h4 className="text-xs font-medium text-[var(--text-secondary)]">
            {t('settings.prompts.globalTitle')}
          </h4>
          <span
            data-testid="prompts-global-scope-badge"
            className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-muted)]"
          >
            <Globe className="h-3 w-3" aria-hidden="true" />
            {t('settings.prompts.globalScopeBadge')}
          </span>
        </div>
        <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5">
          <p className="text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
            {t('settings.prompts.globalHint')}
          </p>
          {globalStatus === 'loading' && (
            <div
              data-testid="prompts-global-loading"
              className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-2 text-xs text-[var(--text-muted)]"
            >
              {t('settings.prompts.globalLoading')}
            </div>
          )}
          {globalStatus === 'error' && (
            <div
              role="alert"
              data-testid="prompts-global-load-error"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300"
            >
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {t('settings.prompts.globalLoadError')}: {globalLoadError}
              </span>
              <button
                type="button"
                data-testid="prompts-global-retry"
                onClick={() => void loadGlobal()}
                className="cursor-pointer rounded border border-current/30 px-2 py-0.5 text-[0.6875rem] font-medium"
              >
                {t('settings.prompts.retry')}
              </button>
            </div>
          )}
          {globalSaveError && (
            <div
              role="alert"
              data-testid="prompts-global-save-error"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300"
            >
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {t('settings.prompts.globalSaveError')}: {globalSaveError}
              </span>
              <button
                type="button"
                data-testid="prompts-global-retry-save"
                disabled={savingGlobal || globalStatus !== 'ready'}
                onClick={() => void handleSaveGlobal()}
                className="cursor-pointer rounded border border-current/30 px-2 py-0.5 text-[0.6875rem] font-medium disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t('settings.prompts.retrySave')}
              </button>
            </div>
          )}
          <textarea
            id="prompts-global-guidance"
            rows={4}
            data-testid="prompts-global-input"
            disabled={globalStatus !== 'ready' || savingGlobal}
            value={globalValue}
            onChange={(e) => {
              setGlobalDraft(e.target.value);
              setGlobalSaveError(null);
            }}
            placeholder={t('settings.prompts.globalPlaceholder')}
            className={TEXTAREA_CLASS}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[0.6875rem] text-[var(--text-muted)]">
              {globalStatus === 'loading'
                ? t('settings.prompts.globalLoading')
                : t('settings.prompts.globalScopeNote')}
            </span>
            <button
              type="button"
              data-testid="prompts-save-global"
              disabled={globalStatus !== 'ready' || savingGlobal || !globalDirty}
              onClick={() => void handleSaveGlobal()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {savingGlobal
                  ? t('settings.prompts.saving')
                  : t('settings.prompts.saveGlobal')}
              </span>
            </button>
          </div>
        </div>
      </div>

      {!workspace ? (
        <div className="rounded-xl border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-5 text-xs text-[var(--text-muted)]">
          {t('settings.prompts.noWorkspace')}
        </div>
      ) : (
        <>
          {/* Workspace shared guidance */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 px-0.5">
              <h4 className="text-xs font-medium text-[var(--text-secondary)]">
                {t('settings.prompts.workspaceTitle')}
              </h4>
              <span
                data-testid="prompts-workspace-scope-badge"
                className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-muted)]"
              >
                {t('settings.prompts.workspaceScopeBadge')}
              </span>
            </div>
            <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-[1_1_14rem]">
                  <div className="text-xs font-medium text-[var(--text-primary)]">
                    {t('settings.prompts.inheritGlobal')}
                  </div>
                  <p className="mt-0.5 text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
                    {t('settings.prompts.inheritGlobalHint')}
                  </p>
                </div>
                <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    data-testid="prompts-inherit-global"
                    checked={inheritValue}
                    onChange={(e) => setInheritDraft(e.target.checked)}
                    className="h-4 w-4 accent-[var(--accent)]"
                  />
                  <span>{t('settings.prompts.inheritGlobalToggle')}</span>
                </label>
              </div>
              {!inheritValue && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 border-l-2 border-l-amber-500 bg-amber-500/10 px-3 py-2 text-[0.6875rem] leading-relaxed text-amber-800 dark:text-amber-200">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{t('settings.prompts.inheritGlobalOptedOut')}</span>
                </div>
              )}
              <div>
                <label
                  htmlFor="prompts-project-guidance"
                  className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]"
                >
                  {t('settings.prompts.projectGuidance')}
                </label>
                <textarea
                  id="prompts-project-guidance"
                  rows={4}
                  data-testid="prompts-project-input"
                  disabled={savingWorkspace}
                  value={projectValue}
                  onChange={(e) => {
                    setProjectDraft(e.target.value);
                    setWorkspaceError(null);
                  }}
                  placeholder={t('settings.prompts.projectGuidancePlaceholder')}
                  className={TEXTAREA_CLASS}
                />
                <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                  {t('settings.prompts.projectGuidanceHint')}
                </p>
              </div>
              {workspaceError && (
                <div
                  role="alert"
                  data-testid="prompts-workspace-error"
                  className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs [overflow-wrap:anywhere] text-rose-600 dark:text-rose-300"
                >
                  {workspaceError}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  data-testid="prompts-save-workspace"
                  disabled={savingWorkspace || !workspaceDirty}
                  onClick={() => void handleSaveWorkspace()}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {savingWorkspace
                      ? t('settings.prompts.saving')
                      : t('settings.prompts.saveWorkspace')}
                  </span>
                </button>
              </div>
            </div>
          </div>

          {/* Role prompts + live preview */}
          <div className="space-y-2">
            <div className="px-0.5">
              <h4 className="text-xs font-medium text-[var(--text-secondary)]">
                {t('settings.prompts.rolesTitle')}
              </h4>
              <p className="mt-0.5 text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
                {t('settings.prompts.rolesHint')}
              </p>
            </div>
            {orderedPanes.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-5 text-xs text-[var(--text-muted)]">
                {t('settings.prompts.noPanes')}
              </div>
            ) : (
              <div className="space-y-3">
                {orderedPanes.map((pane) => {
                  const baseline = paneBaseline(pane);
                  const draft = paneDrafts[pane.id] ?? baseline;
                  const adapterPreset = getAdapterPreset(pane.adapterId);
                  const rawPreviewCommand = (
                    pane.command?.trim() ||
                    adapterPreset?.command ||
                    pane.adapterId
                  ).trim();
                  const previewCommandResolution = resolvePreviewCommand(rawPreviewCommand);
                  const preview = resolvePanePromptPreview({
                    role: pane.role,
                    paneId: pane.id,
                    paneName: pane.name,
                    peerPanes: workspace.panes,
                    customSystemPrompt: draft.promptMode === 'inherit' ? '' : draft.systemPrompt,
                    promptMode: draft.promptMode,
                    agentLanguage: workspace.agentLanguage,
                    globalGuidance: globalValue,
                    projectGuidance: projectValue,
                    inheritGlobalGuidance: inheritValue,
                    adapterId: pane.adapterId,
                    platform: previewPlatform,
                    command: previewCommandResolution.command,
                    commandKnown: previewCommandResolution.known,
                  });
                  const carrier = preview.promptCarrier;
                  const carrierBlocked = Boolean(carrier && !carrier.ok);
                  const paneModified =
                    draft.promptMode !== baseline.promptMode ||
                    draft.systemPrompt.trim() !== baseline.systemPrompt.trim();
                  const support = preview.adapterSupport;
                  const supportTone =
                    support.level === 'supported'
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : support.level === 'limited'
                        ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                        : 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300';
                  const SupportIcon =
                    support.level === 'supported'
                      ? CheckCircle2
                      : support.level === 'limited'
                        ? AlertTriangle
                        : Info;
                  const paneError = paneErrors[pane.id];
                  return (
                    <div
                      key={pane.id}
                      data-testid={`prompts-pane-card-${pane.id}`}
                      className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-2.5">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {pane.name}
                          </span>
                          <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-muted)]">
                            {getRoleLabel(pane.role, locale)}
                          </span>
                          <span className="font-mono-code text-[0.625rem] text-[var(--text-faint)]">
                            {pane.adapterId}
                          </span>
                        </div>
                        <span
                          data-testid={`prompts-adapter-support-${pane.id}`}
                          className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[0.625rem] font-medium ${supportTone}`}
                        >
                          <SupportIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                          {support.level === 'supported'
                            ? t('settings.prompts.adapterSupportedBadge')
                            : support.level === 'limited'
                              ? t('settings.prompts.adapterLimitedBadge')
                              : t('settings.prompts.adapterUnsupportedBadge')}
                        </span>
                      </div>
                      {carrierBlocked && carrier && (
                        <div
                          role="alert"
                          data-testid={`prompts-carrier-warning-${pane.id}`}
                          className="flex items-start gap-2 border-b border-rose-500/25 bg-rose-500/10 px-4 py-2.5 text-[0.6875rem] leading-relaxed text-rose-700 dark:text-rose-300"
                        >
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>
                            {t('settings.prompts.carrierLimitWarning', {
                              used: carrier.used,
                              limit: carrier.limit,
                              unit:
                                carrier.unit === 'chars'
                                  ? t('settings.prompts.unit.chars')
                                  : t('settings.prompts.unit.bytes'),
                              platform: carrier.platform,
                            })}
                          </span>
                        </div>
                      )}

                      <div className="grid gap-4 px-4 py-3.5 @[56rem]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                        <div className="min-w-0 space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <label
                              htmlFor={`prompts-mode-${pane.id}`}
                              className="text-[0.6875rem] font-medium text-[var(--text-secondary)]"
                            >
                              {t('settings.prompts.roleMode')}
                            </label>
                            <select
                              id={`prompts-mode-${pane.id}`}
                              data-testid={`prompts-mode-${pane.id}`}
                              value={draft.promptMode}
                              disabled={Boolean(savingPanes[pane.id])}
                              onChange={(e) =>
                                updatePaneDraft(pane, {
                                  promptMode: e.target.value as PanePromptMode,
                                })
                              }
                              className={`${INPUT_CLASS} sm:w-64`}
                            >
                              <option value={DEFAULT_PANE_PROMPT_MODE}>
                                {t(selectedPromptModeLabelKey('inherit'))}
                              </option>
                              <option value="append">
                                {t(selectedPromptModeLabelKey('append'))}
                              </option>
                              <option value="replace">
                                {t(selectedPromptModeLabelKey('replace'))}
                              </option>
                            </select>
                          </div>
                          <p
                            data-testid={`prompts-mode-hint-${pane.id}`}
                            className="text-[0.6875rem] leading-relaxed text-[var(--text-muted)]"
                          >
                            {draft.promptMode === 'inherit'
                              ? t('settings.prompts.modeHint.inherit')
                              : draft.promptMode === 'append'
                                ? t('settings.prompts.modeHint.append')
                                : t('settings.prompts.modeHint.replace')}
                          </p>
                          <div>
                            <label
                              htmlFor={`prompts-custom-${pane.id}`}
                              className="mb-1 block text-[0.6875rem] font-medium text-[var(--text-secondary)]"
                            >
                              {draft.promptMode === 'append'
                                ? t('settings.prompts.roleSupplementLabel')
                                : t('settings.prompts.roleCustomLabel')}
                            </label>
                            <textarea
                              id={`prompts-custom-${pane.id}`}
                              rows={4}
                              data-testid={`prompts-custom-${pane.id}`}
                              disabled={
                                draft.promptMode === 'inherit' || Boolean(savingPanes[pane.id])
                              }
                              value={draft.promptMode === 'inherit' ? '' : draft.systemPrompt}
                              onChange={(e) =>
                                updatePaneDraft(pane, { systemPrompt: e.target.value })
                              }
                              placeholder={
                                draft.promptMode === 'append'
                                  ? t('settings.prompts.roleSupplementPlaceholder')
                                  : draft.promptMode === 'replace'
                                    ? t('settings.prompts.roleCustomPlaceholder')
                                    : t('settings.prompts.roleInheritPlaceholder')
                              }
                              className={TEXTAREA_CLASS}
                            />
                          </div>
                          {paneError && (
                            <div
                              role="alert"
                              data-testid={`prompts-error-${pane.id}`}
                              className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs [overflow-wrap:anywhere] text-rose-600 dark:text-rose-300"
                            >
                              {paneError}
                            </div>
                          )}
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <button
                              type="button"
                              data-testid={`prompts-save-pane-${pane.id}`}
                              disabled={!paneModified || Boolean(savingPanes[pane.id])}
                              onClick={() => void handleSavePane(pane)}
                              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              <Save className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>
                                {savingPanes[pane.id]
                                  ? t('settings.prompts.saving')
                                  : t('settings.prompts.saveRole')}
                              </span>
                            </button>
                          </div>
                        </div>

                        <div className="min-w-0 space-y-2.5 border-t border-[var(--border-subtle)] pt-3 @[56rem]:border-l @[56rem]:border-t-0 @[56rem]:pl-4 @[56rem]:pt-0">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <h5 className="text-[0.6875rem] font-semibold text-[var(--text-secondary)]">
                              {t('settings.prompts.previewTitle')}
                            </h5>
                            <span className="inline-flex items-center gap-1 text-[0.625rem] text-[var(--text-muted)]">
                              <RotateCcw className="h-3 w-3" aria-hidden="true" />
                              {t('settings.prompts.previewEffectiveAt')}
                            </span>
                          </div>
                          <div
                            data-testid={`prompts-adapter-detail-${pane.id}`}
                            className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-[0.6875rem] leading-relaxed ${supportTone}`}
                          >
                            <SupportIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            <span>{t(adapterSupportDetailKey(support))}</span>
                          </div>
                          <p className="text-[0.625rem] leading-relaxed text-[var(--text-muted)]">
                            {t('settings.prompts.previewEffectiveHint')}
                          </p>
                          <div className="space-y-1.5">
                            <div className="text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-faint)]">
                              {t('settings.prompts.previewSources')}
                            </div>
                            <ul
                              data-testid={`prompts-segments-${pane.id}`}
                              className="space-y-1.5"
                            >
                              {preview.segments.length === 0 ? (
                                <li className="text-[0.6875rem] text-[var(--text-muted)]">
                                  {t('settings.prompts.previewEmpty')}
                                </li>
                              ) : (
                                preview.segments.map((segment, index) => (
                                  <li
                                    key={`${segment.source}-${index}`}
                                    data-testid={`prompts-segment-${pane.id}-${segment.source}`}
                                    className={`rounded-md border px-2.5 py-1.5 text-[0.6875rem] ${
                                      segment.included
                                        ? 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40'
                                        : 'border-dashed border-[var(--border-subtle)] bg-transparent opacity-70'
                                    }`}
                                  >
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="font-medium text-[var(--text-secondary)]">
                                        {t(
                                          segmentLabelKey(segment.source, preview.promptMode),
                                        )}
                                      </span>
                                      {!segment.included && (
                                        <span className="text-[0.625rem] text-[var(--text-faint)]">
                                          {segment.deduped
                                            ? t('settings.prompts.segment.deduped')
                                            : t('settings.prompts.segment.excluded')}
                                        </span>
                                      )}
                                    </div>
                                    {segment.included && (
                                      <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] text-[var(--text-muted)]">
                                        {segment.content}
                                      </p>
                                    )}
                                  </li>
                                ))
                              )}
                            </ul>
                          </div>
                          <div>
                            <div className="mb-1 text-[0.625rem] font-medium uppercase tracking-wider text-[var(--text-faint)]">
                              {t('settings.prompts.previewFinalLabel')}
                            </div>
                            <pre
                              data-testid={`prompts-preview-final-${pane.id}`}
                              className="max-h-64 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-2.5 text-[0.6875rem] leading-relaxed text-[var(--text-secondary)]"
                            >
                              {support.level === 'unsupported'
                                ? t('settings.prompts.previewNotInjected')
                                : preview.effectivePrompt}
                            </pre>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
