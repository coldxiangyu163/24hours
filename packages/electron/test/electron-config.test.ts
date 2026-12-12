import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { MenuItemConstructorOptions } from 'electron';
import { startDaemonServer } from '@24hours/daemon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  showMessageBoxMock,
  buildFromTemplateMock,
  openPathMock,
  showItemInFolderMock,
  clipboardReadMock,
  commandLineSwitches,
  createdTrays,
} = vi.hoisted(() => ({
  showMessageBoxMock: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
  buildFromTemplateMock: vi.fn((template: MenuItemConstructorOptions[]) => ({ template })),
  openPathMock: vi.fn(async () => ''),
  showItemInFolderMock: vi.fn(),
  clipboardReadMock: vi.fn(
    async () =>
      [] as Array<{
        types: string[];
        getType: (type: string) => Promise<Blob>;
      }>,
  ),
  commandLineSwitches: new Map<string, string>(),
  createdTrays: [] as Array<{
    setToolTip: ReturnType<typeof vi.fn>;
    setContextMenu: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    isDestroyed: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock('electron', () => ({
  app: {
    name: '24hours',
    isPackaged: false,
    commandLine: {
      getSwitchValue: (name: string) => commandLineSwitches.get(name) ?? '',
      hasSwitch: (name: string) => commandLineSwitches.has(name),
    },
    getPath: vi.fn(() => tmpdir()),
    getAppPath: vi.fn(() => process.cwd()),
    getLocale: vi.fn(() => 'en-US'),
    quit: vi.fn(),
  },
  clipboard: {
    read: clipboardReadMock,
    has: vi.fn(async () => false),
    readText: vi.fn(async () => ''),
    write: vi.fn(async () => undefined),
    writeText: vi.fn(async () => undefined),
    clear: vi.fn(),
  },
  shell: {
    openPath: openPathMock,
    showItemInFolder: showItemInFolderMock,
  },
  screen: {
    getAllDisplays: vi.fn(() => [
      { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
    ]),
    getPrimaryDisplay: vi.fn(() => ({
      workArea: { x: 0, y: 0, width: 1920, height: 1080 },
    })),
  },
  BrowserWindow: {
    getFocusedWindow: vi.fn(() => null),
  },
  dialog: {
    showMessageBox: showMessageBoxMock,
  },
  Menu: {
    buildFromTemplate: buildFromTemplateMock,
  },
  nativeImage: {
    createFromPath: vi.fn(() => ({
      isEmpty: () => false,
      getSize: () => ({ width: 800, height: 600 }),
      resize: () => ({
        isEmpty: () => false,
        toDataURL: () => 'data:image/png;base64,MOCKTHUMB',
        setTemplateImage: vi.fn(),
      }),
      toDataURL: () => 'data:image/png;base64,MOCKFULL',
      setTemplateImage: vi.fn(),
    })),
    createFromBuffer: vi.fn(() => ({
      isEmpty: () => false,
      setTemplateImage: vi.fn(),
    })),
  },
  nativeTheme: {
    shouldUseDarkColors: true,
    shouldUseDarkColorsForSystemIntegratedUI: true,
    on: vi.fn(),
    off: vi.fn(),
  },
  Tray: vi.fn(function MockTray() {
    let destroyed = false;
    const instance = {
      setImage: vi.fn(),
      setToolTip: vi.fn(),
      setContextMenu: vi.fn(),
      on: vi.fn(),
      isDestroyed: vi.fn(() => destroyed),
      destroy: vi.fn(() => {
        destroyed = true;
      }),
    };
    createdTrays.push(instance);
    return instance;
  }),
}));

import {
  classifyAttachmentFile,
  getLocalAttachmentThumbnail,
  inspectLocalPaths,
  openLocalAttachmentPath,
  parseClipboardFilePaths,
  readClipboardAttachments,
  readLocalAttachmentBytes,
  saveClipboardImageBuffer,
} from '../src/main/attachments.js';
import {
  BACKGROUND_NOTIFY_ALERT_KINDS,
  BackgroundAlertWatcher,
  type BackgroundWebSocketLike,
} from '../src/main/backgroundAlerts.js';
import {
  DEFAULT_DESKTOP_CONFIG,
  ENCRYPTED_TOKEN_PREFIX,
  isEncryptedAuthToken,
  loadDesktopConfig,
  normalizeDaemonTargetConfig,
  saveDesktopConfig,
  syncConfigWithLegacyDaemonTarget,
  upsertMachineInConfig,
  type DesktopConfig,
  type TokenStorageCrypto,
} from '../src/main/config.js';
import { DaemonBridge } from '../src/main/daemonBridge.js';
import {
  buildApplicationMenuTemplate,
  getQuitDialogStrings,
  resolveDesktopShortcutAction,
  showAboutAndShortcutsDialog,
  shouldUseNativeApplicationMenu,
  type DesktopShortcutInput,
} from '../src/main/menu.js';
import {
  TRAY_SUSPEND_GRACE_MS,
  buildTrayMenuTemplate,
  createAppTray,
  getTrayStrings,
  normalizeDesktopLocale,
  resolveAppIconPath,
  shouldHideToTrayOnClose,
  shouldQuitOnAllWindowsClosed,
  shouldSuspendWindowInTray,
} from '../src/main/tray.js';

function collectMenuItems(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  const flat: MenuItemConstructorOptions[] = [];
  for (const item of items) {
    flat.push(item);
    if (Array.isArray(item.submenu)) {
      flat.push(...collectMenuItems(item.submenu));
    }
  }
  return flat;
}

describe('Electron desktop config security & tray preferences', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), '24hours-electron-test-'));
    showMessageBoxMock.mockClear();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('defaults minimizeToTrayOnClose to true when config is absent or omits the field', () => {
    const missingPath = join(tempDir, 'missing-config.json');
    const fresh = loadDesktopConfig(missingPath);
    expect(fresh.minimizeToTrayOnClose).toBe(true);
    expect(DEFAULT_DESKTOP_CONFIG.minimizeToTrayOnClose).toBe(true);

    // Legacy config without minimizeToTrayOnClose should also default to true
    const legacyPath = join(tempDir, 'legacy-config.json');
    writeFileSync(
      legacyPath,
      JSON.stringify({
        daemon: { mode: 'local', host: '127.0.0.1', port: 24042 },
        window: { width: 1280, height: 800, isMaximized: false },
      }),
      'utf8',
    );
    const loadedLegacy = loadDesktopConfig(legacyPath);
    expect(loadedLegacy.minimizeToTrayOnClose).toBe(true);
  });

  it('defaults to update notifications and persists opt-out and the ignored release', () => {
    const configPath = join(tempDir, 'update-config.json');
    expect(loadDesktopConfig(configPath).updatePolicy).toBe('notify');
    writeFileSync(configPath, JSON.stringify({ updatePolicy: 'invalid', ignoredVersion: 'not-a-version' }));
    expect(loadDesktopConfig(configPath)).toMatchObject({ updatePolicy: 'notify' });
    expect(loadDesktopConfig(configPath).ignoredVersion).toBeUndefined();

    saveDesktopConfig({
      ...structuredClone(DEFAULT_DESKTOP_CONFIG),
      updatePolicy: 'off',
      ignoredVersion: 'v1.10.0',
    }, configPath);
    expect(loadDesktopConfig(configPath)).toMatchObject({ updatePolicy: 'off', ignoredVersion: '1.10.0' });
  });

  it('persists minimizeToTrayOnClose false and true accurately across save/load cycles', () => {
    const configPath = join(tempDir, 'desktop-config.json');

    const disabled: DesktopConfig = {
      ...structuredClone(DEFAULT_DESKTOP_CONFIG),
      minimizeToTrayOnClose: false,
    };
    saveDesktopConfig(disabled, configPath);
    expect(loadDesktopConfig(configPath).minimizeToTrayOnClose).toBe(false);

    const enabled: DesktopConfig = {
      ...structuredClone(DEFAULT_DESKTOP_CONFIG),
      minimizeToTrayOnClose: true,
    };
    saveDesktopConfig(enabled, configPath);
    expect(loadDesktopConfig(configPath).minimizeToTrayOnClose).toBe(true);
  });

  it('enforces POSIX 0o600 mode on desktop-config.json on create and tightens pre-existing files', () => {
    if (process.platform === 'win32') {
      return;
    }

    const configPath = join(tempDir, 'desktop-config.json');
    const config: DesktopConfig = {
      ...structuredClone(DEFAULT_DESKTOP_CONFIG),
      daemon: {
        mode: 'remote',
        url: 'http://10.0.0.5:24042',
        authToken: 'super-secret-token',
      },
    };

    // 1. Fresh write sets 0o600
    saveDesktopConfig(config, configPath);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);

    // 2. Pre-existing world-readable 0o644 file is tightened back to 0o600 on save
    chmodSync(configPath, 0o644);
    expect(statSync(configPath).mode & 0o777).toBe(0o644);

    saveDesktopConfig(config, configPath);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  it('persists valid locale (zh-CN / en) and ignores invalid locale values cleanly', () => {
    const configPath = join(tempDir, 'locale-config.json');

    // Absent locale remains undefined
    expect(loadDesktopConfig(configPath).locale).toBeUndefined();

    // Persist zh-CN
    saveDesktopConfig(
      {
        ...structuredClone(DEFAULT_DESKTOP_CONFIG),
        locale: 'zh-CN',
      },
      configPath,
    );
    expect(loadDesktopConfig(configPath).locale).toBe('zh-CN');
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }

    // Persist en
    saveDesktopConfig(
      {
        ...structuredClone(DEFAULT_DESKTOP_CONFIG),
        locale: 'en',
      },
      configPath,
    );
    expect(loadDesktopConfig(configPath).locale).toBe('en');

    // Invalid locale values on disk are ignored cleanly without affecting other fields
    for (const invalidLocale of ['fr-FR', 'zh-TW', '', null, 123]) {
      writeFileSync(
        configPath,
        JSON.stringify({
          daemon: { mode: 'local', host: '127.0.0.1', port: 24042 },
          window: { width: 1280, height: 800, isMaximized: false },
          minimizeToTrayOnClose: false,
          locale: invalidLocale,
        }),
        'utf8',
      );
      const loaded = loadDesktopConfig(configPath);
      expect(loaded.locale).toBeUndefined();
      expect(loaded.minimizeToTrayOnClose).toBe(false);
    }
  });
  it('defaults suspendWindowInTray to true and persists false/true across save/load cycles', () => {
    const missingPath = join(tempDir, 'missing-suspend-config.json');
    expect(DEFAULT_DESKTOP_CONFIG.suspendWindowInTray).toBe(true);
    expect(loadDesktopConfig(missingPath).suspendWindowInTray).toBe(true);

    // Legacy config without suspendWindowInTray defaults cleanly to true
    const legacyPath = join(tempDir, 'legacy-suspend.json');
    writeFileSync(
      legacyPath,
      JSON.stringify({
        daemon: { mode: 'local', host: '127.0.0.1', port: 24042 },
        window: { width: 1280, height: 800, isMaximized: false },
        minimizeToTrayOnClose: true,
      }),
      'utf8',
    );
    expect(loadDesktopConfig(legacyPath).suspendWindowInTray).toBe(true);

    const configPath = join(tempDir, 'suspend-config.json');
    saveDesktopConfig(
      { ...structuredClone(DEFAULT_DESKTOP_CONFIG), suspendWindowInTray: false },
      configPath,
    );
    expect(loadDesktopConfig(configPath).suspendWindowInTray).toBe(false);

    saveDesktopConfig(
      { ...structuredClone(DEFAULT_DESKTOP_CONFIG), suspendWindowInTray: true },
      configPath,
    );
    expect(loadDesktopConfig(configPath).suspendWindowInTray).toBe(true);
  });

  it('persists custom loopback forwarded remote targets across restart without falling back to 24042 or spawning an embedded daemon', async () => {
    const configPath = join(tempDir, 'forwarded-daemon-config.json');

    // 1. Switch to SSH-forwarded loopback port (127.0.0.1:24043) in remote mode
    const remoteIp = normalizeDaemonTargetConfig(
      { mode: 'remote', url: 'http://127.0.0.1:24043/', authToken: ' tunnel-tok ' },
      DEFAULT_DESKTOP_CONFIG.daemon,
    );
    expect(remoteIp).toMatchObject({
      mode: 'remote',
      url: 'http://127.0.0.1:24043',
      authToken: 'tunnel-tok',
    });
    saveDesktopConfig({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), daemon: remoteIp }, configPath);
    const reloadedIp = loadDesktopConfig(configPath);
    expect(reloadedIp.daemon.mode).toBe('remote');
    expect(reloadedIp.daemon.url).toBe('http://127.0.0.1:24043');
    expect(reloadedIp.daemon.authToken).toBe('tunnel-tok');

    // Restarting when the SSH tunnel is down must stay remote and NEVER launch an embedded daemon
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));
    try {
      const bridge = new DaemonBridge(tempDir);
      const info = await bridge.startOrConnect(reloadedIp.daemon, { respectEnvOverrides: false });
      expect(info.mode).toBe('remote');
      expect(info.embedded).toBe(false);
      expect(info.connected).toBe(false);
      expect(info.url).toBe('http://127.0.0.1:24043');
    } finally {
      fetchSpy.mockRestore();
    }

    // 2. Switch to localhost:24043 in remote mode
    const remoteLocalhost = normalizeDaemonTargetConfig(
      { mode: 'remote', url: 'http://localhost:24043' },
      reloadedIp.daemon,
    );
    saveDesktopConfig(
      { ...structuredClone(DEFAULT_DESKTOP_CONFIG), daemon: remoteLocalhost },
      configPath,
    );
    const reloadedLocalhost = loadDesktopConfig(configPath);
    expect(reloadedLocalhost.daemon.mode).toBe('remote');
    expect(reloadedLocalhost.daemon.url).toBe('http://localhost:24043');

    // 3. Switch back to default local daemon (127.0.0.1:24042)
    const backToLocal = normalizeDaemonTargetConfig(
      { mode: 'local', url: 'http://127.0.0.1:24042' },
      reloadedLocalhost.daemon,
    );
    expect(backToLocal).toEqual({
      mode: 'local',
      url: undefined,
      authToken: undefined,
      host: '127.0.0.1',
      port: 24042,
    });
    saveDesktopConfig({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), daemon: backToLocal }, configPath);
    expect(loadDesktopConfig(configPath).daemon).toMatchObject({
      mode: 'local',
      host: '127.0.0.1',
      port: 24042,
    });
  });

  it('parses hostname and port from target.url even when mode is local, and rejects invalid ports/protocols', () => {
    const configPath = join(tempDir, 'local-url-port-config.json');

    const localFromIpUrl = normalizeDaemonTargetConfig(
      { mode: 'local', url: 'http://127.0.0.1:24043' },
      DEFAULT_DESKTOP_CONFIG.daemon,
    );
    expect(localFromIpUrl).toEqual({
      mode: 'local',
      url: undefined,
      authToken: undefined,
      host: '127.0.0.1',
      port: 24043,
    });
    saveDesktopConfig(
      { ...structuredClone(DEFAULT_DESKTOP_CONFIG), daemon: localFromIpUrl },
      configPath,
    );
    expect(loadDesktopConfig(configPath).daemon).toMatchObject({
      mode: 'local',
      host: '127.0.0.1',
      port: 24043,
    });

    const localFromHostUrl = normalizeDaemonTargetConfig(
      { mode: 'local', url: 'http://localhost:24044/', authToken: 'local-tok' },
      localFromIpUrl,
    );
    expect(localFromHostUrl).toEqual({
      mode: 'local',
      url: undefined,
      authToken: 'local-tok',
      host: 'localhost',
      port: 24044,
    });

    // Explicit host/port take precedence over URL if both are provided
    expect(
      normalizeDaemonTargetConfig(
        { mode: 'local', url: 'http://127.0.0.1:24043', host: 'localhost', port: 24055 },
        DEFAULT_DESKTOP_CONFIG.daemon,
      ),
    ).toMatchObject({
      mode: 'local',
      host: 'localhost',
      port: 24055,
    });

    // Invalid ports and protocols throw instead of silently falling back to 24042
    expect(() =>
      normalizeDaemonTargetConfig({ mode: 'local', url: 'http://127.0.0.1:0' }),
    ).toThrow(/1 and 65535/);
    expect(() =>
      normalizeDaemonTargetConfig({ mode: 'local', port: 0 }),
    ).toThrow(/1 and 65535/);
    expect(() =>
      normalizeDaemonTargetConfig({ mode: 'local', port: 70000 }),
    ).toThrow(/1 and 65535/);
    expect(() =>
      normalizeDaemonTargetConfig({ mode: 'local', url: 'ftp://127.0.0.1:24043' }),
    ).toThrow(/http:\/\/ or https:\/\//);
    expect(() =>
      normalizeDaemonTargetConfig({ mode: 'remote', url: 'ws://127.0.0.1:24043' }),
    ).toThrow(/http:\/\/ or https:\/\//);
  });
});

