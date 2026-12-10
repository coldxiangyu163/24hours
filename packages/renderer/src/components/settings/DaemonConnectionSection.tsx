import { useId, useRef, useState, type FormEvent } from 'react';
import {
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
  getMachineStatusLabel,
  getMachineTargetSummary,
  hasDesktopMachinesBridge,
  isRemoteEnvOverrideSession,
  resolveEffectiveActiveMachine,
  resolveEffectiveMachineStatus,
} from '../../utils/machines';
import type { MachineKind, MachineProfile } from '../../vite-env';
import type { EffectiveMachineIndicatorStatus } from '../../utils/machines';
import { CopyButton, useCopyFeedback } from '../common/CopyButton';
import { ConfirmDialog } from '../layout/ConfirmDialog';
import { Badge, StatusDot, type StatusDotTone } from '../ui/badge';
import { Button } from '../ui/button';
import { cardClass } from '../ui/card';
import { Field } from '../ui/field';
import { Input } from '../ui/input';
import { Notice } from '../ui/notice';
import { PageHeader, SectionLabel } from '../ui/page-header';
import { Tooltip } from '../ui/tooltip';
import { useSettingsDraftGuard } from './useSettingsDraftGuard';
import { settingsToolbarClass, settingsToolbarEndClass } from './settingsStyles';

const LAN_DAEMON_COMMAND =
  'TWENTYFOUR_HOST=0.0.0.0 TWENTYFOUR_AUTH_TOKEN=<secret> node packages/daemon/dist/index.js';

/** 连接状态的语气：已连接 ok，连接与重连中 warn，出错 danger。 */
function machineStatusTone(status: EffectiveMachineIndicatorStatus): StatusDotTone {
  switch (status) {
    case 'connected':
      return 'ok';
    case 'connecting':
    case 'reconnecting':
      return 'warn';
    case 'error':
      return 'danger';
  }
}

/** 连接状态胶囊：已连接用中性底，只靠圆点表达；连接中、出错连文字一起着色。 */
function ConnectionStatusBadge({ tone, children }: { tone: StatusDotTone; children: string }) {
  return (
    <Badge data-testid="daemon-connection-status" role="status" tone={tone === 'ok' ? 'neutral' : tone}>
      <StatusDot tone={tone} className={tone === 'warn' ? 'animate-pulse' : undefined} />
      <span>{children}</span>
    </Badge>
  );
}

