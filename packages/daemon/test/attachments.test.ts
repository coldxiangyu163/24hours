import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { API_ROUTES, MAX_ATTACHMENT_UPLOAD_BYTES, type UploadAttachmentResponse } from '@24hours/shared';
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
});
