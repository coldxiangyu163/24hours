import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from '@24hours/shared';
import {
  LOCAL_MACHINE_ID,
  type DaemonInfo,
  type DaemonTargetConfig,
  type HttpMachineProfile,
  type LocalMachineProfile,
  type MachineProfile,
  type MachineRuntimeState,
  type MachineStateChangeEvent,
  type MachinesListResult,
  type RemoveMachineResult,
  type SaveMachineInput,
  type SaveMachineResult,
  type SelectMachineResult,
  type SshDiscoveryResult,
  type SshMachineProfile,
} from '../shared/ipc.js';
import {
  normalizeDaemonTargetConfig,
  removeMachineFromConfig,
  syncConfigWithLegacyDaemonTarget,
  upsertMachineInConfig,
  type DesktopConfig,
} from './config.js';
import {
  probeDaemonHealthDetailed,
  type DaemonHealthProbeResult,
} from './daemonHealth.js';
import { discoverSshEnvironment } from './sshConfig.js';
import { SshTunnelManager } from './sshTunnelManager.js';

export interface MachineDaemonBridgeLike {
  getInfo?: () => DaemonInfo;
  refreshInfo?: () => Promise<DaemonInfo>;
  startOrConnect: (
    config: DaemonTargetConfig,
    options?: { respectEnvOverrides?: boolean },
  ) => Promise<DaemonInfo | void>;
  switchTarget?: (config: DaemonTargetConfig) => Promise<DaemonInfo>;
  setRemoteState?: (options: {
    url?: string;
    authToken?: string;
    connected: boolean;
    error?: string;
  }) => DaemonInfo;
  stop?: () => Promise<void>;
}

export interface MachineControllerOptions {
  getConfig: () => DesktopConfig;
  setConfig: (next: DesktopConfig) => void;
  saveConfig: (next: DesktopConfig) => void;
  daemonBridge: MachineDaemonBridgeLike;
  sshTunnelManager?: SshTunnelManager;
  probeHealth?: (
    baseUrl: string,
    authToken?: string,
    timeoutMs?: number,
  ) => Promise<DaemonHealthProbeResult>;
  discoverSsh?: () => SshDiscoveryResult;
  onStateChange?: (event: MachineStateChangeEvent) => void;
}

const FALLBACK_DAEMON_INFO: DaemonInfo = {
  url: '',
  mode: 'embedded',
  embedded: false,
  connected: false,
  dataDir: '',
  dbPath: '',
};

function findMachineById(config: DesktopConfig, machineId: string): MachineProfile | undefined {
  return config.machines.find((m) => m.id === machineId);
}

function buildLocalDaemonTarget(config: DesktopConfig, localMachine?: LocalMachineProfile): DaemonTargetConfig {
  return {
    mode: 'local',
    url: undefined,
    host: localMachine?.host || config.daemon.host || DEFAULT_DAEMON_HOST,
    port: localMachine?.port ?? config.daemon.port ?? DEFAULT_DAEMON_PORT,
    authToken:
      localMachine?.authToken ??
      (config.daemon.mode === 'local' ? config.daemon.authToken : undefined),
  };
}

/**
 * Coordinates desktop machine profiles (`local`, `ssh`, `http`), managed SSH tunnels,
 * `DaemonBridge` synchronization, legacy `daemon:setTarget` backward compatibility,
 * strict per-machine `authToken` isolation, and monotonic epoch race protection.
 */
export class MachineController {
  private readonly getConfig: () => DesktopConfig;
  private readonly setConfig: (next: DesktopConfig) => void;
  private readonly saveConfig: (next: DesktopConfig) => void;
  private readonly daemonBridge: MachineDaemonBridgeLike;
  private readonly sshTunnelManager: SshTunnelManager;
  private readonly probeHealth: (
    baseUrl: string,
    authToken?: string,
    timeoutMs?: number,
  ) => Promise<DaemonHealthProbeResult>;
  private readonly discoverSsh: () => SshDiscoveryResult;
  private readonly onStateChange?: (event: MachineStateChangeEvent) => void;
  private readonly unsubscribeTunnel: () => void;

  private selectionEpoch = 0;
  private activeSshEpoch: number | null = null;
  private activeSshMachine: SshMachineProfile | null = null;
  private envRemoteOverride: { url: string; authToken?: string } | null = null;
  private disposed = false;
  private runtime: MachineRuntimeState = {
    machineId: LOCAL_MACHINE_ID,
    status: 'disconnected',
    reconnectAttempt: 0,
  };

