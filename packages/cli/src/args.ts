export interface GlobalFlags {
  url?: string;
  workspace?: string;
  token?: string;
  json: boolean;
  help: boolean;
  version: boolean;
  skill?: boolean;
}

export interface ParsedArgs {
  globals: GlobalFlags;
  positionals: string[];
  options: Record<string, string | string[] | boolean>;
}

const GLOBAL_VALUE_FLAGS: Readonly<Record<string, keyof Pick<GlobalFlags, 'url' | 'workspace' | 'token'>>> = {
  '--url': 'url',
  '--workspace': 'workspace',
  '-w': 'workspace',
  '--token': 'token',
};

const COMMAND_VALUE_FLAGS = new Set([
  '--lines',
  '-n',
  '--mode',
  '--task',
  '--kind',
  '--diff-mode',
  '--from',
  '--title',
  '--desc',
  '--description',
  '--priority',
  '--status',
  '--conclusion',
  '--evidence',
  '--text',
  '--label',
  '--attach',
  '--assign',
  '--branch',
  '--template',
  '--max-review-rounds',
  '--reviewer',
  '--scope',
  '--verification',
  '--rationale',
  '--adjudication',
  '--reuse',
  '--caller',
  '--sha',
  '--plan-version',
  '--preview-stamp',
  '--attempt',
  '--channel',
  '--skill-tag',
  '--risk',
  '--strategy',
  '--message',
  '-m',
  '--notify',
  '--detail',
  '--adapter',
  '--target',
  '--dir',
  '--file',
  '--max-lines',
  '--pane',
  '--cmd',
  '--endpoint',
  '--interval',
  '--prompt',
  '--name',
  '--secret',
  '--chat-id',
  '--events',
  '--alert-kinds',
  '--remote',
  '--base',
  '--body',
  '--limit',
  '--since',
  '--cursor',
]);

const UPDATE_VALUE_FLAGS: Readonly<Record<string, true>> = {
  '--version': true,
  '--repo': true,
  '--format': true,
  '--install-dir': true,
};

const COMMAND_MULTI_VALUE_FLAGS = new Set([
  '--skill-tag',
  '--risk',
  '--label',
  '--target',
  '--reuse',
  '--attach',
  '--events',
  '--alert-kinds',
]);

const COMMAND_BOOLEAN_FLAGS = new Set([
  '--if-idle',
  '--force',
  '--no-submit',
  '--queue',
  '--ansi',
  '--raw',
  '--all',
  '--archived',
  '--issues',
  '--unarchive',
  '--cleanup',
  '--allow-unverified',
  '--require-review',
  '--require-verification',
  '--no-worktree',
  '--auto-start',
  '--copy',
  '--dry-run',
  '--check',
  '--no-verify',
  '--yes',
  '--enable',
  '--disable',
  '--disabled',
  '--clear-secret',
  '--clear-chat-id',
  '--allow-private-host',
  '--disallow-private-host',
  '--global',
  '--draft',
  '--confirm-push',
  '--compact',
  '--send',
]);

const SHORT_FLAG_ALIASES: Readonly<Record<string, string>> = {
  '-n': '--lines',
  '-d': '--desc',
  '-p': '--priority',
  '-s': '--status',
  '-t': '--task',
  '-k': '--kind',
  '-m': '--message',
  '-a': '--attach',
  '-y': '--yes',
};

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

function normalizeFlagName(flag: string): string {
  return SHORT_FLAG_ALIASES[flag] ?? flag;
}

function setOption(
  options: Record<string, string | string[] | boolean>,
  flag: string,
  value: string | boolean,
): void {
  const key = flag.replace(/^--?/, '');
  if (typeof value === 'boolean') {
    options[key] = value;
    return;
  }

  if (COMMAND_MULTI_VALUE_FLAGS.has(flag)) {
    const existing = options[key];
    if (Array.isArray(existing)) {
      existing.push(value);
    } else if (typeof existing === 'string') {
      options[key] = [existing, value];
    } else {
      options[key] = [value];
    }
    return;
  }

  options[key] = value;
}

/**
 * Parses CLI arguments supporting global flags anywhere before `--`,
 * `--flag=value` and `--flag value` syntax, and multi-word trailing messages.
 */
export function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const globals: GlobalFlags = {
    json: false,
    help: false,
    version: false,
  };
  const positionals: string[] = [];
  const options: Record<string, string | string[] | boolean> = {};

  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]!;

    if (afterDoubleDash) {
      positionals.push(raw);
      continue;
    }

    if (raw === '--') {
      afterDoubleDash = true;
      continue;
    }

    const isUpdateCommand = positionals[0] === 'update';
    if (raw === '--json') {
      globals.json = true;
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      globals.help = true;
      continue;
    }
    if (raw === '-v' || (raw === '--version' && !isUpdateCommand)) {
      globals.version = true;
      continue;
    }
    if (raw === '--skill') {
      globals.skill = true;
      continue;
    }

    // Handle --flag=value syntax
    const eqIndex = raw.indexOf('=');
    if (raw.startsWith('--') && eqIndex > 2) {
      const flag = raw.slice(0, eqIndex);
      const val = raw.slice(eqIndex + 1);
      const globalKey = GLOBAL_VALUE_FLAGS[flag];
      if (globalKey) {
        globals[globalKey] = val;
        continue;
      }
      if (COMMAND_VALUE_FLAGS.has(flag) || (isUpdateCommand && UPDATE_VALUE_FLAGS[flag] === true)) {
        setOption(options, flag, val);
        continue;
      }
      throw new CliUsageError(`Unknown option: ${flag}`);
    }

    const globalKey = GLOBAL_VALUE_FLAGS[raw];
    if (globalKey) {
      const next = argv[i + 1];
      if (next === undefined || next === '--dry-run') {
        throw new CliUsageError(`Option ${raw} requires a value.`);
      }
      globals[globalKey] = next;
      i += 1;
      continue;
    }

    const normalized = normalizeFlagName(raw);
    if (COMMAND_BOOLEAN_FLAGS.has(normalized)) {
      setOption(options, normalized, true);
      continue;
    }

    const isUpdateValue = isUpdateCommand && UPDATE_VALUE_FLAGS[normalized] === true;
    if (COMMAND_VALUE_FLAGS.has(normalized) || isUpdateValue) {
      const next = argv[i + 1];
      if (next === undefined || next === '--dry-run' || (isUpdateValue && next.startsWith('-'))) {
        throw new CliUsageError(`Option ${raw} requires a value.`);
      }
      setOption(options, normalized, next);
      i += 1;
      continue;
    }

    if (raw.startsWith('-') && raw.length > 1) {
      throw new CliUsageError(`Unknown option: ${raw}`);
    }

    positionals.push(raw);
  }

  return { globals, positionals, options };
}

export function getStringOption(
  options: ParsedArgs['options'],
  key: string,
): string | undefined {
  const value = options[key];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[value.length - 1];
  return undefined;
}

export function getStringListOption(
  options: ParsedArgs['options'],
  key: string,
): string[] | undefined {
  const value = options[key];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return [value];
  return undefined;
}

export function getBoolOption(options: ParsedArgs['options'], key: string): boolean {
  return options[key] === true;
}

export function getPositiveIntOption(
  options: ParsedArgs['options'],
  key: string,
  fallback?: number,
): number | undefined {
  const raw = getStringOption(options, key);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== raw.trim()) {
    throw new CliUsageError(`Option --${key} must be a positive integer (got "${raw}").`);
  }
  return parsed;
}
