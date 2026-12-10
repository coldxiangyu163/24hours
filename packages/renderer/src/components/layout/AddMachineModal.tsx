import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Check, ChevronRight, Globe, Loader2, RefreshCw, Server } from 'lucide-react';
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
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/dialog';
import { Field } from '../ui/field';
import { Input } from '../ui/input';
import { Notice } from '../ui/notice';
import { SectionLabel } from '../ui/page-header';
import { SegmentedControl } from '../ui/segmented-control';
import { Spinner } from '../ui/spinner';
import { NumberInput } from '../ui/stepper';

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

  const baseId = useId();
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

  const tabId = (kind: 'ssh' | 'http') => `${baseId}-tab-${kind}`;
  const panelId = `${baseId}-panel`;
  const showTabs = isDesktop && !isEditingExisting;

  return (
    <Dialog
      open={open}
      onClose={handleClose}
      closeDisabled={isBusy}
      initialFocusRef={effectiveKind === 'ssh' ? sshTargetInputRef : httpUrlInputRef}
      testId="add-machine-modal"
      ariaBusy={isBusy}
    >
      <DialogHeader>{modalTitle}</DialogHeader>

      <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
        <DialogBody>
          {/* Desktop create-mode protocol tabs */}
          {showTabs && (
            <SegmentedControl
              kind="tabs"
              size="lg"
              aria-label={modalTitle}
              value={activeTab}
              disabled={isBusy}
              onChange={(next) => {
                setActiveTab(next);
                setErrorState(null);
              }}
              options={[
                { value: 'ssh', label: t('machines.modal.tabSsh'), icon: <Server aria-hidden="true" />, id: tabId('ssh'), controls: panelId },
                { value: 'http', label: t('machines.modal.tabHttp'), icon: <Globe aria-hidden="true" />, id: tabId('http'), controls: panelId },
              ]}
            />
          )}

          <div
            id={panelId}
            role={showTabs ? 'tabpanel' : undefined}
            aria-labelledby={showTabs ? tabId(effectiveKind) : undefined}
            className="flex flex-col gap-4"
          >
          {effectiveKind === 'ssh' ? (
            <>
              <p className="text-12 text-[var(--text-muted)]">{t('machines.modal.sshIntro')}</p>

              {/* SSH Config Discovery Section (Create mode only) */}
              {!isEditingExisting && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <SectionLabel as="h3">{t('machines.modal.sshConfigHeading')}</SectionLabel>
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="ssh-rescan-button"
                      aria-label={t('machines.modal.refreshSshAria')}
                      disabled={sshDiscoveryLoading || isBusy}
                      onClick={() => void discoverSshHosts()}
                    >
                      <RefreshCw
                        className={sshDiscoveryLoading ? 'animate-spin' : undefined}
                        aria-hidden="true"
                      />
                      <span>{t('machines.modal.refreshSsh')}</span>
                    </Button>
                  </div>

                  {!sshAvailable ? (
                    <Notice data-testid="ssh-missing-callout" tone="warn" title={t('machines.modal.sshMissingTitle')}>
                      <p>{t('machines.modal.sshMissingDesc')}</p>
                    </Notice>
                  ) : sshDiscoveryLoading && sshCandidates.length === 0 ? (
                    <div className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] px-3 py-2.5 text-12 text-[var(--text-muted)]">
                      <Spinner label={t('machines.modal.sshScanning')} />
                      <span aria-hidden="true">{t('machines.modal.sshScanning')}</span>
                    </div>
                  ) : sshCandidates.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-2.5 text-12 text-[var(--text-muted)]">
                      {t('machines.modal.sshConfigEmpty')}
                    </p>
                  ) : (
                    <div
                      data-testid="ssh-candidates-list"
                      className="max-h-40 divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-lg border border-[var(--border-subtle)]"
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
                                <div className="truncate text-13 font-medium text-[var(--text-primary)]">
                                  {candidate.alias}
                                </div>
                                <div className="font-mono-code truncate text-12 text-[var(--text-faint)]">
                                  {subtitle}
                                </div>
                              </div>
                            </div>

                            {alreadyAdded ? (
                              <Badge tone="ok" data-testid={`ssh-candidate-added-${candidate.alias}`}>
                                <Check aria-hidden="true" />
                                <span>{t('machines.addedBadge')}</span>
                              </Badge>
                            ) : (
                              <Button
                                variant="secondary"
                                size="sm"
                                data-testid={`ssh-candidate-add-${candidate.alias}`}
                                disabled={isBusy}
                                onClick={() => void handleQuickAddCandidate(candidate)}
                              >
                                {isQuickAdding && (
                                  <Loader2 className="animate-spin" aria-hidden="true" />
                                )}
                                <span>
                                  {isQuickAdding
                                    ? t('machines.modal.quickAdding')
                                    : t('machines.modal.quickAdd')}
                                </span>
                              </Button>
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
                {!isEditingExisting && <SectionLabel as="h3">{t('machines.modal.manualHeading')}</SectionLabel>}

                <Field id="machine-ssh-target" label={t('machines.modal.sshTargetLabel')} description={t('machines.modal.sshTargetHint')}>
                  <Input
                    ref={sshTargetInputRef}
                    size="lg"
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
                    className="font-mono-code"
                  />
                </Field>

                {/* Collapsible Advanced Options */}
                <div className="rounded-lg border border-[var(--border-subtle)]">
                  <button
                    type="button"
                    data-testid="ssh-advanced-toggle"
                    aria-expanded={advancedOpen}
                    onClick={() => setAdvancedOpen((prev) => !prev)}
                    className="focus-ring-inset flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-left text-13 font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] pointer-coarse:min-h-11"
                  >
                    <ChevronRight
                      className={`size-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ease-[var(--ease)] ${
                        advancedOpen ? 'rotate-90' : ''
                      }`}
                      aria-hidden="true"
                    />
                    <span>{t('machines.modal.advancedToggle')}</span>
                  </button>

                  {advancedOpen && (
                    <div
                      data-testid="ssh-advanced-panel"
                      className="space-y-4 border-t border-[var(--border-subtle)] px-3 py-3"
                    >
                      <Field id="machine-display-name" label={t('machines.modal.displayNameLabel')}>
                        <Input
                          size="lg"
                          type="text"
                          data-testid="machine-name-input"
                          value={displayName}
                          disabled={isBusy}
                          onChange={(e) => {
                            setDisplayName(e.target.value);
                            setErrorState(null);
                          }}
                          placeholder={t('machines.modal.displayNamePlaceholder')}
                        />
                      </Field>

                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                        <Field id="machine-ssh-port" label={t('machines.modal.sshPortLabel')}>
                          <NumberInput
                            size="lg"
                            min={1}
                            max={65535}
                            data-testid="ssh-port-input"
                            value={sshPort}
                            disabled={isBusy}
                            onChange={(e) => {
                              setSshPort(e.target.value);
                              setErrorState(null);
                            }}
                            placeholder={t('machines.modal.sshPortPlaceholder')}
                          />
                        </Field>

                        <Field id="machine-remote-port" label={t('machines.modal.remotePortLabel')}>
                          <NumberInput
                            size="lg"
                            min={1}
                            max={65535}
                            data-testid="ssh-remote-port-input"
                            value={remotePort}
                            disabled={isBusy}
                            onChange={(e) => {
                              setRemotePort(e.target.value);
                              setErrorState(null);
                            }}
                            placeholder={t('machines.modal.remotePortPlaceholder')}
                          />
                        </Field>
                      </div>

                      <Field id="machine-auth-token" label={t('machines.modal.authTokenLabel')}>
                        <Input
                          size="lg"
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
                          className="font-mono-code"
                        />
                      </Field>
                    </div>
                  )}
                </div>
              </div>
            </>
          ) : (
            /* Custom HTTP Endpoint Form */
            <>
              <p className="text-12 text-[var(--text-muted)]">{t('machines.modal.httpIntro')}</p>

              <Field id="machine-http-url" label={t('machines.modal.httpUrlLabel')}>
                <Input
                  ref={httpUrlInputRef}
                  size="lg"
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
                  className="font-mono-code"
                />
              </Field>

              {isDesktop && (
                <Field id="machine-http-name" label={t('machines.modal.displayNameLabel')}>
                  <Input
                    size="lg"
                    type="text"
                    data-testid="machine-name-input"
                    value={displayName}
                    disabled={isBusy}
                    onChange={(e) => {
                      setDisplayName(e.target.value);
                      setErrorState(null);
                    }}
                    placeholder={t('machines.modal.displayNamePlaceholder')}
                  />
                </Field>
              )}

              <Field
                id="machine-http-token"
                label={t('machines.modal.authTokenLabel')}
                description={
                  !isSameSavedHttpOrigin && savedHttpOrigin && currentHttpOrigin && savedHttpToken
                    ? t('settings.daemon.newHostToken')
                    : undefined
                }
              >
                <Input
                  size="lg"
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
                  className="font-mono-code"
                />
              </Field>
            </>
          )}
          </div>

          {/* Graded Connection / Validation Error */}
          {errorState && (
            <Notice
              tone="danger"
              data-testid="add-machine-error"
              data-error-code={errorState.code ?? ''}
              title={<span className="[overflow-wrap:anywhere]">{errorState.title}</span>}
            >
              {errorState.detail && errorState.detail !== errorState.title && (
                <p className="font-mono-code mt-0.5 [overflow-wrap:anywhere]">{errorState.detail}</p>
              )}
            </Notice>
          )}
        </DialogBody>

        <DialogFooter
          hint={
            isDesktop && !isEditingExisting ? (
              <Checkbox
                data-testid="connect-now-checkbox"
                checked={connectNow}
                disabled={isBusy}
                onChange={(e) => setConnectNow(e.target.checked)}
              >
                {t('machines.modal.connectNowCheckbox')}
              </Checkbox>
            ) : undefined
          }
        >
          <Button variant="secondary" size="lg" onClick={handleClose} disabled={isBusy}>
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="tinted"
            size="lg"
            data-testid="save-machine-submit"
            disabled={isBusy}
          >
            {submitting && <Loader2 className="animate-spin" aria-hidden="true" />}
            <span>{submitLabel}</span>
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
