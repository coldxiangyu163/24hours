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

/**
 * Parses multiline `KEY=VALUE` environment variable input.
 * Ignores blank lines and `#` comments.
 */
export function parseEnvText(input: string): {
  env: Record<string, string>;
  errors: string[];
} {
  const env: Record<string, string> = {};
  const errors: string[] = [];
  const lines = input.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const eqIdx = rawLine.indexOf('=');
    if (eqIdx === -1) {
      errors.push(`Line ${idx + 1}: expected KEY=VALUE format.`);
      continue;
    }

    const key = rawLine.slice(0, eqIdx).trim();
    const value = rawLine.slice(eqIdx + 1);
    if (!key || /\s/.test(key)) {
      errors.push(`Line ${idx + 1}: invalid environment variable name "${key}".`);
      continue;
    }

    env[key] = value;
  }

  return { env, errors };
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
