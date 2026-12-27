import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowLeft, ChevronRight, FileText, Folder, FolderOpen, Link2, RefreshCw, Search, SlidersHorizontal, X } from 'lucide-react';
import type {
  WorkspaceFileContentResponse,
  WorkspaceFileEntry,
  WorkspaceFileSearchResponse,
  WorkspaceFilesResponse,
} from '@24hours/shared';
import { ApiClientError, apiClient, isTaskCheckoutError } from '../../api/client';
import { useI18n, type TranslationKey } from '../../i18n';
import { formatAttachmentSize } from '../../utils/nativeAttachments';
import { getWorkspaceFilePreviewKind } from '../../utils/workspaceFilePreview';
import { CopyButton } from '../common/CopyButton';
import { WorkspaceFileCode } from './WorkspaceFileCode';
import { WorkspaceHtmlPreview, WorkspaceMarkdownPreview } from './WorkspaceFilePreview';

const MAX_DIRECTORY_ENTRIES = 250;
const MAX_PREVIEW_BYTES = 128 * 1024;
const CONTINUATION_CHUNK_BYTES = 256 * 1024;
const MAX_TOTAL_VIEWER_BYTES = 4 * 1024 * 1024;
const MIN_APPEND_CAPACITY_BYTES = 8;
const MAX_SEARCH_RESULTS = 100;
const SEARCH_DEBOUNCE_MS = 150;
const FOCUS = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent-fg)]';
const ACTION = `inline-flex min-h-7 items-center justify-center rounded-md px-1.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] ${FOCUS}`;
const ICON_ACTION = `${ACTION} min-w-7 shrink-0`;
const HEADER_ACTION = `inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-[var(--text-muted)] transition-colors motion-reduce:transition-none hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] max-lg:min-h-[44px] max-lg:min-w-[44px] ${FOCUS}`;

interface WorkspaceFilesPanelProps {
  workspaceId: string;
  paneId?: string;
  taskId?: string;
  paneName?: string;
  contextPath: string;
  initialFileOpen?: { path: string; seq: number } | null;
  onInitialFileOpenConsumed?: (seq: number) => void;
  onCloseDrawer?: () => void;
  headerHeightRem?: number;
  scopeControl?: ReactNode;
  focusFilterOnOpen?: boolean;
}

type LoadState<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'error'; message: TranslationKey };
type DirectoryState = LoadState<WorkspaceFilesResponse>;
type FileState =
  | { status: 'loading'; path: string }
  | { status: 'error'; path: string; message: TranslationKey }
  | {
      status: 'ready';
      path: string;
      data: WorkspaceFileContentResponse;
      windowStartBytes: number;
      loadedBytes: number;
      pendingFragment?: string;
      loadingMore?: boolean;
      loadMoreError?: TranslationKey;
    };
type SearchState = LoadState<WorkspaceFileSearchResponse> & { query: string };

function getContinuationPlan(windowStartBytes: number, loadedBytes: number, sizeBytes: number) {
  const windowBytes = Math.max(0, loadedBytes - windowStartBytes);
  const windowRemainingCap = Math.max(0, MAX_TOTAL_VIEWER_BYTES - windowBytes);
  const remainingBytes = Math.max(0, sizeBytes - loadedBytes);
  const isWindowFull =
    windowRemainingCap <= 0 ||
    (windowRemainingCap < MIN_APPEND_CAPACITY_BYTES && remainingBytes > windowRemainingCap);
  const chunkLimit = isWindowFull
    ? CONTINUATION_CHUNK_BYTES
    : Math.min(CONTINUATION_CHUNK_BYTES, windowRemainingCap);
  return { windowBytes, windowRemainingCap, remainingBytes, isWindowFull, chunkLimit };
}

function errorMessage(error: unknown, fallback: TranslationKey): TranslationKey {
  if (isTaskCheckoutError(error)) return 'panes.scope.unavailable';
  if (error instanceof ApiClientError) {
    if (error.status === 403) return 'panes.files.forbidden';
    if (error.status === 404) return 'panes.files.notFound';
  }
  return fallback;
}

