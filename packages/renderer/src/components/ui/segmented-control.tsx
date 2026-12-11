import { useEffect, useRef, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from 'react';
import { useFieldControl } from './field';
import { mergeRefs, type DataAttributes } from './refs';

// 分段切换与页签，规则见 docs/design-system.md「分段切换与页签」。
// 默认是单选组（radiogroup / radio）；kind="tabs" 输出 tablist / tab，面板由调用方渲染并加 role="tabpanel"。
// 只有当前项可以 Tab 进入；方向键、Home、End 移动焦点并直接选中，跳过禁用项。
// 选中态是中性的（D7）：托盘款浮起一块底色加阴影和 0.5px 描边；下划线款用主文字色的指示条。
// 选项多到放不下时托盘横向滚动，不撑破容器；滚动条隐藏，方向键移到的选项会被滚进可见范围，竖向滚轮也转成横向滚动。

export type SegmentedControlSize = 'md' | 'lg';
export type SegmentedControlKind = 'radio' | 'tabs';
export type SegmentedControlVariant = 'tray' | 'underline';

/** 选项上的 data-*（含 data-testid）原样写到选项按钮上 */
export interface SegmentedOption<T extends string = string> extends DataAttributes {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  /** 计数，跟在文字后面，11 号等宽数字 */
  count?: number;
  disabled?: boolean;
  /** kind="tabs" 时页签的 id，供面板写 aria-labelledby */
  id?: string;
  /** kind="tabs" 时对应面板的 id（aria-controls） */
  controls?: string;
  title?: string;
  /** 双击，比如双击页签重命名 */
  onDoubleClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  /** 拖动源：可以拖起这个选项，比如拖动页签排序 */
  draggable?: boolean;
  onDragStart?: (event: DragEvent<HTMLButtonElement>) => void;
  onDragEnd?: (event: DragEvent<HTMLButtonElement>) => void;
  /** 拖放目标：把东西拖到某个页签上 */
  onDragEnter?: (event: DragEvent<HTMLButtonElement>) => void;
  onDragOver?: (event: DragEvent<HTMLButtonElement>) => void;
  onDragLeave?: (event: DragEvent<HTMLButtonElement>) => void;
  onDrop?: (event: DragEvent<HTMLButtonElement>) => void;
  /** 这个选项的按钮节点 */
  ref?: Ref<HTMLButtonElement>;
}

export interface SegmentedControlProps<T extends string = string> {
  value: T;
  onChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  kind?: SegmentedControlKind;
  variant?: SegmentedControlVariant;
  /** 托盘款的尺寸，与按钮同档：md 托盘 28、选项 24、12 号字；lg 托盘 32、选项 28、13 号字。下划线款固定 36 高 */
  size?: SegmentedControlSize;
  disabled?: boolean;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'data-testid'?: string;
  /** 指向能用 Tab 进入的那个选项（当前值，或第一个可用项），用来聚焦这组控件 */
  ref?: Ref<HTMLButtonElement>;
  /** 只用来摆放 */
  className?: string;
}

// 托盘：--bg-tray 底、无边框、内边距 2、圆角 8；按内容宽，放进纵向弹性布局（Field）时不被拉宽。
// 最宽不超过父级，放不下时横向滚动，滚动条隐藏（托盘只有 28 高，滚动条会压住选项）。
// 根元素的显示方式与宽度在 index.css 的 .ui-segmented（组件层），页面的 hidden、w-* 这类能覆盖
const TRAY =
  'ui-segmented shrink-0 items-center gap-0.5 overflow-x-auto overscroll-x-contain rounded-lg bg-[var(--bg-tray)] p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden';
// 触屏时选项放大到 44（ITEM 的 pointer-coarse:min-h-11），托盘跟着长高，不裁掉选项
const TRAY_SIZE: Record<SegmentedControlSize, { track: string; item: string }> = {
  md: { track: 'h-7 pointer-coarse:h-auto', item: 'h-6 gap-1 px-2 text-12 [&_svg]:size-3' },
  lg: { track: 'h-8 pointer-coarse:h-auto', item: 'h-7 gap-1.5 px-3 text-13 [&_svg]:size-3.5' },
};

// 选项共用：内嵌焦点框（托盘里只有 2 的间隙，外扩的框会压到相邻选项）；禁用 50%；触屏点击区至少 44 见方
const ITEM =
  'focus-ring-inset inline-flex shrink-0 cursor-pointer items-center justify-center whitespace-nowrap font-medium transition-[color,background-color,box-shadow] duration-150 ease-[var(--ease)] disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11 pointer-coarse:min-w-11 [&_svg]:shrink-0';

// 托盘选中：浮起一块底色加 --shadow-card 与 0.5px 描边，主文字色。亮色主题用 --bg-surface；
// 暗色主题的托盘比底色浅，--bg-elevated 会比托盘还暗，改叠一层 --bg-selected，比托盘再浅一档
const TRAY_ITEM = {
  base: 'rounded-md',
  on: 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-card)] ring-[0.5px] ring-[var(--border-default)] dark:bg-[var(--bg-selected)] forced-colors:border forced-colors:border-[Highlight]',
  off: 'text-[var(--text-muted)] enabled:hover:text-[var(--text-primary)]',
};

// 下划线页签：高 36，底部一条 --border-subtle 分隔线；指示条 2px、主文字色（D7），压在分隔线上
const UNDERLINE = 'ui-segmented items-stretch gap-4 border-b border-[var(--border-subtle)]';
const UNDERLINE_ITEM = {
  base: "relative -mb-px h-9 gap-1.5 px-1 text-13 [&_svg]:size-3.5 after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:rounded-full",
  on: 'text-[var(--text-primary)] after:bg-[var(--text-primary)] forced-colors:after:bg-[Highlight]',
  off: 'text-[var(--text-muted)] enabled:hover:text-[var(--text-primary)]',
};

