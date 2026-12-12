import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveDefaultDataDir,
  type AgentSkillInstallState,
  type AgentSkillTargetStatus,
  type CliInstallActionResult,
  type CliInstallCommands,
  type CliInstallMode,
  type CliInstallStatusResponse,
  type GlobalCliInstallStatus,
  type InstallCliAndSkillsRequest,
  type InstallConflictDetail,
  type SkillInstallActionEntry,
  type SkillInstallActionResult,
  type SkillInstallMode,
} from '@24hours/shared';

export const DEFAULT_AGENT_SKILL_ROOTS = [
  '.agents/skills',
  '.claude/skills',
  '.codex/skills',
  '.config/opencode/skills',
  '.gemini/skills',
  '.omp/agent/skills',
  '.pi/agent/skills',
] as const;

export interface AgentSkillRootSpec {
  agent: string;
  root: string;
  parentRoot?: string;
}

export const AGENT_SKILL_ROOT_CATALOG: readonly AgentSkillRootSpec[] = [
  { agent: 'Agents (Universal)', root: '.agents/skills' },
  { agent: 'Claude Code', root: '.claude/skills' },
  { agent: 'Codex', root: '.codex/skills' },
  { agent: 'OpenCode', root: '.config/opencode/skills' },
  { agent: 'Gemini CLI', root: '.gemini/skills' },
  { agent: 'OMP', root: '.omp/agent/skills' },
  { agent: 'Pi', root: '.pi/agent/skills', parentRoot: '.pi/agent' },
] as const;

export const CLI_SHIM_POSIX_MARKER = '# 24hours-cli-shim' as const;
export const CLI_SHIM_WINDOWS_MARKER = ':: 24hours-cli-shim' as const;

export type SkillInstallEntry = SkillInstallActionEntry;

export interface ResolveSkillDirOptions {
  entryPath?: string;
  resourcesPath?: string;
}

export interface PackagedDetectionOptions {
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
}

export interface EnsureCliShimOptions {
  isElectron?: boolean;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  force?: boolean;
  forcePaths?: readonly string[];
  platform?: NodeJS.Platform;
}

export interface EnsureCliShimResult {
  binDir: string;
  posixShimPath: string;
  windowsShimPath: string;
  cliEntryPath: string;
  durableCliEntryPath?: string;
}

export interface InstallSkillOptions {
  targets?: string[];
  copy?: boolean;
  force?: boolean;
  forcePaths?: string[];
  dryRun?: boolean;
  homeDir?: string;
  sourceDir?: string;
  entryPath?: string;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  platform?: NodeJS.Platform;
}

export type InstallSkillResult = SkillInstallActionResult;

export interface InstallCliBinOptions {
  dir?: string;
  force?: boolean;
  forcePaths?: string[];
  dryRun?: boolean;
  homeDir?: string;
  dataDir?: string;
  shimPath?: string;
  useStableShim?: boolean;
  pathEnv?: string;
  entryPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isElectron?: boolean;
  execPath?: string;
  resourcesPath?: string;
}

export type InstallCliBinResult = CliInstallActionResult;

export interface InspectCliAndSkillsOptions {
  homeDir?: string;
  dataDir?: string;
  binDir?: string;
  shimPath?: string;
  useStableShim?: boolean;
  pathEnv?: string;
  entryPath?: string;
  skillSourceDir?: string;
  skillTargets?: string[];
  copy?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isElectron?: boolean;
  execPath?: string;
  resourcesPath?: string;
}

export class InstallConflictError extends Error {
  readonly conflicts: InstallConflictDetail[];

  constructor(conflicts: InstallConflictDetail[], message?: string) {
    super(
      message ??
        (conflicts.length === 1
          ? conflicts[0]!.reason
          : `Refusing to overwrite ${conflicts.length} existing path(s): ${conflicts.map((c) => c.target).join(', ')}`),
    );
    this.name = 'InstallConflictError';
    this.conflicts = conflicts;
  }
}

export class InstallSourceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallSourceUnavailableError';
  }
}

function escapePosixSingleQuotes(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function escapePosixDoubleQuotes(value: string): string {
  return value.replace(/(["\\$`])/g, '\\$1');
}

function escapeWindowsBatchPercent(value: string): string {
  return value.replace(/%/g, '%%');
}

function quoteShellArg(value: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  if (/^[a-zA-Z0-9_./:@-]+$/.test(value)) {
    return value;
  }
  return `'${escapePosixSingleQuotes(value)}'`;
}

/**
 * Builds a safe PowerShell command that appends `dir` to the User-scoped `Path` environment
 * variable without `setx` (avoiding the 1024-character truncation bug and System PATH pollution).
 */
export function buildWindowsAddToPathCommand(dir: string): string {
  const escaped = dir.replace(/'/g, "''");
  return `$d = '${escaped}'; $p = [Environment]::GetEnvironmentVariable('Path', 'User'); $parts = @($p -split ';' | Where-Object { $_ }); if ($parts -notcontains $d) { [Environment]::SetEnvironmentVariable('Path', (($parts + $d) -join ';'), 'User') }`;
}

function getModuleRealDir(): string {
  const filePath = fileURLToPath(import.meta.url);
  try {
    return dirname(realpathSync(filePath));
  } catch {
    return dirname(filePath);
  }
}

export function resolveCliPackageRoot(): string {
  // Module resides in packages/cli/dist/install.js (built) or packages/cli/src/install.ts (dev/test)
  return resolve(getModuleRealDir(), '..');
}

export function resolveBuiltCliEntry(): string {
  return join(resolveCliPackageRoot(), 'dist', 'index.js');
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function safeIsDirectory(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    // Isolate EACCES / ELOOP / ENOENT so one broken agent dir never blocks installing others
    return false;
  }
}

function safeLstat(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function normalizePathForCompare(targetPath: string, platform: NodeJS.Platform): string {
  const n = normalize(resolve(targetPath));
  return platform === 'win32' ? n.toLowerCase() : n;
}

function canonicalizeLeafPath(targetPath: string, platform: NodeJS.Platform): string {
  const abs = resolve(targetPath);
  const canonicalParent = safeRealpath(dirname(abs));
  return normalizePathForCompare(join(canonicalParent, basename(abs)), platform);
}

function isPathAllowedToForce(
  targetPath: string,
  force: boolean,
  forcePaths: readonly string[] | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (forcePaths !== undefined) {
    const allowed = new Set<string>();
    for (const raw of forcePaths) {
      allowed.add(normalizePathForCompare(raw, platform));
      allowed.add(canonicalizeLeafPath(raw, platform));
    }
    return (
      allowed.has(normalizePathForCompare(targetPath, platform)) ||
      allowed.has(canonicalizeLeafPath(targetPath, platform))
    );
  }
  return force;
}

function resolveElectronResourcesPath(explicit?: string): string | undefined {
  if (explicit && explicit.trim().length > 0) {
    return explicit.trim();
  }
  const proc = process as NodeJS.Process & { resourcesPath?: string };
  if (
    process.versions.electron &&
    typeof proc.resourcesPath === 'string' &&
    proc.resourcesPath.trim()
  ) {
    return proc.resourcesPath.trim();
  }
  return undefined;
}

function isPathInsideOrEqual(candidate: string, ancestor: string): boolean {
  const rel = relative(safeRealpath(ancestor), safeRealpath(candidate));
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/') && !/^[a-zA-Z]:/.test(rel));
}

function detectElectronRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(process.versions.electron) || env.ELECTRON_RUN_AS_NODE === '1';
}

/**
 * Returns true when `candidatePath` itself resides inside a packaged Electron app resource bundle,
 * an ephemeral AppImage mount directory, or a managed durable `<dataDir>/cli` copy.
 * Strictly inspects `candidatePath` (and `resourcesPath`), never misclassifying source repo paths
 * simply because a shell inherited `env.APPIMAGE`.
 */
export function isPackagedOrEphemeralPath(
  candidatePath: string,
  options: PackagedDetectionOptions = {},
): boolean {
  const normalized = candidatePath.replace(/\\/g, '/');
  if (/(?:^|\/)\.mount_[^/]+(?:\/|$)/.test(normalized)) {
    return true;
  }
  if (/\.app\/Contents\/Resources(?:\/|$)/i.test(normalized)) {
    return true;
  }
  if (/(?:^|\/)app\.asar(?:\.unpacked)?(?:\/|$)/i.test(normalized)) {
    return true;
  }
  if (/(?:^|\/)resources\/cli(?:\/|$)/i.test(normalized)) {
    return true;
  }
  if (/(?:^|\/)cli\/skills\/24hours(?:\/|$)/i.test(normalized)) {
    return true;
  }

  const resourcesPath = resolveElectronResourcesPath(options.resourcesPath);
  if (resourcesPath && isPathInsideOrEqual(candidatePath, resourcesPath)) {
    return true;
  }

  return false;
}

export function isSourceCliCheckout(entryPath: string = resolveBuiltCliEntry()): boolean {
  const entry = safeRealpath(entryPath);
  if (isPackagedOrEphemeralPath(entry)) return false;
  const cliRoot = resolve(dirname(entry), '..');
  return basename(cliRoot) === 'cli' && basename(dirname(cliRoot)) === 'packages' &&
    existsSync(join(cliRoot, 'src', 'index.ts')) &&
    existsSync(resolve(cliRoot, '..', '..', 'pnpm-workspace.yaml'));
}

export function resolveSkillDir(options: ResolveSkillDirOptions = {}): string {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (dir: string | undefined) => {
    if (!dir) return;
    const key = normalize(dir);
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(dir);
    }
  };

  if (options.entryPath && options.entryPath.trim().length > 0) {
    const entryCliRoot = resolve(dirname(safeRealpath(options.entryPath)), '..');
    addCandidate(resolve(entryCliRoot, '..', '..', 'skills', '24hours'));
    addCandidate(resolve(entryCliRoot, 'skills', '24hours'));
  }

  if (options.resourcesPath && options.resourcesPath.trim().length > 0) {
    addCandidate(resolve(options.resourcesPath.trim(), 'cli', 'skills', '24hours'));
  }

  const cliRoot = resolveCliPackageRoot();
  addCandidate(resolve(cliRoot, '..', '..', 'skills', '24hours'));
  addCandidate(resolve(cliRoot, 'skills', '24hours'));

  const ambientResourcesPath = resolveElectronResourcesPath();
  if (ambientResourcesPath) {
    addCandidate(resolve(ambientResourcesPath, 'cli', 'skills', '24hours'));
  }

  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'SKILL.md'))) {
      return safeRealpath(candidate);
    }
  }
  return candidates[0]!;
}

