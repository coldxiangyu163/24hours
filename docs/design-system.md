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
| 表面 | `--bg-app` · `--bg-rail` · `--bg-surface` · `--bg-elevated` · `--bg-hover` · `--bg-terminal` | 页面底 · 侧栏与顶栏 · 卡片、弹窗、`secondary` 按钮底 · 卡内静态底、选中底 · 悬停底 · 终端底 |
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

令牌已按上表建好，页面待迁：确认弹窗和 Toast 还各自写死 `z-[60]`（同层），手机侧栏用了阶梯外的 60、70、75，菜单和下拉用的是 `--z-overlay`。原来的 `--z-toast` 是 60，没有地方引用，改成 70 不影响现有页面。

### 图标

- 通用图标用 lucide，尺寸三档 12、14、16，写 `size-3`、`size-3.5`、`size-4`，不写 `h-N w-N`；描边用默认值（D13）。按钮里的图标尺寸和颜色由组件统一，不另写。
- 品牌图标（`BrandIcon`、`CliBrandIcon`）原样使用，尺寸固定几档，不着色。

### 间距

以 4 为基准：4、8、12、16、24（D14）。2 和 6 只用在控件内部，例如图标与文字之间的 6。控件的高度由 `h-6/7/8` 定，不靠上下内边距撑出来。页面内边距窄屏 16、640px 以上 20，块与块之间 16。

## 焦点

- 按钮和其他点击控件用 `.focus-ring`：2px 外圈，间隔 2px，只在键盘操作时出现（`:focus-visible`）。
- 文字输入框（`input`、`textarea`）和列表行用 `.focus-ring-inset`：外圈压在边框上，只有一层。输入框一获得焦点就会触发 `:focus-visible`，用外扩的 `.focus-ring` 会和边框变色叠成两层。
- 只用这两个类。不写 `focus:outline-none` 和 `outline-none` 加 `ring` 的组合：高对比度模式会清掉 ring 阴影、改掉边框色，只有 outline 能留住焦点提示。现在还有约 86 处这样写，组件落地时一并收掉。
- 兜底：`index.css` 的 base 层有一条 `:where(:focus-visible) { outline: 2px solid var(--focus-ring-color); outline-offset: 2px; }`，给没写焦点样式的可聚焦元素（链接、`tabIndex` 容器这类）补上键盘焦点外框。它的优先级为零，又在 base 层，组件层、工具层的类和不分层的 `.focus-ring` 都能盖过它；放在层外会反过来压住 `focus-visible:outline-none` 这类工具类。兜底不代替 `.focus-ring`，控件照样写。
- 选中状态不用 outline 表达。

## 状态表达

| 状态 | 表达 | 不能用 |
| --- | --- | --- |
| 强调操作 | `Button variant="tinted"`：强调淡底、强调色字、淡描边 | 实心强调底 |
| 选中 | 中性：`--bg-elevated` 或浮起的 `--bg-surface` 加 `--shadow-card`，主文字色、字重 500，需要时加对勾（D7） | 强调淡底（会和 `tinted` 混淆）、outline（会和焦点混淆） |
| 悬停 | `--bg-hover`，或 `secondary` 按钮的 `--bg-elevated` | 描边变色 |
| 焦点 | `.focus-ring` / `.focus-ring-inset` | 底色变化 |
| 禁用 | 原生 `disabled`，透明度 50% | 另一套禁用配色 |
| 错误 | `aria-invalid` 驱动的 danger 描边，加 danger 色文字说明 | 只靠颜色、不给文字 |

现在有 16 处选中态和 `tinted` 按钮长得一样（顶栏「变更 / 文件」开关、文件面板的预览 / 源码切换、巡检弹窗的频率选项等），5 处选中态和焦点长得一样，分段切换与开关按钮组件建好时一起改。

## 组件契约

### 按钮（已实现）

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
- 需要按钮外观的非 `button` 元素用 `buttonClass({ variant, size })`；`CopyButton` 内部就是 `Button`，同样只接受摆放类。
- 不是按钮的不用 `Button`：菜单项、页签、分段与单选选项、开关按钮、列表行、卡片、标签与筛选胶囊、链接。

### 分段切换与页签（待建 `ui/segmented-control`）

