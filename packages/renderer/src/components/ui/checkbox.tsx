import { useId, useLayoutEffect, useRef, type ComponentPropsWithRef, type ReactNode } from 'react';
import { FieldBoundary, useFieldControl } from './field';
import { mergeRefs } from './refs';

// 复选框、单选框与单选组，规则见 docs/design-system.md「开关、复选与单选」。
// 用原生元素：14 见方，accent-color 取 --accent，焦点 .focus-ring；有文字时包在 label 里，间距 8。
// 原生属性原样透传（checked、onChange、name、disabled）；className 只用来摆放，有文字时加在外层 label 上。
// 触屏点击区 44（写法同 Switch）：原生复选框画不出伪元素，放大的是外层 label 的伪元素，外观尺寸不变；
// 有文字时纵向放到 44、横向至少 44，没有文字时外面包一层 label，放成 44 见方。

const CONTROL = 'focus-ring size-3.5 shrink-0 cursor-pointer accent-[var(--accent)] disabled:cursor-not-allowed';
// 外层 label 的显示方式与宽度在 index.css 的 .ui-choice（组件层），页面的 hidden、w-* 这类能覆盖
const LABEL =
  'ui-choice relative items-center gap-2 text-13 text-[var(--text-primary)] has-[:disabled]:cursor-not-allowed pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:top-1/2 pointer-coarse:before:h-11 pointer-coarse:before:min-w-11 pointer-coarse:before:-translate-y-1/2';
const BARE =
  'ui-choice relative shrink-0 has-[:disabled]:cursor-not-allowed pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:size-11 pointer-coarse:before:-translate-1/2';
// 原生控件禁用时浏览器已经调淡，文字跟着降到 50%
const TEXT = 'peer-disabled:opacity-50';

type ChoiceProps = Omit<ComponentPropsWithRef<'input'>, 'type' | 'children'> & {
  /** 文字；不给时只有控件（外面一层放大点击区的 label），必须另给 aria-label */
  children?: ReactNode;
  /**
   * 文字下面的说明或附带内容（命令列表这类），和文字左对齐、相隔 4；纯文字说明 12/16 muted，
   * 经 aria-describedby 读出。只在有文字时生效；className 加在外层。
   */
  description?: ReactNode;
};

// 说明与文字左对齐：缩进 = 控件 14 + 间距 8
const DESCRIPTION = 'mt-1 pl-5.5 text-12 text-[var(--text-muted)]';

function Choice({ type, children, description, className, ...rest }: ChoiceProps & { type: 'checkbox' | 'radio' }) {
  const descriptionId = `${useId()}-description`;
  const hasDescription = Boolean(children) && description !== undefined && description !== null && description !== false;
  const describedBy = [rest['aria-describedby'], hasDescription && descriptionId].filter(Boolean).join(' ') || undefined;
  const { labelId: _labelId, ...props } = useFieldControl({ ...rest, 'aria-describedby': describedBy });
  const control = <input type={type} className={`peer ${CONTROL}`} {...props} />;
  if (!children) return <label className={className ? `${BARE} ${className}` : BARE}>{control}</label>;
  const label = (
    <label className={className && !hasDescription ? `${LABEL} ${className}` : LABEL}>
      {control}
      <span className={TEXT}>{children}</span>
    </label>
  );
  if (!hasDescription) return label;
  return (
    <div data-choice-description="" className={className}>
      {label}
      <div id={descriptionId} className={DESCRIPTION}>
        {description}
      </div>
    </div>
  );
}

export type CheckboxProps = ChoiceProps & {
  /** 半选：只是外观，点击后由浏览器清掉，调用方按 onChange 更新 */
  indeterminate?: boolean;
};

export function Checkbox({ indeterminate = false, ref, ...rest }: CheckboxProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  // indeterminate 只能经 DOM 属性设置；每次渲染后同步一次，点击后浏览器清掉的值也会被改回来
  useLayoutEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  });
  const state = indeterminate ? 'indeterminate' : rest.checked === undefined ? undefined : rest.checked ? 'checked' : 'unchecked';
  return <Choice type="checkbox" ref={mergeRefs(inputRef, ref)} data-state={state} {...rest} />;
}

export type RadioProps = ChoiceProps;

export function Radio(props: RadioProps) {
  const state = props.checked === undefined ? undefined : props.checked ? 'checked' : 'unchecked';
  return <Choice type="radio" data-state={state} {...props} />;
}

export interface RadioGroupProps {
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'data-testid'?: string;
  /** 只用来摆放 */
  className?: string;
  children: ReactNode;
}

// 选项横排、放不下时换行，横向间距 16、换行后行距 8。显示方式在 index.css 的 .ui-radio-group（组件层），页面的 hidden 能覆盖
const GROUP = 'ui-radio-group gap-x-4 gap-y-2';

/**
 * 一组 Radio。放在 Field 里时由字段的标签命名（aria-labelledby）、说明经 aria-describedby 读出；
 * 里面的 Radio 不再拿字段的 id 和说明，所以包一层 FieldBoundary。
 */
export function RadioGroup({ className, children, 'data-testid': testId, ...aria }: RadioGroupProps) {
  const { labelId, id: _id, ...field } = useFieldControl(aria);
  return (
    <div
      role="radiogroup"
      data-testid={testId}
      aria-label={field['aria-label']}
      aria-labelledby={field['aria-label'] ? undefined : (field['aria-labelledby'] ?? labelId)}
      aria-describedby={field['aria-describedby']}
      aria-invalid={field['aria-invalid']}
      className={className ? `${GROUP} ${className}` : GROUP}
    >
      <FieldBoundary>{children}</FieldBoundary>
    </div>
  );
}
