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

import { apiClient, ApiClientError } from '../src/api/client';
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
  getCachedAttachmentThumbnail,
  inspectDroppedNativeAttachments,
  isLoopbackDaemonUrl,
  mergeAttachments,
  openOrDownloadAttachment,
  pickNativeAttachments,
  readNativeAttachmentsOnPaste,
  readNativeClipboardAttachmentsDirect,
  resolveTerminalShellPlatform,
  shouldUploadAttachmentsToDaemon,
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
    apiClient.setConfig('http://127.0.0.1:24042', '');
    useAppStore.setState({
      locale: 'zh-CN',
      activeWorkspace: SAMPLE_WORKSPACE,
      daemonUrl: 'http://127.0.0.1:24042',
      authToken: '',
      daemonInfo: { embedded: true, mode: 'embedded' },
      health: null,
      wsStatus: 'connected',
      toasts: [],
    });
  });

  afterEach(() => {
    clearAttachmentThumbnailCache();
    vi.restoreAllMocks();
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

  it('routes zero-copy vs daemon upload accurately via shouldUploadAttachmentsToDaemon across local, remote, cross-OS tunnel, and Web modes', () => {
    expect(isLoopbackDaemonUrl('http://127.0.0.1:24042')).toBe(true);
    expect(isLoopbackDaemonUrl('http://localhost:24042')).toBe(true);
    expect(isLoopbackDaemonUrl('http://[::1]:24042')).toBe(true);
    expect(isLoopbackDaemonUrl('http://100.87.46.121:24042')).toBe(false);
    expect(isLoopbackDaemonUrl('http://192.168.1.50:24042')).toBe(false);
    expect(isLoopbackDaemonUrl('not-a-url')).toBe(false);

    // Embedded local Electron daemon -> zero-copy (false)
    expect(
      shouldUploadAttachmentsToDaemon({
        hasElectronBridge: true,
        daemonUrl: 'http://127.0.0.1:24042',
        daemonInfo: { embedded: true, mode: 'embedded' },
        health: null,
        rendererPlatform: 'win32',
      }),
    ).toBe(false);

    // Attached local Electron daemon on loopback with matching OS -> zero-copy (false)
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(
        shouldUploadAttachmentsToDaemon({
          hasElectronBridge: true,
          daemonUrl: 'http://127.0.0.1:24042',
          daemonInfo: { embedded: false, mode: 'attached' },
          health: { platform },
          rendererPlatform: platform,
        }),
      ).toBe(false);
    }

    // Explicit remote mode even on loopback (e.g. SSH tunnel) -> MUST upload (true)
    expect(
      shouldUploadAttachmentsToDaemon({
        hasElectronBridge: true,
        daemonUrl: 'http://127.0.0.1:24042',
        daemonInfo: { embedded: false, mode: 'remote' },
        health: { platform: 'linux' },
        rendererPlatform: 'linux',
      }),
    ).toBe(true);

    // Non-loopback LAN/Tailscale URL -> MUST upload (true)
    expect(
      shouldUploadAttachmentsToDaemon({
        hasElectronBridge: true,
        daemonUrl: 'http://100.87.46.121:24042',
        daemonInfo: { embedded: false, mode: 'attached' },
        health: { platform: 'linux' },
        rendererPlatform: 'linux',
      }),
    ).toBe(true);

    // Cross-OS loopback tunnel (Windows client -> Linux daemon) -> MUST upload (true)
    expect(
      shouldUploadAttachmentsToDaemon({
        hasElectronBridge: true,
        daemonUrl: 'http://127.0.0.1:24042',
        daemonInfo: { embedded: false, mode: 'attached' },
        health: { platform: 'linux' },
        rendererPlatform: 'win32',
      }),
    ).toBe(true);

    // Loopback with unknown health (not embedded) -> fail-safe upload (true)
    expect(
      shouldUploadAttachmentsToDaemon({
        hasElectronBridge: true,
        daemonUrl: 'http://127.0.0.1:24042',
        daemonInfo: null,
        health: null,
        rendererPlatform: 'win32',
      }),
    ).toBe(true);

    // Pure Web browser mode -> ALWAYS upload (true), even on loopback
    expect(
      shouldUploadAttachmentsToDaemon({
        hasElectronBridge: false,
        daemonUrl: 'http://127.0.0.1:24042',
        daemonInfo: null,
        health: { platform: 'linux' },
        rendererPlatform: 'linux',
      }),
    ).toBe(true);

    // Remote terminal shell escaping follows daemon host platform
    expect(resolveTerminalShellPlatform('linux')).toBe('linux');
    expect(resolveTerminalShellPlatform('win32')).toBe('win32');
    expect(resolveTerminalShellPlatform('darwin')).toBe('darwin');
    expect(formatTerminalPathPayload(['/home/advisor/my shot.png'], resolveTerminalShellPlatform('linux'))).toBe(
      "'/home/advisor/my shot.png'",
    );
  });

  it('uploads remote Electron attachments via readAttachmentBytes and NEVER falls back to unreachable client paths on failure', async () => {
    const winClipPath = 'C:\\Users\\Administrator\\AppData\\Local\\24hours\\clipboard\\clip-20261205-205517.png';
    const winFilePath = 'C:\\Users\\Administrator\\Desktop\\huge-report.log';
    const remoteClipAtt: TaskAttachment = {
      id: 'att_remote_1',
      path: '/home/coldxiangyu/.local/share/24hours/clipboard/clip-20261205-205517-deadbeef.png',
      name: 'clip-20261205-205517.png',
      kind: 'image',
      mimeType: 'image/png',
      sizeBytes: 8,
      source: 'clipboard',
    };
    const remoteFileAtt: TaskAttachment = {
      id: 'att_remote_2',
      path: '/home/coldxiangyu/.local/share/24hours/attachments/att-20261205-deadbeef-huge-report.log',
      name: 'huge-report.log',
      kind: 'file',
      mimeType: 'text/plain',
      sizeBytes: 12,
      source: 'local',
    };

    const pickAttachments = vi.fn().mockResolvedValue([
      {
        id: 'local_1',
        path: winFilePath,
        name: 'huge-report.log',
        kind: 'file' as const,
        mimeType: 'text/plain',
        sizeBytes: 12,
        source: 'local' as const,
      },
    ]);
    const readClipboardAttachments = vi.fn().mockResolvedValue([
      {
        id: 'local_clip',
        path: winClipPath,
        name: 'clip-20261205-205517.png',
        kind: 'image' as const,
        mimeType: 'image/png',
        sizeBytes: 8,
        source: 'clipboard' as const,
      },
    ]);
    const readAttachmentBytes = vi.fn().mockImplementation(async (p: string) => ({
      ok: true,
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
      name: p.split('\\').at(-1),
      mimeType: p.endsWith('.png') ? 'image/png' : 'text/plain',
      sizeBytes: 8,
    }));
    const inspectAttachmentPaths = vi.fn().mockResolvedValue([
      {
        id: 'local_drop',
        path: winFilePath,
        name: 'huge-report.log',
        kind: 'file' as const,
        mimeType: 'text/plain',
        sizeBytes: 12,
        source: 'local' as const,
      },
    ]);
    const getPathForFile = vi.fn(() => winFilePath);

    Object.defineProperty(globalThis, 'window', {
      value: {
        twentyFourHours: {
          isElectron: true,
          platform: 'win32',
          pickAttachments,
          readClipboardAttachments,
          readAttachmentBytes,
          inspectAttachmentPaths,
          getPathForFile,
        },
      },
      configurable: true,
      writable: true,
    });

    apiClient.setConfig('http://100.87.46.121:24042', 'tok-remote');
    useAppStore.setState({
      locale: 'zh-CN',
      daemonUrl: 'http://100.87.46.121:24042',
      authToken: 'tok-remote',
      daemonInfo: { embedded: false, mode: 'remote' },
      health: {
        ok: true,
        version: '0.1.0',
        pid: 1,
        uptimeSeconds: 10,
        platform: 'linux',
        nodeVersion: 'v24.0.0',
        sqliteDriver: 'node:sqlite',
        ptyReady: true,
        workspaceCount: 1,
        activePaneCount: 1,
        startedAt: '2026-12-05T00:00:00.000Z',
        host: '0.0.0.0',
      },
      toasts: [],
    });

    const uploadSpy = vi
      .spyOn(apiClient, 'uploadAttachment')
      .mockResolvedValueOnce(remoteClipAtt)
      .mockResolvedValueOnce(remoteFileAtt)
      .mockResolvedValueOnce(remoteClipAtt)
      .mockResolvedValueOnce(remoteFileAtt);

    // 1. Remote paste uploads screenshot and returns remote Linux path
    const pasted = await readNativeAttachmentsOnPaste({
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png' }],
        files: [],
        getData: () => '',
      },
      preventDefault: vi.fn(),
    });
    expect(readAttachmentBytes).toHaveBeenCalledWith(winClipPath);
    expect(pasted).toEqual([remoteClipAtt]);

    // 2. Remote picker uploads picked file and returns remote Linux path
    const picked = await pickNativeAttachments();
    expect(picked).toEqual([remoteFileAtt]);

    // 3. Direct Ctrl+Shift+V clipboard read also uploads remotely
    const directClip = await readNativeClipboardAttachmentsDirect();
    expect(directClip).toEqual([remoteClipAtt]);

    // 4. Remote drag-drop uploads dropped file and returns remote Linux path
    const dropped = await inspectDroppedNativeAttachments({
      files: [new File(['hello'], 'huge-report.log', { type: 'text/plain' })],
      types: ['Files'],
    });
    expect(dropped).toEqual([remoteFileAtt]);
    expect(uploadSpy).toHaveBeenCalledTimes(4);

    // 5. Failure cases: oversize TOO_LARGE & 401 unauthorized -> explicit error toast, NEVER leaking C:\ path
    readAttachmentBytes.mockResolvedValueOnce({
      ok: false,
      code: 'TOO_LARGE',
      error: 'Exceeds 25 MB',
    });
    const tooLargeResult = await pickNativeAttachments();
    expect(tooLargeResult).toEqual([]);
    expect(useAppStore.getState().toasts.at(-1)).toMatchObject({
      tone: 'error',
      title: '附件上传失败',
    });
    expect(useAppStore.getState().toasts.at(-1)?.description).toContain('25 MB');

    uploadSpy.mockRejectedValueOnce(new ApiClientError(401, 'UNAUTHORIZED', 'Invalid token'));
    const unauthResult = await pickNativeAttachments();
    expect(unauthResult).toEqual([]);
    expect(useAppStore.getState().toasts.at(-1)?.description).toContain('鉴权失败');
  });

  it('supports direct Web mode paste/drop uploads and authenticated remote thumbnail fallback with Blob URL revocation', async () => {
    const remotePath = '/home/coldxiangyu/.local/share/24hours/clipboard/clip-web-1.png';
    const remoteAtt: TaskAttachment = {
      id: 'att_web_1',
      path: remotePath,
      name: 'clip-web-1.png',
      kind: 'image',
      mimeType: 'image/png',
      sizeBytes: 4,
      source: 'clipboard',
    };

    // Pure Web mode (no window.twentyFourHours)
    Object.defineProperty(globalThis, 'window', {
      value: {},
      configurable: true,
      writable: true,
    });
    apiClient.setConfig('http://100.87.46.121:24042', 'web-token-87');
    useAppStore.setState({
      locale: 'en',
      daemonUrl: 'http://100.87.46.121:24042',
      authToken: 'web-token-87',
      daemonInfo: null,
      health: null,
      toasts: [],
    });

    const uploadSpy = vi.spyOn(apiClient, 'uploadAttachment').mockResolvedValue(remoteAtt);
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', {
      type: 'image/png',
    });

    const pasted = await readNativeAttachmentsOnPaste({
      clipboardData: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => pngFile }],
        files: [pngFile],
        getData: () => '',
      },
      preventDefault: vi.fn(),
    });
    expect(pasted).toEqual([remoteAtt]);
    expect(uploadSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'shot.png', mimeType: 'image/png', source: 'clipboard' }),
    );

    const dropped = await inspectDroppedNativeAttachments({
      files: [pngFile],
      types: ['Files'],
    });
    expect(dropped).toEqual([remoteAtt]);
    expect(uploadSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'shot.png', mimeType: 'image/png', source: 'local' }),
    );

    // Authenticated remote thumbnail fallback when local bridge is absent or returns exists: false
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:remote-preview-1');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      }),
    );

    const thumb = await getCachedAttachmentThumbnail(remotePath, 'image');
    expect(thumb).toEqual({
      exists: true,
      dataUrl: 'blob:remote-preview-1',
      remote: true,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
    expect(String(calledUrl)).toContain('/api/attachments/content?path=');
    expect(new Headers(calledInit?.headers).get('authorization')).toBe('Bearer web-token-87');

    // Second call hits cache without extra HTTP request
    const cachedThumb = await getCachedAttachmentThumbnail(remotePath, 'image');
    expect(cachedThumb).toEqual(thumb);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Clearing cache revokes blob: object URL to prevent memory leaks
    clearAttachmentThumbnailCache();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:remote-preview-1');
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    // Electron local thumbnail exists: false also falls back to remote authenticated content
    Object.defineProperty(globalThis, 'window', {
      value: {
        twentyFourHours: {
          isElectron: true,
          platform: 'win32',
          getAttachmentThumbnail: vi.fn().mockResolvedValue({ exists: false, dataUrl: null }),
        },
      },
      configurable: true,
      writable: true,
    });
    const fallbackThumb = await getCachedAttachmentThumbnail(remotePath, 'image');
    expect(fallbackThumb).toEqual({
      exists: true,
      dataUrl: 'blob:remote-preview-1',
      remote: true,
    });

    // Clicking remote attachment with revealInFolder copies remote path instead of silent dead click
    const openCopyOutcome = await openOrDownloadAttachment(remoteAtt, {
      revealInFolder: true,
      isRemote: true,
    });
    expect(openCopyOutcome).toEqual({ ok: true, mode: 'copied_path' });
  });

  it('deduplicates Chromium Web clipboardData.files + items[].getAsFile() into a single upload (R2 #4)', async () => {
    Object.defineProperty(globalThis, 'window', {
      value: {},
      configurable: true,
      writable: true,
    });
    apiClient.setConfig('http://100.87.46.121:24042', 'web-tok');
    useAppStore.setState({
      locale: 'zh-CN',
      daemonUrl: 'http://100.87.46.121:24042',
      authToken: 'web-tok',
      daemonInfo: null,
      health: null,
    });

    const remoteAtt: TaskAttachment = {
      id: 'att_dedup_1',
      path: '/home/host/.local/share/24hours/clipboard/clip-dedup.png',
      name: 'image.png',
      kind: 'image',
      mimeType: 'image/png',
      sizeBytes: 4,
      source: 'clipboard',
    };
    const uploadSpy = vi.spyOn(apiClient, 'uploadAttachment').mockResolvedValue(remoteAtt);

    // Distinct File instances representing the exact same Chromium screenshot paste
    const fileFromFiles = new File([new Uint8Array([1, 2, 3, 4])], 'image.png', {
      type: 'image/png',
      lastModified: 1700000000000,
    });
    const fileFromItems = new File([new Uint8Array([1, 2, 3, 4])], 'image.png', {
      type: 'image/png',
      lastModified: 1700000000000,
    });
    expect(fileFromFiles).not.toBe(fileFromItems);

    const preventDefault = vi.fn();
    const res = await readNativeAttachmentsOnPaste({
      clipboardData: {
        files: [fileFromFiles],
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => fileFromItems }],
        getData: () => '',
      },
      preventDefault,
    });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(res).toEqual([remoteAtt]);

    // When data.files is empty, falls back to items and still deduplicates by fingerprint
    uploadSpy.mockClear();
    const resItemsOnly = await readNativeAttachmentsOnPaste({
      clipboardData: {
        files: [],
        items: [
          { kind: 'file', type: 'image/png', getAsFile: () => fileFromFiles },
          { kind: 'file', type: 'image/png', getAsFile: () => fileFromItems },
        ],
        getData: () => '',
      },
      preventDefault: vi.fn(),
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(resItemsOnly).toEqual([remoteAtt]);
  });

  it('aborts remaining items and discards stale batch when daemon switches mid-upload (R2 #2)', async () => {
    const file1Path = 'C:\\Users\\dev\\shot-1.png';
    const file2Path = 'C:\\Users\\dev\\shot-2.png';

    const pickAttachments = vi.fn().mockResolvedValue([
      {
        id: 'l1',
        path: file1Path,
        name: 'shot-1.png',
        kind: 'image' as const,
        mimeType: 'image/png',
        sizeBytes: 4,
        source: 'local' as const,
      },
      {
        id: 'l2',
        path: file2Path,
        name: 'shot-2.png',
        kind: 'image' as const,
        mimeType: 'image/png',
        sizeBytes: 4,
        source: 'local' as const,
      },
    ]);
    const readAttachmentBytes = vi.fn().mockImplementation(async (p: string) => ({
      ok: true,
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      name: p.split('\\').at(-1),
      mimeType: 'image/png',
      sizeBytes: 4,
    }));

    Object.defineProperty(globalThis, 'window', {
      value: {
        twentyFourHours: {
          isElectron: true,
          platform: 'win32',
          pickAttachments,
          readAttachmentBytes,
        },
      },
      configurable: true,
      writable: true,
    });

    apiClient.setConfig('http://100.87.46.101:24042', 'tok-a');
    useAppStore.setState({
      daemonUrl: 'http://100.87.46.101:24042',
      authToken: 'tok-a',
      daemonInfo: { embedded: false, mode: 'remote' },
      health: null,
    });

    const firstUpload = Promise.withResolvers<TaskAttachment>();
    const uploadSpy = vi.spyOn(apiClient, 'uploadAttachment').mockReturnValueOnce(firstUpload.promise);

    const batchPromise = pickNativeAttachments();
    // Wait a tick for file1 upload to start
    await Promise.resolve();
    await Promise.resolve();
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(readAttachmentBytes).toHaveBeenCalledTimes(1);

    // Switch daemon A -> daemon B while file1 is still in flight
    apiClient.setConfig('http://100.87.46.202:24042', 'tok-b');
    useAppStore.setState({
      daemonUrl: 'http://100.87.46.202:24042',
      authToken: 'tok-b',
    });

    // Resolve file1 from daemon A -> batch MUST discard file1 and NEVER upload file2 to daemon B
    firstUpload.resolve({
      id: 'remote_a_1',
      path: '/home/host-a/.local/share/24hours/attachments/shot-1.png',
      name: 'shot-1.png',
      kind: 'image',
      mimeType: 'image/png',
      sizeBytes: 4,
      source: 'local',
    });

    const result = await batchPromise;
    expect(result).toEqual([]);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(readAttachmentBytes).toHaveBeenCalledTimes(1);
  });

  it('skips local thumbnails on remote sessions, avoids caching transient HEAD 401/5xx, and revokes blob URLs immediately on config switch', async () => {
    const remoteImgPath = '/home/shared/.local/share/24hours/clipboard/same-path.png';
    const remoteLogPath = '/home/shared/.local/share/24hours/attachments/app.log';
    const localThumbSpy = vi.fn().mockResolvedValue({
      exists: true,
      dataUrl: 'data:image/png;base64,LOCAL_SHADOW',
    });

    Object.defineProperty(globalThis, 'window', {
      value: {
        twentyFourHours: {
          isElectron: true,
          platform: 'linux',
          getAttachmentThumbnail: localThumbSpy,
        },
      },
      configurable: true,
      writable: true,
    });

    apiClient.setConfig('http://100.87.46.121:24042', 'tok-1');
    useAppStore.setState({
      daemonUrl: 'http://100.87.46.121:24042',
      authToken: 'tok-1',
      daemonInfo: { embedded: false, mode: 'remote' },
      health: {
        ok: true,
        version: '0.1.0',
        pid: 1,
        uptimeSeconds: 10,
        platform: 'linux',
        nodeVersion: 'v24.0.0',
        sqliteDriver: 'node:sqlite',
        ptyReady: true,
        workspaceCount: 1,
        activePaneCount: 1,
        startedAt: '2026-12-05T00:00:00.000Z',
        host: '0.0.0.0',
      },
    });

    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:remote-no-shadow');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (init?.method === 'HEAD') {
        return new Response(null, { status: 401 });
      }
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    });

    // 1. Same-OS remote session skips local bridge thumbnail (prevents local file shadowing)
    const remoteThumb = await getCachedAttachmentThumbnail(remoteImgPath, 'image');
    expect(localThumbSpy).not.toHaveBeenCalled();
    expect(remoteThumb).toEqual({
      exists: true,
      dataUrl: 'blob:remote-no-shadow',
      remote: true,
    });
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    // 2. Non-image HEAD 401 is NOT cached -> subsequent retry after auth succeeds
    const head401 = await getCachedAttachmentThumbnail(remoteLogPath, 'file');
    expect(head401).toEqual({ exists: false, dataUrl: null, remote: true });

    fetchSpy.mockImplementationOnce(async () => new Response(null, { status: 200 }));
    const head200 = await getCachedAttachmentThumbnail(remoteLogPath, 'file');
    expect(head200).toEqual({ exists: true, dataUrl: null, remote: true });

    // 3. Changing authToken or daemonUrl proactively revokes cached ObjectURLs immediately
    apiClient.setConfig('http://100.87.46.121:24042', 'tok-2');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:remote-no-shadow');
  });
});