export function resolveSkillFilePath(options: ResolveSkillDirOptions = {}): string {
  return join(resolveSkillDir(options), 'SKILL.md');
}

export function readSkillMarkdown(options: ResolveSkillDirOptions = {}): string {
  const filePath = resolveSkillFilePath(options);
  if (!existsSync(filePath)) {
    throw new Error(`Canonical skill file not found at ${filePath}`);
  }
  return readFileSync(filePath, 'utf8');
}

function filesHaveIdenticalBytes(pathA: string, pathB: string): boolean {
  try {
    if (!existsSync(pathA) || !existsSync(pathB)) return false;
    return Buffer.compare(readFileSync(pathA), readFileSync(pathB)) === 0;
  } catch {
    return false;
  }
}

const DURABLE_CLI_DEPENDENCIES = ['@24hours/shared', 'semver'] as const;

/**
 * Syncs a self-contained copy of the packaged/ephemeral CLI runtime (`package.json`, `dist/`,
 * `node_modules/`, `skills/24hours/`) into persistent `<dataDir>/cli/` so global
 * `24h` shims remain functional even after an AppImage exits and unmounts.
 */
export function syncDurableCliRuntime(
  dataDir: string,
  cliEntryPath: string,
  options: { resourcesPath?: string } = {},
): string {
  const resolvedEntry = safeRealpath(cliEntryPath);
  const sourceCliRoot = resolve(dirname(resolvedEntry), '..');
  const durableCliRoot = join(resolve(dataDir), 'cli');
  const durableEntryPath = join(durableCliRoot, 'dist', 'index.js');

  if (safeRealpath(sourceCliRoot) === safeRealpath(durableCliRoot)) {
    return durableEntryPath;
  }

  if (isDurableCliRuntimeUpToDate(dataDir, resolvedEntry, options.resourcesPath)) return durableEntryPath;
  mkdirSync(dataDir, { recursive: true });
  const temp = mkdtempSync(join(dataDir, '.cli-update-'));
  const staging = join(temp, 'cli');
  const backup = join(temp, 'previous');
  try {
    mkdirSync(staging);
    // 1. package.json
    const sourcePkg = join(sourceCliRoot, 'package.json');
    if (existsSync(sourcePkg)) {
      cpSync(sourcePkg, join(staging, 'package.json'), { force: true });
    }

    // 2. dist/
    const sourceDist = join(sourceCliRoot, 'dist');
    const destDist = join(staging, 'dist');
    if (safeIsDirectory(sourceDist) && isPathInsideOrEqual(resolvedEntry, sourceDist)) {
      cpSync(sourceDist, destDist, { recursive: true, force: true });
    } else {
      mkdirSync(destDist, { recursive: true });
      cpSync(resolvedEntry, join(staging, 'dist', 'index.js'), { force: true });
    }

    // 3. Runtime dependencies
    for (const dependency of DURABLE_CLI_DEPENDENCIES) {
      const source = join(sourceCliRoot, 'node_modules', dependency);
      const destination = join(staging, 'node_modules', dependency);
      if (safeIsDirectory(source)) {
        mkdirSync(dirname(destination), { recursive: true });
        cpSync(safeRealpath(source), destination, { recursive: true, force: true });
      }
    }

    // 4. skills/24hours
    const directBundledSkills = join(sourceCliRoot, 'skills', '24hours');
    const candidateSkills = existsSync(join(directBundledSkills, 'SKILL.md'))
      ? directBundledSkills
      : options.resourcesPath &&
          existsSync(join(options.resourcesPath, 'cli', 'skills', '24hours', 'SKILL.md'))
        ? join(options.resourcesPath, 'cli', 'skills', '24hours')
        : undefined;
    if (candidateSkills) {
      const destSkills = join(staging, 'skills', '24hours');
      mkdirSync(dirname(destSkills), { recursive: true });
      cpSync(candidateSkills, destSkills, { recursive: true, force: true });
    }
    if (!isDurableCliRuntimeUpToDate(temp, resolvedEntry, options.resourcesPath)) {
      throw new Error('CLI staging verification failed.');
    }
    if (existsSync(durableCliRoot)) renameSync(durableCliRoot, backup);
    try {
      renameSync(staging, durableCliRoot);
    } catch (err) {
      if (existsSync(backup)) renameSync(backup, durableCliRoot);
      throw err;
    }
    rmSync(backup, { recursive: true, force: true });
  } finally {
    if (!existsSync(backup)) rmSync(temp, { recursive: true, force: true });
  }

  return durableEntryPath;
}

function isDurableCliRuntimeUpToDate(
  dataDir: string,
  sourceEntryPath: string,
  resourcesPath?: string,
): boolean {
  const resolvedEntry = safeRealpath(sourceEntryPath);
  const sourceCliRoot = resolve(dirname(resolvedEntry), '..');
  const durableCliRoot = join(resolve(dataDir), 'cli');
  const durableEntryPath = join(durableCliRoot, 'dist', 'index.js');

  if (safeRealpath(sourceCliRoot) === safeRealpath(durableCliRoot)) {
    return existsSync(durableEntryPath);
  }
  if (!filesHaveIdenticalBytes(resolvedEntry, durableEntryPath)) {
    return false;
  }
  const dist = join(sourceCliRoot, 'dist');
  if (isPathInsideOrEqual(resolvedEntry, dist) && !directoriesHaveIdenticalContent(dist, join(durableCliRoot, 'dist'))) return false;

  const sourcePkg = join(sourceCliRoot, 'package.json');
  if (existsSync(sourcePkg) && !filesHaveIdenticalBytes(sourcePkg, join(durableCliRoot, 'package.json'))) {
    return false;
  }

  for (const dependency of DURABLE_CLI_DEPENDENCIES) {
    const source = join(sourceCliRoot, 'node_modules', dependency);
    if (safeIsDirectory(source)) {
      const destination = join(durableCliRoot, 'node_modules', dependency);
      if (!safeIsDirectory(destination) || !directoriesHaveIdenticalContent(source, destination)) {
        return false;
      }
    }
  }

  const sourceSkillMd = existsSync(join(sourceCliRoot, 'skills', '24hours', 'SKILL.md'))
    ? join(sourceCliRoot, 'skills', '24hours', 'SKILL.md')
    : resourcesPath &&
        existsSync(join(resourcesPath, 'cli', 'skills', '24hours', 'SKILL.md'))
      ? join(resourcesPath, 'cli', 'skills', '24hours', 'SKILL.md')
      : undefined;
  if (sourceSkillMd) {
    const destSkillMd = join(durableCliRoot, 'skills', '24hours', 'SKILL.md');
    if (!directoriesHaveIdenticalContent(dirname(sourceSkillMd), dirname(destSkillMd))) {
      return false;
    }
  }

  return true;
}

