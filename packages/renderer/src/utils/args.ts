/**
 * Shell-style argument tokenizer and formatter for pane CLI `args`.
 * Supports single quotes ('...'), double quotes ("..."), and backslash escapes (\" / \ ).
 */
export function parseShellArgs(input: string): string[] {
  const args: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let tokenStarted = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (tokenStarted) {
        args.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }

    if (ch === '\\') {
      tokenStarted = true;
      if (i + 1 < input.length) {
        current += input[i + 1];
        i += 1;
      } else {
        current += '\\';
      }
      continue;
    }

    if (ch === "'") {
      tokenStarted = true;
      inSingle = true;
      continue;
    }

    if (ch === '"') {
      tokenStarted = true;
      inDouble = true;
      continue;
    }

    tokenStarted = true;
    current += ch;
  }

  if (tokenStarted) {
    args.push(current);
  }

  return args;
}

/**
 * Formats an argument list into a shell-parseable string that round-trips cleanly
 * through `parseShellArgs`, quoting arguments that contain whitespace, quotes, or backslashes.
 */
export function formatShellArgs(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (arg.length === 0) return '""';
      if (/[\s"'\\]/.test(arg)) {
        const escaped = arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        return `"${escaped}"`;
      }
      return arg;
    })
    .join(' ');
}

export type EnvParseIssueKind = 'missing_equals' | 'empty_name' | 'invalid_name';

export interface EnvParseIssue {
  line: number;
  kind: EnvParseIssueKind;
  key?: string;
  rawLine: string;
  startOffset: number;
  endOffset: number;
}

const INVALID_ENV_KEY_CHAR_PATTERN = /[\s\p{Cc}]/u;

/**
 * Parses multiline `KEY=VALUE` environment variable input.
 * Ignores blank lines and `#` comments, and reports structured line-numbered issues
 * with exact character offsets so UI forms can localize errors and focus the offending line.
 */
export function parseEnvText(input: string): {
  env: Record<string, string>;
  errors: string[];
  issues: EnvParseIssue[];
} {
  const env: Record<string, string> = {};
  const errors: string[] = [];
  const issues: EnvParseIssue[] = [];

  let cursor = 0;
  let lineNum = 0;
  while (cursor <= input.length) {
    lineNum += 1;
    const lfIdx = input.indexOf('\n', cursor);
    const hasLf = lfIdx !== -1;
    const rawSegment = hasLf ? input.slice(cursor, lfIdx) : input.slice(cursor);
    const rawLine = rawSegment.endsWith('\r') ? rawSegment.slice(0, -1) : rawSegment;
    const startOffset = cursor;
    const endOffset = cursor + rawLine.length;

    const trimmed = rawLine.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const eqIdx = rawLine.indexOf('=');
      if (eqIdx === -1) {
        errors.push(`Line ${lineNum}: expected KEY=VALUE format.`);
        issues.push({
          line: lineNum,
          kind: 'missing_equals',
          rawLine,
          startOffset,
          endOffset,
        });
      } else {
        const key = rawLine.slice(0, eqIdx).trim();
        const value = rawLine.slice(eqIdx + 1);
        if (!key) {
          errors.push(`Line ${lineNum}: invalid environment variable name "".`);
          issues.push({
            line: lineNum,
            kind: 'empty_name',
            key: '',
            rawLine,
            startOffset,
            endOffset,
          });
        } else if (INVALID_ENV_KEY_CHAR_PATTERN.test(key)) {
          errors.push(`Line ${lineNum}: invalid environment variable name "${key}".`);
          issues.push({
            line: lineNum,
            kind: 'invalid_name',
            key,
            rawLine,
            startOffset,
            endOffset,
          });
        } else {
          env[key] = value;
        }
      }
    }

    if (!hasLf) break;
    cursor = lfIdx + 1;
  }

  return { env, errors, issues };
}

/**
 * Formats an environment variable record into sorted multiline `KEY=VALUE` lines.
 */
export function formatEnvRecord(env?: Record<string, string> | null): string {
  if (!env) return '';
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}
