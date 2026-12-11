# 设计规范与界面组件

[English README](../README.md) · [简体中文 README](../README.zh-CN.md) · [Architecture Notes](architecture-notes.md) · [工作台体验走查](ux-walkthrough.md) · [看板交互](board-interaction.md)

本文管渲染层（`packages/renderer`，桌面版与 Web 版共用）的外观规则、组件契约和设计流程。数值参照 ULegal 工作台设计规范和 AffectUI 的 clean 款，只取规则和数值，不引入它们的源码、导入脚本或 Radix；样式仍用 Tailwind v4 加主题变量。页面只组合本文的组件，不手写共用控件的样式。

本文只写现行规则。已拍板的取舍和理由在[决定](#决定)，还没拍板的在[待定](#待定)，还没收口的旧写法在[工作台体验走查](ux-walkthrough.md#待排期改进)；改动过程看 git 记录，不写进本文。

## 查看与流程

- **组件规范页**：在 `packages/renderer` 运行 `pnpm dev`，打开 `http://localhost:5173/design/`（入口 `design/index.html`，源码 `src/design/`，只在开发服务器里有，不进产物）。顶部切换 11 套主题和界面字号；样本都是 `src/components/ui/` 里的正式组件，交互是真的，高度、字号、圆角由浏览器按计算样式读出。
- **看现状**：在规范页找组件；要看页面时起隔离的临时 daemon 打开真实页面，不碰本机正在运行的 24hours。
- **比较方案**：要用户在几种做法里选时写一次性的 HTML 样稿，只用本文的令牌和数值。样稿不提交，选定后删除；留下的规则写进本文或对应的业务文档。
- **落地**：先令牌，再组件，最后页面。新的可复用写法先加进 `src/components/ui/` 并在规范页补样本；一个组件建好后，同一次改动里把页面上的旧写法迁完，不留两套。
- **记录**：规则写进本文，取舍写进[决定](#决定)（一行理由），业务行为写进对应文档（如[看板交互](board-interaction.md)）。

## 原则

1. **冷静的工作台**：信息效率优先，克制、可信。不做装饰渐变、彩色光晕和营销式大标题。
2. **一处只有一个强调操作**：每个页面、弹窗或卡片最多一个 `tinted` 按钮，其余用 `secondary`；没有实心强调色按钮。
3. **颜色有角色**：强调色只给强调操作、链接、焦点和看板卡片「在等你」的顶条（D41）；状态色只表达真实状态，并且只给图形（见[状态表达](#状态表达)）。颜色不用来分类，唯一的例外是提交图的泳道色（D38）。
4. **强调、选中、焦点长得不一样**：强调是动作（`tinted`），选中是中性的底色、字重或对勾，焦点是只在键盘操作时出现的外框。
5. **三端一致**：Linux、macOS、Windows 的组件外观和尺寸相同，系统差异只放在平台模块里（见[三端差异](#三端差异)）。

## 归属与唯一来源

| 层 | 位置 | 负责 |
| --- | --- | --- |
| 令牌 | `src/index.css` 的主题块、`:root` 与 `@theme` | 颜色、描边、阴影、焦点、层级、缓动、字号阶梯；11 套主题同名，亮暗各一套派生值 |
| 字体 | `src/utils/fonts.ts` | 界面、等宽与终端字体的可选项和回退栈，CSS 只读它注入的变量 |
| 终端配色 | `src/theme/presets.ts` | xterm 配色与 `--bg-terminal` 同值，由测试守护 |
| 组件 | `src/components/ui/` | 共用控件的外观、尺寸与键盘行为；页面只选 `variant`、`size` 这类属性 |
| 浮层外壳 | `src/components/common/ModalShell.tsx`、`DrawerShell.tsx`、`overlayStack.ts` | 焦点进入与回送、Esc、叠放顺序 |
| 平台差异 | `src/utils/windowChrome.ts`、`platform.ts`、`shortcuts.ts` | 窗口装饰留位、平台探测、快捷键文案 |
| 文案 | `src/i18n/` | 中英双语，键由类型保证对齐 |
| 页面 | `src/components/` 下各目录 | 数据、行为与版面；只写摆放（间距、布局、宽度、显隐） |
| 规范页 | `design/index.html`、`src/design/` | 只组合正式组件，不写组件样式 |
| 守护 | `test/design-system.test.ts` | 静态扫描 `src/`，拦下的写法见[验收](#验收) |

不为局部的视觉差异另写一个控件，先改共享组件。

## 令牌

### 颜色

| 族 | 令牌 | 用途 |
| --- | --- | --- |
| 表面 | `--bg-app` · `--bg-rail` · `--bg-surface` · `--bg-elevated` · `--bg-hover` · `--bg-terminal` | 页面底 · 侧栏与顶栏 · 卡片、弹窗、`secondary` 按钮底 · 卡内静态底 · 悬停底 · 终端底 |
| 托盘 | `--bg-tray` | 分段切换的托盘底：主文字色混 6% |
| 选中 | `--bg-selected` | 列表行、开关按钮、选中卡片、暗色主题的分段选中：主文字色混 14%，比 `--bg-hover` 深一档 |
| 文字 | `--text-primary` · `--text-secondary` · `--text-muted` · `--text-faint` | 标题与正文 · 次要 · 说明 · 占位与弱化 |
| 描边 | `--border-subtle` · `--border-default` · `--border-strong` | 由文字色按比例混出；分隔线用 subtle，控件和卡片用 default |
| 强调 | `--accent` · `--accent-fg` · `--accent-soft` · `--accent-border` | 实心强调底（只给复选、单选这类小面积，以及看板卡片「在等你」的顶部光带）· 强调文字、链接与焦点色 · 强调淡底 · 强调描边 |
| 状态 | `--ok-*` · `--warn-*` · `--danger-*` · `--info-*`，各带 `-bg`、`-fg`、`-border`、`-dot` | 依次取 emerald、amber、rose、sky：底 500 的 10%，描边 500 的 30%，`-fg` 亮色 700、暗色 300，圆点 500；不随主题取值（D18） |
| 遮罩 | `--scrim` | 弹窗与抽屉遮罩，黑 55% |
| 差异 | `--diff-add-*` · `--diff-del-*`，各带 `-bg`、`-fg`、`-gutter-bg`、`-gutter-fg`、`-bar` | 代码差异的增删行、行号栏与侧边条 |
| 骨架 | `--skeleton-fill` · `--skeleton-sheen` | 骨架底色与扫光 |
| 泳道 | `--git-lane-0` … `--git-lane-5` | 提交图里区分历史线（D38）：同亮度同彩度只换色相 255、305、155、65、205、15；亮暗各一套，两套 Everforest 单独取值 |

- 页面不写 Tailwind 色板色（`rose-500/10` 这类）和 `rgb()`、`#xxx` 色值。混色和 `bg-rose-500/10` 一样在 oklab 里做。
- 状态先落到 `tone`（`ok`、`warn`、`danger`、`info`，加 `neutral`），再交给组件：`StatusGlyph`、`StatusDot`、`Badge`、`Notice`、`Card` 都接受 `tone`。`tone` 是变量时按 tone 着色一律取 `ui/tone.ts` 的 `TONE_TEXT_CLASS`。各领域的映射只写一份：窗格状态 `PANE_STATUS_META`、任务状态 `TASK_STATUS_TONE`、交接投递 `HANDOFF_DELIVERY_META`、告警严重度 `ALERT_SEVERITY_TONE`（都在 `utils/format.ts`），机器连接 `getMachineStatusDot()`（`utils/machines.ts`）。
- 优先级和角色不是状态，不配颜色，用 `neutral` 的 `Badge`（D19）。
- **提交图泳道色是分类色的唯一例外**（D38）：它标识「同一条历史线」，不表达状态；只用在提交图的泳道、节点、引用徽标（分支、标签）和提交说明前的竖条，别处不用。页面不直接写 `--git-lane-*`：线、节点、竖条用 `ui/git-lane.ts` 的 `gitLaneColor(lane)`，引用徽标用 `Badge lane`；泳道多于 6 条时按序号循环取色。对比度：泳道色本身（线、节点）对 `--bg-app`、`--bg-surface`、`--bg-elevated` 至少 3:1，徽标文字至少 4.5:1，11 套主题都由 `test/theme-presets.test.ts` 守护；新增主题时达不到就在主题块里单独取值。

### 字体

- **界面**：默认 Geist，可选 Inter、系统字体或自填（D2）。中文回退：macOS 苹方、冬青，Linux Noto / 思源，Windows 鸿蒙 / MiSans、Noto / 思源、雅黑。
- **等宽**：默认 JetBrains Mono，可选 Geist Mono 或自填，另带 Nerd Font 符号和中文等宽回退。只用于终端、代码、路径和哈希；界面里的数字用 `tabular-nums`，不换等宽字体。
- 回退栈只在 `fonts.ts` 写一份。

### 字号与行高

字号和行高成对使用，由 `@theme` 定义成工具类：

| 写法 | 字号 / 行高 | 用途 |
| --- | --- | --- |
| `text-11` | 11 / 16 | 计数、文件大小、哈希这类短标记和键帽，中文不用 |
| `text-12` | 12 / 16 | 说明、辅助文字、小号按钮、徽标 |
| `text-13` | 13 / 20 | 控件（按钮、输入、选项、菜单项）与正文 |
| `text-14` | 14 / 20 | 弹窗标题、空状态标题 |
| `text-16` | 16 / 24 | 页面标题 |
| `text-20` | 20 / 28 | 少量大标题 |

- 中文不小于 12。字号只写上表的类，不写 `text-[…rem]`，也不写同值的 Tailwind 预设（`text-xs`、`text-sm`）；定高的元素不写 `leading-none`。例外只有主题缩略图（`common/ThemePreview.tsx`），它是按比例缩小的示意画。
- 阶梯用 rem 写，表里是界面字号 13 档的值。界面字号分 12、13、14、16、18 五档，默认 13（D1），按「档位 ÷ 13」缩放根字号。

### 圆角

| 值 | 写法 | 用途 |
| --- | --- | --- |
| 4 | `rounded-sm` | 徽标、键帽 |
| 6 | `rounded-md` | 24、28 高的控件，选项，列表行 |
| 8 | `rounded-lg` | 32 高的控件，分段托盘，菜单，气泡，提示框 |
| 12 | `rounded-xl` | 弹窗，卡片（D6） |
| 全圆 | `rounded-full` | 圆点、计数徽标、头像 |

### 阴影与描边

- 阴影只用令牌：`--shadow-control`（控件的内阴影描边，不占布局）、`--shadow-card`、`--shadow-card-hover`、`--shadow-pop`（弹窗、抽屉、菜单、气泡、Toast，自带 1px `--border-default` 描边，不再另写 `border`）。不用 Tailwind 预设阴影和任意阴影。
- 描边：分隔线用 1px `border`；卡片外框是 0.5px 发丝环（D5，见[卡片](#卡片)）；控件外框用 `--shadow-control` 或 `ring-1 ring-inset`。
- 用阴影、环画的外框在高对比度模式下会被清掉，组件同时写 `forced-colors:border` 补一条系统色实线。

### 动效

- **常规交互**（100–320ms）：颜色和底色 150ms；展开、弹窗 180–240ms；抽屉进场遮罩 180、面板 240，离场 200。缓动用 `--ease`（`cubic-bezier(0.22, 1, 0.36, 1)`，D11），写 `ease-[var(--ease)]`；JS 动画取 `utils/motion.ts` 的 `MOTION_EASE`。
- **看板编排**：只用于看板换列、新卡入场、离场飞向归档，取 `BOARD_MOTION`（D36），规则见[看板交互](board-interaction.md)。
- **持续反馈**：「工作中」的状态图形和加载转圈（同一个造型）一直转；`StatusDot pulse` 给连接中；骨架扫光周期 1.6s。需要人处理的状态（等待、阻塞）不动（D37）。
- 过渡只写具体属性（`transition-colors`、`transition-[opacity,transform]`），不写不带属性的 `transition`。
- 减弱动态效果：`index.css` 的全局规则把 CSS 动画与过渡压到 0.01ms，页面不逐处写 `motion-reduce:`；JS 动画一律经 `play()` 调用，先用 `canAnimate()` 判断，开启时不做。
- 离场的东西（关闭的抽屉、飞向归档的卡片）由 `makeGhost()` 克隆画出离开的过程，真元素立即卸载：焦点回送、读屏和全局入口的守卫都按已经离开处理。

### 层级

跨区域的层级只用 `z-[var(--z-*)]`；组件内部的局部层叠可以写数字，不超过 20（终端的搜索条要压过 xterm 的滚动条，它是 11）。

| 层 | 令牌 | 值（D12） |
| --- | --- | --- |
| 吸顶 | `--z-sticky` | 20 |
| 导航（侧栏拖宽手柄这类） | `--z-nav` | 30 |
| 抽屉与手机侧栏 | `--z-drawer-bottom` | 40 |
| 弹窗 | `--z-overlay` | 50 |
| 菜单与气泡 | `--z-popover` | 55 |
| 确认弹窗 | `--z-confirm` | 60 |
| Toast | `--z-toast` | 70 |
| 提示（Tooltip） | `--z-tooltip` | 80 |

### 图标

- 通用图标只从 `components/ui/icons.tsx` 取：它把 Hugeicons 免费款（Stroke Rounded，MIT）包成按用途命名的组件（`CloseIcon`、`WarningIcon`、`SuccessIcon` 这类），一个用途一个名字（D13）。页面不直接引用图标库。
- 尺寸三档 12、14、16，写 `size-3`、`size-3.5`、`size-4`；描边用图标自带的 1.5，组件不接受 `strokeWidth`。按钮里的图标尺寸和颜色由按钮统一。
- 新增图标先看含义再看像不像：同一用途沿用 affectUI 的变体编号（折叠箭头 `ArrowDown01`、方向箭头 `ArrowLeft02`、对勾 `Tick02`），同名不同义的不用（`Compass01` 是绘图圆规，顾问用 `Compass`）。
- 状态不用图标库，用 `StatusGlyph`；加载转圈 `LoadingIcon` 与「工作中」同一个造型。
- 品牌图标原样使用，不着色，尺寸随界面字号缩放：`BrandIcon` 的 `size` 取 18、20（默认）、28、32 或 `fill`；`CliBrandIcon` 的 `xs`、`sm`、`md`、`lg` 依次是 12、14、16、20。

### 间距

- 以 4 为基准：4、8、12、16、24（D14）。2 和 6 只用在控件内部（图标与文字之间的 6）。控件高度由 `h-6/7/8` 定，不靠内边距撑出来。
- 页面内边距窄屏 16、640px 以上 20，块与块之间 16，表单字段之间 16。20 只做页面、面板的内边距和与它对齐的外边距；32、48 只做空状态这类大留白。
- 不写阶梯外的值，取相邻的一档：内边距 10、14 用 12，间距与外边距 10 用 8、14 用 12、20 用 16。
- 与图标、控件对齐的缩进不拿数值凑：复选框下的说明用 `Checkbox` 的 `description`，图标后的正文用两列网格。对齐窗口按钮、代码列宽、头像中心这类由几何关系算出的偏移，写成 `calc()` 并在代码里注明怎么算的。

## 焦点

- 按钮和其他点击控件用 `.focus-ring`：2px 外圈、间隔 2px，只在键盘操作时出现（`:focus-visible`）。
- 文字输入框、列表行、分段选项和步进器的加减键用 `.focus-ring-inset`：外圈压在边框上，只有一层。输入框一获得焦点就触发 `:focus-visible`（鼠标点进去也会），外扩的外圈会和边框叠成两层；托盘和步进器也没有留出外扩的空间。
- 只用这两个类。不写 `outline-none`、`outline-hidden`（含 `focus:` 前缀的版本）和它们加 `ring` 的组合：高对比度模式会清掉 ring，只有 outline 留得住。
- 兜底：`index.css` 的 base 层有一条零优先级的 `:where(:focus-visible)` 外框，给没写焦点样式的可聚焦元素（链接、`tabIndex` 容器）补上；它不代替 `.focus-ring`。
- 选中状态不用 outline 表达。

## 状态表达

| 状态 | 表达 | 不能用 |
| --- | --- | --- |
| 强调操作 | `Button variant="tinted"`：强调淡底、强调色字、淡描边 | 实心强调底 |
| 选中 | 中性：底色（`--bg-selected` 或浮起的托盘选项）、主文字色、字重 500 或对勾（D7）；具体写法见各组件 | 强调淡底（会和 `tinted` 混淆）、outline（会和焦点混淆） |
| 悬停 | `--bg-hover`，或 `secondary` 按钮的 `--bg-elevated` | 描边变色 |
| 焦点 | `.focus-ring` / `.focus-ring-inset` | 底色变化 |
| 禁用 | 原生 `disabled`，透明度 50% | 另一套禁用配色 |
| 错误 | `aria-invalid` 驱动的 danger 描边，加紧挨控件的一行 `--danger-fg` 说明；成块的出错说明用 `Notice tone="danger"` | 只靠颜色、不给文字 |
| 警告、阻塞、成功说明 | 中性文字，前面放带状态色的图标；成块的用 `Notice`、`Banner` | 整句状态色文字、淡色底框 |

**状态色只给图形**（D23）：成句的文字（警告、阻塞原因、成功说明、分区标题）和状态图形旁边的状态名都用中性文字色，状态色放在图标、`StatusGlyph`、`StatusDot` 或横幅的左侧色条上。可以带状态色的文字只有：

- `Badge` 里的短标签（淡底、描边、文字同色，是唯一用淡底框的地方）；
- 短数据：增删行数、SHA、计数、指标数值；
- 紧挨出错控件的一行出错说明；
- 破坏性操作：`Button variant="danger"`、`MenuItem tone="danger"`。

**业务状态用 `StatusGlyph`**：形状区分状态，颜色取 `-dot`。形状和色调只在 `utils/format.ts` 定一份，页面从 `taskStatusGlyph()`、`paneStatusGlyph()` 取，不自己拼属性：

| 状态 | 形状 | 色调 |
| --- | --- | --- |
| 任务：待分配 / 进行中 / 评审中 / 待合并 / 已完成 | 虚线圆环 / 淡底环加弧 / 半实心圆 / 圆环加对勾 / 圆环加实心点 | neutral / info / warn / ok / ok |
| 窗格：工作中 | 淡底环加弧，转圈（唯一会动的状态，D37） | ok |
| 窗格：等待输入 / 已阻塞 | 实心三角 / 实心圆加感叹号 | warn / danger |
| 窗格：空闲 / 已完成 / 已退出 | 空心圆环 / 圆环加实心点 / 圆环加横线 | neutral / ok / neutral |

连接中、巡检结果这类不是任务或窗格的状态用 `StatusDot`。

## 组件契约

组件都在 `src/components/ui/`（弹窗外壳、抽屉外壳与浮层栈在 `common/`）。页面只选属性，`className` 只用来摆放；所有 `size` 默认 `md`。组件输出 `data-*` 属性，测试按它们和角色、名称断言，不绑定 Tailwind 类名；`data-state` 统一取值：选中类 `checked` / `unchecked`（复选框另有 `indeterminate`），弹层类 `open` / `closed`，搜索框 `filled` / `empty`。

接受 `className` 的组件，根元素上页面可能要改的属性（显示方式、宽度与最小最大宽度、手形指针、过渡）写在 `index.css` 的组件层（`@layer components` 的 `.ui-*` 类），不写成工具类：页面传的 `hidden md:flex`、`w-auto` 属于工具层，排在组件层之后，总能覆盖它们；两边都是工具类时谁生效取决于 Tailwind 的排序，不由页面决定。高度这类由 `size` 决定的属性改用组件的属性。

### 按钮

所有动作按钮用 `button.tsx` 的 `Button`：

```tsx
<Button variant="tinted" size="lg" type="submit">创建并交给 Advisor</Button>
<Button variant="secondary" size="md" iconOnly aria-label={t('common.close')}><CloseIcon /></Button>
```

| `variant` | 外观 | 用于 |
| --- | --- | --- |
| `tinted` | 强调淡底、强调色字、淡描边 | 提交、创建，以及顶栏「+ 任务」这类全局入口；每处最多一个 |
| `secondary` | 卡片底，`--shadow-control` 描边 | 取消、工具栏和图标按钮、关闭键 |
| `danger` | danger 淡底与描边 | 删除、停止这类破坏性操作 |

| `size` | 高 | 字号 | 圆角 | 图标（带文字 / `iconOnly`） | 用于 |
| --- | --- | --- | --- | --- | --- |
| `sm` | 24 | 12（D3） | 6 | 12 / 14 | 行内、卡片、列表行里的紧凑操作 |
| `md` | 28 | 13 | 6 | 14 / 14 | 顶栏、工具栏、列表上方 |
| `lg` | 32 | 13 | 8 | 14 / 16 | 页面级操作、弹窗底部、空状态 |

- `className` 只放外边距、`ml-auto`、弹性与网格子项、宽度、显隐、过渡；不覆盖高度、内边距、圆角、字号、字重、颜色、描边和阴影（代码、哈希这类标签可以加 `font-mono-code`）。
- 只放图标时加 `iconOnly`（方形），必须有 `aria-label`。默认 `type="button"`；禁用用原生 `disabled`。
- 触屏（`pointer-coarse`）点击区放大到 44；不拿宽度代替触屏判断。
- 需要按钮外观的非 `button` 元素用 `buttonClass({ variant, size })`，只要外形时用 `buttonShapeClass`；`CopyButton` 内部就是 `Button`。
- 不是按钮的不用 `Button`：菜单项、页签、分段与单选选项、开关按钮、列表行、卡片、筛选胶囊、链接。

### 分段切换与页签

位置：`segmented-control.tsx` 的 `SegmentedControl<T>`。

- 属性：`value`、`onChange`、`options`、`kind`（`radio` 默认 / `tabs`）、`variant`（`tray` 默认 / `underline`）、`size`、`disabled`、`ref`（指向能用 Tab 进入的选项）。选项有 `value`、`label`、`icon`、`count`、`disabled`、`title`，页签另有 `id`、`controls`；顶栏页签的拖动排序、双击改名另接受拖放事件和 `onDoubleClick`。
- 托盘 `--bg-tray` 底、内边距 2、圆角 8；`md` 托盘 28、选项 24、12 号字，`lg` 托盘 32、选项 28、13 号字；选项圆角 6。
- 选中：浮起一块底色加 `--shadow-card` 与 0.5px 描边、主文字色；亮色主题 `--bg-surface`，暗色主题 `--bg-selected`（托盘比底色浅，`--bg-elevated` 会比托盘还暗）。未选中 `--text-muted`。`variant="underline"` 高 36，指示条用主文字色（D7）。
- 放不下时横向滚动，滚动条隐藏，竖向滚轮转成横向（D30）。触屏时选项放大到 44，托盘跟着长高。
- 键盘：只有当前项能用 Tab 进入；方向键、Home、End 移动并选中，循环，跳过禁用项。`kind="tabs"` 输出 `tablist` / `tab`，面板由调用方加 `role="tabpanel"`。焦点 `.focus-ring-inset`。

### 开关按钮

位置：`toggle-button.tsx` 的 `ToggleButton`。自动换行、全部展开这类单个开关：外形同 `Button secondary`，`pressed` 时输出 `aria-pressed="true"`，用 `--bg-selected` 底和主文字色；未按下文字 `--text-secondary`。高对比度模式下按下态改用系统选中色。`size`、`iconOnly` 同 Button。

### 文本输入

位置：`input.tsx` 的 `Input`、`Textarea`，另导出 `inputClass()`、`textareaClass()`。

- `md` 高 28、圆角 6、左右 10；`lg` 高 32、圆角 8、左右 12。表单与设置页用 `lg`。13/20，底色 `--bg-surface`（D8），描边 `--shadow-control`，占位 `--text-faint`。
- 焦点 `.focus-ring-inset`；`aria-invalid` 时叠一圈 `--danger-border`。
- `leading`、`trailing`：框内两端的图标或文字（单位、键帽），内边距按实际宽度让开。
- `Textarea` 默认 3 行，只能纵向拉伸。`variant="inline"`：无框的就地编辑（任务抽屉里的标题和结论）。

### 搜索框

位置：`input.tsx` 的 `SearchInput`。基于 Input：左侧 14 的放大镜；有内容时出现清除键（`Button secondary sm iconOnly`）。点清除键或按 Esc 清空并回焦，已空时 Esc 交给外层浮层；`escapeBehavior="propagate"` 时 Esc 直接交给外层。`trailing` 只在内容为空时显示（放键帽提示）。`variant="popover"` 是弹层顶部的无框款，高 36、下边一条分隔线。

### 查找命中

位置：`highlight-match.tsx` 的 `HighlightMatch`，另导出 `matchRanges()`。列表按查找词过滤后，把每条结果里命中的部分标出来（命令面板、Git 工作台的查找提交）。

- 外观：命中处加粗（600）、主文字色，透明底，没有内边距，输入时文字不挤动。不用强调色（强调色只给操作、链接和焦点），不加底色（中性底色就是 `--bg-selected`，和选中分不开）（D40）。
- 和状态区分：选中、悬停是整行底色，焦点是强调色外框，链接是强调色文字；命中只改字形，叠在哪种行底上都看得见。
- 查找结果里的文字固定用常规字重（400），不随选中加粗（列表行选中默认 500，D7）：选中靠整行底色表达，命中 600 在选中行里也分得出来，键盘上下移动时文字也不跳动。本来就加粗的标题不标命中。
- 匹配：查找词按空白拆成词，不分大小写，每个词的每一处都标，长词优先，重叠和相邻的合并。
- 页面不手写 `<mark>`，由守护测试拦下。

### 下拉选择

位置：`listbox.tsx` 的 `Select<T>`，另导出 `ListboxOption`、`listboxPopupClass`、`selectTriggerClass()`、`useListboxNavigation`。

- 触发键与 Input 同高、同圆角，行尾 14 的下箭头；只读的 `role="combobox"`，焦点留在触发键上，用 `aria-activedescendant` 指向高亮项。`leading` 放值前面的图标。
- 弹层与触发键同宽，最高 320；选项 `value`、`label`、`description`、`disabled`，高 28（触屏 44），高亮 `--bg-hover`，当前值行尾打对勾。
- 键盘：↑↓、Home、End、Enter、Esc、首字母跳转，关闭后回焦。
- 组合式选择器（字体、CLI、模型）用 `useListboxNavigation`：`editable` 时字母、空格照常输入，Home、End 留给光标；`openWhenEmpty` 让列表为空时 ↓ 也能打开；`keywords` 另给可比对的文字；带修饰键的 Enter 和空格留给外层。放进 `Field` 时用 `useFieldControl` 接上字段。
- 页面不用原生 `select`（D9）。

### 开关、复选与单选

- `Switch`：`md` 20×36 用于设置页，`sm` 16×28 用于工具栏（D10）。打开时轨道用主文字色，关闭时 `--border-strong`，不用强调色；触屏点击区 44。
- `Checkbox`、`Radio`：原生元素，14 见方，`accent-color: var(--accent)`；`children` 作为文字包在 label 里，间距 8；`Checkbox` 支持 `indeterminate`。`description` 放在文字下方 4，12/16 `--text-muted`，经 `aria-describedby` 读出。
- `RadioGroup`：`role="radiogroup"`，横排、放不下时换行（横向 16、行距 8）。放在 `Field` 里时由字段标签命名，否则给 `aria-label`。

### 字段

位置：`field.tsx` 的 `Field`。

- 属性：`label`、`labelAction`（标签行右端的小操作）、`description`、`error`、`layout`（`column` 默认 / `row`）、`stackBelow`（`row` 布局下窄于它时改上下排：`26rem` 默认，可选 `34rem`、`40rem`、`46rem`）。
- 标签 13/20、字重 500、主文字色（D15），与控件间距 6；说明 12/16 `--text-muted`，在控件下方 4；错误 12/16 `--danger-fg`，出现时顶替说明并被读屏播报。没有可选的控件时可以只有标签和说明。
- 同一个表单里的 Input、Select、Button 用同一档，同一行的控件同高。一排没有可见标签的控件要么都带前置图标，要么都不带。
- 经 context 把 `id`、`aria-describedby`、`aria-invalid` 交给控件（`useFieldControl`）；不能被 `<label for>` 关联的控件改写 `aria-labelledby`。弹层经 `popupPortal` 挂出去时包一层 `FieldBoundary`，截断关联。

### 折叠行

位置：`disclosure.tsx` 的 `Disclosure`。表单、弹窗里收起次要选项的那一行（「更多选项」「高级」）。

- 属性：`open`、`onOpenChange`、`label`、`count`（改过几项）、`summary`（收起时右侧的摘要）、`divided`。
- 文字 12/16、字重 500、`--text-secondary`，贴内容边线；箭头 14 在文字和计数后面，展开转 180°；悬停底色向两侧外扩 6。摘要只在收起时显示：没有改动时写有哪些选项，有改动时写改了什么。
- `divided` 时上方一条分隔线，上下各 16；面板在按钮下方 16，只在展开时渲染。按钮输出 `aria-expanded` / `aria-controls`，触屏高 44。
- 树、导航分组、卡片标题行、按钮里的展开箭头不是折叠行（D33）。

### 步进器与数值

位置：`stepper.tsx` 的 `Stepper`、`NumberInput`。`Stepper` 高 32、圆角 8，两侧按钮 32 见方，数值放在 `<output>` 里、变化时播报，用于 1 到 10 这类小范围。`NumberInput` 是 Input 加 `tabular-nums` 和 `unit` 后缀，隐藏系统的上下箭头（D16），单位经 `aria-describedby` 读出。

### 菜单

位置：`menu.tsx` 的 `Menu`、`MenuItem`、`MenuRadioItem`、`MenuGroup`、`MenuSeparator`、`MenuLabel`。

- `Menu({ trigger, align, minWidth, maxHeight, open, onOpenChange })`：`trigger` 是渲染函数；要从外部关菜单时传受控的 `open`。
- `MenuItem`：`icon`、`tone="danger"`、`description`、`shortcut`（传 `shortcuts.ts` 格式化好的文字，同时写 `aria-keyshortcuts`）。`MenuRadioItem`：`checked`、`icon`、`description`。`MenuGroup` 带名称分组，组之间自带分隔线。
- 圆角 8、`--shadow-pop`、内边距 4，宽 160 到 320；项高 28（触屏 44）、圆角 6、左右 8、13/20，图标 14。
- 键盘打开时焦点落在第一项（按 ↑ 打开落在最后一项）；选择型菜单（第一项就是单选项，如主题、排序）落在当前选中的那一项。指针打开时落在菜单本身。高亮跟着焦点走，悬停也移焦点。方向键循环、Home、End、首字母跳转；Esc、Tab 关闭并回到触发键，焦点移到外部时关闭。

**浮层定位与叠放**：菜单、气泡、下拉共用 `popup-layer.ts` 的 `usePopupLayer`（`fit` 取 `content` 或 `anchor`；跟随触发键尺寸，触发键滚出视口时关闭；在 `aria-modal` 容器里时挂进那个容器，否则挂到 body，一律经 `popupPortal`）。叠在上面的非阻塞浮层算在弹层之内，气泡里再开菜单不会把气泡关掉；阻塞浮层（设置浮层、弹窗、确认弹窗）入栈时，下面开着的非阻塞弹层一律关掉，不还焦点。

### 弹窗

位置：`dialog.tsx` 的 `Dialog`、`DialogHeader`、`DialogBody`、`DialogFooter`，基于 `common/ModalShell.tsx`。

- `size`：`sm` 448、`md` 576（默认）、`lg` 672（D17）；最高 `min(90dvh, 100dvh - 2rem)`；圆角 12；`--shadow-pop`；层级 `--z-overlay`。
- `DialogHeader`：标题 h2、14/20、字重 600，左右 20、上下 14；`icon`、`description`；右上角关闭键 `Button secondary md iconOnly`（`showClose={false}` 时不显示），`closeRef`、`closeTestId`。
- `DialogBody`：左右 20、上下 16，内容在框内滚动。`DialogFooter`：上分隔线，左右 20、上下 12；按钮 `lg`，取消在前、强调操作在后；`hint` 放和这次提交有关的选项或状态。底部不放「Esc 关闭」提示。
- 弹窗和表单里不用描边框套分组，分组用 `Field` 或 `Disclosure divided`；`fieldset` 只用来整组禁用，不带描边。
- ModalShell 管焦点进入（优先 `initialFocusRef`）、Esc 和点遮罩关闭（可被 `closeDisabled`、`onBeforeClose` 拦下）、关闭后回焦。

### 抽屉

位置：`common/DrawerShell.tsx`，另有 `DrawerHeader`。

- `size`：`sm` 360、`md` 480（默认）、`lg` 680；窄于 640 时占满宽度，宽屏最多 92vw；遮罩 `--scrim`；层级 `--z-drawer-bottom`。
- **调宽**：右侧的业务抽屉都可拖拽调宽，不做加宽 / 收窄键，也不随页签自动变宽。面板用 `ui/resize-handle.tsx` 的 `useResizableWidth({ storageKey, edge, defaultWidth, maxViewportRatio })` 持有宽度，传给 `DrawerShell` 的 `resize`；把手 `ResizeHandle` 贴在面板内侧那条边上（7 宽热区、2 宽的线，悬停 `--accent-fg` 45%，拖动和聚焦时 `--accent`）。拖动、方向键每次 24、Home / End 到最窄 / 最宽、双击回默认，松手存进 localStorage。最窄 360，最宽：盖在页面上的抽屉视口 92%（`DRAWER_MAX_VIEWPORT_RATIO`），停靠在工作台旁的面板 65%。同一个面板的停靠和抽屉两种形态共用一个宽度偏好，各自按当前视口夹住。
- `DrawerHeader`：最矮 48、左右 20、下分隔线；`children` 是标题，可以换行；`meta` 放标题下一行的编号、状态（12/16 `--text-muted`）；`actions` 在关闭键左边；`onClosePointerDown` 让失焦自动保存先别提交。正文里另有可见标题时（任务详情的概览可直接改标题）写 `hideTitle`：标题只给读屏，各页签的头部都不显示，meta 行与操作区垂直居中。
- `blocking`：模态抽屉（`role="dialog" aria-modal="true"`）；默认非模态（`role="region"`）。`dirty`：有未保存修改，输出 `data-dirty`。`companion`：工作台的伴随面板（变更、文件），宽屏停靠、窄屏才盖上去；它不挡全局入口，检视抽屉（任务详情）挡。放行与否只由 `App.tsx` 的 `isGlobalEntryBlocked` 判断。
- 进出场由 `DrawerShell` 统一做（见[动效](#动效)），页面不自己写。覆盖在页面上的抽屉一律走 `DrawerShell`。

### 确认弹窗

位置：`layout/ConfirmDialog.tsx`。`role="alertdialog"`，打开后焦点落在取消键；Esc 关闭，点遮罩不关闭；没有右上角关闭键（D20）；层级 `--z-confirm`。默认确认键 `tinted`，危险款写 `destructive`，确认键 `danger`、标题前带警示图标。出错时在主体里放 `Notice tone="danger"`。`stopKeyPropagation` 阻止键盘事件冒泡到全局快捷键；全局入口的守卫用共用的 `BLOCKING_MODAL_SELECTOR`。

### 气泡弹层

位置：`popover.tsx` 的 `Popover`，`children` 可以写成 `(close) => …`。`trigger` 或 `anchorRef`（多个触发键共用、或由 store 打开时，开关由调用方受控）；`header`（固定的标题栏加关闭键）；`padding`（`md` 四周 12 / `none`）；`returnFocus`。非模态 `role="dialog"`，打开后焦点进入第一个控件，在首尾再按 Tab 会关闭并回到触发键；Esc 与点外部关闭。宽 240 到 360，最高 480，圆角 8、`--shadow-pop`。选项列表不用气泡拼，用菜单或下拉。

### 提示

位置：`tooltip.tsx` 的 `Tooltip({ content, children, side })`。悬停 500ms 后出现，键盘聚焦立即出现；指针离开后留 100ms；同一时间只显示一个；第一下 Esc 只收起提示；触屏不弹出。12/16、圆角 6、内边距 8/4、最宽 240，反色底；`aria-describedby` 关联到触发元素。图标按钮的说明与 `aria-label` 一致，关键信息不能只放在提示里（D21）。

### Toast

位置：`layout/ToastContainer.tsx`，由 store 的 `pushToast` 推送。右上（D22），宽 320、圆角 8、`--shadow-pop`；最多 3 条，4 秒内同样的提示去重；图标取 `-fg`，标题 13/20 字重 500，说明 12/16。info、success、warning 用 `role="status"`、4 秒后消失；错误用 `role="alert"`、不自动消失、排在上面。悬停或聚焦任意一条时全部暂停计时。`action` 放一个 `Button secondary sm`。

### 行内提示与横幅

位置：`notice.tsx` 的 `Notice`、`Banner`。

- `tone`：`neutral`、`info`、`warn`、`danger`、`ok`；另有 `title`、`action`、`icon`（`null` 不显示）。`live`：默认 `danger` 用 `role="alert"`，其余 `status`；页面一打开就常驻的内容传 `off`。播报区只有图标和文字，`action` 在它外面。
- `Notice`：中性卡片（D23），`--bg-elevated` 底、`--border-subtle` 描边，五种 tone 一样；只有 14 的图标带 `-fg`，标题主文字色、字重 500，说明 `--text-secondary`；圆角 8、左右 12、上下 8，12/16。放 `Button sm` 时用 `-my-1` 抵消。
- `Banner`：通栏，左侧 3px 色条取 `-dot`（neutral 用 `--border-strong`），`--bg-surface` 底、主文字色；图标 16 取 `-fg`；标题 12/16 字重 600。

### 卡片

位置：`card.tsx` 的 `Card`；整张卡可点时在 `button` 或 `a` 上用 `cardClass()`。

- 圆角 12（D6），外框是 0.5px `--border-default` 发丝环加 `--shadow-card`（D5），不占布局；内边距 16（`density="compact"` 12）。
- `padding="none"`：内容贴边按圆角裁切。`divided`：直接子元素之间画 0.5px 分隔线；设置页这类行列表写 `Card padding="none" divided`，卡里不带外框的分组用 `dividedClass`。卡里不再套带框的卡。
- `interactive`：悬停环加深到 `--border-strong`、阴影换 `--shadow-card-hover`，不上移（D24）。`selected`：1px `--border-strong` 环加 `--bg-selected` 底，`selectedIndicator` 时右上角对勾；语义由 `aria-pressed`、`aria-checked` 给。
- `tone`：顶部 2px 状态条，只给需要整组带状态的卡（设置里自动批准这类）。
- `attention`：顶部 1.5px 强调色光带、两端淡出，只表示「这张卡在等你处理」，只给看板任务卡（巡检发现待分拣、窗格在等输入或被阻塞，见[看板交互](board-interaction.md#卡片)）；和 `tone` 不同时用（D41）。

### 列表行与树

位置：`list-row.tsx` 的 `ListRow`、`TreeItem`，另导出 `listRowClass()`。`ListRow` 高 36（`density="compact"` 28），左右 8，圆角 6，触屏 44；未选中 `--text-secondary`，悬停 `--bg-hover` 加主文字色，选中 `--bg-selected`、主文字色、字重 500（D7）；焦点 `.focus-ring-inset`。role 为 option、treeitem、row、gridcell、tab 时用 `aria-selected`，其余用 `aria-current`。`TreeItem` 加 `level`（每层缩进 12）与 `expanded`，放在 `role="tree"` 里，键盘用 `useTreeNavigation`；自定义行用 `treeIndent(level)` 取同样的缩进。

### 徽标与胶囊

位置：`badge.tsx` 的 `Badge`、`CountBadge`、`StatusDot`，`status-glyph.tsx` 的 `StatusGlyph`。

- `Badge`：`tone` 取 `neutral`、`accent`、`ok`、`warn`、`danger`、`info`；高 20、12/16、左右 6、圆角 4。可点的胶囊写 `as="button"`。代码、路径这类短标签加 `font-mono-code`（`CodeChip`）。
- `Badge lane`：提交图的引用徽标（分支、标签）跟随所在泳道的颜色，和 `tone` 二选一：淡底 10%、描边 30%，文字朝主文字色混一半；输出 `data-lane`（0 … 5），不输出 `data-tone`。只给提交图用（D38）。
- `CountBadge`：`count`、`max`（超出显示「99+」）、`tone`；高 16、11 号字、全圆角，只放数字。详情面板的节计数用纯数字，不用它（见[详情面板](#详情面板)）。
- `StatusGlyph`：14 的画布、描边 1.6，圆环直径约是边长的 0.83；按旁边文字的大写字母高度选尺寸，让圆环和大写字母等高：`md` 13 给看板列头和卡片眉行，`sm` 11 给列表行、页签、菜单和徽标，`xs` 9 给头像角标。尺寸写在行内样式上，统一改 svg 尺寸的容器盖不掉。`spin` 只给 `running`；不给 `label` 时对读屏隐藏，图形单独表达状态（旁边没有写出状态名）时要给，如看板卡片眉行。
- `StatusDot`：6 见方，`tone` 另有 `neutral`（`--text-faint`）；`pulse` 只给连接中这类不是任务或窗格的状态。
- 运行时长用 `common/RuntimeDuration`：从 `0s` 起每秒走字（`42s` → `3m 07s` → `1h 05m` → `2d 3h`），等宽数字；全应用共用一个 1s 计时器，只有带起始时间的实例订阅，页面隐藏时跳过刷新，没有订阅时停掉。时长每秒在变，所在行的读屏名称和悬停提示不写时长，读屏经 `aria-describedby` 读它。

### 空状态

位置：`empty-state.tsx` 的 `EmptyState({ kind, icon, title, description, action })`。无框，上下 32；20 的图标放在 32 的 `--bg-elevated` 圆底里（失败类的图标用 `--danger-fg`）；标题 14/20 字重 500，说明 12/16 `--text-secondary`、最宽 32em；操作用 `Button secondary md`。`kind` 取 `empty`（给创建入口）、`no-results`（给清除筛选）、`error`（给重试和原因）。

### 加载

- `Spinner({ size, label, decorative })`：`role="status"`，读屏文字默认「正在加载…」；尺寸 12、14（默认）、16。旁边已有可见文字时写 `decorative`。按钮里加载中的图标一律是 `LoadingIcon` 加 `animate-spin`，不让操作图标自己转。
- 骨架（D25）：`Skeleton({ width, height, radius })` 与 `SkeletonGroup({ label })`。骨架照真实内容的版式画，加载完替换时版面不跳；整组 150ms 后才淡入（300ms），150ms 内加载完的看不到；所有骨架同步扫光。

### 键帽

位置：`kbd.tsx` 的 `Kbd`。等宽 11/16，高 18、单个字符时见方，圆角 4；`--border-default` 描边、`--bg-elevated` 底、`--text-muted` 字。文字由调用方传入 `shortcuts.ts` 格式化好的快捷键；只是重复旁边已读出的信息时加 `aria-hidden`。菜单项的快捷键用 `MenuItem shortcut`。

### 详情面板

位置：`detail.tsx` 的 `DetailSection`、`PropertyList` / `Property`、`DetailRows` / `DetailRow`、`StepList` / `Step`、`ExpandableText`，另导出 `detailRevealClass`。任务详情抽屉的概览、变更与合并、动态记录三个页签都用这一套，照 affectUI 的详情面板（D39）。

- **节**（`DetailSection`）：小标题 `SectionLabel` 12/16，计数用纯数字跟在后面（同页签上的计数，不用 `CountBadge`），节的操作放在标题行右侧；标题到内容 8。节与节之间 24（外层 `gap-6`），不画分隔线、不套卡片。
- **属性表**（`PropertyList` + `Property`）：左 76 的标签（次要色）、右边值，13/20，行距 10；值前一个 14 的图标。复制这类附属操作写 `detailRevealClass`：悬停或键盘聚焦这一行时出现，触屏常显。
- **列表行**（`DetailRow`）：16 的图标列、一行标题（下面可以跟一行说明和正文）、右侧附加信息（时间、SHA 或一个 sm 按钮）。评审记录、校验步骤、合并检查都是它。
- **只给需要处理的上色**：红色表示挡住或失败，黄色表示提醒；通过的、只是说明情况的用中性色（`--text-muted` 的对勾、`--text-faint` 的说明图标）。一组里按挡住、提醒、其余排序，一屏里最多红黄两种状态色。
- **步骤列表**（`StepList` + `Step`）：动态记录用，5px 圆点加 1px 细线，最新一条圆点用主文字色；第二行写谁做的、对应提交、投递状态，正文放下面。按天分组时组标题用 `SectionLabel`。
- **长文本**（`ExpandableText`）：默认收起到 3 行，放不下时给「展开全文」，展开后能收起；不截掉内容。
- 有边界的只有底部操作条（上分隔线）、输入框，以及需要和下面滚动内容分开的固定区（变更页的摘要与合并检查）。

### 代码、差异与终端

- 代码区与差异统一 12/20 等宽，行号 11 号；增删行取 `--diff-*` 令牌；背景见 D26。`UnifiedDiffViewer` 的自动换行开关是 `ToggleButton`。
- 终端字号默认跟随界面字号，行高与配色由设置和 `presets.ts` 管。

### 页头与分组标题

位置：`page-header.tsx` 的 `PageHeader({ title, subtitle, actions })`、`SectionLabel({ as })`。`PageHeader` 标题 h1、16/24、字重 600，副标题 12/16 `--text-secondary`，操作用 `lg` 按钮；外层是 `div`，不做 banner 地标。`SectionLabel` 默认 h2，12/16、字重 500、`--text-secondary`，不用全大写。设置页的分组标题 14/20、字重 500、主文字色，取 `settings/settingsStyles.ts`（D31）。

### 例外

下面这些有意不按通用契约写，代码注释里写了原因：

- **命令面板**用 `ModalShell` 自己排面板：贴在视口上方 10% 处，输入时结果向下长，顶部不跳；没有标题栏。
- **软件更新的进度条**用 `--accent`：表示用户刚发起的下载在推进，不是选中，也不是状态。
- **HTML 预览**的 iframe 写死白底，按原文件渲染。
- **主题缩略图**用像素值画按比例缩小的示意，不走字阶和间距阶梯。
- **提交图的泳道色**用颜色区分历史线，是「颜色不用来分类」的唯一例外，只在提交图里用（见[颜色](#颜色)、D38）。

## 页面规则

### 操作入口

- 一个操作在一个界面里只有一个入口、一个名字（新建任务里「只存进待分配、不派发」只有底栏的「仅入队」）。
- 单选和下拉只回答一个问题：派发路由只选派给谁，不把「做不做」混进「给谁」。

### 窄屏与触屏

- 窄于 768（48rem）时侧栏变成抽屉。
- 触屏只用 `pointer-coarse:` 前缀，点击区 44；不拿宽度代替触屏判断。
- 容器查询的断点用 26、34、40、46rem 四档，和 `Field` 的 `stackBelow` 一致。

### 三端差异

- 窗口装饰的留位（macOS 红绿灯、Windows 标题栏覆盖区）只在 `windowChrome.ts` 定义，由 TS 注入 CSS 变量。
- 快捷键文案只经 `shortcuts.ts` 的格式化函数输出：macOS 写 `⌘K`，其他平台写 `Ctrl+K`。
- 拖拽区类名不带平台名。
- 改窗口装饰、侧栏、顶栏、快捷键、终端渲染时，测试覆盖 `linux`、`darwin`、`win32`。

## 文案

- 中英双语都改，键由类型保证对齐（见 [AGENTS.md](../AGENTS.md)）。
- 中文：中文与西文、数字之间加空格；全角标点；称「你」；不用感叹号；直接说能力、范围和后果。省略号用「…」，进行中写「正在…」。
- 英文按钮用 Sentence case（D29）。
- 说明文字：同一件事只说一次，标签、占位、说明不重复；占位写示例和默认行为；说明只写会影响结果又不明显的信息；整组都是可选项时不逐项标「(可选)」；关键信息不只放在悬停提示里。

## 验收

1. **测试**：完整验证 `pnpm typecheck && pnpm test && pnpm build` 通过；断言按角色、名称和 `data-*` 写，不绑定 Tailwind 类名。
2. **守护测试**（`test/design-system.test.ts`）拦下：页面手写的按钮配方和对 `Button` 外观的覆盖；去掉焦点外框；超过 20 的数字 z 值；Tailwind 色板的状态色；任意值字号（`text-[…]`）；页面直接写的 `--git-lane-*`；原生 `select`；页面手写的 `<mark>`；`lucide-react` 和 `ui/icons.tsx` 之外的 `@hugeicons` 导入；列举的阶梯外间距；手写折叠行；带描边的 `fieldset`；页面传给登记组件根元素的同属性无前缀类。
3. **人工检查**：守护测试拦不住的靠人看。同值的 Tailwind 字号预设、`2`、`6` 用在哪、状态色是否只给了图形、任意值的偏移。在规范页切换亮暗主题和最小、最大两档界面字号，检查改过的组件。
4. **页面截图**：改动前后各截一套，亮暗各一张，交用户验收；截图和过程材料不提交。浏览器检查一律起隔离的临时 daemon（`port: 0`、`dbPath: ':memory:'`、临时 `dataDir`），不碰本机 `127.0.0.1:24042`。

## 决定

已拍板的取舍，一行理由。要改先在这里改，再改组件。

| 编号 | 事项 | 决定 | 理由 |
| --- | --- | --- | --- |
| D1 | 默认界面字号 | 13 | 与控件字号一致（AffectUI 也是 13） |
| D4 | 三档次要文字色拉开到 AffectUI 的 62%、45% | 不拉开 | 45% 的 faint 在 11 套主题上都不到 4.5:1，62% 的 muted 在两套 Everforest 上也不到 |
| D5 | 卡片外框 | 0.5px 发丝环加轻阴影 | 设置页改版的做法，卡片和行列表统一成一种 |
| D6 | 卡片圆角 | 12 | 与弹窗、设置卡片一致 |
| D7 | 选中态；下划线页签的指示条 | 中性；主文字色 | 强调淡底会和 `tinted` 混淆 |
| D8 | 输入框底色 | `--bg-surface` | 与 `secondary` 按钮、设置页一致 |
| D9 | 原生 `select` | 全部换成 `Select` | 原生菜单由系统绘制，三端外观不同 |
| D10 | 开关尺寸；打开态颜色 | 两档；主文字色 | 设置页用标准档、工具栏用紧凑档；强调色只给强调操作 |
| D11 | 缓动曲线 | `(0.22, 1, 0.36, 1)` | ULegal 的曲线 |
| D12 | 层级数值 | 见[层级](#层级) | 按建议实现，可改 |
| D13 | 图标库 | Hugeicons 免费款，描边 1.5 | 与 affectUI 一致；lucide 的 110 个图标合并重复后是 102 个 |
| D14 | 间距阶梯 | 4、8、12、16、24 | 卡片内边距由 14 改为 16 |
| D15 | 字段标签 | 13/20 主文字色 | 按建议实现，可改 |
| D16 | 数值输入的上下箭头 | 隐藏，用步进器 | 三端一致 |
| D17 | 弹窗 512 宽度档 | 去掉 | 按建议实现，可改 |
| D18 | 状态色随主题取值 | 先固定 | 令牌建好后再按主题看对比度 |
| D19 | 优先级配色、类别色 | 中性，类别色去掉 | 颜色只表达状态 |
| D20 | 确认弹窗右上角关闭键 | 去掉 | 取消键已经承担关闭（ULegal 做法） |
| D21 | 原生 `title` | 换成自建 `Tooltip` | 按建议实现，页面迁移见走查待排期 |
| D22 | Toast 位置 | 右上 | 保持现状 |
| D23 | 行内提示风格 | 中性卡片、只给图标着色 | 淡色底框的整块琥珀色比卡片里所有内容都重；推广成「状态色只给图形」 |
| D24 | 可点卡片悬停上移 | 不移，只换描边和阴影 | 与 affectUI 一致 |
| D25 | 骨架屏 | 引入，先用在看板 | 切换工作区时版面不跳 |
| D26 | 代码区背景 | `--bg-app`（未实现，现在是 `--bg-surface`） | 按建议，实现见走查待排期 |
| D29 | 英文按钮大小写 | Sentence case | 按建议实现 |
| D30 | 顶栏页签放不下 | 隐藏滚动条，滚轮横滚 | 28 高的托盘放不下滚动条 |
| D31 | 设置页分组标题 | 14/20 主文字色 | 比行名称大一档 |
| D36 | 看板编排时长 | 另设一档：停留 900、滑行 560、上浮 420 | 常规 100–320ms 看不清状态变化；只用于看板 |
| D37 | 需要人处理的状态是否闪烁 | 不闪，只有工作中会动 | 动就表示在跑；与 affectUI 一致 |
| D38 | 提交图用颜色区分泳道 | 多色泳道，6 色循环，只用在提交图 | Git 工作台照 Tern 的做法：几条历史线交错时，单色看不出哪个节点属于哪条线；泳道色标识的是线，不是状态，所以和状态色分开成一组令牌 |
| D39 | 详情面板版式 | 照 affectUI：节、属性表、列表行、步骤列表 | 任务详情的三个页签原来各用一套（分隔线、带框卡片与胶囊、竖线时间轴），合成一套；节计数用纯数字，动态按天分组，「导出 PR」是底栏的独立入口、不是合并方式，「其他流程操作」收进下拉菜单（标题下只留阶段主操作一个按钮） |
| D40 | 查找命中的标记 | 中性：加粗、主文字色，不加底色 | 原来命令面板用强调淡底，违背「强调色只给操作、链接和焦点」；中性底色就是 `--bg-selected`，和选中分不开；下划线和下划线页签的指示条撞在一起。字重不表达任何状态，所以用它 |
| D41 | 看板卡片「在等你」的标记 | 顶部 1.5px 强调色光带、两端淡出，不动；只给巡检发现待分拣、窗格在等输入或被阻塞的卡 | 用户从四套卡片方案里选了「需要你才亮顶条」，再比了四种颜色：琥珀和评审中的状态色、等待输入的三角同色；按原因着色仍撞琥珀；主文字色像选中页签的指示条。强调色不和任何状态撞色，意思只有一个「轮到你」，轻重交给卡上的图形。粗细与动效又比了五种（2px 实色、1px 细浅、渐隐光带、呼吸、进来时亮一次），用户选了渐隐光带：轻，几张卡同时在等你时不吵；不加呼吸，守住「只有工作中会动」（D37），affectUI 的「在等你」也不动 |

另外几条没有编号的取舍：按钮只留 `tinted`、`secondary`、`danger`（用户定：强调只用浅色调，去掉实心 `primary` 和透明 `ghost`）；右侧抽屉统一拖拽调宽（原来三种宽度规则并存，窗口一缩宽度就跳）；不引入 AffectUI 源码和 Radix、不去掉 Tailwind（11 套主题建立在 Tailwind 加 CSS 变量上，重写代价大）。

## 待定

| 编号 | 事项 | 选项 | 现状与建议 |
| --- | --- | --- | --- |
| D2 | 界面字体 | Geist / 系统字体栈 | 先保留 Geist，按 1x、2x 实测中英混排的偏移后再定 |
| D3 | `sm` 按钮字号 | 12 / 13 | 现按 12 实现；12 号汉字在 24 高的框里会上下差 1px，待复量 |
| D27 | 设置页限宽 760；看板、面板补页头 | — | 由设置页改版一起定 |
| D28 | iOS 安全区与输入框 16 号字 | 做 / 不做 | 建议做 |
| D32 | 弹窗里的凹陷列表 | 保留 / 改成 `Card padding="none" divided` | 建议改，弹窗里不再有第三种列表外框 |
| D33 | 不是折叠行的展开箭头（设置页「高级」「诊断」标题行、Loopback 说明、设置导航工具分组、适配器隐藏分组、侧栏工作区树、「更换团队」按钮） | 箭头在后、转 180° / 树和导航保留箭头在前、转 90° | 建议卡片标题行和按钮同折叠行，树和导航保留箭头在前 |
| D34 | 列表行里就地编辑的控件尺寸 | `md` / `lg` | 建议 `md`（批量清单已按此实现） |
| D35 | 弹窗主体的块间距 | `DialogBody` 的 12 / 16 | 建议 16，和字段间距一致，会改到所有弹窗 |
