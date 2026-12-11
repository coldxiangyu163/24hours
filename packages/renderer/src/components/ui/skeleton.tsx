import type { ComponentPropsWithoutRef, CSSProperties, ReactNode } from 'react';
import { useI18n } from '../../i18n';

// 骨架屏的唯一来源，规则见 docs/design-system.md「加载」。
// 骨架和真实内容同版式（同样的卡片、行高），加载完换成真实内容时版面不跳；
// 整组 150ms 后才淡入，所有骨架同步扫光。减弱动态效果由 index.css 的全局规则处理。

export interface SkeletonProps {
  /** 宽度：数字按 px，也可以写百分比 */
  width?: number | string;
  /** 高度，默认 12 */
  height?: number | string;
  /** 圆角，默认 4；圆形写 9999 */
  radius?: number;
  className?: string;
}

/** 一条骨架；对读屏隐藏，加载状态由外层 SkeletonGroup 播报。 */
export function Skeleton({ width = '100%', height = 12, radius, className }: SkeletonProps) {
  const style: CSSProperties = { width, height, ...(radius !== undefined ? { borderRadius: radius } : {}) };
  return <span aria-hidden="true" className={['ui-skeleton', className].filter(Boolean).join(' ')} style={style} />;
}

export type SkeletonGroupProps = Omit<ComponentPropsWithoutRef<'div'>, 'children'> & {
  /** 读屏文字，默认「正在加载…」 */
  label?: string;
  children: ReactNode;
};

/** 一组骨架：role="status"、aria-busy，150ms 后淡入。 */
export function SkeletonGroup({ label, className, children, ...rest }: SkeletonGroupProps) {
  const { t } = useI18n();
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label ?? t('common.loading')}
      className={['ui-skeleton-group', className].filter(Boolean).join(' ')}
      {...rest}
    >
      {children}
    </div>
  );
}
