'use strict';

const { DatabaseSync } = require('node:sqlite');
const { resolve } = require('node:path');

function checkPty(pty, timeoutMs = 10_000) {
  const windows = process.platform === 'win32';
  const shell = windows ? 'cmd.exe' : '/bin/sh';
  const args = windows ? ['/d', '/q'] : [];
  return new Promise((accept, reject) => {
    const proc = pty.spawn(shell, args, {
      name: 'xterm-256color', cols: 80, rows: 24, cwd: process.cwd(), env: process.env,
    });
    let output = '';
    const timer = setTimeout(() => {
      reject(new Error('PTY timed out: ' + JSON.stringify(output)));
      proc.kill();
    }, timeoutMs);
    proc.onData(chunk => { output += chunk; });
    proc.onExit(({ exitCode, signal }) => {
      clearTimeout(timer);
      const lines = output.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/[\r\n]+/);
      if (exitCode !== 0 || signal || !lines.some(line => /^(?:[$#]\s*)?hello$/.test(line.trim()))) {
        reject(new Error('PTY exit ' + exitCode + ', signal ' + signal + ': ' + JSON.stringify(output)));
      } else {
        accept('hello');
      }
    });
    // Require a complete output line so the terminal echoing our input cannot pass the probe.
    proc.write('echo hello\rexit 0\r');
  });
}

async function runSingleRuntimeCheck(label, ptyDir = resolve(__dirname, '../packages/daemon/node_modules/node-pty')) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE smoke (id INTEGER PRIMARY KEY, msg TEXT NOT NULL)');
    db.prepare('INSERT INTO smoke (msg) VALUES (?)').run('hello-sqlite');
    if (db.prepare('SELECT msg FROM smoke WHERE id = 1').get()?.msg !== 'hello-sqlite') {
      throw new Error('SQLite roundtrip failed');
    }
  } finally {
    db.close();
  }
  return {
    label, node: process.versions.node, modulesAbi: process.versions.modules,
    electron: process.versions.electron ?? null, sqlite: 'node:sqlite (DatabaseSync) OK',
    ptyOutput: await checkPty(require(ptyDir)),
  };
}

module.exports = { checkPty, runSingleRuntimeCheck };
