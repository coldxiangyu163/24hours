import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  ensureCliShim as ensureSharedCliShim,
  type EnsureCliShimOptions,
  type EnsureCliShimResult,
} from '@24hours/cli/install';
import type { PaneConfig, WorkspaceConfig } from '@24hours/shared';
import { execFileCapture } from '../execUtil.js';

const require = createRequire(import.meta.url);

export const SESSION_LOG_TAIL_MAX_BYTES = 128 * 1024;

export interface EnsureDarwinSpawnHelperOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  /** Override `node-pty` package directory (defaults to resolving `node-pty/package.json`). */
  nodePtyPkgDir?: string;
  /** Override Electron `process.resourcesPath` for packaged `app.asar.unpacked` resolution. */
  resourcesPath?: string;
}

/**
 * Ensures `node-pty`'s macOS `spawn-helper` binary has owner-execute permission (`0o100`).
 * Some tarballs / unpackers on macOS drop the executable bit on prebuilt `spawn-helper`,
 * causing `posix_spawn failed`. Checks both dev `node_modules` and packaged
 * `app.asar.unpacked` locations; failures degrade silently and never block pane startup.
 */
export function ensureDarwinSpawnHelperExecutable(
  options: EnsureDarwinSpawnHelperOptions = {},
): string[] {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return [];

  const arch = options.arch ?? process.arch;
  const pkgDirs = new Set<string>();

  const addPkgDir = (dir: string | undefined) => {
    if (!dir) return;
    pkgDirs.add(dir);
    // When running from an Electron ASAR archive, native helpers live in `app.asar.unpacked`.
    const asarToken = `.asar${sep}`;
    const unpackedToken = `.asar.unpacked${sep}`;
    if (dir.includes(asarToken) && !dir.includes(unpackedToken)) {
      pkgDirs.add(dir.replace(asarToken, unpackedToken));
    }
  };

  if (options.nodePtyPkgDir) {
    addPkgDir(options.nodePtyPkgDir);
  } else {
    try {
      addPkgDir(dirname(require.resolve('node-pty/package.json')));
    } catch {
      // ignore if node-pty package.json cannot be resolved
    }
  }

  const resourcesPath =
    options.resourcesPath !== undefined
      ? options.resourcesPath
      : options.nodePtyPkgDir
        ? undefined
        : (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    pkgDirs.add(join(resourcesPath, 'app.asar.unpacked', 'node_modules', 'node-pty'));
  }

  const candidates = new Set<string>();
  for (const pkgDir of pkgDirs) {
    candidates.add(join(pkgDir, 'prebuilds', `darwin-${arch}`, 'spawn-helper'));
    candidates.add(join(pkgDir, 'build', 'Release', 'spawn-helper'));
  }

  const repaired: string[] = [];
  for (const candidate of candidates) {
    try {
      const st = statSync(candidate);
      if (!st.isFile()) continue;
      if ((st.mode & 0o100) === 0) {
        chmodSync(candidate, (st.mode & 0o777) | 0o755);
        repaired.push(candidate);
      }
    } catch {
      // Silent fallback on missing file, ASAR virtual path, or read-only filesystem
    }
  }

  return repaired;
}

let darwinSpawnHelperChecked = false;

export function ensureDarwinSpawnHelperExecutableOnce(): void {
  if (darwinSpawnHelperChecked) return;
  darwinSpawnHelperChecked = true;
  ensureDarwinSpawnHelperExecutable();
}

export interface ResolveDarwinLsofOptions {
  env?: NodeJS.ProcessEnv;
  isExecutable?: (filePath: string) => boolean;
}

function defaultIsExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves `lsof` on macOS from `PATH`, falling back to `/usr/sbin/lsof` when `PATH`
 * omits `/usr/sbin` (common under GUI-launched Electron apps and minimal launchd envs).
 */
export function resolveDarwinLsofExecutable(options: ResolveDarwinLsofOptions = {}): string {
  const env = options.env ?? process.env;
  const isExecutable = options.isExecutable ?? defaultIsExecutableFile;

  let pathValue = '';
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === 'path' && typeof v === 'string') {
      pathValue = v;
      break;
    }
  }

  if (pathValue) {
    for (const rawDir of pathValue.split(':')) {
      const dir = rawDir.trim();
      if (!dir) continue;
      const candidate = join(dir, 'lsof');
      if (isExecutable(candidate)) {
        return candidate;
      }
    }
  }

  if (isExecutable('/usr/sbin/lsof')) {
    return '/usr/sbin/lsof';
  }

  return 'lsof';
}

