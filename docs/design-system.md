# 设计规范与界面组件

[English README](../README.md) · [简体中文 README](../README.zh-CN.md) · [Architecture Notes](architecture-notes.md) · [工作台体验走查](ux-walkthrough.md)

本文管渲染层（`packages/renderer`，桌面版与 Web 版共用）的外观规则、组件归属和设计流程。数值参照 ULegal 工作台设计规范和 AffectUI 的 clean 款，只取规则和数值，不引入它们的源码。样式仍用 Tailwind v4 加主题变量；页面只组合本文的组件，不手写共用控件的样式。

本文同时是目标和现状：每个组件在[落地状态](#落地状态)里标明已实现还是待建；还没拍板的数值写成「待定 Dn」，选项和建议集中在[待定](#待定)。待建组件落地前，新代码照本文的契约写，不再照搬旧写法。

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
| 守护 | `test/design-system.test.ts` | 扫描 `src/`，拦下页面手写的按钮配方和对组件外观的覆盖 |

不为局部的视觉差异另写一个控件，先改共享组件。

## 令牌

### 颜色

| 族 | 令牌 | 用途 |
| --- | --- | --- |
| 表面 | `--bg-app` · `--bg-rail` · `--bg-surface` · `--bg-elevated` · `--bg-hover` · `--bg-terminal` | 页面底 · 侧栏与顶栏 · 卡片、弹窗、`secondary` 按钮底 · 卡内静态底 · 悬停底 · 终端底 |
| 选中 | `--bg-selected` | 列表行、开关按钮的选中底：主文字色混 14%，比各主题的 `--bg-hover` 深一档 |
| 文字 | `--text-primary` · `--text-secondary` · `--text-muted` · `--text-faint` | 标题与正文 · 次要 · 说明 · 占位与弱化（三档色阶见 D4） |
| 描边 | `--border-subtle` · `--border-default` · `--border-strong` | 由文字色按比例混出，亮暗比例不同；分隔线用 subtle，控件和卡片用 default |
| 强调 | `--accent` · `--accent-fg` · `--accent-soft` · `--accent-border` | 实心强调底（只给开关打开态这类小面积）· 强调文字、链接与焦点色 · 强调淡底 · 强调描边 |
| 状态 | `--ok-*` · `--warn-*` · `--danger-*` · `--info-*`，各带 `-bg`、`-fg`、`-border`、`-dot` | 依次取 emerald、amber、rose、sky：底是 500 的 10%，描边是 500 的 30%，文字亮色 700、暗色 300，圆点 500；先不随主题取值（D18） |
| 遮罩 | `--scrim` | 弹窗与抽屉遮罩，黑 55%，亮暗同值 |

状态色写法：淡底框 `border border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger-fg)]`，圆点 `bg-[var(--danger-dot)]`，只用文字色时 `text-[var(--danger-fg)]`。混色和 Tailwind 的 `bg-rose-500/10` 一样在 oklab 里做，旧写法换成令牌后外观不变。遮罩写 `bg-[var(--scrim)]`。

规则：

- 页面不写 Tailwind 色板色（`rose-500/10` 这类）和 `rgb()`、`#xxx` 色值，状态色用上面的令牌。现在页面上还有 rose 70 种、amber 58 种、emerald 41 种组合写法，待迁到令牌；新代码直接用令牌。
- 优先级不是状态，不用状态色；violet、cyan、sky 这类类别色的去留见 D19。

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

- 中文不小于 12。现在 11.5 及以下的字号有 649 处，其中至少 335 处直接显示中文文案，集中在合并卡片、护栏设置和巡检页。
- 字号只写上表的类，不再写 `text-[…rem]`，也不写同值的 Tailwind 预设（`text-xs`、`text-sm` 这类），一个字号一种写法；行高随类给出，定高的元素不写 `leading-none`。`Button` 已改用 `text-12`、`text-13`，页面上的旧写法待迁。
- 阶梯用 rem 写，表里是界面字号 13 档的值。默认界面字号 13（D1，已定）；界面字号分 12、13、14、16、18 五档，按「档位 ÷ 13」缩放根字号，阶梯随之等比缩放。

### 圆角

| 值 | 写法 | 用途 |
| --- | --- | --- |
| 4 | `rounded-sm` | 徽标、kbd；不再写 `rounded` 或 `rounded-[4px]` |
| 6 | `rounded-md` | 24、28 高的控件，选项，列表行 |
| 8 | `rounded-lg` | 32 高的控件，分段托盘，菜单，气泡，提示框 |
| 12 | `rounded-xl` | 弹窗，设置卡片（普通卡片见 D6） |
| 全圆 | `rounded-full` | 圆点、计数徽标、头像 |

### 阴影与描边

- 阴影只用令牌，写 `shadow-[var(--shadow-pop)]` 这类：`--shadow-control`（控件的内阴影描边，不占布局）、`--shadow-card`、`--shadow-card-hover`、`--shadow-pop`（菜单、气泡、Toast，比可点卡片悬停强一档）。不用 Tailwind 预设阴影（`shadow-lg` 等）和任意阴影。`--shadow-accent-btn` 随实心按钮一起废弃，待迁文件迁完后删除。
- 描边：分隔线与卡片外框用 `border`；控件外框用 `--shadow-control` 或 `ring-1 ring-inset`，不占布局；弹层外框由 `--shadow-pop` 带出（1px `--border-default`），不再另写 `border`。是否改为 0.5px 发丝线加轻阴影见 D5。

### 动效

- 缓动只用 `--ease`（`cubic-bezier(0.22, 1, 0.36, 1)`，D11），写 `ease-[var(--ease)]`；`Button` 已改用它，页面上的 `ease-[cubic-bezier(0.16,1,0.3,1)]` 这类写法待迁。时长 100–320ms：颜色和底色变化 150ms，展开、抽屉、弹窗 180–240ms。
- 过渡只写具体属性（`transition-colors`、`transition-[opacity,transform]`），不写不带属性的 `transition`。
- 减弱动态效果由 `index.css` 的全局规则统一处理（动画与过渡压到 0.01ms），页面不再逐处写 `motion-reduce:`。

### 层级

叠放顺序固定，跨区域的层级只用 `z-[var(--z-*)]`；组件内部的 0–10 可以直接写。

| 层 | 令牌 | 值（D12） |
| --- | --- | --- |
| 吸顶 | `--z-sticky` | 20 |
| 导航与手机侧栏 | `--z-nav` | 30 |
| 抽屉 | `--z-drawer-bottom` | 40 |
| 顶栏的小队菜单打开时，顶栏抬到抽屉之上 | `--z-sheet-docked` | 46 |
| 弹窗 | `--z-overlay` | 50 |
| 菜单与气泡 | `--z-popover` | 55 |
| 确认弹窗 | `--z-confirm` | 60 |
| Toast | `--z-toast` | 70 |
| 提示（Tooltip） | `--z-tooltip` | 80 |

确认弹窗、Toast、提示已改用令牌；手机侧栏还用着阶梯外的 60、70、75，页面上的旧写法待迁。

### 图标

- 通用图标用 lucide，尺寸三档 12、14、16，写 `size-3`、`size-3.5`、`size-4`，不写 `h-N w-N`；描边用默认值（D13）。按钮里的图标尺寸和颜色由组件统一，不另写。
- 品牌图标原样使用，不着色，尺寸用 rem、随界面字号缩放：`BrandIcon` 的 `size` 取 18、20（默认）、28、32 或 `fill`；`CliBrandIcon` 的 `xs`、`sm`、`md`、`lg` 依次是 12、14、16、20。

### 间距

以 4 为基准：4、8、12、16、24（D14）。2 和 6 只用在控件内部，例如图标与文字之间的 6。控件的高度由 `h-6/7/8` 定，不靠上下内边距撑出来。页面内边距窄屏 16、640px 以上 20，块与块之间 16。

## 焦点

- 按钮和其他点击控件用 `.focus-ring`：2px 外圈，间隔 2px，只在键盘操作时出现（`:focus-visible`）。
- 文字输入框（`input`、`textarea`）、列表行、分段选项和步进器的加减键用 `.focus-ring-inset`：外圈压在边框上，只有一层；分段托盘和步进器外框都没有留出外扩焦点框的空间。输入框一获得焦点就会触发 `:focus-visible`，用外扩的 `.focus-ring` 会和边框变色叠成两层。
- 只用这两个类。不写 `focus:outline-none` 和 `outline-none` 加 `ring` 的组合：高对比度模式会清掉 ring 阴影、改掉边框色，只有 outline 能留住焦点提示。现在还有约 86 处这样写，组件落地时一并收掉。
- 兜底：`index.css` 的 base 层有一条 `:where(:focus-visible) { outline: 2px solid var(--focus-ring-color); outline-offset: 2px; }`，给没写焦点样式的可聚焦元素（链接、`tabIndex` 容器这类）补上键盘焦点外框。它的优先级为零，又在 base 层，组件层、工具层的类和不分层的 `.focus-ring` 都能盖过它；放在层外会反过来压住 `focus-visible:outline-none` 这类工具类。兜底不代替 `.focus-ring`，控件照样写。
- 选中状态不用 outline 表达。

## 状态表达

| 状态 | 表达 | 不能用 |
| --- | --- | --- |
| 强调操作 | `Button variant="tinted"`：强调淡底、强调色字、淡描边 | 实心强调底 |
| 选中 | 中性：列表行、开关按钮用 `--bg-selected`，分段选项用浮起的 `--bg-surface` 加 `--shadow-card`；主文字色、字重 500，需要时加对勾（D7） | 强调淡底（会和 `tinted` 混淆）、outline（会和焦点混淆） |
| 悬停 | `--bg-hover`，或 `secondary` 按钮的 `--bg-elevated` | 描边变色 |
| 焦点 | `.focus-ring` / `.focus-ring-inset` | 底色变化 |
| 禁用 | 原生 `disabled`，透明度 50% | 另一套禁用配色 |
| 错误 | `aria-invalid` 驱动的 danger 描边，加 danger 色文字说明 | 只靠颜色、不给文字 |

页面上还有 16 处选中态和 `tinted` 按钮长得一样（顶栏「变更 / 文件」开关、文件面板的预览 / 源码切换、巡检弹窗的频率选项等），5 处选中态和焦点长得一样，迁到分段切换、开关按钮、列表行时一起改。

## 组件契约

组件都在 `packages/renderer/src/components/ui/`（弹窗外壳、抽屉外壳与浮层栈在 `common/`）。页面只选属性，`className` 只用来摆放。各组件输出 `data-*` 属性，测试按它们和角色、名称断言，不绑定 Tailwind 类名；`data-state` 统一取值：选中类 `checked` / `unchecked`（复选框另有 `indeterminate`），弹层类 `open` / `closed`，搜索框 `filled` / `empty`。所有 `size` 默认 `md`。各组件的落地进度见[落地状态](#落地状态)。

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

- 属性：`value`、`onChange`、`options`（`value`、`label`、`icon`、`count`、`disabled`，页签另有 `id`、`controls`）、`kind`（`radio` 默认 / `tabs`）、`variant`（`tray` 默认 / `underline`）、`size`。
- 托盘 `--bg-app` 底、内边距 2、圆角 8；`md` 托盘 28、选项 24、12 号字，`lg` 托盘 32、选项 28、13 号字；选项圆角 6。托盘放在卡片或 `--bg-surface` 上，直接放在 `--bg-app` 的页面上会和底色融在一起。
- 选中：浮起的 `--bg-surface`（暗色主题 `--bg-elevated`）加 `--shadow-card` 与 0.5px 描边，主文字色；未选中 `--text-muted`。
- 键盘：只有当前项能用 Tab 进入；方向键、Home、End 移动并选中，循环，跳过禁用项。`kind="tabs"` 输出 `tablist` / `tab`，面板由调用方渲染并加 `role="tabpanel"`。
- `variant="underline"`：高 36，指示条用主文字色（D7）。
- 选项的焦点用 `.focus-ring-inset`：托盘只有 2px 间隙，外扩的焦点框放不下。

### 开关按钮

位置：`toggle-button.tsx` 的 `ToggleButton`。

自动换行、全部展开这类单个开关：外形同 `Button secondary`（取 `buttonShapeClass`），`pressed` 时输出 `aria-pressed="true"`，用 `--bg-selected` 底和主文字色；未按下时文字 `--text-secondary`，悬停变主文字色。`size`、`iconOnly` 同 Button，切换由调用方在 `onClick` 里做。

### 文本输入

位置：`input.tsx` 的 `Input`、`Textarea`，另导出 `inputClass()`、`textareaClass()`。

- `md` 高 28、圆角 6、左右 10；`lg` 高 32、圆角 8、左右 12。表单与设置页显式写 `size="lg"`。不设默认宽度，放进 Field 时随列宽拉满。
- 13/20；底色 `--bg-surface`（D8）；描边 `--shadow-control`；占位 `--text-faint`。
- 焦点 `.focus-ring-inset`；`aria-invalid` 时在描边外再叠一圈 `--danger-border`；禁用 50%。
- `Textarea` 默认 3 行，只能纵向拉伸。
- `variant="inline"`：无框的就地编辑，如任务抽屉里的标题。

### 搜索框

位置：`input.tsx` 的 `SearchInput`。

基于 Input `md`：左侧 14 的放大镜（`--text-faint`）；有内容时出现清除键（`Button secondary sm iconOnly`，读屏名称 `common.clearSearch`）；点清除键或按 Esc 都清空并回焦，内容已空时 Esc 交给外层浮层。受控、非受控都能用，清空时照常触发 `onChange`。`variant="popover"` 是弹层顶部的无框款，高 36、下边一条分隔线。`className` 加在外层，外层输出 `data-state`。

### 下拉选择

位置：`listbox.tsx` 的 `Select<T>`，另导出 `ListboxOption`、`listboxPopupClass`，供字体、CLI、模型选择器组合。

- 触发键与 Input 同高、同圆角，行尾 14 的下箭头；它是只读的 `role="combobox"`，焦点一直留在触发键上，用 `aria-activedescendant` 指向高亮项；焦点 `.focus-ring`，悬停 `--bg-elevated`。
- 弹层与触发键同宽，最高 320，圆角 8、`--shadow-pop`；选项高 28（触屏 44）、圆角 6、左右 8、13/20；高亮 `--bg-hover`，当前值在行尾打 14 的对勾。
- 键盘：↑↓、Home、End、Enter、Esc、首字母跳转，关闭后回焦；`aria-selected` 只表示当前值。
- 定位与浮层栈走 `usePopupLayer`，见[菜单](#菜单)。原生 `select` 的页面待换（D9）。

### 开关、复选与单选

- `Switch`（`switch.tsx`）：`md` 20×36 用于设置页，`sm` 16×28 用于工具栏（D10）。打开时轨道用主文字色，关闭时 `--border-strong`；不用强调色，因为强调色只给强调操作、链接和焦点（原则 3）。滑块随状态取色：打开时 `--bg-surface`；关闭时亮色主题 `--bg-surface`、暗色主题 `--text-primary`。焦点 `.focus-ring`，触屏点击区 44。
- `Checkbox`、`Radio`（`checkbox.tsx`）：原生元素，14 见方，`accent-color: var(--accent)`，焦点 `.focus-ring`；`children` 作为文字包在 label 里，间距 8；`Checkbox` 支持 `indeterminate`。

### 字段

位置：`field.tsx` 的 `Field`。

- 属性：`label`、`description`、`error`、`layout`（`column` 默认 / `row`，设置页的左右布局用 `row`）。
- 标签 13/20、字重 500、主文字色（D15），与控件间距 6；说明 12/16、`--text-muted`，在控件下方 4；错误 12/16、`--danger-fg`，出现时顶替说明。字段之间间距 16。
- 经 context 把 `id`、`aria-describedby`、`aria-invalid` 交给里面的控件，控件内调用 `useFieldControl` 接收，控件自己写的同名属性优先。分段、步进器这类不能被 `<label for>` 关联的控件改写 `aria-labelledby`。

### 步进器与数值

位置：`stepper.tsx` 的 `Stepper`、`NumberInput`。

- `Stepper`：高 32、圆角 8，两侧按钮 32 见方（焦点 `.focus-ring-inset`），数值 13/20 `tabular-nums`、最小宽 56，放在 `<output>` 里，变化时会播报；外层 `role="group"`；减、加键的读屏名称默认 `common.decrease` / `common.increase`。1 到 10 这类小范围数值用它。
- `NumberInput`：Input 加 `tabular-nums` 和 `unit` 后缀，隐藏系统的上下箭头（D16），单位经 `aria-describedby` 读出。

### 菜单

位置：`menu.tsx` 的 `Menu`、`MenuItem`、`MenuRadioItem`、`MenuSeparator`、`MenuLabel`。

- `Menu({ trigger, align, minWidth, 'aria-label' })`：`trigger` 是渲染函数，拿到触发键需要的属性（`aria-haspopup`、`aria-expanded` 等）。
- 菜单圆角 8、`--shadow-pop`、内边距 4，宽度随内容在 160 到 320 之间；项高 28（触屏 44）、圆角 6、左右 8、13/20，图标 14；分隔线 1px `--border-subtle`，上下 4。`MenuLabel` 只做视觉分组。
- 高亮跟着焦点走，悬停也会移动焦点，保证只有一项高亮；单选项的当前值在行尾打对勾；危险项写 `tone="danger"`，文字 `--danger-fg`；禁用项跳过。
- 键盘：用键盘打开时焦点落在第一项（按 ↑ 打开落在最后一项），用指针打开时落在菜单本身；方向键循环、Home、End、首字母跳转；Esc、Tab 或焦点移到外部时关闭，Esc 后焦点回到触发键。
- 定位与浮层栈：菜单、气泡弹层、下拉选择共用 `popup-layer.ts` 的 `usePopupLayer({ open, anchorRef, popupRef, onDismiss, align, fit, minWidth, maxWidth, maxHeight })`。`fit` 取 `content`（按内容定宽，默认）或 `anchor`（与触发键同宽）；它跟随触发键的尺寸变化，触发键滚出视口或被滚动容器裁掉时以 `hidden` 原因关闭；触发键在原生 `dialog` 或任何 `aria-modal` 容器里时，弹层挂进那个容器，否则挂到 body；叠在上面的浮层算在弹层之内，气泡里再开菜单不会把气泡关掉。层级 `--z-popover`。

### 弹窗

位置：`dialog.tsx` 的 `Dialog`、`DialogHeader`、`DialogBody`、`DialogFooter`，基于 `common/ModalShell.tsx`。

- `size`：`sm` 448、`md` 576（默认）、`lg` 672（D17）；最高 `min(90dvh, 100dvh - 2rem)`；圆角 12；遮罩 `--scrim`；阴影 `--shadow-pop`；层级 `--z-overlay`，`role="alertdialog"` 时 `--z-confirm`。
- `DialogHeader`：标题 h2、14/20、字重 600，左右 20、上下 14，标题 id 自动关联 `aria-labelledby`；右上角关闭键 `Button secondary md iconOnly`，读屏名称 `common.close`，和 Esc 走同一条路。
- `DialogBody`：左右 20、上下 16，内容在框内滚动。`DialogFooter`：上分隔线，左右 20、上下 12；按钮 `lg`，取消在前、强调操作在后；`hint` 放在左侧，如 Esc 提示。
- 行为由 ModalShell 负责：打开时焦点进入（优先 `initialFocusRef`），Esc 和点遮罩关闭（可被 `closeDisabled`、`onBeforeClose` 拦下），关闭后焦点回到触发处。ModalShell 另导出 `modalBackdropClass`、`modalPanelClass`。页面不再自己传遮罩类和面板类。

### 抽屉

位置：`common/DrawerShell.tsx`，另有 `DrawerHeader`。

- `size`：`sm` 360、`md` 480（默认）、`lg` 680、`xl` 920，档位照任务详情抽屉；窄于 640 时占满宽度，宽屏最多 92vw；遮罩 `--scrim`。
- `DrawerHeader`：高 48、左右 20、下分隔线，关闭键同弹窗，`actions` 放在关闭键左边。
- 非模态抽屉用 `role="region"` 承载 `aria-label`，读屏能读到名称。
- 覆盖在页面上的抽屉一律走 `DrawerShell`；变更抽屉和手机侧栏现在各自处理 Esc 和焦点，待迁。

### 确认弹窗

位置：`layout/ConfirmDialog.tsx`，结构用弹窗的部件。

- `role="alertdialog"`；打开后焦点落在取消键；Esc 关闭，点遮罩不关闭；没有右上角关闭键（D20）；层级 `--z-confirm`。
- 默认是非危险款，确认键 `tinted`；危险款显式写 `destructive`，确认键 `danger`，标题前带警示图标。描述 13/20，随弹窗主体。
- `stopKeyPropagation` 阻止键盘事件冒泡到页面的全局快捷键。全局快捷键的守卫用共用的 `BLOCKING_MODAL_SELECTOR`（同时认 `dialog` 和 `alertdialog`），不各自写选择器。

### 气泡弹层

位置：`popover.tsx` 的 `Popover({ 'aria-label', trigger, children, align, minWidth, maxWidth })`，`children` 可以写成 `(close) => …`。

非模态 `role="dialog"`，`aria-label` 必填；打开后焦点进入第一个控件，在首尾再按 Tab 会关闭并回到触发键；Esc 与点外部关闭，Esc 后焦点回到触发键；宽 240 到 360，最高 480；圆角 8、`--shadow-pop`、内边距 12；层级 `--z-popover`。选项列表不用气泡拼，用菜单或下拉选择。

### 提示

位置：`tooltip.tsx` 的 `Tooltip({ content, children, side })`，`children` 是单个元素。

- 悬停 500ms 后出现（`TOOLTIP_DELAY_MS`），键盘聚焦立即出现；指针离开后留 100ms，可以移到提示上；同一时间只显示一个；滚动、缩放窗口或按下触发元素时收起；第一下 Esc 只收起提示，不关外层弹窗；触屏不弹出。
- 12/16、圆角 6、内边距 8/4、最宽 240，反色底（主文字色底、`--bg-app` 字）；层级 `--z-tooltip`；用 `aria-describedby` 关联到触发元素。
- 图标按钮的说明与 `aria-label` 一致，关键信息不能只放在提示里。现有的 269 处原生 `title` 待迁（D21）。

### Toast

位置：`layout/ToastContainer.tsx`，提示由 store 的 `pushToast` 推送。

- 位置右上（D22），宽 320、圆角 8、`--shadow-pop`，层级 `--z-toast`；最多 3 条，4 秒内同样的提示去重；图标颜色取 `-fg`，标题 13/20、字重 500，说明 12/16。
- 读屏播报区常驻，没有提示时也渲染。info、success、warning 用 `role="status"`，4 秒后消失；错误用 `role="alert"`，不自动消失，常驻的错误排在上面。
- 悬停或聚焦任意一条，所有提示一起暂停计时（store 的 `pauseToasts` / `resumeToasts`），免得别的提示消失、列表上移。
- `action?: { label, onClick }` 放一个操作，用 `Button secondary sm`；带操作的提示仍按语气决定是否自动消失。

### 行内提示与横幅

位置：`notice.tsx` 的 `Notice`、`Banner`。

- `tone`：`neutral`、`info`、`warn`、`danger`、`ok`；另有 `title`、`action`、`icon`（传 `null` 不显示图标）。`danger` 用 `role="alert"`，其余用 `status`。
- `Notice`：淡色底框（D23），底色与描边取状态令牌；圆角 8、左右 12、上下 8，单行高 34；图标 14、颜色取 `-fg`；12/16。放 `Button sm` 时用 `-my-1` 抵消，不撑高。
- `Banner`：通栏，左侧 3px 色条（neutral 用 `--border-strong`），`--bg-surface` 底，左右 12、上下 8；图标 16、颜色取 `-fg`；标题 12/16、字重 600；按钮用 `Button`。

### 卡片

位置：`card.tsx` 的 `Card`；整张卡可点时，在 `button` 或 `a` 上用 `cardClass()`。

圆角 12（D6），`--border-subtle` 描边，`--shadow-card`，内边距 16（`density="compact"` 时 12）。`interactive` 时悬停换 `--border-default` 与 `--shadow-card-hover`，不上移（D24）。`tone` 取状态色，在顶部画 2px 状态条：用内阴影画，不占布局，取 `-dot` 令牌。

### 列表行与树

位置：`list-row.tsx` 的 `ListRow`、`TreeItem`，另导出 `listRowClass()`。

- `ListRow`：高 36，`density="compact"` 时 28；左右 8，圆角 6，触屏 44。未选中文字 `--text-secondary`，悬停 `--bg-hover` 加主文字色；选中 `--bg-selected`、主文字色、字重 500（D7）；焦点 `.focus-ring-inset`。`as` 为 `button`（默认）或 `div`；role 为 option、treeitem、row、gridcell、tab 时用 `aria-selected` 表示选中，其余用 `aria-current`。
- `TreeItem`：加 `level`（从 1 开始，每层缩进 12）与 `expanded`，输出 `aria-level`、`aria-expanded`；叶子节点不传 `expanded`，箭头位置留空对齐。要放在 `role="tree"` 的容器里，方向键与展开由容器负责。

### 徽标与胶囊

位置：`badge.tsx` 的 `Badge`、`CountBadge`、`StatusDot`；状态色的取值类型在 `tone.ts`。

- `Badge`：`tone` 取 `neutral`、`accent`、`ok`、`warn`、`danger`、`info`；高 20、12/16、左右 6、圆角 4。
- `CountBadge`：`count`、`max`（超出显示「99+」）、`tone`；高 16、11 号字、最小宽等于高、全圆角，只放数字。
- `StatusDot`：6 见方；`tone` 另有 `neutral`（`--text-faint`，用于空闲、未安装这类没有状态色的情况）；不给 `label` 时对读屏隐藏，给了就是 `role="img"`。窗格状态的点与文字统一从 `PANE_STATUS_META` 取，迁移时补上运行中的呼吸动画。

### 空状态

位置：`empty-state.tsx` 的 `EmptyState({ kind, icon, title, description, action })`。

无框，上下 32；20 的图标放在 32 的圆底里（`--bg-elevated`，失败类的图标用 `--danger-fg`）；图标到标题 12，标题 14/20、字重 500，标题到说明 4；说明 12/16、`--text-secondary`、最宽 32em，说明到操作 16；操作用 `Button secondary md`，确实需要强调时用 `tinted`。`kind` 取 `empty`（空集合，给创建入口）、`no-results`（无结果，给清除筛选）、`error`（失败，给重试和原因），各有默认图标。

### 加载

位置：`spinner.tsx` 的 `Spinner({ size, label })`。

`role="status"`，读屏文字默认 `common.loading`（「正在加载…」）；尺寸 12、14（默认）、16；减弱动态效果交给全局规则。表示进行中的文字统一写「正在…」。骨架屏暂不引入（D25）。

### 代码、差异与终端

- 代码区与差异统一 12/20 等宽，行号 11 号；背景 `--bg-app`（D26）。增删行底色待抽成 `--diff-add-*`、`--diff-del-*` 令牌，现在还是色板色和 rgb。
- `UnifiedDiffViewer` 的自动换行开关待换成 `ToggleButton`。
- HTML 预览的 iframe 写死白底，保留（按原文件渲染），登记为例外。
- 终端字号默认跟随界面字号，行高与配色由设置和 `presets.ts` 管。

### 页头与分组标题

位置：`page-header.tsx` 的 `PageHeader({ title, subtitle, actions })`、`SectionLabel({ as })`。

- `PageHeader`：标题 h1、16/24、字重 600；副标题 12/16、`--text-secondary`，与标题间距 4；`actions` 在右侧，用 `lg` 按钮。外层是 `div` 而不是 `header`，避免在页面顶层变成 banner 地标。
- `SectionLabel`：默认 h2，12/16、字重 500、`--text-secondary`，不用全大写。
- 设置页限宽、看板与面板是否补页头见 D27。

## 页面规则

### 窄屏与触屏

- 手机判定（768px）收成一个钩子，现在 `App.tsx`、`SidebarRail.tsx`、`AlertsPopover.tsx` 各写一遍。窄于 768 时侧栏变成抽屉。
- 触屏只用 `pointer-coarse:` 前缀，点击区 44；不写 `[@media(pointer:coarse)]:`，也不拿宽度代替触屏判断。
- 容器查询的断点收成 26、34、40、46rem 四档（现在有 27 种取值）。
- iOS 安全区与输入框 16 号字见 D28。

### 三端差异

- 窗口装饰的留位（macOS 红绿灯 78px、Windows 标题栏覆盖区）只在 `windowChrome.ts` 定义，由 TS 注入 CSS 变量，CSS 不再另写一份数值。
- 快捷键文案只经 `shortcuts.ts` 的一个格式化函数输出：macOS 写 `⌘K`，其他平台写 `Ctrl+K`。现在有 4 处各自拼写，格式互不相同。
- 拖拽区类名不带平台名（现在 `mac-titlebar-no-drag` 被当通用类用了 13 处）。
- 改窗口装饰、侧栏、顶栏、快捷键、终端渲染时，测试覆盖 `linux`、`darwin`、`win32` 三种平台；现在缺 Linux 的标题栏测试。

## 文案

- 中英双语都改，键由类型保证对齐，见 [AGENTS.md](../AGENTS.md)。
- 中文：中文与西文、数字之间加空格；全角标点；称「你」；不用感叹号；直接说能力、范围和后果，不夸张、不拟人。
- 省略号一律用「…」，进行中一律写「正在…」（现在 `settings.*` 里还有 10 条用 `...`）。
- 英文按钮的大小写见 D29。

## 验收

1. **测试**：受影响的单元测试通过，断言按角色、名称和 `data-*` 写，不绑定 Tailwind 类名；完整验证 `pnpm typecheck && pnpm test && pnpm build` 通过，`test/design-system.test.ts` 通过。
2. **规范页**：切换亮暗主题和最小、最大两档界面字号，检查改过的组件的状态、对齐和对比度。
3. **页面截图**：改动前后各截一套，亮暗各一张，交用户验收。截图和过程材料不提交。
4. **隔离**：浏览器检查一律起隔离的临时 daemon（`port: 0`、`dbPath: ':memory:'`、临时 `dataDir`），不碰本机 `127.0.0.1:24042` 上正在运行的 24hours。

## 落地状态

| 组件或令牌 | 位置 | 状态 |
| --- | --- | --- |
| 令牌：状态色、遮罩、弹出阴影、缓动、层级、选中底、字号阶梯、焦点兜底 | `index.css` | 已建；页面上的旧写法待迁 |
| 按钮 | `ui/button.tsx` | 已建，页面已迁；设置页改版合入的文件待补迁（见[待排期改进](ux-walkthrough.md#待排期改进)） |
| 开关按钮、分段切换、文本输入、搜索框、下拉选择、字段、步进器与数值、开关、复选与单选 | `ui/` | 已建；开关已迁到 `ui/switch.tsx`，其余页面待迁 |
| 弹窗、抽屉、确认弹窗、Toast | `ui/dialog.tsx`、`common/ModalShell.tsx`、`common/DrawerShell.tsx`、`layout/ConfirmDialog.tsx`、`layout/ToastContainer.tsx` | 已建；确认弹窗和 Toast 已按契约改好，其余弹窗与抽屉待迁 |
| 菜单、气泡弹层、提示 | `ui/menu.tsx`、`ui/popover.tsx`、`ui/tooltip.tsx`、`ui/popup-layer.ts` | 已建；页面待迁 |
| 行内提示与横幅、卡片、列表行与树、徽标、空状态、加载、页头与分组标题 | `ui/` | 已建；页面待迁 |
| 品牌图标 | `common/BrandIcon.tsx`、`common/CliBrandIcon.tsx` | 已改：有 `size`，随界面字号缩放，规范页能正常显示 |

组件建好以后，按目录把页面上的旧写法迁到组件，并扩展 `test/design-system.test.ts`，拦下回退的写法。

## 待定

| 编号 | 事项 | 选项 | 建议 |
| --- | --- | --- | --- |
| D1 | 默认界面字号 | 12 / 13 | 已定：13，与控件字号一致（AffectUI 也是 13），设置页改版已经实现 |
| D2 | 界面字体 | Geist / 系统字体栈 | 先保留 Geist，按 1x、2x 实测中英混排的偏移后再定 |
| D3 | `sm` 按钮字号 | 12 / 13 | 13：12 号汉字放在 24 高的框里会上下差 1px（2026-12-10 定为 12，待复量） |
| D4 | 三档次要文字色拉开 | 维持 / 参照 AffectUI 62%、45% | 拉开：亮色主题的 muted 与 faint 现在几乎同色。按建议试过，没有实现：45% 的 faint 在 11 套主题上都不到 4.5:1，62% 的 muted 在两套 Everforest 上也不到，见[来由](#来由) |
| D5 | 描边改为 0.5px 发丝线加轻阴影 | 维持 1px / 改 | 改：设置页改版已经这样做 |
| D6 | 普通卡片圆角 | 8 / 12 | 12：与设置卡片、弹窗一致（按建议实现，可改） |
| D7 | 选中态改为中性；下划线页签指示条颜色 | 中性 / 维持强调淡底；指示条用强调色或主文字色 | 中性；指示条用主文字色（按建议实现，可改） |
| D8 | 输入框底色 | `--bg-surface` / `--bg-app` | `--bg-surface`：与 `secondary` 按钮、设置页一致（按建议实现，可改） |
| D9 | 原生 `select` | 保留 / 全部换成 listbox | 换：原生弹出菜单由系统绘制，三端外观不同（组件已建，页面待换） |
| D10 | 开关尺寸 | 两档 / 只留一档 | 两档：标准用于设置页，紧凑用于工具栏（按建议实现，可改）；打开态用主文字色，见[来由](#来由) |
| D11 | 缓动曲线 | ULegal `(0.22,1,0.36,1)` / 现有 `(0.16,1,0.3,1)` | ULegal 的曲线（按建议实现，可改） |
| D12 | 层级数值 | 上表 / 另定 | 上表（按建议实现，可改） |
| D13 | 图标描边 | 2（lucide 默认）/ 1.5（ULegal） | 保持 2 |
| D14 | 间距阶梯 | 4、8、12、16、24 / 另定 | 采用；卡片内边距由 14 改为 16 |
| D15 | 字段标签 | 13/20 主文字色 / 12/16 次要色 | 13/20 主文字色（按建议实现，可改） |
| D16 | 数值输入的上下箭头 | 保留 / 隐藏 | 隐藏，三端一致，用步进器代替（按建议实现，可改） |
| D17 | 弹窗 512 宽度档 | 保留 / 去掉 | 去掉（按建议实现，可改） |
| D18 | 状态色是否随主题取值 | 固定 / 随主题 | 先固定，令牌建好后再看各主题对比度（按建议实现，可改） |
| D19 | 优先级配色；violet、cyan、sky 类别色 | 改中性 / 保留 | 优先级改中性，类别色去掉 |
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
- **ULegal 做法里没有采用的部分**：不去掉 Tailwind、不用文件内 CSS 字符串写组件（24hours 的 11 套主题都建立在 Tailwind 加 CSS 变量上，重写代价大、收益小）；不引入 AffectUI 源码，也就不需要导入脚本、来源锁和颜色桥接；弹窗继续用自己的 `ModalShell`，不引入 Radix。