- 托盘 `--bg-app` 底、无边框、内边距 2、圆角 8；选项圆角 6。
- `lg`：托盘高 32、选项 28、13 号字；`md`：托盘高 28、选项 24、12 号字，与按钮同档。
- 选中：浮起的 `--bg-surface` 加 `--shadow-card` 和 0.5px 描边，主文字色；未选中 `--text-muted`。
- 默认是 `radiogroup`，方向键、Home、End 移动并选中；`kind="tabs"` 时输出 `tablist` / `tab`，面板由调用方渲染并加 `role="tabpanel"`。
- 下划线页签高 36，指示条颜色见 D7。
- 现在托盘有 6 种写法（外高 26–42、选项 20–32、字号 10–12），单选分段都用 `aria-pressed`，部分页签不能用方向键切换。

### 开关按钮（待建 `ui/toggle-button`）

自动换行、全部展开这类单个开关：外形同 `Button secondary`，`aria-pressed` 为真时用 `--bg-elevated` 底和主文字色，不用强调淡底。尺寸与按钮同档。

### 文本输入（待建 `ui/input`、`ui/textarea`）

- `md`：高 28、圆角 6、左右 10；`lg`：高 32、圆角 8、左右 12。表单与设置页默认用 `lg`；不设 24 这一档。
- 字号 13/20；描边 `--shadow-control`；底色见 D8；占位 `--text-faint`。
- 焦点只用 `.focus-ring-inset`；`aria-invalid` 时描边换成 danger；禁用 50%。
- `textarea` 最矮 3 行，只能纵向拉伸。
- 任务抽屉里无框的就地编辑单独作为一款（`variant="inline"`）。
- 现在文字类控件有 31 种组合，`INPUT_CLASS` 抄了 6 份；写了 `aria-invalid` 的 16 处里只有 6 处能看出错误。

### 搜索框（待建 `ui/search-input`）

基于 Input `md`：左侧 14 的放大镜（`--text-faint`）；有内容时才出现清除键（`Button secondary sm iconOnly`）；点清除键或按 Esc 都清空并回焦，内容已空时 Esc 交给外层浮层。弹层顶部用无框款，下边加分隔线。

### 下拉选择（待建 `ui/listbox`）

- 触发器与 Input 同高、同圆角，行尾 14 的下箭头。
- 弹层圆角 8、`--shadow-pop`；选项高 28（触屏 44）、圆角 6、13/20；高亮用 `--bg-hover`，当前值在行尾显示 14 的对勾。
- 键盘：↑↓、Home、End、Enter、Esc、回焦；`aria-selected` 只表示当前值，不跟着键盘高亮走。
- 定位统一走 `placePopup.ts`。字体选择、CLI 选择、模型选择都在它上面组合；原生 `select` 的去留见 D9。

### 开关、复选与单选

- `Switch`（现在在 `common/`，迁到 `ui/switch`）：标准 20×36，紧凑 16×28（D10）；打开时 `--accent` 实底；焦点用 `.focus-ring`；触屏点击区 44。
- 复选框与单选框用原生元素：14 见方，`accent-color: var(--accent)`，焦点 `.focus-ring`，与文字间距 8。现在 `accent-color` 有 4 种写法。

### 字段（待建 `ui/field`）

- 标签 13/20、字重 500、`--text-primary`（D15），与控件间距 6。
- 说明 12/16、`--text-muted`，在控件下方 4；错误 12/16、danger 色，出现时顶替说明的位置。
- 用 `useId` 自动写好 `htmlFor`、`aria-describedby`、`aria-invalid`；字段之间间距 16。
- 设置页的左右布局用 `layout="row"`。
- 现在有 10 个标签没有关联控件，读屏读不出名称；说明文字大多没有经 `aria-describedby` 关联。

### 步进器与数值（待建 `ui/stepper`、`ui/number-input`）

- 步进器：高 32、圆角 8，两侧按钮 32 见方，数值 13/20 `tabular-nums`、最小宽 56，外层 `role="group"`。1 到 10 这类小范围数值用步进器。
- 数值输入：Input 加 `tabular-nums` 和单位后缀；系统的上下箭头是否隐藏见 D16。

### 菜单（待建 `ui/menu`）

