import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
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
import { dirname, join, normalize, relative, resolve } from 'node:path';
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
}

export interface EnsureCliShimResult {
  binDir: string;
  posixShimPath: string;
  windowsShimPath: string;
  cliEntryPath: string;
}

export interface InstallSkillOptions {
  targets?: string[];
  copy?: boolean;
  force?: boolean;
  dryRun?: boolean;
  homeDir?: string;
  sourceDir?: string;
  entryPath?: string;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
}

export type InstallSkillResult = SkillInstallActionResult;

export interface InstallCliBinOptions {
  dir?: string;
  force?: boolean;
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

function resolveElectronResourcesPath(explicit?: string): string | undefined {
  if (explicit && explicit.trim().length > 0) {
    return explicit.trim();
  }
  const proc = process as NodeJS.Process & { resourcesPath?: string };
  if (process.versions.electron && typeof proc.resourcesPath === 'string' && proc.resourcesPath.trim()) {
    return proc.resourcesPath.trim();
  }
  return undefined;
}

function isPathInsideOrEqual(candidate: string, ancestor: string): boolean {
  const rel = relative(safeRealpath(ancestor), safeRealpath(candidate));
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/') && !/^[a-zA-Z]:/.test(rel));
}

/**
 * Returns true when `candidatePath` resides inside a packaged Electron app resource bundle or an
 * ephemeral AppImage mount directory (where symlinks into the bundle can break across relaunches
 * or upgrades, and Skill installs should default to safe `copy` mode).
 */
export function isPackagedOrEphemeralPath(
  candidatePath: string,
  options: PackagedDetectionOptions = {},
): boolean {
  const env = options.env ?? process.env;
  if (typeof env.APPIMAGE === 'string' && env.APPIMAGE.trim().length > 0) {
    return true;
  }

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

  const resourcesPath = resolveElectronResourcesPath(options.resourcesPath);
  if (resourcesPath && isPathInsideOrEqual(candidatePath, resourcesPath)) {
    return true;
  }

  return false;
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

function detectElectronRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(process.versions.electron) || env.ELECTRON_RUN_AS_NODE === '1';
}

export function renderCliShimContent(
  cliEntryPath: string,
  options: EnsureCliShimOptions = {},
): { posix: string; windows: string; cliEntryPath: string } {
  const resolvedCliEntry = resolve(cliEntryPath);
  const execPath = options.execPath ?? process.execPath;
  const isElectron = options.isElectron ?? detectElectronRuntime(options.env);

  const posixLines = [
    '#!/bin/sh',
    CLI_SHIM_POSIX_MARKER,
    ...(isElectron ? ['export ELECTRON_RUN_AS_NODE=1'] : []),
    `exec '${escapePosixSingleQuotes(execPath)}' '${escapePosixSingleQuotes(resolvedCliEntry)}' "$@"`,
    '',
  ];

  const winExec = escapeWindowsBatchPercent(execPath);
  const winEntry = escapeWindowsBatchPercent(resolvedCliEntry);
  const winLines = [
    '@echo off',
    CLI_SHIM_WINDOWS_MARKER,
    'setlocal',
    ...(isElectron ? ['set "ELECTRON_RUN_AS_NODE=1"'] : []),
    `"${winExec}" "${winEntry}" %*`,
    '',
  ];

  return {
    posix: posixLines.join('\n'),
    windows: winLines.join('\r\n'),
    cliEntryPath: resolvedCliEntry,
  };
}

/**
 * Creates cross-platform `24h` CLI shims (`24h` POSIX + `24h.cmd` Windows) inside `<dataDir>/bin`
 * so agents inside managed PTYs and optional user-installed global links invoke `24h` through a
 * stable path (automatically setting `ELECTRON_RUN_AS_NODE=1` when running inside Electron).
 */
export function ensureCliShim(
  dataDir: string,
  cliEntryPath?: string,
  options: EnsureCliShimOptions = {},
): EnsureCliShimResult {
  const binDir = join(resolve(dataDir), 'bin');
  mkdirSync(binDir, { recursive: true });

  const rendered = renderCliShimContent(cliEntryPath || resolveBuiltCliEntry(), options);

  const posixShimPath = join(binDir, '24h');
  writeFileSync(posixShimPath, rendered.posix, 'utf8');
  if (process.platform !== 'win32') {
    try {
      chmodSync(posixShimPath, 0o755);
    } catch {
      // ignore chmod errors on restricted filesystems
    }
  }

  const windowsShimPath = join(binDir, '24h.cmd');
  writeFileSync(windowsShimPath, rendered.windows, 'utf8');

  return {
    binDir,
    posixShimPath,
    windowsShimPath,
    cliEntryPath: rendered.cliEntryPath,
  };
}

function isManagedCliShimContent(content: string): boolean {
  if (content.includes(CLI_SHIM_POSIX_MARKER) || content.includes(CLI_SHIM_WINDOWS_MARKER)) {
    return true;
  }
  // Recognize earlier 24hours-generated shims written before markers were introduced
  const normalized = content.replace(/\r\n/g, '\n');
  if (
    normalized.startsWith('#!/bin/sh\n') &&
    (normalized.includes('export ELECTRON_RUN_AS_NODE=1\nexec ') ||
      /^exec '[^']+' '[^']*index\.js' "\$@"\n?$/m.test(normalized))
  ) {
    return true;
  }
  if (
    normalized.startsWith('@echo off\nsetlocal\n') &&
    (normalized.includes('set "ELECTRON_RUN_AS_NODE=1"\n') || /index\.js" %\*\n?$/m.test(normalized))
  ) {
    return true;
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

function inspectSingleSkillTarget(
  targetInfo: ResolvedSkillTarget,
  sourceDir: string,
  sourceAvailable: boolean,
  recommendedMode: SkillInstallMode,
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
      recommendedMode === 'copy' &&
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
      conflictReason: `Refusing to overwrite existing directory at ${dest}. Pass --force to replace it.`,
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
    inspectSingleSkillTarget(t, resolvedSource, available, defaultMode),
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
  const dryRun = Boolean(options.dryRun);

  const resolvedTargets = resolveSkillTargetsForInspection(homeDir, options.targets);
  const entries: SkillInstallEntry[] = [];

  for (const targetInfo of resolvedTargets) {
    const root = targetInfo.root;
    const dest = join(root, '24hours');
    const stat = safeLstat(dest);

    if (stat) {
      if (stat.isSymbolicLink()) {
        const linkedTarget = resolveSymlinkDestination(dest);
        if (!copyMode && linkedTarget === sourceDir && existsSync(join(dest, 'SKILL.md'))) {
          entries.push({ target: dest, mode, status: 'up-to-date' });
          continue;
        }
        if (!force) {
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
        if (copyMode && directoriesHaveIdenticalContent(sourceDir, dest)) {
          entries.push({ target: dest, mode, status: 'up-to-date' });
          continue;
        }
        if (!force) {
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
      } else if (!force) {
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
      symlinkSync(sourceDir, dest, process.platform === 'win32' ? 'junction' : 'dir');
      entries.push({ target: dest, mode, status: 'linked' });
    }
  }

  return { source: sourceDir, entries };
}

interface ResolvedCliPlan {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  dataDir: string;
  entryPath: string;
  entryExists: boolean;
  resolvedEntry: string;
  isElectron: boolean;
  execPath: string;
  packaged: boolean;
  useStableShim: boolean;
  shimPath?: string;
  dir: string;
  target: string;
  mode: CliInstallMode;
  source: string;
  onPath: boolean;
  expectedShimContent: { posix: string; windows: string };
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
  const packaged =
    isPackagedOrEphemeralPath(resolvedEntry, { env, resourcesPath: options.resourcesPath }) ||
    isElectron;
  const dataDir = options.dataDir
    ? resolve(options.dataDir)
    : resolveDefaultDataDir(platform, env, homeDir);

  const useStableShim =
    options.useStableShim !== undefined
      ? options.useStableShim
      : Boolean(options.shimPath || options.dataDir || packaged || platform === 'win32');

  const shimFileName = platform === 'win32' ? '24h.cmd' : '24h';
  const shimPath = options.shimPath
    ? resolve(options.shimPath)
    : useStableShim
      ? join(dataDir, 'bin', shimFileName)
      : undefined;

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
  const expectedShimContent = renderCliShimContent(resolvedEntry, { isElectron, execPath });

  return {
    platform,
    env,
    homeDir,
    dataDir,
    entryPath,
    entryExists,
    resolvedEntry,
    isElectron,
    execPath,
    packaged,
    useStableShim,
    shimPath,
    dir,
    target,
    mode,
    source,
    onPath,
    expectedShimContent,
  };
}

function inspectShimFileAgainstExpected(
  filePath: string,
  expectedContent: string,
): 'installed' | 'outdated' | 'conflict' {
  if (!existsSync(filePath)) {
    return 'outdated';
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

  const stat = safeLstat(plan.target);
  if (!stat) {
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
      return {
        status: check,
        target: plan.target,
        dir: plan.dir,
        source: plan.source,
        ...(plan.shimPath ? { shimPath: plan.shimPath } : {}),
        entryPath: plan.resolvedEntry,
        onPath: plan.onPath,
        mode: plan.mode,
        ...(check === 'conflict'
          ? {
              conflictReason: `Refusing to overwrite existing file at ${plan.target}. Pass --force to replace it.`,
            }
          : {}),
      };
    }

    const existingTarget = stat.isSymbolicLink() ? resolveSymlinkDestination(plan.target) : undefined;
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
        const check = inspectShimFileAgainstExpected(plan.shimPath, expectedText);
        return {
          status: check,
          target: plan.target,
          dir: plan.dir,
          source: plan.source,
          shimPath: plan.shimPath,
          entryPath: plan.resolvedEntry,
          onPath: plan.onPath,
          mode: plan.mode,
          existingTarget: linkedTarget,
          ...(check === 'conflict'
            ? {
                conflictReason: `Existing shim at ${plan.shimPath} is not managed by 24hours. Pass --force to replace it.`,
              }
            : {}),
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

  if (inspected.status === 'conflict' && !force) {
    const reason =
      inspected.conflictReason ??
      `Refusing to overwrite existing path at ${plan.target}. Pass --force to replace it.`;
    throw new InstallConflictError(
      [
        {
          kind: 'cli',
          target: plan.target,
          reason,
          ...(inspected.existingTarget ? { existingTarget: inspected.existingTarget } : {}),
        },
      ],
      reason,
    );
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

  // Ensure stable <dataDir>/bin/24h shim first when routed through stable shim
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
      });
      finalSource = plan.platform === 'win32' ? shim.windowsShimPath : shim.posixShimPath;
    } else {
      mkdirSync(dirname(plan.shimPath), { recursive: true });
      const content =
        plan.platform === 'win32' ? plan.expectedShimContent.windows : plan.expectedShimContent.posix;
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
        plan.platform === 'win32' ? plan.expectedShimContent.windows : plan.expectedShimContent.posix;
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
    // If already symlinked to finalSource (was 'outdated' because shim content was refreshed), keep link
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
): CliInstallCommands {
  const cliInvoker =
    cli.status === 'installed' && cli.onPath
      ? '24h'
      : cli.shimPath
        ? quoteShellArg(cli.shimPath, platform)
        : '24h';

  const installCli = `${cliInvoker} install-bin`;
  const installSkill =
    defaultSkillMode === 'copy'
      ? `${cliInvoker} skill install --copy`
      : `${cliInvoker} skill install`;

  const addToPath = cli.onPath
    ? undefined
    : platform === 'win32'
      ? `setx PATH "%PATH%;${cli.dir}"`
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
  const cli = inspectCliBinStatus({
    dir: options.binDir,
    homeDir: options.homeDir,
    dataDir: options.dataDir,
    shimPath: options.shimPath,
    useStableShim: options.useStableShim,
    pathEnv: options.pathEnv,
    entryPath: options.entryPath,
    platform,
    env: options.env,
    isElectron: options.isElectron,
    execPath: options.execPath,
    resourcesPath: options.resourcesPath,
  });

  const skillInfo = inspectSkillTargetsStatus(options);
  const packaged =
    skillInfo.packaged ||
    isPackagedOrEphemeralPath(cli.entryPath, {
      env: options.env,
      resourcesPath: options.resourcesPath,
    }) ||
    Boolean(options.isElectron ?? detectElectronRuntime(options.env));

  return {
    platform,
    packaged,
    cli,
    skillSource: skillInfo.source,
    skillSourceAvailable: skillInfo.available,
    defaultSkillMode: skillInfo.defaultMode,
    skills: skillInfo.skills,
    commands: buildInstallCommands(cli, skillInfo.defaultMode, platform),
  };
}

export function collectInstallConflicts(
  request: InstallCliAndSkillsRequest,
  options: InspectCliAndSkillsOptions = {},
): InstallConflictDetail[] {
  const status = inspectCliAndSkillsStatus({
    ...options,
    ...(request.binDir ? { binDir: request.binDir } : {}),
    ...(request.skillTargets ? { skillTargets: request.skillTargets } : {}),
    ...(request.copy !== undefined ? { copy: request.copy } : {}),
  });

  const conflicts: InstallConflictDetail[] = [];

  if ((request.target === 'cli' || request.target === 'both') && status.cli.status === 'conflict') {
    conflicts.push({
      kind: 'cli',
      target: status.cli.target,
      reason:
        status.cli.conflictReason ??
        `Refusing to overwrite existing path at ${status.cli.target}.`,
      ...(status.cli.existingTarget ? { existingTarget: status.cli.existingTarget } : {}),
    });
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

  if (!request.force) {
    const conflicts = collectInstallConflicts(request, effectiveOptions);
    if (conflicts.length > 0) {
      throw new InstallConflictError(conflicts);
    }
  }

  let cliResult: CliInstallActionResult | undefined;
  let skillResult: SkillInstallActionResult | undefined;

  if (request.target === 'cli' || request.target === 'both') {
    cliResult = installCliBin({
      dir: effectiveOptions.binDir,
      force: Boolean(request.force),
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
      homeDir: effectiveOptions.homeDir,
      sourceDir: effectiveOptions.skillSourceDir,
      entryPath: effectiveOptions.entryPath,
      env: effectiveOptions.env,
      resourcesPath: effectiveOptions.resourcesPath,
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
