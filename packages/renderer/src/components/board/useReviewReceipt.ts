import { useEffect, useRef, useState } from 'react';
import type { RecordReviewRequest } from '@24hours/shared';
import { useAppStore } from '../../store/appStore';
import { nextClientRequestId } from '../../utils/clientRequestId';

type Attempt = { id: string; status: 'saving' | 'checking' | 'unknown' | 'missing' };

// A draft can contain an opaque request ID, never the user's approval.
// Opening a draft after a refresh performs only a receipt lookup.
export function useReviewReceipt(taskId: string, savedId: string | undefined, onRecorded: () => void) {
  const record = useAppStore(s => s.recordReview);
  const check = useAppStore(s => s.checkReviewReceipt);
  const submitting = useRef(false);
  const [attempt, setAttempt] = useState<Attempt | null>(() => savedId ? { id: savedId, status: 'checking' } : null);
  const locked = Boolean(attempt && attempt.status !== 'missing');
  useEffect(() => {
    if (attempt?.status !== 'checking') return;
    const controller = new AbortController();
    void check(taskId, attempt.id, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (result === 'recorded') {
        setAttempt(null);
        onRecorded();
      } else {
        setAttempt({ id: attempt.id, status: result === 'missing' ? 'missing' : 'unknown' });
      }
    });
    return () => controller.abort();
  }, [attempt, taskId, check, onRecorded]);

  return {
    status: attempt?.status,
    requestId: attempt?.id,
    locked,
    recheck() {
      if (attempt?.status === 'unknown') setAttempt({ ...attempt, status: 'checking' });
    },
    clear() { setAttempt(null); },
    async submit(request: RecordReviewRequest) {
      if (locked || submitting.current) return;
      const id = attempt?.id ?? nextClientRequestId('review');
      submitting.current = true;
      setAttempt({ id, status: 'saving' });
      try {
        const result = await record(taskId, { ...request, clientRequestId: id });
        setAttempt(result === 'unconfirmed' ? { id, status: 'unknown' } :
          result === 'missing' ? { id, status: 'missing' } : null);
        if (result === true) onRecorded();
      } finally {
        submitting.current = false;
      }
    },
  };
}
