import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { HOOK_ENV_VARS } from '@24hours/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { exposedBridges, ipcInvokeMock, ipcOnListeners, startDaemonServerMock } = vi.hoisted(() => ({
  exposedBridges: new Map<string, unknown>(),
  ipcInvokeMock: vi.fn(),
  ipcOnListeners: new Map<string, Set<(...args: unknown[]) => void>>(),
  startDaemonServerMock: vi.fn(),
}));

vi.mock('@24hours/daemon', () => ({
  startDaemonServer: startDaemonServerMock,
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn(() => tmpdir()),
    getAppPath: vi.fn(() => tmpdir()),
  },
  contextBridge: {
    exposeInMainWorld: vi.fn((key: string, api: unknown) => {
      exposedBridges.set(key, api);
    }),
  },
  ipcRenderer: {
    invoke: ipcInvokeMock,
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      const set = ipcOnListeners.get(channel) ?? new Set();
      set.add(listener);
      ipcOnListeners.set(channel, set);
    }),
    removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      ipcOnListeners.get(channel)?.delete(listener);
    }),
  },
  screen: {
    getAllDisplays: vi.fn(() => []),
    getPrimaryDisplay: vi.fn(() => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } })),
  },
  webUtils: {
    getPathForFile: vi.fn(() => ''),
  },
}));

import { DEFAULT_DESKTOP_CONFIG, type DesktopConfig } from '../src/main/config.js';
import { DaemonBridge, probeDaemonHealthDetailed } from '../src/main/daemonBridge.js';
import { MachineController } from '../src/main/machineController.js';
import {
  SSH_RECONNECT_BACKOFF_MS,
  SshTunnelManager,
  allocateLocalPort,
  buildSshTunnelArgs,
  sanitizeSshStderr,
  type ManagedSshProcess,
} from '../src/main/sshTunnelManager.js';
import {
  IPC_CHANNELS,
  LOCAL_MACHINE_ID,
  type MachineRuntimeState,
  type MachineStateChangeEvent,
  type SshMachineProfile,
  type TwentyFourHoursBridge,
} from '../src/shared/ipc.js';
import '../src/preload/index.js';

class MockSshChild extends EventEmitter implements ManagedSshProcess {
  pid = 42424;
  killed = false;
  exitCode: number | null = null;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killSignals: Array<NodeJS.Signals | number | undefined> = [];
  autoCloseOnKill: boolean;

  constructor(options: { autoCloseOnKill?: boolean } = {}) {
    super();
    this.autoCloseOnKill = options.autoCloseOnKill ?? true;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignals.push(signal);
    if (this.autoCloseOnKill && this.exitCode === null) {
      this.exitCode = 0;
      queueMicrotask(() => {
        this.emit('close', 0, typeof signal === 'string' ? signal : 'SIGTERM');
      });
    }
    return true;
  }

  crashWith(stderrText: string, code: number = 255): void {
    if (stderrText) {
      this.stderr.emit('data', Buffer.from(stderrText, 'utf8'));
    }
    this.exitCode = code;
    this.emit('close', code, null);
  }
}

const SAMPLE_SSH_MACHINE: SshMachineProfile = {
  id: 'ssh_prod',
  name: 'Prod Linux Box',
  kind: 'ssh',
  sshTarget: 'ops@prod-host',
  sshPort: 2222,
  remotePort: 24042,
  authToken: 'prod-only-token',
};

