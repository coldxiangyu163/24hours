import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  createFromPathMock,
  createFromBufferMock,
  resizeMock,
  setTemplateImageMock,
  dockSetIconMock,
  commandLineSwitches,
  nativeThemeState,
  createdTrays,
  createdMenus,
} = vi.hoisted(() => ({
  createFromPathMock: vi.fn(),
  createFromBufferMock: vi.fn(),
  resizeMock: vi.fn(),
  setTemplateImageMock: vi.fn(),
  dockSetIconMock: vi.fn(),
  commandLineSwitches: new Map<string, string>(),
  nativeThemeState: {
    shouldUseDarkColors: true,
    shouldUseDarkColorsForSystemIntegratedUI: true as boolean | undefined,
    listeners: new Set<() => void>(),
  },
  createdTrays: [] as Array<{
    setImage: ReturnType<typeof vi.fn>;
    setToolTip: ReturnType<typeof vi.fn>;
    setContextMenu: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    isDestroyed: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }>,
  createdMenus: [] as Array<{
    template: unknown;
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
    listeners: Set<() => void>;
    emitMenuWillShow: () => void;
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
    getAppPath: vi.fn(() => process.cwd()),
    dock: {
      setIcon: dockSetIconMock,
    },
  },
  BrowserWindow: vi.fn(),
  Menu: {
    buildFromTemplate: vi.fn((template) => {
      const listeners = new Set<() => void>();
      const menu = {
        template,
        listeners,
        on: vi.fn((event: string, listener: () => void) => {
          if (event === 'menu-will-show') listeners.add(listener);
        }),
        off: vi.fn((event: string, listener: () => void) => {
          if (event === 'menu-will-show') listeners.delete(listener);
        }),
        emitMenuWillShow: () => {
          for (const fn of [...listeners]) fn();
        },
      };
      createdMenus.push(menu);
      return menu;
    }),
  },
  nativeImage: {
    createFromPath: createFromPathMock,
    createFromBuffer: createFromBufferMock,
  },
  nativeTheme: {
    get shouldUseDarkColors() {
      return nativeThemeState.shouldUseDarkColors;
    },
    get shouldUseDarkColorsForSystemIntegratedUI() {
      return nativeThemeState.shouldUseDarkColorsForSystemIntegratedUI;
    },
    on: vi.fn((event: string, listener: () => void) => {
      if (event === 'updated') nativeThemeState.listeners.add(listener);
    }),
    off: vi.fn((event: string, listener: () => void) => {
      if (event === 'updated') nativeThemeState.listeners.delete(listener);
    }),
    removeListener: vi.fn((event: string, listener: () => void) => {
      if (event === 'updated') nativeThemeState.listeners.delete(listener);
    }),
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
  WINDOWS_WM_SETTINGCHANGE,
  applyMacDockIcon,
  createAppTray,
  createFallbackTrayIconImage,
  createFallbackTrayIconPngBuffer,
  createTrayIconImage,
  loadAppIconImage,
  parseWindowsSystemUsesLightTheme,
  queryWindowsSystemTaskbarIsDark,
  resolveAppIconPath,
  resolveTrayIconPath,
  resolveTrayIconTone,
  resolveWindowsRegExePath,
  type TrayBindableWindow,
  type TrayIconTone,
} from '../src/main/tray.js';

interface DecodedPng {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  pixels: Buffer;
}

function decodeRgbaPng(buf: Buffer): DecodedPng {
  const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  expect(buf.subarray(0, 8).equals(pngSig)).toBe(true);

  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idats: Buffer[] = [];

  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === 'IDAT') {
      idats.push(data);
    }
    pos += 12 + len;
  }

  expect(bitDepth).toBe(8);
  expect(colorType).toBe(6);

  const raw = inflateSync(Buffer.concat(idats));
  const stride = width * 4;
  const pixels = Buffer.alloc(width * height * 4);

  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    const rowOff = y * (stride + 1) + 1;
    const outOff = y * stride;
    for (let i = 0; i < stride; i += 1) {
      const x = raw[rowOff + i]!;
      const a = i >= 4 ? pixels[outOff + i - 4]! : 0;
      const b = y > 0 ? pixels[outOff - stride + i]! : 0;
      const c = i >= 4 && y > 0 ? pixels[outOff - stride + i - 4]! : 0;
      let val = x;
      if (filter === 1) {
        val = (x + a) & 0xff;
      } else if (filter === 2) {
        val = (x + b) & 0xff;
      } else if (filter === 3) {
        val = (x + ((a + b) >> 1)) & 0xff;
      } else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (x + pr) & 0xff;
      }
      pixels[outOff + i] = val;
    }
  }

  return { width, height, bitDepth, colorType, pixels };
}

function pixelAt(png: DecodedPng, x: number, y: number): [number, number, number, number] {
  const off = (y * png.width + x) * 4;
  return [
    png.pixels[off]!,
    png.pixels[off + 1]!,
    png.pixels[off + 2]!,
    png.pixels[off + 3]!,
  ];
}

interface ParsedIcoFrame {
  width: number;
  height: number;
  planes: number;
  bitCount: number;
  png: DecodedPng;
}

function parsePngIco(buf: Buffer): ParsedIcoFrame[] {
  expect(buf.length).toBeGreaterThanOrEqual(6);
  expect(buf.readUInt16LE(0)).toBe(0);
  expect(buf.readUInt16LE(2)).toBe(1);
  const count = buf.readUInt16LE(4);
  expect(count).toBeGreaterThan(0);

  const frames: ParsedIcoFrame[] = [];
  for (let i = 0; i < count; i += 1) {
    const off = 6 + i * 16;
    const width = buf[off]! === 0 ? 256 : buf[off]!;
    const height = buf[off + 1]! === 0 ? 256 : buf[off + 1]!;
    const planes = buf.readUInt16LE(off + 4);
    const bitCount = buf.readUInt16LE(off + 6);
    const bytesInRes = buf.readUInt32LE(off + 8);
    const imageOffset = buf.readUInt32LE(off + 12);
    const payload = buf.subarray(imageOffset, imageOffset + bytesInRes);
    const png = decodeRgbaPng(payload);
    expect(png.width).toBe(width);
    expect(png.height).toBe(height);
    frames.push({ width, height, planes, bitCount, png });
  }
  return frames;
}

