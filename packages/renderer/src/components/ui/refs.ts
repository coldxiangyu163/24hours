import type { Ref, RefCallback } from 'react';

// 组件透传用的小工具：合并 ref，以及只收 data-* 的属性类型。

/** 组件自己要拿节点、调用方也传了 ref 时，把两个 ref 合成一个回调 ref。 */
export function mergeRefs<T>(...refs: (Ref<T> | undefined)[]): RefCallback<T> {
  return (node) => {
    for (const ref of refs) {
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    }
  };
}

/** 透传到组件根元素上的 data-*（含 data-testid）。组件自己写的 data-state、data-value 这类排在后面，不会被覆盖。 */
export type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined };
