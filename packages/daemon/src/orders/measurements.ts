import type { OrderMeasurement, OrderMetric, VerifyRunResult, WorkOrder } from '@24hours/shared';
import type { OrderRecord } from '../store/domains/orders.js';

/** Only one complete measurement per key on stdout. Never infer a value from exit status or elapsed time. */
export function measurementValue(stdout: string, key: string): number | undefined {
  const lines = stdout.split(/\r?\n/).filter(line => line.startsWith('24H_METRIC ') && line.split(/\s+/)[1] === key);
  if (lines.length !== 1) return;
  const match = /^24H_METRIC ([^\s]+) (-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?)$/.exec(lines[0]!);
  if (!match || match[1] !== key) return;
  const value = Number(match[2]);
  return Number.isFinite(value) ? value : undefined;
}

function meets(metric: OrderMetric, value: number) {
  return metric.comparison === 'at_most' ? value <= metric.target : value >= metric.target;
}

export function baselineMeasurement(
  criterionId: string, metric: OrderMetric, baseSha: string, tests: OrderMeasurement['tests'],
  exitCode: number | null, stdout?: string,
): OrderMeasurement {
  const baseline = stdout !== undefined && (exitCode === 0 || exitCode === 1) ? measurementValue(stdout, metric.key) : undefined;
  return {
    criterionId, metric, baseSha, tests, baselineExitCode: exitCode, baseline,
    outcome: baseline === undefined ? 'unknown' : meets(metric, baseline) ? 'not_reproduced' : 'reproduced',
  };
}

export function candidateMeasurements(
  order: OrderRecord, result: VerifyRunResult, output: Map<string, string>,
): OrderMeasurement[] {
  return (order.baseline ?? []).map(before => {
    const criterion = order.contract.acceptance.find(c => c.id === before.criterionId)!;
    const step = result.steps.find(s => s.commandId === criterion.checkId);
    const stdout = output.get(criterion.checkId);
    const candidate = stdout !== undefined && !step?.timedOut ? measurementValue(stdout, before.metric.key) : undefined;
    return {
      ...before, candidate, candidateSha: result.headSha,
      outcome: candidate === undefined ? 'unknown' : step?.passed && meets(before.metric, candidate) ? 'passed' : 'failed',
    };
  });
}

export function measurementsPassed(contract: WorkOrder, measurements: OrderMeasurement[] | undefined, head: string) {
  return contract.acceptance.every(c => {
    if (!c.metric) return true;
    const result = measurements?.find(m => m.criterionId === c.id);
    return !!result && result.baseSha === contract.baseSha && result.candidateSha === head &&
      result.baseline !== undefined && !meets(c.metric, result.baseline) &&
      result.candidate !== undefined && meets(c.metric, result.candidate) && result.outcome === 'passed' &&
      c.metric.testFiles.every(path => result.tests.some(t => t.path === path && /^[0-9a-f]{40}$/.test(t.blob)));
  });
}
