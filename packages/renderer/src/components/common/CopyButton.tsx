import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy } from 'lucide-react';
import { useI18n } from '../../i18n';

export async function writeTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to textarea fallback (e.g. non-HTTPS LAN origins or denied Clipboard API).
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const active = document.activeElement as
    | { focus?: (options?: FocusOptions) => void; isConnected?: boolean }
    | null;
  const previousActive = active && typeof active.focus === 'function' ? active : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';

  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    return Boolean(ok);
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
    if (
      previousActive &&
      previousActive.isConnected !== false &&
      document.activeElement !== previousActive
    ) {
      previousActive.focus?.({ preventScroll: true });
    }
  }
}

export interface UseCopyFeedbackResult {
  copied: boolean;
  failed: boolean;
  copy: (text: string) => Promise<boolean>;
  reset: () => void;
}

export function useCopyFeedback(timeoutMs = 2000): UseCopyFeedbackResult {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const reset = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (mountedRef.current) {
      setCopied(false);
      setFailed(false);
    }
  }, []);

  const copy = useCallback(
    async (text: string): Promise<boolean> => {
      const ok = await writeTextToClipboard(text);
      if (!mountedRef.current) {
        return ok;
      }

      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }

      if (!ok) {
        setCopied(false);
        setFailed(true);
        return false;
      }

      setFailed(false);
      setCopied(true);
      if (timeoutMs > 0) {
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          if (mountedRef.current) {
            setCopied(false);
          }
        }, timeoutMs);
      }

      return true;
    },
    [timeoutMs],
  );

  return { copied, failed, copy, reset };
}

export interface CopyButtonProps {
  text: string;
  label?: string;
  copiedLabel?: string;
  failedLabel?: string;
  title?: string;
  variant?: 'ghost' | 'secondary' | 'primary';
  size?: 'xs' | 'sm';
  className?: string;
  'data-testid'?: string;
  'aria-label'?: string;
  disabled?: boolean;
  onCopied?: () => void;
  onCopyFailed?: () => void;
  iconOnly?: boolean;
  resetSignal?: number;
}

const VARIANT_CLASSES: Record<
  'ghost' | 'secondary' | 'primary',
  {
    idle: string;
    copied: string;
    copiedIcon: string;
    failed: string;
    failedIcon: string;
  }
> = {
  ghost: {
    idle: 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
    copied: 'border-transparent bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
    copiedIcon: 'text-emerald-600 dark:text-emerald-400',
    failed: 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300',
    failedIcon: 'text-rose-600 dark:text-rose-400',
  },
  secondary: {
    idle: 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]',
    copied:
      'border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
    copiedIcon: 'text-emerald-600 dark:text-emerald-400',
    failed: 'border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300',
    failedIcon: 'text-rose-600 dark:text-rose-400',
  },
  primary: {
    idle: 'border-transparent bg-[var(--accent)] text-white hover:brightness-110',
    copied: 'border-transparent bg-[var(--accent)] text-white',
    copiedIcon: 'text-emerald-100',
    failed: 'border-transparent bg-rose-700 text-white',
    failedIcon: 'text-rose-100',
  },
};

const SIZE_CLASSES: Record<
  'xs' | 'sm',
  {
    button: string;
    iconOnlyButton: string;
    icon: string;
  }
> = {
  xs: {
    button: 'h-6 gap-1 px-2 text-[0.6875rem]',
    iconOnlyButton: 'h-6 w-6 justify-center p-0',
    icon: 'h-3 w-3 shrink-0',
  },
  sm: {
    button: 'h-7 gap-1.5 px-2.5 text-xs',
    iconOnlyButton: 'h-7 w-7 justify-center p-0',
    icon: 'h-3.5 w-3.5 shrink-0',
  },
};

