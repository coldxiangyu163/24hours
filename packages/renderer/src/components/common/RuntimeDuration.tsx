import { useEffect, useState, type ComponentPropsWithoutRef } from 'react';
import { formatRuntimeDuration } from '../../utils/format';

// 运行时长（工作中、等待输入、已阻塞持续了多久）每秒走字，规则见 docs/design-system.md「状态表达」。
// 全应用共用一个 1s 计时器：只有挂着的 RuntimeDuration 每秒重绘，不带动整块看板或侧栏；
// 没有订阅时停掉计时器，页面隐藏时跳过，回到前台时立刻补一次。

const subscribers = new Set<() => void>();
let timer: number | undefined;

function notify() {
  if (typeof document !== 'undefined' && document.hidden) return;
  for (const fn of subscribers) fn();
}

function subscribe(fn: () => void): () => void {
  subscribers.add(fn);
  if (timer === undefined) {
    timer = window.setInterval(notify, 1000);
    document.addEventListener('visibilitychange', notify);
  }
  return () => {
    subscribers.delete(fn);
    if (subscribers.size === 0 && timer !== undefined) {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', notify);
      timer = undefined;
    }
  };
}

/** 每秒更新一次的当前时间；enabled 为 false 时不订阅，组件卸载后自动退订。 */
export function useNowEverySecond(enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    return subscribe(() => setNow(Date.now()));
  }, [enabled]);
  return now;
}

export type RuntimeDurationProps = Omit<ComponentPropsWithoutRef<'span'>, 'children'> & {
  /** 进入当前状态的时间（毫秒）；没有时不渲染 */
  since: number | undefined;
};

/** 从 0s 起走字：42s → 3m 07s → 1h 05m → 2d 3h，数字等宽。 */
export function RuntimeDuration({ since, className, ...rest }: RuntimeDurationProps) {
  // 没有起始时间就不订阅，免得空闲、已退出的行也每秒重绘
  const now = useNowEverySecond(since !== undefined);
  const text = formatRuntimeDuration(since, now);
  if (!text) return null;
  return (
    <span className={['tabular-nums', className].filter(Boolean).join(' ')} {...rest}>
      {text}
    </span>
  );
}
