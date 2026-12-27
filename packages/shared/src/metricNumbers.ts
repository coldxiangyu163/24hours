/** Accept notation changes (1.0, 10e-1), but never substitute the nearest
 * printable number for a distinct measurement on the other side of a limit. */
export function metricNumber(text: string): number | undefined {
  const raw = text.trim();
  const parts = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!parts) return;
  const n = Number(raw);
  if (!Number.isFinite(n)) return;
  if (raw === String(n)) return n;
  const fraction = parts[3] ?? parts[4] ?? '';
  const digits = ((parts[2] ?? '') + fraction).replace(/^0+/, '');
  if (!digits) return 0;
  const power = Number(parts[5] ?? 0) + digits.length - fraction.length - 1;
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const normalized = (parts[1] === '-' ? '-' : '') + digits[0] + (end > 1 ? '.' + digits.slice(1, end) : '') +
    'e' + (power >= 0 ? '+' : '') + power;
  return normalized === n.toExponential() ? n : undefined;
}

export class MetricPrecisionError extends Error {
  constructor() { super('Use a decimal measurement that can be stored without rounding. Change units or reduce precision.'); }
}

/** Validate numeric tokens before the original spelling is lost. Scanning
 * already valid JSON also supports browsers without a JSON reviver source. */
export function parseOrderJson(text: string): unknown {
  const result: unknown = JSON.parse(text);
  const tokens = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
  for (const [raw] of text.matchAll(tokens)) {
    if (raw[0] !== '"' && metricNumber(raw) === undefined) throw new MetricPrecisionError();
  }
  return result;
}
