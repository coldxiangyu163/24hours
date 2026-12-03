export interface BrandIconProps {
  className?: string;
}

/**
 * Monochrome CSS-masked Night Watch brand mark adapting to the active theme's text contrast.
 */
export function BrandIcon({ className }: BrandIconProps) {
  return (
    <span
      aria-hidden="true"
      data-brand-icon="night-watch"
      className={['inline-block shrink-0 bg-[var(--text-primary)]', className].filter(Boolean).join(' ')}
      style={{
        mask: 'url(./brand/night-watch.svg) center / contain no-repeat',
        WebkitMask: 'url(./brand/night-watch.svg) center / contain no-repeat',
      }}
    />
  );
}
