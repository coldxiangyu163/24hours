import {
  MAX_ATTACHMENT_UPLOAD_BYTES,
  type DaemonHealth,
  type TaskAttachment,
  type TaskAttachmentKind,
  type TaskAttachmentSource,
} from '@24hours/shared';
import { apiClient, ApiClientError } from '../api/client';
import { translate } from '../i18n/translate';
import { useAppStore } from '../store/appStore';
import type { AttachmentThumbnailResult, DaemonBridgeInfo, TwentyFourHoursBridge } from '../vite-env';
import { copyToClipboard } from './format';
import { detectRendererPlatform, type RendererPlatform } from './platform';

export const MAX_CLIENT_ATTACHMENTS = 32;

const SAFE_POSIX_BARE_PATH_RE = /^[A-Za-z0-9_./:@%+=,-]+$/;
const SAFE_WINDOWS_BARE_PATH_RE = /^[A-Za-z0-9_.:\\/+-]+$/;
const WINDOWS_DOUBLE_QUOTE_UNSAFE_RE = /["$`%!]|\\$/;
const ASCII_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg|avif|ico|tiff?)$/i;

const MIME_TO_DEFAULT_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/avif': '.avif',
};

export interface AttachmentUploadDecisionContext {
  /** Whether an Electron desktop bridge (`window.twentyFourHours`) is available (false in Web browser mode). */
  hasElectronBridge: boolean;
  /** Target daemon base URL (e.g. `http://127.0.0.1:24042` or `http://100.64.0.1:24042`). */
  daemonUrl: string;
  /** Optional Electron `DaemonBridgeInfo` from `getDaemonInfo()` / `setDaemonTarget()`. */
  daemonInfo?: Pick<DaemonBridgeInfo, 'mode' | 'embedded'> | null;
  /** Optional `/api/health` snapshot from the connected daemon. */
  health?: Pick<DaemonHealth, 'platform'> | null;
  /** Local renderer OS platform (`win32` | `darwin` | `linux`). */
  rendererPlatform: RendererPlatform;
}

export interface ResolvedAttachmentThumbnail extends AttachmentThumbnailResult {
  /** True when the attachment preview/availability was resolved via the connected daemon HTTP API. */
  remote?: boolean;
}

export type OpenOrDownloadAttachmentOutcome =
  | { ok: true; mode: 'local' | 'downloaded' | 'copied_path' | 'remote_host_path_copied' }
  | { ok: false; mode: 'unavailable_copied_path' | 'local_error'; error?: string };

/**
 * Returns true if `rawUrl` targets a local loopback interface (`127.x.x.x`, `localhost`, `::1`).
 */
export function isLoopbackDaemonUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1') return true;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  } catch {
    return false;
  }
}

/**
 * Decides whether attachments MUST be uploaded to the daemon via `POST /api/attachments/upload`
 * instead of passing local filesystem paths zero-copy.
 *
 * Zero-copy local paths are ONLY allowed when:
 * 1. An Electron desktop bridge is present, AND
 * 2. Either the embedded local daemon is active (`daemonInfo.embedded === true`), OR
 *    the daemon URL is loopback, `daemonInfo.mode !== 'remote'`, AND `health.platform === rendererPlatform`.
 *
 * Every remote connection (non-loopback LAN/Tailscale, explicit `mode === 'remote'`, cross-OS
 * loopback tunnels like Windows -> Linux, or unknown remote health) and Web browser mode MUST upload.
 */
export function shouldUploadAttachmentsToDaemon(ctx: AttachmentUploadDecisionContext): boolean {
  if (!ctx.hasElectronBridge) return true;
  if (ctx.daemonInfo?.embedded === true) return false;
  if (ctx.daemonInfo?.mode === 'remote') return true;
  if (!isLoopbackDaemonUrl(ctx.daemonUrl)) return true;
  if (!ctx.health?.platform) return true;
  return ctx.health.platform !== ctx.rendererPlatform;
}

/**
 * Resolves the target shell platform for escaping paths injected into a PTY pane.
 * Prefers the connected daemon host's OS (`health.platform`) so remote cross-OS sessions
 * (e.g. Windows client -> Linux daemon) escape paths for the remote shell.
 */
