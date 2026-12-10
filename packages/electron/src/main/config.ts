import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app, safeStorage, screen, type Rectangle } from 'electron';
import semver from 'semver';
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT, type DesktopUpdatePolicy } from '@24hours/shared';
import {
  LOCAL_MACHINE_ID,
  type DaemonTargetConfig,
  type DesktopLocale,
  type DesktopPreferences,
  type HttpMachineProfile,
  type LocalMachineProfile,
  type MachineProfile,
  type SaveMachineInput,
  type SshMachineProfile,
} from '../shared/ipc.js';

export const MIGRATED_REMOTE_MACHINE_ID = 'migrated-remote';
export const ENCRYPTED_TOKEN_PREFIX = 'enc:v1:';

export interface TokenStorageCrypto {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

const DEFAULT_TOKEN_STORAGE_CRYPTO: TokenStorageCrypto = {
  isEncryptionAvailable: () => {
    try {
      return typeof safeStorage?.isEncryptionAvailable === 'function'
        ? safeStorage.isEncryptionAvailable()
        : false;
    } catch {
      return false;
    }
  },
  encryptString: (plainText: string) => safeStorage.encryptString(plainText),
  decryptString: (encrypted: Buffer) => safeStorage.decryptString(encrypted),
};

export function isEncryptedAuthToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith(ENCRYPTED_TOKEN_PREFIX) &&
    value.length > ENCRYPTED_TOKEN_PREFIX.length
  );
}

interface DecryptedTokenResult {
  value: string | undefined;
  wasPlaintext: boolean;
  undecryptable: boolean;
  sourceCiphertext?: string;
}

interface EncryptedTokenSnapshot {
  plainText: string;
  ciphertext: string;
}

// Per-object internal metadata so `saveDesktopConfig` distinguishes:
// 1. Untouched targets loaded while keyring was locked/unavailable (preserve disk ciphertext even if keyring later unlocks);
// 2. Previously decrypted targets whose plaintext has not changed (preserve ciphertext if keyring temporarily becomes unavailable);
// 3. Targets explicitly cleared by `upsertMachineInConfig` / `normalizeDaemonTargetConfig` / `syncConfigWithLegacyDaemonTarget`
//    (always erase disk ciphertext even while keyring is locked).
const loadedUndecryptableCiphertexts = new WeakMap<object, string>();
const loadedEncryptedSnapshots = new WeakMap<object, EncryptedTokenSnapshot>();
const explicitlyClearedTokenTargets = new WeakSet<object>();

function recordDecryptedTokenMetadata(target: object, result: DecryptedTokenResult): void {
  if (result.undecryptable && result.sourceCiphertext) {
    loadedUndecryptableCiphertexts.set(target, result.sourceCiphertext);
    loadedEncryptedSnapshots.delete(target);
  } else if (result.value && result.sourceCiphertext) {
    loadedEncryptedSnapshots.set(target, {
      plainText: result.value,
      ciphertext: result.sourceCiphertext,
    });
    loadedUndecryptableCiphertexts.delete(target);
  }
}

function copyTokenMetadataIfUnchanged(
  from: object | undefined,
  to: object,
  sameTarget: boolean,
  nextToken: string | undefined,
): void {
  if (!from || !sameTarget) return;
  if (nextToken) {
    const snap = loadedEncryptedSnapshots.get(from);
    if (snap && snap.plainText === nextToken) {
      loadedEncryptedSnapshots.set(to, snap);
    }
  } else {
    const undecryptable = loadedUndecryptableCiphertexts.get(from);
    if (undecryptable) {
      loadedUndecryptableCiphertexts.set(to, undecryptable);
    }
  }
}

function decryptPersistedAuthToken(
  raw: unknown,
  tokenCrypto: TokenStorageCrypto,
): DecryptedTokenResult {
  if (typeof raw !== 'string') {
    return { value: undefined, wasPlaintext: false, undecryptable: false };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { value: undefined, wasPlaintext: false, undecryptable: false };
  }
  if (!isEncryptedAuthToken(trimmed)) {
    return { value: trimmed, wasPlaintext: true, undecryptable: false };
  }
  const encoded = trimmed.slice(ENCRYPTED_TOKEN_PREFIX.length);
  const cipherBuffer = Buffer.from(encoded, 'base64');
  if (cipherBuffer.length === 0) {
    return { value: undefined, wasPlaintext: false, undecryptable: true, sourceCiphertext: trimmed };
  }
  if (!tokenCrypto.isEncryptionAvailable()) {
    return { value: undefined, wasPlaintext: false, undecryptable: true, sourceCiphertext: trimmed };
  }
  try {
    const plain = tokenCrypto.decryptString(cipherBuffer).trim();
    return {
      value: plain || undefined,
      wasPlaintext: false,
      undecryptable: false,
      sourceCiphertext: trimmed,
    };
  } catch {
    return { value: undefined, wasPlaintext: false, undecryptable: true, sourceCiphertext: trimmed };
  }
}

function isUndecryptableCiphertext(
  diskToken: string | undefined,
  tokenCrypto: TokenStorageCrypto,
): diskToken is string {
  if (!isEncryptedAuthToken(diskToken)) return false;
  if (!tokenCrypto.isEncryptionAvailable()) return true;
  const cipherBuffer = Buffer.from(diskToken.slice(ENCRYPTED_TOKEN_PREFIX.length), 'base64');
  if (cipherBuffer.length === 0) return true;
  try {
    tokenCrypto.decryptString(cipherBuffer);
    return false;
  } catch {
    return true;
  }
}

