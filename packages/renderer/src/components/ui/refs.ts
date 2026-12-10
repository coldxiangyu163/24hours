import type { Ref, RefCallback } from 'react';

/** 组件自己要拿节点、调用方也传了 ref 时，把两个 ref 合成一个回调 ref。 */
export function mergeRefs<T>(...refs: (Ref<T> | undefined)[]): RefCallback<T> {
  return (node) => {
    for (const ref of refs) {
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    }
  };
}
