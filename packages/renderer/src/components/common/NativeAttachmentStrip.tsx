import { useEffect, useRef, useState, type DragEvent } from 'react';
import {
  AlertTriangle,
  Copy,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  X,
} from 'lucide-react';
import type { TaskAttachment } from '@24hours/shared';
import { useI18n } from '../../i18n';
import { useAppStore } from '../../store/appStore';
import {
  formatAttachmentSize,
  getCachedAttachmentThumbnail,
  inspectDroppedNativeAttachments,
  isFileDragEvent,
  mergeAttachments,
  openOrDownloadAttachment,
  pickNativeAttachments,
  type ResolvedAttachmentThumbnail,
} from '../../utils/nativeAttachments';

export interface NativeAttachmentStripProps {
  attachments: readonly TaskAttachment[];
  onChange?: (next: TaskAttachment[]) => void;
  /** Optional additive callback receiving newly picked/dropped attachments (avoids stale-closure merges). */
  onAdd?: (incoming: TaskAttachment[]) => void;
  /** Optional item-level remove callback (allows callers to serialize deletes with concurrent appends). */
  onRemove?: (removed: TaskAttachment) => void;
  /** Optional parent-owned upload runner so in-flight uploads survive view transitions (e.g. single -> batch). */
  onRunUpload?: (op: () => Promise<TaskAttachment[]>) => Promise<void>;
  /** Optional callback notified when in-strip pick/drop upload state transitions between idle and uploading. */
  onUploadingChange?: (uploading: boolean) => void;
  defaultPath?: string;
  compact?: boolean;
  readOnly?: boolean;
  showEmptyPicker?: boolean;
  testIdPrefix?: string;
}

interface AttachmentChipProps {
  attachment: TaskAttachment;
  compact: boolean;
  onRemove?: () => void;
  onOpen: (revealInFolder?: boolean, isRemote?: boolean) => void;
}

function AttachmentChip({ attachment, compact, onRemove, onOpen }: AttachmentChipProps) {
  const { t } = useI18n();
  const daemonUrl = useAppStore((s) => s.daemonUrl);
  const authToken = useAppStore((s) => s.authToken);
  const [thumb, setThumb] = useState<ResolvedAttachmentThumbnail>({
    exists: true,
    dataUrl: null,
  });

  useEffect(() => {
    let active = true;
    void getCachedAttachmentThumbnail(attachment.path, attachment.kind).then((res) => {
      if (active) setThumb(res);
    });
    return () => {
      active = false;
    };
  }, [attachment.path, attachment.kind, daemonUrl, authToken]);

  const sizeLabel = formatAttachmentSize(attachment.sizeBytes);
  const missing = !thumb.exists;
  const isRemote = Boolean(thumb.remote);

  return (
    <div
      data-testid={`attachment-chip-${attachment.id}`}
      className={`group relative inline-flex max-w-full items-center gap-1.5 rounded-md border transition ${
        compact ? 'h-8 pl-1 pr-1.5' : 'h-11 pl-1.5 pr-2'
      } ${
        missing
          ? 'border-dashed border-amber-500/45 bg-amber-500/[0.06] text-[var(--text-muted)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65 text-[var(--text-primary)] hover:border-[var(--border-default)] hover:bg-[var(--bg-elevated)]'
      }`}
    >
      <button
        type="button"
        onClick={() => onOpen(false, isRemote)}
        title={
          missing
            ? t('board.attachments.missingTitle', { path: attachment.path })
            : isRemote
              ? t('board.attachments.openRemoteTitle', { path: attachment.path })
              : t('board.attachments.openTitle', { path: attachment.path })
        }
        className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left focus-visible:outline-none"
      >
        {attachment.kind === 'image' && thumb.dataUrl ? (
          <img
            src={thumb.dataUrl}
            alt={attachment.name}
            className={`shrink-0 rounded object-cover ring-1 ring-black/10 dark:ring-white/10 ${
              compact ? 'h-6 w-6' : 'h-8 w-8'
            }`}
          />
        ) : (
          <span
            className={`inline-flex shrink-0 items-center justify-center rounded bg-[var(--bg-surface)] text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)] ${
              compact ? 'h-6 w-6' : 'h-8 w-8'
            }`}
          >
            {missing ? (
              <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
            ) : attachment.kind === 'image' ? (
              <ImageIcon className="h-3.5 w-3.5 text-emerald-500" />
            ) : (
              <FileText className="h-3.5 w-3.5" />
            )}
          </span>
        )}

        <span className="min-w-0">
          <span
            className={`block truncate font-medium leading-tight ${
              compact ? 'max-w-[140px] text-[0.6875rem]' : 'max-w-[170px] text-[0.71875rem]'
            } ${missing ? 'line-through opacity-75' : ''}`}
          >
            {attachment.name}
          </span>
          {!compact && (
            <span className="font-mono-code block truncate text-[0.625rem] text-[var(--text-muted)]">
              {missing
                ? t('board.attachments.missingShort')
                : [
                    sizeLabel,
                    attachment.source === 'clipboard' ? t('board.attachments.clipboardTag') : '',
                    isRemote ? t('board.attachments.remoteTag') : '',
                  ]
                    .filter(Boolean)
                    .join(' · ') || attachment.path}
            </span>
          )}
        </span>
      </button>

      <div className="flex shrink-0 items-center gap-0.5">
        {!missing && !compact && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpen(true, isRemote);
            }}
            title={
              isRemote
                ? t('board.attachments.copyRemotePath')
                : t('board.attachments.revealInFolder')
            }
            aria-label={
              isRemote
                ? t('board.attachments.copyRemotePath')
                : t('board.attachments.revealInFolder')
            }
            className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded text-[var(--text-muted)] opacity-0 transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] group-hover:opacity-100 focus-visible:opacity-100"
          >
            {isRemote ? <Copy className="h-3 w-3" /> : <FolderOpen className="h-3 w-3" />}
          </button>
        )}

        {onRemove && (
          <button
            type="button"
            data-testid={`attachment-remove-${attachment.id}`}
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            title={t('board.attachments.remove')}
            aria-label={t('board.attachments.removeAria', { name: attachment.name })}
            className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-rose-500/15 hover:text-rose-500"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
    </div>
  );
}