  constructor(options: MachineControllerOptions) {
    this.getConfig = options.getConfig;
    this.setConfig = options.setConfig;
    this.saveConfig = options.saveConfig;
    this.daemonBridge = options.daemonBridge;
    this.sshTunnelManager = options.sshTunnelManager ?? new SshTunnelManager();
    this.probeHealth = options.probeHealth ?? probeDaemonHealthDetailed;
    this.discoverSsh = options.discoverSsh ?? (() => discoverSshEnvironment());
    this.onStateChange = options.onStateChange;

    this.unsubscribeTunnel = this.sshTunnelManager.onStateChange((tunnelState) => {
      this.handleTunnelStateChange(tunnelState);
    });
  }

  private safeGetDaemonInfo(): DaemonInfo {
    const info = this.daemonBridge.getInfo?.();
    if (info && typeof info === 'object') {
      return { ...info };
    }
    return { ...FALLBACK_DAEMON_INFO };
  }

  private syncRemoteDaemonBridge(options: {
    url?: string;
    authToken?: string;
    connected: boolean;
    error?: string;
  }): DaemonInfo {
    if (typeof this.daemonBridge.setRemoteState === 'function') {
      return this.daemonBridge.setRemoteState(options);
    }
    return {
      ...this.safeGetDaemonInfo(),
      url: options.url ?? '',
      mode: 'remote',
      embedded: false,
      connected: options.connected,
      authToken: options.authToken,
      ...(options.error ? { error: options.error } : {}),
    };
  }

  private emitStateChange(
    activeMachineId: string,
    runtime: MachineRuntimeState,
    daemonInfo: DaemonInfo,
  ): void {
    this.runtime = { ...runtime };
    if (this.disposed) return;
    this.onStateChange?.({
      activeMachineId,
      runtime: { ...runtime },
      daemonInfo: { ...daemonInfo },
    });
  }

  private handleTunnelStateChange(tunnelState: MachineRuntimeState): void {
    if (this.disposed) return;
    const sshMachine = this.activeSshMachine;
    if (
      !sshMachine ||
      this.activeSshEpoch !== this.selectionEpoch ||
      tunnelState.machineId !== sshMachine.id
    ) {
      return;
    }

    const daemonInfo = this.syncRemoteDaemonBridge({
      url: tunnelState.resolvedUrl ?? '',
      authToken: sshMachine.authToken,
      connected: tunnelState.status === 'connected',
      error: tunnelState.errorMessage,
    });
    this.emitStateChange(sshMachine.id, tunnelState, daemonInfo);
  }

  /**
   * Initializes the active machine on Electron startup:
   * - Respects `TWENTYFOUR_REMOTE_URL` env override when explicitly set
   * - Connects `local` or `http` synchronously
   * - Launches `ssh` tunnel without blocking desktop window creation (or awaits if `awaitSsh: true`)
   */
  async initialize(options: { awaitSsh?: boolean } = {}): Promise<DaemonInfo> {
    const config = this.getConfig();
    const epoch = ++this.selectionEpoch;

    const envRemoteUrl = process.env.TWENTYFOUR_REMOTE_URL?.trim();
    if (envRemoteUrl) {
      const normalizedEnvUrl = envRemoteUrl.replace(/\/+$/, '');
      const envAuthToken = process.env.TWENTYFOUR_AUTH_TOKEN?.trim() || undefined;
      const activeMachineId = config.activeMachineId || LOCAL_MACHINE_ID;
      this.envRemoteOverride = {
        url: normalizedEnvUrl,
        ...(envAuthToken ? { authToken: envAuthToken } : {}),
      };
      const probe = await this.probeHealth(normalizedEnvUrl, envAuthToken, 2_500);
      if (epoch !== this.selectionEpoch || this.disposed) {
        return this.safeGetDaemonInfo();
      }
      const syntheticProfile: HttpMachineProfile = {
        id: activeMachineId,
        name: normalizedEnvUrl,
        kind: 'http',
        url: normalizedEnvUrl,
        ...(envAuthToken ? { authToken: envAuthToken } : {}),
      };
      const runtime: MachineRuntimeState = {
        ...this.probeResultToHttpRuntime(syntheticProfile, probe),
        envOverride: true,
      };
      const info = this.syncRemoteDaemonBridge({
        url: normalizedEnvUrl,
        authToken: envAuthToken,
        connected: runtime.status === 'connected',
        error: runtime.errorMessage,
      });
      this.runtime = { ...runtime };
      return info;
    }
    this.envRemoteOverride = null;

    const activeMachine =
      findMachineById(config, config.activeMachineId) ??
      findMachineById(config, LOCAL_MACHINE_ID);

    if (!activeMachine || activeMachine.kind === 'local') {
      const localTarget = buildLocalDaemonTarget(config, activeMachine);
      const started = await this.daemonBridge.startOrConnect(localTarget, {
        respectEnvOverrides: true,
      });
      const info = started ?? this.safeGetDaemonInfo();
      this.runtime = {
        machineId: LOCAL_MACHINE_ID,
        status: info.connected ? 'connected' : 'error',
        resolvedUrl: info.url || undefined,
        ...(info.connected
          ? {}
          : { errorCode: 'unknown' as const, errorMessage: info.error }),
        reconnectAttempt: 0,
      };
      return info;
    }

    if (activeMachine.kind === 'http') {
      const result = await this.connectHttpMachine(activeMachine, epoch);
      return result.daemonInfo;
    }

    // Active machine is SSH: mark remote immediately (never spawn embedded local daemon)
    const initialInfo = this.syncRemoteDaemonBridge({
      url: '',
      authToken: activeMachine.authToken,
      connected: false,
    });
    this.activeSshMachine = { ...activeMachine };
    this.activeSshEpoch = epoch;
    this.runtime = {
      machineId: activeMachine.id,
      status: 'connecting',
      reconnectAttempt: 0,
    };

    const connectPromise = this.connectSshMachine(activeMachine, epoch);
    if (options.awaitSsh) {
      const result = await connectPromise;
      return result.daemonInfo;
    }
    void connectPromise.catch(() => {});
    return initialInfo;
  }