export function resolveTerminalShellPlatform(daemonPlatform?: string | null): RendererPlatform {
  if (daemonPlatform === 'win32' || daemonPlatform === 'darwin' || daemonPlatform === 'linux') {
    return daemonPlatform;
  }
  return detectRendererPlatform();
}

function getDesktopBridge(): TwentyFourHoursBridge | undefined {
  return typeof window !== 'undefined' ? window.twentyFourHours : undefined;
}

function hasDesktopAttachmentBridge(bridge: TwentyFourHoursBridge | undefined): boolean {
  if (!bridge) return false;
  return (
    bridge.isElectron === true ||
    typeof bridge.pickAttachments === 'function' ||
    typeof bridge.readClipboardAttachments === 'function' ||
    typeof bridge.inspectAttachmentPaths === 'function'
  );
}

function shouldUploadCurrentSessionAttachments(): boolean {
  const bridge = getDesktopBridge();
  const state = useAppStore.getState();
  const daemonUrl = state.daemonUrl || apiClient.getBaseUrl();
  return shouldUploadAttachmentsToDaemon({
    hasElectronBridge: hasDesktopAttachmentBridge(bridge),
    daemonUrl,
    daemonInfo: state.daemonInfo,
    health: state.health,
    rendererPlatform: detectRendererPlatform({ bridge }),
  });
}

interface DaemonConnectionSnapshot {
  daemonUrl: string;
  authToken: string;
}

function captureDaemonConnectionSnapshot(): DaemonConnectionSnapshot {
  const state = useAppStore.getState();
  const daemonUrl = (apiClient.getBaseUrl() || state.daemonUrl || '').trim().replace(/\/+$/, '');
  const authToken = (apiClient.getAuthToken() || state.authToken || '').trim();
  return { daemonUrl, authToken };
}

function isDaemonConnectionSnapshotCurrent(snapshot: DaemonConnectionSnapshot): boolean {
  const current = captureDaemonConnectionSnapshot();
  return current.daemonUrl === snapshot.daemonUrl && current.authToken === snapshot.authToken;
}

function reportAttachmentUploadError(fileName: string, err: unknown): void {
  const state = useAppStore.getState();
  const locale = state.locale;
  const limitMb = Math.round(MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024));
  let description: string;
  let errorTag = 'generic';

  if (err instanceof ApiClientError) {
    if (err.status === 413 || err.code === 'PAYLOAD_TOO_LARGE') {
      errorTag = 'too_large';
      description = translate(locale, 'board.attachments.uploadTooLarge', {
        name: fileName,
        limitMb,
      });
    } else if (err.code === 'EMPTY_ATTACHMENT') {
      errorTag = 'empty';
      description = translate(locale, 'board.attachments.uploadEmpty', { name: fileName });
    } else if (err.status === 401 || err.status === 403) {
      errorTag = 'unauthorized';
      description = translate(locale, 'board.attachments.uploadUnauthorized', { name: fileName });
    } else {
      errorTag = err.code || `http_${err.status}`;
      description = translate(locale, 'board.attachments.uploadGenericError', {
        name: fileName,
        reason: err.message,
      });
    }
  } else {
    const reason = err instanceof Error ? err.message : String(err || 'Upload failed');
    description = translate(locale, 'board.attachments.uploadGenericError', {
      name: fileName,
      reason,
    });
  }

  state.pushToast({
    title: translate(locale, 'board.attachments.uploadFailed'),
    description,
    tone: 'error',
    dedupKey: `attachment-upload-error:${fileName}:${errorTag}`,
  });
}

function inferBrowserFileName(file: File, source: TaskAttachmentSource): string {
  const raw = typeof file.name === 'string' ? file.name.trim() : '';
  if (raw) return raw;
  const ext = MIME_TO_DEFAULT_EXT[(file.type || '').toLowerCase()] ?? (source === 'clipboard' ? '.png' : '');
  return source === 'clipboard' ? `clipboard${ext}` : `attachment${ext}`;
}