function parentPath(path: string) {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

function indentation(depth: number) {
  return `${0.5 + Math.min(depth, 4) * 0.625}rem`;
}

function RequestError({ message, onRetry, path, viewer = false }: {
  message: TranslationKey;
  onRetry: () => void;
  path: string;
  viewer?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div data-testid={viewer ? 'workspace-file-error' : 'workspace-files-directory-error'} data-path={path}>
      <p role="alert" className="text-[var(--text-primary)]">{t(message)}</p>
      <button
        type="button"
        data-testid={viewer ? 'workspace-file-retry' : 'workspace-files-retry'}
        data-path={path}
        onClick={onRetry}
        className={`${ACTION} mt-1 border border-[var(--border-default)]`}
      >
        {t('panes.files.retry')}
      </button>
    </div>
  );
}

function DirectoryContents({ path, depth, directory, load, children }: {
  path: string;
  depth: number;
  directory: DirectoryState | undefined;
  load: (path: string) => void;
  children: (entries: WorkspaceFileEntry[]) => ReactNode;
}) {
  const { locale, t } = useI18n();
  useEffect(() => {
    if (!directory) load(path);
  }, [directory, load, path]);

  if (directory?.status === 'ready') {
    const { entries, truncated } = directory.data;
    return (
      <>
        {truncated && (
          <p
            data-testid="workspace-files-truncated"
            data-path={path}
            className="py-1 pr-2 text-[var(--text-secondary)]"
            style={{ paddingInlineStart: indentation(depth) }}
          >
            {t('panes.files.folderTruncated', { count: entries.length.toLocaleString(locale) })}
          </p>
        )}
        {entries.length > 0 ? children(entries) : (
          <p className="py-1 pr-2 text-[var(--text-muted)]" style={{ paddingInlineStart: indentation(depth) }}>
            {t('panes.files.emptyFolder')}
          </p>
        )}
      </>
    );
  }

  return (
    <div className="py-1 pr-2 text-[var(--text-muted)]" style={{ paddingInlineStart: indentation(depth) }}>
      {directory?.status === 'error' ? (
        <RequestError message={directory.message} path={path} onRetry={() => load(path)} />
      ) : (
        <p role="status">{t('panes.files.loadingFolder')}</p>
      )}
    </div>
  );
}

function FileViewer({ file, rootName, openedFromSearch, backRef, onBack, onDirectory, onOpenPath, onFragmentConsumed, onReload, onLoadMore }: {
  file: FileState;
  rootName: string;
  openedFromSearch: boolean;
  backRef: RefObject<HTMLButtonElement | null>;
  onBack: () => void;
  onDirectory: (path: string) => void;
  onOpenPath: (path: string, fragment?: string) => void;
  onFragmentConsumed: (path: string, fragment: string) => void;
  onReload: (path: string) => void;
  onLoadMore: () => void;
}) {
  const { locale, t } = useI18n();
  const [wrapped, setWrapped] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  useEffect(() => setToolsOpen(false), [file.path]);
  const toolsId = useId();
  const previewKind = getWorkspaceFilePreviewKind(file.path);
  const [showPreview, setShowPreview] = useState(previewKind !== undefined);
  const previewing = showPreview && previewKind !== undefined;
  const data = file.status === 'ready' ? file.data : undefined;
  const windowStartBytes = file.status === 'ready' ? file.windowStartBytes : 0;
  const loadedBytes = file.status === 'ready' ? file.loadedBytes : 0;
  const loadingMore = file.status === 'ready' ? Boolean(file.loadingMore) : false;
  const loadMoreError = file.status === 'ready' ? file.loadMoreError : undefined;
  const content = data?.isBinary ? null : (data?.content ?? null);
  const continuation = data
    ? getContinuationPlan(windowStartBytes, loadedBytes, data.sizeBytes)
    : null;
  const lines = useMemo(() => {
    if (!content) return [];
    const lines = content.split(/\r\n?|\n/);
    if (lines.at(-1) === '') lines.pop();
    return lines;
  }, [content]);
  const segments = file.path.split('/');
  const ancestors = [rootName, ...segments.slice(0, -1)];
  const name = segments.at(-1);
  const retry = () => onReload(file.path);
  const backToStart = () => {
    backRef.current?.focus();
    onReload(file.path);
  };
  const backLabel = openedFromSearch ? t('panes.files.backToSearch') : t('panes.files.back');
  const refreshLabel = t('panes.files.refreshFile');

  return (
    <section data-testid="workspace-file-viewer" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div data-expanded={toolsOpen} className="companion-file-header max-h-[55%] shrink-0 overflow-y-auto overscroll-contain">
        <div data-from-search={openedFromSearch} className="companion-file-path flex items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
          <button ref={backRef} type="button" data-testid="workspace-file-back"
            aria-label={backLabel} title={backLabel} onClick={onBack} className={`${ICON_ACTION} gap-1`}>
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            {openedFromSearch && <span className="companion-search-back text-[0.6875rem]">{backLabel}</span>}
          </button>
          <nav aria-label={t('panes.files.breadcrumbs')} className="min-w-0 flex-1">
            <ol className="companion-file-ancestors flex max-h-16 flex-wrap items-center gap-y-0.5 overflow-y-auto overflow-x-hidden">
              {ancestors.map((label, index) => {
                const path = segments.slice(0, index).join('/');
                return (
                  <li key={path} className="flex min-w-0 max-w-full items-center">
                    <button
                      type="button"
                      data-testid="workspace-file-breadcrumb"
                      data-path={path}
                      title={path || label}
                      onClick={() => onDirectory(path)}
                      className={`${ACTION} min-w-0 max-w-full`}
                    >
                      <span className="truncate">{label}</span>
                    </button>
                    {index < ancestors.length - 1 && <ChevronRight className="size-3 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />}
                  </li>
                );
              })}
            </ol>
            <p
              data-testid="workspace-file-current-name"
              aria-current="page"
              title={file.path}
              className="truncate px-1.5 pb-0.5 font-medium text-[var(--text-primary)]"
            >
              {name}
            </p>
          </nav>
          <button type="button" data-testid="workspace-file-refresh"
            aria-label={refreshLabel} title={refreshLabel} onClick={retry} className={ICON_ACTION}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
          </button>
          <button type="button" className={`companion-file-toggle ${ICON_ACTION}`} data-testid="workspace-file-tools"
            aria-controls={toolsId} aria-expanded={toolsOpen}
            title={t('panes.files.tools')} aria-label={t('panes.files.tools')} onClick={() => setToolsOpen(open => !open)}>
            <SlidersHorizontal className="size-3.5" aria-hidden />
            {(data?.truncated || windowStartBytes > 0) && <span className="text-[0.6875rem]">{t('panes.files.partial')}</span>}
          </button>
        </div>

        <div id={toolsId} className="companion-file-tools">
          <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] px-3 py-1.5">
            {previewKind && content !== null && (
              <div role="group" aria-label={t('panes.files.viewMode')} className="inline-flex shrink-0 items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-0.5">
                <button
                  type="button"
                  data-testid="workspace-file-show-preview"
                  aria-pressed={previewing}
                  onClick={() => setShowPreview(true)}
                  className={`${ACTION} min-h-6 ${previewing ? 'bg-[var(--accent-soft)] text-[var(--accent-fg)]' : ''}`}
                >
                  {t('panes.files.previewMode')}
                </button>
                <button
                  type="button"
                  data-testid="workspace-file-show-source"
                  aria-pressed={!previewing}
                  onClick={() => setShowPreview(false)}
                  className={`${ACTION} min-h-6 ${!previewing ? 'bg-[var(--accent-soft)] text-[var(--accent-fg)]' : ''}`}
                >
                  {t('panes.files.sourceMode')}
                </button>
              </div>
            )}
            <CopyButton
              key={file.path}
              text={file.path}
              label={t('panes.files.copyPath')}
              title={t('panes.files.copyPathTitle')}
              copiedLabel={t('panes.files.copiedPath')}
              data-testid="workspace-file-copy-path"
              size="xs"
            />
            {content !== null && (
              <>
                <CopyButton
                  key={`${file.path}:content`}
                  text={content}
                  label={t('panes.files.copyContent')}
                  title={t('panes.files.copyContentTitle')}
                  copiedLabel={t('panes.files.copiedContent')}
                  data-testid="workspace-file-copy-content"
                  size="xs"
                  disabled={content.length === 0}
                />
                {!previewing && content.length > 0 && (
                  <button
                    type="button"
                    data-testid="workspace-file-wrap"
                    aria-pressed={wrapped}
                    title={t('panes.files.wrap')}
                    onClick={() => setWrapped((current) => !current)}
                    className={`${ACTION} min-h-6 border ${wrapped ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-fg)]' : 'border-[var(--border-default)]'}`}
                  >
                    {t('panes.files.wrap')}
                  </button>
                )}
              </>
            )}
          </div>

          {data && (
            <div className="shrink-0 border-b border-[var(--border-subtle)] px-3 py-1.5 text-[0.6875rem] text-[var(--text-secondary)]">
              <p data-testid="workspace-file-metadata" className="flex flex-wrap gap-x-3 tabular-nums">
                <span>{t('panes.files.bytes', { count: data.sizeBytes.toLocaleString(locale) })}</span>
                {content !== null && (
                  <span>{lines.length === 1 ? t('panes.files.oneLine') : t('panes.files.lines', { count: lines.length.toLocaleString(locale) })}</span>
                )}
              </p>
              {(data.truncated || windowStartBytes > 0) && continuation && (
                <div
                  data-testid={data.truncated ? 'workspace-file-truncated' : 'workspace-file-window'}
                  data-window-start={windowStartBytes}
                  data-window-end={loadedBytes}
                  data-at-eof={String(!data.truncated)}
                  className="mt-1.5 space-y-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      {data.truncated && continuation.isWindowFull
                        ? t('panes.files.windowRangeAtCap', {
                            start: windowStartBytes.toLocaleString(locale),
                            end: loadedBytes.toLocaleString(locale),
                            total: data.sizeBytes.toLocaleString(locale),
                            limit: formatAttachmentSize(MAX_TOTAL_VIEWER_BYTES) ?? '4 MB',
                          })
                        : windowStartBytes > 0
                          ? t(data.truncated ? 'panes.files.windowRange' : 'panes.files.windowRangeEof', {
                              start: windowStartBytes.toLocaleString(locale),
                              end: loadedBytes.toLocaleString(locale),
                              total: data.sizeBytes.toLocaleString(locale),
                            })
                          : t('panes.files.fileTruncated', {
                              loaded: loadedBytes.toLocaleString(locale),
                              total: data.sizeBytes.toLocaleString(locale),
                              limit: MAX_PREVIEW_BYTES.toLocaleString(locale),
                            })}
                    </p>
                    {content !== null && (
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        {data.truncated && (
                          <button
                            type="button"
                            data-testid="workspace-file-load-more"
                            data-window-mode={continuation.isWindowFull ? 'next-window' : 'append'}
                            disabled={loadingMore}
                            onClick={onLoadMore}
                            className={`${ACTION} min-h-6 shrink-0 border border-[var(--border-default)] bg-[var(--bg-surface)] text-[0.6875rem] disabled:cursor-not-allowed disabled:opacity-55`}
                          >
                            {loadingMore
                              ? t('panes.files.loadingMore')
                              : (() => {
                                  const { remainingBytes, isWindowFull, chunkLimit } = continuation;
                                  if (isWindowFull) {
                                    const nextBytes =
                                      remainingBytes > 0 ? Math.min(remainingBytes, chunkLimit) : chunkLimit;
                                    return t('panes.files.loadNextWindow', {
                                      size:
                                        formatAttachmentSize(nextBytes) ??
                                        `${nextBytes.toLocaleString(locale)} B`,
                                    });
                                  }
                                  if (remainingBytes > 0 && remainingBytes <= chunkLimit) {
                                    return t('panes.files.loadRemaining', {
                                      size:
                                        formatAttachmentSize(remainingBytes) ??
                                        `${remainingBytes.toLocaleString(locale)} B`,
                                    });
                                  }
                                  return t('panes.files.loadNextChunk', {
                                    size:
                                      formatAttachmentSize(chunkLimit) ??
                                      `${chunkLimit.toLocaleString(locale)} B`,
                                  });
                                })()}
                          </button>
                        )}
                        {windowStartBytes > 0 && (
                          <button
                            type="button"
                            data-testid="workspace-file-back-to-start"
                            onClick={backToStart}
                            className={`${ACTION} min-h-6 shrink-0 border border-[var(--border-default)] bg-[var(--bg-surface)] text-[0.6875rem]`}
                          >
                            {t('panes.files.backToStart')}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  {loadMoreError && (
                    <p
                      role="alert"
                      data-testid="workspace-file-load-more-error"
                      className="text-[0.6875rem] text-rose-700 dark:text-rose-300"
                    >
                      {t(loadMoreError)}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

        </div>
      </div>
      {content ? (
        previewing && previewKind === 'markdown' ? (
          <WorkspaceMarkdownPreview
            key={windowStartBytes}
            content={content}
            path={file.path}
            pendingFragment={file.status === 'ready' ? file.pendingFragment : undefined}
            onOpenPath={onOpenPath}
            onFragmentConsumed={onFragmentConsumed}
          />
        ) : previewing && previewKind === 'html' ? (
          <WorkspaceHtmlPreview key={windowStartBytes} content={content} />
        ) : (
          <WorkspaceFileCode key={windowStartBytes} content={content} lines={lines} wrapped={wrapped} />
        )
      ) : (
        <div className="min-h-0 overflow-y-auto px-2.5 py-3 text-[var(--text-secondary)]">
          {file.status === 'loading' && <p role="status">{t('panes.files.loadingFile')}</p>}
          {file.status === 'error' && <RequestError message={file.message} path={file.path} onRetry={retry} viewer />}
          {data?.isBinary && <p data-testid="workspace-file-binary">{t('panes.files.binary')}</p>}
          {data && !data.isBinary && <p data-testid="workspace-file-empty">{t('panes.files.emptyFile')}</p>}
        </div>
      )}
    </section>
  );
}

function WorkspaceFilesScope({
  workspaceId,
  paneId,
  taskId,
  paneName,
  contextPath,
  initialFileOpen,
  onInitialFileOpenConsumed,
  onCloseDrawer,
  headerHeightRem,
  scopeControl,
  focusFilterOnOpen,
}: WorkspaceFilesPanelProps) {
  const { locale, t } = useI18n();
  const [directories, setDirectories] = useState(() => new Map<string, DirectoryState>());
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const [directoryLinks, setDirectoryLinks] = useState(() => new Set<string>());
  const [filter, setFilter] = useState('');
  const [collapsedMatches, setCollapsedMatches] = useState(() => new Set<string>());
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [openedFromSearch, setOpenedFromSearch] = useState(false);
  const [file, setFile] = useState<FileState | null>(null);
  const [searchState, setSearchState] = useState<SearchState | null>(null);
  const [searchReloadNonce, setSearchReloadNonce] = useState(0);
  const directoryRequests = useRef(new Map<string, AbortController>());
  const fileRequest = useRef<AbortController | null>(null);
  const searchRequest = useRef<AbortController | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchSeq = useRef(0);
  const filterRef = useRef<HTMLInputElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const wasViewing = useRef(false);
  const savedListScrollTopRef = useRef<number | null>(null);
  const restoreScrollOnReturnRef = useRef(false);
  const lastConsumedOpenSeqRef = useRef(0);
  const filterHintId = useId();
  const rootName = contextPath.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || contextPath || t('panes.files.root');

  const abortDirectories = useCallback(() => {
    for (const controller of directoryRequests.current.values()) controller.abort();
    directoryRequests.current.clear();
  }, []);
  const abortFile = useCallback(() => {
    fileRequest.current?.abort();
    fileRequest.current = null;
  }, []);
  const abortSearch = useCallback(() => {
    if (searchTimer.current !== null) {
      clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
    searchRequest.current?.abort();
    searchRequest.current = null;
  }, []);
  useEffect(() => () => {
    abortDirectories();
    abortFile();
    abortSearch();
  }, [abortDirectories, abortFile, abortSearch]);

  const loadDirectory = useCallback(async (path: string) => {
    if (directoryRequests.current.has(path)) return;
    const controller = new AbortController();
    directoryRequests.current.set(path, controller);
    const isCurrent = () => directoryRequests.current.get(path) === controller && !controller.signal.aborted;
    const save = (state: DirectoryState) => setDirectories((current) => new Map(current).set(path, state));
    save({ status: 'loading' });
    try {
      const data = await apiClient.listWorkspaceFiles(workspaceId, {
        path, paneId, taskId, maxEntries: MAX_DIRECTORY_ENTRIES, signal: controller.signal,
      });
      if (!isCurrent()) return;
      if (data.workspaceId !== workspaceId || data.paneId !== paneId || data.taskId !== taskId || data.path !== path) {
        save({ status: 'error', message: 'panes.files.folderError' });
        return;
      }
      save({ status: 'ready', data });
    } catch (error) {
      if (isCurrent()) save({ status: 'error', message: errorMessage(error, 'panes.files.folderError') });
    } finally {
      if (isCurrent()) directoryRequests.current.delete(path);
    }
  }, [paneId, taskId, workspaceId]);

  const closeFile = useCallback(() => {
    restoreScrollOnReturnRef.current = true;
    abortFile();
    setFile(null);
  }, [abortFile]);

  const openDirectory = useCallback((path: string) => {
    restoreScrollOnReturnRef.current = false;
    savedListScrollTopRef.current = null;
    abortSearch();
    setFilter('');
    setSearchState(null);
    setCollapsedMatches(new Set());
    setOpenedFromSearch(false);
    abortFile();
    setFile(null);
    setSelectedPath(path || null);
    if (path) {
      setExpanded((current) => {
        const next = new Set(current);
        for (let ancestor = path; ancestor; ancestor = parentPath(ancestor)) next.add(ancestor);
        return next;
      });
    }
  }, [abortFile, abortSearch]);

  const loadFile = useCallback(async (path: string, fragment?: string) => {
    abortFile();
    const controller = new AbortController();
    fileRequest.current = controller;
    const isCurrent = () => fileRequest.current === controller && !controller.signal.aborted;
    setFile({ status: 'loading', path });
    try {
      const data = await apiClient.readWorkspaceFileContent(workspaceId, {
        path, paneId, taskId, maxBytes: MAX_PREVIEW_BYTES, signal: controller.signal,
      });
      if (!isCurrent()) return;
      if (data.workspaceId !== workspaceId || data.paneId !== paneId || data.taskId !== taskId || data.path !== path) {
        setFile({ status: 'error', path, message: 'panes.files.fileError' });
        return;
      }
      const loadedBytes =
        typeof data.nextOffsetBytes === 'number'
          ? data.nextOffsetBytes
          : data.truncated
            ? Math.min(MAX_PREVIEW_BYTES, data.sizeBytes)
            : data.sizeBytes;
      const pendingFragment = fragment !== undefined && !data.isBinary && data.content && getWorkspaceFilePreviewKind(path) === 'markdown'
        ? fragment
        : undefined;
      setFile({ status: 'ready', path, data, windowStartBytes: 0, loadedBytes, pendingFragment });
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof ApiClientError && error.code === 'PATH_IS_DIRECTORY') {
        setDirectoryLinks((current) => new Set(current).add(path));
        openDirectory(path);
        return;
      }
      setFile({ status: 'error', path, message: errorMessage(error, 'panes.files.fileError') });
    } finally {
      if (isCurrent()) fileRequest.current = null;
    }
  }, [abortFile, openDirectory, paneId, taskId, workspaceId]);

  const consumeFragment = useCallback((path: string, fragment: string) => {
    setFile((current) =>
      current?.status === 'ready' && current.path === path && current.pendingFragment === fragment
        ? { ...current, pendingFragment: undefined }
        : current,
    );
  }, []);

  const openFilePath = useCallback((targetPath: string, fragment?: string) => {
    if (!targetPath) {
      openDirectory('');
      return;
    }
    abortSearch();
    setFilter('');
    setSearchState(null);
    setCollapsedMatches(new Set());
    setOpenedFromSearch(false);
    savedListScrollTopRef.current = null;
    restoreScrollOnReturnRef.current = false;
    setSelectedPath(targetPath);
    const parent = parentPath(targetPath);
    if (parent) {
      setExpanded((current) => {
        const next = new Set(current);
        for (let ancestor = parent; ancestor; ancestor = parentPath(ancestor)) next.add(ancestor);
        return next;
      });
    }
    void loadFile(targetPath, fragment);
  }, [abortSearch, loadFile, openDirectory]);

  const loadMoreFileContent = useCallback(async () => {
    if (
      !file ||
      file.status !== 'ready' ||
      !file.data.truncated ||
      file.data.isBinary ||
      file.loadingMore
    ) {
      return;
    }
    const targetPath = file.path;
    const baseData = file.data;
    const baseWindowStart = file.windowStartBytes;
    const startOffset = file.loadedBytes;
    const plan = getContinuationPlan(baseWindowStart, startOffset, baseData.sizeBytes);
    const chunkLimit = plan.chunkLimit;
    if (chunkLimit <= 0) return;

    abortFile();
    const controller = new AbortController();
    fileRequest.current = controller;
    const isCurrent = () => fileRequest.current === controller && !controller.signal.aborted;

    setFile((current) =>
      current && current.status === 'ready' && current.path === targetPath
        ? { ...current, loadingMore: true, loadMoreError: undefined }
        : current,
    );

    try {
      const chunk = await apiClient.readWorkspaceFileContent(workspaceId, {
        path: targetPath,
        paneId, taskId,
        maxBytes: chunkLimit,
        offsetBytes: startOffset,
        signal: controller.signal,
      });
      if (!isCurrent()) return;
      if (chunk.workspaceId !== workspaceId || chunk.paneId !== paneId || chunk.taskId !== taskId || chunk.path !== targetPath) {
        setFile((current) =>
          current && current.status === 'ready' && current.path === targetPath
            ? { ...current, loadingMore: false, loadMoreError: 'panes.files.loadMoreError' }
            : current,
        );
        return;
      }

      if (chunk.modifiedAt !== baseData.modifiedAt || chunk.sizeBytes !== baseData.sizeBytes) {
        // File changed on disk mid-read: reload cleanly from byte 0 so content stays consistent.
        const freshLimit = Math.min(1024 * 1024, Math.max(MAX_PREVIEW_BYTES, startOffset + chunkLimit));
        const fresh = await apiClient.readWorkspaceFileContent(workspaceId, {
          path: targetPath,
          paneId, taskId,
          maxBytes: freshLimit,
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        if (fresh.workspaceId !== workspaceId || fresh.paneId !== paneId || fresh.taskId !== taskId || fresh.path !== targetPath) {
          setFile((current) =>
            current && current.status === 'ready' && current.path === targetPath
              ? { ...current, loadingMore: false, loadMoreError: 'panes.files.loadMoreError' }
              : current,
          );
          return;
        }
        const freshLoaded =
          typeof fresh.nextOffsetBytes === 'number'
            ? fresh.nextOffsetBytes
            : fresh.truncated
              ? Math.min(freshLimit, fresh.sizeBytes)
              : fresh.sizeBytes;
        setFile({
          status: 'ready',
          path: targetPath,
          data: fresh,
          windowStartBytes: 0,
          loadedBytes: freshLoaded,
        });
        return;
      }

      if (chunk.isBinary || chunk.content === null) {
        // Preserve already-loaded preview text and surface inline error instead of wiping the view.
        setFile((current) =>
          current && current.status === 'ready' && current.path === targetPath
            ? { ...current, loadingMore: false, loadMoreError: 'panes.files.loadMoreError' }
            : current,
        );
        return;
      }

      const chunkByteLen = new TextEncoder().encode(chunk.content).length;
      const nextLoadedBytes =
        typeof chunk.nextOffsetBytes === 'number'
          ? Math.max(startOffset, chunk.nextOffsetBytes)
          : startOffset + chunkByteLen;
      const madeProgress = nextLoadedBytes > startOffset;
      if (!madeProgress && chunk.truncated) {
        setFile((current) =>
          current && current.status === 'ready' && current.path === targetPath
            ? { ...current, loadingMore: false, loadMoreError: 'panes.files.loadMoreError' }
            : current,
        );
        return;
      }
      const nextWindowStartBytes = plan.isWindowFull ? startOffset : baseWindowStart;
      const nextContent = plan.isWindowFull
        ? chunk.content
        : (baseData.content ?? '') + chunk.content;
      const stillTruncated = Boolean(chunk.truncated && madeProgress && nextLoadedBytes < chunk.sizeBytes);
      setFile({
        status: 'ready',
        path: targetPath,
        windowStartBytes: nextWindowStartBytes,
        loadedBytes: nextLoadedBytes,
        data: {
          ...chunk,
          content: nextContent,
          truncated: stillTruncated,
          offsetBytes: nextWindowStartBytes,
          nextOffsetBytes: nextLoadedBytes,
        },
      });
    } catch (error) {
      if (!isCurrent()) return;
      setFile((current) =>
        current && current.status === 'ready' && current.path === targetPath
          ? {
              ...current,
              loadingMore: false,
              loadMoreError: errorMessage(error, 'panes.files.loadMoreError'),
            }
          : current,
      );
    } finally {
      if (isCurrent()) fileRequest.current = null;
    }
  }, [abortFile, file, paneId, taskId, workspaceId]);

  useEffect(() => {
    if (!initialFileOpen || initialFileOpen.seq <= lastConsumedOpenSeqRef.current) return;
    lastConsumedOpenSeqRef.current = initialFileOpen.seq;
    openFilePath(initialFileOpen.path);
    onInitialFileOpenConsumed?.(initialFileOpen.seq);
  }, [initialFileOpen, openFilePath, onInitialFileOpenConsumed]);

  const filePath = file?.path;
  useLayoutEffect(() => {
    if (filePath !== undefined) {
      backRef.current?.focus();
    } else if (wasViewing.current) {
      const shouldRestoreScroll = restoreScrollOnReturnRef.current;
      restoreScrollOnReturnRef.current = false;
      const savedScrollTop = savedListScrollTopRef.current;
      if (shouldRestoreScroll && savedScrollTop !== null && treeRef.current) {
        treeRef.current.scrollTop = savedScrollTop;
      }
      const target = selectedRef.current ?? filterRef.current;
      target?.focus(shouldRestoreScroll ? { preventScroll: true } : undefined);
      if (shouldRestoreScroll && savedScrollTop !== null && treeRef.current) {
        treeRef.current.scrollTop = savedScrollTop;
      } else if (!selectedRef.current && treeRef.current) {
        treeRef.current.scrollTop = 0;
      }
    }
    wasViewing.current = filePath !== undefined;
  }, [filePath]);

  const trimmedFilter = filter.trim();

  useEffect(() => {
    abortSearch();
    if (!trimmedFilter) {
      setSearchState(null);
      return;
    }

    const seq = ++searchSeq.current;
    searchTimer.current = setTimeout(() => {
      searchTimer.current = null;
      const controller = new AbortController();
      searchRequest.current = controller;
      const isCurrent = () =>
        searchSeq.current === seq &&
        searchRequest.current === controller &&
        !controller.signal.aborted;

      setSearchState({ status: 'loading', query: trimmedFilter });
      void apiClient
        .searchWorkspaceFiles(workspaceId, {
          q: trimmedFilter,
          paneId, taskId,
          limit: MAX_SEARCH_RESULTS,
          signal: controller.signal,
        })
        .then((data) => {
          if (!isCurrent()) return;
          if (data.workspaceId !== workspaceId || data.paneId !== paneId || data.taskId !== taskId || data.query !== trimmedFilter) {
            setSearchState({ status: 'error', query: trimmedFilter, message: 'panes.files.searchError' });
            return;
          }
          setSearchState({ status: 'ready', query: trimmedFilter, data });
        })
        .catch((error) => {
          if (!isCurrent()) return;
          setSearchState({
            status: 'error',
            query: trimmedFilter,
            message: errorMessage(error, 'panes.files.searchError'),
          });
        })
        .finally(() => {
          if (isCurrent()) searchRequest.current = null;
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      abortSearch();
    };
  }, [abortSearch, paneId, taskId, searchReloadNonce, trimmedFilter, workspaceId]);

  function refreshTree() {
    abortDirectories();
    setDirectories(new Map());
    setDirectoryLinks(new Set());
    void loadDirectory('');
    if (filter.trim()) {
      setSearchReloadNonce((count) => count + 1);
    }
  }

  const needle = trimmedFilter.toLocaleLowerCase(locale);
  const matchingAncestors = useMemo(() => {
    const ancestors = new Set<string>();
    if (!needle) return ancestors;
    for (const [path, directory] of directories) {
      if (directory.status !== 'ready' || !directory.data.entries.some((entry) => entry.name.toLocaleLowerCase(locale).includes(needle))) continue;
      for (let ancestor = path; !ancestors.has(ancestor); ancestor = parentPath(ancestor)) {
        ancestors.add(ancestor);
        if (ancestor === '') break;
      }
    }
    return ancestors;
  }, [directories, locale, needle]);

  function renderDirectory(path: string, depth: number): ReactNode {
    const showIndentGuide = depth > 0 && depth <= 4;
    return (
      <DirectoryContents path={path} depth={depth} directory={directories.get(path)} load={loadDirectory}>
        {(entries) => (
          <div className={showIndentGuide ? 'relative' : undefined}>
            {showIndentGuide && (
              <span
                aria-hidden="true"
                data-testid="workspace-files-indent-guide"
                className="pointer-events-none absolute inset-y-0.5 w-px bg-[var(--border-subtle)]/75"
                style={{ insetInlineStart: `calc(${indentation(depth - 1)} + 0.375rem)` }}
              />
            )}
            <ul className="space-y-px">
              {entries.map((entry) => {
                const entryPath = entry.path;
                const isDirectory = entry.kind === 'directory' || (entryPath !== undefined && directoryLinks.has(entryPath));
                if (needle && !isDirectory && !entry.name.toLocaleLowerCase(locale).includes(needle)) return null;
                const isLink = entry.kind === 'symlink' || entry.isSymlink;
                if (entryPath === undefined) {
                  const Icon = isLink ? Link2 : isDirectory ? Folder : FileText;
                  return (
                    <li
                      key={`bytes:${entry.nameBytes}`}
                      data-testid="workspace-files-unavailable-entry"
                      title={t('panes.files.unavailableNameTitle', { name: entry.name, bytes: entry.nameBytes })}
                      className="flex min-h-7 min-w-0 items-center gap-1.5 py-0.5 pe-2 text-[var(--text-secondary)]"
                      style={{ paddingInlineStart: indentation(depth) }}
                    >
                      <span className="size-3 shrink-0" aria-hidden="true" />
                      <Icon className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                      <span className="min-w-0 truncate">{entry.name}</span>
                      <span className="ms-auto shrink-0 text-[0.6875rem]">{t('panes.files.unavailableName')}</span>
                    </li>
                  );
                }
                const matched = matchingAncestors.has(entryPath);
                const isOpen = expanded.has(entryPath) || (matched && !collapsedMatches.has(entryPath));
                const active = selectedPath === entryPath;
                const attachTreeSelectedRef =
                  active &&
                  !(
                    openedFromSearch &&
                    trimmedFilter &&
                    searchState?.status === 'ready' &&
                    searchState.query === trimmedFilter &&
                    searchState.data.matches.some((match) => match.path === entryPath)
                  );
                const Icon = isLink ? Link2 : isDirectory ? (isOpen ? FolderOpen : Folder) : FileText;
                const size = formatAttachmentSize(entry.sizeBytes);
                return (
                  <li key={`path:${entryPath}`}>
                    <button
                      ref={attachTreeSelectedRef ? selectedRef : undefined}
                      type="button"
                      data-testid="workspace-files-entry"
                      data-path={entryPath}
                      title={isLink ? t('panes.files.symbolicLinkTitle', { path: entryPath }) : entryPath}
                      aria-expanded={isDirectory ? isOpen : undefined}
                      aria-current={active || undefined}
                      className={`group flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md py-0.5 pe-2 text-start transition-colors duration-100 motion-reduce:transition-none pointer-coarse:min-h-[44px] ${FOCUS} ${
                        active
                          ? 'bg-[var(--accent-soft)] font-medium text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/65 hover:text-[var(--text-primary)]'
                      }`}
                      style={{ paddingInlineStart: indentation(depth) }}
                      onClick={() => {
                        setSelectedPath(entryPath);
                        if (!isDirectory) {
                          savedListScrollTopRef.current = treeRef.current?.scrollTop ?? 0;
                          setOpenedFromSearch(false);
                          void loadFile(entryPath);
                          return;
                        }
                        setExpanded((current) => {
                          const next = new Set(current);
                          if (isOpen) next.delete(entryPath);
                          else next.add(entryPath);
                          return next;
                        });
                        if (isOpen && matched) setCollapsedMatches((current) => new Set(current).add(entryPath));
                      }}
                    >
                      {isDirectory ? (
                        <ChevronRight
                          aria-hidden="true"
                          strokeWidth={1.75}
                          data-testid="workspace-files-chevron"
                          className={`size-3 shrink-0 transition-[rotate,transform,color] duration-[150ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none ${
                            isOpen
                              ? 'rotate-90 text-[var(--text-muted)]'
                              : 'rotate-0 text-[var(--text-faint)] group-hover:text-[var(--text-muted)]'
                          }`}
                        />
                      ) : (
                        <span className="size-3 shrink-0" aria-hidden="true" />
                      )}
                      <Icon
                        className={`size-3.5 shrink-0 transition-colors duration-100 motion-reduce:transition-none ${
                          active
                            ? 'text-[var(--accent-fg)]'
                            : isDirectory && isOpen
                              ? 'text-[var(--text-secondary)]'
                              : 'text-[var(--text-muted)] group-hover:text-[var(--text-secondary)]'
                        }`}
                        aria-hidden="true"
                      />
                      <span className="min-w-0 truncate">{entry.name}</span>
                      {size && (
                        <span
                          data-testid="workspace-file-entry-size"
                          className="font-mono-code ms-auto shrink-0 tabular-nums text-[0.65625rem] text-[var(--text-faint)]"
                        >
                          {size}
                        </span>
                      )}
                      {isLink && <span className="sr-only">{t('panes.files.symbolicLink')}</span>}
                    </button>
                    {isDirectory && isOpen && renderDirectory(entryPath, depth + 1)}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </DirectoryContents>
    );
  }

  const root = directories.get('');
  const refreshLabel = t('panes.files.refreshTree');
  return (
    <div className="companion-panel flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-xs">
      <header
        data-testid="workspace-files-context"
        style={headerHeightRem ? { minHeight: `${headerHeightRem}rem` } : undefined}
        className={`flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 ${headerHeightRem ? '' : 'min-h-8'}`}
      >
        {scopeControl ?? <div className="flex min-w-0 items-center gap-2">
          <Folder className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          <span title={contextPath || rootName} className="min-w-0 truncate text-xs font-medium text-[var(--text-primary)]">
            {rootName}
          </span>
          {paneName && (
            <span title={t('panes.files.focusedPane', { name: paneName })} className="min-w-0 truncate border-s border-[var(--border-subtle)] ps-2 text-[0.6875rem] font-normal text-[var(--text-muted)]">
              {paneName}
            </span>
          )}
        </div>}
        <div className="flex shrink-0 items-center gap-0.5">
          {!file && (
            <button
              type="button"
              data-testid="workspace-files-refresh"
              aria-label={refreshLabel}
              title={refreshLabel}
              onClick={refreshTree}
              className={HEADER_ACTION}
            >
              <RefreshCw className="size-3" aria-hidden="true" />
            </button>
          )}
          {onCloseDrawer && (
            <button
              type="button"
              data-testid="changes-close-btn"
              onClick={onCloseDrawer}
              title={t('panes.files.closeTitle')}
              aria-label={t('panes.files.closeTitle')}
              className={HEADER_ACTION}
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </header>

      <div hidden={file !== null} className={`${file ? 'hidden' : 'flex'} min-h-0 min-w-0 flex-1 flex-col`}>
        <div className="shrink-0 border-b border-[var(--border-subtle)] px-2.5 py-1.5">
          <label className="relative block">
            <Search className="pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-[var(--text-faint)]" aria-hidden="true" />
            <input
              ref={filterRef}
              autoFocus={focusFilterOnOpen}
              type="search"
              data-testid="workspace-files-filter"
              aria-label={t('panes.files.filterLabel')}
              aria-describedby={filterHintId}
              placeholder={t('panes.files.filterPlaceholder')}
              value={filter}
              onChange={(event) => {
                setFilter(event.currentTarget.value);
                setCollapsedMatches(new Set());
              }}
              className={`min-h-7 w-full min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)]/80 py-1 pe-2 ps-7 text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition-colors motion-reduce:transition-none hover:border-[var(--border-default)] focus:border-[var(--accent-fg)] focus:bg-[var(--bg-app)] ${FOCUS}`}
            />
          </label>
          <p id={filterHintId} className="sr-only">
            {t('panes.files.filterHint')}
          </p>
        </div>
        <div
          ref={treeRef}
          data-testid="workspace-files-tree"
          role="region"
          aria-label={t('panes.files.treeLabel')}
          className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-1.5"
        >
          {trimmedFilter && searchState?.query === trimmedFilter && (
            <section
              data-testid="workspace-files-search-results"
              aria-label={t('panes.files.searchResultsLabel')}
              className="mb-2 border-b border-[var(--border-subtle)] pb-2"
            >
              <div className="flex items-center justify-between gap-2 px-2 pb-1 text-[0.6875rem] font-medium text-[var(--text-muted)]">
                <span>{t('panes.files.searchHeading')}</span>
                {searchState.status === 'ready' && (
                  <span data-testid="workspace-files-search-count" className="font-mono-code tabular-nums">
                    {searchState.data.matches.length}
                    {searchState.data.truncated ? '+' : ''}
                  </span>
                )}
              </div>
              {searchState.status === 'loading' && (
                <p role="status" className="px-2 py-1 text-[var(--text-secondary)]">
                  {t('panes.files.searching')}
                </p>
              )}
              {searchState.status === 'error' && (
                <div data-testid="workspace-files-search-error" className="px-2 py-1">
                  <p role="alert" className="text-[var(--text-primary)]">{t(searchState.message)}</p>
                  <button
                    type="button"
                    data-testid="workspace-files-search-retry"
                    onClick={() => setSearchReloadNonce((count) => count + 1)}
                    className={`${ACTION} mt-1 border border-[var(--border-default)]`}
                  >
                    {t('panes.files.retry')}
                  </button>
                </div>
              )}
              {searchState.status === 'ready' && searchState.data.matches.length === 0 && (
                <p role="status" data-testid="workspace-files-search-empty" className="px-2 py-1 text-[var(--text-secondary)]">
                  {t('panes.files.searchEmpty')}
                </p>
              )}
              {searchState.status === 'ready' && searchState.data.matches.length > 0 && (
                <ul>
                  {searchState.data.matches.map((match) => {
                    const active = selectedPath === match.path;
                    return (
                      <li key={`search:${match.path}`}>
                        <button
                          ref={active ? selectedRef : undefined}
                          type="button"
                          data-testid="workspace-files-search-result"
                          data-path={match.path}
                          title={match.path}
                          aria-current={active || undefined}
                          onClick={() => {
                            savedListScrollTopRef.current = treeRef.current?.scrollTop ?? 0;
                            setOpenedFromSearch(true);
                            setSelectedPath(match.path);
                            void loadFile(match.path);
                          }}
                          className={`flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-start hover:bg-[var(--bg-hover)] ${FOCUS} ${
                            active
                              ? 'bg-[var(--accent-soft)] font-medium text-[var(--text-primary)]'
                              : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          <FileText className="size-3.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[var(--text-primary)]">{match.name}</span>
                            {match.dir && (
                              <span className="font-mono-code block truncate text-[0.65625rem] text-[var(--text-muted)]">
                                {match.dir}
                              </span>
                            )}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {searchState.status === 'ready' && searchState.data.truncated && (
                <p data-testid="workspace-files-search-truncated" className="px-2 pt-1 text-[0.6875rem] text-[var(--text-secondary)]">
                  {t('panes.files.searchTruncated', { count: searchState.data.matches.length })}
                </p>
              )}
            </section>
          )}
          {needle &&
            !(searchState?.status === 'ready' && searchState.query === trimmedFilter && searchState.data.matches.length > 0) &&
            root?.status === 'ready' &&
            root.data.entries.length > 0 &&
            !matchingAncestors.has('') && (
            <p role="status" className="px-2 py-1 text-[var(--text-secondary)]">{t('panes.files.noMatches')}</p>
          )}
          {renderDirectory('', 0)}
        </div>
      </div>

      {file && (
        <FileViewer
          key={file.path}
          file={file}
          rootName={rootName}
          openedFromSearch={openedFromSearch}
          backRef={backRef}
          onBack={closeFile}
          onDirectory={openDirectory}
          onOpenPath={openFilePath}
          onFragmentConsumed={consumeFragment}
          onReload={loadFile}
          onLoadMore={() => void loadMoreFileContent()}
        />
      )}
    </div>
  );
}

export function WorkspaceFilesPanel(props: WorkspaceFilesPanelProps) {
  const { workspaceId, paneId, taskId, contextPath } = props;
  return <WorkspaceFilesScope key={JSON.stringify([workspaceId, paneId, taskId, contextPath])} {...props} />;
}
