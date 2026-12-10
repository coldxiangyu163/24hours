// 状态色的四种语义，令牌是 index.css 的 --ok-* … --info-*，各带 -bg、-fg、-border、-dot（docs/design-system.md「颜色」）。
// 只表达真实状态，不用来分类或装饰；卡片状态条、徽标、圆点、提示与横幅共用这一组名字。
export type StatusTone = 'ok' | 'warn' | 'danger' | 'info';

export const STATUS_TONES: readonly StatusTone[] = ['ok', 'warn', 'danger', 'info'];