async function uploadBrowserFilesToDaemon(
  files: readonly File[],
  source: TaskAttachmentSource,
  snapshot: DaemonConnectionSnapshot = captureDaemonConnectionSnapshot(),
): Promise<TaskAttachment[]> {
  const uploaded: TaskAttachment[] = [];
  for (const file of files) {
    if (!isDaemonConnectionSnapshotCurrent(snapshot)) {
      return [];
    }
    const name = inferBrowserFileName(file, source);
    if (file.size === 0) {
      reportAttachmentUploadError(
        name,
        new ApiClientError(400, 'EMPTY_ATTACHMENT', 'Attachment upload body is empty.'),
      );
      continue;
    }
    if (file.size > MAX_ATTACHMENT_UPLOAD_BYTES) {
      reportAttachmentUploadError(
        name,
        new ApiClientError(
          413,
          'PAYLOAD_TOO_LARGE',
          `Attachment exceeds the ${Math.round(MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024))} MB upload limit.`,
        ),
      );
      continue;
    }

    try {
      const att = await apiClient.uploadAttachment({
        data: file,
        name,
        mimeType: file.type || undefined,
        source,
      });
      if (!isDaemonConnectionSnapshotCurrent(snapshot)) {
        return [];
      }
      uploaded.push(att);
    } catch (err) {
      if (!isDaemonConnectionSnapshotCurrent(snapshot)) {
        return [];
      }
      reportAttachmentUploadError(name, err);
    }
  }
  return isDaemonConnectionSnapshotCurrent(snapshot) ? uploaded : [];
}

/**
 * Reads local Electron attachments via `readAttachmentBytes` (or optional dropped `File` fallback)
 * and uploads them to the connected daemon. Locks the target daemon snapshot for the entire batch
 * (aborting remaining items and discarding stale results if the daemon changes mid-upload), and
 * NEVER falls back to returning unreachable client paths.
 */
async function uploadLocalAttachmentsToDaemon(
  localAttachments: readonly TaskAttachment[],
  fallbackFilesByPath?: ReadonlyMap<string, File>,
): Promise<TaskAttachment[]> {
  const bridge = getDesktopBridge();
  const snapshot = captureDaemonConnectionSnapshot();
  const uploaded: TaskAttachment[] = [];

  for (const att of localAttachments) {
    if (!isDaemonConnectionSnapshotCurrent(snapshot)) {
      return [];
    }

    const displayName = att.name || att.path;
    const source: TaskAttachmentSource = att.source === 'clipboard' ? 'clipboard' : 'local';

    if (bridge?.readAttachmentBytes) {
      let readRes;
      try {
        readRes = await bridge.readAttachmentBytes(att.path);
      } catch (err) {
        if (!isDaemonConnectionSnapshotCurrent(snapshot)) {
          return [];
        }
        reportAttachmentUploadError(displayName, err);
        continue;
      }

      if (!isDaemonConnectionSnapshotCurrent(snapshot)) {
        return [];
      }

      if (!readRes.ok || !readRes.bytes) {
        if (readRes.code === 'TOO_LARGE') {
          reportAttachmentUploadError(
            displayName,
            new ApiClientError(
              413,
              'PAYLOAD_TOO_LARGE',
              readRes.error || 'Attachment exceeds upload size limit.',
            ),
          );
          continue;
        }
        const fallbackFile = fallbackFilesByPath?.get(att.path);
        if (fallbackFile) {
          const fallbackUploaded = await uploadBrowserFilesToDaemon([fallbackFile], source, snapshot);
          if (!isDaemonConnectionSnapshotCurrent(snapshot)) {
            return [];
          }
          uploaded.push(...fallbackUploaded);
          continue;
        }
        reportAttachmentUploadError(
          displayName,
          new Error(readRes.error || 'Could not read local attachment bytes.'),
        );
        continue;
      }

      try {
        const remoteAtt = await apiClient.uploadAttachment({
          data: readRes.bytes,
          name: att.name || readRes.name || 'attachment',
          mimeType: att.mimeType || readRes.mimeType,
          source,
        });
        if (!isDaemonConnectionSnapshotCurrent(snapshot)) {
          return [];
        }
        uploaded.push(remoteAtt);
      } catch (err) {
        if (!isDaemonConnectionSnapshotCurrent(snapshot)) {
          return [];
        }
        reportAttachmentUploadError(displayName, err);
      }
      continue;
    }

    const fallbackFile = fallbackFilesByPath?.get(att.path);
    if (fallbackFile) {
      const fallbackUploaded = await uploadBrowserFilesToDaemon([fallbackFile], source, snapshot);
      if (!isDaemonConnectionSnapshotCurrent(snapshot)) {
        return [];
      }
      uploaded.push(...fallbackUploaded);
      continue;
    }

    reportAttachmentUploadError(
      displayName,
      new Error('Desktop bridge cannot read local attachment bytes for remote upload.'),
    );
  }

  return isDaemonConnectionSnapshotCurrent(snapshot) ? uploaded : [];
}

