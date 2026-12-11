import nightWatchUrl from '../../assets/brand/night-watch.svg';

// 遮罩图作为模块导入：构建时内联成 data URI 或带哈希的相对地址，开发服务器给的是从根开始的绝对地址，
// 所以在 /design/ 子路径和 Electron 的 file:// 下都能读到。地址里可能有单引号，url() 里要加双引号。
const MASK = `url("${nightWatchUrl}") center / contain no-repeat`;

/** 应用里用到的四档，单位换成 rem 随界面字号缩放；fill 撑满父元素（CliBrandIcon 的 24hours 用）。 */
export type BrandIconSize = 18 | 20 | 28 | 32 | 'fill';

const SIZE: Record<BrandIconSize, string> = {
  18: 'size-4.5',
  20: 'size-5',
  28: 'size-7',
  32: 'size-8',
  fill: 'size-full',
};

export interface BrandIconProps {
  size?: BrandIconSize;
  /** 只用来摆放；尺寸用 size */
  className?: string;
}

/**
 * Monochrome CSS-masked Night Watch brand mark adapting to the active theme's text contrast.
 */
export function BrandIcon({ size = 20, className }: BrandIconProps) {
  return (
    <span
      aria-hidden="true"
      data-brand-icon="night-watch"
      data-size={size}
      className={['inline-block shrink-0 bg-[var(--text-primary)]', SIZE[size], className].filter(Boolean).join(' ')}
      style={{ mask: MASK, WebkitMask: MASK }}
    />
  );
}