export function renderCliShimContent(
  cliEntryPath: string,
  options: EnsureCliShimOptions = {},
): { posix: string; windows: string; cliEntryPath: string } {
  const resolvedCliEntry = resolve(cliEntryPath);
  const execPath = options.execPath ?? process.execPath;
  const isElectron = options.isElectron ?? detectElectronRuntime(options.env);

  const quotedExec = escapePosixSingleQuotes(execPath);
  const quotedEntry = escapePosixSingleQuotes(resolvedCliEntry);
  const posixLines = isElectron
    ? [
        '#!/bin/sh',
        CLI_SHIM_POSIX_MARKER,
        `if [ -x '${quotedExec}' ]; then`,
        '  export ELECTRON_RUN_AS_NODE=1',
        `  exec '${quotedExec}' '${quotedEntry}' "$@"`,
        'fi',
        'if command -v node >/dev/null 2>&1; then',
        `  exec node '${quotedEntry}' "$@"`,
        'fi',
        `echo "[24h] Unable to locate 24hours runtime or system node on PATH. Launch 24hours or install Node.js >= 24." >&2`,
        'exit 127',
        '',
      ]
    : [
        '#!/bin/sh',
        CLI_SHIM_POSIX_MARKER,
        `if [ -x '${quotedExec}' ]; then`,
        `  exec '${quotedExec}' '${quotedEntry}' "$@"`,
        'fi',
        'if command -v node >/dev/null 2>&1; then',
        `  exec node '${quotedEntry}' "$@"`,
        'fi',
        `echo "[24h] Unable to locate Node.js runtime or system node on PATH." >&2`,
        'exit 127',
        '',
      ];

  const winExec = escapeWindowsBatchPercent(execPath);
  const winEntry = escapeWindowsBatchPercent(resolvedCliEntry);
  const winLines = isElectron
    ? [
        '@echo off',
        CLI_SHIM_WINDOWS_MARKER,
        'setlocal',
        `if exist "${winExec}" goto run_bundled`,
        'where node >nul 2>nul',
        'if errorlevel 1 goto no_runtime',
        `node "${winEntry}" %*`,
        'exit /b %ERRORLEVEL%',
        ':run_bundled',
        'set "ELECTRON_RUN_AS_NODE=1"',
        `"${winExec}" "${winEntry}" %*`,
        'exit /b %ERRORLEVEL%',
        ':no_runtime',
        'echo [24h] Unable to locate 24hours runtime or system node on PATH. Launch 24hours or install Node.js ^>= 24. 1>&2',
        'exit /b 127',
        '',
      ]
    : [
        '@echo off',
        CLI_SHIM_WINDOWS_MARKER,
        'setlocal',
        `if exist "${winExec}" goto run_bundled`,
        'where node >nul 2>nul',
        'if errorlevel 1 goto no_runtime',
        `node "${winEntry}" %*`,
        'exit /b %ERRORLEVEL%',
        ':run_bundled',
        `"${winExec}" "${winEntry}" %*`,
        'exit /b %ERRORLEVEL%',
        ':no_runtime',
        'echo [24h] Unable to locate Node.js runtime or system node on PATH. 1>&2',
        'exit /b 127',
        '',
      ];

  return {
    posix: posixLines.join('\n'),
    windows: winLines.join('\r\n'),
    cliEntryPath: resolvedCliEntry,
  };
}

function canWriteShimPath(
  filePath: string,
  options: EnsureCliShimOptions,
): boolean {
  const stat = safeLstat(filePath);
  if (!stat) return true;
  if (stat.isFile() && !stat.isSymbolicLink()) {
    try {
      if (isManagedCliShimContent(readFileSync(filePath, 'utf8'))) {
        return true;
      }
    } catch {
      // treat unreadable file as unmanaged
    }
  }
  return isPathAllowedToForce(
    filePath,
    Boolean(options.force),
    options.forcePaths,
    options.platform ?? process.platform,
  );
}

/**
 * Creates cross-platform `24h` CLI shims (`24h` POSIX + `24h.cmd` Windows) inside `<dataDir>/bin`
 * so agents inside managed PTYs and optional user-installed global links invoke `24h` through a
 * stable path (with `ELECTRON_RUN_AS_NODE=1` and automatic durable runtime sync + system `node`
 * fallback when packaged/ephemeral). Unmanaged user files/directories are preserved unless
 * explicitly allowed via `force` / `forcePaths`.
 */
export function ensureCliShim(
  dataDir: string,
  cliEntryPath?: string,
  options: EnsureCliShimOptions = {},
): EnsureCliShimResult {
  const binDir = join(resolve(dataDir), 'bin');
  mkdirSync(binDir, { recursive: true });

  const resolvedCliEntry = resolve(cliEntryPath || resolveBuiltCliEntry());
  let effectiveShimEntry = resolvedCliEntry;
  let durableCliEntryPath: string | undefined;

  if (
    existsSync(resolvedCliEntry) &&
    isPackagedOrEphemeralPath(resolvedCliEntry, {
      env: options.env,
      resourcesPath: options.resourcesPath,
    })
  ) {
    durableCliEntryPath = syncDurableCliRuntime(dataDir, resolvedCliEntry, {
      resourcesPath: options.resourcesPath,
    });
    effectiveShimEntry = durableCliEntryPath;
  }

  const rendered = renderCliShimContent(effectiveShimEntry, options);

  const posixShimPath = join(binDir, '24h');
  if (canWriteShimPath(posixShimPath, options)) {
    const posixStat = safeLstat(posixShimPath);
    if (posixStat && (posixStat.isSymbolicLink() || posixStat.isDirectory())) {
      rmSync(posixShimPath, { recursive: true, force: true });
    }
    if (!posixStat?.isFile() || readFileSync(posixShimPath, 'utf8') !== rendered.posix) writeFileSync(posixShimPath, rendered.posix, 'utf8');
    if (process.platform !== 'win32' && (!posixStat?.isFile() || !(Number(posixStat.mode) & 0o111))) {
      try {
        chmodSync(posixShimPath, 0o755);
      } catch {
        // ignore chmod errors on restricted filesystems
      }
    }
  }

  const windowsShimPath = join(binDir, '24h.cmd');
  if (canWriteShimPath(windowsShimPath, options)) {
    const winStat = safeLstat(windowsShimPath);
    if (winStat && (winStat.isSymbolicLink() || winStat.isDirectory())) {
      rmSync(windowsShimPath, { recursive: true, force: true });
    }
    if (!winStat?.isFile() || readFileSync(windowsShimPath, 'utf8') !== rendered.windows) writeFileSync(windowsShimPath, rendered.windows, 'utf8');
  }

  return {
    binDir,
    posixShimPath,
    windowsShimPath,
    cliEntryPath: resolvedCliEntry,
    ...(durableCliEntryPath ? { durableCliEntryPath } : {}),
  };
}

const LEGACY_24H_ENTRY_PATTERN =
  /(?:^|[/\\])(?:24hours[/\\](?:packages[/\\])?cli|resources[/\\]cli)[/\\]dist[/\\]index\.js$/i;

export function isManagedCliShimContent(content: string): boolean {
  if (content.includes(CLI_SHIM_POSIX_MARKER) || content.includes(CLI_SHIM_WINDOWS_MARKER)) {
    return true;
  }

  // Strictly match pre-marker 24hours-generated shims only (never arbitrary user index.js wrappers)
  const lines = content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines[0] === '#!/bin/sh') {
    const rest =
      lines[1] === 'export ELECTRON_RUN_AS_NODE=1' ? lines.slice(2) : lines.slice(1);
    if (rest.length === 1) {
      const match = /^exec '[^']+' '([^']+)' "\$@"$/.exec(rest[0]!);
      if (match && LEGACY_24H_ENTRY_PATTERN.test(match[1]!)) {
        return true;
      }
    }
  }

  if (lines[0] === '@echo off' && lines[1] === 'setlocal') {
    const rest =
      lines[2] === 'set "ELECTRON_RUN_AS_NODE=1"' ? lines.slice(3) : lines.slice(2);
    if (rest.length === 1) {
      const match = /^"[^"]+" "([^"]+)" %\*$/.exec(rest[0]!);
      if (match && LEGACY_24H_ENTRY_PATTERN.test(match[1]!)) {
        return true;
      }
    }
  }

  return false;
}

function expandHome(inputPath: string, homeDir: string): string {
  if (inputPath === '~') return homeDir;
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return join(homeDir, inputPath.slice(2));
  }
  return resolve(inputPath);
}

