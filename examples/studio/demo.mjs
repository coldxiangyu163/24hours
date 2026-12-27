#!/usr/bin/env node
// An isolated, scripted delivery exercise. No model, host daemon, scheduler or external service is used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runCli } from '../../packages/cli/dist/index.js';

const id = 'demo.list-titles';
const actor = process.argv[2] === '--demo-pane';
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)$/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, '.gitconfig-demo-unused'),
  },
}).trim();

async function until(read, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await delay(40);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for the isolated delivery exercise.');
}

function cli(env) {
  const url = new URL(env.TWENTYFOUR_API_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.ok(url.port && url.port !== '24042');
  return async (...args) => {
    let output, error;
    const code = await runCli([...args, '--json'], { env, stdout: line => { output = line; }, stderr: line => { error = line; } });
    if (code !== 0) throw new Error(error ?? 'Demo CLI failed');
    return JSON.parse(output);
  };
}

async function pane() {
  const env = process.env;
  const role = env.TWENTYFOUR_PANE_ROLE;
  const root = realpathSync(env.DEMO_ROOT);
  assert.ok(role === 'dev' || role === 'review');
  assert.equal(env.DEMO_URL, env.TWENTYFOUR_API_URL);
  assert.equal(readFileSync(join(root, 'instance'), 'utf8'), env.DEMO_SESSION);
  assert.ok(env.TWENTYFOUR_HOOK_TOKEN && env.TWENTYFOUR_PANE_ID);
  const call = cli(env);
  const respond = async input => {
    const receipt = await until(async () => {
      const current = await call('orders', 'show', id);
      const transport = role === 'dev' ? current.delivery : current.reviewers[0].delivery;
      return transport.status === 'delivered' && current;
    });
    const message = role === 'dev' ? receipt.delivery : receipt.reviewers[0].delivery;
    const pointer = join(root, 'data', 'handoffs', message.id + '.md');
    const prompt = input.includes(pointer) ? readFileSync(pointer, 'utf8') : input;
    assert.ok(prompt.includes(receipt.attemptId));
    assert.equal(receipt.executor, '24hours');
    const { task } = await call('tasks', 'show', receipt.taskId);
    const checkout = realpathSync(task.worktreePath);
    assert.equal(dirname(checkout), realpathSync(join(root, 'trees')));
    const attempt = ['--attempt', receipt.attemptId];
    if (role === 'dev') {
      await call('orders', 'ack', id, ...attempt);
      const pattern = receipt.attempt === 1 ? '/^\\d+、/' : '/^(?:\\d+、|\\d+\\.\\s+)/';
      writeFileSync(join(checkout, 'title.cjs'), "module.exports = text => text.replace(" + pattern + ", '');\n");
      git(checkout, 'add', '--', 'title.cjs');
      git(checkout, 'commit', '-m', 'Normalize list markers, attempt ' + receipt.attempt);
      await call('orders', 'submit', id, ...attempt, '--sha', git(checkout, 'rev-parse', 'HEAD'),
        '--message', 'Normalize pasted list markers.', '--risk', 'This example does not exercise native input methods.');
    } else {
      const head = git(checkout, 'rev-parse', 'HEAD');
      assert.equal(head, receipt.candidateSha);
      assert.equal(git(checkout, 'diff', '--name-only', receipt.baseSha, head), 'title.cjs');
      assert.equal(git(checkout, 'rev-parse', 'HEAD:check.cjs'), receipt.measurements[0].tests[0].blob);
      // A separate process checks additional titles independently from the frozen test command.
      execFileSync(process.execPath, ['-e', [
        "const f = require('./title.cjs'), assert = require('node:assert/strict')",
        "assert.equal(f('29. Task'), 'Task')", "assert.equal(f('8、检查'), '检查')", "assert.equal(f('1.0.2 release'), '1.0.2 release')",
      ].join(';')], { cwd: checkout });
      await call('orders', 'review', id, 'approved', ...attempt, '--sha', head,
        '--message', 'Extra cases passed. Only title.cjs changed and the test blob is intact.');
    }
    writeFileSync(join(root, role + '-' + receipt.attempt), 'ok');
  };

  process.stdin.setRawMode(true);
  process.stdout.write('\x1b[?2004h');
  process.stdin.setEncoding('utf8');
  let buffer = '';
  process.stdin.on('data', chunk => {
    buffer += chunk;
    if (!buffer.includes('\r')) return;
    const input = buffer;
    buffer = '';
    respond(input).catch(e => writeFileSync(join(root, 'error'), e.message));
  });
  writeFileSync(join(root, role + '-ready'), 'ok');
}

async function exercise() {
  const { startDaemonServer } = await import('../../packages/daemon/dist/server.js');
  const root = realpathSync(mkdtempSync(join(tmpdir(), '24h-studio-')));
  const repo = join(root, 'sample');
  const token = randomUUID();
  const session = randomUUID();
  let daemon;
  try {
    mkdirSync(repo);
    writeFileSync(join(root, 'instance'), session);
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'Local example');
    git(repo, 'config', 'user.email', 'example@24hours.local');
    writeFileSync(join(repo, 'title.cjs'), 'module.exports = text => text;\n');
    writeFileSync(join(repo, 'check.cjs'), [
      "const title = require('./title.cjs');",
      "const items = [['1、修复', '修复'], ['2. Verify', 'Verify'], ['1.2.3 release', '1.2.3 release']];",
      "const errors = items.filter(([input, expected]) => title(input) !== expected).length;",
      "console.log('24H_METRIC incorrect_titles ' + errors);",
      'process.exitCode = errors ? 1 : 0;',
    ].join('\n'));
    git(repo, 'add', '--', 'title.cjs', 'check.cjs');
    git(repo, 'commit', '-m', 'Freeze the input and independent regression check');
    const baseSha = git(repo, 'rev-parse', 'HEAD');
    daemon = await startDaemonServer({
      host: '127.0.0.1', port: 0, dbPath: ':memory:', dataDir: join(root, 'data'), authToken: token,
      enableWebUi: false, enableAutoStartPanes: false, enableAdvisorWatchdog: false, enablePatrolScheduler: false,
    });
    assert.notEqual(daemon.port, 24042);
    const windows = process.platform === 'win32';
    const launcher = join(root, windows ? 'fixture.cmd' : 'fixture');
    writeFileSync(launcher, windows ? '@echo off\r\n"%DEMO_NODE%" "%DEMO_SCRIPT%" --demo-pane\r\n' :
      '#!/bin/sh\nexec "$DEMO_NODE" "$DEMO_SCRIPT" --demo-pane\n', { mode: 0o755 });
    const workspace = daemon.store.createWorkspace({
      name: 'Local delivery exercise', repoPath: repo, defaultBranch: 'main', worktreeEnabled: true,
      worktreeBaseDir: join(root, 'trees'), mergeAuthority: 'human', reviewMode: 'single', maxReviewRounds: 2,
      verifyCommands: [{ id: 'titles', name: 'Saved titles', command: 'node check.cjs' }],
      // The adapter supplies terminal framing. Both commands point only at this local Node script.
      panes: ['dev', 'review'].map((role, order) => ({
        name: role, role, order, adapterId: 'pi', command: launcher, autoRestart: false, persistent: false,
        permissionScope: role === 'review' ? 'read-only' : 'workspace-write',
        env: { DEMO_ROOT: root, DEMO_URL: daemon.url, DEMO_SCRIPT: import.meta.filename, DEMO_NODE: process.execPath, DEMO_SESSION: session },
      })),
    });
    const ready = file => until(() => {
      if (existsSync(join(root, 'error'))) throw new Error(readFileSync(join(root, 'error'), 'utf8'));
      return existsSync(join(root, file));
    });
    const idle = pane => daemon.ptyManager.handleHookEvent({ workspaceId: workspace.id, paneId: pane.id, event: 'Stop' });
    for (const p of workspace.panes) {
      daemon.ptyManager.startPane(workspace.id, p.id);
      await ready(p.role + '-ready');
      idle(p);
    }
    const [dev, reviewer] = workspace.panes;
    const call = cli({ TWENTYFOUR_API_URL: daemon.url, TWENTYFOUR_AUTH_TOKEN: token, TWENTYFOUR_WORKSPACE_ID: workspace.id });
    const order = {
      schema: '24hours.order.v1', executor: '24hours', externalId: id, goal: 'Strip list markers without damaging release numbers.',
      allowedPaths: ['title.cjs'], baseSha, developerPaneId: dev.id, reviewerPaneIds: [reviewer.id],
      acceptance: [{ id: 'labels', checkId: 'titles', description: 'No incorrectly normalized titles',
        metric: { key: 'incorrect_titles', unit: 'titles', comparison: 'at_most', target: 0, testFiles: ['check.cjs'] } }],
    };
    const file = join(root, 'order.json');
    writeFileSync(file, JSON.stringify(order));
    const intake = () => call('orders', 'import', '--file', file);
    const show = () => call('orders', 'show', id);
    const initial = await intake();
    assert.equal((await intake()).taskId, initial.taskId);
    await ready('dev-1');
    const first = await show();
    assert.equal(first.status, 'rework');
    assert.equal(first.measurements[0].candidate, 1);
    idle(dev);
    await call('orders', 'retry', id, '--attempt', first.attemptId, '--message', 'Support ordered Markdown lists as well.');
    await ready('dev-2');
    await ready('review-2');
    const accepted = await show();
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.merged, false);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), baseSha);
    assert.equal(accepted.measurements[0].candidate, 0);
    assert.equal(daemon.store.listTasks(workspace.id).length, 1);
    // Explicit local-only merge in the disposable fixture, never in the calling repository.
    await call('tasks', 'merge', accepted.taskId, '--sha', accepted.candidateSha, '--strategy', 'ff-only');
    const result = await show();
    assert.equal(result.merged, true);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), accepted.candidateSha);
    assert.equal(git(repo, 'remote'), '');
    const audit = await call('delivery');
    assert.equal(audit.counts.assignment_write, 2);
    assert.equal(audit.matched, 1);
    assert.equal(audit.repeatedWrites, 0);
    const measurements = [first.measurements[0].baseline, first.measurements[0].candidate, result.measurements[0].candidate];
    if (process.argv.includes('--json')) console.log(JSON.stringify({ scripted: true, order, measurements, receipt: result, audit }, null, 2));
    else {
      console.log('Scripted local exercise · one task, one repair, one independent review');
      console.log('Incorrect titles: ' + measurements.join(' → '));
      console.log('Candidate verified and merged in the temporary repository: ' + result.mergeReceipt.mergedSha);
    }
  } finally {
    try { await daemon?.stop(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
}

if (actor) await pane();
else await exercise();
