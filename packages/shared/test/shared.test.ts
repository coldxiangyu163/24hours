import { describe, expect, it } from 'vitest';
import {
  CLI_ADAPTER_LIST,
  DEFAULT_CLI_ADAPTERS,
  DEFAULT_DRAFT_WAIT_MS,
  DEFAULT_MAX_REVIEW_ROUNDS,
  DEFAULT_SQUAD_TEMPLATE,
  KANBAN_COLUMNS,
  PANE_STATUSES,
  getDraftShieldRemainingMs,
  isDraftShieldActive,
  isWsClientMessage,
  isWsServerEvent,
  resolveDefaultDataDir,
  resolvePlatformShell,
  shouldEscalateReview,
  validateCreatePatrolRequest,
  validateCreateTaskRequest,
  validateMergeRequest,
} from '../src/index.js';

describe('@24hours/shared contracts', () => {
  it('enforces strictly 5-state Kanban columns', () => {
    expect(KANBAN_COLUMNS).toEqual(['inbox', 'active', 'review', 'ready', 'done']);
    expect(PANE_STATUSES).toEqual([
      'idle',
      'working',
      'waiting_input',
      'blocked',
      'done',
      'exited',
    ]);
  });

  it('includes all 8 default CLI adapter presets and 3-pane squad template', () => {
    const expectedAdapters = [
      'claude',
      'codex',
      'opencode',
      'agy',
      'omp',
      'pi',
      'gemini',
      'shell',
    ];
    expect(Object.keys(DEFAULT_CLI_ADAPTERS).sort()).toEqual(expectedAdapters.sort());
    expect(CLI_ADAPTER_LIST).toHaveLength(8);
    expect(DEFAULT_SQUAD_TEMPLATE.panes.map((p) => p.role)).toEqual([
      'dev',
      'review',
      'advisor',
    ]);
  });

  it('enforces bounded review rounds and automatic advisor escalation', () => {
    expect(DEFAULT_MAX_REVIEW_ROUNDS).toBe(2);
    expect(shouldEscalateReview(0)).toBe(false);
    expect(shouldEscalateReview(1)).toBe(false);
    expect(shouldEscalateReview(2)).toBe(true);
    expect(shouldEscalateReview(3, 3)).toBe(true);
    expect(shouldEscalateReview(2, 3)).toBe(false);
  });

  it('evaluates human-typing shield (draftWaitMs) accurately', () => {
    expect(DEFAULT_DRAFT_WAIT_MS).toBe(15_000);
    const now = Date.parse('2026-11-21T10:00:10.000Z');
    const recent = '2026-11-21T10:00:00.000Z';
    const stale = '2026-11-21T09:59:50.000Z';

    expect(isDraftShieldActive(recent, 15_000, now)).toBe(true);
    expect(getDraftShieldRemainingMs(recent, 15_000, now)).toBe(5_000);
    expect(isDraftShieldActive(stale, 15_000, now)).toBe(false);
    expect(getDraftShieldRemainingMs(stale, 15_000, now)).toBe(0);
    expect(isDraftShieldActive(undefined, 15_000, now)).toBe(false);
  });

  it('validates SHA-bound human merge requests strictly', () => {
    const valid = validateMergeRequest({
      expectedHeadSha: 'abcdef1234567890',
      confirmHumanApproval: true,
      strategy: 'squash',
    });
    expect(valid.ok).toBe(true);

    const missingHumanConfirm = validateMergeRequest({
      expectedHeadSha: 'abcdef1234567890',
      confirmHumanApproval: false,
    });
    expect(missingHumanConfirm.ok).toBe(false);

    const badSha = validateMergeRequest({
      expectedHeadSha: 'not-a-sha',
      confirmHumanApproval: true,
    });
    expect(badSha.ok).toBe(false);
  });

  it('validates task and patrol requests', () => {
    expect(
      validateCreateTaskRequest({ title: 'Fix auth token refresh', status: 'inbox' }).ok,
    ).toBe(true);
    expect(
      validateCreateTaskRequest({ title: 'Bad state', status: 'PLAN_PENDING' }).ok,
    ).toBe(false);
    expect(
      validateCreatePatrolRequest({
        name: 'Git status watch',
        kind: 'command',
        intervalSeconds: 120,
        command: 'git status --short',
      }).ok,
    ).toBe(true);
    expect(
      validateCreatePatrolRequest({
        name: 'Missing cmd',
        kind: 'command',
        intervalSeconds: 120,
      }).ok,
    ).toBe(false);
  });

  it('validates WebSocket client & server protocol messages', () => {
    expect(isWsClientMessage({ type: 'pty:input', paneId: 'p1', data: 'ls\r' })).toBe(true);
    expect(isWsClientMessage({ type: 'pty:resize', paneId: 'p1', cols: 120, rows: 36 })).toBe(
      true,
    );
    expect(isWsClientMessage({ type: 'pty:resize', paneId: 'p1', cols: 0, rows: 36 })).toBe(
      false,
    );
    expect(
      isWsServerEvent({
        type: 'pty:data',
        workspaceId: 'w1',
        paneId: 'p1',
        data: 'hello',
        seq: 1,
        ts: new Date().toISOString(),
      }),
    ).toBe(true);
    expect(
      isWsServerEvent({
        type: 'board:updated',
        workspaceId: 'w1',
        reason: 'task_created',
        ts: new Date().toISOString(),
      }),
    ).toBe(true);
  });

  it('resolves cross-platform shells and data directories cleanly', () => {
    expect(resolvePlatformShell('win32', { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' }).command).toBe(
      'C:\\Windows\\System32\\cmd.exe',
    );
    expect(resolvePlatformShell('darwin', {}).command).toBe('/bin/zsh');
    expect(resolvePlatformShell('linux', { SHELL: '/usr/bin/fish' }).command).toBe(
      '/usr/bin/fish',
    );

    expect(resolveDefaultDataDir('win32', { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' })).toBe(
      'C:\\Users\\dev\\AppData\\Local\\24hours',
    );
    expect(resolveDefaultDataDir('darwin', {}, '/Users/dev')).toBe(
      '/Users/dev/Library/Application Support/24hours',
    );
    expect(resolveDefaultDataDir('linux', { XDG_DATA_HOME: '/home/dev/.local/share' })).toBe(
      '/home/dev/.local/share/24hours',
    );
  });
});