function serializeAuthTokenForDisk(
  slotObj: object,
  plain: string | undefined,
  fallbackDiskToken: string | undefined,
  tokenCrypto: TokenStorageCrypto,
  extraSnapshot?: EncryptedTokenSnapshot,
  extraUndecryptableCiphertext?: string,
): string | undefined {
  const trimmed = typeof plain === 'string' ? plain.trim() : '';
  if (trimmed) {
    if (isEncryptedAuthToken(trimmed)) {
      return trimmed;
    }
    const snapshot = loadedEncryptedSnapshots.get(slotObj) ?? extraSnapshot;
    if (tokenCrypto.isEncryptionAvailable()) {
      try {
        const encrypted = tokenCrypto.encryptString(trimmed);
        const ciphertext = `${ENCRYPTED_TOKEN_PREFIX}${encrypted.toString('base64')}`;
        loadedEncryptedSnapshots.set(slotObj, { plainText: trimmed, ciphertext });
        loadedUndecryptableCiphertexts.delete(slotObj);
        return ciphertext;
      } catch {
        // Keyring encrypt failed unexpectedly: preserve existing ciphertext if token unchanged
        if (snapshot && snapshot.plainText === trimmed && isEncryptedAuthToken(snapshot.ciphertext)) {
          return snapshot.ciphertext;
        }
      }
    } else if (
      snapshot &&
      snapshot.plainText === trimmed &&
      isEncryptedAuthToken(snapshot.ciphertext)
    ) {
      // Keyring temporarily unavailable after decrypting into memory:
      // keep existing `enc:v1:...` ciphertext on disk instead of downgrading to plaintext.
      return snapshot.ciphertext;
    }
    return trimmed;
  }

  // Explicit user clear via upsertMachineInConfig / setDaemonTarget ALWAYS erases disk ciphertext.
  if (explicitlyClearedTokenTargets.has(slotObj)) {
    return undefined;
  }

  // Untouched target loaded while keyring was locked/unavailable: preserve ciphertext even if keyring recovered later.
  const loadedUndecryptable = loadedUndecryptableCiphertexts.get(slotObj);
  if (loadedUndecryptable && isEncryptedAuthToken(fallbackDiskToken)) {
    return fallbackDiskToken;
  }
  if (extraUndecryptableCiphertext && isEncryptedAuthToken(extraUndecryptableCiphertext)) {
    return extraUndecryptableCiphertext;
  }

  // If the connection target changed, `fallbackDiskToken` is undefined — never inherit another host's token.
  if (!fallbackDiskToken) {
    return undefined;
  }

  // Fallback for cloned configs saving unrelated fields while keyring is still unavailable/locked.
  if (isUndecryptableCiphertext(fallbackDiskToken, tokenCrypto)) {
    return fallbackDiskToken;
  }
  return undefined;
}

interface ExistingDiskMachine {
  id: string;
  kind?: string;
  host?: string;
  port?: number;
  url?: string;
  sshTarget?: string;
  sshPort?: number;
  remotePort?: number;
  authToken?: string;
}

interface ExistingDiskTokens {
  daemon?: {
    mode?: string;
    url?: string;
    host?: string;
    port?: number;
    authToken?: string;
  };
  machinesById: Map<string, ExistingDiskMachine>;
}

function readExistingDiskTokens(configPath: string): ExistingDiskTokens {
  const result: ExistingDiskTokens = { machinesById: new Map<string, ExistingDiskMachine>() };
  try {
    if (!existsSync(configPath)) return result;
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return result;

    const daemonRaw = parsed.daemon as Record<string, unknown> | undefined;
    if (daemonRaw && typeof daemonRaw === 'object') {
      const daemonToken =
        typeof daemonRaw.authToken === 'string' && daemonRaw.authToken.trim()
          ? daemonRaw.authToken.trim()
          : undefined;
      result.daemon = {
        mode: typeof daemonRaw.mode === 'string' ? daemonRaw.mode : undefined,
        url: typeof daemonRaw.url === 'string' ? daemonRaw.url.trim().replace(/\/+$/, '') : undefined,
        host: typeof daemonRaw.host === 'string' ? daemonRaw.host.trim() : undefined,
        port: parseValidPort(daemonRaw.port),
        authToken: daemonToken,
      };
    }

    if (Array.isArray(parsed.machines)) {
      for (const entry of parsed.machines) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        const isLocal = rec.id === LOCAL_MACHINE_ID || rec.kind === 'local';
        const id = isLocal
          ? LOCAL_MACHINE_ID
          : typeof rec.id === 'string'
            ? rec.id.trim()
            : '';
        const tok =
          typeof rec.authToken === 'string' && rec.authToken.trim()
            ? rec.authToken.trim()
            : undefined;
        if (id && tok) {
          result.machinesById.set(id, {
            id,
            kind: isLocal ? 'local' : typeof rec.kind === 'string' ? rec.kind : undefined,
            host: typeof rec.host === 'string' ? rec.host.trim() : undefined,
            port: parseValidPort(rec.port),
            url: typeof rec.url === 'string' ? rec.url.trim().replace(/\/+$/, '') : undefined,
            sshTarget: typeof rec.sshTarget === 'string' ? rec.sshTarget.trim() : undefined,
            sshPort: parseValidPort(rec.sshPort),
            remotePort: parseValidPort(rec.remotePort),
            authToken: tok,
          });
        }
      }
    }
  } catch {
    // Ignore unreadable/corrupt existing file
  }
  return result;
}

function daemonMatchesDiskTarget(
  current: DaemonTargetConfig,
  disk: ExistingDiskTokens['daemon'],
): boolean {
  if (!disk?.authToken) return false;
  const diskMode = disk.mode === 'remote' ? 'remote' : 'local';
  if (diskMode !== current.mode) return false;
  if (current.mode === 'remote') {
    const currentUrl = (current.url ?? '').trim().replace(/\/+$/, '');
    return Boolean(currentUrl) && currentUrl === (disk.url ?? '');
  }
  const currentHost = current.host?.trim() || DEFAULT_DAEMON_HOST;
  const diskHost = disk.host || DEFAULT_DAEMON_HOST;
  const currentPort = parseValidPort(current.port) ?? DEFAULT_DAEMON_PORT;
  const diskPort = disk.port ?? DEFAULT_DAEMON_PORT;
  return currentHost === diskHost && currentPort === diskPort;
}

function machineMatchesDiskTarget(
  machine: MachineProfile,
  disk: ExistingDiskMachine | undefined,
): boolean {
  if (!disk?.authToken) return false;
  if (disk.kind !== machine.kind) return false;
  if (machine.kind === 'http') {
    const currentUrl = machine.url.trim().replace(/\/+$/, '');
    return Boolean(currentUrl) && currentUrl === (disk.url ?? '');
  }
  if (machine.kind === 'ssh') {
    return (
      machine.sshTarget.trim() === (disk.sshTarget ?? '') &&
      (machine.sshPort ?? undefined) === (disk.sshPort ?? undefined) &&
      (machine.remotePort ?? DEFAULT_DAEMON_PORT) === (disk.remotePort ?? DEFAULT_DAEMON_PORT)
    );
  }
  const currentHost = machine.host?.trim() || DEFAULT_DAEMON_HOST;
  const diskHost = disk.host || DEFAULT_DAEMON_HOST;
  const currentPort = parseValidPort(machine.port) ?? DEFAULT_DAEMON_PORT;
  const diskPort = disk.port ?? DEFAULT_DAEMON_PORT;
  return currentHost === diskHost && currentPort === diskPort;
}

