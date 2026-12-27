import { describe, expect, it } from 'vitest';
import { metricNumber, parseOrderJson } from '../src/metricNumbers.js';
import { parseWorkPlan } from '../src/workPlans.js';
import { parseWorkOrder, validOrderPath } from '../src/orders.js';

const order = {
  schema: '24hours.order.v1', executor: '24hours', externalId: 'studio:task-1', goal: 'Fix a bug',
  baseSha: 'a'.repeat(40), allowedPaths: ['app/main.ts', 'README.md'], developerPaneId: 'dev',
  reviewerPaneIds: ['B', 'A'], acceptance: [{ id: 'one', description: 'Checks pass', checkId: 'test' }],
};

describe('measurement precision', () => {
  it('normalizes decimal spelling, including exact zero, without modifying quoted numbers', () => {
    for (const value of ['0.000', '-0e99', '.500', '+1.0', '1e-6', '10.20e2', '-0.00120', '5e-324', '1e+28']) {
      expect(metricNumber(value)).toBe(Number(value) || 0);
    }
    const goal = 'Keep "1e-999" and \\1.00000000000000001 as text';
    expect(parseOrderJson(JSON.stringify({ goal, target: 1.25 }))).toEqual({ goal, target: 1.25 });
    expect(parseOrderJson('{"target":12.300e-1}')).toEqual({ target: 1.23 });
  });

  it('rejects underflow and rounding across both sides of a target', () => {
    for (const value of ['1e-400', '-1e-400', '1.00000000000000001', '0.99999999999999999',
      '9007199254740993', '1e+400', '4e-324']) {
      expect(metricNumber(value)).toBeUndefined();
      expect(() => parseOrderJson('{"metric":{"target":' + value + '}}')).toThrow(/rounding/);
    }
  });
});

describe('external work order contract', () => {
  it('normalizes unordered fields without mutating intake', () => {
    const parsed = parseWorkOrder(order);
    expect(parsed.allowedPaths).toEqual(['README.md', 'app/main.ts']);
    expect(parsed.reviewerPaneIds).toEqual(['A', 'B']);
    expect(order.reviewerPaneIds).toEqual(['B', 'A']);
    expect(parseWorkOrder(parsed)).toEqual(parsed);
  });
  it.each(['../repo', '/tmp/a', 'sub/./b', 'a//b', 'a/.giT/config', '.24hours/private', 'a\\b',
    'C:/repo', 'a.ts:meta', 'a/.git /b', 'a/*.ts', 'x\nfile'])('rejects ambiguous scope %j', path => {
    expect(validOrderPath(path)).toBe(false);
    expect(() => parseWorkOrder({ ...order, allowedPaths: [path] })).toThrow();
  });
  it.each([{ executor: 'other' }, { externalId: 'bad/id' }, { baseSha: 'main' }, { allowedPaths: [] },
    { command: 'test' }, { acceptance: [] }, { acceptance: [...order.acceptance, ...order.acceptance] },
    { acceptance: [{ ...order.acceptance[0], command: 'test' }] }, { reviewerPaneIds: ['dev'] },
    { reviewerPaneIds: [] }, { reviewerPaneIds: ['A', 'A'] },
  ])('requires a single explicit executor, independent review and configured checks', patch => {
    expect(() => parseWorkOrder({ ...order, ...patch })).toThrow();
  });
});

it('pins metric definitions to protected controls outside the developer file list', () => {
  const metric = { key: 'layout', unit: 'px', comparison: 'at_most', target: 0, testFiles: ['check.js'] };
  const parse = (value: unknown) => parseWorkOrder({ ...order, acceptance: [{ ...order.acceptance[0], metric: value }] });
  expect(parse(metric).acceptance[0]?.metric).toEqual(metric);
  for (const patch of [{ target: NaN }, { target: Infinity }, { key: 'a b' }, { comparison: 'weaker' }, { unit: '' },
    { testFiles: [] }, { testFiles: ['README.md'] }, { testFiles: ['../outside'] }, { command: 'date' }]) {
    expect(() => parse({ ...metric, ...patch })).toThrow();
  }
});

it('sorts dependent work in stable order and rejects cycles, missing steps and unordered file ownership', () => {
  const { schema: _, baseSha, executor, ...step } = order;
  const a = { ...step, externalId: 'a', dependsOn: [] };
  const b = { ...step, externalId: 'b', dependsOn: ['a'] };
  const c = { ...step, externalId: 'c', dependsOn: ['b'] };
  const plan = { schema: '24hours.plan.v1', goal: 'Deliver a release', externalId: 'release', executor, baseSha, steps: [c, b, a] };
  const parsed = parseWorkPlan(plan);
  expect(parsed.steps.map(s => s.externalId)).toEqual(['a', 'b', 'c']);
  expect(parsed.autoAdvanceOnMerge).toBe(false);
  expect(parseWorkPlan(parsed)).toEqual(parsed);
  for (const steps of [[b], [a, a], [a, { ...b, dependsOn: [] }], [a, { ...b, dependsOn: ['b'] }],
    [b, { ...a, dependsOn: ['b'] }], [{ ...a, baseSha }], [{ ...a, executor: 'another' }]]) {
    expect(() => parseWorkPlan({ ...plan, steps })).toThrow();
  }
});
