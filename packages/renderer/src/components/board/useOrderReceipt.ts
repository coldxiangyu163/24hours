import { useCallback, useEffect, useRef, useState } from 'react';
import { fullOrderSha, RECEIPT_SCHEMA, type OrderReceipt } from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { wsClient } from '../../api/ws';
import { useAppStore } from '../../store/appStore';

type Request = Parameters<typeof apiClient.manageOrder>[2];
type View = { receipt?: OrderReceipt; error?: boolean; loading: boolean };

export function matchesOrder(value: OrderReceipt | undefined, workspaceId: string, taskId: string, id: string): value is OrderReceipt {
  return value?.schema === RECEIPT_SCHEMA && value.workspaceId === workspaceId && value.taskId === taskId &&
    value.externalId === id && value.executor === '24hours' && !!value.attemptId && !!value.owner?.paneId &&
    (!value.pendingBaseSha || (fullOrderSha(value.pendingBaseSha) && value.pendingBaseSha !== value.baseSha && !value.plan)) &&
    (!value.baseChanges || Array.isArray(value.baseChanges) && value.baseChanges.every((change, i) =>
      fullOrderSha(change?.fromSha) && fullOrderSha(change.toSha) && typeof change.reason === 'string' &&
      change.toSha === (value.baseChanges?.[i + 1]?.fromSha ?? value.baseSha))) &&
    Array.isArray(value.actions) && Array.isArray(value.reviewers) && Array.isArray(value.acceptance) &&
    Array.isArray(value.artifacts) && Array.isArray(value.risks) && Array.isArray(value.history) &&
    Array.isArray(value.requirements) && Array.isArray(value.blockers) && Array.isArray(value.allowedPaths) &&
    (value.status !== 'accepted' || value.accepted && !value.merged) && (value.status !== 'merged' || value.merged) &&
    (!value.accepted || !!(fullOrderSha(value.candidateSha) && value.execution?.headSha === value.candidateSha &&
      value.verification?.passed && value.verification.headSha === value.candidateSha && !value.blockers.length &&
      (!value.synthesis || value.synthesis.decision === 'approved' && value.synthesis.headSha === value.candidateSha) &&
      value.reviewers.length > 0 && value.reviewers.every(r => r.decision === 'approved' && r.headSha === value.candidateSha) &&
      (value.merged ? value.mergeReceipt?.headSha === value.candidateSha : value.currentHeadSha === value.candidateSha)));
}