describe('SshTunnelManager lifecycle, error classification, backoff, resume, and race guards', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('allocates a genuinely free ephemeral local port on 127.0.0.1 and builds exact zero-shell SSH args', async () => {
    const busyServer = createServer();
    await new Promise<void>((res) => busyServer.listen(0, '127.0.0.1', () => res()));
    const busyPort = (busyServer.address() as { port: number }).port;
    try {
      const freePort = await allocateLocalPort();
      expect(Number.isInteger(freePort)).toBe(true);
      expect(freePort).toBeGreaterThan(0);
      expect(freePort).toBeLessThanOrEqual(65535);
      expect(freePort).not.toBe(busyPort);
    } finally {
      await new Promise<void>((res) => busyServer.close(() => res()));
    }

    const argsWithPort = buildSshTunnelArgs({
      sshTarget: 'ops@prod-host',
      sshPort: 2222,
      localPort: 51234,
      remotePort: 24042,
    });
    expect(argsWithPort).toEqual([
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
      '-p',
      '2222',
      '-L',
      '127.0.0.1:51234:127.0.0.1:24042',
      '--',
      'ops@prod-host',
    ]);

    const argsDefaultPort = buildSshTunnelArgs({
      sshTarget: 'gpu-alias',
      localPort: 51235,
      remotePort: 24050,
    });
    expect(argsDefaultPort).not.toContain('-p');
    expect(argsDefaultPort.slice(-4)).toEqual([
      '-L',
      '127.0.0.1:51235:127.0.0.1:24050',
      '--',
      'gpu-alias',
    ]);

    expect(
      sanitizeSshStderr(
        '\x1b[31mWarning: Permanently added host.\r\nPermission denied (publickey). Bearer supersecret123\r\n',
      ),
    ).toBe('Permission denied (publickey). Bearer [REDACTED]');
  });

  it('spawns SSH with windowsHide/stdio pipes, transitions to connected, and classifies ssh_missing / ssh_failed / auth_failed / remote_daemon_unreachable', async () => {
    // 1. ssh_missing
    const missingMgr = new SshTunnelManager({
      detectSsh: () => ({ available: false }),
    });
    const missingState = await missingMgr.connect(SAMPLE_SSH_MACHINE);
    expect(missingState).toMatchObject({
      machineId: SAMPLE_SSH_MACHINE.id,
      status: 'error',
      errorCode: 'ssh_missing',
    });
    await missingMgr.dispose();

    // 2. ssh_failed with sanitized stderr on immediate exit
    const failedChild = new MockSshChild();
    const spawnSpy = vi.fn((_cmd: string, _args: readonly string[], _opts: unknown) => {
      queueMicrotask(() => {
        failedChild.crashWith('Warning: Permanently added host\nPermission denied (publickey).\n', 255);
      });
      return failedChild;
    });
    const failedMgr = new SshTunnelManager({
      detectSsh: () => ({ available: true, path: '/usr/bin/ssh' }),
      allocatePort: async () => 51001,
      spawnProcess: spawnSpy,
      probeHealth: async () => ({ status: 'unreachable' }),
      connectTimeoutMs: 500,
      connectPollIntervalMs: 20,
    });
    const failedState = await failedMgr.connect(SAMPLE_SSH_MACHINE);
    expect(spawnSpy).toHaveBeenCalledWith(
      '/usr/bin/ssh',
      expect.arrayContaining(['-L', '127.0.0.1:51001:127.0.0.1:24042', '--', 'ops@prod-host']),
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    expect(failedState).toMatchObject({
      status: 'error',
      errorCode: 'ssh_failed',
      errorMessage: 'Permission denied (publickey).',
    });
    await failedMgr.dispose();

    // 3. auth_failed terminates child cleanly without retrying
    const authChild = new MockSshChild();
    const authMgr = new SshTunnelManager({
      detectSsh: () => ({ available: true, path: '/usr/bin/ssh' }),
      allocatePort: async () => 51002,
      spawnProcess: () => authChild,
      probeHealth: async () => ({
        status: 'auth_failed',
        httpStatus: 401,
        errorMessage: 'Authentication failed (HTTP 401).',
      }),
    });
    const authState = await authMgr.connect(SAMPLE_SSH_MACHINE);
    expect(authState).toMatchObject({
      status: 'error',
      errorCode: 'auth_failed',
      resolvedUrl: 'http://127.0.0.1:51002',
    });
    expect(authChild.killed).toBe(true);
    await authMgr.dispose();

    // 4. remote_daemon_unreachable when SSH stays up but remote port never serves 24hours
    const unreachableChild = new MockSshChild();
    const unreachableMgr = new SshTunnelManager({
      detectSsh: () => ({ available: true, path: '/usr/bin/ssh' }),
      allocatePort: async () => 51003,
      spawnProcess: () => unreachableChild,
      probeHealth: async () => ({ status: 'unreachable' }),
      connectTimeoutMs: 60,
      connectPollIntervalMs: 15,
    });
    const unreachableState = await unreachableMgr.connect(SAMPLE_SSH_MACHINE);
    expect(unreachableState).toMatchObject({
      status: 'error',
      errorCode: 'remote_daemon_unreachable',
    });
    expect(unreachableChild.killed).toBe(true);
    await unreachableMgr.dispose();
  });

  it('reconnects with exact bounded exponential backoff (2s->4s->8s->15s->30s) and immediately wakes on OS resume', async () => {
    vi.useFakeTimers();
    const children: MockSshChild[] = [];
    let nextPort = 52000;
    let shouldSucceedConnect = true;

    const states: MachineRuntimeState[] = [];
    const manager = new SshTunnelManager({
      detectSsh: () => ({ available: true, path: '/usr/bin/ssh' }),
      allocatePort: async () => {
        nextPort += 1;
        return nextPort;
      },
      spawnProcess: () => {
        const child = new MockSshChild();
        children.push(child);
        if (!shouldSucceedConnect) {
          queueMicrotask(() => {
            child.crashWith('ssh: connect to host prod-host: Network is unreachable\n', 255);
          });
        }
        return child;
      },
      probeHealth: async () =>
        shouldSucceedConnect ? { status: 'ok', httpStatus: 200 } : { status: 'unreachable' },
      connectTimeoutMs: 500,
      connectPollIntervalMs: 10,
      onStateChange: (s) => states.push(s),
    });

    // Initial connect succeeds on port 52001
    const connected = await manager.connect(SAMPLE_SSH_MACHINE);
    expect(connected).toMatchObject({
      status: 'connected',
      resolvedUrl: 'http://127.0.0.1:52001',
      reconnectAttempt: 0,
    });
    expect(children).toHaveLength(1);

    // Unexpected drop starts exponential backoff: 2s -> 4s -> 8s -> 15s -> 30s
    shouldSucceedConnect = false;
    children[0]!.crashWith('client_loop: send disconnect: Broken pipe\n', 255);
    expect(manager.getState()).toMatchObject({
      status: 'reconnecting',
      errorCode: 'ssh_failed',
      reconnectAttempt: 1,
    });

    const expectedDelays = [...SSH_RECONNECT_BACKOFF_MS];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const delay = expectedDelays[i]!;
      const beforeSpawns = children.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(children.length).toBe(beforeSpawns);
      await vi.advanceTimersByTimeAsync(1);
      expect(children.length).toBe(beforeSpawns + 1);
      expect(manager.getState().reconnectAttempt).toBe(i + 2);
    }

    // Now sitting on a 30s backoff wait: laptop wakes from sleep -> immediately cancels wait & reconnects on new port!
    shouldSucceedConnect = true;
    const beforeResumeSpawns = children.length;
    const resumeResult = await manager.handleSystemResume();
    expect(children.length).toBe(beforeResumeSpawns + 1);
    expect(resumeResult).toMatchObject({
      status: 'connected',
      resolvedUrl: `http://127.0.0.1:${nextPort}`,
      reconnectAttempt: 0,
    });

    // Second resume while connected & stale: tears down stale child and immediately reconnects on a fresh port
    let probeCalls = 0;
    const staleChild = children.at(-1)!;
    const manager2 = new SshTunnelManager({
      detectSsh: () => ({ available: true, path: '/usr/bin/ssh' }),
      allocatePort: async () => {
        nextPort += 1;
        return nextPort;
      },
      spawnProcess: () => {
        const c = new MockSshChild();
        children.push(c);
        return c;
      },
      probeHealth: async () => {
        probeCalls += 1;
        // 1st probe: initial connect ok; 2nd probe: resume check stale; 3rd probe: reconnected ok
        return probeCalls === 2 ? { status: 'unreachable' } : { status: 'ok', httpStatus: 200 };
      },
    });
    const init2 = await manager2.connect(SAMPLE_SSH_MACHINE);
    const firstPort2 = init2.resolvedUrl;
    const staleResumed = await manager2.handleSystemResume();
    expect(staleResumed).toMatchObject({ status: 'connected', reconnectAttempt: 0 });
    expect(staleResumed?.resolvedUrl).not.toBe(firstPort2);

    // Clean dispose kills live child and emits no spurious reconnect
    await manager.dispose();
    await manager2.dispose();
    expect(staleChild.killed).toBe(true);
  });

  it('prevents stale concurrent connect() from overriding a newer switch via generation epoch guard and escalates SIGKILL on unresponsive child', async () => {
    const slowPortStarted = Promise.withResolvers<void>();
    const slowPortDeferred = Promise.withResolvers<number>();
    const spawned: Array<{ args: readonly string[]; child: MockSshChild }> = [];
    let allocCall = 0;

    const manager = new SshTunnelManager({
      detectSsh: () => ({ available: true, path: '/usr/bin/ssh' }),
      allocatePort: async () => {
        allocCall += 1;
        if (allocCall === 1) {
          slowPortStarted.resolve();
          return slowPortDeferred.promise;
        }
        return 53002;
      },
      spawnProcess: (_cmd, args) => {
        const child = new MockSshChild({ autoCloseOnKill: false });
        spawned.push({ args, child });
        return child;
      },
      probeHealth: async () => ({ status: 'ok', httpStatus: 200 }),
      stopKillGraceMs: 25,
    });

    const machineA: SshMachineProfile = { ...SAMPLE_SSH_MACHINE, id: 'ssh_a', sshTarget: 'host-a' };
    const machineB: SshMachineProfile = { ...SAMPLE_SSH_MACHINE, id: 'ssh_b', sshTarget: 'host-b' };

    const connectA = manager.connect(machineA);
    await slowPortStarted.promise;
    const connectB = manager.connect(machineB);
    const resultB = await connectB;
    expect(resultB).toMatchObject({
      machineId: 'ssh_b',
      status: 'connected',
      resolvedUrl: 'http://127.0.0.1:53002',
    });

    // Now unblock slow A: it must NOT spawn ssh or clobber machineB!
    slowPortDeferred.resolve(53001);
    await connectA;
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.args).toContain('host-b');
    expect(manager.getState()).toMatchObject({
      machineId: 'ssh_b',
      status: 'connected',
      resolvedUrl: 'http://127.0.0.1:53002',
    });

    // Unresponsive child receives SIGTERM then SIGKILL on dispose
    await manager.dispose();
    expect(spawned[0]!.child.killSignals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('cancels concurrent reconnect timers and bumps generation when a session exits during handleSystemResume probe (prevents dual tunnels and leaked ssh processes)', async () => {
    vi.useFakeTimers();

    // Case A: session crashes mid-probe (scheduling 2s reconnect timer), then probe returns unreachable -> only ONE fresh child is spawned, never a second timer-triggered child
    const probeDeferredA = Promise.withResolvers<{ status: 'unreachable' }>();
    const childrenA: MockSshChild[] = [];
    let probeCallA = 0;
    let portA = 53100;

    const mgrA = new SshTunnelManager({
      detectSsh: () => ({ available: true, path: '/usr/bin/ssh' }),
      allocatePort: async () => {
        portA += 1;
        return portA;
      },
      spawnProcess: () => {
        const child = new MockSshChild();
        childrenA.push(child);
        return child;
      },
      probeHealth: async () => {
        probeCallA += 1;
        if (probeCallA === 1) return { status: 'ok', httpStatus: 200 };
        if (probeCallA === 2) return probeDeferredA.promise;
        return { status: 'ok', httpStatus: 200 };
      },
    });

    await mgrA.connect(SAMPLE_SSH_MACHINE);
    expect(childrenA).toHaveLength(1);

    const resumePromiseA = mgrA.handleSystemResume();
    // Old tunnel dies while resume probe is still awaiting -> schedules 2s reconnect timer on old epoch
    childrenA[0]!.crashWith('client_loop: send disconnect\n', 255);
    probeDeferredA.resolve({ status: 'unreachable' });
    const resumedA = await resumePromiseA;
    expect(resumedA).toMatchObject({
      status: 'connected',
      resolvedUrl: 'http://127.0.0.1:53102',
    });
    expect(childrenA).toHaveLength(2);

    // Advancing past all backoff windows must NEVER spawn a 3rd tunnel or orphan child #2
    await vi.advanceTimersByTimeAsync(60_000);
    expect(childrenA).toHaveLength(2);
    expect(childrenA[1]!.killed).toBe(false);
    await mgrA.dispose();
    expect(childrenA[1]!.killed).toBe(true);

    // Case B: session crashes mid-probe, then probe returns auth_failed -> cancels timer and stays terminal error with zero retries
    const probeDeferredB = Promise.withResolvers<{ status: 'auth_failed'; httpStatus: number }>();
    const childrenB: MockSshChild[] = [];
    let probeCallB = 0;

    const mgrB = new SshTunnelManager({
      detectSsh: () => ({ available: true, path: '/usr/bin/ssh' }),
      allocatePort: async () => 53201,
      spawnProcess: () => {
        const child = new MockSshChild();
        childrenB.push(child);
        return child;
      },
      probeHealth: async () => {
        probeCallB += 1;
        if (probeCallB === 1) return { status: 'ok', httpStatus: 200 };
        return probeDeferredB.promise;
      },
    });

    await mgrB.connect(SAMPLE_SSH_MACHINE);
    const resumePromiseB = mgrB.handleSystemResume();
    childrenB[0]!.crashWith('Connection reset by peer\n', 255);
    probeDeferredB.resolve({ status: 'auth_failed', httpStatus: 401 });
    const resumedB = await resumePromiseB;
    expect(resumedB).toMatchObject({
      status: 'error',
      errorCode: 'auth_failed',
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(childrenB).toHaveLength(1);
    await mgrB.dispose();
  });
});

describe('Per-machine authToken isolation, MachineController lifecycle, legacy setDaemonTarget, and Preload bridge', () => {
  const originalEnvToken = process.env.TWENTYFOUR_AUTH_TOKEN;

  beforeEach(() => {
    process.env.TWENTYFOUR_AUTH_TOKEN = 'host-local-env-secret';
  });

  afterEach(() => {
    if (originalEnvToken === undefined) {
      delete process.env.TWENTYFOUR_AUTH_TOKEN;
    } else {
      process.env.TWENTYFOUR_AUTH_TOKEN = originalEnvToken;
    }
    vi.restoreAllMocks();
  });

  it('enforces strict per-machine authToken isolation (never leaks local/env token to remote SSH/HTTP) and detects auth_failed on authEnabled daemons', async () => {
    const authHeadersSent: Array<string | null> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      authHeadersSent.push(headers.Authorization ?? null);

      if (url.endsWith('/api/health')) {
        return new Response(JSON.stringify({ ok: true, authEnabled: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/api/workspaces')) {
        if (headers.Authorization === 'Bearer valid-remote-token') {
          return new Response(JSON.stringify({ workspaces: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 });
      }
      return new Response('Not Found', { status: 404 });
    });

    // Missing token against authEnabled daemon -> auth_failed without touching env token
    const missingTokProbe = await probeDaemonHealthDetailed('http://10.0.0.5:24042', undefined);
    expect(missingTokProbe.status).toBe('auth_failed');
    expect(authHeadersSent).toEqual([null]);

    // Wrong token -> auth_failed
    authHeadersSent.length = 0;
    const wrongTokProbe = await probeDaemonHealthDetailed('http://10.0.0.5:24042', 'wrong-token');
    expect(wrongTokProbe.status).toBe('auth_failed');
    expect(authHeadersSent).toEqual(['Bearer wrong-token', 'Bearer wrong-token']);

    // Correct per-machine token -> ok
    authHeadersSent.length = 0;
    const validTokProbe = await probeDaemonHealthDetailed(
      'http://10.0.0.5:24042',
      'valid-remote-token',
    );
    expect(validTokProbe.status).toBe('ok');
    expect(authHeadersSent).toEqual(['Bearer valid-remote-token', 'Bearer valid-remote-token']);

    // DaemonBridge remote startOrConnect must NOT inherit process.env.TWENTYFOUR_AUTH_TOKEN
    authHeadersSent.length = 0;
    const daemonBridge = new DaemonBridge(tmpdir());
    const info = await daemonBridge.startOrConnect(
      { mode: 'remote', url: 'http://10.0.0.5:24042' },
      { respectEnvOverrides: true },
    );
    expect(info.connected).toBe(false);
    expect(info.authToken).toBeUndefined();
    expect(process.env.TWENTYFOUR_AUTH_TOKEN).toBeUndefined();
    expect(authHeadersSent).toEqual([null]);
    fetchSpy.mockRestore();
  });

  it('orchestrates save/select/reconnect/remove, stops active SSH tunnel on legacy setDaemonTarget, and syncs preload currentDaemonUrl', async () => {
    let config: DesktopConfig = structuredClone(DEFAULT_DESKTOP_CONFIG);
    const savedSnapshots: DesktopConfig[] = [];
    const emittedEvents: MachineStateChangeEvent[] = [];
    const spawnedChildren: MockSshChild[] = [];
    const probedAuthTokens: Array<{ url: string; authToken: string | undefined }> = [];
    let portCounter = 54000;

    const daemonBridge = new DaemonBridge(tmpdir());
    vi.spyOn(daemonBridge, 'switchTarget').mockImplementation(async (target) => {
      return {
        url: `http://${target.host ?? '127.0.0.1'}:${target.port ?? 24042}`,
        mode: 'attached',
        embedded: false,
        connected: true,
        authToken: target.authToken,
        dataDir: tmpdir(),
        dbPath: `${tmpdir()}/24hours.db`,
      };
    });
    vi.spyOn(daemonBridge, 'stop').mockResolvedValue(undefined);

    const tunnelManager = new SshTunnelManager({
      detectSsh: () => ({ available: true, path: '/usr/bin/ssh' }),
      allocatePort: async () => {
        portCounter += 1;
        return portCounter;
      },
      spawnProcess: () => {
        const child = new MockSshChild();
        spawnedChildren.push(child);
        return child;
      },
      probeHealth: async (url, authToken) => {
        probedAuthTokens.push({ url, authToken });
        return { status: 'ok', httpStatus: 200 };
      },
    });

    const controller = new MachineController({
      getConfig: () => config,
      setConfig: (next) => {
        config = next;
      },
      saveConfig: (next) => {
        savedSnapshots.push(structuredClone(next));
      },
      daemonBridge,
      sshTunnelManager: tunnelManager,
      probeHealth: async (url, authToken) => {
        probedAuthTokens.push({ url, authToken });
        return { status: 'ok', httpStatus: 200 };
      },
      onStateChange: (ev) => emittedEvents.push(ev),
    });

    // 1. Save an SSH machine with NO authToken and select it (must NOT inherit env token!)
    const savedSsh = await controller.saveMachine({
      name: 'Remote GPU',
      kind: 'ssh',
      sshTarget: 'gpu-host',
      remotePort: 24042,
    });
    const selectedSsh = await controller.selectMachine(savedSsh.machine.id);
    expect(selectedSsh.runtime).toMatchObject({
      machineId: savedSsh.machine.id,
      status: 'connected',
      resolvedUrl: 'http://127.0.0.1:54001',
    });
    expect(selectedSsh.daemonInfo.authToken).toBeUndefined();
    expect(process.env.TWENTYFOUR_AUTH_TOKEN).toBeUndefined();
    expect(probedAuthTokens.at(-1)).toEqual({
      url: 'http://127.0.0.1:54001',
      authToken: undefined,
    });
    expect(emittedEvents.at(-1)?.daemonInfo.url).toBe('http://127.0.0.1:54001');

    // 2. Legacy setDaemonTarget switches to HTTP remote -> stops active SSH tunnel & syncs activeMachineId
    const sshChild1 = spawnedChildren[0]!;
    const legacyRemoteInfo = await controller.applyLegacyDaemonTarget({
      mode: 'remote',
      url: 'http://10.0.0.77:24042/',
      authToken: 'legacy-http-tok',
    });
    expect(sshChild1.killed).toBe(true);
    expect(legacyRemoteInfo).toMatchObject({
      url: 'http://10.0.0.77:24042',
      mode: 'remote',
      connected: true,
      authToken: 'legacy-http-tok',
    });
    expect(config.activeMachineId).not.toBe(savedSsh.machine.id);
    expect(config.activeMachineId).not.toBe(LOCAL_MACHINE_ID);

    // 3. Re-select SSH machine, then remove it -> stops SSH child & cleanly switches back to local
    await controller.selectMachine(savedSsh.machine.id);
    const sshChild2 = spawnedChildren[1]!;
    const removeRes = await controller.removeMachine(savedSsh.machine.id);
    expect(sshChild2.killed).toBe(true);
    expect(removeRes.activeMachineId).toBe(LOCAL_MACHINE_ID);
    expect(removeRes.runtime.status).toBe('connected');
    expect(savedSnapshots.length).toBeGreaterThan(0);

    await controller.dispose();

    // 4. Preload bridge forwards machine channels & updates getDaemonUrl() on machines:stateChange push
    const bridge = exposedBridges.get('twentyFourHours') as TwentyFourHoursBridge;
    expect(bridge).toBeDefined();

    ipcInvokeMock.mockReset();
    ipcInvokeMock.mockImplementation(async (channel: string) => {
      if (channel === IPC_CHANNELS.MACHINES_SELECT) {
        return {
          activeMachineId: 'ssh_1',
          runtime: {
            machineId: 'ssh_1',
            status: 'connected',
            resolvedUrl: 'http://127.0.0.1:55111',
            reconnectAttempt: 0,
          },
          daemonInfo: {
            url: 'http://127.0.0.1:55111',
            mode: 'remote',
            embedded: false,
            connected: true,
            dataDir: '/tmp/data',
            dbPath: '/tmp/data/24hours.db',
          },
        };
      }
      if (channel === IPC_CHANNELS.MACHINES_DISCOVER_SSH) {
        return {
          sshAvailable: true,
          sshPath: '/usr/bin/ssh',
          configPath: '/home/host/.ssh/config',
          candidates: [{ alias: 'dev-box', hostName: '10.0.0.9' }],
        };
      }
      return {};
    });

    await bridge.selectMachine('ssh_1');
    expect(ipcInvokeMock).toHaveBeenCalledWith(IPC_CHANNELS.MACHINES_SELECT, 'ssh_1');
    expect(bridge.getDaemonUrl()).toBe('http://127.0.0.1:55111');

    const discovered = await bridge.discoverSshHosts();
    expect(discovered.candidates[0]?.alias).toBe('dev-box');

    // Simulated SSH reconnect pushing a brand-new ephemeral port updates preload's getDaemonUrl() automatically
    const receivedEvents: MachineStateChangeEvent[] = [];
    const unsub = bridge.onMachineStateChange((ev) => receivedEvents.push(ev));
    const pushPayload: MachineStateChangeEvent = {
      activeMachineId: 'ssh_1',
      runtime: {
        machineId: 'ssh_1',
        status: 'connected',
        resolvedUrl: 'http://127.0.0.1:55222',
        reconnectAttempt: 0,
      },
      daemonInfo: {
        url: 'http://127.0.0.1:55222',
        mode: 'remote',
        embedded: false,
        connected: true,
        dataDir: '/tmp/data',
        dbPath: '/tmp/data/24hours.db',
      },
    };
    for (const listener of ipcOnListeners.get(IPC_CHANNELS.MACHINES_STATE_CHANGE_EVENT) ?? []) {
      listener({}, pushPayload);
    }
    expect(bridge.getDaemonUrl()).toBe('http://127.0.0.1:55222');
    expect(receivedEvents).toEqual([pushPayload]);
    unsub();
  });

  it('guards concurrent MachineController switches, bounces active machine only on connection edits, recovers on resume, and cleans up SSH child on quit', async () => {
    const slowSshProbeStarted = Promise.withResolvers<void>();
    const slowSshProbeRelease = Promise.withResolvers<{ status: 'ok'; httpStatus: number }>();
    const children: MockSshChild[] = [];
    let portCounter = 56000;
    let blockFirstSshProbe = true;
    let httpHealthy = false;

    let config: DesktopConfig = {
      ...structuredClone(DEFAULT_DESKTOP_CONFIG),
      machines: [
        ...structuredClone(DEFAULT_DESKTOP_CONFIG.machines),
        {
          id: 'ssh_slow',
          name: 'Slow SSH',
          kind: 'ssh',
          sshTarget: 'slow-box',
          remotePort: 24042,
        },
        {
          id: 'http_fast',
          name: 'Fast HTTP',
          kind: 'http',
          url: 'http://10.0.0.88:24042',
          authToken: 'http-fast-token',
        },
      ],
      activeMachineId: 'ssh_slow',
    };

    const daemonBridge = new DaemonBridge(tmpdir());
    const startLocalSpy = vi.spyOn(daemonBridge, 'startOrConnect').mockResolvedValue({
      url: 'http://127.0.0.1:24042',
      mode: 'embedded',
      embedded: true,
      connected: true,
      dataDir: tmpdir(),
      dbPath: `${tmpdir()}/24hours.db`,
    });
    vi.spyOn(daemonBridge, 'stop').mockResolvedValue(undefined);

    const tunnelManager = new SshTunnelManager({
      detectSsh: () => ({ available: true, path: '/usr/bin/ssh' }),
      allocatePort: async () => {
        portCounter += 1;
        return portCounter;
      },
      spawnProcess: () => {
        const child = new MockSshChild();
        children.push(child);
        return child;
      },
      probeHealth: async () => {
        if (blockFirstSshProbe) {
          blockFirstSshProbe = false;
          slowSshProbeStarted.resolve();
          return slowSshProbeRelease.promise;
        }
        return { status: 'ok', httpStatus: 200 };
      },
    });

    const emitted: MachineStateChangeEvent[] = [];
    const controller = new MachineController({
      getConfig: () => config,
      setConfig: (next) => {
        config = next;
      },
      saveConfig: () => {},
      daemonBridge,
      sshTunnelManager: tunnelManager,
      probeHealth: async (_url, authToken) => {
        expect(authToken).toBe('http-fast-token');
        return httpHealthy ? { status: 'ok', httpStatus: 200 } : { status: 'unreachable' };
      },
      onStateChange: (ev) => emitted.push(ev),
    });

    // 1. Cold boot with active SSH machine must NOT start embedded local daemon
    const initInfo = await controller.initialize({ awaitSsh: false });
    expect(startLocalSpy).not.toHaveBeenCalled();
    expect(initInfo.mode).toBe('remote');
    await slowSshProbeStarted.promise;
    expect(children).toHaveLength(1);

    // 2. While slow SSH is still mid-probe, user switches to Fast HTTP -> kills slow SSH child & prevents stale overwrite
    const httpSwitch = await controller.selectMachine('http_fast');
    expect(children[0]!.killed).toBe(true);
    expect(httpSwitch.activeMachineId).toBe('http_fast');
    expect(httpSwitch.runtime.errorCode).toBe('remote_daemon_unreachable');

    // Unblock stale SSH probe -> must NOT overwrite active HTTP machine!
    slowSshProbeRelease.resolve({ status: 'ok', httpStatus: 200 });
    await Promise.resolve();
    expect(controller.listMachines().activeMachineId).toBe('http_fast');

    // 3. System resume re-probes active HTTP machine and updates state once reachable
    httpHealthy = true;
    await controller.handleSystemResume();
    expect(controller.listMachines().runtime).toMatchObject({
      machineId: 'http_fast',
      status: 'connected',
      resolvedUrl: 'http://10.0.0.88:24042',
    });

    // 4. Switch to SSH, rename without bouncing child, then update remotePort to bounce onto new tunnel
    await controller.selectMachine('ssh_slow');
    const liveBeforeRename = children.at(-1)!;
    await controller.saveMachine({
      id: 'ssh_slow',
      name: 'Slow SSH Renamed',
      kind: 'ssh',
      sshTarget: 'slow-box',
      remotePort: 24042,
    });
    expect(liveBeforeRename.killed).toBe(false);

    const updatedPort = await controller.saveMachine({
      id: 'ssh_slow',
      name: 'Slow SSH Renamed',
      kind: 'ssh',
      sshTarget: 'slow-box',
      remotePort: 24099,
      authToken: 'new-ssh-tok',
    });
    expect(liveBeforeRename.killed).toBe(true);
    expect(updatedPort.daemonInfo?.authToken).toBe('new-ssh-tok');
    const latestChild = children.at(-1)!;
    expect(latestChild.killed).toBe(false);

    // 5. Quit controller shutdown disposes MachineController and terminates live SSH child
    const { createQuitController } = await import('../src/main/quit.js');
    const quitFn = vi.fn();
    const quitCtrl = createQuitController({
      shouldSkipConfirmation: () => true,
      getActivePaneCount: async () => 0,
      confirmQuit: async () => true,
      shutdown: async () => {
        await controller.dispose();
        await daemonBridge.stop();
      },
      quit: quitFn,
      exit: vi.fn(),
    });
    await quitCtrl.requestQuit();
    expect(latestChild.killed).toBe(true);
    expect(quitFn).toHaveBeenCalledTimes(1);
    expect(emitted.length).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === 'win32')('keeps one real local PTY through remote selection, failure and cancellation', async () => {
    const { startDaemonServer } = await vi.importActual<typeof import('@24hours/daemon')>('@24hours/daemon');
    const dir = mkdtempSync(join(tmpdir(), '24h-local-switch-'));
    vi.stubEnv('TWENTYFOUR_DATA_DIR', dir);
    vi.stubEnv('TWENTYFOUR_DB_PATH', ':memory:');
    vi.stubEnv('TWENTYFOUR_API_URL', undefined);
    vi.stubEnv(HOOK_ENV_VARS.DAEMON_URL, undefined);
    const bridge = new DaemonBridge(dir);
    startDaemonServerMock.mockReset().mockImplementation(startDaemonServer);
    try {
      bridge.setRemoteState({ url: 'http://127.0.0.1:1', authToken: 'temporary', connected: false });
      const local = await bridge.switchTarget({ mode: 'local', port: 0 });
      const server = await startDaemonServerMock.mock.results[0].value as Awaited<ReturnType<typeof startDaemonServer>>;
      expect((await fetch(local.url + '/api/workspaces')).status).toBe(200);
      const ws = server.store.createWorkspace({ name: 'Local', repoPath: dir, worktreeEnabled: false,
        panes: [{ name: 'Shell', adapterId: 'shell', command: '/bin/bash', args: ['--norc'], role: 'dev',
          permissionScope: 'workspace-write', autoRestart: false, persistent: false, order: 0 }] });
      const pane = ws.panes[0];
      const pty = server.ptyManager;
      pty.startPane(ws.id, pane.id);
      const pid = pty.getPaneState(pane).pid;
      expect(pid).toBeGreaterThan(0);
      for (const [index, connected] of [true, false, false].entries()) {
        bridge.setRemoteState({ url: connected ? local.url : '', connected });
        expect(await bridge.getActivePaneCount()).toBe(1);
        expect((await bridge.switchTarget({ mode: 'local', port: 0 })).url).toBe(local.url);
        pty.writeInput(pane.id, 'echo seq-' + index + '-$$\r');
        await vi.waitFor(() => expect(pty.getPaneRawScrollback(pane.id)).toContain('seq-' + index + '-' + pid));
      }
      expect(startDaemonServerMock).toHaveBeenCalledOnce();
    } finally {
      await bridge.stop();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retains the original local daemon and credentials through switches and transient probe failures', async () => {
    const bridge = new DaemonBridge(tmpdir());
    const stop = vi.fn(async () => {});
    const url = 'http://127.0.0.1:48172';
    const probe = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('timeout'));
    startDaemonServerMock.mockReset().mockResolvedValueOnce({ url, stop });
    try {
      await bridge.switchTarget({ mode: 'local', port: 0, authToken: 'local-only' });
      bridge.setRemoteState({ url: 'http://127.0.0.1:48173', connected: false, authToken: 'remote-only' });
      expect(await bridge.getActivePaneCount()).toBeNull();
      expect((await bridge.switchTarget({ mode: 'local' })).connected).toBe(false);
      probe.mockResolvedValueOnce(Response.json({ ok: true }));
      expect(await bridge.switchTarget({ mode: 'local' })).toMatchObject({ url, embedded: true, authToken: 'local-only' });
      expect(startDaemonServerMock).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();
    } finally { await bridge.stop(); probe.mockRestore(); }
    expect(stop).toHaveBeenCalledOnce();
  });

  it('guards DaemonBridge against async race overwrites, stops stale newly-started embedded handles, clears all daemon env vars on empty URL, and isolates TWENTYFOUR_REMOTE_URL token', async () => {
    const prevRemoteUrl = process.env.TWENTYFOUR_REMOTE_URL;
    const prevApiUrl = process.env.TWENTYFOUR_API_URL;
    const prevDaemonUrl = process.env[HOOK_ENV_VARS.DAEMON_URL];

    try {
      const bridge = new DaemonBridge(tmpdir());

      // 1. setRemoteState with empty URL unconditionally clears all 3 env vars even when authToken is set,
      //    and getActivePaneCount short-circuits to 0 without invoking fetch.
      process.env[HOOK_ENV_VARS.DAEMON_URL] = 'http://127.0.0.1:24042';
      process.env.TWENTYFOUR_API_URL = 'http://127.0.0.1:24042';
      process.env.TWENTYFOUR_AUTH_TOKEN = 'stale-prev-token';
      bridge.setRemoteState({ url: '', authToken: 'ssh-only-token', connected: false });
      expect(process.env[HOOK_ENV_VARS.DAEMON_URL]).toBeUndefined();
      expect(process.env.TWENTYFOUR_API_URL).toBeUndefined();
      expect(process.env.TWENTYFOUR_AUTH_TOKEN).toBeUndefined();

      const emptyFetchSpy = vi.spyOn(globalThis, 'fetch');
      await expect(bridge.getActivePaneCount()).resolves.toBe(0);
      expect(emptyFetchSpy).not.toHaveBeenCalled();
      emptyFetchSpy.mockRestore();

      // 2. TWENTYFOUR_REMOTE_URL override with unset TWENTYFOUR_AUTH_TOKEN must NEVER fall back to local config.authToken
      process.env.TWENTYFOUR_REMOTE_URL = 'http://10.99.0.10:24042';
      delete process.env.TWENTYFOUR_AUTH_TOKEN;
      const sentHeaders: Array<string | null> = [];
      const remoteFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        sentHeaders.push(headers.Authorization ?? null);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });
      const envRemoteInfo = await bridge.startOrConnect(
        { mode: 'local', host: '127.0.0.1', port: 24042, authToken: 'local-only-secret' },
        { respectEnvOverrides: true },
      );
      expect(envRemoteInfo).toMatchObject({
        url: 'http://10.99.0.10:24042',
        mode: 'remote',
        connected: true,
        authToken: undefined,
      });
      expect(sentHeaders).toEqual([null]);
      delete process.env.TWENTYFOUR_REMOTE_URL;
      remoteFetchSpy.mockRestore();

      // 3. Stale refreshInfo() superseded by setRemoteState() must NOT overwrite newer info
      bridge.setRemoteState({ url: 'http://10.0.0.1:24042', connected: true });
      const slowRefreshDeferred = Promise.withResolvers<Response>();
      const refreshFetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementationOnce(() => slowRefreshDeferred.promise);
      const staleRefresh = bridge.refreshInfo();
      bridge.setRemoteState({ url: 'http://10.0.0.2:24042', connected: true });
      slowRefreshDeferred.resolve(new Response('fail', { status: 503 }));
      await staleRefresh;
      expect(bridge.getInfo()).toMatchObject({
        url: 'http://10.0.0.2:24042',
        connected: true,
      });
      refreshFetchSpy.mockRestore();

      // 4. Embedded daemon start superseded by stop() mid-boot immediately stops the leaked handle and leaves state intact
      const daemonBootStarted = Promise.withResolvers<void>();
      const daemonBootDeferred = Promise.withResolvers<{
        url: string;
        host: string;
        port: number;
        stop: () => Promise<void>;
      }>();
      const staleHandleStop = vi.fn(async () => {});
      startDaemonServerMock.mockReset();
      startDaemonServerMock.mockImplementationOnce(() => {
        daemonBootStarted.resolve();
        return daemonBootDeferred.promise;
      });
      const rejectHealthSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('ECONNREFUSED'));

      const startLocalPromise = bridge.startOrConnect(
        { mode: 'local', host: '127.0.0.1', port: 24999 },
        { respectEnvOverrides: false },
      );
      await daemonBootStarted.promise;
      await bridge.stop();
      bridge.setRemoteState({ url: 'http://10.0.0.9:24042', connected: true });

      daemonBootDeferred.resolve({
        url: 'http://127.0.0.1:24999',
        host: '127.0.0.1',
        port: 24999,
        stop: staleHandleStop,
      });
      await startLocalPromise;

      expect(staleHandleStop).toHaveBeenCalledTimes(1);
      expect(bridge.getInfo()).toMatchObject({
        url: 'http://10.0.0.9:24042',
        mode: 'remote',
        embedded: false,
        connected: true,
      });
      expect(process.env.TWENTYFOUR_API_URL).toBe('http://10.0.0.9:24042');
      rejectHealthSpy.mockRestore();
    } finally {
      if (prevRemoteUrl === undefined) delete process.env.TWENTYFOUR_REMOTE_URL;
      else process.env.TWENTYFOUR_REMOTE_URL = prevRemoteUrl;
      if (prevApiUrl === undefined) delete process.env.TWENTYFOUR_API_URL;
      else process.env.TWENTYFOUR_API_URL = prevApiUrl;
      if (prevDaemonUrl === undefined) delete process.env[HOOK_ENV_VARS.DAEMON_URL];
      else process.env[HOOK_ENV_VARS.DAEMON_URL] = prevDaemonUrl;
    }
  });

  it('preserves concurrent saveMachine mutations during applyLegacyDaemonTarget tunnel teardown and guards background initialize rejections', async () => {
    let config: DesktopConfig = {
      ...structuredClone(DEFAULT_DESKTOP_CONFIG),
      machines: [
        ...structuredClone(DEFAULT_DESKTOP_CONFIG.machines),
        {
          id: 'ssh_active',
          name: 'Active SSH',
          kind: 'ssh',
          sshTarget: 'active-box',
          remotePort: 24042,
        },
      ],
      activeMachineId: 'ssh_active',
    };

    const stopStarted = Promise.withResolvers<void>();
    const stopRelease = Promise.withResolvers<void>();
    const fakeTunnel = {
      onStateChange: () => () => {},
      connect: vi.fn(async () => {
        throw new Error('simulated background ssh boot failure');
      }),
      stop: vi.fn(async () => {
        stopStarted.resolve();
        await stopRelease.promise;
      }),
      dispose: vi.fn(async () => {}),
    };

    const daemonBridge = new DaemonBridge(tmpdir());
    vi.spyOn(daemonBridge, 'stop').mockResolvedValue(undefined);

    const controller = new MachineController({
      getConfig: () => config,
      setConfig: (next) => {
        config = next;
      },
      saveConfig: () => {},
      daemonBridge,
      sshTunnelManager: fakeTunnel as unknown as SshTunnelManager,
      probeHealth: async () => ({ status: 'ok', httpStatus: 200 }),
    });

    // Background initialize failure must not produce an unhandled rejection
    const initInfo = await controller.initialize({ awaitSsh: false });
    expect(initInfo.mode).toBe('remote');
    await Promise.resolve();

    // Start legacy target switch while SSH stop() is pending, and concurrently save a new machine
    const legacySwitch = controller.applyLegacyDaemonTarget({
      mode: 'remote',
      url: 'http://10.0.0.55:24042',
    });
    await stopStarted.promise;

    const concurrentlyAdded = await controller.saveMachine({
      name: 'Added During Teardown',
      kind: 'http',
      url: 'http://10.0.0.123:24042',
    });

    stopRelease.resolve();
    const legacyInfo = await legacySwitch;
    expect(legacyInfo.url).toBe('http://10.0.0.55:24042');
    expect(config.machines.some((m) => m.id === concurrentlyAdded.machine.id)).toBe(true);
    expect(config.machines.some((m) => m.kind === 'http' && m.url === 'http://10.0.0.55:24042')).toBe(
      true,
    );

    await controller.dispose();
  });

  it('guards SSH->HTTP->Local, SSH->HTTP->same SSH delayed stop, and in-flight startOrConnect + concurrent refreshInfo races', async () => {
    const prevApiUrl = process.env.TWENTYFOUR_API_URL;
    const prevDaemonUrl = process.env[HOOK_ENV_VARS.DAEMON_URL];

    try {
      // 1 & 2. Controller + SshTunnelManager delayed child teardown races (SSH->HTTP->Local & SSH->HTTP->same SSH)
      const makeRaceHarness = () => {
        const children: MockSshChild[] = [];
        let portCounter = 57000;
        let config: DesktopConfig = {
          ...structuredClone(DEFAULT_DESKTOP_CONFIG),
          machines: [
            ...structuredClone(DEFAULT_DESKTOP_CONFIG.machines),
            {
              id: 'ssh_1',
              name: 'Race SSH',
              kind: 'ssh',
              sshTarget: 'race-box',
              remotePort: 24042,
            },
            {
              id: 'http_1',
              name: 'Race HTTP',
              kind: 'http',
              url: 'http://10.0.0.70:24042',
            },
          ],
          activeMachineId: LOCAL_MACHINE_ID,
        };
        const daemonBridge = new DaemonBridge(tmpdir());
        const tunnelManager = new SshTunnelManager({
          detectSsh: () => ({ available: true, path: '/usr/bin/ssh' }),
          allocatePort: async () => {
            portCounter += 1;
            return portCounter;
          },
          spawnProcess: () => {
            // Delay close on first child so stop() stays awaiting terminateSession until manually released
            const child = new MockSshChild({ autoCloseOnKill: children.length > 0 });
            children.push(child);
            return child;
          },
          probeHealth: async () => ({ status: 'ok', httpStatus: 200 }),
          stopKillGraceMs: 5_000,
        });
        const controller = new MachineController({
          getConfig: () => config,
          setConfig: (next) => {
            config = next;
          },
          saveConfig: () => {},
          daemonBridge,
          sshTunnelManager: tunnelManager,
          probeHealth: async () => ({ status: 'ok', httpStatus: 200 }),
        });
        return { children, daemonBridge, controller };
      };

      // Race 1: SSH -> HTTP -> Local (stale HTTP must NOT invoke daemonBridge.stop() after sshTunnelManager.stop() resolves)
      {
        const { children, daemonBridge, controller } = makeRaceHarness();
        const localHealthDeferred = Promise.withResolvers<Response>();
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(() => localHealthDeferred.promise);
        const stopSpy = vi.spyOn(daemonBridge, 'stop');

        await controller.selectMachine('ssh_1');
        expect(children).toHaveLength(1);
        stopSpy.mockClear();

        // Start HTTP switch (pauses inside sshTunnelManager.stop() waiting for child[0] to close)
        const httpSwitchPromise = controller.selectMachine('http_1');
        await Promise.resolve();
        expect(children[0]!.killed).toBe(true);

        // Immediately switch to Local while HTTP is awaiting sshTunnelManager.stop()
        const localSwitchPromise = controller.selectMachine(LOCAL_MACHINE_ID);
        await Promise.resolve();
        await Promise.resolve();

        // Release child[0] close -> stale HTTP resumes from sshTunnelManager.stop() and MUST bail before daemonBridge.stop()
        children[0]!.exitCode = 0;
        children[0]!.emit('close', 0, 'SIGTERM');
        await httpSwitchPromise;

        expect(stopSpy).not.toHaveBeenCalled();

        // Resolve local probe -> Local finishes connected cleanly without being invalidated
        localHealthDeferred.resolve(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
        const localRes = await localSwitchPromise;
        expect(localRes.activeMachineId).toBe(LOCAL_MACHINE_ID);
        expect(localRes.runtime.status).toBe('connected');
        expect(localRes.daemonInfo).toMatchObject({
          url: 'http://127.0.0.1:24042',
          mode: 'attached',
          connected: true,
        });

        fetchSpy.mockRestore();
        await controller.dispose();
      }

      // Race 2: SSH -> HTTP -> same SSH (stale stop() finishing later must NOT emit disconnected or wipe new tunnel URL/env)
      {
        const { children, daemonBridge, controller } = makeRaceHarness();

        const firstSsh = await controller.selectMachine('ssh_1');
        expect(firstSsh.runtime.resolvedUrl).toBe('http://127.0.0.1:57001');
        expect(children).toHaveLength(1);

        // Start HTTP switch (kills child[0], awaits delayed close)
        const httpSwitchPromise = controller.selectMachine('http_1');
        await Promise.resolve();
        expect(children[0]!.killed).toBe(true);

        // Immediately switch back to the SAME SSH machine before child[0] finishes closing
        const secondSsh = await controller.selectMachine('ssh_1');
        expect(secondSsh.runtime).toMatchObject({
          machineId: 'ssh_1',
          status: 'connected',
          resolvedUrl: 'http://127.0.0.1:57002',
        });
        expect(children).toHaveLength(2);

        // Now child[0] finally closes, letting the old stop() finish: must NOT emit stale disconnected!
        children[0]!.exitCode = 0;
        children[0]!.emit('close', 0, 'SIGTERM');
        await httpSwitchPromise;

        expect(controller.listMachines().runtime).toMatchObject({
          machineId: 'ssh_1',
          status: 'connected',
          resolvedUrl: 'http://127.0.0.1:57002',
        });
        expect(daemonBridge.getInfo()).toMatchObject({
          url: 'http://127.0.0.1:57002',
          connected: true,
        });
        expect(process.env.TWENTYFOUR_API_URL).toBe('http://127.0.0.1:57002');
        expect(process.env[HOOK_ENV_VARS.DAEMON_URL]).toBe('http://127.0.0.1:57002');

        await controller.dispose();
      }

      // Race 3: In-flight startOrConnect + concurrent refreshInfo sharing the same operationEpoch
      {
        const bridge = new DaemonBridge(tmpdir());
        bridge.setRemoteState({ url: 'http://10.0.0.1:24042', connected: true });

        const localAttachDeferred = Promise.withResolvers<Response>();
        const staleRefreshDeferred = Promise.withResolvers<Response>();
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
          const url = String(input);
          if (url.startsWith('http://127.0.0.1:24042')) {
            return localAttachDeferred.promise;
          }
          if (url.startsWith('http://10.0.0.1:24042')) {
            return staleRefreshDeferred.promise;
          }
          throw new Error(`Unexpected fetch URL: ${url}`);
        });

        // Start switching to local (increments operationEpoch, still probing local before committing this.info)
        const startLocalPromise = bridge.startOrConnect(
          { mode: 'local', host: '127.0.0.1', port: 24042 },
          { respectEnvOverrides: false },
        );

        // Concurrently invoke refreshInfo() -> captures the SAME operationEpoch and OLD remote URL
        const concurrentRefreshPromise = bridge.refreshInfo();

        // Local daemon probe succeeds first and commits connected local info (bumping infoVersion)
        localAttachDeferred.resolve(
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
        const attached = await startLocalPromise;
        expect(attached).toMatchObject({
          url: 'http://127.0.0.1:24042',
          mode: 'attached',
          connected: true,
        });

        // Old remote URL refresh returns 503 afterwards -> MUST NOT overwrite connected local info!
        staleRefreshDeferred.resolve(new Response('Service Unavailable', { status: 503 }));
        await concurrentRefreshPromise;

        expect(bridge.getInfo()).toMatchObject({
          url: 'http://127.0.0.1:24042',
          mode: 'attached',
          connected: true,
        });
        expect(bridge.getInfo().error).toBeUndefined();
        fetchSpy.mockRestore();
      }
    } finally {
      if (prevApiUrl === undefined) delete process.env.TWENTYFOUR_API_URL;
      else process.env.TWENTYFOUR_API_URL = prevApiUrl;
      if (prevDaemonUrl === undefined) delete process.env[HOOK_ENV_VARS.DAEMON_URL];
      else process.env[HOOK_ENV_VARS.DAEMON_URL] = prevDaemonUrl;
    }
  });

  it('classifies TWENTYFOUR_REMOTE_URL on port containing 401 returning 503 as remote_daemon_unreachable, sets envOverride, and reconnects 503->401->200 without falling back to local', async () => {
    const prevRemoteUrl = process.env.TWENTYFOUR_REMOTE_URL;
    const prevAuthToken = process.env.TWENTYFOUR_AUTH_TOKEN;
    const remoteUrl = 'http://198.51.100.42:40142';
    const remoteToken = 'env-remote-token-only';

    process.env.TWENTYFOUR_REMOTE_URL = remoteUrl;
    process.env.TWENTYFOUR_AUTH_TOKEN = remoteToken;

    try {
      let config: DesktopConfig = {
        ...structuredClone(DEFAULT_DESKTOP_CONFIG),
        daemon: {
          mode: 'local',
          host: '127.0.0.1',
          port: 24042,
          authToken: 'local-only-secret-must-not-leak',
        },
        machines: [
          {
            id: LOCAL_MACHINE_ID,
            name: 'Local',
            kind: 'local',
            host: '127.0.0.1',
            port: 24042,
            authToken: 'local-only-secret-must-not-leak',
          },
        ],
        activeMachineId: LOCAL_MACHINE_ID,
      };

      const switchTargetSpy = vi.fn(async () => ({
        url: 'http://127.0.0.1:24042',
        mode: 'embedded' as const,
        embedded: true,
        connected: true,
        dataDir: '',
        dbPath: '',
      }));

      let bridgeInfo = {
        url: '',
        mode: 'remote' as const,
        embedded: false,
        connected: false,
        authToken: '',
        error: '',
        dataDir: '',
        dbPath: '',
      };

      const startOrConnectSpy = vi.fn(async () => ({ ...bridgeInfo }));
      const setRemoteStateSpy = vi.fn(
        (opts: { url?: string; authToken?: string; connected: boolean; error?: string }) => {
          bridgeInfo = {
            ...bridgeInfo,
            url: opts.url ?? '',
            mode: 'remote',
            embedded: false,
            connected: opts.connected,
            authToken: opts.authToken ?? '',
            error: opts.error ?? '',
          };
          return { ...bridgeInfo };
        },
      );

      const probeCalls: Array<{ url: string; token?: string }> = [];
      let probeIdx = 0;
      const events: Array<{ activeMachineId: string; status: string; errorCode?: string }> = [];

      const controller = new MachineController({
        getConfig: () => config,
        setConfig: (next) => {
          config = next;
        },
        saveConfig: () => {},
        daemonBridge: {
          getInfo: () => ({ ...bridgeInfo }),
          startOrConnect: startOrConnectSpy,
          switchTarget: switchTargetSpy,
          setRemoteState: setRemoteStateSpy,
        },
        probeHealth: async (url, authToken) => {
          probeCalls.push({ url, token: authToken });
          probeIdx += 1;
          if (probeIdx === 1) {
            return {
              status: 'unreachable',
              httpStatus: 503,
              errorMessage: `HTTP 503 from ${url}`,
            };
          }
          if (probeIdx === 2) {
            return { status: 'auth_failed', httpStatus: 401, errorMessage: 'HTTP 401 Unauthorized' };
          }
          return { status: 'ok', httpStatus: 200 };
        },
        onStateChange: (ev) => {
          events.push({
            activeMachineId: ev.activeMachineId,
            status: ev.runtime.status,
            errorCode: ev.runtime.errorCode,
          });
        },
      });

      // 1. Cold start under TWENTYFOUR_REMOTE_URL on port :40142 returning 503 must classify as remote_daemon_unreachable (never auth_failed via regex)
      const initInfo = await controller.initialize();
      expect(initInfo.connected).toBe(false);
      expect(probeCalls[0]).toEqual({ url: remoteUrl, token: remoteToken });
      expect(controller.listMachines().runtime).toMatchObject({
        machineId: LOCAL_MACHINE_ID,
        status: 'error',
        resolvedUrl: remoteUrl,
        errorCode: 'remote_daemon_unreachable',
        envOverride: true,
      });

      // 2. First reconnect hits 401 -> classifies auth_failed against remoteUrl with isolated env token, NEVER switches local
      const authErrRes = await controller.reconnectMachine();
      expect(switchTargetSpy).not.toHaveBeenCalled();
      expect(probeCalls[1]).toEqual({ url: remoteUrl, token: remoteToken });
      expect(authErrRes.runtime).toMatchObject({
        machineId: LOCAL_MACHINE_ID,
        status: 'error',
        resolvedUrl: remoteUrl,
        errorCode: 'auth_failed',
        envOverride: true,
      });
      expect(authErrRes.daemonInfo).toMatchObject({
        mode: 'remote',
        url: remoteUrl,
        connected: false,
      });

      // 3. Remote recovers to 200 -> reconnectMachine succeeds against remoteUrl without switching to local
      const okRes = await controller.reconnectMachine();
      expect(switchTargetSpy).not.toHaveBeenCalled();
      expect(probeCalls[2]).toEqual({ url: remoteUrl, token: remoteToken });
      expect(okRes.runtime).toMatchObject({
        machineId: LOCAL_MACHINE_ID,
        status: 'connected',
        resolvedUrl: remoteUrl,
        envOverride: true,
      });
      expect(okRes.daemonInfo).toMatchObject({
        mode: 'remote',
        url: remoteUrl,
        connected: true,
      });
      expect(events.some((e) => e.status === 'connected')).toBe(true);

      // 4. Explicit selectMachine('local') clears envRemoteOverride so future reconnects target local
      const localRes = await controller.selectMachine(LOCAL_MACHINE_ID);
      expect(switchTargetSpy).toHaveBeenCalledTimes(1);
      expect(localRes.runtime.envOverride).toBeUndefined();
      expect(localRes.daemonInfo).toMatchObject({
        mode: 'embedded',
        url: 'http://127.0.0.1:24042',
        connected: true,
      });

      await controller.reconnectMachine();
      expect(switchTargetSpy).toHaveBeenCalledTimes(2);
      expect(probeCalls).toHaveLength(3);

      await controller.dispose();
    } finally {
      if (prevRemoteUrl === undefined) delete process.env.TWENTYFOUR_REMOTE_URL;
      else process.env.TWENTYFOUR_REMOTE_URL = prevRemoteUrl;
      if (prevAuthToken === undefined) delete process.env.TWENTYFOUR_AUTH_TOKEN;
      else process.env.TWENTYFOUR_AUTH_TOKEN = prevAuthToken;
    }
  });
});