function resolveSymlinkDestination(linkPath: string): string {
  const rawTarget = readlinkSync(linkPath);
  const absTarget = resolve(dirname(linkPath), rawTarget);
  return safeRealpath(absTarget);
}

function resolveRawSymlinkDestination(linkPath: string): string {
  const rawTarget = readlinkSync(linkPath);
  return resolve(dirname(linkPath), rawTarget);
}

function isDirOnPath(
  dir: string,
  pathEnv: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const sep = platform === 'win32' ? ';' : ':';
  const compare = (a: string, b: string) =>
    platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  const normDir = normalize(dir);
  const realDir = safeRealpath(dir);
  const segments = pathEnv
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const seg of segments) {
    if (compare(normalize(seg), normDir)) return true;
    if (compare(safeRealpath(seg), realDir)) return true;
  }
  return false;
}

function isExecutableCommandFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true if an earlier `PATH` directory contains a different `24h` executable that would
 * shadow `target` when running bare `24h`.
 */
function isTargetShadowedOnPath(
  target: string,
  acceptedPaths: readonly string[],
  pathEnv: string,
  platform: NodeJS.Platform,
): boolean {
  const sep = platform === 'win32' ? ';' : ':';
  const segments = pathEnv
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
  const names = platform === 'win32' ? ['24h.exe', '24h.cmd', '24h.bat'] : ['24h'];

  const accepted = new Set<string>();
  for (const candidate of [target, ...acceptedPaths]) {
    accepted.add(normalizePathForCompare(candidate, platform));
    accepted.add(normalizePathForCompare(safeRealpath(candidate), platform));
  }

  for (const seg of segments) {
    for (const name of names) {
      const candidate = join(seg, name);
      if (!isExecutableCommandFile(candidate, platform)) continue;
      const matchesTarget =
        accepted.has(normalizePathForCompare(candidate, platform)) ||
        accepted.has(normalizePathForCompare(safeRealpath(candidate), platform));
      return !matchesTarget;
    }
  }

  return true;
}

