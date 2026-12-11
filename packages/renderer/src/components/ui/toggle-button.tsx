import type { ComponentPropsWithRef } from 'react';
import { buttonShapeClass, type ButtonSize } from './button';

// 单个开关按钮（自动换行、全部展开这类），规则见 docs/design-system.md「开关按钮」。
// 外形同 Button secondary；按下是选中态，用中性的 --bg-selected 底和主文字色，不用强调淡底（D7）。
// 未按下时文字用 --text-secondary，和按下态拉开；悬停同 secondary 按钮。
// 切换由调用方在 onClick 里做，组件只按 pressed 出外观和 aria-pressed。

export type ToggleButtonProps = ComponentPropsWithRef<'button'> & {
  pressed: boolean;
  size?: ButtonSize;
  /** 只放图标：方形，必须另给 aria-label。 */
  iconOnly?: boolean;
};

// 高对比度模式会把底色和文字色都换成系统色，两态看起来一样：按下态改用系统的选中色（Highlight 底、HighlightText 字），
// 并关掉这一处的强制配色，系统色才不被再换掉
const STATE = {
  on: 'bg-[var(--bg-selected)] text-[var(--text-primary)] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText] forced-colors:[forced-color-adjust:none]',
  off: 'bg-[var(--bg-surface)] text-[var(--text-secondary)] enabled:hover:bg-[var(--bg-elevated)] enabled:hover:text-[var(--text-primary)]',
};

export function ToggleButton({
  pressed,
  size = 'md',
  iconOnly = false,
  type = 'button',
  className,
  ...rest
}: ToggleButtonProps) {
  const classes = [
    buttonShapeClass({ size, iconOnly }),
    'shadow-[var(--shadow-control)]',
    pressed ? STATE.on : STATE.off,
    className,
  ];
  return (
    <button
      type={type}
      aria-pressed={pressed}
      data-size={size}
      data-state={pressed ? 'checked' : 'unchecked'}
      className={classes.filter(Boolean).join(' ')}
      {...rest}
    />
  );
}
