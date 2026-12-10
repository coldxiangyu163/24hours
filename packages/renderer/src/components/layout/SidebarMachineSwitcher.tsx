import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import {
  Check,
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
  getMachineStatusDotClass,
  getMachineStatusLabel,
  hasDesktopMachinesBridge,
  isRemoteEnvOverrideSession,
  resolveEffectiveActiveMachine,
  resolveEffectiveMachineStatus,
} from '../../utils/machines';
import type { MachineKind, MachineProfile } from '../../vite-env';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Notice } from '../ui/notice';
import { Tooltip } from '../ui/tooltip';

// 机器菜单的行：两行内容（名称与地址）放不进 MenuRadioItem 的 28 高，这里沿用菜单项的高亮、焦点与触屏尺寸
const MENU_ROW_CLASS =
  'focus-ring-inset flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-13 transition-colors duration-150 ease-[var(--ease)] hover:bg-[var(--bg-hover)] focus:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11';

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

  const [openFocusTarget, setOpenFocusTarget] = useState<'active' | 'first' | 'last' | null>(null);
  const open = openFocusTarget !== null;
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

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
  const dotClass = getMachineStatusDotClass(effectiveStatus);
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

  useEffect(() => {
    const container = containerRef.current;
    if (!container || openFocusTarget === null) return;

    const focusable = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)',
      ),
    );
    if (openFocusTarget === 'first') {
      focusable[0]?.focus();
    } else if (openFocusTarget === 'last') {
      focusable[focusable.length - 1]?.focus();
    } else {
      const activeBtn = focusable.find((btn) => btn.dataset.machineId === activeMachine.id);
      (activeBtn ?? focusable[0])?.focus();
    }

    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && !container.contains(event.target)) {
        setOpenFocusTarget(null);
      }
    };
    document.addEventListener('click', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside);
    return () => {
      document.removeEventListener('click', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside);
    };
  }, [openFocusTarget, activeMachine.id]);

  const closeAndRestoreFocus = () => {
    setOpenFocusTarget(null);
    triggerRef.current?.focus();
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
      }
      closeAndRestoreFocus();
      return;
    }

    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)',
      ),
    );
    if (items.length === 0) return;

    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    switch (event.key) {
      case 'ArrowDown':
        next = index < 0 ? 0 : (index + 1) % items.length;
        break;
      case 'ArrowUp':
        next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = items.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    items[next]?.focus();
  };

  const handleSelectMachine = (machine: MachineProfile) => {
    setOpenFocusTarget(null);
    if (!isDesktop || machine.id === activeMachine.id) {
      triggerRef.current?.focus();
      return;
    }
    requestSettingsNavigation(() => {
      void selectMachine(machine.id);
      onCloseDrawer?.();
    });
  };

  const handleRetry = () => {
    setOpenFocusTarget(null);
    void reconnectMachine();
    onCloseDrawer?.();
  };

  const handleSwitchLocal = () => {
    setOpenFocusTarget(null);
    requestSettingsNavigation(() => {
      void selectMachine(LOCAL_MACHINE_ID);
      onCloseDrawer?.();
    });
  };

  const handleAddRemote = () => {
    setOpenFocusTarget(null);
    onCloseDrawer?.();
    openAddMachineModal(null);
  };

  const handleManageMachines = () => {
    setOpenFocusTarget(null);
    onCloseDrawer?.();
    openSettingsTab('daemon');
  };

  const triggerClasses = collapsed
    ? `group focus-ring-inset relative flex h-[44px] w-full cursor-pointer items-center justify-center rounded-md transition-colors md:h-[30px] md:pointer-coarse:h-[44px] ${
        open
          ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]/65 hover:text-[var(--text-primary)]'
      }`
    : `group focus-ring-inset relative flex min-h-[44px] w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 text-13 transition-colors md:min-h-[30px] md:pointer-coarse:min-h-[44px] ${
        open
          ? 'bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]'
          : 'text-[var(--text-primary)]/85 hover:bg-[var(--bg-elevated)]/65 hover:text-[var(--text-primary)]'
      }`;

  return (
    <div ref={containerRef} className="relative w-full min-w-0">
      <Tooltip content={tooltip}>
      <button
        ref={triggerRef}
        type="button"
        data-testid="sidebar-machine-switcher"
        data-machine-id={activeMachine.id}
        data-machine-kind={activeMachine.kind}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpenFocusTarget(open ? null : 'active')}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setOpenFocusTarget(event.key === 'ArrowDown' ? 'first' : 'last');
          }
        }}
        className={triggerClasses}
      >
        {collapsed ? (
          <>
            <MachineKindIcon
              kind={activeMachine.kind}
              className="size-[15px] shrink-0 text-[var(--text-muted)] group-hover:text-[var(--text-primary)]"
            />
            <span
              data-testid="sidebar-machine-status-dot"
              data-status={effectiveStatus}
              aria-hidden="true"
              className={`absolute right-1.5 top-1.5 size-1.5 rounded-full ring-2 ring-[var(--bg-rail)] ${dotClass}`}
            />
          </>
        ) : (
          <>
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <MachineKindIcon
                kind={activeMachine.kind}
                className="size-[15px] shrink-0 text-[var(--text-muted)] group-hover:text-[var(--text-primary)]"
              />
              <span className="truncate text-left">{displayName}</span>
            </div>
            <span className="flex shrink-0 items-center gap-1.5">
              <span
                data-testid="sidebar-machine-status-dot"
                data-status={effectiveStatus}
                aria-hidden="true"
                className={`size-1.5 shrink-0 rounded-full ${dotClass}`}
              />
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

      {open && (
        <div
          id={menuId}
          role="menu"
          data-testid="sidebar-machine-menu"
          aria-label={t('machines.switcherMenuAria')}
          onKeyDown={handleMenuKeyDown}
          className="absolute bottom-full left-0 z-[var(--z-popover)] mb-1.5 max-h-[calc(100dvh-6rem)] w-64 max-w-[calc(min(16rem,85vw)-1rem)] overflow-y-auto overscroll-contain rounded-lg bg-[var(--bg-surface)] p-1 shadow-[var(--shadow-pop)] forced-colors:border forced-colors:border-[CanvasText] md:fixed md:bottom-2 md:left-[calc(var(--rail-width)+0.75rem)] md:mb-0 md:max-h-[calc(100dvh-1rem)] md:w-64 md:max-w-none"
        >
          <div className="flex items-center justify-between gap-2 px-2 pb-1 pt-1.5 text-12">
            <span className="font-medium text-[var(--text-muted)]">
              {t('machines.sectionTitle')}
            </span>
            <span className="truncate text-[var(--text-faint)]">
              {statusLabel}
            </span>
          </div>

          {showRemoteRecovery && (
            <Notice
              data-testid="machine-switcher-recovery"
              tone={effectiveStatus === 'error' ? 'danger' : 'warn'}
              className="mx-1 mb-1.5"
              title={<span className="[overflow-wrap:anywhere]">{errorGuidance?.title ?? statusLabel}</span>}
            >
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <Button
                  role="menuitem"
                  tabIndex={-1}
                  size="sm"
                  data-testid="machine-switcher-retry"
                  disabled={machineSwitching}
                  onClick={handleRetry}
                  className="flex-1"
                >
                  <RefreshCw aria-hidden="true" />
                  <span className="truncate">{t('machines.retryConnection')}</span>
                </Button>
                {!remoteEnvOverride && (
                  <Button
                    role="menuitem"
                    tabIndex={-1}
                    size="sm"
                    data-testid="machine-switcher-fallback-local"
                    disabled={machineSwitching}
                    onClick={handleSwitchLocal}
                    className="flex-1"
                  >
                    <Monitor aria-hidden="true" />
                    <span className="truncate">{t('machines.switchToLocal')}</span>
                  </Button>
                )}
              </div>
            </Notice>
          )}

          <div role="group" aria-label={t('machines.sectionTitle')} className="space-y-0.5">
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
                <button
                  key={machine.id}
                  type="button"
                  role="menuitemradio"
                  tabIndex={-1}
                  data-testid={`machine-option-${machine.id}`}
                  data-machine-id={machine.id}
                  aria-checked={isActive}
                  disabled={machineSwitching && !isActive}
                  onClick={() => handleSelectMachine(machine)}
                  className={`${MENU_ROW_CLASS} py-1 ${
                    isActive
                      ? 'bg-[var(--bg-selected)] font-medium text-[var(--text-primary)]'
                      : 'text-[var(--text-primary)]'
                  }`}
                >
                  <MachineKindIcon
                    kind={machine.kind}
                    className={`size-3.5 shrink-0 ${
                      isActive ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate">{name}</span>
                      {kindBadge && <Badge className="font-mono-code">{kindBadge}</Badge>}
                    </div>
                    {subtitle && (
                      <div className="font-mono-code truncate text-12 font-normal text-[var(--text-faint)]">
                        {subtitle}
                      </div>
                    )}
                  </div>
                  {isActive && (
                    <span className="flex shrink-0 items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={`size-1.5 shrink-0 rounded-full ${dotClass}`}
                      />
                      <Check className="size-3.5 shrink-0" strokeWidth={2.5} aria-hidden="true" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="my-1 h-px bg-[var(--border-subtle)]" />

          <div className="space-y-0.5">
            {isDesktop && (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                data-testid="machine-switcher-add"
                onClick={handleAddRemote}
                className={`${MENU_ROW_CLASS} text-[var(--text-primary)]`}
              >
                <Plus className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                <span className="truncate">{t('machines.addRemote')}</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-testid="machine-switcher-manage"
              onClick={handleManageMachines}
              className={`${MENU_ROW_CLASS} text-[var(--text-primary)]`}
            >
              <SlidersHorizontal
                className="size-3.5 shrink-0 text-[var(--text-muted)]"
                aria-hidden="true"
              />
              <span className="truncate">
                {isDesktop ? t('machines.manageMachines') : t('machines.manageEndpoint')}
              </span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
