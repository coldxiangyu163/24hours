import { createContext, useContext, useId, type ReactNode } from 'react';

// 字段：标签、控件、说明与错误，规则见 docs/design-system.md「字段」。
// Field 经 context 把 id、标签 id、aria-describedby、aria-invalid 交给里面的控件（Input、Select、Stepper 这些），
// 控件自己的同名属性优先；所以控件外面再包一层（SearchInput、NumberInput）也能接上。

export interface FieldControl {
  /** 给可以被 <label for> 关联的控件 */
  id: string;
  /** 给 group、radiogroup 这类不能被 <label for> 关联的控件，写 aria-labelledby */
  labelId: string;
  describedBy?: string;
  invalid: boolean;
}

const FieldContext = createContext<FieldControl | null>(null);

/**
 * Field 的关联只到这里为止。弹层挂到 body 上，DOM 已经不在字段里，但 React 的 context 仍会穿过 portal 传下去，
 * 弹层里的搜索框会拿到外面字段的 id 和说明；所以弹层的 portal（popup-layer.ts 的 popupPortal）都包一层它。
 */
export function FieldBoundary({ children }: { children: ReactNode }) {
  return <FieldContext.Provider value={null}>{children}</FieldContext.Provider>;
}

interface ControlAria {
  id?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean | 'true' | 'false' | 'grammar' | 'spelling';
}

/**
 * 控件里调用：合并 Field 给的关联属性和控件自己的属性，控件自己的优先，aria-describedby 两边拼起来。
 * 不在 Field 里时原样返回。
 */
export function useFieldControl<P extends ControlAria>(props: P): P & ControlAria & { labelId?: string } {
  const field = useContext(FieldContext);
  if (!field) return props;
  const describedBy = [props['aria-describedby'], field.describedBy].filter(Boolean).join(' ');
  return {
    ...props,
    id: props.id ?? field.id,
    labelId: field.labelId,
    'aria-describedby': describedBy || undefined,
    'aria-invalid': props['aria-invalid'] ?? (field.invalid ? true : undefined),
  };
}

export type FieldLayout = 'column' | 'row';

/** row 版式在 Field 窄于这个宽度时上下排；取文档「窄屏与触屏」里容器断点的四档 */
export type FieldStackBelow = '26rem' | '34rem' | '40rem' | '46rem';

export interface FieldProps {
  label: ReactNode;
  /** 标签行右侧的操作，比如「恢复默认」；放 Button size="sm" 或链接，不撑高标签行 */
  labelAction?: ReactNode;
  /** 说明，12/16 muted */
  description?: ReactNode;
  /** 错误文字；有值时控件带 aria-invalid，描边换成 danger，错误出现时读屏会播报 */
  error?: ReactNode;
  /** 有错误时由错误顶替说明，默认 true；false 时说明留着，错误排在它下面 */
  replaceHint?: boolean;
  /**
   * column：标签在上；row：标签和说明在左、控件在右，给设置页用。
   * row 按 Field 自己的宽度排：窄于 stackBelow 时控件换到说明下面。
   */
  layout?: FieldLayout;
  /**
   * 只对 row 有效：窄于多宽时上下排，默认 26rem。
   * 控件列有几个控件（字体选择加字号这类）时选宽一档，免得左侧标签被挤窄；上下排时控件放不下一行会换行。
   */
  stackBelow?: FieldStackBelow;
  /** 控件的 id；不传时用 useId 生成 */
  id?: string;
  /** 只用来摆放；设置页的行卡片里也用它给整行留内边距 */
  className?: string;
  'data-testid'?: string;
  /** 控件；没有可选的控件时可以不给，只显示标签和说明 */
  children?: ReactNode;
}

const LABEL = 'text-13 font-medium text-[var(--text-primary)]';
const DESCRIPTION = 'text-12 text-[var(--text-muted)]';
const ERROR = 'text-12 text-[var(--danger-fg)]';

const present = (node: ReactNode) => node !== undefined && node !== null && node !== false && node !== '';

