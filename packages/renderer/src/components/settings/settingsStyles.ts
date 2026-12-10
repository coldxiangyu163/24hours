// 设置页独有的版式（照 AffectUI Settings / General）：页面宽度、行卡片、行、分组标题、说明。
// 控件一律用 components/ui 的组件（Button size="lg"、SegmentedControl size="lg"、Stepper、SearchInput），
// 设置行用 Field layout="row"，标签与控件的关联由 Field 负责。

/** 内容列：最宽 760，在设置浮层的内容区里居中（浮层本身有边界，不会和导航隔开一大片空白）。 */
export const settingsPageClass = 'w-full max-w-[47.5rem]';

/**
 * 行卡片：发丝环加轻投影，行与行之间用 0.5px 内阴影分隔，不占布局，也不再套一层边框。
 * 内边距由各行自己给（settingsRowBoxClass），所以不用 Card（Card 带 16 的内边距）。
 */
export const settingsCardClass =
  'rounded-xl bg-[var(--bg-surface)] shadow-[var(--shadow-card)] ring-[0.5px] ring-[var(--border-default)] [&>*+*]:shadow-[inset_0_0.5px_0_var(--border-default)]';
/** 设置行：最小高 60，左 16、右 12。 */
export const settingsRowBoxClass = 'min-h-[3.75rem] py-2.5 pl-4 pr-3';
/** 分组标题 14/20，比行名称大一档。 */
export const settingsHeadingClass = 'text-14 font-medium text-[var(--text-primary)]';
/** 行名称 13/20，与 Field 的标签同款；给放不进 Field 的行用。 */
export const settingsLabelClass = 'text-13 font-medium text-[var(--text-primary)]';
/** 行说明 12/16，与 Field 的说明同款。 */
export const settingsHintClass = 'text-12 text-[var(--text-muted)]';

/**
 * 列表工具栏：紧贴在表格或表单正上方的一行，左边放搜索（SearchInput）和筛选，右边放页面操作（新建放最右）。
 * 页面标题区只放标题和说明，右上角留给设置浮层的关闭按钮。
 * 父级用 space-y-5 隔开各块；这里的 mb-3 覆盖它，让工具栏紧贴下面的列表，读起来属于列表。
 */
export const settingsToolbarClass = 'mb-3 flex flex-wrap items-center gap-2';
/** 工具栏右端的操作组。 */
export const settingsToolbarEndClass = 'ml-auto flex flex-wrap items-center justify-end gap-2';
