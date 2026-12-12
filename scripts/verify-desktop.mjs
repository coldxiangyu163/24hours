#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { globSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const WebSocket = createRequire(new URL('../packages/daemon/package.json', import.meta.url))('ws');
const { version } = require('../package.json');
const packaged = process.argv.includes('--packaged');
const dir = join(root, 'release', version);
const mac = process.platform === 'darwin';
const executable = mac ? 'mac*/24hours.app/Contents/MacOS/24hours'
  : process.platform === 'win32' ? 'win*-unpacked/24hours.exe' : 'linux*-unpacked/24hours';
const candidates = packaged ? globSync(executable, { cwd: dir }) : [];
if (packaged) assert.equal(candidates.length, 1, 'Expected one unpacked 24hours executable');
const bin = packaged ? join(dir, candidates[0]) : require('electron');
const resources = mac ? resolve(dirname(bin), '../Resources') : join(dirname(bin), 'resources');
const temp = mkdtempSync(join(tmpdir(), '24hours-desktop-'));
const env = { ...process.env };
// Do not probe user-installed CLI launchers, which can bootstrap tools or outlive the test desktop.
for (const key of Object.keys(env)) if (/^(TWENTYFOUR_|ELECTRON_|MISE_|APPIMAGE$|PATH$|SHELL$)/i.test(key)) delete env[key];
Object.assign(env, {
  PATH: process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/usr/bin:/bin',
  TWENTYFOUR_PORT: '0', TWENTYFOUR_DB_PATH: ':memory:', TWENTYFOUR_DATA_DIR: temp,
  HOME: temp, USERPROFILE: temp, APPDATA: temp, LOCALAPPDATA: temp,
  XDG_CONFIG_HOME: temp, XDG_DATA_HOME: temp, XDG_CACHE_HOME: temp,
});

function runNode(...args) {
  const result = spawnSync(bin, args, {
    cwd: temp, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(result.status, 0, String(result.error ?? result.stderr));
  return result.stdout;
}

async function startDesktop() {
  const child = spawn(bin, [
    '--no-sandbox', '--disable-gpu', '--headless', '--ozone-platform=headless',
    '--remote-debugging-port=0', '--user-data-dir=' + temp, ...(packaged ? [] : [root]),
  ], { env, cwd: temp, stdio: ['ignore', 'inherit', 'inherit'] });
  const exit = once(child, 'exit');
  const timeout = AbortSignal.timeout(30_000);
  let socket;
  try {
    // Only connect to the ephemeral DevTools port created in this isolated profile.
    const portFile = join(temp, 'DevToolsActivePort');
    let page;
    while (!page) {
      if (child.exitCode !== null || child.signalCode) throw new Error('Desktop exited before creating its window');
      await delay(100, undefined, { signal: timeout });
      let port;
      try { port = Number(readFileSync(portFile, 'utf8').split('\n')[0]); }
      catch (err) { if (err.code === 'ENOENT') continue; throw err; }
      if (!port) continue;
      const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list', {
        signal: timeout, headers: { Connection: 'close' },
      })).json();
      page = targets.find(t => t.type === 'page' && t.url.startsWith('file:'));
    }
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await once(socket, 'open', { signal: timeout });
    const expression = `(async () => {
      while (!document.querySelector('[data-testid="app-shell"]')) await new Promise(r => setTimeout(r, 50));
      const info = await window.twentyFourHours.getDaemonInfo();
      return [info.connected, info.mode, info.dbPath, info.dataDir];
    })()`;
    socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    const [message] = await once(socket, 'message', { signal: timeout });
    const result = JSON.parse(message.toString());
    assert.deepEqual(result.result?.result?.value, [true, 'embedded', ':memory:', temp], message.toString());
    socket.send(JSON.stringify({ id: 2, method: 'Page.close' }));
    const [code] = await once(child, 'exit', { signal: timeout });
    assert.equal(code, 0, 'Desktop failed to shut down cleanly');
    console.log('Desktop, preload bridge and embedded daemon OK');
  } finally {
    // A descendant may still hold the debugging socket after the main process exits.
    socket?.terminate();
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await exit;
  }
}

try {
  if (packaged) {
    for (const file of globSync('*', { cwd: dir })) {
      const stat = statSync(join(dir, file));
      if (stat.isFile()) console.log(file, stat.size, 'bytes');
    }
    const pty = join(resources, 'app.asar.unpacked', 'node_modules', 'node-pty');
    const files = globSync('**/*', { cwd: pty });
    for (const file of files) {
      const stat = statSync(join(pty, file));
      if (stat.isFile()) console.log('node-pty', file, stat.size, 'bytes');
    }
    assert.ok(runNode(join(resources, 'cli/dist/index.js'), '--version').includes(version));
    const output = runNode(join(root, 'scripts/verify-toolchain.mjs'), '--single', 'packaged', pty);
    assert.ok(output.includes('SMOKE_RESULT:'), output);
    console.log(output.trim());
  } else {
    const preload = readFileSync(join(root, 'packages/electron/out/preload/index.cjs'), 'utf8');
    const requires = [...preload.matchAll(/\brequire\(\s*(['"])([^'"]+)\1\s*\)/g)].map(m => m[2]);
    assert.deepEqual(new Set(requires), new Set(['electron']), 'Unexpected sandbox preload dependency');
  }
  await startDesktop();
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
}