/**
 * Computes a deterministic SHA-256 signature of startup-level pane configuration fields
 * that affect a spawned PTY process (`adapterId`, `role`, `model`, `command`, `args`,
 * `autoApprove`, `systemPrompt`, `permissionScope`, `cwd`, `env`).
 * Non-startup metadata (`name`, `tab`, `autoRestart`, `persistent`, `order`, `sessionId`)
 * is intentionally excluded so editing those fields never flags a running pane as needing restart.
 */
export function computePaneStartupConfigSignature(
  pane: Pick<
    PaneConfig,
    | 'adapterId'
    | 'role'
    | 'model'
    | 'command'
    | 'args'
    | 'autoApprove'
    | 'systemPrompt'
    | 'promptMode'
    | 'permissionScope'
    | 'cwd'
    | 'env'
  >,
): string {
  const envEntries = pane.env
    ? Object.entries(pane.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
  const normalized = {
    adapterId: pane.adapterId,
    role: pane.role,
    model: pane.model?.trim() || '',
    command: pane.command?.trim() || '',
    args: Array.isArray(pane.args) ? pane.args : [],
    autoApprove: pane.permissionScope === 'read-only' ? false : pane.autoApprove === true,
    systemPrompt: pane.systemPrompt?.trim() || '',
    promptMode:
      pane.promptMode ??
      (pane.systemPrompt && pane.systemPrompt.trim().length > 0 ? 'replace' : 'inherit'),
    permissionScope: pane.permissionScope,
    cwd: pane.cwd?.trim() || '',
    env: envEntries,
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

const AGY_CONVERSATION_LOG_RE =
  /(?:(?:Created|Resuming|Streaming)|(?:Forwarding|Sending)\s+user\s+message\s+to|RerenderAll\)\s+for)\s+conversation\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const CODEX_SESSION_ID_OUTPUT_RE =
  /\bsession\s+id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const OPENCODE_SESSION_ID_OUTPUT_RE = /\bsession\s+id:\s*(ses_[a-zA-Z0-9_-]{8,})/gi;

export function sanitizePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function assertSafeOwnedDirectoryPath(
  dirPath: string,
  purpose: string,
  platform: NodeJS.Platform = process.platform,
): void {
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(
        `Refusing to ${purpose} in unsafe directory (symlink or non-directory): ${dirPath}`,
      );
    }
  } else {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  const st = lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(
      `Refusing to ${purpose} in unsafe directory (symlink or non-directory): ${dirPath}`,
    );
  }
  if (
    platform !== 'win32' &&
    typeof process.getuid === 'function' &&
    st.uid !== process.getuid()
  ) {
    throw new Error(
      `Refusing to ${purpose} in directory not owned by current user: ${dirPath}`,
    );
  }
  if (platform !== 'win32') {
    try {
      chmodSync(dirPath, 0o700);
    } catch {
      // ignore chmod errors on filesystems that do not support POSIX modes
    }
  }
}

/**
 * Returns the ephemeral per-pane prompt rule directory under `<dataDir>/prompts/<paneId>`
 * used by adapters with `systemPromptMode === 'rule_dir'` (e.g. `agy --add-dir <dir>`).
 */
export function resolvePanePromptRuleDir(dataDir: string, paneId: string): string {
  const safePaneId = sanitizePathSegment(paneId.trim() || 'pane');
  return join(resolve(dataDir), 'prompts', safePaneId);
}

/**
 * Materializes `<dataDir>/prompts/<paneId>/AGENTS.md` atomically inside a symlink-safe,
 * user-owned (`0o700`) directory so adapters with `systemPromptMode === 'rule_dir'`
 * cumulatively load per-pane role & language instructions without polluting the repo or global config.
 */
export function ensurePanePromptRuleDir(
  dataDir: string,
  paneId: string,
  promptText: string,
): string {
  const promptsRoot = join(resolve(dataDir), 'prompts');
  const ruleDir = resolvePanePromptRuleDir(dataDir, paneId);
  assertSafeOwnedDirectoryPath(promptsRoot, 'write pane prompt rules');
  assertSafeOwnedDirectoryPath(ruleDir, 'write pane prompt rules');

  const targetPath = join(ruleDir, 'AGENTS.md');
  const tmpPath = join(ruleDir, `.AGENTS.md.${process.pid}.${randomUUID()}.tmp`);
  const content = `${promptText.trim()}\n`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // ignore chmod errors on filesystems that do not support POSIX modes
      }
    }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
  return ruleDir;
}

/**
 * Returns the per-pane isolated session storage directory under `<dataDir>/sessions/<paneId>`
 * used by adapters with `sessionIsolationMode === 'session_dir'` (`omp`, `pi`).
 */
