import { spawn } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import type { Readable } from 'node:stream';
import type {
  MachineErrorCode,
  MachineRuntimeState,
  SshMachineProfile,
} from '../shared/ipc.js';
import { validateMachinePort, validateSshTarget } from './config.js';
import {
  probeDaemonHealthDetailed,
  type DaemonHealthProbeResult,
} from './daemonHealth.js';
import { detectOpenSshBinary, type OpenSshDetectionResult } from './sshConfig.js';

export const SSH_RECONNECT_BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000] as const;
export const DEFAULT_SSH_CONNECT_TIMEOUT_MS = 12_000;
export const DEFAULT_SSH_CONNECT_POLL_INTERVAL_MS = 200;
export const DEFAULT_SSH_HEALTH_PROBE_TIMEOUT_MS = 1_500;
export const DEFAULT_SSH_STOP_KILL_GRACE_MS = 1_500;

const MAX_CAPTURED_STDERR_BYTES = 8_192;
const STDERR_FLUSH_WAIT_MS = 50;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const BEARER_TOKEN_RE = /\b(Bearer\s+)[^\s'",;]+/gi;
const TOKEN_PARAM_RE = /([?&](?:token|auth_?token|access_token)=)[^&\s'"]+/gi;
const PASSWORD_KV_RE = /(\b(?:password|passwd|passphrase)\s*[:=]\s*)[^\s'",;]+/gi;

export interface ManagedSshProcess extends EventEmitter {
  readonly pid?: number;
  readonly killed?: boolean;
  readonly exitCode?: number | null;
  readonly stdout: Readable | EventEmitter | null;
  readonly stderr: Readable | EventEmitter | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type SshProcessSpawner = (
  command: string,
  args: readonly string[],
  options: { windowsHide: true; stdio: ['ignore', 'pipe', 'pipe'] },
) => ManagedSshProcess;

export interface SshTunnelManagerOptions {
  detectSsh?: () => OpenSshDetectionResult;
  allocatePort?: () => Promise<number>;
  spawnProcess?: SshProcessSpawner;
  probeHealth?: (
    baseUrl: string,
    authToken?: string,
    timeoutMs?: number,
  ) => Promise<DaemonHealthProbeResult>;
  backoffDelaysMs?: readonly number[];
  connectTimeoutMs?: number;
  connectPollIntervalMs?: number;
  healthProbeTimeoutMs?: number;
  stopKillGraceMs?: number;
  onStateChange?: (state: MachineRuntimeState) => void;
}

interface ActiveTunnelSession {
  machine: SshMachineProfile;
  epoch: number;
  localPort: number;
  resolvedUrl: string;
  child: ManagedSshProcess;
  stoppedByManager: boolean;
  exited: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  spawnErrorCode: string | undefined;
  spawnErrorMessage: string | undefined;
  stderrChunks: string[];
  stderrBytes: number;
  exitPromise: Promise<void>;
  resolveExit: () => void;
}

/**
 * Allocates a guaranteed-free ephemeral local TCP port on `127.0.0.1` by binding `:0`
 * and closing the probe socket cleanly before spawning OpenSSH `-L`.
 */
export function allocateLocalPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.once('error', (err) => {
      try {
        server.close();
      } catch {
        // Ignore close error on failed bind
      }
      rejectPort(err);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((closeErr) => {
        if (closeErr) {
          rejectPort(closeErr);
        } else if (port > 0 && port <= 65535) {
          resolvePort(port);
        } else {
          rejectPort(new Error('Failed to allocate a free local TCP port.'));
        }
      });
    });
  });
}

/**
 * Builds the non-interactive, zero-shell argument vector for OpenSSH local port forwarding.
 */
export function buildSshTunnelArgs(options: {
  sshTarget: string;
  sshPort?: number;
  localPort: number;
  remotePort: number;
}): string[] {
  const target = validateSshTarget(options.sshTarget);
  const localPort = validateMachinePort(options.localPort, 'Local tunnel port');
  const remotePort = validateMachinePort(options.remotePort, 'Remote daemon port');
  const sshPort =
    options.sshPort !== undefined ? validateMachinePort(options.sshPort, 'SSH port') : undefined;

  const args: string[] = [
    '-N',
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    '-o',
    'ControlPersist=no',
  ];
  if (sshPort !== undefined) {
    args.push('-p', String(sshPort));
  }
  args.push(
    '-L',
    `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    '--',
    target,
  );
  return args;
}

/**
 * Extracts a concise, sanitized summary from OpenSSH `stderr` output, stripping ANSI codes,
 * redacting bearer tokens/passwords, and prioritizing real error lines over host-key notices.
 */
export function sanitizeSshStderr(rawStderr: string): string {
  if (!rawStderr) return '';
  const cleaned = rawStderr
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r/g, '\n')
    .replace(BEARER_TOKEN_RE, '$1[REDACTED]')
    .replace(TOKEN_PARAM_RE, '$1[REDACTED]')
    .replace(PASSWORD_KV_RE, '$1[REDACTED]');

  const lines = cleaned
    .split('\n')
    .map((line) => line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) return '';

  const nonBannerLines = lines.filter(
    (line) => !/^Warning:\s+Permanently added\b/i.test(line),
  );
  const chosen = (nonBannerLines.length > 0 ? nonBannerLines : lines).slice(-3);
  const joined = chosen.join(' | ');
  return joined.length > 240 ? `${joined.slice(0, 237)}...` : joined;
}

function defaultSpawnProcess(
  command: string,
  args: readonly string[],
  options: { windowsHide: true; stdio: ['ignore', 'pipe', 'pipe'] },
): ManagedSshProcess {
  return spawn(command, [...args], options);
}

function delayMs(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settled = false;
  let resolveFn!: () => void;
  const promise = new Promise<void>((res) => {
    resolveFn = res;
    timer = setTimeout(() => {
      timer = null;
      if (!settled) {
        settled = true;
        res();
      }
    }, ms);
    timer.unref?.();
  });
  return {
    promise,
    cancel: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!settled) {
        settled = true;
        resolveFn();
      }
    },
  };
}

/**
 * Manages a single active OpenSSH local port-forwarding tunnel with:
 * - Dynamic ephemeral local ports (`127.0.0.1:0`), zero fixed-port conflicts
 * - Strict array-argument `spawn` (no shell, `windowsHide: true`)
 * - Strictly isolated per-machine `authToken` health probing
 * - Precise error classification (`ssh_missing`, `ssh_failed`, `auth_failed`, `remote_daemon_unreachable`)
 * - Bounded exponential backoff reconnect (`2s -> 4s -> 8s -> 15s -> 30s`) on unexpected exit
 * - Immediate wake-up probe/reconnect on OS resume (`handleSystemResume`)
 * - Monotonic epoch/generation guards against concurrent switch races and thorough shutdown cleanup
 */
export class SshTunnelManager {
  private readonly detectSsh: () => OpenSshDetectionResult;
  private readonly allocatePort: () => Promise<number>;
  private readonly spawnProcess: SshProcessSpawner;
  private readonly probeHealth: (
    baseUrl: string,
    authToken?: string,
    timeoutMs?: number,
  ) => Promise<DaemonHealthProbeResult>;
  private readonly backoffDelaysMs: readonly number[];
  private readonly connectTimeoutMs: number;
  private readonly connectPollIntervalMs: number;
  private readonly healthProbeTimeoutMs: number;
  private readonly stopKillGraceMs: number;
  private readonly listeners = new Set<(state: MachineRuntimeState) => void>();

  private generation = 0;
  private disposed = false;
  private resumeInFlight = false;
  private activeMachine: SshMachineProfile | null = null;
  private activeSession: ActiveTunnelSession | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private state: MachineRuntimeState = {
    machineId: '',
    status: 'disconnected',
    reconnectAttempt: 0,
  };

  constructor(options: SshTunnelManagerOptions = {}) {
    this.detectSsh = options.detectSsh ?? (() => detectOpenSshBinary());
    this.allocatePort = options.allocatePort ?? allocateLocalPort;
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess;
    this.probeHealth = options.probeHealth ?? probeDaemonHealthDetailed;
    this.backoffDelaysMs = options.backoffDelaysMs ?? SSH_RECONNECT_BACKOFF_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_SSH_CONNECT_TIMEOUT_MS;
    this.connectPollIntervalMs =
      options.connectPollIntervalMs ?? DEFAULT_SSH_CONNECT_POLL_INTERVAL_MS;
    this.healthProbeTimeoutMs =
      options.healthProbeTimeoutMs ?? DEFAULT_SSH_HEALTH_PROBE_TIMEOUT_MS;
    this.stopKillGraceMs = options.stopKillGraceMs ?? DEFAULT_SSH_STOP_KILL_GRACE_MS;
    if (options.onStateChange) {
      this.listeners.add(options.onStateChange);
    }
  }

  getState(): MachineRuntimeState {
    return { ...this.state };
  }

  getActiveMachine(): SshMachineProfile | null {
    return this.activeMachine ? { ...this.activeMachine } : null;
  }

  onStateChange(listener: (state: MachineRuntimeState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitState(next: MachineRuntimeState): MachineRuntimeState {
    this.state = { ...next };
    const snapshot = this.getState();
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // Isolate listener failures
      }
    }
    return snapshot;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async terminateSession(session: ActiveTunnelSession | null): Promise<void> {
    if (!session) return;
    session.stoppedByManager = true;
    if (this.activeSession === session) {
      this.activeSession = null;
    }
    if (session.exited) {
      return;
    }

    try {
      session.child.kill('SIGTERM');
    } catch {
      // Child may already have exited
    }

    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
    const gracePromise = new Promise<void>((res) => {
      forceKillTimer = setTimeout(() => {
        forceKillTimer = null;
        if (!session.exited) {
          try {
            session.child.kill('SIGKILL');
          } catch {
            // Ignore final kill error
          }
        }
        res();
      }, this.stopKillGraceMs);
      forceKillTimer.unref?.();
    });

    await Promise.race([session.exitPromise, gracePromise]);
    if (forceKillTimer !== null) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
  }

  /**
   * Connects to the specified SSH machine profile, tearing down any prior tunnel cleanly
   * and guarding against concurrent switches with a monotonic epoch counter.
   */
  async connect(machine: SshMachineProfile): Promise<MachineRuntimeState> {
    if (this.disposed) {
      return this.getState();
    }
    const epoch = ++this.generation;
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.activeMachine = { ...machine };

    const previousSession = this.activeSession;
    this.activeSession = null;
    await this.terminateSession(previousSession);

    if (epoch !== this.generation || this.disposed) {
      return this.getState();
    }

    this.emitState({
      machineId: machine.id,
      status: 'connecting',
      reconnectAttempt: 0,
    });

    return this.establishTunnel(machine, epoch, 0, false);
  }

  /**
   * Immediately cancels any pending backoff timer and reconnects the currently active SSH machine.
   */
  async reconnect(): Promise<MachineRuntimeState> {
    if (this.disposed || !this.activeMachine) {
      return this.getState();
    }
    return this.connect(this.activeMachine);
  }

  /**
   * Handles OS sleep/hibernate wake-up (`powerMonitor.on('resume')`):
   * - If awaiting a reconnect backoff timer, cancels the wait and reconnects immediately.
   * - If connected, runs an immediate health probe; if the tunnel went stale during sleep,
   *   tears it down and immediately launches a fresh tunnel.
   * - If in a transient error state, immediately retries connection.
   */
  async handleSystemResume(): Promise<MachineRuntimeState | null> {
    if (this.disposed || !this.activeMachine || this.resumeInFlight) {
      return null;
    }
    const machine = { ...this.activeMachine };
    const epoch = this.generation;
    this.resumeInFlight = true;

    try {
      if (this.reconnectTimer !== null) {
        this.clearReconnectTimer();
        const nextEpoch = ++this.generation;
        return await this.runReconnectAttempt(machine, nextEpoch);
      }

      const session = this.activeSession;
      if (session && !session.exited && this.state.status === 'connected') {
        const probe = await this.probeHealth(
          session.resolvedUrl,
          machine.authToken,
          this.healthProbeTimeoutMs,
        );
        if (epoch !== this.generation || this.disposed) {
          return null;
        }
        if (probe.status === 'ok' && !session.exited && this.activeSession === session) {
          return this.getState();
        }
        if (probe.status === 'auth_failed') {
          this.clearReconnectTimer();
          const nextEpoch = ++this.generation;
          await this.terminateSession(session);
          if (nextEpoch !== this.generation || this.disposed) return null;
          return this.emitState({
            machineId: machine.id,
            status: 'error',
            resolvedUrl: session.resolvedUrl,
            errorCode: 'auth_failed',
            errorMessage: probe.errorMessage ?? 'Authentication failed.',
            reconnectAttempt: 0,
          });
        }

        // Stale or exited tunnel after OS suspend: cancel any concurrent reconnect timer,
        // bump generation so old exit handlers cannot spawn a second tunnel, tear down, and reconnect.
        this.clearReconnectTimer();
        const nextEpoch = ++this.generation;
        await this.terminateSession(session);
        if (nextEpoch !== this.generation || this.disposed) return null;
        this.reconnectAttempt = 0;
        this.emitState({
          machineId: machine.id,
          status: 'reconnecting',
          errorCode: 'remote_daemon_unreachable',
          errorMessage: 'Connection became stale after system resume; reconnecting...',
          reconnectAttempt: 1,
        });
        return await this.runReconnectAttempt(machine, nextEpoch);
      }

      if (
        this.state.status === 'error' &&
        (this.state.errorCode === 'ssh_failed' ||
          this.state.errorCode === 'remote_daemon_unreachable')
      ) {
        return await this.connect(machine);
      }

      return this.getState();
    } finally {
      this.resumeInFlight = false;
    }
  }

  /**
   * Stops any active tunnel and pending reconnect timers without disposing the manager instance.
   */
  async stop(): Promise<void> {
    const stopGeneration = ++this.generation;
    this.clearReconnectTimer();
    const prevMachineId = this.activeMachine?.id ?? this.state.machineId;
    this.activeMachine = null;
    this.reconnectAttempt = 0;

    const session = this.activeSession;
    this.activeSession = null;
    await this.terminateSession(session);

    if (
      stopGeneration === this.generation &&
      !this.disposed &&
      this.state.status !== 'disconnected'
    ) {
      this.emitState({
        machineId: prevMachineId,
        status: 'disconnected',
        reconnectAttempt: 0,
      });
    }
  }

  /**
   * Permanently disposes the manager on application shutdown, ensuring managed `ssh`
   * child processes, timers, and listeners are completely cleaned up.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.generation += 1;
    this.clearReconnectTimer();
    this.activeMachine = null;
    this.reconnectAttempt = 0;

    const session = this.activeSession;
    this.activeSession = null;
    await this.terminateSession(session);
    this.listeners.clear();
  }

  private scheduleReconnect(
    machine: SshMachineProfile,
    epoch: number,
    errorCode: MachineErrorCode,
    errorMessage: string,
  ): MachineRuntimeState {
    if (epoch !== this.generation || this.disposed) {
      return this.getState();
    }
    this.clearReconnectTimer();
    const nextAttempt = this.reconnectAttempt + 1;
    this.reconnectAttempt = nextAttempt;
    const delayIdx = Math.min(nextAttempt - 1, this.backoffDelaysMs.length - 1);
    const backoffMs = this.backoffDelaysMs[delayIdx] ?? 30_000;

    const state = this.emitState({
      machineId: machine.id,
      status: 'reconnecting',
      errorCode,
      errorMessage,
      reconnectAttempt: nextAttempt,
    });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.runReconnectAttempt(machine, epoch);
    }, backoffMs);
    this.reconnectTimer.unref?.();

    return state;
  }

  private async runReconnectAttempt(
    machine: SshMachineProfile,
    epoch: number,
  ): Promise<MachineRuntimeState> {
    if (epoch !== this.generation || this.disposed) {
      return this.getState();
    }
    const attempt = Math.max(1, this.reconnectAttempt);
    this.emitState({
      machineId: machine.id,
      status: 'reconnecting',
      reconnectAttempt: attempt,
    });
    return this.establishTunnel(machine, epoch, attempt, true);
  }

  private async establishTunnel(
    machine: SshMachineProfile,
    epoch: number,
    attempt: number,
    isReconnect: boolean,
  ): Promise<MachineRuntimeState> {
    const ssh = this.detectSsh();
    if (epoch !== this.generation || this.disposed) {
      return this.getState();
    }
    if (!ssh.available || !ssh.path) {
      return this.emitState({
        machineId: machine.id,
        status: 'error',
        errorCode: 'ssh_missing',
        errorMessage: 'OpenSSH client (ssh) was not found on this system.',
        reconnectAttempt: attempt,
      });
    }

    let localPort: number;
    try {
      localPort = await this.allocatePort();
    } catch (err) {
      if (epoch !== this.generation || this.disposed) {
        return this.getState();
      }
      const message = err instanceof Error ? err.message : String(err);
      if (isReconnect) {
        return this.scheduleReconnect(machine, epoch, 'unknown', message);
      }
      return this.emitState({
        machineId: machine.id,
        status: 'error',
        errorCode: 'unknown',
        errorMessage: `Failed to allocate local tunnel port: ${message}`,
        reconnectAttempt: attempt,
      });
    }

    if (epoch !== this.generation || this.disposed) {
      return this.getState();
    }

    let args: string[];
    try {
      args = buildSshTunnelArgs({
        sshTarget: machine.sshTarget,
        sshPort: machine.sshPort,
        localPort,
        remotePort: machine.remotePort,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return this.emitState({
        machineId: machine.id,
        status: 'error',
        errorCode: 'ssh_failed',
        errorMessage: message,
        reconnectAttempt: attempt,
      });
    }

    if (this.activeSession) {
      const residual = this.activeSession;
      this.activeSession = null;
      await this.terminateSession(residual);
      if (epoch !== this.generation || this.disposed) {
        return this.getState();
      }
    }

    const resolvedUrl = `http://127.0.0.1:${localPort}`;
    let child: ManagedSshProcess;
    try {
      child = this.spawnProcess(ssh.path, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const errno = (err as NodeJS.ErrnoException | null)?.code;
      const errorCode: MachineErrorCode = errno === 'ENOENT' ? 'ssh_missing' : 'ssh_failed';
      const message = err instanceof Error ? err.message : String(err);
      if (isReconnect && errorCode !== 'ssh_missing') {
        return this.scheduleReconnect(machine, epoch, errorCode, message);
      }
      return this.emitState({
        machineId: machine.id,
        status: 'error',
        errorCode,
        errorMessage: message,
        reconnectAttempt: attempt,
      });
    }

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((res) => {
      resolveExit = res;
    });

    const session: ActiveTunnelSession = {
      machine: { ...machine },
      epoch,
      localPort,
      resolvedUrl,
      child,
      stoppedByManager: false,
      exited: false,
      exitCode: null,
      exitSignal: null,
      spawnErrorCode: undefined,
      spawnErrorMessage: undefined,
      stderrChunks: [],
      stderrBytes: 0,
      exitPromise,
      resolveExit,
    };

    const appendStderr = (chunk: unknown) => {
      if (session.stderrBytes >= MAX_CAPTURED_STDERR_BYTES) return;
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
      if (!text) return;
      const remaining = MAX_CAPTURED_STDERR_BYTES - session.stderrBytes;
      const sliced = text.length > remaining ? text.slice(0, remaining) : text;
      session.stderrChunks.push(sliced);
      session.stderrBytes += Buffer.byteLength(sliced, 'utf8');
    };

    session.child.stderr?.on('data', appendStderr);
    // Drain stdout so ssh never blocks on a full pipe buffer
    session.child.stdout?.on('data', () => {});

    let connected = false;
    let settledExit = false;
    let exitFlushWait: { promise: Promise<void>; cancel: () => void } | null = null;

    const finalizeExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
      spawnErr?: NodeJS.ErrnoException,
    ) => {
      if (settledExit) return;
      settledExit = true;
      exitFlushWait?.cancel();
      exitFlushWait = null;
      session.exited = true;
      session.exitCode = code;
      session.exitSignal = signal;
      if (spawnErr) {
        session.spawnErrorCode = spawnErr.code;
        session.spawnErrorMessage = spawnErr.message;
      }
      session.resolveExit();

      if (this.activeSession === session) {
        this.activeSession = null;
      }

      // Trigger automatic exponential-backoff reconnect ONLY when a live connected tunnel drops unexpectedly
      if (
        connected &&
        !session.stoppedByManager &&
        !this.disposed &&
        session.epoch === this.generation
      ) {
        const stderrSummary = sanitizeSshStderr(session.stderrChunks.join(''));
        const detail =
          stderrSummary ||
          (signal
            ? `SSH tunnel terminated by signal ${signal}.`
            : `SSH tunnel exited unexpectedly (code ${code ?? 'unknown'}).`);
        this.scheduleReconnect(session.machine, session.epoch, 'ssh_failed', detail);
      }
    };

    session.child.once('error', (err: NodeJS.ErrnoException) => {
      finalizeExit(null, null, err);
    });
    session.child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      finalizeExit(code, signal);
    });
    session.child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      // Allow a brief flush window for stderr / 'close' event before settling exit
      exitFlushWait = delayMs(STDERR_FLUSH_WAIT_MS);
      void exitFlushWait.promise.then(() => {
        finalizeExit(code, signal);
      });
    });

    if (epoch !== this.generation || this.disposed) {
      await this.terminateSession(session);
      return this.getState();
    }
    if (this.activeSession && this.activeSession !== session) {
      const residual = this.activeSession;
      this.activeSession = null;
      await this.terminateSession(residual);
      if (epoch !== this.generation || this.disposed) {
        await this.terminateSession(session);
        return this.getState();
      }
    }

    this.activeSession = session;

    // Wait for forwarded port + remote 24hours daemon health check
    const deadline = Date.now() + this.connectTimeoutMs;
    while (true) {
      if (epoch !== this.generation || this.disposed) {
        await this.terminateSession(session);
        return this.getState();
      }

      if (session.exited) {
        return this.handleStartupExit(session, epoch, attempt, isReconnect);
      }

      const remainingMs = Math.max(100, deadline - Date.now());
      const probeTimeout = Math.min(this.healthProbeTimeoutMs, remainingMs);
      const probeOrExit = await Promise.race([
        this.probeHealth(resolvedUrl, machine.authToken, probeTimeout).then((probe) => ({
          kind: 'probe' as const,
          probe,
        })),
        session.exitPromise.then(() => ({ kind: 'exited' as const })),
      ]);

      if (epoch !== this.generation || this.disposed) {
        await this.terminateSession(session);
        return this.getState();
      }

      if (probeOrExit.kind === 'exited' || session.exited) {
        return this.handleStartupExit(session, epoch, attempt, isReconnect);
      }

      const probe = probeOrExit.probe;

      if (probe.status === 'ok') {
        connected = true;
        this.reconnectAttempt = 0;
        return this.emitState({
          machineId: machine.id,
          status: 'connected',
          resolvedUrl,
          reconnectAttempt: 0,
        });
      }

      if (probe.status === 'auth_failed') {
        await this.terminateSession(session);
        if (epoch !== this.generation || this.disposed) {
          return this.getState();
        }
        return this.emitState({
          machineId: machine.id,
          status: 'error',
          resolvedUrl,
          errorCode: 'auth_failed',
          errorMessage:
            probe.errorMessage ?? 'Authentication failed against remote 24hours daemon.',
          reconnectAttempt: attempt,
        });
      }

      if (Date.now() >= deadline) {
        // SSH tunnel process stayed alive, but no 24hours daemon responded on the forwarded remote port
        await this.terminateSession(session);
        if (epoch !== this.generation || this.disposed) {
          return this.getState();
        }
        const detail = `SSH tunnel connected, but no 24hours daemon responded on remote port ${machine.remotePort}.`;
        if (isReconnect) {
          return this.scheduleReconnect(machine, epoch, 'remote_daemon_unreachable', detail);
        }
        return this.emitState({
          machineId: machine.id,
          status: 'error',
          resolvedUrl,
          errorCode: 'remote_daemon_unreachable',
          errorMessage: detail,
          reconnectAttempt: attempt,
        });
      }

      const sleepMs = Math.min(this.connectPollIntervalMs, Math.max(1, deadline - Date.now()));
      const wait = delayMs(sleepMs);
      await Promise.race([wait.promise, session.exitPromise]);
      wait.cancel();
    }
  }

  private handleStartupExit(
    session: ActiveTunnelSession,
    epoch: number,
    attempt: number,
    isReconnect: boolean,
  ): MachineRuntimeState {
    if (epoch !== this.generation || this.disposed) {
      return this.getState();
    }
    const isMissing = session.spawnErrorCode === 'ENOENT';
    const errorCode: MachineErrorCode = isMissing ? 'ssh_missing' : 'ssh_failed';
    const stderrSummary = sanitizeSshStderr(session.stderrChunks.join(''));
    const detail = isMissing
      ? 'OpenSSH client (ssh) could not be executed (ENOENT).'
      : stderrSummary ||
        session.spawnErrorMessage ||
        (session.exitSignal
          ? `SSH tunnel terminated by signal ${session.exitSignal}.`
          : `SSH tunnel exited with code ${session.exitCode ?? 'unknown'}.`);

    if (isReconnect && !isMissing) {
      return this.scheduleReconnect(session.machine, epoch, errorCode, detail);
    }

    return this.emitState({
      machineId: session.machine.id,
      status: 'error',
      errorCode,
      errorMessage: detail,
      reconnectAttempt: attempt,
    });
  }
}
