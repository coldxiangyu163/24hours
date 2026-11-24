export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'data-testid'?: string;
  size?: 'sm' | 'md';
  title?: string;
  className?: string;
}

const SIZE_CLASSES: Record<
  'sm' | 'md',
  {
    track: string;
    thumb: string;
    translateChecked: string;
  }
> = {
  sm: {
    track: 'h-4 w-7',
    thumb: 'h-3 w-3',
    translateChecked: 'translate-x-3',
  },
  md: {
    track: 'h-5 w-9',
    thumb: 'h-4 w-4',
    translateChecked: 'translate-x-4',
  },
};

export function Switch({
  checked,
  onChange,
  disabled = false,
  id,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'data-testid': dataTestId,
  size = 'md',
  title,
  className = '',
}: SwitchProps) {
  const sizing = SIZE_CLASSES[size];

  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      data-testid={dataTestId}
      data-state={checked ? 'checked' : 'unchecked'}
      disabled={disabled}
      title={title}
      onClick={() => {
        if (!disabled) {
          onChange(!checked);
        }
      }}
      className={`relative inline-flex shrink-0 cursor-pointer items-center rounded-full p-0.5 transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/50 focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--bg-surface)] disabled:cursor-not-allowed disabled:opacity-50 ${sizing.track} ${
        checked ? 'bg-[var(--accent)]' : 'bg-[var(--border-strong)]'
      } ${className}`.trim()}
    >
      <span
        aria-hidden="true"
        className={`pointer-events-none block rounded-full bg-white shadow-xs transition-transform duration-150 ease-out ${sizing.thumb} ${
          checked ? sizing.translateChecked : 'translate-x-0'
        }`}
      />
    </button>
  );
}
