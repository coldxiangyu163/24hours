#!/usr/bin/env node
/**
 * electron-vite dev 的入口：macOS 上改用 24hours.app 启动（见 lib/macos-app-bundle.mjs），
 * 菜单栏才显示 24hours。electron-vite 认 ELECTRON_EXEC_PATH；其他平台原样转给 electron-vite。
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureMacAppBundle } from './lib/macos-app-bundle.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...process.env };
const appExe = ensureMacAppBundle(rootDir);
if (appExe && !env.ELECTRON_EXEC_PATH) env.ELECTRON_EXEC_PATH = appExe;

const child = spawn('electron-vite', ['dev', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env,
  shell: process.platform === 'win32',
});
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
