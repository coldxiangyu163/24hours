// 状态色的四种语义，令牌是 index.css 的 --ok-* … --info-*，各带 -bg、-fg、-border、-dot（docs/design-system.md「颜色」）。
// 只表达真实状态，不用来分类或装饰；卡片状态条、徽标、圆点、提示与横幅共用这一组名字。
export type StatusTone = 'ok' | 'warn' | 'danger' | 'info';

export const STATUS_TONES: readonly StatusTone[] = ['ok', 'warn', 'danger', 'info'];

/**
 * 状态文字色：tone 的 -fg 令牌，neutral（没有状态色的）用弱化文字。
 * tone 是变量时拼不出类名（Tailwind 只认源码里写全的类名），按 tone 给文字着色一律从这里取。
 */
export const TONE_TEXT_CLASS: Record<StatusTone | 'neutral', string> = {
  neutral: 'text-[var(--text-muted)]',
  ok: 'text-[var(--ok-fg)]',
  warn: 'text-[var(--warn-fg)]',
  danger: 'text-[var(--danger-fg)]',
  info: 'text-[var(--info-fg)]',
};
