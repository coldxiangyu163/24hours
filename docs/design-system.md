# 设计规范与界面组件

[English README](../README.md) · [简体中文 README](../README.zh-CN.md) · [Architecture Notes](architecture-notes.md) · [工作台体验走查](ux-walkthrough.md)

本文管渲染层（`packages/renderer`，桌面版与 Web 版共用）的外观规则、组件归属和设计流程。数值参照 ULegal 工作台设计规范和 AffectUI 的 clean 款，只取规则和数值，不引入它们的源码。样式仍用 Tailwind v4 加主题变量；页面只组合本文的组件，不手写共用控件的样式。

本文描述的组件都已建好，页面已迁到组件上，回退的写法由守护测试拦下；仍按旧方式实现的少数地方列在[落地状态](#落地状态)。还没拍板的数值写成「待定 Dn」，选项和建议集中在[待定](#待定)，按建议实现的可以改，改时只动组件一处。

## 查看

- **组件规范页**：在 `packages/renderer` 运行 `pnpm dev`，打开 `http://localhost:5173/design/`。顶部可以切换 11 套主题和界面字号；样本都是 `src/components/ui/` 里的正式组件，悬停、按下、焦点、禁用都是真实交互；高度、字号、圆角由浏览器按计算样式读出，不手抄。
- 入口在 `packages/renderer/design/index.html`，源码在 `src/design/`。只在开发服务器里能打开；构建只打包根目录的 `index.html`，规范页不进产物。

## 设计流程

1. **看现状**：在规范页找到要改的组件；要看页面状态时，用隔离的临时 daemon 打开真实页面，不碰本机正在运行的 24hours。
2. **比较方案**：需要用户在几种做法里选时，写一次性的 HTML 样稿，只用本文的令牌和数值，截图给用户选。样稿不提交，选定后删除。
3. **落地**：先令牌，再组件，最后页面。新的可复用写法先加进 `src/components/ui/`，并在规范页补样本；一个组件建好后，同一次改动里把页面上的旧写法迁完，不留两套。
4. **记录**：外观规则写进本文，决定的来由写进[来由](#来由)，还没排期的改进写进[工作台体验走查](ux-walkthrough.md#待排期改进)。
5. **验收**：按[验收](#验收)执行。

## 原则

1. **冷静的工作台**：信息效率优先，克制、可信。不做装饰渐变、彩色光晕和营销式大标题。
2. **一处只有一个强调操作**：每个页面、弹窗或卡片最多一个 `tinted` 按钮；其余操作用 `secondary`。全应用没有实心强调色按钮。
3. **颜色有角色**：主题强调色只用于强调操作、链接和焦点；状态色（ok、warn、danger、info）只表达真实状态，不用来分类或装饰。
4. **强调、选中、焦点长得不一样**：强调是动作（`tinted`），选中是中性的底色、字重或对勾，焦点是只在键盘操作时出现的外框。三者不能共用一套外观，见[状态表达](#状态表达)。
5. **三端一致**：Linux、macOS、Windows 的组件外观和尺寸相同，系统差异只放在平台模块里，见[三端差异](#三端差异)。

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
| 守护 | `test/design-system.test.ts` | 扫描 `src/`，拦下页面手写的按钮配方、对 `Button` 外观的覆盖、和组件根元素同属性的摆放类、去掉焦点外框、全局层的数字 z 值、Tailwind 调色板状态色、任意字号和原生 `select` |

不为局部的视觉差异另写一个控件，先改共享组件。

## 令牌

### 颜色

| 族 | 令牌 | 用途 |
| --- | --- | --- |
| 表面 | `--bg-app` · `--bg-rail` · `--bg-surface` · `--bg-elevated` · `--bg-hover` · `--bg-terminal` | 页面底 · 侧栏与顶栏 · 卡片、弹窗、`secondary` 按钮底 · 卡内静态底 · 悬停底 · 终端底 |
| 托盘 | `--bg-tray` | 分段切换的托盘底：主文字色混 6%，放在页面底和卡片上都看得出边界 |
| 选中 | `--bg-selected` | 列表行、开关按钮、选中卡片的底：主文字色混 14%，比各主题的 `--bg-hover` 深一档 |
| 文字 | `--text-primary` · `--text-secondary` · `--text-muted` · `--text-faint` | 标题与正文 · 次要 · 说明 · 占位与弱化（三档色阶见 D4） |
| 描边 | `--border-subtle` · `--border-default` · `--border-strong` | 由文字色按比例混出，亮暗比例不同；分隔线用 subtle，控件和卡片用 default |
| 强调 | `--accent` · `--accent-fg` · `--accent-soft` · `--accent-border` | 实心强调底（只给开关打开态这类小面积）· 强调文字、链接与焦点色 · 强调淡底 · 强调描边 |
| 状态 | `--ok-*` · `--warn-*` · `--danger-*` · `--info-*`，各带 `-bg`、`-fg`、`-border`、`-dot` | 依次取 emerald、amber、rose、sky：底是 500 的 10%，描边是 500 的 30%，文字亮色 700、暗色 300，圆点 500；先不随主题取值（D18） |
| 遮罩 | `--scrim` | 弹窗与抽屉遮罩，黑 55%，亮暗同值 |
| 差异 | `--diff-add-*` · `--diff-del-*`，各带 `-bg`、`-fg`、`-gutter-bg`、`-gutter-fg`、`-bar` | 代码差异的增删行、行号栏与侧边条；增取 emerald、删取 rose，亮暗各一套 |

状态色写法：淡底框 `border border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger-fg)]`，圆点 `bg-[var(--danger-dot)]`，只用文字色时 `text-[var(--danger-fg)]`。混色和 Tailwind 的 `bg-rose-500/10` 一样在 oklab 里做。遮罩写 `bg-[var(--scrim)]`。

规则：

- 页面不写 Tailwind 色板色（`rose-500/10` 这类）和 `rgb()`、`#xxx` 色值，状态色用上面的令牌；色板色由守护测试拦下。
- 状态先落到 `tone`（`ok`、`warn`、`danger`、`info`，加 `neutral`），再交给组件：`StatusDot`、`Badge`、`Notice` 和 `Card` 都接受 `tone`。`tone` 是变量时拼不出类名，按 tone 给文字着色一律取 `ui/tone.ts` 的 `TONE_TEXT_CLASS`。各领域的 tone 映射只写一份：窗格状态 `PANE_STATUS_META`、任务状态 `TASK_STATUS_TONE`、交接投递 `HANDOFF_DELIVERY_META`、告警严重度 `ALERT_SEVERITY_TONE`（都在 `utils/format.ts`），机器连接 `getMachineStatusDot()`（`utils/machines.ts`）。
- 优先级和角色不是状态，不配颜色，用 `neutral` 的 `Badge`；类别色（violet、cyan、sky）已去掉（D19）。

### 字体

- **界面**：默认 Geist，可选 Inter、系统字体或自填（D2）。中文回退：macOS 苹方、冬青，Linux Noto / 思源，Windows 鸿蒙 / MiSans、Noto / 思源、雅黑。
- **等宽**：默认 JetBrains Mono，可选 Geist Mono 或自填，另带 Nerd Font 符号和中文等宽回退。只用于终端、代码、路径和哈希；界面里的数字用 `tabular-nums`，不换等宽字体。
- **唯一来源**：回退栈只在 `fonts.ts` 写一份，`index.css` 与 `platform.ts` 现在各有一份副本，要删掉。

### 字号与行高

字号和行高成对使用，由 `index.css` 的 `@theme` 定义成工具类，一个类同时给出字号和行高：

| 写法 | 字号 | 行高 | 用途 |
| --- | --- | --- | --- |
| `text-11` | 11 | 16 | 只给计数、文件大小这类短标记，中文不用 |
| `text-12` | 12 | 16 | 说明、辅助文字、小号按钮、徽标 |
| `text-13` | 13 | 20 | 控件（按钮、输入、选项、菜单项）与正文 |
| `text-14` | 14 | 20 | 弹窗标题、空状态标题 |
| `text-16` | 16 | 24 | 页面标题 |
| `text-20` | 20 | 28 | 少量大标题 |

规则：

- 中文不小于 12；`text-11` 只给计数、大小、哈希这类短标记和键帽。
- 字号只写上表的类，不写 `text-[…rem]`，也不写同值的 Tailwind 预设（`text-xs`、`text-sm` 这类），一个字号一种写法；行高随类给出，定高的元素不写 `leading-none`。任意字号由守护测试拦下；唯一的例外是主题缩略图（`common/ThemePreview.tsx`），它是按比例缩小的示意画。
- 阶梯用 rem 写，表里是界面字号 13 档的值。默认界面字号 13（D1，已定）；界面字号分 12、13、14、16、18 五档，按「档位 ÷ 13」缩放根字号，阶梯随之等比缩放。

### 圆角

| 值 | 写法 | 用途 |
| --- | --- | --- |
| 4 | `rounded-sm` | 徽标、kbd；不再写 `rounded` 或 `rounded-[4px]` |
| 6 | `rounded-md` | 24、28 高的控件，选项，列表行 |
| 8 | `rounded-lg` | 32 高的控件，分段托盘，菜单，气泡，提示框 |
| 12 | `rounded-xl` | 弹窗，卡片（D6） |
| 全圆 | `rounded-full` | 圆点、计数徽标、头像 |

### 阴影与描边

- 阴影只用令牌，写 `shadow-[var(--shadow-pop)]` 这类：`--shadow-control`（控件的内阴影描边，不占布局）、`--shadow-card`、`--shadow-card-hover`、`--shadow-pop`（菜单、气泡、Toast，比可点卡片悬停强一档）。不用 Tailwind 预设阴影（`shadow-lg` 等）和任意阴影。
- 描边：分隔线用 1px `border`；卡片外框是 0.5px `--border-default` 发丝环加 `--shadow-card`，卡内行与行之间是 0.5px 内阴影线（D5，见[卡片](#卡片)）；控件外框用 `--shadow-control` 或 `ring-1 ring-inset`，不占布局；弹层外框由 `--shadow-pop` 带出（1px `--border-default`），不再另写 `border`。
- 用阴影、环画的外框在高对比度模式下会被清掉，组件同时写 `forced-colors:border` 补一条系统色实线。

### 动效

- 缓动只用 `--ease`（`cubic-bezier(0.22, 1, 0.36, 1)`，D11），写 `ease-[var(--ease)]`。时长 100–320ms：颜色和底色变化 150ms，展开、抽屉、弹窗 180–240ms。
- 过渡只写具体属性（`transition-colors`、`transition-[opacity,transform]`），不写不带属性的 `transition`。
- 减弱动态效果由 `index.css` 的全局规则统一处理（动画与过渡压到 0.01ms），页面不再逐处写 `motion-reduce:`。
- 状态圆点的呼吸动画只有一种：`.ui-status-dot-pulse`，向外扩一圈同色淡光，颜色取元素上的 `--status-dot`。`StatusDot pulse` 用它，侧栏工作区的形状指示器也用它。

### 层级

叠放顺序固定，跨区域的层级只用 `z-[var(--z-*)]`。组件内部的局部层叠可以直接写数字，不超过 20（终端的搜索条和拖放提示要压过 xterm 自带的滚动条，xterm 的滚动条是 11）；超过 20 的数字由守护测试拦下。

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

- 通用图标用 lucide，尺寸三档 12、14、16，写 `size-3`、`size-3.5`、`size-4`，不写 `h-N w-N`；描边用默认值（D13）。按钮里的图标尺寸和颜色由组件统一，不另写。
- 品牌图标原样使用，不着色，尺寸用 rem、随界面字号缩放：`BrandIcon` 的 `size` 取 18、20（默认）、28、32 或 `fill`；`CliBrandIcon` 的 `xs`、`sm`、`md`、`lg` 依次是 12、14、16、20。

### 间距

以 4 为基准：4、8、12、16、24（D14）。2 和 6 只用在控件内部，例如图标与文字之间的 6。控件的高度由 `h-6/7/8` 定，不靠上下内边距撑出来。页面内边距窄屏 16、640px 以上 20，块与块之间 16，表单里字段之间 16。

- 页面不写阶梯外的值（`mt-2.5` 这类 10、`py-3.5` 这类 14）。要改时取相邻的一档：内边距 10、14 用 12，间距与外边距 10 用 8、14 用 12、20 用 16。
- 20 只做页面、面板的内边距和与它对齐的外边距；32、48 只做空状态这类大留白。
- 与图标、控件对齐的缩进不拿数值凑：复选框下面的说明用 `Checkbox` 的 `description`，图标后面的正文用两列网格，列名和输入框左边对齐（同字段标签）。
- 守护测试拦下页面里阶梯外的值；组件内部（`ui/`、弹窗与抽屉外壳）的尺寸由组件定。对齐窗口按钮、代码列宽的任意值（`pl-[78px]`、`1ch`）不在此列，现存几处见[落地状态](#落地状态)。

## 焦点

- 按钮和其他点击控件用 `.focus-ring`：2px 外圈，间隔 2px，只在键盘操作时出现（`:focus-visible`）。
- 文字输入框（`input`、`textarea`）、列表行、分段选项和步进器的加减键用 `.focus-ring-inset`：外圈压在边框上，只有一层；分段托盘和步进器外框都没有留出外扩焦点框的空间。输入框一获得焦点就会触发 `:focus-visible`，用外扩的 `.focus-ring` 会和边框变色叠成两层。
- 只用这两个类。不写 `outline-none`、`outline-hidden`（也不写 `focus:` 前缀的版本）和它们加 `ring` 的组合：高对比度模式会清掉 ring 阴影、改掉边框色，只有 outline 能留住焦点提示。守护测试拦下这类写法。
- 兜底：`index.css` 的 base 层有一条 `:where(:focus-visible) { outline: 2px solid var(--focus-ring-color); outline-offset: 2px; }`，给没写焦点样式的可聚焦元素（链接、`tabIndex` 容器这类）补上键盘焦点外框。它的优先级为零，又在 base 层，组件层、工具层的类和不分层的 `.focus-ring` 都能盖过它；放在层外会反过来压住 `focus-visible:outline-none` 这类工具类。兜底不代替 `.focus-ring`，控件照样写。
- 选中状态不用 outline 表达。

## 状态表达

| 状态 | 表达 | 不能用 |
| --- | --- | --- |
| 强调操作 | `Button variant="tinted"`：强调淡底、强调色字、淡描边 | 实心强调底 |
| 选中 | 中性：列表行、开关按钮用 `--bg-selected`，分段选项用浮起的 `--bg-surface` 加 `--shadow-card`，卡片用 1px `--border-strong` 环加 `--bg-selected` 底和右上角对勾；主文字色、字重 500（D7） | 强调淡底（会和 `tinted` 混淆）、outline（会和焦点混淆） |
| 悬停 | `--bg-hover`，或 `secondary` 按钮的 `--bg-elevated` | 描边变色 |
| 焦点 | `.focus-ring` / `.focus-ring-inset` | 底色变化 |
| 禁用 | 原生 `disabled`，透明度 50% | 另一套禁用配色 |
| 错误 | `aria-invalid` 驱动的 danger 描边，加 danger 色文字说明 | 只靠颜色、不给文字 |

进行中的状态（运行中、连接中）用 `StatusDot pulse` 表达，胶囊和文字保持中性，不给整块上状态色。

## 组件契约

组件都在 `packages/renderer/src/components/ui/`（弹窗外壳、抽屉外壳与浮层栈在 `common/`）。页面只选属性，`className` 只用来摆放。各组件输出 `data-*` 属性，测试按它们和角色、名称断言，不绑定 Tailwind 类名；`data-state` 统一取值：选中类 `checked` / `unchecked`（复选框另有 `indeterminate`），弹层类 `open` / `closed`，搜索框 `filled` / `empty`。所有 `size` 默认 `md`。

接受 `className` 的组件，根元素上页面可能要改的属性（显示方式、宽度与最小最大宽度、手形指针、过渡）不写成工具类，写在 `index.css` 的组件层（`@layer components`）：`.ui-button`、`.ui-badge`、`.ui-kbd`、`.ui-card-interactive`、`.ui-list-row`、`.ui-select-trigger`、`.ui-segmented`、`.ui-stepper`、`.ui-choice`、`.ui-radio-group`、`.ui-switch`、`.ui-input-group`、`.ui-spinner`、`.ui-status-dot`。页面传的 `hidden md:flex`、`w-auto`、`cursor-grab`、`transition-[…]` 属于工具层，排在组件层之后，总能覆盖它们；如果两边都是工具类，同一属性谁生效取决于 Tailwind 的排序（`inline-flex` 排在 `hidden` 之后、`w-full` 排在 `w-auto` 之后，会盖掉页面的写法），不由页面决定。守护测试逐个取组件根元素的工具类，页面传了同属性的无前缀类就失败；高度这类由 `size` 决定的属性，改用组件的属性。

### 按钮

所有动作按钮用 `src/components/ui/button.tsx` 的 `Button`：

```tsx
<Button variant="tinted" size="lg" type="submit">创建并交给 Advisor</Button>
<Button variant="secondary" size="md" iconOnly aria-label={t('common.close')}><X /></Button>
```

| `variant` | 外观 | 用于 |
| --- | --- | --- |
| `tinted` | 强调淡底、强调色字、淡描边 | 强调操作：提交、创建，以及顶栏「+ 任务」这类入口；每处最多一个 |
| `secondary` | 卡片底，`--shadow-control` 内阴影描边 | 中性操作：取消、工具栏和图标按钮、关闭键 |
| `danger` | danger 淡底与描边 | 删除、停止这类破坏性操作 |

| `size` | 高 | 字号 | 圆角 | 图标 | 用于 |
| --- | --- | --- | --- | --- | --- |
| `sm` | 24 | 12（D3） | 6 | 12 | 行内、卡片、列表行里的紧凑操作 |
| `md` | 28 | 13 | 6 | 14 | 顶栏、工具栏、列表上方 |
| `lg` | 32 | 13 | 8 | 14 | 页面级操作、弹窗底部、空状态 |

- `className` 只用来摆放：外边距、`ml-auto`、弹性与网格子项、宽度、显隐（`hidden`、`sm:inline-flex`、悬停才出现的 `opacity-*`）、过渡。不覆盖高度、内边距、圆角、字号、字重、颜色、描边和阴影；代码、哈希这类标签可以加 `font-mono-code`。显示方式与过渡写在 `index.css` 的 `.ui-button`（组件层），所以页面写的 `hidden`、`transition-[…]` 能覆盖它们。
- 只放图标时加 `iconOnly`（方形），必须有 `aria-label`。
- 默认 `type="button"`，提交按钮显式写 `type="submit"`；禁用用原生 `disabled`。
- 组件输出 `data-variant`、`data-size`，测试按这两个属性和角色、名称断言，不绑定 Tailwind 类名。
- 触屏（`pointer-coarse`）点击区放大到 44；窄屏用鼠标时不放大，不拿宽度代替触屏判断。
- 需要按钮外观的非 `button` 元素用 `buttonClass({ variant, size })`，只要外形不要配色时用 `buttonShapeClass`（`ToggleButton` 就是这样组合的）；`CopyButton` 内部就是 `Button`，同样只接受摆放类。
- 不是按钮的不用 `Button`：菜单项、页签、分段与单选选项、开关按钮、列表行、卡片、标签与筛选胶囊、链接。

### 分段切换与页签

位置：`segmented-control.tsx` 的 `SegmentedControl<T>`。

- 属性：`value`、`onChange`、`options`、`kind`（`radio` 默认 / `tabs`）、`variant`（`tray` 默认 / `underline`）、`size`、`disabled`、`ref`（指向能用 Tab 进入的那个选项）。
- 选项：`value`、`label`、`icon`、`count`、`disabled`、`title`；页签另有 `id`、`controls`。顶栏的面板页签要拖动排序、双击改名，选项另接受 `draggable`、`onDragStart` … `onDrop`、`onDoubleClick` 和 `ref`。
- 托盘 `--bg-tray` 底、内边距 2、圆角 8；`md` 托盘 28、选项 24、12 号字，`lg` 托盘 32、选项 28、13 号字；选项圆角 6。
- 托盘最宽不超过父级，放不下时横向滚动：滚动条隐藏（托盘只有 28 高，滚动条会压住选项），竖向滚轮转成横向滚动；横向手势和 Ctrl / ⌘ 加滚轮照常交给浏览器（D30）。
- 触屏时选项放大到 44，托盘跟着长高，不裁掉选项；桌面标题栏锁 40 高只在精确指针下生效，触屏的顶栏随内容长高。
- 选中：浮起的 `--bg-surface`（暗色主题 `--bg-elevated`）加 `--shadow-card` 与 0.5px 描边，主文字色；未选中 `--text-muted`。
- 键盘：只有当前项能用 Tab 进入；方向键、Home、End 移动并选中，循环，跳过禁用项。`kind="tabs"` 输出 `tablist` / `tab`，面板由调用方渲染并加 `role="tabpanel"`。
- `variant="underline"`：高 36，指示条用主文字色（D7）。
- 选项的焦点用 `.focus-ring-inset`：托盘只有 2px 间隙，外扩的焦点框放不下。

### 开关按钮

位置：`toggle-button.tsx` 的 `ToggleButton`。

自动换行、全部展开这类单个开关：外形同 `Button secondary`（取 `buttonShapeClass`），`pressed` 时输出 `aria-pressed="true"`，用 `--bg-selected` 底和主文字色；未按下时文字 `--text-secondary`，悬停变主文字色。高对比度模式下按下态改用系统选中色（Highlight 底、HighlightText 字），两态不只靠被系统替换掉的颜色区分。`size`、`iconOnly` 同 Button，切换由调用方在 `onClick` 里做。

### 文本输入

位置：`input.tsx` 的 `Input`、`Textarea`，另导出 `inputClass()`、`textareaClass()`。

- `md` 高 28、圆角 6、左右 10；`lg` 高 32、圆角 8、左右 12。表单与设置页显式写 `size="lg"`。不设默认宽度，放进 Field 时随列宽拉满。
- 13/20；底色 `--bg-surface`（D8）；描边 `--shadow-control`；占位 `--text-faint`。
- 焦点 `.focus-ring-inset`；`aria-invalid` 时在描边外再叠一圈 `--danger-border`；禁用 50%。
- `leading`、`trailing`：框内两端的图标或文字（如单位、键帽），内边距按实际宽度让开。
- `Textarea` 默认 3 行，`resize` 默认只能纵向拉伸，`none` 时不能拉。
- `variant="inline"`：无框的就地编辑，如任务抽屉里的标题和结论。

### 搜索框

位置：`input.tsx` 的 `SearchInput`。

基于 Input：左侧 14 的放大镜（`--text-faint`）；有内容时出现清除键（`Button secondary sm iconOnly`，读屏名称 `common.clearSearch`）；点清除键或按 Esc 都清空并回焦，内容已空时 Esc 交给外层浮层。`escapeBehavior="propagate"` 时 Esc 不清空、直接交给外层（筛选弹层里的搜索框这样用）。`trailing` 放常驻的键帽提示。受控、非受控都能用，清空时照常触发 `onChange`。设置页工具栏用 `size="lg"`，和旁边 32 高的控件对齐。`variant="popover"` 是弹层顶部的无框款，高 36、下边一条分隔线。`className` 加在外层，外层输出 `data-state`。

### 下拉选择

位置：`listbox.tsx` 的 `Select<T>`，另导出 `ListboxOption`、`listboxPopupClass`、`selectTriggerClass()` 和 `useListboxNavigation`，供字体、CLI、模型选择器组合。

- 触发键与 Input 同高、同圆角，行尾 14 的下箭头；它是只读的 `role="combobox"`，焦点一直留在触发键上，用 `aria-activedescendant` 指向高亮项；焦点 `.focus-ring`，悬停 `--bg-elevated`。自己组合弹层的选择器用 `selectTriggerClass({ size })` 取同样的外观。
- `leading`：触发键里值前面的图标，`--text-faint`，同 Input 的 `leading`；弹层里的选项不带。一排没有可见标签的控件靠它说明是什么（优先级的旗子、工作区的文件夹），见[字段](#字段)。
- 选项：`value`、`label`、`description`（第二行说明）、`disabled`。弹层与触发键同宽，最高 320，圆角 8、`--shadow-pop`；选项高 28（触屏 44）、圆角 6、左右 8、13/20；带说明时高度随内容；高亮 `--bg-hover`，当前值在行尾打 14 的对勾。
- 键盘：↑↓、Home、End、Enter、Esc、首字母跳转，关闭后回焦；`aria-selected` 只表示当前值。
- 组合式选择器用 `useListboxNavigation({ items, selectedIndex, open, onOpenChange, onSelect, loop, editable, openWhenEmpty, optionId })`：
  - `items` 的 `label` 是首字母跳转比对的名称，`keywords` 另给可比对的文字（如 CLI 第二行的 id）。
  - `editable`：焦点在可输入的框里（字体、模型这类带搜索的选择器）。字母和空格照常输入，不做首字母跳转；Home、End 留给光标；没有高亮项时 Enter 不处理，交给调用方。
  - `openWhenEmpty`：弹层里除了选项还有加载中、出错这类状态行时传，列表为空时 ↓ 也能打开。
  - 带 ⌘、Ctrl、Alt 的 Enter 和空格不处理，留给外层的提交快捷键。
  - 组合式选择器的触发键放在 `Field` 里时同样用 `useFieldControl` 接上字段（`id`、`aria-describedby`），点可见标签能聚焦它；同一行里有自己名称的其他控件（字号这类）包一层 `FieldBoundary`，不拿这一行的说明。
- 定位与浮层栈走 `usePopupLayer`，见[菜单](#菜单)。页面不用原生 `select`（D9），由守护测试拦下；规范页自己的工具栏除外。

### 开关、复选与单选

- `Switch`（`switch.tsx`）：`md` 20×36 用于设置页，`sm` 16×28 用于工具栏（D10）。打开时轨道用主文字色，关闭时 `--border-strong`；不用强调色，因为强调色只给强调操作、链接和焦点（原则 3）。滑块随状态取色：打开时 `--bg-surface`；关闭时亮色主题 `--bg-surface`、暗色主题 `--text-primary`。焦点 `.focus-ring`，触屏点击区 44。
- `Checkbox`、`Radio`（`checkbox.tsx`）：原生元素，14 见方，`accent-color: var(--accent)`，焦点 `.focus-ring`；`children` 作为文字包在 label 里，间距 8；`Checkbox` 支持 `indeterminate`。
- `description`：文字下面的说明或附带内容（推荐的校验命令这类），和文字左对齐、相隔 4，纯文字说明 12/16 `--text-muted`，经 `aria-describedby` 读出。页面不再用缩进凑对齐。
- `RadioGroup`：一组 `Radio`，`role="radiogroup"`，横排、放不下时换行，横向间距 16、换行后行距 8。放在 `Field` 里时由字段标签命名，说明经 `aria-describedby` 读出；里面的 `Radio` 不拿字段的 id。不在 `Field` 里时给 `aria-label`。

### 字段

位置：`field.tsx` 的 `Field`。

- 属性：`label`、`labelAction`（标签行右端的小操作，如「恢复推荐」）、`description`、`error`、`layout`（`column` 默认 / `row`，设置页的左右布局用 `row`）、`stackBelow`。
- `layout="row"` 按容器宽度切换：宽于 `stackBelow`（`26rem` 默认，可选 `34rem`、`40rem`、`46rem`）时标签在左、控件在右，窄了上下排，控件列可以换行。设置页排版卡片这类控件较宽的行用 `40rem`。
- 标签 13/20、字重 500、主文字色（D15），与控件间距 6；说明 12/16、`--text-muted`，在控件下方 4；错误 12/16、`--danger-fg`，出现时顶替说明，会被读屏播报。字段之间间距 16。
- 没有可选的控件时（如派发路由没有可派发的窗格）可以不给控件，只显示标签和说明，说明紧跟标签。
- 尺寸：同一个表单里的 Input、Select、Button 用同一档，弹窗、设置页用 `lg`；同一行的控件同高。
- 一排没有可见标签的控件（新建任务的优先级、标签、分支、工作区），要么每个都带前置图标（Input、Select 的 `leading`），要么都不带。
- 说明文字的写法见[文案](#文案)。
- 经 context 把 `id`、`aria-describedby`、`aria-invalid` 交给里面的控件，控件内调用 `useFieldControl` 接收，控件自己写的同名属性优先。分段、步进器这类不能被 `<label for>` 关联的控件改写 `aria-labelledby`。关联只到弹层边界为止：弹层经 `popupPortal` 挂出去时包一层 `FieldBoundary`，弹层里的搜索框不会拿到外面字段的 id 和说明。
- `className` 只用来摆放，设置页的行卡片里也用它给整行留内边距；`data-testid` 落在根元素上。

### 折叠行

位置：`disclosure.tsx` 的 `Disclosure`。表单、弹窗里收起次要选项的那一行，如新建任务的「更多选项」、新建工作区的「自定义」、窗格表单与添加机器、巡检弹窗的「高级」。

- 属性：`open`、`onOpenChange`、`label`、`count`（改过几项，大于 0 时跟在文字后面，展开收起都显示）、`summary`（收起时右侧的一行摘要）、`divided`、`data-testid`（按钮、计数、摘要、面板依次加 `-toggle`、`-badge`、`-summary`、`-panel`）。
- 对齐：文字和右侧摘要贴内容边线；按钮左右各外扩 6（`-mx-1.5`，宽度补回 12），悬停底色 `--bg-hover` 铺到边线外，圆角 6。
- 文字 12/16、字重 500、`--text-secondary`；箭头 14、`--text-muted`，在文字和计数后面，展开时转 180°。
- 摘要 12/16、`--text-muted`，放不下时截断；只在收起时显示：没有改动时写有哪些选项，有改动时写改了什么。展开后选项都看得见，不再显示。
- `divided`：上方一条 `--border-subtle` 分隔线，分隔线上下各 16。面板在按钮下方 16，面板里字段之间 16；面板只在展开时渲染，收起的选项不占 Tab 顺序。
- 按钮输出 `aria-expanded`，展开时 `aria-controls` 指向面板；触屏时高 44。
- 页面不手写折叠行（给箭头加 `rotate-90` / `rotate-180` 的写法），守护测试拦下。树、导航分组、设置页卡片标题行、按钮里的展开箭头不是折叠行，写法待定（D33）。

### 步进器与数值

位置：`stepper.tsx` 的 `Stepper`、`NumberInput`。

- `Stepper`：高 32、圆角 8，两侧按钮 32 见方（焦点 `.focus-ring-inset`），数值 13/20 `tabular-nums`、最小宽 56，放在 `<output>` 里，变化时会播报；外层 `role="group"`；减、加键的读屏名称默认 `common.decrease` / `common.increase`。1 到 10 这类小范围数值用它。
- `NumberInput`：Input 加 `tabular-nums` 和 `unit` 后缀，隐藏系统的上下箭头（D16），单位经 `aria-describedby` 读出。

### 菜单

位置：`menu.tsx` 的 `Menu`、`MenuItem`、`MenuRadioItem`、`MenuGroup`、`MenuSeparator`、`MenuLabel`。

- `Menu({ trigger, align, minWidth, maxHeight, 'aria-label', open, onOpenChange })`：`trigger` 是渲染函数，拿到触发键需要的属性（`aria-haspopup`、`aria-expanded` 等）。要在外部关上菜单（如切走视图）时传受控的 `open`，不靠改 `key` 重建。
- `MenuItem`：`icon`、`tone="danger"`、`description`（第二行说明）、`shortcut`（行尾键帽，传 `shortcuts.ts` 格式化好的文字，同时写 `aria-keyshortcuts`）。`MenuRadioItem`：`checked`、`icon`（状态点、主题预览这类）、`description`。`MenuGroup` 带名称分组，组之间自带分隔线。
- 菜单圆角 8、`--shadow-pop`、内边距 4，宽度随内容在 160 到 320 之间；项高 28（触屏 44）、圆角 6、左右 8、13/20，图标 14；带说明的项高度随内容；分隔线 1px `--border-subtle`，上下 4。`MenuLabel` 只做视觉分组。
- 高亮跟着焦点走，悬停也会移动焦点，保证只有一项高亮；单选项的当前值在行尾打对勾；危险项写 `tone="danger"`，文字 `--danger-fg`；禁用项跳过。
- 键盘：用键盘打开时焦点落在第一项（按 ↑ 打开落在最后一项），用指针打开时落在菜单本身；方向键循环、Home、End、首字母跳转；Esc、Tab 或焦点移到外部时关闭，Esc 后焦点回到触发键。
- 定位与浮层栈：菜单、气泡弹层、下拉选择共用 `popup-layer.ts` 的 `usePopupLayer({ open, anchorRef, popupRef, onDismiss, align, fit, minWidth, maxWidth, maxHeight })`。`fit` 取 `content`（按内容定宽，默认）或 `anchor`（与触发键同宽）；它跟随触发键的尺寸变化，触发键滚出视口或被滚动容器裁掉时以 `hidden` 原因关闭；触发键在原生 `dialog` 或任何 `aria-modal` 容器里时，弹层挂进那个容器，否则挂到 body（`popupPortalTarget`）；挂的时候一律经 `popupPortal`，它截断外面 `Field` 的关联。叠在上面的非阻塞浮层（菜单、下拉、提示）算在弹层之内，气泡里再开菜单不会把气泡关掉；阻塞浮层（设置浮层、弹窗、确认弹窗）入栈时，下面开着的非阻塞弹层一律关掉（关闭原因 `covered`，不把焦点还给触发键），不依赖焦点转移，免得挂在 body 上的弹层压在它们上面；打开阻塞浮层时焦点若在被关掉的弹层里，阻塞浮层关闭后焦点回到那个弹层的触发键。层级 `--z-popover`。

### 弹窗

位置：`dialog.tsx` 的 `Dialog`、`DialogHeader`、`DialogBody`、`DialogFooter`，基于 `common/ModalShell.tsx`。

- `size`：`sm` 448、`md` 576（默认）、`lg` 672（D17）；最高 `min(90dvh, 100dvh - 2rem)`；圆角 12；遮罩 `--scrim`；阴影 `--shadow-pop`；层级 `--z-overlay`，`role="alertdialog"` 时 `--z-confirm`。
- `DialogHeader`：标题 h2、14/20、字重 600，左右 20、上下 14，标题 id 自动关联 `aria-labelledby`；`icon` 放在标题前，`description` 放在标题下；右上角关闭键 `Button secondary md iconOnly`，读屏名称 `common.close`，和 Esc 走同一条路，`showClose={false}` 时不显示。`closeRef` 拿到关闭键（弹窗内容没有可聚焦控件时把它当 `initialFocusRef`），`closeTestId` 给测试。
- `DialogBody`：左右 20、上下 16，内容在框内滚动。`DialogFooter`：上分隔线，左右 20、上下 12；按钮 `lg`，取消在前、强调操作在后；`hint` 放在左侧，放和这次提交有关的选项或状态（「连接后立即使用」、上传中）。
- 底部不放「Esc 关闭」提示：右上角关闭键和「取消」已经能关闭。命令面板这类没有关闭键的不在此列。
- 分组：弹窗和表单里不用描边框套分组，分组用 `Field` 或分隔线（`Disclosure divided`）；`fieldset` 只用来整组禁用，不带描边，守护测试拦下。
- 行为由 ModalShell 负责：打开时焦点进入（优先 `initialFocusRef`），Esc 和点遮罩关闭（可被 `closeDisabled`、`onBeforeClose` 拦下），关闭后焦点回到触发处。ModalShell 另导出 `modalBackdropClass`、`modalPanelClass`。页面不再自己传遮罩类和面板类。

### 抽屉

位置：`common/DrawerShell.tsx`，另有 `DrawerHeader`。

- `size`：`sm` 360、`md` 480（默认）、`lg` 680、`xl` 920，档位照任务详情抽屉；窄于 640 时占满宽度，宽屏最多 92vw；遮罩 `--scrim`；层级 `--z-drawer-bottom`。
- `DrawerHeader`：最矮 48、左右 20、下分隔线；`children` 是标题，可以换行；`meta` 放标题下一行的编号、状态徽标（12/16 `--text-muted`）；`actions` 放在关闭键左边；关闭键同弹窗，另有 `closeRef`、`closeTestId`、`onClosePointerDown`（按下关闭键时先于失焦调用，让失焦自动保存先别提交）。
- `blocking`：模态抽屉（`role="dialog" aria-modal="true"`）；默认非模态，用 `role="region"` 承载名称。`dirty`：有未保存修改，输出 `data-dirty`。`companion`：工作台的伴随面板（变更、文件），宽屏停靠、窄屏才用抽屉盖上去。
- 全局入口（快捷键、托盘跳转、顶栏新建、命令面板）是否放行只由 `App.tsx` 的 `isGlobalEntryBlocked` 判断：阻塞弹窗和模态抽屉挡住；检视抽屉（任务详情这类非模态抽屉）开着时挡住，只有「跳到下一个待处理」在它没有未保存修改时放行；伴随面板不挡，两种形态表现一致；任何抽屉有未保存修改时都挡住。手机侧栏抽屉开着时它本身不挡命令面板（从抽屉按 Ctrl+K 换成命令面板），抽屉、设置浮层里另开的弹窗（删除确认、新建巡检这类）照样挡住。
- 覆盖在页面上的抽屉一律走 `DrawerShell`；手机侧栏还是自己处理 Esc 和焦点，见[落地状态](#落地状态)。

### 确认弹窗

位置：`layout/ConfirmDialog.tsx`，结构用弹窗的部件。

- `role="alertdialog"`；打开后焦点落在取消键；Esc 关闭，点遮罩不关闭；没有右上角关闭键（D20）；层级 `--z-confirm`。
- 默认是非危险款，确认键 `tinted`；危险款显式写 `destructive`，确认键 `danger`，标题前带警示图标。描述 13/20，随弹窗主体。
- `stopKeyPropagation` 阻止键盘事件冒泡到页面的全局快捷键。全局入口的守卫用共用的 `BLOCKING_MODAL_SELECTOR`（同时认 `dialog` 和 `alertdialog`），不各自写选择器。

### 气泡弹层

位置：`popover.tsx` 的 `Popover`，`children` 可以写成 `(close) => …`。

- 属性：`trigger`（渲染触发键）或 `anchorRef`（外部的锚点：多个触发键共用一个弹层，或由 store 打开时用，这时开关由调用方受控），两个都给时贴着 `anchorRef` 摆、焦点还给 `trigger`；`open`、`onOpenChange`（受控）；`header`（固定在顶部的标题栏，标题加关闭键，内容在下面滚动）；`padding`（`md` 默认四周 12，`none` 时内容贴边，给列表和顶部搜索框用）；`returnFocus`（弹层自己关上时是否把焦点还给触发键，默认是）；`align`、`minWidth`、`maxWidth`、`maxHeight`。
- 非模态 `role="dialog"`，名称取 `aria-label` 或 `header` 的标题；打开后焦点进入第一个控件，在首尾再按 Tab 会关闭并回到触发键；Esc 与点外部关闭，Esc 后焦点回到触发键；宽 240 到 360，最高 480；圆角 8、`--shadow-pop`；层级 `--z-popover`。选项列表不用气泡拼，用菜单或下拉选择。

### 提示

位置：`tooltip.tsx` 的 `Tooltip({ content, children, side })`，`children` 是单个元素。

- 悬停 500ms 后出现（`TOOLTIP_DELAY_MS`），键盘聚焦立即出现；指针离开后留 100ms，可以移到提示上；同一时间只显示一个；滚动、缩放窗口或按下触发元素时收起；第一下 Esc 只收起提示，不关外层弹窗；触屏不弹出。
- 12/16、圆角 6、内边距 8/4、最宽 240，反色底（主文字色底、`--bg-app` 字）；层级 `--z-tooltip`；用 `aria-describedby` 关联到触发元素。
- 图标按钮的说明与 `aria-label` 一致，关键信息不能只放在提示里。页面上还有约 235 处原生 `title`，待换成 `Tooltip`（D21）。

### Toast

位置：`layout/ToastContainer.tsx`，提示由 store 的 `pushToast` 推送。

- 位置右上（D22），宽 320、圆角 8、`--shadow-pop`，层级 `--z-toast`；最多 3 条，4 秒内同样的提示去重；图标颜色取 `-fg`，标题 13/20、字重 500，说明 12/16。
- 读屏播报区常驻，没有提示时也渲染。info、success、warning 用 `role="status"`，4 秒后消失；错误用 `role="alert"`，不自动消失，常驻的错误排在上面。
- 悬停或聚焦任意一条，所有提示一起暂停计时（store 的 `pauseToasts` / `resumeToasts`），免得别的提示消失、列表上移。
- `action?: { label, onClick }` 放一个操作，用 `Button secondary sm`；带操作的提示仍按语气决定是否自动消失。

### 行内提示与横幅

位置：`notice.tsx` 的 `Notice`、`Banner`。

- `tone`：`neutral`、`info`、`warn`、`danger`、`ok`；另有 `title`、`action`、`icon`（传 `null` 不显示图标）。
- `live`：播报方式。默认 `danger` 用 `assertive`（`role="alert"`），其余用 `polite`（`status`）；页面打开时就常驻的内容（如「最近一次失败」）传 `off`，不在打开页面时全部播报。
- `Notice`：淡色底框（D23），底色与描边取状态令牌；圆角 8、左右 12、上下 8，单行高 34；图标 14、颜色取 `-fg`；12/16。放 `Button sm` 时用 `-my-1` 抵消，不撑高。
- `Banner`：通栏，左侧 3px 色条（neutral 用 `--border-strong`），`--bg-surface` 底，左右 12、上下 8；图标 16、颜色取 `-fg`；标题 12/16、字重 600；按钮用 `Button`。

### 卡片

位置：`card.tsx` 的 `Card`；整张卡可点时，在 `button` 或 `a` 上用 `cardClass()`。

- 圆角 12（D6），外框是 0.5px `--border-default` 发丝环加 `--shadow-card`（D5），环画在阴影里、不占布局；内边距 16（`density="compact"` 时 12）。
- `padding="none"`：不留内边距，行自己负责，内容按圆角裁切。`divided`：直接子元素之间画 0.5px 分隔线（后一行顶部的内阴影）。设置页、适配器、守护进程这类行列表卡片写 `Card padding="none" divided`；卡里不带外框的分组（展开的子列表、高级面板）用 `dividedClass`，行线一致。卡里不再套一层带框的卡。
- `interactive`：悬停时环加深到 `--border-strong`、阴影换 `--shadow-card-hover`，不上移（D24）。
- `selected`：1px `--border-strong` 环加 `--bg-selected` 底；`selectedIndicator` 时右上角显示 16 的对勾（`cardClass()` 的元素里放 `CardSelectedIndicator`）。选中语义由承载元素的 `aria-pressed`、`aria-checked` 给。
- `tone`：顶部 2px 状态条，用内阴影画，不占布局，取 `-dot` 令牌。

### 列表行与树

位置：`list-row.tsx` 的 `ListRow`、`TreeItem`，另导出 `listRowClass()`。

- `ListRow`：高 36，`density="compact"` 时 28；左右 8，圆角 6，触屏 44。未选中文字 `--text-secondary`，悬停 `--bg-hover` 加主文字色；选中 `--bg-selected`、主文字色、字重 500（D7）；焦点 `.focus-ring-inset`。`as` 为 `button`（默认）或 `div`；role 为 option、treeitem、row、gridcell、tab 时用 `aria-selected` 表示选中，其余用 `aria-current`。
- `TreeItem`：加 `level`（从 1 开始，每层缩进 12）与 `expanded`，输出 `aria-level`、`aria-expanded`；叶子节点不传 `expanded`，箭头位置留空对齐。要放在 `role="tree"` 的容器里。
- 树的键盘（↑↓、←→ 展开收起与跳到父级、Home、End）用 `useTreeNavigation({ items, onExpandedChange, selectedId })`；不用 `TreeItem` 的自定义行用 `treeIndent(level)` 取同样的缩进。

### 徽标与胶囊

位置：`badge.tsx` 的 `Badge`、`CountBadge`、`StatusDot`；状态色的取值类型在 `tone.ts`。

- `Badge`：`tone` 取 `neutral`、`accent`、`ok`、`warn`、`danger`、`info`；高 20、12/16、左右 6、圆角 4。可点的胶囊（筛选、运行中跳转）写 `as="button"`，悬停底色加深一档。代码、路径这类短标签加 `font-mono-code`，命令面板与安全横幅共用 `CodeChip`。
- `CountBadge`：`count`、`max`（超出显示「99+」）、`tone`；高 16、11 号字、最小宽等于高、全圆角，只放数字。
- `StatusDot`：6 见方；`tone` 另有 `neutral`（`--text-faint`，用于空闲、未安装这类没有状态色的情况）；`pulse` 给还在进行、可能要人处理的状态（运行中、等待输入、阻塞、连接中）；不给 `label` 时对读屏隐藏，给了就是 `role="img"`。tone 和 pulse 都从领域映射取（见[颜色](#颜色)）。

### 空状态

位置：`empty-state.tsx` 的 `EmptyState({ kind, icon, title, description, action })`。

无框，上下 32；20 的图标放在 32 的圆底里（`--bg-elevated`，失败类的图标用 `--danger-fg`）；图标到标题 12，标题 14/20、字重 500，标题到说明 4；说明 12/16、`--text-secondary`、最宽 32em，说明到操作 16；操作用 `Button secondary md`，确实需要强调时用 `tinted`。`kind` 取 `empty`（空集合，给创建入口）、`no-results`（无结果，给清除筛选）、`error`（失败，给重试和原因），各有默认图标。

### 加载

位置：`spinner.tsx` 的 `Spinner({ size, label, decorative })`。

`role="status"`，读屏文字默认 `common.loading`（「正在加载…」）；尺寸 12、14（默认）、16；减弱动态效果交给全局规则。旁边已经有可见文字（「正在保存…」）时写 `decorative`，转圈对读屏隐藏，由外层带 `role="status"` 的文字播报。表示进行中的文字统一写「正在…」。骨架屏暂不引入（D25）。

### 键帽

位置：`kbd.tsx` 的 `Kbd`。

等宽 11/16，高 18、单个字符时见方，左右 4、圆角 4；`--border-default` 描边、`--bg-elevated` 底、`--text-muted` 字。文字由调用方传入 `shortcuts.ts` 格式化好的快捷键，组件不拼写按键；只是重复旁边已经读出的信息时加 `aria-hidden`。菜单项行尾的快捷键用 `MenuItem shortcut`，不另放 `Kbd`。

### 代码、差异与终端

- 代码区与差异统一 12/20 等宽，行号 11 号；背景 `--bg-app`（D26）。增删行的底、字、行号栏和侧边条取 `--diff-add-*`、`--diff-del-*` 令牌。
- `UnifiedDiffViewer` 的自动换行开关是 `ToggleButton`。
- 终端字号默认跟随界面字号，行高与配色由设置和 `presets.ts` 管。

### 页头与分组标题

位置：`page-header.tsx` 的 `PageHeader({ title, subtitle, actions })`、`SectionLabel({ as })`。

- `PageHeader`：标题 h1、16/24、字重 600；副标题 12/16、`--text-secondary`，与标题间距 4；`actions` 在右侧，用 `lg` 按钮。外层是 `div` 而不是 `header`，避免在页面顶层变成 banner 地标。
- `SectionLabel`：默认 h2，12/16、字重 500、`--text-secondary`，不用全大写。用于列表内部的小组标签和导航里的分组。
- 设置页的分组标题比行名称大一档：14/20、字重 500、主文字色，用 `settings/settingsStyles.ts` 的 `settingsHeadingClass`（D31）。设置页的行名称、说明、工具栏也从这个文件取。
- 设置页限宽、看板与面板是否补页头见 D27。

### 例外

下面这些地方有意不按通用契约写，代码注释里写了原因：

- **命令面板**（`layout/CommandPalette.tsx`）用 `ModalShell` 自己排面板，不用 `Dialog`：它贴在视口上方 10% 处，输入时结果列表向下长，面板顶部不跳；也没有标题栏。
- **软件更新的进度条**（`settings/SoftwareUpdateSection.tsx`）填充用 `--accent`：它表示用户刚发起的下载在推进，不是选中，也不是状态色能表达的结果。
- **HTML 预览**的 iframe 写死白底，按原文件渲染。
- **主题缩略图**（`common/ThemePreview.tsx`）用像素值画按比例缩小的示意，不走字阶和间距阶梯。

## 页面规则

### 操作入口

- 一个操作在一个界面里只有一个入口、一个名字。新建任务和批量创建里「只存进待分配、不派发」只有底栏的「仅入队」/ "Queue only"；没有可派发的窗格时主按钮就是它。
- 单选和下拉只回答一个问题：派发路由只选派给谁（Advisor、Dev），不把「做不做」混进「给谁」。⌘↵ / Ctrl+↵ 触发主按钮：有可派发的窗格时是派发，没有时就是「仅入队」；代价是有窗格时入队要点底栏的按钮。

### 窄屏与触屏

- 窄于 768（48rem）时侧栏变成抽屉。手机判定要收成一个钩子，现在 `App.tsx`、`SidebarRail.tsx`、`AlertsPopover.tsx` 各写一遍 `matchMedia('(min-width: 48rem)')`。
- 触屏只用 `pointer-coarse:` 前缀，点击区 44；不写 `[@media(pointer:coarse)]:`，也不拿宽度代替触屏判断。
- 容器查询的断点收成 26、34、40、46rem 四档，和 `Field` 的 `stackBelow` 一致；现在页面上还有 27 种取值，其中这四档占一半多。
- iOS 安全区与输入框 16 号字见 D28。

### 三端差异

- 窗口装饰的留位（macOS 红绿灯 78px、Windows 标题栏覆盖区）只在 `windowChrome.ts` 定义，由 TS 注入 CSS 变量，CSS 不再另写一份数值。
- 快捷键文案只经 `shortcuts.ts` 的格式化函数输出：macOS 写 `⌘K`，其他平台写 `Ctrl+K`。侧栏的「上移、下移」用 `formatAltArrowShortcut()`，新建任务的提交提示（⌘↵ / Ctrl+↵）、附件按钮的粘贴提示（⌘V / Ctrl+V）、终端搜索的提示（⌘F / Ctrl+F）用 `formatModShortcut()`；设置页快捷键页、命令面板还各自拼写修饰键，待收。
- 拖拽区类名不带平台名（现在 `mac-titlebar-no-drag` 被当通用类用了 11 处）。
- 改窗口装饰、侧栏、顶栏、快捷键、终端渲染时，测试覆盖 `linux`、`darwin`、`win32` 三种平台；现在缺 Linux 的标题栏测试。

## 文案

- 中英双语都改，键由类型保证对齐，见 [AGENTS.md](../AGENTS.md)。
- 中文：中文与西文、数字之间加空格；全角标点；称「你」；不用感叹号；直接说能力、范围和后果，不夸张、不拟人。
- 省略号一律用「…」，进行中一律写「正在…」（「正在保存…」，不写「保存中…」）。
- 说明文字：
  - 同一件事只说一次，标签、占位、说明不重复。
  - 占位写示例和默认行为（「留空时取描述首行」）。
  - 说明只写会影响结果、又不明显的信息（派发后进哪一列）。
  - 整组都是可选项时（收在「更多选项」里）不逐项标「(可选)」。
  - 关键信息不只放在悬停提示里。
- 英文按钮的大小写见 D29。

## 验收

1. **测试**：受影响的单元测试通过，断言按角色、名称和 `data-*` 写，不绑定 Tailwind 类名；完整验证 `pnpm typecheck && pnpm test && pnpm build` 通过，`test/design-system.test.ts` 通过。
2. **规范页**：切换亮暗主题和最小、最大两档界面字号，检查改过的组件的状态、对齐和对比度。
3. **页面截图**：改动前后各截一套，亮暗各一张，交用户验收。截图和过程材料不提交。
4. **隔离**：浏览器检查一律起隔离的临时 daemon（`port: 0`、`dbPath: ':memory:'`、临时 `dataDir`），不碰本机 `127.0.0.1:24042` 上正在运行的 24hours。

## 落地状态

本文的令牌和组件都已建好，页面已迁到组件上；旧的色板字段（`dotClass`、`textClass`、`badgeClass`、`className`、`getMachineStatusDotClass`）和 `--shadow-accent-btn` 已删除。守护测试覆盖按钮配方、焦点外框、层级、调色板状态色、字号、原生 `select`、间距阶梯、手写折叠行和带描边的 `fieldset`，回退会直接失败。

仍按旧方式实现、留待以后收口的：

| 事项 | 现状 |
| --- | --- |
| 原生 `title` 提示 | 页面上还有约 235 处，待换成 `Tooltip`（D21） |
| 手机侧栏 | `layout/SidebarRail.tsx` 自己处理遮罩、Esc 和焦点，没有走 `DrawerShell` |
| 手机判定、容器查询断点、快捷键文案、拖拽区类名 | 见[页面规则](#页面规则) |
| 字体回退栈 | `index.css` 与 `platform.ts` 还各有一份副本，要收进 `fonts.ts` |
| 告警弹层的「跳转」 | 手写的链接样式按钮（`ALERT_LINK_CLASS`），还没有链接组件 |
| 设置页窄屏导航胶囊 | `settings/SettingsView.tsx` 的 `mobilePillClass`：一排可换行的导航链接，当前项用分段选项的浮起款；不是分段托盘也不是列表行，还没有对应组件 |
| 守护进程页的 Loopback 说明 | 卡里一个 `--bg-elevated` 小框，可以换成 `Notice` |
| 弹窗里的凹陷列表 | 巡检弹窗、晨报里 `--bg-app` 底、1px 框加 `divide-y` 的列表，见 D32 |
| 不是折叠行的展开箭头 | 导航分组、设置页卡片标题行、按钮里还手写旋转的箭头，守护测试按「文件#按钮」逐个列着，见 D33；侧栏工作区树的箭头在按钮外，不算 |
| 列表行里的就地编辑 | 批量清单的行已统一成 `md`；校验命令行、工作区改名还没核对，见 D34 |
| 守护测试的解析 | 用正则加花括号配对认 JSX，属性值里的 JSX、嵌套类型参数、自闭合标签都能处理；写在表达式字符串里的标签还会被误认，要彻底可靠得换成 TypeScript 语法树 |
| 任意值的间距 | `settings/SettingsView.tsx` 的 `pl-[1.375rem]`、`settings/AdaptersSection.tsx` 的 `pl-[3.75rem]`、`board/BoardView.tsx` 的 `px-[14px]`、`layout/AlertsPopover.tsx` 的 `mt-[0.4375rem]`、`layout/SidebarRail.tsx` 的 `ml-[calc(0.5rem+8.5px)]`、`panes/WorkspaceCommitsPanel.tsx` 的 `py-[2px]`，多是对齐图标的偏移，待按[间距](#间距)改成结构对齐 |
| 弹窗主体的块间距 | `DialogBody` 自带 12；新建任务、批量清单在里面再包一层 16，见 D35 |

## 待定

| 编号 | 事项 | 选项 | 建议 |
| --- | --- | --- | --- |
| D1 | 默认界面字号 | 12 / 13 | 已定：13，与控件字号一致（AffectUI 也是 13），设置页改版已经实现 |
| D2 | 界面字体 | Geist / 系统字体栈 | 先保留 Geist，按 1x、2x 实测中英混排的偏移后再定 |
| D3 | `sm` 按钮字号 | 12 / 13 | 13：12 号汉字放在 24 高的框里会上下差 1px（2026-12-10 定为 12，现按 12 实现，待复量） |
| D4 | 三档次要文字色拉开 | 维持 / 参照 AffectUI 62%、45% | 拉开：亮色主题的 muted 与 faint 现在几乎同色。按建议试过，没有实现：45% 的 faint 在 11 套主题上都不到 4.5:1，62% 的 muted 在两套 Everforest 上也不到，见[来由](#来由) |
| D5 | 卡片外框改为 0.5px 发丝线加轻阴影 | 维持 1px / 改 | 改：设置页改版已经这样做，卡片组件和设置页的行列表卡片统一成这一种（按建议实现，可改） |
| D6 | 普通卡片圆角 | 8 / 12 | 12：与设置卡片、弹窗一致（按建议实现，可改） |
| D7 | 选中态改为中性；下划线页签指示条颜色 | 中性 / 维持强调淡底；指示条用强调色或主文字色 | 中性；指示条用主文字色（按建议实现，可改） |
| D8 | 输入框底色 | `--bg-surface` / `--bg-app` | `--bg-surface`：与 `secondary` 按钮、设置页一致（按建议实现，可改） |
| D9 | 原生 `select` | 保留 / 全部换成 listbox | 已换：原生弹出菜单由系统绘制，三端外观不同 |
| D10 | 开关尺寸 | 两档 / 只留一档 | 两档：标准用于设置页，紧凑用于工具栏（按建议实现，可改）；打开态用主文字色，见[来由](#来由) |
| D11 | 缓动曲线 | ULegal `(0.22,1,0.36,1)` / 现有 `(0.16,1,0.3,1)` | ULegal 的曲线（按建议实现，可改） |
| D12 | 层级数值 | 上表 / 另定 | 上表（按建议实现，可改） |
| D13 | 图标描边 | 2（lucide 默认）/ 1.5（ULegal） | 保持 2 |
| D14 | 间距阶梯 | 4、8、12、16、24 / 另定 | 采用；卡片内边距由 14 改为 16 |
| D15 | 字段标签 | 13/20 主文字色 / 12/16 次要色 | 13/20 主文字色（按建议实现，可改） |
| D16 | 数值输入的上下箭头 | 保留 / 隐藏 | 隐藏，三端一致，用步进器代替（按建议实现，可改） |
| D17 | 弹窗 512 宽度档 | 保留 / 去掉 | 去掉（按建议实现，可改） |
| D18 | 状态色是否随主题取值 | 固定 / 随主题 | 先固定，令牌建好后再看各主题对比度（按建议实现，可改） |
| D19 | 优先级配色；violet、cyan、sky 类别色 | 改中性 / 保留 | 已改：优先级、角色、工作区头像、看板列图标都用中性色，类别色去掉 |
| D20 | 确认弹窗右上角关闭键 | 保留 / 去掉 | 去掉（ULegal 做法，取消键已经承担关闭）（按建议实现，可改） |
| D21 | 自建 Tooltip 替换 `title` | 自建 / 维持 | 自建，排在浮层组件之后（按建议实现，可改） |
| D22 | Toast 位置 | 右上 / 右下 | 保持右上（按建议实现，可改） |
| D23 | 行内提示风格 | 淡色底框 / 中性卡片、只给图标着色 | 淡色底框（按建议实现，可改） |
| D24 | 可点卡片悬停时上移 1px | 上移 / 不移 | 不移，只换描边和阴影（按建议实现，可改） |
| D25 | 骨架屏 | 引入 / 不引入 | 暂不引入（按建议实现，可改） |
| D26 | 代码区背景 | `--bg-surface` / `--bg-app` | `--bg-app`（按建议实现，可改） |
| D27 | 设置页限宽 760；看板、面板补页头 | — | 由设置页改版一起定 |
| D28 | iOS 安全区与输入框 16 号字 | 做 / 不做 | 做 |
| D29 | 英文按钮大小写 | Title Case / Sentence case | Sentence case |
| D30 | 顶栏页签放不下时的滚动条 | 隐藏、滚轮横滚 / 露出 4px 细滚动条 | 隐藏：页签条是分段托盘，只有 28 高，滚动条会压住页签；滚轮已转成横向滚动（按建议实现，可改。main 上露出 4px 细条） |
| D31 | 设置页分组标题 | 14/20 主文字色 / 12/16 次要色的 `SectionLabel` | 14/20 主文字色：比行名称大一档，设置页改版的做法（按建议实现，可改） |
| D32 | 弹窗里的凹陷列表 | 保留凹陷款 / 改成 `Card padding="none" divided` | 改：和设置页的行列表一致，弹窗里不再有第三种列表外框（未实现） |
| D33 | 不是折叠行的展开箭头：设置页「高级」「诊断」卡片标题行、守护进程页的 Loopback 说明、设置导航的工具分组、适配器的隐藏分组、侧栏工作区树、新建工作区的「更换团队」和任务详情的「其他流程」按钮 | 箭头放文字后面、展开转 180°（同折叠行）/ 树和导航保留箭头在前、转 90° | 卡片标题行和按钮跟折叠行一致；树和导航分组保留箭头在前（树的惯例）（未实现） |
| D34 | 列表行里就地编辑的控件尺寸 | `md` / `lg` | `md`，行内按钮也用 `md`，同一行同高：36 高的列表行放不下 32 的控件加上下留白（批量清单已按此实现） |
| D35 | 弹窗主体的块间距 | 维持 `DialogBody` 的 12 / 改成 16 | 16：和「字段之间 16」「块与块之间 16」一致，各弹窗不用再自己包一层（未实现，会改到所有弹窗） |

## 来由

- **2026-12-10 建立按钮组件**：渲染层有 378 个手写的按钮，实心按钮有 23 种尺寸组合，描边按钮有 68 种；同是弹窗底部按钮，巡检弹窗高 32、新建任务弹窗高 36。设置页改版又单独定了一套按钮（32 高、圆角 8、13 号字、内阴影描边），让设置页和其他页面更不像一个产品。于是把按钮提成全局组件，以设置页这套作为 `lg` 的基准。
- **2026-12-10 按钮只留 `tinted`、`secondary`、`danger`**：用户先选择保留主题强调色，随后决定去掉实心的 `primary` 和透明的 `ghost`：强调操作只用浅色调，中性操作都用 `secondary`，原来的关闭键、工具栏图标按钮也改为 `secondary`。
- **2026-12-10 顶栏「+ 任务」改用 `tinted`**：原来只在面板和看板视图里用实心强调色，显得突兀；它是全局操作，所有视图统一。
- **2026-12-10 文字输入框用内嵌焦点框**：原来的边框变色加外扩焦点环叠成了两层；改为 `.focus-ring-inset`，保留键盘焦点与高对比度模式的支持。
- **2026-12-10 建立令牌**：状态色、遮罩、弹出阴影、缓动、层级和字号阶梯按待定表的建议建好（D11、D12、D18），这一步只建令牌、改 `Button` 和规范页，页面上的旧写法另行迁移。状态色和 Tailwind 的 `/10` 写法一样在 oklab 里混色，迁移时外观不变。`--shadow-pop` 自带描边，因为菜单、气泡、Toast 的契约里都没有边框。焦点兜底放在 base 层：Tailwind v4 的工具类都在层里，层外的样式不论优先级都会压过它们。设置页改版先加的 `text-13` 并进了同一个 `@theme`。
- **2026-12-10 D4 暂不拉开**：AffectUI 的 muted、faint 取主文字的 62%、45%。`test/theme-presets.test.ts` 要求三档次要文字在侧栏、卡片、终端底色上都不低于 4.5:1，按这个比例在卡片底色上混色：faint 在 11 套主题上都不达标，最低对比度从 everforest-light 的 1.8 到 obsidian 的 3.9；muted 在 everforest-dark（3.9）和 everforest-light（2.5）不达标。要到 4.5:1，主文字至少要占 51%（obsidian）到 87%（everforest-light），45% 这一档放不进去。要拉开，得先放宽 faint 的对比度要求，或换一组比例。
- **2026-12-10 建立组件**：按契约建好表单、浮层、展示三组组件，规范页的待建卡片换成真实样本。待定项 D6–D10、D15–D17、D20–D26 按建议实现，取值都集中在组件里，要改只动一处。菜单、气泡弹层、下拉选择原先各写了一份定位逻辑，合并成 `usePopupLayer`。
- **2026-12-10 开关打开态用主文字色**：设置页改版按 AffectUI 把开关打开态改成主文字色，组件化时一度按旧契约用回了强调色；按原则 3（强调色只给强调操作、链接和焦点）恢复为主文字色。
- **2026-12-10 新增选中底色**：亮色主题的 `--bg-elevated` 和页面底色几乎同色，而悬停底 `--bg-hover` 更深，悬停的行看上去比选中的行更像选中。新增 `--bg-selected`（主文字色混 14%），比悬停深一档，列表行与开关按钮的选中态改用它。
- **2026-12-10 补全规范**：按令牌、焦点、组件契约、页面规则、文案、验收的结构写全，数值来自对现有代码的统计和 ULegal 规范；还没拍板的列入[待定](#待定)。
- **2026-12-11 全应用迁移**：合入设置页改版后，看板、面板、布局、设置、巡检、公共组件按契约迁完：原生 `select` 全换成 `Select` 或组合式选择器，选中态全改中性，状态色全走 tone，弹层全走 `Popover`、`Menu`、`DrawerShell`。迁移中给组件补的能力（`Field` 的 `labelAction` 和 `stackBelow`、`Menu` 的受控开关与第二行说明、`Popover` 的 `anchorRef` 和 `header`、`SegmentedControl` 的拖动与滚轮、`Notice` 的 `live`、`Spinner` 的 `decorative`）都写进了上面的契约。
- **2026-12-11 卡片统一成发丝线**：设置页的行列表卡片原来有两套：一套是 1px 描边加 `divide-y`，一套是设置页改版的 0.5px 发丝环加内阴影分隔线（`settingsCardClass`）。按 D5 把 `Card` 改成发丝环，加 `divided`，设置页全部改用 `Card`，`settingsCardClass` 删除。
- **2026-12-11 全局入口的守卫合成一条**：原来快捷键和点击入口各有一套判断。变更抽屉迁进 `DrawerShell` 后，「有可见抽屉就挡」把 Ctrl+Shift+D / E 也挡住了，于是快捷键一度改成只看未保存修改，任务详情抽屉开着时快捷键能新建任务、命令面板却不能。根因是两类抽屉对全局入口的意义不同：任务详情是检视抽屉，原作者有意让它挡住新建和切换；变更、文件是工作台的伴随面板，宽屏停靠时本来就不挡。给 `DrawerShell` 加 `companion`，所有入口改走 `isGlobalEntryBlocked` 一个函数。
- **2026-12-11 组合式选择器的键盘**：字体、模型、CLI 选择器改用 `useListboxNavigation` 后，可输入的框里 Home、End 被拿去跳列表首尾，列表为空时打不开，CLI 只能按 id 首字母跳。合并成 `editable`（替掉 `typeahead`、`selectOnSpace` 两个开关）、`openWhenEmpty` 和 `keywords` 三个选项。
- **2026-12-11 组件根元素的显示方式放进组件层**：`hidden` 和 `inline-flex` 都是工具类时，谁生效取决于 Tailwind 的排序，页面写 `hidden` 盖不掉组件的 `inline-flex`。`Button`、`Badge`、`Kbd`、卡片之后，把列表行、下拉触发键、分段托盘、步进器、复选标签、开关、输入框外层、转圈、状态点的根元素也挪进 `@layer components`。
- **2026-12-11 宽度也放进组件层**：侧栏的主题按钮用 `listRowClass` 加 `w-auto`，列表行自带的 `w-full` 在样式表里排在后面，按钮占满一行，把「设置」挤成竖排。宽度和显示方式一样是页面摆放的属性，列表行、下拉触发键、分段托盘、步进器、复选标签根元素上的宽度、最小宽度挪进组件层；守护测试改成逐个比对组件根元素的工具类，同类冲突直接失败。
- **2026-12-11 顶栏页签的滚动条**：main 上顶栏页签条放不下时露出 4px 细滚动条，由 `index.css` 针对 `top-pane-pills` 单独配色。页签条改成分段托盘后，托盘统一隐藏滚动条、滚轮转横向，那组单独的规则在 Chromium 里不起作用、在 Firefox 里又会露出来，删掉，由组件统一处理（D30）。
- **2026-12-11 新建任务弹窗：对齐、间距、说明文字与入队入口**：用户对照样稿定下改法。原来「更多选项」那一行的文字比内容边线缩进 6、箭头在前；派发路由套了一层描边框，标签到单选 10；第二排四个控件是 `md`，文字起点和标题框不齐，优先级、工作区没有图标，单看「中」不知道是什么；面板里字段间距 12，分隔线上 16 下 12；说明文字有 7 处重复或多余（「首行作标题」说了三遍，「可粘贴、拖入」说了两遍，「(可选)」「Esc 关闭」）；「只存进待分配、不派发」有单选的「仅入队」、底栏的「仅入队待分配」、主按钮的「仅保存到待分配」、提示里的「仅保存到「待分配」」四种叫法、两个入口。改法：建 `Disclosure`、`RadioGroup`，`Select` 加 `leading`，`Field` 允许只有标签和说明；入队只留底栏一个入口，统一叫「仅入队」，代价是有可派发窗格时 ⌘↵ 只能派发、入队要点按钮，用户接受。批量创建同样处理，汇总栏的描边框去掉。
- **2026-12-11 这些写成通用规则，同类写法全仓改齐**：折叠行、分组不用描边框、表单控件同档、无标签控件的图标、说明文字、弹窗底部不放 Esc 提示、操作入口写进上面各节。新建工作区、窗格表单、添加机器、巡检弹窗的折叠行换成 `Disclosure`，后两个原来还套着描边框；页面上 150 多处阶梯外的间距按「内边距 10、14 用 12，间距与外边距 10 用 8、14 用 12、20 用 16」换算；复选框下按缩进对齐的说明改用 `Checkbox` 的 `description`，告警列表的正文改成两列网格。不是表单折叠行的展开箭头、列表行就地编辑的尺寸、弹窗主体的块间距列入待定（D33–D35）。
- **2026-12-11 两轮复审后的修正**：两个 codex 复审（一个按改动列重点，一个按 24hours 的 Review 角色）找出的问题里，核实属实的都改了：浮层栈把上方的阻塞浮层也当成弹层内部，看板筛选弹层会压在设置浮层上，改为只算非阻塞层；「添加窗格」进设置时没记返回视图，进入设置的入口收成一个函数；批量创建首轮失败后还能换工作区、重试按「第一个 Dev」而不是原定的窗格派发、原定窗格被删后仍写「进行中」，改为锁住工作区，重试按窗格 id 派给原定的那个，它不在了就只入队并提示，不改派给别的窗格；下拉吞掉带修饰键的 Enter；批量预览切换后、提交失败换成重试按钮后焦点丢失；侧栏里的删除确认框挡不住命令面板（main 上就有）；触屏下托盘、顶栏和侧栏头部、巡检表的详情列没跟着放大；字体选择器没接上字段的标签和说明；开关按钮在高对比度模式下两态一样。第二轮复审又指出，弹层关闭依赖焦点转移的 blur，焦点不在弹层里时仍会压在设置上，改为阻塞浮层入栈时主动关掉下面的非阻塞弹层（关闭原因 `covered`，不还焦点）。守护测试改为按花括号深度找开标签的结尾（属性值里的 JSX 不再截断）、只取顶层的 `className`、闭合标签按嵌套配对，按按钮识别手写折叠行，能认出带类型参数的写法和单引号属性；组件根元素的覆盖检查按形态取样本（带插槽的 Input、行内款 Textarea、下划线页签），加上 Textarea、Switch 和最小高度。第三轮又补了：批次的路线定下后不再提供「仅入队」，剩下的行按同一路线提交；重试拿回先前已建成「进行中」、却没有窗格可派的卡时提示去看板改派；带插槽的输入框外层和不带插槽时一样最小宽度为 0；守护测试认得 `className = "…"`、多层类型参数、单引号的 `variant`，有条件的插槽按两种根元素都比对，并给解析函数补了回归样例。第四轮：批次的路线改由新建任务弹窗和批次的行一起保存，关掉弹窗再打开、删掉已尝试的行都不丢；有要人工改派的卡时清单不自动关，汇总成一条提示（逐条发的提示标题相同会被去重）。
- **ULegal 做法里没有采用的部分**：不去掉 Tailwind、不用文件内 CSS 字符串写组件（24hours 的 11 套主题都建立在 Tailwind 加 CSS 变量上，重写代价大、收益小）；不引入 AffectUI 源码，也就不需要导入脚本、来源锁和颜色桥接；弹窗继续用自己的 `ModalShell`，不引入 Radix。