describe('shouldHideToTrayOnClose, shouldSuspendWindowInTray & shouldQuitOnAllWindowsClosed', () => {
  it('hides to tray ONLY when minimizeToTrayOnClose=true, isQuitting=false, and hasTray=true', () => {
    const cases: Array<{
      input: { minimizeToTrayOnClose: boolean; isQuitting: boolean; hasTray: boolean };
      expected: boolean;
    }> = [
      { input: { minimizeToTrayOnClose: true, isQuitting: false, hasTray: true }, expected: true },
      { input: { minimizeToTrayOnClose: false, isQuitting: false, hasTray: true }, expected: false },
      { input: { minimizeToTrayOnClose: true, isQuitting: true, hasTray: true }, expected: false },
      { input: { minimizeToTrayOnClose: true, isQuitting: false, hasTray: false }, expected: false },
      { input: { minimizeToTrayOnClose: false, isQuitting: true, hasTray: true }, expected: false },
      { input: { minimizeToTrayOnClose: false, isQuitting: false, hasTray: false }, expected: false },
      { input: { minimizeToTrayOnClose: true, isQuitting: true, hasTray: false }, expected: false },
      { input: { minimizeToTrayOnClose: false, isQuitting: true, hasTray: false }, expected: false },
    ];

    for (const c of cases) {
      expect(shouldHideToTrayOnClose(c.input)).toBe(c.expected);
    }
  });

  it('suspends window in tray ONLY when hidden, tray active, pref enabled, not quitting, and DevTools closed', () => {
    expect(TRAY_SUSPEND_GRACE_MS).toBe(30_000);
    const base = {
      minimizeToTrayOnClose: true,
      suspendWindowInTray: true,
      isQuitting: false,
      hasTray: true,
      isWindowVisible: false,
      isDevToolsOpened: false,
    };

    expect(shouldSuspendWindowInTray(base)).toBe(true);
    expect(shouldSuspendWindowInTray({ ...base, minimizeToTrayOnClose: false })).toBe(false);
    expect(shouldSuspendWindowInTray({ ...base, suspendWindowInTray: false })).toBe(false);
    expect(shouldSuspendWindowInTray({ ...base, isQuitting: true })).toBe(false);
    expect(shouldSuspendWindowInTray({ ...base, hasTray: false })).toBe(false);
    expect(shouldSuspendWindowInTray({ ...base, isWindowVisible: true })).toBe(false);
    expect(shouldSuspendWindowInTray({ ...base, isDevToolsOpened: true })).toBe(false);
  });

  it('keeps app alive on window-all-closed when window is suspended in tray on Linux/Windows', () => {
    expect(
      shouldQuitOnAllWindowsClosed({
        platform: 'linux',
        isQuitting: false,
        hasTray: true,
        isWindowSuspendedInTray: true,
      }),
    ).toBe(false);
    expect(
      shouldQuitOnAllWindowsClosed({
        platform: 'win32',
        isQuitting: false,
        hasTray: true,
        isWindowSuspendedInTray: true,
      }),
    ).toBe(false);
    expect(
      shouldQuitOnAllWindowsClosed({
        platform: 'linux',
        isQuitting: false,
        hasTray: true,
        isWindowSuspendedInTray: false,
      }),
    ).toBe(true);
    expect(
      shouldQuitOnAllWindowsClosed({
        platform: 'linux',
        isQuitting: true,
        hasTray: true,
        isWindowSuspendedInTray: true,
      }),
    ).toBe(true);
    expect(
      shouldQuitOnAllWindowsClosed({
        platform: 'linux',
        isQuitting: false,
        hasTray: false,
        isWindowSuspendedInTray: true,
      }),
    ).toBe(true);
    expect(
      shouldQuitOnAllWindowsClosed({
        platform: 'darwin',
        isQuitting: false,
        hasTray: false,
        isWindowSuspendedInTray: false,
      }),
    ).toBe(false);
  });
});

