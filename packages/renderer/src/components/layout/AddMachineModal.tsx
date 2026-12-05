import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronRight,
  Globe,
  Loader2,
  RefreshCw,
  Server,
  X,
} from 'lucide-react';
import { DEFAULT_DAEMON_PORT } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import {
  deriveHttpDisplayName,
  extractHttpOrigin,
  formatMachineErrorGuidance,
  formatSshCandidateSubtitle,
  hasDesktopMachinesBridge,
  validateHttpMachineUrlClient,
  validateMachineNameClient,
  validateMachinePortClient,
  validateSshTargetClient,
} from '../../utils/machines';
import type { MachineErrorCode, SaveMachineInput, SshConfigHostCandidate } from '../../vite-env';
import { ModalShell } from '../common/ModalShell';

const INPUT_CLASS =
  'font-mono-code w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/20 disabled:opacity-50';

const TEXT_INPUT_CLASS =
  'w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/20 disabled:opacity-50';

interface ModalErrorState {
  code?: MachineErrorCode;
  title: string;
  detail?: string;
}

export function AddMachineModal() {
  const { t } = useI18n();
  const open = useAppStore((s) => s.addMachineModalOpen);
  const editingMachine = useAppStore((s) => s.editingMachine);
  const closeAddMachineModal = useAppStore((s) => s.closeAddMachineModal);
  const machines = useAppStore((s) => s.machines);
  const sshCandidates = useAppStore((s) => s.sshCandidates);
  const sshAvailable = useAppStore((s) => s.sshAvailable);
  const sshDiscoveryLoading = useAppStore((s) => s.sshDiscoveryLoading);
  const discoverSshHosts = useAppStore((s) => s.discoverSshHosts);
  const saveMachine = useAppStore((s) => s.saveMachine);
  const setDaemonTarget = useAppStore((s) => s.setDaemonTarget);

  const isDesktop = hasDesktopMachinesBridge();
  const isEditingExisting = Boolean(editingMachine && editingMachine.kind !== 'local');

  const [activeTab, setActiveTab] = useState<'ssh' | 'http'>('ssh');
  const [persistedMachineIds, setPersistedMachineIds] = useState<{
    ssh: string | null;
    http: string | null;
  }>({ ssh: null, http: null });
  const [sshTarget, setSshTarget] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [sshPort, setSshPort] = useState('');
  const [remotePort, setRemotePort] = useState(String(DEFAULT_DAEMON_PORT));
  const [httpUrl, setHttpUrl] = useState('');
  const [sshAuthToken, setSshAuthToken] = useState('');
  const [httpTokenDraft, setHttpTokenDraft] = useState<{ origin: string | null; value: string } | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [connectNow, setConnectNow] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [quickAddingAlias, setQuickAddingAlias] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<ModalErrorState | null>(null);

  const titleId = useId();
  const sshTargetInputRef = useRef<HTMLInputElement>(null);
  const httpUrlInputRef = useRef<HTMLInputElement>(null);

  const savedSshTargetSet = useMemo(() => {
    const set = new Set<string>();
    for (const machine of machines) {
      if (machine.kind === 'ssh') {
        set.add(machine.sshTarget.trim().toLowerCase());
      }
    }
    return set;
  }, [machines]);

  const savedHttpOrigin =
    editingMachine && editingMachine.kind === 'http'
      ? extractHttpOrigin(editingMachine.url)
      : null;
  const savedHttpToken =
    editingMachine && editingMachine.kind === 'http'
      ? (editingMachine.authToken ?? '')
      : '';
  const currentHttpOrigin = extractHttpOrigin(httpUrl);
  const isSameSavedHttpOrigin =
    savedHttpOrigin !== null && currentHttpOrigin === savedHttpOrigin;
  const effectiveHttpToken =
    httpTokenDraft && httpTokenDraft.origin === currentHttpOrigin
      ? httpTokenDraft.value
      : isSameSavedHttpOrigin
        ? savedHttpToken
        : '';

  useEffect(() => {
    if (!open) return;

    setErrorState(null);
    setSubmitting(false);
    setQuickAddingAlias(null);

    if (editingMachine && editingMachine.kind === 'ssh') {
      setActiveTab('ssh');
      setPersistedMachineIds({ ssh: editingMachine.id, http: null });
      setSshTarget(editingMachine.sshTarget);
      setDisplayName(editingMachine.name);
      setSshPort(editingMachine.sshPort ? String(editingMachine.sshPort) : '');
      setRemotePort(String(editingMachine.remotePort ?? DEFAULT_DAEMON_PORT));
      setHttpUrl('');
      setSshAuthToken(editingMachine.authToken ?? '');
      setHttpTokenDraft(null);
      setAdvancedOpen(
        Boolean(
          editingMachine.name !== editingMachine.sshTarget ||
            (editingMachine.sshPort && editingMachine.sshPort !== 22) ||
            editingMachine.remotePort !== DEFAULT_DAEMON_PORT ||
            editingMachine.authToken,
        ),
      );
      setConnectNow(false);
      return;
    }

    if (editingMachine && editingMachine.kind === 'http') {
      setActiveTab('http');
      setPersistedMachineIds({ ssh: null, http: editingMachine.id });
      setHttpUrl(editingMachine.url);
      setDisplayName(editingMachine.name);
      setSshAuthToken('');
      setHttpTokenDraft(null);
      setSshTarget('');
      setSshPort('');
      setRemotePort(String(DEFAULT_DAEMON_PORT));
      setAdvancedOpen(false);
      setConnectNow(false);
      return;
    }

    // Fresh create mode
    const defaultKind = isDesktop ? 'ssh' : 'http';
    setActiveTab(defaultKind);
    setPersistedMachineIds({ ssh: null, http: null });
    setSshTarget('');
    setDisplayName('');
    setSshPort('');
    setRemotePort(String(DEFAULT_DAEMON_PORT));
    setHttpUrl('');
    setSshAuthToken('');
    setHttpTokenDraft(null);
    setAdvancedOpen(false);
    setConnectNow(true);

    if (isDesktop) {
      void discoverSshHosts();
    }
  }, [open, editingMachine, isDesktop, discoverSshHosts]);

  const effectiveKind: 'ssh' | 'http' = isDesktop ? activeTab : 'http';
  const isBusy = submitting || quickAddingAlias !== null;

  const handleClose = () => {
    if (isBusy) return;
    closeAddMachineModal();
  };

  const handleQuickAddCandidate = async (candidate: SshConfigHostCandidate) => {
    if (isBusy || !isDesktop) return;
    setErrorState(null);
    setQuickAddingAlias(candidate.alias);
    try {
      const payload: SaveMachineInput = {
        kind: 'ssh',
        name: candidate.alias,
        sshTarget: candidate.alias,
        remotePort: DEFAULT_DAEMON_PORT,
      };
      const result = await saveMachine(payload, { connect: connectNow, silent: false });
      if (!result) return;

      if (!connectNow || result.connected) {
        closeAddMachineModal();
        return;
      }

      // Saved but connection failed: keep modal open and switch to updating this saved profile
      setPersistedMachineIds((prev) => ({ ...prev, ssh: result.machine.id }));
      setSshTarget(candidate.alias);
      setDisplayName(candidate.alias);
      setAdvancedOpen(true);
      const guidance = formatMachineErrorGuidance(
        t,
        result.runtime.errorCode,
        result.runtime.errorMessage,
      );
      setErrorState({
        code: result.runtime.errorCode,
        title: guidance.title,
        detail: guidance.detail,
      });
    } catch (err) {
      setErrorState({
        code: 'unknown',
        title: err instanceof Error ? err.message : t('machines.error.unknown'),
      });
    } finally {
      setQuickAddingAlias(null);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isBusy) return;
    setErrorState(null);

    if (!validateMachineNameClient(displayName)) {
      setErrorState({ title: t('machines.validation.nameInvalid') });
      return;
    }

    if (effectiveKind === 'ssh') {
      const targetCheck = validateSshTargetClient(sshTarget);
      if (!targetCheck.ok) {
        setErrorState({ title: t(targetCheck.key) });
        sshTargetInputRef.current?.focus();
        return;
      }

      let parsedSshPort: number | undefined;
      if (sshPort.trim()) {
        const port = validateMachinePortClient(sshPort);
        if (port === null) {
          setAdvancedOpen(true);
          setErrorState({ title: t('machines.validation.sshPortInvalid') });
          return;
        }
        parsedSshPort = port;
      }

      const parsedRemotePort = validateMachinePortClient(remotePort);
      if (parsedRemotePort === null) {
        setAdvancedOpen(true);
        setErrorState({ title: t('machines.validation.remotePortInvalid') });
        return;
      }

      const payload: SaveMachineInput = {
        ...(persistedMachineIds.ssh ? { id: persistedMachineIds.ssh } : {}),
        kind: 'ssh',
        name: displayName.trim() || targetCheck.value,
        sshTarget: targetCheck.value,
        ...(parsedSshPort !== undefined ? { sshPort: parsedSshPort } : {}),
        remotePort: parsedRemotePort,
        ...(sshAuthToken.trim() ? { authToken: sshAuthToken.trim() } : {}),
      };

      setSubmitting(true);
      try {
        const shouldConnect = !isEditingExisting && connectNow;
        const result = await saveMachine(payload, { connect: shouldConnect, silent: false });
        if (!result) return;

        if (shouldConnect && !result.connected) {
          setPersistedMachineIds((prev) => ({ ...prev, ssh: result.machine.id }));
          const guidance = formatMachineErrorGuidance(
            t,
            result.runtime.errorCode,
            result.runtime.errorMessage,
          );
          setErrorState({
            code: result.runtime.errorCode,
            title: guidance.title,
            detail: guidance.detail,
          });
          return;
        }

        if (
          isEditingExisting &&
          result.connectionAttempted &&
          result.runtime.machineId === result.machine.id &&
          result.runtime.status === 'error'
        ) {
          const guidance = formatMachineErrorGuidance(
            t,
            result.runtime.errorCode,
            result.runtime.errorMessage,
          );
          setErrorState({
            code: result.runtime.errorCode,
            title: guidance.title,
            detail: guidance.detail,
          });
          return;
        }

        closeAddMachineModal();
      } catch (err) {
        setErrorState({
          code: 'unknown',
          title: err instanceof Error ? err.message : t('machines.error.unknown'),
        });
      } finally {
        setSubmitting(false);
      }
      return;
    }

    // HTTP endpoint mode
    const normalizedUrl = validateHttpMachineUrlClient(httpUrl);
    if (!normalizedUrl) {
      setErrorState({ title: t('machines.validation.httpUrlInvalid') });
      httpUrlInputRef.current?.focus();
      return;
    }

    const submittedHttpToken = effectiveHttpToken.trim();
    setSubmitting(true);
    try {
      if (!isDesktop) {
        await setDaemonTarget(normalizedUrl, submittedHttpToken);
        closeAddMachineModal();
        return;
      }

      const payload: SaveMachineInput = {
        ...(persistedMachineIds.http ? { id: persistedMachineIds.http } : {}),
        kind: 'http',
        name: displayName.trim() || deriveHttpDisplayName(normalizedUrl),
        url: normalizedUrl,
        ...(submittedHttpToken ? { authToken: submittedHttpToken } : {}),
      };

      const shouldConnect = !isEditingExisting && connectNow;
      const result = await saveMachine(payload, { connect: shouldConnect, silent: false });
      if (!result) return;

      if (shouldConnect && !result.connected) {
        setPersistedMachineIds((prev) => ({ ...prev, http: result.machine.id }));
        const guidance = formatMachineErrorGuidance(
          t,
          result.runtime.errorCode,
          result.runtime.errorMessage,
        );
        setErrorState({
          code: result.runtime.errorCode,
          title: guidance.title,
          detail: guidance.detail,
        });
        return;
      }

      if (
        isEditingExisting &&
        result.connectionAttempted &&
        result.runtime.machineId === result.machine.id &&
        result.runtime.status === 'error'
      ) {
        const guidance = formatMachineErrorGuidance(
          t,
          result.runtime.errorCode,
          result.runtime.errorMessage,
        );
        setErrorState({
          code: result.runtime.errorCode,
          title: guidance.title,
          detail: guidance.detail,
        });
        return;
      }

      closeAddMachineModal();
    } catch (err) {
      setErrorState({
        code: 'unknown',
        title: err instanceof Error ? err.message : t('machines.error.unknown'),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle = isEditingExisting && editingMachine
    ? t('machines.modal.editTitle', { name: editingMachine.name })
    : t('machines.modal.addTitle');

  const submitLabel = submitting
    ? !isEditingExisting && connectNow
      ? t('machines.modal.connecting')
      : t('machines.modal.saving')
    : isEditingExisting
      ? t('machines.modal.saveChanges')
      : !isDesktop || connectNow
        ? t('machines.modal.saveAndConnect')
        : t('machines.modal.saveOnly');

  return (
    <ModalShell
      open={open}
      onClose={handleClose}
      closeDisabled={isBusy}
      initialFocusRef={effectiveKind === 'ssh' ? sshTargetInputRef : httpUrlInputRef}
      testId="add-machine-modal"
      ariaLabelledBy={titleId}
      ariaBusy={isBusy}
      panelClassName="flex max-h-[min(90dvh,calc(100dvh-2rem))] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
        <h2
          id={titleId}
          className="min-w-0 truncate text-sm font-semibold tracking-[-0.015em] text-[var(--text-primary)]"
        >
          {modalTitle}
        </h2>
        <button
          type="button"
          onClick={handleClose}
          disabled={isBusy}
          aria-label={t('machines.modal.closeAria')}
          className="focus-ring inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>

      {/* Body */}
      <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* Desktop create-mode protocol tabs */}
          {isDesktop && !isEditingExisting && (
            <div
              role="tablist"
              aria-label={modalTitle}
              className="grid grid-cols-2 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-1"
            >
              <button
                type="button"
                role="tab"
                data-testid="machine-tab-ssh"
                aria-selected={activeTab === 'ssh'}
                disabled={isBusy}
                onClick={() => {
                  setActiveTab('ssh');
                  setErrorState(null);
                }}
                className={`focus-ring-inset flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-md px-3 text-xs font-medium transition sm:min-h-8 ${
                  activeTab === 'ssh'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Server className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{t('machines.modal.tabSsh')}</span>
              </button>
              <button
                type="button"
                role="tab"
                data-testid="machine-tab-http"
                aria-selected={activeTab === 'http'}
                disabled={isBusy}
                onClick={() => {
                  setActiveTab('http');
                  setErrorState(null);
                }}
                className={`focus-ring-inset flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-md px-3 text-xs font-medium transition sm:min-h-8 ${
                  activeTab === 'http'
                    ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Globe className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{t('machines.modal.tabHttp')}</span>
              </button>
            </div>
          )}

          {effectiveKind === 'ssh' ? (
            <>
              <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                {t('machines.modal.sshIntro')}
              </p>

              {/* SSH Config Discovery Section (Create mode only) */}
              {!isEditingExisting && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-[var(--text-secondary)]">
                      {t('machines.modal.sshConfigHeading')}
                    </span>
                    <button
                      type="button"
                      data-testid="ssh-rescan-button"
                      aria-label={t('machines.modal.refreshSshAria')}
                      disabled={sshDiscoveryLoading || isBusy}
                      onClick={() => void discoverSshHosts()}
                      className="focus-ring inline-flex min-h-8 cursor-pointer items-center gap-1 rounded-md px-2 text-[0.6875rem] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`size-3 shrink-0 ${sshDiscoveryLoading ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      <span>{t('machines.modal.refreshSsh')}</span>
                    </button>
                  </div>

                  {!sshAvailable ? (
                    <div
                      data-testid="ssh-missing-callout"
                      className="rounded-lg border border-amber-500/30 bg-amber-500/8 p-3 text-xs text-amber-800 dark:text-amber-300"
                    >
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                        <div className="min-w-0 space-y-1">
                          <div className="font-medium">{t('machines.modal.sshMissingTitle')}</div>
                          <p className="text-[0.6875rem] leading-relaxed opacity-90">
                            {t('machines.modal.sshMissingDesc')}
                          </p>
                        </div>
                      </div>
                    </div>
                  ) : sshDiscoveryLoading && sshCandidates.length === 0 ? (
                    <div className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/60 px-3 py-2.5 text-xs text-[var(--text-muted)]">
                      <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                      <span>{t('machines.modal.sshScanning')}</span>
                    </div>
                  ) : sshCandidates.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-app)]/40 px-3 py-2.5 text-[0.6875rem] text-[var(--text-muted)]">
                      {t('machines.modal.sshConfigEmpty')}
                    </div>
                  ) : (
                    <div
                      data-testid="ssh-candidates-list"
                      className="max-h-40 divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/50"
                    >
                      {sshCandidates.map((candidate) => {
                        const alreadyAdded = savedSshTargetSet.has(
                          candidate.alias.trim().toLowerCase(),
                        );
                        const isQuickAdding = quickAddingAlias === candidate.alias;
                        const subtitle = formatSshCandidateSubtitle(candidate);
                        return (
                          <div
                            key={candidate.alias}
                            data-testid={`ssh-candidate-${candidate.alias}`}
                            className="flex items-center justify-between gap-2.5 px-3 py-2"
                          >
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              <Server
                                className="size-3.5 shrink-0 text-[var(--text-muted)]"
                                aria-hidden="true"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                                  {candidate.alias}
                                </div>
                                <div className="font-mono-code truncate text-[0.6875rem] text-[var(--text-faint)]">
                                  {subtitle}
                                </div>
                              </div>
                            </div>

                            {alreadyAdded ? (
                              <span
                                data-testid={`ssh-candidate-added-${candidate.alias}`}
                                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[0.6875rem] font-medium text-emerald-700 dark:text-emerald-300"
                              >
                                <Check className="size-3" aria-hidden="true" />
                                <span>{t('machines.addedBadge')}</span>
                              </span>
                            ) : (
                              <button
                                type="button"
                                data-testid={`ssh-candidate-add-${candidate.alias}`}
                                disabled={isBusy}
                                onClick={() => void handleQuickAddCandidate(candidate)}
                                className="focus-ring inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-7"
                              >
                                {isQuickAdding && (
                                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                                )}
                                <span>
                                  {isQuickAdding
                                    ? t('machines.modal.quickAdding')
                                    : t('machines.modal.quickAdd')}
                                </span>
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Manual SSH Entry */}
              <div className="space-y-3">
                {!isEditingExisting && (
                  <div className="text-xs font-medium text-[var(--text-secondary)]">
                    {t('machines.modal.manualHeading')}
                  </div>
                )}

                <div>
                  <label
                    htmlFor="machine-ssh-target"
                    className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                  >
                    {t('machines.modal.sshTargetLabel')}
                  </label>
                  <input
                    id="machine-ssh-target"
                    ref={sshTargetInputRef}
                    type="text"
                    data-testid="ssh-target-input"
                    value={sshTarget}
                    disabled={isBusy}
                    onChange={(e) => {
                      setSshTarget(e.target.value);
                      setErrorState(null);
                    }}
                    placeholder={t('machines.modal.sshTargetPlaceholder')}
                    autoComplete="off"
                    spellCheck={false}
                    className={INPUT_CLASS}
                  />
                  <p className="mt-1 text-[0.6875rem] text-[var(--text-faint)]">
                    {t('machines.modal.sshTargetHint')}
                  </p>
                </div>

                {/* Collapsible Advanced Options */}
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/40">
                  <button
                    type="button"
                    data-testid="ssh-advanced-toggle"
                    aria-expanded={advancedOpen}
                    onClick={() => setAdvancedOpen((prev) => !prev)}
                    className="focus-ring-inset flex min-h-10 w-full cursor-pointer items-center gap-1.5 px-3 py-2 text-left text-xs font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] sm:min-h-8"
                  >
                    <ChevronRight
                      className={`size-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
                        advancedOpen ? 'rotate-90' : ''
                      }`}
                      aria-hidden="true"
                    />
                    <span>{t('machines.modal.advancedToggle')}</span>
                  </button>

                  {advancedOpen && (
                    <div
                      data-testid="ssh-advanced-panel"
                      className="space-y-3 border-t border-[var(--border-subtle)] px-3 py-3"
                    >
                      <div>
                        <label
                          htmlFor="machine-display-name"
                          className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                        >
                          {t('machines.modal.displayNameLabel')}
                        </label>
                        <input
                          id="machine-display-name"
                          type="text"
                          data-testid="machine-name-input"
                          value={displayName}
                          disabled={isBusy}
                          onChange={(e) => {
                            setDisplayName(e.target.value);
                            setErrorState(null);
                          }}
                          placeholder={t('machines.modal.displayNamePlaceholder')}
                          className={TEXT_INPUT_CLASS}
                        />
                      </div>

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div>
                          <label
                            htmlFor="machine-ssh-port"
                            className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                          >
                            {t('machines.modal.sshPortLabel')}
                          </label>
                          <input
                            id="machine-ssh-port"
                            type="text"
                            inputMode="numeric"
                            data-testid="ssh-port-input"
                            value={sshPort}
                            disabled={isBusy}
                            onChange={(e) => {
                              setSshPort(e.target.value);
                              setErrorState(null);
                            }}
                            placeholder={t('machines.modal.sshPortPlaceholder')}
                            className={INPUT_CLASS}
                          />
                        </div>

                        <div>
                          <label
                            htmlFor="machine-remote-port"
                            className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                          >
                            {t('machines.modal.remotePortLabel')}
                          </label>
                          <input
                            id="machine-remote-port"
                            type="text"
                            inputMode="numeric"
                            data-testid="ssh-remote-port-input"
                            value={remotePort}
                            disabled={isBusy}
                            onChange={(e) => {
                              setRemotePort(e.target.value);
                              setErrorState(null);
                            }}
                            placeholder={t('machines.modal.remotePortPlaceholder')}
                            className={INPUT_CLASS}
                          />
                        </div>
                      </div>

                      <div>
                        <label
                          htmlFor="machine-auth-token"
                          className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                        >
                          {t('machines.modal.authTokenLabel')}
                        </label>
                        <input
                          id="machine-auth-token"
                          type="password"
                          data-testid="machine-token-input"
                          value={sshAuthToken}
                          disabled={isBusy}
                          onChange={(e) => {
                            setSshAuthToken(e.target.value);
                            setErrorState(null);
                          }}
                          placeholder={t('machines.modal.authTokenPlaceholder')}
                          autoComplete="off"
                          className={INPUT_CLASS}
                        />
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </>
          ) : (
            /* Custom HTTP Endpoint Form */
            <div className="space-y-3">
              <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                {t('machines.modal.httpIntro')}
              </p>

              <div>
                <label
                  htmlFor="machine-http-url"
                  className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                >
                  {t('machines.modal.httpUrlLabel')}
                </label>
                <input
                  id="machine-http-url"
                  ref={httpUrlInputRef}
                  type="url"
                  data-testid="http-url-input"
                  value={httpUrl}
                  disabled={isBusy}
                  onChange={(e) => {
                    setHttpUrl(e.target.value);
                    setErrorState(null);
                  }}
                  placeholder={t('machines.modal.httpUrlPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                  className={INPUT_CLASS}
                />
              </div>

              {isDesktop && (
                <div>
                  <label
                    htmlFor="machine-http-name"
                    className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                  >
                    {t('machines.modal.displayNameLabel')}
                  </label>
                  <input
                    id="machine-http-name"
                    type="text"
                    data-testid="machine-name-input"
                    value={displayName}
                    disabled={isBusy}
                    onChange={(e) => {
                      setDisplayName(e.target.value);
                      setErrorState(null);
                    }}
                    placeholder={t('machines.modal.displayNamePlaceholder')}
                    className={TEXT_INPUT_CLASS}
                  />
                </div>
              )}

              <div>
                <label
                  htmlFor="machine-http-token"
                  className="mb-1 block text-xs font-medium text-[var(--text-secondary)]"
                >
                  {t('machines.modal.authTokenLabel')}
                </label>
                <input
                  id="machine-http-token"
                  type="password"
                  data-testid="machine-token-input"
                  value={effectiveHttpToken}
                  disabled={isBusy}
                  onChange={(e) => {
                    setHttpTokenDraft({ origin: currentHttpOrigin, value: e.target.value });
                    setErrorState(null);
                  }}
                  placeholder={t('machines.modal.authTokenPlaceholder')}
                  autoComplete="off"
                  className={INPUT_CLASS}
                />
                {!isSameSavedHttpOrigin && savedHttpOrigin && currentHttpOrigin && savedHttpToken && (
                  <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                    {t('settings.daemon.newHostToken')}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Graded Connection / Validation Error */}
          {errorState && (
            <div
              role="alert"
              data-testid="add-machine-error"
              data-error-code={errorState.code ?? ''}
              className="rounded-lg border border-rose-500/30 bg-rose-500/8 p-3 text-xs text-rose-700 dark:text-rose-300"
            >
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <div className="min-w-0 space-y-1">
                  <div className="font-medium [overflow-wrap:anywhere]">{errorState.title}</div>
                  {errorState.detail && errorState.detail !== errorState.title && (
                    <div className="font-mono-code text-[0.6875rem] opacity-85 [overflow-wrap:anywhere]">
                      {errorState.detail}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3">
          {isDesktop && !isEditingExisting ? (
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
              <input
                type="checkbox"
                data-testid="connect-now-checkbox"
                checked={connectNow}
                disabled={isBusy}
                onChange={(e) => setConnectNow(e.target.checked)}
                className="size-3.5 rounded border-[var(--border-default)] accent-[var(--accent)]"
              />
              <span>{t('machines.modal.connectNowCheckbox')}</span>
            </label>
          ) : (
            <span />
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleClose}
              disabled={isBusy}
              className="focus-ring inline-flex min-h-11 cursor-pointer items-center justify-center rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              data-testid="save-machine-submit"
              disabled={isBusy}
              className="focus-ring inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-transparent bg-[var(--accent)] px-4 text-xs font-medium text-white shadow-[var(--shadow-accent-btn)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50 forced-colors:border-[ButtonText] sm:min-h-8"
            >
              {submitting && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
              <span>{submitLabel}</span>
            </button>
          </div>
        </div>
      </form>
    </ModalShell>
  );
}