  listMachines(): MachinesListResult {
    const config = this.getConfig();
    return {
      activeMachineId: config.activeMachineId,
      machines: structuredClone(config.machines),
      runtime: { ...this.runtime },
    };
  }

  discoverSshHosts(): SshDiscoveryResult {
    return this.discoverSsh();
  }

  async saveMachine(input: SaveMachineInput): Promise<SaveMachineResult> {
    const current = this.getConfig();
    const { config: nextConfig, machine, connectionChanged } = upsertMachineInConfig(
      current,
      input,
    );
    this.saveConfig(nextConfig);
    this.setConfig(nextConfig);

    if (nextConfig.activeMachineId === machine.id && connectionChanged) {
      const selected = await this.selectMachine(machine.id);
      return {
        machine: structuredClone(machine),
        machines: structuredClone(this.getConfig().machines),
        activeMachineId: selected.activeMachineId,
        runtime: selected.runtime,
        daemonInfo: selected.daemonInfo,
      };
    }

    return {
      machine: structuredClone(machine),
      machines: structuredClone(nextConfig.machines),
      activeMachineId: nextConfig.activeMachineId,
      runtime: { ...this.runtime },
    };
  }

  async removeMachine(machineId: string): Promise<RemoveMachineResult> {
    const current = this.getConfig();
    const { config: nextConfig, removed, wasActive } = removeMachineFromConfig(
      current,
      machineId,
    );
    this.saveConfig(nextConfig);
    this.setConfig(nextConfig);

    if (wasActive) {
      const switched = await this.selectMachine(LOCAL_MACHINE_ID);
      return {
        removedId: removed.id,
        machines: structuredClone(this.getConfig().machines),
        activeMachineId: switched.activeMachineId,
        runtime: switched.runtime,
        daemonInfo: switched.daemonInfo,
      };
    }

    return {
      removedId: removed.id,
      machines: structuredClone(nextConfig.machines),
      activeMachineId: nextConfig.activeMachineId,
      runtime: { ...this.runtime },
      daemonInfo: this.safeGetDaemonInfo(),
    };
  }

  async selectMachine(machineId: string): Promise<SelectMachineResult> {
    const targetId = typeof machineId === 'string' ? machineId.trim() : '';
    const current = this.getConfig();
    const target = findMachineById(current, targetId);
    if (!target) {
      throw new Error(`Machine not found: ${targetId}`);
    }

    const epoch = ++this.selectionEpoch;
    this.envRemoteOverride = null;

    // Persist selection and keep legacy `daemon` synced for local/http profiles
    let nextDaemon = current.daemon;
    if (target.kind === 'local') {
      nextDaemon = buildLocalDaemonTarget(current, target);
    } else if (target.kind === 'http') {
      nextDaemon = {
        ...current.daemon,
        mode: 'remote',
        url: target.url,
        authToken: target.authToken,
      };
    }
    const nextConfig: DesktopConfig = {
      ...current,
      daemon: nextDaemon,
      activeMachineId: target.id,
    };
    this.saveConfig(nextConfig);
    this.setConfig(nextConfig);

    if (target.kind === 'local') {
      return this.connectLocalMachine(target, nextDaemon, epoch);
    }
    if (target.kind === 'http') {
      return this.connectHttpMachine(target, epoch);
    }
    return this.connectSshMachine(target, epoch);
  }

