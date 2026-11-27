import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_AGENT_SKILL_ROOTS = [
  '.agents/skills',
  '.claude/skills',
  '.codex/skills',
  '.config/opencode/skills',
  '.gemini/skills',
  '.omp/agent/skills',
  '.pi/agent/skills',
] as const;

const PARENT_DETECTED_SKILL_ROOTS: readonly { parent: string; skills: string }[] = [
  { parent: '.pi/agent', skills: '.pi/agent/skills' },
];

export interface SkillInstallEntry {
  target: string;
  mode: 'symlink' | 'copy';
  status: 'linked' | 'copied' | 'up-to-date' | 'would-link' | 'would-copy';
}

export interface InstallSkillOptions {
  targets?: string[];
  copy?: boolean;
  force?: boolean;
  dryRun?: boolean;
  homeDir?: string;
  sourceDir?: string;
}

export interface InstallSkillResult {
  source: string;
  entries: SkillInstallEntry[];
}

export interface InstallCliBinOptions {
  dir?: string;
  force?: boolean;
  dryRun?: boolean;
  homeDir?: string;
  pathEnv?: string;
  entryPath?: string;
}

export interface InstallCliBinResult {
  source: string;
  target: string;
  dir: string;
  onPath: boolean;
  status: 'linked' | 'up-to-date' | 'would-link';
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

export function resolveSkillDir(): string {
  const cliRoot = resolveCliPackageRoot();
  const candidates = [
    resolve(cliRoot, '..', '..', 'skills', '24hours'),
    resolve(cliRoot, 'skills', '24hours'),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'SKILL.md'))) {
      try {
        return realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
  }
  return candidates[0]!;
}

export function resolveSkillFilePath(): string {
  return join(resolveSkillDir(), 'SKILL.md');
}

export function readSkillMarkdown(): string {
  const filePath = resolveSkillFilePath();
  if (!existsSync(filePath)) {
    throw new Error(`Canonical skill file not found at ${filePath}`);
  }
  return readFileSync(filePath, 'utf8');
}

export function resolveBuiltCliEntry(): string {
  return join(resolveCliPackageRoot(), 'dist', 'index.js');
}

function expandHome(inputPath: string, homeDir: string): string {
  if (inputPath === '~') return homeDir;
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return join(homeDir, inputPath.slice(2));
  }
  return resolve(inputPath);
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

function getDefaultSkillTargetRoots(homeDir: string): string[] {
  const detected: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (dir: string) => {
    const key = normalize(dir);
    if (!seen.has(key)) {
      seen.add(key);
      detected.push(dir);
    }
  };

  for (const rel of DEFAULT_AGENT_SKILL_ROOTS) {
    const dir = join(homeDir, rel);
    if (safeIsDirectory(dir)) {
      pushUnique(dir);
    }
  }

  for (const entry of PARENT_DETECTED_SKILL_ROOTS) {
    const parentDir = join(homeDir, entry.parent);
    if (safeIsDirectory(parentDir)) {
      pushUnique(join(homeDir, entry.skills));
    }
  }

  if (detected.length > 0) return detected;
  return [join(homeDir, DEFAULT_AGENT_SKILL_ROOTS[0])];
}

function resolveSymlinkDestination(linkPath: string): string {
  const rawTarget = readlinkSync(linkPath);
  const absTarget = resolve(dirname(linkPath), rawTarget);
  return safeRealpath(absTarget);
}

export function installSkill(options: InstallSkillOptions = {}): InstallSkillResult {
  const homeDir = options.homeDir ?? homedir();
  const sourceDir = safeRealpath(options.sourceDir ?? resolveSkillDir());
  const skillFile = join(sourceDir, 'SKILL.md');
  if (!existsSync(skillFile)) {
    throw new Error(`Skill source directory does not contain SKILL.md: ${sourceDir}`);
  }

  const copyMode = Boolean(options.copy);
  const force = Boolean(options.force);
  const dryRun = Boolean(options.dryRun);

  const roots =
    options.targets && options.targets.length > 0
      ? options.targets.map((t) => expandHome(t, homeDir))
      : getDefaultSkillTargetRoots(homeDir);

  const uniqueRoots = Array.from(new Set(roots.map((r) => normalize(r))));
  const entries: SkillInstallEntry[] = [];

  for (const root of uniqueRoots) {
    const dest = join(root, '24hours');
    const mode: 'symlink' | 'copy' = copyMode ? 'copy' : 'symlink';

    let stat: ReturnType<typeof lstatSync> | null = null;
    try {
      stat = lstatSync(dest);
    } catch {
      stat = null;
    }

    if (stat) {
      if (stat.isSymbolicLink()) {
        const linkedTarget = resolveSymlinkDestination(dest);
        if (!copyMode && linkedTarget === sourceDir) {
          entries.push({ target: dest, mode, status: 'up-to-date' });
          continue;
        }
        if (!force) {
          throw new Error(
            `Refusing to overwrite existing symlink at ${dest} (-> ${linkedTarget}). Pass --force to replace it.`,
          );
        }
      } else {
        if (!force) {
          throw new Error(
            `Refusing to overwrite existing ${stat.isDirectory() ? 'directory' : 'file'} at ${dest}. Pass --force to replace it.`,
          );
        }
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

function isDirOnPath(dir: string, pathEnv: string): boolean {
  const normDir = normalize(dir);
  const realDir = safeRealpath(dir);
  const segments = pathEnv
    .split(delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const seg of segments) {
    if (normalize(seg) === normDir) return true;
    if (safeRealpath(seg) === realDir) return true;
  }
  return false;
}

export function installCliBin(options: InstallCliBinOptions = {}): InstallCliBinResult {
  const homeDir = options.homeDir ?? homedir();
  const entryPath = options.entryPath ? resolve(options.entryPath) : resolveBuiltCliEntry();
  if (!existsSync(entryPath)) {
    throw new Error(
      `Built CLI entrypoint not found at ${entryPath}. Run "pnpm --filter @24hours/cli build" first.`,
    );
  }
  const source = safeRealpath(entryPath);
  const dir = options.dir ? expandHome(options.dir, homeDir) : join(homeDir, '.local', 'bin');
  const target = join(dir, '24h');
  const force = Boolean(options.force);
  const dryRun = Boolean(options.dryRun);
  const onPath = isDirOnPath(dir, options.pathEnv ?? process.env.PATH ?? '');

  let stat: ReturnType<typeof lstatSync> | null = null;
  try {
    stat = lstatSync(target);
  } catch {
    stat = null;
  }

  if (stat) {
    if (stat.isSymbolicLink()) {
      const linkedTarget = resolveSymlinkDestination(target);
      if (linkedTarget === source) {
        if (!dryRun && process.platform !== 'win32') {
          chmodSync(source, 0o755);
        }
        return { source, target, dir, onPath, status: 'up-to-date' };
      }
      if (!force) {
        throw new Error(
          `Refusing to overwrite existing symlink at ${target} (-> ${linkedTarget}). Pass --force to replace it.`,
        );
      }
    } else if (!force) {
      throw new Error(
        `Refusing to overwrite existing ${stat.isDirectory() ? 'directory' : 'file'} at ${target}. Pass --force to replace it.`,
      );
    }

    if (!dryRun) {
      rmSync(target, { recursive: true, force: true });
    }
  }

  if (dryRun) {
    return { source, target, dir, onPath, status: 'would-link' };
  }

  mkdirSync(dir, { recursive: true });
  if (process.platform !== 'win32') {
    chmodSync(source, 0o755);
  }
  symlinkSync(source, target);

  return { source, target, dir, onPath, status: 'linked' };
}