function measureAlphaBbox(
  png: DecodedPng,
  minAlpha = 1,
): { minX: number; maxX: number; minY: number; maxY: number; width: number; height: number } {
  let minX = png.width;
  let minY = png.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < png.height; y += 1) {
    for (let x = 0; x < png.width; x += 1) {
      if (pixelAt(png, x, y)[3] >= minAlpha) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    width: maxX >= minX ? maxX - minX + 1 : 0,
    height: maxY >= minY ? maxY - minY + 1 : 0,
  };
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const electronMainDir = join(repoRoot, 'packages', 'electron', 'out', 'main');

describe('24hours Night Watch brand icon assets & Electron icon loading', () => {
  beforeEach(() => {
    commandLineSwitches.clear();
    createFromPathMock.mockReset();
    createFromBufferMock.mockReset();
    resizeMock.mockReset();
    setTemplateImageMock.mockReset();
    dockSetIconMock.mockReset();
    createdTrays.length = 0;
    createdMenus.length = 0;
    nativeThemeState.shouldUseDarkColors = true;
    nativeThemeState.shouldUseDarkColorsForSystemIntegratedUI = true;
    nativeThemeState.listeners.clear();

    const resizedMock = {
      isEmpty: () => false,
      setTemplateImage: setTemplateImageMock,
    };
    resizeMock.mockReturnValue(resizedMock);
    createFromPathMock.mockImplementation((filePath: string) => ({
      filePath,
      isEmpty: () => false,
      resize: resizeMock,
      setTemplateImage: setTemplateImageMock,
    }));
    createFromBufferMock.mockImplementation((buf: Buffer) => ({
      buf,
      isEmpty: () => false,
      resize: resizeMock,
      setTemplateImage: setTemplateImageMock,
    }));
  });

  it('ships build/icon.png as a 512x512 RGBA macOS-padded Night Watch PNG with soft pearl-gray squircle and dark silhouette', () => {
    const pngBuf = readFileSync(join(repoRoot, 'build', 'icon.png'));
    const decoded = decodeRgbaPng(pngBuf);

    expect(decoded.width).toBe(512);
    expect(decoded.height).toBe(512);

    // Corners and outer macOS Dock grid safe-zone margins are transparent
    for (const [cx, cy] of [
      [0, 0],
      [511, 0],
      [0, 511],
      [511, 511],
      [20, 256],
      [256, 20],
      [491, 256],
      [256, 491],
    ] as const) {
      expect(pixelAt(decoded, cx, cy)[3]).toBe(0);
    }

    // Centered 408x408 squircle perimeter sits in soft non-white ChatGPT pearl-gray range
    for (const [lx, ly] of [
      [256, 80],
      [80, 256],
      [430, 256],
      [256, 430],
    ] as const) {
      const [r, g, b, a] = pixelAt(decoded, lx, ly);
      expect(a).toBeGreaterThanOrEqual(250);
      expect(r).toBeGreaterThanOrEqual(232);
      expect(r).toBeLessThanOrEqual(250);
      expect(g).toBeGreaterThanOrEqual(232);
      expect(g).toBeLessThanOrEqual(250);
      expect(b).toBeGreaterThanOrEqual(232);
      expect(b).toBeLessThanOrEqual(250);
      expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThanOrEqual(6);
    }

    // Near-black Night Watch head, chin, and left-eye pupil inside 408x408 squircle
    for (const [bx, by] of [
      [256, 200],
      [256, 386],
      [207, 268],
    ] as const) {
      const [r, g, b, a] = pixelAt(decoded, bx, by);
      expect(a).toBeGreaterThanOrEqual(250);
      expect(r).toBeLessThan(25);
      expect(g).toBeLessThan(25);
      expect(b).toBeLessThan(25);
    }

    // Transparent cutouts reveal pearl-gray gradient behind left eye sclera, horizontal wink bar, and beak (never pure white)
    for (const [wx, wy] of [
      [166, 270], // left eye sclera
      [320, 286], // right wink bar
      [258, 328], // beak
    ] as const) {
      const [r, g, b, a] = pixelAt(decoded, wx, wy);
      expect(a).toBeGreaterThanOrEqual(250);
      expect(r).toBeGreaterThanOrEqual(232);
      expect(r).toBeLessThanOrEqual(250);
      expect(g).toBeGreaterThanOrEqual(232);
      expect(g).toBeLessThanOrEqual(250);
      expect(b).toBeGreaterThanOrEqual(232);
      expect(b).toBeLessThanOrEqual(250);
    }

    // Zero legacy emerald green pixels anywhere in the PNG
    let emeraldCount = 0;
    for (let i = 0; i < decoded.pixels.length; i += 4) {
      const r = decoded.pixels[i]!;
      const g = decoded.pixels[i + 1]!;
      const b = decoded.pixels[i + 2]!;
      const a = decoded.pixels[i + 3]!;
      if (a > 128 && g > 140 && g - r > 40) {
        emeraldCount += 1;
      }
    }
    expect(emeraldCount).toBe(0);
  });

  it('keeps build/icon.svg and packages/renderer/public/favicon.svg synchronized as pure-path pearl-gray Night Watch SVGs', () => {
    const buildSvg = readFileSync(join(repoRoot, 'build', 'icon.svg'), 'utf8');
    const rendererFavicon = readFileSync(
      join(repoRoot, 'packages', 'renderer', 'public', 'favicon.svg'),
      'utf8',
    );

    expect(buildSvg).toBe(rendererFavicon);
    expect(buildSvg).toContain('viewBox="0 0 512 512"');
    expect(buildSvg).toContain('id="night-watch-bg"');
    expect(buildSvg).toContain('#f8f8f9');
    expect(buildSvg).toContain('#f3f3f4');
    expect(buildSvg).toContain('#ededef');
    expect(buildSvg).toContain('#0f0f0f');
    expect(buildSvg).toContain('<rect ');
    expect(buildSvg).toContain('<ellipse ');
    expect(buildSvg).toContain('<circle ');
    expect(buildSvg).toContain('<path ');

    // Pure vector: no embedded raster or legacy green 24h branding or personal paths
    expect(buildSvg).not.toMatch(/data:image\/|<image\b/i);
    expect(buildSvg).not.toMatch(/#10b981|#34d399|#071713|#0d382c/i);
    expect(buildSvg).not.toMatch(/\/Users\/|\/home\/|C:\\/i);
  });

  it('keeps electron-builder.yml aligned on platform app icons (icon.png / icon-win.ico) and extraResources tray PNG + ICO assets', () => {
    const builderYaml = readFileSync(join(repoRoot, 'electron-builder.yml'), 'utf8');
    expect(builderYaml).toContain("      - 'icon.png'");
    expect(builderYaml).toContain("      - 'icon-win.ico'");
    expect(builderYaml).toContain("      - 'icon.svg'");
    expect(builderYaml).toContain("      - 'tray-icon-Template.png'");
    expect(builderYaml).toContain("      - 'tray-icon-Template@2x.png'");
    expect(builderYaml).toContain("      - 'tray-icon-light.png'");
    expect(builderYaml).toContain("      - 'tray-icon-dark.png'");
    expect(builderYaml).toContain("      - 'tray-icon-light.ico'");
    expect(builderYaml).toContain("      - 'tray-icon-dark.ico'");
    expect(builderYaml.match(/^\s*icon:\s*build\/icon\.png$/gm)).toHaveLength(2);
    expect(builderYaml.match(/^\s*icon:\s*build\/icon-win\.ico$/gm)).toHaveLength(1);
  });

  it('ships borderless monochrome Night Watch tray PNGs for macOS template and tightened Linux/Windows light & dark bars', () => {
    const cases: ReadonlyArray<{
      filename: string;
      size: number;
      rgb: readonly [number, number, number];
      tightened: boolean;
    }> = [
      { filename: 'tray-icon-Template.png', size: 18, rgb: [0, 0, 0], tightened: false },
      { filename: 'tray-icon-Template@2x.png', size: 36, rgb: [0, 0, 0], tightened: false },
      { filename: 'tray-icon-light.png', size: 32, rgb: [243, 243, 244], tightened: true },
      { filename: 'tray-icon-dark.png', size: 32, rgb: [15, 15, 15], tightened: true },
    ];

    for (const { filename, size, rgb, tightened } of cases) {
      const decoded = decodeRgbaPng(readFileSync(join(repoRoot, 'build', filename)));
      expect(decoded.width).toBe(size);
      expect(decoded.height).toBe(size);

      // Entire 1px outer perimeter is transparent (zero outer box or squircle plate)
      for (let i = 0; i < size; i += 1) {
        expect(pixelAt(decoded, i, 0)[3]).toBe(0);
        expect(pixelAt(decoded, i, size - 1)[3]).toBe(0);
        expect(pixelAt(decoded, 0, i)[3]).toBe(0);
        expect(pixelAt(decoded, size - 1, i)[3]).toBe(0);
      }

      // Single-color purity + smooth anti-aliased alpha edges, zero foreign/squircle colors
      let opaqueCount = 0;
      let antiAliasedCount = 0;
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          const [r, g, b, a] = pixelAt(decoded, x, y);
          if (a === 0) {
            expect([r, g, b]).toEqual([0, 0, 0]);
          } else {
            expect([r, g, b]).toEqual(rgb);
            if (a === 255) opaqueCount += 1;
            else antiAliasedCount += 1;
          }
        }
      }
      expect(opaqueCount).toBeGreaterThan(20);
      expect(antiAliasedCount).toBeGreaterThan(20);

      if (tightened) {
        // Tightened 32x32 PNG fills ~93.8% width (30px) with 1px transparent outer border
        const bbox = measureAlphaBbox(decoded, 1);
        expect(bbox.width / size).toBeGreaterThanOrEqual(0.9);
      }

      // Silhouette points mapped from night-watch.svg (full 64x64 for macOS Template, tightened viewBox for 32px light/dark)
      const vbSize = tightened ? 50.28 / 0.925 : 64;
      const vbX = tightened ? 32 - vbSize / 2 : 0;
      const vbY = tightened ? 33.25 - vbSize / 2 : 0;
      const mapX = (v: number) => Math.round(((v - vbX) / vbSize) * size - 0.5);
      const mapY = (v: number) => Math.round(((v - vbY) / vbSize) * size - 0.5);
      // Solid crown, chin, and left-eye pupil
      expect(pixelAt(decoded, mapX(32), mapY(26))[3]).toBeGreaterThanOrEqual(240);
      expect(pixelAt(decoded, mapX(32), mapY(52))[3]).toBeGreaterThanOrEqual(240);
      expect(pixelAt(decoded, mapX(24.3), mapY(35.1))[3]).toBeGreaterThanOrEqual(200);
      // Transparent cutouts: left-eye sclera, right horizontal wink bar, and beak
      expect(pixelAt(decoded, mapX(18.2), mapY(35.5))[3]).toBeLessThanOrEqual(16);
      expect(pixelAt(decoded, mapX(42), mapY(38))[3]).toBeLessThanOrEqual(40);
      expect(pixelAt(decoded, mapX(32.3), mapY(44.8))[3]).toBeLessThanOrEqual(110);
    }
  });

  it('ships multi-DPI borderless tray .ico files (16/20/24/32/48px, >=90% width) and full-bleed Windows app icon-win.ico', () => {
    const trayIcoCases: ReadonlyArray<{ filename: string; rgb: readonly [number, number, number] }> = [
      { filename: 'tray-icon-light.ico', rgb: [243, 243, 244] },
      { filename: 'tray-icon-dark.ico', rgb: [15, 15, 15] },
    ];

    for (const { filename, rgb } of trayIcoCases) {
      const frames = parsePngIco(readFileSync(join(repoRoot, 'build', filename)));
      expect(frames.map((f) => f.width)).toEqual([16, 20, 24, 32, 48]);

      for (const frame of frames) {
        expect(frame.planes).toBe(1);
        expect(frame.bitCount).toBe(32);

        // Pure single-color borderless silhouette (zero box frame or foreign RGB)
        for (let y = 0; y < frame.height; y += 1) {
          for (let x = 0; x < frame.width; x += 1) {
            const [r, g, b, a] = pixelAt(frame.png, x, y);
            if (a === 0) {
              expect([r, g, b]).toEqual([0, 0, 0]);
            } else {
              expect([r, g, b]).toEqual(rgb);
            }
          }
        }

        // Full-bleed horizontal coverage >= 90% across every Windows DPI frame
        const bbox = measureAlphaBbox(frame.png, 1);
        expect(bbox.width / frame.width).toBeGreaterThanOrEqual(0.9);
        // Bottom corners remain transparent (borderless owl silhouette, never a rounded box)
        expect(pixelAt(frame.png, 0, frame.height - 1)[3]).toBe(0);
        expect(pixelAt(frame.png, frame.width - 1, frame.height - 1)[3]).toBe(0);
      }
    }

    // Windows taskbar app icon-win.ico removes macOS 10% outer padding (~94-96% full-bleed squircle)
    const appFrames = parsePngIco(readFileSync(join(repoRoot, 'build', 'icon-win.ico')));
    expect(appFrames.map((f) => f.width)).toEqual([16, 24, 32, 48, 64, 128, 256]);
    for (const frame of appFrames) {
      expect(frame.planes).toBe(1);
      expect(frame.bitCount).toBe(32);
      // Rounded-square corners stay transparent
      expect(pixelAt(frame.png, 0, 0)[3]).toBe(0);
      expect(pixelAt(frame.png, frame.width - 1, 0)[3]).toBe(0);
      expect(pixelAt(frame.png, 0, frame.height - 1)[3]).toBe(0);
      expect(pixelAt(frame.png, frame.width - 1, frame.height - 1)[3]).toBe(0);
      // Opaque squircle fills >= 90% width/height (Windows full-bleed proportion vs macOS 80%)
      const opaqueBbox = measureAlphaBbox(frame.png, 128);
      expect(opaqueBbox.width / frame.width).toBeGreaterThanOrEqual(0.9);
      expect(opaqueBbox.height / frame.height).toBeGreaterThanOrEqual(0.9);
    }
  });

  it('builds a borderless 16x16 Night Watch fallback tray PNG for template, light, and dark tones', () => {
    const toneRgb: Readonly<Record<TrayIconTone, readonly [number, number, number]>> = {
      template: [0, 0, 0],
      light: [243, 243, 244],
      dark: [15, 15, 15],
    };

    for (const tone of ['template', 'light', 'dark'] as const) {
      const pngBuf = createFallbackTrayIconPngBuffer(tone);
      const decoded = decodeRgbaPng(pngBuf);
      expect(decoded.width).toBe(16);
      expect(decoded.height).toBe(16);

      // Outer perimeter and top/bottom margins are completely transparent (zero squircle background)
      for (let i = 0; i < 16; i += 1) {
        expect(pixelAt(decoded, i, 0)).toEqual([0, 0, 0, 0]);
        expect(pixelAt(decoded, i, 1)).toEqual([0, 0, 0, 0]);
        expect(pixelAt(decoded, i, 15)).toEqual([0, 0, 0, 0]);
        expect(pixelAt(decoded, 0, i)).toEqual([0, 0, 0, 0]);
        expect(pixelAt(decoded, 15, i)).toEqual([0, 0, 0, 0]);
      }

      // Transparent cutouts for left-eye sclera, right wink bar, and beak
      for (const [tx, ty] of [
        [4, 7],
        [6, 8],
        [9, 9],
        [10, 9],
        [11, 9],
        [7, 11],
        [8, 11],
      ] as const) {
        expect(pixelAt(decoded, tx, ty)).toEqual([0, 0, 0, 0]);
      }

      // Solid silhouette ear tufts, crown, left pupil, and chin in exact tone RGB
      const [tr, tg, tb] = toneRgb[tone];
      for (const [sx, sy] of [
        [2, 3],
        [13, 3],
        [8, 5],
        [5, 8],
        [8, 13],
      ] as const) {
        expect(pixelAt(decoded, sx, sy)).toEqual([tr, tg, tb, 255]);
      }

      // Every pixel is strictly transparent or the single silhouette tone (never pearl-gray plate on dark/template)
      for (let y = 0; y < 16; y += 1) {
        for (let x = 0; x < 16; x += 1) {
          const [r, g, b, a] = pixelAt(decoded, x, y);
          const isTransparent = a === 0 && r === 0 && g === 0 && b === 0;
          const isTone = a === 255 && r === tr && g === tg && b === tb;
          expect(isTransparent || isTone).toBe(true);
        }
      }
    }

    // macOS fallback sets template image true ONLY for template tone (never for loadAppIconImage's 'dark' fallback)
    setTemplateImageMock.mockClear();
    const darwinFallback = createFallbackTrayIconImage(undefined, 'darwin');
    expect(darwinFallback.isEmpty()).toBe(false);
    expect(createFromBufferMock).toHaveBeenLastCalledWith(createFallbackTrayIconPngBuffer('template'));
    expect(setTemplateImageMock).toHaveBeenCalledTimes(1);
    expect(setTemplateImageMock).toHaveBeenCalledWith(true);

    setTemplateImageMock.mockClear();
    const darwinDarkFallback = createFallbackTrayIconImage('dark', 'darwin');
    expect(darwinDarkFallback.isEmpty()).toBe(false);
    expect(setTemplateImageMock).not.toHaveBeenCalled();
  });

  it('selects platform-native borderless tray and app icons (win32 .ico with .png fallback, darwin Template, linux .png) and isolates Windows taskbar tone from App theme', () => {
    // App icon resolves build/icon.png on darwin/linux and build/icon-win.ico on win32
    expect(resolveAppIconPath(electronMainDir, 'darwin')).toBe(join(repoRoot, 'build', 'icon.png'));
    expect(resolveAppIconPath(electronMainDir, 'linux')).toBe(join(repoRoot, 'build', 'icon.png'));
    expect(resolveAppIconPath(electronMainDir, 'win32')).toBe(join(repoRoot, 'build', 'icon-win.ico'));
    expect(loadAppIconImage(electronMainDir, 'darwin').isEmpty()).toBe(false);
    expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'icon.png'));
    expect(loadAppIconImage(electronMainDir, 'win32').isEmpty()).toBe(false);
    expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'icon-win.ico'));

    // 1. macOS (darwin): loads tray-icon-Template.png (auto @2x) and marks template image true
    createFromPathMock.mockClear();
    setTemplateImageMock.mockClear();
    resizeMock.mockClear();
    expect(resolveTrayIconTone({ platform: 'darwin' })).toBe('template');
    expect(resolveTrayIconPath('template', electronMainDir, 'darwin')).toBe(
      join(repoRoot, 'build', 'tray-icon-Template.png'),
    );
    const macTray = createTrayIconImage(electronMainDir, { platform: 'darwin' });
    expect(macTray.isEmpty()).toBe(false);
    expect(createFromPathMock).toHaveBeenCalledWith(join(repoRoot, 'build', 'tray-icon-Template.png'));
    expect(setTemplateImageMock).toHaveBeenCalledWith(true);
    expect(resizeMock).not.toHaveBeenCalled();

    // 2. Windows (win32): resolves multi-DPI .ico and prioritizes shouldUseDarkColorsForSystemIntegratedUI even when App theme differs
    createFromPathMock.mockClear();
    setTemplateImageMock.mockClear();
    expect(
      resolveTrayIconTone({
        platform: 'win32',
        theme: { shouldUseDarkColors: false, shouldUseDarkColorsForSystemIntegratedUI: true },
      }),
    ).toBe('light');
    createTrayIconImage(electronMainDir, {
      platform: 'win32',
      theme: { shouldUseDarkColors: false, shouldUseDarkColorsForSystemIntegratedUI: true },
    });
    expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-light.ico'));

    createTrayIconImage(electronMainDir, {
      platform: 'win32',
      theme: { shouldUseDarkColors: true, shouldUseDarkColorsForSystemIntegratedUI: false },
    });
    expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-dark.ico'));

    // Windows falls back to shouldUseDarkColors when shouldUseDarkColorsForSystemIntegratedUI is absent
    expect(
      resolveTrayIconTone({
        platform: 'win32',
        theme: { shouldUseDarkColors: false },
      }),
    ).toBe('dark');
    expect(setTemplateImageMock).not.toHaveBeenCalled();
    expect(resizeMock).not.toHaveBeenCalled();

    // Windows falls back smoothly to .png when .ico is absent on disk
    const pngOnlyRoot = mkdtempSync(join(tmpdir(), '24hours-icon-fallback-'));
    try {
      const pngOnlyMainDir = join(pngOnlyRoot, 'packages', 'electron', 'out', 'main');
      const pngOnlyBuildDir = join(pngOnlyRoot, 'build');
      mkdirSync(pngOnlyMainDir, { recursive: true });
      mkdirSync(pngOnlyBuildDir, { recursive: true });
      writeFileSync(join(pngOnlyBuildDir, 'icon.png'), Buffer.alloc(1));
      writeFileSync(join(pngOnlyBuildDir, 'tray-icon-light.png'), Buffer.alloc(1));
      writeFileSync(join(pngOnlyBuildDir, 'tray-icon-dark.png'), Buffer.alloc(1));
      expect(resolveAppIconPath(pngOnlyMainDir, 'win32')).toBe(join(pngOnlyBuildDir, 'icon.png'));
      expect(resolveTrayIconPath('light', pngOnlyMainDir, 'win32')).toBe(
        join(pngOnlyBuildDir, 'tray-icon-light.png'),
      );
      expect(resolveTrayIconPath('dark', pngOnlyMainDir, 'win32')).toBe(
        join(pngOnlyBuildDir, 'tray-icon-dark.png'),
      );
    } finally {
      rmSync(pngOnlyRoot, { recursive: true, force: true });
    }

    // 3. Linux: selects light silhouette on dark panel and dark silhouette on light panel at native 32x32 PNG
    createTrayIconImage(electronMainDir, {
      platform: 'linux',
      theme: { shouldUseDarkColors: true },
    });
    expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-light.png'));
    createTrayIconImage(electronMainDir, {
      platform: 'linux',
      theme: { shouldUseDarkColors: false },
    });
    expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-dark.png'));
    expect(resizeMock).not.toHaveBeenCalled();

    // 4. Empty disk image falls back gracefully to embedded borderless PNG
    createFromPathMock.mockReturnValueOnce({
      isEmpty: () => true,
      resize: resizeMock,
      setTemplateImage: setTemplateImageMock,
    });
    createFromBufferMock.mockClear();
    setTemplateImageMock.mockClear();
    const darwinFallbackTray = createTrayIconImage(electronMainDir, { platform: 'darwin' });
    expect(darwinFallbackTray.isEmpty()).toBe(false);
    expect(createFromBufferMock).toHaveBeenCalledTimes(1);
    expect(setTemplateImageMock).toHaveBeenCalledWith(true);

    // loadAppIconImage also falls back when disk asset returns empty
    createFromPathMock.mockReturnValueOnce({
      isEmpty: () => true,
      resize: resizeMock,
      setTemplateImage: setTemplateImageMock,
    });
    createFromBufferMock.mockClear();
    expect(loadAppIconImage(electronMainDir, 'linux').isEmpty()).toBe(false);
    expect(createFromBufferMock).toHaveBeenCalledTimes(1);
  });

  it('parses Windows SystemUsesLightTheme registry output and falls back cleanly on ENOENT or failure', async () => {
    expect(resolveWindowsRegExePath({ SystemRoot: 'C:\\Windows' })).toBe(
      'C:\\Windows\\System32\\reg.exe',
    );
    expect(resolveWindowsRegExePath({})).toBe('reg.exe');

    expect(
      parseWindowsSystemUsesLightTheme(
        '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\r\n' +
          '    SystemUsesLightTheme    REG_DWORD    0x0\r\n',
      ),
    ).toBe(false);
    expect(
      parseWindowsSystemUsesLightTheme(
        '    SystemUsesLightTheme    REG_DWORD    0x00000001\n',
      ),
    ).toBe(true);
    expect(parseWindowsSystemUsesLightTheme('ERROR: The system was unable to find the specified key')).toBeNull();
    expect(parseWindowsSystemUsesLightTheme('SystemUsesLightTheme REG_DWORD 0x2')).toBeNull();

    // 0x0 (dark taskbar) -> true, 0x1 (light taskbar) -> false, with windowsHide: true
    const runner = vi.fn(async () => ({
      stdout: '    SystemUsesLightTheme    REG_DWORD    0x0\r\n',
    }));
    await expect(
      queryWindowsSystemTaskbarIsDark({ env: { SystemRoot: 'C:\\Windows' }, execFileText: runner }),
    ).resolves.toBe(true);
    expect(runner).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\reg.exe',
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize',
        '/v',
        'SystemUsesLightTheme',
      ],
      expect.objectContaining({ windowsHide: true }),
    );

    // ENOENT on SystemRoot path retries plain reg.exe
    const enoentRunner = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 'ENOENT' }))
      .mockResolvedValueOnce({ stdout: '    SystemUsesLightTheme    REG_DWORD    0x1\r\n' });
    await expect(
      queryWindowsSystemTaskbarIsDark({
        env: { SystemRoot: 'C:\\MissingWin' },
        execFileText: enoentRunner,
      }),
    ).resolves.toBe(false);
    expect(enoentRunner).toHaveBeenNthCalledWith(
      2,
      'reg.exe',
      expect.any(Array),
      expect.objectContaining({ windowsHide: true }),
    );

    // Hard failure / timeout returns null so callers fall back smoothly to nativeTheme
    const failRunner = vi.fn(async () => {
      throw new Error('timed out');
    });
    await expect(
      queryWindowsSystemTaskbarIsDark({ env: {}, execFileText: failRunner }),
    ).resolves.toBeNull();
  });

  it('refreshes tray icon dynamically on nativeTheme updated for Linux/Windows and removes listener on destroy', async () => {
    const prevDisplay = process.env.DISPLAY;
    process.env.DISPLAY = prevDisplay || ':99';
    vi.useFakeTimers();
    try {
      const dummyWin = {
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        show: vi.fn(),
        hide: vi.fn(),
        restore: vi.fn(),
        focus: vi.fn(),
      };
      const baseCallbacks = {
        mainDir: electronMainDir,
        getMainWindow: () => dummyWin as never,
        ensureMainWindow: () => dummyWin as never,
        onNavigate: vi.fn(),
        onQuit: vi.fn(),
      };

      // Windows fallback when reg.exe returns null: uses shouldUseDarkColorsForSystemIntegratedUI, ignores App-only flips, cleans up on destroy
      const winListeners = new Set<() => void>();
      const winTheme = {
        shouldUseDarkColors: true,
        shouldUseDarkColorsForSystemIntegratedUI: true,
        on: vi.fn((ev: 'updated', fn: () => void) => {
          if (ev === 'updated') winListeners.add(fn);
        }),
        off: vi.fn((ev: 'updated', fn: () => void) => {
          if (ev === 'updated') winListeners.delete(fn);
        }),
      };
      const winHandle = createAppTray({
        ...baseCallbacks,
        platform: 'win32',
        theme: winTheme,
        queryWindowsTaskbarIsDark: async () => null,
        windowsSettingChangeDebounceMs: 50,
        windowsNoWindowPollIntervalMs: 10_000,
      });
      expect(winHandle).not.toBeNull();
      expect(winListeners.size).toBe(1);
      await vi.advanceTimersByTimeAsync(0);
      const winTray = createdTrays[0]!;

      // App theme changes alone (system taskbar stays dark) -> no redundant tray.setImage
      winTheme.shouldUseDarkColors = false;
      for (const fn of winListeners) fn();
      await vi.advanceTimersByTimeAsync(60);
      expect(winTray.setImage).not.toHaveBeenCalled();

      // OS taskbar switches to light -> tray refreshes to tray-icon-dark.ico
      winTheme.shouldUseDarkColorsForSystemIntegratedUI = false;
      for (const fn of winListeners) fn();
      await vi.advanceTimersByTimeAsync(60);
      expect(winTray.setImage).toHaveBeenCalledTimes(1);
      expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-dark.ico'));

      winHandle!.destroy();
      expect(winListeners.size).toBe(0);
      expect(winTheme.off).toHaveBeenCalledTimes(1);

      // Linux: reacts to shouldUseDarkColors flips, zero reg.exe / WM_SETTINGCHANGE / poll overhead, cleans up on destroy
      const linuxListeners = new Set<() => void>();
      const linuxTheme = {
        shouldUseDarkColors: true,
        on: vi.fn((ev: 'updated', fn: () => void) => {
          if (ev === 'updated') linuxListeners.add(fn);
        }),
        off: vi.fn((ev: 'updated', fn: () => void) => {
          if (ev === 'updated') linuxListeners.delete(fn);
        }),
      };
      const linuxQuerySpy = vi.fn(async () => true);
      const linuxWinHook = vi.fn();
      const linuxHandle = createAppTray({
        ...baseCallbacks,
        platform: 'linux',
        theme: linuxTheme,
        queryWindowsTaskbarIsDark: linuxQuerySpy,
      });
      expect(linuxHandle).not.toBeNull();
      linuxHandle!.bindWindow({ isDestroyed: () => false, hookWindowMessage: linuxWinHook });
      expect(linuxQuerySpy).not.toHaveBeenCalled();
      expect(linuxWinHook).not.toHaveBeenCalled();
      expect(createdMenus.at(-1)!.on).not.toHaveBeenCalled();
      expect(linuxListeners.size).toBe(1);
      const linuxTray = createdTrays[1]!;

      linuxTheme.shouldUseDarkColors = false;
      for (const fn of linuxListeners) fn();
      expect(linuxTray.setImage).toHaveBeenCalledTimes(1);
      expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-dark.png'));

      linuxHandle!.destroy();
      expect(linuxListeners.size).toBe(0);

      // macOS: native template image auto-inverts, zero nativeTheme/reg.exe/WM_SETTINGCHANGE/menu-will-show overhead
      const macTheme = {
        shouldUseDarkColors: true,
        on: vi.fn(),
        off: vi.fn(),
      };
      const macQuerySpy = vi.fn(async () => true);
      const macWinHook = vi.fn();
      const macHandle = createAppTray({
        ...baseCallbacks,
        platform: 'darwin',
        theme: macTheme,
        queryWindowsTaskbarIsDark: macQuerySpy,
      });
      expect(macHandle).not.toBeNull();
      macHandle!.bindWindow({ isDestroyed: () => false, hookWindowMessage: macWinHook });
      expect(macTheme.on).not.toHaveBeenCalled();
      expect(macQuerySpy).not.toHaveBeenCalled();
      expect(macWinHook).not.toHaveBeenCalled();
      expect(createdMenus.at(-1)!.on).not.toHaveBeenCalled();
      macHandle!.destroy();
    } finally {
      vi.useRealTimers();
      if (prevDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = prevDisplay;
    }
  });

  it('syncs Windows taskbar tone on cold start, WM_SETTINGCHANGE bidirectional toggle, no-window suspend poll, and guards destroy races', async () => {
    const prevDisplay = process.env.DISPLAY;
    process.env.DISPLAY = prevDisplay || ':99';
    vi.useFakeTimers();

    const makeMockWin = () => {
      let winDestroyed = false;
      const hooks = new Map<number, (wParam: Buffer, lParam: Buffer) => void>();
      const closedListeners = new Set<() => void>();
      const win: TrayBindableWindow & {
        emitSettingChange: () => void;
        emitClosed: () => void;
        hooks: Map<number, (wParam: Buffer, lParam: Buffer) => void>;
        unhookSpy: ReturnType<typeof vi.fn>;
        closedListeners: Set<() => void>;
      } = {
        hooks,
        closedListeners,
        unhookSpy: vi.fn((msg: number) => {
          hooks.delete(msg);
        }),
        isDestroyed: () => winDestroyed,
        hookWindowMessage: vi.fn((msg: number, cb: (wParam: Buffer, lParam: Buffer) => void) => {
          hooks.set(msg, cb);
        }),
        unhookWindowMessage: (msg: number) => win.unhookSpy(msg),
        isWindowMessageHooked: (msg: number) => hooks.has(msg),
        once: vi.fn((event: 'closed', fn: () => void) => {
          if (event === 'closed') closedListeners.add(fn);
        }),
        off: vi.fn((event: 'closed', fn: () => void) => {
          if (event === 'closed') closedListeners.delete(fn);
        }),
        emitSettingChange: () => {
          hooks.get(WINDOWS_WM_SETTINGCHANGE)?.(Buffer.alloc(0), Buffer.alloc(0));
        },
        emitClosed: () => {
          winDestroyed = true;
          for (const fn of [...closedListeners]) {
            closedListeners.delete(fn);
            fn();
          }
        },
      };
      return win;
    };

    try {
      // Simulate Windows Custom mode cold start: App is light (shouldUseDarkColors = false,
      // Electron's SystemUsesLightTheme cache is uninitialized/undefined), while Windows taskbar is DARK (0x0 -> true).
      let taskbarIsDark = true;
      const querySpy = vi.fn(async () => taskbarIsDark);
      const winTheme = {
        shouldUseDarkColors: false,
        shouldUseDarkColorsForSystemIntegratedUI: undefined,
        on: vi.fn(),
        off: vi.fn(),
      };

      const handle = createAppTray({
        mainDir: electronMainDir,
        platform: 'win32',
        theme: winTheme,
        queryWindowsTaskbarIsDark: querySpy,
        windowsSettingChangeDebounceMs: 100,
        windowsNoWindowPollIntervalMs: 5_000,
        getMainWindow: () => null,
        ensureMainWindow: () => makeMockWin() as never,
        onNavigate: vi.fn(),
        onQuit: vi.fn(),
      });
      expect(handle).not.toBeNull();
      const tray = createdTrays[0]!;

      // Never registers dead Windows tray.on('right-click') when a context menu is installed
      expect(tray.on.mock.calls.some(([ev]) => ev === 'right-click')).toBe(false);

      // Initial synchronous creation used nativeTheme fallback ('dark'), then async cold-start sync corrects it to 'light'
      expect(createFromPathMock).toHaveBeenCalledWith(join(repoRoot, 'build', 'tray-icon-dark.ico'));
      await vi.advanceTimersByTimeAsync(0);
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(tray.setImage).toHaveBeenCalledTimes(1);
      expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-light.ico'));

      // 1. Bind live main window -> hooks WM_SETTINGCHANGE, catches up immediately, and pauses no-window fallback polling
      const win1 = makeMockWin();
      handle!.bindWindow(win1);
      expect(win1.hooks.has(WINDOWS_WM_SETTINGCHANGE)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      querySpy.mockClear();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(querySpy).not.toHaveBeenCalled();

      // 2. App stays light; Windows taskbar toggles dark -> light via WM_SETTINGCHANGE burst (debounced to 1 query)
      taskbarIsDark = false;
      win1.emitSettingChange();
      win1.emitSettingChange();
      win1.emitSettingChange();
      await vi.advanceTimersByTimeAsync(120);
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(tray.setImage).toHaveBeenCalledTimes(2);
      expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-dark.ico'));

      // 3. Bidirectional toggle back light -> dark while App mode still unchanged
      taskbarIsDark = true;
      win1.emitSettingChange();
      await vi.advanceTimersByTimeAsync(120);
      expect(querySpy).toHaveBeenCalledTimes(2);
      expect(tray.setImage).toHaveBeenCalledTimes(3);
      expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-light.ico'));

      // 4. Window closes (suspendWindowInTray) -> resumes lightweight fallback polling without hidden window
      win1.emitClosed();
      querySpy.mockClear();
      taskbarIsDark = false;
      await vi.advanceTimersByTimeAsync(5_050);
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(tray.setImage).toHaveBeenCalledTimes(4);
      expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-dark.ico'));

      // 5. While suspended, taskbar flips BEFORE next poll tick, then user reopens window -> bindWindow immediately syncs!
      querySpy.mockClear();
      taskbarIsDark = true;
      await vi.advanceTimersByTimeAsync(1_000); // still well before 5_000ms poll tick
      expect(querySpy).not.toHaveBeenCalled();
      const winReopened = makeMockWin();
      handle!.bindWindow(winReopened);
      await vi.advanceTimersByTimeAsync(0);
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(tray.setImage).toHaveBeenCalledTimes(5);
      expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-light.ico'));

      // Close reopened window to return to suspended state and verify contextMenu 'menu-will-show' sync
      winReopened.emitClosed();
      querySpy.mockClear();

      // 6. ContextMenu 'menu-will-show' triggers immediate sync (and setLocale cleanly swaps old -> new menu listener)
      const initialMenu = createdMenus[0]!;
      expect(initialMenu.listeners.size).toBe(1);
      taskbarIsDark = false;
      initialMenu.emitMenuWillShow();
      await vi.advanceTimersByTimeAsync(0);
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(tray.setImage).toHaveBeenCalledTimes(6);
      expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-dark.ico'));

      // Rebuilding menu via setLocale detaches old menu listener and attaches to new menu
      handle!.setLocale('zh-CN');
      const zhMenu = createdMenus[1]!;
      expect(initialMenu.listeners.size).toBe(0);
      expect(zhMenu.listeners.size).toBe(1);

      querySpy.mockClear();
      taskbarIsDark = true;
      initialMenu.emitMenuWillShow();
      await vi.advanceTimersByTimeAsync(0);
      expect(querySpy).not.toHaveBeenCalled(); // stale menu listener is detached

      zhMenu.emitMenuWillShow();
      await vi.advanceTimersByTimeAsync(0);
      expect(querySpy).toHaveBeenCalledTimes(1);
      expect(tray.setImage).toHaveBeenCalledTimes(7);
      expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-light.ico'));

      // 7. Single-flight serialization: overlapping trigger while query #1 is in flight queues 1 trailing rerun
      const win2 = makeMockWin();
      handle!.bindWindow(win2);
      expect(win2.hooks.has(WINDOWS_WM_SETTINGCHANGE)).toBe(true);
      await vi.advanceTimersByTimeAsync(0);

      let resolveFirst!: (val: boolean | null) => void;
      querySpy.mockClear();
      querySpy
        .mockImplementationOnce(
          () =>
            new Promise<boolean | null>((res) => {
              resolveFirst = res;
            }),
        )
        .mockImplementationOnce(async () => false);
      win2.emitSettingChange();
      await vi.advanceTimersByTimeAsync(120);
      expect(querySpy).toHaveBeenCalledTimes(1);
      // Fire a second setting change while query #1 is still pending -> serialized, not overlapping
      win2.emitSettingChange();
      await vi.advanceTimersByTimeAsync(120);
      expect(querySpy).toHaveBeenCalledTimes(1);
      resolveFirst(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(querySpy).toHaveBeenCalledTimes(2);
      expect(tray.setImage).toHaveBeenCalledTimes(8);
      expect(createFromPathMock).toHaveBeenLastCalledWith(join(repoRoot, 'build', 'tray-icon-dark.ico'));

      // 8. destroy() unhooks WM_SETTINGCHANGE, detaches menu-will-show, clears listeners & guards in-flight query race
      let resolveDeferred!: (val: boolean | null) => void;
      const deferred = new Promise<boolean | null>((res) => {
        resolveDeferred = res;
      });
      querySpy.mockImplementationOnce(() => deferred);

      win2.emitSettingChange();
      await vi.advanceTimersByTimeAsync(120);
      // Destroy while async reg.exe query is still in flight
      handle!.destroy();
      expect(win2.unhookSpy).toHaveBeenCalledWith(WINDOWS_WM_SETTINGCHANGE);
      expect(win2.closedListeners.size).toBe(0);
      expect(zhMenu.listeners.size).toBe(0);
      expect(winTheme.off).toHaveBeenCalledTimes(1);

      // Post-destroy menu-will-show and stale in-flight resolution MUST NOT query or call tray.setImage
      querySpy.mockClear();
      zhMenu.emitMenuWillShow();
      expect(querySpy).not.toHaveBeenCalled();

      const setImageCountAtDestroy = tray.setImage.mock.calls.length;
      resolveDeferred(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(tray.setImage).toHaveBeenCalledTimes(setImageCountAtDestroy);
    } finally {
      vi.useRealTimers();
      if (prevDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = prevDisplay;
    }
  });

  it('sets macOS app.dock icon only on darwin non-headless runs with a valid icon', () => {
    const dock = { setIcon: vi.fn() };

    expect(
      applyMacDockIcon(electronMainDir, { platform: 'darwin', headless: false, dock }),
    ).toBe(true);
    expect(dock.setIcon).toHaveBeenCalledTimes(1);

    // Non-darwin and headless sessions never touch dock.setIcon
    dock.setIcon.mockClear();
    expect(
      applyMacDockIcon(electronMainDir, { platform: 'linux', headless: false, dock }),
    ).toBe(false);
    expect(
      applyMacDockIcon(electronMainDir, { platform: 'win32', headless: false, dock }),
    ).toBe(false);
    expect(
      applyMacDockIcon(electronMainDir, { platform: 'darwin', headless: true, dock }),
    ).toBe(false);
    expect(
      applyMacDockIcon(electronMainDir, { platform: 'darwin', headless: false, dock: null }),
    ).toBe(false);
    expect(dock.setIcon).not.toHaveBeenCalled();

    // Empty icon skips dock.setIcon safely
    createFromPathMock.mockReturnValueOnce({ isEmpty: () => true });
    createFromBufferMock.mockReturnValueOnce({ isEmpty: () => true, setTemplateImage: vi.fn() });
    expect(
      applyMacDockIcon(electronMainDir, { platform: 'darwin', headless: false, dock }),
    ).toBe(false);
    expect(dock.setIcon).not.toHaveBeenCalled();
  });
});