- 部件：`MenuItem`、`MenuRadioItem`、`MenuSeparator`、`MenuLabel`。
- 菜单圆角 8、`--shadow-pop`、内边距 4；项高 28（触屏 44）、圆角 6、左右 8、13/20，图标 14；分隔线 1px `--border-subtle`，上下 4。
- 高亮跟着焦点走，悬停用同一个底色 `--bg-hover`；单选项当前值在行尾打对勾。危险项写 `data-tone="danger"`，文字用 danger 色。
- 键盘：方向键循环，Home、End，首字母跳转；Esc 和 Tab 关闭菜单并把焦点送回触发键。触发键带 `aria-haspopup` 和 `aria-expanded`。
- 定位统一走 `placePopup.ts`（加 `align` 参数），进浮层栈。现在有 5 份近似的定位代码，顶栏小队菜单没有 `role=menu`、不支持方向键。

### 弹窗（`ModalShell` 已实现，待建 `ui/dialog` 统一结构）

- 宽度三档：`sm` 448、`md` 576、`lg` 672（512 这一档的去留见 D17）；最高 `min(90dvh, 100dvh - 2rem)`；圆角 12。
- 头部：标题 h2、14/20、字重 600，左右 20、上下 14；右上角关闭键 `Button secondary md iconOnly`，读屏名称统一用 `common.close`。
- 主体：左右 20、上下 16，内容在框内滚动。
- 底部：上分隔线，左右 20、上下 12；按钮 `lg`，取消在前、强调操作在后；左侧可放 Esc 提示。
- 行为：打开时焦点进入（优先 `initialFocusRef`），Esc 和点遮罩关闭（可被 `closeDisabled`、`onBeforeClose` 拦下），关闭后焦点回到触发处；触发处已卸载时由调用方指定回落位置。
- 页面不再传遮罩类和面板类。现在宽度有 4 种、最高 5 种、头部内边距 3 种，底部有 3 种写法。

### 抽屉（`DrawerShell` 已实现）

- 覆盖在页面上的抽屉一律走 `DrawerShell`：头部高 48、左右 20，关闭键同弹窗；非模态抽屉也必须有 `aria-label`。
- 现在有三套抽屉写法：任务详情用 `DrawerShell`，变更抽屉和手机侧栏各自处理 Esc 和焦点，要收进来。

### 确认弹窗（`ConfirmDialog` 已实现）

- `role="alertdialog"`；打开后焦点落在取消键；Esc 关闭，点遮罩不关闭；右上角关闭键的去留见 D20。
- 默认是非危险款，确认键 `tinted`；危险款显式写 `destructive`，确认键 `danger`。现在默认是危险款，13 处调用都没显式写。
- `manageFocus` 实际只阻止键盘事件冒泡，改名为 `stopKeyPropagation`。

### 气泡弹层（待建 `ui/popover`）

非模态 `role="dialog"`，`aria-label` 必填；Esc 与点外部关闭，Esc 后焦点回到触发键；进浮层栈；圆角 8、`--shadow-pop`、内边距 12。选项列表不用气泡拼，用菜单或下拉。

### 提示（Tooltip）

现在只用原生 `title`（269 处，常和 `aria-label` 重复）。图标按钮的说明与 `aria-label` 一致，关键信息不能只放在提示里。是否自建 Tooltip 见 D21。

### Toast（`ToastContainer` 已实现）

- 位置右上（D22），宽 320、圆角 8、`--shadow-pop`，层级 `--z-toast`；最多 3 条，4 秒内同样的提示去重。
- 读屏播报区常驻（容器为空也渲染）；成功和普通提示用 `status`，4 秒后消失，悬停或聚焦时暂停计时；错误用 `alert`，不自动消失。
- 可以放一个操作，用 `Button secondary sm`。

### 行内提示与横幅（待建 `ui/notice`、`ui/banner`）

- `Notice`：`tone` 分 neutral、info、warn、danger、ok；圆角 8、左右 12、上下 8；图标 14；文字 12/16；错误用 `alert`，其余用 `status`；可以放 `Button sm`。风格见 D23。
- `Banner`：通栏，左侧色条加 `--bg-surface` 底（照 `SecurityBanners`），按钮用 `Button`。
- 现在 rose 框有 12 种写法、amber 框有 14 种，横幅里的按钮是手写的。

### 卡片（待建 `ui/card`）