  async reconnectMachine(): Promise<SelectMachineResult> {
    if (this.envRemoteOverride) {
      return this.reconnectEnvRemoteOverride();
    }
    const config = this.getConfig();
    const active = findMachineById(config, config.activeMachineId);
    if (!active) {
      return this.selectMachine(LOCAL_MACHINE_ID);
    }
    return this.selectMachine(active.id);
  }

  private async reconnectEnvRemoteOverride(): Promise<SelectMachineResult> {
    const override = this.envRemoteOverride;
    const config = this.getConfig();
    const activeMachineId = config.activeMachineId || LOCAL_MACHINE_ID;
    if (!override) {
      return this.selectMachine(activeMachineId);
    }

    const epoch = ++this.selectionEpoch;
    this.activeSshMachine = null;
    this.activeSshEpoch = null;
    await this.sshTunnelManager.stop();
    if (epoch !== this.selectionEpoch || this.disposed) {
      return {
        activeMachineId: this.getConfig().activeMachineId,
        runtime: { ...this.runtime },
        daemonInfo: this.safeGetDaemonInfo(),
      };
    }

    const connectingRuntime: MachineRuntimeState = {
      machineId: activeMachineId,
      status: 'connecting',
      resolvedUrl: override.url,
      reconnectAttempt: 0,
      envOverride: true,
    };
    const connectingInfo = this.syncRemoteDaemonBridge({
      url: override.url,
      authToken: override.authToken,
      connected: false,
    });
    this.emitStateChange(activeMachineId, connectingRuntime, connectingInfo);

    // Strictly isolated env remote authToken (never inherit local config token)
    const probe = await this.probeHealth(override.url, override.authToken, 2_500);
    if (epoch !== this.selectionEpoch || this.disposed) {
      return {
        activeMachineId: this.getConfig().activeMachineId,
        runtime: { ...this.runtime },
        daemonInfo: this.safeGetDaemonInfo(),
      };
    }

    const syntheticProfile: HttpMachineProfile = {
      id: activeMachineId,
      name: override.url,
      kind: 'http',
      url: override.url,
      ...(override.authToken ? { authToken: override.authToken } : {}),
    };
    const runtime: MachineRuntimeState = {
      ...this.probeResultToHttpRuntime(syntheticProfile, probe),
      envOverride: true,
    };
    const daemonInfo = this.syncRemoteDaemonBridge({
      url: override.url,
      authToken: override.authToken,
      connected: runtime.status === 'connected',
      error: runtime.errorMessage,
    });
    this.emitStateChange(activeMachineId, runtime, daemonInfo);
    return {
      activeMachineId,
      runtime,
      daemonInfo,
    };
  }

  /**
   * Backward-compatible handler for legacy `daemon:setTarget` IPC calls:
   * stops any managed SSH tunnel, keeps `machines` / `activeMachineId` in sync,
   * enforces strict per-target token isolation, and notifies renderer subscribers.
   */
  async applyLegacyDaemonTarget(target: DaemonTargetConfig): Promise<DaemonInfo> {
    // Validate incoming target synchronously before mutating tunnel or config state
    normalizeDaemonTargetConfig(target, this.getConfig().daemon);
    const epoch = ++this.selectionEpoch;
    this.envRemoteOverride = null;

    this.activeSshMachine = null;
    this.activeSshEpoch = null;
    await this.sshTunnelManager.stop();

    if (epoch !== this.selectionEpoch || this.disposed) {
      return this.safeGetDaemonInfo();
    }

    // Re-read the latest config after awaiting tunnel stop so concurrent saveMachine edits are preserved
    const latest = this.getConfig();
    const nextTarget = normalizeDaemonTargetConfig(target, latest.daemon);
    const { config: nextConfig, activeMachineId } = syncConfigWithLegacyDaemonTarget(
      latest,
      nextTarget,
    );

    this.saveConfig(nextConfig);
    this.setConfig(nextConfig);

    if (nextTarget.mode === 'local') {
      const localProfile = findMachineById(nextConfig, LOCAL_MACHINE_ID) as
        | LocalMachineProfile
        | undefined;
      const res = await this.connectLocalMachine(
        localProfile ?? {
          id: LOCAL_MACHINE_ID,
          name: 'Local',
          kind: 'local',
          host: nextTarget.host,
          port: nextTarget.port,
          authToken: nextTarget.authToken,
        },
        nextTarget,
        epoch,
      );
      return res.daemonInfo;
    }

    const httpProfile = findMachineById(nextConfig, activeMachineId) as
      | HttpMachineProfile
      | undefined;
    if (!httpProfile || httpProfile.kind !== 'http') {
      throw new Error('Failed to resolve migrated HTTP machine target.');
    }
    const res = await this.connectHttpMachine(httpProfile, epoch);
    return res.daemonInfo;
  }

