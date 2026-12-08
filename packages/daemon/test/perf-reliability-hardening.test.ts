import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  DEFAULT_SCROLLBACK_LINES,
  type ListWorkspacesResponse,
  type WsClientMessage,
  type WsPtyDataEvent,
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
const httpServers: HttpServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const srv of httpServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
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
  it('keeps TerminalMirror dormant until snapshot, bounds hot LRU pool to 2 (sequential & concurrent), preserves custom tab stops, and restores 5000 lines losslessly', async () => {
    const batch: TerminalMirror[] = [];
    for (let i = 0; i < 4; i += 1) {
      const m = new TerminalMirror(`pane-lru-${i}`, 120, 36, 0);
      mirrors.push(m);
      batch.push(m);
      expect(m.isMaterialized).toBe(false);
    }

    // Stream 5,200 distinct lines into batch[0] (full DEFAULT_SCROLLBACK_LINES lossless restore)
    // and 200 distinct lines into batch[1..3] (LRU eviction & concurrent wake without 4x redundant 5k parses).
    const lineCounts = [5200, 200, 200, 200];
    const lastSeqs: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      let seq = 0;
      const totalLines = lineCounts[i]!;
      for (let start = 1; start <= totalLines; start += 100) {
        let block = '';
        for (let line = start; line < start + 100; line += 1) {
          block += `pane-${i} line-${String(line).padStart(5, '0')}\r\n`;
        }
        seq += 1;
        batch[i]!.write(block, seq);
      }
      lastSeqs.push(seq);
      expect(batch[i]!.isMaterialized).toBe(false);
    }

    // Snapshot all 4 sequentially — LRU hot pool caps live xterm instances to at most 2.
    for (let i = 0; i < 4; i += 1) {
      const snap = await batch[i]!.snapshot(lastSeqs[i]!);
      expect(snap).not.toBeNull();
      expect(snap!.seq).toBe(lastSeqs[i]!);
      const hotCount = batch.filter((m) => m.isMaterialized).length;
      expect(hotCount).toBeLessThanOrEqual(2);
    }
    expect(batch[0]!.isMaterialized).toBe(false);
    expect(batch[1]!.isMaterialized).toBe(false);

    // Explicitly hibernate remaining hot mirrors.
    for (const m of batch) m.hibernate();
    expect(batch.every((m) => !m.isMaterialized)).toBe(true);

    // Hibernated snapshot serves directly from deflated checkpoint without materializing xterm.
    const coldSnap = await batch[0]!.snapshot(lastSeqs[0]!);
    expect(coldSnap).not.toBeNull();
    expect(batch[0]!.isMaterialized).toBe(false);
    expect(coldSnap!.data).toContain('pane-0 line-05200');

    // `readLines` wakes hibernated mirror losslessly with full DEFAULT_SCROLLBACK_LINES = 5000 fidelity.
    const recent = await batch[0]!.readLines(lastSeqs[0]!, {
      mode: 'recent',
      lines: DEFAULT_SCROLLBACK_LINES,
    });
    expect(recent).not.toBeNull();
    expect(recent!.length).toBe(DEFAULT_SCROLLBACK_LINES);
    expect(recent![recent!.length - 1]).toBe('pane-0 line-05200');
    expect(recent![0]).toBe('pane-0 line-00201');

    // Concurrent wake of 4 dormant mirrors via Promise.all must settle back to <= 2 hot mirrors.
    for (const m of batch) m.hibernate();
    for (let i = 0; i < 4; i += 1) {
      batch[i]!.write(`concurrent-wake-${i}\r\n`, lastSeqs[i]! + 1);
    }
    const concurrentSnaps = await Promise.all(batch.map((m, i) => m.snapshot(lastSeqs[i]! + 1)));
    expect(concurrentSnaps.every((s, i) => s !== null && s.seq === lastSeqs[i]! + 1)).toBe(true);
    await vi.waitFor(
      () => {
        expect(batch.filter((m) => m.isMaterialized).length).toBeLessThanOrEqual(2);
      },
      { interval: 5 },
    );

    // Custom tab stops survive hibernate -> wake with zero column drift.
    const tabMirror = new TerminalMirror('pane-custom-tabs', 40, 10, 0);
    mirrors.push(tabMirror);
    // Clear all stops, set custom stops at 1-based columns 5 (idx 4) and 13 (idx 12), return to col 1.
    tabMirror.write('\x1b[3g\x1b[5G\x1bH\x1b[13G\x1bH\x1b[1Gready\r\n', 1);
    const beforeHibernate = await tabMirror.snapshot(1);
    expect(beforeHibernate).not.toBeNull();
    expect(tabMirror.hibernate()).toBe(true);
    expect(tabMirror.isMaterialized).toBe(false);

    // Append tab-delimited text while dormant, then wake and verify exact column alignment.
    tabMirror.write('A\tB\tC\r\n', 2);
    const tabLines = await tabMirror.readLines(2, { mode: 'recent', lines: 5 });
    expect(tabLines).not.toBeNull();
    expect(tabLines![tabLines!.length - 1]).toBe('A   B       C');
  }, 15_000);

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

  it('DaemonStore supports nested SAVEPOINT rollback, bulk listWorkspaces parity, alert upsert Set tracking, and deletePane/deleteWorkspace cleanup', () => {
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
        panes: [
          { name: 'Dev 2', role: 'dev', adapterId: 'shell', permissionScope: 'workspace-write', autoRestart: false, persistent: true, order: 0 },
        ],
      });

      // Bulk listWorkspaces matches individual getWorkspace configs & pane ordering.
      const listed = store.listWorkspaces();
      expect(listed.length).toBe(2);
      const byId = new Map(listed.map((w) => [w.id, w]));
      expect(byId.get(ws1.id)?.panes.map((p) => p.name)).toEqual(['Dev', 'Review A']);
      expect(byId.get(ws2.id)?.panes.map((p) => p.name)).toEqual(['Dev 2']);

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

      // In-place UPDATE via upsertUnacknowledgedAlertByFingerprint syncs permission alert tracking Set.
      const permFp = getPanePermissionAlertFingerprint(ws1.panes[0]!.id);
      const a0 = store.createAlert({
        workspaceId: ws1.id,
        kind: 'pane_stalled',
        severity: 'warning',
        title: 'Initial non-permission alert',
        message: 'initial',
        paneId: ws1.panes[0]!.id,
        fingerprint: permFp,
      });
      // Re-upserting same fingerprint as `human_input_needed` hits the UPDATE branch.
      const a2 = store.upsertUnacknowledgedAlertByFingerprint({
        workspaceId: ws1.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Input requested: Dev',
        message: 'updated via upsert',
        paneId: ws1.panes[0]!.id,
        fingerprint: permFp,
      });
      expect(a2.alert.id).toBe(a0.id);
      expect(a2.created).toBe(false);
      expect(a2.alert.message).toBe('updated via upsert');

      // Permission alert fast-path acknowledges the updated alert, then returns [] on subsequent calls.
      expect(store.acknowledgePanePermissionAlerts(ws1.id, ws1.panes[1]!.id)).toEqual([]);
      const acked = store.acknowledgePanePermissionAlerts(ws1.id, ws1.panes[0]!.id);
      expect(acked.length).toBe(1);
      expect(acked[0]!.id).toBe(a0.id);
      expect(store.acknowledgePanePermissionAlerts(ws1.id, ws1.panes[0]!.id)).toEqual([]);

      // deletePane & deleteWorkspace clean up permission tracking Set cleanly.
      const trackingSet = (store as unknown as { panesWithPermissionAlerts: Set<string> })
        .panesWithPermissionAlerts;
      store.createAlert({
        workspaceId: ws1.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Input requested: Review A',
        message: 'pending',
        paneId: ws1.panes[1]!.id,
        fingerprint: getPanePermissionAlertFingerprint(ws1.panes[1]!.id),
      });
      store.createAlert({
        workspaceId: ws2.id,
        kind: 'human_input_needed',
        severity: 'warning',
        title: 'Input requested: Dev 2',
        message: 'pending',
        paneId: ws2.panes[0]!.id,
        fingerprint: getPanePermissionAlertFingerprint(ws2.panes[0]!.id),
      });
      expect(trackingSet.has(ws1.panes[1]!.id)).toBe(true);
      expect(trackingSet.has(ws2.panes[0]!.id)).toBe(true);
      // Deleting a pane keeps tracking alive while unacked alert still exists in SQLite so the
      // follow-up acknowledgePanePermissionAlerts succeeds and clears the tracking Set.
      expect(store.deletePane(ws1.id, ws1.panes[1]!.id)).toBe(true);
      expect(store.acknowledgePanePermissionAlerts(ws1.id, ws1.panes[1]!.id).length).toBe(1);
      expect(trackingSet.has(ws1.panes[1]!.id)).toBe(false);
      // Deleting a workspace cascades alerts and immediately removes its panes from the Set.
      expect(store.deleteWorkspace(ws2.id)).toBe(true);
      expect(trackingSet.has(ws2.panes[0]!.id)).toBe(false);
    } finally {
      opened.close();
    }
  });

  it('enforces 400 malformed guards, concurrent dual recordReview mutex, archived-task exclusion on GET /api/workspaces, WS micro-batch firstSeq & status ordering, and slow-client 1008 close', async () => {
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

    // 1. Malformed alerts?limit and JSON null bodies return 400 instead of 200/500.
    expect((await fetch(`${daemon.url}/api/workspaces/${ws.id}/alerts?limit=-1`)).status).toBe(400);
    expect((await fetch(`${daemon.url}/api/workspaces/${ws.id}/alerts?limit=abc`)).status).toBe(400);
    expect((await fetch(`${daemon.url}/api/workspaces/${ws.id}/alerts?limit=0`)).status).toBe(400);
    expect(
      (
        await fetch(`${daemon.url}/api/hooks/event`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: 'null',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${daemon.url}/api/workspaces/${ws.id}/panes/${devPane.id}/status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: 'null',
        })
      ).status,
    ).toBe(400);

    // 2. Concurrent dual recordReview preserves BOTH reviewer verdicts (zero lost-update).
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

    // 3. GET /api/workspaces strictly excludes archived tasks even when bound to a pane's activeTaskId.
    const archivedTask = daemon.store.createTask(ws.id, {
      title: 'Archived bound task must stay excluded',
      status: 'active',
    });
    daemon.store.updateTask(ws.id, archivedTask.id, { archived: true });
    daemon.ptyManager.getPaneState(devPane);
    const sessionsMap = (daemon.ptyManager as unknown as {
      sessions: Map<
        string,
        {
          ptyProcess?: { write: (d: string) => void; pid: number };
          state: { running: boolean; status: string; activeTaskId?: string };
        }
      >;
    }).sessions;
    const devSession = sessionsMap.get(devPane.id)!;
    devSession.state.activeTaskId = archivedTask.id;

    const wsListRes = (await (
      await fetch(`${daemon.url}/api/workspaces`)
    ).json()) as ListWorkspacesResponse;
    const summaryTasks = wsListRes.summaries[ws.id]?.tasks ?? [];
    expect(summaryTasks.some((t) => t.id === archivedTask.id)).toBe(false);
    expect(summaryTasks.some((t) => t.id === task.id)).toBe(true);
    devSession.state.activeTaskId = undefined;

    // 4. Dead/throwing PTY write & interrupt do not throw.
    devSession.state.running = true;
    devSession.state.status = 'idle';
    devSession.ptyProcess = {
      pid: 999_999,
      write: () => {
        throw new Error('EPIPE: broken pty');
      },
    };
    expect(daemon.ptyManager.writeInput(devPane.id, 'echo hi\r')).toBe(false);
    expect(daemon.ptyManager.interruptPane(ws.id, devPane.id).paneId).toBe(devPane.id);
    devSession.ptyProcess = undefined;
    devSession.state.running = false;
    devSession.state.status = 'exited';

    // 5. Real WS micro-batching emits contiguous `firstSeq..seq`, preserves order before `pty:status`,
    //    and closes over-limit slow consumers with 1008 instead of silently dropping tail lines.
    const wsLive = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}/ws`);
    await once(wsLive, 'open');
    const received: WsServerEvent[] = [];
    wsLive.on('message', (raw) => {
      received.push(JSON.parse(raw.toString('utf8')) as WsServerEvent);
    });
    wsLive.send(
      JSON.stringify({
        type: 'pty:subscribe',
        paneId: devPane.id,
        includeBuffer: true,
      } satisfies WsClientMessage),
    );
    // Wait until initial replay frame arrives and client promotes to live subscriber.
    await vi.waitFor(() => {
      expect(received.some((e) => e.type === 'pty:data' && e.seq === 0)).toBe(true);
    });
    received.length = 0;

    // Emit 6 rapid chunks + immediate status transition through PtyManager's real server callbacks.
    const callbacks = (
      daemon.ptyManager as unknown as {
        callbacks: {
          onData: (ev: { workspaceId: string; paneId: string; data: string; seq: number; ts: string }) => void;
          onStatus: (ev: { workspaceId: string; paneId: string; state: typeof devSession.state; ts: string }) => void;
        };
      }
    ).callbacks;
    const nowIso = new Date().toISOString();
    for (let seq = 1; seq <= 6; seq += 1) {
      callbacks.onData({
        workspaceId: ws.id,
        paneId: devPane.id,
        data: `[c${seq}]`,
        seq,
        ts: nowIso,
      });
    }
    callbacks.onStatus({
      workspaceId: ws.id,
      paneId: devPane.id,
      state: { ...devSession.state, status: 'working' },
      ts: nowIso,
    });

    await vi.waitFor(() => {
      expect(received.some((e) => e.type === 'pty:status')).toBe(true);
    });
    const statusIdx = received.findIndex((e) => e.type === 'pty:status');
    const dataEvents = received
      .slice(0, statusIdx)
      .filter((e): e is WsPtyDataEvent => e.type === 'pty:data');
    expect(dataEvents.length).toBe(1);
    expect(dataEvents[0]!.firstSeq).toBe(1);
    expect(dataEvents[0]!.seq).toBe(6);
    expect(dataEvents[0]!.data).toBe('[c1][c2][c3][c4][c5][c6]');

    // Slow consumer backpressure (> 16 MiB) closes socket cleanly with 1008 instead of silent drop.
    const wsSlow = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}/ws`);
    await once(wsSlow, 'open');
    wsSlow.send(
      JSON.stringify({
        type: 'pty:subscribe',
        paneId: devPane.id,
        includeBuffer: false,
      } satisfies WsClientMessage),
    );
    await new Promise((r) => setTimeout(r, 30));

    // Mark the server-side socket for wsSlow as backed up beyond 16 MiB.
    const serverSockets = [...daemon.wss.clients];
    const slowServerWs = serverSockets[serverSockets.length - 1]!;
    Object.defineProperty(slowServerWs, 'bufferedAmount', {
      value: 20 * 1024 * 1024,
      configurable: true,
    });

    const slowClosePromise = once(wsSlow, 'close');
    callbacks.onData({
      workspaceId: ws.id,
      paneId: devPane.id,
      data: 'tail-must-trigger-close-not-silent-drop',
      seq: 7,
      ts: new Date().toISOString(),
    });
    callbacks.onStatus({
      workspaceId: ws.id,
      paneId: devPane.id,
      state: { ...devSession.state, status: 'idle' },
      ts: new Date().toISOString(),
    });
    const [closeCode] = (await slowClosePromise) as [number];
    expect(closeCode).toBe(1008);

    wsLive.close();
    await once(wsLive, 'close');
  });

  it('normalizes Git merge locks across repo root, subdirectory, and linked worktree, and handles concurrent same-SHA merge retries idempotently', async () => {
    const repoDir = createTempGitRepo('24h-merge-lock-');
    const externalDir = mkdtempSync(join(tmpdir(), '24h-merge-lock-ext-'));
    tempDirs.push(externalDir);
    const subDir = join(repoDir, 'packages', 'sub');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, '.keep'), '', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add subdir'], { cwd: repoDir, stdio: 'ignore' });
    const wtDir = join(externalDir, 'wt-task');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/idempotent-merge', wtDir, 'main'], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    writeFileSync(join(wtDir, 'feature.txt'), 'merged cleanly\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: wtDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: add feature'], { cwd: wtDir, stdio: 'ignore' });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: wtDir,
      encoding: 'utf8',
    }).trim();

    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      authToken: '',
      dbPath: ':memory:',
      dataDir: join(externalDir, 'data'),
      enableAutoStartPanes: false,
      enablePatrolScheduler: false,
    });
    daemons.push(daemon);

    // 1. Root, subdirectory, and linked worktree all resolve to the exact same git-common-dir lock key.
    const resolveKey = (
      daemon.gitManager as unknown as { resolveRepoLockKey: (p: string) => Promise<string> }
    ).resolveRepoLockKey.bind(daemon.gitManager);
    const [rootKey, subKey, wtKey] = await Promise.all([
      resolveKey(repoDir),
      resolveKey(subDir),
      resolveKey(wtDir),
    ]);
    expect(subKey).toBe(rootKey);
    expect(wtKey).toBe(rootKey);

    // 2. Concurrent same-SHA mergeTask retries (with worktree cleanup) both succeed idempotently.
    const ws = daemon.store.createWorkspace({
      name: 'merge-lock-ws',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      autoStartPanes: false,
      panes: [],
    });
    const task = daemon.store.createTask(ws.id, {
      title: 'Concurrent merge retry task',
      status: 'ready',
      branchName: 'feat/idempotent-merge',
      worktreePath: wtDir,
    });

    const mergeReq = {
      expectedHeadSha: headSha,
      strategy: 'merge' as const,
      cleanupWorktree: true,
      confirmHumanApproval: true,
    };
    const [m1, m2] = await Promise.all([
      daemon.gitManager.mergeTask(ws, task, mergeReq, { actor: 'human' }),
      daemon.gitManager.mergeTask(ws, task, mergeReq, { actor: 'human' }),
    ]);
    expect(m1.result.ok).toBe(true);
    expect(m2.result.ok).toBe(true);
    expect(m2.result.mergedSha).toBe(m1.result.mergedSha);
    expect(m1.task.status).toBe('done');
    expect(m2.task.status).toBe('done');
  });

  it('HTTP patrol streams full-body SHA-256 beyond 2 MiB preview cap so late-body changes trigger instead of quiet', async () => {
    const prefix2MiB = 'A'.repeat(2 * 1024 * 1024);
    let tailByte = '1';
    const srv = createHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write(prefix2MiB);
      res.end(`TAIL-${tailByte}`);
    });
    httpServers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const repoDir = createTempGitRepo('24h-patrol-stream-');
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
      name: 'patrol-stream-ws',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
      autoStartPanes: false,
      panes: [],
    });
    const patrol = daemon.store.createPatrol(ws.id, {
      name: 'Large HTTP Body Patrol',
      kind: 'http_poll',
      url: `http://127.0.0.1:${port}/feed`,
      intervalSeconds: 60,
      enabled: true,
      createTaskOnTrigger: false,
      wakePaneOnTrigger: false,
      dedupWindowSeconds: 0,
    });

    const run1 = await daemon.patrolEngine.runPatrol(ws.id, patrol.id);
    expect(run1.outcome).toBe('triggered');
    expect((run1.outputSnippet ?? '').length).toBeLessThanOrEqual(1000);

    // Same 2 MiB+ body -> quiet
    const run2 = await daemon.patrolEngine.runPatrol(ws.id, patrol.id);
    expect(run2.outcome).toBe('quiet');

    // Change 1 byte AFTER the 2 MiB preview cap -> MUST detect change & trigger!
    tailByte = '2';
    const run3 = await daemon.patrolEngine.runPatrol(ws.id, patrol.id);
    expect(run3.outcome).toBe('triggered');
    expect(run3.outputHash).not.toBe(run1.outputHash);
  });

  it('R3: preserves idempotent merge retries across 21+ task events with both cleaned branch and retained branch + advancing main', async () => {
    const repoDir = createTempGitRepo('24h-r3-merge-events-');
    const externalDir = mkdtempSync(join(tmpdir(), '24h-r3-merge-ext-'));
    tempDirs.push(externalDir);

    // Branch A (cleaned worktree) and Branch B (retained worktree + main advances afterwards)
    const wtA = join(externalDir, 'wt-a');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/r3-cleaned', wtA, 'main'], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    writeFileSync(join(wtA, 'a.txt'), 'branch A\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: wtA, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: branch A'], { cwd: wtA, stdio: 'ignore' });
    const headShaA = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtA, encoding: 'utf8' }).trim();

    const wtB = join(externalDir, 'wt-b');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/r3-retained', wtB, 'main'], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    writeFileSync(join(wtB, 'b.txt'), 'branch B\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: wtB, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: branch B'], { cwd: wtB, stdio: 'ignore' });
    const headShaB = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wtB, encoding: 'utf8' }).trim();

    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      authToken: '',
      dbPath: ':memory:',
      dataDir: join(externalDir, 'data'),
      enableAutoStartPanes: false,
      enablePatrolScheduler: false,
    });
    daemons.push(daemon);

    const ws = daemon.store.createWorkspace({
      name: 'r3-merge-ws',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: true,
      autoStartPanes: false,
      panes: [],
    });

    const seed25Events = (taskId: string) => {
      for (let i = 0; i < 25; i += 1) {
        daemon.store.addTaskEvent({
          workspaceId: ws.id,
          taskId,
          type: 'status_changed',
          actor: 'dev',
          summary: `Historical event #${i + 1}`,
        });
      }
    };

    // Case 1: 25+ prior events + cleanupWorktree=true (source branch deleted) -> retry returns original mergedSha idempotently without GIT_REF_ERROR.
    const taskA = daemon.store.createTask(ws.id, {
      title: 'R3 cleaned branch 25+ events',
      status: 'ready',
      branchName: 'feat/r3-cleaned',
      worktreePath: wtA,
    });
    seed25Events(taskA.id);
    const reqA = {
      expectedHeadSha: headShaA,
      strategy: 'merge' as const,
      cleanupWorktree: true,
      confirmHumanApproval: true,
    };
    const resA1 = await daemon.gitManager.mergeTask(ws, taskA, reqA, { actor: 'human' });
    const resA2 = await daemon.gitManager.mergeTask(ws, taskA, reqA, { actor: 'human' });
    expect(resA2.result.ok).toBe(true);
    expect(resA2.result.mergedSha).toBe(resA1.result.mergedSha);
    const mergedEventsA = daemon.store
      .listTaskEvents(taskA.id, 100)
      .filter((ev) => ev.type === 'merged');
    expect(mergedEventsA.length).toBe(1);

    // Case 2: 25+ prior events + cleanupWorktree=false (source branch retained) + main advances with unrelated commit -> retry keeps original mergedSha & 1 merged audit.
    const taskB = daemon.store.createTask(ws.id, {
      title: 'R3 retained branch main advanced',
      status: 'ready',
      branchName: 'feat/r3-retained',
      worktreePath: wtB,
    });
    seed25Events(taskB.id);
    const reqB = {
      expectedHeadSha: headShaB,
      strategy: 'merge' as const,
      cleanupWorktree: false,
      confirmHumanApproval: true,
    };
    const resB1 = await daemon.gitManager.mergeTask(ws, taskB, reqB, { actor: 'human' });

    // Advance `main` with an unrelated commit after taskB merged.
    writeFileSync(join(repoDir, 'unrelated-main.txt'), 'main moved ahead\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: advance main'], { cwd: repoDir, stdio: 'ignore' });
    const advancedMainSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim();
    expect(advancedMainSha).not.toBe(resB1.result.mergedSha);

    const resB2 = await daemon.gitManager.mergeTask(ws, taskB, reqB, { actor: 'human' });
    expect(resB2.result.ok).toBe(true);
    expect(resB2.result.mergedSha).toBe(resB1.result.mergedSha);
    expect(daemon.store.getTask(taskB.id)?.mergedSha).toBe(resB1.result.mergedSha);
    const mergedEventsB = daemon.store
      .listTaskEvents(taskB.id, 100)
      .filter((ev) => ev.type === 'merged');
    expect(mergedEventsB.length).toBe(1);
  });

  it('R3: preserves custom tab stops beyond narrowed width across 80 -> 40 -> hibernate -> wake -> 80 identically to a continuous terminal', async () => {
    const setupSeq = '\x1b[3g\x1b[61G\x1bH\x1b[1Gready\r\n';
    const probeSeq = `${'X'.repeat(55)}\tY\r\n`;

    // Continuous reference terminal (never hibernates)
    const refTerm = new xtermHeadless.Terminal({
      cols: 80,
      rows: 10,
      scrollback: 200,
      allowProposedApi: true,
    });
    terminals.push(refTerm);
    await new Promise<void>((r) => refTerm.write(setupSeq, r));
    refTerm.resize(40, 10);
    refTerm.resize(80, 10);
    await new Promise<void>((r) => refTerm.write(probeSeq, r));
    const expectedLine = (refTerm.buffer.active.getLine(1)?.translateToString(true) ?? '').trimEnd();
    expect(expectedLine.indexOf('Y')).toBe(60);

    // Hibernated TerminalMirror across the exact same 80 -> 40 -> hibernate -> wake -> 80 sequence
    const mirror = new TerminalMirror('pane-r3-wide-tabs', 80, 10, 0);
    mirrors.push(mirror);
    mirror.write(setupSeq, 1);
    mirror.resize(40, 10);
    const snapAt40 = await mirror.snapshot(1);
    expect(snapAt40).not.toBeNull();
    expect(mirror.hibernate()).toBe(true);
    expect(mirror.isMaterialized).toBe(false);

    // Expand back to 80 while dormant, then write tab-aligned payload and wake
    mirror.resize(80, 10);
    mirror.write(probeSeq, 2);
    const lines = await mirror.readLines(2, { mode: 'recent', lines: 5 });
    expect(lines).not.toBeNull();
    const actualLine = lines![lines!.length - 1]!;
    expect(actualLine).toBe(expectedLine);
    expect(actualLine.indexOf('Y')).toBe(60);
  });

  it('R3: >2 MiB http_poll and URL issue_poll ignore trailing whitespace/newlines (quiet) while triggering on real late-body changes', async () => {
    const baseBody = `{"items":"${'Z'.repeat(2 * 1024 * 1024)}"}`;
    let currentBody = baseBody;
    const srv = createHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(currentBody);
    });
    httpServers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const repoDir = createTempGitRepo('24h-r3-patrol-trim-');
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
      name: 'r3-patrol-trim-ws',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
      autoStartPanes: false,
      panes: [],
    });

    const httpPatrol = daemon.store.createPatrol(ws.id, {
      name: 'R3 Large HTTP Trim Patrol',
      kind: 'http_poll',
      url: `http://127.0.0.1:${port}/http`,
      intervalSeconds: 60,
      enabled: true,
      createTaskOnTrigger: false,
      wakePaneOnTrigger: false,
      dedupWindowSeconds: 0,
    });
    const issueUrlPatrol = daemon.store.createPatrol(ws.id, {
      name: 'R3 Large Issue URL Trim Patrol',
      kind: 'issue_poll',
      url: `http://127.0.0.1:${port}/issues`,
      intervalSeconds: 60,
      enabled: true,
      createTaskOnTrigger: false,
      wakePaneOnTrigger: false,
      dedupWindowSeconds: 0,
    });

    // Tick 1: initial trigger for both patrols
    const h1 = await daemon.patrolEngine.runPatrol(ws.id, httpPatrol.id);
    const i1 = await daemon.patrolEngine.runPatrol(ws.id, issueUrlPatrol.id);
    expect(h1.outcome).toBe('triggered');
    expect(i1.outcome).toBe('triggered');

    // Tick 2: add leading & trailing newlines/spaces only -> MUST remain quiet for BOTH patrols!
    currentBody = `  \n${baseBody}\r\n  \n`;
    const h2 = await daemon.patrolEngine.runPatrol(ws.id, httpPatrol.id);
    const i2 = await daemon.patrolEngine.runPatrol(ws.id, issueUrlPatrol.id);
    expect(h2.outcome).toBe('quiet');
    expect(i2.outcome).toBe('quiet');
    expect(h2.outputHash).toBe(h1.outputHash);
    expect(i2.outputHash).toBe(i1.outputHash);

    // Tick 3: real non-whitespace change past 2 MiB -> MUST trigger for BOTH patrols!
    currentBody = `${baseBody.slice(0, -1)},"changed":true}\n`;
    const h3 = await daemon.patrolEngine.runPatrol(ws.id, httpPatrol.id);
    const i3 = await daemon.patrolEngine.runPatrol(ws.id, issueUrlPatrol.id);
    expect(h3.outcome).toBe('triggered');
    expect(i3.outcome).toBe('triggered');
    expect(h3.outputHash).not.toBe(h1.outputHash);
    expect(i3.outputHash).not.toBe(i1.outputHash);
  });

  it('R4: preserves alternate-screen custom tab stops across 80 -> 40 -> hibernate -> wake -> 80 identically to a continuous terminal', async () => {
    const setupAltSeq = '\x1b[?1049h\x1b[H\x1b[3g\x1b[61G\x1bH\x1b[1Galt-ready\r\n';
    const probeSeq = `${'X'.repeat(55)}\tY`;

    // Continuous reference terminal in alternate screen (never hibernates)
    const refTerm = new xtermHeadless.Terminal({
      cols: 80,
      rows: 10,
      scrollback: 200,
      allowProposedApi: true,
    });
    terminals.push(refTerm);
    await new Promise<void>((r) => refTerm.write(setupAltSeq, r));
    refTerm.resize(40, 10);
    refTerm.resize(80, 10);
    await new Promise<void>((r) => refTerm.write(probeSeq, r));
    expect(refTerm.buffer.active.type).toBe('alternate');
    const expectedLine = (refTerm.buffer.active.getLine(1)?.translateToString(true) ?? '').trimEnd();
    expect(expectedLine.indexOf('Y')).toBe(60);

    // Hibernated TerminalMirror across the exact same alternate-screen 80 -> 40 -> hibernate -> wake -> 80 flow
    const mirror = new TerminalMirror('pane-r4-alt-wide-tabs', 80, 10, 0);
    mirrors.push(mirror);
    mirror.write(setupAltSeq, 1);
    mirror.resize(40, 10);
    const snapAt40 = await mirror.snapshot(1);
    expect(snapAt40).not.toBeNull();
    expect(mirror.hibernate()).toBe(true);
    expect(mirror.isMaterialized).toBe(false);

    // Expand back to 80 while dormant, write tab-aligned payload on alternate screen, and read visible viewport
    mirror.resize(80, 10);
    mirror.write(probeSeq, 2);
    const visible = await mirror.readLines(2, { mode: 'visible' });
    expect(visible).not.toBeNull();
    const actualLine = visible![1]!;
    expect(actualLine).toBe(expectedLine);
    expect(actualLine.indexOf('Y')).toBe(60);
  });

  it('R4: >2 MiB http_poll and URL issue_poll ignore 5000+ bytes of mixed CRLF/space/tab trailing whitespace via liveHasher.copy() and trigger on real tail changes', async () => {
    const baseBody = `{"payload":"${'Q'.repeat(2 * 1024 * 1024)}"}`;
    // 6000 bytes of alternating CRLF / space / tab (> 4096 distinct runs!)
    const hugeMixedTrailingWs = ' \t\r\n'.repeat(1500);
    let currentBody = baseBody;
    const srv = createHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(currentBody);
    });
    httpServers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const repoDir = createTempGitRepo('24h-r4-patrol-copy-');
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
      name: 'r4-patrol-copy-ws',
      repoPath: repoDir,
      defaultBranch: 'main',
      worktreeEnabled: false,
      autoStartPanes: false,
      panes: [],
    });

    const httpPatrol = daemon.store.createPatrol(ws.id, {
      name: 'R4 Large HTTP CopyHash Patrol',
      kind: 'http_poll',
      url: `http://127.0.0.1:${port}/http`,
      intervalSeconds: 60,
      enabled: true,
      createTaskOnTrigger: false,
      wakePaneOnTrigger: false,
      dedupWindowSeconds: 0,
    });
    const issueUrlPatrol = daemon.store.createPatrol(ws.id, {
      name: 'R4 Large Issue URL CopyHash Patrol',
      kind: 'issue_poll',
      url: `http://127.0.0.1:${port}/issues`,
      intervalSeconds: 60,
      enabled: true,
      createTaskOnTrigger: false,
      wakePaneOnTrigger: false,
      dedupWindowSeconds: 0,
    });

    const h1 = await daemon.patrolEngine.runPatrol(ws.id, httpPatrol.id);
    const i1 = await daemon.patrolEngine.runPatrol(ws.id, issueUrlPatrol.id);
    expect(h1.outcome).toBe('triggered');
    expect(i1.outcome).toBe('triggered');

    // Append 6,000 bytes of alternating spaces/tabs/CRLF -> hashes MUST remain identical & quiet!
    currentBody = `${hugeMixedTrailingWs}${baseBody}${hugeMixedTrailingWs}`;
    const h2 = await daemon.patrolEngine.runPatrol(ws.id, httpPatrol.id);
    const i2 = await daemon.patrolEngine.runPatrol(ws.id, issueUrlPatrol.id);
    expect(h2.outcome).toBe('quiet');
    expect(i2.outcome).toBe('quiet');
    expect(h2.outputHash).toBe(h1.outputHash);
    expect(i2.outputHash).toBe(i1.outputHash);

    // Append a real non-whitespace tail byte after the 6,000-byte whitespace block -> MUST trigger!
    currentBody = `${baseBody}${hugeMixedTrailingWs}!`;
    const h3 = await daemon.patrolEngine.runPatrol(ws.id, httpPatrol.id);
    const i3 = await daemon.patrolEngine.runPatrol(ws.id, issueUrlPatrol.id);
    expect(h3.outcome).toBe('triggered');
    expect(i3.outcome).toBe('triggered');
    expect(h3.outputHash).not.toBe(h1.outputHash);
    expect(i3.outputHash).not.toBe(i1.outputHash);
  });
});
