import { useEffect, useRef, useState, type DragEvent } from 'react';
import {
  AttachmentIcon,
  CloseIcon,
  CopyIcon,
  FileIcon,
  FolderOpenIcon,
  ImageIcon,
  LoadingIcon,
  WarningIcon,
} from '../ui/icons';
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
import { formatModShortcut } from '../../utils/shortcuts';
import { Button } from '../ui/button';
import { Tooltip } from '../ui/tooltip';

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
  const revealLabel = isRemote
    ? t('board.attachments.copyRemotePath')
    : t('board.attachments.revealInFolder');

  return (
    <div
      data-testid={`attachment-chip-${attachment.id}`}
      data-missing={missing || undefined}
      className={`group relative inline-flex max-w-full items-center gap-1.5 rounded-md border transition-colors duration-150 ease-[var(--ease)] ${
        compact ? 'h-8 pl-1 pr-1.5' : 'h-11 pl-1.5 pr-2'
      } ${
        missing
          ? 'border-dashed border-[var(--warn-border)] bg-[var(--warn-bg)] text-[var(--text-muted)]'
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
        className="focus-ring flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm text-left"
      >
        {attachment.kind === 'image' && thumb.dataUrl ? (
          <img
            src={thumb.dataUrl}
            alt={attachment.name}
            className={`shrink-0 rounded-sm object-cover ring-1 ring-[var(--border-subtle)] ${
              compact ? 'size-6' : 'size-8'
            }`}
          />
        ) : (
          <span
            className={`inline-flex shrink-0 items-center justify-center rounded-sm bg-[var(--bg-surface)] text-[var(--text-muted)] ring-1 ring-[var(--border-subtle)] ${
              compact ? 'size-6' : 'size-8'
            }`}
          >
            {missing ? (
              <WarningIcon className="size-3.5 text-[var(--warn-fg)]" />
            ) : attachment.kind === 'image' ? (
              <ImageIcon className="size-3.5" />
            ) : (
              <FileIcon className="size-3.5" />
            )}
          </span>
        )}

        <span className="min-w-0">
          <span
            className={`block truncate text-12 font-medium ${
              compact ? 'max-w-[140px]' : 'max-w-[170px]'
            } ${missing ? 'line-through opacity-75' : ''}`}
          >
            {attachment.name}
          </span>
          {!compact && (
            <span className="font-mono-code block truncate text-12 text-[var(--text-muted)]">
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
          <Tooltip content={revealLabel}>
            <Button
              variant="secondary"
              size="sm"
              iconOnly
              onClick={(e) => {
                e.stopPropagation();
                onOpen(true, isRemote);
              }}
              aria-label={revealLabel}
              className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            >
              {isRemote ? <CopyIcon /> : <FolderOpenIcon />}
            </Button>
          </Tooltip>
        )}

        {onRemove && (
          <Tooltip content={t('board.attachments.remove')}>
            <Button
              variant="secondary"
              size="sm"
              iconOnly
              data-testid={`attachment-remove-${attachment.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onRemove();
              }}
              aria-label={t('board.attachments.removeAria', { name: attachment.name })}
            >
              <CloseIcon />
            </Button>
          </Tooltip>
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
      className={`rounded-lg transition-colors duration-150 ease-[var(--ease)] ${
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
        <Button
          variant="secondary"
          size="lg"
          data-testid={`${testIdPrefix}-add-button`}
          aria-busy={isUploading || undefined}
          onClick={() => void handlePick()}
          title={t('board.attachments.addTooltip', { paste: formatModShortcut('KeyV') })}
        >
          {isUploading ? (
            <LoadingIcon className="animate-spin" />
          ) : (
            <AttachmentIcon />
          )}
          <span>
            {isUploading
              ? t('board.attachments.uploading')
              : attachments.length === 0
                ? t('board.attachments.addPrompt')
                : t('board.attachments.addMore')}
          </span>
        </Button>
      )}
    </div>
  );
}