  /**
   * Triggered on OS wake-up (`powerMonitor.on('resume')`) to immediately recover
   * active SSH tunnels or re-probe active remote HTTP machines.
   */
  async handleSystemResume(): Promise<void> {
    if (this.disposed) return;
    if (this.envRemoteOverride) {
      const override = this.envRemoteOverride;
      const activeMachineId = this.getConfig().activeMachineId || LOCAL_MACHINE_ID;
      const epoch = this.selectionEpoch;
      const probe = await this.probeHealth(override.url, override.authToken, 2_000);
      if (epoch !== this.selectionEpoch || this.disposed) return;
      const syntheticProfile: HttpMachineProfile = {
        id: activeMachineId,
        name: override.url,
        kind: 'http',
        url: override.url,
        ...(override.authToken ? { authToken: override.authToken } : {}),
      };
      const runtime: MachineRuntimeState = {
        ...this.probeResultToHttpRuntime(syntheticProfile, probe),
        envOverride: true,
      };
      const daemonInfo = this.syncRemoteDaemonBridge({
        url: override.url,
        authToken: override.authToken,
        connected: runtime.status === 'connected',
        error: runtime.errorMessage,
      });
      this.emitStateChange(activeMachineId, runtime, daemonInfo);
      return;
    }
    const config = this.getConfig();
    const active = findMachineById(config, config.activeMachineId);
    if (!active || active.kind === 'local') {
      return;
    }

    if (active.kind === 'ssh') {
      await this.sshTunnelManager.handleSystemResume();
      return;
    }

    // Active HTTP machine: fast re-probe with isolated per-machine authToken
    const epoch = this.selectionEpoch;
    const probe = await this.probeHealth(active.url, active.authToken, 2_000);
    if (epoch !== this.selectionEpoch || this.disposed) return;
    const runtime = this.probeResultToHttpRuntime(active, probe);
    const daemonInfo = this.syncRemoteDaemonBridge({
      url: active.url,
      authToken: active.authToken,
      connected: runtime.status === 'connected',
      error: runtime.errorMessage,
    });
    this.emitStateChange(active.id, runtime, daemonInfo);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.selectionEpoch += 1;
    this.activeSshMachine = null;
    this.activeSshEpoch = null;
    this.envRemoteOverride = null;
    this.unsubscribeTunnel();
    await this.sshTunnelManager.dispose();
  }

  private async connectLocalMachine(
    machine: LocalMachineProfile,
    target: DaemonTargetConfig,
    epoch: number,
  ): Promise<SelectMachineResult> {
    this.activeSshMachine = null;
    this.activeSshEpoch = null;
    await this.sshTunnelManager.stop();
    if (epoch !== this.selectionEpoch || this.disposed) {
      return {
        activeMachineId: this.getConfig().activeMachineId,
        runtime: { ...this.runtime },
        daemonInfo: this.safeGetDaemonInfo(),
      };
    }

    const info =
      typeof this.daemonBridge.switchTarget === 'function'
        ? await this.daemonBridge.switchTarget(target)
        : (await this.daemonBridge.startOrConnect(target, { respectEnvOverrides: false })) ??
          this.safeGetDaemonInfo();

    if (epoch !== this.selectionEpoch || this.disposed) {
      return {
        activeMachineId: this.getConfig().activeMachineId,
        runtime: { ...this.runtime },
        daemonInfo: this.safeGetDaemonInfo(),
      };
    }

    const runtime: MachineRuntimeState = {
      machineId: machine.id,
      status: info.connected ? 'connected' : 'error',
      resolvedUrl: info.url || undefined,
      ...(info.connected
        ? {}
        : {
            errorCode: 'unknown' as const,
            errorMessage: info.error ?? 'Local daemon is unavailable.',
          }),
      reconnectAttempt: 0,
    };
    this.emitStateChange(machine.id, runtime, info);
    return {
      activeMachineId: machine.id,
      runtime,
      daemonInfo: info,
    };
  }

