import { useEffect, useRef, useState } from 'react';
import { fullOrderSha, isRecord, PLAN_RECEIPT_SCHEMA, validOrderId, type PlanReceipt } from '@24hours/shared';
import { apiClient, ApiClientError } from '../../api/client';
import { draftGeneration, draftKey, readWindowDraft, writeWindowDraft } from '../../store/windowDrafts';
import { useAppStore } from '../../store/appStore';

type Action = Parameters<typeof apiClient.managePlan>[2];
// No stamp, command or request payload. A restored window can only check the outcome.
type Expected = { stepId: string; baseSha: string } | { paused: boolean; version: number };
type Result = { state: 'changed' | 'uncertain' | 'recovered' | 'absent'; expected: Expected };

export function matchesPlan(value: PlanReceipt, workspaceId: string, id: string) {
  return value?.schema === PLAN_RECEIPT_SCHEMA && value.workspaceId === workspaceId && value.externalId === id &&
    fullOrderSha(value.expectedBaseSha) && typeof value.paused === 'boolean' && Array.isArray(value.blockers) &&
    Array.isArray(value.steps) && value.steps.length > 0 && value.steps.every(step =>
      validOrderId(step?.externalId) && typeof step.goal === 'string' && Array.isArray(step.dependsOn)) &&
    (value.controlVersion === undefined || Number.isSafeInteger(value.controlVersion) && value.controlVersion >= 0);
}

function expectedResult(action: Action): Expected {
  return action.action === 'advance' ? { stepId: action.stepId, baseSha: action.baseSha }
    : { paused: action.action === 'pause', version: (action.expectedControlVersion ?? 0) + 1 };
}

function readExpected(key: string | null): Expected | undefined {
  const value = readWindowDraft(key);
  if (!isRecord(value)) return;
  if (validOrderId(value.stepId) && fullOrderSha(value.baseSha)) return { stepId: value.stepId, baseSha: value.baseSha };
  if (typeof value.paused === 'boolean' && typeof value.version === 'number' && Number.isSafeInteger(value.version) &&
      value.version > 0) return { paused: value.paused, version: value.version };
}

export function usePlanCheckKey(workspaceId: string, id: string) {
  const scope = useAppStore(s => draftKey(s, 'plan-check', workspaceId));
  return scope && scope + '/' + id;
}

function observed(value: PlanReceipt, expected: Expected): Result['state'] {
  if ('paused' in expected) {
    if (value.paused === expected.paused && value.controlVersion === expected.version) return 'recovered';
    return (value.controlVersion ?? 0) < expected.version ? 'absent' : 'changed';
  }
  const step = value.steps.find(s => s.externalId === expected.stepId);
  if (validOrderId(step?.taskId) && step.baseSha === expected.baseSha &&
      step.status !== 'eligible' && step.status !== 'pending' && value.nextStepId !== step.externalId) return 'recovered';
  if (step?.status === 'eligible' && !step.taskId && value.nextStepId === expected.stepId &&
      value.expectedBaseSha === expected.baseSha) return 'absent';
  return 'changed';
}

/** A lost response triggers one read. Neither that read nor a later manual
 * check can replay the write, even after navigation or a hard reload. */
export function usePlanAction(workspaceId: string, id: string, refresh: () => void,
  update: (receipt: PlanReceipt) => void, receipt?: PlanReceipt) {
  const key = usePlanCheckKey(workspaceId, id);
  const [generation] = useState(draftGeneration);
  const running = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | undefined>(() => {
    const expected = readExpected(key);
    return expected && { expected, state: 'uncertain' };
  });
  useEffect(() => {
    const stop = () => { running.current?.abort(); running.current = null; };
    const off = apiClient.onConfigChange(stop);
    return () => { stop(); off(); };
  }, [workspaceId, id, key]);
  useEffect(() => {
    // A full, matching receipt also resolves a previous unmount during a network failure.
    if (!receipt || result?.state !== 'uncertain' || !matchesPlan(receipt, workspaceId, id)) return;
    if (observed(receipt, result.expected) !== 'recovered') return;
    writeWindowDraft(key, null, generation);
    setResult({ state: 'recovered', expected: result.expected });
  }, [workspaceId, id, key, receipt, result, generation]);

  async function run(request?: Action) {
    const expected = request ? expectedResult(request) : result?.expected;
    if (!expected || running.current || !request && result?.state !== 'uncertain') return;
    const controller = running.current = new AbortController();
    setBusy(true);
    setResult(undefined);
    if (request) writeWindowDraft(key, expected, generation);
    try {
      if (request) {
        try {
          const value = await apiClient.managePlan(workspaceId, id, request);
          if (controller.signal.aborted) return;
          if (matchesPlan(value, workspaceId, id) && observed(value, expected) === 'recovered') {
            writeWindowDraft(key, null, generation);
            update(value);
            return;
          }
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof ApiClientError && [400, 403, 404, 409].includes(error.status)) {
            writeWindowDraft(key, null, generation);
            setResult({ state: 'changed', expected });
            return;
          }
        }
      }
      const value = await apiClient.getPlan(workspaceId, id, controller.signal);
      if (controller.signal.aborted) return;
      if (!matchesPlan(value, workspaceId, id)) throw new Error('PLAN_CHANGED');
      update(value);
      writeWindowDraft(key, null, generation);
      setResult({ state: observed(value, expected), expected });
    } catch {
      if (!controller.signal.aborted) setResult({ state: 'uncertain', expected });
    } finally {
      if (!controller.signal.aborted) {
        running.current = null;
        setBusy(false);
        refresh();
      }
    }
  }
  return { busy, result, run, clear: () => setResult(undefined) };
}