function pickBrowserFilesViaInput(): Promise<File[]> {
  if (typeof document === 'undefined') return Promise.resolve([]);

  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.top = '-9999px';
    input.style.opacity = '0';

    let settled = false;
    let focusTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      if (focusTimer !== null) {
        clearTimeout(focusTimer);
        focusTimer = null;
      }
      input.removeEventListener('change', onChange);
      input.removeEventListener('cancel', onCancel);
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onWindowFocus);
      }
      input.remove();
      resolve(files);
    };

    const onChange = () => {
      finish(Array.from(input.files ?? []));
    };

    const onCancel = () => {
      finish([]);
    };

    const onWindowFocus = () => {
      if (focusTimer !== null) clearTimeout(focusTimer);
      focusTimer = setTimeout(() => {
        finish(Array.from(input.files ?? []));
      }, 300);
    };

    input.addEventListener('change', onChange);
    input.addEventListener('cancel', onCancel);
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onWindowFocus);
    }

    document.body.appendChild(input);
    input.click();
  });
}

/**
 * Escapes a single local filesystem path for safe injection into an interactive
 * terminal PTY without executing shell metacharacters or submitting control bytes.
 */
export function escapePathForTerminalShell(
  rawPath: string,
  platform?: RendererPlatform,
): string {
  const sanitized = rawPath.replace(ASCII_CONTROL_CHARS_RE, '');
  if (!sanitized) return '';

  const targetPlatform = platform ?? detectRendererPlatform();
  if (targetPlatform === 'win32') {
    if (!sanitized.startsWith('-') && SAFE_WINDOWS_BARE_PATH_RE.test(sanitized)) {
      return sanitized;
    }
    if (!WINDOWS_DOUBLE_QUOTE_UNSAFE_RE.test(sanitized)) {
      return `"${sanitized}"`;
    }
    return `'${sanitized.replace(/'/g, "''")}'`;
  }

  if (!sanitized.startsWith('-') && SAFE_POSIX_BARE_PATH_RE.test(sanitized)) {
    return sanitized;
  }
  return `'${sanitized.replace(/'/g, "'\\''")}'`;
}

/**
 * Formats one or more local paths into a single space-separated terminal input payload.
 * Strictly preserves local paths only and NEVER appends `\r` or `\n`.
 */
export function formatTerminalPathPayload(
  paths: readonly string[],
  platform?: RendererPlatform,
): string {
  return paths
    .map((p) => escapePathForTerminalShell(p, platform))
    .filter((p) => p.length > 0)
    .join(' ');
}

/**
 * Checks whether a paste event carries file or image items (as opposed to plain text).
 */
export function hasClipboardFileOrImage(data: ClipboardEventLike['clipboardData']): boolean {
  if (!data) return false;
  const items = data.items ? Array.from(data.items) : [];
  const files = data.files ? Array.from(data.files) : [];
  return (
    files.length > 0 ||
    items.some((item) => item.kind === 'file' || item.type.startsWith('image/'))
  );
}

