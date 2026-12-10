import type { ComponentPropsWithRef } from 'react';

// 键帽：菜单项的快捷键、搜索框里的按键提示这类，规则见 docs/design-system.md「键帽」。
// 文字由调用方传入已经格式化好的快捷键（shortcuts.ts 的格式化函数），组件不拼写按键。
// 只是重复旁边已经读出的信息时传 aria-hidden，读屏不再念一遍。

export type KbdProps = ComponentPropsWithRef<'kbd'>;

// 等宽 11/16，高 18（1px 描边加 16 的行高）、单个字符时见方，左右 4、圆角 4；--border-default 描边、--bg-elevated 底
const KBD =
  'font-mono-code inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-sm border border-[var(--border-default)] bg-[var(--bg-elevated)] px-1 text-11 font-normal whitespace-nowrap text-[var(--text-muted)]';

/** 键帽。className 只用来摆放。 */
export function Kbd({ className, ...rest }: KbdProps) {
  return <kbd className={className ? `${KBD} ${className}` : KBD} {...rest} />;
}
