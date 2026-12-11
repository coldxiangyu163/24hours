#!/usr/bin/env node
/**
 * Watch-free production launcher for 24hours (compiled Node daemon + compiled Electron).
 *
 * Why this exists:
 * - Avoids `tsx watch` and `electron-vite dev` (~254 MB PSS overhead).
 * - Safe for 24hours self-hosting: merging code into `main` never triggers hot-restarts
 *   that would kill live Agent PTY panes.
 * - Keeps `node-pty` running under the system Node ABI while Electron attaches cleanly.
 *
 * Flags:
 *   --daemon-only   Start only the compiled standalone daemon (no Electron window).
 *   --electron-only Start only compiled Electron (attaches to existing daemon or starts embedded).
 *   --detach        Launch daemon and Electron detached in the background and exit.
 */
import { closeSync, existsSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureMacAppBundle } from './lib/macos-app-bundle.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const daemonEntry = join(rootDir, 'packages', 'daemon', 'dist', 'index.js');
const electronMainEntry = join(rootDir, 'packages', 'electron', 'out', 'main', 'index.js');
const electronBin = join(
  rootDir,
  'packages',
  'electron',
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'electron.cmd' : 'electron',
);
const electronDir = join(rootDir, 'packages', 'electron');

const args = new Set(process.argv.slice(2));
const daemonOnly = args.has('--daemon-only');
const electronOnly = args.has('--electron-only');
const detach = args.has('--detach');

const host = process.env.TWENTYFOUR_HOST?.trim() || '127.0.0.1';
const rawPort = process.env.TWENTYFOUR_PORT?.trim();
const port = rawPort !== undefined && rawPort !== '' ? Number(rawPort) : 24042;
const authToken = process.env.TWENTYFOUR_AUTH_TOKEN?.trim();
const probeHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host;
const healthUrl = port > 0 ? `http://${probeHost}:${port}/api/health` : null;

async function isDaemonHealthy(timeoutMs = 1000) {
  if (!healthUrl) return false;
  const headers = { Accept: 'application/json', Connection: 'close' };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  try {
    const res = await fetch(healthUrl, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data && data.ok === true);
  } catch {
    return false;
  }
}

async function waitForDaemonHealthy(maxWaitMs = 8000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (await isDaemonHealthy(800)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function assertBuilt() {
  if (!electronOnly && !existsSync(daemonEntry)) {
    console.error(`[24hours] Missing compiled daemon: ${daemonEntry}`);
    console.error('[24hours] Run `pnpm build` first.');
    process.exit(1);
  }
  if (!daemonOnly && !existsSync(electronMainEntry)) {
    console.error(`[24hours] Missing compiled Electron main bundle: ${electronMainEntry}`);
    console.error('[24hours] Run `pnpm build` first.');
    process.exit(1);
  }
  if (!daemonOnly && !existsSync(electronBin)) {
    console.error(`[24hours] Missing Electron binary: ${electronBin}`);
    console.error('[24hours] Run `pnpm install` first.');
    process.exit(1);
  }
}

async function main() {
  assertBuilt();

  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RENDERER_URL;

  const daemonLogPath = join(tmpdir(), '24hours-daemon.log');
  const electronLogPath = join(tmpdir(), '24hours-electron.log');

  let daemonChild = null;
  let electronChild = null;

  const shutdownOwnedChildren = (sig) => {
    if (electronChild && !electronChild.killed) {
      electronChild.kill(sig);
    }
    if (daemonChild && !daemonChild.killed) {
      daemonChild.kill(sig);
    }
  };

  if (!detach) {
    process.once('SIGINT', () => shutdownOwnedChildren('SIGINT'));
    process.once('SIGTERM', () => shutdownOwnedChildren('SIGTERM'));
  }

  if (!electronOnly) {
    const alreadyRunning = await isDaemonHealthy(800);
    if (alreadyRunning) {
      console.log(`[24hours] Reusing healthy daemon at ${healthUrl}`);
    } else {
      console.log('[24hours] Starting compiled daemon (watch-free)...');
      const daemonLogFd = detach ? openSync(daemonLogPath, 'a') : null;
      daemonChild = spawn(process.execPath, [daemonEntry], {
        cwd: rootDir,
        env: cleanEnv,
        detached: detach,
        stdio: detach ? ['ignore', daemonLogFd, daemonLogFd] : 'inherit',
      });
      if (daemonLogFd !== null) closeSync(daemonLogFd);
      if (detach) {
        daemonChild.unref();
      }

      if (healthUrl) {
        const ready = await waitForDaemonHealthy(8000);
        if (!ready) {
          console.error(`[24hours] Daemon did not become healthy at ${healthUrl} within 8s.`);
          if (daemonChild && !detach) daemonChild.kill('SIGTERM');
          process.exit(1);
        }
        console.log(`[24hours] Daemon ready at ${healthUrl}`);
      }
    }
  }

  if (daemonOnly) {
    if (detach) {
      console.log(`[24hours] Detached daemon started (log: ${daemonLogPath}).`);
      return;
    }
    if (daemonChild) {
      daemonChild.on('exit', (code) => process.exit(code ?? 0));
    }
    return;
  }

  console.log('[24hours] Launching compiled Electron desktop workbench...');
  // macOS 从改名的 24hours.app 启动，菜单栏、程序坞才显示 24hours；其他平台照旧
  const electronCommand = ensureMacAppBundle(rootDir) ?? electronBin;
  const electronLogFd = detach ? openSync(electronLogPath, 'a') : null;
  electronChild = spawn(electronCommand, ['.'], {
    cwd: electronDir,
    env: cleanEnv,
    detached: detach,
    stdio: detach ? ['ignore', electronLogFd, electronLogFd] : 'inherit',
  });
  if (electronLogFd !== null) closeSync(electronLogFd);

  if (detach) {
    electronChild.unref();
    console.log(
      `[24hours] Launched detached production workbench (logs: ${daemonLogPath}, ${electronLogPath}).`,
    );
    return;
  }

  electronChild.on('exit', (code) => {
    if (daemonChild && !daemonChild.killed) {
      daemonChild.kill('SIGTERM');
    }
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error('[24hours] Failed to start production desktop workbench:', err);
  process.exit(1);
});
