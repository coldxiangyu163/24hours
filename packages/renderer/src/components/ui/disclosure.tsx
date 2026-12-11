import { useId, type ReactNode } from 'react';
import { ChevronDownIcon } from './icons';
import { CountBadge } from './badge';

// 折叠行：表单、弹窗里收起次要选项的那一行，规则见 docs/design-system.md「折叠行」。
// 文字和右侧摘要贴在内容边线上：按钮左右各外扩 6（-mx-1.5，宽度补回 12），悬停底色铺到边线外；
// 箭头在文字后面，展开时转 180°。摘要只在收起时显示，展开后选项都看得见；
// 面板只在展开时渲染，收起的选项不占 Tab 顺序。

export interface DisclosureProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  label: ReactNode;
  /** 改过几项；大于 0 时跟在文字后面，展开收起都显示 */
  count?: number;
  /** 收起时右侧的一行摘要，放不下时截断 */
  summary?: ReactNode;
  /** 上方加分隔线，分隔线上下各 16 */
  divided?: boolean;
  /** 根元素的 data-testid；按钮、计数、摘要、面板依次加 -toggle、-badge、-summary、-panel */
  'data-testid'?: string;
  /** 只用来摆放 */
  className?: string;
  children: ReactNode;
}

const TOGGLE =
  'focus-ring -mx-1.5 flex w-[calc(100%+0.75rem)] cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left transition-colors duration-150 ease-[var(--ease)] hover:bg-[var(--bg-hover)] pointer-coarse:min-h-11';

const suffix = (testId: string | undefined, part: string) => (testId ? `${testId}-${part}` : undefined);

export function Disclosure({
  open,
  onOpenChange,
  label,
  count = 0,
  summary,
  divided = false,
  'data-testid': testId,
  className,
  children,
}: DisclosureProps) {
  const panelId = `${useId()}-panel`;
  const rootClass = [divided && 'border-t border-[var(--border-subtle)] pt-4', className].filter(Boolean).join(' ');
  return (
    <div data-testid={testId} data-state={open ? 'open' : 'closed'} className={rootClass || undefined}>
      <button
        type="button"
        data-testid={suffix(testId, 'toggle')}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => onOpenChange(!open)}
        className={TOGGLE}
      >
        <span className="flex shrink-0 items-center gap-1 text-12 font-medium text-[var(--text-secondary)]">
          <span>{label}</span>
          {count > 0 && <CountBadge data-testid={suffix(testId, 'badge')} count={count} />}
          <ChevronDownIcon
            aria-hidden="true"
            className={`size-3.5 text-[var(--text-muted)] transition-transform duration-150 ease-[var(--ease)] ${
              open ? 'rotate-180' : ''
            }`}
          />
        </span>
        {!open && summary !== undefined && summary !== null && summary !== '' && (
          <span data-testid={suffix(testId, 'summary')} className="min-w-0 truncate text-12 text-[var(--text-muted)]">
            {summary}
          </span>
        )}
      </button>
      {open && (
        <div id={panelId} data-testid={suffix(testId, 'panel')} className="mt-4 flex flex-col gap-4">
          {children}
        </div>
      )}
    </div>
  );
}
