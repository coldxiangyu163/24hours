import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { posix as posixPath, win32 as win32Path, join, relative, resolve } from 'node:path';
import type { SshConfigHostCandidate, SshDiscoveryResult } from '../shared/ipc.js';
import { validateSshTarget } from './config.js';

export const MAX_SSH_INCLUDE_DEPTH = 5;

export interface OpenSshDetectionOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  checkFile?: (candidatePath: string) => boolean;
}

export interface OpenSshDetectionResult {
  available: boolean;
  path?: string;
}

function defaultCheckExecutableFile(
  candidatePath: string,
  platform: NodeJS.Platform,
): boolean {
  try {
    if (!existsSync(candidatePath)) return false;
    const st = statSync(candidatePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32' && process.platform !== 'win32') {
      accessSync(candidatePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Detects the system OpenSSH `ssh` client executable across Windows, macOS, and Linux:
 * - Windows (`win32`): scans `PATH` for `ssh.exe`, then falls back to `%SystemRoot%\System32\OpenSSH\ssh.exe`
 *   and `C:\Windows\System32\OpenSSH\ssh.exe`.
 * - POSIX (`darwin` / `linux`): scans `PATH` for `ssh`, then falls back to `/usr/bin/ssh` and `/usr/local/bin/ssh`.
 */
export function detectOpenSshBinary(
  options: OpenSshDetectionOptions = {},
): OpenSshDetectionResult {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const checkFile =
    options.checkFile ?? ((candidatePath: string) => defaultCheckExecutableFile(candidatePath, platform));

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (candidatePath: string) => {
    const trimmed = candidatePath.trim();
    if (!trimmed) return;
    const dedupKey = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    candidates.push(trimmed);
  };

  if (platform === 'win32') {
    const rawPath = env.PATH ?? env.Path ?? '';
    for (const rawEntry of rawPath.split(';')) {
      const dir = rawEntry.trim().replace(/^"(.*)"$/, '$1').trim();
      if (!dir) continue;
      addCandidate(win32Path.join(dir, 'ssh.exe'));
    }
    const systemRoot = (env.SystemRoot ?? env.WINDIR ?? '').trim();
    if (systemRoot) {
      addCandidate(win32Path.join(systemRoot, 'System32', 'OpenSSH', 'ssh.exe'));
    }
    addCandidate('C:\\Windows\\System32\\OpenSSH\\ssh.exe');
  } else {
    const rawPath = env.PATH ?? '';
    for (const rawEntry of rawPath.split(':')) {
      const dir = rawEntry.trim();
      if (!dir) continue;
      addCandidate(posixPath.join(dir, 'ssh'));
    }
    addCandidate('/usr/bin/ssh');
    addCandidate('/usr/local/bin/ssh');
  }

  for (const candidate of candidates) {
    if (checkFile(candidate)) {
      return { available: true, path: candidate };
    }
  }

  return { available: false };
}

export function getDefaultSshDir(homeDir: string = homedir()): string {
  return join(homeDir, '.ssh');
}

export function getDefaultSshConfigPath(homeDir: string = homedir()): string {
  return join(getDefaultSshDir(homeDir), 'config');
}

function tokenizeSshArgs(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) {
    tokens.push(current);
  }
  return tokens;
}

function stripUnquotedInlineComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseSshConfigLine(line: string): { keyword: string; argsRaw: string } | null {
  const trimmed = stripUnquotedInlineComment(line).trim();
  if (!trimmed) {
    return null;
  }
  // OpenSSH accepts both `Keyword value` and `Keyword=value` (with optional whitespace around `=`).
  const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.*)$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const keyword = match[1]!.toLowerCase();
  const argsRaw = match[2]!.trim();
  if (!argsRaw) {
    return null;
  }
  return { keyword, argsRaw };
}

function isAbsolutePattern(rawPath: string): boolean {
  return (
    rawPath.startsWith('/') ||
    rawPath.startsWith('\\\\') ||
    /^[A-Za-z]:[\\/]/.test(rawPath)
  );
}

function globSegmentToRegExp(segment: string): RegExp {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${pattern}$`);
}

function isWithinDir(baseRealDir: string, candidateRealPath: string): boolean {
  const rel = relative(baseRealDir, candidateRealPath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolutePattern(rel);
}

function expandPathGlob(patternPath: string): string[] {
  const normalized = patternPath.replace(/\\/g, '/');
  if (!normalized.includes('*') && !normalized.includes('?')) {
    return [patternPath];
  }

  let rootPrefix = '';
  let remainder = normalized;
  const winDriveMatch = /^([A-Za-z]:\/)(.*)$/.exec(normalized);
  if (winDriveMatch) {
    rootPrefix = winDriveMatch[1]!;
    remainder = winDriveMatch[2]!;
  } else if (normalized.startsWith('/')) {
    rootPrefix = '/';
    remainder = normalized.slice(1);
  }

  const segments = remainder.split('/').filter((seg) => seg.length > 0);
  let currentDirs = [rootPrefix || '.'];

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const isLast = i === segments.length - 1;
    const hasGlob = seg.includes('*') || seg.includes('?');
    const nextPaths: string[] = [];

    for (const dir of currentDirs) {
      if (!hasGlob) {
        const candidate = dir === '.' ? seg : join(dir, seg);
        if (existsSync(candidate)) {
          nextPaths.push(candidate);
        }
        continue;
      }

      try {
        const matcher = globSegmentToRegExp(seg);
        const entries = readdirSync(dir, { withFileTypes: true })
          .map((entry) => entry.name)
          .filter((name) => matcher.test(name))
          .sort((a, b) => a.localeCompare(b));
        for (const name of entries) {
          const full = join(dir, name);
          if (!isLast) {
            try {
              if (!statSync(full).isDirectory()) continue;
            } catch {
              continue;
            }
          }
          nextPaths.push(full);
        }
      } catch {
        // Ignore missing or unreadable Include directories
      }
    }

    currentDirs = nextPaths;
    if (currentDirs.length === 0) break;
  }

  return currentDirs;
}

function resolveIncludeFiles(
  rawPattern: string,
  sshDir: string,
  sshDirReal: string | null,
  homeDir: string,
): string[] {
  const trimmed = rawPattern.trim();
  if (!trimmed) return [];

  let expanded = trimmed;
  let isRelativeToSshDir = false;

  if (expanded === '~' || expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    const rest = expanded.slice(1).replace(/^[\\/]+/, '');
    expanded = rest ? join(homeDir, rest) : homeDir;
  } else if (!isAbsolutePattern(expanded)) {
    isRelativeToSshDir = true;
    // Reject obvious parent directory traversal before touching the filesystem
    const normalizedSegments = expanded.replace(/\\/g, '/').split('/');
    if (normalizedSegments.includes('..')) {
      return [];
    }
    expanded = resolve(sshDir, expanded);
    if (sshDirReal) {
      const lexicalRel = relative(resolve(sshDir), expanded);
      if (lexicalRel.startsWith('..') || isAbsolutePattern(lexicalRel)) {
        return [];
      }
    }
  }

  const matches = expandPathGlob(expanded);
  const safeFiles: string[] = [];
  for (const matchPath of matches) {
    try {
      const st = statSync(matchPath);
      if (!st.isFile()) continue;
      const realFile = realpathSync(matchPath);
      if (isRelativeToSshDir) {
        if (!sshDirReal || !isWithinDir(sshDirReal, realFile)) {
          continue;
        }
      }
      safeFiles.push(realFile);
    } catch {
      // Ignore missing, unreadable, or broken symlink Include targets
    }
  }
  return safeFiles;
}

function isNamedSshHostPattern(pattern: string): boolean {
  if (!pattern) return false;
  if (pattern.startsWith('!') || pattern.includes('*') || pattern.includes('?')) {
    return false;
  }
  try {
    validateSshTarget(pattern);
    return true;
  } catch {
    return false;
  }
}

function parseValidPortString(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < 1 || parsed > 65535) return undefined;
  return parsed;
}

export interface ParseSshConfigOptions {
  sshDir?: string;
  homeDir?: string;
  maxIncludeDepth?: number;
}

function parseFileRecursive(
  filePath: string,
  depth: number,
  maxDepth: number,
  sshDir: string,
  sshDirReal: string | null,
  homeDir: string,
  visitedRealPaths: Set<string>,
  candidates: Map<string, SshConfigHostCandidate>,
): void {
  if (depth > maxDepth) {
    return;
  }

  let realFile: string;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return;
    realFile = realpathSync(filePath);
  } catch {
    return;
  }

  if (visitedRealPaths.has(realFile)) {
    return;
  }
  visitedRealPaths.add(realFile);

  let content: string;
  try {
    content = readFileSync(realFile, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return;
  }

  let activeAliases: string[] = [];

  for (const line of content.split(/\r?\n/)) {
    const parsed = parseSshConfigLine(line);
    if (!parsed) continue;

    if (parsed.keyword === 'include') {
      if (depth >= maxDepth) {
        continue;
      }
      const patterns = tokenizeSshArgs(parsed.argsRaw);
      for (const pattern of patterns) {
        const includedFiles = resolveIncludeFiles(pattern, sshDir, sshDirReal, homeDir);
        for (const included of includedFiles) {
          parseFileRecursive(
            included,
            depth + 1,
            maxDepth,
            sshDir,
            sshDirReal,
            homeDir,
            visitedRealPaths,
            candidates,
          );
        }
      }
      continue;
    }

    if (parsed.keyword === 'match') {
      activeAliases = [];
      continue;
    }

    if (parsed.keyword === 'host') {
      const patterns = tokenizeSshArgs(parsed.argsRaw);
      const nextAliases: string[] = [];
      for (const pattern of patterns) {
        if (!isNamedSshHostPattern(pattern)) continue;
        if (!candidates.has(pattern)) {
          candidates.set(pattern, { alias: pattern });
        }
        nextAliases.push(pattern);
      }
      activeAliases = nextAliases;
      continue;
    }

    if (activeAliases.length === 0) {
      continue;
    }

    if (parsed.keyword === 'hostname') {
      const value = tokenizeSshArgs(parsed.argsRaw)[0];
      if (!value) continue;
      for (const alias of activeAliases) {
        const entry = candidates.get(alias);
        if (entry && !entry.hostName) {
          entry.hostName = value;
        }
      }
      continue;
    }

    if (parsed.keyword === 'user') {
      const value = tokenizeSshArgs(parsed.argsRaw)[0];
      if (!value) continue;
      for (const alias of activeAliases) {
        const entry = candidates.get(alias);
        if (entry && !entry.user) {
          entry.user = value;
        }
      }
      continue;
    }

    if (parsed.keyword === 'port') {
      const value = tokenizeSshArgs(parsed.argsRaw)[0];
      const port = value ? parseValidPortString(value) : undefined;
      if (port === undefined) continue;
      for (const alias of activeAliases) {
        const entry = candidates.get(alias);
        if (entry && entry.port === undefined) {
          entry.port = port;
        }
      }
    }
  }
}

export interface DiscoverSshHostsOptions extends ParseSshConfigOptions {
  configPath?: string;
}

/**
 * Discovers named `Host` entries from `~/.ssh/config` (and safely resolved `Include` files).
 */
export function discoverSshConfigHosts(
  options: DiscoverSshHostsOptions = {},
): SshConfigHostCandidate[] {
  const homeDir = options.homeDir ?? homedir();
  const sshDir = options.sshDir ?? getDefaultSshDir(homeDir);
  const configPath = options.configPath ?? join(sshDir, 'config');
  const maxDepth = options.maxIncludeDepth ?? MAX_SSH_INCLUDE_DEPTH;

  let sshDirReal: string | null = null;
  try {
    sshDirReal = realpathSync(sshDir);
  } catch {
    sshDirReal = null;
  }

  const visited = new Set<string>();
  const candidates = new Map<string, SshConfigHostCandidate>();
  parseFileRecursive(configPath, 0, maxDepth, sshDir, sshDirReal, homeDir, visited, candidates);
  return [...candidates.values()];
}

export interface DiscoverSshEnvironmentOptions extends DiscoverSshHostsOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  checkFile?: (candidatePath: string) => boolean;
}

export function discoverSshEnvironment(
  options: DiscoverSshEnvironmentOptions = {},
): SshDiscoveryResult {
  const homeDir = options.homeDir ?? homedir();
  const sshDir = options.sshDir ?? getDefaultSshDir(homeDir);
  const configPath = options.configPath ?? join(sshDir, 'config');
  const detection = detectOpenSshBinary({
    platform: options.platform,
    env: options.env,
    checkFile: options.checkFile,
  });
  const candidates = discoverSshConfigHosts({
    homeDir,
    sshDir,
    configPath,
    maxIncludeDepth: options.maxIncludeDepth,
  });

  return {
    sshAvailable: detection.available,
    ...(detection.path ? { sshPath: detection.path } : {}),
    configPath,
    candidates,
  };
}