function extractClipboardFilesSync(data: ClipboardEventLike['clipboardData']): File[] {
  if (!data) return [];
  const rawFiles: File[] = [];

  // Chromium exposes the same pasted screenshot in both `clipboardData.files` and
  // `clipboardData.items[].getAsFile()` as two separate File instances. Prefer `data.files`
  // when non-empty, falling back to `data.items` only when `data.files` is empty, and
  // deduplicate by content fingerprint `(name, size, type, lastModified)`.
  if (data.files && data.files.length > 0) {
    for (const file of Array.from(data.files)) {
      if (file) rawFiles.push(file);
    }
  } else if (data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind === 'file' && typeof item.getAsFile === 'function') {
        const file = item.getAsFile();
        if (file) rawFiles.push(file);
      }
    }
  }

  const result: File[] = [];
  const seenKeys = new Set<string>();
  for (const file of rawFiles) {
    const key = `${file.name}\0${file.size}\0${file.type}\0${file.lastModified}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      result.push(file);
    }
  }

  return result;
}

/**
 * Reads clipboard image/file attachments directly via Electron native IPC
 * (used by non-macOS `Ctrl+Shift+V` terminal paste when clipboard holds screenshots or files).
 * Automatically uploads to remote daemons when connected cross-host.
 */
export async function readNativeClipboardAttachmentsDirect(): Promise<TaskAttachment[]> {
  const bridge = getDesktopBridge();
  if (!bridge?.readClipboardAttachments) return [];
  let nativeAttachments: TaskAttachment[];
  try {
    nativeAttachments = await bridge.readClipboardAttachments();
  } catch {
    return [];
  }
  if (nativeAttachments.length === 0) return [];
  if (!shouldUploadCurrentSessionAttachments()) {
    return nativeAttachments;
  }
  return uploadLocalAttachmentsToDaemon(nativeAttachments);
}

const THUMBNAIL_CACHE_LIMIT = 200;
const thumbnailCache = new Map<string, ResolvedAttachmentThumbnail>();
const inFlightThumbnails = new Map<string, Promise<ResolvedAttachmentThumbnail>>();
let thumbnailCacheConfigKey = '';
let thumbnailCacheGeneration = 0;

apiClient.onConfigChange(() => {
  clearAttachmentThumbnailCache();
});

function revokeBlobUrlIfNeeded(entry: ResolvedAttachmentThumbnail | undefined): void {
  if (
    entry?.dataUrl &&
    entry.dataUrl.startsWith('blob:') &&
    typeof URL !== 'undefined' &&
    typeof URL.revokeObjectURL === 'function'
  ) {
    try {
      URL.revokeObjectURL(entry.dataUrl);
    } catch {
      // ignore revoke errors
    }
  }
}

function setThumbnailCacheEntry(key: string, value: ResolvedAttachmentThumbnail): void {
  const existing = thumbnailCache.get(key);
  if (existing && existing.dataUrl !== value.dataUrl) {
    revokeBlobUrlIfNeeded(existing);
  }
  if (thumbnailCache.size >= THUMBNAIL_CACHE_LIMIT && !thumbnailCache.has(key)) {
    const oldestKey = thumbnailCache.keys().next().value;
    if (oldestKey !== undefined) {
      revokeBlobUrlIfNeeded(thumbnailCache.get(oldestKey));
      thumbnailCache.delete(oldestKey);
    }
  }
  thumbnailCache.set(key, value);
}

export function mergeAttachments(
  current: readonly TaskAttachment[],
  incoming: readonly TaskAttachment[],
): TaskAttachment[] {
  if (incoming.length === 0) return [...current];
  const seen = new Set(current.map((item) => item.path));
  const merged = [...current];
  for (const item of incoming) {
    if (!item.path || seen.has(item.path)) continue;
    if (merged.length >= MAX_CLIENT_ATTACHMENTS) break;
    seen.add(item.path);
    merged.push(item);
  }
  return merged;
}

export function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

/**
 * Picks attachments via Electron native file dialog (zero-copy for local same-host daemon,
 * binary upload for remote daemon) or `<input type="file" multiple>` upload in Web mode.
 */
export async function pickNativeAttachments(defaultPath?: string): Promise<TaskAttachment[]> {
  const bridge = getDesktopBridge();
  if (bridge?.pickAttachments) {
    let picked: TaskAttachment[];
    try {
      picked = await bridge.pickAttachments(defaultPath ? { defaultPath } : undefined);
    } catch {
      return [];
    }
    if (picked.length === 0) return [];
    if (!shouldUploadCurrentSessionAttachments()) {
      return picked;
    }
    return uploadLocalAttachmentsToDaemon(picked);
  }

  const browserFiles = await pickBrowserFilesViaInput();
  if (browserFiles.length === 0) return [];
  return uploadBrowserFilesToDaemon(browserFiles, 'local');
}

export interface ClipboardEventLike {
  clipboardData?: {
    items?: ArrayLike<{ kind: string; type: string; getAsFile?: () => File | null }> | null;
    files?: ArrayLike<File> | null;
    getData?: (format: string) => string;
  } | null;
  preventDefault: () => void;
}

/**
 * Handles paste events across Electron (local zero-copy & remote upload) and Web mode:
 * - Plain text pastes pass through untouched with zero delay.
 * - Images or copied files are captured synchronously before any `await`, then either
 *   referenced zero-copy (same-host local daemon) or uploaded to the remote daemon.
 */
export async function readNativeAttachmentsOnPaste(
  e: ClipboardEventLike,
): Promise<TaskAttachment[]> {
  const bridge = getDesktopBridge();
  const data = e.clipboardData;
  const hasFileOrImage = hasClipboardFileOrImage(data);
  const plainText = data?.getData ? data.getData('text/plain') : '';
  const hasPlainText = Boolean(plainText && plainText.length > 0);

  // Regular text paste: never touch or delay
  if (!hasFileOrImage && hasPlainText) {
    return [];
  }

  // Capture browser File references synchronously before awaiting any IPC/network call
  const clipboardFiles = extractClipboardFilesSync(data);

  // Synchronously prevent default before awaiting IPC/upload when clipboard holds file/image payload
  if (hasFileOrImage) {
    e.preventDefault();
  }

  const shouldUpload = shouldUploadCurrentSessionAttachments();

  if (bridge?.readClipboardAttachments) {
    let nativeAttachments: TaskAttachment[];
    try {
      nativeAttachments = await bridge.readClipboardAttachments();
    } catch {
      nativeAttachments = [];
    }

    if (nativeAttachments.length > 0) {
      if (!shouldUpload) {
        return nativeAttachments;
      }
      return uploadLocalAttachmentsToDaemon(nativeAttachments);
    }

    if (shouldUpload && clipboardFiles.length > 0) {
      return uploadBrowserFilesToDaemon(clipboardFiles, 'clipboard');
    }
    return [];
  }

  // Pure Web browser mode: upload pasted clipboard files/images directly to daemon
  if (clipboardFiles.length === 0) return [];
  return uploadBrowserFilesToDaemon(clipboardFiles, 'clipboard');
}

export interface FileDropDataTransferLike {
  files?: ArrayLike<File> | null;
  types?: ArrayLike<string> | null;
}

export function isFileDragEvent(dataTransfer: FileDropDataTransferLike | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.files && dataTransfer.files.length > 0) return true;
  if (dataTransfer.types) {
    return Array.from(dataTransfer.types).includes('Files');
  }
  return false;
}

/**
 * Resolves dropped files:
 * - Same-host Electron daemon: zero-copy local paths via `webUtils.getPathForFile` + `inspectAttachmentPaths`.
 * - Remote Electron daemon or Web browser: uploads binary content to `POST /api/attachments/upload`.
 */
export async function inspectDroppedNativeAttachments(
  dataTransfer: FileDropDataTransferLike | null | undefined,
): Promise<TaskAttachment[]> {
  const droppedFiles = dataTransfer?.files ? Array.from(dataTransfer.files) : [];
  if (droppedFiles.length === 0) {
    return [];
  }

  const bridge = getDesktopBridge();
  const shouldUpload = shouldUploadCurrentSessionAttachments();

  if (bridge?.inspectAttachmentPaths && bridge?.getPathForFile) {
    const paths: string[] = [];
    const fileByPath = new Map<string, File>();
    const unmappedFiles: File[] = [];

    for (const file of droppedFiles) {
      const resolved = bridge.getPathForFile(file) || '';
      const trimmed = resolved.trim();
      if (trimmed.length > 0) {
        paths.push(trimmed);
        fileByPath.set(trimmed, file);
      } else {
        unmappedFiles.push(file);
      }
    }

    if (!shouldUpload) {
      if (paths.length === 0) return [];
      try {
        return await bridge.inspectAttachmentPaths(paths);
      } catch {
        return [];
      }
    }

    const snapshot = captureDaemonConnectionSnapshot();
    const results: TaskAttachment[] = [];
    if (paths.length > 0) {
      let inspected: TaskAttachment[] = [];
      try {
        inspected = await bridge.inspectAttachmentPaths(paths);
      } catch {
        inspected = [];
      }
      if (!isDaemonConnectionSnapshotCurrent(snapshot)) {
        return [];
      }
      if (inspected.length > 0) {
        results.push(...(await uploadLocalAttachmentsToDaemon(inspected, fileByPath)));
      }
    }
    if (!isDaemonConnectionSnapshotCurrent(snapshot)) {
      return [];
    }
    if (unmappedFiles.length > 0) {
      results.push(...(await uploadBrowserFilesToDaemon(unmappedFiles, 'local', snapshot)));
    }
    return isDaemonConnectionSnapshotCurrent(snapshot) ? results : [];
  }

  // Pure Web browser mode: upload dropped File objects directly
  return uploadBrowserFilesToDaemon(droppedFiles, 'local');
}

export async function getCachedAttachmentThumbnail(
  filePath: string,
  kind?: TaskAttachmentKind,
): Promise<ResolvedAttachmentThumbnail> {
  const baseUrl = apiClient.getBaseUrl() || useAppStore.getState().daemonUrl || '';
  const authToken = apiClient.getAuthToken() || useAppStore.getState().authToken || '';
  const configKey = `${baseUrl}\0${authToken}`;
  if (thumbnailCacheConfigKey && thumbnailCacheConfigKey !== configKey) {
    clearAttachmentThumbnailCache();
  }
  thumbnailCacheConfigKey = configKey;

  const isImage = kind === 'image' || (kind === undefined && IMAGE_EXT_RE.test(filePath));
  const cacheKey = `${configKey}\0${isImage ? 'img' : 'file'}\0${filePath}`;

  const cached = thumbnailCache.get(cacheKey);
  if (cached) return cached;

  const existingInFlight = inFlightThumbnails.get(cacheKey);
  if (existingInFlight) return existingInFlight;

  const generation = thumbnailCacheGeneration;
  const task = (async (): Promise<ResolvedAttachmentThumbnail> => {
    const bridge = getDesktopBridge();
    const isRemoteSession = shouldUploadCurrentSessionAttachments();

    // 1. Try local disk thumbnail ONLY on same-host local sessions (skip on remote sessions
    //    so a coincidental local file at the same OS path never shadows the remote daemon file).
    if (!isRemoteSession && bridge?.getAttachmentThumbnail) {
      try {
        const local = await bridge.getAttachmentThumbnail(filePath);
        if (local.exists) {
          const resolved: ResolvedAttachmentThumbnail = { ...local, remote: false };
          if (generation === thumbnailCacheGeneration) {
            setThumbnailCacheEntry(cacheKey, resolved);
          }
          return resolved;
        }
      } catch {
        // Fall through to remote daemon lookup if available
      }
    }

    // 2. Fall back to authenticated daemon content endpoint when missing locally, remote, or in Web mode
    if (baseUrl) {
      if (isImage) {
        try {
          const { blob } = await apiClient.fetchAttachmentContent(filePath);
          const dataUrl =
            typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
              ? URL.createObjectURL(blob)
              : null;
          if (generation !== thumbnailCacheGeneration || thumbnailCacheConfigKey !== configKey) {
            revokeBlobUrlIfNeeded({ exists: true, dataUrl });
            return { exists: false, dataUrl: null, remote: true };
          }
          const resolved: ResolvedAttachmentThumbnail = {
            exists: true,
            dataUrl,
            remote: true,
          };
          setThumbnailCacheEntry(cacheKey, resolved);
          return resolved;
        } catch (err) {
          if (err instanceof ApiClientError) {
            if (err.status === 403 && isRemoteSession) {
              // File lives on remote daemon host outside <dataDir>/attachments|clipboard
              const resolved: ResolvedAttachmentThumbnail = {
                exists: true,
                dataUrl: null,
                remote: true,
              };
              if (generation === thumbnailCacheGeneration) {
                setThumbnailCacheEntry(cacheKey, resolved);
              }
              return resolved;
            }
            if (err.status === 404 || err.status === 403) {
              const resolved: ResolvedAttachmentThumbnail = {
                exists: false,
                dataUrl: null,
                remote: isRemoteSession,
              };
              if (generation === thumbnailCacheGeneration) {
                setThumbnailCacheEntry(cacheKey, resolved);
              }
              return resolved;
            }
          }
          // Do not cache transient 401/5xx/network failures
          return { exists: false, dataUrl: null, remote: isRemoteSession };
        }
      }

      if (isRemoteSession || !bridge?.getAttachmentThumbnail) {
        try {
          const head = await apiClient.headAttachmentContent(filePath);
          if (head.ok || head.status === 403) {
            const resolved: ResolvedAttachmentThumbnail = {
              exists: true,
              dataUrl: null,
              remote: true,
            };
            if (generation === thumbnailCacheGeneration) {
              setThumbnailCacheEntry(cacheKey, resolved);
            }
            return resolved;
          }
          if (head.status === 404) {
            const resolved: ResolvedAttachmentThumbnail = {
              exists: false,
              dataUrl: null,
              remote: true,
            };
            if (generation === thumbnailCacheGeneration) {
              setThumbnailCacheEntry(cacheKey, resolved);
            }
            return resolved;
          }
          // Do NOT cache transient 401 / 5xx responses
          return { exists: false, dataUrl: null, remote: true };
        } catch {
          return { exists: false, dataUrl: null, remote: true };
        }
      }
    }

    const fallback: ResolvedAttachmentThumbnail = {
      exists: !bridge?.getAttachmentThumbnail,
      dataUrl: null,
      remote: !bridge?.getAttachmentThumbnail,
    };
    if (generation === thumbnailCacheGeneration) {
      setThumbnailCacheEntry(cacheKey, fallback);
    }
    return fallback;
  })();

  inFlightThumbnails.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inFlightThumbnails.delete(cacheKey);
  }
}

export function clearAttachmentThumbnailCache(): void {
  thumbnailCacheGeneration += 1;
  for (const entry of thumbnailCache.values()) {
    revokeBlobUrlIfNeeded(entry);
  }
  thumbnailCache.clear();
  inFlightThumbnails.clear();
}

export async function openNativeAttachment(
  filePath: string,
  options?: { revealInFolder?: boolean },
): Promise<{ ok: boolean; error?: string }> {
  const bridge = getDesktopBridge();
  if (!bridge?.openAttachmentPath) {
    return { ok: false, error: 'Desktop bridge unavailable.' };
  }
  try {
    return await bridge.openAttachmentPath(filePath, options);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function triggerBlobDownload(blob: Blob, fileName: string): boolean {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fileName || 'attachment';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // ignore
    }
  }, 60_000);
  return true;
}

/**
 * Opens a local attachment natively when present on disk; when connected remotely or when the file
 * does not exist locally, downloads the attachment via authenticated `GET /api/attachments/content`
 * or copies its remote daemon path with a clear user-facing outcome (never a silent dead click).
 */
export async function openOrDownloadAttachment(
  attachment: TaskAttachment,
  options?: { revealInFolder?: boolean; isRemote?: boolean },
): Promise<OpenOrDownloadAttachmentOutcome> {
  const bridge = getDesktopBridge();
  const treatAsRemote = Boolean(options?.isRemote) || !bridge?.openAttachmentPath;

  if (!treatAsRemote && bridge?.openAttachmentPath) {
    const localRes = await openNativeAttachment(attachment.path, {
      revealInFolder: options?.revealInFolder,
    });
    if (localRes.ok) {
      return { ok: true, mode: 'local' };
    }
    // If same-machine session and not explicitly remote, try remote download only when not revealInFolder;
    // otherwise fall through to copy path / surface clear error.
    if (!shouldUploadCurrentSessionAttachments()) {
      return { ok: false, mode: 'local_error', error: localRes.error };
    }
  }

  if (options?.revealInFolder) {
    await copyToClipboard(attachment.path);
    return { ok: true, mode: 'copied_path' };
  }

  try {
    const { blob } = await apiClient.fetchAttachmentContent(attachment.path);
    if (triggerBlobDownload(blob, attachment.name)) {
      return { ok: true, mode: 'downloaded' };
    }
    await copyToClipboard(attachment.path);
    return { ok: true, mode: 'copied_path' };
  } catch (err) {
    await copyToClipboard(attachment.path);
    if (err instanceof ApiClientError && err.status === 403) {
      return { ok: true, mode: 'remote_host_path_copied' };
    }
    return {
      ok: false,
      mode: 'unavailable_copied_path',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
