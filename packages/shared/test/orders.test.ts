import { describe, expect, it } from 'vitest';
import { parseWorkOrder, validOrderPath } from '../src/orders.js';

const order = {
  schema: '24hours.order.v1', executor: '24hours', externalId: 'studio:task-1', goal: 'Fix a bug',
  baseSha: 'a'.repeat(40), allowedPaths: ['app/main.ts', 'README.md'], developerPaneId: 'dev',
  reviewerPaneIds: ['B', 'A'], acceptance: [{ id: 'one', description: 'Checks pass', checkId: 'test' }],
};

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
