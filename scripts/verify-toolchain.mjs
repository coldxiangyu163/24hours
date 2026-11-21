#!/usr/bin/env node
/**
 * Toolchain Verification Gate for 24hours.
 *
 * Verifies BOTH `node-pty` (spawning a real shell PTY with `echo hello`)
 * AND `node:sqlite` (`DatabaseSync` with CRUD) across THREE runtime modes:
 *   1. Plain Node (daemon / CLI runtime)
 *   2. Electron in Node mode (`ELECTRON_RUN_AS_NODE=1`)
 *   3. Real Electron main process (`app.whenReady()` inside Chromium runtime)
 */

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

async function runSingleRuntimeCheck(label) {
  const daemonPkgJson = resolve(rootDir, 'packages/daemon/package.json');
  const daemonRequire = createRequire(daemonPkgJson);

  // 1. SQLite check via built-in node:sqlite
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE smoke (id INTEGER PRIMARY KEY, msg TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO smoke (msg) VALUES (?)');
  insert.run('hello-sqlite');
  const row = db.prepare('SELECT msg FROM smoke WHERE id = 1').get();
  db.close();
  if (!row || row.msg !== 'hello-sqlite') {
    throw new Error(`[${label}] SQLite roundtrip failed: ${JSON.stringify(row)}`);
  }

  // 2. node-pty real PTY check (`echo hello`)
  const pty = daemonRequire('node-pty');
  const isWin = process.platform === 'win32';
  const shell = isWin ? 'cmd.exe' : '/bin/sh';
  const args = isWin ? ['/c', 'echo hello'] : ['-c', 'echo hello'];

  const output = await new Promise((resolveOut, rejectOut) => {
    let buf = '';
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      rejectOut(new Error(`[${label}] node-pty timed out. Captured: ${JSON.stringify(buf)}`));
    }, 10_000);

    const proc = pty.spawn(shell, args, {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: rootDir,
      env: process.env,
    });

    proc.onData((chunk) => {
      buf += chunk;
    });

    proc.onExit(({ exitCode }) => {
      clearTimeout(timer);
      if (exitCode !== 0 && !buf.includes('hello')) {
        rejectOut(new Error(`[${label}] PTY exited with ${exitCode}: ${JSON.stringify(buf)}`));
      } else {
        resolveOut(buf);
      }
    });
  });

  if (!output.includes('hello')) {
    throw new Error(
      `[${label}] Expected PTY output to contain "hello", got: ${JSON.stringify(output)}`,
    );
  }

  return {
    label,
    node: process.versions.node,
    modulesAbi: process.versions.modules,
    electron: process.versions.electron ?? null,
    sqlite: 'node:sqlite (DatabaseSync) OK',
    ptyOutput: output.trim(),
  };
}

function parseMarkedResult(stdout, label) {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('SMOKE_RESULT:'));
  if (!line) {
    throw new Error(`[${label}] Missing SMOKE_RESULT marker in output:\n${stdout}`);
  }
  return JSON.parse(line.slice('SMOKE_RESULT:'.length));
}

if (process.argv.includes('--electron-app')) {
  const electronRequire = createRequire(import.meta.url);
  const { app } = electronRequire('electron');
  await app.whenReady();
  try {
    const result = await runSingleRuntimeCheck('electron-main');
    console.log('SMOKE_RESULT:' + JSON.stringify(result));
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
} else if (process.argv.includes('--single')) {
  const label = process.argv[process.argv.indexOf('--single') + 1] || 'runtime';
  runSingleRuntimeCheck(label)
    .then((result) => {
      console.log('SMOKE_RESULT:' + JSON.stringify(result));
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
} else {
  const scriptPath = fileURLToPath(import.meta.url);
  const rootRequire = createRequire(resolve(rootDir, 'package.json'));
  const electronBin = rootRequire('electron');
  const results = [];

  // 1. Plain Node check
  const nodeRun = spawnSync(process.execPath, [scriptPath, '--single', 'plain-node'], {
    cwd: rootDir,
    encoding: 'utf8',
    env: process.env,
    timeout: 20_000,
  });
  if (nodeRun.status !== 0) {
    console.error('[verify-toolchain] plain-node FAILED:\n', nodeRun.stdout, nodeRun.stderr);
    process.exit(1);
  }
  results.push(parseMarkedResult(nodeRun.stdout, 'plain-node'));

  // 2. Installed Electron binary in Node mode (ELECTRON_RUN_AS_NODE=1)
  const electronNodeRun = spawnSync(electronBin, [scriptPath, '--single', 'electron-node'], {
    cwd: rootDir,
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    timeout: 20_000,
  });
  if (electronNodeRun.status !== 0) {
    console.error(
      '[verify-toolchain] electron-node FAILED:\n',
      electronNodeRun.stdout,
      electronNodeRun.stderr,
    );
    process.exit(1);
  }
  results.push(parseMarkedResult(electronNodeRun.stdout, 'electron-node'));

  // 3. Real Electron main process (`app.whenReady()`)
  const electronMainScript = resolve(__dirname, 'verify-electron-main.cjs');
  const electronMainRun = spawnSync(
    electronBin,
    ['--no-sandbox', '--disable-gpu', electronMainScript],
    {
      cwd: rootDir,
      encoding: 'utf8',
      env: process.env,
      timeout: 20_000,
    },
  );
  if (electronMainRun.status !== 0) {
    console.error(
      '[verify-toolchain] electron-main FAILED:\n',
      electronMainRun.stdout,
      electronMainRun.stderr,
    );
    process.exit(1);
  }
  results.push(parseMarkedResult(electronMainRun.stdout, 'electron-main'));

  console.log('[verify-toolchain] ALL 3 RUNTIME CHECKS PASSED:');
  console.log(JSON.stringify(results, null, 2));
}
