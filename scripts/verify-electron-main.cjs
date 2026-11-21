'use strict';

const { app } = require('electron');
const { DatabaseSync } = require('node:sqlite');
const { resolve } = require('node:path');
const pty = require(resolve(__dirname, '../packages/daemon/node_modules/node-pty'));

app.whenReady().then(() => {
  try {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE smoke (id INTEGER PRIMARY KEY, msg TEXT NOT NULL)');
    db.prepare('INSERT INTO smoke (msg) VALUES (?)').run('hello-sqlite');
    const row = db.prepare('SELECT msg FROM smoke WHERE id = 1').get();
    db.close();
    if (!row || row.msg !== 'hello-sqlite') {
      throw new Error('SQLite roundtrip failed: ' + JSON.stringify(row));
    }

    const isWin = process.platform === 'win32';
    const shell = isWin ? 'cmd.exe' : '/bin/sh';
    const args = isWin ? ['/c', 'echo hello'] : ['-c', 'echo hello'];
    const proc = pty.spawn(shell, args, {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: resolve(__dirname, '..'),
      env: process.env,
    });

    let buf = '';
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      console.error('electron-main node-pty timed out');
      app.exit(1);
    }, 10_000);

    proc.onData((chunk) => {
      buf += chunk;
    });

    proc.onExit(({ exitCode }) => {
      clearTimeout(timer);
      if (exitCode !== 0 && !buf.includes('hello')) {
        console.error('electron-main PTY exited with', exitCode, buf);
        app.exit(1);
        return;
      }
      console.log(
        'SMOKE_RESULT:' +
          JSON.stringify({
            label: 'electron-main',
            node: process.versions.node,
            modulesAbi: process.versions.modules,
            electron: process.versions.electron,
            sqlite: 'node:sqlite (DatabaseSync) OK',
            ptyOutput: buf.trim(),
          }),
      );
      app.exit(0);
    });
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
