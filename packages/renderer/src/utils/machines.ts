import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT, type DaemonHealth } from '@24hours/shared';
import type { WsConnectionStatus } from '../api/ws';
import type { StatusDotTone } from '../components/ui/badge';
import type { TranslationKey, TranslationParams } from '../i18n';
import type {
  DaemonBridgeInfo,
  MachineConnectionStatus,
  MachineErrorCode,
  MachineProfile,
  MachineRuntimeState,
  SshConfigHostCandidate,
  TwentyFourHoursBridge,
} from '../vite-env';

export const LOCAL_MACHINE_ID = 'local' as const;

export const DEFAULT_LOCAL_MACHINE: MachineProfile = {
  id: LOCAL_MACHINE_ID,
  name: 'Local',
  kind: 'local',
  host: DEFAULT_DAEMON_HOST,
  port: DEFAULT_DAEMON_PORT,
};

export function hasDesktopMachinesBridge(
  bridge: TwentyFourHoursBridge | undefined =
    typeof window !== 'undefined' ? window.twentyFourHours : undefined,
): boolean {
  return Boolean(
    bridge &&
      typeof bridge.listMachines === 'function' &&
      typeof bridge.saveMachine === 'function' &&
      typeof bridge.selectMachine === 'function',
  );
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_OR_CONTROL_RE = /[\s\x00-\x1f\x7f]/;
const SHELL_DANGEROUS_RE = /[;&|`$<>\\'"(){}[\]*?!#~/%^=,]/;
const SAFE_SSH_TARGET_RE = /^[A-Za-z0-9._:@+-]+$/;

export function validateSshTargetClient(
  raw: string,
): { ok: true; value: string } | { ok: false; key: 'machines.validation.sshTargetEmpty' | 'machines.validation.sshTargetInvalid' } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, key: 'machines.validation.sshTargetEmpty' };
  }
  if (
    trimmed.length > 255 ||
    trimmed.startsWith('-') ||
    WHITESPACE_OR_CONTROL_RE.test(trimmed) ||
    SHELL_DANGEROUS_RE.test(trimmed) ||
    !SAFE_SSH_TARGET_RE.test(trimmed)
  ) {
    return { ok: false, key: 'machines.validation.sshTargetInvalid' };
  }
  if (trimmed.includes('@')) {
    const atIdx = trimmed.lastIndexOf('@');
    const userPart = trimmed.slice(0, atIdx);
    const hostPart = trimmed.slice(atIdx + 1);
    if (!userPart || !hostPart || hostPart.startsWith('-')) {
      return { ok: false, key: 'machines.validation.sshTargetInvalid' };
    }
  }
  return { ok: true, value: trimmed };
}

export function validateMachinePortClient(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return null;
  return parsed;
}

export function validateHttpMachineUrlClient(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || WHITESPACE_OR_CONTROL_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    if (parsed.port) {
      const port = validateMachinePortClient(parsed.port);
      if (port === null) return null;
    }
    return trimmed.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function validateMachineNameClient(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length > 120) return false;
  return !CONTROL_CHAR_RE.test(trimmed);
}

export function deriveHttpDisplayName(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || parsed.hostname || url;
  } catch {
    return url;
  }
}

export function extractHttpOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export const ENV_REMOTE_MACHINE_ID = '__env_remote__' as const;

export function isRemoteEnvOverrideSession(
  activeMachineId: string,
  daemonInfo: DaemonBridgeInfo | null,
  isDesktop: boolean,
  machineRuntime?: MachineRuntimeState | null,
): boolean {
  if (!isDesktop) return false;
  if (machineRuntime?.envOverride === true) return true;
  return activeMachineId === LOCAL_MACHINE_ID && daemonInfo?.mode === 'remote';
}

export function resolveEffectiveActiveMachine(params: {
  machines: readonly MachineProfile[];
  activeMachineId: string;
  daemonInfo: DaemonBridgeInfo | null;
  daemonUrl: string;
  isDesktop: boolean;
  machineRuntime?: MachineRuntimeState | null;
}): MachineProfile {
  const { machines, activeMachineId, daemonInfo, daemonUrl, isDesktop, machineRuntime } = params;
  if (isRemoteEnvOverrideSession(activeMachineId, daemonInfo, isDesktop, machineRuntime)) {
    const remoteUrl = (
      daemonInfo?.daemonUrl ||
      daemonInfo?.url ||
      machineRuntime?.resolvedUrl ||
      daemonUrl ||
      ''
    )
      .trim()
      .replace(/\/+$/, '');
    return {
      id: ENV_REMOTE_MACHINE_ID,
      kind: 'http',
      name: remoteUrl ? deriveHttpDisplayName(remoteUrl) : 'Remote',
      url: remoteUrl,
      ...(daemonInfo?.authToken ? { authToken: daemonInfo.authToken } : {}),
    };
  }
  return machines.find((m) => m.id === activeMachineId) ?? machines[0] ?? DEFAULT_LOCAL_MACHINE;
}

export function formatSshCandidateSubtitle(candidate: SshConfigHostCandidate): string {
  const host = candidate.hostName || candidate.alias;
  const userPrefix = candidate.user ? `${candidate.user}@` : '';
  const portSuffix = candidate.port && candidate.port !== 22 ? `:${candidate.port}` : '';
  return `${userPrefix}${host}${portSuffix}`;
}

export function getMachineDisplayName(
  machine: MachineProfile | undefined,
  t: (key: TranslationKey, params?: TranslationParams) => string,
  isDesktop: boolean,
): string {
  if (!machine || machine.kind === 'local') {
    return isDesktop ? t('machines.localName') : t('machines.browserCurrentName');
  }
  return machine.name || (machine.kind === 'ssh' ? machine.sshTarget : deriveHttpDisplayName(machine.url));
}

export function getMachineTargetSummary(
  machine: MachineProfile,
  t: (key: TranslationKey, params?: TranslationParams) => string,
): string {
  if (machine.kind === 'local') {
    return t('machines.localTargetSummary', {
      host: machine.host || DEFAULT_DAEMON_HOST,
      port: machine.port ?? DEFAULT_DAEMON_PORT,
    });
  }
  if (machine.kind === 'ssh') {
    if (machine.sshPort && machine.sshPort !== 22) {
      return t('machines.sshTargetSummaryCustomPort', {
        target: machine.sshTarget,
        sshPort: machine.sshPort,
        port: machine.remotePort,
      });
    }
    return t('machines.sshTargetSummary', {
      target: machine.sshTarget,
      port: machine.remotePort,
    });
  }
  return machine.url;
}

export type EffectiveMachineIndicatorStatus =
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'error';

export function resolveEffectiveMachineStatus(params: {
  isDesktop: boolean;
  activeMachineId: string;
  machineRuntime: MachineRuntimeState;
  machineSwitching: boolean;
  health: DaemonHealth | null;
  wsStatus: WsConnectionStatus;
}): {
  status: EffectiveMachineIndicatorStatus;
  rawStatus: MachineConnectionStatus;
  reconnectAttempt: number;
} {
  const { isDesktop, activeMachineId, machineRuntime, machineSwitching, health, wsStatus } = params;
  const isOnline = Boolean(health?.ok);
  const isWsLive = wsStatus === 'connected';

  if (machineSwitching) {
    return { status: 'connecting', rawStatus: 'connecting', reconnectAttempt: 0 };
  }

  if (isDesktop && machineRuntime.machineId === activeMachineId) {
    if (machineRuntime.status === 'connecting') {
      return { status: 'connecting', rawStatus: 'connecting', reconnectAttempt: 0 };
    }
    if (machineRuntime.status === 'reconnecting') {
      return {
        status: 'reconnecting',
        rawStatus: 'reconnecting',
        reconnectAttempt: machineRuntime.reconnectAttempt,
      };
    }
    if (machineRuntime.status === 'error') {
      return {
        status: 'error',
        rawStatus: 'error',
        reconnectAttempt: machineRuntime.reconnectAttempt,
      };
    }
    if (machineRuntime.status === 'connected') {
      if (isOnline && isWsLive) {
        return { status: 'connected', rawStatus: 'connected', reconnectAttempt: 0 };
      }
      if (isOnline && (wsStatus === 'connecting' || wsStatus === 'reconnecting')) {
        return { status: 'reconnecting', rawStatus: 'reconnecting', reconnectAttempt: 0 };
      }
      if (!health) {
        return { status: 'connecting', rawStatus: 'connecting', reconnectAttempt: 0 };
      }
      return { status: 'error', rawStatus: 'error', reconnectAttempt: 0 };
    }
  }

  if (isOnline && isWsLive) {
    return { status: 'connected', rawStatus: 'connected', reconnectAttempt: 0 };
  }
  if (isOnline || wsStatus === 'connecting' || wsStatus === 'reconnecting') {
    return { status: 'reconnecting', rawStatus: 'reconnecting', reconnectAttempt: 0 };
  }
  return { status: 'error', rawStatus: 'error', reconnectAttempt: 0 };
}

export function getMachineStatusLabel(
  status: EffectiveMachineIndicatorStatus,
  reconnectAttempt: number,
  t: (key: TranslationKey, params?: TranslationParams) => string,
): string {
  switch (status) {
    case 'connected':
      return t('machines.status.connected');
    case 'connecting':
      return t('machines.status.connecting');
    case 'reconnecting':
      return reconnectAttempt > 0
        ? t('machines.status.reconnecting', { attempt: reconnectAttempt })
        : t('machines.status.reconnectingPlain');
    case 'error':
      return t('machines.status.error');
  }
}

/** 连接状态的圆点：直接给 StatusDot（<StatusDot {...getMachineStatusDot(status)} />）；连接中、重连中带呼吸动画。 */
export function getMachineStatusDot(status: EffectiveMachineIndicatorStatus): { tone: StatusDotTone; pulse: boolean } {
  switch (status) {
    case 'connected':
      return { tone: 'ok', pulse: false };
    case 'connecting':
    case 'reconnecting':
      return { tone: 'warn', pulse: true };
    case 'error':
      return { tone: 'danger', pulse: false };
  }
}

/** @deprecated 临时：SidebarMachineSwitcher 迁到 StatusDot 和 getMachineStatusDot 后删掉 */
export function getMachineStatusDotClass(status: EffectiveMachineIndicatorStatus): string {
  switch (status) {
    case 'connected':
      return 'bg-emerald-500';
    case 'connecting':
    case 'reconnecting':
      return 'bg-amber-500 motion-safe:animate-pulse';
    case 'error':
      return 'bg-rose-500';
  }
}

export function formatMachineErrorGuidance(
  t: (key: TranslationKey, params?: TranslationParams) => string,
  errorCode?: MachineErrorCode,
  errorMessage?: string,
): { title: string; detail?: string } {
  const keyMap: Record<MachineErrorCode, TranslationKey> = {
    ssh_missing: 'machines.error.ssh_missing',
    ssh_failed: 'machines.error.ssh_failed',
    auth_failed: 'machines.error.auth_failed',
    remote_daemon_unreachable: 'machines.error.remote_daemon_unreachable',
    unknown: 'machines.error.unknown',
  };
  const title = t(keyMap[errorCode ?? 'unknown']);
  const detail = errorMessage?.trim() || undefined;
  return { title, detail };
}