export function resolvePaneSessionDir(dataDir: string, paneId: string): string {
  return join(resolve(dataDir), 'sessions', sanitizePathSegment(paneId));
}

/**
 * Returns the per-pane CLI log file path under `<dataDir>/sessions/<adapter>-<paneId>.log`
 * used by adapters with `sessionIsolationMode === 'log_capture'` (`agy`).
 */
export function resolvePaneLogFilePath(
  dataDir: string,
  adapterId: string,
  paneId: string,
): string {
  return join(
    resolve(dataDir),
    'sessions',
    `${sanitizePathSegment(adapterId)}-${sanitizePathSegment(paneId)}.log`,
  );
}

/**
 * Returns `true` when `dirPath` exists and contains at least one non-empty saved session file
 * (checks up to 2 directory levels deep so both flat and per-cwd subdirectory layouts match).
 */
export function hasSavedSessionFiles(dirPath: string, maxDepth = 2): boolean {
  if (!dirPath || !existsSync(dirPath)) return false;

  const scan = (currentDir: string, depth: number): boolean => {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (
        entry.name.startsWith('.') ||
        entry.name.endsWith('.lock') ||
        entry.name.endsWith('.tmp')
      ) {
        continue;
      }
      const fullPath = join(currentDir, entry.name);
      if (entry.isFile()) {
        try {
          if (statSync(fullPath).size > 0) return true;
        } catch {
          // ignore transient races
        }
      } else if (entry.isDirectory() && depth < maxDepth) {
        if (scan(fullPath, depth + 1)) return true;
      }
    }
    return false;
  };

  return scan(dirPath, 0);
}

/**
 * Extracts the latest active/created/resumed conversation UUID from an `agy` CLI `--log-file`.
 */
export function extractAgyConversationIdFromLog(logContent: string): string | undefined {
  if (!logContent) return undefined;
  let lastId: string | undefined;
  AGY_CONVERSATION_LOG_RE.lastIndex = 0;
  for (const match of logContent.matchAll(AGY_CONVERSATION_LOG_RE)) {
    if (match[1]) {
      lastId = match[1].toLowerCase();
    }
  }
  return lastId;
}

/**
 * Opportunistically extracts a session ID from clean PTY output for `captured_id` adapters.
 */
export function extractCapturedSessionIdFromOutput(
  adapterId: string,
  cleanText: string,
): string | undefined {
  if (!cleanText) return undefined;
  if (adapterId === 'codex') {
    let lastId: string | undefined;
    CODEX_SESSION_ID_OUTPUT_RE.lastIndex = 0;
    for (const match of cleanText.matchAll(CODEX_SESSION_ID_OUTPUT_RE)) {
      if (match[1]) lastId = match[1].toLowerCase();
    }
    return lastId;
  }
  if (adapterId === 'opencode') {
    let lastId: string | undefined;
    OPENCODE_SESSION_ID_OUTPUT_RE.lastIndex = 0;
    for (const match of cleanText.matchAll(OPENCODE_SESSION_ID_OUTPUT_RE)) {
      if (match[1]) lastId = match[1];
    }
    return lastId;
  }
  return undefined;
}

/**
 * 在哪个环境里找 CLI 的会话目录：传窗格子进程实际拿到的环境和启动目录，结果才和 CLI 自己读写的位置一致。
 */
export interface SessionStoreLookup {
  env?: NodeJS.ProcessEnv;
  /** 直接指定主目录（测试用）；不给时按 CLI 的规则取，见 SESSION_STORES */
  homeDir?: string;
  /** 子进程的平台：Windows 上环境变量名不分大小写 */
  platform?: NodeJS.Platform;
  /** 子进程的启动目录：路径变量写相对路径时，CLI 按它解析 */
  cwd?: string;
}

/** 按子进程看到的方式读一个路径变量：Windows 上变量名不分大小写，相对路径按子进程启动目录解析。 */
function readChildPathVar(name: string, lookup: SessionStoreLookup): string | undefined {
  const env = lookup.env ?? process.env;
  const key =
    (lookup.platform ?? process.platform) === 'win32'
      ? Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase())
      : name;
  const value = key ? env[key]?.trim() : undefined;
  return value ? resolve(lookup.cwd ?? process.cwd(), value) : undefined;
}

/**
 * 各 CLI 的会话目录：显式变量（dirVar）有值就用它，否则是 CLI 主目录下的 defaultDir。
 * 主目录在 Unix 上都读子进程的 HOME；Windows 上按 CLI 的实现语言不同：
 * - Node 写的 claude、gemini 用 os.homedir()，读子进程环境里的 USERPROFILE；
 * - Rust 写的 codex 用 dirs::home_dir()，取系统配置文件目录（SHGetKnownFolderPath(FOLDERID_Profile)），不看 USERPROFILE。
 */
