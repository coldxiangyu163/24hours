import {
  isValidModelSelector,
  type AdapterId,
  type AdapterModelOption,
  type GetAdapterModelsResponse,
  type KnownAdapterId,
} from '@24hours/shared';
import { execFileCapture } from './execUtil.js';

type ModelList = Pick<GetAdapterModelsResponse, 'models' | 'source' | 'warning'>;

interface ModelCatalog {
  presets: readonly [id: string, label: string][];
  query?: {
    command: string;
    args: string[];
    parse: (stdout: string) => AdapterModelOption[];
  };
}

const catalogs: Record<KnownAdapterId, ModelCatalog> = {
  claude: {
    presets: [['sonnet', 'Claude Sonnet'], ['opus', 'Claude Opus'], ['haiku', 'Claude Haiku']],
  },
  codex: {
    presets: [['gpt-5-codex', 'GPT-5 Codex'], ['gpt-5', 'GPT-5']],
  },
  opencode: {
    presets: [['openai/gpt-5', 'GPT-5'], ['anthropic/claude-sonnet-4-6', 'Claude Sonnet 4.6']],
    query: { command: 'opencode', args: ['models'], parse: parseOpenCodeModels },
  },
  agy: {
    presets: [['gemini-3-pro', 'Gemini 3 Pro'], ['gemini-3-flash', 'Gemini 3 Flash']],
    query: { command: 'agy', args: ['models'], parse: parseAgyModels },
  },
  omp: {
    presets: [['anthropic/claude-sonnet-4-6', 'Claude Sonnet 4.6'], ['openai/gpt-5-codex', 'GPT-5 Codex']],
    query: { command: 'omp', args: ['models', 'ls', '--json'], parse: parseOmpModels },
  },
  pi: {
    presets: [['anthropic/claude-sonnet-4-6', 'Claude Sonnet 4.6'], ['openai/gpt-5', 'GPT-5']],
  },
  gemini: {
    presets: [['gemini-2.5-pro', 'Gemini 2.5 Pro'], ['gemini-2.5-flash', 'Gemini 2.5 Flash']],
  },
  shell: { presets: [] },
};

export function getModelCatalog(adapterId: AdapterId): ModelCatalog | undefined {
  return Object.hasOwn(catalogs, adapterId) ? catalogs[adapterId as KnownAdapterId] : undefined;
}

function printableLabel(value: unknown): value is string {
  // Display names can contain ordinary spaces, including between non-ASCII words.
  return typeof value === 'string' && value.trim().length > 0 && !/\p{C}|[^\S ]/u.test(value);
}

function parseOmpModels(stdout: string): AdapterModelOption[] {
  const data: unknown = JSON.parse(stdout);
  if (!data || typeof data !== 'object' || !('models' in data) || !Array.isArray(data.models)) return [];

  const models = new Map<string, AdapterModelOption>();
  for (const row of data.models) {
    if (row?.kind !== 'chat') continue;
    const { selector, name, provider, thinking } = row;
    if (!isValidModelSelector(selector) || models.has(selector)) continue;

    const option: AdapterModelOption = { id: selector, label: printableLabel(name) ? name : selector, source: 'cli' };
    if (printableLabel(provider) && !provider.startsWith('-')) option.provider = provider;
    if (Array.isArray(thinking)) {
      const levels = [...new Set(thinking.filter(isValidModelSelector))];
      if (levels.length) option.thinkingLevels = levels;
    }
    models.set(selector, option);
  }
  return [...models.values()];
}

function parseAgyModels(stdout: string): AdapterModelOption[] {
  const models = new Map<string, AdapterModelOption>();
  for (const line of stdout.split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const id = line.slice(0, tab);
    const label = line.slice(tab + 1);
    if (!isValidModelSelector(id) || !printableLabel(label) || models.has(id)) continue;
    if (/^(?:id|selector|model(?:[_-]?id)?)$/i.test(id) && /^(?:label|name|display[ _-]?name|model name)$/i.test(label)) continue;
    models.set(id, { id, label, source: 'cli' });
  }
  return [...models.values()];
}

function parseOpenCodeModels(stdout: string): AdapterModelOption[] {
  const models = new Map<string, AdapterModelOption>();
  for (const id of stdout.split(/\r?\n/)) {
    const slash = id.indexOf('/');
    if (slash <= 0 || id.endsWith('/') || id.includes('//') || !isValidModelSelector(id) || models.has(id)) continue;
    models.set(id, { id, label: id, provider: id.slice(0, slash), source: 'cli' });
  }
  return [...models.values()];
}

export async function discoverAdapterModels(
  catalog: ModelCatalog,
  resolveCommand: (command: string) => string | undefined,
): Promise<ModelList> {
  if (!catalog.presets.length) return { models: [], source: 'none' };
  const fallback = (warning: string): ModelList => ({
    models: catalog.presets.map(([id, label]) => ({ id, label, source: 'fallback' })),
    source: 'fallback',
    warning,
  });

  const { query } = catalog;
  if (!query) return fallback('Model discovery is unavailable for this adapter.');
  try {
    const executable = resolveCommand(query.command);
    if (!executable) return fallback(`The ${query.command} executable was not found.`);
    if (/\.(?:cmd|bat|ps1)$/i.test(executable)) {
      return fallback(`Model discovery requires a directly executable ${query.command} binary.`);
    }
    const { stdout, exitCode } = await execFileCapture(executable, query.args, {
      timeoutMs: 12_000,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
    });
    if (exitCode !== 0) return fallback(`${query.command} model discovery failed or timed out.`);
    const models = query.parse(stdout);
    if (!models.length) return fallback(`${query.command} returned no selectable models.`);
    return { models, source: 'cli' };
  } catch {
    return fallback(`Could not read the model list from ${query.command}.`);
  }
}
