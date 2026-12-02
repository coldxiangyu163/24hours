import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaneConfig, Task, TaskAttachment, WorkspaceConfig } from '@24hours/shared';

vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>();
  const { createStore } = await import('zustand/vanilla');
  const wrapCreate = (createState?: unknown): unknown => {
    if (!createState) return wrapCreate;
    const api = createStore(createState as never);
    const ssrApi = { ...api, getInitialState: () => api.getState() };
    const useBoundStore = (selector?: (s: unknown) => unknown) =>
      actual.useStore(ssrApi as never, selector as never);
    return Object.assign(useBoundStore, api);
  };
  return {
    ...actual,
    create: wrapCreate,
  };
});

import { NativeAttachmentStrip } from '../src/components/common/NativeAttachmentStrip';
import { NewTaskModal } from '../src/components/board/NewTaskModal';
import { TaskCard } from '../src/components/board/TaskCard';
import { DaemonConnectionSection } from '../src/components/settings/DaemonConnectionSection';
import { useAppStore } from '../src/store/appStore';
import {
  clearAttachmentThumbnailCache,
  escapePathForTerminalShell,
  formatAttachmentSize,
  formatTerminalPathPayload,
  inspectDroppedNativeAttachments,
  mergeAttachments,
  readNativeAttachmentsOnPaste,
} from '../src/utils/nativeAttachments';

const SAMPLE_ATT_IMAGE: TaskAttachment = {
  id: 'att_img_1',
  path: '/home/dev/.local/share/24hours/clipboard/clip-20261127-143000-a1b2c3.png',
  name: 'clip-20261127-143000-a1b2c3.png',
  kind: 'image',
  mimeType: 'image/png',
  sizeBytes: 18432,
  source: 'clipboard',
};

const SAMPLE_ATT_FILE: TaskAttachment = {
  id: 'att_file_1',
  path: '/home/dev/Downloads/crash.log',
  name: 'crash.log',
  kind: 'file',
  mimeType: 'text/plain',
  sizeBytes: 2048,
  source: 'local',
};

const SAMPLE_PANES: PaneConfig[] = [
  {
    id: 'p-dev',
    workspaceId: 'ws-1',
    name: 'Dev',
    role: 'dev',
    adapterId: 'claude',
    permissionScope: 'workspace-write',
    autoRestart: true,
    persistent: true,
    order: 0,
  },
];

const SAMPLE_WORKSPACE: WorkspaceConfig = {
  id: 'ws-1',
  name: '24hours',
  repoPath: '/repo/24hours',
  defaultBranch: 'main',
  worktreeEnabled: true,
  maxReviewRounds: 2,
  draftWaitMs: 15000,
  stallTimeoutMs: 600000,
  verifyCommands: [],
  panes: SAMPLE_PANES,
  patrols: [],
  autoStartPanes: false,
  createdAt: '2026-11-27T00:00:00.000Z',
  updatedAt: '2026-11-27T00:00:00.000Z',
};