const SESSION_STORES = {
  claude: { dirVar: 'CLAUDE_CONFIG_DIR', defaultDir: '.claude', windowsHome: 'USERPROFILE' },
  gemini: { dirVar: undefined, defaultDir: '.gemini', windowsHome: 'USERPROFILE' },
  codex: { dirVar: 'CODEX_HOME', defaultDir: '.codex', windowsHome: 'system-profile' },
} as const satisfies Record<
  string,
  { dirVar: string | undefined; defaultDir: string; windowsHome: 'USERPROFILE' | 'system-profile' }
>;

function resolveSessionStoreDir(cli: keyof typeof SESSION_STORES, lookup: SessionStoreLookup): string {
  const store = SESSION_STORES[cli];
  const explicit = store.dirVar ? readChildPathVar(store.dirVar, lookup) : undefined;
  if (explicit) return explicit;
  let home = lookup.homeDir;
  if (!home) {
    if ((lookup.platform ?? process.platform) !== 'win32') {
      home = readChildPathVar('HOME', lookup);
    } else if (store.windowsHome === 'USERPROFILE') {
      home = readChildPathVar('USERPROFILE', lookup);
    }
    // 取不到时用 daemon 自己的 os.homedir()。Windows 上 codex 的系统配置文件目录 daemon 这边取不到，
    // 也用它近似：daemon 自己的 USERPROFILE 通常就是系统配置文件目录，窗格改 USERPROFILE 影响不到 codex
    home ??= homedir();
  }
  return join(home, store.defaultDir);
}

/**
 * Checks whether Claude Code has persisted `<sessionId>.jsonl` under `<CLAUDE_CONFIG_DIR|~/.claude>/projects/<project>/`.
 * Needed because `claude --resume <uuid>` exits with an error if no turn was ever persisted for `<uuid>`.
 */