describe('BackgroundAlertWatcher (low-memory tray notification bridge)', () => {
  it('subscribes only to wildcard workspace alerts, filters & deduplicates notifications, and stops cleanly', () => {
    const sockets: Array<
      BackgroundWebSocketLike & {
        url: string;
        headers?: Record<string, string>;
        sent: string[];
        closed: boolean;
      }
    > = [];
    const notifications: Array<{ title: string; body: string; target: unknown }> = [];

    const watcher = new BackgroundAlertWatcher({
      onNotify: (title, body, target) => {
        notifications.push({ title, body, target });
      },
      createWebSocket: (url, options) => {
        const sock = {
          url,
          headers: options?.headers,
          readyState: 1,
          sent: [] as string[],
          closed: false,
          onopen: null as ((ev: unknown) => void) | null,
          onmessage: null as ((ev: { data: unknown }) => void) | null,
          onerror: null as ((ev: unknown) => void) | null,
          onclose: null as ((ev: unknown) => void) | null,
          send(data: string) {
            this.sent.push(data);
          },
          close() {
            this.closed = true;
          },
        };
        sockets.push(sock);
        return sock;
      },
    });

    watcher.start('http://127.0.0.1:24042/', 'secret-token');
    expect(watcher.isRunning()).toBe(true);
    expect(sockets).toHaveLength(1);
    const sock = sockets[0]!;
    expect(sock.url).toBe('ws://127.0.0.1:24042/ws');
    expect(sock.url).not.toContain('token=');
    expect(sock.headers).toEqual({ Authorization: 'Bearer secret-token' });

    sock.onopen?.({});
    expect(sock.sent.map((raw) => JSON.parse(raw))).toEqual([
      { type: 'workspace:subscribe', workspaceId: '*' },
    ]);

    // Critical alert fires OS notification with target
    expect(BACKGROUND_NOTIFY_ALERT_KINDS.has('merge_ready')).toBe(true);
    const mergeAlert = {
      type: 'alert:created',
      workspaceId: 'ws-1',
      alert: {
        id: 'alert-merge-1',
        workspaceId: 'ws-1',
        kind: 'merge_ready',
        severity: 'info',
        title: 'Task #12 Ready to Merge',
        message: 'Review approved on main',
        taskId: 'task-12',
        acknowledged: false,
        createdAt: '2026-11-26T00:00:00.000Z',
      },
    };
    sock.onmessage?.({ data: JSON.stringify(mergeAlert) });
    // Duplicate within dedup window is ignored
    sock.onmessage?.({ data: JSON.stringify(mergeAlert) });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toEqual({
      title: 'Task #12 Ready to Merge',
      body: 'Review approved on main',
      target: { workspaceId: 'ws-1', taskId: 'task-12', view: 'board' },
    });

    // Non-critical alert kind (patrol_triggered) and non-alert WS events are ignored
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'alert:created',
        workspaceId: 'ws-1',
        alert: {
          id: 'alert-patrol-1',
          workspaceId: 'ws-1',
          kind: 'patrol_triggered',
          severity: 'info',
          title: 'Patrol ran',
          message: 'All clear',
          acknowledged: false,
          createdAt: '2026-11-26T00:00:01.000Z',
        },
      }),
    });
    sock.onmessage?.({
      data: JSON.stringify({
        type: 'pty:data',
        workspaceId: 'ws-1',
        paneId: 'pane-1',
        data: 'ignored',
        seq: 1,
        ts: '2026-11-26T00:00:01.000Z',
      }),
    });
    expect(notifications).toHaveLength(1);

    // Stopping tears down the socket cleanly
    watcher.stop();
    expect(watcher.isRunning()).toBe(false);
    expect(sock.closed).toBe(true);
  });

  it('tears down a real Node WebSocket cleanly when stop() is called immediately during CONNECTING handshake without uncaught error', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), '24h-electron-bgws-'));
    const daemon = await startDaemonServer({
      port: 0,
      dataDir: tempDir,
      dbPath: ':memory:',
      authToken: 'electron-bg-secret-123',
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      enableAutoStartPanes: false,
    });
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);

    const watcher = new BackgroundAlertWatcher({
      onNotify: () => {},
    });

    try {
      // 1. Abrupt stop() synchronously while the real NodeWebSocket is still CONNECTING
      watcher.start(daemon.url, 'electron-bg-secret-123');
      expect(watcher.isRunning()).toBe(true);
      watcher.stop();
      expect(watcher.isRunning()).toBe(false);

      await new Promise((r) => setTimeout(r, 80));
      expect(uncaught).toEqual([]);

      // 2. Subsequent start() establishes a real Bearer-authenticated WS connection and stops cleanly
      watcher.start(daemon.url, 'electron-bg-secret-123');
      const deadline = Date.now() + 2_000;
      while (daemon.wss.clients.size === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(daemon.wss.clients.size).toBe(1);
      watcher.stop();
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toEqual([]);
    } finally {
      watcher.stop();
      process.off('uncaughtException', onUncaught);
      await daemon.stop();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Electron app icon & application menu template', () => {
  const fakeWindow = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    show: vi.fn(),
    restore: vi.fn(),
    focus: vi.fn(),
    webContents: { send: vi.fn() },
  };
  const callbacks = {
    ensureMainWindow: () => fakeWindow as never,
  };

  afterEach(() => {
    commandLineSwitches.clear();
    vi.unstubAllEnvs();
  });

  it('resolves platform-appropriate root app icon assets on disk', () => {
    const darwinIconPath = resolveAppIconPath(undefined, 'darwin');
    const linuxIconPath = resolveAppIconPath(undefined, 'linux');
    const winIconPath = resolveAppIconPath(undefined, 'win32');
    expect(darwinIconPath).toBeDefined();
    expect(linuxIconPath).toBeDefined();
    expect(winIconPath).toBeDefined();
    expect(darwinIconPath!.endsWith(join('build', 'icon.png'))).toBe(true);
    expect(linuxIconPath!.endsWith(join('build', 'icon.png'))).toBe(true);
    expect(winIconPath!.endsWith(join('build', 'icon-win.ico'))).toBe(true);
  });

  it('uses native application menu ONLY on macOS and removes it on Linux & Windows', () => {
    expect(shouldUseNativeApplicationMenu('darwin')).toBe(true);
    expect(shouldUseNativeApplicationMenu('linux')).toBe(false);
    expect(shouldUseNativeApplicationMenu('win32')).toBe(false);
  });

  it('resolves conflict-free desktop shortcuts on Linux/Windows while never intercepting terminal/editor/macOS keys', () => {
    const keyEvent = (
      overrides: Partial<DesktopShortcutInput> & { key: string },
    ): DesktopShortcutInput => ({
      type: 'keyDown',
      control: false,
      meta: false,
      alt: false,
      shift: false,
      ...overrides,
    });

    for (const platform of ['linux', 'win32'] as const) {
      // Positive desktop-only shortcuts (Ctrl+, is delegated single-source to renderer)
      expect(resolveDesktopShortcutAction(keyEvent({ key: 'q', control: true }), platform)).toBe(
        'quit',
      );
      expect(resolveDesktopShortcutAction(keyEvent({ key: 'Q', control: true }), platform)).toBe(
        'quit',
      );
      expect(resolveDesktopShortcutAction(keyEvent({ key: 'F11' }), platform)).toBe(
        'toggle-fullscreen',
      );
      expect(resolveDesktopShortcutAction(keyEvent({ key: 'F12' }), platform)).toBe(
        'toggle-devtools',
      );
      expect(
        resolveDesktopShortcutAction(
          keyEvent({ key: 'I', control: true, shift: true }),
          platform,
        ),
      ).toBe('toggle-devtools');
      expect(
        resolveDesktopShortcutAction(
          keyEvent({ key: 'i', control: true, shift: true }),
          platform,
        ),
      ).toBe('toggle-devtools');

      // Non-interception safety: terminal, editor, renderer (including customizable Ctrl+,) & keyUp events MUST return null
      const mustPassThrough: DesktopShortcutInput[] = [
        keyEvent({ key: ',', control: true }),
        keyEvent({ key: 'c', control: true }),
        keyEvent({ key: 'z', control: true }),
        keyEvent({ key: 'a', control: true }),
        keyEvent({ key: 'r', control: true }),
        keyEvent({ key: 'f', control: true }),
        keyEvent({ key: '=', control: true }),
        keyEvent({ key: '+', control: true }),
        keyEvent({ key: '-', control: true }),
        keyEvent({ key: '0', control: true }),
        keyEvent({ key: 'C', control: true, shift: true }),
        keyEvent({ key: 'V', control: true, shift: true }),
        keyEvent({ key: '1', control: true }),
        keyEvent({ key: '2', control: true }),
        keyEvent({ key: '3', control: true }),
        keyEvent({ key: '4', control: true }),
        keyEvent({ key: 'k', control: true }),
        keyEvent({ key: 'Alt', alt: true }),
        keyEvent({ key: 'b', alt: true }),
        keyEvent({ key: 'f', alt: true }),
        keyEvent({ type: 'keyUp', key: 'q', control: true }),
        keyEvent({ type: 'keyUp', key: 'F11' }),
        keyEvent({ type: 'keyUp', key: 'F12' }),
        keyEvent({ type: 'keyUp', key: ',', control: true }),
      ];

      for (const evt of mustPassThrough) {
        expect(resolveDesktopShortcutAction(evt, platform)).toBeNull();
      }
    }

    // macOS always delegates to native OS menu
    expect(resolveDesktopShortcutAction(keyEvent({ key: 'q', control: true }), 'darwin')).toBeNull();
    expect(resolveDesktopShortcutAction(keyEvent({ key: ',', control: true }), 'darwin')).toBeNull();
    expect(resolveDesktopShortcutAction(keyEvent({ key: 'F11' }), 'darwin')).toBeNull();
    expect(resolveDesktopShortcutAction(keyEvent({ key: 'F12' }), 'darwin')).toBeNull();
    expect(
      resolveDesktopShortcutAction(keyEvent({ key: 'I', control: true, shift: true }), 'darwin'),
    ).toBeNull();
  });

  it('keeps macOS menu template free of 404 URLs, zoom/reload hijacking, and preserves Edit roles & Help dialog', () => {
    const macTemplate = buildApplicationMenuTemplate(callbacks, 'darwin');
    const allItems = collectMenuItems(macTemplate);

    for (const item of allItems) {
      const label = item.label ?? '';
      const clickSrc = typeof item.click === 'function' ? item.click.toString() : '';
      expect(label).not.toMatch(/24hours\.dev|https?:\/\//i);
      expect(clickSrc).not.toMatch(/openExternal|https?:\/\/|24hours\.dev|github\.com\/24hours-dev/i);
    }

    // macOS Edit roles remain intact for Cmd+C/V/X/A/Z
    const macEdit = macTemplate.find((m) => m.label === 'Edit');
    const macEditItems = Array.isArray(macEdit?.submenu) ? macEdit.submenu : [];
    for (const role of [
      'undo',
      'redo',
      'cut',
      'copy',
      'paste',
      'pasteAndMatchStyle',
      'delete',
      'selectAll',
    ]) {
      expect(macEditItems.some((item) => item.role === role)).toBe(true);
    }

    // View submenu removes reload & zoom roles so TerminalView font zoom / Cmd+R aren't hijacked
    const macView = macTemplate.find((m) => m.label === 'View');
    const macViewItems = Array.isArray(macView?.submenu) ? macView.submenu : [];
    const viewRoles = macViewItems.map((i) => i.role).filter(Boolean);
    expect(viewRoles).toEqual(['forceReload', 'toggleDevTools', 'togglefullscreen']);
    expect(viewRoles).not.toContain('reload');
    expect(viewRoles).not.toContain('resetZoom');
    expect(viewRoles).not.toContain('zoomIn');
    expect(viewRoles).not.toContain('zoomOut');

    // Legacy Navigate submenu (CmdOrCtrl+1..4) and static Settings accelerators (Command+, / Ctrl+,)
    // are removed so customizable renderer shortcuts and the inline recorder are never hijacked
    expect(macTemplate.find((m) => m.label === 'Navigate')).toBeUndefined();
    const accelerators = allItems.map((i) => i.accelerator).filter(Boolean);
    for (const stale of ['CmdOrCtrl+1', 'CmdOrCtrl+2', 'CmdOrCtrl+3', 'CmdOrCtrl+4', 'Command+,', 'Ctrl+,']) {
      expect(accelerators).not.toContain(stale);
    }
    const macSettingsItem = allItems.find((i) => i.label === 'Settings');
    expect(macSettingsItem).toBeDefined();
    expect(macSettingsItem?.accelerator).toBeUndefined();
    expect(typeof macSettingsItem?.click).toBe('function');

    const linuxItems = collectMenuItems(buildApplicationMenuTemplate(callbacks, 'linux'));
    expect(linuxItems.map((i) => i.accelerator).filter(Boolean)).not.toContain('CmdOrCtrl+1');
    expect(linuxItems.map((i) => i.accelerator).filter(Boolean)).not.toContain('Ctrl+,');
    const linuxSettingsItem = linuxItems.find((i) => i.label === 'Settings');
    expect(linuxSettingsItem).toBeDefined();
    expect(linuxSettingsItem?.accelerator).toBeUndefined();
    expect(typeof linuxSettingsItem?.click).toBe('function');

    // Help -> About & Keyboard Shortcuts still opens the local dialog cleanly
    const helpMenu = macTemplate.find((m) => m.role === 'help');
    expect(helpMenu).toBeDefined();
    const helpItems = Array.isArray(helpMenu?.submenu) ? helpMenu.submenu : [];
    const aboutItem = helpItems.find((i) => i.label === 'About & Keyboard Shortcuts');
    expect(aboutItem).toBeDefined();
    expect(typeof aboutItem?.click).toBe('function');

    vi.stubEnv('DISPLAY', ':99');
    showMessageBoxMock.mockClear();
    (aboutItem!.click as () => void)();
    expect(showMessageBoxMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ozone-platform', 'headless'],
    ['headless', ''],
  ])('skips the tray and About dialog with --%s even with both display variables', (name, value) => {
    vi.stubEnv('DISPLAY', ':99');
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-1');
    commandLineSwitches.set(name, value);
    showMessageBoxMock.mockClear();
    const trayCount = createdTrays.length;

    expect(createAppTray({ ...callbacks, getMainWindow: () => null, onNavigate: vi.fn() })).toBeNull();
    expect(createdTrays).toHaveLength(trayCount);
    showAboutAndShortcutsDialog();
    expect(showMessageBoxMock).not.toHaveBeenCalled();
  });

  it('builds the native About & Shortcuts dialog from shared definitions with top-bar number ordering across darwin/linux/win32 and en/zh-CN', () => {
    commandLineSwitches.clear();
    vi.stubEnv('DISPLAY', ':0');
    showMessageBoxMock.mockClear();

    showAboutAndShortcutsDialog(undefined, {
      platform: 'darwin',
      locale: 'en',
      topBarTabs: ['Main', 'Review', 'Kanban'],
    });
    expect(showMessageBoxMock).toHaveBeenCalledTimes(1);
    const macArgs = showMessageBoxMock.mock.calls[0]?.[0] as Electron.MessageBoxOptions;
    expect(macArgs.detail).toContain('⌘1–9');
    expect(macArgs.detail).toContain('Current top bar order: ⌘1 Main · ⌘2 Review · ⌘3 Kanban');
    expect(macArgs.detail).toContain('⌘C / ⌘V');
    expect(macArgs.detail).not.toContain('Cmd/Ctrl + 3         24h Patrols');

    showMessageBoxMock.mockClear();
    showAboutAndShortcutsDialog(undefined, {
      platform: 'win32',
      locale: 'zh-CN',
    });
    expect(showMessageBoxMock).toHaveBeenCalledTimes(1);
    const winZhArgs = showMessageBoxMock.mock.calls[0]?.[0] as Electron.MessageBoxOptions;
    expect(winZhArgs.title).toContain('快捷键');
    expect(winZhArgs.detail).toContain('Ctrl+1–9');
    expect(winZhArgs.detail).toContain('有工作区时按顶栏顺序切换');
    expect(winZhArgs.detail).toContain('2 个终端标签 + 1 个看板');
    expect(winZhArgs.detail).toContain('Ctrl+Shift+C / Ctrl+Shift+V');
    expect(winZhArgs.detail).toContain('F11');
  });
});

describe('Electron locale normalization, localized tray menu, and quit dialog', () => {
  beforeEach(() => {
    createdTrays.length = 0;
    buildFromTemplateMock.mockClear();
  });

  it('normalizes OS locales to zh-CN for zh* variants and en otherwise', () => {
    expect(normalizeDesktopLocale('zh')).toBe('zh-CN');
    expect(normalizeDesktopLocale('zh-CN')).toBe('zh-CN');
    expect(normalizeDesktopLocale('zh-Hans')).toBe('zh-CN');
    expect(normalizeDesktopLocale('zh-TW')).toBe('zh-CN');
    expect(normalizeDesktopLocale('zh_CN')).toBe('zh-CN');
    expect(normalizeDesktopLocale('ZH-hk')).toBe('zh-CN');

    expect(normalizeDesktopLocale('en')).toBe('en');
    expect(normalizeDesktopLocale('en-US')).toBe('en');
    expect(normalizeDesktopLocale('en-GB')).toBe('en');
    expect(normalizeDesktopLocale('ja-JP')).toBe('en');
    expect(normalizeDesktopLocale('')).toBe('en');
    expect(normalizeDesktopLocale(null)).toBe('en');
    expect(normalizeDesktopLocale(undefined)).toBe('en');
  });

  it('provides localized tray strings and menu templates for en and zh-CN', () => {
    const enStrings = getTrayStrings('en');
    expect(enStrings.showApp).toBe('Show 24hours');
    expect(enStrings.hideWindow).toBe('Hide Window');
    expect(enStrings.livePanes).toBe('Live Panes');
    expect(enStrings.kanbanBoard).toBe('Kanban Board');
    expect(enStrings.patrols).toBe('24h Patrols');
    expect(enStrings.settings).toBe('Settings');
    expect(enStrings.quitApp).toBe('Quit 24hours');

    const zhStrings = getTrayStrings('zh-CN');
    expect(zhStrings.showApp).toBe('显示 24hours');
    expect(zhStrings.hideWindow).toBe('隐藏窗口');
    expect(zhStrings.livePanes).toBe('实时终端');
    expect(zhStrings.kanbanBoard).toBe('任务看板');
    expect(zhStrings.patrols).toBe('24h 巡检');
    expect(zhStrings.settings).toBe('设置与环境');
    expect(zhStrings.quitApp).toBe('退出 24hours');

    const win = {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      show: vi.fn(),
      hide: vi.fn(),
      restore: vi.fn(),
      focus: vi.fn(),
    };
    const onNavigate = vi.fn();
    const onQuit = vi.fn();
    const callbacks = {
      getMainWindow: () => win as never,
      ensureMainWindow: () => win as never,
      onNavigate,
      onQuit,
    };

    const enTemplate = buildTrayMenuTemplate(callbacks, 'en');
    expect(enTemplate.map((item) => item.label).filter(Boolean)).toEqual([
      'Show 24hours',
      'Hide Window',
      'Live Panes',
      'Kanban Board',
      '24h Patrols',
      'Settings',
      'Quit 24hours',
    ]);

    const zhTemplate = buildTrayMenuTemplate(callbacks, 'zh-CN');
    expect(zhTemplate.map((item) => item.label).filter(Boolean)).toEqual([
      '显示 24hours',
      '隐藏窗口',
      '实时终端',
      '任务看板',
      '24h 巡检',
      '设置与环境',
      '退出 24hours',
    ]);

    // Verify menu item actions
    const hideItem = zhTemplate.find((item) => item.label === '隐藏窗口');
    (hideItem!.click as () => void)();
    expect(win.hide).toHaveBeenCalledTimes(1);

    const settingsItem = zhTemplate.find((item) => item.label === '设置与环境');
    (settingsItem!.click as () => void)();
    expect(onNavigate).toHaveBeenCalledWith('settings');

    const quitItem = zhTemplate.find((item) => item.label === '退出 24hours');
    (quitItem!.click as () => void)();
    expect(onQuit).toHaveBeenCalledTimes(1);
  });

  it('dynamically rebuilds tray context menu and tooltip when locale changes', () => {
    const prevDisplay = process.env.DISPLAY;
    process.env.DISPLAY = prevDisplay || ':99';
    try {
      const win = {
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        show: vi.fn(),
        hide: vi.fn(),
        restore: vi.fn(),
        focus: vi.fn(),
      };
      const handle = createAppTray({
        locale: 'en',
        getMainWindow: () => win as never,
        ensureMainWindow: () => win as never,
        onNavigate: vi.fn(),
        onQuit: vi.fn(),
      });

      expect(handle).not.toBeNull();
      expect(handle!.getLocale()).toBe('en');
      expect(createdTrays).toHaveLength(1);
      const mockTray = createdTrays[0]!;
      expect(mockTray.setToolTip).toHaveBeenLastCalledWith('24hours — Multi-Agent Workbench');
      expect(mockTray.setContextMenu).toHaveBeenCalledTimes(1);
      const initialMenu = mockTray.setContextMenu.mock.calls[0]![0] as {
        template: MenuItemConstructorOptions[];
      };
      expect(initialMenu.template.some((item) => item.label === 'Live Panes')).toBe(true);

      // Switch dynamically to zh-CN
      handle!.setLocale('zh-CN');
      expect(handle!.getLocale()).toBe('zh-CN');
      expect(mockTray.setToolTip).toHaveBeenLastCalledWith('24hours — 多 Agent 常驻工作台');
      expect(mockTray.setContextMenu).toHaveBeenCalledTimes(2);
      const zhMenu = mockTray.setContextMenu.mock.calls[1]![0] as {
        template: MenuItemConstructorOptions[];
      };
      expect(zhMenu.template.some((item) => item.label === '实时终端')).toBe(true);
      expect(zhMenu.template.some((item) => item.label === '设置与环境')).toBe(true);

      // Destroy handle cleanly
      handle!.destroy();
      expect(handle!.isDestroyed()).toBe(true);
    } finally {
      if (prevDisplay === undefined) {
        delete process.env.DISPLAY;
      } else {
        process.env.DISPLAY = prevDisplay;
      }
    }
  });

  it('returns localized quit confirmation dialog strings in en and zh-CN', () => {
    const enEmbeddedSingle = getQuitDialogStrings('en', { activePaneCount: 1, embedded: true });
    expect(enEmbeddedSingle.title).toBe('Quit 24hours?');
    expect(enEmbeddedSingle.message).toBe('1 active agent pane currently running');
    expect(enEmbeddedSingle.detail).toContain('stop the embedded daemon');
    expect(enEmbeddedSingle.detail).toContain('1 active agent pane.');
    expect(enEmbeddedSingle.cancelLabel).toBe('Cancel');
    expect(enEmbeddedSingle.quitLabel).toBe('Quit 24hours');

    const enRemotePlural = getQuitDialogStrings('en', { activePaneCount: 3, embedded: false });
    expect(enRemotePlural.message).toBe('3 active agent panes currently running');
    expect(enRemotePlural.detail).toContain('There are 3 active agent panes');
    expect(enRemotePlural.detail).toContain('connected daemon');

    const zhEmbedded = getQuitDialogStrings('zh-CN', { activePaneCount: 2, embedded: true });
    expect(zhEmbedded.title).toBe('退出 24hours？');
    expect(zhEmbedded.message).toContain('2');
    expect(zhEmbedded.detail).toContain('内置 Daemon');
    expect(zhEmbedded.detail).toContain('2');
    expect(zhEmbedded.cancelLabel).toBe('取消');
    expect(zhEmbedded.quitLabel).toBe('退出 24hours');

    const zhRemote = getQuitDialogStrings('zh-CN', { activePaneCount: 1, embedded: false });
    expect(zhRemote.title).toBe('退出 24hours？');
    expect(zhRemote.detail).toContain('当前连接的 Daemon');
    expect(zhRemote.cancelLabel).toBe('取消');
    expect(zhRemote.quitLabel).toBe('退出 24hours');
  });
});

describe('Electron desktop-native attachments (clipboard, local files, thumbnails & shell open)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), '24hours-electron-att-'));
    openPathMock.mockClear();
    showItemInFolderMock.mockClear();
    clipboardReadMock.mockReset();
    clipboardReadMock.mockResolvedValue([]);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('classifies images vs files and inspects real local paths zero-copy while skipping dirs/missing', () => {
    expect(classifyAttachmentFile('/tmp/shot.PNG')).toEqual({
      kind: 'image',
      mimeType: 'image/png',
    });
    expect(classifyAttachmentFile('/tmp/debug.log')).toEqual({
      kind: 'file',
      mimeType: 'text/plain',
    });

    const pngPath = join(tempDir, 'ui.png');
    const logPath = join(tempDir, 'trace.log');
    writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(logPath, 'error line 1\n', 'utf8');

    const inspected = inspectLocalPaths([
      pngPath,
      pngPath, // duplicate
      logPath,
      tempDir, // directory -> ignored
      join(tempDir, 'does-not-exist.png'), // missing -> ignored
    ]);

    expect(inspected).toHaveLength(2);
    expect(inspected[0]).toMatchObject({
      path: pngPath,
      name: 'ui.png',
      kind: 'image',
      mimeType: 'image/png',
      sizeBytes: 4,
      source: 'local',
    });
    expect(inspected[1]).toMatchObject({
      path: logPath,
      name: 'trace.log',
      kind: 'file',
      mimeType: 'text/plain',
      source: 'local',
    });
  });

  it('parses Linux text/uri-list, gnome-copied-files, and macOS plist clipboard paths cleanly', () => {
    const fileWithSpace = join(tempDir, 'screenshot 1.png');
    const errorLog = join(tempDir, 'error.log');
    const uriList = `${pathToFileURL(fileWithSpace).href}\n# comment\n${pathToFileURL(errorLog).href}\n`;
    expect(parseClipboardFilePaths(uriList)).toEqual([fileWithSpace, errorLog]);

    const demoFile = join(tempDir, 'demo.png');
    const gnomeCopied = `copy\n${pathToFileURL(demoFile).href}\n`;
    expect(parseClipboardFilePaths(gnomeCopied)).toEqual([demoFile]);

    if (process.platform !== 'win32') {
      const linuxUri = 'file:///tmp/screenshot%201.png\n# comment\nfile:///tmp/error.log\n';
      expect(parseClipboardFilePaths(linuxUri)).toEqual([
        '/tmp/screenshot 1.png',
        '/tmp/error.log',
      ]);
    }

    const macPlist =
      '<?xml version="1.0"?><plist><array><string>/Users/dev/a.png</string><string>/Users/dev/b.pdf</string></array></plist>';
    expect(parseClipboardFilePaths(macPlist)).toEqual(['/Users/dev/a.png', '/Users/dev/b.pdf']);
  });

  it('saves clipboard bitmap screenshots to <dataDir>/clipboard/ with 0o600 permissions and prioritizes zero-copy copied files', async () => {
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const saved = saveClipboardImageBuffer(
      fakePng,
      tempDir,
      'image/png',
      new Date('2026-11-27T14:30:05.000Z'),
    );
    expect(saved.kind).toBe('image');
    expect(saved.source).toBe('clipboard');
    expect(saved.sizeBytes).toBe(fakePng.length);
    expect(saved.path).toContain(join(tempDir, 'clipboard', 'clip-'));
    if (process.platform !== 'win32') {
      expect(statSync(saved.path).mode & 0o777).toBe(0o600);
    }

    // Clipboard bitmap via Electron 45 async clipboard.read()
    clipboardReadMock.mockResolvedValue([
      {
        types: ['image/png'],
        getType: async () => new Blob([fakePng], { type: 'image/png' }),
      },
    ]);
    const pastedBitmap = await readClipboardAttachments(tempDir);
    expect(pastedBitmap).toHaveLength(1);
    expect(pastedBitmap[0]?.source).toBe('clipboard');

    // Zero-copy copied local file takes priority over bitmap
    const existingFile = join(tempDir, 'design.png');
    writeFileSync(existingFile, fakePng);
    clipboardReadMock.mockResolvedValue([
      {
        types: ['text/uri-list', 'image/png'],
        getType: async (mime: string) =>
          mime === 'text/uri-list'
            ? new Blob([`${pathToFileURL(existingFile).href}\n`], { type: 'text/uri-list' })
            : new Blob([fakePng], { type: 'image/png' }),
      },
    ]);
    const pastedFile = await readClipboardAttachments(tempDir);
    expect(pastedFile).toHaveLength(1);
    expect(pastedFile[0]?.path).toBe(existingFile);
    expect(pastedFile[0]?.source).toBe('local');
  });

  it('generates thumbnails via nativeImage / SVG data URL, flags missing files, and opens natively via shell', async () => {
    const missing = getLocalAttachmentThumbnail(join(tempDir, 'gone.png'));
    expect(missing).toEqual({ exists: false, dataUrl: null });

    const svgPath = join(tempDir, 'icon.svg');
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
    const svgThumb = getLocalAttachmentThumbnail(svgPath);
    expect(svgThumb.exists).toBe(true);
    expect(svgThumb.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/);

    const pngPath = join(tempDir, 'shot.png');
    writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const pngThumb = getLocalAttachmentThumbnail(pngPath);
    expect(pngThumb).toEqual({ exists: true, dataUrl: 'data:image/png;base64,MOCKTHUMB' });

    const openOk = await openLocalAttachmentPath(pngPath);
    expect(openOk).toEqual({ ok: true });

    // readLocalAttachmentBytes returns raw Uint8Array bytes and enforces maxBytes & file validation
    const bytesOk = readLocalAttachmentBytes(pngPath);
    expect(bytesOk.ok).toBe(true);
    expect(bytesOk.name).toBe('shot.png');
    expect(bytesOk.mimeType).toBe('image/png');
    expect(bytesOk.sizeBytes).toBe(4);
    expect(Array.from(bytesOk.bytes ?? [])).toEqual([0x89, 0x50, 0x4e, 0x47]);

    const bytesTooLarge = readLocalAttachmentBytes(pngPath, 2);
    expect(bytesTooLarge.ok).toBe(false);
    expect(bytesTooLarge.code).toBe('TOO_LARGE');

    expect(readLocalAttachmentBytes('').code).toBe('EMPTY_PATH');
    expect(readLocalAttachmentBytes(join(tempDir, 'missing.png')).code).toBe('NOT_FOUND');
    expect(readLocalAttachmentBytes(tempDir).code).toBe('NOT_FILE');
    expect(openPathMock).toHaveBeenCalledWith(pngPath);

    const revealOk = await openLocalAttachmentPath(pngPath, { revealInFolder: true });
    expect(revealOk).toEqual({ ok: true });
    expect(showItemInFolderMock).toHaveBeenCalledWith(pngPath);

    const openMissing = await openLocalAttachmentPath(join(tempDir, 'missing.png'));
    expect(openMissing.ok).toBe(false);
  });

  it('bundles skills/24hours into resources/cli/skills/24hours and maps @24hours/cli into app.asar in electron-builder.yml', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const builderYaml = readFileSync(join(repoRoot, 'electron-builder.yml'), 'utf8');

    // app.asar node_modules maps @24hours/cli so embedded @24hours/daemon resolves @24hours/cli/install
    expect(builderYaml).toMatch(/from:\s+packages\/cli\r?\n\s+to:\s+node_modules\/@24hours\/cli/);
    expect(builderYaml).toMatch(/from:\s+packages\/cli\/node_modules\/semver\r?\n\s+to:\s+node_modules\/semver/);
    expect(builderYaml).toMatch(/from:\s+packages\/daemon\/node_modules\/smol-toml\r?\n\s+to:\s+node_modules\/smol-toml/);

    // extraResources ships standalone CLI + @24hours/shared + canonical skills/24hours/SKILL.md
    expect(builderYaml).toMatch(/from:\s+packages\/cli\r?\n\s+to:\s+cli/);
    expect(builderYaml).toMatch(
      /from:\s+packages\/shared\r?\n\s+to:\s+cli\/node_modules\/@24hours\/shared/,
    );
    expect(builderYaml).toMatch(/from:\s+packages\/cli\/node_modules\/semver\r?\n\s+to:\s+cli\/node_modules\/semver/);
    expect(builderYaml).toMatch(/from:\s+skills\/24hours\r?\n\s+to:\s+cli\/skills\/24hours/);
    expect(builderYaml).toMatch(
      /from:\s+packages\/renderer\/public\/licenses\r?\n\s+to:\s+licenses/,
    );
    const nerdLicense = readFileSync(
      join(repoRoot, 'packages/renderer/public/licenses/SYMBOLS-NERD-FONT-LICENSE.txt'),
      'utf8',
    );
    expect(nerdLicense).toMatch(/The MIT License/i);
    expect(nerdLicense).toMatch(/SIL OPEN FONT LICENSE Version 1\.1/i);
  });

  it('validates 3-platform CI & Release workflows, cleans addon-serialize from production packaging, and removes .local maintainer placeholder', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const rootRequire = createRequire(join(repoRoot, 'package.json'));
    const ebRequire = createRequire(rootRequire.resolve('electron-builder'));
    const ablRequire = createRequire(ebRequire.resolve('app-builder-lib'));
    const yaml = ablRequire('js-yaml') as { load: (src: string) => unknown };

    // 1. electron-builder.yml: no @xterm/addon-serialize mapping, no dev@24hours.local placeholder
    const builderRaw = readFileSync(join(repoRoot, 'electron-builder.yml'), 'utf8');
    expect(builderRaw).not.toContain('addon-serialize');
    expect(builderRaw).not.toContain('dev@24hours.local');
    const builderDoc = yaml.load(builderRaw) as {
      files: Array<string | { from?: string; to?: string }>;
      linux: { maintainer: string };
      publish: { provider: string; owner: string; repo: string };
    };
    expect(
      builderDoc.files.some(
        (entry) => typeof entry === 'object' && entry?.from?.includes('addon-serialize'),
      ),
    ).toBe(false);
    expect(builderDoc.linux.maintainer).toMatch(/^[^<>]+<[^<>\s@]+@[^<>\s@.]+\.[^<>\s@]+>$/);
    expect(builderDoc.linux.maintainer).not.toMatch(/\.local\b/i);
    expect(builderDoc.publish).toMatchObject({
      provider: 'github',
      owner: 'coldxiangyu163',
      repo: '24hours',
    });

    // 2. packages/daemon/package.json: @xterm/addon-serialize moved out of production dependencies into devDependencies
    const daemonPkg = JSON.parse(
      readFileSync(join(repoRoot, 'packages/daemon/package.json'), 'utf8'),
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(daemonPkg.dependencies?.['@xterm/addon-serialize']).toBeUndefined();
    expect(daemonPkg.devDependencies?.['@xterm/addon-serialize']).toBeDefined();

    // 3. Root package.json test:win script covers cross-platform suites while excluding POSIX /bin/sh tests
    const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const testWinScript = rootPkg.scripts?.['test:win'] ?? '';
    expect(testWinScript).toContain('pnpm --filter @24hours/shared build');
    expect(testWinScript).toContain('pnpm --filter @24hours/cli build');
    expect(testWinScript).toContain('packages/shared');
    expect(testWinScript).toContain('packages/renderer');
    expect(testWinScript).toContain('packages/daemon/test/workspace-files.test.ts');
    expect(testWinScript).toContain('packages/electron/test');
    expect(testWinScript).toContain('--exclude packages/electron/test/scripts-24hours.test.ts');
    expect(testWinScript).toContain(
      '--exclude packages/electron/test/ssh-config-and-machines-config.test.ts',
    );

    // 4. .github/workflows/ci.yml: 3-platform matrix with fail-fast: false, POSIX/Windows test split, and full typecheck/build
    const ciRaw = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
    const ciDoc = yaml.load(ciRaw) as {
      permissions: { contents: string };
      jobs: {
        verify: {
          strategy: { 'fail-fast': boolean; matrix: { os: string[] } };
          steps: Array<{ name?: string; if?: string; run?: string }>;
        };
      };
    };
    expect(ciDoc.permissions.contents).toBe('read');
    expect(ciDoc.jobs.verify.strategy['fail-fast']).toBe(false);
    expect(ciDoc.jobs.verify.strategy.matrix.os).toEqual([
      'ubuntu-latest',
      'macos-latest',
      'windows-latest',
    ]);
    const ciRuns = ciDoc.jobs.verify.steps.map((s) => s.run ?? '').join('\n');
    expect(ciRuns).toContain('pnpm install --frozen-lockfile');
    expect(ciRuns).toContain('pnpm typecheck');
    expect(ciRuns).toContain('pnpm build');
    const ciPosixTest = ciDoc.jobs.verify.steps.find((s) => s.if === "runner.os != 'Windows'");
    const ciWinTest = ciDoc.jobs.verify.steps.find((s) => s.if === "runner.os == 'Windows'");
    expect(ciPosixTest?.run).toContain('pnpm test');
    expect(ciWinTest?.run).toContain('pnpm test:win');

    // 5. .github/workflows/release.yml: v* tag + workflow_dispatch, verify (POSIX/Win split) -> package (no unpacked leak) -> release (GH_REPO + collision check + SHA256SUMS)
    const releaseRaw = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
    const releaseDoc = yaml.load(releaseRaw) as {
      on: { push?: { tags?: string[] }; workflow_dispatch?: unknown };
      permissions: { contents: string };
      jobs: {
        verify: {
          strategy: { 'fail-fast': boolean; matrix: { os: string[] } };
          steps: Array<{ name?: string; if?: string; run?: string }>;
        };
        package: {
          needs: string;
          strategy: {
            'fail-fast': boolean;
            matrix: { include: Array<{ os: string; artifact: string; builder_args: string }> };
          };
          steps: Array<{
            name?: string;
            uses?: string;
            run?: string;
            with?: { path?: string };
          }>;
        };
        release: {
          needs: string;
          permissions: { contents: string };
          steps: Array<{
            name?: string;
            uses?: string;
            with?: { 'merge-multiple'?: boolean };
            run?: string;
            if?: string;
            env?: Record<string, string>;
          }>;
        };
      };
    };
    expect(releaseDoc.on.push?.tags).toContain('v*');
    expect('workflow_dispatch' in releaseDoc.on).toBe(true);
    expect(releaseDoc.permissions.contents).toBe('read');
    expect(releaseDoc.jobs.verify.strategy['fail-fast']).toBe(false);
    expect(releaseDoc.jobs.verify.strategy.matrix.os).toEqual([
      'ubuntu-latest',
      'macos-latest',
      'windows-latest',
    ]);
    const releasePosixTest = releaseDoc.jobs.verify.steps.find(
      (s) => s.if === "runner.os != 'Windows'",
    );
    const releaseWinTest = releaseDoc.jobs.verify.steps.find(
      (s) => s.if === "runner.os == 'Windows'",
    );
    expect(releasePosixTest?.run).toContain('pnpm test');
    expect(releaseWinTest?.run).toContain('pnpm test:win');

    expect(releaseDoc.jobs.package.needs).toBe('verify');
    expect(releaseDoc.jobs.package.strategy['fail-fast']).toBe(false);
    expect(releaseDoc.jobs.package.strategy.matrix.include).toEqual([
      { os: 'ubuntu-latest', artifact: 'linux-x64', builder_args: '--linux AppImage deb --x64' },
      { os: 'macos-latest', artifact: 'macos-arm64', builder_args: '--mac dmg zip --arm64' },
      { os: 'windows-latest', artifact: 'windows-x64', builder_args: '--win nsis zip --x64' },
    ]);
    const packageRuns = releaseDoc.jobs.package.steps.map((s) => s.run ?? '').join('\n');
    expect(packageRuns).toContain('electron-builder');
    expect(packageRuns).toContain('--publish never');

    // Upload artifact path MUST target top-level release/*/* installers and explicitly exclude unpacked directories
    const uploadStep = releaseDoc.jobs.package.steps.find((s) =>
      s.uses?.startsWith('actions/upload-artifact'),
    );
    const uploadPaths = uploadStep?.with?.path ?? '';
    expect(uploadPaths).toContain('release/*/*.AppImage');
    expect(uploadPaths).toContain('release/*/*.deb');
    expect(uploadPaths).toContain('release/*/*.dmg');
    expect(uploadPaths).toContain('release/*/*.zip');
    expect(uploadPaths).toContain('release/*/latest*.yml');
    expect(uploadPaths).toContain('release/*/*.blockmap');
    expect(uploadPaths).toContain('release/*/*.exe');
    expect(uploadPaths).not.toContain('release/**/*.exe');
    expect(uploadPaths).toContain('!release/**/win-unpacked/**');
    expect(uploadPaths).toContain('!release/**/linux-unpacked/**');
    expect(uploadPaths).toContain('!release/**/mac*/**');

    expect(releaseDoc.jobs.release.needs).toBe('package');
    const downloadStep = releaseDoc.jobs.release.steps.find((s) =>
      s.uses?.startsWith('actions/download-artifact'),
    );
    expect(downloadStep?.with?.['merge-multiple']).toBe(false);
    expect(releaseDoc.jobs.release.permissions.contents).toBe('write');
    const collectStep = releaseDoc.jobs.release.steps.find((s) =>
      s.run?.includes('SHA256SUMS.txt'),
    );
    expect(collectStep?.run).toContain('-maxdepth 3');
    expect(collectStep?.run).toContain('win-unpacked');
    expect(collectStep?.run).toContain('linux-unpacked');
    expect(collectStep?.run).toContain("mac*");
    expect(collectStep?.run).toContain('-prune');
    expect(collectStep?.run).toContain('if [[ -e "assets/${base}" ]]');
    expect(collectStep?.run).toContain('Duplicate release asset filename detected');
    expect(collectStep?.run).toContain("-name 'latest*.yml'");
    expect(collectStep?.run).toContain("-name '*.blockmap'");

    // Publish GitHub Release step runs without checkout, so GH_REPO + --repo MUST be configured
    const publishStep = releaseDoc.jobs.release.steps.find((s) =>
      s.run?.includes('gh release'),
    );
    expect(publishStep?.env?.GH_REPO).toBe('${{ github.repository }}');
    expect(publishStep?.env?.GH_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}');
    expect(publishStep?.run).toContain('--repo "${GH_REPO}"');
  });

  it('encrypts authTokens via safeStorage on disk, migrates legacy plaintext, and preserves undecryptable ciphertexts in headless/locked-keyring mode', () => {
    const configPath = join(tempDir, 'secure-desktop-config.json');
    let keyringAvailable = true;
    let decryptLocked = false;

    const fakeCrypto: TokenStorageCrypto = {
      isEncryptionAvailable: () => keyringAvailable,
      encryptString: (plainText: string) => Buffer.from(`sealed::${plainText}`, 'utf8'),
      decryptString: (encrypted: Buffer) => {
        if (decryptLocked) {
          throw new Error('OS keyring is locked');
        }
        const decoded = encrypted.toString('utf8');
        if (!decoded.startsWith('sealed::')) {
          throw new Error('Invalid ciphertext');
        }
        return decoded.slice('sealed::'.length);
      },
    };

    // 1. Save with keyring available: encrypts daemon.authToken + all machines[*].authToken on disk without mutating caller object
    const initialConfig: DesktopConfig = {
      ...structuredClone(DEFAULT_DESKTOP_CONFIG),
      daemon: {
        mode: 'remote',
        url: 'https://remote.example.com:24042',
        authToken: 'daemon-top-secret-token',
        host: '127.0.0.1',
        port: 24042,
      },
      machines: [
        {
          id: 'local',
          name: 'Local',
          kind: 'local',
          host: '127.0.0.1',
          port: 24042,
          authToken: 'local-secret-token',
        },
        {
          id: 'ssh_box',
          name: 'SSH Box',
          kind: 'ssh',
          sshTarget: 'dev@box.internal',
          remotePort: 24042,
          authToken: 'ssh-secret-token',
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'http_api',
          name: 'Remote API',
          kind: 'http',
          url: 'https://remote.example.com:24042',
          authToken: 'daemon-top-secret-token',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      activeMachineId: 'http_api',
    };

    saveDesktopConfig(initialConfig, configPath, { tokenCrypto: fakeCrypto });

    // Caller object remains plaintext in memory
    expect(initialConfig.daemon.authToken).toBe('daemon-top-secret-token');
    expect(initialConfig.machines[1]?.authToken).toBe('ssh-secret-token');

    // Disk file contains ZERO plaintext tokens and uses enc:v1: ciphertext prefix
    const rawOnDisk = readFileSync(configPath, 'utf8');
    expect(rawOnDisk).not.toContain('daemon-top-secret-token');
    expect(rawOnDisk).not.toContain('local-secret-token');
    expect(rawOnDisk).not.toContain('ssh-secret-token');
    const diskJson = JSON.parse(rawOnDisk) as DesktopConfig;
    expect(isEncryptedAuthToken(diskJson.daemon.authToken)).toBe(true);
    expect(diskJson.daemon.authToken?.startsWith(ENCRYPTED_TOKEN_PREFIX)).toBe(true);
    expect(isEncryptedAuthToken(diskJson.machines[0]?.authToken)).toBe(true);
    expect(isEncryptedAuthToken(diskJson.machines[1]?.authToken)).toBe(true);
    expect(isEncryptedAuthToken(diskJson.machines[2]?.authToken)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }

    // Load with keyring available transparently decrypts all tokens
    const loaded = loadDesktopConfig(configPath, { tokenCrypto: fakeCrypto });
    expect(loaded.daemon.authToken).toBe('daemon-top-secret-token');
    expect(loaded.machines.find((m) => m.id === 'local')?.authToken).toBe('local-secret-token');
    expect(loaded.machines.find((m) => m.id === 'ssh_box')?.authToken).toBe('ssh-secret-token');
    expect(loaded.machines.find((m) => m.id === 'http_api')?.authToken).toBe('daemon-top-secret-token');

    // 2. Headless / no-keyring mode: loads undecryptable tokens as undefined (never raw enc:v1:...),
    //    allows saving unrelated preferences + new machines, and PRESERVES all existing encrypted tokens on disk!
    keyringAvailable = false;
    const headlessLoaded = loadDesktopConfig(configPath, { tokenCrypto: fakeCrypto });
    expect(headlessLoaded.daemon.authToken).toBeUndefined();
    expect(headlessLoaded.machines.find((m) => m.id === 'local')?.authToken).toBeUndefined();
    expect(headlessLoaded.machines.find((m) => m.id === 'ssh_box')?.authToken).toBeUndefined();
    expect(headlessLoaded.machines.find((m) => m.id === 'http_api')?.authToken).toBeUndefined();

    // Save unrelated preference change + new machine while headless
    saveDesktopConfig(
      {
        ...headlessLoaded,
        locale: 'zh-CN',
        minimizeToTrayOnClose: false,
        machines: [
          ...headlessLoaded.machines,
          {
            id: 'ssh_new',
            name: 'Headless Box',
            kind: 'ssh',
            sshTarget: 'dev@headless.internal',
            remotePort: 24042,
            authToken: 'headless-plain-token',
            createdAt: 2000,
            updatedAt: 2000,
          },
        ],
      },
      configPath,
      { tokenCrypto: fakeCrypto },
    );

    const diskAfterHeadless = JSON.parse(readFileSync(configPath, 'utf8')) as DesktopConfig;
    expect(diskAfterHeadless.locale).toBe('zh-CN');
    expect(diskAfterHeadless.minimizeToTrayOnClose).toBe(false);
    // Existing ciphertexts MUST survive intact!
    expect(diskAfterHeadless.daemon.authToken).toBe(diskJson.daemon.authToken);
    expect(diskAfterHeadless.machines.find((m) => m.id === 'local')?.authToken).toBe(
      diskJson.machines[0]?.authToken,
    );
    expect(diskAfterHeadless.machines.find((m) => m.id === 'ssh_box')?.authToken).toBe(
      diskJson.machines[1]?.authToken,
    );
    expect(diskAfterHeadless.machines.find((m) => m.id === 'http_api')?.authToken).toBe(
      diskJson.machines[2]?.authToken,
    );
    // Newly added machine token saved via safe degraded plaintext fallback
    expect(diskAfterHeadless.machines.find((m) => m.id === 'ssh_new')?.authToken).toBe(
      'headless-plain-token',
    );
    if (process.platform !== 'win32') {
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }

    // 3. Locked keyring (isEncryptionAvailable() === true, decryptString throws): also preserves ciphertexts
    keyringAvailable = true;
    decryptLocked = true;
    const lockedLoaded = loadDesktopConfig(configPath, { tokenCrypto: fakeCrypto });
    expect(lockedLoaded.machines.find((m) => m.id === 'ssh_box')?.authToken).toBeUndefined();
    saveDesktopConfig({ ...lockedLoaded, suspendWindowInTray: false }, configPath, {
      tokenCrypto: fakeCrypto,
    });
    const diskAfterLocked = JSON.parse(readFileSync(configPath, 'utf8')) as DesktopConfig;
    expect(diskAfterLocked.machines.find((m) => m.id === 'ssh_box')?.authToken).toBe(
      diskJson.machines[1]?.authToken,
    );

    // 4. Keyring unlocked again: restores original encrypted tokens AND auto-migrates ssh_new plaintext to ciphertext!
    decryptLocked = false;
    const restored = loadDesktopConfig(configPath, { tokenCrypto: fakeCrypto });
    expect(restored.daemon.authToken).toBe('daemon-top-secret-token');
    expect(restored.machines.find((m) => m.id === 'ssh_box')?.authToken).toBe('ssh-secret-token');
    expect(restored.machines.find((m) => m.id === 'ssh_new')?.authToken).toBe('headless-plain-token');

    const rawAfterAutoMigration = readFileSync(configPath, 'utf8');
    expect(rawAfterAutoMigration).not.toContain('headless-plain-token');
    const diskAfterAutoMigration = JSON.parse(rawAfterAutoMigration) as DesktopConfig;
    expect(
      isEncryptedAuthToken(
        diskAfterAutoMigration.machines.find((m) => m.id === 'ssh_new')?.authToken,
      ),
    ).toBe(true);

    // 5. Intentional clear while keyring IS available removes the token cleanly from disk
    const clearedMachines = restored.machines.map((m) =>
      m.id === 'ssh_box' ? { ...m, authToken: undefined } : m,
    );
    saveDesktopConfig({ ...restored, machines: clearedMachines }, configPath, {
      tokenCrypto: fakeCrypto,
    });
    const diskAfterClear = JSON.parse(readFileSync(configPath, 'utf8')) as DesktopConfig;
    expect(diskAfterClear.machines.find((m) => m.id === 'ssh_box')?.authToken).toBeUndefined();

    // 6. Pure legacy plaintext file auto-migrates to encrypted format on first load when keyring is available
    const legacyPath = join(tempDir, 'legacy-plaintext-config.json');
    writeFileSync(
      legacyPath,
      JSON.stringify(
        {
          daemon: {
            mode: 'remote',
            url: 'https://legacy.example.com:24042',
            authToken: 'legacy-plain-secret',
            host: '127.0.0.1',
            port: 24042,
          },
          window: { width: 1440, height: 900, isMaximized: false },
          minimizeToTrayOnClose: true,
          suspendWindowInTray: true,
          launchAtLogin: false,
        },
        null,
        2,
      ),
      'utf8',
    );
    const legacyLoaded = loadDesktopConfig(legacyPath, { tokenCrypto: fakeCrypto });
    expect(legacyLoaded.daemon.authToken).toBe('legacy-plain-secret');
    expect(legacyLoaded.machines.find((m) => m.kind === 'http')?.authToken).toBe('legacy-plain-secret');
    const migratedRaw = readFileSync(legacyPath, 'utf8');
    expect(migratedRaw).not.toContain('legacy-plain-secret');
    const migratedJson = JSON.parse(migratedRaw) as DesktopConfig;
    expect(isEncryptedAuthToken(migratedJson.daemon.authToken)).toBe(true);
    expect(isEncryptedAuthToken(migratedJson.machines.find((m) => m.kind === 'http')?.authToken)).toBe(
      true,
    );
  });

  it('enforces safeStorage target matching, explicit clearing under locked keyring, post-recovery unrelated saves, and no plaintext downgrade on keyring outage', () => {
    const configPath = join(tempDir, 'keyring-transitions-config.json');
    let keyringAvailable = true;
    let decryptLocked = false;

    const fakeCrypto: TokenStorageCrypto = {
      isEncryptionAvailable: () => keyringAvailable,
      encryptString: (plainText: string) => Buffer.from(`sealed::${plainText}`, 'utf8'),
      decryptString: (encrypted: Buffer) => {
        if (decryptLocked) {
          throw new Error('OS keyring locked');
        }
        const decoded = encrypted.toString('utf8');
        if (!decoded.startsWith('sealed::')) {
          throw new Error('Invalid ciphertext');
        }
        return decoded.slice('sealed::'.length);
      },
    };

    const seedConfig: DesktopConfig = {
      ...structuredClone(DEFAULT_DESKTOP_CONFIG),
      daemon: {
        mode: 'remote',
        url: 'https://host-a.example.com:24042',
        authToken: 'token-host-a',
        host: '127.0.0.1',
        port: 24042,
      },
      machines: [
        {
          id: 'local',
          name: 'Local',
          kind: 'local',
          host: '127.0.0.1',
          port: 24042,
          authToken: 'token-local',
        },
        {
          id: 'ssh_a',
          name: 'SSH A',
          kind: 'ssh',
          sshTarget: 'dev@box-a.internal',
          sshPort: 2222,
          remotePort: 24042,
          authToken: 'token-ssh-a',
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'http_a',
          name: 'HTTP A',
          kind: 'http',
          url: 'https://host-a.example.com:24042',
          authToken: 'token-host-a',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      activeMachineId: 'http_a',
    };

    saveDesktopConfig(seedConfig, configPath, { tokenCrypto: fakeCrypto });
    const baselineDisk = JSON.parse(readFileSync(configPath, 'utf8')) as DesktopConfig;
    const origDaemonCipher = baselineDisk.daemon.authToken!;
    const origLocalCipher = baselineDisk.machines.find((m) => m.id === 'local')!.authToken!;
    const origSshCipher = baselineDisk.machines.find((m) => m.id === 'ssh_a')!.authToken!;
    const origHttpCipher = baselineDisk.machines.find((m) => m.id === 'http_a')!.authToken!;
    expect(isEncryptedAuthToken(origSshCipher)).toBe(true);
    expect(isEncryptedAuthToken(origHttpCipher)).toBe(true);

    // Scenario A: Loaded while locked -> keyring recovers -> saving unrelated window/locale MUST NOT delete untouched machines' ciphertexts
    decryptLocked = true;
    const lockedLoaded = loadDesktopConfig(configPath, { tokenCrypto: fakeCrypto });
    expect(lockedLoaded.daemon.authToken).toBeUndefined();
    expect(lockedLoaded.machines.find((m) => m.id === 'ssh_a')?.authToken).toBeUndefined();
    expect(lockedLoaded.machines.find((m) => m.id === 'http_a')?.authToken).toBeUndefined();

    // Keyring unlocks before unrelated window bounds save runs
    decryptLocked = false;
    saveDesktopConfig(
      {
        ...lockedLoaded,
        window: { width: 1600, height: 1000, isMaximized: true },
        locale: 'zh-CN',
      },
      configPath,
      { tokenCrypto: fakeCrypto },
    );
    const afterRecoveryUnrelatedDisk = JSON.parse(readFileSync(configPath, 'utf8')) as DesktopConfig;
    expect(afterRecoveryUnrelatedDisk.window.width).toBe(1600);
    expect(afterRecoveryUnrelatedDisk.daemon.authToken).toBe(origDaemonCipher);
    expect(afterRecoveryUnrelatedDisk.machines.find((m) => m.id === 'local')?.authToken).toBe(origLocalCipher);
    expect(afterRecoveryUnrelatedDisk.machines.find((m) => m.id === 'ssh_a')?.authToken).toBe(origSshCipher);
    expect(afterRecoveryUnrelatedDisk.machines.find((m) => m.id === 'http_a')?.authToken).toBe(origHttpCipher);

    // Scenario B: Decrypted into memory -> keyring temporarily unavailable -> saving unrelated settings MUST keep enc:v1: ciphertext, NEVER downgrade to plaintext
    const unlockedLoaded = loadDesktopConfig(configPath, { tokenCrypto: fakeCrypto });
    expect(unlockedLoaded.daemon.authToken).toBe('token-host-a');
    expect(unlockedLoaded.machines.find((m) => m.id === 'ssh_a')?.authToken).toBe('token-ssh-a');
    expect(unlockedLoaded.machines.find((m) => m.id === 'local')?.authToken).toBe('token-local');

    keyringAvailable = false;
    saveDesktopConfig(
      {
        ...unlockedLoaded,
        minimizeToTrayOnClose: false,
        window: { width: 1280, height: 800, isMaximized: false },
      },
      configPath,
      { tokenCrypto: fakeCrypto },
    );
    const rawAfterOutage = readFileSync(configPath, 'utf8');
    expect(rawAfterOutage).not.toContain('token-host-a');
    expect(rawAfterOutage).not.toContain('token-ssh-a');
    expect(rawAfterOutage).not.toContain('token-local');
    const diskAfterOutage = JSON.parse(rawAfterOutage) as DesktopConfig;
    expect(diskAfterOutage.daemon.authToken).toBe(origDaemonCipher);
    expect(diskAfterOutage.machines.find((m) => m.id === 'local')?.authToken).toBe(origLocalCipher);
    expect(diskAfterOutage.machines.find((m) => m.id === 'ssh_a')?.authToken).toBe(origSshCipher);
    expect(diskAfterOutage.machines.find((m) => m.id === 'http_a')?.authToken).toBe(origHttpCipher);

    // Scenario C: Retargeting machine host/URL/port while keyring unavailable NEVER inherits old host's ciphertext
    const headlessForRetarget = loadDesktopConfig(configPath, { tokenCrypto: fakeCrypto });
    const retargetedDirect: DesktopConfig = {
      ...headlessForRetarget,
      machines: headlessForRetarget.machines.map((m) =>
        m.id === 'ssh_a' && m.kind === 'ssh'
          ? { ...m, sshTarget: 'dev@box-b.internal' }
          : m.id === 'http_a' && m.kind === 'http'
            ? { ...m, url: 'https://host-b.example.com:24042' }
            : m.id === 'local' && m.kind === 'local'
              ? { ...m, port: 24999 }
              : m,
      ),
    };
    saveDesktopConfig(retargetedDirect, configPath, { tokenCrypto: fakeCrypto });
    const diskAfterRetarget = JSON.parse(readFileSync(configPath, 'utf8')) as DesktopConfig;
    expect(diskAfterRetarget.machines.find((m) => m.id === 'ssh_a')?.authToken).toBeUndefined();
    expect(diskAfterRetarget.machines.find((m) => m.id === 'http_a')?.authToken).toBeUndefined();
    expect(diskAfterRetarget.machines.find((m) => m.id === 'local')?.authToken).toBeUndefined();

    // Scenario D: Explicit clear via upsertMachineInConfig & setDaemonTarget while keyring is locked erases disk ciphertext permanently (never resurrects after unlock)
    keyringAvailable = true;
    decryptLocked = false;
    saveDesktopConfig(seedConfig, configPath, { tokenCrypto: fakeCrypto });

    decryptLocked = true;
    const lockedAgain = loadDesktopConfig(configPath, { tokenCrypto: fakeCrypto });

    // 0) Renaming same-target SSH & active HTTP machines while locked WITHOUT passing authToken MUST preserve disk ciphertext
    const renamedSsh = upsertMachineInConfig(lockedAgain, {
      id: 'ssh_a',
      name: 'SSH A Renamed',
      kind: 'ssh',
      sshTarget: 'dev@box-a.internal',
      sshPort: 2222,
      remotePort: 24042,
    });
    const renamedHttp = upsertMachineInConfig(renamedSsh.config, {
      id: 'http_a',
      name: 'HTTP A Renamed',
      kind: 'http',
      url: 'https://host-a.example.com:24042',
    });
    saveDesktopConfig(renamedHttp.config, configPath, { tokenCrypto: fakeCrypto });
    const afterLockedRename = JSON.parse(readFileSync(configPath, 'utf8')) as DesktopConfig;
    expect(afterLockedRename.machines.find((m) => m.id === 'ssh_a')?.name).toBe('SSH A Renamed');
    expect(afterLockedRename.machines.find((m) => m.id === 'ssh_a')?.authToken).toBe(origSshCipher);
    expect(afterLockedRename.machines.find((m) => m.id === 'http_a')?.name).toBe('HTTP A Renamed');
    expect(afterLockedRename.machines.find((m) => m.id === 'http_a')?.authToken).toBe(origHttpCipher);
    expect(afterLockedRename.daemon.authToken).toBe(origDaemonCipher);

    // 1) Explicit clear on ssh_a via upsertMachineInConfig (`authToken: ''`) while locked erases disk ciphertext
    const clearedSsh = upsertMachineInConfig(renamedHttp.config, {
      id: 'ssh_a',
      name: 'SSH A Renamed',
      kind: 'ssh',
      sshTarget: 'dev@box-a.internal',
      sshPort: 2222,
      remotePort: 24042,
      authToken: '',
    });
    saveDesktopConfig(clearedSsh.config, configPath, { tokenCrypto: fakeCrypto });
    const afterExplicitSshClear = JSON.parse(readFileSync(configPath, 'utf8')) as DesktopConfig;
    expect(afterExplicitSshClear.machines.find((m) => m.id === 'ssh_a')?.authToken).toBeUndefined();
    // Untouched http_a & daemon remain intact
    expect(afterExplicitSshClear.machines.find((m) => m.id === 'http_a')?.authToken).toBe(origHttpCipher);
    expect(afterExplicitSshClear.daemon.authToken).toBe(origDaemonCipher);

    // 2) Explicit clear on remote target via normalizeDaemonTargetConfig + syncConfigWithLegacyDaemonTarget while locked
    const nextDaemonTarget = normalizeDaemonTargetConfig(
      {
        mode: 'remote',
        url: 'https://host-a.example.com:24042',
        authToken: '',
      },
      clearedSsh.config.daemon,
    );
    const syncedRemote = syncConfigWithLegacyDaemonTarget(clearedSsh.config, nextDaemonTarget);
    saveDesktopConfig(syncedRemote.config, configPath, { tokenCrypto: fakeCrypto });
    const afterExplicitDaemonClear = JSON.parse(readFileSync(configPath, 'utf8')) as DesktopConfig;
    expect(afterExplicitDaemonClear.daemon.authToken).toBeUndefined();
    expect(afterExplicitDaemonClear.machines.find((m) => m.id === 'http_a')?.authToken).toBeUndefined();
    // Local machine remains untouched
    expect(afterExplicitDaemonClear.machines.find((m) => m.id === 'local')?.authToken).toBe(origLocalCipher);

    // Keyring unlocks -> cleared tokens MUST NOT resurrect, while untouched local token decrypts cleanly
    decryptLocked = false;
    const finalLoaded = loadDesktopConfig(configPath, { tokenCrypto: fakeCrypto });
    expect(finalLoaded.daemon.authToken).toBeUndefined();
    expect(finalLoaded.machines.find((m) => m.id === 'ssh_a')?.authToken).toBeUndefined();
    expect(finalLoaded.machines.find((m) => m.id === 'http_a')?.authToken).toBeUndefined();
    expect(finalLoaded.machines.find((m) => m.id === 'local')?.authToken).toBe('token-local');
  });

  it('requires successful PTY output and exit together and terminates stalled checks', async () => {
    const { checkPty } = createRequire(import.meta.url)('../../../scripts/runtime-smoke.cjs');
    const kill = vi.fn();
    const fixture = (text: string, exitCode?: number) => ({
      spawn: () => ({
        kill, write: () => {},
        onData: (receive: (s: string) => void) => receive(text),
        onExit: (exit: (status: { exitCode: number }) => void) => {
          if (exitCode !== undefined) exit({ exitCode });
        },
      }),
    });
    await expect(checkPty(fixture('hello\r\n', 0))).resolves.toEqual('hello');
    for (const output of ['$ hello\r\n', '# hello\n', '\x1b]0;C:\\Windows\x07\x1b[?25lhello\x1b[0m', '\x1b]0;title\x1b\\\x1b[2Khello']) {
      await expect(checkPty(fixture(output, 0))).resolves.toBe('hello');
    }
    for (const [text, code] of [['echo hello', 0], ['$ echo hello', 0], ['\x1b]0;hello\x07', 0], ['hello', 1], ['', 1]] as const) {
      await expect(checkPty(fixture(text, code))).rejects.toThrow('PTY exit');
    }
    await expect(checkPty(fixture('hello'), 1)).rejects.toThrow('timed out');
    expect(kill).toHaveBeenCalledOnce();
  });

  it('enables BrowserWindow sandbox: true and keeps preload free of Node built-in requires', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const mainSrc = readFileSync(join(repoRoot, 'packages/electron/src/main/index.ts'), 'utf8');
    expect(mainSrc).toMatch(/webPreferences:\s*\{[^}]*contextIsolation:\s*true[^}]*nodeIntegration:\s*false[^}]*sandbox:\s*true/s);
    expect(mainSrc).not.toMatch(/sandbox:\s*false/);

    // Static check on preload source + shared IPC contracts: zero node:* or Node built-in imports
    const preloadSrc = readFileSync(join(repoRoot, 'packages/electron/src/preload/index.ts'), 'utf8');
    const ipcSrc = readFileSync(join(repoRoot, 'packages/electron/src/shared/ipc.ts'), 'utf8');
    const importSpecs = [...preloadSrc.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!);
    expect(importSpecs).toEqual(['electron', '@24hours/shared', '../shared/ipc.js']);
    expect(preloadSrc).not.toMatch(/['"]node:/);
    expect(ipcSrc).not.toMatch(/['"]node:/);

    // When compiled preload bundle exists on disk, verify ONLY require("electron") is emitted
    const compiledPreloadPath = join(repoRoot, 'packages/electron/out/preload/index.cjs');
    if (existsSync(compiledPreloadPath)) {
      const bundle = readFileSync(compiledPreloadPath, 'utf8');
      const requires = [...bundle.matchAll(/\brequire\((['"])([^'"]+)\1\)/g)].map((m) => m[2]!);
      expect(requires.length).toBeGreaterThan(0);
      expect(new Set(requires)).toEqual(new Set(['electron']));
    }
  });
});
