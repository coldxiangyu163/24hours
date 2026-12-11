import type { ComponentPropsWithRef } from 'react';
import { LoaderCircle } from 'lucide-react';
import { useI18n } from '../../i18n';

// 加载指示的唯一来源，规则见 docs/design-system.md「加载」。
// 减弱动态效果由 index.css 的全局规则处理（动画压到 0.01ms），这里不另写 motion-reduce。

export type SpinnerSize = 12 | 14 | 16;

const SIZE: Record<SpinnerSize, string> = {
  12: 'size-3',
  14: 'size-3.5',
  16: 'size-4',
};

export type SpinnerProps = Omit<ComponentPropsWithRef<'span'>, 'children'> & {
  size?: SpinnerSize;
  /** 读屏文字，默认「正在加载…」；有具体对象时写「正在加载提交记录…」这类 */
  label?: string;
  /**
   * 只显示图标：不是 status 区域，也没有读屏文字，label 不起作用。
   * 给旁边已有可见文字（「正在保存…」）的场景，读屏读那段文字，不再读两遍。
   */
  decorative?: boolean;
};

export function Spinner({ size = 14, label, decorative = false, className, ...rest }: SpinnerProps) {
  const { t } = useI18n();
  return (
    <span
      {...(decorative ? { 'aria-hidden': true } : { role: 'status' })}
      data-size={size}
      data-decorative={decorative || undefined}
      // 显示方式在 index.css 的 .ui-spinner（组件层），页面的 hidden 这类能覆盖
      className={['ui-spinner shrink-0 items-center text-[var(--text-muted)]', className].filter(Boolean).join(' ')}
      {...rest}
    >
      <LoaderCircle aria-hidden="true" className={`animate-spin ${SIZE[size]}`} />
      {!decorative && <span className="sr-only">{label ?? t('common.loading')}</span>}
    </span>
  );
}