export function claudeSessionFileExists(sessionId: string, options: SessionStoreLookup = {}): boolean {
  const trimmed = sessionId.trim();
  if (!trimmed) return false;
  const configDir = resolveSessionStoreDir('claude', options);
  const projectsDir = join(configDir, 'projects');
  if (!existsSync(projectsDir)) return false;

  const targetFile = `${trimmed}.jsonl`;
  try {
    const entries = readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = join(projectsDir, entry.name, targetFile);
      if (existsSync(candidate)) {
        try {
          if (statSync(candidate).size > 0) return true;
        } catch {
          // ignore transient races
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Checks whether Gemini CLI has persisted a chat session file for `<sessionId>` under `~/.gemini/tmp/<project>/chats/`.
 * Needed because `gemini --resume <uuid>` fails if no session exists yet for `<uuid>`.
 */
export function geminiSessionFileExists(sessionId: string, options: SessionStoreLookup = {}): boolean {
  const trimmed = sessionId.trim().toLowerCase();
  if (!trimmed) return false;
  const tmpBase = join(resolveSessionStoreDir('gemini', options), 'tmp');
  if (!existsSync(tmpBase)) return false;

  const shortPrefix = trimmed.slice(0, 8);
  try {
    const projectDirs = readdirSync(tmpBase, { withFileTypes: true });
    for (const projectDir of projectDirs) {
      if (!projectDir.isDirectory()) continue;
      const chatsDir = join(tmpBase, projectDir.name, 'chats');
      if (!existsSync(chatsDir)) continue;
      let files: string[];
      try {
        files = readdirSync(chatsDir);
      } catch {
        continue;
      }
      for (const file of files) {
        const lower = file.toLowerCase();
        if (!lower.endsWith('.json')) continue;
        if (lower.includes(trimmed) || lower.endsWith(`-${shortPrefix}.json`)) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Checks whether Codex has saved a rollout for `<sessionId>` under
 * `<CODEX_HOME|~/.codex>/sessions/<yyyy>/<mm>/<dd>/rollout-<timestamp>-<sessionId>.jsonl`.
 * Codex prints its session ID as soon as it starts, but the rollout may never be written (e.g. a session
 * that never got a message); `codex resume <id>` then exits with "No saved session found".
 */
export function codexSessionFileExists(sessionId: string, options: SessionStoreLookup = {}): boolean {
  const trimmed = sessionId.trim().toLowerCase();
  if (!trimmed) return false;
  const codexHome = resolveSessionStoreDir('codex', options);
  const suffix = `-${trimmed}.jsonl`;
  const listSubdirs = (dir: string): string[] => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(dir, entry.name));
    } catch {
      return [];
    }
  };

  for (const yearDir of listSubdirs(join(codexHome, 'sessions'))) {
    for (const monthDir of listSubdirs(yearDir)) {
      for (const dayDir of listSubdirs(monthDir)) {
        let files: string[];
        try {
          files = readdirSync(dayDir);
        } catch {
          continue;
        }
        for (const file of files) {
          if (!file.toLowerCase().endsWith(suffix)) continue;
          try {
            if (statSync(join(dayDir, file)).size > 0) return true;
          } catch {
            // ignore transient races
          }
        }
      }
    }
  }
  return false;
}

/**
 * Whether a session ID captured from a `captured_id` adapter's output can still be resumed.
 * Codex is checked on disk; adapters whose session store is not known here (opencode) are trusted as captured.
 */
export function isCapturedSessionResumable(
  adapterId: string,
  sessionId: string,
  options: SessionStoreLookup = {},
): boolean {
  if (adapterId === 'codex') {
    return codexSessionFileExists(sessionId, options);
  }
  return true;
}

export function hasExplicitUuidSessionOnDisk(
  adapterId: string,
  sessionId: string,
  options: SessionStoreLookup = {},
): boolean {
  if (adapterId === 'claude') {
    return claudeSessionFileExists(sessionId, options);
  }
  if (adapterId === 'gemini') {
    return geminiSessionFileExists(sessionId, options);
  }
  return false;
}

export function readLogFileTail(filePath: string, maxBytes = SESSION_LOG_TAIL_MAX_BYTES): string {
  try {
    const stats = statSync(filePath);
    if (stats.size <= 0) return '';
    if (stats.size <= maxBytes) {
      return readFileSync(filePath, 'utf8');
    }
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const bytesRead = readSync(fd, buf, 0, maxBytes, stats.size - maxBytes);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function escapePosixSingleQuotes(value: string): string {
  return value.replace(/'/g, "'\\''");
}

export type InteractiveShell = 'posix' | 'fish' | 'cmd' | 'powershell';

export function interactiveShell(command: string, args: readonly string[]): InteractiveShell | undefined {
  const name = command.split(/[\\/]/).pop()?.toLowerCase().replace(/\.exe$/, '');
  if (name === 'cmd') return args.some((a) => /^\/c/i.test(a)) ? undefined : 'cmd';
  if (name === 'powershell' || name === 'pwsh') {
    return args.some((a) => /^[-/](?:c|command|commandwithargs|e|enc|encodedcommand|f|file|noni|noninteractive)$/i.test(a))
      ? undefined : 'powershell';
  }
  if (!name || !/^(?:(?:ba|z|da|k)?sh|fish)$/.test(name)) return;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (/^(?:--rcfile|--init-file|-o|-O)$/.test(arg)) i++;
    else if (!arg.startsWith('-') || /^-[^-]*c|^--command(?:=|$)/.test(arg)) return;
  }
  return name === 'fish' ? 'fish' : 'posix';
}

export function shellAlignmentCommand(
  shell: InteractiveShell, path: string, fields: [string, string][], marker: string,
): string {
  const left = marker.slice(0, 8);
  const right = marker.slice(8);
  const target = shell === 'cmd' || shell === 'powershell' ? realpathOrResolve(path) : path;
  if (/[\r\n]/.test(target)) throw new Error('Unsupported shell directory.');
  if (shell === 'cmd') {
    if (/["%!]/.test(target) || fields.some(([, value]) => /["%!]/.test(value))) throw new Error('Unsupported cmd environment value.');
    // %CD% expands before cd runs. Resolve the FOR variable against the new directory instead.
    return 'cd /d "' + target + '" && for %I in (.) do if /I "%~fI"=="' + target + '" (' +
      fields.map(([key, value]) => 'set "' + key + '=' + value + '"').join(' && ') + ' && echo ' + left + '^' + right + ')';
  }
  const quote = (value: string) => "'" + (shell === 'powershell' ? value.replaceAll("'", "''")
    : shell === 'fish' ? value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") : escapePosixSingleQuotes(value)) + "'";
  const dir = quote(target);
  if (shell === 'powershell') {
    return 'Set-Location -LiteralPath ' + dir + '; if ($? -and $PWD.ProviderPath -ceq ' + dir + ') { ' +
      fields.map(([key, value]) => '$env:' + key + ' = ' + quote(value)).join('; ') +
      '; Write-Output (' + quote(left) + ' + ' + quote(right) + ') }';
  }
  const setEnv = shell === 'fish'
    ? fields.map(([key, value]) => 'set -gx ' + key + ' ' + quote(value)).join(' && ')
    : 'export ' + fields.map(([key, value]) => key + '=' + quote(value)).join(' ');
  // A successful command (e.g. a draft ending in echo) does not prove cd ran. Compare directory identities.
  return 'cd ' + dir + ' && test . -ef ' + dir + ' && ' + setEnv + " && printf '%s%s\\n' " + left + ' ' + right;
}

function quoteForWindowsCmd(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>^()%]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * Resolves the final executable and arguments for `node-pty` across POSIX and Windows ConPTY.
 * On Windows, `.cmd` and `.bat` wrappers (e.g. npm global CLIs like `claude.cmd`, `codex.cmd`)
 * cannot be launched directly via `CreateProcessW` and must be wrapped in `cmd.exe /d /s /c`
 * using a verbatim CommandLine string so inner quotes are preserved.
 */
export function resolvePtySpawnCommand(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[] | string } {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const comspec = env.COMSPEC || 'cmd.exe';
    const quotedCmd = `"${command}"`;
    const formattedArgs = args.map(quoteForWindowsCmd).join(' ');
    const inner = formattedArgs ? `${quotedCmd} ${formattedArgs}` : quotedCmd;
    return {
      file: comspec,
      args: `/d /s /c "${inner}"`,
    };
  }
  return { file: command, args };
}

/**
 * Merges environment dictionaries cleanly across POSIX and Windows (case-insensitive key
 * reconciliation on `win32` so `Path`/`PATH` are never duplicated) and guarantees `binDir`
 * is prepended to the canonical PATH entry.
 */
export function mergeEnvWithPrependedPath(
  baseEnv: Record<string, string | undefined>,
  layers: Array<Record<string, string | undefined> | undefined>,
  binDir: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const isWin = platform === 'win32';
  const pathDelim = isWin ? ';' : ':';
  const result: Record<string, string> = {};
  const lowerToKey = new Map<string, string>();

  const setEntry = (key: string, value: string | undefined) => {
    if (typeof value !== 'string') return;
    if (isWin) {
      const lower = key.toLowerCase();
      const existingKey = lowerToKey.get(lower);
      if (existingKey && existingKey !== key) {
        result[existingKey] = value;
        return;
      }
      lowerToKey.set(lower, key);
    }
    result[key] = value;
  };

  for (const [k, v] of Object.entries(baseEnv)) {
    setEntry(k, v);
  }
  for (const layer of layers) {
    if (!layer) continue;
    for (const [k, v] of Object.entries(layer)) {
      setEntry(k, v);
    }
  }

  const pathKey = isWin ? (lowerToKey.get('path') ?? 'Path') : 'PATH';
  const existing = result[pathKey] ?? '';
  const parts = existing.split(pathDelim).filter(Boolean);
  const normalizedTarget = isWin ? binDir.toLowerCase() : binDir;
  const alreadyFirst =
    parts.length > 0 && (isWin ? parts[0].toLowerCase() : parts[0]) === normalizedTarget;
  if (!alreadyFirst) {
    result[pathKey] = existing ? `${binDir}${pathDelim}${existing}` : binDir;
  }

  return result;
}

/**
 * Appends `core.hooksPath=<hooksDir>` using Git's environment config injection
 * (`GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_i` / `GIT_CONFIG_VALUE_i`) while preserving
 * any pre-existing `GIT_CONFIG_*` entries and never mutating `~/.gitconfig` or `.git/config`.
 */
export function injectGitHooksPathEnv(
  env: Record<string, string>,
  hooksDir: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const next: Record<string, string> = { ...env };
  const isWin = platform === 'win32';
  const countKey = isWin
    ? (Object.keys(next).find((k) => k.toLowerCase() === 'git_config_count') ?? 'GIT_CONFIG_COUNT')
    : 'GIT_CONFIG_COUNT';
  const parsedCount = Number.parseInt(next[countKey] ?? '0', 10);
  const existingCount = Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : 0;
  const normalizedHooksDir = isWin ? hooksDir.replace(/\\/g, '/') : hooksDir;

  next[`GIT_CONFIG_KEY_${existingCount}`] = 'core.hooksPath';
  next[`GIT_CONFIG_VALUE_${existingCount}`] = normalizedHooksDir;
  next[countKey] = String(existingCount + 1);
  return next;
}

/**
 * Creates a cross-platform POSIX `#!/bin/sh` `pre-push` Git hook inside `<dataDir>/git-hooks/`
 * (compatible with Linux, macOS, and Git for Windows).
 *
 * - Inside a 24hours-managed PTY (`TWENTYFOUR_PANE_ID` non-empty and `TWENTYFOUR_BLOCK_PUSH != '0'`):
 *   blocks `git push` with a clear stderr explanation and exits `1`.
 * - Outside managed panes (`TWENTYFOUR_PANE_ID` unset): chains to the repo's `.git/hooks/pre-push`
 *   if present and executable, otherwise exits `0`.
 */
export function ensureGitPrePushHook(dataDir: string): {
  hooksDir: string;
  prePushPath: string;
} {
  const hooksDir = join(resolve(dataDir), 'git-hooks');
  mkdirSync(hooksDir, { recursive: true });
  const prePushPath = join(hooksDir, 'pre-push');

  const script = [
    '#!/bin/sh',
    '# 24hours environment-gated git pre-push guard.',
    '# Blocks git push strictly inside managed PTY panes without touching ~/.gitconfig or .git/config.',
    'if [ -n "${TWENTYFOUR_PANE_ID:-}" ] && [ "${TWENTYFOUR_BLOCK_PUSH:-1}" != "0" ]; then',
    '  echo "[24hours] Blocked git push inside managed agent pane (${TWENTYFOUR_PANE_ID})." >&2',
    '  echo "[24hours] 24hours never auto-pushes. Use the local Merge Gate and push manually outside managed panes." >&2',
    '  exit 1',
    'fi',
    'GIT_COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null || true)"',
    'if [ -n "$GIT_COMMON_DIR" ] && [ -x "$GIT_COMMON_DIR/hooks/pre-push" ]; then',
    '  exec "$GIT_COMMON_DIR/hooks/pre-push" "$@"',
    'fi',
    'exit 0',
    '',
  ].join('\n');

  writeFileSync(prePushPath, script, 'utf8');
  if (process.platform !== 'win32') {
    try {
      chmodSync(prePushPath, 0o755);
    } catch {
      // ignore chmod errors on restricted filesystems
    }
  }

  return { hooksDir, prePushPath };
}

/**
 * Generates an ephemeral session-scoped Claude Code `--settings` JSON file wiring
 * verified lifecycle hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`,
 * `PermissionRequest`, `PostToolUse`, `Stop`) to `24h hook <Event>` without mutating
 * `~/.claude/settings.json`.
 */
export function ensureClaudeScopedHookSettings(dataDir: string, paneId: string): string {
  const hooksDir = join(resolve(dataDir), 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const safePaneId = paneId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const settingsPath = join(hooksDir, `claude-${safePaneId}.json`);

  const payload = {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: '24h hook SessionStart' }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: '24h hook UserPromptSubmit' }] }],
      PreToolUse: [
        { matcher: '*', hooks: [{ type: 'command', command: '24h hook PreToolUse' }] },
      ],
      PermissionRequest: [
        { matcher: '*', hooks: [{ type: 'command', command: '24h hook PermissionRequest' }] },
      ],
      PostToolUse: [
        { matcher: '*', hooks: [{ type: 'command', command: '24h hook PostToolUse' }] },
      ],
      Stop: [{ hooks: [{ type: 'command', command: '24h hook Stop' }] }],
    },
  };

  writeFileSync(settingsPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return settingsPath;
}

export function resolveDefaultCliEntryPath(): string {
  // Resolve relative to the parent `src/` / `dist/` directory (matching `ptyManager.ts` depth).
  const daemonModuleDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const candidates = [
    resolve(daemonModuleDir, '../../cli/dist/index.js'),
    resolve(daemonModuleDir, '../../../cli/dist/index.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

/**
 * Creates cross-platform `24h` CLI shims (`24h` POSIX + `24h.cmd` Windows) inside `<dataDir>/bin`
 * so agents running inside any managed PTY can invoke `24h` directly without touching global PATH
 * or user CLI configs. Automatically injects `ELECTRON_RUN_AS_NODE=1` when running inside Electron.
 */
export function ensureCliShim(
  dataDir: string,
  cliEntryPath?: string,
  options: EnsureCliShimOptions = {},
): EnsureCliShimResult {
  return ensureSharedCliShim(dataDir, cliEntryPath || resolveDefaultCliEntryPath(), options);
}

export function supportsLiveProcessTreeProbe(platform: NodeJS.Platform): boolean {
  return platform === 'linux' || platform === 'darwin';
}

export async function readProcessCwd(pid: number): Promise<string | undefined> {
  if (process.platform === 'linux') {
    try {
      return await readlink(`/proc/${pid}/cwd`);
    } catch {
      return undefined;
    }
  }
  if (process.platform === 'darwin') {
    const lsofBin = resolveDarwinLsofExecutable();
    const { exitCode, stdout } = await execFileCapture(
      lsofBin,
      ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'],
      {
        timeoutMs: 1000,
      },
    );
    if (exitCode === 0) return stdout.split('\n').find((field) => field.startsWith('n/'))?.slice(1);
  }
  return undefined;
}

export async function readProcessChildren(): Promise<Map<number, number[]> | undefined> {
  const result = await execFileCapture('ps', ['-ax', '-o', 'pid=', '-o', 'ppid='], {
    timeoutMs: 1000,
  });
  if (result.exitCode !== 0) return undefined;
  const children = new Map<number, number[]>();
  for (const line of result.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parent = Number(match[2]);
    if (pid === parent) continue;
    const siblings = children.get(parent);
    if (siblings) siblings.push(pid);
    else children.set(parent, [pid]);
  }
  return children.size > 0 ? children : undefined;
}

async function processMayHaveCwd(pid: number): Promise<boolean> {
  // A process may have exited since the process tree was listed. Zombies have released their cwd.
  const { exitCode, stdout } = await execFileCapture('ps', ['-p', String(pid), '-o', 'stat='], {
    timeoutMs: 1000,
  });
  if (exitCode === 0 && stdout.trimStart().startsWith('Z')) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export interface ProcessTreeCwds {
  cwds: string[];
  incomplete: boolean;
}

export async function readProcessTreeCwds(
  pid: number,
  children: Map<number, number[]>,
): Promise<ProcessTreeCwds> {
  const pids = [pid];
  const visited = new Set<number>([pid]);
  for (let i = 0; i < pids.length && pids.length < 4096; i += 1) {
    const childPids = children.get(pids[i]!);
    if (childPids) {
      for (const child of childPids) {
        if (!visited.has(child)) {
          visited.add(child);
          pids.push(child);
        }
      }
    }
  }
  const probes = await Promise.all(
    pids.map(async (targetPid) => {
      const cwd = await readProcessCwd(targetPid);
      if (cwd !== undefined) return cwd;
      return (await processMayHaveCwd(targetPid)) ? null : undefined;
    }),
  );
  return { cwds: probes.filter((cwd) => typeof cwd === 'string'), incomplete: probes.includes(null) };
}

export async function readDescendantProcessCwds(
  rootPid: number,
  children: Map<number, number[]>,
): Promise<string[]> {
  const direct = children.get(rootPid);
  if (!direct || direct.length === 0) return [];
  const pids: number[] = [];
  const visited = new Set<number>([rootPid]);
  const queue: number[] = [...direct];
  for (let i = 0; i < queue.length && pids.length < 4096; i += 1) {
    const pid = queue[i]!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    pids.push(pid);
    const grandChildren = children.get(pid);
    if (grandChildren) {
      for (const gc of grandChildren) {
        if (!visited.has(gc)) queue.push(gc);
      }
    }
  }
  const cwds = await Promise.all(pids.map((pid) => readProcessCwd(pid)));
  return cwds.filter((cwd): cwd is string => typeof cwd === 'string');
}

export function usesWorktreeProcessCwd(pane: Pick<PaneConfig, 'adapterId'>): boolean {
  return pane.adapterId === 'shell';
}

export function isEphemeralTaskWorktreePath(
  workspace: Pick<WorkspaceConfig, 'repoPath' | 'worktreeBaseDir'> | undefined,
  candidatePath: string,
): boolean {
  if (!workspace?.repoPath || !candidatePath) return false;
  const canonicalCandidate = realpathOrResolve(candidatePath);
  const canonicalRepo = realpathOrResolve(workspace.repoPath);
  const defaultWtRoot = realpathOrResolve(join(workspace.repoPath, '.24hours', 'worktrees'));
  if (isCanonicalPathInsideOrEqual(canonicalCandidate, defaultWtRoot)) {
    return true;
  }
  const customBase = workspace.worktreeBaseDir?.trim();
  if (customBase) {
    const customRoot = realpathOrResolve(resolve(workspace.repoPath, customBase));
    if (
      customRoot !== canonicalRepo &&
      isCanonicalPathInsideOrEqual(canonicalCandidate, customRoot)
    ) {
      return true;
    }
  }
  return false;
}

export function realpathOrResolve(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export function isCanonicalPathInsideOrEqual(candidate: string, base: string): boolean {
  if (process.platform === 'win32') {
    candidate = candidate.toLowerCase();
    base = base.toLowerCase();
  }
  return candidate === base || candidate.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

export function isPathInsideOrEqual(candidate: string, canonicalBase: string): boolean {
  return isCanonicalPathInsideOrEqual(realpathOrResolve(candidate), canonicalBase);
}
