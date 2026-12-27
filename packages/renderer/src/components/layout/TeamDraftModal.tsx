import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderOpen,
  Loader2,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  MAX_PROMPT_GUIDANCE_LENGTH,
  PANE_ROLES,
  PANE_PROMPT_MODES,
  adapterSupportsReadOnlyMode,
  getAdapterPreset,
  isRecord,
  type AdapterId,
  type PanePromptMode,
  type PaneRole,
  type TeamDraft,
  type TeamDraftPane,
  type TeamDraftSectionId,
  type VerifyCommandConfig,
  type WorkspaceConfig,
} from '@24hours/shared';
import { useI18n, type TranslationKey } from '../../i18n';
import { ApiClientError, apiClient } from '../../api/client';
import { useAppStore } from '../../store/appStore';
import { RepositoryField, useRepositoryLocation } from './RepositoryLocation';
import {
  computeTeamDraftDiff,
  defaultTeamDraftSelection,
  type TeamDraftSelection,
} from '../../utils/teamDraft';
import { ModalShell } from '../common/ModalShell';

const INPUT_CLASS =
  'w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/20 disabled:cursor-not-allowed disabled:opacity-55';

const TEXTAREA_CLASS =
  'w-full resize-y rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-2 text-xs leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/20 disabled:cursor-not-allowed disabled:opacity-55';

function gapTranslationKey(code: string): TranslationKey | null {
  switch (code) {
    case 'repo-config-untrusted':
      return 'teamDraft.gap.repoConfigUntrusted';
    case 'no-agent-clients':
      return 'teamDraft.gap.noAgentClients';
    case 'model-not-selected':
      return 'teamDraft.gap.modelNotSelected';
    case 'role-client-unassigned':
      return 'teamDraft.gap.roleClientUnassigned';
    case 'requested-client-unavailable':
      return 'teamDraft.gap.requestedClientUnavailable';
    case 'existing-client-not-detected':
      return 'teamDraft.gap.existingClientNotDetected';
    case 'heterogeneous-review-unavailable':
      return 'teamDraft.gap.heterogeneousReviewUnavailable';
    case 'readonly-client-required':
      return 'teamDraft.gap.readonlyClientRequired';
    case 'existing-readonly-client-incompatible':
      return 'teamDraft.gap.existingReadonlyClientIncompatible';
    case 'no-verification-evidence':
      return 'teamDraft.gap.noVerificationEvidence';
    default:
      return null;
  }
}

function diffFieldKey(field: string): TranslationKey {
  switch (field) {
    case 'pane-added':
      return 'teamDraft.diff.field.paneAdded';
    case 'pane-removed':
      return 'teamDraft.diff.field.paneRemoved';
    case 'pane-updated':
      return 'teamDraft.diff.field.paneUpdated';
    case 'projectGuidance':
      return 'teamDraft.diff.field.projectGuidance';
    case 'inheritGlobalGuidance':
      return 'teamDraft.diff.field.inheritGlobalGuidance';
    case 'agentLanguage':
      return 'teamDraft.diff.field.agentLanguage';
    case 'rolePrompt':
      return 'teamDraft.diff.field.rolePrompt';
    case 'defaultBranch':
      return 'teamDraft.diff.field.defaultBranch';
    case 'worktreeEnabled':
      return 'teamDraft.diff.field.worktreeEnabled';
    case 'verifyCommands':
      return 'teamDraft.diff.field.verifyCommands';
    case 'reviewMode':
      return 'teamDraft.diff.field.reviewMode';
    case 'maxReviewRounds':
      return 'teamDraft.diff.field.maxReviewRounds';
    case 'mergeAuthority':
      return 'teamDraft.diff.field.mergeAuthority';
    default:
      return 'teamDraft.diff.field.generic';
  }
}

function applyErrorKey(code: string): TranslationKey {
  switch (code) {
    case 'workspaceNameRequired':
      return 'teamDraft.applyError.workspaceNameRequired';
    case 'repoPathRequired':
      return 'teamDraft.applyError.repoPathRequired';
    case 'branchRequired':
      return 'teamDraft.applyError.branchRequired';
    case 'teamRequired':
      return 'teamDraft.applyError.teamRequired';
    case 'roleNameRequired':
      return 'teamDraft.applyError.roleNameRequired';
    case 'invalidRole':
      return 'teamDraft.applyError.invalidRole';
    case 'clientRequired':
      return 'teamDraft.applyError.clientRequired';
    case 'guidanceTooLong':
      return 'teamDraft.applyError.guidanceTooLong';
    case 'invalidPromptMode':
      return 'teamDraft.applyError.invalidPromptMode';
    case 'rolePromptRequired':
      return 'teamDraft.applyError.rolePromptRequired';
    case 'invalidVerifyCommand':
      return 'teamDraft.applyError.invalidVerifyCommand';
    case 'invalidVerifyTimeout':
      return 'teamDraft.applyError.invalidVerifyTimeout';
    case 'invalidReviewRounds':
      return 'teamDraft.applyError.invalidReviewRounds';
    case 'readonlyClientRequired':
      return 'teamDraft.applyError.readonlyClientRequired';
    case 'existingRoleConversionNotAllowed':
      return 'teamDraft.applyError.existingRoleConversionNotAllowed';
    default:
      return 'teamDraft.applyError.generic';
  }
}

function roleLabelKey(role: PaneRole): TranslationKey {
  return `teamDraft.role.${role}` as TranslationKey;
}

function promptModeLabelKey(mode: PanePromptMode): TranslationKey {
  return `teamDraft.promptMode.${mode}` as TranslationKey;
}