- 圆角见 D6，`--border-subtle` 描边，`--shadow-card`，内边距 16（紧凑 12）。
- 可点的卡悬停时换 `--border-default` 与 `--shadow-card-hover`，是否上移 1px 见 D24。
- 状态顶条用 `data-tone` 取状态色令牌，不写 rgb。
- 现在卡片圆角有 8、10、12 三种，悬停效果三种。

### 列表行与树（待建 `ui/list-row`）

- 行高 28（紧凑，文件树）或 36（列表），左右 8，圆角 6，触屏 44；树每层缩进 12。
- 悬停 `--bg-hover`；选中见[状态表达](#状态表达)；焦点 `.focus-ring-inset`。
- 现在选中态有 5 种、悬停底色 3 种。

### 徽标与胶囊（待建 `ui/badge`）

- `Badge`：`tone` 分 neutral、accent、ok、warn、danger、info；高 20、12/16、左右 6、圆角 4（`rounded-sm`）。
- `CountBadge`：高 16、11 号字、最小宽等于高、全圆角，只放数字。
- `StatusDot`：6 见方圆点，颜色取 `-dot` 令牌；窗格状态的点与文字统一从 `PANE_STATUS_META` 取。
- 现在徽标形状有 29 种写法、计数徽标高度 4 种；`PRIORITY_META` 里的样式类没有地方在用。

### 空状态（待建 `ui/empty-state`）

- 无框，上下 32；20 的图标放在 32 的圆底里；标题 14/20、字重 500；说明 12/16、`--text-secondary`、最宽 32em；操作用 `Button secondary md`，确实需要强调时用 `tinted`。
- 按原因分三类：空集合（给创建入口）、无结果（给清除筛选）、失败（给重试和原因）。
- 现在至少有 8 种写法（虚线框、实线框、无框，上下 32–64，图标 16–24）。

### 加载（待建 `ui/spinner`）

`Spinner`：`role="status"` 加读屏文字，默认 14；减弱动态效果交给全局规则。文字统一写「正在…」。骨架屏见 D25。

### 代码、差异与终端

- 代码区与差异统一 12/20 等宽；背景见 D26。增删行底色抽成 `--diff-add-*`、`--diff-del-*` 令牌。
- HTML 预览的 iframe 现在写死白底，保留（按原文件渲染），在规范里登记为例外。
- 终端字号默认跟随界面字号（已定，设置页改版分支实现），行高与配色由设置和 `presets.ts` 管。

### 页头与分组标题（待建 `ui/page-header`、`ui/section-label`）

- `PageHeader`：标题 h1、16/24、字重 600；副标题 12/16、`--text-secondary`，与标题间距 4；操作在右侧，用 `lg` 按钮。
- `SectionLabel`：12/16、字重 500、`--text-secondary`，不用全大写。
- 现在标题层级 h1、h2、h3 混用，分组小标题有 4 种写法；设置页限宽与看板、面板是否补页头见 D27。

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
| 按钮 | `ui/button.tsx` | 已实现；设置页改版分支在改的文件待补迁（见[待排期改进](ux-walkthrough.md#待排期改进)） |
| 弹窗外壳、抽屉外壳、浮层栈 | `common/ModalShell.tsx`、`DrawerShell.tsx`、`overlayStack.ts` | 已实现；统一结构的 `ui/dialog` 待建 |
| 确认弹窗、Toast | `layout/ConfirmDialog.tsx`、`layout/ToastContainer.tsx` | 已实现；契约里的行为差异待改 |
| 开关 | `common/Switch.tsx` | 已实现；迁到 `ui/switch` 待做 |
| 状态色、遮罩、弹出阴影、缓动、层级令牌，焦点兜底 | `index.css` | 已建；页面上的旧写法待迁 |
| 字号行高阶梯 | `index.css` `@theme` | 已建；`Button` 已改用，页面上的旧写法待迁 |
| 分段切换、开关按钮、输入、搜索框、下拉、字段、步进器、菜单、气泡、提示框、横幅、卡片、列表行、徽标、空状态、加载、页头 | `ui/` | 待建 |

令牌已建好。建议接下来先表单与选择（输入、分段、开关按钮、下拉、字段），然后浮层（菜单、弹窗结构、气泡、提示框），最后展示（卡片、列表行、徽标、空状态、页头）。每建一个组件，同一次改动里迁完页面上的旧写法，并在规范页补样本。

## 待定

| 编号 | 事项 | 选项 | 建议 |
| --- | --- | --- | --- |
| D1 | 默认界面字号 | 12 / 13 | 已定：13，与控件字号一致（AffectUI 也是 13），设置页改版已经实现 |
| D2 | 界面字体 | Geist / 系统字体栈 | 先保留 Geist，按 1x、2x 实测中英混排的偏移后再定 |
| D3 | `sm` 按钮字号 | 12 / 13 | 13：12 号汉字放在 24 高的框里会上下差 1px（2026-12-10 定为 12，待复量） |
| D4 | 三档次要文字色拉开 | 维持 / 参照 AffectUI 62%、45% | 拉开：亮色主题的 muted 与 faint 现在几乎同色。按建议试过，没有实现：45% 的 faint 在 11 套主题上都不到 4.5:1，62% 的 muted 在两套 Everforest 上也不到，见[来由](#来由) |
| D5 | 描边改为 0.5px 发丝线加轻阴影 | 维持 1px / 改 | 改：设置页改版已经这样做 |
| D6 | 普通卡片圆角 | 8 / 12 | 12：与设置卡片、弹窗一致 |
| D7 | 选中态改为中性；下划线页签指示条颜色 | 中性 / 维持强调淡底；指示条用强调色或主文字色 | 中性；指示条用主文字色 |
| D8 | 输入框底色 | `--bg-surface` / `--bg-app` | `--bg-surface`：与 `secondary` 按钮、设置页一致 |
| D9 | 原生 `select` | 保留 / 全部换成 listbox | 换：原生弹出菜单由系统绘制，三端外观不同 |
| D10 | 开关尺寸 | 两档 / 只留一档 | 两档：标准用于设置页，紧凑用于工具栏 |
| D11 | 缓动曲线 | ULegal `(0.22,1,0.36,1)` / 现有 `(0.16,1,0.3,1)` | ULegal 的曲线（按建议实现，可改） |
| D12 | 层级数值 | 上表 / 另定 | 上表（按建议实现，可改） |
| D13 | 图标描边 | 2（lucide 默认）/ 1.5（ULegal） | 保持 2 |
| D14 | 间距阶梯 | 4、8、12、16、24 / 另定 | 采用；卡片内边距由 14 改为 16 |
| D15 | 字段标签 | 13/20 主文字色 / 12/16 次要色 | 13/20 主文字色 |
| D16 | 数值输入的上下箭头 | 保留 / 隐藏 | 隐藏，三端一致，用步进器代替 |
| D17 | 弹窗 512 宽度档 | 保留 / 去掉 | 去掉 |
| D18 | 状态色是否随主题取值 | 固定 / 随主题 | 先固定，令牌建好后再看各主题对比度（按建议实现，可改） |
| D19 | 优先级配色；violet、cyan、sky 类别色 | 改中性 / 保留 | 优先级改中性，类别色去掉 |
| D20 | 确认弹窗右上角关闭键 | 保留 / 去掉 | 去掉（ULegal 做法，取消键已经承担关闭） |
| D21 | 自建 Tooltip 替换 `title` | 自建 / 维持 | 自建，排在浮层组件之后 |
| D22 | Toast 位置 | 右上 / 右下 | 保持右上 |
| D23 | 行内提示风格 | 淡色底框 / 中性卡片、只给图标着色 | 淡色底框 |
| D24 | 可点卡片悬停时上移 1px | 上移 / 不移 | 不移，只换描边和阴影 |
| D25 | 骨架屏 | 引入 / 不引入 | 暂不引入 |
| D26 | 代码区背景 | `--bg-surface` / `--bg-app` | `--bg-app` |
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
- **2026-12-10 补全规范**：按令牌、焦点、组件契约、页面规则、文案、验收的结构写全，数值来自对现有代码的统计和 ULegal 规范；还没拍板的列入[待定](#待定)。
- **ULegal 做法里没有采用的部分**：不去掉 Tailwind、不用文件内 CSS 字符串写组件（24hours 的 11 套主题都建立在 Tailwind 加 CSS 变量上，重写代价大、收益小）；不引入 AffectUI 源码，也就不需要导入脚本、来源锁和颜色桥接；弹窗继续用自己的 `ModalShell`，不引入 Radix。
