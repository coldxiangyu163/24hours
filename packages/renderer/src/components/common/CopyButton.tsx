import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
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
    textarea.focus();
    textarea.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    return Boolean(ok);
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

export interface UseCopyFeedbackResult {
  copied: boolean;
  copy: (text: string) => Promise<boolean>;
}

export function useCopyFeedback(timeoutMs = 2000): UseCopyFeedbackResult {
  const [copied, setCopied] = useState(false);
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

  const copy = useCallback(
    async (text: string): Promise<boolean> => {
      const ok = await writeTextToClipboard(text);
      if (!ok || !mountedRef.current) {
        return ok;
      }

      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }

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

  return { copied, copy };
}

export interface CopyButtonProps {
  text: string;
  label?: string;
  copiedLabel?: string;
  title?: string;
  variant?: 'ghost' | 'secondary' | 'primary';
  size?: 'xs' | 'sm';
  className?: string;
  'data-testid'?: string;
  'aria-label'?: string;
  disabled?: boolean;
  onCopied?: () => void;
  iconOnly?: boolean;
}

const VARIANT_CLASSES: Record<
  'ghost' | 'secondary' | 'primary',
  {
    idle: string;
    copied: string;
    copiedIcon: string;
  }
> = {
  ghost: {
    idle: 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
    copied: 'border-transparent bg-[var(--accent-soft)] text-emerald-700 dark:text-emerald-300',
    copiedIcon: 'text-emerald-600 dark:text-emerald-400',
  },
  secondary: {
    idle: 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]',
    copied:
      'border-[var(--accent-border)] bg-[var(--accent-soft)] text-emerald-700 dark:text-emerald-300',
    copiedIcon: 'text-emerald-600 dark:text-emerald-400',
  },
  primary: {
    idle: 'border-transparent bg-[var(--accent)] text-white hover:brightness-110',
    copied: 'border-transparent bg-[var(--accent)] text-white',
    copiedIcon: 'text-emerald-100',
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
  title,
  variant = 'secondary',
  size = 'sm',
  className = '',
  'data-testid': dataTestId,
  'aria-label': ariaLabel,
  disabled = false,
  onCopied,
  iconOnly = false,
}: CopyButtonProps) {
  const { t } = useI18n();
  const { copied, copy } = useCopyFeedback(2000);
  const variantStyles = VARIANT_CLASSES[variant];
  const sizeStyles = SIZE_CLASSES[size];

  const resolvedLabel = label ?? t('copyBtn.copy');
  const resolvedCopiedLabel = copiedLabel ?? t('copyBtn.copied');
  const resolvedTitle = copied ? resolvedCopiedLabel : (title ?? resolvedLabel);
  const resolvedAriaLabel = ariaLabel ?? (iconOnly ? resolvedTitle : undefined);

  const handleClick = async () => {
    if (disabled) return;
    const ok = await copy(text);
    if (ok) {
      onCopied?.();
    }
  };

  return (
    <button
      type="button"
      data-testid={dataTestId}
      data-copied={copied ? 'true' : 'false'}
      disabled={disabled}
      title={resolvedTitle}
      aria-label={resolvedAriaLabel}
      onClick={() => void handleClick()}
      className={`inline-flex shrink-0 cursor-pointer items-center rounded-md border font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 disabled:cursor-not-allowed disabled:opacity-50 ${
        iconOnly ? sizeStyles.iconOnlyButton : sizeStyles.button
      } ${copied ? variantStyles.copied : variantStyles.idle} ${className}`.trim()}
    >
      {copied ? (
        <Check className={`${sizeStyles.icon} ${variantStyles.copiedIcon}`} aria-hidden="true" />
      ) : (
        <Copy className={sizeStyles.icon} aria-hidden="true" />
      )}
      {iconOnly ? (
        <span className="sr-only">{copied ? resolvedCopiedLabel : resolvedLabel}</span>
      ) : (
        <span>{copied ? resolvedCopiedLabel : resolvedLabel}</span>
      )}
    </button>
  );
}