/** 复制服务地址：复制成功后两秒内显示对勾和「已复制」；失败由调用方弹提示。 */
function CopyEndpointButton({ copied, onCopy }: { copied: boolean; onCopy: () => void }) {
  const { t } = useI18n();
  return (
    <Button data-testid="copy-base-url" data-copied={copied ? 'true' : 'false'} onClick={onCopy}>
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      <span>{copied ? t('settings.daemon.copied') : t('settings.daemon.copyBaseUrl')}</span>
    </Button>
  );
}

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
        className="focus-ring inline-flex cursor-pointer items-center gap-1.5 rounded-sm text-12 text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
      >
        <Info aria-hidden="true" className="size-3.5 shrink-0 text-[var(--text-muted)]" />
        <span>{t('settings.daemon.loopbackToggle')}</span>
        <ChevronRight
          aria-hidden="true"
          className={`size-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ease-[var(--ease)] ${
            open ? 'rotate-90' : ''
          }`}
        />
      </button>

      {open && (
        <div className="mt-2.5 space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3">
          <p className="text-12 text-[var(--text-muted)]">
            {t('settings.daemon.loopbackDesc', { url: daemonUrl })}
          </p>
          <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
            <code className="font-mono-code min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-12 text-[var(--text-primary)]">
              {LAN_DAEMON_COMMAND}
            </code>
            <CopyButton
              text={LAN_DAEMON_COMMAND}
              label={t('settings.daemon.copy')}
              copiedLabel={t('settings.daemon.copied')}
              size="sm"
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
        className={`focus-ring-inset flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-3 text-left text-12 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-elevated)]/60 hover:text-[var(--text-primary)] ${
          diagnosticsOpen ? 'rounded-t-xl' : 'rounded-xl'
        }`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <ChevronRight
            aria-hidden="true"
            className={`size-3.5 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ease-[var(--ease)] ${
              diagnosticsOpen ? 'rotate-90' : ''
            }`}
          />
          <span>{t('settings.daemon.diagnosticsCardTitle')}</span>
        </span>
        {health.ptyReady === false && (
          <Badge tone="danger" data-testid="daemon-diagnostics-pty-status">
            {t('settings.daemon.ptyOff')}
          </Badge>
        )}
      </button>

      {diagnosticsOpen && (
        <div
          id={diagnosticsPanelId}
          data-testid="daemon-diagnostics-panel"
          className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-[var(--border-subtle)] px-4 py-3.5 text-12 @[31rem]:grid-cols-4"
        >
          <div className="min-w-0">
            <div className="text-12 text-[var(--text-muted)]">
              {t('settings.daemon.diagPlatform')}
            </div>
            <div className="font-mono-code tabular-nums mt-0.5 font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
              {health.platform} · {health.nodeVersion}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-12 text-[var(--text-muted)]">
              {t('settings.daemon.diagStoragePty')}
            </div>
            <div className="font-mono-code tabular-nums mt-0.5 font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
              {health.sqliteDriver} ·{' '}
              {health.ptyReady ? t('settings.daemon.ptyReady') : t('settings.daemon.ptyOff')}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-12 text-[var(--text-muted)]">
              {t('settings.daemon.diagPidUptime')}
            </div>
            <div className="font-mono-code tabular-nums mt-0.5 font-medium [overflow-wrap:anywhere] text-[var(--text-primary)]">
              #{health.pid} · {formatUptime(health.uptimeSeconds)}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-12 text-[var(--text-muted)]">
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
  const statusTone = machineStatusTone(effectiveStatus);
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
      <PageHeader title={t('settings.tab.daemon')} subtitle={t('machines.sectionSubtitle')} />

      <div className={settingsToolbarClass}>
        <div className={settingsToolbarEndClass}>
          <ConnectionStatusBadge tone={statusTone}>{statusLabel}</ConnectionStatusBadge>

          <Button
            variant="tinted"
            data-testid="add-machine-button"
            onClick={() => openAddMachineModal(null)}
          >
            <Plus aria-hidden="true" />
            <span>{t('machines.addRemote')}</span>
          </Button>
        </div>
      </div>

      {/* Card 1: Active Machine Status & Resolved API Endpoint */}
      <div className="space-y-2">
        <SectionLabel className="px-0.5">{t('machines.activeCardTitle')}</SectionLabel>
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
                  <span className="truncate text-14 font-semibold text-[var(--text-primary)]">
                    {activeDisplayName}
                  </span>
                  {activeMachine.kind !== 'local' && (
                    <Badge>{t(`machines.kind.${activeMachine.kind}`)}</Badge>
                  )}
                </div>
                <div className="font-mono-code mt-0.5 truncate text-12 text-[var(--text-muted)]">
                  {getMachineTargetSummary(activeMachine, t)}
                </div>
              </div>
            </div>

            {showRecoveryActions && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  data-testid="machine-reconnect-button"
                  disabled={machineSwitching}
                  onClick={() => void reconnectMachine()}
                >
                  {machineSwitching ? (
                    <Loader2 className="animate-spin" aria-hidden="true" />
                  ) : (
                    <RefreshCw aria-hidden="true" />
                  )}
                  <span>{t('machines.reconnectNow')}</span>
                </Button>
                {activeMachine.kind !== 'local' && !remoteEnvOverride && (
                  <Button
                    data-testid="machine-switch-local-button"
                    disabled={machineSwitching}
                    onClick={() => void selectMachine(LOCAL_MACHINE_ID)}
                  >
                    <Monitor aria-hidden="true" />
                    <span>{t('machines.switchToLocal')}</span>
                  </Button>
                )}
              </div>
            )}
          </div>

          {errorGuidance && (
            <div className="px-4 py-3">
              <Notice
                tone="danger"
                data-testid="active-machine-error"
                data-error-code={machineRuntime.errorCode ?? ''}
                title={<span className="[overflow-wrap:anywhere]">{errorGuidance.title}</span>}
              >
                {errorGuidance.detail && errorGuidance.detail !== errorGuidance.title && (
                  <p className="font-mono-code [overflow-wrap:anywhere]">{errorGuidance.detail}</p>
                )}
              </Notice>
            </div>
          )}

          {apiEndpointUrl && (
            <div className="px-4 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-[1_1_13rem]">
                  <div className="text-12 font-medium text-[var(--text-muted)]">
                    {t('settings.daemon.apiEndpoint')}
                  </div>
                  <code className="font-mono-code mt-0.5 block text-12 [overflow-wrap:anywhere] text-[var(--text-primary)]">
                    {apiEndpointUrl}
                  </code>
                </div>

                <CopyEndpointButton copied={baseCopy.copied} onCopy={() => void handleCopyEndpoint()} />
              </div>
            </div>
          )}

          {isLocalLoopback && <LoopbackDisclosure daemonUrl={apiEndpointUrl} />}
        </div>
      </div>

      {/* Card 2: Saved Machines List */}
      <div className="space-y-2">
        <SectionLabel className="px-0.5">{t('machines.savedListTitle')}</SectionLabel>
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
                      isActive ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-12 font-medium text-[var(--text-primary)]">
                        {name}
                      </span>
                      {machine.kind !== 'local' && <Badge>{t(`machines.kind.${machine.kind}`)}</Badge>}
                      {isActive && (
                        // 当前机器是选中态，用中性徽标；圆点表达连接状态
                        <Badge>
                          <StatusDot tone={statusTone} />
                          <span>{t('machines.activeBadge')}</span>
                        </Badge>
                      )}
                    </div>
                    <div className="font-mono-code mt-0.5 truncate text-12 text-[var(--text-faint)]">
                      {getMachineTargetSummary(machine, t)}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {!isActive && (
                    <Button
                      data-testid={`machine-connect-${machine.id}`}
                      disabled={machineSwitching}
                      onClick={() => void selectMachine(machine.id)}
                    >
                      {t('machines.connectAction')}
                    </Button>
                  )}

                  {!isLocalSlot && (
                    <>
                      <Tooltip content={t('machines.editAction')}>
                        <Button
                          iconOnly
                          data-testid={`machine-edit-${machine.id}`}
                          aria-label={t('machines.editMachineAria', { name })}
                          disabled={machineSwitching}
                          onClick={() => openAddMachineModal(machine)}
                        >
                          <Pencil aria-hidden="true" />
                        </Button>
                      </Tooltip>
                      <Tooltip content={t('machines.removeAction')}>
                        <Button
                          variant="danger"
                          iconOnly
                          data-testid={`machine-remove-${machine.id}`}
                          aria-label={t('machines.removeMachineAria', { name })}
                          disabled={machineSwitching}
                          onClick={() => setPendingRemove(machine)}
                        >
                          <Trash2 aria-hidden="true" />
                        </Button>
                      </Tooltip>
                    </>
                  )}
                </div>
              </div>
            );
          })}

          {machineList.length <= 1 && (
            <div className="px-4 py-3 text-12 text-[var(--text-muted)]">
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
      <PageHeader title={t('settings.tab.daemon')} subtitle={t('settings.daemon.subtitle')} />

      <div className={settingsToolbarClass}>
        <div className={settingsToolbarEndClass}>
          <ConnectionStatusBadge tone={isOnline && isWsLive ? 'ok' : isOnline ? 'warn' : 'danger'}>
            {isOnline
              ? t('settings.daemon.connected', { status: wsStatusLabel })
              : t('settings.daemon.disconnected')}
          </ConnectionStatusBadge>
        </div>
      </div>

      {/* Card 1: Local / Remote Daemon API Endpoint + Collapsible Loopback Disclosure */}
      <div className="space-y-2">
        <SectionLabel className="px-0.5">{t('settings.daemon.remoteAccessCardTitle')}</SectionLabel>
        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <div className="px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-[1_1_13rem]">
                <div className="text-12 font-medium text-[var(--text-muted)]">
                  {t('settings.daemon.apiEndpoint')}
                </div>
                <code className="font-mono-code mt-0.5 block text-12 [overflow-wrap:anywhere] text-[var(--text-primary)]">
                  {apiEndpointUrl}
                </code>
              </div>

              <CopyEndpointButton copied={baseCopy.copied} onCopy={() => void handleCopyEndpoint()} />
            </div>
          </div>

          {isLoopback && <LoopbackDisclosure daemonUrl={daemonUrl} />}
        </div>
      </div>

      {/* Card 2: Target Daemon Switcher */}
      <div className="space-y-2">
        <SectionLabel className="px-0.5">{t('settings.daemon.targetCardTitle')}</SectionLabel>
        <form
          onSubmit={handleConnect}
          noValidate
          aria-busy={switching}
          className={cardClass({}, 'grid grid-cols-1 gap-3 @[31rem]:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto]')}
        >
          <Field label={t('settings.daemon.urlLabelElectron')} id="daemon-target-url" className="min-w-0">
            <Input
              size="lg"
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
              className="font-mono-code"
            />
          </Field>

          <Field
            label={t('settings.daemon.tokenLabel')}
            id="daemon-target-token"
            description={!sameOrigin && origin && authToken ? t('settings.daemon.newHostToken') : undefined}
            className="min-w-0"
          >
            <Input
              size="lg"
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
            />
          </Field>

          <div className="flex items-end">
            <Button
              variant="tinted"
              size="lg"
              type="submit"
              data-testid="daemon-connect-button"
              disabled={switching || alreadyConnected}
              className="w-full @[31rem]:w-auto @[31rem]:min-w-[6rem]"
            >
              {switching
                ? t('settings.daemon.connecting')
                : alreadyConnected
                  ? t('settings.daemon.alreadyConnected')
                  : t('settings.daemon.connect')}
            </Button>
          </div>
          {/* 连接失败可能是地址也可能是令牌，错误放在整张表单下面，两个输入框都关联它 */}
          {connectError && (
            <p id="daemon-connect-error" role="alert" className="col-span-full text-12 [overflow-wrap:anywhere] text-[var(--danger-fg)]">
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