function machineMatchesDaemonTarget(machine: MachineProfile, daemon: DaemonTargetConfig): boolean {
  if (daemon.mode === 'remote' && machine.kind === 'http') {
    const currentUrl = machine.url.trim().replace(/\/+$/, '');
    return Boolean(currentUrl) && currentUrl === (daemon.url ?? '').trim().replace(/\/+$/, '');
  }
  if (daemon.mode === 'local' && machine.kind === 'local') {
    return (
      (machine.host?.trim() || DEFAULT_DAEMON_HOST) === (daemon.host?.trim() || DEFAULT_DAEMON_HOST) &&
      (parseValidPort(machine.port) ?? DEFAULT_DAEMON_PORT) ===
        (parseValidPort(daemon.port) ?? DEFAULT_DAEMON_PORT)
    );
  }
  return false;
}

function findMatchingMachineSnapshotForDaemon(
  config: DesktopConfig,
): EncryptedTokenSnapshot | undefined {
  const daemonPlain = config.daemon.authToken?.trim();
  if (!daemonPlain) return undefined;
  for (const machine of config.machines) {
    const snap = loadedEncryptedSnapshots.get(machine);
    if (!snap || snap.plainText !== daemonPlain) continue;
    if (machineMatchesDaemonTarget(machine, config.daemon)) {
      return snap;
    }
  }
  return undefined;
}

function findMatchingMachineUndecryptableForDaemon(config: DesktopConfig): string | undefined {
  if (config.daemon.authToken?.trim()) return undefined;
  for (const machine of config.machines) {
    const cipher = loadedUndecryptableCiphertexts.get(machine);
    if (!cipher) continue;
    if (machineMatchesDaemonTarget(machine, config.daemon)) {
      return cipher;
    }
  }
  return undefined;
}

function prepareConfigForDisk(
  config: DesktopConfig,
  existingDisk: ExistingDiskTokens,
  tokenCrypto: TokenStorageCrypto,
): DesktopConfig {
  const daemonFallback = daemonMatchesDiskTarget(config.daemon, existingDisk.daemon)
    ? existingDisk.daemon?.authToken
    : undefined;
  const serializedDaemonToken = serializeAuthTokenForDisk(
    config.daemon,
    config.daemon.authToken,
    daemonFallback,
    tokenCrypto,
    findMatchingMachineSnapshotForDaemon(config),
    findMatchingMachineUndecryptableForDaemon(config),
  );
  const daemon: DaemonTargetConfig = {
    ...config.daemon,
  };
  if (serializedDaemonToken !== undefined) {
    daemon.authToken = serializedDaemonToken;
  } else {
    delete daemon.authToken;
  }

  const machines: MachineProfile[] = config.machines.map((machine) => {
    const diskEntry = existingDisk.machinesById.get(machine.id);
    let fallbackToken = machineMatchesDiskTarget(machine, diskEntry)
      ? diskEntry?.authToken
      : undefined;
    if (
      !fallbackToken &&
      machine.id === MIGRATED_REMOTE_MACHINE_ID &&
      machine.kind === 'http' &&
      existingDisk.daemon?.mode === 'remote' &&
      existingDisk.daemon.url === machine.url.trim().replace(/\/+$/, '')
    ) {
      fallbackToken = existingDisk.daemon.authToken;
    }
    const serializedToken = serializeAuthTokenForDisk(
      machine,
      machine.authToken,
      fallbackToken,
      tokenCrypto,
    );
    const cloned = { ...machine };
    if (serializedToken !== undefined) {
      cloned.authToken = serializedToken;
    } else {
      delete cloned.authToken;
    }
    return cloned;
  });

  return {
    ...config,
    daemon,
    machines,
  };
}

export interface WindowBoundsState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

export interface DesktopConfig {
  daemon: DaemonTargetConfig;
  machines: MachineProfile[];
  activeMachineId: string;
  window: WindowBoundsState;
  minimizeToTrayOnClose: boolean;
  suspendWindowInTray: boolean;
  launchAtLogin: boolean;
  updatePolicy: DesktopUpdatePolicy;
  ignoredVersion?: string;
  locale?: DesktopLocale;
}

export const DEFAULT_WINDOW_STATE: WindowBoundsState = {
  width: 1440,
  height: 900,
  isMaximized: false,
};

export function createLocalMachineProfile(
  daemon: Partial<DaemonTargetConfig> = {},
): LocalMachineProfile {
  const host =
    typeof daemon.host === 'string' && daemon.host.trim()
      ? daemon.host.trim()
      : DEFAULT_DAEMON_HOST;
  const port = parseValidPort(daemon.port) ?? DEFAULT_DAEMON_PORT;
  const authToken =
    daemon.mode !== 'remote' && typeof daemon.authToken === 'string' && daemon.authToken.trim()
      ? daemon.authToken.trim()
      : undefined;
  return {
    id: LOCAL_MACHINE_ID,
    name: 'Local',
    kind: 'local',
    host,
    port,
    ...(authToken ? { authToken } : {}),
  };
}

export const DEFAULT_DESKTOP_CONFIG: DesktopConfig = {
  daemon: {
    mode: 'local',
    host: DEFAULT_DAEMON_HOST,
    port: DEFAULT_DAEMON_PORT,
  },
  machines: [
    {
      id: LOCAL_MACHINE_ID,
      name: 'Local',
      kind: 'local',
      host: DEFAULT_DAEMON_HOST,
      port: DEFAULT_DAEMON_PORT,
    },
  ],
  activeMachineId: LOCAL_MACHINE_ID,
  window: { ...DEFAULT_WINDOW_STATE },
  minimizeToTrayOnClose: true,
  suspendWindowInTray: true,
  launchAtLogin: false,
  updatePolicy: 'notify',
};

export function getDesktopConfigPath(): string {
  return join(app.getPath('userData'), 'desktop-config.json');
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseValidPort(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 1 || raw > 65535) return undefined;
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const parsed = Number.parseInt(trimmed, 10);
    if (parsed >= 1 && parsed <= 65535) return parsed;
  }
  return undefined;
}

/**
 * Normalizes and validates an incoming `DAEMON_SET_TARGET` IPC payload before persisting
 * to `desktop-config.json` and switching `DaemonBridge`.
 *
 * - `mode: 'remote'` requires a valid `http://` or `https://` URL and preserves its full URL/port.
 * - `mode: 'local'` parses `target.url` (when supplied) for `hostname` and `port` (1..65535)
 *   so custom local ports are never silently dropped back to 24042.
 */
