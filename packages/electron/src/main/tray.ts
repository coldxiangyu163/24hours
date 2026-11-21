import { deflateSync } from 'node:zlib';
import { app, BrowserWindow, Menu, nativeImage, Tray } from 'electron';
import { APP_NAME } from '@24hours/shared';
import type { NavigateView } from '../shared/ipc.js';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Builds a crisp, self-contained 16x16 RGBA PNG icon so system tray never fails
 * due to missing external asset paths across Linux, macOS, and Windows.
 */
function createTrayIconImage(): Electron.NativeImage {
  const size = 16;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter type 0
    for (let x = 0; x < size; x += 1) {
      const px = rowStart + 1 + x * 4;
      const inBorder = x === 1 || x === size - 2 || y === 1 || y === size - 2;
      const inOuter = x === 0 || x === size - 1 || y === 0 || y === size - 1;
      const inDot = x >= 6 && x <= 9 && y >= 6 && y <= 9;
      if (inOuter) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
      } else if (inDot) {
        // Emerald pulse center (#34d399)
        raw[px] = 52;
        raw[px + 1] = 211;
        raw[px + 2] = 153;
        raw[px + 3] = 255;
      } else if (inBorder) {
        // Indigo frame (#6366f1)
        raw[px] = 99;
        raw[px + 1] = 102;
        raw[px + 2] = 241;
        raw[px + 3] = 255;
      } else {
        // Dark surface (#0b0d12)
        raw[px] = 11;
        raw[px + 1] = 13;
        raw[px + 2] = 18;
        raw[px + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);

  const img = nativeImage.createFromBuffer(png);
  if (process.platform === 'darwin') {
    img.setTemplateImage(false);
  }
  return img;
}

export interface TrayCallbacks {
  getMainWindow: () => BrowserWindow | null;
  ensureMainWindow: () => BrowserWindow;
  onNavigate: (view: NavigateView) => void;
}

/**
 * Creates an optional system tray with quick show/hide/navigate/quit actions.
 * Falls back silently (returns null) on headless Linux or unsupported desktop environments.
 */
export function createAppTray(callbacks: TrayCallbacks): Tray | null {
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return null;
  }

  try {
    const icon = createTrayIconImage();
    if (icon.isEmpty()) return null;

    const tray = new Tray(icon);
    tray.setToolTip(`${APP_NAME} — Multi-Agent Workbench`);

    const toggleWindow = () => {
      const win = callbacks.getMainWindow();
      if (win && !win.isDestroyed()) {
        if (win.isVisible() && !win.isMinimized()) {
          win.hide();
        } else {
          win.show();
          win.restore();
          win.focus();
        }
      } else {
        callbacks.ensureMainWindow();
      }
    };

    const showAndNavigate = (view: NavigateView) => {
      const win = callbacks.ensureMainWindow();
      if (!win.isVisible()) win.show();
      if (win.isMinimized()) win.restore();
      win.focus();
      callbacks.onNavigate(view);
    };

    const contextMenu = Menu.buildFromTemplate([
      { label: 'Show / Hide 24hours', click: toggleWindow },
      { type: 'separator' },
      { label: 'Live Panes', click: () => showAndNavigate('panes') },
      { label: 'Kanban Board', click: () => showAndNavigate('board') },
      { label: '24h Patrols', click: () => showAndNavigate('patrols') },
      { label: 'Runtimes & Settings', click: () => showAndNavigate('settings') },
      { type: 'separator' },
      { label: 'Quit 24hours', click: () => app.quit() },
    ]);

    tray.setContextMenu(contextMenu);
    tray.on('click', toggleWindow);
    return tray;
  } catch {
    return null;
  }
}
