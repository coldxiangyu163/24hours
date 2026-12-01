import { randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const SHORT_TMP_DIR_NAME_PATTERN = /^24h-[0-9a-f]{6}$/;

const MAX_CREATE_ATTEMPTS = 16;

export interface ShortTmpDirManagerOptions {
  /** Optional explicit parent directory (primarily for test isolation). */
  baseDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Optional override for writable directory probe (used in cross-platform unit tests). */
  isWritableDir?: (dir: string) => boolean;
}

function defaultIsWritableDir(dir: string): boolean {
  try {
    const st = statSync(dir);
    if (!st.isDirectory()) return false;
    accessSync(dir, fsConstants.W_OK | fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the parent directory for 24hours short temporary directories:
 * - Explicit `options.baseDir` always wins (used for test isolation).
 * - On macOS (`darwin`), when `env.TMPDIR` is not explicitly set and `/tmp` is writable,
 *   prefers `/tmp` to avoid `/var/folders/...` exceeding 49 chars (Chromium AF_UNIX 108-byte limit).
 * - On other platforms (or when `TMPDIR` is explicitly set), uses the platform temp directory.
 */
export function resolveShortTmpBaseDir(options: ShortTmpDirManagerOptions = {}): string {
  if (options.baseDir && options.baseDir.trim().length > 0) {
    return resolve(options.baseDir.trim());
  }

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const isWritable = options.isWritableDir ?? defaultIsWritableDir;

  if (platform === 'darwin') {
    const explicitTmp = typeof env.TMPDIR === 'string' ? env.TMPDIR.trim() : '';
    if (!explicitTmp && isWritable('/tmp')) {
      return '/tmp';
    }
    if (explicitTmp) {
      return resolve(explicitTmp);
    }
  }

  if (options.env && options.env !== process.env) {
    const candidate =
      platform === 'win32'
        ? env.TEMP || env.TMP || env.TMPDIR
        : env.TMPDIR || env.TMP || env.TEMP;
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return resolve(candidate.trim());
    }
  }

  return tmpdir();
}

function normalizePathForCompare(p: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * Manages dedicated, permission-hardened (`0700`), short-path (`24h-<6hex>`) temporary
 * directories scoped to tasks and managed PTY panes, with strict 4-point cleanup guards
 * to prevent symlink hijacking or accidental deletion outside tracked directories.
 */
export class ShortTmpDirManager {
  readonly baseDir: string;
  readonly platform: NodeJS.Platform;

  private readonly createdDirs = new Set<string>();
  private readonly taskDirs = new Map<string, string>();
  private readonly paneDirs = new Map<string, string>();
  private readonly workspaceTaskKeys = new Map<string, Set<string>>();
  private readonly workspacePaneKeys = new Map<string, Set<string>>();

  constructor(options: ShortTmpDirManagerOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.baseDir = resolveShortTmpBaseDir(options);
  }

  private taskKey(workspaceId: string, taskId: string): string {
    return `${workspaceId}\0${taskId}`;
  }

  private paneKey(workspaceId: string, paneId: string): string {
    return `${workspaceId}\0${paneId}`;
  }

  private isSafeManagedDir(dirPath: string): boolean {
    if (!this.createdDirs.has(dirPath)) return false;
    if (!SHORT_TMP_DIR_NAME_PATTERN.test(basename(dirPath))) return false;

    let canonicalParent: string;
    let canonicalBase: string;
    try {
      canonicalParent = realpathSync(dirname(dirPath));
      canonicalBase = realpathSync(this.baseDir);
    } catch {
      return false;
    }

    if (
      normalizePathForCompare(canonicalParent, this.platform) !==
      normalizePathForCompare(canonicalBase, this.platform)
    ) {
      return false;
    }

    let st;
    try {
      st = lstatSync(dirPath);
    } catch {
      return false;
    }

    if (!st.isDirectory() || st.isSymbolicLink()) {
      return false;
    }

    if (this.platform !== 'win32' && typeof process.getuid === 'function') {
      if (st.uid !== process.getuid()) {
        return false;
      }
    }

    return true;
  }

  private createManagedDir(): string {
    if (!existsSync(this.baseDir)) {
      mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    }

    for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
      const name = `24h-${randomBytes(3).toString('hex')}`;
      const candidate = join(this.baseDir, name);
      try {
        mkdirSync(candidate, { recursive: false, mode: 0o700 });
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST') {
          continue;
        }
        throw err;
      }

      if (this.platform !== 'win32') {
        chmodSync(candidate, 0o700);
      }

      const st = lstatSync(candidate);
      if (!st.isDirectory() || st.isSymbolicLink()) {
        throw new Error(`Refusing unsafe temporary directory candidate: ${candidate}`);
      }
      if (this.platform !== 'win32' && typeof process.getuid === 'function') {
        if (st.uid !== process.getuid()) {
          throw new Error(`Temporary directory owner mismatch: ${candidate}`);
        }
      }

      this.createdDirs.add(candidate);
      return candidate;
    }

    throw new Error(
      `Failed to allocate a unique 24hours temporary directory in ${this.baseDir} after ${MAX_CREATE_ATTEMPTS} attempts.`,
    );
  }

  ensureTaskTmpDir(workspaceId: string, taskId: string): string {
    const key = this.taskKey(workspaceId, taskId);
    const existing = this.taskDirs.get(key);
    if (existing && this.isSafeManagedDir(existing)) {
      return existing;
    }
    if (existing) {
      this.createdDirs.delete(existing);
    }
    const dir = this.createManagedDir();
    this.taskDirs.set(key, dir);
    let keys = this.workspaceTaskKeys.get(workspaceId);
    if (!keys) {
      keys = new Set();
      this.workspaceTaskKeys.set(workspaceId, keys);
    }
    keys.add(key);
    return dir;
  }

  ensurePaneTmpDir(workspaceId: string, paneId: string): string {
    const key = this.paneKey(workspaceId, paneId);
    const existing = this.paneDirs.get(key);
    if (existing && this.isSafeManagedDir(existing)) {
      return existing;
    }
    if (existing) {
      this.createdDirs.delete(existing);
    }
    const dir = this.createManagedDir();
    this.paneDirs.set(key, dir);
    let keys = this.workspacePaneKeys.get(workspaceId);
    if (!keys) {
      keys = new Set();
      this.workspacePaneKeys.set(workspaceId, keys);
    }
    keys.add(key);
    return dir;
  }

  getTaskTmpDir(workspaceId: string, taskId: string): string | undefined {
    return this.taskDirs.get(this.taskKey(workspaceId, taskId));
  }

  getPaneTmpDir(workspaceId: string, paneId: string): string | undefined {
    return this.paneDirs.get(this.paneKey(workspaceId, paneId));
  }

  listTrackedDirs(): string[] {
    return [...this.createdDirs];
  }

  private removeFromIndex(dirPath: string): void {
    this.createdDirs.delete(dirPath);
    for (const [k, v] of this.taskDirs.entries()) {
      if (v === dirPath) {
        this.taskDirs.delete(k);
        const wsId = k.split('\0')[0];
        const set = this.workspaceTaskKeys.get(wsId);
        set?.delete(k);
        if (set && set.size === 0) this.workspaceTaskKeys.delete(wsId);
      }
    }
    for (const [k, v] of this.paneDirs.entries()) {
      if (v === dirPath) {
        this.paneDirs.delete(k);
        const wsId = k.split('\0')[0];
        const set = this.workspacePaneKeys.get(wsId);
        set?.delete(k);
        if (set && set.size === 0) this.workspacePaneKeys.delete(wsId);
      }
    }
  }

  /**
   * Removes `dirPath` ONLY if ALL 4 safety invariants hold:
   * 1. Created and registered by this `ShortTmpDirManager` instance;
   * 2. Basename strictly matches `/^24h-[0-9a-f]{6}$/`;
   * 3. Canonical parent (`realpathSync(dirname)`) equals canonical `baseDir`;
   * 4. `lstatSync(dirPath)` is a real directory (not a symlink) owned by current uid on POSIX.
   */
  cleanupDir(dirPath: string): boolean {
    if (!this.createdDirs.has(dirPath)) {
      return false;
    }

    if (!this.isSafeManagedDir(dirPath)) {
      // Untrack without deleting if the directory disappeared or was tampered with (e.g. symlink swap)
      this.removeFromIndex(dirPath);
      return false;
    }

    try {
      rmSync(dirPath, { recursive: true, force: true });
      this.removeFromIndex(dirPath);
      return true;
    } catch {
      return false;
    }
  }

  cleanupTaskTmpDir(workspaceId: string, taskId: string): boolean {
    const key = this.taskKey(workspaceId, taskId);
    const dirPath = this.taskDirs.get(key);
    if (!dirPath) return false;
    const removed = this.cleanupDir(dirPath);
    this.taskDirs.delete(key);
    const set = this.workspaceTaskKeys.get(workspaceId);
    set?.delete(key);
    if (set && set.size === 0) this.workspaceTaskKeys.delete(workspaceId);
    return removed;
  }

  cleanupPaneTmpDir(workspaceId: string, paneId: string): boolean {
    const key = this.paneKey(workspaceId, paneId);
    const dirPath = this.paneDirs.get(key);
    if (!dirPath) return false;
    const removed = this.cleanupDir(dirPath);
    this.paneDirs.delete(key);
    const set = this.workspacePaneKeys.get(workspaceId);
    set?.delete(key);
    if (set && set.size === 0) this.workspacePaneKeys.delete(workspaceId);
    return removed;
  }

  cleanupWorkspaceTmpDirs(workspaceId: string): number {
    let cleaned = 0;
    const taskKeys = [...(this.workspaceTaskKeys.get(workspaceId) ?? [])];
    for (const key of taskKeys) {
      const dir = this.taskDirs.get(key);
      if (dir && this.cleanupDir(dir)) {
        cleaned += 1;
      }
      this.taskDirs.delete(key);
    }
    this.workspaceTaskKeys.delete(workspaceId);

    const paneKeys = [...(this.workspacePaneKeys.get(workspaceId) ?? [])];
    for (const key of paneKeys) {
      const dir = this.paneDirs.get(key);
      if (dir && this.cleanupDir(dir)) {
        cleaned += 1;
      }
      this.paneDirs.delete(key);
    }
    this.workspacePaneKeys.delete(workspaceId);
    return cleaned;
  }

  cleanupAll(): number {
    let cleaned = 0;
    for (const dir of [...this.createdDirs]) {
      if (this.cleanupDir(dir)) {
        cleaned += 1;
      }
    }
    this.createdDirs.clear();
    this.taskDirs.clear();
    this.paneDirs.clear();
    this.workspaceTaskKeys.clear();
    this.workspacePaneKeys.clear();
    return cleaned;
  }
}