export function normalizeDaemonTargetConfig(
  target: DaemonTargetConfig | undefined,
  current: DaemonTargetConfig = DEFAULT_DESKTOP_CONFIG.daemon,
): DaemonTargetConfig {
  const mode = target?.mode === 'remote' ? 'remote' : 'local';
  const authToken = target?.authToken?.trim() || undefined;
  const fallbackHost = current.host?.trim() || DEFAULT_DAEMON_HOST;
  const fallbackPort = parseValidPort(current.port) ?? DEFAULT_DAEMON_PORT;

  if (target?.port !== undefined && parseValidPort(target.port) === undefined) {
    throw new Error('Daemon port must be an integer between 1 and 65535.');
  }
  const explicitPort = parseValidPort(target?.port);
  const explicitHost = target?.host?.trim() || undefined;

  if (mode === 'remote') {
    const rawUrl = target?.url?.trim() ?? '';
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('Remote daemon URL must be a valid http:// or https:// URL.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Remote daemon URL must use http:// or https://.');
    }
    if (parsed.port && parseValidPort(parsed.port) === undefined) {
      throw new Error('Remote daemon port must be an integer between 1 and 65535.');
    }
    const result: DaemonTargetConfig = {
      mode: 'remote',
      url: rawUrl.replace(/\/+$/, ''),
      authToken,
      host: explicitHost || fallbackHost,
      port: explicitPort ?? fallbackPort,
    };
    if (!authToken) {
      explicitlyClearedTokenTargets.add(result);
    }
    return result;
  }

  let urlHost: string | undefined;
  let urlPort: number | undefined;
  const rawUrl = target?.url?.trim() ?? '';
  if (rawUrl) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('Local daemon URL must be a valid http:// or https:// URL.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Local daemon URL must use http:// or https://.');
    }
    if (parsed.hostname) {
      urlHost = parsed.hostname;
    }
    if (parsed.port) {
      const parsedUrlPort = parseValidPort(parsed.port);
      if (parsedUrlPort === undefined) {
        throw new Error('Local daemon port must be an integer between 1 and 65535.');
      }
      urlPort = parsedUrlPort;
    } else if (parsed.protocol === 'http:') {
      urlPort = 80;
    } else if (parsed.protocol === 'https:') {
      urlPort = 443;
    }
  }

  const localResult: DaemonTargetConfig = {
    mode: 'local',
    url: undefined,
    authToken,
    host: explicitHost || urlHost || fallbackHost,
    port: explicitPort ?? urlPort ?? fallbackPort,
  };
  if (!authToken) {
    explicitlyClearedTokenTargets.add(localResult);
  }
  return localResult;
}

