import { useId, useRef, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  Check,
  ChevronRight,
  Copy,
  Globe,
  Info,
  Loader2,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Trash2,
} from 'lucide-react';
import { DEFAULT_DAEMON_URL, type DaemonHealth } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import {
  DEFAULT_LOCAL_MACHINE,
  LOCAL_MACHINE_ID,
  formatMachineErrorGuidance,
  getMachineDisplayName,
  getMachineStatusDotClass,
  getMachineStatusLabel,
  getMachineTargetSummary,
  hasDesktopMachinesBridge,
  isRemoteEnvOverrideSession,
  resolveEffectiveActiveMachine,
  resolveEffectiveMachineStatus,
} from '../../utils/machines';
import type { MachineKind, MachineProfile } from '../../vite-env';
import { CopyButton, useCopyFeedback } from '../common/CopyButton';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { useSettingsDraftGuard } from './useSettingsDraftGuard';
import { settingsToolbarClass, settingsToolbarEndClass } from './settingsStyles';

const LAN_DAEMON_COMMAND =
  'TWENTYFOUR_HOST=0.0.0.0 TWENTYFOUR_AUTH_TOKEN=<secret> node packages/daemon/dist/index.js';

const INPUT_CLASS =
  'font-mono-code w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition focus:border-[var(--accent-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-fg)]/20';

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(rawUrl.trim());
  }
}

function parseDaemonUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (!/^https?:\/\//i.test(value.trim()) || url.username || url.password || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

function formatUptime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function MachineKindIcon({ kind, className }: { kind: MachineKind; className?: string }) {
  switch (kind) {
    case 'ssh':
      return <Server className={className} strokeWidth={1.6} aria-hidden="true" />;
    case 'http':
      return <Globe className={className} strokeWidth={1.6} aria-hidden="true" />;
    default:
      return <Monitor className={className} strokeWidth={1.6} aria-hidden="true" />;
  }
}

function LoopbackDisclosure({ daemonUrl }: { daemonUrl: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);

  return (
    <div data-testid="localhost-remote-callout" className="px-4 py-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50"
      >
        <Info className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        <span>{t('settings.daemon.loopbackToggle')}</span>
        <ChevronRight
          className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
            open ? 'rotate-90' : ''
          }`}
        />
      </button>

      {open && (
        <div className="mt-2.5 space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3">
          <p className="text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
            {t('settings.daemon.loopbackDesc', { url: daemonUrl })}
          </p>
          <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
            <code className="font-mono-code min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-[0.6875rem] text-[var(--text-primary)]">
              {LAN_DAEMON_COMMAND}
            </code>
            <CopyButton
              text={LAN_DAEMON_COMMAND}
              label={t('settings.daemon.copy')}
              copiedLabel={t('settings.daemon.copied')}
              size="xs"
              variant="secondary"
            />
          </div>
        </div>
      )}
    </div>
  );
}

function RuntimeDiagnosticsCard({ health }: { health: DaemonHealth | null }) {
  const { t } = useI18n();
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const diagnosticsPanelId = useId();

  if (!health) return null;

  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <button
        type="button"
        data-testid="daemon-diagnostics-toggle"
        aria-expanded={diagnosticsOpen}
        aria-controls={diagnosticsPanelId}
        onClick={() => setDiagnosticsOpen((prev) => !prev)}
        className={`focus-ring-inset flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-3 text-left text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)]/60 hover:text-[var(--text-primary)] ${
          diagnosticsOpen ? 'rounded-t-xl' : 'rounded-xl'
        }`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <ChevronRight
            aria-hidden="true"
            className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
              diagnosticsOpen ? 'rotate-90' : ''
            }`}
          />
          <span>{t('settings.daemon.diagnosticsCardTitle')}</span>
        </span>
        {health.ptyReady === false && (
          <span
            data-testid="daemon-diagnostics-pty-status"
            className="font-mono-code shrink-0 rounded border border-rose-500/30 bg-rose-500/10 px-1.5 py-0.5 text-[0.65625rem] font-medium text-rose-600 dark:text-rose-400"
          >
            {t('settings.daemon.ptyOff')}
          </span>
        )}
      </button>

      {diagnosticsOpen && (
        <div
          id={diagnosticsPanelId}
          data-testid="daemon-diagnostics-panel"
          className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-[var(--border-subtle)] px-4 py-3.5 text-xs @[31rem]:grid-cols-4"
        >
          <div className="min-w-0">
            <div className="text-[0.6875rem] text-[var(--text-muted)]">
              {t('settings.daemon.diagPlatform')}
            </div>
            <div className="font-mono-code tabular-nums mt-0.5 font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
              {health.platform} · {health.nodeVersion}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-[0.6875rem] text-[var(--text-muted)]">
              {t('settings.daemon.diagStoragePty')}
            </div>
            <div className="font-mono-code tabular-nums mt-0.5 font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
              {health.sqliteDriver} ·{' '}
              {health.ptyReady ? t('settings.daemon.ptyReady') : t('settings.daemon.ptyOff')}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-[0.6875rem] text-[var(--text-muted)]">
              {t('settings.daemon.diagPidUptime')}
            </div>
            <div className="font-mono-code tabular-nums mt-0.5 font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
              #{health.pid} · {formatUptime(health.uptimeSeconds)}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-[0.6875rem] text-[var(--text-muted)]">
              {t('settings.daemon.diagClient')}
            </div>
            <div className="font-mono-code mt-0.5 font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
              {t(
                typeof window !== 'undefined' && window.twentyFourHours?.isElectron
                  ? 'settings.daemon.clientElectron'
                  : 'settings.daemon.clientBrowser',
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function DesktopMachinesSection() {
  const { t } = useI18n();
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const daemonInfo = useAppStore((s) => s.daemonInfo);
  const health = useAppStore((s) => s.health);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const machines = useAppStore((s) => s.machines);
  const activeMachineId = useAppStore((s) => s.activeMachineId);
  const machineRuntime = useAppStore((s) => s.machineRuntime);
  const machineSwitching = useAppStore((s) => s.machineSwitching);
  const openAddMachineModal = useAppStore((s) => s.openAddMachineModal);
  const selectMachine = useAppStore((s) => s.selectMachine);
  const reconnectMachine = useAppStore((s) => s.reconnectMachine);
  const removeMachine = useAppStore((s) => s.removeMachine);
  const pushToast = useAppStore((s) => s.pushToast);

  const [pendingRemove, setPendingRemove] = useState<MachineProfile | null>(null);
  const [removing, setRemoving] = useState(false);
  const baseCopy = useCopyFeedback(2000);

  const machineList = machines.length > 0 ? machines : [DEFAULT_LOCAL_MACHINE];
  const remoteEnvOverride = isRemoteEnvOverrideSession(
    activeMachineId,
    daemonInfo,
    true,
    machineRuntime,
  );
  const activeMachine = resolveEffectiveActiveMachine({
    machines: machineList,
    activeMachineId,
    daemonInfo,
    daemonUrl,
    isDesktop: true,
    machineRuntime,
  });
  const activeDisplayName = getMachineDisplayName(activeMachine, t, true);

  const { status: effectiveStatus, reconnectAttempt } = resolveEffectiveMachineStatus({
    isDesktop: true,
    activeMachineId,
    machineRuntime,
    machineSwitching,
    health,
    wsStatus,
  });

  const statusLabel = getMachineStatusLabel(effectiveStatus, reconnectAttempt, t);
  const dotClass = getMachineStatusDotClass(effectiveStatus);
  const apiEndpointUrl = daemonUrl || machineRuntime.resolvedUrl || '';
  const isLocalLoopback =
    activeMachine.kind === 'local' &&
    !remoteEnvOverride &&
    daemonInfo?.mode !== 'remote' &&
    Boolean(apiEndpointUrl) &&
    isLoopbackUrl(apiEndpointUrl);

  const hasRuntimeError =
    effectiveStatus === 'error' &&
    (machineRuntime.machineId === activeMachineId || Boolean(machineRuntime.envOverride)) &&
    Boolean(machineRuntime.errorCode || machineRuntime.errorMessage);
  const errorGuidance = hasRuntimeError
    ? formatMachineErrorGuidance(t, machineRuntime.errorCode, machineRuntime.errorMessage)
    : null;

  const showRecoveryActions =
    effectiveStatus === 'error' || effectiveStatus === 'reconnecting';

  const handleCopyEndpoint = async () => {
    if (!apiEndpointUrl) return;
    const ok = await baseCopy.copy(apiEndpointUrl);
    if (!ok) {
      pushToast({
        title: t('settings.daemon.copyFailed'),
        description: apiEndpointUrl,
        tone: 'error',
      });
    }
  };

  const handleConfirmRemove = async () => {
    if (!pendingRemove || removing) return;
    setRemoving(true);
    try {
      await removeMachine(pendingRemove.id);
      setPendingRemove(null);
    } finally {
      setRemoving(false);
    }
  };

  return (
    <section
      id="settings-daemon"
      data-testid="daemon-connection-section"
      className="@container space-y-5"
    >
      {/* Header */}
      <div className="min-w-0">
        <h3 className="text-base font-semibold leading-6 tracking-[-0.02em] text-[var(--text-primary)]">
          {t('settings.tab.daemon')}
        </h3>
        <p className="mt-1 text-xs text-[var(--text-muted)]">
          {t('machines.sectionSubtitle')}
        </p>
      </div>

      <div className={settingsToolbarClass}>
        <div className={settingsToolbarEndClass}>
          <span
            data-testid="daemon-connection-status"
            role="status"
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium"
          >
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
            <span
              className={
                effectiveStatus === 'connected'
                  ? 'text-[var(--text-secondary)]'
                  : effectiveStatus === 'error'
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-amber-600 dark:text-amber-400'
              }
            >
              {statusLabel}
            </span>
          </span>

          <button
            type="button"
            data-testid="add-machine-button"
            onClick={() => openAddMachineModal(null)}
            className="focus-ring inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-transparent bg-[var(--accent)] px-3 text-xs font-medium text-white shadow-[var(--shadow-accent-btn)] transition hover:brightness-110 forced-colors:border-[ButtonText] sm:min-h-7"
          >
            <Plus className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{t('machines.addRemote')}</span>
          </button>
        </div>
      </div>

      {/* Card 1: Active Machine Status & Resolved API Endpoint */}
      <div className="space-y-2">
        <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
          {t('machines.activeCardTitle')}
        </h4>
        <div
          data-testid="active-machine-card"
          className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
            <div className="flex min-w-0 flex-[1_1_13rem] items-center gap-2.5">
              <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]">
                <MachineKindIcon kind={activeMachine.kind} className="size-4" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                    {activeDisplayName}
                  </span>
                  {activeMachine.kind !== 'local' && (
                    <span className="font-mono-code shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-muted)]">
                      {t(`machines.kind.${activeMachine.kind}`)}
                    </span>
                  )}
                </div>
                <div className="font-mono-code mt-0.5 truncate text-[0.6875rem] text-[var(--text-muted)]">
                  {getMachineTargetSummary(activeMachine, t)}
                </div>
              </div>
            </div>

            {showRecoveryActions && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="machine-reconnect-button"
                  disabled={machineSwitching}
                  onClick={() => void reconnectMachine()}
                  className="focus-ring inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-7"
                >
                  {machineSwitching ? (
                    <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                  )}
                  <span>{t('machines.reconnectNow')}</span>
                </button>
                {activeMachine.kind !== 'local' && !remoteEnvOverride && (
                  <button
                    type="button"
                    data-testid="machine-switch-local-button"
                    disabled={machineSwitching}
                    onClick={() => void selectMachine(LOCAL_MACHINE_ID)}
                    className="focus-ring inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-7"
                  >
                    <Monitor className="size-3.5" aria-hidden="true" />
                    <span>{t('machines.switchToLocal')}</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {errorGuidance && (
            <div
              role="alert"
              data-testid="active-machine-error"
              data-error-code={machineRuntime.errorCode ?? ''}
              className="bg-rose-500/6 px-4 py-3 text-xs text-rose-700 dark:text-rose-300"
            >
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <div className="min-w-0 space-y-0.5">
                  <div className="font-medium [overflow-wrap:anywhere]">{errorGuidance.title}</div>
                  {errorGuidance.detail && errorGuidance.detail !== errorGuidance.title && (
                    <div className="font-mono-code text-[0.6875rem] opacity-85 [overflow-wrap:anywhere]">
                      {errorGuidance.detail}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {apiEndpointUrl && (
            <div className="px-4 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-[1_1_13rem]">
                  <div className="text-[0.6875rem] font-medium text-[var(--text-muted)]">
                    {t('settings.daemon.apiEndpoint')}
                  </div>
                  <code className="font-mono-code mt-0.5 block text-xs [overflow-wrap:anywhere] text-[var(--text-primary)]">
                    {apiEndpointUrl}
                  </code>
                </div>

                <button
                  type="button"
                  data-testid="copy-base-url"
                  data-copied={baseCopy.copied ? 'true' : 'false'}
                  onClick={() => void handleCopyEndpoint()}
                  className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 ${
                    baseCopy.copied
                      ? 'border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      : 'border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  {baseCopy.copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {baseCopy.copied ? t('settings.daemon.copied') : t('settings.daemon.copyBaseUrl')}
                  </span>
                </button>
              </div>
            </div>
          )}

          {isLocalLoopback && <LoopbackDisclosure daemonUrl={apiEndpointUrl} />}
        </div>
      </div>

      {/* Card 2: Saved Machines List */}
      <div className="space-y-2">
        <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
          {t('machines.savedListTitle')}
        </h4>
        <div
          data-testid="saved-machines-card"
          className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
        >
          {machineList.map((machine) => {
            const isActive = !remoteEnvOverride && machine.id === activeMachine.id;
            const name = getMachineDisplayName(machine, t, true);
            const isLocalSlot = machine.id === LOCAL_MACHINE_ID || machine.kind === 'local';
            return (
              <div
                key={machine.id}
                data-testid={`saved-machine-row-${machine.id}`}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="flex min-w-0 flex-[1_1_13rem] items-center gap-2.5">
                  <MachineKindIcon
                    kind={machine.kind}
                    className={`size-4 shrink-0 ${
                      isActive ? 'text-[var(--accent-fg)]' : 'text-[var(--text-muted)]'
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                        {name}
                      </span>
                      {machine.kind !== 'local' && (
                        <span className="font-mono-code shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.625rem] font-medium text-[var(--text-muted)]">
                          {t(`machines.kind.${machine.kind}`)}
                        </span>
                      )}
                      {isActive && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[0.625rem] font-medium text-[var(--accent-fg)]">
                          <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
                          <span>{t('machines.activeBadge')}</span>
                        </span>
                      )}
                    </div>
                    <div className="font-mono-code mt-0.5 truncate text-[0.6875rem] text-[var(--text-faint)]">
                      {getMachineTargetSummary(machine, t)}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {!isActive && (
                    <button
                      type="button"
                      data-testid={`machine-connect-${machine.id}`}
                      disabled={machineSwitching}
                      onClick={() => void selectMachine(machine.id)}
                      className="focus-ring inline-flex min-h-9 cursor-pointer items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-7"
                    >
                      {t('machines.connectAction')}
                    </button>
                  )}

                  {!isLocalSlot && (
                    <>
                      <button
                        type="button"
                        data-testid={`machine-edit-${machine.id}`}
                        aria-label={t('machines.editMachineAria', { name })}
                        title={t('machines.editAction')}
                        disabled={machineSwitching}
                        onClick={() => openAddMachineModal(machine)}
                        className="focus-ring inline-flex min-h-9 min-w-9 cursor-pointer items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-muted)] transition hover:border-[var(--border-default)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-7 sm:min-w-7"
                      >
                        <Pencil className="size-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        data-testid={`machine-remove-${machine.id}`}
                        aria-label={t('machines.removeMachineAria', { name })}
                        title={t('machines.removeAction')}
                        disabled={machineSwitching}
                        onClick={() => setPendingRemove(machine)}
                        className="focus-ring inline-flex min-h-9 min-w-9 cursor-pointer items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-muted)] transition hover:border-rose-500/35 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-7 sm:min-w-7"
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}

          {machineList.length <= 1 && (
            <div className="px-4 py-3 text-[0.6875rem] text-[var(--text-muted)]">
              {t('machines.savedEmptyHint')}
            </div>
          )}
        </div>
      </div>

      {/* Card 3: Default-Collapsed Daemon Runtime Diagnostics */}
      <RuntimeDiagnosticsCard health={health} />

      <ConfirmDialog
        open={Boolean(pendingRemove)}
        title={t('machines.deleteDialogTitle')}
        description={
          pendingRemove
            ? pendingRemove.id === activeMachineId
              ? t('machines.deleteDialogDescActive', { name: pendingRemove.name })
              : t('machines.deleteDialogDesc', { name: pendingRemove.name })
            : ''
        }
        confirmLabel={t('machines.deleteConfirm')}
        cancelLabel={t('common.cancel')}
        destructive
        busy={removing}
        onConfirm={() => void handleConfirmRemove()}
        onCancel={() => {
          if (!removing) setPendingRemove(null);
        }}
      />
    </section>
  );
}

function BrowserEndpointSection() {
  const { t } = useI18n();
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const authToken = useAppStore((s) => s.authToken);
  const health = useAppStore((s) => s.health);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const setDaemonTarget = useAppStore((s) => s.setDaemonTarget);
  const pushToast = useAppStore((s) => s.pushToast);

  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [tokenDraft, setTokenDraft] = useState<{ origin: string | null; value: string } | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const connectingRef = useRef(false);
  const urlInput = urlDraft ?? daemonUrl;
  const target = parseDaemonUrl(urlInput);
  const current = parseDaemonUrl(daemonUrl);
  const origin = target?.origin ?? null;
  const sameOrigin = origin !== null && origin === current?.origin;
  const tokenInput = tokenDraft && tokenDraft.origin === origin ? tokenDraft.value : sameOrigin ? authToken : '';
  const changed =
    (target?.href ?? urlInput.trim()).replace(/\/+$/, '') !==
      (current?.href ?? daemonUrl).replace(/\/+$/, '') || tokenInput.trim() !== authToken;
  const [switching, setSwitching] = useState(false);

  const baseCopy = useCopyFeedback(2000);

  const resetDraft = () => {
    setUrlDraft(null);
    setTokenDraft(null);
    setConnectError(null);
  };
  useSettingsDraftGuard(changed && !switching, resetDraft);

  const apiEndpointUrl = daemonUrl;
  const isLoopback = isLoopbackUrl(daemonUrl);
  const isOnline = Boolean(health?.ok);
  const isWsLive = wsStatus === 'connected';
  const alreadyConnected = !changed && isOnline && isWsLive;

  const handleCopyEndpoint = async () => {
    const ok = await baseCopy.copy(apiEndpointUrl);
    if (!ok) {
      pushToast({
        title: t('settings.daemon.copyFailed'),
        description: apiEndpointUrl,
        tone: 'error',
      });
    }
  };

  const handleConnect = async (e: FormEvent) => {
    e.preventDefault();
    if (connectingRef.current || alreadyConnected) return;
    if (!origin) {
      setConnectError(t('settings.daemon.invalidUrl'));
      urlRef.current?.focus();
      return;
    }
    connectingRef.current = true;
    setConnectError(null);
    setSwitching(true);
    try {
      await setDaemonTarget(urlInput, tokenInput);
      resetDraft();
    } catch (error) {
      setConnectError(error instanceof Error ? error.message : t('settings.daemon.connectionFailed'));
    } finally {
      connectingRef.current = false;
      setSwitching(false);
    }
  };

  const wsStatusLabel =
    wsStatus === 'connected'
      ? t('settings.daemon.wsConnected')
      : wsStatus === 'connecting' || wsStatus === 'reconnecting'
        ? t('settings.daemon.wsReconnecting')
        : t('settings.daemon.wsDisconnected');

  return (
    <section
      id="settings-daemon"
      data-testid="daemon-connection-section"
      className="@container space-y-5"
    >
      <div className="min-w-0">
        <h3 className="text-base font-semibold leading-6 tracking-[-0.02em] text-[var(--text-primary)]">
          {t('settings.tab.daemon')}
        </h3>
        <p className="mt-1 text-xs text-[var(--text-muted)]">
          {t('settings.daemon.subtitle')}
        </p>
      </div>

      <div className={settingsToolbarClass}>
        <div className={settingsToolbarEndClass}>
          <span
            data-testid="daemon-connection-status"
            role="status"
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium"
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                isOnline && isWsLive
                  ? 'bg-emerald-500'
                  : isOnline
                    ? 'bg-amber-500 animate-pulse'
                    : 'bg-rose-500'
              }`}
            />
            <span
              className={
                isOnline && isWsLive
                  ? 'text-[var(--text-secondary)]'
                  : isOnline
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-rose-600 dark:text-rose-400'
              }
            >
              {isOnline
                ? t('settings.daemon.connected', { status: wsStatusLabel })
                : t('settings.daemon.disconnected')}
            </span>
          </span>
        </div>
      </div>

      {/* Card 1: Local / Remote Daemon API Endpoint + Collapsible Loopback Disclosure */}
      <div className="space-y-2">
        <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
          {t('settings.daemon.remoteAccessCardTitle')}
        </h4>
        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <div className="px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-[1_1_13rem]">
                <div className="text-[0.6875rem] font-medium text-[var(--text-muted)]">
                  {t('settings.daemon.apiEndpoint')}
                </div>
                <code className="font-mono-code mt-0.5 block text-xs [overflow-wrap:anywhere] text-[var(--text-primary)]">
                  {apiEndpointUrl}
                </code>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="copy-base-url"
                  data-copied={baseCopy.copied ? 'true' : 'false'}
                  onClick={() => void handleCopyEndpoint()}
                  className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 ${
                    baseCopy.copied
                      ? 'border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      : 'border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  {baseCopy.copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {baseCopy.copied ? t('settings.daemon.copied') : t('settings.daemon.copyBaseUrl')}
                  </span>
                </button>
              </div>
            </div>
          </div>

          {isLoopback && <LoopbackDisclosure daemonUrl={daemonUrl} />}
        </div>
      </div>

      {/* Card 2: Target Daemon Switcher */}
      <div className="space-y-2">
        <h4 className="px-0.5 text-xs font-medium text-[var(--text-secondary)]">
          {t('settings.daemon.targetCardTitle')}
        </h4>
        <form
          onSubmit={handleConnect}
          noValidate
          aria-busy={switching}
          className="grid grid-cols-1 gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 @[31rem]:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto]"
        >
          <div className="min-w-0">
            <label htmlFor="daemon-target-url" className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              {t('settings.daemon.urlLabelElectron')}
            </label>
            <input
              id="daemon-target-url"
              ref={urlRef}
              required
              disabled={switching}
              aria-invalid={Boolean(connectError) && !origin}
              aria-describedby={connectError ? 'daemon-connect-error' : undefined}
              type="url"
              data-testid="daemon-url-input"
              value={urlInput}
              onChange={(e) => {
                setUrlDraft(e.target.value);
                setConnectError(null);
              }}
              placeholder={DEFAULT_DAEMON_URL}
              className={INPUT_CLASS}
            />
          </div>

          <div className="min-w-0">
            <label htmlFor="daemon-target-token" className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              {t('settings.daemon.tokenLabel')}
            </label>
            <input
              id="daemon-target-token"
              disabled={switching}
              autoComplete="off"
              aria-describedby={connectError ? 'daemon-connect-error' : undefined}
              type="password"
              value={tokenInput}
              onChange={(e) => {
                setTokenDraft({ origin, value: e.target.value });
                setConnectError(null);
              }}
              placeholder={t('settings.daemon.tokenPlaceholder')}
              className={INPUT_CLASS}
            />
            {!sameOrigin && origin && authToken && (
              <p className="mt-1 text-[0.6875rem] text-[var(--text-muted)]">
                {t('settings.daemon.newHostToken')}
              </p>
            )}
          </div>

          <div className="flex items-end">
            <button
              type="submit"
              data-testid="daemon-connect-button"
              disabled={switching || alreadyConnected}
              className="h-[1.875rem] w-full cursor-pointer whitespace-nowrap rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 text-xs font-medium text-[var(--text-primary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50 @[31rem]:w-auto @[31rem]:min-w-[6rem]"
            >
              {switching
                ? t('settings.daemon.connecting')
                : alreadyConnected
                  ? t('settings.daemon.alreadyConnected')
                  : t('settings.daemon.connect')}
            </button>
          </div>
          {connectError && (
            <p id="daemon-connect-error" role="alert" className="col-span-full text-xs [overflow-wrap:anywhere] text-rose-600 dark:text-rose-400">
              {connectError}
            </p>
          )}
        </form>
      </div>

      {/* Card 3: Default-Collapsed Daemon Runtime Diagnostics */}
      <RuntimeDiagnosticsCard health={health} />
    </section>
  );
}

export function DaemonConnectionSection() {
  if (hasDesktopMachinesBridge()) {
    return <DesktopMachinesSection />;
  }
  return <BrowserEndpointSection />;
}
