import {
  ChevronsUpDown,
  Globe,
  Monitor,
  Plus,
  RefreshCw,
  Server,
  SlidersHorizontal,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import {
  DEFAULT_LOCAL_MACHINE,
  LOCAL_MACHINE_ID,
  formatMachineErrorGuidance,
  getMachineDisplayName,
  getMachineStatusDot,
  getMachineStatusLabel,
  hasDesktopMachinesBridge,
  isRemoteEnvOverrideSession,
  resolveEffectiveActiveMachine,
  resolveEffectiveMachineStatus,
} from '../../utils/machines';
import type { MachineKind, MachineProfile } from '../../vite-env';
import { Badge, StatusDot } from '../ui/badge';
import { listRowClass } from '../ui/list-row';
import { Menu, MenuGroup, MenuItem, MenuRadioItem, MenuSeparator } from '../ui/menu';
import { Notice } from '../ui/notice';
import { Tooltip } from '../ui/tooltip';

function MachineKindIcon({
  kind,
  className,
}: {
  kind: MachineKind;
  className?: string;
}) {
  switch (kind) {
    case 'ssh':
      return <Server className={className} strokeWidth={1.6} aria-hidden="true" />;
    case 'http':
      return <Globe className={className} strokeWidth={1.6} aria-hidden="true" />;
    default:
      return <Monitor className={className} strokeWidth={1.6} aria-hidden="true" />;
  }
}

export function SidebarMachineSwitcher({
  collapsed = false,
  onCloseDrawer,
}: {
  collapsed?: boolean;
  onCloseDrawer?: () => void;
}) {
  const { t } = useI18n();
  const machines = useAppStore((s) => s.machines);
  const activeMachineId = useAppStore((s) => s.activeMachineId);
  const machineRuntime = useAppStore((s) => s.machineRuntime);
  const machineSwitching = useAppStore((s) => s.machineSwitching);
  const health = useAppStore((s) => s.health);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const daemonInfo = useAppStore((s) => s.daemonInfo);
  const selectMachine = useAppStore((s) => s.selectMachine);
  const reconnectMachine = useAppStore((s) => s.reconnectMachine);
  const openAddMachineModal = useAppStore((s) => s.openAddMachineModal);
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);
  const requestSettingsNavigation = useAppStore((s) => s.requestSettingsNavigation);

  const isDesktop = hasDesktopMachinesBridge();
  const baseMachines: MachineProfile[] = isDesktop
    ? machines.length > 0
      ? machines
      : [DEFAULT_LOCAL_MACHINE]
    : [DEFAULT_LOCAL_MACHINE];

  const remoteEnvOverride = isRemoteEnvOverrideSession(
    activeMachineId,
    daemonInfo,
    isDesktop,
    machineRuntime,
  );
  const activeMachine = resolveEffectiveActiveMachine({
    machines: baseMachines,
    activeMachineId,
    daemonInfo,
    daemonUrl,
    isDesktop,
    machineRuntime,
  });
  const visibleMachines: MachineProfile[] = remoteEnvOverride
    ? [activeMachine, ...baseMachines]
    : baseMachines;

  const { status: effectiveStatus, reconnectAttempt } = resolveEffectiveMachineStatus({
    isDesktop,
    activeMachineId,
    machineRuntime,
    machineSwitching,
    health,
    wsStatus,
  });

  const displayName = getMachineDisplayName(activeMachine, t, isDesktop);
  const kindLabel = t(`machines.kind.${activeMachine.kind}`);
  const statusLabel = getMachineStatusLabel(effectiveStatus, reconnectAttempt, t);
  const statusDot = getMachineStatusDot(effectiveStatus);
  const tooltip = t('machines.switcherTooltip', {
    name: displayName,
    kind: kindLabel,
    status: statusLabel,
  });
  const ariaLabel = t('machines.switcherAria', {
    name: displayName,
    status: statusLabel,
  });

  const showRemoteRecovery =
    isDesktop &&
    activeMachine.kind !== 'local' &&
    (effectiveStatus === 'error' || effectiveStatus === 'reconnecting');

  const errorGuidance =
    effectiveStatus === 'error'
      ? formatMachineErrorGuidance(t, machineRuntime.errorCode, machineRuntime.errorMessage)
      : null;

  // 菜单项选中时 Menu 先关上菜单、把焦点还给触发键，再执行这里的操作
  const handleSelectMachine = (machine: MachineProfile) => {
    if (!isDesktop || machine.id === activeMachine.id) return;
    requestSettingsNavigation(() => {
      void selectMachine(machine.id);
      onCloseDrawer?.();
    });
  };

  const handleRetry = () => {
    void reconnectMachine();
    onCloseDrawer?.();
  };

  const handleSwitchLocal = () => {
    requestSettingsNavigation(() => {
      void selectMachine(LOCAL_MACHINE_ID);
      onCloseDrawer?.();
    });
  };

  const handleAddRemote = () => {
    onCloseDrawer?.();
    openAddMachineModal(null);
  };

  const handleManageMachines = () => {
    onCloseDrawer?.();
    openSettingsTab('daemon');
  };

  return (
    <Menu
      testId="sidebar-machine-menu"
      aria-label={t('machines.switcherMenuAria')}
      minWidth={256}
      maxHeight={480}
      trigger={(props) => (
        <Tooltip content={tooltip}>
          {/* 侧栏导航行：28 高、触屏 44，菜单打开时是选中底 */}
          <button
            {...props}
            type="button"
            data-testid="sidebar-machine-switcher"
            data-density="compact"
            data-selected={props['aria-expanded'] || undefined}
            data-machine-id={activeMachine.id}
            data-machine-kind={activeMachine.kind}
            aria-label={ariaLabel}
            className={listRowClass(
              { density: 'compact', selected: props['aria-expanded'] },
              collapsed ? 'group relative justify-center' : 'group justify-between',
            )}
          >
            {collapsed ? (
              <>
                <MachineKindIcon
                  kind={activeMachine.kind}
                  className="size-[15px] shrink-0 text-[var(--text-muted)] group-hover:text-[var(--text-primary)]"
                />
                <StatusDot
                  {...statusDot}
                  data-testid="sidebar-machine-status-dot"
                  data-status={effectiveStatus}
                  className="absolute top-1.5 right-1.5"
                />
              </>
            ) : (
              <>
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <MachineKindIcon
                    kind={activeMachine.kind}
                    className="size-[15px] shrink-0 text-[var(--text-muted)] group-hover:text-[var(--text-primary)]"
                  />
                  <span className="truncate text-left">{displayName}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  <StatusDot {...statusDot} data-testid="sidebar-machine-status-dot" data-status={effectiveStatus} />
                  <ChevronsUpDown
                    className="size-3 shrink-0 text-[var(--text-faint)] group-hover:text-[var(--text-muted)]"
                    strokeWidth={1.8}
                    aria-hidden="true"
                  />
                </span>
              </>
            )}
          </button>
        </Tooltip>
      )}
    >
      {/* 远程机器断开或重连中：先说明原因，再给重试和切回本机 */}
      {showRemoteRecovery && (
        <>
          <Notice
            data-testid="machine-switcher-recovery"
            tone={effectiveStatus === 'error' ? 'danger' : 'warn'}
            className="m-1"
            title={<span className="[overflow-wrap:anywhere]">{errorGuidance?.title ?? statusLabel}</span>}
          />
          <MenuItem
            icon={<RefreshCw />}
            data-testid="machine-switcher-retry"
            disabled={machineSwitching}
            onSelect={handleRetry}
          >
            {t('machines.retryConnection')}
          </MenuItem>
          {!remoteEnvOverride && (
            <MenuItem
              icon={<Monitor />}
              data-testid="machine-switcher-fallback-local"
              disabled={machineSwitching}
              onSelect={handleSwitchLocal}
            >
              {t('machines.switchToLocal')}
            </MenuItem>
          )}
          <MenuSeparator />
        </>
      )}

      <MenuGroup
        label={
          <span className="flex items-center justify-between gap-2">
            <span>{t('machines.sectionTitle')}</span>
            <span className="truncate font-normal text-[var(--text-faint)]">{statusLabel}</span>
          </span>
        }
      >
        {visibleMachines.map((machine) => {
          const isActive = machine.id === activeMachine.id;
          const name = getMachineDisplayName(machine, t, isDesktop);
          const kindBadge =
            machine.kind === 'ssh'
              ? t('machines.kind.ssh')
              : machine.kind === 'http'
                ? t('machines.kind.http')
                : null;
          const subtitle = !isDesktop
            ? daemonUrl
            : machine.kind === 'ssh'
              ? machine.sshTarget
              : machine.kind === 'http'
                ? machine.url
                : null;

          return (
            <MenuRadioItem
              key={machine.id}
              checked={isActive}
              data-testid={`machine-option-${machine.id}`}
              data-machine-id={machine.id}
              disabled={machineSwitching && !isActive}
              icon={<MachineKindIcon kind={machine.kind} />}
              description={subtitle ? <span className="font-mono-code [overflow-wrap:anywhere]">{subtitle}</span> : undefined}
              onSelect={() => handleSelectMachine(machine)}
            >
              {name}
              {kindBadge && <Badge className="ml-1.5 font-mono-code">{kindBadge}</Badge>}
              {/* 当前机器的连接状态，读屏从触发键的名称里读到 */}
              {isActive && <StatusDot {...statusDot} className="ml-1.5" />}
            </MenuRadioItem>
          );
        })}
      </MenuGroup>

      <MenuSeparator />
      {isDesktop && (
        <MenuItem icon={<Plus />} data-testid="machine-switcher-add" onSelect={handleAddRemote}>
          {t('machines.addRemote')}
        </MenuItem>
      )}
      <MenuItem icon={<SlidersHorizontal />} data-testid="machine-switcher-manage" onSelect={handleManageMachines}>
        {isDesktop ? t('machines.manageMachines') : t('machines.manageEndpoint')}
      </MenuItem>
    </Menu>
  );
}