const MACHINE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_OR_CONTROL_RE = /[\s\x00-\x1f\x7f]/;
const SHELL_DANGEROUS_RE = /[;&|`$<>\\'"(){}[\]*?!#~/%^=,]/;
const SAFE_SSH_TARGET_RE = /^[A-Za-z0-9._:@+-]+$/;

/**
 * Validates an SSH destination (`alias`, `host`, or `user@host`), rejecting empty values,
 * leading `-` option injection (including in the host part after `@`), whitespace, control
 * characters, and shell metacharacters.
 */
export function validateSshTarget(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('SSH target must be a non-empty string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('SSH target cannot be empty.');
  }
  if (trimmed.length > 255) {
    throw new Error('SSH target is too long (maximum 255 characters).');
  }
  if (trimmed.startsWith('-')) {
    throw new Error('SSH target cannot start with "-".');
  }
  if (WHITESPACE_OR_CONTROL_RE.test(trimmed)) {
    throw new Error('SSH target cannot contain whitespace, newlines, or control characters.');
  }
  if (SHELL_DANGEROUS_RE.test(trimmed) || !SAFE_SSH_TARGET_RE.test(trimmed)) {
    throw new Error('SSH target contains disallowed characters.');
  }
  if (trimmed.includes('@')) {
    const atIndex = trimmed.lastIndexOf('@');
    const userPart = trimmed.slice(0, atIndex);
    const hostPart = trimmed.slice(atIndex + 1);
    if (!userPart || !hostPart) {
      throw new Error('SSH target with "@" must include both user and host.');
    }
    if (hostPart.startsWith('-')) {
      throw new Error('SSH target host cannot start with "-".');
    }
  }
  return trimmed;
}

export function validateMachinePort(raw: unknown, fieldName: string): number {
  const parsed = parseValidPort(raw);
  if (parsed === undefined) {
    throw new Error(`${fieldName} must be an integer between 1 and 65535.`);
  }
  return parsed;
}

export function validateHttpMachineUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('HTTP machine URL must be a valid http:// or https:// URL.');
  }
  const trimmed = raw.trim();
  if (!trimmed || WHITESPACE_OR_CONTROL_RE.test(trimmed)) {
    throw new Error('HTTP machine URL must be a valid http:// or https:// URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('HTTP machine URL must be a valid http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('HTTP machine URL must use http:// or https://.');
  }
  if (!parsed.hostname) {
    throw new Error('HTTP machine URL must include a hostname.');
  }
  if (parsed.port && parseValidPort(parsed.port) === undefined) {
    throw new Error('HTTP machine port must be an integer between 1 and 65535.');
  }
  return trimmed.replace(/\/+$/, '');
}

export function validateMachineName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Machine name must be a non-empty string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Machine name cannot be empty.');
  }
  if (trimmed.length > 120) {
    throw new Error('Machine name is too long (maximum 120 characters).');
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error('Machine name cannot contain control characters.');
  }
  return trimmed;
}

function deriveHttpMachineName(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || parsed.hostname || 'Remote HTTP';
  } catch {
    return 'Remote HTTP';
  }
}

function generateMachineId(prefix: 'ssh' | 'http', existingIds: ReadonlySet<string>): string {
  for (let i = 0; i < 8; i += 1) {
    const candidate = `${prefix}_${randomBytes(6).toString('hex')}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

export function normalizeMachineSaveInput(
  input: SaveMachineInput,
  existing?: MachineProfile,
  existingIds: ReadonlySet<string> = new Set(),
): SshMachineProfile | HttpMachineProfile {
  if (!input || typeof input !== 'object') {
    throw new Error('Invalid machine configuration payload.');
  }
  const rawKind = (input as { kind?: unknown }).kind;
  const rawId = typeof input.id === 'string' ? input.id.trim() : undefined;

  if (rawId === LOCAL_MACHINE_ID || rawKind === 'local') {
    throw new Error('Cannot modify the built-in local machine.');
  }
  if (rawId !== undefined && rawId !== '' && !MACHINE_ID_RE.test(rawId)) {
    throw new Error('Machine id must match /^[a-zA-Z0-9._-]{1,64}$/.');
  }
  if (rawKind !== 'ssh' && rawKind !== 'http') {
    throw new Error('Machine kind must be "ssh" or "http".');
  }

  const name = validateMachineName(input.name);
  const authToken =
    typeof input.authToken === 'string' && input.authToken.trim()
      ? input.authToken.trim()
      : undefined;
  const now = Date.now();
  const createdAt =
    existing && existing.kind !== 'local' && typeof existing.createdAt === 'number'
      ? existing.createdAt
      : now;
  const id = rawId && rawId !== '' ? rawId : generateMachineId(rawKind, existingIds);

  if (rawKind === 'ssh') {
    const sshInput = input as Extract<SaveMachineInput, { kind: 'ssh' }>;
    const sshTarget = validateSshTarget(sshInput.sshTarget);
    const sshPort =
      sshInput.sshPort !== undefined && sshInput.sshPort !== null && String(sshInput.sshPort).trim() !== ''
        ? validateMachinePort(sshInput.sshPort, 'SSH port')
        : undefined;
    const remotePort =
      sshInput.remotePort !== undefined &&
      sshInput.remotePort !== null &&
      String(sshInput.remotePort).trim() !== ''
        ? validateMachinePort(sshInput.remotePort, 'Remote daemon port')
        : DEFAULT_DAEMON_PORT;

    return {
      id,
      name,
      kind: 'ssh',
      sshTarget,
      ...(sshPort !== undefined ? { sshPort } : {}),
      remotePort,
      ...(authToken ? { authToken } : {}),
      createdAt,
      updatedAt: now,
    };
  }

  const httpInput = input as Extract<SaveMachineInput, { kind: 'http' }>;
  const url = validateHttpMachineUrl(httpInput.url);
  return {
    id,
    name,
    kind: 'http',
    url,
    ...(authToken ? { authToken } : {}),
    createdAt,
    updatedAt: now,
  };
}

function hasMachineTargetChanged(
  prev: MachineProfile | undefined,
  next: SshMachineProfile | HttpMachineProfile,
): boolean {
  if (!prev || prev.kind !== next.kind) return true;
  if (prev.kind === 'ssh' && next.kind === 'ssh') {
    return (
      prev.sshTarget !== next.sshTarget ||
      prev.sshPort !== next.sshPort ||
      prev.remotePort !== next.remotePort
    );
  }
  if (prev.kind === 'http' && next.kind === 'http') {
    return prev.url !== next.url;
  }
  return true;
}

function hasMachineConnectionChanged(
  prev: MachineProfile | undefined,
  next: SshMachineProfile | HttpMachineProfile,
): boolean {
  if (hasMachineTargetChanged(prev, next)) return true;
  return (prev?.authToken ?? undefined) !== (next.authToken ?? undefined);
}

export interface UpsertMachineConfigResult {
  config: DesktopConfig;
  machine: SshMachineProfile | HttpMachineProfile;
  isNew: boolean;
  connectionChanged: boolean;
}

export function upsertMachineInConfig(
  current: DesktopConfig,
  input: SaveMachineInput,
): UpsertMachineConfigResult {
  const existingIds = new Set(current.machines.map((m) => m.id));
  const rawId = typeof input?.id === 'string' ? input.id.trim() : undefined;
  const existing = rawId ? current.machines.find((m) => m.id === rawId) : undefined;
  const normalized = normalizeMachineSaveInput(input, existing, existingIds);

  const sameTarget = Boolean(existing && !hasMachineTargetChanged(existing, normalized));
  const hasExplicitAuthTokenField =
    Object.prototype.hasOwnProperty.call(input, 'authToken') && input.authToken !== undefined;
  const preserveLockedUndecryptable = Boolean(
    !normalized.authToken &&
      sameTarget &&
      !hasExplicitAuthTokenField &&
      existing &&
      loadedUndecryptableCiphertexts.has(existing),
  );
  if (!normalized.authToken) {
    if (preserveLockedUndecryptable) {
      copyTokenMetadataIfUnchanged(existing, normalized, true, undefined);
    } else {
      // Explicit machine save with empty authToken, unlocked clear, or target change clears persisted ciphertext.
      explicitlyClearedTokenTargets.add(normalized);
    }
  } else {
    copyTokenMetadataIfUnchanged(existing, normalized, sameTarget, normalized.authToken);
  }

  const nextMachines = existing
    ? current.machines.map((m) => (m.id === normalized.id ? normalized : m))
    : [...current.machines, normalized];

  let nextDaemon = current.daemon;
  if (current.activeMachineId === normalized.id && normalized.kind === 'http') {
    nextDaemon = {
      ...current.daemon,
      mode: 'remote',
      url: normalized.url,
      authToken: normalized.authToken,
    };
    if (!normalized.authToken) {
      if (preserveLockedUndecryptable) {
        copyTokenMetadataIfUnchanged(existing, nextDaemon, true, undefined);
      } else {
        explicitlyClearedTokenTargets.add(nextDaemon);
      }
    } else {
      copyTokenMetadataIfUnchanged(existing, nextDaemon, sameTarget, normalized.authToken);
    }
  }

  return {
    config: {
      ...current,
      daemon: nextDaemon,
      machines: nextMachines,
    },
    machine: normalized,
    isNew: !existing,
    connectionChanged: hasMachineConnectionChanged(existing, normalized),
  };
}

export interface RemoveMachineConfigResult {
  config: DesktopConfig;
  removed: MachineProfile;
  wasActive: boolean;
}

export function removeMachineFromConfig(
  current: DesktopConfig,
  machineId: string,
): RemoveMachineConfigResult {
  const targetId = typeof machineId === 'string' ? machineId.trim() : '';
  if (!targetId) {
    throw new Error('Machine id cannot be empty.');
  }
  if (targetId === LOCAL_MACHINE_ID) {
    throw new Error('Cannot remove the built-in local machine.');
  }
  const existing = current.machines.find((m) => m.id === targetId);
  if (!existing) {
    throw new Error(`Machine not found: ${targetId}`);
  }
  const nextMachines = current.machines.filter((m) => m.id !== targetId);
  const wasActive = current.activeMachineId === targetId;
  const localMachine = nextMachines.find(
    (m): m is LocalMachineProfile => m.id === LOCAL_MACHINE_ID && m.kind === 'local',
  );
  const nextDaemon: DaemonTargetConfig = wasActive
    ? {
        mode: 'local',
        url: undefined,
        host: localMachine?.host || current.daemon.host || DEFAULT_DAEMON_HOST,
        port: localMachine?.port ?? current.daemon.port ?? DEFAULT_DAEMON_PORT,
        authToken: localMachine?.authToken,
      }
    : current.daemon;
  if (wasActive && localMachine) {
    copyTokenMetadataIfUnchanged(localMachine, nextDaemon, true, nextDaemon.authToken);
  }

  return {
    config: {
      ...current,
      daemon: nextDaemon,
      machines: nextMachines,
      activeMachineId: wasActive ? LOCAL_MACHINE_ID : current.activeMachineId,
    },
    removed: existing,
    wasActive,
  };
}

/**
 * Keeps `machines` and `activeMachineId` synchronized when the legacy `daemon:setTarget`
 * IPC channel switches between local and direct HTTP remote targets.
 */
export function syncConfigWithLegacyDaemonTarget(
  current: DesktopConfig,
  nextTarget: DaemonTargetConfig,
): { config: DesktopConfig; activeMachineId: string } {
  const localMachine = current.machines.find(
    (m): m is LocalMachineProfile => m.id === LOCAL_MACHINE_ID && m.kind === 'local',
  );

  if (nextTarget.mode === 'local') {
    const updatedLocal: LocalMachineProfile = {
      id: LOCAL_MACHINE_ID,
      name: 'Local',
      kind: 'local',
      host: nextTarget.host || localMachine?.host || DEFAULT_DAEMON_HOST,
      port: nextTarget.port ?? localMachine?.port ?? DEFAULT_DAEMON_PORT,
      ...(nextTarget.authToken ? { authToken: nextTarget.authToken } : {}),
    };
    const nextDaemon: DaemonTargetConfig = { ...nextTarget };
    const sameLocalTarget = Boolean(
      localMachine &&
        localMachine.host === updatedLocal.host &&
        localMachine.port === updatedLocal.port,
    );
    if (!nextTarget.authToken) {
      explicitlyClearedTokenTargets.add(updatedLocal);
      explicitlyClearedTokenTargets.add(nextDaemon);
    } else {
      copyTokenMetadataIfUnchanged(localMachine, updatedLocal, sameLocalTarget, updatedLocal.authToken);
      copyTokenMetadataIfUnchanged(localMachine, nextDaemon, sameLocalTarget, nextDaemon.authToken);
    }
    const remoteMachines = current.machines.filter((m) => m.id !== LOCAL_MACHINE_ID);
    return {
      config: {
        ...current,
        daemon: nextDaemon,
        machines: [updatedLocal, ...remoteMachines],
        activeMachineId: LOCAL_MACHINE_ID,
      },
      activeMachineId: LOCAL_MACHINE_ID,
    };
  }

  const normalizedUrl = validateHttpMachineUrl(nextTarget.url);
  const existingHttp = current.machines.find(
    (m): m is HttpMachineProfile => m.kind === 'http' && m.url === normalizedUrl,
  );
  const existingIds = new Set(current.machines.map((m) => m.id));
  const now = Date.now();
  const nextHttp: HttpMachineProfile = existingHttp
    ? {
        ...existingHttp,
        url: normalizedUrl,
        ...(nextTarget.authToken ? { authToken: nextTarget.authToken } : { authToken: undefined }),
        updatedAt: now,
      }
    : {
        id: generateMachineId('http', existingIds),
        name: deriveHttpMachineName(normalizedUrl),
        kind: 'http',
        url: normalizedUrl,
        ...(nextTarget.authToken ? { authToken: nextTarget.authToken } : {}),
        createdAt: now,
        updatedAt: now,
      };
  if (!nextHttp.authToken) {
    delete nextHttp.authToken;
  }

  const nextDaemon: DaemonTargetConfig = {
    ...nextTarget,
    url: normalizedUrl,
  };
  if (!nextTarget.authToken) {
    explicitlyClearedTokenTargets.add(nextHttp);
    explicitlyClearedTokenTargets.add(nextDaemon);
  } else if (existingHttp) {
    copyTokenMetadataIfUnchanged(existingHttp, nextHttp, true, nextHttp.authToken);
    copyTokenMetadataIfUnchanged(existingHttp, nextDaemon, true, nextDaemon.authToken);
  }

  const nextMachines = existingHttp
    ? current.machines.map((m) => (m.id === existingHttp.id ? nextHttp : m))
    : [...current.machines, nextHttp];

  return {
    config: {
      ...current,
      daemon: nextDaemon,
      machines: nextMachines,
      activeMachineId: nextHttp.id,
    },
    activeMachineId: nextHttp.id,
  };
}

function parsePersistedMachines(
  rawMachines: unknown,
  rawActiveMachineId: unknown,
  daemon: DaemonTargetConfig,
  decryptedDaemonToken: DecryptedTokenResult,
  tokenCrypto: TokenStorageCrypto,
): { machines: MachineProfile[]; activeMachineId: string; sawPlaintextToken: boolean } {
  let sawPlaintextToken = false;
  const defaultLocal = createLocalMachineProfile(daemon);
  if (daemon.mode === 'local') {
    recordDecryptedTokenMetadata(defaultLocal, decryptedDaemonToken);
  }

  // Legacy desktop-config.json without `machines`: losslessly migrate active remote URL to an HTTP machine.
  if (!Array.isArray(rawMachines)) {
    if (daemon.mode === 'remote' && daemon.url) {
      try {
        const normalizedUrl = validateHttpMachineUrl(daemon.url);
        const migrated: HttpMachineProfile = {
          id: MIGRATED_REMOTE_MACHINE_ID,
          name: deriveHttpMachineName(normalizedUrl),
          kind: 'http',
          url: normalizedUrl,
          ...(daemon.authToken ? { authToken: daemon.authToken } : {}),
        };
        recordDecryptedTokenMetadata(migrated, decryptedDaemonToken);
        return {
          machines: [defaultLocal, migrated],
          activeMachineId: migrated.id,
          sawPlaintextToken,
        };
      } catch {
        // Invalid legacy remote URL falls back safely to local
      }
    }
    return {
      machines: [defaultLocal],
      activeMachineId: LOCAL_MACHINE_ID,
      sawPlaintextToken,
    };
  }

  let localProfile: LocalMachineProfile = defaultLocal;
  const remoteMachines: Array<SshMachineProfile | HttpMachineProfile> = [];
  const seenIds = new Set<string>([LOCAL_MACHINE_ID]);

  for (const entry of rawMachines) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as Record<string, unknown>;
    if (candidate.id === LOCAL_MACHINE_ID || candidate.kind === 'local') {
      const decryptedLocal = decryptPersistedAuthToken(candidate.authToken, tokenCrypto);
      if (decryptedLocal.wasPlaintext) {
        sawPlaintextToken = true;
      }
      if (daemon.mode !== 'local') {
        const savedHost =
          typeof candidate.host === 'string' && candidate.host.trim()
            ? candidate.host.trim()
            : defaultLocal.host;
        const savedPort = parseValidPort(candidate.port) ?? defaultLocal.port;
        localProfile = {
          id: LOCAL_MACHINE_ID,
          name: 'Local',
          kind: 'local',
          host: savedHost,
          port: savedPort,
          ...(decryptedLocal.value ? { authToken: decryptedLocal.value } : {}),
        };
        recordDecryptedTokenMetadata(localProfile, decryptedLocal);
      } else if (!decryptedDaemonToken.sourceCiphertext && decryptedLocal.sourceCiphertext) {
        recordDecryptedTokenMetadata(localProfile, decryptedLocal);
      }
      continue;
    }

    const rawId = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    if (!rawId || !MACHINE_ID_RE.test(rawId) || seenIds.has(rawId)) {
      continue;
    }

    try {
      const decryptedMachineToken = decryptPersistedAuthToken(candidate.authToken, tokenCrypto);
      if (decryptedMachineToken.wasPlaintext) {
        sawPlaintextToken = true;
      }
      const normalized = normalizeMachineSaveInput(
        {
          ...(candidate as unknown as SaveMachineInput),
          authToken: decryptedMachineToken.value,
        },
        {
          id: rawId,
          name: typeof candidate.name === 'string' ? candidate.name : rawId,
          kind: candidate.kind === 'ssh' ? 'ssh' : 'http',
          ...(typeof candidate.createdAt === 'number' ? { createdAt: candidate.createdAt } : {}),
        } as MachineProfile,
        seenIds,
      );
      if (typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)) {
        normalized.updatedAt = candidate.updatedAt;
      }
      recordDecryptedTokenMetadata(normalized, decryptedMachineToken);
      seenIds.add(normalized.id);
      remoteMachines.push(normalized);
    } catch {
      // Skip corrupted individual machine entries without dropping valid config
    }
  }

  const machines: MachineProfile[] = [localProfile, ...remoteMachines];
  const requestedActive =
    typeof rawActiveMachineId === 'string' ? rawActiveMachineId.trim() : LOCAL_MACHINE_ID;
  const activeMachineId = machines.some((m) => m.id === requestedActive)
    ? requestedActive
    : LOCAL_MACHINE_ID;

  return { machines, activeMachineId, sawPlaintextToken };
}