export function useOrderReceipt(workspaceId: string, taskId: string, id: string) {
  const machine = useAppStore(s => s.activeMachineId);
  const connected = useAppStore(s => s.wsStatus === 'connected');
  const lastConnection = useRef(connected);
  const [view, setView] = useState<View>({ loading: true });
  const [saving, setSaving] = useState(false);
  const [interrupted, setInterrupted] = useState<Request>();
  const [rejectedInput, setRejectedInput] = useState<string>();
  const [confirmedAttempt, setConfirmedAttempt] = useState<string>();
  const session = useRef<{ refresh: () => void; pending?: boolean } | null>(null);
  const refresh = useCallback(() => session.current?.refresh(), []);

  useEffect(() => {
    let active = true;
    let request: AbortController | undefined;
    let waiting = true;
    const recipients = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      request?.abort();
      clearTimeout(timer);
      setView(v => ({ receipt: v.receipt, loading: true }));
      const controller = request = new AbortController();
      void apiClient.getOrder(workspaceId, id, controller.signal).then(receipt => {
        if (active && !controller.signal.aborted) {
          recipients.clear();
          if (!matchesOrder(receipt, workspaceId, taskId, id)) { setView({ loading: false, error: true }); return; }
          waiting = receipt.status === 'waiting' || receipt.blockers.includes('LANE_BUSY') || receipt.blockers.includes('PLAN_PAUSED');
          if (!receipt.merged) {
            recipients.add(receipt.owner.paneId);
            for (const vote of receipt.reviewers) recipients.add(vote.member.paneId);
            if (receipt.synthesis) recipients.add(receipt.synthesis.member.paneId);
          }
          setView({ receipt, loading: false });
        }
      }).catch(() => {
        if (active && !controller.signal.aborted) setView({ loading: false, error: true });
      });
    };
    // Coalesce the board, delivery and verdict events from a single operation.
    const invalidate = () => {
      if (!active) return;
      request?.abort();
      clearTimeout(timer);
      setView(v => ({ receipt: v.receipt, loading: true }));
      timer = setTimeout(load, 100);
    };
    const paneStatus = new Map<string, string>();
    const unsubscribe = wsClient.onEvent(e => {
      if (e.type === 'pty:status' && e.workspaceId === workspaceId) {
        if (!recipients.has(e.paneId) && e.state.activeTaskId !== taskId) return;
        const current = [e.state.status, e.state.stalled, e.state.needsRestart, e.state.activeTaskId].join('/');
        const previous = paneStatus.get(e.paneId);
        paneStatus.set(e.paneId, current);
        if (current !== previous) invalidate();
        return;
      }
      // Another task can claim or free the local target while this order is open.
      if (e.type === 'board:updated' && e.workspaceId === workspaceId && (waiting || e.taskId === taskId || !e.taskId) ||
          waiting && e.type === 'delivery:updated' && e.workspaceId === workspaceId && e.topic === 'plans' ||
          e.type === 'handoff:created' && e.workspaceId === workspaceId && e.handoff.taskId === taskId ||
          e.type === 'workspace:updated' && e.workspaceId === workspaceId) invalidate();
    });
    const config = apiClient.onConfigChange(() => {
      active = false;
      clearTimeout(timer);
      request?.abort();
      session.current = null;
      setView({ loading: false, error: true });
    });
    const focus = () => { if (active && document.visibilityState !== 'hidden') invalidate(); };
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', focus);
    session.current = { refresh: load };
    setSaving(false);
    setInterrupted(undefined);
    setRejectedInput(undefined);
    setConfirmedAttempt(undefined);
    setView({ loading: true });
    load();
    return () => {
      active = false;
      session.current = null;
      request?.abort();
      clearTimeout(timer);
      config();
      unsubscribe();
      window.removeEventListener('focus', focus);
      document.removeEventListener('visibilitychange', focus);
    };
  }, [workspaceId, id, taskId, machine]);

  useEffect(() => {
    if (lastConnection.current === connected) return;
    lastConnection.current = connected;
    refresh();
  }, [connected, refresh]);

  const manage = async (request: Request) => {
    const live = session.current;
    const before = view.receipt;
    if (!live || live.pending || view.loading || !before || request.attemptId !== before.attemptId) return;
    live.pending = true;
    setSaving(true);
    setInterrupted(undefined);
    setRejectedInput(undefined);
    setConfirmedAttempt(undefined);
    try {
      const next = await apiClient.manageOrder(workspaceId, id, request);
      if (!matchesOrder(next, workspaceId, taskId, id)) throw new Error('ORDER_CHANGED');
    } catch (error) {
      // Never retry a mutation on a dropped response. Refresh the original business ID.
      if (session.current === live) {
        if (request.action === 'confirm-base' && error instanceof ApiClientError && error.status === 409) {
          setRejectedInput(request.requestId);
        } else setInterrupted(request);
      }
    } finally {
      if (session.current === live) {
        live.pending = false;
        setSaving(false);
        live.refresh();
      }
    }
  };
  const latest = view.receipt;
  const matched = latest && interrupted && (interrupted.action === 'confirm-base'
    ? latest.baseChanges?.some(c => c.requestId === interrupted.requestId && c.attemptId === interrupted.attemptId &&
      c.fromSha === interrupted.fromSha && c.toSha === interrupted.toSha && c.reason === interrupted.reason)
    : interrupted.action === 'resolve'
    ? latest.decisions?.some(d => d.requestId === interrupted.requestId)
    : interrupted.action === 'retry'
    ? latest.attemptId !== interrupted.attemptId && latest.history.at(-1)?.attemptId === interrupted.attemptId &&
      latest.history.at(-1)?.reason === interrupted.reason && latest.owner.paneId === interrupted.developerPaneId
    : latest.attemptId === interrupted.attemptId && (interrupted.action === 'start' ? !!latest.delivery.id :
      (latest.synthesis ? [...latest.reviewers, latest.synthesis] : latest.reviewers).some(v => v.previousDeliveries?.some(d => d.id === interrupted.handoffId))));
  useEffect(() => {
    if (!matched || !latest) return;
    setConfirmedAttempt(latest.attemptId);
    setInterrupted(undefined);
  }, [matched, latest]);
  const recovered = !!latest && (matched || latest.attemptId === confirmedAttempt);
  return { ...view, refresh, manage, saving, recovered, rejectedInput, uncertain: !!interrupted && !recovered };
}