export function NativeAttachmentStrip({
  attachments,
  onChange,
  onAdd,
  onRemove,
  onRunUpload,
  onUploadingChange,
  defaultPath,
  compact = false,
  readOnly = false,
  showEmptyPicker = false,
  testIdPrefix = 'attachments',
}: NativeAttachmentStripProps) {
  const { t } = useI18n();
  const pushToast = useAppStore((s) => s.pushToast);
  const [dragOver, setDragOver] = useState(false);
  const [uploadingCount, setUploadingCount] = useState(0);

  const mountedRef = useRef(true);
  const uploadingCountRef = useRef(0);
  const latestAttachmentsRef = useRef(attachments);
  latestAttachmentsRef.current = attachments;
  const latestOnChangeRef = useRef(onChange);
  latestOnChangeRef.current = onChange;
  const latestOnAddRef = useRef(onAdd);
  latestOnAddRef.current = onAdd;
  const latestOnRemoveRef = useRef(onRemove);
  latestOnRemoveRef.current = onRemove;
  const latestOnRunUploadRef = useRef(onRunUpload);
  latestOnRunUploadRef.current = onRunUpload;
  const latestOnUploadingChangeRef = useRef(onUploadingChange);
  latestOnUploadingChangeRef.current = onUploadingChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (uploadingCountRef.current > 0) {
        uploadingCountRef.current = 0;
        latestOnUploadingChangeRef.current?.(false);
      }
    };
  }, []);

  const canEdit = !readOnly && Boolean(onChange || onAdd || onRemove || onRunUpload);
  const isUploading = uploadingCount > 0;

  const commitAddedAttachments = (incoming: TaskAttachment[]) => {
    if (!mountedRef.current || incoming.length === 0) return;
    if (latestOnAddRef.current) {
      latestOnAddRef.current(incoming);
      return;
    }
    if (latestOnChangeRef.current) {
      latestOnChangeRef.current(mergeAttachments(latestAttachmentsRef.current, incoming));
    }
  };

  const runTrackedAttachmentOp = async (op: () => Promise<TaskAttachment[]>) => {
    const prevCount = uploadingCountRef.current;
    uploadingCountRef.current = prevCount + 1;
    if (mountedRef.current) {
      setUploadingCount(uploadingCountRef.current);
    }
    if (prevCount === 0) {
      latestOnUploadingChangeRef.current?.(true);
    }
    try {
      if (latestOnRunUploadRef.current) {
        await latestOnRunUploadRef.current(op);
      } else {
        const incoming = await op();
        commitAddedAttachments(incoming);
      }
    } finally {
      if (mountedRef.current) {
        uploadingCountRef.current = Math.max(0, uploadingCountRef.current - 1);
        setUploadingCount(uploadingCountRef.current);
        if (uploadingCountRef.current === 0) {
          latestOnUploadingChangeRef.current?.(false);
        }
      }
    }
  };

  const handlePick = async () => {
    if (!canEdit) return;
    await runTrackedAttachmentOp(() => pickNativeAttachments(defaultPath));
  };

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    if (!canEdit) return;
    if (!isFileDragEvent(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    await runTrackedAttachmentOp(() => inspectDroppedNativeAttachments(e.dataTransfer));
  };

  const handleOpen = async (att: TaskAttachment, revealInFolder = false, isRemote = false) => {
    const res = await openOrDownloadAttachment(att, { revealInFolder, isRemote });
    if (res.ok) {
      if (res.mode === 'downloaded') {
        pushToast({
          title: t('board.attachments.downloadedRemote'),
          description: att.name,
          tone: 'success',
        });
      } else if (res.mode === 'copied_path') {
        pushToast({
          title: t('board.attachments.copiedRemotePath'),
          description: att.path,
          tone: 'info',
        });
      } else if (res.mode === 'remote_host_path_copied') {
        pushToast({
          title: t('board.attachments.copiedRemotePath'),
          description: t('board.attachments.remoteHostOnlyHint', { path: att.path }),
          tone: 'info',
        });
      }
      return;
    }

    pushToast({
      title: t('board.attachments.openFailed'),
      description:
        res.mode === 'unavailable_copied_path'
          ? t('board.attachments.remoteUnavailableHint', { path: att.path })
          : res.error || att.path,
      tone: 'warning',
    });
  };

  if (attachments.length === 0 && !showEmptyPicker && !isUploading) {
    return null;
  }

  return (
    <div
      data-testid={`${testIdPrefix}-strip`}
      onDragOver={(e) => {
        if (!canEdit || !isFileDragEvent(e.dataTransfer)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDragOver(false);
      }}
      onDrop={(e) => {
        void handleDrop(e);
      }}
      className={`rounded-lg transition ${
        dragOver
          ? 'border border-dashed border-[var(--accent)] bg-[var(--accent-soft)]/45 p-2'
          : attachments.length > 0
            ? compact
              ? 'flex flex-wrap items-center gap-1.5'
              : 'flex flex-wrap items-center gap-2'
            : ''
      }`}
    >
      {attachments.map((att) => (
        <AttachmentChip
          key={att.id || att.path}
          attachment={att}
          compact={compact}
          onOpen={(reveal, isRemote) => void handleOpen(att, reveal, isRemote)}
          onRemove={
            canEdit && (onRemove || onChange)
              ? () => {
                  if (latestOnRemoveRef.current) {
                    latestOnRemoveRef.current(att);
                  } else if (latestOnChangeRef.current) {
                    latestOnChangeRef.current(
                      latestAttachmentsRef.current.filter((item) => item.path !== att.path),
                    );
                  }
                }
              : undefined
          }
        />
      ))}

      {canEdit && (showEmptyPicker || attachments.length > 0 || isUploading) && (
        <button
          type="button"
          data-testid={`${testIdPrefix}-add-button`}
          aria-busy={isUploading || undefined}
          onClick={() => void handlePick()}
          title={t('board.attachments.addTooltip')}
          className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-dashed border-[var(--border-default)] text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]/60 hover:text-[var(--text-primary)] ${
            compact ? 'h-8 px-2 text-[0.6875rem]' : 'h-8 px-2.5 text-xs'
          }`}
        >
          {isUploading ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
          ) : (
            <Paperclip className="h-3.5 w-3.5 shrink-0" />
          )}
          <span>
            {isUploading
              ? t('board.attachments.uploading')
              : attachments.length === 0
                ? t('board.attachments.addPrompt')
                : t('board.attachments.addMore')}
          </span>
        </button>
      )}
    </div>
  );
}