function directoriesHaveIdenticalContent(dirA: string, dirB: string): boolean {
  try {
    const entriesA = readdirSync(dirA, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const entriesB = readdirSync(dirB, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    if (entriesA.length !== entriesB.length) return false;

    for (let i = 0; i < entriesA.length; i += 1) {
      const a = entriesA[i]!;
      const b = entriesB[i]!;
      if (a.name !== b.name) return false;
      if (a.isSymbolicLink() || b.isSymbolicLink()) return false;

      const pathA = join(dirA, a.name);
      const pathB = join(dirB, b.name);
      if (a.isDirectory() && b.isDirectory()) {
        if (!directoriesHaveIdenticalContent(pathA, pathB)) return false;
      } else if (a.isFile() && b.isFile()) {
        const bufA = readFileSync(pathA);
        const bufB = readFileSync(pathB);
        if (Buffer.compare(bufA, bufB) !== 0) return false;
      } else {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

interface ResolvedSkillTarget {
  agent: string;
  root: string;
  detected: boolean;
}

function detectDefaultSkillTargets(homeDir: string): ResolvedSkillTarget[] {
  const detected: ResolvedSkillTarget[] = [];
  const seen = new Set<string>();

  const pushUnique = (entry: ResolvedSkillTarget) => {
    const key = normalize(entry.root);
    if (!seen.has(key)) {
      seen.add(key);
      detected.push(entry);
    }
  };

  for (const spec of AGENT_SKILL_ROOT_CATALOG) {
    const dir = join(homeDir, spec.root);
    if (safeIsDirectory(dir)) {
      pushUnique({ agent: spec.agent, root: dir, detected: true });
      continue;
    }
    if (spec.parentRoot && safeIsDirectory(join(homeDir, spec.parentRoot))) {
      pushUnique({ agent: spec.agent, root: dir, detected: true });
    }
  }

  if (detected.length > 0) return detected;

  const fallback = AGENT_SKILL_ROOT_CATALOG[0]!;
  return [{ agent: fallback.agent, root: join(homeDir, fallback.root), detected: false }];
}

function resolveSkillTargetsForInspection(
  homeDir: string,
  explicitTargets?: string[],
): ResolvedSkillTarget[] {
  if (!explicitTargets || explicitTargets.length === 0) {
    return detectDefaultSkillTargets(homeDir);
  }

  const catalogByNormRoot = new Map<string, string>();
  for (const spec of AGENT_SKILL_ROOT_CATALOG) {
    catalogByNormRoot.set(normalize(join(homeDir, spec.root)), spec.agent);
  }

  const result: ResolvedSkillTarget[] = [];
  const seen = new Set<string>();
  for (const raw of explicitTargets) {
    const root = expandHome(raw, homeDir);
    const key = normalize(root);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      agent: catalogByNormRoot.get(key) ?? raw,
      root,
      detected: safeIsDirectory(root),
    });
  }
  return result;
}

function isSelfSourceDestination(
  dest: string,
  sourceDir: string,
  stat: ReturnType<typeof lstatSync> | null,
): boolean {
  if (stat?.isSymbolicLink()) {
    return false;
  }
  const absDest = resolve(dest);
  const canonicalDest = join(safeRealpath(dirname(absDest)), basename(absDest));
  const canonicalSource = safeRealpath(sourceDir);
  if (normalize(canonicalDest) === normalize(canonicalSource)) return true;
  const rel = relative(canonicalDest, canonicalSource);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/') && !/^[a-zA-Z]:/.test(rel));
}

function inspectSingleSkillTarget(
  targetInfo: ResolvedSkillTarget,
  sourceDir: string,
  sourceAvailable: boolean,
  recommendedMode: SkillInstallMode,
  explicitCopy?: boolean,
): AgentSkillTargetStatus {
  const dest = join(targetInfo.root, '24hours');
  const stat = safeLstat(dest);

  if (!stat) {
    return {
      agent: targetInfo.agent,
      root: targetInfo.root,
      target: dest,
      detected: targetInfo.detected,
      status: 'not-installed',
      installedMode: null,
      recommendedMode,
    };
  }

  if (stat.isSymbolicLink()) {
    const linkedTarget = resolveSymlinkDestination(dest);
    const linkPointsToSource =
      sourceAvailable && linkedTarget === sourceDir && existsSync(join(dest, 'SKILL.md'));
    if (recommendedMode === 'symlink' && linkPointsToSource) {
      return {
        agent: targetInfo.agent,
        root: targetInfo.root,
        target: dest,
        detected: targetInfo.detected,
        status: 'installed',
        installedMode: 'symlink',
        recommendedMode,
        existingTarget: linkedTarget,
      };
    }

    const reason =
      recommendedMode === 'copy' && linkPointsToSource
        ? `Existing symlink at ${dest} (-> ${linkedTarget}) conflicts with copy mode. Pass --force to replace it.`
        : `Refusing to overwrite existing symlink at ${dest} (-> ${linkedTarget}). Pass --force to replace it.`;
    return {
      agent: targetInfo.agent,
      root: targetInfo.root,
      target: dest,
      detected: targetInfo.detected,
      status: 'conflict',
      installedMode: 'symlink',
      recommendedMode,
      existingTarget: linkedTarget,
      conflictReason: reason,
    };
  }

  if (stat.isDirectory()) {
    if (
      explicitCopy !== false &&
      sourceAvailable &&
      directoriesHaveIdenticalContent(sourceDir, dest)
    ) {
      return {
        agent: targetInfo.agent,
        root: targetInfo.root,
        target: dest,
        detected: targetInfo.detected,
        status: 'installed',
        installedMode: 'copy',
        recommendedMode,
      };
    }

    const status: AgentSkillInstallState = 'conflict';
    return {
      agent: targetInfo.agent,
      root: targetInfo.root,
      target: dest,
      detected: targetInfo.detected,
      status,
      installedMode: 'copy',
      recommendedMode,
      conflictReason:
        explicitCopy === false
          ? `Existing copied directory at ${dest} conflicts with symlink mode. Pass --force to replace it.`
          : `Refusing to overwrite existing directory at ${dest}. Pass --force to replace it.`,
    };
  }

  return {
    agent: targetInfo.agent,
    root: targetInfo.root,
    target: dest,
    detected: targetInfo.detected,
    status: 'conflict',
    installedMode: null,
    recommendedMode,
    conflictReason: `Refusing to overwrite existing file at ${dest}. Pass --force to replace it.`,
  };
}

export function inspectSkillTargetsStatus(options: InspectCliAndSkillsOptions = {}): {
  source: string;
  available: boolean;
  defaultMode: SkillInstallMode;
  packaged: boolean;
  skills: AgentSkillTargetStatus[];
} {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const resolvedSource = safeRealpath(
    options.skillSourceDir ??
      resolveSkillDir({ entryPath: options.entryPath, resourcesPath: options.resourcesPath }),
  );
  const available = existsSync(join(resolvedSource, 'SKILL.md'));
  const packaged = isPackagedOrEphemeralPath(resolvedSource, {
    env,
    resourcesPath: options.resourcesPath,
  });
  const defaultMode: SkillInstallMode =
    options.copy !== undefined ? (options.copy ? 'copy' : 'symlink') : packaged ? 'copy' : 'symlink';

  const targets = resolveSkillTargetsForInspection(homeDir, options.skillTargets);
  const skills = targets.map((t) =>
    inspectSingleSkillTarget(t, resolvedSource, available, defaultMode, options.copy),
  );

  return {
    source: resolvedSource,
    available,
    defaultMode,
    packaged,
    skills,
  };
}

export function installSkill(options: InstallSkillOptions = {}): InstallSkillResult {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const sourceDir = safeRealpath(
    options.sourceDir ??
      resolveSkillDir({ entryPath: options.entryPath, resourcesPath: options.resourcesPath }),
  );
  const skillFile = join(sourceDir, 'SKILL.md');
  if (!existsSync(skillFile)) {
    throw new InstallSourceUnavailableError(
      `Skill source directory does not contain SKILL.md: ${sourceDir}`,
    );
  }

  const packaged = isPackagedOrEphemeralPath(sourceDir, {
    env,
    resourcesPath: options.resourcesPath,
  });
  const copyMode = options.copy !== undefined ? Boolean(options.copy) : packaged;
  const mode: SkillInstallMode = copyMode ? 'copy' : 'symlink';
  const force = Boolean(options.force);
  const forcePaths = options.forcePaths;
  const dryRun = Boolean(options.dryRun);

  const resolvedTargets = resolveSkillTargetsForInspection(homeDir, options.targets);
  const entries: SkillInstallEntry[] = [];

  for (const targetInfo of resolvedTargets) {
    const root = targetInfo.root;
    const dest = join(root, '24hours');
    const stat = safeLstat(dest);

    // Never allow installing over (or deleting) sourceDir itself, even with --force
    if (isSelfSourceDestination(dest, sourceDir, stat)) {
      throw new Error(`Refusing to overwrite skill source directory at ${dest}.`);
    }

    const canForceDest = isPathAllowedToForce(dest, force, forcePaths, platform);

    if (stat) {
      if (stat.isSymbolicLink()) {
        const linkedTarget = resolveSymlinkDestination(dest);
        if (!copyMode && linkedTarget === sourceDir && existsSync(join(dest, 'SKILL.md'))) {
          entries.push({ target: dest, mode, status: 'up-to-date' });
          continue;
        }
        if (!canForceDest) {
          throw new InstallConflictError(
            [
              {
                kind: 'skill',
                target: dest,
                reason: `Refusing to overwrite existing symlink at ${dest} (-> ${linkedTarget}). Pass --force to replace it.`,
                existingTarget: linkedTarget,
              },
            ],
            `Refusing to overwrite existing symlink at ${dest} (-> ${linkedTarget}). Pass --force to replace it.`,
          );
        }
      } else if (stat.isDirectory()) {
        if (directoriesHaveIdenticalContent(sourceDir, dest)) {
          if (copyMode || options.copy === undefined) {
            entries.push({ target: dest, mode: 'copy', status: 'up-to-date' });
            continue;
          }
        }
        if (!canForceDest) {
          throw new InstallConflictError(
            [
              {
                kind: 'skill',
                target: dest,
                reason: `Refusing to overwrite existing directory at ${dest}. Pass --force to replace it.`,
              },
            ],
            `Refusing to overwrite existing directory at ${dest}. Pass --force to replace it.`,
          );
        }
      } else if (!canForceDest) {
        throw new InstallConflictError(
          [
            {
              kind: 'skill',
              target: dest,
              reason: `Refusing to overwrite existing file at ${dest}. Pass --force to replace it.`,
            },
          ],
          `Refusing to overwrite existing file at ${dest}. Pass --force to replace it.`,
        );
      }

      if (!dryRun) {
        rmSync(dest, { recursive: true, force: true });
      }
    }

    if (dryRun) {
      entries.push({
        target: dest,
        mode,
        status: copyMode ? 'would-copy' : 'would-link',
      });
      continue;
    }

    mkdirSync(root, { recursive: true });
    if (copyMode) {
      cpSync(sourceDir, dest, { recursive: true });
      entries.push({ target: dest, mode, status: 'copied' });
    } else {
      symlinkSync(sourceDir, dest, platform === 'win32' ? 'junction' : 'dir');
      entries.push({ target: dest, mode, status: 'linked' });
    }
  }

  return { source: sourceDir, entries };
}

interface PlannedShimFile {
  path: string;
  expected: string;
}

interface ResolvedCliPlan {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  dataDir: string;
  entryPath: string;
  entryExists: boolean;
  resolvedEntry: string;
  effectiveShimEntry: string;
  needsDurableSync: boolean;
  isElectron: boolean;
  execPath: string;
  packaged: boolean;
  useStableShim: boolean;
  shimPath?: string;
  plannedShimFiles: PlannedShimFile[];
  dir: string;
  target: string;
  mode: CliInstallMode;
  source: string;
  pathEnv: string;
  onPath: boolean;
  expectedShimContent: { posix: string; windows: string };
  resourcesPath?: string;
}

function resolveCliPlan(options: InstallCliBinOptions = {}): ResolvedCliPlan {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const entryPath = options.entryPath ? resolve(options.entryPath) : resolveBuiltCliEntry();
  const entryExists = existsSync(entryPath);
  const resolvedEntry = entryExists ? safeRealpath(entryPath) : entryPath;
  const isElectron = options.isElectron ?? detectElectronRuntime(env);
  const execPath = options.execPath ?? process.execPath;
  const entryIsPackaged = isPackagedOrEphemeralPath(resolvedEntry, {
    env,
    resourcesPath: options.resourcesPath,
  });
  const packaged = entryIsPackaged || isElectron;
  const dataDir = options.dataDir
    ? resolve(options.dataDir)
    : resolveDefaultDataDir(platform, env, homeDir);

  const durableCliEntry = join(dataDir, 'cli', 'dist', 'index.js');
  const entryIsDurableCopy =
    normalizePathForCompare(resolvedEntry, platform) ===
      normalizePathForCompare(durableCliEntry, platform) ||
    normalizePathForCompare(resolvedEntry, platform) ===
      normalizePathForCompare(safeRealpath(durableCliEntry), platform);

  const useStableShim =
    options.useStableShim !== undefined
      ? options.useStableShim
      : Boolean(
          options.shimPath ||
            options.dataDir ||
            packaged ||
            entryIsDurableCopy ||
            platform === 'win32',
        );

  const shimFileName = platform === 'win32' ? '24h.cmd' : '24h';
  const defaultShimPath = join(dataDir, 'bin', shimFileName);
  const shimPath = options.shimPath
    ? resolve(options.shimPath)
    : useStableShim
      ? defaultShimPath
      : undefined;

  const needsDurableSync = Boolean(useStableShim && entryIsPackaged);
  const effectiveShimEntry = needsDurableSync
    ? join(dataDir, 'cli', 'dist', 'index.js')
    : resolvedEntry;

  const dir = options.dir
    ? expandHome(options.dir, homeDir)
    : platform === 'win32'
      ? join(dataDir, 'bin')
      : join(homeDir, '.local', 'bin');
  const target = join(dir, shimFileName);
  const targetIsShimItself = Boolean(shimPath && normalize(target) === normalize(shimPath));
  const mode: CliInstallMode =
    platform === 'win32' || targetIsShimItself ? 'wrapper' : 'symlink';
  const source = useStableShim && shimPath ? shimPath : resolvedEntry;
  const pathEnv = options.pathEnv ?? env.PATH ?? env.Path ?? '';
  const onPath = isDirOnPath(dir, pathEnv, platform);
  const expectedShimContent = renderCliShimContent(effectiveShimEntry, {
    isElectron,
    execPath,
    env,
  });

  const plannedShimFiles: PlannedShimFile[] = [];
  if (useStableShim && shimPath) {
    if (normalize(shimPath) === normalize(defaultShimPath)) {
      plannedShimFiles.push(
        { path: join(dataDir, 'bin', '24h'), expected: expectedShimContent.posix },
        { path: join(dataDir, 'bin', '24h.cmd'), expected: expectedShimContent.windows },
      );
    } else {
      plannedShimFiles.push({
        path: shimPath,
        expected:
          platform === 'win32' ? expectedShimContent.windows : expectedShimContent.posix,
      });
    }
  }

  return {
    platform,
    env,
    homeDir,
    dataDir,
    entryPath,
    entryExists,
    resolvedEntry,
    effectiveShimEntry,
    needsDurableSync,
    isElectron,
    execPath,
    packaged,
    useStableShim,
    shimPath,
    plannedShimFiles,
    dir,
    target,
    mode,
    source,
    pathEnv,
    onPath,
    expectedShimContent,
    resourcesPath: options.resourcesPath,
  };
}

function inspectShimFileAgainstExpected(
  filePath: string,
  expectedContent: string,
): 'installed' | 'outdated' | 'conflict' {
  const stat = safeLstat(filePath);
  if (!stat) {
    return 'outdated';
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return 'conflict';
  }
  try {
    const current = readFileSync(filePath, 'utf8');
    if (current === expectedContent) {
      return 'installed';
    }
    if (isManagedCliShimContent(current)) {
      return 'outdated';
    }
    return 'conflict';
  } catch {
    return 'conflict';
  }
}

function collectPlannedShimFileConflicts(plan: ResolvedCliPlan): InstallConflictDetail[] {
  const conflicts: InstallConflictDetail[] = [];
  for (const file of plan.plannedShimFiles) {
    const stat = safeLstat(file.path);
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      const linked = resolveSymlinkDestination(file.path);
      conflicts.push({
        kind: 'cli',
        target: file.path,
        existingTarget: linked,
        reason: `Refusing to overwrite existing symlink at ${file.path} (-> ${linked}). Pass --force to replace it.`,
      });
      continue;
    }
    if (!stat.isFile()) {
      conflicts.push({
        kind: 'cli',
        target: file.path,
        reason: `Refusing to overwrite existing ${stat.isDirectory() ? 'directory' : 'entry'} at ${file.path}. Pass --force to replace it.`,
      });
      continue;
    }
    const state = inspectShimFileAgainstExpected(file.path, file.expected);
    if (state === 'conflict') {
      conflicts.push({
        kind: 'cli',
        target: file.path,
        reason: `Refusing to overwrite existing non-24hours file at ${file.path}. Pass --force to replace it.`,
      });
    }
  }
  return conflicts;
}

function inspectCliConflictsForPlan(
  plan: ResolvedCliPlan,
  inspected: GlobalCliInstallStatus,
): InstallConflictDetail[] {
  const conflicts: InstallConflictDetail[] = [];
  const seen = new Set<string>();
  const add = (detail: InstallConflictDetail) => {
    const key = normalizePathForCompare(detail.target, plan.platform);
    if (!seen.has(key)) {
      seen.add(key);
      conflicts.push(detail);
    }
  };

  // Check primary target conflict (e.g., ~/.local/bin/24h)
  const targetStat = safeLstat(plan.target);
  if (targetStat && inspected.status === 'conflict') {
    const shimConflictKeys = new Set(
      collectPlannedShimFileConflicts(plan).map((c) =>
        normalizePathForCompare(c.target, plan.platform),
      ),
    );
    const targetKey = normalizePathForCompare(plan.target, plan.platform);
    // Add primary target if the conflict came from plan.target itself
    const targetIsOwnConflict =
      shimConflictKeys.has(targetKey) ||
      !plan.useStableShim ||
      !targetStat.isSymbolicLink() ||
      (plan.shimPath !== undefined &&
        resolveSymlinkDestination(plan.target) !== safeRealpath(plan.shimPath) &&
        normalize(resolveRawSymlinkDestination(plan.target)) !== normalize(plan.shimPath));

    if (targetIsOwnConflict) {
      add({
        kind: 'cli',
        target: plan.target,
        reason:
          inspected.conflictReason ??
          `Refusing to overwrite existing path at ${plan.target}. Pass --force to replace it.`,
        ...(inspected.existingTarget ? { existingTarget: inspected.existingTarget } : {}),
      });
    }
  }

  // Always check every shim file that will be written when useStableShim is active
  for (const shimConflict of collectPlannedShimFileConflicts(plan)) {
    add(shimConflict);
  }

  return conflicts;
}

export function inspectCliBinStatus(options: InstallCliBinOptions = {}): GlobalCliInstallStatus {
  const plan = resolveCliPlan(options);

  if (!plan.entryExists) {
    return {
      status: 'unavailable',
      target: plan.target,
      dir: plan.dir,
      source: plan.source,
      ...(plan.shimPath ? { shimPath: plan.shimPath } : {}),
      entryPath: plan.entryPath,
      onPath: plan.onPath,
      mode: plan.mode,
      conflictReason: `Built CLI entrypoint not found at ${plan.entryPath}.`,
    };
  }

  const shimConflicts = collectPlannedShimFileConflicts(plan);
  const durableReady =
    !plan.needsDurableSync ||
    isDurableCliRuntimeUpToDate(plan.dataDir, plan.resolvedEntry, plan.resourcesPath);

  const stat = safeLstat(plan.target);
  if (!stat) {
    if (shimConflicts.length > 0) {
      return {
        status: 'conflict',
        target: plan.target,
        dir: plan.dir,
        source: plan.source,
        ...(plan.shimPath ? { shimPath: plan.shimPath } : {}),
        entryPath: plan.resolvedEntry,
        onPath: plan.onPath,
        mode: plan.mode,
        conflictReason: shimConflicts[0]!.reason,
      };
    }
    return {
      status: 'not-installed',
      target: plan.target,
      dir: plan.dir,
      source: plan.source,
      ...(plan.shimPath ? { shimPath: plan.shimPath } : {}),
      entryPath: plan.resolvedEntry,
      onPath: plan.onPath,
      mode: plan.mode,
    };
  }

  const expectedText =
    plan.platform === 'win32' ? plan.expectedShimContent.windows : plan.expectedShimContent.posix;

  if (plan.mode === 'wrapper') {
    if (stat.isFile() && !stat.isSymbolicLink()) {
      const check = inspectShimFileAgainstExpected(plan.target, expectedText);
      if (check === 'conflict') {
        return {
          status: 'conflict',
          target: plan.target,
          dir: plan.dir,
          source: plan.source,
          ...(plan.shimPath ? { shimPath: plan.shimPath } : {}),
          entryPath: plan.resolvedEntry,
          onPath: plan.onPath,
          mode: plan.mode,
          conflictReason: `Refusing to overwrite existing file at ${plan.target}. Pass --force to replace it.`,
        };
      }
      if (shimConflicts.length > 0) {
        return {
          status: 'conflict',
          target: plan.target,
          dir: plan.dir,
          source: plan.source,
          ...(plan.shimPath ? { shimPath: plan.shimPath } : {}),
          entryPath: plan.resolvedEntry,
          onPath: plan.onPath,
          mode: plan.mode,
          conflictReason: shimConflicts[0]!.reason,
        };
      }
      const effectiveStatus = check === 'installed' && durableReady ? 'installed' : 'outdated';
      return {
        status: effectiveStatus,
        target: plan.target,
        dir: plan.dir,
        source: plan.source,
        ...(plan.shimPath ? { shimPath: plan.shimPath } : {}),
        entryPath: plan.resolvedEntry,
        onPath: plan.onPath,
        mode: plan.mode,
      };
    }

    const existingTarget = stat.isSymbolicLink()
      ? resolveSymlinkDestination(plan.target)
      : undefined;
    return {
      status: 'conflict',
      target: plan.target,
      dir: plan.dir,
      source: plan.source,
      ...(plan.shimPath ? { shimPath: plan.shimPath } : {}),
      entryPath: plan.resolvedEntry,
      onPath: plan.onPath,
      mode: plan.mode,
      ...(existingTarget ? { existingTarget } : {}),
      conflictReason: stat.isSymbolicLink()
        ? `Refusing to overwrite existing symlink at ${plan.target} (-> ${existingTarget}). Pass --force to replace it.`
        : `Refusing to overwrite existing ${stat.isDirectory() ? 'directory' : 'file'} at ${plan.target}. Pass --force to replace it.`,
    };
  }

  // Symlink mode (POSIX)
  if (stat.isSymbolicLink()) {
    const linkedTarget = resolveSymlinkDestination(plan.target);
    const rawDest = resolveRawSymlinkDestination(plan.target);

    if (plan.useStableShim && plan.shimPath) {
      const pointsToShim =
        linkedTarget === safeRealpath(plan.shimPath) ||
        normalize(rawDest) === normalize(plan.shimPath);
      if (pointsToShim) {
        if (shimConflicts.length > 0) {
          return {
            status: 'conflict',
            target: plan.target,
            dir: plan.dir,
            source: plan.source,
            shimPath: plan.shimPath,
            entryPath: plan.resolvedEntry,
            onPath: plan.onPath,
            mode: plan.mode,
            existingTarget: linkedTarget,
            conflictReason: shimConflicts[0]!.reason,
          };
        }
        const check = inspectShimFileAgainstExpected(plan.shimPath, expectedText);
        const effectiveStatus = check === 'installed' && durableReady ? 'installed' : 'outdated';
        return {
          status: effectiveStatus,
          target: plan.target,
          dir: plan.dir,
          source: plan.source,
          shimPath: plan.shimPath,
          entryPath: plan.resolvedEntry,
          onPath: plan.onPath,
          mode: plan.mode,
          existingTarget: linkedTarget,
        };
      }

      // In source checkouts (non-packaged, non-Electron), accept an existing direct link to the same built CLI entry
      if (!plan.packaged && linkedTarget === plan.resolvedEntry && existsSync(plan.target)) {
        return {
          status: 'installed',
          target: plan.target,
          dir: plan.dir,
          source: plan.resolvedEntry,
          shimPath: plan.shimPath,
          entryPath: plan.resolvedEntry,
          onPath: plan.onPath,
          mode: plan.mode,
          existingTarget: linkedTarget,
        };
      }

      return {
        status: 'conflict',
        target: plan.target,
        dir: plan.dir,
        source: plan.source,
        shimPath: plan.shimPath,
        entryPath: plan.resolvedEntry,
        onPath: plan.onPath,
        mode: plan.mode,
        existingTarget: linkedTarget,
        conflictReason: `Refusing to overwrite existing symlink at ${plan.target} (-> ${linkedTarget}). Pass --force to replace it.`,
      };
    }

    // Direct entry symlink mode (dev CLI install-bin)
    if (linkedTarget === plan.resolvedEntry && existsSync(plan.target)) {
      return {
        status: 'installed',
        target: plan.target,
        dir: plan.dir,
        source: plan.source,
        entryPath: plan.resolvedEntry,
        onPath: plan.onPath,
        mode: plan.mode,
        existingTarget: linkedTarget,
      };
    }

    // Also recognize a valid managed shim in default dataDir/bin/24h when not packaged
    const defaultDataShim = join(plan.dataDir, 'bin', '24h');
    if (
      !plan.packaged &&
      linkedTarget === safeRealpath(defaultDataShim) &&
      existsSync(defaultDataShim) &&
      inspectShimFileAgainstExpected(defaultDataShim, expectedText) === 'installed'
    ) {
      return {
        status: 'installed',
        target: plan.target,
        dir: plan.dir,
        source: defaultDataShim,
        shimPath: defaultDataShim,
        entryPath: plan.resolvedEntry,
        onPath: plan.onPath,
        mode: plan.mode,
        existingTarget: linkedTarget,
      };
    }

    return {
      status: 'conflict',
      target: plan.target,
      dir: plan.dir,
      source: plan.source,
      entryPath: plan.resolvedEntry,
      onPath: plan.onPath,
      mode: plan.mode,
      existingTarget: linkedTarget,
      conflictReason: `Refusing to overwrite existing symlink at ${plan.target} (-> ${linkedTarget}). Pass --force to replace it.`,
    };
  }

  return {
    status: 'conflict',
    target: plan.target,
    dir: plan.dir,
    source: plan.source,
    ...(plan.shimPath ? { shimPath: plan.shimPath } : {}),
    entryPath: plan.resolvedEntry,
    onPath: plan.onPath,
    mode: plan.mode,
    conflictReason: `Refusing to overwrite existing ${stat.isDirectory() ? 'directory' : 'file'} at ${plan.target}. Pass --force to replace it.`,
  };
}

export function installCliBin(options: InstallCliBinOptions = {}): InstallCliBinResult {
  const plan = resolveCliPlan(options);
  if (!plan.entryExists) {
    throw new InstallSourceUnavailableError(
      `Built CLI entrypoint not found at ${plan.entryPath}. Run "pnpm --filter @24hours/cli build" first.`,
    );
  }

  const force = Boolean(options.force);
  const forcePaths = options.forcePaths;
  const dryRun = Boolean(options.dryRun);
  const inspected = inspectCliBinStatus(options);

  if (inspected.status === 'installed') {
    if (!dryRun && plan.platform !== 'win32') {
      try {
        chmodSync(inspected.source, 0o755);
      } catch {
        // ignore chmod errors on read-only targets
      }
    }
    return {
      source: inspected.source,
      target: plan.target,
      dir: plan.dir,
      onPath: plan.onPath,
      mode: plan.mode,
      status: 'up-to-date',
    };
  }

  const allConflicts = inspectCliConflictsForPlan(plan, inspected);
  const unconfirmed = allConflicts.filter(
    (conflict) => !isPathAllowedToForce(conflict.target, force, forcePaths, plan.platform),
  );
  if (unconfirmed.length > 0) {
    throw new InstallConflictError(allConflicts);
  }

  if (dryRun) {
    return {
      source: plan.source,
      target: plan.target,
      dir: plan.dir,
      onPath: plan.onPath,
      mode: plan.mode,
      status: plan.mode === 'wrapper' ? 'would-write' : 'would-link',
    };
  }

  // Ensure durable runtime + stable <dataDir>/bin/24h shim first when routed through stable shim
  let finalSource = plan.source;
  if (plan.useStableShim && plan.shimPath) {
    const defaultShimPath = join(
      plan.dataDir,
      'bin',
      plan.platform === 'win32' ? '24h.cmd' : '24h',
    );
    if (normalize(plan.shimPath) === normalize(defaultShimPath)) {
      const shim = ensureCliShim(plan.dataDir, plan.resolvedEntry, {
        isElectron: plan.isElectron,
        execPath: plan.execPath,
        env: plan.env,
        resourcesPath: plan.resourcesPath,
        force,
        forcePaths,
        platform: plan.platform,
      });
      finalSource = plan.platform === 'win32' ? shim.windowsShimPath : shim.posixShimPath;
    } else {
      if (plan.needsDurableSync) {
        syncDurableCliRuntime(plan.dataDir, plan.resolvedEntry, {
          resourcesPath: plan.resourcesPath,
        });
      }
      mkdirSync(dirname(plan.shimPath), { recursive: true });
      const existingShim = safeLstat(plan.shimPath);
      if (existingShim && (existingShim.isSymbolicLink() || existingShim.isDirectory())) {
        rmSync(plan.shimPath, { recursive: true, force: true });
      }
      const content =
        plan.platform === 'win32'
          ? plan.expectedShimContent.windows
          : plan.expectedShimContent.posix;
      writeFileSync(plan.shimPath, content, 'utf8');
      if (plan.platform !== 'win32') {
        try {
          chmodSync(plan.shimPath, 0o755);
        } catch {
          // ignore
        }
      }
      finalSource = plan.shimPath;
    }
  }

  if (plan.mode === 'wrapper') {
    mkdirSync(plan.dir, { recursive: true });
    if (normalize(plan.target) !== normalize(finalSource)) {
      const existing = safeLstat(plan.target);
      if (existing) {
        rmSync(plan.target, { recursive: true, force: true });
      }
      const content =
        plan.platform === 'win32'
          ? plan.expectedShimContent.windows
          : plan.expectedShimContent.posix;
      writeFileSync(plan.target, content, 'utf8');
      if (plan.platform !== 'win32') {
        try {
          chmodSync(plan.target, 0o755);
        } catch {
          // ignore
        }
      }
    }
    return {
      source: finalSource,
      target: plan.target,
      dir: plan.dir,
      onPath: plan.onPath,
      mode: 'wrapper',
      status: 'written',
    };
  }

  // POSIX symlink mode
  const existing = safeLstat(plan.target);
  if (existing) {
    if (
      existing.isSymbolicLink() &&
      (resolveSymlinkDestination(plan.target) === safeRealpath(finalSource) ||
        normalize(resolveRawSymlinkDestination(plan.target)) === normalize(finalSource))
    ) {
      return {
        source: safeRealpath(finalSource),
        target: plan.target,
        dir: plan.dir,
        onPath: plan.onPath,
        mode: 'symlink',
        status: 'linked',
      };
    }
    rmSync(plan.target, { recursive: true, force: true });
  }

  mkdirSync(plan.dir, { recursive: true });
  if (plan.platform !== 'win32') {
    try {
      chmodSync(finalSource, 0o755);
    } catch {
      // ignore
    }
  }
  const canonicalSource = safeRealpath(finalSource);
  symlinkSync(canonicalSource, plan.target);

  return {
    source: canonicalSource,
    target: plan.target,
    dir: plan.dir,
    onPath: plan.onPath,
    mode: 'symlink',
    status: 'linked',
  };
}

function buildInstallCommands(
  cli: GlobalCliInstallStatus,
  defaultSkillMode: SkillInstallMode,
  platform: NodeJS.Platform,
  pathEnv: string,
): CliInstallCommands {
  const shadowed =
    cli.status === 'installed' && cli.onPath
      ? isTargetShadowedOnPath(
          cli.target,
          [cli.source, ...(cli.shimPath ? [cli.shimPath] : []), cli.entryPath],
          pathEnv,
          platform,
        )
      : true;

  const rawInvoker =
    cli.status === 'installed' && cli.onPath && !shadowed
      ? '24h'
      : cli.shimPath
        ? quoteShellArg(cli.shimPath, platform)
        : cli.status === 'installed'
          ? quoteShellArg(cli.target, platform)
          : '24h';

  const cliInvoker =
    platform === 'win32' && rawInvoker !== '24h' ? `& ${rawInvoker}` : rawInvoker;

  const installCli = `${cliInvoker} install-bin`;
  const installSkill =
    defaultSkillMode === 'copy'
      ? `${cliInvoker} skill install --copy`
      : `${cliInvoker} skill install`;

  const addToPath = cli.onPath
    ? undefined
    : platform === 'win32'
      ? buildWindowsAddToPathCommand(cli.dir)
      : `export PATH="${escapePosixDoubleQuotes(cli.dir)}:$PATH"`;

  return {
    installCli,
    installSkill,
    ...(addToPath ? { addToPath } : {}),
  };
}

export function inspectCliAndSkillsStatus(
  options: InspectCliAndSkillsOptions = {},
): CliInstallStatusResponse {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const cliOptions: InstallCliBinOptions = {
    dir: options.binDir,
    homeDir: options.homeDir,
    dataDir: options.dataDir,
    shimPath: options.shimPath,
    useStableShim: options.useStableShim,
    pathEnv: options.pathEnv,
    entryPath: options.entryPath,
    platform,
    env,
    isElectron: options.isElectron,
    execPath: options.execPath,
    resourcesPath: options.resourcesPath,
  };
  const cli = inspectCliBinStatus(cliOptions);
  const pathEnv = options.pathEnv ?? env.PATH ?? env.Path ?? '';

  const skillInfo = inspectSkillTargetsStatus(options);
  const packaged =
    skillInfo.packaged ||
    isPackagedOrEphemeralPath(cli.entryPath, {
      env,
      resourcesPath: options.resourcesPath,
    }) ||
    Boolean(options.isElectron ?? detectElectronRuntime(env));

  return {
    platform,
    packaged,
    cli,
    skillSource: skillInfo.source,
    skillSourceAvailable: skillInfo.available,
    defaultSkillMode: skillInfo.defaultMode,
    skills: skillInfo.skills,
    commands: buildInstallCommands(cli, skillInfo.defaultMode, platform, pathEnv),
  };
}

export function collectInstallConflicts(
  request: InstallCliAndSkillsRequest,
  options: InspectCliAndSkillsOptions = {},
): InstallConflictDetail[] {
  const effectiveOptions: InspectCliAndSkillsOptions = {
    ...options,
    ...(request.binDir ? { binDir: request.binDir } : {}),
    ...(request.skillTargets ? { skillTargets: request.skillTargets } : {}),
    ...(request.copy !== undefined ? { copy: request.copy } : {}),
  };
  const status = inspectCliAndSkillsStatus(effectiveOptions);

  const conflicts: InstallConflictDetail[] = [];

  if (request.target === 'cli' || request.target === 'both') {
    const cliPlan = resolveCliPlan({
      dir: effectiveOptions.binDir,
      homeDir: effectiveOptions.homeDir,
      dataDir: effectiveOptions.dataDir,
      shimPath: effectiveOptions.shimPath,
      useStableShim: effectiveOptions.useStableShim,
      pathEnv: effectiveOptions.pathEnv,
      entryPath: effectiveOptions.entryPath,
      platform: effectiveOptions.platform,
      env: effectiveOptions.env,
      isElectron: effectiveOptions.isElectron,
      execPath: effectiveOptions.execPath,
      resourcesPath: effectiveOptions.resourcesPath,
    });
    if (status.cli.status !== 'installed') {
      conflicts.push(...inspectCliConflictsForPlan(cliPlan, status.cli));
    }
  }

  if (request.target === 'skill' || request.target === 'both') {
    for (const entry of status.skills) {
      if (entry.status === 'conflict') {
        conflicts.push({
          kind: 'skill',
          target: entry.target,
          reason:
            entry.conflictReason ?? `Refusing to overwrite existing path at ${entry.target}.`,
          ...(entry.existingTarget ? { existingTarget: entry.existingTarget } : {}),
        });
      }
    }
  }

  return conflicts;
}

export function executeCliAndSkillsInstall(
  request: InstallCliAndSkillsRequest,
  options: InspectCliAndSkillsOptions = {},
): {
  cli?: CliInstallActionResult;
  skill?: SkillInstallActionResult;
  status: CliInstallStatusResponse;
} {
  const platform = options.platform ?? process.platform;
  const effectiveOptions: InspectCliAndSkillsOptions = {
    ...options,
    ...(request.binDir ? { binDir: request.binDir } : {}),
    ...(request.skillTargets ? { skillTargets: request.skillTargets } : {}),
    ...(request.copy !== undefined ? { copy: request.copy } : {}),
  };

  // Pre-flight availability & conflict check BEFORE mutating any path on disk
  const preStatus = inspectCliAndSkillsStatus(effectiveOptions);
  if ((request.target === 'cli' || request.target === 'both') && preStatus.cli.status === 'unavailable') {
    throw new InstallSourceUnavailableError(
      preStatus.cli.conflictReason ??
        `Built CLI entrypoint not found at ${preStatus.cli.entryPath}.`,
    );
  }
  if ((request.target === 'skill' || request.target === 'both') && !preStatus.skillSourceAvailable) {
    throw new InstallSourceUnavailableError(
      `Skill source directory does not contain SKILL.md: ${preStatus.skillSource}`,
    );
  }

  const allConflicts = collectInstallConflicts(request, effectiveOptions);
  const unconfirmedConflicts = allConflicts.filter(
    (conflict) =>
      !isPathAllowedToForce(conflict.target, Boolean(request.force), request.forcePaths, platform),
  );
  if (unconfirmedConflicts.length > 0) {
    throw new InstallConflictError(allConflicts);
  }

  let cliResult: CliInstallActionResult | undefined;
  let skillResult: SkillInstallActionResult | undefined;

  if (request.target === 'cli' || request.target === 'both') {
    cliResult = installCliBin({
      dir: effectiveOptions.binDir,
      force: Boolean(request.force),
      forcePaths: request.forcePaths,
      homeDir: effectiveOptions.homeDir,
      dataDir: effectiveOptions.dataDir,
      shimPath: effectiveOptions.shimPath,
      useStableShim: effectiveOptions.useStableShim,
      pathEnv: effectiveOptions.pathEnv,
      entryPath: effectiveOptions.entryPath,
      platform: effectiveOptions.platform,
      env: effectiveOptions.env,
      isElectron: effectiveOptions.isElectron,
      execPath: effectiveOptions.execPath,
      resourcesPath: effectiveOptions.resourcesPath,
    });
  }

  if (request.target === 'skill' || request.target === 'both') {
    skillResult = installSkill({
      targets: effectiveOptions.skillTargets,
      copy: request.copy,
      force: Boolean(request.force),
      forcePaths: request.forcePaths,
      homeDir: effectiveOptions.homeDir,
      sourceDir: effectiveOptions.skillSourceDir,
      entryPath: effectiveOptions.entryPath,
      env: effectiveOptions.env,
      resourcesPath: effectiveOptions.resourcesPath,
      platform: effectiveOptions.platform,
    });
  }

  // Re-inspect full status (using default skill target discovery for overall UI state)
  const status = inspectCliAndSkillsStatus({
    ...options,
    ...(request.binDir ? { binDir: request.binDir } : {}),
  });

  return {
    ...(cliResult ? { cli: cliResult } : {}),
    ...(skillResult ? { skill: skillResult } : {}),
    status,
  };
}
