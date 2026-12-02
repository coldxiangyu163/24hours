import { readFileSync } from 'node:fs';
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
} = vi.hoisted(() => ({
  createFromPathMock: vi.fn(),
  createFromBufferMock: vi.fn(),
  resizeMock: vi.fn(),
  setTemplateImageMock: vi.fn(),
  dockSetIconMock: vi.fn(),
  commandLineSwitches: new Map<string, string>(),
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
    buildFromTemplate: vi.fn(),
  },
  nativeImage: {
    createFromPath: createFromPathMock,
    createFromBuffer: createFromBufferMock,
  },
  Tray: vi.fn(),
}));

import {
  applyMacDockIcon,
  createFallbackTrayIconImage,
  createFallbackTrayIconPngBuffer,
  createTrayIconImage,
  loadAppIconImage,
  resolveAppIconPath,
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

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const electronMainDir = join(repoRoot, 'packages', 'electron', 'out', 'main');

describe('24hours owl-eyes brand icon assets & Electron icon loading', () => {
  beforeEach(() => {
    commandLineSwitches.clear();
    createFromPathMock.mockReset();
    createFromBufferMock.mockReset();
    resizeMock.mockReset();
    setTemplateImageMock.mockReset();
    dockSetIconMock.mockReset();

    const resizedMock = {
      isEmpty: () => false,
      setTemplateImage: setTemplateImageMock,
    };
    resizeMock.mockReturnValue(resizedMock);
    createFromPathMock.mockReturnValue({
      isEmpty: () => false,
      resize: resizeMock,
      setTemplateImage: setTemplateImageMock,
    });
    createFromBufferMock.mockReturnValue({
      isEmpty: () => false,
      resize: resizeMock,
      setTemplateImage: setTemplateImageMock,
    });
  });

  it('ships build/icon.png as a 512x512 RGBA owl-eyes PNG with transparent corners and black/white motif', () => {
    const pngBuf = readFileSync(join(repoRoot, 'build', 'icon.png'));
    const decoded = decodeRgbaPng(pngBuf);

    expect(decoded.width).toBe(512);
    expect(decoded.height).toBe(512);

    // All four corners are fully transparent (rounded squircle alpha)
    for (const [cx, cy] of [
      [0, 0],
      [511, 0],
      [0, 511],
      [511, 511],
    ] as const) {
      expect(pixelAt(decoded, cx, cy)[3]).toBe(0);
    }

    // Opaque pure-black body above and below the owl eyes
    for (const [bx, by] of [
      [256, 80],
      [256, 440],
      [80, 380],
      [432, 380],
    ] as const) {
      const [r, g, b, a] = pixelAt(decoded, bx, by);
      expect(a).toBeGreaterThanOrEqual(250);
      expect(r).toBeLessThan(16);
      expect(g).toBeLessThan(16);
      expect(b).toBeLessThan(16);
    }

    // Bright white owl brow apex, left sun center, and right crescent moon body
    for (const [wx, wy] of [
      [256, 272], // brow V apex
      [176, 279], // left sun
      [326, 286], // right crescent moon body
    ] as const) {
      const [r, g, b, a] = pixelAt(decoded, wx, wy);
      expect(a).toBeGreaterThanOrEqual(250);
      expect(r).toBeGreaterThan(220);
      expect(g).toBeGreaterThan(220);
      expect(b).toBeGreaterThan(220);
    }

    // Right crescent moon cutout is dark black (confirming sun-left / moon-right asymmetry)
    const [mr, mg, mb, ma] = pixelAt(decoded, 356, 272);
    expect(ma).toBeGreaterThanOrEqual(250);
    expect(mr).toBeLessThan(20);
    expect(mg).toBeLessThan(20);
    expect(mb).toBeLessThan(20);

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

  it('keeps build/icon.svg and packages/renderer/public/favicon.svg synchronized as pure-path owl-eyes SVGs', () => {
    const buildSvg = readFileSync(join(repoRoot, 'build', 'icon.svg'), 'utf8');
    const rendererFavicon = readFileSync(
      join(repoRoot, 'packages', 'renderer', 'public', 'favicon.svg'),
      'utf8',
    );

    expect(buildSvg).toBe(rendererFavicon);
    expect(buildSvg).toContain('viewBox="0 0 512 512"');
    expect(buildSvg).toContain('fill="#000000"');
    expect(buildSvg).toContain('fill="#ffffff"');
    expect(buildSvg).toContain('<circle ');
    expect(buildSvg).toContain('<path ');

    // Pure vector: no embedded raster or legacy green 24h branding or personal paths
    expect(buildSvg).not.toMatch(/data:image\/|<image\b/i);
    expect(buildSvg).not.toMatch(/#10b981|#34d399|#071713|#0d382c|radialGradient|linearGradient/i);
    expect(buildSvg).not.toMatch(/\/Users\/|\/home\/|C:\\/i);
  });

  it('keeps electron-builder.yml aligned on build/icon.png and extraResources icon assets', () => {
    const builderYaml = readFileSync(join(repoRoot, 'electron-builder.yml'), 'utf8');
    expect(builderYaml).toContain("      - 'icon.png'");
    expect(builderYaml).toContain("      - 'icon.svg'");
    expect(builderYaml.match(/^\s*icon:\s*build\/icon\.png$/gm)).toHaveLength(3);
  });

  it('builds a 16x16 black-and-white owl-eyes fallback tray PNG with transparent corners and zero legacy colors', () => {
    const pngBuf = createFallbackTrayIconPngBuffer();
    const decoded = decodeRgbaPng(pngBuf);

    expect(decoded.width).toBe(16);
    expect(decoded.height).toBe(16);

    // Transparent rounded corners
    for (const [cx, cy] of [
      [0, 0],
      [15, 0],
      [0, 15],
      [15, 15],
      [1, 0],
      [0, 1],
    ] as const) {
      expect(pixelAt(decoded, cx, cy)).toEqual([0, 0, 0, 0]);
    }

    // Left eye solid 2x2 white sun
    for (const [sx, sy] of [
      [4, 8],
      [5, 8],
      [4, 9],
      [5, 9],
    ] as const) {
      expect(pixelAt(decoded, sx, sy)).toEqual([255, 255, 255, 255]);
    }

    // Right eye crescent moon (upper-right pixel cut out black, remaining 3 pixels white)
    expect(pixelAt(decoded, 10, 8)).toEqual([255, 255, 255, 255]);
    expect(pixelAt(decoded, 10, 9)).toEqual([255, 255, 255, 255]);
    expect(pixelAt(decoded, 11, 9)).toEqual([255, 255, 255, 255]);
    expect(pixelAt(decoded, 11, 8)).toEqual([0, 0, 0, 255]);

    // Every pixel is strictly transparent, pure black, or pure white (no old emerald/indigo)
    for (let y = 0; y < 16; y += 1) {
      for (let x = 0; x < 16; x += 1) {
        const [r, g, b, a] = pixelAt(decoded, x, y);
        const isTransparent = a === 0 && r === 0 && g === 0 && b === 0;
        const isBlack = a === 255 && r === 0 && g === 0 && b === 0;
        const isWhite = a === 255 && r === 255 && g === 255 && b === 255;
        expect(isTransparent || isBlack || isWhite).toBe(true);
      }
    }

    // createFallbackTrayIconImage passes this buffer to nativeImage.createFromBuffer
    const fallbackImg = createFallbackTrayIconImage();
    expect(fallbackImg.isEmpty()).toBe(false);
    expect(createFromBufferMock).toHaveBeenCalledWith(pngBuf);
  });

  it('loads build/icon.png, resizes tray icon to 16x16, and falls back when disk image is empty', () => {
    const resolved = resolveAppIconPath(electronMainDir);
    expect(resolved).toBe(join(repoRoot, 'build', 'icon.png'));

    const loaded = loadAppIconImage(electronMainDir);
    expect(loaded.isEmpty()).toBe(false);
    expect(createFromPathMock).toHaveBeenCalledWith(resolved);

    const trayImg = createTrayIconImage(electronMainDir);
    expect(trayImg.isEmpty()).toBe(false);
    expect(resizeMock).toHaveBeenCalledWith({ width: 16, height: 16, quality: 'best' });

    // If nativeImage.createFromPath returns empty, loadAppIconImage falls back to embedded PNG
    createFromPathMock.mockReturnValueOnce({
      isEmpty: () => true,
      resize: resizeMock,
      setTemplateImage: setTemplateImageMock,
    });
    createFromBufferMock.mockClear();
    const fallbackLoaded = loadAppIconImage(electronMainDir);
    expect(fallbackLoaded.isEmpty()).toBe(false);
    expect(createFromBufferMock).toHaveBeenCalledTimes(1);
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