export function CopyButton({
  text,
  label,
  copiedLabel,
  failedLabel,
  title,
  variant = 'secondary',
  size = 'sm',
  className = '',
  'data-testid': dataTestId,
  'aria-label': ariaLabel,
  disabled = false,
  onCopied,
  onCopyFailed,
  iconOnly = false,
  resetSignal,
}: CopyButtonProps) {
  const { t } = useI18n();
  const { copied, failed, copy, reset } = useCopyFeedback(2000);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const variantStyles = VARIANT_CLASSES[variant];
  const sizeStyles = SIZE_CLASSES[size];

  useEffect(() => {
    reset();
  }, [text, resetSignal, reset]);

  const resolvedLabel = label ?? t('copyBtn.copy');
  const resolvedCopiedLabel = copiedLabel ?? t('copyBtn.copied');
  const resolvedFailedLabel = failedLabel ?? t('copyBtn.failed');
  const displayLabel = copied
    ? resolvedCopiedLabel
    : failed
      ? resolvedFailedLabel
      : resolvedLabel;
  const resolvedTitle = copied
    ? resolvedCopiedLabel
    : failed
      ? resolvedFailedLabel
      : (title ?? resolvedLabel);
  const resolvedAriaLabel =
    ariaLabel ?? (iconOnly ? resolvedTitle : undefined);

  const handleClick = async () => {
    if (disabled) return;
    const button = buttonRef.current;
    const ok = await copy(text);
    if (ok) {
      onCopied?.();
    } else {
      onCopyFailed?.();
      if (button && button.isConnected && document.activeElement !== button) {
        button.focus({ preventScroll: true });
      }
    }
  };

  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid={dataTestId}
      data-copied={copied ? 'true' : 'false'}
      data-copy-failed={failed ? 'true' : 'false'}
      disabled={disabled}
      title={resolvedTitle}
      aria-label={resolvedAriaLabel}
      onClick={() => void handleClick()}
      className={`inline-flex shrink-0 cursor-pointer items-center rounded-md border font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50 ${
        iconOnly ? sizeStyles.iconOnlyButton : sizeStyles.button
      } ${
        copied ? variantStyles.copied : failed ? variantStyles.failed : variantStyles.idle
      } ${className}`.trim()}
    >
      {copied ? (
        <Check className={`${sizeStyles.icon} ${variantStyles.copiedIcon}`} aria-hidden="true" />
      ) : failed ? (
        <AlertTriangle
          className={`${sizeStyles.icon} ${variantStyles.failedIcon}`}
          aria-hidden="true"
        />
      ) : (
        <Copy className={sizeStyles.icon} aria-hidden="true" />
      )}
      {iconOnly ? (
        <span className="sr-only">{displayLabel}</span>
      ) : (
        <span>{displayLabel}</span>
      )}
    </button>
  );
}

export interface CopyablePathProps {
  fullPath: string;
  displayPath: string;
  copyTitle: string;
  copiedLabel: string;
  failedLabel?: string;
  failedHint?: string;
  testIdPrefix?: string;
  textClassName?: string;
  resetSignal?: number;
}

export function CopyablePath({
  fullPath,
  displayPath,
  copyTitle,
  copiedLabel,
  failedLabel,
  failedHint,
  testIdPrefix,
  textClassName = '',
  resetSignal,
}: CopyablePathProps) {
  const { t } = useI18n();
  const { copied, failed, copy, reset } = useCopyFeedback(2000);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    reset();
  }, [fullPath, resetSignal, reset]);

  const resolvedFailedLabel = failedLabel ?? t('copyBtn.failed');
  const resolvedFailedHint = failedHint ?? t('copyBtn.failedHint');

  const handleCopy = async () => {
    const button = buttonRef.current;
    const ok = await copy(fullPath);
    if (!ok && button && button.isConnected && document.activeElement !== button) {
      button.focus({ preventScroll: true });
    }
  };

  return (
    <div className="min-w-0 space-y-1">
      <div className="group/path flex min-w-0 items-start gap-1.5">
        <span
          data-testid={testIdPrefix ? `${testIdPrefix}-text` : undefined}
          title={fullPath}
          className={`font-mono-code select-text min-w-0 text-[0.6875rem] ${
            failed
              ? 'whitespace-pre-wrap break-all text-[var(--text-primary)]'
              : 'truncate text-[var(--text-muted)]'
          } ${textClassName}`.trim()}
        >
          {failed ? fullPath : displayPath}
        </span>
        <button
          ref={buttonRef}
          type="button"
          data-testid={testIdPrefix ? `${testIdPrefix}-copy` : undefined}
          data-copied={copied ? 'true' : 'false'}
          data-copy-failed={failed ? 'true' : 'false'}
          onClick={() => void handleCopy()}
          title={copied ? copiedLabel : failed ? resolvedFailedLabel : copyTitle}
          aria-label={copied ? copiedLabel : failed ? resolvedFailedLabel : copyTitle}
          className={`focus-ring inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-[0.625rem] font-medium transition ${
            copied
              ? 'text-emerald-600 dark:text-emerald-400'
              : failed
                ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300'
                : 'text-[var(--text-faint)] opacity-70 hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] hover:opacity-100 focus-visible:opacity-100 group-hover/path:opacity-100'
          }`}
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{copiedLabel}</span>
            </>
          ) : failed ? (
            <>
              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{resolvedFailedLabel}</span>
            </>
          ) : (
            <Copy className="h-3 w-3 shrink-0" aria-hidden="true" />
          )}
        </button>
      </div>
      {failed && (
        <p
          role="alert"
          data-testid={testIdPrefix ? `${testIdPrefix}-error` : undefined}
          className="text-[0.6875rem] leading-snug text-rose-700 dark:text-rose-300"
        >
          {resolvedFailedHint}
        </p>
      )}
    </div>
  );
}
