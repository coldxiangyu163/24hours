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

import runtimeSmoke from './runtime-smoke.cjs';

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

if (process.argv.includes('--single')) {
  const label = process.argv[process.argv.indexOf('--single') + 1] || 'runtime';
  runtimeSmoke.runSingleRuntimeCheck(label, process.argv[process.argv.indexOf('--single') + 2])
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
    ['--no-sandbox', '--disable-gpu', '--ozone-platform=headless', electronMainScript],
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
