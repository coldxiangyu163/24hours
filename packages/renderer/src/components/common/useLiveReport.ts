import { useEffect, useRef, useState } from 'react';
import type { WsServerEvent } from '@24hours/shared';
import { wsClient } from '../../api/ws';

// No background poll or full snapshots. Coalesce bursts, including changes
// during a slow read, without continually aborting and starving the first read.
export function useLiveReport<T>(
  load: (signal: AbortSignal) => Promise<T>,
  relevant: (event: WsServerEvent) => boolean,
) {
  const [report, setReport] = useState<T>();
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const reload = useRef<() => void>(() => {});
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    let queued = false;
    let timer: number | undefined;
    function schedule() {
      if (loading) queued = true;
      else timer ??= window.setTimeout(read, 600);
    }
    async function read() {
      if (signal.aborted || loading) return;
      window.clearTimeout(timer);
      timer = undefined;
      loading = true;
      setBusy(true);
      try {
        const data = await load(signal);
        if (signal.aborted) return;
        setReport(data);
        setFailed(false);
      } catch {
        if (signal.aborted) return;
        setReport(undefined);
        setFailed(true);
      } finally {
        loading = false;
        if (!signal.aborted) {
          setBusy(false);
          if (queued) schedule();
          queued = false;
        }
      }
    }
    reload.current = () => {
      if (loading) queued = true;
      else void read();
    };
    const offEvent = wsClient.onEvent(event => { if (relevant(event)) schedule(); });
    let connected = wsClient.getStatus() === 'connected';
    const offStatus = wsClient.onStatus(status => {
      if (!connected && status === 'connected') schedule();
      connected = status === 'connected';
    });
    window.addEventListener('focus', schedule);
    void read();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener('focus', schedule);
      offEvent();
      offStatus();
    };
  }, [load, relevant]);
  return { report, busy, failed, refresh: () => reload.current() };
}
