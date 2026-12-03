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

describe('24hours Night Watch brand icon assets & Electron icon loading', () => {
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

  it('keeps electron-builder.yml aligned on build/icon.png and extraResources icon assets', () => {
    const builderYaml = readFileSync(join(repoRoot, 'electron-builder.yml'), 'utf8');
    expect(builderYaml).toContain("      - 'icon.png'");
    expect(builderYaml).toContain("      - 'icon.svg'");
    expect(builderYaml.match(/^\s*icon:\s*build\/icon\.png$/gm)).toHaveLength(3);
  });

  it('builds a 16x16 Night Watch fallback tray PNG with transparent corners, light squircle, and dark silhouette', () => {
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
      [14, 0],
      [15, 1],
      [0, 14],
      [1, 15],
      [15, 14],
      [14, 15],
    ] as const) {
      expect(pixelAt(decoded, cx, cy)).toEqual([0, 0, 0, 0]);
    }

    // Soft pearl-gray squircle perimeter, open left eye sclera, right horizontal wink bar, and beak
    for (const [lx, ly] of [
      [8, 0],
      [4, 7],
      [6, 8],
      [9, 9],
      [10, 9],
      [11, 9],
      [7, 11],
      [8, 11],
    ] as const) {
      expect(pixelAt(decoded, lx, ly)).toEqual([243, 243, 244, 255]);
    }

    // Near-black ear tufts, head/crown, left pupil, and chin
    for (const [bx, by] of [
      [2, 3],
      [13, 3],
      [8, 5],
      [5, 8],
      [8, 13],
    ] as const) {
      expect(pixelAt(decoded, bx, by)).toEqual([15, 15, 15, 255]);
    }

    // Every pixel is strictly transparent, soft pearl-gray (#f3f3f4), or near-black (#0f0f0f)
    for (let y = 0; y < 16; y += 1) {
      for (let x = 0; x < 16; x += 1) {
        const [r, g, b, a] = pixelAt(decoded, x, y);
        const isTransparent = a === 0 && r === 0 && g === 0 && b === 0;
        const isPearlGray = a === 255 && r === 243 && g === 243 && b === 244;
        const isNearBlack = a === 255 && r === 15 && g === 15 && b === 15;
        expect(isTransparent || isPearlGray || isNearBlack).toBe(true);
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