export interface ApplyDesktopPreferencesResult {
  config: DesktopConfig;
  changed: boolean;
  nextLocale?: DesktopLocale;
}

/**
 * Applies a `PREFS_SET` patch to `DesktopConfig`, saving non-autostart preferences before
 * touching the OS login-item / autostart entry so an OS autostart write failure throws a
 * clear error without losing or corrupting other preferences.
 */
export function applyDesktopPreferencesPatch(
  current: DesktopConfig,
  patch: Partial<DesktopPreferences> | undefined,
  deps: {
    saveConfig: (next: DesktopConfig) => void;
    applyLaunchAtLogin: (enabled: boolean) => void;
  },
): ApplyDesktopPreferencesResult {
  let nextConfig = current;
  let changed = false;
  let nextLocale: DesktopLocale | undefined;

  if (patch && typeof patch.minimizeToTrayOnClose === 'boolean') {
    if (nextConfig.minimizeToTrayOnClose !== patch.minimizeToTrayOnClose) {
      nextConfig = {
        ...nextConfig,
        minimizeToTrayOnClose: patch.minimizeToTrayOnClose,
      };
      changed = true;
    }
  }

  if (patch && typeof patch.suspendWindowInTray === 'boolean') {
    if (nextConfig.suspendWindowInTray !== patch.suspendWindowInTray) {
      nextConfig = {
        ...nextConfig,
        suspendWindowInTray: patch.suspendWindowInTray,
      };
      changed = true;
    }
  }

  if (patch && (patch.locale === 'en' || patch.locale === 'zh-CN')) {
    nextLocale = patch.locale;
    if (nextConfig.locale !== patch.locale) {
      nextConfig = {
        ...nextConfig,
        locale: patch.locale,
      };
      changed = true;
    }
  }

  if (changed) {
    deps.saveConfig(nextConfig);
  }

  if (patch && typeof patch.launchAtLogin === 'boolean') {
    const prevLaunchAtLogin = nextConfig.launchAtLogin;
    deps.applyLaunchAtLogin(patch.launchAtLogin);
    if (prevLaunchAtLogin !== patch.launchAtLogin) {
      const updatedWithAutoLaunch: DesktopConfig = {
        ...nextConfig,
        launchAtLogin: patch.launchAtLogin,
      };
      try {
        deps.saveConfig(updatedWithAutoLaunch);
      } catch (saveErr) {
        let rollbackError: unknown;
        try {
          deps.applyLaunchAtLogin(prevLaunchAtLogin);
        } catch (err) {
          rollbackError = err;
        }
        if (rollbackError) {
          const saveDetail = saveErr instanceof Error ? saveErr.message : String(saveErr);
          const rollbackDetail =
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          throw new Error(
            `${saveDetail} (failed to roll back system login item: ${rollbackDetail})`,
          );
        }
        throw saveErr;
      }
      nextConfig = updatedWithAutoLaunch;
      changed = true;
    }
  }

  return { config: nextConfig, changed, nextLocale };
}

