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

export interface FieldProps {
  label: ReactNode;
  /** 说明，12/16 muted；有错误时由错误顶替 */
  description?: ReactNode;
  /** 错误文字；有值时控件带 aria-invalid，描边换成 danger */
  error?: ReactNode;
  /** column：标签在上；row：标签和说明在左、控件在右，给设置页用 */
  layout?: FieldLayout;
  /** 控件的 id；不传时用 useId 生成 */
  id?: string;
  /** 只用来摆放 */
  className?: string;
  children: ReactNode;
}

const LABEL = 'text-13 font-medium text-[var(--text-primary)]';
const MESSAGE = { description: 'text-12 text-[var(--text-muted)]', error: 'text-12 text-[var(--danger-fg)]' };

export function Field({ label, description, error, layout = 'column', id, className, children }: FieldProps) {
  const baseId = useId();
  const controlId = id ?? `${baseId}-control`;
  const labelId = `${baseId}-label`;
  const messageId = `${baseId}-message`;
  const invalid = error !== undefined && error !== null && error !== false && error !== '';
  const message = invalid ? error : description;
  const hasMessage = message !== undefined && message !== null && message !== false && message !== '';
  const control: FieldControl = { id: controlId, labelId, describedBy: hasMessage ? messageId : undefined, invalid };

  const labelNode = (
    <label id={labelId} htmlFor={controlId} className={LABEL}>
      {label}
    </label>
  );
  const messageNode = hasMessage && (
    <p id={messageId} data-tone={invalid ? 'danger' : 'neutral'} className={invalid ? MESSAGE.error : MESSAGE.description}>
      {message}
    </p>
  );

  return (
    <FieldContext.Provider value={control}>
      {layout === 'row' ? (
        <div data-layout="row" data-invalid={invalid || undefined} className={['flex items-center justify-between gap-4', className].filter(Boolean).join(' ')}>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            {labelNode}
            {messageNode}
          </div>
          <div className="flex shrink-0 items-center">{children}</div>
        </div>
      ) : (
        <div data-layout="column" data-invalid={invalid || undefined} className={['flex flex-col', className].filter(Boolean).join(' ')}>
          {labelNode}
          <div className="mt-1.5 flex flex-col">{children}</div>
          {messageNode && <div className="mt-1">{messageNode}</div>}
        </div>
      )}
    </FieldContext.Provider>
  );
}