describe('Desktop-native attachments & desktop-only UI', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    clearAttachmentThumbnailCache();
    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspace: SAMPLE_WORKSPACE,
      daemonUrl: 'http://127.0.0.1:24042',
      authToken: '',
      health: null,
      wsStatus: 'connected',
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it('deduplicates merged attachments by path and formats byte sizes cleanly', () => {
    const merged = mergeAttachments([SAMPLE_ATT_IMAGE], [SAMPLE_ATT_IMAGE, SAMPLE_ATT_FILE]);
    expect(merged).toHaveLength(2);
    expect(merged.map((a) => a.path)).toEqual([SAMPLE_ATT_IMAGE.path, SAMPLE_ATT_FILE.path]);

    expect(formatAttachmentSize(512)).toBe('512 B');
    expect(formatAttachmentSize(1536)).toBe('1.5 KB');
    expect(formatAttachmentSize(2 * 1024 * 1024)).toBe('2.0 MB');
  });

  it('passes plain-text paste untouched while capturing image pastes and dropped local paths via Electron bridge', async () => {
    const readClipboardAttachments = vi.fn().mockResolvedValue([SAMPLE_ATT_IMAGE]);
    const inspectAttachmentPaths = vi.fn().mockResolvedValue([SAMPLE_ATT_FILE]);
    const getPathForFile = vi.fn(() => SAMPLE_ATT_FILE.path);

    Object.defineProperty(globalThis, 'window', {
      value: {
        twentyFourHours: {
          isElectron: true,
          platform: 'linux',
          readClipboardAttachments,
          inspectAttachmentPaths,
          getPathForFile,
        },
      },
      configurable: true,
      writable: true,
    });

    // 1. Plain text paste -> does NOT call preventDefault or Electron clipboard IPC
    const textPrevent = vi.fn();
    const textResult = await readNativeAttachmentsOnPaste({
      clipboardData: {
        items: [{ kind: 'string', type: 'text/plain' }],
        files: [],
        getData: () => 'hello world',
      },
      preventDefault: textPrevent,
    });
    expect(textResult).toEqual([]);
    expect(textPrevent).not.toHaveBeenCalled();
    expect(readClipboardAttachments).not.toHaveBeenCalled();

    // 2. Screenshot paste -> calls preventDefault synchronously and reads native clipboard IPC
    const imgPrevent = vi.fn();
    const imgResult = await readNativeAttachmentsOnPaste({
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png' }],
        files: [],
        getData: () => '',
      },
      preventDefault: imgPrevent,
    });
    expect(imgPrevent).toHaveBeenCalledTimes(1);
    expect(readClipboardAttachments).toHaveBeenCalledTimes(1);
    expect(imgResult).toEqual([SAMPLE_ATT_IMAGE]);

    // 3. Dropped file -> resolves real local path via webUtils.getPathForFile (zero copy)
    const dropped = await inspectDroppedNativeAttachments({
      files: [{} as File],
      types: ['Files'],
    });
    expect(getPathForFile).toHaveBeenCalledTimes(1);
    expect(inspectAttachmentPaths).toHaveBeenCalledWith([SAMPLE_ATT_FILE.path]);
    expect(dropped).toEqual([SAMPLE_ATT_FILE]);
  });

  it('renders NativeAttachmentStrip, TaskCard attachment badge, NewTaskModal picker, and desktop-only DaemonConnectionSection', () => {
    const stripHtml = renderToStaticMarkup(
      createElement(NativeAttachmentStrip, {
        attachments: [SAMPLE_ATT_IMAGE, SAMPLE_ATT_FILE],
        onChange: vi.fn(),
        testIdPrefix: 'test-att',
      }),
    );
    expect(stripHtml).toContain('data-testid="test-att-strip"');
    expect(stripHtml).toContain(SAMPLE_ATT_IMAGE.name);
    expect(stripHtml).toContain(SAMPLE_ATT_FILE.name);
    expect(stripHtml).toContain('剪贴板');

    const taskWithAtt: Task = {
      id: 't-att-1',
      workspaceId: 'ws-1',
      seq: 7,
      title: 'Fix screenshot spacing',
      description: 'See attached',
      status: 'inbox',
      priority: 'high',
      source: 'manual',
      labels: ['ui'],
      attachments: [SAMPLE_ATT_IMAGE, SAMPLE_ATT_FILE],
      archived: false,
      reviewRound: 0,
      maxReviewRounds: 2,
      createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T00:00:00.000Z',
    };

    const cardHtml = renderToStaticMarkup(
      createElement(TaskCard, {
        task: taskWithAtt,
        panes: SAMPLE_PANES,
        isSelected: false,
        hasDevPane: true,
        hasReviewPane: false,
        onClick: vi.fn(),
      }),
    );
    expect(cardHtml).toContain('data-testid="task-card-attachments-t-att-1"');
    expect(cardHtml).toContain('>2<');

    const modalHtml = renderToStaticMarkup(
      createElement(NewTaskModal, { open: true, onClose: vi.fn() }),
    );
    expect(modalHtml).toContain('data-testid="new-task-attachments-strip"');
    expect(modalHtml).toContain('data-testid="new-task-attachments-add-button"');

    const daemonHtml = renderToStaticMarkup(createElement(DaemonConnectionSection));
    expect(daemonHtml).toContain('Daemon API 端点');
    expect(daemonHtml).not.toContain('data-testid="copy-auth-url"');
    expect(daemonHtml).not.toContain('Web 界面');
  });

  it('escapes local paths safely across POSIX and Windows shells against spaces, quotes, and command injection', () => {
    // POSIX: safe bare paths remain readable; spaces/quotes/metacharacters use POSIX single quotes
    expect(escapePathForTerminalShell('/tmp/clip-01.png', 'linux')).toBe('/tmp/clip-01.png');
    expect(escapePathForTerminalShell('/Users/dev/My Shots/screen 1.png', 'darwin')).toBe(
      "'/Users/dev/My Shots/screen 1.png'",
    );
    expect(escapePathForTerminalShell("/tmp/bob's $(rm -rf /); `id`.png", 'linux')).toBe(
      "'/tmp/bob'\\''s $(rm -rf /); `id`.png'",
    );
    expect(escapePathForTerminalShell('-leading-dash.txt', 'linux')).toBe("'-leading-dash.txt'");
    // All ASCII control chars (\x00-\x1f, \x7f including \x03, \x1b, \r, \n, \t) are stripped
    expect(escapePathForTerminalShell('/tmp/a\r\n\x03\x1b[31mrm\x07\x7f.png', 'linux')).toBe(
      "'/tmp/a[31mrm.png'",
    );
    expect(escapePathForTerminalShell('C:\\tmp\\a\x03\x1b\t\r\n.png', 'win32')).toBe(
      'C:\\tmp\\a.png',
    );

    // Windows: safe bare paths remain readable (excluding `,` and `@`);
    // ordinary paths with spaces/punctuation use cmd.exe & PowerShell compatible double quotes;
    // paths with expansion/quote chars (`"`, `$`, `` ` ``, `%`, `!`, trailing `\`) use PowerShell single quotes
    expect(escapePathForTerminalShell('C:\\Users\\dev\\clip-01.png', 'win32')).toBe(
      'C:\\Users\\dev\\clip-01.png',
    );
    expect(escapePathForTerminalShell('C:\\Users\\My Name\\shot (1).png', 'win32')).toBe(
      '"C:\\Users\\My Name\\shot (1).png"',
    );
    expect(escapePathForTerminalShell('C:\\Users\\dev\\a,b@2x.png', 'win32')).toBe(
      '"C:\\Users\\dev\\a,b@2x.png"',
    );
    expect(escapePathForTerminalShell("C:\\Users\\O'Brien\\My Shot $(calc); dir.png", 'win32')).toBe(
      "'C:\\Users\\O''Brien\\My Shot $(calc); dir.png'",
    );
    expect(escapePathForTerminalShell('C:\\tmp\\%TEMP%\\a.png', 'win32')).toBe(
      "'C:\\tmp\\%TEMP%\\a.png'",
    );
    expect(escapePathForTerminalShell('C:\\tmp\\a"b.png', 'win32')).toBe(
      "'C:\\tmp\\a\"b.png'",
    );

    const payload = formatTerminalPathPayload(
      ['/tmp/a.png', '/tmp/with space/b;c.png'],
      'linux',
    );
    expect(payload).toBe("/tmp/a.png '/tmp/with space/b;c.png'");
    expect(payload).not.toContain('\r');
    expect(payload).not.toContain('\n');
  });
});