/** 滚轮一格按行计（deltaMode 1）时，一行折算成的像素 */
const WHEEL_LINE_PX = 16;

/**
 * 托盘溢出时把竖向滚轮转成横向滚动。只在托盘确实放不下时拦截；
 * 横向手势、Ctrl / ⌘ 加滚轮（缩放）照常交给浏览器，托盘没有溢出时也不影响页面滚动。
 */
function useWheelToHorizontalScroll(ref: { current: HTMLElement | null }, enabled: boolean) {
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      if (el.scrollWidth <= el.clientWidth) return;
      if (event.deltaY === 0 || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const delta =
        event.deltaMode === 1
          ? event.deltaY * WHEEL_LINE_PX
          : event.deltaMode === 2
            ? event.deltaY * (el.clientWidth || 100)
            : event.deltaY;
      event.preventDefault();
      el.scrollLeft += delta;
    };
    // 要能 preventDefault，不能用 React 的 onWheel（被动监听）
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [ref, enabled]);
}

const enabledIndex = (options: readonly SegmentedOption[], from: number, step: 1 | -1, disabled: boolean) => {
  if (disabled) return -1;
  for (let offset = 1; offset <= options.length; offset += 1) {
    const index = (from + step * offset + options.length * offset) % options.length;
    if (!options[index]?.disabled) return index;
  }
  return -1;
};

export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  kind = 'radio',
  variant = 'tray',
  size = 'md',
  disabled = false,
  className,
  'data-testid': testId,
  ref,
  ...aria
}: SegmentedControlProps<T>) {
  const { labelId, 'aria-describedby': describedBy } = useFieldControl<{ 'aria-describedby'?: string }>({});
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const containerRef = useRef<HTMLDivElement>(null);
  const tabs = kind === 'tabs';
  const selectedIndex = options.findIndex((option) => option.value === value);
  // 只有一个选项能 Tab 进入：当前值；当前值不在选项里或被禁用时，取第一个可用项
  const tabStop =
    selectedIndex >= 0 && !options[selectedIndex]?.disabled ? selectedIndex : enabledIndex(options, -1, 1, disabled);

  const moveTo = (index: number) => {
    const option = options[index];
    if (index < 0 || !option) return;
    itemRefs.current[index]?.focus();
    if (option.value !== value) onChange(option.value);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = -1;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        next = enabledIndex(options, index, 1, disabled);
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        next = enabledIndex(options, index, -1, disabled);
        break;
      case 'Home':
        next = enabledIndex(options, -1, 1, disabled);
        break;
      case 'End':
        next = enabledIndex(options, options.length, -1, disabled);
        break;
      default:
        return;
    }
    event.preventDefault();
    moveTo(next);
  };

  const underline = variant === 'underline';
  // 下划线款不滚动，只有托盘需要
  useWheelToHorizontalScroll(containerRef, !underline);
  const container = underline ? UNDERLINE : `${TRAY} ${TRAY_SIZE[size].track}`;
  const look = underline ? UNDERLINE_ITEM : TRAY_ITEM;
  const itemSize = underline ? '' : TRAY_SIZE[size].item;

  return (
    <div
      ref={containerRef}
      role={tabs ? 'tablist' : 'radiogroup'}
      aria-labelledby={aria['aria-label'] ? undefined : (aria['aria-labelledby'] ?? labelId)}
      aria-label={aria['aria-label']}
      aria-describedby={describedBy}
      aria-disabled={disabled || undefined}
      data-variant={variant}
      data-size={size}
      data-kind={kind}
      data-testid={testId}
      className={className ? `${container} ${className}` : container}
    >
      {options.map((option, index) => {
        const {
          value: optionValue,
          label,
          icon,
          count,
          disabled: optionDisabled,
          id,
          controls,
          title,
          onDoubleClick,
          draggable,
          onDragStart,
          onDragEnd,
          onDragEnter,
          onDragOver,
          onDragLeave,
          onDrop,
          ref: optionRef,
          ...data
        } = option;
        const selected = optionValue === value;
        return (
          <button
            {...data}
            key={optionValue}
            ref={(node) => {
              itemRefs.current[index] = node;
              mergeRefs(optionRef, index === tabStop ? ref : undefined)(node);
            }}
            type="button"
            role={tabs ? 'tab' : 'radio'}
            id={id}
            title={title}
            aria-checked={tabs ? undefined : selected}
            aria-selected={tabs ? selected : undefined}
            aria-controls={tabs ? controls : undefined}
            tabIndex={index === tabStop ? 0 : -1}
            disabled={disabled || optionDisabled}
            data-value={optionValue}
            data-state={selected ? 'checked' : 'unchecked'}
            onClick={() => {
              if (!selected) onChange(optionValue);
            }}
            onDoubleClick={onDoubleClick}
            draggable={draggable}
            onDragStart={onDragStart}
            onDragEnd={onDragEnd}
            onDragEnter={onDragEnter}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={`${ITEM} ${look.base} ${itemSize} ${selected ? look.on : look.off}`}
          >
            {icon}
            {label}
            {count !== undefined && (
              // inline-block：计数变化时（看板归档数）能做缩放轻跳
              <span data-segmented-count="" className="inline-block text-11 tabular-nums text-[var(--text-faint)]">
                {count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
