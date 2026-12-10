import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button, type ButtonSize } from '../ui/button';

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
  variant?: 'secondary' | 'tinted';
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

// 沿用 CopyButton 原有的尺寸名：xs 对应 Button 的 sm（高 24），sm 对应 md（高 28）
const BUTTON_SIZE: Record<'xs' | 'sm', ButtonSize> = { xs: 'sm', sm: 'md' };

// 复制成功只把对勾染成 emerald 表示状态，按钮外观不变；复制失败整颗按钮换成 danger
const COPIED_ICON_CLASS: Record<'secondary' | 'tinted', string> = {
  secondary: 'text-emerald-600 dark:text-emerald-400',
  tinted: 'text-emerald-600 dark:text-emerald-400',
};

export function CopyButton({
  text,
  label,
  copiedLabel,
  failedLabel,
  title,
  variant = 'secondary',
  size = 'sm',
  className,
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
    <Button
      ref={buttonRef}
      variant={failed ? 'danger' : variant}
      size={BUTTON_SIZE[size]}
      iconOnly={iconOnly}
      data-testid={dataTestId}
      data-copied={copied ? 'true' : 'false'}
      data-copy-failed={failed ? 'true' : 'false'}
      disabled={disabled}
      title={resolvedTitle}
      aria-label={resolvedAriaLabel}
      onClick={() => void handleClick()}
      className={className}
    >
      {copied ? (
        <Check className={COPIED_ICON_CLASS[variant]} aria-hidden="true" />
      ) : failed ? (
        <AlertTriangle aria-hidden="true" />
      ) : (
        <Copy aria-hidden="true" />
      )}
      {iconOnly ? (
        <span className="sr-only">{displayLabel}</span>
      ) : (
        <span>{displayLabel}</span>
      )}
    </Button>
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
        <Button
          ref={buttonRef}
          variant={failed ? 'danger' : 'secondary'}
          size="sm"
          iconOnly={!copied && !failed}
          data-testid={testIdPrefix ? `${testIdPrefix}-copy` : undefined}
          data-copied={copied ? 'true' : 'false'}
          data-copy-failed={failed ? 'true' : 'false'}
          onClick={() => void handleCopy()}
          title={copied ? copiedLabel : failed ? resolvedFailedLabel : copyTitle}
          aria-label={copied ? copiedLabel : failed ? resolvedFailedLabel : copyTitle}
          className={
            copied || failed
              ? undefined
              : 'opacity-70 hover:opacity-100 focus-visible:opacity-100 group-hover/path:opacity-100'
          }
        >
          {copied ? (
            <>
              <Check className={COPIED_ICON_CLASS.secondary} aria-hidden="true" />
              <span>{copiedLabel}</span>
            </>
          ) : failed ? (
            <>
              <AlertTriangle aria-hidden="true" />
              <span>{resolvedFailedLabel}</span>
            </>
          ) : (
            <Copy aria-hidden="true" />
          )}
        </Button>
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
