import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS, type TwentyFourHoursBridge } from '../src/shared/ipc.js';
import {
  clearSystemFontCache,
  listSystemFonts,
  normalizeSystemFontList,
  parseDarwinFontOutput,
  parseFontFileNames,
  parseLinuxFcListOutput,
  parseWindowsRegFontsOutput,
  type SystemFontExecRunner,
} from '../src/main/systemFonts.js';

const { exposedBridges, invokeMock } = vi.hoisted(() => ({
  exposedBridges: new Map<string, unknown>(),
  invokeMock: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: vi.fn((key: string, api: unknown) => {
      exposedBridges.set(key, api);
    }),
  },
  ipcRenderer: {
    invoke: invokeMock,
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  webUtils: {
    getPathForFile: vi.fn(() => ''),
  },
}));

import '../src/preload/index.js';

describe('systemFonts three-platform discovery & IPC exposure', () => {
  beforeEach(() => {
    clearSystemFontCache();
    invokeMock.mockReset();
  });

  afterEach(() => {
    clearSystemFontCache();
    vi.restoreAllMocks();
  });

  it('parses Linux fc-list output with comma aliases, escaped commas, hidden dot fonts, and deduplication', () => {
    const raw = [
      'JetBrains Mono,JetBrains Mono NL',
      'Noto Sans CJK SC,思源黑体 CN',
      'Font\\, With Comma',
      '.AppleSystemUIFont',
      'fira code',
      'Fira Code',
      '  ',
      'IBM Plex\x00 Sans',
    ].join('\n');

    expect(parseLinuxFcListOutput(raw)).toEqual([
      'fira code',
      'Font, With Comma',
      'IBM Plex Sans',
      'JetBrains Mono',
      'JetBrains Mono NL',
      'Noto Sans CJK SC',
      '思源黑体 CN',
    ]);
  });

  it('discovers Linux fonts via fc-list : family and gracefully returns [] when fc-list fails', async () => {
    const execFile = vi.fn<SystemFontExecRunner>(async (file, args, options) => {
      expect(file).toBe('fc-list');
      expect(args).toEqual([':', 'family']);
      expect(options.windowsHide).toBe(true);
      return { stdout: 'Ubuntu Mono\nDejaVu Sans Mono\nUbuntu Mono\n' };
    });

    const fonts = await listSystemFonts({ platform: 'linux', execFile });
    expect(fonts).toEqual(['DejaVu Sans Mono', 'Ubuntu Mono']);

    const failingExec = vi.fn<SystemFontExecRunner>(async () => {
      throw new Error('ENOENT fc-list');
    });
    expect(await listSystemFonts({ platform: 'linux', execFile: failingExec })).toEqual([]);
  });

  it('discovers macOS fonts via osascript JXA and falls back to font directory scan when osascript fails', async () => {
    const jxaExec = vi.fn<SystemFontExecRunner>(async (file, args) => {
      expect(file).toBe('osascript');
      expect(args[0]).toBe('-l');
      expect(args[1]).toBe('JavaScript');
      return {
        stdout: 'SF Pro Text\n.SF NS Mono\nPingFang SC\nMenlo\npingfang sc\n',
      };
    });

    const fromJxa = await listSystemFonts({
      platform: 'darwin',
      execFile: jxaExec,
      homeDir: '/home/host',
    });
    expect(fromJxa).toEqual(['Menlo', 'PingFang SC', 'SF Pro Text']);

    const failingExec = vi.fn<SystemFontExecRunner>(async () => {
      throw new Error('osascript unavailable');
    });
    const expectedUserFontDir = join('/home/host', 'Library', 'Fonts');
    const scannedDirs: string[] = [];
    const fakeReaddir = vi.fn(async (dirPath: string) => {
      scannedDirs.push(dirPath);
      if (dirPath === '/System/Library/Fonts') {
        return ['Menlo.ttc', 'PingFang.ttc', '.LastResort.otf'];
      }
      if (dirPath === expectedUserFontDir) {
        return ['FiraCode-Regular.ttf', 'FiraCode-BoldItalic.ttf', 'MapleMono_SemiBold.otf', 'README.md'];
      }
      throw new Error('ENOENT');
    });

    const fromFallback = await listSystemFonts({
      platform: 'darwin',
      execFile: failingExec,
      readdir: fakeReaddir,
      homeDir: '/home/host',
    });

    expect(scannedDirs).toContain('/System/Library/Fonts');
    expect(scannedDirs).toContain(expectedUserFontDir);
    expect(fromFallback).toEqual(['FiraCode', 'MapleMono', 'Menlo', 'PingFang']);
  });

  it('parses Windows HKLM + HKCU registry fonts with (TrueType)/(OpenType), & TTC splits, and style suffix stripping', async () => {
    const hklmOut = [
      '',
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
      '    Consolas (TrueType)    REG_SZ    consola.ttf',
      '    Consolas Bold Italic (TrueType)    REG_SZ    consolaz.ttf',
      '    Microsoft YaHei & Microsoft YaHei UI (TrueType)    REG_SZ    msyh.ttc',
      '    Microsoft YaHei Bold & Microsoft YaHei UI Bold (TrueType)    REG_SZ    msyhbd.ttc',
      '    Segoe UI Variable (TrueType)    REG_SZ    SegUIVar.ttf',
      '    Cascadia Mono SemiBold (OpenType)    REG_SZ    CascadiaMono.ttf',
    ].join('\r\n');

    const hkcuOut = [
      'HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
      '    Maple Mono NF Regular (TrueType)    REG_SZ    C:\\Users\\host\\AppData\\Local\\Microsoft\\Windows\\Fonts\\MapleMono.ttf',
    ].join('\r\n');

    const seenKeys: string[] = [];
    const execFile = vi.fn<SystemFontExecRunner>(async (file, args, options) => {
      expect(file).toBe('reg.exe');
      expect(args[0]).toBe('query');
      expect(options.windowsHide).toBe(true);
      seenKeys.push(args[1]!);
      if (args[1]!.startsWith('HKLM\\')) return { stdout: hklmOut };
      if (args[1]!.startsWith('HKCU\\')) return { stdout: hkcuOut };
      throw new Error('unexpected key');
    });

    const fonts = await listSystemFonts({ platform: 'win32', execFile });
    expect(seenKeys).toEqual([
      'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
      'HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
    ]);
    expect(fonts).toEqual([
      'Cascadia Mono',
      'Consolas',
      'Maple Mono NF',
      'Microsoft YaHei',
      'Microsoft YaHei UI',
      'Segoe UI',
    ]);

    // Still returns HKLM results even if HKCU key does not exist
    const partialExec = vi.fn<SystemFontExecRunner>(async (_file, args) => {
      if (args[1]!.startsWith('HKLM\\')) return { stdout: hklmOut };
      throw new Error('ERROR: The system was unable to find the specified registry key');
    });
    const partialFonts = await listSystemFonts({ platform: 'win32', execFile: partialExec });
    expect(partialFonts).toContain('Consolas');
    expect(partialFonts).toContain('Microsoft YaHei');
  });

  it('normalizes edge cases in helper parsers and returns defensive clones from default cache', async () => {
    expect(normalizeSystemFontList(['  Geist  ', '.Hidden', '', 'geist'])).toEqual(['Geist']);
    expect(parseDarwinFontOutput('Helvetica Neue\n\n.SF NS\nArial\n')).toEqual([
      'Arial',
      'Helvetica Neue',
    ]);
    expect(parseFontFileNames(['JetBrainsMono-Variable.ttf', 'notes.txt'])).toEqual([
      'JetBrainsMono',
    ]);
    expect(parseWindowsRegFontsOutput('invalid line\n')).toEqual([]);

    const first = await listSystemFonts();
    first.push('Mutated Font Name');
    const second = await listSystemFonts();
    expect(second).not.toContain('Mutated Font Name');
  });

  it('does not cache empty results after a transient discovery failure and caches once recovered', async () => {
    let attempt = 0;
    const flakyExec = vi.fn<SystemFontExecRunner>(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('transient fc-list timeout');
      }
      return { stdout: 'Fira Code\nJetBrains Mono\n' };
    });

    // First scan fails transiently -> returns [] without poisoning cache
    const first = await listSystemFonts({ platform: 'linux', execFile: flakyExec, useCache: true });
    expect(first).toEqual([]);
    expect(flakyExec).toHaveBeenCalledTimes(1);

    // Second scan retries, recovers font list, and populates cache
    const second = await listSystemFonts({ platform: 'linux', execFile: flakyExec, useCache: true });
    expect(second).toEqual(['Fira Code', 'JetBrains Mono']);
    expect(flakyExec).toHaveBeenCalledTimes(2);

    // Third scan hits cache without invoking execFile again and returns a defensive clone
    second.push('Injected Mutation');
    const third = await listSystemFonts({ platform: 'linux', execFile: flakyExec, useCache: true });
    expect(third).toEqual(['Fira Code', 'JetBrains Mono']);
    expect(flakyExec).toHaveBeenCalledTimes(2);
  });

  it('exposes listSystemFonts on preload bridge forwarding to IPC_CHANNELS.FONTS_LIST', async () => {
    const bridge = exposedBridges.get('twentyFourHours') as TwentyFourHoursBridge;
    expect(bridge).toBeDefined();
    expect(typeof bridge.listSystemFonts).toBe('function');

    invokeMock.mockResolvedValueOnce(['Fira Code', 'Geist', 'JetBrains Mono']);
    const result = await bridge.listSystemFonts!();
    expect(invokeMock).toHaveBeenCalledWith(IPC_CHANNELS.FONTS_LIST);
    expect(result).toEqual(['Fira Code', 'Geist', 'JetBrains Mono']);
  });
});
