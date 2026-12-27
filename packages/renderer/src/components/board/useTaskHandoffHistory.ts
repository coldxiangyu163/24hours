import { useCallback, useEffect, useRef, useState } from 'react';
import type { HandoffEvent, TaskDetailResponse } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { newerHandoff, syncState } from '../../store/syncRuntime';

interface History {
  items: HandoffEvent[];
  more: boolean;
  loading?: boolean;
  failed?: boolean;
}

const empty: History = { items: [], more: false };

// Use the cursor returned by this task's history, never a workspace WS event.
// Keep contiguous older pages when refreshing an open task (e.g. after a check).
export function useTaskHandoffHistory(workspaceId: string, taskId: string) {
  const [history, setHistory] = useState(empty);
  const page = useRef(0);
  useEffect(() => {
    setHistory(empty);
    return () => { page.current += 1; };
  }, [workspaceId, taskId]);

  const replace = useCallback((detail: TaskDetailResponse) => {
    const items = detail.handoffs ?? [];
    const more = Boolean(detail.hasEarlierHandoffs);
    page.current += 1;
    setHistory(previous => {
      const tail = items.at(-1);
      const overlap = more && tail ? previous.items.findIndex(h => h.id === tail.id) : -1;
      if (overlap < 0) return { items, more };
      return { items: [...items, ...previous.items.slice(overlap + 1)], more: previous.more };
    });
  }, []);

  async function loadEarlier() {
    const beforeId = history.items.at(-1)?.id;
    if (!beforeId || !history.more || history.loading) return;
    const request = ++page.current;
    const target = syncState.workspaceTargetSeq;
    setHistory(prev => ({ ...prev, loading: true, failed: false }));
    try {
      const result = await apiClient.listHandoffs(workspaceId, { taskId, beforeId, limit: 50 });
      if (request !== page.current || target !== syncState.workspaceTargetSeq) return;
      if (result.handoffs.some(h => h.taskId !== taskId || h.workspaceId !== workspaceId)) {
        throw new Error('Unexpected task history');
      }
      const byId = new Map(history.items.map(h => [h.id, h]));
      let firstAdded: string | undefined;
      for (const h of result.handoffs) {
        const previous = byId.get(h.id);
        if (!previous) firstAdded ??= h.id;
        byId.set(h.id, previous ? newerHandoff(previous, h) : h);
      }
      setHistory({ items: [...byId.values()], more: Boolean(result.hasMore && firstAdded) });
      return firstAdded;
    } catch {
      if (request === page.current) setHistory(prev => ({ ...prev, loading: false, failed: true }));
    }
  }
  return { ...history, replace, loadEarlier };
}
