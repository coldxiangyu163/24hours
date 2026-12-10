// 设置页共用的版式与控件写法（照 AffectUI Settings / General）。各设置区块都从这里取，
// 不在区块里另写卡片、行、标题和按钮的样式。

/** 内容列：最宽 760，在设置浮层的内容区里居中（浮层本身有边界，不会和导航隔开一大片空白）。 */
export const settingsPageClass = 'w-full max-w-[47.5rem]';

/** 卡片用发丝环加轻投影，行与行之间用 0.5px 内阴影分隔：不占布局，也不再套一层边框。 */
export const settingsCardClass =
  'rounded-xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)] ring-[0.5px] ring-[var(--border-default)] [&>*+*]:shadow-[inset_0_0.5px_0_var(--border-default)]';
/** 设置行：最小高 60，左 16、右 12。 */
export const settingsRowBoxClass = 'min-h-[3.75rem] py-2.5 pl-4 pr-3';
/** 分组标题 14/20，比行名称大一档。 */
export const settingsHeadingClass = 'text-sm font-medium text-[var(--text-primary)]';
/** 行名称 13/20。 */
export const settingsLabelClass = 'text-13 font-medium text-[var(--text-primary)]';
/** 行说明 12/16。 */
export const settingsHintClass = 'text-xs text-[var(--text-muted)]';

// 控件统一 32 高：分段托盘 2px 内边距加 28 高的选项；步进器与按钮用内阴影描边，不额外占 2px 边框
export const segmentedTrackClass = 'inline-flex h-8 shrink-0 items-center gap-0.5 rounded-lg bg-[var(--bg-app)] p-0.5';
export const getSegmentClass = (active: boolean) =>
  `focus-ring-inset inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-3 text-13 font-medium tabular-nums transition ${
    active
      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-card)] ring-[0.5px] ring-[var(--border-default)] dark:bg-[var(--bg-elevated)]'
      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
  }`;
export const stepperGroupClass =
  'inline-flex h-8 shrink-0 items-center overflow-hidden rounded-lg bg-[var(--bg-surface)] shadow-[var(--shadow-control)] pointer-coarse:min-h-11 forced-colors:border forced-colors:border-[ButtonText]';
export const stepperValueClass =
  'flex h-full min-w-[3.5rem] items-center justify-center px-1 text-13 font-medium tabular-nums text-[var(--text-primary)]';
/** 次要按钮（检查更新、快捷键、重试等）。 */
export const settingsButtonClass =
  'focus-ring inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-3 text-13 font-medium text-[var(--text-primary)] shadow-[var(--shadow-control)] transition hover:bg-[var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11 forced-colors:border forced-colors:border-[ButtonText]';

/**
 * 列表工具栏：紧贴在表格或表单正上方的一行，左边放搜索和筛选，右边放页面操作（新建放最右）。
 * 页面标题区只放标题和说明，右上角留给设置浮层的关闭按钮。
 * 父级用 space-y-5 隔开各块；这里的 mb-3 覆盖它，让工具栏紧贴下面的列表，读起来属于列表。
 */
export const settingsToolbarClass = 'mb-3 flex flex-wrap items-center gap-2';
/** 工具栏右端的操作组。 */
export const settingsToolbarEndClass = 'ml-auto flex flex-wrap items-center justify-end gap-2';