  private probeResultToHttpRuntime(
    machine: HttpMachineProfile,
    probe: DaemonHealthProbeResult,
  ): MachineRuntimeState {
    if (probe.status === 'ok') {
      return {
        machineId: machine.id,
        status: 'connected',
        resolvedUrl: machine.url,
        reconnectAttempt: 0,
      };
    }
    if (probe.status === 'auth_failed') {
      return {
        machineId: machine.id,
        status: 'error',
        resolvedUrl: machine.url,
        errorCode: 'auth_failed',
        errorMessage: probe.errorMessage ?? `Authentication failed for ${machine.url}.`,
        reconnectAttempt: 0,
      };
    }
    return {
      machineId: machine.id,
      status: 'error',
      resolvedUrl: machine.url,
      errorCode: 'remote_daemon_unreachable',
      errorMessage: probe.errorMessage ?? `Remote daemon at ${machine.url} is not reachable yet.`,
      reconnectAttempt: 0,
    };
  }

  private async connectHttpMachine(
    machine: HttpMachineProfile,
    epoch: number,
  ): Promise<SelectMachineResult> {
    this.activeSshMachine = null;
    this.activeSshEpoch = null;
    await this.sshTunnelManager.stop();
    if (epoch !== this.selectionEpoch || this.disposed) {
      return {
        activeMachineId: this.getConfig().activeMachineId,
        runtime: { ...this.runtime },
        daemonInfo: this.safeGetDaemonInfo(),
      };
    }
    await this.daemonBridge.stop?.();

    if (epoch !== this.selectionEpoch || this.disposed) {
      return {
        activeMachineId: this.getConfig().activeMachineId,
        runtime: { ...this.runtime },
        daemonInfo: this.safeGetDaemonInfo(),
      };
    }

    const connectingRuntime: MachineRuntimeState = {
      machineId: machine.id,
      status: 'connecting',
      resolvedUrl: machine.url,
      reconnectAttempt: 0,
    };
    const connectingInfo = this.syncRemoteDaemonBridge({
      url: machine.url,
      authToken: machine.authToken,
      connected: false,
    });
    this.emitStateChange(machine.id, connectingRuntime, connectingInfo);

    // Strictly isolated per-machine authToken (never inherit local or process.env token)
    const probe = await this.probeHealth(machine.url, machine.authToken, 2_500);
    if (epoch !== this.selectionEpoch || this.disposed) {
      return {
        activeMachineId: this.getConfig().activeMachineId,
        runtime: { ...this.runtime },
        daemonInfo: this.safeGetDaemonInfo(),
      };
    }

    const runtime = this.probeResultToHttpRuntime(machine, probe);
    const daemonInfo = this.syncRemoteDaemonBridge({
      url: machine.url,
      authToken: machine.authToken,
      connected: runtime.status === 'connected',
      error: runtime.errorMessage,
    });
    this.emitStateChange(machine.id, runtime, daemonInfo);
    return {
      activeMachineId: machine.id,
      runtime,
      daemonInfo,
    };
  }

  private async connectSshMachine(
    machine: SshMachineProfile,
    epoch: number,
  ): Promise<SelectMachineResult> {
    await this.daemonBridge.stop?.();

    if (epoch !== this.selectionEpoch || this.disposed) {
      return {
        activeMachineId: this.getConfig().activeMachineId,
        runtime: { ...this.runtime },
        daemonInfo: this.safeGetDaemonInfo(),
      };
    }

    this.activeSshMachine = { ...machine };
    this.activeSshEpoch = epoch;
    this.syncRemoteDaemonBridge({
      url: '',
      authToken: machine.authToken,
      connected: false,
    });

    const finalState = await this.sshTunnelManager.connect(machine);
    if (epoch !== this.selectionEpoch || this.disposed) {
      return {
        activeMachineId: this.getConfig().activeMachineId,
        runtime: { ...this.runtime },
        daemonInfo: this.safeGetDaemonInfo(),
      };
    }

    const daemonInfo = this.safeGetDaemonInfo();
    return {
      activeMachineId: machine.id,
      runtime: finalState,
      daemonInfo,
    };
  }
}
