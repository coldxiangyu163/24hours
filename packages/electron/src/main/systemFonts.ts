import { execFile as execFileCb } from 'node:child_process';
import { readdir as readdirFs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileDefault = promisify(execFileCb);

const FONT_EXEC_TIMEOUT_MS = 5_000;
const FONT_EXEC_MAX_BUFFER = 4 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/g;
const FONT_FILE_EXTS = new Set(['.ttf', '.otf', '.ttc', '.otc', '.dfont']);

const WINDOWS_FONT_REG_KEYS = [
  'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
  'HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
] as const;

const WINDOWS_STYLE_SUFFIX_RE =
  /\s+(?:Extra\s*Light|Ultra\s*Light|Semi\s*Bold|Demi\s*Bold|Extra\s*Bold|Ultra\s*Bold|Semi\s*Condensed|Extra\s*Condensed|Ultra\s*Condensed|Semi\s*Expanded|Extra\s*Expanded|Ultra\s*Expanded|Regular|Normal|Roman|Book|Thin|Hairline|Light|Medium|Bold|Black|Heavy|Italic|Oblique|Slanted|Condensed|Narrow|Extended|Expanded|Variable|VF)$/i;

const FILENAME_STYLE_SUFFIX_RE =
  /[-_\s]+(?:ExtraLight|UltraLight|SemiBold|DemiBold|ExtraBold|UltraBold|BoldItalic|BoldOblique|Regular|Normal|Roman|Book|Thin|Hairline|Light|Medium|Bold|Black|Heavy|Italic|Oblique|Condensed|Narrow|Extended|Expanded|Variable|VF)$/i;

const DARWIN_JXA_SCRIPT =
  'ObjC.import("AppKit"); $.NSFontManager.sharedFontManager.availableFontFamilies.js.map(function(f){ return ObjC.unwrap(f); }).join("\\n");';

export type SystemFontExecRunner = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean },
) => Promise<{ stdout: string; stderr?: string }>;

export interface ListSystemFontsOptions {
  platform?: NodeJS.Platform;
  execFile?: SystemFontExecRunner;
  readdir?: (dirPath: string) => Promise<string[]>;
  homeDir?: string;
  bypassCache?: boolean;
  useCache?: boolean;
}

export function normalizeSystemFontList(rawNames: Iterable<string>): string[] {
  const seen = new Map<string, string>();
  for (const raw of rawNames) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.replace(CONTROL_CHAR_RE, '').replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.startsWith('.')) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, cleaned);
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

function splitUnescapedCommas(line: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '\\' && i + 1 < line.length) {
      current += line[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === ',') {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

export function parseLinuxFcListOutput(stdout: string): string[] {
  const names: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    for (const alias of splitUnescapedCommas(trimmed)) {
      const cleaned = alias.trim();
      if (cleaned) names.push(cleaned);
    }
  }
  return normalizeSystemFontList(names);
}

export function parseDarwinFontOutput(stdout: string): string[] {
  const names: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) names.push(trimmed);
  }
  return normalizeSystemFontList(names);
}

export function parseFontFileNames(fileNames: Iterable<string>): string[] {
  const names: string[] = [];
  for (const fileName of fileNames) {
    const ext = extname(fileName).toLowerCase();
    if (!FONT_FILE_EXTS.has(ext)) continue;
    let base = fileName.slice(0, -ext.length).trim();
    let prev = '';
    while (base && base !== prev) {
      prev = base;
      const stripped = base.replace(FILENAME_STYLE_SUFFIX_RE, '').trim();
      if (stripped) base = stripped;
    }
    base = base.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (base) names.push(base);
  }
  return normalizeSystemFontList(names);
}

function stripWindowsStyleSuffixes(name: string): string {
  let current = name.trim();
  let prev = '';
  while (current && current !== prev) {
    prev = current;
    const stripped = current.replace(WINDOWS_STYLE_SUFFIX_RE, '').trim();
    if (stripped) {
      current = stripped;
    }
  }
  return current;
}

export function parseWindowsRegFontsOutput(stdout: string): string[] {
  const names: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*(.+?)\s+REG_(?:SZ|EXPAND_SZ)\s+/i);
    if (!match) continue;
    let valueName = match[1]!.trim();
    if (!valueName) continue;
    // Strip trailing format markers like "(TrueType)", "(OpenType)", "(All res)"
    valueName = valueName.replace(/(?:\s*\([^)]*\))+\s*$/g, '').trim();
    if (!valueName) continue;
    // Split TTC collections joined by "&"
    for (const part of valueName.split(/\s*&\s*/)) {
      const normalized = stripWindowsStyleSuffixes(part);
      if (normalized) names.push(normalized);
    }
  }
  return normalizeSystemFontList(names);
}

