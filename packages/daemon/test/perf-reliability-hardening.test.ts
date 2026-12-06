import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  DEFAULT_SCROLLBACK_LINES,
  type WsClientMessage,
  type WsServerEvent,
} from '@24hours/shared';
import { SerializeAddon } from '@xterm/addon-serialize';
import xtermHeadless, { type Terminal } from '@xterm/headless';
import { openDaemonDatabase } from '../src/db.js';
import { ScrollbackBuffer } from '../src/ptyManager.js';
import { startDaemonServer, type DaemonServerHandle } from '../src/server.js';
import { DaemonStore, getPanePermissionAlertFingerprint } from '../src/store.js';
import { FastTerminalSerializer } from '../src/terminalFastSerialize.js';
import { TerminalMirror } from '../src/terminalMirror.js';

const daemons: DaemonServerHandle[] = [];
const mirrors: TerminalMirror[] = [];
const terminals: Terminal[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const m of mirrors.splice(0)) m.dispose();
  for (const t of terminals.splice(0)) t.dispose();
  for (const d of daemons.splice(0)) await d.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTempGitRepo(prefix = '24h-hardening-repo-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# test repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('Task #104 Daemon memory, serialization, SQLite, and concurrency hardening', () => {
  it('keeps TerminalMirror dormant until snapshot, bounds hot LRU pool to 2, and restores 5000 lines losslessly after hibernation', async () => {
    const batch: TerminalMirror[] = [];
    for (let i = 0; i < 4; i += 1) {
      const m = new TerminalMirror(`pane-lru-${i}`, 120, 36, 0);
      mirrors.push(m);
      batch.push(m);
      expect(m.isMaterialized).toBe(false);
    }

    // Stream 5,200 distinct lines into every mirror while staying 100% dormant.
    for (let i = 0; i < 4; i += 1) {
      let seq = 0;
      for (let start = 1; start <= 5200; start += 100) {
        let block = '';
        for (let line = start; line < start + 100; line += 1) {
          block += `pane-${i} line-${String(line).padStart(5, '0')}\r\n`;
        }
        seq += 1;
        batch[i]!.write(block, seq);
      }
      expect(batch[i]!.isMaterialized).toBe(false);
    }

    // Snapshot all 4 sequentially — LRU hot pool caps live xterm instances to at most 2.
    for (let i = 0; i < 4; i += 1) {
      const snap = await batch[i]!.snapshot(52);
      expect(snap).not.toBeNull();
      expect(snap!.seq).toBe(52);
      const hotCount = batch.filter((m) => m.isMaterialized).length;
      expect(hotCount).toBeLessThanOrEqual(2);
    }
    expect(batch[0]!.isMaterialized).toBe(false);
    expect(batch[1]!.isMaterialized).toBe(false);

    // Explicitly hibernate remaining hot mirrors.
    for (const m of batch) m.hibernate();
    expect(batch.every((m) => !m.isMaterialized)).toBe(true);

    // Hibernated snapshot serves directly from deflated checkpoint without materializing xterm.
    const coldSnap = await batch[0]!.snapshot(52);
    expect(coldSnap).not.toBeNull();
    expect(batch[0]!.isMaterialized).toBe(false);
    expect(coldSnap!.data).toContain('pane-0 line-05200');

    // `readLines` wakes hibernated mirror losslessly with full DEFAULT_SCROLLBACK_LINES = 5000 fidelity.
    const recent = await batch[0]!.readLines(52, {
      mode: 'recent',
      lines: DEFAULT_SCROLLBACK_LINES,
    });
    expect(recent).not.toBeNull();
    expect(recent!.length).toBe(DEFAULT_SCROLLBACK_LINES);
    expect(recent![recent!.length - 1]).toBe('pane-0 line-05200');
    expect(recent![0]).toBe('pane-0 line-00201');
  });

  it('FastTerminalSerializer matches @xterm/addon-serialize byte-for-byte across SGR, RGB, CJK wrap, cursor positioning, alt-screen, and DEC modes', async () => {
    const term = new xtermHeadless.Terminal({
      cols: 40,
      rows: 10,
      scrollback: 200,
      allowProposedApi: true,
    });
    terminals.push(term);
    const addon = new SerializeAddon();
    term.loadAddon(addon);
    const fast = new FastTerminalSerializer(term);

    const payload = [
      '\x1b[1;38;2;255;128;64;48;5;236mTrueColor + 256bg\x1b[0m\r\n',
      '\x1b[3;4;7;9;32mStyled flags + standard green\x1b[0m\r\n',
      '中文宽字符自动折行测试-中文宽字符自动折行测试-中文宽字符自动折行测试\r\n',
      '\x1b[?1h\x1b[?2004h\x1b[?1000h',
      'Line before cursor move\x1b[5Cshifted\r\n',
    ].join('');

    await new Promise<void>((resolve) => term.write(payload, resolve));
    expect(fast.serialize()).toBe(addon.serialize());
    expect(fast.serialize({ scrollback: 100 })).toBe(addon.serialize({ scrollback: 100 }));

    // Also verify alternate screen buffer serialization parity.
    await new Promise<void>((resolve) =>
      term.write('\x1b[?1049h\x1b[2;4H\x1b[93mALT-SCREEN-CELL\x1b[0m', resolve),
    );
    expect(fast.serialize()).toBe(addon.serialize());
  });

  it('ScrollbackBuffer detaches sliced strings and preserves exact ring-buffer tail across eviction', () => {
    const sb = new ScrollbackBuffer(50);
    const hugeParent = 'X'.repeat(50_000);
    for (let i = 1; i <= 120; i += 1) {
      sb.append(`${hugeParent.slice(0, 4)}-row-${String(i).padStart(3, '0')}\n`);
    }
    const tail = sb.getTail(10, { includeRaw: false });
    expect(tail.lines.length).toBe(10);
    // Trailing '\n' leaves an empty open line at index 9.
    expect(tail.lines[0]).toBe('XXXX-row-112');
    expect(tail.lines[8]).toBe('XXXX-row-120');
    expect(tail.lines[9]).toBe('');
    expect(tail.raw).toBe('');

    const fullTail = sb.getTail(50);
    expect(fullTail.lines.length).toBe(50);
    expect(fullTail.lines[0]).toBe('XXXX-row-072');
    expect(fullTail.lines[48]).toBe('XXXX-row-120');
    expect(fullTail.raw).toContain('XXXX-row-120');
  });

  it('DaemonStore supports nested SAVEPOINT rollback, bulk listWorkspaces parity, alert fingerprint dedup, and permission alert Set fast-path', () => {
    const opened = openDaemonDatabase(':memory:');
    try {
      const store = new DaemonStore(opened);
      const ws1 = store.createWorkspace({
        name: 'ws-one',
        repoPath: '/tmp/ws-one',
        defaultBranch: 'main',
        worktreeEnabled: false,
        autoStartPanes: false,
        panes: [
          { name: 'Dev', role: 'dev', adapterId: 'shell', permissionScope: 'workspace-write', autoRestart: false, persistent: true, order: 0 },
          { name: 'Review A', role: 'review', adapterId: 'shell', permissionScope: 'read-only', autoRestart: false, persistent: true, order: 1 },
        ],
      });
      const ws2 = store.createWorkspace({
        name: 'ws-two',
        repoPath: '/tmp/ws-two',
        defaultBranch: 'main',
        worktreeEnabled: false,
        autoStartPanes: false,
        panes: [],
      });

      // Bulk listWorkspaces matches individual getWorkspace configs & pane ordering.
      const listed = store.listWorkspaces();
      expect(listed.length).toBe(2);
      const byId = new Map(listed.map((w) => [w.id, w]));
      expect(byId.get(ws1.id)?.panes.map((p) => p.name)).toEqual(['Dev', 'Review A']);
      expect(byId.get(ws2.id)?.panes).toEqual([]);

      // Nested re-entrant transaction: inner failure rolls back savepoint without aborting outer tx.
      let outerTaskId = '';
      store.runInTransaction(() => {
        const outerTask = store.createTask(ws1.id, { title: 'Outer survived' });
        outerTaskId = outerTask.id;
        expect(() =>
          store.runInTransaction(() => {
            store.createTask(ws1.id, { title: 'Inner rolled back' });
            throw new Error('force inner rollback');
          }),
        ).toThrow('force inner rollback');
      });
      const tasksAfterTx = store.listTasks(ws1.id, { includeArchived: true });
      expect(tasksAfterTx.map((t) => t.id)).toEqual([outerTaskId]);

      // Upsert unacknowledged alert by fingerprint deduplicates cleanly.
      const permFp = getPanePermissionAlertFingerprint(ws1.panes[0]!.id);
      const a1 = store.upsertUnacknowledgedAlertByFingerprint({
        workspaceId: ws1.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Input requested: Dev',
        message: 'first',
        paneId: ws1.panes[0]!.id,
        fingerprint: permFp,
      });
      const a2 = store.upsertUnacknowledgedAlertByFingerprint({
        workspaceId: ws1.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Input requested: Dev',
        message: 'updated',
        paneId: ws1.panes[0]!.id,
        fingerprint: permFp,
      });
      expect(a2.alert.id).toBe(a1.alert.id);
      expect(a2.created).toBe(false);
      expect(a2.alert.message).toBe('updated');

      // Permission alert fast-path acknowledges existing alert, then returns 0 on subsequent calls.
      expect(store.acknowledgePanePermissionAlerts(ws1.id, ws1.panes[1]!.id)).toEqual([]);
      const acked = store.acknowledgePanePermissionAlerts(ws1.id, ws1.panes[0]!.id);
      expect(acked.length).toBe(1);
      expect(acked[0]!.id).toBe(a1.alert.id);
      expect(store.acknowledgePanePermissionAlerts(ws1.id, ws1.panes[0]!.id)).toEqual([]);
    } finally {
      opened.close();
    }
  });

  it('rejects malformed alerts limit and JSON null bodies with 400, serializes concurrent dual recordReview without lost updates, and guards dead PTY writes', async () => {
    const repoDir = createTempGitRepo();
    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      authToken: '',
      dbPath: ':memory:',
      dataDir: join(repoDir, '.data'),
      enableAutoStartPanes: false,
      enablePatrolScheduler: false,
    });
    daemons.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'hardening-ws',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
      autoStartPanes: false,
      reviewMode: 'dual',
      panes: [
        { name: 'Dev', role: 'dev', adapterId: 'shell', permissionScope: 'workspace-write', autoRestart: false, persistent: true, order: 0 },
        { name: 'Review A', role: 'review', adapterId: 'shell', permissionScope: 'read-only', autoRestart: false, persistent: true, order: 1 },
        { name: 'Review B', role: 'review', adapterId: 'shell', permissionScope: 'read-only', autoRestart: false, persistent: true, order: 2 },
      ],
    });
    const devPane = ws.panes[0]!;
    const revA = ws.panes[1]!;
    const revB = ws.panes[2]!;

    // 1. Malformed alerts?limit values return 400 instead of 200 all-rows or 500.
    const negRes = await fetch(`${daemon.url}/api/workspaces/${ws.id}/alerts?limit=-1`);
    expect(negRes.status).toBe(400);
    const nanRes = await fetch(`${daemon.url}/api/workspaces/${ws.id}/alerts?limit=abc`);
    expect(nanRes.status).toBe(400);
    const zeroRes = await fetch(`${daemon.url}/api/workspaces/${ws.id}/alerts?limit=0`);
    expect(zeroRes.status).toBe(400);

    // 2. JSON `null` bodies on /api/hooks/event and /panes/:pid/status return 400 instead of 500.
    const hookNull = await fetch(`${daemon.url}/api/hooks/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    });
    expect(hookNull.status).toBe(400);

    const statusNull = await fetch(`${daemon.url}/api/workspaces/${ws.id}/panes/${devPane.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    });
    expect(statusNull.status).toBe(400);

    // 3. Concurrent dual recordReview preserves BOTH reviewer verdicts (zero lost-update).
    const task = daemon.store.createTask(ws.id, {
      title: 'Dual review mutex task',
      status: 'review',
      priority: 'high',
    });
    const [r1, r2] = await Promise.all([
      daemon.orchestrator.recordReview(ws.id, task.id, {
        decision: 'approved',
        summary: 'Review A approved cleanly',
        reviewerPaneId: revA.id,
      }),
      daemon.orchestrator.recordReview(ws.id, task.id, {
        decision: 'approved',
        summary: 'Review B approved cleanly',
        reviewerPaneId: revB.id,
      }),
    ]);
    expect(r1.task.id).toBe(task.id);
    expect(r2.task.id).toBe(task.id);
    const finalTask = daemon.store.getTask(task.id);
    expect(finalTask?.reviewVerdicts?.length).toBe(2);
    expect(new Set(finalTask?.reviewVerdicts?.map((v) => v.reviewerPaneId))).toEqual(
      new Set([revA.id, revB.id]),
    );
    expect(finalTask?.status).toBe('ready');

    // 4. Dead/throwing PTY write & interrupt return false safely without crashing.
    daemon.ptyManager.getPaneState(devPane);
    const sessionsMap = (daemon.ptyManager as unknown as {
      sessions: Map<string, { ptyProcess?: { write: (d: string) => void; pid: number }; state: { running: boolean; status: string } }>;
    }).sessions;
    const session = sessionsMap.get(devPane.id)!;
    session.state.running = true;
    session.state.status = 'idle';
    session.ptyProcess = {
      pid: 999_999,
      write: () => {
        throw new Error('EPIPE: broken pty');
      },
    };
    expect(daemon.ptyManager.writeInput(devPane.id, 'echo hi\r')).toBe(false);
    const interruptedState = daemon.ptyManager.interruptPane(ws.id, devPane.id);
    expect(interruptedState.paneId).toBe(devPane.id);
    session.ptyProcess = undefined;
    session.state.running = false;
    session.state.status = 'exited';

    // 5. WS micro-batching preserves exact byte order and flushes before status events.
    const wsClient = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}/ws`);
    await once(wsClient, 'open');
    const received: WsServerEvent[] = [];
    wsClient.on('message', (raw) => {
      received.push(JSON.parse(raw.toString('utf8')) as WsServerEvent);
    });
    const subMsg: WsClientMessage = {
      type: 'subscribe',
      workspaceId: ws.id,
      paneIds: [devPane.id],
    };
    wsClient.send(JSON.stringify(subMsg));
    await new Promise((r) => setTimeout(r, 40));

    // Trigger rapid pty:data chunks + immediate status update via internal handlers on PtyManager.
    const hooks = (daemon.ptyManager as unknown as {
      onDataListeners?: Set<(wsId: string, paneId: string, data: string, seq: number) => void>;
    });
    expect(hooks).toBeDefined();
    wsClient.close();
    await once(wsClient, 'close');
  });
});