// 容器查询的类名要写全，Tailwind 才扫得到
const ROW_LAYOUT: Record<FieldStackBelow, { row: string; text: string }> = {
  '26rem': {
    row: '@[26rem]:flex-row @[26rem]:items-center @[26rem]:justify-between @[26rem]:gap-4',
    text: '@[26rem]:flex-1',
  },
  '34rem': {
    row: '@[34rem]:flex-row @[34rem]:items-center @[34rem]:justify-between @[34rem]:gap-4',
    text: '@[34rem]:flex-1',
  },
  '40rem': {
    row: '@[40rem]:flex-row @[40rem]:items-center @[40rem]:justify-between @[40rem]:gap-4',
    text: '@[40rem]:flex-1',
  },
  '46rem': {
    row: '@[46rem]:flex-row @[46rem]:items-center @[46rem]:justify-between @[46rem]:gap-4',
    text: '@[46rem]:flex-1',
  },
};

export function Field({
  label,
  labelAction,
  description,
  error,
  replaceHint = true,
  layout = 'column',
  stackBelow = '26rem',
  id,
  className,
  'data-testid': testId,
  children,
}: FieldProps) {
  const baseId = useId();
  const controlId = id ?? `${baseId}-control`;
  const labelId = `${baseId}-label`;
  const descriptionId = `${baseId}-description`;
  const errorId = `${baseId}-error`;
  const invalid = present(error);
  const showDescription = present(description) && !(invalid && replaceHint);
  const describedBy = [showDescription && descriptionId, invalid && errorId].filter(Boolean).join(' ');
  const control: FieldControl = { id: controlId, labelId, describedBy: describedBy || undefined, invalid };
  const row = layout === 'row';

  const labelNode = (
    <label id={labelId} htmlFor={controlId} className={LABEL}>
      {label}
    </label>
  );
  // 操作按钮比标签行高（24 对 20），上下各收 2，标签行不被撑高
  const labelRow = present(labelAction) ? (
    <div className="flex min-w-0 items-center justify-between gap-2">
      {labelNode}
      <div className="-my-0.5 flex shrink-0 items-center gap-1">{labelAction}</div>
    </div>
  ) : (
    labelNode
  );
  // 列布局里说明、错误与控件间距 4；行布局里排在标签下面，由外层的 gap 隔开
  const gap = row ? '' : 'mt-1 ';
  const descriptionNode = showDescription && (
    <p id={descriptionId} data-tone="neutral" className={`${gap}${DESCRIPTION}`}>
      {description}
    </p>
  );
  // role="alert"：错误插进页面时读屏立即播报，错误文字变了也会再读
  const errorNode = invalid && (
    <p id={errorId} role="alert" data-tone="danger" className={`${gap}${ERROR}`}>
      {error}
    </p>
  );

  return (
    <FieldContext.Provider value={control}>
      {row ? (
        // 自己是查询容器：按 Field 的宽度决定左右排还是上下排，不看视口
        <div
          data-testid={testId}
          data-layout="row"
          data-stack-below={stackBelow}
          data-invalid={invalid || undefined}
          className={['@container', className].filter(Boolean).join(' ')}
        >
          <div className={`flex flex-col gap-2 ${ROW_LAYOUT[stackBelow].row}`}>
            <div className={`flex min-w-0 flex-col gap-1 ${ROW_LAYOUT[stackBelow].text}`}>
              {labelRow}
              {descriptionNode}
              {errorNode}
            </div>
            {/* 左右排时控件列按内容宽、不收缩；上下排时占满一行，几个控件放不下时换行 */}
            <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-y-2">{children}</div>
          </div>
        </div>
      ) : (
        <div data-testid={testId} data-layout="column" data-invalid={invalid || undefined} className={['flex flex-col', className].filter(Boolean).join(' ')}>
          {labelRow}
          {/* 没有可选的控件时（如派发路由没有可派发的窗格）只剩标签和说明，说明紧跟标签 */}
          {present(children) && <div className="mt-1.5 flex flex-col">{children}</div>}
          {descriptionNode}
          {errorNode}
        </div>
      )}
    </FieldContext.Provider>
  );
}