async function discoverLinuxFonts(execFile: SystemFontExecRunner): Promise<string[]> {
  try {
    const { stdout } = await execFile('fc-list', [':', 'family'], {
      timeout: FONT_EXEC_TIMEOUT_MS,
      maxBuffer: FONT_EXEC_MAX_BUFFER,
      windowsHide: true,
    });
    return parseLinuxFcListOutput(stdout);
  } catch {
    return [];
  }
}

async function discoverDarwinFonts(
  execFile: SystemFontExecRunner,
  readdir: (dirPath: string) => Promise<string[]>,
  homeDir: string,
): Promise<string[]> {
  try {
    const { stdout } = await execFile('osascript', ['-l', 'JavaScript', '-e', DARWIN_JXA_SCRIPT], {
      timeout: FONT_EXEC_TIMEOUT_MS,
      maxBuffer: FONT_EXEC_MAX_BUFFER,
      windowsHide: true,
    });
    const parsed = parseDarwinFontOutput(stdout);
    if (parsed.length > 0) return parsed;
  } catch {
    // Fall back to font directory scan when osascript is unavailable
  }

  const dirs = [
    '/System/Library/Fonts',
    '/System/Library/Fonts/Supplemental',
    '/Library/Fonts',
    join(homeDir, 'Library', 'Fonts'),
  ];
  const entries = await Promise.all(
    dirs.map((dir) => readdir(dir).catch(() => [] as string[])),
  );
  return parseFontFileNames(entries.flat());
}

async function discoverWindowsFonts(execFile: SystemFontExecRunner): Promise<string[]> {
  const results = await Promise.allSettled(
    WINDOWS_FONT_REG_KEYS.map((key) =>
      execFile('reg.exe', ['query', key], {
        timeout: FONT_EXEC_TIMEOUT_MS,
        maxBuffer: FONT_EXEC_MAX_BUFFER,
        windowsHide: true,
      }),
    ),
  );
  const combined = results
    .filter(
      (res): res is PromiseFulfilledResult<{ stdout: string; stderr?: string }> =>
        res.status === 'fulfilled' && typeof res.value?.stdout === 'string',
    )
    .map((res) => res.value.stdout)
    .join('\n');
  return parseWindowsRegFontsOutput(combined);
}

const defaultExecRunner: SystemFontExecRunner = async (file, args, options) => {
  const res = await execFileDefault(file, [...args], {
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    windowsHide: options.windowsHide,
    encoding: 'utf8',
  });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
};

const defaultReaddir = async (dirPath: string): Promise<string[]> => {
  const entries = await readdirFs(dirPath);
  return entries.map((entry) => String(entry));
};

let cachedFonts: string[] | null = null;
let inflightScan: Promise<string[]> | null = null;

export function clearSystemFontCache(): void {
  cachedFonts = null;
  inflightScan = null;
}

export async function listSystemFonts(options: ListSystemFontsOptions = {}): Promise<string[]> {
  const defaultCacheable =
    options.platform === undefined &&
    options.execFile === undefined &&
    options.readdir === undefined &&
    options.homeDir === undefined;
  const useCache = !options.bypassCache && (options.useCache ?? defaultCacheable);

  if (useCache && cachedFonts !== null) {
    return [...cachedFonts];
  }
  if (useCache && inflightScan !== null) {
    return (await inflightScan).slice();
  }

  const platform = options.platform ?? process.platform;
  const execFile = options.execFile ?? defaultExecRunner;
  const readdir = options.readdir ?? defaultReaddir;
  const homeDir = options.homeDir ?? homedir();

  const scanPromise = (async (): Promise<string[]> => {
    try {
      if (platform === 'linux') {
        return await discoverLinuxFonts(execFile);
      }
      if (platform === 'darwin') {
        return await discoverDarwinFonts(execFile, readdir, homeDir);
      }
      if (platform === 'win32') {
        return await discoverWindowsFonts(execFile);
      }
      return [];
    } catch {
      return [];
    }
  })();

  if (!useCache) {
    return scanPromise;
  }

  inflightScan = scanPromise;
  try {
    const result = await scanPromise;
    if (result.length > 0) {
      cachedFonts = result;
    }
    return [...result];
  } finally {
    if (inflightScan === scanPromise) {
      inflightScan = null;
    }
  }
}