export interface LoadDesktopConfigOptions {
  tokenCrypto?: TokenStorageCrypto;
}

export function loadDesktopConfig(
  configPath: string = getDesktopConfigPath(),
  options?: LoadDesktopConfigOptions,
): DesktopConfig {
  const tokenCrypto = options?.tokenCrypto ?? DEFAULT_TOKEN_STORAGE_CRYPTO;
  try {
    if (!existsSync(configPath)) {
      return structuredClone(DEFAULT_DESKTOP_CONFIG);
    }
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DesktopConfig> | null;
    if (!parsed || typeof parsed !== 'object') {
      return structuredClone(DEFAULT_DESKTOP_CONFIG);
    }

    const daemonRaw = parsed.daemon ?? DEFAULT_DESKTOP_CONFIG.daemon;
    const mode = daemonRaw.mode === 'remote' ? 'remote' : 'local';
    const decryptedDaemonToken = decryptPersistedAuthToken(daemonRaw.authToken, tokenCrypto);
    const daemon: DaemonTargetConfig = {
      mode,
      url: typeof daemonRaw.url === 'string' && daemonRaw.url.trim() ? daemonRaw.url.trim() : undefined,
      authToken: decryptedDaemonToken.value,
      host:
        typeof daemonRaw.host === 'string' && daemonRaw.host.trim()
          ? daemonRaw.host.trim()
          : DEFAULT_DAEMON_HOST,
      port:
        isFiniteNumber(daemonRaw.port) && daemonRaw.port > 0 && daemonRaw.port < 65536
          ? Math.floor(daemonRaw.port)
          : DEFAULT_DAEMON_PORT,
    };
    recordDecryptedTokenMetadata(daemon, decryptedDaemonToken);

    const winRaw = parsed.window ?? DEFAULT_WINDOW_STATE;
    const window: WindowBoundsState = {
      x: isFiniteNumber(winRaw.x) ? Math.round(winRaw.x) : undefined,
      y: isFiniteNumber(winRaw.y) ? Math.round(winRaw.y) : undefined,
      width:
        isFiniteNumber(winRaw.width) && winRaw.width >= 960
          ? Math.round(winRaw.width)
          : DEFAULT_WINDOW_STATE.width,
      height:
        isFiniteNumber(winRaw.height) && winRaw.height >= 640
          ? Math.round(winRaw.height)
          : DEFAULT_WINDOW_STATE.height,
      isMaximized: Boolean(winRaw.isMaximized),
    };

    const minimizeToTrayOnClose =
      typeof parsed.minimizeToTrayOnClose === 'boolean'
        ? parsed.minimizeToTrayOnClose
        : DEFAULT_DESKTOP_CONFIG.minimizeToTrayOnClose;

    const suspendWindowInTray =
      typeof parsed.suspendWindowInTray === 'boolean'
        ? parsed.suspendWindowInTray
        : DEFAULT_DESKTOP_CONFIG.suspendWindowInTray;

    const launchAtLogin =
      typeof parsed.launchAtLogin === 'boolean'
        ? parsed.launchAtLogin
        : DEFAULT_DESKTOP_CONFIG.launchAtLogin;

    const { machines, activeMachineId, sawPlaintextToken } = parsePersistedMachines(
      parsed.machines,
      parsed.activeMachineId,
      daemon,
      decryptedDaemonToken,
      tokenCrypto,
    );

    const locale: DesktopLocale | undefined =
      parsed.locale === 'en' || parsed.locale === 'zh-CN' ? parsed.locale : undefined;
    const updatePolicy: DesktopUpdatePolicy = parsed.updatePolicy === 'off' ? 'off' : 'notify';
    const ignoredVersion = typeof parsed.ignoredVersion === 'string'
      ? semver.valid(parsed.ignoredVersion) ?? undefined
      : undefined;

    const loaded: DesktopConfig = {
      daemon,
      machines,
      activeMachineId,
      window,
      minimizeToTrayOnClose,
      suspendWindowInTray,
      launchAtLogin,
      updatePolicy,
      ...(ignoredVersion !== undefined ? { ignoredVersion } : {}),
      ...(locale !== undefined ? { locale } : {}),
    };

    // Transparently migrate legacy plaintext authTokens to OS safeStorage encryption when available.
    if (
      (decryptedDaemonToken.wasPlaintext || sawPlaintextToken) &&
      tokenCrypto.isEncryptionAvailable()
    ) {
      saveDesktopConfig(loaded, configPath, { tokenCrypto });
    }

    return loaded;
  } catch {
    return structuredClone(DEFAULT_DESKTOP_CONFIG);
  }
}

