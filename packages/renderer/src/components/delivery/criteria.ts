import {
  MAX_ORDER_CRITERIA, MAX_ORDER_TEST_FILES, isRecord, validOrderId, validOrderPath, validOrderText,
  type OrderCriterion, type OrderMetric,
} from '@24hours/shared';
import type { TranslationKey } from '../../i18n';

export interface MetricFields {
  enabled: boolean;
  key: string;
  unit: string;
  comparison: OrderMetric['comparison'];
  target: string;
  paths: string;
}

export interface CriterionFields {
  id: string;
  description: string;
  checkId: string;
  metric?: MetricFields;
}

export function emptyCriterion(checkId = '', id = 'result'): CriterionFields {
  return { id, description: '', checkId };
}

export function restoreCriteria(raw: Record<string, unknown>): CriterionFields[] | undefined {
  // Earlier order and plan drafts held exactly one check directly on the form.
  const rows = raw.criteria ?? [{ id: 'result', description: raw.description, checkId: raw.checkId }];
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_ORDER_CRITERIA) return;
  const criteria: CriterionFields[] = [];
  for (const item of rows) {
    if (!isRecord(item) || !validOrderId(item.id) || typeof item.description !== 'string' || typeof item.checkId !== 'string' ||
        criteria.some(c => c.id === item.id)) return;
    const row: CriterionFields = { id: item.id, description: item.description, checkId: item.checkId };
    const m = item.metric;
    if (m !== undefined) {
      if (!isRecord(m) || typeof m.enabled !== 'boolean' || typeof m.key !== 'string' || typeof m.unit !== 'string' ||
          typeof m.target !== 'string' || typeof m.paths !== 'string' || (m.comparison !== 'at_least' && m.comparison !== 'at_most')) return;
      row.metric = { enabled: m.enabled, key: m.key, unit: m.unit, target: m.target,
        paths: m.paths, comparison: m.comparison };
    }
    criteria.push(row);
  }
  return criteria;
}

export function pathsFromLines(text: string) {
  return text.split(/\r?\n/).map(path => path.trim()).filter(Boolean);
}

export type CriterionField = 'description' | 'checkId' | 'key' | 'target' | 'unit' | 'paths';
export type CriterionIssue = { index: number; field: CriterionField; message: TranslationKey };

export function criterionIssue(rows: CriterionFields[], checks: readonly { id: string }[], files: string[]): CriterionIssue | undefined {
  for (const [index, row] of rows.entries()) {
    if (!validOrderText(row.description, 500)) return { index, field: 'description', message: 'order.criterion.description' };
    if (!checks.some(c => c.id === row.checkId)) return { index, field: 'checkId', message: 'order.compose.chooseCheck' };
    const metric = row.metric;
    if (!metric?.enabled) continue;
    if (!validOrderId(metric.key.trim())) return { index, field: 'key', message: 'order.criterion.invalidKey' };
    const target = Number(metric.target);
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(metric.target.trim()) || !Number.isFinite(target) ||
        (target === 0 && /[1-9]/.test(metric.target.split(/e/i, 1)[0]!))) {
      return { index, field: 'target', message: 'order.criterion.invalidTarget' };
    }
    if (!validOrderText(metric.unit, 32) || /[\r\n]/.test(metric.unit)) return { index, field: 'unit', message: 'order.criterion.invalidUnit' };
    const paths = pathsFromLines(metric.paths);
    if (paths.some(p => files.includes(p))) return { index, field: 'paths', message: 'order.criterion.overlap' };
    if (!paths.length || paths.length > MAX_ORDER_TEST_FILES || paths.length !== new Set(paths).size || !paths.every(validOrderPath)) {
      return { index, field: 'paths', message: 'order.criterion.invalidFiles' };
    }
  }
}

export function toCriterion(row: CriterionFields): OrderCriterion {
  const { id, checkId, description, metric } = row;
  return { id, checkId, description, ...(metric?.enabled ? { metric: {
    key: metric.key.trim(), unit: metric.unit.trim(), comparison: metric.comparison,
    target: Number(metric.target), testFiles: pathsFromLines(metric.paths),
  } } : {}) };
}