function reviewModeLabelKey(mode: string): TranslationKey {
  switch (mode) {
    case 'dual_consensus':
      return 'teamDraft.reviewMode.dual_consensus';
    case 'advisor_synthesizes':
      return 'teamDraft.reviewMode.advisor_synthesizes';
    case 'adaptive':
      return 'teamDraft.reviewMode.adaptive';
    default:
      return 'teamDraft.reviewMode.single';
  }
}

function mergeAuthorityLabelKey(mode: string): TranslationKey {
  switch (mode) {
    case 'advisor':
      return 'teamDraft.mergeAuthority.advisor';
    case 'either':
      return 'teamDraft.mergeAuthority.either';
    default:
      return 'teamDraft.mergeAuthority.human';
  }
}

function syncRolePrompts(draft: TeamDraft, panes: TeamDraftPane[]): TeamDraft {
  const existingByKey = new Map(draft.guidance.rolePrompts.map((prompt) => [prompt.paneKey, prompt]));
  return {
    ...draft,
    team: { panes },
    guidance: {
      ...draft.guidance,
      rolePrompts: panes.map(
        (pane) => existingByKey.get(pane.key) ?? { paneKey: pane.key, promptMode: 'inherit' },
      ),
    },
  };
}

function rolePromptFor(
  draft: TeamDraft,
  paneKey: string,
): { paneKey: string; promptMode: PanePromptMode; systemPrompt?: string } {
  return (
    draft.guidance.rolePrompts.find((prompt) => prompt.paneKey === paneKey) ?? {
      paneKey,
      promptMode: 'inherit',
    }
  );
}

