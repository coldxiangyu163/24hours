import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { API_ROUTES, MAX_ATTACHMENT_UPLOAD_BYTES, type UploadAttachmentResponse } from '@24hours/shared';
import {
  buildAttachmentContentDisposition,
  resolveAllowedAttachmentFile,
  sanitizeAttachmentFileName,
  saveUploadedAttachment,
} from '../src/attachments.js';
import { DaemonHttpError } from '../src/errors.js';
import { startDaemonServer, type DaemonServerHandle } from '../src/server.js';

describe('Daemon attachment upload & strictly scoped content API', () => {
  const handles: DaemonServerHandle[] = [];
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (handles.length > 0) {
      const handle = handles.pop()!;
      await handle.stop();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces Bearer auth, stores binary uploads to clipboard/attachments with 0o600, sanitizes filenames, and preserves 2MB JSON cap', async () => {
    expect(MAX_ATTACHMENT_UPLOAD_BYTES).toBe(25 * 1024 * 1024);

    const dataDir = makeTempDir('24h-att-data-');
    const authToken = 'secret-remote-token-87';
    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir,
      authToken,
      enableAutoStartPanes: false,
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
      maxAttachmentUploadBytes: 4096,
    });
    handles.push(daemon);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    // 1. CORS preflight allows attachment metadata headers & HEAD
    const preflight = await fetch(`${daemon.url}${API_ROUTES.ATTACHMENTS_UPLOAD}`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(preflight.status).toBe(204);
    const allowHeaders = preflight.headers.get('access-control-allow-headers') ?? '';
    expect(allowHeaders).toContain('X-Attachment-Name');
    expect(allowHeaders).toContain('X-Attachment-Mime');
    expect(allowHeaders).toContain('X-Attachment-Source');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('HEAD');

    // 2. Unauthenticated upload & content requests are rejected with 401
    const unauthUpload = await fetch(`${daemon.url}${API_ROUTES.ATTACHMENTS_UPLOAD}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'image/png',
        'X-Attachment-Name': encodeURIComponent('shot.png'),
      },
      body: pngBytes,
    });
    expect(unauthUpload.status).toBe(401);

    const unauthContent = await fetch(
      `${daemon.url}${API_ROUTES.ATTACHMENTS_CONTENT}?path=${encodeURIComponent(join(dataDir, 'clipboard', 'any.png'))}`,
    );
    expect(unauthContent.status).toBe(401);

    // 3. Empty body -> 400 EMPTY_ATTACHMENT
    const emptyRes = await fetch(`${daemon.url}${API_ROUTES.ATTACHMENTS_UPLOAD}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'image/png',
        'X-Attachment-Name': encodeURIComponent('empty.png'),
      },
      body: new Uint8Array(0),
    });
    expect(emptyRes.status).toBe(400);

    // 4. Oversize body (> maxAttachmentUploadBytes) -> 413 PAYLOAD_TOO_LARGE
    const oversizeRes = await fetch(`${daemon.url}${API_ROUTES.ATTACHMENTS_UPLOAD}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/octet-stream',
        'X-Attachment-Name': encodeURIComponent('huge.bin'),
      },
      body: Buffer.alloc(4097, 0x41),
    });
    expect(oversizeRes.status).toBe(413);

    // 5. Clipboard screenshot upload -> saved under <dataDir>/clipboard/ with 0o600
    const clipRes = await fetch(`${daemon.url}${API_ROUTES.ATTACHMENTS_UPLOAD}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'image/png',
        'X-Attachment-Name': encodeURIComponent('image.png'),
        'X-Attachment-Mime': encodeURIComponent('image/png'),
        'X-Attachment-Source': 'clipboard',
      },
      body: pngBytes,
    });
    expect(clipRes.status).toBe(201);
    const clipJson = (await clipRes.json()) as UploadAttachmentResponse;
    expect(clipJson.attachment.source).toBe('clipboard');
    expect(clipJson.attachment.kind).toBe('image');
    expect(clipJson.attachment.mimeType).toBe('image/png');
    expect(clipJson.attachment.sizeBytes).toBe(pngBytes.length);
    expect(clipJson.attachment.path.startsWith(join(resolve(dataDir), 'clipboard'))).toBe(true);
    expect(readFileSync(clipJson.attachment.path).equals(pngBytes)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(clipJson.attachment.path).mode & 0o777).toBe(0o600);
    }

    // 6. Local attachment with path traversal filename -> sanitized strictly into <dataDir>/attachments/
    const logBytes = Buffer.from('stack trace line 1\n', 'utf8');
    const traversalRes = await fetch(`${daemon.url}${API_ROUTES.ATTACHMENTS_UPLOAD}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'text/plain',
        'X-Attachment-Name': encodeURIComponent('../../../../etc/evil\\..\\crash report.log'),
        'X-Attachment-Source': 'local',
      },
      body: logBytes,
    });
    expect(traversalRes.status).toBe(201);
    const traversalJson = (await traversalRes.json()) as UploadAttachmentResponse;
    expect(traversalJson.attachment.source).toBe('local');
    expect(traversalJson.attachment.kind).toBe('file');
    expect(traversalJson.attachment.name).toBe('crash report.log');
    expect(traversalJson.attachment.path.startsWith(join(resolve(dataDir), 'attachments'))).toBe(true);
    expect(readFileSync(traversalJson.attachment.path).equals(logBytes)).toBe(true);

    // 7. Standard JSON 2MB body cap remains strictly intact (not loosened to 25MB)
    const bigJsonRes = await fetch(`${daemon.url}${API_ROUTES.WORKSPACES}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'x'.repeat(2 * 1024 * 1024 + 512) }),
    });
    expect(bigJsonRes.status).toBe(413);
  });

  it('serves safe bitmaps inline with nosniff, forces attachment disposition on SVG/HTML, and blocks traversal & symlink escape via realpathSync', async () => {
    const dataDir = makeTempDir('24h-att-content-');
    const outsideDir = makeTempDir('24h-att-outside-');
    const secretPath = join(outsideDir, 'secret.txt');
    writeFileSync(secretPath, 'TOP_SECRET', 'utf8');

    const authToken = 'content-token-87';
    const daemon = await startDaemonServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      dataDir,
      authToken,
      enableAutoStartPanes: false,
      enablePatrolScheduler: false,
      enableAdvisorWatchdog: false,
    });
    handles.push(daemon);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngUpload = (await (
      await fetch(`${daemon.url}${API_ROUTES.ATTACHMENTS_UPLOAD}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'image/png',
          'X-Attachment-Name': encodeURIComponent('preview.png'),
          'X-Attachment-Source': 'clipboard',
        },
        body: pngBytes,
      })
    ).json()) as UploadAttachmentResponse;

    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    const svgUpload = (await (
      await fetch(`${daemon.url}${API_ROUTES.ATTACHMENTS_UPLOAD}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'image/svg+xml',
          'X-Attachment-Name': encodeURIComponent('xss.svg'),
          'X-Attachment-Source': 'local',
        },
        body: svgBytes,
      })
    ).json()) as UploadAttachmentResponse;

    const htmlUpload = (await (
      await fetch(`${daemon.url}${API_ROUTES.ATTACHMENTS_UPLOAD}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'text/html',
          'X-Attachment-Name': encodeURIComponent('page.html'),
          'X-Attachment-Source': 'local',
        },
        body: Buffer.from('<h1>hi</h1>', 'utf8'),
      })
    ).json()) as UploadAttachmentResponse;

    // 1. Safe bitmap PNG -> 200 inline with nosniff and exact bytes
    const pngGet = await fetch(
      `${daemon.url}${API_ROUTES.ATTACHMENTS_CONTENT}?path=${encodeURIComponent(pngUpload.attachment.path)}`,
      { headers: { Authorization: `Bearer ${authToken}` } },
    );
    expect(pngGet.status).toBe(200);
    expect(pngGet.headers.get('x-content-type-options')).toBe('nosniff');
    expect(pngGet.headers.get('content-type')).toBe('image/png');
    expect(pngGet.headers.get('content-disposition')).toBeNull();
    expect(Buffer.from(await pngGet.arrayBuffer()).equals(pngBytes)).toBe(true);

    // 2. HEAD probe returns 200 with empty body
    const pngHead = await fetch(
      `${daemon.url}${API_ROUTES.ATTACHMENTS_CONTENT}?path=${encodeURIComponent(pngUpload.attachment.path)}`,
      { method: 'HEAD', headers: { Authorization: `Bearer ${authToken}` } },
    );
    expect(pngHead.status).toBe(200);
    expect((await pngHead.arrayBuffer()).byteLength).toBe(0);

    // 3. SVG & HTML -> forced Content-Disposition: attachment + nosniff (XSS defense)
    for (const activeUpload of [svgUpload, htmlUpload]) {
      const res = await fetch(
        `${daemon.url}${API_ROUTES.ATTACHMENTS_CONTENT}?path=${encodeURIComponent(activeUpload.attachment.path)}`,
        { headers: { Authorization: `Bearer ${authToken}` } },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-disposition')).toMatch(/^attachment;/);
    }

    // 4. Path traversal & out-of-scope paths -> 403
    const traversalPath = join(dataDir, 'attachments', '..', '..', 'etc', 'passwd');
    for (const forbiddenPath of [secretPath, traversalPath, 'relative/file.png']) {
      const res = await fetch(
        `${daemon.url}${API_ROUTES.ATTACHMENTS_CONTENT}?path=${encodeURIComponent(forbiddenPath)}`,
        { headers: { Authorization: `Bearer ${authToken}` } },
      );
      expect(res.status).toBe(403);
    }

    // 5. Symlink escape inside <dataDir>/attachments/ pointing outside -> 403 via realpathSync
    const attachmentsDir = join(dataDir, 'attachments');
    mkdirSync(attachmentsDir, { recursive: true });
    const symlinkPath = join(attachmentsDir, 'escaped-link.png');
    symlinkSync(secretPath, symlinkPath);

    const symlinkRes = await fetch(
      `${daemon.url}${API_ROUTES.ATTACHMENTS_CONTENT}?path=${encodeURIComponent(symlinkPath)}`,
      { headers: { Authorization: `Bearer ${authToken}` } },
    );
    expect(symlinkRes.status).toBe(403);

    // 6. Non-existent file strictly inside allowed directory -> 404
    const missingRes = await fetch(
      `${daemon.url}${API_ROUTES.ATTACHMENTS_CONTENT}?path=${encodeURIComponent(join(attachmentsDir, 'does-not-exist.png'))}`,
      { headers: { Authorization: `Bearer ${authToken}` } },
    );
    expect(missingRes.status).toBe(404);
  });

  it('directly guards filename sanitization, Content-Disposition escaping, upload size bounds, and path resolution invariants', () => {
    const expectHttpError = (fn: () => unknown, statusCode: number, code: string, messagePattern?: RegExp) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DaemonHttpError);
      const err = caught as DaemonHttpError;
      expect(err.statusCode).toBe(statusCode);
      expect(err.code).toBe(code);
      if (messagePattern) expect(err.message).toMatch(messagePattern);
    };

    // 1. sanitizeAttachmentFileName: filters '.' and '..' path segments & empty trailing segments
    const stamp = '20261208-120000';
    const shortId = 'deadbeef';
    expect(sanitizeAttachmentFileName('foo/report.txt/.', 'text/plain', 'local', stamp, shortId)).toEqual({
      displayName: 'report.txt',
      diskName: `att-${stamp}-${shortId}-report.txt`,
    });
    expect(sanitizeAttachmentFileName('foo/report.txt/..', 'text/plain', 'local', stamp, shortId)).toEqual({
      displayName: 'report.txt',
      diskName: `att-${stamp}-${shortId}-report.txt`,
    });
    expect(sanitizeAttachmentFileName('foo\\report.txt/', 'text/plain', 'local', stamp, shortId)).toEqual({
      displayName: 'report.txt',
      diskName: `att-${stamp}-${shortId}-report.txt`,
    });
    expect(sanitizeAttachmentFileName('../.././..', 'text/plain', 'local', stamp, shortId)).toEqual({
      displayName: `file-${shortId}.txt`,
      diskName: `att-${stamp}-${shortId}-file-${shortId}.txt`,
    });
    expect(sanitizeAttachmentFileName('./../.', 'image/png', 'clipboard', stamp, shortId)).toEqual({
      displayName: `clip-${stamp}-${shortId}.png`,
      diskName: `clip-${stamp}-${shortId}.png`,
    });

    // 2. buildAttachmentContentDisposition: strips control chars, escapes quotes/slashes, encodes RFC 5987 chars
    const trickyDisposition = buildAttachmentContentDisposition('bad"name\\sub/dir\r\n\x00\x1f\x7f(1)\'*.txt');
    expect(trickyDisposition).toBe(
      `attachment; filename="bad_name_sub_dir(1)'*.txt"; filename*=UTF-8''bad_name_sub_dir%281%29%27%2A.txt`,
    );
    expect(trickyDisposition).not.toMatch(/[\r\n\x00-\x1f\x7f]/);

    const nonAsciiDisposition = buildAttachmentContentDisposition('截图 "测试"\\v1.png');
    expect(nonAsciiDisposition).toBe(
      `attachment; filename="__ _____v1.png"; filename*=UTF-8''%E6%88%AA%E5%9B%BE%20_%E6%B5%8B%E8%AF%95__v1.png`,
    );
    expect(buildAttachmentContentDisposition('\r\n \x00 \x7f')).toBe(
      `attachment; filename="attachment"; filename*=UTF-8''attachment`,
    );

    // 3. saveUploadedAttachment: empty buffer, > maxBytes rejected, == maxBytes allowed
    const dataDir = makeTempDir('24h-att-unit-');
    expectHttpError(
      () => saveUploadedAttachment(dataDir, Buffer.alloc(0), { name: 'empty.txt', maxBytes: 16 }),
      400,
      'EMPTY_ATTACHMENT',
    );
    expectHttpError(
      () => saveUploadedAttachment(dataDir, Buffer.alloc(17, 0x41), { name: 'too-big.txt', maxBytes: 16 }),
      413,
      'PAYLOAD_TOO_LARGE',
    );
    const exactMax = saveUploadedAttachment(dataDir, Buffer.alloc(16, 0x42), {
      name: 'exact.bin',
      maxBytes: 16,
    });
    expect(exactMax.sizeBytes).toBe(16);
    expect(readFileSync(exactMax.path).length).toBe(16);

    const savedClip = saveUploadedAttachment(dataDir, Buffer.from([0x89, 0x50, 0x4e, 0x47]), {
      name: 'clip.png',
      mimeType: 'image/png',
      source: 'clipboard',
    });

    // 4. resolveAllowedAttachmentFile: null byte, relative path, root/sibling/traversal escape, non-file, symlink escape
    const attachmentsDir = join(resolve(dataDir), 'attachments');
    const siblingDir = `${attachmentsDir}-evil`;
    mkdirSync(siblingDir, { recursive: true });
    const siblingFile = join(siblingDir, 'escape.txt');
    writeFileSync(siblingFile, 'outside', 'utf8');
    const nestedDir = join(attachmentsDir, 'subdir');
    mkdirSync(nestedDir, { recursive: true });
    const symlinkEscape = join(attachmentsDir, 'link-escape.txt');
    symlinkSync(siblingFile, symlinkEscape);

    // Valid files in BOTH attachments/ and clipboard/ resolve cleanly
    const resolvedAtt = resolveAllowedAttachmentFile(dataDir, exactMax.path);
    expect(resolvedAtt.realPath).toBe(realpathSync(exactMax.path));
    expect(resolvedAtt.safeInline).toBe(false);
    const resolvedClip = resolveAllowedAttachmentFile(dataDir, savedClip.path);
    expect(resolvedClip.realPath).toBe(realpathSync(savedClip.path));
    expect(resolvedClip.safeInline).toBe(true);

    // Missing/blank path -> 400 VALIDATION_ERROR
    for (const missing of [undefined, null, '', '   ']) {
      expectHttpError(() => resolveAllowedAttachmentFile(dataDir, missing), 400, 'VALIDATION_ERROR');
    }
    // Null byte -> 403 FORBIDDEN_ATTACHMENT_PATH
    expectHttpError(
      () => resolveAllowedAttachmentFile(dataDir, `${exactMax.path}\0.png`),
      403,
      'FORBIDDEN_ATTACHMENT_PATH',
      /not allowed/i,
    );
    // Relative path -> 403 FORBIDDEN_ATTACHMENT_PATH (specifically rejected as non-absolute)
    expectHttpError(
      () => resolveAllowedAttachmentFile(dataDir, 'attachments/exact.bin'),
      403,
      'FORBIDDEN_ATTACHMENT_PATH',
      /must be absolute/i,
    );
    // Root directory itself, sibling prefix directory, and parent traversal -> 403 outside allowed directories
    for (const escaped of [attachmentsDir, siblingFile, join(attachmentsDir, '..', 'outside.txt')]) {
      expectHttpError(
        () => resolveAllowedAttachmentFile(dataDir, escaped),
        403,
        'FORBIDDEN_ATTACHMENT_PATH',
        /outside allowed/i,
      );
    }
    // Subdirectory inside allowed root -> passes lexical & realpath containment, rejected by stats.isFile()
    expectHttpError(
      () => resolveAllowedAttachmentFile(dataDir, nestedDir),
      403,
      'FORBIDDEN_ATTACHMENT_PATH',
      /not a regular file/i,
    );
    // Symlink inside allowed root pointing outside -> rejected by realpathSync containment
    expectHttpError(
      () => resolveAllowedAttachmentFile(dataDir, symlinkEscape),
      403,
      'FORBIDDEN_ATTACHMENT_PATH',
      /symlink escapes/i,
    );
    // Missing regular file inside allowed root -> 404 ATTACHMENT_NOT_FOUND
    expectHttpError(
      () => resolveAllowedAttachmentFile(dataDir, join(attachmentsDir, 'missing.txt')),
      404,
      'ATTACHMENT_NOT_FOUND',
    );
  });
});