export interface SaveDesktopConfigOptions {
  throwOnError?: boolean;
  tokenCrypto?: TokenStorageCrypto;
}

export function saveDesktopConfig(
  config: DesktopConfig,
  configPath: string = getDesktopConfigPath(),
  options?: SaveDesktopConfigOptions,
): void {
  const tokenCrypto = options?.tokenCrypto ?? DEFAULT_TOKEN_STORAGE_CRYPTO;
  const tmpPath = `${configPath}.tmp`;
  try {
    mkdirSync(dirname(configPath), { recursive: true });
    const existingDisk = readExistingDiskTokens(configPath);
    const diskConfig = prepareConfigForDisk(config, existingDisk, tokenCrypto);
    const serialized = `${JSON.stringify(diskConfig, null, 2)}\n`;
    const isPosix = process.platform !== 'win32';
    writeFileSync(
      tmpPath,
      serialized,
      isPosix ? { encoding: 'utf8', mode: 0o600 } : 'utf8',
    );
    if (isPosix) {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Best-effort tighten before atomic rename
      }
    }
    try {
      renameSync(tmpPath, configPath);
    } catch {
      writeFileSync(
        configPath,
        serialized,
        isPosix ? { encoding: 'utf8', mode: 0o600 } : 'utf8',
      );
    }
    if (isPosix) {
      try {
        chmodSync(configPath, 0o600);
      } catch {
        // Best-effort permission tighten on filesystems supporting POSIX chmod
      }
    }
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        rmSync(tmpPath, { force: true });
      }
    } catch {
      // Ignore temp cleanup errors
    }
    if (options?.throwOnError) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to save desktop preferences (${configPath}): ${detail}`);
    }
    // Non-fatal by default: do not crash app if userData is read-only
  }
}

function intersectsWorkArea(bounds: Rectangle, workArea: Rectangle): boolean {
  const overlapX =
    Math.min(bounds.x + bounds.width, workArea.x + workArea.width) -
    Math.max(bounds.x, workArea.x);
  const overlapY =
    Math.min(bounds.y + bounds.height, workArea.y + workArea.height) -
    Math.max(bounds.y, workArea.y);
  return overlapX >= 100 && overlapY >= 80;
}

/**
 * Ensures restored window bounds remain visible on at least one active display.
 */
export function resolveVisibleWindowBounds(state: WindowBoundsState): WindowBoundsState {
  try {
    const displays = screen.getAllDisplays();
    if (displays.length === 0) {
      return { ...DEFAULT_WINDOW_STATE, isMaximized: state.isMaximized };
    }

    if (state.x !== undefined && state.y !== undefined) {
      const rect: Rectangle = {
        x: state.x,
        y: state.y,
        width: state.width,
        height: state.height,
      };
      if (displays.some((d) => intersectsWorkArea(rect, d.workArea))) {
        return state;
      }
    }

    const primary = screen.getPrimaryDisplay().workArea;
    const width = Math.min(state.width, Math.max(960, primary.width));
    const height = Math.min(state.height, Math.max(640, primary.height));
    return {
      width,
      height,
      isMaximized: state.isMaximized,
    };
  } catch {
    return { ...DEFAULT_WINDOW_STATE };
  }
}