function createApplyId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return `draft-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export function TeamDraftModal() {
  const mode = useAppStore((s) => s.teamDraftModalMode);
  const workspace = useAppStore((s) => s.activeWorkspace);
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const authToken = useAppStore((s) => s.authToken);
  const activeMachineId = useAppStore((s) => s.activeMachineId);
  const connectionKey = `${daemonUrl}|${authToken}|${activeMachineId}`;
  if (!mode) return null;
  if (mode === 'update' && !workspace) return null;
  return (
    <TeamDraftModalInner
      key={`${connectionKey}|${mode}|${workspace?.id ?? 'create'}`}
      mode={mode}
      workspace={workspace}
      connectionKey={connectionKey}
    />
  );
}

function TeamDraftModalInner({
  mode,
  workspace,
  connectionKey,
}: {
  mode: 'create' | 'update';
  workspace: WorkspaceConfig | null;
  connectionKey: string;
}) {
  const { t } = useI18n();
  const closeTeamDraftModal = useAppStore((s) => s.closeTeamDraftModal);
  const applyTeamDraft = useAppStore((s) => s.applyTeamDraft);
  const setNewWorkspaceModalOpen = useAppStore((s) => s.setNewWorkspaceModalOpen);
  const pushToast = useAppStore((s) => s.pushToast);
  const adapters = useAppStore((s) => s.adapters);

  const [repoPath, setRepoPath] = useState(() => mode === 'update'
    ? workspace?.repoPath ?? ''
    : useAppStore.getState().workspaceSetupPath);
  const [brief, setBrief] = useState('');
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [draft, setDraft] = useState<TeamDraft | null>(null);
  const [generatedRepoInput, setGeneratedRepoInput] = useState<string | null>(null);
  const [selection, setSelection] = useState<TeamDraftSelection>({
    team: false,
    guidance: false,
    git: false,
    verify: false,
    review: false,
    merge: false,
  });
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [draftStale, setDraftStale] = useState(false);
  const activeRef = useRef(true);
  const repoTextRef = useRef(repoPath);
  repoTextRef.current = repoPath;
  const generateSeqRef = useRef(0);
  const newPaneSeqRef = useRef(1);
  const newVerifySeqRef = useRef(1);
  const applyAttemptRef = useRef<{ fingerprint: string; applyId: string } | null>(null);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  const currentConnectionKey = () => {
    const state = useAppStore.getState();
    return `${state.daemonUrl}|${state.authToken}|${state.activeMachineId}`;
  };
  const clearGeneratedDraft = () => {
    setDraft(null);
    setGeneratedRepoInput(null);
    setSelection({ team: false, guidance: false, git: false, verify: false, review: false, merge: false });
    setApplyError(null);
    setDraftStale(false);
    applyAttemptRef.current = null;
  };
  const location = useRepositoryLocation();
  const diff = useMemo(
    () => (draft && workspace ? computeTeamDraftDiff(draft, workspace) : null),
    [draft, workspace],
  );
  const selectedSectionCount = Object.values(selection).filter(Boolean).length;

  const requestClose = () => {
    if (!applying) closeTeamDraftModal();
  };

  const handleBrowse = async () => {
    if (!window.twentyFourHours?.pickDirectory || !location.canPickNow()) return;
    const before = repoTextRef.current;
    const isCurrent = () => activeRef.current && currentConnectionKey() === connectionKey &&
      before === repoTextRef.current && location.canPickNow();
    try {
      const picked = await window.twentyFourHours.pickDirectory();
      if (picked && isCurrent()) {
        setRepoPath(picked);
        setGenerateError(null);
        clearGeneratedDraft();
      }
    } catch {
      if (isCurrent()) pushToast({ title: t('teamDraft.directoryPickerCancelled'), tone: 'info' });
    }
  };

  const formatGenerateError = (error: unknown): string => {
    if (error instanceof ApiClientError) {
      if (error.code === 'TEAM_DRAFT_GENERATOR_UNAVAILABLE') {
        return t('teamDraft.error.generatorUnavailable');
      }
      if (error.code === 'TEAM_DRAFT_GENERATION_FAILED') {
        return t('teamDraft.error.generationFailedDetail', { detail: error.message });
      }
    }
    return error instanceof Error ? error.message : t('teamDraft.error.generateFailed');
  };

  const handleGenerate = async () => {
    if (generating) return;
    const trimmedRepo = repoPath.trim();
    if (mode === 'create' && !trimmedRepo) {
      setGenerateError(t('teamDraft.error.repoRequired'));
      return;
    }
    if (!brief.trim()) {
      setGenerateError(t('teamDraft.error.briefRequired'));
      return;
    }
    const seq = ++generateSeqRef.current;
    const requestWorkspaceId = workspace?.id;
    const requestConnectionKey = connectionKey;
    setGenerating(true);
    setGenerateError(null);
    setApplyError(null);
    setDraftStale(false);
    try {
      const response = await apiClient.generateTeamDraft({
        brief: brief.trim(),
        ...(mode === 'update'
          ? { workspaceId: workspace!.id }
          : { repoPath: trimmedRepo }),
      });
      if (
        !activeRef.current ||
        seq !== generateSeqRef.current ||
        requestConnectionKey !== connectionKey ||
        currentConnectionKey() !== requestConnectionKey
      ) {
        return;
      }
      const currentWorkspace = useAppStore.getState().activeWorkspace;
      if (mode === 'update' && currentWorkspace?.id !== requestWorkspaceId) {
        return;
      }
      if (mode === 'create' && repoTextRef.current.trim() !== trimmedRepo) {
        return;
      }
      clearGeneratedDraft();
      setGeneratedRepoInput(mode === 'create' ? trimmedRepo : null);
      setDraft(response.draft);
      setSelection(defaultTeamDraftSelection(response.draft, mode === 'update' ? currentWorkspace : null));
    } catch (error) {
      if (
        !activeRef.current ||
        seq !== generateSeqRef.current ||
        requestConnectionKey !== connectionKey
      ) {
        return;
      }
      clearGeneratedDraft();
      setGenerateError(formatGenerateError(error));
    } finally {
      if (activeRef.current && seq === generateSeqRef.current) setGenerating(false);
    }
  };

  const editDraft = (section: TeamDraftSectionId, updater: (previous: TeamDraft) => TeamDraft) => {
    setDraft((previous) => (previous ? updater(previous) : previous));
    setSelection((previous) => (previous[section] ? previous : { ...previous, [section]: true }));
    setApplyError(null);
  };

  const handleAddPane = () => {
    editDraft('team', (previous) => {
      const key = `draft-new-${newPaneSeqRef.current++}`;
      const firstDetected = previous.evidence.detectedClients[0]?.id;
      const nextPane: TeamDraftPane = {
        key,
        name: t('teamDraft.roleDefaultName'),
        role: 'dev',
        ...(firstDetected ? { adapterId: firstDetected } : {}),
        order: previous.team.panes.length,
        tab: 'Main',
        persistent: true,
        autoRestart: true,
      };
      return syncRolePrompts(previous, [...previous.team.panes, nextPane]);
    });
  };

  const handleRemovePane = (key: string) => {
    editDraft('team', (previous) =>
      syncRolePrompts(
        previous,
        previous.team.panes
          .filter((pane) => pane.key !== key)
          .map((pane, index) => ({ ...pane, order: index })),
      ),
    );
  };

  const updatePaneDraft = (key: string, patch: Partial<TeamDraftPane>) => {
    editDraft('team', (previous) => ({
      ...previous,
      team: {
        panes: previous.team.panes.map((pane) =>
          pane.key === key ? { ...pane, ...patch } : pane,
        ),
      },
    }));
  };

  const updatePrompt = (
    paneKey: string,
    patch: { promptMode?: PanePromptMode; systemPrompt?: string },
  ) => {
    editDraft('guidance', (previous) => {
      const existing = rolePromptFor(previous, paneKey);
      const next = { ...existing, ...patch };
      if (next.promptMode === 'inherit') delete next.systemPrompt;
      return {
        ...previous,
        guidance: {
          ...previous.guidance,
          rolePrompts: [
            ...previous.guidance.rolePrompts.filter((prompt) => prompt.paneKey !== paneKey),
            next,
          ],
        },
      };
    });
  };

  const updateVerifyCommand = (index: number, patch: Partial<VerifyCommandConfig>) => {
    editDraft('verify', (previous) => ({
      ...previous,
      verify: {
        commands: previous.verify.commands.map((command, i) =>
          i === index ? { ...command, ...patch } : command,
        ),
      },
    }));
  };

  const clientOptions = useMemo(() => {
    const map = new Map<string, { id: string; label: string; supportsReadOnly: boolean }>();
    for (const adapter of adapters) {
      if (adapter.id === 'shell') continue;
      map.set(adapter.id, {
        id: adapter.id,
        label: adapter.detected
          ? adapter.name
          : `${adapter.name} · ${t('teamDraft.clientsNotDetected')}`,
        supportsReadOnly: adapterSupportsReadOnlyMode(adapter.id),
      });
    }
    for (const client of draft?.evidence.detectedClients ?? []) {
      map.set(client.id, {
        id: client.id,
        label: client.name,
        supportsReadOnly: client.supportsReadOnly,
      });
    }
    for (const pane of draft?.team.panes ?? []) {
      if (pane.adapterId && !map.has(pane.adapterId)) {
        map.set(pane.adapterId, {
          id: pane.adapterId,
          label: getAdapterPreset(pane.adapterId)?.name ?? pane.adapterId,
          supportsReadOnly: adapterSupportsReadOnlyMode(pane.adapterId),
        });
      }
    }
    map.set('shell', {
      id: 'shell',
      label: t('teamDraft.clientsShell'),
      supportsReadOnly: false,
    });
    return [...map.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adapters, draft, t]);

  const formatApplyError = (error: unknown): string => {
    if (error instanceof ApiClientError) {
      if (error.code === 'TEAM_DRAFT_STALE') {
        setDraftStale(true);
        return t('teamDraft.applyError.stale');
      }
      if (error.code === 'TEAM_DRAFT_APPLY_CONFLICT') {
        return t('teamDraft.applyError.applyConflict');
      }
      if (error.code === 'TEAM_DRAFT_INVALID' && isRecord(error.details)) {
        const draftErrorCode =
          typeof error.details.draftErrorCode === 'string' ? error.details.draftErrorCode : '';
        const detail = typeof error.details.detail === 'string' ? error.details.detail : undefined;
        return t(
          applyErrorKey(draftErrorCode),
          detail ? { detail } : undefined,
        );
      }
    }
    return error instanceof Error ? error.message : t('teamDraft.applyError.generic');
  };

  const handleApply = async () => {
    if (!draft || applying || draftStale) return;
    if (currentConnectionKey() !== connectionKey) {
      setDraftStale(true);
      setApplyError(t('teamDraft.applyError.stale'));
      return;
    }
    const currentWorkspace = useAppStore.getState().activeWorkspace;
    if (mode === 'update') {
      if (!currentWorkspace || currentWorkspace.id !== draft.binding.workspaceId) {
        setDraftStale(true);
        setApplyError(t('teamDraft.applyError.stale'));
        return;
      }
      if (currentWorkspace.updatedAt !== draft.binding.workspaceUpdatedAt) {
        setDraftStale(true);
        setApplyError(t('teamDraft.applyError.stale'));
        return;
      }
    } else if (repoPath.trim() !== (generatedRepoInput ?? draft.repoPath)) {
      setDraftStale(true);
      setApplyError(t('teamDraft.applyError.stale'));
      return;
    }
    const fingerprint = JSON.stringify({ draft, selection });
    if (!applyAttemptRef.current || applyAttemptRef.current.fingerprint !== fingerprint) {
      applyAttemptRef.current = { fingerprint, applyId: createApplyId() };
    }
    setApplying(true);
    setApplyError(null);
    try {
      await applyTeamDraft({
        applyId: applyAttemptRef.current.applyId,
        draft,
        selection,
      });
    } catch (error) {
      if (!activeRef.current) return;
      setApplyError(formatApplyError(error));
    } finally {
      if (activeRef.current) setApplying(false);
    }
  };

  const selectSection = (section: TeamDraftSectionId, checked: boolean) => {
    setSelection((previous) => ({ ...previous, [section]: checked }));
    setApplyError(null);
  };

  const renderDiff = (section: TeamDraftSectionId) => {
    if (!diff) return null;
    const lines = diff.lines[section];
    return (
      <div
        data-testid={`team-draft-diff-${section}`}
        className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/35 px-3 py-2 text-[0.6875rem] text-[var(--text-secondary)]"
      >
        <div className="mb-1 flex items-center gap-1.5 font-medium text-[var(--text-muted)]">
          {lines.length > 0 ? (
            <AlertTriangle className="h-3.5 w-3.5 text-amber-500" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
          )}
          <span>{t('teamDraft.diff.title')}</span>
        </div>
        {lines.length === 0 ? (
          <p className="text-[var(--text-muted)]">{t('teamDraft.diff.noChanges')}</p>
        ) : (
          <ul className="space-y-1">
            {lines.map((line, index) => (
              <li key={`${line.field}-${index}`} className="[overflow-wrap:anywhere]">
                <span className="font-medium">{t(diffFieldKey(line.field))}</span>
                {line.detail ? <span> · {line.detail}</span> : null}
                {line.before !== undefined || line.after !== undefined ? (
                  <span className="ml-1 font-mono-code text-[0.625rem] text-[var(--text-muted)]">
                    {line.before ?? ''} → {line.after ?? ''}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  };

  const sectionHeader = (section: TeamDraftSectionId, title: string) => (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="text-xs font-semibold text-[var(--text-primary)]">{title}</h4>
      <label className="flex cursor-pointer items-center gap-1.5 text-[0.6875rem] text-[var(--text-secondary)]">
        <input
          type="checkbox"
          data-testid={`team-draft-select-${section}`}
          checked={selection[section]}
          disabled={applying || generating}
          onChange={(event) => selectSection(section, event.target.checked)}
          className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
        />
        <span>{t('teamDraft.includeSection')}</span>
      </label>
    </div>
  );

  return (
    <ModalShell
      open
      onClose={requestClose}
      testId="team-draft-modal"
      ariaLabel={t(
        mode === 'create' ? 'teamDraft.modalTitleCreate' : 'teamDraft.modalTitleUpdate',
        { name: workspace?.name ?? '' },
      )}
      backdropClassName="z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      panelClassName="flex max-h-[min(92dvh,calc(100dvh-2rem))] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl"
    >
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
              {t(
                mode === 'create' ? 'teamDraft.modalTitleCreate' : 'teamDraft.modalTitleUpdate',
                { name: workspace?.name ?? '' },
              )}
            </h2>
            <span className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--accent-fg)]">
              <Sparkles className="h-3 w-3" aria-hidden="true" />
              {t(mode === 'create' ? 'teamDraft.modeBadgeCreate' : 'teamDraft.modeBadgeUpdate')}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-[var(--text-muted)]">
            {t(
              mode === 'create'
                ? 'teamDraft.modalSubtitleCreate'
                : 'teamDraft.modalSubtitleUpdate',
              { name: workspace?.name ?? '' },
            )}
          </p>
        </div>
        <button
          type="button"
          data-testid="team-draft-close"
          onClick={requestClose}
          disabled={applying}
          aria-label={t('teamDraft.close')}
          className="shrink-0 cursor-pointer rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/25 p-4">
          <RepositoryField inputId={mode === 'create' ? 'team-draft-repo' : undefined}
            label={t('teamDraft.repoLabel')} hint={location.hint}>
            {mode === 'create' ? (
              <>
                <input
                  id="team-draft-repo"
                  type="text"
                  data-testid="team-draft-repo-input"
                  value={repoPath}
                  disabled={generating}
                  onChange={(event) => {
                    setRepoPath(event.target.value);
                    setGenerateError(null);
                    if (draft) clearGeneratedDraft();
                  }}
                  aria-describedby={location.descriptionId}
                  autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                  placeholder={t(location.windows ? 'newWorkspace.windowsPath' : 'teamDraft.repoPlaceholder')}
                  className={`${INPUT_CLASS} font-mono-code min-w-0 flex-[1_1_14rem]`}
                />
                {location.canBrowse && (
                  <button
                    type="button"
                    data-testid="team-draft-browse"
                    onClick={() => void handleBrowse()}
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('teamDraft.browse')}</span>
                  </button>
                )}
              </>
            ) : (
              <div
                data-testid="team-draft-current-repo"
                className="font-mono-code w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] [overflow-wrap:anywhere]"
              >
                {workspace?.repoPath}
              </div>
            )}
          </RepositoryField>
          <div className="space-y-1.5">
            <label htmlFor="team-draft-brief" className="block text-xs font-medium text-[var(--text-secondary)]">
              {t('teamDraft.briefLabel')}
            </label>
            <textarea
              id="team-draft-brief"
              rows={3}
              maxLength={8000}
              data-testid="team-draft-brief-input"
              value={brief}
              disabled={generating}
              onChange={(event) => {
                setBrief(event.target.value);
                setGenerateError(null);
              }}
              placeholder={t('teamDraft.briefPlaceholder')}
              className={TEXTAREA_CLASS}
            />
            <p className="text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
              {t('teamDraft.briefHint')}
            </p>
          </div>
          {generateError && (
            <div
              role="alert"
              data-testid="team-draft-error"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 [overflow-wrap:anywhere] dark:text-rose-300"
            >
              <span className="min-w-0 flex-1">{generateError}</span>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[0.6875rem] text-[var(--text-muted)]">
              {t('teamDraft.generateHint')}
            </span>
            {mode === 'create' && !draft && (
              <button type="button" data-testid="team-draft-open-manual" disabled={generating || applying}
                onClick={() => {
                  closeTeamDraftModal();
                  setNewWorkspaceModalOpen(true, repoPath);
                }}
                className="focus-ring ml-auto min-h-7 rounded-md px-2 text-[0.6875rem] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50">
                {t('teamDraft.openManual')}
              </button>
            )}
            <button
              type="button"
              data-testid="team-draft-generate"
              disabled={generating}
              onClick={() => void handleGenerate()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {generating ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{generating ? t('teamDraft.generating') : t('teamDraft.generate')}</span>
            </button>
          </div>
        </div>

        {draft && (
          <div className="space-y-4">
            <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="grid gap-3 @[40rem]:grid-cols-2">
                <div className="space-y-1.5">
                  <label htmlFor="team-draft-name" className="block text-xs font-medium text-[var(--text-secondary)]">
                    {t('teamDraft.nameLabel')}
                  </label>
                  <input
                    id="team-draft-name"
                    data-testid="team-draft-name-input"
                    disabled={mode === 'update'}
                    value={draft.name}
                    onChange={(event) =>
                      editDraft('team', (previous) => ({ ...previous, name: event.target.value }))
                    }
                    placeholder={t('teamDraft.namePlaceholder')}
                    className={INPUT_CLASS}
                  />
                </div>
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-[var(--text-secondary)]">
                    {t('teamDraft.evidenceTitle')}
                  </div>
                  <div className="space-y-1 text-[0.6875rem] text-[var(--text-muted)]">
                    <div data-testid="team-draft-detected-clients">
                      {draft.evidence.detectedClients.length > 0
                        ? `${t('teamDraft.clientsDetected')}: ${draft.evidence.detectedClients
                            .map((client) => client.name)
                            .join(' · ')}`
                        : t('teamDraft.clientsNone')}
                    </div>
                    <div>
                      {draft.evidence.existingGuidanceFiles.length > 0
                        ? `${t('teamDraft.evidenceFiles')}: ${draft.evidence.existingGuidanceFiles.join(', ')}`
                        : t('teamDraft.evidenceNoFiles')}
                    </div>
                    <div data-testid="team-draft-generator">
                      {t('teamDraft.generatedBy', {
                        name: draft.generator.adapterName,
                      })}
                    </div>
                    {mode === 'update' && (
                      <div>
                        {t('teamDraft.evidenceExistingPanes', {
                          count: draft.evidence.existingPaneCount,
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div data-testid="team-draft-gaps" className="space-y-1.5">
                <div className="text-xs font-medium text-[var(--text-secondary)]">
                  {t('teamDraft.gapsTitle')}
                </div>
                {draft.gaps.length === 0 ? (
                  <p className="text-[0.6875rem] text-[var(--text-muted)]">
                    {t('teamDraft.gapsNone')}
                  </p>
                ) : (
                  draft.gaps.map((gap, index) => {
                    const key = gapTranslationKey(gap.code);
                    const message = key ? t(key) : gap.message;
                    const untrusted = gap.code === 'repo-config-untrusted';
                    return (
                      <div
                        key={`${gap.code}-${index}`}
                        role={untrusted ? 'alert' : undefined}
                        data-testid={`team-draft-gap-${gap.code}`}
                        className={`flex items-start gap-1.5 rounded-md border px-2.5 py-1.5 text-[0.6875rem] [overflow-wrap:anywhere] ${
                          untrusted
                            ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/35 text-[var(--text-muted)]'
                        }`}
                      >
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>
                          {message}
                          {gap.detail ? ` (${gap.detail})` : ''}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            <section
              data-testid="team-draft-section-team"
              className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
            >
              {sectionHeader('team', t('teamDraft.sectionTeam'))}
              <div className="space-y-2">
                {draft.team.panes.map((pane) => (
                  <div
                    key={pane.key}
                    data-testid={`team-draft-pane-${pane.key}`}
                    className="grid gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/25 p-2.5 @[42rem]:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)_minmax(0,1.2fr)_minmax(0,0.9fr)_auto]"
                  >
                    <input
                      aria-label={t('teamDraft.paneNameLabel')}
                      data-testid={`team-draft-pane-name-${pane.key}`}
                      value={pane.name}
                      onChange={(event) => updatePaneDraft(pane.key, { name: event.target.value })}
                      className={INPUT_CLASS}
                    />
                    <select
                      aria-label={t('teamDraft.roleLabel')}
                      data-testid={`team-draft-pane-role-${pane.key}`}
                      value={pane.role}
                      disabled={Boolean(pane.existingPaneId)}
                      title={
                        pane.existingPaneId
                          ? t('teamDraft.existingRoleLocked')
                          : undefined
                      }
                      onChange={(event) =>
                        updatePaneDraft(pane.key, { role: event.target.value as PaneRole })
                      }
                      className={INPUT_CLASS}
                    >
                      {PANE_ROLES.map((role) => (
                        <option key={role} value={role}>
                          {t(roleLabelKey(role))}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={t('teamDraft.paneClientLabel')}
                      data-testid={`team-draft-pane-client-${pane.key}`}
                      value={pane.adapterId ?? ''}
                      onChange={(event) => {
                        const value = event.target.value;
                        updatePaneDraft(pane.key, {
                          adapterId: value ? (value as AdapterId) : undefined,
                        });
                      }}
                      className={INPUT_CLASS}
                    >
                      <option value="">{t('teamDraft.clientsUnassigned')}</option>
                      {clientOptions.map((option) => {
                        const existingPane = pane.existingPaneId
                          ? workspace?.panes.find((item) => item.id === pane.existingPaneId)
                          : undefined;
                        const readOnlyPane = existingPane
                          ? existingPane.permissionScope === 'read-only'
                          : pane.role === 'review' || pane.role === 'advisor';
                        const incompatible =
                          readOnlyPane &&
                          !option.supportsReadOnly &&
                          option.id !== pane.adapterId;
                        return (
                          <option key={option.id} value={option.id} disabled={incompatible}>
                            {option.label}
                            {incompatible ? ` · ${t('teamDraft.clientsNoReadOnly')}` : ''}
                          </option>
                        );
                      })}
                    </select>
                    <input
                      aria-label={t('teamDraft.paneModelLabel')}
                      data-testid={`team-draft-pane-model-${pane.key}`}
                      value={pane.model ?? ''}
                      onChange={(event) =>
                        updatePaneDraft(pane.key, {
                          model: event.target.value.trim() ? event.target.value : undefined,
                        })
                      }
                      placeholder={t('teamDraft.paneModelPlaceholder')}
                      className={INPUT_CLASS}
                    />
                    <button
                      type="button"
                      data-testid={`team-draft-remove-pane-${pane.key}`}
                      onClick={() => handleRemovePane(pane.key)}
                      aria-label={t('teamDraft.removeRole')}
                      className="inline-flex h-8 w-8 cursor-pointer items-center justify-center self-center rounded-md border border-[var(--border-subtle)] text-[var(--text-muted)] transition hover:border-rose-500/40 hover:text-rose-600"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  data-testid="team-draft-add-pane"
                  onClick={handleAddPane}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-dashed border-[var(--border-default)] px-2.5 py-1.5 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)]"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('teamDraft.addRole')}</span>
                </button>
              </div>
              {renderDiff('team')}
            </section>

            <section
              data-testid="team-draft-section-guidance"
              className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
            >
              {sectionHeader('guidance', t('teamDraft.sectionGuidance'))}
              <div className="space-y-1.5">
                <label htmlFor="team-draft-project-guidance" className="block text-xs font-medium text-[var(--text-secondary)]">
                  {t('teamDraft.guidanceProjectLabel')}
                </label>
                <textarea
                  id="team-draft-project-guidance"
                  rows={3}
                  maxLength={MAX_PROMPT_GUIDANCE_LENGTH}
                  data-testid="team-draft-project-guidance"
                  value={draft.guidance.projectGuidance}
                  onChange={(event) =>
                    editDraft('guidance', (previous) => ({
                      ...previous,
                      guidance: { ...previous.guidance, projectGuidance: event.target.value },
                    }))
                  }
                  placeholder={t('teamDraft.guidanceProjectPlaceholder')}
                  className={TEXTAREA_CLASS}
                />
              </div>
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    data-testid="team-draft-inherit-global"
                    checked={draft.guidance.inheritGlobalGuidance}
                    onChange={(event) =>
                      editDraft('guidance', (previous) => ({
                        ...previous,
                        guidance: {
                          ...previous.guidance,
                          inheritGlobalGuidance: event.target.checked,
                        },
                      }))
                    }
                    className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                  />
                  <span>{t('teamDraft.guidanceInheritGlobal')}</span>
                </label>
                <label className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                  <span>{t('teamDraft.guidanceLanguage')}</span>
                  <select
                    data-testid="team-draft-language"
                    value={draft.guidance.agentLanguage}
                    onChange={(event) =>
                      editDraft('guidance', (previous) => ({
                        ...previous,
                        guidance: {
                          ...previous.guidance,
                          agentLanguage: event.target.value as TeamDraft['guidance']['agentLanguage'],
                        },
                      }))
                    }
                    className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)]"
                  >
                    <option value="auto">auto</option>
                    <option value="zh-CN">zh-CN</option>
                    <option value="en">en</option>
                  </select>
                </label>
              </div>
              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--text-secondary)]">
                  {t('teamDraft.guidanceRolePrompts')}
                </div>
                {draft.team.panes.map((pane) => {
                  const prompt = rolePromptFor(draft, pane.key);
                  return (
                    <div
                      key={`prompt-${pane.key}`}
                      data-testid={`team-draft-role-prompt-${pane.key}`}
                      className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/25 p-2.5"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-medium text-[var(--text-primary)]">
                          {pane.name}
                        </span>
                        <select
                          aria-label={t('teamDraft.promptModeLabel')}
                          data-testid={`team-draft-prompt-mode-${pane.key}`}
                          value={prompt.promptMode}
                          onChange={(event) =>
                            updatePrompt(pane.key, {
                              promptMode: event.target.value as PanePromptMode,
                            })
                          }
                          className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-[0.6875rem] text-[var(--text-primary)]"
                        >
                          {PANE_PROMPT_MODES.map((mode) => (
                            <option key={mode} value={mode}>
                              {t(promptModeLabelKey(mode))}
                            </option>
                          ))}
                        </select>
                      </div>
                      {prompt.promptMode !== 'inherit' && (
                        <textarea
                          rows={2}
                          data-testid={`team-draft-prompt-${pane.key}`}
                          value={prompt.systemPrompt ?? ''}
                          onChange={(event) =>
                            updatePrompt(pane.key, { systemPrompt: event.target.value })
                          }
                          placeholder={t('teamDraft.promptPlaceholder')}
                          className={TEXTAREA_CLASS}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
              {renderDiff('guidance')}
            </section>

            <section
              data-testid="team-draft-section-git"
              className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
            >
              {sectionHeader('git', t('teamDraft.sectionGit'))}
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                  <span>{t('teamDraft.gitBranchLabel')}</span>
                  <input
                    data-testid="team-draft-branch"
                    value={draft.git.defaultBranch}
                    onChange={(event) =>
                      editDraft('git', (previous) => ({
                        ...previous,
                        git: { ...previous.git, defaultBranch: event.target.value },
                      }))
                    }
                    className="font-mono-code w-40 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)]"
                  />
                </label>
                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    data-testid="team-draft-worktree"
                    checked={draft.git.worktreeEnabled}
                    onChange={(event) =>
                      editDraft('git', (previous) => ({
                        ...previous,
                        git: { ...previous.git, worktreeEnabled: event.target.checked },
                      }))
                    }
                    className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                  />
                  <span>{t('teamDraft.gitWorktreeLabel')}</span>
                </label>
              </div>
              {renderDiff('git')}
            </section>

            <section
              data-testid="team-draft-section-verify"
              className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
            >
              {sectionHeader('verify', t('teamDraft.sectionVerify'))}
              <p className="text-[0.6875rem] text-[var(--text-muted)]">{t('teamDraft.verifyHint')}</p>
              <div className="space-y-2">
                {draft.verify.commands.map((command, index) => (
                  <div
                    key={command.id || `verify-${index}`}
                    data-testid={`team-draft-verify-row-${index}`}
                    className="grid gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/25 p-2.5 @[42rem]:grid-cols-[minmax(0,0.8fr)_minmax(0,1.6fr)_auto_auto]"
                  >
                    <input
                      aria-label={t('teamDraft.verifyName')}
                      data-testid={`team-draft-verify-name-${index}`}
                      value={command.name}
                      onChange={(event) =>
                        updateVerifyCommand(index, { name: event.target.value })
                      }
                      placeholder={t('teamDraft.verifyName')}
                      className={INPUT_CLASS}
                    />
                    <input
                      aria-label={t('teamDraft.verifyCommand')}
                      data-testid={`team-draft-verify-command-${index}`}
                      value={command.command}
                      onChange={(event) =>
                        updateVerifyCommand(index, { command: event.target.value })
                      }
                      placeholder={t('teamDraft.verifyCommand')}
                      className={`${INPUT_CLASS} font-mono-code`}
                    />
                    <label className="flex items-center gap-1.5 text-[0.6875rem] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        data-testid={`team-draft-verify-optional-${index}`}
                        checked={command.optional === true}
                        onChange={(event) =>
                          updateVerifyCommand(index, { optional: event.target.checked })
                        }
                        className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                      />
                      <span>{t('teamDraft.verifyOptional')}</span>
                    </label>
                    <button
                      type="button"
                      data-testid={`team-draft-verify-remove-${index}`}
                      onClick={() =>
                        editDraft('verify', (previous) => ({
                          ...previous,
                          verify: {
                            commands: previous.verify.commands.filter((_, i) => i !== index),
                          },
                        }))
                      }
                      aria-label={t('teamDraft.verifyRemove')}
                      className="inline-flex h-8 w-8 cursor-pointer items-center justify-center self-center rounded-md border border-[var(--border-subtle)] text-[var(--text-muted)] transition hover:border-rose-500/40 hover:text-rose-600"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  data-testid="team-draft-verify-add"
                  onClick={() =>
                    editDraft('verify', (previous) => ({
                      ...previous,
                      verify: {
                        commands: [
                          ...previous.verify.commands,
                          {
                            id: `verify-draft-${newVerifySeqRef.current++}`,
                            name: 'verify',
                            command: '',
                            timeoutMs: 120_000,
                            optional: false,
                            cwdScope: 'workspace',
                          },
                        ],
                      },
                    }))
                  }
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-dashed border-[var(--border-default)] px-2.5 py-1.5 text-[0.6875rem] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)]"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t('teamDraft.verifyAdd')}</span>
                </button>
              </div>
              {renderDiff('verify')}
            </section>

            <section
              data-testid="team-draft-section-review"
              className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
            >
              {sectionHeader('review', t('teamDraft.sectionReview'))}
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                  <span>{t('teamDraft.reviewModeLabel')}</span>
                  <select
                    data-testid="team-draft-review-mode"
                    value={draft.review.reviewMode}
                    onChange={(event) =>
                      editDraft('review', (previous) => ({
                        ...previous,
                        review: {
                          ...previous.review,
                          reviewMode: event.target.value as TeamDraft['review']['reviewMode'],
                        },
                      }))
                    }
                    className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)]"
                  >
                    {(['single', 'dual_consensus', 'advisor_synthesizes', 'adaptive'] as const).map((mode) => (
                      <option key={mode} value={mode}>
                        {t(reviewModeLabelKey(mode))}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                  <span>{t('teamDraft.reviewRoundsLabel')}</span>
                  <input
                    type="number"
                    min={1}
                    max={10}
                    data-testid="team-draft-review-rounds"
                    value={draft.review.maxReviewRounds}
                    onChange={(event) =>
                      editDraft('review', (previous) => ({
                        ...previous,
                        review: {
                          ...previous.review,
                          maxReviewRounds: Number.parseInt(event.target.value, 10) || 1,
                        },
                      }))
                    }
                    className="w-20 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)]"
                  />
                </label>
              </div>
              {renderDiff('review')}
            </section>

            <section
              data-testid="team-draft-section-merge"
              className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
            >
              {sectionHeader('merge', t('teamDraft.sectionMerge'))}
              <label className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                <span>{t('teamDraft.mergeAuthorityLabel')}</span>
                <select
                  data-testid="team-draft-merge-authority"
                  value={draft.merge.mergeAuthority}
                  onChange={(event) =>
                    editDraft('merge', (previous) => ({
                      ...previous,
                      merge: {
                        mergeAuthority: event.target.value as TeamDraft['merge']['mergeAuthority'],
                      },
                    }))
                  }
                  className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 text-xs text-[var(--text-primary)]"
                >
                  {(['human', 'advisor', 'either'] as const).map((mode) => (
                    <option key={mode} value={mode}>
                      {t(mergeAuthorityLabelKey(mode))}
                    </option>
                  ))}
                </select>
              </label>
              {renderDiff('merge')}
            </section>

            <section
              data-testid="team-draft-section-patrol"
              className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-[var(--text-primary)]">
                  {t('teamDraft.sectionPatrol')}
                </h4>
                <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] text-[var(--text-muted)]">
                  {t('teamDraft.sectionManualOnly')}
                </span>
              </div>
              <p data-testid="team-draft-patrol-advice" className="text-xs text-[var(--text-secondary)]">
                {draft.patrol.recommended
                  ? t('teamDraft.patrol.recommended')
                  : t('teamDraft.patrol.notRecommended')}
                {' · '}
                {draft.patrol.reasonCode === 'brief-requests-monitoring'
                  ? t('teamDraft.patrol.reasonBrief')
                  : t('teamDraft.patrol.reasonNone')}
                {' · '}
                {t('teamDraft.patrol.existingEnabled', {
                  count: draft.patrol.existingEnabledCount,
                })}
              </p>
              <p className="text-[0.6875rem] text-[var(--text-muted)]">
                {t('teamDraft.patrol.manualNote')}
              </p>
            </section>

            {applyError && (
              <div
                role="alert"
                data-testid="team-draft-apply-error"
                className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 [overflow-wrap:anywhere] dark:text-rose-300"
              >
                {applyError}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-5 py-3">
        <span className="text-[0.6875rem] text-[var(--text-muted)]">
          {draft ? t('teamDraft.footerNote', { count: selectedSectionCount }) : ''}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="team-draft-cancel"
            onClick={requestClose}
            disabled={applying}
            className="cursor-pointer rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('teamDraft.cancel')}
          </button>
          <button
            type="button"
            data-testid="team-draft-apply"
            disabled={!draft || applying || generating || draftStale || selectedSectionCount === 0}
            onClick={() => void handleApply()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {applying && (
              <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            )}
            <span>{applying ? t('teamDraft.applying') : t('teamDraft.apply')}</span>
          </button>
        </div>
      </div>
    </ModalShell>
  );
}
