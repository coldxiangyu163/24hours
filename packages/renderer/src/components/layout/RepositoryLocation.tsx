import { useId, type ReactNode } from 'react';
import { Server } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import { syncState } from '../../store/syncRuntime';
import type { AppState } from '../../store/types';
import { sharesLocalFilesystem } from '../../utils/filesystem';
import { LOCAL_MACHINE_ID, extractHttpOrigin, isRemoteEnvOverrideSession } from '../../utils/machines';
import { detectRendererPlatform } from '../../utils/platform';

function localPicker(state: AppState) {
  const bridge = typeof window === 'undefined' ? undefined : window.twentyFourHours;
  if (!bridge?.pickDirectory || state.machineSwitching || state.activeMachineId !== LOCAL_MACHINE_ID ||
      isRemoteEnvOverrideSession(state.activeMachineId, state.daemonInfo, true, state.machineRuntime)) return false;
  return sharesLocalFilesystem({
    hasElectronBridge: true, daemonUrl: state.daemonUrl, daemonInfo: state.daemonInfo,
    health: state.health, rendererPlatform: detectRendererPlatform({ bridge }),
  });
}

// Changing the host starts a new editor and invalidates earlier inspections.
export function setupSession(state: AppState) {
  return JSON.stringify([syncState.workspaceTargetSeq, state.activeMachineId, extractHttpOrigin(state.daemonUrl)]);
}

export function useRepositoryLocation() {
  const { t } = useI18n();
  const id = useId();
  const canBrowse = useAppStore(localPicker);
  const platform = useAppStore(s => s.health?.platform);
  const daemonUrl = useAppStore(s => s.daemonUrl);
  const profile = useAppStore(s => s.machines.find(item => item.id === s.activeMachineId));
  const envOverride = useAppStore(s => s.machineRuntime.envOverride);
  const session = useAppStore(setupSession);
  const endpoint = extractHttpOrigin(daemonUrl);
  const name = profile && profile.kind !== 'local' && !envOverride ? profile.name.trim() : '';
  const host = (name && !name.includes('://') ? name : '') ||
    (endpoint ? new URL(endpoint).host : t('machines.browserCurrentName'));
  const os = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform === 'linux' ? 'Linux' : '';
  const windows = platform === 'win32' || (!platform && canBrowse && detectRendererPlatform() === 'win32');
  return {
    canBrowse,
    session,
    isCurrent: () => session === setupSession(useAppStore.getState()),
    canPickNow: () => session === setupSession(useAppStore.getState()) && localPicker(useAppStore.getState()),
    windows,
    descriptionId: canBrowse ? undefined : id,
    hint: !canBrowse && (
      <span id={id} data-testid="repository-host" className="flex min-w-0 max-w-full @[27rem]:col-start-2 @[27rem]:row-start-1 @[27rem]:justify-self-end items-center gap-1.5 text-[0.6875rem] leading-relaxed text-[var(--text-muted)]">
        <Server className="size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {t('newWorkspace.runOn', { host })}{os && ' · ' + os}
        </span>
      </span>
    ),
  };
}

export function RepositoryField({ inputId, label, hint, children }: {
  inputId?: string;
  label: string;
  hint: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="@container">
      <div className="grid grid-cols-1 items-baseline gap-x-2 gap-y-1.5 @[27rem]:grid-cols-[auto_minmax(0,1fr)]">
        <label htmlFor={inputId} className="text-xs font-medium text-[var(--text-secondary)]">{label}</label>
        <div className="col-span-full flex min-w-0 flex-wrap items-center gap-2">{children}</div>
        {hint}
      </div>
    </div>
  );
}
