// 设置页共用的版式写法。各设置区块都从这里取，不在区块里另写同类样式。

/**
 * 列表工具栏：紧贴在表格或表单正上方的一行，左边放搜索和筛选，右边放页面操作（新建放最右）。
 * 页面标题区只放标题和说明，右上角留给设置浮层的关闭按钮。
 * 父级用 space-y-5 隔开各块；这里的 mb-3 覆盖它，让工具栏紧贴下面的列表，读起来属于列表。
 */
export const settingsToolbarClass = 'mb-3 flex flex-wrap items-center gap-2';
/** 工具栏右端的操作组。 */
export const settingsToolbarEndClass = 'ml-auto flex flex-wrap items-center justify-end gap-2';
