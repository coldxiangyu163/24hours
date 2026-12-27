import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeliveryOverview } from '@24hours/shared';
import { apiClient } from '../../api/client';
import { wsClient } from '../../api/ws';
import { useAppStore } from '../../store/appStore';

export function useDelivery(workspaceId: string, hours: 24 | 168) {
  const connected = useAppStore(s => s.wsStatus === 'connected');
  const [data, setData] = useState<DeliveryOverview>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(true);
  const run = useRef<() => void>(() => {});
  const refresh = useCallback(() => run.current(), []);
  useEffect(() => {
    let active = true;
    let controller: AbortController | undefined;
    let deferred = false;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (!active) return;
      if (controller) { deferred = true; return; }
      setBusy(true);
      setError(false);
      controller = new AbortController();
      try {
        const result = await apiClient.getDelivery(workspaceId, hours, controller.signal);
        if (!active) return;
        if (result?.workspaceId !== workspaceId || result.sinceHours !== hours ||
            result.memory?.workspaceId !== workspaceId || !Array.isArray(result.memory.notes) || !Array.isArray(result.recentFailures) ||
            result.resources?.workspaceId !== workspaceId || !Array.isArray(result.resources.members) ||
            !Array.isArray(result.digest?.mergedTasks) || !Array.isArray(result.orders) || !Array.isArray(result.plans)) {
          throw new Error('DELIVERY_UNAVAILABLE');
        }
        setData(result);
      } catch {
        if (active) { setData(undefined); setError(true); }
      } finally {
        controller = undefined;
        if (active) {
          setBusy(false);
          if (deferred) { deferred = false; schedule(); }
        }
      }
    };
    const schedule = () => {
      if (active && !scheduled && !document.hidden) scheduled = setTimeout(() => { scheduled = undefined; void load(); }, 250);
    };
    const statuses = new Map<string, string>();
    const unsubscribe = wsClient.onEvent(e => {
      if (!('workspaceId' in e) || e.workspaceId !== workspaceId) return;
      if (e.type === 'pty:status') {
        const key = [e.state.status, e.state.pendingHandoffCount, e.state.needsRestart, e.state.stalled, e.state.draftProtectedUntil].join('/');
        if (statuses.get(e.paneId) === key) return;
        statuses.set(e.paneId, key);
      } else if (!['board:updated', 'handoff:created', 'workspace:updated', 'patrol:run', 'patrol:updated', 'delivery:updated'].includes(e.type)) return;
      schedule();
    });
    const off = apiClient.onConfigChange(() => {
      active = false;
      controller?.abort();
      setData(undefined);
      setBusy(false);
      setError(true);
    });
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', schedule);
    run.current = () => { clearTimeout(scheduled); scheduled = undefined; void load(); };
    void load();
    return () => {
      active = false;
      controller?.abort();
      clearTimeout(scheduled);
      off();
      unsubscribe();
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [workspaceId, hours, connected]);
  return { data: data?.workspaceId === workspaceId && data.sinceHours === hours ? data : undefined, busy, error, refresh };
}
